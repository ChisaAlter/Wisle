import { useEffect, useMemo, useState } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots/client'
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

const PATCH_KEY = /^\$[\p{ID_Start}_][\p{ID_Continue}_]*$/u

function statePatchOf(metadata: unknown, callId: string): StatePatchMetadata | undefined {
  if (!record(metadata) || !record(metadata.whaleUi)) return undefined
  const payload = metadata.whaleUi
  if (payload.version !== 1 || payload.mode !== 'state-patch') return undefined
  if (!callId.trim() || (payload.callId !== undefined && payload.callId !== callId)) return undefined
  if (typeof payload.targetId !== 'string' || !payload.targetId.trim() || payload.targetId.length > 256) return undefined
  const patch = payload.statePatch
  if (!record(patch)) return undefined
  const entries = Object.entries(patch)
  if (!entries.length || entries.length > 64 || entries.some(([key, value]) => !PATCH_KEY.test(key) || value === undefined)) return undefined
  if (new TextEncoder().encode(JSON.stringify(patch)).length > 32_768) return undefined
  return { targetId: payload.targetId.trim(), statePatch: patch }
}

/** Streaming and settled render_ui results share one Session, viewer, store and action acknowledgement path. */
export function WhaleUiToolView({
  sessionId, useSessions, callId, seq, metadata, streaming = false, actions, useWhaleUiTheme, useWhaleUiLocale,
  sendWhaleUiAction, readWhaleUiState, saveWhaleUiState, pinWhaleUiToPanel, openWhaleUiFile, t,
}: Props) {
  const rightbarDisabled = useSessions(
    state => (state.byId[sessionId]?.presentation as { readonly rightbar?: string } | undefined)?.rightbar === 'none',
  )
  const effectivePinToPanel = rightbarDisabled ? undefined : pinWhaleUiToPanel
  const theme = useWhaleUiTheme(value => value)
  const locale = useWhaleUiLocale(value => value)
  const identity = `${encodeURIComponent(sessionId)}:tool:${encodeURIComponent(callId)}`
  const whaleUi = useMemo<AssistantWhaleUi>(() => ({
    identity, sessionId, theme, locale, ...(seq === undefined ? {} : { seq }),
    send: sendWhaleUiAction, readState: readWhaleUiState, saveState: saveWhaleUiState, publishPanel: actions.publish,
    pinToPanel: effectivePinToPanel, openWhaleUiFile,
  }), [
    identity, sessionId, theme, locale, seq, sendWhaleUiAction, readWhaleUiState, saveWhaleUiState, actions.publish,
    effectivePinToPanel, openWhaleUiFile,
  ])
  const statePatch = useMemo(() => statePatchOf(metadata, callId), [metadata, callId])
  const [delivery, setDelivery] = useState<{ identity: string; patch: StatePatchMetadata; result: WhaleUiStatePatchResult }>()

  useEffect(() => {
    if (streaming || statePatch === undefined) return
    const result = whaleUiSurfaceRegistry.applyStatePatchCall(sessionId, callId, statePatch.targetId, statePatch.statePatch)
    setDelivery({ identity, patch: statePatch, result })
  }, [identity, sessionId, callId, streaming, statePatch])

  if (statePatch !== undefined) {
    if (streaming || delivery?.identity !== identity || delivery.patch !== statePatch) {
      return <div role="status" data-whale-ui-state-patch={statePatch.targetId}>{t('whaleUi.updating')}</div>
    }
    const patchResult = delivery.result
    const keys = patchResult.patchedKeys.join(', ')
    const summary = locale === 'zh'
      ? (!patchResult.applied
        ? `未找到可更新的界面（${statePatch.targetId}）`
        : `已更新界面状态${keys === '' ? '' : `（${keys}）`}`)
      : (!patchResult.applied
        ? `Couldn’t find the interface to update (${statePatch.targetId})`
        : `Updated interface state${keys === '' ? '' : ` (${keys})`}`)
    return <div role="status" data-whale-ui-state-patch={patchResult.targetId ?? statePatch.targetId}>{summary}</div>
  }

  const document = documentOf(metadata)
  if (document === undefined) return <div role="alert">{t('whaleUi.invalidResult')}</div>
  let panelSource: { readonly sourceId: string; readonly order: readonly [number, number, number] } | undefined
  if (!streaming) {
    if (seq === undefined || !Number.isSafeInteger(seq) || seq < 0) return <div role="alert">{t('whaleUi.invalidResult')}</div>
    panelSource = { sourceId: identity, order: [seq, 0, 0] }
  }
  return <WhaleUiFrame key={identity} instanceId={identity} language={document.language} program={document.program}
    streaming={streaming} rightbarDisabled={rightbarDisabled} panelSource={panelSource} whaleUi={whaleUi} t={t} />
}
