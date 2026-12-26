export type TabId = 'home' | 'components' | 'versions' | 'import' | 'settings';
export type ThemePreference = 'system' | 'light' | 'dark';
export type LocaleCode = 'zh' | 'en';

export interface RouteInfo {
  id: string;
  label: string;
  detail?: string;
  verified?: boolean;
}

export interface LauncherConfig {
  locale?: LocaleCode;
  launcherTheme?: ThemePreference;
  downloadRoute?: string;
  quitAfterStart?: boolean;
  closeToTray?: boolean;
  autoStartDesktop?: boolean;
  askOnUpdate?: boolean;
  appVersion?: string;
  themeTokens?: { scheme?: 'dark' | 'light' };
  [key: string]: unknown;
}

export interface InstalledInfo {
  registeredInstall?: boolean;
  runningFromSource?: boolean;
  version?: string;
  installPath?: string;
  uninstallAvailable?: boolean;
  uninstallUsesSettings?: boolean;
  uninstallNote?: string;
}

export interface DesktopState {
  state?: 'ready' | 'starting' | 'stopping' | 'error' | 'stopped' | 'idle' | 'running-external' | string;
  pluginRecovery?: { skipUserPlugins?: boolean; at?: unknown };
}

export interface ForensicsPlugin {
  name: string;
  spec?: string;
  inBox?: boolean;
  orphan?: boolean;
  officialTemplate?: boolean;
  preset?: boolean;
  disabled?: boolean;
  suspect?: boolean;
}

export interface ForensicsReport {
  genericCause?: string;
  desktopRuntimeDamage?: boolean;
  pluginTreeFailure?: boolean;
  suspects?: Array<{ name?: string } | string>;
  plugins?: ForensicsPlugin[];
  orphanSuspects?: ForensicsPlugin[];
  evidence?: Array<{ name?: string; line?: string }>;
  recovery?: { skipUserPlugins?: boolean; at?: unknown };
  summary?: string;
}

export interface ComponentRow {
  id: string;
  name?: string;
  description?: string;
  version?: string;
  installedVersion?: string;
  previousVersion?: string;
  latest?: string;
  state?: 'available' | 'installed' | 'stopped' | 'running' | 'error' | 'unsupported' | string;
  ownership?: 'external' | 'external-ui-companion' | 'managed-shared-config' | 'managed' | string;
  source?: 'official' | 'bundled' | string;
  kind?: 'service' | 'tool' | string;
  enabled?: boolean;
  configurable?: boolean;
  orphan?: boolean;
  updateAvailable?: boolean;
  message?: string;
  actionLabels?: { start?: string; stop?: string };
  capabilities?: {
    canInstall?: boolean;
    canStart?: boolean;
    canStop?: boolean;
    canOpen?: boolean;
    canUpdate?: boolean;
    canRollback?: boolean;
    canUninstall?: boolean;
    canDeleteData?: boolean;
  };
}

export interface LauncherStatus {
  ok?: boolean;
  version?: string;
  launcherPackage?: boolean;
  installed?: InstalledInfo;
  desktop?: DesktopState;
  config?: LauncherConfig;
  routes?: RouteInfo[];
  downloadRoute?: string;
  recovery?: { skipUserPlugins?: boolean; at?: unknown };
  lastStart?: { ok?: boolean; at?: unknown; error?: string; [key: string]: unknown };
  forensics?: ForensicsReport;
  components?: { items?: ComponentRow[] } | ComponentRow[];
  pendingUpdateCheck?: UpdateCheckResult | null;
  deltas?: Record<string, DeltaInfo> | { available?: DeltaInfo[] } | DeltaInfo[];
}

export interface DeltaInfo {
  tag?: string;
  name?: string;
  assetName?: string;
  size?: number;
}

export interface ReleaseRow {
  tag?: string;
  version?: string;
  current?: boolean;
  newer?: boolean;
  prerelease?: boolean;
  installable?: boolean;
  publishedAt?: string;
  assetName?: string;
  assetSize?: number;
  notes?: unknown;
  delta?: DeltaInfo | null;
}

export interface ReleasesPayload {
  status?: string;
  message?: string;
  current?: string;
  installed?: InstalledInfo;
  releases?: ReleaseRow[];
  deltas?: Record<string, DeltaInfo> | { available?: DeltaInfo[] } | DeltaInfo[];
}

export interface UpdateCheckResult {
  status?: string;
  latest?: string;
  stableVersion?: string;
  currentVersion?: string;
  current?: string;
  hint?: string;
  message?: string;
  error?: string;
}

export interface UpdateCenterView {
  phase?: 'available' | 'downloading' | 'paused' | 'verifying' | 'ready' | 'installing' | 'error' | string;
  current?: string;
  target?: { version?: string };
  progress?: { received?: number; total?: number };
}

export interface ProgressPayload {
  phase?: string;
  stage?: string;
  retrying?: boolean;
  attempt?: number;
  maxAttempts?: number;
  received?: number;
  total?: number;
  bytesPerSecond?: number;
  percent?: number;
  differential?: boolean;
  delta?: boolean;
  mode?: string;
  installerDone?: boolean;
  elapsedMs?: number;
  message?: string;
  error?: string;
  id?: string;
  op?: string;
  done?: number;
  rel?: string;
  name?: string;
  ref?: string;
}

export interface ImportSessionRow {
  rel: string;
  id?: string;
  title?: string;
  cwd?: string;
  createdAt?: number;
  unsupported?: boolean;
  mixedEncoding?: boolean;
  compressedLog?: boolean;
  conflict?: boolean;
}

export interface ImportSkillRow {
  id: string;
  name?: string;
  displayName?: string;
  source?: string;
  sourceCollision?: string[];
  conflict?: boolean;
}

export interface ImportPluginRow {
  name: string;
  spec?: string;
  installedSpec?: string;
  skipped?: boolean;
  reason?: string;
  targetUnreadable?: boolean;
  alreadyInstalled?: boolean;
  conflict?: boolean;
}

export interface ImportMcpRow {
  id: string;
  name?: string;
  enabled?: boolean;
  transport?: string;
  endpoint?: string;
  hasSecrets?: boolean;
  conflict?: boolean;
}

export interface ImportSettingRow {
  id: string;
  active?: boolean;
  unsupported?: boolean;
  credentialRefs?: string[];
  conflict?: boolean;
}

export interface ImportPresetRow {
  id: string;
  broken?: boolean;
  conflict?: boolean;
}

export interface ImportScanPayload {
  ok?: boolean;
  homeDir?: string;
  sourceHome?: string;
  sourceHasData?: boolean;
  destEmpty?: boolean;
  hasAttachments?: boolean;
  ideSources?: Array<{ preset: string; mcpCount?: number; skillDirCount?: number }>;
  sessions?: ImportSessionRow[];
  skills?: ImportSkillRow[];
  plugins?: ImportPluginRow[];
  mcp?: ImportMcpRow[];
  settings?: ImportSettingRow[];
  presets?: ImportPresetRow[];
}

export interface WindowState {
  maximized?: boolean;
  fullscreen?: boolean;
}

export interface ShellApi {
  platform?: string;
  windowAction?: (action: 'minimize' | 'maximize' | 'close') => Promise<unknown>;
  getWindowState?: () => Promise<WindowState>;
  onWindowState?: (cb: (state: WindowState) => void) => (() => void) | void;
  getConfig?: () => Promise<LauncherConfig>;
  saveLauncherConfig?: (patch: Record<string, unknown>) => Promise<Record<string, unknown>>;
  launcherStatus?: () => Promise<LauncherStatus>;
  onTheme?: (cb: (theme: { scheme?: 'dark' | 'light' }) => void) => (() => void) | void;
  onLocale?: (cb: (locale: string) => void) => (() => void) | void;
  checkUpdate?: () => Promise<UpdateCheckResult>;
  installUpdate?: () => Promise<Record<string, unknown>>;
  onUpdateProgress?: (cb: (payload: ProgressPayload) => void) => (() => void) | void;
  updateCenter?: {
    state: () => Promise<UpdateCenterView>;
    command: (action: string, arg?: unknown) => Promise<unknown>;
    open: () => Promise<unknown>;
    onState: (cb: (view: UpdateCenterView) => void) => (() => void) | void;
  };
  scanImport?: (options: Record<string, unknown>) => Promise<ImportScanPayload>;
  runImport?: (options: Record<string, unknown>) => Promise<Record<string, unknown>>;
  cancelImport?: (options?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  onImportProgress?: (cb: (payload: ProgressPayload) => void) => (() => void) | void;
  pickImportSource?: () => Promise<string | null>;
  pickSkillDir?: () => Promise<string | null>;
  listReleases?: () => Promise<ReleasesPayload>;
  installRelease?: (tag: string) => Promise<Record<string, unknown>>;
  installDelta?: (tag: string) => Promise<Record<string, unknown>>;
  installRuntime?: (options: Record<string, unknown>) => Promise<Record<string, unknown>>;
  cancelRuntimeInstall?: () => Promise<Record<string, unknown>>;
  uninstallApp?: () => Promise<Record<string, unknown>>;
  pluginForensics?: () => Promise<ForensicsReport>;
  disablePlugin?: (name: string) => Promise<Record<string, unknown>>;
  enablePlugin?: (name: string) => Promise<Record<string, unknown>>;
  removePlugin?: (name: string) => Promise<Record<string, unknown>>;
  disableSuspectsAndStart?: (names: string[]) => Promise<Record<string, unknown>>;
  startDesktop?: (options?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  stopDesktop?: () => Promise<Record<string, unknown>>;
  skipUserPlugins?: () => Promise<Record<string, unknown>>;
  retryFullPlugins?: () => Promise<Record<string, unknown>>;
  componentsList?: (options?: { refresh?: boolean }) => Promise<{ components?: ComponentRow[] }>;
  componentsInstall?: (id: string) => Promise<Record<string, unknown>>;
  componentsStart?: (id: string) => Promise<Record<string, unknown>>;
  componentsStop?: (id: string) => Promise<Record<string, unknown>>;
  componentsUpdate?: (id: string) => Promise<Record<string, unknown>>;
  componentsRollback?: (id: string) => Promise<Record<string, unknown>>;
  componentsUninstall?: (arg: string | { id: string; removeData?: boolean }) => Promise<Record<string, unknown>>;
  componentsUninstallInfo?: (id: string) => Promise<Record<string, unknown>>;
  componentsOpen?: (id: string) => Promise<Record<string, unknown>>;
  onComponentsProgress?: (cb: (payload: ProgressPayload) => void) => (() => void) | void;
  onDesktopFailed?: (cb: (payload: { error?: string }) => void) => (() => void) | void;
  onDesktopReady?: (cb: () => void) => (() => void) | void;
  onDesktopStopped?: (cb: () => void) => (() => void) | void;
  onShowTab?: (cb: (payload: { tab?: string }) => void) => (() => void) | void;
  onLauncherHint?: (cb: (payload: { importResume?: boolean; check?: UpdateCheckResult }) => void) => (() => void) | void;
  onAppConfirm?: (cb: (payload: { id?: string; title?: string; body?: string; confirmText?: string; cancelText?: string; danger?: boolean }) => void) => (() => void) | void;
  respondAppConfirm?: (payload: { id?: string; ok: boolean }) => Promise<unknown>;
}

export interface RecoveryGuidance {
  kind: 'disable' | 'skip';
  title: string;
  body: string;
  confirmText: string;
  danger?: boolean;
  names: string[];
}

export function getShell(): ShellApi | null {
  if (typeof window === 'undefined') return null;
  return (window as unknown as { shell?: ShellApi }).shell ?? null;
}

export type RecoveryLocaleOpt = LocaleCode | { locale?: LocaleCode };

export function getRecoveryHelper(): {
  startupRecoveryGuidance?: (status: LauncherStatus | null, opts?: RecoveryLocaleOpt) => RecoveryGuidance | null;
  shouldShowRecovery?: (lastStart: unknown, recovery: unknown, forensics: unknown, desktop: unknown) => boolean;
  recoveryVerdict?: (lastStart: unknown, recovery: unknown, forensics: unknown, opts?: RecoveryLocaleOpt) => string;
  skippedBuiltins?: (lastStart: unknown) => unknown[];
  skippedBuiltinsVerdict?: (lastStart: unknown, opts?: RecoveryLocaleOpt) => string;
  disableableSuspectNames?: (forensics: unknown) => string[];
  sortPluginRows?: (rows: ForensicsPlugin[]) => ForensicsPlugin[];
  desktopRuntimeDamageVerdict?: (forensics: unknown, opts?: RecoveryLocaleOpt) => string;
  pluginErrorLabel?: (code: string, opts?: RecoveryLocaleOpt) => string;
  GENERIC_LABELS?: Record<string, string>;
} | null {
  if (typeof window === 'undefined') return null;
  return (window as unknown as { launcherRecovery?: ReturnType<typeof getRecoveryHelper> }).launcherRecovery ?? null;
}

export function plainReleaseNotes(notes: unknown, locale: LocaleCode = 'zh'): string {
  const helper = typeof window !== 'undefined'
    ? (window as unknown as {
        releaseNotes?: {
          plainReleaseNotes?: (v: unknown) => string;
          releaseNotesTabs?: (v: unknown) => Array<{ id: string; label: string; text: string }>;
        };
      }).releaseNotes
    : undefined;
  if (helper?.releaseNotesTabs) {
    const tabs = helper.releaseNotesTabs(notes);
    if (Array.isArray(tabs) && tabs.length > 0) {
      const targetId = locale === 'en' ? 'en' : 'zh-CN';
      const hit = tabs.find((tab) => tab.id === targetId) ?? tabs[0];
      if (hit?.text) return hit.text;
    }
  }
  if (notes && typeof notes === 'object') {
    const record = notes as Record<string, unknown>;
    const preferred = locale === 'en' ? record.en : record.zh;
    const fallback = locale === 'en' ? record.zh : record.en;
    const picked = typeof preferred === 'string' && preferred.trim()
      ? preferred
      : (typeof fallback === 'string' ? fallback : '');
    if (picked.trim()) {
      return helper?.plainReleaseNotes ? helper.plainReleaseNotes(picked) : picked.trim();
    }
    return '';
  }
  if (helper?.plainReleaseNotes) return helper.plainReleaseNotes(notes);
  if (!notes) return '';
  if (typeof notes === 'string') return notes.trim();
  return '';
}
