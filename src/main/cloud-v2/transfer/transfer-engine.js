'use strict';

const { activeTransfersForUi, transferView } = require('./transfer-view');

/**
 * Single Canonical Transactional `TransferEngine` (Stage 4).
 *
 * Orchestrates BOTH ordinary sessions (`entityKind: 'session'`) AND `dsh-whale`
 * teammates (`entityKind: 'bot'`) across v2 linearized handoff (`HandoffCert`) and
 * v1 bidirectional compatibility (`local-to-cloud`, `cloud-to-local`, cold-export),
 * plus E2 boot reconciliation, E3 `returnToLocal`, R2-B2 post-commit hydration
 * recovery, and R2-B4 force-takeover forks.
 */

const crypto = require('node:crypto');
const {
  TARGET_KINDS,
  computeTargetKey,
  isV1ActivationReady,
} = require('../../../shared/env-contract/target-ref');
const { constantTimeEqual } = require('../../../shared/secret');
const { createCloudError, errorCodeOf } = require('../../crypto-envelope');
const { deriveTrustTier } = require('../security/target-policy');
const { WAL_STATES, canCancelTransfer, isCommittedWalState, isTerminalWalState } = require('./wal-journal');
const { reconcileCredits, rollbackTransfer } = require('./transfer-effects');
const { checkCommit } = require('./transfer-commit');
const { createTransferAdmission } = require('./transfer-admission');
const { verifyRemoteSession } = require('./scoped-switch');
const {
  executeV2Transfer,
  executeV1LocalToCloud,
  executeV1CloudToLocal,
} = require('./transfer-paths');
const {
  isMultiTargetDirection,
  executeCloudToCloud,
  executeLocalToPeer,
  executePeerToLocal,
  abortMultiTargetPreCommit,
} = require('./peer-transfer-paths');
const {
  reconcileAmbiguousV1Entry,
  reconcilePendingTransfers,
  recoverRetryActivation,
  planReturnToLocal,
  recoverForceTakeoverFork,
} = require('./transfer-recovery');

const DEFAULT_CONSENT_TIMEOUT_MS = 120000;
const DEFAULT_HYDRATION_TIMEOUT_MS = 30000;
const DEFAULT_ACTIVATION_DEADLINE_MS = 20_000;
const DEFAULT_ACTIVATION_INITIAL_DELAY_MS = 500;
const DEFAULT_ACTIVATION_MAX_DELAY_MS = 2_000;
const DEFAULT_ACTIVATION_BACKOFF_FACTOR = 1.5;
const DEFAULT_ACTIVATION_MAX_ATTEMPTS = 24;

/**
 * @typedef {import('./wal-journal').WalEntry} WalEntry
 * @typedef {import('./wal-journal').WalTargetSummary} WalTargetSummary
 * @typedef {import('../../../shared/env-contract/target-ref').CapabilitySet} CapabilitySet
 *
 * @typedef {object} TransferEndpointInput
 * @property {string} connectionId
 * @property {'local' | 'primary-cloud' | 'peer-device' | 'other-cloud'} kind
 * @property {string} providerId
 * @property {string} [userId]
 * @property {string | null} [tenantId]
 * @property {string} endpointId
 * @property {string} nodeId
 * @property {string} spaceId
 * @property {string} origin
 * @property {'metered-official' | 'unmetered-user'} computeBilling
 * @property {'metered-official' | 'byok-unmetered' | 'provider-direct'} modelBilling
 * @property {string} displayName
 * @property {boolean} [verifiedOwnerPeer]
 * @property {boolean} [attestedByo]
 * @property {Partial<CapabilitySet>} [capabilities]
 *
 * @typedef {object} StartTransferRequest
 * @property {AbortSignal} [accountSignal] Lifetime of the authenticated connection, supplied by the main process.
 * @property {string} [opId]
 * @property {string} entityId
 * @property {'session' | 'bot'} entityKind
 * @property {TransferEndpointInput} srcTarget
 * @property {TransferEndpointInput} dstTarget
 * @property {string} [sourceNativeSessionId]
 * @property {number} [localGen]
 * @property {number | null} [serverEpoch]
 * @property {boolean} [coldExport]
 * @property {number} [estimatedMilliCredits]
 * @property {string} [repoDir]
 * @property {string} [worktreeBaseDir]
 * @property {{ runningWorkers?: number, enabledWebhooks?: number, activeImRoutes?: number }} [botAutomationState]
 *
 * @typedef {object} TransferRespondInput
 * @property {string} opId
 * @property {'trust_consent' | 'ui_hydrated'} stage
 * @property {string} nonce
 * @property {boolean} [approved]
 * @property {boolean} [hydrated]
 * @property {string} [resolvedModelId]
 * @property {string} [targetKey]
 * @property {string} [clientSessionKey]
 * @property {number} [appliedSeq]
 * @property {string} [errorCode]
 * @property {string} [errorMessage]
 *
 * @typedef {object} TransferEngineOptions
 * @property {ReturnType<import('./wal-journal').createWalJournal>} wal
 * @property {ReturnType<import('../daemon-placement-bridge').createDaemonPlacementBridge>} daemonBridge
 * @property {string} primaryOrigin
 * @property {(target: WalTargetSummary) => Promise<{ provider: import('../provider/cloud-provider').CloudProvider | null, reqCtx: import('../provider/cloud-provider').CloudRequestContext | null }> | { provider: import('../provider/cloud-provider').CloudProvider | null, reqCtx: import('../provider/cloud-provider').CloudRequestContext | null }} resolveCloudAccess
 * @property {(target: WalTargetSummary, rpc: { method: string, params: Record<string, unknown>, signal?: AbortSignal }) => Promise<Record<string, unknown>>} [dispatchPeerRpc]
 * @property {(target: WalTargetSummary) => string | null | undefined} [resolvePeerSignerId]
 * @property {(entry: WalEntry, body: Omit<import('../../../shared/env-contract/target-ref').HandoffCert, 'signature'>) => Record<string, unknown>} [signHandoffCert]
 * @property {{ privateKey: crypto.KeyObject, publicKey: crypto.KeyObject, keyId: string }} [signingKeyPair]
 * @property {(entry: WalEntry, bundle: Awaited<ReturnType<import('./bundle-stream').packBundleV2>>) => Promise<Record<string, unknown>>} [uploadBundle]
 * @property {(entry: WalEntry, bundle: Awaited<ReturnType<import('./bundle-stream').packBundleV2>>) => Promise<{ targetThroughSeq?: number, targetClientSessionKey?: string }>} [stageV2Shadow]
 * @property {(entry: WalEntry) => Promise<{ ok: boolean, reasonCode?: string }>} [probeDataPlane]
 * @property {(entry: WalEntry, cert: Record<string, unknown>) => Promise<Record<string, unknown>>} [activateV2Destination]
 * @property {(entry: WalEntry, req: Record<string, unknown>) => Promise<{ snapshot: Record<string, unknown>, rootDigest: string, throughSeq?: number, bundle?: { dsseEnvelope: unknown, chunks: Buffer[] }, workspaceEntries?: Array<{ path: string, content: Buffer | string }>, baseCommit?: string | null }>} [exportFromCloud]
 * @property {(entry: WalEntry) => Promise<{ok: boolean, opId: string, discarded: boolean}>} [abortRemoteShadow]
 * @property {(target: WalTargetSummary, signal?: AbortSignal) => Promise<{ empty: boolean, reasonCode?: string } | null>} [inspectEmptyCatalog]
 * @property {(target: WalTargetSummary, signal?: AbortSignal, onProgress?: (reasonCode: string) => void) => Promise<{ synced?: boolean } | null>} [syncTargetModels]
 * @property {(target: WalTargetSummary, reasonCode: string, meta?: { terminal?: boolean }) => void} [onReadinessProgress]
 * @property {(entry: WalEntry, event: Record<string, unknown>) => void} [onStateChanged]
 * @property {() => number} [now]
 * @property {number} [consentTimeoutMs]
 * @property {number} [hydrationTimeoutMs]
 * @property {number} [activationMaxAttempts]
 * @property {number} [activationRetryDelayMs]
 * @property {number} [activationDeadlineMs]
 * @property {number} [activationMaxDelayMs]
 * @property {() => void} [onV2Mutation]
 */

/** @param {number} ms @param {AbortSignal} [signal] */
function sleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(signal.reason || createCloudError('TRANSFER_CANCELLED', 'Transfer cancelled'));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason || createCloudError('TRANSFER_CANCELLED', 'Transfer cancelled'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(undefined);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Derive authoritative target summary with main-process-computed `trustTier` & `targetKey`.
 * @param {TransferEndpointInput} raw
 * @param {string} primaryOrigin
 * @returns {WalTargetSummary}
 */
function buildAuthoritativeTargetSummary(raw, primaryOrigin) {
  const trustTier = deriveTrustTier({
    kind: raw.kind,
    origin: raw.origin,
    primaryOrigin,
    verifiedOwnerPeer: raw.verifiedOwnerPeer === true,
    attestedByo: raw.attestedByo === true,
  });
  const targetKey = computeTargetKey({
    connectionId: raw.connectionId,
    spaceId: raw.spaceId,
    endpointId: raw.endpointId,
  });
  return {
    targetKey,
    connectionId: raw.connectionId,
    kind: raw.kind,
    providerId: raw.providerId,
    userId: raw.userId,
    tenantId: raw.tenantId,
    endpointId: raw.endpointId,
    nodeId: raw.nodeId,
    spaceId: raw.spaceId,
    origin: raw.origin,
    trustTier,
    computeBilling: raw.computeBilling,
    modelBilling: raw.modelBilling,
    displayName: raw.displayName,
  };
}

/** @param {string} kind */
function isCloudEndpointKind(kind) {
  return kind === TARGET_KINDS.PRIMARY_CLOUD || kind === TARGET_KINDS.OTHER_CLOUD;
}

/** @param {TransferEndpointInput} src @param {TransferEndpointInput} dst */
function assertDistinctEndpoints(src, dst) {
  const sameLocal = src.kind === TARGET_KINDS.LOCAL && dst.kind === TARGET_KINDS.LOCAL;
  const sameTuple = src.connectionId === dst.connectionId && src.spaceId === dst.spaceId && src.endpointId === dst.endpointId;
  if (sameLocal || sameTuple) {
    throw createCloudError('SAME_TRANSFER_TARGET', 'The session is already on this target');
  }
}

/** @param {Partial<CapabilitySet>} peerCaps @param {'local-to-peer' | 'peer-to-local'} direction */
function assertPeerPortableEdge(peerCaps, direction) {
  if (peerCaps.stagedRead !== true || peerCaps.handoffCert !== true) {
    throw createCloudError('CAPABILITY_UNAVAILABLE', 'Peer device does not support portable migration');
  }
  return { protocolMode: /** @type {const} */ ('v2'), direction };
}

/**
 * Determine protocol mode (`v2` vs `v1`) and direction across all supported edges.
 * @param {TransferEndpointInput} src
 * @param {TransferEndpointInput} dst
 * @returns {{ protocolMode: 'v1' | 'v2', direction: 'local-to-cloud' | 'cloud-to-local' | 'v2-handoff' | 'cloud-to-cloud' | 'local-to-peer' | 'peer-to-local' }}
 */
function resolveProtocolAndDirection(src, dst) {
  assertDistinctEndpoints(src, dst);
  const srcCaps = src.capabilities || {};
  const dstCaps = dst.capabilities || {};
  const srcCloud = isCloudEndpointKind(src.kind);
  const dstCloud = isCloudEndpointKind(dst.kind);
  if (srcCloud && dstCloud) {
    if (srcCaps.crossCloudSwitches !== true || dstCaps.crossCloudSwitches !== true) {
      throw createCloudError('CAPABILITY_UNAVAILABLE', 'Both cloud targets must advertise crossCloudSwitches');
    }
    return { protocolMode: 'v2', direction: 'cloud-to-cloud' };
  }
  if (src.kind === TARGET_KINDS.LOCAL && dst.kind === TARGET_KINDS.PEER_DEVICE) return assertPeerPortableEdge(dstCaps, 'local-to-peer');
  if (src.kind === TARGET_KINDS.PEER_DEVICE && dst.kind === TARGET_KINDS.LOCAL) return assertPeerPortableEdge(srcCaps, 'peer-to-local');
  if (src.kind === TARGET_KINDS.LOCAL && !dstCaps.executionSwitches && dstCaps.stagedRead === true
      && dstCaps.handoffCert === true && srcCaps.handoffCert !== false) {
    return { protocolMode: 'v2', direction: 'v2-handoff' };
  }
  if (src.kind === TARGET_KINDS.LOCAL && dstCloud) return { protocolMode: 'v1', direction: 'local-to-cloud' };
  if (srcCloud && dst.kind === TARGET_KINDS.LOCAL) return { protocolMode: 'v1', direction: 'cloud-to-local' };
  throw createCloudError('CAPABILITY_UNAVAILABLE', `Transfer edge ${src.kind} -> ${dst.kind} requires v2 capabilities`);
}

/**
 * Enforce v1 bot active automation preflight block (Opus 5.6 P0-7).
 * @param {StartTransferRequest} req
 * @param {'v1' | 'v2'} protocolMode
 */
function assertBotAutomationsSafeForTransfer(req, protocolMode) {
  if (req.entityKind !== 'bot' || protocolMode === 'v2' || !req.botAutomationState) return;
  const runningWorkers = Number(req.botAutomationState.runningWorkers || 0);
  const enabledWebhooks = Number(req.botAutomationState.enabledWebhooks || 0);
  const activeImRoutes = Number(req.botAutomationState.activeImRoutes || 0);
  if (runningWorkers > 0 || enabledWebhooks > 0 || activeImRoutes > 0) {
    throw createCloudError(
      'ACTIVE_AUTOMATION_BLOCKED',
      'Cannot migrate bot while active workers, enabled webhooks, or IM routes are running',
      { runningWorkers, enabledWebhooks, activeImRoutes },
    );
  }
}

/**
 * Create the canonical Stage 4 `TransferEngine`.
 * @param {TransferEngineOptions} options
 */
function createTransferEngine(options) {
  const { wal, daemonBridge, primaryOrigin } = options;
  const admission = createTransferAdmission(wal);
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const consentTimeoutMs = options.consentTimeoutMs ?? DEFAULT_CONSENT_TIMEOUT_MS;
  const hydrationTimeoutMs = options.hydrationTimeoutMs ?? DEFAULT_HYDRATION_TIMEOUT_MS;
  const activationMaxAttempts = options.activationMaxAttempts ?? DEFAULT_ACTIVATION_MAX_ATTEMPTS;
  const activationInitialDelayMs = options.activationRetryDelayMs ?? DEFAULT_ACTIVATION_INITIAL_DELAY_MS;
  const activationMaxDelayMs = options.activationMaxDelayMs ?? (options.activationRetryDelayMs != null ? Math.max(options.activationRetryDelayMs, 0) : DEFAULT_ACTIVATION_MAX_DELAY_MS);
  const activationDeadlineMs = options.activationDeadlineMs ?? DEFAULT_ACTIVATION_DEADLINE_MS;

  const signingKeys = options.signingKeyPair || (() => {
    const pair = crypto.generateKeyPairSync('ed25519');
    return {
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
      keyId: `local-${crypto.randomBytes(6).toString('hex')}`,
    };
  })();

  /** @type {Map<string, { stage: 'trust_consent' | 'ui_hydrated', nonce: string, postCommit: boolean, resolve: (val: TransferRespondInput) => void, reject: (err: Error) => void, timer: ReturnType<typeof setTimeout> | null }>} */
  const pendingWaiters = new Map();
  /** @type {Set<string>} */
  const inFlightOps = new Set();
  /** @type {Set<(entry: WalEntry, event: Record<string, unknown>) => void>} */
  const stateSubscribers = new Set();

  /**
   * Subscribe to live transfer state & prompt transitions (wired by `cloud-v2-ipc.js`).
   * @param {(entry: WalEntry, event: Record<string, unknown>) => void} listener
   * @returns {() => void}
   */
  function subscribeStateChanged(listener) {
    stateSubscribers.add(listener);
    return () => { stateSubscribers.delete(listener); };
  }

  // A missed push must be recoverable from either a fresh snapshot or a
  // status lookup. A nonce left on disk alone is never a live challenge.
  /** @param {WalEntry} entry */
  function liveView(entry) {
    const waiter = pendingWaiters.get(entry.opId);
    const pending = waiter && entry.activeNonce === waiter.nonce && entry.activeNonceStage === waiter.stage;
    return {
      ...transferView(entry),
      destinationVerified: entry.state === WAL_STATES.COMPLETED,
      ...(pending ? { pendingPrompt: {
        opId: entry.opId, stage: waiter.stage, nonce: waiter.nonce, dstOrigin: entry.dstTarget.origin,
        dstTrustTier: entry.dstTarget.trustTier, targetKey: entry.dstTarget.targetKey,
        clientSessionKey: entry.targetClientSessionKey, nativeSessionId: entry.targetNativeSessionId,
        targetThroughSeq: entry.targetThroughSeq ?? 0, model: entry.targetModel,
        ...(entry.direction === 'cloud-to-local' ? { allowDefaultFallback: true } : {}),
        ...(waiter.stage === 'ui_hydrated' && entry.verifiedCloudCwdKey ? { verifiedCloudCwdKey: entry.verifiedCloudCwdKey } : {}),
        ...(waiter.stage === 'ui_hydrated' && entry.originWorkspaceId ? { originWorkspaceId: entry.originWorkspaceId } : {}),
        ...(waiter.stage === 'ui_hydrated' && entry.originWorkspaceTitle ? { originWorkspaceTitle: entry.originWorkspaceTitle } : {}),
        audit: entry.audit,
      } } : {}),
    };
  }

  /** @param {WalEntry} entry @param {Record<string, unknown>} [extra] */
  function emitUpdate(entry, extra = {}) {
    const event = { ...liveView(entry), ...extra };
    for (const subscriber of [options.onStateChanged, ...stateSubscribers]) {
      if (!subscriber) continue;
      try {
        subscriber(entry, event);
      } catch {
        // Subscriber failure must never break transactional state progression
      }
    }
  }

  /** @param {WalEntry} entry */
  function resolveCloudForEntry(entry) {
    const cloudTarget = entry.dstTarget.kind !== TARGET_KINDS.LOCAL ? entry.dstTarget : entry.srcTarget;
    return options.resolveCloudAccess(cloudTarget);
  }

  /** @param {string} opId */
  function clearWaiter(opId) {
    const waiter = pendingWaiters.get(opId);
    if (!waiter) return null;
    if (waiter.timer) clearTimeout(waiter.timer);
    pendingWaiters.delete(opId);
    return waiter;
  }

  /**
   * Issue a single-use CSPRNG nonce in WAL and wait for renderer `respondTransfer`.
   * Supersedes any overlapping prior waiter cleanly and guards timeout by `nonce`.
   * @param {WalEntry} entry
   * @param {'trust_consent' | 'ui_hydrated'} stage
   * @param {{ postCommit: boolean, timeoutMs: number }} cfg
   * @returns {Promise<TransferRespondInput>}
   */
  function awaitRendererResponse(entry, stage, cfg) {
    const prior = clearWaiter(entry.opId);
    if (prior) {
      prior.reject(createCloudError('TRANSFER_PROMPT_SUPERSEDED', `Prompt superseded by new ${stage} prompt`));
    }
    const nonce = crypto.randomBytes(32).toString('hex');
    const updated = wal.transition(entry.opId, { activeNonce: nonce, activeNonceStage: stage });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const cur = pendingWaiters.get(entry.opId);
        if (!cur || !constantTimeEqual(cur.nonce, nonce)) return;
        pendingWaiters.delete(entry.opId);
        reject(createCloudError(
          stage === 'trust_consent' ? 'TRUST_CONSENT_TIMEOUT' : 'UI_HYDRATION_TIMEOUT',
          `Timed out waiting for renderer ${stage} response`,
        ));
      }, cfg.timeoutMs);
      pendingWaiters.set(entry.opId, { stage, nonce, postCommit: cfg.postCommit, resolve, reject, timer });
      emitUpdate(updated);
    });
  }

  /** @param {WalEntry} entry @param {TransferRespondInput} input */
  function isHydrationReplyValid(entry, input) {
    if (input.stage !== 'ui_hydrated' || input.hydrated !== true || !entry.cloudRequested) return true;
    const expectedModel = entry.targetModel ? entry.targetModel.provider + '/' + entry.targetModel.model : null;
    const modelOk = !expectedModel
      || input.resolvedModelId === expectedModel
      || (entry.direction === 'cloud-to-local' && typeof input.resolvedModelId === 'string' && input.resolvedModelId.trim().length > 0);
    return input.targetKey === entry.dstTarget.targetKey
      && input.clientSessionKey === entry.targetClientSessionKey
      && Number.isSafeInteger(input.appliedSeq)
      && (input.appliedSeq ?? -1) >= (entry.targetThroughSeq ?? 0)
      && modelOk;
  }

  /** @param {TransferRespondInput} input */
  function respondTransfer(input) {
    const entry = wal.getEntry(input.opId);
    const waiter = pendingWaiters.get(input.opId);
    if (!entry || !waiter) {
      throw createCloudError('INVALID_TRANSFER_NONCE', `No active transfer prompt for opId "${input.opId}"`);
    }
    if (waiter.stage !== input.stage || entry.activeNonceStage !== input.stage) {
      throw createCloudError('INVALID_TRANSFER_NONCE', `Transfer response stage mismatch for opId "${input.opId}"`);
    }
    if (!entry.activeNonce || !constantTimeEqual(input.nonce, entry.activeNonce) || !constantTimeEqual(input.nonce, waiter.nonce)) {
      throw createCloudError('INVALID_TRANSFER_NONCE', 'Transfer response nonce is invalid or stale');
    }
    if (!isHydrationReplyValid(entry, input)) {
      throw createCloudError('HYDRATION_MISMATCH', 'Renderer did not verify the requested destination');
    }
    wal.transition(input.opId, { activeNonce: null, activeNonceStage: null });
    clearWaiter(input.opId);
    waiter.resolve(input);
    return { ok: true, opId: input.opId, stage: input.stage };
  }

  /** @param {string} [reason] */
  function notifyRendererDisconnected(reason = 'RENDERER_CRASHED') {
    admission.disconnect();
    for (const [opId, waiter] of [...pendingWaiters.entries()]) {
      clearWaiter(opId);
      if (wal.getEntry(opId)) {
        wal.transition(opId, { activeNonce: null, activeNonceStage: null });
      }
      const code = waiter.postCommit ? 'RENDERER_DISCONNECTED_POST_COMMIT' : 'RENDERER_DISCONNECTED_PRE_COMMIT';
      waiter.reject(createCloudError(code, `Renderer disconnected (${code}): ${reason}`));
    }
  }

  /** @param {string} opId */
  function cancelTransfer(opId) {
    if (admission.cancel(opId)) return { ok: true, opId, cancelled: true, state: 'ABORTED' };
    const entry = wal.getEntry(opId);
    if (!entry) throw createCloudError('TRANSFER_NOT_FOUND', `Unknown transfer opId: ${opId}`);
    if (isTerminalWalState(entry.state)) return { ok: true, opId, state: entry.state, alreadyTerminal: true };
    if (!canCancelTransfer(entry.state)) {
      throw createCloudError('TRANSFER_ALREADY_COMMITTED', `Cannot cancel committed/committing transfer (${entry.state}); use transfer-recover instead`);
    }
    admission.cancelStarted(opId);
    return { ok: true, opId, cancelled: true };
  }

  /** @param {WalEntry} entry */
  async function settleCreditHoldIfHeld(entry) {
    // A retryable release is independent of session ownership. reconcileCredits
    // persists the intent before doing I/O and the boot reconciler resumes it.
    await reconcileCredits(buildPathContext(), entry, false).catch((err) => {
      const pending = wal.getEntry(entry.opId);
      if (pending?.creditState !== 'settling') throw err;
      emitUpdate(pending, { settlementPending: true });
    });
  }

  /** @param {WalEntry} entry @param {string} reasonCode @param {string} [reasonMessage] */
  function rollbackPreCommit(entry, reasonCode, reasonMessage) {
    return rollbackTransfer(buildPathContext(), entry, reasonCode, reasonMessage);
  }

  /**
   * Active wake + idempotent commit replay loop for v1 `local-to-cloud` (R2-B1).
   * @param {WalEntry} entry
   * @param {import('../provider/cloud-provider').CloudProvider} provider
   * @param {import('../provider/cloud-provider').CloudRequestContext} reqCtx
   * @param {Record<string, unknown> | undefined} [initialActivation]
   */
  async function waitV1Activation(entry, provider, reqCtx, initialActivation) {
    let activation = initialActivation;
    const isReady = () => isV1ActivationReady(
      /** @type {{ status?: string, botStateStatus?: string } | undefined} */ (activation),
      'local-to-cloud',
      entry.entityKind,
      false,
    );
    if (isReady()) return { ready: true, activation };
    const startMs = nowFn();
    let virtualElapsedMs = 0;
    for (let attempt = 0; attempt < activationMaxAttempts; attempt += 1) {
      reqCtx.signal?.throwIfAborted();
      await provider.ensureRuntimeAwake(reqCtx, entry.dstTarget.spaceId);
      const replayed = await provider.commitSwitch(reqCtx, entry.opId, {
        spaceId: entry.dstTarget.spaceId,
        idempotentReplay: true,
      });
      checkCommit(entry, replayed);
      activation = /** @type {Record<string, unknown> | undefined} */ (replayed.activation);
      if (isReady()) {
        return { ready: true, activation, serverEpoch: typeof replayed.serverEpoch === 'number' ? replayed.serverEpoch : undefined };
      }
      const elapsedMs = Math.max(nowFn() - startMs, virtualElapsedMs);
      const remainingMs = activationDeadlineMs - elapsedMs;
      if (attempt + 1 >= activationMaxAttempts || remainingMs <= 0) break;
      if (activationInitialDelayMs > 0) {
        const rawDelay = Math.round(activationInitialDelayMs * (DEFAULT_ACTIVATION_BACKOFF_FACTOR ** attempt));
        const delayMs = Math.max(1, Math.min(activationMaxDelayMs, rawDelay, remainingMs));
        await sleep(delayMs, reqCtx.signal);
        virtualElapsedMs += delayMs;
      }
    }
    return { ready: false, activation };
  }

  /** @param {WalEntry} entry */
  async function probeDestinationDataPlane(entry) {
    if (options.probeDataPlane) return options.probeDataPlane(entry);
    if (entry.protocolMode === 'v2') return { ok: false, reasonCode: 'DATA_PLANE_PROBE_MISSING' };
    if (entry.direction === 'cloud-to-local') {
      if (!entry.cloudRequested) return { ok: entry.placementConfirmed === true };
      const info = await daemonBridge.getPlacement(entry);
      return { ok: info.ok === true && info.state === 'ACTIVE' && info.rawSessionId === entry.targetNativeSessionId &&
        info.targetThroughSeq === entry.targetThroughSeq, reasonCode: 'DAEMON_SESSION_NOT_READY' };
    }
    if (entry.cloudRequested) return verifyRemoteSession(buildPathContext(), entry, false);
    const { provider, reqCtx } = await resolveCloudForEntry(entry);
    const check = reqCtx && await provider?.probeSpace?.(reqCtx, entry.dstTarget.spaceId);
    return { ok: check?.state === 'ready' && check.compatible === true, reasonCode: 'DATA_PLANE_PROBE_MISSING' };
  }

  /** @param {WalEntry} entry */
  async function runPostCommitHydration(entry) {
    try {
      const ack = await awaitRendererResponse(entry, 'ui_hydrated', { postCommit: true, timeoutMs: hydrationTimeoutMs });
      if (ack.hydrated !== true) {
        const errCode = ack.errorCode || 'UI_HYDRATION_FAILED';
        const unhealthy = wal.transition(entry.opId, {
          state: WAL_STATES.COMMITTED_UNHEALTHY,
          lastErrorCode: errCode,
          lastErrorMessage: ack.errorMessage || 'Renderer reported hydration failure',
        });
        emitUpdate(unhealthy, { destinationVerified: false });
        return { ok: false, state: unhealthy.state, code: errCode, message: unhealthy.lastErrorMessage || 'UI hydration failed', entry: unhealthy, destinationVerified: false };
      }
    } catch (err) {
      const code = errorCodeOf(err) || 'UI_HYDRATION_FAILED';
      const nextState = code === 'RENDERER_DISCONNECTED_POST_COMMIT' ? WAL_STATES.COMMITTED_PENDING_HYDRATION : WAL_STATES.COMMITTED_UNHEALTHY;
      const updated = wal.transition(entry.opId, {
        state: nextState,
        activeNonce: null,
        activeNonceStage: null,
        lastErrorCode: code,
        lastErrorMessage: err instanceof Error ? err.message : String(err),
      });
      emitUpdate(updated, { destinationVerified: false });
      return { ok: false, state: updated.state, code, message: updated.lastErrorMessage || code, entry: updated, destinationVerified: false };
    }

    const completed = wal.transition(entry.opId, {
      state: WAL_STATES.COMPLETED,
      activeNonce: null,
      activeNonceStage: null,
      lastErrorCode: null,
      lastErrorMessage: null,
    });
    options.onV2Mutation?.();
    emitUpdate(completed, { destinationVerified: true });
    return { ok: true, state: completed.state, entry: completed, destinationVerified: true };
  }

  /**
   * @param {AbortSignal} [signal] Cancellable preparation only. Cleanup must outlive the caller.
   * @returns {import('./transfer-paths').TransferPathContext}
   */
  function buildPathContext(signal) {
    return {
      wal,
      daemonBridge,
      signingKeys,
      signal,
      nowFn,
      consentTimeoutMs,
      hydrationTimeoutMs,
      resolveCloudForEntry,
      resolveCloudForTarget: options.resolveCloudAccess,
      dispatchPeerRpc: options.dispatchPeerRpc,
      resolvePeerSignerId: options.resolvePeerSignerId,
      signHandoffCert: options.signHandoffCert,
      inspectEmptyCatalog: options.inspectEmptyCatalog,
      syncTargetModels: options.syncTargetModels,
      onReadinessProgress: options.onReadinessProgress,
      // On a cancellable transition an observer may synchronously stop the
      // transfer. Do not dispatch the next effect after notifying it.
      emitUpdate: (entry, event) => {
        emitUpdate(entry, event);
        if (canCancelTransfer(entry.state)) signal?.throwIfAborted();
      },
      awaitRendererResponse,
      waitV1Activation,
      probeDestinationDataPlane,
      runPostCommitHydration,
      settleCreditHoldIfHeld,
      onV2Mutation: options.onV2Mutation,
      abortRemoteShadow: options.abortRemoteShadow,
      uploadBundle: options.uploadBundle,
      stageV2Shadow: options.stageV2Shadow,
      activateV2Destination: options.activateV2Destination,
      exportFromCloud: options.exportFromCloud,
    };
  }

  /** @returns {import('./transfer-recovery').RecoveryContext} */
  function buildRecoveryContext() {
    return {
      ...buildPathContext(), resolveCloudAccess: resolveCloudForEntry, rollbackPreCommit, inFlightOps,
    };
  }

  /** @param {StartTransferRequest} req @param {{ parent: WalEntry, snapshot?: Record<string, unknown> }} [reverse] */
  function beginTransfer(req, reverse) {
    admission.assertAvailable(req, reverse?.parent.opId);
    const { protocolMode, direction } = resolveProtocolAndDirection(req.srcTarget, req.dstTarget);
    assertBotAutomationsSafeForTransfer(req, protocolMode);

    const opId = req.opId || `op-${crypto.randomUUID()}`;
    const now = nowFn();
    const inheritedOrigin = direction === 'cloud-to-cloud'
      ? wal.listEntries().reverse().find((row) => (
        row.state === WAL_STATES.COMPLETED
        && row.originWorkspaceId
        && (row.targetClientSessionKey === req.entityId
          || (req.sourceNativeSessionId && row.targetNativeSessionId === req.sourceNativeSessionId))
      ))
      : undefined;
    return wal.upsertEntry({
      opId,
      entityId: req.entityId,
      entityKind: req.entityKind,
      direction,
      protocolMode,
      sourceNativeSessionId: req.sourceNativeSessionId ?? (req.entityKind === 'session' ? req.entityId : undefined),
      logicalEntityId: req.entityKind === 'bot' ? req.entityId : (req.sourceNativeSessionId ?? req.entityId),
      ...(inheritedOrigin?.originWorkspaceId ? { originWorkspaceId: inheritedOrigin.originWorkspaceId } : {}),
      ...(inheritedOrigin?.originWorkspaceTitle ? { originWorkspaceTitle: inheritedOrigin.originWorkspaceTitle } : {}),
      reverseOf: reverse?.parent.opId, coldExport: req.coldExport === true,
      srcTarget: buildAuthoritativeTargetSummary(req.srcTarget, primaryOrigin),
      dstTarget: buildAuthoritativeTargetSummary(req.dstTarget, primaryOrigin),
      localGen: req.localGen ?? 0,
      nextLocalGen: null,
      serverEpoch: req.serverEpoch ?? null,
      nextServerEpoch: null,
      state: WAL_STATES.PREFLIGHT,
      frozenSnapshotDigest: null,
      frozenSnapshotPath: null,
      activeNonce: null,
      activeNonceStage: null,
      creditHoldId: null,
      creditRefundReceiptId: null,
      shadowWorktreePath: null,
      shadowRepoPath: null,
      shadowBranchName: null,
      targetThroughSeq: null,
      targetClientSessionKey: null,
      handoffCert: null,
      v1Receipt: null,
      forkedEntityId: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      createdAtMs: now,
      updatedAtMs: now,
    });
  }

  /** @param {StartTransferRequest} req @param {{ parent: WalEntry, snapshot?: Record<string, unknown> }} [reverse] */
  async function startTransfer(req, reverse) {
    const initialEntry = beginTransfer(req, reverse);
    const { opId, protocolMode, direction } = initialEntry;
    inFlightOps.add(opId);
    const active = admission.track(opId, req.accountSignal, error => clearWaiter(opId)?.reject(error));
    emitUpdate(initialEntry);

    const pctx = buildPathContext(active.signal);
    if (reverse?.snapshot && reverse.parent.frozenSnapshotDigest) {
      const snapshot = reverse.snapshot;
      const rootDigest = reverse.parent.frozenSnapshotDigest;
      pctx.exportFromCloud = async () => ({ snapshot, rootDigest, throughSeq: reverse.parent.targetThroughSeq ?? 0 });
    }
    try {
      active.signal.throwIfAborted();
      if (direction === 'cloud-to-cloud') return await executeCloudToCloud(pctx, initialEntry, req);
      if (direction === 'local-to-peer') return await executeLocalToPeer(pctx, initialEntry);
      if (direction === 'peer-to-local') return await executePeerToLocal(pctx, initialEntry);
      if (protocolMode === 'v2' && !options.probeDataPlane) {
        throw createCloudError('CAPABILITY_UNAVAILABLE', 'No destination probe for peer handoff');
      }
      if (protocolMode === 'v2') return await executeV2Transfer(pctx, initialEntry, req);
      if (direction === 'local-to-cloud') return await executeV1LocalToCloud(pctx, initialEntry, req);
      return await executeV1CloudToLocal(pctx, initialEntry, req);
    } catch (err) {
      const latest = wal.getEntry(opId) || initialEntry;
      const errCode = errorCodeOf(err) || 'TRANSFER_FAILED';
      const errMsg = err instanceof Error ? err.message : String(err);
      if (latest.protocolMode === 'v1' && latest.state === WAL_STATES.COMMITTING) {
        const reconciled = await reconcileAmbiguousV1Entry(buildRecoveryContext(), latest, errCode);
        return {
          ok: false,
          state: reconciled.nextState,
          code: errCode,
          message: errMsg,
          entry: reconciled.entry,
          refundReceiptId: reconciled.entry.creditRefundReceiptId,
          destinationVerified: false,
        };
      }
      if (!isCommittedWalState(latest.state) && !isTerminalWalState(latest.state)) {
        const rolled = isMultiTargetDirection(latest.direction)
          ? await abortMultiTargetPreCommit(buildPathContext(), latest, errCode, errMsg)
          : await rollbackPreCommit(latest, errCode, errMsg);
        return { ok: false, state: rolled.state, code: errCode, message: errMsg, entry: rolled, refundReceiptId: rolled.creditRefundReceiptId, destinationVerified: false };
      }
      throw err;
    } finally {
      inFlightOps.delete(opId);
      active.release();
    }
  }

  /** @param {{ opId: string, action: 'retryActivation' | 'returnToLocal' | 'forceTakeoverFork', newEntityId?: string, displayName?: string }} req */
  async function recoverTransfer(req) {
    const entry = wal.getEntry(req.opId);
    if (!entry) throw createCloudError('TRANSFER_NOT_FOUND', `Unknown transfer opId: ${req.opId}`);
    if (inFlightOps.has(req.opId)) throw createCloudError('ENTITY_TRANSFER_IN_PROGRESS', 'Transfer is still running');
    if (entry.reverseOpId) {
      const child = wal.getEntry(entry.reverseOpId);
      if (child && !isTerminalWalState(child.state)) {
        throw createCloudError('ENTITY_TRANSFER_IN_PROGRESS', 'A return transfer is already active', { activeOpId: child.opId });
      }
    }
    inFlightOps.add(req.opId);
    try {
      const rctx = buildRecoveryContext();
      if (req.action === 'retryActivation') return await recoverRetryActivation(rctx, entry);
      if (req.action === 'returnToLocal') {
        const plan = await planReturnToLocal(rctx, entry);
        const result = await startTransfer({
          opId: plan.opId, srcTarget: entry.dstTarget, dstTarget: entry.srcTarget,
          entityId: entry.entityId, entityKind: entry.entityKind,
          sourceNativeSessionId: entry.targetNativeSessionId, localGen: entry.nextLocalGen ?? entry.localGen + 1,
          serverEpoch: entry.nextServerEpoch,
        }, { parent: entry, snapshot: plan.snapshot });
        return { ...result, action: req.action, sourceMode: plan.sourceMode, returnOpId: plan.opId };
      }
      if (req.action === 'forceTakeoverFork') {
        return await recoverForceTakeoverFork(rctx, entry, { newEntityId: req.newEntityId, displayName: req.displayName });
      }
      throw createCloudError('RECOVERY_UNKNOWN_ACTION', `Unknown recovery action: ${String(req.action)}`);
    } finally {
      inFlightOps.delete(req.opId);
    }
  }

  return {
    startTransfer,
    /**
     * @param {import('./transfer-admission').Identity} identity
     * @param {(signal: AbortSignal) => Promise<StartTransferRequest>} prepare
     */
    prepareAndStart: (identity, prepare) => admission.run(identity, prepare, startTransfer),
    /** @param {string} opId */
    statusForUi(opId) {
      const entry = wal.getEntry(opId);
      return entry ? liveView(entry) : admission.view(opId);
    },
    cancelTransfer,
    respondTransfer,
    recoverTransfer,
    reconcileOnBoot: () => reconcilePendingTransfers(buildRecoveryContext()),
    reconcileCreditReleases: (/** @type {{connectionId:string, spaceId:string}} */ scope) =>
      reconcilePendingTransfers(buildRecoveryContext(), scope),
    notifyRendererDisconnected,
    subscribeStateChanged,
    getActiveTransferCount: () => admission.size + activeTransfersForUi(wal.listPendingEntries()).length,
    listTransfersForUi: () => wal.listEntries().map(liveView),
    getTransfer: (/** @type {string} */ opId) => wal.getEntry(opId),
    signingPublicKey: signingKeys.publicKey,
    signingKeyId: signingKeys.keyId,
  };
}

module.exports = {
  createTransferEngine,
};
