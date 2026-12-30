'use strict';

/**
 * Privilege-split IPC registration helper for `shell:cloud-v2-model-sync-*`.
 *
 * Security invariants:
 * - Strict `.strict()` Zod schemas: renderer can ONLY pass target selectors
 *   (`connectionId`, `spaceId`, `deviceId`) or `grantKey` — NEVER `userId`,
 *   `tenantId`, `trustTier`, `origin`, `spaceKind`, or raw credentials.
 * - Every response runs through `stripSecretFields`.
 */

const { z } = require('zod');
const { ipcFailure } = require('../../ipc-register');

const ModelSyncTargetSchema = z.object({
  connectionId: z.string().min(1).max(128).optional(),
  spaceId: z.string().min(1).max(128).optional(),
  deviceId: z.string().min(1).max(128).optional(),
}).strict();

const ModelSyncRevokeSchema = z.object({
  grantKey: z.string().min(1).max(512),
}).strict();

const ModelSyncGrantSchema = ModelSyncTargetSchema.extend(ModelSyncRevokeSchema.shape);

/**
 * Register model-sync IPC channels onto an existing Cloud v2 IPC mount helper.
 * @param {object} deps
 * @param {(channel: string, handler: (...args: any[]) => any) => void} deps.mount
 * @param {<T>(schema: z.ZodType<T>, failure: string, run: (cloud: any, input: T) => Promise<unknown>,
 *   unavailable: string) => (...args: any[]) => Promise<unknown>} deps.request
 * @param {(val: unknown) => unknown} deps.stripSecretFields
 */
function registerModelSyncIpc({ mount, request, stripSecretFields }) {
  const unavailable = 'Model sync service is unavailable';
  /**
   * @template {object} T
   * @param {z.ZodType<T>} schema
   * @param {string} failure
   * @param {(service: any, input: T) => unknown} run
   */
  function action(schema, failure, run) {
    return request(schema, failure, async (cloud, input) => {
      if (!cloud.modelSync) return ipcFailure('CLOUD_V2_UNAVAILABLE', unavailable);
      await cloud.accounts.restore('connectionId' in input ? input.connectionId : undefined);
      return stripSecretFields(run(cloud.modelSync, input));
    }, unavailable);
  }

  mount('shell:cloud-v2-model-sync-prepare', action(ModelSyncTargetSchema, 'MODEL_SYNC_PREPARE_FAILED',
    (sync, input) => sync.prepare(input)));
  mount('shell:cloud-v2-model-sync-grant', action(ModelSyncGrantSchema, 'MODEL_SYNC_GRANT_FAILED',
    (sync, input) => sync.grant(input)));
  mount('shell:cloud-v2-model-sync-revoke', action(ModelSyncRevokeSchema, 'MODEL_SYNC_REVOKE_FAILED',
    (sync, input) => sync.revoke(input.grantKey)));
  mount('shell:cloud-v2-model-sync-list-grants', action(z.object({}).strict(), 'MODEL_SYNC_LIST_FAILED',
    sync => ({ ok: true, grants: sync.listGrants() })));
}

/**
 * Handle cascade cleanup of model-sync grants on logout / removeOtherCloud / revokeDevice.
 * @param {any} cloudV2
 * @param {{ action: string, connectionId?: string, deviceId?: string }} input
 */
function cascadeModelSyncRevocation(cloudV2, input) {
  if (!cloudV2?.modelSync) return;
  if ((input.action === 'logout' || input.action === 'removeOtherCloud') && input.connectionId) {
    cloudV2.modelSync.revokeByConnection(input.connectionId);
  } else if (input.action === 'revokeDevice' && input.deviceId) {
    cloudV2.modelSync.revokeByDevice(input.connectionId || '', input.deviceId);
  }
}

/**
 * Sync local models for a granted cloud target during interactive `ensureReady`.
 * @param {any} cloudV2 @param {any} conn @param {string} spaceId @param {string} targetKey @param {AbortSignal | undefined} signal
 */
async function syncCloudModelsForWake(cloudV2, conn, spaceId, targetKey, signal) {
  if (!cloudV2?.modelSync?.syncCloudTargetIfGranted) return false;
  const res = await cloudV2.modelSync.syncCloudTargetIfGranted({
    connectionId: conn.connectionId,
    spaceId,
    targetKey,
    signal,
    onProgress: (/** @type {string} */ rc) => cloudV2.accounts?.reportReadinessState?.(conn.connectionId, 'Warming', rc),
  }).catch(() => null);
  return res?.synced === true;
}

/** @param {any} cloudV2 @param {any} account @param {string} primaryKind */
function buildAccountSnapshotFields(cloudV2, account, primaryKind) {
  const isPrimary = account?.conn.kind === primaryKind;
  return {
    localNodeId: cloudV2.localNodeId || null,
    selfMachineId: account?.selfMachineId || cloudV2.selfMachineId || null,
    signedIn: isPrimary,
    primaryConnectionId: isPrimary ? account.conn.connectionId : null,
    devices: account?.devices ?? [],
    deviceError: account?.deviceError ?? null,
    modelSyncGrants: cloudV2.modelSync?.listGrants?.() ?? [],
    migrationStatus: typeof cloudV2.manifestImporter?.getStatus === 'function' ? cloudV2.manifestImporter.getStatus() : null,
  };
}

module.exports = {
  registerModelSyncIpc,
  cascadeModelSyncRevocation,
  syncCloudModelsForWake,
  buildAccountSnapshotFields,
};
