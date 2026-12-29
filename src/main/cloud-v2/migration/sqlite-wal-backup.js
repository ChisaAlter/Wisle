'use strict';

/**
 * Safe, strictly read-only SQLite + WAL backup utility for Stage 0.5a.
 *
 * Guarantees:
 * - Zero writes to `bots.db` (source handle is always opened `{ readOnly: true }`).
 * - Primary backup uses Node's built-in SQLite Online Backup API (`node:sqlite` `backup()`),
 *   producing a transactionally consistent snapshot even while WAL mode is active.
 * - Preserves raw `-wal` and `-shm` sibling copies (if present) for forensic/downgrade safety.
 * - Verifies backed-up SQLite integrity (`PRAGMA integrity_check`) and writes an atomic
 *   SHA-256 `checksums.json` manifest (`mode: 0o600`).
 * - Fails closed on locked WAL (`SQLITE_BUSY`/`SQLITE_LOCKED`) or corrupt database.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const sqlite = require('node:sqlite');
const { atomicWriteFileSync, safeRemoveSync } = require('../../../shared/fs-safe');

const CHECKSUM_MANIFEST_FILENAME = 'checksums.json';
const BACKUP_FILE_MODE = 0o600;
const BACKUP_DIR_MODE = 0o700;

/**
 * @typedef {import('../../../shared/env-contract/migration-manifest').BackupFileChecksum} BackupFileChecksum
 *
 * @typedef {object} SqliteBackupOptions
 * @property {number} [busyTimeoutMs]
 * @property {(db: sqlite.DatabaseSync, destPath: string, opts?: Record<string, unknown>) => Promise<number>} [backupFn]
 * @property {() => number} [now]
 *
 * @typedef {object} LegacyFileBackupSpec
 * @property {string} relPath
 * @property {string} sourcePath
 */

/**
 * Compute SHA-256 hex digest and byte length of a file without modifying it.
 * @param {string} filePath
 * @returns {{ sha256: string, bytes: number }}
 */
function hashFileSync(filePath) {
  const buf = fs.readFileSync(filePath);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return { sha256, bytes: buf.length };
}

/**
 * Classify a SQLite error into a deterministic fail-closed migration error code.
 * @param {unknown} err
 * @returns {'SQLITE_WAL_LOCKED' | 'SQLITE_CORRUPT' | 'SQLITE_BACKUP_FAILED'}
 */
function classifySqliteError(err) {
  const rec = /** @type {Record<string, unknown> | null} */ (err && typeof err === 'object' ? err : null);
  const errcode = typeof rec?.errcode === 'number' ? rec.errcode : null;
  const errstr = typeof rec?.errstr === 'string' ? rec.errstr.toLowerCase() : '';
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err || '').toLowerCase();
  const combined = `${errstr} ${msg}`;
  // SQLite primary error codes: 5 = SQLITE_BUSY, 6 = SQLITE_LOCKED
  if (errcode === 5 || errcode === 6 || /\b(locked|busy)\b/.test(combined)) {
    return 'SQLITE_WAL_LOCKED';
  }
  // SQLite primary error codes: 11 = SQLITE_CORRUPT, 26 = SQLITE_NOTADB
  if (errcode === 11 || errcode === 26 || /malformed|not a database|corrupt|file is encrypted/.test(combined)) {
    return 'SQLITE_CORRUPT';
  }
  return 'SQLITE_BACKUP_FAILED';
}

/**
 * Create a structured fail-closed error with `.code`.
 * @param {string} code
 * @param {string} message
 * @param {unknown} [cause]
 * @returns {Error & { code: string, cause?: unknown }}
 */
function createBackupError(code, message, cause) {
  const err = /** @type {Error & { code: string, cause?: unknown }} */ (new Error(message));
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/**
 * Run `PRAGMA integrity_check` in strictly read-only mode against the backed-up copy.
 * @param {string} dbPath
 */
function verifySqliteBackupIntegrity(dbPath) {
  /** @type {sqlite.DatabaseSync | null} */
  let checkDb = null;
  try {
    checkDb = new sqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    const rows = /** @type {Array<{ integrity_check?: unknown }>} */ (checkDb.prepare('PRAGMA integrity_check').all());
    const ok = rows.length === 1 && rows[0]?.integrity_check === 'ok';
    if (!ok) {
      const detail = rows.map((r) => String(r?.integrity_check ?? '')).join('; ');
      throw createBackupError('SQLITE_CORRUPT', `Backed-up bots.db failed integrity_check: ${detail || 'unknown'}`);
    }
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'SQLITE_CORRUPT') throw err;
    const code = classifySqliteError(err);
    throw createBackupError(code, `Failed to verify backed-up bots.db: ${err instanceof Error ? err.message : String(err)}`, err);
  } finally {
    if (checkDb) {
      try { checkDb.close(); } catch { /* ignore close failure on read-only verify handle */ }
    }
  }
}

/**
 * Copy a single file read-only into `destPath` with `0o600` permissions via atomic write.
 * @param {string} sourcePath
 * @param {string} destPath
 * @param {string} relPath
 * @returns {BackupFileChecksum}
 */
function copyFileAtomicWithHash(sourcePath, destPath, relPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: BACKUP_DIR_MODE });
  const data = fs.readFileSync(sourcePath);
  atomicWriteFileSync(destPath, data, { mode: BACKUP_FILE_MODE });
  const sha256 = crypto.createHash('sha256').update(data).digest('hex');
  return { relPath, sha256, bytes: data.length };
}

/**
 * Run read-only SQLite online backup + integrity verification + raw WAL/SHM sidecar copy.
 * @param {string} botsDbPath
 * @param {string} backupDir
 * @param {SqliteBackupOptions} options
 * @returns {Promise<{ files: BackupFileChecksum[], pagesCopied: number }>}
 */
async function backupBotsSqliteOnline(botsDbPath, backupDir, options) {
  const destDbRel = path.posix.join('sqlite', 'bots.db');
  const destDbPath = path.join(backupDir, 'sqlite', 'bots.db');
  fs.mkdirSync(path.dirname(destDbPath), { recursive: true, mode: BACKUP_DIR_MODE });

  const busyTimeoutMs = typeof options.busyTimeoutMs === 'number' && options.busyTimeoutMs >= 0
    ? options.busyTimeoutMs
    : 2000;
  const backupFn = typeof options.backupFn === 'function' ? options.backupFn : sqlite.backup;

  /** @type {sqlite.DatabaseSync | null} */
  let sourceDb = null;
  let pagesCopied = 0;
  try {
    sourceDb = new sqlite.DatabaseSync(botsDbPath, { readOnly: true, timeout: busyTimeoutMs });
    // Read-only probe catches immediate exclusive lock / corrupt header before allocating backup destination.
    sourceDb.prepare('SELECT count(*) AS cnt FROM sqlite_master').get();
    pagesCopied = await backupFn(sourceDb, destDbPath, { rate: 100 });
  } catch (err) {
    safeRemoveSync(destDbPath);
    const code = classifySqliteError(err);
    throw createBackupError(
      code,
      `Read-only SQLite online backup failed for ${botsDbPath}: ${err instanceof Error ? err.message : String(err)}`,
      err,
    );
  } finally {
    if (sourceDb) {
      try { sourceDb.close(); } catch { /* ignore close error on read-only handle */ }
    }
  }

  try {
    fs.chmodSync(destDbPath, BACKUP_FILE_MODE);
  } catch {
    // Best-effort permission tightening on platforms where chmod is restricted.
  }
  verifySqliteBackupIntegrity(destDbPath);
  const dbHash = hashFileSync(destDbPath);
  /** @type {BackupFileChecksum[]} */
  const files = [{ relPath: destDbRel, sha256: dbHash.sha256, bytes: dbHash.bytes }];

  for (const suffix of ['-wal', '-shm']) {
    const siblingPath = `${botsDbPath}${suffix}`;
    if (fs.existsSync(siblingPath)) {
      const relPath = path.posix.join('raw-wal', `bots.db${suffix}`);
      const destPath = path.join(backupDir, 'raw-wal', `bots.db${suffix}`);
      files.push(copyFileAtomicWithHash(siblingPath, destPath, relPath));
    }
  }
  return { files, pagesCopied };
}

/**
 * Back up `bots.db` (plus optional `-wal`/`-shm` siblings and legacy JSON/seal files)
 * into `backupDir` without writing a single byte to `bots.db` or any legacy source file.
 *
 * @param {{ botsDbPath: string, backupDir: string, legacyFiles?: LegacyFileBackupSpec[] }} targets
 * @param {SqliteBackupOptions} [options]
 * @returns {Promise<{
 *   created: boolean,
 *   strategy: string | null,
 *   backupDir: string | null,
 *   checksumManifestPath: string | null,
 *   verified: boolean,
 *   files: BackupFileChecksum[],
 *   pagesCopied: number,
 * }>}
 */
async function createReadOnlyMigrationBackup(targets, options = {}) {
  const { botsDbPath, backupDir } = targets;
  const legacyFiles = Array.isArray(targets.legacyFiles) ? targets.legacyFiles : [];
  const hasBotsDb = Boolean(botsDbPath && fs.existsSync(botsDbPath));
  const existingLegacy = legacyFiles.filter((spec) => spec && spec.sourcePath && fs.existsSync(spec.sourcePath));

  if (!hasBotsDb && existingLegacy.length === 0) {
    return {
      created: false,
      strategy: null,
      backupDir: null,
      checksumManifestPath: null,
      verified: true,
      files: [],
      pagesCopied: 0,
    };
  }

  fs.mkdirSync(backupDir, { recursive: true, mode: BACKUP_DIR_MODE });
  try {
    /** @type {BackupFileChecksum[]} */
    const files = [];
    let pagesCopied = 0;
    let strategy = 'legacy-files-only';

    if (hasBotsDb) {
      const dbBackup = await backupBotsSqliteOnline(botsDbPath, backupDir, options);
      files.push(...dbBackup.files);
      pagesCopied = dbBackup.pagesCopied;
      strategy = 'sqlite-online-backup';
    }

    for (const spec of existingLegacy) {
      const cleanRel = spec.relPath.replace(/\\/g, '/').replace(/^\/+/, '');
      const relPath = path.posix.join('legacy-files', cleanRel);
      const destPath = path.join(backupDir, 'legacy-files', ...cleanRel.split('/'));
      files.push(copyFileAtomicWithHash(spec.sourcePath, destPath, relPath));
    }

    const nowMs = typeof options.now === 'function' ? options.now() : Date.now();
    const checksumManifestPath = path.join(backupDir, CHECKSUM_MANIFEST_FILENAME);
    const checksumManifest = {
      schemaVersion: 1,
      strategy,
      createdAt: new Date(nowMs).toISOString(),
      sourceBotsDbPath: hasBotsDb ? botsDbPath : null,
      pagesCopied,
      files,
    };
    atomicWriteFileSync(checksumManifestPath, `${JSON.stringify(checksumManifest, null, 2)}\n`, { mode: BACKUP_FILE_MODE });

    const verification = verifyBackupChecksums(backupDir);
    if (!verification.ok) {
      throw createBackupError(
        'BACKUP_CHECKSUM_MISMATCH',
        `Backup checksum verification failed: ${verification.mismatches.map((m) => `${m.relPath}:${m.reason}`).join(', ')}`,
      );
    }

    return {
      created: true,
      strategy,
      backupDir,
      checksumManifestPath,
      verified: true,
      files,
      pagesCopied,
    };
  } catch (err) {
    // Clean up any partial/unverified backup directory on fail-closed error so no orphan pre-v2-* dir leaks.
    safeRemoveSync(backupDir);
    throw err;
  }
}

/**
 * Verify every file recorded in `<backupDir>/checksums.json` against its SHA-256 digest.
 * @param {string} backupDir
 * @returns {{ ok: boolean, verifiedFiles: number, mismatches: Array<{ relPath: string, reason: string }> }}
 */
function verifyBackupChecksums(backupDir) {
  const manifestPath = path.join(backupDir, CHECKSUM_MANIFEST_FILENAME);
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, verifiedFiles: 0, mismatches: [{ relPath: CHECKSUM_MANIFEST_FILENAME, reason: 'missing_manifest' }] };
  }
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    return { ok: false, verifiedFiles: 0, mismatches: [{ relPath: CHECKSUM_MANIFEST_FILENAME, reason: 'corrupt_manifest_json' }] };
  }
  const obj = /** @type {{ files?: unknown }} */ (parsed && typeof parsed === 'object' ? parsed : {});
  if (!Array.isArray(obj.files)) {
    return { ok: false, verifiedFiles: 0, mismatches: [{ relPath: CHECKSUM_MANIFEST_FILENAME, reason: 'invalid_files_array' }] };
  }
  /** @type {Array<{ relPath: string, reason: string }>} */
  const mismatches = [];
  let verifiedFiles = 0;
  for (const entry of obj.files) {
    if (!entry || typeof entry !== 'object' || typeof entry.relPath !== 'string' || typeof entry.sha256 !== 'string') {
      mismatches.push({ relPath: '<invalid>', reason: 'malformed_entry' });
      continue;
    }
    const cleanRel = entry.relPath.replace(/\\/g, '/');
    if (cleanRel.includes('..') || path.isAbsolute(cleanRel)) {
      mismatches.push({ relPath: cleanRel, reason: 'path_escape' });
      continue;
    }
    const absPath = path.join(backupDir, ...cleanRel.split('/'));
    if (!fs.existsSync(absPath)) {
      mismatches.push({ relPath: cleanRel, reason: 'missing_file' });
      continue;
    }
    const actual = hashFileSync(absPath);
    if (actual.sha256 !== entry.sha256) {
      mismatches.push({ relPath: cleanRel, reason: 'sha256_mismatch' });
      continue;
    }
    if (typeof entry.bytes === 'number' && actual.bytes !== entry.bytes) {
      mismatches.push({ relPath: cleanRel, reason: 'byte_length_mismatch' });
      continue;
    }
    verifiedFiles += 1;
  }
  return { ok: mismatches.length === 0, verifiedFiles, mismatches };
}

module.exports = {
  CHECKSUM_MANIFEST_FILENAME,
  hashFileSync,
  classifySqliteError,
  createReadOnlyMigrationBackup,
  verifyBackupChecksums,
};
