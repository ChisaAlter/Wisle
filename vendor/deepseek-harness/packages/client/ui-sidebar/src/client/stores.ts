/**
 * Sidebar shell viewing store: which region tab is selected when plugin
 * tabs occupy `sidebar.nav.tab`, plus in-package chrome coordination between
 * `SidebarRoot` and `HeaderLeadingControls` (replacing window CustomEvents).
 */
import { createSnapshotStore, defineStore, type EngineStoreHandle, type SnapshotStore } from '@deepseek-ai/dsh-client-store'

/** Shared in-package chrome state between SidebarRoot and HeaderLeadingControls. */
export interface SidebarChromeState {
  readonly searchOpen: boolean
  readonly collapsed: boolean
}

/** Focusable chrome control hosted by HeaderLeadingControls in desktopTabs mode. */
export type SidebarChromeControl = 'toggle' | 'search'

/** Focus callbacks registered by HeaderLeadingControls for chrome focus restoration. */
export interface SidebarChromeFocusHandlers {
  readonly toggle?: (() => void) | undefined
  readonly search?: (() => void) | undefined
}

/** In-package coordinator bridging SidebarRoot and HeaderLeadingControls without window events. */
export interface SidebarChromeBridge {
  readonly state: SnapshotStore<SidebarChromeState>
  setSearchOpen(open: boolean): void
  setCollapsed(collapsed: boolean): void
  bindSearchToggle(handler: (() => void) | null): void
  toggleSearch(): boolean
  bindFocusHandlers(handlers: SidebarChromeFocusHandlers | null): void
  focusControl(control: SidebarChromeControl): boolean
}

/** Create one scoped sidebar chrome bridge per plugin mount. */
export function createSidebarChromeBridge(): SidebarChromeBridge {
  const state = createSnapshotStore<SidebarChromeState>({ searchOpen: false, collapsed: false })
  let toggleHandler: (() => void) | null = null
  let focusHandlers: SidebarChromeFocusHandlers | null = null
  return {
    state,
    setSearchOpen(open: boolean) {
      const current = state.getSnapshot()
      if (current.searchOpen === open) return
      state.set({ ...current, searchOpen: open })
    },
    setCollapsed(collapsed: boolean) {
      const current = state.getSnapshot()
      if (current.collapsed === collapsed) return
      state.set({ ...current, collapsed })
    },
    bindSearchToggle(handler: (() => void) | null) {
      toggleHandler = handler
    },
    toggleSearch(): boolean {
      if (toggleHandler === null) return false
      toggleHandler()
      return true
    },
    bindFocusHandlers(handlers: SidebarChromeFocusHandlers | null) {
      focusHandlers = handlers
    },
    focusControl(control: SidebarChromeControl): boolean {
      const handler = focusHandlers?.[control]
      if (handler === undefined) return false
      handler()
      return true
    },
  }
}

/** Built-in sessions region id; plugin tabs use their list-slot `id`. */
export const SESSIONS_TAB_ID = 'sessions'

/** One projected `sidebar.nav.tab` row (id/label from registration options). */
export type SidebarNavTabRow = {
  id: string
  order: number
  label: string
}

/** Selected region tab. `sessions` is the shipped workspace browser. */
type SidebarNavState = {
  selectedTab: string
}

/**
 * Annotation twin of the actions literal below (the export needs a declared
 * return type); drift fails assignability at the defineStore call.
 */
type SidebarNavActions = {
  selectTab: (draft: SidebarNavState, id: string) => void
}

/**
 * Create the sidebar region-tab store handle.
 * @returns the store handle (spec + type + identity + factory in one).
 */
export function createSidebarNavStore(): EngineStoreHandle<SidebarNavState, SidebarNavActions> {
  return defineStore({
    init: (): SidebarNavState => ({ selectedTab: SESSIONS_TAB_ID }),
    persist: 'dsh.sidebar.nav.v1',
    actions: {
      selectTab: (d, id: string) => { d.selectedTab = id },
    },
  })
}
