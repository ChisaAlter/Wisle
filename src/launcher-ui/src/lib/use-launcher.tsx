import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  getRecoveryHelper,
  getShell,
  type ComponentRow,
  type ForensicsReport,
  type LauncherConfig,
  type LauncherStatus,
  type LocaleCode,
  type ProgressPayload,
  type ReleasesPayload,
  type ShellApi,
  type TabId,
  type ThemePreference,
  type UpdateCenterView,
  type UpdateCheckResult,
} from './shell-api';
import { formatError } from './errors';
import { useI18n } from '@/i18n';
import { ConfirmDialog, type ConfirmState } from '@/components/ui/alert-dialog';
import { ToastStack, type NoticeItem, type NoticeTone } from '@/components/ui/toast';

export interface ConfirmOptions {
  title: string;
  body: string;
  confirmText?: string;
  cancelText?: string | null;
  danger?: boolean;
  loading?: boolean;
}

export interface NoticeOptions {
  title?: string;
  body: string;
  detail?: string;
  tone?: NoticeTone;
  holdMs?: number | null;
}

export interface LauncherContextValue {
  shell: ShellApi | null;
  activeTab: TabId;
  setActiveTab: (tab: TabId) => void;
  focusPluginsRequested: number;
  openPluginDiagnostics: () => void;
  status: LauncherStatus | null;
  config: LauncherConfig;
  components: ComponentRow[];
  componentsLoaded: boolean;
  componentsFailed: boolean;
  componentsRefreshing: boolean;
  componentsBadgeCount: number;
  releases: ReleasesPayload | null;
  releasesLoading: boolean;
  forensics: ForensicsReport | null;
  forensicsLoading: boolean;
  updateCenterView: UpdateCenterView | null;
  updateCenterAvailable: boolean;
  lastUpdateCheck: UpdateCheckResult | null;
  updateCheckBusy: boolean;
  updateFailure: string;
  desktopOperation: { kind: 'starting' | 'stopping'; startedAt: number } | null;
  desktopElapsedSeconds: number;
  desktopActionError: string;
  setDesktopActionError: (msg: string) => void;
  desktopIsRunning: boolean;
  desktopActionBusy: boolean;
  isSlimPackage: boolean;
  isRuntimeMissing: boolean;
  launcherState: string;
  installBusy: boolean;
  installProgress: ProgressPayload | null;
  installError: string;
  installRuntime: () => Promise<void>;
  cancelRuntimeInstall: () => Promise<void>;
  updateBusy: boolean;
  updateProgress: ProgressPayload | null;
  updateTitle: string;
  installTag: (tag: string, kind: 'update' | 'switch') => Promise<void>;
  installDelta: (tag: string) => Promise<void>;
  openUpdateCenter: (action?: string, arg?: unknown) => Promise<boolean>;
  themePreference: ThemePreference;
  setThemePreference: (next: ThemePreference) => Promise<void>;
  setAppLocale: (next: LocaleCode) => Promise<void>;
  saveRoute: (routeId: string) => Promise<boolean>;
  saveBooleanSetting: (key: 'quitAfterStart' | 'closeToTray' | 'autoStartDesktop' | 'askOnUpdate', value: boolean) => Promise<boolean>;
  refreshStatus: () => Promise<void>;
  refreshComponents: (checkUpdates?: boolean, notifyError?: boolean) => Promise<void>;
  refreshReleases: () => Promise<void>;
  refreshPlugins: () => Promise<void>;
  checkUpdateNow: () => Promise<'current' | 'none' | 'available' | 'error' | 'handled'>;
  runDesktopAction: (method: 'startDesktop' | 'stopDesktop' | 'skipUserPlugins' | 'retryFullPlugins' | 'disableSuspectsAndStart', kind?: 'starting' | 'stopping', ...args: unknown[]) => Promise<Record<string, unknown> | undefined>;
  handoffToDesktop: (tab: 'import' | 'plugins') => Promise<void>;
  confirm: (options: ConfirmOptions) => Promise<boolean>;
  notify: (options: NoticeOptions) => void;
  onComponentProgress: (listener: (payload: ProgressPayload) => void) => () => void;
  onImportProgress: (listener: (payload: ProgressPayload) => void) => () => void;
  importResumeHint: boolean;
  clearImportResumeHint: () => void;
}

const LauncherContext = createContext<LauncherContextValue | null>(null);

function isDesktopRunning(state?: string): boolean {
  return state === 'ready' || state === 'starting' || state === 'running-external';
}

function resolveSystemDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function applyDarkDom(dark: boolean) {
  document.documentElement.toggleAttribute('data-ds-dark-theme', dark);
  document.body?.toggleAttribute('data-ds-dark-theme', dark);
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
}

export function LauncherProvider({ children }: { children: ReactNode }) {
  const { locale, setLocale, t } = useI18n();
  const shell = useMemo(() => getShell(), []);

  const [activeTab, setActiveTabState] = useState<TabId>('home');
  const [focusPluginsRequested, setFocusPluginsRequested] = useState(0);

  const [status, setStatus] = useState<LauncherStatus | null>(null);
  const [config, setConfig] = useState<LauncherConfig>({});
  const [themePreference, setThemePreferenceState] = useState<ThemePreference>('system');
  const [systemDark, setSystemDark] = useState<boolean>(() => {
    if (document.documentElement.hasAttribute('data-ds-dark-theme')) return true;
    return resolveSystemDark();
  });

  const [components, setComponents] = useState<ComponentRow[]>([]);
  const [componentsLoaded, setComponentsLoaded] = useState(false);
  const [componentsFailed, setComponentsFailed] = useState(false);
  const [componentsRefreshing, setComponentsRefreshing] = useState(false);

  const [releases, setReleases] = useState<ReleasesPayload | null>(null);
  const [releasesLoading, setReleasesLoading] = useState(false);

  const [forensics, setForensics] = useState<ForensicsReport | null>(null);
  const [forensicsLoading, setForensicsLoading] = useState(false);

  const [centerReady, setCenterReady] = useState(false);
  const [updateCenterView, setUpdateCenterView] = useState<UpdateCenterView | null>(null);
  const [lastUpdateCheck, setLastUpdateCheck] = useState<UpdateCheckResult | null>(null);
  const [updateCheckBusy, setUpdateCheckBusy] = useState(false);
  const [updateFailure, setUpdateFailure] = useState('');

  const [desktopOperation, setDesktopOperation] = useState<{ kind: 'starting' | 'stopping'; startedAt: number } | null>(null);
  const [desktopElapsedSeconds, setDesktopElapsedSeconds] = useState(0);
  const [desktopActionError, setDesktopActionError] = useState('');

  const [installBusy, setInstallBusy] = useState(false);
  const [installProgress, setInstallProgress] = useState<ProgressPayload | null>(null);
  const [installError, setInstallError] = useState('');

  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateProgress, setUpdateProgress] = useState<ProgressPayload | null>(null);
  const [updateTitle, setUpdateTitle] = useState('');

  const [importResumeHint, setImportResumeHint] = useState(false);

  // Serialized confirmation queue
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const confirmResolveRef = useRef<((ok: boolean) => void) | null>(null);
  const confirmQueueRef = useRef<Promise<void>>(Promise.resolve());

  // Toast stack
  const [notices, setNotices] = useState<NoticeItem[]>([]);
  const noticeSeqRef = useRef(0);

  // Concurrency guards
  const statusReqRef = useRef(0);
  const themeInFlightRef = useRef(0);
  const localeInFlightRef = useRef(0);
  const routeSaveGenRef = useRef(0);
  const lastIssuedRouteRef = useRef('');
  const lastCommittedRouteRef = useRef('');
  const componentListenersRef = useRef(new Set<(p: ProgressPayload) => void>());
  const importListenersRef = useRef(new Set<(p: ProgressPayload) => void>());
  const installBusyRef = useRef(false);
  installBusyRef.current = installBusy;

  const dismissNotice = useCallback((id: string) => {
    setNotices((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const notify = useCallback((options: NoticeOptions) => {
    const body = String(options.body ?? '').trim();
    if (!body) return;
    const tone: NoticeTone = options.tone ?? 'info';
    const holdMs = options.holdMs === null || options.holdMs === 0
      ? 0
      : (typeof options.holdMs === 'number' && options.holdMs > 0 ? options.holdMs : (tone === 'error' ? 7500 : 4200));
    const id = `notice-${++noticeSeqRef.current}`;
    setNotices((prev) => [...prev.slice(-4), { id, title: options.title, body, detail: options.detail, tone, holdMs }]);
  }, []);

  const confirm = useCallback((options: ConfirmOptions): Promise<boolean> => {
    return new Promise<boolean>((outerResolve) => {
      confirmQueueRef.current = confirmQueueRef.current.then(
        () => new Promise<void>((slotDone) => {
          confirmResolveRef.current = (ok: boolean) => {
            confirmResolveRef.current = null;
            setConfirmState(null);
            outerResolve(ok);
            slotDone();
          };
          setConfirmState({
            title: options.title,
            body: options.body,
            confirmText: options.confirmText ?? t('common.confirm'),
            cancelText: options.cancelText === undefined ? t('common.cancel') : options.cancelText,
            danger: options.danger,
            loading: options.loading,
          });
        }),
      );
    });
  }, [t]);

  const settleConfirm = useCallback((ok: boolean) => {
    if (confirmResolveRef.current) {
      confirmResolveRef.current(ok);
    }
  }, []);

  // Theme resolution (launcherTheme preference + OS/shell theme)
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, []);

  useEffect(() => {
    if (typeof shell?.onTheme !== 'function') return;
    const unsub = shell.onTheme((incoming) => {
      if (incoming?.scheme === 'dark') setSystemDark(true);
      else if (incoming?.scheme === 'light') setSystemDark(false);
    });
    return () => {
      if (typeof unsub === 'function') unsub();
    };
  }, [shell]);

  useEffect(() => {
    const dark = themePreference === 'dark' ? true : (themePreference === 'light' ? false : systemDark);
    applyDarkDom(dark);
  }, [themePreference, systemDark]);

  // Elapsed timer while starting/stopping desktop
  useEffect(() => {
    if (!desktopOperation) {
      setDesktopElapsedSeconds(0);
      return;
    }
    const tick = () => setDesktopElapsedSeconds(Math.floor((Date.now() - desktopOperation.startedAt) / 1000));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [desktopOperation]);

  const refreshStatus = useCallback(async () => {
    if (!shell?.launcherStatus) return;
    const req = ++statusReqRef.current;
    const routeGen = routeSaveGenRef.current;
    try {
      const nextStatus = await shell.launcherStatus();
      if (req !== statusReqRef.current) return;
      if (routeGen === routeSaveGenRef.current) {
        setStatus(nextStatus);
        if (typeof nextStatus?.downloadRoute === 'string') {
          lastCommittedRouteRef.current = nextStatus.downloadRoute;
          if (!lastIssuedRouteRef.current) {
            lastIssuedRouteRef.current = nextStatus.downloadRoute;
          }
        }
      } else {
        setStatus((prev) => (prev ? { ...nextStatus, downloadRoute: prev.downloadRoute } : nextStatus));
      }
      if (nextStatus?.forensics) {
        setForensics(nextStatus.forensics);
      }
      const cfg = nextStatus?.config ?? (shell.getConfig ? await shell.getConfig() : null);
      if (req !== statusReqRef.current) return;
      if (cfg) {
        setConfig(cfg);
        if (themeInFlightRef.current === 0 && (cfg.launcherTheme === 'light' || cfg.launcherTheme === 'dark' || cfg.launcherTheme === 'system')) {
          setThemePreferenceState(cfg.launcherTheme);
        }
        if (cfg.themeTokens?.scheme === 'dark' || cfg.themeTokens?.scheme === 'light') {
          setSystemDark(cfg.themeTokens.scheme === 'dark');
        }
        if (localeInFlightRef.current === 0 && (cfg.locale === 'en' || cfg.locale === 'zh')) {
          setLocale(cfg.locale);
        }
      }
      if (nextStatus?.pendingUpdateCheck) {
        setLastUpdateCheck(nextStatus.pendingUpdateCheck);
      }
    } catch {
      // Transient status read errors leave previous state intact.
    }
  }, [shell, setLocale]);

  const refreshComponents = useCallback(async (checkUpdates = false, notifyError = true) => {
    if (!shell?.componentsList) return;
    setComponentsRefreshing(true);
    try {
      const payload = await shell.componentsList(checkUpdates ? { refresh: true } : undefined);
      const rows = Array.isArray(payload?.components) ? payload.components : [];
      setComponents(rows);
      setComponentsLoaded(true);
      setComponentsFailed(false);
    } catch (error) {
      setComponentsFailed(true);
      if (notifyError) {
        notify({
          title: t('comp.refreshFailedTitle'),
          body: formatError(error, locale, t('comp.listFailed')),
          tone: 'error',
        });
      }
    } finally {
      setComponentsRefreshing(false);
    }
  }, [shell, locale, notify, t]);

  const refreshReleases = useCallback(async () => {
    if (!shell?.listReleases) return;
    setReleasesLoading(true);
    try {
      const payload = await shell.listReleases();
      setReleases(payload);
    } catch (error) {
      notify({ body: formatError(error, locale), tone: 'error' });
    } finally {
      setReleasesLoading(false);
    }
  }, [shell, locale, notify]);

  const refreshPlugins = useCallback(async () => {
    if (!shell?.pluginForensics) return;
    setForensicsLoading(true);
    try {
      const payload = await shell.pluginForensics();
      setForensics(payload);
    } catch (error) {
      notify({ body: formatError(error, locale), tone: 'error' });
    } finally {
      setForensicsLoading(false);
    }
  }, [shell, locale, notify]);

  const setActiveTab = useCallback((tab: TabId) => {
    setActiveTabState(tab);
    if (tab === 'home') {
      void refreshStatus();
      void refreshComponents(false, false);
    } else if (tab === 'components') {
      void refreshComponents(false, true);
    } else if (tab === 'versions') {
      void refreshReleases();
    } else if (tab === 'settings') {
      void refreshPlugins();
    }
  }, [refreshStatus, refreshComponents, refreshReleases, refreshPlugins]);

  const openPluginDiagnostics = useCallback(() => {
    setActiveTabState('settings');
    setFocusPluginsRequested((n) => n + 1);
    void refreshPlugins();
  }, [refreshPlugins]);

  // Initial load — run ONCE on mount, not whenever locale changes!
  useEffect(() => {
    void refreshStatus();
    void refreshComponents(false, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // IPC subscriptions
  useEffect(() => {
    if (!shell) return;
    const unsubs: Array<() => void> = [];
    const add = (u: (() => void) | void) => { if (typeof u === 'function') unsubs.push(u); };

    add(shell.onShowTab?.((payload) => {
      const raw = payload?.tab;
      if (raw === 'plugins') {
        openPluginDiagnostics();
      } else if (raw === 'home' || raw === 'components' || raw === 'versions' || raw === 'import' || raw === 'settings') {
        setActiveTab(raw);
      }
    }));

    add(shell.onDesktopFailed?.((payload) => {
      setDesktopActionError(payload?.error || formatError('runtime-exited', locale));
      setActiveTabState('home');
      void refreshStatus();
      void refreshPlugins();
    }));

    add(shell.onDesktopReady?.(() => {
      setDesktopActionError('');
      void refreshStatus();
      void refreshComponents(false, false);
    }));

    add(shell.onDesktopStopped?.(() => {
      void refreshStatus();
      void refreshComponents(false, false);
    }));

    add(shell.onLauncherHint?.((payload) => {
      if (payload?.importResume) {
        setImportResumeHint(true);
        notify({ body: t('import.resumeHint'), tone: 'info' });
      } else if (payload?.check) {
        setLastUpdateCheck(payload.check);
        setUpdateFailure('');
        if (payload.check.hint || payload.check.status === 'error') {
          const msg = payload.check.hint || formatError(payload.check, locale);
          if (payload.check.status === 'error') {
            setUpdateFailure(msg);
          } else {
            notify({ body: msg, tone: 'info' });
          }
        }
      }
      void refreshStatus();
    }));

    add(shell.onAppConfirm?.((payload) => {
      const id = payload?.id;
      void confirm({
        title: payload?.title || '',
        body: payload?.body || '',
        confirmText: payload?.confirmText,
        cancelText: payload?.cancelText,
        danger: payload?.danger === true,
      }).then((ok) => {
        void shell.respondAppConfirm?.({ id, ok });
      });
    }));

    if (shell.updateCenter) {
      add(shell.updateCenter.onState((view) => {
        setCenterReady(true);
        setUpdateCenterView(view);
      }));
      void shell.updateCenter.state()
        .then((view) => {
          setCenterReady(true);
          setUpdateCenterView(view);
        })
        .catch(() => {});
    }

    add(shell.onUpdateProgress?.((payload) => {
      if (installBusyRef.current) {
        setInstallProgress(payload);
      } else {
        setUpdateProgress(payload);
      }
    }));

    add(shell.onComponentsProgress?.((payload) => {
      componentListenersRef.current.forEach((fn) => fn(payload));
      if (payload?.phase === 'done' || payload?.phase === 'error') {
        void refreshComponents(false, false);
      }
    }));

    add(shell.onImportProgress?.((payload) => {
      importListenersRef.current.forEach((fn) => fn(payload));
    }));

    // Foreground refresh throttle
    let lastRefreshAt = 0;
    const onForeground = () => {
      if (document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastRefreshAt < 1500) return;
      lastRefreshAt = now;
      void refreshStatus();
      void refreshComponents(false, false);
    };
    window.addEventListener('focus', onForeground);
    document.addEventListener('visibilitychange', onForeground);

    return () => {
      unsubs.forEach((fn) => fn());
      window.removeEventListener('focus', onForeground);
      document.removeEventListener('visibilitychange', onForeground);
    };
  }, [shell, locale, notify, t, confirm, setActiveTab, openPluginDiagnostics, refreshStatus, refreshComponents, refreshPlugins]);

  const setThemePreference = useCallback(async (next: ThemePreference) => {
    const prev = themePreference;
    statusReqRef.current += 1;
    themeInFlightRef.current += 1;
    setThemePreferenceState(next);
    if (!shell?.saveLauncherConfig) {
      themeInFlightRef.current -= 1;
      return;
    }
    try {
      const res = await shell.saveLauncherConfig({ launcherTheme: next });
      if (res && res.ok === false) {
        throw new Error(String(res.error ?? 'save-failed'));
      }
      setConfig((c) => ({ ...c, launcherTheme: next }));
    } catch (error) {
      setThemePreferenceState(prev);
      notify({ body: formatError(error, locale, t('settings.saveFailed')), tone: 'error' });
    } finally {
      themeInFlightRef.current -= 1;
    }
  }, [shell, themePreference, locale, notify, t]);

  const setAppLocale = useCallback(async (next: LocaleCode) => {
    const prev = locale;
    statusReqRef.current += 1;
    localeInFlightRef.current += 1;
    setLocale(next);
    if (!shell?.saveLauncherConfig) {
      localeInFlightRef.current -= 1;
      return;
    }
    try {
      const res = await shell.saveLauncherConfig({ locale: next });
      if (res && res.ok === false) {
        throw new Error(String(res.error ?? 'save-failed'));
      }
      setConfig((c) => ({ ...c, locale: next }));
    } catch (error) {
      setLocale(prev);
      notify({ body: formatError(error, prev, t('settings.saveFailed')), tone: 'error' });
    } finally {
      localeInFlightRef.current -= 1;
    }
  }, [shell, locale, setLocale, notify, t]);

  // Serialized route save (never drops latest rapid pick or locks after refusal)
  const saveRoute = useCallback(async (routeId: string): Promise<boolean> => {
    if (!routeId || routeId === lastIssuedRouteRef.current) return false;
    if (!shell?.saveLauncherConfig) return false;
    const gen = ++routeSaveGenRef.current;
    lastIssuedRouteRef.current = routeId;
    setStatus((prev) => (prev ? { ...prev, downloadRoute: routeId } : prev));
    try {
      const res = await shell.saveLauncherConfig({ downloadRoute: routeId });
      if (res && res.ok === false) {
        throw new Error(String(res.error ?? 'save-refused'));
      }
      if (gen === routeSaveGenRef.current) {
        lastCommittedRouteRef.current = routeId;
        await refreshStatus();
        void refreshComponents(true, false);
        if (activeTab === 'versions') void refreshReleases();
      }
      return true;
    } catch (error) {
      if (gen === routeSaveGenRef.current) {
        const fallback = lastCommittedRouteRef.current;
        lastIssuedRouteRef.current = fallback;
        setStatus((prev) => (prev ? { ...prev, downloadRoute: fallback } : prev));
        notify({ body: formatError(error, locale, t('settings.saveFailed')), tone: 'error' });
      }
      return false;
    }
  }, [shell, activeTab, locale, notify, t, refreshStatus, refreshComponents, refreshReleases]);

  const saveBooleanSetting = useCallback(async (
    key: 'quitAfterStart' | 'closeToTray' | 'autoStartDesktop' | 'askOnUpdate',
    value: boolean,
  ): Promise<boolean> => {
    if (!shell?.saveLauncherConfig) return false;
    const prev = config[key];
    setConfig((c) => ({ ...c, [key]: value }));
    try {
      const res = await shell.saveLauncherConfig({ [key]: value });
      if (res && res.ok === false) {
        throw new Error(String(res.error ?? 'save-failed'));
      }
      return true;
    } catch (error) {
      setConfig((c) => ({ ...c, [key]: prev }));
      notify({ body: formatError(error, locale, t('settings.saveFailed')), tone: 'error' });
      return false;
    }
  }, [shell, config, locale, notify, t]);

  const openUpdateCenter = useCallback(async (action?: string, arg?: unknown): Promise<boolean> => {
    if (!centerReady || !shell?.updateCenter) return false;
    try {
      await shell.updateCenter.open();
      if (action) await shell.updateCenter.command(action, arg);
    } catch (error) {
      notify({ body: formatError(error, locale, t('center.openFailed')), tone: 'error' });
    }
    return true;
  }, [centerReady, shell, locale, notify, t]);

  const checkUpdateNow = useCallback(async (): Promise<'current' | 'none' | 'available' | 'error' | 'handled'> => {
    if (await openUpdateCenter('check')) return 'handled';
    if (!shell?.checkUpdate || updateCheckBusy) return 'handled';
    setUpdateCheckBusy(true);
    setUpdateFailure('');
    try {
      const result = await shell.checkUpdate();
      setLastUpdateCheck(result);
      void refreshStatus();
      if (result?.status === 'installed') {
        notify({ title: t('update.installedTitle'), body: result.hint || t('update.installedBody'), tone: 'success' });
        return 'handled';
      }
      if (result?.status === 'current') return 'current';
      if (result?.status === 'none') return 'none';
      if (result?.status === 'available' || Boolean(result?.latest || result?.stableVersion)) {
        if (result?.status !== 'error') {
          return 'available';
        }
      }
      const msg = result?.hint || formatError(result, locale);
      setUpdateFailure(msg);
      return 'error';
    } catch (error) {
      const msg = formatError(error, locale);
      setUpdateFailure(msg);
      return 'error';
    } finally {
      setUpdateCheckBusy(false);
    }
  }, [shell, updateCheckBusy, locale, t, notify, openUpdateCenter, refreshStatus]);

  const installRuntime = useCallback(async () => {
    if (!shell?.installRuntime || installBusy) return;
    const route = status?.downloadRoute || '';
    if (!route) {
      notify({ body: t('home.selectRouteFirst'), tone: 'warning' });
      return;
    }
    setInstallBusy(true);
    setInstallError('');
    setInstallProgress({ phase: 'resolve' });
    try {
      const res = await shell.installRuntime({ route });
      if (res?.manualInstall) {
        setInstallProgress({ phase: 'waiting', message: String(res.message || t('progress.manualInstall')) });
      } else if (res?.status === 'installed') {
        setInstallProgress({ phase: 'done', message: t('progress.installedWithVersion', { version: String((res.installed as Record<string, unknown> | undefined)?.version ?? '') }) });
        void refreshStatus();
      } else if (res?.cancelled) {
        setInstallProgress({ phase: 'cancelled', message: String(res.message || t('progress.phase.cancelled')) });
      } else if (res?.status === 'waiting' || res?.status === 'quit-pending' || res?.launched === true) {
        setInstallProgress({ phase: 'waiting', message: String(res.message || t('progress.waitFallback')) });
      } else if (res?.ok === false || res?.status === 'error') {
        const msg = formatError(res, locale);
        setInstallError(msg);
        setInstallProgress({ phase: 'error', message: msg });
      }
    } catch (error) {
      const msg = formatError(error, locale);
      setInstallError(msg);
      setInstallProgress({ phase: 'error', message: msg });
    } finally {
      setInstallBusy(false);
    }
  }, [shell, installBusy, status?.downloadRoute, locale, t, notify, refreshStatus]);

  const cancelRuntimeInstall = useCallback(async () => {
    if (!shell?.cancelRuntimeInstall) return;
    try {
      const res = await shell.cancelRuntimeInstall();
      if (res && res.ok === false) {
        notify({ body: formatError(res, locale, t('progress.cancelError')), tone: 'error' });
      }
    } catch (error) {
      notify({ body: formatError(error, locale, t('progress.cancelError')), tone: 'error' });
    }
  }, [shell, locale, t, notify]);

  const installTag = useCallback(async (tag: string, kind: 'update' | 'switch') => {
    if (tag && await openUpdateCenter('installVersion', tag)) return;
    if (!shell?.installRelease || !tag || updateBusy) return;
    setUpdateBusy(true);
    setUpdateTitle(kind === 'update' ? t('progress.updatingTo', { tag }) : t('progress.installingTag', { tag }));
    setUpdateProgress({ phase: 'resolve' });
    try {
      const res = await shell.installRelease(tag);
      if (res?.manualInstall) {
        setUpdateProgress({ phase: 'waiting', message: String(res.message || t('progress.manualInstall')) });
      } else if (res?.status === 'installed') {
        const ver = String((res.installed as Record<string, unknown> | undefined)?.version ?? tag).replace(/^v/i, '');
        setUpdateProgress({ phase: 'done', message: t('progress.installedWithVersion', { version: ver }) });
        void refreshStatus();
        void refreshReleases();
      } else if (res?.cancelled) {
        setUpdateProgress({ phase: 'cancelled', message: String(res.message || t('progress.phase.cancelled')) });
      } else if (res?.status === 'waiting' || res?.status === 'quit-pending' || res?.launched === true || res?.ok === true) {
        setUpdateProgress({ phase: 'waiting', message: String(res.message || t('progress.launchWait')) });
      } else if (res?.ok === false || res?.status === 'error') {
        const msg = formatError(res, locale);
        setUpdateProgress({ phase: 'error', message: msg });
        notify({ body: msg, tone: 'error' });
      }
    } catch (error) {
      const msg = formatError(error, locale);
      setUpdateProgress({ phase: 'error', message: msg });
      notify({ body: msg, tone: 'error' });
    } finally {
      setUpdateBusy(false);
    }
  }, [shell, updateBusy, locale, t, notify, openUpdateCenter, refreshStatus, refreshReleases]);

  const installDelta = useCallback(async (tag: string) => {
    if (!shell?.installDelta || !tag || updateBusy) return;
    setUpdateBusy(true);
    setUpdateTitle(t('progress.deltaUpdatingTo', { tag }));
    setUpdateProgress({ phase: 'resolve', mode: 'delta' });
    try {
      const res = await shell.installDelta(tag);
      if ((res?.mode === 'delta' && res?.ok === true) || res?.status === 'applied' || res?.status === 'installed') {
        const rawVer = (res.installed as Record<string, unknown> | undefined)?.version ?? res.version ?? res.to ?? tag;
        const ver = String(rawVer).replace(/^v/i, '');
        setUpdateProgress({
          phase: 'done',
          mode: String(res.mode || 'delta'),
          message: res.mode === 'full' ? t('progress.installedWithVersion', { version: ver }) : t('progress.deltaUpdated', { version: ver }),
        });
        void refreshStatus();
        void refreshReleases();
      } else if (res?.cancelled) {
        setUpdateProgress({ phase: 'cancelled', message: String(res.message || t('progress.phase.cancelled')) });
      } else if (res?.mode === 'full' && (res.status === 'waiting' || res.status === 'quit-pending' || res.status === 'fallback-full' || res.launched === true)) {
        setUpdateProgress({ phase: 'waiting', mode: 'full', message: String(res.message || t('progress.waitFallback')) });
      } else {
        const msg = t('progress.deltaFallbackHint', { msg: formatError(res, locale) });
        setUpdateProgress({ phase: 'error', mode: 'delta', message: msg });
        notify({ body: msg, tone: 'error' });
      }
    } catch (error) {
      const msg = formatError(error, locale);
      setUpdateProgress({ phase: 'error', message: msg });
      notify({ body: msg, tone: 'error' });
    } finally {
      setUpdateBusy(false);
    }
  }, [shell, updateBusy, locale, t, notify, refreshStatus, refreshReleases]);

  const desktopActionBusy = Boolean(desktopOperation) || ['starting', 'stopping'].includes(status?.desktop?.state ?? '');

  const runDesktopAction = useCallback(async (
    method: 'startDesktop' | 'stopDesktop' | 'skipUserPlugins' | 'retryFullPlugins' | 'disableSuspectsAndStart',
    kind: 'starting' | 'stopping' = 'starting',
    ...args: unknown[]
  ): Promise<Record<string, unknown> | undefined> => {
    const fn = shell?.[method] as ((...a: unknown[]) => Promise<Record<string, unknown>>) | undefined;
    if (desktopActionBusy || typeof fn !== 'function') return undefined;
    setDesktopOperation({ kind, startedAt: Date.now() });
    setDesktopActionError('');
    statusReqRef.current += 1;
    let result: Record<string, unknown> | undefined;
    try {
      result = await fn(...args);
      if (result?.ok === false) {
        setDesktopActionError(formatError(result, locale));
      } else if (method === 'disableSuspectsAndStart' && result?.harnessRestarted === false) {
        setDesktopActionError(formatError(result.error, locale));
      }
    } catch (error) {
      setDesktopActionError(formatError(error, locale));
    } finally {
      setDesktopOperation(null);
      await refreshStatus();
    }
    return result;
  }, [shell, desktopActionBusy, locale, refreshStatus]);

  const handoffToDesktop = useCallback(async (tab: 'import' | 'plugins') => {
    if (!shell?.startDesktop) {
      notify({ body: formatError('runtime-not-installed', locale), tone: 'error' });
      return;
    }
    try {
      const res = await shell.startDesktop({ tab });
      if (res && res.ok === false) {
        notify({ body: formatError(res, locale), tone: 'error' });
      }
      void refreshStatus();
    } catch (error) {
      notify({ body: formatError(error, locale), tone: 'error' });
    }
  }, [shell, locale, notify, refreshStatus]);

  const onComponentProgress = useCallback((listener: (payload: ProgressPayload) => void) => {
    componentListenersRef.current.add(listener);
    return () => { componentListenersRef.current.delete(listener); };
  }, []);

  const onImportProgress = useCallback((listener: (payload: ProgressPayload) => void) => {
    importListenersRef.current.add(listener);
    return () => { importListenersRef.current.delete(listener); };
  }, []);

  const isSlimPackage = status?.launcherPackage === true;
  const isRuntimeMissing = isSlimPackage && status?.installed?.registeredInstall === false;
  const desktopIsRunning = !desktopActionBusy && isDesktopRunning(status?.desktop?.state);

  const launcherState = useMemo(() => {
    if (desktopActionBusy) return desktopOperation?.kind || status?.desktop?.state || 'starting';
    const helper = getRecoveryHelper();
    const recovery = status?.recovery || status?.desktop?.pluginRecovery;
    if (helper?.shouldShowRecovery?.(status?.lastStart, recovery, status?.forensics, status?.desktop)) {
      return 'recovery';
    }
    if (isDesktopRunning(status?.desktop?.state)) return 'running';
    if (installBusy) return 'downloading';
    if (isRuntimeMissing) return 'notinstalled';
    return 'installed';
  }, [desktopActionBusy, desktopOperation, status, installBusy, isRuntimeMissing]);

  const componentsBadgeCount = useMemo(() => {
    if (componentsLoaded) {
      return components.filter((row) => row && (row.updateAvailable === true || row.state === 'error')).length;
    }
    const raw = status?.components;
    const rows = Array.isArray(raw) ? raw : (Array.isArray(raw?.items) ? raw.items : []);
    return rows.filter((row) => row && (row.updateAvailable === true || row.state === 'error')).length;
  }, [components, componentsLoaded, status?.components]);

  useEffect(() => {
    document.body.dataset.launcherState = launcherState;
  }, [launcherState]);

  const value = useMemo<LauncherContextValue>(() => ({
    shell,
    activeTab,
    setActiveTab,
    focusPluginsRequested,
    openPluginDiagnostics,
    status,
    config,
    components,
    componentsLoaded,
    componentsFailed,
    componentsRefreshing,
    componentsBadgeCount,
    releases,
    releasesLoading,
    forensics,
    forensicsLoading,
    updateCenterView,
    updateCenterAvailable: centerReady && Boolean(shell?.updateCenter),
    lastUpdateCheck,
    updateCheckBusy,
    updateFailure,
    desktopOperation,
    desktopElapsedSeconds,
    desktopActionError,
    setDesktopActionError,
    desktopIsRunning,
    desktopActionBusy,
    isSlimPackage,
    isRuntimeMissing,
    launcherState,
    installBusy,
    installProgress,
    installError,
    installRuntime,
    cancelRuntimeInstall,
    updateBusy,
    updateProgress,
    updateTitle,
    installTag,
    installDelta,
    openUpdateCenter,
    themePreference,
    setThemePreference,
    setAppLocale,
    saveRoute,
    saveBooleanSetting,
    refreshStatus,
    refreshComponents,
    refreshReleases,
    refreshPlugins,
    checkUpdateNow,
    runDesktopAction,
    handoffToDesktop,
    confirm,
    notify,
    onComponentProgress,
    onImportProgress,
    importResumeHint,
    clearImportResumeHint: () => setImportResumeHint(false),
  }), [
    shell, activeTab, setActiveTab, focusPluginsRequested, openPluginDiagnostics,
    status, config, components, componentsLoaded, componentsFailed, componentsRefreshing, componentsBadgeCount,
    releases, releasesLoading, forensics, forensicsLoading,
    updateCenterView, centerReady, lastUpdateCheck, updateCheckBusy, updateFailure,
    desktopOperation, desktopElapsedSeconds, desktopActionError, desktopIsRunning, desktopActionBusy,
    isSlimPackage, isRuntimeMissing, launcherState,
    installBusy, installProgress, installError, installRuntime, cancelRuntimeInstall,
    updateBusy, updateProgress, updateTitle, installTag, installDelta, openUpdateCenter,
    themePreference, setThemePreference, setAppLocale, saveRoute, saveBooleanSetting,
    refreshStatus, refreshComponents, refreshReleases, refreshPlugins, checkUpdateNow,
    runDesktopAction, handoffToDesktop, confirm, notify, onComponentProgress, onImportProgress, importResumeHint,
  ]);

  return (
    <LauncherContext.Provider value={value}>
      {children}
      <ConfirmDialog state={confirmState} onSettle={settleConfirm} />
      <ToastStack notices={notices} onDismiss={dismissNotice} />
    </LauncherContext.Provider>
  );
}

export function useLauncher(): LauncherContextValue {
  const ctx = useContext(LauncherContext);
  if (!ctx) throw new Error('useLauncher must be used inside LauncherProvider');
  return ctx;
}
