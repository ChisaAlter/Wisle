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
  Switch,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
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

const CAPABILITY_COPY: Record<string, { title: MarketLocaleKey; desc: MarketLocaleKey }> = {
  confirm: { title: 'capConfirmTitle', desc: 'capConfirmDesc' },
  'html-preview': { title: 'capHtmlPreviewTitle', desc: 'capHtmlPreviewDesc' },
  'show-secret': { title: 'capShowSecretTitle', desc: 'capShowSecretDesc' },
  'state-read': { title: 'capStateReadTitle', desc: 'capStateReadDesc' },
  'project-read': { title: 'capProjectReadTitle', desc: 'capProjectReadDesc' },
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

function usePluginCapabilityInfo(
  pluginId: string | null,
  getPluginCapabilities: PluginDesktopDetailInjected['getPluginCapabilities'],
): {
  info: PluginCapabilityInfo | null
  setInfo: (next: PluginCapabilityInfo | null) => void
} {
  const [info, setInfo] = useState<PluginCapabilityInfo | null>(null)
  useEffect(() => {
    if (!pluginId) {
      setInfo(null)
      return
    }
    let live = true
    void getPluginCapabilities(pluginId).then((result) => {
      if (live && result.ok) setInfo(result)
    }).catch(() => {
      if (live) setInfo(null)
    })
    return () => { live = false }
  }, [pluginId, getPluginCapabilities])
  return { info, setInfo }
}

/**
 * Head action button (`Reload plugin`) for local dev / third-party bundles.
 */
export function PluginDetailActions({
  subject,
  t,
  getPluginCapabilities,
  reloadPlugin,
}: DetailActionsProps): ReactNode {
  const pluginId = subject.kind === 'bundle' && subject.pkg.installed && !subject.pkg.official
    ? subject.pkg.name
    : null
  const { info } = usePluginCapabilityInfo(pluginId, getPluginCapabilities)
  const [reloading, setReloading] = useState(false)

  if (!pluginId || !info) return null
  if (!info.isLocalDev && info.declaredCapabilities.length === 0 && !info.desktopApiVersion) return null

  const onReload = async () => {
    setReloading(true)
    try {
      await reloadPlugin(pluginId)
    } finally {
      setReloading(false)
    }
  }

  return (
    <Button
      size="sm"
      variant="outline"
      icon={<IconRefreshOutline16 />}
      loading={reloading}
      disabled={reloading}
      onClick={() => { void onReload() }}
    >
      {reloading ? t('reloadingPlugin') : t('reloadPlugin')}
    </Button>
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
  reloadHarness,
}: DetailSectionProps): ReactNode {
  const pluginId = subject.kind === 'bundle' && subject.pkg.installed && !subject.pkg.official
    ? subject.pkg.name
    : null
  const { info, setInfo } = usePluginCapabilityInfo(pluginId, getPluginCapabilities)
  const [busyCap, setBusyCap] = useState<string | null>(null)
  const [reloadingHarness, setReloadingHarness] = useState(false)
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

  const handleReloadHarness = useCallback(async () => {
    setReloadingHarness(true)
    setError(null)
    try {
      const res = await reloadHarness()
      if (!res.ok) setError(res.error || t('harnessDown'))
    } catch {
      setError(t('harnessDown'))
    } finally {
      setReloadingHarness(false)
    }
  }, [reloadHarness, t])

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
          <Button
            size="sm"
            variant="outline"
            loading={reloadingHarness}
            disabled={reloadingHarness}
            onClick={() => { void handleReloadHarness() }}
          >
            {reloadingHarness ? t('reloadingHarness') : t('reloadHarness')}
          </Button>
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
              const desc = copy ? t(copy.desc) : ''
              const granted = info.grantedCapabilities.includes(cap)
              return (
                <div key={cap} className={css.capRow} data-capability={cap}>
                  <div className={css.capCopy}>
                    <span className={css.capTitle}>{title}</span>
                    {desc ? <span className={css.capDesc}>{desc}</span> : null}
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
