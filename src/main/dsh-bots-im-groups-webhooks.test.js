'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const BOTS_LIB_DIR = path.resolve(__dirname, '../../vendor/dsh-whale/lib/bots');
const DSH_IM_SHARED_DIR = path.resolve(__dirname, '../../vendor/dsh-im/src/channels/shared');
const DSH_IM_HOST_INDEX = path.resolve(__dirname, '../../vendor/dsh-im/plugin-src/host/index.mjs');

function importBots(file) {
  return import(pathToFileURL(path.join(BOTS_LIB_DIR, file)).href);
}

function importImShared(file) {
  return import(pathToFileURL(path.join(DSH_IM_SHARED_DIR, file)).href);
}

async function withTempDir(prefix, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `whale-w2c-${prefix}-`));
  const closers = [];
  const onClose = (cb) => closers.push(cb);
  try {
    return await fn({ root, onClose });
  } finally {
    for (let i = closers.length - 1; i >= 0; i -= 1) {
      try { await closers[i](); } catch { /* Best-effort test teardown. */ }
    }
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false, `Temp root leaked: ${root}`);
  }
}

function makeFakeSsePair(url = '/dsh-bots/events', headers = {}) {
  const req = new EventEmitter();
  req.url = url;
  req.headers = headers;
  const res = new EventEmitter();
  res.chunks = [];
  res.statusCode = null;
  res.writableEnded = false;
  res.destroyed = false;
  res.writeHead = (code) => { res.statusCode = code; };
  res.flushHeaders = () => {};
  res.write = (chunk) => {
    if (res.writableEnded || res.destroyed) throw new Error('closed');
    res.chunks.push(String(chunk));
    return true;
  };
  res.end = () => {
    res.writableEnded = true;
    res.emit('close');
  };
  return { req, res };
}

test('9-channel dsh-im config inspection, multi-bot im-routes.json routing, legacy fallback, and legacy-compat launch route', async () => {
  const { openBotsDatabase } = await importBots('db.js');
  const { createWorkStore } = await importBots('work-store.js');
  const { createBotsEventBus } = await importBots('event-bus.js');
  const { createConnectorsService, inspectLocalImChannels } = await importBots('connectors-service.js');
  const { createLegacyCompat } = await importBots('legacy-compat.js');
  const { botMetaDir, imRoutesPath } = await importBots('fs-home.js');
  const {
    currentWhaleSessionResolution,
    resolveImBotRoute,
    sharedWhaleSessionId,
    whaleSessionResolution,
  } = await importImShared('whale-session.mjs');

  await withTempDir('im-routes', async ({ root, onClose }) => {
    const dshHome = path.join(root, 'dsh-home');
    fs.mkdirSync(dshHome, { recursive: true });

    // Populate configs across real dsh-im paths (integrations/dsh-im/ and integrations/dsh-<kind>/)
    fs.mkdirSync(path.join(dshHome, 'integrations', 'dsh-feishu'), { recursive: true });
    fs.writeFileSync(
      path.join(dshHome, 'integrations', 'dsh-feishu', 'config.json'),
      JSON.stringify({ version: 2, bots: [{ id: 'fs-acc-1', appId: 'cli_a', botName: 'Feishu Alpha' }] }),
      'utf8',
    );
    fs.mkdirSync(path.join(dshHome, 'integrations', 'dsh-weixin'), { recursive: true });
    fs.writeFileSync(
      path.join(dshHome, 'integrations', 'dsh-weixin', 'config.json'),
      JSON.stringify({ version: 1, accounts: [{ botId: 'wx_123', accountId: 'wx-acct-1' }] }),
      'utf8',
    );
    fs.mkdirSync(path.join(dshHome, 'integrations', 'dsh-im', 'whatsapp'), { recursive: true });
    fs.writeFileSync(
      path.join(dshHome, 'integrations', 'dsh-im', 'whatsapp', 'config.json'),
      JSON.stringify({ version: 1, bots: [{ botId: 'wa_1', name: 'WA Bot' }] }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dshHome, 'integrations', 'dsh-im', 'config.json'),
      JSON.stringify({ channels: { qq: { enabled: true, bots: [{ botId: 'qq_1' }] }, telegram: { enabled: true } } }),
      'utf8',
    );

    const inspected = inspectLocalImChannels(dshHome);
    assert.equal(inspected.length, 9);
    assert.deepEqual(
      inspected.map((c) => c.kind),
      ['feishu', 'wecom', 'dingtalk', 'telegram', 'discord', 'slack', 'qq', 'weixin', 'whatsapp'],
    );
    assert.equal(inspected.find((c) => c.kind === 'feishu').configured, true);
    assert.equal(inspected.find((c) => c.kind === 'feishu').accounts[0].accountId, 'fs-acc-1');
    assert.equal(inspected.find((c) => c.kind === 'weixin').configured, true);
    assert.equal(inspected.find((c) => c.kind === 'whatsapp').configured, true);
    assert.equal(inspected.find((c) => c.kind === 'qq').configured, true);
    assert.equal(inspected.find((c) => c.kind === 'telegram').configured, true);
    assert.equal(inspected.find((c) => c.kind === 'discord').configured, false);

    // Setup bots store + connectors + legacy compat
    const dbHandle = openBotsDatabase({ dshHome });
    onClose(() => dbHandle.close());
    const workStore = createWorkStore(dbHandle.db);
    const eventBus = createBotsEventBus();
    onClose(() => eventBus.close());

    const botA = dbHandle.bots.insertBot({
      id: 'bot-a',
      name: 'Captain',
      folder: 'captain',
      chatSessionId: 'sess-home-a',
      imDefault: true,
      launch: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' },
    });
    const botB = dbHandle.bots.insertBot({
      id: 'bot-b',
      name: 'OpsBot',
      folder: 'ops-bot',
      chatSessionId: 'sess-home-b',
      imDefault: false,
    });
    dbHandle.bots.updateGlobalConfig({ petBotId: botA.id });

    const connectors = createConnectorsService({ dshHome, botsStore: dbHandle.bots, workStore, eventBus });
    const legacy = createLegacyCompat({
      dshHome,
      botsStore: dbHandle.bots,
      botsService: {
        updateBot: async (id, patch) => dbHandle.bots.updateBot(id, patch),
        updateGlobalSettings: (patch) => dbHandle.bots.updateGlobalConfig(patch),
      },
      sessionRuntime: {
        openHomeChat: async (botId) => ({ sessionId: dbHandle.bots.getBot(botId).chatSessionId, created: false }),
        applyLaunchModel: async () => {},
      },
    });

    // Legacy settings projection writes data/whale/settings.json using unified resolveBotLaunchRoute
    legacy.syncLegacySettingsProjection(botA);
    const legacySettings = legacy.getLegacySettings();
    assert.equal(legacySettings.modelProvider, 'deepseek');
    assert.equal(legacySettings.modelModel, 'deepseek-reasoner');
    assert.equal(legacySettings.modelReasoningEffort, 'high');

    // Before im-routes.json exists, whale-session.mjs falls back 100% to data/whale/settings.json
    assert.equal(resolveImBotRoute({ home: dshHome, channel: 'feishu' }), null);
    const fallbackRes = currentWhaleSessionResolution(null, { home: dshHome, channel: 'feishu' });
    assert.equal(fallbackRes.sessionId, 'sess-home-a');

    // Configure multi-bot IM routes: channel-level feishu -> botA, specific feishu:fs-acc-1 -> botB
    connectors.setChannelBotRoute({ channel: 'feishu', botId: botA.id });
    connectors.setChannelBotRoute({ channel: 'feishu', accountId: 'fs-acc-1', botId: botB.id });
    assert.equal(fs.existsSync(imRoutesPath(botMetaDir(dshHome))), true);

    const routeList = connectors.listChannelBotRoutes();
    assert.equal(routeList.items.length, 2);

    // Exact account match routes to botB; channel-level match routes to botA; unmapped channel falls back to settings.json
    const exactMatch = currentWhaleSessionResolution(null, { home: dshHome, channel: 'feishu', accountId: 'fs-acc-1' });
    assert.equal(exactMatch.sessionId, 'sess-home-b');
    assert.equal(exactMatch.botId, 'bot-b');
    assert.equal(exactMatch.routeKey, 'feishu:fs-acc-1');

    const channelMatch = currentWhaleSessionResolution('dsh-bot', { home: dshHome, channel: 'feishu', accountId: 'other-acc' });
    assert.equal(channelMatch.sessionId, 'sess-home-a');
    assert.equal(channelMatch.routeKey, 'feishu');

    const harnessStub = { agentPresetSettings: async () => ({ agentPreset: 'whale-girl' }) };
    const sharedB = await sharedWhaleSessionId(harnessStub, { home: dshHome, channel: 'feishu', accountId: 'fs-acc-1' });
    assert.equal(sharedB, 'sess-home-b');

    const unmapped = await whaleSessionResolution(harnessStub, { home: dshHome, channel: 'telegram' });
    assert.equal(unmapped.sessionId, 'sess-home-a');

    // Legacy compat resolves routed bot and syncs sessionId updates into im-routes.json
    assert.equal(legacy.resolveImBot({ channel: 'feishu', accountId: 'fs-acc-1' }).id, 'bot-b');
    assert.equal(legacy.resolveImBot({ channel: 'discord' }).id, 'bot-a');
    const updatedBotB = dbHandle.bots.updateBot('bot-b', { chatSessionId: 'sess-home-b-v2' });
    assert.equal(legacy.syncImRoutesForBot(updatedBotB), true);
    assert.equal(
      currentWhaleSessionResolution(null, { home: dshHome, channel: 'feishu', accountId: 'fs-acc-1' }).sessionId,
      'sess-home-b-v2',
    );

    // Unbinding route removes it cleanly and falls back to channel route
    connectors.setChannelBotRoute({ channel: 'feishu', accountId: 'fs-acc-1', botId: null });
    assert.equal(
      currentWhaleSessionResolution(null, { home: dshHome, channel: 'feishu', accountId: 'fs-acc-1' }).sessionId,
      'sess-home-a',
    );
  });
});

test('dsh-im bot-outbound-bridge mounts on host startup, builds Needs You cards, and reports honest delivery results', async () => {
  const {
    createBotOutboundBridge,
    getActiveBotOutboundBridge,
    setActiveBotOutboundBridge,
  } = await importImShared('bot-outbound-bridge.mjs');
  const { createImHostPlugin } = await import(pathToFileURL(DSH_IM_HOST_INDEX).href);

  // 1. Disconnected channel reports honest delivered: false
  const deliveredPayloads = [];
  const bridge = createBotOutboundBridge(null);
  const disconnected = await bridge.deliverReply({
    botId: 'bot-1',
    channel: 'feishu',
    targetId: 'oc_123',
    text: 'Hello',
  });
  assert.equal(disconnected.ok, false);
  assert.equal(disconnected.delivered, false);
  assert.equal(disconnected.code, 'channel_not_connected');

  // 2. Feishu Needs You card builds Schema 2.0 interactive card JSON and delivers
  bridge.registerSender('feishu', async (payload) => {
    deliveredPayloads.push(payload);
    return { messageId: 'om_card_1' };
  });
  const cardRes = await bridge.sendNeedsYouCard({
    botId: 'bot-1',
    channel: 'feishu',
    targetId: 'oc_123',
    item: { uid: 'item-42', title: '批准发版', summary: 'v2.3.0 准备就绪', botName: 'Release Captain' },
  });
  assert.equal(cardRes.ok, true);
  assert.equal(cardRes.delivered, true);
  assert.equal(cardRes.messageId, 'om_card_1');
  assert.equal(cardRes.cardKind, 'needs_you');
  const cardJson = JSON.parse(deliveredPayloads[0].card.content);
  assert.equal(cardJson.schema, '2.0');
  assert.match(cardJson.header.title.content, /批准发版/);

  // 3. Telegram sender reuses TelegramApi with injected fetchImpl
  const tgRequests = [];
  bridge.registerSender('telegram', {
    token: '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ12345',
    fetchImpl: async (url, init) => {
      tgRequests.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 77 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  const tgRes = await bridge.deliverReply({
    botId: 'bot-1',
    channel: 'telegram',
    targetId: '987654',
    text: 'Build succeeded',
  });
  assert.equal(tgRes.ok, true);
  assert.equal(tgRes.delivered, true);
  assert.equal(tgRequests.length, 1);
  assert.equal(tgRequests[0].body.chat_id, '987654');

  // 4. Host plugin startup mounts outbound bridge and cleans up on effect dispose
  const disposes = [];
  const fakeCtx = {
    effect: (fn) => {
      const clean = fn();
      if (typeof clean === 'function') disposes.push(clean);
    },
    logger: () => ({ error: () => {}, warn: () => {}, info: () => {} }),
  };
  const noop = async () => {};
  const hostPlugin = createImHostPlugin({
    applyFeishu: noop, applyWeixin: noop, applyDingtalk: noop, applyWecom: noop,
    applyQq: noop, applySlack: noop, applyTelegram: noop, applyDiscord: noop,
    applyWhatsapp: noop, applyOffice: noop,
    singleOwnerGate: { status: () => ({}) },
  });
  await hostPlugin.apply(fakeCtx, {});
  const mounted = getActiveBotOutboundBridge(fakeCtx);
  assert.ok(mounted && typeof mounted.deliverReply === 'function' && typeof mounted.sendNeedsYouCard === 'function');
  for (const fn of disposes) fn();
  assert.equal(getActiveBotOutboundBridge(), null);
  setActiveBotOutboundBridge(null);
});

test('dsh-whale BotsRuntime registers Needs You action handler on dsh-im outbound bridge for approve and snooze across mount orders', async () => {
  const { createBotsRuntime, mountBotsIntoHost } = await importBots('runtime.js');
  const { createBotOutboundBridge, setActiveBotOutboundBridge } = await importImShared('bot-outbound-bridge.mjs');
  const { FeishuHarnessBridge } = await import(
    pathToFileURL(path.resolve(__dirname, '../../vendor/dsh-im/src/channels/feishu/bridge.mjs')).href
  );
  const { SingleOwnerAccessGate } = await importImShared('single-owner-gate.mjs');

  // Case 1: explicit imOutboundBridge on createBotsRuntime handles approve (questionEvent & status-only) + snooze + closed/missing guards
  // ONLY for verified paired owners persisted in SingleOwnerAccessGate.
  await withTempDir('needs-you-rt', async ({ root, onClose }) => {
    const accessPath = path.join(root, 'integrations', 'dsh-im', 'single-owner-access.json');
    const ownerGate = new SingleOwnerAccessGate({ path: accessPath, home: root });
    await ownerGate.setOwner({
      channel: 'feishu',
      botId: 'feishu-main',
      platformUserId: 'ou_owner',
      source: 'paired',
    });

    const bridge = createBotOutboundBridge(null, { logger: { warn: () => {} } });
    const woken = [];
    const rt = createBotsRuntime({
      dshHome: root,
      allowLegacyMigration: false,
      enableSchedulers: false,
      enableFolderWatcher: false,
      autoRecovery: false,
      imOutboundBridge: bridge,
      wakeBot: async (payload) => {
        woken.push(payload);
        return { ok: true };
      },
    });
    onClose(() => rt.close());

    const bot = (await rt.http.invokeRpc('bots.create', { name: 'NeedsYouBot' })).bot;
    rt.connectorsService.setChannelBotRoute({ channel: 'feishu', accountId: 'feishu-main', botId: bot.id });
    const itemWithAsk = rt.itemsStore.add({
      ownerBotId: bot.id,
      chatId: 'chat-home',
      source: { kind: 'home', title: null },
      title: 'Confirm deployment',
      status: 'needs_you',
      ask: { questions: [{ prompt: 'Deploy now?', options: [{ label: 'Approve' }, { label: 'Later' }] }] },
    }, { kind: 'bot', botId: bot.id, chatId: 'chat-home' }).item;

    const itemNoAsk = rt.itemsStore.add({
      ownerBotId: bot.id,
      chatId: 'chat-home',
      source: { kind: 'home', title: null },
      title: 'Confirm cleanup',
      status: 'needs_you',
    }, { kind: 'bot', botId: bot.id, chatId: 'chat-home' }).item;

    const itemToSnooze = rt.itemsStore.add({
      ownerBotId: bot.id,
      chatId: 'chat-home',
      source: { kind: 'home', title: null },
      title: 'Review weekly digest',
      status: 'needs_you',
    }, { kind: 'bot', botId: bot.id, chatId: 'chat-home' }).item;

    const approveAskRes = await bridge.dispatchNeedsYouAction({
      action: 'needs_you_approve',
      botId: bot.id,
      itemUid: itemWithAsk.uid,
      channel: 'feishu',
      accountId: 'feishu-main',
      operatorId: 'ou_owner',
      chatType: 'p2p',
      verifiedOwner: true,
      messageId: 'om-ask-1',
    });
    assert.equal(approveAskRes.ok, true);
    assert.equal(approveAskRes.handled, true);
    // Answering a needs_you question via ownerComment moves the item to 'planned' (queued for leased execution) without inline 'working' mutation.
    assert.equal(rt.itemsStore.get(itemWithAsk.uid).status, 'planned');

    const approveStatusRes = await bridge.dispatchNeedsYouAction({
      action: 'needs_you_approve',
      botId: bot.id,
      itemUid: itemNoAsk.uid,
      channel: 'feishu',
      accountId: 'feishu-main',
      operatorId: 'ou_owner',
      chatType: 'p2p',
      verifiedOwner: true,
      messageId: 'om-status-1',
    });
    assert.equal(approveStatusRes.ok, true);
    assert.equal(rt.itemsStore.get(itemNoAsk.uid).status, 'working');

    const snoozeRes = await bridge.dispatchNeedsYouAction({
      action: 'needs_you_snooze',
      botId: bot.id,
      itemUid: itemToSnooze.uid,
      channel: 'feishu',
      accountId: 'feishu-main',
      operatorId: 'ou_owner',
      chatType: 'p2p',
      verifiedOwner: true,
    });
    assert.equal(snoozeRes.ok, true);
    assert.equal(snoozeRes.handled, true);
    const snoozedItem = rt.itemsStore.get(itemToSnooze.uid);
    assert.equal(snoozedItem.status, 'needs_you');
    assert.ok(Number.isInteger(snoozedItem.snoozedUntil) && snoozedItem.snoozedUntil > Date.now());

    // Wait one microtask tick for owed-mail reconcile wakeBot callback.
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(woken.length >= 1, 'Approving needs_you item should trigger owed-mail wake');

    // Missing and closed items fail cleanly as handled errors for verified owner.
    const missingRes = await bridge.dispatchNeedsYouAction({
      action: 'needs_you_approve',
      itemUid: 'missing-uid-999',
      channel: 'feishu',
      accountId: 'feishu-main',
      operatorId: 'ou_owner',
      chatType: 'p2p',
      verifiedOwner: true,
    });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.handled, true);
    assert.equal(missingRes.code, 'not_found');

    rt.itemsStore.close(itemWithAsk.uid, { status: 'done' }, { kind: 'owner' });
    const closedRes = await bridge.dispatchNeedsYouAction({
      action: 'needs_you_approve',
      itemUid: itemWithAsk.uid,
      channel: 'feishu',
      accountId: 'feishu-main',
      operatorId: 'ou_owner',
      chatType: 'p2p',
      verifiedOwner: true,
    });
    assert.equal(closedRes.ok, false);
    assert.equal(closedRes.handled, true);
    assert.equal(closedRes.code, 'item_closed');

    // Closing runtime unregisters its Needs You action handler.
    rt.close();
    const afterClose = await bridge.dispatchNeedsYouAction({
      action: 'needs_you_snooze',
      itemUid: itemToSnooze.uid,
      channel: 'feishu',
      accountId: 'feishu-main',
      operatorId: 'ou_owner',
      chatType: 'p2p',
      verifiedOwner: true,
    });
    assert.equal(afterClose.handled, false);
    assert.equal(afterClose.code, 'no_action_handler');
  });

  // Case 2: mountBotsIntoHost mounted BEFORE dsh-im sets active bridge still wires Feishu card callbacks end-to-end.
  await withTempDir('needs-you-e2e', async ({ root, onClose }) => {
    setActiveBotOutboundBridge(null);
    onClose(() => setActiveBotOutboundBridge(null));

    const hostEffects = [];
    const hostCtx = {
      effect(cb) {
        const res = typeof cb === 'function' ? cb() : cb;
        if (typeof res === 'function') hostEffects.push(res);
      },
      webServer: { register: () => () => {} },
      inject: () => {},
    };
    const mounted = mountBotsIntoHost(hostCtx, { home: root, allowLegacyMigration: false });
    onClose(() => {
      for (const fn of hostEffects) fn();
      mounted.close();
    });

    const rt = mounted.ensureRuntime();
    const bot = (await rt.http.invokeRpc('bots.create', { name: 'FeishuBot' })).bot;
    rt.connectorsService.setChannelBotRoute({ channel: 'feishu', accountId: 'feishu-main', botId: bot.id });
    const pendingItem = rt.itemsStore.add({
      ownerBotId: bot.id,
      chatId: 'chat-home',
      source: { kind: 'home', title: null },
      title: 'Approve Feishu action',
      status: 'needs_you',
    }, { kind: 'bot', botId: bot.id, chatId: 'chat-home' }).item;

    // Activate dsh-im outbound bridge AFTER mountBotsIntoHost.
    const lateBridge = createBotOutboundBridge(null, { logger: { warn: () => {} } });
    setActiveBotOutboundBridge(lateBridge);

    const gate = new SingleOwnerAccessGate({
      path: path.join(root, 'integrations', 'dsh-im', 'single-owner-access.json'),
      home: root,
    });
    await gate.setOwner({
      channel: 'feishu',
      botId: 'feishu-main',
      platformUserId: 'ou_owner_e2e',
      source: 'paired',
    });
    const botGate = gate.createBotGate({
      channel: 'feishu',
      botId: 'feishu-main',
      getBotConfig: () => ({ ownerOpenIds: ['ou_owner_e2e'] }),
      getPreset: () => 'dsh-bot',
      home: root,
    });
    const sent = [];
    const seen = new Set();
    const fsBridge = new FeishuHarnessBridge({
      botId: 'feishu-main',
      outboundBridge: lateBridge,
      client: {
        im: {
          v1: {
            message: {
              create: async (req) => {
                sent.push(req?.data?.content ?? '');
                return { code: 0, data: { message_id: `out-${sent.length}` } };
              },
            },
          },
        },
      },
      harness: { accessGate: botGate, ensureRunning: async () => {}, ask: async () => ({ text: 'ok' }) },
      state: {
        hasSeen: (id) => seen.has(id),
        markSeen: async (id) => { seen.add(id); },
        sessionFor: () => 'sess-e2e',
        setSession: async () => {},
        clearSession: async () => {},
      },
      status: { messagesReceived: 0, messagesReplied: 0, messagesRejected: 0 },
      allowedSenderOpenIds: new Set(['ou_owner_e2e']),
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    });

    await fsBridge.onCardAction({
      event_id: 'evt-e2e-approve',
      operator: { open_id: 'ou_owner_e2e' },
      action: { value: { action: 'needs_you_approve', botId: bot.id, itemUid: pendingItem.uid } },
      context: { open_message_id: 'om-e2e-1', open_chat_id: 'oc_p2p', chat_type: 'p2p' },
    });
    await fsBridge.waitForIdle();

    assert.equal(rt.itemsStore.get(pendingItem.uid).status, 'working');
    assert.ok(sent.some((body) => body.includes('已批准')));
  });
});

test('Webhook HMAC-SHA256 verification: valid signature, ±300s skew, replay blocking, and 30 req/min rate limit', async () => {
  const { openBotsDatabase } = await importBots('db.js');
  const { createWorkStore } = await importBots('work-store.js');
  const { createBotsEventBus } = await importBots('event-bus.js');
  const { createConnectorsService, signWebhookPayload } = await importBots('connectors-service.js');
  const { botMetaDir, readWebhookCredentials } = await importBots('fs-home.js');

  await withTempDir('webhooks', async ({ root, onClose }) => {
    const dbHandle = openBotsDatabase({ dshHome: root });
    onClose(() => dbHandle.close());
    const workStore = createWorkStore(dbHandle.db);
    const eventBus = createBotsEventBus();
    onClose(() => eventBus.close());

    const bot = dbHandle.bots.insertBot({ id: 'bot-wh', name: 'HookBot', folder: 'hook-bot' });
    const connectors = createConnectorsService({
      dshHome: root,
      botsStore: dbHandle.bots,
      workStore,
      eventBus,
    });

    const created = connectors.createWebhook(bot.id, { name: 'CI Deploy', automationId: 'auto-1' });
    const webhookId = created.webhook.id;
    const secret = created.secret;
    assert.ok(secret && secret.length === 64);
    assert.equal(created.webhook.hasSecret, true);
    assert.equal('secret' in created.webhook, false);

    // Raw secret lives ONLY in _meta/bot-credentials/webhooks.json, never on bot record
    const storedCreds = readWebhookCredentials(botMetaDir(root));
    assert.equal(storedCreds[webhookId].secret, secret);
    const rawBot = dbHandle.bots.getBot(bot.id);
    assert.equal(rawBot.connectors.webhooks[0].secret, undefined);

    const nowMs = 1_760_000_000_000;
    const tsSec = Math.floor(nowMs / 1000);
    const rawBody = JSON.stringify({ ref: 'refs/heads/main', commit: 'abc123' });
    const validSig = signWebhookPayload({ secret, timestamp: tsSec, rawBody });

    // 1. Valid signed webhook accepted (pure verification: zero SQLite mutation)
    const okRes = connectors.verifyInboundWebhook({
      webhookId,
      timestamp: tsSec,
      signature: `sha256=${validSig}`,
      eventId: 'evt-1',
      rawBody,
      now: nowMs,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.botId, bot.id);
    assert.equal(okRes.automationId, 'auto-1');
    assert.equal(okRes.signatureTs, tsSec);
    assert.equal(typeof okRes.payloadSha256, 'string');
    assert.equal(workStore.listWebhookEvents({ webhookId }).length, 0);

    // 2. Atomic single-SQLite-TX dedup: identical payload -> duplicate:true; mismatched payload -> 409 conflict
    const firstIngest = workStore.ingestWebhookEventAtomic({
      botId: okRes.botId,
      webhookId: okRes.webhookId,
      eventId: okRes.eventId,
      signatureTs: okRes.signatureTs,
      payloadSha256: okRes.payloadSha256,
      automationId: okRes.automationId,
      status: 'dispatched',
      claims: [{ automationId: 'auto-1', botId: bot.id, slotAt: nowMs, runId: 'run-1' }],
    }, nowMs);
    assert.equal(firstIngest.ok, true);
    assert.equal(firstIngest.duplicate, false);
    assert.equal(firstIngest.claims.length, 1);

    const replayIngest = workStore.ingestWebhookEventAtomic({
      botId: okRes.botId,
      webhookId: okRes.webhookId,
      eventId: okRes.eventId,
      signatureTs: okRes.signatureTs,
      payloadSha256: okRes.payloadSha256,
      automationId: okRes.automationId,
      status: 'dispatched',
      claims: [{ automationId: 'auto-1', botId: bot.id, slotAt: nowMs + 1000, runId: 'run-2' }],
    }, nowMs + 1000);
    assert.equal(replayIngest.ok, true);
    assert.equal(replayIngest.duplicate, true);
    assert.equal(replayIngest.conflict, false);
    assert.equal(replayIngest.claims.length, 0);

    const conflictIngest = workStore.ingestWebhookEventAtomic({
      botId: okRes.botId,
      webhookId: okRes.webhookId,
      eventId: okRes.eventId,
      signatureTs: okRes.signatureTs,
      payloadSha256: 'f'.repeat(64),
      automationId: okRes.automationId,
      status: 'dispatched',
      claims: [{ automationId: 'auto-1', botId: bot.id, slotAt: nowMs + 2000, runId: 'run-3' }],
    }, nowMs + 2000);
    assert.equal(conflictIngest.ok, false);
    assert.equal(conflictIngest.status, 409);
    assert.equal(conflictIngest.conflict, true);
    assert.equal(conflictIngest.code, 'payload_conflict');
    assert.equal(conflictIngest.expectedPayloadSha256, okRes.payloadSha256);
    assert.equal(conflictIngest.receivedPayloadSha256, 'f'.repeat(64));

    // 3. Invalid signature rejected with 401
    const badSig = connectors.verifyInboundWebhook({
      webhookId,
      timestamp: tsSec,
      signature: '0'.repeat(64),
      eventId: 'evt-2',
      rawBody,
      now: nowMs + 2000,
    });
    assert.equal(badSig.ok, false);
    assert.equal(badSig.status, 401);
    assert.equal(badSig.code, 'invalid_signature');

    // 4. Timestamp outside ±300s window rejected with 401
    const staleTs = tsSec - 305;
    const staleSig = signWebhookPayload({ secret, timestamp: staleTs, rawBody });
    const staleRes = connectors.verifyInboundWebhook({
      webhookId,
      timestamp: staleTs,
      signature: staleSig,
      eventId: 'evt-3',
      rawBody,
      now: nowMs + 3000,
    });
    assert.equal(staleRes.ok, false);
    assert.equal(staleRes.status, 401);
    assert.equal(staleRes.code, 'timestamp_out_of_window');

    // 5. Per-hook rate limit (30 req/min) blocks 31st call in same minute and recovers after 60s
    const hook2 = connectors.createWebhook(bot.id, { name: 'RateTest' });
    const t0 = nowMs + 100_000;
    const s0 = Math.floor(t0 / 1000);
    const sig2 = signWebhookPayload({ secret: hook2.secret, timestamp: s0, rawBody });
    for (let i = 0; i < 30; i += 1) {
      const r = connectors.verifyInboundWebhook({
        webhookId: hook2.webhook.id,
        timestamp: s0,
        signature: sig2,
        eventId: `rate-evt-${i}`,
        rawBody,
        now: t0 + i * 10,
      });
      assert.equal(r.ok, true, `Request #${i + 1} should succeed`);
    }
    const limited = connectors.verifyInboundWebhook({
      webhookId: hook2.webhook.id,
      timestamp: s0,
      signature: sig2,
      eventId: 'rate-evt-30',
      rawBody,
      now: t0 + 500,
    });
    assert.equal(limited.ok, false);
    assert.equal(limited.status, 429);
    assert.equal(limited.code, 'rate_limited');

    const afterWindow = t0 + 61_000;
    const sAfter = Math.floor(afterWindow / 1000);
    const sigAfter = signWebhookPayload({ secret: hook2.secret, timestamp: sAfter, rawBody });
    const recovered = connectors.verifyInboundWebhook({
      webhookId: hook2.webhook.id,
      timestamp: sAfter,
      signature: sigAfter,
      eventId: 'rate-evt-31',
      rawBody,
      now: afterWindow,
    });
    assert.equal(recovered.ok, true);

    // 6. Delete webhook wipes stored secret
    const del = connectors.deleteWebhook(bot.id, webhookId);
    assert.equal(del.deleted, true);
    assert.equal(readWebhookCredentials(botMetaDir(root))[webhookId], undefined);
  });
});

test('Group Coordinator Plan-Gate (awaiting_approval -> approveGroupPlan concurrency<=3, depth<=6, cycle guard) + image passthrough', async () => {
  const { openBotsDatabase } = await importBots('db.js');
  const { createGroupsStore } = await importBots('groups-store.js');
  const { createBotsEventBus } = await importBots('event-bus.js');
  const { createGroupsService, validatePlanSteps } = await importBots('groups-service.js');

  await withTempDir('groups-plan-gate', async ({ root, onClose }) => {
    const dbHandle = openBotsDatabase({ dshHome: root });
    onClose(() => dbHandle.close());
    const groupsStore = createGroupsStore(dbHandle.db);
    const eventBus = createBotsEventBus();
    onClose(() => eventBus.close());

    const coord = dbHandle.bots.insertBot({ id: 'b-coord', name: 'Coordinator', folder: 'coord' });
    const members = [];
    for (let i = 1; i <= 5; i += 1) {
      members.push(dbHandle.bots.insertBot({ id: `b-w${i}`, name: `Worker${i}`, folder: `w${i}` }));
    }

    let inFlight = 0;
    let peakConcurrency = 0;
    const turnLog = [];
    const sessionToBot = new Map();

    const sessionRuntime = {
      async startSideChat(botId, opts) {
        sessionToBot.set(opts.sessionId, botId);
        return { sessionId: opts.sessionId };
      },
      async runSingleTurn(sessionId, prompt, opts = {}) {
        const botId = sessionToBot.get(sessionId);
        turnLog.push({ botId, prompt, images: opts.images ?? null });
        if (botId === coord.id && prompt.includes('Coordinator Plan Phase 1')) {
          return {
            ok: true,
            reply: JSON.stringify({
              summary: 'Split across 5 workers',
              steps: members.map((m, idx) => ({
                stepId: `s${idx + 1}`,
                botId: m.id,
                task: `Subtask ${idx + 1}`,
                dependsOn: idx === 4 ? ['s1'] : [],
              })),
            }),
          };
        }
        if (botId === coord.id && prompt.includes('Coordinator Phase 2 Summary')) {
          return { ok: true, reply: 'All 5 worker tasks completed and summarized.' };
        }
        inFlight += 1;
        peakConcurrency = Math.max(peakConcurrency, inFlight);
        await new Promise((r) => setTimeout(r, 25));
        inFlight -= 1;
        return { ok: true, reply: `Done by ${botId}` };
      },
    };

    const groupsService = createGroupsService({
      botsStore: dbHandle.bots,
      groupsStore,
      sessionRuntime,
      eventBus,
    });

    const grp = groupsService.create({
      name: 'Fleet Room',
      botIds: [coord.id, ...members.map((m) => m.id)],
      replyMode: { kind: 'coordinator', coordinatorBotId: coord.id },
    });
    assert.deepEqual(grp.replyMode, { kind: 'coordinator', coordinatorBotId: coord.id });
    assert.equal(grp.memberSessionIds.__replyModeCoordinatorBotId__, undefined);

    // Phase 1: send message with image attachment -> stops at awaiting_approval without running workers
    const p1 = await groupsService.send({
      groupId: grp.id,
      text: 'Audit release checklist',
      images: [{ path: '/tmp/screenshot.png', name: 'screenshot.png', mimeType: 'image/png' }],
      waitForReplies: true,
    });
    assert.equal(p1.message.planGate.status, 'awaiting_approval');
    assert.equal(p1.message.planGate.steps.length, 5);
    assert.equal(p1.message.images.length, 1);
    assert.equal(turnLog.length, 1);
    assert.equal(turnLog[0].botId, coord.id);
    assert.equal(turnLog[0].images.length, 1);
    assert.equal(turnLog[0].images[0].path, '/tmp/screenshot.png');

    // Phase 2: approveGroupPlan runs all 5 workers with concurrency <= 3, then coordinator summary
    const p2 = await groupsService.approveGroupPlan(grp.id, p1.message.id);
    assert.equal(p2.planGate.status, 'completed');
    assert.equal(p2.results.length, 5);
    assert.ok(peakConcurrency >= 2 && peakConcurrency <= 3, `Expected concurrency <= 3, got ${peakConcurrency}`);
    assert.match(p2.summary, /summarized/);
    // Every member step also received the image attachment passthrough
    const workerTurns = turnLog.filter((t) => t.botId !== coord.id);
    assert.equal(workerTurns.length, 5);
    assert.ok(workerTurns.every((t) => Array.isArray(t.images) && t.images[0].name === 'screenshot.png'));

    // Depth > 6 rejected
    assert.throws(
      () => validatePlanSteps({
        coordinatorBotId: coord.id,
        memberBotIds: grp.botIds,
        steps: [{ stepId: 'deep', botId: 'b-w1', task: 'Too deep', depth: 7 }],
      }),
      (err) => err.code === 'depth_exceeded',
    );

    // 7-hop dependency chain rejected as depth_exceeded
    assert.throws(
      () => validatePlanSteps({
        coordinatorBotId: coord.id,
        memberBotIds: grp.botIds,
        steps: [
          { stepId: 'c1', botId: 'b-w1', task: 't1', depth: 1 },
          { stepId: 'c2', botId: 'b-w2', task: 't2', dependsOn: ['c1'] },
          { stepId: 'c3', botId: 'b-w3', task: 't3', dependsOn: ['c2'] },
          { stepId: 'c4', botId: 'b-w4', task: 't4', dependsOn: ['c3'] },
          { stepId: 'c5', botId: 'b-w5', task: 't5', dependsOn: ['c4'] },
          { stepId: 'c6', botId: 'b-w1', task: 't6', dependsOn: ['c5'] },
          { stepId: 'c7', botId: 'b-w2', task: 't7', dependsOn: ['c6'] },
        ],
      }),
      (err) => err.code === 'depth_exceeded',
    );

    // Bot delegation cycle (b-w1 -> b-w2 -> b-w1) rejected as loop_detected
    assert.throws(
      () => validatePlanSteps({
        coordinatorBotId: coord.id,
        memberBotIds: grp.botIds,
        steps: [
          { stepId: 'l1', fromBotId: 'b-w1', botId: 'b-w2', task: 'hop 1' },
          { stepId: 'l2', fromBotId: 'b-w2', botId: 'b-w1', task: 'hop 2' },
        ],
      }),
      (err) => err.code === 'loop_detected',
    );

    // Step dependency cycle (s1 <-> s2) rejected as loop_detected
    assert.throws(
      () => validatePlanSteps({
        coordinatorBotId: coord.id,
        memberBotIds: grp.botIds,
        steps: [
          { stepId: 's1', botId: 'b-w1', task: 'a', dependsOn: ['s2'] },
          { stepId: 's2', botId: 'b-w2', task: 'b', dependsOn: ['s1'] },
        ],
      }),
      (err) => err.code === 'loop_detected',
    );
  });
});

test('event-bus tracks active desktop SSE clients and foreground state for external push suppression', async () => {
  const {
    createBotsEventBus,
    hasActiveDesktopClient,
    shouldSuppressExternalPush,
  } = await importBots('event-bus.js');

  const bus = createBotsEventBus();
  try {
    assert.equal(bus.hasActiveDesktopClient(), false);
    assert.equal(bus.shouldSuppressExternalPush(), false);
    assert.equal(hasActiveDesktopClient(bus), false);
    assert.equal(shouldSuppressExternalPush(bus), false);

    // Mobile-only SSE stream does NOT count as active desktop client
    const mobile = makeFakeSsePair('/dsh-bots/events?client=mobile');
    bus.handleStream(mobile.req, mobile.res);
    assert.equal(bus.clientCount(), 1);
    assert.equal(bus.hasActiveDesktopClient(), false);
    assert.equal(bus.shouldSuppressExternalPush(), false);

    // Desktop SSE stream activates foreground suppression
    const desktop = makeFakeSsePair('/dsh-bots/events?client=desktop');
    bus.handleStream(desktop.req, desktop.res);
    assert.equal(bus.clientCount(), 2);
    assert.equal(bus.hasActiveDesktopClient(), true);
    assert.equal(bus.shouldSuppressExternalPush(), true);
    assert.equal(hasActiveDesktopClient(), true);
    assert.equal(shouldSuppressExternalPush(), true);

    // Critical or forced external pushes bypass suppression
    assert.equal(bus.shouldSuppressExternalPush({ forceExternal: true }), false);
    assert.equal(bus.shouldSuppressExternalPush({ urgency: 'critical' }), false);

    // Blurring desktop window disables suppression while keeping client connected
    bus.setDesktopForeground(false);
    assert.equal(bus.hasActiveDesktopClient(), true);
    assert.equal(bus.shouldSuppressExternalPush(), false);

    bus.setDesktopForeground(true);
    assert.equal(bus.shouldSuppressExternalPush(), true);

    // Closing desktop SSE stream clears active desktop state
    desktop.res.end();
    assert.equal(bus.hasActiveDesktopClient(), false);
    assert.equal(bus.shouldSuppressExternalPush(), false);
    assert.equal(bus.clientCount(), 1);
  } finally {
    bus.close();
  }
  assert.equal(hasActiveDesktopClient(), false);
  assert.equal(shouldSuppressExternalPush(), false);
});

test('Wave 2 [P0-1, P1-4, P1-5, P1-6]: strict NO_REPLY, muted bot notification passthrough, group turns/quietWake/renameGroup, webhook contains', async () => {
  const { normalizeGroupTurnOutcome } = await importBots('groups-handoff.js');
  const { createBotsEventBus, shouldSuppressExternalPush, shouldSuppressDesktopNotification } = await importBots('event-bus.js');
  const { openBotsDatabase } = await importBots('db.js');
  const { createGroupsStore } = await importBots('groups-store.js');
  const { createGroupsService } = await importBots('groups-service.js');
  const { createWorkStore } = await importBots('work-store.js');
  const { createConnectorsService, signWebhookPayload, matchesWebhookContains } = await importBots('connectors-service.js');
  const { createAutomationsService } = await importBots('automations-service.js');

  // 1. P0-1 strict NO_REPLY in groups-handoff
  assert.equal(normalizeGroupTurnOutcome({ ok: true, reply: 'NO_REPLY' }).quiet, true);
  assert.equal(normalizeGroupTurnOutcome({ ok: true, reply: '---\nNO_REPLY' }).quiet, true);
  const bodyPlusMarker = normalizeGroupTurnOutcome({ ok: true, reply: '检查完成，无异常。\n\nNO_REPLY' });
  assert.equal(bodyPlusMarker.quiet, false);
  assert.equal(bodyPlusMarker.status, 'done');
  assert.equal(bodyPlusMarker.reply, '检查完成，无异常。');
  const inlineCode = normalizeGroupTurnOutcome({ ok: true, reply: '请保留 `NO_REPLY` 作为静默约定' });
  assert.equal(inlineCode.quiet, false);
  assert.equal(inlineCode.reply, '请保留 `NO_REPLY` 作为静默约定');

  await withTempDir('w2c-all', async ({ root, onClose }) => {
    const dbHandle = openBotsDatabase({ dshHome: root });
    onClose(() => dbHandle.close());
    const workStore = createWorkStore(dbHandle.db);
    const groupsStore = createGroupsStore(dbHandle.db);
    const botA = dbHandle.bots.insertBot({ id: 'bot-a', name: 'Alpha', folder: 'alpha', muted: true });
    const botB = dbHandle.bots.insertBot({ id: 'bot-b', name: 'Beta', folder: 'beta', muted: false });
    workStore.startWork({
      id: 'wrk-muted', botId: botA.id, source: 'chat', externalId: 'ext-m1', taskId: 'tsk-m1', dispatchId: 'dsp-muted',
    }, Date.now());

    // 2. P1-4 event-bus mute suppression (never suppresses critical approval / owner gates)
    const bus = createBotsEventBus({ botsStore: dbHandle.bots, workStore });
    onClose(() => bus.close());
    assert.equal(bus.shouldSuppressExternalPush({ botId: botA.id, category: 'taskComplete' }), true);
    assert.equal(shouldSuppressDesktopNotification(bus, { dispatchId: 'dsp-muted', kind: 'taskComplete' }), true);
    assert.equal(shouldSuppressExternalPush(bus, { botId: botB.id, kind: 'taskComplete' }), false);

    assert.equal(bus.shouldSuppressExternalPush({ botId: botA.id, kind: 'approval' }), false);
    assert.equal(bus.shouldSuppressDesktopNotification({ botId: botA.id, requiresApproval: true }), false);
    assert.equal(bus.shouldSuppressDesktopNotification({ dispatchId: 'dsp-muted', kind: 'needs_you' }), false);
    assert.equal(bus.shouldSuppressExternalPush({ botId: botA.id, agentState: 'blocked' }), false);

    const extDispatched = [];
    const deskDispatched = [];
    const suppressedRes = bus.dispatchNotification(
      { botId: botA.id, category: 'taskComplete', text: 'Done' },
      { externalHandler: (e) => extDispatched.push(e), desktopHandler: (e) => deskDispatched.push(e) },
    );
    assert.equal(suppressedRes.externalSuppressed, true);
    assert.equal(suppressedRes.desktopSuppressed, true);
    assert.equal(extDispatched.length, 0);
    assert.equal(deskDispatched.length, 0);

    const gateRes = bus.dispatchNotification(
      { botId: botA.id, kind: 'needs_you', needsOwnerDecision: true, text: 'Approve rm?' },
      { externalHandler: (e) => extDispatched.push(e), desktopHandler: (e) => deskDispatched.push(e) },
    );
    assert.equal(gateRes.externalDispatched, true);
    assert.equal(gateRes.desktopDispatched, true);
    assert.equal(extDispatched.length, 1);
    assert.equal(deskDispatched.length, 1);

    // 3. P1-5 groups-service turn timing, quietWake: true, renameGroup (group + thread)
    let replyMode = 'quiet';
    const sessionRuntime = {
      async openHomeChat(botId) { return { ok: true, sessionId: `home-${botId}` }; },
      async startSideChat(botId, opts) { return { ok: true, sessionId: opts?.sessionId || `side-${botId}` }; },
      async runSingleTurn(_sid, _prompt) {
        await new Promise((r) => setTimeout(r, 15));
        return replyMode === 'quiet' ? { ok: true, reply: 'NO_REPLY' } : { ok: true, reply: '实质结论\nNO_REPLY' };
      },
    };
    const busEvents = [];
    bus.subscribe((ev) => busEvents.push(ev));
    const groupsSvc = createGroupsService({
      botsStore: dbHandle.bots,
      groupsStore,
      sessionRuntime,
      eventBus: bus,
    });

    const grp = await groupsSvc.create({ name: 'Ops Room', botIds: [botA.id, botB.id] });
    const wakeQuiet = await groupsSvc.send({
      groupId: grp.id,
      text: '@Alpha 请检查后台状态',
      wake: true,
      readOnly: true,
      waitForReplies: true,
    });
    assert.equal(wakeQuiet.message.quietWake, true);
    assert.equal(wakeQuiet.message.turns[0].status, 'quiet');
    assert.ok(Number.isFinite(wakeQuiet.message.turns[0].startedAt));
    assert.ok(Number.isFinite(wakeQuiet.message.turns[0].finishedAt));
    assert.ok(wakeQuiet.message.turns[0].durationMs >= 0);

    replyMode = 'substantive';
    const wakeReal = await groupsSvc.send({
      groupId: grp.id,
      text: '@Beta 汇报结果',
      wake: true,
      readOnly: true,
      waitForReplies: true,
    });
    assert.notEqual(wakeReal.message.quietWake, true);
    assert.equal(wakeReal.message.turns[0].reply, '实质结论');
    assert.ok(wakeReal.message.turns[0].finishedAt >= wakeReal.message.turns[0].startedAt);

    const threadCreated = await groupsSvc.newThread({ groupId: grp.id, title: 'Old Thread' });
    const renamed = await groupsSvc.renameGroup({
      groupId: grp.id,
      name: 'Renamed Ops',
      threadId: threadCreated.thread.id,
      threadTitle: 'Renamed Thread',
    });
    assert.equal(renamed.ok, true);
    assert.equal(renamed.group.name, 'Renamed Ops');
    assert.equal(renamed.thread.title, 'Renamed Thread');
    assert.equal(groupsSvc.read({ groupId: grp.id }).group.name, 'Renamed Ops');

    // 4. P1-6 webhook contains matching (raw + JSON unescaped) with HMAC-SHA256 preserved
    const connectors = createConnectorsService({ dshHome: root, botsStore: dbHandle.bots, workStore, eventBus: bus });
    const autoSvc = createAutomationsService({
      botsStore: dbHandle.bots, workStore, sessionRuntime, eventBus: bus, enableScheduler: false, enableFolderWatcher: false,
    });
    onClose(() => autoSvc.close());

    assert.equal(matchesWebhookContains({
      contains: ['紧急告警', 'fatal'],
      rawBody: Buffer.from('{"msg":"\\u7d27\\u6025\\u544a\\u8b66: disk full"}', 'utf8'),
    }), true);

    const createdHook = connectors.createWebhook(botB.id, {
      name: 'Alert Hook',
      contains: ['deploy:prod', '紧急告警'],
    });
    assert.deepEqual(createdHook.webhook.contains, ['deploy:prod', '紧急告警']);

    const hookAuto = autoSvc.create({
      botId: botB.id,
      name: 'Filtered Hook Auto',
      prompt: 'Handle event',
      triggers: [{ kind: 'webhook', webhookId: createdHook.webhook.id, contains: '紧急告警' }],
    });

    const ts = Math.floor(1_760_000_000_000 / 1000);
    const missBody = Buffer.from(JSON.stringify({ msg: 'routine heartbeat' }), 'utf8');
    const missSig = signWebhookPayload({ secret: createdHook.secret, timestamp: ts, rawBody: missBody });

    // Invalid HMAC is still rejected even before/despite contains
    const badSig = connectors.verifyInboundWebhook({
      webhookId: createdHook.webhook.id, timestamp: ts, signature: 'sha256=' + '0'.repeat(64), eventId: 'evt-bad', rawBody: missBody, now: ts * 1000,
    });
    assert.equal(badSig.ok, false);
    assert.equal(badSig.status, 401);

    const missVer = connectors.verifyInboundWebhook({
      webhookId: createdHook.webhook.id, timestamp: ts, signature: missSig, eventId: 'evt-miss', rawBody: missBody, now: ts * 1000,
    });
    assert.equal(missVer.ok, true);
    assert.equal(missVer.containsMatched, false);
    assert.equal(missVer.filtered, true);

    const missTrigger = await autoSvc.triggerWebhook({
      botId: botB.id, webhookId: createdHook.webhook.id, eventId: 'evt-miss', payload: { msg: 'routine heartbeat' }, rawBody: missBody,
    });
    assert.equal(missTrigger.matched, 0);

    const hitBody = Buffer.from('{"msg":"\\u7d27\\u6025\\u544a\\u8b66 triggered"}', 'utf8');
    const hitSig = signWebhookPayload({ secret: createdHook.secret, timestamp: ts, rawBody: hitBody });
    const hitVer = connectors.verifyInboundWebhook({
      webhookId: createdHook.webhook.id, timestamp: ts, signature: hitSig, eventId: 'evt-hit', rawBody: hitBody, now: ts * 1000 + 10,
    });
    assert.equal(hitVer.ok, true);
    assert.equal(hitVer.containsMatched, true);
    const hitTrigger = await autoSvc.triggerWebhook({
      botId: botB.id, webhookId: createdHook.webhook.id, eventId: 'evt-hit', payload: JSON.parse(hitBody.toString('utf8')), rawBody: hitBody,
    });
    assert.equal(hitTrigger.matched, 1);
    assert.equal(hitTrigger.dispatches[0].automationId, hookAuto.id);
    assert.equal(hitTrigger.dispatches[0].ok, true);
  });
});

test('B1-6 [im-needs-you]: rejects forged owner actors, missing/wildcard/unpaired/revoked/guest/group callers, cross-bot mismatch, and stale versions', async () => {
  const { createBotsRuntime } = await importBots('runtime.js');
  const { handleImNeedsYouAction } = await importBots('im-needs-you.js');
  const { SingleOwnerAccessGate } = await importImShared('single-owner-gate.mjs');

  await withTempDir('b1-6-im-needs-you', async ({ root, onClose }) => {
    const rt = createBotsRuntime({
      dshHome: root,
      allowLegacyMigration: false,
      enableSchedulers: false,
      enableFolderWatcher: false,
      autoRecovery: false,
    });
    onClose(() => rt.close());

    const botA = (await rt.http.invokeRpc('bots.create', { name: 'AlphaBot' })).bot;
    const botB = (await rt.http.invokeRpc('bots.create', { name: 'BetaBot' })).bot;
    const item = rt.itemsStore.add({
      ownerBotId: botA.id,
      chatId: 'chat-home',
      source: { kind: 'home', title: null },
      title: 'Approve production push',
      status: 'needs_you',
    }, { kind: 'bot', botId: botA.id, chatId: 'chat-home' }).item;

    // 1. Missing/unsupported channel, missing accountId/operatorId, wildcard '*', and forged verifiedOwner on unpaired account all fail closed.
    const forgedCases = [
      { action: 'needs_you_approve', itemUid: item.uid },
      { action: 'needs_you_approve', itemUid: item.uid, channel: 'feishu' },
      { action: 'needs_you_approve', itemUid: item.uid, channel: 'feishu', operatorId: 'ou_attacker' },
      { action: 'needs_you_approve', itemUid: item.uid, channel: 'webhook', accountId: 'wh-1', operatorId: 'ou_attacker' },
      { action: 'needs_you_approve', itemUid: item.uid, channel: 'feishu', accountId: 'feishu-main', operatorId: '*' },
      { action: 'needs_you_approve', itemUid: item.uid, channel: 'feishu', accountId: '*', operatorId: 'ou_attacker' },
      { action: 'needs_you_approve', itemUid: item.uid, channel: 'feishu', accountId: 'feishu-main', operatorId: 'ou_attacker', verifiedOwner: true },
    ];
    for (const payload of forgedCases) {
      const res = handleImNeedsYouAction(rt, payload);
      assert.equal(res.ok, false);
      assert.equal(res.handled, true);
      assert.equal(res.code, 'unauthorized_actor');
    }
    assert.equal(rt.itemsStore.get(item.uid).status, 'needs_you');

    // 2. Pair a real single owner in SingleOwnerAccessGate -> non-owner, guest, group chat, missing chatType, missing/false/'true' verifiedOwner all rejected.
    const accessPath = path.join(root, 'integrations', 'dsh-im', 'single-owner-access.json');
    const gate = new SingleOwnerAccessGate({ path: accessPath, home: root });
    await gate.setOwner({
      channel: 'feishu',
      botId: 'feishu-main',
      platformUserId: 'ou_real_owner',
      source: 'paired',
    });
    rt.connectorsService.setChannelBotRoute({ channel: 'feishu', accountId: 'feishu-main', botId: botA.id });
    rt.connectorsService.setChannelBotRoute({ channel: 'feishu', accountId: 'feishu-legacy', botId: botA.id });

    const deniedAfterPairing = [
      { action: 'needs_you_approve', itemUid: item.uid, channel: 'feishu', accountId: 'feishu-main', operatorId: 'ou_imposter', chatType: 'p2p', verifiedOwner: true },
      { action: 'needs_you_approve', itemUid: item.uid, channel: 'feishu', accountId: 'feishu-other', operatorId: 'ou_real_owner', chatType: 'p2p', verifiedOwner: true },
      { action: 'needs_you_approve', itemUid: item.uid, channel: 'feishu', accountId: 'feishu-main', operatorId: 'ou_real_owner', chatType: 'p2p' },
      { action: 'needs_you_approve', itemUid: item.uid, channel: 'feishu', accountId: 'feishu-main', operatorId: 'ou_real_owner', chatType: 'p2p', verifiedOwner: false },
      { action: 'needs_you_approve', itemUid: item.uid, channel: 'feishu', accountId: 'feishu-main', operatorId: 'ou_real_owner', chatType: 'p2p', verifiedOwner: 'true' },
      { action: 'needs_you_approve', itemUid: item.uid, channel: 'feishu', accountId: 'feishu-main', operatorId: 'ou_real_owner', verifiedOwner: true },
      { action: 'needs_you_approve', itemUid: item.uid, channel: 'feishu', accountId: 'feishu-main', operatorId: 'ou_real_owner', chatType: 'p2p', verifiedOwner: true, role: 'guest' },
      { action: 'needs_you_approve', itemUid: item.uid, channel: 'feishu', accountId: 'feishu-main', operatorId: 'ou_real_owner', chatType: 'p2p', verifiedOwner: true, actor: { kind: 'guest' } },
      { action: 'needs_you_approve', itemUid: item.uid, channel: 'feishu', accountId: 'feishu-main', operatorId: 'ou_real_owner', chatType: 'group', verifiedOwner: true },
    ];
    for (const payload of deniedAfterPairing) {
      const res = handleImNeedsYouAction(rt, payload);
      assert.equal(res.ok, false);
      assert.equal(res.code, 'unauthorized_actor');
    }

    // 3. Cross-bot mismatch and stale version are rejected even for the paired owner.
    const mismatchRes = handleImNeedsYouAction(rt, {
      action: 'needs_you_approve',
      botId: botB.id,
      itemUid: item.uid,
      channel: 'feishu',
      accountId: 'feishu-main',
      operatorId: 'ou_real_owner',
      chatType: 'p2p',
      verifiedOwner: true,
    });
    assert.equal(mismatchRes.ok, false);
    assert.equal(mismatchRes.code, 'bot_mismatch');

    const staleRes = handleImNeedsYouAction(rt, {
      action: 'needs_you_approve',
      botId: botA.id,
      itemUid: item.uid,
      channel: 'feishu',
      accountId: 'feishu-main',
      operatorId: 'ou_real_owner',
      chatType: 'p2p',
      verifiedOwner: true,
      expectedVersion: item.version + 99,
    });
    assert.equal(staleRes.ok, false);
    assert.equal(staleRes.code, 'stale_version');

    // 4. Revoked owner is rejected (even if legacy channel config still lists the old owner).
    const feishuCfgDir = path.join(root, 'integrations', 'dsh-feishu');
    fs.mkdirSync(feishuCfgDir, { recursive: true });
    fs.writeFileSync(path.join(feishuCfgDir, 'config.json'), JSON.stringify({
      bots: [
        { id: 'feishu-main', ownerOpenIds: ['ou_real_owner'] },
        { id: 'feishu-legacy', ownerOpenIds: ['ou_legacy_sole'] },
        { id: 'feishu-wildcard', ownerOpenIds: ['*'] },
        { id: 'feishu-multi', ownerOpenIds: ['ou_1', 'ou_2'] },
      ],
    }));
    await gate.revokeOwner({ channel: 'feishu', botId: 'feishu-main' });
    const revokedRes = handleImNeedsYouAction(rt, {
      action: 'needs_you_approve',
      botId: botA.id,
      itemUid: item.uid,
      channel: 'feishu',
      accountId: 'feishu-main',
      operatorId: 'ou_real_owner',
      chatType: 'p2p',
      verifiedOwner: true,
    });
    assert.equal(revokedRes.ok, false);
    assert.equal(revokedRes.code, 'unauthorized_actor');

    // 5. Legacy config rejects wildcard '*' and multi-owner lists, accepts sole explicit owner, and stamps verified-im device.
    for (const badLegacy of [
      { accountId: 'feishu-wildcard', operatorId: 'ou_any' },
      { accountId: 'feishu-multi', operatorId: 'ou_1' },
    ]) {
      const res = handleImNeedsYouAction(rt, {
        action: 'needs_you_approve',
        botId: botA.id,
        itemUid: item.uid,
        channel: 'feishu',
        chatType: 'p2p',
        verifiedOwner: true,
        ...badLegacy,
      });
      assert.equal(res.ok, false);
      assert.equal(res.code, 'unauthorized_actor');
    }

    const legacyOk = handleImNeedsYouAction(rt, {
      action: 'needs_you_approve',
      botId: botA.id,
      itemUid: item.uid,
      channel: 'feishu',
      accountId: 'feishu-legacy',
      operatorId: 'ou_legacy_sole',
      chatType: 'p2p',
      verifiedOwner: true,
      expectedVersion: item.version,
    });
    assert.equal(legacyOk.ok, true);
    assert.equal(rt.itemsStore.get(item.uid).status, 'working');
    const events = rt.itemsStore.events(item.uid).events;
    const approveEv = events.find((ev) => ev.actor?.kind === 'owner');
    assert.equal(approveEv.actor.device, 'verified-im:feishu:feishu-legacy');
  });
});

test('B1-6 [webhooks]: concurrent single-SQLite-TX dedup, 409 Conflict on payload mismatch, rollback atomicity, and deleted ephemeral claim fallback', async () => {
  const { createBotsRuntime } = await importBots('runtime.js');
  const { signWebhookPayload } = await importBots('connectors-service.js');
  const { createAutomationsService } = await importBots('automations-service.js');
  const { openBotsDatabase } = await importBots('db.js');
  const { createWorkStore } = await importBots('work-store.js');
  const { createBotsEventBus } = await importBots('event-bus.js');

  await withTempDir('b1-6-webhooks-e2e', async ({ root, onClose }) => {
    const turns = [];
    const rt = createBotsRuntime({
      dshHome: root,
      allowLegacyMigration: false,
      enableSchedulers: false,
      enableFolderWatcher: false,
      autoRecovery: false,
    });
    onClose(() => rt.close());

    rt.sessionRuntime.openHomeChat = async (botId) => ({ ok: true, botId, sessionId: `home-${botId}` });
    rt.sessionRuntime.startSideChat = async (botId) => ({ ok: true, botId, sessionId: `side-${turns.length + 1}` });
    rt.sessionRuntime.runSingleTurn = async (sessionId, promptText) => {
      turns.push({ sessionId, promptText });
      await new Promise((r) => setTimeout(r, 25));
      return { ok: true, reply: 'Webhook handled' };
    };

    const server = http.createServer((req, res) => {
      void rt.http.handler(req, res);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    onClose(() => new Promise((resolve) => server.close(resolve)));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    const bot = (await rt.http.invokeRpc('bots.create', { name: 'WebhookAtomicBot', skipKickoff: true })).bot;
    const hook = await rt.http.invokeRpc('bots.connectors.webhooks.create', { botId: bot.id, name: 'Atomic Hook' });
    const auto = await rt.http.invokeRpc('bots.automations.create', {
      botId: bot.id,
      name: 'Handle Atomic Hook',
      prompt: 'Inspect payload',
      triggers: [{ kind: 'webhook', webhookId: hook.webhook.id }],
    });

    const ts = String(Math.floor(Date.now() / 1000));
    const bodyA = JSON.stringify({ deploy: 'v1', sha: 'aaa111' });
    const sigA = `sha256=${signWebhookPayload({ secret: hook.secret, timestamp: ts, rawBody: bodyA })}`;
    const postWebhook = (eventId, rawBody, signature) => fetch(`${baseUrl}/dsh-bots/webhooks/${hook.webhook.id}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-whale-timestamp': ts,
        'x-whale-signature': signature,
        'x-whale-event-id': eventId,
      },
      body: rawBody,
    });

    // 1. Concurrent identical requests share one SQLite BEGIN IMMEDIATE tx: exactly 1 claim, 1 turn, 1 fresh + 1 idempotent duplicate.
    const [r1, r2] = await Promise.all([
      postWebhook('evt-race-1', bodyA, sigA),
      postWebhook('evt-race-1', bodyA, sigA),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    const [b1, b2] = await Promise.all([r1.json(), r2.json()]);
    assert.deepEqual([b1.duplicate, b2.duplicate].sort(), [false, true]);
    const freshBody = b1.duplicate ? b2 : b1;
    assert.equal(freshBody.matched, 1);
    assert.equal(freshBody.dispatches[0].ok, true);
    assert.equal(turns.length, 1);
    assert.equal(rt.workStore.listWebhookEvents({ webhookId: hook.webhook.id }).length, 1);
    assert.equal(rt.workStore.listAutomationClaims({ automationId: auto.id }).length, 1);

    // 2. Same eventId with DIFFERENT payload (valid fresh HMAC) MUST return 409 Conflict and NOT run automation.
    const bodyB = JSON.stringify({ deploy: 'v1', sha: 'TAMPERED_BBB222' });
    const sigB = `sha256=${signWebhookPayload({ secret: hook.secret, timestamp: ts, rawBody: bodyB })}`;
    const conflictRes = await postWebhook('evt-race-1', bodyB, sigB);
    assert.equal(conflictRes.status, 409);
    const conflictBody = await conflictRes.json();
    assert.equal(conflictBody.ok, false);
    assert.equal(conflictBody.conflict, true);
    assert.equal(conflictBody.error.code, 'payload_conflict');
    assert.ok(conflictBody.error.expectedPayloadSha256);
    assert.ok(conflictBody.error.receivedPayloadSha256);
    assert.notEqual(conflictBody.error.expectedPayloadSha256, conflictBody.error.receivedPayloadSha256);
    assert.equal(turns.length, 1);
    assert.equal(rt.workStore.listAutomationClaims({ automationId: auto.id }).length, 1);

    // 3. Replaying original body still succeeds idempotently with 200 duplicate:true.
    const replayOk = await postWebhook('evt-race-1', bodyA, sigA);
    assert.equal(replayOk.status, 200);
    assert.equal((await replayOk.json()).duplicate, true);
    assert.equal(turns.length, 1);

    // 4. Two concurrent DISTINCT webhook events serialize cleanly without dropping durable claims.
    const [seq1, seq2] = await Promise.all([
      postWebhook('evt-seq-1', bodyA, sigA),
      postWebhook('evt-seq-2', bodyA, sigA),
    ]);
    assert.equal(seq1.status, 200);
    assert.equal(seq2.status, 200);
    assert.equal(turns.length, 3);
    assert.equal(rt.workStore.listAutomationClaims({ automationId: auto.id }).length, 3);

    // 5. Mid-transaction claim failure rolls back webhook_events too (no silent event drop on retry).
    assert.throws(() => rt.workStore.ingestWebhookEventAtomic({
      botId: bot.id,
      webhookId: hook.webhook.id,
      eventId: 'evt-rollback-1',
      signatureTs: Number(ts),
      payloadSha256: 'a'.repeat(64),
      status: 'dispatched',
      claims: [{ automationId: '', botId: bot.id, slotAt: Date.now() }],
    }), { code: 'invalid_argument' });
    assert.equal(
      rt.workStore.listWebhookEvents({ webhookId: hook.webhook.id }).some((ev) => ev.eventId === 'evt-rollback-1'),
      false,
    );
    const retryAfterRollback = await postWebhook('evt-rollback-1', bodyA, sigA);
    assert.equal(retryAfterRollback.status, 200);
    assert.equal((await retryAfterRollback.json()).duplicate, false);
    assert.equal(turns.length, 4);

    // 6. Ephemeral claim fallback is completely removed: missing claimAutomationSlot fails closed.
    const dbHandle = openBotsDatabase({ dshHome: path.join(root, 'ephemeral-check') });
    onClose(() => dbHandle.close());
    const realStore = createWorkStore(dbHandle.db);
    const bus = createBotsEventBus();
    onClose(() => bus.close());
    const ephemeralBot = dbHandle.bots.insertBot({ id: 'b-eph', name: 'EphBot', folder: 'eph-bot' });
    const storeWithoutClaims = {
      ...realStore,
      claimAutomationSlot: undefined,
      ingestWebhookEventAtomic: undefined,
    };
    const noClaimSvc = createAutomationsService({
      botsStore: dbHandle.bots,
      workStore: storeWithoutClaims,
      sessionRuntime: { openHomeChat: async () => ({ sessionId: 's1' }), runSingleTurn: async () => ({ ok: true, reply: 'ok' }) },
      eventBus: bus,
      enableScheduler: false,
      enableFolderWatcher: false,
    });
    onClose(() => noClaimSvc.close());
    const createdAuto = noClaimSvc.create({ botId: ephemeralBot.id, name: 'NoEphemeral', prompt: 'Ping' });
    await assert.rejects(
      () => noClaimSvc.runNow(createdAuto.id),
      { code: 'durable_claim_unavailable' },
    );
    await assert.rejects(
      () => noClaimSvc.ingestWebhook({ botId: ephemeralBot.id, webhookId: 'wh-x', eventId: 'e-x', payload: {} }),
      { code: 'durable_webhook_store_unavailable' },
    );
  });
});

test('B1-6 [P0-10, P0-11, P2-10 IM]: multi-bot route binding, v1 Feishu/Weixin/DingTalk/WhatsApp adapters, migrated/deletionPending, invalid_state & invalid_version', async () => {
  const crypto = require('node:crypto');
  const { createBotsRuntime } = await importBots('runtime.js');
  const { handleImNeedsYouAction } = await importBots('im-needs-you.js');
  const { inspectLocalImChannels } = await importBots('connectors-service.js');
  const { SingleOwnerAccessGate } = await importImShared('single-owner-gate.mjs');

  await withTempDir('b1-6-im-hardening', async ({ root, onClose }) => {
    const rt = createBotsRuntime({
      dshHome: root,
      allowLegacyMigration: false,
      enableSchedulers: false,
      enableFolderWatcher: false,
      autoRecovery: false,
    });
    onClose(() => rt.close());

    const botA = (await rt.http.invokeRpc('bots.create', { name: 'RouteBotA' })).bot;
    const botB = (await rt.http.invokeRpc('bots.create', { name: 'RouteBotB' })).bot;
    const itemA = rt.itemsStore.add({
      ownerBotId: botA.id, chatId: 'c-a', source: { kind: 'home', title: null }, title: 'Item A', status: 'needs_you',
    }, { kind: 'bot', botId: botA.id, chatId: 'c-a' }).item;
    const itemB = rt.itemsStore.add({
      ownerBotId: botB.id, chatId: 'c-b', source: { kind: 'home', title: null }, title: 'Item B', status: 'needs_you',
    }, { kind: 'bot', botId: botB.id, chatId: 'c-b' }).item;

    const accessPath = path.join(root, 'integrations', 'dsh-im', 'single-owner-access.json');
    const gate = new SingleOwnerAccessGate({ path: accessPath, home: root });
    await gate.setOwner({ channel: 'feishu', botId: 'acc-a', platformUserId: 'ou_owner', source: 'paired' });
    await gate.setOwner({ channel: 'feishu', botId: 'acc-b', platformUserId: 'ou_owner', source: 'paired' });
    await gate.setOwner({ channel: 'feishu', botId: 'acc-c', platformUserId: 'ou_owner', source: 'paired' });

    rt.connectorsService.setChannelBotRoute({ channel: 'feishu', accountId: 'acc-a', botId: botA.id });
    rt.connectorsService.setChannelBotRoute({ channel: 'feishu', accountId: 'acc-b', botId: botB.id });

    // P0-10: acc-a owner trying to approve Bot B's item (omitting or spoofing botId) -> bot_mismatch.
    assert.equal(handleImNeedsYouAction(rt, {
      action: 'needs_you_approve', itemUid: itemB.uid, channel: 'feishu', accountId: 'acc-a', operatorId: 'ou_owner', chatType: 'p2p', verifiedOwner: true,
    }).code, 'bot_mismatch');
    assert.equal(handleImNeedsYouAction(rt, {
      action: 'needs_you_approve', botId: botB.id, itemUid: itemB.uid, channel: 'feishu', accountId: 'acc-a', operatorId: 'ou_owner', chatType: 'p2p', verifiedOwner: true,
    }).code, 'bot_mismatch');
    // Unbound acc-c with 2 bots (no unique imDefault) -> bot_mismatch.
    assert.equal(handleImNeedsYouAction(rt, {
      action: 'needs_you_approve', itemUid: itemB.uid, channel: 'feishu', accountId: 'acc-c', operatorId: 'ou_owner', chatType: 'p2p', verifiedOwner: true,
    }).code, 'bot_mismatch');

    // Disabled exact route must NOT fall back to channel route!
    rt.connectorsService.setChannelBotRoute({ channel: 'feishu', botId: botB.id });
    const routesFile = path.join(root, 'data', 'bots', '_meta', 'im-routes.json');
    const routesJson = JSON.parse(fs.readFileSync(routesFile, 'utf8'));
    routesJson.routes['feishu:acc-a'].enabled = false;
    fs.writeFileSync(routesFile, JSON.stringify(routesJson, null, 2));
    assert.equal(handleImNeedsYouAction(rt, {
      action: 'needs_you_approve', itemUid: itemB.uid, channel: 'feishu', accountId: 'acc-a', operatorId: 'ou_owner', chatType: 'p2p', verifiedOwner: true,
    }).code, 'bot_mismatch');
    routesJson.routes['feishu:acc-a'].enabled = true;
    fs.writeFileSync(routesFile, JSON.stringify(routesJson, null, 2));

    // P2-10 #2: non-integer / string / float / NaN / negative expectedVersion -> invalid_version.
    for (const badVer of ['1', 1.5, Number.NaN, -1, {}]) {
      const r = handleImNeedsYouAction(rt, {
        action: 'needs_you_approve', botId: botA.id, itemUid: itemA.uid, channel: 'feishu', accountId: 'acc-a', operatorId: 'ou_owner', chatType: 'p2p', verifiedOwner: true, expectedVersion: badVer,
      });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'invalid_version');
    }

    // P2-10 #1: working / waiting replay -> invalid_state (no owedMail fired).
    const workingItem = rt.itemsStore.add({
      ownerBotId: botA.id, chatId: 'c-a', source: { kind: 'home', title: null }, title: 'Working Item', status: 'working',
    }, { kind: 'bot', botId: botA.id, chatId: 'c-a' }).item;
    const waitingItem = rt.itemsStore.add({
      ownerBotId: botA.id, chatId: 'c-a', source: { kind: 'home', title: null }, title: 'Waiting Item', status: 'waiting',
    }, { kind: 'bot', botId: botA.id, chatId: 'c-a' }).item;
    for (const badItem of [workingItem, waitingItem]) {
      for (const action of ['needs_you_approve', 'needs_you_snooze']) {
        const res = handleImNeedsYouAction(rt, {
          action, botId: botA.id, itemUid: badItem.uid, channel: 'feishu', accountId: 'acc-a', operatorId: 'ou_owner', chatType: 'p2p', verifiedOwner: true,
        });
        assert.equal(res.ok, false);
        assert.equal(res.code, 'invalid_state');
      }
    }

    // P0-11: Feishu v1 top-level config without id ONLY matches derived bot_<sha256(appId).slice(0,24)>.
    const v1AppId = 'cli_feishu_v1_test';
    const derivedFsId = `bot_${crypto.createHash('sha256').update(v1AppId).digest('hex').slice(0, 24)}`;
    fs.mkdirSync(path.join(root, 'integrations', 'dsh-feishu'), { recursive: true });
    fs.writeFileSync(path.join(root, 'integrations', 'dsh-feishu', 'config.json'), JSON.stringify({
      appId: v1AppId,
      ownerOpenId: 'ou_v1_sole',
    }));
    rt.connectorsService.setChannelBotRoute({ channel: 'feishu', accountId: derivedFsId, botId: botA.id });
    rt.connectorsService.setChannelBotRoute({ channel: 'feishu', accountId: 'arbitrary-id', botId: botA.id });
    assert.equal(handleImNeedsYouAction(rt, {
      action: 'needs_you_snooze', itemUid: itemA.uid, channel: 'feishu', accountId: 'arbitrary-id', operatorId: 'ou_v1_sole', chatType: 'p2p', verifiedOwner: true,
    }).code, 'unauthorized_actor');
    assert.equal(handleImNeedsYouAction(rt, {
      action: 'needs_you_snooze', itemUid: itemA.uid, channel: 'feishu', accountId: derivedFsId, operatorId: 'ou_v1_sole', chatType: 'p2p', verifiedOwner: true,
    }).ok, true);

    // P0-11: deletionPending:true rejects even paired owner; missing account in existing config.json rejects; stale migrated rejects.
    fs.writeFileSync(path.join(root, 'integrations', 'dsh-feishu', 'config.json'), JSON.stringify({
      version: 2,
      bots: [
        { id: 'acc-a', ownerOpenIds: ['ou_owner'], deletionPending: true },
        { id: 'acc-mig', ownerOpenIds: ['ou_1', 'ou_2'] },
      ],
    }));
    await gate.setOwner({ channel: 'feishu', botId: 'acc-mig', platformUserId: 'ou_1', source: 'migrated' });
    rt.connectorsService.setChannelBotRoute({ channel: 'feishu', accountId: 'acc-mig', botId: botA.id });
    assert.equal(handleImNeedsYouAction(rt, {
      action: 'needs_you_snooze', itemUid: itemA.uid, channel: 'feishu', accountId: 'acc-a', operatorId: 'ou_owner', chatType: 'p2p', verifiedOwner: true,
    }).code, 'unauthorized_actor');
    assert.equal(handleImNeedsYouAction(rt, {
      action: 'needs_you_snooze', itemUid: itemA.uid, channel: 'feishu', accountId: 'acc-b', operatorId: 'ou_owner', chatType: 'p2p', verifiedOwner: true,
    }).code, 'unauthorized_actor');
    assert.equal(handleImNeedsYouAction(rt, {
      action: 'needs_you_snooze', itemUid: itemA.uid, channel: 'feishu', accountId: 'acc-mig', operatorId: 'ou_1', chatType: 'p2p', verifiedOwner: true,
    }).code, 'unauthorized_actor');

    // P2-10 #3 Weixin botId precedence over accountId.
    fs.mkdirSync(path.join(root, 'integrations', 'dsh-weixin'), { recursive: true });
    fs.writeFileSync(path.join(root, 'integrations', 'dsh-weixin', 'config.json'), JSON.stringify({
      version: 1,
      accounts: [{ botId: 'wx_0123456789abcdef01234567', accountId: 'raw-wx-id', ownerUserId: 'wx_owner' }],
    }));
    rt.connectorsService.setChannelBotRoute({ channel: 'weixin', accountId: 'wx_0123456789abcdef01234567', botId: botA.id });
    assert.equal(handleImNeedsYouAction(rt, {
      action: 'needs_you_snooze', itemUid: itemA.uid, channel: 'weixin', accountId: 'wx_0123456789abcdef01234567', operatorId: 'wx_owner', chatType: 'p2p', verifiedOwner: true,
    }).ok, true);

    // P2-10 #4 DingTalk derived dt_<sha256(clientId).slice(0,24)> when persisted without botId.
    const dtClientId = 'ding_client_abc';
    const derivedDtId = `dt_${crypto.createHash('sha256').update(dtClientId).digest('hex').slice(0, 24)}`;
    fs.mkdirSync(path.join(root, 'integrations', 'dsh-dingtalk'), { recursive: true });
    fs.writeFileSync(path.join(root, 'integrations', 'dsh-dingtalk', 'config.json'), JSON.stringify({
      version: 1,
      bots: [{ clientId: dtClientId, approvedSenders: [{ staffId: 'staff_owner_1' }] }],
    }));
    const dtInspected = inspectLocalImChannels(root).find((c) => c.kind === 'dingtalk');
    assert.equal(dtInspected.accounts[0].accountId, derivedDtId);
    rt.connectorsService.setChannelBotRoute({ channel: 'dingtalk', accountId: derivedDtId, botId: botA.id });
    assert.equal(handleImNeedsYouAction(rt, {
      action: 'needs_you_snooze', itemUid: itemA.uid, channel: 'dingtalk', accountId: derivedDtId, operatorId: 'staff_owner_1', chatType: 'p2p', verifiedOwner: true,
    }).ok, true);

    // P2-10 #5 WhatsApp normalization BEFORE '*' wildcard check and hook invocation.
    const seenHookSenders = [];
    rt.verifyImOwner = ({ canonicalSenderId }) => {
      seenHookSenders.push(canonicalSenderId);
      return canonicalSenderId === '8613800138000';
    };
    rt.connectorsService.setChannelBotRoute({ channel: 'whatsapp', accountId: 'wa_1', botId: botA.id });
    for (const wildWa of ['+*', '*@s.whatsapp.net', '*:1@s.whatsapp.net']) {
      const r = handleImNeedsYouAction(rt, {
        action: 'needs_you_snooze', itemUid: itemA.uid, channel: 'whatsapp', accountId: 'wa_1', operatorId: wildWa, chatType: 'p2p', verifiedOwner: true,
      });
      assert.equal(r.code, 'unauthorized_actor');
    }
    assert.equal(seenHookSenders.length, 0);
    assert.equal(handleImNeedsYouAction(rt, {
      action: 'needs_you_snooze', itemUid: itemA.uid, channel: 'whatsapp', accountId: 'wa_1', operatorId: '+8613800138000:1@s.whatsapp.net', chatType: 'p2p', verifiedOwner: true,
    }).ok, true);
    assert.deepEqual(seenHookSenders, ['8613800138000']);
  });
});

test('B1-6 [P1-19, P1-21, P2-10 Webhooks]: post-tx isolation, empty targets 200, two-tier bounded rate limits, cross-bot collisions & binary HMAC', async () => {
  const { createBotsRuntime } = await importBots('runtime.js');
  const { createBoundedRateLimiter, signWebhookPayload } = await importBots('connectors-service.js');

  await withTempDir('b1-6-webhook-hardening', async ({ root, onClose }) => {
    const rt = createBotsRuntime({
      dshHome: root,
      allowLegacyMigration: false,
      enableSchedulers: false,
      enableFolderWatcher: false,
      autoRecovery: false,
      webhookRateLimitPerMin: 5,
      webhookIpRateLimitPerMin: 12,
    });
    onClose(() => rt.close());

    const botA = (await rt.http.invokeRpc('bots.create', { name: 'WhBotA', skipKickoff: true })).bot;
    const botB = (await rt.http.invokeRpc('bots.create', { name: 'WhBotB', skipKickoff: true })).bot;

    // P2-10 #7: Bot B cannot overwrite Bot A's webhookId via createWebhook or updateConnectors patch.
    const hookA = rt.connectorsService.createWebhook(botA.id, { id: 'shared-hook', name: 'Hook A' });
    assert.throws(
      () => rt.connectorsService.createWebhook(botB.id, { id: 'shared-hook', name: 'Hijack' }),
      { code: 'already_exists' },
    );
    assert.throws(
      () => rt.connectorsService.updateConnectors(botB.id, { webhooks: [{ id: 'shared-hook', name: 'Hijack', secret: 'evil' }] }),
      { code: 'already_exists' },
    );

    // P2-10 #8: Cross-bot automationId rejected at creation & filtered at dispatch.
    const autoB = rt.automationsService.create({ botId: botB.id, name: 'BotB Auto', prompt: 'B task' });
    assert.throws(
      () => rt.connectorsService.createWebhook(botA.id, { name: 'CrossBot', automationId: autoB.id }),
      { code: 'bot_mismatch' },
    );

    // P2-10 #9: Binary non-UTF-8 rawBody HMAC is exact and distinct invalid UTF-8 sequences do not collide.
    const raw1 = Buffer.from([0xff, 0xfe, 0x80, 0x00]);
    const raw2 = Buffer.from([0xfe, 0xff, 0x81, 0x00]);
    const ts = Math.floor(Date.now() / 1000);
    const sig1 = signWebhookPayload({ secret: hookA.secret, timestamp: ts, rawBody: raw1 });
    const sig2 = signWebhookPayload({ secret: hookA.secret, timestamp: ts, rawBody: raw2 });
    assert.notEqual(sig1, sig2);
    assert.equal(rt.connectorsService.verifyInboundWebhook({
      webhookId: hookA.webhook.id, timestamp: ts, signature: `sha256=${sig1}`, eventId: 'bin-1', rawBody: raw1, now: ts * 1000,
    }).ok, true);
    assert.equal(rt.connectorsService.verifyInboundWebhook({
      webhookId: hookA.webhook.id, timestamp: ts, signature: `sha256=${sig1}`, eventId: 'bin-2', rawBody: raw2, now: ts * 1000,
    }).code, 'invalid_signature');

    // P1-21: 40 bad signatures do NOT consume webhookId quota -> valid signed request still returns 200!
    const hookQuota = rt.connectorsService.createWebhook(botA.id, { name: 'QuotaHook' });
    const bodyQ = JSON.stringify({ ping: true });
    for (let i = 0; i < 40; i += 1) {
      const bad = rt.connectorsService.verifyInboundWebhook({
        webhookId: hookQuota.webhook.id, timestamp: ts, signature: '0'.repeat(64), eventId: `bad-${i}`, rawBody: bodyQ, now: ts * 1000,
      });
      assert.equal(bad.status, 401);
    }
    const validSigQ = signWebhookPayload({ secret: hookQuota.secret, timestamp: ts, rawBody: bodyQ });
    assert.equal(rt.connectorsService.verifyInboundWebhook({
      webhookId: hookQuota.webhook.id, timestamp: ts, signature: validSigQ, eventId: 'good-after-40-bad', rawBody: bodyQ, now: ts * 1000,
    }).ok, true);

    // P1-21: Bounded LRU rate limiter never exceeds maxKeys under flood.
    const bounded = createBoundedRateLimiter({ maxPerWindow: 2, windowMs: 60_000, maxKeys: 10 });
    for (let i = 0; i < 100; i += 1) {
      bounded.check(`key-${i}`, 10_000 + i);
    }
    assert.ok(bounded.size() <= 10);

    // P1-21: Pre-body IP rate limit on HTTP handler returns 429 before reading body/verifying HMAC.
    const server = http.createServer((req, res) => { void rt.http.handler(req, res); });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    onClose(() => new Promise((resolve) => server.close(resolve)));
    const { port } = server.address();
    let got429 = false;
    for (let i = 0; i < 15; i += 1) {
      const resp = await fetch(`http://127.0.0.1:${port}/dsh-bots/webhooks/${hookQuota.webhook.id}`, {
        method: 'POST',
        headers: { 'x-whale-timestamp': String(ts), 'x-whale-signature': '0'.repeat(64), 'x-whale-event-id': `ip-flood-${i}` },
        body: '{}',
      });
      if (resp.status === 429) { got429 = true; break; }
    }
    assert.equal(got429, true);

    // P1-19: Omitted botId with empty targets returns 200 { ok: true, filtered: true } instead of throwing invalid_argument.
    const emptyRes = await rt.automationsService.ingestWebhook({
      webhookId: 'unknown-hook-empty',
      eventId: 'evt-empty-1',
      payload: { hello: 'world' },
    });
    assert.equal(emptyRes.ok, true);
    assert.equal(emptyRes.status, 200);
    assert.equal(emptyRes.filtered, true);

    // P1-19: Post-transaction per-target try/catch isolation: target #1 throws, HTTP/ingest returns 200, claim #1 settled, target #2 completes.
    const auto1 = rt.automationsService.create({
      botId: botA.id, name: 'Target 1', prompt: 'First', triggers: [{ kind: 'webhook', webhookId: hookA.webhook.id }],
    });
    const auto2 = rt.automationsService.create({
      botId: botA.id, name: 'Target 2', prompt: 'Second', triggers: [{ kind: 'webhook', webhookId: hookA.webhook.id }],
    });
    const { ingestWebhookEvent } = await importBots('automations-webhook.js');
    const ranTargets = [];
    const isolated = await ingestWebhookEvent({
      botsStore: rt.botsStore,
      workStore: rt.workStore,
      nextUniqueSlotAt: (() => { let s = 5000; return () => { s += 1; return s; }; })(),
      bootEpoch: 'boot-test',
      nowFn: () => Date.now(),
      runNow: async (autoId, opts) => {
        ranTargets.push(autoId);
        if (autoId === auto1.id) throw Object.assign(new Error('transient worker boom'), { code: 'transient_error' });
        rt.workStore.updateAutomationClaim(opts.preClaimed.claimId, { status: 'completed' });
        return { ok: true, automationId: autoId, claimId: opts.preClaimed.claimId };
      },
    }, {
      botId: botA.id, webhookId: hookA.webhook.id, eventId: 'evt-iso-1', payload: { deploy: 'ok' },
    });
    assert.equal(isolated.ok, true);
    assert.equal(isolated.status, 200);
    assert.equal(isolated.partialFailure, true);
    assert.equal(isolated.dispatches.length, 2);
    assert.deepEqual(new Set(ranTargets), new Set([auto1.id, auto2.id]));
    const failedDispatch = isolated.dispatches.find((d) => d.automationId === auto1.id);
    const okDispatch = isolated.dispatches.find((d) => d.automationId === auto2.id);
    assert.equal(failedDispatch.ok, false);
    assert.equal(failedDispatch.status, 'interrupted');
    assert.equal(rt.workStore.getAutomationClaim(failedDispatch.claimId).status, 'interrupted');
    assert.equal(okDispatch.ok, true);
    assert.equal(rt.workStore.getAutomationClaim(okDispatch.claimId).status, 'completed');
  });
});
