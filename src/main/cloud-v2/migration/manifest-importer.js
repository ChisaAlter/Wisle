'use strict';

/**
 * Stage 4.5 Daemon Authoritative Manifest Importer.
 *
 * Reads Stage 0.5a's neutral manifest (`<dshHome>/cloud-v2-migration/manifest-v1.json`),
 * fails CLOSED on any tampered/corrupt/incomplete/symlinked manifest or marker,
 * verifies every backup file's SHA-256 via BOTH `verifyBackupChecksums` AND direct
 * cross-check against `manifest.backup.files` (catching dual tampering of `bots.db` +
 * `checksums.json`), and delegates transactional placement import exclusively to the
 * Harness daemon via `daemonBridge.importMigrationManifest(...)`.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteFileSync } = require('../../../shared/fs-safe');
const { constantTimeEqual } = require('../../../shared/secret');
const {
  MIGRATION_MANIFEST_SCHEMA_VERSION,
  validateMigrationManifest,
} = require('../../../shared/env-contract/migration-manifest');
const { createCloudError, errorCodeOf } = require('../../crypto-envelope');
const { verifyBackupChecksums, hashFileSync } = require('./sqlite-wal-backup');
const { resolveMigrationPaths } = require('./manifest-writer');

const IMPORT_MARKER_FILENAME = 'imported-v2.marker.json';
const V2_WRITE_WATERMARK_FILENAME = 'v2-write-watermark.json';
const MARKER_FILE_MODE = 0o600;
const MARKER_DIR_MODE = 0o700;

/**
 * @typedef {import('../../../shared/env-contract/migration-manifest').MigrationManifestV1} MigrationManifestV1
 * @typedef {import('./manifest-writer').MigrationCompletionMarker} MigrationCompletionMarker
 *
 * @typedef {object} ManifestImportMarker
 * @property {1} schemaVersion
 * @property {string} importedAt
 * @property {string} idempotencyKey
 * @property {string} manifestSha256
 * @property {number} importedDispositions
 * @property {string | null} preservedBackupDir
 *
 * @typedef {object} V2WriteWatermark
 * @property {1} schemaVersion
 * @property {string} firstWriteAt
 * @property {string} lastWriteAt
 * @property {number} writeCount
 * @property {string} lastReason
 * @property {string | null} lastOpId
 */

/**
 * Resolve Stage 4.5 marker & watermark paths inside `<dshHome>/cloud-v2-migration/`.
 * @param {string} dshHome
 */
function resolveImporterPaths(dshHome) {
  const base = resolveMigrationPaths(dshHome);
  return {
    ...base,
    importMarkerPath: path.join(base.dir, IMPORT_MARKER_FILENAME),
    watermarkPath: path.join(base.dir, V2_WRITE_WATERMARK_FILENAME),
  };
}

/**
 * Run `fs.lstatSync` returning `null` ONLY on `ENOENT` and rethrowing all other errors.
 * @param {string} filePath
 * @returns {import('node:fs').Stats | null}
 */
function lstatOrNull(filePath) {
  try {
    return fs.lstatSync(filePath);
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return null;
    throw error;
  }
}

/** @param {import('node:fs').Stats} stat */
function isRegularFile(stat) {
  return !stat.isSymbolicLink() && stat.isFile();
}

/**
 * Parse and validate the completion marker JSON structure.
 * @param {string} markerPath
 * @returns {{ manifestSha256: string, idempotencyKey: string, schemaVersion: 1 }}
 */
function parseCompletionMarkerStrict(markerPath) {
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  } catch (err) {
    throw createCloudError('MANIFEST_INTEGRITY_FAILED', `Failed to parse marker JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const obj = /** @type {Record<string, unknown> | null} */ (
    parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  );
  if (
    !obj
    || obj.schemaVersion !== MIGRATION_MANIFEST_SCHEMA_VERSION
    || typeof obj.manifestSha256 !== 'string'
    || typeof obj.idempotencyKey !== 'string'
  ) {
    throw createCloudError('MANIFEST_INTEGRITY_FAILED', 'Stage 0.5a completion marker failed schema check');
  }
  return /** @type {{ manifestSha256: string, idempotencyKey: string, schemaVersion: 1 }} */ (obj);
}

/**
 * Fail-closed Stage 0.5a manifest + completion marker loader.
 * Returns `null` ONLY when neither `manifest-v1.json` nor `completed-v1.marker.json` exists.
 * Throws a coded error if either file exists and is symlinked, incomplete, corrupt, or SHA-mismatched!
 * @param {string} dshHome
 * @returns {{ manifestPath: string, markerPath: string, manifest: MigrationManifestV1, marker: MigrationCompletionMarker } | null}
 */
function loadVerifiedManifestFailClosed(dshHome) {
  const { manifestPath, markerPath } = resolveMigrationPaths(dshHome);
  const manifestStat = lstatOrNull(manifestPath);
  const markerStat = lstatOrNull(markerPath);

  if (!manifestStat && !markerStat) return null;
  if (!manifestStat || !markerStat) {
    throw createCloudError(
      'MANIFEST_INTEGRITY_FAILED',
      'Incomplete Stage 0.5a migration state: manifest-v1.json and completed-v1.marker.json must both exist',
    );
  }
  if (!isRegularFile(manifestStat) || !isRegularFile(markerStat)) {
    throw createCloudError('MANIFEST_UNSAFE_FILE', 'Refusing symlink or non-regular migration manifest/marker file');
  }

  const markerObj = parseCompletionMarkerStrict(markerPath);
  const manifestText = fs.readFileSync(manifestPath, 'utf8');
  const actualSha = crypto.createHash('sha256').update(manifestText, 'utf8').digest('hex');
  if (!constantTimeEqual(actualSha, markerObj.manifestSha256)) {
    throw createCloudError('MANIFEST_INTEGRITY_FAILED', 'manifest-v1.json SHA-256 does not match completed-v1.marker.json');
  }

  /** @type {unknown} */
  let parsedManifest;
  try {
    parsedManifest = JSON.parse(manifestText);
  } catch (err) {
    throw createCloudError('MANIFEST_INTEGRITY_FAILED', `Failed to parse manifest JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const validated = validateMigrationManifest(parsedManifest);
  if (!validated.ok) {
    throw createCloudError('MANIFEST_INTEGRITY_FAILED', `Stage 0.5a manifest schema invalid: ${validated.errors.join('; ')}`);
  }
  if (!constantTimeEqual(markerObj.idempotencyKey, validated.manifest.idempotencyKey)) {
    throw createCloudError('MANIFEST_INTEGRITY_FAILED', 'Stage 0.5a marker idempotencyKey does not match manifest-v1.json');
  }

  return {
    manifestPath,
    markerPath,
    manifest: validated.manifest,
    marker: /** @type {MigrationCompletionMarker} */ (/** @type {unknown} */ (markerObj)),
  };
}

/**
 * Cross-check every file in `manifest.backup.files` on disk inside `backupDir`
 * so dual tampering of BOTH `bots.db` AND `checksums.json` is strictly caught!
 * @param {string} backupDir
 * @param {MigrationManifestV1['backup']} backupSummary
 */
function assertBackupMatchesManifest(backupDir, backupSummary) {
  if (!backupDir || !fs.existsSync(backupDir)) {
    throw createCloudError(
      'BACKUP_CHECKSUM_VERIFICATION_FAILED',
      'Migration manifest declares a backup directory that is missing on disk',
    );
  }
  const checksumResult = verifyBackupChecksums(backupDir);
  if (!checksumResult.ok) {
    throw createCloudError(
      'BACKUP_CHECKSUM_VERIFICATION_FAILED',
      `Backup checksum verification failed: ${checksumResult.mismatches.map((m) => `${m.relPath}:${m.reason}`).join(', ')}`,
      { mismatches: checksumResult.mismatches },
    );
  }
  if (!Array.isArray(backupSummary.files) || backupSummary.files.length === 0) {
    throw createCloudError(
      'BACKUP_CHECKSUM_VERIFICATION_FAILED',
      'Migration manifest declares backup.created=true but lists zero backup files',
    );
  }
  for (const expected of backupSummary.files) {
    const cleanRel = String(expected.relPath || '').replace(/\\/g, '/');
    if (!cleanRel || cleanRel.includes('..') || path.isAbsolute(cleanRel)) {
      throw createCloudError('BACKUP_CHECKSUM_VERIFICATION_FAILED', `Invalid backup file path in manifest: ${cleanRel}`);
    }
    const absPath = path.join(backupDir, ...cleanRel.split('/'));
    const stat = lstatOrNull(absPath);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      throw createCloudError('BACKUP_CHECKSUM_VERIFICATION_FAILED', `Backup file missing or unsafe: ${cleanRel}`);
    }
    const actual = hashFileSync(absPath);
    if (!constantTimeEqual(actual.sha256, expected.sha256) || actual.bytes !== expected.bytes) {
      throw createCloudError(
        'BACKUP_CHECKSUM_VERIFICATION_FAILED',
        `Backup file "${cleanRel}" does not match manifest.backup.files SHA-256`,
      );
    }
  }
}

/**
 * Read an existing Stage 4.5 import marker safely (returns `null` if absent or malformed).
 * @param {string} importMarkerPath
 * @returns {ManifestImportMarker | null}
 */
function readImportMarker(importMarkerPath) {
  const stat = lstatOrNull(importMarkerPath);
  if (!stat) return null;
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw createCloudError('MANIFEST_MARKER_UNSAFE', `Refusing non-regular import marker: ${importMarkerPath}`);
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(importMarkerPath, 'utf8'));
    if (
      parsed
      && typeof parsed === 'object'
      && parsed.schemaVersion === MIGRATION_MANIFEST_SCHEMA_VERSION
      && typeof parsed.idempotencyKey === 'string'
      && typeof parsed.manifestSha256 === 'string'
    ) {
      return /** @type {ManifestImportMarker} */ (parsed);
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Record a post-upgrade v2 write watermark so downgrade tooling detects that
 * new mutations occurred under v2 (Opus 5.6 R2-B5).
 * @param {string} dshHome
 * @param {{ reason: string, opId?: string | null, now?: () => number }} info
 * @returns {V2WriteWatermark}
 */
function recordV2WriteWatermark(dshHome, info) {
  const { dir, watermarkPath } = resolveImporterPaths(dshHome);
  fs.mkdirSync(dir, { recursive: true, mode: MARKER_DIR_MODE });
  const nowIso = new Date(typeof info.now === 'function' ? info.now() : Date.now()).toISOString();

  /** @type {V2WriteWatermark | null} */
  let existing = null;
  try {
    const raw = fs.readFileSync(watermarkPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.schemaVersion === 1) {
      existing = /** @type {V2WriteWatermark} */ (parsed);
    }
  } catch {
    existing = null;
  }

  /** @type {V2WriteWatermark} */
  const next = {
    schemaVersion: 1,
    firstWriteAt: existing?.firstWriteAt || nowIso,
    lastWriteAt: nowIso,
    writeCount: (existing?.writeCount ?? 0) + 1,
    lastReason: info.reason,
    lastOpId: info.opId ?? null,
  };
  atomicWriteFileSync(watermarkPath, `${JSON.stringify(next, null, 2)}\n`, {
    mode: MARKER_FILE_MODE,
    fsync: true,
  });
  return next;
}

/**
 * Read the v2 write watermark if present (`null` when no v2 writes have occurred yet).
 * @param {string} dshHome
 * @returns {V2WriteWatermark | null}
 */
function readV2WriteWatermark(dshHome) {
  const { watermarkPath } = resolveImporterPaths(dshHome);
  const stat = lstatOrNull(watermarkPath);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(watermarkPath, 'utf8'));
    return parsed && typeof parsed === 'object' && parsed.schemaVersion === 1
      ? /** @type {V2WriteWatermark} */ (parsed)
      : null;
  } catch {
    return null;
  }
}

/**
 * Create the Stage 4.5 Daemon Authoritative Manifest Importer.
 * @param {object} options
 * @param {string} options.dshHome
 * @param {ReturnType<import('../daemon-placement-bridge').createDaemonPlacementBridge>} options.daemonBridge
 * @param {() => number} [options.now]
 * @param {(line: string, category?: string) => void} [options.log]
 */
function createManifestImporter(options) {
  if (!options || typeof options.dshHome !== 'string' || !options.dshHome.trim()) {
    throw createCloudError('VALIDATION_ERROR', 'dshHome is required for ManifestImporter');
  }
  if (!options.daemonBridge || typeof options.daemonBridge.importMigrationManifest !== 'function') {
    throw createCloudError('VALIDATION_ERROR', 'daemonBridge is required for ManifestImporter');
  }
  const dshHome = path.resolve(options.dshHome);
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const paths = resolveImporterPaths(dshHome);

  /**
   * Verify Stage 0.5a manifest + backup checksums and import transactionally via daemon RPC.
   * @param {{ force?: boolean, signal?: AbortSignal }} [runOpts]
   */
  async function runImport(runOpts = {}) {
    const completed = loadVerifiedManifestFailClosed(dshHome);
    if (!completed) {
      return {
        ok: true,
        status: /** @type {'no_manifest'} */ ('no_manifest'),
        idempotent: false,
        importedDispositions: 0,
        preservedBackupDir: null,
      };
    }

    const { manifest, marker } = completed;
    const existingMarker = readImportMarker(paths.importMarkerPath);
    if (
      runOpts.force !== true
      && existingMarker
      && existingMarker.idempotencyKey === manifest.idempotencyKey
      && existingMarker.manifestSha256 === marker.manifestSha256
      && existingMarker.importedDispositions === manifest.dispositions.length
    ) {
      return {
        ok: true,
        status: /** @type {'already_imported'} */ ('already_imported'),
        idempotent: true,
        importedDispositions: existingMarker.importedDispositions,
        preservedBackupDir: existingMarker.preservedBackupDir,
      };
    }

    const backupDir = manifest.backup.backupDir;
    if (manifest.backup.created === true) {
      assertBackupMatchesManifest(backupDir || '', manifest.backup);
    }

    const daemonResult = await options.daemonBridge.importMigrationManifest({
      idempotencyKey: manifest.idempotencyKey,
      manifestSha256: marker.manifestSha256,
      manifest: /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (manifest)),
      dispositions: /** @type {Array<Record<string, unknown>>} */ (/** @type {unknown} */ (manifest.dispositions)),
      backupDir: backupDir ?? null,
    }, runOpts.signal);

    if (daemonResult?.ok !== true || daemonResult.idempotencyKey !== manifest.idempotencyKey ||
        daemonResult.manifestSha256 !== marker.manifestSha256 ||
        daemonResult.importedDispositions !== manifest.dispositions.length) {
      throw createCloudError('DAEMON_MANIFEST_IMPORT_FAILED', 'Missing or mismatched placement import receipt');
    }
    if (loadVerifiedManifestFailClosed(dshHome)?.marker.manifestSha256 !== marker.manifestSha256) {
      throw createCloudError('MANIFEST_INTEGRITY_FAILED', 'Migration inventory changed while it was being imported');
    }

    fs.mkdirSync(paths.dir, { recursive: true, mode: MARKER_DIR_MODE });
    /** @type {ManifestImportMarker} */
    const importMarker = {
      schemaVersion: MIGRATION_MANIFEST_SCHEMA_VERSION,
      importedAt: new Date(nowFn()).toISOString(),
      idempotencyKey: manifest.idempotencyKey,
      manifestSha256: marker.manifestSha256,
      importedDispositions: manifest.dispositions.length,
      preservedBackupDir: manifest.downgradePreservation.backupDir,
    };
    atomicWriteFileSync(paths.importMarkerPath, `${JSON.stringify(importMarker, null, 2)}\n`, {
      mode: MARKER_FILE_MODE,
      fsync: true,
    });

    options.log?.(
      `cloud-v2 stage 4.5 manifest imported via daemon: dispositions=${manifest.dispositions.length}, backupPreserved=${Boolean(backupDir)}`,
      'app',
    );

    return {
      ok: true,
      status: /** @type {'imported'} */ ('imported'),
      idempotent: false,
      importedDispositions: manifest.dispositions.length,
      preservedBackupDir: manifest.downgradePreservation.backupDir,
      daemonResult,
    };
  }

  /** @type {ReturnType<typeof runImport> | undefined} */
  let importing;
  /** @param {Parameters<typeof runImport>[0]} [opts] */
  function importManifestIfPresent(opts) {
    // Repeated host-ready signals share one import and one durable receipt.
    importing ??= runImport(opts).finally(() => { importing = undefined; });
    return importing;
  }

  /**
   * Return read-only status summary for IPC `getState`.
   */
  function getStatus() {
    let completed = null;
    let corruptManifest = false;
    let importMarker = null;
    let watermark = null;
    try {
      completed = loadVerifiedManifestFailClosed(dshHome);
      importMarker = readImportMarker(paths.importMarkerPath);
      watermark = readV2WriteWatermark(dshHome);
    } catch {
      corruptManifest = true;
    }
    return {
      hasManifest: Boolean(completed) || corruptManifest,
      corruptManifest,
      imported: Boolean(!corruptManifest && importMarker && completed &&
        importMarker.idempotencyKey === completed.manifest.idempotencyKey &&
        importMarker.manifestSha256 === completed.marker.manifestSha256 &&
        importMarker.importedDispositions === completed.manifest.dispositions.length),
      preservedBackupDir: completed?.manifest.downgradePreservation.backupDir ?? importMarker?.preservedBackupDir ?? null,
      hasV2Writes: Boolean(watermark),
      v2WriteCount: watermark?.writeCount ?? 0,
    };
  }

  return {
    importManifestIfPresent,
    getStatus,
    recordV2Write: (/** @type {string} */ reason, /** @type {string | null} */ opId = null) => (
      recordV2WriteWatermark(dshHome, { reason, opId, now: nowFn })
    ),
  };
}

module.exports = {
  IMPORT_MARKER_FILENAME,
  V2_WRITE_WATERMARK_FILENAME,
  resolveImporterPaths,
  recordV2WriteWatermark,
  readV2WriteWatermark,
  createManifestImporter,
  loadVerifiedManifestFailClosed,
};
