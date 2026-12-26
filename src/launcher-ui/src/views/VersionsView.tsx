import { useState } from 'react';
import { ChevronDown, CircleAlert, RotateCw, Trash } from 'kubai-icons-react/line';
import { cn, formatBytes, normalizeVersion } from '@/lib/utils';
import { useI18n } from '@/i18n';
import { useLauncher } from '@/lib/use-launcher';
import { plainReleaseNotes, type DeltaInfo, type ReleaseRow } from '@/lib/shell-api';
import { formatError } from '@/lib/errors';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@/components/ui/collapsible';
import { PhaseStepper, ProgressBar } from '@/components/ui/progress';

function findDelta(
  deltas: unknown,
  tag: string,
): DeltaInfo | null {
  if (!tag || !deltas) return null;
  if (Array.isArray(deltas)) {
    return deltas.find((d) => d && d.tag === tag) ?? null;
  }
  const obj = deltas as Record<string, unknown>;
  if (Array.isArray(obj.available)) {
    const hit = obj.available.find((d: DeltaInfo) => d && d.tag === tag);
    if (hit) return hit;
  }
  const direct = obj[tag];
  return direct && typeof direct === 'object' ? (direct as DeltaInfo) : null;
}

export function VersionsView() {
  const { locale, t } = useI18n();
  const {
    shell,
    status,
    releases,
    releasesLoading,
    refreshReleases,
    desktopIsRunning,
    isSlimPackage,
    isRuntimeMissing,
    updateCheckBusy,
    updateFailure,
    checkUpdateNow,
    updateBusy,
    updateProgress,
    updateTitle,
    updateCenterAvailable,
    installTag,
    installDelta,
    cancelRuntimeInstall,
    setActiveTab,
    notify,
  } = useLauncher();

  const [checkDoneLabel, setCheckDoneLabel] = useState<string | null>(null);
  const [openTag, setOpenTag] = useState<string | null>(null);
  const [uninstallBusy, setUninstallBusy] = useState(false);

  const installed = releases?.installed ?? status?.installed;
  const current = releases?.current;
  const running = isSlimPackage ? desktopIsRunning : Boolean(current);
  const rows = Array.isArray(releases?.releases) ? releases!.releases! : [];
  const deltas = releases?.deltas ?? status?.deltas;

  const isRowCurrent = (row: ReleaseRow) => {
    if (row.current) return true;
    const active = normalizeVersion(current || installed?.version);
    const rv = normalizeVersion(row.version || row.tag);
    return Boolean(active && rv && active === rv);
  };

  const versionLead = current || installed?.version || '';
  const leadLabel = versionLead
    ? `v${normalizeVersion(versionLead)}${installed?.runningFromSource ? ` · ${t('versions.sourceRun')}` : ''}`
    : (installed?.runningFromSource
      ? t('versions.sourceRun')
      : (installed?.registeredInstall === false ? t('versions.notInstalled') : t('versions.unknownVersion')));

  let subPath = '';
  if (installed?.installPath) {
    const sameVer = current && installed?.version && normalizeVersion(installed.version) === normalizeVersion(current);
    if (running && installed.registeredInstall && !(isSlimPackage && sameVer)) {
      subPath = t('versions.localInstalledVer', { version: normalizeVersion(installed.version), path: installed.installPath });
    } else if (running && !installed.registeredInstall) {
      subPath = t('versions.runPath', { path: installed.installPath });
    } else {
      subPath = t('versions.installPath', { path: installed.installPath });
    }
  }

  const updateRow = rows.find((r) => !isRowCurrent(r) && r.newer && r.installable)
    ?? rows.find((r) => !isRowCurrent(r) && r.newer);
  const latestIdx = rows.findIndex((r) => !r.prerelease);
  const hasKnownUpToDate = !updateRow && Boolean(current || installed?.version) && rows.length > 0;

  const handleCheck = async () => {
    const out = await checkUpdateNow();
    if (out === 'current') {
      setCheckDoneLabel(t('versions.upToDate'));
      setTimeout(() => setCheckDoneLabel(null), 1800);
    } else if (out === 'none') {
      setCheckDoneLabel(t('home.noUpdate'));
      setTimeout(() => setCheckDoneLabel(null), 1800);
    }
  };

  const handleUninstall = async () => {
    if (!shell?.uninstallApp || uninstallBusy) return;
    setUninstallBusy(true);
    try {
      const res = await shell.uninstallApp();
      if (res && res.ok === false) {
        const msg = res.error === 'source-run-no-install'
          ? t('versions.sourceNoInstall')
          : res.error === 'uninstaller-not-found'
            ? t('versions.uninstallerMissing')
            : formatError(res, locale, t('versions.uninstallErrorFallback'));
        notify({ body: msg, tone: 'error' });
      } else {
        const msg = res?.message
          ? String(res.message)
          : (res?.openedSettings ? t('versions.openedSettingsHint') : '');
        if (msg) notify({ body: msg, tone: 'success' });
      }
    } catch (error) {
      notify({ body: formatError(error, locale, t('versions.uninstallErrorFallback')), tone: 'error' });
    } finally {
      setUninstallBusy(false);
    }
  };

  const phaseLabels = {
    resolve: t('progress.step.resolve'),
    download: t('progress.step.download'),
    verify: t('progress.step.verify'),
    install: t('progress.step.install'),
    'install-wait': t('progress.step.install-wait'),
  };

  return (
    <section id="panel-versions" role="tabpanel" aria-labelledby="tab-versions" className="launcher-view-enter flex flex-col gap-5">
      <header className="flex min-h-8 items-center justify-between gap-4">
        <h2 className="m-0 text-[20px] font-semibold leading-7 tracking-[-0.02em] text-[var(--ink-primary)]">
          {t('versions.title')}
        </h2>
      </header>

      {isRuntimeMissing ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-surface)] bg-[var(--warning-soft)] px-4 py-3 text-[13px] shadow-[inset_0_0_0_1px_var(--warning-border)]">
          <div className="flex items-center gap-2">
            <CircleAlert size={16} strokeWidth={1.75} trigger="none" className="shrink-0 text-[var(--warning)]" aria-hidden="true" />
            <span className="font-medium text-[var(--ink-primary)]">{t('versions.needInstallTitle')}</span>
            <span className="text-[12px] text-[var(--ink-secondary)]">{t('versions.needInstallDesc')}</span>
          </div>
          <Button variant="link" size="sm" onClick={() => setActiveTab('home')}>
            {t('versions.goHomeInstall')}
          </Button>
        </div>
      ) : null}

      {/* Current Version Hero Card */}
      <Card className="flex flex-wrap items-center justify-between gap-4 p-4">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="text-[12px] text-[var(--ink-secondary)]">
              {running ? t('versions.runningVersion') : t('versions.localVersion')}
            </span>
            <span id="ver-num" className="font-mono text-[20px] font-bold leading-7 tracking-[-0.02em] text-[var(--ink-primary)] tabular-nums">
              {leadLabel}
            </span>
            {updateRow ? (
              <Badge variant="brand">
                {t('versions.foundNew', { version: updateRow.tag || updateRow.version || '' })}
              </Badge>
            ) : hasKnownUpToDate ? (
              <Badge variant="success" dot>{t('versions.upToDate')}</Badge>
            ) : null}
          </div>
          {subPath ? (
            <span title={installed?.installPath} className="selectable truncate font-mono text-[11px] leading-4 text-[var(--ink-tertiary)]">
              {subPath}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {updateRow && updateRow.installable ? (
            <Button
              variant="primary"
              size="md"
              disabled={updateBusy}
              onClick={() => {
                const delta = updateCenterAvailable ? null : (updateRow.delta || findDelta(deltas, updateRow.tag || ''));
                if (delta) void installDelta(updateRow.tag || '');
                else void installTag(updateRow.tag || '', 'update');
              }}
            >
              {updateCenterAvailable
                ? t('versions.updateToVersion')
                : (updateRow.delta || findDelta(deltas, updateRow.tag || '') ? t('versions.deltaUpdate') : t('versions.fullDownload'))}
            </Button>
          ) : null}
          <Button
            id="btn-check-update-versions"
            variant="secondary"
            size="md"
            busy={updateCheckBusy}
            busyLabel={t('home.checkingUpdate')}
            doneLabel={checkDoneLabel}
            onClick={() => void handleCheck()}
          >
            {t('home.checkUpdate')}
          </Button>
        </div>
      </Card>

      {updateFailure ? (
        <p
          data-update-fail
          role="status"
          className="selectable m-0 flex items-start gap-2 rounded-[var(--radius-control)] bg-[var(--danger-soft)] px-3 py-2 text-[12px] leading-4 text-[var(--danger-text)] shadow-[inset_0_0_0_1px_var(--danger-border)]"
        >
          <CircleAlert size={14} strokeWidth={1.75} trigger="none" className="mt-0.5 shrink-0" aria-hidden="true" />
          <span>{updateFailure}</span>
        </p>
      ) : null}

      {updateProgress ? (
        <Card className="flex flex-col gap-3 p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[13px] font-semibold text-[var(--ink-primary)]">{updateTitle || t('common.processing')}</span>
            {(updateProgress.differential || updateProgress.delta || updateProgress.mode === 'delta') ? (
              <Badge variant="brand">{t('home.deltaBadge')}</Badge>
            ) : null}
          </div>
          {!['waiting', 'error', 'cancelled'].includes(updateProgress.phase || '') ? (
            <>
              <ProgressBar
                value={updateProgress.phase === 'download' && Number.isFinite(updateProgress.percent) ? Number(updateProgress.percent) : null}
                aria-label={updateTitle || t('progress.installTitle')}
              />
              <PhaseStepper phase={updateProgress.phase || 'resolve'} labels={phaseLabels} ariaLabel={t('progress.installTitle')} />
            </>
          ) : null}
          <div className="flex items-center justify-between gap-3">
            <p className="m-0 text-[12px] text-[var(--ink-secondary)]">
              {updateProgress.message || formatError(updateProgress, locale)}
            </p>
            {updateBusy && isSlimPackage && shell?.cancelRuntimeInstall ? (
              <Button variant="secondary" size="sm" onClick={() => void cancelRuntimeInstall()}>
                {t('common.cancel')}
              </Button>
            ) : null}
          </div>
        </Card>
      ) : null}

      {/* Release History List */}
      <Card className="overflow-hidden">
        <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-3">
          <div className="flex items-baseline gap-2">
            <span className="text-[13px] font-semibold text-[var(--ink-primary)]">{t('versions.allVersions')}</span>
            <span className="text-[12px] text-[var(--ink-tertiary)]">{t('versions.clickRowHint')}</span>
          </div>
          <Button
            id="btn-refresh-releases"
            variant="ghost"
            size="sm"
            busy={releasesLoading}
            busyLabel={t('common.refreshing')}
            onClick={() => void refreshReleases()}
          >
            <RotateCw size={13} strokeWidth={1.75} trigger="auto" aria-hidden="true" />
            {t('versions.refreshList')}
          </Button>
        </div>
        <CardContent className="p-0">
          {!rows.length ? (
            <div className="p-6 text-center text-[13px] text-[var(--ink-tertiary)]">
              {releases?.message || t('versions.noReleases')}
            </div>
          ) : (
            <ul id="release-list" className="m-0 list-none divide-y divide-[var(--border-subtle)] p-0">
              {rows.map((row, index) => {
                const rowKey = row.tag || row.version || String(index);
                const isOpen = openTag === rowKey;
                const rowCurrent = isRowCurrent(row);
                const delta = !rowCurrent && row.newer ? (row.delta || findDelta(deltas, row.tag || '')) : null;
                const notes = plainReleaseNotes(row.notes, locale);
                const metaBits: string[] = [];
                if (row.publishedAt) metaBits.push(String(row.publishedAt).slice(0, 10));
                if (row.assetSize) metaBits.push(formatBytes(row.assetSize));
                const detailMeta: string[] = [];
                if (row.publishedAt) detailMeta.push(t('versions.publishedAt', { date: String(row.publishedAt).slice(0, 10) }));
                if (row.assetName) detailMeta.push(`${t('versions.fullPackage', { name: row.assetName })}${row.assetSize ? ` · ${formatBytes(row.assetSize)}` : ''}`);
                else detailMeta.push(t('versions.noInstaller'));
                if (delta) detailMeta.push(`${t('versions.deltaPackage', { name: delta.name || delta.assetName || '' })}${delta.size ? ` · ${formatBytes(delta.size)}` : ''}`);

                return (
                  <li key={rowKey} className="m-0">
                    <Collapsible open={isOpen} onOpenChange={(next) => setOpenTag(next ? rowKey : null)}>
                      <CollapsibleTrigger className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-[var(--bg-hover)]">
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono text-[13px] font-semibold text-[var(--ink-primary)] tabular-nums">
                              {row.tag || row.version || ''}
                            </span>
                            {index === latestIdx ? <Badge variant="success">{t('versions.latest')}</Badge> : null}
                            {rowCurrent ? <Badge variant="neutral">{t('versions.current')}</Badge> : null}
                            {row.prerelease ? <Badge variant="neutral">{t('versions.prerelease')}</Badge> : null}
                            {delta ? (
                              <Badge variant="brand">
                                {t('home.deltaBadge')}{formatBytes(delta.size) ? ` ${formatBytes(delta.size)}` : ''}
                              </Badge>
                            ) : null}
                            {!row.installable ? <Badge variant="warning">{t('versions.noInstaller')}</Badge> : null}
                          </div>
                          {metaBits.length > 0 ? (
                            <span className="text-[12px] text-[var(--ink-tertiary)] tabular-nums">
                              {metaBits.join(' · ')}
                            </span>
                          ) : null}
                        </div>
                        {rowCurrent ? (
                          <span className="shrink-0 text-[12px] text-[var(--ink-tertiary)]">
                            {running ? t('versions.running') : t('versions.installed')}
                          </span>
                        ) : null}
                        <ChevronDown
                          size={14}
                          strokeWidth={1.75}
                          trigger="none"
                          className={cn(
                            'shrink-0 text-[var(--ink-tertiary)] transition-transform duration-[180ms] ease-[var(--ease-spring)]',
                            isOpen && 'rotate-180',
                          )}
                          aria-hidden="true"
                        />
                      </CollapsibleTrigger>
                      <CollapsiblePanel>
                        <div className="flex flex-col gap-3 border-t border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-4 py-3">
                          <p className="m-0 text-[12px] text-[var(--ink-tertiary)] tabular-nums">
                            {detailMeta.join(' · ')}
                          </p>
                          <p className="selectable m-0 max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-[12px] leading-5 text-[var(--ink-secondary)]">
                            {notes || t('update.noNotes')}
                          </p>
                          <div className="flex flex-wrap items-center gap-2">
                            {rowCurrent ? (
                              <span className="text-[12px] text-[var(--ink-tertiary)]">
                                {running ? t('versions.currentlyRunningThis') : t('versions.currentlyInstalledThis')}
                              </span>
                            ) : !row.installable ? (
                              <Button variant="secondary" size="sm" disabled>
                                {t('versions.noInstaller')}
                              </Button>
                            ) : (
                              <>
                                {!updateCenterAvailable && delta ? (
                                  <Button
                                    variant="primary"
                                    size="sm"
                                    disabled={updateBusy}
                                    onClick={() => void installDelta(row.tag || '')}
                                  >
                                    {t('versions.deltaUpdate')}
                                  </Button>
                                ) : null}
                                <Button
                                  variant={!updateCenterAvailable && delta ? 'secondary' : 'primary'}
                                  size="sm"
                                  disabled={updateBusy}
                                  onClick={() => void installTag(row.tag || '', row.newer ? 'update' : 'switch')}
                                >
                                  {row.newer
                                    ? (updateCenterAvailable ? t('versions.updateToVersion') : t('versions.fullDownload'))
                                    : t('versions.switchToVersion')}
                                </Button>
                              </>
                            )}
                          </div>
                        </div>
                      </CollapsiblePanel>
                    </Collapsible>
                  </li>
                );
              })}
            </ul>
          )}
        </CardContent>
      </Card>

      {/* Uninstall footer */}
      {(installed?.uninstallAvailable || installed?.uninstallNote) ? (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-subtle)] pt-4">
          <span className="min-w-0 text-[12px] text-[var(--ink-tertiary)]">
            {installed?.uninstallNote || ''}
          </span>
          {installed?.uninstallAvailable ? (
            <Button
              id="btn-uninstall-app"
              variant="danger"
              size="sm"
              busy={uninstallBusy}
              busyLabel={installed?.uninstallUsesSettings ? t('versions.openingSettings') : t('versions.startingUninstall')}
              onClick={() => void handleUninstall()}
            >
              <Trash size={13} strokeWidth={1.75} trigger="auto" aria-hidden="true" />
              {installed?.uninstallUsesSettings ? t('versions.openAppSettings') : t('versions.uninstallApp')}
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
