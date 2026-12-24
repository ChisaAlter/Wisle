/** Which Chat rows a folded Turn hides, decided the same way for mounted rows and rows outside the window. */
import type { ConversationGroupedView, RenderEntry } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ConversationGroupData } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { hasAssistantReplyContent } from '../contract/assistant-content.ts'
import type { ChatNode } from '../contract/chat-nodes.ts'
import { isAtOrOutside } from '../contract/group-tree.ts'
import type { ChatNodeStore, ChatTurnProcessPresentation } from '../contract/snapshot.ts'
import type { ChatStoreState } from '../contract/store.ts'
import { turnProcessAlwaysOpen } from '../contract/turn-process.ts'
import { turnProcessOpen } from '../stores.ts'
import { chatRenderKey } from './render-entry.ts'

/** Display settings that decide whole-Turn folding. */
export interface FoldPolicy {
  readonly foldCompleted: boolean
  /** Every reply stays outside the fold. */
  readonly keepReplies: boolean
}

/**
 * A loaded end makes a partial historical Turn eligible without its start.
 * @param presentation - the Turn's process presentation.
 * @param foldCompleted - whether the display policy folds completed Turns.
 * @returns whether the Turn's process may fold.
 */
export function foldWindowReady(
  presentation: ChatTurnProcessPresentation | undefined, foldCompleted: boolean,
): presentation is ChatTurnProcessPresentation {
  return presentation !== undefined && foldCompleted && presentation.turn === presentation.spec.turn
    && (presentation.turnStarted || presentation.turnClosed)
}

/**
 * With every reply kept, an Assistant reply stays outside whole-Turn folding; its reasoning remains process content.
 * @param node - row's Node.
 * @param groupPart - portion of the Node the row renders.
 * @param keepReplies - whether the policy keeps every reply.
 * @returns whether the row is a kept reply.
 */
export function isKeptReply(node: ChatNode | undefined, groupPart: string | undefined, keepReplies: boolean): boolean {
  return keepReplies && node?.kind === 'assistant-step' && groupPart !== 'reasoning'
    && hasAssistantReplyContent(node.data.blocks)
}

/**
 * @param node - row's Node.
 * @param groupPart - portion of the Node the row renders.
 * @param presentation - process presentation of the Node's Turn.
 * @param policy - display settings.
 * @returns whether the row hides while its Turn's process is closed.
 */
export function isProcessMember(
  node: ChatNode | undefined, groupPart: string | undefined,
  presentation: ChatTurnProcessPresentation | undefined, policy: FoldPolicy,
): boolean {
  if (node === undefined || !foldWindowReady(presentation, policy.foldCompleted)) return false
  const { spec, turnClosed } = presentation
  return node.processVisibility !== 'independent'
    && !isKeptReply(node, groupPart, policy.keepReplies)
    && !isAtOrOutside(node, 'turn')
    && node.anchorSeq >= spec.processStartSeq
    && (!turnClosed || spec.answerAnchorSeq === null || node.anchorSeq < spec.answerAnchorSeq
      || (groupPart === 'reasoning' && node.kind === 'assistant-step' && node.data.step === spec.answerStep))
}

/**
 * @param node - any Node of the Turn.
 * @param presentation - process presentation of the Node's Turn.
 * @returns whether the Turn's process cannot close: it is live, was stopped or failed, or holds a later input.
 */
export function processStaysOpen(
  node: ChatNode | undefined, presentation: ChatTurnProcessPresentation | undefined,
): boolean {
  return presentation?.turnClosed === false || presentation?.hasInterleavedInput === true || turnProcessAlwaysOpen(node)
}

/** Current state that decides which rows are folded. */
export interface FoldedRowsInput extends FoldPolicy {
  readonly entries: readonly RenderEntry[]
  readonly nodeStore: ChatNodeStore
  readonly groupedView: ConversationGroupedView<ConversationGroupData<'chat'>> | undefined
  readonly turnProcesses: ChatStoreState['turnProcesses']
  /** Whether the latest completed Turn stays open until the next input. */
  readonly deferCollapse: boolean
}

/**
 * Collect the rows a folded Turn hides, including rows that are not mounted.
 * @param input - transcript, reader choices, and display settings.
 * @returns render keys of the hidden rows.
 */
export function foldedRowKeys({
  entries, nodeStore, groupedView, turnProcesses, foldCompleted, keepReplies, deferCollapse,
}: FoldedRowsInput): ReadonlySet<string> {
  const folded = new Set<string>()
  if (!foldCompleted) return folded
  for (const entry of entries) {
    const key = entry.kind === 'group' ? groupedView?.groupSource(entry.key)?.getSnapshot()?.members[0]?.key : entry.key
    if (key === undefined) continue
    const node = nodeStore.get(key) as ChatNode | undefined
    const presentation = nodeStore.processSource(key).getSnapshot()
    if (presentation === undefined || processStaysOpen(node, presentation)) continue
    const hides = entry.kind === 'group' || isProcessMember(node, entry.groupPart, presentation, { foldCompleted, keepReplies })
    if (hides && !turnProcessOpen({ turnProcesses }, presentation.spec,
      deferCollapse && nodeStore.bottomSource(key).getSnapshot())) folded.add(chatRenderKey(entry))
  }
  return folded
}
