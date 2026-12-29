import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fieldInput, switchNode } from './app/nodes.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const indexHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const tokensCss = fs.readFileSync(path.join(root, 'tokens.css'), 'utf8');
const appCss = fs.readFileSync(path.join(root, 'app.css'), 'utf8');
const scanJs = fs.readFileSync(path.join(root, 'app', 'scan.js'), 'utf8');
const connectJs = fs.readFileSync(path.join(root, 'app', 'connect.js'), 'utf8');

function createFakeDocument() {
  return {
    createElement(tag) {
      const attrs = new Map();
      const listeners = new Map();
      return {
        tagName: tag.toUpperCase(),
        className: '',
        type: '',
        value: '',
        placeholder: '',
        attributes: attrs,
        setAttribute(k, v) { attrs.set(k, String(v)); },
        getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
        hasAttribute(k) { return attrs.has(k); },
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        click() {
          for (const fn of listeners.get('click') || []) fn();
        },
      };
    },
  };
}

test('primary inputs have explicit aria-label and drawer exposes modal dialog semantics', () => {
  assert.match(indexHtml, /<input[^>]*id="paste"[^>]*aria-label="[^"]+"/);
  assert.match(indexHtml, /<textarea[^>]*id="draft"[^>]*aria-label="[^"]+"/);
  assert.match(indexHtml, /<input[^>]*id="search"[^>]*aria-label="[^"]+"/);
  assert.match(indexHtml, /<aside[^>]*id="drawer"[^>]*role="dialog"[^>]*aria-modal="true"[^>]*aria-label="[^"]+"/);
});

test('fieldInput sets aria-label from explicit label or placeholder fallback', () => {
  const prevDoc = globalThis.document;
  globalThis.document = /** @type {any} */ (createFakeDocument());
  try {
    const fallback = fieldInput('', '搜索模型或提供方', () => {});
    assert.equal(fallback.getAttribute('aria-label'), '搜索模型或提供方');

    const explicit = fieldInput('', '留空则自动生成', () => {}, { label: '提交信息' });
    assert.equal(explicit.getAttribute('aria-label'), '提交信息');

    const stringOpt = fieldInput('', '例如 main', () => {}, '分支名称');
    assert.equal(stringOpt.getAttribute('aria-label'), '分支名称');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('switchNode exposes role=switch and aria-checked without invalid aria-pressed', () => {
  const prevDoc = globalThis.document;
  globalThis.document = /** @type {any} */ (createFakeDocument());
  try {
    let toggled = 0;
    const swOn = switchNode(true, () => { toggled += 1; });
    assert.equal(swOn.getAttribute('role'), 'switch');
    assert.equal(swOn.getAttribute('aria-checked'), 'true');
    assert.equal(swOn.hasAttribute('aria-pressed'), false);
    swOn.click();
    assert.equal(toggled, 1);

    const swOff = switchNode(false, () => {});
    assert.equal(swOff.getAttribute('role'), 'switch');
    assert.equal(swOff.getAttribute('aria-checked'), 'false');
    assert.equal(swOff.hasAttribute('aria-pressed'), false);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('tokens.css and app.css define 44px touch tokens, focus rings, and aria-checked switch styles', () => {
  assert.match(tokensCss, /--mobile-touch-min:\s*44px;/);
  assert.match(tokensCss, /--mobile-focus-ring-width:/);
  assert.match(tokensCss, /--mobile-focus-ring-color:/);

  assert.match(appCss, /:is\(button,\s*input,\s*textarea,[^}]*\):focus-visible/);
  assert.match(appCss, /\.paste:focus-visible/);
  assert.match(appCss, /\.composer textarea:focus-visible/);
  assert.match(appCss, /\.sessions-page \.search:focus-visible/);

  assert.match(appCss, /\.switch\[aria-checked="true"\]/);
  assert.match(appCss, /\.switch\[aria-checked="true"\]::after/);
  assert.doesNotMatch(appCss, /\.switch\[aria-pressed="true"\]/);

  assert.match(appCss, /\.icon-btn\.topbar-btn\s*\{\s*width:\s*var\(--mobile-touch-min\);\s*height:\s*var\(--mobile-touch-min\);/);
  assert.match(appCss, /\.jump-bottom\s*\{[\s\S]*?width:\s*var\(--mobile-touch-min\);\s*height:\s*var\(--mobile-touch-min\);/);
  assert.match(appCss, /\.connect-dock > \.primary-btn[\s\S]*?min-height:\s*var\(--mobile-touch-min\)/);
  assert.match(appCss, /\.composer-row > button \{[^}]*height: var\(--mobile-touch-min\);[^}]*min-width: var\(--mobile-touch-min\);[^}]*border: 6px solid transparent;/);
  assert.match(appCss, /\.phone \.composer-row > button::before \{ content: none; \}/);
  assert.match(appCss, /\.attach-remove \{[^}]*position: absolute;[^}]*width: var\(--mobile-touch-min\); height: var\(--mobile-touch-min\);/);
});

test('permission screen provides back, retry, and paste controls wired to closeScan and startScan', () => {
  assert.match(indexHtml, /id="permission-back"[^>]*aria-label="[^"]+"/);
  assert.match(indexHtml, /id="permission-retry"[\s\S]*?重新扫码/);
  assert.match(indexHtml, /id="permission-retry"[\s\S]*?id="permission-paste"/);
  assert.match(scanJs, /async function startScan\(/);
  assert.match(scanJs, /el\('permission-back'\)\.addEventListener\('click',\s*\(\) => closeScan\(\)\)/);
  assert.match(scanJs, /el\('permission-retry'\)\.addEventListener\('click',\s*\(\) => \{\s*void startScan\(\);\s*\}\)/);
  assert.match(connectJs, /el\('permission-paste'\)\.addEventListener\('click',/);
});
