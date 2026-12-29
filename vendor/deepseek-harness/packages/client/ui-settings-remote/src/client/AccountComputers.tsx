import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Button, InfoTip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { RemoteSectionProps } from './RemoteSection.tsx'
import type { AccountAction, AccountRemoteAccessSummary, AccountSnapshot } from './desktop-shell.ts'
import css from './AccountComputers.module.css'

function isAccountSnapshot(value: unknown): value is AccountSnapshot {
  return Boolean(value && typeof value === 'object' && 'signedIn' in value && Array.isArray((value as AccountSnapshot).devices))
}

function formatPeerLabel(name?: string | null, username?: string | null, fallback?: string): string {
  if (name && username && name !== username) return `${name} (@${username})`
  if (name) return name
  if (username) return `@${username}`
  return fallback ?? ''
}

type PeerAccessDrawerProps = {
  t: RemoteSectionProps['t']
  access: AccountRemoteAccessSummary
  busy: boolean
  pending: string
  onAction: (input: AccountAction) => Promise<Record<string, unknown> | void>
}

function PeerAccessDrawer({ t, access, busy, pending, onAction }: PeerAccessDrawerProps): ReactNode {
  const [targetInput, setTargetInput] = useState('')
  const [acceptInput, setAcceptInput] = useState('')
  const [createdCode, setCreatedCode] = useState('')
  const [copied, setCopied] = useState(false)

  async function handleCreate(): Promise<void> {
    const res = await onAction({
      action: 'create-invite',
      ...(targetInput.trim() ? { targetIdentifier: targetInput.trim() } : {}),
    })
    const code = res && typeof res.code === 'string' ? res.code : ''
    if (code) {
      setCreatedCode(code)
      setCopied(false)
      setTargetInput('')
    }
  }

  async function handleAccept(): Promise<void> {
    const code = acceptInput.trim()
    if (!code) return
    const res = await onAction({ action: 'accept-invite', code })
    if (res) setAcceptInput('')
  }

  function handleCopy(): void {
    if (!createdCode) return
    void navigator.clipboard?.writeText(createdCode).then(() => { setCopied(true) }, () => {})
  }

  return (
    <div className={css.peerPanel}>
      <div className={css.inlineForm}>
        <input
          className={css.input}
          type="text"
          value={acceptInput}
          placeholder={t('acceptInvitePlaceholder')}
          aria-label={t('acceptInvite')}
          disabled={busy}
          onChange={e => { setAcceptInput(e.target.value) }}
        />
        <Button size="sm" variant="outline" disabled={busy || !acceptInput.trim()} loading={pending === 'accept-invite'}
          onClick={() => { void handleAccept() }}>{t('acceptInvite')}</Button>
      </div>
      <div className={css.inlineForm}>
        <input
          className={css.input}
          type="text"
          value={targetInput}
          placeholder={t('inviteTargetPlaceholder')}
          aria-label={t('createInvite')}
          disabled={busy}
          onChange={e => { setTargetInput(e.target.value) }}
        />
        <Button size="sm" variant="outline" disabled={busy} loading={pending === 'create-invite'}
          onClick={() => { void handleCreate() }}>{t('createInvite')}</Button>
      </div>
      {createdCode && (
        <div className={css.subList}>
          <span className={css.meta}>{t('inviteCodeCreated')}</span>
          <div className={css.codeBox}>
            <span>{createdCode}</span>
            <Button size="sm" variant="ghost" onClick={handleCopy}>{copied ? t('copiedInvite') : t('copyInvite')}</Button>
          </div>
        </div>
      )}
      {access.invitations.length > 0 && (
        <div className={css.subList}>
          <span className={css.subLabel}>{t('pendingInvites')}</span>
          {access.invitations.map(inv => (
            <div key={inv.id} className={css.row}>
              <div className={css.info}>
                <span>{inv.deviceName || t('scopeAllDevices')}</span>
                <span className={css.meta}>{inv.targetIdentifier || inv.note || inv.id.slice(-6)}</span>
              </div>
              <Button size="sm" variant="ghost" disabled={busy} loading={pending === inv.id}
                onClick={() => { void onAction({ action: 'revoke-invite', invitationId: inv.id }) }}>{t('revokeInvite')}</Button>
            </div>
          ))}
        </div>
      )}
      {access.outgoingGrants.length > 0 && (
        <div className={css.subList}>
          <span className={css.subLabel}>{t('outgoingGrants')}</span>
          {access.outgoingGrants.map(grant => (
            <div key={grant.id} className={css.row}>
              <div className={css.info}>
                <span>{formatPeerLabel(grant.granteeName, grant.granteeUsername, grant.granteeUserId)}</span>
                <span className={css.meta}>{grant.deviceName || t('scopeAllDevices')}</span>
              </div>
              <Button size="sm" variant="ghost" disabled={busy} loading={pending === grant.id}
                onClick={() => { void onAction({ action: 'revoke-grant', grantId: grant.id }) }}>{t('revokeGrant')}</Button>
            </div>
          ))}
        </div>
      )}
      {access.incomingGrants.length > 0 && (
        <div className={css.subList}>
          <span className={css.subLabel}>{t('incomingGrants')}</span>
          {access.incomingGrants.map(grant => (
            <div key={grant.id} className={css.row}>
              <div className={css.info}>
                <span>{formatPeerLabel(grant.ownerName, grant.ownerUsername, grant.ownerUserId)}</span>
                <span className={css.meta}>{grant.deviceName || t('scopeAllDevices')}</span>
              </div>
              <Button size="sm" variant="ghost" disabled={busy} loading={pending === grant.id}
                onClick={() => { void onAction({ action: 'revoke-grant', grantId: grant.id }) }}>{t('removeGrant')}</Button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function openAccountCloudShareSettings(): void {
  const win = typeof window !== 'undefined'
    ? (window as Window & { shell?: { openSettings?: (sectionId?: string) => unknown } })
    : undefined
  if (typeof win?.shell?.openSettings === 'function') {
    void win.shell.openSettings('account')
    return
  }
  const doc = typeof document !== 'undefined' ? document : undefined
  doc?.querySelector<HTMLElement>('[data-dsh-settings-section="account"]')?.click()
}

/** Account connections use independent windows and do not enroll a QR device. */
export function AccountComputers({ t, accountRemote, signInRemote }: Pick<RemoteSectionProps, 't' | 'accountRemote' | 'signInRemote'>): ReactNode {
  const [snapshot, setSnapshot] = useState<AccountSnapshot>()
  const [pending, setPending] = useState('')
  const [failed, setFailed] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [peerPanelOpen, setPeerPanelOpen] = useState(false)
  const sequence = useRef(0)
  const refresh = useCallback(async () => {
    const version = ++sequence.current
    try {
      const next = await accountRemote?.({ action: 'list' })
      if (version !== sequence.current) return
      const valid = isAccountSnapshot(next) ? next : undefined
      setSnapshot(valid)
      setLoadFailed(!valid || !!valid.unavailable)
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

  async function run(input: AccountAction | { action: 'login' }): Promise<Record<string, unknown> | void> {
    if (pending) return
    const key = 'deviceId' in input && input.deviceId
      ? input.deviceId
      : 'invitationId' in input
        ? input.invitationId
        : 'grantId' in input
          ? input.grantId
          : input.action
    setPending(key)
    setFailed(false)
    try {
      if (input.action === 'login') {
        await signInRemote?.()
        return
      }
      const res = await accountRemote?.(input)
      return res && typeof res === 'object' ? (res as Record<string, unknown>) : undefined
    } catch {
      setFailed(true)
      return undefined
    } finally {
      setPending('')
    }
  }

  const busy = pending !== ''
  const sharingAction = snapshot?.sharing ? 'disable' : 'enable'
  const hostStatus = snapshot?.ready ? t('readyRemote') : snapshot?.sharing ? t('waitingRemote') : t('relayRemote')
  const access = snapshot?.access ?? { invitations: [], outgoingGrants: [], incomingGrants: [] }
  const crossAccountEnabled = snapshot?.allowCrossAccount === true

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
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                {t('shareComputer')}
                <InfoTip subject={t('shareComputer')} content={t('shareComputerInfo')} />
              </span>
              <span className={css.meta}>{snapshot.name && snapshot.name + ' · '}{hostStatus}</span>
            </div>
            <Button size="sm" variant="outline" disabled={busy || (loadFailed && !snapshot.sharing)} loading={pending === sharingAction}
              onClick={() => { void run({ action: sharingAction }) }}>{snapshot.sharing ? t('stopShare') : t('startShare')}</Button>
          </div>
          <div className={css.row} data-remote-cloud-share-hint="true">
            <span className={css.meta}>{t('cloudShareCrossHint')}</span>
            <Button size="sm" variant="ghost" onClick={openAccountCloudShareSettings}>{t('openCloudShareSettings')}</Button>
          </div>
          <div className={css.row}>
            <div className={css.info}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                {t('crossAccountToggle')}
                <InfoTip subject={t('crossAccountToggle')} content={t('crossAccountHintInfo')} />
              </span>
            </div>
            <Button size="sm" variant="outline" disabled={busy || (loadFailed && !crossAccountEnabled)} loading={pending === 'set-cross-account'}
              onClick={() => { void run({ action: 'set-cross-account', enabled: !crossAccountEnabled }) }}>
              {crossAccountEnabled ? t('crossAccountDisable') : t('crossAccountEnable')}
            </Button>
          </div>
          {!loadFailed && snapshot.devices.length === 0 && <p className={css.meta}>{t('noComputers')}</p>}
          {snapshot.devices.map(device => {
            const ownerLabel = device.ownership === 'shared'
              ? formatPeerLabel(device.ownerName, device.ownerUsername, device.ownerUserId)
              : ''
            return (
              <div key={device.id} className={css.row}>
                <div className={css.info}>
                  <span title={device.name}>{device.name}</span>
                  <span className={css.meta}>
                    {ownerLabel && t('sharedBy', { owner: ownerLabel }) + ' · '}
                    {device.platform} · {device.id.slice(-4)} · {device.online ? t('devicesOnline') : t('computerOffline')}
                  </span>
                </div>
                {device.connected ? (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => { void run({ action: 'disconnect', deviceId: device.id }) }}>{t('disconnectRemote')}</Button>
                ) : (
                  <Button size="sm" variant="outline" disabled={busy || !device.available || loadFailed} loading={pending === device.id}
                    onClick={() => { void run({ action: 'connect', deviceId: device.id }) }}>{device.online && !device.available ? t('notShared') : t('connectRemote')}</Button>
                )}
              </div>
            )
          })}
          <div className={css.row}>
            <span className={css.meta}>{t('peerAccess')}</span>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setPeerPanelOpen(open => !open) }}>
              {peerPanelOpen ? t('peerAccessHide') : t('peerAccessShow')}
            </Button>
          </div>
          {peerPanelOpen && (
            <PeerAccessDrawer t={t} access={access} busy={busy} pending={pending} onAction={run} />
          )}
        </>
      ) : !loadFailed && <p className={css.meta}>{t('loginRemoteHint')}</p>}
      {(failed || loadFailed) && <p className={css.meta} role="alert">{t('accountRemoteFailed')}</p>}
    </section>
  )
}
