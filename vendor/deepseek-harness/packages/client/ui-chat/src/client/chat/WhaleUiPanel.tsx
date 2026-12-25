import { useMemo, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { WhaleUiInjected, AssistantWhaleUi } from './whale-ui.ts'
import type { createWhaleUiStore } from './whale-ui-store.ts'
import { WhaleUiFrame } from './WhaleUiFrame.tsx'
import css from './WhaleUiPanel.module.css'

type Props = PropsRuntime<'conversation.input.dock'> & PropsLocale<'chat'>
  & PropsStore<ReturnType<typeof createWhaleUiStore>> & InjectFace<WhaleUiInjected>

/** One Session's folded panel, rendered by the same Whale UI frame as Markdown fences. */
export function WhaleUiPanel({ sessionId, useSessions, useStore, actions, useWhaleUiTheme, useWhaleUiLocale,
  sendWhaleUiAction, readWhaleUiState, saveWhaleUiState, pinWhaleUiToPanel, openWhaleUiFile, t }: Props) {
  const rightbarDisabled = useSessions(
    state => (state.byId[sessionId]?.presentation as { readonly rightbar?: string } | undefined)?.rightbar === 'none',
  )
  const effectivePinToPanel = rightbarDisabled ? undefined : pinWhaleUiToPanel
  const snapshot = useStore(state => state.snapshot)
  const collapsed = useStore(state => state.collapsed)
  const restoreError = useStore(state => state.restoreError)
  const [error, setError] = useState<string | null>(null)
  const theme = useWhaleUiTheme(value => value)
  const locale = useWhaleUiLocale(value => value)
  const whaleUi = useMemo<AssistantWhaleUi>(() => ({
    identity: `${encodeURIComponent(sessionId)}:panel`, theme, locale,
    send: sendWhaleUiAction, readState: readWhaleUiState, saveState: saveWhaleUiState,
    pinToPanel: effectivePinToPanel, openWhaleUiFile,
  }), [
    sessionId, theme, locale, sendWhaleUiAction, readWhaleUiState, saveWhaleUiState, effectivePinToPanel,
    openWhaleUiFile,
  ])
  const program = useMemo(() => snapshot === null ? '' : JSON.stringify(snapshot), [snapshot])
  const panelTitle = typeof snapshot?.title === 'string' && snapshot.title.trim().length > 0
    ? snapshot.title
    : t('whaleUi.panel')
  const panelInstanceId = `${whaleUi.identity}:document`
  const change = (callback: () => void): void => {
    try { callback(); setError(null) }
    catch (cause: unknown) { setError(`${t('whaleUi.stateFailed')} ${cause instanceof Error ? cause.message : String(cause)}`) }
  }
  if (snapshot === null && restoreError === null && error === null) return null
  return <section className={css.root} aria-label={t('whaleUi.panel')}>
    <header className={css.toolbar}>
      <span className={css.title}>{panelTitle}</span>
      {snapshot !== null && <div className={css.controls}>
        {effectivePinToPanel !== undefined && <Button size="sm" onClick={() => {
          effectivePinToPanel({ instanceId: panelInstanceId, title: panelTitle, code: program })
        }}>
          {t('whaleUi.pinToPanel')}
        </Button>}
        <Button size="sm" onClick={() => change(() => { actions.collapse(!collapsed) })} aria-expanded={!collapsed}>
          {t(collapsed ? 'whaleUi.expand' : 'whaleUi.collapse')}
        </Button>
        <Button size="sm" onClick={() => change(actions.clear)}>{t('whaleUi.clear')}</Button>
      </div>}
    </header>
    {(error ?? restoreError) !== null && <div className={css.error} role="alert">{error ?? restoreError}</div>}
    {snapshot !== null && <div hidden={collapsed}>
      <WhaleUiFrame key={whaleUi.identity} instanceId={panelInstanceId} language="whale-ui" panel
        rightbarDisabled={rightbarDisabled} program={program} streaming={false} whaleUi={whaleUi} t={t} />
    </div>}
  </section>
}
