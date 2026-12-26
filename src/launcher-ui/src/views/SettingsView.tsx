import { useEffect, useRef, useState } from 'react';
import { Monitor, Moon, RotateCw, Sun } from 'kubai-icons-react/line';
import { useI18n } from '@/i18n';
import { useLauncher } from '@/lib/use-launcher';
import { getRecoveryHelper, type ForensicsPlugin } from '@/lib/shell-api';
import { formatError } from '@/lib/errors';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Switch } from '@/components/ui/switch';
import { InfoTip } from '@/components/ui/tooltip';

export function SettingsView() {
  const { locale, t } = useI18n();
  const {
    shell,
    status,
    config,
    isSlimPackage,
    isRuntimeMissing,
    themePreference,
    setThemePreference,
    setAppLocale,
    saveRoute,
    saveBooleanSetting,
    forensics,
    forensicsLoading,
    refreshPlugins,
    refreshStatus,
    handoffToDesktop,
    setDesktopActionError,
    setActiveTab,
    focusPluginsRequested,
    notify,
  } = useLauncher();

  const [busySwitch, setBusySwitch] = useState<string | null>(null);
  const [busyPlugin, setBusyPlugin] = useState<string | null>(null);
  const pluginsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (focusPluginsRequested > 0) {
      requestAnimationFrame(() => {
        pluginsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }
  }, [focusPluginsRequested]);

  const handleToggle = async (key: 'quitAfterStart' | 'closeToTray' | 'autoStartDesktop' | 'askOnUpdate', next: boolean) => {
    setBusySwitch(key);
    try {
      await saveBooleanSetting(key, next);
    } finally {
      setBusySwitch(null);
    }
  };

  const routes = Array.isArray(status?.routes) ? status.routes : [];
  const routeOptions = routes.map((r) => ({
    value: r.id,
    label: r.label || r.id,
    disabled: !r.verified,
    title: `${r.detail || ''}${r.verified ? '' : t('route.unverified')}`,
  }));

  const helper = getRecoveryHelper();
  const pluginRows: ForensicsPlugin[] = (() => {
    const raw = [...(forensics?.plugins ?? []), ...(forensics?.orphanSuspects ?? [])];
    return helper?.sortPluginRows ? helper.sortPluginRows(raw) : raw;
  })();

  const forensicsSummary = (() => {
    if (!forensics) return t('plugins.summaryEmpty');
    if (forensics.genericCause) {
      const key = `plugins.generic.${forensics.genericCause}` as Parameters<typeof t>[0];
      const msg = t(key);
      return msg === key ? forensics.genericCause : msg;
    }
    if (forensics.desktopRuntimeDamage && helper?.desktopRuntimeDamageVerdict) {
      return helper.desktopRuntimeDamageVerdict(forensics, { locale });
    }
    if (forensics.suspects?.length) {
      const names = forensics.suspects.map((s) => (typeof s === 'string' ? s : s.name || '')).filter(Boolean);
      return t('plugins.suspectsFound', { names: names.join(locale === 'en' ? ', ' : '、') });
    }
    return t('plugins.noSuspectsFound');
  })();

  const actPlugin = async (method: 'disablePlugin' | 'enablePlugin' | 'removePlugin', name: string) => {
    const fn = shell?.[method];
    if (typeof fn !== 'function' || busyPlugin) return;
    const aligning = method === 'disablePlugin' || method === 'enablePlugin';
    if (aligning) setDesktopActionError('');
    setBusyPlugin(`${method}:${name}`);
    try {
      const res = await fn(name);
      let didRefresh = false;
      if (res?.forensics) {
        await refreshPlugins();
        void refreshStatus();
        didRefresh = true;
      }
      if (res && res.ok === false) {
        notify({ body: formatError(res, locale), tone: 'error' });
        return;
      }
      if (aligning && res && res.harnessRestarted === false && res.error) {
        setDesktopActionError(formatError(res.error, locale, t('plugins.restartFailed')));
        setActiveTab('home');
        if (!didRefresh) void refreshStatus();
        return;
      }
      if (method === 'removePlugin' && res?.kernelStopped) {
        notify({ body: t('plugins.kernelStopped'), tone: 'info' });
        if (!didRefresh) void refreshStatus();
        return;
      }
      if (aligning && isSlimPackage) {
        notify({ body: t('plugins.savedNextStart'), tone: 'success' });
      }
      if (!didRefresh) {
        await refreshPlugins();
        void refreshStatus();
      }
    } catch (error) {
      notify({ body: formatError(error, locale), tone: 'error' });
    } finally {
      setBusyPlugin(null);
    }
  };

  return (
    <section id="panel-settings" role="tabpanel" aria-labelledby="tab-settings" className="launcher-view-enter flex max-w-[720px] flex-col gap-6 pb-4">
      <header className="flex flex-col gap-1">
        <h2 className="m-0 text-[20px] font-semibold leading-7 tracking-[-0.02em] text-[var(--ink-primary)]">
          {t('settings.title')}
        </h2>
        <p className="m-0 text-[13px] text-[var(--ink-secondary)]">
          {t('settings.lede')}
        </p>
      </header>

      {/* Group 1: Appearance & Language */}
      <div className="flex flex-col gap-2">
        <span className="px-1 text-[12px] font-medium text-[var(--ink-tertiary)]">
          {t('settings.groupAppearance')}
        </span>
        <Card className="divide-y divide-[var(--border-subtle)] overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-4 p-4">
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-[13px] font-medium text-[var(--ink-primary)]">{t('settings.themeTitle')}</span>
              <span className="text-[12px] text-[var(--ink-tertiary)]">{t('settings.themeDesc')}</span>
            </div>
            <SegmentedControl
              aria-label={t('settings.themeTitle')}
              value={themePreference}
              onValueChange={(next) => void setThemePreference(next)}
              options={[
                {
                  value: 'system',
                  label: (
                    <>
                      <Monitor size={13} strokeWidth={1.75} trigger="none" aria-hidden="true" />
                      {t('settings.theme.system')}
                    </>
                  ),
                },
                {
                  value: 'light',
                  label: (
                    <>
                      <Sun size={13} strokeWidth={1.75} trigger="none" aria-hidden="true" />
                      {t('settings.theme.light')}
                    </>
                  ),
                },
                {
                  value: 'dark',
                  label: (
                    <>
                      <Moon size={13} strokeWidth={1.75} trigger="none" aria-hidden="true" />
                      {t('settings.theme.dark')}
                    </>
                  ),
                },
              ]}
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-4 p-4">
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-[13px] font-medium text-[var(--ink-primary)]">{t('settings.localeTitle')}</span>
              <span className="text-[12px] text-[var(--ink-tertiary)]">{t('settings.localeDesc')}</span>
            </div>
            <SegmentedControl
              aria-label={t('settings.localeTitle')}
              value={locale}
              onValueChange={(next) => void setAppLocale(next)}
              options={[
                { value: 'zh', label: '简体中文' },
                { value: 'en', label: 'English' },
              ]}
            />
          </div>
        </Card>
      </div>

      {/* Group 2: Downloads & Updates */}
      <div className="flex flex-col gap-2">
        <span className="px-1 text-[12px] font-medium text-[var(--ink-tertiary)]">
          {t('settings.groupDownload')}
        </span>
        <Card className="divide-y divide-[var(--border-subtle)] overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-4 p-4">
            <div className="flex items-center gap-1.5">
              <span className="text-[13px] font-medium text-[var(--ink-primary)]">{t('settings.routeTitle')}</span>
              <InfoTip label={t('settings.routeTitle')} text={t('settings.routeInfo')} />
            </div>
            {routeOptions.length > 0 ? (
              <SegmentedControl
                aria-label={t('settings.routeTitle')}
                value={status?.downloadRoute || ''}
                onValueChange={(next) => void saveRoute(next)}
                options={routeOptions}
              />
            ) : (
              <span className="text-[12px] text-[var(--ink-tertiary)]">{t('route.unselected')}</span>
            )}
          </div>
          <label className="flex cursor-pointer items-center justify-between gap-4 p-4">
            <div className="flex items-center gap-1.5">
              <span className="text-[13px] font-medium text-[var(--ink-primary)]">{t('settings.askOnUpdateTitle')}</span>
              <InfoTip label={t('settings.askOnUpdateTitle')} text={t('settings.askOnUpdateInfo')} />
            </div>
            <Switch
              id="opt-ask"
              checked={config.askOnUpdate !== false}
              busy={busySwitch === 'askOnUpdate'}
              onCheckedChange={(on) => void handleToggle('askOnUpdate', on)}
            />
          </label>
        </Card>
      </div>

      {/* Group 3: Startup & Window Behavior */}
      <div className="flex flex-col gap-2">
        <span className="px-1 text-[12px] font-medium text-[var(--ink-tertiary)]">
          {t('settings.groupBehavior')}
        </span>
        <Card className="divide-y divide-[var(--border-subtle)] overflow-hidden">
          {!isSlimPackage ? (
            <label className="flex cursor-pointer items-center justify-between gap-4 p-4">
              <div className="flex items-center gap-1.5">
                <span className="text-[13px] font-medium text-[var(--ink-primary)]">{t('settings.quitAfterStartTitle')}</span>
                <InfoTip label={t('settings.quitAfterStartTitle')} text={t('settings.quitAfterStartInfo')} />
              </div>
              <Switch
                id="opt-quit"
                checked={config.quitAfterStart !== false}
                busy={busySwitch === 'quitAfterStart'}
                onCheckedChange={(on) => void handleToggle('quitAfterStart', on)}
              />
            </label>
          ) : (
            <label className="flex cursor-pointer items-center justify-between gap-4 p-4">
              <div className="flex items-center gap-1.5">
                <span className="text-[13px] font-medium text-[var(--ink-primary)]">{t('settings.closeToTrayTitle')}</span>
                <InfoTip label={t('settings.closeToTrayTitle')} text={t('settings.closeToTrayInfo')} />
              </div>
              <Switch
                id="opt-tray"
                checked={config.closeToTray !== false}
                busy={busySwitch === 'closeToTray'}
                onCheckedChange={(on) => void handleToggle('closeToTray', on)}
              />
            </label>
          )}
          <label className="flex cursor-pointer items-center justify-between gap-4 p-4">
            <div className="flex items-center gap-1.5">
              <span className="text-[13px] font-medium text-[var(--ink-primary)]">{t('settings.autoStartTitle')}</span>
              <InfoTip
                label={t('settings.autoStartTitle')}
                text={isSlimPackage ? t('settings.autoStartInfoSlim') : t('settings.autoStartInfoFull')}
              />
            </div>
            <Switch
              id="opt-auto"
              checked={config.autoStartDesktop !== false}
              busy={busySwitch === 'autoStartDesktop'}
              onCheckedChange={(on) => void handleToggle('autoStartDesktop', on)}
            />
          </label>
        </Card>
      </div>

      {/* Group 4: Maintenance & Plugin Diagnostics (moved out of primary rail!) */}
      <div id="settings-plugins" ref={pluginsRef} className="flex flex-col gap-2 scroll-mt-6">
        <span className="px-1 text-[12px] font-medium text-[var(--ink-tertiary)]">
          {t('settings.groupMaintenance')}
        </span>
        <Card className="overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] p-4">
            <p className="m-0 min-w-0 flex-1 text-[12px] leading-5 text-[var(--ink-secondary)]">
              {isRuntimeMissing ? t('settings.pluginsNeedInstallDesc') : forensicsSummary}
            </p>
            {!isRuntimeMissing ? (
              <Button
                id="btn-refresh-plugins"
                variant="secondary"
                size="sm"
                busy={forensicsLoading}
                busyLabel={t('common.refreshing')}
                onClick={() => void refreshPlugins()}
              >
                <RotateCw size={13} strokeWidth={1.75} trigger="auto" aria-hidden="true" />
                {t('common.refresh')}
              </Button>
            ) : null}
          </div>

          {!isRuntimeMissing ? (
            pluginRows.length === 0 ? (
              <div className="p-5 text-center text-[12px] text-[var(--ink-tertiary)]">
                {forensics ? t('plugins.none') : t('plugins.scanHint')}
              </div>
            ) : (
              <ul id="plugin-list" className="m-0 list-none divide-y divide-[var(--border-subtle)] p-0">
                {pluginRows.map((row) => {
                  const evidence = (forensics?.evidence ?? []).filter((e) => e.name === row.name && e.line).map((e) => e.line!);
                  return (
                    <li key={row.name} className="flex flex-wrap items-start justify-between gap-3 p-4">
                      <div className="flex min-w-0 flex-1 flex-col gap-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[13px] font-medium text-[var(--ink-primary)]">{row.name}</span>
                          {row.inBox ? <Badge variant="warning">{t('plugins.badge.builtin')}</Badge> : null}
                          {row.orphan ? <Badge variant="warning">{t('plugins.badge.orphan')}</Badge> : null}
                          {row.officialTemplate ? <Badge variant="neutral">{t('plugins.badge.template')}</Badge> : null}
                          {row.preset ? <Badge variant="neutral">{t('plugins.badge.preset')}</Badge> : null}
                          {row.disabled ? <Badge variant="neutral">{t('plugins.badge.disabled')}</Badge> : null}
                          {row.suspect ? <Badge variant="danger">{t('plugins.badge.suspect')}</Badge> : null}
                        </div>
                        {row.spec ? (
                          <span className="selectable truncate font-mono text-[11px] text-[var(--ink-tertiary)]">
                            {row.spec}
                          </span>
                        ) : null}
                        {evidence.map((line, i) => (
                          <pre
                            key={i}
                            className="selectable m-0 overflow-x-auto rounded-[var(--radius-xs)] bg-[var(--bg-surface-subtle)] px-2 py-1 font-mono text-[11px] leading-4 text-[var(--danger-text)] whitespace-pre-wrap break-all"
                          >
                            {line}
                          </pre>
                        ))}
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        {row.inBox ? (
                          <span className="text-[12px] text-[var(--ink-tertiary)]">{t('plugins.note.builtin')}</span>
                        ) : row.orphan ? (
                          <span className="text-[12px] text-[var(--ink-tertiary)]">{t('plugins.note.orphan')}</span>
                        ) : row.officialTemplate ? (
                          <span className="text-[12px] text-[var(--ink-tertiary)]">{t('plugins.note.template')}</span>
                        ) : row.disabled ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            busy={busyPlugin === `enablePlugin:${row.name}`}
                            disabled={Boolean(busyPlugin)}
                            onClick={() => void actPlugin('enablePlugin', row.name)}
                          >
                            {t('common.enable')}
                          </Button>
                        ) : (
                          <Button
                            variant="secondary"
                            size="sm"
                            busy={busyPlugin === `disablePlugin:${row.name}`}
                            disabled={Boolean(busyPlugin)}
                            onClick={() => void actPlugin('disablePlugin', row.name)}
                          >
                            {t('common.disable')}
                          </Button>
                        )}
                        {!row.preset && !row.orphan ? (
                          isSlimPackage ? (
                            <Button
                              variant="ghost"
                              size="sm"
                              title={t('plugins.removeInDesktopTitle')}
                              onClick={() => void handoffToDesktop('plugins')}
                            >
                              {t('plugins.removeInDesktop')}
                            </Button>
                          ) : (
                            <Button
                              variant="danger"
                              size="sm"
                              busy={busyPlugin === `removePlugin:${row.name}`}
                              disabled={Boolean(busyPlugin)}
                              onClick={() => void actPlugin('removePlugin', row.name)}
                            >
                              {t('common.remove')}
                            </Button>
                          )
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )
          ) : null}
        </Card>
      </div>
    </section>
  );
}
