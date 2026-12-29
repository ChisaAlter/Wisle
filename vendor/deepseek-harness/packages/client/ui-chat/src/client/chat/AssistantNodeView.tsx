import { memo, useCallback, useMemo } from 'react'
import type { InjectFace, PropsRenderSlots, PropsStore } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ChatFileMentions, ChatNodeViewProps, TurnTailOwnerProps } from '../contract/slots.ts'
import { AssistantMarkdown } from './AssistantMarkdown.tsx'
import { isBotOwnerSession, stripBotQuietBlocks } from './bot-quiet.ts'
import type { AssistantWhaleUi, WhaleUiInjected } from './whale-ui.ts'
import type { createWhaleUiStore } from './whale-ui-store.ts'

/** Business readers owned by the assistant renderer's existing Slot registration. */
export type AssistantNodeInjected = WhaleUiInjected & {
  /** Resolve against the live Session directory. @param path - Recorded path. @returns Host path. */
  resolveFilePath: (path: string) => string
  /** Resolve closing-Turn mentions with the supplied ordinary file gesture callback. */
  fileMentions: (owner: TurnTailOwnerProps, getFileTriggerProps: NonNullable<Parameters<ChatFileMentions['forClosing']>[2]>) => ReturnType<ChatFileMentions['forClosing']>
}

type AssistantNodeViewProps = ChatNodeViewProps<'assistant-step'> & InjectFace<AssistantNodeInjected>
  & PropsRenderSlots<'conversation.chat.reasoning.body' | 'conversation.chat.message.images'>
  & PropsStore<ReturnType<typeof createWhaleUiStore>>

/** Streaming, settled, and interrupted Assistant states share one keyed renderer instance. */
export const AssistantNodeView = memo(function AssistantNodeView({
  node, groupPart, useDisclosure, useGroupAction, useTurnData, turnProcess, openFile, loadImage, fileMentions,
  usePresentation, renderSlot, t, sessionId, useSessions, useContextMenu, resolveFilePath,
  useWhaleUiTheme, useWhaleUiLocale, sendWhaleUiAction, readWhaleUiState, saveWhaleUiState,
  pinWhaleUiToPanel, openWhaleUiFile, actions,
}: AssistantNodeViewProps) {
  const { getTriggerProps } = useContextMenu()
  const getFileTriggerProps = useCallback((path: string) => getTriggerProps(() => ({
    kind: 'file', value: { sessionId, path: resolveFilePath(path) },
  })), [getTriggerProps, sessionId, resolveFilePath])
  const data = node.data
  const botSession = useSessions(state => isBotOwnerSession(state.byId[sessionId]?.presentation?.owner))
  const rightbarDisabled = useSessions(
    state => (state.byId[sessionId]?.presentation as { readonly rightbar?: string } | undefined)?.rightbar === 'none',
  )
  const effectivePinToPanel = rightbarDisabled ? undefined : pinWhaleUiToPanel
  const displayBlocks = useMemo(
    () => (botSession ? stripBotQuietBlocks(data.blocks, data.status === 'running') : data.blocks),
    [botSession, data.blocks, data.status],
  )
  const theme = useWhaleUiTheme(value => value)
  const locale = useWhaleUiLocale(value => value)
  const seq = data.finalNode?.seq ?? node.anchorSeq
  const whaleUi = useMemo<AssistantWhaleUi>(() => ({
    identity: `${encodeURIComponent(sessionId)}:${encodeURIComponent(node.id)}`,
    theme,
    locale,
    seq,
    send: sendWhaleUiAction,
    readState: readWhaleUiState,
    saveState: saveWhaleUiState,
    publishPanel: actions.publish,
    pinToPanel: effectivePinToPanel,
    openWhaleUiFile,
  }), [
    sessionId, node.id, theme, locale, seq, sendWhaleUiAction, readWhaleUiState, saveWhaleUiState,
    actions.publish, effectivePinToPanel, openWhaleUiFile,
  ])
  const turn = node.location.kind === 'turn' || node.location.kind === 'step'
    ? node.location.turn
    : undefined
  const tail = useTurnData('turn-tail')
  const owner = useMemo<TurnTailOwnerProps | undefined>(() => {
    if (turn?.status !== 'closed' || data.finalNode === undefined) return undefined
    if (tail?.closing?.finalNode.seq !== data.finalNode.seq) return undefined
    return { turn, seq: data.finalNode.seq, openFile }
  }, [data.finalNode, openFile, tail, turn])
  const mentions = useMemo(
    () => owner === undefined ? undefined : fileMentions(owner, getFileTriggerProps),
    [fileMentions, owner, getFileTriggerProps],
  )
  const keepReplies = usePresentation(policy => policy.foldedReplies === 'all')
  // A kept reply row stays visible while the folded Turn hides its inline reasoning.
  const reasoningHidden = turnProcess !== undefined
    && turnProcess.foldable
    && (keepReplies
      ? groupPart !== 'reasoning'
      : turnProcess.spec.answerStep === data.step && turnProcess.spec.inlineReasoning)
    && !turnProcess.open
  const revealProcess = useCallback(() => { turnProcess?.setOpen(true) }, [turnProcess])
  return (
    <AssistantMarkdown
      blocks={displayBlocks}
      groupPart={groupPart}
      useDisclosure={useDisclosure}
      streaming={data.status === 'running'}
      textInteractionSource={data.status === 'settled' && data.finalNode?.messageId !== undefined}
      interrupted={data.status === 'interrupted'}
      loadImage={loadImage}
      reasoningHidden={reasoningHidden}
      useGroupAction={useGroupAction}
      usePresentation={usePresentation}
      renderSlot={renderSlot}
      revealProcess={revealProcess}
      mentions={mentions}
      whaleUi={whaleUi}
      t={t}
    />
  )
})
