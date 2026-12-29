'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createUpdateCenter } = require('./service');

const ROUTES = [{ id: 'cnb', label: 'CNB' }, { id: 'github', label: 'GitHub' }];
const sha = (bytes) => crypto.createHash('sha512').update(bytes).digest('hex');
const tick = () => new Promise((resolve) => setImmediate(resolve));

function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}

function release(version, extra = {}) {
  return {
    version, tag: `v${version}`, notes: `notes ${version}`, publishedAt: '2026-10-29',
    assetName: `Wisle-Setup-${version}.exe`, assetUrl: `https://example.test/${version}.exe`,
    assetSize: 1000, checksumUrl: 'https://example.test/SHA512SUMS.txt',
    blockmapUrl: 'https://example.test/a.blockmap', updaterMetadataUrl: 'https://example.test/latest.yml',
    ...extra,
  };
}

function fixture(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-update-center-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const payload = crypto.randomBytes(1000);
  const calls = { install: [], download: [], delta: 0, resolve: [] };
  const config = { route: 'cnb', explicit: false, autoDownload: true, proxy: '' };
  const control = { stallAt: null, deltaResult: null, failRoutes: new Set(), installResult: { launched: true } };
  const logs = [];
  const deps = {
    userDataDir: dir,
    currentVersion: () => '0.3.12',
    routes: ROUTES,
    getRoute: () => config.route,
    isRouteExplicit: () => config.explicit,
    saveRoute: (route) => { config.route = route; config.explicit = true; },
    getAutoDownload: () => config.autoDownload,
    saveAutoDownload: (value) => { config.autoDownload = value; },
    getProxy: () => config.proxy,
    saveProxy: (value) => {
      if (/^socks/i.test(value)) throw new Error('更新代理只支持普通 HTTP 代理');
      config.proxy = value;
    },
    resolveRelease: async (route, tag) => {
      calls.resolve.push([route, tag]);
      if (control.failRoutes.has(route)) throw Object.assign(new Error('GitHub 请求超时（10s）'), { code: 'ETIMEDOUT' });
      return control.release === undefined ? release('0.3.13') : control.release;
    },
    planDelta: async () => control.plan || { ok: true, downloadBytes: 210 },
    readChecksum: async () => sha(payload),
    // Writes the payload from the persisted offset; stalls (until aborted) at stallAt.
    downloadFile: async (url, dest, onProgress, options) => {
      calls.download.push({ url, offset: options.resumeState.offset });
      const state = options.resumeState;
      let offset = state.offset || 0;
      if (offset === 0) fs.writeFileSync(dest, Buffer.alloc(0));
      state.total = payload.length;
      while (offset < payload.length) {
        if (options.signal.aborted) throw Object.assign(new Error('下载已取消'), { name: 'AbortError' });
        if (control.stallAt !== null && offset >= control.stallAt) { await tick(); continue; }
        const end = Math.min(payload.length, offset + 100);
        fs.appendFileSync(dest, payload.subarray(offset, end));
        offset = end;
        state.offset = offset;
        onProgress({ phase: 'download', received: offset, total: payload.length, bytesPerSecond: 100 });
        await tick();
      }
    },
    verifyFile: async (file, expected) => {
      if (sha(fs.readFileSync(file)) !== expected) throw Object.assign(new Error('安装包校验失败（sha512 不匹配）'), { code: 'ERR_UPDATER_CHECKSUM_MISMATCH' });
    },
    downloadDelta: async (target, onProgress) => {
      calls.delta += 1;
      if (control.deltaResult) return control.deltaResult;
      onProgress({ phase: 'download', received: 210, total: 210, bytesPerSecond: 50 });
      const installer = path.join(dir, 'pending-installer.exe');
      fs.writeFileSync(installer, payload);
      return { ok: true, installer };
    },
    install: async (target, file, options) => { calls.install.push({ version: target.version, file, options }); return control.installResult; },
    compareVersions,
    platform: 'win32',
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} },
    log: (line) => logs.push(line),
    ...overrides,
  };
  const make = () => createUpdateCenter(deps);
  return { dir, payload, calls, config, control, logs, deps, make };
}

async function settle(center, phases) {
  for (let i = 0; i < 2000; i++) {
    if (phases.includes(center.snapshot().phase)) return center.snapshot();
    await tick();
  }
  throw new Error(`stuck in ${center.snapshot().phase}`);
}

test('a worthwhile delta is used, shows only its download size, and installs with updater arguments', async (t) => {
  const f = fixture(t);
  const center = f.make();
  center.start();
  const views = [];
  center.subscribe((view) => views.push(view));
  await center.command('check');
  const ready = await settle(center, ['ready', 'error']);
  assert.equal(ready.phase, 'ready');
  assert.deepEqual(ready.plan, { method: 'delta', downloadBytes: 210, fullBytes: 1000 });
  assert.equal(f.calls.delta, 1);
  assert.equal(f.calls.download.length, 0);
  assert.ok(views.some((view) => view.phase === 'downloading' && view.progress?.received === 210));
  await center.command('install');
  assert.deepEqual(f.calls.install[0].options.installerArgs, ['--updated', '/S', '--force-run']);
});

test('a delta that saves too little is not offered; the full installer is planned', async (t) => {
  const f = fixture(t);
  f.control.plan = { ok: true, downloadBytes: 900 };
  f.config.autoDownload = false;
  const center = f.make();
  center.start();
  const view = await center.command('check');
  assert.equal(view.phase, 'available');
  assert.deepEqual(view.plan, { method: 'full', downloadBytes: 1000, fullBytes: 1000 });
});

test('a failed delta continues with the full installer without asking', async (t) => {
  const f = fixture(t);
  f.control.deltaResult = { ok: false, reason: 'missing-base-release', message: '缺少增量基底' };
  const center = f.make();
  center.start();
  await center.command('check');
  const view = await settle(center, ['ready', 'error']);
  assert.equal(view.phase, 'ready');
  assert.equal(view.plan.method, 'full');
  assert.equal(f.calls.download.length, 1);
  assert.ok(f.logs.some((line) => line.includes('delta failed')));
});

test('a paused full download resumes from the bytes on disk, also after a restart', async (t) => {
  const f = fixture(t);
  f.control.plan = { ok: false, reason: 'no-base' };
  f.control.stallAt = 400;
  const first = f.make();
  first.start();
  await first.command('check');
  for (let i = 0; i < 200 && (first.snapshot().progress?.received || 0) < 400; i++) await tick();
  const paused = await first.command('pause');
  assert.equal(paused.phase, 'paused');
  assert.equal(paused.userPaused, true);
  assert.equal(fs.statSync(path.join(f.dir, 'updates', 'Wisle-Setup-0.3.13.exe.part')).size, 400);
  // A new process restores the paused job; a background check leaves it paused.
  const second = f.make();
  second.start();
  assert.equal(second.snapshot().phase, 'paused');
  assert.equal(second.snapshot().progress.received, 400);
  await second.command('check');
  assert.equal(second.snapshot().phase, 'paused');
  f.control.stallAt = null;
  await second.command('resume');
  const ready = await settle(second, ['ready', 'error']);
  assert.equal(ready.phase, 'ready');
  assert.deepEqual(f.calls.download.map((call) => call.offset), [0, 400]);
  assert.ok(fs.readFileSync(path.join(f.dir, 'updates', 'Wisle-Setup-0.3.13.exe')).equals(f.payload));
});

test('cancel discards the partial download', async (t) => {
  const f = fixture(t);
  f.control.plan = { ok: false };
  f.control.stallAt = 300;
  const center = f.make();
  center.start();
  await center.command('check');
  for (let i = 0; i < 200 && (center.snapshot().progress?.received || 0) < 300; i++) await tick();
  const view = await center.command('cancel');
  assert.equal(view.phase, 'available');
  assert.equal(fs.existsSync(path.join(f.dir, 'updates', 'Wisle-Setup-0.3.13.exe.part')), false);
});

test('up to date clears the job and removes old installers', async (t) => {
  const f = fixture(t);
  f.control.release = release('0.3.12');
  const updates = path.join(f.dir, 'updates');
  fs.mkdirSync(updates, { recursive: true });
  for (const name of ['Wisle-Setup-0.3.8.exe', 'Wisle-Setup-0.3.11.exe', 'x.exe.part', 'keep.txt']) {
    fs.writeFileSync(path.join(updates, name), 'x');
  }
  const center = f.make();
  center.start();
  const view = await center.command('check');
  assert.equal(view.phase, 'current');
  assert.deepEqual(fs.readdirSync(updates), ['keep.txt']);
});

test('an unreachable default route falls back once; a picked route reports and suggests the other', async (t) => {
  const f = fixture(t);
  f.config.autoDownload = false;
  f.control.failRoutes.add('cnb');
  const center = f.make();
  center.start();
  const view = await center.command('check');
  assert.equal(view.phase, 'available');
  assert.equal(view.target.route, 'github');
  f.config.explicit = true;
  const failed = await center.command('check');
  assert.equal(failed.phase, 'error');
  assert.equal(failed.error.network, true);
  assert.equal(failed.error.suggestRoute, 'github');
});

test('switching the route re-checks on the new route and keeps downloaded bytes', async (t) => {
  const f = fixture(t);
  f.control.plan = { ok: false };
  f.control.stallAt = 500;
  const center = f.make();
  center.start();
  await center.command('check');
  for (let i = 0; i < 200 && (center.snapshot().progress?.received || 0) < 500; i++) await tick();
  f.control.stallAt = null;
  await center.command('setRoute', 'github');
  const ready = await settle(center, ['ready', 'error']);
  assert.equal(ready.phase, 'ready');
  assert.equal(ready.route, 'github');
  assert.equal(f.calls.download.at(-1).offset, 500);
});

test('a route change supersedes a pending check and ignores the old release when it arrives', async (t) => {
  const old = Promise.withResolvers();
  const routes = [];
  const f = fixture(t, {
    resolveRelease: async route => {
      routes.push(route);
      return route === 'cnb' ? old.promise : release('0.3.14');
    },
  });
  f.config.autoDownload = false;
  const center = f.make();
  center.start();
  const pending = center.command('check');
  assert.equal(center.snapshot().phase, 'checking');
  const switched = await center.command('setRoute', 'github');
  old.resolve(release('0.3.13'));
  await pending;
  assert.deepEqual(routes, ['cnb', 'github']);
  assert.equal(switched.phase, 'available');
  assert.equal(switched.target.route, 'github');
  assert.equal(center.snapshot().target.version, '0.3.14');
  assert.equal(center.snapshot().target.route, 'github');
});

test('a rejected route preference keeps the ongoing transfer on the saved route', async (t) => {
  const f = fixture(t, { saveRoute() { throw new Error('settings are read-only'); } });
  f.control.plan = { ok: false };
  f.control.stallAt = 500;
  const center = f.make();
  center.start();
  await center.command('check');
  for (let i = 0; i < 200 && (center.snapshot().progress?.received || 0) < 500; i++) await tick();
  assert.equal(center.snapshot().progress.received, 500);
  await assert.rejects(center.command('setRoute', 'github'), /read-only/);
  const current = center.snapshot();
  await center.command('cancel');
  assert.equal(current.phase, 'downloading');
  assert.equal(current.route, 'cnb');
  assert.equal(current.progress.received, 500);
});

test('changing the update proxy re-checks and resumes from the downloaded bytes, an invalid one changes nothing', async (t) => {
  const f = fixture(t);
  f.control.plan = { ok: false };
  f.control.stallAt = 500;
  const center = f.make();
  center.start();
  assert.equal(center.snapshot().proxy, '');
  await center.command('check');
  for (let i = 0; i < 200 && (center.snapshot().progress?.received || 0) < 500; i++) await tick();
  f.control.stallAt = null;
  await assert.rejects(center.command('setProxy', 'socks5://127.0.0.1:1080'), /只支持普通 HTTP/);
  assert.equal(f.config.proxy, '');
  assert.equal(center.snapshot().proxy, '');
  await center.command('setProxy', 'http://127.0.0.1:7890');
  const ready = await settle(center, ['ready', 'error']);
  assert.equal(ready.phase, 'ready');
  assert.equal(ready.proxy, 'http://127.0.0.1:7890');
  assert.equal(f.calls.download.at(-1).offset, 500);
});

test('saving a proxy while the automatic check is pending immediately uses the new proxy', async (t) => {
  const proxies = [];
  const old = Promise.withResolvers();
  let runAutomaticCheck;
  const f = fixture(t, {
    timers: { setTimeout: (run) => { runAutomaticCheck = run; return 1; }, clearTimeout() {} },
    resolveRelease: async () => {
      proxies.push(f.config.proxy);
      return proxies.length === 1 ? old.promise : release('0.3.12');
    },
  });
  f.config.proxy = 'http://127.0.0.1:7890';
  const center = f.make();
  center.start();
  const automatic = runAutomaticCheck();
  assert.equal(center.snapshot().phase, 'checking');
  const saved = await center.command('setProxy', 'http://127.0.0.1:7891');
  assert.equal(saved.phase, 'current');
  old.reject(Object.assign(new Error('old proxy failed'), { code: 'ETIMEDOUT' }));
  await automatic;
  assert.equal(center.snapshot().phase, 'current');
  assert.equal(center.snapshot().error, null);
  assert.deepEqual(proxies, ['http://127.0.0.1:7890', 'http://127.0.0.1:7891']);
});

test('a superseded check cannot replace the new target after planning its old download', async (t) => {
  const started = Promise.withResolvers();
  const oldPlan = Promise.withResolvers();
  const f = fixture(t, {
    getAutoDownload: () => false,
    resolveRelease: async () => release(f.config.proxy ? '0.3.14' : '0.3.13'),
    planDelta: async ({ version }) => {
      if (version === '0.3.14') return { ok: true, downloadBytes: 210 };
      started.resolve();
      return oldPlan.promise;
    },
  });
  const center = f.make();
  const check = center.command('check');
  await started.promise;
  const view = await center.command('setProxy', 'http://127.0.0.1:7891');
  assert.equal(view.target.version, '0.3.14');
  oldPlan.resolve({ ok: true, downloadBytes: 400 });
  await check;
  assert.equal(center.snapshot().target.version, '0.3.14');
  assert.equal(center.snapshot().plan.downloadBytes, 210);
});

test('a failing update proxy is reported as itself, not as a route to switch', async (t) => {
  const proxyDown = Object.assign(new Error('无法通过更新代理 http://127.0.0.1:7890 连接'), { code: 'ERR_UPDATE_PROXY' });
  const f = fixture(t, { resolveRelease: async () => { throw proxyDown; } });
  f.config.explicit = true;
  const center = f.make();
  center.start();
  const failed = await center.command('check');
  assert.equal(failed.phase, 'error');
  assert.equal(failed.error.code, 'ERR_UPDATE_PROXY');
  assert.equal(failed.error.network, false);
  assert.equal(failed.error.suggestRoute, '');
});

test('with auto download off a found update waits for the user', async (t) => {
  const f = fixture(t);
  f.config.autoDownload = false;
  const center = f.make();
  center.start();
  const view = await center.command('check');
  assert.equal(view.phase, 'available');
  assert.equal(f.calls.delta + f.calls.download.length, 0);
  await center.command('setAutoDownload', true);
  assert.equal((await settle(center, ['ready', 'error'])).phase, 'ready');
});

test('a corrupted ready installer is discarded at install time instead of launched', async (t) => {
  const f = fixture(t);
  f.control.plan = { ok: false };
  const center = f.make();
  center.start();
  await center.command('check');
  await settle(center, ['ready', 'error']);
  fs.writeFileSync(path.join(f.dir, 'updates', 'Wisle-Setup-0.3.13.exe'), 'tampered');
  const view = await center.command('install');
  assert.equal(view.phase, 'error');
  assert.equal(f.calls.install.length, 0);
});

test('installing a listed version downloads the full installer and launches it', async (t) => {
  const f = fixture(t);
  f.config.autoDownload = false;
  f.control.release = release('0.3.10');
  const center = f.make();
  center.start();
  await center.command('installVersion', 'v0.3.10');
  await settle(center, ['installing', 'error']);
  for (let i = 0; i < 50 && f.calls.install.length === 0; i++) await tick();
  assert.deepEqual(f.calls.resolve.at(-1), ['cnb', 'v0.3.10']);
  assert.equal(f.calls.install[0].version, '0.3.10');
  assert.deepEqual(f.calls.install[0].options.installerArgs, []);
});

test('a locked download file cannot trap the center in a busy phase', async (t) => {
  const f = fixture(t);
  f.control.plan = { ok: false };
  f.control.stallAt = 300;
  const center = f.make();
  center.start();
  await center.command('check');
  for (let i = 0; i < 200 && (center.snapshot().progress?.received || 0) < 300; i++) await tick();
  assert.equal((await center.command('pause')).phase, 'paused');
  const final = path.join(f.dir, 'updates', 'Wisle-Setup-0.3.13.exe');
  const partial = `${final}.part`;
  assert.equal(fs.existsSync(partial), true);
  // The junction-safe Windows path unlinks individual files.
  const method = process.platform === 'win32' ? 'unlinkSync' : 'rmSync';
  const remove = fs[method];
  const locked = t.mock.method(fs, method, (file, options) => {
    if (file === final || file === partial) throw Object.assign(new Error('operation busy'), { code: 'EBUSY' });
    return remove(file, options);
  });
  f.control.release = release('0.3.12');
  const view = await center.command('check');
  assert.equal(view.phase, 'current');
  assert.equal(view.userPaused, false);
  assert.ok(f.logs.some((line) => line.includes('discard failed')));
  assert.equal(fs.existsSync(partial), true);
  locked.mock.restore();
  assert.equal((await center.command('check')).phase, 'current');
  assert.equal(fs.existsSync(partial), false);
});

test('an unexpected failure inside check leaves an error phase, not a busy one', async (t) => {
  const f = fixture(t);
  const compare = f.deps.compareVersions;
  let blowUp = true;
  f.deps.compareVersions = (a, b) => {
    if (blowUp) throw new Error('fixture boom');
    return compare(a, b);
  };
  const center = f.make();
  center.start();
  const failed = await center.command('check');
  assert.equal(failed.phase, 'error');
  assert.equal(failed.error.operation, 'check');
  blowUp = false;
  await center.command('check');
  assert.equal((await settle(center, ['ready', 'error'])).phase, 'ready');
});

test('an unexpected failure inside installVersion leaves an error phase, not a busy one', async (t) => {
  const f = fixture(t);
  f.config.autoDownload = false;
  const bad = release('0.3.10');
  Object.defineProperty(bad, 'assetSize', { get() { throw new Error('fixture boom'); } });
  f.control.release = bad;
  const center = f.make();
  center.start();
  const failed = await center.command('installVersion', 'v0.3.10');
  assert.equal(failed.phase, 'error');
  f.control.release = release('0.3.10');
  await center.command('installVersion', 'v0.3.10');
  assert.equal((await settle(center, ['installing', 'error'])).phase, 'installing');
  assert.equal(f.calls.install[0].version, '0.3.10');
});

test('a network failure during a background download keeps the bytes for a resume', async (t) => {
  const f = fixture(t);
  f.control.plan = { ok: false };
  let calls = 0;
  f.deps.downloadFile = async (url, dest, onProgress, options) => {
    calls += 1;
    options.resumeState.total = 1000;
    fs.writeFileSync(dest, f.payload.subarray(0, 600));
    options.resumeState.offset = 600;
    throw Object.assign(new Error('下载连接中断：socket hang up'), { code: 'ECONNRESET', retryable: true });
  };
  const center = f.make();
  center.start();
  await center.command('check');
  const view = await settle(center, ['error']);
  assert.equal(view.error.operation, 'download');
  assert.equal(view.error.canResume, true);
  assert.equal(view.error.suggestRoute, 'github');
  assert.equal(calls, 1);
});

test('installNow keeps ready phase when install returns cancelled: true', async (t) => {
  const f = fixture(t);
  f.deps.install = async () => ({ launched: false, cancelled: true });
  const center = f.make();
  center.start();
  await center.command('check');
  await settle(center, ['ready']);
  const after = await center.command('install');
  assert.equal(after.phase, 'ready');
  assert.equal(after.error, null);
});

test('restore skips writing update-center.json when absent or already cleared, and persists when clearing stale state', (t) => {
  const f = fixture(t);
  const stateFile = path.join(f.dir, 'update-center.json');
  const fresh = f.make();
  fresh.start();
  assert.equal(fs.existsSync(stateFile), false, 'fresh start must not create an empty update-center.json');

  fs.writeFileSync(stateFile, JSON.stringify({ version: 1, target: null, plan: null, job: null }, null, 2), 'utf8');
  const statBefore = fs.statSync(stateFile);
  const warm = f.make();
  warm.start();
  assert.equal(fs.statSync(stateFile).ino, statBefore.ino, 'already-cleared state must not rewrite update-center.json');

  fs.writeFileSync(stateFile, JSON.stringify({ version: 1, target: { version: '0.3.12' }, plan: null, job: null }), 'utf8');
  const upgraded = f.make();
  upgraded.start();
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).target, null, 'stale target must be cleared on disk');
});

test('a route change, failed check or zero-byte partial cannot resume a paused target', async (t) => {
  const f = fixture(t);
  f.control.plan = { ok: false };
  f.control.stallAt = 300;
  const center = f.make();
  center.start();
  await center.command('check');
  for (let i = 0; i < 200 && (center.snapshot().progress?.received || 0) < 300; i++) await tick();
  const paused = await center.command('pause');
  assert.equal(paused.phase, 'paused');
  assert.equal(paused.userPaused, true);

  // Valid route switch while user-paused keeps paused state and does not auto-resume.
  const switched = await center.command('setRoute', 'github');
  assert.equal(switched.phase, 'paused');
  assert.equal(switched.userPaused, true);

  // Errors belong to the check, not to the user's download decision.
  f.control.failRoutes.add('cnb');
  const errored = await center.command('setRoute', 'cnb');
  assert.equal(errored.phase, 'error');
  assert.equal(errored.userPaused, false);
  const persisted = JSON.parse(fs.readFileSync(path.join(f.dir, 'update-center.json'), 'utf8'));
  assert.equal(persisted.job.userPaused, true);
  f.control.failRoutes.clear();
  assert.equal((await center.command('check')).phase, 'paused');
  assert.equal(f.calls.download.length, 1);

  // An empty partial is not a checkpoint. Keep the pause, remove the bytes.
  const f2 = fixture(t);
  f2.config.autoDownload = false;
  f2.control.plan = { ok: false };
  f2.control.stallAt = 0;
  const c2 = f2.make();
  c2.start();
  await c2.command('check');
  await c2.command('download');
  await tick();
  await c2.command('pause');
  const partial = path.join(f2.dir, 'updates', 'Wisle-Setup-0.3.13.exe.part');
  assert.equal(fs.existsSync(partial), true);
  assert.equal(fs.statSync(partial).size, 0);
  const avail = await c2.command('check');
  assert.equal(avail.phase, 'paused');
  assert.equal(avail.userPaused, true);
  assert.equal(avail.progress, null);
  assert.equal(fs.existsSync(partial), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f2.dir, 'update-center.json'), 'utf8')).job.userPaused, true);
});

test('cleanup removes stale .part after delta success or loss of resume data', async (t) => {
  // Case 1: paused full download leaves a .part, then a delta download reaches ready.
  const f = fixture(t);
  f.config.autoDownload = false;
  f.control.stallAt = 300;
  const center = f.make();
  center.start();
  await center.command('check');
  assert.equal(center.snapshot().plan.method, 'delta');
  await center.command('downloadFull');
  for (let i = 0; i < 200 && (center.snapshot().progress?.received || 0) < 300; i++) await tick();
  await center.command('pause');
  const partial = path.join(f.dir, 'updates', 'Wisle-Setup-0.3.13.exe.part');
  assert.equal(fs.existsSync(partial), true);

  await center.command('download');
  const ready = await settle(center, ['ready', 'error']);
  assert.equal(ready.phase, 'ready');
  assert.equal(fs.existsSync(partial), false, 'stale .part must be removed once delta installer is ready');

  // Case 2: unreadable .part during check clears progress, not the pause.
  let failPartialStat = false;
  const fsProxy = Object.create(fs);
  fsProxy.statSync = (target, ...rest) => {
    if (failPartialStat && String(target).endsWith('.part')) {
      throw Object.assign(new Error('EPERM: injected statSync fault'), { code: 'EPERM' });
    }
    return fs.statSync(target, ...rest);
  };
  const f2 = fixture(t, { fs: fsProxy });
  f2.config.autoDownload = false;
  f2.control.plan = { ok: false };
  f2.control.stallAt = 300;
  const c2 = f2.make();
  c2.start();
  await c2.command('check');
  await c2.command('download');
  for (let i = 0; i < 200 && (c2.snapshot().progress?.received || 0) < 300; i++) await tick();
  await c2.command('pause');
  const partial2 = path.join(f2.dir, 'updates', 'Wisle-Setup-0.3.13.exe.part');
  assert.equal(fs.existsSync(partial2), true);
  failPartialStat = true;
  const avail = await c2.command('check');
  failPartialStat = false;
  assert.equal(avail.phase, 'paused');
  assert.equal(avail.userPaused, true);
  assert.equal(fs.existsSync(partial2), false);
});

test('restore forgets invalid resume offsets but retains the paused target', async (t) => {
  for (const mode of ['deleted', 'truncated']) {
    const f = fixture(t);
    f.config.autoDownload = false;
    f.control.plan = { ok: false };
    f.control.stallAt = 300;
    const first = f.make();
    first.start();
    await first.command('check');
    await first.command('download');
    for (let i = 0; i < 200 && (first.snapshot().progress?.received || 0) < 300; i++) await tick();
    const paused = await first.command('pause');
    assert.equal(paused.phase, 'paused');
    assert.equal(paused.userPaused, true);
    first.stop();

    const stateFile = path.join(f.dir, 'update-center.json');
    const partial = path.join(f.dir, 'updates', 'Wisle-Setup-0.3.13.exe.part');
    assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).job?.userPaused, true);
    if (mode === 'deleted') fs.rmSync(partial, { force: true });
    else fs.writeFileSync(partial, Buffer.alloc(0));

    const restarted = f.make();
    restarted.start();
    const restored = restarted.snapshot();
    assert.equal(restored.phase, 'paused');
    assert.equal(restored.userPaused, true);
    assert.equal(restored.progress, null);
    assert.equal(fs.existsSync(partial), false, `${mode}: stale .part must be removed`);
    const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(persisted.job.userPaused, true);
    assert.equal(persisted.job.resume, undefined);
    restarted.stop();
  }
});

test('setChannel persists first, clears old target/partials, broadcasts state, and rechecks new channel', async (t) => {
  const f = fixture(t);
  f.config.autoDownload = false;
  f.control.plan = { ok: false };
  f.control.stallAt = 300;
  let storedChannel = 'stable';
  const savedChannels = [];
  const seenChannels = [];
  const channelEvents = [];
  const center = createUpdateCenter({
    ...f.deps,
    compareVersions: require('../update').compareVersions,
    getPackagedChannel: () => 'stable',
    getChannel: () => storedChannel,
    saveChannel: (ch) => {
      savedChannels.push(ch);
      storedChannel = ch;
    },
    resolveRelease: async (route, tag, { channel } = {}) => {
      seenChannels.push(channel);
      return channel === 'nightly' ? release('0.3.14-nightly.1') : release('0.3.13');
    },
  });
  center.subscribeChannel((state) => channelEvents.push({ ...state }));
  center.start();
  await center.command('check');
  await center.command('download');
  for (let i = 0; i < 200 && (center.snapshot().progress?.received || 0) < 300; i++) await tick();
  const oldPartial = path.join(f.dir, 'updates', 'Wisle-Setup-0.3.13.exe.part');
  assert.equal(fs.existsSync(oldPartial), true);

  const result = await center.setChannel('nightly');
  assert.equal(result.kind, 'applied');
  assert.deepEqual(result.state, { channel: 'nightly', packagedChannel: 'stable', changing: false });
  assert.deepEqual(savedChannels, ['nightly']);
  assert.equal(seenChannels.at(-1), 'nightly');
  assert.equal(fs.existsSync(oldPartial), false, 'old channel partial file must be removed');
  assert.equal(center.snapshot().target?.version, '0.3.14-nightly.1');
  assert.equal(channelEvents.some((e) => e.changing === true), true);
  assert.deepEqual(channelEvents.at(-1), { channel: 'nightly', packagedChannel: 'stable', changing: false });

  // Repeated selection of the active channel is a no-op.
  const unchanged = await center.setChannel('nightly');
  assert.equal(unchanged.kind, 'unchanged');
  assert.deepEqual(savedChannels, ['nightly']);
  center.stop();
});

test('setChannel serializes concurrent switches, rolls back on persistence failure, and rejects during installing', async (t) => {
  const f = fixture(t);
  f.config.autoDownload = false;
  let storedChannel = 'stable';
  let failSave = false;
  const order = [];
  const center = createUpdateCenter({
    ...f.deps,
    compareVersions: require('../update').compareVersions,
    getPackagedChannel: () => 'stable',
    getChannel: () => storedChannel,
    saveChannel: async (ch) => {
      order.push(`save:${ch}`);
      await tick();
      if (failSave) throw Object.assign(new Error('disk full'), { code: 'EACCES' });
      storedChannel = ch;
    },
    resolveRelease: async (_route, _tag, { channel } = {}) => {
      order.push(`check:${channel}`);
      await tick();
      return channel === 'nightly' ? release('0.3.14-nightly.1') : release('0.3.13');
    },
  });
  center.start();
  await center.command('check');
  assert.equal(center.snapshot().target?.version, '0.3.13');

  // Persistence failure rolls back without discarding prior target.
  failSave = true;
  await assert.rejects(() => center.setChannel('nightly'), (err) => err.channelFailureReason === 'permission');
  assert.deepEqual(center.channelState(), { channel: 'stable', packagedChannel: 'stable', changing: false });
  assert.equal(center.snapshot().target?.version, '0.3.13');

  // Concurrent switches serialize strictly in order.
  failSave = false;
  order.length = 0;
  const [first, second] = await Promise.all([
    center.setChannel('nightly'),
    center.setChannel('stable'),
  ]);
  assert.equal(first.kind, 'applied');
  assert.equal(first.state.changing, true, 'first switch completes while second is still queued');
  assert.equal(second.kind, 'applied');
  assert.deepEqual(second.state, { channel: 'stable', packagedChannel: 'stable', changing: false });
  assert.deepEqual(order, ['save:nightly', 'check:nightly', 'save:stable', 'check:stable']);

  // Rejection during active installation keeps the channel intact.
  let releaseInstall;
  const installStarted = new Promise((resolve) => {
    f.deps.install = async () => {
      resolve();
      await new Promise((done) => { releaseInstall = done; });
      return { launched: true };
    };
  });
  const installCenter = createUpdateCenter({
    ...f.deps,
    getPackagedChannel: () => 'stable',
    getChannel: () => 'stable',
    saveChannel: () => { throw new Error('must not persist during install'); },
  });
  installCenter.start();
  await installCenter.command('check');
  await installCenter.command('download');
  await settle(installCenter, ['ready']);
  const installPromise = installCenter.command('install');
  await installStarted;
  assert.equal(installCenter.snapshot().phase, 'installing');
  await assert.rejects(() => installCenter.setChannel('nightly'), (err) => err.channelFailureReason === 'apply');
  assert.deepEqual(installCenter.channelState(), { channel: 'stable', packagedChannel: 'stable', changing: false });
  releaseInstall();
  await installPromise;
  installCenter.stop();
  center.stop();
});

test('runFull retries transient Windows rename locks after SHA-512 verification', async (t) => {
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    let attempts = 0;
    const sleeps = [];
    const fsProxy = Object.create(fs);
    fsProxy.renameSync = (from, to) => {
      if (String(from).endsWith('.part')) {
        attempts += 1;
        if (attempts <= 2) {
          throw Object.assign(new Error(`${code}: transient antivirus lock`), { code });
        }
      }
      return fs.renameSync(from, to);
    };
    const f = fixture(t, {
      fs: fsProxy,
      platform: 'win32',
      sleep: async (ms) => { sleeps.push(ms); },
    });
    f.control.plan = { ok: false, reason: 'no-base' };
    const center = f.make();
    center.start();
    await center.command('check');
    const ready = await settle(center, ['ready', 'error']);
    assert.equal(ready.phase, 'ready', `${code}: should reach ready after transient lock retries`);
    assert.equal(attempts, 3, `${code}: should retry transient lock and succeed`);
    assert.equal(sleeps.length, 2, `${code}: should use injected sleep seam`);
    const finalPath = path.join(f.dir, 'updates', 'Wisle-Setup-0.3.13.exe');
    assert.ok(fs.readFileSync(finalPath).equals(f.payload), `${code}: final installer bytes must match`);
    assert.equal(fs.existsSync(`${finalPath}.part`), false, `${code}: .part file must be promoted`);
    center.stop();
  }
});

test('pause during the real checksum request survives restart and automatic checks until explicit resume', async (t) => {
  const { createServer } = require('node:http');
  const { once } = require('node:events');
  const { readAssetChecksum } = require('../update-checksum');
  let checks = 0;
  const server = createServer((_req, res) => {
    checks += 1;
    if (checks > 1) res.end(`${sha(f.payload)}  Wisle-Setup-0.3.13.exe\n`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  let autoCheck;
  const f = fixture(t, {
    readChecksum: readAssetChecksum,
    timers: { setTimeout(fn) { autoCheck = fn; return {}; }, clearTimeout() {} },
  });
  f.control.plan = { ok: false };
  f.control.release = release('0.3.13', { checksumUrl: `http://127.0.0.1:${server.address().port}/sums` });
  const center = f.make();
  center.start();
  const request = once(server, 'request', { signal: AbortSignal.timeout(5000) });
  await center.command('check');
  await request;
  const paused = await center.command('pause');
  assert.equal(paused.phase, 'paused');
  assert.equal(paused.userPaused, true);
  assert.equal(paused.progress, null);
  await center.stop();
  const next = f.make();
  t.after(() => next.stop());
  next.start();
  assert.equal(next.snapshot().phase, 'paused');
  await autoCheck();
  assert.equal(next.snapshot().phase, 'paused');
  assert.equal(checks, 1);
  await next.command('resume');
  assert.equal((await settle(next, ['ready', 'error'])).phase, 'ready');
  assert.equal(checks, 2);
  assert.equal(f.calls.download.length, 1);
});

test('retry after exhausted rename retries promotes the completed .part without re-downloading, also after restart', async (t) => {
  for (const restart of [false, true]) {
    let blockRename = true;
    const fsProxy = Object.create(fs);
    fsProxy.renameSync = (from, to) => {
      if (blockRename && String(from).endsWith('.part')) {
        throw Object.assign(new Error('EPERM: persistent antivirus lock'), { code: 'EPERM' });
      }
      return fs.renameSync(from, to);
    };
    const f = fixture(t, { fs: fsProxy, platform: 'win32', sleep: async () => {} });
    f.control.plan = { ok: false, reason: 'no-base' };
    const first = f.make();
    first.start();
    await first.command('check');
    const failed = await settle(first, ['ready', 'error']);
    assert.equal(failed.phase, 'error');
    assert.equal(f.calls.download.length, 1);
    const finalPath = path.join(f.dir, 'updates', 'Wisle-Setup-0.3.13.exe');
    assert.equal(fs.statSync(`${finalPath}.part`).size, f.payload.length);

    blockRename = false;
    let active = first;
    if (restart) {
      await first.stop();
      active = f.make();
      active.start();
      assert.equal(active.snapshot().phase, 'paused');
    }
    await active.command(restart ? 'resume' : 'download');
    const ready = await settle(active, ['ready', 'error']);
    assert.equal(ready.phase, 'ready');
    assert.equal(f.calls.download.length, 1, 'completed .part must be verified and promoted without re-downloading');
    assert.ok(fs.readFileSync(finalPath).equals(f.payload));
    assert.equal(fs.existsSync(`${finalPath}.part`), false);
    await active.command('install');
    assert.equal(f.calls.install.length, 1);
    await active.stop();
  }
});

test('runFull preserves an existing final installer when verification fails with a lock error and succeeds on retry', async (t) => {
  let locked = true;
  const f = fixture(t, {
    verifyFile: async (file, expected) => {
      if (locked) throw Object.assign(new Error('EBUSY: file locked'), { code: 'EBUSY' });
      if (sha(fs.readFileSync(file)) !== expected) {
        throw Object.assign(new Error('mismatch'), { code: 'ERR_UPDATER_CHECKSUM_MISMATCH' });
      }
    },
  });
  f.config.autoDownload = false;
  f.control.plan = { ok: false };
  const finalPath = path.join(f.dir, 'updates', 'Wisle-Setup-0.3.13.exe');
  const center = f.make();
  center.start();
  await center.command('check');
  fs.mkdirSync(path.dirname(finalPath), { recursive: true });
  fs.writeFileSync(finalPath, f.payload);
  await center.command('download');
  const failed = await settle(center, ['ready', 'error']);
  assert.equal(failed.phase, 'error');
  assert.equal(failed.error.code, 'EBUSY');
  assert.equal(fs.existsSync(finalPath), true);
  assert.equal(f.calls.download.length, 0);

  locked = false;
  await center.command('download');
  const ready = await settle(center, ['ready', 'error']);
  assert.equal(ready.phase, 'ready');
  assert.equal(f.calls.download.length, 0);
  assert.equal(fs.existsSync(finalPath), true);
  await center.stop();
});

test('checksum mismatch after download removes partial and final files, clears progress, and restores as available after restart', async (t) => {
  const f = fixture(t);
  f.control.plan = { ok: false };
  const finalPath = path.join(f.dir, 'updates', 'Wisle-Setup-0.3.13.exe');
  const partialPath = `${finalPath}.part`;
  f.deps.downloadFile = async (_url, dest, onProgress, options) => {
    const corrupted = Buffer.alloc(f.payload.length, 0xaa);
    options.resumeState.total = corrupted.length;
    options.resumeState.offset = corrupted.length;
    fs.writeFileSync(dest, corrupted);
    fs.writeFileSync(finalPath, corrupted);
    onProgress({ phase: 'download', received: corrupted.length, total: corrupted.length, bytesPerSecond: 100 });
  };
  const first = f.make();
  first.start();
  await first.command('check');
  const failed = await settle(first, ['ready', 'error']);
  assert.equal(failed.phase, 'error');
  assert.equal(failed.error.code, 'ERR_UPDATER_CHECKSUM_MISMATCH');
  assert.equal(failed.error.canResume, false);
  assert.equal(failed.progress, null);
  assert.equal(fs.existsSync(partialPath), false);
  assert.equal(fs.existsSync(finalPath), false);

  await first.stop();
  const second = f.make();
  second.start();
  assert.equal(second.snapshot().phase, 'available');
  assert.equal(second.snapshot().progress, null);
  assert.equal(second.snapshot().userPaused, false);
  await second.stop();
});

test('installNow discards the installer only on checksum mismatch and preserves it on read failures', async (t) => {
  let injectReadError = false;
  const f = fixture(t, {
    verifyFile: async (file, expected) => {
      if (injectReadError) throw Object.assign(new Error('EACCES: read failed'), { code: 'EACCES' });
      if (sha(fs.readFileSync(file)) !== expected) {
        throw Object.assign(new Error('mismatch'), { code: 'ERR_UPDATER_CHECKSUM_MISMATCH' });
      }
    },
  });
  f.control.plan = { ok: false };
  const center = f.make();
  center.start();
  await center.command('check');
  await settle(center, ['ready', 'error']);
  const finalPath = path.join(f.dir, 'updates', 'Wisle-Setup-0.3.13.exe');

  fs.writeFileSync(finalPath, 'tampered');
  const mismatch = await center.command('install');
  assert.equal(mismatch.phase, 'error');
  assert.equal(mismatch.error.code, 'ERR_UPDATER_CHECKSUM_MISMATCH');
  assert.equal(f.calls.install.length, 0);
  assert.equal(fs.existsSync(finalPath), false);

  await center.command('download');
  assert.equal((await settle(center, ['ready', 'error'])).phase, 'ready');
  assert.equal(f.calls.download.length, 2);

  injectReadError = true;
  const readFailed = await center.command('install');
  assert.equal(readFailed.phase, 'error');
  assert.equal(readFailed.error.code, 'EACCES');
  assert.equal(f.calls.install.length, 0);
  assert.equal(fs.existsSync(finalPath), true);
  await center.stop();
});

test('setRoute during an in-flight check immediately re-checks on the new route and ignores the stale result', async (t) => {
  const oldCheck = Promise.withResolvers();
  const f = fixture(t, {
    resolveRelease: async (route, tag) => {
      f.calls.resolve.push([route, tag]);
      return route === 'cnb' ? oldCheck.promise : release('0.3.14');
    },
  });
  f.config.autoDownload = false;
  const center = f.make();
  center.start();
  const pending = center.command('check');
  assert.equal(center.snapshot().phase, 'checking');
  const switched = await center.command('setRoute', 'github');
  assert.equal(switched.phase, 'available');
  assert.equal(switched.route, 'github');
  assert.equal(switched.target.version, '0.3.14');
  oldCheck.resolve(release('0.3.13'));
  await pending;
  assert.equal(center.snapshot().target.version, '0.3.14');
  assert.equal(center.snapshot().target.route, 'github');
  assert.deepEqual(f.calls.resolve, [['cnb', null], ['github', null]]);
  await center.stop();
});

test('setChannel succeeding while installVersion is resolving cancels that install and uses the new channel', async (t) => {
  const pendingVersion = Promise.withResolvers();
  let storedChannel = 'stable';
  const f = fixture(t, {
    compareVersions: require('../update').compareVersions,
    getPackagedChannel: () => 'stable',
    getChannel: () => storedChannel,
    saveChannel: (ch) => { storedChannel = ch; },
    resolveRelease: async (_route, tag, { channel } = {}) => {
      if (tag === 'v0.3.10') return pendingVersion.promise;
      return channel === 'nightly' ? release('0.3.14-nightly.1') : release('0.3.13');
    },
  });
  f.config.autoDownload = false;
  const center = f.make();
  center.start();
  const installReq = center.command('installVersion', 'v0.3.10');
  assert.equal(center.snapshot().phase, 'checking');
  const switched = await center.setChannel('nightly');
  assert.equal(switched.kind, 'applied');
  pendingVersion.resolve(release('0.3.10'));
  await installReq;
  assert.equal(f.calls.download.length, 0);
  assert.equal(f.calls.install.length, 0);
  assert.equal(center.snapshot().channel, 'nightly');
  assert.equal(center.snapshot().target?.version, '0.3.14-nightly.1');
  assert.equal(center.snapshot().phase, 'available');
  await center.stop();
});

test('setChannel failing to persist while installVersion is resolving lets the original install continue', async (t) => {
  const pendingVersion = Promise.withResolvers();
  const f = fixture(t, {
    compareVersions: require('../update').compareVersions,
    getPackagedChannel: () => 'stable',
    getChannel: () => 'stable',
    saveChannel: () => { throw Object.assign(new Error('disk full'), { code: 'EACCES' }); },
    resolveRelease: async (_route, tag) => (tag === 'v0.3.10' ? pendingVersion.promise : release('0.3.13')),
  });
  f.config.autoDownload = false;
  const center = f.make();
  center.start();
  const installReq = center.command('installVersion', 'v0.3.10');
  await assert.rejects(() => center.setChannel('nightly'), (err) => err.channelFailureReason === 'permission');
  pendingVersion.resolve(release('0.3.10'));
  await installReq;
  await settle(center, ['installing', 'error']);
  for (let i = 0; i < 50 && f.calls.install.length === 0; i++) await tick();
  assert.equal(f.calls.install.length, 1);
  assert.equal(f.calls.install[0].version, '0.3.10');
  await center.stop();
});

test('switching route or proxy while installVersion is resolving does not interrupt the install', async (t) => {
  for (const [cmd, arg] of [['setRoute', 'github'], ['setProxy', 'http://127.0.0.1:7890']]) {
    const pendingVersion = Promise.withResolvers();
    const f = fixture(t, {
      resolveRelease: async (_route, tag) => (tag === 'v0.3.10' ? pendingVersion.promise : release('0.3.14')),
    });
    f.config.autoDownload = false;
    const center = f.make();
    center.start();
    const installReq = center.command('installVersion', 'v0.3.10');
    await center.command(cmd, arg);
    pendingVersion.resolve(release('0.3.10'));
    await installReq;
    await settle(center, ['installing', 'error']);
    for (let i = 0; i < 50 && f.calls.install.length === 0; i++) await tick();
    assert.equal(f.calls.install.length, 1, `${cmd} must not interrupt installVersion`);
    assert.equal(f.calls.install[0].version, '0.3.10');
    await center.stop();
  }
});

test('a failing saveRoute does not interrupt an active download', async (t) => {
  const f = fixture(t, {
    saveRoute: () => { throw new Error('disk full'); },
  });
  f.control.plan = { ok: false };
  f.control.stallAt = 400;
  const center = f.make();
  center.start();
  await center.command('check');
  for (let i = 0; i < 200 && (center.snapshot().progress?.received || 0) < 400; i++) await tick();
  await assert.rejects(() => center.command('setRoute', 'github'), /disk full/);
  assert.equal(center.snapshot().phase, 'downloading');
  assert.equal(f.config.route, 'cnb');
  f.control.stallAt = null;
  const ready = await settle(center, ['ready', 'error']);
  assert.equal(ready.phase, 'ready');
  assert.equal(f.calls.download.length, 1);
  await center.stop();
});

