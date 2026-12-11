'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

function createFakeDocument() {
  function makeEl(tag) {
    const el = {
      nodeType: 1,
      tagName: String(tag).toUpperCase(),
      attrs: {},
      children: [],
      parentNode: null,
      isConnected: false,
      textContent: '',
      style: {
        props: {},
        setProperty(name, value) { this.props[name] = String(value); },
      },
      setAttribute(name, value) { this.attrs[name] = String(value); },
      getAttribute(name) { return this.attrs[name] ?? null; },
      appendChild(child) {
        child.parentNode = this;
        child.isConnected = true;
        this.children.push(child);
        return child;
      },
      remove() {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
        this.isConnected = false;
      },
    };
    return el;
  }

  const documentElement = makeEl('html');
  documentElement.isConnected = true;
  const body = makeEl('body');
  documentElement.appendChild(body);

  return {
    documentElement,
    body,
    createElement: (tag) => makeEl(tag),
  };
}

function createFakeClock() {
  let time = 1000;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => time,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, runAt: time + Math.max(0, ms) });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
    advance(ms) {
      time += ms;
      for (const [id, entry] of [...timers.entries()]) {
        if (entry.runAt <= time) {
          timers.delete(id);
          entry.fn();
        }
      }
    },
    pendingCount: () => timers.size,
  };
}

// Both copies are statically required here (require() loads ESM too) so knip
// sees every export has a consumer and both implementations stay in lockstep.
const { createLiveAnnouncer: sharedCreate, announce: sharedAnnounce } = require('./live-announcer');
const { createLiveAnnouncer: mobileCreate, announce: mobileAnnounce } = require('../../mobile/web/ui/live-announcer.js');
const IMPLEMENTATIONS = [
  ['src/shared/live-announcer.js', { createLiveAnnouncer: sharedCreate, announce: sharedAnnounce }],
  ['mobile/web/ui/live-announcer.js', { createLiveAnnouncer: mobileCreate, announce: mobileAnnounce }],
];

for (const [name, impl] of IMPLEMENTATIONS) {
  describe(name, () => {
    test('mounts persistent visually hidden polite (status) and assertive (alert) regions up front', () => {
      const doc = createFakeDocument();
      const announcer = impl.createLiveAnnouncer({ doc });
      const { polite, assertive } = announcer.getNodes();

      assert.ok(polite);
      assert.ok(assertive);
      assert.equal(doc.body.children.length, 2);
      assert.equal(polite.getAttribute('role'), 'status');
      assert.equal(polite.getAttribute('aria-live'), 'polite');
      assert.equal(polite.getAttribute('aria-atomic'), 'true');
      assert.equal(assertive.getAttribute('role'), 'alert');
      assert.equal(assertive.getAttribute('aria-live'), 'assertive');
      assert.equal(assertive.getAttribute('aria-atomic'), 'true');
      assert.equal(polite.style.props.position, 'fixed');
      assert.equal(polite.style.props.width, '1px');
      assert.equal(polite.style.props.overflow, 'hidden');

      announcer.dispose();
      assert.equal(doc.body.children.length, 0);
    });

    test('routes polite and assertive announcements to their dedicated regions', () => {
      const doc = createFakeDocument();
      const clock = createFakeClock();
      const announcer = impl.createLiveAnnouncer({
        doc,
        now: clock.now,
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
      });

      assert.equal(announcer.announce('   '), false);
      assert.equal(announcer.announce('  已连接  后台桌面  '), true);
      assert.equal(announcer.getNodes().polite.textContent, '已连接 后台桌面');
      assert.equal(announcer.getNodes().assertive.textContent, '');

      assert.equal(announcer.announce('需要审批：运行命令', { politeness: 'assertive' }), true);
      assert.equal(announcer.getNodes().assertive.textContent, '需要审批：运行命令');
      assert.equal(announcer.getNodes().polite.textContent, '已连接 后台桌面');
    });

    test('deduplicates repeated messages within dedupeMs unless force is true', () => {
      const doc = createFakeDocument();
      const clock = createFakeClock();
      const announcer = impl.createLiveAnnouncer({
        doc,
        now: clock.now,
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        dedupeMs: 1000,
        throttleMs: 0,
      });

      assert.equal(announcer.announce('连接中'), true);
      clock.advance(400);
      assert.equal(announcer.announce('连接中'), false);
      assert.equal(announcer.announce('连接中', { force: true }), true);
      clock.advance(1000);
      assert.equal(announcer.announce('连接中'), true);
    });

    test('throttles rapid polite updates and coalesces to the latest message while assertive stays immediate', () => {
      const doc = createFakeDocument();
      const clock = createFakeClock();
      const announcer = impl.createLiveAnnouncer({
        doc,
        now: clock.now,
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        throttleMs: 250,
      });

      assert.equal(announcer.announce('步骤 1'), true);
      assert.equal(announcer.getNodes().polite.textContent, '步骤 1');

      clock.advance(50);
      assert.equal(announcer.announce('步骤 2'), true);
      assert.equal(announcer.getNodes().polite.textContent, '步骤 1');
      assert.equal(clock.pendingCount(), 1);

      clock.advance(50);
      assert.equal(announcer.announce('步骤 3'), true);
      assert.equal(announcer.getNodes().polite.textContent, '步骤 1');
      assert.equal(clock.pendingCount(), 1);

      // Assertive announcements do not wait behind polite throttling.
      assert.equal(announcer.announce('连接中断', { politeness: 'assertive' }), true);
      assert.equal(announcer.getNodes().assertive.textContent, '连接中断');

      clock.advance(150);
      assert.equal(announcer.getNodes().polite.textContent, '步骤 3');
      assert.equal(clock.pendingCount(), 0);
    });

    test('clear cancels pending throttled announcements and resets region text', () => {
      const doc = createFakeDocument();
      const clock = createFakeClock();
      const announcer = impl.createLiveAnnouncer({
        doc,
        now: clock.now,
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        throttleMs: 300,
      });

      announcer.announce('第一条');
      clock.advance(50);
      announcer.announce('第二条');
      assert.equal(clock.pendingCount(), 1);

      announcer.clear();
      assert.equal(clock.pendingCount(), 0);
      assert.equal(announcer.getNodes().polite.textContent, '');
      clock.advance(500);
      assert.equal(announcer.getNodes().polite.textContent, '');
    });

    test('module-level announce uses the active global document', () => {
      const prevDoc = global.document;
      const doc = createFakeDocument();
      global.document = doc;
      try {
        assert.equal(impl.announce('全局通知', { politeness: 'polite' }), true);
        assert.equal(doc.body.children.length, 2);
        assert.equal(doc.body.children[0].textContent, '全局通知');
      } finally {
        global.document = prevDoc;
      }
    });
  });
}
