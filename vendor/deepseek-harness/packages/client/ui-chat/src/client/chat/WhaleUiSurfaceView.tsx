import { useMemo } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { AssistantOpenUi, OpenUiInjected, WhaleSourceLanguage } from './openui.ts'
import { OpenUiFrame } from './OpenUiFrame.tsx'

type Props = PropsRuntime<'surfaces.whale-ui'> & PropsLocale<'chat'> & InjectFace<OpenUiInjected>

function detectWhaleLanguage(code: string): WhaleSourceLanguage {
  const trimmed = code.trim()
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (parsed !== null && typeof parsed === 'object' && Array.isArray((parsed as { items?: unknown }).items)) {
        return 'dsh-ui'
      }
    } catch {
      // Fall through to default whale-ui language.
    }
  }
  return 'whale-ui'
}

/** Pinned Whale UI workbench tab occupant sharing viewer instanceId and persisted state. */
export function WhaleUiSurfaceView({
  instanceId,
  code,
  onClose,
  useOpenUiTheme,
  useOpenUiLocale,
  sendOpenUiAction,
  readOpenUiState,
  saveOpenUiState,
  openWorkspaceFile,
  openWorkspaceDiff,
  saveWorkspaceFile,
  pinWhaleUiToPanel,
  popOutWhaleUi,
  t,
}: Props) {
  const theme = useOpenUiTheme(value => value)
  const locale = useOpenUiLocale(value => value)
  const language = useMemo(() => detectWhaleLanguage(code), [code])
  const openUi = useMemo<AssistantOpenUi>(() => ({
    identity: instanceId,
    theme,
    locale,
    send: sendOpenUiAction,
    readState: readOpenUiState,
    saveState: saveOpenUiState,
    openFile: openWorkspaceFile,
    openDiff: openWorkspaceDiff,
    saveFile: saveWorkspaceFile,
    pinToPanel: pinWhaleUiToPanel,
    popOut: popOutWhaleUi,
  }), [
    instanceId, theme, locale, sendOpenUiAction, readOpenUiState, saveOpenUiState,
    openWorkspaceFile, openWorkspaceDiff, saveWorkspaceFile, pinWhaleUiToPanel, popOutWhaleUi,
  ])

  return (
    <div style={{ height: '100%', width: '100%', display: 'flex', flexDirection: 'column', minHeight: 0 }} data-whale-ui-surface>
      <OpenUiFrame
        key={instanceId}
        instanceId={instanceId}
        language={language}
        program={code}
        streaming={false}
        panel={language === 'dsh-ui'}
        inSurface
        onPopOut={onClose}
        openUi={openUi}
        t={t}
      />
    </div>
  )
}
