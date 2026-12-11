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
  buildDesktopHostOptions,
  missingDesktopForkPackages,
} = require('./desktop-host-process');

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

function writeStubHarnessPackages(root, {
  layout,
  recordFile,
  secretJsUrl,
  forceStartupError = false,
  missingTaskServices = false,
  enableProtocolFixtures = false,
}) {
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

  const pluginManagerDir = path.join(pkgRoot, 'dsh-plugin-manager');
  fs.mkdirSync(pluginManagerDir, { recursive: true });
  fs.writeFileSync(path.join(pluginManagerDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-plugin-manager',
    type: 'module',
    exports: { './diagnostic': './diagnostic.js' },
  }));
  fs.writeFileSync(path.join(pluginManagerDir, 'diagnostic.js'), `
export function parsePluginOperationRecord(value) {
  if (!value || typeof value !== 'object' || typeof value.runId !== 'string' || !value.operation) return undefined;
  return { runId: value.runId, operation: value.operation, transportDropped: value.transportDropped ?? 0 };
}
`);

  const workspacePathDir = path.join(pkgRoot, 'dsh-util-workspace-path');
  fs.mkdirSync(workspacePathDir, { recursive: true });
  fs.writeFileSync(path.join(workspacePathDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-util-workspace-path',
    type: 'module',
    exports: { '.': './index.js' },
  }));
  fs.writeFileSync(path.join(workspacePathDir, 'index.js'), `
export function parseFileAddress(address) {
  if (typeof address !== 'string' || !address.startsWith('session://')) return undefined;
  const rest = address.slice('session://'.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return undefined;
  return { scope: 'session', sessionId: rest.slice(0, slash), path: rest.slice(slash + 1) };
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
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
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
  const secretKeysInEnv = ['DSH_DESKTOP_INSTALL_TOKEN', 'DSHD_TASK_CONTROL_TOKEN', 'DSHD_PLATFORM_TOKEN']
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
    envPrimaryRuntime: process.env.DSH_PRIMARY_RUNTIME,
    layeredPrimaryRuntime: options.environment?.DSH_PRIMARY_RUNTIME,
    secretKeysInEnv,
    secrets: {
      install: internalSecret('DSH_DESKTOP_INSTALL_TOKEN'),
      task: internalSecret('DSHD_TASK_CONTROL_TOKEN'),
      platform: internalSecret('DSHD_PLATFORM_TOKEN'),
    },
    execArgv: process.execArgv,
    electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE,
  }));
  let currentStatus = 'running';
  const listeners = new Map();
  const effectDisposers = [];
  const emitEvent = (name, ...args) => {
    for (const fn of listeners.get(name) || []) fn(...args);
  };
  const fsService = {
    async lstat(rel, { cwd }) {
      const full = resolve(cwd, rel);
      const st = statSync(full);
      return { type: st.isFile() ? 'file' : 'dir' };
    },
    async resolve(rel, { cwd = process.cwd() } = {}) {
      const full = resolve(cwd, rel);
      return { targetKey: full, full };
    },
    processPath(target) { return target.full; },
    processPathFromHostPath(p) { return p; },
    async stat(target) {
      const st = statSync(target.full);
      return { type: st.isFile() ? 'file' : 'dir', size: st.size, version: String(st.mtimeMs) };
    },
    async readByteRange(target, { offset, length }, signal) {
      if (target.full.endsWith('slow.txt')) {
        await new Promise((res, rej) => {
          const timer = setTimeout(res, 10_000);
          signal?.addEventListener('abort', () => { clearTimeout(timer); rej(new Error('aborted')); }, { once: true });
        });
      }
      const buf = readFileSync(target.full);
      return buf.subarray(offset, offset + length);
    },
  };
  const workspaceFiles = {
    async scopeOf(sessionId) {
      if (sessionId !== 'sess-1') return undefined;
      return { workspaceRoot: process.cwd() };
    },
  };
  const ctx = {
    _authReader: null,
    get(name) {
      if (${missingTaskServices ? 'true' : 'false'}) {
        if (name === 'agents' || name === 'jobs') return undefined;
      }
      if (name === 'agents') return { list: () => [{ id: 'agent-1', status: currentStatus, inbox: { nextTurn: [], nextStep: [] } }] };
      if (name === 'jobs') return { list: () => [] };
      if (name === 'fs') return fsService;
      if (name === 'workspaceFiles') return workspaceFiles;
      return undefined;
    },
    effect(fn) {
      const disposer = fn();
      if (typeof disposer === 'function') effectDisposers.push(disposer);
    },
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(fn);
    },
    inject(deps, cb) {
      if (!${enableProtocolFixtures ? 'true' : 'false'}) return;
      if (Array.isArray(deps) && deps.includes('deepseekAccount')) {
        const accountCtx = {
          deepseekAccount: {
            async *watch(signal) {
              yield { status: 'signed-in' };
              await new Promise((res) => {
                if (signal.aborted) { res(); return; }
                signal.addEventListener('abort', () => res(), { once: true });
              });
            },
            async getPlatformSession() {
              return { token: 'plat-tok-123', origin: 'https://platform.deepseek.com', userId: 'u-1' };
            },
          },
          effect: ctx.effect,
          logger: () => ({ warn() {} }),
        };
        cb(accountCtx);
      }
    },
    async waterfall() { return [{ kind: 'schedule' }]; },
    plugin(pluginObj, cfg) {
      const fn = typeof pluginObj === 'function' ? pluginObj : pluginObj.apply;
      fn(ctx, cfg);
      if (${enableProtocolFixtures ? 'true' : 'false'}) {
        setTimeout(() => {
          emitEvent('plugin-manager/operation', {
            id: 'op-1',
            stage: 'install',
            phase: 'settled',
            target: '@deepseek-ai/demo',
            application: 'applied',
          });
        }, 10);
      }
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
        for (const disposer of effectDisposers.splice(0)) {
          await disposer();
        }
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
        '@deepseek-ai/dsh-plugin-manager': '*',
        '@deepseek-ai/dsh-util-workspace-path': '*',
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
        '@deepseek-ai/dsh-plugin-manager': '*',
        '@deepseek-ai/dsh-util-workspace-path': '*',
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

test('DesktopHostProcess completes IPC handshake, strips secrets from env, correlates controls, and stops gracefully', async (t) => {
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
      envSecrets: ['DSH_DESKTOP_INSTALL_TOKEN', 'DSHD_TASK_CONTROL_TOKEN', 'DSHD_PLATFORM_TOKEN'].filter((k) => k in process.env),
      authSecretLen: auth?.secret?.length,
      bootConfig: boot,
    }));
    process.send({ type: 'ready', url: 'http://127.0.0.1:45678/', injections: ['<script></script>'] });
    return;
  }
  if (msg?.type === 'update-tasks') {
    process.send({ type: 'update-tasks', requestId: msg.requestId, active: msg.action === 'lock' });
    return;
  }
  if (msg?.type === 'quit-inspection') {
    process.send({ type: 'quit-inspection', requestId: msg.requestId, activeTasks: true, scheduledTasks: false });
    return;
  }
  if (msg?.type === 'shutdown') {
    process.send({ type: 'shutdown-complete' }, () => { process.disconnect(); process.exit(0); });
  }
});
process.send({ type: 'starting', runId: 'run-123' });
`);

  let killCalls = 0;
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
    },
    env: {
      PLAIN_VAR: 'kept',
      DSH_DESKTOP_INSTALL_TOKEN: 'must-be-stripped',
    },
    entryPath: fakeEntry,
    nodeExecutable: process.execPath,
    killProcessTree: async () => { killCalls += 1; },
  });

  const ready = await host.start();
  assert.equal(ready.url, 'http://127.0.0.1:45678/');
  assert.equal(ready.baseUrl, 'http://127.0.0.1:45678');
  assert.deepEqual(ready.injections, ['<script></script>']);
  assert.match(ready.authenticationCookie, /^dsh-desktop-session=[A-Za-z0-9_-]{43}$/);

  const lockReply = await host.updateTasks('lock');
  assert.equal(lockReply.active, true);
  const quitReply = await host.inspectQuit();
  assert.equal(quitReply.activeTasks, true);
  assert.equal(quitReply.scheduledTasks, false);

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
      assert.match(formatHostFailureMessage(error), /missing-plugin/);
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
    },
    nodeExecutable: process.execPath,
  });

  const ready = await realHost.start();
  assert.equal(ready.url, 'http://127.0.0.1:43210/');
  assert.equal(ready.baseUrl, 'http://127.0.0.1:43210');
  assert.deepEqual(ready.injections, [{ kind: 'meta', peer: 'desktop-peer' }]);
  assert.match(ready.authenticationCookie, /^dsh-desktop-session=[A-Za-z0-9_-]{43}$/);

  const updateRes = await realHost.updateTasks('inspect');
  assert.equal(updateRes.active, true);
  const quitRes = await realHost.inspectQuit();
  assert.equal(quitRes.activeTasks, true);
  assert.equal(quitRes.scheduledTasks, true);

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

test('wisle-desktop-host.mjs fails closed when agents/jobs services are unavailable', async (t) => {
  const dir = makeTempDir('wisle-fail-closed-');
  const workspace = path.join(dir, 'ws');
  const home = path.join(dir, 'dsh-home');
  const harnessPkg = path.join(dir, 'harness-pkg');
  const reportFile = path.join(dir, 'boot-report.json');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const secretJsPath = path.join(__dirname, '..', 'shared', 'secret.js');
  writeStubHarnessPackages(harnessPkg, {
    layout: 'packaged',
    recordFile: reportFile,
    secretJsUrl: secretJsPath,
    missingTaskServices: true,
  });

  const host = new DesktopHostProcess({
    harnessRoot: harnessPkg,
    workspace,
    profile: 'web',
    host: '127.0.0.1',
    port: 43210,
    dshHome: home,
    nodeExecutable: process.execPath,
  });

  await host.start();
  const inspectReply = await host.updateTasks('inspect');
  assert.equal(inspectReply.active, true);
  assert.match(inspectReply.error, /desktop update: task services are unavailable/);

  const lockReply = await host.updateTasks('lock');
  assert.equal(lockReply.active, true);
  assert.match(lockReply.error, /desktop update: task services are unavailable/);

  const quitReply = await host.inspectQuit();
  assert.equal(quitReply.activeTasks, true);
  assert.equal(quitReply.scheduledTasks, false);
  assert.match(quitReply.error, /desktop quit: task services are unavailable/);

  await host.stop(true);
});

test('wisle-desktop-host.mjs and DesktopHostProcess handle plugin-operation, platform-session, and file-drag protocols end-to-end', async (t) => {
  const { createHash } = require('node:crypto');
  const dir = makeTempDir('wisle-protocols-');
  const workspace = path.join(dir, 'ws');
  const home = path.join(dir, 'dsh-home');
  const harnessPkg = path.join(dir, 'harness-pkg');
  const reportFile = path.join(dir, 'boot-report.json');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const sampleFile = path.join(workspace, 'hello.txt');
  const slowFile = path.join(workspace, 'slow.txt');
  fs.writeFileSync(sampleFile, 'hello wisle drag\n');
  fs.writeFileSync(slowFile, 'slow content\n');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const secretJsPath = path.join(__dirname, '..', 'shared', 'secret.js');
  writeStubHarnessPackages(harnessPkg, {
    layout: 'packaged',
    recordFile: reportFile,
    secretJsUrl: secretJsPath,
    enableProtocolFixtures: true,
  });

  const pluginOps = [];
  const platformSessions = [];
  const builtOpts = buildDesktopHostOptions({
    launch: { harnessRoot: harnessPkg, host: '127.0.0.1', port: 43210 },
    config: { workspace },
    options: { profile: 'web' },
    env: { DSH_HOME: home },
    harnessRootFallback: harnessPkg,
    pnpmEntry: null,
    internalSecrets: {},
    onLog: () => {},
    onExit: () => {},
    onPluginOperation: (record) => pluginOps.push(record),
    onPlatformSession: (session) => platformSessions.push(session),
  });
  assert.equal(typeof builtOpts.onPluginOperation, 'function');
  assert.equal(typeof builtOpts.onPlatformSession, 'function');

  const host = new DesktopHostProcess({
    ...builtOpts,
    nodeExecutable: process.execPath,
  });

  await host.start();
  const waitUntil = async (pred, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error('Timed out waiting for host IPC event');
  };
  await waitUntil(() => pluginOps.length >= 1 && platformSessions.some((s) => s && s.token === 'plat-tok-123'));
  assert.equal(pluginOps[0].operation.target, '@deepseek-ai/demo');
  assert.equal(pluginOps[0].transportDropped, 0);
  assert.equal(typeof pluginOps[0].runId, 'string');
  assert.equal(platformSessions[0].token, 'plat-tok-123');

  const expectedHash = createHash('sha256').update('hello wisle drag\n').digest('hex');
  const dragReply = await host.requestFileDragResource('session://sess-1/hello.txt');
  assert.equal(dragReply.error, undefined);
  assert.equal(fs.realpathSync(dragReply.resource.path), fs.realpathSync(sampleFile));
  assert.equal(dragReply.resource.size, Buffer.byteLength('hello wisle drag\n'));
  assert.equal(dragReply.resource.sha256, expectedHash);

  const slowReq = host.requestFileDragResource('session://sess-1/slow.txt');
  assert.equal(typeof slowReq.requestId, 'number');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(host.cancelFileDrag(slowReq.requestId), true);
  const cancelledReply = await slowReq;
  assert.equal(cancelledReply.resource, null);
  assert.match(cancelledReply.error, /unavailable/i);

  await host.stop(true);
  assert.equal(platformSessions[platformSessions.length - 1], null);
});
