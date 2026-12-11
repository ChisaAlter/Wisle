import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  extractCreatedWebhookSecret,
  formatConnectorError,
  reconcileConnectorsLoad,
  reduceWebhookDeleteConfirm,
  shouldClearRevealedSecret,
} from '../src/shared/bot-connectors-state.js';
import {
  createConnectorsService,
  signWebhookPayload,
} from '../lib/bots/connectors-service.js';

test('extractCreatedWebhookSecret extracts one-time secret for auto-generated and custom secrets without touching storage', () => {
  const autoCreated = extractCreatedWebhookSecret(
    {
      webhook: { id: 'wh_abc123', name: 'CI Alerts', enabled: true, hasSecret: true },
      secret: 'a94f8c2e1b7d4039e6a51c8f02d3b7e491c6a8d2f4e0b3759a1c8e4d6f2b0a37',
    },
    'Fallback Name',
  );
  assert.deepEqual(autoCreated, {
    webhookId: 'wh_abc123',
    name: 'CI Alerts',
    secret: 'a94f8c2e1b7d4039e6a51c8f02d3b7e491c6a8d2f4e0b3759a1c8e4d6f2b0a37',
  });

  const customCreated = extractCreatedWebhookSecret(
    {
      webhook: { id: 'wh_custom1', name: '' },
      secret: '  my-custom-hmac-secret  ',
    },
    'Deploy Hook',
  );
  assert.deepEqual(customCreated, {
    webhookId: 'wh_custom1',
    name: 'Deploy Hook',
    secret: 'my-custom-hmac-secret',
  });

  assert.equal(extractCreatedWebhookSecret({ webhook: { id: 'wh_1', name: 'No Secret' } }), null);
  assert.equal(extractCreatedWebhookSecret({ webhook: { id: 'wh_1' }, secret: '   ' }), null);
  assert.equal(extractCreatedWebhookSecret(null), null);
});

test('shouldClearRevealedSecret clears on bot switch, unmount, dismiss, and matching webhook delete only', () => {
  const revealed = {
    webhookId: 'wh_ci',
    name: 'CI Alerts',
    secret: 'secret-hex-value',
  };

  assert.equal(shouldClearRevealedSecret(null, { type: 'bot-switch' }), false);
  assert.equal(shouldClearRevealedSecret(revealed, { type: 'bot-switch' }), true);
  assert.equal(shouldClearRevealedSecret(revealed, { type: 'unmount' }), true);
  assert.equal(shouldClearRevealedSecret(revealed, { type: 'dismiss' }), true);
  assert.equal(
    shouldClearRevealedSecret(revealed, { type: 'webhook-deleted', webhookId: 'wh_ci' }),
    true,
  );
  assert.equal(
    shouldClearRevealedSecret(revealed, { type: 'webhook-deleted', webhookId: 'wh_other' }),
    false,
  );
});

test('reconcileConnectorsLoad classifies full success, partial RPC failure, and full RPC failure', () => {
  // 1. Full success
  const fullOk = reconcileConnectorsLoad(
    {
      status: 'fulfilled',
      value: {
        botId: 'bot-1',
        imDefault: true,
        imChannels: [
          { kind: 'feishu', configured: true, enabled: true, label: 'Feishu', bound: true, routeBotId: 'bot-1' },
          { kind: 'slack', configured: true, enabled: true, label: 'Slack', bound: false, routeBotId: null },
        ],
        routes: { telegram: 'bot-2' },
        webhooks: [{ id: 'wh_old', name: 'Old', enabled: true, hasSecret: true }],
      },
    },
    {
      status: 'fulfilled',
      value: [{ id: 'wh_1', name: 'CI Alerts', enabled: true, hasSecret: true }],
    },
    'bot-1',
  );
  assert.equal(fullOk.hasData, true);
  assert.equal(fullOk.loadError, null);
  assert.equal(fullOk.webhooksError, null);
  assert.deepEqual(fullOk.toastMessages, []);
  assert.deepEqual(fullOk.routesMap, { telegram: 'bot-2', feishu: 'bot-1' });
  assert.equal(fullOk.webhooks?.length, 1);
  assert.equal(fullOk.webhooks?.[0]?.id, 'wh_1');

  // 2. Partial failure: connectors.list succeeds, webhooks.list fails
  const partialHooksFail = reconcileConnectorsLoad(
    {
      status: 'fulfilled',
      value: {
        botId: 'bot-1',
        imDefault: false,
        imChannels: [
          { kind: 'feishu', configured: true, enabled: true, label: 'Feishu', bound: true },
        ],
        webhooks: [{ id: 'wh_fallback', name: 'Fallback Hook', enabled: true, hasSecret: true }],
      },
    },
    {
      status: 'rejected',
      reason: new Error('webhooks RPC timed out'),
    },
    'bot-1',
  );
  assert.equal(partialHooksFail.hasData, true);
  assert.equal(partialHooksFail.loadError, null);
  assert.equal(partialHooksFail.webhooksError, 'webhooks RPC timed out');
  assert.deepEqual(partialHooksFail.routesMap, { feishu: 'bot-1' });
  assert.equal(partialHooksFail.webhooks?.[0]?.id, 'wh_fallback');
  assert.deepEqual(partialHooksFail.toastMessages, ['webhooks RPC timed out']);

  // 3. Reverse partial failure: connectors.list fails, webhooks.list succeeds
  const partialConnFail = reconcileConnectorsLoad(
    {
      status: 'rejected',
      reason: new Error('connectors daemon offline'),
    },
    {
      status: 'fulfilled',
      value: { webhooks: [{ id: 'wh_2', name: 'Deploy Hook', enabled: true, hasSecret: true }] },
    },
    'bot-1',
  );
  assert.equal(partialConnFail.hasData, false);
  assert.equal(partialConnFail.data, null);
  assert.equal(partialConnFail.loadError, 'connectors daemon offline');
  assert.equal(partialConnFail.webhooksError, null);
  assert.equal(partialConnFail.webhooks?.[0]?.id, 'wh_2');
  assert.deepEqual(partialConnFail.toastMessages, ['connectors daemon offline']);

  // 4. Full failure: both reject with same error message -> deduplicated toast
  const fullFail = reconcileConnectorsLoad(
    { status: 'rejected', reason: new Error('ECONNREFUSED') },
    { status: 'rejected', reason: new Error('ECONNREFUSED') },
    'bot-1',
  );
  assert.equal(fullFail.hasData, false);
  assert.equal(fullFail.loadError, 'ECONNREFUSED');
  assert.equal(fullFail.webhooksError, 'ECONNREFUSED');
  assert.deepEqual(fullFail.toastMessages, ['ECONNREFUSED']);

  assert.equal(formatConnectorError('', 'Fallback error'), 'Fallback error');
});

test('reduceWebhookDeleteConfirm gates deletion behind explicit confirm and resets on cancel or bot switch', () => {
  const hook = { id: 'wh_ci', name: 'CI Alerts' };

  const requested = reduceWebhookDeleteConfirm(null, { type: 'request', hook });
  assert.deepEqual(requested.pending, hook);
  assert.equal(requested.executeDeleteId, null);

  const cancelled = reduceWebhookDeleteConfirm(requested.pending, { type: 'cancel' });
  assert.equal(cancelled.pending, null);
  assert.equal(cancelled.executeDeleteId, null);

  const switched = reduceWebhookDeleteConfirm(requested.pending, { type: 'bot-switch' });
  assert.equal(switched.pending, null);
  assert.equal(switched.executeDeleteId, null);

  const confirmed = reduceWebhookDeleteConfirm(requested.pending, { type: 'confirm' });
  assert.deepEqual(confirmed.pending, hook);
  assert.equal(confirmed.executeDeleteId, 'wh_ci');

  const confirmEmpty = reduceWebhookDeleteConfirm(null, { type: 'confirm' });
  assert.equal(confirmEmpty.executeDeleteId, null);
});

test('connectors-service createWebhook -> listWebhooks -> signWebhookPayload -> verifyInboundWebhook -> deleteWebhook round trip', (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-whale-connectors-'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  const bots = new Map([
    [
      'bot-ops',
      {
        id: 'bot-ops',
        name: 'Ops Bot',
        paused: false,
        chatSessionId: 'sess-ops-home',
        connectors: { webhooks: [] },
      },
    ],
  ]);
  const seenEvents = new Set();
  const service = createConnectorsService({
    dshHome: tmpHome,
    botsStore: {
      getBot: (id) => bots.get(id) ?? null,
      updateBot: (id, patch) => {
        const next = { ...bots.get(id), ...patch };
        bots.set(id, next);
        return next;
      },
    },
    workStore: {
      recordWebhookEvent: ({ webhookId, eventId }) => {
        const key = `${webhookId}:${eventId}`;
        if (seenEvents.has(key)) return { duplicate: true };
        seenEvents.add(key);
        return { duplicate: false };
      },
    },
    eventBus: { emit: () => {} },
  });

  // Create webhook and capture one-time secret
  const now = 1_760_000_000_000;
  const created = service.createWebhook('bot-ops', { name: 'CI Alerts' }, now);
  const revealed = extractCreatedWebhookSecret(created, 'CI Alerts');
  assert.ok(revealed, 'createWebhook must yield a one-time revealed secret');
  assert.equal(revealed.webhookId, created.webhook.id);
  assert.equal(revealed.name, 'CI Alerts');
  assert.match(revealed.secret, /^[0-9a-f]{64}$/);

  // Subsequent listWebhooks strips secret and exposes only hasSecret
  const listed = service.listWebhooks('bot-ops');
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, created.webhook.id);
  assert.equal(listed[0].hasSecret, true);
  assert.equal('secret' in listed[0], false);

  // Inbound request signed with the captured one-time secret succeeds
  const rawBody = JSON.stringify({ event: 'ci.failed', repo: 'Wisle' });
  const timestamp = String(Math.floor(now / 1000));
  const signature = signWebhookPayload({
    secret: revealed.secret,
    timestamp,
    rawBody,
  });

  const verified = service.verifyInboundWebhook({
    webhookId: revealed.webhookId,
    timestamp,
    signature,
    eventId: 'evt-1',
    rawBody,
    now,
  });
  assert.equal(verified.ok, true);
  assert.equal(verified.botId, 'bot-ops');

  // Unsigned request is rejected
  const unsigned = service.verifyInboundWebhook({
    webhookId: revealed.webhookId,
    timestamp,
    signature: '',
    eventId: 'evt-2',
    rawBody,
    now,
  });
  assert.equal(unsigned.ok, false);
  assert.equal(unsigned.status, 400);

  // Wrong signature is rejected
  const badSig = service.verifyInboundWebhook({
    webhookId: revealed.webhookId,
    timestamp,
    signature: '0'.repeat(64),
    eventId: 'evt-3',
    rawBody,
    now,
  });
  assert.equal(badSig.ok, false);
  assert.equal(badSig.status, 401);

  // Deleting the webhook immediately invalidates inbound requests and clears revealed secret
  const delRes = service.deleteWebhook('bot-ops', revealed.webhookId);
  assert.equal(delRes.deleted, true);
  assert.equal(
    shouldClearRevealedSecret(revealed, { type: 'webhook-deleted', webhookId: revealed.webhookId }),
    true,
  );
  const afterDelete = service.verifyInboundWebhook({
    webhookId: revealed.webhookId,
    timestamp,
    signature,
    eventId: 'evt-4',
    rawBody,
    now,
  });
  assert.equal(afterDelete.ok, false);
  assert.equal(afterDelete.status, 404);
});
