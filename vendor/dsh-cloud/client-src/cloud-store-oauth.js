/**
 * OAuth sign-in lifecycle, cancellation, and auth-provider discovery helpers
 * for `createCloudStore`.
 */

import { getActiveCloudLocale, translateCloud } from './locales.js';
import {
  extractAuthProviders,
  formatCloudErrorMessage,
} from './cloud-store-normalize.js';

export function extractResultErrorMessage(method, result) {
  const rawMsg = typeof result?.error === 'string'
    ? result.error
    : (result?.error?.message || translateCloud(getActiveCloudLocale(), 'error.operationFailed'));
  return formatCloudErrorMessage(rawMsg);
}

function formatFailureText(method, res, err) {
  const fallback = translateCloud(getActiveCloudLocale(), 'error.operationFailed');
  if (err !== undefined) {
    return formatCloudErrorMessage(err) || fallback;
  }
  return extractResultErrorMessage(method, res) || fallback;
}

export function isFailedBridgeResult(result) {
  return Boolean(result && typeof result === 'object' && result.ok === false);
}

/**
 * Create OAuth lifecycle handlers bound to shared cloud-store state.
 * @param {{
 *   bridge: any,
 *   isDisposed: () => boolean,
 *   getState: () => Record<string, any>,
 *   setState: (updater: (prev: Record<string, any>) => Record<string, any>) => void,
 *   epochs: Record<string, number>,
 *   getOAuthPhase: () => 'idle' | 'starting' | 'waiting' | 'cancelling',
 *   setOAuthPhase: (phase: 'idle' | 'starting' | 'waiting' | 'cancelling') => void,
 *   computeBusy: () => boolean,
 *   refreshDetails: () => Promise<Record<string, any>>,
 * }} ctx
 */
export function createCloudOAuthController(ctx) {
  const {
    bridge,
    isDisposed,
    getState,
    setState,
    epochs,
    getOAuthPhase,
    setOAuthPhase,
    computeBusy,
    refreshDetails,
  } = ctx;

  const applyOAuthFailure = (message, rawResult) => {
    if (getOAuthPhase() === 'cancelling' && !message) {
      return { ok: false, cancelled: true };
    }
    setOAuthPhase('idle');
    setState((prev) => ({
      ...prev,
      busy: computeBusy(),
      signInPending: false,
      authorizeUrl: null,
      ...(message ? { error: message } : {}),
    }));
    if (rawResult !== undefined) {
      return { ok: false, error: message, raw: rawResult };
    }
    return message ? { ok: false, error: message } : { ok: false, cancelled: true };
  };

  /**
   * @param {'signInOAuth' | 'signInExternalOAuth' | 'switchLinkedServer'} method
   * @param {any[]} args
   */
  const runOAuthSignIn = async (method, args = []) => {
    if (isDisposed() || !bridge || typeof bridge[method] !== 'function') {
      return { ok: false, error: translateCloud(getActiveCloudLocale(), 'error.operationUnavailable') };
    }
    const opGen = ++epochs.authOpGen;
    setOAuthPhase('starting');
    setState((prev) => ({ ...prev, busy: computeBusy(), error: '', notice: '' }));
    try {
      const result = await bridge[method](...args);
      if (isDisposed() || opGen !== epochs.authOpGen) return { ok: false, cancelled: true };
      if (isFailedBridgeResult(result)) {
        return applyOAuthFailure(extractResultErrorMessage(method, result), result);
      }
      setOAuthPhase('idle');
      await refreshDetails();
      if (opGen === epochs.authOpGen) {
        setState((prev) => ({ ...prev, busy: computeBusy() }));
      }
      return result == null ? { ok: true } : { ok: true, result };
    } catch (err) {
      if (isDisposed() || opGen !== epochs.authOpGen) return { ok: false, cancelled: true };
      return applyOAuthFailure(formatCloudErrorMessage(err), undefined);
    }
  };

  const cancelSignIn = async () => {
    if (isDisposed()) return { ok: false, error: 'store disposed' };
    if (getOAuthPhase() === 'cancelling') return { ok: true };
    if (!bridge || typeof bridge.cancelSignIn !== 'function') {
      epochs.authOpGen += 1;
      setOAuthPhase('idle');
      setState((prev) => ({ ...prev, busy: computeBusy(), signInPending: false, authorizeUrl: null, error: '' }));
      await refreshDetails();
      return { ok: true };
    }
    const cancelGen = epochs.authOpGen;
    setOAuthPhase('cancelling');
    setState((prev) => ({ ...prev, busy: computeBusy(), error: '', notice: '' }));
    let cancelRes = null;
    let cancelErr = /** @type {unknown} */ (undefined);
    try {
      cancelRes = await bridge.cancelSignIn();
    } catch (err) {
      cancelErr = err;
    }
    if (isDisposed()) return { ok: false, error: 'store disposed' };
    if (epochs.authOpGen !== cancelGen) {
      if (getOAuthPhase() === 'cancelling') setOAuthPhase('idle');
      return cancelErr !== undefined || cancelRes?.ok === false
        ? { ok: false, error: formatFailureText('cancelSignIn', cancelRes, cancelErr) }
        : { ok: true };
    }
    if (cancelErr !== undefined || cancelRes?.ok === false) {
      const message = formatFailureText('cancelSignIn', cancelRes, cancelErr);
      setOAuthPhase(getState().signInPending ? 'waiting' : 'idle');
      setState((prev) => ({ ...prev, busy: computeBusy(), error: message }));
      await refreshDetails();
      return { ok: false, error: message };
    }
    epochs.authOpGen += 1;
    setOAuthPhase('idle');
    setState((prev) => ({ ...prev, busy: computeBusy(), signInPending: false, authorizeUrl: null, error: '' }));
    await refreshDetails();
    return { ok: true };
  };

  const listAuthProviders = async (opts) => {
    if (isDisposed() || !bridge || typeof bridge.listAuthProviders !== 'function') {
      return { ok: false, providers: [] };
    }
    try {
      const origin = opts?.serverOrigin || getState().serverOrigin;
      const res = await bridge.listAuthProviders(opts);
      if (isDisposed()) return { ok: false, providers: [] };
      const providers = extractAuthProviders(res);
      if (origin === getState().serverOrigin) {
        setState((prev) => ({ ...prev, authProviders: providers }));
      }
      return { ok: true, providers };
    } catch {
      return { ok: false, providers: [] };
    }
  };

  return {
    applyOAuthFailure,
    runOAuthSignIn,
    cancelSignIn,
    listAuthProviders,
  };
}
