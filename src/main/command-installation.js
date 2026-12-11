'use strict';

/**
 * Reversible command-link ownership; operations never follow or overwrite a changed command entry.
 * Ported from vendor/deepseek-harness/apps/desktop/src/command-installation.ts with self-contained
 * atomic write and cross-process file locking so the standalone worker needs zero external deps.
 */

const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { constants } = require('node:fs');
const fsp = require('node:fs/promises');
const { basename, dirname, isAbsolute, join } = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const WINDOWS_TRANSIENT_RENAME_ERRORS = new Set(['EACCES', 'EBUSY', 'EPERM']);
const WINDOWS_RENAME_RETRY_INITIAL_MS = 20;
const WINDOWS_RENAME_RETRY_MAX_MS = 200;
const WINDOWS_RENAME_RETRY_LIMIT = 8;

const LOCK_RETRY_INITIAL_MS = 20;
const LOCK_RETRY_MAX_MS = 200;
const DEFAULT_LOCK_WAIT_MS = 2_000;

/**
 * A declined stale operation or a command entry outside this installer's ownership.
 */
class CommandInstallationError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'CommandInstallationError';
    this.code = code;
  }
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function errorCode(error) {
  return typeof /** @type {{ code?: unknown } | null} */ (error)?.code === 'string'
    ? /** @type {{ code: string }} */ (error).code
    : '';
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isTransientWindowsRenameError(error) {
  return process.platform === 'win32' && WINDOWS_TRANSIENT_RENAME_ERRORS.has(errorCode(error));
}

/**
 * @param {string} temp
 * @param {string} filename
 * @param {typeof fsp} fsImpl
 */
async function renameAtomicTemp(temp, filename, fsImpl) {
  let delay = WINDOWS_RENAME_RETRY_INITIAL_MS;
  for (let retries = 0; ; retries += 1) {
    try {
      await fsImpl.rename(temp, filename);
      return;
    } catch (error) {
      if (!isTransientWindowsRenameError(error) || retries >= WINDOWS_RENAME_RETRY_LIMIT) {
        throw error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
    delay = Math.min(delay * 2, WINDOWS_RENAME_RETRY_MAX_MS);
  }
}

/**
 * Replace `filename` with `content` atomically using an exclusive-create sibling temp file.
 * @param {string} filename
 * @param {string | Uint8Array} content
 * @param {{ mode: number, dirMode?: number }} options
 * @param {typeof fsp} [fsImpl]
 */
async function writeFileAtomic(filename, content, options, fsImpl = fsp) {
  await fsImpl.mkdir(dirname(filename), {
    recursive: true,
    ...(options.dirMode === undefined ? {} : { mode: options.dirMode }),
  });
  const temp = `${filename}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await fsImpl.writeFile(temp, content, { mode: options.mode, flag: 'wx' });
    await renameAtomicTemp(temp, filename, fsImpl);
  } catch (error) {
    await fsImpl.rm(temp, { force: true });
    throw error;
  }
}

/**
 * @param {unknown} error
 * @param {string} lockPath
 * @param {typeof fsp} fsImpl
 */
async function isLockContention(error, lockPath, fsImpl) {
  const code = errorCode(error);
  if (code === 'EEXIST') return true;
  if (code !== 'EPERM') return false;
  try {
    await fsImpl.lstat(lockPath);
    return true;
  } catch {
    return false;
  }
}

/** @param {string} record */
function holderExited(record) {
  if (!/^\d+\n$/.test(record)) return false;
  const pid = Number(record.trim());
  if (pid === 0 || pid > 0x7fffffff || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return errorCode(error) === 'ESRCH';
  }
}

/**
 * @param {string} lockPath
 * @param {typeof fsp} fsImpl
 */
async function readLockRecord(lockPath, fsImpl) {
  try {
    return await fsImpl.readFile(lockPath, 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * @param {string} lockPath
 * @param {typeof fsp} fsImpl
 */
async function takeOverExitedLock(lockPath, fsImpl) {
  const record = await readLockRecord(lockPath, fsImpl);
  if (record === undefined || !holderExited(record)) return false;
  const claim = `${lockPath}.takeover-${createHash('sha256').update(record).digest('hex').slice(0, 16)}`;
  try {
    await fsImpl.writeFile(claim, `${process.pid}\n`, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    const code = errorCode(error);
    if (code === 'EEXIST' || code === 'EPERM') return false;
    throw error;
  }
  try {
    if (await readLockRecord(lockPath, fsImpl) !== record || !holderExited(record)) return false;
    try {
      await fsImpl.rm(lockPath, { force: true });
    } catch {
      return false;
    }
    return true;
  } finally {
    await fsImpl.rm(claim, { force: true }).catch(() => undefined);
  }
}

/**
 * Hold the cross-process writer lock for `filename` around one operation.
 * @template T
 * @param {string} filename
 * @param {() => Promise<T>} operation
 * @param {{ signal?: AbortSignal, waitMs?: number }} [options]
 * @param {typeof fsp} [fsImpl]
 * @returns {Promise<T>}
 */
async function withFileLock(filename, operation, options = {}, fsImpl = fsp) {
  const lockPath = `${filename}.lock`;
  const deadline = Date.now() + (options.waitMs ?? DEFAULT_LOCK_WAIT_MS);
  let delay = LOCK_RETRY_INITIAL_MS;
  let retriedUnconfirmedPermissionError = false;
  for (;;) {
    options.signal?.throwIfAborted();
    try {
      await fsImpl.writeFile(lockPath, `${process.pid}\n`, { mode: 0o600, flag: 'wx' });
      break;
    } catch (error) {
      if (!await isLockContention(error, lockPath, fsImpl)) {
        if (process.platform !== 'win32' || errorCode(error) !== 'EPERM' || retriedUnconfirmedPermissionError) {
          throw error;
        }
        retriedUnconfirmedPermissionError = true;
      } else if (await takeOverExitedLock(lockPath, fsImpl)) {
        continue;
      }
    }
    if (Date.now() >= deadline) {
      throw new CommandInstallationError('FILE_LOCK_TIMEOUT', `Timed out waiting for command lock at ${lockPath}`);
    }
    await wait(delay, undefined, { signal: options.signal });
    delay = Math.min(delay * 2, LOCK_RETRY_MAX_MS);
  }
  try {
    options.signal?.throwIfAborted();
    return await operation();
  } finally {
    await fsImpl.rm(lockPath, { force: true });
  }
}

/** @param {unknown} value */
function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/**
 * @typedef {{
 *   destination: string,
 *   launcher: string,
 *   linkHelper?: string,
 *   fs?: typeof fsp,
 * }} FileCommandInstallation
 */

/**
 * @typedef {{ kind: 'symlink', fingerprint: string, target: string }
 *   | { kind: 'missing' | 'file' | 'unsupported', fingerprint: string }} Entry
 */

/** @typedef {{ name: string, fingerprint: string }} Backup */

/**
 * @typedef {{
 *   schemaVersion: 1,
 *   launcher: string,
 *   installedFingerprint: string,
 *   backup?: Backup,
 * }} Receipt
 */

/**
 * @typedef {{
 *   fingerprint: string,
 *   destination: string,
 *   launcher: string,
 *   kind: Entry['kind'],
 *   managed: boolean,
 *   available: boolean,
 *   target?: string,
 *   backup?: string,
 *   preservedBackup?: string,
 * }} CommandInspection
 */

/** @param {FileCommandInstallation} options */
function receiptPath(options) {
  return join(dirname(options.destination), '.dsh-desktop-command.json');
}

/** @param {FileCommandInstallation} options */
function fsOf(options) {
  return options.fs || fsp;
}

/**
 * @param {string} targetPath
 * @param {typeof fsp} fsImpl
 * @returns {Promise<Entry>}
 */
async function readEntry(targetPath, fsImpl) {
  let info;
  try {
    info = await fsImpl.lstat(targetPath, { bigint: true });
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { kind: 'missing', fingerprint: digest('missing') };
    throw error;
  }
  const fields = [info.dev, info.ino, info.mode, info.uid, info.gid, info.size, info.mtimeNs].map(String);
  if (info.isSymbolicLink()) {
    const target = await fsImpl.readlink(targetPath);
    return { kind: 'symlink', fingerprint: digest({ kind: 'symlink', fields, target }), target };
  }
  const kind = info.isFile() ? 'file' : 'unsupported';
  return { kind, fingerprint: digest({ kind, fields }) };
}

/**
 * @param {unknown} raw
 * @returns {Backup | undefined}
 */
function parseBackupRecord(raw) {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'object' || raw === null) {
    throw new CommandInstallationError('EOWNERSHIP', 'Invalid command backup record.');
  }
  const candidate = /** @type {Record<string, unknown>} */ (raw);
  const validName = typeof candidate.name === 'string' && /^\.dsh-command-backup-[a-f0-9-]{36}$/u.test(candidate.name);
  const validHash = typeof candidate.fingerprint === 'string' && /^[a-f0-9]{64}$/u.test(candidate.fingerprint);
  if (!validName || !validHash) {
    throw new CommandInstallationError('EOWNERSHIP', 'Invalid command backup record.');
  }
  return { name: /** @type {string} */ (candidate.name), fingerprint: /** @type {string} */ (candidate.fingerprint) };
}

/**
 * @param {FileCommandInstallation} options
 * @returns {Promise<Receipt | undefined>}
 */
async function readReceipt(options) {
  const fsImpl = fsOf(options);
  const path = receiptPath(options);
  let info;
  try {
    info = await fsImpl.lstat(path);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
  if (!info.isFile() || info.size > 8192) {
    throw new CommandInstallationError('EOWNERSHIP', 'Invalid command ownership record.');
  }
  /** @type {unknown} */
  let value;
  try {
    value = JSON.parse(await fsImpl.readFile(path, 'utf8'));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new CommandInstallationError('EOWNERSHIP', 'Invalid command ownership record.');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CommandInstallationError('EOWNERSHIP', 'Invalid command ownership record.');
  }
  const record = /** @type {Record<string, unknown>} */ (value);
  const validLauncher = typeof record.launcher === 'string' && isAbsolute(record.launcher);
  const validHash = typeof record.installedFingerprint === 'string' && /^[a-f0-9]{64}$/u.test(record.installedFingerprint);
  if (record.schemaVersion !== 1 || !validLauncher || !validHash) {
    throw new CommandInstallationError('EOWNERSHIP', 'Invalid command ownership record.');
  }
  const backup = parseBackupRecord(record.backup);
  return {
    schemaVersion: 1,
    launcher: /** @type {string} */ (record.launcher),
    installedFingerprint: /** @type {string} */ (record.installedFingerprint),
    ...(backup === undefined ? {} : { backup }),
  };
}

/**
 * @param {string} targetPath
 * @param {typeof fsp} fsImpl
 * @returns {Promise<boolean>}
 */
async function available(targetPath, fsImpl) {
  try {
    await fsImpl.access(targetPath, constants.X_OK);
    return (await fsImpl.stat(targetPath)).isFile();
  } catch (error) {
    if (['ENOENT', 'EACCES'].includes(errorCode(error))) return false;
    throw error;
  }
}

/**
 * @param {FileCommandInstallation} options
 */
async function readSnapshot(options) {
  const fsImpl = fsOf(options);
  const entry = await readEntry(options.destination, fsImpl);
  const receipt = await readReceipt(options);
  /** @type {CommandInspection} */
  const state = {
    fingerprint: digest({ entry: entry.fingerprint, receipt }),
    destination: options.destination,
    launcher: options.launcher,
    kind: entry.kind,
    managed: receipt !== undefined && entry.kind === 'symlink'
      && entry.target === receipt.launcher && entry.fingerprint === receipt.installedFingerprint,
    available: await available(options.destination, fsImpl),
    ...(entry.kind === 'symlink' ? { target: entry.target } : {}),
    ...(receipt?.backup === undefined ? {} : { backup: join(dirname(options.destination), receipt.backup.name) }),
  };
  return { entry, receipt, state };
}

/**
 * Read the command and receipt without changing either.
 * @param {FileCommandInstallation} options
 * @returns {Promise<CommandInspection>}
 */
async function inspectFileCommand(options) {
  return (await readSnapshot(options)).state;
}

/**
 * @param {FileCommandInstallation} options
 * @param {string} source
 * @param {string} destination
 */
async function linkEntry(options, source, destination) {
  // macOS Node link() follows symlinks; linkat preserves their identity and refuses occupied destinations.
  if (process.platform === 'darwin' && options.linkHelper) {
    await execFileAsync(options.linkHelper, [source, destination]);
  } else {
    await fsOf(options).link(source, destination);
  }
}

/**
 * @param {FileCommandInstallation} options
 * @param {string} destination
 * @param {Entry} expected
 * @returns {Promise<string | undefined>}
 */
async function withdraw(options, destination, expected) {
  const fsImpl = fsOf(options);
  if (expected.kind === 'missing') return undefined;
  if (expected.kind === 'unsupported') {
    throw new CommandInstallationError('EUNSUPPORTED', 'The command path is not a file or symbolic link.');
  }
  const path = join(dirname(destination), `.dsh-command-backup-${randomUUID()}`);
  await fsImpl.rename(destination, path);
  if ((await readEntry(path, fsImpl)).fingerprint !== expected.fingerprint) {
    try {
      await restoreEntry(options, path, destination);
    } catch (error) {
      throw new AggregateError([error], `The command changed; its entry is preserved at ${path}`, { cause: error });
    }
    throw new CommandInstallationError('ESTALE', 'The command changed after confirmation.');
  }
  return path;
}

/**
 * @param {FileCommandInstallation} options
 * @param {string} source
 * @param {string} destination
 * @param {string} [expected]
 * @returns {Promise<void>}
 */
async function restoreEntry(options, source, destination, expected) {
  const fsImpl = fsOf(options);
  const entry = await readEntry(source, fsImpl);
  if (expected !== undefined && entry.fingerprint !== expected) {
    throw new CommandInstallationError('EOWNERSHIP', 'Command backup changed.');
  }
  if (entry.kind !== 'symlink' && entry.kind !== 'file') {
    throw new CommandInstallationError('EOWNERSHIP', 'Command backup is unavailable.');
  }
  if (expected !== undefined) {
    const claimed = await withdraw(options, source, entry);
    if (claimed === undefined) {
      throw new CommandInstallationError('EOWNERSHIP', 'Command backup is unavailable.');
    }
    try {
      await restoreEntry(options, claimed, destination);
    } catch (error) {
      try {
        await restoreEntry(options, claimed, source);
      } catch (restoreError) {
        throw new AggregateError([error, restoreError], `The command backup is preserved at ${claimed}`, { cause: restoreError });
      }
      throw error;
    }
    return;
  }
  await linkEntry(options, source, destination);
  if ((await readEntry(destination, fsImpl)).fingerprint !== entry.fingerprint) {
    throw new CommandInstallationError('EOWNERSHIP', 'Command backup changed during restoration.');
  }
  await fsImpl.unlink(source);
}

/**
 * @param {FileCommandInstallation} options
 * @param {typeof fsp} fsImpl
 * @param {Entry | undefined} created
 * @param {string | undefined} moved
 * @param {Entry} entry
 * @param {unknown} error
 */
async function rollbackFailedInstall(options, fsImpl, created, moved, entry, error) {
  if (created !== undefined && (await readEntry(options.destination, fsImpl)).fingerprint === created.fingerprint) {
    const rollback = await withdraw(options, options.destination, created);
    if (rollback !== undefined) await fsImpl.unlink(rollback);
  }
  if (moved !== undefined) {
    try {
      await restoreEntry(options, moved, options.destination, entry.fingerprint);
    } catch (restoreError) {
      throw new AggregateError([error, restoreError], `The previous command is preserved at ${moved}`, { cause: restoreError });
    }
  }
}

/**
 * @param {typeof fsp} fsImpl
 * @param {string} targetPath
 */
async function unlinkIfPresent(fsImpl, targetPath) {
  try {
    await fsImpl.unlink(targetPath);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
}

/**
 * Install or repair a link, keeping the previous launcher available for removal.
 * @param {FileCommandInstallation} options
 * @param {string} expected
 * @returns {Promise<CommandInspection>}
 */
async function installFileCommand(options, expected) {
  const fsImpl = fsOf(options);
  await fsImpl.mkdir(dirname(options.destination), { recursive: true });
  return withFileLock(receiptPath(options), async () => {
    const { state, entry, receipt } = await readSnapshot(options);
    if (state.fingerprint !== expected) {
      throw new CommandInstallationError('ESTALE', 'The command changed after confirmation.');
    }
    if (!await available(options.launcher, fsImpl)) {
      throw new CommandInstallationError('ENOENT', 'The installed launcher is unavailable.');
    }
    const moved = await withdraw(options, options.destination, entry);
    const pending = join(dirname(options.destination), `.dsh-command-new-${randomUUID()}`);
    /** @type {Entry | undefined} */
    let created;
    /** @type {unknown} */
    let cleanupError;
    try {
      await fsImpl.symlink(options.launcher, pending);
      created = await readEntry(pending, fsImpl);
      await linkEntry(options, pending, options.destination);
      const backup = state.managed || moved === undefined
        ? receipt?.backup
        : { name: basename(moved), fingerprint: entry.fingerprint };
      /** @type {Receipt} */
      const next = {
        schemaVersion: 1,
        launcher: options.launcher,
        installedFingerprint: created.fingerprint,
        ...(backup === undefined ? {} : { backup }),
      };
      await writeFileAtomic(receiptPath(options), `${JSON.stringify(next)}\n`, { mode: 0o644 }, fsImpl);
    } catch (error) {
      await rollbackFailedInstall(options, fsImpl, created, moved, entry, error);
      throw error;
    } finally {
      try {
        await unlinkIfPresent(fsImpl, pending);
      } catch (err) {
        cleanupError = err;
      }
    }
    if (cleanupError !== undefined) throw cleanupError;
    if (state.managed && moved !== undefined) await fsImpl.unlink(moved);
    const result = await inspectFileCommand(options);
    const previousBackup = receipt?.backup === undefined
      ? undefined
      : join(dirname(options.destination), receipt.backup.name);
    if (previousBackup !== undefined && !state.managed && moved !== undefined
      && (await readEntry(previousBackup, fsImpl)).kind !== 'missing') {
      return { ...result, preservedBackup: previousBackup };
    }
    return result;
  }, { waitMs: 5000 }, fsImpl);
}

/**
 * Remove only a recorded Desktop link and restore its unchanged previous entry.
 * @param {FileCommandInstallation} options
 * @param {string} expected
 * @returns {Promise<CommandInspection>}
 */
async function removeFileCommand(options, expected) {
  const fsImpl = fsOf(options);
  return withFileLock(receiptPath(options), async () => {
    const { state, entry, receipt } = await readSnapshot(options);
    if (state.fingerprint !== expected) {
      throw new CommandInstallationError('ESTALE', 'The command changed after confirmation.');
    }
    if (receipt === undefined) return state;
    const backup = receipt.backup === undefined
      ? undefined
      : join(dirname(options.destination), receipt.backup.name);
    if (state.managed && backup !== undefined && receipt.backup !== undefined
      && (await readEntry(backup, fsImpl)).fingerprint !== receipt.backup.fingerprint) {
      throw new CommandInstallationError('EOWNERSHIP', 'The previous command backup changed or is missing.');
    }
    if (state.managed) {
      const removed = await withdraw(options, options.destination, entry);
      try {
        if (backup !== undefined) {
          await restoreEntry(options, backup, options.destination, receipt.backup?.fingerprint);
        }
        await fsImpl.unlink(receiptPath(options));
      } catch (error) {
        if (removed !== undefined) {
          try {
            if ((await readEntry(options.destination, fsImpl)).kind === 'missing') {
              await restoreEntry(options, removed, options.destination, entry.fingerprint);
            } else {
              await fsImpl.unlink(removed);
            }
          } catch (restoreError) {
            throw new AggregateError([error, restoreError], `The Desktop command link is preserved at ${removed}`, { cause: restoreError });
          }
        }
        throw error;
      }
      if (removed !== undefined) await fsImpl.unlink(removed);
    } else {
      // Another installer owns the current entry. Keep it and the old backup.
      await fsImpl.unlink(receiptPath(options));
    }
    const result = await inspectFileCommand(options);
    return !state.managed && backup !== undefined && (await readEntry(backup, fsImpl)).kind !== 'missing'
      ? { ...result, preservedBackup: backup }
      : result;
  }, { waitMs: 5000 }, fsImpl);
}

module.exports = {
  CommandInstallationError,
  inspectFileCommand,
  installFileCommand,
  removeFileCommand,
};
