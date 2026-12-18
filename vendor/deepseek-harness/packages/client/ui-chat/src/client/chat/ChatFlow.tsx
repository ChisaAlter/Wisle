/** Ordered Chat rows, local echoes, and running status share the flow slot's parent. */
import { memo, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactElement } from 'react'
import type { PendingSubmission } from '@deepseek-ai/dsh-api-session-controller/client'
import { shallowEqual } from '@deepseek-ai/dsh-client-store'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { ChatFlowSlotProps, ReleasedPage } from '../contract/slots.ts'
import { ChatNodeSeat } from './ChatNodeSeat.tsx'
import { ChatGroupSeat } from './ChatGroupSeat.tsx'
import { PendingSteeringBubble, PendingSubmissionBubble } from './MessageItem.tsx'
import { chatRenderKey } from './render-entry.ts'
import { bindHistoryPage, COLD_ATTRIBUTE, collectSearchableText } from './chat-cold-rows.ts'
import { RunningStatus } from './RunningStatus.tsx'

/** A local submission echo, or a Host-pending steering item without a local submission. */
type PendingInput = ChatFlowSlotProps['pendingInputs'][number]

/** Whether the echo is a local submission rather than a Host-pending steering item. */
function isLocalSubmission(item: PendingInput): item is PendingSubmission {
  return 'requestId' in item
}

/** Whether the echo is a local submission that opens a new Turn. */
function isTranscriptEcho(item: PendingInput): boolean {
  return isLocalSubmission(item) && item.placement === 'transcript'
}

// Page backwards and forwards from the opening tail. Newly appended turns
// start in their final page, so sealing it never reparents a mounted seat.
const HISTORY_TURNS = 4

type SeatProps = Omit<ComponentProps<typeof ChatGroupSeat>, 'groupKey'>
type Entries = ChatFlowSlotProps['entries']

function renderSeats(entries: Entries, { useChatGroup, useGroupHeaderAction, ...seatProps }: SeatProps) {
  return entries.map((entry) => {
    switch (entry.kind) {
      case 'node':
        return <ChatNodeSeat {...seatProps} key={chatRenderKey(entry)} nodeKey={entry.key}
          {...entry.groupPart === undefined ? {} : { groupPart: entry.groupPart }} />
      case 'group':
        return <ChatGroupSeat {...seatProps} key={chatRenderKey(entry)} groupKey={entry.key}
          useChatGroup={useChatGroup} useGroupHeaderAction={useGroupHeaderAction} />
      default:
        return assertNever(entry)
    }
  })
}

// The keyed seats subscribe independently. An append replaces the order array,
// not the historical references: don't rebuild thousands of React elements.
interface HistoryPageProps {
  first: number
  end: number | undefined
  nearViewport?: boolean
  memory: ChatFlowSlotProps['pageMemory']
  entries: Entries
  seats: SeatProps
}

function sameEntries(a: Entries, b: Entries): boolean {
  return a.length === b.length && a.every((entry, i) => entry === b[i] || shallowEqual(entry, b[i]))
}

const HistoryPage = memo(function HistoryPage({ first, end, nearViewport = false, entries, seats, memory }: HistoryPageProps) {
  const ref = useRef<HTMLDivElement>(null)
  const [parked, setParked] = useState<(ReleasedPage & { entries: Entries }) | null>(() => {
    if (end === undefined || nearViewport || memory?.turn === undefined
      || (memory.turn >= first - HISTORY_TURNS && memory.turn < end + HISTORY_TURNS)) return null
    const saved = memory.pages.get(first)
    if (saved === undefined || saved.keys !== JSON.stringify(entries.map(chatRenderKey))) return null
    return { ...saved, entries }
  })
  // A partially loaded first page can grow in place on prepend. Never reuse
  // its old measurement for different rows.
  const valid = parked !== null && end !== undefined && sameEntries(parked.entries, entries)
  useLayoutEffect(() => {
    const page = ref.current!
    if (valid) page.setAttribute(COLD_ATTRIBUTE, '')
    else if (parked !== null) {
      page.removeAttribute(COLD_ATTRIBUTE)
      memory?.pages.delete(first)
      setParked(null)
    }
    if (end === undefined) return
    return bindHistoryPage(page, {
      sleep(height) {
        if (valid) return
        const tails = Array.from(page.querySelectorAll<HTMLElement>('[data-chat-flow-kind="turn-tail"]'), row => row.dataset.chatFlowKey)
        const snapshot = {
          height,
          keys: JSON.stringify(entries.map(chatRenderKey)),
          text: collectSearchableText(page),
          tails: JSON.stringify(tails),
        }
        // Bound cross-view memory even when an individual tool emits a huge log.
        if (memory !== undefined && snapshot.text.length + snapshot.keys.length < 16384 && memory.pages.size < 128) {
          memory.pages.set(first, snapshot)
        }
        setParked({ entries, ...snapshot })
      },
      wake() { memory?.pages.delete(first); setParked(null) },
    })
  }, [entries, end, valid, parked, memory, first])
  return <div ref={ref} data-chat-page={first} data-chat-end={end}
    data-chat-parked={valid ? parked.tails : undefined} style={valid ? { height: parked.height } : undefined}>
    {valid ? <div data-chat-search-text="" aria-hidden="true">{parked.text}</div> : renderSeats(entries, seats)}
  </div>
}, (a, b) => a.first === b.first && a.end === b.end && a.memory === b.memory
  && shallowEqual(a.seats, b.seats) && sameEntries(a.entries, b.entries))

/** Render loaded history in stable style-containment units and the live tail as keyed seats. */
export const ChatFlow = memo(function ChatFlow({
  entries, pendingInputs, lastInputTurn, deferCollapse, pageMemory,
  useSession, useChat, useChatNode, useChatNodeBottom, useChatNodeProcess, useChatGroup, usePresentation, useConnectionState,
  useStore, actions, renderSlot, renderFactorySlot, t, useGroupAction, useGroupHeaderAction,
  cwd, openFile, inspectCall, inspectRequest, forkAt, loadImage,
}: ChatFlowSlotProps) {
  const nodeStore = useChat(snapshot => snapshot.nodes)
  const running = useSession(snapshot => snapshot.running)
  const disconnected = useConnectionState(state => state === 'disconnected' || state === 'connecting')
  // Subscribe to structural changes, not the streaming preview of every token.
  const navigation = useChat(snapshot => snapshot.navigation)
  const latestTurnAnchor = useChat(snapshot => snapshot.navigation.items().at(-1)?.anchorKey)
  const opening = useRef<number | undefined>(undefined)
  const tailTurn = opening.current ?? (navigation.items().at(-HISTORY_TURNS) ?? navigation.items()[0])?.turn
  useLayoutEffect(() => {
    if (entries.length > 0) opening.current ??= tailTurn
  }, [entries, tailTurn])
  const pages = useMemo(() => {
    const history: { first: number; end: number | undefined; offset: number }[] = []
    const appended: typeof history = []
    const turns = navigation.items()
    const pivot = turns.findIndex(turn => turn.turn === tailTurn)
    if (pivot < 0 || (pivot === 0 && turns.length <= HISTORY_TURNS)) return { history, appended }
    // Count backwards from a fixed boundary so prepending an earlier page
    // never re-keys an existing turn. A missing anchor is not a safe split.
    const positions = new Map<string, number>()
    entries.forEach((entry, index) => {
      if (entry.kind === 'node' && !positions.has(entry.key)) positions.set(entry.key, index)
    })
    const cuts: { end: number; offset: number }[] = []
    for (let index = pivot; index > 0; index -= HISTORY_TURNS) {
      const item = turns[index]!
      const offset = positions.get(item.anchorKey)
      if (offset === undefined || offset === 0) continue
      cuts.push({ end: item.turn, offset })
    }
    cuts.reverse()
    let previousEnd = turns[0]?.turn
    for (let i = 0; i < cuts.length; i++) {
      const cut = cuts[i]!
      const sliceStart = i === 0 ? 0 : cuts[i - 1]!.offset
      const firstEntry = entries[sliceStart]
      const entryNode = firstEntry?.kind === 'node' ? nodeStore.get(firstEntry.key) : undefined
      const entryTurn = entryNode?.location.kind === 'turn' || entryNode?.location.kind === 'step'
        ? entryNode.location.turn.turn : undefined
      const first = i === 0
        ? (entryTurn !== undefined && previousEnd !== undefined ? Math.min(entryTurn, previousEnd) : (entryTurn ?? previousEnd ?? cut.end))
        : (previousEnd ?? entryTurn ?? cut.end)
      history.push({ first, end: cut.end, offset: cut.offset })
      previousEnd = cut.end
    }
    for (let index = pivot + HISTORY_TURNS; index < turns.length; index += HISTORY_TURNS) {
      const item = turns[index]!
      const offset = positions.get(item.anchorKey)
      if (offset === undefined) continue
      const previous = appended.at(-1)
      if (previous !== undefined) previous.end = item.turn
      appended.push({ first: item.turn, end: undefined, offset })
    }
    return { history, appended }
  }, [navigation, entries, tailTurn, nodeStore])
  const runningStartTime = useChatNode(latestTurnAnchor ?? '', (node) => {
    const location = node?.location
    return location?.kind === 'turn' || location?.kind === 'step'
      ? location.turn.status === 'open' ? location.turn.start?.time : undefined
      : undefined
  })
  const latestTurnOpen = useChatNode(latestTurnAnchor ?? '', (node) => {
    const location = node?.location
    return (location?.kind === 'turn' || location?.kind === 'step') && location.turn.status === 'open'
  })
  const holding = !running && latestTurnOpen
  const seatProps = {
    nodeStore, useChatNode, useChatNodeBottom, useChatNodeProcess, usePresentation,
    useStore, actions, renderSlot, t, useGroupAction, deferCollapse,
    cwd, openFile, inspectCall, inspectRequest, forkAt, loadImage, useChatGroup, useGroupHeaderAction,
  }
  // Transcript echoes open the running Turn and precede the status; steering
  // and Inbox echoes follow it, so the status stays on the running Turn's tail.
  // The first transcript echo opens the next Turn, whose first claim takes the
  // steering already pending ahead of it before that prompt; those echoes lead
  // the same Turn in claim order.
  const firstTranscript = pendingInputs.findIndex(isTranscriptEcho)
  const leadingRows: ReactElement[] = []
  const openingRows: ReactElement[] = []
  const pendingRows: ReactElement[] = []
  for (const [index, item] of pendingInputs.entries()) {
    const row = isLocalSubmission(item)
      ? <PendingSubmissionBubble key={item.requestId} submission={item}
        loadImage={loadImage} renderFactorySlot={renderFactorySlot} t={t} />
      : <PendingSteeringBubble key={item.id} content={item.content}
        loadImage={loadImage} renderFactorySlot={renderFactorySlot} t={t} />
    if (index <= firstTranscript) leadingRows.push(row)
    else if (isTranscriptEcho(item)) openingRows.push(row)
    else pendingRows.push(row)
  }
  const tail = entries.at(-1)
  const node = tail?.kind === 'node' ? nodeStore.get(tail.key) : undefined
  // An empty opening control follows the echoes that lead its Turn.
  // All rows share this keyed list so inserting the control keeps the echoes mounted.
  const control = leadingRows.length > 0 && node?.kind === 'turn-process' && node.location.kind === 'turn'
    && node.location.turn.status === 'open' && node.location.turn.turn !== lastInputTurn
  const limit = entries.length - (control ? 1 : 0)
  let start = 0
  const rows: ReactElement[] = []
  for (const [i, { first, end, offset }] of pages.history.entries()) {
    rows.push(<HistoryPage key={`history:${end}`} first={first} end={end}
      nearViewport={i === pages.history.length - 1 && pageMemory?.turn === Infinity}
      memory={pageMemory} entries={entries.slice(start, offset)} seats={seatProps} />)
    start = offset
  }
  rows.push(...renderSeats(entries.slice(start, pages.appended[0]?.offset ?? limit), seatProps))
  for (const [i, { first, end, offset }] of pages.appended.entries()) {
    if (offset >= limit) break
    rows.push(<HistoryPage key={`append:${first}`} first={first} end={end} memory={pageMemory}
      entries={entries.slice(offset, pages.appended[i + 1]?.offset ?? limit)} seats={seatProps} />)
  }
  if (control) rows.push(...leadingRows.splice(0), ...renderSeats(entries.slice(-1), seatProps))
  // Rows enter before the keyed status and echoes after it, so React never moves its DOM node. The
  // running bit and the Turn's end arrive separately: after the bit clears, an open latest Turn keeps
  // the status slot (hidden) until its actions row takes the slot in the same commit.
  return [
    ...rows, ...leadingRows, ...openingRows,
    ...running || holding ? [<RunningStatus key="running" startTime={runningStartTime} paused={disconnected}
      holding={holding} t={t} />] : [],
    ...pendingRows,
  ]
})
