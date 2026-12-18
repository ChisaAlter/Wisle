import { useSyncExternalStore } from 'react'

/** Document rendering policy shared by motion and decorative primitives. */
export function minimalModeActive(): boolean {
  return typeof document !== 'undefined' && document.documentElement.hasAttribute('data-dsh-minimal')
}

/** Subscribers to the document's render-mode broadcasts. */
const subscribers = new Set<() => void>()
/** Document that carries the one shared `dsh:render-mode` listener. */
let listening: Document | undefined

/** Fan one document broadcast out to every mounted consumer. */
function broadcast(): void {
  for (const notify of [...subscribers]) notify()
}

/**
 * Join the shared render-mode feed. Every consumer shares one document listener
 * for the lifetime of the page: decorative primitives mount and unmount with
 * each session view, and a per-instance document listener would be torn down
 * and re-added for every one of them on every switch.
 * @param notify - store change callback from React.
 * @returns the unsubscribe callback.
 */
function subscribe(notify: () => void): () => void {
  subscribers.add(notify)
  if (typeof document !== 'undefined' && listening !== document) {
    listening?.removeEventListener('dsh:render-mode', broadcast)
    document.addEventListener('dsh:render-mode', broadcast)
    listening = document
  }
  return () => { subscribers.delete(notify) }
}

/** Server and pre-document renders run without minimal mode. */
function serverSnapshot(): boolean {
  return false
}

/** Follow live document policy changes without polling or a per-frame subscription. */
export function useMinimalMode(): boolean {
  return useSyncExternalStore(subscribe, minimalModeActive, serverSnapshot)
}
