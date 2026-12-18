/** Registers the bottom-drawer and right-panel Terminal shells on separate stores. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-surfaces/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import { appendToDraft } from './draft.ts'
import { formatTerminalDraft } from './selection.ts'
import { TerminalDrawer } from './TerminalDrawer.tsx'
import { TerminalSurface } from './TerminalSurface.tsx'
import { en, NS, zh, type TerminalKey } from './locales.ts'
import { bindPtyListeners } from './pty-bridge.ts'
import { readPtyShell, type PtyShell, type TerminalShellInjected } from './shell.ts'
import { createTerminalSessionStore } from './stores.ts'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'

export type { TerminalDrawerProps } from './TerminalDrawer.tsx'
export type { TerminalSurfaceProps } from './TerminalSurface.tsx'
export type { TerminalKey } from './locales.ts'
export type { TerminalShellInjected } from './shell.ts'
export { createTerminalSessionStore, MAX_TERMINALS_PER_GROUP } from './stores.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** User-terminal drawer and surface copy. */
    terminal: TerminalKey
  }
}

/** Services required by the user-terminal plugin. */
export const inject = ['slots', 'layout', 'locale']
const OPEN_SURFACE_EVENT = 'dshd-open-surface'
const PENDING_PREVIEW_URL_KEY = 'dshd-pending-preview-url'
const PENDING_PREVIEW_SESSION_KEY = 'dshd-pending-preview-session'
const PENDING_PREVIEW_FORWARD_KEY = 'dshd-pending-preview-forward'

interface WorkspacesFace {
  openPath?: (path: string, options?: { line?: number }) => Promise<void>
}

function layoutFace(ctx: Context): Pick<TerminalShellInjected, 'toggleTerminalDrawer' | 'setTerminalDrawer'> {
  return {
    toggleTerminalDrawer: () => { ctx.layout.toggleTerminalDrawer() },
    setTerminalDrawer: px => { ctx.layout.setTerminalDrawer(px) },
  }
}

function workflowFace(ctx: Context): Pick<
  TerminalShellInjected,
  'mentionTerminal' | 'writeClipboard' | 'openWorkspacePath' | 'openExternal'
> {
  return {
    mentionTerminal: (sessionId, input) => {
      const fragment = formatTerminalDraft(input)
      if (fragment.length === 0) return
      appendToDraft(ctx, sessionId, fragment)
    },
    writeClipboard: async (text) => {
      const clipboard = globalThis.navigator?.clipboard
      if (clipboard === undefined) return
      await clipboard.writeText(text)
    },
    openWorkspacePath: (absolutePath, options) => {
      const workspaces = ctx.get('workspaces') as WorkspacesFace | undefined
      if (options === undefined) void workspaces?.openPath?.(absolutePath)
      else void workspaces?.openPath?.(absolutePath, options)
    },
    openExternal: (url) => {
      const shell = (window as Window & { shell?: { openExternal?: (next: string) => Promise<unknown> } }).shell
      void shell?.openExternal?.(url)
    },
  }
}

/**
 * Register dictionaries and inject each terminal shell onto its own store handle.
 * @param ctx - Client root context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-user-terminal: dictionaries')
  const drawerStore = createTerminalSessionStore()
  const surfaceStore = createTerminalSessionStore()
  ctx.effect(
    () => bindPtyListeners([drawerStore, surfaceStore], readPtyShell()),
    'ui-user-terminal: pty bridge',
  )
  const injected = (sessionId: SessionId | undefined): TerminalShellInjected => ({
    ...readPtyShell(),
    ...layoutFace(ctx),
    ...workflowFace(ctx),
    // Loopback links open the surfaces Browser occupant of the Session that
    // raised them: the pending key launches the URL when the panel mounts,
    // the event reaches a live one, and the surfaces column opens.
    openLocalUrl: (url, context) => {
      const dispatchPreview = (
        targetUrl: string,
        forward?: {
          id: string
          remotePort: number
          localPort: number
          remoteUrl: string
          localUrl: string
          host?: string
          username?: string
        },
      ): void => {
        try {
          sessionStorage.setItem(PENDING_PREVIEW_URL_KEY, targetUrl)
          sessionStorage.removeItem('dshd-pending-preview-presentation')
          if (sessionId === undefined) sessionStorage.removeItem(PENDING_PREVIEW_SESSION_KEY)
          else sessionStorage.setItem(PENDING_PREVIEW_SESSION_KEY, sessionId)
          if (forward === undefined) sessionStorage.removeItem(PENDING_PREVIEW_FORWARD_KEY)
          else sessionStorage.setItem(PENDING_PREVIEW_FORWARD_KEY, JSON.stringify(forward))
        } catch {
          // Quota / SecurityError: Preview still listens for the event when mounted.
        }
        window.dispatchEvent(new CustomEvent(OPEN_SURFACE_EVENT, {
          detail: forward === undefined
            ? { kind: 'preview', url: targetUrl, sessionId }
            : { kind: 'preview', url: targetUrl, sessionId, forward },
        }))
      }
      const shell = typeof window === 'undefined'
        ? undefined
        : (window as Window & { shell?: PtyShell }).shell
      const cwd = context?.cwd
      if (cwd && typeof shell?.sshForwardOpen === 'function') {
        void shell.sshForwardOpen({ cwd, url, ...(sessionId !== undefined ? { sessionId } : {}) })
          .then((result) => {
            if (result?.ok && result.forwarded && result.localUrl && result.id
              && typeof result.remotePort === 'number' && typeof result.localPort === 'number') {
              dispatchPreview(result.localUrl, {
                id: result.id,
                remotePort: result.remotePort,
                localPort: result.localPort,
                remoteUrl: result.remoteUrl ?? url,
                localUrl: result.localUrl,
                ...(result.host ? { host: result.host } : {}),
                ...(result.username ? { username: result.username } : {}),
              })
              return
            }
            dispatchPreview(result?.localUrl || url)
          })
          .catch(() => {
            dispatchPreview(url)
          })
        return
      }
      dispatchPreview(url)
    },
  })

  ctx.slots.inject('shell.terminalDrawer', () => ctx.slots.register({
    name: 'shell.terminalDrawer',
    store: drawerStore,
    locale: NS,
    inject: injected,
  }, TerminalDrawer))

  ctx.slots.inject('surfaces.terminal', () => ctx.slots.register({
    name: 'surfaces.terminal', store: surfaceStore, locale: NS, inject: injected,
  }, TerminalSurface))
}
