'use strict';

/**
 * 3-Layer `wisle-bundle/v2` Streaming Pack / Unpack Pipeline.
 *
 * Layers:
 * 1. `workspace`: Git metadata + workspace diff/overlay entries + Git blob objects.
 *    Scanned via Stage 1 `secret-scanner` (`scanGitBlobs` + `scanWorkspaceEntries`):
 *    NON-MUTATING BLOCKER — any secret hit rejects transfer without mutating files
 *    or rewriting Git history!
 * 2. `session`: Session JSONL history + `throughSeq`. When exporting across trust
 *    boundaries (`redactSessionForExport: true`), redacts ONLY on the newly allocated
 *    export copy via `redactSessionJsonlForExport`, never mutating local source!
 * 3. `teammate` (optional, for `entityKind === 'bot'`): Profile, automation rules,
 *    `nextRunAt`, `claimWatermark`, `outbox`, and `automationsPaused` flag.
 *
 * Security & memory bounds:
 * - Streaming chunk size strictly bounded `<= 4 MiB` (`MAX_STREAM_CHUNK_BYTES`).
 * - Per-chunk SHA-256 + deterministic `rootDigest` via Stage 1 `chunkStreamSha256`.
 * - Ed25519 DSSE manifest signing & verification via Stage 1 `signDsseManifest` / `verifyDsseManifest`.
 */

const crypto = require('node:crypto');
const { z } = require('zod');
const { createCloudError } = require('../../crypto-envelope');
const {
  scanWorkspaceEntries,
  scanGitBlobs,
  redactSessionJsonlForExport,
} = require('../security/secret-scanner');
const {
  signDsseManifest,
  verifyDsseManifest,
  chunkStreamSha256,
} = require('../security/transfer-crypto');

const BUNDLE_FORMAT = 'wisle-bundle/v2';
const DEFAULT_STREAM_CHUNK_BYTES = 256 * 1024;
const MAX_STREAM_CHUNK_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_BUNDLE_BYTES = 50 * 1024 * 1024;
const DEFAULT_MANIFEST_TTL_MS = 10 * 60 * 1000;

const WorkspaceLayerSchema = z.object({
  isGit: z.boolean(),
  baseCommit: z.string().min(1).nullable().default(null),
  branch: z.string().min(1).nullable().default(null),
  entries: z.array(z.object({
    path: z.string().min(1),
    mode: z.number().int().nonnegative().optional(),
    contentBase64: z.string(),
  })).default([]),
});

const SessionLayerSchema = z.object({
  sessionId: z.string().min(1),
  throughSeq: z.number().int().nonnegative(),
  jsonl: z.string(),
  redacted: z.boolean().default(false),
  metadata: z.record(z.string(), z.unknown()).default({}),
});

const TeammateLayerSchema = z.object({
  botId: z.string().min(1),
  displayName: z.string().min(1).optional(),
  automationsPaused: z.boolean().default(true),
  claimWatermark: z.number().int().nonnegative().default(0),
  nextRunAtMs: z.number().int().nonnegative().nullable().default(null),
  automations: z.array(z.record(z.string(), z.unknown())).default([]),
  outbox: z.array(z.record(z.string(), z.unknown())).default([]),
  state: z.record(z.string(), z.unknown()).default({}),
});

const BundlePayloadSchema = z.object({
  format: z.literal(BUNDLE_FORMAT),
  entityKind: z.enum(['session', 'bot']),
  entityId: z.string().min(1),
  workspace: WorkspaceLayerSchema,
  session: SessionLayerSchema,
  teammate: TeammateLayerSchema.nullable().default(null),
});

/**
 * @typedef {z.infer<typeof BundlePayloadSchema>} BundleV2Payload
 *
 * @typedef {object} PackBundleInput
 * @property {string} opId
 * @property {'session' | 'bot'} entityKind
 * @property {string} entityId
 * @property {string} srcNodeId
 * @property {string} dstNodeId
 * @property {number} fencingGeneration
 * @property {{ isGit: boolean, baseCommit?: string | null, branch?: string | null, entries?: Array<{ path: string, mode?: number, content: Buffer | string }>, gitBlobs?: Array<{ oid: string, path: string, content: Buffer | string }> }} workspace
 * @property {{ sessionId: string, throughSeq: number, jsonl: string, metadata?: Record<string, unknown> }} session
 * @property {{ botId: string, displayName?: string, automationsPaused?: boolean, claimWatermark?: number, nextRunAtMs?: number | null, automations?: Array<Record<string, unknown>>, outbox?: Array<Record<string, unknown>>, state?: Record<string, unknown> } | null} [teammate]
 *
 * @typedef {object} PackBundleOptions
 * @property {crypto.KeyObject | string | Buffer} signingPrivateKey
 * @property {string} signingKeyId
 * @property {boolean} [redactSessionForExport]
 * @property {boolean} [skipSecretScan]
 * @property {number} [chunkSize]
 * @property {number} [maxBundleBytes]
 * @property {number} [expiresAtMs]
 * @property {number} [nowMs]
 */

/**
 * Slice a buffer into bounded chunks (`<= MAX_STREAM_CHUNK_BYTES`).
 * @param {Buffer} buf
 * @param {number} chunkSize
 * @returns {Buffer[]}
 */
function sliceIntoChunks(buf, chunkSize) {
  /** @type {Buffer[]} */
  const out = [];
  if (buf.length === 0) return out;
  for (let offset = 0; offset < buf.length; offset += chunkSize) {
    out.push(buf.subarray(offset, Math.min(offset + chunkSize, buf.length)));
  }
  return out;
}

/**
 * Validate chunk size stays within `[1024, MAX_STREAM_CHUNK_BYTES]`.
 * @param {number | undefined} raw
 * @returns {number}
 */
function normalizeChunkSize(raw) {
  const size = raw ?? DEFAULT_STREAM_CHUNK_BYTES;
  if (!Number.isInteger(size) || size < 1024 || size > MAX_STREAM_CHUNK_BYTES) {
    throw createCloudError(
      'BUNDLE_INVALID_CHUNK_SIZE',
      `Bundle chunkSize must be an integer between 1024 and ${MAX_STREAM_CHUNK_BYTES}`,
    );
  }
  return size;
}

/**
 * Run non-mutating Layer 1 secret scan across Git blobs and workspace entries.
 * Throws `SECRET_SCAN_BLOCKED` on any finding without mutating any input.
 * @param {PackBundleInput['workspace']} workspace
 */
function assertWorkspaceCleanOfSecrets(workspace) {
  const blobs = Array.isArray(workspace.gitBlobs) ? workspace.gitBlobs : [];
  if (blobs.length > 0) {
    const blobResult = scanGitBlobs(blobs);
    if (blobResult.blocked) {
      throw createCloudError(
        'SECRET_SCAN_BLOCKED',
        `Git blob secret scan blocked export (${blobResult.findings.length} finding(s))`,
        { reason: blobResult.reason, findings: blobResult.findings },
      );
    }
  }
  const entries = Array.isArray(workspace.entries) ? workspace.entries : [];
  if (entries.length > 0) {
    const wsResult = scanWorkspaceEntries(entries.map((e) => ({ path: e.path, content: e.content })));
    if (wsResult.blocked) {
      throw createCloudError(
        'SECRET_SCAN_BLOCKED',
        `Workspace secret scan blocked export (${wsResult.findings.length} finding(s))`,
        { reason: 'WORKSPACE_SECRET_DETECTED', findings: wsResult.findings },
      );
    }
  }
}

/**
 * Pack a 3-layer `wisle-bundle/v2` payload with non-mutating secret scanning,
 * non-destructive export-copy session redaction, bounded `<= 4 MiB` streaming chunks,
 * streaming SHA-256 digesting, and Ed25519 DSSE manifest signing.
 * @param {PackBundleInput} input
 * @param {PackBundleOptions} opts
 */
async function packBundleV2(input, opts) {
  const chunkSize = normalizeChunkSize(opts.chunkSize);
  const maxBundleBytes = opts.maxBundleBytes ?? DEFAULT_MAX_BUNDLE_BYTES;
  const nowMs = opts.nowMs ?? Date.now();
  const expiresAtMs = opts.expiresAtMs ?? (nowMs + DEFAULT_MANIFEST_TTL_MS);

  if (opts.skipSecretScan !== true) {
    assertWorkspaceCleanOfSecrets(input.workspace);
  }

  let sessionJsonl = String(input.session.jsonl ?? '');
  let redactionReport = { redactionCount: 0, findings: /** @type {import('../security/secret-scanner').SecretFinding[]} */ ([]) };
  let redacted = false;
  if (opts.redactSessionForExport === true) {
    const res = redactSessionJsonlForExport(sessionJsonl);
    sessionJsonl = res.redactedText;
    redactionReport = { redactionCount: res.redactionCount, findings: res.findings };
    redacted = res.redactionCount > 0;
  }

  const encodedEntries = (input.workspace.entries || []).map((entry) => {
    const buf = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(String(entry.content ?? ''), 'utf8');
    return {
      path: entry.path,
      ...(typeof entry.mode === 'number' ? { mode: entry.mode } : {}),
      contentBase64: buf.toString('base64'),
    };
  });

  const teammateLayer = input.entityKind === 'bot' && input.teammate
    ? {
      botId: input.teammate.botId,
      ...(input.teammate.displayName ? { displayName: input.teammate.displayName } : {}),
      automationsPaused: input.teammate.automationsPaused !== false,
      claimWatermark: input.teammate.claimWatermark ?? 0,
      nextRunAtMs: input.teammate.nextRunAtMs ?? null,
      automations: input.teammate.automations ?? [],
      outbox: input.teammate.outbox ?? [],
      state: input.teammate.state ?? {},
    }
    : null;

  /** @type {BundleV2Payload} */
  const payload = BundlePayloadSchema.parse({
    format: BUNDLE_FORMAT,
    entityKind: input.entityKind,
    entityId: input.entityId,
    workspace: {
      isGit: Boolean(input.workspace.isGit),
      baseCommit: input.workspace.baseCommit ?? null,
      branch: input.workspace.branch ?? null,
      entries: encodedEntries,
    },
    session: {
      sessionId: input.session.sessionId,
      throughSeq: input.session.throughSeq,
      jsonl: sessionJsonl,
      redacted,
      metadata: input.session.metadata ?? {},
    },
    teammate: teammateLayer,
  });

  const serialized = Buffer.from(JSON.stringify(payload), 'utf8');
  if (serialized.length > maxBundleBytes) {
    throw createCloudError(
      'BUNDLE_TOO_LARGE',
      `Serialized bundle (${serialized.length} bytes) exceeds maxBundleBytes (${maxBundleBytes})`,
      { totalBytes: serialized.length, maxBundleBytes },
    );
  }

  const chunkBuffers = sliceIntoChunks(serialized, chunkSize);
  const digestInfo = await chunkStreamSha256(chunkBuffers, { chunkSize });

  /** @type {import('../security/transfer-crypto').TransferManifest} */
  const manifest = {
    version: 1,
    opId: input.opId,
    srcNodeId: input.srcNodeId,
    dstNodeId: input.dstNodeId,
    fencingGeneration: input.fencingGeneration,
    expiresAtMs,
    rootDigest: digestInfo.rootDigest,
    totalBytes: digestInfo.totalBytes,
    chunks: digestInfo.chunks,
  };

  const dsseEnvelope = signDsseManifest(manifest, {
    privateKey: opts.signingPrivateKey,
    keyId: opts.signingKeyId,
  });

  /** @returns {AsyncGenerator<Buffer>} */
  async function* streamChunks() {
    for (const chunk of chunkBuffers) {
      yield chunk;
    }
  }

  return {
    format: BUNDLE_FORMAT,
    manifest,
    dsseEnvelope,
    rootDigest: digestInfo.rootDigest,
    totalBytes: digestInfo.totalBytes,
    chunkCount: chunkBuffers.length,
    chunks: chunkBuffers,
    redactionReport,
    streamChunks,
  };
}

/**
 * Streamingly verify and unpack a `wisle-bundle/v2` chunk stream + DSSE envelope.
 * Rejects chunks exceeding `MAX_STREAM_CHUNK_BYTES`, digest mismatches, invalid
 * Ed25519 DSSE signatures, stale fencing generations, audience mismatch, or expired manifests.
 * @param {{ dsseEnvelope: unknown, chunks: AsyncIterable<Buffer | Uint8Array> | Iterable<Buffer | Uint8Array> }} bundle
 * @param {object} opts
 * @param {crypto.KeyObject | string | Buffer} opts.verifyPublicKey
 * @param {string} opts.expectedDstNodeId
 * @param {number} opts.minFencingGeneration
 * @param {number} [opts.maxBundleBytes]
 * @param {number} [opts.chunkSize]
 * @param {number} [opts.nowMs]
 */
async function unpackBundleV2(bundle, opts) {
  const maxBundleBytes = opts.maxBundleBytes ?? DEFAULT_MAX_BUNDLE_BYTES;
  /** @type {Buffer[]} */
  const received = [];
  let totalBytes = 0;

  for await (const raw of bundle.chunks) {
    const piece = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    if (piece.length > MAX_STREAM_CHUNK_BYTES) {
      throw createCloudError(
        'BUNDLE_CHUNK_TOO_LARGE',
        `Incoming chunk (${piece.length} bytes) exceeds ${MAX_STREAM_CHUNK_BYTES} ceiling`,
      );
    }
    totalBytes += piece.length;
    if (totalBytes > maxBundleBytes) {
      throw createCloudError(
        'BUNDLE_TOO_LARGE',
        `Incoming bundle exceeds maxBundleBytes (${maxBundleBytes})`,
      );
    }
    received.push(piece);
  }

  // Recompute chunk digests using the manifest's declared chunking or caller chunkSize
  const firstVerified = verifyDsseManifest(bundle.dsseEnvelope, {
    publicKey: opts.verifyPublicKey,
    expectedDstNodeId: opts.expectedDstNodeId,
    minFencingGeneration: opts.minFencingGeneration,
    nowMs: opts.nowMs,
  });

  const chunkSize = firstVerified.chunks.length > 0 && firstVerified.chunks[0].byteLength >= 1024
    ? firstVerified.chunks[0].byteLength
    : (opts.chunkSize ?? DEFAULT_STREAM_CHUNK_BYTES);
  const recomputed = await chunkStreamSha256(received, { chunkSize });

  const manifest = verifyDsseManifest(bundle.dsseEnvelope, {
    publicKey: opts.verifyPublicKey,
    expectedDstNodeId: opts.expectedDstNodeId,
    minFencingGeneration: opts.minFencingGeneration,
    expectedRootDigest: recomputed.rootDigest,
    nowMs: opts.nowMs,
  });

  const fullBuf = Buffer.concat(received);
  /** @type {unknown} */
  let parsedJson;
  try {
    parsedJson = JSON.parse(fullBuf.toString('utf8'));
  } catch {
    throw createCloudError('BUNDLE_CORRUPT_PAYLOAD', 'Verified bundle payload is not valid JSON');
  }

  const checked = BundlePayloadSchema.safeParse(parsedJson);
  if (!checked.success) {
    throw createCloudError('BUNDLE_SCHEMA_INVALID', `Bundle payload schema invalid: ${checked.error.message}`);
  }

  const payload = checked.data;
  const decodedWorkspaceEntries = payload.workspace.entries.map((entry) => ({
    path: entry.path,
    ...(typeof entry.mode === 'number' ? { mode: entry.mode } : {}),
    content: Buffer.from(entry.contentBase64, 'base64'),
  }));

  return {
    manifest,
    payload,
    workspaceEntries: decodedWorkspaceEntries,
    rootDigest: recomputed.rootDigest,
    totalBytes: recomputed.totalBytes,
  };
}

module.exports = {
  BUNDLE_FORMAT,
  DEFAULT_STREAM_CHUNK_BYTES,
  MAX_STREAM_CHUNK_BYTES,
  DEFAULT_MAX_BUNDLE_BYTES,
  packBundleV2,
  unpackBundleV2,
};
