'use strict';

/**
 * Strictly read-only legacy state inventory for Stage 0.5a.
 *
 * Scans `<dshHome>` (and optional `<userDataDir>`) for:
 * - `cloud-switches/state.json` (fail-closed if corrupt/malformed)
 * - `cloud-session.json`, `cloud-devices.json`, `cloud-linked-servers.json`,
 *   `device-trust.json`, `device-trust.json.seal`, `cloud-synced-secrets.seal`,
 *   `cloud-e2ee-vault.seal`
 * - `data/bots/bots.db` (strictly `{ readOnly: true }`: bots, `bot_placement_fences`,
 *   `bot_chats`, `bot_fenced_cron_claims`)
 *
 * NEVER writes to `bots.db` or any legacy file, and NEVER embeds secret values in output.
 */

const fs = require('node:fs');
const path = require('node:path');
const sqlite = require('node:sqlite');
const { classifySqliteError, hashFileSync } = require('./sqlite-wal-backup');

const SWITCH_STATE_REL = path.posix.join('cloud-switches', 'state.json');
const BOTS_DB_REL = path.posix.join('data', 'bots', 'bots.db');

/** @type {ReadonlyArray<{ name: string, relPath: string, format: 'json' | 'seal' }>} */
const LEGACY_STATE_FILES = Object.freeze([
  Object.freeze({ name: 'cloud-session', relPath: 'cloud-session.json', format: 'json' }),
  Object.freeze({ name: 'cloud-devices', relPath: 'cloud-devices.json', format: 'json' }),
  Object.freeze({ name: 'cloud-linked-servers', relPath: 'cloud-linked-servers.json', format: 'json' }),
  Object.freeze({ name: 'device-trust', relPath: 'device-trust.json', format: 'json' }),
  Object.freeze({ name: 'device-trust-seal', relPath: 'device-trust.json.seal', format: 'seal' }),
  Object.freeze({ name: 'cloud-synced-secrets-seal', relPath: 'cloud-synced-secrets.seal', format: 'seal' }),
  Object.freeze({ name: 'cloud-e2ee-vault-seal', relPath: 'cloud-e2ee-vault.seal', format: 'seal' }),
]);

/**
 * @typedef {object} LegacyFileRecord
 * @property {string} name
 * @property {string} relPath
 * @property {string} sourcePath
 * @property {'dshHome' | 'userData'} scope
 * @property {'present' | 'corrupt'} status
 * @property {number} bytes
 * @property {string} sha256
 * @property {Record<string, unknown> | null} safeMeta
 *
 * @typedef {object} LegacyBotInventoryEntry
 * @property {string} botId
 * @property {string} name
 * @property {string} folder
 * @property {string | null} homeSessionId
 * @property {string} activeHostKind
 * @property {string} activeHostId
 * @property {string | null} targetInstanceId
 * @property {number} leaseEpoch
 * @property {string | null} frozenOperationId
 * @property {boolean} retired
 * @property {string | null} currentRootDigest
 * @property {number} snapshotRevision
 * @property {number} updatedAt
 * @property {{ maxSlotAt: number, maxLeaseEpoch: number, claimCount: number } | null} cronWatermark
 *
 * @typedef {object} LegacySwitchStateSnapshot
 * @property {boolean} exists
 * @property {string | null} sourcePath
 * @property {number | null} specVersion
 * @property {Record<string, Record<string, unknown>>} operations
 * @property {Record<string, Record<string, unknown>>} freezes
 * @property {Record<string, Record<string, unknown>>} workspaceBindings
 *
 * @typedef {object} LegacyInventoryResult
 * @property {true} ok
 * @property {string} dshHome
 * @property {string | null} userDataDir
 * @property {boolean} hasLegacyState
 * @property {string} botsDbPath
 * @property {boolean} botsDbExists
 * @property {LegacyFileRecord[]} legacyFiles
 * @property {LegacySwitchStateSnapshot} switchState
 * @property {LegacyBotInventoryEntry[]} bots
 */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value @returns {string} */
function trimStr(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Extract strictly non-secret metadata from a legacy JSON file (e.g. serverOrigin, spaceCount).
 * Never extracts tokens, passwords, keys, or encrypted payloads.
 * @param {string} name
 * @param {Record<string, unknown>} parsed
 * @returns {Record<string, unknown>}
 */
function extractSafeMeta(name, parsed) {
  if (name === 'cloud-session') {
    return {
      encrypted: typeof parsed.ciphertext === 'string' || typeof parsed.encrypted === 'string' || typeof parsed.version === 'number',
      serverOrigin: trimStr(parsed.serverOrigin) || null,
      userId: trimStr(parsed.userId) || null,
      activeSpaceId: trimStr(parsed.activeSpaceId) || null,
    };
  }
  if (name === 'cloud-devices') {
    const entries = Array.isArray(parsed.devices) ? parsed.devices.length : (isPlainObject(parsed.devices) ? Object.keys(parsed.devices).length : null);
    return {
      encrypted: typeof parsed.ciphertext === 'string' || typeof parsed.encrypted === 'string',
      deviceCount: entries,
    };
  }
  if (name === 'cloud-linked-servers') {
    const servers = Array.isArray(parsed.servers) ? parsed.servers : [];
    return {
      serverCount: servers.length,
      origins: servers
        .map((s) => (isPlainObject(s) ? trimStr(s.serverOrigin || s.origin) : ''))
        .filter(Boolean),
    };
  }
  if (name === 'device-trust') {
    return {
      mode: trimStr(parsed.mode) || null,
      schemaVersion: typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : null,
    };
  }
  return {};
}

/**
 * Scan one directory for known legacy cloud state files (strictly read-only).
 * @param {string} rootDir
 * @param {'dshHome' | 'userData'} scope
 * @param {Set<string>} seenRealPaths
 * @returns {LegacyFileRecord[]}
 */
function scanLegacyFilesInDir(rootDir, scope, seenRealPaths) {
  /** @type {LegacyFileRecord[]} */
  const found = [];
  for (const spec of LEGACY_STATE_FILES) {
    const candidate = path.join(rootDir, spec.relPath);
    if (!fs.existsSync(candidate)) continue;
    let realPath = path.resolve(candidate);
    try {
      realPath = fs.realpathSync(candidate);
    } catch {
      // Fall back to resolved path when realpath is unavailable.
    }
    if (seenRealPaths.has(realPath)) continue;
    seenRealPaths.add(realPath);

    const { sha256, bytes } = hashFileSync(candidate);
    if (spec.format === 'json') {
      try {
        const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
        if (!isPlainObject(parsed)) {
          found.push({
            name: spec.name,
            relPath: scope === 'dshHome' ? spec.relPath : path.posix.join('userData', spec.relPath),
            sourcePath: candidate,
            scope,
            status: 'corrupt',
            bytes,
            sha256,
            safeMeta: { error: 'top_level_not_object' },
          });
          continue;
        }
        found.push({
          name: spec.name,
          relPath: scope === 'dshHome' ? spec.relPath : path.posix.join('userData', spec.relPath),
          sourcePath: candidate,
          scope,
          status: 'present',
          bytes,
          sha256,
          safeMeta: extractSafeMeta(spec.name, parsed),
        });
      } catch {
        found.push({
          name: spec.name,
          relPath: scope === 'dshHome' ? spec.relPath : path.posix.join('userData', spec.relPath),
          sourcePath: candidate,
          scope,
          status: 'corrupt',
          bytes,
          sha256,
          safeMeta: { error: 'invalid_json' },
        });
      }
    } else {
      const isEmpty = bytes === 0;
      found.push({
        name: spec.name,
        relPath: scope === 'dshHome' ? spec.relPath : path.posix.join('userData', spec.relPath),
        sourcePath: candidate,
        scope,
        status: isEmpty ? 'corrupt' : 'present',
        bytes,
        sha256,
        safeMeta: isEmpty ? { error: 'empty_seal' } : { encryptedSeal: true },
      });
    }
  }
  return found;
}

/**
 * Read and strictly validate `<dshHome>/cloud-switches/state.json`.
 * Fails closed on corrupt JSON or invalid structure.
 * @param {string} dshHome
 * @returns {{ ok: true, switchState: LegacySwitchStateSnapshot } | { ok: false, errorCode: 'CORRUPT_SWITCH_STATE', error: string }}
 */
function readLegacySwitchState(dshHome) {
  const statePath = path.join(dshHome, 'cloud-switches', 'state.json');
  if (!fs.existsSync(statePath)) {
    return {
      ok: true,
      switchState: {
        exists: false,
        sourcePath: null,
        specVersion: null,
        operations: {},
        freezes: {},
        workspaceBindings: {},
      },
    };
  }
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch (err) {
    return {
      ok: false,
      errorCode: 'CORRUPT_SWITCH_STATE',
      error: `Failed to parse ${statePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      errorCode: 'CORRUPT_SWITCH_STATE',
      error: `${statePath} must contain a top-level JSON object`,
    };
  }
  if (parsed.operations !== undefined && !isPlainObject(parsed.operations)) {
    return { ok: false, errorCode: 'CORRUPT_SWITCH_STATE', error: `${statePath} field "operations" must be an object` };
  }
  if (parsed.freezes !== undefined && !isPlainObject(parsed.freezes)) {
    return { ok: false, errorCode: 'CORRUPT_SWITCH_STATE', error: `${statePath} field "freezes" must be an object` };
  }
  if (parsed.workspaceBindings !== undefined && !isPlainObject(parsed.workspaceBindings)) {
    return { ok: false, errorCode: 'CORRUPT_SWITCH_STATE', error: `${statePath} field "workspaceBindings" must be an object` };
  }
  return {
    ok: true,
    switchState: {
      exists: true,
      sourcePath: statePath,
      specVersion: typeof parsed.specVersion === 'number' ? parsed.specVersion : null,
      operations: /** @type {Record<string, Record<string, unknown>>} */ (parsed.operations || {}),
      freezes: /** @type {Record<string, Record<string, unknown>>} */ (parsed.freezes || {}),
      workspaceBindings: /** @type {Record<string, Record<string, unknown>>} */ (parsed.workspaceBindings || {}),
    },
  };
}

/** @param {sqlite.DatabaseSync} db @param {string} tableName */
function hasTable(db, tableName) {
  const row = /** @type {{ ok?: unknown } | undefined} */ (
    db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName)
  );
  return Boolean(row?.ok);
}

/** @param {unknown} rawRecord @returns {Record<string, unknown> | null} */
function parseRecordJson(rawRecord) {
  if (typeof rawRecord !== 'string' || !rawRecord) return null;
  try {
    const parsed = JSON.parse(rawRecord);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** @param {sqlite.DatabaseSync} db @returns {Map<string, Record<string, unknown>>} */
function loadFencesMap(db) {
  /** @type {Map<string, Record<string, unknown>>} */
  const map = new Map();
  if (!hasTable(db, 'bot_placement_fences')) return map;
  const rows = /** @type {Array<Record<string, unknown>>} */ (db.prepare('SELECT * FROM bot_placement_fences').all());
  for (const row of rows) {
    if (typeof row.bot_id === 'string' && row.bot_id) map.set(row.bot_id, row);
  }
  return map;
}

/** @param {sqlite.DatabaseSync} db @returns {Map<string, string>} */
function loadHomeSessionsMap(db) {
  /** @type {Map<string, string>} */
  const map = new Map();
  if (!hasTable(db, 'bot_chats')) return map;
  const rows = /** @type {Array<{ bot_id: string, session_id: string }>} */ (
    db.prepare(
      "SELECT bot_id, session_id FROM bot_chats WHERE kind = 'home' ORDER BY (closed_at IS NULL) DESC, updated_at DESC",
    ).all()
  );
  for (const row of rows) {
    if (row.bot_id && row.session_id && !map.has(row.bot_id)) {
      map.set(String(row.bot_id), String(row.session_id));
    }
  }
  return map;
}

/** @param {sqlite.DatabaseSync} db @returns {Map<string, { maxSlotAt: number, maxLeaseEpoch: number, claimCount: number }>} */
function loadCronWatermarksMap(db) {
  /** @type {Map<string, { maxSlotAt: number, maxLeaseEpoch: number, claimCount: number }>} */
  const map = new Map();
  if (!hasTable(db, 'bot_fenced_cron_claims')) return map;
  const rows = /** @type {Array<{ bot_id: string, max_slot_at: number, max_lease_epoch: number, claim_count: number }>} */ (
    db.prepare(
      'SELECT bot_id, max(slot_at) AS max_slot_at, max(lease_epoch) AS max_lease_epoch, count(*) AS claim_count FROM bot_fenced_cron_claims GROUP BY bot_id',
    ).all()
  );
  for (const row of rows) {
    if (row.bot_id) {
      map.set(String(row.bot_id), {
        maxSlotAt: Number(row.max_slot_at ?? 0),
        maxLeaseEpoch: Number(row.max_lease_epoch ?? 0),
        claimCount: Number(row.claim_count ?? 0),
      });
    }
  }
  return map;
}

/** @param {unknown} raw @returns {number} */
function normalizeEpoch(raw) {
  const num = Number(raw ?? 1);
  return Number.isInteger(num) && num >= 1 ? num : 1;
}

/**
 * Extract normalized placement fields from a `bot_placement_fences` row (or fallback `record.placement`).
 * @param {Record<string, unknown> | null} fence
 * @param {Record<string, unknown> | null} recPlacement
 * @param {number} fallbackUpdatedAt
 */
function extractBotPlacementFields(fence, recPlacement, fallbackUpdatedAt) {
  if (fence) {
    return {
      activeHostKind: trimStr(fence.active_host_kind) || 'local',
      activeHostId: trimStr(fence.active_host_id) || 'local',
      targetInstanceId: trimStr(fence.target_instance_id) || null,
      leaseEpoch: normalizeEpoch(fence.lease_epoch),
      frozenOperationId: trimStr(fence.frozen_operation_id) || null,
      retired: Number(fence.retired ?? 0) === 1,
      currentRootDigest: trimStr(fence.current_root_digest) || null,
      snapshotRevision: Number(fence.snapshot_revision ?? 1),
      updatedAt: Number(fence.updated_at ?? fallbackUpdatedAt),
    };
  }
  const p = recPlacement || {};
  return {
    activeHostKind: trimStr(p.activeHostKind) || 'local',
    activeHostId: trimStr(p.activeHostId) || 'local',
    targetInstanceId: trimStr(p.targetInstanceId) || null,
    leaseEpoch: normalizeEpoch(p.leaseEpoch),
    frozenOperationId: trimStr(p.frozenOperationId) || null,
    retired: p.retired === true || p.hostState === 'retired',
    currentRootDigest: trimStr(p.currentRootDigest) || null,
    snapshotRevision: Number(p.snapshotRevision ?? 1),
    updatedAt: fallbackUpdatedAt,
  };
}

/**
 * Normalize one `bots` row + optional fence / home chat / cron watermark into an inventory entry.
 * @param {{ id: string, folder: string, name: string, record: string, updated_at: number }} row
 * @param {{ fencesByBot: Map<string, Record<string, unknown>>, homeSessionByBot: Map<string, string>, cronByBot: Map<string, { maxSlotAt: number, maxLeaseEpoch: number, claimCount: number }> }} maps
 * @returns {LegacyBotInventoryEntry}
 */
function buildBotInventoryEntry(row, maps) {
  const botId = String(row.id);
  const parsedRecord = parseRecordJson(row.record);
  const recPlacement = parsedRecord && isPlainObject(parsedRecord.placement) ? parsedRecord.placement : null;
  const fence = maps.fencesByBot.get(botId) || null;
  const placement = extractBotPlacementFields(fence, recPlacement, Number(row.updated_at ?? 0));
  const homeSessionId = maps.homeSessionByBot.get(botId)
    || trimStr(parsedRecord?.chatSessionId)
    || trimStr(parsedRecord?.homeSessionId)
    || null;
  return {
    botId,
    name: String(row.name || ''),
    folder: String(row.folder || ''),
    homeSessionId,
    ...placement,
    cronWatermark: maps.cronByBot.get(botId) || null,
  };
}

/**
 * Normalize an orphan `bot_placement_fences` row whose `bots` row is absent.
 * @param {string} botId
 * @param {Record<string, unknown>} fence
 * @param {{ homeSessionByBot: Map<string, string>, cronByBot: Map<string, { maxSlotAt: number, maxLeaseEpoch: number, claimCount: number }> }} maps
 * @returns {LegacyBotInventoryEntry}
 */
function buildOrphanFenceEntry(botId, fence, maps) {
  return {
    botId,
    name: '',
    folder: '',
    homeSessionId: maps.homeSessionByBot.get(botId) || null,
    activeHostKind: trimStr(fence.active_host_kind) || 'local',
    activeHostId: trimStr(fence.active_host_id) || 'local',
    targetInstanceId: trimStr(fence.target_instance_id) || null,
    leaseEpoch: normalizeEpoch(fence.lease_epoch),
    frozenOperationId: trimStr(fence.frozen_operation_id) || null,
    retired: Number(fence.retired ?? 0) === 1,
    currentRootDigest: trimStr(fence.current_root_digest) || null,
    snapshotRevision: Number(fence.snapshot_revision ?? 1),
    updatedAt: Number(fence.updated_at ?? 0),
    cronWatermark: maps.cronByBot.get(botId) || null,
  };
}

/**
 * Read bot placements, fences (including `retired` bots), home chats, and cron watermarks
 * from `<dshHome>/data/bots/bots.db` strictly in `{ readOnly: true }` mode.
 * @param {string} botsDbPath
 * @param {number} busyTimeoutMs
 * @returns {{ ok: true, bots: LegacyBotInventoryEntry[] } | { ok: false, errorCode: string, error: string }}
 */
function readBotsInventoryReadOnly(botsDbPath, busyTimeoutMs) {
  if (!fs.existsSync(botsDbPath)) {
    return { ok: true, bots: [] };
  }
  /** @type {sqlite.DatabaseSync | null} */
  let db = null;
  try {
    db = new sqlite.DatabaseSync(botsDbPath, { readOnly: true, timeout: busyTimeoutMs });
    if (!hasTable(db, 'bots')) {
      return { ok: true, bots: [] };
    }
    const botRows = /** @type {Array<{ id: string, folder: string, name: string, record: string, updated_at: number }>} */ (
      db.prepare('SELECT id, folder, name, record, updated_at FROM bots ORDER BY id ASC').all()
    );
    const maps = {
      fencesByBot: loadFencesMap(db),
      homeSessionByBot: loadHomeSessionsMap(db),
      cronByBot: loadCronWatermarksMap(db),
    };
    const bots = botRows.map((row) => buildBotInventoryEntry(row, maps));
    const knownIds = new Set(bots.map((b) => b.botId));
    for (const [botId, fence] of maps.fencesByBot.entries()) {
      if (!knownIds.has(botId)) {
        bots.push(buildOrphanFenceEntry(botId, fence, maps));
      }
    }
    return { ok: true, bots };
  } catch (err) {
    const code = classifySqliteError(err);
    return {
      ok: false,
      errorCode: code,
      error: `Failed to scan ${botsDbPath} read-only: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (db) {
      try { db.close(); } catch { /* ignore close error on read-only handle */ }
    }
  }
}

/**
 * Scan `<dshHome>` (and optional `<userDataDir>`) read-only for all legacy cloud state.
 * Fails closed on corrupt `cloud-switches/state.json` or locked/corrupt `bots.db`.
 * @param {{ dshHome: string, userDataDir?: string | null, busyTimeoutMs?: number }} options
 * @returns {LegacyInventoryResult | { ok: false, errorCode: string, error: string }}
 */
function scanLegacyInventory(options) {
  const dshHome = path.resolve(String(options.dshHome || ''));
  const userDataDir = options.userDataDir ? path.resolve(String(options.userDataDir)) : null;
  const busyTimeoutMs = typeof options.busyTimeoutMs === 'number' && options.busyTimeoutMs >= 0
    ? options.busyTimeoutMs
    : 2000;

  const switchRes = readLegacySwitchState(dshHome);
  if (!switchRes.ok) {
    return switchRes;
  }

  const botsDbPath = path.join(dshHome, 'data', 'bots', 'bots.db');
  const botsDbExists = fs.existsSync(botsDbPath);
  const botsRes = readBotsInventoryReadOnly(botsDbPath, busyTimeoutMs);
  if (!botsRes.ok) {
    return botsRes;
  }

  /** @type {Set<string>} */
  const seenRealPaths = new Set();
  const legacyFiles = scanLegacyFilesInDir(dshHome, 'dshHome', seenRealPaths);
  if (userDataDir) {
    legacyFiles.push(...scanLegacyFilesInDir(userDataDir, 'userData', seenRealPaths));
  }
  if (switchRes.switchState.exists && switchRes.switchState.sourcePath) {
    const { sha256, bytes } = hashFileSync(switchRes.switchState.sourcePath);
    legacyFiles.push({
      name: 'cloud-switches-state',
      relPath: SWITCH_STATE_REL,
      sourcePath: switchRes.switchState.sourcePath,
      scope: 'dshHome',
      status: 'present',
      bytes,
      sha256,
      safeMeta: {
        specVersion: switchRes.switchState.specVersion,
        operationCount: Object.keys(switchRes.switchState.operations).length,
        freezeCount: Object.keys(switchRes.switchState.freezes).length,
      },
    });
  }

  const hasLegacyState = botsDbExists || switchRes.switchState.exists || legacyFiles.length > 0;
  return {
    ok: true,
    dshHome,
    userDataDir,
    hasLegacyState,
    botsDbPath,
    botsDbExists,
    legacyFiles,
    switchState: switchRes.switchState,
    bots: botsRes.bots,
  };
}

module.exports = {
  SWITCH_STATE_REL,
  BOTS_DB_REL,
  scanLegacyInventory,
  LEGACY_STATE_FILES,
};
