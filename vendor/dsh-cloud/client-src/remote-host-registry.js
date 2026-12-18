/**
 * Global singleton registry for SSH / remote host discovery (`dsh-remote`).
 *
 * Replaces per-mount `useRemoteHostDiscovery` polling with:
 * - single-flight request deduplication,
 * - 30s TTL cache,
 * - single `/api/dsh-remote/status` endpoint (completely retiring dual `/machines` fetches),
 * - zero network traffic on mount, session switch, new conversation, or menu close.
 */

import { getWindowRef, readDesktopHostname } from './hybrid-environment.js';

const REMOTE_HOST_TTL_MS = 30_000;

const INITIAL_SNAPSHOT = Object.freeze({
  presentHostName: '',
  machines: Object.freeze([]),
  currentId: '',
  status: null,
  fetchedAt: 0,
});

/** @param {typeof fetch | undefined} fetchImpl */
function resolveFetch(fetchImpl) {
  if (typeof fetchImpl === 'function') return fetchImpl;
  return typeof fetch === 'function' ? fetch : null;
}

/**
 * Create an isolated remote-host registry store.
 * @param {{ ttlMs?: number, now?: () => number, fetchImpl?: typeof fetch }} [options]
 */
export function createRemoteHostRegistry(options = {}) {
  const ttlMs = Number.isFinite(options.ttlMs) && Number(options.ttlMs) >= 0
    ? Number(options.ttlMs)
    : REMOTE_HOST_TTL_MS;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();

  /** @type {{ presentHostName: string, machines: readonly Record<string, any>[], currentId: string, status: Record<string, any> | null, fetchedAt: number }} */
  let snapshot = INITIAL_SNAPSHOT;
  /** @type {Set<() => void>} */
  const listeners = new Set();
  /** @type {Promise<typeof snapshot> | null} */
  let inFlight = null;
  let hostProbeStarted = false;

  const emit = () => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        /* Listener isolation. */
      }
    }
  };

  /** @param {typeof snapshot} next */
  const commit = (next) => {
    snapshot = next;
    emit();
  };

  const getSnapshot = () => snapshot;

  /** @param {() => void} listener */
  const subscribe = (listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };

  /**
   * Probe `/api/present.host` at most once per page lifetime when desktop shell hostname is unavailable.
   * @param {{ fetchImpl?: typeof fetch }} [opts]
   */
  const ensurePresentHostName = (opts = {}) => {
    if (hostProbeStarted || readDesktopHostname() || !getWindowRef()) return;
    const fn = resolveFetch(opts.fetchImpl ?? options.fetchImpl);
    if (!fn) return;
    hostProbeStarted = true;
    void Promise.resolve(fn('/api/present.host'))
      .then((res) => (res && res.ok && typeof res.json === 'function' ? res.json() : null))
      .then((data) => {
        const name = typeof data?.name === 'string' ? data.name.trim() : '';
        if (name && name !== snapshot.presentHostName) {
          commit({ ...snapshot, presentHostName: name });
        }
      })
      .catch(() => { /* Ignore optional host name probe failures. */ });
  };

  /**
   * Refresh `/api/dsh-remote/status` if stale (or when `force` is true), with single-flight deduplication.
   * @param {{ force?: boolean, fetchImpl?: typeof fetch }} [opts]
   */
  const refreshIfStale = async (opts = {}) => {
    const force = opts.force === true;
    if (!getWindowRef()) return snapshot;
    const fn = resolveFetch(opts.fetchImpl ?? options.fetchImpl);
    if (!fn) return snapshot;

    const age = snapshot.fetchedAt > 0 ? now() - snapshot.fetchedAt : Infinity;
    if (!force && age >= 0 && age < ttlMs) {
      return snapshot;
    }
    if (inFlight) return inFlight;

    /** @type {Promise<typeof snapshot> | null} */
    let request = null;
    request = (async () => {
      try {
        const res = await fn('/api/dsh-remote/status');
        const data = res && res.ok && typeof res.json === 'function' ? await res.json() : null;
        if (data && typeof data === 'object') {
          const nextMachines = Array.isArray(data.machines) ? data.machines : snapshot.machines;
          const nextCurrentId = typeof data.currentId === 'string'
            ? data.currentId
            : (data.currentId === null
              ? ''
              : (typeof data.machineId === 'string' ? data.machineId : snapshot.currentId));
          commit({
            ...snapshot,
            machines: nextMachines,
            currentId: nextCurrentId,
            status: data,
            fetchedAt: now(),
          });
        }
      } catch {
        /* Keep previous snapshot on transient fetch failure. */
      } finally {
        if (inFlight === request) inFlight = null;
      }
      return snapshot;
    })();

    inFlight = request;
    return request;
  };

  /**
   * Optimistically update the selected SSH machine and mark cache stale for the next refresh.
   * @param {{ machineId?: string, connected?: boolean }} patch
   */
  const applySshSelection = ({ machineId = '', connected = false } = {}) => {
    const nextId = String(machineId || '');
    commit({
      ...snapshot,
      currentId: nextId,
      status: { ...(snapshot.status || {}), connected: Boolean(connected), machineId: nextId, currentId: nextId || null },
      fetchedAt: 0,
    });
  };

  const invalidate = () => {
    if (snapshot.fetchedAt !== 0) {
      snapshot = { ...snapshot, fetchedAt: 0 };
    }
  };

  const reset = () => {
    snapshot = INITIAL_SNAPSHOT;
    inFlight = null;
    hostProbeStarted = false;
    emit();
  };

  return {
    getSnapshot,
    subscribe,
    ensurePresentHostName,
    refreshIfStale,
    applySshSelection,
    invalidate,
    reset,
  };
}

export const remoteHostRegistry = createRemoteHostRegistry();
