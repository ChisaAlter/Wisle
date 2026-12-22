'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  isHarnessRootReady,
  resolveHarnessPeerDirectories,
  stageDesktopPluginRuntime,
  stageDesktopPluginRuntimeAsync,
  applyPreparedPluginOverlays,
} = require('./desktop-plugin-runtime');
const { STAGE_STAMP_FILENAME } = require('./desktop-plugin-stamp');

function makeHarnessFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dshd-peer-cache-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cliDir = path.join(root, 'apps', 'cli');
  fs.mkdirSync(cliDir, { recursive: true });
  fs.writeFileSync(path.join(cliDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh' }), 'utf8');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'harness-root' }), 'utf8');

  const writePkg = (dir, name, main = 'lib/index.js') => {
    fs.mkdirSync(path.join(dir, path.dirname(main)), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, main }), 'utf8');
    fs.writeFileSync(path.join(dir, main), 'export const ok = true;\n', 'utf8');
    return dir;
  };

  const baseDir = writePkg(path.join(cliDir, 'node_modules', '@deepseek-ai', 'dsh-base'), '@deepseek-ai/dsh-base');
  const storageDir = writePkg(path.join(baseDir, 'node_modules', '@deepseek-ai', 'dsh-storage-domain'), '@deepseek-ai/dsh-storage-domain');
  const zodDir = writePkg(path.join(storageDir, 'node_modules', 'zod'), 'zod', 'index.js');
  const yamlDir = writePkg(path.join(root, 'node_modules', 'yaml'), 'yaml', 'index.js');
  return { root, cliDir, baseDir, storageDir, zodDir, yamlDir };
}

test('resolveHarnessPeerDirectories caches per canonicalRoot without repeating readdirSync or readFileSync', (t) => {
  const f = makeHarnessFixture(t);
  const manifest = { peerDependencies: { '@deepseek-ai/dsh-storage-domain': '*', zod: '*', yaml: '*' } };
  const first = resolveHarnessPeerDirectories(f.root, manifest, { label: 'Cache' });
  assert.equal(first.get('@deepseek-ai/dsh-storage-domain'), fs.realpathSync.native(f.storageDir));
  assert.equal(first.get('zod'), fs.realpathSync.native(f.zodDir));
  assert.equal(first.get('yaml'), fs.realpathSync.native(f.yamlDir));

  let readdirs = 0;
  let reads = 0;
  t.mock.method(fs, 'readdirSync', (...args) => { readdirs += 1; return fs.readdirSync.mock.original(...args); });
  t.mock.method(fs, 'readFileSync', (...args) => { reads += 1; return fs.readFileSync.mock.original(...args); });

  const second = resolveHarnessPeerDirectories(f.root, manifest, { label: 'Cache' });
  assert.deepEqual([...second.entries()], [...first.entries()]);
  assert.equal(readdirs, 0, 'cache hit must not rescan node_modules');
  assert.equal(reads, 0, 'cache hit must not reread peer package.json files');

  const subset = resolveHarnessPeerDirectories(f.root, { peerDependencies: { yaml: '*' } }, { label: 'Cache' });
  assert.equal(subset.get('yaml'), fs.realpathSync.native(f.yamlDir));
  assert.equal(readdirs, 0);
  assert.equal(reads, 0);
});

test('resolveHarnessPeerDirectories invalidates cache on deleted entry, edited peer manifest, and enforces viaPeer isolation', (t) => {
  const f = makeHarnessFixture(t);
  const fullManifest = { peerDependencies: { '@deepseek-ai/dsh-storage-domain': '*', zod: '*' } };
  resolveHarnessPeerDirectories(f.root, fullManifest, { label: 'Project' });

  assert.throws(
    () => resolveHarnessPeerDirectories(f.root, { peerDependencies: { zod: '*' } }, { label: 'Project' }),
    /Project peers unavailable: zod/,
  );

  const entry = path.join(f.storageDir, 'lib', 'index.js');
  fs.unlinkSync(entry);
  assert.throws(
    () => resolveHarnessPeerDirectories(f.root, fullManifest, { label: 'Project' }),
    /Project peer @deepseek-ai\/dsh-storage-domain has missing runtime entries: lib\/index\.js/,
  );

  fs.writeFileSync(entry, 'export const ok = true;\n', 'utf8');
  const recovered = resolveHarnessPeerDirectories(f.root, fullManifest, { label: 'Project' });
  assert.equal(recovered.get('zod'), fs.realpathSync.native(f.zodDir));

  fs.writeFileSync(
    path.join(f.storageDir, 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh-storage-domain', main: 'lib/missing.js' }),
    'utf8',
  );
  assert.throws(
    () => resolveHarnessPeerDirectories(f.root, fullManifest, { label: 'Project' }),
    /Project peer @deepseek-ai\/dsh-storage-domain has missing runtime entries: lib\/missing\.js/,
  );

  assert.throws(
    () => resolveHarnessPeerDirectories(path.join(f.root, 'missing-root'), fullManifest, { label: 'Project' }),
    /Project peers unavailable: missing Harness root\./,
  );
});

test('stageDesktopPluginRuntimeAsync serializes concurrent calls targeting the same runtimeDir and releases lock on error', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dshd-stage-lock-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const makePluginSource = (name, libFile) => {
    const dir = path.join(root, name);
    fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
    const manifest = { name: 'demo-plugin', version: '1.0.0', main: `lib/${libFile}` };
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest), 'utf8');
    fs.writeFileSync(path.join(dir, 'lib', libFile), `export const id = ${JSON.stringify(name)};\n`, 'utf8');
    return { dir, manifest };
  };

  const srcA = makePluginSource('src-a', 'a.js');
  const srcB = makePluginSource('src-b', 'b.js');
  const profileDir = path.join(root, 'profile');

  let markFirstCopyStarted;
  let releaseFirstCopy;
  const firstCopyStarted = new Promise((resolve) => { markFirstCopyStarted = resolve; });
  const firstCopyGate = new Promise((resolve) => { releaseFirstCopy = resolve; });
  const copyLog = [];
  let failNextA = false;

  const originalCopyFile = fs.promises.copyFile;
  t.mock.method(fs.promises, 'copyFile', async (src, dst, ...rest) => {
    const tag = src.startsWith(srcA.dir) ? `A:${path.basename(src)}` : `B:${path.basename(src)}`;
    copyLog.push(tag);
    if (tag === 'A:package.json') {
      markFirstCopyStarted();
      await firstCopyGate;
      if (failNextA) throw new Error('simulated copy failure');
    }
    return originalCopyFile.call(fs.promises, src, dst, ...rest);
  });

  const stageA = stageDesktopPluginRuntimeAsync({
    packageName: 'demo-plugin',
    sourceDir: srcA.dir,
    profileDir,
    manifest: srcA.manifest,
    entries: ['package.json', 'lib'],
    linkPeers: false,
  });
  await firstCopyStarted;

  const stageB = stageDesktopPluginRuntimeAsync({
    packageName: 'demo-plugin',
    sourceDir: srcB.dir,
    profileDir,
    manifest: srcB.manifest,
    entries: ['package.json', 'lib'],
    linkPeers: false,
  });

  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(copyLog.some((tag) => tag.startsWith('B:')), false, 'second concurrent stage must wait for the first to finish');

  releaseFirstCopy();
  const [resA, resB] = await Promise.all([stageA, stageB]);
  assert.equal(resA.runtimeDir, resB.runtimeDir);
  const lastA = copyLog.findLastIndex((tag) => tag.startsWith('A:'));
  const firstB = copyLog.findIndex((tag) => tag.startsWith('B:'));
  assert.ok(lastA >= 0 && firstB > lastA, `expected serialized copy order, got ${JSON.stringify(copyLog)}`);
  assert.equal(fs.existsSync(path.join(resB.runtimeDir, 'lib', 'b.js')), true);
  assert.equal(fs.existsSync(path.join(resB.runtimeDir, 'lib', 'a.js')), false);

  failNextA = true;
  await assert.rejects(
    stageDesktopPluginRuntimeAsync({
      packageName: 'demo-plugin',
      sourceDir: srcA.dir,
      profileDir,
      manifest: srcA.manifest,
      entries: ['package.json', 'lib'],
      linkPeers: false,
    }),
    /simulated copy failure/,
  );
  failNextA = false;
  const recovered = await stageDesktopPluginRuntimeAsync({
    packageName: 'demo-plugin',
    sourceDir: srcB.dir,
    profileDir,
    manifest: srcB.manifest,
    entries: ['package.json', 'lib'],
    linkPeers: false,
  });
  assert.equal(fs.existsSync(path.join(recovered.runtimeDir, 'lib', 'b.js')), true);
});

test('stageDesktopPluginRuntimeAsync packaged stamp hit skips copyRuntimeAsync and readdir/copyFile', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dshd-stage-stamp-pkg-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const resourcesPath = path.join(root, 'resources');
  const sourceDir = path.join(resourcesPath, 'vendor', 'demo-plugin');
  const sharedDir = path.join(resourcesPath, 'vendor', 'dsh-shared');
  const profileDir = path.join(root, 'profile');
  fs.mkdirSync(path.join(sourceDir, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(sourceDir, 'client'), { recursive: true });
  fs.mkdirSync(path.join(sharedDir, 'lib'), { recursive: true });
  const manifest = { name: 'demo-plugin', version: '1.0.0', main: 'lib/index.js' };
  fs.writeFileSync(path.join(sourceDir, 'package.json'), JSON.stringify(manifest), 'utf8');
  fs.writeFileSync(path.join(sourceDir, 'lib', 'index.js'), 'export const v = 1;\n', 'utf8');
  fs.writeFileSync(path.join(sourceDir, 'client', 'client.js'), 'export {};\n', 'utf8');
  fs.writeFileSync(path.join(sharedDir, 'package.json'), JSON.stringify({ name: 'dsh-shared' }), 'utf8');

  const packagedRuntime = { isPackaged: true, appVersion: '1.2.3', resourcesPath };
  const opts = {
    packageName: 'demo-plugin',
    sourceDir,
    profileDir,
    manifest,
    entries: ['package.json', 'lib'],
    linkedEntries: ['client'],
    linkPeers: false,
    packagedRuntime,
  };

  const first = await stageDesktopPluginRuntimeAsync(opts);
  const stampFile = path.join(first.owned, STAGE_STAMP_FILENAME);
  assert.equal(fs.existsSync(stampFile), true);

  let readdirs = 0;
  let copies = 0;
  const origReaddir = fs.promises.readdir;
  const origCopyFile = fs.promises.copyFile;
  t.mock.method(fs.promises, 'readdir', (...args) => { readdirs += 1; return origReaddir.apply(fs.promises, args); });
  t.mock.method(fs.promises, 'copyFile', (...args) => { copies += 1; return origCopyFile.apply(fs.promises, args); });

  const second = await stageDesktopPluginRuntimeAsync(opts);
  assert.equal(second.runtimeDir, first.runtimeDir);
  assert.equal(readdirs, 0, 'packaged stamp hit must skip directory tree readdir');
  assert.equal(copies, 0, 'packaged stamp hit must not copy files');

  // Stamp mismatch (appVersion upgrade) falls back to full copy and cleans stale files.
  fs.writeFileSync(path.join(first.runtimeDir, 'lib', 'stale.js'), 'stale', 'utf8');
  await stageDesktopPluginRuntimeAsync({
    ...opts,
    packagedRuntime: { isPackaged: true, appVersion: '1.2.4', resourcesPath },
  });
  assert.equal(fs.existsSync(path.join(first.runtimeDir, 'lib', 'stale.js')), false);
  assert.ok(readdirs > 0, 'mismatched stamp must fall back to full staging walk');
});

test('stageDesktopPluginRuntimeAsync in dev mode detects edited lib/ source files and re-stages', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dshd-stage-stamp-dev-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const sourceDir = path.join(root, 'vendor', 'dev-plugin');
  const profileDir = path.join(root, 'profile');
  fs.mkdirSync(path.join(sourceDir, 'lib'), { recursive: true });
  const manifest = { name: 'dev-plugin', version: '1.0.0', main: 'lib/index.js' };
  fs.writeFileSync(path.join(sourceDir, 'package.json'), JSON.stringify(manifest), 'utf8');
  fs.writeFileSync(path.join(sourceDir, 'lib', 'index.js'), 'export const v = "v1";\n', 'utf8');

  const opts = {
    packageName: 'dev-plugin',
    sourceDir,
    profileDir,
    manifest,
    entries: ['package.json', 'lib'],
    linkPeers: false,
  };
  const first = await stageDesktopPluginRuntimeAsync(opts);
  assert.match(fs.readFileSync(path.join(first.runtimeDir, 'lib', 'index.js'), 'utf8'), /"v1"/);

  // Modify lib/index.js without touching package.json: dev digest must invalidate stamp.
  fs.writeFileSync(path.join(sourceDir, 'lib', 'index.js'), 'export const v = "v2-updated";\n', 'utf8');
  const second = await stageDesktopPluginRuntimeAsync(opts);
  assert.match(fs.readFileSync(path.join(second.runtimeDir, 'lib', 'index.js'), 'utf8'), /"v2-updated"/);
});

test('stageDesktopPluginRuntimeAsync rejects symlinked desktop-plugins or package parent even with a valid decoy stamp', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dshd-stage-symlink-parent-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const resourcesPath = path.join(root, 'resources');
  const sourceDir = path.join(resourcesPath, 'vendor', 'demo-plugin');
  fs.mkdirSync(path.join(sourceDir, 'lib'), { recursive: true });
  const manifest = { name: 'demo-plugin', version: '1.0.0', main: 'lib/index.js' };
  fs.writeFileSync(path.join(sourceDir, 'package.json'), JSON.stringify(manifest), 'utf8');
  fs.writeFileSync(path.join(sourceDir, 'lib', 'index.js'), 'export const ok = true;\n', 'utf8');

  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const baseOpts = {
    packageName: 'demo-plugin',
    sourceDir,
    manifest,
    entries: ['package.json', 'lib'],
    linkPeers: false,
    packagedRuntime: { isPackaged: true, appVersion: '1.2.3', resourcesPath },
  };

  // Case 1: desktop-plugins/<pkg> replaced with symlink to decoy directory holding valid stamp + runtime.
  const profilePkgLink = path.join(root, 'profile-pkg-link');
  const stagedPkg = await stageDesktopPluginRuntimeAsync({ ...baseOpts, profileDir: profilePkgLink });
  const decoyPkg = path.join(root, 'decoy-pkg');
  fs.renameSync(stagedPkg.owned, decoyPkg);
  fs.symlinkSync(decoyPkg, stagedPkg.owned, linkType);
  await assert.rejects(
    () => stageDesktopPluginRuntimeAsync({ ...baseOpts, profileDir: profilePkgLink }),
    /runtime directory was replaced/,
  );

  // Case 2: desktop-plugins itself replaced with symlink to decoy directory holding valid stamp + runtime.
  const profilePluginsLink = path.join(root, 'profile-plugins-link');
  await stageDesktopPluginRuntimeAsync({ ...baseOpts, profileDir: profilePluginsLink });
  const pluginsDir = path.join(profilePluginsLink, 'desktop-plugins');
  const decoyPlugins = path.join(root, 'decoy-plugins');
  fs.renameSync(pluginsDir, decoyPlugins);
  fs.symlinkSync(decoyPlugins, pluginsDir, linkType);
  await assert.rejects(
    () => stageDesktopPluginRuntimeAsync({ ...baseOpts, profileDir: profilePluginsLink }),
    /runtime directory was replaced/,
  );

  // Case 3: desktop-plugins replaced with a regular file.
  const profilePluginsFile = path.join(root, 'profile-plugins-file');
  fs.mkdirSync(profilePluginsFile, { recursive: true });
  fs.writeFileSync(path.join(profilePluginsFile, 'desktop-plugins'), 'not-a-dir', 'utf8');
  await assert.rejects(
    () => stageDesktopPluginRuntimeAsync({ ...baseOpts, profileDir: profilePluginsFile }),
    /runtime directory was replaced/,
  );
});

test('dev mode stage stamp verifies runtimeTreeDigest and detects missing, tampered, stray runtime files and legacy stamps', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dshd-stage-stamp-dev-verify-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const sourceDir = path.join(root, 'vendor', 'dev-plugin');
  fs.mkdirSync(path.join(sourceDir, 'lib'), { recursive: true });
  const manifest = { name: 'dev-plugin', version: '1.0.0', main: 'lib/index.js' };
  fs.writeFileSync(path.join(sourceDir, 'package.json'), JSON.stringify(manifest), 'utf8');
  fs.writeFileSync(path.join(sourceDir, 'lib', 'index.js'), 'export const v = "v1";\n', 'utf8');

  const profileAsync = path.join(root, 'profile-async');
  const asyncOpts = {
    packageName: 'dev-plugin',
    sourceDir,
    profileDir: profileAsync,
    manifest,
    entries: ['package.json', 'lib'],
    linkPeers: false,
  };

  const first = await stageDesktopPluginRuntimeAsync(asyncOpts);
  const stampFile = path.join(first.owned, STAGE_STAMP_FILENAME);
  const stamp = JSON.parse(fs.readFileSync(stampFile, 'utf8'));
  assert.equal(stamp.mode, 'dev');
  assert.equal(typeof stamp.runtimeTreeDigest, 'string');
  assert.equal(stamp.runtimeTreeDigest.length, 64);

  let copies = 0;
  const origCopyFile = fs.promises.copyFile;
  t.mock.method(fs.promises, 'copyFile', (...args) => {
    copies += 1;
    return origCopyFile.apply(fs.promises, args);
  });

  // Unchanged dev runtime hits stamp and skips copyFile.
  await stageDesktopPluginRuntimeAsync(asyncOpts);
  assert.equal(copies, 0, 'warm dev hit must skip copyFile when source and runtime digests match');

  // Missing runtime file must trigger stamp miss and restore file.
  const runtimeEntry = path.join(first.runtimeDir, 'lib', 'index.js');
  fs.unlinkSync(runtimeEntry);
  await stageDesktopPluginRuntimeAsync(asyncOpts);
  assert.ok(copies > 0, 'missing runtime file must miss dev stamp');
  assert.equal(fs.readFileSync(runtimeEntry, 'utf8'), 'export const v = "v1";\n');

  // Tampered runtime file must trigger stamp miss and restore source content.
  copies = 0;
  fs.writeFileSync(runtimeEntry, 'export const v = "tampered-runtime-content";\n', 'utf8');
  await stageDesktopPluginRuntimeAsync(asyncOpts);
  assert.ok(copies > 0, 'tampered runtime file must miss dev stamp');
  assert.equal(fs.readFileSync(runtimeEntry, 'utf8'), 'export const v = "v1";\n');

  // Stray file inside runtime dir must trigger stamp miss and be pruned.
  copies = 0;
  const strayFile = path.join(first.runtimeDir, 'lib', 'stray.js');
  fs.writeFileSync(strayFile, 'export const stray = true;\n', 'utf8');
  await stageDesktopPluginRuntimeAsync(asyncOpts);
  assert.equal(fs.existsSync(strayFile), false, 'stray runtime file must be pruned after dev stamp miss');

  // Legacy dev stamp lacking runtimeTreeDigest must miss and rewrite stamp with digest.
  delete stamp.runtimeTreeDigest;
  fs.writeFileSync(stampFile, `${JSON.stringify(stamp, null, 2)}\n`, 'utf8');
  await stageDesktopPluginRuntimeAsync(asyncOpts);
  const refreshed = JSON.parse(fs.readFileSync(stampFile, 'utf8'));
  assert.equal(typeof refreshed.runtimeTreeDigest, 'string');
  assert.equal(refreshed.runtimeTreeDigest.length, 64);

  // Sync stageDesktopPluginRuntime enforces the exact same dev runtimeTreeDigest verification.
  const profileSync = path.join(root, 'profile-sync');
  const syncOpts = { ...asyncOpts, profileDir: profileSync };
  const syncFirst = stageDesktopPluginRuntime(syncOpts);
  const syncEntry = path.join(syncFirst.runtimeDir, 'lib', 'index.js');
  fs.unlinkSync(syncEntry);
  stageDesktopPluginRuntime(syncOpts);
  assert.equal(fs.readFileSync(syncEntry, 'utf8'), 'export const v = "v1";\n');

  fs.writeFileSync(syncEntry, 'export const v = "tampered-sync-runtime";\n', 'utf8');
  stageDesktopPluginRuntime(syncOpts);
  assert.equal(fs.readFileSync(syncEntry, 'utf8'), 'export const v = "v1";\n');
});

test('applyPreparedPluginOverlays runs whale and continuous-mode preparers and appends overlayFiles without duplicates', async () => {
  const seen = [];
  const next = await applyPreparedPluginOverlays({
    patchFiles: ['C:/existing.yml'],
    prepareWhalePlugin: async ({ harnessRoot }) => {
      seen.push(['whale', harnessRoot]);
      return { overlayFile: 'C:/whale.yml' };
    },
    prepareContinuousModePlugin: async ({ harnessRoot }) => {
      seen.push(['continuous-mode', harnessRoot]);
      return { overlayFile: 'C:/continuous-mode.yml' };
    },
  }, {
    harnessRoot: '/tmp/harness',
    isCurrent: () => true,
    cancelledError: () => new Error('cancelled'),
  });

  assert.deepEqual(seen, [['whale', '/tmp/harness'], ['continuous-mode', '/tmp/harness']]);
  assert.deepEqual(next.patchFiles, ['C:/existing.yml', 'C:/whale.yml', 'C:/continuous-mode.yml']);

  const deduped = await applyPreparedPluginOverlays({
    patchFiles: ['C:/existing.yml', 'C:/whale.yml', 'C:/continuous-mode.yml'],
    prepareWhalePlugin: async () => ({ overlayFile: 'C:/whale.yml' }),
    prepareContinuousModePlugin: async () => ({ overlayFile: 'C:/continuous-mode.yml' }),
  }, {
    harnessRoot: '/tmp/harness',
    isCurrent: () => true,
    cancelledError: () => new Error('cancelled'),
  });
  assert.deepEqual(deduped.patchFiles, ['C:/existing.yml', 'C:/whale.yml', 'C:/continuous-mode.yml']);
});

test('isHarnessRootReady rejects stale/incomplete extracts missing node_modules', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dshd-stale-ready-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.mkdirSync(path.join(root, 'apps', 'cli', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(root, 'apps', 'cli', 'lib', 'bin.js'), 'export {}\n');
  fs.writeFileSync(path.join(root, 'package.json'), '{"version":"0.1.0-rc.7"}\n');
  assert.equal(isHarnessRootReady(root), false, 'stale extract without node_modules must not claim ready');

  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  assert.equal(isHarnessRootReady(root), true, 'extract with manifest and node_modules is ready');
});
