'use strict';

/**
 * Transfer Cryptography & Cross-Platform Safe Archive Extractor.
 *
 * Implements:
 * 1. DSSE (Dead Simple Signing Envelope) + Ed25519 manifest signing & strict verification
 *    (audience `dstNodeId`, `expiresAtMs`, `fencingGeneration`, optional `rootDigest`).
 * 2. Streaming SHA-256 chunking (`256 KiB` default) producing deterministic `rootDigest`.
 * 3. X25519 + HKDF-SHA256 + AES-256-GCM E2EE envelope with canonical AAD binding and
 *    immediate key material zeroization.
 * 4. Cross-platform safe archive extraction rejecting `..`, drive letters, UNC paths,
 *    reserved Windows device names, NUL/CR/LF, symlinks/hardlinks/FIFO/devices/setuid,
 *    streaming uncompressed ceiling, and 3D zip-bomb ratio guard.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { z } = require('zod');
const { createUniqueDir, safeRemoveSync } = require('../../../shared/fs-safe');
const { createCloudError, errorCodeOf } = require('../../crypto-envelope');
const { zeroizeBuffer } = require('./keychain-vault');

const DEFAULT_PAYLOAD_TYPE = 'application/vnd.wisle.transfer-manifest+json';
const DEFAULT_CHUNK_SIZE = 256 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 100 * 1024 * 1024;
const DEFAULT_MAX_FILE_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 10000;
const DEFAULT_RATIO_MIN_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_COMPRESSION_RATIO = 50;

const RESERVED_WINDOWS_NAMES = Object.freeze(new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]));

const ALLOWED_ENTRY_TYPES = Object.freeze(new Set(['file', 'directory']));

const DsseEnvelopeSchema = z.object({
  payloadType: z.string().min(1),
  payload: z.string().min(1),
  signatures: z.array(z.object({
    keyid: z.string().min(1),
    sig: z.string().min(1),
  })).min(1),
});

const TransferManifestSchema = z.object({
  version: z.literal(1),
  opId: z.string().min(1),
  srcNodeId: z.string().min(1),
  dstNodeId: z.string().min(1),
  fencingGeneration: z.number().int().nonnegative(),
  expiresAtMs: z.number().int().positive(),
  rootDigest: z.string().regex(/^[0-9a-f]{64}$/),
  totalBytes: z.number().int().nonnegative(),
  chunks: z.array(z.object({
    index: z.number().int().nonnegative(),
    byteLength: z.number().int().nonnegative(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })),
});

const E2eeEnvelopeSchema = z.object({
  version: z.literal(1),
  alg: z.literal('X25519-HKDF-SHA256-AES-256-GCM'),
  ephemeralPublicKeyPem: z.string().min(1),
  iv: z.string().min(1),
  authTag: z.string().min(1),
  aad: z.string().min(1),
  ciphertext: z.string().min(1),
});

/**
 * @typedef {z.infer<typeof TransferManifestSchema>} TransferManifest
 * @typedef {z.infer<typeof DsseEnvelopeSchema>} DsseEnvelope
 * @typedef {z.infer<typeof E2eeEnvelopeSchema>} E2eeEnvelope
 *
 * @typedef {object} ArchiveEntryInput
 * @property {string} path
 * @property {'file' | 'directory' | 'symlink' | 'hardlink' | 'link' | 'fifo' | 'character-device' | 'block-device' | 'socket'} [type]
 * @property {number} [mode]
 * @property {number} [compressedBytes]
 * @property {Buffer | AsyncIterable<Buffer> | Iterable<Buffer>} [content]
 */

/**
 * DSSE Pre-Authentication Encoding (PAE).
 * @param {string} payloadType
 * @param {Buffer} payloadBytes
 * @returns {Buffer}
 */
function dssePae(payloadType, payloadBytes) {
  const typeBuf = Buffer.from(payloadType, 'utf8');
  return Buffer.concat([
    Buffer.from(`DSSEv1 ${typeBuf.length} `, 'utf8'),
    typeBuf,
    Buffer.from(` ${payloadBytes.length} `, 'utf8'),
    payloadBytes,
  ]);
}

/**
 * Sign a transfer manifest into a DSSE/Ed25519 envelope.
 * @param {TransferManifest} manifest
 * @param {{ privateKey: crypto.KeyObject | string | Buffer, keyId: string, payloadType?: string }} opts
 * @returns {DsseEnvelope}
 */
function signDsseManifest(manifest, opts) {
  const checked = TransferManifestSchema.safeParse(manifest);
  if (!checked.success) {
    throw createCloudError('DSSE_INVALID_MANIFEST', `Invalid transfer manifest: ${checked.error.message}`);
  }
  const payloadType = opts.payloadType || DEFAULT_PAYLOAD_TYPE;
  const payloadBytes = Buffer.from(JSON.stringify(checked.data), 'utf8');
  const pae = dssePae(payloadType, payloadBytes);
  const privKey = typeof opts.privateKey === 'string' || Buffer.isBuffer(opts.privateKey)
    ? crypto.createPrivateKey(opts.privateKey)
    : opts.privateKey;
  if (privKey.asymmetricKeyType !== 'ed25519') {
    throw createCloudError('DSSE_INVALID_KEY', 'DSSE signing key must be Ed25519');
  }
  const sig = crypto.sign(null, pae, privKey);
  return {
    payloadType,
    payload: payloadBytes.toString('base64'),
    signatures: [{ keyid: opts.keyId, sig: sig.toString('base64') }],
  };
}

/**
 * Verify a DSSE/Ed25519 transfer manifest envelope.
 * Enforces Ed25519 signature, audience `dstNodeId`, expiration `expiresAtMs`,
 * monotonic `fencingGeneration`, and optional `expectedRootDigest`.
 * @param {unknown} rawEnvelope
 * @param {{ publicKey: crypto.KeyObject | string | Buffer, expectedDstNodeId: string, minFencingGeneration: number, expectedRootDigest?: string, nowMs?: number, expectedPayloadType?: string }} opts
 * @returns {TransferManifest}
 */
function verifyDsseManifest(rawEnvelope, opts) {
  const envCheck = DsseEnvelopeSchema.safeParse(rawEnvelope);
  if (!envCheck.success) {
    throw createCloudError('DSSE_INVALID_ENVELOPE', 'DSSE envelope failed schema validation');
  }
  const env = envCheck.data;
  const expectedType = opts.expectedPayloadType || DEFAULT_PAYLOAD_TYPE;
  if (env.payloadType !== expectedType) {
    throw createCloudError('DSSE_PAYLOAD_TYPE_MISMATCH', `Unexpected DSSE payloadType: ${env.payloadType}`);
  }
  const payloadBytes = Buffer.from(env.payload, 'base64');
  const pae = dssePae(env.payloadType, payloadBytes);
  const pubKey = typeof opts.publicKey === 'string' || Buffer.isBuffer(opts.publicKey)
    ? crypto.createPublicKey(opts.publicKey)
    : opts.publicKey;
  if (pubKey.asymmetricKeyType !== 'ed25519') {
    throw createCloudError('DSSE_INVALID_KEY', 'DSSE verification key must be Ed25519');
  }

  let sigValid = false;
  for (const sigEntry of env.signatures) {
    const sigBuf = Buffer.from(sigEntry.sig, 'base64');
    if (sigBuf.length === 64 && crypto.verify(null, pae, pubKey, sigBuf)) {
      sigValid = true;
      break;
    }
  }
  if (!sigValid) {
    throw createCloudError('DSSE_SIGNATURE_INVALID', 'DSSE Ed25519 signature verification failed');
  }

  /** @type {unknown} */
  let parsedJson;
  try {
    parsedJson = JSON.parse(payloadBytes.toString('utf8'));
  } catch {
    throw createCloudError('DSSE_PAYLOAD_CORRUPT', 'DSSE payload is not valid JSON');
  }
  const manifestCheck = TransferManifestSchema.safeParse(parsedJson);
  if (!manifestCheck.success) {
    throw createCloudError('DSSE_INVALID_MANIFEST', 'DSSE manifest failed schema validation');
  }
  const manifest = manifestCheck.data;

  if (manifest.dstNodeId !== opts.expectedDstNodeId) {
    throw createCloudError(
      'DSSE_AUDIENCE_MISMATCH',
      `Manifest dstNodeId "${manifest.dstNodeId}" does not match expected "${opts.expectedDstNodeId}"`,
    );
  }
  const nowMs = opts.nowMs ?? Date.now();
  if (manifest.expiresAtMs <= nowMs) {
    throw createCloudError('DSSE_EXPIRED', 'Transfer manifest has expired');
  }
  if (manifest.fencingGeneration < opts.minFencingGeneration) {
    throw createCloudError(
      'DSSE_STALE_GENERATION',
      `Manifest fencingGeneration ${manifest.fencingGeneration} < minimum ${opts.minFencingGeneration}`,
    );
  }
  if (opts.expectedRootDigest) {
    const a = Buffer.from(manifest.rootDigest, 'utf8');
    const b = Buffer.from(opts.expectedRootDigest, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw createCloudError('DSSE_DIGEST_MISMATCH', 'Manifest rootDigest does not match computed payload digest');
    }
  }
  return manifest;
}

/**
 * Streamingly chunk a readable source and compute per-chunk SHA-256 + deterministic rootDigest.
 * @param {AsyncIterable<Buffer | Uint8Array> | Iterable<Buffer | Uint8Array>} source
 * @param {{ chunkSize?: number }} [opts]
 * @returns {Promise<{ chunks: Array<{ index: number, byteLength: number, sha256: string }>, totalBytes: number, rootDigest: string }>}
 */
async function chunkStreamSha256(source, opts = {}) {
  const chunkSize = Math.max(1024, opts.chunkSize ?? DEFAULT_CHUNK_SIZE);
  /** @type {Array<{ index: number, byteLength: number, sha256: string }>} */
  const chunks = [];
  let pending = /** @type {Buffer} */ (Buffer.alloc(0));
  let totalBytes = 0;

  const flushChunk = (/** @type {Buffer} */ buf) => {
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    chunks.push({ index: chunks.length, byteLength: buf.length, sha256 });
    totalBytes += buf.length;
  };

  for await (const raw of source) {
    const piece = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    if (piece.length === 0) continue;
    pending = pending.length === 0 ? piece : Buffer.concat([pending, piece]);
    while (pending.length >= chunkSize) {
      flushChunk(pending.subarray(0, chunkSize));
      pending = Buffer.from(pending.subarray(chunkSize));
    }
  }
  if (pending.length > 0) {
    flushChunk(pending);
  }

  const rootHash = crypto.createHash('sha256');
  for (const c of chunks) {
    rootHash.update(`${c.index}:${c.byteLength}:${c.sha256}\n`, 'utf8');
  }
  return { chunks, totalBytes, rootDigest: rootHash.digest('hex') };
}

/**
 * Canonicalize an AAD context object into deterministic UTF-8 bytes (sorted keys).
 * @param {Record<string, string | number | boolean | null>} aadContext
 * @returns {Buffer}
 */
function buildCanonicalAad(aadContext) {
  /** @type {Record<string, string | number | boolean | null>} */
  const sorted = {};
  for (const key of Object.keys(aadContext).sort()) {
    sorted[key] = aadContext[key];
  }
  return Buffer.from(JSON.stringify(sorted), 'utf8');
}

/**
 * Generate an X25519 keypair in PEM format for E2EE envelope exchange.
 * @returns {{ publicKeyPem: string, privateKeyPem: string }}
 */
function generateX25519KeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  return {
    publicKeyPem: /** @type {string} */ (publicKey.export({ type: 'spki', format: 'pem' })),
    privateKeyPem: /** @type {string} */ (privateKey.export({ type: 'pkcs8', format: 'pem' })),
  };
}

/**
 * Seal plaintext into an X25519 + HKDF-SHA256 + AES-256-GCM E2EE envelope bound to canonical AAD.
 * @param {Buffer} plaintext
 * @param {{ recipientPublicKeyPem: string, aadContext: Record<string, string | number | boolean | null> }} opts
 * @returns {E2eeEnvelope}
 */
function sealE2eeEnvelope(plaintext, opts) {
  if (!Buffer.isBuffer(plaintext)) {
    throw createCloudError('VALIDATION_ERROR', 'plaintext must be a Buffer');
  }
  const eph = crypto.generateKeyPairSync('x25519');
  const recipientPub = crypto.createPublicKey(opts.recipientPublicKeyPem);
  if (recipientPub.asymmetricKeyType !== 'x25519') {
    throw createCloudError('E2EE_INVALID_KEY', 'E2EE recipient public key must be X25519');
  }
  const aadBuf = buildCanonicalAad(opts.aadContext);
  const iv = crypto.randomBytes(12);
  const sharedSecret = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: recipientPub });
  const keyBuf = Buffer.from(crypto.hkdfSync('sha256', sharedSecret, iv, Buffer.concat([Buffer.from('wisle-e2ee-v2|'), aadBuf]), 32));
  try {
    const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv, { authTagLength: 16 });
    cipher.setAAD(aadBuf);
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return {
      version: 1,
      alg: 'X25519-HKDF-SHA256-AES-256-GCM',
      ephemeralPublicKeyPem: /** @type {string} */ (eph.publicKey.export({ type: 'spki', format: 'pem' })),
      iv: iv.toString('base64'),
      authTag: authTag.toString('base64'),
      aad: aadBuf.toString('base64'),
      ciphertext: encrypted.toString('base64'),
    };
  } finally {
    zeroizeBuffer(sharedSecret);
    zeroizeBuffer(keyBuf);
  }
}

/**
 * Decrypt and verify an X25519 + AES-256-GCM E2EE envelope against expected canonical AAD.
 * @param {unknown} rawEnvelope
 * @param {{ recipientPrivateKeyPem: string, expectedAadContext: Record<string, string | number | boolean | null> }} opts
 * @returns {Buffer}
 */
function openE2eeEnvelope(rawEnvelope, opts) {
  const envCheck = E2eeEnvelopeSchema.safeParse(rawEnvelope);
  if (!envCheck.success) {
    throw createCloudError('E2EE_INVALID_ENVELOPE', 'E2EE envelope failed schema validation');
  }
  const env = envCheck.data;
  const expectedAad = buildCanonicalAad(opts.expectedAadContext);
  const actualAad = Buffer.from(env.aad, 'base64');
  if (actualAad.length !== expectedAad.length || !crypto.timingSafeEqual(actualAad, expectedAad)) {
    throw createCloudError('E2EE_AAD_MISMATCH', 'E2EE envelope AAD does not match expected context');
  }

  const privBuf = Buffer.from(opts.recipientPrivateKeyPem, 'utf8');
  const iv = Buffer.from(env.iv, 'base64');
  const authTag = Buffer.from(env.authTag, 'base64');
  if (iv.length !== 12) {
    zeroizeBuffer(privBuf);
    throw createCloudError('E2EE_INVALID_ENVELOPE', `E2EE IV must be 12 bytes (got ${iv.length})`);
  }
  if (authTag.length !== 16) {
    zeroizeBuffer(privBuf);
    throw createCloudError('E2EE_INVALID_ENVELOPE', `E2EE authTag must be 16 bytes (got ${authTag.length})`);
  }
  const ciphertext = Buffer.from(env.ciphertext, 'base64');
  /** @type {Buffer | null} */
  let sharedSecret = null;
  /** @type {Buffer | null} */
  let keyBuf = null;
  try {
    const privKey = crypto.createPrivateKey({ key: privBuf, format: 'pem', type: 'pkcs8' });
    const ephPub = crypto.createPublicKey(env.ephemeralPublicKeyPem);
    if (privKey.asymmetricKeyType !== 'x25519' || ephPub.asymmetricKeyType !== 'x25519') {
      throw createCloudError('E2EE_INVALID_KEY', 'E2EE keys must be X25519');
    }
    sharedSecret = crypto.diffieHellman({ privateKey: privKey, publicKey: ephPub });
    keyBuf = Buffer.from(crypto.hkdfSync('sha256', sharedSecret, iv, Buffer.concat([Buffer.from('wisle-e2ee-v2|'), expectedAad]), 32));
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv, { authTagLength: 16 });
    decipher.setAAD(expectedAad);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch (err) {
    if (errorCodeOf(err).startsWith('E2EE_')) throw err;
    throw createCloudError('E2EE_DECRYPT_FAILED', 'Failed to decrypt or authenticate E2EE envelope');
  } finally {
    zeroizeBuffer(privBuf);
    zeroizeBuffer(sharedSecret);
    zeroizeBuffer(keyBuf);
  }
}

/**
 * Validate a relative archive entry path against cross-platform traversal & OS-specific attacks.
 * Rejects `..`, drive letters, UNC paths, reserved Windows names, NUL/CR/LF, and illegal chars.
 * @param {string} rawPath
 * @returns {string}
 */
function validateArchiveEntryPath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw createCloudError('ARCHIVE_UNSAFE_PATH', 'Archive entry path must be non-empty');
  }
  if (/[\x00-\x1f]/.test(rawPath)) {
    throw createCloudError('ARCHIVE_UNSAFE_PATH', 'Archive entry path contains control characters (NUL/CR/LF)');
  }
  if (/^[a-zA-Z]:/.test(rawPath) || rawPath.startsWith('\\\\') || rawPath.startsWith('//') || rawPath.startsWith('/') || rawPath.startsWith('\\')) {
    throw createCloudError('ARCHIVE_UNSAFE_PATH', `Archive entry path must be relative: ${rawPath}`);
  }
  if (/[<>:"|?*]/.test(rawPath)) {
    throw createCloudError('ARCHIVE_UNSAFE_PATH', `Archive entry path contains illegal characters: ${rawPath}`);
  }
  const segments = rawPath.split(/[\\/]+/);
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw createCloudError('ARCHIVE_PATH_TRAVERSAL', `Archive entry path contains traversal or empty segment: ${rawPath}`);
  }
  for (const seg of segments) {
    if (/[.\s]$/.test(seg)) {
      throw createCloudError('ARCHIVE_UNSAFE_PATH', `Archive segment has trailing dot or space: ${seg}`);
    }
    const baseName = seg.split('.')[0].toLowerCase();
    if (RESERVED_WINDOWS_NAMES.has(baseName)) {
      throw createCloudError('ARCHIVE_RESERVED_NAME', `Archive segment uses reserved Windows device name: ${seg}`);
    }
  }
  return segments.join('/');
}

/**
 * Verify every directory segment under `rootDir` is a real directory (no symlink traversal).
 * @param {string} rootDir
 * @param {string[]} dirSegments
 */
function ensureSafeSubdirs(rootDir, dirSegments) {
  let cursor = rootDir;
  for (const seg of dirSegments) {
    cursor = path.join(cursor, seg);
    /** @type {import('node:fs').Stats | null} */
    let stat = null;
    try {
      stat = fs.lstatSync(cursor);
    } catch (error) {
      if (errorCodeOf(error) !== 'ENOENT') throw error;
    }
    if (!stat) {
      fs.mkdirSync(cursor, { mode: 0o700 });
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw createCloudError('ARCHIVE_SYMLINK_ESCAPE', `Unsafe non-directory or symlink segment: ${cursor}`);
    }
  }
}

/**
 * Normalize an entry content source into an async iterable of Buffers.
 * @param {ArchiveEntryInput['content']} content
 * @returns {AsyncIterable<Buffer>}
 */
async function* toBufferStream(content) {
  if (!content) return;
  if (Buffer.isBuffer(content)) {
    yield content;
    return;
  }
  for await (const chunk of content) {
    yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  }
}

/**
 * Validate entry metadata and return normalized relative path segments.
 * @param {ArchiveEntryInput} entry
 * @returns {{ entryType: string, relPosix: string, segments: string[] }}
 */
function validateArchiveEntryMeta(entry) {
  const entryType = entry.type ?? 'file';
  if (typeof entryType !== 'string' || !ALLOWED_ENTRY_TYPES.has(entryType)) {
    throw createCloudError('ARCHIVE_UNSAFE_ENTRY_TYPE', `Forbidden archive entry type "${String(entryType)}" for ${entry.path}`);
  }
  if (typeof entry.mode === 'number' && (entry.mode & 0o7000) !== 0) {
    throw createCloudError('ARCHIVE_UNSAFE_MODE', `Special mode bits (setuid/setgid/sticky) forbidden for ${entry.path}`);
  }
  const relPosix = validateArchiveEntryPath(entry.path);
  return { entryType, relPosix, segments: relPosix.split('/') };
}

/**
 * Write a single archive file entry with streaming ceiling & zip-bomb ratio enforcement.
 * @param {object} ctx
 * @param {ArchiveEntryInput} ctx.entry
 * @param {string} ctx.relPosix
 * @param {string} ctx.fullTarget
 * @param {number} ctx.noFollowFlag
 * @param {{ totalBytes: number, maxTotalBytes: number, maxFileBytes: number, ratioMinBytes: number, maxCompressionRatio: number }} ctx.limits
 */
async function writeArchiveFileEntry({ entry, relPosix, fullTarget, noFollowFlag, limits }) {
  const fileMode = typeof entry.mode === 'number' ? ((entry.mode & 0o111) ? 0o700 : 0o600) : 0o600;
  const openFlags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | noFollowFlag;
  const fd = fs.openSync(fullTarget, openFlags, fileMode);
  let fileBytes = 0;
  try {
    for await (const chunk of toBufferStream(entry.content)) {
      fileBytes += chunk.length;
      limits.totalBytes += chunk.length;
      if (fileBytes > limits.maxFileBytes) {
        throw createCloudError('ARCHIVE_FILE_TOO_LARGE', `Entry "${relPosix}" exceeded max file size ${limits.maxFileBytes}`);
      }
      if (limits.totalBytes > limits.maxTotalBytes) {
        throw createCloudError('ARCHIVE_ZIP_BOMB_DETECTED', `Archive exceeded total uncompressed ceiling ${limits.maxTotalBytes}`);
      }
      const exceedsRatio = fileBytes > limits.ratioMinBytes
        && typeof entry.compressedBytes === 'number'
        && (entry.compressedBytes <= 0 || (fileBytes / entry.compressedBytes) > limits.maxCompressionRatio);
      if (exceedsRatio) {
        throw createCloudError('ARCHIVE_ZIP_BOMB_DETECTED', `Entry "${relPosix}" exceeded compression ratio guard`);
      }
      if (chunk.length > 0) {
        fs.writeSync(fd, chunk, 0, chunk.length);
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Safely extract archive entries into a freshly created exclusive staging directory
 * under `destParentDir` (or `destDir` directly if empty & safe).
 * Enforces entry-type rejection, special-bit rejection, streaming uncompressed ceiling,
 * and 3D zip-bomb compression-ratio guard. Cleans up staging dir on any abort!
 * @param {AsyncIterable<ArchiveEntryInput> | Iterable<ArchiveEntryInput>} entries
 * @param {object} opts
 * @param {string} opts.destParentDir
 * @param {number} [opts.maxTotalBytes]
 * @param {number} [opts.maxFileBytes]
 * @param {number} [opts.maxEntries]
 * @param {(created: string) => void} [opts.onAllocate]
 * @param {number} [opts.ratioMinBytes]
 * @param {number} [opts.maxCompressionRatio]
 * @returns {Promise<{ extractedDir: string, fileCount: number, totalBytes: number, files: string[] }>}
 */
async function safeExtractEntries(entries, opts) {
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const limits = {
    totalBytes: 0,
    maxTotalBytes: opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES,
    maxFileBytes: opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
    ratioMinBytes: opts.ratioMinBytes ?? DEFAULT_RATIO_MIN_BYTES,
    maxCompressionRatio: opts.maxCompressionRatio ?? DEFAULT_MAX_COMPRESSION_RATIO,
  };

  fs.mkdirSync(opts.destParentDir, { recursive: true, mode: 0o700 });
  const stagingDir = createUniqueDir(opts.destParentDir, 'extract-');
  const noFollowFlag = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;

  let entryCount = 0;
  /** @type {string[]} */
  const extractedFiles = [];
  /** @type {Set<string>} */
  const seenLowerPaths = new Set();

  try {
    opts.onAllocate?.(stagingDir);
    for await (const entry of entries) {
      entryCount += 1;
      if (entryCount > maxEntries) {
        throw createCloudError('ARCHIVE_TOO_MANY_ENTRIES', `Archive exceeded maximum ${maxEntries} entries`);
      }
      const { entryType, relPosix, segments } = validateArchiveEntryMeta(entry);
      if (entryType === 'directory') {
        ensureSafeSubdirs(stagingDir, segments);
        continue;
      }
      const lowerKey = relPosix.toLowerCase();
      if (seenLowerPaths.has(lowerKey)) {
        throw createCloudError('ARCHIVE_DUPLICATE_ENTRY', `Duplicate or case-colliding archive entry: ${relPosix}`);
      }
      seenLowerPaths.add(lowerKey);
      ensureSafeSubdirs(stagingDir, segments.slice(0, -1));
      await writeArchiveFileEntry({
        entry,
        relPosix,
        fullTarget: path.join(stagingDir, ...segments),
        noFollowFlag,
        limits,
      });
      extractedFiles.push(relPosix);
    }

    return {
      extractedDir: stagingDir,
      fileCount: extractedFiles.length,
      totalBytes: limits.totalBytes,
      files: extractedFiles,
    };
  } catch (err) {
    safeRemoveSync(stagingDir);
    throw err;
  }
}

module.exports = {
  signDsseManifest,
  verifyDsseManifest,
  chunkStreamSha256,
  generateX25519KeyPair,
  sealE2eeEnvelope,
  openE2eeEnvelope,
  validateArchiveEntryPath,
  safeExtractEntries,
};
