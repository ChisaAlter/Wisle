'use strict';

/**
 * Shared profile/config mutation core for the two surfaces that flip plugins
 * or renderer-writable settings: the launcher/harness IPC handlers in
 * ipc.js and the loopback desktop-control channel (desktop-install-control)
 * that in-Harness plugins such as dsh-whale call. The module-level align
 * chain below serializes disable/enable writes with their Harness restart
 * across BOTH surfaces, so a second caller cannot join a restart that
 * started before its write landed.
 */

const { loadConfig, saveConfig, normalizeRendererConfigPatch } = require('./config');
const {
  applyDisabledBundles,
  setBundleEnabled,
  OFFICIAL_TEMPLATE_BUNDLES,
} = require('./plugins');
const { DSH_IM_ALIASES } = require('./dsh-im-desktop');
const { DSH_MARKET_ALIASES } = require('./dsh-market-desktop');
const { DSH_WHALE_ALIASES } = require('./dsh-whale-desktop');
const { DSH_REMOTE_ALIASES } = require('./dsh-remote-desktop');
const { DSH_ACP_AGENTS_ALIASES } = require('./dsh-acp-agents-desktop');
const { USAGE_PANEL_ALIASES } = require('./usage-panel-preset');
const { isPresetPlugin } = require('./plugin-forensics');
const importGuard = require('./import-guard');
const { qaFlag } = require('./qa-gate');

/**
 * @typedef {NonNullable<ReturnType<typeof importGuard.acquireMaintenance>>} MaintenanceToken
 * @typedef {{ state?: string, snapshot?: () => { state?: string } }} Kernel
 * @typedef {{ proceeded?: boolean, ok?: boolean, error?: string, code?: string }} RestartOutcome
 * @typedef {(ownerToken: MaintenanceToken, options: {preConfirmed: true}) => Promise<RestartOutcome | void>} RestartHarness
 * @typedef {{ load: () => { disabledPlugins?: string[] }, save: (patch: { disabledPlugins: string[] }) => unknown }} PluginConfig
 * @typedef {{ dsh?: Kernel, startHarness?: RestartHarness, configIO?: PluginConfig, startWhenIdle?: boolean }} PluginOptions
 */

/** @type {(() => boolean) | undefined} */
let journalBlockedProbe;

/** @param {{ journalBlocked?: () => boolean }} [options] */
function configureProfileOps({ journalBlocked } = {}) {
  journalBlockedProbe = journalBlocked;
}

/**
 * Check recovery before any profile write. Return the refusal with this
 * attempt so callers never depend on a shared last-error slot.
 * @param {string} kind
 */
function acquireMaintenance(kind) {
  const blocked = journalBlockedProbe?.();
  const token = blocked ? null : importGuard.acquireMaintenance(kind, { surface: 'profile-ops' });
  return token ?? {
    ok: false,
    error: blocked ? 'import-recovery-blocked' : 'maintenance-in-progress',
    owner: importGuard.maintenanceOwner()?.kind,
  };
}

const HARNESS_DOWN_AFTER_DISABLE = '插件禁用设置已保存，但服务未能自动重启。请手动重启 Wisle 使其生效。';
const HARNESS_DOWN_AFTER_ENABLE = '插件启用设置已保存，但服务未能自动重启。请手动重启 Wisle 使其生效。';

/** @param {unknown} names */
function uniqueNames(names) {
  return [...new Set((Array.isArray(names) ? names : [])
    .map((name) => String(name || '').trim())
    .filter(Boolean))];
}

/** @param {string} name */
function pluginDisableGuardError(name) {
  if (OFFICIAL_TEMPLATE_BUNDLES.has(name)) {
    return 'official-template';
  }
  if (DSH_IM_ALIASES.includes(name)
    || DSH_MARKET_ALIASES.includes(name)
    || DSH_WHALE_ALIASES.includes(name)
    || DSH_REMOTE_ALIASES.includes(name)
    || DSH_ACP_AGENTS_ALIASES.includes(name)
    || USAGE_PANEL_ALIASES.includes(name)) {
    return 'desktop-builtin';
  }
  return null;
}

/** @param {string} name */
function pluginRemoveGuardError(name) {
  if (isPresetPlugin(name) || OFFICIAL_TEMPLATE_BUNDLES.has(name)) {
    return 'preset';
  }
  return null;
}

/** @param {Kernel | undefined} dsh */
function dshKernelState(dsh) {
  return dsh?.state || dsh?.snapshot?.().state || '';
}

/** @param {Kernel | undefined} dsh */
function kernelNeedsAlign(dsh) {
  const state = dshKernelState(dsh);
  return state === 'ready' || state === 'starting' || state === 'error';
}

/** @param {Kernel | undefined} dsh */
function kernelIsRunning(dsh) {
  const state = dshKernelState(dsh);
  return state !== 'idle' && state !== '';
}

/** @type {Promise<unknown>} */
let profileAlignChain = Promise.resolve();

/**
 * @template T
 * @param {() => Promise<T>} work
 */
function enqueueProfileAlign(work) {
  const run = profileAlignChain.then(work);
  profileAlignChain = run.catch(() => { /* The original alignment is returned; a failed operation must not poison the serial queue. */ });
  return run;
}

/**
 * Realign Harness after a profile mutation. `ownerToken` is the maintenance
 * token this operation acquired — it is forwarded to the restart boundary so
 * the nested restart is recognized as THIS operation delegating to itself
 * (owner-aware delegation), not refused as a foreign caller. A resolved
 * refusal ({proceeded:false}) keeps the running profile intact.
 * @param {RestartHarness | undefined} startHarness
 * @param {string} downError
 * @param {MaintenanceToken} ownerToken
 */
async function alignHarnessAfterProfileChange(startHarness, downError, ownerToken) {
  if (typeof startHarness !== 'function') {
    return { harnessRestarted: false, error: downError };
  }
  try {
    // The switch or plugin action the user clicked is the consent; the
    // restart still locks and drains Host work but does not ask again.
    const outcome = await startHarness(ownerToken, { preConfirmed: true });
    // The restart may resolve a refusal rather than reject — e.g. the task
    // protection funnel cancelled, or a foreign maintenance owner blocked it.
    // A resolved non-proceed is not a successful restart.
    if (outcome && (outcome.proceeded === false || outcome.ok === false)) {
      // `refused`: the restart stopped before tearing anything down (cancelled
      // confirmation, busy maintenance), so the running Harness is unchanged.
      return { harnessRestarted: false, refused: outcome.proceeded === false, error: outcome.error || outcome.code || downError };
    }
    return { harnessRestarted: true };
  } catch {
    return { harnessRestarted: false, error: downError };
  }
}

/**
 * Update the exclusion list, keeping ownership across a live restart.
 * @param {readonly string[]} names
 * @param {PluginOptions} [options]
 */
async function disablePlugins(names, { dsh, startHarness, configIO, startWhenIdle = false } = {}) {
  const token = acquireMaintenance('plugin-disable');
  if ('error' in token) return token;
  try {
    const list = uniqueNames(names);
    if (!list.length) return { ok: false, error: 'missing-names' };
    for (const name of list) {
      const error = pluginDisableGuardError(name);
      if (error) return { ok: false, error, name };
    }
    // The slim launcher supplies the managed runtime's config.
    /** @type {PluginConfig} */
    const io = configIO ?? { load: loadConfig, save: saveConfig };
    const disabled = [...new Set([...(io.load().disabledPlugins ?? []), ...list])];
    applyDisabledBundles(disabled);
    io.save({ disabledPlugins: disabled });
    if (!startWhenIdle && !kernelNeedsAlign(dsh)) return { ok: true, harnessRestarted: false };
    const align = await enqueueProfileAlign(() => alignHarnessAfterProfileChange(startHarness, HARNESS_DOWN_AFTER_DISABLE, token));
    return { ok: true, ...align };
  } finally {
    importGuard.releaseMaintenance(token);
  }
}

/**
 * Restore the bundle before removing it from the disabled list.
 * @param {string} name
 * @param {PluginOptions} [options]
 */
async function enablePlugin(name, { dsh, startHarness, configIO } = {}) {
  const token = acquireMaintenance('plugin-enable');
  if ('error' in token) return token;
  try {
    const raw = String(name || '').trim();
    if (!raw) return { ok: false, error: 'missing-name' };
    /** @type {PluginConfig} */
    const io = configIO ?? { load: loadConfig, save: saveConfig };
    const enabled = setBundleEnabled(raw, true);
    if (enabled.ok === false) return { ...enabled, harnessRestarted: false };
    const disabled = (io.load().disabledPlugins ?? []).filter(item => item !== raw);
    applyDisabledBundles(disabled);
    io.save({ disabledPlugins: disabled });
    if (!kernelNeedsAlign(dsh)) return { ...enabled, harnessRestarted: false };
    const align = await enqueueProfileAlign(() => alignHarnessAfterProfileChange(startHarness, HARNESS_DOWN_AFTER_ENABLE, token));
    return { ...enabled, ...align };
  } finally {
    importGuard.releaseMaintenance(token);
  }
}

/** Config fields that choose which built-in plugin overlays the next Harness start composes. */
const BUILT_IN_PLUGIN_TOGGLES = ['whaleAssistantEnabled', 'remoteWorkspaceEnabled', 'dshImEnabled', 'acpAgentsEnabled'];
const LIVE_CONFIG_FIELDS = ['approvalPopupEnabled', 'backgroundDesktopEnabled', 'locale'];

/**
 * @param {((next: Record<string, any>, patch: Record<string, any>) => void) | undefined} onConfigChanged
 * @param {Record<string, any>} next
 * @param {Record<string, any>} safePatch
 */
function notifyLiveConfigChanged(onConfigChanged, next, safePatch) {
  if (typeof onConfigChanged !== 'function') return;
  if (LIVE_CONFIG_FIELDS.some((key) => Object.prototype.hasOwnProperty.call(safePatch, key))) {
    onConfigChanged(next, safePatch);
  }
}

/**
 * Smoke profiles have a temporary userData directory, but login items are system-wide.
 * @param {Pick<import('electron').App, 'isPackaged' | 'setLoginItemSettings'> | undefined} app
 * @param {unknown} openAtLogin
 */
function syncLoginItem(app, openAtLogin) {
  if (!app || qaFlag('DSH_SMOKE', { isPackaged: app.isPackaged })) return;
  app.setLoginItemSettings({ openAtLogin: Boolean(openAtLogin) });
}

/**
 * @param {Record<string, any>} safePatch
 * @param {Record<string, any>} previous
 * @param {Record<string, any>} next
 * @param {{ app?: any, applyAppTheme?: () => unknown, applyAppLocale?: (locale?: unknown) => unknown }} hooks
 */
function applyConfigUiSideEffects(safePatch, previous, next, { app, applyAppTheme, applyAppLocale }) {
  if (Object.hasOwn(safePatch, 'openAtLogin') && previous.openAtLogin !== next.openAtLogin) {
    syncLoginItem(app, next.openAtLogin);
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'theme') && typeof applyAppTheme === 'function') {
    applyAppTheme();
  }
  if (Object.prototype.hasOwnProperty.call(safePatch, 'locale') && typeof applyAppLocale === 'function') {
    applyAppLocale(next.locale);
  }
}

/**
 * Apply a renderer-writable config patch with the same normalization and
 * side effects as shell:save-config: login item, theme apply, Harness
 * restart-policy refresh, and a profile-align restart when a built-in plugin
 * toggle changed. A refused restart (cancelled confirmation, busy
 * maintenance) writes the toggles back, so the config keeps matching what
 * the running Harness mounts.
 * Returns the saved config; with `waitForRestart`, a promise of the config
 * after that restart settles, marked `restartCancelled` when it was refused.
 * @param {Record<string, any>} patch
 * @param {{
 *   app?: any,
 *   applyAppTheme?: () => unknown,
 *   applyAppLocale?: (locale?: unknown) => unknown,
 *   harness?: any,
 *   startHarness?: (...args: any[]) => Promise<any>,
 *   log?: (line: string) => void,
 *   waitForRestart?: boolean,
 *   configIO?: { load: () => Record<string, any>, save: (next: Record<string, any>, options?: Record<string, any>) => Record<string, any> },
 *   onConfigChanged?: (next: Record<string, any>, patch: Record<string, any>) => void,
 *   confirmOverwriteUnreadableCredentials?: () => Promise<boolean> | boolean,
 * }} [options]
 */
function applyRendererConfigPatch(
  patch,
  {
    app,
    applyAppTheme,
    applyAppLocale,
    harness,
    startHarness,
    log,
    waitForRestart = false,
    configIO,
    onConfigChanged,
    confirmOverwriteUnreadableCredentials,
  } = {},
) {
  // A config write mutates the destination the import journal protects.
  // Acquire the slot for the synchronous write; when the patch also triggers
  // a deferred align restart, hold ownership until that work settles.
  const token = acquireMaintenance('config-patch');
  if ('error' in token) {
    throw Object.assign(new Error(token.error), { code: token.error, owner: token.owner });
  }
  /**
   * Apply post-save side effects and release (or transfer) the maintenance token.
   * @param {Record<string, any>} next
   * @param {Record<string, any>} safePatch
   * @param {string[]} toggles
   * @param {Record<string, any>} previous
   * @param {{ load: () => Record<string, any>, save: (next: Record<string, any>, options?: Record<string, any>) => Record<string, any> }} io
   */
  const finishSave = (next, safePatch, toggles, previous, io) => {
    applyConfigUiSideEffects(safePatch, previous, next, { app, applyAppTheme, applyAppLocale });
    notifyLiveConfigChanged(onConfigChanged, next, safePatch);
    if (harness && [
      'harnessAutoRestart',
      'harnessRestartMaxAttempts',
      'harnessRestartBaseDelayMs',
    ].some((key) => Object.prototype.hasOwnProperty.call(safePatch, key))) {
      harness.refreshPolicy();
    }
    const changed = toggles.filter(key => previous[key] !== next[key]);
    if (harness && typeof startHarness === 'function' && changed.length) {
      // Built-in feature toggles change
      // which overlays the next start composes, so Harness restarts. The revert
      // stays inside the maintenance slot the write acquired.
      const restart = () => enqueueProfileAlign(async () => {
        const result = await alignHarnessAfterProfileChange(startHarness, 'built-in plugin toggle restart failed', token);
        if (result.refused) {
          const revert = Object.fromEntries(changed.map(key => [key, previous[key]]));
          return { ...result, config: io.save(revert) };
        }
        return result;
      }).finally(() => importGuard.releaseMaintenance(token)).then((result) => {
        if (result.harnessRestarted !== true && typeof log === 'function') {
          log(`切换内置插件后重启 Harness 失败：${result.error || 'unknown'}`);
        }
        return 'config' in result ? { ...result.config, restartCancelled: true } : next;
      });
      // The Settings window waits, keeping its switch busy through a
      // confirmation. Other callers (the desktop-control channel, whose own
      // request is in flight) get the saved config first and restart off-thread.
      if (waitForRestart) return restart();
      setImmediate(() => { void restart().catch((error) => { if (typeof log === 'function') log(`切换内置插件后重启失败；请从启动器重试启动：${error instanceof Error ? error.message : String(error)}`); }); });
      return next;
    }
    importGuard.releaseMaintenance(token);
    return next;
  };

  try {
    const io = configIO ?? { load: loadConfig, save: saveConfig };
    const safePatch = normalizeRendererConfigPatch(patch || {});
    const toggles = BUILT_IN_PLUGIN_TOGGLES.filter((key) => Object.prototype.hasOwnProperty.call(safePatch, key));
    const previous = toggles.length || Object.hasOwn(safePatch, 'openAtLogin') ? io.load() : {};
    /** @type {Record<string, any>} */
    let next;
    try {
      next = io.save(safePatch);
    } catch (saveError) {
      if (
        /** @type {any} */ (saveError)?.code === 'CREDENTIALS_DECRYPT_MISMATCH'
        && typeof confirmOverwriteUnreadableCredentials === 'function'
      ) {
        const retry = async () => {
          try {
            if (await confirmOverwriteUnreadableCredentials() !== true) throw saveError;
            const saved = io.save(safePatch, { overwriteUnreadableCredentials: true });
            return finishSave(saved, safePatch, toggles, previous, io);
          } catch (error) {
            importGuard.releaseMaintenance(token);
            throw error;
          }
        };
        return retry();
      }
      throw saveError;
    }
    return finishSave(next, safePatch, toggles, previous, io);
  } catch (error) {
    importGuard.releaseMaintenance(token);
    throw error;
  }
}

module.exports = {
  HARNESS_DOWN_AFTER_DISABLE,
  HARNESS_DOWN_AFTER_ENABLE,
  pluginDisableGuardError,
  pluginRemoveGuardError,
  dshKernelState,
  kernelNeedsAlign,
  kernelIsRunning,
  enqueueProfileAlign,
  alignHarnessAfterProfileChange,
  disablePlugins,
  enablePlugin,
  applyRendererConfigPatch,
  configureProfileOps,
  syncLoginItem,
};
