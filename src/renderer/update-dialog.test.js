'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function createDialogHarness({ statusImpl }) {
  const elements = new Map();
  const makeClassList = () => {
    const set = new Set();
    return {
      add: (name) => set.add(name),
      remove: (name) => set.delete(name),
      toggle: (name, force) => {
        if (force === undefined) {
          if (set.has(name)) set.delete(name); else set.add(name);
        } else if (force) set.add(name);
        else set.delete(name);
      },
      contains: (name) => set.has(name),
    };
  };
  let activeElement = null;
  const makeElement = (tag, id = '') => {
    const attrs = new Map();
    const listeners = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      id,
      hidden: id === 'dialog',
      disabled: false,
      tabIndex: 0,
      scrollTop: 0,
      textContent: '',
      className: '',
      lang: 'zh-CN',
      type: '',
      open: false,
      dataset: {},
      style: {},
      children: [],
      classList: makeClassList(),
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) ?? null,
      removeAttribute: (k) => attrs.delete(k),
      toggleAttribute: (k, force) => {
        const next = force === undefined ? !attrs.has(k) : Boolean(force);
        if (next) attrs.set(k, ''); else attrs.delete(k);
        return next;
      },
      hasAttribute: (k) => attrs.has(k),
      addEventListener: (type, fn) => {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      click: () => {
        for (const fn of listeners.get('click') || []) fn({ preventDefault() {} });
      },
      focus() { activeElement = el; },
      closest: () => null,
      replaceChildren(...nodes) { this.children = nodes; },
      append(...nodes) { this.children.push(...nodes); },
    };
    if (id) elements.set(id, el);
    return el;
  };

  for (const [tag, id] of [
    ['main', 'dialog'],
    ['span', 'tone-icon'],
    ['h1', 'title'],
    ['button', 'close'],
    ['div', 'context'],
    ['fieldset', 'download-methods'],
    ['div', 'download-method-options'],
    ['div', 'notes-tabs'],
    ['div', 'content'],
    ['p', 'detail'],
    ['section', 'request-card'],
    ['div', 'request-caption'],
    ['p', 'request-summary'],
    ['pre', 'request-secret'],
    ['div', 'request-meta'],
    ['div', 'request-details-box'],
    ['button', 'request-details-toggle'],
    ['span', 'request-details-toggle-label'],
    ['div', 'request-details'],
    ['p', 'request-hint'],
    ['details', 'technical-details'],
    ['summary', 'technical-details-label'],
    ['pre', 'technical-details-content'],
    ['div', 'actions'],
  ]) {
    makeElement(tag, id);
  }
  makeElement('legend', 'download-methods-legend');
  const mainEl = elements.get('dialog');
  const docListeners = new Map();
  const doc = {
    title: '',
    documentElement: makeElement('html'),
    body: makeElement('body'),
    get activeElement() { return activeElement; },
    getElementById: (id) => elements.get(id) || null,
    querySelector: (sel) => {
      if (sel === 'main') return mainEl;
      if (sel === '#download-methods > legend') return elements.get('download-methods-legend') || null;
      return null;
    },
    querySelectorAll: () => [],
    createElement: (tag) => makeElement(tag),
    createElementNS: (_ns, tag) => makeElement(tag),
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };

  let respondCalls = 0;
  let closeCalls = 0;
  let stateListener = null;
  const win = {
    dshUpdateDialog: {
      subscribe: (listener) => { stateListener = listener; return () => {}; },
      status: statusImpl,
      respond: async () => { respondCalls += 1; },
      onTheme: () => {},
    },
    addEventListener() {},
    close: () => { closeCalls += 1; },
  };
  const sandbox = { window: win, document: doc, console };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'ipc-resilience.js'), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'update-dialog.js'), 'utf8'), sandbox);

  return {
    doc,
    elements,
    dispatchKeydown(key) {
      let prevented = false;
      for (const fn of docListeners.get('keydown') || []) {
        fn({ key, shiftKey: false, preventDefault() { prevented = true; } });
      }
      return prevented;
    },
    get respondCalls() { return respondCalls; },
    get closeCalls() { return closeCalls; },
    updateState(next) { stateListener?.(next); },
  };
}

test('update-dialog.html loads ipc-resilience.js under script-src self', () => {
  const html = fs.readFileSync(path.join(__dirname, 'update-dialog.html'), 'utf8');
  assert.match(html, /script-src 'self'/);
  assert.match(html, /<script\s+src="ipc-resilience\.js"><\/script>/);
});

test('update-dialog reveals fallback error UI on status() rejection, dismisses via window.close() without authorizing, and recovers on retry', async () => {
  let statusCalls = 0;
  let shouldReject = true;
  const h = createDialogHarness({
    statusImpl: async () => {
      statusCalls += 1;
      if (shouldReject) {
        throw new Error("Error invoking remote method 'shell:update-dialog-status': Error: 主进程未响应");
      }
      return {
        revision: 1,
        locale: 'zh-CN',
        title: '确认操作',
        message: '是否继续？',
        kind: 'confirmation',
        tone: 'warning',
        context: '',
        attribution: null,
        detail: '详细信息',
        technicalDetails: '',
        technicalDetailsLabel: '技术细节',
        buttons: ['允许', '取消'],
        cancelId: 1,
        closeLabel: '关闭',
        dangerIds: [],
        scheme: 'dark',
        maximized: false,
      };
    },
  });
  await new Promise((r) => setImmediate(r));

  const mainEl = h.elements.get('dialog');
  assert.equal(mainEl.hidden, false, 'unhides main#dialog on status() rejection');
  assert.equal(h.doc.body.classList.contains('visible'), true, 'adds .visible to body');
  assert.equal(h.doc.activeElement, mainEl, 'focuses #dialog');
  assert.equal(h.elements.get('detail').getAttribute('role'), 'alert');
  assert.equal(h.elements.get('detail').textContent, '主进程未响应');

  const actions = h.elements.get('actions').children;
  assert.deepEqual(actions.map((b) => b.textContent), ['重试', '关闭']);

  // Clicking #close or pressing Escape when view is undefined closes via window.close() without calling api.respond().
  h.elements.get('close').click();
  assert.equal(h.closeCalls, 1);
  assert.equal(h.respondCalls, 0);

  const prevented = h.dispatchKeydown('Escape');
  assert.equal(prevented, true);
  assert.equal(h.closeCalls, 2);
  assert.equal(h.respondCalls, 0);

  // Clicking Close action button also calls window.close().
  actions[1].click();
  assert.equal(h.closeCalls, 3);
  assert.equal(h.respondCalls, 0);

  // Clicking Retry recovers cleanly into the real confirmation dialog.
  shouldReject = false;
  actions[0].click();
  await new Promise((r) => setImmediate(r));
  assert.equal(statusCalls, 2);
  assert.equal(h.elements.get('title').textContent, '是否继续？');
  assert.equal(h.elements.get('detail').getAttribute('role'), null);
  assert.deepEqual(h.elements.get('actions').children.map((b) => b.textContent), ['取消', '允许']);
});

test('update download method choices render English copy and preserve Chinese copy', async () => {
  const h = createDialogHarness({
    statusImpl: async () => ({
      revision: 1,
      locale: 'en',
      title: 'New version available',
      message: 'Update to v1.2.3',
      kind: 'update',
      tone: '',
      context: 'Current version v1.2.2 → v1.2.3',
      attribution: null,
      detail: 'Release notes',
      technicalDetails: '',
      technicalDetailsLabel: 'Technical details',
      buttons: ['Download & Update', 'Later'],
      cancelId: 1,
      closeLabel: 'Close',
      dangerIds: [],
      maximized: false,
      downloadMethods: [
        { id: 'delta', label: 'Incremental update', description: 'Download only the changes and use less data' },
        { id: 'full', label: 'Full download', description: 'Download the full installer; useful for repairing an installation' },
      ],
    }),
  });
  await new Promise((r) => setImmediate(r));
  const methodCopy = () => h.elements.get('download-method-options').children.map((label) =>
    label.children[1].children.map((node) => node.textContent));
  assert.equal(h.elements.get('download-methods-legend').textContent, 'Download method');
  assert.deepEqual(methodCopy(), [
    ['Incremental update', 'Download only the changes and use less data'],
    ['Full download', 'Download the full installer; useful for repairing an installation'],
  ]);

  h.updateState({
    revision: 2,
    locale: 'zh-CN',
    title: '发现新版本',
    message: '更新到 v1.2.3',
    kind: 'update',
    tone: '',
    context: '当前版本 v1.2.2 → v1.2.3',
    attribution: null,
    detail: '更新说明',
    technicalDetails: '',
    technicalDetailsLabel: '技术细节',
    buttons: ['下载并更新', '稍后'],
    cancelId: 1,
    closeLabel: '关闭',
    dangerIds: [],
    maximized: false,
    downloadMethods: [
      { id: 'delta', label: '增量更新', description: '仅下载差异，更省流量' },
      { id: 'full', label: '完整下载', description: '完整安装包，适合修复安装' },
    ],
  });
  assert.equal(h.elements.get('download-methods-legend').textContent, '下载方式');
  assert.deepEqual(methodCopy(), [
    ['增量更新', '仅下载差异，更省流量'],
    ['完整下载', '完整安装包，适合修复安装'],
  ]);
});
