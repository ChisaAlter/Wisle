'use strict';

/**
 * Shared cross-process file lock primitive.
 *
 * Implements the hardened lock protocol shared with the vendored
 * `relay-device-credential-store.ts` (PR #706):
 * - Exclusive `wx` lock creation (sync and async) with partial-write cleanup.
 * - PID + process start-time liveness verification (anti-PID-reuse).
 * - Content-addressed `.takeover-<sha256[0..16]>` claims to serialize stale
 *   lock reclamation across contenders.
 * - Content-addressed `.gc-<sha256[0..12]>` dead-claim reclamation with
 *   re-read verification and bounded recursion depth (`MAX_GC_DEPTH = 2`).
 * - Atomic `.retiring-<pid>-<token>` rename via `renameWithRetrySync` and
 *   token-checked guard/claim release.
 */

const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { renameWithRetrySync, safeRemoveSync } = require('./fs-safe');
const { readProcessStartTimeSync, sameProcessStartTime } = require('./process-tree');
const { constantTimeEqual } = require('./secret');

const TAKEOVER_HASH_LEN = 16;
const GC_HASH_LEN = 12;
const MAX_GC_DEPTH = 2;

const DEFAULT_LOCK_WAIT_MS = 2000;
const LOCK_RETRY_INITIAL_MS = 20;
const LOCK_RETRY_MAX_MS = 200;
const DEFAULT_PID_CORRUPT_GRACE_MS = 200;
const DEFAULT_JSON_STALE_GRACE_MS = 10_000;
const DEFAULT_TOKEN_STALE_MS = 30_000;

const WIN_RETRYABLE_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const WIN_RETRY_BUDGET_MS = 2000;
const WIN_RETRY_INITIAL_MS = 25;
const WIN_RETRY_MAX_MS = 250;

/** @type {(ms: number) => Promise<void>} */
const sleepAsync = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sleepSync = (() => {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  return /** @param {number} ms */ (ms) => Atomics.wait(cell, 0, 0, ms);
})();

/**
 * @typedef {object} FileLockOptions
 * @property {'pid' | 'json' | 'auto'} [format]
 * @property {string} [lockPath]
 * @property {number} [mode]
 * @property {number} [waitMs]
 * @property {number} [staleGraceMs]
 * @property {number} [tokenStaleMs]
 * @property {boolean} [reclaimCorruptImmediately]
 * @property {(pid: number) => boolean} [isPidAlive]
 * @property {(pid: number) => string} [readProcessStartTime]
 * @property {NodeJS.Platform | string} [platform]
 * @property {(from: string, to: string) => void} [rename]
 * @property {(ms: number) => unknown} [sleep]
 * @property {number} [budgetMs]
 * @property {(lockPath: string) => string} [timeoutMessage]
 */

/**
 * @param {string} input
 * @returns {string}
 */
function sha256Hex(input) {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/**
 * @param {number} bytes
 * @returns {string}
 */
function randomToken(bytes) {
  return randomBytes(bytes).toString('hex');
}

/**
 * @param {unknown} error
 * @returns {string | undefined}
 */
function errorCode(error) {
  const code = /** @type {{ code?: unknown } | null | undefined} */ (error)?.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * @param {number} pid
 * @returns {boolean}
 */
function isValidPid(pid) {
  return Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff;
}

/**
 * @param {number} pid
 * @returns {boolean}
 */
function defaultIsPidAlive(pid) {
  if (!isValidPid(pid)) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== 'ESRCH';
  }
}

/**
 * @param {number} pid
 * @param {string} startTime
 * @param {FileLockOptions} options
 * @returns {boolean}
 */
function isOwnerAlive(pid, startTime, options) {
  if (!isValidPid(pid)) return false;
  const checkAlive = options.isPidAlive ?? defaultIsPidAlive;
  if (!checkAlive(pid)) return false;
  if (startTime) {
    const readStart = options.readProcessStartTime ?? readProcessStartTimeSync;
    const currentStart = readStart(pid);
    if (currentStart && !sameProcessStartTime(currentStart, startTime)) {
      return false;
    }
  }
  return true;
}

/**
 * @param {string} raw
 * @param {'pid' | 'json' | 'auto'} format
 * @returns {{ kind: 'empty' | 'pid' | 'json' | 'corrupt', pid: number | null, startTime: string, token: string | null }}
 */
function parseLockRecord(raw, format) {
  if (!raw) return { kind: 'empty', pid: null, startTime: '', token: null };
  if (format !== 'pid') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && isValidPid(parsed.pid)) {
        return {
          kind: 'json',
          pid: parsed.pid,
          startTime: typeof parsed.startTime === 'string' ? parsed.startTime : '',
          token: typeof parsed.token === 'string' ? parsed.token : null,
        };
      }
    } catch {
      // Fall through to plain PID check when format === 'auto'.
    }
  }
  if (format !== 'json' && /^\d+\r?\n?$/.test(raw)) {
    const pid = Number(raw.trim());
    if (isValidPid(pid)) {
      return { kind: 'pid', pid, startTime: '', token: null };
    }
  }
  return { kind: 'corrupt', pid: null, startTime: '', token: null };
}

/**
 * @param {string} raw
 * @param {number} mtimeMs
 * @param {FileLockOptions} options
 * @returns {boolean}
 */
function isLockRecordReclaimable(raw, mtimeMs, options) {
  const format = options.format ?? 'pid';
  const parsed = parseLockRecord(raw, format);
  if (parsed.pid !== null) {
    return !isOwnerAlive(parsed.pid, parsed.startTime, options);
  }
  if (parsed.kind === 'corrupt' && format === 'pid' && options.reclaimCorruptImmediately !== false) {
    return true;
  }
  const graceMs = options.staleGraceMs ?? (format === 'pid' ? DEFAULT_PID_CORRUPT_GRACE_MS : DEFAULT_JSON_STALE_GRACE_MS);
  return Date.now() - mtimeMs >= graceMs;
}

/**
 * @param {string} raw
 * @param {number} mtimeMs
 * @param {FileLockOptions} options
 * @returns {boolean}
 */
function isTokenFileDead(raw, mtimeMs, options) {
  const parsed = parseLockRecord(raw, 'json');
  if (parsed.pid !== null) {
    return !isOwnerAlive(parsed.pid, parsed.startTime, options);
  }
  const staleMs = options.tokenStaleMs ?? DEFAULT_TOKEN_STALE_MS;
  return Date.now() - mtimeMs > staleMs;
}

/**
 * @template T
 * @param {() => T} fn
 * @param {FileLockOptions} options
 * @returns {T}
 */
function withWindowsRetrySync(fn, options) {
  const platform = options.platform ?? process.platform;
  const wait = options.sleep ?? sleepSync;
  const deadline = Date.now() + (options.budgetMs ?? WIN_RETRY_BUDGET_MS);
  let delayMs = WIN_RETRY_INITIAL_MS;
  for (;;) {
    try {
      return fn();
    } catch (error) {
      const code = errorCode(error);
      const retryable = platform === 'win32' && code !== undefined && WIN_RETRYABLE_CODES.has(code);
      if (!retryable || Date.now() >= deadline) throw error;
      wait(delayMs);
      delayMs = Math.min(delayMs * 2, WIN_RETRY_MAX_MS);
    }
  }
}

/**
 * @param {string} filePath
 * @returns {void}
 */
function unlinkIgnoringEnoentSync(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
}

/**
 * @param {string} filePath
 * @param {string} content
 * @param {number} mode
 * @returns {void}
 */
function writeExclusiveSync(filePath, content, mode) {
  const fd = fs.openSync(filePath, 'wx', mode);
  try {
    fs.writeFileSync(fd, content, 'utf8');
  } catch (writeError) {
    try { fs.closeSync(fd); } catch { /* best effort */ }
    safeRemoveSync(filePath);
    throw writeError;
  }
  fs.closeSync(fd);
}

/**
 * @param {string} filePath
 * @param {string} content
 * @param {number} mode
 * @returns {Promise<void>}
 */
async function writeExclusiveAsync(filePath, content, mode) {
  const handle = await fs.promises.open(filePath, 'wx', mode);
  try {
    await handle.writeFile(content, 'utf8');
  } catch (writeError) {
    await handle.close().catch(() => { /* Preserve the original exclusive write failure if closing the handle also fails. */ });
    safeRemoveSync(filePath);
    throw writeError;
  }
  await handle.close();
}

/**
 * @param {string} filePath
 * @returns {{ raw: string, mtimeMs: number } | null}
 */
function statAndReadSync(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    const raw = fs.readFileSync(filePath, 'utf8');
    return { raw, mtimeMs: stat.mtimeMs };
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

/**
 * @param {string} filePath
 * @param {string} expectedToken
 * @param {FileLockOptions} options
 * @returns {void}
 */
function releaseTokenFileSync(filePath, expectedToken, options) {
  withWindowsRetrySync(() => {
    let current;
    try {
      current = fs.readFileSync(filePath, 'utf8');
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return;
      throw error;
    }
    const { token } = parseLockRecord(current, 'json');
    if (token === null || !constantTimeEqual(token, expectedToken)) return;
    unlinkIgnoringEnoentSync(filePath);
  }, options);
}

/**
 * Atomically retire a dead lock or token file by renaming it to a unique
 * `.retiring-<pid>-<token>` sibling with Windows retry, then unlinking it.
 * @param {string} filePath
 * @param {FileLockOptions} options
 * @returns {void}
 */
function retirePathSync(filePath, options) {
  const retiringPath = `${filePath}.retiring-${process.pid}-${randomToken(8)}`;
  try {
    renameWithRetrySync(filePath, retiringPath, {
      platform: options.platform,
      rename: options.rename,
      sleep: options.sleep,
      budgetMs: options.budgetMs,
    });
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
    return;
  }
  withWindowsRetrySync(() => unlinkIgnoringEnoentSync(retiringPath), options);
}

/**
 * @param {unknown} error
 * @param {string} platform
 * @returns {boolean}
 */
function isExclusiveContentionCode(error, platform) {
  const code = errorCode(error);
  if (code === 'EEXIST') return true;
  return platform === 'win32' && (code === 'EPERM' || code === 'EACCES');
}

/**
 * @param {string} token
 * @param {FileLockOptions} options
 * @returns {string}
 */
function buildTokenRecord(token, options) {
  const readStart = options.readProcessStartTime ?? readProcessStartTimeSync;
  return JSON.stringify({
    pid: process.pid,
    startTime: readStart(process.pid),
    createdAt: Date.now(),
    token,
  });
}

/**
 * @param {string} guardPath
 * @param {string} guardRecord
 * @param {number} depth
 * @param {FileLockOptions} options
 * @returns {boolean}
 */
function acquireGuardFileSync(guardPath, guardRecord, depth, options) {
  const platform = options.platform ?? process.platform;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeExclusiveSync(guardPath, guardRecord, 0o600);
      return true;
    } catch (error) {
      if (!isExclusiveContentionCode(error, platform)) throw error;
      if (attempt === 1 || depth >= 1) return false;
      if (!tryRetireDeadTokenFileSync(guardPath, depth + 1, options)) return false;
    }
  }
  return false;
}

/**
 * Retire a dead `.takeover` claim or `.gc` guard file under a content-addressed
 * `.gc-<sha256[0..12]>` guard, re-reading the file under the guard before
 * renaming to `.retiring-*` so a late contender can never displace a fresh live
 * claim created by an earlier winner.
 * @param {string} filePath
 * @param {number} depth
 * @param {FileLockOptions} [options]
 * @returns {boolean}
 */
function tryRetireDeadTokenFileSync(filePath, depth, options = {}) {
  let snapshot;
  try {
    snapshot = statAndReadSync(filePath);
  } catch {
    return false;
  }
  if (!snapshot) return true;
  if (!isTokenFileDead(snapshot.raw, snapshot.mtimeMs, options)) return false;
  if (depth >= MAX_GC_DEPTH) return false;

  const guardPath = `${filePath}.gc-${sha256Hex(snapshot.raw).slice(0, GC_HASH_LEN)}`;
  const guardToken = randomToken(12);
  const guardRecord = buildTokenRecord(guardToken, options);
  if (!acquireGuardFileSync(guardPath, guardRecord, depth, options)) return false;

  try {
    const current = statAndReadSync(filePath);
    if (!current) return true;
    if (current.raw !== snapshot.raw || !isTokenFileDead(current.raw, current.mtimeMs, options)) {
      return false;
    }
    retirePathSync(filePath, options);
    return true;
  } catch {
    return false;
  } finally {
    try {
      releaseTokenFileSync(guardPath, guardToken, options);
    } catch {
      // Best-effort cleanup of content-addressed guard file.
    }
  }
}

/**
 * @param {string} claimPath
 * @param {FileLockOptions} [options]
 * @returns {boolean}
 */
function tryReclaimDeadTakeoverClaimSync(claimPath, options = {}) {
  return tryRetireDeadTokenFileSync(claimPath, 0, options);
}

/**
 * @param {string} claimPath
 * @param {string} claimToken
 * @param {FileLockOptions} options
 * @returns {boolean}
 */
function acquireTakeoverClaimSync(claimPath, claimToken, options) {
  const platform = options.platform ?? process.platform;
  const claimRecord = buildTokenRecord(claimToken, options);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeExclusiveSync(claimPath, claimRecord, 0o600);
      return true;
    } catch (error) {
      if (!isExclusiveContentionCode(error, platform)) throw error;
      if (attempt === 1 || !tryReclaimDeadTakeoverClaimSync(claimPath, options)) {
        return false;
      }
    }
  }
  return false;
}

/**
 * Attempt to reclaim a stale lock at `lockPath` using a content-addressed
 * `.takeover-<sha256[0..16]>` claim, re-read verification, and atomic
 * `.retiring-*` rename with Windows retry.
 * @param {string} lockPath
 * @param {FileLockOptions} [options]
 * @returns {boolean}
 */
function tryReclaimStaleLockSync(lockPath, options = {}) {
  let snapshot;
  try {
    snapshot = statAndReadSync(lockPath);
  } catch {
    return false;
  }
  if (!snapshot) return true;
  if (!isLockRecordReclaimable(snapshot.raw, snapshot.mtimeMs, options)) {
    return false;
  }

  const claimPath = `${lockPath}.takeover-${sha256Hex(snapshot.raw).slice(0, TAKEOVER_HASH_LEN)}`;
  const claimToken = randomToken(12);
  if (!acquireTakeoverClaimSync(claimPath, claimToken, options)) {
    return false;
  }

  try {
    const current = statAndReadSync(lockPath);
    if (!current) return true;
    if (current.raw !== snapshot.raw || !isLockRecordReclaimable(current.raw, current.mtimeMs, options)) {
      return false;
    }
    retirePathSync(lockPath, options);
    return true;
  } catch {
    return false;
  } finally {
    try {
      releaseTokenFileSync(claimPath, claimToken, options);
    } catch {
      // Best-effort cleanup; claim hashes a specific dead lock record.
    }
  }
}

/**
 * @param {FileLockOptions} options
 * @returns {string}
 */
function buildLockPayload(options) {
  const format = options.format ?? 'pid';
  if (format === 'pid') {
    return `${process.pid}\n`;
  }
  const readStart = options.readProcessStartTime ?? readProcessStartTimeSync;
  return JSON.stringify({
    pid: process.pid,
    startTime: readStart(process.pid),
    createdAt: new Date().toISOString(),
  });
}

/**
 * @param {unknown} error
 * @param {string} lockPath
 * @returns {boolean}
 */
function isLockContentionSync(error, lockPath) {
  const code = errorCode(error);
  if (code === 'EEXIST') return true;
  if (code !== 'EPERM' && code !== 'EACCES') return false;
  try {
    fs.lstatSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Synchronously acquire an exclusive file lock at `lockPath`.
 * When `waitMs` is omitted or `<= 0`, retries once after reclaiming a stale lock
 * and otherwise throws an error with `code = 'EEXIST'` and `isLockAcquireError = true`.
 * @param {string} lockPath
 * @param {FileLockOptions} [options]
 * @returns {{ lockPath: string, release: () => void }}
 */
function acquireFileLockSync(lockPath, options = {}) {
  const resolvedOptions = { format: /** @type {'json'} */ ('json'), ...options };
  const mode = resolvedOptions.mode ?? 0o600;
  const platform = resolvedOptions.platform ?? process.platform;
  const waitMs = resolvedOptions.waitMs ?? 0;
  const wait = resolvedOptions.sleep ?? sleepSync;
  const deadline = Date.now() + Math.max(0, waitMs);
  const payload = buildLockPayload(resolvedOptions);

  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  let delayMs = LOCK_RETRY_INITIAL_MS;
  let unconfirmedPerm = 0;
  let reclaimAttempts = 0;

  for (;;) {
    try {
      writeExclusiveSync(lockPath, payload, mode);
      return { lockPath, release: () => safeRemoveSync(lockPath) };
    } catch (error) {
      const code = errorCode(error);
      const contention = isLockContentionSync(error, lockPath);
      if (!contention) {
        const winTransient = platform === 'win32' && (code === 'EPERM' || code === 'EACCES');
        if (!winTransient || unconfirmedPerm >= 15) throw error;
        unconfirmedPerm += 1;
      } else {
        unconfirmedPerm = 0;
        if ((waitMs > 0 || reclaimAttempts < 2) && tryReclaimStaleLockSync(lockPath, resolvedOptions)) {
          reclaimAttempts += 1;
          continue;
        }
      }
      if (waitMs <= 0 || Date.now() >= deadline) {
        const err = /** @type {NodeJS.ErrnoException & { isLockAcquireError?: boolean }} */ (
          Object.assign(new Error(`file lock busy at ${lockPath}`), { code: 'EEXIST', isLockAcquireError: true })
        );
        throw err;
      }
      wait(delayMs);
      delayMs = Math.min(delayMs * 2, LOCK_RETRY_MAX_MS);
    }
  }
}

/**
 * Asynchronously execute `operation` while holding `<targetFile>.lock`
 * (or `options.lockPath`), with bounded backoff and stale-lock reclamation.
 * @template T
 * @param {string} targetFile
 * @param {() => Promise<T>} operation
 * @param {FileLockOptions} [options]
 * @returns {Promise<T>}
 */
async function withFileLock(targetFile, operation, options = {}) {
  const resolvedOptions = { format: /** @type {'pid'} */ ('pid'), ...options };
  const lockPath = resolvedOptions.lockPath ?? `${targetFile}.lock`;
  const mode = resolvedOptions.mode ?? 0o600;
  const platform = resolvedOptions.platform ?? process.platform;
  const deadline = Date.now() + (resolvedOptions.waitMs ?? DEFAULT_LOCK_WAIT_MS);
  const payload = buildLockPayload(resolvedOptions);

  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  let delayMs = LOCK_RETRY_INITIAL_MS;
  let unconfirmedPerm = 0;

  for (;;) {
    try {
      await writeExclusiveAsync(lockPath, payload, mode);
      break;
    } catch (error) {
      const code = errorCode(error);
      if (!isLockContentionSync(error, lockPath)) {
        const winTransient = platform === 'win32' && (code === 'EPERM' || code === 'EACCES');
        if (!winTransient || unconfirmedPerm >= 15) throw error;
        unconfirmedPerm += 1;
      } else {
        unconfirmedPerm = 0;
        if (tryReclaimStaleLockSync(lockPath, resolvedOptions)) {
          continue;
        }
      }
    }
    if (Date.now() >= deadline) {
      const message = typeof resolvedOptions.timeoutMessage === 'function'
        ? resolvedOptions.timeoutMessage(lockPath)
        : `timed out waiting for writer lock at ${lockPath}`;
      const err = /** @type {NodeJS.ErrnoException} */ (new Error(message));
      err.code = 'FILE_LOCK_TIMEOUT';
      throw err;
    }
    await sleepAsync(delayMs);
    delayMs = Math.min(delayMs * 2, LOCK_RETRY_MAX_MS);
  }
  try {
    return await operation();
  } finally {
    safeRemoveSync(lockPath);
  }
}

module.exports = {
  TAKEOVER_HASH_LEN,
  GC_HASH_LEN,
  MAX_GC_DEPTH,
  acquireFileLockSync,
  withFileLock,
  tryReclaimStaleLockSync,
  tryReclaimDeadTakeoverClaimSync,
};
