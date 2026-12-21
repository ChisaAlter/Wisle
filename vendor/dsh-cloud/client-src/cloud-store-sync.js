/**
 * Async detail synchronization, billing fetch, linked-server refresh, profile sync,
 * and stale-guarded bridge call orchestration for `createCloudStore`.
 */

import {
  authContextOf,
  extractAuthProviders,
  formatCloudErrorMessage,
  mergeCloudState,
  mergeDevicesResponse,
  normalizeBillingSummary,
  normalizeLinkedServerEntry,
  normalizeLinkedServersPayload,
  resolveVerifiedAccountHubSpaceId,
  sameAuthContext,
} from './cloud-store-normalize.js';
import {
  extractResultErrorMessage,
  isFailedBridgeResult,
} from './cloud-store-oauth.js';
import { getActiveCloudLocale, translateCloud } from './locales.js';

const AUTH_OVERRIDE_METHODS = new Set(['setServer', 'signInPassword', 'signOut']);

function applySignedInResponses(base, devRes, credRes, billRes, linkedRes) {
  let updated = base;
  if (devRes) {
    const { localDevices, serverDevices, merged } = mergeDevicesResponse(devRes);
    updated = { ...updated, localDevices, serverDevices, devices: merged };
  }
  if (credRes) {
    const items = credRes.items || credRes.credentials || (Array.isArray(credRes) ? credRes : null);
    if (Array.isArray(items)) updated = { ...updated, syncedCredentials: items };
    if (credRes.routingPolicy) updated = { ...updated, routingPolicy: credRes.routingPolicy };
  }
  const normalizedLinked = normalizeLinkedServersPayload(linkedRes);
  if (normalizedLinked) {
    updated = {
      ...updated,
      linkedServers: normalizedLinked.servers,
      linkedServersEnabled: normalizedLinked.enabled,
      linkedServersCached: normalizedLinked.cached,
      linkedServersIssuer: normalizedLinked.oidcIssuer,
    };
  }
  return billRes === undefined ? updated : { ...updated, ...billingState(billRes) };
}

/** @param {any} result */
function billingState(result) {
  const billingSummary = normalizeBillingSummary(result);
  if (billingSummary) return { billingSummary, billingStatus: 'ready' };
  const disabled = result?.enabled === false || result?.code === 'BILLING_DISABLED' || result?.error?.code === 'BILLING_DISABLED';
  return { billingSummary: null, billingStatus: disabled ? 'disabled' : 'unknown' };
}

function resolveBillingOpts(opts, activeSpaceId) {
  if (opts?.spaceId) return opts;
  return activeSpaceId ? { ...(opts || {}), spaceId: activeSpaceId } : opts;
}

function extractProfileSnapshot(res) {
  if (!res || typeof res !== 'object') return null;
  if (res.state && typeof res.state === 'object') return res.state;
  return 'signedIn' in res ? res : null;
}

/**
 * Create async sync and bridge-call helpers bound to shared cloud-store state.
 * @param {{
 *   bridge: any,
 *   now: () => number,
 *   profileSyncCooldownMs: number,
 *   isDisposed: () => boolean,
 *   getState: () => Record<string, any>,
 *   setState: (updater: (prev: Record<string, any>) => Record<string, any>) => void,
 *   epochs: Record<string, number>,
 *   getOAuthPhase: () => 'idle' | 'starting' | 'waiting' | 'cancelling',
 *   setOAuthPhase: (phase: 'idle' | 'starting' | 'waiting' | 'cancelling') => void,
 *   computeBusy: () => boolean,
 *   bumpScopedEpochs: () => void,
 * }} ctx
 */
export function createCloudSyncController(ctx) {
  const {
    bridge,
    now,
    profileSyncCooldownMs,
    isDisposed,
    getState,
    setState,
    epochs,
    getOAuthPhase,
    setOAuthPhase,
    computeBusy,
    bumpScopedEpochs,
  } = ctx;

  let lastProfileSyncAtMs = 0;
  /** @type {Promise<Record<string, any>> | null} */
  let inFlightProfileSync = null;

  const syncExternalSnapshot = (raw) => {
    if (isDisposed()) return getState();
    const current = getState();
    const prevCtx = authContextOf(current);
    const merged = mergeCloudState(current, raw);
    if (merged === current) return current;
    if (!sameAuthContext(prevCtx, authContextOf(merged))) {
      bumpScopedEpochs();
    }
    const phase = getOAuthPhase();
    if (phase === 'cancelling') {
      const held = {
        ...merged,
        signInPending: current.signInPending,
        authorizeUrl: current.authorizeUrl,
        busy: computeBusy(),
      };
      setState(() => held);
      return held;
    }
    if (merged.signInPending && (phase === 'starting' || phase === 'idle')) {
      setOAuthPhase('waiting');
    } else if (!merged.signInPending && phase === 'waiting') {
      setOAuthPhase('idle');
    }
    const synced = { ...merged, busy: computeBusy() };
    setState(() => synced);
    return synced;
  };

  const commitLinkedServersAsync = (linkedPromise, detailCtx, lGen) => {
    if (!linkedPromise || typeof linkedPromise.then !== 'function') return;
    void linkedPromise.then((linkedRes) => {
      if (isDisposed() || lGen !== epochs.linkedServersGen || !sameAuthContext(detailCtx, authContextOf(getState()), { checkSpace: false })) {
        return;
      }
      setState((prev) => applySignedInResponses(prev, null, null, undefined, linkedRes));
    });
  };

  const refreshSignedInDetails = async (immediateState, detailCtx, gen) => {
    const arg = immediateState.activeSpaceId ? { spaceId: immediateState.activeSpaceId } : undefined;
    const devicesSpaceId = resolveVerifiedAccountHubSpaceId(immediateState) || immediateState.activeSpaceId;
    const devicesArg = devicesSpaceId ? { spaceId: devicesSpaceId } : undefined;
    const call = (fn) => (typeof fn === 'function' ? fn(arg).catch(() => null) : null);
    const callNoArg = (fn) => (typeof fn === 'function' ? fn().catch(() => null) : null);
    const bGen = ++epochs.billingGen;
    const lGen = ++epochs.linkedServersGen;
    const linkedPromise = callNoArg(bridge.listLinkedServers);
    const billingCapabilityDisabled = immediateState.serverInfo?.capabilities?.billing === false;
    const [devRes, credRes, billRes] = await Promise.all([
      typeof bridge.listDevices === 'function' ? bridge.listDevices(devicesArg).catch(() => null) : null,
      call(bridge.listSyncedCredentials),
      billingCapabilityDisabled
        ? Promise.resolve({ ok: false, enabled: false, code: 'BILLING_DISABLED' })
        : (typeof bridge.getBillingSummary === 'function' ? bridge.getBillingSummary(arg).catch((/** @type {any} */ err) => ({ ok: false, code: err?.code })) : null),
    ]);
    if (isDisposed() || gen !== epochs.refreshGen || !sameAuthContext(detailCtx, authContextOf(getState()))) return;
    const linkedPending = Symbol('linked-pending');
    const settledLinked = await Promise.race([linkedPromise, Promise.resolve(linkedPending)]);
    if (isDisposed() || gen !== epochs.refreshGen || !sameAuthContext(detailCtx, authContextOf(getState()))) return;
    const effectiveBillRes = bGen === epochs.billingGen ? billRes : undefined;
    if (settledLinked !== linkedPending) {
      const effectiveLinkedRes = lGen === epochs.linkedServersGen ? settledLinked : null;
      setState((prev) => applySignedInResponses(prev, devRes, credRes, effectiveBillRes, effectiveLinkedRes));
      return;
    }
    setState((prev) => applySignedInResponses(prev, devRes, credRes, effectiveBillRes, null));
    commitLinkedServersAsync(linkedPromise, detailCtx, lGen);
  };

  const refreshSignedOutProviders = async (immediateState, detailCtx, gen) => {
    if (typeof bridge.listAuthProviders !== 'function') return;
    const opts = immediateState.serverOrigin ? { serverOrigin: immediateState.serverOrigin } : undefined;
    const provRes = await bridge.listAuthProviders(opts).catch(() => null);
    if (isDisposed() || gen !== epochs.refreshGen || !sameAuthContext(detailCtx, authContextOf(getState()), { checkSpace: false })) {
      return;
    }
    if (provRes) {
      setState((prev) => ({ ...prev, authProviders: extractAuthProviders(provRes) }));
    }
  };

  const refreshDetails = async () => {
    if (!bridge || isDisposed()) return getState();
    const gen = ++epochs.refreshGen;
    try {
      const nextRaw = await bridge.getState();
      if (isDisposed() || gen !== epochs.refreshGen) return getState();
      const immediateState = syncExternalSnapshot(nextRaw);
      const detailCtx = authContextOf(immediateState);
      if (immediateState.signedIn) {
        await refreshSignedInDetails(immediateState, detailCtx, gen);
      } else {
        await refreshSignedOutProviders(immediateState, detailCtx, gen);
      }
      return getState();
    } catch (err) {
      if (isDisposed() || gen !== epochs.refreshGen) return getState();
      const message = formatCloudErrorMessage(err);
      setState((prev) => ({ ...prev, error: message }));
      return getState();
    }
  };

  const makeStaleChecker = (startCtx, callOpts) => {
    const requireSameSession = Boolean(callOpts.requireSameSession);
    const requireSameSpace = Boolean(callOpts.requireSameSpace);
    return () => {
      if (typeof callOpts.isCurrentEpoch === 'function' && !callOpts.isCurrentEpoch()) return true;
      return requireSameSession && !sameAuthContext(startCtx, authContextOf(getState()), { checkSpace: requireSameSpace });
    };
  };

  const executeBridgeInvocation = async (method, args, onSuccess, isStaleCall) => {
    try {
      const result = await bridge[method](...args);
      if (isDisposed()) return { disposed: true, stale: false, nextError: null, outcome: { ok: false, error: 'store disposed' } };
      if (isStaleCall()) return { disposed: false, stale: true, nextError: null, outcome: { ok: false, stale: true, error: '' } };
      if (isFailedBridgeResult(result)) {
        const nextError = extractResultErrorMessage(method, result);
        return { disposed: false, stale: false, nextError, outcome: { ok: false, error: nextError, raw: result } };
      }
      if (onSuccess) onSuccess(result);
      await refreshDetails();
      if (isDisposed()) return { disposed: true, stale: false, nextError: null, outcome: { ok: false, error: 'store disposed' } };
      if (isStaleCall()) return { disposed: false, stale: true, nextError: null, outcome: { ok: false, stale: true, error: '' } };
      return { disposed: false, stale: false, nextError: null, outcome: result == null ? { ok: true } : { ok: true, result } };
    } catch (err) {
      if (isDisposed()) return { disposed: true, stale: false, nextError: null, outcome: { ok: false, error: 'store disposed' } };
      if (isStaleCall()) return { disposed: false, stale: true, nextError: null, outcome: { ok: false, stale: true, error: '' } };
      const nextError = formatCloudErrorMessage(err);
      return { disposed: false, stale: false, nextError, outcome: { ok: false, error: nextError } };
    }
  };

  /**
   * Invoke a bridge method safely, always returning structured `{ ok, ... }` on failure.
   * Guards against stale async completions across session/space switches and overlapping calls.
   * @param {string} method
   * @param {any[]} args
   * @param {(res: any) => void} [onSuccess]
   * @param {(message: string) => void} [onFailure]
   * @param {{ requireSameSession?: boolean, requireSameSpace?: boolean, isCurrentEpoch?: () => boolean }} [callOpts]
   */
  const runBridgeCall = async (method, args = [], onSuccess, onFailure, callOpts = {}) => {
    if (isDisposed() || !bridge || typeof bridge[method] !== 'function') {
      return { ok: false, error: translateCloud(getActiveCloudLocale(), 'error.operationUnavailable') };
    }
    const isStaleCall = makeStaleChecker(authContextOf(getState()), callOpts);
    if (AUTH_OVERRIDE_METHODS.has(method)) {
      epochs.authOpGen += 1;
      if (getOAuthPhase() !== 'cancelling') setOAuthPhase('idle');
    }
    epochs.pendingBridgeCalls += 1;
    setState((prev) => ({ ...prev, busy: computeBusy(), error: '', notice: '' }));
    let result;
    try {
      result = await executeBridgeInvocation(method, args, onSuccess, isStaleCall);
    } finally {
      epochs.pendingBridgeCalls = Math.max(0, epochs.pendingBridgeCalls - 1);
    }
    if (result.disposed) return result.outcome;
    if (result.stale) {
      setState((prev) => ({ ...prev, busy: computeBusy() }));
      return result.outcome;
    }
    if (result.nextError && onFailure) onFailure(result.nextError);
    setState((prev) => ({
      ...prev,
      busy: computeBusy(),
      ...(result.nextError !== null ? { error: result.nextError } : {}),
    }));
    return result.outcome;
  };

  const listLinkedServers = async () => {
    if (isDisposed() || !bridge || typeof bridge.listLinkedServers !== 'function') {
      return { ok: false, error: translateCloud(getActiveCloudLocale(), 'error.operationUnavailable') };
    }
    const reqId = ++epochs.linkedServersGen;
    const startCtx = authContextOf(getState());
    try {
      const res = await bridge.listLinkedServers();
      if (isDisposed()) return { ok: false, error: 'store disposed' };
      if (reqId !== epochs.linkedServersGen || !sameAuthContext(startCtx, authContextOf(getState()), { checkSpace: false })) {
        return { ok: false, stale: true, error: '' };
      }
      const parsed = normalizeLinkedServersPayload(res);
      if (!parsed) {
        return { ok: false, error: extractResultErrorMessage('listLinkedServers', res) };
      }
      setState((prev) => ({
        ...prev,
        linkedServers: parsed.servers,
        linkedServersEnabled: parsed.enabled,
        linkedServersCached: parsed.cached,
        linkedServersIssuer: parsed.oidcIssuer,
      }));
      return { ok: true, ...parsed };
    } catch (err) {
      return { ok: false, error: formatCloudErrorMessage(err) };
    }
  };

  const applyLinkedSecretReceipt = (res) => {
    const server = normalizeLinkedServerEntry(res?.server);
    if (!server) return;
    epochs.linkedServersGen += 1;
    const snippet = typeof res?.oidcEnvSnippet === 'string' ? res.oidcEnvSnippet : '';
    const secret = typeof res?.oidcClientSecret === 'string' ? res.oidcClientSecret : '';
    const issuer = typeof res?.oidcIssuer === 'string' ? res.oidcIssuer : '';
    setState((prev) => ({
      ...prev,
      linkedServers: [...(prev.linkedServers || []).filter((s) => s.id !== server.id), server],
      ...(issuer ? { linkedServersIssuer: issuer } : {}),
      lastLinkedServerSecret: secret || snippet
        ? { server, oidcClientSecret: secret, oidcIssuer: issuer, oidcEnvSnippet: snippet }
        : prev.lastLinkedServerSecret,
    }));
  };

  const getBillingSummary = async (opts) => {
    if (isDisposed() || !bridge || typeof bridge.getBillingSummary !== 'function') {
      return { ok: false, error: translateCloud(getActiveCloudLocale(), 'error.operationUnavailable') };
    }
    if (getState().serverInfo?.capabilities?.billing === false) {
      setState((prev) => ({ ...prev, billingSummary: null, billingStatus: 'disabled' }));
      return { ok: false, enabled: false, code: 'BILLING_DISABLED' };
    }
    const reqId = ++epochs.billingGen;
    const startCtx = authContextOf(getState());
    const effectiveOpts = resolveBillingOpts(opts, startCtx.activeSpaceId);
    const requestedSpaceId = typeof effectiveOpts?.spaceId === 'string' ? effectiveOpts.spaceId.trim() : '';
    const isStaleBilling = () => {
      if (reqId !== epochs.billingGen) return true;
      const curCtx = authContextOf(getState());
      if (!sameAuthContext(startCtx, curCtx, { checkSpace: false })) return true;
      return Boolean(requestedSpaceId && curCtx.activeSpaceId && requestedSpaceId !== curCtx.activeSpaceId);
    };
    try {
      const res = await bridge.getBillingSummary(effectiveOpts);
      if (isDisposed()) return { ok: false, error: 'store disposed' };
      if (isStaleBilling()) return { ok: false, stale: true, error: '' };
      const nextBilling = billingState(res);
      const summary = nextBilling.billingSummary;
      setState((prev) => ({ ...prev, ...nextBilling }));
      if (!summary) {
        return { ok: false, error: extractResultErrorMessage('getBillingSummary', res) };
      }
      return { ok: true, summary };
    } catch (err) {
      if (isStaleBilling()) return { ok: false, stale: true, error: '' };
      setState((prev) => ({ ...prev, ...billingState({ ok: false, code: /** @type {any} */ (err)?.code }) }));
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  /**
   * Lightweight profile & subscription sync used on window focus / visibility regain.
   * Never triggers a heavy full `refreshDetails()` storm.
   * @param {{ force?: boolean, includeBilling?: boolean }} [opts]
   */
  const syncProfile = async (opts = {}) => {
    if (isDisposed() || !bridge || !getState().signedIn) {
      return { ok: false, skipped: true };
    }
    const force = Boolean(opts?.force);
    const includeBilling = opts?.includeBilling !== false;
    const currentMs = now();
    if (!force && lastProfileSyncAtMs > 0 && (currentMs - lastProfileSyncAtMs) < profileSyncCooldownMs) {
      return { ok: true, throttled: true };
    }
    if (inFlightProfileSync) {
      return inFlightProfileSync;
    }
    lastProfileSyncAtMs = currentMs;
    const startCtx = authContextOf(getState());
    /** @type {Promise<Record<string, any>> | null} */
    let run = null;
    run = (async () => {
      try {
        const res = typeof bridge.syncProfile === 'function'
          ? await bridge.syncProfile()
          : await bridge.getState();
        if (isDisposed()) return { ok: false, error: 'store disposed' };
        if (!sameAuthContext(startCtx, authContextOf(getState()))) {
          return { ok: false, stale: true };
        }
        const nextSnapshot = extractProfileSnapshot(res);
        if (nextSnapshot) syncExternalSnapshot(nextSnapshot);
        if (
          includeBilling
          && getState().signedIn
          && getState().serverInfo?.capabilities?.billing !== false
          && typeof bridge.getBillingSummary === 'function'
        ) {
          await getBillingSummary().catch(() => null);
        }
        return { ok: true, changed: Boolean(res?.changed) };
      } catch (err) {
        if (isDisposed()) return { ok: false, error: 'store disposed' };
        return { ok: false, error: formatCloudErrorMessage(err) };
      } finally {
        if (inFlightProfileSync === run) inFlightProfileSync = null;
      }
    })();
    inFlightProfileSync = run;
    return run;
  };

  const resetSyncState = () => {
    lastProfileSyncAtMs = 0;
    inFlightProfileSync = null;
  };

  return {
    syncExternalSnapshot,
    refreshDetails,
    runBridgeCall,
    listLinkedServers,
    applyLinkedSecretReceipt,
    getBillingSummary,
    syncProfile,
    resetSyncState,
  };
}
