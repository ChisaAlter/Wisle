'use strict';

/**
 * Unified Execution Switch Engine (`src/main/cloud/execution-switch.js`).
 * Single deep module: durable state/freeze, idempotency, verified:true checks,
 * LocalDesktopHostTransport + DockerSandboxHostTransport, narrow whaleCodec hook.
 */

const crypto = require('node:crypto');
const path = require('node:path');
const CONTRACT = require('../../shared/execution-switch-contract.json');
const { createCloudError, errorMessageOf, isPlainObject, normalizeNonEmptyId } = require('./crypto-envelope');
const { computeBundleSha256, packLocalSessionToBundle } = require('./portable-bundle');
const { buildImmutableRootManifest, computeRootDigest, stageBundleToLocalHiddenDir, activateLocalStagedSession, discardLocalStagedSession, validateImmutableRootManifest } = require('./portable-bundle-staging');
const { sha256EqualHex } = require('./portable-bundle-jsonl');
const { createSwitchStateStore, isUnknownOutcomeError, normalizeHostDescriptor, validateVerifiedReceipt } = require('./execution-switch-store');
const { buildPendingWorkspaceBinding, findMissingBoundWorkspaceDir, isSyncableLocalWorkspaceDir, packLocalWorkspace, recordCommittedWorkspaceBinding, resolveTargetCwdFromBinding } = require('./workspace-sync');
const { syncBotFenceOnCloudToLocalCommit, syncBotFenceOnConfirmedAbort, syncBotFenceOnLocalToCloudCommit } = require('./whale-switch-fencing');

const UNKNOWN_PENDING_STATE = 'UNKNOWN_PENDING_CONFIRMATION';
const VALID_RESOURCE_KINDS = new Set(CONTRACT.resourceKinds);
const TERMINAL_STATES = new Set(CONTRACT.terminalStates);

/** @param {unknown} v @returns {Record<string, any> | null} */
const asObj = (v) => (isPlainObject(v) ? /** @type {Record<string, any>} */ (v) : null);
/** @param {unknown} value @returns {string} */
const trimStr = (value) => (typeof value === 'string' ? value.trim() : '');
/** @param {Record<string, any> | null} local */
const isSettledLocalOperation = (local) => Boolean(
  local && TERMINAL_STATES.has(local.state) && (local.state !== 'COMMITTED' || local.direction !== 'cloud-to-local' || local.activated),
);

/** @param {string} dshHome @param {Record<string, any>} params @returns {string} */
function resolveDefaultLocalBotCwd(dshHome, params) {
  const wd = params.rootManifest?.whaleDomain;
  const rawFolder = trimStr(params.preallocatedTargetIds?.botFolder)
    || trimStr(wd?.folder)
    || trimStr(wd?.botFolder)
    || trimStr(params.resourceId);
  if (!rawFolder || /[/\\\0]/.test(rawFolder) || rawFolder === '.' || rawFolder === '..') return '';
  return path.join(dshHome, 'data', 'bots', rawFolder);
}

/** @param {Record<string, any> | undefined} codec @param {'sealBotDomainState' | 'hydrateBotDomainState'} method */
function requireWhaleCodecMethod(codec, method) {
  if (!codec || typeof codec[method] !== 'function') {
    throw createCloudError('WHALE_CODEC_UNAVAILABLE', `Whale domain codec method ${method} is required for bot switch`);
  }
  return codec[method];
}

/** @param {Record<string, any>} params */
class LocalDesktopHostTransport {
  /** @param {{ store: ReturnType<typeof createSwitchStateStore>, clientVersion?: string, drainLocalWrites?: (k: string, id: string, op: string) => Promise<void> | void, now?: () => number }} deps */
  constructor(deps) {
    this.store = deps.store;
    this.clientVersion = deps.clientVersion || '0.4.0';
    this.drainLocalWrites = deps.drainLocalWrites;
    this.now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  }

  /** @param {Record<string, any>} params */
  async freezeAndExport(params) {
    const dshHome = this.store.getDshHome();
    const existingFreeze = this.store.getFreeze(params.resourceKind, params.resourceId);
    if (existingFreeze && existingFreeze.operationId !== params.operationId) {
      throw existingFreeze.retired
        ? createCloudError(CONTRACT.errorCodes.staleLeaseEpoch, 'Local source has already retired to a newer epoch')
        : createCloudError('RESOURCE_FROZEN', `Resource ${params.resourceId} is frozen by switch ${existingFreeze.operationId}`);
    }
    this.store.setFreeze({
      operationId: params.operationId, resourceKind: params.resourceKind, resourceId: params.resourceId,
      sourceEpoch: params.sourceEpoch, frozenAtMs: this.now(), retired: false,
    });
    if (typeof this.drainLocalWrites === 'function') await this.drainLocalWrites(params.resourceKind, params.resourceId, params.operationId);
    let whaleDomain = null;
    if (params.resourceKind === 'bot') {
      const sealBotDomainState = requireWhaleCodecMethod(params.whaleCodec, 'sealBotDomainState');
      whaleDomain = await sealBotDomainState({ dshHome, operationId: params.operationId, botId: params.resourceId, sourceEpoch: params.sourceEpoch });
    }
    const sessionId = trimStr(params.sourceRawSessionId) || params.resourceId;
    const packed = packLocalSessionToBundle({
      dshHome, sessionId, spaceId: params.spaceId, cwd: params.cwd, title: params.title,
      upToSeq: params.upToSeq, expectedAgentPreset: params.expectedAgentPreset,
      workspaceRef: params.workspaceRef, modelContext: params.modelContext, clientVersion: this.clientVersion, now: this.now,
    });
    const packedWs = params.resourceKind !== 'bot' && isSyncableLocalWorkspaceDir(params.cwd, dshHome) ? packLocalWorkspace(params.cwd) : null;
    const workspace = packedWs && packedWs.fileCount > 0 ? { ...packedWs, localCwd: path.resolve(params.cwd) } : null;
    const logicalSessionId = trimStr(params.logicalSessionId) || sessionId;
    const rootManifest = buildImmutableRootManifest({
      operationId: params.operationId, sourceEpoch: params.sourceEpoch, parentRootDigest: params.parentRootDigest ?? null,
      watermarks: { capturedAtMs: this.now(), sessionTailSeqs: { [logicalSessionId]: packed.tailSeq } },
      sessions: [{
        logicalSessionId, rawSessionId: packed.localSessionId, tailSeq: packed.tailSeq,
        bundleSha256: packed.bundleSha256, eventCount: packed.eventCount,
        attachments: (packed.manifest.attachments || []).map((/** @type {any} */ a) => ({ sha256: a.sha256, bytes: a.bytes, kind: a.kind })),
      }],
      whaleDomain,
    });
    return { packed, rootManifest, rootDigest: computeRootDigest(rootManifest), whaleDomain, tailSeq: packed.tailSeq, workspace };
  }

  /** @param {Record<string, any>} params */
  async prepareAndVerify(params) {
    const dshHome = this.store.getDshHome();
    let effectiveTargetCwd = trimStr(params.targetCwd);
    const rawSessionId = params.preallocatedTargetIds?.rawSessionId;
    if (params.resourceKind === 'bot') {
      const hydrateBotDomainState = requireWhaleCodecMethod(params.whaleCodec, 'hydrateBotDomainState');
      await hydrateBotDomainState({
        dshHome, operationId: params.operationId, botId: params.resourceId,
        rootManifest: params.rootManifest, rootDigest: params.rootDigest,
        whaleDomain: params.rootManifest?.whaleDomain ?? null,
        preallocatedHomeSessionId: rawSessionId ?? null,
        targetHost: params.targetHost ?? null, staging: true,
      });
      if (!effectiveTargetCwd) effectiveTargetCwd = resolveDefaultLocalBotCwd(dshHome, params);
    }
    const targetInstanceId = params.targetInstanceId || 'local-desktop';
    const cwdOpt = effectiveTargetCwd || undefined;
    const receipt = stageBundleToLocalHiddenDir(params.bundle, {
      dshHome, operationId: params.operationId, localSessionId: rawSessionId || params.targetSessionId,
      targetCwd: cwdOpt, expectedRootDigest: params.rootDigest, targetInstanceId,
      expectedAgentPreset: params.expectedAgentPreset, expectedPlacement: params.expectedPlacement, compression: params.compression === 'none' ? 'none' : 'zstd',
      workspaceSnapshot: params.workspaceSnapshot, baselineFiles: params.baselineFiles, conflictPolicy: params.conflictPolicy, now: this.now,
    });
    return validateVerifiedReceipt(receipt, {
      operationId: params.operationId, rawSessionId,
      rootDigest: params.rootDigest, targetMode: 'local', targetInstanceId, cwd: cwdOpt,
    });
  }

  /** @param {Record<string, any>} params */
  activate(params) {
    const activated = activateLocalStagedSession({
      dshHome: this.store.getDshHome(), operationId: params.operationId,
      expectedRootDigest: params.rootDigest, expectedRawSessionId: params.rawSessionId,
      leaseEpoch: params.leaseEpoch, now: this.now,
    });
    this.store.clearFreezeForActivatedTarget(params.resourceKind, params.resourceId, params.leaseEpoch ?? null);
    return activated;
  }

  /** @param {Record<string, any>} params */
  discard(params) {
    const res = discardLocalStagedSession({ dshHome: this.store.getDshHome(), operationId: params.operationId });
    const src = params.confirmedAborted === true ? params.unfreezeSource : null;
    const unfrozen = src ? this.store.unfreezeIfAborted(src.resourceKind, src.resourceId, params.operationId, src.sourceEpoch) : false;
    return { ...res, unfrozen };
  }
}

/** @param {Record<string, any>} exported @param {Record<string, any>} bundle @param {Record<string, any>} params @param {() => number} nowFn */
function resolveCloudExportRoot(exported, bundle, params, nowFn) {
  const manifest = asObj(bundle.manifest) || {};
  const digest = asObj(manifest.eventsDigest) || {};
  const eventCount = Number.isInteger(digest.eventCount) ? Number(digest.eventCount) : 0;
  const tailSeq = Number.isInteger(exported.tailSeq)
    ? Number(exported.tailSeq)
    : (Number.isInteger(digest.lastSeq) ? Number(digest.lastSeq) : eventCount - 1);
  const existingManifest = asObj(exported.rootManifest);
  const exportedWhaleDomain = asObj(exported.whaleDomain);
  if (existingManifest) {
    const merged = exportedWhaleDomain && !existingManifest.whaleDomain
      ? { ...existingManifest, whaleDomain: exportedWhaleDomain }
      : existingManifest;
    const rootDigest = exportedWhaleDomain && !existingManifest.whaleDomain
      ? computeRootDigest(merged)
      : validateImmutableRootManifest(merged, trimStr(exported.rootDigest) || undefined);
    return { rootManifest: merged, rootDigest, tailSeq, eventCount, whaleDomain: asObj(merged.whaleDomain) || null };
  }
  const logicalSessionId = trimStr(params.logicalSessionId) || params.resourceId;
  const rawAtts = Array.isArray(manifest.attachments) ? manifest.attachments : [];
  const rootManifest = buildImmutableRootManifest({
    operationId: params.operationId, sourceEpoch: params.sourceEpoch, parentRootDigest: params.parentRootDigest ?? null,
    watermarks: { capturedAtMs: nowFn(), sessionTailSeqs: { [logicalSessionId]: tailSeq } },
    sessions: [{
      logicalSessionId, rawSessionId: params.sourceRawSessionId, tailSeq,
      bundleSha256: String(bundle.bundleSha256), eventCount,
      attachments: rawAtts.map((/** @type {any} */ a) => ({ sha256: a.sha256, bytes: a.bytes, kind: a.kind })),
    }],
    ...(exportedWhaleDomain ? { whaleDomain: exportedWhaleDomain } : {}),
  });
  return { rootManifest, rootDigest: computeRootDigest(rootManifest), tailSeq, eventCount, whaleDomain: exportedWhaleDomain };
}

/** @param {unknown} res @returns {Record<string, any>} */
function unwrapSwitchEnvelope(res) {
  const obj = asObj(res);
  if (!obj) return {};
  const sw = asObj(obj.switch);
  if (!sw) return obj;
  return {
    ...sw,
    ...(obj.replayed !== undefined ? { replayed: obj.replayed } : {}),
    ...(asObj(obj.placement) && !asObj(sw.placement) ? { placement: obj.placement } : {}),
    ...(asObj(obj.verifiedReceipt) && !asObj(sw.verifiedReceipt) ? { verifiedReceipt: obj.verifiedReceipt } : {}),
  };
}

/** @param {Record<string, any> | null | undefined} raw */
function toWireBundlePayload(raw) {
  const b = asObj(raw?.bundle) || asObj(raw);
  if (!b) return undefined;
  return { bundleSha256: b.bundleSha256, manifest: b.manifest, eventsGzipBase64: b.eventsGzipBase64, blobs: asObj(b.blobs) || {} };
}

/**
 * Real cloud sandbox host transport communicating via Wisle-Cloud control plane APIs.
 */
class DockerSandboxHostTransport {
  /** @param {{ apiClient: any, now?: () => number }} deps */
  constructor(deps) { this.apiClient = deps.apiClient; this.now = typeof deps.now === 'function' ? deps.now : () => Date.now(); }
  /** @param {{ serverOrigin: string, accessToken: string }} auth @param {string} sp @param {Record<string, any>} body */
  async createOrReplay(auth, sp, body) { return unwrapSwitchEnvelope(await this.apiClient.createOrReplaySwitch(auth.serverOrigin, auth.accessToken, sp, body)); }
  /** @param {{ serverOrigin: string, accessToken: string }} auth @param {string} sp @param {string} op */
  async getOperation(auth, sp, op) { return unwrapSwitchEnvelope(await this.apiClient.getSwitchOperation(auth.serverOrigin, auth.accessToken, sp, op)); }
  /** @param {{ serverOrigin: string, accessToken: string }} auth @param {string} sp @param {string} op @param {Record<string, any>} body */
  async seal(auth, sp, op, body) { return unwrapSwitchEnvelope(await this.apiClient.sealSwitchOperation(auth.serverOrigin, auth.accessToken, sp, op, body)); }
  /** @param {{ serverOrigin: string, accessToken: string }} auth @param {string} sp @param {string} op @param {Record<string, any>} body */
  async commit(auth, sp, op, body) { return unwrapSwitchEnvelope(await this.apiClient.commitSwitchOperation(auth.serverOrigin, auth.accessToken, sp, op, body)); }
  /** @param {{ serverOrigin: string, accessToken: string }} auth @param {string} sp @param {string} op @param {Record<string, any>} body */
  async abort(auth, sp, op, body) { return unwrapSwitchEnvelope(await this.apiClient.abortSwitchOperation(auth.serverOrigin, auth.accessToken, sp, op, body)); }

  /** @param {{ serverOrigin: string, accessToken: string }} auth @param {Record<string, any>} params */
  async freezeAndExportActive(auth, params) {
    const rawExported = await this.apiClient.exportActiveSessionBundle(
      auth.serverOrigin, auth.accessToken, params.spaceId, params.sourceRawSessionId,
      { operationId: params.operationId, freezeOperationId: params.operationId, ...(params.includeWorkspace ? { includeWorkspace: true } : {}), ...(Number.isInteger(params.upToSeq) ? { upToSeq: params.upToSeq } : {}), ...(asObj(params.workspaceRef) ? { workspaceRef: params.workspaceRef } : {}) },
    );
    const exported = asObj(rawExported);
    if (!exported) throw createCloudError('SESSION_ACTIVE_EXPORT_FAILED', 'Cloud active export returned invalid response');
    const bundle = asObj(exported.bundle) || exported;
    if (!asObj(bundle.manifest) || typeof bundle.bundleSha256 !== 'string') {
      throw createCloudError('SESSION_ACTIVE_EXPORT_FAILED', 'Cloud active export did not return a verifiable Portable Bundle');
    }
    return { bundle, workspaceSnapshot: asObj(exported.workspaceSnapshot) || null, ...resolveCloudExportRoot(exported, bundle, params, this.now) };
  }

  /** @param {{ serverOrigin: string, accessToken: string }} auth @param {string} sp @param {string} op @param {Record<string, any>} body @param {Record<string, any>} expected */
  async prepareAndVerify(auth, sp, op, body, expected) {
    const res = await this.apiClient.prepareSwitchOperation(auth.serverOrigin, auth.accessToken, sp, op, body);
    const sw = unwrapSwitchEnvelope(res);
    const rawReceipt = asObj(sw.verifiedReceipt) || asObj(asObj(res)?.verifiedReceipt) || sw;
    return { remote: sw, verifiedReceipt: validateVerifiedReceipt(rawReceipt, expected) };
  }
}

/** @param {Record<string, any>} payload @param {string} spaceId @param {Record<string, any>} deps */
function resolveSwitchHosts(payload, spaceId, deps) {
  const rawDirection = trimStr(payload.direction);
  const explicitTarget = typeof payload.target === 'string' ? payload.target.trim() : trimStr(asObj(payload.targetHost)?.kind);
  const explicitSource = typeof payload.source === 'string' ? payload.source.trim() : trimStr(asObj(payload.sourceHost)?.kind);
  const targetKind = explicitTarget || (rawDirection === 'cloud-to-local' ? 'local' : 'cloud-sandbox');
  const sourceKind = explicitSource || (targetKind === 'local' ? 'cloud-sandbox' : 'local');
  if (sourceKind === targetKind) throw createCloudError('VALIDATION_ERROR', `Source and target host kind cannot both be ${sourceKind}`);
  const localDeviceId = trimStr(deps.getDeviceId?.()) || 'local-desktop';
  const defaultHost = (/** @type {string} */ kind) => ({ kind, ...(kind === 'local' ? { hostId: localDeviceId } : { spaceId }) });
  const sourceHost = normalizeHostDescriptor(payload.sourceHost || defaultHost(sourceKind), sourceKind);
  const targetHost = normalizeHostDescriptor(payload.targetHost || defaultHost(targetKind), targetKind);
  return { sourceHost, targetHost, direction: sourceHost.kind === 'local' ? 'local-to-cloud' : 'cloud-to-local' };
}

/** @param {Record<string, any>} payload @param {string} resourceId */
function extractSwitchPayloadExtras(payload, resourceId) {
  return {
    sourceRawSessionId: trimStr(payload.sourceRawSessionId || payload.cloudSessionId || payload.sessionId) || resourceId,
    logicalSessionId: trimStr(payload.logicalSessionId) || resourceId,
    parentRootDigest: payload.parentRootDigest ?? null,
    sourceCwd: trimStr(payload.cwd || payload.workspacePath) || undefined,
    title: trimStr(payload.title) || undefined,
    upToSeq: Number.isInteger(payload.upToSeq) ? Number(payload.upToSeq) : undefined,
    workspaceRef: asObj(payload.workspaceRef) || undefined,
    modelContext: asObj(payload.modelContext) || undefined,
    expectedPlacement: asObj(payload.expectedPlacement) || undefined,
    compression: payload.compression === 'none' ? 'none' : 'zstd',
    conflictPolicy: payload.conflictPolicy === 'overwrite' ? 'overwrite' : 'fail',
    allowSessionOnlyFallback: payload.allowSessionOnlyFallback === true,
  };
}

/** @param {unknown} raw @returns {number | undefined} */
function parseOptionalPositiveEpoch(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const epoch = Number(raw);
  if (!Number.isInteger(epoch) || epoch < 1) throw createCloudError('VALIDATION_ERROR', 'sourceEpoch must be a positive integer');
  return epoch;
}

/** @param {Record<string, any>} payload @param {string} direction */
function resolveNormalizedTargetCwd(payload, direction) {
  const raw = trimStr(payload.targetCwd || payload.targetWorkspacePath) || undefined;
  if (!raw) return undefined;
  const isCrossPlatformPosix = direction === 'cloud-to-local'
    && process.platform === 'win32'
    && raw.startsWith('/') && !raw.startsWith('//');
  return isCrossPlatformPosix ? undefined : raw;
}

/** @param {Record<string, any>} payload @param {string} direction @param {string} resourceKind @param {string} spaceId @param {Record<string, any>} extras @param {Record<string, any>} deps */
function resolveWorkspaceTargetForRequest(payload, direction, resourceKind, spaceId, extras, deps) {
  const canLookup = direction === 'cloud-to-local' && resourceKind !== 'bot' && typeof deps.getWorkspaceBinding === 'function';
  const workspaceBinding = canLookup
    ? deps.getWorkspaceBinding({ spaceId, cloudRawSessionId: extras.sourceRawSessionId, logicalSessionId: extras.logicalSessionId })
    : null;
  const dshHome = typeof deps.getDshHome === 'function' ? deps.getDshHome() : null;
  const explicitTargetCwd = resolveNormalizedTargetCwd(payload, direction);
  const targetCwd = resolveTargetCwdFromBinding(explicitTargetCwd, workspaceBinding, dshHome);
  if (canLookup && !targetCwd) {
    // BUG-010: never silently degrade a bound project to the scratch `no-workspace` dir (which would retire the cloud session
    // without delivering its code). Fail closed BEFORE anything is frozen/created so the cloud session stays fully intact.
    const missingDir = findMissingBoundWorkspaceDir(workspaceBinding, dshHome);
    if (missingDir) {
      throw createCloudError('WORKSPACE_TARGET_CWD_MISSING', `The original local project directory no longer exists or is not a directory: ${missingDir}. Choose a local directory (targetCwd) and retry; the cloud session was left untouched.`);
    }
  }
  // BUG-012: baseline hashes describe the files of the ORIGINAL bound directory only. When the user re-targets to a different
  // directory, comparing that baseline against the new dir would flag every file as a bogus local conflict ("deleted locally").
  const effectiveBinding = workspaceBinding && targetCwd && !isSameLocalPath(workspaceBinding.localCwd, targetCwd)
    ? { ...workspaceBinding, baselineFiles: {} }
    : workspaceBinding;
  return { workspaceBinding: effectiveBinding, targetCwd };
}

/** @param {unknown} a @param {unknown} b */
function isSameLocalPath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a.trim() || !b.trim()) return false;
  const norm = (/** @type {string} */ p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  return norm(a) === norm(b);
}

/** @param {Record<string, any>} payload @param {Record<string, any>} deps */
function normalizeStartSwitchRequest(payload, deps) {
  if (!asObj(payload)) throw createCloudError('VALIDATION_ERROR', 'startSwitch payload must be an object');
  if (Object.prototype.hasOwnProperty.call(payload, 'dshHome') && payload.dshHome !== undefined) {
    throw createCloudError('VALIDATION_ERROR', 'dshHome override is not allowed');
  }
  const spaceId = normalizeNonEmptyId(payload.spaceId || deps.getActiveSpaceId?.(), 'spaceId', 128);
  const resourceKind = trimStr(payload.resourceKind) || 'session';
  if (!VALID_RESOURCE_KINDS.has(resourceKind)) throw createCloudError('VALIDATION_ERROR', `Unsupported resourceKind: ${resourceKind}`);
  const resourceId = normalizeNonEmptyId(payload.resourceId || payload.sessionId || payload.botId, 'resourceId', 256);
  const { sourceHost, targetHost, direction } = resolveSwitchHosts(payload, spaceId, deps);
  const sourceEpoch = parseOptionalPositiveEpoch(payload.sourceEpoch) ?? (direction === 'local-to-cloud' ? 1 : undefined);
  const requestId = trimStr(payload.requestId) || trimStr(payload.operationId) || `sw_${crypto.randomUUID()}`;
  const operationId = trimStr(payload.operationId) || requestId;
  const extras = extractSwitchPayloadExtras(payload, resourceId);
  const { workspaceBinding, targetCwd } = resolveWorkspaceTargetForRequest(payload, direction, resourceKind, spaceId, extras, deps);
  const expectedAgentPreset = trimStr(payload.expectedAgentPreset) || undefined;
  const requestDigest = computeBundleSha256({
    specVersion: CONTRACT.specVersion, spaceId, resourceKind, resourceId,
    sourceHostKind: sourceHost.kind, targetHostKind: targetHost.kind,
    targetSpaceId: targetHost.spaceId || spaceId, sourceEpoch: sourceEpoch ?? null,
    targetCwd: targetCwd || null, expectedAgentPreset: expectedAgentPreset || null,
  });
  return {
    operationId, requestId, requestDigest, spaceId, resourceKind, resourceId, direction,
    sourceHost, sourceEpoch, targetHost, targetCwd, expectedAgentPreset, workspaceBinding, ...extras,
  };
}

/** @param {Record<string, any>} deps */
class ExecutionSwitchEngine {
  /** @param {{ apiClient: any, getDefaultDshHome: () => string | null, getActiveSession: () => { serverOrigin: string, accessToken: string, userId?: string } | null, getActiveSpaceId: () => string | null, getSessionEpoch?: () => number, withFreshAuth?: <T>(fn: (session: { serverOrigin: string, accessToken: string, userId?: string, sessionEpoch?: number }) => Promise<T>) => Promise<T>, getDeviceId?: () => string | null, clientVersion?: string, whaleCodec?: { sealBotDomainState?: (ctx: Record<string, any>) => Promise<any>, hydrateBotDomainState?: (ctx: Record<string, any>) => Promise<any> }, drainLocalWrites?: (resourceKind: string, resourceId: string, operationId: string) => Promise<void> | void, now?: () => number, log?: (line: string) => void }} deps */
  constructor(deps) {
    this.deps = deps;
    this.now = typeof deps.now === 'function' ? deps.now : () => Date.now();
    this.log = typeof deps.log === 'function' ? deps.log : () => {};
    this.store = createSwitchStateStore(deps.getDefaultDshHome);
    this.localTransport = new LocalDesktopHostTransport({ store: this.store, clientVersion: deps.clientVersion, drainLocalWrites: deps.drainLocalWrites, now: this.now });
    this.cloudTransport = new DockerSandboxHostTransport({ apiClient: deps.apiClient, now: this.now });
    /** @type {Map<string, { requestDigest: string, promise: Promise<Record<string, any>> }>} */
    this._inFlightStarts = new Map();
  }
  /** @param {string} spaceId */
  _captureAuthContext(spaceId) {
    const session = this.deps.getActiveSession?.();
    if (!session || !trimStr(session.accessToken)) throw createCloudError('CLOUD_NOT_SIGNED_IN', 'Cloud sign-in is required');
    return {
      serverOrigin: session.serverOrigin, accessToken: session.accessToken, userId: trimStr(session.userId) || null,
      spaceId, sessionEpoch: typeof this.deps.getSessionEpoch === 'function' ? this.deps.getSessionEpoch() : 0,
    };
  }
  /** @param {Record<string, any> | null | undefined} authContext */
  _authMatchesCurrentSession(authContext) {
    if (!authContext) return true;
    const current = this.deps.getActiveSession?.();
    if (!current || !trimStr(current.accessToken) || current.serverOrigin !== authContext.serverOrigin) return false;
    const currentUser = trimStr(current.userId) || null;
    if (authContext.userId && currentUser && authContext.userId !== currentUser) return false;
    if (typeof this.deps.getSessionEpoch === 'function' && Number.isInteger(authContext.sessionEpoch)) return this.deps.getSessionEpoch() === authContext.sessionEpoch;
    return true;
  }
  /** @template T @param {Record<string, any>} authCtx @param {(a: { serverOrigin: string, accessToken: string }) => Promise<T>} fn @returns {Promise<T>} */
  async _callCloud(authCtx, fn) {
    if (typeof this.deps.withFreshAuth !== 'function') return await fn({ serverOrigin: authCtx.serverOrigin, accessToken: authCtx.accessToken });
    return await this.deps.withFreshAuth(async (fresh) => {
      const freshUser = trimStr(fresh.userId) || null;
      const sameIdentity = fresh.serverOrigin === authCtx.serverOrigin && (!authCtx.userId || !freshUser || freshUser === authCtx.userId);
      return await fn(sameIdentity ? { serverOrigin: fresh.serverOrigin, accessToken: fresh.accessToken } : { serverOrigin: authCtx.serverOrigin, accessToken: authCtx.accessToken });
    });
  }
  /** @param {Record<string, any>} record @param {Record<string, any>} [extra] @returns {Record<string, any>} */
  _formatView(record, extra = {}) {
    const authMatches = this._authMatchesCurrentSession(record.authContext);
    const freeze = this.store.getFreeze(record.resourceKind, record.resourceId);
    return { ok: record.state === 'COMMITTED', ...record, authMatchesCurrentSession: authMatches, uiStale: !authMatches, sourceFrozen: Boolean(freeze), sourceRetired: Boolean(freeze?.retired), ...extra };
  }
  /** @param {Record<string, any>} local */
  _unknownPendingView(local) { return this._formatView(local, { ok: false, state: UNKNOWN_PENDING_STATE, authoritativeState: local.state, confirmationPending: true }); }
  /** @param {string} resourceKind @param {string} resourceId */
  isResourceFrozen(resourceKind, resourceId) { return Boolean(this.store.getFreeze(resourceKind, resourceId)); }
  /** @param {Record<string, any>} localRecord @param {Record<string, any>} updatedBase @param {Record<string, any>} remoteOp */
  async _finalizeCommitted(localRecord, updatedBase, remoteOp) {
    let activated = Boolean(localRecord.activated);
    let activationResult = localRecord.activationResult || null;
    const nextEpoch = Number.isInteger(remoteOp?.placement?.leaseEpoch) ? Number(remoteOp.placement.leaseEpoch) : localRecord.sourceEpoch + 1;
    if (localRecord.direction === 'local-to-cloud') {
      this.store.markFreezeRetired(localRecord.resourceKind, localRecord.resourceId, localRecord.operationId);
      await syncBotFenceOnLocalToCloudCommit(this.deps.whaleCodec, localRecord, this.store.getDshHome(), nextEpoch, this.log);
    } else if (!activated) {
      try {
        if (!activationResult?.activated) {
          // Local promotion runs once; retries only finish bot fencing because the live session file may have new events.
          activationResult = this.localTransport.activate({
            operationId: localRecord.operationId, resourceKind: localRecord.resourceKind, resourceId: localRecord.resourceId,
            rootDigest: updatedBase.rootDigest, rawSessionId: updatedBase.verifiedReceipt?.rawSessionId || updatedBase.preallocatedTargetIds?.rawSessionId, leaseEpoch: nextEpoch,
          });
        }
        await syncBotFenceOnCloudToLocalCommit(this.deps.whaleCodec, localRecord, this.store.getDshHome(), nextEpoch, updatedBase.rootDigest);
        activated = true;
      } catch (err) {
        this.log(`switch ${localRecord.operationId} post-commit activation deferred: ${errorMessageOf(err)}`);
      }
    }
    const workspaceSync = recordCommittedWorkspaceBinding(this.store, localRecord, updatedBase, remoteOp, activationResult, this.now());
    return this._formatView(this.store.saveOperation({ ...updatedBase, state: 'COMMITTED', confirmationPending: false, activated, activationResult, ...(workspaceSync ? { workspaceSync } : {}) }));
  }
  /** @param {Record<string, any>} localRecord @param {Record<string, any>} remoteOp */
  async _applyAuthoritativeState(localRecord, remoteOp) {
    const remoteState = trimStr(remoteOp?.state);
    const updatedBase = {
      ...localRecord, ...(remoteState ? { state: remoteState } : {}),
      ...(asObj(remoteOp?.preallocatedTargetIds) ? { preallocatedTargetIds: remoteOp.preallocatedTargetIds } : {}),
      ...(trimStr(remoteOp?.rootDigest) ? { rootDigest: trimStr(remoteOp.rootDigest) } : {}),
      ...(asObj(remoteOp?.verifiedReceipt) ? { verifiedReceipt: remoteOp.verifiedReceipt } : {}),
      ...(asObj(remoteOp?.placement) ? { placement: remoteOp.placement } : {}), updatedAtMs: this.now(),
    };
    if (remoteState === 'COMMITTED') return await this._finalizeCommitted(localRecord, updatedBase, remoteOp);
    if (remoteState === 'ABORTED') {
      this.localTransport.discard({
        operationId: localRecord.operationId, confirmedAborted: true,
        unfreezeSource: localRecord.direction === 'local-to-cloud' ? { resourceKind: localRecord.resourceKind, resourceId: localRecord.resourceId, sourceEpoch: localRecord.sourceEpoch } : null,
      });
      await syncBotFenceOnConfirmedAbort(this.deps.whaleCodec, localRecord, this.store.getDshHome(), this.log);
      return this._formatView(this.store.saveOperation({
        ...updatedBase, state: 'ABORTED', confirmationPending: false,
        errorCode: trimStr(remoteOp?.errorCode) || localRecord.errorCode || null,
        errorMessage: trimStr(remoteOp?.errorMessage) || localRecord.errorMessage || null,
      }), { ok: false });
    }
    return this._formatView(this.store.saveOperation(updatedBase), { ok: false });
  }

  /** @param {Record<string, any>} record @param {Record<string, any>} auth @param {unknown} cause @param {string} [fallbackSourceRawSessionId] */
  async _abortBeforeCommit(record, auth, cause, fallbackSourceRawSessionId = '') {
    const errCode = trimStr(/** @type {any} */ (cause)?.code) || 'EXECUTION_SWITCH_FAILED';
    const errMsg = errorMessageOf(cause);
    const unfreezeSessionId = record.sourceHost?.kind === 'cloud-sandbox' ? (trimStr(record.sourceRawSessionId) || trimStr(fallbackSourceRawSessionId) || trimStr(record.resourceId)) : '';
    try {
      const aborted = await this._callCloud(auth, (a) => this.cloudTransport.abort(a, record.spaceId, record.operationId, { reason: errMsg, errorCode: errCode, ...(unfreezeSessionId ? { unfreezeSessionId } : {}) }));
      await this._applyAuthoritativeState({ ...record, errorCode: errCode, errorMessage: errMsg }, { ...aborted, state: 'ABORTED' });
    } catch (abortErr) {
      if (trimStr(/** @type {any} */ (abortErr)?.code) === CONTRACT.errorCodes.switchAlreadyCommitted) {
        const remoteOp = await this._callCloud(auth, (a) => this.cloudTransport.getOperation(a, record.spaceId, record.operationId));
        return await this._applyAuthoritativeState(record, { ...remoteOp, state: 'COMMITTED' });
      }
      this.store.patchOperation(record.operationId, { confirmationPending: true, errorCode: errCode, errorMessage: errMsg, updatedAtMs: this.now() });
    }
    throw cause;
  }

  /** @param {Record<string, any>} record @param {Record<string, any>} auth */
  async _commitPrepared(record, auth) {
    const prepared = this.store.saveOperation({ ...record, state: 'PREPARED', confirmationPending: true, updatedAtMs: this.now() });
    try {
      const committed = await this._callCloud(auth, (a) => this.cloudTransport.commit(a, prepared.spaceId, prepared.operationId, {
        sourceEpoch: prepared.sourceEpoch, rootDigest: prepared.rootDigest, verifiedReceipt: prepared.verifiedReceipt,
      }));
      return await this._applyAuthoritativeState(prepared, { ...committed, state: 'COMMITTED' });
    } catch (commitErr) {
      if (!isUnknownOutcomeError(commitErr)
          && trimStr(/** @type {any} */ (commitErr)?.code) !== CONTRACT.errorCodes.switchAlreadyCommitted) {
        const probed = await this.getSwitch({ operationId: prepared.operationId, spaceId: prepared.spaceId });
        if (probed.state === 'COMMITTED') return probed;
        // Outcome cannot be confirmed (control plane unreachable): stay pending, never unfreeze without a confirmed ABORTED.
        if (probed.state === UNKNOWN_PENDING_STATE || TERMINAL_STATES.has(probed.state)) throw commitErr;
        // BUG-008: deterministic rejection (e.g. 409 STALE_LEASE_EPOCH) of a still-PREPARED op must release the server op,
        // sandbox staging/frozen markers and the local freeze, otherwise the resource is locked forever.
        return await this._abortBeforeCommit(prepared, auth, commitErr);
      }
      return await this.getSwitch({ operationId: prepared.operationId, spaceId: prepared.spaceId });
    }
  }

  /** @param {Record<string, any>} record @param {ReturnType<typeof normalizeStartSwitchRequest>} req @param {Record<string, any>} auth */
  async _exportForRecord(record, req, auth) {
    if (record.direction === 'local-to-cloud') {
      const sealed = await this.localTransport.freezeAndExport({
        operationId: record.operationId, resourceKind: record.resourceKind, resourceId: record.resourceId,
        sourceRawSessionId: req.sourceRawSessionId, logicalSessionId: req.logicalSessionId,
        sourceEpoch: record.sourceEpoch, parentRootDigest: req.parentRootDigest, spaceId: record.spaceId,
        cwd: req.sourceCwd, title: req.title, upToSeq: req.upToSeq, expectedAgentPreset: req.expectedAgentPreset,
        workspaceRef: req.workspaceRef, modelContext: req.modelContext, whaleCodec: this.deps.whaleCodec,
      });
      return { bundle: sealed.packed, rootManifest: sealed.rootManifest, rootDigest: sealed.rootDigest, tailSeq: sealed.tailSeq, workspace: sealed.workspace || null };
    }
    return await this._callCloud(auth, (a) => this.cloudTransport.freezeAndExportActive(a, {
      operationId: record.operationId, spaceId: record.spaceId, resourceId: record.resourceId,
      sourceRawSessionId: req.sourceRawSessionId, logicalSessionId: req.logicalSessionId,
      sourceEpoch: record.sourceEpoch, parentRootDigest: req.parentRootDigest,
      includeWorkspace: record.resourceKind !== 'bot', upToSeq: req.upToSeq, workspaceRef: req.workspaceRef,
    }));
  }

  /** @param {Record<string, any>} record @param {ReturnType<typeof normalizeStartSwitchRequest>} req @param {Record<string, any>} auth */
  async _sealRecord(record, req, auth) {
    const freezing = this.store.saveOperation({ ...record, state: 'FREEZING', updatedAtMs: this.now() });
    const exported = await this._exportForRecord(freezing, req, auth);
    await this._callCloud(auth, (a) => this.cloudTransport.seal(a, freezing.spaceId, freezing.operationId, {
      rootDigest: exported.rootDigest, rootManifest: exported.rootManifest, tailSeq: exported.tailSeq,
      watermarks: asObj(exported.rootManifest?.watermarks) || { tailSeq: exported.tailSeq },
    }));
    const pendingWorkspaceBinding = buildPendingWorkspaceBinding(exported.workspace);
    const sealed = this.store.saveOperation({ ...freezing, state: 'SEALED', rootDigest: exported.rootDigest, rootManifest: exported.rootManifest, ...(pendingWorkspaceBinding ? { pendingWorkspaceBinding } : {}), updatedAtMs: this.now() });
    return { record: sealed, bundle: exported.bundle, rootManifest: exported.rootManifest, workspace: exported.workspace || null, workspaceSnapshot: exported.workspaceSnapshot || null };
  }

  /** @param {Record<string, any>} record @param {ReturnType<typeof normalizeStartSwitchRequest>} req @param {Record<string, any>} auth @param {Record<string, any> | null} existingBundle @param {Record<string, any> | null} existingManifest @param {Record<string, any> | null} [existingWorkspace] @param {Record<string, any> | null} [existingWorkspaceSnapshot] */
  async _prepareRecord(record, req, auth, existingBundle, existingManifest, existingWorkspace = null, existingWorkspaceSnapshot = null) {
    const exported = existingBundle
      ? { bundle: existingBundle, rootManifest: existingManifest || record.rootManifest || null, workspace: existingWorkspace, workspaceSnapshot: existingWorkspaceSnapshot }
      : await this._exportForRecord(record, req, auth);
    const verifiedReceipt = record.direction === 'local-to-cloud'
      ? await this._prepareLocalToCloud(record, req, auth, exported)
      : await this._prepareCloudToLocal(record, req, auth, exported);
    return this.store.saveOperation({ ...record, state: 'PREPARED', verifiedReceipt, updatedAtMs: this.now() });
  }

  /** @param {Record<string, any>} record @param {ReturnType<typeof normalizeStartSwitchRequest>} req @param {Record<string, any>} auth @param {Record<string, any>} exported */
  async _prepareLocalToCloud(record, req, auth, exported) {
    const workspace = exported.workspace || null;
    const { verifiedReceipt } = await this._callCloud(auth, (a) => this.cloudTransport.prepareAndVerify(
      a, record.spaceId, record.operationId,
      {
        materializeOnSandbox: true, staging: true, rootDigest: record.rootDigest, rootManifest: exported.rootManifest,
        bundle: toWireBundlePayload(exported.bundle), preallocatedTargetIds: record.preallocatedTargetIds,
        targetMode: record.targetHost.kind, targetInstanceId: record.targetHost.instanceId,
        ...(workspace?.snapshot ? { workspaceSnapshot: workspace.snapshot } : {}),
      },
      { operationId: record.operationId, rawSessionId: record.preallocatedTargetIds?.rawSessionId, rootDigest: record.rootDigest, targetMode: record.targetHost.kind, targetInstanceId: record.targetHost.instanceId },
    ));
    if (workspace?.snapshot && verifiedReceipt.workspaceSynced !== true && !req.allowSessionOnlyFallback) {
      throw createCloudError(CONTRACT.errorCodes.workspaceSyncUnsupported || 'WORKSPACE_SYNC_UNSUPPORTED', 'Cloud sandbox did not confirm workspace code synchronization');
    }
    return verifiedReceipt;
  }

  /** @param {Record<string, any>} record @param {ReturnType<typeof normalizeStartSwitchRequest>} req @param {Record<string, any>} auth @param {Record<string, any>} exported */
  async _prepareCloudToLocal(record, req, auth, exported) {
    const workspaceSnapshot = exported.workspaceSnapshot || null;
    if (workspaceSnapshot && !trimStr(req.targetCwd) && record.resourceKind !== 'bot') {
      throw createCloudError('WORKSPACE_TARGET_CWD_MISSING', 'The cloud session contains project code but no local target directory is bound; choose a local directory (targetCwd) and retry. The cloud session was left untouched.');
    }
    const localReceipt = await this.localTransport.prepareAndVerify({
      operationId: record.operationId, resourceKind: record.resourceKind, resourceId: record.resourceId,
      bundle: exported.bundle, rootManifest: exported.rootManifest, rootDigest: record.rootDigest, preallocatedTargetIds: record.preallocatedTargetIds,
      targetHost: record.targetHost, targetCwd: req.targetCwd, targetInstanceId: record.targetHost.instanceId || record.targetHost.hostId || 'local-desktop',
      expectedAgentPreset: req.expectedAgentPreset, expectedPlacement: req.expectedPlacement, compression: req.compression,
      workspaceSnapshot, baselineFiles: req.workspaceBinding?.baselineFiles || {}, conflictPolicy: req.conflictPolicy, whaleCodec: this.deps.whaleCodec,
    });
    const { verifiedReceipt } = await this._callCloud(auth, (a) => this.cloudTransport.prepareAndVerify(
      a, record.spaceId, record.operationId, { staging: true, rootDigest: record.rootDigest, verifiedReceipt: localReceipt },
      { operationId: record.operationId, rawSessionId: localReceipt.rawSessionId, rootDigest: record.rootDigest, targetMode: 'local', targetInstanceId: localReceipt.targetInstanceId, cwd: localReceipt.cwd },
    ));
    return verifiedReceipt;
  }

  /** @param {Record<string, any>} record @param {ReturnType<typeof normalizeStartSwitchRequest>} req @param {Record<string, any>} auth */
  async _driveFromRecord(record, req, auth) {
    let current = record;
    let exported = { bundle: null, rootManifest: current.rootManifest || null, workspace: null, workspaceSnapshot: null };
    try {
      if (current.state === 'REQUESTED' || current.state === 'FREEZING') {
        const sealed = await this._sealRecord(current, req, auth);
        current = sealed.record;
        exported = sealed;
      }
      if (current.state === 'SEALED') current = await this._prepareRecord(current, req, auth, exported.bundle, exported.rootManifest, exported.workspace, exported.workspaceSnapshot);
    } catch (preCommitErr) { return await this._abortBeforeCommit(current, auth, preCommitErr, req.sourceRawSessionId); }
    return await this._commitPrepared(current, auth);
  }

  /** @param {Record<string, any>} existing @param {ReturnType<typeof normalizeStartSwitchRequest>} req @param {Record<string, any>} auth */
  async _resumeMatchingOperation(existing, req, auth) {
    if (existing.state === 'COMMITTED') return await this._applyAuthoritativeState(existing, { state: 'COMMITTED', placement: existing.placement });
    if (existing.state === 'ABORTED') return this._formatView(existing, { ok: false });
    let current = existing;
    try {
      const remote = await this._callCloud(auth, (a) => this.cloudTransport.getOperation(a, existing.spaceId, existing.operationId));
      if (remote?.state === 'COMMITTED' || remote?.state === 'ABORTED') return await this._applyAuthoritativeState(existing, remote);
      if (remote?.state === 'PREPARED' && asObj(remote.verifiedReceipt)) {
        const verifiedReceipt = validateVerifiedReceipt(remote.verifiedReceipt, {
          operationId: existing.operationId, rawSessionId: existing.preallocatedTargetIds?.rawSessionId,
          rootDigest: trimStr(remote.rootDigest) || existing.rootDigest || undefined,
          targetMode: existing.targetHost?.kind, targetInstanceId: existing.targetHost?.instanceId,
        });
        current = this.store.saveOperation({
          ...existing, state: 'PREPARED', rootDigest: trimStr(remote.rootDigest) || existing.rootDigest,
          verifiedReceipt, updatedAtMs: this.now(),
        });
      }
    } catch {
      if (existing.confirmationPending) return this._unknownPendingView(existing);
    }
    return current.state === 'PREPARED' && current.verifiedReceipt
      ? await this._commitPrepared(current, auth)
      : await this._driveFromRecord(current, req, auth);
  }

  /** @param {ReturnType<typeof normalizeStartSwitchRequest>} req @param {Record<string, any>} created @param {Record<string, any>} auth */
  _buildInitialRecord(req, created, auth) {
    const preallocatedTargetIds = asObj(created?.preallocatedTargetIds) || (req.direction === 'cloud-to-local'
      ? { rawSessionId: `wisle_sw_${req.operationId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64)}` }
      : {});
    const targetHost = { ...req.targetHost, ...(trimStr(created?.targetInstanceId) ? { instanceId: trimStr(created.targetInstanceId) } : {}) };
    const resolvedSourceEpoch = Number.isInteger(created?.sourceEpoch) && Number(created.sourceEpoch) >= 1
      ? Number(created.sourceEpoch)
      : (req.sourceEpoch ?? 1);
    const nowMs = this.now();
    return this.store.saveOperation({
      operationId: trimStr(created?.operationId) || req.operationId, requestId: req.requestId,
      requestDigest: req.requestDigest, spaceId: req.spaceId, resourceKind: req.resourceKind,
      resourceId: req.resourceId, sourceRawSessionId: req.sourceRawSessionId, logicalSessionId: req.logicalSessionId, direction: req.direction, sourceHost: req.sourceHost,
      sourceEpoch: resolvedSourceEpoch, targetHost, preallocatedTargetIds,
      rootDigest: trimStr(created?.rootDigest) || null, rootManifest: null,
      state: trimStr(created?.state) || 'REQUESTED', confirmationPending: false,
      verifiedReceipt: asObj(created?.verifiedReceipt) || null, activated: false, activationResult: null,
      placement: asObj(created?.placement) || null,
      authContext: { serverOrigin: auth.serverOrigin, userId: auth.userId, spaceId: auth.spaceId, sessionEpoch: auth.sessionEpoch },
      errorCode: null, errorMessage: null, createdAtMs: nowMs, updatedAtMs: nowMs,
    });
  }

  /** @param {Record<string, any>} payload */
  async startSwitch(payload) {
    const req = normalizeStartSwitchRequest(payload, { ...this.deps, getWorkspaceBinding: (/** @type {Record<string, any>} */ k) => this.store.getWorkspaceBinding(k), getDshHome: () => this.store.getDshHome() });
    // BUG-009: concurrent startSwitch calls for the same operation share ONE in-flight run (otherwise each would FREEZE/export
    // with a different capturedAtMs and the loser would drift-abort the shared server-side operation).
    const inflight = this._inFlightStarts.get(req.operationId);
    if (inflight) {
      if (!sha256EqualHex(String(inflight.requestDigest), req.requestDigest)) {
        throw createCloudError(CONTRACT.errorCodes.idempotencyDigestMismatch, `Switch ${req.operationId} is in flight with a different request digest`);
      }
      return await inflight.promise;
    }
    const promise = this._startSwitchFromRequest(req).finally(() => {
      if (this._inFlightStarts.get(req.operationId)?.promise === promise) this._inFlightStarts.delete(req.operationId);
    });
    this._inFlightStarts.set(req.operationId, { requestDigest: req.requestDigest, promise });
    return await promise;
  }

  /** @param {ReturnType<typeof normalizeStartSwitchRequest>} req */
  async _startSwitchFromRequest(req) {
    if (req.resourceKind === 'bot') {
      requireWhaleCodecMethod(this.deps.whaleCodec, req.direction === 'local-to-cloud' ? 'sealBotDomainState' : 'hydrateBotDomainState');
    }
    const existing = this.store.getOperation(req.operationId);
    if (existing) {
      if (!sha256EqualHex(String(existing.requestDigest), req.requestDigest)) {
        throw createCloudError(CONTRACT.errorCodes.idempotencyDigestMismatch, `Switch ${req.operationId} exists with different request digest`);
      }
      const auth = TERMINAL_STATES.has(existing.state) ? existing.authContext : this._captureAuthContext(existing.spaceId);
      return await this._resumeMatchingOperation(existing, req, auth);
    }
    const auth = this._captureAuthContext(req.spaceId);
    const created = await this._callCloud(auth, (a) => this.cloudTransport.createOrReplay(a, req.spaceId, {
      operationId: req.operationId, requestId: req.requestId, requestDigest: req.requestDigest,
      resourceKind: req.resourceKind, resourceId: req.resourceId,
      sourceHost: req.sourceHost,
      ...(req.sourceEpoch !== undefined ? { sourceEpoch: req.sourceEpoch } : {}),
      targetHost: req.targetHost,
    }));
    const record = this._buildInitialRecord(req, asObj(created) || {}, auth);
    return TERMINAL_STATES.has(record.state)
      ? await this._applyAuthoritativeState(record, created)
      : await this._driveFromRecord(record, req, auth);
  }

  /** @param {Record<string, any> | null} local @param {string} spaceId @param {{ serverOrigin: string, accessToken: string, userId?: string } | null} session */
  _resolveQueryAuth(local, spaceId, session) {
    if (!session || !trimStr(session.accessToken) || !spaceId) return null;
    const ctx = asObj(local?.authContext);
    if (ctx) {
      const sameUser = !ctx.userId || !trimStr(session.userId) || ctx.userId === trimStr(session.userId);
      if (session.serverOrigin !== ctx.serverOrigin || !sameUser) return null;
    }
    return { serverOrigin: ctx?.serverOrigin || session.serverOrigin, accessToken: session.accessToken, userId: trimStr(session.userId) || null };
  }

  /** @param {string | { operationId: string, spaceId?: string }} payloadOrId */
  async getSwitch(payloadOrId) {
    const obj = asObj(payloadOrId);
    const operationId = normalizeNonEmptyId(typeof payloadOrId === 'string' ? payloadOrId : obj?.operationId, 'operationId', 128);
    const local = this.store.getOperation(operationId);
    if (local && isSettledLocalOperation(local)) return this._formatView(local);

    const spaceId = trimStr(obj?.spaceId) || trimStr(local?.spaceId) || trimStr(this.deps.getActiveSpaceId?.());
    const queryAuth = this._resolveQueryAuth(local, spaceId, this.deps.getActiveSession?.() || null);
    if (!queryAuth) {
      if (!local) throw createCloudError('SWITCH_NOT_FOUND', `Execution switch ${operationId} not found`);
      return this._unknownPendingView(local);
    }
    try {
      const remote = await this._callCloud(queryAuth, (a) => this.cloudTransport.getOperation(a, spaceId, operationId));
      return local ? await this._applyAuthoritativeState(local, remote) : { ok: remote?.state === 'COMMITTED', ...remote };
    } catch {
      if (!local) throw createCloudError('SERVER_UNREACHABLE', `Unable to query switch ${operationId} from control plane`);
      return this._unknownPendingView(local);
    }
  }

  /** @param {{ includeTerminal?: boolean, spaceId?: string, currentAccountOnly?: boolean }} [opts] */
  listPendingSwitches(opts = {}) {
    const includeTerminal = opts?.includeTerminal === true;
    const filterSpaceId = trimStr(opts?.spaceId);
    const currentAccountOnly = opts?.currentAccountOnly === true;
    const switches = this.store.listOperations()
      .filter((op) => {
        const needsActivation = op.state === 'COMMITTED' && op.direction === 'cloud-to-local' && !op.activated;
        return (includeTerminal || !TERMINAL_STATES.has(op.state) || needsActivation)
          && (!filterSpaceId || op.spaceId === filterSpaceId)
          && (!currentAccountOnly || this._authMatchesCurrentSession(op.authContext));
      })
      .sort((a, b) => Number(b.updatedAtMs || 0) - Number(a.updatedAtMs || 0))
      .map((op) => this._formatView(op));
    return { ok: true, switches };
  }

  /** Boot-time reconciliation for crash recovery; NEVER unfreezes source without confirmed ABORTED. */
  async reconcilePendingSwitchesOnBoot() {
    const { switches: pending } = this.listPendingSwitches({ includeTerminal: false });
    /** @type {Array<Record<string, any>>} */
    const reconciled = [];
    /** @type {Array<Record<string, any>>} */
    const pendingConfirmation = [];
    for (const op of pending) {
      const outcome = await this.getSwitch({ operationId: String(op.operationId), spaceId: String(op.spaceId) });
      (outcome.state === UNKNOWN_PENDING_STATE || !TERMINAL_STATES.has(outcome.state) ? pendingConfirmation : reconciled).push(outcome);
    }
    return { ok: true, reconciled, pendingConfirmation };
  }
}

/** @param {ConstructorParameters<typeof ExecutionSwitchEngine>[0]} deps */
function createExecutionSwitchEngine(deps) { return new ExecutionSwitchEngine(deps); }

module.exports = { UNKNOWN_PENDING_STATE, normalizeStartSwitchRequest, validateVerifiedReceipt, LocalDesktopHostTransport, DockerSandboxHostTransport, ExecutionSwitchEngine, createExecutionSwitchEngine };
