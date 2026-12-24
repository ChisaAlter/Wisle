/** Registers the titlebar Git split button into the layout-owned trailing cluster. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { sessionTitlebarWorkingDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type { GitActionsInjected } from './GitActionsControl.tsx'
import { GitActionsControl } from './GitActionsControl.tsx'
import type { GitChromeRowInjected } from './GitChromeRow.tsx'
import { GitChromeRow } from './GitChromeRow.tsx'
import { ChromeVisibility } from './chrome-visibility.ts'
import type { BranchRef } from './branches.ts'
import { GIT_STATUS_WINDOW_REFRESH_DEBOUNCE_MS, type GitProgressEvent, type GitResult, type VcsStatus } from './git-logic.ts'
import { createGitStatusStore } from './status-store.ts'
import { GIT_SETTINGS_NAMESPACE, TITLEBAR_GIT_FIELD, type GitSettings } from '../git-settings.ts'
import { en, NS, zh, type GitKey } from './locales.ts'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'

function isZhCopy(): boolean {
  const injected = (globalThis as { __DSH_LOCALE__?: unknown }).__DSH_LOCALE__
  if (typeof injected === 'string' && injected.trim() !== '') return injected.toLowerCase().startsWith('zh')
  if (typeof document !== 'undefined' && document.documentElement.lang.trim() !== '') return document.documentElement.lang.toLowerCase().startsWith('zh')
  if (typeof navigator === 'object' && navigator.language.trim() !== '') return navigator.language.toLowerCase().startsWith('zh')
  return true
}


export type { GitActionsInjected, GitActionsProps } from './GitActionsControl.tsx'
export type { GitKey } from './locales.ts'
export type { GitResult, VcsStatus } from './git-logic.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Titlebar Git action copy. */
    git: GitKey
  }
}

/** Desktop git methods the Electron preload exposes on `window.shell`. */
interface GitShell {
  gitStatus?: (cwd: string) => Promise<VcsStatus | null>
  gitFetchForStatus?: (cwd: string) => Promise<VcsStatus | null>
  gitReadPullRequest?: (cwd: string) => Promise<GitResult & { pr?: VcsStatus['pr'] }>
  gitInit?: (cwd: string) => Promise<GitResult>
  gitCommitPreview?: GitActionsInjected['gitCommitPreview']
  gitCommit?: GitActionsInjected['gitCommit']
  gitPush?: (cwd: string, actionId?: number) => Promise<GitResult>
  gitPull?: (cwd: string, actionId?: number) => Promise<GitResult>
  onGitProgress?: (handler: (event: GitProgressEvent) => void) => () => void
  onGitWorkspacesChanged?: (handler: () => void) => () => void
  gitCreateChangeRequest?: (cwd: string, input?: { title?: string; body?: string }, actionId?: number) => Promise<GitResult>
  gitPublishRepository?: (cwd: string, input: { name: string; visibility: 'public' | 'private'; remoteUrl?: string }, actionId?: number) => Promise<GitResult>
  gitBranchList?: (cwd: string) => Promise<{ ok: boolean; message?: string; branches?: import('./branches.ts').BranchRef[] }>
  gitCheckLargeFiles?: (cwd: string) => Promise<GitResult & { files?: Array<{ path: string; size: number }> }>
  gitSwitchBranch?: (cwd: string, ref: string) => Promise<GitResult & { refName?: string }>
  gitCreateBranch?: (cwd: string, name: string) => Promise<GitResult & { refName?: string }>
  openExternal?: (url: string) => Promise<boolean>
  openWorkspacePath?: (cwd: string, relativePath: string) => Promise<GitResult>
}

function noBranchList(): Promise<{ ok: boolean; message: string; branches: BranchRef[] }> {
  return Promise.resolve({
    ok: false,
    message: unavailable().message
      ?? (isZhCopy() ? '无法获取 Git 状态，请在桌面端打开。' : 'Git status is unavailable. Open in the desktop app.'),
    branches: [],
  })
}

function unavailable(): GitResult {
  return {
    ok: false,
    message: isZhCopy() ? '无法获取 Git 状态，请在桌面端打开。' : 'Git status is unavailable. Open in the desktop app.',
  }
}

/**
 * Bind desktop git IPC when `window.shell` is present.
 * @returns injected git callbacks; each call no-ops outside the desktop app.
 */
function readGitShell(): Omit<GitActionsInjected, 'hooks' | 'statusStore'> {
  /* v8 ignore next -- browser-only module; Node coverage never sees a missing window. */
  const readShell = (): GitShell | undefined => (
    typeof window === 'undefined'
      ? undefined
      : (window as Window & { shell?: GitShell }).shell
  )
  return {
    gitStatus: cwd => readShell()?.gitStatus?.(cwd) ?? Promise.resolve(null),
    gitFetchForStatus: cwd => readShell()?.gitFetchForStatus?.(cwd) ?? Promise.resolve(null),
    gitReadPullRequest: cwd => readShell()?.gitReadPullRequest?.(cwd) ?? Promise.resolve({ ...unavailable(), pr: null }),
    gitInit: cwd => readShell()?.gitInit?.(cwd) ?? Promise.resolve(unavailable()),
    gitCommitPreview: cwd => readShell()?.gitCommitPreview?.(cwd) ?? Promise.resolve(unavailable()),
    gitCommit: (cwd, message, filePaths, actionId, options) => readShell()?.gitCommit?.(cwd, message, filePaths, actionId, options) ?? Promise.resolve(unavailable()),
    gitPush: (cwd, actionId) => readShell()?.gitPush?.(cwd, actionId) ?? Promise.resolve(unavailable()),
    gitPull: (cwd, actionId) => readShell()?.gitPull?.(cwd, actionId) ?? Promise.resolve(unavailable()),
    onGitProgress: handler => readShell()?.onGitProgress?.(handler) ?? (() => {}),
    onWorkspacesChanged: handler => readShell()?.onGitWorkspacesChanged?.(handler) ?? (() => {}),
    gitCreateChangeRequest: (cwd, input, actionId) =>
      readShell()?.gitCreateChangeRequest?.(cwd, input, actionId) ?? Promise.resolve(unavailable()),
    gitPublishRepository: (cwd, input, actionId) =>
      readShell()?.gitPublishRepository?.(cwd, input, actionId) ?? Promise.resolve(unavailable()),
    gitBranchList: cwd => readShell()?.gitBranchList?.(cwd) ?? noBranchList(),
    gitCheckLargeFiles: cwd => readShell()?.gitCheckLargeFiles?.(cwd) ?? Promise.resolve(unavailable()),
    gitSwitchBranch: (cwd, ref) => readShell()?.gitSwitchBranch?.(cwd, ref) ?? Promise.resolve(unavailable()),
    gitCreateBranch: (cwd, name) => readShell()?.gitCreateBranch?.(cwd, name) ?? Promise.resolve(unavailable()),
    openExternal: url => readShell()?.openExternal?.(url) ?? Promise.resolve(false),
    openWorkspacePath: (cwd, relativePath) => readShell()?.openWorkspacePath?.(cwd, relativePath) ?? Promise.resolve(unavailable()),
  }
}

/** Services required by the git plugin. */
export const inject = ['slots', 'locale', 'connection', 'remote', 'configForms']

/**
 * Register the dictionaries, inject the Git split button at order 20, and
 * contribute the Interface Settings row.
 * @param ctx - Client root context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-git: dictionaries')

  const gitChrome = new ChromeVisibility<GitSettings>(
    ctx.configForms.get<GitSettings>(GIT_SETTINGS_NAMESPACE),
    TITLEBAR_GIT_FIELD,
  )
  const shell = readGitShell()
  const statusStore = createGitStatusStore(shell)

  ctx.effect(() => {
    let timer: number | null = null
    const scheduleFocusRefresh = (): void => {
      if (statusStore.isBusy()) return
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        timer = null
        statusStore.refreshActive()
      }, GIT_STATUS_WINDOW_REFRESH_DEBOUNCE_MS)
    }
    const onVisibility = (): void => {
      if (document.visibilityState === 'hidden') return
      scheduleFocusRefresh()
    }
    const offWorkspaces = shell.onWorkspacesChanged(() => {
      statusStore.refreshActive()
    })
    const panelInfo = ctx.get('layout')?.panelInfo
    let lastPanelId = panelInfo?.getSnapshot().activePanelId ?? null
    const offPanel = panelInfo?.subscribe(() => {
      const nextPanelId = panelInfo.getSnapshot().activePanelId
      if (lastPanelId !== null && nextPanelId === null) statusStore.refreshActive()
      lastPanelId = nextPanelId
    })
    window.addEventListener('focus', scheduleFocusRefresh)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      offWorkspaces()
      offPanel?.()
      if (timer !== null) window.clearTimeout(timer)
      window.removeEventListener('focus', scheduleFocusRefresh)
      document.removeEventListener('visibilitychange', onVisibility)
      statusStore.dispose()
    }
  }, 'ui-git: status cache lifecycle')

  ctx.inject(['sessions'], (scope) => {
    scope.effect(() => {
      const syncActiveCwd = (): void => {
        const list = scope.sessions.list.getSnapshot()
        const mainId = scope.sessions.mainSessionId !== undefined
          ? scope.sessions.mainSessionId.getSnapshot()
          : list.ids.find(id => (list.byId[id]?.retainedBy.mainView ?? 0) > 0)
        const mainView = mainId === undefined ? undefined : list.byId[mainId]
        statusStore.setActiveCwd(sessionTitlebarWorkingDirectory(mainView, list.byId))
      }
      const offSessions = scope.sessions.list.subscribe(syncActiveCwd)
      const offMain = scope.sessions.mainSessionId?.subscribe(syncActiveCwd)
      syncActiveCwd()
      return () => {
        offMain?.()
        offSessions()
        statusStore.setActiveCwd(undefined)
      }
    }, 'ui-git: active session cwd status')
  })

  ctx.slots.inject('shell.titlebar.trailing', () => ctx.slots.register({
    name: 'shell.titlebar.trailing',
    id: 'git-actions',
    order: 20,
    locale: NS,
    inject: (): GitActionsInjected => ({
      ...shell,
      statusStore,
      hooks: { titlebarGit: gitChrome.visible },
    }),
  }, GitActionsControl))

  ctx.slots.inject('settings.interface.item', () => ctx.slots.register({
    name: 'settings.interface.item',
    id: 'titlebar-git',
    order: 20,
    locale: NS,
    inject: (): GitChromeRowInjected => ({
      hooks: { titlebarGit: gitChrome.visible, writable: gitChrome.writable },
      setTitlebarGit: (value) => { gitChrome.setVisible(value) },
    }),
  }, GitChromeRow))
}
