import test from 'node:test';
import assert from 'node:assert/strict';
import { createFocusScope } from './surfaces.js';

function createFakeDom() {
  const listeners = new Map();

  class FakeElement {
    constructor(tagName, { className = '', id = '', tabIndex, disabled = false, open = false, hidden = false, inert = false, attrs = {} } = {}) {
      this.tagName = tagName.toUpperCase();
      this.className = className;
      this.id = id;
      this.disabled = disabled;
      this.open = open;
      this.hidden = hidden;
      this.inert = inert;
      this.attrs = { ...attrs };
      if (tabIndex !== undefined) {
        this._tabIndex = tabIndex;
        this.attrs.tabindex = String(tabIndex);
      }
      this.parentElement = null;
      this.children = [];
      this.isConnected = true;
    }

    get tabIndex() {
      if (this._tabIndex !== undefined) return this._tabIndex;
      if (['BUTTON', 'INPUT', 'TEXTAREA', 'SELECT'].includes(this.tagName)) return 0;
      if (this.tagName === 'A' && 'href' in this.attrs) return 0;
      if (this.tagName === 'SUMMARY' && this.parentElement?.tagName === 'DETAILS') {
        const first = this.parentElement.children.find((child) => child.tagName === 'SUMMARY');
        if (first === this) return 0;
      }
      return -1;
    }

    set tabIndex(value) {
      this._tabIndex = value;
      this.attrs.tabindex = String(value);
    }

    append(...nodes) {
      for (const node of nodes) {
        node.parentElement = this;
        this.children.push(node);
      }
      return this;
    }

    hasClass(name) {
      return this.className.split(/\s+/).includes(name);
    }

    matchesSingle(selector) {
      const s = selector.trim();
      if (s === '.surface-panel') return this.hasClass('surface-panel');
      if (s === '.surface-title') return this.hasClass('surface-title');
      if (s === '.hidden') return this.hasClass('hidden');
      if (s === '[inert]') return this.inert;
      if (s === '[hidden]') return this.hidden;
      if (s === '[role="menu"]') return this.attrs.role === 'menu';
      if (s === 'h2') return this.tagName === 'H2';
      if (s === 'button:not([disabled])') return this.tagName === 'BUTTON' && !this.disabled;
      if (s === 'input:not([disabled])') return this.tagName === 'INPUT' && !this.disabled;
      if (s === 'textarea:not([disabled])') return this.tagName === 'TEXTAREA' && !this.disabled;
      if (s === 'select:not([disabled])') return this.tagName === 'SELECT' && !this.disabled;
      if (s === 'a[href]') return this.tagName === 'A' && 'href' in this.attrs;
      if (s === '[tabindex="0"]') return this.attrs.tabindex === '0';
      if (s === 'details > summary:first-of-type') {
        if (this.tagName !== 'SUMMARY' || this.parentElement?.tagName !== 'DETAILS') return false;
        return this.parentElement.children.find((child) => child.tagName === 'SUMMARY') === this;
      }
      if (s === '#toast-root button') {
        return this.tagName === 'BUTTON' && Boolean(this.closest('#toast-root'));
      }
      if (s === '#toast-root') return this.id === 'toast-root';
      if (s === '[role="menu"] button:not([disabled])') {
        return this.tagName === 'BUTTON' && !this.disabled && Boolean(this.closest('[role="menu"]'));
      }
      if (s === 'input') return this.tagName === 'INPUT';
      if (s === 'textarea') return this.tagName === 'TEXTAREA';
      if (s === '[contenteditable]') return 'contenteditable' in this.attrs;
      return false;
    }

    matches(selectorList) {
      return selectorList.split(',').some((sel) => this.matchesSingle(sel));
    }

    closest(selectorList) {
      for (let node = this; node; node = node.parentElement) {
        if (node.matches(selectorList)) return node;
      }
      return null;
    }

    contains(target) {
      for (let node = target; node; node = node.parentElement) {
        if (node === this) return true;
      }
      return false;
    }

    querySelectorAll(selectorList) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (child.matches(selectorList)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }

    querySelector(selectorList) {
      return this.querySelectorAll(selectorList)[0] || null;
    }

    getClientRects() {
      for (let node = this; node; node = node.parentElement) {
        if (node.hidden || node.hasClass('hidden')) return [];
        const parent = node.parentElement;
        if (parent?.tagName === 'DETAILS' && !parent.open) {
          const firstSummary = parent.children.find((child) => child.tagName === 'SUMMARY');
          if (node !== firstSummary) return [];
        }
      }
      return [{ width: 100, height: 24 }];
    }

    focus() {
      document.activeElement = this;
    }
  }

  const body = new FakeElement('body');
  const document = {
    body,
    activeElement: body,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    querySelectorAll(selector) {
      return body.querySelectorAll(selector);
    },
    dispatchTab({ shiftKey = false } = {}) {
      let defaultPrevented = false;
      const event = {
        key: 'Tab',
        shiftKey,
        preventDefault() { defaultPrevented = true; },
      };
      for (const fn of listeners.get('keydown') || []) fn(event);
      return { defaultPrevented };
    },
    el(tag, opts) {
      return new FakeElement(tag, opts);
    },
  };

  return document;
}

test('createFocusScope cycles Tab and Shift+Tab through summaries and open diff hunks while skipping hidden ones', () => {
  const doc = createFakeDom();
  const layer = doc.el('div', { className: 'sheet-layer surface-layer' });
  const panel = doc.el('section', { className: 'sheet surface-panel', tabIndex: -1 });
  const title = doc.el('h2', { className: 'surface-title', tabIndex: -1 });
  const closeBtn = doc.el('button', { className: 'icon-btn' });

  // Open diff card with toggle button, sibling mention button, and focusable diff hunk.
  const openDiffCard = doc.el('div', { className: 'diff-file' });
  const openHead = doc.el('div', { className: 'diff-file-head' });
  const openToggle = doc.el('button', { className: 'diff-file-toggle' });
  const openMention = doc.el('button', { className: 'file-insert' });
  openHead.append(openToggle, openMention);
  const openBody = doc.el('div', { className: 'diff-file-body', hidden: false });
  const openHunk = doc.el('div', { className: 'diff-hunk', tabIndex: 0 });
  openBody.append(openHunk);
  openDiffCard.append(openHead, openBody);

  // Collapsed diff card whose hidden diff hunk must be skipped.
  const closedDiffCard = doc.el('div', { className: 'diff-file' });
  const closedHead = doc.el('div', { className: 'diff-file-head' });
  const closedToggle = doc.el('button', { className: 'diff-file-toggle' });
  const closedMention = doc.el('button', { className: 'file-insert' });
  closedHead.append(closedToggle, closedMention);
  const closedBody = doc.el('div', { className: 'diff-file-body', hidden: true });
  const hiddenHunk = doc.el('div', { className: 'diff-hunk', tabIndex: 0 });
  closedBody.append(hiddenHunk);
  closedDiffCard.append(closedHead, closedBody);

  // Native details/summary (e.g. MCP tool list) containing a nested closed details/summary and a non-first summary.
  const outerDetails = doc.el('details', { className: 'ext-tools', open: false });
  const outerSummary = doc.el('summary');
  const secondSummary = doc.el('summary');
  const innerDetails = doc.el('details', { open: false });
  const hiddenInnerSummary = doc.el('summary');
  innerDetails.append(hiddenInnerSummary);
  outerDetails.append(outerSummary, secondSummary, innerDetails);

  panel.append(title, closeBtn, openDiffCard, closedDiffCard, outerDetails);
  layer.append(panel);
  doc.body.append(layer);

  const scope = createFocusScope(doc);
  scope.sync(layer, 'settings:workspace');
  assert.equal(doc.activeElement, title);

  const expectedOrder = [
    closeBtn,
    openToggle,
    openMention,
    openHunk,
    closedToggle,
    closedMention,
    outerSummary,
  ];

  // Forward Tab cycles through all visible items and wraps around, skipping hiddenHunk, secondSummary, and hiddenInnerSummary.
  for (const expected of [...expectedOrder, expectedOrder[0]]) {
    const res = doc.dispatchTab();
    assert.equal(res.defaultPrevented, true);
    assert.equal(doc.activeElement, expected);
  }

  // Backward Shift+Tab cycles in reverse order.
  for (const expected of [...expectedOrder].reverse()) {
    const res = doc.dispatchTab({ shiftKey: true });
    assert.equal(res.defaultPrevented, true);
    assert.equal(doc.activeElement, expected);
  }

  // Opening outerDetails and unhiding closedBody makes their previously hidden items reachable.
  outerDetails.open = true;
  closedBody.hidden = false;
  doc.activeElement = closedMention;
  doc.dispatchTab();
  assert.equal(doc.activeElement, hiddenHunk);
  doc.dispatchTab();
  assert.equal(doc.activeElement, outerSummary);
  doc.dispatchTab();
  assert.equal(doc.activeElement, hiddenInnerSummary);
});
