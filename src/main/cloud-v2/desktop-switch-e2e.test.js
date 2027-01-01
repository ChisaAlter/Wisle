'use strict';

const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { atomicWriteFileSync } = require('../../shared/fs-safe');
const { buildShellApi } = require('../../preload');
const { forwardHostRpc } = require('../../shared/dshd-host-tunnel');
const { LIVE_SERVER_AVAILABLE, startLiveWisleCloudProcess, rawApiJson, seedRedemptionCode } = require('../test-fixtures/cloud-live');
const {
  startDesktop, createConversation, FIRST_MESSAGE, ATTACHMENT, userTexts, stopTestGeneration,
} = require('../test-fixtures/cloud-desktop');
const { browserConfig, observeFeedback, openRenderer, switchLocation } = require('../test-fixtures/cloud-browser');

const options = browserConfig();
const missing = LIVE_SERVER_AVAILABLE ? options.missing : 'Build the adjacent Wisle-Cloud server first';
const strict = process.env.WISLE_REQUIRE_CLOUD_E2E === '1';
// Run the same assertions against a published CLI and isolated loopback
// model when the native sandbox fixture is supplied.
const nativeRunner = process.env.WISLE_CLOUD_TEST_SANDBOX_ENTRY;
const username = 'wisle-e2e';
const password = 'TemporaryPass10!';
const code = 'CLOUD-REDEEM-100';

test('a queued turn must reach the journal before an idle report or cancellation can settle the test conversation', async () => {
  let queued, reads = 0, cancelled = false;
  const rpc = async (method, args) => {
    switch (method) {
      case 'workspace/create': return { workspace: { workspaceId: 'project' } };
      case 'session/create': return { sessionId: 'chat' };
      case 'session/selectModel':
      case 'session/rename': return {};
      case 'session/prompt': queued = args.request.content; return {};
      case 'session/events': {
        assert.equal(args.request.address.sessionId, 'chat');
        const records = ++reads < 2 ? [] : [{ event: { type: 'user/message', data: { content: queued } } }];
        return { records };
      }
      case 'session/list': return { items: [{ sessionId: 'chat', running: reads >= 2 && !cancelled }] };
      case 'session/cancel': {
        assert.ok(reads >= 2, 'user turn still queued');
        cancelled = true;
        return {};
      }
      default: assert.fail(method);
    }
  };
  assert.equal(await createConversation({ rpc, upload: async () => 'file', workspace: '/project' }), 'chat');
  assert.ok(cancelled, 'an idle list result is insufficient evidence of a saved prompt');
  assert.ok(reads >= 3, 'check the journal again after settling the run');
});

test('feedback observer catches fleeting and repositioned messages without flagging in-flow or screen reader text', {
  skip: !strict && options.missing, timeout: 60_000,
}, async () => {
  assert.ok(!options.missing, options.missing);
  const browser = await options.chromium.launch({ executablePath: options.executablePath, headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`<style>.detached { position: fixed; bottom: 16px }</style>
      <div role="dialog" style="position:fixed"><span role="alert">Retry</span></div>
      <span aria-live="polite" style="position:absolute;clip-path:inset(50%);width:1px;height:1px">Saved</span>
      <section><div aria-live="assertive">Check your connection</div></section>`);
    await page.evaluate(observeFeedback, await page.evaluate(() => location.origin));
    assert.deepEqual(await page.evaluate(() => { window.checkInlineLayout(); return window.flash; }), []);
    const observations = await page.evaluate(async () => {
      const legacy = document.createElement('aside');
      legacy.dataset.dshcToastSlot = '';
      document.body.append(legacy);
      legacy.remove();
      const section = document.querySelector('section');
      section.className = 'detached';
      await new Promise(resolve => requestAnimationFrame(resolve));
      section.removeAttribute('class');
      const row = section.firstElementChild;
      row.style.position = 'sticky';
      await new Promise(resolve => requestAnimationFrame(resolve));
      row.style.removeProperty('position');
      // A name alone cannot turn a popup into an application frame.
      const small = document.createElement('div');
      small.id = 'phone';
      small.className = 'phone';
      small.style.cssText = 'position: fixed; width: 120px; height: 64px';
      small.append(row.cloneNode(true));
      document.body.append(small);
      await new Promise(resolve => requestAnimationFrame(resolve));
      small.remove();
      return window.flash;
    });
    assert.ok(observations.includes('retired feedback host'));
    assert.ok(observations.includes('floating feedback detached'));
    assert.ok(observations.includes('floating feedback DIV'));
    assert.ok(observations.includes('floating feedback phone'));
  } finally {
    await browser.close();
  }
});

async function signIn(ipc) {
  const login = await ipc.authAction({ action: 'login', usernameOrEmail: username, password });
  assert.ok(login.ok, login.code);
  const receipt = await ipc.authAction({ action: 'redeemCredits', connectionId: login.connection.connectionId, code });
  assert.ok(receipt.ok, receipt.code);
  return login.connection;
}

function desktopTest(name, run, { whale = false, seed = createConversation, runnerEntryPath, openExternal, enableDeviceTunnel } = {}) {
  test(name, { skip: !strict && missing, timeout: 180_000 }, async t => {
    assert.ok(!missing, missing);
    const live = await startLiveWisleCloudProcess({ runnerEntryPath });
    let desktop, ui;
    try {
      const result = await rawApiJson(live.baseUrl, '/api/v1/auth/register', {
        method: 'POST', body: { username, email: username + '@example.com', password },
      });
      assert.equal(result.status, 201);
      seedRedemptionCode(live.sqlitePath, { code, amountMilliCredits: 53_500 });
      desktop = await startDesktop(live, { buildShellApi, whale, openExternal, enableDeviceTunnel });
      const originalId = await seed(desktop);
      ui = await openRenderer(desktop, options);
      if (runnerEntryPath) ui.page.setDefaultTimeout(30_000);
      await run({ t, desktop, ui, originalId, live, token: result.json.data.accessToken });
      await ui.checkFeedback();
    } finally {
      try { await ui?.close(); } finally {
        try { await desktop?.stop(); } finally { await live.stop(); }
      }
    }
  });
}

async function registeredProject({ ready }, sessionId) {
  // This is the catalog the paired phone receives. A log that can be opened
  // by id alone is insufficient if its project is absent from the sidebar.
  const result = await forwardHostRpc({
    origin: ready.baseUrl, cookie: ready.authenticationCookie, method: 'workspace.list',
    payload: {}, WebSocketImpl: require('ws'), signal: AbortSignal.timeout(15_000),
  });
  assert.ok(result.ok);
  const { items } = result.value;
  assert.equal(items.length, 1, 'return must not create a duplicate project');
  const [{ workspaceId, path, sessionIds }] = items;
  assert.ok(sessionIds.includes(sessionId), 'current chat must already be in the project');
  return { workspaceId, path };
}

async function readDestination(bridge, event, messages, { project = true } = {}) {
  const request = { opId: randomUUID(), entityId: event.targetNativeSessionId, entityKind: 'session' };
  const { snapshot } = await bridge.freezeEntity(request);
  try {
    const { throughSeq, jsonl } = snapshot.session;
    assert.ok(throughSeq >= event.targetThroughSeq);
    const events = jsonl.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(events.length, throughSeq + 1);
    const texts = userTexts(events);
    for (const message of messages) {
      assert.equal(texts.filter(text => text === message).length, 1, message + ' must appear exactly once');
    }
    if (!project) {
      assert.equal(snapshot.workspace, undefined, 'a scratch conversation must not transfer the shared directory');
      assert.equal(snapshot.attachments.length, 0);
      return;
    }
    const digest = createHash('sha256').update(ATTACHMENT).digest('hex');
    assert.equal(snapshot.attachments.length, 1);
    assert.equal(snapshot.attachments[0].sha256, digest);
    assert.deepEqual(Buffer.from(snapshot.blobs[digest], 'base64'), ATTACHMENT);
    const notes = snapshot.workspace.entries.find(row => row.path === 'notes.txt');
    assert.equal(Buffer.from(notes.contentBase64, 'base64').toString(), 'Original workspace');
  } finally {
    await bridge.retireLease({ ...request, unfreeze: true, reason: 'Verified the imported session' });
  }
}

async function readTranscript(page, latest) {
  // Long conversations are virtualized. Verify both ends through the viewport.
  const scroll = page.locator('[data-conversation-scroll]:visible').last();
  // The target control can mount before the virtual list has rendered its
  // initial window. Ensure the latest actual turn is there before reading up.
  await scroll.getByText(latest, { exact: true }).last().waitFor();
  async function readAtEnd(top, message) {
    const line = scroll.getByText(message, { exact: true }).last();
    // A native journal includes model and cancellation events. Its first
    // turn can be on an older page, even when the current page fits on screen.
    const earlier = scroll.getByRole('button', { name: '加载更早消息', exact: true });
    const started = performance.now();
    while (!await line.isVisible()) {
      assert.ok(performance.now() - started < 20_000, 'could not reach ' + message);
      if (top && await earlier.isVisible()) {
        await earlier.click();
        await scroll.locator('[data-chat-history] button[aria-busy=true]').waitFor({ state: 'hidden' });
        continue;
      }
      // A wheel event traverses only the currently measured rows. When
      // virtualization adds older rows at the top, the reader keeps scrolling.
      await scroll.hover();
      await page.mouse.wheel(0, top ? -100_000 : 100_000);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    }
    // Visibility in the virtual DOM alone doesn't ensure a readable line.
    await line.waitFor();
    await line.scrollIntoViewIfNeeded();
    const inView = await line.evaluate(node => new Promise(resolve => {
      const observer = new IntersectionObserver(([entry]) => {
        observer.disconnect();
        resolve(entry.isIntersecting);
      });
      observer.observe(node);
    }));
    assert.equal(inView, true);
  }
  await readAtEnd(true, FIRST_MESSAGE);
  // Scrolling through history can collapse the dock. Return via the same
  // bottom action a reader would use, then check the latest turn and dock.
  const back = page.getByRole('button', { name: '回到底部', exact: true });
  if (await back.isVisible()) {
    await back.click();
    await back.waitFor({ state: 'hidden' });
  }
  await readAtEnd(false, latest);
  await page.locator('[data-dshc-target-trigger]:visible').last().waitFor();
}

async function checkCloudCatalog(desktop, targetKey, current) {
  const remote = desktop.foundation.envRegistry.get(targetKey);
  async function list(method) {
    const result = await remote.rpc.call('/api', method, { args: { _request: {} } });
    assert.ok(result.ok, result.error?.code);
    return result.value.items;
  }
  const sessions = await list('session/list');
  const projects = await list('workspace/list');
  const expected = current ? [current] : [];
  assert.deepEqual(sessions.map(s => s.sessionId), expected, 'a retired session reappeared');
  assert.deepEqual(projects.map(w => w.sessionIds), current ? [expected] : [], 'stale project membership');
  if (current) assert.equal(projects[0].workspaceId, sessions[0].workspaceId);
}

async function checkSidebar(page, event) {
  // The active tab can render from a log even if the workspace catalog
  // never received the session. Check the independently rendered row.
  const row = id => page.locator(`[data-row-key="session:${id}"]`);
  assert.ok(event.sourceSessionId && event.sourceSessionId !== event.targetClientSessionKey);
  await row(event.targetClientSessionKey).waitFor({ state: 'visible' });
  await row(event.sourceSessionId).waitFor({ state: 'hidden' });
  assert.equal(await page.locator('[data-row-key^="session:"]:visible').count(), 1);
}

async function openOriginalChat(page, sessionId) {
  const row = page.locator(`[data-row-key="session:${sessionId}"]`);
  await row.getByText('Crossing', { exact: true }).click();
  // The previous composer can remain interactive while the selected chat
  // loads. Its menu closes when focus moves to the new conversation.
  await page.locator(`[data-dshc-target-trigger="dshc_composer_${sessionId}"]:visible`).waitFor();
  await page.locator('[data-conversation-scroll]:visible').last().getByText(FIRST_MESSAGE, { exact: true }).last().waitFor();
}

desktopTest('desktop menu repeatedly moves a real session, file, workspace and new cloud turns without floating feedback', async ({
  desktop, ui, originalId, t,
}) => {
  const { ipc, bridge } = desktop;
  const { page } = ui;
  const project = await registeredProject(desktop, originalId);
  await signIn(ipc);
  await openOriginalChat(page, originalId);
  const messages = [FIRST_MESSAGE];
  const count = Number(process.env.WISLE_CLOUD_TEST_CYCLES ?? 3);
  assert.ok(Number.isSafeInteger(count) && count > 0);
  const timings = [];
  const completed = new Set();
  async function measuredSwitch(kind) {
    const start = performance.now();
    const result = await switchLocation(ui, kind);
    timings.push(Math.round(performance.now() - start));
    assert.ok(result.opId && !completed.has(result.opId), 'each move must complete its own transaction');
    completed.add(result.opId);
    return result;
  }
  let previous = originalId;
  for (let i = 0; i < count; i++) {
    const cloud = await measuredSwitch('primary-cloud');
    assert.equal(cloud.sourceNativeSessionId, previous);
    assert.equal(cloud.creditState, 'settled');
    await readTranscript(page, messages.at(-1));
    await checkSidebar(page, cloud);
    await checkCloudCatalog(desktop, cloud.dstTargetKey, cloud.targetNativeSessionId);
    const message = 'Cloud only ' + i;
    await ui.send(message);
    messages.push(message);
    if (nativeRunner) await stopTestGeneration(desktop, cloud.dstTargetKey, cloud.targetNativeSessionId, message);
    const local = await measuredSwitch('local');
    assert.equal(local.sourceNativeSessionId, cloud.targetNativeSessionId);
    assert.ok(local.targetThroughSeq > cloud.targetThroughSeq, 'remote user turn did not advance the log');
    await readTranscript(page, message);
    await checkSidebar(page, local);
    await checkCloudCatalog(desktop, cloud.dstTargetKey, null);
    assert.deepEqual(await registeredProject(desktop, local.targetNativeSessionId), project);
    await readDestination(bridge, local, messages);
    previous = local.targetNativeSessionId;
    await ui.checkFeedback();
  }
  assert.equal(desktop.foundation.getActiveTransferCount(), 0);
  assert.equal(new Set(ui.events.filter(event => event.state === 'COMPLETED').map(event => event.opId)).size, count * 2);
  t.diagnostic(count * 2 + ' verified menu switches, to cloud and back in ms ' + JSON.stringify(timings));
}, { runnerEntryPath: nativeRunner });

desktopTest('a renderer reload during a cloud visit restores the same chat before returning to its project', async ({
  desktop, ui, originalId, t,
}) => {
  const { page } = ui;
  const project = await registeredProject(desktop, originalId);
  await signIn(desktop.ipc);
  await openOriginalChat(page, originalId);
  const cloud = await switchLocation(ui, 'primary-cloud');
  const message = 'Keep the current cloud chat on reload';
  await ui.send(message);
  const key = cloud.targetClientSessionKey;
  const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem('dsh.sessions.current'))?.sessionId);
  assert.equal(await saved(), key);

  // A second local row proves the local list is usable before the cloud reply.
  const sessionId = await createConversation(desktop, { workspaceId: project.workspaceId, title: 'Available locally' });
  const local = page.locator(`[data-row-key="session:${sessionId}"]`);
  await local.waitFor();
  const remote = desktop.foundation.envRegistry.get(cloud.dstTargetKey);
  const call = remote.rpc.call.bind(remote.rpc);
  const directory = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const delay = t.mock.method(remote.rpc, 'call', async (channel, endpoint, ...args) => {
    if (endpoint === 'session/list') {
      pending.resolve();
      await directory.promise;
    }
    return call(channel, endpoint, ...args);
  });
  try {
    await page.reload();
    await page.waitForFunction(() => Boolean(window.__DSH_CLOUD_V2_SWITCH__));
    await pending.promise;
    await local.waitFor();
    assert.equal(await saved(), key);
  } finally {
    directory.resolve();
    delay.mock.restore();
  }
  await page.locator(`[data-dshc-target-trigger="dshc_composer_${key}"]:visible`).waitFor();
  assert.equal(await saved(), key);
  await readTranscript(page, message);
  await page.locator(`[data-row-key="session:${key}"]`).waitFor();
  assert.equal(await page.locator('[data-row-key^="session:"]:visible').count(), 2);
  const back = await switchLocation(ui, 'local');
  assert.deepEqual(await registeredProject(desktop, back.targetNativeSessionId), project);
  await readDestination(desktop.bridge, back, [FIRST_MESSAGE, message]);
});

desktopTest('lost hydration replies and a dropped completion still open exactly one verified destination', async ({
  desktop, ui, originalId,
}) => {
  await signIn(desktop.ipc);
  await openOriginalChat(ui.page, originalId);
  await ui.page.evaluate(() => {
    const call = window.callCloud;
    const update = window.updateCloud;
    const faults = window.switchFaults = { ack: 0, reply: 0, event: 0, lookup: 0 };
    window.callCloud = async (method, argument) => {
      const result = await call(method, argument);
      if (method === 'transferStatus') faults.lookup++;
      if (method === 'transferRespond' && argument.hydrated === true && result.ok && !faults.ack) {
        faults.ack++;
        throw new Error('Lost hydration reply');
      }
      if (method === 'transferStart' && result.ok && !faults.reply) {
        faults.reply++;
        throw new Error('Lost terminal reply');
      }
      return result;
    };
    window.updateCloud = event => {
      if (event.transferEvent?.state === 'COMPLETED' && !faults.event) {
        faults.event++;
        return;
      }
      update(event);
    };
  });
  const cloud = await switchLocation(ui, 'primary-cloud');
  await readTranscript(ui.page, FIRST_MESSAGE);
  const { ack, reply, event, lookup } = await ui.page.evaluate(() => window.switchFaults);
  assert.deepEqual([ack, reply, event], [1, 1, 1]);
  assert.ok(lookup > 0);
  assert.equal(ui.replies.length, 1, 'no second, contradictory hydration result');
  await checkSidebar(ui.page, cloud);
  const local = await switchLocation(ui, 'local');
  await readDestination(desktop.bridge, local, [FIRST_MESSAGE]);
  assert.equal(desktop.foundation.getActiveTransferCount(), 0);
  assert.equal(await ui.page.locator('[data-dshc-issue]:visible').count(), 0);
});

desktopTest('a refused hydration proof offers inline recovery and a verified return before the next switch', async ({
  desktop, ui, originalId,
}) => {
  await signIn(desktop.ipc);
  await openOriginalChat(ui.page, originalId);
  await ui.page.evaluate(() => {
    const call = window.callCloud;
    let injected = false;
    window.callCloud = async (method, argument) => {
      if (method === 'transferRespond' && argument.hydrated === true && !injected) {
        injected = true;
        return call(method, { ...argument, clientSessionKey: 'mismatched-destination' });
      }
      return call(method, argument);
    };
  });
  await ui.choose('primary-cloud');
  const recover = ui.page.locator('[data-dshc-action="return-to-local"]:visible');
  await recover.waitFor();
  const refused = ui.events.at(-1);
  assert.equal(refused.state, 'COMMITTED_UNHEALTHY');
  assert.equal(refused.destinationVerified, false);
  assert.equal(refused.creditState, 'settled');
  assert.equal(refused.lastErrorCode, 'HYDRATION_MISMATCH');
  assert.equal(desktop.foundation.getActiveTransferCount(), 1);
  await ui.checkFeedback();
  const returned = await switchLocation(ui, 'local', () => recover.click());
  assert.equal(returned.reverseOf, refused.opId);
  assert.equal(returned.sourceNativeSessionId, refused.targetNativeSessionId);
  assert.equal((await desktop.ipc.transferStatus({ opId: refused.opId })).transfer.state, 'RETURNED');
  assert.equal(desktop.foundation.getActiveTransferCount(), 0);
  await recover.waitFor({ state: 'hidden' });
  await readTranscript(ui.page, FIRST_MESSAGE);
  await readDestination(desktop.bridge, returned, [FIRST_MESSAGE]);
  await checkSidebar(ui.page, returned);
  const moved = await switchLocation(ui, 'primary-cloud');
  assert.equal(moved.sourceNativeSessionId, returned.targetNativeSessionId);
  await checkSidebar(ui.page, moved);
});

desktopTest('cancel during capability discovery, immediately retry, then deliver the older response',
  env => cancelAndRetry(env, 'negotiateCapabilities'));
desktopTest('cancel during runtime readiness, immediately retry, then deliver the older response',
  env => cancelAndRetry(env, 'probeSpace'));

async function cancelAndRetry({ desktop, ui, originalId, t }, method) {
  const { foundation, ipc } = desktop;
  const { connectionId, spaceId } = await signIn(ipc);
  await openOriginalChat(ui.page, originalId);
  const balance = async () => (await ipc.getCredits({ connectionId, includeLedger: true })).balance;
  const before = await balance();
  assert.ok(before);
  const { provider } = foundation.accounts.requireSession(connectionId, spaceId);
  const original = provider[method].bind(provider);
  const wake = t.mock.method(provider, 'ensureRuntimeAwake');
  const delayed = Promise.withResolvers();
  const arrived = Promise.withResolvers();
  let owner;
  t.mock.method(provider, method, async (ctx, ...args) => {
    const result = await original(ctx, ...args);
    if (!ctx.signal || owner) return result;
    owner = ctx.signal;
    arrived.resolve(result);
    await delayed.promise;
    return result;
  });
  const cancel = ui.page.locator('[data-dshc-action="cancel-switch"]:visible').first();
  try {
    await ui.choose('primary-cloud');
    await cancel.waitFor();
    const held = await arrived.promise;
    const journaled = method === 'probeSpace';
    if (journaled) assert.equal(held.reasonCode, 'RUNTIME_NOT_RUNNING');
    assert.equal(foundation.getActiveTransferCount(), 1);
    await cancel.click();
    await cancel.waitFor({ state: 'hidden' });
    assert.equal(owner.aborted, true);
    assert.equal(foundation.getActiveTransferCount(), 0);
    assert.equal(wake.mock.callCount(), 0);
    const cancelled = foundation.transferEngine.listTransfersForUi();
    if (journaled) {
      assert.equal(cancelled.length, 1);
      const entry = foundation.transferEngine.getTransfer(cancelled[0].opId);
      assert.equal(entry.state, 'ROLLED_BACK');
      assert.equal(entry.lastErrorCode, 'TRANSFER_CANCELLED');
      assert.ok(!entry.freezeRequested && !entry.cloudRequested && !entry.creditHoldId);
    } else assert.deepEqual(cancelled, []);
    assert.deepEqual(await balance(), before);
    assert.equal(await ui.page.locator('[data-dshc-issue]:visible').count(), 0);
    const cloud = await switchLocation(ui, 'primary-cloud');
    delayed.resolve();
    await readTranscript(ui.page, FIRST_MESSAGE);
    assert.equal(cloud.sourceNativeSessionId, originalId);
    assert.equal(wake.mock.callCount(), 1, 'only the successful retry can wake the space');
    const expected = new Set([...cancelled.map(row => row.opId), cloud.opId]);
    assert.equal(expected.size, journaled ? 2 : 1);
    assert.deepEqual(new Set(ui.events.map(row => row.opId)), expected);
    assert.deepEqual(new Set(foundation.transferEngine.listTransfersForUi().map(row => row.opId)), expected);
    const receipt = await ipc.transferStatus({ opId: cloud.opId });
    assert.equal(receipt.transfer.state, 'COMPLETED');
    assert.equal(receipt.transfer.destinationVerified, true);
    assert.equal(receipt.transfer.targetClientSessionKey, cloud.targetClientSessionKey);
    assert.equal('frozenSnapshotDigest' in receipt.transfer, false);
    const local = await switchLocation(ui, 'local');
    await readDestination(desktop.bridge, local, [FIRST_MESSAGE]);
    assert.equal(foundation.getActiveTransferCount(), 0);
  } finally {
    delayed.resolve();
  }
}

desktopTest('live sharing exposes the desktop chat by default and the account switch revokes and restores it', async ({
  desktop, ui, originalId, live, token,
}) => {
  const { page } = ui;
  const { spaceId } = await signIn(desktop.ipc);
  const sessionId = 'peer~' + desktop.foundation.selfMachineId + '~' + originalId;
  const read = async (route, args) => (await rawApiJson(live.baseUrl, '/spaces/' + spaceId + '/api/' + route, {
    method: 'POST', token, headers: { 'x-wisle-space-id': spaceId },
    body: { type: 'client-request', rpcId: 'share-test', payload: { args } },
  })).json;
  async function checkAccess(enabled) {
    let visible;
    for (let attempt = 0; attempt < 50; attempt++) {
      const reply = await read('workspace/list', {});
      visible = (reply.result?.value?.items ?? reply.items ?? []).some(w => w.sessionIds?.includes(sessionId));
      if (visible === enabled) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(visible, enabled);
    const history = await read('session/page', { request: { sessionId } });
    assert.equal(JSON.stringify(history).includes(FIRST_MESSAGE), enabled, JSON.stringify(history).slice(0, 250));
  }
  await checkAccess(true);
  await page.locator('[data-cloud-launcher="signed-in"]').click();
  await page.getByRole('menu').getByText(/^(账号设置|Account settings)$/).click();
  const toggle = page.getByRole('switch', { name: '云端共享', exact: true });
  await toggle.waitFor();
  for (const enabled of [false, true]) {
    assert.equal(await toggle.isChecked(), !enabled);
    await toggle.click();
    await checkAccess(enabled);
    assert.equal(await toggle.isChecked(), enabled);
  }
}, { enableDeviceTunnel: true });

desktopTest('sidebar account menu opens before settings and repairs a failed account connection', async ({ desktop, ui }) => {
  const { page } = ui;
  const launcher = page.locator('[data-cloud-launcher]:visible');
  await launcher.click();
  const menu = page.getByRole('menu');
  await menu.waitFor();
  assert.equal(await page.locator('[data-dsh-settings-close]:visible').count(), 0);
  await menu.getByText(/^(账号设置|Account settings)$/).click();
  await page.locator('[data-dshc-settings="account"]').waitFor();
  await page.locator('[data-dsh-settings-close]').click();
  await page.locator('[data-dshc-settings="account"]').waitFor({ state: 'hidden' });

  const { connectionId, generationId } = await signIn(desktop.ipc);
  const signedIn = page.locator('[data-cloud-launcher="signed-in"]');
  await signedIn.waitFor();
  // Drop the live route while retaining the saved credentials for recovery.
  desktop.foundation.accounts.detach(connectionId, 'AUTH_REQUIRED');
  const notice = page.locator('[data-cloud-notice="broken"]');
  await notice.getByRole('button', { name: /一键修复|Repair connection/ }).click();
  await notice.waitFor({ state: 'hidden' });
  await signedIn.waitFor();
  const recovered = (await desktop.ipc.getState()).connections.find(c => c.connectionId === connectionId);
  assert.ok(recovered.generationId > 0);
  assert.notEqual(recovered.generationId, generationId);
  await launcher.click();
  await menu.waitFor();
  assert.equal(await launcher.locator('[data-avatar-badge]').count(), 0);
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
});

const capturedOAuthUrls = [];
desktopTest('signed-out local chat, browser OAuth PKCE login, credit redemption and first cloud message stay on their owners', async ({
  desktop, ui, originalId, live, token,
}) => {
  const { page } = ui;
  capturedOAuthUrls.length = 0;
  for (const name of ['Mac mini', 'MacBook Pro', 'Ayase']) {
    const registered = await rawApiJson(live.baseUrl, '/api/v1/devices/register', {
      method: 'POST', token, body: { name, platform: 'darwin', arch: 'arm64', clientVersion: '0.3.0' },
    });
    assert.ok(registered.json.data);
  }
  assert.equal((await desktop.ipc.getState()).signedIn, false);
  await ui.choose('primary-cloud');
  const settings = page.locator('[data-dshc-settings="account"]');
  await settings.waitFor();
  assert.equal(await settings.locator('input[name=username]').count(), 0);
  assert.equal(await settings.locator('input[name=password]').count(), 0);

  // Start -> waiting banner -> cancel
  await settings.locator('[data-dshc-action=oauth-login]').click();
  await settings.locator('[data-dshc-oauth-wait="primary-cloud"]').waitFor();
  await settings.locator('[data-dshc-action=oauth-cancel]').click();
  await settings.locator('[data-dshc-action=oauth-login]').waitFor();

  // Start -> complete real PKCE authorize POST -> follow loopback 302 callback
  await settings.locator('[data-dshc-action=oauth-login]').click();
  await settings.locator('[data-dshc-oauth-wait="primary-cloud"]').waitFor();
  const authorizeUrl = new URL(capturedOAuthUrls.at(-1));
  const form = new URLSearchParams({
    response_type: 'code',
    client_id: authorizeUrl.searchParams.get('client_id') || '',
    redirect_uri: authorizeUrl.searchParams.get('redirect_uri') || '',
    code_challenge: authorizeUrl.searchParams.get('code_challenge') || '',
    code_challenge_method: authorizeUrl.searchParams.get('code_challenge_method') || 'S256',
    state: authorizeUrl.searchParams.get('state') || '',
    scope: authorizeUrl.searchParams.get('scope') || '',
    usernameOrEmail: username,
    password,
  });
  const authResp = await fetch(authorizeUrl.origin + authorizeUrl.pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    redirect: 'manual',
  });
  assert.equal(authResp.status, 302);
  const callbackUrl = authResp.headers.get('location');
  assert.ok(callbackUrl?.startsWith('http://127.0.0.1:'));
  const cbResp = await fetch(callbackUrl);
  assert.equal(cbResp.status, 200);

  await settings.locator('[data-dshc-action=toggle-ledger]').waitFor();
  await settings.locator('.dshc-device').first().waitFor();
  const rows = await settings.locator('.dshc-device').evaluateAll(devices => devices.map(device => {
    const row = device.getBoundingClientRect();
    const line = device.querySelector('.dshc-device-line').getBoundingClientRect();
    const card = device.parentElement.getBoundingClientRect();
    const above = device.previousElementSibling?.getBoundingClientRect().bottom ?? card.top;
    const below = device.nextElementSibling?.getBoundingClientRect().top ?? card.bottom;
    return [row.height, line.top - above, below - line.bottom];
  }));
  assert.equal(rows.length, 3);
  for (const row of rows) assert.deepEqual(row, [58, 14, 14]);
  await settings.locator('[data-dshc-action=manage-account]').click();
  await settings.locator('[data-dshc-action=logout]').waitFor();
  await settings.locator('[data-dshc-action=toggle-ledger]').click();
  await settings.locator('[data-dshc-action=toggle-redeem]').click();
  await settings.locator('input[name=code]').fill(code);
  await settings.locator('[data-dshc-action=confirm-redeem]').click();
  await settings.getByText('+53.5', { exact: true }).first().waitFor();
  await page.keyboard.press('Escape');
  await settings.waitFor({ state: 'hidden' });
  await ui.choose('primary-cloud');
  await page.waitForFunction(() => document.querySelector('[data-dshc-target-trigger]')?.innerText.includes('云端'));
  const message = 'First message from a new cloud chat';
  await ui.send(message);
  const state = await desktop.ipc.getState();
  const target = state.targets.find(item => item.kind === 'primary-cloud');
  const remote = desktop.foundation.envRegistry.get(target.targetKey);
  const sessions = await remote.rpc.call('/api', 'session/list', { args: { _request: {} } });
  const cloudRows = sessions.value.items.filter(row => !row.blank);
  const local = await desktop.rpc('session/list', { _request: {} });
  assert.equal(cloudRows.length, 1);
  assert.deepEqual(local.items.filter(row => !row.blank).map(row => row.sessionId), [originalId]);
  const landed = await switchLocation(ui, 'local');
  assert.equal(landed.sourceNativeSessionId, cloudRows[0].sessionId);
  await page.getByText(message, { exact: true }).last().waitFor();
}, { openExternal: async (url) => { capturedOAuthUrls.push(url); return true; } });

desktopTest('re-login restores the original account placement but never its old transport or another account’s content', async ({
  desktop, ui, live, originalId,
}) => {
  const { ipc } = desktop;
  const { page } = ui;
  const original = await signIn(ipc);
  await openOriginalChat(page, originalId);
  const cloud = await switchLocation(ui, 'primary-cloud');
  const message = 'Belongs to the initial account';
  await ui.send(message);
  await checkSidebar(page, cloud);
  const row = page.locator(`[data-row-key="session:${cloud.targetClientSessionKey}"]`);
  const logout = await ipc.authAction({ action: 'logout', connectionId: original.connectionId });
  assert.equal(logout.serverLoggedOut, true);
  await row.waitFor({ state: 'hidden' });
  await page.getByText(message, { exact: true }).last().waitFor({ state: 'hidden' });
  const second = 'second-login';
  const result = await rawApiJson(live.baseUrl, '/api/v1/auth/register', {
    method: 'POST', body: { username: second, email: second + '@example.com', password },
  });
  assert.equal(result.status, 201);
  const other = await ipc.authAction({ action: 'login', usernameOrEmail: second, password });
  assert.ok(other.ok, other.code);
  assert.notEqual(other.connection.targetKey, cloud.dstTargetKey);
  assert.equal(await row.count(), 0);
  assert.equal(await page.getByText(message, { exact: true }).count(), 0);
  const resumed = await ipc.authAction({ action: 'login', usernameOrEmail: username, password });
  assert.ok(resumed.ok, resumed.code);
  assert.equal(resumed.connection.connectionId, original.connectionId);
  assert.equal(resumed.connection.targetKey, cloud.dstTargetKey);
  assert.notEqual(resumed.connection.generationId, original.generationId);
  const stale = { connectionId: original.connectionId, spaceId: original.spaceId, generationId: original.generationId };
  assert.equal((await ipc.ensureReady(stale)).code, 'CONNECTION_CHANGED');
  assert.equal((await ipc.readOffline(stale)).code, 'CONNECTION_CHANGED');
  const denied = await ipc.transferStart({
    opId: randomUUID(), entityId: cloud.targetClientSessionKey, entityKind: 'session',
    srcTarget: stale, dstTarget: { connectionId: 'local' }, sourceNativeSessionId: cloud.targetNativeSessionId,
  });
  assert.equal(denied.code, 'CONNECTION_CHANGED');
  await row.click();
  await readTranscript(page, message);
  const local = await switchLocation(ui, 'local');
  assert.equal(local.sourceNativeSessionId, cloud.targetNativeSessionId);
  await readDestination(desktop.bridge, local, [FIRST_MESSAGE, message]);
});

desktopTest('a local file conflict preserves both copies seamlessly via isolated return without blocking the conversation', async ({
  desktop, ui, originalId,
}) => {
  const { page } = ui;
  await signIn(desktop.ipc);
  await openOriginalChat(page, originalId);
  const cloud = await switchLocation(ui, 'primary-cloud');
  const message = 'Continue in cloud before diverged return';
  await ui.send(message);
  await ui.checkFeedback();
  const notes = path.join(desktop.workspace, 'notes.txt');
  atomicWriteFileSync(notes, 'Edited locally');
  const local = await switchLocation(ui, 'local');
  assert.equal(local.state, 'COMPLETED');
  assert.equal(await page.locator('[data-dshc-issue]:visible').count(), 0);
  assert.equal(fs.readFileSync(notes, 'utf8'), 'Edited locally', 'original local edits must stay untouched');
  await checkSidebar(page, local);
  await checkCloudCatalog(desktop, cloud.dstTargetKey, null);
  await readTranscript(page, message);
  await readDestination(desktop.bridge, local, [FIRST_MESSAGE, message]);
  assert.equal(fs.readFileSync(notes, 'utf8'), 'Edited locally', 'isolated return must not overwrite diverged local edits');
});

desktopTest('a fractional balance blocks only the unaffordable reservation and refreshes without a popup', async ({
  desktop, ui, originalId, live, token,
}) => {
  const { connectionId, spaceId } = await signIn(desktop.ipc);
  const { page } = ui;
  await openOriginalChat(page, originalId);
  const credits = () => desktop.ipc.getCredits({ connectionId });
  const { balance } = await credits();
  const holds = '/api/v1/credits/holds';
  const reserve = async amountMilliCredits => {
    const reply = await rawApiJson(live.baseUrl, holds, {
      method: 'POST', token, body: { amountMilliCredits, spaceId, idempotencyKey: randomUUID() },
    });
    assert.equal(reply.status, 201);
    return reply.json.data.hold.holdId;
  };
  const release = async id => {
    const reply = await rawApiJson(live.baseUrl, holds + '/' + id + '/refund', {
      method: 'POST', token, body: { idempotencyKey: randomUUID() },
    });
    assert.equal(reply.status, 200);
  };
  const held = await reserve(balance.totalAvailable - 1_000);
  const extra = await reserve(500);
  assert.equal((await credits()).balance.totalAvailable, 500);
  const denied = await rawApiJson(live.baseUrl, holds, {
    method: 'POST', token, body: { amountMilliCredits: 1_000, spaceId, idempotencyKey: randomUUID() },
  });
  assert.equal(denied.status, 402);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await ui.trigger.click();
  const move = page.locator('[data-dshc-pick="primary-cloud"]:visible').first();
  await move.getByText('需预留 1 点', { exact: true }).waitFor();
  assert.equal(await move.isDisabled(), true);
  assert.equal(await page.locator('[data-dshc-action="escape-to-local"]:visible').count(), 0);
  assert.equal(ui.events.length, 0);
  await release(extra);
  assert.equal((await credits()).balance.totalAvailable, 1_000);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await move.getByText('需预留 1 点', { exact: true }).waitFor({ state: 'hidden' });
  assert.equal(await move.isEnabled(), true);
  await switchLocation(ui, 'primary-cloud', () => move.click());
  assert.equal((await credits()).balance.totalAvailable, 1_000);
  await release(held);
  assert.equal((await credits()).balance.totalAvailable, balance.totalAvailable);
});

desktopTest('an exhausted account can move a stopped cloud session back without waking it or spending credits', async ({
  desktop, ui, live, token, originalId,
}) => {
  const { page } = ui;
  const project = await registeredProject(desktop, originalId);
  await signIn(desktop.ipc);
  await openOriginalChat(page, originalId);
  const cloud = await switchLocation(ui, 'primary-cloud');
  const state = await desktop.ipc.getState();
  const { spaceId, connectionId } = state.targets.find(t => t.targetKey === cloud.dstTargetKey);
  const remoteMessage = 'Only in the stopped runtime';
  await ui.send(remoteMessage);
  const processPath = '/api/v1/spaces/' + spaceId + '/runtime/';
  const stop = await rawApiJson(live.baseUrl, processPath + 'stop', { method: 'POST', token });
  assert.equal(stop.json.data.state, 'stopped');
  const getCredits = () => desktop.ipc.getCredits({ connectionId, includeLedger: true });
  const { balance } = await getCredits();
  assert.ok(balance.totalAvailable > 0);
  // Simulate usage by another device through the real account ledger.
  const holds = '/api/v1/credits/holds';
  const create = await rawApiJson(live.baseUrl, holds, {
    method: 'POST', token, body: { amountMilliCredits: balance.totalAvailable, spaceId, idempotencyKey: randomUUID() },
  });
  assert.equal(create.status, 201);
  const settle = await rawApiJson(live.baseUrl, holds + '/' + create.json.data.hold.holdId + '/settle', {
    method: 'POST', token, body: { actualMilliCredits: balance.totalAvailable, idempotencyKey: randomUUID() },
  });
  assert.equal(settle.status, 200);
  const before = await getCredits();
  assert.equal(before.balance.totalAvailable, 0);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const escape = page.locator('[data-dshc-action="escape-to-local"]:visible');
  await escape.waitFor();
  // Reopen from a new login, not the still-mounted transcript or a live RPC.
  const row = page.locator(`[data-row-key="session:${cloud.targetClientSessionKey}"]`);
  const logout = await desktop.ipc.authAction({ action: 'logout', connectionId });
  assert.equal(logout.ok, true);
  await row.waitFor({ state: 'hidden' });
  const resumed = await desktop.ipc.authAction({ action: 'login', usernameOrEmail: username, password });
  assert.ok(resumed.ok, resumed.code);
  assert.equal(resumed.connection.connectionId, connectionId);
  await row.click();
  await page.getByText(remoteMessage, { exact: true }).last().waitFor();
  await checkSidebar(page, cloud);
  await escape.waitFor();
  const stopped = await rawApiJson(live.baseUrl, processPath + 'status', { token });
  assert.equal(stopped.json.data.state, 'stopped');
  const local = await switchLocation(ui, 'local', () => escape.click());
  assert.equal(local.coldExport, true);
  assert.equal(local.sourceNativeSessionId, cloud.targetNativeSessionId);
  await readTranscript(page, remoteMessage);
  await readDestination(desktop.bridge, local, [FIRST_MESSAGE, remoteMessage]);
  assert.deepEqual(await registeredProject(desktop, local.targetNativeSessionId), project);
  const status = await rawApiJson(live.baseUrl, processPath + 'status', { token });
  assert.equal(status.json.data.state, 'stopped');
  const after = await getCredits();
  assert.equal(after.balance.totalAvailable, 0);
  assert.deepEqual(after.ledger.entries, before.ledger.entries);
});

desktopTest('a new cloud conversation reopens read-only after stop, resumes on demand and carries new messages home', async ({
  desktop, ui, live, token, originalId,
}) => {
  const { page } = ui;
  const { ipc } = desktop;
  const { connectionId, spaceId, targetKey, generationId } = await signIn(ipc);
  await ui.choose('primary-cloud');
  await page.waitForFunction(() => document.querySelector('[data-dshc-target-trigger]')?.innerText.includes('云端'));
  const initial = 'Created on a remote machine';
  await ui.send(initial);
  const triggerId = await ui.trigger.getAttribute('data-dshc-target-trigger');
  const sessionKey = triggerId.slice('dshc_composer_'.length);
  const row = page.locator(`[data-row-key="session:${sessionKey}"]`);
  await row.waitFor();
  const runtime = '/api/v1/spaces/' + spaceId + '/runtime/';
  const stop = await rawApiJson(live.baseUrl, runtime + 'stop', { method: 'POST', token });
  assert.equal(stop.json.data.state, 'stopped');
  const original = desktop.foundation.envRegistry.get(targetKey);
  await assert.rejects(original.rpc.call('/api', 'session/list', { args: { _request: {} } }),
    { code: 'RUNTIME_UNAVAILABLE' });
  const directory = await ipc.readOffline({ connectionId, spaceId, generationId });
  assert.ok(directory.ok, directory.code);
  assert.equal(directory.value.sessions.length, 1);
  const [session] = directory.value.sessions;
  const snapshot = await ipc.readOffline({ connectionId, spaceId, generationId, sessionId: session.sessionId });
  assert.ok(snapshot.ok, snapshot.code);
  const stored = userTexts(snapshot.value.frame.records.map(row => row.event));
  assert.deepEqual(stored.filter(text => text === initial), [initial]);
  const logout = await ipc.authAction({ action: 'logout', connectionId });
  assert.ok(logout.ok);
  await row.waitFor({ state: 'hidden' });
  const login = await ipc.authAction({ action: 'login', usernameOrEmail: username, password });
  assert.ok(login.ok, login.code);
  assert.equal(login.connection.targetKey, targetKey);
  assert.notEqual(login.connection.generationId, generationId);
  await row.click();
  await page.getByText(initial, { exact: true }).last().waitFor();
  const wake = page.locator('[data-dshc-action="wake-runtime"]:visible');
  await wake.waitFor();
  const status = async () => (await rawApiJson(live.baseUrl, runtime + 'status', { token })).json.data.state;
  assert.equal(await status(), 'stopped');
  await wake.click();
  await wake.waitFor({ state: 'hidden' });
  assert.equal(await status(), 'running');
  const next = 'Sent after waking the runtime';
  await ui.send(next);
  let retry;
  if (nativeRunner) {
    await ui.choose('local');
    const busy = page.locator(`[data-dshc-issue="${sessionKey}"]:visible`);
    await busy.waitFor();
    assert.equal(ui.events.at(-1)?.lastErrorCode, 'SESSION_BUSY');
    assert.match(await busy.getByRole('alert').innerText(), /停止生成/);
    await stopTestGeneration(desktop, targetKey, session.sessionId, next);
    retry = () => busy.getByRole('button', { name: '重试' }).click();
  }
  const local = await switchLocation(ui, 'local', retry);
  assert.equal(local.sourceNativeSessionId, session.sessionId);
  await page.getByText(initial, { exact: true }).last().waitFor();
  await page.getByText(next, { exact: true }).last().waitFor();
  const messages = [initial, next];
  const marker = path.join(desktop.home, 'no-workspace', 'other-conversation.txt');
  atomicWriteFileSync(marker, 'Private to another conversation');
  await readDestination(desktop.bridge, local, messages, { project: false });
  await page.locator(`[data-row-key="session:${local.targetClientSessionKey}"]`).waitFor();
  await row.waitFor({ state: 'hidden' });

  const remote = await switchLocation(ui, 'primary-cloud');
  await page.locator(`[data-row-key="session:${remote.targetClientSessionKey}"]`).waitFor();
  const env = desktop.foundation.envRegistry.get(targetKey);
  const workspaces = await env.rpc.call('/api', 'workspace/list', { args: { _request: {} } });
  assert.ok(workspaces.ok, workspaces.error?.code);
  assert.deepEqual(workspaces.value.items, [], 'scratch transfer invented a project');
  const list = await env.rpc.call('/api', 'session/list', { args: { _request: {} } });
  assert.ok(list.ok, list.error?.code);
  assert.deepEqual(list.value.items.map(s => [s.sessionId, s.isScratch]), [[remote.targetNativeSessionId, true]]);
  const back = await switchLocation(ui, 'local');
  await page.locator(`[data-row-key="session:${back.targetClientSessionKey}"]`).waitFor();
  await readDestination(desktop.bridge, back, messages, { project: false });
  assert.equal(fs.readFileSync(marker, 'utf8'), 'Private to another conversation');
  await ui.checkFeedback();
  // A row displayed from an optimistic cache is insufficient. Reload the
  // client, visit a different chat, then reopen from the persisted catalog.
  await page.reload();
  await openOriginalChat(page, originalId);
  await page.locator(`[data-row-key="session:${back.targetClientSessionKey}"]`).click();
  await page.locator(`[data-dshc-target-trigger="dshc_composer_${back.targetClientSessionKey}"]:visible`).waitFor();
  const chat = page.locator('[data-conversation-scroll]:visible').last();
  for (const text of messages) await chat.getByText(text, { exact: true }).last().waitFor();
}, { runnerEntryPath: nativeRunner });

async function seedTeammate({ ipc, botRpc, rpc, bridge }) {
  await signIn(ipc);
  const { bot, sessionId } = await botRpc('bots.create', { name: 'Fixture Bot', skipKickoff: true });
  await rpc('session/selectModel', { request: { sessionId, provider: 'deepseek-official', model: 'deepseek-flash' } });
  await rpc('session/rename', { request: { sessionId, title: 'Managed conversation' } });
  await assert.rejects(bridge.freezeEntity({ opId: randomUUID(), entityId: sessionId, entityKind: 'session' }),
    { code: 'MANAGED_SESSION' });
  return bot.id;
}

async function checkTeammate({ botRpc, bridge }, botId, destination, iteration) {
  const { chatSessionId } = await botRpc('bots.get', { botId });
  assert.equal(chatSessionId, destination.targetNativeSessionId);
  const request = { opId: randomUUID(), entityId: botId, entityKind: 'bot' };
  const { snapshot } = await bridge.freezeEntity(request);
  try {
    const { workItems, files } = snapshot.teammate;
    assert.equal(workItems.length, 1);
    assert.equal(workItems[0].title, 'Saved in cloud');
    assert.equal(workItems[0].number, 2, 'the local task already owns number 1');
    const note = files.find(file => file.relPath === 'NOTES.md');
    assert.equal(Buffer.from(note.contentBase64, 'base64').toString().trim(), 'Updated in cloud ' + iteration);
  } finally {
    await bridge.retireLease({ ...request, unfreeze: true, reason: 'Verified imported teammate' });
  }
}

desktopTest('sidebar and composer move one teammate with its home, updated notes and task number collisions', async ({
  desktop, ui, originalId: botId,
}) => {
  const { page } = ui;
  const card = page.getByText('Fixture Bot', { exact: true }).first();
  await card.waitFor();
  const blocked = await page.evaluate(id => window.__DSH_CLOUD_V2_SWITCH__.switchEntity({
    entityId: id, entityKind: 'bot', srcTarget: { kind: 'local' }, dstTarget: { kind: 'primary-cloud' },
    botAutomationState: { runningWorkers: 1 },
  }), botId);
  assert.equal(blocked.state, 'BLOCKED_AUTOMATION');
  const issue = page.locator(`[data-bot-switch-issue="${botId}"]`);
  await issue.getByText(/后台执行任务/).waitFor();
  assert.equal(await page.locator('[data-dshc-modal]').count(), 0);
  await issue.getByRole('button').click();
  await issue.waitFor({ state: 'hidden' });
  const sidebar = async kind => {
    await card.click({ button: 'right' });
    await page.locator('[data-bot-action=switch-host]').click();
    await page.locator(`[data-dshc-pick="${kind}"]:visible`).first().click();
  };
  for (let i = 0; i < 2; i++) {
    const cloud = await switchLocation(i === 0 ? { ...ui, choose: sidebar } : ui, 'primary-cloud');
    assert.equal(cloud.entityKind, 'bot');
    assert.equal(cloud.entityId, botId);
    await card.click();
    await page.locator(`[data-dshc-target-trigger="dshc_composer_${cloud.targetClientSessionKey}"]:visible`).first().waitFor();
    const call = (method, params) => page.evaluate(async args => {
      const target = window.__DSH_ENV_REGISTRY__.get(args.key);
      const result = await target.botsRpc(args.method, args.params);
      if (!result.ok) throw new Error(args.method + ' rejected');
    }, { method, params, key: cloud.dstTargetKey });
    await call('bots.files.write', { botId, path: 'NOTES.md', content: 'Updated in cloud ' + i });
    if (i === 0) {
      await call('bots.items.add', {
        ownerBotId: botId, botId, chatId: cloud.targetClientSessionKey, source: { kind: 'home' }, title: 'Saved in cloud',
      });
      const alt = await desktop.botRpc('bots.create', { name: 'Local Bot', skipKickoff: true });
      await desktop.botRpc('bots.items.add', {
        ownerBotId: alt.bot.id, chatId: alt.sessionId, source: { kind: 'home' }, title: 'Local task',
      });
    }
    const back = await switchLocation(ui, 'local');
    assert.equal(back.entityKind, 'bot');
    assert.equal(back.entityId, botId);
    assert.equal(back.sourceSessionId, cloud.targetClientSessionKey);
    await checkTeammate(desktop, botId, back, i);
    await ui.checkFeedback();
  }
}, { whale: true, seed: seedTeammate });

for (const generation of ['legacy', 'current']) {
  desktopTest('new conversation in a cloud project with ' + generation + ' runtime', async ({
    desktop, ui, originalId, t,
  }) => {
    const { page } = ui;
    await signIn(desktop.ipc);
    await openOriginalChat(page, originalId);
    const cloud = await switchLocation(ui, 'primary-cloud');
    await checkSidebar(page, cloud);
    const remote = desktop.foundation.envRegistry.get(cloud.dstTargetKey);
    const call = remote.rpc.call.bind(remote.rpc);
    const list = async () => (await call('/api', 'workspace/list', { args: { _request: {} } })).value.items;
    const [project] = await list();
    const calls = [];
    const { createEnvironmentRegistry } = require('../../shared/env-client');
    const published = createEnvironmentRegistry({
      fetchImpl: async () => new Response('not found', { status: 404 }),
    }).register({
      targetKey: cloud.dstTargetKey, targetRef: remote.targetRef, generationId: 1,
      gatewayOrigin: 'http://127.0.0.1:4999', gatewayToken: 'fixture',
    });
    // Emulate the published controller's unknown-method response and id-only
    // create receipt. Keep the real IPC, workspace, creation, follow and send.
    t.mock.method(remote.rpc, 'call', async (channel, endpoint, payload, signal) => {
      if (endpoint === 'session/ensureBlank' || endpoint === 'session/create') {
        calls.push([endpoint, payload.args.request.workspaceId]);
      }
      if (generation === 'legacy' && endpoint === 'session/ensureBlank') {
        return published.rpc.call(channel, endpoint, payload, signal);
      }
      const result = await call(channel, endpoint, payload, signal);
      if (generation === 'legacy' && endpoint === 'session/create' && result.ok) return { ok: true, value: { sessionId: result.value.sessionId } };
      return result;
    });
    await page.getByRole('button', { name: '新建会话', exact: true }).first().click();
    await page.waitForFunction(key => {
      const trigger = document.querySelector('[data-dshc-target-trigger]');
      return trigger && !trigger.dataset.dshcTargetTrigger.includes(key) && trigger.innerText.includes('云端');
    }, cloud.targetClientSessionKey, { timeout: 10000 });
    const { assertSessionCreationCalls, parseEnsureBlankEnv } = await import('../../../scripts/cloud-rpc/session-capability.mjs');
    const mode = assertSessionCreationCalls(calls, {
      generation,
      ensureBlankSupported: generation === 'legacy' ? false : (parseEnsureBlankEnv(process.env.WISLE_IMAGE_ENSURE_BLANK) ?? true),
      workspaceId: project.workspaceId,
    });
    const [updated] = await list();
    assert.equal(updated.workspaceId, project.workspaceId);
    assert.equal(updated.sessionIds.length, 2);
    assert.equal(new Set(updated.sessionIds).size, 2);
    const id = updated.sessionIds.find(value => value !== cloud.targetNativeSessionId);
    assert.ok(id);
    const initialSessionIds = [...updated.sessionIds].sort();

    if (mode === 'native-ensureBlank') {
      // Native ensureBlank replay with the same operationId must return the same
      // session and never create a second session in the workspace.
      const operationId = randomUUID();
      const first = await call('/api', 'session/ensureBlank', { args: { request: { workspaceId: project.workspaceId, operationId } } });
      const second = await call('/api', 'session/ensureBlank', { args: { request: { workspaceId: project.workspaceId, operationId } } });
      assert.equal(first.ok, true, first.error?.code);
      assert.equal(second.ok, true, second.error?.code);
      assert.equal(second.value.sessionId, first.value.sessionId, 'ensureBlank replay returned a different session');
    } else {
      // Router must memoize unavailable ensureBlank for this workspace: a second
      // attempt returns method-unavailable without probing or creating upstream.
      const callsBeforeReprobe = calls.length;
      const reprobe = await page.evaluate(async ({ targetKey, path, operationId }) => {
        const transport = globalThis.__DSH_TRANSPORT__;
        const next = { call() { throw new Error('Unexpected local route during remote ensureBlank reprobe'); } };
        const listed = await transport.routes.call(next, '/api', 'workspace/list', { args: { targetKey, _request: {} } });
        const workspace = listed?.ok ? listed.value.items.find(item => item.path === path) : undefined;
        if (!workspace) return { ok: false, error: { code: 'client-workspace-lookup-failed' } };
        return transport.routes.call(next, '/api', 'session/ensureBlank', {
          args: { request: { workspaceId: workspace.workspaceId, operationId } },
        });
      }, { targetKey: cloud.dstTargetKey, path: project.path, operationId: randomUUID() });
      assert.equal(reprobe.ok, false);
      assert.equal(reprobe.error?.code, 'gateway/method-unavailable');
      assert.equal(reprobe.error?.details?.endpoint, 'session/ensureBlank');
      assert.equal(calls.length, callsBeforeReprobe, 'Memoized legacy ensureBlank re-probed or created sessions upstream');

      // The legacy fallback passes preferredSessionId as sessionId to session/create;
      // repeating it on a still-blank session must reuse it rather than duplicate.
      for (let attempt = 0; attempt < 2; attempt++) {
        const replay = await call('/api', 'session/create', {
          args: { request: { workspaceId: project.workspaceId, sessionId: id } },
        });
        assert.equal(replay.ok, true, replay.error?.code);
        assert.equal(replay.value.sessionId, id, 'Fallback create replay minted a new session instead of reusing');
      }
    }
    const [afterReplays] = await list();
    assert.deepEqual([...afterReplays.sessionIds].sort(), initialSessionIds, 'Blank creation replay created a duplicate session');
    await ui.send('First turn in cloud project');
    if (nativeRunner) {
      await stopTestGeneration(desktop, cloud.dstTargetKey, id, 'First turn in cloud project');
    } else {
      const events = await call('/api', 'session/events', { args: { request: { sessionId: id } } });
      assert.deepEqual(userTexts(events.value.items), ['First turn in cloud project']);
    }
  }, { runnerEntryPath: nativeRunner });
}
