'use strict';

const net = require('node:net');
const {
  PAGE_HELPERS,
  waitUntil,
  pageEvalHelpers,
  remoteHasError,
  summarizeRemoteQaDetail,
} = require('../../core');
/** @import { QaRecorder, QaWebContents, RemoteQaSnapshot } from '../../core/page-globals' */

/**
 * @typedef {{
 *   pressEscape: (wc: QaWebContents) => Promise<unknown>,
 *   probeRemote: () => Promise<RemoteQaSnapshot>,
 *   setRemote: (patch: Record<string, unknown>) => Promise<RemoteQaSnapshot>,
 * }} RemoteGateHelpers
 * @typedef {{
 *   hasQr: boolean,
 *   kind: string,
 *   hasStatus: boolean,
 *   bareOffer?: boolean,
 *   copy?: boolean,
 *   rotate?: boolean,
 * }} PairingFace
 */

/**
 * @param {RemoteQaSnapshot | null | undefined} snap
 * @returns {string}
 */
function pairingOffer(snap) {
  if (!snap || !Array.isArray(snap.urls)) return '';
  const hit = /** @type {{ pairingUrl?: unknown } | undefined} */ (
    snap.urls.find((row) => Boolean(row && typeof row === 'object' && 'pairingUrl' in row && row.pairingUrl))
  );
  const raw = hit?.pairingUrl || '';
  return typeof raw === 'string' && raw.includes('#offer=') ? raw : '';
}

/**
 * Return whether the current transport is ready for pairing QR display.
 * @param {RemoteQaSnapshot | null | undefined} snap
 * @returns {boolean}
 */
function pairingTransportReady(snap) {
  if (!snap) return false;
  if (snap.mode === 'lan' && snap.lanReady === true) {
    return Boolean(snap.listening);
  }
  return Boolean(snap.relayConnected);
}

/**
 * Pairing chrome follows the live transport state: QR when ready.
 * @param {{ hasQr?: boolean, hasStatus?: boolean } | null | undefined} face
 * @param {boolean} connected
 * @returns {boolean}
 */
function pairingChromeMatchesRelay(face, connected) {
  if (!face) return false;
  if (connected) return Boolean(face.hasQr);
  return !face.hasQr && Boolean(face.hasStatus);
}

/**
 * Copy / rotate ride the same gate as the QR.
 * @param {{ copy?: boolean, rotate?: boolean } | null | undefined} face
 * @param {boolean} connected
 * @param {boolean} clipHostOk
 * @returns {boolean}
 */
function pairingControlsMatchRelay(face, connected, clipHostOk) {
  if (!face) return false;
  if (connected) return Boolean(face.copy && face.rotate && clipHostOk);
  return !face.copy && !face.rotate;
}

/**
 * @param {number} port
 * @returns {Promise<boolean>}
 */
function portOpen(port) {
  const target = Number(port);
  if (!Number.isInteger(target) || target <= 0) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port: target }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

/** @returns {Promise<string>} */
async function readMainClipboard() {
  try {
    const text = await require('electron').clipboard.readText();
    return typeof text === 'string' ? text : '';
  } catch {
    return '';
  }
}

/**
 * Inspect or click the current Remote entry (sidebar fallback or account menu).
 * @param {QaWebContents} wc
 * @param {'open-entry' | 'find-menu' | 'click-menu'} action
 * @returns {Promise<string | boolean>}
 */
function evalRemoteEntryStep(wc, action) {
  return /** @type {Promise<string | boolean>} */ (wc.executeJavaScript(`(() => {
    ${PAGE_HELPERS};
    const action = ${JSON.stringify(action)};
    if (action === 'open-entry') {
      const footer = document.querySelector('[data-dsh-remote-trigger], [data-sidebar-action="remote"]');
      if (footer && dshShown(footer)) { footer.click(); return 'footer'; }
      const account = dshFind('^account menu|^account (?:&|and) settings menu|^账号菜单|^账号与设置菜单')
        || Array.from(document.querySelectorAll('[data-dsh-settings-trigger]')).find(dshShown);
      if (account && typeof account.click === 'function') { account.click(); return 'account'; }
      return '';
    }
    const menu = Array.from(document.querySelectorAll('[role="menu"]')).find(dshShown);
    const remote = menu && dshFind('^remote connection$|^远程连接$', menu);
    if (!remote) return false;
    if (action === 'find-menu') return true;
    if (remote.disabled) return false;
    remote.click();
    return true;
  })()`));
}

/**
 * Check whether the current Remote entry exists without leaving menus open.
 * @param {QaWebContents} wc
 * @param {RemoteGateHelpers} helpers
 * @param {number} [timeoutMs]
 * @returns {Promise<string | null>}
 */
async function probeRemoteTrigger(wc, helpers, timeoutMs = 5_000) {
  const footer = await pageEvalHelpers(wc, ({ dshShown }) => {
    const trigger = document.querySelector('[data-dsh-remote-trigger], [data-sidebar-action="remote"]');
    return trigger && dshShown(trigger) ? 'footer' : '';
  });
  if (footer) return 'footer';
  const entry = await pageEvalHelpers(wc, ({ dshFind }) => {
    const account = dshFind('^account menu|^account (?:&|and) settings menu|^账号菜单|^账号与设置菜单')
      || Array.from(document.querySelectorAll('[data-dsh-settings-trigger]')).find((el) => el.getBoundingClientRect().width > 0);
    if (account instanceof HTMLElement) account.click();
    return Boolean(account);
  });
  if (!entry) return null;
  const menuHit = await waitUntil(() => evalRemoteEntryStep(wc, 'find-menu'), timeoutMs);
  await helpers.pressEscape(wc);
  return menuHit ? 'account-menu' : null;
}

/**
 * Open the Remote pairing dialog from the sidebar fallback or account menu.
 * @param {QaWebContents} wc
 * @param {number} [timeoutMs]
 * @returns {Promise<boolean>}
 */
async function openRemotePopup(wc, timeoutMs = 5_000) {
  const clicked = await evalRemoteEntryStep(wc, 'open-entry');
  if (clicked === 'footer') return true;
  if (clicked !== 'account') return false;
  return Boolean(await waitUntil(() => evalRemoteEntryStep(wc, 'click-menu'), timeoutMs));
}

/**
 * Wait for the Remote pairing popup QR face or status line.
 * @param {QaWebContents} wc
 * @param {{ includeControls?: boolean }} [options]
 * @returns {Promise<PairingFace | null>}
 */
function readPairingFace(wc, { includeControls = false } = {}) {
  return waitUntil(() => pageEvalHelpers(wc, ({ dshShown }) => {
    const root = document.querySelector('[data-dsh-remote-panel], [role="dialog"]') || document.body;
    const mark = root.querySelector('[data-dsh-remote-qr] img, [data-dsh-remote-qr] svg');
    const status = root.querySelector('[data-dsh-remote-status]');
    if (!mark && !status) return null;
    const copy = root.querySelector('[data-dsh-remote-copy-link]');
    const rotate = root.querySelector('[data-dsh-remote-rotate]');
    const text = root instanceof HTMLElement ? root.innerText || '' : '';
    return {
      hasQr: Boolean(mark),
      kind: mark ? mark.tagName.toLowerCase() : '',
      hasStatus: Boolean(status),
      bareOffer: text.includes('#offer='),
      copy: Boolean(copy && dshShown(copy)),
      rotate: Boolean(rotate && dshShown(rotate)),
    };
  }), 8_000).then((face) => (includeControls || !face ? face : {
    hasQr: face.hasQr,
    kind: face.kind,
    hasStatus: face.hasStatus,
  }));
}

/**
 * Open the pairing popup and inspect its QR face against live transport state.
 * @param {QaWebContents} wc
 * @param {RemoteGateHelpers} helpers
 * @param {RemoteQaSnapshot | null} fallbackSnap
 * @param {{ includeControls?: boolean }} [options]
 */
async function probeRemotePopupQr(wc, helpers, fallbackSnap, { includeControls = false } = {}) {
  const opened = await openRemotePopup(wc);
  const face = opened ? await readPairingFace(wc, { includeControls }) : null;
  const live = await helpers.probeRemote().catch(() => fallbackSnap);
  const connected = pairingTransportReady(live);
  const qrOk = pairingChromeMatchesRelay(face, connected);
  const relayConnected = Boolean(live && live.relayConnected);
  const detail = !opened
    ? 'remote trigger failed to open popup'
    : face
      ? `${JSON.stringify(face)}; transportReady=${connected}; relayConnected=${relayConnected}`
      : 'popup opened but no [data-dsh-remote-qr] face or status';
  return { opened, face, connected, qrOk, detail };
}

/**
 * Verify clipboard offer URL has `#offer=` and matches the expected pairing host (or is non-loopback when omitted).
 * @param {string} clipboard
 * @param {string} [expectedOffer]
 * @returns {boolean}
 */
function clipboardOfferMatchesExpectedHost(clipboard, expectedOffer = '') {
  if (typeof clipboard !== 'string' || !clipboard.includes('#offer=')) return false;
  let clipHost = '';
  try {
    clipHost = new URL(clipboard).hostname;
  } catch {
    return false;
  }
  if (!clipHost) return false;
  let expectedHost = '';
  if (expectedOffer) {
    try {
      expectedHost = new URL(expectedOffer).hostname;
    } catch {
      expectedHost = '';
    }
  }
  if (expectedHost) {
    const loopbackHosts = ['127.0.0.1', 'localhost', '::1'];
    if (!loopbackHosts.includes(expectedHost) && loopbackHosts.includes(clipHost)) return false;
    return clipHost === expectedHost;
  }
  return !['127.0.0.1', 'localhost', '::1'].includes(clipHost);
}

/**
 * Read redacted clipboard offer status without exposing secret fragments.
 * @param {string} [expectedOffer]
 * @returns {Promise<{ ok: boolean, clipLen: number, clipHost: string, hasOffer: boolean }>}
 */
async function readClipboardOfferStatus(expectedOffer = '') {
  const clipboard = await readMainClipboard();
  const hasOffer = clipboard.includes('#offer=');
  let clipHost = '';
  try {
    clipHost = clipboard ? new URL(clipboard).hostname : '';
  } catch {
    clipHost = '';
  }
  const ok = clipboardOfferMatchesExpectedHost(clipboard, expectedOffer);
  return { ok, clipLen: clipboard.length, clipHost, hasOffer };
}

/**
 * Click the copy-link button via real pointer activation and inspect clipboard status.
 * @param {QaWebContents} wc
 * @param {string} [expectedOffer]
 * @returns {Promise<{ ok: boolean, detail: string }>}
 */
async function clipboardHasPublicOffer(wc, expectedOffer = '') {
  try {
    require('electron').clipboard.clear();
  } catch {
    // Ignore clipboard clear errors in restricted environments.
  }
  if (typeof wc.focus === 'function') wc.focus();
  const btn = await pageEvalHelpers(wc, () => {
    const copy = document.querySelector('[data-dsh-remote-copy-link]');
    if (!(copy instanceof HTMLElement)) return null;
    const r = copy.getBoundingClientRect();
    return {
      disabled: copy instanceof HTMLButtonElement ? copy.disabled : copy.getAttribute('aria-disabled') === 'true',
      x: r.left + r.width / 2,
      y: r.top + r.height / 2,
    };
  });
  if (btn && !btn.disabled && wc.debugger && wc.debugger.isAttached()) {
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: btn.x, y: btn.y });
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: btn.x, y: btn.y, button: 'left', clickCount: 1 });
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: btn.x, y: btn.y, button: 'left', clickCount: 1 });
  } else {
    await wc.executeJavaScript(`(() => {
      const copy = document.querySelector('[data-dsh-remote-copy-link]');
      if (copy instanceof HTMLElement) copy.click();
      return Boolean(copy);
    })()`, true);
  }
  const matched = await waitUntil(async () => {
    const st = await readClipboardOfferStatus(expectedOffer);
    return st.ok ? st : null;
  }, 2_500, 100);
  const finalStatus = matched || (await readClipboardOfferStatus(expectedOffer));
  const copyDisabled = btn ? btn.disabled : null;
  return {
    ok: finalStatus.ok,
    detail: `copyDisabled=${copyDisabled}; clipLen=${finalStatus.clipLen}; clipHost=${finalStatus.clipHost}; hasOffer=${finalStatus.hasOffer}`,
  };
}

/**
 * Record parked-mode assertions when Remote is disabled at build time.
 * @param {RemoteQaSnapshot | null} snap
 * @param {string | null} footer
 * @param {QaRecorder} rec
 */
function runParkedRemoteCases(snap, footer, rec) {
  rec(
    'parked.unavailable',
    Boolean(snap && snap.available === false && snap.enabled === false),
    summarizeRemoteQaDetail(snap),
  );
  rec(
    'parked.notListening',
    snap != null && snap.listening !== true,
    snap ? `listening=${snap.listening}` : 'no snapshot',
  );
  rec('parked.noFooter', footer == null, footer || 'no remote trigger');
}

/**
 * Record TC-NEG-001 default-off checks and return the probed default port.
 * @param {string | null} footer
 * @param {RemoteQaSnapshot | null} snap
 * @param {QaRecorder} rec
 * @returns {Promise<number>}
 */
async function recordDefaultOffChecks(footer, snap, rec) {
  rec('neg.available', Boolean(snap && snap.available === true && !remoteHasError(snap)), summarizeRemoteQaDetail(snap));
  rec('neg.notEnabled', snap != null && snap.enabled !== true && !remoteHasError(snap), snap ? `enabled=${snap.enabled}` : 'no snapshot');

  const defaultPort = Number(snap && snap.port) || 3180;
  const listeningBefore = snap != null && snap.listening === true;
  const portBefore = await portOpen(defaultPort);
  rec(
    'neg.notListening',
    snap != null && !listeningBefore && !portBefore && !remoteHasError(snap),
    `listening=${snap && snap.listening}; portOpen=${portBefore}`,
  );
  rec('neg.footerPresent', footer != null, footer || 'no remote footer');
  return defaultPort;
}

/**
 * Run default-off (TC-NEG-001) and enable/disable (TC-REM-001) checks.
 * @param {QaWebContents} wc
 * @param {RemoteGateHelpers} helpers
 * @param {string | null} footer
 * @param {RemoteQaSnapshot | null} snap
 * @param {QaRecorder} rec
 */
async function runNegAndRemCases(wc, helpers, footer, snap, rec) {
  const defaultPort = await recordDefaultOffChecks(footer, snap, rec);

  /** @type {RemoteQaSnapshot | null} */
  let enabled = await helpers.setRemote({ remoteEnabled: true, remoteMode: 'lan' })
    .catch((error) => ({ error: String(error) }));
  enabled = await waitUntil(async () => {
    const next = await helpers.probeRemote();
    return next && next.listening === true ? next : null;
  }, 15_000) || enabled;

  const offer = pairingOffer(enabled);
  const portAfter = await portOpen(Number(enabled && enabled.port) || defaultPort);
  const listeningOk = Boolean(
    enabled && enabled.available === true && enabled.enabled === true && enabled.listening === true && portAfter && !remoteHasError(enabled),
  );
  rec('rem.enabledListening', listeningOk, `${summarizeRemoteQaDetail(enabled)}; portOpen=${portAfter}`);
  rec('rem.pairingOffer', Boolean(offer), offer ? 'pairingUrl has #offer= (not fetched)' : 'no pairingUrl with #offer=');

  let qrDetail = 'remote trigger missing';
  let qrOk = false;
  if (footer) {
    const popup = await probeRemotePopupQr(wc, helpers, enabled);
    qrOk = popup.qrOk;
    qrDetail = popup.detail;
    await helpers.pressEscape(wc);
  }
  rec('rem.qrVisible', qrOk, qrDetail);

  /** @type {RemoteQaSnapshot | null} */
  let disabled = await helpers.setRemote({ remoteEnabled: false })
    .catch((error) => ({ error: String(error) }));
  disabled = await waitUntil(async () => {
    const next = await helpers.probeRemote();
    return next && next.listening !== true ? next : null;
  }, 15_000) || disabled;
  const portStopped = !(await portOpen(Number(disabled && disabled.port) || defaultPort));
  const stoppedOk = Boolean(
    disabled != null && disabled.enabled !== true && disabled.listening !== true && portStopped && !remoteHasError(disabled),
  );
  rec('rem.disabledStopped', stoppedOk, `${summarizeRemoteQaDetail(disabled)}; portClosed=${portStopped}`);
}

/**
 * Run preset-on cold Remote verification steps.
 * @param {QaWebContents} wc
 * @param {RemoteGateHelpers} helpers
 * @param {string | null} footer
 * @param {RemoteQaSnapshot | null} snap
 * @param {QaRecorder} rec
 */
async function runColdRemoteCases(wc, helpers, footer, snap, rec) {
  const cold = await waitUntil(async () => {
    const next = await helpers.probeRemote();
    return next && next.listening === true && pairingOffer(next) && !remoteHasError(next) ? next : null;
  }, 20_000) || snap;

  if (!footer) {
    rec('cold.openShowsQr', false, 'remote trigger missing');
    rec('cold.noBareOfferText', false, 'remote trigger missing');
    rec('cold.copyAndRotateControls', false, 'remote trigger missing');
    return;
  }
  const { face, connected, qrOk, detail } = await probeRemotePopupQr(wc, helpers, cold, { includeControls: true });
  const bareOffer = Boolean(!face || face.bareOffer);
  const copyOk = Boolean(face && face.copy);
  const rotateOk = Boolean(face && face.rotate);
  const offer = pairingOffer(cold);
  const clipResult = copyOk ? await clipboardHasPublicOffer(wc, offer) : { ok: false, detail: 'copyNotShown' };
  await helpers.pressEscape(wc);
  rec('cold.openShowsQr', qrOk && Boolean(offer) && !remoteHasError(cold), detail);
  rec(
    'cold.noBareOfferText',
    Boolean(face) && !bareOffer,
    bareOffer ? 'popup text still dumps #offer=' : 'no bare #offer= in popup text',
  );
  rec(
    'cold.copyAndRotateControls',
    pairingControlsMatchRelay(face, connected, clipResult.ok),
    `copy=${copyOk}; rotate=${rotateOk}; clipboardOffer=${clipResult.ok}; ${clipResult.detail}; relayConnected=${connected}`,
  );
}

module.exports = {
  pairingOffer,
  pairingTransportReady,
  pairingChromeMatchesRelay,
  pairingControlsMatchRelay,
  clipboardOfferMatchesExpectedHost,
  probeRemoteTrigger,
  runParkedRemoteCases,
  runNegAndRemCases,
  runColdRemoteCases,
};
