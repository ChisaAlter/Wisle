/**
 * Multi-machine execution carriers (`local | cloud | paired-device | ssh`),
 * narrow desktop cloud-control bridge client (`captain-cloud-control` scope),
 * mandatory local `authorizeWorkspaceAccess` re-verification before settling
 * cloud diffs, and dual-gate in-flight budget helpers.
 */
import path from 'node:path';
import { internalSecret } from 'dsh-shared/internal-secret';
import { authorizeWorkspaceAccess } from 'dsh-shared/workspace-access';
import { isManagedBotHomeRelPath } from './bot-managed-files.js';
import {
  MACHINE_KINDS,
  VALID_INTO_MODES,
  assertMultimachineSpecRules,
  mapSealConstraintsToDevicePolicy,
  resolveMachineTarget,
  resolveStructuredVerifyArgv,
} from './execution-spec.js';

export {
  MACHINE_KINDS,
  VALID_INTO_MODES,
  assertMultimachineSpecRules,
  mapSealConstraintsToDevicePolicy,
  resolveMachineTarget,
  resolveStructuredVerifyArgv,
};

export const CLOUD_CONTROL_TOKEN_KEY = 'DSH_CAPTAIN_CLOUD_CONTROL_TOKEN';

const CONTROL_BRIDGE_TIMEOUT_MS = 60_000;
const OFFLINE_ERROR_CODES = new Set([
  'device_offline', 'node_offline', 'peer_disconnected', 'tunnel_disconnected',
  'ssh_disconnected', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH',
]);

/** @param {unknown} v */
const optTrimmedStr = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

const BLOCKED_CONTROL_ENV_KEY_RE = /^(?:DSH_CAPTAIN_|DSH_DESKTOP_INSTALL_)/iu;
const BLOCKED_CONTROL_TOKEN_PREFIXES = Object.freeze(['dsh_capt_', 'dsh_plug_']);

/**
 * Strip control-bridge secrets from child worker environments (case-insensitive for Windows
 * plus prefix value scrubbing) so worker subprocesses never inherit control bearer tokens.
 * @param {Record<string, string | undefined>} env
 */
export function stripCloudControlEnv(env) {
  /** @type {Record<string, string | undefined>} */
  const clean = {};
  if (!env || typeof env !== 'object') return clean;
  for (const [key, value] of Object.entries(env)) {
    if (BLOCKED_CONTROL_ENV_KEY_RE.test(key)) continue;
    if (typeof value === 'string' && BLOCKED_CONTROL_TOKEN_PREFIXES.some((p) => value.startsWith(p))) continue;
    clean[key] = value;
  }
  return clean;
}

/** @param {{ url?: string, token?: string }} [options] */
export function resolveCloudControlConfig(options = {}) {
  const url = optTrimmedStr(options?.url)
    || optTrimmedStr(process.env.DSH_CAPTAIN_CLOUD_CONTROL_ORIGIN)
    || optTrimmedStr(process.env.DSH_DESKTOP_INSTALL_URL);
  const token = optTrimmedStr(options?.token)
    || optTrimmedStr(internalSecret(CLOUD_CONTROL_TOKEN_KEY))
    || optTrimmedStr(process.env[CLOUD_CONTROL_TOKEN_KEY]);
  return url && token ? { url: url.replace(/\/+$/u, ''), token } : null;
}

/** @param {Response} res */
async function parseBridgeResponse(res) {
  const json = await res.json().catch(() => null);
  const obj = json && typeof json === 'object' ? json : null;
  if (!res.ok) {
    return {
      ok: false, status: res.status,
      code: obj?.code || `http_${res.status}`,
      error: obj?.error || obj?.reason || `Control bridge HTTP ${res.status}`,
      ...(obj ?? {}),
    };
  }
  return obj ?? { ok: false, code: 'invalid_response', error: 'Empty bridge response.' };
}

/**
 * Create a narrow HTTP client for the 5 host desktop cloud-control routes using
 * the isolated `captain-cloud-control` scope token.
 * @param {{ controlBridge?: any, url?: string, token?: string, fetchImpl?: typeof fetch, timeoutMs?: number }} [options]
 */
export function createCloudControlBridgeClient(options = {}) {
  if (options?.controlBridge && typeof options.controlBridge === 'object') return options.controlBridge;
  const fetchImpl = options?.fetchImpl ?? fetch;
  const timeoutMs = Number.isFinite(options?.timeoutMs) && Number(options.timeoutMs) > 0
    ? Number(options.timeoutMs)
    : CONTROL_BRIDGE_TIMEOUT_MS;

  /** @param {string} pathname @param {Record<string, any>} body @param {AbortSignal | null | undefined} [signal] */
  async function post(pathname, body, signal) {
    const cfg = resolveCloudControlConfig(options);
    if (!cfg) return { ok: false, code: 'control_bridge_unavailable', error: 'Desktop captain-cloud-control bridge is not configured.' };
    if (signal?.aborted) return { ok: false, code: 'aborted', error: 'Control bridge request aborted.' };
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const mergedSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
    try {
      const res = await fetchImpl(`${cfg.url}${pathname}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
        signal: mergedSignal,
      });
      return await parseBridgeResponse(res);
    } catch (err) {
      const e = /** @type {any} */ (err);
      return { ok: false, code: signal?.aborted ? 'aborted' : (e?.code || 'bridge_transport_error'), error: String(e?.message ?? err) };
    }
  }

  return {
    /** @param {Record<string, any>} payload @param {AbortSignal | null} [signal] */
    cloudMachines: (payload, signal) => post('/desktop/cloud-machines', payload, signal),
    /** @param {Record<string, any>} payload @param {AbortSignal | null} [signal] */
    cloudDeviceRpc: (payload, signal) => post('/desktop/cloud-device-rpc', payload, signal),
    /** @param {Record<string, any>} payload @param {AbortSignal | null} [signal] */
    cloudSpaceSession: (payload, signal) => post('/desktop/cloud-space-session', payload, signal),
    /** @param {Record<string, any>} payload @param {AbortSignal | null} [signal] */
    cloudWorkspaceMove: (payload, signal) => post('/desktop/cloud-workspace-move', payload, signal),
    /** @param {Record<string, any>} payload @param {AbortSignal | null} [signal] */
    cloudBilling: (payload, signal) => post('/desktop/cloud-billing', payload, signal),
  };
}

/** @param {any[]} rawEntries */
function extractDiffTargetPaths(rawEntries) {
  /** @type {string[]} */
  const paths = [];
  for (const entry of rawEntries) {
    if (typeof entry === 'string') { paths.push(entry); continue; }
    if (!entry || typeof entry !== 'object') {
      throw Object.assign(new Error('Invalid diff path entry'), { code: 'invalid_diff_entry' });
    }
    for (const key of ['path', 'relPath', 'targetPath', 'newPath', 'oldPath']) {
      if (typeof entry[key] === 'string' && entry[key].trim()) paths.push(entry[key]);
    }
  }
  return paths;
}

/** @param {string} detailCode @param {string} reason @param {any} [rejectedPath] @returns {{ ok: false, code: string, detailCode: string, reason: string, rejectedPath?: any }} */
function denyCloudDiff(detailCode, reason, rejectedPath = undefined) {
  return { ok: false, code: 'cloud_diff_access_denied', detailCode, ...(rejectedPath !== undefined ? { rejectedPath } : {}), reason };
}

/** @param {string} rawTarget @param {any} opts @returns {{ ok: true, resolvedTargets: Array<{ rootId: string, relPath: string, canonicalPath: string }> } | { ok: false, code: string, detailCode: string, reason: string, rejectedPath?: any }} */
function authorizeOneCloudDiffPath(rawTarget, opts) {
  const trimmed = String(rawTarget ?? '').trim();
  if (!trimmed) return denyCloudDiff('empty_target', 'Empty path in cloud diff.', rawTarget);
  if (path.isAbsolute(trimmed) || /^[a-zA-Z]:/u.test(trimmed) || trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    return denyCloudDiff('absolute_path_denied', `Cloud diff path must be workspace-relative: ${trimmed}`, trimmed);
  }
  const normRel = trimmed.replace(/\\/gu, '/').replace(/^\.\//u, '');
  if (normRel.split('/').includes('..')) {
    return denyCloudDiff('path_traversal_denied', `Cloud diff path contains parent traversal: ${trimmed}`, trimmed);
  }
  if (opts.checkManagedBotHome && isManagedBotHomeRelPath(normRel)) {
    return denyCloudDiff('managed_file_denied', `Cloud diff attempts to overwrite managed path: ${normRel}`, trimmed);
  }
  const verdict = authorizeWorkspaceAccess(
    {
      trustedRoots: [{ rootId: 'workspace', canonicalPath: opts.root, allowGitRepo: false }],
      scopeCeiling: opts.scopeCeiling,
      writePaths: opts.writePaths,
      protectedRelPaths: opts.protectedRelPaths,
      dshHome: opts.dshHome,
    },
    { tool: 'cloud_diff_apply', kind: 'write', rawTargets: [trimmed] },
  );
  if (!verdict.ok) {
    return denyCloudDiff(verdict.code, `Local authorizeWorkspaceAccess rejected cloud diff path "${trimmed}" (${verdict.code}): ${verdict.reason}`, trimmed);
  }
  return { ok: true, resolvedTargets: verdict.resolvedTargets };
}

/** @param {any} params @returns {{ ok: true, verifiedTargets: Array<{ rootId: string, relPath: string, canonicalPath: string }> } | { ok: false, code: string, detailCode: string, reason: string, rejectedPath?: any }} */
export function verifyCloudDiffLocalAccess(params) {
  const root = optTrimmedStr(params?.localWorkspaceRoot);
  if (!root) return denyCloudDiff('missing_workspace_root', 'localWorkspaceRoot is required to authorize cloud diff.');
  if (!Array.isArray(params?.diffPaths)) return denyCloudDiff('invalid_diff_paths', 'diffPaths must be an array.');
  if (params.diffPaths.length === 0) return { ok: true, verifiedTargets: [] };

  let rawTargets;
  try { rawTargets = extractDiffTargetPaths(params.diffPaths); }
  catch (err) { return denyCloudDiff('invalid_diff_entry', String(/** @type {any} */ (err)?.message ?? err)); }
  if (rawTargets.length === 0) return denyCloudDiff('empty_diff_targets', 'Cloud diff entries contained no valid paths.');

  const protectedRelPaths = new Set(
    params.protectedRelPaths instanceof Set ? [...params.protectedRelPaths] : (Array.isArray(params.protectedRelPaths) ? params.protectedRelPaths : []),
  );
  protectedRelPaths.add('.seal');

  const checkOpts = {
    root, scopeCeiling: params.scopeCeiling ?? 'development', writePaths: params.writePaths,
    protectedRelPaths, dshHome: params.dshHome ?? '', checkManagedBotHome: params.checkManagedBotHome === true,
  };
  /** @type {Array<{ rootId: string, relPath: string, canonicalPath: string }>} */
  const verifiedTargets = [];
  for (const rawTarget of rawTargets) {
    const res = authorizeOneCloudDiffPath(rawTarget, checkOpts);
    if (!res.ok) return res;
    verifiedTargets.push(...(/** @type {any} */ (res).resolvedTargets));
  }
  return { ok: true, verifiedTargets };
}

/** @param {any} resultOrError */
export function isNodeOfflineSignal(resultOrError) {
  if (!resultOrError || typeof resultOrError !== 'object') return false;
  if (resultOrError.offline === true || resultOrError.parked === true) return true;
  return OFFLINE_ERROR_CODES.has(String(resultOrError.code ?? ''));
}

/** @param {string} stage @param {string} machineRef @param {any} spec @param {any} res @param {string} defaultReason */
function buildParkedCarrierResult(stage, machineRef, spec, res, defaultReason) {
  return {
    parked: true,
    parkedReason: String(res.code || res.parkedReason || defaultReason),
    checkpoint: res.checkpoint ?? { stage, machineRef, workspaceRef: spec.workspaceRef || spec.cwd, dispatchId: spec.dispatchId },
  };
}

/** @param {any} diffRes */
function pickDiffPaths(diffRes) {
  if (Array.isArray(diffRes.diffPaths)) return diffRes.diffPaths;
  if (Array.isArray(diffRes.files)) return diffRes.files;
  return Array.isArray(diffRes.packfilePaths) ? diffRes.packfilePaths : [];
}

/** @param {any} startRes @param {any} spec @param {any} controlBridge @param {string} machineRef */
async function fetchCloudDiffPayload(startRes, spec, controlBridge, machineRef) {
  if (startRes.diff) return { ok: true, ...startRes.diff };
  return controlBridge.cloudSpaceSession({
    action: 'fetch-diff', machineRef, spaceId: spec.spaceId ?? undefined,
    workspaceRef: spec.workspaceRef ?? undefined,
    requestId: `${spec.requestId || spec.dispatchId}:diff`, dispatchId: spec.dispatchId,
  });
}

/** @param {any} res @param {string} fallbackError @param {any} [fallbackUsage] */
function makeCarrierFailResult(res, fallbackError, fallbackUsage = null) {
  return {
    ok: false,
    turn: { ok: false, error: res?.error || res?.code || fallbackError },
    verify: null,
    worktree: null,
    usage: res?.usage ?? fallbackUsage,
  };
}

/** @param {any} spec @param {any} startRes @param {any} diffRes @param {string} localWorkspaceRoot @param {string} dshHome */
function authorizeAndBuildCloudOutcome(spec, startRes, diffRes, localWorkspaceRoot, dshHome) {
  const localAuth = verifyCloudDiffLocalAccess({
    localWorkspaceRoot, diffPaths: pickDiffPaths(diffRes), dshHome,
    scopeCeiling: spec.scopeCeiling, writePaths: spec.writePaths,
    protectedRelPaths: spec.protectedRelPaths, checkManagedBotHome: spec.checkManagedBotHome === true,
  });
  const usage = diffRes.usage ?? startRes.usage ?? null;
  if (!localAuth.ok) {
    return {
      ok: false, code: localAuth.code, diffVerdict: localAuth,
      turn: { ok: false, error: localAuth.reason },
      verify: { ok: false, exitCode: 1, tail: localAuth.reason },
      worktree: { isolated: true, retained: false, summary: localAuth.reason },
      usage,
    };
  }
  const remoteVerify = startRes.verify ?? diffRes.verify ?? null;
  const verifiedTargets = localAuth.verifiedTargets;
  return {
    ok: !remoteVerify || remoteVerify.ok !== false,
    turn: { ok: true, reply: startRes.reply ?? diffRes.summary ?? 'cloud execution completed', verifiedTargets },
    verify: remoteVerify,
    worktree: {
      isolated: true, retained: Boolean(diffRes.retained), worktreePath: localWorkspaceRoot,
      treeOid: diffRes.treeOid ?? startRes.treeOid ?? null,
      candidateOid: diffRes.candidateOid ?? startRes.candidateOid ?? null,
      verifiedTargets,
    },
    usage,
  };
}

/** @param {any} params */
async function executeCloudCarrierTurn({ spec, controlBridge, localWorkspaceRoot, dshHome, onVerifying }) {
  const machineRef = spec.machineRef || spec.machineId || 'cloud';
  const startRes = await controlBridge.cloudSpaceSession({
    action: 'start', machineRef, spaceId: spec.spaceId ?? undefined, workspaceRef: spec.workspaceRef ?? undefined,
    machineSize: spec.machineSize ?? undefined, requestId: spec.requestId || spec.dispatchId,
    dispatchId: spec.dispatchId, leaseTtlMs: spec.leaseTtlMs ?? undefined,
    prompt: spec.prompt, verifyArgv: spec.verifyArgv ?? undefined,
  });
  if (isNodeOfflineSignal(startRes)) return buildParkedCarrierResult('running', machineRef, spec, startRes, 'cloud_session_disconnected');
  if (!startRes || startRes.ok === false) return makeCarrierFailResult(startRes, 'cloud_session_failed');

  if (onVerifying) onVerifying();
  const diffRes = await fetchCloudDiffPayload(startRes, spec, controlBridge, machineRef);
  if (isNodeOfflineSignal(diffRes)) return buildParkedCarrierResult('verifying', machineRef, spec, diffRes, 'cloud_diff_fetch_disconnected');
  if (!diffRes || diffRes.ok === false) return makeCarrierFailResult(diffRes, 'cloud_diff_fetch_failed', startRes.usage ?? null);
  return authorizeAndBuildCloudOutcome(spec, startRes, diffRes, localWorkspaceRoot, dshHome);
}

/** @param {{ pathPrefixes: string[], commandPrefixes: string[] }} policy */
function buildOptionalDevicePolicyFields(policy) {
  return {
    ...(policy.pathPrefixes.length > 0 ? { pathPrefixes: policy.pathPrefixes } : {}),
    ...(policy.commandPrefixes.length > 0 ? { commandPrefixes: policy.commandPrefixes } : {}),
  };
}

/** @param {any} params */
async function runDeviceVerifyStep({ spec, controlBridge, machineRef, verifyMethod, workspaceRef, cwd, policy }) {
  const verifyRes = await controlBridge.cloudDeviceRpc({
    machineRef, method: verifyMethod,
    params: { dispatchId: spec.dispatchId, workspaceRef, cwd, argv: spec.verifyArgv },
    requestId: `${spec.requestId || spec.dispatchId}:verify`, leaseTtlMs: spec.leaseTtlMs ?? undefined,
    ...buildOptionalDevicePolicyFields(policy),
  });
  if (isNodeOfflineSignal(verifyRes)) {
    return { parkedResult: buildParkedCarrierResult('verifying', machineRef, spec, verifyRes, 'node_offline_during_verify'), verify: null };
  }
  const exitCode = Number.isFinite(verifyRes?.exitCode) ? Number(verifyRes.exitCode) : (verifyRes?.ok ? 0 : 1);
  return {
    parkedResult: null,
    verify: {
      ok: Boolean(verifyRes?.ok && exitCode === 0), exitCode,
      tail: String(verifyRes?.tail ?? verifyRes?.output ?? verifyRes?.error ?? '').slice(0, 1600),
      machineRef, workspaceRef,
    },
  };
}

/** @param {any} spec @param {any} runRes @param {any} verify @param {string} machineRef */
function buildDeviceCarrierOutcome(spec, runRes, verify, machineRef) {
  return {
    ok: !verify || verify.ok,
    turn: { ok: true, reply: runRes.reply ?? `${spec.machineKind} execution completed` },
    verify,
    worktree: {
      isolated: spec.into === 'new-worktree', retained: Boolean(runRes.retained),
      worktreePath: runRes.cwd || spec.cwd,
      treeOid: runRes.treeOid ?? null, candidateOid: runRes.candidateOid ?? null, machineRef,
    },
    usage: runRes.usage ?? null,
  };
}

/** @param {any} params */
async function executeDeviceCarrierTurn({ spec, controlBridge, onVerifying }) {
  const policy = mapSealConstraintsToDevicePolicy({
    pathPrefixes: spec.pathPrefixes, commandPrefixes: spec.commandPrefixes,
    seal: spec.sealPolicy, inboundAction: spec.inboundPolicy,
  });
  const machineRef = spec.machineRef || spec.machineId || spec.machineKind;
  const isSsh = spec.machineKind === 'ssh';
  const targetWorkspaceRef = spec.workspaceRef || spec.cwd;

  const runRes = await controlBridge.cloudDeviceRpc({
    machineRef, method: isSsh ? 'ssh.worker.run' : 'worker.run',
    params: {
      dispatchId: spec.dispatchId, workspaceRef: targetWorkspaceRef, cwd: spec.cwd,
      into: spec.into, baseRef: spec.baseRef ?? undefined, branchName: spec.branchName ?? undefined, prompt: spec.prompt,
    },
    requestId: spec.requestId || spec.dispatchId, leaseTtlMs: spec.leaseTtlMs ?? undefined,
    ...buildOptionalDevicePolicyFields(policy),
  });
  if (isNodeOfflineSignal(runRes)) return buildParkedCarrierResult('running', machineRef, spec, runRes, 'node_offline');
  if (!runRes || runRes.ok === false) return makeCarrierFailResult(runRes, `${spec.machineKind}_worker_failed`);

  let verify = null;
  if (Array.isArray(spec.verifyArgv) && spec.verifyArgv.length > 0) {
    if (onVerifying) onVerifying();
    const verifyStep = await runDeviceVerifyStep({
      spec, controlBridge, machineRef, verifyMethod: isSsh ? 'ssh.worker.verify' : 'worker.verify',
      workspaceRef: runRes.workspaceRef || targetWorkspaceRef, cwd: runRes.cwd || spec.cwd, policy,
    });
    if (verifyStep.parkedResult) return verifyStep.parkedResult;
    verify = verifyStep.verify;
  }
  return buildDeviceCarrierOutcome(spec, runRes, verify, machineRef);
}

/**
 * Execute a remote turn on `cloud`, `paired-device`, or `ssh` via the narrow desktop control bridge.
 * @param {{ spec: any, controlBridge: any, localWorkspaceRoot: string, dshHome?: string, onVerifying?: () => void }} params
 * @returns {Promise<Record<string, any>>}
 */
export async function executeRemoteCarrierTurn(params) {
  if (!params?.controlBridge) {
    return { ok: false, error: 'control_bridge_unavailable', code: 'control_bridge_unavailable' };
  }
  if (params.spec.machineKind === 'cloud') {
    return executeCloudCarrierTurn({
      spec: params.spec, controlBridge: params.controlBridge,
      localWorkspaceRoot: params.localWorkspaceRoot, dshHome: params.dshHome ?? '', onVerifying: params.onVerifying ?? null,
    });
  }
  return executeDeviceCarrierTurn({ spec: params.spec, controlBridge: params.controlBridge, onVerifying: params.onVerifying ?? null });
}

/** @param {any} controlBridge @param {any} budgetService @param {any} spec @param {string | null} reservationId @param {number} amount */
async function reserveCloudBillingGate(controlBridge, budgetService, spec, reservationId, amount) {
  let remoteRes;
  try {
    remoteRes = await controlBridge.cloudBilling({ action: 'reserve', dispatchId: spec.dispatchId, reservationId, estimatedUsd: amount });
  } catch (err) {
    budgetService.releaseDispatchBudget(spec.dispatchId);
    throw err;
  }
  if (!remoteRes || remoteRes.ok === false) {
    budgetService.releaseDispatchBudget(spec.dispatchId);
    throw Object.assign(
      new Error(remoteRes?.error || remoteRes?.reason || 'Cloud billing reservation rejected.'),
      { code: remoteRes?.code || 'cloud_billing_reserve_failed' },
    );
  }
}

/** @param {any} budgetService @param {any} spec @param {number} estimatedUsd */
function shouldReserveBudgetForSpec(budgetService, spec, estimatedUsd) {
  if (typeof budgetService?.reserveDispatchBudget !== 'function') return false;
  return estimatedUsd > 0 || spec.machineKind === 'cloud' || spec.enforceBudgetReservation === true;
}

/** @param {{ budgetService?: any, controlBridge?: any, spec: any }} params */
export async function reserveDualGateBudget({ budgetService, controlBridge, spec }) {
  const estimatedUsd = Math.max(0, Number(spec.estimatedUsd ?? 0) || 0);
  if (!shouldReserveBudgetForSpec(budgetService, spec, estimatedUsd)) {
    return { reserved: false, reservationId: null, idempotent: false };
  }
  const localRes = budgetService.reserveDispatchBudget({ botId: spec.botId, dispatchId: spec.dispatchId, estimatedUsd });
  if (!localRes || localRes.ok !== true) {
    throw Object.assign(
      new Error(localRes?.reason || 'Dispatch blocked by budget reservation gate.'),
      { code: localRes?.code || 'budget_exceeded', gate: localRes?.gate ?? null, details: localRes },
    );
  }
  const reservationId = localRes.reservation?.reservationId ?? null;
  const needsRemote = spec.machineKind === 'cloud' && !localRes.idempotent && typeof controlBridge?.cloudBilling === 'function';
  if (needsRemote) {
    await reserveCloudBillingGate(controlBridge, budgetService, spec, reservationId, estimatedUsd);
  }
  return { reserved: true, reservationId, idempotent: Boolean(localRes.idempotent) };
}

/** @param {{ budgetService?: any, controlBridge?: any, spec: any, reservationId?: string | null, reason?: string }} params */
export async function releaseDualGateBudget({ budgetService, controlBridge, spec, reservationId = null, reason = 'dispatch_failed' }) {
  if (typeof budgetService?.releaseDispatchBudget === 'function') {
    try { budgetService.releaseDispatchBudget({ dispatchId: spec.dispatchId }); } catch { /* Best-effort rollback. */ }
  }
  if (spec.machineKind === 'cloud' && typeof controlBridge?.cloudBilling === 'function') {
    await controlBridge.cloudBilling({ action: 'release', dispatchId: spec.dispatchId, reservationId: reservationId ?? undefined, reason }).catch(() => null);
  }
}

/** @param {any} usage @param {string} executionId @param {number} attemptEpoch */
function extractSettlementUsage(usage, executionId, attemptEpoch) {
  const u = usage && typeof usage === 'object' ? usage : {};
  const actualUsd = Math.max(0, Number(u.actualUsd ?? u.costUsd ?? 0) || 0);
  const usageEventId = optTrimmedStr(u.usageEventId) || `exec:${executionId}:attempt:${attemptEpoch}`;
  const hasActualSpend = Boolean(usage) && (Number.isFinite(Number(u.actualUsd ?? u.costUsd)) || Number(u.inputTokens ?? 0) > 0);
  return {
    hasActualSpend, actualUsd, usageEventId, modelId: optTrimmedStr(u.modelId) ?? undefined,
    inputTokens: Number(u.inputTokens ?? 0) || 0, cacheReadTokens: Number(u.cacheReadTokens ?? 0) || 0,
    cacheWriteTokens: Number(u.cacheWriteTokens ?? 0) || 0, outputTokens: Number(u.outputTokens ?? 0) || 0,
  };
}

/** @param {{ budgetService?: any, controlBridge?: any, spec: any, executionId: string, attemptEpoch: number, reservationId?: string | null, usage?: any, passed: boolean }} params */
export async function settleDualGateBudget({ budgetService, controlBridge, spec, executionId, attemptEpoch, reservationId = null, usage = null, passed }) {
  if (!reservationId && !budgetService?.getDispatchReservation?.(spec.dispatchId)) return;
  const u = extractSettlementUsage(usage, executionId, attemptEpoch);
  if (!passed && !u.hasActualSpend) {
    await releaseDualGateBudget({ budgetService, controlBridge, spec, reservationId, reason: 'execution_failed' });
    return;
  }
  if (typeof budgetService?.settleDispatchBudget === 'function') {
    try {
      budgetService.settleDispatchBudget({ dispatchId: spec.dispatchId, ...u });
    } catch { /* Best-effort settle. */ }
  }
  if (spec.machineKind === 'cloud' && typeof controlBridge?.cloudBilling === 'function') {
    await controlBridge.cloudBilling({
      action: 'settle', dispatchId: spec.dispatchId, reservationId: reservationId ?? undefined,
      actualUsd: u.actualUsd, usageEventId: u.usageEventId,
    }).catch(() => null);
  }
}
