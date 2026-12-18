/**
 * Single source of truth for desktop shell layout mode (`tabs` vs `classic`).
 *
 * Ownership contract:
 * - `mode` is the sole writable persisted preference (`localStorage[SHELL_MODE_STORAGE_KEY]`).
 * - `capable` is a read-only host capability flag (false while Windows native titlebar
 *   `data-windows-titlebar` is active or outside a DOM document).
 * - `desktopTabs` is a read-only derived boolean (`capable && !phone && mode === 'tabs'`).
 * - `src/preload/index.js` may mirror the stored key onto `dataset.desktopTabs` before
 *   first paint; once ui-layout activates, this module owns all writes and DOM sync.
 */

import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots/client'

/** LocalStorage key shared between preload first-paint mirror and ui-layout. */
export const SHELL_MODE_STORAGE_KEY = 'dsh.desktop.shellMode.v1'

/** Writable desktop shell layout mode preference. */
export type ShellMode = 'tabs' | 'classic'

/** Immutable snapshot published through `ctx.layout.shellMode` and `useShellMode`. */
export interface ShellModeSnapshot {
  /** Persisted user preference (`tabs` | `classic`). */
  readonly mode: ShellMode
  /** Whether the host window supports desktop top-tabs chrome (read-only capability). */
  readonly capable: boolean
  /** Effective top-tabs layout state (`capable && !phone && mode === 'tabs'`). */
  readonly desktopTabs: boolean
}

/** Selector hook over root-scoped shell layout mode state. */
export type UseShellMode = SnapshotSelectorHook<ShellModeSnapshot>

/** Safe fallback snapshot for isolated tests that omit `useShellMode`. */
export const DEFAULT_SHELL_MODE_SNAPSHOT: ShellModeSnapshot = Object.freeze({
  mode: 'classic',
  capable: false,
  desktopTabs: false,
})

/**
 * Constant fallback selector hook so slot consumers can write
 * `(useShellMode ?? useShellModeFallback)(s => s.desktopTabs)` unconditionally
 * without violating the Rules of Hooks when mounted in isolated tests.
 */
export const useShellModeFallback: UseShellMode = selector => selector(DEFAULT_SHELL_MODE_SNAPSHOT)

/**
 * Normalize an arbitrary persisted value to a valid {@link ShellMode}.
 * @param raw - raw storage string or unknown input.
 * @returns `'tabs'`, `'classic'`, or `undefined` when unrecognized.
 */
export function normalizeShellMode(raw: unknown): ShellMode | undefined {
  if (raw === 'tabs' || raw === 'classic') return raw
  return undefined
}

/**
 * Whether the current document is capable of rendering desktop top-tabs chrome.
 * Native Windows titlebar mode (`data-windows-titlebar`) opts out unconditionally.
 * @param doc - target document (defaults to global `document` when present).
 * @returns true when the host supports desktop top-tabs layout.
 */
export function isDesktopTabsCapable(doc: Document | undefined = typeof document === 'undefined' ? undefined : document): boolean {
  if (doc === undefined) return false
  return !doc.documentElement.hasAttribute('data-windows-titlebar')
}

/**
 * Read the initial writable shell mode preference from storage, falling back
 * to the preload-mirrored `html[data-desktop-tabs]` attribute.
 * @param win - browser window (defaults to global `window` when present).
 * @param doc - target document (defaults to global `document` when present).
 * @returns normalized initial shell mode (`'tabs'` or `'classic'`).
 */
export function readInitialShellMode(
  win: Window | undefined = typeof window === 'undefined' ? undefined : window,
  doc: Document | undefined = typeof document === 'undefined' ? undefined : document,
): ShellMode {
  if (doc === undefined || !isDesktopTabsCapable(doc)) return 'classic'
  try {
    const stored = normalizeShellMode(win?.localStorage.getItem(SHELL_MODE_STORAGE_KEY))
    if (stored !== undefined) return stored
  } catch {
    // Ignore storage restrictions (sandboxed iframes / private browsing).
  }
  return doc.documentElement.dataset.desktopTabs === 'true' ? 'tabs' : 'classic'
}

/**
 * Derive an immutable {@link ShellModeSnapshot} from preference, host capability,
 * and narrow-phone state.
 * @param mode - writable user preference.
 * @param capable - read-only host capability.
 * @param phone - true when the viewport is in portrait phone mode.
 * @returns derived snapshot.
 */
export function deriveShellModeSnapshot(mode: ShellMode, capable: boolean, phone: boolean): ShellModeSnapshot {
  return {
    mode,
    capable,
    desktopTabs: capable && !phone && mode === 'tabs',
  }
}

/**
 * Project the effective `snapshot.desktopTabs` boolean onto `html[data-desktop-tabs]`
 * when the host is capable. This is the single DOM projection point so narrow/phone
 * viewports never leave `html[data-desktop-tabs="true"]` diverging from the layout.
 * @param snapshot - derived shell mode snapshot.
 * @param doc - target document.
 */
export function syncShellModeDataset(
  snapshot: ShellModeSnapshot,
  doc: Document | undefined = typeof document === 'undefined' ? undefined : document,
): void {
  if (doc === undefined || !snapshot.capable) return
  const next = snapshot.desktopTabs ? 'true' : 'false'
  if (doc.documentElement.dataset.desktopTabs !== next) {
    doc.documentElement.dataset.desktopTabs = next
  }
}

/**
 * Persist the writable `mode` preference to localStorage and project the
 * effective `desktopTabs` state onto `html[data-desktop-tabs]`.
 * @param mode - next writable preference.
 * @param capable - whether the host supports desktop top-tabs chrome.
 * @param win - browser window.
 * @param doc - target document.
 * @param effectiveDesktopTabs - optional effective boolean (defaults to `capable && mode === 'tabs'`).
 */
export function persistShellMode(
  mode: ShellMode,
  capable: boolean,
  win: Window | undefined = typeof window === 'undefined' ? undefined : window,
  doc: Document | undefined = typeof document === 'undefined' ? undefined : document,
  effectiveDesktopTabs?: boolean,
): void {
  syncShellModeDataset({
    mode,
    capable,
    desktopTabs: effectiveDesktopTabs ?? (capable && mode === 'tabs'),
  }, doc)
  try {
    win?.localStorage.setItem(SHELL_MODE_STORAGE_KEY, mode)
  } catch {
    // Ignore storage restrictions.
  }
}
