import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const require = createRequire(path.join(REPO_ROOT, 'package.json'));
const esbuild = require('esbuild');

async function loadTsModule(relPath) {
  const absPath = path.join(REPO_ROOT, relPath);
  const built = await esbuild.build({
    entryPoints: [absPath],
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: ['chrome120', 'es2022'],
    write: false,
  });
  const mod = { exports: {} };
  vm.runInNewContext(`(function(module, exports){${built.outputFiles[0].text}})`, { console })(mod, mod.exports);
  return mod.exports;
}

test('bot-host-display resolves structured ExecutionTargetRef badges, 4-char duplicate hostname suffix, host-prefixed homePath, and hostScope', async () => {
  const display = await loadTsModule('vendor/dsh-whale/src/client/components/bot-host-display.ts');

  const botPrimaryCloud = {
    id: 'bot_yuyu',
    target: { kind: 'primary-cloud', targetKey: 'tk_primary', spaceId: 'sp_1', displayName: 'Wisle 云端' },
  };
  const botOtherCloud = {
    id: 'bot_acme',
    target: { kind: 'other-cloud', targetKey: 'tk_acme', spaceId: 'sp_acme', displayName: '自建云 · 上海' },
  };
  const botPeerA = {
    id: 'bot_peer_a',
    target: { kind: 'peer-device', targetKey: 'tk_peer_a', displayName: 'MacBook Pro' },
    originMachineId: 'mch_aaaaaaaaaaaaaaaaaaaaaaaaaaaa1234',
    originHostName: 'MacBook Pro',
    originPlatform: 'darwin',
  };
  const botPeerB = {
    id: 'bot_peer_b',
    target: { kind: 'peer-device', targetKey: 'tk_peer_b', displayName: 'MacBook Pro' },
    originMachineId: 'mch_bbbbbbbbbbbbbbbbbbbbbbbbbbbb9876',
    originHostName: 'MacBook Pro',
    originPlatform: 'win32',
  };
  const botLocal = {
    id: 'bot_local',
    target: { kind: 'local', targetKey: 'local' },
  };

  assert.equal(display.normalizeTargetKind(botPrimaryCloud), 'primary-cloud');
  assert.equal(display.normalizeTargetKind(botOtherCloud), 'other-cloud');
  assert.equal(display.normalizeTargetKind(botPeerA), 'peer-device');
  assert.equal(display.normalizeTargetKind(botLocal), 'local');

  const cloudBadge = display.resolveBotSourceBadge(botPrimaryCloud, [botPrimaryCloud], [], 'zh-CN');
  assert.equal(cloudBadge?.kind, 'primary-cloud');
  assert.equal(cloudBadge?.label, 'Wisle 云端');

  const otherBadge = display.resolveBotSourceBadge(botOtherCloud, [botOtherCloud], [], 'zh-CN');
  assert.equal(otherBadge?.kind, 'other-cloud');
  assert.equal(otherBadge?.label, '自建云 · 上海');

  const peerABadge = display.resolveBotSourceBadge(botPeerA, [botPeerA, botPeerB], [], 'zh-CN');
  assert.equal(peerABadge?.kind, 'peer-device');
  assert.equal(peerABadge?.deviceName, 'MacBook Pro · 1234');
  assert.equal(peerABadge?.platformLabel, 'macOS');

  assert.equal(display.resolveBotSourceBadge(botLocal, [botLocal], [], 'zh-CN'), null);
  assert.equal(display.botHostScopeOf(botPrimaryCloud), 'tk_primary');
  assert.equal(display.botHostScopeOf(botLocal), 'local');

  assert.equal(
    display.formatBotHomePathDisplay(botPrimaryCloud, '/workspace/repo', [], [], 'zh-CN'),
    'Wisle 云端: /workspace/repo',
  );
  assert.equal(
    display.formatBotHomePathDisplay(botLocal, '/Users/demo/repo', [], [], 'zh-CN'),
    '/Users/demo/repo',
  );
});

test('compiled dsh-whale client bundle is decoupled from legacy cloud switching and peer~ parser', () => {
  const clientPath = path.join(REPO_ROOT, 'vendor', 'dsh-whale', 'client', 'client.js');
  const src = fs.readFileSync(clientPath, 'utf8');
  assert.ok(src.includes('window.__ModuleLoader__.load'), 'bundle must have ModuleLoader wrapper');
  assert.ok(!src.includes('__dshWhaleBotSwitchBridge'), 'bundle must NOT include legacy __dshWhaleBotSwitchBridge');
  assert.ok(!src.includes('x-wisle-placement-epoch'), 'bundle must NOT include legacy x-wisle-placement-epoch header');
  assert.ok(!src.includes('setBotCloudProxyConfig'), 'bundle must NOT include legacy setBotCloudProxyConfig');
  assert.ok(!src.includes('parsePeerEntityId'), 'bundle must NOT include legacy peer~ parser');
  assert.equal(
    fs.existsSync(path.join(REPO_ROOT, 'vendor', 'dsh-whale', 'src', 'client', 'store', 'peer-routing.ts')),
    false,
    'peer-routing.ts must be deleted',
  );
});
