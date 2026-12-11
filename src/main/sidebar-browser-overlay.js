'use strict';

/**
 * Desktop-managed `--patch` overlay that enables the shipped
 * `ui-sidebar-browser` row under the `web` profile so right-sidebar HTTP(S)
 * browser tabs mount and bind webview leases through `BrowserGuests`.
 * Follows the same `--patch` overlay pattern as `office-runtime.js` and
 * `platform-session-overlay.js`.
 */

const fs = require('node:fs');
const path = require('node:path');
const { webProfileDir } = require('./plugins');
const { atomicWriteFileIfChangedSync } = require('../shared/fs-safe');

const SIDEBAR_BROWSER_ROW_ID = 'ui-sidebar-browser';
const SIDEBAR_BROWSER_PACKAGE = '@deepseek-ai/dsh-client-ui-sidebar-browser';
const SIDEBAR_BROWSER_OVERLAY_FILENAME = 'desktop-sidebar-browser.patch.yml';

function sidebarBrowserOverlayContents() {
  return [
    '# Desktop-managed overlay passed to EVERY start (full and skip) via',
    '# --patch: enables the shipped ui-sidebar-browser row under the web',
    '# profile so right-sidebar HTTP(S) browser tabs work with BrowserGuests.',
    '# Regenerated on every start; do not edit.',
    `- id: ${SIDEBAR_BROWSER_ROW_ID}`,
    `  name: ${JSON.stringify(SIDEBAR_BROWSER_PACKAGE)}`,
    '  disabled: false',
    '',
  ].join('\n');
}

/**
 * Write (or keep current) the desktop-managed sidebar-browser `--patch` overlay
 * without touching the user-owned `cordis.patch.yml`.
 * @param {{ profileDir?: string }} [options]
 * @returns {{ ok: true, added: boolean, overlayFile: string }}
 */
function ensureDesktopSidebarBrowser(options = {}) {
  const profileDir = options.profileDir || webProfileDir();
  const destDir = path.join(profileDir, 'desktop-plugins', 'sidebar-browser');
  const overlayFile = path.join(destDir, SIDEBAR_BROWSER_OVERLAY_FILENAME);
  const existed = fs.existsSync(overlayFile);
  fs.mkdirSync(destDir, { recursive: true });
  atomicWriteFileIfChangedSync(overlayFile, sidebarBrowserOverlayContents(), { encoding: 'utf8' });
  return {
    ok: true,
    added: !existed,
    overlayFile,
  };
}

module.exports = {
  ensureDesktopSidebarBrowser,
};
