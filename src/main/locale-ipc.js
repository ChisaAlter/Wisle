'use strict';

/**
 * Bidirectional __DSH_LOCALE__ IPC handlers for the harness main frame.
 * Mirrors upstream apps/desktop/src/main.ts localeBootstrap / localeChanged
 * while enforcing Wisle's IPC contract and harness frame/origin checks.
 */

const { createRegisterIpc } = require('./ipc-register');

const LOCALE_IPC = Object.freeze({
  bootstrap: 'dsh-desktop:locale-bootstrap',
  changed: 'dsh-desktop:locale-changed',
});

/**
 * @param {unknown} frameUrl
 * @param {unknown} expectedOrigin
 * @returns {boolean}
 */
function matchesOrigin(frameUrl, expectedOrigin) {
  if (typeof expectedOrigin !== 'string' || expectedOrigin.trim() === '') return false;
  if (typeof frameUrl !== 'string' || frameUrl.trim() === '') return false;
  try {
    const actual = new URL(frameUrl).origin;
    const expected = new URL(expectedOrigin).origin;
    return actual !== 'null' && actual === expected;
  } catch {
    return false;
  }
}

/**
 * @param {{
 *   ipcMain: any,
 *   getHarnessView: () => any,
 *   getHarnessOrigin: () => string,
 *   getSystemLanguages: () => string[],
 *   readLocalePreference: () => Promise<string | null | undefined>,
 *   onLocaleChanged: (locale: string) => void,
 * }} deps
 */
function registerLocaleIpc({
  ipcMain,
  getHarnessView,
  getHarnessOrigin,
  getSystemLanguages,
  readLocalePreference,
  onLocaleChanged,
}) {
  const isOwnedHarnessMainFrame = (/** @type {any} */ event) => {
    const view = getHarnessView();
    return Boolean(
      view
      && view.webContents
      && !view.webContents.isDestroyed?.()
      && event.sender === view.webContents
      && event.senderFrame === view.webContents.mainFrame
      && matchesOrigin(event.senderFrame?.url, getHarnessOrigin()),
    );
  };

  const registerChannel = createRegisterIpc(ipcMain);

  registerChannel({
    channel: LOCALE_IPC.bootstrap,
    authorize: (/** @type {any} */ event) => {
      if (!isOwnedHarnessMainFrame(event)) {
        throw new Error('dshd locale: rejected locale request from an unowned frame');
      }
      return true;
    },
    handler: async () => {
      const rawLanguages = getSystemLanguages();
      const languages = Array.isArray(rawLanguages)
        ? rawLanguages.filter((item) => typeof item === 'string' && item.trim() !== '')
        : [];
      let preference = null;
      try {
        const value = await readLocalePreference();
        preference = typeof value === 'string' && value.trim() !== '' ? value : null;
      } catch {
        preference = null;
      }
      return { languages, preference };
    },
  });

  registerChannel({
    channel: LOCALE_IPC.changed,
    // Silent-ignore contract: unauthorized senders are dropped without throwing.
    authorize: isOwnedHarnessMainFrame,
    handler: (/** @type {any} */ _event, /** @type {boolean} */ owned, /** @type {string | undefined} */ next) => {
      if (!owned || typeof next !== 'string') return;
      onLocaleChanged(next);
    },
  });
}

module.exports = { LOCALE_IPC, registerLocaleIpc };
