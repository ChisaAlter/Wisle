'use strict';

/**
 * Daemon Authoritative Placement Bridge (P1-11, Stage 4 + Stage 4.5).
 *
 * Architectural invariants:
 * 1. Electron main process NEVER opens or writes `bots.db` or session SQLite DBs.
 * 2. The main-only 256-bit `placementToken` and random `bootEpoch` are passed to
 *    the local Harness daemon exclusively via a ONE-SHOT stdin / inherited FD
 *    handshake frame (`performOneShotHandshake`), NEVER via `process.env` or `argv`.
 * 3. Every placement mutation (`freezeEntity`, `commitPlacement`, `retireLease`,
 *    `forkEntity`, `exportEntitySnapshot`, `importShadowSnapshot`,
 *    `importMigrationManifest`) goes through this bridge with `opId` idempotency
 *    and fails CLOSED when the daemon is unreachable (`DAEMON_PLACEMENT_UNAVAILABLE`).
 */

const crypto = require('node:crypto');
const { z } = require('zod');
const { constantTimeEqual } = require('../../shared/secret');
const { createCloudError, errorCodeOf } = require('../crypto-envelope');
const { zeroizeBuffer } = require('./security/keychain-vault');
const { pinnedFetch } = require('./security/ssrf-guard');

const HANDSHAKE_FRAME_TYPE = 'wisle-placement-handshake';
const HANDSHAKE_VERSION = 1;
const DEFAULT_RPC_TIMEOUT_MS = 5000;
const DEFAULT_MAX_RETRIES = 2;

const FreezeEntityRequestSchema = z.object({
  opId: z.string().min(1),
  entityId: z.string().min(1),
  entityKind: z.enum(['session', 'bot']),
  targetKey: z.string().min(1).optional(),
  drainTimeoutMs: z.number().int().positive().optional(),
});

const CommitPlacementRequestSchema = z.object({
  opId: z.string().min(1),
  entityId: z.string().min(1),
  entityKind: z.enum(['session', 'bot']),
  state: z.enum(['ACTIVE', 'DRAINING', 'FROZEN', 'HANDED_OFF', 'REMOTE_OWNED', 'ARCHIVED_FORK']),
  localGen: z.number().int().nonnegative(),
  serverEpoch: z.number().int().nonnegative().nullable().optional(),
  ownerNodeId: z.string().min(1),
  targetKey: z.string().min(1),
  handoffCert: z.record(z.string(), z.unknown()).nullable().optional(),
  v1Receipt: z.record(z.string(), z.unknown()).nullable().optional(),
  localShadowActivate: z.boolean().optional(),
  rawSessionId: z.string().min(1).optional(),
  frozenSnapshotDigest: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
});

const RetireLeaseRequestSchema = z.object({
  opId: z.string().min(1),
  entityId: z.string().min(1),
  entityKind: z.enum(['session', 'bot']),
  reason: z.string().min(1),
  unfreeze: z.boolean().optional(),
  abortShadow: z.boolean().optional(),
});

const ForkEntityRequestSchema = z.object({
  opId: z.string().min(1),
  sourceEntityId: z.string().min(1),
  entityKind: z.enum(['session', 'bot']),
  newEntityId: z.string().min(1),
  forkedFrom: z.object({
    entityId: z.string().min(1),
    opId: z.string().min(1),
    atGen: z.number().int().nonnegative(),
  }),
  automationsPaused: z.boolean(),
  displayName: z.string().min(1).optional(),
  snapshotDigest: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
  snapshot: z.record(z.string(), z.unknown()).nullable().optional(),
});

const ExportEntitySnapshotRequestSchema = z.object({
  opId: z.string().min(1),
  entityId: z.string().min(1),
  entityKind: z.enum(['session', 'bot']),
  includeAutomations: z.boolean().optional(),
});

const ImportShadowSnapshotRequestSchema = z.object({
  opId: z.string().min(1),
  entityId: z.string().min(1),
  entityKind: z.enum(['session', 'bot']),
  targetKey: z.string().min(1),
  rootDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  worktreePath: z.string().min(1).nullable().optional(),
  bundle: z.record(z.string(), z.unknown()),
  rawSessionId: z.string().min(1).optional(),
  targetInstanceId: z.string().min(1).optional(),
  workspaceDigest: z.string().optional(),
  returnFrom: z.object({
    opId: z.string().min(1),
    entityId: z.string().min(1),
    snapshotDigest: z.string().regex(/^[0-9a-f]{64}$/),
  }).optional(),
});

const ImportMigrationManifestRequestSchema = z.object({
  idempotencyKey: z.string().min(1),
  manifestSha256: z.string().regex(/^[0-9a-f]{64}$/),
  manifest: z.record(z.string(), z.unknown()),
  dispositions: z.array(z.record(z.string(), z.unknown())),
  backupDir: z.string().min(1).nullable(),
});

/**
 * @typedef {(method: string, params: Record<string, unknown>, authHeaders: Record<string, string>, signal?: AbortSignal) => Promise<Record<string, unknown>>} DaemonRpcTransport
 *
 * @typedef {object} DaemonPlacementBridgeOptions
 * @property {() => string | null} [getBaseUrl]
 * @property {() => string} [getCookie]
 * @property {string} [baseUrl]
 * @property {DaemonRpcTransport} [rpcTransport]
 * @property {number} [timeoutMs]
 * @property {number} [maxRetries]
 * @property {string} [bootEpoch]
 * @property {Buffer | string} [placementToken]
 * @property {(line: string, category?: string) => void} [log]
 */

/**
 * Build a verifier for the Harness daemon side that validates the main-only
 * `X-Wisle-Placement-Token` and `X-Wisle-Boot-Epoch` headers via constant-time
 * comparison. Explicitly rejects requests bearing only owner session cookies.
 * @param {{ bootEpoch: string, placementToken: string }} credentials
 */
function createPlacementTokenVerifier(credentials) {
  const expectedToken = String(credentials.placementToken || '');
  const expectedEpoch = String(credentials.bootEpoch || '');
  if (expectedToken.length < 32 || !expectedEpoch) {
    throw createCloudError('PLACEMENT_HANDSHAKE_INVALID', 'Placement credentials must contain a 256-bit token and bootEpoch');
  }

  /**
   * Verify incoming HTTP headers from a placement RPC request.
   * @param {Record<string, string | string[] | undefined>} headers
   * @returns {{ ok: true } | { ok: false, reason: string }}
   */
  function verifyHeaders(headers) {
    const rawToken = headers['x-wisle-placement-token'] ?? headers['X-Wisle-Placement-Token'];
    const rawEpoch = headers['x-wisle-boot-epoch'] ?? headers['X-Wisle-Boot-Epoch'];
    const token = Array.isArray(rawToken) ? rawToken[0] : (rawToken || '');
    const epoch = Array.isArray(rawEpoch) ? rawEpoch[0] : (rawEpoch || '');
    if (!token || !epoch) {
      return { ok: false, reason: 'MISSING_PLACEMENT_CAPABILITY_HEADERS' };
    }
    if (!constantTimeEqual(token, expectedToken) || !constantTimeEqual(epoch, expectedEpoch)) {
      return { ok: false, reason: 'INVALID_PLACEMENT_CAPABILITY_TOKEN' };
    }
    return { ok: true };
  }

  return { verifyHeaders };
}

/**
 * Parse a single NDJSON one-shot handshake line read by the Harness daemon from
 * stdin or inherited FD.
 * @param {string} rawLine
 * @returns {{ bootEpoch: string, placementToken: string }}
 */
function parseOneShotHandshakeFrame(rawLine) {
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(String(rawLine || '').trim());
  } catch {
    throw createCloudError('PLACEMENT_HANDSHAKE_INVALID', 'Handshake frame is not valid JSON');
  }
  const schema = z.object({
    type: z.literal(HANDSHAKE_FRAME_TYPE),
    version: z.literal(HANDSHAKE_VERSION),
    bootEpoch: z.string().min(8),
    placementToken: z.string().regex(/^[0-9a-f]{64}$/),
  });
  const res = schema.safeParse(parsed);
  if (!res.success) {
    throw createCloudError('PLACEMENT_HANDSHAKE_INVALID', `Invalid handshake frame: ${res.error.message}`);
  }
  return { bootEpoch: res.data.bootEpoch, placementToken: res.data.placementToken };
}

/**
 * Create the main-process authoritative placement bridge to the Harness daemon.
 * @param {DaemonPlacementBridgeOptions} [options]
 */
function createDaemonPlacementBridge(options = {}) {
  let bootEpoch = options.bootEpoch || crypto.randomUUID();
  let tokenBuf = options.placementToken
    ? (Buffer.isBuffer(options.placementToken)
      ? Buffer.from(options.placementToken)
      : Buffer.from(String(options.placementToken), 'utf8'))
    : Buffer.from(crypto.randomBytes(32).toString('hex'), 'utf8');
  let disposed = false;
  let handshakeCompleted = false;

  const timeoutMs = options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;

  function assertNotDisposed() {
    if (disposed || tokenBuf.length === 0) {
      throw createCloudError('DAEMON_PLACEMENT_DISPOSED', 'DaemonPlacementBridge has been disposed');
    }
  }

  function handshakeFrame() {
    return JSON.stringify({ type: HANDSHAKE_FRAME_TYPE, version: HANDSHAKE_VERSION,
      bootEpoch, placementToken: tokenBuf.toString('utf8') });
  }

  /** Only the owned Desktop Host receives this frame over its private boot IPC. */
  function beginHostHandshake() {
    assertNotDisposed();
    zeroizeBuffer(tokenBuf);
    tokenBuf = Buffer.from(crypto.randomBytes(32).toString('hex'));
    bootEpoch = crypto.randomUUID();
    handshakeCompleted = false;
    return handshakeFrame();
  }

  /**
   * Deliver `{ bootEpoch, placementToken }` to the Harness daemon over a ONE-SHOT
   * writable pipe (stdin or inherited POSIX FD) and immediately close the channel.
   * Guarantees the capability token is NEVER placed in `process.env` or `process.argv`.
   * @param {{ write: (chunk: string | Buffer, cb?: (err?: Error | null) => void) => boolean, end: (cb?: () => void) => void }} writable
   * @returns {Promise<{ bootEpoch: string, handshakeSent: true }>}
   */
  async function performOneShotHandshake(writable) {
    assertNotDisposed();
    if (!writable || typeof writable.write !== 'function' || typeof writable.end !== 'function') {
      throw createCloudError('PLACEMENT_HANDSHAKE_INVALID', 'One-shot handshake requires a writable pipe/FD stream');
    }
    const frameBuf = Buffer.from(handshakeFrame() + '\n', 'utf8');
    const payloadCopy = Buffer.from(frameBuf);
    try {
      await new Promise((resolve, reject) => {
        writable.write(payloadCopy, (err) => {
          if (err) reject(err);
          else writable.end(() => resolve(undefined));
        });
      });
      handshakeCompleted = true;
      return { bootEpoch, handshakeSent: true };
    } finally {
      zeroizeBuffer(frameBuf);
      zeroizeBuffer(payloadCopy);
    }
  }

  /**
   * Build authentication headers for a single RPC call.
   * @returns {Record<string, string>}
   */
  function buildCapabilityHeaders() {
    assertNotDisposed();
    return {
      'X-Wisle-Placement-Token': tokenBuf.toString('utf8'),
      'X-Wisle-Boot-Epoch': bootEpoch,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
  }

  const rejectionCodes = new Set([
    'SESSION_BUSY', 'SESSION_EMPTY', 'MANAGED_SESSION', 'SESSION_ALREADY_EXISTS', 'SESSION_LOG_CONFLICT',
    'ATTACHMENT_INVALID', 'ATTACHMENT_LIMIT', 'ATTACHMENT_MISSING', 'WORKSPACE_UNSAFE_PATH',
    'WORKSPACE_CHANGED', 'WORKSPACE_FILE_LIMIT', 'WORKSPACE_DIGEST_MISMATCH', 'WORKSPACE_LOCAL_CHANGES',
    'WORKSPACE_ORIGIN_MISMATCH', 'WORKSPACE_SNAPSHOT_MISSING', 'WORKSPACE_SESSION_MISSING', 'PLACEMENT_CONFLICT',
    'PLACEMENT_LOCKED', 'PLACEMENT_STALE', 'BOT_RUNTIME_UNAVAILABLE', 'BOT_STATE_INVALID', 'ACTIVE_AUTOMATION_BLOCKED',
    'BOT_SWITCH_BLOCKED_ACTIVE_GROUP', 'BOT_SWITCH_BLOCKED_ACTIVE_WORKER', 'BOT_SWITCH_BLOCKED_ACTIVE_SIDE_CHAT',
    'BOT_SWITCH_BLOCKED_UNSUPPORTED_CONSUMER', 'BOT_SWITCH_BLOCKED_PLAINTEXT_SECRET',
  ]);
  const NON_RETRYABLE_CODES = new Set([
    'DAEMON_PLACEMENT_UNAUTHORIZED',
    'DAEMON_PLACEMENT_DISPOSED',
    'DAEMON_PLACEMENT_REJECTED',
    'VALIDATION_ERROR',
  ]);

  /**
   * Perform a single placement RPC attempt over custom transport or `127.0.0.1` HTTP.
   * @param {string} method
   * @param {Record<string, unknown>} params
   * @param {Record<string, string>} headers
   * @param {AbortSignal | undefined} signal
   */
  async function executeSingleRpcAttempt(method, params, headers, signal) {
    if (typeof options.rpcTransport === 'function') {
      return await options.rpcTransport(method, params, headers, signal);
    }
    const rawBase = typeof options.getBaseUrl === 'function' ? options.getBaseUrl() : (options.baseUrl || null);
    if (!rawBase) {
      throw createCloudError('DAEMON_PLACEMENT_UNAVAILABLE', 'Local Harness daemon placement endpoint is unavailable');
    }
    const address = new URL(rawBase);
    if (address.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(address.hostname) ||
        address.username || address.password || address.search || address.hash) {
      throw createCloudError('DAEMON_PLACEMENT_UNAUTHORIZED', 'Expected an owned local Harness endpoint');
    }
    const cookie = options.getCookie?.();
    if (cookie) headers.Cookie = cookie;
    const endpoint = `${rawBase.replace(/\/+$/, '')}/internal/entity-placement/${encodeURIComponent(method)}`;
    const res = await pinnedFetch(
      endpoint,
      { method: 'POST', headers, body: JSON.stringify(params), signal },
      { policy: { allowLoopbackDev: true }, timeoutMs, maxResponseBytes: 128 * 1024 * 1024 },
    );
    if (!res.ok) {
      const code = (res.status === 401 || res.status === 403)
        ? 'DAEMON_PLACEMENT_UNAUTHORIZED'
        : `DAEMON_PLACEMENT_HTTP_${res.status}`;
      throw createCloudError(code, `Daemon placement RPC ${method} returned HTTP ${res.status}`, { status: res.status });
    }
    handshakeCompleted = true;
    return /** @type {Record<string, unknown>} */ (res.json());
  }

  /**
   * Invoke a daemon placement RPC over HTTP `127.0.0.1` or injected transport.
   * Retries transient transport errors idempotently using `opId` / `idempotencyKey`.
   * Fails closed (`DAEMON_PLACEMENT_UNAVAILABLE`) when the daemon is unreachable.
   * @param {string} method
   * @param {Record<string, unknown>} params
   * @param {AbortSignal} [signal]
   * @returns {Promise<Record<string, unknown>>}
   */
  async function invokeRpc(method, params, signal) {
    assertNotDisposed();
    const headers = buildCapabilityHeaders();
    const idempotencyKey = typeof params.opId === 'string'
      ? params.opId
      : (typeof params.idempotencyKey === 'string' ? params.idempotencyKey : '');
    if (idempotencyKey) headers['X-Wisle-Idempotency-Key'] = idempotencyKey;

    /** @type {unknown} */
    let lastError = null;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        const reply = await executeSingleRpcAttempt(method, params, headers, signal);
        if (reply?.ok !== true) {
          const reason = typeof reply?.code === 'string' ? reply.code : 'UNVERIFIED_REPLY';
          const code = rejectionCodes.has(reason) ? reason : 'DAEMON_PLACEMENT_REJECTED';
          throw createCloudError(code, 'Daemon declined ' + method + ' (' + code + ')', { reason });
        }
        return reply;
      } catch (err) {
        lastError = err;
        if (rejectionCodes.has(errorCodeOf(err)) || NON_RETRYABLE_CODES.has(errorCodeOf(err)) || Boolean(signal?.aborted) || attempt >= maxRetries) {
          break;
        }
      }
    }

    if (rejectionCodes.has(errorCodeOf(lastError)) || errorCodeOf(lastError).startsWith('DAEMON_PLACEMENT_')) throw lastError;
    throw createCloudError(
      'DAEMON_PLACEMENT_UNAVAILABLE',
      `Daemon placement RPC "${method}" failed closed: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
      { method, causeCode: errorCodeOf(lastError) },
    );
  }

  /** @param {z.infer<typeof FreezeEntityRequestSchema>} req @param {AbortSignal} [signal] */
  async function freezeEntity(req, signal) {
    const parsed = FreezeEntityRequestSchema.parse(req);
    return await invokeRpc('freezeEntity', parsed, signal);
  }

  /** @param {z.infer<typeof CommitPlacementRequestSchema>} req @param {AbortSignal} [signal] */
  async function commitPlacement(req, signal) {
    const parsed = CommitPlacementRequestSchema.parse(req);
    return await invokeRpc('commitPlacement', parsed, signal);
  }

  /** @param {z.infer<typeof RetireLeaseRequestSchema>} req @param {AbortSignal} [signal] */
  async function retireLease(req, signal) {
    const parsed = RetireLeaseRequestSchema.parse(req);
    return await invokeRpc('retireLease', parsed, signal);
  }

  /** @param {z.infer<typeof ForkEntityRequestSchema>} req @param {AbortSignal} [signal] */
  async function forkEntity(req, signal) {
    const parsed = ForkEntityRequestSchema.parse(req);
    return await invokeRpc('forkEntity', parsed, signal);
  }

  /** @param {z.infer<typeof ExportEntitySnapshotRequestSchema>} req @param {AbortSignal} [signal] */
  async function exportEntitySnapshot(req, signal) {
    const parsed = ExportEntitySnapshotRequestSchema.parse(req);
    return await invokeRpc('exportEntitySnapshot', parsed, signal);
  }

  /** @param {z.infer<typeof ImportShadowSnapshotRequestSchema>} req @param {AbortSignal} [signal] */
  async function importShadowSnapshot(req, signal) {
    const parsed = ImportShadowSnapshotRequestSchema.parse(req);
    return await invokeRpc('importShadowSnapshot', parsed, signal);
  }

  /** @param {z.infer<typeof ImportMigrationManifestRequestSchema>} req @param {AbortSignal} [signal] */
  async function importMigrationManifest(req, signal) {
    const parsed = ImportMigrationManifestRequestSchema.parse(req);
    return await invokeRpc('importMigrationManifest', parsed, signal);
  }

  /**
   * Zeroize the in-memory placement capability token on shutdown.
   */
  function dispose() {
    disposed = true;
    zeroizeBuffer(tokenBuf);
    tokenBuf = Buffer.alloc(0);
  }

  return {
    get bootEpoch() { return bootEpoch; },
    beginHostHandshake,
    isHandshakeCompleted: () => handshakeCompleted,
    performOneShotHandshake,
    freezeEntity,
    /** @param {{opId: string, entityId: string, entityKind: 'session' | 'bot'}} req */
    getPlacement(req) { return invokeRpc('getPlacement', FreezeEntityRequestSchema.parse(req)); },
    commitPlacement,
    retireLease,
    forkEntity,
    exportEntitySnapshot,
    importShadowSnapshot,
    importMigrationManifest,
    dispose,
  };
}

module.exports = {
  HANDSHAKE_FRAME_TYPE,
  HANDSHAKE_VERSION,
  createPlacementTokenVerifier,
  parseOneShotHandshakeFrame,
  createDaemonPlacementBridge,
};
