/**
 * Shared execution plumbing for the `glob` / `grep` search tools: the
 * package-owned `SEARCH_*` error vocabulary, one spawn helper that runs the
 * PACKAGED ripgrep binary (`@vscode/ripgrep`) with a plain argv vector and
 * returns complete raw stdout, the interpretation of a finished `rg` process
 * that local and execution-host searches share, the exit classification
 * that decides between a failure and a partial search, the best-effort
 * formatted-result spill handoff, and workdir-relative path display.
 *
 * Both tools execute as ordinary foreground spawns through `ctx.subprocess` —
 * never `ctx.shell`, never `ctx.shell.start()`, never a model-visible background
 * task. The ripgrep binary ships inside the npm package, so no system `rg`
 * install is required, and no shell layer exists between the argv vector and
 * ripgrep, so no shell quoting is involved. Raw `rg` stdout is an internal
 * transport detail: the tools request a per-run stdout capture budget from the
 * subprocess seam, parse only complete in-memory stdout within
 * `rawOutputMaxBytes`, and never read spill files. The model-facing recovery
 * artifact is the formatted result saved through `ctx.spillStore.saveText()`
 * ({@link trySaveFormattedResult}).
 *
 * @module @deepseek-ai/dsh-tool-fs-search/search-core
 */

import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, posix, relative, sep, win32 } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { spawnRipgrep } from '@deepseek-ai/dsh-util-ripgrep'
export { resolveRgPath } from '@deepseek-ai/dsh-util-ripgrep'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { ItemRetainer, TextRetainer } from '@deepseek-ai/dsh-output-retention'
import type { RetainedItems } from '@deepseek-ai/dsh-output-retention'
import type { SubprocessHandle, SubprocessOutcome, SubprocessOutputRead, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { SaveTextSpill, SpillRef } from '@deepseek-ai/dsh-spill'
import { safeOutputPublish } from '@deepseek-ai/dsh-tools'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'

/**
 * Default cap on the complete raw `rg` stdout the tools will parse (the
 * `rawOutputMaxBytes` config), matching Claude Code's ripgrep raw buffer.
 */
export const RAW_OUTPUT_MAX_BYTES = 20_000_000

/**
 * Default cooperative tool-call timeout budget in milliseconds (the `timeoutMs`
 * config), attached to both tool definitions for
 * `@deepseek-ai/dsh-tool-call-timeout-policy` to enforce through `exec.signal`.
 */
export const SEARCH_TIMEOUT_MS = 30_000

/**
 * Default cap in bytes on the retained stderr tail of one search run — a
 * diagnostic excerpt only (the tool never reads a stderr spill path, and the
 * collect disposition requests none). The excerpt rides in `SEARCH_*` error
 * messages and, for a partial search, in the model-facing result.
 */
export const SEARCH_STDERR_MAX_BYTES = 64 * 1024

/** Default terminate grace period for a search process (ms). */
export const SEARCH_GRACE_MS = 3_000

/**
 * Default cap in bytes on one search's serialized `presentationMeta` (the
 * `searchMetaMaxBytes` config). The inline match/path caps already bound the item
 * COUNT, but retained matches of a broad search (many long lines) can still
 * serialize to hundreds of kilobytes, and `meta` is persisted with the session
 * log and re-sent on every request. A deployment's final output budget
 * (`dsh-spill-policy`) only shrinks a result's `content`, never its `meta`, so the
 * projection owns this cap. 64 KiB holds the full default-capped result of a
 * typical search while bounding the pathological one.
 */
export const SEARCH_META_MAX_BYTES = 65_536

/**
 * Maximum `--max-depth` allowed for a Tier 2 shallow search on a broad root
 * (e.g. filesystem root, home directory, or an ancestor of the home directory).
 */
export const BROAD_ROOT_MAX_DEPTH = 4

/**
 * Heavy OS, user-media, package-manager, and cache directories excluded during
 * Tier 2 bounded shallow scans on a broad root (unless `noIgnore` is true).
 * Each name is emitted as a dual negated glob (bare directory and recursive
 * contents) so traversal prunes the directory and never descends into it.
 */
export const BROAD_ROOT_EXCLUDES: readonly string[] = [
  'Library',
  '.Trash',
  'Applications',
  'Movies',
  'Music',
  'Pictures',
  'Photos Library.photoslibrary',
  'node_modules',
  '.cache',
  '.npm',
  '.pnpm-store',
  '.cargo',
  '.rustup',
  '.gradle',
  '.m2',
  '.docker',
  '.venv',
  'venv',
  '__pycache__',
  'AppData',
  '$RECYCLE.BIN',
  'System Volume Information',
]

/**
 * Stable, machine-routable codes for search failures. Package-owned (not
 * `FsErrorCode`) because these tools are spawn-backed discovery, not `ctx.fs`
 * provider operations: `SEARCH_INVALID_PATTERN` — ripgrep rejected the regex or
 * glob; `SEARCH_FAILED` — the search could not run, could not be classified, or
 * produced nothing to keep (a failed `rg` launch, an error on a target that left
 * no results, signal kill, malformed `--json`); `SEARCH_RAW_OUTPUT_OVERFLOW` —
 * raw `rg` output exceeded `rawOutputMaxBytes` or stayed truncated after that
 * requested stdout budget; `SEARCH_ABORTED` — the cooperative tool timeout or
 * caller cancellation cut the search short; `SEARCH_BROAD_ROOT` — an unbounded
 * (or deep) search targeted a broad root such as `/` or the user's home directory.
 */
export type SearchErrorCode =
  | 'SEARCH_INVALID_PATTERN'
  | 'SEARCH_FAILED'
  | 'SEARCH_RAW_OUTPUT_OVERFLOW'
  | 'SEARCH_ABORTED'
  | 'SEARCH_BROAD_ROOT'

/**
 * Typed search failure. Extends {@link HarnessError} so it carries a stable
 * {@link SearchErrorCode} and chains `cause`; the tool registry exposes
 * `{ name, code }` on `isError` results so retry/permission/UI layers can
 * branch without parsing messages.
 */
export class SearchError extends HarnessError {
  override readonly code: SearchErrorCode

  constructor(message: string, code: SearchErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.code = code
  }
}

/** The completed acquisition of one `rg` run: captured stdout, the resolved workdir, and how ripgrep exited. */
export interface RipgrepRun {
  /** Captured raw stdout retained within `rawOutputMaxBytes`. */
  stdout: string
  /** The resolved working directory the command ran in (the display-relativization base). */
  workdir: string
  /** ripgrep's exit status: 0 found results, 1 found none, 2 reported an error on some paths. */
  exitCode: number
  /** The stderr diagnostic excerpt, trimmed and marked when the seam dropped bytes; empty when ripgrep wrote none. */
  stderr: string
  /** True when raw output approached/exceeded `rawOutputMaxBytes` and collection stopped early. */
  rawTruncated?: boolean
  /** Resolved directory that `rg` ran in when a directory target moved into `cwd` (exec-host glob parity). */
  targetCwd?: string
}

/** Optional working-directory overrides for a single {@link runRipgrep} invocation. */
export interface RipgrepRunOptions {
  /** Working directory passed to the spawned `rg` process (defaults to the resolved session workdir). */
  cwd?: string
  /** Pre-resolved session workdir so callers that already ensured it do not call `workingDirectory.ensure()` twice. */
  workdir?: string
}

/** How one finished run must be treated once its stdout is parsed ({@link classifySearchRun}). */
export interface SearchRunOutcome {
  /** Fatal failure: the caller throws it and reports no results. */
  readonly error: SearchError | undefined
  /**
   * Diagnostics of a partial search, for a result that stands but does not
   * cover every path; `undefined` for a complete search.
   */
  readonly incomplete: string | undefined
}

/**
 * The retained stderr tail as a diagnostic excerpt, with a truncation note when
 * the subprocess seam dropped bytes.
 */
function stderrExcerpt(stderrText: string, truncated: boolean): string {
  const text = stderrText.trim()
  if (text.length === 0) return ''
  return truncated ? `${text} [stderr truncated]` : text
}

/**
 * Classify a nonzero-exit `rg` run into the search error vocabulary. There is
 * no shell layer, so an exit 127 or shell "command not found" text cannot
 * occur — a launch failure rejects at spawn (see {@link runRipgrep}).
 */
function classifyRunFailure(toolName: string, exitCode: number, stderr: string): SearchError {
  if (/regex parse error|error parsing glob/i.test(stderr)) {
    return new SearchError(`${toolName} pattern rejected by ripgrep: ${stderr}`, 'SEARCH_INVALID_PATTERN')
  }
  return new SearchError(`${toolName} search failed (exit ${exitCode})${stderr.length > 0 ? `: ${stderr}` : ''}`, 'SEARCH_FAILED')
}

function sliceCompleteLinesWithinBytes(text: string, maxBytes: number): string {
  const retainer = new TextRetainer({ kind: 'head', maxBytes })
  retainer.push(text)
  const kept = retainer.finish().text
  const lastNewline = kept.lastIndexOf('\n')
  return lastNewline === -1 ? '' : kept.slice(0, lastNewline + 1)
}

async function drainStdoutWithCap(
  stream: NodeJS.ReadableStream,
  maxBytes: number,
  onCap: () => void,
): Promise<{ text: string; truncated: boolean }> {
  const chunks: Buffer[] = []
  let total = 0
  const state = { truncated: false }
  await new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      stream.removeListener('data', onData)
      stream.removeListener('end', onEnd)
      stream.removeListener('close', onEnd)
      stream.removeListener('error', onError)
    }
    const onEnd = (): void => {
      cleanup()
      resolve()
    }
    const onError = (error: unknown): void => {
      cleanup()
      if (state.truncated) resolve()
      else reject(error instanceof Error ? error : new Error(String(error)))
    }
    const onData = (raw: Buffer | string): void => {
      if (state.truncated) return
      const buf = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw
      const remaining = maxBytes - total
      if (buf.length > remaining) {
        if (remaining > 0) {
          chunks.push(buf.subarray(0, remaining))
          total += remaining
        }
        state.truncated = true
        cleanup()
        if ('destroy' in stream && typeof (stream as { destroy?: () => void }).destroy === 'function') {
          (stream as { destroy: () => void }).destroy()
        }
        onCap()
        resolve()
        return
      }
      chunks.push(buf)
      total += buf.length
    }
    stream.on('data', onData)
    stream.once('end', onEnd)
    stream.once('close', onEnd)
    stream.once('error', onError)
  })
  const combined = Buffer.concat(chunks, total)
  if (!state.truncated) return { text: combined.toString('utf8'), truncated: false }
  const lastNewline = combined.lastIndexOf(0x0a)
  const bounded = lastNewline === -1 ? Buffer.alloc(0) : combined.subarray(0, lastNewline + 1)
  return { text: bounded.toString('utf8'), truncated: true }
}

/**
 * Acquire raw stdout safely within `rawOutputMaxBytes`: if collected output
 * exceeds the cap (or was flagged lossy), return the leading complete lines
 * plus `truncated: true` rather than failing the entire search.
 */
function boundedCollectedStdout(stdout: SubprocessOutputRead, rawOutputMaxBytes: number): { text: string; truncated: boolean } {
  const inlineBytes = Buffer.byteLength(stdout.text, 'utf8')
  if (!stdout.lossy && inlineBytes <= rawOutputMaxBytes) {
    return { text: stdout.text, truncated: false }
  }
  return { text: sliceCompleteLinesWithinBytes(stdout.text, rawOutputMaxBytes), truncated: true }
}

/**
 * Classify one finished run against the results the caller parsed from its
 * stdout.
 *
 * Exit 2 reports an error for part of the search — an unreadable directory or
 * file, a target the process may not open — while ripgrep still searches and
 * prints everything it could reach. Those results stand, and the run becomes a
 * partial search whose diagnostics say what could not be searched. Without any
 * result the run is a failure, because an empty result would otherwise read as
 * a complete search of a target that does not exist or of an unsearchable tree.
 * A rejected pattern or glob is a failure in every case, and any other exit
 * code is unclassified and therefore fatal.
 *
 * @param toolName - `glob` or `grep`, used in error messages.
 * @param run - the finished run.
 * @param found - how many results the caller parsed from `run.stdout`.
 * @returns the fatal error, the partial-search diagnostics, or neither.
 */
export function classifySearchRun(toolName: string, run: RipgrepRun, found: number): SearchRunOutcome {
  if (run.exitCode === 0 || run.exitCode === 1) return { error: undefined, incomplete: undefined }
  const error = classifyRunFailure(toolName, run.exitCode, run.stderr)
  if (run.exitCode !== 2 || found === 0 || error.code === 'SEARCH_INVALID_PATTERN') {
    return { error, incomplete: undefined }
  }
  return { error: undefined, incomplete: run.stderr }
}

/**
 * The model-facing note that marks a partial search result: the caller keeps
 * what ripgrep found and states what the result does not cover.
 */
const PARTIAL_SEARCH_NOTE = '(Incomplete result: ripgrep reported an error for part of this search, so some results are missing.)'

/**
 * Append one run's partial-search diagnostics and the note that marks the
 * result incomplete.
 *
 * The note ends the result so that it survives the deployment's output budget,
 * which keeps a head and a tail of an oversized result and drops the middle; a
 * result's matches can already exceed that budget on their own.
 *
 * @param text - the complete formatted result.
 * @param incomplete - the run's diagnostics, or `undefined` for a complete search.
 * @returns the result text; unchanged when every path was searched.
 */
export function withPartialDiagnostics(text: string, incomplete: string | undefined): string {
  if (incomplete === undefined) return text
  return incomplete.length > 0 ? `${text}\n\n${incomplete}\n\n${PARTIAL_SEARCH_NOTE}` : `${text}\n\n${PARTIAL_SEARCH_NOTE}`
}

/** Exit facts and retained output of one finished `rg` process, run locally or on an execution host. */
export interface RipgrepOutcome {
  /** Exit code; null when a signal ended the process. */
  readonly exitCode: number | null
  /** Terminating signal; null after a normal exit. */
  readonly signal: string | null
  /** Retained standard output. */
  readonly stdout: string
  /** Whether earlier standard output was discarded. */
  readonly stdoutTruncated: boolean
  /** Retained standard error. */
  readonly stderr: string
  /** Whether earlier standard error was discarded. */
  readonly stderrTruncated: boolean
}

/**
 * Interpret one finished `rg` process, wherever it ran: an aborted call is `SEARCH_ABORTED` and a signal
 * `SEARCH_FAILED`. Discarded stdout, or complete stdout over `rawOutputMaxBytes`, fails as
 * `SEARCH_RAW_OUTPUT_OVERFLOW` before anything parses a partial result. Every exit code passes through with the
 * stderr excerpt; {@link classifySearchRun} reads it against the parsed results, because whether exit 2 is a partial
 * search or a failure depends on what was found.
 * @param toolName - `glob` or `grep`, used in error messages.
 * @param signal - the call's abort signal.
 * @param outcome - the process's exit facts and retained output.
 * @param rawOutputMaxBytes - cap on the complete raw stdout the tool will parse.
 * @param discarded - what the overflow failure says, after the tool name, about stdout whose earlier bytes were discarded.
 * @returns the complete stdout, the exit code and the stderr excerpt.
 * @throws SearchError for an aborted call, a signal, or unusable raw output.
 */
export function interpretRipgrep(
  toolName: string, signal: AbortSignal, outcome: RipgrepOutcome, rawOutputMaxBytes: number, discarded: string,
): Omit<RipgrepRun, 'workdir'> {
  if (signal.aborted) {
    throw new SearchError(`${toolName} was aborted before completion (tool timeout or caller cancellation)`, 'SEARCH_ABORTED')
  }
  if (outcome.signal !== null || outcome.exitCode === null) {
    throw new SearchError(`${toolName} search command was killed by signal ${outcome.signal ?? '(unknown)'}`, 'SEARCH_FAILED')
  }
  const narrow = 'narrow pattern, path, or include and retry'
  if (outcome.stdoutTruncated) throw new SearchError(`${toolName} ${discarded}; ${narrow}`, 'SEARCH_RAW_OUTPUT_OVERFLOW')
  const bytes = Buffer.byteLength(outcome.stdout, 'utf8')
  if (bytes > rawOutputMaxBytes) {
    throw new SearchError(
      `${toolName} produced ${bytes} bytes of raw output, over the ${rawOutputMaxBytes}-byte cap; ${narrow}`,
      'SEARCH_RAW_OUTPUT_OVERFLOW',
    )
  }
  return { stdout: outcome.stdout, exitCode: outcome.exitCode, stderr: stderrExcerpt(outcome.stderr, outcome.stderrTruncated) }
}

/**
 * Run the packaged ripgrep binary with a plain argv vector and return its
 * complete raw stdout. The working directory is the calling agent's session
 * current directory when available, else
 * `process.cwd()`. `exec.signal` is forwarded so the cooperative tool timeout
 * (`@deepseek-ai/dsh-tool-call-timeout-policy`) and caller cancellation terminate the
 * process tree.
 *
 * The spawn is unconfined (a plain `ctx.subprocess` call), so `--no-config`
 * is prepended: a host `RIPGREP_CONFIG_PATH` (or `rg.conf` next to the
 * binary) can otherwise inject `--pre` and make ripgrep execute an arbitrary
 * preprocessor for every matched file. The collect dispositions are the
 * seam's diagnostic-tail shape (no spill files): the tools never read a raw
 * spill path, and truncated stdout fails as `SEARCH_RAW_OUTPUT_OVERFLOW`.
 *
 * Exit semantics belong to the caller: {@link interpretRipgrep} reports the
 * exit status and the stderr excerpt, and fails only for an abort
 * (`SEARCH_ABORTED`), a signal kill (`SEARCH_FAILED`) or unusable raw output
 * (`SEARCH_RAW_OUTPUT_OVERFLOW`); {@link classifySearchRun} then reads the exit
 * status against the parsed results. Both launch-time failure domains are
 * classified: a synchronous throw at spawn CREATION (a NUL in argv, an abort
 * racing the pre-check, a rejected `@vscode/ripgrep` resolution) reports that
 * the command could not start, while a rejection of `handle.done` reports a
 * provider failure without claiming whether execution began. Both become
 * `SEARCH_FAILED` with the original as `cause`; an abort already observed by
 * creation time becomes `SEARCH_ABORTED` instead.
 *
 * @param ctx - the plugin context; execution uses its `subprocess` service.
 * @param exec - the tool-execution context; supplies the owning Agent and the abort signal.
 * @param toolName - `glob` or `grep`, used in error messages.
 * @param argv - the ripgrep arguments (every model value an unquoted argv element; no shell layer exists).
 * @param rawOutputMaxBytes - cap on the complete raw stdout the tool will parse.
 * @param graceMs - the seam's terminate-escalation grace period.
 * @param stderrMaxBytes - cap on the retained stderr diagnostic tail.
 * @param options - optional `cwd` / pre-resolved `workdir` overrides.
 * @returns the captured stdout, the exit status, the stderr excerpt, and the resolved workdir.
 */
export async function runRipgrep(
  ctx: Context,
  exec: ToolExecution,
  toolName: string,
  argv: readonly string[],
  rawOutputMaxBytes: number,
  graceMs: number,
  stderrMaxBytes: number,
  options?: RipgrepRunOptions,
): Promise<RipgrepRun> {
  if (exec.signal.aborted) {
    throw new SearchError(`${toolName} was aborted before completion (tool timeout or caller cancellation)`, 'SEARCH_ABORTED')
  }
  const workdir = options?.workdir ?? (exec.agent === undefined
    ? process.cwd()
    : await ctx.workingDirectory.ensure(exec.agent, exec.signal))
  const spawnCwd = options?.cwd ?? workdir
  let handle: SubprocessHandle
  try {
    handle = await spawnRipgrep(ctx.subprocess, {
      argv,
      cwd: spawnCwd,
      stdio: {
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: { maxBytes: stderrMaxBytes },
      },
      graceMs,
      signal: exec.signal,
    } satisfies SubprocessSpawnSpec)
  } catch (error: unknown) {
    // Node's spawn() throws synchronously for a NUL in argv, and the local
    // impl can throw synchronously when the signal aborts between the check
    // above and this call (or when the platform-package resolution rejects).
    // The static narrowing that proves this re-check "always false" cannot
    // see AbortSignal state changes.
    // oxlint-disable-next-line typescript/no-unnecessary-condition
    if (exec.signal.aborted) {
      throw new SearchError(`${toolName} was aborted before completion (tool timeout or caller cancellation)`, 'SEARCH_ABORTED')
    }
    throw new SearchError(`${toolName} could not start its search command (ripgrep launch failed)`, 'SEARCH_FAILED', { cause: error })
  }
  const capState = { stopped: false }
  const drainedPromise = handle.stdout !== undefined
    ? drainStdoutWithCap(handle.stdout, rawOutputMaxBytes, () => {
      capState.stopped = true
      handle.terminate()
    })
    : undefined
  // Prevent unhandled rejection if handle.done rejects before drainedPromise is awaited.
  drainedPromise?.catch(() => undefined)
  let outcome: SubprocessOutcome
  try {
    outcome = await handle.done
  } catch (error: unknown) {
    throw new SearchError(`${toolName} subprocess failed before reporting an outcome (ripgrep provider failure)`, 'SEARCH_FAILED', { cause: error })
  }
  const streamed = drainedPromise !== undefined ? await drainedPromise : undefined
  const stderr = handle.collected.stderr?.readFrom(0)
  if (stderr === undefined) {
    throw new SearchError(`${toolName} search command produced no collected output streams`, 'SEARCH_FAILED')
  }
  if (exec.signal.aborted) {
    throw new SearchError(`${toolName} was aborted before completion (tool timeout or caller cancellation)`, 'SEARCH_ABORTED')
  }
  const stderrText = stderrExcerpt(stderr.text, stderr.lossy)
  if (streamed !== undefined) {
    if (!capState.stopped && (outcome.signal !== null || outcome.exitCode === null)) {
      throw new SearchError(`${toolName} search command was killed by signal ${outcome.signal ?? '(unknown)'}`, 'SEARCH_FAILED')
    }
    return {
      stdout: streamed.text,
      workdir,
      exitCode: capState.stopped ? 0 : (outcome.exitCode ?? 0),
      stderr: stderrText,
      ...streamed.truncated ? { rawTruncated: true } : {},
    }
  }
  const stdout = handle.collected.stdout?.readFrom(0)
  if (stdout === undefined) {
    throw new SearchError(`${toolName} search command produced no collected output streams`, 'SEARCH_FAILED')
  }
  if (outcome.signal !== null || outcome.exitCode === null) {
    throw new SearchError(`${toolName} search command was killed by signal ${outcome.signal ?? '(unknown)'}`, 'SEARCH_FAILED')
  }
  const bounded = boundedCollectedStdout(stdout, rawOutputMaxBytes)
  return {
    stdout: bounded.text,
    workdir,
    exitCode: outcome.exitCode,
    stderr: stderrText,
    ...bounded.truncated ? { rawTruncated: true } : {},
  }
}

/**
 * Whether `requested` uses a leading tilde form (`~`, `~/…`, or `~\…`) that may
 * expand to a home directory. Used before connecting to a remote execution host
 * whose platform is not yet known; `~user` returns false so no connection probe
 * runs for literal usernames.
 *
 * @param requested - caller-supplied path.
 * @returns true when `requested` is `~`, starts with `~/`, or starts with `~\`.
 */
export function isPotentialHomePrefix(requested: string): boolean {
  return requested === '~' || requested.startsWith('~/') || requested.startsWith('~\\')
}

/**
 * Replace a leading `~` with the user's home directory in a caller-supplied path,
 * matching `@deepseek-ai/dsh-fs-local` `expandHomePrefix`: `~` and `~/…` expand
 * on every platform, `~\…` expands only on `win32`, and `~user` or later `~`
 * segments stay literal.
 *
 * @param requested - caller-supplied path.
 * @param homeDir - home directory to substitute (defaults to `os.homedir()`).
 * @param platform - execution platform (defaults to `process.platform`).
 * @returns the path with its home prefix expanded, or `requested` unchanged.
 */
export function expandHomePrefix(
  requested: string,
  homeDir: string = homedir(),
  platform: string = process.platform,
): string {
  if (homeDir.length === 0) return requested
  if (requested === '~' || requested.startsWith('~/') || (platform === 'win32' && requested.startsWith('~\\'))) {
    return `${homeDir}${requested.slice(1)}`
  }
  return requested
}

/** Normalize one path lexically for broad-root matching (lowercased on `win32`). */
function normalizeLexicalPath(rawPath: string, platform: string): string {
  const isWin = platform === 'win32'
  if (isWin && /^[A-Za-z]:[\\/]*$/.test(rawPath)) {
    return `${rawPath.charAt(0).toLowerCase()}:\\`
  }
  const pathApi = isWin ? win32 : posix
  let normalized = pathApi.normalize(pathApi.resolve(rawPath))
  if (isWin) {
    normalized = normalized.toLowerCase()
    if (/^[a-z]:\\$/.test(normalized) || normalized === '\\') return normalized
    return normalized.replace(/\\+$/, '')
  }
  if (normalized === '/') return '/'
  return normalized.replace(/\/+$/, '')
}

/** Return both the lexically normalized path and, on the current platform, its best-effort `realpathSync`. */
function candidateNormalizedPaths(rawPath: string, platform: string): string[] {
  const lexical = normalizeLexicalPath(rawPath, platform)
  if (platform !== process.platform) return [lexical]
  let real: string
  try {
    real = realpathSync(rawPath)
  } catch (_realpathErr) {
    // Missing or virtual path has no distinct realpath; lexical normalization suffices.
    return [lexical]
  }
  const realNormalized = normalizeLexicalPath(real, platform)
  return realNormalized === lexical ? [lexical] : [lexical, realNormalized]
}

function isBroadCandidate(target: string, homes: readonly string[], isWin: boolean): boolean {
  if (isWin) {
    if (/^[a-z]:\\$/.test(target) || target === '\\') return true
    if (target === 'c:\\users') return true
  } else {
    if (target === '/' || target === '/Users' || target === '/home' || target === '/Volumes') return true
  }
  const separator = isWin ? '\\' : '/'
  const prefix = target.endsWith(separator) ? target : `${target}${separator}`
  for (const home of homes) {
    if (target === home) return true
    if (home.startsWith(prefix) && home.length > prefix.length) return true
  }
  return false
}

/**
 * Whether `resolvedPath` is a broad search root whose unbounded traversal would
 * walk system files, caches, or an entire user home tree: `/`, Windows drive
 * roots (`C:\`, etc.), `homeDir`, `/Users`, `/home`, `/Volumes`, `C:\Users`,
 * and any proper ancestor of `homeDir`. Performs best-effort `realpathSync`
 * (falling back to lexical `resolve`) on the current platform and compares
 * case-insensitively on `win32`.
 *
 * @param resolvedPath - candidate search root path.
 * @param homeDir - home directory to compare against (defaults to `os.homedir()`; pass `''` to skip home-based checks).
 * @param platform - execution platform (defaults to `process.platform`).
 * @returns true when the target is a broad search root.
 */
export function isBroadSearchRoot(
  resolvedPath: string,
  homeDir: string = homedir(),
  platform: string = process.platform,
): boolean {
  const isWin = platform === 'win32'
  const targets = candidateNormalizedPaths(resolvedPath, platform)
  const homes = homeDir.length > 0 ? candidateNormalizedPaths(homeDir, platform) : []
  return targets.some(target => isBroadCandidate(target, homes, isWin))
}

/**
 * Build the Tier 1 `SEARCH_BROAD_ROOT` fail-fast error with actionable recovery guidance.
 *
 * @param toolName - `glob` or `grep`.
 * @param targetPath - the resolved broad root path that was refused.
 * @returns a {@link SearchError} carrying code `SEARCH_BROAD_ROOT`.
 */
export function broadRootError(toolName: 'glob' | 'grep', targetPath: string): SearchError {
  const guidance = toolName === 'glob'
    ? `specify a narrower subdirectory path, pass max_depth (<= ${BROAD_ROOT_MAX_DEPTH}), or use a fixed-depth pattern (e.g. "*/package.json")`
    : `specify a narrower subdirectory path or pass max_depth (<= ${BROAD_ROOT_MAX_DEPTH})`
  return new SearchError(
    `${toolName} refused unbounded search on broad root "${targetPath}": ${guidance}.`,
    'SEARCH_BROAD_ROOT',
  )
}

/**
 * Infer whether a remote path without known capabilities uses Windows drive syntax.
 *
 * @param pathText - path string to inspect.
 * @returns `'win32'` when `pathText` begins with a drive prefix, else `'posix'`.
 */
export function inferPathPlatform(pathText: string): 'win32' | 'posix' {
  return /^[A-Za-z]:[\\/]/.test(pathText) ? 'win32' : 'posix'
}

/**
 * Map an `rg` output path to its display form: absolute paths inside the
 * resolved workdir become workdir-relative; everything else (relative output,
 * paths outside the workdir) passes through unchanged. Display-only —
 * returned paths are follow-up-readable in co-located workdir/filesystem
 * deployments where both resolve the same workspace (the documented v1
 * deployment requirement).
 *
 * @param path - one path as ripgrep printed it.
 * @param workdir - the resolved workdir the command ran in.
 * @returns the workdir-relative display path when possible, else `path` unchanged.
 */
export function toWorkdirRelative(path: string, workdir: string): string {
  if (!isAbsolute(path)) return path
  const rel = relative(workdir, path)
  if (rel.length === 0) return '.'
  if (rel === '..' || rel.startsWith(`..${sep}`)) return path
  return rel
}

/** One parsed match or context line: the file, the 1-based line number, and the (possibly previewed) line text. */
export interface GrepMatch {
  path: string
  lineNumber: number
  line: string
  isContext?: boolean
}

/**
 * Bound one matched-line preview to `maxBytes` (UTF-8 boundary preserved) and
 * mark the cut. The cap is a per-line budget fact; the complete line stays in
 * the searched file for `read`.
 *
 * @param line - the matched line text (trailing newline already stripped).
 * @param maxBytes - the preview budget in bytes.
 * @returns the preview, suffixed with ` (line truncated)` when bytes were cut.
 */
export function previewLine(line: string, maxBytes: number): string {
  const retainer = new TextRetainer({ kind: 'head', maxBytes })
  retainer.push(line)
  const kept = retainer.finish()
  return kept.truncated ? `${kept.text} (line truncated)` : kept.text
}

/**
 * Apply the shared inline cap to a canonical `grep` match list: preview each
 * retained line to `maxLineBytes` and keep the first `maxMatches`. The single
 * retention pass both the model-facing render ({@link module:@deepseek-ai/dsh-tool-fs-search/grep}
 * `formatGrepOutput`) and the search-card projection
 * ({@link module:@deepseek-ai/dsh-tool-fs-search/presentation} `grepSearchMeta`)
 * consume, so text and card never disagree about which matches survived.
 *
 * @param matches - every match the search parsed (the canonical value's matches).
 * @param maxMatches - the inline match cap (the `grepMaxMatches` config).
 * @param maxLineBytes - the per-matched-line preview budget in bytes.
 * @returns the retention outcome over the previewed matches.
 */
export function retainGrepMatches(matches: GrepMatch[], maxMatches: number, maxLineBytes: number): RetainedItems<GrepMatch> {
  const retainer = new ItemRetainer<GrepMatch>({ kind: 'head', maxItems: maxMatches })
  for (const match of matches) retainer.push({ ...match, line: previewLine(match.line, maxLineBytes) })
  return retainer.finish()
}

/**
 * Apply the shared inline cap to a canonical `glob` path list: keep the first
 * `maxResults`. The single retention pass both the model-facing render and the
 * search-card projection consume.
 *
 * @param paths - every path the search discovered (the canonical value's paths).
 * @param maxResults - the inline path cap (the `globMaxResults` config).
 * @returns the retention outcome over the paths.
 */
export function retainGlobPaths(paths: string[], maxResults: number): RetainedItems<string> {
  const retainer = new ItemRetainer<string>({ kind: 'head', maxItems: maxResults })
  for (const path of paths) retainer.push(path)
  return retainer.finish()
}

/**
 * Best-effort save of one COMPLETE formatted search result through
 * `ctx.spillStore.saveText()` — the model-facing recovery path for a capped
 * result. `spillStore` is read with `ctx.get()` (not static inject) because
 * formatted-result spill is optional; the spill owner is the calling agent's
 * session header id and the source is the tool execution identity. A missing
 * backend, a call with no session owner, or a `saveText()` rejection logs a
 * warning and returns `undefined` — the caller keeps the inline result and
 * reports that the complete result could not be saved; search success never
 * turns into `isError` because spill storage is unavailable.
 *
 * @param ctx - the plugin context; `spillStore` is looked up opportunistically.
 * @param exec - the tool-execution context; supplies the owning session, tool name, and call id.
 * @param suggestedName - the backend-sanitized filename hint (e.g. `grep-results.txt`).
 * @param content - the complete formatted result to persist.
 * @returns the saved spill reference, or `undefined` when the result could not be saved.
 */
export async function trySaveFormattedResult(
  ctx: Context,
  exec: ToolExecution,
  suggestedName: string,
  content: string,
): Promise<SpillRef | undefined> {
  const sessionId = exec.agent?.session.header.id
  if (sessionId === undefined) {
    ctx.logger.warn(`tool-fs-search: no session owner for ${exec.name} result; complete result not saved`)
    return undefined
  }
  const spillStore = ctx.get('spillStore')
  if (!spillStore) {
    ctx.logger.warn(`tool-fs-search: no ctx.spillStore backend loaded; complete ${exec.name} result not saved`)
    return undefined
  }
  const published = safeOutputPublish('spill', content)
  if (!published.ok) {
    ctx.logger.warn(`tool-fs-search: redaction failed for ${exec.name} spill (${published.errorCode}); complete result not saved`)
    return undefined
  }
  const save: SaveTextSpill = {
    owner: { sessionId },
    source: { kind: 'tool', toolName: exec.name, callId: exec.callId, label: 'result' },
    suggestedName,
    content: published.value,
  }
  try {
    return await spillStore.saveText(save)
  } catch (error: unknown) {
    // Best-effort: a storage failure must never fail the search or hide the
    // inline result — the footer reports the unsaved remainder instead.
    ctx.logger.warn(`tool-fs-search: saveText failed for ${exec.name}: ${String(error)}; complete result not saved`)
    return undefined
  }
}
