'use strict';

const { BrowserWindow } = require('electron');
const { getMainWindow, getLauncherWindow, getHarnessWebContents } = require('./window');
const { setUpdateStateSink } = require('./update');

function harnessWebContentsList() {
  const targets = new Set();
  const primary = getHarnessWebContents(getMainWindow());
  if (primary) targets.add(primary);
  for (const win of BrowserWindow.getAllWindows()) {
    const wc = getHarnessWebContents(win);
    if (wc) targets.add(wc);
  }
  return targets;
}

/** @param {any} updateCenter */
function channelWiringFor(updateCenter) {
  if (!updateCenter) return {};
  return {
    initialChannelState: updateCenter.channelState(),
    onSetChannel: (/** @type {'stable' | 'nightly'} */ channel) => updateCenter.setChannel(channel),
  };
}

/**
 * Wire the update-center channel bridge, IPC, tray/attention notifications,
 * and fallback update-state sink during `app.whenReady()`.
 *
 * @param {{
 *   ipcMain: any,
 *   updatesState: ReturnType<typeof import('./updates-state').createUpdatesState>,
 *   updateCenter: any,
 *   updateCenterWindow: any,
 *   updateReadyAttention: any,
 *   openUpdateCenter: (parent?: any) => void,
 *   refreshTrayMenu: () => void,
 * }} deps
 */
function wireUpdatesCenter({
  ipcMain,
  updatesState,
  updateCenter,
  updateCenterWindow,
  updateReadyAttention,
  openUpdateCenter,
  refreshTrayMenu,
}) {
  if (updateCenter) {
    updateCenter.subscribeChannel((/** @type {any} */ nextChannelState) => {
      updatesState.presentChannel(nextChannelState);
      updatesState.broadcastChannel(harnessWebContentsList());
    });
    let lastPhase = '';
    const { registerUpdateCenterIpc } = require('./update-center/ipc');
    const { ipcSenderRole } = require('./ipc-authorization');
    registerUpdateCenterIpc({
      ipcMain,
      center: updateCenter,
      centerWindow: updateCenterWindow,
      releaseNotes: require('../shared/release-notes'),
      authorize: (/** @type {any} */ event) => ipcSenderRole(event),
      parentFor: (/** @type {any} */ role) => (role === 'launcher' ? getLauncherWindow() : getMainWindow()) || getLauncherWindow(),
      surfaces: () => [getLauncherWindow()?.webContents, getHarnessWebContents(getMainWindow())],
      onPresentation: (/** @type {any} */ presentation) => {
        updatesState.present(presentation);
        const wc = getHarnessWebContents(getMainWindow());
        if (wc) updatesState.broadcast([wc]);
        const phase = updateCenter.snapshot().phase;
        if (phase !== lastPhase) {
          refreshTrayMenu();
          // A finished background download is announced once; an open
          // update center already shows it.
          const anchor = getMainWindow() || getLauncherWindow();
          if (phase === 'ready' && lastPhase && !updateCenterWindow.webContents && anchor && !anchor.isDestroyed()) {
            updateReadyAttention.ready(String(presentation.version || 'update'), anchor, null, () => openUpdateCenter());
          }
          lastPhase = phase;
        }
      },
    });
    updateCenter.start();
  } else {
    setUpdateStateSink((/** @type {any} */ updateState) => {
      updatesState.publish(updateState);
      const wc = getHarnessWebContents(getMainWindow());
      if (wc) updatesState.broadcast([wc]);
    });
  }
}

module.exports = { channelWiringFor, wireUpdatesCenter };
