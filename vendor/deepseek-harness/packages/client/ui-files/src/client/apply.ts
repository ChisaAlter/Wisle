/** Registers the Desktop file tree and editor in the native right Sidebar. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { sessionWorkingDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { en, NS, zh, type FilesKey } from './locales.ts'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client'
import type {} from '@deepseek-ai/dsh-client-ui-surfaces/client'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
import {
  DESKTOP_FILE_KIND,
  DESKTOP_FILE_ID,
  DESKTOP_FILES_ID,
  desktopFileDefinition,
  desktopFilesDefinition,
} from './desktop-files.ts'
import { FilePreview, SidebarFilePreview, SidebarFileTitle } from './FilePreview.tsx'
import { FilesPanel, SidebarFilesPanel, type SidebarFilesPanelProps } from './FilesPanel.tsx'
import { hasFloatingPreview } from './floating-preview.ts'
import {
  isRemoteFilesSession,
  readFilesShell,
  type FilesShellInjected,
  type RemoteWorkspaceFilesClient,
} from './shell.ts'
import { appendToDraft } from './draft.ts'
import { serializeComposerFileLink } from './composerMention.ts'
import { SidebarFloatingPreviewAction } from './SidebarFloatingPreviewAction.tsx'
import { DesktopFileState, type DesktopFileStateInjected } from './desktop-file-state.ts'
import { FileClosePrompt, type FileClosePromptInjected } from './FileClosePrompt.tsx'
import { parseFileAddress, resolveWorkspacePath, sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'

export type { FilesPanelProps, SidebarFilesPanelProps } from './FilesPanel.tsx'
export type { FilePreviewProps, SidebarFilePreviewProps } from './FilePreview.tsx'
export type { FilesKey } from './locales.ts'
export type {
  DirEntry,
  FilesShellInjected,
  ListDirResult,
  ReadFileMediaResult,
  ReadFileResult,
  SearchContentOptions,
  SearchContentResult,
  SearchFileResult,
  SearchFilesOptions,
  SearchFilesResult,
  SearchLineMatch,
  WriteFileResult,
} from './shell.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Files surface copy. */
    files: FilesKey
  }
}

/** Services required by the files plugin. */
export const inject = ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight', 'sessions', 'workspaces']

/**
 * Register dictionaries and inject the tree and preview occupants.
 * @param ctx - Client root context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-files: dictionaries')
  const t = ctx.locale.bind(NS)
  const files = new DesktopFileState()
  ctx.effect(() => () => { files.dispose() }, 'ui-files: draft and close lifecycle')

  const readActiveMainSessionId = (): string | undefined => {
    const uiSession = ctx.get('uiSession') as {
      adapter?: { current?: { getSnapshot?: () => { key?: unknown; props?: { sessionId?: unknown } } } }
    } | undefined
    const current = uiSession?.adapter?.current?.getSnapshot?.()
    if (typeof current?.key === 'string' && current.key !== '') return current.key
    if (typeof current?.props?.sessionId === 'string' && current.props.sessionId !== '') return current.props.sessionId
    const byId = ctx.sessions.list.getSnapshot().byId
    return Object.values(byId).find(row => (row.retainedBy.mainView ?? 0) > 0)?.id
  }

  const resolveRemoteScope = (cwd: string, explicitSessionId?: string): string | undefined => {
    const byId = ctx.sessions.list.getSnapshot().byId
    if (explicitSessionId !== undefined && explicitSessionId !== '') {
      const explicitRow = byId[explicitSessionId as SessionId]
      return isRemoteFilesSession(explicitSessionId, explicitRow) ? explicitSessionId : undefined
    }
    const activeId = readActiveMainSessionId()
    if (activeId !== undefined) {
      const activeRow = byId[activeId as SessionId]
      const activeCwd = sessionWorkingDirectory(activeRow)
      if (isRemoteFilesSession(activeId, activeRow)) {
        if (activeCwd === undefined || activeCwd === '' || activeCwd === cwd) return activeId
      } else if (activeCwd === cwd) {
        return undefined
      }
    }
    for (const row of Object.values(byId)) {
      if (isRemoteFilesSession(row.id, row) && sessionWorkingDirectory(row) === cwd) {
        return row.id
      }
    }
    return undefined
  }

  const remoteBridge = {
    remoteWorkspaceFiles: (): RemoteWorkspaceFilesClient | undefined => (
      (ctx.get('remote') as { workspaceFiles?: RemoteWorkspaceFilesClient } | undefined)?.workspaceFiles
    ),
  }

  const injected = (): FilesShellInjected & DesktopFileStateInjected
    & Pick<SidebarFilesPanelProps, 'openWorkspaceFile' | 'onWorkspacePathRenamed' | 'onWorkspacePathDeleted'> => ({
    ...readFilesShell({ resolveRemoteScope, remoteBridge }),
    mentionFile: (targetSessionId, relativePath) => {
      appendToDraft(ctx, targetSessionId, serializeComposerFileLink(relativePath))
    },
    appendComposerText: (targetSessionId, text) => {
      appendToDraft(ctx, targetSessionId, text)
    },
    readFileBuffer: address => files.read(address),
    writeFileBuffer: (address, buffer) => { files.write(address, buffer) },
    flushFileBuffer: address => { files.flush(address) },
    registerFileSave: (tabId, address, save) => { files.registerSave(tabId, address, save) },
    openWorkspaceFile: async (sessionId, cwd, relativePath, line) => {
      const workspaces = ctx.workspaces as typeof ctx.workspaces & {
        openPath?: (path: string, options: { sessionId: string; line?: number }) => Promise<void>
      }
      if (workspaces.openPath === undefined) throw new Error('workspace path opener is unavailable')
      const options = line === undefined ? { sessionId } : { sessionId, line }
      await workspaces.openPath(resolveWorkspacePath(cwd, relativePath), options)
    },
    onWorkspacePathRenamed: (sessionId, cwd, oldRelativePath, newRelativePath) => {
      const oldAddress = sessionFileAddress(sessionId, resolveWorkspacePath(cwd, oldRelativePath))
      const newAddress = sessionFileAddress(sessionId, resolveWorkspacePath(cwd, newRelativePath))
      files.renamePrefix(oldAddress, newAddress)
      const sidebar = ctx.sidebarRight as typeof ctx.sidebarRight & {
        tabsIn?: (id: SessionId) => readonly { id: string; kind: string; contentId: string }[]
        openResourceIn?: (id: SessionId, address: string) => unknown
        closeIn?: (id: SessionId, tabId: string) => void
      }
      for (const tab of sidebar.tabsIn?.(sessionId as SessionId) ?? []) {
        if (tab.kind !== DESKTOP_FILE_KIND) continue
        if (tab.contentId === oldAddress || tab.contentId.startsWith(`${oldAddress}/`)) {
          const targetAddress = tab.contentId === oldAddress
            ? newAddress
            : `${newAddress}${tab.contentId.slice(oldAddress.length)}`
          sidebar.closeIn?.(sessionId as SessionId, tab.id)
          sidebar.openResourceIn?.(sessionId as SessionId, targetAddress)
        }
      }
    },
    onWorkspacePathDeleted: (sessionId, cwd, relativePath) => {
      const targetAddress = sessionFileAddress(sessionId, resolveWorkspacePath(cwd, relativePath))
      files.deletePrefix(targetAddress)
      const sidebar = ctx.sidebarRight as typeof ctx.sidebarRight & {
        tabsIn?: (id: SessionId) => readonly { id: string; kind: string; contentId: string }[]
        closeIn?: (id: SessionId, tabId: string) => void
      }
      for (const tab of sidebar.tabsIn?.(sessionId as SessionId) ?? []) {
        if (tab.kind !== DESKTOP_FILE_KIND) continue
        if (tab.contentId === targetAddress || tab.contentId.startsWith(`${targetAddress}/`)) {
          sidebar.closeIn?.(sessionId as SessionId, tab.id)
        }
      }
    },
  })

  ctx.effect(() => ctx.sidebarRight.registerCloseHandler(DESKTOP_FILE_KIND, (_sessionId, tab, proceed) => {
    const parsed = parseFileAddress(tab.contentId)
    return files.requestClose(tab.id, tab.contentId, parsed?.path ?? tab.title, proceed)
  }), 'ui-files: unsaved close guard')
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'files-close-confirmation',
    locale: NS,
    inject: (): FileClosePromptInjected => ({
      hooks: { closeRequest: files.closeRequest },
      cancelClose: () => { files.cancelClose() },
      discardClose: () => { files.discardClose() },
      saveClose: () => files.saveClose(),
    }),
  }, FileClosePrompt))

  const cwdOf = (sessionId: string): string | undefined => {
    const cwd = sessionWorkingDirectory(ctx.sessions.list.getSnapshot().byId[sessionId as SessionId])
    return typeof cwd === 'string' && cwd !== '' ? cwd : undefined
  }

  ctx.effect(() => ctx.sidebarRightTabs.register(
    desktopFilesDefinition(t),
  ), 'ui-files: desktop files type')
  ctx.effect(() => ctx.sidebarRightTabs.register(
    desktopFileDefinition(t, cwdOf),
  ), 'ui-files: desktop file type')

  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab',
    key: DESKTOP_FILES_ID,
    locale: NS,
    inject: injected,
  }, SidebarFilesPanel)), 'ui-files: desktop files body')

  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab',
    key: DESKTOP_FILE_ID,
    locale: NS,
    inject: injected,
  }, SidebarFilePreview)), 'ui-files: desktop file body')

  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab.title',
    key: DESKTOP_FILE_ID,
    locale: NS,
  }, SidebarFileTitle)), 'ui-files: desktop file title')

  ctx.slots.inject('surfaces.files', () => ctx.slots.register({
    name: 'surfaces.files', locale: NS, inject: injected,
  }, FilesPanel))
  ctx.slots.inject('surfaces.file', () => ctx.slots.register({
    name: 'surfaces.file', locale: NS, inject: injected,
  }, FilePreview))

  ctx.slots.inject('sidebar.right.tab.document.actions', () => {
    if (!hasFloatingPreview()) return () => {}
    return ctx.slots.register({
      name: 'sidebar.right.tab.document.actions',
      id: 'floating-preview',
      locale: NS,
    }, SidebarFloatingPreviewAction)
  })
}
