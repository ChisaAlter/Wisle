/**
 * Module-level singleton ACP catalog cache (`AcpCatalogStore`).
 *
 * Eliminates `/dsh-acp-agents/catalog` RPC storms during session switching and
 * new conversation creation:
 * - 60s TTL cache shared across all mounted picker instances,
 * - single-flight request deduplication,
 * - refreshed only when the model dropdown actually opens while stale, or on
 *   explicit reload / ACP settings mutation.
 */

export const ACP_CATALOG_TTL_MS = 60_000;

const INITIAL_SNAPSHOT = Object.freeze({
  agents: Object.freeze([]),
  catalog: null,
  fetchedAt: 0,
});

/**
 * Create an isolated ACP catalog store (exported for unit tests).
 * @param {{ ttlMs?: number, now?: () => number }} [options]
 */
export function createAcpCatalogStore(options = {}) {
  const ttlMs = Number.isFinite(options.ttlMs) && Number(options.ttlMs) >= 0
    ? Number(options.ttlMs)
    : ACP_CATALOG_TTL_MS;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();

  let snapshot = INITIAL_SNAPSHOT;
  /** @type {Set<() => void>} */
  const listeners = new Set();
  /** @type {Promise<typeof snapshot> | null} */
  let inFlight = null;

  const emit = () => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        /* Isolate subscriber errors. */
      }
    }
  };

  const commit = (next) => {
    snapshot = next;
    emit();
  };

  const getSnapshot = () => snapshot;

  const subscribe = (listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };

  const setCatalog = (nextCatalog) => {
    if (!nextCatalog || !Array.isArray(nextCatalog.agents)) return;
    commit({
      agents: nextCatalog.agents,
      catalog: nextCatalog,
      fetchedAt: now(),
    });
  };

  const refreshIfStale = async (rpc, { force = false, refreshAccounts = false } = {}) => {
    if (typeof rpc !== 'function') return snapshot;
    const age = snapshot.fetchedAt > 0 ? now() - snapshot.fetchedAt : Infinity;
    if (!force && age >= 0 && age < ttlMs) {
      return snapshot;
    }
    if (inFlight && !force) {
      return inFlight;
    }

    const request = (async () => {
      try {
        const res = refreshAccounts ? await rpc('catalog', { refreshAccounts: true }) : await rpc('catalog');
        if (res && Array.isArray(res.agents)) {
          commit({
            agents: res.agents,
            catalog: res,
            fetchedAt: now(),
          });
        }
      } catch (error) {
        console.warn('[dsh-acp-agents] background operation failed', error);
      } finally {
        if (inFlight === request) inFlight = null;
      }
      return snapshot;
    })();

    inFlight = request;
    return request;
  };

  const invalidate = () => {
    if (snapshot.fetchedAt !== 0) {
      snapshot = { ...snapshot, fetchedAt: 0 };
    }
  };

  const reset = () => {
    snapshot = INITIAL_SNAPSHOT;
    inFlight = null;
    emit();
  };

  return {
    getSnapshot,
    subscribe,
    setCatalog,
    refreshIfStale,
    invalidate,
    reset,
  };
}

export const acpCatalogStore = createAcpCatalogStore();
