'use strict';

const { app, safeStorage, powerMonitor } = require('electron');
const { isLauncherPackage } = require('../launcher/product');
const { getHarnessOrigin } = require('./window');
const { currentVersion } = require('./update');
const { migrateMacosKeychainSecrets } = require('./macos-keychain-migration');

/**
 * Run macOS legacy Keychain migration at startup and log non-trivial outcomes.
 * @param {import('./dsh').DshManager} dsh
 */
function runStartupKeychainMigration(dsh) {
  const result = migrateMacosKeychainSecrets({
    userDataDir: app.getPath('userData'),
    safeStorage,
    log: (/** @type {string} */ line) => dsh.log(line, 'app'),
  });
  if (['migrated', 'partial', 'denied', 'failed'].includes(result.status)) {
    dsh.log(`[macos-keychain-migration] status=${result.status} migrated=${result.migratedFiles.join(',') || 'none'} failed=${result.failedFiles.join(',') || 'none'}`, 'app');
  }
  return result;
}

/**
 * When `device-trust.json.seal` cannot be migrated on macOS, offer the native
 * resetAfterTamper confirmation so the user can exit `lockedToEnforce`.
 * @param {import('./app-shell-state').ShellState} state
 * @param {import('./dsh').DshManager} dsh
 * @param {{ trustSealMigrationFailed?: boolean }} migration
 */
function offerTrustSealRecovery(state, dsh, migration) {
  if (!migration.trustSealMigrationFailed || !state.cloudRuntime?.deviceTrust?.load().lockedToEnforce) return;
  void state.cloudRuntime.resetTrustAfterTamper({ reason: 'macos-rebrand-key-mismatch' }).catch((/** @type {any} */ error) => {
    if (error?.code !== 'NATIVE_CONFIRMATION_REQUIRED') {
      dsh.log(`重置设备信任密封失败：${error?.message || String(error)}`, 'error');
    }
  });
}

/**
 * Create main-package Wisle Cloud runtime and bind graceful shutdown on quit commit.
 * @param {import('./app-shell-state').ShellState} state
 * @param {import('./dsh').DshManager} dsh
 * @param {{ taskProtection: any, presentNativeMessageBox?: (options: Record<string, any>) => Promise<any>, deepLinks?: any }} deps
 */
function installDesktopCloudRuntime(state, dsh, { taskProtection, presentNativeMessageBox, deepLinks }) {
  const { createCloudRuntime } = require('./cloud/cloud-runtime');
  state.cloudRuntime = createCloudRuntime({
    userDataDir: app.getPath('userData'),
    clientVersion: currentVersion(),
    presentNativeMessageBox,
    getAllowedProxyOrigin: () => getHarnessOrigin() || null,
    isLauncherPackage,
    deepLinkCoordinator: deepLinks,
    log: (/** @type {string} */ line) => dsh.log(line, 'app'),
  });
  const onSystemResume = () => {
    void state.cloudRuntime?.handleSystemResume?.().catch((/** @type {any} */ error) => {
      dsh.log(`云账号休眠唤醒恢复失败：${error?.message || String(error)}`, 'app');
    });
  };
  if (powerMonitor && typeof powerMonitor.on === 'function') {
    powerMonitor.on('resume', onSystemResume);
    powerMonitor.on('unlock-screen', onSystemResume);
  }
  taskProtection.onCommitCleanup(() => {
    if (powerMonitor && typeof powerMonitor.removeListener === 'function') {
      powerMonitor.removeListener('resume', onSystemResume);
      powerMonitor.removeListener('unlock-screen', onSystemResume);
    }
    return state.cloudRuntime?.stop();
  });
}

/**
 * Start Wisle Cloud runtime asynchronously after the startup windows prepare.
 * @param {import('./app-shell-state').ShellState} state
 * @param {import('./dsh').DshManager} dsh
 */
function startDesktopCloudRuntime(state, dsh) {
  if (!state.cloudRuntime || typeof state.cloudRuntime.start !== 'function') return;
  void state.cloudRuntime.start().catch((/** @type {any} */ error) => {
    dsh.log(`云账号运行时启动失败：${error?.message || String(error)}`, 'error');
  });
}

/**
 * Lazily forward Mode A host credential resolution to `state.cloudRuntime`.
 * @param {any} state
 * @param {any} payload
 */
async function resolveDesktopCloudCredentials(state, payload) {
  const runtime = state?.cloudRuntime;
  if (!runtime || typeof runtime.handleDesktopCredentialRequest !== 'function') {
    return { ok: true, hit: false };
  }
  return await runtime.handleDesktopCredentialRequest(payload);
}

/**
 * Lazily read current Wisle Cloud sign-in/space/device status from `state.cloudRuntime`.
 * @param {any} state
 */
function readDesktopCloudStatus(state) {
  const runtime = state?.cloudRuntime;
  if (!runtime || typeof runtime.getDesktopCloudStatus !== 'function') {
    return { ok: true, signedIn: false, serverOrigin: null, activeSpaceId: null, deviceId: null };
  }
  return runtime.getDesktopCloudStatus();
}

module.exports = {
  runStartupKeychainMigration,
  offerTrustSealRecovery,
  installDesktopCloudRuntime,
  startDesktopCloudRuntime,
  resolveDesktopCloudCredentials,
  readDesktopCloudStatus,
};
