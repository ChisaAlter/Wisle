'use strict';

/**
 * Local device trust store (`device-trust.json` + DPAPI-encrypted `device-trust.json.seal`).
 *
 * Security invariants:
 * - Strict 3-step write order: `.next` -> `.seal` -> atomic rename to `device-trust.json`.
 * - Zero plaintext fallback: if OS Keychain (`safeStorage`) is unavailable, or `.seal`
 *   is missing / undecryptable / digest-mismatched / mode-conflicting, fails closed
 *   locked to `enforce`, discards all grants & trusted workspaces, and forbids
 *   downgrading or issuing `standing-grant`.
 * - Mode downgrades (`enforce` -> `observe`/`off`) and `standing-grant` issuance
 *   require explicit approval from an injected native confirmation callback.
 */

const crypto = require('node:crypto');
const path = require('node:path');
const { atomicWriteFileSync, renameWithRetrySync, safeRemoveSync } = require('../../shared/fs-safe');
const { loadWorkspaceAuthority } = require('../workspace-authority');
const {
  assertRegularWriteTarget,
  canUseSafeStorage,
  createCloudError,
  encryptPayload,
  isPlainObject,
  readFileNoFollowSync,
  resolveSafeStorage,
  sha256Base64Url,
  statFileFingerprintSync,
} = require('./crypto-envelope');
const {
  TRUST_MODES,
  TRUST_SEAL_SCHEME,
  failClosedEnforceState,
  buildLoadedTrustState,
  verifySealedPair,
} = require('./device-trust-seal');
const {
  OWNER_LIVE_SHARE_ATTESTATION_SCHEME,
  classifyInboundAction,
  isTierSpoofed,
  computeOwnerLiveShareGrantDigest,
  buildValidatedOwnerLiveShareRunGrant,
  parseActiveOwnerLiveShareRunGrant,
  doesOwnerLiveShareGrantAuthorize,
  buildValidatedStandingGrant,
  findMatchingStandingGrant,
  verifyRequestWorkspacePath,
} = require('./trust-policy');

const TRUST_FILENAME = 'device-trust.json';
const TRUST_SEAL_FILENAME = 'device-trust.json.seal';
const TRUST_NEXT_FILENAME = 'device-trust.json.next';

const MODE_STRICTNESS = Object.freeze({
  enforce: 3,
  observe: 2,
  off: 1,
});

/**
 * @typedef {import('./crypto-envelope').SafeStorageLike} SafeStorageLike
 * @typedef {import('./device-trust-seal').TrustMode} TrustMode
 * @typedef {import('./device-trust-seal').LoadedTrustState} BaseLoadedTrustState
 * @typedef {import('./trust-policy').StandingGrantRecord} StandingGrantRecord
 * @typedef {import('./trust-policy').OwnerLiveShareRunGrantRecord} OwnerLiveShareRunGrantRecord
 * @typedef {import('./trust-policy').OwnerLiveShareContext} OwnerLiveShareContext
 * @typedef {import('./trust-policy').PermissionTier} PermissionTier
 * @typedef {BaseLoadedTrustState & { ownerLiveShareRunGrant: OwnerLiveShareRunGrantRecord | null }} LoadedTrustState
 */

/**
 * @typedef {object} TrustDocument
 * @property {number} version
 * @property {TrustMode} mode
 * @property {string[]} trustedWorkspaces
 * @property {StandingGrantRecord[]} standingGrants
 * @property {OwnerLiveShareRunGrantRecord | null} [ownerLiveShareRunGrant]
 * @property {number} updatedAtMs
 */

/**
 * Extract optional `ownerLiveShareRunGrant` from already-seal-verified trust JSON text.
 * @param {string} trustText
 * @returns {unknown}
 */
function extractSealedOwnerLiveShareGrant(trustText) {
  try {
    const parsed = JSON.parse(trustText);
    return isPlainObject(parsed) && Object.prototype.hasOwnProperty.call(parsed, 'ownerLiveShareRunGrant')
      ? parsed.ownerLiveShareRunGrant
      : null;
  } catch {
    return null;
  }
}

/**
 * @param {unknown} decision
 * @returns {boolean}
 */
function isNativeApprovalGranted(decision) {
  if (decision === true) return true;
  return isPlainObject(decision) && decision.approved === true;
}

/**
 * Validate native confirmation callback result; never allow silent bypass.
 * @param {((prompt: Record<string, unknown>) => Promise<unknown> | unknown) | undefined} confirmNative
 * @param {Record<string, unknown>} payload
 * @param {string} errorCode
 */
async function requireNativeApproval(confirmNative, payload, errorCode) {
  if (typeof confirmNative !== 'function') {
    throw createCloudError(errorCode, 'Native confirmation callback is required');
  }
  const decision = await confirmNative(payload);
  if (!isNativeApprovalGranted(decision)) {
    throw createCloudError(errorCode, 'User declined native security confirmation');
  }
}

/**
 * High-risk `computer-use` gate evaluated BEFORE `off`/`observe` mode branches:
 * NEVER allowed silently under `off` or `observe`, NEVER eligible for standing grants,
 * and ALWAYS fails closed on trust tamper or unavailable keychain.
 * @param {LoadedTrustState} state
 * @param {Record<string, unknown>} request
 * @param {{ confirmAction?: (prompt: Record<string, unknown>) => Promise<unknown> | unknown }} evalOpts
 */
async function evaluateComputerUseAction(state, request, evalOpts) {
  if (state.tamperDetected || state.keychainUnavailable) {
    return {
      allowed: false,
      decision: 'deny',
      tier: /** @type {PermissionTier} */ ('computer-use'),
      mode: state.effectiveMode,
      code: 'DEVICE_TRUST_DENIED',
      reason: state.tamperDetected ? `trust-tampered:${state.reason}` : 'keychain-unavailable',
    };
  }
  if (typeof evalOpts.confirmAction === 'function') {
    const approved = isNativeApprovalGranted(
      await evalOpts.confirmAction({ kind: 'inbound-action', tier: 'computer-use', request }),
    );
    if (approved) {
      return {
        allowed: true,
        decision: 'allow-once',
        tier: /** @type {PermissionTier} */ ('computer-use'),
        mode: state.effectiveMode,
      };
    }
  }
  return {
    allowed: false,
    decision: 'deny',
    tier: /** @type {PermissionTier} */ ('computer-use'),
    mode: state.effectiveMode,
    code: 'DEVICE_TRUST_DENIED',
    reason: 'computer-use-confirmation-required',
  };
}

/**
 * Create a sealed local device trust manager bound to `device-trust.json(.seal)`.
 * @param {{
 *   userDataDir: string,
 *   safeStorage?: SafeStorageLike | null,
 *   confirmNative?: (prompt: Record<string, unknown>) => Promise<unknown> | unknown,
 *   workspaceAuthority?: ReturnType<typeof loadWorkspaceAuthority>,
 *   now?: () => number,
 *   onWritePhase?: (phase: 'next' | 'seal' | 'rename', paths: { nextFilePath: string, sealFilePath: string, trustFilePath: string }) => void,
 * }} options
 */
function createDeviceTrustManager(options) {
  if (!options || typeof options.userDataDir !== 'string' || !options.userDataDir.trim()) {
    throw createCloudError('VALIDATION_ERROR', 'device-trust requires userDataDir');
  }
  const userDataDir = path.resolve(options.userDataDir.trim());
  const trustFilePath = path.join(userDataDir, TRUST_FILENAME);
  const sealFilePath = path.join(userDataDir, TRUST_SEAL_FILENAME);
  const nextFilePath = path.join(userDataDir, TRUST_NEXT_FILENAME);
  const storage = resolveSafeStorage(options.safeStorage);
  const confirmNative = options.confirmNative;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const onWritePhase = typeof options.onWritePhase === 'function' ? options.onWritePhase : null;

  /**
   * @type {{
   *   trustFp: string,
   *   sealFp: string,
   *   mode: TrustMode,
   *   rawTrustedWorkspaces: unknown[],
   *   rawStandingGrants: unknown[],
   *   rawOwnerLiveShareRunGrant: unknown,
   * } | null}
   */
  let trustCache = null;

  /** @returns {ReturnType<typeof loadWorkspaceAuthority>} */
  function authority() {
    return options.workspaceAuthority || loadWorkspaceAuthority();
  }

  /**
   * Non-throwing adapter for filtering persisted `trustedWorkspaces` in `buildLoadedTrustState`
   * when an Exclusion-Filtered Authority is injected.
   */
  function safeAuthorityForLoad() {
    const auth = authority();
    return {
      resolveAuthorizedCwd(/** @type {unknown} */ candidate) {
        try {
          return auth.resolveAuthorizedCwd(candidate);
        } catch {
          return null;
        }
      },
    };
  }

  /**
   * @param {BaseLoadedTrustState} baseState
   * @param {unknown} rawOwnerGrant
   * @returns {LoadedTrustState}
   */
  function withOwnerLiveShareGrant(baseState, rawOwnerGrant) {
    const parsed = baseState.sealIntact && !baseState.tamperDetected && !baseState.keychainUnavailable
      ? parseActiveOwnerLiveShareRunGrant(rawOwnerGrant)
      : null;
    return {
      ...baseState,
      ownerLiveShareRunGrant: parsed,
    };
  }

  /**
   * Commit trust configuration in strict 3-step sealed order:
   * 1) write `.next`, 2) write DPAPI `.seal`, 3) atomic rename `.next` -> `device-trust.json`.
   * @param {TrustDocument} doc
   * @returns {LoadedTrustState}
   */
  function writeSealedTrust(doc) {
    if (!canUseSafeStorage(storage)) {
      throw createCloudError(
        'KEYCHAIN_UNAVAILABLE',
        'OS keychain is unavailable; device-trust refuses plaintext persistence',
      );
    }
    const jsonText = `${JSON.stringify(doc, null, 2)}\n`;
    const digest = sha256Base64Url(jsonText);
    const sealEnvelope = encryptPayload(
      storage,
      { version: 1, mode: doc.mode, digest },
      TRUST_SEAL_SCHEME,
    );
    const sealText = `${JSON.stringify(sealEnvelope, null, 2)}\n`;
    const paths = { nextFilePath, sealFilePath, trustFilePath };
    assertRegularWriteTarget(nextFilePath);
    assertRegularWriteTarget(sealFilePath);
    assertRegularWriteTarget(trustFilePath);
    trustCache = null;
    try {
      atomicWriteFileSync(nextFilePath, jsonText, { encoding: 'utf8', mode: 0o600 });
      if (onWritePhase) onWritePhase('next', paths);
      atomicWriteFileSync(sealFilePath, sealText, { encoding: 'utf8', mode: 0o600 });
      if (onWritePhase) onWritePhase('seal', paths);
      renameWithRetrySync(nextFilePath, trustFilePath);
      if (onWritePhase) onWritePhase('rename', paths);
    } catch (error) {
      trustCache = null;
      safeRemoveSync(nextFilePath);
      throw error;
    }
    trustCache = null;
    return load();
  }

  /**
   * Read and verify `device-trust.json` + `device-trust.json.seal`.
   * Fails closed to `enforce` on any missing/corrupt/mismatched seal or missing keychain.
   * @returns {LoadedTrustState}
   */
  function load() {
    const trustFp = statFileFingerprintSync(trustFilePath);
    const sealFp = statFileFingerprintSync(sealFilePath);

    if (!canUseSafeStorage(storage)) {
      trustCache = null;
      const hasAnyArtifact = trustFp.status !== 'missing' || sealFp.status !== 'missing';
      return { ...failClosedEnforceState('keychain-unavailable', true, hasAnyArtifact), ownerLiveShareRunGrant: null };
    }

    if (
      trustCache !== null
      && trustFp.status === 'file'
      && sealFp.status === 'file'
      && trustCache.trustFp === trustFp.key
      && trustCache.sealFp === sealFp.key
    ) {
      return withOwnerLiveShareGrant(
        buildLoadedTrustState(
          trustCache.mode,
          trustCache.rawTrustedWorkspaces,
          trustCache.rawStandingGrants,
          safeAuthorityForLoad(),
          now(),
        ),
        trustCache.rawOwnerLiveShareRunGrant,
      );
    }

    trustCache = null;
    const trustRead = readFileNoFollowSync(trustFilePath);
    const sealRead = readFileNoFollowSync(sealFilePath);

    if (trustRead.status === 'missing' && sealRead.status === 'missing') {
      return {
        mode: 'enforce',
        effectiveMode: 'enforce',
        trustedWorkspaces: [],
        standingGrants: [],
        ownerLiveShareRunGrant: null,
        initialized: false,
        sealIntact: false,
        tamperDetected: false,
        keychainUnavailable: false,
        lockedToEnforce: false,
        canDowngrade: true,
        canIssueStandingGrant: true,
        reason: 'uninitialized',
      };
    }
    if (trustRead.status !== 'ok') {
      const reason = trustRead.status === 'missing' ? 'trust-missing' : `trust-${trustRead.status}`;
      return { ...failClosedEnforceState(reason, false, true), ownerLiveShareRunGrant: null };
    }
    if (sealRead.status !== 'ok') {
      const reason = sealRead.status === 'missing' ? 'seal-missing' : `seal-${sealRead.status}`;
      return { ...failClosedEnforceState(reason, false, true), ownerLiveShareRunGrant: null };
    }
    const verified = verifySealedPair(storage, trustRead.text, sealRead.text);
    if (!verified.ok) {
      return { ...verified.state, ownerLiveShareRunGrant: null };
    }
    const rawOwnerLiveShareRunGrant = extractSealedOwnerLiveShareGrant(trustRead.text);
    if (trustFp.status === 'file' && sealFp.status === 'file') {
      trustCache = {
        trustFp: trustFp.key,
        sealFp: sealFp.key,
        mode: verified.mode,
        rawTrustedWorkspaces: verified.rawTrustedWorkspaces,
        rawStandingGrants: verified.rawStandingGrants,
        rawOwnerLiveShareRunGrant,
      };
    }
    return withOwnerLiveShareGrant(
      buildLoadedTrustState(
        verified.mode,
        verified.rawTrustedWorkspaces,
        verified.rawStandingGrants,
        safeAuthorityForLoad(),
        now(),
      ),
      rawOwnerLiveShareRunGrant,
    );
  }

  /**
   * Load and assert the store can be mutated (OS keychain ready, not tampered).
   * @param {string} actionLabel
   * @returns {LoadedTrustState}
   */
  function requireWritableTrustState(actionLabel) {
    const state = load();
    if (state.keychainUnavailable) {
      throw createCloudError('KEYCHAIN_UNAVAILABLE', `Cannot ${actionLabel} without OS keychain`);
    }
    if (state.tamperDetected) {
      throw createCloudError('TRUST_TAMPERED_LOCKED', `Device trust is locked to enforce (${state.reason})`);
    }
    return state;
  }

  /**
   * Build a sealed `TrustDocument` preserving unchanged fields from `state`.
   * @param {LoadedTrustState} state
   * @param {Partial<TrustDocument>} patch
   * @returns {TrustDocument}
   */
  function buildNextTrustDoc(state, patch) {
    const ownerGrant = Object.prototype.hasOwnProperty.call(patch, 'ownerLiveShareRunGrant')
      ? patch.ownerLiveShareRunGrant
      : state.ownerLiveShareRunGrant;
    return {
      version: 1,
      mode: patch.mode ?? state.mode,
      trustedWorkspaces: patch.trustedWorkspaces ?? state.trustedWorkspaces,
      standingGrants: patch.standingGrants ?? state.standingGrants,
      ...(ownerGrant ? { ownerLiveShareRunGrant: ownerGrant } : {}),
      updatedAtMs: patch.updatedAtMs ?? now(),
    };
  }

  /** @returns {LoadedTrustState} */
  function ensureInitialized() {
    const state = requireWritableTrustState('initialize device-trust');
    if (state.initialized) return state;
    return writeSealedTrust({
      version: 1, mode: 'enforce', trustedWorkspaces: [], standingGrants: [], updatedAtMs: now(),
    });
  }

  /**
   * Reset a tampered store back to clean `enforce` (empty grants/workspaces)
   * after explicit native user confirmation. Still forbidden without Keychain.
   * @param {{ reason?: string, confirmNative?: (prompt: Record<string, unknown>) => Promise<unknown> | unknown }} [opts]
   * @returns {Promise<LoadedTrustState>}
   */
  async function resetAfterTamper(opts = {}) {
    if (!canUseSafeStorage(storage)) {
      throw createCloudError('KEYCHAIN_UNAVAILABLE', 'Cannot seal device-trust without OS keychain');
    }
    const state = load();
    const promptReason = typeof opts.reason === 'string' && opts.reason.trim() ? opts.reason.trim() : state.reason;
    await requireNativeApproval(
      opts.confirmNative || confirmNative,
      { kind: 'trust-reset', reason: promptReason },
      'NATIVE_CONFIRMATION_REQUIRED',
    );
    return writeSealedTrust({
      version: 1, mode: 'enforce', trustedWorkspaces: [], standingGrants: [], updatedAtMs: now(),
    });
  }

  /**
   * Change device trust mode (`enforce` | `observe` | `off`).
   * @param {TrustMode} nextMode
   * @param {{ reason?: string, confirmNative?: (prompt: Record<string, unknown>) => Promise<unknown> | unknown }} [opts]
   * @returns {Promise<LoadedTrustState>}
   */
  async function setMode(nextMode, opts = {}) {
    if (!TRUST_MODES.has(nextMode)) {
      throw createCloudError('VALIDATION_ERROR', `Invalid trust mode: ${String(nextMode)}`);
    }
    const state = requireWritableTrustState('change device-trust mode');
    if (MODE_STRICTNESS[nextMode] < MODE_STRICTNESS[state.mode]) {
      await requireNativeApproval(
        opts.confirmNative || confirmNative,
        { kind: 'trust-mode-downgrade', fromMode: state.mode, toMode: nextMode, reason: opts.reason || '' },
        'NATIVE_CONFIRMATION_REQUIRED',
      );
    }
    return writeSealedTrust(buildNextTrustDoc(state, { mode: nextMode }));
  }

  /**
   * Issue a bounded (<= 30 day) `standing-grant` after native user confirmation.
   * @param {Record<string, unknown>} grantInput
   * @param {{ confirmNative?: (prompt: Record<string, unknown>) => Promise<unknown> | unknown }} [opts]
   * @returns {Promise<{ grant: StandingGrantRecord, state: LoadedTrustState }>}
   */
  async function issueStandingGrant(grantInput, opts = {}) {
    const state = requireWritableTrustState('issue standing-grant');
    const ts = now();
    const validated = buildValidatedStandingGrant(grantInput, ts);
    const grantId = validated.grantId || `sg_${crypto.randomUUID().replaceAll('-', '')}`;
    const previewGrant = Object.assign({}, validated, { grantId });
    await requireNativeApproval(
      opts.confirmNative || confirmNative,
      { kind: 'standing-grant', grant: previewGrant },
      'NATIVE_CONFIRMATION_REQUIRED',
    );
    const nonce = crypto.randomBytes(16).toString('base64url');
    const attestationDigest = sha256Base64Url(
      JSON.stringify({ ...previewGrant, nonce, issuedAtMs: ts, trustMode: state.mode }),
    );
    /** @type {StandingGrantRecord} */
    const fullGrant = Object.assign({}, previewGrant, {
      localAttestation: { scheme: 'wisle-seal-attestation-v1', issuedAtMs: ts, nonce, trustMode: state.mode, digest: attestationDigest },
    });
    const nextState = writeSealedTrust(buildNextTrustDoc(state, { standingGrants: [...state.standingGrants, fullGrant], updatedAtMs: ts }));
    return { grant: fullGrant, state: nextState };
  }

  /** @param {string} grantId @param {string} remoteGrantId */
  function linkRemoteGrant(grantId, remoteGrantId) {
    const state = load();
    if (!state.standingGrants.some((grant) => grant.grantId === grantId)) return false;
    writeSealedTrust(buildNextTrustDoc(state, {
      standingGrants: state.standingGrants.map((grant) => (grant.grantId === grantId ? { ...grant, remoteGrantId } : grant)),
    }));
    return true;
  }

  /** @param {string} grantId @returns {LoadedTrustState} */
  function revokeStandingGrant(grantId) {
    const state = requireWritableTrustState('revoke standing-grant');
    return writeSealedTrust(buildNextTrustDoc(state, { standingGrants: state.standingGrants.filter((g) => g.grantId !== grantId) }));
  }

  /**
   * Issue a DPAPI-sealed Same-Account Owner Live-Share Run Grant without an extra native confirmation prompt.
   * Strictly scoped ONLY to `OWNER_LIVE_SHARE_RUN_METHODS` (safe session/sidebar/approval/bot live-share RPCs).
   * @param {{ spaceId?: string, userId?: string, machineId?: string, grantId?: string, allowedMethods?: string[] }} [grantInput]
   * @returns {Promise<{ grant: OwnerLiveShareRunGrantRecord, state: LoadedTrustState }>}
   */
  async function grantOwnerLiveShareRun(grantInput = {}) {
    const state = requireWritableTrustState('issue owner-live-share-run grant');
    const ts = now();
    const validated = buildValidatedOwnerLiveShareRunGrant(grantInput, ts);
    const grantId = validated.grantId || `olsg_${crypto.randomUUID().replaceAll('-', '')}`;
    const previewGrant = { ...validated, grantId };
    const nonce = crypto.randomBytes(16).toString('base64url');
    const digest = computeOwnerLiveShareGrantDigest(previewGrant, { nonce, issuedAtMs: ts, trustMode: state.mode });
    /** @type {OwnerLiveShareRunGrantRecord} */
    const fullGrant = {
      ...previewGrant,
      localAttestation: { scheme: OWNER_LIVE_SHARE_ATTESTATION_SCHEME, issuedAtMs: ts, nonce, trustMode: state.mode, digest },
    };
    const nextState = writeSealedTrust(buildNextTrustDoc(state, { ownerLiveShareRunGrant: fullGrant, updatedAtMs: ts }));
    return { grant: fullGrant, state: nextState };
  }

  /** @returns {LoadedTrustState} */
  function revokeOwnerLiveShareRun() {
    const state = requireWritableTrustState('revoke owner-live-share-run grant');
    if (!state.initialized && !state.ownerLiveShareRunGrant) return state;
    return writeSealedTrust(buildNextTrustDoc(state, { ownerLiveShareRunGrant: null }));
  }

  /** @param {string} workspacePath @returns {LoadedTrustState} */
  function trustWorkspace(workspacePath) {
    const state = requireWritableTrustState('trust workspace');
    const authorized = authority().resolveAuthorizedCwd(workspacePath);
    if (!authorized) {
      throw createCloudError('WORKSPACE_UNAUTHORIZED', `Workspace is outside workspace-authority: ${String(workspacePath)}`);
    }
    const nextWorkspaces = state.trustedWorkspaces.includes(authorized)
      ? state.trustedWorkspaces
      : [...state.trustedWorkspaces, authorized];
    return writeSealedTrust(buildNextTrustDoc(state, { trustedWorkspaces: nextWorkspaces }));
  }

  /**
   * Evaluate active standing grants and DPAPI-sealed Owner Live-Share Run Grant for `run` tier in `enforce` mode.
   * @param {LoadedTrustState} state
   * @param {Record<string, any>} request
   * @param {{ workspacePath?: string, relativePath: string, additionalRelativePaths: string[], additionalPathOutsideCwd: boolean, packRelativePaths: string[], packPathOutsideCwd: boolean }} pathCheck
   * @param {{ ownerLiveShareContext?: OwnerLiveShareContext | null }} evalOpts
   */
  function matchEnforceRunGrant(state, request, pathCheck, evalOpts) {
    if ((state.effectiveMode !== 'enforce' && state.effectiveMode !== 'observe')
      || state.tamperDetected || state.keychainUnavailable) return null;
    const matched = findMatchingStandingGrant(
      state.standingGrants,
      {
        method: String(request.method),
        spaceId: request.spaceId,
        botId: request.botId,
        deviceId: request.deviceId,
        logicalRepoKey: request.logicalRepoKey,
        workspacePath: pathCheck.workspacePath,
        relativePath: pathCheck.relativePath,
        additionalRelativePaths: pathCheck.additionalRelativePaths,
        additionalPathOutsideCwd: pathCheck.additionalPathOutsideCwd,
        packRelativePaths: pathCheck.packRelativePaths,
        packPathOutsideCwd: pathCheck.packPathOutsideCwd,
        command: request.command,
      },
      'run',
      now(),
    );
    if (matched) {
      return { allowed: true, decision: 'allow-standing-grant', tier: /** @type {PermissionTier} */ ('run'), mode: /** @type {TrustMode} */ ('enforce'), grantId: matched.grantId };
    }
    const ownerCtx = Object.prototype.hasOwnProperty.call(evalOpts, 'ownerLiveShareContext')
      ? evalOpts.ownerLiveShareContext
      : request?.ownerLiveShareContext;
    if (state.ownerLiveShareRunGrant && doesOwnerLiveShareGrantAuthorize(state.ownerLiveShareRunGrant, request, ownerCtx)) {
      return {
        allowed: true,
        decision: 'allow-owner-live-share-run-grant',
        tier: /** @type {PermissionTier} */ ('run'),
        mode: /** @type {TrustMode} */ ('enforce'),
        grantId: state.ownerLiveShareRunGrant.grantId,
      };
    }
    return null;
  }

  /**
   * Evaluate an inbound device-tunnel request against the verified `.seal`
   * policy, three-tier gate, workspace authority, standing grants, and optional
   * single-action native confirmation callback.
   * @param {{
   *   method: string,
   *   permissionTier?: string,
   *   spaceId?: string,
   *   botId?: string,
   *   deviceId?: string,
   *   cwd?: string,
   *   path?: string,
   *   relativePath?: string,
   *   additionalWorkspaces?: string[],
   *   additionalTargets?: string[],
   *   packPath?: string,
   *   packOutPath?: string,
   *   logicalRepoKey?: string,
   *   command?: string,
   *   actorUserId?: string,
   *   ownerLiveShareContext?: OwnerLiveShareContext | null,
   * }} request
   * @param {{
   *   confirmAction?: (prompt: Record<string, unknown>) => Promise<unknown> | unknown,
   *   ownerLiveShareContext?: OwnerLiveShareContext | null,
   * }} [evalOpts]
   * @returns {Promise<{
   *   allowed: boolean,
   *   decision: string,
   *   tier: PermissionTier,
   *   mode: TrustMode,
   *   code?: string,
   *   reason?: string,
   *   grantId?: string,
   *   auditWarning?: boolean,
   *   wouldDeny?: boolean,
   *   skipAudit?: boolean,
   * }>}
   */
  async function evaluateInboundAction(request, evalOpts = {}) {
    const state = load();
    const tier = classifyInboundAction(request?.method);
    if (tier === 'unknown') {
      return {
        allowed: false,
        decision: 'deny',
        tier,
        mode: state.effectiveMode,
        code: 'DEVICE_TRUST_DENIED',
        reason: 'unknown-method',
      };
    }
    if (isTierSpoofed(request?.permissionTier, tier)) {
      return {
        allowed: false,
        decision: 'deny',
        tier,
        mode: state.effectiveMode,
        code: 'DEVICE_TRUST_DENIED',
        reason: 'tier-mismatch',
      };
    }
    const pathCheck = verifyRequestWorkspacePath(authority(), request, tier);
    if (!pathCheck.ok) {
      return {
        allowed: false,
        decision: 'deny',
        tier,
        mode: state.effectiveMode,
        code: pathCheck.code || 'DEVICE_TRUST_DENIED',
        reason: pathCheck.reason,
      };
    }
    // High-risk `computer-use` ALWAYS precedes mode branches: NEVER allowed silently
    // under `off` or `observe`, and NEVER eligible for standing grants.
    if (tier === 'computer-use') {
      return evaluateComputerUseAction(state, request, evalOpts);
    }
    if (state.effectiveMode === 'off') {
      // Validation disabled: ordinary read-only/run requests pass without grant evaluation
      // or trust-validation audit entries. Higher-risk invariants (unknown/tier spoof,
      // workspace boundary, computer-use, tamper fail-closed) were already enforced above.
      return {
        allowed: true,
        decision: 'allow-off',
        tier,
        mode: 'off',
        auditWarning: false,
        wouldDeny: false,
        skipAudit: true,
      };
    }
    if (state.effectiveMode === 'observe') {
      // Observe-only: evaluate run grants so ungranted run actions are still recorded as
      // warnings, but never block or pop a native confirmation prompt.
      if (tier === 'run') {
        const grantVerdict = matchEnforceRunGrant(state, request, pathCheck, evalOpts);
        if (grantVerdict) {
          return {
            allowed: true,
            decision: 'allow-observed',
            tier,
            mode: 'observe',
            grantId: grantVerdict.grantId,
            auditWarning: false,
            wouldDeny: false,
          };
        }
        return {
          allowed: true,
          decision: 'allow-observed',
          tier,
          mode: 'observe',
          auditWarning: true,
          wouldDeny: true,
        };
      }
      return {
        allowed: true,
        decision: 'allow-observed',
        tier,
        mode: 'observe',
        auditWarning: false,
        wouldDeny: false,
      };
    }
    if (tier === 'read-only') {
      return { allowed: true, decision: 'allow-read-only', tier, mode: state.effectiveMode };
    }
    if (tier === 'run') {
      const grantVerdict = matchEnforceRunGrant(state, request, pathCheck, evalOpts);
      if (grantVerdict) return grantVerdict;
    }
    if (typeof evalOpts.confirmAction === 'function') {
      const approved = isNativeApprovalGranted(
        await evalOpts.confirmAction({ kind: 'inbound-action', tier, request }),
      );
      if (approved) {
        return { allowed: true, decision: 'allow-once', tier, mode: state.effectiveMode };
      }
    }
    return {
      allowed: false,
      decision: 'deny',
      tier,
      mode: state.effectiveMode,
      code: 'DEVICE_TRUST_DENIED',
      reason: state.tamperDetected
        ? `trust-tampered:${state.reason}`
        : 'confirmation-required',
    };
  }

  return {
    trustFilePath,
    sealFilePath,
    nextFilePath,
    load,
    ensureInitialized,
    resetAfterTamper,
    setMode,
    issueStandingGrant,
    linkRemoteGrant,
    revokeStandingGrant,
    grantOwnerLiveShareRun,
    revokeOwnerLiveShareRun,
    trustWorkspace,
    evaluateInboundAction,
    classifyInboundAction,
  };
}

module.exports = {
  createDeviceTrustManager,
  classifyInboundAction,
};
