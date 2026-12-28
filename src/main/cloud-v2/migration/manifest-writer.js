'use strict';

/**
 * Atomic neutral manifest writer and idempotent completion marker store for Stage 0.5a.
 *
 * Writes `<dshHome>/cloud-v2-migration/manifest-v1.json` and
 * `<dshHome>/cloud-v2-migration/completed-v1.marker.json` via `atomicWriteFileSync`
 * (same-directory temp file + `fsyncSync` + atomic rename, `mode: 0o600`).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteFileSync } = require('../../../shared/fs-safe');
const {
  MIGRATION_MANIFEST_SCHEMA_VERSION,
  MIGRATION_MANIFEST_REL_DIR,
  MIGRATION_MANIFEST_FILENAME,
  MIGRATION_MARKER_FILENAME,
  validateMigrationManifest,
} = require('../../../shared/env-contract/migration-manifest');

const MANIFEST_FILE_MODE = 0o600;
const MANIFEST_DIR_MODE = 0o700;

/**
 * @typedef {import('../../../shared/env-contract/migration-manifest').MigrationManifestV1} MigrationManifestV1
 *
 * @typedef {object} MigrationCompletionMarker
 * @property {1} schemaVersion
 * @property {string} completedAt
 * @property {string} manifestFile
 * @property {string} manifestSha256
 * @property {string} idempotencyKey
 * @property {string | null} preservedBackupDir
 */

/**
 * Resolve canonical paths for `<dshHome>/cloud-v2-migration/`.
 * @param {string} dshHome
 */
function resolveMigrationPaths(dshHome) {
  const dir = path.join(path.resolve(dshHome), MIGRATION_MANIFEST_REL_DIR);
  return {
    dir,
    manifestPath: path.join(dir, MIGRATION_MANIFEST_FILENAME),
    markerPath: path.join(dir, MIGRATION_MARKER_FILENAME),
    backupsRoot: path.join(dir, 'backups'),
  };
}

/** @param {string} text */
function sha256Text(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Read and verify an existing completed migration manifest + idempotency marker.
 * Returns `null` if not yet completed or if either file is missing/corrupted/mismatched.
 * @param {string} dshHome
 * @returns {{ manifestPath: string, markerPath: string, manifest: MigrationManifestV1, marker: MigrationCompletionMarker } | null}
 */
function readCompletedMigrationManifest(dshHome) {
  const { manifestPath, markerPath } = resolveMigrationPaths(dshHome);
  if (!fs.existsSync(manifestPath) || !fs.existsSync(markerPath)) {
    return null;
  }
  try {
    const manifestText = fs.readFileSync(manifestPath, 'utf8');
    const markerParsed = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    if (!markerParsed || typeof markerParsed !== 'object' || markerParsed.schemaVersion !== MIGRATION_MANIFEST_SCHEMA_VERSION) {
      return null;
    }
    const actualSha = sha256Text(manifestText);
    if (markerParsed.manifestSha256 !== actualSha) {
      return null;
    }
    const validated = validateMigrationManifest(JSON.parse(manifestText));
    if (!validated.ok) {
      return null;
    }
    if (markerParsed.idempotencyKey !== validated.manifest.idempotencyKey) {
      return null;
    }
    return {
      manifestPath,
      markerPath,
      manifest: validated.manifest,
      marker: /** @type {MigrationCompletionMarker} */ (markerParsed),
    };
  } catch {
    return null;
  }
}

/**
 * Validate and atomically persist `manifest-v1.json` (`mode: 0o600`, temp + fsync + rename)
 * followed by `completed-v1.marker.json` (`mode: 0o600`).
 * @param {string} dshHome
 * @param {MigrationManifestV1} manifest
 * @param {{ now?: () => number }} [options]
 * @returns {{ manifestPath: string, markerPath: string, manifestSha256: string, marker: MigrationCompletionMarker }}
 */
function writeMigrationManifestAtomic(dshHome, manifest, options = {}) {
  const validated = validateMigrationManifest(manifest);
  if (!validated.ok) {
    const err = /** @type {Error & { code: string }} */ (
      new Error(`Invalid migration manifest: ${validated.errors.join('; ')}`)
    );
    err.code = 'INVALID_MIGRATION_MANIFEST';
    throw err;
  }

  const { dir, manifestPath, markerPath } = resolveMigrationPaths(dshHome);
  fs.mkdirSync(dir, { recursive: true, mode: MANIFEST_DIR_MODE });

  const serializedManifest = `${JSON.stringify(validated.manifest, null, 2)}\n`;
  const manifestSha256 = sha256Text(serializedManifest);

  // Atomic temp + fsync + rename with mode 0o600
  atomicWriteFileSync(manifestPath, serializedManifest, { mode: MANIFEST_FILE_MODE, fsync: true });

  const nowMs = typeof options.now === 'function' ? options.now() : Date.now();
  /** @type {MigrationCompletionMarker} */
  const marker = {
    schemaVersion: MIGRATION_MANIFEST_SCHEMA_VERSION,
    completedAt: new Date(nowMs).toISOString(),
    manifestFile: MIGRATION_MANIFEST_FILENAME,
    manifestSha256,
    idempotencyKey: validated.manifest.idempotencyKey,
    preservedBackupDir: validated.manifest.downgradePreservation.backupDir,
  };
  const serializedMarker = `${JSON.stringify(marker, null, 2)}\n`;
  atomicWriteFileSync(markerPath, serializedMarker, { mode: MANIFEST_FILE_MODE, fsync: true });

  return {
    manifestPath,
    markerPath,
    manifestSha256,
    marker,
  };
}

module.exports = {
  resolveMigrationPaths,
  readCompletedMigrationManifest,
  writeMigrationManifestAtomic,
};
