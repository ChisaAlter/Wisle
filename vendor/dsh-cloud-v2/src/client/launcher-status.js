import { AUTH_STATES, LINK_STATES, isAuthRevocationErrorCode } from '../../../../src/shared/env-contract/target-state.js';
import { resolveTargetAxes } from './transfer-records.js';

export function launcherAccount(state) {
  const primary = state.connections.filter(c => c.kind === 'primary-cloud');
  // An expired or restoring account loses primaryConnectionId. Never silently
  // choose another account to repair when multiple identities are present.
  return primary.find(c => c.connectionId === state.primaryConnectionId)
    ?? (primary.length === 1 ? primary[0] : null);
}

export function connectionIssue(state, local) {
  if (local === 'disconnected') return { kind: 'local', action: 'local' };
  if (local === 'connecting') return { kind: 'connecting' };
  if (state.connectionError || state.available === false) return { kind: 'unavailable', action: 'refresh' };
  const connection = launcherAccount(state);
  if (!state.loaded || !connection) return null;
  const { connectionId, spaceId, targetKey } = connection;
  const target = state.targets.find(t => targetKey ? t.targetKey === targetKey
    : t.kind === connection.kind && t.connectionId === connectionId && (!spaceId || t.spaceId === spaceId));
  const { authState, linkState } = resolveTargetAxes({ target, connection, targetStates: state.targetStates, offlineTargets: state.offlineTargets });
  const reason = target?.disabledReason || connection.disabledReason;
  const issue = (kind, action, blocking = false) => ({
    kind, action, blocking, key: JSON.stringify([connectionId, spaceId, kind, reason]), connectionId,
  });
  if (authState === AUTH_STATES.AUTH_EXPIRED || isAuthRevocationErrorCode(reason)) {
    return issue(reason === 'DEVICE_REVOKED' ? 'revoked' : 'expired', state.pendingOAuth ? 'details' : 'login', true);
  }
  if (['ACCOUNT_MISMATCH', 'TENANT_MISMATCH', 'PRIMARY_ORIGIN_MISMATCH'].includes(reason)) {
    return issue('conflict', 'details', true);
  }
  if (['SPACE_ID_REQUIRED', 'SPACE_ACCESS_DENIED', 'SPACE_NOT_SELECTED'].includes(reason)) {
    return issue('space', 'details', true);
  }
  if (authState === AUTH_STATES.SIGNED_OUT) return null;
  if (authState === AUTH_STATES.RESTORING && !reason) return null;
  // Restore retries can run in the background. Offer a targeted retry in
  // the menu without interrupting the user while the link is recovering.
  if (authState === AUTH_STATES.RESTORING && linkState !== LINK_STATES.ONLINE
    && !['AUTH_REQUIRED', 'INVALID_CREDENTIALS'].includes(reason)) {
    return issue(linkState === LINK_STATES.OFFLINE ? 'offline' : 'reconnecting', 'repair');
  }
  if (connection.generationId === 0 && reason) return issue('broken', 'repair', true);
  // A sleeping runtime and a disconnected control link are independent.
  if (linkState === LINK_STATES.OFFLINE) return issue('offline', 'reconnect');
  if (linkState === LINK_STATES.RECONNECTING) return issue('reconnecting', 'reconnect');
  return null;
}

export async function recoverConnection(store, connection, issue, openSettings) {
  const state = store.getState();
  const current = connectionIssue(state, connection.state.getSnapshot());
  if (!issue?.action || !current || current.key !== issue.key || current.action !== issue.action || state.launcherBusy) return;
  if (issue.action === 'details') return openSettings('account');
  store.setState({ launcherBusy: true, launcherFailure: null });
  let ok = false;
  try {
    switch (issue.action) {
      case 'local':
        await connection.reconnect();
        ok = true;
        break;
      case 'refresh':
        ok = Boolean(await store.refresh()) && !store.getState().connectionError;
        break;
      case 'reconnect':
        ok = (await store.reconnectAll())?.ok === true;
        break;
      case 'repair':
        ok = (await store.authenticate({ action: 'reconnect', connectionId: issue.connectionId }))?.ok === true;
        break;
      case 'login':
        ok = (await store.startOAuth({ kind: 'primary-cloud' }))?.ok === true;
        if (ok) openSettings('account');
        break;
    }
  } catch {
    // Show a retry message without exposing raw transport errors.
  } finally {
    store.setState({ launcherBusy: false, launcherFailure: ok ? null : issue.key ?? issue.kind });
  }
}

export function deviceSummary(state) {
  if (!state.signedIn || state.deviceError) return null;
  const self = state.devices.find(d => d.current);
  const others = new Set(state.devices.filter(d => d.online && !d.current && d.deviceId
    && d.deviceId !== self?.deviceId && (!self?.machineId || d.machineId !== self.machineId))
    .map(d => d.machineId || d.deviceId));
  return { sharing: self?.sharingKnown ? self.cloudSharing || self.cloudShareEnabled : undefined, online: others.size };
}
