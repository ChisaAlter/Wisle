'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const rendererDir = __dirname;
const uiSrc = path.resolve(rendererDir, '../launcher-ui/src');

test('pet-live2d.html labels #pc-input textarea', () => {
  const html = fs.readFileSync(path.join(rendererDir, 'pet-live2d.html'), 'utf8');
  assert.match(html, /<textarea[^>]*id="pc-input"[^>]*aria-label="[^"]+"/);
});

test('launcher-ui exposes accessible progressbar, switch, and group fold semantics', () => {
  const progress = fs.readFileSync(path.join(uiSrc, 'components/ui/progress.tsx'), 'utf8');
  assert.match(progress, /BaseProgress\.Root/);
  assert.match(progress, /aria-label=\{ariaLabel\}/);
  assert.match(progress, /aria-current=\{active \? 'step' : undefined\}/);

  const sw = fs.readFileSync(path.join(uiSrc, 'components/ui/switch.tsx'), 'utf8');
  assert.match(sw, /BaseSwitch\.Root/);
  assert.match(sw, /aria-busy=/);

  const importView = fs.readFileSync(path.join(uiSrc, 'views/ImportView.tsx'), 'utf8');
  assert.match(importView, /aria-expanded=\{!collapsed\}/);
  assert.match(importView, /aria-label=\{t\('import\.foldAria', \{ label \}\)\}/);
  assert.match(importView, /role="tablist"/);
});
