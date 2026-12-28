'use strict';

/**
 * Stage 0.5a Pre-Delete Upgrade Migrator orchestrator.
 *
 * Runs strictly read-only against legacy cloud files and `bots.db`:
 * 1. Idempotency short-circuit via verified `completed-v1.marker.json` + `manifest-v1.json`.
 * 2. Read-only inventory of `<dshHome>` (and optional `userDataDir`) legacy files,
 *    `cloud-switches/state.json`, and `data/bots/bots.db` (fail-closed on corruption/locked WAL).
 * 3. Safe read-only SQLite Online Backup + raw WAL/SHM + legacy files backup with SHA-256 verification.
 * 4. Minimal self-contained v1 switch & bot placement reconciliation into terminal dispositions
 *    (`LOCAL_OWNED` / `REMOTE_OWNED` / `PENDING_MANUAL_RECOVERY`).
 * 5. Atomic `0600` persistence of `<dshHome>/cloud-v2-migration/manifest-v1.json` + completion marker,
 *    preserving the original backup directory untouched for downgrade safety.
 */

const crypto = require('node:crypto');
const path = require('node:path');
const { tryGetDesktopDshHome } = require('../../../shared/dsh-home');
const { MIGRATION_MANIFEST_SCHEMA_VERSION } = require('../../../shared/env-contract/migration-manifest');
const { createReadOnlyMigrationBackup } = require('./sqlite-wal-backup');
const { scanLegacyInventory } = require('./legacy-inventory');
const { reconcileLegacyState } = require('./legacy-reconciler');
const {
  resolveMigrationPaths,
  readCompletedMigrationManifest,
  writeMigrationManifestAtomic,
} = require('./manifest-writer');

const PREFLIGHT_ENV_FLAG = 'WISLE_CLOUD_V2_MIGRATE_PREFLIGHT';

/**
 * @typedef {import('../../../shared/env-contract/migration-manifest').MigrationManifestV1} MigrationManifestV1
 * @typedef {import('./sqlite-wal-backup').SqliteBackupOptions} SqliteBackupOptions
 * @typedef {import('./legacy-reconciler').ReconcilerOptions} ReconcilerOptions
 *
 * @typedef {object} PreV2MigrationOptions
 * @property {string | null} [dshHome]
 * @property {string | null} [userDataDir]
 * @property {string | null} [backupRoot]
 * @property {boolean} [force]
 * @property {number} [busyTimeoutMs]
 * @property {SqliteBackupOptions['backupFn']} [backupFn]
 * @property {ReconcilerOptions['fetchImpl']} [fetchImpl]
 * @property {ReconcilerOptions['authProvider']} [authProvider]
 * @property {number} [timeoutMs]
 * @property {() => number} [now]
 * @property {(line: string, category?: string) => void} [log]
 */

/**
 * Check for an explicit request to inventory even a clean installation.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
function isPreV2MigrationEnabled(env = process.env) {
  return String(env?.[PREFLIGHT_ENV_FLAG] || '').trim() === '1';
}

/**
 * Build a stable timestamped backup directory name that never collides with prior backups.
 * @param {string} backupRoot
 * @param {number} nowMs
 */
function buildBackupDirPath(backupRoot, nowMs) {
  const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, '-');
  const nonce = crypto.randomBytes(4).toString('hex');
  return path.join(backupRoot, `pre-v2-${stamp}-${nonce}`);
}

/**
 * Run read-only backup when legacy state exists, returning a structured backup summary or fail-closed error.
 * @param {import('./legacy-inventory').LegacyInventoryResult} inventory
 * @param {string} dshHome
 * @param {number} nowMs
 * @param {PreV2MigrationOptions} options
 * @param {() => number} nowFn
 * @returns {Promise<{ ok: true, backupSummary: import('../../../shared/env-contract/migration-manifest').MigrationBackupSummary } | { ok: false, errorCode: string, error: string }>}
 */
async function performBackupIfNeeded(inventory, dshHome, nowMs, options, nowFn) {
  if (!inventory.hasLegacyState) {
    return {
      ok: true,
      backupSummary: {
        created: false,
        strategy: null,
        backupDir: null,
        checksumManifestPath: null,
        verified: true,
        files: [],
      },
    };
  }
  const paths = resolveMigrationPaths(dshHome);
  const backupRoot = options.backupRoot ? path.resolve(options.backupRoot) : paths.backupsRoot;
  const backupDir = buildBackupDirPath(backupRoot, nowMs);
  try {
    const bkp = await createReadOnlyMigrationBackup(
      {
        botsDbPath: inventory.botsDbPath,
        backupDir,
        legacyFiles: inventory.legacyFiles.map((f) => ({ relPath: f.relPath, sourcePath: f.sourcePath })),
      },
      {
        busyTimeoutMs: options.busyTimeoutMs,
        backupFn: options.backupFn,
        now: nowFn,
      },
    );
    return {
      ok: true,
      backupSummary: {
        created: bkp.created,
        strategy: bkp.strategy,
        backupDir: bkp.backupDir,
        checksumManifestPath: bkp.checksumManifestPath,
        verified: bkp.verified,
        files: bkp.files,
      },
    };
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
      ? err.code
      : 'BACKUP_FAILED';
    const message = err instanceof Error ? err.message : String(err);
    options.log?.(`cloud-v2 preflight backup failed closed (${code}): ${message}`, 'app');
    return { ok: false, errorCode: code, error: message };
  }
}

/**
 * Assemble the versioned neutral manifest object from inventory, backup, and reconciliation outputs.
 * @param {{ dshHome: string, nowMs: number, inventory: import('./legacy-inventory').LegacyInventoryResult, backupSummary: import('../../../shared/env-contract/migration-manifest').MigrationBackupSummary, reconciled: Awaited<ReturnType<typeof reconcileLegacyState>> }} params
 * @returns {MigrationManifestV1}
 */
function buildMigrationManifest({ dshHome, nowMs, inventory, backupSummary, reconciled }) {
  const mode = inventory.hasLegacyState ? 'legacy-inventory' : 'clean-install';
  const idempotencyKey = crypto.createHash('sha256')
    .update(`${MIGRATION_MANIFEST_SCHEMA_VERSION}\0${dshHome}\0${mode}\0${nowMs}\0${crypto.randomBytes(8).toString('hex')}`)
    .digest('hex');

  return {
    schemaVersion: MIGRATION_MANIFEST_SCHEMA_VERSION,
    mode,
    generatedAt: new Date(nowMs).toISOString(),
    dshHome,
    idempotencyKey,
    backup: backupSummary,
    inventory: {
      hasLegacyState: inventory.hasLegacyState,
      botsDbExists: inventory.botsDbExists,
      botCount: inventory.bots.length,
      retiredBotCount: inventory.bots.filter((b) => b.retired).length,
      frozenBotCount: inventory.bots.filter((b) => Boolean(b.frozenOperationId)).length,
      legacyFiles: inventory.legacyFiles.map((f) => ({
        name: f.name,
        relPath: f.relPath,
        scope: f.scope,
        status: f.status,
        bytes: f.bytes,
        sha256: f.sha256,
        safeMeta: f.safeMeta,
      })),
      switchStateExists: inventory.switchState.exists,
      switchOperationCount: Object.keys(inventory.switchState.operations).length,
      switchFreezeCount: Object.keys(inventory.switchState.freezes).length,
    },
    reconciliation: {
      reconciledAt: reconciled.reconciledAt,
      queriedRemoteCount: reconciled.queriedRemoteCount,
      counts: reconciled.counts,
    },
    dispositions: reconciled.dispositions,
    downgradePreservation: {
      originalFilesMutated: false,
      botsDbUntouched: true,
      backupDir: backupSummary.backupDir,
      checksumManifestPath: backupSummary.checksumManifestPath,
    },
  };
}

/**
 * Run the Stage 0.5a pre-delete upgrade migrator.
 * @param {PreV2MigrationOptions} [options]
 * @returns {Promise<
 *   | { ok: true, status: 'already_completed' | 'completed_clean_install' | 'completed_legacy_inventory', idempotent: boolean, manifestPath: string, markerPath: string, manifest: MigrationManifestV1 }
 *   | { ok: false, status: 'skipped_no_dsh_home' | 'failed_closed', errorCode: string, error: string }
 * >}
 */
async function runPreV2MigrationPreflight(options = {}) {
  const rawHome = typeof options.dshHome === 'string' && options.dshHome.trim()
    ? options.dshHome.trim()
    : tryGetDesktopDshHome();
  if (!rawHome) {
    return {
      ok: false,
      status: 'skipped_no_dsh_home',
      errorCode: 'DSH_HOME_UNAVAILABLE',
      error: 'Desktop DSH_HOME is not available for pre-v2 migration preflight',
    };
  }
  const dshHome = path.resolve(rawHome);
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();

  if (options.force !== true) {
    const existing = readCompletedMigrationManifest(dshHome);
    if (existing) {
      return {
        ok: true,
        status: 'already_completed',
        idempotent: true,
        manifestPath: existing.manifestPath,
        markerPath: existing.markerPath,
        manifest: existing.manifest,
      };
    }
  }

  const inventory = scanLegacyInventory({
    dshHome,
    userDataDir: options.userDataDir ?? null,
    busyTimeoutMs: options.busyTimeoutMs,
  });
  if (!inventory.ok) {
    options.log?.(`cloud-v2 preflight failed closed (${inventory.errorCode}): ${inventory.error}`, 'app');
    return { ok: false, status: 'failed_closed', errorCode: inventory.errorCode, error: inventory.error };
  }

  const nowMs = nowFn();
  const backupRes = await performBackupIfNeeded(inventory, dshHome, nowMs, options, nowFn);
  if (!backupRes.ok) {
    return { ok: false, status: 'failed_closed', errorCode: backupRes.errorCode, error: backupRes.error };
  }

  const reconciled = await reconcileLegacyState(inventory, {
    fetchImpl: options.fetchImpl,
    authProvider: options.authProvider,
    timeoutMs: options.timeoutMs,
    now: nowFn,
  });

  const manifest = buildMigrationManifest({
    dshHome,
    nowMs,
    inventory,
    backupSummary: backupRes.backupSummary,
    reconciled,
  });
  const written = writeMigrationManifestAtomic(dshHome, manifest, { now: nowFn });
  options.log?.(
    `cloud-v2 preflight completed (${manifest.mode}): dispositions=${reconciled.counts.total} (local=${reconciled.counts.localOwned}, remote=${reconciled.counts.remoteOwned}, manual=${reconciled.counts.pendingManualRecovery})`,
    'app',
  );

  return {
    ok: true,
    status: manifest.mode === 'clean-install' ? 'completed_clean_install' : 'completed_legacy_inventory',
    idempotent: false,
    manifestPath: written.manifestPath,
    markerPath: written.markerPath,
    manifest,
  };
}

module.exports = {
  PREFLIGHT_ENV_FLAG,
  isPreV2MigrationEnabled,
  runPreV2MigrationPreflight,
};
