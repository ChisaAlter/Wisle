/** Selection and retention policy for independently owned Sidebar Session views. */
import type { ISessions, SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SidebarSessionView } from './session-view.ts'

/** The reference is exclusively a framework SessionProvider target, not a business-component service. */
export interface SidebarSessionViewSnapshot {
  readonly sessionId: SessionId
  /** Stable React slot key handed over across non-retained foreground switches. */
  readonly slotKey: number
  readonly reference: SessionReference
  readonly selected: boolean
  /** Stable for this View's lifetime, independently of Session injection bindings. */
  readonly retainTab: SidebarSessionView['retainTab']
}

/** Selects and retires views; the Sidebar plugin's injected dependencies own global teardown. */
export class SidebarSessionViews {
  /** Selected and retained View targets observed by the root renderer. */
  readonly source = createSnapshotStore<readonly SidebarSessionViewSnapshot[]>([])
  private readonly views = new Map<SessionId, SidebarSessionView>()
  private readonly viewsByReference = new Map<SessionReference, SidebarSessionView>()
  private readonly slotKeys = new Map<SidebarSessionView, number>()
  private nextSlotKey = 0
  private selected: SessionId | undefined
  private closed = false

  constructor(private readonly sessions: ISessions) {}

  /**
   * Change the foreground Session while preserving retained background Views.
   * @param sessionId - main selection, or absence.
   */
  select(sessionId: SessionId | undefined): void {
    if (this.closed || this.selected === sessionId) return
    this.selected = sessionId
    let reusableSlotKey: number | undefined
    const toRetire: SidebarSessionView[] = []
    for (const view of this.views.values()) {
      if (view.sessionId === this.selected || view.hasRetainedTabs) continue
      this.views.delete(view.sessionId)
      if (reusableSlotKey === undefined) reusableSlotKey = this.slotKeys.get(view)
      this.slotKeys.delete(view)
      toRetire.push(view)
    }
    if (sessionId !== undefined && !this.views.has(sessionId)) {
      const view = new SidebarSessionView(sessionId, this.sessions, (disposed) => {
        this.viewsByReference.delete(disposed.reference)
      }, (released) => { this.prune(released) })
      this.views.set(sessionId, view)
      this.viewsByReference.set(view.reference, view)
      this.slotKeys.set(view, reusableSlotKey ?? this.nextSlotKey++)
    }
    // Render targets must be withdrawn before an unmounted view can release its reference.
    this.publish()
    for (const view of toRetire) view.retire()
  }

  /**
   * Bind a committed root; release retired references after that root unmounts.
   * @param reference - framework target published by this owner.
   * @returns releases this committed mount.
   */
  mount(reference: SessionReference): () => void {
    const view = this.viewsByReference.get(reference)
    if (view === undefined) {
      if (this.closed) return () => {}
      throw new Error('Sidebar Session view reference is no longer owned')
    }
    return view.mount()
  }

  /** Plugin shutdown releases every view, including any awaiting a React unmount. */
  dispose(): void {
    this.closed = true
    this.views.clear()
    this.slotKeys.clear()
    this.source.set([])
    for (const view of this.viewsByReference.values()) view.dispose()
  }

  private prune(view: SidebarSessionView): void {
    if (view.sessionId === this.selected || view.hasRetainedTabs || this.views.get(view.sessionId) !== view) return
    this.views.delete(view.sessionId)
    this.slotKeys.delete(view)
    // Render targets must be withdrawn before an unmounted view can release its reference.
    this.publish()
    view.retire()
  }

  private publish(): void {
    this.source.set([...this.views.values()].sort((a, b) => a.sessionId.localeCompare(b.sessionId)).map(view => ({
      sessionId: view.sessionId,
      slotKey: this.slotKeys.get(view) ?? 0,
      reference: view.reference,
      selected: view.sessionId === this.selected,
      retainTab: view.retainTab,
    })))
  }
}
