'use strict';

/**
 * Main-process IPC bridge mounting the 37 `shell:cloud-*` invoke
 * channels via `registerChannel` and pushing `shell:cloud-state-changed`
 * events to the primary Harness renderer.
 */

const { createCloudError } = require('./crypto-envelope');
const { isPlainObject } = require('../../shared/ipc-validators');

/**
 * Defense-in-depth IPC payload guard for cloud session export/import channels.
 * @param {any} payload
 * @param {{ rejectInlineBundle?: boolean }} [opts]
 */
function assertSafeSessionTransferPayload(payload, opts) {
  if (!isPlainObject(payload)) return;
  if (Object.prototype.hasOwnProperty.call(payload, 'dshHome') && payload.dshHome !== undefined) {
    throw createCloudError('VALIDATION_ERROR', 'dshHome override is not allowed');
  }
  if (opts?.rejectInlineBundle && Object.prototype.hasOwnProperty.call(payload, 'bundle') && payload.bundle !== undefined) {
    throw createCloudError('VALIDATION_ERROR', 'inline bundle import is not allowed over IPC');
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'conflictPolicy') && payload.conflictPolicy !== undefined) {
    if (payload.conflictPolicy !== 'fail' && payload.conflictPolicy !== 'overwrite') {
      throw createCloudError('VALIDATION_ERROR', 'conflictPolicy must be "fail" or "overwrite"');
    }
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'allowSessionOnlyFallback')
      && payload.allowSessionOnlyFallback !== undefined
      && typeof payload.allowSessionOnlyFallback !== 'boolean') {
    throw createCloudError('VALIDATION_ERROR', 'allowSessionOnlyFallback must be a boolean');
  }
}

/**
 * @param {any} cloudRuntime
 * @returns {any}
 */
function requireRuntime(cloudRuntime) {
  if (!cloudRuntime) {
    throw createCloudError('CLOUD_RUNTIME_UNAVAILABLE', 'Cloud runtime is not initialized');
  }
  return cloudRuntime;
}

/**
 * Mount all `shell:cloud-*` IPC channels on `registerChannel` and
 * forward `cloudRuntime.onStateChanged` snapshots to `getHarnessWebContents()`.
 * @param {{
 *   cloudRuntime: any,
 *   registerChannel: (spec: { channel: string, handler: (...args: any[]) => any }) => void,
 *   getHarnessWebContents?: () => { isDestroyed?: () => boolean, send: (channel: string, payload: any) => void } | null,
 * }} options
 * @returns {() => void} Unsubscribe handler
 */
function registerCloudIpc(options) {
  const { cloudRuntime, registerChannel, getHarnessWebContents } = options;

  registerChannel({
    channel: 'shell:cloud-get-state',
    handler: async () => requireRuntime(cloudRuntime).getState(),
  });
  registerChannel({
    channel: 'shell:cloud-sync-profile',
    handler: async (_event, opts) => requireRuntime(cloudRuntime).syncProfile(opts || {}),
  });
  registerChannel({
    channel: 'shell:cloud-reconnect',
    handler: async (_event, payload) => requireRuntime(cloudRuntime).reconnect(payload || {}),
  });
  registerChannel({
    channel: 'shell:cloud-set-server',
    handler: async (_event, payload) => requireRuntime(cloudRuntime).setServer(payload),
  });
  registerChannel({
    channel: 'shell:cloud-sign-in-oauth',
    handler: async (_event, opts) => requireRuntime(cloudRuntime).signInOAuth(opts || {}),
  });
  registerChannel({
    channel: 'shell:cloud-cancel-sign-in',
    handler: async () => requireRuntime(cloudRuntime).cancelSignIn(),
  });
  registerChannel({
    channel: 'shell:cloud-sign-in-password',
    handler: async (_event, payload) => requireRuntime(cloudRuntime).signInPassword(payload),
  });
  registerChannel({
    channel: 'shell:cloud-sign-out',
    handler: async () => requireRuntime(cloudRuntime).signOut(),
  });
  registerChannel({
    channel: 'shell:cloud-confirm-foreign-device',
    handler: async (_event, payload) => requireRuntime(cloudRuntime).confirmForeignDevice(payload),
  });
  registerChannel({
    channel: 'shell:cloud-repair-device',
    handler: async (_event, payload) => requireRuntime(cloudRuntime).repairDevice(payload),
  });
  registerChannel({
    channel: 'shell:cloud-list-devices',
    handler: async (_event, opts) => requireRuntime(cloudRuntime).listDevices(opts || {}),
  });
  registerChannel({
    channel: 'shell:cloud-revoke-device',
    handler: async (_event, payload) => requireRuntime(cloudRuntime).revokeDevice(payload),
  });
  registerChannel({
    channel: 'shell:cloud-set-trust-mode',
    handler: async (_event, payload) => requireRuntime(cloudRuntime).setTrustMode(payload),
  });
  registerChannel({
    channel: 'shell:cloud-reset-trust',
    handler: async (_event, payload) => requireRuntime(cloudRuntime).resetTrustAfterTamper(payload || {}),
  });
  registerChannel({
    channel: 'shell:cloud-grant-standing',
    handler: async (_event, payload) => requireRuntime(cloudRuntime).grantStanding(payload),
  });
  registerChannel({
    channel: 'shell:cloud-revoke-standing',
    handler: async (_event, payload) => requireRuntime(cloudRuntime).revokeStanding(payload),
  });
  registerChannel({
    channel: 'shell:cloud-credential-sync-list',
    handler: async (_event, opts) => requireRuntime(cloudRuntime).listSyncedCredentials(opts || {}),
  });
  registerChannel({
    channel: 'shell:cloud-credential-sync-set',
    handler: async (_event, payload) => requireRuntime(cloudRuntime).setCredentialSync(payload),
  });
  registerChannel({
    channel: 'shell:cloud-credential-routing-set',
    handler: async (_event, payload) => requireRuntime(cloudRuntime).setModelRouting(payload),
  });
  registerChannel({
    channel: 'shell:cloud-handoff-to-local',
    handler: async (_event, payload) => requireRuntime(cloudRuntime).handoffToLocal(payload),
  });
  registerChannel({
    channel: 'shell:cloud-handoff-to-cloud',
    handler: async (_event, payload) => requireRuntime(cloudRuntime).handoffToCloud(payload),
  });
  registerChannel({
    channel: 'shell:cloud-auth-providers',
    handler: async (_event, opts) => requireRuntime(cloudRuntime).listAuthProviders(opts || {}),
  });
  registerChannel({
    channel: 'shell:cloud-sign-in-external',
    handler: async (_event, payload) => requireRuntime(cloudRuntime).signInExternalOAuth(payload),
  });
  registerChannel({
    channel: 'shell:cloud-billing-summary',
    handler: async (_event, opts) => requireRuntime(cloudRuntime).getBillingSummary(opts || {}),
  });
  registerChannel({
    channel: 'shell:cloud-subscription-redeem',
    handler: async (_event, payload) => requireRuntime(cloudRuntime).redeemSubscriptionCode(payload),
  });
  registerChannel({
    channel: 'shell:cloud-space-sandbox-config',
    handler: async (_event, payload) => requireRuntime(cloudRuntime).setSpaceSandboxConfig(payload),
  });
  registerChannel({
    channel: 'shell:cloud-session-export',
    handler: async (_event, payload) => {
      assertSafeSessionTransferPayload(payload);
      return requireRuntime(cloudRuntime).exportSessionToCloud(payload);
    },
  });
  registerChannel({
    channel: 'shell:cloud-session-import',
    handler: async (_event, payload) => {
      assertSafeSessionTransferPayload(payload, { rejectInlineBundle: true });
      return requireRuntime(cloudRuntime).importSessionFromCloud(payload);
    },
  });
  registerChannel({
    channel: 'shell:cloud-switch-start',
    handler: async (_event, payload) => {
      assertSafeSessionTransferPayload(payload);
      return requireRuntime(cloudRuntime).startSwitch(payload);
    },
  });
  registerChannel({
    channel: 'shell:cloud-switch-get',
    handler: async (_event, payload) => requireRuntime(cloudRuntime).getSwitch(payload),
  });
  registerChannel({
    channel: 'shell:cloud-switch-list-pending',
    handler: async (_event, opts) => requireRuntime(cloudRuntime).listPendingSwitches(opts || {}),
  });
  registerChannel({
    channel: 'shell:cloud-linked-servers-list',
    handler: async () => requireRuntime(cloudRuntime).listLinkedServers(),
  });
  registerChannel({
    channel: 'shell:cloud-linked-server-create',
    handler: async (_event, payload) => requireRuntime(cloudRuntime).createLinkedServer(payload),
  });
  registerChannel({
    channel: 'shell:cloud-linked-server-update',
    handler: async (_event, payload) => requireRuntime(cloudRuntime).updateLinkedServer(payload),
  });
  registerChannel({
    channel: 'shell:cloud-linked-server-rotate-secret',
    handler: async (_event, payload) => requireRuntime(cloudRuntime).rotateLinkedServerSecret(payload),
  });
  registerChannel({
    channel: 'shell:cloud-linked-server-delete',
    handler: async (_event, payload) => requireRuntime(cloudRuntime).deleteLinkedServer(payload),
  });
  registerChannel({
    channel: 'shell:cloud-linked-server-switch',
    handler: async (_event, payload) => requireRuntime(cloudRuntime).switchLinkedServer(payload),
  });
  registerChannel({
    channel: 'shell:cloud-share-get',
    handler: async () => requireRuntime(cloudRuntime).cloudShareGet(),
  });
  registerChannel({
    channel: 'shell:cloud-share-set',
    handler: async (_event, payload) => requireRuntime(cloudRuntime).cloudShareSet(payload),
  });
  registerChannel({
    channel: 'shell:cloud-share-status',
    handler: async () => requireRuntime(cloudRuntime).cloudShareStatus(),
  });
  registerChannel({
    channel: 'shell:cloud-share-set-exclusion',
    handler: async (_event, payload) => requireRuntime(cloudRuntime).cloudShareSetExclusion(payload),
  });
  registerChannel({
    channel: 'shell:cloud-profile-sync-get',
    handler: async () => requireRuntime(cloudRuntime).cloudProfileSyncGet(),
  });
  registerChannel({
    channel: 'shell:cloud-profile-sync-set',
    handler: async (_event, payload) => requireRuntime(cloudRuntime).cloudProfileSyncSet(payload),
  });
  registerChannel({
    channel: 'shell:cloud-profile-sync-now',
    handler: async (_event, opts) => requireRuntime(cloudRuntime).cloudProfileSyncNow(opts || {}),
  });
  registerChannel({
    channel: 'shell:cloud-resolve-workspace-git-remotes',
    handler: async (_event, payload) => requireRuntime(cloudRuntime).resolveWorkspaceGitRemotes(payload || {}),
  });

  if (cloudRuntime && typeof cloudRuntime.onStateChanged === 'function') {
    return cloudRuntime.onStateChanged((/** @type {any} */ snapshot) => {
      const target = typeof getHarnessWebContents === 'function' ? getHarnessWebContents() : null;
      if (!target || (typeof target.isDestroyed === 'function' && target.isDestroyed())) return;
      target.send('shell:cloud-state-changed', snapshot);
    });
  }
  return () => {};
}

module.exports = { registerCloudIpc };
