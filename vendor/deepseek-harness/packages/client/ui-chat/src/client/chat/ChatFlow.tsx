/** Ordered Chat rows, virtual spacers, local echoes, and running status share the flow slot's parent. */
import { createContext, memo, startTransition, useContext, useEffect, useLayoutEffect, useState, type ComponentProps, type ReactElement } from 'react'
import type { PendingSubmission } from '@deepseek-ai/dsh-api-session-controller/client'
import type { RenderEntry } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { AssistantChatData } from '../contract/chat-nodes.ts'
import type { ChatFlowSlotProps } from '../contract/slots.ts'
import type { ChatNodeStore } from '../contract/snapshot.ts'
import { ChatNodeSeat } from './ChatNodeSeat.tsx'
import { ChatGroupSeat } from './ChatGroupSeat.tsx'
import { PendingSteeringBubble, PendingSubmissionBubble } from './MessageItem.tsx'
import { chatRenderKey } from './render-entry.ts'
import { RunningStatus } from './RunningStatus.tsx'
import { DisclosureMemory } from './use-disclosure.ts'
import css from './ChatView.module.css'

/**
 * Hydrate the tail first and defer earlier rows to subsequent animation frames.
 * Only a view following the tail may enable it: a saved reading position needs its whole window at once.
 */
export const ChatProgressiveMountContext = createContext(false)

/** Initial and per-frame chunk size for cold mounts under ResidentChatView. */
const COLD_SLICE_INITIAL = 1
const COLD_SLICE_STEP = 2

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

function isVisiblyEmptyEntry(entry: RenderEntry, nodeStore: ChatNodeStore): boolean {
  if (entry.kind !== 'node') return false
  const node = nodeStore.get(entry.key)
  if (node === undefined) return true
  if (node.kind === 'turn-process') {
    return (node.location.kind !== 'turn' && node.location.kind !== 'step') || node.location.turn.status !== 'closed'
  }
  if (node.kind === 'assistant-step') {
    const data = node.data as AssistantChatData
    return data.status === 'settled' && !data.blocks.some(block => block.kind !== 'tool-call')
  }
  return false
}

function isUserLikeEntry(entry: RenderEntry, nodeStore: ChatNodeStore): boolean {
  if (entry.kind !== 'node') return false
  const kind = nodeStore.get(entry.key)?.kind
  return kind === 'user' || kind === 'steering'
}

type SeatProps = Omit<ComponentProps<typeof ChatGroupSeat>, 'groupKey'>
type Entries = ChatFlowSlotProps['entries']

function renderSeats(
  entries: Entries,
  baseIndex: number,
  lastUserLikeIndex: number,
  hasPendingUserLike: boolean,
  { useChatGroup, useGroupHeaderAction, ...seatProps }: SeatProps,
) {
  return entries.map((entry, offset) => {
    switch (entry.kind) {
      case 'node': {
        const entryIndex = baseIndex + offset
        const hasLaterUser = isUserLikeEntry(entry, seatProps.nodeStore)
          && (hasPendingUserLike || entryIndex < lastUserLikeIndex)
        return <ChatNodeSeat {...seatProps} key={chatRenderKey(entry)} nodeKey={entry.key}
          hasLaterUser={hasLaterUser}
          {...entry.groupPart === undefined ? {} : { groupPart: entry.groupPart }} />
      }
      case 'group':
        return <ChatGroupSeat {...seatProps} key={chatRenderKey(entry)} groupKey={entry.key}
          useChatGroup={useChatGroup} useGroupHeaderAction={useGroupHeaderAction} />
      default:
        return assertNever(entry)
    }
  })
}

/** Render the Fenwick-bounded visible slice of Chat rows plus TopSpacer/BottomSpacer and live tail chrome. */
export const ChatFlow = memo(function ChatFlow({
  entries, virtualWindow, pendingInputs, lastInputTurn, deferCollapse,
  useSession, useChat, useChatNode, useChatNodeBottom, useChatNodeProcess, useChatGroup, usePresentation, useConnectionState,
  useStore, actions, renderSlot, renderFactorySlot, t, useGroupAction, useGroupHeaderAction,
  cwd, openFile, inspectCall, inspectRequest, forkAt, loadImage,
}: ChatFlowSlotProps) {
  const nodeStore = useChat(snapshot => snapshot.nodes)
  const [disclosures] = useState(() => new DisclosureMemory())
  // Layout cleanup precedes the rows' passive cleanup, which then ends their work directly.
  useLayoutEffect(() => disclosures.attach(), [disclosures])
  const running = useSession(snapshot => snapshot.running)
  const disconnected = useConnectionState(state => state === 'disconnected' || state === 'connecting')
  const latestTurnAnchor = useChat(snapshot => snapshot.navigation.items().at(-1)?.anchorKey)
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
    useStore, actions, renderSlot, t, useGroupAction, deferCollapse, disclosures,
    cwd, openFile, inspectCall, inspectRequest, forkAt, loadImage, useChatGroup, useGroupHeaderAction,
  }
  // Transcript echoes open the running Turn and precede the status; steering
  // and Inbox echoes follow it, so the status stays on the running Turn's tail.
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

  const sliceStart = virtualWindow === undefined ? 0 : Math.max(0, Math.min(limit, virtualWindow.start))
  const sliceEnd = virtualWindow === undefined ? limit : Math.max(sliceStart, Math.min(limit, virtualWindow.end))
  const sliceCount = sliceEnd - sliceStart
  const progressiveEnabled = useContext(ChatProgressiveMountContext)
    && typeof requestAnimationFrame === 'function'
  const [hydratedCount, setHydratedCount] = useState<number>(() => (
    progressiveEnabled && sliceCount > COLD_SLICE_INITIAL ? COLD_SLICE_INITIAL : Infinity
  ))
  const needsMoreChunks = progressiveEnabled && hydratedCount < sliceCount
  useEffect(() => {
    if (!needsMoreChunks) return
    const frame = requestAnimationFrame(() => {
      startTransition(() => {
        setHydratedCount(current => {
          const next = current + COLD_SLICE_STEP
          return next >= sliceCount ? Infinity : next
        })
      })
    })
    return () => { cancelAnimationFrame(frame) }
  }, [needsMoreChunks, hydratedCount, sliceCount])

  const effectiveSliceStart = needsMoreChunks
    ? Math.max(sliceStart, sliceEnd - hydratedCount)
    : sliceStart
  const topSpacer = virtualWindow !== undefined && sliceStart > 0 ? Math.max(0, Math.round(virtualWindow.topSpacer)) : 0
  const bottomSpacer = virtualWindow !== undefined && sliceEnd < limit ? Math.max(0, Math.round(virtualWindow.bottomSpacer)) : 0
  const renderTail = sliceEnd >= limit

  let lastUserLikeIndex = -1
  for (let i = entries.length - 1; i >= 0; i--) {
    if (isUserLikeEntry(entries[i]!, nodeStore)) {
      lastUserLikeIndex = i
      break
    }
  }
  const hasPendingUserLike = pendingInputs.length > 0

  let showRunningDivider = false
  if (renderTail && (running || holding) && leadingRows.length === 0 && openingRows.length === 0) {
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!
      if (isVisiblyEmptyEntry(entry, nodeStore)) continue
      if (entry.kind === 'group') {
        showRunningDivider = true
      } else {
        const kind = nodeStore.get(entry.key)?.kind
        showRunningDivider = kind !== 'user' && kind !== 'steering' && kind !== 'turn-trigger'
      }
      break
    }
  }

  const rows: ReactElement[] = []
  if (topSpacer > 0) {
    rows.push(
      <div
        key="__chat_virtual_top__"
        className={css.virtualSpacer}
        data-chat-virtual-spacer="top"
        style={{ height: topSpacer }}
        aria-hidden="true"
      />,
    )
  }
  rows.push(...renderSeats(
    entries.slice(effectiveSliceStart, sliceEnd),
    effectiveSliceStart,
    lastUserLikeIndex,
    hasPendingUserLike,
    seatProps,
  ))
  if (renderTail && control) {
    rows.push(
      ...leadingRows.splice(0),
      ...renderSeats(entries.slice(-1), entries.length - 1, lastUserLikeIndex, hasPendingUserLike, seatProps),
    )
  }
  if (bottomSpacer > 0) {
    rows.push(
      <div
        key="__chat_virtual_bottom__"
        className={css.virtualSpacer}
        data-chat-virtual-spacer="bottom"
        style={{ height: bottomSpacer }}
        aria-hidden="true"
      />,
    )
  }

  if (!renderTail) return rows

  // Rows enter before the keyed status and echoes after it, so React never moves its DOM node.
  return [
    ...rows, ...leadingRows, ...openingRows,
    ...running || holding ? [<RunningStatus key="running" startTime={runningStartTime} paused={disconnected}
      holding={holding} showDivider={showRunningDivider} t={t} />] : [],
    ...pendingRows,
  ]
})
