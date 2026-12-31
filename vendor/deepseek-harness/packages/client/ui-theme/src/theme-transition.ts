/**
 * Smooth color-scheme commit shared by `ThemeRuntime.setTheme` and the Cinema
 * Eclipse totality flip. Uses a temporary `data-dsh-theme-transition` CSS color
 * transition (340ms ease-in-out) with a synchronous DOM commit so live WebGL
 * canvases and the fullscreen eclipse overlay keep painting in real time — never
 * root View Transitions, which snapshot-hide live canvases mid-crossfade.
 */

/** Root attribute enabling the CSS palette transition (styled in base.css). */
export const THEME_TRANSITION_ATTR = 'data-dsh-theme-transition'

/** CSS transition duration in ms; kept in sync with base.css. */
export const THEME_TRANSITION_MS = 340

/** Attribute retention window after commit (fade duration + safety margin). */
const TRANSITION_CLEANUP_MS = THEME_TRANSITION_MS + 80

/** Options for one color-scheme transition commit. */
export interface ThemeTransitionOptions {
  /** Skip transition and commit synchronously under minimal rendering mode. */
  minimalMode?: boolean
}

let generation = 0
let cleanupTimer: ReturnType<typeof setTimeout> | undefined

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function clearCleanupTimer(): void {
  if (cleanupTimer !== undefined) {
    clearTimeout(cleanupTimer)
    cleanupTimer = undefined
  }
}

/**
 * Commit a theme write inside a smooth CSS color crossfade (or synchronously in
 * minimal/reduced-motion/no-DOM environments). Reentrant-safe: a nested commit
 * supersedes the outer cleanup timer and owns the shared attribute lifetime.
 * @param commit - synchronous theme mutation and persistence callback.
 * @param options - minimal-mode opt-out.
 */
export function runThemeTransition(commit: () => void, options?: ThemeTransitionOptions): void {
  const next = ++generation
  clearCleanupTimer()

  if (typeof document === 'undefined' || options?.minimalMode === true || prefersReducedMotion()) {
    if (typeof document !== 'undefined') document.documentElement.removeAttribute(THEME_TRANSITION_ATTR)
    commit()
    return
  }

  const root = document.documentElement
  root.setAttribute(THEME_TRANSITION_ATTR, '')
  commit()
  if (generation !== next) return
  cleanupTimer = setTimeout(() => {
    cleanupTimer = undefined
    if (generation === next) root.removeAttribute(THEME_TRANSITION_ATTR)
  }, TRANSITION_CLEANUP_MS)
}

/** Clear any pending palette transition timer and remove the root transition attribute. */
export function resetThemeTransition(): void {
  generation += 1
  clearCleanupTimer()
  if (typeof document !== 'undefined') {
    document.documentElement.removeAttribute(THEME_TRANSITION_ATTR)
  }
}
