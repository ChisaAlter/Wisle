'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const rendererDir = __dirname;

test('pet-live2d.html labels #pc-input textarea', () => {
  const html = fs.readFileSync(path.join(rendererDir, 'pet-live2d.html'), 'utf8');
  assert.match(html, /<textarea[^>]*id="pc-input"[^>]*aria-label="[^"]+"/);
});

test('launcher.html exposes progressbar semantics and switch roles on import toggles', () => {
  const html = fs.readFileSync(path.join(rendererDir, 'launcher.html'), 'utf8');
  assert.match(
    html,
    /<div class="bar"[^>]*role="progressbar"[^>]*aria-labelledby="install-progress-title"[^>]*aria-valuemin="0"[^>]*aria-valuemax="100"><i id="install-progress-bar"><\/i><\/div>/,
  );
  assert.match(
    html,
    /<div class="bar"[^>]*role="progressbar"[^>]*aria-labelledby="update-progress-title"[^>]*aria-valuemin="0"[^>]*aria-valuemax="100"><i id="update-progress-bar"><\/i><\/div>/,
  );
  assert.match(html, /<input[^>]*id="import-overwrite"[^>]*role="switch"/);
  assert.match(html, /<input[^>]*id="import-attachments"[^>]*role="switch"/);
});

test('launcher-home paintProgressBar updates aria-valuenow and clears it when indeterminate', () => {
  const src = fs.readFileSync(path.join(rendererDir, 'launcher-home.js'), 'utf8').replace(/\r\n/g, '\n');
  const match = src.match(/const PHASE_FILL = \{[\s\S]*?\};\n[\s\S]*?function paintProgressBar\([\s\S]*?\n\}/);
  assert.ok(match, 'expected PHASE_FILL and paintProgressBar in launcher-home.js');

  const attrs = new Map();
  const track = {
    hidden: false,
    setAttribute: (k, v) => attrs.set(k, String(v)),
    removeAttribute: (k) => attrs.delete(k),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
  };
  const bar = { parentElement: track, style: { transform: '' } };
  const ctx = {
    $: (id) => (id === 'install-progress-bar' ? bar : null),
  };
  vm.runInNewContext(`${match[0]}; this.paintProgressBar = paintProgressBar;`, ctx);

  ctx.paintProgressBar('install-progress', 'download', 42, false);
  assert.equal(bar.style.transform, 'scaleX(0.42)');
  assert.equal(track.getAttribute('aria-valuenow'), '42');
  assert.equal(track.hidden, false);

  ctx.paintProgressBar('install-progress', 'verify', null, false);
  assert.equal(track.getAttribute('aria-valuenow'), '72');

  ctx.paintProgressBar('install-progress', 'unknown-indeterminate', null, false);
  assert.equal(track.getAttribute('aria-valuenow'), null);
});

test('launcher-import buildSessionClusterNode includes group label in fold button aria-label', () => {
  const src = fs.readFileSync(path.join(rendererDir, 'launcher-import.js'), 'utf8').replace(/\r\n/g, '\n');
  const match = src.match(/function buildSessionClusterNode\([\s\S]*?\n\}/);
  assert.ok(match, 'expected buildSessionClusterNode in launcher-import.js');

  const ctx = {
    sessionGroupLabel: () => 'Wisle 桌面端',
    h: (tag, props, ...children) => ({ tag, props: props || {}, children }),
  };
  vm.runInNewContext(`${match[0]}; this.buildSessionClusterNode = buildSessionClusterNode;`, ctx);

  const node = ctx.buildSessionClusterNode('k1', [{ rel: 'a.json' }], true, false);
  const head = node.children[0];
  const foldBtn = head.children[0];
  assert.equal(foldBtn.tag, 'button');
  assert.equal(foldBtn.props['aria-label'], '折叠或展开分组：Wisle 桌面端');
  assert.equal(foldBtn.props['aria-expanded'], 'true');
});
