import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

let cached = null;
function loadRpcModule() {
  if (!cached) {
    const built = esbuild.buildSync({
      entryPoints: [path.join(REPO_ROOT, 'vendor/dsh-whale/src/client/store/rpc.ts')],
      bundle: true,
      format: 'cjs',
      platform: 'browser',
      target: ['chrome120', 'es2022'],
      write: false,
    });
    cached = built.outputFiles[0].text;
  }
  const sandbox = { console, fetch: globalThis.fetch, Headers, URL, setTimeout, clearTimeout, window: undefined };
  sandbox.globalThis = sandbox;
  const mod = { exports: {} };
  vm.runInNewContext(`(function(require, module, exports) { ${cached}\n})`, sandbox)(() => ({}), mod, mod.exports);
  return { mod: mod.exports, sandbox };
}

test('peer-device bot RPC routes through space hub while sandbox sleeps, sandbox bot RPC still gated', async (t) => {
  const { mod, sandbox } = loadRpcModule();
  const cloudKey = 'd'.repeat(64);
  const calls = [];
  const hubClient = {
    targetKey: cloudKey,
    targetRef: { kind: 'primary-cloud', spaceId: 'personal', available: true },
    authState: 'authenticated',
    runtimeState: 'sleeping',
    linkState: 'online',
    state: 'Sleeping',
    accessGates: { known: true, canControl: true, canDispatch: false },
    async botsRpc(method) {
      calls.push(method);
      return { ok: true, result: { bots: [{ id: `peer~mch_${'1'.repeat(32)}~b1` }] } };
    },
  };
  sandbox.__DSH_ENV_REGISTRY__ = {
    get: (key) => (key === cloudKey ? hubClient : null),
    list: () => [hubClient],
    resolveSessionTarget: () => null,
  };
  t.after(() => { delete sandbox.__DSH_ENV_REGISTRY__; });

  const peerRes = await mod.callBotRpc('bots.list', {}, { hostKind: 'device-shared', targetKey: cloudKey, spaceId: 'personal' });
  assert.equal(peerRes.bots.length, 1);
  assert.deepEqual(calls, ['bots.list']);

  await assert.rejects(
    mod.callBotRpc('bots.list', {}, { hostKind: 'cloud-sandbox', targetKey: cloudKey, spaceId: 'personal' }),
    (err) => err?.code === 'TARGET_SLEEPING',
  );
});
