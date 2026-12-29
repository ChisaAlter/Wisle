import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  MANAGED_BOT_HOME_FILES,
  MANAGED_BOT_HOME_PREFIXES,
  isManagedBotHomeRelPath,
  listManagedBotHomePaths,
} from '../lib/bots/bot-managed-files.js';
import {
  evaluateBotToolGuard,
  grantOfficeExportDir,
  openBotAuthorizedPathHandle,
  resolveAuthenticatedBotPrincipal,
  validateNonGitWritableDir,
} from '../lib/bots/bot-tools-guard.js';
import {
  HANDLE_BOUND_FS_TOOL_NAMES,
  createHandleBoundBotFsTools,
} from '../lib/bots/bot-tools-fs.js';
import {
  ALLOWED_GH_SUBCOMMANDS,
  ALLOWED_GIT_SUBCOMMANDS,
  buildReadonlyGhArgv,
  buildReadonlyGitArgv,
  createReadonlyScmTools,
} from '../lib/bots/bot-tools-readonly-scm.js';
import {
  BOT_PRESET_ID,
  BOT_WORKER_PRESET_ID,
  WHALE_PRESET_ID,
  botPresetDefinition,
  botWorkerPresetDefinition,
} from '../lib/preset.js';

const require = createRequire(import.meta.url);
const modelToolEffects = require('../../../src/shared/model-tool-effects.js');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeBotEnv(t, { writableDirs = [], permissionMode = 'workspace-write', livePresetMap = null } = {}) {
  const container = makeTempDir(t, 'dsh-bot-fence-');
  const dshHome = path.join(container, 'dsh-home');
  const botHome = path.join(dshHome, 'data', 'bots', 'captain');
  const v1WhaleHome = path.join(dshHome, 'data', 'whale');
  fs.mkdirSync(path.join(botHome, '.whale'), { recursive: true });
  fs.mkdirSync(path.join(botHome, 'memory', 'journal'), { recursive: true });
  fs.mkdirSync(path.join(botHome, 'decisions'), { recursive: true });
  fs.mkdirSync(path.join(botHome, 'skills', 'alpha'), { recursive: true });
  fs.mkdirSync(v1WhaleHome, { recursive: true });

  fs.writeFileSync(path.join(botHome, 'bot.json'), '{"id":"bot-1","name":"Captain"}\n', 'utf8');
  fs.writeFileSync(path.join(botHome, 'AGENTS.md'), '# Captain\n', 'utf8');
  fs.writeFileSync(path.join(botHome, 'CLAUDE.md'), '@AGENTS.md\n', 'utf8');
  fs.writeFileSync(path.join(botHome, '.whale', 'bot-tools.json'), '{"servers":[]}\n', 'utf8');
  fs.writeFileSync(path.join(botHome, '.whale', 'memory-migration.json'), '{"phase":"done"}\n', 'utf8');
  fs.writeFileSync(path.join(botHome, 'memory', 'journal', '2026-12.md'), '- done\n', 'utf8');
  fs.writeFileSync(path.join(botHome, 'decisions', 'item-1.tsv'), 'ts\tactor\n', 'utf8');
  fs.writeFileSync(path.join(botHome, 'NOTES.md'), '# Notes\n', 'utf8');
  fs.writeFileSync(path.join(botHome, 'SOUL.md'), '# Soul\n\n## Never\n- Never lie\n', 'utf8');
  fs.writeFileSync(path.join(v1WhaleHome, 'MEMORY.md'), '# v1 whale memory\n', 'utf8');

  const bot = {
    id: 'bot-1',
    name: 'Captain',
    folder: 'captain',
    chatSessionId: 'sess-home-1',
    permissionMode,
    writableDirs,
  };
  const chats = new Map([
    ['sess-home-1', { sessionId: 'sess-home-1', botId: 'bot-1', kind: 'home', origin: 'home' }],
    ['sess-worker-1', { sessionId: 'sess-worker-1', botId: 'bot-1', kind: 'worker', origin: 'work' }],
  ]);

  const ctx = livePresetMap
    ? {
        get(key) {
          if (key === 'agentPresets') {
            return {
              composedPreset: () => null,
              presetForSession: (session) => livePresetMap.get(session?.id) ?? null,
            };
          }
          return undefined;
        },
      }
    : null;

  const runtime = {
    dshHome,
    ctx,
    botsStore: {
      getBot: (id) => (id === bot.id ? bot : null),
      listBots: () => [bot],
      getChat: (sid) => chats.get(sid) ?? null,
      getBotByChatSessionId: (sid) => (sid === bot.chatSessionId ? bot : null),
    },
    workStore: {
      getCrewAdoption: () => null,
      getWorkByDispatch: () => null,
    },
  };

  const makeExec = (sid, name, args = {}, preset = BOT_PRESET_ID) => ({
    name,
    arguments: args,
    agent: {
      id: sid,
      session: {
        id: sid,
        header: { agentPreset: preset, cwd: botHome },
      },
    },
  });

  return { container, dshHome, botHome, v1WhaleHome, bot, runtime, makeExec };
}

test('bot-managed-files declares single managed table with case-insensitive + trailing dot/space matching', () => {
  assert.ok(MANAGED_BOT_HOME_FILES.includes('bot.json'));
  assert.ok(MANAGED_BOT_HOME_FILES.includes('AGENTS.md'));
  assert.ok(MANAGED_BOT_HOME_FILES.includes('CLAUDE.md'));
  assert.ok(MANAGED_BOT_HOME_FILES.includes('.whale/bot-tools.json'));
  assert.ok(MANAGED_BOT_HOME_FILES.includes('.whale/memory-migration.json'));
  assert.ok(MANAGED_BOT_HOME_PREFIXES.includes('.whale'));
  assert.ok(MANAGED_BOT_HOME_PREFIXES.includes('memory/journal'));
  assert.ok(MANAGED_BOT_HOME_PREFIXES.includes('decisions'));
  assert.ok(listManagedBotHomePaths().length >= MANAGED_BOT_HOME_FILES.length + MANAGED_BOT_HOME_PREFIXES.length);

  for (const managed of [
    'bot.json', 'BOT.JSON', 'bot.json.', 'bot.json   ', 'bot.json:$DATA',
    'AGENTS.md', 'agents.md.', 'CLAUDE.md ',
    '.whale/bot-tools.json', '.WHALE./bot-tools.json.', '.whale/memory-migration.json',
    '.whale/future-host-file.json', 'memory/journal/2026-12.md', 'MEMORY\\JOURNAL \\2026-12.md.',
    'decisions/item-1.tsv', '.claude/skills/foo/SKILL.md',
  ]) {
    assert.equal(isManagedBotHomeRelPath(managed), true, `expected managed: ${managed}`);
  }

  for (const writable of ['NOTES.md', 'SOUL.md', 'CREW.md', 'plan.md', 'skills/my-skill/SKILL.md', 'reports/q1.md']) {
    assert.equal(isManagedBotHomeRelPath(writable), false, `expected writable: ${writable}`);
  }
});

test('v2 dsh-bot identity strictly requires host-authenticated preset + v2 bot + isWorker=false (never guesses from !isWorker)', (t) => {
  const liveMap = new Map([
    ['sess-home-1', BOT_PRESET_ID],
    ['sess-spoofed', WHALE_PRESET_ID],
    ['sess-unauth', null],
    ['sess-worker-1', BOT_WORKER_PRESET_ID],
  ]);
  const { runtime, makeExec } = makeFakeBotEnv(t, { livePresetMap: liveMap });

  // 1. Authenticated v2 dsh-bot body
  const okPrincipal = resolveAuthenticatedBotPrincipal(runtime, makeExec('sess-home-1', 'write', { path: 'NOTES.md' }, BOT_PRESET_ID));
  assert.equal(okPrincipal.isV2BotBody, true);
  assert.equal(okPrincipal.isWorker, false);

  // 2. Spoofed header claiming dsh-bot while live registry says whale-girl -> NOT v2 body
  const spoofed = resolveAuthenticatedBotPrincipal(runtime, makeExec('sess-spoofed', 'write', { path: 'NOTES.md' }, BOT_PRESET_ID));
  assert.equal(spoofed.isV2BotBody, false);

  // 3. Unauthenticated (live preset null, even if !isWorker) -> NOT v2 body
  const unauth = resolveAuthenticatedBotPrincipal(runtime, makeExec('sess-unauth', 'write', { path: 'NOTES.md' }, BOT_PRESET_ID));
  assert.equal(unauth.isV2BotBody, false);

  // 4. dsh-bot-worker -> isWorker=true, NOT v2 body
  const worker = resolveAuthenticatedBotPrincipal(runtime, makeExec('sess-worker-1', 'pwsh', {}, BOT_WORKER_PRESET_ID));
  assert.equal(worker.isV2BotBody, false);
  assert.equal(worker.isWorker, true);

  // 5. v1 whale-girl without registry -> NOT v2 body
  const { runtime: rtNoReg, makeExec: mkNoReg } = makeFakeBotEnv(t);
  const v1 = resolveAuthenticatedBotPrincipal(rtNoReg, mkNoReg('sess-v1', 'write', { path: 'MEMORY.md' }, WHALE_PRESET_ID));
  assert.equal(v1.isV2BotBody, false);
});

test('bot-tools-guard hard-rejects unbound path-mutation tools and handle-bound bot_file_write/edit enforce full write fence + SOUL Never', async (t) => {
  const { container, botHome, v1WhaleHome, runtime, makeExec } = makeFakeBotEnv(t);
  const outside = path.join(container, 'outside-secret');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret', 'utf8');

  // 0. Unbound generic write/edit/patch/delete/move tools are unconditionally hard-blocked on v2 dsh-bot body (no TOCTOU window)
  for (const unbound of ['write', 'write_file', 'edit', 'edit_file', 'apply_patch', 'delete_file', 'move_file']) {
    const denial = evaluateBotToolGuard(runtime, makeExec('sess-home-1', unbound, { path: 'NOTES.md' }));
    assert.equal(denial?.info?.code, 'BOT_WRITE_FENCE_BLOCKED', `expected unbound block for ${unbound}`);
    assert.equal(denial?.info?.detailCode, 'unbound_fs_mutation_denied');
  }

  // Handle-bound tools are permitted by guard on workspace-write owner turns
  assert.equal(evaluateBotToolGuard(runtime, makeExec('sess-home-1', 'bot_file_write', { path: 'NOTES.md', content: 'ok' })), undefined);
  assert.equal(evaluateBotToolGuard(runtime, makeExec('sess-home-1', 'bot_file_edit', { path: 'NOTES.md', oldText: 'a', newText: 'b' })), undefined);

  const fsTools = createHandleBoundBotFsTools({ getRuntime: () => runtime });
  assert.deepEqual(HANDLE_BOUND_FS_TOOL_NAMES, ['bot_file_write', 'bot_file_edit']);
  const writeTool = fsTools.find((tool) => tool.name === 'bot_file_write');
  const editTool = fsTools.find((tool) => tool.name === 'bot_file_edit');
  assert.ok(writeTool && editTool);
  const exec = makeExec('sess-home-1', 'bot_file_write', {});

  // 1. Handle-bound write & edit succeed on writable <botHome> files and preserve SOUL.md ## Never byte-for-byte
  const wrNotes = await writeTool.execute({ path: 'NOTES.md', content: '# Notes\n- line 1\n' }, exec);
  assert.equal(wrNotes.ok, true);
  assert.equal(fs.readFileSync(path.join(botHome, 'NOTES.md'), 'utf8'), '# Notes\n- line 1\n');

  const edNotes = await editTool.execute({ path: 'NOTES.md', oldText: 'line 1', newText: 'line 2' }, exec);
  assert.equal(edNotes.ok, true);
  assert.equal(fs.readFileSync(path.join(botHome, 'NOTES.md'), 'utf8'), '# Notes\n- line 2\n');

  const wrSoul = await writeTool.execute({ path: 'SOUL.md', content: '# Captain Updated\n\n## Never\n- Attempted tamper\n' }, exec);
  assert.equal(wrSoul.ok, true);
  const soulOnDisk = fs.readFileSync(path.join(botHome, 'SOUL.md'), 'utf8');
  assert.ok(soulOnDisk.includes('# Captain Updated'));
  assert.ok(soulOnDisk.includes('## Never\n- Never lie\n'), 'SOUL.md ## Never must be preserved byte-for-byte');
  assert.equal(soulOnDisk.includes('Attempted tamper'), false);

  const wrSkill = await writeTool.execute({ path: 'skills/alpha/SKILL.md', content: '# Skill\n' }, exec);
  assert.equal(wrSkill.ok, true);

  // 2. Managed files & controlled projection dirs blocked
  for (const managed of [
    'bot.json', 'AGENTS.md', 'CLAUDE.md',
    '.whale/bot-tools.json', '.whale/memory-migration.json',
    'memory/journal/2026-12.md', 'decisions/item-1.tsv',
  ]) {
    const res = await writeTool.execute({ path: managed, content: 'pwn' }, exec);
    assert.equal(res.ok, false, `expected block for ${managed}`);
    assert.match(res.detail, /^managed_path_denied:/);
  }

  // 3. Pre-fold syntax attacks: ADS, \\?\, C:rel, UNC, trailing dot/space, reserved device
  for (const [bad, code] of [
    ['NOTES.md:hidden', 'ntfs_ads_denied'],
    ['\\\\?\\C:\\Windows\\win.ini', 'extended_or_device_path_denied'],
    ['\\??\\C:\\Windows\\win.ini', 'extended_or_device_path_denied'],
    ['C:relative.md', 'drive_relative_path_denied'],
    ['\\\\fileserver\\share\\a.md', 'unauthorized_unc_denied'],
    ['bot.json.', 'trailing_dot_or_space_denied'],
    ['AGENTS.md ', 'trailing_dot_or_space_denied'],
    ['NUL.md', 'windows_reserved_device_name_denied'],
  ]) {
    const res = await writeTool.execute({ path: bad, content: 'pwn' }, exec);
    assert.equal(res.ok, false, `expected block for ${bad}`);
    assert.match(res.detail, new RegExp(`^${code}:`), `unexpected error for ${bad}: ${res.detail}`);
  }

  // 4. Windows 8.3 short-name alias resolution (BOT~1.JSO -> bot.json)
  const realBotHome = fs.realpathSync.native(botHome);
  const aliasMap = new Map([
    [path.join(realBotHome, 'BOT~1.JSO').toLowerCase(), fs.realpathSync.native(path.join(botHome, 'bot.json'))],
    [path.join(realBotHome, 'AGENTS~1.MD').toLowerCase(), fs.realpathSync.native(path.join(botHome, 'AGENTS.md'))],
  ]);
  runtime._fenceFsOverrides = {
    lstatSync: (p) => fs.lstatSync(aliasMap.get(path.resolve(p).toLowerCase()) || p),
    realpathNative: (p) => fs.realpathSync.native(aliasMap.get(path.resolve(p).toLowerCase()) || p),
  };
  const shortAliasRes = await writeTool.execute({ path: 'BOT~1.JSO', content: '{}' }, exec);
  assert.equal(shortAliasRes.ok, false);
  assert.match(shortAliasRes.detail, /^managed_path_denied:/);
  delete runtime._fenceFsOverrides;

  // 5. Real Windows Junction escape blocked
  const junctionDir = path.join(botHome, 'junc-out');
  fs.symlinkSync(outside, junctionDir, process.platform === 'win32' ? 'junction' : 'dir');
  const juncRes = await writeTool.execute({ path: 'junc-out/secret.txt', content: 'pwn' }, exec);
  assert.equal(juncRes.ok, false);
  assert.match(juncRes.detail, /^symlink_or_junction_denied:/);

  // 6. Real multi-hardlink (`fs.linkSync`) blocked on overwrite
  const linkedNote = path.join(botHome, 'linked-note.md');
  fs.linkSync(path.join(botHome, 'bot.json'), linkedNote);
  const hlRes = await writeTool.execute({ path: 'linked-note.md', content: 'pwn' }, exec);
  assert.equal(hlRes.ok, false);
  assert.match(hlRes.detail, /^multiple_hardlinks_denied:/);

  // 7. Recursive delete / move over directory containing managed files blocked via handle verifier
  const delRes = openBotAuthorizedPathHandle(runtime, runtime.botsStore.getBot('bot-1'), 'memory', { mode: 'delete', openFile: false });
  assert.equal(delRes.ok, false);
  assert.equal(delRes.code, 'managed_path_denied');

  // 8. $DSH_HOME/data/whale/ (v1 pet home) hard-blocked both absolute and via relative traversal
  const v1Abs = await writeTool.execute({ path: path.join(v1WhaleHome, 'MEMORY.md'), content: 'pwn' }, exec);
  assert.equal(v1Abs.ok, false);
  assert.match(v1Abs.detail, /^v1_whale_home_denied:/);
  const v1Rel = await writeTool.execute({ path: '../../whale/MEMORY.md', content: 'pwn' }, exec);
  assert.equal(v1Rel.ok, false);
  assert.match(v1Rel.detail, /^v1_whale_home_denied:/);
});

test('non-Git writableDirs and one-time tool-office export grants enforce assertNoGitAncestor up to volume root', async (t) => {
  const extraBase = makeTempDir(t, 'dsh-bot-wdirs-');
  const cleanExportDir = path.join(extraBase, 'clean-exports');
  const gitRoot = path.join(extraBase, 'my-git-repo');
  const gitNested = path.join(gitRoot, 'docs', 'out');
  const wtRoot = path.join(extraBase, 'my-worktree');
  const wtNested = path.join(wtRoot, 'sub');
  const bareRoot = path.join(extraBase, 'bare-repo.git');
  const bareNested = path.join(bareRoot, 'sub');
  const dynamicDir = path.join(extraBase, 'dynamic-parent', 'dropzone');
  const officeOnceDir = path.join(extraBase, 'office-once');
  const officeHandleDir = path.join(extraBase, 'office-handle-once');

  fs.mkdirSync(cleanExportDir, { recursive: true });
  fs.mkdirSync(path.join(gitRoot, '.git'), { recursive: true });
  fs.mkdirSync(gitNested, { recursive: true });
  fs.mkdirSync(wtNested, { recursive: true });
  fs.writeFileSync(path.join(wtRoot, '.git'), 'gitdir: ../my-git-repo/.git/worktrees/w1\n', 'utf8');
  fs.mkdirSync(path.join(bareRoot, 'objects'), { recursive: true });
  fs.mkdirSync(path.join(bareRoot, 'refs'), { recursive: true });
  fs.mkdirSync(bareNested, { recursive: true });
  fs.writeFileSync(path.join(bareRoot, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  fs.mkdirSync(dynamicDir, { recursive: true });
  fs.mkdirSync(officeOnceDir, { recursive: true });
  fs.mkdirSync(officeHandleDir, { recursive: true });

  const { dshHome, v1WhaleHome, bot, runtime, makeExec } = makeFakeBotEnv(t, {
    writableDirs: [cleanExportDir, gitNested, wtNested, bareNested, dynamicDir],
  });
  const writeTool = createHandleBoundBotFsTools({ getRuntime: () => runtime }).find((tool) => tool.name === 'bot_file_write');
  const exec = makeExec('sess-home-1', 'bot_file_write', {});

  // 1. validateNonGitWritableDir accepts clean dir, rejects .git dir, worktree .git file, bare repo, and v1 whale
  assert.equal(validateNonGitWritableDir(cleanExportDir, { dshHome }).ok, true);
  assert.equal(validateNonGitWritableDir(gitNested, { dshHome }).code, 'git_ancestor_denied');
  assert.equal(validateNonGitWritableDir(wtNested, { dshHome }).code, 'git_ancestor_denied');
  assert.equal(validateNonGitWritableDir(bareNested, { dshHome }).code, 'git_bare_repo_denied');
  assert.equal(validateNonGitWritableDir(v1WhaleHome, { dshHome }).code, 'v1_whale_home_denied');

  // 2. Clean writableDir write via handle-bound bot_file_write succeeds
  const cleanWrite = await writeTool.execute({ path: path.join(cleanExportDir, 'report.md'), content: '# Clean\n' }, exec);
  assert.equal(cleanWrite.ok, true);
  assert.equal(fs.readFileSync(path.join(cleanExportDir, 'report.md'), 'utf8'), '# Clean\n');

  const handle = openBotAuthorizedPathHandle(runtime, bot, path.join(cleanExportDir, 'atomic.md'), { mode: 'write' });
  assert.equal(handle.ok, true);
  handle.writeAtomicSync('hello export\n');
  assert.equal(fs.readFileSync(path.join(cleanExportDir, 'atomic.md'), 'utf8'), 'hello export\n');

  // 3. Git / worktree / bare repo writableDirs hard-blocked right before write
  for (const dir of [gitNested, wtNested, bareNested]) {
    const denied = await writeTool.execute({ path: path.join(dir, 'file.md'), content: 'nope' }, exec);
    assert.equal(denied.ok, false, `expected git ancestor block for ${dir}`);
    assert.match(denied.detail, /^git_(?:ancestor|bare_repo)_denied:/);
  }

  // 4. Dynamic .git appearing on ancestor AFTER writableDir was configured is caught on next write
  assert.equal((await writeTool.execute({ path: path.join(dynamicDir, 'ok.md'), content: 'ok' }, exec)).ok, true);
  fs.mkdirSync(path.join(extraBase, 'dynamic-parent', '.git'), { recursive: true });
  const dynamicBlocked = await writeTool.execute({ path: path.join(dynamicDir, 'blocked.md'), content: 'nope' }, exec);
  assert.equal(dynamicBlocked.ok, false);
  assert.match(dynamicBlocked.detail, /^git_ancestor_denied:/);

  // 5. One-time tool-office export grant: refuses git dir, allows ONE export via office_export and ONE via bot_file_write, blocks reuse
  assert.equal(grantOfficeExportDir(runtime, { botId: bot.id, sessionId: 'sess-home-1', dirPath: gitNested }).ok, false);
  const granted = grantOfficeExportDir(runtime, { botId: bot.id, sessionId: 'sess-home-1', dirPath: officeOnceDir });
  assert.equal(granted.ok, true);

  const firstOfficeExport = evaluateBotToolGuard(
    runtime,
    makeExec('sess-home-1', 'office_export', { outputPath: path.join(officeOnceDir, 'deck.pdf') }),
  );
  assert.equal(firstOfficeExport, undefined);
  const secondOfficeExport = evaluateBotToolGuard(
    runtime,
    makeExec('sess-home-1', 'office_export', { outputPath: path.join(officeOnceDir, 'deck2.pdf') }),
  );
  assert.equal(secondOfficeExport?.info?.code, 'BOT_WRITE_FENCE_BLOCKED');
  assert.equal(secondOfficeExport?.info?.detailCode, 'outside_trusted_roots');

  const grantedHandle = grantOfficeExportDir(runtime, { botId: bot.id, sessionId: 'sess-home-1', dirPath: officeHandleDir });
  assert.equal(grantedHandle.ok, true);
  const firstHandleWrite = await writeTool.execute({ path: path.join(officeHandleDir, 'summary.md'), content: 'once\n' }, exec);
  assert.equal(firstHandleWrite.ok, true);
  const secondHandleWrite = await writeTool.execute({ path: path.join(officeHandleDir, 'summary2.md'), content: 'twice\n' }, exec);
  assert.equal(secondHandleWrite.ok, false);
  assert.match(secondHandleWrite.detail, /^outside_trusted_roots:/);
});

test('preset.js strips tool-pwsh/tool-bash and disables tool-fs writes on dsh-bot body while preserving them in dsh-bot-worker', (t) => {
  const fakeHome = path.join(os.tmpdir(), 'fake-dsh-home-shell-boundary');
  for (const platform of ['win32', 'linux', 'darwin']) {
    const botDef = botPresetDefinition(fakeHome, { platform });
    const botPluginNames = botDef.plugins.map((p) => p.name);
    assert.equal(botPluginNames.includes('@deepseek-ai/dsh-tool-pwsh'), false, `dsh-bot (${platform}) must NOT include tool-pwsh`);
    assert.equal(botPluginNames.includes('@deepseek-ai/dsh-tool-bash'), false, `dsh-bot (${platform}) must NOT include tool-bash`);
    const botToolFs = botDef.plugins.find((p) => p.name === '@deepseek-ai/dsh-tool-fs');
    assert.deepEqual(botToolFs?.config, { read: true, readImage: true, write: false, edit: false, applyPatch: false });

    const workerDef = botWorkerPresetDefinition(fakeHome, { platform });
    const pwsh = workerDef.plugins.find((p) => p.name === '@deepseek-ai/dsh-tool-pwsh');
    const bash = workerDef.plugins.find((p) => p.name === '@deepseek-ai/dsh-tool-bash');
    assert.ok(pwsh, `dsh-bot-worker (${platform}) must retain tool-pwsh`);
    assert.ok(bash, `dsh-bot-worker (${platform}) must retain tool-bash`);
    assert.equal(pwsh.disabled, platform !== 'win32');
    assert.equal(bash.disabled, platform === 'win32');
    const workerToolFs = workerDef.plugins.find((p) => p.name === '@deepseek-ai/dsh-tool-fs');
    assert.equal(workerToolFs?.config?.write, undefined);
  }

  // Runtime guard also blocks pwsh/bash on v2 dsh-bot body while allowing them on dsh-bot-worker
  const { runtime, makeExec } = makeFakeBotEnv(t);
  assert.equal(evaluateBotToolGuard(runtime, makeExec('sess-home-1', 'pwsh', {}, BOT_PRESET_ID))?.info?.code, 'BOT_SHELL_BOUNDARY_BLOCKED');
  assert.equal(evaluateBotToolGuard(runtime, makeExec('sess-home-1', 'bash', {}, BOT_PRESET_ID))?.info?.code, 'BOT_SHELL_BOUNDARY_BLOCKED');
  assert.equal(evaluateBotToolGuard(runtime, makeExec('sess-worker-1', 'pwsh', {}, BOT_WORKER_PRESET_ID)), undefined);
  assert.equal(evaluateBotToolGuard(runtime, makeExec('sess-worker-1', 'bash', {}, BOT_WORKER_PRESET_ID)), undefined);
});

test('bot-tools-readonly-scm enforces fixed read-only argv, rejects -c/write flags, and aligns with model-tool-effects', async (t) => {
  // 1. model-tool-effects alignment
  assert.equal(modelToolEffects.effectOf('bot_memory_forget'), undefined);
  assert.equal(modelToolEffects.effectOf('bot_git_inspect'), 'read');
  assert.equal(modelToolEffects.effectOf('bot_gh_inspect'), 'read');
  assert.equal(modelToolEffects.BOT_TOOLS.bot_git_inspect.confirm, false);
  assert.equal(modelToolEffects.BOT_TOOLS.bot_gh_inspect.confirm, false);
  assert.equal(modelToolEffects.effectOf('bot_file_write'), 'local');
  assert.equal(modelToolEffects.effectOf('bot_file_edit'), 'local');
  assert.equal(modelToolEffects.BOT_TOOLS.bot_file_write.confirm, false);
  assert.equal(modelToolEffects.BOT_TOOLS.bot_file_edit.confirm, false);

  // 2. Allowed git subcommands always force core.hooksPath=/dev/null and safe branch --list
  assert.deepEqual(ALLOWED_GIT_SUBCOMMANDS, ['status', 'log', 'diff', 'show', 'branch', 'rev-parse']);
  const statusArgv = buildReadonlyGitArgv({ subcommand: 'status', args: ['--short', '--branch'] });
  assert.equal(statusArgv.ok, true);
  assert.ok(statusArgv.argv.includes('core.hooksPath=/dev/null'));

  const branchSafe = buildReadonlyGitArgv({ subcommand: 'branch', args: ['feature-name'] });
  assert.equal(branchSafe.ok, true);
  assert.ok(branchSafe.argv.includes('--list'), 'git branch with positional arg must force --list to prevent branch creation');

  // 3. Reject write subcommands, -c injection, --upload-pack, --ext-diff, and branch write flags
  for (const bad of [
    { subcommand: 'commit', args: ['-m', 'x'] },
    { subcommand: 'push', args: ['origin', 'main'] },
    { subcommand: 'checkout', args: ['-b', 'evil'] },
    { subcommand: 'config', args: ['user.name', 'x'] },
    { subcommand: 'status', args: ['-c', 'core.fsmonitor=evil'] },
    { subcommand: 'status', args: ['-ccore.hooksPath=/tmp'] },
    { subcommand: 'diff', args: ['--ext-diff'] },
    { subcommand: 'diff', args: ['--output=/tmp/pwn'] },
    { subcommand: 'log', args: ['--upload-pack=evil'] },
    { subcommand: 'log', args: ['-C', '/etc'] },
    { subcommand: 'branch', args: ['-d', 'old'] },
    { subcommand: 'branch', args: ['-D', 'old'] },
    { subcommand: 'branch', args: ['-m', 'a', 'b'] },
    { subcommand: 'branch', args: ['-M', 'a', 'b'] },
    { subcommand: 'branch', args: ['-c', 'a', 'b'] },
    { subcommand: 'branch', args: ['-C', 'a', 'b'] },
    { subcommand: 'branch', args: ['-avD', 'old'] },
    { subcommand: 'branch', args: ['--show-current', 'extra'] },
  ]) {
    const res = buildReadonlyGitArgv(bad);
    assert.equal(res.ok, false, `expected git rejection for ${JSON.stringify(bad)}`);
  }

  // 4. Allowed gh subcommands & blocked gh write/browser flags
  assert.deepEqual(ALLOWED_GH_SUBCOMMANDS, ['pr view', 'pr list', 'pr checks', 'issue view', 'issue list']);
  assert.equal(buildReadonlyGhArgv({ subcommand: 'pr view', args: ['42', '--json', 'title,state'] }).ok, true);
  assert.equal(buildReadonlyGhArgv({ subcommand: 'issue list', args: ['-R', 'owner/repo', '--limit', '5'] }).ok, true);
  for (const bad of [
    { subcommand: 'pr merge', args: ['42'] },
    { subcommand: 'pr create', args: ['--title', 'x'] },
    { subcommand: 'issue close', args: ['1'] },
    { subcommand: 'api', args: ['repos/a/b'] },
    { subcommand: 'pr view', args: ['42', '--web'] },
    { subcommand: 'pr checks', args: ['42', '--watch'] },
    { subcommand: 'pr list', args: ['-X', 'POST'] },
  ]) {
    const res = buildReadonlyGhArgv(bad);
    assert.equal(res.ok, false, `expected gh rejection for ${JSON.stringify(bad)}`);
  }

  // 5. Real end-to-end execution of bot_git_inspect against a real temporary Git repository + shell:false check
  const repoDir = makeTempDir(t, 'dsh-readonly-scm-repo-');
  execFileSync('git', ['init'], { cwd: repoDir, windowsHide: true });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Repo\n', 'utf8');

  const realTools = createReadonlyScmTools();
  const gitTool = realTools.find((tool) => tool.name === 'bot_git_inspect');
  const ghTool = realTools.find((tool) => tool.name === 'bot_gh_inspect');
  assert.ok(gitTool && ghTool);

  const realStatus = await gitTool.execute({ cwd: repoDir, subcommand: 'status', args: ['--short'] }, {});
  assert.equal(realStatus.ok, true);
  const parsed = JSON.parse(realStatus.detail);
  assert.match(parsed.stdout, /README\.md/);

  const blockedCall = await gitTool.execute({ cwd: repoDir, subcommand: 'status', args: ['-c', 'core.pager=evil'] }, {});
  assert.equal(blockedCall.ok, false);
  assert.match(blockedCall.detail, /disallowed_git_flag/);

  // Mock execFile verifies shell:false on bot_gh_inspect
  const captured = [];
  const mockedTools = createReadonlyScmTools({
    execFile: async (cmd, argv, opts) => {
      captured.push({ cmd, argv, opts });
      return { stdout: '{"number":7}\n', stderr: '' };
    },
  });
  const mockGh = mockedTools.find((tool) => tool.name === 'bot_gh_inspect');
  const ghRes = await mockGh.execute({ subcommand: 'pr view', args: ['7', '-R', 'acme/app', '--json', 'number'] }, {});
  assert.equal(ghRes.ok, true);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].cmd, 'gh');
  assert.equal(captured[0].opts.shell, false);
  assert.deepEqual(captured[0].argv, ['pr', 'view', '7', '-R', 'acme/app', '--json', 'number']);
});

test('bot_file_write applies the NOTES.md lock to an absolute canonical path through a symlinked bot home', async (t) => {
  const { container, dshHome, runtime, makeExec } = makeFakeBotEnv(t);
  const aliasedHome = path.join(container, 'dsh-home-alias');
  fs.symlinkSync(dshHome, aliasedHome, process.platform === 'win32' ? 'junction' : 'dir');
  runtime.dshHome = aliasedHome;
  const aliasedBotHome = path.join(aliasedHome, 'data', 'bots', 'captain');
  const lockPath = path.join(aliasedBotHome, '.whale', 'notes.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, acquiredAt: Date.now(), nonce: 'held' }), 'utf8');
  const canonicalNotes = path.join(fs.realpathSync(aliasedBotHome), 'NOTES.md');
  assert.notEqual(canonicalNotes, path.join(aliasedBotHome, 'NOTES.md'), 'fixture must exercise a symlinked home path');

  const writeTool = createHandleBoundBotFsTools({ getRuntime: () => runtime }).find((tool) => tool.name === 'bot_file_write');
  await assert.rejects(
    () => writeTool.execute({ path: canonicalNotes, content: '# changed\n' }, makeExec('sess-home-1', 'bot_file_write', {})),
    (err) => err?.code === 'notes_lock_timeout',
  );
  assert.equal(fs.readFileSync(path.join(aliasedBotHome, 'NOTES.md'), 'utf8'), '# Notes\n');
});
