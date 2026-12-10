const {
  isLocalAppNavigationUrl,
  isLauncherNavigationUrl,
  isSameOriginLoopbackUrl,
} = require('./local-url');

const { IPC_ROLES } = require('../shared/ipc-roles');

/**
 * ipcMain 事件的结构化最低形态：sender 为 WebContents，senderFrame 为顶层
 * Frame（带 url 属性）。Electron 事件对象满足该形状；测试注入的同形替身
 * 也满足。
 * @typedef {Object} IpcEventLike
 * @property {{ isDestroyed?(): boolean, mainFrame?: { url?: unknown } }} [sender]
 * @property {{ url?: unknown }} [senderFrame]
 */

/**
 * @typedef {Object} IpcSenderOptions
 * @property {{ boot?: unknown, harness?: unknown, harnessOrigin?: unknown, launcher?: unknown }} [surfaces]
 * @property {(url: unknown) => boolean} [isBootUrl]
 * @property {(url: unknown, expected: unknown) => boolean} [isHarnessUrl]
 * @property {(url: unknown) => boolean} [isLauncherUrl]
 */

function defaultSurfaces() {
  const {
    getMainWindow,
    getHarnessWebContents,
    getHarnessOrigin,
    getLauncherWindow,
  } = require('./window');
  const mainWindow = getMainWindow();
  const launcherWindow = getLauncherWindow();
  return {
    boot: mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null,
    harness: getHarnessWebContents(mainWindow),
    harnessOrigin: getHarnessOrigin(),
    launcher: launcherWindow && !launcherWindow.isDestroyed() ? launcherWindow.webContents : null,
  };
}

/**
 * @param {IpcEventLike | null | undefined} event
 * @param {IpcSenderOptions} [options]
 * @returns {string | null}
 */
function ipcSenderRole(event, options = {}) {
  const sender = event?.sender;
  const frame = event?.senderFrame;
  if (
    !sender
    || (typeof sender.isDestroyed === 'function' && sender.isDestroyed())
    || !frame
    || frame !== sender.mainFrame
    || typeof frame.url !== 'string'
  ) {
    return null;
  }

  const surfaces = options.surfaces || defaultSurfaces();
  const bootUrl = options.isBootUrl || isLocalAppNavigationUrl;
  const harnessUrl = options.isHarnessUrl || isSameOriginLoopbackUrl;
  const launcherUrl = options.isLauncherUrl || isLauncherNavigationUrl;

  if (sender === surfaces.boot && bootUrl(frame.url)) {
    return IPC_ROLES.BOOT;
  }
  if (sender === surfaces.harness && harnessUrl(frame.url, surfaces.harnessOrigin)) {
    return IPC_ROLES.HARNESS;
  }
  if (sender === surfaces.launcher && launcherUrl(frame.url)) {
    return IPC_ROLES.LAUNCHER;
  }
  return null;
}

const EMPTY_ROLE_SET = new Set();
/** @type {Map<string, Set<string>>} */
const SINGLE_ROLE_SETS = new Map(/** @type {Array<[string, Set<string>]>} */ ([
  [IPC_ROLES.BOOT, new Set([IPC_ROLES.BOOT])],
  [IPC_ROLES.HARNESS, new Set([IPC_ROLES.HARNESS])],
  [IPC_ROLES.LAUNCHER, new Set([IPC_ROLES.LAUNCHER])],
]));
/** @type {WeakMap<readonly string[], Set<string>>} */
const FROZEN_ROLE_SET_CACHE = new WeakMap();

/**
 * Resolve a reusable or prebuilt allowed-role Set without allocating per call
 * for empty sets, single standard roles, existing Sets, or frozen role lists.
 * @param {Iterable<string> | Set<string> | null | undefined} allowedRoles
 * @returns {Set<string>}
 */
function resolveAllowedRoleSet(allowedRoles) {
  if (!allowedRoles) return EMPTY_ROLE_SET;
  if (allowedRoles instanceof Set) return allowedRoles;
  if (Array.isArray(allowedRoles)) {
    if (allowedRoles.length === 0) return EMPTY_ROLE_SET;
    if (allowedRoles.length === 1) {
      const prebuilt = SINGLE_ROLE_SETS.get(allowedRoles[0]);
      if (prebuilt) return prebuilt;
    }
    if (Object.isFrozen(allowedRoles)) {
      let cached = FROZEN_ROLE_SET_CACHE.get(allowedRoles);
      if (!cached) {
        cached = new Set(allowedRoles);
        FROZEN_ROLE_SET_CACHE.set(allowedRoles, cached);
      }
      return cached;
    }
  }
  return new Set(allowedRoles);
}

/**
 * Check role membership without allocating temporary Set objects on hot IPC paths.
 * @param {Iterable<string> | Set<string> | null | undefined} allowedRoles
 * @param {string | null} role
 * @returns {boolean}
 */
function isRoleAllowed(allowedRoles, role) {
  if (!role || !allowedRoles) return false;
  if (allowedRoles instanceof Set) return allowedRoles.has(role);
  if (Array.isArray(allowedRoles)) {
    if (allowedRoles.length === 0) return false;
    if (allowedRoles.length === 1) return allowedRoles[0] === role;
    if (Object.isFrozen(allowedRoles)) {
      return resolveAllowedRoleSet(allowedRoles).has(role);
    }
    return allowedRoles.includes(role);
  }
  return resolveAllowedRoleSet(allowedRoles).has(role);
}

/**
 * @param {IpcEventLike | null | undefined} event
 * @param {Iterable<string> | Set<string> | null | undefined} allowedRoles
 * @param {IpcSenderOptions} [options]
 * @returns {string}
 */
function assertIpcSender(event, allowedRoles, options) {
  const role = ipcSenderRole(event, options);
  if (!isRoleAllowed(allowedRoles, role)) {
    throw Object.assign(new Error('Unauthorized IPC sender'), { code: 'ERR_DSH_IPC_SENDER' });
  }
  return /** @type {string} */ (role);
}

/**
 * @typedef {Object} WindowLike
 * @property {() => boolean} [isDestroyed]
 * @property {{ isDestroyed?(): boolean, mainFrame?: { url?: unknown } } | null} [webContents]
 */

/**
 * Strictly verify that an IPC event came from the live mainFrame of `targetWindow`
 * and that the frame URL satisfies `isAllowedUrl`. Never falls back to
 * `event.sender.getURL()` or `sender.mainFrame`.
 * @param {IpcEventLike | null | undefined} event
 * @param {WindowLike | null | undefined} targetWindow
 * @param {(url: string) => boolean} isAllowedUrl
 * @returns {boolean}
 */
function isWindowMainFrameSender(event, targetWindow, isAllowedUrl) {
  if (!targetWindow || (typeof targetWindow.isDestroyed === 'function' && targetWindow.isDestroyed())) {
    return false;
  }
  const contents = targetWindow.webContents;
  if (!contents || (typeof contents.isDestroyed === 'function' && contents.isDestroyed())) {
    return false;
  }
  const sender = event?.sender;
  const frame = event?.senderFrame;
  if (
    !sender
    || sender !== contents
    || !frame
    || !contents.mainFrame
    || frame !== contents.mainFrame
    || typeof frame.url !== 'string'
    || typeof isAllowedUrl !== 'function'
  ) {
    return false;
  }
  return Boolean(isAllowedUrl(frame.url));
}

/**
 * @param {IpcEventLike | null | undefined} event
 * @param {WindowLike | null | undefined} targetWindow
 * @param {(url: string) => boolean} isAllowedUrl
 * @returns {true}
 */
function assertWindowMainFrameSender(event, targetWindow, isAllowedUrl) {
  if (!isWindowMainFrameSender(event, targetWindow, isAllowedUrl)) {
    throw Object.assign(new Error('Unauthorized IPC sender'), { code: 'ERR_DSH_IPC_SENDER' });
  }
  return true;
}

module.exports = {
  ipcSenderRole,
  assertIpcSender,
  resolveAllowedRoleSet,
  isWindowMainFrameSender,
  assertWindowMainFrameSender,
};
