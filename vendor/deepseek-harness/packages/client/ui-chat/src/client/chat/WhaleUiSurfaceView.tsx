import { useMemo } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { AssistantWhaleUi, WhaleUiInjected } from './whale-ui.ts'
import { WhaleUiFrame } from './WhaleUiFrame.tsx'

type Props = PropsRuntime<'surfaces.whale-ui'> & PropsLocale<'chat'> & InjectFace<WhaleUiInjected>

function isJsonPanelSpec(code: string): boolean {
  const trimmed = code.trim()
  if (!trimmed.startsWith('{')) return false
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return parsed !== null && typeof parsed === 'object' && Array.isArray((parsed as { items?: unknown }).items)
  } catch {
    return false
  }
}

/** Pinned Whale UI workbench tab occupant sharing viewer instanceId and persisted state. */
export function WhaleUiSurfaceView({
  instanceId,
  code,
  useWhaleUiTheme,
  useWhaleUiLocale,
  sendWhaleUiAction,
  readWhaleUiState,
  saveWhaleUiState,
  pinWhaleUiToPanel,
  t,
}: Props) {
  const theme = useWhaleUiTheme(value => value)
  const locale = useWhaleUiLocale(value => value)
  const isPanel = useMemo(() => isJsonPanelSpec(code), [code])
  const whaleUi = useMemo<AssistantWhaleUi>(() => ({
    identity: instanceId,
    theme,
    locale,
    send: sendWhaleUiAction,
    readState: readWhaleUiState,
    saveState: saveWhaleUiState,
    pinToPanel: pinWhaleUiToPanel,
  }), [
    instanceId, theme, locale, sendWhaleUiAction, readWhaleUiState, saveWhaleUiState, pinWhaleUiToPanel,
  ])

  return (
    <div style={{ height: '100%', width: '100%', display: 'flex', flexDirection: 'column', minHeight: 0 }} data-whale-ui-surface>
      <WhaleUiFrame
        key={instanceId}
        instanceId={instanceId}
        language="whale-ui"
        program={code}
        streaming={false}
        panel={isPanel}
        inSurface
        whaleUi={whaleUi}
        t={t}
      />
    </div>
  )
}
