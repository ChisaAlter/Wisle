'use strict';

/**
 * Pure domain codecs, VS Code-style scope tables, bidirectional safe YAML parser,
 * secret-scan barrier, wallpaper offloading parser, and LWW + `null`-tombstone
 * merge helpers for Plane B Account Profile Sync (`account-profile-sync.js`).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');
const { atomicWriteFileSync } = require('../../shared/fs-safe');
const { redactText } = require('../../shared/secret-redactor');
const { SAFE_SKILL_ID, sanitizeMcpServerForBundle, validateBundlePluginSpec, validateBundleSkill } = require('../workspace-bundle-schema');
const { normalizeRoutingPolicy } = require('./credential-broker-helpers');
const { createCloudError, isPlainObject, readFileNoFollowSync } = require('./crypto-envelope');
const { hasSensitivePathSegment, isSecretEnvFileName } = require('./secret-file-barrier');

const PROFILE_SYNC_DOMAINS = Object.freeze(['settings', 'keybindings', 'skills', 'plugins', 'mcp', 'routing']);
const PROFILE_SYNC_CONFIG_FILENAME = 'cloud-account-profile-sync.json';
const UI_PREFS_FILENAME = 'ui-prefs.json';
const MAX_SKILL_FILE_BYTES = 1024 * 1024;
const MAX_WALLPAPER_BYTES = 4 * 1024 * 1024;

const SAFE_YAML_TAGS = Object.freeze(new Set([
  'tag:yaml.org,2002:str', 'tag:yaml.org,2002:int', 'tag:yaml.org,2002:float',
  'tag:yaml.org,2002:bool', 'tag:yaml.org,2002:null', 'tag:yaml.org,2002:map', 'tag:yaml.org,2002:seq',
]));
const FORBIDDEN_PROTO_KEYS = Object.freeze(new Set(['__proto__', 'constructor', 'prototype']));
const JS_YAML_TAG_RE = /(?:!!js\/|tag:yaml\.org,2002:js\/)/i;

const SETTINGS_SCOPE_TABLE = Object.freeze({
  theme: 'application', locale: 'application', closeToTray: 'window',
  approvalPopupEnabled: 'application', whaleAssistantEnabled: 'application',
  dshImEnabled: 'application', acpAgentsEnabled: 'application',
  terminalShellIntegrationEnabled: 'application', starPrompt: 'application',
  disabledPlugins: 'application', autoDownloadUpdates: 'application',
  askOnUpdate: 'application', updateChannel: 'application',
  host: 'machine', port: 'machine', dshBin: 'machine', nodeBin: 'machine',
  openAtLogin: 'machine', openDevTools: 'machine', backgroundDesktopEnabled: 'machine',
  developerMode: 'machine', workspace: 'machine', updateProxy: 'machine',
  downloadRoute: 'machine', windowAcrylic: 'machine', windowCrystal: 'machine',
  'pwsh-sandbox': 'machine', 'bash-sandbox': 'machine', apiKey: 'machine',
  baseUrl: 'machine', githubToken: 'machine', pluginRecovery: 'machine',
  harnessAutoRestart: 'machine', harnessRestartMaxAttempts: 'machine',
  harnessRestartBaseDelayMs: 'machine', quitAfterStart: 'machine', autoStartDesktop: 'machine',
});

const MACHINE_ONLY_NESTED_KEYS = Object.freeze(new Set([
  'windowAcrylic', 'windowCrystal', 'pwsh-sandbox', 'bash-sandbox',
  'dshBin', 'nodeBin', 'openAtLogin', 'openDevTools', 'backgroundDesktopEnabled',
  'developerMode', 'updateProxy', 'downloadRoute', 'workspace', 'apiKey', 'githubToken',
]));

const PORTABLE_STDIO_RUNNERS = Object.freeze(new Set(['npx', 'uvx', 'docker', 'node', 'python', 'python3', 'bunx', 'pnpx']));
const WIN32_CMD_SHIM_RUNNERS = Object.freeze(new Set(['npx', 'pnpx', 'bunx']));
const KEYBINDING_PROFILE_RE = /^(desktop|web):(macos|windows|linux)$/;
const KEYBINDING_CMD_RE = /^[a-z][a-zA-Z0-9-]*(?:\.[a-zA-Z][a-zA-Z0-9-]*)+$/;
const VALID_MODIFIERS = Object.freeze(new Set(['primary', 'control', 'alt', 'shift', 'meta']));
const DATA_IMAGE_URI_RE = /^data:image\/(png|jpeg|jpg|webp|gif|avif);base64,([A-Za-z0-9+/=\s]+)$/i;

const SECRET_TEXT_PATTERNS = Object.freeze([
  { id: 'private-key-pem', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { id: 'openai-deepseek-key', re: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/ },
  { id: 'github-token', re: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { id: 'aws-access-key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { id: 'slack-token', re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/ },
  { id: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: 'bearer-literal', re: /\bBearer\s+(?!\$\{[A-Za-z_][A-Za-z0-9_]*\})[A-Za-z0-9._~+/-]{20,}={0,2}\b/i },
  { id: 'env-secret-assignment', re: /(?:^|[\s"'`])(?:[A-Z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|PRIVATE_KEY|PASSWORD|AUTH_TOKEN))\s*[:=]\s*["']?(?!\$\{[A-Za-z_][A-Za-z0-9_]*\})[A-Za-z0-9._~/+=-]{12,}/i },
]);

/** @param {unknown} v @returns {string} */
function cleanStr(v) { return typeof v === 'string' ? v.trim() : ''; }

/** @param {string} filePath @returns {any} */
function readJsonNoFollow(filePath) {
  const res = readFileNoFollowSync(filePath);
  if (res.status !== 'ok') return null;
  try { return JSON.parse(res.text); } catch { return null; }
}

/** @param {unknown} list @param {Set<string>} [exclude] @returns {string[]} */
function normalizeUniqueStrings(list, exclude) {
  if (!Array.isArray(list)) return [];
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const s = cleanStr(item);
    if (!s || seen.has(s) || exclude?.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

/** @param {unknown} value @param {number} [depth] */
function assertNoPrototypePollution(value, depth = 0) {
  if (depth > 32 || !value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) assertNoPrototypePollution(item, depth + 1);
    return;
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) throw createCloudError('UNSAFE_YAML_KEY', `Forbidden object key in synced document: ${key}`);
    assertNoPrototypePollution(/** @type {Record<string, unknown>} */ (value)[key], depth + 1);
  }
}

/**
 * Bidirectional safe YAML parser rejecting `!!js/*`, custom/binary tags, alias bombs,
 * and prototype-pollution keys on both export and import.
 * @param {string} yamlText
 * @param {string} [label]
 */
function parseSafeYaml(yamlText, label = 'yaml') {
  const text = String(yamlText ?? '');
  if (JS_YAML_TAG_RE.test(text)) throw createCloudError('UNSAFE_YAML_TAG', `Rejected forbidden !!js/* tag in ${label}`);
  if (!text.trim()) return null;
  const doc = YAML.parseDocument(text, { schema: 'core', strict: true, customTags: [] });
  if (doc.errors.length > 0) throw createCloudError('YAML_PARSE_ERROR', `Failed to parse ${label}: ${doc.errors[0].message}`);
  for (const warning of doc.warnings) {
    if (/unresolved tag/i.test(warning.message)) {
      throw createCloudError('UNSAFE_YAML_TAG', `Rejected unresolved YAML tag in ${label}: ${warning.message}`);
    }
  }
  /** @type {string | null} */
  let badTag = null;
  YAML.visit(doc, {
    Node(_key, node) {
      const tag = node && typeof node === 'object' && 'tag' in node ? /** @type {{ tag?: unknown }} */ (node).tag : null;
      if (typeof tag === 'string' && tag && !SAFE_YAML_TAGS.has(tag)) {
        badTag = tag;
        return YAML.visit.BREAK;
      }
      return undefined;
    },
  });
  if (badTag) throw createCloudError('UNSAFE_YAML_TAG', `Rejected non-JSON YAML tag "${badTag}" in ${label}`);
  const parsed = doc.toJS({ maxAliasCount: 25 });
  assertNoPrototypePollution(parsed);
  return parsed;
}

/** @param {unknown} value @param {string} [label] @returns {string} */
function stringifySafeYaml(value, label = 'yaml') {
  assertNoPrototypePollution(value);
  const rendered = YAML.stringify(JSON.parse(JSON.stringify(value ?? {})), { schema: 'core' });
  parseSafeYaml(rendered, `${label}-export`);
  return rendered;
}

/** @param {string} key @returns {boolean} */
function isMachineScopedSettingKey(key) {
  if (typeof key !== 'string' || !key || key.startsWith('remote')) return true;
  if (Object.prototype.hasOwnProperty.call(SETTINGS_SCOPE_TABLE, key)) {
    return /** @type {Record<string, string>} */ (SETTINGS_SCOPE_TABLE)[key] === 'machine';
  }
  return true;
}

/** @param {unknown} value @param {string} [parentKey] @returns {any} */
function stripMachineScopedNested(value, parentKey = '') {
  if (Array.isArray(value)) {
    return value.map((item) => stripMachineScopedNested(item, parentKey)).filter((item) => item !== undefined);
  }
  if (!isPlainObject(value)) return value;
  /** @type {Record<string, any>} */
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (FORBIDDEN_PROTO_KEYS.has(key) || key.startsWith('remote') || MACHINE_ONLY_NESTED_KEYS.has(key)) continue;
    if (parentKey === 'live2dPet' && (key === 'x' || key === 'y' || key === 'dsh' || key === 'assistantSessionId')) continue;
    if (key === 'id' && (val === 'pwsh-sandbox' || val === 'bash-sandbox')) return undefined;
    const cleaned = stripMachineScopedNested(val, key);
    if (cleaned !== undefined) out[key] = cleaned;
  }
  return out;
}

/** @param {Record<string, any>} rawConfig @param {Iterable<string>} [ignoredSettings] */
function extractPortableShellSettings(rawConfig, ignoredSettings = []) {
  if (!isPlainObject(rawConfig)) return {};
  const ignored = new Set(ignoredSettings);
  /** @type {Record<string, any>} */
  const out = {};
  for (const [key, val] of Object.entries(rawConfig)) {
    if (ignored.has(key) || FORBIDDEN_PROTO_KEYS.has(key)) continue;
    if (key === 'live2dPet' && isPlainObject(val)) {
      const cleanedPet = stripMachineScopedNested(val, 'live2dPet');
      if (cleanedPet && Object.keys(cleanedPet).length > 0) out.live2dPet = cleanedPet;
      continue;
    }
    if (!isMachineScopedSettingKey(key)) out[key] = stripMachineScopedNested(val, key);
  }
  return out;
}

/** @param {unknown} raw @returns {Record<string, any>} */
function sanitizeTierAUiPrefs(raw) {
  if (!isPlainObject(raw)) return {};
  /** @type {Record<string, any>} */
  const out = {};
  if (raw.shellMode === 'tabs' || raw.shellMode === 'classic' || raw.shellMode === null) out.shellMode = raw.shellMode;
  if (typeof raw.renderMarkdown === 'boolean' || raw.renderMarkdown === null) out.renderMarkdown = raw.renderMarkdown;
  if (typeof raw.fileWordWrap === 'boolean' || raw.fileWordWrap === null) out.fileWordWrap = raw.fileWordWrap;
  if (isPlainObject(raw.stats) && isPlainObject(raw.stats.preferences)) {
    out.stats = { preferences: stripMachineScopedNested(raw.stats.preferences) };
  } else if (raw.stats === null) {
    out.stats = null;
  }
  return out;
}

/** @param {string} userDataDir */
function readTierAUiPrefs(userDataDir) {
  return sanitizeTierAUiPrefs(readJsonNoFollow(path.join(userDataDir, UI_PREFS_FILENAME)));
}

/** @param {string} userDataDir @param {Record<string, any>} prefs */
function writeTierAUiPrefs(userDataDir, prefs) {
  const clean = sanitizeTierAUiPrefs(prefs);
  const filePath = path.join(userDataDir, UI_PREFS_FILENAME);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  atomicWriteFileSync(filePath, `${JSON.stringify(clean, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  return clean;
}

/** Extract portable `pet-ledger.json` `growth` summary, excluding local `dsh.files` byte cursors. @param {unknown} ledger */
function extractPetLedgerGrowthSummary(ledger) {
  if (!isPlainObject(ledger) || !isPlainObject(ledger.growth)) return null;
  const g = ledger.growth;
  return {
    ...(Number.isInteger(g.accountingVersion) ? { accountingVersion: g.accountingVersion } : {}),
    points: Number.isFinite(g.points) ? Math.max(0, Number(g.points)) : 0,
    tokensFed: Number.isFinite(g.tokensFed) ? Math.max(0, Number(g.tokensFed)) : 0,
    tokensSeen: Number.isFinite(g.tokensSeen) ? Math.max(0, Number(g.tokensSeen)) : 0,
    ...(isPlainObject(g.baseline) ? { baseline: { ...g.baseline } } : {}),
    ...(isPlainObject(g.today) ? { today: { ...g.today } } : {}),
    ...(isPlainObject(g.food) ? { food: { version: g.food.version, source: g.food.source, available: Boolean(g.food.available) } } : {}),
  };
}

/** @param {Record<string, any> | null} localLedger @param {Record<string, any> | null} remoteGrowth */
function mergePetLedgerGrowth(localLedger, remoteGrowth) {
  const cleanRemote = extractPetLedgerGrowthSummary({ growth: remoteGrowth });
  if (!cleanRemote) return localLedger;
  const base = isPlainObject(localLedger) ? { ...localLedger } : { version: 2, committed: true, revision: 1, growth: {}, dsh: { files: {}, openTurns: {} } };
  const localGrowth = extractPetLedgerGrowthSummary(base) || { points: 0, tokensFed: 0, tokensSeen: 0 };
  return {
    ...base,
    growth: {
      ...localGrowth,
      ...cleanRemote,
      points: Math.max(localGrowth.points || 0, cleanRemote.points || 0),
      tokensFed: Math.max(localGrowth.tokensFed || 0, cleanRemote.tokensFed || 0),
      tokensSeen: Math.max(localGrowth.tokensSeen || 0, cleanRemote.tokensSeen || 0),
    },
  };
}

/** @param {unknown} raw */
function parseWallpaperDataUri(raw) {
  if (typeof raw !== 'string') return null;
  const m = DATA_IMAGE_URI_RE.exec(raw.trim());
  if (!m) return null;
  const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
  const buffer = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
  if (buffer.byteLength === 0 || buffer.byteLength > MAX_WALLPAPER_BYTES) {
    throw createCloudError('VALIDATION_ERROR', `Custom wallpaper exceeds ${MAX_WALLPAPER_BYTES} byte limit`);
  }
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  return { mimeType: `image/${m[1].toLowerCase()}`, ext, buffer, sha256, artifactPath: `account-profile/wallpapers/${sha256}.${ext}` };
}

/** @param {string} text @returns {{ safe: boolean, reasons: string[] }} */
function scanTextForSecrets(text) {
  const raw = String(text ?? '');
  /** @type {string[]} */
  const reasons = [];
  for (const rule of SECRET_TEXT_PATTERNS) {
    if (rule.re.test(raw)) reasons.push(rule.id);
  }
  if (reasons.length === 0 && redactText(raw, { profile: 'audit' }).redacted) reasons.push('secret-redactor-match');
  return { safe: reasons.length === 0, reasons };
}

/** @typedef {{ hash: string, updatedAtMs: number }} ProfileBaselineEntry */
/** @typedef {Record<string, Record<string, ProfileBaselineEntry>>} ProfileBaselineStore */

/** Deterministic JSON serialization with sorted object keys for stable hashing and diffing. @param {unknown} value @returns {string} */
function canonicalJsonStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJsonStringify(item)).join(',')}]`;
  const obj = /** @type {Record<string, unknown>} */ (value);
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(obj[k])}`).join(',')}}`;
}

/** @param {unknown} value @returns {string} */
function hashProfileValue(value) {
  return crypto.createHash('sha256').update(canonicalJsonStringify(value), 'utf8').digest('hex');
}

/** @param {unknown} raw @returns {ProfileBaselineStore} */
function normalizeBaselineStore(raw) {
  if (!isPlainObject(raw)) return {};
  /** @type {ProfileBaselineStore} */
  const out = {};
  for (const [domain, entries] of Object.entries(raw)) {
    if (FORBIDDEN_PROTO_KEYS.has(domain) || !isPlainObject(entries)) continue;
    /** @type {Record<string, ProfileBaselineEntry>} */
    const clean = {};
    for (const [key, item] of Object.entries(entries)) {
      if (FORBIDDEN_PROTO_KEYS.has(key) || !isPlainObject(item)) continue;
      if (typeof item.hash !== 'string' || !item.hash || !Number.isFinite(item.updatedAtMs)) continue;
      clean[key] = { hash: item.hash, updatedAtMs: Math.trunc(Number(item.updatedAtMs)) };
    }
    out[domain] = clean;
  }
  return out;
}

/**
 * Resolve a local entry's LWW timestamp against its last-synced baseline:
 * unchanged keys keep `baseline.updatedAtMs`, modified keys clamp monotonically
 * to `Math.max(nowTs, baseTs + 1)` so past-skewed clocks never drop local edits,
 * and brand-new keys use `fallbackTs` (default `nowTs`).
 * @param {unknown} value
 * @param {ProfileBaselineEntry | undefined} baseEntry
 * @param {number} nowTs
 * @param {number} [fallbackTs]
 * @returns {number}
 */
function resolveLocalEntryTimestamp(value, baseEntry, nowTs, fallbackTs = nowTs) {
  if (!baseEntry) return fallbackTs;
  const baseTs = Number.isFinite(baseEntry.updatedAtMs) ? Number(baseEntry.updatedAtMs) : 0;
  return hashProfileValue(value) === baseEntry.hash ? baseTs : Math.max(nowTs, baseTs + 1);
}

/**
 * Convert a plain local object + tombstones into a versioned LWW map using `domainBaseline`
 * so unmodified local keys retain their baseline timestamp instead of stamping `now()`.
 * @param {Record<string, any>} obj
 * @param {number} nowTs
 * @param {Record<string, number>} [tombstones]
 * @param {Record<string, ProfileBaselineEntry>} [domainBaseline]
 */
function toVersionedMapWithBaseline(obj, nowTs, tombstones = {}, domainBaseline = {}) {
  /** @type {Record<string, { value: any, updatedAtMs: number }>} */
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    out[k] = { value: v, updatedAtMs: resolveLocalEntryTimestamp(v, domainBaseline?.[k], nowTs) };
  }
  for (const [k, delTs] of Object.entries(tombstones || {})) {
    if (!Object.prototype.hasOwnProperty.call(out, k) && Number.isFinite(delTs)) {
      out[k] = { value: null, updatedAtMs: resolveLocalEntryTimestamp(null, domainBaseline?.[k], Number(delTs)) };
    }
  }
  return out;
}

/**
 * Re-stamp an existing local versioned map against `domainBaseline`.
 * @param {Record<string, { value: any, updatedAtMs: number }>} map
 * @param {number} nowTs
 * @param {Record<string, ProfileBaselineEntry>} [domainBaseline]
 */
function applyBaselineToVersionedMap(map, nowTs, domainBaseline = {}) {
  for (const [k, entry] of Object.entries(map || {})) {
    if (!entry || entry.value === null) continue;
    entry.updatedAtMs = resolveLocalEntryTimestamp(entry.value, domainBaseline?.[k], nowTs, entry.updatedAtMs);
  }
  return map;
}

/**
 * Snapshot per-key `{ hash, updatedAtMs }` entries from a merged versioned map.
 * @param {Record<string, { value: any, updatedAtMs: number }>} merged
 * @returns {Record<string, ProfileBaselineEntry>}
 */
function buildBaselineFromMerged(merged) {
  /** @type {Record<string, ProfileBaselineEntry>} */
  const out = {};
  for (const [k, entry] of Object.entries(merged || {})) {
    if (FORBIDDEN_PROTO_KEYS.has(k) || !isPlainObject(entry)) continue;
    out[k] = {
      hash: hashProfileValue(entry.value),
      updatedAtMs: Number.isFinite(entry.updatedAtMs) ? Math.trunc(Number(entry.updatedAtMs)) : 0,
    };
  }
  return out;
}

/**
 * Snapshot flattened keybindings partition baseline (`${profileKey}/${cmdId}`).
 * @param {Record<string, Record<string, { value: any, updatedAtMs: number }>>} mergedPartitions
 * @returns {Record<string, ProfileBaselineEntry>}
 */
function buildKeybindingsBaseline(mergedPartitions) {
  /** @type {Record<string, ProfileBaselineEntry>} */
  const out = {};
  for (const [pKey, entries] of Object.entries(mergedPartitions || {})) {
    for (const [cmdId, entry] of Object.entries(entries || {})) {
      if (!isPlainObject(entry)) continue;
      out[`${pKey}/${cmdId}`] = {
        hash: hashProfileValue(entry.value),
        updatedAtMs: Number.isFinite(entry.updatedAtMs) ? Math.trunc(Number(entry.updatedAtMs)) : 0,
      };
    }
  }
  return out;
}

/**
 * Merge versioned key-level maps using LWW (`updatedAtMs`) and explicit `null` tombstones.
 * @param {Record<string, { value: any, updatedAtMs: number }>} localMap
 * @param {Record<string, { value: any, updatedAtMs: number }>} remoteMap
 */
function mergeEntryMaps(localMap, remoteMap) {
  const keys = new Set([...Object.keys(localMap || {}), ...Object.keys(remoteMap || {})]);
  /** @type {Record<string, { value: any, updatedAtMs: number }>} */
  const merged = {};
  let changedLocally = false;
  let changedRemotely = false;
  for (const key of keys) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) continue;
    const loc = localMap?.[key];
    const rem = remoteMap?.[key];
    if (loc && !rem) { merged[key] = loc; changedRemotely = true; continue; }
    if (!loc && rem) { merged[key] = rem; changedLocally = true; continue; }
    if (!loc || !rem) continue;
    const locTs = Number.isFinite(loc.updatedAtMs) ? Number(loc.updatedAtMs) : 0;
    const remTs = Number.isFinite(rem.updatedAtMs) ? Number(rem.updatedAtMs) : 0;
    const differs = canonicalJsonStringify(loc.value) !== canonicalJsonStringify(rem.value);
    if (!differs) {
      merged[key] = rem;
    } else if (remTs >= locTs) {
      merged[key] = rem;
      changedLocally = true;
    } else {
      merged[key] = loc;
      changedRemotely = true;
    }
  }
  return { merged, changedLocally, changedRemotely };
}

/** @param {unknown} raw */
function isValidKeybindingEntry(raw) {
  if (raw === null) return true;
  if (!isPlainObject(raw) || typeof raw.code !== 'string' || !raw.code.trim()) return false;
  if (!Array.isArray(raw.modifiers) || !raw.modifiers.every((m) => typeof m === 'string' && VALID_MODIFIERS.has(m))) return false;
  if (raw.secondCode !== undefined && (typeof raw.secondCode !== 'string' || !raw.secondCode.trim())) return false;
  return Object.keys(raw).every((k) => k === 'code' || k === 'modifiers' || k === 'secondCode');
}

/** @param {unknown} raw */
function normalizeKeybindingsDoc(raw) {
  if (!isPlainObject(raw) || !isPlainObject(raw.profiles)) {
    return { schemaVersion: 2, profiles: /** @type {Record<string, Record<string, any>>} */ ({}) };
  }
  const schemaVersion = raw.schemaVersion === 1 ? 1 : 2;
  /** @type {Record<string, Record<string, any>>} */
  const profiles = {};
  for (const [profileKey, bindings] of Object.entries(raw.profiles)) {
    if (!KEYBINDING_PROFILE_RE.test(profileKey) || !isPlainObject(bindings)) continue;
    /** @type {Record<string, any>} */
    const cleanBindings = {};
    for (const [cmdId, binding] of Object.entries(bindings)) {
      if (!KEYBINDING_CMD_RE.test(cmdId) || !isValidKeybindingEntry(binding)) continue;
      if (binding === null) { cleanBindings[cmdId] = null; continue; }
      const b = /** @type {{ code: string, modifiers: string[], secondCode?: string }} */ (binding);
      cleanBindings[cmdId] = { code: b.code, modifiers: [...b.modifiers], ...(b.secondCode !== undefined ? { secondCode: b.secondCode } : {}) };
    }
    profiles[profileKey] = cleanBindings;
  }
  return { schemaVersion, profiles };
}

/**
 * Merge OS-partitioned keybindings maps (`desktop:macos`, `desktop:windows`, etc.) with `null` tombstones.
 * @param {Record<string, Record<string, { value: any, updatedAtMs: number }>>} localPartitions
 * @param {Record<string, Record<string, { value: any, updatedAtMs: number }>>} remotePartitions
 */
function mergeKeybindingPartitions(localPartitions, remotePartitions) {
  const partitionKeys = new Set([...Object.keys(localPartitions || {}), ...Object.keys(remotePartitions || {})]);
  /** @type {Record<string, Record<string, { value: any, updatedAtMs: number }>>} */
  const merged = {};
  let changedLocally = false;
  let changedRemotely = false;
  for (const pKey of partitionKeys) {
    if (!KEYBINDING_PROFILE_RE.test(pKey)) continue;
    const res = mergeEntryMaps(localPartitions?.[pKey] || {}, remotePartitions?.[pKey] || {});
    merged[pKey] = res.merged;
    if (res.changedLocally) changedLocally = true;
    if (res.changedRemotely) changedRemotely = true;
  }
  return { merged, changedLocally, changedRemotely };
}

/** @param {string} relPath @returns {boolean} */
function isSafeSkillRelPath(relPath) {
  const norm = String(relPath || '').replaceAll('\\', '/').replace(/^\/+/, '');
  if (!norm || norm.includes('\0')) return false;
  const segs = norm.split('/');
  if (segs.some((s) => !s || s === '.' || s === '..' || isSecretEnvFileName(s))) return false;
  return !hasSensitivePathSegment(norm);
}

/**
 * @param {string} filePath
 * @param {string} relLabel
 * @param {Array<{ path: string, reason: string }>} blockedOut
 */
function readValidatedSkillTextFile(filePath, relLabel, blockedOut) {
  let st;
  try { st = fs.lstatSync(filePath); } catch (err) {
    if (/** @type {any} */ (err)?.code !== 'ENOENT') blockedOut.push({ path: relLabel, reason: 'lstat-error' });
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile()) { blockedOut.push({ path: relLabel, reason: 'symlink-rejected' }); return null; }
  if (st.size > MAX_SKILL_FILE_BYTES) { blockedOut.push({ path: relLabel, reason: 'exceeds-1mib-limit' }); return null; }
  const readRes = readFileNoFollowSync(filePath);
  if (readRes.status !== 'ok') return null;
  const scan = scanTextForSecrets(readRes.text);
  if (!scan.safe) { blockedOut.push({ path: relLabel, reason: `secret-detected:${scan.reasons.join(',')}` }); return null; }
  const buf = Buffer.from(readRes.text, 'utf8');
  return {
    content: readRes.text,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    bytes: buf.byteLength,
    mtimeMs: Math.trunc(st.mtimeMs),
  };
}

/** @param {string} skillDir @param {string} baseDir @param {Record<string, { content: string, sha256: string, bytes: number }>} filesOut @param {Array<{ path: string, reason: string }>} blockedOut */
function walkSkillFilesSafe(skillDir, baseDir, filesOut, blockedOut) {
  let entries;
  try { entries = fs.readdirSync(skillDir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.name === '.dsh-github-source.json' || entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(skillDir, entry.name);
    const rel = path.relative(baseDir, full).replaceAll('\\', '/');
    let st;
    try { st = fs.lstatSync(full); } catch (err) {
      blockedOut.push({ path: rel, reason: `lstat-error:${/** @type {any} */ (err)?.code || 'unknown'}` });
      continue;
    }
    if (st.isSymbolicLink()) { blockedOut.push({ path: rel, reason: 'symlink-rejected' }); continue; }
    if (!isSafeSkillRelPath(rel)) { blockedOut.push({ path: rel, reason: 'sensitive-path-blocked' }); continue; }
    if (st.isDirectory()) { walkSkillFilesSafe(full, baseDir, filesOut, blockedOut); continue; }
    if (!st.isFile()) continue;
    const fileRec = readValidatedSkillTextFile(full, rel, blockedOut);
    if (fileRec) filesOut[rel] = { content: fileRec.content, sha256: fileRec.sha256, bytes: fileRec.bytes };
  }
}

/** @param {string} skillDir @param {string} skillId @param {string} dshHome */
function tryReadGithubSkillRef(skillDir, skillId, dshHome) {
  const parsed = readJsonNoFollow(path.join(skillDir, '.dsh-github-source.json'));
  if (!isPlainObject(parsed)) return null;
  let source = cleanStr(parsed.source);
  if (!source && cleanStr(parsed.owner) && cleanStr(parsed.repo)) {
    const sub = cleanStr(parsed.subpath).replace(/^\/+/, '');
    source = `github:${cleanStr(parsed.owner)}/${cleanStr(parsed.repo)}${sub ? `#${sub}` : ''}`;
  }
  if (!source.startsWith('github:')) return null;
  const checked = validateBundleSkill({ id: skillId, source }, dshHome);
  return checked.valid && checked.sourceType === 'github' ? checked.source : null;
}

/** @param {string} skillPath @param {string} skillId @param {string} dshHome @param {number} nowMs @param {Array<{ path: string, reason: string }>} blocked */
function collectSingleSkillEntry(skillPath, skillId, dshHome, nowMs, blocked) {
  let st;
  try { st = fs.lstatSync(skillPath); } catch (err) {
    blocked.push({ path: `skills/${skillId}`, reason: `lstat-error:${/** @type {any} */ (err)?.code || 'unknown'}` });
    return null;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return null;
  const updatedAtMs = st.mtimeMs > 0 ? Math.min(Math.trunc(st.mtimeMs), nowMs) : nowMs;
  const ghRef = tryReadGithubSkillRef(skillPath, skillId, dshHome);
  if (ghRef) return { value: { kind: 'github', id: skillId, source: ghRef }, updatedAtMs };
  /** @type {Record<string, { content: string, sha256: string, bytes: number }>} */
  const files = {};
  walkSkillFilesSafe(skillPath, skillPath, files, blocked);
  return Object.keys(files).length > 0 ? { value: { kind: 'inline', id: skillId, files }, updatedAtMs } : null;
}

/**
 * Collect `$DSH_HOME/AGENTS.md` and `$DSH_HOME/skills/**` ONLY (strictly excludes
 * `~/.agents`, `~/.claude`, `~/.codex`, and repo-local skills).
 * @param {string} dshHome
 * @param {number} nowMs
 */
function collectLocalSkillsDomain(dshHome, nowMs) {
  /** @type {Record<string, { value: any, updatedAtMs: number }>} */
  const entries = {};
  /** @type {Array<{ path: string, reason: string }>} */
  const blocked = [];
  if (!dshHome) return { entries, blocked };

  const agents = readValidatedSkillTextFile(path.join(dshHome, 'AGENTS.md'), 'AGENTS.md', blocked);
  if (agents) {
    const updatedAtMs = agents.mtimeMs > 0 ? Math.min(agents.mtimeMs, nowMs) : nowMs;
    entries['AGENTS.md'] = {
      value: { kind: 'agents-md', content: agents.content, sha256: agents.sha256, bytes: agents.bytes },
      updatedAtMs,
    };
  }
  const skillsDir = path.join(dshHome, 'skills');
  /** @type {import('node:fs').Dirent[]} */
  let skillDirs = [];
  try {
    const dirStat = fs.lstatSync(skillsDir);
    if (!dirStat.isSymbolicLink() && dirStat.isDirectory()) skillDirs = fs.readdirSync(skillsDir, { withFileTypes: true });
  } catch (err) {
    if (/** @type {any} */ (err)?.code !== 'ENOENT') blocked.push({ path: 'skills', reason: 'lstat-error' });
  }
  for (const dirent of skillDirs) {
    if (!SAFE_SKILL_ID.test(dirent.name) || dirent.isSymbolicLink() || !dirent.isDirectory()) continue;
    const item = collectSingleSkillEntry(path.join(skillsDir, dirent.name), dirent.name, dshHome, nowMs, blocked);
    if (item) entries[`skill:${dirent.name}`] = item;
  }
  return { entries, blocked };
}

/** @param {string} dshHome @param {Set<string>} ignored @param {number} nowMs */
function collectAllowlistedPackagePlugins(dshHome, ignored, nowMs) {
  /** @type {Record<string, { value: any, updatedAtMs: number }>} */
  const plugins = {};
  /** @type {Array<{ name: string, spec: string, error: string }>} */
  const rejected = [];
  if (!dshHome) return { plugins, rejected };
  const pkg = readJsonNoFollow(path.join(dshHome, 'profiles', 'web', 'package.json'));
  const deps = isPlainObject(pkg?.dependencies) ? pkg.dependencies : {};
  for (const [name, spec] of Object.entries(deps)) {
    if (ignored.has(name) || typeof spec !== 'string') continue;
    const trimmed = spec.trim();
    if (/^(?:file:|link:|workspace:|portal:)/i.test(trimmed)) {
      rejected.push({ name, spec: trimmed, error: 'local-plugin-spec-excluded' });
      continue;
    }
    const validated = validateBundlePluginSpec({ name, spec: trimmed });
    if (!validated.valid) {
      rejected.push({ name, spec: trimmed, error: validated.error || 'disallowed-plugin-spec' });
      continue;
    }
    plugins[name] = { value: { name: validated.name, spec: validated.spec, reinstallSpec: validated.reinstallSpec }, updatedAtMs: nowMs };
  }
  return { plugins, rejected };
}

/**
 * Extract declarative plugin manifest (`validateBundlePluginSpec` allowlist), `favorites`,
 * and `disabledPlugins` while excluding `node_modules/`, `link:`, `file:`, `operations[]`,
 * and NEVER reading or syncing elevated `plugin-capabilities.json` grants.
 * @param {{ dshHome: string, userDataDir: string, ignoredPlugins?: string[], nowMs: number }} opts
 */
function collectLocalPluginsDomain({ dshHome, userDataDir, ignoredPlugins = [], nowMs }) {
  const ignored = new Set(ignoredPlugins);
  const { plugins, rejected } = collectAllowlistedPackagePlugins(dshHome, ignored, nowMs);
  const market = readJsonNoFollow(path.join(userDataDir, 'marketplace-state.json'));
  const cfg = readJsonNoFollow(path.join(userDataDir, 'config.json'));
  return {
    plugins,
    favorites: normalizeUniqueStrings(market?.favorites),
    disabledPlugins: normalizeUniqueStrings(cfg?.disabledPlugins, ignored),
    rejected,
  };
}

/**
 * Sanitize an incoming remote `plugins` domain document, strictly dropping any `operations`
 * or elevated `pluginCapabilities` / `grants`.
 * @param {unknown} raw
 */
function sanitizeRemotePluginsDomain(raw) {
  if (!isPlainObject(raw)) return { plugins: {}, favorites: [], disabledPlugins: [] };
  /** @type {Record<string, { value: any, updatedAtMs: number }>} */
  const plugins = {};
  if (isPlainObject(raw.plugins)) {
    for (const [name, entry] of Object.entries(raw.plugins)) {
      if (FORBIDDEN_PROTO_KEYS.has(name) || !isPlainObject(entry)) continue;
      const updatedAtMs = Number.isFinite(entry.updatedAtMs) ? Number(entry.updatedAtMs) : 0;
      if (entry.value === null) { plugins[name] = { value: null, updatedAtMs }; continue; }
      if (!isPlainObject(entry.value)) continue;
      const validated = validateBundlePluginSpec({ name: entry.value.name || name, spec: entry.value.spec || entry.value.reinstallSpec });
      if (validated.valid) {
        plugins[name] = { value: { name: validated.name, spec: validated.spec, reinstallSpec: validated.reinstallSpec }, updatedAtMs };
      }
    }
  }
  return {
    plugins,
    favorites: normalizeUniqueStrings(raw.favorites),
    disabledPlugins: normalizeUniqueStrings(raw.disabledPlugins),
  };
}

/** @param {string} command @returns {string} */
function normalizePortableStdioCommand(command) {
  const trimmed = cleanStr(command);
  if (!trimmed) return '';
  const lower = trimmed.replace(/\.(?:cmd|exe|bat)$/i, '').toLowerCase();
  return PORTABLE_STDIO_RUNNERS.has(lower) ? lower : trimmed;
}

/** @param {string} command @param {NodeJS.Platform} [platform] @returns {string} */
function resolveStdioSpawnCommand(command, platform = process.platform) {
  const canonical = normalizePortableStdioCommand(command);
  return platform === 'win32' && WIN32_CMD_SHIM_RUNNERS.has(canonical) ? `${canonical}.cmd` : canonical;
}

/** @param {unknown} value @returns {boolean} */
function hasAbsoluteOrHomePath(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\') || trimmed.startsWith('~/') || trimmed.startsWith('~\\') || /^\/(?!\/)/.test(trimmed);
}

/** @param {Record<string, any>} record @param {NodeJS.Platform} [platform] */
function sanitizeMcpServerForProfileSync(record, platform = process.platform) {
  if (!isPlainObject(record)) return null;
  const clean = sanitizeMcpServerForBundle(record);
  if (!clean.id) return null;
  if (clean.transport !== 'stdio') return { ...clean, scope: 'portable' };
  const normalizedCommand = normalizePortableStdioCommand(clean.command);
  const args = Array.isArray(clean.args) ? clean.args.map((a) => String(a)) : [];
  const hasMachinePath = hasAbsoluteOrHomePath(clean.command)
    || hasAbsoluteOrHomePath(clean.cwd)
    || args.some((arg) => hasAbsoluteOrHomePath(arg))
    || !PORTABLE_STDIO_RUNNERS.has(normalizedCommand);
  return {
    id: clean.id, name: clean.name, transport: 'stdio',
    command: hasMachinePath ? clean.command : normalizedCommand,
    ...(args.length > 0 ? { args } : {}),
    ...(clean.cwd ? { cwd: clean.cwd } : {}),
    ...(clean.env ? { env: clean.env } : {}),
    scope: hasMachinePath ? 'machine' : 'portable',
    ...(hasMachinePath ? { originPlatform: platform } : {}),
  };
}

/** @param {string} dshHome @param {NodeJS.Platform} [platform] */
function readLocalMcpServersSafe(dshHome, platform = process.platform) {
  if (!dshHome) return [];
  const readRes = readFileNoFollowSync(path.join(dshHome, 'mcp-servers.yaml'));
  if (readRes.status !== 'ok') return [];
  const parsed = parseSafeYaml(readRes.text, 'mcp-servers.yaml');
  const rows = Array.isArray(parsed?.servers) ? parsed.servers : [];
  return rows.map((/** @type {any} */ row) => sanitizeMcpServerForProfileSync(row, platform)).filter(Boolean);
}

/** @param {unknown} rawMap */
function sanitizeRoutingEntriesMap(rawMap) {
  if (!isPlainObject(rawMap)) return {};
  /** @type {Record<string, { value: any, updatedAtMs: number }>} */
  const out = {};
  for (const [key, entry] of Object.entries(rawMap)) {
    if (FORBIDDEN_PROTO_KEYS.has(key) || !isPlainObject(entry)) continue;
    const updatedAtMs = Number.isFinite(entry.updatedAtMs) ? Number(entry.updatedAtMs) : 0;
    if (entry.value === null) { out[key] = { value: null, updatedAtMs }; continue; }
    try { out[key] = { value: normalizeRoutingPolicy(entry.value), updatedAtMs }; } catch { /* ignore malformed routing entry */ }
  }
  return out;
}

module.exports = {
  PROFILE_SYNC_DOMAINS, PROFILE_SYNC_CONFIG_FILENAME, MAX_SKILL_FILE_BYTES,
  SETTINGS_SCOPE_TABLE, cleanStr, readJsonNoFollow, normalizeUniqueStrings,
  parseSafeYaml, stringifySafeYaml, isMachineScopedSettingKey, stripMachineScopedNested,
  extractPortableShellSettings, readTierAUiPrefs, writeTierAUiPrefs,
  extractPetLedgerGrowthSummary, mergePetLedgerGrowth, parseWallpaperDataUri, scanTextForSecrets,
  normalizeBaselineStore, resolveLocalEntryTimestamp, toVersionedMapWithBaseline,
  applyBaselineToVersionedMap, buildBaselineFromMerged, buildKeybindingsBaseline,
  mergeEntryMaps, normalizeKeybindingsDoc, mergeKeybindingPartitions, isSafeSkillRelPath,
  collectLocalSkillsDomain, collectLocalPluginsDomain, sanitizeRemotePluginsDomain,
  normalizePortableStdioCommand, resolveStdioSpawnCommand,
  sanitizeMcpServerForProfileSync, readLocalMcpServersSafe, sanitizeRoutingEntriesMap,
};
