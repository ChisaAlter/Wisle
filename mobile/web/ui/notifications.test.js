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
});

test('createAttentionNotifier does not post when permission is denied', () => {
  class DeniedNotification {
    static permission = 'denied';
    constructor() { throw new Error('should not construct'); }
  }
  const notifier = createAttentionNotifier({ win: { isSecureContext: true, Notification: DeniedNotification } });
  assert.equal(notifier.notify({ key: 'approval:a1', sessionId: 's2', title: 't', body: 'b' }), false);
});
