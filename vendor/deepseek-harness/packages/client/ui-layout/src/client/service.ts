/**
 * LayoutController: the cross-plugin panel-action face behind ctx.layout.
 * Panel geometry and main-panel selection live in the root layout store;
 * the current-session selection lives with the runtime sessions service, and
 * the per-session active view dissolved into ui-conversation's session store
 * (its only consumer). What remains here is the contract other plugins'
 * apply worlds reach for panel transitions (main-panel selection and sidebar
 * toggle, right-panel show/hide from ui-sidebar-right, surfaces and terminal
 * drawer from this desktop's titlebar toggles) — writes stay inside the
 * store's declared action set, shared with the root registration.
 */
import type { ReactNode } from 'react'
import type { BoundActions, HostObservable } from '@deepseek-ai/dsh-client-ui-slots'
import type { Branded } from '@deepseek-ai/dsh-brand'
import { DEFAULT_SHELL_MODE_SNAPSHOT, type ShellMode, type ShellModeSnapshot } from './shell-mode.ts'
import type { createLayoutStore } from './stores.ts'

export type { ShellMode, ShellModeSnapshot }

/** Lightweight layout visibility flags projected to session headers without full layoutInfo churn. */
export interface LayoutChromeSnapshot {
  readonly rightbarShown: boolean
  readonly terminalDrawerOpen: boolean
}

const DEFAULT_LAYOUT_CHROME_SNAPSHOT: LayoutChromeSnapshot = {
  rightbarShown: false,
  terminalDrawerOpen: false,
}

const FALLBACK_SHELL_MODE_OBSERVABLE: HostObservable<ShellModeSnapshot> = {
  getSnapshot: () => DEFAULT_SHELL_MODE_SNAPSHOT,
  subscribe: () => () => {},
}

const FALLBACK_LAYOUT_CHROME_OBSERVABLE: HostObservable<LayoutChromeSnapshot> = {
  getSnapshot: () => DEFAULT_LAYOUT_CHROME_SNAPSHOT,
  subscribe: () => () => {},
}

/** Identity shared by a sidebar panel entry and its main-slot occupant. */
export type MainPanelId = Branded<'MainPanelId'>

/** Root-scoped navigation state exposed to panel-aware components. */
export interface PanelInfo {
  /** Selected global panel; null displays the current Conversation. */
  readonly activePanelId: MainPanelId | null
}

/** The layout store's bound action set (framework-baked, draft params peeled). */
export type PanelActions = BoundActions<ReturnType<typeof createLayoutStore>>

/** Panel navigation and geometry actions exposed through ctx.layout. */
export interface ILayout {
  /** Selected central panel from the same root store used by `usePanelInfo`. */
  readonly panelInfo: HostObservable<PanelInfo>
  /** Single source of truth for desktop shell layout mode and derived `desktopTabs`. */
  readonly shellMode: HostObservable<ShellModeSnapshot>
  /** Lightweight shell chrome visibility flags (`rightbarShown`, `terminalDrawerOpen`). */
  readonly chrome?: HostObservable<LayoutChromeSnapshot> | undefined
  /**
   * Lazily render `shell.titlebar.trailing` inside an active session command menu in desktop tabs mode.
   * @param only - optional list-slot entry id to render exclusively.
   * @returns the rendered slot fragment, or null while unbound.
   */
  renderDesktopTrailing?(only?: string): ReactNode
  /**
   * Persist and apply the desktop shell layout mode (`tabs` | `classic`).
   * @param mode - requested layout mode.
   */
  setShellMode(mode: ShellMode): void
  /** Toggle desktop shell layout mode between `tabs` and `classic`. */
  toggleShellMode(): void
  /**
   * Select a global central panel without changing the current Session.
   * @param panelId - registered main key, or null to show the Conversation.
   * @throws if the selected main key is not registered; preserves the current selection.
   */
  selectPanel(panelId: MainPanelId | null): void
  /**
   * Start an asynchronous navigation, superseding any earlier pending navigation.
   * @returns a signal aborted by the next navigation or layout disposal; check it before committing UI state.
   */
  beginNavigation(): AbortSignal
  /** Toggle the sidebar panel (closed ⟷ contract default width). */
  toggleSidebar(): void
  /** Enable or disable the persistent 52px far-left navigation rail inside column 1. */
  setPersistentRail?(enabled: boolean): void
  /**
   * Report the right panel's presentation without changing its expanded state.
   * @param track - whether the normal panel width reserves a grid track,
   *   including beneath a fullscreen overlay.
   * @param fullscreen - whether the panel covers the frame and hides its outer
   *   resize handle; independent of the underlying grid track.
   */
  openRightbar(track: boolean, fullscreen: boolean): void
  /** Report the right panel as hidden: no track, no handle. */
  closeRightbar(): void
  /**
   * Register the sole right-panel owner's toggle callback so shell controls
   * (such as the desktop top-tabs header button) toggle the same panel
   * without coupling ui-layout to ui-sidebar-right.
   * @param handler - callback toggling the active right sidebar surface.
   * @returns disposer that clears the handler when it is still active.
   */
  registerRightbarToggle?(handler: () => void): () => void
  /**
   * Request toggling the single right panel through its registered owner.
   * @returns true when a registered right-panel owner handled the toggle.
   */
  toggleRightbar?(): boolean
  /** Toggle the surfaces column (closed ⟷ last-open width). */
  toggleSurfaces(): void
  /** Open the surfaces column (no-op when already open). */
  openSurfaces(): void
  /** Close the surfaces column. */
  closeSurfaces(): void
  /** Toggle the terminal drawer (closed ⟷ last-open height). */
  toggleTerminalDrawer(): void
  /**
   * Set the terminal drawer height in px. Clamps to the contract floor and
   * never writes closed; use toggleTerminalDrawer to close.
   * @param px - requested height.
   */
  setTerminalDrawer(px: number): void
}

/** Cross-plugin panel-action face (ctx.layout). */
export class LayoutController implements ILayout {
  private navigation = new AbortController()
  private rightbarToggle: (() => void) | null = null
  private desktopTrailingRenderer: ((only?: string) => ReactNode) | null = null

  /**
   * @param panels - actions of the instance shared with the root entry.
   * @param hasMainPanel - checks the live main-slot registry for a panel id.
   * @param panelInfo - root store's shared central-panel selection source.
   * @param shellMode - root store's shared shell layout mode source.
   * @param chrome - root store's lightweight rightbar/terminal visibility source.
   * @param fallbackRightbarToggle - optional fallback used when no rightbar owner registered.
   */
  constructor(
    private readonly panels: PanelActions,
    private readonly hasMainPanel: (id: MainPanelId) => boolean,
    readonly panelInfo: HostObservable<PanelInfo>,
    readonly shellMode: HostObservable<ShellModeSnapshot> = FALLBACK_SHELL_MODE_OBSERVABLE,
    readonly chrome: HostObservable<LayoutChromeSnapshot> = FALLBACK_LAYOUT_CHROME_OBSERVABLE,
    private readonly fallbackRightbarToggle?: () => boolean,
  ) {}

  /** Persist and apply the desktop shell layout mode (`tabs` | `classic`). */
  setShellMode(mode: ShellMode): void {
    this.panels.setShellMode(mode)
  }

  /** Toggle desktop shell layout mode between `tabs` and `classic`. */
  toggleShellMode(): void {
    this.panels.toggleShellMode()
  }

  /** Select a global panel or return to the Conversation. */
  selectPanel(panelId: MainPanelId | null): void {
    if (panelId !== null && !this.hasMainPanel(panelId)) {
      throw new Error(`layout.selectPanel: main panel "${panelId}" is not registered`)
    }
    this.navigation.abort()
    this.panels.selectPanel(panelId)
  }

  /** @returns the new pending navigation's cancellation signal. */
  beginNavigation(): AbortSignal {
    this.navigation.abort()
    this.navigation = new AbortController()
    return this.navigation.signal
  }

  /** Invalidate pending navigations when the layout owner is unloaded. */
  dispose(): void {
    this.navigation.abort()
    this.rightbarToggle = null
    this.desktopTrailingRenderer = null
  }

  /** Toggle the sidebar panel (closed ⟷ contract default width). */
  toggleSidebar(): void {
    this.panels.toggleSidebar()
  }

  /** Enable or disable the persistent 52px far-left navigation rail inside column 1. */
  setPersistentRail(enabled: boolean): void {
    this.panels.setPersistentRail(enabled)
  }

  /** Report the right panel's track and fullscreen presentation. */
  openRightbar(track: boolean, fullscreen: boolean): void {
    this.panels.openRightbar(track, fullscreen)
  }

  /** Report the right panel as hidden: no track, no handle. */
  closeRightbar(): void {
    this.panels.closeRightbar()
  }

  /** Register the sole right-panel owner's toggle callback. */
  registerRightbarToggle(handler: () => void): () => void {
    this.rightbarToggle = handler
    return () => {
      if (this.rightbarToggle === handler) this.rightbarToggle = null
    }
  }

  /** Toggle the single right panel through its registered owner or fallback. */
  toggleRightbar(): boolean {
    if (this.rightbarToggle !== null) {
      this.rightbarToggle()
      return true
    }
    return this.fallbackRightbarToggle?.() ?? false
  }

  /**
   * Register the desktop-tabs lazy `shell.titlebar.trailing` renderer owned by AppFrame.
   * @param renderer - lazy render callback accepting an optional trailing item id, or null on unmount.
   */
  bindDesktopTrailingRenderer(renderer: ((only?: string) => ReactNode) | null): void {
    this.desktopTrailingRenderer = renderer
  }

  /**
   * Render `shell.titlebar.trailing` lazily for desktop-tabs session command menus.
   * @param only - optional list-slot entry id to render exclusively.
   * @returns the rendered slot fragment, or null while unbound.
   */
  renderDesktopTrailing(only?: string): ReactNode {
    return this.desktopTrailingRenderer?.(only) ?? null
  }

  /** Toggle the surfaces column (closed ⟷ last-open width). */
  toggleSurfaces(): void {
    this.panels.toggleSurfaces()
  }

  /** Open the surfaces column (no-op when already open). */
  openSurfaces(): void {
    this.panels.openSurfaces()
  }

  /** Close the surfaces column. */
  closeSurfaces(): void {
    this.panels.closeSurfaces()
  }

  /** Toggle the terminal drawer (closed ⟷ last-open height). */
  toggleTerminalDrawer(): void {
    this.panels.toggleTerminalDrawer()
  }

  /**
   * Set the terminal drawer height in px.
   * @param px - requested height.
   */
  setTerminalDrawer(px: number): void {
    this.panels.setTerminalDrawer(px)
  }
}
