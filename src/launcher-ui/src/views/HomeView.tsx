import { useState } from 'react';
import {
  ArrowRight,
  ChevronDown,
  CircleAlert,
  Play,
  RotateCw,
  ShieldAlert,
  Stop,
} from 'kubai-icons-react/line';
import { cn, normalizeVersion } from '@/lib/utils';
import { useI18n } from '@/i18n';
import { useLauncher } from '@/lib/use-launcher';
import { getRecoveryHelper, type ComponentRow, type ProgressPayload } from '@/lib/shell-api';
import { formatError } from '@/lib/errors';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@/components/ui/collapsible';
import { PhaseStepper, ProgressBar } from '@/components/ui/progress';
import { InfoTip } from '@/components/ui/tooltip';

function formatProgressText(payload: ProgressPayload | null, locale: 'zh' | 'en', t: ReturnType<typeof useI18n>['t']): string {
  if (!payload) return t('progress.phase.resolve');
  const phase = payload.phase || '';
  if (phase === 'download') {
    if (payload.retrying) {
      return payload.received && payload.received > 0
        ? t('progress.phase.downloadRetryResume', {
            mb: (payload.received / 1048576).toFixed(1),
            attempt: payload.attempt ?? 1,
            maxAttempts: payload.maxAttempts ?? 3,
          })
        : t('progress.phase.downloadRetry', {
            attempt: payload.attempt ?? 1,
            maxAttempts: payload.maxAttempts ?? 3,
          });
    }
    const label = payload.differential ? t('progress.phase.downloadDelta') : t('progress.phase.downloadFull');
    const pct = Number.isFinite(payload.percent) ? ` ${Math.round(Number(payload.percent))}%` : '';
    const size = Number.isFinite(payload.received)
      ? ` · ${(Number(payload.received) / 1048576).toFixed(1)} MB${payload.total && payload.total > 0 ? ` / ${(payload.total / 1048576).toFixed(1)} MB` : ''}`
      : '';
    const speed = payload.bytesPerSecond && payload.bytesPerSecond > 0 ? ` · ${(payload.bytesPerSecond / 1048576).toFixed(2)} MB/s` : '';
    return `${label}${pct}${size}${speed}`;
  }
  if (payload.stage === 'checksum' && phase === 'resolve') {
    return payload.retrying
      ? t('progress.phase.checksumRetry', { attempt: payload.attempt ?? 1, maxAttempts: payload.maxAttempts ?? 3 })
      : t('progress.phase.checksumResolve');
  }
  if (phase === 'install-wait') {
    const elapsed = payload.elapsedMs ? t('progress.phase.elapsed', { seconds: Math.floor(payload.elapsedMs / 1000) }) : '';
    return payload.installerDone
      ? t('progress.phase.installWaitDone', { elapsed })
      : t('progress.phase.installWaitWizard', { elapsed });
  }
  if (phase === 'resolve') return t('progress.phase.resolve');
  if (phase === 'verify') return t('progress.phase.verify');
  if (phase === 'install') return t('progress.phase.install');
  if (phase === 'done') return payload.message || t('progress.phase.done');
  if (phase === 'cancelled') return payload.message || t('progress.phase.cancelled');
  if (phase === 'waiting') return payload.message || t('progress.waitFallback');
  if (phase === 'error') return payload.message || formatError(payload, locale);
  return payload.message || phase || t('common.processing');
}

function HomeComponentCard({ row }: { row: ComponentRow }) {
  const { locale, t } = useI18n();
  const { shell, refreshComponents, notify } = useLauncher();
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [localError, setLocalError] = useState('');

  const name = row.name || row.id;
  const running = row.state === 'running';
  const isExternal = row.ownership === 'external' || row.ownership === 'external-ui-companion';
  const caps = row.capabilities ?? {
    canStart: !running,
    canStop: running,
    canOpen: Boolean(row.configurable && running),
  };

  const stateBadgeVariant = row.state === 'running'
    ? 'success'
    : (row.state === 'error' ? 'danger' : (row.state === 'unsupported' ? 'warning' : 'neutral'));

  const stateLabel = row.state === 'stopped' && (isExternal || row.enabled === false)
    ? t('comp.state.disabled')
    : row.state === 'running' ? t('comp.state.running')
    : row.state === 'error' ? t('comp.state.error')
    : row.state === 'unsupported' ? t('comp.state.unsupported')
    : row.state === 'installed' ? t('comp.state.installed')
    : row.state === 'stopped' ? t('comp.state.stopped')
    : t('comp.state.unknown');

  const ownershipLabel = row.ownership === 'external'
    ? t('comp.ownership.external')
    : row.ownership === 'external-ui-companion' ? t('comp.ownership.external-ui-companion')
    : row.ownership === 'managed-shared-config' ? t('comp.ownership.managed-shared-config')
    : row.ownership === 'managed' ? t('comp.ownership.managed')
    : '';

  const runAction = async (action: 'start' | 'stop' | 'open') => {
    if (!shell || busyAction) return;
    const method = action === 'start' ? 'componentsStart' : action === 'stop' ? 'componentsStop' : 'componentsOpen';
    const fn = shell[method];
    if (typeof fn !== 'function') return;
    setBusyAction(action);
    setLocalError('');
    try {
      const res = await fn(row.id);
      if (res && res.ok === false) {
        setLocalError(formatError(res, locale));
      } else if (res?.message) {
        notify({ title: t('comp.resultTitle', { name }), body: String(res.message), tone: 'info' });
      }
      await refreshComponents(false, false);
    } catch (error) {
      setLocalError(formatError(error, locale));
    } finally {
      setBusyAction(null);
    }
  };

  const stopLabel = row.actionLabels?.stop || (row.ownership === 'external-ui-companion' ? t('comp.action.disconnect') : t('comp.action.stop'));
  const startLabel = row.actionLabels?.start || (row.state === 'error' ? t('comp.action.retryStart') : t('comp.action.start'));
  const description = row.id === 'magpie' ? null : (row.description || t('comp.defaultDesc'));

  return (
    <Card
      interactive
      data-comp-row={row.id}
      className="flex flex-col gap-3 p-4"
    >
      {/* Header Row — clean spacing between title block and right status pills */}
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          {row.source === 'official' ? (
            <img
              src="../../assets/whale-head.png"
              alt=""
              width={36}
              height={36}
              className="h-9 w-9 shrink-0 rounded-[var(--radius-inset)] bg-[var(--bg-surface-subtle)] object-contain p-1 shadow-[inset_0_0_0_1px_var(--border-subtle)]"
            />
          ) : (
            <span
              data-slot="tile"
              aria-hidden="true"
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--radius-inset)] bg-[var(--bg-surface-subtle)] text-[14px] font-semibold text-[var(--ink-secondary)] shadow-[inset_0_0_0_1px_var(--border-subtle)]"
            >
              {(name.trim()[0] || '?').toUpperCase()}
            </span>
          )}
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex items-center gap-1.5">
              <h4 className="m-0 truncate text-[14px] font-semibold leading-5 text-[var(--ink-primary)]">
                {name}
              </h4>
              {row.id === 'magpie' ? (
                <InfoTip label={t('comp.magpieInfoLabel')} text={t('comp.magpieInfoText')} />
              ) : null}
            </div>
            <span className="font-mono text-[11px] leading-4 text-[var(--ink-tertiary)] tabular-nums">
              {row.installedVersion ? `v${normalizeVersion(row.installedVersion)}` : t('comp.externalLabel')}
            </span>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
          {ownershipLabel ? <Badge variant="neutral">{ownershipLabel}</Badge> : null}
          <Badge variant={stateBadgeVariant} dot pulse={row.state === 'running'}>
            {stateLabel}
          </Badge>
        </div>
      </div>

      {/* Optional description */}
      {description ? (
        <p className="m-0 text-[12px] leading-5 text-[var(--ink-secondary)]">
          {description}
        </p>
      ) : null}

      {/* Inline error */}
      {localError || (row.state === 'error' && row.message) ? (
        <p
          role="status"
          className="selectable m-0 rounded-[var(--radius-control)] bg-[var(--danger-soft)] px-3 py-2 text-[12px] leading-4 text-[var(--danger-text)] shadow-[inset_0_0_0_1px_var(--danger-border)]"
        >
          {t('comp.failurePrefix', { msg: localError || formatError(row.message, locale) })}
        </p>
      ) : null}

      {/* Actions row — always separated cleanly by flex gap-3 from header */}
      <div className="mt-auto flex flex-wrap items-center gap-2 border-t border-[var(--border-subtle)] pt-3">
        {running && caps.canOpen ? (
          <Button
            variant="primary"
            size="sm"
            busy={busyAction === 'open'}
            busyLabel={t('comp.loading.open')}
            disabled={Boolean(busyAction)}
            onClick={() => void runAction('open')}
          >
            {t('comp.action.openSettings')}
          </Button>
        ) : null}
        {running && caps.canStop ? (
          <Button
            variant="secondary"
            size="sm"
            busy={busyAction === 'stop'}
            busyLabel={t('comp.loading.stop')}
            disabled={Boolean(busyAction)}
            onClick={() => void runAction('stop')}
          >
            {stopLabel}
          </Button>
        ) : null}
        {!running && caps.canStart ? (
          <Button
            variant="primary"
            size="sm"
            busy={busyAction === 'start'}
            busyLabel={t('comp.loading.start')}
            disabled={Boolean(busyAction)}
            onClick={() => void runAction('start')}
          >
            {startLabel}
          </Button>
        ) : null}
      </div>
    </Card>
  );
}

export function HomeView() {
  const { locale, t } = useI18n();
  const {
    status,
    components,
    desktopIsRunning,
    desktopActionBusy,
    desktopOperation,
    desktopElapsedSeconds,
    desktopActionError,
    isSlimPackage,
    isRuntimeMissing,
    updateCheckBusy,
    updateFailure,
    lastUpdateCheck,
    updateCenterAvailable,
    updateCenterView,
    openUpdateCenter,
    checkUpdateNow,
    runDesktopAction,
    installBusy,
    installProgress,
    installRuntime,
    cancelRuntimeInstall,
    saveRoute,
    setActiveTab,
    openPluginDiagnostics,
    installTag,
    confirm,
    notify,
  } = useLauncher();

  const [checkDoneLabel, setCheckDoneLabel] = useState<string | null>(null);
  const [diagOpen, setDiagOpen] = useState(false);

  const rawVersion = isSlimPackage
    ? status?.installed?.version
    : (status?.version || status?.config?.appVersion);
  const versionText = rawVersion
    ? `v${normalizeVersion(rawVersion)}`
    : (isRuntimeMissing ? t('home.versionPending') : t('home.versionInstalled'));

  const desktopState = desktopOperation?.kind || status?.desktop?.state;
  const stateLabelMap: Record<string, string> = {
    ready: t('state.ready'),
    starting: t('state.starting'),
    stopping: t('state.stopping'),
    error: t('state.error'),
    stopped: t('state.stopped'),
    idle: t('state.stopped'),
    'running-external': t('state.runningExternal'),
  };
  const stateLabel = stateLabelMap[desktopState || ''] || '';

  const recovery = status?.recovery || status?.desktop?.pluginRecovery || status?.forensics?.recovery;
  const helper = getRecoveryHelper();
  const guidance = helper?.startupRecoveryGuidance?.(status, { locale }) ?? null;
  const hasError = !desktopActionBusy && (Boolean(desktopActionError) || (!desktopIsRunning && status?.lastStart?.ok === false));
  const hasSkippedBuiltins = !desktopActionBusy && Boolean(helper?.skippedBuiltins?.(status?.lastStart)?.length);
  const showDiagnostics = !desktopActionBusy && (
    hasError
    || Boolean(recovery?.skipUserPlugins)
    || hasSkippedBuiltins
    || Boolean(helper?.shouldShowRecovery?.(status?.lastStart, recovery, status?.forensics, status?.desktop))
  );

  const statusBits: string[] = [];
  if (isRuntimeMissing) statusBits.push(t('home.statusMissing'));
  else if (stateLabel) statusBits.push(t('home.statusDesktop', { state: stateLabel }));
  if (recovery?.skipUserPlugins) statusBits.push(t('home.statusSkipPlugins'));
  if (hasError) statusBits.push(t('home.statusDiagFailed'));
  else if (hasSkippedBuiltins) statusBits.push(t('home.statusDiagSkippedBuiltins'));
  if (desktopOperation) statusBits.push(t('home.statusWaited', { seconds: desktopElapsedSeconds }));

  const heroBadgeVariant = desktopActionBusy
    ? 'brand'
    : (desktopIsRunning ? 'success' : (hasError ? 'danger' : 'neutral'));

  // Update banner calculation
  let updateBanner: { text: string; action: string; onClick: () => void } | null = null;
  if (updateCenterAvailable && updateCenterView?.target?.version) {
    const ver = `v${normalizeVersion(updateCenterView.target.version)}`;
    const pct = updateCenterView.progress?.total
      ? ` · ${Math.floor(((updateCenterView.progress.received ?? 0) / updateCenterView.progress.total) * 100)}%`
      : '';
    const map: Record<string, [string, string, string]> = {
      available: [t('center.available', { version: ver, current: updateCenterView.current || '' }), t('home.updateNow'), 'download'],
      downloading: [t('center.downloading', { version: ver, percent: pct }), t('center.actionProgress'), ''],
      paused: [t('center.paused', { version: ver, percent: pct }), t('center.actionResume'), 'resume'],
      verifying: [t('center.verifying', { version: ver }), t('center.actionView'), ''],
      ready: [t('center.ready', { version: ver }), t('center.actionInstallNow'), 'install'],
      installing: [t('center.installing', { version: ver }), t('center.actionView'), ''],
      error: [t('center.error', { version: ver }), t('center.actionReason'), ''],
    };
    const hit = map[updateCenterView.phase || ''];
    if (hit) {
      updateBanner = {
        text: hit[0],
        action: hit[1],
        onClick: () => { void openUpdateCenter(hit[2] || undefined); },
      };
    }
  } else if (lastUpdateCheck) {
    const latest = lastUpdateCheck.latest || lastUpdateCheck.stableVersion || '';
    const isFailed = ['error', 'none', 'current', 'skipped'].includes(lastUpdateCheck.status || '');
    if (latest && !isFailed) {
      const current = lastUpdateCheck.currentVersion
        ? t('home.updateCurrentSuffix', { current: normalizeVersion(lastUpdateCheck.currentVersion) })
        : '';
      updateBanner = {
        text: t('home.updateAvailableLine', { latest: normalizeVersion(latest), current }),
        action: t('home.updateNow'),
        onClick: () => {
          const tag = String(latest).startsWith('v') ? String(latest) : `v${latest}`;
          void installTag(tag, 'update');
        },
      };
    }
  }

  const handleCheckUpdate = async () => {
    const outcome = await checkUpdateNow();
    if (outcome === 'current') {
      setCheckDoneLabel(t('home.upToDate'));
      setTimeout(() => setCheckDoneLabel(null), 1800);
    } else if (outcome === 'none') {
      setCheckDoneLabel(t('home.noUpdate'));
      setTimeout(() => setCheckDoneLabel(null), 1800);
    }
  };

  const handleRecoverPlugins = async () => {
    if (!guidance || desktopActionBusy) return;
    const ok = await confirm({
      title: guidance.title,
      body: guidance.body,
      confirmText: guidance.confirmText,
      cancelText: t('common.cancel'),
      danger: guidance.danger,
    });
    if (!ok) return;
    const res = guidance.kind === 'disable'
      ? await runDesktopAction('disableSuspectsAndStart', 'starting', guidance.names)
      : await runDesktopAction('skipUserPlugins');
    if (guidance.kind === 'disable' && res && res.ok !== false && res.harnessRestarted !== false) {
      const namesText = guidance.names.join(locale === 'en' ? ', ' : '、');
      const nextRecovery = (res?.forensics as { recovery?: { skipUserPlugins?: boolean } } | undefined)?.recovery
        ?? (res?.recovery as { skipUserPlugins?: boolean } | undefined);
      const stillSafe = Boolean(nextRecovery?.skipUserPlugins);
      notify({
        title: stillSafe ? t('plugins.recoveryDisabledSafeTitle') : t('plugins.recoveryDisabledOkTitle'),
        body: stillSafe
          ? t('plugins.recoveryDisabledSafeBody', { names: namesText })
          : t('plugins.recoveryDisabledOkBody', { names: namesText }),
        tone: stillSafe ? 'warning' : 'success',
      });
    }
  };

  const installedComponents = components.filter(
    (row) => row.installedVersion || row.ownership === 'external' || row.ownership === 'external-ui-companion',
  );
  const routes = Array.isArray(status?.routes) ? status.routes : [];
  const verdict = (desktopActionError && formatError(desktopActionError, locale))
    || helper?.recoveryVerdict?.(status?.lastStart, recovery, status?.forensics, { locale })
    || '';

  const phaseLabels = {
    resolve: t('progress.step.resolve'),
    download: t('progress.step.download'),
    verify: t('progress.step.verify'),
    install: t('progress.step.install'),
    'install-wait': t('progress.step.install-wait'),
  };

  return (
    <section id="panel-home" role="tabpanel" aria-labelledby="tab-home" className="launcher-view-enter flex flex-col gap-6">
      <header className="flex min-h-8 items-center justify-between gap-4">
        <h2 className="m-0 text-[20px] font-semibold leading-7 tracking-[-0.02em] text-[var(--ink-primary)]">
          {t('home.title')}
        </h2>
      </header>

      {/* Desktop Hero Card */}
      <Card>
        <CardHeader className="items-center pb-3">
          <div className="flex min-w-0 items-center gap-3">
            <img
              src="../../assets/whale-head.png"
              alt=""
              width={40}
              height={40}
              className="h-10 w-10 shrink-0 rounded-[var(--radius-inset)] bg-[var(--bg-surface-subtle)] object-contain p-1 shadow-[inset_0_0_0_1px_var(--border-subtle)]"
            />
            <div className="flex min-w-0 flex-col gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <CardTitle id="home-desktop-title" className="text-[16px] leading-6">
                  {t('home.desktopTitle')}
                </CardTitle>
                <span
                  id="home-version"
                  className="rounded-[var(--radius-badge)] bg-[var(--bg-surface-subtle)] px-2 py-0.5 font-mono text-[11px] font-medium leading-4 text-[var(--ink-secondary)] shadow-[inset_0_0_0_1px_var(--border-subtle)] tabular-nums"
                >
                  {versionText}
                </span>
                <Badge variant={heroBadgeVariant} dot pulse={desktopActionBusy || desktopIsRunning}>
                  {desktopActionBusy
                    ? (desktopOperation?.kind === 'stopping' ? t('state.stopping') : t('state.starting'))
                    : (isRuntimeMissing ? t('home.statusMissing') : (stateLabel || t('home.readingStatus')))}
                </Badge>
              </div>
              <button
                type="button"
                id="home-status"
                role="status"
                aria-live="polite"
                aria-atomic="true"
                disabled={!showDiagnostics}
                onClick={() => { if (showDiagnostics) setDiagOpen(true); }}
                className={cn(
                  'm-0 border-0 bg-transparent p-0 text-left text-[12px] leading-4',
                  hasError ? 'text-[var(--danger-text)] hover:underline' : 'text-[var(--ink-secondary)]',
                  !showDiagnostics && 'cursor-default',
                )}
              >
                {statusBits.join(' · ') || t('home.readingStatus')}
              </button>
            </div>
          </div>

          {!(isSlimPackage && isRuntimeMissing) ? (
            <div id="home-actions" className="flex shrink-0 items-center gap-2">
              {desktopIsRunning || desktopOperation?.kind === 'stopping' ? (
                <Button
                  id="btn-stop"
                  variant="secondary"
                  size="lg"
                  busy={desktopOperation?.kind === 'stopping'}
                  busyLabel={t('home.stoppingBusy')}
                  disabled={desktopActionBusy}
                  onClick={() => void runDesktopAction('stopDesktop', 'stopping')}
                >
                  <Stop size={14} strokeWidth={2} trigger="auto" aria-hidden="true" />
                  {t('home.stopDesktop')}
                </Button>
              ) : (
                <Button
                  id="btn-start"
                  variant="primary"
                  size="lg"
                  busy={desktopActionBusy}
                  busyLabel={t('home.startingBusy')}
                  disabled={desktopActionBusy}
                  onClick={() => void runDesktopAction('startDesktop', 'starting')}
                >
                  <Play size={14} strokeWidth={2} trigger="auto" aria-hidden="true" />
                  {hasError ? t('home.retryStart') : t('home.startDesktop')}
                </Button>
              )}
              <Button
                id="btn-check-update"
                variant="secondary"
                size="lg"
                busy={updateCheckBusy}
                busyLabel={t('home.checkingUpdate')}
                doneLabel={checkDoneLabel}
                onClick={() => void handleCheckUpdate()}
              >
                <RotateCw size={14} strokeWidth={1.75} trigger="auto" aria-hidden="true" />
                {t('home.checkUpdate')}
              </Button>
            </div>
          ) : null}
        </CardHeader>

        {updateFailure ? (
          <CardContent className="pt-0 pb-3">
            <p
              data-update-fail
              role="status"
              className="selectable m-0 flex items-start gap-2 rounded-[var(--radius-control)] bg-[var(--danger-soft)] px-3 py-2 text-[12px] leading-4 text-[var(--danger-text)] shadow-[inset_0_0_0_1px_var(--danger-border)]"
            >
              <CircleAlert size={14} strokeWidth={1.75} trigger="none" className="mt-0.5 shrink-0" aria-hidden="true" />
              <span>{updateFailure}</span>
            </p>
          </CardContent>
        ) : null}

        {updateBanner ? (
          <CardContent className="pt-0 pb-3">
            <div
              id="home-update"
              role="status"
              className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-inset)] bg-[var(--accent-soft)] px-4 py-3 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--accent)_22%,transparent)]"
            >
              <div className="flex flex-col gap-0.5">
                <span className="text-[11px] font-semibold uppercase tracking-[0.04em] text-[var(--accent)]">
                  {t('home.updateEyebrow')}
                </span>
                <p className="m-0 text-[13px] font-medium leading-5 text-[var(--ink-primary)]">
                  {updateBanner.text}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <Button variant="primary" size="sm" onClick={updateBanner.onClick}>
                  {updateBanner.action}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setActiveTab('versions')}>
                  {t('home.viewVersions')}
                </Button>
              </div>
            </div>
          </CardContent>
        ) : null}

        <CardFooter className="py-2.5 text-[12px] text-[var(--ink-tertiary)]">
          <span id="home-running-note">{t('home.runningNote')}</span>
        </CardFooter>
      </Card>

      {/* Install Runtime Card (slim package without installed Desktop) */}
      {isRuntimeMissing ? (
        <Card id="home-install" className="flex flex-col gap-4 p-4">
          <div className="flex flex-col gap-1">
            <CardTitle>{t('home.installTitle')}</CardTitle>
            <p className="m-0 text-[13px] leading-5 text-[var(--ink-secondary)]">
              {isSlimPackage ? t('home.installLedeSlim') : t('home.installLedeSource')}
            </p>
          </div>
          <div role="radiogroup" aria-label={t('route.label')} className="grid grid-cols-2 gap-3">
            {routes.map((route) => {
              const selected = route.id === status?.downloadRoute;
              const disabled = !route.verified || installBusy;
              return (
                <button
                  key={route.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={disabled}
                  onClick={() => { if (!disabled) void saveRoute(route.id); }}
                  className={cn(
                    'flex flex-col gap-1 rounded-[var(--radius-inset)] p-3.5 text-left',
                    'transition-[background-color,box-shadow] duration-[150ms] ease-[var(--ease-spring)]',
                    selected
                      ? 'bg-[var(--accent-soft)] shadow-[inset_0_0_0_1.5px_var(--accent)]'
                      : 'bg-[var(--bg-surface-subtle)] shadow-[inset_0_0_0_1px_var(--border-default)] hover:bg-[var(--bg-hover)]',
                    disabled && 'opacity-50 pointer-events-none',
                  )}
                >
                  <span className="flex items-center gap-2 text-[13px] font-medium text-[var(--ink-primary)]">
                    <span
                      data-shape="round"
                      className={cn(
                        'inline-flex h-4 w-4 items-center justify-center rounded-full shadow-[inset_0_0_0_1.5px_var(--border-strong)]',
                        selected && 'shadow-[inset_0_0_0_5px_var(--accent)]',
                      )}
                    />
                    {route.label}
                    {!route.verified ? <Badge variant="warning">{t('route.disabled')}</Badge> : null}
                  </span>
                  <span className="pl-6 text-[12px] text-[var(--ink-secondary)]">
                    {route.id === 'github' ? t('route.github.detail') : route.id === 'cnb' ? t('route.cnb.detail') : route.detail}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="flex items-center gap-3">
            <Button
              id="btn-install-runtime"
              variant="primary"
              size="lg"
              busy={installBusy}
              busyLabel={t('home.installingTitle')}
              onClick={() => void installRuntime()}
            >
              {t('home.downloadInstall')}
            </Button>
            {installBusy ? (
              <Button id="btn-install-cancel" variant="secondary" size="lg" onClick={() => void cancelRuntimeInstall()}>
                {t('common.cancel')}
              </Button>
            ) : null}
            <span className="text-[12px] text-[var(--ink-tertiary)]">{t('home.verifyNote')}</span>
          </div>
          {installProgress ? (
            <div className="flex flex-col gap-2.5 rounded-[var(--radius-inset)] bg-[var(--bg-surface-subtle)] p-3.5 shadow-[inset_0_0_0_1px_var(--border-subtle)]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[13px] font-medium text-[var(--ink-primary)]">{t('home.installingTitle')}</span>
                {installProgress.differential ? <Badge variant="brand">{t('home.deltaBadge')}</Badge> : null}
              </div>
              {!['waiting', 'error', 'cancelled'].includes(installProgress.phase || '') ? (
                <>
                  <ProgressBar
                    value={installProgress.phase === 'download' && Number.isFinite(installProgress.percent) ? Number(installProgress.percent) : null}
                    aria-label={t('home.installingTitle')}
                  />
                  <PhaseStepper phase={installProgress.phase || 'resolve'} labels={phaseLabels} ariaLabel={t('progress.installTitle')} />
                </>
              ) : null}
              <p className="m-0 text-[12px] text-[var(--ink-secondary)]">
                {formatProgressText(installProgress, locale, t)}
              </p>
            </div>
          ) : null}
        </Card>
      ) : null}

      {/* Plugin Failure Guidance Card */}
      {guidance && !desktopActionBusy ? (
        <div
          id="home-plugin-guidance"
          data-slot="card"
          className="flex flex-col gap-3 rounded-[var(--radius-surface)] bg-[var(--warning-soft)] p-4 shadow-[inset_0_0_0_1px_var(--warning-border)]"
        >
          <div className="flex items-start gap-3">
            <ShieldAlert size={18} strokeWidth={1.75} trigger="none" className="mt-0.5 shrink-0 text-[var(--warning)]" aria-hidden="true" />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <h3 className="m-0 text-[14px] font-semibold text-[var(--ink-primary)]">{guidance.title}</h3>
              <p className="selectable m-0 text-[13px] leading-5 text-[var(--ink-secondary)]">{guidance.body}</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 pl-[30px]">
            <Button variant="primary" size="sm" onClick={() => void handleRecoverPlugins()}>
              {guidance.confirmText}
            </Button>
            <Button variant="secondary" size="sm" onClick={openPluginDiagnostics}>
              {t('home.viewPlugins')}
            </Button>
          </div>
        </div>
      ) : null}

      {/* My Components Section */}
      {installedComponents.length > 0 ? (
        <section id="home-components" aria-label={t('home.myComponents')} className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-4 px-1">
            <h3 id="home-components-title" className="m-0 text-[12px] font-medium leading-4 text-[var(--ink-tertiary)]">
              {t('home.myComponents')}
            </h3>
            <button
              type="button"
              onClick={() => setActiveTab('components')}
              className="inline-flex items-center gap-1 rounded-[var(--radius-control)] px-2 py-1 text-[12px] font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
            >
              {t('home.manageComponents')}
              <ArrowRight size={13} strokeWidth={1.75} trigger="auto" aria-hidden="true" />
            </button>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {installedComponents.map((row) => (
              <HomeComponentCard key={row.id} row={row} />
            ))}
          </div>
        </section>
      ) : null}

      {/* Startup Diagnostics Collapsible (only rendered when needed) */}
      {showDiagnostics ? (
        <Card id="home-recovery" className="overflow-hidden">
          <Collapsible open={diagOpen || hasError} onOpenChange={setDiagOpen}>
            <CollapsibleTrigger className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-[var(--bg-hover)]">
              <div className="flex min-w-0 items-center gap-2.5">
                <CircleAlert
                  size={16}
                  strokeWidth={1.75}
                  trigger="none"
                  className={cn('shrink-0', hasError ? 'text-[var(--danger)]' : 'text-[var(--warning)]')}
                  aria-hidden="true"
                />
                <span className="text-[13px] font-semibold text-[var(--ink-primary)]">
                  {t('home.diagnosticsTitle')}
                </span>
                <span className="hidden truncate text-[12px] text-[var(--ink-tertiary)] sm:inline">
                  {t('home.diagnosticsHint')}
                </span>
              </div>
              <ChevronDown
                size={15}
                strokeWidth={1.75}
                trigger="none"
                className={cn(
                  'shrink-0 text-[var(--ink-tertiary)] transition-transform duration-[180ms] ease-[var(--ease-spring)]',
                  (diagOpen || hasError) && 'rotate-180',
                )}
                aria-hidden="true"
              />
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <div className="flex flex-col gap-3 border-t border-[var(--border-subtle)] p-4">
                {verdict ? (
                  <p className="selectable m-0 max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-[13px] leading-5 text-[var(--ink-secondary)]">
                    {verdict}
                  </p>
                ) : null}
                <div className="flex flex-wrap items-center gap-2">
                  {recovery?.skipUserPlugins ? (
                    <Button variant="secondary" size="sm" onClick={() => void runDesktopAction('retryFullPlugins')}>
                      {t('home.retryFullPlugins')}
                    </Button>
                  ) : (
                    <Button variant="secondary" size="sm" onClick={() => void runDesktopAction('skipUserPlugins')}>
                      {t('home.skipUserPlugins')}
                    </Button>
                  )}
                  <Button variant="ghost" size="sm" onClick={openPluginDiagnostics}>
                    {t('home.viewPlugins')}
                  </Button>
                </div>
              </div>
            </CollapsiblePanel>
          </Collapsible>
        </Card>
      ) : null}
    </section>
  );
}
