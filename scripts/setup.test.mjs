import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { assertNodeVersion } from './lib/node-version.mjs';
import { harnessInstallReason, officialBuildReason, pnpmInstallEnv } from './prestart-ensure.mjs';
import { harnessReady } from './setup.mjs';
import {
  BUILD_STAGES,
  buildStageCredentials,
  createTreeIndex,
  writeStageCredentials,
} from '../vendor/deepseek-harness/scripts/build-stage-credentials.mjs';

const require = createRequire(import.meta.url);
const {
  resolveHarnessBuildScope,
  harnessBuildCommandArgs,
  parseHarnessPackageManager,
  assertHarnessPnpmVersion,
  assertHarnessCheckoutMatchesPin,
  ensureVendoredPluginRuntimeDeps,
} = require('./setup-harness.js');

test('assertNodeVersion accepts versions inside the engines range', () => {
  assert.equal(assertNodeVersion('24.9.0', '>=24.9.0'), '>=24.9.0');
  assert.equal(assertNodeVersion('24.21.0', '>=24.9.0'), '>=24.9.0');
  assert.equal(assertNodeVersion('v25.0.1', '>=24.9.0'), '>=24.9.0');
  assert.equal(assertNodeVersion('24.22.3', '^24.22.3 || >=26.13.1'), '^24.22.3 || >=26.13.1');
  assert.equal(assertNodeVersion('24.25.0', '^24.22.3 || >=26.13.1'), '^24.22.3 || >=26.13.1');
  assert.equal(assertNodeVersion('26.13.1', '^24.22.3 || >=26.13.1'), '^24.22.3 || >=26.13.1');
  assert.equal(assertNodeVersion('v27.0.0', '^24.22.3 || >=26.13.1'), '^24.22.3 || >=26.13.1');
});

test('assertNodeVersion reports an actionable Chinese error for old or unsupported Node', () => {
  assert.throws(
    () => assertNodeVersion('22.14.0', '>=24.9.0'),
    (error) => {
      assert.match(error.message, /当前 Node 版本 v22\.14\.0/);
      assert.match(error.message, /engines 要求（>=24\.9\.0）/);
      assert.match(error.message, /nvm/);
      return true;
    },
  );
  assert.throws(() => assertNodeVersion('24.9.0', '>=24.9.1'), /v24\.9\.0 不满足/);
  assert.throws(() => assertNodeVersion('24.20.0', '^24.22.3 || >=26.13.1'), /v24\.20\.0 不满足/);
  assert.throws(() => assertNodeVersion('24.22.2', '^24.22.3 || >=26.13.1'), /v24\.22\.2 不满足/);
  assert.throws(() => assertNodeVersion('25.0.0', '^24.22.3 || >=26.13.1'), /v25\.0\.0 不满足/);
  assert.throws(() => assertNodeVersion('26.13.0', '^24.22.3 || >=26.13.1'), /v26\.13\.0 不满足/);
});

test('assertNodeVersion fails loudly on an unparseable engines range', () => {
  assert.throws(() => assertNodeVersion('24.22.3', ''), /无法解析/);
  assert.throws(() => assertNodeVersion('24.22.3', undefined), /无法解析/);
  assert.throws(() => assertNodeVersion('24.22.3', '~24.22.3'), /无法解析.*~24\.22\.3/);
  assert.throws(() => assertNodeVersion('24.22.3', '^24.22.3 || '), /无法解析/);
});

function makeHarnessFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-harness-ready-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const harnessDir = path.join(root, 'harness');
  const pkgTarget = path.join(harnessDir, 'packages', 'core', 'tools');
  fs.mkdirSync(pkgTarget, { recursive: true });
  fs.writeFileSync(path.join(pkgTarget, 'package.json'), '{"name":"@deepseek-ai/dsh-tools"}\n');
  fs.mkdirSync(path.join(harnessDir, 'node_modules', 'pnpm', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(harnessDir, 'node_modules', 'pnpm', 'bin', 'pnpm.mjs'), '');
  fs.mkdirSync(path.join(harnessDir, 'node_modules', '.pnpm'), { recursive: true });
  fs.mkdirSync(path.join(harnessDir, 'apps', 'cli', 'node_modules', '@deepseek-ai'), { recursive: true });
  fs.writeFileSync(path.join(harnessDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  fs.writeFileSync(path.join(harnessDir, 'node_modules', '.pnpm', 'lock.yaml'), 'lockfileVersion: 9.0\n');
  fs.symlinkSync(
    pkgTarget,
    path.join(harnessDir, 'apps', 'cli', 'node_modules', '@deepseek-ai', 'dsh-tools'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  return { root, harnessDir };
}

test('harnessInstallReason detects lockfile drift and foreign/dangling workspace junctions', (t) => {
  const { root, harnessDir } = makeHarnessFixture(t);
  assert.equal(harnessInstallReason(harnessDir), '');

  fs.writeFileSync(path.join(harnessDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n# updated\n');
  assert.match(harnessInstallReason(harnessDir), /pnpm-lock\.yaml differs/);

  fs.writeFileSync(path.join(harnessDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  assert.equal(harnessInstallReason(harnessDir), '');

  const foreignTarget = path.join(root, 'other-worktree', 'tools');
  fs.mkdirSync(foreignTarget, { recursive: true });
  const linkPath = path.join(harnessDir, 'apps', 'cli', 'node_modules', '@deepseek-ai', 'foreign-pkg');
  fs.symlinkSync(foreignTarget, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  assert.match(harnessInstallReason(harnessDir), /outside current harness checkout/);

  fs.rmSync(foreignTarget, { recursive: true, force: true });
  assert.match(harnessInstallReason(harnessDir), /dangling workspace link/);
});

test('officialBuildReason detects stale version/commit metadata', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-build-reason-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const harnessDir = path.join(root, 'harness');
  fs.mkdirSync(path.join(harnessDir, '.dsh-build'), { recursive: true });
  fs.writeFileSync(path.join(harnessDir, 'package.json'), JSON.stringify({ version: '0.2.3-alpha.2' }));
  assert.match(await officialBuildReason(harnessDir, root), /missing/);

  fs.writeFileSync(
    path.join(harnessDir, '.dsh-build', 'client-build-environment.json'),
    JSON.stringify({
      environment: {
        DSH_CLIENT_BUILD_PROFILE: 'official',
        DSH_CLIENT_TITLE: 'Wisle',
        DSH_CLIENT_COMMIT_HASH: 'abc1234',
        DSH_CLIENT_VERSION: '0.2.2-rc.2',
      },
    }),
  );
  assert.match(await officialBuildReason(harnessDir, root), /DSH_CLIENT_VERSION|DSH_CLIENT_COMMIT_HASH/);
});

test('pnpmInstallEnv sets CI=true and removes LEFTHOOK', () => {
  const env = pnpmInstallEnv({ PATH: 'x', LEFTHOOK: '1' });
  assert.equal(env.CI, 'true');
  assert.equal('LEFTHOOK' in env, false);
});

test('officialBuildReason honors explicit DSH_CLIENT_COMMIT_HASH and still rejects tampered lib/client.js', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-stage-reuse-'));
  const prevCommit = process.env.DSH_CLIENT_COMMIT_HASH;
  t.after(() => {
    if (prevCommit === undefined) delete process.env.DSH_CLIENT_COMMIT_HASH;
    else process.env.DSH_CLIENT_COMMIT_HASH = prevCommit;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const harnessDir = path.join(root, 'harness');
  for (const rel of [
    'scripts',
    'packages/p/a/lib',
    'vendor/v/lib',
    'apps/cli/lib',
    'apps/desktop/lib',
    'apps/desktop-host/lib',
    'apps/web/dist',
    'native/system/packages/n',
    `native/system/packages/${process.platform}-${process.arch}/bin`,
  ]) {
    fs.mkdirSync(path.join(harnessDir, rel), { recursive: true });
  }
  fs.mkdirSync(path.join(harnessDir, '.dsh-build'), { recursive: true });
  fs.writeFileSync(path.join(harnessDir, 'package.json'), JSON.stringify({ version: '0.2.3-alpha.2' }));
  fs.writeFileSync(path.join(harnessDir, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*/*\n');
  fs.writeFileSync(path.join(harnessDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  fs.writeFileSync(path.join(harnessDir, 'tsconfig.json'), '{}\n');
  fs.writeFileSync(path.join(harnessDir, 'tsconfig.base.json'), '{}\n');
  fs.writeFileSync(path.join(harnessDir, 'tsconfig.host.json'), '{}\n');
  fs.writeFileSync(path.join(harnessDir, 'tsconfig.client.json'), '{}\n');
  fs.writeFileSync(path.join(harnessDir, 'tsdown.config.ts'), 'export default {};\n');
  fs.writeFileSync(path.join(harnessDir, 'native/system/packages/n/package.json'), '{}\n');
  fs.writeFileSync(path.join(harnessDir, 'native/system/packages', process.platform + '-' + process.arch, 'bin/system.node'), 'fixture');
  fs.writeFileSync(path.join(harnessDir, 'packages/p/a/lib/index.js'), 'export const h = 1;\n');
  const clientFile = path.join(harnessDir, 'packages/p/a/lib/client.js');
  fs.writeFileSync(clientFile, 'export const c = 1;\n');
  fs.writeFileSync(path.join(harnessDir, 'vendor/v/lib/index.js'), 'export const v = 1;\n');
  fs.writeFileSync(path.join(harnessDir, 'apps/cli/lib/index.js'), 'export const cli = 1;\n');
  fs.writeFileSync(path.join(harnessDir, 'apps/desktop/lib/index.js'), 'export const d = 1;\n');
  fs.writeFileSync(path.join(harnessDir, 'apps/desktop-host/lib/index.js'), 'export const dh = 1;\n');
  fs.writeFileSync(path.join(harnessDir, 'apps/web/dist/index.html'), '<!doctype html>\n');

  process.env.DSH_CLIENT_COMMIT_HASH = '1234567ABCDEF';
  const expectedEnv = {
    DSH_CLIENT_BUILD_PROFILE: 'official',
    DSH_CLIENT_TITLE: 'Wisle',
    DSH_CLIENT_COMMIT_HASH: '1234567',
    DSH_CLIENT_VERSION: '0.2.3-alpha.2',
  };
  fs.writeFileSync(
    path.join(harnessDir, '.dsh-build', 'client-build-environment.json'),
    JSON.stringify({ environment: expectedEnv }),
  );
  const creds = await buildStageCredentials(harnessDir, expectedEnv, BUILD_STAGES, undefined, createTreeIndex(harnessDir));
  await writeStageCredentials(harnessDir, creds);

  assert.equal(await officialBuildReason(harnessDir, root), '');

  fs.writeFileSync(clientFile, 'export const c = 2; // tampered payload\n');
  assert.match(await officialBuildReason(harnessDir, root), /build stages are stale: client/);

  process.env.DSH_CLIENT_COMMIT_HASH = 'not-hex';
  await assert.rejects(() => officialBuildReason(harnessDir, root), /DSH_CLIENT_COMMIT_HASH/);
});

test('setup-harness resolves build scope and omits literal -- separator before --scope', () => {
  assert.equal(resolveHarnessBuildScope({}), 'complete');
  assert.equal(resolveHarnessBuildScope({ WHALE_HARNESS_BUILD_SCOPE: 'artifacts' }), 'artifacts');
  assert.throws(() => resolveHarnessBuildScope({ WHALE_HARNESS_BUILD_SCOPE: 'bogus' }), /Unsupported/);
  assert.deepEqual(harnessBuildCommandArgs('pnpm.mjs', 'complete'), ['pnpm.mjs', 'run', 'build:official']);
  assert.deepEqual(
    harnessBuildCommandArgs('pnpm.mjs', 'artifacts'),
    ['pnpm.mjs', 'run', 'build:official', '--scope', 'artifacts'],
  );
});

test('setup-harness unconditionally validates upstream pin version and desktop forks', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-pin-check-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const vendorDir = path.join(root, 'vendor', 'deepseek-harness');
  fs.mkdirSync(vendorDir, { recursive: true });
  fs.writeFileSync(
    path.join(root, 'vendor', 'harness-upstream.json'),
    JSON.stringify({
      repo: 'https://github.com/deepseek-ai/deepseek-harness.git',
      ref: 'dsh-v0.2.3-alpha.2',
      sha: '4b399c39a6d1479cd84ca591b4d7c88e24d38a96',
      npm: '0.2.3-alpha.2',
    }),
  );
  fs.writeFileSync(
    path.join(vendorDir, 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh-root', version: '0.2.3-alpha.2', packageManager: 'pnpm@11.28.5' }),
  );

  const forkCalls = [];
  const ok = assertHarnessCheckoutMatchesPin(root, vendorDir, {
    assertDesktopForksFn: (dir, version) => {
      forkCalls.push({ dir, version });
    },
  });
  assert.equal(ok.pin.npm, '0.2.3-alpha.2');
  assert.deepEqual(forkCalls, [{ dir: vendorDir, version: '0.2.3-alpha.2' }]);

  // Pin version mismatch fails loudly.
  fs.writeFileSync(
    path.join(vendorDir, 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh-root', version: '0.2.2-rc.1', packageManager: 'pnpm@11.28.5' }),
  );
  assert.throws(
    () => assertHarnessCheckoutMatchesPin(root, vendorDir, { assertDesktopForksFn: () => {} }),
    /0\.2\.2-rc\.1.*0\.2\.3-alpha\.2/,
  );

  // Desktop fork assertion failure blocks setup even when version matches.
  fs.writeFileSync(
    path.join(vendorDir, 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh-root', version: '0.2.3-alpha.2', packageManager: 'pnpm@11.28.5' }),
  );
  assert.throws(
    () => assertHarnessCheckoutMatchesPin(root, vendorDir, {
      assertDesktopForksFn: () => {
        throw new Error('ui-layout is missing desktop-marker');
      },
    }),
    /ui-layout is missing desktop-marker/,
  );
});

test('setup-harness parses packageManager and blocks mismatched pnpm major versions', (t) => {
  assert.deepEqual(parseHarnessPackageManager({ packageManager: 'pnpm@11.28.5' }), {
    name: 'pnpm',
    version: '11.28.5',
    major: 11,
    raw: 'pnpm@11.28.5',
  });
  assert.deepEqual(parseHarnessPackageManager({ packageManager: 'pnpm@11.28.5+sha512.abc' }), {
    name: 'pnpm',
    version: '11.28.5',
    major: 11,
    raw: 'pnpm@11.28.5+sha512.abc',
  });
  assert.throws(() => parseHarnessPackageManager({ packageManager: 'npm@10.9.9' }), /packageManager/);
  assert.throws(() => parseHarnessPackageManager({}), /packageManager/);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-pnpm-check-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const vendorDir = path.join(root, 'vendor', 'deepseek-harness');
  fs.mkdirSync(vendorDir, { recursive: true });
  fs.writeFileSync(
    path.join(vendorDir, 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh-root', version: '0.2.3-alpha.2', packageManager: 'pnpm@11.28.5' }),
  );

  const matched = assertHarnessPnpmVersion({
    vendorDir,
    pnpmBin: 'pnpm.mjs',
    probeVersion: () => '11.28.5\n',
  });
  assert.equal(matched.expectedMajor, 11);
  assert.equal(matched.actualMajor, 11);
  assert.equal(matched.actualVersion, '11.28.5');

  assert.throws(
    () => assertHarnessPnpmVersion({
      vendorDir,
      pnpmBin: 'pnpm.mjs',
      probeVersion: () => '12.19.0\n',
    }),
    /pnpm 主版本不一致.*12\.19\.0.*pnpm@11\.28\.5/,
  );
});

test('setup-harness installs and asserts runtime deps for dsh-usage-panel, dsh-im, and dsh-remote', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-plugin-deps-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const name of ['dsh-usage-panel', 'dsh-im', 'dsh-remote']) {
    const dir = path.join(root, 'vendor', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name }));
  }

  const installed = [];
  const asserted = [];
  const verifyFn = () => [];
  ensureVendoredPluginRuntimeDeps(root, {
    installPluginRuntimeDeps: (dir, opts) => installed.push({ name: path.basename(dir), opts }),
    assertVendoredPluginRuntimeDeps: (_res, name) => asserted.push(name),
    missingPluginRuntimeClosure: verifyFn,
  });

  assert.deepEqual(
    installed.map((entry) => entry.name),
    ['dsh-usage-panel', 'dsh-im', 'dsh-remote'],
  );
  assert.equal(installed[0].opts.skipIfComplete, true);
  assert.equal(installed[1].opts.skipIfComplete, false);
  assert.equal(installed[1].opts.verify, verifyFn);
  assert.equal(installed[2].opts.skipIfComplete, true);
  assert.deepEqual(asserted, ['dsh-im', 'dsh-remote']);
});

test('setup.mjs harnessReady returns false when vendor/dsh-remote runtime closure is incomplete', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-setup-ready-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const preload = path.join(root, 'src', 'main', 'preview-guest-preload.bundle.js');
  fs.mkdirSync(path.dirname(preload), { recursive: true });
  fs.writeFileSync(preload, '// preload\n');

  const baseOptions = {
    rootDir: root,
    harnessDir: path.join(root, 'vendor', 'deepseek-harness'),
    harnessInstallReasonFn: () => '',
    officialBuildReasonFn: async () => '',
    harnessHasGhosttyAssetsFn: () => true,
  };

  assert.equal(
    await harnessReady({
      ...baseOptions,
      missingPluginRuntimeClosureFn: (dir) => (path.basename(dir) === 'dsh-remote' ? ['ssh2'] : []),
    }),
    false,
  );
  assert.equal(
    await harnessReady({
      ...baseOptions,
      missingPluginRuntimeClosureFn: () => [],
    }),
    true,
  );
});
