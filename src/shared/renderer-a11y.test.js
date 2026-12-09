'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE_PATH = path.join(__dirname, 'renderer-a11y.js');
const SOURCE = fs.readFileSync(SOURCE_PATH, 'utf8');

function createHarness() {
  class FakeEl {
    constructor(tag = 'div', id = '') {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.parentElement = null;
      this.children = [];
      this.attrs = new Map();
      this.hidden = false;
      this.disabled = false;
      this.isConnected = true;
      this.inert = false;
    }
    appendChild(child) {
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    contains(node) {
      for (let cur = node; cur; cur = cur.parentElement) {
        if (cur === this) return true;
      }
      return false;
    }
    setAttribute(name, value) {
      this.attrs.set(name, String(value));
      if (name === 'inert') this.inert = true;
    }
    hasAttribute(name) {
      return this.attrs.has(name);
    }
    removeAttribute(name) {
      this.attrs.delete(name);
      if (name === 'inert') this.inert = false;
    }
    closest(selector) {
      if (selector !== '[inert]') return null;
      for (let cur = this; cur; cur = cur.parentElement) {
        if (cur.inert === true || cur.hasAttribute('inert')) return cur;
      }
      return null;
    }
    checkVisibility() {
      for (let cur = this; cur; cur = cur.parentElement) {
        if (cur.hidden) return false;
      }
      return this.isConnected;
    }
    focus() {
      doc.activeElement = this;
    }
    blur() {
      if (doc.activeElement === this) doc.activeElement = doc.body;
    }
  }

  const doc = {
    body: new FakeEl('body', 'body'),
    activeElement: null,
  };
  doc.activeElement = doc.body;

  const win = {};
  const ctx = vm.createContext({ window: win, document: doc });
  vm.runInContext(SOURCE, ctx, { filename: SOURCE_PATH });
  return { FakeEl, doc, win, ctx, a11y: win.rendererA11y };
}

test('renderer-a11y exposes window.rendererA11y, globalThis.rendererA11y, and CJS exports without leaking top-level bindings', () => {
  const mod = require('./renderer-a11y.js');
  assert.equal(typeof mod.setRegionInert, 'function');
  assert.equal(typeof mod.syncDialogState, 'function');

  const { win, ctx } = createHarness();
  assert.equal(typeof win.rendererA11y.setRegionInert, 'function');
  assert.equal(typeof win.rendererA11y.syncDialogState, 'function');
  assert.equal(vm.runInContext('globalThis.rendererA11y', ctx), win.rendererA11y);
  assert.equal(vm.runInContext('typeof setRegionInert', ctx), 'undefined');
  assert.equal(vm.runInContext('typeof syncDialogState', ctx), 'undefined');
});

test('setRegionInert toggles inert property and attribute and moves trapped focus to usable fallback', () => {
  const { FakeEl, doc, a11y } = createHarness();
  const regionA = new FakeEl('div', 'region-a');
  const childBtn = new FakeEl('button', 'child-btn');
  regionA.appendChild(childBtn);
  const regionB = new FakeEl('div', 'region-b');

  const hiddenFallback = new FakeEl('button', 'hidden-fallback');
  hiddenFallback.hidden = true;
  const disabledFallback = new FakeEl('button', 'disabled-fallback');
  disabledFallback.disabled = true;
  const goodFallback = new FakeEl('button', 'good-fallback');

  childBtn.focus();
  assert.equal(doc.activeElement, childBtn);

  const trapped = a11y.setRegionInert([regionA, null, regionB], true, () => [
    hiddenFallback,
    disabledFallback,
    goodFallback,
  ]);
  assert.equal(trapped, true);
  assert.equal(regionA.inert, true);
  assert.equal(regionA.hasAttribute('inert'), true);
  assert.equal(regionB.inert, true);
  assert.equal(regionB.hasAttribute('inert'), true);
  assert.equal(doc.activeElement, goodFallback);

  // Toggling inert off clears both property and attribute and preserves current focus.
  const trappedOnClear = a11y.setRegionInert([regionA, regionB], false, childBtn);
  assert.equal(trappedOnClear, false);
  assert.equal(regionA.inert, false);
  assert.equal(regionA.hasAttribute('inert'), false);
  assert.equal(regionB.inert, false);
  assert.equal(regionB.hasAttribute('inert'), false);
  assert.equal(doc.activeElement, goodFallback);
});

test('setRegionInert blurs trapped focus when no fallback is usable and ignores unrelated focus', () => {
  const { FakeEl, doc, a11y } = createHarness();
  const region = new FakeEl('section', 'region');
  const inside = new FakeEl('button', 'inside');
  const outside = new FakeEl('button', 'outside');
  region.appendChild(inside);

  // Unrelated focus is untouched.
  outside.focus();
  assert.equal(a11y.setRegionInert(region, true, inside), false);
  assert.equal(doc.activeElement, outside);
  assert.equal(region.inert, true);

  // Re-enable, focus inside, then disable with no usable fallback (only inert self).
  a11y.setRegionInert(region, false);
  inside.focus();
  assert.equal(a11y.setRegionInert(region, true, [inside]), true);
  assert.equal(doc.activeElement, doc.body);

  // Null/empty targets are no-ops.
  assert.equal(a11y.setRegionInert(null, true), false);
  assert.equal(a11y.setRegionInert([], true), false);
});

test('syncDialogState moves focus only on closed -> open transitions and preserves focus while open', () => {
  const { FakeEl, doc, a11y } = createHarness();
  const dialog = new FakeEl('section', 'card');
  const actionBtn = new FakeEl('button', 'action-btn');
  const triggerBtn = new FakeEl('button', 'trigger-btn');
  dialog.appendChild(actionBtn);
  dialog.setAttribute('inert', '');

  triggerBtn.focus();

  // Closed -> open removes inert and focuses dialog by default.
  assert.equal(a11y.syncDialogState(dialog, { open: true }), true);
  assert.equal(dialog.inert, false);
  assert.equal(dialog.hasAttribute('inert'), false);
  assert.equal(doc.activeElement, dialog);

  // Repeated open renders preserve focus on an active child control.
  actionBtn.focus();
  assert.equal(a11y.syncDialogState(dialog, { open: true }), false);
  assert.equal(dialog.inert, false);
  assert.equal(doc.activeElement, actionBtn);

  // Closing restores inert and moves trapped focus to fallbackFocus.
  assert.equal(a11y.syncDialogState(dialog, { open: false, fallbackFocus: triggerBtn }), false);
  assert.equal(dialog.inert, true);
  assert.equal(dialog.hasAttribute('inert'), true);
  assert.equal(doc.activeElement, triggerBtn);

  // Re-opening moves focus to initialFocus.
  assert.equal(a11y.syncDialogState(dialog, { open: true, initialFocus: actionBtn }), true);
  assert.equal(dialog.inert, false);
  assert.equal(doc.activeElement, actionBtn);
});
