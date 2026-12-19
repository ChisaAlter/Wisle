import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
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
  declaredHostOutputs,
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

test('declaredHostOutputs resolves exports["."] and main under lib/', () => {
  assert.deepEqual(
    declaredHostOutputs({ exports: { '.': { types: './lib/types/index.d.ts', default: './lib/index.js' } } }),
    ['./lib/index.js'],
  );
  assert.deepEqual(declaredHostOutputs({ main: 'lib/index.js' }), ['lib/index.js']);
  assert.deepEqual(declaredHostOutputs({ exports: { './client': { default: './lib/client.js' } } }), []);
});

test('fallback mtime check fails closed on stale or missing host package artifacts', async (t) => {
  const root = makeFixture(t, {
    'vendor/deepseek-harness/packages/client/ui-chat/package.json': JSON.stringify({
      name: 'ui-chat',
      exports: { './client': { default: './lib/client.js' } },
    }),
    'vendor/deepseek-harness/packages/client/ui-chat/src/index.ts': 'export const c = 1;\n',
    'vendor/deepseek-harness/packages/client/ui-chat/lib/client.js': 'console.log(1);\n',
    'vendor/deepseek-harness/packages/subagent/subagent/package.json': JSON.stringify({
      name: '@deepseek-ai/dsh-subagent',
      exports: { '.': { types: './lib/types/index.d.ts', default: './lib/index.js' } },
    }),
    'vendor/deepseek-harness/packages/subagent/subagent/src/index.ts': 'export const host = 2;\n',
    'vendor/deepseek-harness/packages/subagent/subagent/lib/index.js': 'export const host = 1;\n',
    'vendor/deepseek-harness/apps/cli/package.json': JSON.stringify({
      name: '@deepseek-ai/dsh-cli',
      main: 'lib/index.js',
    }),
    'vendor/deepseek-harness/apps/cli/src/index.ts': 'export const cli = 1;\n',
  });
  utimesSync(join(root, 'vendor/deepseek-harness/packages/client/ui-chat/src/index.ts'), 1_700_000_000, 1_700_000_000);
  utimesSync(join(root, 'vendor/deepseek-harness/packages/client/ui-chat/lib/client.js'), 1_700_000_100, 1_700_000_100);
  utimesSync(join(root, 'vendor/deepseek-harness/packages/subagent/subagent/lib/index.js'), 1_700_000_000, 1_700_000_000);
  utimesSync(join(root, 'vendor/deepseek-harness/packages/subagent/subagent/src/index.ts'), 1_700_000_200, 1_700_000_200);

  const problems = await checkHarnessClientFreshness(root);
  assert.equal(problems.length, 2);
  assert.match(problems.join('\n'), /subagent\/lib\/index\.js: stale built artifact/);
  assert.match(problems.join('\n'), /apps\/cli\/lib\/index\.js: missing built Harness host artifact/);
});

test('partial client/web rebuild preserves stages.host when client declarations emit into packages/client/*/lib, while missing or stale host fails closed', async (t) => {
  const commitV1 = '4b399c3';
  const commitV2 = '9e881a2';
  const version = '0.9.9-test';
  const envV1 = {
    DSH_CLIENT_BUILD_PROFILE: 'official',
    DSH_CLIENT_TITLE: 'Wisle',
    DSH_CLIENT_COMMIT_HASH: commitV1,
    DSH_CLIENT_VERSION: version,
  };
  const envV2 = { ...envV1, DSH_CLIENT_COMMIT_HASH: commitV2 };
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
    'vendor/deepseek-harness/packages/client/ui-chat/lib/types/client.d.ts': 'export declare const msg: string;\n',
    'vendor/deepseek-harness/packages/client/ui-chat/lib/tsconfig.client.tsbuildinfo': '{"version":"1"}\n',
    'vendor/deepseek-harness/packages/subagent/subagent/src/index.ts': 'export const sub = "v1";\n',
    'vendor/deepseek-harness/packages/subagent/subagent/lib/index.js': 'export const sub = "v1";\n',
    'vendor/deepseek-harness/apps/web/dist/index.html': '<!doctype html><html></html>\n',
    'vendor/deepseek-harness/.dsh-build/client-build-environment.json': JSON.stringify({ environment: envV1 }),
  });
  const harnessDir = join(root, 'vendor/deepseek-harness');
  const prevCommit = process.env.DSH_CLIENT_COMMIT_HASH;
  process.env.DSH_CLIENT_COMMIT_HASH = commitV1;
  t.after(() => {
    if (prevCommit === undefined) delete process.env.DSH_CLIENT_COMMIT_HASH;
    else process.env.DSH_CLIENT_COMMIT_HASH = prevCommit;
  });

  // 1. Missing stages.host in credentials MUST fail closed.
  const missingHostCreds = await buildStageCredentials(harnessDir, envV1, ['client', 'web']);
  assert.equal(missingHostCreds.stages.host, undefined);
  await writeStageCredentials(harnessDir, missingHostCreds);
  const missingHostProblems = await checkHarnessClientFreshness(root);
  assert.equal(missingHostProblems.length, 1);
  assert.match(missingHostProblems[0], /build stages are stale: host/);

  // 2. Full build followed by partial ['client', 'web'] rebuild (mutating client .d.ts / tsbuildinfo / client.js)
  // MUST preserve stages.host and pass freshness checks.
  const fullCreds = await buildStageCredentials(harnessDir, envV1, BUILD_STAGES);
  assert.ok(fullCreds.stages.host);
  await writeStageCredentials(harnessDir, fullCreds);

  process.env.DSH_CLIENT_COMMIT_HASH = commitV2;
  writeFileSync(
    join(harnessDir, '.dsh-build/client-build-environment.json'),
    JSON.stringify({ environment: envV2 }),
    'utf8',
  );
  writeFileSync(join(harnessDir, 'packages/client/ui-chat/lib/client.js'), 'export const built = "v2";\n', 'utf8');
  writeFileSync(join(harnessDir, 'packages/client/ui-chat/lib/types/client.d.ts'), 'export declare const msg: "v2";\n', 'utf8');
  writeFileSync(join(harnessDir, 'packages/client/ui-chat/lib/tsconfig.client.tsbuildinfo'), '{"version":"2"}\n', 'utf8');
  const partialAfterFull = await buildStageCredentials(harnessDir, envV2, ['client', 'web'], fullCreds);
  assert.ok(partialAfterFull.stages.host, 'stages.host should be preserved across client/web rebuild');
  await writeStageCredentials(harnessDir, partialAfterFull);
  assert.deepEqual(await checkHarnessClientFreshness(root), []);

  // 3. Host source drift MUST fail closed with host reported stale.
  writeFileSync(join(harnessDir, 'packages/subagent/subagent/src/index.ts'), 'export const sub = "v2-drifted";\n', 'utf8');
  const hostDrifted = await checkHarnessClientFreshness(root);
  assert.equal(hostDrifted.length, 1);
  assert.match(hostDrifted[0], /build stages are stale:.*host/);
});

test('partial client/web rebuild preserves stages.host when client-phase modules/lib/index.js embeds a new commit hash', async (t) => {
  const commitV1 = '4b399c3';
  const commitV2 = '9e881a2';
  const version = '0.9.9-test';
  const envV1 = {
    DSH_CLIENT_BUILD_PROFILE: 'official',
    DSH_CLIENT_TITLE: 'Wisle',
    DSH_CLIENT_COMMIT_HASH: commitV1,
    DSH_CLIENT_VERSION: version,
  };
  const envV2 = { ...envV1, DSH_CLIENT_COMMIT_HASH: commitV2 };
  const root = makeFixture(t, {
    'vendor/deepseek-harness/package.json': JSON.stringify({ name: 'deepseek-harness', version }),
    'vendor/deepseek-harness/packages/client/modules/package.json': JSON.stringify({
      name: '@deepseek-ai/dsh-client-modules',
      main: 'lib/index.js',
      exports: { './client': { default: './lib/client.js' } },
    }),
    'vendor/deepseek-harness/packages/client/modules/tsdown.config.ts':
      "import { clientBundle } from '../tsdown.client.ts'\nexport default clientBundle(import.meta.dirname, ['lib/types/index.js'])\n",
    'vendor/deepseek-harness/packages/client/modules/src/index.ts': 'export const commit = process.env.DSH_CLIENT_COMMIT_HASH;\n',
    'vendor/deepseek-harness/packages/client/modules/lib/index.js': `export const commit = "${commitV1}";\n`,
    'vendor/deepseek-harness/packages/client/modules/lib/client.js': `export const client = "${commitV1}";\n`,
    'vendor/deepseek-harness/packages/client/modules/lib/tsconfig.tsbuildinfo': '{"v":1}\n',
    'vendor/deepseek-harness/packages/client/file-upload/tsdown.config.ts':
      "import { clientBundle } from '../tsdown.client.ts'\nexport default clientBundle(import.meta.dirname, ['lib/types/index.js'])\n",
    'vendor/deepseek-harness/packages/client/file-upload/lib/index.js': 'export const upload = 1;\n',
    'vendor/deepseek-harness/packages/client/file-upload/lib/typert.host.js': 'export const typert = 1;\n',
    'vendor/deepseek-harness/packages/client/file-upload/lib/tsconfig.host.tsbuildinfo': '{"host":1}\n',
    'vendor/deepseek-harness/packages/client/ui-brand-official/lib/assets/logo.png': 'png-v1',
    'vendor/deepseek-harness/packages/subagent/subagent/src/index.ts': 'export const sub = "v1";\n',
    'vendor/deepseek-harness/packages/subagent/subagent/lib/index.js': 'export const sub = "v1";\n',
    'vendor/deepseek-harness/apps/web/dist/index.html': '<!doctype html><html></html>\n',
    'vendor/deepseek-harness/.dsh-build/client-build-environment.json': JSON.stringify({ environment: envV1 }),
  });
  const harnessDir = join(root, 'vendor/deepseek-harness');
  const prevCommit = process.env.DSH_CLIENT_COMMIT_HASH;
  process.env.DSH_CLIENT_COMMIT_HASH = commitV1;
  t.after(() => {
    if (prevCommit === undefined) delete process.env.DSH_CLIENT_COMMIT_HASH;
    else process.env.DSH_CLIENT_COMMIT_HASH = prevCommit;
  });

  const fullCreds = await buildStageCredentials(harnessDir, envV1, BUILD_STAGES);
  await writeStageCredentials(harnessDir, fullCreds);
  assert.deepEqual(await checkHarnessClientFreshness(root), []);

  // Simulate CI cache restore (newer src mtime) + partial ['client', 'web'] rebuild for commitV2.
  process.env.DSH_CLIENT_COMMIT_HASH = commitV2;
  utimesSync(join(harnessDir, 'packages/client/modules/src/index.ts'), 1_800_000_000, 1_800_000_000);
  writeFileSync(
    join(harnessDir, '.dsh-build/client-build-environment.json'),
    JSON.stringify({ environment: envV2 }),
    'utf8',
  );
  writeFileSync(join(harnessDir, 'packages/client/modules/lib/index.js'), `export const commit = "${commitV2}";\n`, 'utf8');
  writeFileSync(join(harnessDir, 'packages/client/modules/lib/client.js'), `export const client = "${commitV2}";\n`, 'utf8');
  writeFileSync(join(harnessDir, 'packages/client/modules/lib/tsconfig.tsbuildinfo'), '{"v":2}\n', 'utf8');
  writeFileSync(join(harnessDir, 'packages/client/file-upload/lib/index.js'), 'export const upload = 2;\n', 'utf8');
  writeFileSync(join(harnessDir, 'packages/client/ui-brand-official/lib/assets/logo.png'), 'png-v2', 'utf8');

  const partialCreds = await buildStageCredentials(harnessDir, envV2, ['client', 'web'], fullCreds);
  assert.ok(partialCreds.stages.host, 'stages.host must be preserved across partial client/web rebuild');
  await writeStageCredentials(harnessDir, partialCreds);
  assert.deepEqual(await checkHarnessClientFreshness(root), []);

  // Tampering with client-phase modules/lib/index.js must fail closed on client.
  writeFileSync(join(harnessDir, 'packages/client/modules/lib/index.js'), 'export const commit = "tampered";\n', 'utf8');
  const clientTampered = await checkHarnessClientFreshness(root);
  assert.equal(clientTampered.length, 1);
  assert.match(clientTampered[0], /build stages are stale: client/);
  writeFileSync(join(harnessDir, 'packages/client/modules/lib/index.js'), `export const commit = "${commitV2}";\n`, 'utf8');

  // Tampering with Host Typert output must fail closed on host.
  writeFileSync(join(harnessDir, 'packages/client/file-upload/lib/typert.host.js'), 'export const typert = 999;\n', 'utf8');
  const hostTampered = await checkHarnessClientFreshness(root);
  assert.equal(hostTampered.length, 1);
  assert.match(hostTampered[0], /build stages are stale: host/);
});

test('stage credentials ignore native .build scratch directories in cua-macos and cua-windows while tracking real native inputs and binaries', async (t) => {
  const commit = '4b399c3';
  const version = '0.9.9-test';
  const env = {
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
    'vendor/deepseek-harness/packages/computer-use/cua-macos/package.json': JSON.stringify({
      name: '@deepseek-ai/dsh-cua-macos',
      main: 'lib/index.js',
    }),
    'vendor/deepseek-harness/packages/computer-use/cua-macos/src/index.ts': 'export const macos = 1;\n',
    'vendor/deepseek-harness/packages/computer-use/cua-macos/lib/index.js': 'export const macos = 1;\n',
    'vendor/deepseek-harness/packages/computer-use/cua-macos/native/Sources/Main.swift': 'print("v1")\n',
    'vendor/deepseek-harness/packages/computer-use/cua-macos/native/bin/dsh-cua-native': 'bin-v1',
    'vendor/deepseek-harness/packages/computer-use/cua-windows/package.json': JSON.stringify({
      name: '@deepseek-ai/dsh-cua-windows',
      main: 'lib/index.js',
    }),
    'vendor/deepseek-harness/packages/computer-use/cua-windows/src/index.ts': 'export const win = 1;\n',
    'vendor/deepseek-harness/packages/computer-use/cua-windows/lib/index.js': 'export const win = 1;\n',
    'vendor/deepseek-harness/packages/computer-use/cua-windows/native/entry/Program.cs': 'class P {}\n',
    'vendor/deepseek-harness/packages/computer-use/cua-windows/native/bin/dsh-cua-windows.exe': 'exe-v1',
    'vendor/deepseek-harness/apps/web/dist/index.html': '<!doctype html><html></html>\n',
    'vendor/deepseek-harness/.dsh-build/client-build-environment.json': JSON.stringify({ environment: env }),
  });
  const harnessDir = join(root, 'vendor/deepseek-harness');
  const prevCommit = process.env.DSH_CLIENT_COMMIT_HASH;
  process.env.DSH_CLIENT_COMMIT_HASH = commit;
  t.after(() => {
    if (prevCommit === undefined) delete process.env.DSH_CLIENT_COMMIT_HASH;
    else process.env.DSH_CLIENT_COMMIT_HASH = prevCommit;
  });

  const creds = await buildStageCredentials(harnessDir, env, BUILD_STAGES);
  await writeStageCredentials(harnessDir, creds);
  assert.deepEqual(await checkHarnessClientFreshness(root), []);

  // SwiftPM / native scratch writes into cua-macos/native/.build and cua-windows/native/.build
  // (e.g. triggered during macOS plugin/native tests) must NOT invalidate any build stage.
  const macBuildDir = join(harnessDir, 'packages/computer-use/cua-macos/native/.build/arm64-apple-macosx/release');
  const winBuildDir = join(harnessDir, 'packages/computer-use/cua-windows/native/.build/x64/Release');
  mkdirSync(macBuildDir, { recursive: true });
  mkdirSync(winBuildDir, { recursive: true });
  writeFileSync(join(macBuildDir, 'dsh-cua-native.o'), 'swift-obj-v1');
  writeFileSync(join(winBuildDir, 'helper.obj'), 'msvc-obj-v1');
  assert.deepEqual(await checkHarnessClientFreshness(root), []);

  writeFileSync(join(macBuildDir, 'dsh-cua-native.o'), 'swift-obj-v2-mutated');
  writeFileSync(join(winBuildDir, 'helper.obj'), 'msvc-obj-v2-mutated');
  assert.deepEqual(await checkHarnessClientFreshness(root), []);

  // Real native source or compiled JS host outputs must still fail closed,
  // while on-demand generated native/bin outputs remain ignored as generated artifacts.
  const swiftSrc = join(harnessDir, 'packages/computer-use/cua-macos/native/Sources/Main.swift');
  writeFileSync(swiftSrc, 'print("v2-drifted")\n', 'utf8');
  const srcDrift = await checkHarnessClientFreshness(root);
  assert.equal(srcDrift.length, 1);
  assert.match(srcDrift[0], /build stages are stale:.*host/);
  writeFileSync(swiftSrc, 'print("v1")\n', 'utf8');
  assert.deepEqual(await checkHarnessClientFreshness(root), []);

  const nativeBin = join(harnessDir, 'packages/computer-use/cua-macos/native/bin/dsh-cua-native');
  writeFileSync(nativeBin, 'bin-rebuilt');
  assert.deepEqual(await checkHarnessClientFreshness(root), []);

  const hostLib = join(harnessDir, 'packages/computer-use/cua-macos/lib/index.js');
  writeFileSync(hostLib, 'export const macos = 999;\n', 'utf8');
  const libDrift = await checkHarnessClientFreshness(root);
  assert.equal(libDrift.length, 1);
  assert.match(libDrift[0], /build stages are stale:.*host/);
});

test('run-electron-builder enforces freshness for desktop packaging and skips only for launcher or --skip-freshness', () => {
  assert.equal(shouldCheckHarnessFreshness(['--mac', '--publish', 'never']), true);
  assert.equal(shouldCheckHarnessFreshness(['--win', '--publish', 'never']), true);
  assert.equal(shouldCheckHarnessFreshness(['--dir', '-c', 'electron-builder.launcher.yml']), false);
  assert.equal(shouldCheckHarnessFreshness(['--config=electron-builder.launcher.yml']), false);
  assert.equal(shouldCheckHarnessFreshness(['--mac', '--skip-freshness']), false);
  assert.deepEqual(stripGuardFlags(['--mac', '--skip-freshness', '--publish', 'never']), ['--mac', '--publish', 'never']);
});
