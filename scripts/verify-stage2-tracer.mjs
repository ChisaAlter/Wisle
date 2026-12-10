#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createUniqueDir, safeRemove } from '../src/shared/fs-safe.js';
import { killProcessTree, spawnTreeOptions } from '../src/shared/process-tree.js';
import { materializeRuntimeLinksAsync } from '../src/shared/runtime-links.js';
import { electronSpawnEnv, initGitWorkspace, reservePort, writeSmokeConfig } from './smoke-workspace.mjs';

const require = createRequire(import.meta.url);
const { assertExecutableIntegrity, formatWindowsProcessFailure } = require('./lib/windows-integrity.cjs');
const { tarCommand } = require('../src/main/harness-extract');

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REQUIRED_GATE3_PLUGINS = [
  { id: 'dsh-task-control', match: /dsh-task-control/i },
  { id: 'dsh-usage-panel', match: /dsh-usage-panel/i },
  { id: 'dsh-im', match: /dsh-im/i },
  { id: 'dsh-whale', match: /dsh-whale/i },
  { id: 'dsh-remote', match: /dsh-remote/i },
  { id: 'dsh-pad', match: /dsh-pad/i },
  { id: 'dsh-market', match: /market/i },
  { id: 'office', match: /office/i },
];

/** @typedef {ReturnType<typeof createProcessTracker>} ProcessTracker */
/** @typedef {{ rootDir: string, tracker: ProcessTracker, exePath: string, resourcesDir: string, harnessRoot: string }} SuiteContext */

/** @param {string[]} argv */
function parseArgs(argv) {
  let exePath = '';
  let keepFailed = false;
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') help = true;
    else if (arg === '--keep-failed') keepFailed = true;
    else if (arg === '--exe' && argv[i + 1]) exePath = path.resolve(argv[++i]);
    else if (arg.startsWith('--exe=')) exePath = path.resolve(arg.slice('--exe='.length));
    else throw new Error(`Unknown or incomplete argument: ${arg}`);
  }
  return { exePath: exePath || defaultPackagedExe(), keepFailed, help };
}

/** @returns {string} */
function defaultPackagedExe() {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const product = String(pkg.productName || 'Wisle');
  if (process.platform === 'win32') return path.join(REPO_ROOT, 'dist', 'win-unpacked', `${product}.exe`);
  if (process.platform === 'darwin') {
    const appExe = path.join(`${product}.app`, 'Contents', 'MacOS', product);
    for (const dir of ['mac-arm64', 'mac-universal', 'mac']) {
      const candidate = path.join(REPO_ROOT, 'dist', dir, appExe);
      if (fs.existsSync(candidate)) return candidate;
    }
    return path.join(REPO_ROOT, 'dist', 'mac', appExe);
  }
  return path.join(REPO_ROOT, 'dist', 'linux-unpacked', product.toLowerCase());
}

/** @param {string} exePath */
function resolveResourcesDir(exePath) {
  return process.platform === 'darwin'
    ? path.resolve(path.dirname(exePath), '..', 'Resources')
    : path.join(path.dirname(exePath), 'resources');
}

/**
 * @param {string} homeRoot
 * @param {string} dshHome
 * @param {string} exePath
 * @param {Record<string, string | undefined>} [extra]
 * @returns {Record<string, string>}
 */
function buildIsolatedEnv(homeRoot, dshHome, exePath, extra = {}) {
  const env = /** @type {Record<string, string>} */ ({ ...process.env });
  delete env.DSHD_HOME;
  delete env.DSH_HOME;
  delete env.NODE_OPTIONS;
  const appData = path.join(homeRoot, 'AppData', 'Roaming');
  const localAppData = path.join(homeRoot, 'AppData', 'Local');
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });
  fs.mkdirSync(dshHome, { recursive: true });
  Object.assign(env, {
    HOME: homeRoot, USERPROFILE: homeRoot, APPDATA: appData, LOCALAPPDATA: localAppData,
    DSH_HOME: dshHome, NO_PROXY: '127.0.0.1,localhost', DSH_DESKTOP_NODE_EXECUTABLE: exePath,
  });
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function createProcessTracker() {
  const pids = new Set();
  return {
    /** @param {import('node:child_process').ChildProcess} child */
    track(child) {
      if (typeof child.pid === 'number' && child.pid > 0) {
        const pid = child.pid;
        pids.add(pid);
        child.once('exit', () => { pids.delete(pid); });
      }
      return child;
    },
    async cleanupAll() {
      await Promise.all([...pids].map(async (pid) => {
        try { await killProcessTree(pid, { graceMs: 3000 }); }
        catch (err) { console.warn(`清理子进程树 ${pid} 失败：${err instanceof Error ? err.message : String(err)}`); }
        finally { pids.delete(pid); }
      }));
    },
  };
}

/**
 * @template T
 * @param {string} prefix
 * @param {boolean} keepFailed
 * @param {(ctx: { rootDir: string, tracker: ProcessTracker }) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withOwnedTempRoot(prefix, keepFailed, fn) {
  const rootDir = createUniqueDir(os.tmpdir(), prefix);
  const tracker = createProcessTracker();
  let failed = false;
  try { return await fn({ rootDir, tracker }); }
  catch (error) { failed = true; throw error; }
  finally {
    await tracker.cleanupAll();
    if (failed && keepFailed) console.error(`保留失败现场目录：${rootDir}`);
    else await safeRemove(rootDir);
  }
}

/**
 * @param {ProcessTracker} tracker
 * @param {string} binary
 * @param {string[]} args
 * @param {{ cwd: string, env: Record<string, string>, timeoutMs?: number, label: string }} options
 * @returns {Promise<{ status: number | null, stdout: string, stderr: string }>}
 */
function runTrackedCommand(tracker, binary, args, options) {
  return new Promise((resolve, reject) => {
    const child = tracker.track(spawn(binary, args, {
      cwd: options.cwd, env: options.env, ...spawnTreeOptions(), stdio: 'pipe', windowsHide: true,
    }));
    const out = /** @type {Buffer[]} */ ([]);
    const err = /** @type {Buffer[]} */ ([]);
    const timeoutMs = options.timeoutMs ?? 60_000;
    const timer = setTimeout(() => {
      void killProcessTree(child.pid || 0).catch((e) => console.warn(`超时终止失败：${String(e)}`));
      reject(new Error(`${options.label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => out.push(chunk));
    child.stderr?.on('data', (chunk) => err.push(chunk));
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', (status) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8');
      if (status !== 0) {
        reject(new Error(formatWindowsProcessFailure({ status, stdout, stderr }, { label: options.label, binary, cwd: options.cwd })));
        return;
      }
      resolve({ status, stdout, stderr });
    });
  });
}

/** @param {string} resourcesDir @param {string} destDir */
async function extractPackagedHarness(resourcesDir, destDir) {
  const archive = path.join(resourcesDir, 'vendor', 'deepseek-harness.tar');
  if (!fs.existsSync(archive)) throw new Error(`Missing packaged harness archive: ${archive}`);
  fs.mkdirSync(destDir, { recursive: true });
  execFileSync(tarCommand(), ['-xf', archive, '-C', destDir], { stdio: 'pipe', windowsHide: true });
  await materializeRuntimeLinksAsync(destDir);
  return destDir;
}

/** @param {string} exePath @param {string} resourcesDir */
function assertPackagedLayout(exePath, resourcesDir) {
  assertExecutableIntegrity(exePath);
  const obsoleteNode = path.join(resourcesDir, process.platform === 'win32' ? 'node.exe' : 'node');
  if (fs.existsSync(obsoleteNode)) throw new Error(`Unexpected standalone Node binary: ${obsoleteNode}`);
  for (const name of ['node', 'node.cmd']) {
    const script = path.join(resourcesDir, 'runtime', 'bin', name);
    if (!fs.existsSync(script)) throw new Error(`Missing runtime/bin launcher: ${script}`);
  }
}

const GATE1_PROBE_SCRIPT = `
  const path = require('node:path');
  const { createRequire } = require('node:module');
  const [resourcesDir, harnessRoot] = process.argv.slice(1);
  if (!process.versions.electron) throw new Error('expected ELECTRON_RUN_AS_NODE=1');
  const Database = require(path.join(resourcesDir, 'vendor', 'dshd-remote', 'node_modules', 'better-sqlite3'));
  const db = new Database(':memory:');
  db.exec("CREATE TABLE probe (id INTEGER PRIMARY KEY, val TEXT); INSERT INTO probe (val) VALUES ('STAGE2_SQLITE');");
  const row = db.prepare('SELECT val FROM probe').get();
  db.close();
  if (!row || row.val !== 'STAGE2_SQLITE') throw new Error('better-sqlite3 round-trip failed');

  const koffi = require(path.join(resourcesDir, 'app.asar.unpacked', 'node_modules', 'koffi'));
  const pid = process.platform === 'win32'
    ? koffi.load('kernel32.dll').func('uint32_t __stdcall GetCurrentProcessId()')()
    : koffi.load(process.platform === 'darwin' ? 'libSystem.B.dylib' : 'libc.so.6').func('int getpid()')();
  if (pid !== process.pid) throw new Error('koffi pid mismatch');

  const hostReq = createRequire(path.join(harnessRoot, 'apps', 'desktop-host', 'package.json'));
  const { requireBuiltin } = createRequire(hostReq.resolve('@deepseek-ai/dsh-app-boot/package.json'))('node-addon-require-builtin');
  if (!requireBuiltin('internal/modules/esm/loader') || !requireBuiltin('internal/bootstrap/realm')) {
    throw new Error('node-addon-require-builtin failed');
  }
  (async () => {
    const sharp = require(path.join(resourcesDir, 'vendor', 'dsh-im', 'node_modules', 'sharp'));
    const png = await sharp({ create: { width: 1, height: 1, channels: 4, background: { r: 12, g: 34, b: 56, alpha: 1 } } }).png().toBuffer();
    const { data } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
    if (!data.equals(Buffer.from([12, 34, 56, 255]))) throw new Error('sharp round-trip failed');
    const pty = require(path.join(resourcesDir, 'app.asar.unpacked', 'node_modules', 'node-pty'));
    const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
    const args = process.platform === 'win32' ? ['/d', '/c', 'echo STAGE2_OK'] : ['-c', 'echo STAGE2_OK'];
    const ptyOut = await new Promise((resolve, reject) => {
      let text = '';
      const term = pty.spawn(shell, args, { name: 'xterm-256color', cols: 80, rows: 24, cwd: process.cwd() });
      const timer = setTimeout(() => { try { term.kill(); } catch {} reject(new Error('node-pty timeout: ' + text)); }, 15000);
      term.onData((chunk) => {
        text += chunk;
        if (text.includes('STAGE2_OK')) { clearTimeout(timer); try { term.kill(); } catch {} resolve(text); }
      });
      term.onExit(() => { if (text.includes('STAGE2_OK')) { clearTimeout(timer); resolve(text); } });
    });
    process.stdout.write(JSON.stringify({ ok: true, sqlite: row.val, pty: ptyOut.trim() }));
  })().catch((err) => { console.error(err); process.exitCode = 1; });
`;

/** @param {SuiteContext} ctx */
async function runGate1NativeModules(ctx) {
  const env = buildIsolatedEnv(path.join(ctx.rootDir, 'g1-home'), path.join(ctx.rootDir, 'g1-dsh-home'), ctx.exePath, { ELECTRON_RUN_AS_NODE: '1' });
  const res = await runTrackedCommand(ctx.tracker, ctx.exePath, ['--expose-internals', '-e', GATE1_PROBE_SCRIPT, ctx.resourcesDir, ctx.harnessRoot], {
    cwd: ctx.resourcesDir, env, timeoutMs: 45_000, label: 'Gate 1 native module check',
  });
  const parsed = JSON.parse(res.stdout.trim());
  if (!parsed.ok) throw new Error(`Gate 1 unexpected payload: ${res.stdout}`);
  console.log('[Gate 1] PASS better-sqlite3 + sharp + node-pty(kill) + koffi + requireBuiltin');
}

/**
 * @template T
 * @param {ProcessTracker} tracker
 * @param {{ exePath: string, args: string[], cwd: string, env: Record<string, string>, bootConfig?: Record<string, any> | null, label: string }} spec
 * @param {(ready: { url: string, authValue: string }) => Promise<T>} onReady
 * @returns {Promise<T>}
 */
async function withHostIpcSession(tracker, spec, onReady) {
  const authValue = randomBytes(32).toString('base64url');
  const child = tracker.track(spawn(spec.exePath, spec.args, {
    cwd: spec.cwd, env: { ...spec.env, ELECTRON_RUN_AS_NODE: '1' }, ...spawnTreeOptions(),
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true,
  }));
  const logs = /** @type {string[]} */ ([]);
  child.stdout?.on('data', (c) => logs.push(c.toString('utf8')));
  child.stderr?.on('data', (c) => logs.push(c.toString('utf8')));
  let shutdownDone = false;
  let settledReady = false;
  const exitPromise = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const ready = await /** @type {Promise<{ url: string }>} */ (new Promise((resolve, reject) => {
    /** @param {unknown} err */
    const fail = (err) => { if (!settledReady) { settledReady = true; clearTimeout(timer); reject(err); } };
    const timer = setTimeout(() => fail(new Error(`${spec.label} ready timeout\n${logs.join('').slice(-2000)}`)), 90_000);
    child.on('message', (/** @type {any} */ msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'starting') {
        child.send({ type: 'desktop-auth', secret: authValue });
        if (spec.bootConfig) child.send({ type: 'wisle-boot-config', ...spec.bootConfig });
      } else if (msg.type === 'ready') { settledReady = true; clearTimeout(timer); resolve(msg); }
      else if (msg.type === 'fatal') fail(new Error(`${spec.label} fatal: ${msg.message}\n${msg.diagnostic || ''}`));
      else if (msg.type === 'shutdown-complete') shutdownDone = true;
    });
    void exitPromise.then(({ code, signal }) => fail(new Error(`${spec.label} exited prematurely code=${code} signal=${signal}\n${logs.join('').slice(-2000)}`)), fail);
  }));
  const outcome = await onReady({ url: ready.url, authValue });
  const ackPromise = shutdownDone ? Promise.resolve() : new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${spec.label} shutdown-complete timeout`)), 15_000);
    child.on('message', (/** @type {any} */ msg) => {
      if (msg && typeof msg === 'object' && msg.type === 'shutdown-complete') { shutdownDone = true; clearTimeout(timer); resolve(undefined); }
    });
  });
  child.send({ type: 'shutdown' });
  await ackPromise;
  const exit = await exitPromise;
  if (exit.code !== 0) throw new Error(`${spec.label} exited with code ${exit.code}`);
  return outcome;
}

/** @param {SuiteContext} ctx */
async function runGate2OfficialDesktopHost(ctx) {
  const gateDir = path.join(ctx.rootDir, 'gate2');
  const dshHome = path.join(gateDir, 'dsh-home');
  const projectDir = path.join(dshHome, 'profiles', 'desktop');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(projectDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop', private: true,
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
  }, null, 2));
  fs.writeFileSync(path.join(projectDir, 'cordis.patch.yml'), '[]\n');
  const env = buildIsolatedEnv(path.join(gateDir, 'home'), dshHome, ctx.exePath, { DSH_PRIMARY_RUNTIME: path.join(ctx.resourcesDir, 'runtime', 'primary-runtime') });
  const args = [
    '--expose-internals', path.join(ctx.harnessRoot, 'apps', 'desktop-host', 'lib', 'index.js'),
    ctx.harnessRoot, projectDir, env.DSH_PRIMARY_RUNTIME,
    path.join(ctx.resourcesDir, 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'),
    path.join(ctx.resourcesDir, 'runtime', 'bin'),
  ];
  await withHostIpcSession(ctx.tracker, { exePath: ctx.exePath, args, cwd: projectDir, env, label: 'Gate 2 official desktop-host' }, async ({ url, authValue }) => {
    const unauth = await fetch(url);
    if (unauth.status !== 401) throw new Error(`Gate 2 unauthenticated HTTP expected 401, got ${unauth.status}`);
    const res = await fetch(url, { headers: { Cookie: `dsh-desktop-session=${authValue}` } });
    if (res.status !== 200) throw new Error(`Gate 2 HTTP expected 200, got ${res.status}`);
    const html = await res.text();
    if (!/<html/i.test(html) || !html.includes('__DSH_BOOT_READY__')) throw new Error('Gate 2 HTML response missing __DSH_BOOT_READY__');
    if (!fs.existsSync(projectDir)) throw new Error('Gate 2 missing profiles/desktop');
  });
  console.log('[Gate 2] PASS official apps/desktop-host/lib/index.js IPC + 401/200 + graceful shutdown');
}

/** @param {number} rootPid @returns {Array<{ pid: number, ppid: number, exe: string, cmd: string }>} */
function listDescendantProcesses(rootPid) {
  if (process.platform === 'win32') {
    const script = [
      `$procs = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine;`,
      `$q = [System.Collections.Generic.Queue[int]]::new(); $q.Enqueue(${rootPid}); $seen = [System.Collections.Generic.HashSet[int]]::new(); $out = @();`,
      `while ($q.Count -gt 0) { $cur = $q.Dequeue(); if (-not $seen.Add($cur)) { continue };`,
      `  foreach ($p in $procs) { if ($p.ParentProcessId -eq $cur) { $q.Enqueue([int]$p.ProcessId);`,
      `    $out += [pscustomobject]@{ pid = [int]$p.ProcessId; ppid = [int]$p.ParentProcessId; exe = [string]$p.ExecutablePath; cmd = [string]$p.CommandLine } } } };`,
      `$out | ConvertTo-Json -Compress`,
    ].join(' ');
    const raw = execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8', stdio: 'pipe', windowsHide: true }).trim();
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [parsed];
  }
  const rows = execFileSync('ps', ['-eo', 'pid=,ppid=,comm=,args='], { encoding: 'utf8', stdio: 'pipe' })
    .split('\n').map((l) => /^(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(l.trim())).filter(Boolean)
    .map((m) => ({ pid: Number(/** @type {RegExpExecArray} */ (m)[1]), ppid: Number(/** @type {RegExpExecArray} */ (m)[2]), exe: /** @type {RegExpExecArray} */ (m)[3], cmd: /** @type {RegExpExecArray} */ (m)[4] }));
  const q = [rootPid];
  const seen = new Set([rootPid]);
  const out = [];
  while (q.length > 0) {
    const cur = q.shift();
    for (const row of rows) {
      if (row.ppid === cur && !seen.has(row.pid)) { seen.add(row.pid); q.push(row.pid); out.push(row); }
    }
  }
  return out;
}

/** @template T @param {string} wsUrl @param {(send: (method: string, params?: Record<string, any>) => Promise<any>) => Promise<T>} fn @returns {Promise<T>} */
async function withCdpSocket(wsUrl, fn) {
  const ws = new WebSocket(wsUrl);
  let nextId = 1;
  /** @type {Map<number, { resolve: (value: any) => void, reject: (error: Error) => void, timer: ReturnType<typeof setTimeout> }>} */
  const pending = new Map();
  /** @param {Error} err */
  const rejectAll = (err) => {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(err);
    }
  };
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(undefined), { once: true });
    ws.addEventListener('error', (ev) => reject(new Error(`CDP error: ${String(ev)}`)), { once: true });
    ws.addEventListener('close', (ev) => reject(new Error(`CDP closed before open (${ev.code})`)), { once: true });
  });
  ws.addEventListener('close', (ev) => rejectAll(new Error(`CDP WebSocket closed (${ev.code})`)));
  ws.addEventListener('error', (ev) => rejectAll(new Error(`CDP WebSocket error: ${String(ev)}`)));
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data));
    const entry = msg.id ? pending.get(msg.id) : undefined;
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(msg.id);
    if (msg.error) entry.reject(new Error(JSON.stringify(msg.error)));
    else entry.resolve(msg.result);
  });
  /** @param {string} method @param {Record<string, any>} [params] */
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    if (ws.readyState !== WebSocket.OPEN) {
      reject(new Error(`CDP WebSocket not open (state=${ws.readyState})`));
      return;
    }
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`CDP request ${method} timed out`));
    }, 30_000);
    pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ id, method, params }));
  });
  try { return await fn(send); }
  finally {
    rejectAll(new Error('CDP session closed'));
    try { ws.close(); } catch (err) { console.warn(`关闭 CDP socket 异常：${String(err)}`); }
  }
}

/** @param {number} cdpPort @param {number} httpPort @param {number} [timeoutMs] @returns {Promise<{ webSocketDebuggerUrl: string, url: string }>} */
async function waitForCdpWorkbench(cdpPort, httpPort, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  const originPrefix = `http://127.0.0.1:${httpPort}`;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
      if (res.ok) {
        const targets = /** @type {Array<{ type?: string, webSocketDebuggerUrl?: string, url?: string }>} */ (await res.json());
        const found = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl && String(t.url).startsWith(originPrefix));
        if (found && found.webSocketDebuggerUrl && found.url) {
          return { webSocketDebuggerUrl: found.webSocketDebuggerUrl, url: found.url };
        }
      }
    } catch (err) { void err; }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Timed out waiting for CDP target on ${originPrefix}`);
}

/** @param {string} wsUrl @param {string} expression */
function cdpEvaluate(wsUrl, expression) {
  return withCdpSocket(wsUrl, async (send) => {
    const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(`CDP evaluation failed: ${JSON.stringify(res.exceptionDetails)}`);
    return res.result?.value;
  });
}

/** @param {number} cdpPort @param {import('node:child_process').ChildProcess} child */
async function closeWisleViaCdp(cdpPort, child) {
  const exitPromise = child.exitCode !== null ? Promise.resolve({ code: child.exitCode }) : new Promise((resolve) => child.once('exit', (code) => resolve({ code })));
  try {
    const verRes = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
    const ver = verRes.ok ? await verRes.json() : null;
    if (ver?.webSocketDebuggerUrl) await withCdpSocket(ver.webSocketDebuggerUrl, (send) => Promise.race([send('Browser.close'), new Promise((r) => setTimeout(r, 3000))]));
  } catch (err) { console.warn(`CDP Browser.close 异常：${err instanceof Error ? err.message : String(err)}`); }
  const settled = await Promise.race([exitPromise, new Promise((r) => setTimeout(() => r(null), 15_000))]);
  if (!settled) { await killProcessTree(child.pid || 0); throw new Error('Wisle.exe did not exit within 15s after Browser.close'); }
}

/**
 * @param {SuiteContext} ctx
 * @param {string} subName
 * @param {(prep: { userData: string, workspace: string, httpPort: number, cdpPort: number }) => void} [prepare]
 */
async function launchWisleGui(ctx, subName, prepare) {
  const gateDir = path.join(ctx.rootDir, subName);
  const userData = path.join(gateDir, 'user-data');
  const workspace = path.join(gateDir, 'workspace');
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  initGitWorkspace(workspace);
  const httpPort = await reservePort();
  const cdpPort = await reservePort();
  writeSmokeConfig(userData, workspace, httpPort);
  if (prepare) prepare({ userData, workspace, httpPort, cdpPort });
  const env = buildIsolatedEnv(path.join(gateDir, 'home'), path.join(userData, 'dsh-home'), ctx.exePath, electronSpawnEnv({}));
  delete env.DSH_HOME;
  const child = ctx.tracker.track(spawn(ctx.exePath, [`--user-data-dir=${userData}`, '--no-first-run', `--remote-debugging-port=${cdpPort}`], {
    cwd: path.dirname(ctx.exePath), env, ...spawnTreeOptions(), stdio: 'pipe', windowsHide: true,
  }));
  return { userData, workspace, httpPort, cdpPort, child };
}

/** @param {SuiteContext} ctx */
async function runGate3PackagedWisleWorkbench(ctx) {
  const { httpPort, cdpPort, child } = await launchWisleGui(ctx, 'gate3');
  try {
    const target = await waitForCdpWorkbench(cdpPort, httpPort, 120_000);
    const descendants = listDescendantProcesses(child.pid || 0);
    const badNode = descendants.find((p) => /[/\\]resources[/\\]node(?:\.exe)?$/i.test(p.exe) || /[/\\]resources[/\\]node(?:\.exe)?\b/i.test(p.cmd));
    if (badNode) throw new Error(`Gate 3 detected legacy standalone node: ${JSON.stringify(badNode)}`);
    const hostProc = descendants.find((p) => /wisle-desktop-host\.mjs/i.test(p.cmd));
    if (!hostProc || !hostProc.exe.toLowerCase().endsWith(path.basename(ctx.exePath).toLowerCase())) {
      throw new Error(`Gate 3 host process invalid: ${JSON.stringify(descendants)}`);
    }
    const probe = await cdpEvaluate(target.webSocketDebuggerUrl, `(async () => {
      const rootRes = await fetch('/'); const padRes = await fetch('/api/dsh-pad.panels'); const padJson = await padRes.json();
      const listRes = await fetch('/api/pluginManager/listPlugins', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'gate3-plugins', method: 'pluginManager/listPlugins', payload: { args: {} } }),
      });
      return { rootStatus: rootRes.status, padStatus: padRes.status, padJson, listJson: await listRes.json() };
    })()`);
    if (probe.rootStatus !== 200 || probe.padStatus !== 200 || !Array.isArray(probe.padJson?.panels)) {
      throw new Error(`Gate 3 workbench/pad probe failed: ${JSON.stringify(probe)}`);
    }
    const plugins = /** @type {Array<{ enabled?: boolean, fiberPhase?: string, moduleName?: string }>} */ (
      probe.listJson?.result?.ok ? probe.listJson.result.value : []
    );
    const activeModules = plugins.filter((p) => p.enabled && p.fiberPhase === 'active').map((p) => String(p.moduleName));
    if (activeModules.length < 10) throw new Error(`Gate 3 expected >=10 active plugins, got ${activeModules.length}`);
    for (const reqPlugin of REQUIRED_GATE3_PLUGINS) {
      if (!activeModules.some((name) => reqPlugin.match.test(name))) {
        throw new Error(`Gate 3 missing built-in plugin ${reqPlugin.id}; active=${activeModules.join(', ')}`);
      }
    }
    await closeWisleViaCdp(cdpPort, child);
    const lingering = listDescendantProcesses(child.pid || 0);
    if (lingering.length > 0) throw new Error(`Gate 3 lingering processes: ${JSON.stringify(lingering)}`);
    console.log(`[Gate 3] PASS Wisle.exe Host + HTTP 200 + ${activeModules.length} active built-in plugins + clean shutdown`);
  } finally {
    if (child.exitCode === null) await killProcessTree(child.pid || 0);
  }
}

/** @param {string} dir @param {string} name @param {string} routePath */
function createMinimalProbePlugin(dir, name, routePath) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name, version: '1.0.0', type: 'module', main: './index.js',
    peerDependencies: { '@deepseek-ai/cordis': '*' },
    dsh: { bundle: { patch: './dsh.bundle.patch' } },
    exports: { '.': './index.js', './dsh.bundle.patch': './dsh.bundle.patch', './package.json': './package.json' },
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'dsh.bundle.patch'), `- insert:\n    - id: ${name}\n      name: '${name}'\n`);
  fs.writeFileSync(path.join(dir, 'index.js'), [
    `import { Context } from '@deepseek-ai/cordis'; export const name = ${JSON.stringify(name)}; export const inject = ['webServer'];`,
    `export function apply(ctx) { ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: ${JSON.stringify(routePath)},`,
    `  handler(_req, res) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, sharedCordis: ctx instanceof Context })); } })); }`,
  ].join('\n'));
  return dir;
}

/** @param {string} scriptPath */
function writeDesktopCliRunner(scriptPath) {
  fs.writeFileSync(scriptPath, [
    `import { pathToFileURL } from 'node:url'; const [cliEntry, supportDir, ...cliArgs] = process.argv.slice(2);`,
    `process.argv = [process.execPath, cliEntry, ...cliArgs]; const { runDesktopCli } = await import(pathToFileURL(cliEntry).href); await runDesktopCli(supportDir);`,
  ].join('\n'));
}

/** @param {string} resourcesDir */
function resolveWisleDesktopHostEntry(resourcesDir) {
  const unpacked = path.join(resourcesDir, 'app.asar.unpacked', 'src', 'main', 'wisle-desktop-host.mjs');
  if (fs.existsSync(unpacked)) return unpacked;
  const repoLocal = path.join(REPO_ROOT, 'src', 'main', 'wisle-desktop-host.mjs');
  if (fs.existsSync(repoLocal)) return repoLocal;
  throw new Error(`Missing wisle-desktop-host.mjs at ${unpacked} or ${repoLocal}`);
}

/**
 * @param {SuiteContext} ctx
 * @param {{ homeDir: string, dshHome: string, workspace: string, routePath: string, expectedStatus: number, label: string }} opts
 * @returns {Promise<any>}
 */
function probeWisleHostRoute(ctx, opts) {
  const primaryRuntime = path.join(ctx.resourcesDir, 'runtime', 'primary-runtime');
  const env = buildIsolatedEnv(opts.homeDir, opts.dshHome, ctx.exePath, { DSH_PRIMARY_RUNTIME: primaryRuntime });
  const bootConfig = {
    harnessRoot: ctx.harnessRoot, workspace: opts.workspace, profile: 'web', patchFiles: [],
    skipUserPlugins: false, host: '127.0.0.1', port: 0, primaryRuntime, dshHome: opts.dshHome,
    pnpmEntry: path.join(primaryRuntime, 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'),
    nodeBinDir: path.join(ctx.resourcesDir, 'runtime', 'bin'), internalSecrets: {}, env,
  };
  return withHostIpcSession(ctx.tracker, {
    exePath: ctx.exePath, args: ['--expose-internals', resolveWisleDesktopHostEntry(ctx.resourcesDir)],
    cwd: opts.workspace, env, bootConfig, label: opts.label,
  }, async ({ url, authValue }) => {
    const res = await fetch(new URL(opts.routePath, url), { headers: { Cookie: `dsh-desktop-session=${authValue}` } });
    if (res.status !== opts.expectedStatus) throw new Error(`${opts.label}: expected ${opts.expectedStatus}, got ${res.status}`);
    return opts.expectedStatus === 200 ? res.json() : null;
  });
}

/**
 * @param {SuiteContext} ctx
 * @param {{ gateDir: string, homeDir: string, dshHome: string, runnerPath: string }} cliCtx
 * @param {string[]} cliArgs
 * @param {string} label
 */
function runDesktopPluginCli(ctx, cliCtx, cliArgs, label) {
  const env = buildIsolatedEnv(cliCtx.homeDir, cliCtx.dshHome, ctx.exePath, {
    ELECTRON_RUN_AS_NODE: '1', DSHD_HOME: cliCtx.dshHome, DSHD_ALLOW_ENV_HOME: '1',
    npm_config_offline: 'true', npm_config_auto_install_peers: 'false',
  });
  return runTrackedCommand(ctx.tracker, ctx.exePath, [
    '--expose-internals', cliCtx.runnerPath, path.join(ctx.harnessRoot, 'apps', 'desktop-host', 'lib', 'cli.js'),
    path.join(ctx.resourcesDir, 'runtime'), ...cliArgs,
  ], { cwd: cliCtx.gateDir, env, timeoutMs: 90_000, label });
}

/** @param {SuiteContext} ctx */
async function runGate4ThirdPartyPluginLifecycle(ctx) {
  const gateDir = path.join(ctx.rootDir, 'gate4');
  const homeDir = path.join(gateDir, 'home');
  const dshHome = path.join(gateDir, 'dsh-home');
  const workspace = path.join(gateDir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const runnerPath = path.join(gateDir, 'run-desktop-cli.mjs');
  writeDesktopCliRunner(runnerPath);
  const pluginDir = createMinimalProbePlugin(path.join(gateDir, 'stage2-third-party-probe'), 'stage2-third-party-probe', '/api/stage2-third-party-probe');
  const cliCtx = { gateDir, homeDir, dshHome, runnerPath };

  await runDesktopPluginCli(ctx, cliCtx, ['plugin', '--profile', 'web', 'add', pluginDir], 'Gate 4 offline plugin add');
  const body = await probeWisleHostRoute(ctx, { homeDir, dshHome, workspace, routePath: '/api/stage2-third-party-probe', expectedStatus: 200, label: 'Gate 4 after install' });
  if (!body || body.ok !== true || body.sharedCordis !== true) throw new Error(`Gate 4 bad probe: ${JSON.stringify(body)}`);

  await runDesktopPluginCli(ctx, cliCtx, ['plugin', '--profile', 'web', 'remove', 'stage2-third-party-probe'], 'Gate 4 plugin remove');
  await probeWisleHostRoute(ctx, { homeDir, dshHome, workspace, routePath: '/api/stage2-third-party-probe', expectedStatus: 404, label: 'Gate 4 after remove' });
  console.log('[Gate 4] PASS offline install + shared Cordis HTTP 200 + uninstall HTTP 404');
}

/** @param {string} profileDir */
function captureProfileSha256Baseline(profileDir) {
  const baseline = /** @type {Record<string, string>} */ ({});
  /** @param {string} target @param {string} rel */
  const walk = (target, rel) => {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink()) { baseline[rel] = `link:${fs.readlinkSync(target)}`; return; }
    if (st.isDirectory()) {
      baseline[rel] = 'dir';
      for (const name of fs.readdirSync(target).sort()) walk(path.join(target, name), `${rel}/${name}`);
      return;
    }
    baseline[rel] = `sha256:${createHash('sha256').update(fs.readFileSync(target)).digest('hex')}`;
  };
  for (const name of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'node_modules']) {
    const full = path.join(profileDir, name);
    if (fs.existsSync(full)) walk(full, name);
  }
  return baseline;
}

const GATE5A_ROLLBACK_DRIVER = `
  const path = require('node:path'); const fs = require('node:fs'); const Module = require('node:module'); const { spawn } = require('node:child_process');
  const [resourcesDir, userData, dshHome, exePath, runnerPath, cliEntry, brokenDir] = process.argv.slice(1);
  const origLoad = Module._load;
  Module._load = function (request) {
    if (request === 'electron') return { app: { isPackaged: true, getPath: (k) => k === 'userData' ? userData : dshHome, getAppPath: () => path.join(resourcesDir, 'app.asar') } };
    return origLoad.apply(this, arguments);
  };
  const asarInstall = path.join(resourcesDir, 'app.asar', 'src', 'main', 'marketplace-install.js');
  const installMod = require(fs.existsSync(asarInstall) ? asarInstall : path.join(process.cwd(), 'src', 'main', 'marketplace-install.js'));
  (async () => {
    const res = await installMod.installPlugin('github:stage2-local/broken-stage2-plugin', {
      runPlugin: () => new Promise((resolve) => {
        const child = spawn(exePath, ['--expose-internals', runnerPath, cliEntry, path.join(resourcesDir, 'runtime'), 'plugin', '--profile', 'web', 'add', brokenDir], {
          cwd: userData, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', npm_config_offline: 'true', npm_config_auto_install_peers: 'false' }, stdio: 'pipe', windowsHide: true,
        });
        const chunks = []; child.stdout.on('data', (d) => chunks.push(d)); child.stderr.on('data', (d) => chunks.push(d));
        child.once('exit', (code) => resolve({ ok: code === 0, code, log: Buffer.concat(chunks).toString('utf8') }));
      }),
    });
    process.stdout.write(JSON.stringify(res));
  })().catch((err) => { console.error(err); process.exitCode = 1; });
`;

/** @param {SuiteContext} ctx */
async function runGate5ARollbackTransaction(ctx) {
  const gateDir = path.join(ctx.rootDir, 'gate5a');
  const homeDir = path.join(gateDir, 'home');
  const userData = path.join(gateDir, 'user-data');
  const dshHome = path.join(gateDir, 'dsh-home');
  const workspace = path.join(gateDir, 'workspace');
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  writeSmokeConfig(userData, workspace, await reservePort());
  const runnerPath = path.join(gateDir, 'run-desktop-cli.mjs');
  writeDesktopCliRunner(runnerPath);
  const healthyDir = createMinimalProbePlugin(path.join(gateDir, 'healthy-plugin'), 'stage2-third-party-probe', '/api/stage2-third-party-probe');
  const brokenDir = path.join(gateDir, 'broken-stage2-plugin');
  fs.mkdirSync(brokenDir, { recursive: true });
  fs.writeFileSync(path.join(brokenDir, 'package.json'), JSON.stringify({ name: 'broken-stage2-plugin', version: '1.0.0' }));
  await runDesktopPluginCli(ctx, { gateDir, homeDir, dshHome, runnerPath }, ['plugin', '--profile', 'web', 'add', healthyDir], 'Gate 5A seed healthy plugin');

  const webProfile = path.join(dshHome, 'profiles', 'web');
  const baselineBefore = captureProfileSha256Baseline(webProfile);
  const env = buildIsolatedEnv(homeDir, dshHome, ctx.exePath, { ELECTRON_RUN_AS_NODE: '1', DSHD_HOME: dshHome, DSHD_ALLOW_ENV_HOME: '1' });
  const txOut = await runTrackedCommand(ctx.tracker, ctx.exePath, [
    '--expose-internals', '-e', GATE5A_ROLLBACK_DRIVER,
    ctx.resourcesDir, userData, dshHome, ctx.exePath, runnerPath, path.join(ctx.harnessRoot, 'apps', 'desktop-host', 'lib', 'cli.js'), brokenDir,
  ], { cwd: REPO_ROOT, env, timeoutMs: 90_000, label: 'Gate 5A rollback transaction' });
  const txResult = JSON.parse(txOut.stdout.trim());
  if (txResult.ok !== false || txResult.rolledBack !== true) throw new Error(`Gate 5A rollback failed: ${txOut.stdout}`);
  const leftovers = fs.readdirSync(webProfile).filter((name) => name.startsWith('.install-rollback-'));
  if (leftovers.length > 0) throw new Error(`Gate 5A leftover snapshots: ${leftovers.join(', ')}`);
  if (JSON.stringify(captureProfileSha256Baseline(webProfile)) !== JSON.stringify(baselineBefore)) {
    throw new Error('Gate 5A SHA-256 baseline mismatch after rollback');
  }
  const body = await probeWisleHostRoute(ctx, { homeDir, dshHome, workspace, routePath: '/api/stage2-third-party-probe', expectedStatus: 200, label: 'Gate 5A healthy post-rollback' });
  if (!body || body.sharedCordis !== true) throw new Error(`Gate 5A healthy response broken: ${JSON.stringify(body)}`);
  console.log('[Gate 5A] PASS failed install rolledBack=true + 100% SHA-256 match + zero leftovers');
}

/** @param {string} configPath @param {(config: Record<string, any>) => boolean} predicate @param {number} [timeoutMs] */
async function waitForConfigCondition(configPath, predicate, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (predicate(parsed)) return parsed;
    } catch (err) { void err; }
    await new Promise((r) => setTimeout(r, 350));
  }
  throw new Error(`Timed out waiting for config condition at ${configPath}`);
}

/** @param {SuiteContext} ctx */
async function runGate5BCrashRecovery(ctx) {
  let patchPath = '';
  const { userData, httpPort, cdpPort, child } = await launchWisleGui(ctx, 'gate5b', ({ userData: ud }) => {
    const webProfile = path.join(ud, 'dsh-home', 'profiles', 'web');
    fs.mkdirSync(webProfile, { recursive: true });
    fs.writeFileSync(path.join(webProfile, 'stage2-boom.mjs'), 'export function apply() { throw new Error("STAGE2_BOOM"); }\n');
    fs.writeFileSync(path.join(webProfile, 'stage2-user-marker.mjs'), [
      `export const name = 'stage2-user-marker'; export const inject = ['webServer'];`,
      `export function apply(ctx) { ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/api/stage2-user-marker',`,
      `  handler(_req, res) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true,"mode":"full"}'); } })); }`,
    ].join('\n'));
    patchPath = path.join(webProfile, 'cordis.patch.yml');
    fs.writeFileSync(patchPath, '- id: web-runtime\n  disabled: true\n- insert:\n    - id: stage2-user-marker\n      name: ./stage2-user-marker.mjs\n    - id: web-runtime\n      name: ./stage2-boom.mjs\n');
  });
  try {
    const configPath = path.join(userData, 'config.json');
    await waitForConfigCondition(configPath, (cfg) => cfg.pluginRecovery?.skipUserPlugins === true, 120_000);
    const safeTarget = await waitForCdpWorkbench(cdpPort, httpPort, 90_000);
    const safeProbe = await cdpEvaluate(safeTarget.webSocketDebuggerUrl, `(async () => ({
      padStatus: (await fetch('/api/dsh-pad.panels')).status, markerStatus: (await fetch('/api/stage2-user-marker')).status }))()`);
    if (safeProbe.padStatus !== 200 || safeProbe.markerStatus !== 404) throw new Error(`Gate 5B safe mode invalid: ${JSON.stringify(safeProbe)}`);

    fs.writeFileSync(patchPath, '- insert:\n    - id: stage2-user-marker\n      name: ./stage2-user-marker.mjs\n');
    const retryEnd = Date.now() + 30_000;
    for (let attempt = 0; attempt < 120; attempt += 1) {
      let res;
      try { res = await cdpEvaluate(safeTarget.webSocketDebuggerUrl, 'window.shell.retryFullPlugins()'); }
      catch (err) {
        console.warn(`retryFullPlugins 页面重载断开 CDP：${err instanceof Error ? err.message : String(err)}`);
        break;
      }
      if (res?.ok !== false) break;
      if (res.error !== 'maintenance-in-progress') throw new Error(`Gate 5B retryFullPlugins failed: ${JSON.stringify(res)}`);
      if (Date.now() >= retryEnd || attempt === 119) throw new Error('Gate 5B retryFullPlugins stayed maintenance-in-progress for 30s');
      await new Promise((r) => setTimeout(r, 500));
    }
    await waitForConfigCondition(configPath, (cfg) => cfg.pluginRecovery?.skipUserPlugins !== true, 90_000);
    const fullTarget = await waitForCdpWorkbench(cdpPort, httpPort, 90_000);
    const fullProbe = await cdpEvaluate(fullTarget.webSocketDebuggerUrl, `(async () => {
      const res = await fetch('/api/stage2-user-marker'); return { status: res.status, body: res.ok ? await res.json() : null }; })()`);
    if (fullProbe.status !== 200 || fullProbe.body?.mode !== 'full') throw new Error(`Gate 5B full recovery failed: ${JSON.stringify(fullProbe)}`);
    await closeWisleViaCdp(cdpPort, child);
    console.log('[Gate 5B] PASS STAGE2_BOOM -> skipUserPlugins safe mode -> fullPluginRetry full recovery');
  } finally {
    if (child.exitCode === null) await killProcessTree(child.pid || 0);
  }
}

let allGatesCompleted = false;
process.on('beforeExit', () => {
  if (!allGatesCompleted && !process.exitCode) { console.error('Stage-2 tracer event loop drained before completing all 5 gates.'); process.exitCode = 1; }
});
async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { allGatesCompleted = true; console.log('Usage: node scripts/verify-stage2-tracer.mjs [--exe <path>] [--keep-failed]'); return; }
  if (!fs.existsSync(args.exePath)) throw new Error(`Packaged executable not found: ${args.exePath}`);
  const resourcesDir = resolveResourcesDir(args.exePath);
  assertPackagedLayout(args.exePath, resourcesDir);
  await withOwnedTempRoot('wisle-stage2-tracer-', args.keepFailed, async ({ rootDir, tracker }) => {
    const harnessRoot = await extractPackagedHarness(resourcesDir, path.join(rootDir, 'extracted-harness'));
    /** @type {SuiteContext} */
    const ctx = { rootDir, tracker, exePath: args.exePath, resourcesDir, harnessRoot };
    await runGate1NativeModules(ctx);
    await runGate2OfficialDesktopHost(ctx);
    await runGate3PackagedWisleWorkbench(ctx);
    await runGate4ThirdPartyPluginLifecycle(ctx);
    await runGate5ARollbackTransaction(ctx);
    await runGate5BCrashRecovery(ctx);
    allGatesCompleted = true;
    console.log('ALL 5 STAGE-2 TRACER GATES PASSED.');
  });
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack || error.message : String(error));
  process.exitCode = 1;
});
