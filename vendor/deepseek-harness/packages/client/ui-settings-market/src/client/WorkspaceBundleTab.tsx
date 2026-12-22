/**
 * Workspace Bundle tab + Export Bundle & Import from IDE modals for Settings Market.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Button,
  IconRefreshOutline16,
  IconWarningOutline16,
  Input,
  Modal,
  SettingsGroup,
  StateDot,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { MarketLocaleKey } from './locales.ts'
import type {
  IdeImportApplyResult,
  IdeImportScanResult,
  WorkspaceBundleApplyOptions,
  WorkspaceBundleApplyResult,
  WorkspaceBundleExportResult,
  WorkspaceBundleInspectResult,
} from './desktop-shell.ts'
import css from './MarketSection.module.css'

type Translate = (key: MarketLocaleKey, vars?: Record<string, string | number>) => string

export interface WorkspaceBundleTabProps {
  t: Translate
  inspectWorkspaceBundle?: ((options?: { projectRoot?: string }) => Promise<WorkspaceBundleInspectResult>) | undefined
  applyWorkspaceBundle?: ((options: WorkspaceBundleApplyOptions) => Promise<WorkspaceBundleApplyResult>) | undefined
  onOpenExport: () => void
  onNotify: (notice: { kind: 'ok' | 'error'; text: string }) => void
  onPluginsChanged: () => void
}

export function WorkspaceBundleTab({
  t,
  inspectWorkspaceBundle,
  applyWorkspaceBundle,
  onOpenExport,
  onNotify,
  onPluginsChanged,
}: WorkspaceBundleTabProps): ReactNode {
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [bundle, setBundle] = useState<WorkspaceBundleInspectResult | null>(null)
  const [selectedPlugins, setSelectedPlugins] = useState<ReadonlySet<string>>(new Set())
  const [selectedSkills, setSelectedSkills] = useState<ReadonlySet<string>>(new Set())
  const [selectedMcp, setSelectedMcp] = useState<ReadonlySet<string>>(new Set())
  const [envValues, setEnvValues] = useState<Record<string, string>>({})
  const [previewOpen, setPreviewOpen] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [applying, setApplying] = useState(false)
  const [lastResult, setLastResult] = useState<WorkspaceBundleApplyResult | null>(null)

  const loadBundle = useCallback(async () => {
    if (!inspectWorkspaceBundle) {
      setLoading(false)
      setBundle(null)
      return
    }
    setLoading(true)
    setError(null)
    try {
      const res = await inspectWorkspaceBundle()
      setBundle(res)
      if (!res.ok && res.exists) {
        setError(res.error ?? 'invalid-bundle')
      }
      setSelectedPlugins(new Set(res.plugins.filter(p => p.valid && p.status === 'missing').map(p => p.name)))
      setSelectedSkills(new Set(res.skills.filter(s => s.valid && s.status === 'missing').map(s => s.id)))
      setSelectedMcp(new Set(res.mcpServers.filter(m => m.valid && m.status === 'missing').map(m => m.id)))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [inspectWorkspaceBundle])

  useEffect(() => {
    void loadBundle()
  }, [loadBundle])

  const selectedCount = selectedPlugins.size + selectedSkills.size + selectedMcp.size

  const toggleSet = (setter: React.Dispatch<React.SetStateAction<ReadonlySet<string>>>, key: string): void => {
    setter((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const handleConfirmApply = async (): Promise<void> => {
    if (!applyWorkspaceBundle || applying || selectedCount === 0) return
    setConfirmOpen(false)
    setApplying(true)
    setLastResult(null)
    try {
      const res = await applyWorkspaceBundle({
        confirmed: true,
        selectedPlugins: [...selectedPlugins],
        selectedSkills: [...selectedSkills],
        selectedMcpServers: [...selectedMcp],
        envValues,
      })
      setLastResult(res)
      if (res.ok) {
        onNotify({ kind: 'ok', text: t('bundleApplySuccess') })
      } else {
        onNotify({ kind: 'error', text: t('bundleApplyFailed', { message: res.error ?? '' }) })
      }
      if (res.needsRestart) {
        onPluginsChanged()
      }
      await loadBundle()
    } catch (err) {
      onNotify({
        kind: 'error',
        text: t('bundleApplyFailed', { message: err instanceof Error ? err.message : String(err) }),
      })
    } finally {
      setApplying(false)
    }
  }

  if (loading) {
    return (
      <SettingsGroup>
        <div className={css.loadingCard} role="status" aria-live="polite" aria-busy="true">
          <StateDot state="ongoing" size={16} />
          <span className={css.loadingText}>{t('bundleLoading')}</span>
        </div>
      </SettingsGroup>
    )
  }

  if (error) {
    return (
      <SettingsGroup>
        <div className={css.errorCard} role="alert">
          <span className={css.errorIcon} aria-hidden="true"><IconWarningOutline16 /></span>
          <p className={css.errorMessage}>{t('bundleLoadFailed', { message: error })}</p>
          <Button variant="outline" size="sm" shape="pill" onClick={() => { void loadBundle() }}>{t('retry')}</Button>
        </div>
      </SettingsGroup>
    )
  }

  if (!bundle || !bundle.exists) {
    return (
      <SettingsGroup>
        <div className={css.bundleEmpty}>
          <h3 className={css.bundleEmptyTitle}>{t('bundleEmptyTitle')}</h3>
          <p className={css.bundleEmptyDesc}>{t('bundleEmptyDesc')}</p>
          <Button variant="primary" size="sm" shape="pill" onClick={onOpenExport}>
            {t('bundleCreateFromInstalled')}
          </Button>
        </div>
      </SettingsGroup>
    )
  }

  return (
    <div id="market-panel-bundle" role="tabpanel" aria-labelledby="market-tab-bundle" className={css.bundleWrap}>
      <div className={css.bundleSourceBar}>
        <div className={css.bundleSourceMeta}>
          <code className={css.bundlePathCode}>{bundle.bundleRelPath ?? '.dsh/bundle.yaml'}</code>
          {bundle.projectName ? <Tag>{bundle.projectName}</Tag> : null}
          <span className={css.bundleSummaryText}>
            {t('bundleDeclaredSummary', {
              total: bundle.summary.total,
              missing: bundle.summary.missing,
            })}
          </span>
        </div>
        <Button
          size="sm"
          variant="ghost"
          icon={<IconRefreshOutline16 />}
          aria-label={t('refresh')}
          disabled={applying}
          onClick={() => { void loadBundle() }}
        />
      </div>

      <div className={css.bundleGrid}>
        <div className={css.bundleLeft}>
          <SettingsGroup title={t('bundlePluginsTitle', { count: bundle.plugins.length })}>
            {bundle.plugins.map(plugin => (
              <label key={plugin.name} className={css.bundleRow}>
                <input
                  type="checkbox"
                  disabled={!plugin.valid || applying}
                  checked={selectedPlugins.has(plugin.name)}
                  onChange={() => { toggleSet(setSelectedPlugins, plugin.name) }}
                />
                <div className={css.bundleRowMain}>
                  <span className={css.bundleRowTitle}>{plugin.name}</span>
                  <code className={css.bundleRowSub}>{plugin.reinstallSpec ?? plugin.spec}</code>
                </div>
                <span className={!plugin.valid ? css.badgeInvalid : plugin.status === 'installed' ? css.badgeInstalled : css.badgeMissing}>
                  {!plugin.valid
                    ? t('bundleStatusInvalid')
                    : plugin.status === 'installed'
                      ? t('bundleStatusInstalled')
                      : t('bundleStatusMissing')}
                </span>
              </label>
            ))}
          </SettingsGroup>

          <SettingsGroup title={t('bundleSkillsTitle', { count: bundle.skills.length })}>
            {bundle.skills.map(skill => (
              <label key={skill.id} className={css.bundleRow}>
                <input
                  type="checkbox"
                  disabled={!skill.valid || applying}
                  checked={selectedSkills.has(skill.id)}
                  onChange={() => { toggleSet(setSelectedSkills, skill.id) }}
                />
                <div className={css.bundleRowMain}>
                  <span className={css.bundleRowTitle}>{skill.name}</span>
                  <code className={css.bundleRowSub}>{skill.source}</code>
                </div>
                <span className={!skill.valid ? css.badgeInvalid : skill.status === 'installed' ? css.badgeInstalled : css.badgeMissing}>
                  {!skill.valid
                    ? t('bundleStatusInvalid')
                    : skill.status === 'installed'
                      ? t('bundleStatusInstalled')
                      : t('bundleStatusMissing')}
                </span>
              </label>
            ))}
          </SettingsGroup>

          <SettingsGroup title={t('bundleMcpTitle', { count: bundle.mcpServers.length })}>
            {bundle.mcpServers.map(server => (
              <label key={server.id} className={css.bundleRow}>
                <input
                  type="checkbox"
                  disabled={!server.valid || applying}
                  checked={selectedMcp.has(server.id)}
                  onChange={() => { toggleSet(setSelectedMcp, server.id) }}
                />
                <div className={css.bundleRowMain}>
                  <div className={css.bundleRowHead}>
                    <span className={css.bundleRowTitle}>{server.name}</span>
                    <Tag>{server.transport}</Tag>
                  </div>
                  <code className={css.bundleRowSub}>{server.endpoint}</code>
                </div>
                <span className={!server.valid ? css.badgeInvalid : server.status === 'installed' ? css.badgeInstalled : css.badgeMissing}>
                  {!server.valid
                    ? t('bundleStatusInvalid')
                    : server.status === 'installed'
                      ? t('bundleStatusInstalled')
                      : t('bundleStatusMissing')}
                </span>
              </label>
            ))}
          </SettingsGroup>
        </div>

        <aside className={css.bundleRight}>
          <div className={css.bundleApplyCard}>
            <h3 className={css.bundleApplyTitle}>{t('bundleApplyTitle')}</h3>
            <div className={css.bundleWarningBox} role="note">
              <span className={css.bundleWarningIcon} aria-hidden="true"><IconWarningOutline16 /></span>
              <p className={css.bundleWarningText}>{t('bundleApplyWarning')}</p>
            </div>

            {bundle.requiredEnvVars.length > 0 ? (
              <div className={css.bundleEnvSection}>
                <h4 className={css.bundleEnvTitle}>{t('bundleEnvTitle')}</h4>
                {bundle.requiredEnvVars.map(envVar => {
                  const hasValue = envVar.isSet || Boolean(envValues[envVar.name]?.trim())
                  return (
                    <div key={envVar.name} className={css.bundleEnvField}>
                      <div className={css.bundleEnvHeader}>
                        <code className={css.bundleEnvName}>{envVar.name}</code>
                        <span className={hasValue ? css.badgeInstalled : css.badgeRequired}>
                          {hasValue ? t('bundleEnvSet') : t('bundleEnvRequired')}
                        </span>
                      </div>
                      <Input
                        type="password"
                        value={envValues[envVar.name] ?? ''}
                        placeholder={t('bundleEnvPlaceholder')}
                        aria-label={envVar.name}
                        onChange={(event) => {
                          const val = event.target.value
                          setEnvValues(prev => ({ ...prev, [envVar.name]: val }))
                        }}
                      />
                    </div>
                  )
                })}
              </div>
            ) : null}

            <div className={css.bundleApplyActions}>
              <Button
                variant="primary"
                shape="pill"
                disabled={applying || selectedCount === 0}
                loading={applying}
                onClick={() => { setConfirmOpen(true) }}
              >
                {applying
                  ? t('bundleInstalling')
                  : t('bundleInstallBtn', { count: selectedCount })}
              </Button>
              <Button
                variant="outline"
                shape="pill"
                onClick={() => { setPreviewOpen(true) }}
              >
                {t('bundlePreviewYaml')}
              </Button>
            </div>

            {lastResult ? (
              <div className={css.bundleResultList}>
                {[
                  ...lastResult.plugins.map(p => ({ id: p.name, status: p.status, error: p.error })),
                  ...lastResult.skills.map(s => ({ id: s.id, status: s.status, error: s.error })),
                  ...lastResult.mcpServers.map(m => ({ id: m.id, status: m.status, error: m.error })),
                ].map(item => (
                  <div key={item.id} className={css.bundleResultRow}>
                    <code>{item.id}</code>
                    <span>{item.status}{item.error ? `: ${item.error}` : ''}</span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </aside>
      </div>

      <Modal
        open={confirmOpen}
        title={t('bundleConfirmTitle')}
        closeLabel={t('close')}
        onClose={() => { setConfirmOpen(false) }}
        footer={(
          <>
            <Button size="sm" variant="ghost" onClick={() => { setConfirmOpen(false) }}>{t('allowBuildsCancel')}</Button>
            <Button size="sm" variant="primary" onClick={() => { void handleConfirmApply() }}>{t('confirmAction')}</Button>
          </>
        )}
      >
        <p className={css.detailsCopy}>{t('bundleConfirmBody')}</p>
      </Modal>

      <Modal
        open={previewOpen}
        title={t('bundlePreviewTitle')}
        closeLabel={t('close')}
        onClose={() => { setPreviewOpen(false) }}
        footer={<Button size="sm" variant="outline" onClick={() => { setPreviewOpen(false) }}>{t('close')}</Button>}
      >
        <pre className={css.bundleYamlPre}>{bundle.rawYaml}</pre>
      </Modal>
    </div>
  )
}

export interface ExportBundleModalProps {
  open: boolean
  t: Translate
  exportWorkspaceBundle?: ((options?: { projectRoot?: string; name?: string; write?: boolean }) => Promise<WorkspaceBundleExportResult>) | undefined
  onClose: () => void
  onWritten: () => void
  onNotify: (notice: { kind: 'ok' | 'error'; text: string }) => void
}

export function ExportBundleModal({
  open,
  t,
  exportWorkspaceBundle,
  onClose,
  onWritten,
  onNotify,
}: ExportBundleModalProps): ReactNode {
  const [yamlText, setYamlText] = useState('')
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [writing, setWriting] = useState(false)

  useEffect(() => {
    if (!open || !exportWorkspaceBundle) return
    let active = true
    setPreviewError(null)
    setYamlText('')
    setLoading(true)
    void exportWorkspaceBundle({ write: false }).then((res) => {
      if (!active) return
      if (res.ok) setYamlText(res.yaml)
      else setPreviewError(res.error ?? '')
    }).catch(() => {
      if (active) setPreviewError('')
    }).finally(() => {
      if (active) setLoading(false)
    })
    return () => { active = false }
  }, [open, exportWorkspaceBundle])

  const handleWrite = async (): Promise<void> => {
    if (!exportWorkspaceBundle || writing) return
    setWriting(true)
    try {
      const res = await exportWorkspaceBundle({ write: true })
      if (res.ok) {
        onNotify({ kind: 'ok', text: t('bundleExportWritten') })
        onWritten()
        onClose()
      } else {
        onNotify({ kind: 'error', text: res.error ?? t('operationFailed') })
      }
    } finally {
      setWriting(false)
    }
  }

  const handleCopy = (): void => {
    if (!yamlText || typeof navigator === 'undefined' || !navigator.clipboard) return
    void navigator.clipboard.writeText(yamlText).then(() => {
      onNotify({ kind: 'ok', text: t('bundleExportCopied') })
    })
  }

  return (
    <Modal
      open={open}
      title={t('bundleExportTitle')}
      description={t('bundleExportDesc')}
      closeLabel={t('close')}
      onClose={onClose}
      footer={(
        <>
          <Button size="sm" variant="ghost" onClick={onClose}>{t('allowBuildsCancel')}</Button>
          <Button size="sm" variant="outline" disabled={!yamlText} onClick={handleCopy}>{t('bundleExportCopy')}</Button>
          <Button size="sm" variant="primary" loading={writing} disabled={loading || writing || !yamlText} onClick={() => { void handleWrite() }}>
            {t('bundleExportWrite')}
          </Button>
        </>
      )}
    >
      {previewError !== null
        ? <p role="alert" className={css.detailsCopy}>{previewError || t('operationFailed')}</p>
        : <pre className={css.bundleYamlPre}>{loading ? t('bundleLoading') : yamlText}</pre>}
    </Modal>
  )
}

export interface IdeImportModalProps {
  open: boolean
  t: Translate
  scanIdeImport?: ((options?: { sourcePreset?: string }) => Promise<IdeImportScanResult>) | undefined
  applyIdeImport?: ((options: { sourcePreset?: string; confirmed?: boolean; selectedMcpIds?: string[]; selectedSkillIds?: string[]; overwrite?: boolean }) => Promise<IdeImportApplyResult>) | undefined
  onClose: () => void
  onNotify: (notice: { kind: 'ok' | 'error'; text: string }) => void
}

export function IdeImportModal({
  open,
  t,
  scanIdeImport,
  applyIdeImport,
  onClose,
  onNotify,
}: IdeImportModalProps): ReactNode {
  const [preset, setPreset] = useState<'cursor' | 'claude' | 'vscode'>('cursor')
  const [scan, setScan] = useState<IdeImportScanResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [applying, setApplying] = useState(false)
  const [selectedMcp, setSelectedMcp] = useState<ReadonlySet<string>>(new Set())
  const [selectedSkills, setSelectedSkills] = useState<ReadonlySet<string>>(new Set())
  const [overwrite, setOverwrite] = useState(false)
  const scanId = useRef(0)
  const [scanFailed, setScanFailed] = useState(false)

  const runScan = useCallback(async (target: 'cursor' | 'claude' | 'vscode') => {
    if (!scanIdeImport) return
    const id = ++scanId.current
    setScanFailed(false)
    setScan(null)
    setSelectedMcp(new Set())
    setSelectedSkills(new Set())
    setOverwrite(false)
    setLoading(true)
    try {
      const res = await scanIdeImport({ sourcePreset: target })
      if (id !== scanId.current) return
      setScan(res)
      setSelectedMcp(new Set((res.mcp ?? []).filter(m => !m.conflict).map(m => m.id)))
      setSelectedSkills(new Set((res.skills ?? []).filter(s => !s.conflict).map(s => s.id)))
    } catch {
      if (id === scanId.current) setScanFailed(true)
    } finally {
      if (id === scanId.current) setLoading(false)
    }
  }, [scanIdeImport])

  useEffect(() => {
    if (open) void runScan(preset)
    return () => { scanId.current += 1 }
  }, [open, preset, runScan])

  const selectedCount = selectedMcp.size + selectedSkills.size

  const handleImport = async (): Promise<void> => {
    if (!applyIdeImport || applying || loading || selectedCount === 0) return
    setApplying(true)
    try {
      const res = await applyIdeImport({
        sourcePreset: preset,
        confirmed: true,
        selectedMcpIds: [...selectedMcp],
        selectedSkillIds: [...selectedSkills],
        overwrite,
      })
      if (res.ok) {
        onNotify({ kind: 'ok', text: t('bundleIdeDone') })
        onClose()
      } else {
        onNotify({ kind: 'error', text: res.error ?? t('operationFailed') })
      }
    } catch {
      onNotify({ kind: 'error', text: t('operationFailed') })
    } finally {
      setApplying(false)
    }
  }

  return (
    <Modal
      open={open}
      title={t('bundleIdeTitle')}
      description={t('bundleIdeDesc')}
      closeLabel={t('close')}
      onClose={() => { if (!applying) onClose() }}
      footer={(
        <>
          <Button size="sm" variant="ghost" disabled={applying} onClick={onClose}>{t('allowBuildsCancel')}</Button>
          <Button
            size="sm"
            variant="primary"
            disabled={applying || loading || selectedCount === 0}
            loading={applying}
            onClick={() => { void handleImport() }}
          >
            {t('bundleIdeImportBtn', { count: selectedCount })}
          </Button>
        </>
      )}
    >
      <div className={css.ideModalBody}>
        <div className={css.idePresetRow}>
          {(['cursor', 'claude', 'vscode'] as const).map(id => (
            <Button
              key={id}
              size="sm"
              shape="pill"
              variant={preset === id ? 'primary' : 'outline'}
              disabled={applying}
              onClick={() => { setPreset(id) }}
            >
              {id === 'cursor' ? 'Cursor' : id === 'claude' ? 'Claude' : 'VS Code'}
            </Button>
          ))}
          <Button size="sm" variant="ghost" disabled={loading || applying} onClick={() => { void runScan(preset) }}>
            {t('bundleIdeScan')}
          </Button>
        </div>

        {loading ? (
          <div className={css.loadingCard}>
            <StateDot state="ongoing" size={16} />
            <span className={css.loadingText}>{t('bundleLoading')}</span>
          </div>
        ) : scanFailed ? (
          <p role="alert" className={css.detailsCopy}>{t('operationFailed')}</p>
        ) : (!scan || (scan.mcp.length === 0 && scan.skills.length === 0)) ? (
          <p className={css.detailsCopy}>{t('bundleIdeEmpty')}</p>
        ) : (
          <div className={css.ideList}>
            {scan.mcp.map(row => (
              <label key={`mcp:${row.id}`} className={css.bundleRow}>
                <input
                  type="checkbox"
                  checked={selectedMcp.has(row.id)}
                  disabled={applying || (row.conflict === true && !overwrite)}
                  onChange={() => {
                    setSelectedMcp((prev) => {
                      const next = new Set(prev)
                      if (next.has(row.id)) next.delete(row.id)
                      else next.add(row.id)
                      return next
                    })
                  }}
                />
                <div className={css.bundleRowMain}>
                  <div className={css.bundleRowHead}>
                    <span className={css.bundleRowTitle}>{row.name}</span>
                    {row.conflict ? <Tag>{t('bundleIdeConflict')}</Tag> : null}
                    {row.hasSecrets ? <Tag>{t('bundleIdeSecretsMasked')}</Tag> : null}
                  </div>
                  <code className={css.bundleRowSub}>{row.endpoint}</code>
                </div>
              </label>
            ))}
            {scan.skills.map(row => (
              <label key={`skill:${row.id}`} className={css.bundleRow}>
                <input
                  type="checkbox"
                  checked={selectedSkills.has(row.id)}
                  disabled={applying || (row.conflict === true && !overwrite)}
                  onChange={() => {
                    setSelectedSkills((prev) => {
                      const next = new Set(prev)
                      if (next.has(row.id)) next.delete(row.id)
                      else next.add(row.id)
                      return next
                    })
                  }}
                />
                <div className={css.bundleRowMain}>
                  <span className={css.bundleRowTitle}>{row.displayName ?? row.name}</span>
                  {row.conflict ? <Tag>{t('bundleIdeConflict')}</Tag> : null}
                </div>
              </label>
            ))}
          </div>
        )}

        <label className={css.ideOverwriteRow}>
          <input type="checkbox" disabled={loading || applying} checked={overwrite} onChange={(e) => {
            setOverwrite(e.target.checked)
            if (!e.target.checked && scan) {
              setSelectedMcp(new Set(scan.mcp.filter(row => !row.conflict && selectedMcp.has(row.id)).map(row => row.id)))
              setSelectedSkills(new Set(scan.skills.filter(row => !row.conflict && selectedSkills.has(row.id)).map(row => row.id)))
            }
          }} />
          <span>{t('bundleIdeOverwrite')}</span>
        </label>
      </div>
    </Modal>
  )
}
