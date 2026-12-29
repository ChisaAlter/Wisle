'use strict';

// Real Electron net + pinned NSIS differential downloader; no app window or installation.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { createHash } = require('node:crypto');
const { gzipSync } = require('node:zlib');
const { withOwnedTempDir } = require('../src/shared/fs-safe.js');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');
const { terminateChild } = require('./lib/electron-sandbox.cjs');
const electron = require('electron');

/** @typedef {{file: string, range: string|undefined, socketClosed: boolean, res: import('node:http').ServerResponse, bytes: number}} FixtureRequest */
/** @typedef {{range: string|undefined, response: boolean, status?: number, bytes: number, earlyClose: boolean}} WireRequest */

/** @typedef {{requests: FixtureRequest[], mode: string, stalled?: FixtureRequest, observeServerStall?: () => void}} Transfer */
/** @typedef {{name: string, result: 'passed', reason?: string, socketClosed?: boolean, ranges?: number,
 * settledMs?: number, closeBeforeResponse?: boolean, idleWindowMs?: number, transferred?: number, assetSize?: number}} TestResult */
/**
 * @template T
 * @param {Promise<T>} pending
 * @param {string} label
 */
async function bounded(pending, label, ms = 2000) {
  let timer;
  try {
    return await Promise.race([pending, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label}: deadline ${ms}ms`)), ms);
    })]);
  } finally { clearTimeout(timer); }
}
/** @param {() => boolean | undefined} predicate @param {string} label */
async function until(predicate, label) {
  const end = Date.now() + 2000;
  while (!predicate()) {
    assert.ok(Date.now() < end, label);
    await wait(10);
  }
}
/** @param {string} executable */
async function launch(executable) {
  // Windows environment keys are case insensitive; preserve only one spelling.
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  const seen = new Set();
  for (const [key, value] of Object.entries(process.env)) {
    const upper = key.toUpperCase();
    if (['ELECTRON_RUN_AS_NODE', 'TEMP', 'TMP'].includes(upper) || seen.has(upper)) continue;
    seen.add(upper); env[key] = value;
  }
  assert.ok(fs.existsSync(executable), 'provide ELECTRON_PATH for an installed Electron');
  // Chromium can release its userData handles a moment after the child closes,
  // so teardown retries instead of failing on the first attempt.
  await withOwnedTempDir('whale-update-net-', async (dir) => {
    env.TEMP = env.TMP = path.join(dir, 'temp'); fs.mkdirSync(env.TEMP);
    process.exitCode = await new Promise((resolve, reject) => {
      const child = require('node:child_process').spawn(executable, [__filename, `--qa-temp=${dir}`], { env, stdio: 'inherit', windowsHide: true });
      let expired = false;
      const timer = setTimeout(() => { expired = true; void terminateChild(child); }, 30000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('close', code => { clearTimeout(timer); resolve(expired ? 124 : (code ?? 1)); });
    });
  }, { rmOptions: { maxRetries: 4, retryDelay: 100 } });
}
/** @param {typeof import('electron')} runtime */
async function runNative(runtime) {
  const { app, BrowserWindow } = runtime;
  const dir = process.argv.find(arg => arg.startsWith('--qa-temp='))?.slice('--qa-temp='.length) ?? '';
  assert.ok(dir && fs.existsSync(dir), 'launch this QA with node so the parent owns temporary cleanup');
  const server = http.createServer();
  /** @type {TestResult[]} */
  const cases = [];
  /** @type {string[]} */
  const violations = [];
  /** @type {Transfer} */
  let active;
  let failure;
  /** @param {string} what @returns {never} */
  const forbid = what => { violations.push(what); throw new Error(`${what} forbidden`); };
  /** @param {Buffer} bytes @param {'hex'|'base64'} [encoding] */
  const hash = (bytes, encoding = 'hex') => createHash('sha512').update(bytes).digest(encoding);
  const half = 32 * 1024;
  const oldBytes = Buffer.concat([Buffer.alloc(half, 'a'), Buffer.alloc(half, 'b')]);
  const newBytes = Buffer.concat([Buffer.alloc(half, 'a'), Buffer.alloc(half, 'c')]);
  const oldHash = hash(oldBytes), newHash = hash(newBytes);
  const asset = 'Wisle-Setup-1.1.0.exe', oldAsset = 'Whale-Isle-Setup-1.0.0.exe';
  /** @param {Buffer} bytes */
  const blockmap = bytes => gzipSync(JSON.stringify({ version: '2', files: [{ name: 'file', offset: 0,
    sizes: [half, half], checksums: [0, 1].map(i => createHash('sha256').update(bytes.subarray(i * half, (i + 1) * half)).digest('hex')),
  }] }));
  const maps = { [asset + '.blockmap']: blockmap(newBytes), [oldAsset + '.blockmap']: blockmap(oldBytes) };
  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {string} mode
   */
  function serveFullDownload(req, res, mode) {
    const offset = Number(/^bytes=(\d+)-$/.exec(req.headers.range || '')?.[1] || 0);
    if (!offset) {
      res.writeHead(200, { 'content-length': newBytes.length, etag: '"full-v1"' });
      res.write(newBytes.subarray(0, half));
      setTimeout(() => res.destroy(), 30);
    } else {
      assert.equal(req.headers['if-range'], '"full-v1"');
      const repeatReset = mode === 'full-repeat-reset' && offset === half;
      assert.ok(offset === half || (mode === 'full-repeat-reset' && offset === half + half / 2));
      res.writeHead(206, { 'content-length': newBytes.length - offset,
        'content-range': `bytes ${offset}-${newBytes.length - 1}/${newBytes.length}`,
        ...(repeatReset ? {} : { etag: '"full-v1"' }) });
      if (repeatReset) {
        res.write(newBytes.subarray(offset, offset + half / 2));
        setTimeout(() => res.destroy(), 30);
      } else res.end(newBytes.subarray(offset));
    }
  }

  /** @param {string} base */
  async function checkFullDownloads(base) {
    // The complete-file release path uses Node HTTPS in production. Map only
    // the localhost fixture's URL protocol to exercise real HTTP resets and
    // file writes with the unchanged production downloader.
    const https = require('node:https');
    const originalGet = https.get;
    const update = require('../src/main/update');
    /** @typedef {(response: import('node:http').IncomingMessage) => void} ResponseListener */
    /**
     * @param {string | URL | import('node:https').RequestOptions} url
     * @param {import('node:https').RequestOptions | ResponseListener} [options]
     * @param {ResponseListener} [callback]
     */
    function localGet(url, options, callback) {
      assert.ok(typeof url === 'string' && url.startsWith(base));
      return typeof options === 'function' ? http.get(url, options) : http.get(url, options ?? {}, callback);
    }
    https.get = localGet;
    try {
      for (const mode of ['full', 'full-repeat-reset']) {
        /** @type {FixtureRequest[]} */
        const requests = [];
        active = { requests, mode };
        const fullDest = path.join(dir, mode, asset);
        /** @type {import('../src/main/update-download').TransferProgress[]} */
        const fullProgress = [];
        await update.downloadReleaseAsset({ assetName: asset, assetUrl: base + 'full.exe', checksumUrl: base + 'full-sums' },
          fullDest, p => fullProgress.push(p));
        assert.equal(hash(fs.readFileSync(fullDest)), newHash);
        const fullRequests = requests.filter(r => r.file === 'full.exe');
        assert.deepEqual(fullRequests.map(r => r.range), mode === 'full' ? [undefined, `bytes=${half}-`]
          : [undefined, `bytes=${half}-`, `bytes=${half + half / 2}-`]);
        assert.ok(fullProgress.some(p => p.resumed && p.received === newBytes.length));
        cases.push({ name: mode === 'full' ? 'full-reset-resume-sha512' : 'full-repeat-reset-pinned-validator',
          result: 'passed', transferred: newBytes.length, assetSize: newBytes.length });
      }
      // A completed transfer is not installable until its checksum agrees.
      // A mismatch must discard the partial without publishing an installer.
      active = { requests: [], mode: 'bad-checksum' };
      const destination = path.join(dir, 'bad-checksum', asset);
      await assert.rejects(update.downloadReleaseAsset({
        assetName: asset, assetUrl: base + 'full.exe', checksumUrl: base + 'wrong-sums',
      }, destination), { code: 'ERR_UPDATER_CHECKSUM_MISMATCH' });
      assert.ok(active.requests.some(request => request.file === 'full.exe' && request.range));
      assert.equal(fs.existsSync(destination), false);
      assert.equal(fs.existsSync(destination + '.part'), false);
      assert.deepEqual(violations, []);
      cases.push({ name: 'full-resume-reject-corrupt', result: 'passed' });
    } finally { https.get = originalGet; }
  }

  let versions;
  try {
    const userData = path.join(dir, 'electron');
    fs.mkdirSync(userData); app.setPath('userData', userData);
    app.disableHardwareAcceleration(); app.on('window-all-closed', () => {});
    await bounded((async () => {
      await app.whenReady();
      const { NsisUpdater } = require('electron-updater');
      const { ElectronHttpExecutor } = require('electron-updater/out/electronHttpExecutor');
      const { downloadLatestViaUpdater, strictNsisUpdaterClass } = require('../src/main/update-updater');
      versions = { electron: process.versions.electron, node: process.versions.node,
        electronUpdater: require('electron-updater/package.json').version };
      assert.equal(versions.electronUpdater, '6.8.11', 'QA targets the pinned updater');
      server.on('request', (req, res) => {
        try {
          assert.ok(req.url);
          const file = new URL(req.url, 'http://127.0.0.1').pathname.slice(1), f = active;
          const record = { file, range: req.headers.range, socketClosed: false, res, bytes: 0 };
          f.requests.push(record);
          const stalled = () => {
            f.stalled = record;
            req.socket.once('close', () => { record.socketClosed = true; });
            assert.ok(f.observeServerStall);
            f.observeServerStall();
          };
          if (file === 'full-sums') { res.end(`${newHash}  ${asset}`); }
          else if (file === 'wrong-sums') { res.end(`${oldHash}  ${asset}`); }
          else if (file === 'full.exe') {
            serveFullDownload(req, res, f.mode);
          } else if (file === 'latest.yml') {
            if (f.mode === 'metadata' || f.mode === 'headers') { stalled(); return; } // No headers at all.
            res.end(`version: 1.1.0\nfiles:\n  - url: ${asset}\n    sha512: ${hash(newBytes, 'base64')}\n    size: ${newBytes.length}\n`);
          } else if (maps[file]) res.end(maps[file]);
          else if (file === 'base-sums') res.end(`${oldHash}  ${oldAsset}`);
          else if (file === asset) {
            assert.equal(req.method, 'GET');
            const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
            if (!range) return forbid('whole installer GET');
            assert.equal(req.headers.range, `bytes=${half}-${newBytes.length - 1}`);
            const status = f.mode === 'error' ? 503 : f.mode === 'ignored-range' ? 200 : 206;
            res.writeHead(status, { 'content-type': 'application/octet-stream',
              'content-range': f.mode === 'wrong-range' ? `bytes 0-${half - 1}/${newBytes.length}`
                : `bytes ${range[1]}-${range[2]}/${newBytes.length}`,
              'content-length': f.mode === 'ignored-range' ? newBytes.length : half });
            if (f.mode === 'ok') res.end(newBytes.subarray(half));
            else if (f.mode === 'slow') {
              let sent = half;
              const timer = setInterval(() => {
                const end = Math.min(sent + half / 4, newBytes.length);
                res.write(newBytes.subarray(sent, end)); sent = end;
                if (sent === newBytes.length) { clearInterval(timer); res.end(); }
              }, 120);
              res.once('close', () => clearInterval(timer));
            }
            else { record.bytes = 10; res.write(newBytes.subarray(half, half + 10)); res.flushHeaders(); stalled(); }
          } else forbid(`unexpected route ${file}`);
        } catch (error) { violations.push(String(error)); res.destroy(); }
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const base = `http://127.0.0.1:${address.port}/`;
      /** @param {string} name @param {string} mode */
      async function fixture(name, mode) {
        const home = path.join(dir, name), cache = path.join(home, 'cache'), config = path.join(home, 'app-update.yml');
        fs.mkdirSync(cache, { recursive: true }); fs.writeFileSync(path.join(cache, 'installer.exe'), oldBytes);
        fs.writeFileSync(config, `provider: generic\nurl: ${base}\nuseMultipleRangeRequest: false\nupdaterCacheDirName: cache\n`);
        const adapter = { version: '1.0.0', name: 'NetworkQA', isPackaged: true, baseCachePath: home, userDataPath: home,
          appUpdateConfigPath: config, whenReady: async () => {}, relaunch: () => forbid('adapter.relaunch'),
          onQuit: () => forbid('adapter.onQuit'), quit: () => forbid('adapter.quit') };
        const StrictUpdater = strictNsisUpdaterClass(NsisUpdater);
        const updater = new StrictUpdater(null, adapter);
        updater.logger = null;
        updater.quitAndInstall = updater.install = updater.doInstall = () => forbid('installation');
        const options = updater.createProviderRuntimeOptions.bind(updater);
        updater.createProviderRuntimeOptions = () => ({ ...options(), platform: 'win32' });
        const executor = updater.httpExecutor = new ElectronHttpExecutor();
        /** @type {WireRequest[]} */
        const wire = [];
        /** @type {() => void} */
        let resolveStall;
        /** @type {Promise<'stalled'>} */
        const stalledOnWire = new Promise(resolve => { resolveStall = () => resolve('stalled'); });
        let serverStalled = false;
        const observeStall = () => {
          if (serverStalled && (mode === 'metadata' || wire.some(w => w.range && w.response
            && (mode === 'error' ? w.status === 503 : w.bytes === 10)))) resolveStall();
        };
        executor.download = async () => forbid('whole-file executor.download');
        const createRequest = executor.createRequest;
        executor.createRequest = function (opts, callback) {
          /** @type {WireRequest} */
          const event = { range: opts.headers?.range, response: false, bytes: 0, earlyClose: false }; wire.push(event);
          const request = createRequest.call(this, opts, response => {
            event.response = true; event.status = response.statusCode;
            response.on('data', (/** @type {Buffer} */ chunk) => { event.bytes += chunk.length; observeStall(); });
            observeStall();
            callback(response);
          });
          request.once('close', () => { event.earlyClose = !event.response; });
          return request;
        };
        const target = { tag: 'v1.1.0', assetName: asset, assetUrl: base + asset, checksumUrl: base + 'SHA512SUMS.txt',
          blockmapUrl: base + asset + '.blockmap', updaterMetadataUrl: base + 'latest.yml' };
        const deps = { isPackaged: true, platform: 'win32', autoUpdater: updater,
          resolveCurrentRelease: async () => ({ tag: 'v1.0.0', assetName: oldAsset, assetSize: oldBytes.length,
            checksumUrl: base + 'base-sums', blockmapUrl: base + oldAsset + '.blockmap' }) };
        const helper = await updater.getOrCreateDownloadHelper();
        assert.equal(helper.cacheDir, cache);
        const transfer = { name, mode, requests: /** @type {FixtureRequest[]} */ ([]), wire, updater, helper, cache, stalledOnWire,
          stalled: /** @type {FixtureRequest | undefined} */ (undefined),
          observeServerStall: () => { serverStalled = true; observeStall(); },
          /** @param {AbortSignal} [signal] */
          run: (signal, timeoutMs = 8000, watchdog = false) => downloadLatestViaUpdater({ expectedCheck: target, signal, timeoutMs }, undefined,
            watchdog ? { ...deps, requestSetTimeout: (/** @type {() => void} */ fn, /** @type {number} */ ms) => setTimeout(fn, ms === 45000 || ms === 20000 ? 250 : ms),
              requestClearTimeout: clearTimeout } : deps) };
        active = transfer;
        return transfer;
      }
      /** @typedef {Awaited<ReturnType<typeof fixture>>} Fixture */
      /** @param {Fixture} f */
      const ranges = f => f.requests.filter(r => r.file === asset);
      /** @param {Fixture} f */
      function invariant(f) {
        assert.deepEqual(violations, []);
        assert.equal(BrowserWindow.getAllWindows().length, 0, 'no GUI windows');
        assert.equal(f.updater.downloadPromise, null, `${f.name}: download cleanup`);
        assert.equal(hash(fs.readFileSync(path.join(f.cache, 'installer.exe'))), oldHash, 'installed base unchanged');
        for (const home of [f.cache, f.helper.cacheDirForPendingUpdate]) {
          assert.equal(fs.existsSync(path.join(home, 'current.blockmap')), false, 'no premature map promotion');
        }
      }
      /** @param {Fixture} f */
      async function retry(f) {
        const before = ranges(f).length; f.mode = 'ok';
        const result = await bounded(f.run(), `${f.name}: same-instance retry`);
        assert.ok(result.ok, result.ok ? undefined : result.message); assert.equal(result.differential, true);
        assert.equal(result.version, '1.1.0'); assert.equal(result.downloadPercent, 50);
        assert.ok(path.resolve(result.installer).startsWith(f.cache + path.sep), 'installer stays in QA cache');
        assert.equal(hash(fs.readFileSync(result.installer)), newHash, 'reconstructed SHA512');
        assert.equal(ranges(f).length, before + 1, 'retry really transferred one Range');
        assert.ok(f.requests.some(r => r.file === oldAsset + '.blockmap'), 'old release map fetched');
        invariant(f);
      }
      for (const [name, mode] of [['range-cancel-retry', 'range'], ['metadata-cancel-retry', 'metadata'],
        ['range-503-unfinished-body', 'error'], ['budget-timeout-retry', 'timeout']]) {
        const f = await fixture(name, mode), controller = new AbortController();
        const pending = f.run(controller.signal, mode === 'timeout' ? 1000 : 8000);
        // The download already owns the deadline. Await the actual wire event
        // or report the download result if it settles before reaching the stall.
        const observed = await Promise.race([f.stalledOnWire, pending]);
        assert.ok(observed === 'stalled', `${name}: download settled before stall: ${JSON.stringify(observed)}`);
        const stalled = f.stalled;
        assert.ok(stalled, 'server has a stalled response');
        assert.equal(stalled.res.writableEnded, false, 'server has not ended the stalled response');
        if (mode === 'metadata') { assert.equal(stalled.res.headersSent, false); assert.equal(ranges(f).length, 0); }
        else { assert.equal(stalled.bytes, 10); assert.equal(stalled.res.headersSent, true); }
        const earlyClose = f.wire.some(w => w.range && w.earlyClose);
        if (mode === 'range') assert.ok(earlyClose, 'real Electron close precedes response');
        if (mode === 'range' || mode === 'metadata') {
          assert.equal(stalled.socketClosed, false, 'connection is still stalled before user cancellation');
          assert.equal(f.updater[mode === 'range' ? 'downloadPromise' : 'checkForUpdatesPromise'] != null, true);
        }
        const start = Date.now();
        if (mode === 'range' || mode === 'metadata') controller.abort();
        const result = await bounded(pending, `${name}: operation must settle`);
        const reason = mode === 'error' ? 'HTTP_ERROR_503' : mode === 'timeout' ? 'timeout' : 'cancelled';
        assert.equal(result.ok, false); assert.equal(result.reason, reason, result.message);
        await until(() => stalled.socketClosed, `${name}: actual server socket must close`);
        assert.equal(f.updater.checkForUpdatesPromise, null, 'metadata cleanup'); invariant(f);
        const settledMs = Date.now() - start;
        if (mode !== 'error') await retry(f);
        cases.push({ name, result: 'passed', reason, settledMs, ranges: ranges(f).length, socketClosed: stalled.socketClosed,
          ...(mode === 'range' ? { closeBeforeResponse: earlyClose } : {}) });
      }
      for (const mode of ['ignored-range', 'wrong-range', 'idle', 'headers']) {
        const f = await fixture(mode, mode);
        const timedOut = mode === 'idle' || mode === 'headers';
        const pending = f.run(undefined, 8000, timedOut);
        const result = await bounded(pending, mode);
        assert.equal(result.ok, false);
        assert.equal(result.reason, timedOut ? 'ETIMEDOUT' : 'ERR_UPDATER_INVALID_RANGE', result.message);
        await until(() => f.stalled?.socketClosed, `${mode}: rejected socket closes`);
        assert.equal(ranges(f).length, mode === 'headers' ? 0 : 1, 'no automatic full transfer or retry');
        invariant(f);
        await retry(f);
        cases.push({ name: mode, result: 'passed', reason: result.reason, socketClosed: true });
      }
      const slow = await fixture('continuously-progressing', 'slow');
      const slowStart = Date.now();
      const slowResult = await bounded(slow.run(undefined, 8000, true), 'continuous progress');
      assert.ok(slowResult.ok, slowResult.ok ? undefined : slowResult.message);
      assert.ok(Date.now() - slowStart > 250, 'transfer outlives a single idle window');
      assert.equal(hash(fs.readFileSync(slowResult.installer)), newHash);
      invariant(slow);
      cases.push({ name: 'continuously-progressing', result: 'passed', idleWindowMs: 250 });
      await checkFullDownloads(base);
    })(), 'whole runtime QA', 20000);
  } catch (error) { failure = error; }
  finally {
    try {
      if (server.listening) {
        const closed = once(server, 'close');
        server.close();
        server.closeAllConnections();
        await bounded(closed, 'server cleanup');
      }
    } catch (error) { failure ||= error; }
    const result = { versions, cases, noInstallation: violations.length === 0 };
    if (failure) console.error(JSON.stringify({ ...result, failure: String(failure), violations }));
    else console.log(JSON.stringify(result));
    app.exit(failure ? 1 : 0);
  }
}
(typeof electron === 'string' ? launch(process.env.ELECTRON_PATH || electron) : runNative(electron)).catch(error => {
  console.error(JSON.stringify({ failure: error.message }));
  if (typeof electron === 'string') process.exitCode = 1; else electron.app.exit(1);
});
