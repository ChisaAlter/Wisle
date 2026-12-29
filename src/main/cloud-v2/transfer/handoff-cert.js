'use strict';

/**
 * v2 Owner-Signed `HandoffCert` & v1 `V1AuthorityReceipt` Helpers.
 *
 * Security invariants (Opus 5.6 P0-4, R2-B3):
 * - `HandoffCert` binds global cross-node `srcNodeId` and `dstNodeId` (NEVER local `TargetKey`).
 * - Enforces strict monotonicity `toGen > fromGen` (and `toGen > localGen` on destination)
 *   without requiring `+1` continuity, supporting `A -> B -> C -> A` and multi-desktop relays.
 * - Signed with Ed25519 over canonical JSON bytes; verified with constant-time digest checks.
 */

const crypto = require('node:crypto');
const {
  validateHandoffCert,
  validateV1AuthorityReceipt,
  canonicalizeOrigin,
} = require('../../../shared/env-contract/target-ref');
const { createCloudError } = require('../../crypto-envelope');

/**
 * Build deterministic signing payload bytes for a `HandoffCert`.
 * @param {Omit<import('../../../shared/env-contract/target-ref').HandoffCert, 'signature'>} body
 * @returns {Buffer}
 */
function canonicalHandoffBodyBytes(body) {
  return Buffer.from(JSON.stringify({
    entityId: body.entityId,
    entityKind: body.entityKind,
    opId: body.opId,
    fromGen: body.fromGen,
    toGen: body.toGen,
    srcNodeId: body.srcNodeId,
    dstNodeId: body.dstNodeId,
    rootDigest: body.rootDigest,
    prevCertHash: body.prevCertHash,
    issuedAtMs: body.issuedAtMs,
  }), 'utf8');
}

/**
 * Compute deterministic SHA-256 hash of a signed `HandoffCert` for chaining (`prevCertHash`).
 * @param {import('../../../shared/env-contract/target-ref').HandoffCert} cert
 * @returns {string}
 */
function hashHandoffCert(cert) {
  return crypto.createHash('sha256').update(JSON.stringify(cert), 'utf8').digest('hex');
}

/**
 * Sign a v2 `HandoffCert` using the source node's Ed25519 private key.
 * @param {Omit<import('../../../shared/env-contract/target-ref').HandoffCert, 'signature'>} input
 * @param {crypto.KeyObject | string | Buffer} privateKey
 * @returns {import('../../../shared/env-contract/target-ref').HandoffCert}
 */
function issueHandoffCert(input, privateKey) {
  if (!Number.isInteger(input.toGen) || !Number.isInteger(input.fromGen) || input.toGen <= input.fromGen) {
    throw createCloudError('HANDOFF_CERT_INVALID_GEN', `toGen (${input.toGen}) must be > fromGen (${input.fromGen})`);
  }
  const keyObj = typeof privateKey === 'string' || Buffer.isBuffer(privateKey)
    ? crypto.createPrivateKey(privateKey)
    : privateKey;
  if (keyObj.asymmetricKeyType !== 'ed25519') {
    throw createCloudError('HANDOFF_CERT_INVALID_KEY', 'HandoffCert signing key must be Ed25519');
  }
  const payload = canonicalHandoffBodyBytes(input);
  const sig = crypto.sign(null, payload, keyObj).toString('base64');
  const cert = { ...input, signature: sig };
  const checked = validateHandoffCert(cert);
  if (!checked.ok) {
    throw createCloudError('HANDOFF_CERT_INVALID', `Invalid HandoffCert: ${checked.errors.join('; ')}`);
  }
  return checked.value;
}

/**
 * Verify a v2 `HandoffCert` signature, audience `dstNodeId`, monotonic `toGen > localGen`,
 * and optional `expectedRootDigest`.
 * @param {unknown} rawCert
 * @param {object} opts
 * @param {crypto.KeyObject | string | Buffer} opts.srcPublicKey
 * @param {string} opts.expectedDstNodeId
 * @param {number} opts.currentLocalGen
 * @param {string} [opts.expectedRootDigest]
 * @param {string | null} [opts.expectedPrevCertHash]
 * @returns {import('../../../shared/env-contract/target-ref').HandoffCert}
 */
function verifyHandoffCert(rawCert, opts) {
  const checked = validateHandoffCert(rawCert);
  if (!checked.ok) {
    throw createCloudError('HANDOFF_CERT_INVALID', `HandoffCert schema invalid: ${checked.errors.join('; ')}`);
  }
  const cert = checked.value;
  if (cert.dstNodeId !== opts.expectedDstNodeId) {
    throw createCloudError(
      'HANDOFF_CERT_DST_MISMATCH',
      `HandoffCert dstNodeId "${cert.dstNodeId}" does not match expected "${opts.expectedDstNodeId}"`,
    );
  }
  if (cert.toGen <= opts.currentLocalGen) {
    throw createCloudError(
      'HANDOFF_CERT_STALE_GEN',
      `HandoffCert toGen (${cert.toGen}) must be strictly greater than localGen (${opts.currentLocalGen})`,
    );
  }
  if (opts.expectedPrevCertHash !== undefined && cert.prevCertHash !== opts.expectedPrevCertHash) {
    throw createCloudError('HANDOFF_CERT_CHAIN_MISMATCH', 'HandoffCert prevCertHash does not match expected chain');
  }
  if (opts.expectedRootDigest) {
    const a = Buffer.from(cert.rootDigest, 'utf8');
    const b = Buffer.from(opts.expectedRootDigest, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw createCloudError('HANDOFF_CERT_DIGEST_MISMATCH', 'HandoffCert rootDigest mismatch');
    }
  }

  const pubKey = typeof opts.srcPublicKey === 'string' || Buffer.isBuffer(opts.srcPublicKey)
    ? crypto.createPublicKey(opts.srcPublicKey)
    : opts.srcPublicKey;
  if (pubKey.asymmetricKeyType !== 'ed25519') {
    throw createCloudError('HANDOFF_CERT_INVALID_KEY', 'HandoffCert verify key must be Ed25519');
  }
  const sigBuf = Buffer.from(cert.signature, 'base64');
  const payload = canonicalHandoffBodyBytes({
    entityId: cert.entityId,
    entityKind: cert.entityKind,
    opId: cert.opId,
    fromGen: cert.fromGen,
    toGen: cert.toGen,
    srcNodeId: cert.srcNodeId,
    dstNodeId: cert.dstNodeId,
    rootDigest: cert.rootDigest,
    prevCertHash: cert.prevCertHash,
    issuedAtMs: cert.issuedAtMs,
  });
  if (sigBuf.length !== 64 || !crypto.verify(null, payload, pubKey, sigBuf)) {
    throw createCloudError('HANDOFF_CERT_SIGNATURE_INVALID', 'HandoffCert Ed25519 signature verification failed');
  }
  return cert;
}

/**
 * Construct and validate a v1 TLS-authenticated authority receipt.
 * @param {{ origin: string, spaceId: string, opId: string, terminalState: 'COMMITTED' | 'ABORTED', serverEpoch: number, rootDigest: string, receivedAtMs?: number }} input
 * @returns {import('../../../shared/env-contract/target-ref').V1AuthorityReceipt}
 */
function buildV1AuthorityReceipt(input) {
  const receipt = {
    kind: /** @type {'v1-tls-authority'} */ ('v1-tls-authority'),
    origin: canonicalizeOrigin(input.origin),
    spaceId: input.spaceId,
    opId: input.opId,
    terminalState: input.terminalState,
    serverEpoch: input.serverEpoch,
    rootDigest: input.rootDigest,
    receivedAtMs: input.receivedAtMs ?? Date.now(),
  };
  const checked = validateV1AuthorityReceipt(receipt);
  if (!checked.ok) {
    throw createCloudError('V1_RECEIPT_INVALID', `Invalid V1AuthorityReceipt: ${checked.errors.join('; ')}`);
  }
  return checked.value;
}

module.exports = {
  hashHandoffCert,
  issueHandoffCert,
  verifyHandoffCert,
  buildV1AuthorityReceipt,
};
