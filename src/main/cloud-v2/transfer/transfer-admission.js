'use strict';

const { randomUUID } = require('node:crypto');
const { awaitPreparation } = require('../preparation');
const { canCancelTransfer, WAL_STATES } = require('./wal-journal');
const { createCloudError } = require('../../crypto-envelope');

/**
 * Hold one cancellable slot per entity while resolving the account and server
 * capabilities. This phase cannot freeze a source or allocate credit. Only the
 * synchronous handoff to startTransfer may replace a slot with a journal lock.
 * @typedef {{entityId:string, entityKind:'session'|'bot', opId?:string}} Identity
 * @typedef {import('./transfer-engine').StartTransferRequest} Request
 * @param {ReturnType<import('./wal-journal').createWalJournal>} wal
 */
function createTransferAdmission(wal) {
  /** @type {Map<string, {identity: Identity, controller: AbortController}>} */
  const pending = new Map();
  /** @type {Map<string, AbortController>} */
  const started = new Map();

  /**
   * Preserve the exact login across the synchronous handoff to the WAL.
   * Cancellation never owns commit or recovery and never enters the journal.
   * @param {string} opId
   * @param {AbortSignal | undefined} account
   * @param {(reason: Error) => void} interrupt
   */
  function track(opId, account, interrupt) {
    const controller = new AbortController();
    const { signal } = controller;
    started.set(opId, controller);
    const logout = () => {
      const entry = wal.getEntry(opId);
      if (entry && canCancelTransfer(entry.state)) {
        controller.abort(createCloudError('CONNECTION_CHANGED', 'Cloud login changed during transfer'));
      }
    };
    signal.addEventListener('abort', () => interrupt(signal.reason), { once: true });
    account?.addEventListener('abort', logout, { once: true });
    if (account?.aborted) logout();
    return {
      signal,
      release() {
        account?.removeEventListener('abort', logout);
        started.delete(opId);
      },
    };
  }

  /** @param {Identity} identity @param {string} [parentOpId] */
  function assertAvailable({ entityId, opId }, parentOpId) {
    const owner = wal.findActiveLockForEntity(entityId);
    if ((owner && owner.opId !== parentOpId) ||
        [...pending.values()].some(slot => slot.identity.entityId === entityId)) {
      throw createCloudError('ENTITY_TRANSFER_IN_PROGRESS', 'A transfer is already active for this conversation');
    }
    if (opId && (pending.has(opId) || wal.getEntry(opId))) {
      throw createCloudError('TRANSFER_ID_CONFLICT', 'Operation id already used');
    }
  }

  /**
   * @template T
   * @param {Identity} identity
   * @param {(signal: AbortSignal) => Promise<Request>} prepare
   * @param {(request: Request) => Promise<T>} start
   */
  async function run(identity, prepare, start) {
    const opId = identity.opId || `op-${randomUUID()}`;
    assertAvailable({ ...identity, opId });
    const controller = new AbortController();
    const { signal } = controller;
    const slot = { identity, controller };
    pending.set(opId, slot);
    try {
      const request = await awaitPreparation(signal, () => prepare(signal));
      signal.throwIfAborted();
      if (request.entityId !== identity.entityId || request.entityKind !== identity.entityKind) {
        throw createCloudError('SOURCE_SESSION_MISMATCH', 'The requested entity changed during preparation');
      }
      pending.delete(opId);
      return start({ ...request, opId });
    } finally {
      if (pending.get(opId) === slot) pending.delete(opId);
    }
  }

  /** @param {string} opId @param {string} [code] */
  function cancel(opId, code = 'TRANSFER_CANCELLED') {
    const slot = pending.get(opId);
    if (!slot) return false;
    pending.delete(opId);
    slot.controller.abort(createCloudError(code, 'Transfer stopped before the source was frozen'));
    return true;
  }

  /** @param {string} opId */
  function view(opId) {
    const slot = pending.get(opId);
    if (!slot) return null;
    const { entityId, entityKind } = slot.identity;
    return { opId, entityId, entityKind, state: 'PREPARING', canCancel: true };
  }

  return {
    run, cancel, view, assertAvailable, track,
    /** @param {string} opId */
    cancelStarted(opId) {
      started.get(opId)?.abort(createCloudError('TRANSFER_CANCELLED', 'Transfer cancelled by user'));
    },
    get size() { return pending.size; },
    disconnect() {
      for (const opId of [...pending.keys()]) cancel(opId, 'RENDERER_DISCONNECTED_PRE_COMMIT');
      for (const [opId, controller] of started) {
        if (wal.getEntry(opId)?.state === WAL_STATES.PREFLIGHT) {
          controller.abort(createCloudError('RENDERER_DISCONNECTED_PRE_COMMIT', 'Renderer closed during preflight'));
        }
      }
    },
  };
}

module.exports = { createTransferAdmission };
