'use strict';

const { installFileActions } = require('./file-actions');
const { createWorkspaceDragResourceResolver, installDesktopFileDrag } = require('./file-drag');
const { createCachedWorkspaceAuthority } = require('./workspace-authority');
const { installDeviceInfoIpc } = require('./device-info');

/**
 * Installs the upstream desktop product bridges: native file save / clipboard
 * image read, native OS file drag-out, and feedback device info.
 *
 * @param {object} opts
 * @param {any} opts.ipcMain
 * @param {any} opts.app
 * @param {any} opts.session
 * @param {() => any} opts.getView
 * @param {() => string} opts.getOrigin
 * @param {() => any} opts.getWindow
 * @returns {() => Promise<void>} async disposer for file-drag temp artifacts
 */
function installDesktopProductBridges({
  ipcMain,
  app,
  session,
  getView,
  getOrigin,
  getWindow,
}) {
  installFileActions({
    ipcMain,
    app,
    session,
    getView,
    getOrigin,
    getWindow,
  });
  const dragWorkspaceAuthority = createCachedWorkspaceAuthority();
  const disposeFileDrag = installDesktopFileDrag({
    ipcMain,
    app,
    getView,
    getOrigin,
    resolveResource: createWorkspaceDragResourceResolver({
      getWorkspaceAuthority: () => dragWorkspaceAuthority.get(),
    }),
  });
  installDeviceInfoIpc({
    ipcMain,
    getView,
    getOrigin,
  });
  return disposeFileDrag;
}

/**
 * Bind browser guests to the current and future harness views.
 * @param {object} opts
 * @param {() => any} opts.getBrowserGuests
 * @param {() => any} opts.getShortcutService
 * @param {(event: any, fn: (view: any, win: any) => void) => any} opts.onHarnessViewEvent
 * @param {() => any} opts.getHarnessView
 * @param {() => any} opts.getMainWindow
 */
function subscribeBrowserGuests({
  getBrowserGuests,
  getShortcutService,
  onHarnessViewEvent,
  getHarnessView,
  getMainWindow,
}) {
  const bind = (/** @type {any} */ view, /** @type {any} */ win) => {
    getBrowserGuests()?.bind(
      view.webContents,
      win,
      (/** @type {any} */ guest, /** @type {any} */ name) => getShortcutService()?.attachGuest(guest, name),
    );
  };
  onHarnessViewEvent('created', bind);
  const existingView = getHarnessView();
  if (existingView) bind(existingView, getMainWindow());
}

module.exports = { installDesktopProductBridges, subscribeBrowserGuests };
