/**
 * Layout plugin, browser half: one register() call contributes AppFrame into
 * the runtime's built-in 'root' slot and, in the same breath, declares the
 * child slots (declaration = exclusive render authority), seats the
 * layout store (panel geometry, whose widths persist in localStorage), and
 * wires the panel-action service face.
 * ctx.layout selects the main panel and controls column geometry; Session
 * selection belongs to the Session Controller. A second effect seats the theme
 * presenter, which projects ctx.theme snapshots onto document.body.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-theme/client'
import type { HostObservable, SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PanelInfo, ShellModeSnapshot, LayoutChromeSnapshot } from './service.ts'
import { MinimalModePrompt } from './MinimalModePrompt.tsx'
import { AppFrame, type AppFrameInjected } from './AppFrame.tsx'
import { createLayoutStore, LAYOUT_WIDTHS_STORAGE_KEY, saveLayoutWidths } from './stores.ts'
import { LayoutController } from './service.ts'
import type { ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import {
  en as layoutEn, ja as layoutJa, es as layoutEs, fr as layoutFr,
  de as layoutDe, ru as layoutRu, pt as layoutPt, zh as layoutZh,
  type LayoutLocaleKey,
} from './locales.ts'
import { en, ja, es, fr, de, ru, pt, zh } from './shortcut-locales.ts'
import { ThemePresenter } from './theme-presenter.ts'
import type { TitlebarDensity } from './titlebar-density.ts'

export type { TitlebarDensity }

// Contract exports only (export-convergence rule: cross-package consumers
// keep a symbol exported; test-only/package-internal symbols live off /src).
// ILayout: the ctx.layout face consumers and test fakes type against.
// OwnerShare contracts below are the render-side halves registrants compose
// against; the frame components and the store factory are package-internal.
export { LayoutController } from './service.ts'
export type { ILayout, LayoutChromeSnapshot, MainPanelId, PanelInfo, ShellMode, ShellModeSnapshot } from './service.ts'
export {
  DEFAULT_SHELL_MODE_SNAPSHOT, SHELL_MODE_STORAGE_KEY, deriveShellModeSnapshot,
  isDesktopTabsCapable, normalizeShellMode, persistShellMode, readInitialShellMode,
  useShellModeFallback, type UseShellMode,
} from './shell-mode.ts'
export { TITLEBAR_PENDING_ROOM_ATTR } from './titlebar-density.ts'

/** Selector hook over root-scoped panel selection. */
export type UsePanelInfo = SnapshotSelectorHook<PanelInfo>

/** Selector hook over lightweight shell chrome visibility flags. */
export type UseLayoutChrome = SnapshotSelectorHook<LayoutChromeSnapshot>

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The outward face only; the concrete service stays inside this plugin. */
    layout: import('./service.ts').ILayout
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Layout keyboard command labels. */
    'shortcuts.layout': keyof typeof zh
    /** Shell frame chrome copy. */
    layout: LayoutLocaleKey
  }

  interface GlobalStandardProps {
    /** Subscribe to the selected main panel independently of parent renders. */
    usePanelInfo: UsePanelInfo
  }

  interface SlotMap {
    // The 'root' entry itself is the runtime's built-in slot (declared
    // there); these are the frame's children, declared by the same
    // register() call that contributes AppFrame. Session owners never pass
    // sessionId: the framework injects it as a standard prop.
    /**
     * The whole left column. OCCUPIED by ui-sidebar's SidebarRoot, which
     * declares the workspace and settings seats inside it — registering here
     * replaces the navigation column outright rather than adding to it, and
     * the seats it declares disappear with it. To add something to the
     * sidebar, register into one of those inner seats instead.
     *
     * The occupant receives the frame's collapsed state, width and drawer mode.
     * Drawer content stays mounted while hidden; other browser columns retain
     * a compact control rail while collapsed.
     */
    'sidebar': { kind: 'single'; scope: 'root'; owner: SidebarOwnerProps }
    /**
     * Central panel selected by sidebar entry id. The reserved `conversation`
     * key hosts the Conversation; other keys receive no Session binding.
     * The Conversation spans the centre column's titlebar and content rows;
     * every other key renders inside the content row only.
     */
    'main': { kind: 'keyed'; scope: 'root' }
    /**
     * The right column: a track the centre makes room for, or nothing. OCCUPIED
     * by the right Sidebar, which uses the resolved column width in normal
     * mode and covers the viewport in fullscreen, retaining the wide-screen
     * column reservation underneath.
     *
     * Whether the panel is shown, and whether it takes a track, is the
     * occupant's own recorded business — it reports the composition of its
     * expanded and presentation state through `ctx.layout`, and the frame sizes
     * the track and places the resize handle from that. The expand control is
     * not this column's: it is a button in the conversation header. The root
     * occupant decides when to render its Session-bound content.
     */
    'rightbar': { kind: 'single'; scope: 'root'; owner: RightbarOwnerProps }
    /**
     * The far-right surfaces column, shown when the layout opens it. Absent
     * an occupant the column still mounts at its solved width (0 when closed).
     * Session-optional: the occupant owns both the no-session and live-session
     * states without changing its React identity.
     *
     * No owner props: the framework injects the session id and hooks for the
     * `session-maybe` scope, and `ctx.layout` owns whether the column is open.
     */
    'surfaces': { kind: 'single'; scope: 'session-maybe'; owner: SurfacesOwnerProps }
    /**
     * Full-width bottom content below all three columns. Its rendered height
     * reduces the columns' available height; empty content reserves no space.
     * The occupant owns its height, visibility, and controls. It receives no
     * Session binding and remains mounted across main-panel navigation.
     */
    'shell.bottom': { kind: 'single'; scope: 'root' }
    /**
     * Frame-wide floating layer, above every column and outside their scroll
     * containers. Deliberately generic and unowned by any feature: a badge, a
     * toast stack or a status pill all belong here, and entries order among
     * themselves. The layer itself is click-through — entries opt back into
     * pointer events — so an occupant never blocks the app underneath.
     *
     * This is the additive seat for a frame-wide surface of your own: a fresh
     * `id` is added beside the shipped entries instead of replacing them.
     */
    'shell.overlay': { kind: 'list'; scope: 'root' }
    /**
     * Ordered controls at the trailing end of the frame title bar. Register a
     * component that accepts the frame's title-bar owner props, including the
     * right-panel visibility state. A fresh id adds a control beside existing
     * entries; an occupied id replaces that entry. With no registrants this
     * title-bar area stays empty.
     */
    'shell.titlebar.trailing': { kind: 'list'; scope: 'root'; owner: TitlebarTrailingOwnerProps }
    /**
     * Multi-session tab bar hosted in the desktop 40px global top bar between
     * `shell.leading` and the native window controls.
     */
    'shell.titlebar.tabs': { kind: 'single'; scope: 'root' }
    /**
     * Conversation terminal drawer content. Register one component for the
     * optional current Session; a later registration replaces it. The frame
     * provides the Session scope and mounts an empty drawer track when nobody
     * registers.
     */
    'shell.terminalDrawer': { kind: 'single'; scope: 'session-maybe'; owner: TerminalDrawerOwnerProps }
    /**
     * Window-chrome seat at the frame's top-left, over every main panel.
     * Mounted for narrow drawers and collapsed macOS desktop sidebars. macOS
     * traffic lights sit before it outside native fullscreen; browser controls
     * start at the frame edge.
     * OCCUPIED by ui-sidebar's reopen/New Session controls.
     *
     * While the seat is mounted the frame publishes
     * `--dsh-frame-leading-clearance` (the inline inset the seat's band
     * occupies, measured from the frame's left edge); a main panel whose
     * content reaches the top-left corner pads by it so nothing lands under
     * the lights or the controls.
     */
    'shell.leading': { kind: 'single'; scope: 'root' }
  }
}

// OwnerShare contracts — the render-side share the slot owner supplies at
// renderSlot. Registrants IMPORT these and compose their full component props
// from the framework-derived shares. Conversation business state and actions arrive through
// framework-standard hooks and each registrant's inject face, not owner props.

/** Sidebar owner share: live column state from the frame's concession solve. */
export interface SidebarOwnerProps {
  /** True when closed; a drawer is hidden, while other browser columns retain a rail. */
  collapsed: boolean
  /** Rendered column width in px (SIDEBAR_COLLAPSED when collapsed, 0 in a closed phone drawer). */
  width: number
  /** Present the retained sidebar content as an overlay drawer; the desktop frame leaves it unset and keeps its own phone overlay. */
  drawer?: boolean
  /**
   * True while the frame eases its column tracks after a collapse, expand, or fold change, and false during a
   * resize drag or a viewport change; a sidebar that sets its own width eases it on the same curve meanwhile.
   */
  animating?: boolean
}

/** Right column owner share: resolved normal geometry and opening eligibility. */
export interface RightbarOwnerProps {
  /** Resolved normal panel width in px, not the saved preference; zero if it cannot fit. */
  width: number
  /** Current frame width in px. */
  viewportWidth: number
  /**
   * Whether a normal right panel can retain 300px beside a 400px center.
   * Before a narrow opening, includes the space from collapsing the left sidebar.
   */
  canShow: boolean
}

/** Surfaces owner share: empty — session facts arrive through session-maybe hooks. */
export interface SurfacesOwnerProps {}

/** Visibility is separate from Session lifetime: keep an opened PTY mounted on close. */
export interface TerminalDrawerOwnerProps {
  /** Absent for hosts that render the drawer directly. */
  readonly collapsed?: boolean
  /** Maximum track height after reserving space for the conversation. */
  readonly drawerLimit?: number | undefined
}

/**
 * Titlebar trailing owner share: live layout widths (0 = closed) and the
 * label-density AppFrame derived from the conversation column. This is the
 * SlotMap home; session-log-export type-imports this package for the merge.
 */
export interface TitlebarTrailingOwnerProps {
  /** Surfaces column width in px (0 when closed). */
  surfaces: number
  /** True while the upstream rightbar track is shown (desktop right Sidebar). */
  rightbarShown: boolean
  /** Terminal drawer height in px (0 when closed). */
  terminalDrawer: number
  /** True when the current Session uses plugin-managed presentation. */
  managedSession: boolean
  /**
   * Label collapse while the cluster shares the conversation column.
   * Omitted means full labels; AppFrame always writes it.
   */
  density?: TitlebarDensity
  /** The session header renders the workspace controls on this desktop. */
  workspaceInHeader?: boolean
  /** Omit the layout buttons for a workspace-only rendering. */
  hideLayoutToggles?: boolean
}

/** Required services (cordis fiber inject — the loader passes all module exports as an object plugin). */
export const inject = ['slots', 'theme', 'locale', 'shortcuts']

/**
 * Client plugin body: provide ctx.layout, then one register() call — AppFrame
 * into 'root' with its child-slot declarations, the layout store seat,
 * and the shared root instance supplying commands and the panel-info source.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register('shortcuts.layout', { zh, en, ja, es, fr, de, ru, pt }), 'layout: command labels')
  ctx.effect(() => ctx.locale.register('layout', {
    zh: layoutZh, en: layoutEn, ja: layoutJa, es: layoutEs,
    fr: layoutFr, de: layoutDe, ru: layoutRu, pt: layoutPt,
  }), 'layout: chrome copy')
  const t = ctx.locale.bind('shortcuts.layout')

  ctx.effect(() => {
    // Headless profiles can instantiate client registrations without browser media APIs.
    const query = typeof matchMedia === 'function'
      ? matchMedia('(device-posture: folded) and (orientation: landscape)') : undefined
    const foldedLandscape: HostObservable<boolean> = {
      getSnapshot: () => query?.matches ?? false,
      subscribe: (listener) => {
        query?.addEventListener('change', listener)
        return () => { query?.removeEventListener('change', listener) }
      },
    }
    const savedWidths = createSnapshotStore<unknown>(null, { persist: { name: LAYOUT_WIDTHS_STORAGE_KEY } })
    const handle = createLayoutStore(savedWidths.getSnapshot())
    const instance = handle.create()
    const store: typeof handle = { ...handle, create: () => instance }
    const disposeWidths = saveLayoutWidths(instance, savedWidths)
    const retainMainPanels = (): void => {
      instance.actions.retainMainPanels(ctx.slots.entries('main').flatMap(entry =>
        entry.options.key === undefined ? [] : [entry.options.key]))
    }
    const panelInfo: HostObservable<PanelInfo> = {
      getSnapshot: () => instance.getSnapshot().panelInfo,
      subscribe: listener => instance.subscribe(listener),
    }
    const sidebarOccupied: HostObservable<boolean> = {
      getSnapshot: () => ctx.slots.entries('sidebar').length > 0,
      subscribe: listener => ctx.slots.subscribe('sidebar', listener),
    }
    const shellMode: HostObservable<ShellModeSnapshot> = {
      getSnapshot: () => instance.getSnapshot().shellMode,
      subscribe: listener => instance.subscribe(listener),
    }
    let cachedChrome: LayoutChromeSnapshot = {
      rightbarShown: instance.getSnapshot().layoutInfo.rightbarShown,
      terminalDrawerOpen: instance.getSnapshot().layoutInfo.terminalDrawer > 0,
    }
    const layoutChrome: HostObservable<LayoutChromeSnapshot> = {
      getSnapshot: () => {
        const info = instance.getSnapshot().layoutInfo
        const rightbarShown = info.rightbarShown
        const terminalDrawerOpen = info.terminalDrawer > 0
        if (cachedChrome.rightbarShown !== rightbarShown || cachedChrome.terminalDrawerOpen !== terminalDrawerOpen) {
          cachedChrome = { rightbarShown, terminalDrawerOpen }
        }
        return cachedChrome
      },
      subscribe: listener => instance.subscribe(listener),
    }
    const fallbackRightbarToggle = (): boolean => {
      // Fallback when a rightbar service is present on ctx without registering
      // through layout.registerRightbarToggle (e.g. minimal harnesses).
      const getService = (ctx as unknown as { get: (key: string) => unknown }).get
      const sidebarRight = getService.call(ctx, 'sidebarRight') as {
        isExpanded?: () => boolean
        toggleExpanded?: () => void
      } | undefined
      if (sidebarRight?.toggleExpanded === undefined) return false
      try {
        sidebarRight.toggleExpanded()
        return true
      } catch {
        // Non-conversation panels without an active preview mount no sidebarRight surface.
        return false
      }
    }
    const layout = new LayoutController(
      instance.actions,
      id => ctx.slots.entries('main').some(entry => entry.options.key === id),
      panelInfo,
      shellMode,
      layoutChrome,
      fallbackRightbarToggle,
    )
    const toggleRightbar = (): void => {
      layout.toggleRightbar()
    }
    const disposePanelInfo = ctx.slots.provideRoot({
      hooks: { panelInfo: layout.panelInfo },
    })
    const disposeService = ctx.reflect.provide('layout', layout)
    const disposeRegistration = ctx.slots.register({
      name: 'root',
      locale: 'layout',
      children: {
        'sidebar': { kind: 'single', scope: 'root' },
        'main': { kind: 'keyed', scope: 'root' },
        'rightbar': { kind: 'single', scope: 'root' },
        'surfaces': { kind: 'single', scope: 'session-maybe' },
        'shell.bottom': { kind: 'single', scope: 'root' },
        'shell.overlay': { kind: 'list', scope: 'root' },
        'shell.titlebar.trailing': { kind: 'list', scope: 'root' },
        'shell.titlebar.tabs': { kind: 'single', scope: 'root' },
        'shell.terminalDrawer': { kind: 'single', scope: 'session-maybe' },
        'shell.leading': { kind: 'single', scope: 'root' },
      },
      store,
      inject: (): AppFrameInjected => ({
        hooks: { foldedLandscape, sidebarOccupied },
        toggleRightbar,
        bindDesktopTrailingRenderer: (renderer) => { layout.bindDesktopTrailingRenderer(renderer) },
      }),
    }, AppFrame)
    const disposeShortcut = ctx.shortcuts.register({
      id: 'sidebar.left.toggle' as ShortcutCommandId, label: () => t('toggle'), aliases: ['sidebar', 'toggle left sidebar'],
      defaults: {
        'desktop:macos': { code: 'KeyB', modifiers: ['primary'] },
        'desktop:windows': { code: 'KeyB', modifiers: ['primary'] },
        'desktop:linux': { code: 'KeyB', modifiers: ['primary'] },
        'web:macos': { code: 'KeyB', modifiers: ['primary', 'alt'] },
        'web:windows': { code: 'KeyB', modifiers: ['primary', 'alt'] },
      },
      regions: ['page', 'editable'], modals: ['sidebar'],
      resolve: ({ modal }) => modal !== null && modal !== 'sidebar'
        ? { status: 'pass' }
        : { status: 'handled', run: () => { layout.toggleSidebar() } },
    })
    const disposePanels = ctx.slots.subscribe('main', retainMainPanels)
    retainMainPanels()
    return () => {
      disposeShortcut()
      layout.dispose()
      disposePanels()
      disposeRegistration()
      disposePanelInfo()
      disposeWidths()
      // provide()'s disposer settles asynchronously; teardown is synchronous fire-and-forget.
      void disposeService()
    }
  }, 'ui-layout: service + root registration')

  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'minimal-mode-suggestion', locale: 'settings.theme',
    inject: () => ({
      hooks: { minimalSuggestion: ctx.theme.minimalSuggestion },
      decide: (choice: 'enable' | 'later' | 'never') => { ctx.theme.decideMinimalSuggestion(choice) },
    }),
  }, MinimalModePrompt))

  // Theme presentation: pure DOM writes from resolved snapshots — initial
  // state through the getter once, then event-driven only; no React path.
  ctx.effect(() => {
    const presenter = new ThemePresenter()
    presenter.start()
    presenter.apply(ctx.theme.getTheme())
    const off = ctx.on('theme/change', (snapshot) => { presenter.apply(snapshot) })
    return () => {
      off()
      presenter.dispose()
    }
  }, 'ui-layout: theme presenter')
}
