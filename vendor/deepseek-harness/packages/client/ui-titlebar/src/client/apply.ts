/** Registers the titlebar panel toggles into the layout-owned trailing cluster. */
import type { Context } from '@deepseek-ai/cordis'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { PanelTogglesInjected } from './PanelToggles.tsx'
import { PanelToggles } from './PanelToggles.tsx'
import type { PanelToggleRowInjected } from './PanelToggleRow.tsx'
import { SurfacesToggleRow, TerminalToggleRow } from './PanelToggleRow.tsx'
import { ChromeVisibility } from './chrome-visibility.ts'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-shortcuts/client'
import type { ShortcutBinding, ShortcutCatalogEntry, ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import {
  SURFACES_TOGGLE_FIELD, TERMINAL_TOGGLE_FIELD, TITLEBAR_SETTINGS_NAMESPACE,
  type TitlebarSettings,
} from '../titlebar-settings.ts'
import { en, NS, zh, type TitlebarKey } from './locales.ts'

export type { PanelTogglesInjected, PanelTogglesProps } from './PanelToggles.tsx'
export type { TitlebarKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Titlebar panel-toggle copy. */
    titlebar: TitlebarKey
  }
}

/** Services required by the titlebar plugin. */
export const inject = ['slots', 'layout', 'locale', 'connection', 'remote', 'configForms', 'shortcuts']

/** Whether the active on-screen Session suppresses the fixed rightbar (`presentation?.rightbar === 'none'`). */
function isActiveSessionRightbarDisabled(ctx: Context): boolean {
  const sidebarRight = ctx.get('sidebarRight') as {
    isRightbarDisabled?: () => boolean
    mounted?: { getSnapshot(): string | undefined }
  } | undefined
  if (typeof sidebarRight?.isRightbarDisabled === 'function') {
    return sidebarRight.isRightbarDisabled()
  }
  const panelId = (ctx.get('layout') as { panelInfo?: { getSnapshot(): { activePanelId: string | null } } } | undefined)
    ?.panelInfo?.getSnapshot().activePanelId
  if (panelId !== undefined && panelId !== null) return false
  const byId = (ctx.get('sessions') as {
    list?: { getSnapshot(): { byId?: Record<string, { retainedBy?: { mainView?: number }; presentation?: unknown }> } }
  } | undefined)?.list?.getSnapshot().byId
  if (byId === undefined) return false
  const mountedId = sidebarRight?.mounted?.getSnapshot()
  const active = mountedId !== undefined
    ? byId[mountedId]
    : Object.values(byId).find(session => (session.retainedBy?.mainView ?? 0) > 0)
  return (active?.presentation as { readonly rightbar?: string } | null | undefined)?.rightbar === 'none'
}

/** Toggle the single right panel shared by guide and content, or route to the bot task deck when rightbar is disabled. */
function toggleSurfaces(ctx: Context): void {
  if (isActiveSessionRightbarDisabled(ctx)) {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('dsh:toggle-bot-task-deck'))
    }
    return
  }
  const sidebarRight = ctx.get('sidebarRight')
  if (sidebarRight === undefined) return
  try {
    sidebarRight.toggleExpanded()
  } catch {
    // Non-conversation panels without an active preview mount no sidebarRight surface.
  }
}

/**
 * Register the dictionaries, inject the panel toggles at order 40, and
 * contribute the Interface Settings rows.
 * @param ctx - Client root context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-titlebar: dictionaries')
  const t = ctx.locale.bind(NS)

  // Desktop runtime: the panel chords are registry commands (single owner,
  // rebindable, region-gated). The DOM listener in PanelToggles stays as the
  // web fallback only.
  const panels: ShortcutBinding = { code: 'Backslash', modifiers: ['primary'] }
  const drawer: ShortcutBinding = { code: 'Backquote', modifiers: ['primary'] }
  ctx.effect(() => ctx.shortcuts.register({
    id: 'surfaces.toggle' as ShortcutCommandId, label: () => t('surfaces.toggle'),
    aliases: ['right panel', 'surfaces', 'right sidebar'],
    defaults: {
      'desktop:macos': panels, 'desktop:windows': panels, 'desktop:linux': panels,
    },
    regions: ['page', 'editable', 'terminal'], modals: [],
    // Native-priority desktop bindings still reach the owner inside a dialog.
    // Neither panel can be operated behind a modal without taking its focus.
    resolve: ({ modal }) => modal === null
      ? { status: 'handled', run: () => { toggleSurfaces(ctx) } }
      : { status: 'blocked', reason: 'modal' },
  }), 'ui-titlebar: surfaces.toggle')
  ctx.effect(() => ctx.shortcuts.register({
    id: 'terminal.drawer.toggle' as ShortcutCommandId, label: () => t('terminal.toggle'),
    aliases: ['terminal drawer', 'terminal toggle'],
    defaults: {
      'desktop:macos': drawer, 'desktop:windows': drawer, 'desktop:linux': drawer,
    },
    regions: ['page', 'editable', 'terminal'], modals: [],
    resolve: ({ modal }) => {
      if (modal !== null) return { status: 'blocked', reason: 'modal' }
      const items = (ctx.get('workspaces') as { list?: { getSnapshot(): { items?: unknown[] } } } | undefined)
        ?.list?.getSnapshot().items
      if (items !== undefined && items.length === 0) {
        return { status: 'blocked', reason: t('terminal.toggle') }
      }
      return { status: 'handled', run: () => { ctx.layout.toggleTerminalDrawer() } }
    },
  }), 'ui-titlebar: terminal.drawer.toggle')

  const host = ctx.configForms.get<TitlebarSettings>(TITLEBAR_SETTINGS_NAMESPACE)
  const terminalChrome = new ChromeVisibility(host, TERMINAL_TOGGLE_FIELD)
  const surfacesChrome = new ChromeVisibility(host, SURFACES_TOGGLE_FIELD)

  ctx.slots.inject('shell.titlebar.trailing', () => ctx.slots.register({
    name: 'shell.titlebar.trailing',
    id: 'panel-toggles',
    order: 40,
    locale: NS,
    inject: (): PanelTogglesInjected => ({
      toggleSurfaces: () => { toggleSurfaces(ctx) },
      toggleTerminalDrawer: () => { ctx.layout.toggleTerminalDrawer() },
      hooks: {
        terminalToggle: terminalChrome.visible,
        surfacesToggle: surfacesChrome.visible,
        shortcuts: ctx.shortcuts.catalog as ObservableSnapshot<readonly ShortcutCatalogEntry[]>,
      },
    }),
  }, PanelToggles))

  ctx.slots.inject('settings.interface.item', () => ctx.slots.register({
    name: 'settings.interface.item',
    id: 'terminal-toggle',
    order: 30,
    locale: NS,
    inject: (): PanelToggleRowInjected => ({
      hooks: {
        visible: terminalChrome.visible,
        writable: terminalChrome.writable,
        shortcuts: ctx.shortcuts.catalog as ObservableSnapshot<readonly ShortcutCatalogEntry[]>,
      },
      setVisible: (value) => { terminalChrome.setVisible(value) },
    }),
  }, TerminalToggleRow))

  ctx.slots.inject('settings.interface.item', () => ctx.slots.register({
    name: 'settings.interface.item',
    id: 'surfaces-toggle',
    order: 40,
    locale: NS,
    inject: (): PanelToggleRowInjected => ({
      hooks: {
        visible: surfacesChrome.visible,
        writable: surfacesChrome.writable,
        shortcuts: ctx.shortcuts.catalog as ObservableSnapshot<readonly ShortcutCatalogEntry[]>,
      },
      setVisible: (value) => { surfacesChrome.setVisible(value) },
    }),
  }, SurfacesToggleRow))
}
