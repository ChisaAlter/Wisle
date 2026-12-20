/**
 * `glob` and `grep` on a non-local execution host: one self-contained function, run through `ctx.execHosts`,
 * starts the ripgrep executable the exec host's provider installed (`host.ripgrep`) through `host.exec`, with the
 * argv the local search builds. This host then interprets the outcome with {@link interpretRipgrep}, as the local
 * search does. The `@deepseek-ai/dsh-exec-host` package is a development dependency imported only for types; the
 * service is read with `ctx.get('execHosts')`.
 *
 * A search carries no sandbox policy: ripgrep started with `--no-config` only reads, so a policy would confine nothing
 * a search does.
 * @module @deepseek-ai/dsh-tool-fs-search/exec-host
 */

import { posix, win32 } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ExecHostContext, ExecHostExecResult, ExecHostRegistry, ExecHostRemoteFailure, ExecHostRunner } from '@deepseek-ai/dsh-exec-host'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { HostUnavailableError, type ToolHostTarget, type ToolExecution } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import {
  SearchError,
  expandHomePrefix,
  inferPathPlatform,
  interpretRipgrep,
  isBroadSearchRoot,
  isPotentialHomePrefix,
  type RipgrepRun,
} from './search-core.ts'

/** One search of {@link execHostSearch}: ripgrep arguments, working directory, raw output cap, and optional glob behavior. */
export interface ExecHostSearchRequest {
  readonly argv: readonly string[]
  readonly cwd: string | undefined
  readonly rawOutputMaxBytes: number
  /** When true, perform bounded JS-side `host.fs.stat` ascending `mtimeMs` sorting on non-truncated stdout. */
  readonly sortByMtime?: boolean
  /** When true, move a trailing `-- <dir>` target into `cwd` (excluding `.` and VCS dirs) for relative multi-segment glob parity. */
  readonly resolveTargetDir?: boolean
}

/** The outcome of one exec-host search: ripgrep's exec result, the base workdir, and any directory target used as `rg` cwd. */
export type ExecHostSearchResult = ExecHostExecResult & {
  readonly workdir: string
  readonly targetCwd?: string | undefined
}

/** Per-call options for {@link ExecHostSearchClient.search}. */
export interface ExecHostSearchOptions {
  /** Sort discovered paths ascending by `mtimeMs` on the daemon (bounded to 10,000 files, concurrency 32). */
  readonly sortByMtime?: boolean
  /** Move a trailing `-- <dir>` target into `rg` `cwd` on the daemon when it resolves to an existing directory. */
  readonly resolveTargetDir?: boolean
}

/**
 * Exec-host side of both tools; sent as source text, so it references only its parameters. It runs ripgrep with
 * `--no-config` before the request's arguments, so a configuration file on that machine cannot add a preprocessor.
 * For `glob` calls, it also mirrors local directory-target `cwd` handling and performs bounded `host.fs.stat`
 * (with `host.fs.lstat` fallback) ascending `mtimeMs` sorting on non-truncated stdout within `rawOutputMaxBytes`.
 * @param request - ripgrep arguments, working directory, byte cap, and optional glob flags.
 * @param host - the exec-host context the daemon passes to the function.
 * @returns ripgrep's exec result, the base working directory, and any resolved target directory.
 * @throws Error when the exec host has no ripgrep executable, or the exec call's own failure.
 */
export async function execHostSearch(request: ExecHostSearchRequest, host: ExecHostContext): Promise<ExecHostSearchResult> {
  if (host.ripgrep === undefined) {
    throw new Error(`ripgrep is not installed on this ${host.platform} machine: its exec-host provider could not install it, `
      + 'or @vscode/ripgrep has no build for its architecture; the Harness log names the cause')
  }
  const workdir = request.cwd ?? host.cwd
  let rgArgv: readonly string[] = request.argv
  let rgCwd = workdir
  let targetCwd: string | undefined

  if (request.resolveTargetDir === true && rgArgv.length >= 2 && rgArgv[rgArgv.length - 2] === '--') {
    const candidatePath = rgArgv[rgArgv.length - 1]
    if (candidatePath !== undefined && candidatePath !== '.' && candidatePath !== './' && candidatePath !== '.\\') {
      const resolvedCandidate = host.path.resolve(workdir, candidatePath)
      const vcsNames = ['.git', '.svn', '.hg', '.bzr', '.jj', '.sl']
      const insideVcs = resolvedCandidate.split(/[\\/]+/).some(segment => vcsNames.includes(segment))
      if (!insideVcs) {
        let info: { isDirectory(): boolean } | undefined
        try {
          info = await host.fs.stat(resolvedCandidate)
        } catch (_statErr) {
          // Keep `-- <path>` intact so ripgrep emits its normal diagnostics for missing or inaccessible targets.
        }
        if (info?.isDirectory() === true) {
          rgArgv = rgArgv.slice(0, -2)
          rgCwd = resolvedCandidate
          targetCwd = resolvedCandidate
        }
      }
    }
  }

  const execResult = await host.exec([host.ripgrep, '--no-config', ...rgArgv], { cwd: rgCwd })
  const maxSortFiles = 10_000
  const statConcurrency = 32

  if (
    request.sortByMtime === true
    && !execResult.stdoutTruncated
    && (execResult.exitCode === 0 || execResult.exitCode === 2)
    && Buffer.byteLength(execResult.stdout, 'utf8') <= request.rawOutputMaxBytes
  ) {
    const lines = execResult.stdout.split('\n').filter(line => line.length > 0)
    if (lines.length > 1 && lines.length <= maxSortFiles) {
      const items = lines.map((line) => {
        const lineIsAbs = host.path.isAbsolute(line)
        const candidate = targetCwd !== undefined && !lineIsAbs ? host.path.join(targetCwd, line) : line
        const fsPath = lineIsAbs ? line : host.path.join(rgCwd, line)
        let displayPath = candidate
        if (host.path.isAbsolute(candidate)) {
          const rel = host.path.relative(workdir, candidate)
          if (rel.length === 0) displayPath = '.'
          else if (rel === '..' || rel.startsWith(`..${host.path.sep}`)) displayPath = candidate
          else displayPath = rel
        }
        return { line, fsPath, displayPath, mtimeMs: Number.POSITIVE_INFINITY }
      })

      let statSuccessCount = 0
      let nextIndex = 0
      const workerCount = Math.min(statConcurrency, items.length)

      const readMtime = async (filePath: string): Promise<number | undefined> => {
        try {
          return (await host.fs.stat(filePath)).mtimeMs
        } catch (_statErr) {
          // Broken symlink or vanished entry: fall back to lstat.
        }
        try {
          return (await host.fs.lstat(filePath)).mtimeMs
        } catch (_lstatErr) {
          // Virtual or inaccessible path: leave mtime unset.
          return undefined
        }
      }

      const worker = async (): Promise<void> => {
        while (true) {
          const index = nextIndex
          if (index >= items.length) return
          nextIndex += 1
          const item = items[index]
          if (item === undefined) return
          const mtime = await readMtime(item.fsPath)
          if (mtime !== undefined) {
            item.mtimeMs = mtime
            statSuccessCount += 1
          }
        }
      }

      await Promise.all(Array.from({ length: workerCount }, () => worker()))

      if (statSuccessCount > 0) {
        items.sort((a, b) => {
          if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs
          if (a.displayPath < b.displayPath) return -1
          if (a.displayPath > b.displayPath) return 1
          return 0
        })
        const suffix = execResult.stdout.endsWith('\n') ? '\n' : ''
        const sortedStdout = `${items.map(item => item.line).join('\n')}${suffix}`
        return {
          ...execResult,
          stdout: sortedStdout,
          workdir,
          ...targetCwd !== undefined ? { targetCwd } : {},
        }
      }
    }
  }

  return {
    ...execResult,
    workdir,
    ...targetCwd !== undefined ? { targetCwd } : {},
  }
}

/** Valid result of {@link execHostSearch}. */
const searchResult = z.object({
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable(),
  stdout: z.string(),
  stderr: z.string(),
  stdoutTruncated: z.boolean(),
  stderrTruncated: z.boolean(),
  workdir: z.string(),
  targetCwd: z.string().optional(),
})

/** Resolved remote target facts returned by {@link ExecHostSearchClient.resolveTarget}. */
export interface ExecHostResolvedTarget {
  /** Expanded path to pass to `buildGlobCommand` / `buildGrepCommand`, or `undefined` when no path was supplied. */
  readonly expandedPath: string | undefined
  /** Whether the resolved target matches a broad search root. */
  readonly broadRoot: boolean
  /** Resolved path string used in `SEARCH_BROAD_ROOT` diagnostics when known. */
  readonly resolvedTarget: string | undefined
}

/**
 * Exec-host search client created per tool: resolves tilde targets lazily via
 * `execHosts.capabilities` (ONLY when `path` starts with `~`) and runs ripgrep
 * on the target execution host.
 */
export interface ExecHostSearchClient {
  /**
   * Resolve a caller-supplied path for an exec-host call. Calls `execHosts.capabilities`
   * ONLY when `requestedPath` starts with a potential home prefix (`~`, `~/`, `~\`) so
   * non-tilde paths never trigger unprompted remote connections or SSH host-key prompts.
   */
  resolveTarget(
    exec: ToolExecution,
    target: ToolHostTarget,
    toolName: 'glob' | 'grep',
    requestedPath: string | undefined,
  ): Promise<ExecHostResolvedTarget>

  /**
   * Run one ripgrep command on the exec host a call targets, in the target's working directory.
   * @throws HostUnavailableError without an exec-host service; SearchError for a failed, aborted or over-cap
   *   search, and `SEARCH_RAW_OUTPUT_OVERFLOW` when the exec host discarded stdout; the service's own `HarnessError`
   *   when the exec host cannot run the search or its outcome is unknown.
   */
  search(
    exec: ToolExecution,
    target: ToolHostTarget,
    toolName: 'glob' | 'grep',
    argv: readonly string[],
    rawOutputMaxBytes: number,
    options?: ExecHostSearchOptions,
  ): Promise<RipgrepRun>
}

/**
 * Create one tool's exec-host search client. It defines {@link execHostSearch} once each time an `execHosts` service
 * loads, and drops that definition when the service unloads.
 * @param ctx - the plugin context; the definition's lifetime is an `execHosts` injection scoped to it.
 * @returns the search client the tool uses for calls targeting an exec host.
 */
export function createExecHostSearch(ctx: Context): ExecHostSearchClient {
  let defined: {
    readonly execHosts: ExecHostRegistry
    readonly run: ExecHostRunner<ExecHostSearchRequest, ExecHostSearchResult>
  } | undefined
  ctx.inject(['execHosts'], (scoped) => {
    defined = { execHosts: scoped.execHosts, run: scoped.execHosts.define(execHostSearch, { result: searchResult }) }
    // One registry provides `execHosts` at a time, so its unload clears its own definition.
    scoped.effect(() => () => { defined = undefined })
  })

  return {
    async resolveTarget(exec, target, toolName, requestedPath): Promise<ExecHostResolvedTarget> {
      if (defined === undefined) throw new HostUnavailableError(target.id)
      const { execHosts } = defined
      if (requestedPath !== undefined && isPotentialHomePrefix(requestedPath)) {
        if (typeof execHosts.capabilities !== 'function') {
          return { expandedPath: requestedPath, broadRoot: false, resolvedTarget: undefined }
        }
        let caps
        try {
          caps = await execHosts.capabilities(execHosts.handle(target.id), { signal: exec.signal })
        } catch (error: unknown) {
          if (exec.signal.aborted) {
            throw new SearchError(`${toolName} was aborted before completion (tool timeout or caller cancellation)`, 'SEARCH_ABORTED', { cause: error })
          }
          throw error
        }
        const expandedPath = expandHomePrefix(requestedPath, caps.home, caps.platform)
        const pathApi = caps.platform === 'win32' ? win32 : posix
        const baseCwd = target.cwd ?? caps.cwd
        const resolvedTarget = pathApi.resolve(baseCwd, expandedPath)
        const broadRoot = isBroadSearchRoot(resolvedTarget, caps.home, caps.platform)
        return { expandedPath, broadRoot, resolvedTarget }
      }

      if (requestedPath !== undefined) {
        const pathPlatform = inferPathPlatform(requestedPath) === 'win32' || (target.cwd !== undefined && inferPathPlatform(target.cwd) === 'win32')
          ? 'win32'
          : 'posix'
        const pathApi = pathPlatform === 'win32' ? win32 : posix
        if (pathApi.isAbsolute(requestedPath)) {
          const resolvedTarget = pathApi.resolve(requestedPath)
          return {
            expandedPath: requestedPath,
            broadRoot: isBroadSearchRoot(resolvedTarget, '', pathPlatform),
            resolvedTarget,
          }
        }
        if (target.cwd !== undefined) {
          const resolvedTarget = pathApi.resolve(target.cwd, requestedPath)
          return {
            expandedPath: requestedPath,
            broadRoot: isBroadSearchRoot(resolvedTarget, '', pathPlatform),
            resolvedTarget,
          }
        }
        return { expandedPath: requestedPath, broadRoot: false, resolvedTarget: undefined }
      }

      if (target.cwd !== undefined) {
        const pathPlatform = inferPathPlatform(target.cwd)
        const pathApi = pathPlatform === 'win32' ? win32 : posix
        const resolvedTarget = pathApi.resolve(target.cwd)
        return {
          expandedPath: undefined,
          broadRoot: isBroadSearchRoot(resolvedTarget, '', pathPlatform),
          resolvedTarget,
        }
      }

      return { expandedPath: undefined, broadRoot: false, resolvedTarget: undefined }
    },

    async search(exec, target, toolName, argv, rawOutputMaxBytes, options): Promise<RipgrepRun> {
      if (defined === undefined) throw new HostUnavailableError(target.id)
      const { execHosts, run } = defined
      let result: ExecHostSearchResult
      try {
        result = await run(
          execHosts.handle(target.id),
          {
            argv,
            cwd: target.cwd,
            rawOutputMaxBytes,
            ...options?.sortByMtime === true ? { sortByMtime: true } : {},
            ...options?.resolveTargetDir === true ? { resolveTargetDir: true } : {},
          },
          { signal: exec.signal },
        )
      } catch (error: unknown) {
        if (exec.signal.aborted) {
          throw new SearchError(`${toolName} was aborted before completion (tool timeout or caller cancellation)`, 'SEARCH_ABORTED', { cause: error })
        }
        const failure = error instanceof HarnessError && error.code === 'EXEC_HOST_RUN_FAILED'
          ? (error as HarnessError & { readonly remote?: ExecHostRemoteFailure }).remote
          : undefined
        if (failure === undefined) throw error
        throw new SearchError(`${toolName} search failed: ${failure.message}`, 'SEARCH_FAILED', { cause: error })
      }
      const discarded = 'produced more raw output than the exec host returns, so the exec host discarded earlier output'
      return {
        ...interpretRipgrep(toolName, exec.signal, result, rawOutputMaxBytes, discarded),
        workdir: result.workdir,
        ...result.targetCwd !== undefined ? { targetCwd: result.targetCwd } : {},
      }
    },
  }
}
