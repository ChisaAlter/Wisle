/** Desktop workspace listing the Electron preload exposes on `window.shell`, plus remote `workspaceFiles/*` RPC routing for `cloud:*` sessions. */

/** One directory child. */
export interface DirEntry {
  name: string
  kind: 'file' | 'directory'
}

/** statFile remote RPC result. */
export interface StatFileResult {
  ok: boolean
  code?: string
  message?: string
  path?: string
  absolutePath?: string
  type?: 'file' | 'directory' | 'other'
  size?: number
  mtimeMs?: number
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
  listDir: (cwd: string, relativePath: string, sessionId?: string) => Promise<ListDirResult>
  readFile: (cwd: string, relativePath: string, sessionId?: string) => Promise<ReadFileResult>
  readFileMedia: (cwd: string, relativePath: string, sessionId?: string) => Promise<ReadFileMediaResult>
  statFile?: ((cwd: string, relativePath: string, sessionId?: string) => Promise<StatFileResult>) | undefined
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

function isZhCopy(): boolean {
  const injected = (globalThis as { __DSH_LOCALE__?: unknown }).__DSH_LOCALE__
  if (typeof injected === 'string' && injected.trim() !== '') return injected.toLowerCase().startsWith('zh')
  if (typeof document !== 'undefined' && document.documentElement.lang.trim() !== '') return document.documentElement.lang.toLowerCase().startsWith('zh')
  if (typeof navigator === 'object' && navigator.language.trim() !== '') return navigator.language.toLowerCase().startsWith('zh')
  return true
}

function missingList(): ListDirResult {
  return {
    ok: false,
    message: isZhCopy() ? '无法列出工作区目录，请在桌面端打开。' : 'Workspace listing is unavailable. Open in the desktop app.',
  }
}

function missingRead(): ReadFileResult {
  return {
    ok: false,
    message: isZhCopy() ? '无法读取工作区文件，请在桌面端打开。' : 'Workspace file reading is unavailable. Open in the desktop app.',
  }
}

function missingMedia(): ReadFileMediaResult {
  return {
    ok: false,
    message: isZhCopy() ? '无法读取工作区媒体文件，请在桌面端打开。' : 'Workspace media reading is unavailable. Open in the desktop app.',
  }
}

function missingWrite(): WriteFileResult {
  return {
    ok: false,
    message: isZhCopy() ? '无法修改工作区文件，请在桌面端打开。' : 'Workspace file editing is unavailable. Open in the desktop app.',
  }
}

function missingSearch(): SearchContentResult {
  return {
    ok: false,
    message: isZhCopy() ? '无法搜索工作区内容，请在桌面端打开。' : 'Workspace search is unavailable. Open in the desktop app.',
  }
}

/** Minimal session metadata needed to classify a session as remote vs local. */
export interface RemoteSessionDescriptor {
  readonly id?: string | undefined
  readonly backend?: string | undefined
  readonly shareSource?: string | undefined
  readonly target?: { readonly kind?: string; readonly targetKey?: string } | undefined
}

/** Transport RPC surface exposed on `window.__DSH_TRANSPORT__.rpc`. */
export interface WorkspaceFilesTransportRpc {
  call: (
    channel: string,
    endpoint: string,
    payload: unknown,
    signal?: AbortSignal,
  ) => Promise<{
    ok: boolean
    value?: unknown
    error?: { code?: string; message?: string }
  }>
}

/** Optional Cordis `remote.workspaceFiles` fallback client. */
export interface RemoteWorkspaceFilesClient {
  list?: (sessionId: string, path: string, signal?: AbortSignal) => Promise<{ ok: boolean; value?: unknown; error?: { code?: string; message?: string } }>
  read?: (sessionId: string, path: string, range?: Record<string, unknown>, signal?: AbortSignal) => Promise<{ ok: boolean; value?: unknown; error?: { code?: string; message?: string } }>
  readBytes?: (sessionId: string, path: string, options?: Record<string, unknown>, signal?: AbortSignal) => Promise<{ ok: boolean; value?: unknown; error?: { code?: string; message?: string } }>
  stat?: (sessionId: string, path: string, signal?: AbortSignal) => Promise<{ ok: boolean; value?: unknown; error?: { code?: string; message?: string } }>
}

/** Bridge callbacks for remote `workspaceFiles/*` RPC calls. */
export interface RemoteFilesBridge {
  transportRpc?: (() => WorkspaceFilesTransportRpc | undefined) | undefined
  remoteWorkspaceFiles?: (() => RemoteWorkspaceFilesClient | undefined) | undefined
}

/** Options controlling local vs remote routing in `readFilesShell()`. */
export interface ReadFilesShellOptions {
  /** Return the remote `workspaceFileScopeId` / `sessionId` (`cloud:*`) for this call, or `undefined` for local sessions. */
  resolveRemoteScope?: ((cwd: string, sessionId?: string) => string | undefined) | undefined
  /** Optional transport/remote overrides (defaults to `window.__DSH_TRANSPORT__.rpc`). */
  remoteBridge?: RemoteFilesBridge | undefined
}

/** Whether a session identity addresses a non-local remote session via registry binding or legacy prefix. */
export function isRemoteSessionId(sessionId: string | undefined | null): sessionId is string {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return false
  const registry = (globalThis as {
    readonly __DSH_ENV_REGISTRY__?: { readonly resolveSessionTarget?: (id: string) => string | null }
  }).__DSH_ENV_REGISTRY__
  const bound = registry?.resolveSessionTarget?.(sessionId)
  if (typeof bound === 'string' && bound !== '' && bound !== 'local') return true
  return sessionId.startsWith('cloud:')
}

/** Whether a session (by ID or summary provenance) belongs to a non-local remote workspace. */
export function isRemoteFilesSession(
  sessionId: string | undefined | null,
  summary?: RemoteSessionDescriptor | null,
): boolean {
  if (summary?.target?.kind !== undefined && summary.target.kind !== 'local') return true
  if (isRemoteSessionId(sessionId)) return true
  if (summary?.backend === 'cloud') return true
  return summary?.shareSource === 'live-peer' || summary?.shareSource === 'cloud-sandbox'
}

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  avif: 'image/avif',
}

function inferImageMime(relativePath: string): string {
  const dot = relativePath.lastIndexOf('.')
  if (dot < 0 || dot === relativePath.length - 1) return 'application/octet-stream'
  return IMAGE_MIME_BY_EXT[relativePath.slice(dot + 1).toLowerCase()] ?? 'application/octet-stream'
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize)
    binary += String.fromCharCode(...slice)
  }
  return btoa(binary)
}

function readWindowTransportRpc(): WorkspaceFilesTransportRpc | undefined {
  if (typeof window === 'undefined') return undefined
  const rpc = (window as Window & { __DSH_TRANSPORT__?: { rpc?: WorkspaceFilesTransportRpc } }).__DSH_TRANSPORT__?.rpc
  return typeof rpc?.call === 'function' ? rpc : undefined
}

function mapRemoteErrorCode(code: string | undefined): string | undefined {
  if (code === 'workspace-file/outside-workspace') return 'workspace/outside'
  return code
}

async function callRemoteWorkspaceFilesRpc(
  endpoint: 'workspaceFiles/list' | 'workspaceFiles/read' | 'workspaceFiles/stat' | 'workspaceFiles/readImage' | 'workspaceFiles/readBytes',
  scopeId: string,
  relativePath: string,
  bridge?: RemoteFilesBridge,
): Promise<{ ok: boolean; value?: unknown; error?: { code?: string; message?: string } }> {
  const rpc = bridge?.transportRpc?.() ?? readWindowTransportRpc()
  if (rpc !== undefined) {
    try {
      const payload = endpoint === 'workspaceFiles/readBytes'
        ? { args: { workspaceFileScopeId: scopeId, path: relativePath, options: {} } }
        : { args: { workspaceFileScopeId: scopeId, path: relativePath } }
      return await rpc.call('/api', endpoint, payload)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Remote workspace request failed.'
      const code = typeof error === 'object' && error !== null && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code
        : undefined
      return { ok: false, error: { ...(code === undefined ? {} : { code }), message } }
    }
  }
  const fallback = bridge?.remoteWorkspaceFiles?.()
  try {
    if (endpoint === 'workspaceFiles/list' && typeof fallback?.list === 'function') {
      return await fallback.list(scopeId, relativePath)
    }
    if (endpoint === 'workspaceFiles/read' && typeof fallback?.read === 'function') {
      return await fallback.read(scopeId, relativePath, {})
    }
    if (endpoint === 'workspaceFiles/stat' && typeof fallback?.stat === 'function') {
      return await fallback.stat(scopeId, relativePath)
    }
    if (endpoint === 'workspaceFiles/readBytes' && typeof fallback?.readBytes === 'function') {
      return await fallback.readBytes(scopeId, relativePath, {})
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Remote workspace request failed.'
    return { ok: false, error: { message } }
  }
  return {
    ok: false,
    error: {
      code: 'remote/unavailable',
      message: isZhCopy()
        ? '无法访问远程工作区，请检查连接后重试。'
        : 'Can’t reach the remote workspace. Check your connection and try again.',
    },
  }
}

/** List a remote (`cloud:*`) directory via `workspaceFiles/list` without touching local disk. */
export async function remoteListDir(
  scopeId: string,
  relativePath: string,
  bridge?: RemoteFilesBridge,
): Promise<ListDirResult> {
  const res = await callRemoteWorkspaceFilesRpc('workspaceFiles/list', scopeId, relativePath, bridge)
  if (!res.ok) {
    const code = mapRemoteErrorCode(res.error?.code)
    return {
      ok: false,
      ...(code === undefined ? {} : { code }),
      message: res.error?.message
        ?? (isZhCopy() ? '无法列出远程文件夹，请重试。' : 'Couldn’t list the remote folder. Try again.'),
    }
  }
  const value = res.value as { entries?: unknown } | undefined
  const rawEntries = Array.isArray(value?.entries) ? value.entries : []
  const entries: DirEntry[] = []
  for (const item of rawEntries) {
    if (typeof item !== 'object' || item === null) continue
    const rec = item as { name?: unknown; kind?: unknown; type?: unknown }
    if (typeof rec.name !== 'string' || rec.name === '') continue
    const rawKind = rec.kind ?? rec.type
    if (rawKind === 'directory') entries.push({ name: rec.name, kind: 'directory' })
    else if (rawKind === 'file') entries.push({ name: rec.name, kind: 'file' })
  }
  return { ok: true, entries }
}

/** Read a remote (`cloud:*`) text file via `workspaceFiles/read` without touching local disk. */
export async function remoteReadFile(
  scopeId: string,
  relativePath: string,
  bridge?: RemoteFilesBridge,
): Promise<ReadFileResult> {
  const res = await callRemoteWorkspaceFilesRpc('workspaceFiles/read', scopeId, relativePath, bridge)
  if (!res.ok) {
    if (res.error?.code === 'workspace-file/not-text') {
      return { ok: true, binary: true, text: '' }
    }
    return {
      ok: false,
      message: res.error?.message ?? (isZhCopy() ? '无法读取远程文件，请重试。' : 'Couldn’t read the remote file. Try again.'),
    }
  }
  const value = res.value as {
    text?: unknown
    content?: unknown
    lines?: unknown
    eof?: unknown
    truncated?: unknown
    binary?: unknown
  } | undefined
  let text = ''
  if (typeof value?.text === 'string') {
    text = value.text
  } else if (typeof value?.content === 'string') {
    text = value.content
  } else if (Array.isArray(value?.lines)) {
    text = value.lines.filter((line): line is string => typeof line === 'string').join('\n')
  }
  return {
    ok: true,
    text,
    binary: value?.binary === true,
    truncated: value?.eof === false || value?.truncated === true,
  }
}

/** Read a remote (`cloud:*`) image via `workspaceFiles/readImage` (falling back to `workspaceFiles/readBytes`). */
export async function remoteReadFileMedia(
  scopeId: string,
  relativePath: string,
  bridge?: RemoteFilesBridge,
): Promise<ReadFileMediaResult> {
  const imageRes = await callRemoteWorkspaceFilesRpc('workspaceFiles/readImage', scopeId, relativePath, bridge)
  if (imageRes.ok && typeof imageRes.value === 'object' && imageRes.value !== null) {
    const val = imageRes.value as { data?: unknown; base64?: unknown; mediaType?: unknown; mime?: unknown; truncated?: unknown }
    const base64 = typeof val.data === 'string' ? val.data : (typeof val.base64 === 'string' ? val.base64 : undefined)
    if (base64 !== undefined) {
      const mime = typeof val.mediaType === 'string'
        ? val.mediaType
        : (typeof val.mime === 'string' ? val.mime : inferImageMime(relativePath))
      return { ok: true, mime, base64, truncated: val.truncated === true }
    }
  }
  const bytesRes = await callRemoteWorkspaceFilesRpc('workspaceFiles/readBytes', scopeId, relativePath, bridge)
  if (bytesRes.ok && typeof bytesRes.value === 'object' && bytesRes.value !== null) {
    const val = bytesRes.value as { data?: unknown; eof?: unknown }
    if (val.data instanceof Uint8Array) {
      return {
        ok: true,
        mime: inferImageMime(relativePath),
        base64: bytesToBase64(val.data),
        truncated: val.eof === false,
      }
    }
    if (typeof val.data === 'string') {
      return {
        ok: true,
        mime: inferImageMime(relativePath),
        base64: val.data,
        truncated: val.eof === false,
      }
    }
  }
  return {
    ok: false,
    message: imageRes.error?.message
      ?? bytesRes.error?.message
      ?? (isZhCopy() ? '无法读取远程图片，请重试。' : 'Couldn’t read the remote image. Try again.'),
  }
}

/** Stat a remote (`cloud:*`) file or directory via `workspaceFiles/stat`. */
export async function remoteStatFile(
  scopeId: string,
  relativePath: string,
  bridge?: RemoteFilesBridge,
): Promise<StatFileResult> {
  const res = await callRemoteWorkspaceFilesRpc('workspaceFiles/stat', scopeId, relativePath, bridge)
  if (!res.ok) {
    const code = mapRemoteErrorCode(res.error?.code)
    return {
      ok: false,
      ...(code === undefined ? {} : { code }),
      message: res.error?.message
        ?? (isZhCopy() ? '无法读取远程路径信息，请重试。' : 'Couldn’t read remote path info. Try again.'),
    }
  }
  const val = res.value as {
    path?: unknown
    absolutePath?: unknown
    type?: unknown
    isFile?: unknown
    isDirectory?: unknown
    size?: unknown
    bytes?: unknown
    mtimeMs?: unknown
  } | undefined
  const type: StatFileResult['type'] = val?.type === 'directory' || val?.isDirectory === true
    ? 'directory'
    : (val?.type === 'file' || val?.isFile === true ? 'file' : 'other')
  const size = typeof val?.size === 'number' ? val.size : (typeof val?.bytes === 'number' ? val.bytes : undefined)
  return {
    ok: true,
    ...(typeof val?.path === 'string' ? { path: val.path } : {}),
    ...(typeof val?.absolutePath === 'string' ? { absolutePath: val.absolutePath } : {}),
    type,
    ...(size === undefined ? {} : { size }),
    ...(typeof val?.mtimeMs === 'number' ? { mtimeMs: val.mtimeMs } : {}),
  }
}

function remoteReadOnly(): WriteFileResult {
  return { ok: false, code: 'remote/read-only', message: 'Remote workspace files are read-only.' }
}

/**
 * Bind desktop listing IPC when `window.shell` is present, routing non-local
 * (`cloud:*`) sessions exclusively to remote `workspaceFiles/*` RPCs.
 * @param options - optional remote scope resolver and RPC bridge.
 * @returns injected list/read callbacks; each local call no-ops outside the desktop app.
 */
export function readFilesShell(
  options?: ReadFilesShellOptions,
): Omit<FilesShellInjected, 'mentionFile' | 'appendComposerText'> {
  /* v8 ignore next -- browser-only module; Node coverage never sees a missing window. */
  const shell = typeof window === 'undefined'
    ? undefined
    : (window as Window & { shell?: FilesShell }).shell
  const resolveScope = (cwd: string, sessionId?: string): string | undefined => (
    options?.resolveRemoteScope?.(cwd, sessionId) ?? (isRemoteSessionId(sessionId) ? sessionId : undefined)
  )
  const bridge = options?.remoteBridge
  return {
    listDir: (cwd, relativePath, sessionId) => {
      const remoteScope = resolveScope(cwd, sessionId)
      if (remoteScope !== undefined) return remoteListDir(remoteScope, relativePath, bridge)
      return shell?.listDir?.(cwd, relativePath) ?? Promise.resolve(missingList())
    },
    readFile: (cwd, relativePath, sessionId) => {
      const remoteScope = resolveScope(cwd, sessionId)
      if (remoteScope !== undefined) return remoteReadFile(remoteScope, relativePath, bridge)
      return shell?.readFile?.(cwd, relativePath) ?? Promise.resolve(missingRead())
    },
    readFileMedia: (cwd, relativePath, sessionId) => {
      const remoteScope = resolveScope(cwd, sessionId)
      if (remoteScope !== undefined) return remoteReadFileMedia(remoteScope, relativePath, bridge)
      return shell?.readFileMedia?.(cwd, relativePath) ?? Promise.resolve(missingMedia())
    },
    statFile: (cwd, relativePath, sessionId) => {
      const remoteScope = resolveScope(cwd, sessionId)
      if (remoteScope !== undefined) return remoteStatFile(remoteScope, relativePath, bridge)
      return Promise.resolve({
        ok: false,
        message: isZhCopy() ? '仅远程会话可读取工作区信息。' : 'Workspace info is only available in remote sessions.',
      })
    },
    writeFile: (cwd, relativePath, text, expectedText) => {
      if (resolveScope(cwd) !== undefined) return Promise.resolve(remoteReadOnly())
      return shell?.writeFile?.(cwd, relativePath, text, expectedText) ?? Promise.resolve(missingWrite())
    },
    createFile: (cwd, relativePath, text) => {
      if (resolveScope(cwd) !== undefined) return Promise.resolve(remoteReadOnly())
      return shell?.createFile?.(cwd, relativePath, text) ?? Promise.resolve(missingWrite())
    },
    createDir: (cwd, relativePath) => {
      if (resolveScope(cwd) !== undefined) return Promise.resolve(remoteReadOnly())
      return shell?.createDir?.(cwd, relativePath) ?? Promise.resolve(missingWrite())
    },
    renamePath: (cwd, oldRelativePath, newRelativePath) => {
      if (resolveScope(cwd) !== undefined) return Promise.resolve(remoteReadOnly())
      return shell?.renamePath?.(cwd, oldRelativePath, newRelativePath) ?? Promise.resolve(missingWrite())
    },
    deleteToTrash: (cwd, relativePath) => {
      if (resolveScope(cwd) !== undefined) return Promise.resolve(remoteReadOnly())
      return shell?.deleteToTrash?.(cwd, relativePath) ?? Promise.resolve(missingWrite())
    },
    searchFiles: shell?.searchFiles === undefined
      ? undefined
      : (cwd, searchOptions) => {
          if (resolveScope(cwd) !== undefined) {
            return Promise.resolve({
              ok: false,
              code: 'remote/unsupported',
              message: isZhCopy() ? '远程工作区通过目录列表进行文件搜索。' : 'Remote workspace file search uses directory listing.',
            })
          }
          return shell.searchFiles!(cwd, searchOptions)
        },
    searchContent: (cwd, searchOptions) => {
      if (resolveScope(cwd) !== undefined) {
        return Promise.resolve({ ok: false, code: 'remote/unsupported', message: 'Content search is unavailable for remote workspaces.' })
      }
      return shell?.searchContent?.(cwd, searchOptions) ?? Promise.resolve(missingSearch())
    },
    cancelSearch: (searchId) => shell?.cancelSearch?.(searchId) ?? Promise.resolve({ ok: true }),
    listEditors: () => shell?.listEditors?.() ?? Promise.resolve([]),
    openInEditor: (input) => {
      if (resolveScope(input.cwd) !== undefined) return Promise.resolve(remoteReadOnly())
      return shell?.openInEditor?.(input) ?? Promise.resolve(missingWrite())
    },
    showItemInFolder: (cwd, relativePath) => {
      if (resolveScope(cwd) !== undefined) return Promise.resolve(remoteReadOnly())
      return shell?.showItemInFolder?.(cwd, relativePath) ?? Promise.resolve(missingWrite())
    },
    openWithSystemDefault: (cwd, relativePath) => {
      if (resolveScope(cwd) !== undefined) return Promise.resolve(remoteReadOnly())
      return shell?.openWithSystemDefault?.(cwd, relativePath) ?? Promise.resolve(missingWrite())
    },
  }
}
