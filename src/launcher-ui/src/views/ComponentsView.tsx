import { useEffect, useState } from 'react';
import { ChevronDown, RotateCw, Trash } from 'kubai-icons-react/line';
import { normalizeVersion } from '@/lib/utils';
import { useI18n } from '@/i18n';
import { useLauncher } from '@/lib/use-launcher';
import type { ComponentRow, ProgressPayload } from '@/lib/shell-api';
import { formatError } from '@/lib/errors';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from '@/components/ui/menu';
import { InfoTip } from '@/components/ui/tooltip';

export function ComponentsView() {
  const { locale, t } = useI18n();
  const {
    shell,
    components,
    componentsLoaded,
    componentsFailed,
    componentsRefreshing,
    refreshComponents,
    onComponentProgress,
    confirm,
    notify,
  } = useLauncher();

  const [pendingMap, setPendingMap] = useState<Record<string, { action: string; label: string }>>({});
  const [failures, setFailures] = useState<Record<string, string>>({});

  useEffect(() => {
    return onComponentProgress((payload: ProgressPayload) => {
      if (!payload?.id) return;
      const pct = payload.percent !== undefined && payload.phase !== 'done' && payload.phase !== 'error'
        ? ` ${payload.percent}%`
        : '';
      const phaseKey = `comp.phase.${payload.phase}` as Parameters<typeof t>[0];
      const text = `${payload.phase ? t(phaseKey) : t('common.processing')}${pct}`;
      setPendingMap((prev) => {
        if (!prev[payload.id!]) return prev;
        return { ...prev, [payload.id!]: { ...prev[payload.id!], label: text } };
      });
    });
  }, [onComponentProgress, t]);

  const loadingLabel = (action: string) => {
    if (action === 'open') return t('comp.loading.open');
    if (action === 'install') return t('comp.loading.install');
    if (action === 'start') return t('comp.loading.start');
    if (action === 'stop') return t('comp.loading.stop');
    if (action === 'update') return t('comp.loading.update');
    if (action === 'rollback') return t('comp.loading.rollback');
    if (action === 'uninstall') return t('comp.loading.uninstall');
    return t('common.processing');
  };

  const runAction = async (row: ComponentRow, action: 'open' | 'install' | 'start' | 'stop' | 'update' | 'rollback' | 'uninstall') => {
    if (!shell || pendingMap[row.id]) return;
    const name = row.name || row.id;
    const caps = row.capabilities ?? {};

    let arg: unknown = row.id;
    if (action === 'uninstall') {
      const info = typeof shell.componentsUninstallInfo === 'function'
        ? ((await shell.componentsUninstallInfo(row.id)) || {})
        : {};
      const extra = [
        row.source === 'official' ? t('comp.uninstallChannelNote', { name }) : '',
        info.sharedConfig ? t('comp.uninstallSharedNote') : '',
        info.defaultModel ? t('comp.uninstallDefaultNote', { name }) : '',
      ].filter(Boolean).join('');
      const ok = await confirm({
        title: t('comp.uninstallTitle', { name }),
        body: `${t('comp.uninstallBody', { name })}${extra}`,
        confirmText: t('common.uninstall'),
        danger: true,
      });
      if (!ok) return;
      if (caps.canDeleteData) {
        const removeData = await confirm({
          title: t('comp.deleteDataTitle', { name }),
          body: t('comp.deleteDataBody', { name }),
          confirmText: t('comp.deleteDataConfirm'),
          cancelText: t('comp.deleteDataKeep'),
          danger: true,
        });
        arg = { id: row.id, removeData };
      }
    } else if (action === 'rollback') {
      const ver = row.previousVersion ? ` (v${normalizeVersion(row.previousVersion)})` : '';
      const ok = await confirm({
        title: t('comp.rollbackTitle', { name }),
        body: t('comp.rollbackBody', { name, ver }),
        confirmText: t('common.rollback'),
      });
      if (!ok) return;
    }

    const methodMap = {
      open: 'componentsOpen',
      install: 'componentsInstall',
      start: 'componentsStart',
      stop: 'componentsStop',
      update: 'componentsUpdate',
      rollback: 'componentsRollback',
      uninstall: 'componentsUninstall',
    } as const;
    const fn = shell[methodMap[action]] as ((a: unknown) => Promise<Record<string, unknown>>) | undefined;
    if (typeof fn !== 'function') return;

    setFailures((prev) => {
      const next = { ...prev };
      delete next[row.id];
      return next;
    });
    setPendingMap((prev) => ({ ...prev, [row.id]: { action, label: loadingLabel(action) } }));
    try {
      const res = await fn(arg);
      if (res && res.ok === false) {
        setFailures((prev) => ({ ...prev, [row.id]: formatError(res, locale) }));
      } else if (res?.message) {
        notify({ title: t('comp.resultTitle', { name }), body: String(res.message), tone: 'info' });
      }
    } catch (error) {
      setFailures((prev) => ({ ...prev, [row.id]: formatError(error, locale) }));
    } finally {
      setPendingMap((prev) => {
        const next = { ...prev };
        delete next[row.id];
        return next;
      });
      await refreshComponents(false, false);
    }
  };

  return (
    <section id="panel-components" role="tabpanel" aria-labelledby="tab-components" className="launcher-view-enter flex flex-col gap-5">
      <header className="flex min-h-8 items-center justify-between gap-4">
        <div className="flex items-center gap-2">
          <h2 className="m-0 text-[20px] font-semibold leading-7 tracking-[-0.02em] text-[var(--ink-primary)]">
            {t('comp.title')}
          </h2>
          <InfoTip label={t('comp.infoLabel')} text={t('comp.infoText')} />
        </div>
        <Button
          variant="secondary"
          size="md"
          busy={componentsRefreshing}
          busyLabel={t('common.refreshing')}
          onClick={() => {
            setFailures({});
            void refreshComponents(true, true);
          }}
        >
          <RotateCw size={14} strokeWidth={1.75} trigger="auto" aria-hidden="true" />
          {t('common.refresh')}
        </Button>
      </header>

      {componentsFailed && !components.length ? (
        <Card className="p-6 text-center text-[13px] text-[var(--danger-text)]">
          {t('comp.listFailed')}
        </Card>
      ) : !componentsLoaded && componentsRefreshing ? (
        <Card className="p-6 text-center text-[13px] text-[var(--ink-tertiary)]">
          {t('common.loading')}
        </Card>
      ) : !components.length ? (
        <Card className="p-6 text-center text-[13px] text-[var(--ink-tertiary)]">
          {t('comp.empty')}
        </Card>
      ) : (
        <div className="flex flex-col gap-3">
          {components.map((row) => {
            const name = row.name || row.id;
            const pending = pendingMap[row.id];
            const running = row.state === 'running';
            const isExternal = row.ownership === 'external' || row.ownership === 'external-ui-companion';
            const caps = row.capabilities ?? {
              canInstall: row.state === 'available',
              canStart: row.state !== 'available' && !running,
              canStop: running,
              canOpen: Boolean(row.configurable && running),
              canUpdate: Boolean(row.updateAvailable),
              canRollback: Boolean(row.previousVersion),
              canUninstall: row.state !== 'available' && row.state !== 'unsupported',
            };
            const stateVariant = row.state === 'running'
              ? 'success'
              : (row.state === 'error' ? 'danger' : (row.state === 'unsupported' ? 'warning' : 'neutral'));
            const stateLabel = row.state === 'stopped' && (isExternal || row.enabled === false)
              ? t('comp.state.disabled')
              : row.state === 'running' ? t('comp.state.running')
              : row.state === 'error' ? t('comp.state.error')
              : row.state === 'unsupported' ? t('comp.state.unsupported')
              : row.state === 'installed' ? t('comp.state.installed')
              : row.state === 'available' ? t('comp.state.available')
              : row.state === 'stopped' ? t('comp.state.stopped')
              : t('comp.state.unknown');
            const ownershipLabel = row.ownership === 'external'
              ? t('comp.ownership.external')
              : row.ownership === 'external-ui-companion' ? t('comp.ownership.external-ui-companion')
              : row.ownership === 'managed-shared-config' ? t('comp.ownership.managed-shared-config')
              : row.ownership === 'managed' ? t('comp.ownership.managed')
              : '';
            const metaBits: string[] = [];
            if (row.description && row.id !== 'magpie') metaBits.push(row.description);
            if (row.state !== 'unsupported') metaBits.push(`v${normalizeVersion(row.version || '?')}`);
            if (row.installedVersion && row.installedVersion !== row.version) {
              metaBits.push(t('comp.installedVer', { version: normalizeVersion(row.installedVersion) }));
            }
            const errMsg = failures[row.id] || (row.state === 'error' && row.message ? formatError(row.message, locale) : '');
            const hasManageMenu = Boolean((caps.canRollback && row.previousVersion) || caps.canUninstall);

            return (
              <Card key={row.id} interactive data-comp-row={row.id} className="flex flex-col gap-3 p-4">
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    {row.source === 'official' ? (
                      <img
                        src="../../assets/whale-head.png"
                        alt=""
                        width={40}
                        height={40}
                        className="h-10 w-10 shrink-0 rounded-[var(--radius-inset)] bg-[var(--bg-surface-subtle)] object-contain p-1 shadow-[inset_0_0_0_1px_var(--border-subtle)]"
                      />
                    ) : (
                      <span
                        data-slot="tile"
                        aria-hidden="true"
                        className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-[var(--radius-inset)] bg-[var(--bg-surface-subtle)] text-[15px] font-semibold text-[var(--ink-secondary)] shadow-[inset_0_0_0_1px_var(--border-subtle)]"
                      >
                        {(name.trim()[0] || '?').toUpperCase()}
                      </span>
                    )}
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[14px] font-semibold leading-5 text-[var(--ink-primary)]">{name}</span>
                        {row.kind === 'service' ? <Badge variant="warning">{t('comp.kind.service')}</Badge> : null}
                        {row.kind === 'tool' ? <Badge variant="neutral">{t('comp.kind.tool')}</Badge> : null}
                        {row.source === 'official' ? <Badge variant="brand">{t('comp.source.official')}</Badge> : null}
                        {row.source === 'bundled' ? <Badge variant="brand">{t('comp.source.bundled')}</Badge> : null}
                        {ownershipLabel ? <Badge variant="neutral">{ownershipLabel}</Badge> : null}
                        {row.updateAvailable ? <Badge variant="brand">{t('comp.badge.updatable')}</Badge> : null}
                        {row.orphan ? <Badge variant="warning">{t('comp.source.orphan')}</Badge> : null}
                        {row.id === 'magpie' ? <InfoTip label={t('comp.magpieInfoLabel')} text={t('comp.magpieInfoText')} /> : null}
                      </div>
                      <span className="text-[12px] leading-4 text-[var(--ink-secondary)] tabular-nums">
                        {metaBits.join(' · ')}
                      </span>
                      {row.updateAvailable ? (
                        <span className="text-[12px] font-medium leading-4 text-[var(--accent)] tabular-nums">
                          {t('comp.updateAvailable', { version: normalizeVersion(row.latest || row.version) })}
                        </span>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex shrink-0 flex-col items-end gap-2">
                    {row.message ? (
                      <button
                        type="button"
                        aria-label={t('comp.stateDetailsAria', { name, state: stateLabel })}
                        onClick={() => notify({
                          title: t('comp.stateModalTitle', { name }),
                          body: formatError(row.message, locale),
                          detail: row.message,
                          tone: row.state === 'error' ? 'error' : 'info',
                          holdMs: 0,
                        })}
                        className="border-0 bg-transparent p-0"
                      >
                        <Badge variant={stateVariant} dot pulse={row.state === 'running'}>
                          {stateLabel}
                        </Badge>
                      </button>
                    ) : (
                      <Badge variant={stateVariant} dot pulse={row.state === 'running'}>
                        {stateLabel}
                      </Badge>
                    )}

                    {row.state !== 'unsupported' ? (
                      <div className="flex flex-wrap items-center justify-end gap-2">
                        {caps.canInstall ? (
                          <Button
                            variant="primary"
                            size="sm"
                            busy={pending?.action === 'install'}
                            busyLabel={pending?.label}
                            disabled={Boolean(pending)}
                            onClick={() => void runAction(row, 'install')}
                          >
                            {t('comp.action.install')}
                          </Button>
                        ) : (
                          <>
                            {running && caps.canOpen ? (
                              <Button
                                variant="primary"
                                size="sm"
                                busy={pending?.action === 'open'}
                                busyLabel={pending?.label}
                                disabled={Boolean(pending)}
                                onClick={() => void runAction(row, 'open')}
                              >
                                {t('comp.action.openSettings')}
                              </Button>
                            ) : null}
                            {running && caps.canStop ? (
                              <Button
                                variant="secondary"
                                size="sm"
                                busy={pending?.action === 'stop'}
                                busyLabel={pending?.label}
                                disabled={Boolean(pending)}
                                onClick={() => void runAction(row, 'stop')}
                              >
                                {row.actionLabels?.stop || (row.ownership === 'external-ui-companion' ? t('comp.action.disconnect') : t('comp.action.stop'))}
                              </Button>
                            ) : (!running && caps.canStart ? (
                              <Button
                                variant="primary"
                                size="sm"
                                busy={pending?.action === 'start'}
                                busyLabel={pending?.label}
                                disabled={Boolean(pending)}
                                onClick={() => void runAction(row, 'start')}
                              >
                                {row.actionLabels?.start || (row.state === 'error' ? t('comp.action.retryStart') : t('comp.action.start'))}
                              </Button>
                            ) : null)}
                            {caps.canUpdate ? (
                              <Button
                                variant="secondary"
                                size="sm"
                                busy={pending?.action === 'update'}
                                busyLabel={pending?.label}
                                disabled={Boolean(pending)}
                                onClick={() => void runAction(row, 'update')}
                              >
                                {isExternal ? t('comp.action.onlineUpdate') : t('comp.action.updateTo', { version: normalizeVersion(row.latest || row.version) })}
                              </Button>
                            ) : null}
                            {hasManageMenu ? (
                              <Menu>
                                <MenuTrigger
                                  disabled={Boolean(pending)}
                                  aria-label={t('comp.action.manageAria', { name })}
                                  className="btn-secondary-tactile inline-flex h-7 items-center gap-1 rounded-[var(--radius-control)] px-2.5 text-[12px] font-medium leading-4 disabled:opacity-45"
                                >
                                  {t('common.manage')}
                                  <ChevronDown size={13} strokeWidth={1.75} trigger="none" aria-hidden="true" />
                                </MenuTrigger>
                                <MenuContent align="end">
                                  <MenuLabel className="tabular-nums">
                                    {t('comp.currentVer', { version: normalizeVersion(row.installedVersion || row.version) })}
                                  </MenuLabel>
                                  <MenuSeparator />
                                  {caps.canRollback && row.previousVersion ? (
                                    <MenuItem onClick={() => void runAction(row, 'rollback')}>
                                      {t('comp.action.rollbackTo', { version: normalizeVersion(row.previousVersion) })}
                                    </MenuItem>
                                  ) : null}
                                  {caps.canUninstall ? (
                                    <MenuItem danger onClick={() => void runAction(row, 'uninstall')}>
                                      <Trash size={13} strokeWidth={1.75} trigger="none" aria-hidden="true" />
                                      {t('comp.action.uninstall')}
                                    </MenuItem>
                                  ) : null}
                                </MenuContent>
                              </Menu>
                            ) : null}
                          </>
                        )}
                      </div>
                    ) : null}
                  </div>
                </div>

                {errMsg ? (
                  <p
                    role="status"
                    className="selectable m-0 rounded-[var(--radius-control)] bg-[var(--danger-soft)] px-3 py-2 text-[12px] leading-4 text-[var(--danger-text)] shadow-[inset_0_0_0_1px_var(--danger-border)]"
                  >
                    {t('comp.failurePrefix', { msg: errMsg })}
                  </p>
                ) : null}
              </Card>
            );
          })}
        </div>
      )}
    </section>
  );
}
