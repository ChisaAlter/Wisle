'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { renameWithRetrySync } = require('../shared/fs-safe');
const { parentChainIsLinkFree } = require('./import-transaction');

const WEB_PATCH = 'profiles/web/cordis.patch.yml';
const IMPORT_FILES = new Set([WEB_PATCH, 'settings.yaml', '.credentials.yaml', 'AGENTS.md', 'mcp-servers.yaml']);

/** @typedef {{ dev:number, ino:number, size:number, mtimeMs:number }} Version */
/** @typedef {{ name:string, prior:Version|null, tmp?:Version, bak?:Version }} Entry */
/** @typedef {{ id:string, phase:'staging'|'publishing'|'committed', files:Entry[] }} ConfigTxn */

/** Reject links, junction ancestors and unknown inspection state. @param {string} file */
function inspectPrivateImportFile(file) {
  const parent = path.dirname(path.resolve(file));
  if (!parentChainIsLinkFree(parent, path.parse(parent).root)) {
    throw new Error('unsafe-destination-parent-link');
  }
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
    throw new Error('unsafe-destination-file-link');
  }
  return stat;
}

/** @param {Version|null} file @returns {Version|null} */
function version(file) {
  if (!file) return null;
  const { dev, ino, size, mtimeMs } = file;
  return { dev, ino, size, mtimeMs };
}

/** @param {Version|null} a @param {Version|null|undefined} b */
function sameFile(a, b) {
  return a && b && a.dev === b.dev && a.ino === b.ino;
}

/** @param {Version|null} a @param {Version|null|undefined} b */
function unchanged(a, b) {
  return a && b ? sameFile(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs : a === b;
}

/** @param {string} file @param {Version|null} prior */
function checkDestination(file, prior) {
  if (!unchanged(inspectPrivateImportFile(file), prior)) throw new Error('import-destination-changed');
}

/** Read from the verified file even if its name changes while staging.
 * @param {string} file @param {Version} prior
 */
function readPrior(file, prior) {
  checkDestination(file, prior);
  const fd = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (stat.nlink !== 1 || !unchanged(stat, prior)) throw new Error('import-destination-changed');
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** @param {string} file @param {Version | undefined} owner */
function removeOwned(file, owner) {
  if (!owner) return;
  const current = inspectPrivateImportFile(file);
  if (!current) return;
  if (!sameFile(current, owner)) throw new Error('unsafe-destination-temp-changed');
  fs.unlinkSync(file);
}

/**
 * Create a private, exclusive inode. Record ownership before writing bytes so
 * the next launch can clean up a crash during staging without guessing by name.
 * @param {string} file @param {string | Buffer} bytes
 * @param {(owner:Version) => void} register
 */
function stage(file, bytes, register) {
  const fd = fs.openSync(file, 'wx', 0o600);
  let owner;
  try {
    owner = fs.fstatSync(fd);
    if (!sameFile(inspectPrivateImportFile(file), owner)) throw new Error('unsafe-destination-temp-changed');
    register(/** @type {Version} */ (version(owner)));
    // eslint-disable-next-line no-restricted-syntax -- private exclusive staging fd, never a live configuration path
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  const staged = version(inspectPrivateImportFile(file));
  if (!staged || !sameFile(staged, owner)) throw new Error('unsafe-destination-temp-changed');
  return staged;
}

/** Write one standalone file (also used by workspace-bundle import).
 * @param {string} file @param {string} text
 */
function writeFileAtomicPrivate(file, text) {
  const original = inspectPrivateImportFile(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  checkDestination(file, original);
  const tmp = file + '.import-tmp-' + randomUUID();
  let owned;
  try {
    const staged = stage(tmp, text, owner => { owned = owner; });
    checkDestination(file, original);
    if (!unchanged(inspectPrivateImportFile(tmp), staged)) throw new Error('unsafe-destination-temp-changed');
    renameWithRetrySync(tmp, file);
  } finally {
    removeOwned(tmp, owned);
  }
}

/** Never use a path from the journal as a destination.
 * @param {any} txn @returns {txn is ConfigTxn}
 */
function validConfigTxn(txn) {
  /** @param {any} v */
  const validVersion = v => v && [v.dev, v.ino, v.size, v.mtimeMs].every(Number.isFinite);
  return Boolean(txn && typeof txn.id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(txn.id)
    && ['staging', 'publishing', 'committed'].includes(txn.phase)
    && Array.isArray(txn.files) && txn.files.length > 0 && txn.files.length <= IMPORT_FILES.size
    && txn.files.every((/** @type {any} */ row) => row && IMPORT_FILES.has(row.name)
      && (row.prior === null || validVersion(row.prior))
      && ((txn.phase === 'staging' && row.tmp === undefined) || validVersion(row.tmp))
      && ((row.bak === undefined && (txn.phase === 'staging' || row.prior === null)) || validVersion(row.bak)))
    && new Set(txn.files.map((/** @type {Entry} */ row) => row.name)).size === txn.files.length);
}

/**
 * Repeatable after interruption. Only restore a file still holding the exact
 * published version. Never roll back a completed session or an external edit.
 * @param {string} home @param {ConfigTxn} txn
 */
function reconcileConfigFiles(home, txn) {
  if (!validConfigTxn(txn)) throw new Error('invalid-config-transaction');
  for (const row of [...txn.files].reverse()) {
    const file = path.join(home, row.name);
    const tmp = file + '.import-tmp-' + txn.id;
    const bak = file + '.import-bak-' + txn.id;
    if (txn.phase === 'publishing') {
      const current = inspectPrivateImportFile(file);
      if (unchanged(current, row.tmp)) {
        if (row.prior === null) {
          fs.unlinkSync(file);
        } else {
          if (!unchanged(inspectPrivateImportFile(bak), row.bak)) throw new Error('config-backup-changed');
          renameWithRetrySync(bak, file);
        }
      } else if (!unchanged(current, row.prior) && !unchanged(current, row.bak)) {
        throw new Error('import-destination-changed');
      }
    }
    removeOwned(tmp, row.tmp);
    removeOwned(bak, row.bak);
  }
}

/**
 * Stage the entire configuration before replacing any file. An interrupted
 * publication rolls back; after the durable commit only cleanup remains.
 * The journal contains file identities, never settings or credential values.
 * @param {string} home @param {Map<string, string>} changes
 * @param {(txn?:ConfigTxn) => void} save
 */
function publishConfigFiles(home, changes, save) {
  if (!changes.size) return;
  /** @type {ConfigTxn} */
  const txn = { id: randomUUID(), phase: 'staging', files: [] };
  for (const file of changes.keys()) {
    const name = path.relative(home, file).split(path.sep).join('/');
    if (!IMPORT_FILES.has(name) || path.join(home, name) !== file) throw new Error('invalid-config-path');
    txn.files.push({ name, prior: version(inspectPrivateImportFile(file)) });
  }
  let failure;
  try {
    for (const row of txn.files) {
      const file = path.join(home, row.name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      checkDestination(file, row.prior);
      row.tmp = stage(file + '.import-tmp-' + txn.id, /** @type {string} */ (changes.get(file)), owner => {
        row.tmp = owner;
        save(txn);
      });
      if (row.prior !== null && txn.files.length > 1) {
        row.bak = stage(file + '.import-bak-' + txn.id, readPrior(file, row.prior), owner => {
          row.bak = owner;
          save(txn);
        });
      }
    }
    // A single atomic rename needs no backup or rollback marker.
    if (txn.files.length > 1) {
      // A later stage can race an earlier destination. Until publication starts
      // only the private files need cleanup, even if a destination has changed.
      for (const row of txn.files) checkDestination(path.join(home, row.name), row.prior);
      save({ ...txn, phase: 'publishing' });
      txn.phase = 'publishing';
    }
    for (const row of txn.files) {
      const file = path.join(home, row.name);
      const tmp = file + '.import-tmp-' + txn.id;
      checkDestination(file, row.prior);
      if (!unchanged(inspectPrivateImportFile(tmp), row.tmp)) throw new Error('unsafe-destination-temp-changed');
      renameWithRetrySync(tmp, file);
    }
    if (txn.files.length > 1) {
      save({ ...txn, phase: 'committed' });
      txn.phase = 'committed';
    }
  } catch (error) {
    failure = { error };
  }
  try {
    reconcileConfigFiles(home, txn);
    save();
  } catch (error) {
    // A blocked rollback must carry its journal even when publication also failed.
    const cause = failure ? new AggregateError([failure.error, error]) : error;
    throw Object.assign(new Error('config-recovery-required', { cause }), { needsRecovery: true, configTxn: txn });
  }
  if (failure) throw failure.error;
}

module.exports = { WEB_PATCH, writeFileAtomicPrivate, inspectPrivateImportFile, publishConfigFiles, validConfigTxn, reconcileConfigFiles };
