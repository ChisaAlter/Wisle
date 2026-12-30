const fs = require('fs');
const path = require('path');
const { isDeepStrictEqual } = require('node:util');
const { app, safeStorage } = require('electron');
const { projectRoot } = require('./paths');
const { DEFAULTS } = require('./config-defaults');
const { normalizeRelayHostToken } = require('../shared/relay-auth');
const { normalizeRemotePatch, normalizeRemoteIceServers } = require('./remote-patch');
const { normalizeGrowthState } = require('./pet-growth');
const { normalizeStats } = require('./pet-stats');
const petSettings = require('./pet-settings');
const { normalizeUpdateProxy } = require('./system-proxy');
const { PRODUCT_NAME, LEGACY_PRODUCT_NAMES } = require('../shared/product-identity');
const { atomicWriteFileSync, renameWithRetrySync } = require('../shared/fs-safe');
const {
  PET_LEDGER_VERSION, petLedgerPath, isDefaultPetLedger, hasLegacyPetLedger,
  stripPetLedgerFields, publicLive2dPetProjection, createPetLedgerStore,
} = require('./config-pet-ledger');

const REMOTE_FEATURE_ENABLED = true;

/** @param {unknown} value @returns {value is Record<string, any>} */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value @param {number} fallback */
function clampRatio(value, fallback) {
  const ratio = Number(value);
  return Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : fallback;
}

/** @param {unknown} value */
function normalizePetState(value) {
  const source = isPlainObject(value) ? value : {};
  return {
    enabled: source.enabled !== false,
    xRatio: clampRatio(source.xRatio, DEFAULTS.pet.xRatio),
    yRatio: clampRatio(source.yRatio, DEFAULTS.pet.yRatio),
    petId: typeof source.petId === 'string' ? source.petId : '',
  };
}

/** @param {Record<string, any>} config @returns {Record<string, any>} */
function normalizePetStateInConfig(config) {
  return { ...config, pet: normalizePetState(config?.pet) };
}

/** @param {unknown} value @returns {Record<string, any>} */
function normalizeLive2dPetState(value) {
  if (value !== undefined && value === settingsCache?.config.live2dPet) return /** @type {Record<string, any>} */ (value);
  const source = isPlainObject(value) ? value : {};
  return {
    enabled: source.enabled === true,
    x: Number.isFinite(source.x) ? Math.round(source.x) : null,
    y: Number.isFinite(source.y) ? Math.round(source.y) : null,
    growth: normalizeGrowthState(source.growth),
    stats: normalizeStats(source.stats),
    settings: petSettings.normalizeSettings(source.settings),
    dsh: petSettings.normalizeDshState(source.dsh),
    fileEaten: petSettings.normalizeFileEaten(source.fileEaten),
    assistantSessionId: typeof source.assistantSessionId === 'string' ? source.assistantSessionId : '',
  };
}

/** @param {unknown} value */
function publicLive2dPetState(value) {
  if (value !== undefined && value === settingsCache?.config.live2dPet && settingsCache.publicLive2dPet) {
    return settingsCache.publicLive2dPet;
  }
  return publicLive2dPetProjection(normalizeLive2dPetState(value));
}

/** @param {Record<string, any>} config @returns {Record<string, any>} */
function normalizeLive2dPetStateInConfig(config) {
  return { ...config, live2dPet: normalizeLive2dPetState(config?.live2dPet) };
}

/** @param {unknown} value */
function normalizeStarPromptState(value) {
  const source = isPlainObject(value) ? /** @type {Record<string, unknown>} */ (value) : {};
  return {
    starredAt: typeof source.starredAt === 'string' ? source.starredAt.trim() : '',
    dismissedForever: source.dismissedForever === true,
    snoozedUntil: typeof source.snoozedUntil === 'string' ? source.snoozedUntil.trim() : '',
  };
}

/** @param {Record<string, any>} config @returns {Record<string, any>} */
function normalizeStarPromptInConfig(config) {
  return { ...config, starPrompt: normalizeStarPromptState(config?.starPrompt) };
}

const RENDERER_BOOL_KEYS = new Set([
  'closeToTray', 'approvalPopupEnabled', 'openAtLogin', 'openDevTools', 'harnessAutoRestart', 'autoStartDesktop',
  'whaleAssistantEnabled', 'remoteWorkspaceEnabled', 'dshImEnabled', 'acpAgentsEnabled', 'backgroundDesktopEnabled',
  'developerMode', 'terminalShellIntegrationEnabled',
]);

/** @type {Record<string, (value: unknown) => unknown>} */
const RENDERER_FIELD_VALIDATORS = {
  harnessRestartMaxAttempts(value) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 10) throw new TypeError('harnessRestartMaxAttempts must be an integer from 1 to 10');
    return value;
  },
  harnessRestartBaseDelayMs(value) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 500 || value > 30_000) throw new TypeError('harnessRestartBaseDelayMs must be an integer from 500 to 30000');
    return value;
  },
  locale(value) {
    if (value !== 'zh' && value !== 'en') throw new TypeError('locale must be zh or en');
    return value;
  },
  theme(value) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) throw new TypeError('theme must be a valid theme id');
    return value;
  },
  downloadRoute(value) {
    if (!['', 'github', 'cnb'].includes(/** @type {any} */ (value))) throw new TypeError('downloadRoute must be "", "github" or "cnb"');
    return value;
  },
  githubToken(value) {
    if (typeof value !== 'string' || value.length > 512 || /[\r\n\0]/.test(value)) throw new TypeError('githubToken must be a valid string');
    return value.trim();
  },
};

/** @param {unknown} patch */
function normalizeRendererConfigPatch(patch) {
  if (!isPlainObject(patch)) throw new TypeError('Config patch must be an object');
  /** @type {Record<string, any>} */
  const next = {};
  for (const [key, value] of Object.entries(patch)) {
    if (RENDERER_BOOL_KEYS.has(key)) {
      if (typeof value !== 'boolean') throw new TypeError(`${key} must be a boolean`);
      next[key] = value;
      continue;
    }
    const validate = Object.prototype.hasOwnProperty.call(RENDERER_FIELD_VALIDATORS, key) ? RENDERER_FIELD_VALIDATORS[key] : null;
    if (!validate) throw new Error(`Config field is not renderer-writable: ${key}`);
    next[key] = validate(value);
  }
  return next;
}

/** @param {unknown} value */
function normalizeRemoteBindAddress(value) {
  const raw = String(value || '').trim();
  if (raw === '0.0.0.0') return raw;
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(raw)) return DEFAULTS.remoteBindAddress;
  return raw.split('.').map(Number).every((p) => p >= 0 && p <= 255) ? raw : DEFAULTS.remoteBindAddress;
}

/** @param {Record<string, any>} config @returns {Record<string, any>} */
function normalizeRemoteConfig(config) {
  const next = { ...config };
  next.remoteEnabled = REMOTE_FEATURE_ENABLED && next.remoteEnabled === true;
  const {
    DEFAULT_PUBLIC_APP_BASE_URL, DEFAULT_RELAY_ENDPOINT, DEFAULT_RELAY_USE_TLS,
    isLegacyDefaultPublicAppBaseUrl, isLegacyDefaultRelayEndpoint, normalizePublicAppBaseUrl, normalizeRelayEndpoint,
  } = require('../shared/lan');
  const relayCandidate = typeof next.remoteRelayUrl === 'string' ? next.remoteRelayUrl : (next.remoteRelayEndpoint || '');
  const normalizedEndpoint = normalizeRelayEndpoint(relayCandidate);
  const useBuiltInRelay = !normalizedEndpoint || isLegacyDefaultRelayEndpoint(normalizedEndpoint);
  const endpoint = useBuiltInRelay ? DEFAULT_RELAY_ENDPOINT : normalizedEndpoint;
  next.remoteRelayEndpoint = endpoint;
  next.remoteRelayUrl = endpoint;
  next.remoteRelayUseTls = useBuiltInRelay ? DEFAULT_RELAY_USE_TLS : next.remoteRelayUseTls === true;
  const appBaseUrl = normalizePublicAppBaseUrl(next.remoteAppBaseUrl, { relayEndpoint: endpoint });
  next.remoteAppBaseUrl = isLegacyDefaultPublicAppBaseUrl(appBaseUrl) || appBaseUrl === DEFAULT_PUBLIC_APP_BASE_URL ? '' : appBaseUrl;
  next.remoteRelayToken = normalizeRelayHostToken(next.remoteRelayToken);
  next.remoteMode = next.remoteMode === 'lan' ? 'lan' : 'relay';
  next.remoteAllowCrossAccount = next.remoteAllowCrossAccount === true;
  if (!next.remoteEnabled || next.remoteMode !== 'relay') { delete next.remoteAccountOwner; delete next.remoteCrossAccountOwner; next.remoteAllowCrossAccount = false; }
  const remotePort = Number(next.remotePort);
  next.remotePort = Number.isInteger(remotePort) && remotePort >= 1024 && remotePort <= 65535 ? remotePort : DEFAULTS.remotePort;
  next.remoteBindAddress = normalizeRemoteBindAddress(next.remoteBindAddress);
  next.remoteLanTls = next.remoteLanTls === true;
  next.remoteIceServers = normalizeRemoteIceServers(next.remoteIceServers, { strict: false });
  return next;
}

/** @param {Record<string, any>} config @returns {Record<string, any>} */
function normalizeHarnessRecovery(config) {
  const next = { ...config };
  next.harnessAutoRestart = typeof next.harnessAutoRestart === 'boolean' ? next.harnessAutoRestart : DEFAULTS.harnessAutoRestart;
  const maxAttempts = Number(next.harnessRestartMaxAttempts);
  next.harnessRestartMaxAttempts = Number.isInteger(maxAttempts) && maxAttempts >= 1 && maxAttempts <= 10 ? maxAttempts : DEFAULTS.harnessRestartMaxAttempts;
  const baseDelayMs = Number(next.harnessRestartBaseDelayMs);
  next.harnessRestartBaseDelayMs = Number.isInteger(baseDelayMs) && baseDelayMs >= 500 && baseDelayMs <= 30_000 ? baseDelayMs : DEFAULTS.harnessRestartBaseDelayMs;
  return next;
}

/** @param {Record<string, any>} config @returns {Record<string, any>} */
function normalizePluginRecovery(config) {
  const value = isPlainObject(config.pluginRecovery) ? config.pluginRecovery : {};
  return {
    ...config,
    pluginRecovery: {
      skipUserPlugins: value.skipUserPlugins === true,
      reason: typeof value.reason === 'string' ? value.reason.slice(0, 500) : '',
      at: typeof value.at === 'string' ? value.at.slice(0, 80) : '',
      appVersion: typeof value.appVersion === 'string' ? value.appVersion.slice(0, 80) : '',
      logTail: Array.isArray(value.logTail)
        ? value.logTail.filter((/** @type {unknown} */ line) => typeof line === 'string').slice(-80).map((/** @type {string} */ line) => line.slice(0, 240))
        : [],
    },
  };
}

/** @param {unknown} list */
function normalizeDisabledPlugins(list) {
  const { withoutAcpAgentsAliases } = require('./dsh-acp-agents-desktop');
  const { withoutContinuousModeAliases } = require('./dsh-continuous-mode-desktop');
  const { withoutDshCloudV2Aliases } = require('./dsh-cloud-v2-desktop');
  const { withoutDshImAliases } = require('./dsh-im-desktop');
  const { withoutDshWhaleAliases } = require('./dsh-whale-desktop');
  const { withoutDshRemoteAliases } = require('./dsh-remote-desktop');
  const { withoutUsagePanelAliases } = require('./usage-panel-preset');
  const { withoutTaskControlAliases } = require('./task-control-overlay');
  return [...new Set(withoutDshCloudV2Aliases(withoutContinuousModeAliases(withoutTaskControlAliases(withoutDshWhaleAliases(withoutDshRemoteAliases(withoutUsagePanelAliases(withoutDshImAliases(withoutAcpAgentsAliases(
    (Array.isArray(list) ? list : [])
      .map((name) => String(name || '').trim())
      .filter(Boolean),
  )))))))))];
}

/** A stored proxy that no longer parses is dropped rather than breaking every update check.
 * @param {unknown} value
 */
function validUpdateProxy(value) {
  try { return normalizeUpdateProxy(value); } catch { return ''; }
}

/** @param {Record<string, any>} config @returns {Record<string, any>} */
function normalizeLauncherSettings(config) {
  return {
    ...config,
    acpAgentsEnabled: config.acpAgentsEnabled === true,
    backgroundDesktopEnabled: config.backgroundDesktopEnabled === true,
    approvalPopupEnabled: config.approvalPopupEnabled !== false,
    quitAfterStart: config.quitAfterStart !== false,
    autoStartDesktop: config.autoStartDesktop !== false,
    askOnUpdate: config.askOnUpdate !== false,
    autoDownloadUpdates: config.autoDownloadUpdates !== false,
    updateProxy: validUpdateProxy(config.updateProxy),
    updateChannel: ['stable', 'nightly'].includes(config.updateChannel) ? config.updateChannel : '',
    downloadRoute: config.downloadRoute === 'gitee' ? 'cnb' : ['github', 'cnb'].includes(config.downloadRoute) ? config.downloadRoute : '',
    launcherTheme: ['system', 'light', 'dark'].includes(config.launcherTheme) ? config.launcherTheme : 'system',
    disabledPlugins: normalizeDisabledPlugins(config.disabledPlugins),
  };
}

/** @param {unknown} patch */
function normalizeLauncherConfigPatch(patch) {
  if (!isPlainObject(patch)) throw new TypeError('Config patch must be an object');
  /** @type {Record<string, any>} */
  const next = {};
  for (const [key, value] of Object.entries(patch)) {
    if (['quitAfterStart', 'autoStartDesktop', 'askOnUpdate', 'closeToTray'].includes(key)) {
      if (typeof value !== 'boolean') throw new TypeError(`${key} must be a boolean`);
      next[key] = value;
    } else if (key === 'downloadRoute' || key === 'locale' || key === 'launcherTheme') {
      const allowed = key === 'downloadRoute' ? ['', 'github', 'cnb'] : key === 'locale' ? ['zh', 'en'] : ['system', 'light', 'dark'];
      if (typeof value !== 'string' || !allowed.includes(value)) throw new TypeError(`${key} must be one of ${allowed.join(', ')}`);
      next[key] = value;
    } else if (key === 'components') {
      if (!isPlainObject(value) || JSON.stringify(value).length > 65536) throw new TypeError('components must be a plain object under 64KiB');
      next[key] = value;
    } else {
      throw new Error(`Config field is not launcher-writable: ${key}`);
    }
  }
  return next;
}

function configPath() {
  return path.join(app.getPath('userData'), 'config.json');
}

function credentialsPath() {
  return path.join(app.getPath('userData'), 'credentials.json');
}

/**
 * Parse JSON the way these files are really written: Windows editors and PowerShell 5.1 prepend a UTF-8 byte order mark,
 * which JSON.parse rejects, so a hand-edited file would otherwise be treated as corrupt and replaced by the defaults.
 * @param {string} text file contents.
 * @returns {unknown} the parsed value.
 */
function parseJsonText(text) {
  return JSON.parse(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text);
}

/**
 * Read the settings file. A missing file is empty; a file that does not parse
 * is moved aside so its contents survive the defaults written after it. Any
 * other read failure marks the file unreadable: a save must not replace
 * settings it could not see.
 * @param {string} file @param {boolean} [readOnly]
 * @returns {{ stored: Record<string, any>, unreadable?: unknown, skipCache?: boolean }}
 */
function readSettingsFile(file, readOnly = false) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return /** @type {{ code?: string }} */ (error).code === 'ENOENT' ? { stored: {} } : { stored: {}, unreadable: error };
  }
  try {
    const parsed = parseJsonText(text);
    return { stored: isPlainObject(parsed) ? parsed : {} };
  } catch {
    if (readOnly) return { stored: {}, skipCache: true };
    try { renameWithRetrySync(file, `${file}.corrupt-${Date.now()}`); } catch (error) { return { stored: {}, unreadable: error }; }
    return { stored: {} };
  }
}

/** @param {string} file @param {unknown} data @param {Record<string, any>} [options] */
function writeJson(file, data, options = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // The launcher and the desktop are separate processes writing the same files.
  atomicWriteFileSync(file, JSON.stringify(data, null, 2), { encoding: 'utf8', ...options });
}

/** Envelope marker for OS-keychain-encrypted credentials.json. */
const CREDENTIALS_ENVELOPE_VERSION = 'safeStorage-v1';

/**
 * The injectable safeStorage face (tests replace it; plain Node has none).
 * Encryption is used only when the OS keychain is actually available —
 * otherwise reads and writes stay plaintext so no platform loses credentials.
 */
let safeStorageImpl = safeStorage;
/** @type {any} */
let credentialsCache = null;
/** @type {any} */
let canEncryptVerifiedImpl = null;

/** @param {any} impl */
function setSafeStorageForTests(impl) {
  safeStorageImpl = impl === undefined ? safeStorage : impl;
  credentialsCache = null;
  canEncryptVerifiedImpl = null;
}

/** @param {string} file @param {boolean} canEncrypt @param {boolean} fresh */
function getCachedCredentials(file, canEncrypt, fresh) {
  const key = settingsFileKey(file);
  if (!fresh && key !== null && credentialsCache?.key === key
      && credentialsCache.safeStorage === safeStorageImpl
      && credentialsCache.canEncrypt === canEncrypt) {
    return { key, hit: credentialsCache.creds };
  }
  return { key, hit: null };
}

/** @param {string} file @param {string | null} key @param {boolean} canEncrypt @param {Record<string, any>} creds */
function cacheCredentialsResult(file, key, canEncrypt, creds) {
  const afterKey = settingsFileKey(file);
  if (key !== null && afterKey !== null && key === afterKey) {
    credentialsCache = { key: afterKey, safeStorage: safeStorageImpl, canEncrypt, creds: freezeSettings(creds) };
    return credentialsCache.creds;
  }
  return creds;
}

function canEncryptCredentials(readOnly = false) {
  if (!readOnly && safeStorageImpl && canEncryptVerifiedImpl === safeStorageImpl) return true;
  try {
    const ok = Boolean(safeStorageImpl
      && typeof safeStorageImpl.isEncryptionAvailable === 'function'
      && safeStorageImpl.isEncryptionAvailable()
      && typeof safeStorageImpl.encryptString === 'function'
      && typeof safeStorageImpl.decryptString === 'function');
    if (ok && !readOnly) canEncryptVerifiedImpl = safeStorageImpl;
    return ok;
  } catch {
    return false;
  }
}

/** @param {unknown} raw @returns {raw is { version: string, payload: string }} */
function isEncryptedCredentialsFile(raw) {
  return Boolean(raw)
    && typeof raw === 'object'
    && /** @type {Record<string, unknown>} */ (raw).version === CREDENTIALS_ENVELOPE_VERSION
    && typeof /** @type {Record<string, unknown>} */ (raw).payload === 'string';
}

/**
 * Read credentials.json, decrypting the safeStorage envelope when present.
 * A legacy plaintext file that can now be encrypted is migrated in place
 * (one-time rewrite) so secrets do not stay on disk in the clear.
 */
/**
 * Credentials that exist but cannot be read or decrypted right now (a locked
 * keyring, a denied keychain prompt, a file held by another program) are
 * `unreadable`: reads see none, and saves leave the file untouched.
 */
function readCredentials(fresh = false, readOnly = false) {
  const file = credentialsPath();
  const canEncrypt = canEncryptCredentials(readOnly);
  const { key, hit } = readOnly ? { key: null, hit: null } : getCachedCredentials(file, canEncrypt, fresh);
  if (hit) return { creds: hit, needsWrite: false, unreadableReason: null };
  if (!readOnly) credentialsCache = null;
  let raw;
  try {
    raw = parseJsonText(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return /** @type {{ code?: string }} */ (error).code === 'ENOENT'
      ? { creds: {}, needsWrite: true, unreadableReason: null }
      : { creds: {}, needsWrite: false, unreadable: true, unreadableReason: 'file-unreadable' };
  }
  if (isEncryptedCredentialsFile(raw)) {
    if (!canEncrypt) return { creds: {}, needsWrite: false, unreadable: true, unreadableReason: 'keychain-unavailable' };
    try {
      const parsed = JSON.parse(safeStorageImpl.decryptString(Buffer.from(raw.payload, 'base64')));
      const creds = parsed && typeof parsed === 'object' ? parsed : {};
      return { creds: readOnly ? creds : cacheCredentialsResult(file, key, canEncrypt, creds), needsWrite: false, unreadableReason: null };
    } catch {
      return { creds: {}, needsWrite: false, unreadable: true, unreadableReason: 'decrypt-mismatch' };
    }
  }
  const plain = raw && typeof raw === 'object' ? raw : {};
  let needsWrite = false;
  if (canEncrypt) {
    if (readOnly) return { creds: plain, needsWrite: true, unreadableReason: null };
    try { writeCredentials(plain); } catch { needsWrite = true; }
    return { creds: plain, needsWrite, unreadableReason: null };
  }
  return { creds: readOnly ? plain : cacheCredentialsResult(file, key, canEncrypt, plain), needsWrite, unreadableReason: null };
}

/**
 * User-visible credential storage mode for About / diagnostics:
 * `encrypted` when safeStorage (OS keychain) protects credentials.json,
 * `plaintext` on platforms where it falls back to a clear-text file
 * (e.g. Linux without an unlocked keyring).
 */
function credentialStorageMode() {
  return canEncryptCredentials() ? 'encrypted' : 'plaintext';
}

/** Persist credentials, encrypted via safeStorage whenever the OS allows. @param {Record<string, any>} data */
function writeCredentials(data) {
  credentialsCache = null;
  const file = credentialsPath();
  // Owner-only: the plaintext fallback must not be readable by other local users.
  if (!canEncryptCredentials()) {
    writeJson(file, data, { mode: 0o600 });
    return;
  }
  const payload = safeStorageImpl.encryptString(JSON.stringify(data)).toString('base64');
  writeJson(file, { version: CREDENTIALS_ENVELOPE_VERSION, payload }, { mode: 0o600 });
}

/** @param {string} dir */
function isUnsafeWorkspace(dir) {
  if (!app.isPackaged || !dir) return false;
  const resources = path.normalize(process.resourcesPath);
  const resolved = path.normalize(dir);
  return resolved === resources || resolved.startsWith(`${resources}${path.sep}`);
}

function defaultWorkspace() {
  if (app.isPackaged) {
    const documents = app.getPath('documents');
    for (const legacyName of LEGACY_PRODUCT_NAMES) {
      const legacy = path.join(documents, legacyName);
      if (fs.existsSync(legacy)) return legacy;
    }
    return path.join(documents, PRODUCT_NAME);
  }
  return projectRoot();
}

/** @param {string} workspace */
function hasStoredWorkspace(workspace) {
  return Boolean(workspace && settingsCache?.stored?.workspace === workspace && settingsCache.key === settingsFileKey(configPath()));
}

// The pet ledger lives in userData/state/pet-ledger.json (compact JSON, single writer,
// debounced async flush + sync/async flush on hide/quit). config.json stays small.
let settingsCache = /** @type {any} */ (null);
const petLedgerStore = createPetLedgerStore({
  onChange: () => { settingsCache = null; },
  getConfigFile: configPath,
  readConfigFile: readSettingsFile,
  writeConfigJson: writeJson,
});

/** @param {string} file */
function settingsFileKey(file) {
  try {
    const stat = fs.statSync(file, { bigint: true });
    return [file, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  } catch {
    return null;
  }
}

/** @template T @param {T} value @returns {T} */
function freezeSettings(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeSettings(child);
  return Object.freeze(value);
}

/** @param {{ unreadable?: unknown, skipCache?: boolean }} result @param {string} file @param {string | null} key */
function shouldCacheSettings(result, file, key) {
  return key !== null && !result.unreadable && !result.skipCache && key === settingsFileKey(file);
}

function loadPetLedger(options = {}) {
  return petLedgerStore.load(options);
}

/** @param {Record<string, any>} patch @param {Record<string, any>} [options] */
function savePetLedger(patch, options = {}) {
  return petLedgerStore.save(patch, options);
}

function flushPetLedger() {
  return petLedgerStore.flush();
}

function flushPetLedgerSync() {
  return petLedgerStore.flushSync();
}

/** @param {string} file @param {boolean} fresh @param {boolean} readOnly */
function loadSettingsSnapshot(file, fresh, readOnly) {
  const key = settingsFileKey(file);
  const ledgerFile = petLedgerPath();
  const ledgerKey = settingsFileKey(ledgerFile);
  const pendingRef = petLedgerStore.activePending(ledgerFile);
  if (!fresh && !readOnly && key !== null && settingsCache?.key === key
      && settingsCache.ledgerFile === ledgerFile && settingsCache.ledgerKey === ledgerKey
      && settingsCache.pendingRef === pendingRef) {
    return {
      stored: settingsCache.stored,
      settings: settingsCache.config,
      configUnreadable: undefined,
      ledgerState: settingsCache.ledgerState,
    };
  }
  if (!readOnly) settingsCache = null;
  const settingsResult = readSettingsFile(file, readOnly);
  const { unreadable: configUnreadable } = settingsResult;
  const ledgerState = petLedgerStore.readState(settingsResult.stored, { fresh, readOnly, configUnreadable });
  const stored = ledgerState.cleanedStored;
  const rawPet = isPlainObject(stored.live2dPet) ? stored.live2dPet : {};
  const mergedInput = {
    ...DEFAULTS,
    ...stored,
    live2dPet: { ...rawPet, growth: ledgerState.ledger.growth, dsh: ledgerState.ledger.dsh },
  };
  const settings = normalizeLauncherSettings(
    normalizeStarPromptInConfig(
      normalizePetStateInConfig(normalizeLive2dPetStateInConfig(normalizeRemoteConfig(normalizePluginRecovery(normalizeHarnessRecovery(mergedInput))))),
    ),
  );
  if (!settings.workspace || isUnsafeWorkspace(settings.workspace)) settings.workspace = defaultWorkspace();
  if (settings.locale !== 'en' && settings.locale !== 'zh') settings.locale = DEFAULTS.locale;
  delete settings.pluginSubagent;
  delete settings.dshbotEnabled;
  delete settings.dshbotPreset;
  const finalKey = settingsFileKey(file);
  const finalLedgerKey = settingsFileKey(ledgerFile);
  const finalPendingRef = petLedgerStore.activePending(ledgerFile);
  if (!readOnly && !ledgerState.unreadable && shouldCacheSettings(settingsResult, file, finalKey)) {
    const frozenConfig = freezeSettings(settings);
    const frozenPublicPet = freezeSettings(publicLive2dPetState(frozenConfig.live2dPet));
    settingsCache = {
      key: finalKey,
      ledgerFile,
      ledgerKey: finalLedgerKey,
      pendingRef: finalPendingRef,
      stored: freezeSettings(stored),
      config: frozenConfig,
      publicLive2dPet: frozenPublicPet,
      ledgerState: { ledger: ledgerState.ledger, exists: ledgerState.exists, unreadable: undefined },
    };
  }
  return { stored, settings, configUnreadable, ledgerState };
}

function readConfigLayers(fresh = false, readOnly = false) {
  const { stored, settings, configUnreadable, ledgerState } = loadSettingsSnapshot(configPath(), fresh, readOnly);
  const { creds, needsWrite, unreadable: credentialsUnreadable = false, unreadableReason: credentialsUnreadableReason = null } = readCredentials(fresh, readOnly);
  const config = {
    ...settings,
    apiKey: typeof creds.apiKey === 'string' ? creds.apiKey : stored.apiKey || '',
    baseUrl: typeof creds.baseUrl === 'string' ? creds.baseUrl : stored.baseUrl || '',
    githubToken: typeof creds.githubToken === 'string' ? creds.githubToken : stored.githubToken || '',
    remoteToken: typeof creds.remoteToken === 'string' ? creds.remoteToken : stored.remoteToken || '',
    remoteRelayToken: normalizeRelayHostToken(typeof creds.remoteRelayToken === 'string' ? creds.remoteRelayToken : ''),
    remoteDevices: Array.isArray(creds.remoteDevices) ? [...creds.remoteDevices] : [],
  };
  return { config, stored, creds, credentialsNeedWrite: needsWrite, configUnreadable, credentialsUnreadable, credentialsUnreadableReason, ledgerState };
}

function loadConfig() {
  return readConfigLayers().config;
}

function loadConfigReadOnly() {
  return readConfigLayers(false, true).config;
}

let configRevisionValue = 0;
function configRevision() { return configRevisionValue; }
function readConfigSnapshot() {
  const revision = configRevisionValue;
  return { config: loadConfig(), revision };
}

const CREDENTIAL_KEYS = ['apiKey', 'baseUrl', 'githubToken', 'remoteToken', 'remoteRelayToken', 'remoteDevices'];

/** @param {Record<string, any>} publicLayer @param {Record<string, any>} stored */
function retainUnmigratedCredentials(publicLayer, stored) {
  for (const key of CREDENTIAL_KEYS) {
    if (Object.prototype.hasOwnProperty.call(stored, key)) publicLayer[key] = stored[key];
  }
  return publicLayer;
}

/** @param {string} file */
function backupUnreadableCredentials(file) {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw Object.assign(new Error('Refusing to back up non-regular credentials file'), { code: 'CREDENTIALS_BACKUP_FAILED' });
  }
  atomicWriteFileSync(`${file}.unreadable-${Date.now()}`, fs.readFileSync(file), { mode: 0o600 });
}

/** @param {boolean} credentialsUnreadable @param {string | null} reason @param {Record<string, any> | undefined} next @param {Record<string, any> | undefined} options */
function resolveCredentialOverwrite(credentialsUnreadable, reason, next, options) {
  const credentialPatch = CREDENTIAL_KEYS.some((key) => Object.prototype.hasOwnProperty.call(next || {}, key));
  if (!credentialsUnreadable || !credentialPatch) return false;
  if (reason === 'decrypt-mismatch') {
    if (options?.overwriteUnreadableCredentials === true) return true;
    throw Object.assign(
      new Error('现有加密凭据与本机密钥不匹配，请确认备份并覆盖后再保存。'),
      { code: 'CREDENTIALS_DECRYPT_MISMATCH', reason },
    );
  }
  throw Object.assign(
    new Error('暂时无法读取凭据，未保存更改（原有凭据不受影响），请稍后重试。'),
    { code: reason === 'keychain-unavailable' ? 'CREDENTIALS_KEYCHAIN_UNAVAILABLE' : 'CREDENTIALS_FILE_UNREADABLE', reason },
  );
}

/** @param {Record<string, any>} merged @param {Record<string, any>} stored @param {any} ledgerState @param {any} next */
function persistPetLedgerForSave(merged, stored, ledgerState, next) {
  const nextGrowth = merged.live2dPet.growth;
  const nextDsh = merged.live2dPet.dsh;
  const ledgerPatch = isPlainObject(next?.live2dPet)
    && (Object.prototype.hasOwnProperty.call(next.live2dPet, 'growth') || Object.prototype.hasOwnProperty.call(next.live2dPet, 'dsh'));
  if (ledgerState.unreadable && (ledgerPatch || hasLegacyPetLedger(stored))) {
    throw Object.assign(new Error('桌宠数据暂时无法读取，未保存更改，请稍后重试。'), { detail: `${ledgerState.unreadable.code || ''} ${ledgerState.unreadable.message || ''}`.trim(), cause: ledgerState.unreadable });
  }
  const hasPending = petLedgerStore.hasPendingFor(petLedgerPath());
  const changed = !isDeepStrictEqual(ledgerState.ledger.growth, nextGrowth) || !isDeepStrictEqual(ledgerState.ledger.dsh, nextDsh);
  if (!ledgerState.unreadable && (hasPending || hasLegacyPetLedger(stored) || (ledgerState.exists && changed) || !isDefaultPetLedger(nextGrowth, nextDsh) && (!ledgerState.exists || changed))) {
    petLedgerStore.commitSync(nextGrowth, nextDsh, ledgerState.ledger.revision || 0);
  }
}

/** @param {Record<string, any>} credentials @param {Record<string, any>} creds @param {{ overwriteMismatch: boolean, credentialsUnreadable: boolean, credentialsNeedWrite: boolean }} state */
function persistCredentialsForSave(credentials, creds, { overwriteMismatch, credentialsUnreadable, credentialsNeedWrite }) {
  if (overwriteMismatch) {
    backupUnreadableCredentials(credentialsPath());
    writeCredentials(credentials);
  } else if (!credentialsUnreadable && (credentialsNeedWrite || !isDeepStrictEqual(creds, credentials))) {
    writeCredentials(credentials);
  }
}

/** @param {Record<string, any>} [next] @param {Record<string, any>} [options] */
function saveConfig(next, options = {}) {
  const { config: current, stored, creds, credentialsNeedWrite, configUnreadable, credentialsUnreadable, credentialsUnreadableReason, ledgerState } = readConfigLayers(true);
  if (configUnreadable) throw Object.assign(new Error('设置文件无法读取，更改未保存，请检查权限或稍后重试。'), { detail: `${/** @type {any} */ (configUnreadable).code || ''} ${/** @type {any} */ (configUnreadable).message || ''}`.trim(), cause: configUnreadable });
  const overwriteMismatch = resolveCredentialOverwrite(credentialsUnreadable, credentialsUnreadableReason, next, options);
  const merged = normalizeLauncherSettings(normalizeStarPromptInConfig(
    normalizePetStateInConfig(normalizeLive2dPetStateInConfig(normalizeRemoteConfig(normalizePluginRecovery(normalizeHarnessRecovery({ ...current, ...next }))))),
  ));
  if (merged.githubToken === '********') merged.githubToken = current.githubToken;
  if (merged.apiKey === '********') merged.apiKey = current.apiKey;
  merged.locale = merged.locale === 'en' ? 'en' : 'zh';
  delete merged.pluginSubagent;
  delete merged.dshbotEnabled;
  delete merged.dshbotPreset;
  // Commit pet-ledger.json and credentials.json BEFORE stripping/updating config.json so failures never erase legacy data.
  persistPetLedgerForSave(merged, stored, ledgerState, next);
  const { apiKey, baseUrl, githubToken, remoteToken, remoteRelayToken, remoteDevices, ...rawSettingsLayer } = merged;
  const credentials = {
    apiKey: apiKey || '', baseUrl: baseUrl || '', githubToken: githubToken || '',
    remoteToken: remoteToken || '', remoteRelayToken: remoteRelayToken || '',
    remoteDevices: Array.isArray(remoteDevices) ? remoteDevices : [],
  };
  persistCredentialsForSave(credentials, creds, { overwriteMismatch, credentialsUnreadable, credentialsNeedWrite });
  const settingsLayer = { ...rawSettingsLayer, live2dPet: stripPetLedgerFields(merged.live2dPet) };
  const publicLayer = (credentialsUnreadable && !overwriteMismatch) ? retainUnmigratedCredentials(settingsLayer, stored) : settingsLayer;
  if (!isDeepStrictEqual(stored, publicLayer)) {
    writeJson(configPath(), publicLayer);
    settingsCache = null;
  }
  configRevisionValue += 1;
  return merged;
}

/** @param {Record<string, any>} config */
function publicConfig(config) {
  return {
    ...config,
    starPrompt: normalizeStarPromptState(config?.starPrompt),
    pet: normalizePetState(config?.pet),
    live2dPet: publicLive2dPetState(config?.live2dPet),
    apiKey: config.apiKey ? '********' : '',
    githubToken: config.githubToken ? '********' : '',
    hasApiKey: Boolean(config.apiKey),
    hasGithubToken: Boolean(config.githubToken),
    remoteEnabled: Boolean(config.remoteEnabled),
    remoteAvailable: REMOTE_FEATURE_ENABLED,
    remotePort: Number(config.remotePort) || DEFAULTS.remotePort,
    remoteMode: config.remoteMode === 'lan' ? 'lan' : 'relay',
    remoteBindAddress: normalizeRemoteBindAddress(config.remoteBindAddress),
    remoteLanTls: config.remoteLanTls === true,
    remoteRelayUrl: config.remoteRelayUrl || '',
    remoteToken: '',
    remoteRelayToken: '',
    remoteDevices: [],
  };
}

/** @param {unknown} snap */
function parkRemoteSnapshot(snap) {
  const base = snap && typeof snap === 'object' ? snap : {};
  return {
    ...base,
    available: false,
    enabled: false,
    listening: false,
    urls: [],
    token: '',
    pairingQr: '',
    pairingLinkUrl: '',
    pairingExpiresAtMs: null,
  };
}

/** @param {{ disabledPlugins?: string[] }} [options] */
function readDisabledPlugins(options = {}) {
  if (Array.isArray(options.disabledPlugins)) return options.disabledPlugins;
  try {
    if (!app?.getPath) return [];
    return loadConfig().disabledPlugins || [];
  } catch {
    return [];
  }
}

module.exports = {
  DEFAULTS,
  REMOTE_FEATURE_ENABLED,
  PET_LEDGER_VERSION,
  loadConfig,
  loadConfigReadOnly,
  readConfigSnapshot,
  configRevision,
  saveConfig,
  publicConfig,
  parkRemoteSnapshot,
  defaultWorkspace,
  hasStoredWorkspace,
  configPath,
  credentialsPath,
  petLedgerPath,
  loadPetLedger,
  savePetLedger,
  flushPetLedger,
  flushPetLedgerSync,
  credentialStorageMode,
  setSafeStorageForTests,
  readDisabledPlugins,
  normalizeHarnessRecovery,
  normalizePluginRecovery,
  normalizeRendererConfigPatch,
  normalizeLauncherConfigPatch,
  normalizePetState,
  normalizeRemotePatch,
  normalizeRemoteBindAddress,
  normalizeRemoteConfig,
};
