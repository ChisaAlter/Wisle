import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { h } from './ui/dom.js';
import { clearButtonBusy, buttonBusy } from './ui/button-busy.js';

const webDir = dirname(fileURLToPath(import.meta.url));

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.attributes = new Map();
    this.dataset = {};
    this.style = {};
    this.listeners = new Map();
    this.className = '';
    this.textContent = '';
    this.disabled = false;
    this.isConnected = true;
    this.focused = false;
  }

  setAttribute(name, value) {
    const str = String(value);
    this.attributes.set(name, str);
    if (name === 'class') this.className = str;
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  appendChild(node) {
    if (node && typeof node === 'object') node.parentElement = this;
    if (node) this.children.push(node);
    return node;
  }

  append(...nodes) {
    for (const node of nodes) this.appendChild(node);
  }

  replaceChildren(...nodes) {
    if (this._doc && this.contains(this._doc.activeElement)) {
      this._doc.activeElement = this._doc.body;
    }
    this.children = [];
    this.append(...nodes);
  }

  contains(target) {
    if (!target) return false;
    if (target === this) return true;
    return this.children.some((child) => typeof child?.contains === 'function' && child.contains(target));
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }

  dispatchEvent(event) {
    for (const fn of this.listeners.get(event.type) || []) fn(event);
  }

  querySelectorAll() {
    return [];
  }

  focus() {
    if (this._doc) this._doc.activeElement = this;
    this.focused = true;
  }
}

test('mobile chrome toast announces via persistent live regions, pauses on hover/focus, and restores focus on Escape', () => {
  const chromeSrc = readFileSync(join(webDir, 'app/chrome.js'), 'utf8');
  const navSrc = readFileSync(join(webDir, 'app/navigation.js'), 'utf8');

  assert.match(chromeSrc, /import \{ announce \} from '\.\.\/ui\/live-announcer\.js'/);
  assert.match(navSrc, /emit\(AppEvents\.TOAST_DISMISS\)/);

  const body = new FakeElement('body');
  const toastRoot = new FakeElement('div');
  const triggerBtn = new FakeElement('button');
  const doc = {
    body,
    activeElement: triggerBtn,
    createElement: (tag) => Object.assign(new FakeElement(tag), { _doc: doc }),
    createElementNS: (_ns, tag) => Object.assign(new FakeElement(tag), { _doc: doc }),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
  };
  triggerBtn._doc = doc;
  body._doc = doc;
  toastRoot._doc = doc;

  const announced = [];
  const timers = new Map();
  let nextTimerId = 1;
  let now = 1000;
  const eventHandlers = new Map();
  const state = {
    gitBusy: false,
    gitToast: '',
    toastTone: 'info',
    toastHoldMs: 4000,
    toastActions: [],
  };

  const stripped = chromeSrc
    .replace(/\r\n/g, '\n')
    .replace(/^import\b[^;]*;\n/gm, '')
    .replace(/^export /gm, '');

  const context = {
    state,
    toastRoot,
    bannerEl: new FakeElement('p'),
    connBanner: new FakeElement('p'),
    connectError: new FakeElement('p'),
    darkQuery: { matches: false, addEventListener: () => {} },
    dialogRoot: new FakeElement('div'),
    sheetRoot: new FakeElement('div'),
    draft: new FakeElement('textarea'),
    phone: new FakeElement('div'),
    origin: 'http://localhost',
    store: { enterSend: true, scheme: 'light', glass: 80, messageScale: 1, uiFont: '' },
    BASE_TITLE: 'Wisle',
    AppEvents: {
      NATIVE_SNAPSHOT: 'native:snapshot',
      WHALE_THEME: 'whale:theme',
      TOAST_DISMISS: 'toast:dismiss',
    },
    emit: () => {},
    on: (name, fn) => { eventHandlers.set(name, fn); },
    announce: (msg, opts) => { announced.push({ msg, opts }); },
    sessionTitle: () => 'Session',
    transportModeLabel: () => 'LAN',
    schemeIsDark: () => false,
    channelLabel: () => 'LAN',
    sessionOwner: () => ({ owns: () => true }),
    clearButtonBusy,
    buttonBusy,
    connBannerAction: () => null,
    h,
    ghostButton: (label, onClick) => {
      const btn = doc.createElement('button');
      btn.textContent = label;
      btn.addEventListener('click', onClick);
      return btn;
    },
    currentRow: () => null,
    document: doc,
    Date: { now: () => now },
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
  };

  const prevDoc = globalThis.document;
  globalThis.document = doc;
  try {
    runInNewContext(stripped, context);

    // 1. Error toast with retry announces assertively via live-announcer and has no close X button.
    context.operationError('操作失败', () => {});
    assert.equal(announced.length, 1);
    assert.equal(announced[0].msg, '操作失败');
    assert.equal(announced[0].opts.politeness, 'assertive');
    assert.equal(timers.size, 1);
    assert.equal([...timers.values()][0].ms, 6000);

    const toastEl = toastRoot.children[0].children[0];
    assert.equal(toastEl.children.length, 2, 'must preserve 2-child layout without close X');
    assert.equal(toastEl.getAttribute('role'), null, 'live announcement owned by persistent live-announcer');

    // 2. Hovering pauses timer and leaving resumes only remaining duration.
    now += 2500;
    toastEl.dispatchEvent({ type: 'mouseenter' });
    assert.equal(timers.size, 0, 'timer must pause on hover');

    now += 5000;
    toastEl.dispatchEvent({ type: 'mouseleave' });
    assert.equal(timers.size, 1, 'timer must resume on mouseleave');
    assert.equal([...timers.values()][0].ms, 3500, 'remaining duration must exclude paused period');

    // 3. Focusing action inside toast pauses timer; Escape dismisses and restores focus to triggerBtn.
    const retryBtn = toastEl.children[1].children[1].children[0];
    doc.activeElement = retryBtn;
    toastEl.dispatchEvent({ type: 'focusin', relatedTarget: triggerBtn });
    assert.equal(timers.size, 0, 'timer must pause on focusin');

    let prevented = false;
    let stopped = false;
    toastEl.dispatchEvent({
      type: 'keydown',
      key: 'Escape',
      preventDefault: () => { prevented = true; },
      stopPropagation: () => { stopped = true; },
    });
    assert.equal(prevented, true);
    assert.equal(stopped, true);
    assert.equal(state.gitToast, '');
    assert.equal(toastRoot.children.length, 0);
    assert.equal(doc.activeElement, triggerBtn, 'Escape must restore focus to element focused prior to toast');

    // 4. Info toast announces politely and TOAST_DISMISS event clears it cleanly.
    context.setToast('已复制', { tone: 'success', holdMs: 1600 });
    assert.equal(announced[1].opts.politeness, 'polite');
    eventHandlers.get('toast:dismiss')();
    assert.equal(state.gitToast, '');
  } finally {
    globalThis.document = prevDoc;
  }
});
