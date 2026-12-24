'use strict';

const fs = require('fs');
const path = require('path');
const { atomicWriteFileSync } = require('../shared/fs-safe');
const { tryGetDesktopDshHome } = require('../shared/dsh-home');
const {
  DESKTOP_API_VERSION,
  THIRD_PARTY_CAPABILITIES,
  THIRD_PARTY_CAPABILITY_SET,
  checkDesktopApiCompatibility,
  validateDesktopManifest,
} = require('../shared/desktop-capabilities');
const {
  firstPartyToolNames,
  registerThirdPartyToolEffects,
  unregisterThirdPartyToolEffects,
  clearThirdPartyToolEffects,
} = require('../shared/model-tool-effects');
const { webProfileDir, listInstalledPlugins } = require('./plugins');

const {
  CAPTAIN_CLOUD_CONTROL_SCOPE,
  isCaptainCloudControlRoute,
  isInternalControlScope,
  listRegisteredInternalScopes,
} = require('./cloud/control-origin-guard');

const STORE_FILENAME = 'plugin-capabilities.json';

/** @type {string} */
let overrideStorePath = '';

/**
 * Override the persisted capability store path (for tests).
 * Pass empty string to reset to default resolution.
 * @param {string} [filePath]
 */
function setCapabilitiesStorePath(filePath = '') {
  overrideStorePath = typeof filePath === 'string' && filePath.trim()
    ? path.resolve(filePath.trim())
    : '';
}

/**
 * Resolve the durable capability grants file path.
 * @returns {string}
 */
function resolveStorePath() {
  if (overrideStorePath) return overrideStorePath;
  try {
    const { app } = require('electron');
    if (app && typeof app.getPath === 'function') {
      return path.join(app.getPath('userData'), STORE_FILENAME);
    }
  } catch { /* Electron unavailable in isolated tests; fall back to DSH_HOME. */ }
  const home = tryGetDesktopDshHome();
  return home ? path.join(home, STORE_FILENAME) : '';
}

/**
 * Read persisted capability grants map: `{ [pluginId]: { [capability]: boolean } }`.
 * Missing or corrupt files fail closed (all capabilities denied).
 * @returns {Record<string, Record<string, boolean>>}
 */
function readGrantsStore() {
  const file = resolveStorePath();
  if (!file) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const grantsObj = raw.grants && typeof raw.grants === 'object' && !Array.isArray(raw.grants)
      ? raw.grants
      : raw;
    /** @type {Record<string, Record<string, boolean>>} */
    const out = {};
    for (const [pluginId, caps] of Object.entries(grantsObj)) {
      if (typeof pluginId !== 'string' || !pluginId || !caps || typeof caps !== 'object' || Array.isArray(caps)) {
        continue;
      }
      /** @type {Record<string, boolean>} */
      const normalized = {};
      for (const [cap, value] of Object.entries(caps)) {
        if (THIRD_PARTY_CAPABILITY_SET.has(cap) && typeof value === 'boolean') {
          normalized[cap] = value;
        }
      }
      out[pluginId] = normalized;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Persist the capability grants map atomically.
 * @param {Record<string, Record<string, boolean>>} grants
 */
function writeGrantsStore(grants) {
  const file = resolveStorePath();
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWriteFileSync(file, `${JSON.stringify({ version: 1, grants }, null, 2)}\n`, { encoding: 'utf8' });
}

/**
 * Check whether a plugin currently has an active grant for `capability`.
 * Always defaults to `false` (deny by default).
 * @param {string} pluginId
 * @param {string} capability
 * @returns {boolean}
 */
function isCapabilityGranted(pluginId, capability) {
  if (!pluginId || !THIRD_PARTY_CAPABILITY_SET.has(capability)) return false;
  const store = readGrantsStore();
  return store[pluginId]?.[capability] === true;
}

/**
 * Set a single capability grant for a plugin immediately.
 * Takes effect on the very next loopback control request without restarting Harness.
 * @param {string} pluginId
 * @param {string} capability
 * @param {boolean} granted
 * @returns {{ ok: boolean, pluginId: string, capability: string, granted: boolean, grants: Record<string, boolean>, error?: string }}
 */
function setPluginCapability(pluginId, capability, granted) {
  const id = String(pluginId || '').trim();
  if (!id || id.length > 300) {
    return { ok: false, pluginId: id, capability: String(capability || ''), granted: false, grants: {}, error: 'Invalid pluginId' };
  }
  if (!THIRD_PARTY_CAPABILITY_SET.has(capability)) {
    return { ok: false, pluginId: id, capability: String(capability || ''), granted: false, grants: {}, error: `Unsupported capability: ${String(capability)}` };
  }
  if (typeof granted !== 'boolean') {
    return { ok: false, pluginId: id, capability, granted: false, grants: {}, error: 'granted must be a boolean' };
  }
  const store = readGrantsStore();
  const current = store[id] ? { ...store[id] } : {};
  current[capability] = granted;
  store[id] = current;
  writeGrantsStore(store);
  return { ok: true, pluginId: id, capability, granted, grants: current };
}

/**
 * Set multiple capability grants for a plugin (e.g., from install confirmation).
 * Accepts either an array of capability names to grant (`string[]`) or a
 * boolean grant map (`Record<string, boolean>`).
 * Any capability not explicitly set to `true` stays denied.
 * @param {string} pluginId
 * @param {string[] | Record<string, boolean>} grantsPatch
 * @returns {{ ok: boolean, pluginId: string, grants: Record<string, boolean> }}
 */
function setPluginCapabilities(pluginId, grantsPatch) {
  const id = String(pluginId || '').trim();
  if (!id || id.length > 300) {
    return { ok: false, pluginId: id, grants: {} };
  }
  const store = readGrantsStore();
  const current = store[id] ? { ...store[id] } : {};
  if (Array.isArray(grantsPatch)) {
    for (const cap of grantsPatch) {
      if (typeof cap === 'string' && THIRD_PARTY_CAPABILITY_SET.has(cap)) {
        current[cap] = true;
      }
    }
  } else if (grantsPatch && typeof grantsPatch === 'object') {
    for (const [cap, value] of Object.entries(grantsPatch)) {
      if (THIRD_PARTY_CAPABILITY_SET.has(cap) && typeof value === 'boolean') {
        current[cap] = value;
      }
    }
  }
  store[id] = current;
  writeGrantsStore(store);
  return { ok: true, pluginId: id, grants: current };
}

/**
 * Remove stored grants and toolEffects when a plugin is uninstalled.
 * @param {string} pluginId
 */
function clearPluginCapabilities(pluginId) {
  const id = String(pluginId || '').trim();
  if (!id) return;
  const store = readGrantsStore();
  if (Object.prototype.hasOwnProperty.call(store, id)) {
    delete store[id];
    writeGrantsStore(store);
  }
  unregisterThirdPartyToolEffects(id);
}

/**
 * Read a plugin's installed `package.json` from the web profile.
 * @param {string} packageName
 * @returns {Record<string, unknown> | null}
 */
function readInstalledPackageManifest(packageName) {
  try {
    const file = path.join(webProfileDir(), 'node_modules', packageName, 'package.json');
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Build the capability, compatibility, local-dev, and tool-effect summary for one installed plugin.
 * @param {string} pluginId
 * @returns {{
 *   ok: boolean,
 *   pluginId: string,
 *   version: string,
 *   spec: string,
 *   isLocalDev: boolean,
 *   localPath: string,
 *   hostDesktopApiVersion: string,
 *   desktopApiVersion: string,
 *   compatibility: 'compatible' | 'incompatible' | 'unknown',
 *   declaredCapabilities: string[],
 *   grantedCapabilities: string[],
 *   grants: Record<string, boolean>,
 *   toolEffects: Record<string, import('../shared/desktop-capabilities').ValidatedToolEffectEntry>,
 *   manifestError?: string,
 * }}
 */
function getPluginCapabilityInfo(pluginId) {
  const id = String(pluginId || '').trim();
  const listed = listInstalledPlugins();
  const row = (listed.plugins || []).find((entry) => entry.name === id);
  const spec = typeof row?.spec === 'string' ? row.spec : '';
  const isLocalDev = spec.startsWith('link:');
  const localPath = isLocalDev ? spec.slice('link:'.length) : '';
  const pkg = readInstalledPackageManifest(id);
  const version = typeof pkg?.version === 'string' ? pkg.version : '';
  const validated = pkg
    ? validateDesktopManifest(pkg, { reservedToolNames: firstPartyToolNames() })
    : /** @type {{ ok: true, manifest: null }} */ ({ ok: true, manifest: null });

  const store = readGrantsStore();
  const storedGrants = store[id] || {};
  /** @type {Record<string, boolean>} */
  const grants = {};
  /** @type {string[]} */
  const grantedCapabilities = [];
  for (const cap of THIRD_PARTY_CAPABILITIES) {
    const allowed = storedGrants[cap] === true;
    grants[cap] = allowed;
    if (allowed) grantedCapabilities.push(cap);
  }

  if (!validated.ok) {
    return {
      ok: true,
      pluginId: id,
      version,
      spec,
      isLocalDev,
      localPath,
      hostDesktopApiVersion: DESKTOP_API_VERSION,
      desktopApiVersion: '',
      compatibility: 'unknown',
      declaredCapabilities: [],
      grantedCapabilities,
      grants,
      toolEffects: {},
      manifestError: validated.error,
    };
  }

  const manifest = validated.manifest;
  const desktopApiVersion = manifest?.desktopApiVersion || '';
  const compatibility = desktopApiVersion
    ? checkDesktopApiCompatibility(desktopApiVersion)
    : 'unknown';

  return {
    ok: true,
    pluginId: id,
    version,
    spec,
    isLocalDev,
    localPath,
    hostDesktopApiVersion: DESKTOP_API_VERSION,
    desktopApiVersion,
    compatibility,
    declaredCapabilities: manifest?.capabilities || [],
    grantedCapabilities,
    grants,
    toolEffects: manifest?.toolEffects || {},
  };
}

/**
 * Synchronize validated third-party `dsh.desktop.toolEffects` from all installed
 * plugins into `model-tool-effects.js` (behind first-party tables).
 * @returns {{ syncedPlugins: string[] }}
 */
function syncAllPluginToolEffects() {
  clearThirdPartyToolEffects();
  const listed = listInstalledPlugins();
  /** @type {string[]} */
  const syncedPlugins = [];
  const reserved = firstPartyToolNames();

  for (const row of listed.plugins || []) {
    if (!row?.name) continue;
    const pkg = readInstalledPackageManifest(row.name);
    if (!pkg) continue;
    const validated = validateDesktopManifest(pkg, { reservedToolNames: reserved });
    if (!validated.ok || !validated.manifest) continue;
    if (Object.keys(validated.manifest.toolEffects).length > 0) {
      registerThirdPartyToolEffects(row.name, validated.manifest.toolEffects);
      syncedPlugins.push(row.name);
    }
  }
  return { syncedPlugins };
}

/**
 * Synchronize one plugin's `dsh.desktop.toolEffects` (e.g., on per-plugin dev reload).
 * @param {string} pluginId
 * @returns {{ ok: boolean, error?: string, info: ReturnType<typeof getPluginCapabilityInfo> }}
 */
function syncPluginToolEffects(pluginId) {
  const id = String(pluginId || '').trim();
  const pkg = readInstalledPackageManifest(id);
  const reserved = firstPartyToolNames();
  if (!pkg) {
    unregisterThirdPartyToolEffects(id);
    return { ok: false, error: `Plugin manifest not found for ${id}`, info: getPluginCapabilityInfo(id) };
  }
  const validated = validateDesktopManifest(pkg, { reservedToolNames: reserved });
  if (!validated.ok) {
    unregisterThirdPartyToolEffects(id);
    return { ok: false, error: validated.error, info: getPluginCapabilityInfo(id) };
  }
  if (validated.manifest && Object.keys(validated.manifest.toolEffects).length > 0) {
    registerThirdPartyToolEffects(id, validated.manifest.toolEffects);
  } else {
    unregisterThirdPartyToolEffects(id);
  }
  return { ok: true, info: getPluginCapabilityInfo(id) };
}

/**
 * Register plugin capability, local sideloading, and reload IPC channels.
 * @param {{
 *   handle: (channel: string, listener: (...args: any[]) => any) => void,
 *   loadConfig: () => Record<string, any>,
 *   getMainWindow: () => any,
 *   dialog: { showOpenDialog: (win: any, options: Record<string, any>) => Promise<{ canceled?: boolean, filePaths?: string[] }> },
 *   sendPluginProgress: (event: any, payload: any) => void,
 *   finalizeProfileWrite: (...args: any[]) => Promise<any>,
 *   restartAfterProfileWrite: (...args: any[]) => Promise<any>,
 *   startHarness: any,
 *   harness: any,
 *   harnessDownAfterAdd: string,
 *   harnessDownAfterUpdate: string,
 * }} deps
 */
function registerPluginCapabilityIpc({
  handle,
  loadConfig,
  getMainWindow,
  dialog,
  sendPluginProgress,
  finalizeProfileWrite,
  restartAfterProfileWrite,
  startHarness,
  harness,
  harnessDownAfterAdd,
  harnessDownAfterUpdate,
}) {
  handle('shell:reload-harness', async (/** @type {any} */ event, /** @type {Record<string, any>} */ options = {}) => (
    restartAfterProfileWrite(
      event,
      { ok: true },
      startHarness,
      harnessDownAfterUpdate,
      harness,
      options?.clearPluginSkip === true,
    )
  ));

  handle('shell:reload-plugin', async (/** @type {any} */ _event, /** @type {any} */ packageName) => {
    const name = typeof packageName === 'string' ? packageName.trim() : '';
    if (!name) return { ok: false, error: '缺少插件包名' };
    const result = syncPluginToolEffects(name);
    return {
      ok: result.ok,
      pluginId: name,
      info: result.info,
      ...(result.error ? { error: result.error } : {}),
    };
  });

  handle('shell:pick-local-plugin-dir', async () => {
    const config = loadConfig();
    if (config.developerMode !== true) {
      return { ok: false, canceled: true, error: '请先在设置中开启开发者模式' };
    }
    const win = getMainWindow();
    const picked = await dialog.showOpenDialog(win || undefined, {
      title: '选择本地插件文件夹',
      properties: ['openDirectory'],
    });
    if (picked.canceled || !Array.isArray(picked.filePaths) || !picked.filePaths[0]) {
      return { ok: true, canceled: true, path: '' };
    }
    return { ok: true, canceled: false, path: picked.filePaths[0] };
  });

  handle('shell:sideload-local-plugin', async (/** @type {any} */ event, /** @type {any} */ dirPath, /** @type {Record<string, any>} */ options = {}) => {
    const config = loadConfig();
    if (config.developerMode !== true) {
      return { ok: false, error: '请先开启开发者模式再安装本地插件。' };
    }
    const result = await require('./marketplace-install').sideloadLocalPlugin(dirPath, {
      developerMode: true,
      allowBuilds: Array.isArray(options?.allowBuilds) ? options.allowBuilds : [],
      onProgress: (/** @type {any} */ payload) => sendPluginProgress(event, payload),
    });
    if (result?.ok === true && result.pluginId && options?.grantedCapabilities && typeof options.grantedCapabilities === 'object') {
      setPluginCapabilities(result.pluginId, options.grantedCapabilities);
    }
    return finalizeProfileWrite(event, result, options, startHarness, harnessDownAfterAdd);
  });

  handle('shell:get-plugin-capabilities', (/** @type {any} */ _event, /** @type {any} */ pluginId) => {
    const name = typeof pluginId === 'string' ? pluginId.trim() : '';
    if (!name) return { ok: false, error: '缺少插件包名' };
    return getPluginCapabilityInfo(name);
  });

  handle('shell:set-plugin-capability', (/** @type {any} */ _event, /** @type {any} */ pluginId, /** @type {any} */ capability, /** @type {any} */ granted) => {
    const result = setPluginCapability(pluginId, capability, granted);
    if (!result.ok) {
      return {
        ok: false,
        pluginId: result.pluginId,
        error: result.error || '无法更新插件权限，请重试。',
      };
    }
    return getPluginCapabilityInfo(result.pluginId);
  });
}

module.exports = {
  CAPTAIN_CLOUD_CONTROL_SCOPE,
  isCaptainCloudControlRoute,
  isInternalControlScope,
  listRegisteredInternalScopes,
  setCapabilitiesStorePath,
  isCapabilityGranted,
  setPluginCapability,
  setPluginCapabilities,
  clearPluginCapabilities,
  getPluginCapabilityInfo,
  syncAllPluginToolEffects,
  registerPluginCapabilityIpc,
};
