import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const {
  collectFiles,
  nodeDistSha256,
  verifyNodeDistArchive,
  downloadSelfContainedNode,
  copyNodeBinScripts,
  resolvePackagedElectronExe,
  assertPackagedDesktopHost,
  assertDesktopHostElectronLoad,
  assertDshImSharpRuntime,
  assertPackagedWindowsBinaries,
} = require('./after-pack.js');

const version = '99.0.0';
const tuple = `node-v${version}-${process.platform}-${process.arch}`;
const archiveName = `${tuple}.tar.gz`;

async function tempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function fixtureArchive(dir) {
  const src = join(dir, 'src');
  mkdirSync(join(src, tuple, 'bin'), { recursive: true });
  writeFileSync(join(src, tuple, 'bin', 'node'), 'stub-node');
  const archive = join(dir, archiveName);
  execFileSync('tar', ['-czf', archive, '-C', src, `${tuple}/bin/node`]);
  return readFileSync(archive);
}

// A file:// mirror exercises the real curl download path without a network
// listener — downloadSelfContainedNode shells out synchronously, so an
// in-process HTTP server would deadlock against the blocked event loop.
function withMirror(t, dir) {
  const previous = process.env.DSH_NODE_DIST_MIRROR;
  process.env.DSH_NODE_DIST_MIRROR = pathToFileURL(dir).href;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_NODE_DIST_MIRROR;
    else process.env.DSH_NODE_DIST_MIRROR = previous;
  });
}

function distDir(root, payload, shasumsDigest) {
  const dist = join(root, 'dist', `v${version}`);
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, archiveName), payload);
  writeFileSync(join(dist, 'SHASUMS256.txt'), `${shasumsDigest}  ${archiveName}\n`);
  return join(root, 'dist');
}

test('nodeDistSha256 finds the archive entry in the official checksum manifest', () => {
  const text = [
    `${'a'.repeat(64)}  node-v1.2.3-linux-x64.tar.gz`,
    `${'b'.repeat(64)}  node-v1.2.3-linux-x64.tar.xz`,
    `${'c'.repeat(64)}  node-v1.2.3-win-x64.zip`,
    '',
  ].join('\n');
  assert.equal(nodeDistSha256(text, 'node-v1.2.3-linux-x64.tar.gz'), 'a'.repeat(64));
  assert.equal(nodeDistSha256(text, 'node-v1.2.3-darwin-arm64.tar.gz'), null);
});

test('verifyNodeDistArchive accepts a matching digest and rejects any drift', async (t) => {
  const dir = await tempDir(t, 'node-dist-verify-');
  const archive = join(dir, archiveName);
  writeFileSync(archive, 'node bytes');
  const digest = createHash('sha256').update('node bytes').digest('hex');
  verifyNodeDistArchive(archive, `${digest}  ${archiveName}\n`, archiveName);
  assert.throws(
    () => verifyNodeDistArchive(archive, `${'0'.repeat(64)}  ${archiveName}\n`, archiveName),
    /SHA-256 不匹配/,
  );
  assert.throws(() => verifyNodeDistArchive(archive, `${digest}  other.tar.gz\n`, archiveName), /缺少/);
});

test('download verifies the published checksum before unpacking the bundled node', async (t) => {
  const dir = await tempDir(t, 'node-dist-download-');
  const payload = fixtureArchive(dir);
  withMirror(t, distDir(dir, payload, createHash('sha256').update(payload).digest('hex')));
  const cacheDir = join(dir, 'cache');
  const probed = [];
  const bin = downloadSelfContainedNode(cacheDir, version, (binPath, expected) => probed.push([binPath, expected]));
  assert.equal(bin, join(cacheDir, tuple, 'bin', 'node'));
  assert.equal(readFileSync(bin, 'utf8'), 'stub-node');
  assert.deepEqual(probed, [[bin, version]]);
  assert.equal(
    downloadSelfContainedNode(cacheDir, version, () => { throw new Error('cached node must not re-probe'); }),
    bin,
  );
});

test('a tampered archive is never extracted into the installer cache', async (t) => {
  const dir = await tempDir(t, 'node-dist-tamper-');
  const payload = fixtureArchive(dir);
  withMirror(t, distDir(dir, payload, createHash('sha256').update('official bytes').digest('hex')));
  const cacheDir = join(dir, 'cache');
  assert.throws(
    () => downloadSelfContainedNode(cacheDir, version, () => { throw new Error('must not probe'); }),
    /SHA-256 不匹配/,
  );
  assert.equal(existsSync(join(cacheDir, tuple, 'bin', 'node')), false);
  assert.deepEqual(readdirSync(cacheDir), []);
});

test('collectFiles preserves shipped runtime skill markdown while stripping ordinary docs', async (t) => {
  const dir = await tempDir(t, 'after-pack-skill-md-');
  const root = join(dir, 'harness');
  const dest = join(dir, 'dest');
  const kept = [
    'plugin-recommendations/skills/official-plugins.md',
    'creation-recommendations/skills/personalized-pages.md',
    'agent-preset/skills/dsh-doc/SKILL.md',
    'sandbox-windows-acl/assets/diagnose-windows-sandbox-acl/SKILL.md',
    'feishu/skills/feishu/SKILL.md',
    'agent-presets/standard/guide.md',
  ];
  const stripped = [
    'README.md',
    'CHANGELOG.md',
    'docs/guide.md',
    'plugin-recommendations/README.md',
    'feishu/docs/notes.md',
  ];
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'harness' }));
  for (const rel of [...kept, ...stripped]) {
    const file = join(root, rel);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, '# Title\n\nPlain body without legal notice.\n');
  }

  const collected = new Set(
    collectFiles(root, dest).map((item) => item.src.slice(root.length + 1).replaceAll('\\', '/')),
  );
  for (const rel of kept) {
    assert.equal(collected.has(rel), true, `expected runtime skill markdown to be kept: ${rel}`);
  }
  for (const rel of stripped) {
    assert.equal(collected.has(rel), false, `expected non-runtime markdown to be stripped: ${rel}`);
  }
});

test('copyNodeBinScripts stages official node and node.cmd wrappers without bundled node binary', async (t) => {
  const dir = await tempDir(t, 'after-pack-node-bin-');
  const resources = join(dir, 'resources');
  const repoRoot = join(import.meta.dirname, '..');
  const binDir = copyNodeBinScripts(repoRoot, resources, { platform: 'linux' });
  assert.equal(binDir, join(resources, 'runtime', 'bin'));
  for (const name of ['node', 'node.cmd']) {
    const src = join(repoRoot, 'vendor', 'deepseek-harness', 'apps', 'desktop', 'scripts', 'node-bin', name);
    assert.equal(readFileSync(join(binDir, name), 'utf8'), readFileSync(src, 'utf8'));
  }
  if (process.platform !== 'win32') {
    assert.equal((statSync(join(binDir, 'node')).mode & 0o111) !== 0, true);
  }
  assert.equal(existsSync(join(resources, 'node.exe')), false);
  assert.equal(existsSync(join(resources, 'node')), false);
});

test('resolvePackagedElectronExe resolves platform binary names inside appOutDir', async (t) => {
  const dir = await tempDir(t, 'after-pack-exe-path-');
  const packager = { appInfo: { productFilename: 'Wisle', sanitizedProductName: 'wisle' }, config: { executableName: 'wisle' } };
  assert.equal(resolvePackagedElectronExe({ appOutDir: dir, packager }, { platform: 'win32' }), join(dir, 'Wisle.exe'));
  assert.equal(
    resolvePackagedElectronExe({ appOutDir: dir, packager }, { platform: 'darwin' }),
    join(dir, 'Wisle.app', 'Contents', 'MacOS', 'Wisle'),
  );
  writeFileSync(join(dir, 'wisle'), 'elf');
  assert.equal(resolvePackagedElectronExe({ appOutDir: dir, packager }, { platform: 'linux' }), join(dir, 'wisle'));
});

test('assertPackagedDesktopHost validates desktop-host, authentication-desktop, and production deps', async (t) => {
  const dir = await tempDir(t, 'after-pack-desktop-host-');
  const harness = join(dir, 'harness');
  const writePkg = (relDir, manifest, files = ['lib/index.js']) => {
    const target = join(harness, relDir);
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'package.json'), JSON.stringify(manifest));
    for (const rel of files) {
      mkdirSync(join(target, rel, '..'), { recursive: true });
      writeFileSync(join(target, rel), 'export {};');
    }
  };
  writePkg('apps/desktop-host', { name: '@deepseek-ai/dsh-desktop-host', version: '0.2.3-alpha.2' }, ['lib/index.js', 'lib/cli.js']);
  writePkg('node_modules/@deepseek-ai/dsh-desktop-host', {
    name: '@deepseek-ai/dsh-desktop-host',
    version: '0.2.3-alpha.2',
    main: 'lib/index.js',
    dependencies: { '@deepseek-ai/dsh-host-authentication-desktop': 'workspace:*' },
  }, ['lib/index.js', 'lib/cli.js']);
  writePkg('node_modules/@deepseek-ai/dsh-host-authentication-desktop', {
    name: '@deepseek-ai/dsh-host-authentication-desktop',
    version: '0.2.3-alpha.2',
    main: 'lib/index.js',
  });
  assert.doesNotThrow(() => assertPackagedDesktopHost(harness, { npm: '0.2.3-alpha.2' }));
  assert.throws(() => assertPackagedDesktopHost(harness, { npm: '0.9.9' }), /pin\.npm/);
  writeFileSync(join(harness, 'node_modules/@deepseek-ai/dsh-host-authentication-desktop/package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-host-authentication-desktop', version: '0.2.3-alpha.2', main: 'lib/missing.js',
  }));
  assert.throws(() => assertPackagedDesktopHost(harness, { npm: '0.2.3-alpha.2' }), /声明入口/);
});

test('assertDshImSharpRuntime and assertDesktopHostElectronLoad invoke runner in piped Electron Node mode', async (t) => {
  const dir = await tempDir(t, 'after-pack-electron-runner-');
  const calls = [];
  const fakeSpawn = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    return { status: 0, stdout: 'ok', stderr: '' };
  };
  assertDshImSharpRuntime(dir, process.execPath, { platform: process.platform, arch: process.arch }, {
    env: { ELECTRON_RUN_AS_NODE: '1' },
    execPrefixArgs: ['--expose-internals'],
    spawnSync: fakeSpawn,
  });
  assertDesktopHostElectronLoad(dir, process.execPath, { platform: process.platform, arch: process.arch }, {
    spawnSync: fakeSpawn,
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].args[0], '--expose-internals');
  assert.equal(calls[0].opts.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(calls[0].opts.stdio, 'pipe');
  assert.equal(calls[0].opts.windowsHide, true);
  assert.equal(calls[1].args[0], '--expose-internals');
  assert.equal(calls[1].opts.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(calls[1].opts.stdio, 'pipe');
  assert.throws(() => assertDesktopHostElectronLoad(dir, process.execPath, { platform: process.platform, arch: process.arch }, {
    spawnSync: () => ({ status: 1, stdout: '', stderr: 'ERR_MOCK' }),
  }), /ERR_MOCK/);
});

test('assertDesktopHostElectronLoad verifies wisle-desktop-host.mjs and required upstream exports', async (t) => {
  const { spawnSync } = await import('node:child_process');
  const dir = await tempDir(t, 'after-pack-probe-real-');
  const harness = join(dir, 'harness');
  const preload = join(dir, 'electron-preload.cjs');
  writeFileSync(preload, "Object.defineProperty(process.versions, 'electron', { value: '44.11.5', configurable: true });\n");

  const writeModule = (rel, pkgJson, files) => {
    const pkgDir = join(harness, rel);
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify(pkgJson));
    for (const [fileRel, content] of Object.entries(files)) {
      const full = join(pkgDir, fileRel);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, content);
    }
  };

  writeModule('apps/desktop-host', { name: '@deepseek-ai/dsh-desktop-host', type: 'module' }, {
    'lib/index.js': 'export const ok = true;\n',
    'lib/cli.js': 'export function runDesktopCli() {}\n',
  });
  writeModule('node_modules/@deepseek-ai/dsh-app-boot', {
    name: '@deepseek-ai/dsh-app-boot',
    type: 'module',
    exports: { '.': './index.js', './package.json': './package.json' },
  }, {
    'index.js': [
      'export function loadLayeredEnv() {}',
      'export function loadProfileDirectory() {}',
      'export function reportSkippedBundles() {}',
      'export class StartupError extends Error {}',
    ].join('\n'),
  });
  writeModule('node_modules/node-addon-require-builtin', {
    name: 'node-addon-require-builtin',
    main: 'index.js',
  }, {
    'index.js': 'module.exports = { requireBuiltin: () => ({}) };\n',
  });
  writeModule('node_modules/@deepseek-ai/dsh', {
    name: '@deepseek-ai/dsh',
    type: 'module',
    exports: { './profile-boot': './profile-boot.js' },
  }, {
    'profile-boot.js': 'export function runProfile() {}\n',
  });
  writeModule('node_modules/@deepseek-ai/dsh-host-authentication-desktop', {
    name: '@deepseek-ai/dsh-host-authentication-desktop',
    type: 'module',
    exports: { '.': './index.js' },
  }, {
    'index.js': 'export function apply() {}\n',
  });
  writeModule('node_modules/@deepseek-ai/dsh-plugin-manager', {
    name: '@deepseek-ai/dsh-plugin-manager',
    type: 'module',
    exports: { './diagnostic': './diagnostic.js' },
  }, {
    'diagnostic.js': 'export function parsePluginOperationRecord() {}\n',
  });
  writeModule('node_modules/@deepseek-ai/dsh-util-workspace-path', {
    name: '@deepseek-ai/dsh-util-workspace-path',
    type: 'module',
    exports: { '.': './index.js' },
  }, {
    'index.js': 'export function parseFileAddress() {}\n',
  });

  const runProbe = (bin, args, opts) => spawnSync(bin, ['-r', preload, ...args], opts);
  assert.doesNotThrow(() => assertDesktopHostElectronLoad(harness, process.execPath, {
    platform: process.platform,
    arch: process.arch,
  }, { spawnSync: runProbe, skipIntegrityCheck: true }));

  // Removing a required boot export fails the probe with a clear diagnostic.
  writeFileSync(
    join(harness, 'node_modules/@deepseek-ai/dsh-app-boot/index.js'),
    'export function loadProfileDirectory() {}\nexport function reportSkippedBundles() {}\nexport class StartupError extends Error {}\n',
  );
  assert.throws(() => assertDesktopHostElectronLoad(harness, process.execPath, {
    platform: process.platform,
    arch: process.arch,
  }, { spawnSync: runProbe, skipIntegrityCheck: true }), /loadLayeredEnv/);

  // Restore boot export and break diagnostic export.
  writeFileSync(
    join(harness, 'node_modules/@deepseek-ai/dsh-app-boot/index.js'),
    'export function loadLayeredEnv() {}\nexport function loadProfileDirectory() {}\nexport function reportSkippedBundles() {}\nexport class StartupError extends Error {}\n',
  );
  writeFileSync(
    join(harness, 'node_modules/@deepseek-ai/dsh-plugin-manager/diagnostic.js'),
    'export const other = 1;\n',
  );
  assert.throws(() => assertDesktopHostElectronLoad(harness, process.execPath, {
    platform: process.platform,
    arch: process.arch,
  }, { spawnSync: runProbe, skipIntegrityCheck: true }), /parsePluginOperationRecord/);
});

test('assertPackagedWindowsBinaries accepts missing resources/node.exe and enforces runtime/bin + conpty', async (t) => {
  const dir = await tempDir(t, 'after-pack-win-bins-');
  const resources = join(dir, 'resources');
  const pnpmDest = join(resources, 'pnpm');
  const arch = process.arch;
  const required = [
    join(dir, 'Wisle.exe'),
    join(pnpmDest, 'pnpm-native.exe'),
    join(resources, require('./build-bg-desktop-host.cjs').filename),
    join(resources, require('./build-window-acrylic.cjs').filename),
    join(resources, 'runtime', 'bin', 'node'),
    join(resources, 'runtime', 'bin', 'node.cmd'),
    join(resources, 'app.asar.unpacked', 'node_modules', 'node-pty', 'prebuilds', `win32-${arch}`, 'conpty', 'OpenConsole.exe'),
    join(resources, 'app.asar.unpacked', 'node_modules', 'node-pty', 'prebuilds', `win32-${arch}`, 'conpty', 'conpty.dll'),
    join(resources, 'app.asar.unpacked', 'node_modules', 'node-pty', 'prebuilds', `win32-${arch}`, 'conpty.node'),
  ];
  for (const file of required) {
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, 'stub');
  }
  const context = { appOutDir: dir, packager: { appInfo: { productFilename: 'Wisle' } } };
  assert.doesNotThrow(() => assertPackagedWindowsBinaries({ context, resources, pnpmDest, target: { arch } }));

  const conptyDll = required[required.length - 2];
  await rm(conptyDll);
  assert.throws(() => assertPackagedWindowsBinaries({ context, resources, pnpmDest, target: { arch } }));
});
