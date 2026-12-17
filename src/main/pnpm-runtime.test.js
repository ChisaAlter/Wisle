'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const {
  desktopCliArgs,
  resolvePnpmEntry,
  resolveDesktopNodeBinDir,
  desktopPluginNodeEnv,
  resolvePluginNodeRunner,
  withProfilePackageLock,
} = require('./pnpm-runtime');
const { harnessWorkspace, requirePrerequisite } = require('../../scripts/lib/test-prerequisites.cjs');
const { localImportClosure } = require('../../scripts/lib/import-closure.cjs');

const ROOT = path.join(__dirname, '..', '..');
const CLI = path.join(ROOT, 'vendor', 'deepseek-harness', 'apps', 'cli', 'lib', 'bin.js');

function execute(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, windowsHide: true });
    let log = '';
    child.stdout.on('data', chunk => { log += chunk; });
    child.stderr.on('data', chunk => { log += chunk; });
    child.once('error', reject);
    child.once('close', code => resolve({ code, log }));
  });
}

test('plain Node CLI runner import chain is shipped outside the Electron archive', () => {
  // Same failure shape as the daemon runner once had: an unpacked host whose
  // dependencies stay inside app.asar dies with ERR_MODULE_NOT_FOUND under
  // plain Node, which cannot read the archive.
  const pkg = require('../../package.json');
  const unpacked = new Set(pkg.build.asarUnpack);
  const reachable = localImportClosure(ROOT, path.join(ROOT, 'src', 'main', 'dsh-cli-runner.mjs'));
  assert.ok(reachable.includes('src/main/parent-lifeline.mjs'));
  assert.ok(reachable.includes('src/shared/process-tree.js'));
  assert.ok(reachable.includes('src/shared/secret.js'));
  for (const rel of reachable) {
    assert.ok(unpacked.has(rel), `${rel} is imported by the CLI runner but missing from build.asarUnpack`);
  }
});

test('built dsh installs and removes an offline bundle from paths with Chinese and spaces', { timeout: 120000 }, async t => {
  if (!requirePrerequisite(t, harnessWorkspace())) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pnpm-中文 路径-'));
  // The CLI has closed, but Windows can still be releasing executable handles.
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const runtime = path.join(dir, '软件 WhaleIsle');
  fs.mkdirSync(runtime);
  const node = path.join(runtime, path.basename(process.execPath));
  fs.copyFileSync(process.execPath, node);
  if (process.platform !== 'win32') fs.chmodSync(node, 0o755);
  const realPnpm = path.join(ROOT, 'node_modules', 'pnpm', 'bin', 'pnpm.mjs');
  const pnpm = path.join(runtime, 'pnpm.mjs');
  fs.writeFileSync(pnpm, `await import(${JSON.stringify(pathToFileURL(realPnpm).href)})\n`);
  const bundle = path.join(dir, '测试插件 bundle');
  fs.mkdirSync(bundle);
  const name = 'desktop-pnpm-path-probe';
  fs.writeFileSync(path.join(bundle, 'package.json'), JSON.stringify({
    name, version: '1.0.0', type: 'module',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }));
  fs.writeFileSync(path.join(bundle, 'cordis.patch.yml'), '[]\n');
  const home = path.join(dir, '隔离 home');
  const profile = path.join(home, 'profiles', 'web');
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web', private: true, dsh: { profile: { bundles: [] } },
  }));
  const env = { ...process.env, DSH_HOME: home, CI: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  // A broken pnpm on PATH must never be called by the installation-owned CLI.
  const badPnpm = path.join(runtime, process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm');
  fs.writeFileSync(badPnpm, process.platform === 'win32' ? '@exit /b 97\r\n' : '#!/bin/sh\nexit 97\n', { mode: 0o755 });
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') || 'PATH';
  env[pathKey] = `${runtime}${path.delimiter}${path.dirname(node)}${path.delimiter}${env[pathKey] || ''}`;
  const argsFor = args => {
    const [runner, cli] = desktopCliArgs(CLI, []);
    return [runner, cli, pnpm, 'plugin', '--profile', 'web', ...args];
  };
  const addArgs = argsFor(['add', `file:${bundle}`, '--offline', '--ignore-scripts']);
  const underCodePage936 = async argv => {
    if (process.platform !== 'win32') return execute(node, argv, { env, cwd: dir });
    const probeEnv = { ...env, DSHD_PROBE_NODE: node };
    const tokens = argv.map((value, index) => {
      probeEnv[`DSHD_PROBE_ARG_${index}`] = value;
      return `"%DSHD_PROBE_ARG_${index}%"`;
    });
    return execute(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c',
      `"chcp 936 >nul & "%DSHD_PROBE_NODE%" ${tokens.join(' ')}"`], {
      env: probeEnv, cwd: dir, windowsVerbatimArguments: true,
    });
  };
  const added = await underCodePage936(addArgs);
  assert.equal(added.code, 0, added.log);
  assert.equal(JSON.parse(fs.readFileSync(path.join(profile, 'node_modules', name, 'package.json'))).version, '1.0.0');
  const manifest = JSON.parse(fs.readFileSync(path.join(profile, 'package.json')));
  assert.ok(manifest.dsh.profile.bundles.includes(name), 'successful CLI install selects the bundle');
  const removed = await underCodePage936(argsFor(['remove', name, '--offline', '--ignore-scripts']));
  assert.equal(removed.code, 0, removed.log);
  assert.equal(fs.existsSync(path.join(profile, 'node_modules', name)), false);
  assert.ok(resolvePnpmEntry());
});

test('resolveDesktopNodeBinDir prefers packaged runtime/bin over source node-bin', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-node-bin-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const res = path.join(dir, 'resources');
  const resBin = path.join(res, 'runtime', 'bin');
  const srcBin = path.join(dir, 'project', 'vendor', 'deepseek-harness', 'apps', 'desktop', 'scripts', 'node-bin');
  const shim = process.platform === 'win32' ? 'node.cmd' : 'node';
  fs.mkdirSync(srcBin, { recursive: true });
  fs.writeFileSync(path.join(srcBin, shim), '');
  assert.equal(resolveDesktopNodeBinDir({ resourcesPath: res, projectRoot: path.join(dir, 'project') }), srcBin);

  fs.mkdirSync(resBin, { recursive: true });
  fs.writeFileSync(path.join(resBin, shim), '');
  assert.equal(resolveDesktopNodeBinDir({ resourcesPath: res, projectRoot: path.join(dir, 'project') }), resBin);
  assert.equal(resolveDesktopNodeBinDir({ resourcesPath: res, projectRoot: path.join(dir, 'project'), isPackaged: false }), srcBin);
});

test('desktopPluginNodeEnv & resolvePluginNodeRunner configure ELECTRON_RUN_AS_NODE=1 without system Node', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-electron-runner-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const res = path.join(dir, 'resources');
  const resBin = path.join(res, 'runtime', 'bin');
  const shim = process.platform === 'win32' ? 'node.cmd' : 'node';
  fs.mkdirSync(resBin, { recursive: true });
  fs.writeFileSync(path.join(resBin, shim), '');

  const runner = resolvePluginNodeRunner({}, {
    execPath: path.join(dir, 'Wisle.exe'),
    versions: { ...process.versions, electron: '44.11.5' },
    resourcesPath: res,
    fallbackResolveNodeBin: () => null,
  });
  assert.ok(runner);
  assert.equal(runner.isElectron, true);
  assert.equal(runner.command, path.join(dir, 'Wisle.exe'));
  assert.deepEqual(runner.execArgs, ['--expose-internals']);
  assert.equal(runner.nodeBinDir, resBin);
  assert.equal(runner.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(runner.env.DSH_DESKTOP_NODE_EXECUTABLE, path.join(dir, 'Wisle.exe'));

  const env = desktopPluginNodeEnv({
    Path: 'C:\\Windows\\System32',
    ELECTRON_NO_ASAR: '1',
    electron_run_as_node: '0',
  }, {
    executable: runner.command,
    nodeBinDir: runner.nodeBinDir,
    useElectronNodeMode: true,
    ci: true,
  });
  assert.equal(env.ELECTRON_NO_ASAR, undefined);
  assert.equal(env.electron_run_as_node, undefined);
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(env.DSH_DESKTOP_NODE_EXECUTABLE, runner.command);
  assert.equal(env.DSH_DESKTOP_NODE_BIN_DIR, runner.nodeBinDir);
  assert.equal(env.CI, '1');
  const pathKey = Object.keys(env).find(k => k.toUpperCase() === 'PATH');
  assert.equal(pathKey, 'Path');
  assert.ok(env[pathKey].startsWith(`${resBin}${path.delimiter}`));

  // Never inject nodeBinDir when executable is absent.
  const noExecEnv = desktopPluginNodeEnv({ PATH: '/usr/bin' }, { nodeBinDir: resBin, useElectronNodeMode: false });
  assert.equal(noExecEnv.PATH, '/usr/bin');

  // Non-Electron fallback works cleanly when system/config Node is supplied or falls back to process.execPath.
  const nodeRunner = resolvePluginNodeRunner({ nodeBin: '/custom/node' }, {
    execPath: process.execPath,
    versions: {},
    isElectron: false,
    resourcesPath: res,
    fallbackResolveNodeBin: cfg => cfg.nodeBin,
  });
  assert.equal(nodeRunner?.isElectron, false);
  assert.equal(nodeRunner?.command, '/custom/node');
  assert.deepEqual(nodeRunner?.execArgs, []);
  assert.equal(nodeRunner?.nodeBinDir, null);
});

test('withProfilePackageLock serializes calls, supports re-entrancy, times out on live holder, and reclaims dead PIDs', async t => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pkg-lock-'));
  t.after(() => fs.promises.rm(profileDir, { recursive: true, force: true }));
  const lockFile = path.join(profileDir, 'package.json.lock');

  const events = [];
  const p1 = withProfilePackageLock(profileDir, async () => {
    events.push('start-1');
    // Same async chain re-entrancy must not deadlock itself.
    await withProfilePackageLock(profileDir, async () => {
      events.push('reenter-1');
    });
    await new Promise(resolve => setTimeout(resolve, 40));
    events.push('end-1');
  });
  await new Promise(resolve => setTimeout(resolve, 10));
  const p2 = withProfilePackageLock(profileDir, async () => {
    events.push('start-2');
    events.push('end-2');
  });
  await Promise.all([p1, p2]);
  assert.deepEqual(events, ['start-1', 'reenter-1', 'end-1', 'start-2', 'end-2']);
  assert.equal(fs.existsSync(lockFile), false);

  // Live holder PID causes FILE_LOCK_TIMEOUT.
  fs.writeFileSync(lockFile, `${process.pid}\n`);
  await assert.rejects(
    () => withProfilePackageLock(profileDir, async () => 'unreachable', { waitMs: 80, minDelayMs: 15, maxDelayMs: 30 }),
    { code: 'FILE_LOCK_TIMEOUT' },
  );
  fs.rmSync(lockFile, { force: true });

  // Dead PID lock is reclaimed cleanly.
  let deadPid = 2147483000;
  for (let probe = 999900; probe <= 999950; probe += 1) {
    try { process.kill(probe, 0); } catch (err) { if (err.code === 'ESRCH') { deadPid = probe; break; } }
  }
  fs.writeFileSync(lockFile, `${deadPid}\n`);
  const reclaimed = await withProfilePackageLock(profileDir, async () => 'reclaimed', { waitMs: 500 });
  assert.equal(reclaimed, 'reclaimed');
  assert.equal(fs.existsSync(lockFile), false);
});

test('resolvePnpmEntry prefers primary-runtime pnpm@11 over legacy resources/pnpm', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pnpm-priority-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const res = path.join(dir, 'resources');
  const legacyPnpm = path.join(res, 'pnpm', 'bin', 'pnpm.mjs');
  const primaryPnpm = path.join(res, 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs');
  fs.mkdirSync(path.dirname(legacyPnpm), { recursive: true });
  fs.writeFileSync(legacyPnpm, '// legacy pnpm 12\n');
  assert.equal(resolvePnpmEntry({ resourcesPath: res, projectRoot: dir }), legacyPnpm);

  fs.mkdirSync(path.dirname(primaryPnpm), { recursive: true });
  fs.writeFileSync(primaryPnpm, '// primary-runtime pnpm 11\n');
  assert.equal(resolvePnpmEntry({ resourcesPath: res, projectRoot: dir }), primaryPnpm);
});
