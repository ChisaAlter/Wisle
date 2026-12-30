import {
  AUTH_STATES,
  LINK_STATES,
  RUNTIME_STATES,
  deriveTargetAccessGates,
  isAuthRevocationErrorCode,
  normalizeAuthState,
  normalizeLinkState,
  normalizeRuntimeState,
} from '../../../../src/shared/env-contract/target-state.js';

const RESTORED = new Set(['ROLLED_BACK', 'ABORTED', 'CANCELLED']);
const FINISHED = new Set(['COMPLETED', 'RETURNED', 'FORKED', ...RESTORED]);

function resolveProjectedDst(record, previous) {
  const dstKind = previous?.dstKind
    ?? record.dstKind
    ?? (record.direction === 'cloud-to-local' || record.direction === 'peer-to-local'
      ? 'local'
      : (record.direction === 'local-to-peer' ? 'peer-device' : undefined));
  const dstDisplayName = previous?.dstDisplayName
    ?? (dstKind === 'local'
      ? '本机'
      : (dstKind === 'primary-cloud' ? 'Wisle 云端' : record.dstDisplayName));
  return {
    ...(dstKind ? { dstKind } : {}),
    ...(dstDisplayName ? { dstDisplayName } : {}),
  };
}

// One projection is used for boot, live WAL updates and the response to
// a command. The absence of an operation from a snapshot is not a rollback.
export function projectTransfer(record, previous) {
  const { state, opId } = record;
  if (!opId || !state) return previous;
  const same = previous?.opId === opId;
  if (same && (previous.transfer?.updatedAtMs > record.updatedAtMs ||
    (FINISHED.has(previous.transfer?.state) && !FINISHED.has(state)))) return previous;
  const returned = state === 'COMPLETED' && record.reverseOf && record.reverseOf === previous?.opId;
  if (!same && previous && FINISHED.has(state) && !returned) return previous;
  const readinessReasonCode = state === 'PREFLIGHT'
    ? (record.readinessReasonCode ?? (same ? previous.transfer?.readinessReasonCode : undefined))
    : undefined;
  const cancelling = same && previous.transfer?.cancelling === true && !FINISHED.has(state);
  const transfer = {
    ...record,
    ...(readinessReasonCode ? { readinessReasonCode } : {}),
    ...(cancelling ? { cancelling: true, canCancel: false } : {}),
  };
  const info = { ...(same ? previous : {}), ...resolveProjectedDst(record, same ? previous : null), opId, transfer };
  if (RESTORED.has(state) || state === 'RETURNED') return { lifecycle: 'ACTIVE', opId, transfer };
  if (state === 'REMOTE_OWNED' || state === 'FORKED') return { ...info, lifecycle: 'REMOTE_OWNED' };
  if (state === 'COMPLETED') {
    return { ...info, lifecycle: record.destinationVerified === true ? 'ACTIVE' : 'CONFIRMING' };
  }
  if (state === 'CONFIRMING' || state === 'ROLLING_BACK' || state === 'FAILED' ||
      (state === 'ACTIVATING' && record.lastErrorCode === 'ACTIVATION_DEFERRED_ON_BOOT')) {
    return { ...info, lifecycle: 'CONFIRMING' };
  }
  if (state === 'COMMITTED_UNHEALTHY' || (state === 'COMMITTED_PENDING_HYDRATION' && !record.pendingPrompt)) {
    return { ...info, lifecycle: 'COMMITTED_UNHEALTHY' };
  }
  return { ...info, lifecycle: 'SWITCHING' };
}

// undefined means the answer is unknown. Only a successful, correlated
// lookup can establish that this id has no journal entry or preparation.
export async function readTransferStatus(bridge, { opId, entityId }) {
  try {
    const lookup = await bridge?.transferStatus?.({ opId });
    if (lookup?.ok !== true || lookup.opId !== opId) return;
    const row = lookup.transfer;
    if (row === null) return null;
    if (row?.opId === opId && row.entityId === entityId && row.state) return lookup;
  } catch {
    // A lost lookup leaves ownership unchanged.
  }
}

// Acknowledging a prompt and observing its reply are separate operations.
// Replay only the identical answer, only while the *same* waiter is live.
// A rejected proof is the only reason to replace a positive answer.
export async function answerTransferPrompt(bridge, op, answer, isCurrent) {
  for (let attempt = 0; attempt < 2 && isCurrent(); attempt++) {
    let response;
    try {
      response = await bridge.transferRespond(answer);
    } catch { /* read back the waiter before trying again */ }
    if (response?.ok || !isCurrent()) return { response };
    if (response?.code === 'HYDRATION_MISMATCH' || response?.code === 'VALIDATION_ERROR') {
      return { response, rejected: true };
    }
    const lookup = await readTransferStatus(bridge, op);
    if (!isCurrent()) return { response };
    const prompt = lookup?.transfer.pendingPrompt;
    if (!prompt || (prompt.opId && prompt.opId !== answer.opId) ||
        prompt.nonce !== answer.nonce || prompt.stage !== answer.stage) {
      return { response, lookup };
    }
  }
  return {};
}

export function restored(state) {
  return RESTORED.has(state);
}

export function resolveTarget(state, selector, source = false) {
  const input = typeof selector === 'string' ? { kind: selector } : selector;
  const kind = input?.kind;
  const id = input?.connectionId || input?.otherCloudId;
  if (kind === 'local') {
    const local = state.targets.find((t) => t.kind === 'local');
    if ((id && id !== 'local') || (input.targetKey && input.targetKey !== local?.targetKey && input.targetKey !== 'local')) return null;
    return { ...local, kind, connectionId: 'local', displayName: '本机' };
  }
  if (kind === 'peer-device') {
    const candidates = state.targets || [];
    const matches = candidates.filter((t) => t.kind === 'peer-device'
      && (!id || t.connectionId === id)
      && (!input.targetKey || t.targetKey === input.targetKey)
      && (!input.spaceId || t.spaceId === input.spaceId));
    if (matches.length === 1 && matches[0].available !== false && matches[0].authenticated !== false && matches[0].online !== false) {
      return matches[0];
    }
    return null;
  }
  if (kind !== 'primary-cloud' && kind !== 'other-cloud') return null;
  const candidates = state.targets.length ? state.targets : state.connections;
  const expectedId = id || (!source && !input.targetKey && (kind === 'other-cloud' ? state.selectedOtherCloudId : state.primaryConnectionId));
  const matches = candidates.filter((t) => t.kind === kind && (!expectedId || t.connectionId === expectedId)
    && (!input.targetKey || t.targetKey === input.targetKey) && (!input.spaceId || t.spaceId === input.spaceId)
    && (!input.generationId || t.generationId === input.generationId));
  if (matches.length === 1 && matches[0].available !== false && matches[0].authenticated !== false) return matches[0];
  // During initial discovery an explicit address can be validated by the
  // privileged process. Never guess an id or silently pick a different Host.
  if (!state.loaded && !candidates.length && id && !input.targetKey) return { ...input, connectionId: id };
  return null;
}

export function endpoint(target) {
  return {
    connectionId: target.connectionId,
    ...(target.generationId ? { generationId: target.generationId } : {}),
    ...(target.spaceId ? { spaceId: target.spaceId } : {}),
    ...(target.displayName ? { displayName: target.displayName } : {}),
  };
}

/**
 * Project a target/connection pair plus renderer live observation into canonical 3-axis state.
 */
export function resolveTargetAxes({ target, connection, targetStates, offlineTargets } = {}) {
  const key = target?.targetKey || connection?.targetKey || null;
  const rendererState = key ? targetStates?.[key] : null;
  const isOfflinePaused = Boolean(
    key && target?.generationId != null && offlineTargets?.[key] === target.generationId,
  );

  const explicitAuth = target?.authState ?? connection?.authState;
  const reason = target?.disabledReason ?? connection?.disabledReason;
  let authState;
  if (typeof explicitAuth === 'string' && explicitAuth.trim()) {
    authState = normalizeAuthState(explicitAuth, AUTH_STATES.SIGNED_OUT);
  } else if (target?.authenticated === false || connection?.authenticated === false) {
    authState = isAuthRevocationErrorCode(reason) || normalizeAuthState(reason, null) === AUTH_STATES.AUTH_EXPIRED
      ? AUTH_STATES.AUTH_EXPIRED
      : AUTH_STATES.SIGNED_OUT;
  } else if (target || connection) {
    authState = AUTH_STATES.AUTHENTICATED;
  } else {
    authState = AUTH_STATES.SIGNED_OUT;
  }

  const explicitRuntime = target?.runtimeState ?? connection?.runtimeState;
  const rawLegacyState = rendererState || target?.connectionState || target?.state || connection?.connectionState || connection?.state;
  let runtimeState;
  if (isOfflinePaused) {
    runtimeState = RUNTIME_STATES.SLEEPING;
  } else if (typeof explicitRuntime === 'string' && explicitRuntime.trim()) {
    runtimeState = normalizeRuntimeState(explicitRuntime, RUNTIME_STATES.UNKNOWN);
  } else {
    runtimeState = normalizeRuntimeState(rawLegacyState, RUNTIME_STATES.UNKNOWN);
  }

  const explicitLink = target?.linkState ?? connection?.linkState;
  let linkState;
  let linkOverridden = false;
  if (typeof explicitLink === 'string' && explicitLink.trim()) {
    linkState = normalizeLinkState(explicitLink, LINK_STATES.ONLINE);
    if (linkState === LINK_STATES.ONLINE && rendererState && ['Reconnecting', 'Degraded', 'Disconnected'].includes(rendererState)) {
      linkState = normalizeLinkState(rendererState, LINK_STATES.RECONNECTING);
      linkOverridden = true;
    }
  } else if (rendererState && ['Reconnecting', 'Degraded', 'Disconnected'].includes(rendererState)) {
    linkState = normalizeLinkState(rendererState, LINK_STATES.RECONNECTING);
    linkOverridden = true;
  } else {
    linkState = normalizeLinkState(
      target?.connectionState || target?.state || connection?.connectionState || connection?.state,
      LINK_STATES.ONLINE,
    );
  }

  const accessGates = !linkOverridden && !isOfflinePaused && target?.accessGates && typeof target.accessGates === 'object'
    ? target.accessGates
    : deriveTargetAccessGates({
        authState,
        runtimeState,
        linkState,
        liveGenerationValid: target?.available !== false,
      });

  return { authState, runtimeState, linkState, accessGates };
}

/**
 * Determine whether a remote target's logical identity and bindings must be retained.
 * Transient unavailability (`reconnecting`, `sleeping`, `warming`, `restoring`) keeps
 * the target known; only explicit sign-out, removal, or confirmed `auth_expired` clears it.
 */
export function isTargetRetained(target, connection = null) {
  if (!target?.targetKey) return false;
  if (target.kind === 'local') return true;
  const explicitAuth = target.authState ?? connection?.authState;
  if (typeof explicitAuth === 'string' && explicitAuth.trim()) {
    const authState = normalizeAuthState(explicitAuth, AUTH_STATES.SIGNED_OUT);
    return authState === AUTH_STATES.AUTHENTICATED || authState === AUTH_STATES.RESTORING;
  }
  if (target.authenticated === false || connection?.authenticated === false) {
    const reason = target.disabledReason ?? connection?.disabledReason;
    if (isAuthRevocationErrorCode(reason) || normalizeAuthState(reason, null) === AUTH_STATES.AUTH_EXPIRED) {
      return false;
    }
    const { linkState } = resolveTargetAxes({ target, connection });
    return linkState === LINK_STATES.RECONNECTING;
  }
  return true;
}

// These are short-lived bindings installed before the new session list
// arrives. Only explicit logout, target removal, confirmed auth revocation,
// a new generation, or a retired session may clear that binding; transient
// reconnect/sleep/warming/restoring must preserve `entityTargets`.
export function reconcileBindings(state, snapshot) {
  const targets = snapshot.targets;
  if (!Array.isArray(targets)) return {};
  const connections = Array.isArray(snapshot.connections) ? snapshot.connections : (state.connections || []);
  const connById = new Map(connections.filter((c) => c?.connectionId).map((c) => [c.connectionId, c]));
  const live = new Map(
    targets
      .filter((t) => isTargetRetained(t, t?.connectionId ? connById.get(t.connectionId) : null))
      .map((t) => [t.targetKey, t]),
  );
  const moved = new Set([...(snapshot.movedCloudIds ?? []), ...(snapshot.movedLocalIds ?? [])]);
  const expired = target => {
    if (!target?.targetKey || target.kind === 'local') return false;
    const current = live.get(target.targetKey);
    return !current || (target.generationId != null && current.generationId !== target.generationId);
  };
  const entityTargets = { ...state.entityTargets };
  const issues = { ...state.issues };
  for (const [id, target] of Object.entries(entityTargets)) {
    if (!moved.has(id) && !expired(target)) continue;
    delete entityTargets[id];
    delete issues[id];
  }
  const closeMenu = state.targetMenuOpen &&
    (moved.has(state.targetMenuEntityId) || expired(state.targetMenuCurrentTarget));
  return {
    entityTargets, issues,
    ...(closeMenu ? closedTargetMenu() : {}),
  };
}

export function closedTargetMenu() {
  return {
    targetMenuOpen: false, targetMenuTriggerId: null, targetMenuEntityId: null,
    targetMenuEntityKind: 'session', targetMenuBotAutomation: null, targetMenuMode: 'active',
    targetMenuDisplayName: '', targetMenuCurrentTarget: null, targetMenuAnchorRect: null, activeSubmenu: null,
  };
}
