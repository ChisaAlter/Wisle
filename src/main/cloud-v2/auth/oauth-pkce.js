'use strict';

/**
 * OAuth 2.1 PKCE (S256) + DPoP (RFC 9449, Ed25519 `cnf.jkt`) + Refresh-Token Rotation
 * + `JWT_IN_QUERY_FORBIDDEN` URL Guard.
 *
 * Security invariants:
 * 1. PKCE strictly uses `S256` with 256-bit cryptographically random `code_verifier`.
 * 2. DPoP proofs bind every token/API request to the partition's Ed25519 device keypair
 *    via `jwk` header and RFC 7638 JWK thumbprint (`cnf.jkt`), with optional `ath` and `nonce`.
 * 3. Query strings and URL fragments NEVER carry JWTs or bearer/access/refresh tokens
 *    (`JWT_IN_QUERY_FORBIDDEN`).
 * 4. Refresh-token rotation enforces single-use token exchange over `ssrf-guard` pinnedFetch
 *    and immediately wipes the partition vault on `DEVICE_REVOKED` / `invalid_grant`.
 */

const crypto = require('node:crypto');
const { z } = require('zod');
const { createCloudError } = require('../../crypto-envelope');
const { pinnedFetch } = require('../security/ssrf-guard');
const { zeroizeBuffer } = require('../security/keychain-vault');

const FORBIDDEN_URL_TOKEN_PARAMS = Object.freeze(new Set([
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'jwt',
  'auth',
  'auth_token',
  'authorization',
  'bearer',
  'dpop',
  'data_plane_token',
  'api_key',
  'apikey',
  'session_token',
]));

const JWT_SHAPE_RE = /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/;

const RefreshTokenResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  id_token: z.string().min(1).optional(),
  token_type: z.enum(['Bearer', 'DPoP']).optional(),
  expires_in: z.number().positive().optional(),
  scope: z.string().optional(),
  cnf: z.object({
    jkt: z.string().min(1),
  }).optional(),
});

const DpopHeaderSchema = z.object({
  typ: z.literal('dpop+jwt'),
  alg: z.literal('EdDSA'),
  jwk: z.object({
    kty: z.literal('OKP'),
    crv: z.literal('Ed25519'),
    x: z.string().min(1),
  }),
});

const DpopPayloadSchema = z.object({
  jti: z.string().min(1),
  htm: z.string().min(1),
  htu: z.string().min(1),
  iat: z.number().int().nonnegative(),
  ath: z.string().min(1).optional(),
  nonce: z.string().min(1).optional(),
});

/**
 * @param {Buffer} buf
 * @returns {string}
 */
function base64UrlEncode(buf) {
  return buf.toString('base64url');
}

/**
 * Constant-time UTF-8 string comparison.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function safeEqualString(a, b) {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  try {
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
  } finally {
    zeroizeBuffer(ba);
    zeroizeBuffer(bb);
  }
}

/**
 * Assert that a URL carries NO JWTs or token parameters in query string or fragment.
 * Throws `JWT_IN_QUERY_FORBIDDEN` on violation.
 * @param {string | URL} rawUrl
 * @returns {URL}
 */
function assertNoTokenInUrl(rawUrl) {
  const parsed = rawUrl instanceof URL ? new URL(rawUrl.toString()) : new URL(String(rawUrl));
  if (parsed.search && JWT_SHAPE_RE.test(parsed.search.slice(1).trim())) {
    throw createCloudError('JWT_IN_QUERY_FORBIDDEN', 'Bare JWT is forbidden in URL query string');
  }
  for (const [key, value] of parsed.searchParams.entries()) {
    if (
      FORBIDDEN_URL_TOKEN_PARAMS.has(key.toLowerCase())
      || JWT_SHAPE_RE.test(key.trim())
      || JWT_SHAPE_RE.test(value.trim())
    ) {
      throw createCloudError(
        'JWT_IN_QUERY_FORBIDDEN',
        `Credentials/JWTs are forbidden in URL query parameter "${key}"`,
      );
    }
  }
  if (parsed.hash && parsed.hash.length > 1) {
    const rawFragment = parsed.hash.slice(1).trim();
    if (JWT_SHAPE_RE.test(rawFragment)) {
      throw createCloudError('JWT_IN_QUERY_FORBIDDEN', 'Bare JWT is forbidden in URL fragment');
    }
    const hashParams = new URLSearchParams(rawFragment);
    for (const [key, value] of hashParams.entries()) {
      if (
        FORBIDDEN_URL_TOKEN_PARAMS.has(key.toLowerCase())
        || JWT_SHAPE_RE.test(key.trim())
        || JWT_SHAPE_RE.test(value.trim())
      ) {
        throw createCloudError(
          'JWT_IN_QUERY_FORBIDDEN',
          `Credentials/JWTs are forbidden in URL fragment parameter "${key}"`,
        );
      }
    }
  }
  return parsed;
}

/**
 * Generate an OAuth 2.1 PKCE `S256` challenge bundle.
 * @returns {{ codeVerifier: string, codeChallenge: string, codeChallengeMethod: 'S256', state: string, nonce: string }}
 */
function createPkceChallenge() {
  const verifierBuf = crypto.randomBytes(32);
  const codeVerifier = base64UrlEncode(verifierBuf);
  const codeChallenge = base64UrlEncode(crypto.createHash('sha256').update(codeVerifier, 'ascii').digest());
  const state = base64UrlEncode(crypto.randomBytes(24));
  const nonce = base64UrlEncode(crypto.randomBytes(16));
  zeroizeBuffer(verifierBuf);
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: 'S256',
    state,
    nonce,
  };
}

/**
 * Build an OAuth 2.1 PKCE authorization URL.
 * @param {object} params
 * @param {string} params.authorizeEndpoint
 * @param {string} params.clientId
 * @param {string} params.redirectUri
 * @param {string} params.scope
 * @param {{ codeChallenge: string, codeChallengeMethod: 'S256', state: string, nonce?: string }} params.pkce
 * @returns {string}
 */
function buildAuthorizationUrl(params) {
  const url = assertNoTokenInUrl(params.authorizeEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', params.clientId);
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('scope', params.scope);
  url.searchParams.set('code_challenge', params.pkce.codeChallenge);
  url.searchParams.set('code_challenge_method', params.pkce.codeChallengeMethod);
  url.searchParams.set('state', params.pkce.state);
  if (params.pkce.nonce) {
    url.searchParams.set('nonce', params.pkce.nonce);
  }
  assertNoTokenInUrl(url);
  return url.toString();
}

/**
 * Export an Ed25519 public key into canonical RFC 8037 OKP JWK.
 * @param {crypto.KeyObject | string | Buffer} publicKey
 * @returns {{ kty: 'OKP', crv: 'Ed25519', x: string }}
 */
function exportEd25519PublicJwk(publicKey) {
  const keyObj = typeof publicKey === 'string' || Buffer.isBuffer(publicKey)
    ? crypto.createPublicKey(publicKey)
    : publicKey;
  if (keyObj.asymmetricKeyType !== 'ed25519') {
    throw createCloudError('DPOP_INVALID_KEY', 'DPoP requires an Ed25519 keypair');
  }
  const jwk = keyObj.export({ format: 'jwk' });
  if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string') {
    throw createCloudError('DPOP_INVALID_KEY', 'Failed to export Ed25519 public JWK');
  }
  return { kty: 'OKP', crv: 'Ed25519', x: jwk.x };
}

/**
 * Compute RFC 7638 JWK thumbprint (`cnf.jkt`) for an Ed25519 OKP JWK.
 * Canonical member order for OKP: `crv`, `kty`, `x`.
 * @param {{ kty: 'OKP', crv: 'Ed25519', x: string }} jwk
 * @returns {string}
 */
function computeJwkThumbprint(jwk) {
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x });
  return base64UrlEncode(crypto.createHash('sha256').update(canonical, 'utf8').digest());
}

/**
 * Normalize an HTTP URI for DPoP `htu` (RFC 9449 §4.2: strip query and fragment).
 * @param {string | URL} rawUrl
 * @returns {string}
 */
function normalizeDpopHtu(rawUrl) {
  const parsed = assertNoTokenInUrl(rawUrl);
  return `${parsed.origin}${parsed.pathname}`;
}

/**
 * Create a signed DPoP proof JWT (`typ: dpop+jwt`, `alg: EdDSA`) bound to the device keypair.
 * @param {object} params
 * @param {string} params.htm
 * @param {string | URL} params.htu
 * @param {crypto.KeyObject | string | Buffer} params.privateKey
 * @param {crypto.KeyObject | string | Buffer} params.publicKey
 * @param {string} [params.accessToken]
 * @param {string} [params.nonce]
 * @param {number} [params.nowSec]
 * @returns {{ proof: string, jkt: string, jti: string }}
 */
function createDpopProof(params) {
  const jwk = exportEd25519PublicJwk(params.publicKey);
  const jkt = computeJwkThumbprint(jwk);
  const htm = String(params.htm || 'GET').toUpperCase();
  const htu = normalizeDpopHtu(params.htu);
  const jti = crypto.randomUUID();
  const iat = Math.floor(params.nowSec ?? (Date.now() / 1000));

  const header = { typ: 'dpop+jwt', alg: 'EdDSA', jwk };
  /** @type {Record<string, unknown>} */
  const payload = { jti, htm, htu, iat };
  if (typeof params.accessToken === 'string' && params.accessToken.length > 0) {
    payload.ath = base64UrlEncode(crypto.createHash('sha256').update(params.accessToken, 'ascii').digest());
  }
  if (typeof params.nonce === 'string' && params.nonce.length > 0) {
    payload.nonce = params.nonce;
  }

  const encodedHeader = base64UrlEncode(Buffer.from(JSON.stringify(header), 'utf8'));
  const encodedPayload = base64UrlEncode(Buffer.from(JSON.stringify(payload), 'utf8'));
  const signingInput = Buffer.from(`${encodedHeader}.${encodedPayload}`, 'ascii');
  const privKey = typeof params.privateKey === 'string' || Buffer.isBuffer(params.privateKey)
    ? crypto.createPrivateKey(params.privateKey)
    : params.privateKey;
  const sig = crypto.sign(null, signingInput, privKey);
  return {
    proof: `${encodedHeader}.${encodedPayload}.${base64UrlEncode(sig)}`,
    jkt,
    jti,
  };
}

/**
 * Verify a DPoP proof JWT (signature, `cnf.jkt` binding, `htm`, `htu`, `ath`, clock skew).
 * @param {string} proofJwt
 * @param {object} expected
 * @param {string} expected.htm
 * @param {string | URL} expected.htu
 * @param {string} [expected.expectedJkt]
 * @param {string} [expected.accessToken]
 * @param {number} [expected.maxSkewSec]
 * @param {number} [expected.nowSec]
 * @returns {{ jkt: string, jti: string, iat: number }}
 */
function verifyDpopProof(proofJwt, expected) {
  const parts = String(proofJwt || '').split('.');
  if (parts.length !== 3) {
    throw createCloudError('DPOP_INVALID_FORMAT', 'DPoP proof must have 3 JWT segments');
  }
  const [hB64, pB64, sB64] = parts;
  /** @type {unknown} */
  let rawHeader;
  /** @type {unknown} */
  let rawPayload;
  try {
    rawHeader = JSON.parse(Buffer.from(hB64, 'base64url').toString('utf8'));
    rawPayload = JSON.parse(Buffer.from(pB64, 'base64url').toString('utf8'));
  } catch {
    throw createCloudError('DPOP_INVALID_FORMAT', 'DPoP header/payload is not valid JSON');
  }

  const headerCheck = DpopHeaderSchema.safeParse(rawHeader);
  const payloadCheck = DpopPayloadSchema.safeParse(rawPayload);
  if (!headerCheck.success || !payloadCheck.success) {
    throw createCloudError('DPOP_INVALID_CLAIMS', 'DPoP header or payload failed schema validation');
  }
  const header = headerCheck.data;
  const payload = payloadCheck.data;

  const pubKey = crypto.createPublicKey({ key: header.jwk, format: 'jwk' });
  const sigBuf = Buffer.from(sB64, 'base64url');
  const signingInput = Buffer.from(`${hB64}.${pB64}`, 'ascii');
  if (sigBuf.length !== 64 || !crypto.verify(null, signingInput, pubKey, sigBuf)) {
    throw createCloudError('DPOP_SIGNATURE_INVALID', 'DPoP EdDSA signature verification failed');
  }

  const jkt = computeJwkThumbprint(header.jwk);
  if (expected.expectedJkt && !safeEqualString(jkt, expected.expectedJkt)) {
    throw createCloudError('DPOP_THUMBPRINT_MISMATCH', 'DPoP JWK thumbprint does not match bound cnf.jkt');
  }
  if (payload.htm !== String(expected.htm).toUpperCase()) {
    throw createCloudError('DPOP_HTM_MISMATCH', `DPoP htm "${payload.htm}" does not match "${expected.htm}"`);
  }
  const normHtu = normalizeDpopHtu(expected.htu);
  if (payload.htu !== normHtu) {
    throw createCloudError('DPOP_HTU_MISMATCH', `DPoP htu "${payload.htu}" does not match "${normHtu}"`);
  }
  const maxSkew = expected.maxSkewSec ?? 60;
  const nowSec = Math.floor(expected.nowSec ?? (Date.now() / 1000));
  if (Math.abs(nowSec - payload.iat) > maxSkew) {
    throw createCloudError('DPOP_EXPIRED', 'DPoP proof iat outside allowed clock skew window');
  }
  if (expected.accessToken) {
    const expectedAth = base64UrlEncode(crypto.createHash('sha256').update(expected.accessToken, 'ascii').digest());
    if (!payload.ath || !safeEqualString(payload.ath, expectedAth)) {
      throw createCloudError('DPOP_ATH_MISMATCH', 'DPoP access token hash (ath) mismatch');
    }
  }
  return { jkt, jti: payload.jti, iat: payload.iat };
}

/**
 * Parse an OAuth token error body to detect device/session revocation.
 * @param {import('../security/ssrf-guard').PinnedResponse} res
 * @returns {{ errorCode: string, description: string }}
 */
function parseOAuthErrorBody(res) {
  try {
    const body = /** @type {Record<string, unknown>} */ (res.json());
    return {
      errorCode: typeof body?.error === 'string' ? body.error : `HTTP_${res.status}`,
      description: typeof body?.error_description === 'string' ? body.error_description : `HTTP ${res.status}`,
    };
  } catch {
    return { errorCode: `HTTP_${res.status}`, description: `HTTP ${res.status}` };
  }
}

/**
 * Execute OAuth 2.1 refresh-token rotation bound with a fresh DPoP proof.
 * - Rejects token reuse when `requireRotation !== false`.
 * - On `DEVICE_REVOKED` or `invalid_grant`, invokes `onRevoked` so caller wipes partition vault.
 * @param {object} params
 * @param {string} params.tokenEndpoint
 * @param {string} params.clientId
 * @param {string} params.currentRefreshToken
 * @param {crypto.KeyObject | string | Buffer} params.privateKey
 * @param {crypto.KeyObject | string | Buffer} params.publicKey
 * @param {string} [params.dpopNonce]
 * @param {boolean} [params.requireRotation]
 * @param {import('../security/ssrf-guard').PinnedFetchOptions} [params.fetchOptions]
 * @param {(reason: string) => void} [params.onRevoked]
 * @param {() => number} [params.now]
 * @returns {Promise<{ accessToken: string, refreshToken: string | null, idToken: string | null, tokenType: 'Bearer' | 'DPoP', expiresAtMs: number | null, dpopJkt: string, scope: string | undefined }>}
 */
async function rotateRefreshToken(params) {
  assertNoTokenInUrl(params.tokenEndpoint);
  const nowFn = typeof params.now === 'function' ? params.now : () => Date.now();
  const { proof, jkt } = createDpopProof({
    htm: 'POST',
    htu: params.tokenEndpoint,
    privateKey: params.privateKey,
    publicKey: params.publicKey,
    nonce: params.dpopNonce,
    nowSec: Math.floor(nowFn() / 1000),
  });

  const formBody = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: params.clientId,
    refresh_token: params.currentRefreshToken,
  }).toString();

  const res = await pinnedFetch(
    params.tokenEndpoint,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        DPoP: proof,
      },
      body: formBody,
    },
    params.fetchOptions,
  );

  if (!res.ok) {
    const parsedErr = parseOAuthErrorBody(res);
    if (
      parsedErr.errorCode === 'DEVICE_REVOKED'
      || parsedErr.errorCode === 'invalid_grant'
      || res.status === 401
    ) {
      params.onRevoked?.(parsedErr.errorCode);
      throw createCloudError(
        parsedErr.errorCode === 'DEVICE_REVOKED' ? 'DEVICE_REVOKED' : 'OAUTH_REFRESH_REVOKED',
        `Refresh token rejected (${parsedErr.errorCode}): ${parsedErr.description}`,
        { status: res.status },
      );
    }
    throw createCloudError(
      'OAUTH_REFRESH_FAILED',
      `Refresh token exchange failed (${parsedErr.errorCode}): ${parsedErr.description}`,
      { status: res.status },
    );
  }

  /** @type {unknown} */
  let rawJson;
  try {
    rawJson = res.json();
  } catch {
    throw createCloudError('OAUTH_RESPONSE_INVALID', 'OAuth token endpoint returned non-JSON body');
  }
  const parsed = RefreshTokenResponseSchema.safeParse(rawJson);
  if (!parsed.success) {
    throw createCloudError('OAUTH_RESPONSE_INVALID', 'OAuth token response failed schema validation');
  }
  const data = parsed.data;
  const requireRotation = params.requireRotation !== false;
  if (requireRotation) {
    if (!data.refresh_token) {
      throw createCloudError('OAUTH_ROTATION_MISSING', 'Server omitted rotated refresh_token');
    }
    if (safeEqualString(data.refresh_token, params.currentRefreshToken)) {
      throw createCloudError('OAUTH_ROTATION_REUSED', 'Server echoed identical refresh_token without rotation');
    }
  }
  if (data.cnf?.jkt && !safeEqualString(data.cnf.jkt, jkt)) {
    throw createCloudError('DPOP_THUMBPRINT_MISMATCH', 'Returned cnf.jkt does not match device DPoP key');
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? null,
    idToken: data.id_token ?? null,
    tokenType: data.token_type ?? 'DPoP',
    expiresAtMs: typeof data.expires_in === 'number' ? nowFn() + (data.expires_in * 1000) : null,
    dpopJkt: jkt,
    scope: data.scope,
  };
}

module.exports = {
  assertNoTokenInUrl,
  createPkceChallenge,
  buildAuthorizationUrl,
  exportEd25519PublicJwk,
  computeJwkThumbprint,
  createDpopProof,
  verifyDpopProof,
  rotateRefreshToken,
};
