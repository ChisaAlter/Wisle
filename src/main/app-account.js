'use strict';

const { app, nativeTheme } = require('electron');
const { currentVersion } = require('./update');

/**
 * Desktop account integration extracted from index.js (#439 P3-4). Optional
 * and never owns workspace entry: the welcome backend connects lazily on the
 * first Harness target, the account watch only refreshes embedded Platform
 * identity, and pending initializations deduplicate. `platformView` /
 * `platformSessionRefresh` stay on the shared shell state because the
 * whenReady phase constructs them. Behavior unchanged.
 *
 * @param {object} deps
 * @param {import('./app-shell-state').ShellState} deps.state
 * @param {{ sessionCookie: string }} deps.dsh
 * @param {() => void} [deps.showForeground]
 */
function createDesktopAccount({ state, dsh, showForeground }) {
  // Desktop account integration is optional and never owns workspace entry.
  /** @type {any} */
  let welcomeBackend;
  /** @type {any} */
  let welcomeLocale;
  /** @type {any} */
  let openedAttempt;
  /** @type {any} */
  let returnedAttempt;
  /** @type {any} */
  let previousAccountStatus;
  /** @type {(() => void)|undefined} */
  let stopAccount;
  /** @type {Promise<void>|undefined} */
  let initializingDesktopAccount;

  /**
   * @param {string} authorizeUrl
   */
  function platformLoginUrl(authorizeUrl) {
    const url = new URL(authorizeUrl);
    url.searchParams.set('theme', nativeTheme.shouldUseDarkColors ? 'dark' : 'light');
    return url.href;
  }

  function welcomeClientMetadata() {
    const { getActiveDesktopLocale } = require('./desktop-locale-state');
    return {
      version: currentVersion(),
      locale: welcomeLocale?.id ?? getActiveDesktopLocale().id,
      timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
    };
  }

  function startAccountWatch() {
    stopAccount?.();
    if (welcomeBackend === undefined) return;
    stopAccount = welcomeBackend.account.watch((/** @type {any} */ accountState) => {
      if (state.quitting) return;
      // Keep embedded Platform identity current without hiding the workspace.
      if (accountState.status !== previousAccountStatus) void state.platformSessionRefresh?.();
      const attempt = accountState.attempt;
      if (attempt?.phase === 'waiting-browser' && attempt.authorizeUrl !== undefined && openedAttempt !== attempt.id) {
        openedAttempt = attempt.id;
        void require('./open-external').openExternalHttp(platformLoginUrl(attempt.authorizeUrl)).catch(() => undefined);
      }
      if (
        attempt?.id !== undefined
        && (attempt.phase === 'succeeded' || attempt.phase === 'failed' || attempt.phase === 'expired')
        && openedAttempt === attempt.id
        && returnedAttempt !== attempt.id
      ) {
        returnedAttempt = attempt.id;
        showForeground?.();
      }
      previousAccountStatus = accountState.status;
    }, () => {
      // The stream reconnects; transport failures never redirect the workspace.
    }, () => {
      if (!state.quitting) void state.platformSessionRefresh?.();
    });
  }

  /**
   * @param {string} targetUrl
   */
  async function initializeDesktopAccount(targetUrl) {
    if (state.quitting || welcomeBackend !== undefined) return;
    if (initializingDesktopAccount) return initializingDesktopAccount;
    initializingDesktopAccount = (async () => {
      try {
        const { connectWelcome } = require('./welcome-backend');
        const { resolveDesktopStartupLocale } = require('./desktop-locale');
        const { readSystemLanguages, setActiveDesktopLocale } = require('./desktop-locale-state');
        welcomeBackend = await connectWelcome(new URL(targetUrl).origin, () => dsh.sessionCookie);
        if (state.quitting) return;
        let localePreference = null;
        try {
          if (typeof welcomeBackend.readStartupPreferences === 'function') {
            const preferences = await welcomeBackend.readStartupPreferences();
            localePreference = preferences?.localePreference ?? null;
            const themePreference = preferences?.themePreference;
            if (themePreference === 'light' || themePreference === 'dark' || themePreference === 'system') {
              nativeTheme.themeSource = themePreference;
            }
          } else {
            localePreference = await welcomeBackend.readLocalePreference();
          }
          if (state.quitting) return;
          const languages = readSystemLanguages(app);
          welcomeLocale = resolveDesktopStartupLocale(localePreference, languages);
          if (typeof localePreference === 'string' && localePreference.trim() !== '') {
            let userData;
            try { userData = app.getPath?.('userData'); } catch { userData = undefined; }
            const { changed } = setActiveDesktopLocale(welcomeLocale.id, { userData });
            if (changed) state.onLocaleChanged?.();
          }
        } catch (error) {
          console.warn('dshd account: startup preferences failed', error);
        }
        if (state.quitting) return;
        startAccountWatch();
      } catch (error) {
        console.warn('dshd account: initialization failed', error);
      }
    })().finally(() => { initializingDesktopAccount = undefined; });
    return initializingDesktopAccount;
  }

  /**
   * Read the saved Web UI locale preference from the connected welcome backend,
   * waiting for any in-flight initialization or connecting lazily if needed.
   * @param {string} [origin]
   * @returns {Promise<string | null>}
   */
  async function readLocalePreference(origin) {
    if (initializingDesktopAccount) {
      await initializingDesktopAccount;
    }
    if (welcomeBackend === undefined && typeof origin === 'string' && origin.trim() !== '') {
      await initializeDesktopAccount(origin);
    }
    if (welcomeBackend === undefined || typeof welcomeBackend.readLocalePreference !== 'function') {
      return null;
    }
    const preference = await welcomeBackend.readLocalePreference();
    return typeof preference === 'string' && preference.trim() !== '' ? preference : null;
  }

  /**
   * The whenReady phase reads the negotiated locale for the PlatformView
   * session parameter.
   * @returns {string}
   */
  function getWelcomeLocaleId() {
    const { getActiveDesktopLocale } = require('./desktop-locale-state');
    return getActiveDesktopLocale().id;
  }

  return {
    welcomeClientMetadata,
    initializeDesktopAccount,
    readLocalePreference,
    getWelcomeLocaleId,
  };
}

module.exports = { createDesktopAccount };
