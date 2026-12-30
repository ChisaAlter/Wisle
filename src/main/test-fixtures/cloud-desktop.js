'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { createUniqueDir, atomicWriteFileSync } = require('../../shared/fs-safe');
const { createCloudV2Foundation } = require('../cloud-v2');
const { registerCloudV2Ipc } = require('../cloud-v2/ipc/cloud-v2-ipc');
const { DesktopHostProcess } = require('../desktop-host-process');
const { ensureDesktopDshCloudV2 } = require('../dsh-cloud-v2-desktop');
const { REPO_ROOT, isolatedEnvironment } = require('./cloud-live');

// CI can pin a built Harness outside a worktree whose bundles are being
// rebuilt. Each daemon and its browser must use a single set of artifacts.
const harnessRoot = process.env.WISLE_CLOUD_TEST_HARNESS_ROOT
  ? path.resolve(process.env.WISLE_CLOUD_TEST_HARNESS_ROOT)
  : path.join(REPO_ROOT, 'vendor', 'deepseek-harness');
const ATTACHMENT = Buffer.from('Only in the original attachment\n');
const FIRST_MESSAGE = 'Ready for a round trip';

// Only the Electron transport is in-memory. Use the actual preload contract,
// sender checks, registration, data relay, subscriptions and state projections.
function connectDesktop(foundation, origin, buildShellApi) {
  const handlers = new Map();
  const renderer = new EventEmitter();
  const contents = new EventEmitter();
  contents.mainFrame = { url: origin + '/index.html' };
  contents.send = (key, payload) => renderer.emit(key, {}, structuredClone(payload));
  contents.isDestroyed = () => false;
  const event = { sender: contents, senderFrame: contents.mainFrame };
  registerCloudV2Ipc({
    getCloudV2: () => foundation, getHarnessWebContents: () => contents,
    ipcMain: { handle: (key, fn) => handlers.set(key, fn), on: () => {} },
    senderOptions: {
      surfaces: { harness: contents, harnessOrigin: origin, boot: null, launcher: null },
      isHarnessUrl: (url, expected) => new URL(url).origin === expected,
    },
  });
  renderer.invoke = async (key, ...args) => {
    assert.ok(handlers.has(key), 'unregistered channel ' + key);
    return structuredClone(await handlers.get(key)(event, ...structuredClone(args)));
  };
  return {
    ipc: buildShellApi('harness', renderer).cloudV2,
    close() { contents.emit('destroyed'); renderer.removeAllListeners(); },
  };
}

async function stagePlugin(home, profileDir) {
  const { buildDshCloudV2Client } = await import('../../../scripts/build-dsh-cloud-v2-client.mjs');
  const packageRoot = path.join(REPO_ROOT, 'vendor', 'dsh-cloud-v2');
  const sourceDir = path.join(home, 'plugin', 'dsh-cloud-v2');
  // The shared ESM facade resolves desktop code relative to its real path.
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.symlinkSync(path.join(REPO_ROOT, 'vendor', 'dsh-shared'), path.join(home, 'plugin', 'dsh-shared'), 'junction');
  for (const file of ['lib', 'package.json', 'README.md', 'cordis.patch.yml']) {
    fs.cpSync(path.join(packageRoot, file), path.join(sourceDir, file), { recursive: true });
  }
  await buildDshCloudV2Client({ packageRoot, output: path.join(sourceDir, 'client', 'client.js'), force: true, silent: true });
  return ensureDesktopDshCloudV2({ sourceDir, harnessRoot, profileDir }).overlayFile;
}

function hostClient({ baseUrl, authenticationCookie }) {
  const headers = { Cookie: authenticationCookie };
  async function rpc(method, args) {
    const response = await fetch(baseUrl + '/api/' + method, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload: { args } }),
    });
    assert.equal(response.status, 200, method);
    const { result } = await response.json();
    assert.ok(result.ok, method + ' ' + result.error?.code);
    return result.value;
  }
  async function upload(sessionId) {
    const query = new URLSearchParams({ sessionId, name: 'fixture.txt' });
    const response = await fetch(baseUrl + '/api/session/uploadFileBinary?' + query, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/octet-stream' }, body: ATTACHMENT,
    });
    const upload = await response.json();
    assert.ok(upload.ok, 'binary upload');
    return upload.value.receiptId;
  }
  async function botRpc(method, params = {}) {
    const response = await fetch(baseUrl + '/dsh-bots/rpc', {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ method, params }),
    });
    const result = await response.json();
    assert.ok(result.ok, method + ' ' + result.error?.code);
    return result.result;
  }
  return { rpc, upload, botRpc };
}

async function createConversation({ rpc, upload, workspace }, { workspaceId, title = 'Crossing' } = {}) {
  workspaceId ??= (await rpc('workspace/create', { request: { path: workspace } })).workspace.workspaceId;
  const { sessionId } = await rpc('session/create', { request: { workspaceId } });
  const send = (method, args) => rpc('session/' + method, { request: { sessionId, ...args } });
  await send('selectModel', { provider: 'deepseek-official', model: 'deepseek-flash' });
  await send('rename', { title });
  await send('prompt', {
    requestId: randomUUID(), mode: 'queue',
    content: [{ type: 'text', text: FIRST_MESSAGE }, { type: 'file', receiptId: await upload(sessionId) }],
  });
  const call = (method, request) => rpc('session/' + method, request ? { request } : { _request: {} });
  await settleTestTurn(call, sessionId, FIRST_MESSAGE);
  return sessionId;
}

function userTexts(events) {
  return events.filter(event => event?.type === 'user/message').flatMap(event =>
    (event.data?.content ?? []).filter(part => part.type === 'text').map(part => part.text));
}

async function stopTestGeneration(desktop, targetKey, sessionId, message) {
  const { rpc } = desktop.foundation.envRegistry.get(targetKey);
  async function call(method, request) {
    const args = request ? { request } : { _request: {} };
    const result = await rpc.call('/api', 'session/' + method, { args });
    assert.ok(result.ok, result.error?.code);
    return result.value;
  }
  await settleTestTurn(call, sessionId, message);
}

// A queued prompt can return before the journal or the running flag changes.
// Both the local host and the published runner must prove the user turn is
// durable before cancellation, then prove that it survived the idle transition.
async function settleTestTurn(call, sessionId, message) {
  async function waitUntil(check, failure) {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await check()) return;
      await delay(80);
    }
    assert.fail(failure);
  }
  const hasMessage = async () => {
    const { records } = await call('events', { address: { kind: 'session', sessionId } });
    return userTexts(records.map(row => row.event)).includes(message);
  };
  await waitUntil(hasMessage, 'model started without a durable user message');
  let cancelled = false;
  await waitUntil(async () => {
    const { items } = await call('list');
    const row = items.find(item => item.sessionId === sessionId);
    if (row?.running && !cancelled) {
      await call('cancel', { sessionId });
      cancelled = true;
    }
    return row?.running === false;
  }, 'test conversation did not become idle');
  assert.ok(await hasMessage(), 'user message was lost while settling the run');
}

async function startDesktop(live, {
  buildShellApi, whale = false, enableDeviceTunnel = false, connect = connectDesktop, nodeExecutable = process.execPath, openExternal,
}) {
  const home = createUniqueDir(live.tmpRoot, 'desktop-');
  const workspace = path.join(home, 'workspace');
  fs.mkdirSync(workspace);
  atomicWriteFileSync(path.join(workspace, 'notes.txt'), 'Original workspace');
  const profileDir = path.join(home, 'profiles', 'web');
  const patchFiles = [await stagePlugin(home, profileDir)];
  if (whale) {
    const { ensureDesktopDshWhale } = require('../dsh-whale-desktop');
    patchFiles.push(ensureDesktopDshWhale({ harnessRoot, profileDir, sourceDir: path.join(REPO_ROOT, 'vendor/dsh-whale') }).overlayFile);
  }
  const patch = path.join(home, 'headless.yml');
  atomicWriteFileSync(patch, JSON.stringify(['cua-runtime', 'cua-macos', 'cua-windows', 'ui-cua'].map(id => ({ id, disabled: true }))));
  let ready;
  const foundation = createCloudV2Foundation({
    // This fixture never reads the user's login keychain, including under Electron.
    enableDeviceTunnel, userDataDir: home, dshHome: home, primaryOrigin: live.baseUrl, safeStorage: null,
    ...(openExternal ? { openExternal } : {}),
    getDaemonCookie: () => ready?.authenticationCookie, getDaemonBaseUrl: () => ready?.baseUrl,
  });
  const bridge = foundation.daemonBridge;
  const failures = [];
  const host = new DesktopHostProcess({
    harnessRoot, workspace, profile: 'web', patchFiles: [...patchFiles, patch],
    host: '127.0.0.1', port: 0, dshHome: home,
    internalSecrets: { DSH_CLOUD_PLACEMENT_HANDSHAKE: bridge.beginHostHandshake() },
    env: isolatedEnvironment(home), nodeExecutable,
    onLog: line => { if (/dsh-cloud-v2.*failed/i.test(line)) failures.push(line.slice(0, 260)); },
  });
  let connection;
  async function stop() {
    connection?.close();
    foundation.dispose();
    await host.stop(false);
  }
  try {
    ready = await host.start();
    assert.deepEqual(failures, [], 'desktop cloud plugin failed to activate');
    connection = connect(foundation, new URL(ready.baseUrl).origin, buildShellApi);
    return { ready, bridge, home, workspace, foundation, ipc: connection.ipc, ...hostClient(ready), stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

module.exports = {
  startDesktop, createConversation, connectDesktop, harnessRoot, ATTACHMENT, FIRST_MESSAGE, userTexts, stopTestGeneration,
};
