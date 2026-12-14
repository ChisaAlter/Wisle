/** Desktop workspace listing the Electron preload exposes on `window.shell`. */

/** One directory child. */
export interface DirEntry {
  name: string
  kind: 'file' | 'directory'
}

/** listDir IPC result. */
export interface ListDirResult {
  ok: boolean
  code?: string
  message?: string
  entries?: DirEntry[]
}

/** readFile IPC result. */
export interface ReadFileResult {
  ok: boolean
  message?: string
  text?: string
  binary?: boolean
  truncated?: boolean
}

/** readFileMedia IPC result for image bytes. */
export interface ReadFileMediaResult {
  ok: boolean
  message?: string
  mime?: string
  base64?: string
  truncated?: boolean
}

/** writeFile and workspace CRUD IPC result. */
export interface WriteFileResult {
  ok: boolean
  code?: string
  message?: string
  path?: string
}

/** Options accepted by bounded workspace file-name search IPC. */
export interface SearchFilesOptions {
  query?: string
  maxDirs?: number
  maxFiles?: number
  searchId?: string
}

/** searchFiles IPC result. */
export interface SearchFilesResult {
  ok: boolean
  code?: string
  message?: string
  files?: string[]
  truncated?: boolean
  cancelled?: boolean
}

/** One line match returned by workspace content search. */
export interface SearchLineMatch {
  line: number
  column: number
  length: number
  preview: string
}

/** Grouped content search matches for one workspace-relative file. */
export interface SearchFileResult {
  path: string
  matches: SearchLineMatch[]
}

/** Options accepted by workspace content search IPC. */
export interface SearchContentOptions {
  query: string
  caseSensitive?: boolean
  wholeWord?: boolean
  regex?: boolean
  searchId?: string
  maxMatches?: number
}

/** searchContent IPC result. */
export interface SearchContentResult {
  ok: boolean
  code?: string
  message?: string
  results?: SearchFileResult[]
  totalMatches?: number
  truncated?: boolean
  cancelled?: boolean
}

/** Injected workspace listing callbacks. */
export interface FilesShellInjected {
  listDir: (cwd: string, relativePath: string) => Promise<ListDirResult>
  readFile: (cwd: string, relativePath: string) => Promise<ReadFileResult>
  readFileMedia: (cwd: string, relativePath: string) => Promise<ReadFileMediaResult>
  writeFile: (cwd: string, relativePath: string, text: string, expectedText?: string) => Promise<WriteFileResult>
  createFile?: ((cwd: string, relativePath: string, text?: string) => Promise<WriteFileResult>) | undefined
  createDir?: ((cwd: string, relativePath: string) => Promise<WriteFileResult>) | undefined
  renamePath?: ((cwd: string, oldRelativePath: string, newRelativePath: string) => Promise<WriteFileResult>) | undefined
  deleteToTrash?: ((cwd: string, relativePath: string) => Promise<WriteFileResult>) | undefined
  searchFiles?: ((cwd: string, options?: SearchFilesOptions) => Promise<SearchFilesResult>) | undefined
  searchContent?: ((cwd: string, options: SearchContentOptions) => Promise<SearchContentResult>) | undefined
  cancelSearch?: ((searchId: string) => Promise<WriteFileResult>) | undefined
  mentionFile: (sessionId: string, relativePath: string) => void
  appendComposerText?: ((sessionId: string, text: string) => void) | undefined
  listEditors?: (() => Promise<{ id: string, label: string }[]>) | undefined
  openInEditor?: ((input: {
    editor: string
    cwd: string
    relativePath: string
    line?: number
    column?: number
  }) => Promise<{ ok: boolean, message?: string }>) | undefined
  showItemInFolder?: ((cwd: string, relativePath: string) => Promise<{ ok: boolean, message?: string }>) | undefined
  openWithSystemDefault?: ((cwd: string, relativePath: string) => Promise<{ ok: boolean, message?: string }>) | undefined
}

interface FilesShell {
  listDir?: (cwd: string, relativePath?: string) => Promise<ListDirResult>
  readFile?: (cwd: string, relativePath: string) => Promise<ReadFileResult>
  readFileMedia?: (cwd: string, relativePath: string) => Promise<ReadFileMediaResult>
  writeFile?: FilesShellInjected['writeFile']
  createFile?: (cwd: string, relativePath: string, text?: string) => Promise<WriteFileResult>
  createDir?: (cwd: string, relativePath: string) => Promise<WriteFileResult>
  renamePath?: (cwd: string, oldRelativePath: string, newRelativePath: string) => Promise<WriteFileResult>
  deleteToTrash?: (cwd: string, relativePath: string) => Promise<WriteFileResult>
  searchFiles?: (cwd: string, options?: SearchFilesOptions) => Promise<SearchFilesResult>
  searchContent?: (cwd: string, options: SearchContentOptions) => Promise<SearchContentResult>
  cancelSearch?: (searchId: string) => Promise<WriteFileResult>
  listEditors?: () => Promise<{ id: string, label: string }[]>
  openInEditor?: (input: {
    editor: string
    cwd: string
    relativePath: string
    line?: number
    column?: number
  }) => Promise<{ ok: boolean, message?: string }>
  showItemInFolder?: (cwd: string, relativePath: string) => Promise<{ ok: boolean, message?: string }>
  openWithSystemDefault?: (cwd: string, relativePath: string) => Promise<{ ok: boolean, message?: string }>
}

function missingList(): ListDirResult {
  return { ok: false, message: 'Workspace listing is unavailable.' }
}

function missingRead(): ReadFileResult {
  return { ok: false, message: 'Workspace listing is unavailable.' }
}

function missingMedia(): ReadFileMediaResult {
  return { ok: false, message: 'Workspace listing is unavailable.' }
}

function missingWrite(): WriteFileResult {
  return { ok: false, message: 'Workspace listing is unavailable.' }
}

function missingSearch(): SearchContentResult {
  return { ok: false, message: 'Workspace search is unavailable.' }
}

/**
 * Bind desktop listing IPC when `window.shell` is present.
 * @returns injected list/read callbacks; each call no-ops outside the desktop app.
 */
export function readFilesShell(): Omit<FilesShellInjected, 'mentionFile' | 'appendComposerText'> {
  /* v8 ignore next -- browser-only module; Node coverage never sees a missing window. */
  const shell = typeof window === 'undefined'
    ? undefined
    : (window as Window & { shell?: FilesShell }).shell
  return {
    listDir: (cwd, relativePath) => shell?.listDir?.(cwd, relativePath) ?? Promise.resolve(missingList()),
    readFile: (cwd, relativePath) => shell?.readFile?.(cwd, relativePath) ?? Promise.resolve(missingRead()),
    readFileMedia: (cwd, relativePath) => shell?.readFileMedia?.(cwd, relativePath) ?? Promise.resolve(missingMedia()),
    writeFile: (cwd, relativePath, text, expectedText) => shell?.writeFile?.(cwd, relativePath, text, expectedText) ?? Promise.resolve(missingWrite()),
    createFile: (cwd, relativePath, text) => shell?.createFile?.(cwd, relativePath, text) ?? Promise.resolve(missingWrite()),
    createDir: (cwd, relativePath) => shell?.createDir?.(cwd, relativePath) ?? Promise.resolve(missingWrite()),
    renamePath: (cwd, oldRelativePath, newRelativePath) => (
      shell?.renamePath?.(cwd, oldRelativePath, newRelativePath) ?? Promise.resolve(missingWrite())
    ),
    deleteToTrash: (cwd, relativePath) => shell?.deleteToTrash?.(cwd, relativePath) ?? Promise.resolve(missingWrite()),
    searchFiles: shell?.searchFiles === undefined
      ? undefined
      : (cwd, options) => shell.searchFiles!(cwd, options),
    searchContent: (cwd, options) => shell?.searchContent?.(cwd, options) ?? Promise.resolve(missingSearch()),
    cancelSearch: (searchId) => shell?.cancelSearch?.(searchId) ?? Promise.resolve({ ok: true }),
    listEditors: () => shell?.listEditors?.() ?? Promise.resolve([]),
    openInEditor: (input) => shell?.openInEditor?.(input) ?? Promise.resolve(missingWrite()),
    showItemInFolder: (cwd, relativePath) => (
      shell?.showItemInFolder?.(cwd, relativePath) ?? Promise.resolve(missingWrite())
    ),
    openWithSystemDefault: (cwd, relativePath) => (
      shell?.openWithSystemDefault?.(cwd, relativePath) ?? Promise.resolve(missingWrite())
    ),
  }
}
