'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const INFO_TIP_SRC = fs.readFileSync(path.join(__dirname, 'info-tip.js'), 'utf8');
const DOM_SRC = fs.readFileSync(path.join(__dirname, '../shared/dom.js'), 'utf8');
const I18N_SRC = fs.readFileSync(path.join(__dirname, '../shared/shell-i18n.js'), 'utf8');

function createFakeElement(tag) {
  const listeners = new Map();
  const attrs = new Map();
  const children = [];
  const dataset = {};
  const classes = new Set();
  const el = {
    tagName: String(tag).toUpperCase(),
    parentElement: null,
    children,
    childNodes: children,
    dataset,
    hidden: false,
    get textContent() {
      const collect = (node) => {
        if (!node) return '';
        if (typeof node === 'string') return node;
        if (node.nodeType === 3) return node.textContent || '';
        return (node.ownText || '') + (node.children || []).map(collect).join('');
      };
      return collect(el);
    },
    set textContent(val) {
      el.ownText = String(val ?? '');
      children.length = 0;
    },
    ownText: '',
    style: { left: '', top: '', position: '', setProperty(k, v) { this[k] = v; } },
    classList: {
      add: (...names) => names.forEach((n) => classes.add(n)),
      remove: (...names) => names.forEach((n) => classes.delete(n)),
      contains: (n) => classes.has(n),
    },
    get className() { return [...classes].join(' '); },
    set className(val) {
      classes.clear();
      String(val || '').split(/\s+/).filter(Boolean).forEach((n) => classes.add(n));
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
      if (k === 'class') this.className = v;
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        dataset[camel] = String(v);
      }
    },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    hasAttribute(k) { return attrs.has(k); },
    removeAttribute(k) { attrs.delete(k); },
    appendChild(child) {
      child.parentElement = el;
      children.push(child);
      return child;
    },
    append(...nodes) {
      for (const n of nodes) {
        if (typeof n === 'string') el.ownText += n;
        else if (n) el.appendChild(n);
      }
    },
    remove() {
      if (el.parentElement) {
        const idx = el.parentElement.children.indexOf(el);
        if (idx >= 0) el.parentElement.children.splice(idx, 1);
        el.parentElement = null;
      }
    },
    contains(target) {
      if (target === el) return true;
      return children.some((c) => typeof c.contains === 'function' && c.contains(target));
    },
    replaceChildren(...nodes) {
      children.length = 0;
      el.ownText = '';
      el.append(...nodes);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(event) {
      const e = { target: el, currentTarget: el, preventDefault() {}, stopPropagation() {}, ...event };
      const list = listeners.get(e.type) || [];
      for (const fn of [...list]) fn(e);
      if (el.parentElement) el.parentElement.dispatchEvent(e);
    },
    click() { el.dispatchEvent({ type: 'click' }); },
    focus() { el.dispatchEvent({ type: 'focus' }); el.dispatchEvent({ type: 'focusin' }); },
    blur() { el.dispatchEvent({ type: 'blur' }); el.dispatchEvent({ type: 'focusout' }); },
    closest(selector) {
      let cur = el;
      while (cur) {
        if (selector.startsWith('.') && cur.classList.contains(selector.slice(1))) return cur;
        if (selector === '[data-info-tip]' && cur.hasAttribute('data-info-tip')) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelector(selector) { return queryAll(el, selector)[0] || null; },
    querySelectorAll(selector) { return queryAll(el, selector); },
    getBoundingClientRect: () => ({ top: 100, bottom: 120, left: 100, right: 120, width: 20, height: 20 }),
  };
  return el;
}

function queryAll(root, selector) {
  const out = [];
  const match = (node) => {
    if (!node || !node.classList) return false;
    if (selector.startsWith('.')) return node.classList.contains(selector.slice(1));
    if (selector.startsWith('[') && selector.endsWith(']')) {
      const inner = selector.slice(1, -1);
      if (inner.includes('=')) {
        const [k, rawV] = inner.split('=');
        return node.getAttribute(k) === rawV.replace(/^"|"$/g, '');
      }
      return node.hasAttribute(inner);
    }
    return node.tagName === selector.toUpperCase();
  };
  const walk = (node) => {
    for (const child of node.children || []) {
      if (match(child)) out.push(child);
      walk(child);
    }
  };
  if (selector.includes(' ')) {
    const [head, tail] = selector.split(/\s+/, 2);
    for (const parent of queryAll(root, head)) {
      out.push(...queryAll(parent, tail));
    }
    return out;
  }
  walk(root);
  return out;
}

function setup() {
  const body = createFakeElement('body');
  const docListeners = new Map();
  const document = {
    body,
    documentElement: createFakeElement('html'),
    activeElement: body,
    createElement: (tag) => createFakeElement(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
    getElementById: (id) => queryAll(body, '*').find((el) => el.getAttribute('id') === id) || null,
    querySelector: (sel) => queryAll(body, sel)[0] || null,
    querySelectorAll: (sel) => queryAll(body, sel),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener() {},
    dispatchEvent(event) {
      const list = docListeners.get(event.type) || [];
      for (const fn of [...list]) fn({ target: body, preventDefault() {}, ...event });
    },
  };
  body.addEventListener('click', (e) => document.dispatchEvent({ ...e, type: 'click' }));
  const window = {
    document,
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout() {},
  };
  const sandbox = { window, document, console, globalThis: null, setTimeout: window.setTimeout, clearTimeout: window.clearTimeout };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(DOM_SRC, sandbox);
  vm.runInNewContext(I18N_SRC, sandbox);
  vm.runInNewContext(INFO_TIP_SRC, sandbox);
  return { InfoTip: sandbox.window.InfoTip, doc: document, win: sandbox.window };
}

function makeTrigger(InfoTip, doc, options = {}) {
  const trigger = InfoTip.create({
    label: '下载线路',
    text: '说明第一段\n• 第一条\n• 第二条\n说明第二段',
    delayMs: 0,
    ...options,
  });
  doc.body.appendChild(trigger);
  return trigger;
}

test('InfoTip refreshes localized trigger labels and detail text', () => {
  const { InfoTip, doc, win } = setup();
  const route = doc.createElement('button');
  route.setAttribute('data-info-tip', '');
  route.setAttribute('data-info-tip-label-key', 'launcher.settings.routeTitle');
  route.setAttribute('data-info-tip-text-key', 'launcher.settings.routeInfo');
  doc.body.appendChild(route);

  win.shellI18n.setLocale('zh');
  InfoTip.refresh(doc);
  assert.equal(route.getAttribute('aria-label'), '关于「下载线路」的说明');

  win.shellI18n.setLocale('en');
  InfoTip.refresh(doc);
  assert.equal(route.getAttribute('aria-label'), 'About Download route');
  assert.match(win.shellI18n.t(route.getAttribute('data-info-tip-text-key')), /Choose the download mirror/);
});

test('InfoTip click pins open, second click closes, and multiline bullet copy renders as paragraphs and a list', () => {
  const { InfoTip, doc } = setup();
  const trigger = makeTrigger(InfoTip, doc);
  trigger.click();
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  const popover = doc.querySelector('.info-tip-popover');
  assert.ok(popover);
  assert.equal(popover.hidden, false);
  assert.match(popover.textContent, /下载线路/);
  assert.equal(popover.querySelectorAll('.info-tip-paragraph').length, 2);
  assert.equal(popover.querySelectorAll('.info-tip-list li').length, 2);

  trigger.click();
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(popover.hidden, true);
  assert.equal(trigger.getAttribute('aria-describedby'), null);
});

test('InfoTip opens on hover and keyboard focus, closes on Escape, outside click, and blur', () => {
  const { InfoTip, doc } = setup();
  const trigger = makeTrigger(InfoTip, doc);
  assert.equal(doc.querySelector('.info-tip-popover'), null, 'popover is created lazily');

  trigger.dispatchEvent({ type: 'pointerenter', pointerType: 'mouse' });
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  assert.ok(doc.querySelector('.info-tip-popover'));
  doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');

  trigger.focus();
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  doc.body.dispatchEvent({ type: 'click', target: doc.body });
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');

  trigger.blur();
  trigger.focus();
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  trigger.blur();
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
});

test('InfoTip keeps the popover inside the viewport at the bottom-right edge', () => {
  const { InfoTip, doc, win } = setup();
  win.innerWidth = 1280;
  win.innerHeight = 800;
  const trigger = makeTrigger(InfoTip, doc);
  trigger.getBoundingClientRect = () => ({ top: 770, bottom: 790, left: 1250, right: 1270, width: 20, height: 20 });
  trigger.click();
  const popover = doc.querySelector('.info-tip-popover');
  popover.getBoundingClientRect = () => ({ top: 0, bottom: 100, left: 0, right: 300, width: 300, height: 100 });
  InfoTip.closeAll();
  trigger.click();
  assert.match(popover.style.left, /px$/);
  assert.match(popover.style.top, /px$/);
  const left = Number.parseFloat(popover.style.left);
  const top = Number.parseFloat(popover.style.top);
  assert.ok(left >= 8 && left + 300 <= 1280 - 8, `left ${left} stays within horizontal bounds`);
  assert.ok(top >= 8 && top + 100 <= 800 - 8, `top ${top} stays within vertical bounds`);
});
