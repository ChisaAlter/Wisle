/** Desktop git diff the Electron preload exposes on `window.shell`. */

function isZhCopy(): boolean {
  const injected = (globalThis as { __DSH_LOCALE__?: unknown }).__DSH_LOCALE__
  if (typeof injected === 'string' && injected.trim() !== '') return injected.toLowerCase().startsWith('zh')
  if (typeof document !== 'undefined' && document.documentElement.lang.trim() !== '') return document.documentElement.lang.toLowerCase().startsWith('zh')
  if (typeof navigator === 'object' && navigator.language.trim() !== '') return navigator.language.toLowerCase().startsWith('zh')
  return true
}


/** One unified-diff line; `eof` is the `\` end-of-file annotation. */
export interface DiffLine {
  kind: 'context' | 'add' | 'del' | 'eof'
  text: string
}

/** One hunk inside a changed file. */
export interface DiffHunk {
  header: string
  lines: DiffLine[]
}

/** One changed path in the working tree. */
export interface DiffFile {
  path: string
  status: 'added' | 'modified' | 'deleted' | 'renamed'
  oldPath?: string
  binary?: boolean
  tooLarge?: boolean
  hunks: DiffHunk[]
}

/** gitDiff IPC result; null when the cwd is not a git repository. */
export interface GitDiffResult {
  files: DiffFile[]
  truncated?: boolean
}

/** One porcelain v1 status row. */
export interface GitStatusEntry {
  path: string
  xy: string
}

/** gitStatusEntries IPC result. */
export interface GitStatusEntriesResult {
  ok: boolean
  message?: string
  entries?: GitStatusEntry[]
}

/** One ref from `gitBranchList`. */
export interface DiffBranchRef {
  name: string
  isRemote?: boolean
  isCurrent?: boolean
  isDefault?: boolean
}

/** gitBranchList IPC result. */
export interface GitBranchListResult {
  ok: boolean
  message?: string
  branches?: DiffBranchRef[]
  defaultRef?: string | null
}

/** Optional range or single-file filter parameters for `gitDiff`. */
export interface GitDiffOptions {
  baseRef?: string
  path?: string | undefined
  staged?: boolean | undefined
}

/** Keyboard command actions dispatched from global diff shortcuts to a mounted DiffPanel. */
export type DiffCommandAction = 'next-hunk' | 'prev-hunk' | 'next-file' | 'prev-file' | 'toggle-stage-hunk' | 'toggle-split'

/** Injected git probes. */
export interface DiffShellInjected {
  gitStatus: (cwd: string) => Promise<unknown>
  gitDiff: (cwd: string, options?: GitDiffOptions) => Promise<GitDiffResult | null>
  gitStatusEntries: (cwd: string) => Promise<GitStatusEntriesResult | null>
  gitStage: (cwd: string, relativePath: string) => Promise<{ ok: boolean; message?: string }>
  gitUnstage: (cwd: string, relativePath: string) => Promise<{ ok: boolean; message?: string }>
  gitDiscard: (cwd: string, relativePath: string) => Promise<{ ok: boolean; message?: string }>
  gitBranchList: (cwd: string) => Promise<GitBranchListResult | null>
  gitStagePatch?: ((cwd: string, patchText: string) => Promise<{ ok: boolean; message?: string }>) | undefined
  gitUnstagePatch?: ((cwd: string, patchText: string) => Promise<{ ok: boolean; message?: string }>) | undefined
  appendComposerText?: ((sessionId: string, text: string) => void) | undefined
  registerDiffCommands?: ((element: HTMLElement, handler: (action: DiffCommandAction) => void) => () => void) | undefined
}

interface DiffShell {
  gitStatus?: (cwd: string) => Promise<unknown>
  gitDiff?: (cwd: string, options?: GitDiffOptions) => Promise<GitDiffResult | null>
  gitStatusEntries?: (cwd: string) => Promise<GitStatusEntriesResult | null>
  gitStage?: (cwd: string, relativePath: string) => Promise<{ ok: boolean; message?: string }>
  gitUnstage?: (cwd: string, relativePath: string) => Promise<{ ok: boolean; message?: string }>
  gitDiscard?: (cwd: string, relativePath: string) => Promise<{ ok: boolean; message?: string }>
  gitBranchList?: (cwd: string) => Promise<GitBranchListResult | null>
  gitStagePatch?: (cwd: string, patchText: string) => Promise<{ ok: boolean; message?: string }>
  gitUnstagePatch?: (cwd: string, patchText: string) => Promise<{ ok: boolean; message?: string }>
}

function missingOp(): Promise<{ ok: boolean; message?: string }> {
  return Promise.resolve({ ok: false, message: isZhCopy() ? '当前环境无法使用 Git 操作。' : 'Git operations aren’t available in this environment.' })
}

/**
 * Bind desktop git IPC when `window.shell` is present.
 * @returns injected git callbacks; each call resolves null outside the desktop app.
 */
export function readDiffShell(): DiffShellInjected {
  /* v8 ignore next -- browser-only module; Node coverage never sees a missing window. */
  const shell = typeof window === 'undefined'
    ? undefined
    : (window as Window & { shell?: DiffShell }).shell
  const stagePatch = shell?.gitStagePatch
  const unstagePatch = shell?.gitUnstagePatch
  return {
    gitStatus: cwd => shell?.gitStatus?.(cwd) ?? Promise.resolve(null),
    gitDiff: (cwd, options) => shell?.gitDiff?.(cwd, options) ?? Promise.resolve(null),
    gitStatusEntries: cwd => shell?.gitStatusEntries?.(cwd) ?? Promise.resolve(null),
    gitBranchList: cwd => shell?.gitBranchList?.(cwd) ?? Promise.resolve(null),
    gitStage: (cwd, relativePath) => shell?.gitStage?.(cwd, relativePath) ?? missingOp(),
    gitUnstage: (cwd, relativePath) => shell?.gitUnstage?.(cwd, relativePath) ?? missingOp(),
    gitDiscard: (cwd, relativePath) => shell?.gitDiscard?.(cwd, relativePath) ?? missingOp(),
    ...(stagePatch === undefined ? {} : {
      gitStagePatch: (cwd, patchText) => stagePatch.call(shell, cwd, patchText),
    }),
    ...(unstagePatch === undefined ? {} : {
      gitUnstagePatch: (cwd, patchText) => unstagePatch.call(shell, cwd, patchText),
    }),
  }
}

/**
 * Index (X) has a staged change.
 * @param xy - two-character porcelain status.
 * @returns true when the index column is a staged status letter.
 */
export function isStaged(xy: string): boolean {
  const x = xy[0]
  return x !== undefined && x !== ' ' && x !== '?' && x !== '!'
}

/**
 * Worktree (Y) has an unstaged change.
 * @param xy - two-character porcelain status.
 * @returns true when the worktree column is an unstaged status letter.
 */
export function isUnstaged(xy: string): boolean {
  const y = xy[1]
  return y !== undefined && y !== ' '
}
