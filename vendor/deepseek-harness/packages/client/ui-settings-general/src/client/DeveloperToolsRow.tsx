/** General Settings control for shared developer-tool visibility and previews. */
import { useCallback, useRef, useState } from 'react'
import { InfoTip, Switch, Toast } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './DeveloperToolsRow.module.css'

/** Accepted setting and ordered mutation supplied by the settings owner. */
export interface DeveloperToolsRowInjected {
  hooks: { developerTools: ObservableSnapshot<boolean> }
  setEnabled(enabled: boolean): Promise<void>
}

/**
 * Render the developer-tool toggle.
 * @param props - accepted preference, writer and localized copy.
 * @returns the General Settings row.
 */
export function DeveloperToolsRow({ useDeveloperTools, setEnabled, t }:
  PropsRuntime<'settings.general.group.display.item'> & PropsLocale<'settings'> & InjectFace<DeveloperToolsRowInjected>) {
  const enabled = useDeveloperTools(value => value)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [notice, setNotice] = useState<{ id: number; text: string } | null>(null)
  const noticeId = useRef(0)
  const changeEnabled = useCallback((next: boolean): void => {
    setFailed(false)
    setNotice(null)
    setBusy(true)
    void setEnabled(next).catch(() => {
      setFailed(true)
      setNotice({ id: ++noticeId.current, text: t('developerTools.error') })
    }).finally(() => { setBusy(false) })
  }, [setEnabled, t])
  const dismissNotice = useCallback((): void => { setNotice(null) }, [])
  return <div className={css.row}>
    <div className={css.rowText}>
      <div className={css.title}>{t('developerTools.title')}<InfoTip subject={t('developerTools.title')} content={t('developerTools.description')} /></div>
    </div>
    <Switch checked={enabled} disabled={busy} loading={busy} label={t('developerTools.title')}
      title={failed ? t('developerTools.error') : undefined}
      onChange={changeEnabled} />
    {notice !== null && <Toast key={notice.id} text={notice.text} tone="error" onDone={dismissNotice} />}
  </div>
}
