'use strict';

/**
 * Neutral pre-v2 migration manifest contract (`manifest-v1.json`).
 * Decoupled from both the retired legacy cloud stack and future Stage 1/4 modules so
 * Stage 0.5a can run before Commit 0b deletion and Stage 4.5 can import cleanly.
 */

const MIGRATION_MANIFEST_SCHEMA_VERSION = 1;
const MIGRATION_MANIFEST_REL_DIR = 'cloud-v2-migration';
const MIGRATION_MANIFEST_FILENAME = 'manifest-v1.json';
const MIGRATION_MARKER_FILENAME = 'completed-v1.marker.json';

/** @type {Readonly<{ LOCAL_OWNED: 'LOCAL_OWNED', REMOTE_OWNED: 'REMOTE_OWNED', PENDING_MANUAL_RECOVERY: 'PENDING_MANUAL_RECOVERY' }>} */
const MIGRATION_DISPOSITIONS = Object.freeze({
  LOCAL_OWNED: 'LOCAL_OWNED',
  REMOTE_OWNED: 'REMOTE_OWNED',
  PENDING_MANUAL_RECOVERY: 'PENDING_MANUAL_RECOVERY',
});

/** @type {ReadonlySet<string>} */
const VALID_DISPOSITIONS = new Set(Object.values(MIGRATION_DISPOSITIONS));

/** @type {ReadonlySet<string>} */
const VALID_MODES = new Set(['clean-install', 'legacy-inventory']);

/**
 * @typedef {'LOCAL_OWNED' | 'REMOTE_OWNED' | 'PENDING_MANUAL_RECOVERY'} MigrationDispositionKind
 *
 * @typedef {object} BackupFileChecksum
 * @property {string} relPath
 * @property {string} sha256
 * @property {number} bytes
 *
 * @typedef {object} MigrationBackupSummary
 * @property {boolean} created
 * @property {string | null} strategy
 * @property {string | null} backupDir
 * @property {string | null} checksumManifestPath
 * @property {boolean} verified
 * @property {BackupFileChecksum[]} files
 *
 * @typedef {object} MigrationEntityDisposition
 * @property {'bot' | 'session'} entityKind
 * @property {string} entityId
 * @property {MigrationDispositionKind} disposition
 * @property {string} reason
 * @property {string | null} operationId
 * @property {string | null} spaceId
 * @property {number | null} leaseEpoch
 * @property {string | null} rootDigest
 * @property {boolean} unfreezeRequired
 * @property {string | null} recoveryAction
 * @property {Record<string, unknown> | null} frozenSnapshotMeta
 *
 * @typedef {object} MigrationManifestV1
 * @property {1} schemaVersion
 * @property {'clean-install' | 'legacy-inventory'} mode
 * @property {string} generatedAt
 * @property {string} dshHome
 * @property {string} idempotencyKey
 * @property {MigrationBackupSummary} backup
 * @property {Record<string, unknown>} inventory
 * @property {Record<string, unknown>} reconciliation
 * @property {MigrationEntityDisposition[]} dispositions
 * @property {{ originalFilesMutated: boolean, botsDbUntouched: boolean, backupDir: string | null, checksumManifestPath: string | null }} downgradePreservation
 */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** @param {unknown} backup @param {string[]} errors */
function validateBackupSection(backup, errors) {
  if (!isRecord(backup)) {
    errors.push('backup must be an object');
    return;
  }
  if (typeof backup.created !== 'boolean') errors.push('backup.created must be boolean');
  if (typeof backup.verified !== 'boolean') errors.push('backup.verified must be boolean');
  if (!Array.isArray(backup.files)) errors.push('backup.files must be an array');
}

/** @param {unknown} item @param {number} index @param {string[]} errors */
function validateDispositionEntry(item, index, errors) {
  if (!isRecord(item)) {
    errors.push(`dispositions[${index}] must be an object`);
    return;
  }
  if (item.entityKind !== 'bot' && item.entityKind !== 'session') {
    errors.push(`dispositions[${index}].entityKind must be "bot" or "session"`);
  }
  if (!isNonEmptyString(item.entityId)) {
    errors.push(`dispositions[${index}].entityId must be non-empty string`);
  }
  if (typeof item.disposition !== 'string' || !VALID_DISPOSITIONS.has(item.disposition)) {
    errors.push(`dispositions[${index}].disposition is invalid`);
  }
}

/** @param {unknown} dispositions @param {string[]} errors */
function validateDispositionsSection(dispositions, errors) {
  if (!Array.isArray(dispositions)) {
    errors.push('dispositions must be an array');
    return;
  }
  for (let i = 0; i < dispositions.length; i += 1) {
    validateDispositionEntry(dispositions[i], i, errors);
  }
}

/** @param {unknown} dp @param {string[]} errors */
function validateDowngradePreservation(dp, errors) {
  if (!isRecord(dp)) {
    errors.push('downgradePreservation must be an object');
    return;
  }
  if (dp.originalFilesMutated !== false) {
    errors.push('downgradePreservation.originalFilesMutated must be false');
  }
  if (dp.botsDbUntouched !== true) {
    errors.push('downgradePreservation.botsDbUntouched must be true');
  }
}

/**
 * Validate a neutral v1 migration manifest object before persistence or reuse.
 * @param {unknown} input
 * @returns {{ ok: true, manifest: MigrationManifestV1 } | { ok: false, errors: string[] }}
 */
function validateMigrationManifest(input) {
  if (!isRecord(input)) {
    return { ok: false, errors: ['manifest must be a plain object'] };
  }
  /** @type {string[]} */
  const errors = [];
  if (input.schemaVersion !== MIGRATION_MANIFEST_SCHEMA_VERSION) {
    errors.push(`schemaVersion must be ${MIGRATION_MANIFEST_SCHEMA_VERSION}`);
  }
  if (typeof input.mode !== 'string' || !VALID_MODES.has(input.mode)) {
    errors.push('mode must be "clean-install" or "legacy-inventory"');
  }
  if (!isNonEmptyString(input.generatedAt)) errors.push('generatedAt must be a non-empty ISO timestamp string');
  if (!isNonEmptyString(input.dshHome)) errors.push('dshHome must be a non-empty string');
  if (!isNonEmptyString(input.idempotencyKey)) errors.push('idempotencyKey must be a non-empty string');
  if (!isRecord(input.inventory)) errors.push('inventory must be an object');
  if (!isRecord(input.reconciliation)) errors.push('reconciliation must be an object');

  validateBackupSection(input.backup, errors);
  validateDispositionsSection(input.dispositions, errors);
  validateDowngradePreservation(input.downgradePreservation, errors);

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, manifest: /** @type {MigrationManifestV1} */ (/** @type {unknown} */ (input)) };
}

module.exports = {
  MIGRATION_MANIFEST_SCHEMA_VERSION,
  MIGRATION_MANIFEST_REL_DIR,
  MIGRATION_MANIFEST_FILENAME,
  MIGRATION_MARKER_FILENAME,
  MIGRATION_DISPOSITIONS,
  validateMigrationManifest,
};
