import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { createBotOutboundBridge } from '../src/channels/shared/bot-outbound-bridge.mjs';
import {
  SUPPRESSED_UNKNOWN_NO_BLIND_RESEND,
  createLocalDeliveryLedger,
  reconcileDeliveryOutcome,
} from '../src/channels/shared/delivery-claim.mjs';

const require = createRequire(import.meta.url);
const { createDecisionCoordinator } = require('../../../src/main/approval-monitor/decision-coordinator.js');
const { createDeliveryLedger } = require('../../../src/main/approval-monitor/delivery-ledger.js');

test('reconcileDeliveryOutcome marks empty messageId without reconcile as unknown and non-retryable', () => {
  const unknown = reconcileDeliveryOutcome({
    delivered: true,
    messageId: '',
    hasIdempotencyOrReconcile: false,
  });
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.retryable, false);
  assert.equal(unknown.noBlindResend, true);
  assert.equal(unknown.suppressedReason, SUPPRESSED_UNKNOWN_NO_BLIND_RESEND);

  const sent = reconcileDeliveryOutcome({
    delivered: true,
    messageId: 'om_123',
    hasIdempotencyOrReconcile: false,
  });
  assert.equal(sent.status, 'sent');
  assert.equal(sent.retryable, false);
  assert.equal(sent.noBlindResend, false);

  const retryableFail = reconcileDeliveryOutcome({
    delivered: false,
    messageId: null,
    hasIdempotencyOrReconcile: true,
  });
  assert.equal(retryableFail.status, 'failed');
  assert.equal(retryableFail.retryable, true);
});

test('bot-outbound-bridge linearizes through DeliveryLedger and forbids blind resend when channel returns empty messageId', async () => {
  const coordinator = createDecisionCoordinator();
  const ledger = createDeliveryLedger({ coordinator });
  try {
    coordinator.register({
      decisionId: 'ny-no-msgid',
      kind: 'needs_you',
      objectId: 'ny-no-msgid',
      sessionId: 'sess-1',
      summary: 'Need approval on wecom',
    });

    let sendAttempts = 0;
    const bridge = createBotOutboundBridge(null, {
      logger: { warn: () => {} },
      deliveryLedger: ledger,
    });
    bridge.registerSender('wecom', async () => {
      sendAttempts += 1;
      // Channel returns empty messageId and has no idempotency/reconcile capability.
      return { ok: true, messageId: '' };
    });

    const first = await bridge.sendNeedsYouCard({
      botId: 'bot-1',
      item: { uid: 'ny-no-msgid', title: 'Approve deploy', summary: 'Prod deploy', revision: 1 },
      channel: 'wecom',
      targetId: 'user-wecom-1',
      targetUserId: 'u-owner',
      decisionId: 'ny-no-msgid',
      revision: 1,
    });
    // Must NOT treat empty messageId as a retryable failure.
    assert.equal(first.ok, true);
    assert.equal(first.delivered, true);
    assert.equal(first.messageId, null);
    assert.equal(first.deliveryStatus, 'unknown');
    assert.equal(first.retryable, false);
    assert.equal(first.noBlindResend, true);
    assert.equal(sendAttempts, 1);

    // Ledger persisted 'unknown'.
    const claims = ledger.listClaims({ decisionId: 'ny-no-msgid' });
    assert.equal(claims.length, 1);
    assert.equal(claims[0].status, 'unknown');

    // Second send for same (decisionId, channel, revision) MUST be hard-suppressed with zero transport calls.
    const second = await bridge.sendNeedsYouCard({
      botId: 'bot-1',
      item: { uid: 'ny-no-msgid', title: 'Approve deploy', summary: 'Prod deploy', revision: 1 },
      channel: 'wecom',
      targetId: 'user-wecom-1',
      targetUserId: 'u-owner',
      decisionId: 'ny-no-msgid',
      revision: 1,
    });
    assert.equal(second.ok, false);
    assert.equal(second.delivered, false);
    assert.equal(second.suppressed, true);
    assert.equal(second.suppressedReason, SUPPRESSED_UNKNOWN_NO_BLIND_RESEND);
    assert.equal(second.retryable, false);
    assert.equal(second.noBlindResend, true);
    assert.equal(sendAttempts, 1, 'sender must never be invoked again after unknown status');
  } finally {
    coordinator.close();
  }
});

test('bot-outbound-bridge suppresses IM card delivery when decision is already acted or seen on desktop', async () => {
  const coordinator = createDecisionCoordinator();
  const ledger = createDeliveryLedger({ coordinator });
  try {
    coordinator.register({
      decisionId: 'plan-1',
      kind: 'plan-review',
      objectId: 'plan-1',
      sessionId: 'sess-plan',
      summary: 'Execute refactor',
    });
    coordinator.register({
      decisionId: 'ny-seen-1',
      kind: 'needs_you',
      objectId: 'ny-seen-1',
      sessionId: 'sess-ny',
      summary: 'Confirm token',
    });

    let calls = 0;
    const bridge = createBotOutboundBridge(null, {
      logger: { warn: () => {} },
      deliveryLedger: ledger,
    });
    bridge.registerSender('feishu', async () => {
      calls += 1;
      return { message_id: `om_${calls}` };
    });

    // Desktop acts on plan-1 before IM push fires.
    const acted = coordinator.act('plan-1', 1, 'allow-once', 'act-desktop-1', { userId: 'u-owner' });
    assert.equal(acted.ok, true);

    const planRes = await bridge.sendPlanGateCard({
      groupId: 'grp-1',
      groupName: 'Core Team',
      messageId: 'pm-1',
      steps: [{ botId: 'b1', task: 'Run tests' }],
      channel: 'feishu',
      targetId: 'oc_1',
      targetUserId: 'u-owner',
      decisionId: 'plan-1',
      revision: 1,
    });
    assert.equal(planRes.suppressed, true);
    assert.equal(planRes.suppressedReason, 'decision_already_resolved');
    assert.equal(calls, 0);

    // Desktop marks ny-seen-1 as 'seen' (decision stays open, reminder suppressed).
    coordinator.observe({
      userId: 'u-owner',
      decisionId: 'ny-seen-1',
      objectId: 'ny-seen-1',
      exactRevision: 1,
      state: 'seen',
    });
    assert.equal(coordinator.get('ny-seen-1')?.status, 'open');

    const seenRes = await bridge.sendNeedsYouCard({
      botId: 'bot-1',
      item: { uid: 'ny-seen-1', title: 'Confirm token', revision: 1 },
      channel: 'feishu',
      targetId: 'oc_1',
      targetUserId: 'u-owner',
      decisionId: 'ny-seen-1',
      revision: 1,
    });
    assert.equal(seenRes.suppressed, true);
    assert.equal(seenRes.suppressedReason, 'already_seen_by_user');
    assert.equal(calls, 0);
  } finally {
    coordinator.close();
  }
});

test('standalone local ledger blocks blind resend on non-idempotent transport errors and allows retry on idempotent channels', async () => {
  const localLedger = createLocalDeliveryLedger();
  const bridge = createBotOutboundBridge(null, {
    logger: { warn: () => {} },
    deliveryLedger: localLedger,
  });

  let nonIdempCalls = 0;
  bridge.registerSender('qq', async () => {
    nonIdempCalls += 1;
    throw Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
  });

  const failUnknown = await bridge.deliverReply({
    channel: 'qq',
    targetId: 'qq-user-1',
    text: 'Approval needed',
    decisionId: 'dec-qq-1',
    revision: 1,
  });
  assert.equal(failUnknown.ok, false);
  assert.equal(failUnknown.deliveryStatus, 'unknown');
  assert.equal(failUnknown.retryable, false);
  assert.equal(failUnknown.noBlindResend, true);
  assert.equal(nonIdempCalls, 1);

  const blockedRetry = await bridge.deliverReply({
    channel: 'qq',
    targetId: 'qq-user-1',
    text: 'Approval needed',
    decisionId: 'dec-qq-1',
    revision: 1,
  });
  assert.equal(blockedRetry.suppressed, true);
  assert.equal(blockedRetry.suppressedReason, SUPPRESSED_UNKNOWN_NO_BLIND_RESEND);
  assert.equal(nonIdempCalls, 1);

  // Idempotent channel fails once -> 'failed' (retryable), then succeeds with higher fencingToken -> 'sent', then deduplicates.
  let idempCalls = 0;
  const seenTokens = [];
  bridge.registerSender('feishu', {
    hasIdempotencyOrReconcile: true,
    async deliverReply(payload) {
      idempCalls += 1;
      seenTokens.push(payload.fencingToken);
      if (idempCalls === 1) throw Object.assign(new Error('rate limited'), { code: 'RATE_LIMITED' });
      return { messageId: 'om_feishu_ok_1' };
    },
  });

  const retryable = await bridge.deliverReply({
    channel: 'feishu',
    targetId: 'oc_retry',
    text: 'Plan ready',
    decisionId: 'dec-feishu-1',
    revision: 1,
  });
  assert.equal(retryable.ok, false);
  assert.equal(retryable.deliveryStatus, 'failed');
  assert.equal(retryable.retryable, true);

  const succeeded = await bridge.deliverReply({
    channel: 'feishu',
    targetId: 'oc_retry',
    text: 'Plan ready',
    decisionId: 'dec-feishu-1',
    revision: 1,
  });
  assert.equal(succeeded.ok, true);
  assert.equal(succeeded.deliveryStatus, 'sent');
  assert.equal(succeeded.messageId, 'om_feishu_ok_1');
  assert.equal(seenTokens.length, 2);
  assert.ok(seenTokens[1] > seenTokens[0]);

  const dedup = await bridge.deliverReply({
    channel: 'feishu',
    targetId: 'oc_retry',
    text: 'Plan ready',
    decisionId: 'dec-feishu-1',
    revision: 1,
  });
  assert.equal(dedup.suppressed, true);
  assert.equal(dedup.suppressedReason, 'already_sent');
  assert.equal(idempCalls, 2);
});

test('cross-process auto delivery ledger uses DSH_DESKTOP_INSTALL_URL + internalSecret(DSH_CAPTAIN_CLOUD_CONTROL_TOKEN) and falls back locally without bridge', async (t) => {
  const {
    startDesktopInstallControl,
    stopDesktopInstallControl,
    mintCaptainCloudControlToken,
  } = require('../../../src/main/desktop-install-control.js');
  const { createDecisionLedgerService } = require('../../../src/main/approval-monitor/decision-ledger-service.js');
  const { INTERNAL_SECRETS_KEY, storeInternalSecrets } = require('../../../src/shared/secret.js');

  const prevStore = Reflect.get(globalThis, INTERNAL_SECRETS_KEY);
  const prevUrl = process.env.DSH_DESKTOP_INSTALL_URL;
  const service = createDecisionLedgerService();
  const control = startDesktopInstallControl({
    desktop: { decisionLedger: (payload) => service.handleAction(payload) },
  });
  t.after(() => {
    stopDesktopInstallControl();
    service.close();
    if (prevUrl === undefined) delete process.env.DSH_DESKTOP_INSTALL_URL;
    else process.env.DSH_DESKTOP_INSTALL_URL = prevUrl;
    if (prevStore === undefined) Reflect.deleteProperty(globalThis, INTERNAL_SECRETS_KEY);
    else Reflect.set(globalThis, INTERNAL_SECRETS_KEY, prevStore);
  });

  const { url } = await control.ready;
  const captainToken = mintCaptainCloudControlToken('dsh-whale-host');
  process.env.DSH_DESKTOP_INSTALL_URL = url;
  storeInternalSecrets([['DSH_CAPTAIN_CLOUD_CONTROL_TOKEN', captainToken]]);

  service.coordinator.register({
    decisionId: 'dec-xproc-1',
    kind: 'needs_you',
    objectId: 'dec-xproc-1',
    sessionId: 'sess-xproc',
    summary: 'Cross-process delivery test',
  });

  // Default createBotOutboundBridge (no explicit deliveryLedger) automatically bridges to main process
  const bridge = createBotOutboundBridge(null, { logger: { warn: () => {} } });
  let sendCount = 0;
  bridge.registerSender('feishu', async () => {
    sendCount += 1;
    return { message_id: `om_xproc_${sendCount}` };
  });

  const sent = await bridge.sendNeedsYouCard({
    botId: 'bot-xproc',
    item: { uid: 'dec-xproc-1', title: 'Approve', revision: 1 },
    channel: 'feishu',
    targetId: 'oc_xproc',
    targetUserId: 'u-owner',
    decisionId: 'dec-xproc-1',
    revision: 1,
  });
  assert.equal(sent.ok, true);
  assert.equal(sent.deliveryStatus, 'sent');
  assert.equal(sent.messageId, 'om_xproc_1');
  assert.equal(sendCount, 1);

  // Main-process SQLite ledger recorded the cross-process send!
  const persisted = service.ledger.listClaims({ decisionId: 'dec-xproc-1' });
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].status, 'sent');
  assert.equal(persisted[0].messageId, 'om_xproc_1');

  // Second send is suppressed by main-process SQLite ledger
  const suppressed = await bridge.sendNeedsYouCard({
    botId: 'bot-xproc',
    item: { uid: 'dec-xproc-1', title: 'Approve', revision: 1 },
    channel: 'feishu',
    targetId: 'oc_xproc',
    targetUserId: 'u-owner',
    decisionId: 'dec-xproc-1',
    revision: 1,
  });
  assert.equal(suppressed.suppressed, true);
  assert.equal(suppressed.suppressedReason, 'already_sent');
  assert.equal(sendCount, 1);

  // Without control bridge env/secret, auto ledger seamlessly falls back to local in-memory ledger
  delete process.env.DSH_DESKTOP_INSTALL_URL;
  storeInternalSecrets([]);
  const localSend = await bridge.deliverReply({
    channel: 'feishu',
    targetId: 'oc_xproc',
    text: 'Standalone fallback',
    decisionId: 'dec-local-fallback',
    revision: 1,
  });
  assert.equal(localSend.ok, true);
  assert.equal(localSend.deliveryStatus, 'sent');
  assert.equal(sendCount, 2);
});
