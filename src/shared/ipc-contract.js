'use strict';

// IPC contract registry (#436, P3-1).
//
// One authoritative row per (channel, direction): the channel name, its kind
// (`invoke` = renderer->main ipcMain.handle, `send` = renderer->main
// ipcMain.on/send/sendSync, `event` = main->renderer webContents.send push),
// the surfaces allowed to use it, and the argument validation. The main
// process mounts channels through src/main/ipc-register.js, which resolves
// kind/roles/validate from this table; modules only supply the handler and —
// for rows marked `authorize: 'channel-owned'` — a module-local ownership/
// frame authorize. Sandboxed preloads cannot require this file, so
// src/shared/ipc-contract.test.js cross-checks every literal channel used by
// each preload against the rows below.
//
// roles uses the IPC_ROLES surface names (boot/harness/launcher) for
// role-authorized rows and the preload surface name for window-owned rows
// (update-dialog, update-center, file-preview, pet, pet-live2d,
// platform, magpie-shell).

const { IPC_ROLES } = require('./ipc-roles');
const {
  noArgs,
  isPlainObject,
  requiredObject,
  optionalObject,
  requiredString,
  optionalString,
  requiredBoolean,
  requiredThemeSource,
  requiredWorkspaceId,
  requiredObjectAndString,
  requiredStringAndObject,
  updateCenterCommandArgs,
  updateDialogRespondArgs,
} = require('./ipc-validators');

const SURFACES = Object.freeze({
  BOOT: IPC_ROLES.BOOT,
  HARNESS: IPC_ROLES.HARNESS,
  LAUNCHER: IPC_ROLES.LAUNCHER,
  PET: 'pet',
  PET_LIVE2D: 'pet-live2d',
  UPDATE_DIALOG: 'update-dialog',
  UPDATE_CENTER: 'update-center',
  FILE_PREVIEW: 'file-preview',
  PLATFORM: 'platform',
  MAGPIE_SHELL: 'magpie-shell',
  PREVIEW_GUEST: 'preview-guest',
  APPROVAL_POPUP: 'approval-popup',
  BG_DESKTOP_PANEL: 'bg-desktop-panel',
});

const BOOT_ONLY = [SURFACES.BOOT];
const HARNESS_ONLY = [SURFACES.HARNESS];
const LAUNCHER_ONLY = [SURFACES.LAUNCHER];
const ALL_SURFACES = [SURFACES.BOOT, SURFACES.HARNESS, SURFACES.LAUNCHER];
const BOOT_HARNESS = [SURFACES.BOOT, SURFACES.HARNESS];
const HARNESS_LAUNCHER = [SURFACES.HARNESS, SURFACES.LAUNCHER];
const UPDATE_SURFACES = HARNESS_LAUNCHER;
const UPDATE_CENTER_ONLY = [SURFACES.UPDATE_CENTER];
const CENTER_CALLERS = [...HARNESS_LAUNCHER, SURFACES.UPDATE_CENTER];
const CENTER_BROADCAST = CENTER_CALLERS;
const THEME_SURFACES = [
  SURFACES.BOOT, SURFACES.HARNESS, SURFACES.LAUNCHER, SURFACES.PET,
  SURFACES.FILE_PREVIEW, SURFACES.UPDATE_DIALOG, SURFACES.UPDATE_CENTER,
  SURFACES.APPROVAL_POPUP, SURFACES.BG_DESKTOP_PANEL,
];
const LOCALE_SURFACES = [
  ...ALL_SURFACES, SURFACES.PET_LIVE2D, SURFACES.UPDATE_CENTER, SURFACES.MAGPIE_SHELL,
];

/**
 * @typedef {Object} IpcContractRow
 * @property {string} channel
 * @property {'invoke' | 'send' | 'event'} kind
 * @property {string[]} roles
 * @property {'result' | 'reject' | 'nullable'} [errorMode]
 * @property {string} [authorize]
 * @property {string} [transport]
 * @property {(args: unknown[], auth?: unknown) => unknown[]} [validate]
 * @property {boolean} [pending]
 */

const OWNED = 'channel-owned';

/** @type {(value: unknown) => string | undefined} */
const asString = (value) => (typeof value === 'string' ? value : undefined);
/** @type {(value: unknown) => Record<string, unknown> | undefined} */
const asObject = (value) => (isPlainObject(value) ? value : undefined);
/** @type {(args: unknown[]) => unknown[]} */
const stringArg = (args) => [asString(args[0])];
/** @type {(args: unknown[]) => unknown[]} */
const stringPair = (args) => [asString(args[0]), asString(args[1])];
/** @type {(args: unknown[]) => unknown[]} */
const stringTriple = (args) => [asString(args[0]), asString(args[1]), asString(args[2])];
/** @type {(args: unknown[]) => unknown[]} */
const objectArg = (args) => [asObject(args[0])];
/**
 * Validate cloud session export payload, rejecting any `dshHome` override.
 * @type {(args: unknown[]) => unknown[]}
 */
const cloudSessionExportPayload = (args) => {
  const payload = asObject(args[0]);
  if (payload && Object.prototype.hasOwnProperty.call(payload, 'dshHome') && payload.dshHome !== undefined) {
    throw Object.assign(new Error('dshHome override is not allowed'), { code: 'VALIDATION_ERROR' });
  }
  return [payload];
};
/**
 * Validate cloud session import payload, rejecting `dshHome` overrides and inline `bundle` payloads over IPC.
 * @type {(args: unknown[]) => unknown[]}
 */
const cloudSessionImportPayload = (args) => {
  const payload = asObject(args[0]);
  if (payload) {
    if (Object.prototype.hasOwnProperty.call(payload, 'dshHome') && payload.dshHome !== undefined) {
      throw Object.assign(new Error('dshHome override is not allowed'), { code: 'VALIDATION_ERROR' });
    }
    if (Object.prototype.hasOwnProperty.call(payload, 'bundle') && payload.bundle !== undefined) {
      throw Object.assign(new Error('inline bundle import is not allowed over IPC'), { code: 'VALIDATION_ERROR' });
    }
  }
  return [payload];
};
/** @type {(args: unknown[]) => unknown[]} */
const stringObjectPair = (args) => [asString(args[0]), asObject(args[1])];
/** @type {(args: unknown[]) => unknown[]} */
const nameList = (args) => [Array.isArray(args[0]) ? args[0] : undefined];
/** @type {(args: unknown[]) => unknown[]} */
const stringOrObjectArg = (args) => [
  typeof args[0] === 'string' || isPlainObject(args[0]) ? args[0] : undefined,
];
/** @type {(args: unknown[], auth: unknown) => unknown[]} */
const authOnly = (_args, auth) => [auth];
// Channel-owned authorize results ride into the handler as the first argument.
/** @type {(tail: (args: unknown[]) => unknown[]) => (args: unknown[], auth: unknown) => unknown[]} */
const prependAuth = (tail) => (args, auth) => [auth, ...tail(args)];

/** @type {Readonly<IpcContractRow[]>} */
const IPC_CONTRACT = Object.freeze([
  // --- Shared chrome surface: window controls, theme, rendering profile ----
  { channel: 'shell:window', kind: 'send', roles: ALL_SURFACES, authorize: OWNED,
    validate: prependAuth(stringArg) },
  { channel: 'shell:window-state', kind: 'invoke', errorMode: 'reject', roles: ALL_SURFACES, authorize: OWNED,
    validate: authOnly },
  { channel: 'shell:window-state', kind: 'event',
    roles: [...ALL_SURFACES, SURFACES.UPDATE_CENTER] },
  { channel: 'shell:theme', kind: 'event', roles: THEME_SURFACES },
  { channel: 'shell:locale', kind: 'event', roles: LOCALE_SURFACES },
  { channel: 'shell:chrome-metrics', kind: 'send', roles: HARNESS_ONLY, authorize: OWNED,
    validate: prependAuth(objectArg) },
  { channel: 'shell:get-render-mode', kind: 'invoke', errorMode: 'reject', roles: ALL_SURFACES, validate: noArgs },
  { channel: 'shell:set-render-mode', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY,
    validate(args) {
      const [minimal] = args;
      if (typeof minimal !== 'boolean') {
        throw new TypeError('Rendering mode must be a boolean');
      }
      return [minimal];
    } },
  { channel: 'shell:claim-minimal-suggestion', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: noArgs },
  { channel: 'shell:render-mode', kind: 'event', roles: ALL_SURFACES },
  { channel: 'shell:render-resume', kind: 'event', roles: ALL_SURFACES },
  { channel: 'shell:native-theme', kind: 'send', roles: HARNESS_ONLY, authorize: OWNED,
    validate: prependAuth(requiredThemeSource) },
  { channel: 'shell:window-material', kind: 'send', roles: HARNESS_ONLY, authorize: OWNED,
    validate: prependAuth(stringArg) },
  { channel: 'shell:window-transparency', kind: 'event', roles: HARNESS_ONLY },
  { channel: 'shell:get-window-transparency', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY,
    validate: noArgs },
  { channel: 'shell:open-windows-transparency-settings', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY,
    validate: noArgs },

  // --- Boot page -----------------------------------------------------------
  { channel: 'shell:get-state', kind: 'invoke', errorMode: 'reject', roles: BOOT_ONLY, validate: noArgs },
  { channel: 'shell:restart', kind: 'invoke', errorMode: 'result', roles: BOOT_ONLY, validate: noArgs },
  { channel: 'shell:cancel-restart', kind: 'invoke', errorMode: 'reject', roles: BOOT_ONLY, validate: noArgs },
  { channel: 'shell:save-boot-log', kind: 'invoke', errorMode: 'result', roles: BOOT_ONLY, validate: noArgs },
  { channel: 'shell:state', kind: 'event', roles: BOOT_ONLY },
  { channel: 'shell:log', kind: 'event', roles: BOOT_ONLY },
  { channel: 'shell:plugin-boot', kind: 'event', roles: BOOT_ONLY },

  // --- Config / shared -----------------------------------------------------
  { channel: 'shell:get-config', kind: 'invoke', errorMode: 'reject', roles: ALL_SURFACES, validate: noArgs },
  { channel: 'shell:save-config', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: requiredObject },
  { channel: 'shell:open-external', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: requiredString },
  { channel: 'shell:open-launcher', kind: 'invoke', errorMode: 'result', roles: BOOT_HARNESS, validate: noArgs },
  // The boot page never binds a retry entry — its restart rides
  // shell:restart — so only harness and launcher senders may call this.
  { channel: 'shell:retry-full-plugins', kind: 'invoke', errorMode: 'result', roles: HARNESS_LAUNCHER, validate: noArgs },

  // --- Harness: Whale UI / workspace / misc --------------------------------
  { channel: 'shell:whale-ui-viewer', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: noArgs },
  { channel: 'shell:whale-ui-api', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: requiredObject },
  { channel: 'shell:whale-ui-bundle', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: requiredObject },
  { channel: 'shell:pick-workspace-directory', kind: 'invoke', errorMode: 'nullable', roles: HARNESS_ONLY,
    validate: optionalObject },
  { channel: 'shell:open-settings', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: optionalString },
  { channel: 'shell:open-session', kind: 'event', roles: HARNESS_ONLY },
  { channel: 'shell:reload-page', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: noArgs },
  { channel: 'shell:live2d-pet-settings', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: objectArg },
  { channel: 'shell:open-dsh-home', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: noArgs },
  { channel: 'shell:device-info', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: noArgs },
  { channel: 'shell:star-prompt-activity', kind: 'send', roles: HARNESS_ONLY, validate: noArgs },
  { channel: 'shell:star-prompt-state', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: noArgs },
  { channel: 'shell:star-prompt-action', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: requiredObject },
  { channel: 'shell:star-prompt-changed', kind: 'event', roles: HARNESS_ONLY },

  // --- Updates --------------------------------------------------------------
  { channel: 'shell:check-update', kind: 'invoke', errorMode: 'reject', roles: UPDATE_SURFACES, validate: noArgs },
  { channel: 'shell:install-update', kind: 'invoke', errorMode: 'reject', roles: UPDATE_SURFACES, validate: noArgs },
  { channel: 'shell:update-progress', kind: 'event', roles: UPDATE_SURFACES },
  { channel: 'shell:updates-status', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: noArgs },
  { channel: 'shell:updates-open', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: noArgs },
  { channel: 'shell:updates-changed', kind: 'event', roles: HARNESS_ONLY },
  { channel: 'shell:updates-channel-get', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: noArgs },
  { channel: 'shell:updates-channel-set', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: requiredString },
  { channel: 'shell:updates-channel-changed', kind: 'event', roles: HARNESS_ONLY },

  // --- Update center (overlay window or shared surfaces) ---------------------
  { channel: 'shell:update-center-state', kind: 'invoke', errorMode: 'reject', roles: CENTER_CALLERS,
    authorize: OWNED, validate: noArgs },
  { channel: 'shell:update-center-command', kind: 'invoke', errorMode: 'reject', roles: CENTER_CALLERS,
    authorize: OWNED, validate: updateCenterCommandArgs },
  { channel: 'shell:update-center-open', kind: 'invoke', errorMode: 'reject', roles: CENTER_CALLERS,
    authorize: OWNED, validate: authOnly },
  // Only the overlay's own window may close it; boot/harness/launcher
  // preloads bind no close entry.
  { channel: 'shell:update-center-close', kind: 'invoke', errorMode: 'reject', roles: UPDATE_CENTER_ONLY,
    authorize: OWNED, validate: noArgs },
  { channel: 'shell:update-center', kind: 'event', roles: CENTER_BROADCAST },

  // --- Launcher window -------------------------------------------------------
  { channel: 'shell:launcher-status', kind: 'invoke', errorMode: 'reject', roles: LAUNCHER_ONLY, validate: noArgs },
  { channel: 'shell:save-launcher-config', kind: 'invoke', errorMode: 'result', roles: LAUNCHER_ONLY,
    validate: optionalObject },
  { channel: 'shell:scan-import', kind: 'invoke', errorMode: 'result', roles: LAUNCHER_ONLY, validate: optionalObject },
  { channel: 'shell:pick-import-source', kind: 'invoke', errorMode: 'reject', roles: LAUNCHER_ONLY, validate: noArgs },
  { channel: 'shell:pick-skill-dir', kind: 'invoke', errorMode: 'reject', roles: LAUNCHER_ONLY, validate: noArgs },
  { channel: 'shell:run-import', kind: 'invoke', errorMode: 'result', roles: LAUNCHER_ONLY, validate: optionalObject },
  { channel: 'shell:cancel-import', kind: 'invoke', errorMode: 'result', roles: LAUNCHER_ONLY, validate: optionalObject },
  { channel: 'shell:import-progress', kind: 'event', roles: LAUNCHER_ONLY },
  { channel: 'shell:list-releases', kind: 'invoke', errorMode: 'reject', roles: LAUNCHER_ONLY, validate: noArgs },
  { channel: 'shell:install-release', kind: 'invoke', errorMode: 'result', roles: LAUNCHER_ONLY, validate: requiredString },
  { channel: 'shell:uninstall-app', kind: 'invoke', errorMode: 'result', roles: LAUNCHER_ONLY, validate: noArgs },
  { channel: 'shell:install-runtime', kind: 'invoke', errorMode: 'result', roles: LAUNCHER_ONLY, validate: optionalObject },
  { channel: 'shell:cancel-runtime-install', kind: 'invoke', errorMode: 'result', roles: LAUNCHER_ONLY, validate: noArgs },
  { channel: 'shell:stop-desktop', kind: 'invoke', errorMode: 'result', roles: LAUNCHER_ONLY, validate: noArgs },
  { channel: 'shell:start-desktop', kind: 'invoke', errorMode: 'result', roles: LAUNCHER_ONLY,
    validate(args) {
      if (args.length > 1) {
        throw new TypeError('start-desktop expects at most one argument');
      }
      const [options] = args;
      if (options === undefined) return [];
      if (!isPlainObject(options)) {
        throw new TypeError('start-desktop options must be a plain object');
      }
      if (options.tab === undefined) return [{}];
      if (options.tab !== 'import' && options.tab !== 'plugins') {
        throw new TypeError('start-desktop tab must be import or plugins');
      }
      return [{ tab: options.tab }];
    } },
  { channel: 'shell:start-desktop-skipped', kind: 'invoke', errorMode: 'result', roles: LAUNCHER_ONLY, validate: noArgs },
  { channel: 'shell:plugin-forensics', kind: 'invoke', errorMode: 'reject', roles: LAUNCHER_ONLY, validate: noArgs },
  { channel: 'shell:disable-suspects-and-start', kind: 'invoke', errorMode: 'result', roles: LAUNCHER_ONLY,
    validate: nameList },
  { channel: 'shell:disable-plugin', kind: 'invoke', errorMode: 'result', roles: LAUNCHER_ONLY, validate: requiredString },
  { channel: 'shell:enable-plugin', kind: 'invoke', errorMode: 'result', roles: LAUNCHER_ONLY, validate: requiredString },
  { channel: 'shell:remove-plugin', kind: 'invoke', errorMode: 'result', roles: LAUNCHER_ONLY, validate: requiredString },
  { channel: 'shell:install-delta', kind: 'invoke', errorMode: 'result', roles: LAUNCHER_ONLY, validate: stringArg },
  { channel: 'shell:components-list', kind: 'invoke', errorMode: 'result', roles: LAUNCHER_ONLY, validate: optionalObject },
  { channel: 'shell:components-install', kind: 'invoke', errorMode: 'result', roles: LAUNCHER_ONLY,
    validate: stringOrObjectArg },
  { channel: 'shell:components-start', kind: 'invoke', errorMode: 'result', roles: LAUNCHER_ONLY,
    validate: stringOrObjectArg },
  { channel: 'shell:components-stop', kind: 'invoke', errorMode: 'result', roles: LAUNCHER_ONLY,
    validate: stringOrObjectArg },
  { channel: 'shell:components-update', kind: 'invoke', errorMode: 'result', roles: LAUNCHER_ONLY,
    validate: stringOrObjectArg },
  { channel: 'shell:components-rollback', kind: 'invoke', errorMode: 'result', roles: LAUNCHER_ONLY,
    validate: stringOrObjectArg },
  { channel: 'shell:components-uninstall', kind: 'invoke', errorMode: 'result', roles: LAUNCHER_ONLY,
    validate: stringOrObjectArg },
  { channel: 'shell:components-uninstall-info', kind: 'invoke', errorMode: 'result', roles: LAUNCHER_ONLY,
    validate: stringOrObjectArg },
  { channel: 'shell:components-open', kind: 'invoke', errorMode: 'result', roles: LAUNCHER_ONLY,
    validate: stringOrObjectArg },
  { channel: 'shell:components-progress', kind: 'event', roles: LAUNCHER_ONLY },
  { channel: 'shell:app-confirm:response', kind: 'invoke', errorMode: 'result', roles: LAUNCHER_ONLY,
    validate: objectArg },
  { channel: 'shell:app-confirm', kind: 'event', roles: LAUNCHER_ONLY },
  { channel: 'shell:show-tab', kind: 'event', roles: LAUNCHER_ONLY },
  { channel: 'shell:desktop-failed', kind: 'event', roles: LAUNCHER_ONLY },
  { channel: 'shell:desktop-ready', kind: 'event', roles: LAUNCHER_ONLY },
  { channel: 'shell:desktop-stopped', kind: 'event', roles: LAUNCHER_ONLY },
  { channel: 'shell:launcher-hint', kind: 'event', roles: LAUNCHER_ONLY },

  // --- Marketplace / plugins (harness) ----------------------------------------
  { channel: 'shell:list-marketplace', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: optionalObject },
  { channel: 'shell:list-wallpaper-catalog', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY,
    validate: optionalObject },
  { channel: 'shell:download-wallpaper', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringArg },
  { channel: 'shell:list-installed-plugins', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: noArgs },
  { channel: 'shell:workspace-bundle-inspect', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: optionalObject },
  { channel: 'shell:workspace-bundle-apply', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: requiredObject },
  { channel: 'shell:workspace-bundle-export', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: optionalObject },
  { channel: 'shell:ide-import-scan', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: optionalObject },
  { channel: 'shell:ide-import-apply', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: requiredObject },
  { channel: 'shell:marketplace-state', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: noArgs },
  { channel: 'shell:marketplace-details', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY,
    validate: stringObjectPair },
  { channel: 'shell:marketplace-favorite', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY,
    validate: /** @type {(args: unknown[]) => unknown[]} */ (args) => [asString(args[0]), args[1]] },
  { channel: 'shell:check-marketplace-updates', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY,
    validate: optionalObject },
  { channel: 'shell:install-marketplace-plugin', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY,
    validate: stringObjectPair },
  { channel: 'shell:update-marketplace-plugin', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY,
    validate: stringObjectPair },
  { channel: 'shell:update-marketplace-plugins', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY,
    validate: nameList },
  { channel: 'shell:uninstall-plugin', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringArg },
  { channel: 'shell:reload-harness', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: optionalObject },
  { channel: 'shell:reload-plugin', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringArg },
  { channel: 'shell:pick-local-plugin-dir', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: noArgs },
  { channel: 'shell:sideload-local-plugin', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringObjectPair },
  { channel: 'shell:get-plugin-capabilities', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringArg },
  { channel: 'shell:set-plugin-capability', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY,
    validate: /** @type {(args: unknown[]) => unknown[]} */ (args) => [
      asString(args[0]),
      asString(args[1]),
      typeof args[2] === 'boolean' ? args[2] : undefined,
    ] },
  { channel: 'shell:plugin-progress', kind: 'event', roles: UPDATE_SURFACES },

  // --- Git (harness) ------------------------------------------------------------
  { channel: 'shell:git-status', kind: 'invoke', errorMode: 'nullable', roles: HARNESS_ONLY, validate: stringArg },
  { channel: 'shell:git-fetch-status', kind: 'invoke', errorMode: 'nullable', roles: HARNESS_ONLY, validate: stringArg },
  { channel: 'shell:git-pull-request', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringArg },
  { channel: 'shell:git-init', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringArg },
  { channel: 'shell:git-diff', kind: 'invoke', errorMode: 'nullable', roles: HARNESS_ONLY, validate: stringObjectPair },
  { channel: 'shell:git-commit-preview', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringArg },
  { channel: 'shell:git-check-large-files', kind: 'invoke', errorMode: 'nullable', roles: HARNESS_ONLY, validate: stringArg },
  { channel: 'shell:git-commit', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY,
    validate: /** @type {(args: unknown[]) => unknown[]} */ (args) => [
      asString(args[0]),
      asString(args[1]),
      Array.isArray(args[2]) ? args[2] : undefined,
      args[3],
      asObject(args[4]),
    ] },
  { channel: 'shell:git-push', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY,
    validate: /** @type {(args: unknown[]) => unknown[]} */ (args) => [asString(args[0]), args[1]] },
  { channel: 'shell:git-pull', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY,
    validate: /** @type {(args: unknown[]) => unknown[]} */ (args) => [asString(args[0]), args[1]] },
  { channel: 'shell:git-create-change-request', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY,
    validate: /** @type {(args: unknown[]) => unknown[]} */ (args) => [asString(args[0]), asObject(args[1]), args[2]] },
  { channel: 'shell:git-publish', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY,
    validate: /** @type {(args: unknown[]) => unknown[]} */ (args) => [asString(args[0]), asObject(args[1]), args[2]] },
  { channel: 'shell:open-workspace-path', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringPair },
  { channel: 'shell:git-stage', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringPair },
  { channel: 'shell:git-stage-patch', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringPair },
  { channel: 'shell:git-unstage', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringPair },
  { channel: 'shell:git-unstage-patch', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringPair },
  { channel: 'shell:git-discard', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringPair },
  { channel: 'shell:git-status-entries', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringArg },
  { channel: 'shell:git-branch-list', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringArg },
  { channel: 'shell:git-switch-branch', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringPair },
  { channel: 'shell:git-create-branch', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringPair },
  { channel: 'shell:git-progress', kind: 'event', roles: HARNESS_ONLY },
  { channel: 'shell:git-workspaces-changed', kind: 'event', roles: HARNESS_ONLY },

  // --- Workspace files / editors (harness) --------------------------------------
  { channel: 'shell:list-dir', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringPair },
  { channel: 'shell:read-file', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringPair },
  { channel: 'shell:read-file-media', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringPair },
  { channel: 'shell:write-file', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY,
    validate: /** @type {(args: unknown[]) => unknown[]} */ (args) => args[3] === undefined
      ? stringTriple(args) : [...stringTriple(args), asString(args[3]) ?? null] },
  { channel: 'shell:create-file', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringTriple },
  { channel: 'shell:create-dir', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringPair },
  { channel: 'shell:rename-path', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringTriple },
  { channel: 'shell:delete-to-trash', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringPair },
  { channel: 'shell:search-files', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringObjectPair },
  { channel: 'shell:search-content', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringObjectPair },
  { channel: 'shell:cancel-search', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringArg },
  { channel: 'shell:list-editors', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: noArgs },
  { channel: 'shell:open-in-editor', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: requiredObject },
  { channel: 'shell:show-item-in-folder', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringPair },
  { channel: 'shell:open-with-default', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, validate: stringPair },

  // --- Remote access (harness) ----------------------------------------------------
  { channel: 'shell:get-remote', kind: 'invoke', errorMode: 'nullable', roles: HARNESS_ONLY, validate: noArgs },
  { channel: 'shell:account-remote', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: objectArg },
  { channel: 'shell:save-remote', kind: 'invoke', errorMode: 'nullable', roles: HARNESS_ONLY, validate: objectArg },
  { channel: 'shell:rotate-remote-token', kind: 'invoke', errorMode: 'nullable', roles: HARNESS_ONLY, validate: noArgs },
  { channel: 'shell:revoke-remote-pairing-link', kind: 'invoke', errorMode: 'nullable', roles: HARNESS_ONLY,
    validate: noArgs },
  { channel: 'shell:unbind-remote-device', kind: 'invoke', errorMode: 'nullable', roles: HARNESS_ONLY, validate: stringArg },
  { channel: 'shell:rename-remote-device', kind: 'invoke', errorMode: 'nullable', roles: HARNESS_ONLY, validate: stringPair },

  // --- PTY (harness-owned per sender) ----------------------------------------------
  { channel: 'shell:pty-can-create', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    /** @param {unknown[]} args */
    validate(args) {
      const [cwd] = args;
      if (cwd !== undefined && typeof cwd !== 'string') {
        throw new TypeError('pty cwd must be a string');
      }
      return [cwd];
    } },
  { channel: 'shell:pty-create', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: prependAuth(objectArg) },
  { channel: 'shell:pty-write', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: prependAuth((args) => [asString(args[0]), args[1]]) },
  { channel: 'shell:pty-ack', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: prependAuth((args) => [asString(args[0]), args[1]]) },
  { channel: 'shell:pty-resize', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: prependAuth((args) => [asString(args[0]), args[1], args[2]]) },
  { channel: 'shell:pty-kill', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: prependAuth(stringArg) },
  { channel: 'shell:pty-data', kind: 'event', roles: HARNESS_ONLY },
  { channel: 'shell:pty-command', kind: 'event', roles: HARNESS_ONLY },
  { channel: 'shell:pty-exit', kind: 'event', roles: HARNESS_ONLY },

  // --- Ephemeral SSH port forwards (harness-owned per sender) ------------------------
  { channel: 'shell:ssh-forward-open', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, authorize: OWNED,
    validate: prependAuth(objectArg) },
  { channel: 'shell:ssh-forward-stop', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, authorize: OWNED,
    validate: prependAuth(stringArg) },
  { channel: 'shell:ssh-forward-list', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: prependAuth(stringArg) },

  // --- Guest preview (harness-owned per sender) --------------------------------------
  { channel: 'shell:preview-open', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: prependAuth(objectArg) },
  { channel: 'shell:preview-navigate', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: stringPair },
  { channel: 'shell:preview-back', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: stringArg },
  { channel: 'shell:preview-forward', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: stringArg },
  { channel: 'shell:preview-reload', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: stringArg },
  { channel: 'shell:preview-hard-reload', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: stringArg },
  { channel: 'shell:preview-stop', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: stringArg },
  { channel: 'shell:preview-zoom-in', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: stringArg },
  { channel: 'shell:preview-zoom-out', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: stringArg },
  { channel: 'shell:preview-zoom-reset', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: stringArg },
  { channel: 'shell:preview-color-scheme', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY, authorize: OWNED,
    validate: /** @type {(args: unknown[]) => unknown[]} */ (args) => [asString(args[0]), args[1]] },
  { channel: 'shell:preview-clear-cookies', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: noArgs },
  { channel: 'shell:preview-clear-cache', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: noArgs },
  { channel: 'shell:preview-capture-screenshot', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY,
    authorize: OWNED, validate: stringArg },
  { channel: 'shell:preview-pick-element', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: stringArg },
  { channel: 'shell:preview-cancel-pick', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: stringArg },
  { channel: 'shell:preview-annotation-theme', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY,
    authorize: OWNED, validate: /** @type {(args: unknown[]) => unknown[]} */ (args) => [asString(args[0]), args[1]] },
  { channel: 'shell:preview-open-pip', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: prependAuth(stringArg) },
  { channel: 'shell:preview-close-pip', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: noArgs },
  { channel: 'shell:preview-start-recording', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY,
    authorize: OWNED, validate: stringArg },
  { channel: 'shell:preview-stop-recording', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY,
    authorize: OWNED, validate: stringArg },
  { channel: 'shell:preview-save-recording', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY,
    authorize: OWNED, validate: /** @type {(args: unknown[]) => unknown[]} */ (args) => [asString(args[0]), args[1]] },
  { channel: 'shell:preview-reveal-artifact', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY,
    authorize: OWNED, validate: stringArg },
  { channel: 'shell:preview-copy-artifact', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY,
    authorize: OWNED, validate: stringArg },
  { channel: 'shell:preview-state', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: stringArg },
  { channel: 'shell:preview-devtools', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: stringArg },
  { channel: 'shell:preview-discover', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: noArgs },
  { channel: 'shell:preview-resize', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: stringObjectPair },
  { channel: 'shell:preview-hide', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: stringArg },
  { channel: 'shell:preview-show', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: stringObjectPair },
  { channel: 'shell:preview-close', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: stringArg },
  { channel: 'shell:preview-workspace-file', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY,
    authorize: OWNED, validate: prependAuth(objectArg) },
  { channel: 'shell:preview-open-file-window', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY,
    authorize: OWNED, validate: prependAuth(objectArg) },
  { channel: 'shell:preview-state-change', kind: 'event', roles: HARNESS_ONLY },
  { channel: 'shell:preview-recording-frame', kind: 'event', roles: HARNESS_ONLY },
  { channel: 'shell:open-preview-url', kind: 'event', roles: HARNESS_ONLY },
  { channel: 'shell:open-workbench-file', kind: 'event', roles: HARNESS_ONLY },

  // --- Keyboard shortcuts (harness-owned per sender) ----------------------------------
  { channel: 'shell:shortcuts-get', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: /** @type {(args: unknown[]) => unknown[]} */ (args) => [args[0], typeof args[1] === 'string' ? args[1] : null] },
  { channel: 'shell:shortcuts-edit', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: requiredObjectAndString },
  { channel: 'shell:shortcuts-recording', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: prependAuth(requiredBoolean) },
  { channel: 'shell:shortcuts-close-window', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY,
    authorize: OWNED, validate: requiredString },
  { channel: 'shell:shortcuts-input', kind: 'event', roles: HARNESS_ONLY },
  { channel: 'shell:shortcuts-changed', kind: 'event', roles: HARNESS_ONLY },

  // --- Browser guest windows (harness-owned per sender) -------------------------------
  { channel: 'shell:browser-acquire', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: prependAuth(requiredWorkspaceId) },
  { channel: 'shell:browser-release', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: prependAuth(requiredString) },
  { channel: 'shell:browser-open-requested', kind: 'event', roles: HARNESS_ONLY },

  // --- File actions, native file drag, device info, and locale (harness-owned) --------
  { channel: 'shell:file-save', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: prependAuth(requiredObject) },
  { channel: 'shell:clipboard-image-read', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: prependAuth(requiredString) },
  { channel: 'shell:file-drag-prepare', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: prependAuth((args) => {
      if (!isPlainObject(args[0])) throw new TypeError('Invalid file drag source');
      if (typeof args[1] !== 'string' || args[1].length === 0 || args[1].length > 128) {
        throw new TypeError('Invalid file preparation identity');
      }
      return [args[0], args[1]];
    }) },
  { channel: 'shell:file-drag-cancel', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: prependAuth(requiredString) },
  { channel: 'shell:file-drag-start', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: prependAuth(requiredString) },
  { channel: 'shell:file-drag-release', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: prependAuth(requiredString) },

  // --- Embedded platform doc (own contents.ipc surface + harness callers) --------------
  // `dsh-platform:bootstrap` rides ipcRenderer.sendSync, which hits ipcMain.on;
  // ownership is re-checked inside platformView.bootstrap itself.
  { channel: 'dsh-platform:bootstrap', kind: 'send', roles: [SURFACES.PLATFORM],
    authorize: OWNED, validate: noArgs },
  { channel: 'dsh-platform:open', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: prependAuth(requiredStringAndObject) },
  { channel: 'dsh-platform:bounds', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: requiredObject },
  { channel: 'dsh-platform:close', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, authorize: OWNED,
    validate: noArgs },
  { channel: 'dsh-platform:locale-changed', kind: 'event', roles: [SURFACES.PLATFORM] },

  // --- Desktop locale sync (harness-owned main frame) ---------------------------------
  { channel: 'dsh-desktop:locale-bootstrap', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY,
    authorize: OWNED, validate: noArgs },
  { channel: 'dsh-desktop:locale-changed', kind: 'send', roles: HARNESS_ONLY,
    authorize: OWNED, validate: prependAuth(stringArg) },

  // --- File preview window ------------------------------------------------------------
  { channel: 'shell:file-preview-state', kind: 'invoke', errorMode: 'nullable', roles: [SURFACES.FILE_PREVIEW],
    authorize: OWNED, validate: noArgs },
  { channel: 'shell:file-preview-open-in-workbench', kind: 'invoke', errorMode: 'result', roles: [SURFACES.FILE_PREVIEW],
    authorize: OWNED, validate: noArgs },
  { channel: 'shell:file-preview-update', kind: 'event', roles: [SURFACES.FILE_PREVIEW] },

  // --- Update dialog (confirmation window) ----------------------------------------------
  { channel: 'dsh-update-dialog:status', kind: 'invoke', errorMode: 'nullable', roles: [SURFACES.UPDATE_DIALOG],
    authorize: OWNED, validate: noArgs },
  { channel: 'dsh-update-dialog:respond', kind: 'invoke', errorMode: 'reject', roles: [SURFACES.UPDATE_DIALOG],
    authorize: OWNED, validate: updateDialogRespondArgs },
  { channel: 'dsh-update-dialog:changed', kind: 'event', roles: [SURFACES.UPDATE_DIALOG] },

  // --- Desktop pet (classic) -------------------------------------------------------------
  { channel: 'shell:pet-state', kind: 'invoke', errorMode: 'reject', roles: [SURFACES.PET], authorize: OWNED,
    validate: noArgs },
  { channel: 'shell:pet-drag-commit', kind: 'invoke', errorMode: 'reject', roles: [SURFACES.PET], authorize: OWNED,
    validate: optionalObject },
  { channel: 'shell:pet-menu', kind: 'invoke', errorMode: 'nullable', roles: [SURFACES.PET], authorize: OWNED,
    validate: noArgs },
  { channel: 'shell:pet-state', kind: 'event', roles: [SURFACES.PET] },

  // --- Live2D pet overlay -------------------------------------------------------------------
  { channel: 'shell:live2d-interactive', kind: 'invoke', errorMode: 'reject', roles: [SURFACES.PET_LIVE2D],
    authorize: OWNED, validate: objectArg },
  { channel: 'shell:live2d-care', kind: 'invoke', errorMode: 'reject', roles: [SURFACES.PET_LIVE2D],
    authorize: OWNED, validate: objectArg },
  { channel: 'shell:live2d-drag-commit', kind: 'invoke', errorMode: 'reject', roles: [SURFACES.PET_LIVE2D],
    authorize: OWNED, validate: objectArg },
  { channel: 'shell:live2d-relocate', kind: 'invoke', errorMode: 'nullable', roles: [SURFACES.PET_LIVE2D],
    authorize: OWNED, validate: noArgs },
  { channel: 'shell:live2d-hide', kind: 'invoke', errorMode: 'nullable', roles: [SURFACES.PET_LIVE2D],
    authorize: OWNED, validate: noArgs },
  { channel: 'shell:live2d-growth', kind: 'invoke', errorMode: 'reject', roles: [SURFACES.PET_LIVE2D],
    authorize: OWNED, validate: noArgs },
  { channel: 'shell:live2d-feed', kind: 'invoke', errorMode: 'reject', roles: [SURFACES.PET_LIVE2D],
    authorize: OWNED, validate: objectArg },
  { channel: 'shell:live2d-settings-get', kind: 'invoke', errorMode: 'reject', roles: [SURFACES.PET_LIVE2D],
    authorize: OWNED, validate: noArgs },
  { channel: 'shell:live2d-roam', kind: 'invoke', errorMode: 'nullable', roles: [SURFACES.PET_LIVE2D],
    authorize: OWNED, validate: objectArg },
  { channel: 'shell:live2d-file-eat', kind: 'invoke', errorMode: 'reject', roles: [SURFACES.PET_LIVE2D],
    authorize: OWNED, validate: objectArg },
  { channel: 'shell:live2d-open-settings', kind: 'invoke', errorMode: 'result', roles: [SURFACES.PET_LIVE2D],
    authorize: OWNED, validate: noArgs },
  { channel: 'shell:live2d-chat', kind: 'invoke', errorMode: 'result', roles: [SURFACES.PET_LIVE2D],
    authorize: OWNED, validate: objectArg },
  { channel: 'shell:live2d-chat-state', kind: 'invoke', errorMode: 'result', roles: [SURFACES.PET_LIVE2D],
    authorize: OWNED, validate: objectArg },
  { channel: 'shell:live2d-chat-select-model', kind: 'invoke', errorMode: 'result', roles: [SURFACES.PET_LIVE2D],
    authorize: OWNED, validate: objectArg },
  { channel: 'shell:live2d-open-whale', kind: 'invoke', errorMode: 'result', roles: [SURFACES.PET_LIVE2D],
    authorize: OWNED, validate: noArgs },
  { channel: 'shell:live2d-chat-focus', kind: 'invoke', errorMode: 'nullable', roles: [SURFACES.PET_LIVE2D],
    authorize: OWNED, validate: objectArg },
  { channel: 'shell:live2d-look', kind: 'invoke', errorMode: 'result', roles: [SURFACES.PET_LIVE2D],
    authorize: OWNED, validate: noArgs },
  { channel: 'shell:live2d-move', kind: 'event', roles: [SURFACES.PET_LIVE2D] },
  { channel: 'shell:live2d-layout', kind: 'event', roles: [SURFACES.PET_LIVE2D] },
  { channel: 'shell:live2d-cursor', kind: 'event', roles: [SURFACES.PET_LIVE2D] },
  { channel: 'shell:live2d-growth', kind: 'event', roles: [SURFACES.PET_LIVE2D] },
  { channel: 'shell:live2d-settings', kind: 'event', roles: [SURFACES.PET_LIVE2D] },
  { channel: 'shell:live2d-dsh', kind: 'event', roles: [SURFACES.PET_LIVE2D] },
  { channel: 'shell:live2d-power', kind: 'event', roles: [SURFACES.PET_LIVE2D] },

  // --- Preview guest protocol (webview contents.ipc / webContents transport) -----------------
  // Main pushes pick/annotation/PiP frames into the preview guest contents;
  // the guest reports the picked element back over its own contents.ipc —
  // neither rides ipcMain nor a shell preload.
  { channel: 'dshd-preview-start-pick', kind: 'event', roles: [SURFACES.PREVIEW_GUEST] },
  { channel: 'dshd-preview-cancel-pick', kind: 'event', roles: [SURFACES.PREVIEW_GUEST] },
  { channel: 'dshd-preview-annotation-captured', kind: 'event', roles: [SURFACES.PREVIEW_GUEST] },
  { channel: 'dshd-preview-annotation-theme', kind: 'event', roles: [SURFACES.PREVIEW_GUEST] },
  { channel: 'dshd-preview-pip-frame', kind: 'event', roles: [SURFACES.PREVIEW_GUEST] },
  { channel: 'dshd-preview-element-picked', kind: 'send', roles: [SURFACES.PREVIEW_GUEST],
    transport: 'webContents' },

  // --- Magpie shell windows (own contents.ipc transport, not registerIpc) ------------------
  { channel: 'magpie:window', kind: 'send', roles: [SURFACES.MAGPIE_SHELL],
    transport: 'webContents' },
  { channel: 'magpie:window-state', kind: 'invoke', errorMode: 'reject', roles: [SURFACES.MAGPIE_SHELL],
    transport: 'webContents' },
  { channel: 'magpie:window-state', kind: 'event', roles: [SURFACES.MAGPIE_SHELL] },
  { channel: 'magpie:shell-meta', kind: 'invoke', errorMode: 'reject', roles: [SURFACES.MAGPIE_SHELL],
    transport: 'webContents' },
  { channel: 'magpie:shell-meta', kind: 'event', roles: [SURFACES.MAGPIE_SHELL] },
  { channel: 'magpie:reload', kind: 'send', roles: [SURFACES.MAGPIE_SHELL],
    transport: 'webContents' },

  // --- Minimized approval popup window ------------------------------------------------------
  { channel: 'shell:approval-popup-state', kind: 'invoke', errorMode: 'reject', roles: [SURFACES.APPROVAL_POPUP],
    authorize: OWNED, validate: noArgs },
  { channel: 'shell:approval-popup-decide', kind: 'invoke', errorMode: 'result', roles: [SURFACES.APPROVAL_POPUP],
    authorize: OWNED, validate: requiredObject },
  { channel: 'shell:approval-popup-select', kind: 'send', roles: [SURFACES.APPROVAL_POPUP],
    authorize: OWNED, validate: requiredObject },
  { channel: 'shell:approval-popup-open-session', kind: 'invoke', errorMode: 'result', roles: [SURFACES.APPROVAL_POPUP],
    authorize: OWNED, validate: requiredObject },
  { channel: 'shell:approval-popup-dismiss', kind: 'send', roles: [SURFACES.APPROVAL_POPUP],
    authorize: OWNED, validate: noArgs },
  { channel: 'shell:approval-popup-changed', kind: 'event', roles: [SURFACES.APPROVAL_POPUP] },

  // --- Wisle Cloud runtime & handoff (harness) ----------------------------------------------
  { channel: 'shell:cloud-get-state', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: noArgs },
  { channel: 'shell:cloud-sync-profile', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: optionalObject },
  { channel: 'shell:cloud-reconnect', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: optionalObject },
  { channel: 'shell:cloud-set-server', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: objectArg },
  { channel: 'shell:cloud-sign-in-oauth', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: optionalObject },
  { channel: 'shell:cloud-cancel-sign-in', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: noArgs },
  { channel: 'shell:cloud-sign-in-password', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: objectArg },
  { channel: 'shell:cloud-sign-out', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: noArgs },
  { channel: 'shell:cloud-confirm-foreign-device', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: objectArg },
  { channel: 'shell:cloud-repair-device', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: objectArg },
  { channel: 'shell:cloud-list-devices', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: optionalObject },
  { channel: 'shell:cloud-revoke-device', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: objectArg },
  { channel: 'shell:cloud-set-trust-mode', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: objectArg },
  { channel: 'shell:cloud-reset-trust', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: optionalObject },
  { channel: 'shell:cloud-grant-standing', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: objectArg },
  { channel: 'shell:cloud-revoke-standing', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: objectArg },
  { channel: 'shell:cloud-credential-sync-list', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: optionalObject },
  { channel: 'shell:cloud-credential-sync-set', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: objectArg },
  { channel: 'shell:cloud-credential-routing-set', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: objectArg },
  { channel: 'shell:cloud-handoff-to-local', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: objectArg },
  { channel: 'shell:cloud-handoff-to-cloud', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: objectArg },
  { channel: 'shell:cloud-auth-providers', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: optionalObject },
  { channel: 'shell:cloud-sign-in-external', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: objectArg },
  { channel: 'shell:cloud-billing-summary', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: optionalObject },
  { channel: 'shell:cloud-subscription-redeem', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: objectArg },
  { channel: 'shell:cloud-space-sandbox-config', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: objectArg },
  { channel: 'shell:cloud-session-export', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: cloudSessionExportPayload },
  { channel: 'shell:cloud-session-import', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: cloudSessionImportPayload },
  { channel: 'shell:cloud-switch-start', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: cloudSessionExportPayload },
  { channel: 'shell:cloud-switch-get', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: objectArg },
  { channel: 'shell:cloud-switch-list-pending', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: optionalObject },
  { channel: 'shell:cloud-linked-servers-list', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: optionalObject },
  { channel: 'shell:cloud-linked-server-create', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: objectArg },
  { channel: 'shell:cloud-linked-server-update', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: objectArg },
  { channel: 'shell:cloud-linked-server-rotate-secret', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: objectArg },
  { channel: 'shell:cloud-linked-server-delete', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: objectArg },
  { channel: 'shell:cloud-linked-server-switch', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: objectArg },
  { channel: 'shell:cloud-share-get', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: noArgs },
  { channel: 'shell:cloud-share-set', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: objectArg },
  { channel: 'shell:cloud-share-status', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: noArgs },
  { channel: 'shell:cloud-share-set-exclusion', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: objectArg },
  { channel: 'shell:cloud-profile-sync-get', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: noArgs },
  { channel: 'shell:cloud-profile-sync-set', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: objectArg },
  { channel: 'shell:cloud-profile-sync-now', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: optionalObject },
  { channel: 'shell:cloud-resolve-workspace-git-remotes', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: optionalObject },
  { channel: 'shell:cloud-state-changed', kind: 'event', roles: HARNESS_ONLY },

  // --- Background desktop (Windows RDP Child Session) ---------------------------------------
  { channel: 'shell:bg-desktop-status', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: noArgs },
  { channel: 'shell:bg-desktop-open-panel', kind: 'invoke', errorMode: 'reject', roles: HARNESS_ONLY, validate: noArgs },
  { channel: 'shell:bg-desktop-command', kind: 'invoke', errorMode: 'result', roles: HARNESS_ONLY,
    validate: requiredObject },
  { channel: 'shell:bg-desktop-state', kind: 'event', roles: HARNESS_ONLY },
  { channel: 'shell:bg-desktop-panel-state', kind: 'invoke', errorMode: 'reject', roles: [SURFACES.BG_DESKTOP_PANEL],
    authorize: OWNED, validate: noArgs },
  { channel: 'shell:bg-desktop-panel-command', kind: 'invoke', errorMode: 'result', roles: [SURFACES.BG_DESKTOP_PANEL],
    authorize: OWNED, validate: requiredObject },
  { channel: 'shell:bg-desktop-panel-close', kind: 'send', roles: [SURFACES.BG_DESKTOP_PANEL],
    authorize: OWNED, validate: noArgs },
  { channel: 'shell:bg-desktop-panel-changed', kind: 'event', roles: [SURFACES.BG_DESKTOP_PANEL] },
]);

module.exports = {
  IPC_CONTRACT,
  IPC_SURFACES: SURFACES,
};
