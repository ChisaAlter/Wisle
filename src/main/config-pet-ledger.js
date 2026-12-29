'use strict';

const fs = require('fs');
const path = require('path');
const { isDeepStrictEqual } = require('node:util');
const { app } = require('electron');
const { ACCOUNTING_VERSION, normalizeGrowthState } = require('./pet-growth');
const petSettings = require('./pet-settings');
const { atomicWriteFile, atomicWriteFileSync, renameWithRetrySync } = require('../shared/fs-safe');

const PET_LEDGER_VERSION = 2;
const DEFAULT_PET_LEDGER_DEBOUNCE_MS = 250;

/** @param {unknown} value @returns {value is Record<string, any>} */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** @param {string} text @returns {unknown} */
function parseJsonText(text) {
  return JSON.parse(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text);
}

/** @template T @param {T} value @returns {T} */
function freezeDeep(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeDeep(child);
  return Object.freeze(value);
}

/** @param {string} file @returns {string | null} */
function statFileKey(file) {
  try {
    const stat = fs.statSync(file, { bigint: true });
    return [file, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  } catch {
    return null;
  }
}

/** @returns {string} */
function petLedgerPath() {
  return path.join(app.getPath('userData'), 'state', 'pet-ledger.json');
}

const DEFAULT_PET_LEDGER = freezeDeep({
  version: PET_LEDGER_VERSION,
  committed: true,
  revision: 0,
  growth: normalizeGrowthState(undefined),
  dsh: petSettings.normalizeDshState(undefined),
});

/** @param {unknown} raw @returns {raw is Record<string, any>} */
function isValidCommittedPetLedger(raw) {
  return isPlainObject(raw) && raw.version === PET_LEDGER_VERSION && raw.committed === true
    && isPlainObject(raw.growth) && isPlainObject(raw.dsh);
}

/** @param {unknown} revision @param {unknown} growth @param {unknown} dsh */
function makePetLedgerRecord(revision, growth, dsh) {
  return freezeDeep({
    version: PET_LEDGER_VERSION,
    committed: true,
    revision: typeof revision === 'number' && Number.isInteger(revision) && revision >= 0 ? revision : 1,
    growth: normalizeGrowthState(growth),
    dsh: petSettings.normalizeDshState(dsh),
  });
}

/** @param {unknown} growth @param {unknown} dsh */
function isDefaultPetLedger(growth, dsh) {
  return isDeepStrictEqual(growth, DEFAULT_PET_LEDGER.growth) && isDeepStrictEqual(dsh, DEFAULT_PET_LEDGER.dsh);
}

/** @param {Record<string, any>} live2dPet */
function stripPetLedgerFields(live2dPet) {
  const { growth: _g, dsh: _d, ...rest } = live2dPet;
  return rest;
}

/** @param {Record<string, any>} stored */
function hasLegacyPetLedger(stored) {
  const pet = isPlainObject(stored?.live2dPet) ? stored.live2dPet : null;
  return Boolean(pet && (Object.prototype.hasOwnProperty.call(pet, 'growth') || Object.prototype.hasOwnProperty.call(pet, 'dsh')));
}

/** @param {Record<string, any>} stored */
function stripLegacyPetLedgerFromRaw(stored) {
  if (!hasLegacyPetLedger(stored)) return stored;
  return { ...stored, live2dPet: stripPetLedgerFields(stored.live2dPet) };
}

/** @param {Record<string, any>} pet */
function publicLive2dPetProjection(pet) {
  const g = pet.growth;
  const growth = {
    ...(g.accountingVersion === ACCOUNTING_VERSION ? { accountingVersion: g.accountingVersion } : {}),
    points: g.points,
    tokensFed: g.tokensFed,
    tokensSeen: g.tokensSeen,
    baseline: g.baseline,
    today: g.today,
    ...(g.food ? { food: { version: g.food.version, source: g.food.source, available: g.food.available } } : {}),
  };
  const { files: _files, openTurns: _openTurns, ...dsh } = pet.dsh;
  return {
    enabled: pet.enabled,
    x: pet.x,
    y: pet.y,
    growth,
    stats: pet.stats,
    settings: pet.settings,
    dsh,
    fileEaten: { total: pet.fileEaten.total },
    assistantSessionId: pet.assistantSessionId,
  };
}

/** @param {unknown} error */
function errorDetail(error) {
  const err = /** @type {{ code?: unknown, message?: unknown } | null | undefined} */ (error);
  return String(err?.code || err?.message || error);
}

/** @param {string} file @param {boolean} [readOnly] */
function readPetLedgerFile(file, readOnly = false) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    const code = /** @type {{ code?: unknown }} */ (error)?.code;
    return code === 'ENOENT' ? { exists: false, ledger: null } : { exists: true, ledger: null, unreadable: error };
  }
  try {
    const parsed = parseJsonText(text);
    if (isValidCommittedPetLedger(parsed)) {
      return { exists: true, ledger: makePetLedgerRecord(parsed.revision, parsed.growth, parsed.dsh) };
    }
  } catch { /* corrupt JSON falls through to quarantine */ }
  if (readOnly) return { exists: true, ledger: null, skipCache: true };
  try { renameWithRetrySync(file, `${file}.corrupt-${Date.now()}`); } catch (error) { return { exists: true, ledger: null, unreadable: error }; }
  return { exists: false, ledger: null };
}

/** @param {Array<{ resolve: (v: any) => void, reject: (e: any) => void }>} waiters @param {boolean} ok @param {any} value */
function settleWaiters(waiters, ok, value) {
  for (const waiter of waiters) {
    if (ok) waiter.resolve(value);
    else waiter.reject(value);
  }
}

/** @param {string} configFile @param {Record<string, any>} stored @param {(file: string, data: any) => void} writeConfigJson */
function tryCleanLegacyConfig(configFile, stored, writeConfigJson) {
  if (!hasLegacyPetLedger(stored)) return stored;
  const cleaned = stripLegacyPetLedgerFromRaw(stored);
  try {
    writeConfigJson(configFile, cleaned);
    return cleaned;
  } catch {
    return stored;
  }
}

/**
 * @param {{
 *   onChange: () => void,
 *   getConfigFile: () => string,
 *   readConfigFile: (file: string, readOnly?: boolean) => { stored: Record<string, any>, unreadable?: unknown },
 *   writeConfigJson: (file: string, data: any) => void,
 * }} deps
 */
function createPetLedgerStore({ onChange, getConfigFile, readConfigFile, writeConfigJson }) {
  let ledgerCache = /** @type {any} */ (null);
  let ledgerPending = /** @type {any} */ (null);
  let ledgerInFlight = /** @type {any} */ (null);
  let latestSyncCommitted = /** @type {{ file: string, diskKey: string | null, ledger: any } | null} */ (null);
  let ledgerWriteChain = Promise.resolve();

  /** @param {string} file */
  function syncCommittedFor(file) {
    if (!latestSyncCommitted || latestSyncCommitted.file !== file) return null;
    if (!ledgerInFlight && !ledgerPending && statFileKey(file) !== latestSyncCommitted.diskKey) {
      latestSyncCommitted = null;
      return null;
    }
    return latestSyncCommitted.ledger;
  }

  /** @param {string} file @param {...number} extras */
  function nextRevisionFor(file, ...extras) {
    const syncRev = syncCommittedFor(file)?.revision || 0;
    const inFlightRev = ledgerInFlight?.file === file ? (ledgerInFlight.ledger.revision || 0) : 0;
    const pendingRev = ledgerPending?.file === file ? (ledgerPending.ledger.revision || 0) : 0;
    const cacheRev = ledgerCache?.file === file ? (ledgerCache.ledger.revision || 0) : 0;
    return Math.max(0, syncRev, inFlightRev, pendingRev, cacheRev, ...extras) + 1;
  }

  /** @param {string} file */
  function activePendingLedger(file) {
    const diskKey = statFileKey(file);
    const syncLedger = syncCommittedFor(file);
    if (ledgerPending && ledgerPending.file === file) {
      if (ledgerPending.baseKey === diskKey) return ledgerPending.ledger;
      clearTimeout(ledgerPending.timer);
      ledgerPending = null;
    }
    if (ledgerInFlight && ledgerInFlight.file === file && ledgerInFlight.baseKey === diskKey) {
      if (!syncLedger || ledgerInFlight.ledger.revision >= syncLedger.revision) {
        return ledgerInFlight.ledger;
      }
    }
    return null;
  }

  /** @param {string} file @param {any} record */
  function writeSync(file, record) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    atomicWriteFileSync(file, JSON.stringify(record), { encoding: 'utf8' });
    const key = statFileKey(file);
    ledgerCache = key !== null ? { file, key, ledger: record } : null;
    if (!latestSyncCommitted || latestSyncCommitted.file !== file || record.revision >= latestSyncCommitted.ledger.revision) {
      latestSyncCommitted = { file, diskKey: key, ledger: record };
    }
    if (ledgerPending && ledgerPending.file === file) ledgerPending.baseKey = key;
    onChange();
    return record;
  }

  /** @param {string} file @param {Record<string, any>} stored @param {{ readOnly: boolean, configUnreadable?: unknown }} opts */
  function migrateLegacyFromStored(file, stored, { readOnly, configUnreadable }) {
    const migrated = makePetLedgerRecord(1, stored.live2dPet.growth, stored.live2dPet.dsh);
    if (readOnly) return { ledger: migrated, exists: false, unreadable: undefined, cleanedStored: stored };
    const committed = writeSync(file, migrated);
    const cleanedStored = !configUnreadable ? tryCleanLegacyConfig(getConfigFile(), stored, writeConfigJson) : stored;
    return { ledger: committed, exists: true, unreadable: undefined, cleanedStored };
  }

  /** @param {Record<string, any>} stored @param {boolean} readOnly @param {unknown} configUnreadable */
  function cleanStoredIfAllowed(stored, readOnly, configUnreadable) {
    return !readOnly && !configUnreadable ? tryCleanLegacyConfig(getConfigFile(), stored, writeConfigJson) : stored;
  }

  /** @param {string} file @param {string | null} key @param {{ ledger?: any, skipCache?: boolean }} disk @param {boolean} readOnly */
  function cacheDiskLedger(file, key, disk, readOnly) {
    if (!readOnly && !disk.skipCache && key !== null && key === statFileKey(file)) {
      ledgerCache = { file, key, ledger: disk.ledger };
    }
  }

  /** @param {Record<string, any>} stored @param {{ fresh?: boolean, readOnly?: boolean, configUnreadable?: unknown }} [opts] */
  function readState(stored, { fresh = false, readOnly = false, configUnreadable = undefined } = {}) {
    const file = petLedgerPath();
    const pending = activePendingLedger(file);
    if (pending) return { ledger: pending, exists: true, unreadable: undefined, cleanedStored: stored };
    const key = statFileKey(file);
    if (!fresh && !readOnly && key !== null && ledgerCache?.file === file && ledgerCache.key === key) {
      return { ledger: ledgerCache.ledger, exists: true, unreadable: undefined, cleanedStored: cleanStoredIfAllowed(stored, false, configUnreadable) };
    }
    if (!readOnly && ledgerCache?.file === file) ledgerCache = null;
    const disk = readPetLedgerFile(file, readOnly);
    if (disk.unreadable) return { ledger: DEFAULT_PET_LEDGER, exists: true, unreadable: disk.unreadable, cleanedStored: stored };
    if (disk.ledger) {
      cacheDiskLedger(file, key, disk, readOnly);
      return { ledger: disk.ledger, exists: true, unreadable: undefined, cleanedStored: cleanStoredIfAllowed(stored, readOnly, configUnreadable) };
    }
    if (hasLegacyPetLedger(stored)) return migrateLegacyFromStored(file, stored, { readOnly, configUnreadable });
    return { ledger: DEFAULT_PET_LEDGER, exists: false, unreadable: undefined, cleanedStored: stored };
  }

  /** @param {string} file @param {number} batchRevision */
  function supersededSyncLedger(file, batchRevision) {
    const syncLedger = latestSyncCommitted?.file === file ? latestSyncCommitted.ledger : null;
    return syncLedger && syncLedger.revision > batchRevision ? syncLedger : null;
  }

  /** @param {string} file @param {any} initialTarget */
  async function reconcileSupersededWrite(file, initialTarget) {
    let target = initialTarget;
    for (;;) {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await atomicWriteFile(file, JSON.stringify(target), { encoding: 'utf8' });
      const newer = supersededSyncLedger(file, target.revision);
      if (newer) { target = newer; continue; }
      const key = statFileKey(file);
      ledgerCache = key !== null ? { file, key, ledger: target } : null;
      if (latestSyncCommitted?.file === file && latestSyncCommitted.ledger.revision === target.revision) {
        latestSyncCommitted = { file, diskKey: key, ledger: target };
      }
      if (ledgerPending && ledgerPending.file === file) ledgerPending.baseKey = key;
      onChange();
      return target;
    }
  }

  /** @param {{ file: string, baseKey: string | null, ledger: any, waiters: Array<{ resolve: (v: any) => void, reject: (e: any) => void }> }} batch */
  async function executeBatchWrite(batch) {
    try {
      const newerBefore = supersededSyncLedger(batch.file, batch.ledger.revision);
      if (newerBefore) {
        if (ledgerInFlight?.ledger === batch.ledger) ledgerInFlight = null;
        settleWaiters(batch.waiters, true, newerBefore);
        return;
      }
      await fs.promises.mkdir(path.dirname(batch.file), { recursive: true });
      await atomicWriteFile(batch.file, JSON.stringify(batch.ledger), { encoding: 'utf8' });
      const newerAfter = supersededSyncLedger(batch.file, batch.ledger.revision);
      if (newerAfter) {
        const reconciled = await reconcileSupersededWrite(batch.file, newerAfter);
        if (ledgerInFlight?.ledger === batch.ledger) ledgerInFlight = null;
        settleWaiters(batch.waiters, true, reconciled);
        return;
      }
      const key = statFileKey(batch.file);
      ledgerCache = key !== null ? { file: batch.file, key, ledger: batch.ledger } : null;
      if (latestSyncCommitted?.file === batch.file && batch.ledger.revision >= latestSyncCommitted.ledger.revision) {
        latestSyncCommitted = { file: batch.file, diskKey: key, ledger: batch.ledger };
      }
      onChange();
      if (ledgerPending && ledgerPending.file === batch.file) ledgerPending.baseKey = key;
      if (ledgerInFlight?.ledger === batch.ledger) ledgerInFlight = null;
      settleWaiters(batch.waiters, true, batch.ledger);
    } catch (error) {
      if (ledgerInFlight?.ledger === batch.ledger) ledgerInFlight = null;
      settleWaiters(batch.waiters, false, error);
    }
  }

  function drainPending() {
    const batch = ledgerPending;
    if (!batch) return ledgerWriteChain;
    clearTimeout(batch.timer);
    batch.timer = null;
    ledgerPending = null;
    ledgerInFlight = { file: batch.file, baseKey: batch.baseKey, ledger: batch.ledger };
    const writeJob = () => executeBatchWrite(batch);
    ledgerWriteChain = ledgerWriteChain.then(writeJob, writeJob);
    return ledgerWriteChain;
  }

  /** @param {{ fresh?: boolean, readOnly?: boolean }} [opts] */
  function load({ fresh = false, readOnly = false } = {}) {
    const cfg = readConfigFile(getConfigFile(), readOnly);
    return readState(cfg.stored, { fresh, readOnly, configUnreadable: cfg.unreadable }).ledger;
  }

  /** @param {string} file */
  function resolveSaveBase(file) {
    const pending = activePendingLedger(file);
    if (pending) return { base: pending, exists: true, error: null };
    const cfg = readConfigFile(getConfigFile(), false);
    const state = readState(cfg.stored, { fresh: true, readOnly: false, configUnreadable: cfg.unreadable });
    if (state.unreadable) {
      return {
        base: null,
        exists: true,
        error: Object.assign(new Error('桌宠数据暂时无法读取，未保存更改，请稍后重试。'), {
          detail: errorDetail(state.unreadable),
          cause: state.unreadable,
        }),
      };
    }
    return { base: state.ledger, exists: state.exists, error: null };
  }

  /** @param {unknown} patch @param {{ immediate?: boolean, debounceMs?: number }} [options] */
  function save(patch, options = {}) {
    if (!isPlainObject(patch)) return Promise.reject(new TypeError('Pet ledger patch must be an object'));
    const file = petLedgerPath();
    const diskKey = statFileKey(file);
    const { base, exists, error } = resolveSaveBase(file);
    if (error) return Promise.reject(error);
    const nextGrowth = Object.prototype.hasOwnProperty.call(patch, 'growth') ? normalizeGrowthState(patch.growth) : base.growth;
    const nextDsh = Object.prototype.hasOwnProperty.call(patch, 'dsh') ? petSettings.normalizeDshState(patch.dsh) : base.dsh;
    if (!ledgerPending && exists && isDeepStrictEqual(base.growth, nextGrowth) && isDeepStrictEqual(base.dsh, nextDsh)) {
      return Promise.resolve(base);
    }
    const record = makePetLedgerRecord(nextRevisionFor(file, base.revision || 0), nextGrowth, nextDsh);
    const debounceMs = options.immediate === true
      ? 0
      : (typeof options.debounceMs === 'number' && Number.isFinite(options.debounceMs) ? Math.max(0, options.debounceMs) : DEFAULT_PET_LEDGER_DEBOUNCE_MS);
    return new Promise((resolve, reject) => {
      if (ledgerPending && ledgerPending.file === file) {
        ledgerPending.ledger = record;
        ledgerPending.waiters.push({ resolve, reject });
      } else {
        ledgerPending = { file, baseKey: diskKey, ledger: record, waiters: [{ resolve, reject }], timer: null };
      }
      onChange();
      if (debounceMs === 0) {
        void drainPending();
      } else if (!ledgerPending.timer) {
        ledgerPending.timer = setTimeout(() => { void drainPending(); }, debounceMs);
        ledgerPending.timer.unref?.();
      }
    });
  }

  /** @param {unknown} growth @param {unknown} dsh @param {number} [baseRevision] */
  function commitSync(growth, dsh, baseRevision = 0) {
    const file = petLedgerPath();
    const pending = ledgerPending && ledgerPending.file === file ? ledgerPending : null;
    if (pending) {
      clearTimeout(pending.timer);
      pending.timer = null;
      ledgerPending = null;
    }
    const rev = nextRevisionFor(file, baseRevision, pending?.ledger?.revision || 0);
    const record = makePetLedgerRecord(rev, growth, dsh);
    try {
      const written = writeSync(file, record);
      if (pending) settleWaiters(pending.waiters, true, written);
      return written;
    } catch (error) {
      if (pending) settleWaiters(pending.waiters, false, error);
      throw error;
    }
  }

  async function flush() {
    if (ledgerPending) void drainPending();
    await ledgerWriteChain;
  }

  function flushSync() {
    const batch = ledgerPending;
    if (!batch) return null;
    clearTimeout(batch.timer);
    batch.timer = null;
    ledgerPending = null;
    const rev = nextRevisionFor(batch.file, (batch.ledger.revision || 1) - 1);
    const record = rev > batch.ledger.revision
      ? makePetLedgerRecord(rev, batch.ledger.growth, batch.ledger.dsh)
      : batch.ledger;
    try {
      const written = writeSync(batch.file, record);
      settleWaiters(batch.waiters, true, written);
      return written;
    } catch (error) {
      settleWaiters(batch.waiters, false, error);
      throw error;
    }
  }

  return {
    readState,
    load,
    save,
    commitSync,
    flush,
    flushSync,
    activePending: (file = petLedgerPath()) => activePendingLedger(file),
    hasPendingFor: (file = petLedgerPath()) => Boolean(ledgerPending && ledgerPending.file === file),
  };
}

module.exports = {
  PET_LEDGER_VERSION,
  petLedgerPath,
  isDefaultPetLedger,
  hasLegacyPetLedger,
  stripPetLedgerFields,
  publicLive2dPetProjection,
  createPetLedgerStore,
};
