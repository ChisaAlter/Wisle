'use strict';

/**
 * Main-owned update status bus feeding `dshDesktop.updates`. Mirrors the
 * upstream DesktopUpdatePresentation contract (idle/checking/available/
 * downloading/verifying/installing/ready/error); open() joins the
 * shell-owned update flow, never selects artifacts or skips confirmation.
 */

const { registerIpc } = require('./ipc-register');
const { presentUpdate } = require('./update-presentation');

const IPC = {
  status: 'shell:updates-status',
  open: 'shell:updates-open',
  changed: 'shell:updates-changed',
  channelGet: 'shell:updates-channel-get',
  channelSet: 'shell:updates-channel-set',
  channelChanged: 'shell:updates-channel-changed',
};

const VALID_CHANNELS = new Set(['stable', 'nightly']);
const VALID_FAILURE_REASONS = new Set(['save', 'format', 'permission', 'apply', 'uncertain']);

/**
 * @typedef {{ channel: 'stable' | 'nightly' | null, packagedChannel: 'stable' | 'nightly',
 *   changing: boolean, error?: 'read' | 'format' | 'channel' | 'cleanup' }} DesktopChannelState
 * @typedef {{ kind: 'applied' | 'unchanged', state: DesktopChannelState }
 *   | { kind: 'failed', state: DesktopChannelState, reason: 'save' | 'format' | 'permission' | 'apply' | 'uncertain' }} DesktopChannelChangeResult
 */

/** @param {unknown} error @returns {'save' | 'format' | 'permission' | 'apply' | 'uncertain'} */
function channelFailureReason(error) {
  const tagged = /** @type {any} */ (error)?.channelFailureReason;
  if (typeof tagged === 'string' && VALID_FAILURE_REASONS.has(tagged)) {
    return /** @type {'save' | 'format' | 'permission' | 'apply' | 'uncertain'} */ (tagged);
  }
  const code = /** @type {any} */ (error)?.code || /** @type {any} */ (error)?.cause?.code;
  if (code === 'EACCES' || code === 'EPERM') return 'permission';
  return 'apply';
}

/**
 * @param {{
 *   onOpen: () => unknown,
 *   initialChannelState?: DesktopChannelState,
 *   onSetChannel?: (channel: 'stable' | 'nightly') => Promise<DesktopChannelChangeResult>,
 * }} options
 */
function createUpdatesState({ onOpen, initialChannelState, onSetChannel }) {
  /** @type {ReturnType<typeof presentUpdate>} */
  let presentation = { phase: 'idle' };
  /** @type {DesktopChannelState} */
  let channelState = initialChannelState || { channel: 'stable', packagedChannel: 'stable', changing: false };
  const listeners = new Set();

  const notify = () => {
    for (const listener of listeners) {
      try { listener(presentation); } catch (error) { console.warn('dshd updates: listener failed', error); }
    }
  };
  const publish = (/** @type {Parameters<typeof presentUpdate>[0]} */ state) => {
    presentation = presentUpdate(state);
    notify();
  };

  // dshDesktop.updates is exposed on the harness surface only (preload role
  // gate); the contract authorizes that role before serving.
  registerIpc({ channel: IPC.status, handler: () => presentation });
  registerIpc({ channel: IPC.open, handler: async () => { await onOpen(); } });
  registerIpc({ channel: IPC.channelGet, handler: () => channelState });
  registerIpc({
    channel: IPC.channelSet,
    handler: async (/** @type {unknown} */ _event, /** @type {unknown} */ channel) => {
      if (typeof channel !== 'string' || !VALID_CHANNELS.has(channel)) {
        throw new Error('desktop update: unsupported channel');
      }
      if (typeof onSetChannel !== 'function') {
        return { kind: 'failed', state: channelState, reason: 'apply' };
      }
      try {
        const result = await onSetChannel(/** @type {'stable' | 'nightly'} */ (channel));
        if (result?.state) channelState = result.state;
        return result;
      } catch (error) {
        return { kind: 'failed', state: channelState, reason: channelFailureReason(error) };
      }
    },
  });

  return {
    presentation: () => presentation,
    channelState: () => channelState,
    publish,
    /**
     * Adopt an already semantic presentation (update center).
     * @param {ReturnType<typeof presentUpdate>} next
     */
    present(next) {
      presentation = next;
      notify();
    },
    /**
     * Adopt updated channel state from the update center.
     * @param {DesktopChannelState} next
     */
    presentChannel(next) {
      channelState = next;
    },
    /**
     * Push the same state to every harness renderer subscriber.
     * @param {Iterable<{ isDestroyed: () => boolean, send: (channel: string, payload: unknown) => void }>} webContentsList
     */
    broadcast(webContentsList) {
      for (const wc of webContentsList) {
        try { if (!wc.isDestroyed()) wc.send(IPC.changed, presentation); } catch { /* destroyed */ }
      }
    },
    /**
     * Push the latest channel state to every harness renderer subscriber.
     * @param {Iterable<{ isDestroyed: () => boolean, send: (channel: string, payload: unknown) => void }>} webContentsList
     */
    broadcastChannel(webContentsList) {
      for (const wc of webContentsList) {
        try { if (!wc.isDestroyed()) wc.send(IPC.channelChanged, channelState); } catch { /* destroyed */ }
      }
    },
    changedChannel: IPC.changed,
    channelChangedChannel: IPC.channelChanged,
  };
}

module.exports = { createUpdatesState, UPDATE_IPC: IPC };
