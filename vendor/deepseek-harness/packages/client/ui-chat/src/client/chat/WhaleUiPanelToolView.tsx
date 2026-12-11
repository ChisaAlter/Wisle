import { useEffect, useMemo, useState } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots'
import {
  whaleUiSurfaceRegistry,
  type AssistantWhaleUi,
  type WhaleSourceLanguage,
  type WhaleUiInjected,
  type WhaleUiStatePatchResult,
} from './whale-ui.ts'
import type { createWhaleUiStore } from './whale-ui-store.ts'
import { WhaleUiFrame } from './WhaleUiFrame.tsx'

type Props = PropsRuntime<'tool.call.whale-ui'> & PropsLocale<'chat'>
  & PropsStore<ReturnType<typeof createWhaleUiStore>> & InjectFace<WhaleUiInjected>

type Document = { language: WhaleSourceLanguage; program: string }
type StatePatchMetadata = { readonly targetId: string; readonly statePatch: Record<string, unknown> }

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function documentOf(metadata: unknown): Document | undefined {
  if (!record(metadata) || !record(metadata.whaleUi)) return undefined
  const document = metadata.whaleUi
  if (document.version !== 1 || typeof document.program !== 'string') return undefined
  if (document.language !== 'whale-ui') return undefined
  return { language: 'whale-ui', program: document.program }
}

function statePatchOf(metadata: unknown): StatePatchMetadata | undefined {
  if (!record(metadata) || !record(metadata.whaleUi)) return undefined
  const payload = metadata.whaleUi
  if (payload.version !== 1 || payload.mode !== 'state-patch') return undefined
  if (typeof payload.targetId !== 'string' || payload.targetId.trim() === '') return undefined
  if (!record(payload.statePatch)) return undefined
  return { targetId: payload.targetId, statePatch: payload.statePatch }
}

/** Streaming and settled render_ui results share one Session, viewer, store and action acknowledgement path. */
export function WhaleUiToolView({ sessionId, callId, seq, metadata, streaming = false, actions, useWhaleUiTheme, useWhaleUiLocale,
  sendWhaleUiAction, readWhaleUiState, saveWhaleUiState, pinWhaleUiToPanel, t }: Props) {
  const theme = useWhaleUiTheme(value => value)
  const locale = useWhaleUiLocale(value => value)
  const identity = `${encodeURIComponent(sessionId)}:tool:${encodeURIComponent(callId)}`
  const whaleUi = useMemo<AssistantWhaleUi>(() => ({
    identity, sessionId, theme, locale, ...(seq === undefined ? {} : { seq }),
    send: sendWhaleUiAction, readState: readWhaleUiState, saveState: saveWhaleUiState, publishPanel: actions.publish,
    pinToPanel: pinWhaleUiToPanel,
  }), [
    identity, sessionId, theme, locale, seq, sendWhaleUiAction, readWhaleUiState, saveWhaleUiState, actions.publish,
    pinWhaleUiToPanel,
  ])
  const statePatch = useMemo(() => statePatchOf(metadata), [metadata])
  const [patchResult, setPatchResult] = useState<WhaleUiStatePatchResult | null>(null)

  useEffect(() => {
    if (streaming || statePatch === undefined) return
    setPatchResult(whaleUiSurfaceRegistry.applyStatePatchCall(
      sessionId, callId, statePatch.targetId, statePatch.statePatch,
    ))
  }, [sessionId, callId, streaming, statePatch])

  if (statePatch !== undefined) {
    const keys = Object.keys(statePatch.statePatch).join(', ')
    const summary = locale === 'zh'
      ? (patchResult?.applied === false
        ? `未找到可更新的 Whale UI 界面（${statePatch.targetId}）`
        : `已原地更新 Whale UI 状态${keys === '' ? '' : `（${keys}）`}`)
      : (patchResult?.applied === false
        ? `No Whale UI surface found to update (${statePatch.targetId})`
        : `Updated Whale UI state in place${keys === '' ? '' : ` (${keys})`}`)
    return <div role="status" data-whale-ui-state-patch={patchResult?.targetId ?? statePatch.targetId}>{summary}</div>
  }

  const document = documentOf(metadata)
  if (document === undefined) return <div role="alert">{t('whaleUi.invalidResult')}</div>
  let panelSource: { readonly sourceId: string; readonly order: readonly [number, number, number] } | undefined
  if (!streaming) {
    if (seq === undefined || !Number.isSafeInteger(seq) || seq < 0) return <div role="alert">{t('whaleUi.invalidResult')}</div>
    panelSource = { sourceId: identity, order: [seq, 0, 0] }
  }
  return <WhaleUiFrame key={identity} instanceId={identity} language={document.language} program={document.program}
    streaming={streaming} panelSource={panelSource} whaleUi={whaleUi} t={t} />
}
