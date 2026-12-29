'use strict';

/**
 * @typedef {Object} LauncherPluginRow
 * @property {string} name
 * @property {boolean} [suspect]
 * @property {boolean} [preset]
 * @property {boolean} [officialTemplate]
 * @property {boolean} [disabled]
 * @property {boolean} [orphan]
 * @property {boolean} [inBox]
 */

/**
 * @typedef {Object} LauncherForensics
 * @property {string | null} [genericCause]
 * @property {boolean} [desktopRuntimeDamage]
 * @property {boolean} [pluginTreeFailure]
 * @property {{ skipUserPlugins?: boolean }} [recovery]
 * @property {Array<{ name: string }>} [suspects]
 * @property {Array<{ name: string, inBox?: boolean }>} [orphanSuspects]
 * @property {LauncherPluginRow[]} [plugins]
 */

/**
 * @typedef {Object} LauncherStatus
 * @property {LauncherForensics | null} [forensics]
 * @property {{ skipUserPlugins?: boolean } | null} [recovery]
 * @property {{ ok?: boolean | null, error?: string, detail?: string, skipped?: Array<{ label: string, error?: string }> } | null} [lastStart]
 * @property {{ state?: string, pluginRecovery?: { skipUserPlugins?: boolean } } | null} [desktop]
 */

/** @typedef {string | { locale?: string } | undefined} LocaleOpt */

/**
 * Resolve explicit locale option, shellI18n bridge, or document locale.
 * @param {LocaleOpt} [opts]
 * @returns {boolean}
 */
function isEn(opts) {
  const explicit = typeof opts === 'string' ? opts : opts?.locale;
  if (explicit && String(explicit).trim()) {
    return String(explicit).trim().toLowerCase().startsWith('en');
  }
  const bridgeLocale = (/** @type {any} */ (globalThis)).shellI18n?.getLocale?.();
  if (bridgeLocale && String(bridgeLocale).trim()) {
    return String(bridgeLocale).trim().toLowerCase().startsWith('en');
  }
  if (typeof document !== 'undefined') {
    const domLocale = document.documentElement?.dataset?.locale || document.documentElement?.lang || '';
    if (domLocale && String(domLocale).trim()) {
      return String(domLocale).trim().toLowerCase().startsWith('en');
    }
  }
  return false;
}

/** @returns {boolean} */
function isWindowsRuntime() {
  if (typeof process !== 'undefined' && process && typeof process.platform === 'string') {
    return process.platform === 'win32';
  }
  const nav = typeof navigator !== 'undefined' ? navigator : null;
  return Boolean(nav && /win/i.test(String(nav.platform || nav.userAgent || '')));
}

/** @type {Record<string, string>} */
const GENERIC_LABELS = {
  'session-cache': '历史会话数据不兼容，导致启动失败（安全模式无效）。请更新 Wisle 至最新版，并保留日志、勿删原始会话数据。',
  oom: '检测到内存不足，与单个插件无关。请关闭其他程序后重试。',
  'port-excluded': '端口被系统保留或无权监听（与插件无关）。请重试自动换端口，仍失败请更换启动端口。',
  'port-in-use': '检测到端口被占用，与单个插件无关。请关闭占用端口的程序后重试。',
  'missing-node': '未找到 Node.js 运行环境，与单个插件无关。请重新安装 Wisle。',
};

/** @type {Record<string, string>} */
const GENERIC_LABELS_EN = {
  'session-cache': 'Legacy session data is incompatible and prevented startup (safe mode won’t fix this). Update Wisle to the latest version, keep logs, and don’t delete original sessions.',
  oom: 'Insufficient memory detected; this isn’t caused by a single plugin. Close other programs and try again.',
  'port-excluded': 'The startup port is reserved or inaccessible (not plugin-related). Retry to switch ports automatically, or change the startup port.',
  'port-in-use': 'The required port is already in use; this isn’t caused by a single plugin. Close the program using it and try again.',
  'missing-node': 'Node.js runtime not found; this isn’t caused by a single plugin. Reinstall Wisle.',
};

/** @type {Record<string, string>} */
const PLUGIN_ERROR_LABELS = {
  preset: '桌面预置插件不可移除。',
  'official-template': '官方模板插件不可禁用。',
  'desktop-builtin': '桌面内置组件不可禁用。',
  'missing-name': '缺少插件名称。',
};

/** @type {Record<string, string>} */
const PLUGIN_ERROR_LABELS_EN = {
  preset: 'Preset desktop plugins cannot be removed.',
  'official-template': 'Official template plugins cannot be disabled.',
  'desktop-builtin': 'Built-in desktop components cannot be disabled.',
  'missing-name': 'Plugin name is missing.',
};

/**
 * @param {string} cause
 * @param {LocaleOpt} [opts]
 */
function genericLabel(cause, opts) {
  if (isEn(opts)) return GENERIC_LABELS_EN[cause] || String(cause);
  if (cause === 'port-excluded' && isWindowsRuntime()) {
    return '端口被系统保留或无权监听（与插件无关）。请重试自动换端口；仍失败请在终端检查系统保留端口段并更换启动端口。';
  }
  return GENERIC_LABELS[cause] || String(cause);
}

/**
 * @param {string} code
 * @param {LocaleOpt} [opts]
 * @returns {string}
 */
function pluginErrorLabel(code, opts) {
  if (isEn(opts)) return PLUGIN_ERROR_LABELS_EN[code] || code || 'Operation failed';
  return PLUGIN_ERROR_LABELS[code] || code || '操作失败，请查看组件日志后重试。';
}

/**
 * @param {{ ok?: boolean|null, error?: string }|null|undefined} lastStart
 * @param {{ skipUserPlugins?: boolean }|null|undefined} recovery
 * @param {{ genericCause?: string|null, suspects?: Array<{name:string}>, pluginTreeFailure?: boolean }|null|undefined} forensics
 * @param {{ state?: string }|null|undefined} desktop
 * @returns {boolean}
 */
function shouldShowRecovery(lastStart, recovery, forensics, desktop) {
  if (recovery?.skipUserPlugins) {
    return true;
  }
  if (lastStart?.ok === false) {
    return true;
  }
  if (desktop?.state === 'error') {
    return true;
  }
  if (!forensics) {
    return false;
  }
  if (forensics.genericCause) {
    return true;
  }
  if (forensics.pluginTreeFailure) {
    return true;
  }
  return Array.isArray(forensics.suspects) && forensics.suspects.length > 0;
}

/**
 * @param {{ desktopRuntimeDamage?: boolean, orphanSuspects?: Array<{name:string, inBox?:boolean}> }|null|undefined} forensics
 * @param {LocaleOpt} [opts]
 * @returns {string}
 */
function desktopRuntimeDamageVerdict(forensics, opts) {
  const rawNames = (forensics?.orphanSuspects || [])
    .filter((row) => row.inBox)
    .map((row) => row.name);
  if (isEn(opts)) {
    const names = rawNames.join(', ');
    return `Built-in desktop components are damaged${names ? `: ${names}` : ''}. Disabling plugins can’t fix this; reinstall Wisle.`;
  }
  const names = rawNames.join('、');
  return `内置组件损坏${names ? `：${names}` : ''}，禁用插件无效，请重装 Wisle。`;
}

/**
 * Optional built-ins the last successful start went without.
 * @param {{ ok?: boolean|null, skipped?: Array<{label:string, error?:string}> }|null|undefined} lastStart
 * @returns {Array<{label:string, error:string}>}
 */
function skippedBuiltins(lastStart) {
  if (lastStart?.ok !== true || !Array.isArray(lastStart.skipped)) return [];
  return lastStart.skipped.filter((row) => row && row.label)
    .map((row) => ({ label: String(row.label), error: String(row.error || '') }));
}

/**
 * @param {Parameters<typeof skippedBuiltins>[0]} lastStart
 * @param {LocaleOpt} [opts]
 */
function skippedBuiltinsVerdict(lastStart, opts) {
  if (isEn(opts)) {
    const rows = skippedBuiltins(lastStart).map((row) => (row.error ? `${row.label} (${row.error})` : row.label));
    return `Wisle started, but these built-in features didn’t load: ${rows.join(', ')}. Other features work normally; reinstalling Desktop usually fixes this.`;
  }
  const rows = skippedBuiltins(lastStart).map((row) => (row.error ? `${row.label}（${row.error}）` : row.label));
  return `Wisle 已启动，以下内置功能未加载：${rows.join('、')}。其余功能正常，重装桌面端通常可修复。`;
}

/**
 * Only installed user plugins named by the failure can be disabled for recovery.
 * @param {LauncherForensics | null | undefined} forensics
 * @returns {string[]}
 */
function disableableSuspectNames(forensics) {
  if (forensics?.genericCause || forensics?.desktopRuntimeDamage) return [];
  return [...new Set((forensics?.plugins || [])
    .filter((row) => row.suspect && !row.disabled && !row.orphan && !row.inBox
      && !row.preset && !row.officialTemplate)
    .map((row) => row.name))];
}

/**
 * @param {string[]} names
 * @param {LocaleOpt} [opts]
 */
function disableSuspectsGuidance(names, opts) {
  if (isEn(opts)) {
    return {
      kind: 'disable',
      names,
      title: 'Plugin loading failed',
      body: `These plugins failed to load: ${names.join(', ')}. Disabling them keeps other plugins active without deleting plugins or session data; re-enable them in Settings → Maintenance & Plugin Diagnostics.`,
      confirmText: 'Disable & Start Wisle',
    };
  }
  return {
    kind: 'disable',
    names,
    title: '插件加载失败',
    body: `以下插件未能加载：${names.join('、')}。禁用后其余插件保持启用，不删插件或会话数据，可在「设置 → 维护与插件排查」重新启用。`,
    confirmText: '禁用并启动 Wisle',
  };
}

/** @param {LocaleOpt} [opts] */
function skipPluginsGuidance(opts) {
  if (isEn(opts)) {
    return {
      kind: 'skip',
      names: [],
      title: 'User plugins failed to load',
      body: 'Couldn’t pinpoint the conflicting plugin. Start without user plugins to troubleshoot; no plugins or data are deleted, and user plugins are temporarily unavailable.',
      confirmText: 'Start without user plugins',
    };
  }
  return {
    kind: 'skip',
    names: [],
    title: '用户插件加载失败',
    body: '未能定位冲突插件。跳过用户插件启动后再逐项排查，不删除插件或数据，跳过期间用户插件暂不可用。',
    confirmText: '跳过用户插件并启动',
  };
}

/**
 * A suggested action is not consent; the launcher asks before changing plugins.
 * @param {LauncherStatus | null | undefined} status
 * @param {LocaleOpt} [opts]
 * @returns {{ kind: string, names: string[], title: string, body: string, confirmText: string } | null}
 */
function startupRecoveryGuidance(status, opts) {
  const forensics = status?.forensics;
  if (!forensics || forensics.genericCause || forensics.desktopRuntimeDamage) return null;
  const recovery = status.recovery || status.desktop?.pluginRecovery || forensics.recovery;
  if (!recovery?.skipUserPlugins && status.lastStart?.ok !== false && status.desktop?.state !== 'error') return null;
  if (!recovery?.skipUserPlugins && (status.desktop?.state === 'ready' || status.desktop?.state === 'running-external')) return null;
  const names = disableableSuspectNames(forensics);
  if (names.length) return disableSuspectsGuidance(names, opts);
  if (!recovery?.skipUserPlugins && forensics.pluginTreeFailure) return skipPluginsGuidance(opts);
  return null;
}

/**
 * @param {string[]} names
 * @param {LocaleOpt} [opts]
 */
function skipModeVerdict(names, opts) {
  if (isEn(opts)) {
    return names.length
      ? `Started without user plugins. Failing plugins: ${names.join(', ')}. Click “Disable & Start Wisle” to restore the rest.`
      : 'Running without user plugins. Click “Full mode” to restore all plugins; disabling one won’t restore the rest.';
  }
  return names.length
    ? `已跳过用户插件启动，失败插件：${names.join('、')}。点击「禁用并启动 Wisle」可恢复其余插件。`
    : '当前已跳过用户插件。请点「完整模式启动」恢复全部插件；禁用单项不会恢复全部。';
}

/**
 * @param {string[]} rawNames
 * @param {LocaleOpt} [opts]
 */
function suspectsVerdict(rawNames, opts) {
  if (isEn(opts)) {
    const names = rawNames.join(', ');
    return names
      ? `Startup logs point to suspected plugins: ${names}. Disable them one by one and restart.`
      : 'Plugins failed to load. Disable items below one by one and restart.';
  }
  const names = rawNames.join('、');
  return names
    ? `启动日志指向可疑插件：${names}。可逐项禁用后重新启动。`
    : '插件加载失败。可逐项禁用下列插件后重新启动。';
}

/** @param {LocaleOpt} [opts] */
function lastStartFailureVerdict(opts) {
  if (isEn(opts)) return 'Last startup failed. Check the logs or try again.';
  return '上次启动失败，请查看日志或重试。';
}

/**
 * @param {{ ok?: boolean|null, error?: string, detail?: string }|null|undefined} lastStart
 * @param {{ skipUserPlugins?: boolean, reason?: string }|null|undefined} recovery
 * @param {LauncherForensics | null | undefined} forensics
 * @param {LocaleOpt} [opts]
 * @returns {string}
 */
function recoveryVerdict(lastStart, recovery, forensics, opts) {
  if (forensics?.genericCause === 'session-cache') return genericLabel('session-cache', opts);
  // In-box damage outranks the sticky-skip banner: neither「恢复完整插件」nor
  // per-plugin disable can repair a broken harness runtime, so saying so first
  // is the only honest verdict. port-excluded joins that family: no plugin
  // choice can un-reserve a Windows port block.
  if (forensics?.desktopRuntimeDamage) return desktopRuntimeDamageVerdict(forensics, opts);
  if (forensics?.genericCause === 'port-excluded') return genericLabel('port-excluded', opts);
  if (recovery?.skipUserPlugins) return skipModeVerdict(disableableSuspectNames(forensics), opts);
  if (forensics?.genericCause) return genericLabel(forensics.genericCause, opts);
  if (forensics?.pluginTreeFailure || (forensics?.suspects && forensics.suspects.length)) {
    return suspectsVerdict((forensics.suspects || []).map((row) => row.name), opts);
  }
  if (lastStart?.ok === false) return lastStartFailureVerdict(opts);
  if (skippedBuiltins(lastStart).length) return skippedBuiltinsVerdict(lastStart, opts);
  return isEn(opts)
    ? 'Desktop is not ready. Review the plugins below and restart.'
    : '桌面端未就绪。可检查下列插件后重新启动。';
}

/**
 * @param {LauncherPluginRow[]} rows
 * @returns {LauncherPluginRow[]}
 */
function sortPluginRows(rows) {
  const list = Array.isArray(rows) ? [...rows] : [];
  /** @type {(row: LauncherPluginRow) => number} */
  const rank = (row) => {
    if (row.inBox) return 0;
    if (row.orphan) return 1;
    if (row.suspect) return 2;
    if (row.officialTemplate) return 5;
    if (row.preset) return 4;
    return 3;
  };
  list.sort((a, b) => {
    const delta = rank(a) - rank(b);
    if (delta !== 0) return delta;
    return String(a.name).localeCompare(String(b.name));
  });
  return list;
}

const launcherRecovery = {
  GENERIC_LABELS,
  PLUGIN_ERROR_LABELS,
  pluginErrorLabel,
  shouldShowRecovery,
  desktopRuntimeDamageVerdict,
  disableableSuspectNames,
  startupRecoveryGuidance,
  recoveryVerdict,
  sortPluginRows,
  skippedBuiltins,
  skippedBuiltinsVerdict,
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = launcherRecovery;
}
if (typeof window !== 'undefined') {
  (/** @type {Window & { launcherRecovery?: unknown }} */ (window)).launcherRecovery = launcherRecovery;
}
