import test from 'node:test';
import assert from 'node:assert/strict';
import { createAttentionNotifier, notificationSupported, requestNotificationPermission } from './notifications.js';

test('notificationSupported degrades cleanly on insecure LAN HTTP pages', async () => {
  const insecureWin = { isSecureContext: false, Notification: class {} };
  assert.equal(notificationSupported(insecureWin), false);
  assert.equal(await requestNotificationPermission(insecureWin), 'unsupported');
  const notifier = createAttentionNotifier({ win: insecureWin });
  assert.equal(notifier.notify({ key: 'a1', sessionId: 's2', title: 't', body: 'b' }), false);
});

test('createAttentionNotifier posts notification in secure context, focuses & deep-links on click, and closes on dismiss', () => {
  const created = [];
  let focused = 0;
  const selected = [];
  class FakeNotification {
    static permission = 'granted';
    constructor(title, options) {
      this.title = title;
      this.options = options;
      this.closed = false;
      created.push(this);
    }
    close() { this.closed = true; }
  }
  const win = {
    isSecureContext: true,
    Notification: FakeNotification,
    focus() { focused += 1; },
  };
  const notifier = createAttentionNotifier({
    win,
    onSelectSession: (sid) => selected.push(sid),
  });
  assert.equal(notifier.notify({
    key: 'approval:a1',
    sessionId: 's2',
    title: '需要审批 · 重构支付网关',
    body: 'bash: npm test',
  }), true);
  assert.equal(created.length, 1);
  assert.equal(created[0].title, '需要审批 · 重构支付网关');
  assert.equal(created[0].options.tag, 'wisle-attention:approval:a1');

  // Clicking the notification focuses window and opens the blocked session.
  created[0].onclick();
  assert.equal(focused, 1);
  assert.deepEqual(selected, ['s2']);
  assert.equal(created[0].closed, true);

  // Posting another and dismissing it closes the notification.
  assert.equal(notifier.notify({ key: 'approval:a2', sessionId: 's3', title: 't2', body: 'b2' }), true);
  assert.equal(created[1].closed, false);
  notifier.dismiss('approval:a2');
  assert.equal(created[1].closed, true);
  created[1].onclick();
  assert.deepEqual(selected, ['s2']);
});

test('worker notifications handle replacement, early dismissal and clicks from their own worker only', async () => {
  const selected = [];
  const shown = [];
  const closed = [];
  let onMessage;
  let resolveRegistration;
  const registering = new Promise((resolve) => { resolveRegistration = resolve; });
  const worker = {
    state: 'activated',
    postMessage(message, [port]) {
      assert.equal(message, 'wisle-client');
      port.postMessage('tab-1');
      port.close();
    },
  };
  const posted = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const registration = {
    active: worker,
    async showNotification(title, options) {
      shown.push(options);
      if (title === 'pending') await pending.promise;
      else posted.resolve();
    },
    async getNotifications({ tag }) { return [{ close: () => closed.push(tag) }]; },
  };
  const win = {
    isSecureContext: true,
    crypto: globalThis.crypto,
    Notification: class {
      static permission = 'granted';
      constructor() { throw new TypeError('Use ServiceWorkerRegistration.showNotification'); }
    },
    navigator: { serviceWorker: {
      addEventListener(type, handler) { if (type === 'message') onMessage = handler; },
      register: () => registering,
    } },
  };
  const notifier = createAttentionNotifier({ win, onSelectSession: (id) => selected.push(id) });
  notifier.notify({ key: 'approval:a', sessionId: 'a' });
  notifier.clear();
  notifier.notify({ key: 'result:b', sessionId: 'b', title: 'pending' });
  notifier.notify({ key: 'result:c', sessionId: 'c' });
  resolveRegistration(registration);
  await posted.promise;
  assert.equal(shown.length, 2);
  const [first, second] = shown;
  assert.deepEqual(second.data, { clientId: 'tab-1' });
  notifier.notify({ key: 'result:b', sessionId: 'b', title: 'replacement' });
  pending.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(shown.length, 3);
  assert.ok(closed.includes(first.tag));
  assert.ok(!closed.includes(shown[2].tag));
  const click = (item, source = worker) => onMessage({ source, data: { type: 'wisle-notification', key: item.tag } });
  click(first);
  click(second, {});
  assert.deepEqual(selected, []);
  notifier.clear({ keepResults: true });
  click(second);
  click(second);
  notifier.clear();
  click(shown[2]);
  assert.deepEqual(selected, ['c']);
});

test('createAttentionNotifier does not post when permission is denied', () => {
  class DeniedNotification {
    static permission = 'denied';
    constructor() { throw new Error('should not construct'); }
  }
  const notifier = createAttentionNotifier({ win: { isSecureContext: true, Notification: DeniedNotification } });
  assert.equal(notifier.notify({ key: 'approval:a1', sessionId: 's2', title: 't', body: 'b' }), false);
});
