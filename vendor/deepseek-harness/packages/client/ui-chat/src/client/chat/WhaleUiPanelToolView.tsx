import { useMemo } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots'
import type { AssistantWhaleUi, WhaleUiInjected, WhaleSourceLanguage } from './whale-ui.ts'
import type { createWhaleUiStore } from './whale-ui-store.ts'
import { WhaleUiFrame } from './WhaleUiFrame.tsx'

type Props = PropsRuntime<'tool.call.whale-ui'> & PropsLocale<'chat'>
  & PropsStore<ReturnType<typeof createWhaleUiStore>> & InjectFace<WhaleUiInjected>

type Document = { language: WhaleSourceLanguage; program: string }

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

/** Settled render_ui results share the original Session, viewer, store and action acknowledgement path. */
export function WhaleUiToolView({ sessionId, callId, seq, metadata, actions, useWhaleUiTheme, useWhaleUiLocale,
  sendWhaleUiAction, readWhaleUiState, saveWhaleUiState, pinWhaleUiToPanel, t }: Props) {
  const theme = useWhaleUiTheme(value => value)
  const locale = useWhaleUiLocale(value => value)
  const identity = `${encodeURIComponent(sessionId)}:tool:${encodeURIComponent(callId)}`
  const whaleUi = useMemo<AssistantWhaleUi>(() => ({
    identity, theme, locale, seq,
    send: sendWhaleUiAction, readState: readWhaleUiState, saveState: saveWhaleUiState, publishPanel: actions.publish,
    pinToPanel: pinWhaleUiToPanel,
  }), [
    identity, theme, locale, seq, sendWhaleUiAction, readWhaleUiState, saveWhaleUiState, actions.publish,
    pinWhaleUiToPanel,
  ])
  const document = documentOf(metadata)
  if (document === undefined || !Number.isSafeInteger(seq) || seq < 0) return <div role="alert">{t('whaleUi.invalidResult')}</div>
  return <WhaleUiFrame key={identity} instanceId={identity} language={document.language} program={document.program}
    streaming={false} panelSource={{ sourceId: identity, order: [seq, 0, 0] }} whaleUi={whaleUi} t={t} />
}
