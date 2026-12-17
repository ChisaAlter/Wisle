'use strict';

/**
 * Tests for DesktopHostProcess and wisle-desktop-host.mjs official IPC handshake,
 * secret isolation, dual-anchor resolution, fatal diagnostics, and escalation cleanup.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const {
  DesktopHostProcess,
  DesktopHostFatalError,
  DesktopHostUncleanExitError,
  resolveWisleDesktopHostEntry,
  resolveDshAnchors,
  formatHostFailureMessage,
  formatHostFailureDetail,
} = require('./desktop-host-process');
const {
  missingDesktopForkPackages,
  missingDesktopForkPackagesAsync,
} = require('./desktop-fork-probe');
const { localImportClosure } = require('../../scripts/lib/import-closure.cjs');

const { DESKTOP_PACKAGES } = require('../shared/harness-desktop-forks');
const { setDesktopDshHome, clearDesktopDshHome } = require('../shared/dsh-home');
const { DshManager } = require('./dsh');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFakeForkPackage(pkgDir, pkg) {
  fs.mkdirSync(path.join(pkgDir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'lib', 'index.js'), 'module.exports = {};\n');
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
    name: pkg.name,
    version: '0.0.0',
    exports: { '.': './lib/index.js' },
  }));
}

function writeStubHarnessPackages(root, { layout, recordFile, secretJsUrl, forceStartupError = false }) {
  const pkgRoot = path.join(root, 'node_modules', '@deepseek-ai');
  fs.mkdirSync(pkgRoot, { recursive: true });

  const appBootDir = path.join(pkgRoot, 'dsh-app-boot');
  fs.mkdirSync(appBootDir, { recursive: true });
  fs.writeFileSync(path.join(appBootDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-app-boot',
    type: 'module',
    exports: { '.': './index.js' },
  }));
  fs.writeFileSync(path.join(appBootDir, 'index.js'), `
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
export class StartupError extends Error {
  constructor(message, { entries = [], startup, composition } = {}) {
    super(message);
    this.name = 'StartupError';
    this.entries = entries;
    this.startup = startup;
    this.composition = composition;
  }
}
export function loadLayeredEnv(binName) {
  return { BIN_NAME: binName, FROM_LAYERED: '1', DSH_PRIMARY_RUNTIME: process.env.DSH_PRIMARY_RUNTIME ?? 'default-should-be-overridden' };
}
export function loadProfileDirectory(binName, dir, installAnchor, opts) {
  return { name: 'dir-profile', kind: 'directory', binName, dir, installAnchor, opts, patches: [], skippedBundles: [] };
}
export function loadProfile(binName, name, installAnchor, home, opts) {
  const dir = join(home, 'profiles', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'profile-' + name }));
  return { name, kind: 'init', binName, dir, installAnchor, opts, patches: [], skippedBundles: [] };
}
export function reportSkippedBundles() {}
`);

  const authDir = path.join(pkgRoot, 'dsh-host-authentication-desktop');
  fs.mkdirSync(authDir, { recursive: true });
  fs.writeFileSync(path.join(authDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-host-authentication-desktop',
    type: 'module',
    exports: { '.': './index.js' },
  }));
  fs.writeFileSync(path.join(authDir, 'index.js'), `
export const name = 'host-authentication-desktop';
export const inject = ['connection', 'connection.authentication'];
export function apply(ctx, config) {
  ctx._authReader = config.readSecret;
}
`);

  const dshDir = layout === 'packaged'
    ? path.join(pkgRoot, 'dsh')
    : path.join(root, 'apps', 'cli');
  fs.mkdirSync(path.join(dshDir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dshDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh',
    type: 'module',
    exports: { '.': './lib/bin.js', './profile-boot': './lib/profile-boot.js' },
  }));
  fs.writeFileSync(path.join(dshDir, 'lib', 'bin.js'), 'export default {};\n');
  fs.writeFileSync(path.join(dshDir, 'lib', 'profile-boot.js'), `
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(${JSON.stringify(secretJsUrl)});
const { internalSecret } = require(${JSON.stringify(secretJsUrl)});

export async function runProfile(options) {
  if (${forceStartupError ? 'true' : 'false'}) {
    const { StartupError } = await import(${JSON.stringify(pathToFileURL(path.join(appBootDir, 'index.js')).href)});
    throw new StartupError('stub startup failure', {
      entries: [{ plugin: 'bad-plugin' }],
      startup: { configurationPath: 'stub.patch.yml' },
      composition: { plugins: [{ name: 'bad', source: 'user' }], services: [], omittedPlugins: 0, omittedServices: 0 },
    });
  }
  const secretKeysInEnv = ['DSH_DESKTOP_INSTALL_TOKEN', 'DSHD_TASK_CONTROL_TOKEN', 'DSHD_PLATFORM_TOKEN', 'DSH_CAPTAIN_CLOUD_CONTROL_TOKEN']
    .filter((key) => Object.prototype.hasOwnProperty.call(process.env, key));
  writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify({
    cwd: process.cwd(),
    profile: options.profile,
    loadedKind: options.resolvedProfile?.profile?.kind,
    installAnchor: options.resolvedProfile?.installAnchor,
    patchFiles: options.patchFiles,
    skipUserPlugins: options.skipUserPlugins,
    args: options.args,
    packageManager: options.packageManager,
    hostPathValue: process.env[Object.keys(process.env).find((k) => k.toLowerCase() === 'path') || 'PATH'] || '',
    envPrimaryRuntime: process.env.DSH_PRIMARY_RUNTIME,
    layeredPrimaryRuntime: options.environment?.DSH_PRIMARY_RUNTIME,
    secretKeysInEnv,
    secrets: {
      install: internalSecret('DSH_DESKTOP_INSTALL_TOKEN'),
      task: internalSecret('DSHD_TASK_CONTROL_TOKEN'),
      platform: internalSecret('DSHD_PLATFORM_TOKEN'),
      captain: internalSecret('DSH_CAPTAIN_CLOUD_CONTROL_TOKEN'),
      disallowed: internalSecret('UNLISTED_SECRET_KEY'),
    },
    execArgv: process.execArgv,
    electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE,
  }));
  let currentStatus = 'running';
  const ctx = {
    _authReader: null,
    get(name) {
      if (name === 'agents') return { list: () => [{ id: 'agent-1', status: currentStatus, inbox: { nextTurn: [], nextStep: [] } }] };
      if (name === 'jobs') return { list: () => [] };
      return undefined;
    },
    effect() {},
    on() {},
    async waterfall() { return [{ kind: 'schedule' }]; },
    plugin(pluginObj, cfg) {
      const fn = typeof pluginObj === 'function' ? pluginObj : pluginObj.apply;
      fn(ctx, cfg);
      return { await: async () => undefined };
    },
    connection: {
      authentication: {
        authenticate({ headers }) {
          const expected = 'dsh-desktop-session=' + (ctx._authReader ? ctx._authReader() : '');
          if (headers.cookie !== expected) return { rejection: 'mismatch' };
          return { peer: { id: 'desktop-peer' } };
        },
      },
    },
    webServer: {
      protocol: 'http:',
      port: 43210,
      collectIndexInjections(peer) { return [{ kind: 'meta', peer: peer.id }]; },
    },
  };
  return {
    ctx,
    shutdown: {
      async shutdown() {
        currentStatus = 'stopped';
      },
    },
  };
}
`);

  if (layout === 'packaged') {
    fs.mkdirSync(path.join(pkgRoot, 'dsh-desktop-host'), { recursive: true });
    fs.writeFileSync(path.join(pkgRoot, 'dsh-desktop-host', 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-desktop-host',
      dependencies: {
        '@deepseek-ai/dsh': '*',
        '@deepseek-ai/dsh-app-boot': '*',
        '@deepseek-ai/dsh-host-authentication-desktop': '*',
      },
    }));
  } else {
    fs.mkdirSync(path.join(root, 'apps', 'desktop-host'), { recursive: true });
    fs.writeFileSync(path.join(root, 'apps', 'desktop-host', 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-desktop-host',
      dependencies: {
        '@deepseek-ai/dsh': '*',
        '@deepseek-ai/dsh-app-boot': '*',
        '@deepseek-ai/dsh-host-authentication-desktop': '*',
      },
    }));
  }
}

test('resolveWisleDesktopHostEntry rewrites app.asar segments to app.asar.unpacked once', () => {
  const posixAsar = '/opt/Wisle/resources/app.asar/src/main';
  assert.equal(
    path.posix.normalize(resolveWisleDesktopHostEntry(posixAsar).replace(/\\/g, '/')),
    '/opt/Wisle/resources/app.asar.unpacked/src/main/wisle-desktop-host.mjs',
  );
  const unpackedAlready = 'C:\\Wisle\\resources\\app.asar.unpacked\\src\\main';
  assert.equal(
    resolveWisleDesktopHostEntry(unpackedAlready),
    path.join(unpackedAlready, 'wisle-desktop-host.mjs'),
  );
});

test('resolveDshAnchors & missingDesktopForkPackages support packaged and source dual anchors', (t) => {
  const packaged = makeTempDir('wisle-pkg-anchor-');
  const source = makeTempDir('wisle-src-anchor-');
  t.after(() => {
    fs.rmSync(packaged, { recursive: true, force: true });
    fs.rmSync(source, { recursive: true, force: true });
  });

  const pkgCliDir = path.join(packaged, 'node_modules', '@deepseek-ai', 'dsh');
  fs.mkdirSync(path.join(pkgCliDir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(pkgCliDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh' }));
  fs.writeFileSync(path.join(pkgCliDir, 'lib', 'bin.js'), 'export {};\n');
  const pkgWebDist = path.join(packaged, 'node_modules', '@deepseek-ai', 'dsh-web-app', 'dist');
  fs.mkdirSync(pkgWebDist, { recursive: true });
  fs.writeFileSync(path.join(pkgWebDist, 'index.html'), '<html></html>');
  for (const pkg of DESKTOP_PACKAGES) {
    const rel = pkg.name.split('/');
    writeFakeForkPackage(path.join(packaged, 'node_modules', ...rel), pkg);
  }
  const pkgInfo = resolveDshAnchors(packaged);
  assert.equal(pkgInfo.present, true);
  assert.equal(pkgInfo.installed, true);
  assert.equal(pkgInfo.built, true);
  assert.ok(pkgInfo.dshAnchor.endsWith(path.join('@deepseek-ai', 'dsh', 'package.json')));
  assert.deepEqual(missingDesktopForkPackages(packaged), []);

  fs.mkdirSync(path.join(source, 'apps', 'cli', 'src'), { recursive: true });
  fs.writeFileSync(path.join(source, 'apps', 'cli', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh' }));
  fs.writeFileSync(path.join(source, 'apps', 'cli', 'src', 'bin.ts'), '');
  const srcInfo = resolveDshAnchors(source);
  assert.equal(srcInfo.present, true);
  assert.equal(srcInfo.built, false);
  assert.ok(srcInfo.dshAnchor.endsWith(path.join('apps', 'cli', 'package.json')));
});

test('DesktopHostProcess completes IPC handshake, strips secrets from env, decodes split UTF-8 logs, and stops gracefully', async (t) => {
  const dir = makeTempDir('wisle-fake-host-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const reportFile = path.join(dir, 'report.json');
  const fakeEntry = path.join(dir, 'fake-host.mjs');
  fs.writeFileSync(fakeEntry, `
import { writeFileSync } from 'node:fs';
let auth = null;
let boot = null;
process.on('message', (msg) => {
  if (msg?.type === 'desktop-auth') { auth = msg; return; }
  if (msg?.type === 'wisle-boot-config') {
    boot = msg;
    writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify({
      execArgv: process.execArgv,
      electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE,
      envSecrets: ['DSH_DESKTOP_INSTALL_TOKEN', 'DSHD_TASK_CONTROL_TOKEN', 'DSHD_PLATFORM_TOKEN', 'DSH_CAPTAIN_CLOUD_CONTROL_TOKEN'].filter((k) => k in process.env),
      authSecretLen: auth?.secret?.length,
      bootConfig: boot,
    }));
    const utf8Line = Buffer.from('桌面就绪🚀\\n', 'utf8');
    process.stdout.write(utf8Line.subarray(0, 5));
    setTimeout(() => {
      process.stdout.write(utf8Line.subarray(5));
      process.send({ type: 'ready', url: 'http://127.0.0.1:45678/', injections: ['<script></script>'] });
    }, 15);
    return;
  }
  if (msg?.type === 'shutdown') {
    process.send({ type: 'shutdown-complete' }, () => { process.disconnect(); process.exit(0); });
  }
});
process.send({ type: 'starting', runId: 'run-123' });
`);

  let killCalls = 0;
  const logs = [];
  const host = new DesktopHostProcess({
    harnessRoot: dir,
    workspace: dir,
    profile: 'web',
    patchFiles: ['a.patch.yml'],
    skipUserPlugins: true,
    host: '127.0.0.1',
    port: 45678,
    primaryRuntime: '',
    internalSecrets: {
      DSH_DESKTOP_INSTALL_TOKEN: 'install-sec',
      DSHD_TASK_CONTROL_TOKEN: 'task-sec',
      DSHD_PLATFORM_TOKEN: 'plat-sec',
      DSH_CAPTAIN_CLOUD_CONTROL_TOKEN: 'dsh_capt_sec',
      UNLISTED_SECRET_KEY: 'must-be-dropped',
    },
    env: {
      PLAIN_VAR: 'kept',
      DSH_DESKTOP_INSTALL_TOKEN: 'must-be-stripped',
      DSH_CAPTAIN_CLOUD_CONTROL_TOKEN: 'must-be-stripped-captain',
    },
    entryPath: fakeEntry,
    nodeExecutable: process.execPath,
    killProcessTree: async () => { killCalls += 1; },
    onLog: (line, level) => logs.push({ line, level }),
  });

  const ready = await host.start();
  assert.equal(ready.url, 'http://127.0.0.1:45678/');
  assert.equal(ready.baseUrl, 'http://127.0.0.1:45678');
  assert.deepEqual(ready.injections, ['<script></script>']);
  assert.match(ready.authenticationCookie, /^dsh-desktop-session=[A-Za-z0-9_-]{43}$/);
  assert.equal(logs.some((entry) => entry.line === '桌面就绪🚀' && entry.level === 'info'), true);

  await host.stop(true);
  assert.equal(killCalls, 0);

  const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  assert.equal(report.execArgv.includes('--expose-internals'), true);
  assert.equal(report.electronRunAsNode, '1');
  assert.deepEqual(report.envSecrets, []);
  assert.equal(report.authSecretLen, 43);
  assert.equal(report.bootConfig.primaryRuntime, '');
  assert.equal(report.bootConfig.skipUserPlugins, true);
  assert.deepEqual(report.bootConfig.patchFiles, ['a.patch.yml']);
  assert.equal(report.bootConfig.internalSecrets.DSH_DESKTOP_INSTALL_TOKEN, 'install-sec');
  assert.equal(report.bootConfig.internalSecrets.DSH_CAPTAIN_CLOUD_CONTROL_TOKEN, 'dsh_capt_sec');
  assert.equal(report.bootConfig.internalSecrets.UNLISTED_SECRET_KEY, undefined);
});

test('DesktopHostProcess surfaces fatal diagnostic, rejects unowned URLs, and escalates hung stop to killProcessTree', async (t) => {
  const dir = makeTempDir('wisle-host-failures-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const fatalEntry = path.join(dir, 'fatal-host.mjs');
  fs.writeFileSync(fatalEntry, `
process.on('message', (msg) => {
  if (msg?.type === 'wisle-boot-config') {
    process.send({ type: 'fatal', message: 'plugin boot failed', diagnostic: '--- startup composition ---\\nmissing-plugin' }, () => process.exit(1));
  }
});
process.send({ type: 'starting', runId: 'run-fatal' });
`);
  const fatalHost = new DesktopHostProcess({
    harnessRoot: dir,
    workspace: dir,
    entryPath: fatalEntry,
    nodeExecutable: process.execPath,
  });
  await assert.rejects(
    () => fatalHost.start(),
    (error) => {
      assert.equal(error instanceof DesktopHostFatalError, true);
      assert.equal(formatHostFailureMessage(error), 'plugin boot failed');
      assert.equal(error.message, 'plugin boot failed');
      assert.match(formatHostFailureDetail(error), /--- startup composition ---/);
      assert.match(formatHostFailureDetail(error), /missing-plugin/);
      return true;
    },
  );

  const evilUrlEntry = path.join(dir, 'evil-url-host.mjs');
  fs.writeFileSync(evilUrlEntry, `
process.on('message', (msg) => {
  if (msg?.type === 'wisle-boot-config') {
    process.send({ type: 'ready', url: 'http://evil.example:3080/' });
  }
});
process.send({ type: 'starting', runId: 'run-evil' });
`);
  const evilHost = new DesktopHostProcess({
    harnessRoot: dir,
    workspace: dir,
    entryPath: evilUrlEntry,
    nodeExecutable: process.execPath,
    shutdownTimeoutMs: 100,
  });
  await assert.rejects(() => evilHost.start(), /rejected/i);
  await evilHost.stop(false);

  const hangEntry = path.join(dir, 'hang-stop-host.mjs');
  fs.writeFileSync(hangEntry, `
const timer = setInterval(() => {}, 1000);
process.on('message', (msg) => {
  if (msg?.type === 'wisle-boot-config') {
    process.send({ type: 'ready', url: 'http://127.0.0.1:45679/' });
  }
});
process.send({ type: 'starting', runId: 'run-hang' });
`);
  let killedPid = null;
  const hangHost = new DesktopHostProcess({
    harnessRoot: dir,
    workspace: dir,
    entryPath: hangEntry,
    nodeExecutable: process.execPath,
    shutdownTimeoutMs: 120,
    killProcessTree: async (pid) => {
      killedPid = pid;
      try { process.kill(pid); } catch { /* exited */ }
    },
  });
  await hangHost.start();
  await assert.rejects(() => hangHost.stop(true), /graceful shutdown/i);
  assert.ok(typeof killedPid === 'number' && killedPid > 0);
});

test('wisle-desktop-host.mjs boots real ESM entry with dual anchors, cold-start loadProfile, zero-env secrets, and StartupError diagnostic', async (t) => {
  const dir = makeTempDir('wisle-real-esm-');
  const workspace = path.join(dir, 'ws');
  const home = path.join(dir, 'dsh-home');
  const harnessPkg = path.join(dir, 'harness-pkg');
  const harnessSrc = path.join(dir, 'harness-src');
  const reportFile = path.join(dir, 'boot-report.json');
  const pnpmDummy = path.join(dir, 'pnpm-dummy.mjs');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(pnpmDummy, 'export {};\n');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const secretJsPath = path.join(__dirname, '..', 'shared', 'secret.js');
  writeStubHarnessPackages(harnessPkg, { layout: 'packaged', recordFile: reportFile, secretJsUrl: secretJsPath });
  writeStubHarnessPackages(harnessSrc, { layout: 'source', recordFile: reportFile, secretJsUrl: secretJsPath, forceStartupError: true });

  const realHost = new DesktopHostProcess({
    harnessRoot: harnessPkg,
    workspace,
    profile: 'web',
    patchFiles: ['desktop-overlay.patch.yml'],
    skipUserPlugins: false,
    host: '0.0.0.0',
    port: 43210,
    primaryRuntime: '',
    dshHome: home,
    pnpmEntry: pnpmDummy,
    internalSecrets: {
      DSH_DESKTOP_INSTALL_TOKEN: 'real-install-token',
      DSHD_TASK_CONTROL_TOKEN: 'real-task-token',
      DSHD_PLATFORM_TOKEN: 'real-platform-token',
      DSH_CAPTAIN_CLOUD_CONTROL_TOKEN: 'dsh_capt_real_host_token',
      UNLISTED_SECRET_KEY: 'must-not-store',
    },
    env: {
      DSH_CAPTAIN_CLOUD_CONTROL_TOKEN: 'env-leak-must-strip',
    },
    nodeExecutable: process.execPath,
  });

  const ready = await realHost.start();
  assert.equal(ready.url, 'http://127.0.0.1:43210/');
  assert.equal(ready.baseUrl, 'http://127.0.0.1:43210');
  assert.deepEqual(ready.injections, [{ kind: 'meta', peer: 'desktop-peer' }]);
  assert.match(ready.authenticationCookie, /^dsh-desktop-session=[A-Za-z0-9_-]{43}$/);

  await realHost.stop(true);

  const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  assert.equal(fs.realpathSync(report.cwd), fs.realpathSync(workspace));
  assert.equal(report.profile, 'web');
  assert.equal(report.loadedKind, 'init');
  assert.ok(report.installAnchor.endsWith(path.join('node_modules', '@deepseek-ai', 'dsh', 'package.json')));
  assert.deepEqual(report.patchFiles, ['desktop-overlay.patch.yml']);
  assert.deepEqual(report.args, ['--no-open', '--host', '0.0.0.0', '--port', '43210']);
  assert.equal(report.packageManager.args[1], pnpmDummy);
  assert.equal(report.packageManager.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(report.envPrimaryRuntime, '');
  assert.equal(report.layeredPrimaryRuntime, '');
  assert.deepEqual(report.secretKeysInEnv, []);
  assert.deepEqual(report.secrets, {
    install: 'real-install-token',
    task: 'real-task-token',
    platform: 'real-platform-token',
    captain: 'dsh_capt_real_host_token',
    disallowed: '',
  });

  // Second boot with existing profiles/web/package.json hits loadProfileDirectory instead of loadProfile.
  const secondHost = new DesktopHostProcess({
    harnessRoot: harnessPkg,
    workspace,
    profile: 'web',
    skipUserPlugins: true,
    host: '127.0.0.1',
    port: 43210,
    dshHome: home,
    nodeExecutable: process.execPath,
  });
  await secondHost.start();
  await secondHost.stop(true);
  const report2 = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  assert.equal(report2.loadedKind, 'directory');

  // Source anchor + StartupError surfaces structured startup composition diagnostic.
  const failingHost = new DesktopHostProcess({
    harnessRoot: harnessSrc,
    workspace,
    profile: 'web',
    dshHome: home,
    nodeExecutable: process.execPath,
  });
  await assert.rejects(
    () => failingHost.start(),
    (error) => {
      assert.equal(error instanceof DesktopHostFatalError, true);
      assert.match(error.diagnostic, /--- startup entries ---/);
      assert.match(error.diagnostic, /--- startup composition ---/);
      assert.match(error.diagnostic, /bad-plugin/);
      return true;
    },
  );
  await failingHost.stop(false);
});

test('applyHarnessCookieToSession compatibility: DesktopHostProcess cookie matches browser auth cookie shape', async (t) => {
  const { applyHarnessCookieToSession } = require('./harness-browser-auth');
  const captured = [];
  const fakeSession = { cookies: { set: async (cookie) => captured.push(cookie) } };
  const server = http.createServer((_req, res) => res.end('ok'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const dir = makeTempDir('wisle-cookie-compat-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const desktopHome = path.join(dir, 'home');
  const workspace = path.join(dir, 'ws');
  fs.mkdirSync(desktopHome, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  setDesktopDshHome(desktopHome);
  t.after(() => clearDesktopDshHome());

  const addr = server.address();
  const origin = `http://127.0.0.1:${addr.port}`;
  const manager = new DshManager({
    loadConfig: () => ({ workspace, host: '127.0.0.1', port: addr.port }),
    ensurePackagedHarness: async () => dir,
    sourceHarnessStatus: () => ({ present: true, installed: true, built: true, root: dir, bin: path.join(dir, 'bin.js') }),
    resolveNodeBin: () => null,
    ensureGhosttyAssetsInHarness: () => ({ ok: true, roots: [dir], detail: 'ok' }),
    missingDesktopForkPackages: () => [],
    createDesktopHostProcess: () => ({
      pid: 9999,
      child: null,
      async start() {
        return {
          url: `${origin}/`,
          baseUrl: origin,
          injections: [],
          authenticationCookie: 'dsh-desktop-session=ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmno',
        };
      },
      async stop() {},
    }),
    processStartTime: async () => 'start',
    writePidFile: () => {},
    clearPidFile: () => {},
  });

  await manager.start();
  assert.equal(manager.baseUrl, origin);
  assert.equal(manager.sessionCookie, 'dsh-desktop-session=ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmno');
  const applied = await applyHarnessCookieToSession(fakeSession, manager.baseUrl, manager.sessionCookie);
  assert.equal(applied.ok, true);
  assert.equal(captured[0].name, 'dsh-desktop-session');
  assert.equal(captured[0].value, 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmno');
  await manager.stop();
  assert.equal(manager.sessionCookie, '');
});

test('missingDesktopForkPackagesAsync reads manifests concurrently and matches sync missingDesktopForkPackages', async (t) => {
  const root = makeTempDir('wisle-fork-async-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const cliDir = path.join(root, 'node_modules', '@deepseek-ai', 'dsh');
  fs.mkdirSync(path.join(cliDir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(cliDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh' }));
  fs.writeFileSync(path.join(cliDir, 'lib', 'bin.js'), 'export {};\n');

  // Populate all DESKTOP_PACKAGES except the first (missing) and second (missing entry).
  for (let i = 1; i < DESKTOP_PACKAGES.length; i += 1) {
    const pkg = DESKTOP_PACKAGES[i];
    const pkgDir = path.join(root, 'node_modules', ...pkg.name.split('/'));
    writeFakeForkPackage(pkgDir, pkg);
    if (i === 1) fs.unlinkSync(path.join(pkgDir, 'lib', 'index.js'));
  }

  const syncMissing = missingDesktopForkPackages(root);
  const asyncMissing = await missingDesktopForkPackagesAsync(root);
  assert.deepEqual(asyncMissing, syncMissing);
  assert.equal(asyncMissing.length, 2);
  assert.equal(asyncMissing[0], DESKTOP_PACKAGES[0].name);
  assert.equal(asyncMissing[1], `${DESKTOP_PACKAGES[1].name}/lib/index.js`);
});

test('wisle-desktop-host.mjs import closure is shipped via build.asarUnpack', () => {
  const root = path.join(__dirname, '..', '..');
  const pkg = require('../../package.json');
  const unpacked = new Set(pkg.build.asarUnpack);
  const reachable = localImportClosure(root, path.join(root, 'src', 'main', 'wisle-desktop-host.mjs'));
  for (const rel of reachable) {
    assert.ok(unpacked.has(rel), `${rel} is imported by wisle-desktop-host.mjs but missing from build.asarUnpack`);
  }
});

test('DesktopHostFatalError and DesktopHostUncleanExitError separate concise summary from verbose diagnostic detail', () => {
  const hostMessage = [
    'dsh: startup failed: 3 required plugins did not activate',
    '',
    'Failed plugins (3):',
    '  web-startup',
    '    Package: @deepseek-ai/dsh-web-app/startup',
    "    failed to import: Error [ERR_MODULE_NOT_FOUND]: Cannot find module 'C:\\repo\\lib\\public-url-D_dMK-yI.js' imported from C:\\repo\\lib\\startup.js",
    '        at finalizeResolution (node:internal/modules/esm/resolve:274:11)',
    '        at moduleResolve (node:internal/modules/esm/resolve:864:18)',
  ].join('\n');
  const hugeDiagnostic = `--- startup entries ---\n${'x'.repeat(60_000)}`;

  const fatal = new DesktopHostFatalError(hostMessage, hugeDiagnostic);
  assert.equal(fatal.hostMessage, hostMessage);
  assert.equal(fatal.diagnostic, hugeDiagnostic);
  assert.equal(fatal.message, fatal.summary);
  assert.equal(formatHostFailureMessage(fatal), fatal.summary);
  assert.ok(fatal.summary.length <= 220);
  assert.equal(fatal.summary.includes('\n'), false);
  assert.match(fatal.summary, /startup failed: 3 required plugins did not activate/);
  assert.match(fatal.summary, /public-url-D_dMK-yI\.js/);
  assert.doesNotMatch(fatal.summary, /at finalizeResolution/);
  assert.doesNotMatch(fatal.summary, /--- startup entries ---/);
  const fatalDetail = formatHostFailureDetail(fatal);
  assert.ok(fatalDetail.includes(hostMessage));
  assert.ok(fatalDetail.includes('--- startup entries ---'));

  const outputTail = Array.from({ length: 40 }, (_, i) => `stderr line ${i + 1}`).join('\n');
  const unclean = new DesktopHostUncleanExitError(1, null, `Error: boom\n    at main (app.js:1:1)\n${outputTail}`);
  assert.equal(unclean.message, unclean.summary);
  assert.ok(formatHostFailureMessage(unclean).length <= 220);
  assert.equal(formatHostFailureMessage(unclean).includes('\n'), false);
  assert.match(formatHostFailureMessage(unclean), /Desktop host exited unexpectedly \(code 1\): Error: boom/);
  assert.match(formatHostFailureDetail(unclean), /stderr line 40/);
});

test('wisle-desktop-host keeps nodeBinDir out of global Host PATH and avoids duplicate Path/PATH keys in packageManager.env', async (t) => {
  const tmp = makeTempDir('wisle-host-path-iso-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const harnessDir = path.join(tmp, 'harness');
  const workspace = path.join(tmp, 'workspace');
  const dshHome = path.join(tmp, 'dsh-home');
  const nodeBinDir = path.join(tmp, 'runtime-bin');
  const pnpmEntry = path.join(tmp, 'pnpm.mjs');
  const recordFile = path.join(tmp, 'record.json');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(nodeBinDir, { recursive: true });
  fs.writeFileSync(pnpmEntry, 'export default {};\n');
  const secretJsUrl = path.join(__dirname, '..', 'shared', 'secret.js');
  writeStubHarnessPackages(harnessDir, { layout: 'packaged', recordFile, secretJsUrl });

  const host = new DesktopHostProcess({
    harnessRoot: harnessDir,
    workspace,
    dshHome,
    nodeBinDir,
    pnpmEntry,
    nodeExecutable: process.execPath,
    timeoutMs: 15_000,
  });
  try {
    await host.start();
  } finally {
    await host.stop(true);
  }

  const recorded = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
  assert.equal(recorded.hostPathValue.includes(nodeBinDir), false, 'nodeBinDir must not pollute global Host PATH');
  const pmEnv = recorded.packageManager?.env || {};
  const pmPathKeys = Object.keys(pmEnv).filter((k) => k.toLowerCase() === 'path');
  assert.equal(pmPathKeys.length, 1, `expected single Path/PATH key in packageManager.env, got ${JSON.stringify(pmPathKeys)}`);
  assert.equal(pmEnv[pmPathKeys[0]].split(path.delimiter)[0], nodeBinDir);
  assert.equal(pmEnv.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(pmEnv.DSH_DESKTOP_NODE_EXECUTABLE, process.execPath);
});
