'use strict';

const { constantTimeEqual } = require('../../shared/secret');
const {
  DEFAULT_ENVELOPE_SCHEME,
  decryptEnvelope,
  isPlainObject,
  sha256Base64Url,
} = require('./crypto-envelope');
const { parseActiveStandingGrant } = require('./trust-policy');

const TRUST_SEAL_SCHEME = DEFAULT_ENVELOPE_SCHEME;
const TRUST_MODES = new Set(['enforce', 'observe', 'off']);

/**
 * @typedef {import('./crypto-envelope').SafeStorageLike} SafeStorageLike
 * @typedef {import('./trust-policy').StandingGrantRecord} StandingGrantRecord
 * @typedef {'enforce' | 'observe' | 'off'} TrustMode
 */

/**
 * @typedef {object} LoadedTrustState
 * @property {TrustMode} mode
 * @property {TrustMode} effectiveMode
 * @property {string[]} trustedWorkspaces
 * @property {StandingGrantRecord[]} standingGrants
 * @property {boolean} initialized
 * @property {boolean} sealIntact
 * @property {boolean} tamperDetected
 * @property {boolean} keychainUnavailable
 * @property {boolean} lockedToEnforce
 * @property {boolean} canDowngrade
 * @property {boolean} canIssueStandingGrant
 * @property {string} reason
 */

/**
 * @param {string} reason
 * @param {boolean} keychainUnavailable
 * @param {boolean} tamperDetected
 * @returns {LoadedTrustState}
 */
function failClosedEnforceState(reason, keychainUnavailable, tamperDetected) {
  return {
    mode: 'enforce',
    effectiveMode: 'enforce',
    trustedWorkspaces: [],
    standingGrants: [],
    initialized: false,
    sealIntact: false,
    tamperDetected,
    keychainUnavailable,
    lockedToEnforce: true,
    canDowngrade: false,
    canIssueStandingGrant: false,
    reason,
  };
}

/**
 * Build a fresh `LoadedTrustState` from verified trust document fields,
 * re-filtering workspaces against `authority` and grants against `currentMs`.
 * @param {TrustMode} mode
 * @param {unknown[]} rawTrustedWorkspaces
 * @param {unknown[]} rawStandingGrants
 * @param {{ resolveAuthorizedCwd: (candidate: unknown) => string | null }} authority
 * @param {number} currentMs
 * @returns {LoadedTrustState}
 */
function buildLoadedTrustState(mode, rawTrustedWorkspaces, rawStandingGrants, authority, currentMs) {
  const workspaces = rawTrustedWorkspaces.filter(
    (item) => typeof item === 'string' && Boolean(authority.resolveAuthorizedCwd(item)),
  );
  const grants = rawStandingGrants
    .map((item) => parseActiveStandingGrant(item, currentMs))
    .filter((item) => item !== null);
  return {
    mode,
    effectiveMode: mode,
    trustedWorkspaces: /** @type {string[]} */ (workspaces),
    standingGrants: /** @type {StandingGrantRecord[]} */ (grants),
    initialized: true,
    sealIntact: true,
    tamperDetected: false,
    keychainUnavailable: false,
    lockedToEnforce: false,
    canDowngrade: true,
    canIssueStandingGrant: true,
    reason: 'ok',
  };
}

/**
 * Validate the sealed trust pair (`device-trust.json` + `.seal`).
 * @param {SafeStorageLike | null} storage
 * @param {string} trustText
 * @param {string} sealText
 * @returns {{ ok: true, mode: TrustMode, rawTrustedWorkspaces: unknown[], rawStandingGrants: unknown[] } | { ok: false, state: LoadedTrustState }}
 */
function verifySealedPair(storage, trustText, sealText) {
  /** @type {unknown} */
  let rawSeal;
  try {
    rawSeal = JSON.parse(sealText);
  } catch {
    return { ok: false, state: failClosedEnforceState('seal-corrupt', false, true) };
  }
  const decryptedSeal = decryptEnvelope(storage, rawSeal, TRUST_SEAL_SCHEME);
  if (!decryptedSeal.ok) {
    const keychainGone = decryptedSeal.reason === 'keychain-unavailable';
    return {
      ok: false,
      state: failClosedEnforceState(keychainGone ? 'keychain-unavailable' : 'seal-decrypt-failed', keychainGone, true),
    };
  }
  const sealObj = isPlainObject(decryptedSeal.data) ? decryptedSeal.data : null;
  if (!sealObj || typeof sealObj.digest !== 'string' || !TRUST_MODES.has(String(sealObj.mode))) {
    return { ok: false, state: failClosedEnforceState('seal-invalid-payload', false, true) };
  }
  /** @type {unknown} */
  let parsedTrust;
  try {
    parsedTrust = JSON.parse(trustText);
  } catch {
    return { ok: false, state: failClosedEnforceState('trust-corrupt', false, true) };
  }
  if (!isPlainObject(parsedTrust) || !TRUST_MODES.has(String(parsedTrust.mode))) {
    return { ok: false, state: failClosedEnforceState('trust-invalid-schema', false, true) };
  }
  if (!constantTimeEqual(sha256Base64Url(trustText), sealObj.digest)) {
    return { ok: false, state: failClosedEnforceState('digest-mismatch', false, true) };
  }
  if (sealObj.mode !== parsedTrust.mode) {
    return { ok: false, state: failClosedEnforceState('mode-conflict', false, true) };
  }
  const mode = /** @type {TrustMode} */ (parsedTrust.mode);
  const rawTrustedWorkspaces = Array.isArray(parsedTrust.trustedWorkspaces)
    ? [...parsedTrust.trustedWorkspaces]
    : [];
  const rawStandingGrants = Array.isArray(parsedTrust.standingGrants)
    ? [...parsedTrust.standingGrants]
    : [];
  return { ok: true, mode, rawTrustedWorkspaces, rawStandingGrants };
}

module.exports = {
  TRUST_MODES,
  TRUST_SEAL_SCHEME,
  failClosedEnforceState,
  buildLoadedTrustState,
  verifySealedPair,
};
