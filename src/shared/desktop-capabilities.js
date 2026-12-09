'use strict';

/** @type {any} */
// @ts-ignore -- semver ships without bundled d.ts in this workspace
const semver = require('semver');

/**
 * Current Wisle Desktop Plugin API version.
 * Plugins declare `dsh.desktop.desktopApiVersion` (e.g. `"1"`, `"^1.0.0"`).
 */
const DESKTOP_API_VERSION = '1';
const DESKTOP_API_SEMVER = '1.0.0';

/** Safe third-party desktop capabilities exposed to community plugins. */
const THIRD_PARTY_CAPABILITIES = Object.freeze([
  'confirm',
  'show-secret',
  'html-preview',
  'state-read',
  'project-read',
]);

const THIRD_PARTY_CAPABILITY_SET = new Set(THIRD_PARTY_CAPABILITIES);

/** Valid side-effect levels a third-party plugin may declare in `dsh.desktop.toolEffects`. */
const THIRD_PARTY_EFFECT_LEVELS = Object.freeze([
  'read',
  'local',
  'external',
  'destructive',
  'code',
]);

const THIRD_PARTY_EFFECT_LEVEL_SET = new Set(THIRD_PARTY_EFFECT_LEVELS);

/** Map from third-party route key (`METHOD /pathname`) to required capability name. */
const ROUTE_CAPABILITY_MAP = Object.freeze({
  'POST /desktop/confirm': 'confirm',
  'POST /desktop/show-secret': 'show-secret',
  'POST /desktop/html-preview': 'html-preview',
  'GET /desktop/state': 'state-read',
  'POST /desktop/project': 'project-read',
});

/** First-party admin routes permanently locked to the host Bearer token. */
const FIRST_PARTY_ONLY_ROUTES = Object.freeze([
  '/install',
  '/desktop/plugin',
  '/desktop/config',
  '/desktop/cloud-credentials',
  '/desktop/cloud-status',
  '/desktop/pet-settings',
  '/desktop/marketplace',
]);

const FIRST_PARTY_ONLY_ROUTE_SET = new Set(FIRST_PARTY_ONLY_ROUTES);

/** Read-only project actions permitted under the `project-read` capability. */
const PROJECT_READ_ACTIONS = new Set([
  'list',
  'get',
  'status',
  'inspect',
  'summary',
  'read',
  'info',
  'metadata',
]);

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @typedef {Object} ValidatedToolEffectAction
 * @property {string} level
 * @property {string} reason
 */

/**
 * @typedef {Object} ValidatedToolEffectEntry
 * @property {string} level
 * @property {boolean} confirm
 * @property {string} reason
 * @property {Record<string, ValidatedToolEffectAction>} [actions]
 */

/**
 * @typedef {Object} ValidatedDesktopManifest
 * @property {string} desktopApiVersion
 * @property {string[]} capabilities
 * @property {Record<string, ValidatedToolEffectEntry>} toolEffects
 */

/**
 * Normalize a declared `desktopApiVersion` string into a semver range and
 * check compatibility against the running host Desktop API version.
 * @param {unknown} declaredVersion
 * @param {string} [hostSemver]
 * @returns {'compatible' | 'incompatible' | 'unknown'}
 */
function checkDesktopApiCompatibility(declaredVersion, hostSemver = DESKTOP_API_SEMVER) {
  if (typeof declaredVersion !== 'string') return 'unknown';
  const trimmed = declaredVersion.trim();
  if (!trimmed || trimmed.length > 64) return 'unknown';
  const normalized = trimmed.replace(/^v/i, '');
  const range = semver.validRange(normalized);
  if (!range) return 'unknown';
  return semver.satisfies(hostSemver, range) ? 'compatible' : 'incompatible';
}

/**
 * Validate one action entry in `toolEffects[tool].actions`.
 * @param {string} toolName
 * @param {string} actionName
 * @param {unknown} rawAction
 * @returns {{ ok: true, action: ValidatedToolEffectAction } | { ok: false, error: string }}
 */
function validateToolEffectAction(toolName, actionName, rawAction) {
  if (!actionName || actionName.length > 200 || !/^[A-Za-z0-9_.:-]+$/.test(actionName)) {
    return { ok: false, error: `Invalid action name "${actionName}" for tool ${toolName}` };
  }
  let actionLevel = '';
  let actionReason = '';
  if (typeof rawAction === 'string') {
    actionLevel = rawAction.trim();
  } else if (isPlainObject(rawAction)) {
    actionLevel = typeof rawAction.level === 'string' ? rawAction.level.trim() : '';
    actionReason = typeof rawAction.reason === 'string' ? rawAction.reason.trim().slice(0, 500) : '';
  } else {
    return { ok: false, error: `Invalid action effect for ${toolName}.${actionName}` };
  }
  if (!THIRD_PARTY_EFFECT_LEVEL_SET.has(actionLevel)) {
    return { ok: false, error: `Unknown effect level "${actionLevel}" for ${toolName}.${actionName}` };
  }
  return { ok: true, action: { level: actionLevel, reason: actionReason } };
}

/**
 * Validate one tool entry in `dsh.desktop.toolEffects`.
 * @param {string} toolName
 * @param {unknown} rawEntry
 * @param {Set<string>} reservedToolNames
 * @returns {{ ok: true, entry: ValidatedToolEffectEntry } | { ok: false, error: string }}
 */
function validateToolEffectEntry(toolName, rawEntry, reservedToolNames) {
  if (!toolName || toolName.length > 200 || !/^[A-Za-z0-9_.:-]+$/.test(toolName)) {
    return { ok: false, error: `Invalid tool name in dsh.desktop.toolEffects: ${toolName}` };
  }
  if (reservedToolNames.has(toolName)) {
    return { ok: false, error: `Third-party plugin cannot override first-party tool: ${toolName}` };
  }
  if (!isPlainObject(rawEntry)) {
    return { ok: false, error: `Tool effect entry for ${toolName} must be an object` };
  }
  const level = typeof rawEntry.level === 'string' ? rawEntry.level.trim() : '';
  if (!THIRD_PARTY_EFFECT_LEVEL_SET.has(level)) {
    return { ok: false, error: `Unknown effect level "${String(rawEntry.level ?? '')}" for tool ${toolName}` };
  }
  /** @type {ValidatedToolEffectEntry} */
  const normalized = {
    level,
    confirm: rawEntry.confirm !== false,
    reason: typeof rawEntry.reason === 'string' ? rawEntry.reason.trim().slice(0, 500) : '',
  };
  if (rawEntry.actions === undefined) {
    return { ok: true, entry: normalized };
  }
  if (!isPlainObject(rawEntry.actions)) {
    return { ok: false, error: `Tool actions for ${toolName} must be an object` };
  }
  /** @type {Record<string, ValidatedToolEffectAction>} */
  const actions = {};
  for (const [actionName, rawAction] of Object.entries(rawEntry.actions)) {
    const res = validateToolEffectAction(toolName, actionName, rawAction);
    if (!res.ok) return res;
    actions[actionName] = res.action;
  }
  normalized.actions = actions;
  return { ok: true, entry: normalized };
}

/**
 * Validate a single toolEffects map from `dsh.desktop.toolEffects`.
 * @param {unknown} rawToolEffects
 * @param {Set<string>} [reservedToolNames]
 * @returns {{ ok: true, toolEffects: Record<string, ValidatedToolEffectEntry> } | { ok: false, error: string }}
 */
function validateToolEffects(rawToolEffects, reservedToolNames = new Set()) {
  if (rawToolEffects === undefined) {
    return { ok: true, toolEffects: {} };
  }
  if (!isPlainObject(rawToolEffects)) {
    return { ok: false, error: 'dsh.desktop.toolEffects must be an object' };
  }
  const entries = Object.entries(rawToolEffects);
  if (entries.length > 200) {
    return { ok: false, error: 'dsh.desktop.toolEffects exceeds maximum of 200 tools' };
  }
  /** @type {Record<string, ValidatedToolEffectEntry>} */
  const toolEffects = {};
  for (const [toolName, rawEntry] of entries) {
    const res = validateToolEffectEntry(toolName, rawEntry, reservedToolNames);
    if (!res.ok) return res;
    toolEffects[toolName] = res.entry;
  }
  return { ok: true, toolEffects };
}

/**
 * Validate the optional `dsh.desktop` manifest block in a plugin's `package.json`.
 * Rejects malformed capability names, invalid desktopApiVersion syntax,
 * unknown effect levels, and overrides of first-party tool tables.
 * @param {unknown} pkg
 * @param {{ reservedToolNames?: Set<string> }} [options]
 * @returns {{ ok: true, manifest: ValidatedDesktopManifest | null } | { ok: false, error: string }}
 */
function validateDesktopManifest(pkg, options = {}) {
  if (!isPlainObject(pkg)) {
    return { ok: false, error: 'package.json must be an object' };
  }
  const dsh = pkg.dsh;
  if (!isPlainObject(dsh) || dsh.desktop === undefined) {
    return { ok: true, manifest: null };
  }
  const desktop = dsh.desktop;
  if (!isPlainObject(desktop)) {
    return { ok: false, error: 'dsh.desktop must be an object' };
  }

  let desktopApiVersion = '';
  if (desktop.desktopApiVersion !== undefined) {
    if (typeof desktop.desktopApiVersion !== 'string' || !desktop.desktopApiVersion.trim() || desktop.desktopApiVersion.trim().length > 64) {
      return { ok: false, error: 'dsh.desktop.desktopApiVersion must be a non-empty version string' };
    }
    const normalized = desktop.desktopApiVersion.trim().replace(/^v/i, '');
    if (!semver.validRange(normalized)) {
      return { ok: false, error: `Invalid dsh.desktop.desktopApiVersion: ${desktop.desktopApiVersion}` };
    }
    desktopApiVersion = desktop.desktopApiVersion.trim();
  }

  /** @type {string[]} */
  const capabilities = [];
  if (desktop.capabilities !== undefined) {
    if (!Array.isArray(desktop.capabilities)) {
      return { ok: false, error: 'dsh.desktop.capabilities must be an array' };
    }
    const seen = new Set();
    for (const rawCap of desktop.capabilities) {
      if (typeof rawCap !== 'string' || !THIRD_PARTY_CAPABILITY_SET.has(rawCap)) {
        return { ok: false, error: `Invalid or unsupported desktop capability: ${String(rawCap)}` };
      }
      if (!seen.has(rawCap)) {
        seen.add(rawCap);
        capabilities.push(rawCap);
      }
    }
  }

  const effectsResult = validateToolEffects(desktop.toolEffects, options.reservedToolNames);
  if (!effectsResult.ok) {
    return effectsResult;
  }

  return {
    ok: true,
    manifest: {
      desktopApiVersion,
      capabilities,
      toolEffects: effectsResult.toolEffects,
    },
  };
}

/**
 * Look up the capability required for a third-party route.
 * Returns null if the route is not a third-party capability route.
 * @param {string} method
 * @param {string} pathname
 * @returns {string | null}
 */
function capabilityForRoute(method, pathname) {
  const key = `${String(method || '').toUpperCase()} ${String(pathname || '')}`;
  /** @type {Record<string, string>} */
  const map = ROUTE_CAPABILITY_MAP;
  return map[key] || null;
}

/**
 * Whether a pathname belongs to a first-party-only admin route.
 * @param {string} pathname
 * @returns {boolean}
 */
function isFirstPartyOnlyRoute(pathname) {
  return FIRST_PARTY_ONLY_ROUTE_SET.has(String(pathname || ''));
}

/**
 * Whether a `/desktop/project` payload represents a read-only query.
 * @param {unknown} payload
 * @returns {boolean}
 */
function isReadOnlyProjectPayload(payload) {
  if (!isPlainObject(payload)) return false;
  const action = typeof payload.action === 'string'
    ? payload.action.trim().toLowerCase()
    : typeof payload.op === 'string'
      ? payload.op.trim().toLowerCase()
      : '';
  if (!action) return true;
  return PROJECT_READ_ACTIONS.has(action);
}

module.exports = {
  DESKTOP_API_VERSION,
  DESKTOP_API_SEMVER,
  THIRD_PARTY_CAPABILITIES,
  THIRD_PARTY_CAPABILITY_SET,
  THIRD_PARTY_EFFECT_LEVELS,
  THIRD_PARTY_EFFECT_LEVEL_SET,
  ROUTE_CAPABILITY_MAP,
  FIRST_PARTY_ONLY_ROUTES,
  checkDesktopApiCompatibility,
  validateToolEffects,
  validateDesktopManifest,
  capabilityForRoute,
  isFirstPartyOnlyRoute,
  isReadOnlyProjectPayload,
};
