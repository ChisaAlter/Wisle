'use strict';

const fs = require('node:fs');
const path = require('node:path');
const CONTRACT = require('../../shared/execution-switch-contract.json');
const { tryGetDesktopDshHome } = require('../../shared/dsh-home');
const { atomicWriteFileSync } = require('../../shared/fs-safe');
const { createCloudError, isPlainObject } = require('./crypto-envelope');
const { sha256EqualHex } = require('./portable-bundle-jsonl');
const { findWorkspaceBinding, saveWorkspaceBinding } = require('./workspace-sync');

const STATE_FILE_REL = path.join('cloud-switches', 'state.json');
const VALID_HOST_KINDS = new Set(CONTRACT.hostKinds);
const RETRYABLE_NETWORK_CODES = new Set(['SERVER_UNREACHABLE', 'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT', 'ABORT_ERR']);
const RECEIPT_STRING_KEYS = ['operationId', 'rawSessionId', 'rootDigest', 'targetMode', 'targetInstanceId', 'cwd'];

/** @param {unknown} v @returns {Record<string, any> | null} */
const asObj = (v) => (isPlainObject(v) ? /** @type {Record<string, any>} */ (v) : null);
/** @param {unknown} value @returns {string} */
const trimStr = (value) => (typeof value === 'string' ? value.trim() : '');
/** @param {string} kind @param {string} id */
const freezeKey = (kind, id) => `${kind}:${id}`;

/** @param {unknown} err */
function isUnknownOutcomeError(err) {
  if (!err || typeof err !== 'object') return false;
  const e = /** @type {Record<string, any>} */ (err);
  if (typeof e.code === 'string' && RETRYABLE_NETWORK_CODES.has(e.code)) return true;
  if (Number.isInteger(e.status) && Number(e.status) >= 500) return true;
  return e.name === 'AbortError' || e.name === 'TimeoutError';
}

/** @param {unknown} raw @param {string} fallbackKind */
function normalizeHostDescriptor(raw, fallbackKind) {
  const obj = asObj(raw);
  const kind = typeof raw === 'string' && raw.trim() ? raw.trim() : (trimStr(obj?.kind) || fallbackKind);
  if (!VALID_HOST_KINDS.has(kind)) throw createCloudError('VALIDATION_ERROR', `Unsupported host kind: ${kind}`);
  /** @type {Record<string, string>} */
  const out = { kind };
  if (obj) { for (const k of ['hostId', 'spaceId', 'instanceId', 'deviceId']) { if (trimStr(obj[k])) out[k] = trimStr(obj[k]); } }
  return out;
}

/** @param {Record<string, any>} rcpt @param {Record<string, any>} expected @param {string} code */
function assertReceiptExpectedFields(rcpt, expected, code) {
  for (const k of ['operationId', 'rawSessionId', 'targetMode', 'targetInstanceId']) {
    if (expected[k] && rcpt[k] !== expected[k]) throw createCloudError(code, `Receipt ${k} mismatch: ${rcpt[k]}`);
  }
  if (expected.rootDigest && !sha256EqualHex(rcpt.rootDigest, expected.rootDigest)) throw createCloudError(code, 'Receipt rootDigest mismatch');
  if (expected.cwd && path.resolve(rcpt.cwd) !== path.resolve(expected.cwd)) throw createCloudError(code, `Receipt cwd mismatch: ${rcpt.cwd}`);
}

/** @param {unknown} receipt @param {{ operationId?: string, rawSessionId?: string, rootDigest?: string, targetMode?: string, targetInstanceId?: string, cwd?: string }} [expected] @returns {Record<string, any>} */
function validateVerifiedReceipt(receipt, expected = {}) {
  const code = CONTRACT.errorCodes.verificationFailed;
  const rcpt = asObj(receipt);
  if (!rcpt) throw createCloudError(code, 'Target preparation receipt must be a JSON object');
  for (const field of CONTRACT.verifiedReceiptRequiredFields) {
    if (!Object.prototype.hasOwnProperty.call(rcpt, field) || rcpt[field] === undefined || rcpt[field] === null) throw createCloudError(code, `Target receipt missing required field: ${field}`);
  }
  if (rcpt.ok !== true || rcpt.verified !== true) throw createCloudError(code, 'Target receipt must explicitly confirm ok=true and verified=true');
  for (const key of RECEIPT_STRING_KEYS) { if (!trimStr(rcpt[key])) throw createCloudError(code, `Target receipt field ${key} must be a non-empty string`); }
  assertReceiptExpectedFields(rcpt, expected, code);
  return { ...rcpt };
}

/**
 * Durable JSON state store persisted at `<dshHome>/cloud-switches/state.json`.
 * @param {() => string | null} getDshHome
 */
function createSwitchStateStore(getDshHome) {
  function resolveStateFile() {
    const raw = getDshHome();
    const dshHome = raw ? path.resolve(raw) : tryGetDesktopDshHome();
    if (!dshHome) throw createCloudError('DSH_HOME_UNAVAILABLE', 'Desktop DSH_HOME is not available');
    return { dshHome, stateFile: path.join(dshHome, STATE_FILE_REL) };
  }
  /** @returns {{ dshHome: string, stateFile: string, data: { specVersion: number, operations: Record<string, any>, freezes: Record<string, any>, workspaceBindings: Record<string, any> } }} */
  function load() {
    const { dshHome, stateFile } = resolveStateFile();
    if (!fs.existsSync(stateFile)) return { dshHome, stateFile, data: { specVersion: CONTRACT.specVersion, operations: {}, freezes: {}, workspaceBindings: {} } };
    const parsed = asObj(JSON.parse(fs.readFileSync(stateFile, 'utf8'))) || {};
    return { dshHome, stateFile, data: { specVersion: CONTRACT.specVersion, operations: asObj(parsed.operations) || {}, freezes: asObj(parsed.freezes) || {}, workspaceBindings: asObj(parsed.workspaceBindings) || {} } };
  }
  /** @param {(state: { operations: Record<string, any>, freezes: Record<string, any>, workspaceBindings: Record<string, any> }, dshHome: string) => any} mutator */
  function update(mutator) {
    const { dshHome, stateFile, data } = load();
    const result = mutator(data, dshHome);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    atomicWriteFileSync(stateFile, JSON.stringify(data, null, 2), { mode: 0o600 });
    return result;
  }
  return {
    getDshHome: () => resolveStateFile().dshHome,
    getWorkspaceBinding: (/** @type {Record<string, any>} */ keys) => findWorkspaceBinding(load().data, keys),
    saveWorkspaceBinding: (/** @type {any} */ entry) => update((d) => saveWorkspaceBinding(d, entry)),
    getOperation: (/** @type {string} */ opId) => load().data.operations[opId] || null,
    listOperations: () => Object.values(load().data.operations),
    saveOperation: (/** @type {Record<string, any>} */ rec) => update((d) => { d.operations[rec.operationId] = { ...rec }; return d.operations[rec.operationId]; }),
    patchOperation: (/** @type {string} */ opId, /** @type {Record<string, any>} */ patch) => update((d) => (d.operations[opId] ? (d.operations[opId] = { ...d.operations[opId], ...patch }) : null)),
    getFreeze: (/** @type {string} */ kind, /** @type {string} */ id) => load().data.freezes[freezeKey(kind, id)] || null,
    setFreeze: (/** @type {Record<string, any>} */ entry) => update((d) => { const k = freezeKey(entry.resourceKind, entry.resourceId); d.freezes[k] = { ...entry }; return d.freezes[k]; }),
    markFreezeRetired: (/** @type {string} */ kind, /** @type {string} */ id, /** @type {string} */ opId) => update((d) => {
      const k = freezeKey(kind, id);
      if (d.freezes[k]?.operationId === opId) d.freezes[k] = { ...d.freezes[k], retired: true };
      return d.freezes[k] || null;
    }),
    unfreezeIfAborted: (/** @type {string} */ kind, /** @type {string} */ id, /** @type {string} */ opId, /** @type {number} */ epoch) => update((d) => {
      const k = freezeKey(kind, id);
      const cur = d.freezes[k];
      if (!cur || cur.retired === true || cur.operationId !== opId || cur.sourceEpoch !== epoch) return false;
      delete d.freezes[k];
      return true;
    }),
    clearFreezeForActivatedTarget: (/** @type {string} */ kind, /** @type {string} */ id, /** @type {number | null} */ nextEpoch) => update((d) => {
      const k = freezeKey(kind, id);
      const cur = d.freezes[k];
      if (!cur || (Number.isInteger(nextEpoch) && Number(nextEpoch) <= Number(cur.sourceEpoch))) return false;
      delete d.freezes[k];
      return true;
    }),
  };
}

module.exports = {
  createSwitchStateStore,
  isUnknownOutcomeError,
  normalizeHostDescriptor,
  validateVerifiedReceipt,
};
