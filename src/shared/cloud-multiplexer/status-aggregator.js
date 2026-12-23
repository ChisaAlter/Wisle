'use strict';

/**
 * Aggregated `sessionStatus/follow` dual-stream handler.
 * Accepts both `{ type: 'baseline', items: [...] }` and `{ type: 'baseline', value: { statuses: { ... } } }`
 * (BUG-14 wire compatibility) while enforcing visibility and live-peer self-echo suppression.
 */

const { createSelfEchoTracker, isPlainRecord } = require('./id-routing.js');
const { createVisibilityTracker, requestIncludesManagedOwners } = require('./visibility.js');
const { AsyncQueue, combineSignals } = require('./stream-utils.js');

/**
 * Extract status item records from either `frame.items` or `frame.value.statuses`.
 * @param {Record<string, unknown>} rawFrame
 * @returns {unknown[] | null}
 */
function extractStatusBaselineItems(rawFrame) {
  if (Array.isArray(rawFrame.items)) return rawFrame.items;
  if (isPlainRecord(rawFrame.value) && isPlainRecord(rawFrame.value.statuses)) {
    return Object.entries(rawFrame.value.statuses).map(([sid, st]) => (
      isPlainRecord(st)
        ? { ...st, sessionId: typeof st.sessionId === 'string' && st.sessionId ? st.sessionId : sid }
        : { sessionId: sid }
    ));
  }
  return null;
}

/**
 * Create the `openSessionStatusFollow` handler.
 * @param {object} deps
 * @param {import('./stream-utils.js').NormalizedBackend} deps.local
 * @param {import('./id-routing.js').IdRouter} deps.router
 * @param {ReturnType<typeof createVisibilityTracker>} [deps.visibility]
 * @param {ReturnType<typeof createSelfEchoTracker>} [deps.selfEcho]
 * @param {(endpoint: string, payload: unknown, signal: AbortSignal, accept: (spaceId: string, frame: Record<string, unknown>) => void,
 *   remove: (spaceId: string) => void) => void} deps.followCloudSpaces
 */
function createSessionStatusFollowOpener(deps) {
  const { local, router, followCloudSpaces } = deps;
  const visibility = deps.visibility || createVisibilityTracker();
  const selfEcho = deps.selfEcho || createSelfEchoTracker();

  /**
   * @param {unknown} payload
   * @param {AbortSignal} signal
   * @returns {AsyncIterable<unknown>}
   */
  return function openSessionStatusFollow(payload, signal) {
    if (typeof local.rpc.open !== 'function') {
      throw new Error('aggregators: local backend has no open() for sessionStatus/follow');
    }
    const includeManagedOwners = requestIncludesManagedOwners(payload);
    const localOpen = local.rpc.open;
    const queue = new AsyncQueue();
    const cleanup = combineSignals([signal]);
    const streamSignal = cleanup.signal;
    let baselineEmitted = false;
    /** @type {Record<string, unknown>[]} */
    const preBaselineCloudItems = [];

    /** @param {string} spaceId @param {Record<string, unknown>} rawFrame */
    const handleCloudStatus = (spaceId, rawFrame) => {
      if (rawFrame.type === 'baseline') {
        const rawItems = extractStatusBaselineItems(rawFrame);
        if (!rawItems) return;
        /** @type {Record<string, unknown>[]} */
        const items = [];
        for (const rawItem of rawItems) {
          if (!isPlainRecord(rawItem)) continue;
          const item = typeof rawItem.sessionId === 'string'
            ? { ...rawItem, sessionId: router.toVirtualId('session', 'cloud', spaceId, rawItem.sessionId), backend: 'cloud', spaceId }
            : rawItem;
          const sid = typeof item.sessionId === 'string' ? item.sessionId : undefined;
          selfEcho.observe('session', sid, item);
          if (selfEcho.shouldSuppress('session', sid, item)) continue;
          if (visibility.shouldHide(sid, item, { includeManagedOwners })) continue;
          items.push(item);
        }
        if (!baselineEmitted) {
          preBaselineCloudItems.push(...items);
        } else {
          for (const state of items) queue.push({ type: 'changed', state });
        }
        return;
      }
      if (rawFrame.type === 'changed' && isPlainRecord(rawFrame.state) && typeof rawFrame.state.sessionId === 'string') {
        const state = {
          ...rawFrame.state,
          sessionId: router.toVirtualId('session', 'cloud', spaceId, rawFrame.state.sessionId),
          backend: 'cloud',
          spaceId,
        };
        selfEcho.observe('session', state.sessionId, state);
        if (selfEcho.shouldSuppress('session', state.sessionId, state)
          || visibility.shouldHide(state.sessionId, state, { includeManagedOwners })) return;
        if (baselineEmitted) queue.push({ type: 'changed', state });
      }
    };

    followCloudSpaces('sessionStatus/follow', payload, streamSignal, handleCloudStatus, (spaceId) => {
      for (let i = preBaselineCloudItems.length - 1; i >= 0; i -= 1) {
        if (preBaselineCloudItems[i].spaceId === spaceId) preBaselineCloudItems.splice(i, 1);
      }
    });

    void (async () => {
      try {
        for await (const frame of localOpen('/api', 'sessionStatus/follow', payload, streamSignal)) {
          if (!isPlainRecord(frame)) continue;
          if (frame.type === 'baseline' && Array.isArray(frame.items)) {
            const localItems = frame.items.filter((item) => !isPlainRecord(item)
              || !visibility.shouldHide(typeof item.sessionId === 'string' ? item.sessionId : undefined, item, { includeManagedOwners }));
            baselineEmitted = true;
            queue.push({ type: 'baseline', items: [...localItems, ...preBaselineCloudItems] });
          } else if (frame.type === 'changed' && isPlainRecord(frame.state)) {
            const sid = typeof frame.state.sessionId === 'string' ? frame.state.sessionId : undefined;
            if (!visibility.shouldHide(sid, frame.state, { includeManagedOwners })) queue.push(frame);
          } else {
            queue.push(frame);
          }
        }
        queue.end();
      } catch (error) {
        if (streamSignal.aborted) queue.end();
        else queue.fail(error);
      } finally {
        cleanup.abort();
        cleanup.dispose();
      }
    })();

    return queue.iterate(streamSignal, () => { cleanup.abort(); cleanup.dispose(); });
  };
}

module.exports = {
  createSessionStatusFollowOpener,
  extractStatusBaselineItems,
};
