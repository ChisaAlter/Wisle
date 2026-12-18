/**
 * The root entry's transient layout store: frame measurement, panel geometry
 * as plain widths in px (0 = closed), and the right column's presentation
 * reports. Module level exports the factory only — a module-level handle would
 * pin the store's identity in the module cache (a de-facto singleton surviving
 * plugin reloads). register() receives a shared instance wrapper, AppFrame
 * derives its PropsStore share from the return type, and the service face
 * receives the same bound actions through the registration's store field.
 * Surfaces width and terminal-drawer height persist last-open sizes and whether
 * they were open, so reload and toggle restore the drag.
 */
import { defineStore, type EngineStoreHandle, type ObservableSnapshot, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { MainPanelId } from './service.ts'
import {
  clampWidth, PHONE_MAX, RIGHTBAR_DEFAULT_RATIO, RIGHTBAR_MAX_RATIO, RIGHTBAR_MIN,
  SIDEBAR_AUTO_COLLAPSE, SIDEBAR_DEFAULT, SIDEBAR_DRAWER_BREAKPOINT, SIDEBAR_MAX, SIDEBAR_MIN,
  SURFACES_MAX, SURFACES_MIN, TERMINAL_DRAWER_MIN,
} from './columns.ts'
import { lastDrawerHeight, lastSurfacesWidth, readLayoutPersist, writeLayoutPersist } from './persist.ts'
import {
  deriveShellModeSnapshot, isDesktopTabsCapable, persistShellMode, readInitialShellMode,
  syncShellModeDataset, type ShellMode, type ShellModeSnapshot,
} from './shell-mode.ts'

/** localStorage key of the saved sidebar and right panel widths. */
export const LAYOUT_WIDTHS_STORAGE_KEY = 'dsh.layout.widths'

/**
 * Transient layout preferences. Responsive concessions never rewrite widths;
 * the right panel's expanded state belongs to its occupant. `narrow` mirrors
 * AppFrame's landscape-aware breakpoint reading (viewport <
 * SIDEBAR_AUTO_COLLAPSE) so toggleSidebar can pick semantics, and
 * `narrowExpanded` is the manual override that re-expands the auto-collapsed
 * sidebar over the squeezed center without rewriting the width preference.
 */
type LayoutState = {
  panelInfo: {
    /** Null selects the Conversation; global panels keep the current Session intact. */
    activePanelId: MainPanelId | null
  }
  /** Single source of truth for desktop shell layout mode and derived `desktopTabs`. */
  shellMode: ShellModeSnapshot
  layoutInfo: LayoutInfo
}

type LayoutInfo = {
  sidebar: number
  /** Last positive frame measurement; window width bootstraps the first render. */
  viewportWidth: number
  /** True while AppFrame reads the frame as narrow (portrait below the breakpoint). */
  narrow: boolean
  /** True while the frame is in portrait phone mode (disables desktop top-tabs). */
  phone: boolean
  narrowExpanded: boolean
  /** Far-right surfaces column width in px (0 = closed). */
  surfaces: number
  /** Terminal drawer height in px under the conversation column (0 = closed). */
  terminalDrawer: number
  /**
   * Saved right panel width in px, or null before its first opening. Resizing
   * the frame and closing the panel preserve this preference.
   */
  rightbar: number | null
  /**
   * Whether the right panel is drawn at all, in either presentation.
   *
   * Derived chrome, not a source of truth: whether the right surface is
   * expanded is a recorded fact owned by that surface, reported here so the
   * frame can place the panel's resize handle. The occupant reports it; nothing
   * else writes it.
   */
  rightbarShown: boolean
  /**
   * Whether the normal panel width reserves a grid track, including beneath
   * fullscreen. Reported by the occupant; always false while hidden.
   */
  rightbarTrack: boolean
  /** Reported fullscreen presentation; hides the outer resize handle. */
  rightbarFullscreen: boolean
  /** Suppress transitions for a fullscreen exit until another geometry action. */
  rightbarInstant: boolean
}

/**
 * Annotation twin of the actions literal below (the export needs a declared
 * return type); drift fails assignability at the defineStore call.
 */
type LayoutActions = {
  selectPanel: (draft: LayoutState, panelId: MainPanelId | null) => void
  retainMainPanels: (draft: LayoutState, panelIds: readonly string[]) => void
  setSidebar: (draft: LayoutState, px: number) => void
  toggleSidebar: (draft: LayoutState) => void
  setViewportWidth: (draft: LayoutState, width: number) => void
  setNarrow: (draft: LayoutState, narrow: boolean) => void
  closeNarrowSidebar: (draft: LayoutState) => void
  setRightbar: (draft: LayoutState, px: number) => void
  openRightbar: (draft: LayoutState, track: boolean, fullscreen: boolean) => void
  closeRightbar: (draft: LayoutState) => void
  setSurfaces: (draft: LayoutState, px: number) => void
  toggleSurfaces: (draft: LayoutState) => void
  openSurfaces: (draft: LayoutState) => void
  closeSurfaces: (draft: LayoutState) => void
  toggleTerminalDrawer: (draft: LayoutState) => void
  setTerminalDrawer: (draft: LayoutState, px: number) => void
  setShellMode: (draft: LayoutState, mode: ShellMode) => void
  toggleShellMode: (draft: LayoutState) => void
  setShellPhone: (draft: LayoutState, phone: boolean) => void
  syncShellModeCapability: (draft: LayoutState, capable: boolean) => void
}

/** The width preferences saved across reloads. */
type LayoutWidths = Pick<LayoutInfo, 'sidebar' | 'rightbar'>

/** Read one finite number member of an unvalidated saved value. */
function savedWidth(saved: unknown, key: keyof LayoutWidths): number | undefined {
  if (typeof saved !== 'object' || saved === null) return undefined
  const width: unknown = Reflect.get(saved, key)
  return typeof width === 'number' && Number.isFinite(width) ? width : undefined
}

/**
 * Restore saved widths into their drag ranges. A missing or invalid member
 * keeps its default. A saved closed sidebar (0) restores the default width,
 * as reopening does; the right panel's 70% ceiling applies against the frame
 * at render time.
 */
function restoreWidths(saved: unknown): LayoutWidths {
  const sidebar = savedWidth(saved, 'sidebar')
  const rightbar = savedWidth(saved, 'rightbar')
  return {
    sidebar: sidebar === undefined || sidebar <= 0 ? SIDEBAR_DEFAULT : clampWidth(sidebar, SIDEBAR_MIN, SIDEBAR_MAX),
    rightbar: rightbar === undefined ? null : Math.max(RIGHTBAR_MIN, Math.round(rightbar)),
  }
}

/**
 * Create the layout panel store handle. Sidebar and rightbar widths survive
 * reload via saved widths; surfaces width and terminal-drawer height persist
 * last-open sizes and whether they were open, so reload and toggle restore the
 * drag. For the sidebar the preference IS the width, so closing it forgets its
 * drag width — reopening restores the contract default. The right panel
 * initializes at 45% of the frame on first opening and keeps that px preference
 * across resizes and close. Drag writes clamp to the current frame's range.
 * Narrow sidebar toggles change only the expansion override; opening the right
 * panel clears that override.
 * @param saved - widths previously written by {@link saveLayoutWidths}, unvalidated; omitted starts from the defaults.
 * @returns the store handle (spec + type + identity + factory in one).
 */
export function createLayoutStore(saved?: unknown): EngineStoreHandle<LayoutState, LayoutActions>  {
  const widths = restoreWidths(saved)
  const handle = defineStore({
    init: (): LayoutState => {
      const persisted = readLayoutPersist()
      const phone = window.innerWidth < PHONE_MAX
      const capable = isDesktopTabsCapable()
      const mode = readInitialShellMode()
      const shellMode = deriveShellModeSnapshot(mode, capable, phone)
      syncShellModeDataset(shellMode)
      return {
        panelInfo: { activePanelId: null },
        shellMode,
        layoutInfo: {
          sidebar: widths.sidebar,
          viewportWidth: window.innerWidth,
          narrow: window.innerWidth < SIDEBAR_AUTO_COLLAPSE,
          phone,
          narrowExpanded: false,
          surfaces: persisted?.surfaces ?? 0,
          terminalDrawer: persisted?.terminalDrawer ?? 0,
          rightbar: widths.rightbar ?? (typeof (window as Window & { shell?: { listDir?: unknown } }).shell?.listDir === 'function'
            ? lastSurfacesWidth() : null),
          rightbarShown: false,
          rightbarTrack: false,
          rightbarFullscreen: false,
          rightbarInstant: false,
        },
      }
    },
    actions: {
      selectPanel: (d, panelId: MainPanelId | null) => {
        d.panelInfo.activePanelId = panelId
        if (d.layoutInfo.viewportWidth < SIDEBAR_DRAWER_BREAKPOINT) d.layoutInfo.narrowExpanded = false
      },
      retainMainPanels: (d, panelIds: readonly string[]) => {
        if (d.panelInfo.activePanelId !== null && !panelIds.includes(d.panelInfo.activePanelId)) {
          d.panelInfo.activePanelId = null
        }
      },
      setSidebar: (d, px: number) => {
        d.layoutInfo.rightbarInstant = false
        d.layoutInfo.sidebar = clampWidth(px, SIDEBAR_MIN, SIDEBAR_MAX)
      },
      // Narrow toggles flip only the override: the width preference survives
      // untouched, so re-widening restores the pre-squeeze layout.
      toggleSidebar: (d) => {
        d.layoutInfo.rightbarInstant = false
        if (d.layoutInfo.narrow) d.layoutInfo.narrowExpanded = !d.layoutInfo.narrowExpanded
        else d.layoutInfo.sidebar = d.layoutInfo.sidebar === 0 ? SIDEBAR_DEFAULT : 0
      },
      // Crossing the breakpoint in either direction drops the override: the
      // narrow default is auto-collapsed, the wide state is the preference.
      // `narrow` re-derives here so callers that never report the
      // landscape-aware reading still get the viewport semantics.
      setViewportWidth: (d, width: number) => {
        if (d.layoutInfo.viewportWidth === width) return
        d.layoutInfo.rightbarInstant = false
        const wasNarrow = d.layoutInfo.viewportWidth < SIDEBAR_AUTO_COLLAPSE
        const narrow = width < SIDEBAR_AUTO_COLLAPSE
        const crossedDrawer = (d.layoutInfo.viewportWidth < SIDEBAR_DRAWER_BREAKPOINT) !== (width < SIDEBAR_DRAWER_BREAKPOINT)
        if (wasNarrow !== narrow || crossedDrawer) d.layoutInfo.narrowExpanded = false
        d.layoutInfo.narrow = narrow
        const phone = width < PHONE_MAX
        if (d.layoutInfo.phone !== phone) {
          d.layoutInfo.phone = phone
          const next = deriveShellModeSnapshot(d.shellMode.mode, d.shellMode.capable, phone)
          syncShellModeDataset(next)
          if (next.desktopTabs !== d.shellMode.desktopTabs) d.shellMode = next
        }

        d.layoutInfo.viewportWidth = width
      },
      // Landscape rotates report a wide reading at a narrow viewport; changing
      // the reading drops the override the same way a breakpoint crossing does.
      setNarrow: (d, narrow: boolean) => {
        if (d.layoutInfo.narrow === narrow) return
        d.layoutInfo.rightbarInstant = false
        d.layoutInfo.narrow = narrow
        d.layoutInfo.narrowExpanded = false
      },
      // Session switch on phone/tablet: drop the overlay/re-expanded drawer
      // without rewriting the wide-window width preference.
      closeNarrowSidebar: (d) => { d.layoutInfo.narrowExpanded = false },
      setRightbar: (d, px: number) => {
        d.layoutInfo.rightbarInstant = false
        d.layoutInfo.rightbar = clampWidth(px, RIGHTBAR_MIN, Math.max(RIGHTBAR_MIN, d.layoutInfo.viewportWidth * RIGHTBAR_MAX_RATIO))
        if (typeof (window as Window & { shell?: { listDir?: unknown } }).shell?.listDir === 'function') {
          writeLayoutPersist({ lastSurfaces: d.layoutInfo.rightbar })
        }
      },
      openRightbar: (d, track: boolean, fullscreen: boolean) => {
        if (!d.layoutInfo.rightbarShown || d.layoutInfo.rightbarTrack !== track || d.layoutInfo.rightbarFullscreen !== fullscreen) {
          d.layoutInfo.rightbarInstant = d.layoutInfo.rightbarFullscreen && !fullscreen
        }
        if (!d.layoutInfo.rightbarShown && d.layoutInfo.narrow) d.layoutInfo.narrowExpanded = false
        d.layoutInfo.rightbar ??= Math.max(RIGHTBAR_MIN, Math.round(d.layoutInfo.viewportWidth * RIGHTBAR_DEFAULT_RATIO))
        d.layoutInfo.rightbarShown = true
        d.layoutInfo.rightbarTrack = track
        d.layoutInfo.rightbarFullscreen = fullscreen
      },
      closeRightbar: (d) => {
        if (d.layoutInfo.rightbarShown) d.layoutInfo.rightbarInstant = d.layoutInfo.rightbarFullscreen
        d.layoutInfo.rightbarShown = false
        d.layoutInfo.rightbarTrack = false
        d.layoutInfo.rightbarFullscreen = false
      },
      setSurfaces: (d, px: number) => {
        d.layoutInfo.surfaces = clampWidth(px, SURFACES_MIN, SURFACES_MAX)
        writeLayoutPersist({ surfaces: d.layoutInfo.surfaces, lastSurfaces: d.layoutInfo.surfaces })
      },
      toggleSurfaces: (d) => {
        d.layoutInfo.surfaces = d.layoutInfo.surfaces === 0 ? lastSurfacesWidth() : 0
        writeLayoutPersist({
          surfaces: d.layoutInfo.surfaces,
          ...(d.layoutInfo.surfaces > 0 ? { lastSurfaces: d.layoutInfo.surfaces } : {}),
        })
      },
      openSurfaces: (d) => {
        if (d.layoutInfo.surfaces === 0) d.layoutInfo.surfaces = lastSurfacesWidth()
        writeLayoutPersist({ surfaces: d.layoutInfo.surfaces, lastSurfaces: d.layoutInfo.surfaces })
      },
      closeSurfaces: (d) => {
        d.layoutInfo.surfaces = 0
        writeLayoutPersist({ surfaces: 0 })
      },
      toggleTerminalDrawer: (d) => {
        d.layoutInfo.terminalDrawer = d.layoutInfo.terminalDrawer === 0 ? lastDrawerHeight() : 0
        writeLayoutPersist({
          terminalDrawer: d.layoutInfo.terminalDrawer,
          ...(d.layoutInfo.terminalDrawer > 0 ? { lastDrawer: d.layoutInfo.terminalDrawer } : {}),
        })
      },
      // Floor only: the drawer has no contract ceiling; 0 is reserved for close.
      setTerminalDrawer: (d, px: number) => {
        d.layoutInfo.terminalDrawer = Math.max(TERMINAL_DRAWER_MIN, Math.round(px))
        writeLayoutPersist({ terminalDrawer: d.layoutInfo.terminalDrawer, lastDrawer: d.layoutInfo.terminalDrawer })
      },
      setShellMode: (d, mode: ShellMode) => {
        const capable = isDesktopTabsCapable()
        const next = deriveShellModeSnapshot(mode, capable, d.layoutInfo.phone)
        persistShellMode(mode, capable, undefined, undefined, next.desktopTabs)
        if (next.mode !== d.shellMode.mode || next.capable !== d.shellMode.capable || next.desktopTabs !== d.shellMode.desktopTabs) {
          d.shellMode = next
        }
      },
      toggleShellMode: (d) => {
        const mode: ShellMode = d.shellMode.mode === 'tabs' ? 'classic' : 'tabs'
        const capable = isDesktopTabsCapable()
        const next = deriveShellModeSnapshot(mode, capable, d.layoutInfo.phone)
        persistShellMode(mode, capable, undefined, undefined, next.desktopTabs)
        if (next.mode !== d.shellMode.mode || next.capable !== d.shellMode.capable || next.desktopTabs !== d.shellMode.desktopTabs) {
          d.shellMode = next
        }
      },
      setShellPhone: (d, phone: boolean) => {
        const capable = isDesktopTabsCapable()
        d.layoutInfo.phone = phone
        const next = deriveShellModeSnapshot(d.shellMode.mode, capable, phone)
        syncShellModeDataset(next)
        if (next.capable !== d.shellMode.capable || next.desktopTabs !== d.shellMode.desktopTabs) {
          d.shellMode = next
        }
      },
      syncShellModeCapability: (d, capable: boolean) => {
        const next = deriveShellModeSnapshot(d.shellMode.mode, capable, d.layoutInfo.phone)
        syncShellModeDataset(next)
        if (next.capable !== d.shellMode.capable || next.desktopTabs !== d.shellMode.desktopTabs) {
          d.shellMode = next
        }
      },
    },
  })
  return handle
}

/**
 * Write a layout instance's sidebar and right panel widths whenever either
 * changes, including on every frame of a drag. The right panel's first-open
 * default (45% of the frame) stays unsaved, so a later reload computes it from
 * the frame at that time; only widths the panel takes after that are saved.
 * @param instance - the live layout store instance.
 * @param target - persisted store that receives `{ sidebar, rightbar }`.
 * @returns a disposer that stops saving.
 */
export function saveLayoutWidths(instance: ObservableSnapshot<LayoutState>, target: SnapshotStore<unknown>): () => void {
  const initial = instance.getSnapshot().layoutInfo
  // The in-memory right panel width before the current change; null until the first opening.
  let rightbar = initial.rightbar
  let saved: LayoutWidths = { sidebar: initial.sidebar, rightbar: initial.rightbar }
  return instance.subscribe(() => {
    const next = instance.getSnapshot().layoutInfo
    // Filling null with the first-open default is not a resize.
    const resized = rightbar !== null && next.rightbar !== rightbar
    const widths = { sidebar: next.sidebar, rightbar: resized ? next.rightbar : saved.rightbar }
    rightbar = next.rightbar
    if (widths.sidebar === saved.sidebar && widths.rightbar === saved.rightbar) return
    saved = widths
    target.set(saved)
  })
}
