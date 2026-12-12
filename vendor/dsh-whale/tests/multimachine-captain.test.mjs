import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { BOTS_SCHEMA_VERSION, openBotsDatabase } from '../lib/bots/db.js';
import {
  SCHEMA_V1_SQL,
  SCHEMA_V2_SQL,
  SCHEMA_V3_SQL,
  SCHEMA_V4_SQL,
  SCHEMA_V5_SQL,
  SCHEMA_V6_SQL,
} from '../lib/bots/db-schema.js';
import { createBotsRuntime } from '../lib/bots/runtime.js';
import { buildBotToolDefinitions, evaluateBotToolGuard } from '../lib/bots/bot-tools-registry.js';
import {
  mapSealConstraintsToDevicePolicy,
  stripCloudControlEnv,
  verifyCloudDiffLocalAccess,
} from '../lib/bots/execution-carriers.js';
import { validateExecutionSpec } from '../lib/bots/execution-engine.js';
import { buildActiveWorkSection } from '../lib/bots/prompt-active-work.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function initGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe', windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'test@wisle.local'], { cwd: dir, stdio: 'pipe', windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'pipe', windowsHide: true });
  fs.writeFileSync(path.join(dir, 'index.js'), 'export const x = 1;\n', 'utf8');
  execFileSync('git', ['add', 'index.js'], { cwd: dir, stdio: 'pipe', windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe', windowsHide: true });
}

function ensureBotSession(rt, created) {
  const sid = created.sessionId || created.bot?.chatSessionId || `home-${created.bot.id}`;
  if (!rt.botsStore.getChat(sid)) {
    rt.botsStore.upsertChat({ sessionId: sid, botId: created.bot.id, kind: 'home', origin: 'home' });
  }
  return sid;
}

function makeSessionExec(sessionId, events = [], extra = {}) {
  return {
    agent: {
      id: sessionId,
      session: {
        id: sessionId,
        header: { agentPreset: 'dsh-bot' },
        snapshotEvents: () => events,
      },
    },
    ...extra,
  };
}

function makeOwnerDesktopEvents() {
  return [
    { seq: 1, type: 'turn/start' },
    { seq: 2, type: 'user/message', data: { source: { kind: 'user' } } },
  ];
}

function makeNonOwnerImEvents() {
  return [
    { seq: 1, type: 'turn/start' },
    {
      seq: 2,
      type: 'user/message',
      data: { source: { kind: 'dsh-im:inbound', rpcId: 'feishu-guest-group-deadbeef', speaker: { role: 'guest', chat: 'group' } } },
    },
  ];
}

function makeTaintedThenOwnerEvents() {
  return [
    { seq: 1, type: 'turn/start' },
    { seq: 2, type: 'user/message', data: { source: { kind: 'dsh-im:inbound', speaker: { role: 'guest', chat: 'private' } } } },
    { seq: 3, type: 'turn/end' },
    { seq: 4, type: 'turn/start' },
    { seq: 5, type: 'user/message', data: { source: { kind: 'user' } } },
  ];
}

test('1. SCHEMA_V7_SQL: idempotent v6 -> v7 upgrade preserves legacy rows and adds multi-machine, parking, and budget reservation schema', (t) => {
  assert.equal(BOTS_SCHEMA_VERSION, 7);
  const root = makeTempDir('whale-v7-mig-');
  t.after(() => cleanupTempDir(root));
  const dbPath = path.join(root, 'bots.db');

  // Seed a v6 database with existing bot_work & bot_executions rows
  const v6 = new DatabaseSync(dbPath);
  v6.exec(SCHEMA_V1_SQL);
  v6.exec('PRAGMA user_version = 1');
  v6.exec(SCHEMA_V2_SQL);
  v6.exec('PRAGMA user_version = 2');
  v6.exec(SCHEMA_V3_SQL);
  v6.exec('PRAGMA user_version = 3');
  v6.exec(SCHEMA_V4_SQL);
  v6.exec('PRAGMA user_version = 4');
  v6.exec(SCHEMA_V5_SQL);
  v6.exec('PRAGMA user_version = 5');
  v6.exec(SCHEMA_V6_SQL);
  v6.exec('PRAGMA user_version = 6');
  v6.prepare(`
    INSERT INTO bot_work (id, bot_id, source, external_id, generation, task_id, dispatch_id, host, asked_in_app, current, created_at)
    VALUES ('w-v6', 'b1', 'app', 's1', 1, 't1', 'd-v6', 'local', 0, 1, 1000)
  `).run();
  v6.prepare(`
    INSERT INTO bot_executions (
      execution_id, dispatch_id, bot_id, parent_session_id, attempt_epoch, state,
      spec_digest, spec_json, cwd, original_cwd, isolated_worktree, created_at, updated_at
    ) VALUES ('e-v6', 'd-v6', 'b1', 's1', 1, 'running', 'sha256:abc', '{}', '/repo', '/repo', 1, 1000, 1000)
  `).run();
  v6.close();

  // Upgrade v6 -> v7
  const h1 = openBotsDatabase(dbPath);
  try {
    assert.equal(h1.schemaVersion, 7);
    assert.equal(h1.db.prepare('PRAGMA user_version').get().user_version, 7);

    const workCols = h1.db.prepare('PRAGMA table_info(bot_work)').all().map((c) => c.name);
    for (const col of [
      'machine_kind', 'machine_id', 'machine_size', 'into_mode',
      'parked_reason', 'parked_checkpoint_json', 'parked_deadline', 'attempt_epoch', 'budget_reservation_id',
    ]) {
      assert.ok(workCols.includes(col), `bot_work missing column ${col}`);
    }

    const execCols = h1.db.prepare('PRAGMA table_info(bot_executions)').all().map((c) => c.name);
    for (const col of [
      'request_id', 'machine_kind', 'machine_id', 'machine_size', 'into_mode',
      'parked_reason', 'parked_checkpoint_json', 'parked_deadline', 'budget_reservation_id',
    ]) {
      assert.ok(execCols.includes(col), `bot_executions missing column ${col}`);
    }

    const indexes = h1.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name);
    assert.ok(indexes.includes('idx_bot_executions_bot_request_id'));
    assert.ok(indexes.includes('idx_bot_executions_parked'));

    const tables = h1.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
    assert.ok(tables.includes('bot_budget_reservations'));

    // Verify legacy row preservation and parked state CHECK constraint support
    const migratedExec = h1.db.prepare('SELECT * FROM bot_executions WHERE dispatch_id = ?').get('d-v6');
    assert.equal(migratedExec.machine_kind, 'local');
    assert.equal(migratedExec.into_mode, 'new-worktree');
    h1.db.prepare("UPDATE bot_executions SET state = 'parked', parked_reason = 'node_offline', parked_deadline = 9999 WHERE dispatch_id = 'd-v6'").run();
    assert.equal(h1.db.prepare("SELECT state FROM bot_executions WHERE dispatch_id = 'd-v6'").get().state, 'parked');
  } finally {
    h1.close();
  }

  // Reopen at v7 is strictly idempotent
  const h2 = openBotsDatabase(dbPath);
  try {
    assert.equal(h2.schemaVersion, 7);
    assert.equal(h2.db.prepare("SELECT state FROM bot_executions WHERE dispatch_id = 'd-v6'").get().state, 'parked');
  } finally {
    h2.close();
  }
});

test('2. bot_machine_list & bot_workspace_move: guard hard-rejects non-owner IM & tainted sessions, filters before counting, and leaks zero sensitive fields', async (t) => {
  const root = makeTempDir('whale-machines-');
  const dshHome = path.join(root, 'dsh');
  const bridgeCalls = [];
  const controlBridge = {
    async cloudMachines(payload) {
      bridgeCalls.push({ route: 'cloud-machines', payload });
      return {
        ok: true,
        rawItems: [{ secret: 'NEVER_RETURN_RAW' }],
        machines: [
          {
            machineRef: 'local:host',
            kind: 'local',
            online: true,
            label: 'My Workstation',
            capabilities: ['git', 'node'],
            spaceId: 'space-alpha',
            internalIp: '10.0.0.5',
            hostPath: 'C:\\Users\\secret\\repo',
            credentials: { token: 'tok-secret' },
            seal: { rules: ['deny'] },
          },
          {
            machineRef: 'cloud:sandbox-1',
            kind: 'cloud',
            online: true,
            label: 'Cloud Sandbox',
            capabilities: ['sandbox'],
            sizes: ['small', 'medium'],
            spaceId: 'space-alpha',
            privateIp: '172.16.0.9',
          },
          {
            machineRef: 'ssh:build-box',
            kind: 'ssh',
            online: false,
            label: 'Build Box',
            capabilities: ['linux'],
            spaceId: 'space-alpha',
            sshHost: '192.168.1.99',
            hostname: 'prod.internal.corp',
            username: 'root',
            absPath: '/srv/app',
          },
          // Unauthorized / other-space / revoked entries MUST be excluded BEFORE counting
          {
            machineRef: 'cloud:other-space',
            kind: 'cloud',
            online: true,
            label: 'Foreign Space',
            capabilities: ['sandbox'],
            spaceId: 'space-beta',
          },
          {
            machineRef: 'device:revoked-1',
            kind: 'paired-device',
            online: true,
            label: 'Revoked Laptop',
            capabilities: ['git'],
            spaceId: 'space-alpha',
            revoked: true,
          },
          {
            machineRef: 'device:unauth-1',
            kind: 'paired-device',
            online: true,
            label: 'Not Authorized',
            capabilities: ['git'],
            spaceId: 'space-alpha',
            authorized: false,
          },
        ],
      };
    },
    async cloudWorkspaceMove(payload) {
      bridgeCalls.push({ route: 'cloud-workspace-move', payload });
      return {
        ok: true,
        moveId: 'mv-100',
        status: 'committed',
        sourceMachineRef: payload.sourceMachineRef,
        targetMachineRef: payload.targetMachineRef,
        workspaceRef: payload.workspaceRef,
        authEpoch: payload.expectedAuthEpoch,
        generation: 2,
        internalStagingPath: '/var/tmp/secret-staging',
      };
    },
  };

  const rt = createBotsRuntime({
    dshHome,
    spaceId: 'space-alpha',
    controlBridge,
    allowLegacyMigration: false,
    enableSchedulers: false,
    enableFolderWatcher: false,
    autoRecovery: false,
    _skipImActionBinding: true,
    installAgentPermissionSync: false,
  });
  t.after(() => {
    rt.close();
    cleanupTempDir(root);
  });

  const created = await rt.botsService.createBot({ name: 'Navigator', skipKickoff: true });
  const sid = ensureBotSession(rt, created);
  const defs = buildBotToolDefinitions(() => rt, {
    controlBridge,
    confirmAction: async () => ({ ok: true }),
  });
  const byName = new Map(defs.map((d) => [d.name, d]));

  // Guard + execute hard-reject non-owner IM turn
  const nonOwnerExec = makeSessionExec(sid, makeNonOwnerImEvents(), { name: 'bot_machine_list', arguments: {} });
  const nonOwnerGuard = evaluateBotToolGuard(rt, nonOwnerExec);
  assert.equal(nonOwnerGuard?.info?.code, 'BOT_NON_OWNER_IM_BLOCKED');
  const nonOwnerToolRes = await byName.get('bot_machine_list').execute({}, nonOwnerExec);
  assert.equal(nonOwnerToolRes.ok, false);
  assert.match(nonOwnerToolRes.detail, /BOT_NON_OWNER_IM_BLOCKED/);

  // Guard + execute hard-reject irreversibly tainted session (even on subsequent owner turn)
  const taintedExecList = makeSessionExec(sid, makeTaintedThenOwnerEvents(), { name: 'bot_machine_list', arguments: {} });
  assert.equal(evaluateBotToolGuard(rt, taintedExecList)?.info?.code, 'BOT_SESSION_TAINTED_BLOCKED');
  const taintedListRes = await byName.get('bot_machine_list').execute({}, taintedExecList);
  assert.equal(taintedListRes.ok, false);
  assert.match(taintedListRes.detail, /BOT_SESSION_TAINTED_BLOCKED/);

  const taintedExecMove = makeSessionExec(sid, makeTaintedThenOwnerEvents(), { name: 'bot_workspace_move', arguments: {} });
  assert.equal(evaluateBotToolGuard(rt, taintedExecMove)?.info?.code, 'BOT_SESSION_TAINTED_BLOCKED');
  const nonOwnerExecMove = makeSessionExec(sid, makeNonOwnerImEvents(), { name: 'bot_workspace_move', arguments: {} });
  assert.equal(evaluateBotToolGuard(rt, nonOwnerExecMove)?.info?.code, 'BOT_NON_OWNER_IM_BLOCKED');
  assert.equal(bridgeCalls.length, 0, 'blocked turns must never hit control bridge');

  // Untainted owner desktop turn: spoofed args ignored, filtered BEFORE counting, strict public projection
  const ownerExec = makeSessionExec(sid, makeOwnerDesktopEvents());
  const listRes = await byName.get('bot_machine_list').execute(
    { botId: 'spoofed-bot', spaceId: 'space-beta', includeOffline: false },
    ownerExec,
  );
  assert.equal(listRes.ok, true);
  assert.equal(bridgeCalls[0].payload.caller.botId, created.bot.id);
  assert.equal(bridgeCalls[0].payload.caller.spaceId, 'space-alpha');

  const parsed = JSON.parse(listRes.detail);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.rawItems, undefined);
  // 3 authorized in space-alpha (local, cloud, ssh offline); 3 unauthorized/revoked/other-space excluded BEFORE count!
  assert.equal(parsed.totalAuthorized, 3);
  assert.equal(parsed.machines.length, 2, 'offline ssh omitted when includeOffline=false');

  const rawText = listRes.detail;
  for (const forbidden of ['rawItems', 'NEVER_RETURN_RAW', '10.0.0.5', '172.16.0.9', '192.168.1.99', 'prod.internal.corp', 'tok-secret', 'Users\\secret', '.seal', 'seal', 'root', 'Foreign Space', 'Revoked Laptop']) {
    assert.equal(rawText.includes(forbidden), false, `Must never leak sensitive field/value: ${forbidden}`);
  }
  const cloudEntry = parsed.machines.find((m) => m.kind === 'cloud');
  assert.deepEqual(Object.keys(cloudEntry).sort(), ['capabilities', 'kind', 'label', 'machineRef', 'online', 'sizes']);
  assert.deepEqual(cloudEntry.sizes, ['small', 'medium']);
  const localEntry = parsed.machines.find((m) => m.kind === 'local');
  assert.deepEqual(Object.keys(localEntry).sort(), ['capabilities', 'kind', 'label', 'machineRef', 'online']);

  // bot_workspace_move rejects non-integer / string expectedAuthEpoch (P0-2) and forwards valid integer epoch
  const badEpochStr = await byName.get('bot_workspace_move').execute({
    requestId: 'req-move-bad-1',
    sourceMachineRef: 'local:host',
    targetMachineRef: 'cloud:sandbox-1',
    workspaceRef: 'ws-main',
    expectedAuthEpoch: '42',
  }, ownerExec);
  assert.equal(badEpochStr.ok, false);
  assert.match(badEpochStr.detail, /invalid_expectedAuthEpoch/);

  const badEpochNeg = await byName.get('bot_workspace_move').execute({
    requestId: 'req-move-bad-2',
    sourceMachineRef: 'local:host',
    targetMachineRef: 'cloud:sandbox-1',
    workspaceRef: 'ws-main',
    expectedAuthEpoch: -1,
  }, ownerExec);
  assert.equal(badEpochNeg.ok, false);
  assert.match(badEpochNeg.detail, /invalid_expectedAuthEpoch/);

  const moveRes = await byName.get('bot_workspace_move').execute({
    requestId: 'req-move-1',
    sourceMachineRef: 'local:host',
    targetMachineRef: 'cloud:sandbox-1',
    workspaceRef: 'ws-main',
    expectedAuthEpoch: 42,
    expectedSourceGeneration: 1,
  }, ownerExec);
  assert.equal(moveRes.ok, true);
  const moveCall = bridgeCalls.find((c) => c.route === 'cloud-workspace-move');
  assert.equal(moveCall.payload.requestId, 'req-move-1');
  assert.equal(moveCall.payload.expectedAuthEpoch, 42);
  const moveOut = JSON.parse(moveRes.detail);
  assert.equal(moveOut.moveId, 'mv-100');
  assert.equal(moveOut.internalStagingPath, undefined);

  // P0-5: fail-closed when item has spaceId while caller has NO spaceId, AND preserve host totalAuthorized when includeOffline=false and all items are authorized
  const noSpaceBridge = {
    async cloudMachines() {
      return {
        ok: true,
        totalAuthorized: 3,
        machines: [
          { machineRef: 'cloud:scoped-1', kind: 'cloud', online: true, label: 'Scoped', capabilities: [], spaceId: 'space-secret' },
          { machineRef: 'local:host', kind: 'local', online: true, label: 'Local', capabilities: [] },
        ],
      };
    },
  };
  const prevSpace = rt.spaceId;
  rt.spaceId = null;
  try {
    const noSpaceDefs = buildBotToolDefinitions(() => rt, { controlBridge: noSpaceBridge });
    const noSpaceList = await noSpaceDefs.find((d) => d.name === 'bot_machine_list').execute({ includeOffline: false }, ownerExec);
    assert.equal(noSpaceList.ok, true);
    const noSpaceParsed = JSON.parse(noSpaceList.detail);
    assert.equal(noSpaceParsed.machines.length, 1, 'machine with spaceId must fail-closed when caller lacks spaceId');
    assert.equal(noSpaceParsed.machines[0].machineRef, 'local:host');
    assert.equal(noSpaceParsed.totalAuthorized, 1, 'host totalAuthorized ignored when unauthorized items were stripped');
  } finally {
    rt.spaceId = prevSpace;
  }

  const preFilteredBridge = {
    async cloudMachines() {
      return {
        ok: true,
        totalAuthorized: 5,
        machines: [
          { machineRef: 'local:host', kind: 'local', online: true, label: 'Local', capabilities: [], spaceId: 'space-alpha' },
          { machineRef: 'cloud:sb-1', kind: 'cloud', online: true, label: 'Cloud', capabilities: [], spaceId: 'space-alpha' },
        ],
      };
    },
  };
  const preFilteredDefs = buildBotToolDefinitions(() => rt, { controlBridge: preFilteredBridge });
  const preFilteredRes = await preFilteredDefs.find((d) => d.name === 'bot_machine_list').execute({ includeOffline: false }, ownerExec);
  assert.equal(JSON.parse(preFilteredRes.detail).totalAuthorized, 5, 'host totalAuthorized preserved when includeOffline=false and 0 items stripped');
});

test('3. bot_work_start: 4-carrier validation, (requestId, specDigest) idempotency/conflict, paired-device argv[]/policy, and cloud diff local authorizeWorkspaceAccess', async (t) => {
  const root = makeTempDir('whale-4carriers-');
  const dshHome = path.join(root, 'dsh');
  const repoDir = path.join(root, 'repo');
  initGitRepo(repoDir);

  // Hard rule 1: machine !== 'cloud' with machineSize -> reject
  assert.throws(
    () => validateExecutionSpec({
      botId: 'b1', parentSessionId: 's1', cwd: repoDir, prompt: 'fix',
      machine: 'local', machineSize: 'large',
    }),
    (err) => err?.code === 'invalid_machine_size',
  );
  assert.throws(
    () => validateExecutionSpec({
      botId: 'b1', parentSessionId: 's1', cwd: repoDir, prompt: 'fix',
      machine: 'ssh:box-1', machineSize: 'small',
    }),
    (err) => err?.code === 'invalid_machine_size',
  );

  // Hard rule 2: into === 'same-folder' rejected for cloud, multiRepo, or explicit baseRef
  assert.throws(
    () => validateExecutionSpec({
      botId: 'b1', parentSessionId: 's1', cwd: repoDir, prompt: 'fix',
      machine: 'cloud', into: 'same-folder',
    }),
    (err) => err?.code === 'same_folder_not_allowed',
  );
  assert.throws(
    () => validateExecutionSpec({
      botId: 'b1', parentSessionId: 's1', cwd: repoDir, prompt: 'fix',
      machine: 'local', into: 'same-folder', multiRepo: true,
    }),
    (err) => err?.code === 'same_folder_not_allowed',
  );
  assert.throws(
    () => validateExecutionSpec({
      botId: 'b1', parentSessionId: 's1', cwd: repoDir, prompt: 'fix',
      machine: 'local', into: 'same-folder', baseRef: 'origin/main',
    }),
    (err) => err?.code === 'same_folder_not_allowed',
  );

  // Paired-device structured argv[] rejects shell executable & shell chaining
  assert.throws(
    () => validateExecutionSpec({
      botId: 'b1', parentSessionId: 's1', cwd: repoDir, prompt: 'fix',
      machine: 'paired-device:mac-1', verifyArgv: ['bash', '-c', 'npm test && whoami'],
    }),
    (err) => err?.code === 'unsafe_verify_command',
  );
  assert.throws(
    () => mapSealConstraintsToDevicePolicy({ commandPrefixes: ['sh -c'] }),
    (err) => err?.code === 'invalid_device_policy',
  );

  // Control bridge token stripping for worker child env (case-insensitive + dsh_capt_/dsh_plug_ prefix values)
  const scrubbed = stripCloudControlEnv({
    PATH: '/usr/bin',
    DSH_CAPTAIN_CLOUD_CONTROL_TOKEN: 'secret-bridge-token',
    dsh_captain_extra: 'win-lower',
    Dsh_Desktop_Install_Token: 'secret-install-token',
    CUSTOM_LEAKED_CAPTAIN: 'dsh_capt_abc123',
    CUSTOM_LEAKED_PLUGIN: 'dsh_plug_xyz789',
  });
  assert.equal(scrubbed.DSH_CAPTAIN_CLOUD_CONTROL_TOKEN, undefined);
  assert.equal(scrubbed.dsh_captain_extra, undefined);
  assert.equal(scrubbed.Dsh_Desktop_Install_Token, undefined);
  assert.equal(scrubbed.CUSTOM_LEAKED_CAPTAIN, undefined);
  assert.equal(scrubbed.CUSTOM_LEAKED_PLUGIN, undefined);
  assert.equal(scrubbed.PATH, '/usr/bin');

  // Direct local authorizeWorkspaceAccess re-verification on cloud diffs
  assert.equal(verifyCloudDiffLocalAccess({ localWorkspaceRoot: repoDir, diffPaths: ['src/app.js'] }).ok, true);
  assert.equal(verifyCloudDiffLocalAccess({ localWorkspaceRoot: repoDir, diffPaths: ['../escape.txt'] }).ok, false);
  assert.equal(verifyCloudDiffLocalAccess({ localWorkspaceRoot: repoDir, diffPaths: ['.git/config'] }).ok, false);
  assert.equal(verifyCloudDiffLocalAccess({ localWorkspaceRoot: repoDir, diffPaths: ['.seal'] }).ok, false);
  assert.equal(verifyCloudDiffLocalAccess({ localWorkspaceRoot: repoDir, diffPaths: ['CON'] }).ok, false);
  assert.equal(verifyCloudDiffLocalAccess({ localWorkspaceRoot: repoDir, diffPaths: ['evil.txt:ads'] }).ok, false);
  assert.equal(verifyCloudDiffLocalAccess({ localWorkspaceRoot: repoDir, diffPaths: ['bot.json'], checkManagedBotHome: true }).ok, false);
  assert.equal(verifyCloudDiffLocalAccess({ localWorkspaceRoot: repoDir, diffPaths: ['.whale/bot-tools.json'], checkManagedBotHome: true }).ok, false);

  // End-to-end execution across paired-device, ssh, cloud (blocked malicious diff + clean diff), and (botId, requestId) idempotency/conflict
  const rpcLog = [];
  let cloudDiffToReturn = ['src/clean.js'];
  const controlBridge = {
    async cloudDeviceRpc(payload) {
      rpcLog.push(payload);
      if (payload.method === 'worker.run' || payload.method === 'ssh.worker.run') {
        return { ok: true, reply: 'remote ok', workspaceRef: payload.params.workspaceRef, cwd: payload.params.cwd };
      }
      if (payload.method === 'worker.verify' || payload.method === 'ssh.worker.verify') {
        return { ok: true, exitCode: 0, tail: 'all checks green' };
      }
      return { ok: false, error: 'unexpected_method' };
    },
    async cloudSpaceSession(payload) {
      if (payload.action === 'start') return { ok: true, reply: 'cloud done' };
      if (payload.action === 'fetch-diff') return { ok: true, diffPaths: cloudDiffToReturn };
      return { ok: true };
    },
    async cloudBilling() {
      return { ok: true };
    },
  };

  const rt = createBotsRuntime({
    dshHome,
    controlBridge,
    allowLegacyMigration: false,
    enableSchedulers: false,
    enableFolderWatcher: false,
    autoRecovery: false,
    _skipImActionBinding: true,
    installAgentPermissionSync: false,
  });
  t.after(() => {
    rt.close();
    cleanupTempDir(root);
  });

  const created = await rt.botsService.createBot({ name: 'Dispatcher', skipKickoff: true });
  const botId = created.bot.id;
  const sid = ensureBotSession(rt, created);

  // Paired-device: policy mapped to pathPrefixes/commandPrefixes + verify runs on SAME node & SAME workspaceRef with structured argv[]
  const pairedRes = await rt.executionEngine.submitExecution({
    requestId: 'req-paired-1',
    botId,
    parentSessionId: sid,
    machine: 'paired-device:dev-mac',
    workspaceRef: 'ws-dev-1',
    cwd: '/remote/ws-dev-1',
    prompt: 'implement feature',
    verifyArgv: ['node', '--version'],
    sealPolicy: { allowedPaths: ['src/', 'tests/'], allowedCommands: ['node', 'npm test'] },
    awaitCompletion: true,
  });
  assert.equal(pairedRes.ok, true);
  assert.equal(pairedRes.passed, true);
  assert.equal(pairedRes.machineKind, 'paired-device');
  assert.equal(rpcLog.length, 2);
  assert.equal(rpcLog[0].machineRef, 'paired-device:dev-mac');
  assert.equal(rpcLog[1].machineRef, 'paired-device:dev-mac');
  assert.equal(rpcLog[1].params.workspaceRef, 'ws-dev-1');
  assert.deepEqual(rpcLog[1].params.argv, ['node', '--version']);
  assert.deepEqual(rpcLog[0].pathPrefixes, ['src/', 'tests/']);
  assert.deepEqual(rpcLog[0].commandPrefixes, ['node', 'npm test']);

  // Idempotent replay with same (botId, requestId) and identical spec returns original dispatchId without re-running RPC
  const replayRes = await rt.executionEngine.submitExecution({
    requestId: 'req-paired-1',
    botId,
    parentSessionId: sid,
    machine: 'paired-device:dev-mac',
    workspaceRef: 'ws-dev-1',
    cwd: '/remote/ws-dev-1',
    prompt: 'implement feature',
    verifyArgv: ['node', '--version'],
    sealPolicy: { allowedPaths: ['src/', 'tests/'], allowedCommands: ['node', 'npm test'] },
    awaitCompletion: true,
  });
  assert.equal(replayRes.idempotent, true);
  assert.equal(replayRes.dispatchId, pairedRes.dispatchId);
  assert.equal(rpcLog.length, 2, 'idempotent replay must not re-dispatch RPC');

  // Same requestId with different prompt -> request_id_conflict
  await assert.rejects(
    () => rt.executionEngine.submitExecution({
      requestId: 'req-paired-1',
      botId,
      parentSessionId: sid,
      machine: 'paired-device:dev-mac',
      workspaceRef: 'ws-dev-1',
      cwd: '/remote/ws-dev-1',
      prompt: 'DIFFERENT PROMPT',
      awaitCompletion: true,
    }),
    (err) => err?.code === 'request_id_conflict',
  );

  // SSH carrier succeeds through unified state machine and omits empty pathPrefixes/commandPrefixes (P0-1)
  const sshRes = await rt.executionEngine.submitExecution({
    requestId: 'req-ssh-1',
    botId,
    parentSessionId: sid,
    machine: 'ssh:gpu-node',
    workspaceRef: '/srv/project',
    prompt: 'run benchmark',
    verifyArgv: ['node', '--version'],
    awaitCompletion: true,
  });
  assert.equal(sshRes.ok, true);
  assert.equal(sshRes.passed, true);
  assert.equal(sshRes.machineKind, 'ssh');
  const sshRunCall = rpcLog.find((c) => c.method === 'ssh.worker.run');
  assert.equal('pathPrefixes' in sshRunCall, false, 'empty pathPrefixes must be omitted rather than []');
  assert.equal('commandPrefixes' in sshRunCall, false, 'empty commandPrefixes must be omitted rather than []');

  // P0-5: bot_work_start ignores spoofed model args (spaceId, sealPolicy, pathPrefixes, commandPrefixes) and enforces host-trusted context
  const cloudSpaceCalls = [];
  const spoofBridge = {
    async cloudSpaceSession(payload) {
      cloudSpaceCalls.push(payload);
      if (payload.action === 'start') return { ok: true, reply: 'ok' };
      return { ok: true, diffPaths: ['src/safe.js'] };
    },
    async cloudDeviceRpc(payload) {
      rpcLog.push(payload);
      return { ok: true, reply: 'ok' };
    },
    async cloudBilling() { return { ok: true }; },
  };
  rt.spaceId = 'space-trusted';
  const workDefs = buildBotToolDefinitions(() => rt, {
    controlBridge: spoofBridge,
    confirmAction: async () => ({ ok: true }),
    pathPrefixes: ['trusted-dir/'],
    commandPrefixes: ['node'],
  });
  const workStartTool = workDefs.find((d) => d.name === 'bot_work_start');
  const spoofCloudRes = await workStartTool.execute({
    requestId: 'req-spoof-cloud',
    machine: 'cloud',
    cwd: repoDir,
    prompt: 'cloud work',
    spaceId: 'space-evil-spoof',
    awaitCompletion: true,
  }, makeSessionExec(sid, makeOwnerDesktopEvents()));
  assert.equal(spoofCloudRes.ok, true);
  assert.equal(cloudSpaceCalls[0].spaceId, 'space-trusted', 'bot_work_start must ignore model-supplied args.spaceId');

  const spoofDevRes = await workStartTool.execute({
    requestId: 'req-spoof-dev',
    machine: 'paired-device:mac-9',
    workspaceRef: 'ws-9',
    prompt: 'dev work',
    pathPrefixes: ['/'],
    commandPrefixes: ['rm'],
    sealPolicy: { allowedPaths: ['/'] },
    awaitCompletion: true,
  }, makeSessionExec(sid, makeOwnerDesktopEvents()));
  assert.equal(spoofDevRes.ok, true);
  const spoofDevCall = rpcLog.find((c) => c.machineRef === 'paired-device:mac-9');
  assert.deepEqual(spoofDevCall.pathPrefixes, ['trusted-dir/']);
  assert.deepEqual(spoofDevCall.commandPrefixes, ['node']);

  // Cloud carrier with malicious diff path escapes -> local authorizeWorkspaceAccess REJECTS before settlement!
  cloudDiffToReturn = ['src/ok.js', '../../outside-secret.txt'];
  const badCloudRes = await rt.executionEngine.submitExecution({
    requestId: 'req-cloud-bad',
    botId,
    parentSessionId: sid,
    machine: 'cloud',
    machineSize: 'medium',
    cwd: repoDir,
    prompt: 'edit cloud repo',
    awaitCompletion: true,
  });
  assert.equal(badCloudRes.passed, false);
  assert.equal(badCloudRes.state, 'failed');
  assert.equal(badCloudRes.code, 'cloud_diff_access_denied');
});

test('4. Offline Turn Parking: atomic park persistence, 6-state prompt projection, revoked/expired refusal, and CAS resume epoch increment', async (t) => {
  const root = makeTempDir('whale-parking-');
  const dshHome = path.join(root, 'dsh');
  const controlBridge = {
    async cloudDeviceRpc() {
      return {
        ok: false,
        offline: true,
        code: 'device_offline',
        checkpoint: { step: 3, cursor: 'abc' },
      };
    },
  };
  const rt = createBotsRuntime({
    dshHome,
    controlBridge,
    allowLegacyMigration: false,
    enableSchedulers: false,
    enableFolderWatcher: false,
    autoRecovery: false,
    _skipImActionBinding: true,
    installAgentPermissionSync: false,
  });
  t.after(() => {
    rt.close();
    cleanupTempDir(root);
  });

  const created = await rt.botsService.createBot({ name: 'Parker', skipKickoff: true });
  const bot = created.bot;
  const sid = ensureBotSession(rt, created);
  rt.budgetService.setBudget(bot.id, { dailyLimitUsd: 10 });

  // Submit remote execution that hits offline node -> enters parked state atomically
  const parkedSubmit = await rt.executionEngine.submitExecution({
    requestId: 'req-park-1',
    botId: bot.id,
    parentSessionId: sid,
    machine: 'paired-device:laptop-1',
    workspaceRef: 'ws-laptop',
    prompt: 'build release',
    estimatedUsd: 2.5,
    parkDeadlineMs: 60_000,
    awaitCompletion: true,
  });
  assert.equal(parkedSubmit.parked, true);
  assert.equal(parkedSubmit.state, 'parked');

  const stored = rt.workStore.getExecutionByDispatch(parkedSubmit.dispatchId);
  assert.equal(stored.state, 'parked');
  assert.equal(stored.attemptEpoch, 1);
  assert.deepEqual(stored.parkedCheckpoint, { step: 3, cursor: 'abc' });
  assert.equal(rt.budgetService.getInFlightReservedUsd(bot.id), 2.5);

  // Prompt Active Work renders [parked] in 6-state snapshot without duplicating as running
  const activeWork = buildActiveWorkSection(bot, { itemsStore: rt.itemsStore, workStore: rt.workStore });
  assert.match(activeWork.text, /\[parked\]/u);
  assert.ok(!activeWork.text.includes('(running)'), 'parked execution must not also render as running');

  // Precondition 1: revoked/tombstoned device refuses resume
  const revokedRes = await rt.executionEngine.resumeParkedExecution({
    dispatchId: parkedSubmit.dispatchId,
    expectedAttemptEpoch: 1,
    checkDeviceStatus: () => ({ revoked: true }),
  });
  assert.equal(revokedRes.ok, false);
  assert.equal(revokedRes.code, 'device_revoked');
  assert.equal(rt.workStore.getExecutionByDispatch(parkedSubmit.dispatchId).attemptEpoch, 1);

  // Precondition 2: invalid authorization / Space refuses resume
  const authFail = await rt.executionEngine.resumeParkedExecution({
    dispatchId: parkedSubmit.dispatchId,
    expectedAttemptEpoch: 1,
    checkDeviceStatus: () => ({ ok: true }),
    checkAuthorization: () => ({ ok: false, reason: 'space_mismatch' }),
  });
  assert.equal(authFail.ok, false);
  assert.equal(authFail.code, 'authorization_invalid');

  // Precondition 3: stale attemptEpoch refuses resume
  const staleEpoch = await rt.executionEngine.resumeParkedExecution({
    dispatchId: parkedSubmit.dispatchId,
    expectedAttemptEpoch: 99,
    checkDeviceStatus: () => ({ ok: true }),
    checkAuthorization: () => ({ ok: true }),
  });
  assert.equal(staleEpoch.ok, false);
  assert.equal(staleEpoch.code, 'attempt_epoch_mismatch');

  // Valid reconnect passes all 5 checks and CAS-increments attemptEpoch (1 -> 2)
  let resumedCheckpoint = null;
  const resumed = await rt.executionEngine.resumeParkedExecution({
    dispatchId: parkedSubmit.dispatchId,
    expectedAttemptEpoch: 1,
    checkDeviceStatus: () => ({ ok: true }),
    checkAuthorization: () => ({ ok: true }),
    onResume: (_exec, meta) => { resumedCheckpoint = meta.checkpoint; },
  });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.attemptEpoch, 2);
  assert.deepEqual(resumedCheckpoint, { step: 3, cursor: 'abc' });
  assert.equal(rt.workStore.getExecutionByDispatch(parkedSubmit.dispatchId).state, 'running');

  // Park again at epoch 2, advance clock past deadline -> auto-settles failed('park_deadline_exceeded') & releases budget + quota; old lease never resurrects!
  const reParked = rt.executionEngine.parkExecution({
    dispatchId: parkedSubmit.dispatchId,
    attemptEpoch: 2,
    parkedReason: 'second_disconnect',
    checkpoint: { step: 4 },
    deadline: 5_000,
    now: 4_000,
  });
  assert.equal(reParked.parked, true);

  const expiredRes = await rt.executionEngine.resumeParkedExecution({
    dispatchId: parkedSubmit.dispatchId,
    expectedAttemptEpoch: 2,
    now: 6_000,
    checkDeviceStatus: () => ({ ok: true }),
    checkAuthorization: () => ({ ok: true }),
  });
  assert.equal(expiredRes.ok, false);
  assert.equal(expiredRes.expired, true);
  assert.equal(expiredRes.code, 'park_deadline_exceeded');
  assert.equal(expiredRes.budgetReleased, true);
  assert.equal(rt.workStore.getExecutionByDispatch(parkedSubmit.dispatchId).state, 'failed');
  assert.equal(rt.workStore.getExecutionByDispatch(parkedSubmit.dispatchId).error, 'park_deadline_exceeded');
  assert.equal(rt.budgetService.getInFlightReservedUsd(bot.id), 0);

  // Attempting to resurrect the old lease after expiration fails closed
  const zombieRes = await rt.executionEngine.resumeParkedExecution({
    dispatchId: parkedSubmit.dispatchId,
    expectedAttemptEpoch: 2,
    now: 6_500,
  });
  assert.equal(zombieRes.ok, false);
  assert.equal(zombieRes.code, 'not_parked');
});

test('5. Dual-gate in-flight budget reservation: blocks concurrent daily/monthly overspend, settles idempotently by usageEventId, and rolls back on launch failure', async (t) => {
  const root = makeTempDir('whale-budget-gate-');
  const dshHome = path.join(root, 'dsh');
  const billingCalls = [];
  let failCloudReserve = false;

  const controlBridge = {
    async cloudBilling(payload) {
      billingCalls.push(payload);
      if (payload.action === 'reserve' && failCloudReserve) {
        return { ok: false, code: 'remote_quota_exhausted', error: 'Remote billing cap reached' };
      }
      return { ok: true };
    },
    async cloudDeviceRpc() {
      return { ok: true, reply: 'done', usage: { actualUsd: 0.4, usageEventId: 'ue-remote-1' } };
    },
  };

  const rt = createBotsRuntime({
    dshHome,
    controlBridge,
    allowLegacyMigration: false,
    enableSchedulers: false,
    enableFolderWatcher: false,
    autoRecovery: false,
    _skipImActionBinding: true,
    installAgentPermissionSync: false,
  });
  t.after(() => {
    rt.close();
    cleanupTempDir(root);
  });

  const created = await rt.botsService.createBot({ name: 'Accountant', skipKickoff: true });
  const botId = created.bot.id;
  const sid = ensureBotSession(rt, created);
  rt.budgetService.setBudget(botId, { dailyLimitUsd: 1.0, monthlyLimitUsd: 2.0 });

  // Reserve $0.60 idempotently for d-1
  const r1 = rt.budgetService.reserveDispatchBudget({ botId, dispatchId: 'd-1', estimatedUsd: 0.6 });
  assert.equal(r1.ok, true);
  assert.equal(r1.idempotent, false);
  const r1Dup = rt.budgetService.reserveDispatchBudget({ botId, dispatchId: 'd-1', estimatedUsd: 0.6 });
  assert.equal(r1Dup.ok, true);
  assert.equal(r1Dup.idempotent, true);
  assert.equal(rt.budgetService.getInFlightReservedUsd(botId), 0.6);

  // Concurrent d-2 requesting $0.50 -> 0.60 + 0.50 = 1.10 > dailyLimit 1.00 -> HARD REJECT!
  const r2Denied = rt.budgetService.reserveDispatchBudget({ botId, dispatchId: 'd-2', estimatedUsd: 0.5 });
  assert.equal(r2Denied.ok, false);
  assert.equal(r2Denied.code, 'budget_exceeded');
  assert.equal(r2Denied.gate, 'daily');
  assert.equal(rt.budgetService.getInFlightReservedUsd(botId), 0.6);

  // Settle d-1 with actual $0.35 & unique usageEventId (idempotent on duplicate settle)
  const s1 = rt.budgetService.settleDispatchBudget({ dispatchId: 'd-1', usageEventId: 'evt-d1', actualUsd: 0.35 });
  assert.equal(s1.ok, true);
  assert.equal(s1.reservation.status, 'settled');
  assert.equal(rt.budgetService.getInFlightReservedUsd(botId), 0);
  const s1Dup = rt.budgetService.settleDispatchBudget({ dispatchId: 'd-1', usageEventId: 'evt-d1', actualUsd: 0.35 });
  assert.equal(s1Dup.ok, true);
  assert.equal(s1Dup.idempotent, true);

  // Monthly gate enforcement: raise daily limit to 10, spend 1.50 earlier in month -> 1.85 spent + 0.30 requested > monthly 2.00
  rt.budgetService.setBudget(botId, { dailyLimitUsd: 10.0, monthlyLimitUsd: 2.0 });
  rt.budgetService.recordUsage({ botId, costUsd: 1.5, usageEventId: 'evt-prev-month-day' });
  const monthlyDenied = rt.budgetService.reserveDispatchBudget({ botId, dispatchId: 'd-month-over', estimatedUsd: 0.3 });
  assert.equal(monthlyDenied.ok, false);
  assert.equal(monthlyDenied.code, 'budget_exceeded');
  assert.equal(monthlyDenied.gate, 'monthly');

  // Raise limits and verify failed remote cloud billing rolls back local reservation atomically (0 leak!)
  rt.budgetService.setBudget(botId, { dailyLimitUsd: 10.0, monthlyLimitUsd: 20.0 });
  const repoDir = path.join(root, 'repo');
  initGitRepo(repoDir);
  failCloudReserve = true;
  await assert.rejects(
    () => rt.executionEngine.submitExecution({
      requestId: 'req-cloud-bill-fail',
      botId,
      parentSessionId: sid,
      machine: 'cloud',
      cwd: repoDir,
      prompt: 'will fail billing',
      estimatedUsd: 3.0,
      awaitCompletion: true,
    }),
    (err) => err?.code === 'remote_quota_exhausted',
  );
  assert.equal(rt.budgetService.getInFlightReservedUsd(botId), 0, 'failed cloud billing reserve must release local reservation');

  // Release on explicit cancel leaves 0 in-flight reservation
  const rCancel = rt.budgetService.reserveDispatchBudget({ botId, dispatchId: 'd-cancel', estimatedUsd: 1.2 });
  assert.equal(rCancel.ok, true);
  assert.equal(rt.budgetService.getInFlightReservedUsd(botId), 1.2);
  const rel = rt.budgetService.releaseDispatchBudget('d-cancel');
  assert.equal(rel.ok, true);
  assert.equal(rel.released, true);
  assert.equal(rt.budgetService.getInFlightReservedUsd(botId), 0);
});
