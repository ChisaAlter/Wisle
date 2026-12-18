import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { RemoteSectionProps } from './RemoteSection.tsx'
import type { AccountAction, AccountSnapshot } from './desktop-shell.ts'
import css from './AccountComputers.module.css'

/** Account connections use independent windows and do not enroll a QR device. */
export function AccountComputers({ t, accountRemote, signInRemote }: Pick<RemoteSectionProps, 't' | 'accountRemote' | 'signInRemote'>): ReactNode {
  const [snapshot, setSnapshot] = useState<AccountSnapshot>()
  const [pending, setPending] = useState('')
  const [failed, setFailed] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const sequence = useRef(0)
  const refresh = useCallback(async () => {
    const version = ++sequence.current
    try {
      const next = await accountRemote?.({ action: 'list' })
      if (version !== sequence.current) return
      setSnapshot(next ?? undefined)
      setLoadFailed(!next || !!next.unavailable)
    } catch {
      if (version !== sequence.current) return
      setSnapshot(undefined)
      setLoadFailed(true)
    }
  }, [accountRemote])

  useEffect(() => {
    if (pending) return
    let stopped = false
    let timer: number | undefined
    const poll = async (): Promise<void> => {
      await refresh()
      if (!stopped) timer = window.setTimeout(() => { void poll() }, 8000)
    }
    void poll()
    return () => { stopped = true; sequence.current += 1; window.clearTimeout(timer) }
  }, [refresh, pending])

  async function run(input: AccountAction | { action: 'login' }): Promise<void> {
    if (pending) return
    setPending('deviceId' in input ? input.deviceId : input.action)
    setFailed(false)
    try {
      if (input.action === 'login') await signInRemote?.()
      else await accountRemote?.(input)
    } catch {
      setFailed(true)
    } finally {
      setPending('')
    }
  }

  const busy = pending !== ''
  const sharingAction = snapshot?.sharing ? 'disable' : 'enable'
  const hostStatus = snapshot?.ready ? t('readyRemote') : snapshot?.sharing ? t('waitingRemote') : t('relayRemote')
  return (
    <section className={css.section} aria-label={t('computers')}>
      <div className={css.row}>
        <strong>{t('computers')}</strong>
        {snapshot?.signedIn || loadFailed ? (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => { void refresh() }}>{t('refreshComputers')}</Button>
        ) : (
          <Button size="sm" variant="outline" disabled={!snapshot || busy} loading={pending === 'login'} onClick={() => { void run({ action: 'login' }) }}>{t('loginRemote')}</Button>
        )}
      </div>
      {snapshot?.signedIn ? (
        <>
          <div className={css.row}>
            <div className={css.info}>
              <span>{t('shareComputer')}</span>
              <span className={css.meta}>{snapshot.name && snapshot.name + ' · '}{hostStatus}</span>
            </div>
            <Button size="sm" variant="outline" disabled={busy || (loadFailed && !snapshot.sharing)} loading={pending === sharingAction}
              onClick={() => { void run({ action: sharingAction }) }}>{snapshot.sharing ? t('stopShare') : t('startShare')}</Button>
          </div>
          {!loadFailed && snapshot.devices.length === 0 && <p className={css.meta}>{t('noComputers')}</p>}
          {snapshot.devices.map(device => (
            <div key={device.id} className={css.row}>
              <div className={css.info}>
                <span title={device.name}>{device.name}</span>
                <span className={css.meta}>{device.platform} · {device.id.slice(-4)} · {device.online ? t('devicesOnline') : t('computerOffline')}</span>
              </div>
              {device.connected ? (
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => { void run({ action: 'disconnect', deviceId: device.id }) }}>{t('disconnectRemote')}</Button>
              ) : (
                <Button size="sm" variant="outline" disabled={busy || !device.available || loadFailed} loading={pending === device.id}
                  onClick={() => { void run({ action: 'connect', deviceId: device.id }) }}>{device.online && !device.available ? t('notShared') : t('connectRemote')}</Button>
              )}
            </div>
          ))}
        </>
      ) : !loadFailed && <p className={css.meta}>{t('loginRemoteHint')}</p>}
      {(failed || loadFailed) && <p className={css.meta} role="alert">{t('accountRemoteFailed')}</p>}
    </section>
  )
}
