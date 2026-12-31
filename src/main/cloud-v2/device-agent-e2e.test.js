'use strict';

/**
 * End-to-end integration for cloud main-bot device subagent tools + default-on sharing:
 *
 * Real Wisle-Cloud server (in-process from compiled `dist/server.js`) + two real
 * Wisle desktop `createCloudV2Foundation` source endpoints (simulated win32 and
 * darwin device platforms over real Ed25519 WSS tunnels and real `liveShare`
 * bridges with default-ON cloud sharing) + real `wisle-sandbox-plugin` bootstrap
 * mounting `wisle_device_agent_*` tools with a real runner token. Each simulated
 * source device runs a real local compile/test/fix loop via child_process inside
 * its own temp project directory and returns real results over the tunnel.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { pathToFileURL } = require('node:url');
const { createCloudV2Foundation } = require('./index');
const { createWorkspaceAuthority } = require('../workspace-authority');
const { withOwnedTempDir } = require('../../shared/fs-safe');
const { rawApiJson } = require('../test-fixtures/cloud-live');

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const WISLE_CLOUD_ROOT = process.env.WISLE_CLOUD_ROOT
  ? path.resolve(process.env.WISLE_CLOUD_ROOT)
  : path.resolve(REPO_ROOT, '..', 'Wisle-Cloud');
const EFFECTIVE_CLOUD_ROOT = WISLE_CLOUD_ROOT;
const CLOUD_SERVER_DIST = process.env.WISLE_CLOUD_DIST_SERVER
  ? path.resolve(process.env.WISLE_CLOUD_DIST_SERVER)
  : path.join(WISLE_CLOUD_ROOT, 'dist', 'server.js');
const DEVICE_AGENT_TOOLS_PATH = path.join(EFFECTIVE_CLOUD_ROOT, 'docker', 'vendor', 'dsh-cloud', 'lib', 'device-agent-tools.js');
const PLUGIN_PATH = path.join(EFFECTIVE_CLOUD_ROOT, 'docker', 'wisle-sandbox-plugin', 'index.mjs');
const E2E_AVAILABLE =
  fs.existsSync(CLOUD_SERVER_DIST)
  && fs.existsSync(DEVICE_AGENT_TOOLS_PATH)
  && fs.existsSync(PLUGIN_PATH);

async function waitFor(predicate, timeoutMs = 15_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function writeJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

/**
 * Simulated local Harness daemon for one source desktop. Executes a genuine
 * test -> fix -> re-test build loop with child_process in the session cwd.
 */
async function startSimulatedHarness(t, { platform, projectDir, providerId, modelId }) {
  const sessions = new Map();
  let sessionSeq = 0;

  function pushEvent(s, type, data) {
    const seq = s.nextSeq++;
    s.events.push({ type: 'event', event: { seq, type, time: Date.now(), data } });
  }

  async function runTestCommand(cwd) {
    try {
      const out = await execFileAsync(process.execPath, ['test.js'], { cwd, timeout: 10_000 });
      return { code: 0, text: String(out.stdout || out.stderr || '').trim() };
    } catch (err) {
      return { code: typeof err.code === 'number' ? err.code : 1, text: String(err.stderr || err.message || '').trim() };
    }
  }

  async function runAgentLoop(s, promptText) {
    const turn = s.prompts.length;
    pushEvent(s, 'turn/start', { turn });
    const firstRun = await runTestCommand(s.cwd);
    pushEvent(s, 'tool/call', { turn, callId: `c${turn}a`, name: 'bash', arguments: JSON.stringify({ command: 'node test.js' }) });
    pushEvent(s, 'tool/result', { turn, message: { content: [{ type: 'text', text: `exit=${firstRun.code} ${firstRun.text}` }], isError: firstRun.code !== 0 } });

    if (firstRun.code !== 0) {
      // Local agent diagnoses failing test and edits source on this device.
      const targetFile = path.join(s.cwd, 'src', 'sum.js');
      const before = fs.readFileSync(targetFile, 'utf8');
      const after = before.replace('a - b', 'a + b');
      fs.writeFileSync(targetFile, after);
      pushEvent(s, 'tool/call', { turn, callId: `c${turn}b`, name: 'edit', arguments: JSON.stringify({ file_path: targetFile }) });
      pushEvent(s, 'tool/result', { turn, message: { content: [{ type: 'text', text: 'Updated src/sum.js' }] } });
    }

    const finalRun = await runTestCommand(s.cwd);
    pushEvent(s, 'tool/result', { turn, message: { content: [{ type: 'text', text: `final exit=${finalRun.code} ${finalRun.text}` }], isError: finalRun.code !== 0 } });
    const report = finalRun.code === 0
      ? `[${platform}] 编译/测试任务完成：初次失败已修复并验证通过（exit 0，${finalRun.text}）。收到指令：${promptText.slice(0, 60)}`
      : `[${platform}] 测试仍失败（exit ${finalRun.code}）：${finalRun.text}`;
    pushEvent(s, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: report }] } });
    pushEvent(s, 'turn/end', { turn, reason: finalRun.code === 0 ? { kind: 'completed' } : { kind: 'error', error: { message: report } } });
  }

  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk.toString('utf8');
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { return writeJson(res, 400, { ok: false }); }

    if (req.url === '/dsh-bots/rpc') {
      return writeJson(res, 200, { ok: true, result: { items: [] } });
    }
    if (!String(req.url || '').startsWith('/api/')) {
      return writeJson(res, 404, { ok: false });
    }
    const rpcId = body.rpcId || 'rpc_local';
    const endpoint = String(req.url || '').slice('/api/'.length);
    const payload = body.payload || {};
    const ok = (value) => writeJson(res, 200, { type: 'server-response', rpcId, result: { ok: true, value } });
    const fail = (code, message) => writeJson(res, 200, { type: 'server-response', rpcId, result: { ok: false, error: { code, message } } });

    if (endpoint === 'session/create') {
      const r = payload.args?.request || {};
      const sessionId = `sess_${platform}_${++sessionSeq}_${crypto.randomBytes(3).toString('hex')}`;
      const cwd = r.cwd || projectDir;
      const s = { sessionId, cwd, events: [], nextSeq: 0, selectedModel: null, prompts: [], cancelled: false };
      sessions.set(sessionId, s);
      return ok({ sessionId, agentPreset: 'default' });
    }
    if (endpoint === 'session/modelCatalog') {
      return ok({
        groups: [{ id: providerId, name: `${platform} provider`, models: [{ id: modelId, name: `${platform} local model` }] }],
        default: { provider: providerId, model: modelId },
      });
    }
    if (endpoint === 'permissionPresets/catalog') {
      return ok({ presets: [{ id: 'workspace-write', name: 'Workspace Write' }] });
    }
    if (endpoint === 'session/selectModel') {
      const r = payload.args?.request || {};
      const s = sessions.get(r.sessionId);
      if (!s) return fail('session/not-found', 'session not found');
      assert.equal(r.saveAsDefault, false, 'device subagent model selection must not overwrite device global default');
      s.selectedModel = { provider: r.provider, model: r.model };
      return ok({ selected: s.selectedModel });
    }
    if (endpoint === 'session/prompt') {
      const r = payload.args?.request || {};
      const s = sessions.get(r.sessionId);
      if (!s) return fail('session/not-found', 'session not found');
      const text = (r.content || []).map((b) => b?.text || '').join('\n');
      s.prompts.push({ text, requestId: r.requestId, mode: r.mode });
      setImmediate(() => {
        runAgentLoop(s, text).catch((err) => {
          pushEvent(s, 'turn/end', { turn: s.prompts.length, reason: { kind: 'error', error: { message: String(err?.message || err) } } });
        });
      });
      return ok({ accepted: true });
    }
    if (endpoint === 'session/page') {
      const r = payload.args?.request || {};
      const sid = r.address?.sessionId || r.sessionId;
      const s = sessions.get(sid);
      if (!s) return fail('session/not-found', 'session not found');
      const maxMessages = Number(r.maxMessages) || 50;
      const records = s.events.slice(-maxMessages);
      const cursor = s.nextSeq - 1;
      return ok({ cursor, records, hasMore: s.events.length > records.length });
    }
    if (endpoint === 'session/cancel') {
      const r = payload.args?.request || {};
      const s = sessions.get(r.sessionId);
      if (s) pushEvent(s, 'turn/end', { turn: s.prompts.length, reason: { kind: 'aborted' } });
      return ok({ ok: true });
    }
    if (endpoint === 'workspace/list') {
      return ok({
        items: [{ workspaceId: `ws_${platform}`, title: `Project ${platform}`, path: projectDir, sessionIds: [] }],
        pinnedSessionIds: [], archivedSessionIds: [], scratchCwd: projectDir,
      });
    }
    if (endpoint === 'session/list') {
      return ok({ items: [] });
    }
    return fail('not-implemented', `mock harness unsupported endpoint ${endpoint}`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  }));
  return { server, origin, sessions };
}

async function mountCloudSandboxPlugin({ toolsSandbox, userToken, spaceId, controlUrl, runnerToken, defineTool }) {
  const pluginMod = await import(pathToFileURL(PLUGIN_PATH).href);
  const routes = new Map();
  const toolMap = new Map();
  const toolsService = {
    register(tool) {
      toolMap.set(tool.name, tool);
      return () => toolMap.delete(tool.name);
    },
    names() { return { known: [...toolMap.keys()] }; },
  };
  const credentialsStub = { describe: () => [] };
  const ctx = {
    webServer: {
      register(entry) {
        routes.set(entry.path, entry.handler);
        return () => routes.delete(entry.path);
      },
    },
    connection: {
      createPeer: () => ({ dispose() {} }),
      authentication: { register: () => () => {} },
      fetch: { register: () => () => {} },
    },
    get(key) {
      if (key === 'tools') return toolsService;
      if (key === 'credentials') return credentialsStub;
      if (key === 'appReady') return { onReady: (fn) => { fn(); return () => {}; } };
      return undefined;
    },
    inject: (deps, fn) => {
      if (deps.includes('tools')) fn({ tools: toolsService });
      else fn({ credentials: credentialsStub });
    },
    effect: () => {},
  };

  const envKeys = ['WISLE_VENDOR_DIR', 'DSH_HOME', 'WISLE_SPACE_ID', 'WISLE_SANDBOX_INTERNAL_TOKEN'];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  process.env.WISLE_VENDOR_DIR = path.join(EFFECTIVE_CLOUD_ROOT, 'docker', 'vendor');
  process.env.DSH_HOME = path.join(toolsSandbox, 'plugin-dsh-home');
  process.env.WISLE_SPACE_ID = spaceId;
  process.env.WISLE_SANDBOX_INTERNAL_TOKEN = 'sandbox_internal_secret_for_e2e';
  fs.mkdirSync(process.env.DSH_HOME, { recursive: true });

  await pluginMod.apply(ctx, {
    importLlmModule: async () => ({ LlmError: class FakeLlmError extends Error {} }),
    defineTool,
  });

  const srv = http.createServer((req, res) => {
    const handler = routes.get(new URL(req.url || '/', 'http://127.0.0.1').pathname);
    if (!handler) { res.writeHead(404); res.end(); return; }
    void handler(req, res);
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const pluginOrigin = `http://127.0.0.1:${srv.address().port}`;
  const bsRes = await fetch(`${pluginOrigin}/_wisle/bootstrap`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-wisle-internal-token': 'sandbox_internal_secret_for_e2e',
      'x-wisle-space-id': spaceId,
    },
    body: JSON.stringify({ controlToken: runnerToken, controlUrl, spaceId }),
  });
  const bsJson = await bsRes.json();

  for (const key of envKeys) {
    if (prevEnv[key] === undefined) delete process.env[key];
    else process.env[key] = prevEnv[key];
  }

  return {
    bsJson,
    toolMap,
    async close() {
      await new Promise((resolve) => { srv.closeAllConnections?.(); srv.close(() => resolve()); });
    },
  };
}

describe('cloud device-agent E2E (real Wisle-Cloud + real WSS tunnels + sandbox tools)', { skip: E2E_AVAILABLE ? false : `Wisle-Cloud build or sandbox tools not found under ${EFFECTIVE_CLOUD_ROOT}`, timeout: 120_000 }, () => {
  it('lists win32+darwin devices, dispatches local compile/test/fix tasks, returns aggregated summary, honors offline & opt-out semantics', async (t) => {
    await withOwnedTempDir('wisle-device-agent-e2e-', async (tmpRoot) => {
      const { startWisleCloudServer } = await import(pathToFileURL(CLOUD_SERVER_DIST).href);
      const cloud = await startWisleCloudServer({
        config: {
          host: '127.0.0.1',
          port: 0,
          sqlitePath: path.join(tmpRoot, 'wisle-cloud.sqlite'),
          runnerWorkspaceRoot: path.join(tmpRoot, 'cloud-workspaces'),
          handoffStorageRoot: path.join(tmpRoot, 'handoffs'),
          bundleStorageRoot: path.join(tmpRoot, 'bundles'),
          driveStorageRoot: path.join(tmpRoot, 'drive'),
          avatarStorageRoot: path.join(tmpRoot, 'avatars'),
          jwtSecret: crypto.randomBytes(32).toString('hex'),
          credentialsMasterKey: crypto.randomBytes(32),
        },
      });
      const cleanups = [];
      let closed = false;
      const closeAll = async () => {
        if (closed) return;
        closed = true;
        while (cleanups.length) {
          try { await cleanups.pop()(); } catch { /* best effort */ }
        }
        await cloud.close();
      };
      t.after(closeAll);

      try {
        const username = `e2e_owner_${crypto.randomBytes(3).toString('hex')}`;
        const password = 'TemporaryPassword1!';
        const reg = await rawApiJson(cloud.baseUrl, '/api/v1/auth/register', {
          method: 'POST', body: { username, email: `${username}@example.com`, password },
        });
        assert.equal(reg.status, 201);
        const userToken = reg.json.data.accessToken;
        const hubSpaceId = reg.json.data.accountHubSpaceId || reg.json.data.defaultSpace.id;
        const userId = reg.json.data.user.id;

        // Server model sharing defaults ON when user never explicitly set it.
        const modelSettingsBefore = await rawApiJson(cloud.baseUrl, `/api/v1/spaces/${hubSpaceId}/models/settings`, {
          token: userToken, headers: { 'x-wisle-space-id': hubSpaceId },
        });
        assert.equal(modelSettingsBefore.json?.data?.enabled, true, 'model cloud sharing defaults ON when never set');
        const modelSettingsOff = await rawApiJson(cloud.baseUrl, `/api/v1/spaces/${hubSpaceId}/models/settings`, {
          method: 'PUT', token: userToken, headers: { 'x-wisle-space-id': hubSpaceId }, body: { enabled: false },
        });
        assert.equal(modelSettingsOff.json?.data?.enabled, false);

        // Build two real Wisle desktop source endpoints (simulated win32 and darwin).
        const winProject = path.join(tmpRoot, 'win-project');
        const macProject = path.join(tmpRoot, 'mac-project');
        fs.mkdirSync(path.join(winProject, 'src'), { recursive: true });
        fs.mkdirSync(path.join(macProject, 'src'), { recursive: true });
        const testScript = "const { sum } = require('./src/sum'); if (sum(20, 22) !== 42) { console.error('FAIL sum(20,22)!==42'); process.exit(1); } console.log('PASS sum(20,22)=42');\n";
        for (const proj of [winProject, macProject]) {
          fs.writeFileSync(path.join(proj, 'src', 'sum.js'), 'exports.sum = (a, b) => a - b;\n');
          fs.writeFileSync(path.join(proj, 'test.js'), testScript);
        }

        const harnessWin = await startSimulatedHarness(t, {
          platform: 'win32', projectDir: winProject, providerId: 'win-local', modelId: 'win-od',
        });
        const harnessMac = await startSimulatedHarness(t, {
          platform: 'darwin', projectDir: macProject, providerId: 'mac-local', modelId: 'mac-od',
        });

        const makeSource = async (label, harness, projectDir) => {
          const userDataDir = path.join(tmpRoot, `userData-${label}`);
          const dshHome = path.join(tmpRoot, `dsh-${label}`);
          fs.mkdirSync(userDataDir, { recursive: true });
          fs.mkdirSync(dshHome, { recursive: true });
          const foundation = createCloudV2Foundation({
            userDataDir, dshHome, primaryOrigin: cloud.baseUrl, safeStorage: null,
            enableDeviceTunnel: true,
            getDaemonBaseUrl: () => harness.origin,
            getDaemonCookie: () => 'dsh_session=e2e',
            workspaceAuthority: createWorkspaceAuthority({ workspace: projectDir }),
            log: () => {},
          });
          cleanups.push(async () => { foundation.deviceTunnel?.disconnect(); foundation.dispose(); });
          await foundation.accounts.login({ action: 'login', usernameOrEmail: username, password });
          await waitFor(() => foundation.deviceTunnel?.getStatus().state === 'connected', 15_000, `${label} tunnel connected`);
          await waitFor(() => foundation.liveShare?.snapshot()?.online === true, 15_000, `${label} liveShare default ON online`);
          const deviceId = foundation.deviceTunnel.getStatus().deviceId;
          return { foundation, deviceId, userDataDir, dshHome };
        };

        const winNode = await makeSource('win', harnessWin, winProject);
        const macNode = await makeSource('mac', harnessMac, macProject);

        // Verify live-share cloudShare default ON persisted on restart for same account (without re-enabling).
        winNode.foundation.deviceTunnel.disconnect();
        winNode.foundation.dispose();
        const restartedWin = createCloudV2Foundation({
          userDataDir: winNode.userDataDir, dshHome: winNode.dshHome, primaryOrigin: cloud.baseUrl, safeStorage: null,
          enableDeviceTunnel: true, getDaemonBaseUrl: () => harnessWin.origin, getDaemonCookie: () => 'dsh_session=e2e',
          workspaceAuthority: createWorkspaceAuthority({ workspace: winProject }), log: () => {},
        });
        cleanups.push(async () => { restartedWin.deviceTunnel?.disconnect(); restartedWin.dispose(); });
        await restartedWin.accounts.login({ action: 'login', usernameOrEmail: username, password });
        await waitFor(() => restartedWin.liveShare?.snapshot()?.online === true, 15_000, 'win liveShare remains ON after restart');

        // Simulate OS platform metadata for these two Linux-hosted simulated endpoints (win32 / darwin).
        const db = cloud.ctx.dbHandle;
        assert.equal(db.dialect, 'sqlite');
        db.rawSqlite.prepare('UPDATE devices SET platform = ? WHERE id = ?').run('win32', restartedWin.deviceTunnel.getStatus().deviceId);
        db.rawSqlite.prepare('UPDATE devices SET platform = ? WHERE id = ?').run('darwin', macNode.deviceId);

        const winDeviceId = restartedWin.deviceTunnel.getStatus().deviceId;
        const macDeviceId = macNode.deviceId;

        // Mint a real revocable runner token for the primary-cloud sandbox.
        const runnerMint = await cloud.ctx.services.auth.mintRunnerAccessToken({ userId, spaceId: hubSpaceId });

        // Bootstrap real sandbox plugin via real HTTP /_wisle/bootstrap with real runner token.
        const sandbox = await mountCloudSandboxPlugin({
          toolsSandbox: tmpRoot,
          spaceId: hubSpaceId,
          controlUrl: cloud.baseUrl,
          runnerToken: runnerMint.token,
          defineTool: (def) => def,
        });
        cleanups.push(sandbox.close);
        assert.equal(sandbox.bsJson.ok, true, JSON.stringify(sandbox.bsJson));
        assert.equal(sandbox.bsJson.toolsActive, true);
        for (const name of ['wisle_device_agent_list', 'wisle_device_agent_dispatch', 'wisle_device_agent_status', 'wisle_device_agent_cancel']) {
          assert.ok(sandbox.toolMap.has(name), `${name} mounted in primary-cloud sandbox tools`);
          assert.ok(sandbox.bsJson.toolNames.includes(name), `${name} visible in toolNames`);
        }

        const listTool = sandbox.toolMap.get('wisle_device_agent_list');
        const dispatchTool = sandbox.toolMap.get('wisle_device_agent_dispatch');
        const statusTool = sandbox.toolMap.get('wisle_device_agent_status');

        // Step 1: cloud tool list sees two online devices with models and workspace paths.
        const listed = await listTool.execute({}, {});
        assert.equal(listed.ok, true);
        const winInfo = listed.devices.find((d) => d.deviceId === winDeviceId);
        const macInfo = listed.devices.find((d) => d.deviceId === macNode.deviceId);
        assert.ok(winInfo && winInfo.online && winInfo.ready && winInfo.platform === 'win32', JSON.stringify(listed.devices));
        assert.ok(macInfo && macInfo.online && macInfo.ready && macInfo.platform === 'darwin', JSON.stringify(listed.devices));
        assert.ok(winInfo.models.some((m) => m.provider === 'win-local' && m.model === 'win-od'));
        assert.ok(macInfo.models.some((m) => m.provider === 'mac-local' && m.model === 'mac-od'));

        // Step 2: main-bot loop dispatches compile/test tasks in parallel to Windows and Mac.
        const [winTask, macTask] = await Promise.all([
          dispatchTool.execute({ deviceId: winDeviceId, cwd: winProject, task: '执行 node test.js 编译测试并修复问题', model: 'win-local/win-od', waitTimeoutMs: 20_000 }, {}),
          dispatchTool.execute({ deviceId: macDeviceId, cwd: macProject, task: '执行测试并修复问题', model: 'mac-local/mac-od', waitTimeoutMs: 20_000 }, {}),
        ]);
        assert.equal(winTask.status, 'completed', JSON.stringify(winTask));
        assert.equal(macTask.status, 'completed', JSON.stringify(macTask));
        assert.equal(winTask.sourceDevice.platform, 'win32');
        assert.equal(macTask.sourceDevice.platform, 'darwin');

        // Step 3: both source devices really executed locally, fixed code on disk, and main session aggregates results.
        assert.match(fs.readFileSync(path.join(winProject, 'src', 'sum.js'), 'utf8'), /a \+ b/);
        assert.match(fs.readFileSync(path.join(macProject, 'src', 'sum.js'), 'utf8'), /a \+ b/);
        assert.match(winTask.resultText, /win32/);
        assert.match(macTask.resultText, /darwin/);
        const mainSessionSummary = `Windows 端子代理结果：${winTask.summary}\nMac 端子代理结果：${macTask.summary}`;
        assert.ok(mainSessionSummary.includes('win32') && mainSessionSummary.includes('darwin'));
        assert.ok(winTask.logs.some((line) => line.includes('node test.js')));

        // Async dispatch + status polling also works.
        const asyncTask = await dispatchTool.execute({ deviceId: macDeviceId, cwd: macProject, task: '异步再验证一次测试' }, {});
        assert.ok(['queued', 'running'].includes(asyncTask.status), JSON.stringify(asyncTask));
        const asyncFinal = await statusTool.execute({ taskId: asyncTask.taskId, waitTimeoutMs: 20_000 }, {});
        assert.equal(asyncFinal.status, 'completed', JSON.stringify(asyncFinal));

        // Unauthorized cwd outside workspace-authority is rejected cleanly (no INTERNAL_ERROR).
        const badCwd = await dispatchTool.execute({ deviceId: macDeviceId, cwd: '/etc', task: 'should fail' }, {});
        assert.equal(badCwd.ok, false);
        assert.notEqual(badCwd.code, 'INTERNAL_ERROR');
        assert.ok(!String(badCwd.message || '').includes('INTERNAL_ERROR'));

        // Step 4: device offline returns explicit readable message (and never INTERNAL_ERROR).
        restartedWin.deviceTunnel.disconnect();
        await waitFor(async () => {
          const l = await listTool.execute({}, {});
          return l.devices.find((d) => d.deviceId === winDeviceId)?.online === false;
        }, 10_000, 'win device offline in list');
        const offlineRes = await dispatchTool.execute({ deviceId: winDeviceId, cwd: winProject, task: 'offline build' }, {});
        assert.equal(offlineRes.ok, false);
        assert.equal(offlineRes.code, 'DEVICE_OFFLINE');
        assert.match(offlineRes.message, /Windows 设备/);
        assert.match(offlineRes.message, /离线/);
        assert.ok(!JSON.stringify(offlineRes).includes('INTERNAL_ERROR'));

        // Explicit cloud-share opt-out on Mac survives reconnect and blocks device-agent dispatch with clear reason.
        await macNode.foundation.liveShare.setEnabled(false);
        assert.equal(macNode.foundation.liveShare.snapshot().enabled, false);
        const macShareOffRes = await dispatchTool.execute({ deviceId: macDeviceId, cwd: macProject, task: 'share disabled check' }, {});
        assert.equal(macShareOffRes.ok, false);
        assert.equal(macShareOffRes.code, 'CLOUD_SHARE_DISABLED');
        assert.ok(!JSON.stringify(macShareOffRes).includes('INTERNAL_ERROR'));
      } finally {
        await closeAll();
      }
    });
  });
});
