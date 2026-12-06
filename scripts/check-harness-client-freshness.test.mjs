import test from 'node:test';
import assert from 'node:assert/strict';
import { utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import {
  BUILD_STAGES,
  buildStageCredentials,
  writeStageCredentials,
} from '../vendor/deepseek-harness/scripts/build-stage-credentials.mjs';
import {
  assertHarnessClientFreshness,
  checkHarnessClientFreshness,
  declaredClientOutputs,
} from './check-harness-client-freshness.mjs';
import { makeFixture } from './lib/fixture.mjs';

const require = createRequire(import.meta.url);
const {
  shouldCheckHarnessFreshness,
  stripGuardFlags,
} = require('./run-electron-builder.cjs');

test('declaredClientOutputs resolves ./client exports and falls back to main', () => {
  assert.deepEqual(
    declaredClientOutputs({ exports: { './client': { types: './lib/types/client.d.ts', default: './lib/client.js' } } }),
    ['./lib/client.js'],
  );
  assert.deepEqual(
    declaredClientOutputs({
      exports: { './client': { node: './lib/client.node.js', browser: './lib/client.browser.js', default: './lib/client.browser.js' } },
    }),
    ['./lib/client.browser.js', './lib/client.node.js'],
  );
  assert.deepEqual(declaredClientOutputs({ main: 'lib/index.js' }), ['lib/index.js']);
});

test('fallback mtime check passes when built outputs are newer than src files and ignores src-less packages', async (t) => {
  const root = makeFixture(t, {
    'vendor/deepseek-harness/packages/client/ui-chat/package.json': JSON.stringify({
      name: 'ui-chat',
      exports: { './client': { default: './lib/client.js' } },
    }),
    'vendor/deepseek-harness/packages/client/ui-chat/src/index.ts': 'export const x = 1;\n',
    'vendor/deepseek-harness/packages/client/ui-chat/lib/client.js': 'console.log(1);\n',
    'vendor/deepseek-harness/packages/client/ui-codex-sidebar/package.json': JSON.stringify({
      name: 'ui-codex-sidebar',
      exports: { './client': { default: './lib/client.js' } },
    }),
  });
  const srcFile = join(root, 'vendor/deepseek-harness/packages/client/ui-chat/src/index.ts');
  const outFile = join(root, 'vendor/deepseek-harness/packages/client/ui-chat/lib/client.js');
  utimesSync(srcFile, 1_700_000_000, 1_700_000_000);
  utimesSync(outFile, 1_700_000_100, 1_700_000_100);

  assert.deepEqual(await checkHarnessClientFreshness(root), []);
  await assert.doesNotReject(assertHarnessClientFreshness(root));
});

test('fallback mtime check fails closed on missing or stale built client artifacts', async (t) => {
  const root = makeFixture(t, {
    'vendor/deepseek-harness/packages/client/ui-theme/package.json': JSON.stringify({
      name: 'ui-theme',
      exports: { './client': { default: './lib/client.js' } },
    }),
    'vendor/deepseek-harness/packages/client/ui-theme/src/theme.ts': 'export const v = 2;\n',
    'vendor/deepseek-harness/packages/client/ui-theme/lib/client.js': 'stale\n',
    'vendor/deepseek-harness/packages/client/ui-missing/package.json': JSON.stringify({
      name: 'ui-missing',
      exports: { './client': { default: './lib/client.js' } },
    }),
    'vendor/deepseek-harness/packages/client/ui-missing/src/index.ts': 'export const y = 1;\n',
  });
  const srcFile = join(root, 'vendor/deepseek-harness/packages/client/ui-theme/src/theme.ts');
  const outFile = join(root, 'vendor/deepseek-harness/packages/client/ui-theme/lib/client.js');
  utimesSync(outFile, 1_700_000_000, 1_700_000_000);
  utimesSync(srcFile, 1_700_000_200, 1_700_000_200);

  const problems = await checkHarnessClientFreshness(root);
  assert.equal(problems.length, 2);
  assert.match(problems.join('\n'), /ui-theme\/lib\/client\.js: stale built artifact/);
  assert.match(problems.join('\n'), /ui-missing\/lib\/client\.js: missing built Harness client artifact/);
  await assert.rejects(assertHarnessClientFreshness(root), /npm run setup:harness/);
});

test('CI cache restore with newer src mtime passes via content-digest credentials and fails when src content drifts', async (t) => {
  const commit = 'abcdef1';
  const version = '0.9.9-test';
  const environment = {
    DSH_CLIENT_BUILD_PROFILE: 'official',
    DSH_CLIENT_TITLE: 'Wisle',
    DSH_CLIENT_COMMIT_HASH: commit,
    DSH_CLIENT_VERSION: version,
  };
  const root = makeFixture(t, {
    'vendor/deepseek-harness/package.json': JSON.stringify({ name: 'deepseek-harness', version }),
    'vendor/deepseek-harness/packages/client/ui-chat/package.json': JSON.stringify({
      name: 'ui-chat',
      main: 'lib/index.js',
      exports: { './client': { default: './lib/client.js' } },
    }),
    'vendor/deepseek-harness/packages/client/ui-chat/src/index.ts': 'export const msg = "v1";\n',
    'vendor/deepseek-harness/packages/client/ui-chat/lib/index.js': 'export const host = "v1";\n',
    'vendor/deepseek-harness/packages/client/ui-chat/lib/client.js': 'export const built = "v1";\n',
    'vendor/deepseek-harness/apps/web/dist/index.html': '<!doctype html><html></html>\n',
    'vendor/deepseek-harness/.dsh-build/client-build-environment.json': JSON.stringify({ environment }),
  });
  const harnessDir = join(root, 'vendor/deepseek-harness');
  const srcFile = join(harnessDir, 'packages/client/ui-chat/src/index.ts');
  const outFile = join(harnessDir, 'packages/client/ui-chat/lib/client.js');

  const creds = await buildStageCredentials(harnessDir, environment, BUILD_STAGES);
  await writeStageCredentials(harnessDir, creds);

  // Simulate actions/checkout resetting src/ mtime newer than cache-restored lib/client.js
  // without changing file contents.
  utimesSync(outFile, 1_700_000_000, 1_700_000_000);
  utimesSync(srcFile, 1_700_000_500, 1_700_000_500);

  const prevCommit = process.env.DSH_CLIENT_COMMIT_HASH;
  process.env.DSH_CLIENT_COMMIT_HASH = commit;
  t.after(() => {
    if (prevCommit === undefined) delete process.env.DSH_CLIENT_COMMIT_HASH;
    else process.env.DSH_CLIENT_COMMIT_HASH = prevCommit;
  });

  assert.deepEqual(await checkHarnessClientFreshness(root), []);
  await assert.doesNotReject(assertHarnessClientFreshness(root));

  // Mutating src/ content invalidates the stage content digest -> must fail closed.
  writeFileSync(srcFile, 'export const msg = "v2-drifted";\n', 'utf8');
  const drifted = await checkHarnessClientFreshness(root);
  assert.equal(drifted.length, 1);
  assert.match(drifted[0], /build stages are stale:.*client/);
  await assert.rejects(assertHarnessClientFreshness(root), /npm run setup:harness/);
});

test('CI partial-stage rebuild (client/web rebuilt with cached host omitted from credentials) passes and still catches web/client drift', async (t) => {
  const commit = '4b399c3';
  const version = '0.9.9-test';
  const environment = {
    DSH_CLIENT_BUILD_PROFILE: 'official',
    DSH_CLIENT_TITLE: 'Wisle',
    DSH_CLIENT_COMMIT_HASH: commit,
    DSH_CLIENT_VERSION: version,
  };
  const root = makeFixture(t, {
    'vendor/deepseek-harness/package.json': JSON.stringify({ name: 'deepseek-harness', version }),
    'vendor/deepseek-harness/packages/client/ui-chat/package.json': JSON.stringify({
      name: 'ui-chat',
      main: 'lib/index.js',
      exports: { './client': { default: './lib/client.js' } },
    }),
    'vendor/deepseek-harness/packages/client/ui-chat/src/index.ts': 'export const msg = "v1";\n',
    'vendor/deepseek-harness/packages/client/ui-chat/lib/index.js': 'export const host = "v1";\n',
    'vendor/deepseek-harness/packages/client/ui-chat/lib/client.js': 'export const built = "v1";\n',
    'vendor/deepseek-harness/apps/web/dist/index.html': '<!doctype html><html></html>\n',
    'vendor/deepseek-harness/.dsh-build/client-build-environment.json': JSON.stringify({ environment }),
  });
  const harnessDir = join(root, 'vendor/deepseek-harness');
  const srcFile = join(harnessDir, 'packages/client/ui-chat/src/index.ts');
  const outFile = join(harnessDir, 'packages/client/ui-chat/lib/client.js');
  const webDist = join(harnessDir, 'apps/web/dist/index.html');

  // Reproduce upstream build.ts writing only ['client', 'web'] credentials when cached host was omitted.
  const partialCreds = await buildStageCredentials(harnessDir, environment, ['client', 'web']);
  assert.equal(partialCreds.stages.host, undefined);
  await writeStageCredentials(harnessDir, partialCreds);

  utimesSync(outFile, 1_700_000_000, 1_700_000_000);
  utimesSync(srcFile, 1_700_000_500, 1_700_000_500);

  const prevCommit = process.env.DSH_CLIENT_COMMIT_HASH;
  process.env.DSH_CLIENT_COMMIT_HASH = commit;
  t.after(() => {
    if (prevCommit === undefined) delete process.env.DSH_CLIENT_COMMIT_HASH;
    else process.env.DSH_CLIENT_COMMIT_HASH = prevCommit;
  });

  assert.deepEqual(await checkHarnessClientFreshness(root), []);

  // Drift in web dist must still fail closed.
  writeFileSync(webDist, '<!doctype html><html>drifted</html>\n', 'utf8');
  const webDrifted = await checkHarnessClientFreshness(root);
  assert.equal(webDrifted.length, 1);
  assert.match(webDrifted[0], /build stages are stale: web/);
});

test('run-electron-builder enforces freshness for desktop packaging and skips only for launcher or --skip-freshness', () => {
  assert.equal(shouldCheckHarnessFreshness(['--mac', '--publish', 'never']), true);
  assert.equal(shouldCheckHarnessFreshness(['--win', '--publish', 'never']), true);
  assert.equal(shouldCheckHarnessFreshness(['--dir', '-c', 'electron-builder.launcher.yml']), false);
  assert.equal(shouldCheckHarnessFreshness(['--config=electron-builder.launcher.yml']), false);
  assert.equal(shouldCheckHarnessFreshness(['--mac', '--skip-freshness']), false);
  assert.deepEqual(stripGuardFlags(['--mac', '--skip-freshness', '--publish', 'never']), ['--mac', '--publish', 'never']);
});
