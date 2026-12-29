import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  closeAllInfoTips,
  createInfoTip,
  infoTipAriaLabel,
  parseInfoBlocks,
} from './info-tip.js';

const webRoot = dirname(dirname(fileURLToPath(import.meta.url)));

function createFakeDom(width = 1280) {
  const docListeners = new Map();
  const winListeners = new Map();

  class FakeElement {
    constructor(tagName) {
      this.tagName = tagName.toUpperCase();
      this.className = '';
      this.children = [];
      this.parentNode = null;
      this.attributes = new Map();
      this.listeners = new Map();
      this.dataset = {};
      this.style = {};
      this.hidden = false;
      this.id = '';
    }
    get classList() {
      const self = this;
      return {
        contains: (name) => self.className.split(/\s+/).includes(name),
        add: (name) => { if (!self.classList.contains(name)) self.className = [self.className, name].filter(Boolean).join(' '); },
        remove: (name) => { self.className = self.className.split(/\s+/).filter((n) => n && n !== name).join(' '); },
      };
    }
    setAttribute(name, value) {
      this.attributes.set(String(name), String(value));
      if (name === 'id') this.id = String(value);
      if (name === 'class') this.className = String(value);
    }
    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }
    hasAttribute(name) {
      return this.attributes.has(name);
    }
    removeAttribute(name) {
      this.attributes.delete(name);
    }
    append(...nodes) {
      for (const node of nodes) {
        if (node === null || node === undefined) continue;
        if (typeof node === 'string') {
          this.children.push({ textContent: node, parentNode: this });
          continue;
        }
        node.parentNode = this;
        this.children.push(node);
      }
    }
    replaceChildren(...nodes) {
      for (const child of this.children) child.parentNode = null;
      this.children = [];
      this.append(...nodes);
    }
    contains(target) {
      for (let node = target; node; node = node.parentNode) {
        if (node === this) return true;
      }
      return false;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatch(type, event = {}) {
      const payload = {
        type,
        target: this,
        preventDefault() {},
        stopPropagation() {},
        ...event,
      };
      for (const fn of this.listeners.get(type) || []) fn(payload);
      return payload;
    }
    click() {
      this.dispatch('click');
    }
    focus() {
      this.dispatch('focus');
    }
    blur() {
      this.dispatch('blur');
    }
    getBoundingClientRect() {
      return { top: 100, bottom: 120, left: 100, right: 120, width: 20, height: 20 };
    }
    get textContent() {
      return this.children.map((child) => {
        if (child.textContent !== undefined) return child.textContent;
        return '';
      }).join('');
    }
    set textContent(value) {
      this.children = [];
      if (value !== '' && value !== null && value !== undefined) {
        this.children.push({ textContent: String(value), parentNode: this });
      }
    }
  }

  const body = new FakeElement('body');
  const document = {
    body,
    createElement: (tag) => new FakeElement(tag),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };
  const window = {
    innerWidth: width,
    innerHeight: 800,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
  };
  return {
    document,
    window,
    body,
    dispatchDocument(type, event = {}) {
      const payload = {
        type,
        target: event.target || body,
        preventDefault() {},
        stopPropagation() {},
        ...event,
      };
      for (const fn of docListeners.get(type) || []) fn(payload);
      return payload;
    },
    fireResize() {
      for (const fn of winListeners.get('resize') || []) fn({});
    },
  };
}

function withDom(width, fn) {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const env = createFakeDom(width);
  globalThis.document = env.document;
  globalThis.window = env.window;
  try {
    return fn(env);
  } finally {
    closeAllInfoTips();
    globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
  }
}

test('parseInfoBlocks splits paragraphs and bullet lists', () => {
  assert.deepEqual(parseInfoBlocks('第一段\n• 条目一\n• 条目二\n\n第二段'), [
    { kind: 'paragraph', text: '第一段' },
    { kind: 'list', items: ['条目一', '条目二'] },
    { kind: 'paragraph', text: '第二段' },
  ]);
});

test('infoTipAriaLabel uses Chinese and English accessible labels', () => {
  assert.equal(infoTipAriaLabel('玻璃透明度'), '关于「玻璃透明度」的说明');
  assert.equal(infoTipAriaLabel('Glass opacity', 'en'), 'About Glass opacity');
  assert.equal(infoTipAriaLabel('Glass opacity'), 'About Glass opacity');
});

test('info tip pins on click, closes on second click, and renders paragraphs and lists', () => {
  withDom(1280, (env) => {
    const trigger = createInfoTip({
      subject: '队友用量',
      text: '第一段说明\n• 条目一\n• 条目二',
      delayMs: 0,
    });
    assert.ok(trigger);
    env.body.append(trigger);
    assert.equal(trigger.getAttribute('aria-label'), '关于「队友用量」的说明');
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');

    trigger.click();
    assert.equal(trigger.getAttribute('aria-expanded'), 'true');
    const popover = env.body.children.find((child) => child.classList.contains('info-tip-popover'));
    assert.ok(popover);
    assert.equal(popover.hidden, false);
    assert.equal(popover.dataset.mode, 'popover');
    const paragraphs = [];
    const lists = [];
    const walk = (node) => {
      if (node.className === 'info-tip-paragraph') paragraphs.push(node.textContent);
      if (node.className === 'info-tip-list') lists.push(node.children.map((li) => li.textContent));
      for (const child of node.children || []) walk(child);
    };
    walk(popover);
    assert.deepEqual(paragraphs, ['第一段说明']);
    assert.deepEqual(lists, [['条目一', '条目二']]);
    assert.match(popover.style.left, /px$/);
    assert.match(popover.style.top, /px$/);

    trigger.click();
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
    assert.equal(popover.hidden, true);
    assert.equal(trigger.getAttribute('aria-describedby'), null);
  });
});

test('desktop hover opens transiently; Escape and outside clicks close open tips', () => {
  withDom(1280, (env) => {
    const trigger = createInfoTip({ subject: '权限预设', text: '仅当前会话生效', delayMs: 0 });
    env.body.append(trigger);
    trigger.dispatch('pointerenter', { pointerType: 'mouse' });
    assert.equal(trigger.getAttribute('aria-expanded'), 'true');
    env.dispatchDocument('keydown', { key: 'Escape' });
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');

    trigger.click();
    assert.equal(trigger.getAttribute('aria-expanded'), 'true');
    env.dispatchDocument('click', { target: env.body });
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  });
});

test('narrow viewport shows the detail in a bottom sheet with a dismissable backdrop', () => {
  withDom(390, (env) => {
    const trigger = createInfoTip({ subject: '自建服务器', text: '说明第一段\n• 条目一' });
    env.body.append(trigger);
    trigger.click();
    const popover = env.body.children.find((child) => child.classList.contains('info-tip-popover'));
    const backdrop = env.body.children.find((child) => child.classList.contains('info-tip-backdrop'));
    assert.ok(popover);
    assert.ok(backdrop);
    assert.equal(popover.hidden, false);
    assert.equal(popover.classList.contains('is-sheet'), true);
    assert.equal(popover.dataset.mode, 'sheet');
    assert.equal(backdrop.hidden, false);
    assert.equal(popover.getAttribute('aria-modal'), 'true');

    backdrop.click();
    assert.equal(popover.hidden, true);
    assert.equal(backdrop.hidden, true);
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');

    trigger.click();
    env.dispatchDocument('keydown', { key: 'Escape' });
    assert.equal(popover.hidden, true);
  });
});

test('info-tip stylesheet adapts via mobile theme tokens and bottom-sheet breakpoint', () => {
  const css = readFileSync(join(webRoot, 'info-tip.css'), 'utf8');
  const html = readFileSync(join(webRoot, 'index.html'), 'utf8');
  assert.match(css, /var\(--dsh-panel-elevated-surface-bg/);
  assert.match(css, /var\(--dsw-alias-label-primary\)/);
  assert.match(css, /var\(--dsw-alias-border-l2\)/);
  assert.match(css, /@media \(max-width: 600px\)/);
  assert.match(css, /\.info-tip-popover\.is-sheet/);
  assert.doesNotMatch(css, /prefers-color-scheme/);
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/);
  assert.match(html, /info-tip\.css/);
});
