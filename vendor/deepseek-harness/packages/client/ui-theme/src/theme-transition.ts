/**
 * Smooth color-scheme transition driver shared by every `ThemeRuntime.setTheme`
 * caller (Appearance tiles, General row, and external menus such as the account
 * launcher). Prefers the View Transitions API for a whole-window cross-fade that
 * never flashes an unstyled intermediate frame, and falls back to a short CSS
 * color transition with a synchronous commit so non-View-Transition environments
 * (including jsdom unit tests) keep their immediate write contract. Never mounts
 * overlay canvases, star rings, or starfields.
 */

/** Root attribute enabling the CSS color-transition fallback. */
export const THEME_TRANSITION_ATTR = 'data-dsh-theme-transition'

/** Fallback CSS transition duration; kept in sync with base.css. */
const THEME_FALLBACK_TRANSITION_MS = 240

/** How long the fallback attribute stays on after commit (allows fades to finish). */
const FALLBACK_CLEANUP_MS = THEME_FALLBACK_TRANSITION_MS + 60

interface ViewTransitionLike {
  updateCallbackDone?: Promise<unknown>
  finished?: Promise<unknown>
  skipTransition?: () => void
}

type DocumentWithViewTransition = Omit<Document, 'startViewTransition'> & {
  startViewTransition?: (update: () => void) => ViewTransitionLike
}

/** Options for one color-scheme transition commit. */
export interface ThemeTransitionOptions {
  /** Skip animation under minimal rendering mode. */
  minimalMode?: boolean
}

let generation = 0
let fallbackTimer: ReturnType<typeof setTimeout> | undefined
let activeViewTransition: ViewTransitionLike | undefined

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function clearFallback(): void {
  if (fallbackTimer !== undefined) {
    clearTimeout(fallbackTimer)
    fallbackTimer = undefined
  }
  if (typeof document !== 'undefined') {
    document.documentElement.removeAttribute(THEME_TRANSITION_ATTR)
  }
}

function runCommitOnce(commit: () => void): () => void {
  let committed = false
  return () => {
    if (committed) return
    committed = true
    commit()
  }
}

/**
 * Commit a theme write inside a smooth cross-fade when supported, else synchronously.
 * @param commit - synchronous theme mutation and persistence callback.
 * @param options - minimal-mode opt-out.
 */
export function runThemeTransition(commit: () => void, options?: ThemeTransitionOptions): void {
  const next = generation + 1
  generation = next
  clearFallback()

  if (typeof document === 'undefined' || options?.minimalMode === true || prefersReducedMotion()) {
    commit()
    return
  }

  const doc = document as DocumentWithViewTransition
  if (typeof doc.startViewTransition === 'function') {
    const commitOnce = runCommitOnce(commit)
    try {
      activeViewTransition?.skipTransition?.()
      const transition = doc.startViewTransition(() => { commitOnce() })
      activeViewTransition = transition
      // If the browser skips a transition before invoking update(), commitOnce still guarantees the write.
      void Promise.resolve(transition.updateCallbackDone).then(
        () => { commitOnce() },
        () => { commitOnce() },
      )
      void Promise.resolve(transition.finished).catch(() => undefined).then(() => {
        if (activeViewTransition === transition) activeViewTransition = undefined
      })
      return
    } catch {
      commitOnce()
      return
    }
  }

  const root = document.documentElement
  root.setAttribute(THEME_TRANSITION_ATTR, '')
  try {
    commit()
  } finally {
    const timer = setTimeout(() => {
      if (generation !== next) return
      fallbackTimer = undefined
      root.removeAttribute(THEME_TRANSITION_ATTR)
    }, FALLBACK_CLEANUP_MS)
    fallbackTimer = timer
    if (typeof timer !== 'number') timer.unref()
  }
}

/** Clear any pending fallback attribute/timer and skip an in-flight view transition. */
export function resetThemeTransition(): void {
  generation += 1
  clearFallback()
  activeViewTransition?.skipTransition?.()
  activeViewTransition = undefined
}
