import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createFocusScope,
  createLightboxImageButton,
  focusScreenRoot,
  preserveFocusAcrossRender,
} from './surfaces.js';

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

function createInteractiveFakeDom() {
  class NodeEl {
    constructor(tagName) {
      this.tagName = tagName.toUpperCase();
      this.className = '';
      this.type = '';
      this.alt = '';
      this.src = '';
      this.disabled = false;
      this.hidden = false;
      this.inert = false;
      this.scrollTop = 0;
      this.selectionStart = null;
      this.selectionEnd = null;
      this.parentElement = null;
      this.children = [];
      this.attrs = new Map();
      this.listeners = new Map();
      this.textContent = '';
      this.ownerDocument = doc;
      this.classList = {
        contains: (name) => this.className.split(/\s+/).includes(name),
      };
    }

    get isConnected() {
      for (let cur = this; cur; cur = cur.parentElement) if (cur === doc.body) return true;
      return false;
    }

    get tabIndex() {
      if (this.attrs.has('tabindex')) return Number(this.attrs.get('tabindex'));
      if (['BUTTON', 'INPUT', 'TEXTAREA', 'SELECT'].includes(this.tagName)) return 0;
      return -1;
    }

    set tabIndex(value) {
      this.attrs.set('tabindex', String(value));
    }

    setAttribute(name, value) {
      this.attrs.set(name, String(value));
    }

    getAttribute(name) {
      return this.attrs.has(name) ? this.attrs.get(name) : null;
    }

    hasAttribute(name) {
      return this.attrs.has(name);
    }

    append(...nodes) {
      for (const node of nodes) {
        node.parentElement = this;
        this.children.push(node);
      }
    }

    replaceChildren(...nodes) {
      for (const child of this.children) child.parentElement = null;
      this.children = [];
      this.append(...nodes);
      if (doc.activeElement && !doc.activeElement.isConnected) doc.activeElement = doc.body;
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }

    click() {
      for (const fn of this.listeners.get('click') || []) fn({ preventDefault() {} });
    }

    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
    }

    matchesSingle(sel) {
      const s = sel.trim();
      if (s === '.surface-title') return this.classList.contains('surface-title');
      if (s === '.surface-panel') return this.classList.contains('surface-panel');
      if (s === '.surface-content') return this.classList.contains('surface-content');
      if (s === '.hidden') return this.classList.contains('hidden');
      if (s === '[hidden]') return this.hidden;
      if (s === '[inert]') return this.inert;
      if (s === 'h1') return this.tagName === 'H1';
      if (s === 'h2') return this.tagName === 'H2';
      if (s === 'h1[tabindex="-1"]') return this.tagName === 'H1' && this.getAttribute('tabindex') === '-1';
      if (s === 'h2[tabindex="-1"]') return this.tagName === 'H2' && this.getAttribute('tabindex') === '-1';
      if (s === 'button') return this.tagName === 'BUTTON';
      if (s === 'button:not([disabled])') return this.tagName === 'BUTTON' && !this.disabled;
      if (s === 'input') return this.tagName === 'INPUT';
      if (s === 'input:not([disabled])') return this.tagName === 'INPUT' && !this.disabled;
      if (s === 'textarea') return this.tagName === 'TEXTAREA';
      if (s === 'textarea:not([disabled])') return this.tagName === 'TEXTAREA' && !this.disabled;
      if (s === '[tabindex]') return this.hasAttribute('tabindex');
      return false;
    }

    matches(selectorList) {
      return selectorList.split(',').some((sel) => this.matchesSingle(sel));
    }

    closest(selectorList) {
      for (let cur = this; cur; cur = cur.parentElement) if (cur.matches(selectorList)) return cur;
      return null;
    }

    contains(target) {
      for (let cur = target; cur; cur = cur.parentElement) if (cur === this) return true;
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

    focus() {
      const nativelyFocusable = ['BUTTON', 'INPUT', 'TEXTAREA', 'SELECT'].includes(this.tagName);
      if (nativelyFocusable || this.hasAttribute('tabindex')) {
        doc.activeElement = this;
      }
    }
  }

  const doc = {
    body: null,
    activeElement: null,
    createElement(tag) { return new NodeEl(tag); },
    addEventListener() {},
    querySelectorAll() { return []; },
  };
  doc.body = new NodeEl('body');
  doc.activeElement = doc.body;
  return doc;
}

test('createLightboxImageButton wraps <img> in a semantic <button type="button"> and enables on load', () => {
  const doc = createInteractiveFakeDom();
  let opened = 0;
  const { button, img, setLoaded } = createLightboxImageButton(doc, {
    alt: '消息图片',
    label: '查看大图：消息图片',
    buttonClassName: 'bubble-image-btn',
    imageClassName: 'solo',
    disabled: true,
  });

  assert.equal(button.tagName, 'BUTTON');
  assert.equal(button.type, 'button');
  assert.equal(button.getAttribute('aria-label'), '查看大图：消息图片');
  assert.equal(button.disabled, true);
  assert.equal(button.children[0], img);
  assert.equal(img.tagName, 'IMG');
  assert.equal(img.className, 'solo');

  // Clicking while still loading does not fire.
  button.click();
  assert.equal(opened, 0);

  setLoaded('data:image/png;base64,AAA', () => { opened += 1; });
  assert.equal(button.disabled, false);
  assert.equal(img.src, 'data:image/png;base64,AAA');
  button.click();
  assert.equal(opened, 1);
});

test('createFocusScope.sync sets tabIndex=-1 defensively on modal h2 missing tabindex', () => {
  const doc = createInteractiveFakeDom();
  const modal = doc.createElement('section');
  const heading = doc.createElement('h2');
  heading.textContent = '会话';
  modal.append(heading);
  doc.body.append(modal);

  assert.equal(heading.hasAttribute('tabindex'), false);
  const scope = createFocusScope(doc);
  scope.sync(modal, 'sessions');
  assert.equal(heading.getAttribute('tabindex'), '-1');
  assert.equal(doc.activeElement, heading);
});

test('focusScreenRoot focuses explicit heading, auto-fixes plain heading, and falls back to control', () => {
  const doc = createInteractiveFakeDom();

  const screenWithExplicit = doc.createElement('section');
  const h1 = doc.createElement('h1');
  h1.setAttribute('tabindex', '-1');
  screenWithExplicit.append(h1);
  doc.body.append(screenWithExplicit);
  assert.equal(focusScreenRoot(screenWithExplicit), h1);
  assert.equal(doc.activeElement, h1);

  const screenWithPlainHeading = doc.createElement('section');
  const h2 = doc.createElement('h2');
  screenWithPlainHeading.append(h2);
  doc.body.append(screenWithPlainHeading);
  assert.equal(focusScreenRoot(screenWithPlainHeading), h2);
  assert.equal(h2.getAttribute('tabindex'), '-1');
  assert.equal(doc.activeElement, h2);

  const screenWithoutHeading = doc.createElement('section');
  const primaryBtn = doc.createElement('button');
  screenWithoutHeading.append(primaryBtn);
  doc.body.append(screenWithoutHeading);
  assert.equal(focusScreenRoot(screenWithoutHeading), primaryBtn);
  assert.equal(doc.activeElement, primaryBtn);

  screenWithoutHeading.hidden = true;
  assert.equal(focusScreenRoot(screenWithoutHeading), null);
});

test('preserveFocusAcrossRender keeps focus by data-focus-key despite aria-label change and preserves scrollTop', () => {
  const doc = createInteractiveFakeDom();
  const container = doc.createElement('div');
  const makeToggle = (expanded) => {
    const btn = doc.createElement('button');
    btn.setAttribute('data-focus-key', 'ws:toggle:w1');
    btn.setAttribute('aria-label', expanded ? '折叠工作区 Alpha' : '展开工作区 Alpha');
    btn.textContent = 'Alpha';
    return btn;
  };
  const initialBtn = makeToggle(true);
  container.append(initialBtn);
  container.scrollTop = 148;
  doc.body.append(container);
  initialBtn.focus();
  assert.equal(doc.activeElement, initialBtn);

  let nextBtn = null;
  preserveFocusAcrossRender(
    container,
    () => {
      nextBtn = makeToggle(false);
      container.replaceChildren(nextBtn);
    },
    { scrollTarget: container },
  );

  assert.equal(doc.activeElement, nextBtn);
  assert.equal(container.scrollTop, 148);
});

test('preserveFocusAcrossRender restores input selection, falls back safely, and ignores external focus', () => {
  const doc = createInteractiveFakeDom();
  const root = doc.createElement('div');
  const outside = doc.createElement('button');
  const title = doc.createElement('h2');
  title.setAttribute('tabindex', '-1');
  const input1 = doc.createElement('input');
  input1.type = 'text';
  input1.setAttribute('placeholder', '搜索分支');
  input1.selectionStart = 2;
  input1.selectionEnd = 5;
  root.append(input1);
  doc.body.append(outside, title, root);

  // 1. Input placeholder + selection preservation.
  input1.focus();
  let input2 = null;
  preserveFocusAcrossRender(root, () => {
    input2 = doc.createElement('input');
    input2.type = 'text';
    input2.setAttribute('placeholder', '搜索分支');
    root.replaceChildren(input2);
  });
  assert.equal(doc.activeElement, input2);
  assert.equal(input2.selectionStart, 2);
  assert.equal(input2.selectionEnd, 5);

  // 2. Removed node falls back to explicit fallbackElement.
  preserveFocusAcrossRender(
    root,
    () => { root.replaceChildren(); },
    { fallbackElement: () => title },
  );
  assert.equal(doc.activeElement, title);

  // 3. Focus outside root is never stolen.
  outside.focus();
  preserveFocusAcrossRender(
    root,
    () => { root.replaceChildren(doc.createElement('button')); },
    { fallbackElement: () => title },
  );
  assert.equal(doc.activeElement, outside);
});
