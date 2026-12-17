/**
 * Unified bidirectional execution switching (`local <-> cloud-sandbox`),
 * authoritative target metadata projection (never guessing cloud-sandbox on missing metadata),
 * and four-state convergence (`switching` / `confirming` / `committed` / `aborted`).
 */

import { authContextOf, sameAuthContext } from './cloud-store-normalize.js';
import { reportedTarget, targetUnavailable } from './execution-location.js';
import muxPkg from '../../../src/shared/cloud-multiplexer/index.js';

const { decodeCloudId, encodeCloudId, isManagedBotOwnerTag } = muxPkg;
const LIST_SYNC_TIMEOUT_MS = 2500;
const UNKNOWN_PENDING_STATE = 'UNKNOWN_PENDING_CONFIRMATION';
const IN_PROGRESS_STATES = new Set(['REQUESTED', 'FREEZING', 'SEALED', 'PREPARED']);

const SWITCH_ERROR_CODE_KEYS = Object.freeze({
  BOT_SWITCH_BLOCKED_ACTIVE_GROUP: 'transfer.switchBlockedActiveGroup',
  BOT_SWITCH_BLOCKED_ACTIVE_WORKER: 'transfer.switchBlockedActiveWorker',
  BOT_SWITCH_BLOCKED_ACTIVE_SIDE_CHAT: 'transfer.switchBlockedActiveSideChat',
  BOT_SWITCH_BLOCKED_UNSUPPORTED_CONSUMER: 'transfer.switchBlockedUnsupportedConsumer',
  BOT_SWITCH_BLOCKED_PLAINTEXT_SECRET: 'transfer.switchBlockedPlaintextSecret',
  IDEMPOTENCY_DIGEST_MISMATCH: 'transfer.switchDigestMismatch',
  STALE_LEASE_EPOCH: 'transfer.switchStaleEpoch',
  VERIFICATION_FAILED: 'transfer.switchVerificationFailed',
  SWITCH_BRIDGE_UNAVAILABLE: 'transfer.switchBridgeUnavailable',
  APPROVAL_ALREADY_CONSUMED: 'transfer.switchApprovalAlreadyConsumed',
  APPROVAL_ACTION_DIGEST_MISMATCH: 'transfer.switchApprovalDigestMismatch',
  APPROVAL_EXPIRED: 'transfer.switchApprovalExpired',
  STANDING_GRANT_REVOKED: 'transfer.switchStandingGrantRevoked',
  GROUP_DELIVERY_DUPLICATE: 'transfer.switchGroupDeliveryDuplicate',
  FAILOVER_DISABLED: 'transfer.switchFailoverDisabled',
  FAILOVER_GRACE_NOT_ELAPSED: 'transfer.switchFailoverGraceNotElapsed',
  FAILOVER_POLICY_CONFLICT: 'transfer.switchFailoverPolicyConflict',
  CHANNEL_NOT_TAKEOVER_ELIGIBLE: 'transfer.switchChannelNotTakeoverEligible',
  OUTBOUND_PENDING_RECONCILE: 'transfer.switchOutboundPendingReconcile',
  WORKSPACE_LOCAL_CONFLICT: 'transfer.switchWorkspaceConflict',
  WORKSPACE_SYNC_TOO_LARGE: 'transfer.switchWorkspaceTooLarge',
  WORKSPACE_SYNC_UNSUPPORTED: 'transfer.switchWorkspaceUnsupported',
});

/**
 * Identify plugin-managed teammate/bot sessions (`dsh-bots:*` / `dsh-whale:*` or explicit `botId`).
 * @param {any} sessionMeta
 * @returns {boolean}
 */
function isManagedBotSession(sessionMeta) {
  if (!sessionMeta || typeof sessionMeta !== 'object') return false;
  if (typeof sessionMeta.botId === 'string' && sessionMeta.botId.trim()) return true;
  const owner = typeof sessionMeta.presentation?.owner === 'string'
    ? sessionMeta.presentation.owner.trim()
    : (typeof sessionMeta.ownerTag === 'string' ? sessionMeta.ownerTag.trim() : '');
  return isManagedBotOwnerTag(owner);
}

/**
 * Resolve managed bot resource identifier from explicit options or session metadata.
 * @param {any} sessionMeta
 * @param {string} [explicitBotId]
 * @returns {string}
 */
function resolveManagedBotId(sessionMeta, explicitBotId = '') {
  const candidates = [
    explicitBotId,
    sessionMeta?.botId,
    sessionMeta?.bot_id,
    sessionMeta?.presentation?.botId,
    sessionMeta?.placement?.botId,
  ];
  for (const cand of candidates) {
    if (typeof cand === 'string' && cand.trim()) return cand.trim();
  }
  return '';
}

/**
 * Read a session's display/durable title from `sessionsSvc` for switch metadata preservation.
 * @param {any} sessionsSvc
 * @param {string | undefined} sessionId
 * @returns {string}
 */
export function readSessionTitle(sessionsSvc, sessionId) {
  const row = sessionId ? sessionsSvc?.list?.getSnapshot?.()?.byId?.[sessionId] : null;
  const candidate = row?.presentation?.title || row?.title || row?.displayTitle || '';
  return typeof candidate === 'string' ? candidate.trim() : '';
}

/**
 * Read raw session row metadata from `sessionsSvc`.
 * @param {any} sessionsSvc
 * @param {string} sessionId
 * @returns {any}
 */
export function readSessionMeta(sessionsSvc, sessionId) {
  return sessionId ? (sessionsSvc?.list?.getSnapshot?.()?.byId?.[sessionId] || null) : null;
}

/** @param {any} record */
function projectAuthoritativeTarget(record) {
  if (!record || typeof record !== 'object') return null;
  const hostKind = typeof record.activeHostKind === 'string'
    ? record.activeHostKind.trim()
    : (typeof record.hostKind === 'string' ? record.hostKind.trim() : '');
  if (hostKind === 'local') {
    return { mode: 'local', deviceId: '' };
  }
  if (hostKind === 'cloud-sandbox') {
    return { mode: 'cloud-sandbox', deviceId: '' };
  }
  if (hostKind === 'cloud-local-target') {
    const devId = String(record.targetDeviceId || record.activeHostId || record.deviceId || '').trim();
    return devId ? { mode: 'cloud-local-target', deviceId: devId } : null;
  }
  const reported = reportedTarget(record);
  if (reported.mode === 'cloud-local-target' && reported.deviceId) {
    return { mode: 'cloud-local-target', deviceId: reported.deviceId };
  }
  if (reported.mode === 'cloud-sandbox') {
    return { mode: 'cloud-sandbox', deviceId: '' };
  }
  const rawMode = typeof record.targetMode === 'string' ? record.targetMode.trim() : '';
  if (rawMode === 'local') {
    return { mode: 'local', deviceId: '' };
  }
  return null;
}

/**
 * Derive authoritative execution target metadata strictly from placement / verifiedReceipt / targetMode / executionTarget.
 * NEVER defaults to `cloud-sandbox` when authoritative target metadata is absent.
 * @param {Record<string, any> | null | undefined} data
 * @param {string} spaceId
 * @returns {{ mode: 'local' | 'cloud-sandbox' | 'cloud-local-target' | 'cloud-unconfirmed', spaceId: string, deviceId: string }}
 */
export function resolveExportTargetMeta(data, spaceId) {
  const cleanSpaceId = String(
    data?.placement?.spaceId
    || data?.spaceId
    || spaceId
    || '',
  ).trim();
  const sources = [
    data?.placement,
    data?.verifiedReceipt,
    data,
    data?.session,
  ];
  for (const src of sources) {
    const projected = projectAuthoritativeTarget(src);
    if (!projected) continue;
    if (projected.mode === 'local') {
      return { mode: 'local', spaceId: '', deviceId: '' };
    }
    if (projected.mode === 'cloud-local-target') {
      return { mode: 'cloud-local-target', spaceId: cleanSpaceId, deviceId: projected.deviceId };
    }
    if (projected.mode === 'cloud-sandbox') {
      return { mode: 'cloud-sandbox', spaceId: cleanSpaceId, deviceId: '' };
    }
  }
  return { mode: 'cloud-unconfirmed', spaceId: cleanSpaceId, deviceId: '' };
}

/**
 * Refresh `sessionsSvc` and wait briefly until `targetSessionId` lands in `sessionsSvc.list`.
 * @param {any} sessionsSvc
 * @param {string} targetSessionId
 * @param {number} [timeoutMs]
 * @returns {Promise<boolean>}
 */
async function waitForSessionInList(sessionsSvc, targetSessionId, timeoutMs = LIST_SYNC_TIMEOUT_MS) {
  if (!sessionsSvc || !targetSessionId) return false;
  const hasRow = () => Boolean(sessionsSvc?.list?.getSnapshot?.()?.byId?.[targetSessionId]);
  if (typeof sessionsSvc.refresh === 'function') {
    try {
      await sessionsSvc.refresh();
    } catch {
      /* Continue waiting via subscription fallback if refresh threw transiently. */
    }
  }
  if (hasRow()) return true;
  if (typeof sessionsSvc?.list?.subscribe !== 'function') return false;
  return new Promise((resolve) => {
    let settled = false;
    /** @type {(() => void) | null} */
    let unsub = null;
    /** @param {boolean} found */
    const done = (found) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsub?.();
      resolve(found);
    };
    const timer = setTimeout(() => done(hasRow()), timeoutMs);
    unsub = sessionsSvc.list.subscribe(() => {
      if (hasRow()) done(true);
    });
    if (hasRow()) done(true);
  });
}

/** @param {string} spaceId @param {string} rawId */
function resolveVirtualCloudId(spaceId, rawId) {
  const trimmed = String(rawId || '').trim();
  if (!trimmed) return '';
  return decodeCloudId(trimmed) ? trimmed : encodeCloudId(spaceId, trimmed);
}

/** @param {readonly unknown[]} candidates */
function firstNonEmpty(candidates) {
  for (const cand of candidates) {
    if (typeof cand === 'string' && cand.trim()) return cand.trim();
  }
  return '';
}

/** @param {string} code @param {string} rawMessage */
function matchSwitchErrorLocaleKey(code, rawMessage) {
  const table = /** @type {Record<string, string>} */ (SWITCH_ERROR_CODE_KEYS);
  if (code && Object.prototype.hasOwnProperty.call(table, code)) return table[code];
  if (!rawMessage) return '';
  for (const [knownCode, localeKey] of Object.entries(table)) {
    if (rawMessage.includes(knownCode)) return localeKey;
  }
  return '';
}

/** @param {any} res @param {(key: string, vars?: Record<string, any>) => string} t */
export function formatSwitchError(res, t) {
  if (res?.stale || res?.uiStale || res?.authMatchesCurrentSession === false) {
    return t('transfer.changed');
  }
  const code = firstNonEmpty([res?.errorCode, res?.code, res?.error?.code]);
  const rawMessage = firstNonEmpty([res?.errorMessage, res?.error?.message, typeof res?.error === 'string' ? res.error : '']);
  const localeKey = matchSwitchErrorLocaleKey(code, rawMessage);
  if (localeKey) return t(localeKey);
  return rawMessage ? t('transfer.switchFailed', { error: rawMessage }) : t('bundle.unconfirmed');
}

/** @param {any} cloudStore @param {'startCloudSwitch' | 'getCloudSwitch'} method */
function resolveSwitchBridgeFn(cloudStore, method) {
  if (typeof cloudStore?.[method] === 'function') {
    return (/** @type {any} */ payload) => cloudStore[method](payload);
  }
  const winCloud = /** @type {any} */ (globalThis)?.window?.shell?.cloud;
  if (typeof winCloud?.[method] === 'function') {
    return (/** @type {any} */ payload) => winCloud[method](payload);
  }
  return null;
}

/** @param {any} res */
function unwrapSwitchOutcome(res) {
  if (!res || typeof res !== 'object') return {};
  if (res.result && typeof res.result === 'object') return res.result;
  if (res.raw && typeof res.raw === 'object') return res.raw;
  return res;
}

/** @param {Record<string, any>} outcome @param {'toCloud' | 'toLocal'} direction @param {string} spaceId */
function extractCommittedSessionId(outcome, direction, spaceId) {
  const rawId = firstNonEmpty([
    outcome?.placement?.activeRawSessionId,
    outcome?.activationResult?.rawSessionId,
    outcome?.activationResult?.sessionId,
    outcome?.verifiedReceipt?.rawSessionId,
    outcome?.rawSessionId,
    outcome?.cloudSessionId,
    outcome?.localSessionId,
    outcome?.sessionId,
  ]);
  if (!rawId) return '';
  if (direction === 'toLocal') {
    const decoded = decodeCloudId(rawId);
    return decoded ? decoded.rawId : rawId;
  }
  const resolvedSpaceId = firstNonEmpty([outcome?.placement?.spaceId, outcome?.spaceId, spaceId]);
  return resolvedSpaceId ? resolveVirtualCloudId(resolvedSpaceId, rawId) : rawId;
}

/** @param {any} uiWorkspaceSvc @param {string} sessionId */
async function tryOpenCommittedSession(uiWorkspaceSvc, sessionId) {
  if (!sessionId || typeof uiWorkspaceSvc?.openSession !== 'function') {
    return { ok: true };
  }
  try {
    await uiWorkspaceSvc.openSession(sessionId);
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

/** @param {string} rawCwd */
function isRealLocalProjectCwd(rawCwd) {
  const clean = String(rawCwd || '').trim();
  if (!clean) return false;
  if (/(?:^|[\\/])no-workspace$/i.test(clean)) return false;
  return !clean.startsWith('/home/wisle/') && !clean.startsWith('/workspace');
}

/** @param {Record<string, any>} state @param {'toCloud' | 'toLocal'} direction @param {string} explicitSpaceId @param {(key: string, vars?: Record<string, any>) => string} t @param {{ cwd?: string, isBot?: boolean }} [opts] */
function validateSwitchReady(state, direction, explicitSpaceId, t, opts = {}) {
  const spaceId = String(explicitSpaceId || state?.activeSpaceId || '').trim();
  if (!spaceId) return { ok: false, error: t('transfer.noSpaceWarning'), spaceId: '' };
  if (direction === 'toCloud') {
    const unavailable = targetUnavailable(state, 'cloud-sandbox', '');
    if (unavailable) return { ok: false, error: t(unavailable), spaceId };
    const caps = state?.serverInfo?.capabilities;
    if (!opts.isBot && isRealLocalProjectCwd(opts.cwd || '') && caps && caps.workspaceSync !== true) {
      return { ok: false, error: t('transfer.switchWorkspaceUnsupported'), spaceId };
    }
  }
  return { ok: true, error: '', spaceId };
}

/** @param {any} meta */
function resolveSwitchEpochField(meta) {
  const raw = typeof meta?.placementEpoch === 'number' ? meta.placementEpoch : meta?.leaseEpoch;
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 ? { sourceEpoch: raw } : {};
}

/** @param {string} cleanCwd @param {'toCloud' | 'toLocal'} direction */
function resolveSwitchCwdFields(cleanCwd, direction) {
  if (!cleanCwd) return {};
  if (direction === 'toCloud') return { cwd: cleanCwd };
  if (cleanCwd.startsWith('/home/wisle/') || cleanCwd.startsWith('/workspace')) return {};
  return { targetCwd: cleanCwd };
}

/** @param {{ direction: 'toCloud' | 'toLocal', sessionId: string, spaceId: string, cwd: string, title: string, meta: any, botId?: string, sessionsSvc: any }} opts */
function buildSwitchStartPayload({ direction, sessionId, spaceId, cwd, title, meta, botId, sessionsSvc }) {
  const decoded = decodeCloudId(sessionId);
  const sourceRawSessionId = decoded ? decoded.rawId : sessionId;
  const isBot = Boolean(botId) || isManagedBotSession(meta);
  const resolvedBotId = isBot ? resolveManagedBotId(meta, botId) : '';
  const resourceKind = isBot ? 'bot' : 'session';
  const resourceId = isBot ? (resolvedBotId || sourceRawSessionId) : sourceRawSessionId;
  const cleanCwd = String(cwd || '').trim();
  const cleanTitle = String(title || readSessionTitle(sessionsSvc, sessionId) || '').trim();
  const requestId = `swreq_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

  return {
    requestId,
    resourceKind,
    resourceId,
    ...(isBot && resolvedBotId ? { botId: resolvedBotId } : {}),
    sessionId: sourceRawSessionId,
    sourceRawSessionId,
    spaceId,
    direction: direction === 'toCloud' ? 'local-to-cloud' : 'cloud-to-local',
    source: direction === 'toCloud' ? 'local' : 'cloud-sandbox',
    target: direction === 'toCloud' ? 'cloud-sandbox' : 'local',
    ...resolveSwitchCwdFields(cleanCwd, direction),
    ...(cleanTitle ? { title: cleanTitle } : {}),
    ...resolveSwitchEpochField(meta),
  };
}

/**
 * Project a settled (`COMMITTED` / `ABORTED` / `UNKNOWN_PENDING_CONFIRMATION`) switch response into UI state.
 * Never rolls back a `COMMITTED` switch when `openSession` fails, and never reports failure on `UNKNOWN_PENDING_CONFIRMATION`.
 * @param {{
 *   outcome: Record<string, any>,
 *   direction: 'toCloud' | 'toLocal',
 *   spaceId: string,
 *   sessionId: string,
 *   resourceKind: 'session' | 'bot',
 *   resourceId: string,
 *   startCtx: ReturnType<typeof authContextOf>,
 *   cloudStore: any,
 *   sessionsSvc?: any,
 *   uiWorkspaceSvc?: any,
 *   markConfirming?: (info: { operationId: string, spaceId: string, sessionId: string, direction: 'toCloud' | 'toLocal', resourceKind: 'session' | 'bot', resourceId: string, text: string }) => void,
 *   finishDirect: (text: string, meta?: Record<string, any>) => void,
 *   failDirect: (text: string, meta?: Record<string, any>) => void,
 *   t: (key: string, vars?: Record<string, any>) => string,
 * }} opts
 */
/** @param {Record<string, any>} outcome @param {string} state */
function isPendingSwitchState(outcome, state) {
  return state === UNKNOWN_PENDING_STATE
    || outcome?.confirmationPending === true
    || IN_PROGRESS_STATES.has(state);
}

/** @param {any} cloudStore @param {any} workspacesSvc @param {string} committedCwd */
async function readoptLocalWorkspace(cloudStore, workspacesSvc, committedCwd) {
  if (!isRealLocalProjectCwd(committedCwd) || typeof workspacesSvc?.create !== 'function') return;
  try {
    const createCall = () => workspacesSvc.create({ path: committedCwd });
    await (typeof cloudStore?.runWithCreateTarget === 'function'
      ? cloudStore.runWithCreateTarget({ backend: 'local', mode: 'local', endpoint: 'workspace/create', path: committedCwd }, createCall)
      : createCall());
  } catch {
    /* Best-effort local workspace re-adoption; never block opening a committed session. */
  }
}

/** @param {'toCloud' | 'toLocal'} direction @param {boolean} openedOk @param {Record<string, any>} outcome @param {(key: string, vars?: Record<string, any>) => string} t */
function resolveCommittedToastText(direction, openedOk, outcome, t) {
  if (!openedOk) return t('transfer.switchCommittedOpenFailed');
  const syncedCode = outcome?.workspaceSync?.synced === true;
  if (direction === 'toCloud') {
    return t(syncedCode ? 'transfer.switchedToCloudWithCode' : 'transfer.switchedToCloud');
  }
  return t(syncedCode ? 'transfer.switchedToLocalWithCode' : 'transfer.switchedToLocal');
}

/** @param {Record<string, any>} opts */
async function handleCommittedOutcome({
  outcome,
  operationId,
  direction,
  spaceId,
  startCtx,
  cloudStore,
  sessionsSvc,
  uiWorkspaceSvc,
  workspacesSvc,
  finishDirect,
  t,
}) {
  const currentCtx = authContextOf(cloudStore.getSnapshot());
  if (outcome?.uiStale === true || outcome?.authMatchesCurrentSession === false || !sameAuthContext(startCtx, currentCtx)) {
    finishDirect(t('transfer.changed'), { operationId, phase: 'committed', uiStale: true });
    return { ok: true, state: 'COMMITTED', operationId, uiStale: true };
  }
  const resolvedSpaceId = firstNonEmpty([outcome?.spaceId, spaceId]);
  const targetSessionId = extractCommittedSessionId(outcome, direction, resolvedSpaceId);
  if (direction === 'toCloud' && targetSessionId) {
    const target = resolveExportTargetMeta(outcome, resolvedSpaceId);
    cloudStore.recordSessionTarget?.(targetSessionId, target.mode, { spaceId: target.spaceId, deviceId: target.deviceId });
  }
  if (direction === 'toLocal') {
    const committedCwd = firstNonEmpty([outcome?.workspaceSync?.localCwd, outcome?.activationResult?.cwd, outcome?.verifiedReceipt?.cwd]);
    await readoptLocalWorkspace(cloudStore, workspacesSvc, committedCwd);
  }
  if (targetSessionId) await waitForSessionInList(sessionsSvc, targetSessionId);
  const opened = await tryOpenCommittedSession(uiWorkspaceSvc, targetSessionId);
  const doneText = resolveCommittedToastText(direction, opened.ok, outcome, t);
  finishDirect(doneText, { operationId, phase: 'committed', sessionId: targetSessionId, openFailed: !opened.ok });
  return { ok: true, state: 'COMMITTED', operationId, sessionId: targetSessionId, openFailed: !opened.ok };
}

/** @param {Record<string, any>} opts */
async function settleSwitchOutcome(opts) {
  const { outcome, direction, spaceId, sessionId, resourceKind, resourceId, markConfirming, failDirect, t } = opts;
  const state = firstNonEmpty([outcome?.state]);
  const operationId = firstNonEmpty([outcome?.operationId]);
  const resolvedSpaceId = firstNonEmpty([outcome?.spaceId, spaceId]);

  if (outcome?.unavailable || outcome?.errorCode === 'SWITCH_BRIDGE_UNAVAILABLE') {
    failDirect(formatSwitchError(outcome, t), { operationId, errorCode: 'SWITCH_BRIDGE_UNAVAILABLE', phase: 'aborted' });
    return { ok: false, state: 'ABORTED', errorCode: 'SWITCH_BRIDGE_UNAVAILABLE' };
  }

  if (isPendingSwitchState(outcome, state)) {
    markConfirming?.({ operationId, spaceId: resolvedSpaceId, sessionId, direction, resourceKind, resourceId, text: t('transfer.switchConfirming') });
    return { ok: false, pendingConfirmation: true, state: UNKNOWN_PENDING_STATE, operationId, spaceId: resolvedSpaceId };
  }

  if (state !== 'COMMITTED' && outcome?.ok !== true) {
    const errorCode = firstNonEmpty([outcome?.errorCode]);
    failDirect(formatSwitchError(outcome, t), { operationId, errorCode, phase: 'aborted' });
    return { ok: false, state: state || 'ABORTED', operationId, errorCode };
  }

  return handleCommittedOutcome({ ...opts, operationId, spaceId: resolvedSpaceId });
}

/**
 * Execute unified one-click execution switch (`toCloud` or `toLocal`) for both ordinary and managed bot sessions.
 * @param {{
 *   direction: 'toCloud' | 'toLocal',
 *   cloudStore: any,
 *   sessionId: string,
 *   botId?: string,
 *   cwd?: string,
 *   title?: string,
 *   sessionMeta?: any,
 *   sessionsSvc?: any,
 *   uiWorkspaceSvc?: any,
 *   workspacesSvc?: any,
 *   beginDirect: (spaceId: string, sessionId: string, direction: 'toCloud' | 'toLocal') => boolean,
 *   markConfirming?: (info: { operationId: string, spaceId: string, sessionId: string, direction: 'toCloud' | 'toLocal', resourceKind: 'session' | 'bot', resourceId: string, text: string }) => void,
 *   finishDirect: (text: string, meta?: Record<string, any>) => void,
 *   failDirect: (text: string, meta?: Record<string, any>) => void,
 *   t: (key: string, vars?: Record<string, any>) => string,
 * }} opts
 */
async function performUnifiedSwitch(opts) {
  const {
    direction,
    cloudStore,
    sessionId,
    botId = '',
    cwd = '',
    title = '',
    sessionMeta,
    sessionsSvc,
    uiWorkspaceSvc,
    workspacesSvc,
    beginDirect,
    markConfirming,
    finishDirect,
    failDirect,
    t,
  } = opts;
  const decoded = decodeCloudId(sessionId);
  const meta = sessionMeta ?? readSessionMeta(sessionsSvc, sessionId);
  const state = cloudStore.getSnapshot();
  const isBot = Boolean(botId) || isManagedBotSession(meta);
  const ready = validateSwitchReady(state, direction, decoded?.spaceId || '', t, { cwd, isBot });
  if (!ready.ok) {
    failDirect(ready.error);
    return { ok: false, state: 'ABORTED' };
  }

  const startFn = resolveSwitchBridgeFn(cloudStore, 'startCloudSwitch');
  if (!startFn) {
    failDirect(t('transfer.switchBridgeUnavailable'), { errorCode: 'SWITCH_BRIDGE_UNAVAILABLE', phase: 'aborted' });
    return { ok: false, state: 'ABORTED', errorCode: 'SWITCH_BRIDGE_UNAVAILABLE' };
  }

  const startCtx = authContextOf(state);
  if (!beginDirect(ready.spaceId, sessionId, direction)) return { ok: false };

  const payload = buildSwitchStartPayload({
    direction,
    sessionId,
    spaceId: ready.spaceId,
    cwd,
    title,
    meta,
    botId,
    sessionsSvc,
  });

  let rawRes;
  try {
    rawRes = await startFn(payload);
  } catch (err) {
    rawRes = {
      ok: false,
      state: 'ABORTED',
      errorCode: err && typeof err === 'object' && typeof /** @type {any} */ (err).code === 'string'
        ? /** @type {any} */ (err).code
        : 'SWITCH_FAILED',
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
  const outcome = unwrapSwitchOutcome(rawRes);
  return settleSwitchOutcome({
    outcome,
    direction,
    spaceId: ready.spaceId,
    sessionId,
    resourceKind: payload.resourceKind,
    resourceId: payload.resourceId,
    startCtx,
    cloudStore,
    sessionsSvc,
    uiWorkspaceSvc,
    workspacesSvc,
    markConfirming,
    finishDirect,
    failDirect,
    t,
  });
}

/**
 * Re-query an operation in `UNKNOWN_PENDING_CONFIRMATION` via `getCloudSwitch` and converge UI state.
 * @param {{
 *   operationId: string,
 *   spaceId: string,
 *   direction: 'toCloud' | 'toLocal',
 *   sessionId: string,
 *   resourceKind?: 'session' | 'bot',
 *   resourceId?: string,
 *   cloudStore: any,
 *   sessionsSvc?: any,
 *   uiWorkspaceSvc?: any,
 *   workspacesSvc?: any,
 *   markConfirming?: (info: { operationId: string, spaceId: string, sessionId: string, direction: 'toCloud' | 'toLocal', resourceKind: 'session' | 'bot', resourceId: string, text: string }) => void,
 *   finishDirect: (text: string, meta?: Record<string, any>) => void,
 *   failDirect: (text: string, meta?: Record<string, any>) => void,
 *   t: (key: string, vars?: Record<string, any>) => string,
 * }} opts
 */
export async function reconcileCloudSwitch(opts) {
  const {
    operationId,
    spaceId,
    direction,
    sessionId,
    resourceKind = 'session',
    resourceId = sessionId,
    cloudStore,
    sessionsSvc,
    uiWorkspaceSvc,
    workspacesSvc,
    markConfirming,
    finishDirect,
    failDirect,
    t,
  } = opts;
  const getFn = resolveSwitchBridgeFn(cloudStore, 'getCloudSwitch');
  if (!getFn || !operationId) {
    return { ok: false, pendingConfirmation: true, state: UNKNOWN_PENDING_STATE, operationId };
  }
  const startCtx = authContextOf(cloudStore.getSnapshot());
  let rawRes;
  try {
    rawRes = await getFn({ operationId, ...(spaceId ? { spaceId } : {}) });
  } catch {
    rawRes = { ok: false, state: UNKNOWN_PENDING_STATE, confirmationPending: true, operationId, spaceId };
  }
  const outcome = unwrapSwitchOutcome(rawRes);
  return settleSwitchOutcome({
    outcome,
    direction,
    spaceId,
    sessionId,
    resourceKind,
    resourceId,
    startCtx,
    cloudStore,
    sessionsSvc,
    uiWorkspaceSvc,
    workspacesSvc,
    markConfirming,
    finishDirect,
    failDirect,
    t,
  });
}

/**
 * Execute one-click local -> cloud-sandbox switch.
 * @param {Omit<Parameters<typeof performUnifiedSwitch>[0], 'direction'>} opts
 */
export async function performDirectSwitchToCloud(opts) {
  return performUnifiedSwitch({ ...opts, direction: 'toCloud' });
}

/**
 * Execute one-click cloud-sandbox -> local switch.
 * @param {Omit<Parameters<typeof performUnifiedSwitch>[0], 'direction'>} opts
 */
export async function performDirectSwitchToLocal(opts) {
  return performUnifiedSwitch({ ...opts, direction: 'toLocal' });
}
