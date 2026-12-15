// All mounted message clocks share one local-midnight boundary. No timers
// or message references survive the final subscriber.
import { useSyncExternalStore } from 'react'
import { msUntilNextLocalMidnight, startOfLocalDay } from './message-chrome.ts'

const listeners = new Set<() => void>()
let timer: ReturnType<typeof setTimeout> | undefined

function today(): number { return startOfLocalDay(Date.now()) }

function schedule(): void {
  timer = setTimeout(() => {
    schedule()
    for (const update of listeners) update()
  }, msUntilNextLocalMidnight(Date.now()))
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  if (timer === undefined) schedule()
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) {
      clearTimeout(timer)
      timer = undefined
    }
  }
}

/**
 * Local calendar-day epoch that advances at each local midnight.
 * @returns Midnight ms for the current local day; updates after the boundary.
 */
export function useCalendarDay(): number {
  return useSyncExternalStore(subscribe, today, today)
}
