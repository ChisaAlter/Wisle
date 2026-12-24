/**
 * Desktop plugin detail contributions for `plugins.detail.actions`,
 * `plugins.detail.badge`, and `plugins.detail.section`.
 *
 * Displays verified Desktop API compatibility, Local Dev status, per-plugin
 * dev reload, live capability toggles (default-deny), and declared tool
 * side-effect policies.
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import {
  Button,
  IconInfoOutline16,
  IconRefreshOutline16,
  InfoTip,
  Switch,
  Tag,
  Toast,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { PluginCapabilityInfo, PluginOpResult } from './desktop-shell.ts'
import type { MarketLocaleKey } from './locales.ts'
import css from './PluginDesktopDetail.module.css'

/** Registration-side callbacks for the plugin detail slots. */
export interface PluginDesktopDetailInjected {
  getPluginCapabilities: (pluginId: string) => Promise<PluginCapabilityInfo>
  setPluginCapability: (pluginId: string, capability: string, granted: boolean) => Promise<PluginCapabilityInfo>
  reloadPlugin: (pluginId: string) => Promise<PluginOpResult>
  reloadHarness: () => Promise<PluginOpResult>
}

type DetailActionsProps =
  PropsRuntime<'plugins.detail.actions'>
  & PropsLocale<'settings.market'>
  & InjectFace<PluginDesktopDetailInjected>

type DetailBadgesProps =
  PropsRuntime<'plugins.detail.badge'>
  & PropsLocale<'settings.market'>
  & InjectFace<PluginDesktopDetailInjected>

type DetailSectionProps =
  PropsRuntime<'plugins.detail.section'>
  & PropsLocale<'settings.market'>
  & InjectFace<PluginDesktopDetailInjected>

const CAPABILITY_COPY: Record<string, { title: MarketLocaleKey; desc: MarketLocaleKey; info: MarketLocaleKey }> = {
  confirm: { title: 'capConfirmTitle', desc: 'capConfirmDesc', info: 'capConfirmDescInfo' },
  'html-preview': { title: 'capHtmlPreviewTitle', desc: 'capHtmlPreviewDesc', info: 'capHtmlPreviewDescInfo' },
  'show-secret': { title: 'capShowSecretTitle', desc: 'capShowSecretDesc', info: 'capShowSecretDescInfo' },
  'state-read': { title: 'capStateReadTitle', desc: 'capStateReadDesc', info: 'capStateReadDescInfo' },
  'project-read': { title: 'capProjectReadTitle', desc: 'capProjectReadDesc', info: 'capProjectReadDescInfo' },
}

const RISK_COPY: Record<string, MarketLocaleKey> = {
  read: 'riskRead',
  local: 'riskLocal',
  external: 'riskExternal',
  destructive: 'riskDestructive',
  code: 'riskCode',
}

interface ToolEffectRow {
  tool: string
  action: string
  risk: string
  rememberable: boolean
}

function flattenToolEffects(toolEffects: Record<string, unknown>): ToolEffectRow[] {
  const rows: ToolEffectRow[] = []
  for (const [tool, value] of Object.entries(toolEffects)) {
    if (typeof value === 'string') {
      rows.push({
        tool,
        action: '*',
        risk: value,
        rememberable: value !== 'destructive' && value !== 'code',
      })
    } else if (value && typeof value === 'object') {
      const entry = value as Record<string, unknown>
      if (entry.actions && typeof entry.actions === 'object') {
        for (const [action, rawAction] of Object.entries(entry.actions as Record<string, unknown>)) {
          const level = typeof rawAction === 'string'
            ? rawAction
            : typeof (rawAction as { level?: unknown })?.level === 'string'
              ? String((rawAction as { level: string }).level)
              : typeof entry.level === 'string'
                ? entry.level
                : 'code'
          rows.push({
            tool,
            action,
            risk: level,
            rememberable: level !== 'destructive' && level !== 'code',
          })
        }
      } else if (typeof entry.level === 'string') {
        rows.push({
          tool,
          action: '*',
          risk: entry.level,
          rememberable: entry.level !== 'destructive' && entry.level !== 'code',
        })
      } else {
        for (const [action, level] of Object.entries(entry)) {
          if (typeof level === 'string') {
            rows.push({
              tool,
              action,
              risk: level,
              rememberable: level !== 'destructive' && level !== 'code',
            })
          }
        }
      }
    }
  }
  return rows
}

type CapabilityListener = (info: PluginCapabilityInfo | null) => void

interface CapabilityStoreEntry {
  info: PluginCapabilityInfo | null
  inflight: Promise<void> | null
  loaded: boolean
  version: number
  listeners: Set<CapabilityListener>
}

const capabilityStore = new Map<string, CapabilityStoreEntry>()

function getOrCreateCapabilityEntry(pluginId: string): CapabilityStoreEntry {
  let entry = capabilityStore.get(pluginId)
  if (!entry) {
    entry = {
      info: null,
      inflight: null,
      loaded: false,
      version: 0,
      listeners: new Set(),
    }
    capabilityStore.set(pluginId, entry)
  }
  return entry
}

function notifyCapabilityEntry(entry: CapabilityStoreEntry): void {
  for (const listener of entry.listeners) {
    listener(entry.info)
  }
}

function updateSharedPluginCapabilityInfo(pluginId: string, next: PluginCapabilityInfo | null): void {
  const entry = capabilityStore.get(pluginId)
  if (!entry) return
  entry.version += 1
  entry.info = next
  entry.loaded = true
  notifyCapabilityEntry(entry)
}

function fetchSharedPluginCapabilityInfo(
  pluginId: string,
  getPluginCapabilities: PluginDesktopDetailInjected['getPluginCapabilities'],
  force = false,
): void {
  const entry = getOrCreateCapabilityEntry(pluginId)
  if (!force && (entry.inflight || entry.loaded)) return
  const readVersion = entry.version
  const pending = Promise.resolve()
    .then(() => getPluginCapabilities(pluginId))
    .then((result) => {
      if (capabilityStore.get(pluginId) !== entry) return
      if (entry.version !== readVersion) return
      entry.loaded = true
      entry.info = result && result.ok ? result : null
      notifyCapabilityEntry(entry)
    })
    .catch(() => {
      if (capabilityStore.get(pluginId) !== entry) return
      if (entry.version !== readVersion) return
      entry.loaded = true
      entry.info = null
      notifyCapabilityEntry(entry)
    })
    .finally(() => {
      if (entry.inflight === pending) {
        entry.inflight = null
      }
    })
  entry.inflight = pending
}

/** Clear the module-level plugin capability store (intended for tests). */
export function resetPluginCapabilityStore(): void {
  capabilityStore.clear()
}

function usePluginCapabilityInfo(
  pluginId: string | null,
  getPluginCapabilities: PluginDesktopDetailInjected['getPluginCapabilities'],
): {
  info: PluginCapabilityInfo | null
  setInfo: (next: PluginCapabilityInfo | null) => void
  refresh: () => void
} {
  const [info, setLocalInfo] = useState<PluginCapabilityInfo | null>(() => (
    pluginId ? (capabilityStore.get(pluginId)?.info ?? null) : null
  ))

  useEffect(() => {
    if (!pluginId) {
      setLocalInfo(null)
      return
    }
    const entry = getOrCreateCapabilityEntry(pluginId)
    const listener: CapabilityListener = (next) => {
      setLocalInfo(next)
    }
    entry.listeners.add(listener)
    setLocalInfo(entry.info)
    fetchSharedPluginCapabilityInfo(pluginId, getPluginCapabilities)
    return () => {
      entry.listeners.delete(listener)
      if (entry.listeners.size === 0 && capabilityStore.get(pluginId) === entry) {
        capabilityStore.delete(pluginId)
      }
    }
  }, [pluginId, getPluginCapabilities])

  const setInfo = useCallback((next: PluginCapabilityInfo | null) => {
    if (!pluginId) {
      setLocalInfo(next)
      return
    }
    updateSharedPluginCapabilityInfo(pluginId, next)
  }, [pluginId])

  const refresh = useCallback(() => {
    if (!pluginId) return
    fetchSharedPluginCapabilityInfo(pluginId, getPluginCapabilities, true)
  }, [pluginId, getPluginCapabilities])

  return { info, setInfo, refresh }
}

type ReloadNotice = { kind: 'ok' | 'error'; text: string; seq: number } | null

/**
 * Refresh the desktop manifest separately from the protected DSH restart.
 */
export function PluginDetailActions({
  subject,
  t,
  getPluginCapabilities,
  reloadPlugin,
  reloadHarness,
}: DetailActionsProps): ReactNode {
  const pluginId = subject.kind === 'bundle' && subject.pkg.installed && !subject.pkg.official
    ? subject.pkg.name
    : null
  const { info, setInfo, refresh } = usePluginCapabilityInfo(pluginId, getPluginCapabilities)
  const [reloading, setReloading] = useState<'manifest' | 'restart' | null>(null)
  const [notice, setNotice] = useState<ReloadNotice>(null)

  const toast = notice ? (
    <Toast
      key={notice.seq}
      text={notice.text}
      tone={notice.kind === 'ok' ? 'success' : 'error'}
      holdMs={notice.kind === 'error' ? 9000 : 3000}
      onDone={() => { setNotice(current => (current?.seq === notice.seq ? null : current)) }}
    />
  ) : null

  if (!pluginId || !info) return toast
  const hasManifest = info.isLocalDev || info.declaredCapabilities.length > 0 || Boolean(info.desktopApiVersion)

  const showNotice = (kind: 'ok' | 'error', text: string): void => {
    setNotice(current => ({ kind, text, seq: (current?.seq ?? 0) + 1 }))
  }

  const onRestart = async () => {
    setReloading('restart')
    try {
      const res = await reloadHarness()
      if (res.ok && res.harnessStarted === true) showNotice('ok', t('reloadHarnessDone'))
      else showNotice('error', res.error || t('restartNotApplied'))
    } catch (caught) {
      showNotice('error', caught instanceof Error && caught.message ? caught.message : t('restartNotApplied'))
    } finally {
      setReloading(null)
    }
  }

  const onReload = async () => {
    setReloading('manifest')
    try {
      const res = await reloadPlugin(pluginId)
      if (res?.info && res.info.ok) {
        setInfo(res.info)
      }
      if (res?.ok) {
        if (!res.info?.ok) refresh()
        showNotice('ok', t('reloadPluginDone'))
      } else {
        showNotice('error', res?.error || t('reloadPluginFailed'))
      }
    } catch (caught) {
      const message = caught instanceof Error && caught.message ? caught.message : t('reloadPluginFailed')
      showNotice('error', message)
    } finally {
      setReloading(null)
    }
  }

  return (
    <>
      {hasManifest && <Button
        size="sm"
        variant="outline"
        loading={reloading === 'manifest'}
        disabled={reloading !== null}
        onClick={() => { void onReload() }}
      >
        {reloading === 'manifest' ? t('reloadingPlugin') : t('reloadPlugin')}
      </Button>}
      <Button
        size="sm"
        variant="outline"
        icon={<IconRefreshOutline16 />}
        loading={reloading === 'restart'}
        disabled={reloading !== null}
        onClick={() => { void onRestart() }}
      >
        {reloading === 'restart' ? t('reloadingHarness') : t('reloadHarness')}
      </Button>
      {toast}
    </>
  )
}

/**
 * Title badges (`Compatible with Desktop API v1`, `Local Dev`) beside a bundle's title.
 */
export function PluginDetailBadges({
  subject,
  t,
  getPluginCapabilities,
}: DetailBadgesProps): ReactNode {
  const pluginId = subject.kind === 'bundle' && subject.pkg.installed && !subject.pkg.official
    ? subject.pkg.name
    : null
  const { info } = usePluginCapabilityInfo(pluginId, getPluginCapabilities)

  if (!pluginId || !info) return null
  const showCompat = info.compatibility === 'compatible' || info.compatibility === 'incompatible'
  if (!showCompat && !info.isLocalDev) return null

  return (
    <span className={css.badges}>
      {info.compatibility === 'compatible' ? (
        <Tag tone="success">
          {t('compatibilityBadgeVerified', { version: info.desktopApiVersion || info.hostDesktopApiVersion || '1' })}
        </Tag>
      ) : null}
      {info.compatibility === 'incompatible' ? (
        <Tag tone="danger">
          {t('compatibilityBadgeIncompatible', { declared: info.desktopApiVersion || '?' })}
        </Tag>
      ) : null}
      {info.isLocalDev ? (
        <Tag tone="warning">{t('localDevBadge')}</Tag>
      ) : null}
    </span>
  )
}

/**
 * Detail section below a bundle's content: linked-folder Reload Harness banner,
 * per-capability live toggles, and declared tool side-effect policies.
 */
export function PluginDetailSection({
  subject,
  t,
  getPluginCapabilities,
  setPluginCapability,
}: DetailSectionProps): ReactNode {
  const pluginId = subject.kind === 'bundle' && subject.pkg.installed && !subject.pkg.official
    ? subject.pkg.name
    : null
  const { info, setInfo } = usePluginCapabilityInfo(pluginId, getPluginCapabilities)
  const [busyCap, setBusyCap] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const handleToggle = useCallback(async (capability: string, next: boolean) => {
    if (!pluginId) return
    setBusyCap(capability)
    setError(null)
    try {
      const updated = await setPluginCapability(pluginId, capability, next)
      if (updated.ok) {
        setInfo(updated)
      } else {
        setError(updated.error || t('capabilityUpdateFailed'))
      }
    } catch {
      setError(t('capabilityUpdateFailed'))
    } finally {
      setBusyCap(null)
    }
  }, [pluginId, setPluginCapability, setInfo, t])

  if (!pluginId || !info) return null
  const toolRows = flattenToolEffects(info.toolEffects ?? {})
  if (!info.isLocalDev && info.declaredCapabilities.length === 0 && toolRows.length === 0) {
    return null
  }

  return (
    <div className={css.sectionWrap}>
      {info.isLocalDev ? (
        <div className={css.banner} role="status">
          <span className={css.bannerLead}>
            <IconInfoOutline16 className={css.bannerIcon} aria-hidden="true" />
            <span>{t('localChangesBanner')}</span>
          </span>
        </div>
      ) : null}

      <section className={css.block} aria-label={t('desktopCapabilities')}>
        <h3 className={css.blockTitle}>{t('desktopCapabilities')}</h3>
        {info.declaredCapabilities.length === 0 ? (
          <p className={css.capNote}>{t('desktopCapabilitiesEmpty')}</p>
        ) : (
          <div className={css.capCard}>
            {info.declaredCapabilities.map((cap) => {
              const copy = CAPABILITY_COPY[cap]
              const title = copy ? t(copy.title) : cap
              const granted = info.grantedCapabilities.includes(cap)
              return (
                <div key={cap} className={css.capRow} data-capability={cap}>
                  <div className={css.capCopy}>
                    <span className={css.capTitle}>{title}{copy ? <InfoTip subject={title} content={t(copy.info)} /> : null}</span>
                  </div>
                  <Switch
                    checked={granted}
                    label={title}
                    loading={busyCap === cap}
                    disabled={busyCap !== null && busyCap !== cap}
                    onChange={(next: boolean) => { void handleToggle(cap, next) }}
                  />
                </div>
              )
            })}
          </div>
        )}
        {error ? <p className={css.errorText} role="alert">{error}</p> : null}
        <p className={css.capNote}>{t('desktopCapabilitiesNote')}</p>
      </section>

      {toolRows.length > 0 ? (
        <section className={css.block} aria-label={t('toolEffectsHeading')}>
          <h3 className={css.blockTitle}>{t('toolEffectsHeading')}</h3>
          <div className={css.policyTableWrap}>
            <table className={css.policyTable}>
              <thead>
                <tr>
                  <th>{t('toolEffectsColTool')}</th>
                  <th>{t('toolEffectsColAction')}</th>
                  <th>{t('toolEffectsColRisk')}</th>
                  <th>{t('toolEffectsColRemember')}</th>
                </tr>
              </thead>
              <tbody>
                {toolRows.map((row) => {
                  const riskKey = RISK_COPY[row.risk]
                  const riskLabel = riskKey ? t(riskKey) : row.risk
                  const isDanger = row.risk === 'destructive' || row.risk === 'code'
                  return (
                    <tr key={`${row.tool}:${row.action}`}>
                      <td><code className={css.toolCode}>{row.tool}</code></td>
                      <td className={css.actionCell}>{row.action}</td>
                      <td className={isDanger ? css.riskDanger : undefined}>{riskLabel}</td>
                      <td className={row.rememberable ? undefined : css.rememberMuted}>
                        {t(row.rememberable ? 'rememberAllowed' : 'rememberAlwaysAsk')}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
    </div>
  )
}
