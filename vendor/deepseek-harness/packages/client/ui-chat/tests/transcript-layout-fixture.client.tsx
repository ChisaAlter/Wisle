/**
 * The real resident Chat inside a simulated browser: rows get boxes, the scrollport clamps and optionally anchors
 * content natively, and scroll events, animation frames, and size observations arrive in browser order. Commits that
 * React defers past a frame are invisible to that frame's paint, as they are on screen.
 */
import { act, render } from '@testing-library/react'
import { vi } from 'vitest'
import type { ReactNode } from 'react'
import type { NodeKey, RenderEntry } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { ResidentChatView } from '../src/client/chat/ResidentChatView.tsx'
import { createChatStore } from '../src/client/stores.ts'
import { presentationPolicyFor } from '../src/client/presentation-policy.ts'
import type { ChatConversationViewNode } from '../src/client/contract/chat-nodes.ts'
import { EMPTY_CHAT_SNAPSHOT, type ChatNodeStore, type ChatSnapshot } from '../src/client/contract/snapshot.ts'
import type {
  ChatScrollPosition, ResidentChatSessionBinding, ResidentChatViewSlotProps,
} from '../src/client/contract/slots.ts'

/** One visible Chat Node in a closed Turn. */
export function makeNode(seq: number, kind: 'user' | 'assistant-step', text: string, turn: number): ChatConversationViewNode {
  return {
    key: `node:${kind}:${seq}`,
    id: String(seq),
    kind,
    target: 'chat',
    anchorSeq: seq,
    visibility: 'visible',
    location: {
      kind: 'turn',
      turn: {
        turn,
        status: 'closed',
        start: undefined,
        end: undefined,
        steps: [],
        data: {
          get: () => undefined,
          source: () => ({ getSnapshot: () => undefined, subscribe: () => () => {} }),
        },
      },
    },
    data: kind === 'user'
      ? { source: { kind: 'user' }, content: [{ type: 'text', text }] }
      : { status: 'settled', turn, step: 1, blocks: [{ kind: 'text', text }], time: seq * 1000 },
  }
}

/** Fixed Node lookup without projections. */
export function makeFakeNodeStore(nodes: readonly ChatConversationViewNode[]): ChatNodeStore {
  const map = new Map(nodes.map(n => [n.key, n]))
  return {
    get: key => map.get(key),
    source: () => ({ getSnapshot: () => undefined, subscribe: () => () => {} }),
    bottomSource: () => ({ getSnapshot: () => false, subscribe: () => () => {} }),
    turnDataSource: () => ({ getSnapshot: () => [], subscribe: () => () => {} }),
    processSource: () => ({ getSnapshot: () => undefined, subscribe: () => () => {} }),
    values: () => [...map.values()],
  }
}

function writableStore<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    set: (next: T) => { value = next; for (const listener of [...listeners]) listener() },
  }
}

/** A Session whose rows a test can extend. */
export interface FixtureSession {
  readonly id: string
  readonly binding: ResidentChatSessionBinding
  readonly keys: () => readonly string[]
  /** Replace the loaded rows in one commit. */
  readonly setNodes: (nodes: readonly ChatConversationViewNode[]) => void
  readonly nodes: () => readonly ChatConversationViewNode[]
}

/** @returns an open Session with in-memory scroll memory. */
export function makeSession(id: string, initial: readonly ChatConversationViewNode[]): FixtureSession {
  const snapshot = (nodes: readonly ChatConversationViewNode[]): ChatSnapshot => {
    const items = nodes.filter(node => node.kind === 'user').map(node => ({
      turn: node.location.kind === 'turn' ? node.location.turn.turn : 0, anchorKey: node.key, prompt: node.key, response: '',
    }))
    return {
      ...EMPTY_CHAT_SNAPSHOT, order: nodes.map(node => node.key), nodes: makeFakeNodeStore(nodes), navigation: { items: () => items },
    }
  }
  let current = initial
  const sessionId = SessionId(id)
  const chat = writableStore(snapshot(initial))
  const local = createChatStore().create(id)
  let saved: ChatScrollPosition | null = null
  return {
    id,
    keys: () => current.map(node => node.key),
    nodes: () => current,
    setNodes: (nodes) => { current = nodes; chat.set(snapshot(nodes)) },
    binding: {
      sessionId,
      session: writableStore<SessionSnapshot>({
        sessionId, removed: false, subagent: null, promptError: null, lastAgentError: null, promptAttempted: true,
        awaitingFirstTurn: false, openState: 'open', openError: null, hasMore: false, loadingOlder: false,
        historyLoadStatus: 'idle', historyWasPartial: false, running: false, blank: false, pendingSubmissions: [],
      }),
      chat,
      conversation: writableStore({
        views: { get: () => undefined, grouped: () => undefined }, activeTargets: new Set(['chat']),
      }),
      projection: () => undefined,
      store: local.store,
      actions: local.actions,
      openFile: async () => {},
      openExternalLink: () => {},
      resolveFilePath: path => path,
      dispatchInteraction: () => null,
      retryHistory: async () => {},
      loadOlder: () => {},
      consumeOlder: () => false,
      loadThrough: async () => {},
      loadImage: Object.assign(async () => '', { peek: () => undefined }),
      chatScroll: { save: (position) => { saved = position }, read: () => saved },
      forkAt: () => {},
    },
  }
}

interface FlowOwner {
  readonly entries?: readonly RenderEntry[]
  readonly virtualWindow?: { readonly start: number; readonly end: number; readonly topSpacer: number; readonly bottomSpacer: number }
}

/** Paragraphs per row; a reader holds one of them, not the row. */
export const PARTS = 3

function renderFlow(name: string, owner: FlowOwner): ReactNode {
  if (name !== 'conversation.chat.flow' || owner.entries === undefined) return null
  const { start, end, topSpacer, bottomSpacer } = owner.virtualWindow
    ?? { start: 0, end: owner.entries.length, topSpacer: 0, bottomSpacer: 0 }
  return (
    <div data-slot="conversation.chat.flow">
      {topSpacer > 0 && <div data-chat-virtual-spacer="top" style={{ height: topSpacer }} />}
      {owner.entries.slice(start, end).map(entry => (
        <div key={entry.key} data-chat-flow-key={entry.key} data-chat-anchor-key={entry.key} data-chat-node-key={entry.key} data-chat-paging-anchor="">
          {Array.from({ length: PARTS }, (_, part) => <p key={part} data-part={`${entry.key}#${part}`}>{entry.key as NodeKey}</p>)}
        </div>
      ))}
      {bottomSpacer > 0 && <div data-chat-virtual-spacer="bottom" style={{ height: bottomSpacer }} />}
    </div>
  )
}

/** Props of the resident Chat for a set of Sessions. */
export function residentProps(sessions: readonly FixtureSession[], renderSlot = renderFlow): ResidentChatViewSlotProps {
  const bindings = new Map(sessions.map(session => [session.id, session.binding]))
  const policy = presentationPolicyFor('standard', 'completion', 'all')
  return {
    sessionId: SessionId(sessions[0]!.id),
    active: true,
    inspectCall: undefined,
    inspectRequest: undefined,
    viewRequest: null,
    openView: () => {},
    completeViewRequest: () => {},
    resolveChatSession: id => (id === undefined ? undefined : bindings.get(id)),
    subscribeChatSessions: () => () => {},
    usePresentation: ((sel: (p: typeof policy) => unknown) => sel(policy)) as never,
    useInteractionIds: ((sel: (ids: readonly string[]) => unknown) => sel([])) as never,
    useSessions: ((sel: (s: { byId: Record<string, undefined>; projectionsBySession: Record<string, undefined> }) => unknown) =>
      sel({ byId: {}, projectionsBySession: {} })) as never,
    useContextMenu: (() => ({ getTriggerProps: () => ({}) })) as never,
    fileDrag: {} as never,
    t: ((key: string) => key) as never,
    SessionProvider: (({ children }: { children?: ReactNode }) => <>{children}</>) as never,
    useFactorySlot: (() => () => null) as never,
    renderFactorySlot: (() => null) as never,
    renderSlot: renderSlot as never,
  } as ResidentChatViewSlotProps
}

interface Box { readonly top: number; readonly height: number }

/** A paragraph on screen and its distance from the scrollport's top edge. */
export interface Held { readonly part: string; readonly top: number }

/** Margin between rows. */
const GAP = 4

const NO_BOX: Box = { top: 0, height: 0 }

/** Rendered Chat with simulated layout. Every action happens between frames unless it is a frame. */
export class TranscriptScreen {
  readonly host = document.createElement('div')
  viewportHeight = 800
  width = 720
  /** Padding below the rows, where the composer covers the scrollport. */
  reserve = 100
  /** Whether the reader follows the tail, as they would describe it. */
  atTail = true
  /** Position and floor at which following resumed without a landing. */
  private adopted = ''
  /** Paragraphs on screen at the last paint, from the top edge down, with their distance from it. */
  private painted: readonly Held[] = []
  /** What was on screen after each step since then, with the scrolling left out; a scroll starts from the latest. */
  private readonly passed: Held[] = []
  /** How far the reader scrolled since then. */
  private scrolled = 0
  /** How far a falling floor pushed the scroller since then. */
  private pushed = 0
  /** Whether the open Session has not been painted yet, so the reader still acts on the one before it. */
  private unseen = false
  /** Distance of the paragraph being read from the top of its row when its Session was left. */
  private parkedInto = 0
  private readonly views = new Map<string, { atTail: boolean; painted: readonly Held[]; into: number }>()
  private readonly heights = new Map<string, number>()
  private offset = 0
  private scrollPending = false
  private boxes = new Map<Element, Box>()
  private flushing = false
  private readonly observers = new Set<SimulatedObserver>()
  private frames = new Map<number, FrameRequestCallback>()
  private frameId = 0
  private readonly screen: ReturnType<typeof render>
  private readonly props: ResidentChatViewSlotProps
  current: FixtureSession

  /**
   * @param sessions - Sessions to switch between; the first is open.
   * @param native - whether the browser anchors scrolling itself, as Chromium does and WebKit does not.
   */
  constructor(sessions: readonly FixtureSession[], private readonly native: boolean) {
    this.current = sessions[0]!
    this.host.setAttribute('data-conversation-scroll', '')
    document.body.append(this.host)
    this.install()
    this.props = residentProps(sessions)
    this.screen = render(<ResidentChatView {...this.props} />, { container: this.host })
    this.frame()
  }

  dump(): string { this.flush(); return JSON.stringify({ top: this.scrollTop, floor: this.contentHeight() - this.viewportHeight, tail: this.atTail, marked: this.slot?.querySelector('[data-chat-following-tail]') !== null, rows: this.slot?.querySelectorAll('[data-chat-flow-key]').length, painted: this.painted[0], scrolled: this.scrolled, pushed: this.pushed }) }

  dispose(): void {
    this.screen.unmount()
    this.host.remove()
  }

  /** Real height of one paragraph; rows vary and none match their estimate. */
  heightOf(part: string): number {
    const known = this.heights.get(part)
    if (known !== undefined) return Math.round(known * 720 / this.width)
    let hash = 7
    for (const char of part) hash = (hash * 31 + char.charCodeAt(0)) % 9973
    const height = 12 + hash % 60 + (hash % 11 === 0 ? 500 : 0)
    this.heights.set(part, height)
    return Math.round(height * 720 / this.width)
  }

  /** Distance of a paragraph from the top of its row. */
  private intoRow(held: Held | undefined): number {
    if (held === undefined) return 0
    const [key, part] = held.part.split('#') as [string, string]
    let into = 0
    for (let before = 0; before < Number(part); before++) into += this.heightOf(`${key}#${before}`)
    return into
  }

  /** Late layout, such as a loaded image or streamed text, inside one paragraph. */
  grow(part: string, by: number): void {
    this.heightOf(part)
    this.heights.set(part, Math.max(1, this.heights.get(part)! + by))
  }

  private install(): void {
    const { host } = this
    const box = (element: Element): Box => { this.flush(); return this.boxes.get(element) ?? NO_BOX }
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === host) return new DOMRect(0, 0, screen.width, screen.viewportHeight)
      const { top, height } = box(this)
      return new DOMRect(0, top - screen.scrollTop, height === 0 ? 0 : screen.width, height)
    })
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this === host ? screen.viewportHeight : box(this).height
    })
    // The closures above need the screen while `this` is the element.
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const screen = this
    Object.defineProperties(host, {
      clientHeight: { configurable: true, get: () => this.viewportHeight },
      clientWidth: { configurable: true, get: () => this.width },
      scrollHeight: { configurable: true, get: () => { this.flush(); return this.contentHeight() } },
      scrollTop: {
        configurable: true,
        get: () => { this.flush(); return this.scrollTop },
        set: (top: number) => { this.flush(); this.scrollTop = this.clamp(top) },
      },
    })
    vi.stubGlobal('CSS', { supports: () => this.native })
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      this.frames.set(++this.frameId, callback)
      return this.frameId
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { this.frames.delete(id) })
    vi.stubGlobal('ResizeObserver', class extends SimulatedObserver {
      constructor(callback: ResizeObserverCallback) { super(callback); screen.observers.add(this) }
      override disconnect(): void { super.disconnect(); screen.observers.delete(this) }
    })
  }

  private get scrollTop(): number { return this.offset }
  private set scrollTop(top: number) {
    if (top !== this.offset) this.scrollPending = true
    this.offset = top
  }

  private get slot(): HTMLElement | null { return this.host.querySelector('[data-chat-resident-active]') }

  /** Boxes in content coordinates; a parked Session has none. */
  private layOut(): Map<Element, Box> {
    const boxes = new Map<Element, Box>()
    const column = this.slot?.querySelector('[data-chat-flow]')
    if (column == null) return boxes
    let y = 0
    for (const row of column.querySelector('[data-slot="conversation.chat.flow"]')?.children ?? []) {
      const spacer = row.getAttribute('data-chat-virtual-spacer')
      if (spacer !== null) {
        const height = Number.parseFloat((row as HTMLElement).style.height)
        boxes.set(row, { top: y, height })
        y += height
        continue
      }
      // The top spacer already contains the margin of the row below it.
      if (row.previousElementSibling !== null && row.previousElementSibling.getAttribute('data-chat-virtual-spacer') !== 'top') y += GAP
      const top = y
      for (const part of row.children) {
        const height = this.heightOf((part as HTMLElement).dataset.part!)
        boxes.set(part, { top: y, height })
        y += height
      }
      boxes.set(row, { top, height: y - top })
    }
    const list = column.parentElement!
    const room = list.querySelector<HTMLElement>('[data-chat-turn-spacer]')
    const roomHeight = Number.parseFloat(room?.style.height ?? '') || 0
    boxes.set(column, { top: 0, height: y })
    if (room !== null) boxes.set(room, { top: y, height: roomHeight })
    boxes.set(list, { top: 0, height: y + roomHeight + this.reserve })
    return boxes
  }

  private contentHeight(): number {
    const list = this.slot?.querySelector('[data-chat-flow]')?.parentElement
    return Math.max(this.viewportHeight, list == null ? 0 : this.boxes.get(list)?.height ?? 0)
  }

  private clamp(top: number): number {
    return Math.max(0, Math.min(top, this.contentHeight() - this.viewportHeight))
  }

  /** Paragraphs visible at a scroll position, from the top edge down. */
  private visible(boxes: ReadonlyMap<Element, Box>): HTMLElement[] {
    const parts: HTMLElement[] = []
    for (const [element, { top, height }] of boxes) {
      if (!(element instanceof HTMLElement) || element.dataset.part === undefined || height === 0) continue
      if (top + height > this.scrollTop && top < this.scrollTop + this.viewportHeight) parts.push(element)
    }
    return parts
  }

  private held(): Held[] {
    return this.visible(this.boxes).map(part => ({ part: part.dataset.part!, top: this.boxes.get(part)!.top - this.scrollTop }))
  }

  private pass(): void {
    for (const { part, top } of this.held()) this.passed.push({ part, top: top + this.scrolled })
  }

  /** Lay out as any geometry read does, moving the scroller along when the browser anchors it. */
  private flush(): void {
    if (this.flushing) return
    this.flushing = true
    try {
      const before = this.boxes
      const after = this.layOut()
      const anchored = this.native && this.scrollTop > 0 && this.host.style.overflowAnchor !== 'none'
        && this.host.querySelector('[data-conversation-scroll-anchor="none"]') === null
      const anchor = anchored ? this.visible(before).find(part => part.isConnected && after.has(part)) : undefined
      this.boxes = after
      const top = anchor === undefined ? this.scrollTop
        : this.scrollTop + after.get(anchor)!.top - before.get(anchor)!.top
      this.scrollTop = this.clamp(top)
      this.pushed += this.scrollTop - top
    } finally {
      this.flushing = false
    }
  }

  /** The reader scrolls; the scroll event waits for the next frame. */
  scroll(distance: number): void {
    this.host.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: distance }))
    this.flush()
    // A falling floor is told apart from the reader by where the scroller rests; content growing back before that
    // position is delivered would hide it until reading policy samples, half a second later.
    if (this.pushed !== 0 && !this.unseen) this.frame()
    const from = this.scrollTop
    if (this.unseen) {
      this.scrollTop = this.clamp(from + distance)
      return
    }
    const floor = this.contentHeight() - this.viewportHeight
    this.pass()
    this.scrollTop = this.clamp(from + distance)
    // Resting near the floor counts as the floor, and only a delivered position tells the two apart.
    if (floor - this.scrollTop < 40) this.scrollTop = floor
    if (this.scrollTop === from) return
    this.atTail = this.scrollTop === floor
    this.scrolled += this.scrollTop - from
    if (this.visible(this.boxes).length === 0) {
      // Nothing is mounted here yet. The rows that will be were estimated until now, so what was seen before the
      // jump no longer has a place to be compared with.
      this.painted = []
      this.passed.length = 0
    }
    this.pass()
    // Following resumes once the arrival is delivered; growth before that leaves the reader short of the floor.
    if (this.atTail) this.frame()
  }

  /** Change the transcript between frames. */
  commit(change: () => void): void {
    act(change)
    this.pass()
  }

  /** Open another Session, or leave Chat. */
  open(session: FixtureSession): void {
    if (session === this.current) return
    this.settle()
    this.views.set(this.current.id, { atTail: this.atTail, painted: this.painted, into: this.intoRow(this.painted[0]) })
    const { atTail, painted, into } = this.views.get(session.id) ?? { atTail: true, painted: [], into: 0 }
    this.atTail = atTail
    this.painted = painted
    this.parkedInto = into
    this.current = session
    this.unseen = true
    act(() => { this.screen.rerender(<ResidentChatView {...this.props} sessionId={SessionId(session.id)} />) })
  }

  /** Let reading policy sample a reader who stopped. */
  settle(): void {
    this.frame()
    act(() => { vi.advanceTimersByTime(600) })
    this.frame()
    // Shorter content can bring the floor to a reader who stopped above it; sampling then resumes following, and
    // the next layout change lands on it.
    const floor = this.contentHeight() - this.viewportHeight
    if (!this.atTail && floor - this.scrollTop <= 25 && this.slot?.querySelector('[data-chat-following-tail]') !== null) {
      this.atTail = true
      this.adopted = `${this.scrollTop}/${floor}`
    }
  }

  /** One browser frame, ending with a check of what it paints. */
  frame(): void {
    act(() => {
      this.flush()
      if (this.scrollPending) {
        this.scrollPending = false
        this.host.dispatchEvent(new Event('scroll'))
      }
      const requested = [...this.frames.keys()]
      for (const id of requested) {
        const callback = this.frames.get(id)
        this.frames.delete(id)
        callback?.(0)
      }
      this.deliverSizes()
      this.checkPaint()
    })
  }

  private deliverSizes(): void {
    let depth = 0
    for (;;) {
      this.flush()
      const batches: Array<[SimulatedObserver, ResizeObserverEntry[]]> = []
      let shallowest = Infinity
      for (const observer of this.observers) {
        const entries = observer.gather(depth, target => this.sizeOf(target))
        for (const { target } of entries) shallowest = Math.min(shallowest, depthOf(target))
        if (entries.length > 0) batches.push([observer, entries])
      }
      if (batches.length === 0) return
      for (const [observer, entries] of batches) observer.callback(entries, observer)
      depth = shallowest
    }
  }

  private sizeOf(target: Element): { width: number; height: number } | null {
    if (target === this.host) return { width: this.width, height: this.viewportHeight }
    // Skipped contents keep the size last reported.
    if (target.closest('[data-chat-resident-slot]:not([data-chat-resident-active])') !== null) return null
    const height = this.boxes.get(target)?.height ?? 0
    return { width: height === 0 ? 0 : this.width, height }
  }

  /** The paragraph being read moves by the reader's own scrolling and nothing else. */
  private checkReading(): void {
    const tops = new Map<string, number>()
    for (const [element, { top }] of this.boxes) {
      if (element instanceof HTMLElement && element.dataset.part !== undefined) tops.set(element.dataset.part, top - this.scrollTop)
    }
    const still = ({ part, top }: Held): boolean => {
      const moved = (tops.get(part) ?? Infinity) - top + this.scrolled
      return Math.abs(moved) <= 1 || Math.abs(moved + this.pushed) <= 1
    }
    const first = this.painted[0]!
    if (this.scrolled === 0) {
      if (!still(first)) throw new Error(`the paragraph being read, ${first.part}, moved from ${first.top} to ${tops.get(first.part)}`)
      return
    }
    // Content can grow in the frame that scrolls it in or out, so any paragraph the reader saw may be the one that
    // keeps still. Scrolling further than a screen leaves none to compare.
    const seen = [...this.painted, ...this.passed]
    const comparable = this.painted.some(({ part, top }) => {
      const expected = top - this.scrolled
      return tops.has(part) && expected < this.viewportHeight && expected + this.heightOf(part) > 0
    })
    // The one that kept still may itself have just left the screen, so all of them count.
    if (comparable && !seen.some(still)) {
      throw new Error(`scrolling by ${this.scrolled} moved ${first.part} from ${first.top} to ${tops.get(first.part)}`)
    }
  }

  private checkPaint(): void {
    this.flush()
    // A saved position names a row, not the paragraph inside it, which can move within the row while it is away.
    if (this.unseen && this.intoRow(this.painted[0]) !== this.parkedInto) this.painted = []
    const { boxes, scrollTop } = this
    const floor = this.contentHeight() - this.viewportHeight
    for (const [element, { top, height }] of boxes) {
      if (!element.hasAttribute('data-chat-virtual-spacer')) continue
      // The top spacer ends with the margin of the row below it, which is empty in any transcript.
      const margin = element.getAttribute('data-chat-virtual-spacer') === 'top' ? GAP : 0
      const blank = Math.min(top + height - margin, scrollTop + this.viewportHeight) - Math.max(top, scrollTop)
      if (blank > 1) throw new Error(`painted ${blank}px of empty transcript at ${scrollTop} of ${floor}`)
    }
    if (this.atTail) {
      if (floor - scrollTop > 1 && this.adopted !== `${scrollTop}/${floor}`) throw new Error(`painted ${floor - scrollTop}px above the tail while following`)
    } else if (scrollTop > 0 && scrollTop < floor && this.painted.length > 0) this.checkReading()
    this.painted = this.held()
    this.passed.length = 0
    this.scrolled = 0
    this.pushed = 0
    this.unseen = false
  }
}

function depthOf(element: Element): number {
  let depth = 0
  for (let parent = element.parentNode; parent !== null; parent = parent.parentNode) depth++
  return depth
}

class SimulatedObserver implements ResizeObserver {
  private readonly targets = new Map<Element, { width: number; height: number }>()
  constructor(readonly callback: ResizeObserverCallback) {}
  observe(target: Element): void { this.targets.set(target, { width: 0, height: 0 }) }
  unobserve(target: Element): void { this.targets.delete(target) }
  disconnect(): void { this.targets.clear() }

  /** Report targets deeper than a depth whose size changed since the last report. */
  gather(depth: number, sizeOf: (target: Element) => { width: number; height: number } | null): ResizeObserverEntry[] {
    const entries: ResizeObserverEntry[] = []
    for (const [target, last] of this.targets) {
      const size = target.isConnected ? sizeOf(target) : { width: 0, height: 0 }
      if (size === null || (size.width === last.width && size.height === last.height) || depthOf(target) <= depth) continue
      this.targets.set(target, size)
      entries.push({
        target, contentRect: new DOMRect(0, 0, size.width, size.height),
        borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: [],
      })
    }
    return entries
  }
}
