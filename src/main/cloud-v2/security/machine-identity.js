'use strict';

/**
 * Persistent Desktop Machine Identity (`mch_<32 lowercase hex>`).
 *
 * Stored atomically (`mode: 0o600`, `fsync: true`) at:
 *   `<userDataDir>/cloud-v2/machine-id.json`
 *
 * Regenerates cleanly when missing, non-regular/symlink, corrupt JSON,
 * or failing `/^mch_[0-9a-f]{32}$/`.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteFileSync } = require('../../../shared/fs-safe');
const { createCloudError } = require('../../crypto-envelope');

const MACHINE_ID_RE = /^mch_[0-9a-f]{32}$/;

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isValidMachineId(value) {
  return typeof value === 'string' && MACHINE_ID_RE.test(value);
}

/**
 * @param {string} userDataDir
 * @returns {string}
 */
function resolveMachineIdPath(userDataDir) {
  if (typeof userDataDir !== 'string' || !userDataDir.trim()) {
    throw createCloudError('VALIDATION_ERROR', 'userDataDir is required for machine identity');
  }
  return path.join(path.resolve(userDataDir), 'cloud-v2', 'machine-id.json');
}

/**
 * @param {string} filePath
 * @returns {string | null}
 */
function readExistingMachineId(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    const candidate = JSON.parse(fs.readFileSync(filePath, 'utf8'))?.machineId;
    return isValidMachineId(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

/**
 * Load the persisted `mch_<32 lowercase hex>` machine ID or atomically create one.
 * @param {string} userDataDir
 * @returns {string}
 */
function loadOrCreateMachineId(userDataDir) {
  const filePath = resolveMachineIdPath(userDataDir);
  const existing = readExistingMachineId(filePath);
  if (existing) return existing;

  const machineId = `mch_${crypto.randomBytes(16).toString('hex')}`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(filePath, `${JSON.stringify({ machineId }, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
    fsync: true,
  });
  return machineId;
}

module.exports = {
  MACHINE_ID_RE,
  isValidMachineId,
  resolveMachineIdPath,
  loadOrCreateMachineId,
};
