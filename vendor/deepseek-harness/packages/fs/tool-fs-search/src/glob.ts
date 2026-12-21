/**
 * The model-facing `glob` tool: discover files whose paths match a glob
 * pattern, sorted by modification time. Execution spawns the packaged
 * ripgrep binary (`@vscode/ripgrep`) directly through the subprocess seam
 * with a plain argv vector — this module owns the model-facing schema,
 * argument validation, argv construction, result parsing, inline sampling,
 * and formatting; process concerns (spawn execution, tree termination,
 * environment scrubbing, output capture) stay behind `ctx.subprocess`.
 * @module @deepseek-ai/dsh-tool-fs-search/glob
 */

import type { Context } from '@deepseek-ai/cordis'
import { lstat, stat } from 'node:fs/promises'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { ToolArgsError, defineTool } from '@deepseek-ai/dsh-tools'
import type { GenericCallView, SearchResultView, ToolResult } from '@deepseek-ai/dsh-tools'
import type { SpillRef } from '@deepseek-ai/dsh-spill'
import {
  BROAD_ROOT_EXCLUDES,
  BROAD_ROOT_MAX_DEPTH,
  SearchError,
  broadRootError,
  classifySearchRun,
  expandHomePrefix,
  isBroadSearchRoot,
  runRipgrep,
  toWorkdirRelative,
  trySaveFormattedResult,
  withPartialDiagnostics,
} from './search-core.ts'
import { globSearchMeta, searchViewFromMeta } from './presentation.ts'
import { acceptedDirectCallValue } from './direct-call.ts'
import { createExecHostSearch } from './exec-host.ts'

/**
 * Default cap on paths retained inline by one `glob` call (the `globMaxResults`
 * config), matching Claude Code's default `GlobTool` result limit.
 */
export const GLOB_MAX_RESULTS = 100

/** Maximum path count eligible for JS-side `stat()` modification-time sorting. */
export const GLOB_MTIME_SORT_MAX_FILES = 10_000

/** Maximum concurrent `stat()` / `lstat()` calls in flight while sorting glob paths. */
export const GLOB_MTIME_STAT_CONCURRENCY = 32

/**
 * Directory names ripgrep must never descend into for a discovery listing: VCS
 * metadata stores. `--no-ignore --hidden` would otherwise surface them in every
 * broad search. Each name is excluded with TWO negated `--glob`s (see
 * {@link buildGlobCommand}): an any-depth directory glob that matches — and
 * prunes — the directory during traversal, and a contents glob that still
 * excludes the internals when the search root itself is at or inside the
 * directory (an explicit `path` of `.git` or `sub/.git`), where the prune glob
 * alone never matches.
 */
export const GLOB_VCS_EXCLUDES: readonly string[] = ['.git', '.svn', '.hg', '.bzr', '.jj', '.sl']

/** Resolved glob-tool caps — plugin config after defaulting (see `Config` in index.ts). */
export interface GlobToolCaps {
  /** Whether over-cap pages are sampled across top-level entries instead of taking the modification-time head. */
  sampleOverCapGlobResults: boolean
  /** Max paths retained inline; later paths go to the formatted spill file. */
  maxResults: number
  /** Max bytes of serialized `presentationMeta`; trailing paths drop past it. */
  maxMetaBytes: number
  /** Cap on the complete raw `rg` stdout the tool will parse. */
  rawOutputMaxBytes: number
  /** Terminate-escalation grace period (ms) for the search process. */
  graceMs: number
  /** Cap on the retained stderr diagnostic tail. */
  stderrMaxBytes: number
  /** Cooperative tool-call budget (ms) attached as `ToolDefinition.timeoutMs`. */
  timeoutMs: number
}

/** Validated `glob` arguments. */
export interface GlobInput {
  pattern: string
  path?: string
  noIgnore?: boolean
  max_depth?: number
}

/** Optional command-building flags for {@link buildGlobCommand}. */
export interface GlobCommandOptions {
  /**
   * Apply Tier 2 broad-root protections (exclude heavy OS/cache directories and
   * omit `--hidden` when the pattern does not target dot-entries) whenever
   * `input.noIgnore !== true`.
   */
  readonly broadRoot?: boolean
}

/** One entry queued for bounded JS-side modification-time sorting. */
export interface SortableGlobEntry {
  readonly displayPath: string
  readonly fsPath: string
}

/** Outcome of {@link sortGlobPathsByMtime}. */
export interface SortGlobPathsResult {
  readonly paths: string[]
  readonly sorted: boolean
  readonly statSuccessCount: number
}

/** The canonical `glob` value a direct call produced, read back for over-cap staging. */
interface GlobValue {
  root: string
  paths: string[]
  /** Diagnostics of a partial search; absent when every path was searched. */
  incomplete?: string
  rawTruncated?: boolean
}

/**
 * Validate value constraints the schema DSL can't express: a non-blank
 * `pattern`, a non-blank `path` when given, and a positive integer `max_depth`
 * when given. Throws `ToolArgsError` (`INVALID_ARGS`) otherwise.
 *
 * @param args - the schema-validated `glob` arguments.
 * @returns the accepted input with optional fields preserved when provided.
 */
export function parseGlobArgs(args: { pattern: string; path?: string; noIgnore?: boolean; max_depth?: number }): GlobInput {
  if (args.pattern.trim().length === 0) throw new ToolArgsError(['pattern must be a non-empty string'])
  if (args.path !== undefined && args.path.trim().length === 0) throw new ToolArgsError(['path must be a non-empty string when given'])
  if (args.max_depth !== undefined && (!Number.isInteger(args.max_depth) || args.max_depth < 1)) {
    throw new ToolArgsError(['max_depth must be a positive integer'])
  }
  return {
    pattern: args.pattern,
    ...args.path !== undefined ? { path: args.path } : {},
    ...args.noIgnore !== undefined ? { noIgnore: args.noIgnore } : {},
    ...args.max_depth !== undefined ? { max_depth: args.max_depth } : {},
  }
}

/**
 * Combine an explicit user `max_depth` with a pattern-derived depth bound via
 * `Math.min` when both exist, preserving whichever bound is present otherwise.
 *
 * @param userMaxDepth - caller-supplied `max_depth`.
 * @param derivedMaxDepth - depth derived from the glob pattern.
 * @returns the effective positive integer `--max-depth`, or `undefined`.
 */
export function combineMaxDepth(userMaxDepth?: number, derivedMaxDepth?: number): number | undefined {
  if (userMaxDepth !== undefined && derivedMaxDepth !== undefined) {
    return Math.min(userMaxDepth, derivedMaxDepth)
  }
  return userMaxDepth ?? derivedMaxDepth
}

/**
 * Whether a glob pattern explicitly targets hidden (dot-prefixed) entries
 * (excluding `.` and `..` path segments), used to decide whether Tier 2
 * broad-root shallow scans should retain `--hidden`.
 *
 * @param pattern - the glob pattern.
 * @returns true when at least one segment or brace alternative targets a dot-entry.
 */
export function globTargetsHidden(pattern: string): boolean {
  for (const segment of pattern.split('/')) {
    if (segment.length === 0 || segment === '.' || segment === '..') continue
    if (segment.startsWith('.')) return true
    if (segment.includes('{') && /[{,]\.(?![.},])/.test(segment)) return true
  }
  return false
}

/**
 * Derive a conservative `--max-depth` traversal bound for a fixed-depth relative
 * glob pattern. Only patterns whose maximum match depth is unambiguous and exact
 * receive a bound (e.g. `*\/package.json` → 2, `./*\/package.json` → 2, `a/b/*.ts` → 3).
 * Basename-only patterns (no `/`), negated patterns (`!…`), recursive `**` patterns,
 * trailing-slash directory patterns, parent traversal (`..`), absolute/drive paths,
 * backslash-containing patterns, character classes (`[...]` — where negated classes
 * like `[^x]`/`[!x]` or ASCII ranges spanning `/` such as `[.-0]` can match path
 * separators in ripgrep), and patterns with `/` inside braces or unbalanced braces
 * return `undefined` so traversal is never over-pruned.
 *
 * @param pattern - the model-supplied glob pattern.
 * @returns the positive integer `--max-depth` bound, or `undefined` when unbounded.
 */
export function deriveGlobMaxDepth(pattern: string): number | undefined {
  if (pattern.length === 0) return undefined
  if (pattern.startsWith('!') || pattern.startsWith('/')) return undefined
  if (pattern.includes('\\') || pattern.includes('**')) return undefined
  if (pattern.includes('[') || pattern.includes(']')) return undefined
  if (/^[A-Za-z]:/.test(pattern)) return undefined
  if (!pattern.includes('/')) return undefined

  let braceDepth = 0
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '{') {
      braceDepth += 1
    } else if (ch === '}') {
      if (braceDepth === 0) return undefined
      braceDepth -= 1
    } else if (ch === '/' && braceDepth > 0) {
      return undefined
    }
  }
  if (braceDepth !== 0) return undefined

  const rawSegments = pattern.split('/')
  if (rawSegments.some(segment => segment.length === 0)) return undefined

  let start = 0
  while (start < rawSegments.length && rawSegments[start] === '.') start += 1
  const segments = rawSegments.slice(start)
  if (segments.length === 0) return undefined
  if (segments.some(segment => segment === '.' || segment === '..')) return undefined

  return segments.length
}

/** Whether any lexical segment of `targetPath` names an excluded VCS metadata directory. */
function isInsideVcsExclude(targetPath: string): boolean {
  return targetPath.split(/[\\/]+/).some(segment => GLOB_VCS_EXCLUDES.includes(segment))
}

/**
 * Decide whether `rg` should run with the resolved `path` directory as its `cwd`
 * (omitting `-- <path>` so relative multi-segment globs match against paths relative
 * to `path`) or keep `workdir` as `cwd` with `-- <path>`. Expands leading `~`
 * prefixes before resolving and evaluates broad-root classification prior to
 * calling `stat` so Tier 1 refusals short-circuit in 0ms.
 *
 * Keeps `-- <path>` for bare `.`, paths at or inside a VCS-excluded directory,
 * single-file targets, and missing/inaccessible (or virtual test) paths so VCS
 * exclusion and ripgrep's own `SEARCH_FAILED` diagnostics stay intact.
 *
 * @param inputPath - optional caller-supplied search path.
 * @param workdir - resolved session working directory.
 * @param options - optional home/platform overrides and Tier 1 fail-fast flag.
 * @returns the resolved target directory/argv facts and broad-root flag.
 */
export async function resolveGlobSearchTarget(
  inputPath: string | undefined,
  workdir: string,
  options?: {
    readonly homeDir?: string
    readonly platform?: string
    readonly failOnBroadRoot?: boolean
  },
): Promise<{
  targetCwd?: string
  argvPath?: string
  resolvedTarget: string
  expandedPath?: string
  broadRoot: boolean
}> {
  if (inputPath === undefined) {
    const resolvedTarget = resolve(workdir)
    const broadRoot = isBroadSearchRoot(resolvedTarget, options?.homeDir, options?.platform)
    if (broadRoot && options?.failOnBroadRoot === true) {
      throw broadRootError('glob', resolvedTarget)
    }
    return { resolvedTarget, broadRoot }
  }
  const expanded = expandHomePrefix(inputPath, options?.homeDir, options?.platform)
  if (expanded === '.' || expanded === './' || expanded === '.\\') {
    const resolvedTarget = resolve(workdir)
    const broadRoot = isBroadSearchRoot(resolvedTarget, options?.homeDir, options?.platform)
    if (broadRoot && options?.failOnBroadRoot === true) {
      throw broadRootError('glob', resolvedTarget)
    }
    return { argvPath: expanded, resolvedTarget, expandedPath: expanded, broadRoot }
  }
  const resolvedPath = resolve(workdir, expanded)
  const broadRoot = isBroadSearchRoot(resolvedPath, options?.homeDir, options?.platform)
  if (broadRoot && options?.failOnBroadRoot === true) {
    throw broadRootError('glob', resolvedPath)
  }
  if (isInsideVcsExclude(resolvedPath)) {
    return { argvPath: expanded, resolvedTarget: resolvedPath, expandedPath: expanded, broadRoot }
  }
  try {
    const info = await stat(resolvedPath)
    if (info.isDirectory()) return { targetCwd: resolvedPath, resolvedTarget: resolvedPath, expandedPath: expanded, broadRoot }
    return { argvPath: expanded, resolvedTarget: resolvedPath, expandedPath: expanded, broadRoot }
  } catch (_statErr) {
    // Missing, inaccessible, or virtual test path falls back to `-- <path>` for ripgrep diagnostics.
    return { argvPath: expanded, resolvedTarget: resolvedPath, expandedPath: expanded, broadRoot }
  }
}

/**
 * Sort discovered glob paths ascending by modification time (`mtimeMs`, oldest
 * first) with concurrency-bounded `stat()` (falling back to `lstat()` for broken
 * symlinks). Preserves original ripgrep order verbatim when `entries.length <= 1`,
 * `entries.length > maxFiles`, or every `stat`/`lstat` fails (`statSuccessCount === 0`,
 * e.g. virtual test paths). Uses deterministic code-unit lexical ordering on
 * `displayPath` as a tie-breaker when modification times match.
 *
 * @param entries - discovered display/filesystem path pairs.
 * @param options - optional overrides for max files, concurrency, and stat functions.
 * @returns the ordered display paths and sort statistics.
 */
export async function sortGlobPathsByMtime(
  entries: readonly SortableGlobEntry[],
  options?: {
    readonly maxFiles?: number
    readonly concurrency?: number
    readonly statFn?: typeof stat
    readonly lstatFn?: typeof lstat
  },
): Promise<SortGlobPathsResult> {
  const maxFiles = options?.maxFiles ?? GLOB_MTIME_SORT_MAX_FILES
  if (entries.length <= 1 || entries.length > maxFiles) {
    return {
      paths: entries.map(entry => entry.displayPath),
      sorted: false,
      statSuccessCount: 0,
    }
  }
  const concurrency = Math.max(1, Math.min(options?.concurrency ?? GLOB_MTIME_STAT_CONCURRENCY, entries.length))
  const statFn = options?.statFn ?? stat
  const lstatFn = options?.lstatFn ?? lstat
  const items = entries.map(entry => ({
    displayPath: entry.displayPath,
    fsPath: entry.fsPath,
    mtimeMs: Number.POSITIVE_INFINITY,
  }))
  let statSuccessCount = 0
  let nextIndex = 0

  const readEntryMtime = async (fsPath: string): Promise<number | undefined> => {
    try {
      return (await statFn(fsPath)).mtimeMs
    } catch (_statErr) {
      // Broken symlink or missing target: fall back to lstat.
    }
    try {
      return (await lstatFn(fsPath)).mtimeMs
    } catch (_lstatErr) {
      // Missing or virtual path: leave mtime unset.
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
      const mtime = await readEntryMtime(item.fsPath)
      if (mtime !== undefined) {
        item.mtimeMs = mtime
        statSuccessCount += 1
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()))

  if (statSuccessCount === 0) {
    return {
      paths: entries.map(entry => entry.displayPath),
      sorted: false,
      statSuccessCount: 0,
    }
  }

  items.sort((a, b) => {
    if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs
    if (a.displayPath < b.displayPath) return -1
    if (a.displayPath > b.displayPath) return 1
    return 0
  })

  return {
    paths: items.map(item => item.displayPath),
    sorted: true,
    statSuccessCount,
  }
}

/**
 * Build the fixed `rg --files` argv for one `glob` call. Every
 * model-controlled value ({@link GlobInput.pattern}, {@link GlobInput.path})
 * is a plain argv element — no shell layer exists, so no quoting applies; the
 * search root rides behind `--` so a leading-dash path can never be parsed as
 * a flag. Ripgrep streams multi-threaded without `--sort=modified` (bounded
 * ascending modification-time sorting runs in JS afterward), `--hidden`
 * searches hidden files on normal workspaces (omitted on Tier 2 broad-root
 * shallow scans unless the pattern targets dot-entries), `.gitignore`/`.ignore`
 * rules are respected by default unless `noIgnore` is true (`--no-ignore`),
 * and {@link GLOB_VCS_EXCLUDES} keeps VCS metadata out. Explicit `max_depth`
 * and fixed-depth relative patterns combine via `Math.min` into
 * `--max-depth=<N>` so ripgrep stops descending past the bound. Simple
 * directory prefixes prune unrelated subtrees through directory-name globs
 * without changing the search root, path separators, or symlink handling. The
 * last matching glob wins. A fixed 8 KiB budget bounds added argv bytes; larger
 * additions retain the original traversal, since even linear growth can exceed
 * command-line limits.
 *
 * @param input - the validated arguments.
 * @param options - optional broad-root flags.
 * @returns the complete ripgrep argument vector (excluding the binary itself).
 */
export function buildGlobCommand(input: GlobInput, options?: GlobCommandOptions): string[] {
  const directories = input.pattern.split('/').slice(0, -1)
  const pruning: string[] = []
  // Only enable directory-glob pruning when noIgnore=true; a positive --glob=dir/
  // overrides .gitignore in ripgrep and would otherwise re-include ignored subtrees.
  if (input.noIgnore === true && input.path === undefined && directories.length > 0
    && directories.every(part => /^[\w .-]+$/.test(part) && part !== '.' && part !== '..' && !GLOB_VCS_EXCLUDES.includes(part))) {
    // Trailing slashes admit directories only, never files with the same names.
    const directoryGlob = `--glob={${[...new Set(directories)].join(',')}}/`
    if (directoryGlob.length + '--glob=!**'.length + 2 <= 8 * 1024) {
      pruning.push('--glob=!**', directoryGlob)
    }
  }
  // Skip a catch-all positive --glob=**/* or --glob=** when ignoring is enabled: in ripgrep,
  // an explicit positive glob overrides directory .gitignore rules and surfaces ignored subtrees.
  const omitCatchAllGlob = input.noIgnore !== true && (input.pattern === '**/*' || input.pattern === '**')
  const maxDepth = combineMaxDepth(input.max_depth, deriveGlobMaxDepth(input.pattern))
  const applyBroadRootExcludes = options?.broadRoot === true && input.noIgnore !== true
  const includeHidden = !applyBroadRootExcludes || globTargetsHidden(input.pattern)
  const parts = [
    '--files',
    ...pruning,
    ...omitCatchAllGlob ? [] : [`--glob=${input.pattern}`],
    ...maxDepth !== undefined ? [`--max-depth=${maxDepth}`] : [],
    // Honor .gitignore even when the workspace is a bare directory with no .git/ root.
    ...input.noIgnore === true ? ['--no-ignore'] : ['--no-require-git'],
    ...includeHidden ? ['--hidden'] : [],
    // Two negated globs per VCS name: the bare form prunes the directory
    // during traversal; the /** form still excludes the contents when the
    // search root is AT or INSIDE the directory (where the bare form,
    // matched against root-prefixed paths, never fires).
    ...GLOB_VCS_EXCLUDES.flatMap(name => [
      `--glob=!**/${name}`,
      `--glob=!**/${name}/**`,
    ]),
    ...applyBroadRootExcludes
      ? BROAD_ROOT_EXCLUDES.flatMap(name => [
        `--glob=!**/${name}`,
        `--glob=!**/${name}/**`,
      ])
      : [],
  ]
  if (input.path !== undefined) parts.push('--', input.path)
  return parts
}

/**
 * The inline page of a capped `glob` result, plus how much of the complete
 * result's top level it reaches.
 */
export interface GlobSample {
  /** Paths to show inline: grouped by top-level entry, modification-time ordered within each group. */
  items: string[]
  /** Distinct top-level entries the shown paths reach. */
  shown: number
  /** Distinct top-level entries across the complete result. */
  total: number
}

/** Remove the displayed search-root prefix before choosing a top-level group. */
function relativeToSearchRoot(path: string, root: string): string {
  if (root === '.') return path.startsWith(`.${sep}`) ? path.slice(2) : path
  let rootEnd = root.length
  while (rootEnd > 0 && root[rootEnd - 1] === sep) rootEnd -= 1
  const trimmedRoot = root.slice(0, rootEnd)
  if (trimmedRoot.length === 0) return stripLeadingSeparators(path)
  if (path === trimmedRoot) return ''
  if (path.startsWith(`${trimmedRoot}${sep}`)) {
    return path.slice(trimmedRoot.length + 1)
  }
  return path
}

/** Strip only separators recognized by the execution platform. */
function stripLeadingSeparators(path: string): string {
  let start = 0
  while (path[start] === sep) start += 1
  return path.slice(start)
}

/**
 * The leading path segment of one display path — the top-level entry, relative
 * to the search root, that the path sits under. A path with no separator is its
 * own top-level entry. Leading separators are stripped first so an absolute path
 * (one outside the workdir, which {@link toWorkdirRelative} leaves untouched)
 * groups by its first real name instead of collapsing every such path into one
 * empty group.
 */
function topLevelSegment(path: string): string {
  const trimmed = stripLeadingSeparators(path)
  const cut = trimmed.indexOf(sep)
  return cut === -1 ? trimmed : trimmed.slice(0, cut)
}

/**
 * Choose the inline page of an over-cap result by round-robin across the
 * complete result's top-level entries, instead of taking its head.
 *
 * Every top-level entry receives a slot before any receives a second; exhausted
 * groups drop out. Group order and order within each group follow `paths`, so a
 * flat result reproduces the modification-time head.
 *
 * @param paths - the complete result, in ripgrep's modification-time order.
 * @param maxItems - how many paths the page may hold; the caller has already established it is smaller than `paths`.
 * @param root - the search root in the same display-path space as `paths`.
 * @returns the page grouped by top-level entry, with the shown/total top-level spread.
 */
export function sampleAcrossTopLevel(paths: readonly string[], maxItems: number, root = '.'): GlobSample {
  type ActiveGroup = { key: string; items: string[]; index: number; current: string }
  const groups = new Map<string, string[]>()
  let active: ActiveGroup[] = []
  for (const path of paths) {
    const key = topLevelSegment(relativeToSearchRoot(path, root))
    const group = groups.get(key)
    if (group === undefined) {
      const items = [path]
      groups.set(key, items)
      active.push({ key, items, index: 0, current: path })
    } else {
      group.push(path)
    }
  }
  const taken = new Map<string, string[]>()
  let count = 0
  while (active.length > 0 && count < maxItems) {
    const nextActive: ActiveGroup[] = []
    for (const { key, items, index, current } of active) {
      if (count >= maxItems) break
      count += 1
      const bucket = taken.get(key)
      if (bucket === undefined) taken.set(key, [current])
      else bucket.push(current)
      const nextIndex = index + 1
      const nextPath = items[nextIndex]
      if (nextPath !== undefined) nextActive.push({ key, items, index: nextIndex, current: nextPath })
    }
    active = nextActive
  }
  return { items: [...taken.values()].flat(), shown: taken.size, total: groups.size }
}

/**
 * Format a capped sampled page and its complete-result recovery path. A flat
 * result keeps the plain footer because its sample is the modification-time head.
 *
 * @param sample - the inline page and its top-level spread.
 * @param seen - how many paths the complete result holds; always more than the page.
 * @param spillRef - the saved complete-result reference, or `undefined` when unsaved.
 * @returns the model-facing text.
 */
export function formatGlobOutput(sample: GlobSample, seen: number, spillRef: SpillRef | undefined): string {
  const basis = sample.total === seen
    ? '.'
    : `, sampled across ${sample.shown} of the ${sample.total} top-level entries this pattern matched instead of taken in modification-time order.`
      + (sample.shown < sample.total ? ' Narrow path to inspect a specific subtree.' : '')
  return formatGlobPage(sample.items, seen, spillRef, basis)
}

/** Format one bounded page and the recovery path for its complete sorted result. */
function formatGlobPage(items: readonly string[], seen: number, spillRef: SpillRef | undefined, basis: string): string {
  const body = items.join('\n')
  const recovery = spillRef !== undefined
    ? `Full sorted result stored at: ${spillRef.locator}. ${spillRef.retrievalHint}`
    : 'The complete result could not be saved; narrow pattern or path to see more.'
  return `${body}\n\n(Showing ${items.length} of ${seen} paths${basis} ${recovery})`
}

/** Bound and format one canonical path list for the Native surface relative to its search root. */
function renderGlobPaths(paths: string[], caps: GlobToolCaps, root: string, spillRef?: SpillRef, rawTruncated = false): string {
  if (paths.length === 0) {
    return rawTruncated
      ? `(Raw ripgrep output reached the ${caps.rawOutputMaxBytes}-byte cap and was stopped early before a complete path could be captured; narrow pattern or path and retry.)`
      : 'No files found'
  }
  const rawNotice = rawTruncated
    ? `\n\n(Raw ripgrep output reached the ${caps.rawOutputMaxBytes}-byte cap and was stopped early; results are incomplete and modification-time sorting was skipped. Narrow pattern or path to see more.)`
    : ''
  const sortSkippedNotice = !rawTruncated && paths.length > GLOB_MTIME_SORT_MAX_FILES
    ? `\n\n(Modification-time sorting was skipped because ${paths.length} paths matched (above the ${GLOB_MTIME_SORT_MAX_FILES}-file sort cap); results are in traversal order. Narrow pattern or path for modification-time order.)`
    : ''
  const trailingNotice = `${rawNotice}${sortSkippedNotice}`
  // A result that fits is shown whole, untouched: modification-time order is the
  // tool's contract, and over a complete result it is what answers age questions.
  if (paths.length <= caps.maxResults) return `${paths.join('\n')}${trailingNotice}`
  if (!caps.sampleOverCapGlobResults) {
    return `${formatGlobPage(paths.slice(0, caps.maxResults), paths.length, spillRef, '.')}${trailingNotice}`
  }
  return `${formatGlobOutput(sampleAcrossTopLevel(paths, caps.maxResults, root), paths.length, spillRef)}${trailingNotice}`
}

/**
 * The inline page of paths a completed `glob` card shows, computed the SAME way
 * {@link renderGlobPaths} computes its model-facing page so the card and the text
 * agree on which paths survived the cap. A result within the cap is shown whole;
 * an over-cap result is either the modification-time head or the top-level sample,
 * matching the deployment's `sampleOverCapGlobResults`.
 *
 * @param paths - the complete discovered path list, in modification-time order.
 * @param caps - the resolved glob caps (the inline cap and the sampling switch).
 * @param root - the search root in the same display-path space as `paths`.
 * @returns the inline page and whether the complete result was capped.
 */
function globCardPage(paths: string[], caps: GlobToolCaps, root: string): { items: string[]; truncated: boolean } {
  if (paths.length <= caps.maxResults) return { items: paths, truncated: false }
  if (!caps.sampleOverCapGlobResults) return { items: paths.slice(0, caps.maxResults), truncated: true }
  return { items: sampleAcrossTopLevel(paths, caps.maxResults, root).items, truncated: true }
}

/**
 * Pending-call presentation: a search card titled by the pattern (and root).
 *
 * @param args - the raw tool arguments; `pattern` and `path` feed the title.
 * @returns the generic card view (`kind: 'search'`) shown while the call runs.
 */
export function presentGlobCall(args: { pattern: string; path?: string }): GenericCallView {
  const where = args.path !== undefined ? ` in ${args.path}` : ''
  return { card: 'generic', title: `Glob ${args.pattern}${where}`, kind: 'search', rawInput: args.pattern }
}

/**
 * Completed-call presentation: the search card projected from the result's
 * `presentationMeta` (the discovered path list, with the truncation signal). A UI
 * without a search card falls back to the raw `tool/result` content, so the view
 * carries no result text of its own. Malformed or absent metadata (an obsolete or
 * hand-edited replayed log) falls back to the generic card.
 *
 * @param _args - the raw tool arguments; unused, the view derives from the result.
 * @param result - the final model-facing tool result carrying the projected metadata.
 * @returns the search card view, or `undefined` for the generic fallback.
 */
export function presentGlobResult(_args: { pattern: string; path?: string }, result: ToolResult): SearchResultView | undefined {
  if (result.isError) return undefined
  const view = searchViewFromMeta(result.meta)
  if (view === undefined || view.shape !== 'paths') return undefined
  return view
}

/**
 * Register the `glob` tool and its system-prompt guidance with the same lifetime.
 *
 * @param ctx - the plugin context; registrations are effects scoped to it, and
 *   execution uses its `subprocess` service.
 * @param caps - the deployment's resolved glob caps (plugin config after defaulting).
 */
export function applyGlobTool(ctx: Context, caps: GlobToolCaps): void {
  const searchExecHost = createExecHostSearch(ctx)
  const overCapDescription = caps.sampleOverCapGlobResults ? 'is sampled across top-level entries' : 'keeps the first paths'
  const tool = defineTool({
    name: 'glob',
    guidance: {
      order: 'TOOL_GLOB',
      text: 'Use the glob tool — not shell find — to discover files by path pattern.',
      retirement: 'The glob tool is no longer available. Its guidance no longer applies.',
    },
    description: 'Find files, not directories, whose paths match a glob pattern, including hidden files (respects .gitignore by default; set noIgnore=true to include ignored files). '
      + `Returns up to ${caps.maxResults} paths in modification-time order; a larger result ${overCapDescription} `
      + 'and reports where the complete list was saved.',
    parameters: {
      pattern: {
        type: 'string',
        required: true,
        description: 'Glob pattern to match file paths against (e.g. "**/*.ts", "src/**/*.test.js"). '
          + 'A pattern with no "/" matches the basename at any depth, so "*" and "*.ts" both search the whole tree; include a separator to anchor the depth.',
      },
      path: { type: 'string', description: 'Directory to search in. Defaults to the session workspace; a relative path resolves against it and leading "~" expands to the home directory.' },
      noIgnore: { type: 'boolean', description: 'Set true to include files ignored by .gitignore or .ignore rules (defaults to false).' },
      max_depth: { type: 'integer', description: `Maximum directory recursion depth to traverse (positive integer >= 1). Combined with any fixed-depth pattern bound via the smaller value; required (<= ${BROAD_ROOT_MAX_DEPTH}) on broad roots such as "/" or "~" unless the pattern itself has a fixed depth <= ${BROAD_ROOT_MAX_DEPTH}.` },
    },
    timeoutMs: caps.timeoutMs,
    host: 'bound',
    // Path listing records no file observation; over-cap spilling runs in model-ordered post-execute.
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          root: { type: 'string', required: true },
          paths: { type: 'array', required: true, items: { type: 'string' } },
          rawTruncated: { type: 'boolean' },
          incomplete: {
            type: 'string',
            description: "Ripgrep's diagnostics for what it could not search, present only when part of the search "
              + 'failed; the paths are everything ripgrep found in the paths it could search. Empty when ripgrep '
              + 'printed no diagnostics.',
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: withPartialDiagnostics(renderGlobPaths(value.paths, caps, value.root, undefined, value.rawTruncated), value.incomplete),
      }],
      presentationMeta: (_args, value) => {
        const page = globCardPage(value.paths, caps, value.root)
        return globSearchMeta({
          items: page.items,
          truncated: page.truncated || Boolean(value.rawTruncated),
          seen: value.paths.length,
        }, caps.maxMetaBytes)
      },
    },
    async execute(args, exec) {
      const input = parseGlobArgs(args)
      if (exec.signal.aborted) {
        throw new SearchError('glob was aborted before completion (tool timeout or caller cancellation)', 'SEARCH_ABORTED')
      }
      const effectiveMaxDepth = combineMaxDepth(input.max_depth, deriveGlobMaxDepth(input.pattern))
      const exceedsBroadDepth = effectiveMaxDepth === undefined || effectiveMaxDepth > BROAD_ROOT_MAX_DEPTH
      let targetCwd: string | undefined
      let expandedInputPath: string | undefined = input.path
      let run
      let localEntries: SortableGlobEntry[] | undefined
      if (exec.host === undefined) {
        const workdir = exec.agent === undefined
          ? process.cwd()
          : await ctx.workingDirectory.ensure(exec.agent, exec.signal)
        const target = await resolveGlobSearchTarget(input.path, workdir, { failOnBroadRoot: exceedsBroadDepth })
        targetCwd = target.targetCwd
        expandedInputPath = target.expandedPath
        const argv = buildGlobCommand(
          {
            pattern: input.pattern,
            ...target.argvPath !== undefined ? { path: target.argvPath } : {},
            ...input.noIgnore !== undefined ? { noIgnore: input.noIgnore } : {},
            ...input.max_depth !== undefined ? { max_depth: input.max_depth } : {},
          },
          { broadRoot: target.broadRoot },
        )
        run = await runRipgrep(
          ctx,
          exec,
          'glob',
          argv,
          caps.rawOutputMaxBytes,
          caps.graceMs,
          caps.stderrMaxBytes,
          { workdir, ...target.targetCwd !== undefined ? { cwd: target.targetCwd } : {} },
        )
        localEntries = []
        for (const line of run.stdout.split('\n')) {
          if (line.length === 0) continue
          const candidate = targetCwd !== undefined && !isAbsolute(line)
            ? join(targetCwd, line)
            : line
          const fsPath = isAbsolute(candidate) ? candidate : resolve(run.workdir, candidate)
          const displayPath = toWorkdirRelative(candidate, run.workdir)
          localEntries.push({ displayPath, fsPath })
        }
      } else {
        const remoteTarget = await searchExecHost.resolveTarget(exec, exec.host, 'glob', input.path)
        if (remoteTarget.broadRoot && exceedsBroadDepth) {
          throw broadRootError('glob', remoteTarget.resolvedTarget ?? remoteTarget.expandedPath ?? '.')
        }
        expandedInputPath = remoteTarget.expandedPath
        const argv = buildGlobCommand(
          {
            ...input,
            ...remoteTarget.expandedPath !== undefined ? { path: remoteTarget.expandedPath } : {},
          },
          { broadRoot: remoteTarget.broadRoot },
        )
        run = await searchExecHost.search(exec, exec.host, 'glob', argv, caps.rawOutputMaxBytes, {
          sortByMtime: true,
          resolveTargetDir: true,
        })
        targetCwd = run.targetCwd
      }

      const root = input.path === undefined
        ? '.'
        : toWorkdirRelative(targetCwd ?? expandedInputPath ?? input.path, run.workdir)

      let all: string[]
      if (localEntries !== undefined) {
        const outcome = classifySearchRun('glob', run, localEntries.length)
        if (outcome.error !== undefined) throw outcome.error
        if (!run.rawTruncated && localEntries.length > 1 && localEntries.length <= GLOB_MTIME_SORT_MAX_FILES) {
          all = (await sortGlobPathsByMtime(localEntries)).paths
        } else {
          all = localEntries.map(entry => entry.displayPath)
        }
        return {
          root,
          paths: all,
          ...outcome.incomplete !== undefined ? { incomplete: outcome.incomplete } : {},
          ...run.rawTruncated ? { rawTruncated: true } : {},
        }
      }

      all = []
      for (const line of run.stdout.split('\n')) {
        if (line.length === 0) continue
        const candidate = targetCwd !== undefined && !isAbsolute(line)
          ? join(targetCwd, line)
          : line
        const displayPath = toWorkdirRelative(candidate, run.workdir)
        all.push(displayPath)
      }
      const outcome = classifySearchRun('glob', run, all.length)
      if (outcome.error !== undefined) throw outcome.error
      return {
        root,
        paths: all,
        ...outcome.incomplete !== undefined ? { incomplete: outcome.incomplete } : {},
        ...run.rawTruncated ? { rawTruncated: true } : {},
      }
    },
    presentCall: presentGlobCall,
    presentResult: presentGlobResult,
  })
  ctx.tools.register(tool)

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    const value = acceptedDirectCallValue(tool, exec, result, decision) as GlobValue | undefined
    if (value === undefined) return decision
    const paths = value.paths
    if (paths.length <= caps.maxResults) return decision
    const spillRef = await trySaveFormattedResult(ctx, exec, 'glob-results.txt', paths.join('\n'))
    return {
      kind: 'accept',
      content: [{
        type: 'text',
        text: withPartialDiagnostics(renderGlobPaths(paths, caps, value.root, spillRef, value.rawTruncated), value.incomplete),
      }],
      ...decision.additionalContexts !== undefined ? { additionalContexts: decision.additionalContexts } : {},
    }
  })
}
