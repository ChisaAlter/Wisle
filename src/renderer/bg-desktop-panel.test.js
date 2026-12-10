'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('bg-desktop-panel #event-list is keyboard-focusable and labeled by its heading', () => {
  const html = fs.readFileSync(path.join(__dirname, 'bg-desktop-panel.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'bg-desktop-panel.css'), 'utf8');
  assert.match(html, /<h2 id="event-list-heading">运行日志<\/h2>/);
  assert.match(html, /<ul[^>]*id="event-list"[^>]*tabindex="0"[^>]*aria-labelledby="event-list-heading"/);
  assert.match(css, /\.event-list:focus-visible\s*\{[^}]*--dsw-alias-state-business-primary/s);
});
