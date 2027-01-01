'use strict';

/**
 * Incoming Device-Tunnel RPC Handler (`host.session.create` & `transfer.*`).
 *
 * Security invariants:
 * - `host.session.create` (flat non-live-share path) requires server-injected
 *   `invocation.actorUserId` to strictly match local signed-in `getCurrentUserId()`
 *   (fail-closed with `DEVICE_TRUST_DENIED` before schema/daemon work otherwise).
 * - Strict Zod validation on every incoming RPC payload (`.strict()`).
 * - Fails closed with `RUNTIME_UNAVAILABLE` when local daemon / `daemonBridge` / local IDs missing.
 * - Verifies `HandoffCert` Ed25519 signature strictly against trusted peer keys bound
 *   to `staged.srcNodeId` (destination) or `frozen.dstNodeId` (source) — NEVER from
 *   caller-supplied cert fields, and fails closed if `frozenOps` / `stagedOps` entry is missing.
 * - Matches `vendor/dsh-cloud-v2/lib/placement-service.js` commit contracts:
 *   - Destination activation (`SHADOW` -> `ACTIVE`): `v1Receipt` + `localShadowActivate: true` + `rawSessionId`.
 *   - Source retirement (`FROZEN` -> `HANDED_OFF`): `handoffCert` + `frozenSnapshotDigest`.
 * - Rejects unknown methods fail-closed with `DEVICE_TRUST_DENIED`.
 */

const crypto = require('node:crypto');
const { z } = require('zod');
const { createCloudError } = require('../../crypto-envelope');
const { constantTimeEqual } = require('../../../shared/secret');
const { pinnedFetch } = require('../security/ssrf-guard');
const { buildV1AuthorityReceipt, verifyHandoffCert } = require('../transfer/handoff-cert');
const { applyIncomingPeerSync } = require('../model-sync/model-sync-service');
const { isStrictOwnerMatch } = require('../ipc/peer-ipc-helpers');

const DIGEST_RE = /^[0-9a-f]{64}$/;
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

const HostSessionCreateSchema = z.object({
  sessionId: z.string().min(1).max(128).optional(),
  workspaceId: z.string().min(1).max(128).optional(),
  cwd: z.string().min(1).max(4096).optional(),
  title: z.string().min(1).max(200).optional(),
}).strict();

const StagePortableSchema = z.object({
  opId: z.string().min(1).max(128),
  entityId: z.string().min(1).max(128),
  entityKind: z.enum(['session', 'bot']),
  srcNodeId: z.string().min(1).max(256),
  dstNodeId: z.string().min(1).max(256),
  localGen: z.number().int().nonnegative().optional(),
  rootDigest: z.string().regex(DIGEST_RE),
  throughSeq: z.number().int().nonnegative(),
  snapshot: z.record(z.string(), z.unknown()),
  rawSessionId: z.string().regex(SAFE_ID_RE),
  targetKey: z.string().min(1).max(128).optional(),
  worktreePath: z.string().min(1).nullable().optional(),
}).strict();

const CommitPortableSchema = z.object({
  opId: z.string().min(1).max(128),
  entityId: z.string().min(1).max(128),
  entityKind: z.enum(['session', 'bot']),
  role: z.enum(['destination', 'source']).default('destination'),
  rootDigest: z.string().regex(DIGEST_RE),
  handoffCert: z.record(z.string(), z.unknown()),
  localGen: z.number().int().nonnegative().optional(),
  serverEpoch: z.number().int().nonnegative().nullable().optional(),
  targetKey: z.string().min(1).max(128).optional(),
  ownerNodeId: z.string().min(1).max(256).optional(),
  rawSessionId: z.string().regex(SAFE_ID_RE).optional(),
}).strict();

const AbortPortableSchema = z.object({
  opId: z.string().min(1).max(128),
  entityId: z.string().min(1).max(128).optional(),
  entityKind: z.enum(['session', 'bot']).optional(),
  reason: z.string().min(1).max(256).optional(),
}).strict();

const FreezeAndExportSchema = z.object({
  opId: z.string().min(1).max(128),
  entityId: z.string().min(1).max(128),
  entityKind: z.enum(['session', 'bot']),
  dstNodeId: z.string().min(1).max(256),
  targetKey: z.string().min(1).max(128).optional(),
  drainTimeoutMs: z.number().int().positive().max(60_000).optional(),
}).strict();

/** @param {unknown} value @returns {string} */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** @param {unknown} value @returns {string} */
function canonicalJsonSha256(value) {
  return crypto.createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

/** @param {unknown} value @returns {string} */
function rawJsonSha256(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

/** @template T @param {{ success: true, data: T } | { success: false, error: { message: string } }} parsed @returns {T} */
function requireValid(parsed) {
  if (!parsed.success) throw createCloudError('VALIDATION_ERROR', `Invalid device RPC params: ${parsed.error.message}`);
  return parsed.data;
}

/** @param {Record<string, unknown>} reply @param {string} label */
function assertDaemonAccepted(reply, label) {
  if (!reply || reply.ok !== true || reply.accepted === false || reply.committed === false) {
    throw createCloudError(typeof reply?.code === 'string' ? reply.code : 'DAEMON_PLACEMENT_REJECTED', `Local daemon rejected ${label}`);
  }
  return reply;
}

/** @param {string | null | undefined} rawBase */
function assertLoopbackBaseUrl(rawBase) {
  if (!rawBase || typeof rawBase !== 'string') throw createCloudError('RUNTIME_UNAVAILABLE', 'Local Harness daemon is not ready');
  let parsed;
  try { parsed = new URL(rawBase); } catch { throw createCloudError('RUNTIME_UNAVAILABLE', 'Local Harness daemon URL is invalid'); }
  if (parsed.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(parsed.hostname)
    || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw createCloudError('DAEMON_PLACEMENT_UNAUTHORIZED', 'Expected loopback Harness daemon endpoint');
  }
  return rawBase.replace(/\/+$/, '');
}

/** @param {{ baseUrl: string, cookie: string, method: string, args: Record<string, unknown>, signal?: AbortSignal }} req */
async function callLocalHarnessRpc({ baseUrl, cookie, method, args, signal }) {
  /** @type {Record<string, string>} */
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (cookie) headers.Cookie = cookie;
  const res = await pinnedFetch(`${baseUrl}/api/${method}`, {
    method: 'POST', headers, signal,
    body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method, payload: { args } }),
  }, { policy: { allowLoopbackDev: true }, timeoutMs: 15_000, maxResponseBytes: 4 * 1024 * 1024 });
  if (!res.ok) throw createCloudError('RUNTIME_UNAVAILABLE', `Local Harness RPC ${method} returned HTTP ${res.status}`);
  const body = /** @type {{ result?: { ok?: boolean, value?: Record<string, unknown>, error?: { code?: string, message?: string } } }} */ (res.json());
  if (body?.result?.ok !== true) {
    throw createCloudError(body?.result?.error?.code || 'RUNTIME_UNAVAILABLE', body?.result?.error?.message || `Local Harness RPC ${method} failed`);
  }
  return body.result.value || {};
}

/** @param {{ entityId: string, rootDigest: string }} existing @param {{ entityId: string, rootDigest: string }} incoming */
function assertSamePayload(existing, incoming) {
  if (existing.entityId !== incoming.entityId || !constantTimeEqual(existing.rootDigest, incoming.rootDigest)) {
    throw createCloudError('TRANSFER_ID_CONFLICT', 'Operation id already used for a different payload');
  }
}

/**
 * @param {object} options
 * @param {ReturnType<typeof import('../daemon-placement-bridge').createDaemonPlacementBridge> | null | undefined} options.daemonBridge
 * @param {(() => string | null) | undefined} [options.getDaemonBaseUrl]
 * @param {(() => string) | undefined} [options.getDaemonCookie]
 * @param {() => string} options.getLocalNodeId
 * @param {() => string[]} [options.getLocalDeviceIds]
 * @param {() => string | null} [options.getCurrentUserId]
 * @param {() => number} [options.now]
 * @param {(peerId: string) => crypto.KeyObject | string | Buffer | null | undefined} [options.resolveTrustedPublicKey]
 * @param {(peerId: string) => Promise<crypto.KeyObject | string | Buffer | null | undefined>} [options.refreshTrustedPublicKey]
 */
function createDeviceRpcHandler(options) {
  const nowFn = typeof options.now === 'function' ? options.now : Date.now;
  /** @type {Map<string, { entityId: string, entityKind: 'session' | 'bot', srcNodeId: string, dstNodeId: string, rootDigest: string, localGen: number, nextLocalGen: number, rawSessionId: string, targetKey: string, receipt: Record<string, unknown> }>} */
  const stagedOps = new Map();
  /** @type {Map<string, { entityId: string, entityKind: 'session' | 'bot', srcNodeId: string, dstNodeId: string, rootDigest: string, snapshotDigest: string, localGen: number, targetKey: string, exportResult: Record<string, unknown> }>} */
  const frozenOps = new Map();
  /** @type {Map<string, { role: 'destination' | 'source', entityId: string, rootDigest: string, response: Record<string, unknown> }>} */
  const committedOps = new Map();
  /** @type {Set<string>} */
  const abortedOps = new Set();

  function requireBridge() {
    if (!options.daemonBridge) throw createCloudError('RUNTIME_UNAVAILABLE', 'Local daemon placement bridge is unavailable');
    return options.daemonBridge;
  }

  function requireLocalIds() {
    const ids = new Set([
      ...(options.getLocalDeviceIds?.() || []),
      options.getLocalNodeId?.() || '',
    ].map((s) => String(s || '').trim()).filter(Boolean));
    if (ids.size === 0) throw createCloudError('RUNTIME_UNAVAILABLE', 'Local device identity is unavailable');
    return ids;
  }

  /** @param {string} peerId */
  async function requireTrustedKey(peerId) {
    let key = peerId ? options.resolveTrustedPublicKey?.(peerId) : null;
    if (!key && peerId && typeof options.refreshTrustedPublicKey === 'function') {
      try { key = await options.refreshTrustedPublicKey(peerId); } catch { key = null; }
    }
    if (!key) throw createCloudError('HANDOFF_CERT_UNTRUSTED_KEY', `No trusted Ed25519 key registered for ${peerId || '(empty)'}`);
    return key;
  }

  /** @param {unknown} rawParams @param {AbortSignal} [signal] */
  async function handleSessionCreate(rawParams, signal) {
    const params = requireValid(HostSessionCreateSchema.safeParse(rawParams ?? {}));
    const baseUrl = assertLoopbackBaseUrl(options.getDaemonBaseUrl?.());
    const cookie = options.getDaemonCookie?.() || '';
    /** @type {Record<string, unknown>} */
    const request = {};
    if (params.sessionId) request.sessionId = params.sessionId;
    if (params.workspaceId) request.workspaceId = params.workspaceId;
    if (params.cwd) request.cwd = params.cwd;
    const value = await callLocalHarnessRpc({ baseUrl, cookie, method: 'session/create', args: { request }, signal });
    const sessionId = typeof value.sessionId === 'string' && value.sessionId ? value.sessionId : params.sessionId;
    if (!sessionId) throw createCloudError('RUNTIME_UNAVAILABLE', 'Local Harness did not return a sessionId');
    if (params.title) {
      try {
        await callLocalHarnessRpc({ baseUrl, cookie, method: 'session/rename', args: { request: { sessionId, title: params.title } }, signal });
      } catch { /* Rename is best-effort after creation. */ }
    }
    return { ...value, sessionId, created: true };
  }

  /** @param {string} opId @param {string} entityId @param {string} rootDigest */
  function checkExistingStageOrCommit(opId, entityId, rootDigest) {
    if (abortedOps.has(opId)) throw createCloudError('TRANSFER_ALREADY_ABORTED', `Transfer ${opId} was already aborted`);
    const committed = committedOps.get(opId);
    if (committed) {
      assertSamePayload(committed, { entityId, rootDigest });
      return { ...committed.response, replayed: true };
    }
    const staged = stagedOps.get(opId);
    if (staged) {
      assertSamePayload(staged, { entityId, rootDigest });
      return { ...staged.receipt, replayed: true };
    }
    return null;
  }

  /** @param {unknown} rawParams @param {AbortSignal} [signal] */
  async function handleStagePortable(rawParams, signal) {
    const data = requireValid(StagePortableSchema.safeParse(rawParams));
    const replayed = checkExistingStageOrCommit(data.opId, data.entityId, data.rootDigest);
    if (replayed) return replayed;
    const localIds = requireLocalIds();
    if (!localIds.has(data.dstNodeId)) {
      throw createCloudError('HANDOFF_CERT_DST_MISMATCH', `Target node mismatch: ${data.dstNodeId}`);
    }
    if (!constantTimeEqual(canonicalJsonSha256(data.snapshot), data.rootDigest)) {
      throw createCloudError('ROOT_DIGEST_MISMATCH', 'Staged portable snapshot digest verification failed');
    }
    const targetKey = data.targetKey || data.dstNodeId;
    const reply = assertDaemonAccepted(await requireBridge().importShadowSnapshot({
      opId: data.opId, entityId: data.entityId, entityKind: data.entityKind, targetKey,
      rootDigest: data.rootDigest, worktreePath: data.worktreePath ?? null,
      bundle: data.snapshot, rawSessionId: data.rawSessionId, targetInstanceId: data.dstNodeId,
    }, signal), 'importShadowSnapshot');
    const targetThroughSeq = typeof reply.targetThroughSeq === 'number' ? reply.targetThroughSeq : data.throughSeq;
    const nextLocalGen = typeof reply.nextLocalGen === 'number' && reply.nextLocalGen > 0 ? reply.nextLocalGen : 1;
    const rawSessionId = typeof reply.rawSessionId === 'string' && reply.rawSessionId ? reply.rawSessionId : data.rawSessionId;
    const receipt = {
      ok: true, opId: data.opId, entityId: data.entityId, entityKind: data.entityKind,
      rootDigest: data.rootDigest, targetThroughSeq, nextLocalGen,
      eventCount: typeof reply.eventCount === 'number' ? reply.eventCount : targetThroughSeq + 1,
      rawSessionId, staged: true,
    };
    stagedOps.set(data.opId, {
      entityId: data.entityId, entityKind: data.entityKind, srcNodeId: data.srcNodeId, dstNodeId: data.dstNodeId,
      rootDigest: data.rootDigest, localGen: data.localGen ?? 0, nextLocalGen, rawSessionId, targetKey, receipt,
    });
    return receipt;
  }

  /** @param {z.infer<typeof CommitPortableSchema>} data @param {AbortSignal} [signal] */
  async function commitDestination(data, signal) {
    const staged = stagedOps.get(data.opId);
    if (!staged) throw createCloudError('STAGED_TRANSFER_NOT_FOUND', `No staged transfer found for ${data.opId}`);
    if (staged.entityKind !== data.entityKind) throw createCloudError('TRANSFER_ID_CONFLICT', 'Commit entityKind mismatch');
    assertSamePayload(staged, data);
    const localIds = requireLocalIds();
    if (!localIds.has(staged.dstNodeId)) throw createCloudError('HANDOFF_CERT_DST_MISMATCH', 'Staged destination no longer matches local node');
    const cert = verifyHandoffCert(data.handoffCert, {
      srcPublicKey: await requireTrustedKey(staged.srcNodeId),
      expectedDstNodeId: staged.dstNodeId,
      currentLocalGen: staged.localGen,
      expectedRootDigest: data.rootDigest,
    });
    if (cert.srcNodeId !== staged.srcNodeId || cert.opId !== data.opId || cert.entityId !== data.entityId || cert.entityKind !== data.entityKind) {
      throw createCloudError('HANDOFF_CERT_INVALID', 'HandoffCert does not match staged sender or transfer identity');
    }
    const localGen = staged.nextLocalGen;
    const serverEpoch = Math.max(1, data.serverEpoch ?? cert.toGen);
    const targetKey = data.targetKey || staged.targetKey;
    const v1Receipt = buildV1AuthorityReceipt({
      origin: 'local', spaceId: targetKey, opId: data.opId, terminalState: 'COMMITTED',
      serverEpoch, rootDigest: data.rootDigest, receivedAtMs: nowFn(),
    });
    const reply = assertDaemonAccepted(await requireBridge().commitPlacement({
      opId: data.opId, entityId: data.entityId, entityKind: data.entityKind, state: 'ACTIVE',
      localGen, serverEpoch, ownerNodeId: staged.dstNodeId, targetKey,
      v1Receipt, localShadowActivate: true, rawSessionId: staged.rawSessionId,
    }, signal), 'commitPlacement(ACTIVE)');
    const response = {
      ok: true, opId: data.opId, role: 'destination', state: 'ACTIVE', committed: true,
      rootDigest: data.rootDigest, localGen,
      rawSessionId: typeof reply.rawSessionId === 'string' ? reply.rawSessionId : staged.rawSessionId,
    };
    committedOps.set(data.opId, { role: 'destination', entityId: data.entityId, rootDigest: data.rootDigest, response });
    stagedOps.delete(data.opId);
    return response;
  }

  /** @param {z.infer<typeof CommitPortableSchema>} data @param {AbortSignal} [signal] */
  async function commitSource(data, signal) {
    const frozen = frozenOps.get(data.opId);
    if (!frozen) throw createCloudError('FROZEN_TRANSFER_NOT_FOUND', `No frozen transfer found for ${data.opId}`);
    if (frozen.entityKind !== data.entityKind) throw createCloudError('TRANSFER_ID_CONFLICT', 'Source commit entityKind mismatch');
    assertSamePayload(frozen, data);
    const localIds = requireLocalIds();
    const cert = verifyHandoffCert(data.handoffCert, {
      srcPublicKey: await requireTrustedKey(frozen.dstNodeId),
      expectedDstNodeId: frozen.dstNodeId,
      currentLocalGen: frozen.localGen,
      expectedRootDigest: data.rootDigest,
    });
    if (!localIds.has(cert.srcNodeId) || cert.opId !== data.opId || cert.entityId !== data.entityId || cert.entityKind !== data.entityKind) {
      throw createCloudError('HANDOFF_CERT_INVALID', 'HandoffCert does not match frozen source transfer');
    }
    const bridge = requireBridge();
    assertDaemonAccepted(await bridge.commitPlacement({
      opId: data.opId, entityId: data.entityId, entityKind: data.entityKind, state: 'HANDED_OFF',
      localGen: cert.toGen, serverEpoch: data.serverEpoch ?? null, ownerNodeId: frozen.dstNodeId,
      targetKey: data.targetKey || frozen.targetKey, handoffCert: data.handoffCert,
      frozenSnapshotDigest: frozen.snapshotDigest,
    }, signal), 'commitPlacement(HANDED_OFF)');
    assertDaemonAccepted(await bridge.retireLease({
      opId: data.opId, entityId: data.entityId, entityKind: data.entityKind,
      reason: 'peer_transfer_committed', abortShadow: false, unfreeze: false,
    }, signal), 'retireLease(source)');
    const response = {
      ok: true, opId: data.opId, role: 'source', state: 'HANDED_OFF', committed: true,
      retired: true, rootDigest: data.rootDigest, localGen: cert.toGen,
    };
    committedOps.set(data.opId, { role: 'source', entityId: data.entityId, rootDigest: data.rootDigest, response });
    frozenOps.delete(data.opId);
    return response;
  }

  /** @param {unknown} rawParams @param {AbortSignal} [signal] */
  async function handleCommitPortable(rawParams, signal) {
    const data = requireValid(CommitPortableSchema.safeParse(rawParams));
    if (abortedOps.has(data.opId)) throw createCloudError('TRANSFER_ALREADY_ABORTED', `Transfer ${data.opId} was already aborted`);
    const existing = committedOps.get(data.opId);
    if (existing) {
      if (existing.role !== data.role) throw createCloudError('TRANSFER_ID_CONFLICT', 'Commit role mismatch');
      assertSamePayload(existing, data);
      return { ...existing.response, replayed: true };
    }
    return data.role === 'source' ? commitSource(data, signal) : commitDestination(data, signal);
  }

  /** @param {unknown} rawParams @param {AbortSignal} [signal] */
  async function handleAbortPortable(rawParams, signal) {
    const data = requireValid(AbortPortableSchema.safeParse(rawParams));
    if (committedOps.has(data.opId)) throw createCloudError('TRANSFER_ALREADY_COMMITTED', `Cannot abort committed transfer ${data.opId}`);
    if (abortedOps.has(data.opId)) return { ok: true, opId: data.opId, aborted: true, discarded: true, replayed: true };
    const staged = stagedOps.get(data.opId);
    const frozen = frozenOps.get(data.opId);
    const entityId = data.entityId || staged?.entityId || frozen?.entityId;
    const entityKind = data.entityKind || staged?.entityKind || frozen?.entityKind;
    if (entityId && entityKind) {
      assertDaemonAccepted(await requireBridge().retireLease({
        opId: data.opId, entityId, entityKind, reason: data.reason || 'peer_transfer_aborted',
        abortShadow: Boolean(staged), unfreeze: Boolean(frozen),
      }, signal), 'retireLease(abort)');
    }
    stagedOps.delete(data.opId);
    frozenOps.delete(data.opId);
    abortedOps.add(data.opId);
    return { ok: true, opId: data.opId, aborted: true, discarded: true };
  }

  /** @param {unknown} rawParams @param {AbortSignal} [signal] */
  async function handleFreezeAndExport(rawParams, signal) {
    const data = requireValid(FreezeAndExportSchema.safeParse(rawParams));
    if (abortedOps.has(data.opId)) throw createCloudError('TRANSFER_ALREADY_ABORTED', `Transfer ${data.opId} was already aborted`);
    const existing = frozenOps.get(data.opId);
    if (existing) {
      if (existing.entityId !== data.entityId || existing.entityKind !== data.entityKind || existing.dstNodeId !== data.dstNodeId) {
        throw createCloudError('TRANSFER_ID_CONFLICT', 'Operation id already frozen for a different transfer');
      }
      return { ...existing.exportResult, replayed: true };
    }
    const localIds = requireLocalIds();
    const srcNodeId = options.getLocalNodeId?.() || [...localIds][0];
    const targetKey = data.targetKey || srcNodeId;
    const reply = assertDaemonAccepted(await requireBridge().freezeEntity({
      opId: data.opId, entityId: data.entityId, entityKind: data.entityKind, targetKey, drainTimeoutMs: data.drainTimeoutMs,
    }, signal), 'freezeEntity');
    if (!reply.snapshot || typeof reply.snapshot !== 'object' || Array.isArray(reply.snapshot)) {
      throw createCloudError('FREEZE_UNVERIFIED', 'Daemon returned missing frozen snapshot');
    }
    const snapshot = /** @type {Record<string, unknown>} */ (reply.snapshot);
    const sess = snapshot.session && typeof snapshot.session === 'object' ? /** @type {Record<string, unknown>} */ (snapshot.session) : {};
    const throughSeq = typeof sess.throughSeq === 'number' && Number.isInteger(sess.throughSeq) ? sess.throughSeq : 0;
    const localGen = typeof reply.localGen === 'number' && Number.isInteger(reply.localGen) ? reply.localGen : 0;
    const rootDigest = canonicalJsonSha256(snapshot);
    const snapshotDigest = rawJsonSha256(snapshot);
    const rawSessionId = typeof sess.sessionId === 'string' && sess.sessionId ? sess.sessionId : data.entityId;
    const exportResult = {
      ok: true, opId: data.opId, entityId: data.entityId, entityKind: data.entityKind,
      srcNodeId, dstNodeId: data.dstNodeId, localGen, rootDigest, snapshotDigest,
      throughSeq, eventCount: throughSeq + 1, rawSessionId, snapshot,
    };
    frozenOps.set(data.opId, {
      entityId: data.entityId, entityKind: data.entityKind, srcNodeId, dstNodeId: data.dstNodeId,
      rootDigest, snapshotDigest, localGen, targetKey, exportResult,
    });
    return exportResult;
  }

  /** @param {import('./device-tunnel-client').DeviceRpcInvocation} invocation */
  async function handleModelsSync(invocation) {
    const baseUrl = assertLoopbackBaseUrl(options.getDaemonBaseUrl?.());
    const cookie = typeof options.getDaemonCookie === 'function' ? String(options.getDaemonCookie() || '') : '';
    const currentUserId = typeof options.getCurrentUserId === 'function' ? options.getCurrentUserId() : null;
    return await applyIncomingPeerSync(invocation.params, {
      actorUserId: invocation.actorUserId,
      currentUserId,
      signal: invocation.signal,
      callLocalRpc: async (method, args, signal) => {
        try {
          const value = await callLocalHarnessRpc({ baseUrl, cookie, method, args, signal });
          return { ok: true, value };
        } catch (err) {
          const code = err && typeof err === 'object' && 'code' in err ? String(/** @type {{ code?: unknown }} */ (err).code) : 'RUNTIME_UNAVAILABLE';
          return { ok: false, error: { code, message: err instanceof Error ? err.message : String(err) } };
        }
      },
    });
  }

  /** @param {import('./device-tunnel-client').DeviceRpcInvocation} invocation */
  return async function handleDeviceRpcRequest(invocation) {
    const { method, params, signal } = invocation;
    if (method === 'host.session.create') {
      const currentUserId = typeof options.getCurrentUserId === 'function' ? options.getCurrentUserId() : null;
      if (!isStrictOwnerMatch(invocation.actorUserId, currentUserId)) {
        throw createCloudError('DEVICE_TRUST_DENIED', 'Session creation on this device is only permitted for the device owner');
      }
      return handleSessionCreate(params, signal);
    }
    if (method === 'host.models.sync') return handleModelsSync(invocation);
    if (method === 'transfer.stagePortable') return handleStagePortable(params, signal);
    if (method === 'transfer.commitPortable') return handleCommitPortable(params, signal);
    if (method === 'transfer.abortPortable') return handleAbortPortable(params, signal);
    if (method === 'transfer.freezeAndExport') return handleFreezeAndExport(params, signal);
    throw createCloudError('DEVICE_TRUST_DENIED', `Method ${method || '(empty)'} is not allowed`);
  };
}

module.exports = {
  assertLoopbackBaseUrl,
  callLocalHarnessRpc,
  canonicalJsonSha256,
  rawJsonSha256,
  createDeviceRpcHandler,
};
