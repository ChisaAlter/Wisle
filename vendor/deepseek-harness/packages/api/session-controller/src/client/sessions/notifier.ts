import { notifySubscribers } from '@deepseek-ai/dsh-client-store'

type Scheduled = 'none' | 'microtask' | 'frame' | 'task'

/**
 * Run one callback as a fresh macrotask. A MessageChannel post queues behind
 * already-pending input and network tasks without the timer clamp, so the
 * task that delivered a large payload ends before subscribers render it.
 */
export function scheduleTask(fn: () => void): void {
  if (typeof MessageChannel === 'function') {
    const channel = new MessageChannel()
    channel.port1.onmessage = () => {
      channel.port1.onmessage = null
      channel.port1.close()
      fn()
    }
    channel.port2.postMessage(undefined)
    return
  }
  setTimeout(fn, 0)
}

/**
 * Batches structural updates in microtasks and stream updates by animation
 * frame. Reads may rebuild a dirty snapshot without consuming the pending
 * subscriber notification.
 */
export class Notifier {
  private listeners = new Set<() => void>()
  private dirty = false
  private notifyPending = false
  private scheduled: Scheduled = 'none'
  private scheduleGeneration = 0

  /** @param rebuild - snapshot rebuild function injected by the owner (writes the owner's snapshotCache). */
  constructor(private readonly rebuild: () => void) {}

  /**
   * uSES subscription entry.
   * @param listener - change callback.
   * @returns the unsubscribe function.
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * Mark the snapshot dirty and notify in a microtask. A pending task
   * publication already covers this change, so it joins that one
   * notification instead of rendering early in the current task.
   */
  markDirty(): void {
    this.dirty = true
    if (this.listeners.size === 0) return
    this.notifyPending = true
    if (this.scheduled === 'microtask' || this.scheduled === 'task') return
    this.schedule('microtask')
  }

  /**
   * Mark the snapshot dirty and publish in a fresh macrotask: used for a
   * payload that arrives in a network task (an opening page), so that task
   * finishes before subscribers render, and every structural change made
   * before the task runs reaches subscribers as one notification.
   */
  markTaskDirty(): void {
    this.dirty = true
    if (this.listeners.size === 0) return
    this.notifyPending = true
    if (this.scheduled === 'task') return
    this.schedule('task')
  }

  /** Mark the snapshot dirty and publish cumulative state at most once per frame. */
  markFrameDirty(): void {
    this.dirty = true
    if (this.listeners.size === 0) return
    this.notifyPending = true
    if (this.scheduled !== 'none') return
    this.schedule(typeof globalThis.requestAnimationFrame === 'function' ? 'frame' : 'microtask')
  }

  /**
   * Synchronous flush: controlled-input writes must notify in the same tick as
   * onChange, or React rolls the DOM back to the stale value and the caret jumps to the end.
   */
  notifyNow(): void {
    this.dirty = true
    if (this.listeners.size === 0) {
      this.notifyPending = false
      this.invalidateSchedule()
      return
    }
    this.notifyPending = true
    this.invalidateSchedule()
    this.flush()
  }

  /**
   * Pre-getSnapshot check: rebuild synchronously when dirty (read path
   * before first subscribe / while unobserved). Notification stays pending.
   */
  ensureFresh(): void {
    if (!this.dirty) return
    this.dirty = false
    this.rebuild()
  }

  private schedule(kind: Exclude<Scheduled, 'none'>): void {
    const generation = ++this.scheduleGeneration
    this.scheduled = kind
    const publish = () => {
      if (generation !== this.scheduleGeneration) return
      this.scheduled = 'none'
      this.flush()
    }
    if (kind === 'frame') {
      globalThis.requestAnimationFrame(publish)
    } else if (kind === 'task') {
      scheduleTask(publish)
    } else {
      queueMicrotask(publish)
    }
  }

  private invalidateSchedule(): void {
    this.scheduleGeneration++
    this.scheduled = 'none'
  }

  private flush(): void {
    if (!this.notifyPending) return
    if (this.listeners.size === 0) {
      this.notifyPending = false
      return // lazy: dirty (if still set) rebuilds on next getSnapshot
    }
    this.notifyPending = false
    if (this.dirty) {
      this.dirty = false
      this.rebuild()
    }
    notifySubscribers(this.listeners, '[session-controller]')
  }
}
