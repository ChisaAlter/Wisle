'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ensureDesktopSidebarBrowser } = require('./sidebar-browser-overlay');

test('ensureDesktopSidebarBrowser writes an idempotent --patch overlay enabling ui-sidebar-browser', (t) => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-sidebar-browser-'));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));

  const first = ensureDesktopSidebarBrowser({ profileDir });
  assert.equal(first.ok, true);
  assert.equal(first.added, true);
  assert.ok(first.overlayFile.endsWith('desktop-sidebar-browser.patch.yml'));
  assert.equal(fs.existsSync(first.overlayFile), true);

  const content = fs.readFileSync(first.overlayFile, 'utf8');
  assert.match(content, /- id: ui-sidebar-browser/);
  assert.match(content, /name: "@deepseek-ai\/dsh-client-ui-sidebar-browser"/);
  assert.match(content, /disabled: false/);

  // User-owned cordis.patch.yml is never created or mutated.
  assert.equal(fs.existsSync(path.join(profileDir, 'cordis.patch.yml')), false);

  const second = ensureDesktopSidebarBrowser({ profileDir });
  assert.equal(second.ok, true);
  assert.equal(second.added, false);
  assert.equal(second.overlayFile, first.overlayFile);
});
