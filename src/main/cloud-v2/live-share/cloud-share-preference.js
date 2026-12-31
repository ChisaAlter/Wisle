'use strict';

const { atomicWriteFileSync } = require('../../../shared/fs-safe');
const { assertRegularWriteTarget, isPlainObject, readFileNoFollowSync } = require('../../crypto-envelope');

/** @param {unknown} v @returns {string} */
function cleanStr(v) { return typeof v === 'string' ? v.trim() : ''; }

/**
 * @typedef {{ enabled: boolean, explicitlySet: boolean, preventSuspendWhenSharing: boolean, cloudShareOwnerKey: string | null, updatedAtMs: number, corrupt?: boolean }} PersistedCloudShareConfig
 * @param {string} configFilePath
 * @returns {PersistedCloudShareConfig}
 */
function loadPersistedCloudShareConfig(configFilePath) {
  const read = readFileNoFollowSync(configFilePath);
  if (read.status === 'ok') {
    try {
      const parsed = JSON.parse(read.text);
      if (isPlainObject(parsed)) {
        const storedOwnerKey = cleanStr(parsed.cloudShareOwnerKey) || null;
        const hasEnabled = typeof parsed.enabled === 'boolean';
        // Distinguish an explicit opt-out (persisted against a bound account owner) from legacy default-off
        // state that never recorded an explicit choice (null ownerKey). Legacy enabled=true stays enabled.
        const explicitlySet = typeof parsed.explicitlySet === 'boolean'
          ? parsed.explicitlySet
          : Boolean(hasEnabled && (parsed.enabled === true || storedOwnerKey));
        return {
          enabled: hasEnabled ? parsed.enabled === true : false,
          explicitlySet,
          preventSuspendWhenSharing: parsed.preventSuspendWhenSharing === true,
          cloudShareOwnerKey: storedOwnerKey,
          updatedAtMs: typeof parsed.updatedAtMs === 'number' && Number.isFinite(parsed.updatedAtMs) ? Math.trunc(parsed.updatedAtMs) : 0,
        };
      }
    } catch { /* Corrupt config fails closed until explicitly re-configured */ }
    return { enabled: false, explicitlySet: false, corrupt: true, preventSuspendWhenSharing: false, cloudShareOwnerKey: null, updatedAtMs: 0 };
  }
  return { enabled: false, explicitlySet: false, corrupt: false, preventSuspendWhenSharing: false, cloudShareOwnerKey: null, updatedAtMs: 0 };
}

/** @param {string} configFilePath @param {{ enabled: boolean, explicitlySet?: boolean, preventSuspendWhenSharing: boolean, cloudShareOwnerKey: string | null }} next @param {() => number} now */
function savePersistedCloudShareConfig(configFilePath, next, now) {
  const doc = {
    version: 1,
    enabled: Boolean(next.enabled),
    explicitlySet: next.explicitlySet === true,
    preventSuspendWhenSharing: Boolean(next.preventSuspendWhenSharing),
    cloudShareOwnerKey: next.cloudShareOwnerKey || null,
    updatedAtMs: now(),
  };
  assertRegularWriteTarget(configFilePath);
  atomicWriteFileSync(configFilePath, `${JSON.stringify(doc, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  return doc;
}


/**
 * Pure config transition for explicit setConfig payloads.
 * @param {{ enabled?: boolean, preventSuspendWhenSharing?: boolean, preventSleep?: boolean }} payload
 * @param {PersistedCloudShareConfig} prev
 * @param {string | null} ownerKey
 */
function resolveCloudShareSetConfig(payload, prev, ownerKey) {
  const nextEnabled = typeof payload.enabled === 'boolean' ? payload.enabled : prev.enabled;
  const rawPrevent = payload.preventSuspendWhenSharing !== undefined ? payload.preventSuspendWhenSharing : payload.preventSleep;
  const nextPrevent = typeof rawPrevent === 'boolean' ? rawPrevent : prev.preventSuspendWhenSharing;
  const explicitChoice = typeof payload.enabled === 'boolean' ? true : prev.explicitlySet === true;
  const nextOwnerKey = nextEnabled
    ? ownerKey
    : ((typeof payload.enabled === 'boolean' ? ownerKey : null) || prev.cloudShareOwnerKey || null);
  return {
    enabled: nextEnabled,
    explicitlySet: explicitChoice,
    preventSuspendWhenSharing: nextPrevent,
    cloudShareOwnerKey: nextOwnerKey,
  };
}

/**
 * Default ON applies only to an unconfigured/unbound preference for the verified personal hub owner,
 * never overriding an explicit opt-out, a corrupt config file, or another owner's binding.
 * @param {PersistedCloudShareConfig} persisted @param {string} fileStatus @param {string | null} ownerKey @param {string | null | undefined} accountHubSpaceId @param {boolean} exclusionsCorrupt
 */
function shouldDefaultEnableCloudShare(persisted, fileStatus, ownerKey, accountHubSpaceId, exclusionsCorrupt) {
  if (exclusionsCorrupt || persisted.corrupt || !ownerKey || !cleanStr(accountHubSpaceId)) return false;
  if (fileStatus === 'missing') return true;
  return (!persisted.explicitlySet && persisted.cloudShareOwnerKey === ownerKey)
    || (fileStatus === 'ok' && !persisted.cloudShareOwnerKey);
}

module.exports = {
  loadPersistedCloudShareConfig,
  savePersistedCloudShareConfig,
  resolveCloudShareSetConfig,
  shouldDefaultEnableCloudShare,
};
