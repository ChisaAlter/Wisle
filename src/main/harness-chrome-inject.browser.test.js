'use strict';

/**
 * Offscreen DOM/CSS verification of src/main/harness-chrome-inject.js in a single
 * headless Chromium process. Uses loopback HTTP + CDP only (never touches a real
 * desktop session, OS mouse, or Win32 hit-testing). Results here are offscreen
 * Chromium layout/input checks, not Windows-machine measurements.
 */

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { killProcessTree, spawnTreeOptions } = require('../shared/process-tree');

const ROOT = path.resolve(__dirname, '..', '..');
const TMP_ENV_NAMES = new Set(['TMPDIR', 'TEMP', 'TMP']);
const CDP_CONNECT_TIMEOUT_MS = 45_000;
const CDP_COMMAND_TIMEOUT_MS = 20_000;
const TARGET_DISCOVERY_TIMEOUT_MS = 15_000;
const TARGET_DISCOVERY_INITIAL_DELAY_MS = 50;
const TARGET_DISCOVERY_MAX_DELAY_MS = 250;
const TARGET_DISCOVERY_FETCH_TIMEOUT_MS = 3_000;
const RESIZE_RECOVERY_TIMEOUT_MS = 5_000;
const RESIZE_RECOVERY_POLL_MS = 40;
const MAX_STDERR_TAIL = 16_384;

const domSource = fs.readFileSync(path.join(ROOT, 'src/shared/dom.js'), 'utf8');
const injectSource = fs.readFileSync(path.join(ROOT, 'src/main/harness-chrome-inject.js'), 'utf8');
const tokensCss = fs.readFileSync(path.join(ROOT, 'src/shared/dsh-webui-tokens.css'), 'utf8');
// Same payload shape as src/main/chrome.js (`injectScript`): whaleDom first, then the chrome IIFE.
const chromeInjectPayload = ['(() => {', domSource, 'return ' + injectSource, '})()'].join('\n');

function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function waitForProcessExit(proc, timeoutMs) {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onExit = () => { clearTimeout(timer); resolve(true); };
    const timer = setTimeout(() => { proc.off('exit', onExit); resolve(false); }, timeoutMs);
    timer.unref?.();
    proc.once('exit', onExit);
  });
}

function findChromiumBinary() {
  const candidates = [
    process.env.WCO_CHROME_PATH,
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/local/bin/chromium',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  return null;
}

function buildChildTmpEnv(tmpDir) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!TMP_ENV_NAMES.has(key.toUpperCase()) && key !== 'NODE_OPTIONS') env[key] = value;
  }
  env.TMPDIR = tmpDir;
  env.TEMP = tmpDir;
  env.TMP = tmpDir;
  env.NODE_DISABLE_COMPILE_CACHE = '1';
  return env;
}

function startFixtureServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      if (parsed.pathname === '/tokens.css') {
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(tokensCss);
        return;
      }
      if (parsed.pathname !== '/') {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const platform = parsed.searchParams.get('platform') || '';
      const theme = parsed.searchParams.get('theme') === 'dark' ? 'dark' : 'light';
      const tabs = parsed.searchParams.get('tabs') === 'false' ? 'false' : 'true';
      const darkAttr = theme === 'dark' ? 'data-ds-dark-theme' : '';
      const platformAttr = platform ? `data-platform="${platform}"` : '';
      const html = `<!doctype html>
<html ${platformAttr} data-dsh-theme="deepseek" ${darkAttr} data-desktop-tabs="${tabs}" lang="zh-CN">
<head>
<meta charset="utf-8">
<link rel="stylesheet" href="/tokens.css">
<style>
  html, body { margin: 0; width: 100%; height: 100%; font-family: "Segoe UI", sans-serif; }
  .fixture-topbar { position: fixed; top: 0; left: 0; right: 0; height: 40px; border-bottom: 1px solid var(--dsw-alias-border-l2); box-sizing: border-box; -webkit-app-region: drag; }
  .fixture-trailing { position: fixed; top: 6px; right: var(--dshd-wco-controls, 8px); width: 56px; height: 28px; border-radius: 8px; background: var(--dsw-alias-interactive-bg-hover); }
  .fixture-sidebar { position: fixed; top: 40px; left: 0; bottom: 0; width: 240px; border-right: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-base); box-sizing: border-box; }
</style>
</head>
<body>
  <div class="fixture-topbar" id="fixture-topbar"></div>
  <div class="fixture-trailing" id="fixture-trailing"></div>
  <div class="fixture-sidebar"></div>
</body>
</html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

const BRIDGE_STUB = `(() => {
  const stateListeners = [];
  const timeline = [];
  window.__wcoTest = { actions: [], timeline, stateListeners, reports: [] };
  window.shell = {
    windowAction(act) {
      window.__wcoTest.actions.push(act);
      timeline.push('action:' + act);
    },
    reportChrome(sample) {
      window.__wcoTest.reports.push(sample);
    },
    onWindowState(fn) {
      stateListeners.push(fn);
    },
    getWindowState() {
      return Promise.resolve({ maximized: false, fullscreen: false });
    },
  };
})()`;

async function launchCdpBrowser(chromeBin, {
  connectTimeoutMs = CDP_CONNECT_TIMEOUT_MS,
  targetTimeoutMs = TARGET_DISCOVERY_TIMEOUT_MS,
  exitWaitMs = 5000,
  spawnImpl = spawn,
} = {}) {
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-wco-chrome-'));
  const userDataDir = path.join(sessionDir, 'profile');
  const chromeTmpDir = path.join(sessionDir, 'tmp');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(chromeTmpDir, { recursive: true });

  const proc = spawnImpl(chromeBin, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-extensions',
    '--disable-crash-reporter',
    '--disable-background-networking',
    '--no-first-run',
    '--no-default-browser-check',
    '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ], {
    ...spawnTreeOptions(),
    env: buildChildTmpEnv(chromeTmpDir),
    stdio: ['ignore', 'ignore', 'pipe'],
  });

  let stderrTail = '';
  proc.stderr.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-MAX_STDERR_TAIL);
  });

  /** @type {WebSocket | null} */
  let ws = null;
  let nextId = 1;
  /** @type {Map<number, { resolve: (v: any) => void, reject: (e: Error) => void, timer: ReturnType<typeof setTimeout> }>} */
  const pending = new Map();
  const eventWaiters = new Set();
  let cleanupPromise = null;

  const rejectAll = (reason) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    pending.clear();
    for (const waiter of eventWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(reason));
    }
    eventWaiters.clear();
  };

  function send(method, params = {}, timeoutMs = CDP_COMMAND_TIMEOUT_MS) {
    if (!ws || ws.readyState !== 1) return Promise.reject(new Error(`CDP socket is not open for ${method}`));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timeout waiting for ${method}`));
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  }

  // Single idempotent teardown used by both normal close() and every startup failure path,
  // so a Chromium that stays alive (or never exposes CDP) never leaks its process or sessionDir.
  function close() {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      try {
        await send('Browser.close', {}, 3000);
      } catch { /* Browser socket may not be open or browser may already be gone. */ }
      rejectAll('CDP session closed');
      try { ws?.close(); } catch { /* Ignore teardown errors on closed socket. */ }
      const exited = await waitForProcessExit(proc, exitWaitMs);
      if (!exited && proc.exitCode === null && proc.signalCode === null && proc.pid) {
        try { await killProcessTree(proc.pid, { graceMs: 1000 }); } catch { /* Already exited. */ }
        await waitForProcessExit(proc, 3000);
      }
      try { proc.stderr?.destroy(); } catch { /* Stream may already be destroyed. */ }
      fs.rmSync(sessionDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    })();
    return cleanupPromise;
  }

  try {
    const wsUrl = await new Promise((resolve, reject) => {
      let settled = false;
      const onData = (chunk) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-MAX_STDERR_TAIL);
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrTail);
        if (m) finish(null, m[1]);
      };
      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        proc.stderr.off('data', onData);
        proc.off('exit', onExit);
        proc.off('error', onError);
        if (err) reject(err);
        else resolve(value);
      };
      const onExit = (code, signal) => finish(new Error(`Chrome exited early (code=${code}, signal=${signal}): ${stderrTail.slice(-1000)}`));
      const onError = (err) => finish(err);
      const timer = setTimeout(() => finish(new Error(`Timed out waiting for Chrome DevTools: ${stderrTail.slice(-1000)}`)), connectTimeoutMs);
      timer.unref?.();
      proc.on('exit', onExit);
      proc.on('error', onError);
      proc.stderr.on('data', onData);
    });

    const baseHttp = wsUrl.replace(/^ws:\/\//, 'http://').replace(/\/devtools\/browser\/.*$/, '');
    const targetBudgetMs = Math.max(1, Math.min(targetTimeoutMs, connectTimeoutMs));
    const targetDeadline = Date.now() + targetBudgetMs;
    let targetAttempts = 0;
    let lastTargetError = null;
    let lastTargetSummary = 'none';
    let retryDelayMs = TARGET_DISCOVERY_INITIAL_DELAY_MS;
    let pageTarget = null;
    while (!pageTarget) {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        throw new Error(`Chrome exited during page target discovery (code=${proc.exitCode}, signal=${proc.signalCode}): ${stderrTail.slice(-1000)}`);
      }
      const remainingMs = targetDeadline - Date.now();
      if (remainingMs <= 0) break;
      targetAttempts += 1;
      try {
        const listRes = await fetch(`${baseHttp}/json/list`, {
          signal: AbortSignal.timeout(Math.max(1, Math.min(TARGET_DISCOVERY_FETCH_TIMEOUT_MS, remainingMs))),
        });
        if (!listRes.ok) {
          lastTargetError = new Error(`Chrome /json/list returned HTTP ${listRes.status}`);
        } else {
          const body = await listRes.json();
          const targets = Array.isArray(body) ? body : [];
          lastTargetSummary = targets.length > 0
            ? targets.map((target) => String(target?.type || 'unknown')).join(',')
            : 'empty';
          pageTarget = targets.find((target) => target?.type === 'page' && target.webSocketDebuggerUrl) || null;
          lastTargetError = pageTarget ? null : new Error('no connectable page target listed yet');
        }
      } catch (err) {
        lastTargetError = err instanceof Error ? err : new Error(String(err));
      }
      if (pageTarget) break;
      const afterAttemptMs = targetDeadline - Date.now();
      if (afterAttemptMs <= 0) break;
      await sleep(Math.min(retryDelayMs, afterAttemptMs));
      retryDelayMs = Math.min(TARGET_DISCOVERY_MAX_DELAY_MS, Math.ceil(retryDelayMs * 1.5));
    }
    assert.ok(
      pageTarget,
      `Chrome must expose a page target within ${targetBudgetMs}ms `
      + `(${targetAttempts} /json/list attempts, last target types: ${lastTargetSummary}, last error: ${lastTargetError ? lastTargetError.message : 'none'}); `
      + `stderr tail: ${stderrTail.slice(-1000)}`,
    );

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket open timed out')), connectTimeoutMs);
      timer.unref?.();
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP WebSocket error')); }, { once: true });
    });

    const activeWs = ws;
    activeWs.addEventListener('message', (evt) => {
      let msg;
      try {
        msg = JSON.parse(String(evt.data));
      } catch {
        return; // Non-JSON frame cannot carry a CDP response.
      }
      if (msg.id && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(msg.error.message || 'CDP command failed'));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.method) {
        for (const waiter of [...eventWaiters]) {
          if (waiter.method !== msg.method) continue;
          eventWaiters.delete(waiter);
          clearTimeout(waiter.timer);
          waiter.resolve(msg.params);
        }
      }
    });
    activeWs.addEventListener('close', () => rejectAll('CDP WebSocket closed'));

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Page.bringToFront');
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
    await send('Page.addScriptToEvaluateOnNewDocument', { source: BRIDGE_STUB });
  } catch (err) {
    await close();
    throw err;
  }

  function onceEvent(method, timeoutMs = CDP_COMMAND_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const waiter = {
        method,
        resolve,
        reject,
        timer: setTimeout(() => {
          eventWaiters.delete(waiter);
          reject(new Error(`CDP timeout waiting for event ${method}`));
        }, timeoutMs),
      };
      waiter.timer.unref?.();
      eventWaiters.add(waiter);
    });
  }

  async function evaluate(fnOrExpr, ...args) {
    const expression = typeof fnOrExpr === 'function'
      ? `(${fnOrExpr.toString()})(${args.map((a) => JSON.stringify(a)).join(',')})`
      : fnOrExpr;
    const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Runtime.evaluate failed');
    }
    return res.result?.value;
  }

  async function navigate(url) {
    const loaded = onceEvent('Page.loadEventFired');
    await send('Page.navigate', { url });
    await loaded;
  }

  async function loadHarness({ platform = 'win32', theme = 'dark', tabs = 'true' } = {}) {
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
    await navigate(`http://127.0.0.1:${fixturePort}/?platform=${encodeURIComponent(platform)}&theme=${theme}&tabs=${tabs}`);
    const sample = await evaluate(chromeInjectPayload);
    await evaluate(() => {
      const host = document.getElementById('dshd-shell-controls');
      if (!host) throw new Error('missing #dshd-shell-controls after inject');
      host.addEventListener('pointerdown', (e) => {
        const act = e.target && e.target.closest ? e.target.closest('[data-act]')?.dataset.act : null;
        window.__wcoTest.timeline.push(`pointerdown:${act || 'other'}`);
      }, true);
      host.addEventListener('click', (e) => {
        const act = e.target && e.target.closest ? e.target.closest('[data-act]')?.dataset.act : null;
        window.__wcoTest.timeline.push(`click:${act || 'other'}:${e.detail}`);
      }, true);
      return true;
    });
    return sample;
  }

  let fixturePort = 0;
  const setFixturePort = (port) => { fixturePort = port; };

  async function moveMouse(x, y, buttons = 0) {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons });
  }

  async function pressMouse(x, y) {
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  }

  async function releaseMouse(x, y) {
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  }

  async function capturePng(filePath, clip) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const { data } = await send('Page.captureScreenshot', {
      format: 'png',
      ...(clip ? { clip: { ...clip, scale: 1 } } : {}),
    });
    fs.writeFileSync(filePath, Buffer.from(data, 'base64'));
  }

  return { send, evaluate, loadHarness, moveMouse, pressMouse, releaseMouse, capturePng, setFixturePort, close, stderrTail: () => stderrTail };
}

async function readPlateGeometry(page) {
  return page.evaluate(() => {
    const host = document.getElementById('dshd-shell-controls');
    const style = getComputedStyle(host);
    const buttons = Array.from(host.querySelectorAll('button[data-act]'));
    const rects = buttons.map((btn) => {
      const r = btn.getBoundingClientRect();
      const cs = getComputedStyle(btn);
      return {
        act: btn.dataset.act,
        left: r.left,
        right: r.right,
        top: r.top,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
        radius: cs.borderRadius,
        bg: cs.backgroundColor,
        color: cs.color,
        appRegion: String(cs.webkitAppRegion || cs.appRegion || ''),
        pointerEvents: cs.pointerEvents,
        hovered: btn.matches(':hover'),
      };
    });
    const hostRect = host.getBoundingClientRect();
    const rootStyle = getComputedStyle(document.documentElement);
    const inlineRootStyle = document.documentElement.style;
    const trailing = document.getElementById('fixture-trailing');
    const trailingRect = trailing.getBoundingClientRect();
    const centerHits = buttons.map((btn) => {
      const r = btn.getBoundingClientRect();
      const center = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const topPlus1 = document.elementFromPoint(r.left + r.width / 2, r.top + 1);
      const iconSvg = btn.querySelector('svg');
      const iconBox = iconSvg ? iconSvg.getBoundingClientRect() : null;
      const iconHit = iconBox ? document.elementFromPoint(iconBox.left + iconBox.width / 2, iconBox.top + iconBox.height / 2) : null;
      const closestAct = (el) => (el && el.closest ? el.closest('[data-act]')?.dataset.act || null : null);
      return {
        center: closestAct(center),
        topPlus1: closestAct(topPlus1),
        icon: closestAct(iconHit),
      };
    });
    const trailingCenterHit = document.elementFromPoint(trailingRect.left + trailingRect.width / 2, trailingRect.top + trailingRect.height / 2);
    return {
      viewportWidth: window.innerWidth,
      host: {
        left: hostRect.left,
        right: hostRect.right,
        top: hostRect.top,
        bottom: hostRect.bottom,
        width: hostRect.width,
        height: hostRect.height,
        display: style.display,
        alignItems: style.alignItems,
        justifyContent: style.justifyContent,
        gap: style.gap,
        paddingTop: style.paddingTop,
        paddingRight: style.paddingRight,
        paddingBottom: style.paddingBottom,
        paddingLeft: style.paddingLeft,
        appRegion: String(style.webkitAppRegion || style.appRegion || ''),
        pointerEvents: style.pointerEvents,
        buttonCount: buttons.length,
        inlineWidth: host.style.width,
        inlineHeight: host.style.height,
        inlinePadding: host.style.padding,
        inlineAlignItems: host.style.alignItems,
      },
      vars: {
        wcoControls: rootStyle.getPropertyValue('--dshd-wco-controls').trim(),
        inlineWcoControls: inlineRootStyle.getPropertyValue('--dshd-wco-controls').trim(),
        wcoCaption: rootStyle.getPropertyValue('--dshd-wco-caption').trim(),
        frameTopClearance: rootStyle.getPropertyValue('--dsh-frame-top-clearance').trim(),
      },
      buttons: rects,
      centerHits,
      trailing: {
        right: trailingRect.right,
        overlapsHost: trailingRect.right > hostRect.left + 0.01,
        gapToMinimize: rects[0] ? rects[0].left - trailingRect.right : null,
        hitId: trailingCenterHit?.id || null,
        hitInsideHost: Boolean(trailingCenterHit && (trailingCenterHit === host || host.contains(trailingCenterHit))),
      },
    };
  });
}

function assertWindowsAGeometry(g, label) {
  assert.equal(g.host.display, 'flex', `${label}: host display`);
  assert.equal(g.host.width, 112, `${label}: host width`);
  assert.equal(g.host.height, 40, `${label}: host height`);
  assert.equal(g.host.left, g.viewportWidth - 112, `${label}: host right-anchored`);
  assert.equal(g.host.right, g.viewportWidth, `${label}: host right flush with viewport`);
  assert.equal(g.host.top, 0, `${label}: host top`);
  assert.equal(g.host.bottom, 40, `${label}: host bottom`);
  assert.equal(g.host.paddingTop, '10px', `${label}: paddingTop`);
  assert.equal(g.host.paddingBottom, '10px', `${label}: paddingBottom (pt <= pb symmetric)`);
  assert.equal(g.host.paddingRight, '12px', `${label}: paddingRight`);
  assert.equal(g.host.gap, '4px', `${label}: computed gap`);
  assert.ok(['flex-start', 'flow-start', 'start'].includes(g.host.alignItems), `${label}: computed alignItems ${g.host.alignItems}`);
  assert.ok(['flex-end', 'flow-end'].includes(g.host.justifyContent), `${label}: justifyContent ${g.host.justifyContent}`);
  assert.equal(g.host.appRegion, 'no-drag', `${label}: host app-region no-drag`);
  assert.equal(g.host.pointerEvents, 'auto', `${label}: host pointer-events`);
  assert.equal(g.host.buttonCount, 3, `${label}: 3 buttons`);
  assert.equal(g.host.inlineWidth, '112px', `${label}: inline width`);
  assert.equal(g.host.inlineHeight, '40px', `${label}: inline height`);
  assert.equal(g.host.inlinePadding, '10px 12px', `${label}: inline padding`);
  assert.equal(g.host.inlineAlignItems, 'flex-start', `${label}: inline alignItems`);
  assert.deepEqual(g.vars, {
    wcoControls: '112px',
    inlineWcoControls: '112px',
    wcoCaption: '40px',
    frameTopClearance: '40px',
  }, `${label}: --dshd-wco-controls and caption vars consistent with host width/height`);

  assert.deepEqual(g.buttons.map((b) => b.act), ['minimize', 'maximize', 'close'], `${label}: button order`);
  g.buttons.forEach((b, i) => {
    assert.equal(b.width, 28, `${label}: button ${i} width`);
    assert.equal(b.height, 28, `${label}: button ${i} height`);
    assert.equal(b.top, 10, `${label}: button ${i} top`);
    assert.equal(b.bottom, 38, `${label}: button ${i} bottom`);
    assert.equal(b.radius, '8px', `${label}: button ${i} border-radius`);
    assert.equal(b.appRegion, 'no-drag', `${label}: button ${i} no-drag`);
    assert.equal(b.pointerEvents, 'auto', `${label}: button ${i} pointer-events`);
    if (i > 0) assert.equal(b.left - g.buttons[i - 1].right, 4, `${label}: gap before button ${i}`);
  });
  const closeBtn = g.buttons[2];
  const minBtn = g.buttons[0];
  assert.equal(g.viewportWidth - closeBtn.right, 12, `${label}: close right inset`);
  assert.equal(minBtn.left - g.host.left, 8, `${label}: left reservation inside host preserved`);
  g.centerHits.forEach((hit, i) => {
    assert.equal(hit.center, g.buttons[i].act, `${label}: DOM center hit button ${i}`);
    assert.equal(hit.topPlus1, g.buttons[i].act, `${label}: DOM top+1 hit button ${i}`);
    assert.equal(hit.icon, g.buttons[i].act, `${label}: DOM SVG icon hit button ${i}`);
  });
  assert.equal(g.trailing.overlapsHost, false, `${label}: topbar trailing control not covered by controls host`);
  assert.equal(g.trailing.gapToMinimize, 8, `${label}: 8px cluster gap between trailing control and minimize`);
  assert.equal(g.trailing.hitId, 'fixture-trailing', `${label}: trailing control stays DOM-hittable`);
  assert.equal(g.trailing.hitInsideHost, false, `${label}: trailing control hit not inside host`);
}

const chromeBin = findChromiumBinary();

test('launchCdpBrowser startup failures terminate child process and remove session directory before rethrowing', async () => {
  const listSessionDirs = () => new Set(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('wisle-wco-chrome-')));
  const before = listSessionDirs();

  // 1. Browser process stays alive without announcing DevTools: hits connect timeout with live child.
  let silentChild = null;
  const silentSpawn = (_bin, _args, opts) => {
    silentChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { ...opts, stdio: ['ignore', 'ignore', 'pipe'] });
    return silentChild;
  };
  await assert.rejects(
    launchCdpBrowser('unused-bin', { connectTimeoutMs: 300, exitWaitMs: 300, spawnImpl: silentSpawn }),
    /Timed out waiting for Chrome DevTools/,
  );
  assert.ok(silentChild, 'silent child spawned');
  assert.ok(silentChild.exitCode !== null || silentChild.signalCode !== null, 'timed-out child process must be terminated before rejection');

  // 2. DevTools endpoint announced but unreachable: /json/list fetch rejects during startup.
  let refusedChild = null;
  const refusedSpawn = (_bin, _args, opts) => {
    const code = 'process.stderr.write("DevTools listening on ws://127.0.0.1:1/devtools/browser/dead\\n"); setInterval(() => {}, 1000);';
    refusedChild = spawn(process.execPath, ['-e', code], { ...opts, stdio: ['ignore', 'ignore', 'pipe'] });
    return refusedChild;
  };
  await assert.rejects(
    launchCdpBrowser('unused-bin', { connectTimeoutMs: 2000, exitWaitMs: 300, spawnImpl: refusedSpawn }),
    /fetch failed/,
  );
  assert.ok(refusedChild, 'refused child spawned');
  assert.ok(refusedChild.exitCode !== null || refusedChild.signalCode !== null, 'refused-startup child process must be terminated before rejection');

  // 2b. DevTools HTTP answers before any page target registers: /json/list polling must retry
  // until its bounded target budget expires, then clean up the live child and sessionDir.
  let listHits = 0;
  const emptyListServer = http.createServer((_req, res) => {
    listHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('[]');
  });
  await new Promise((resolve, reject) => {
    emptyListServer.once('error', reject);
    emptyListServer.listen(0, '127.0.0.1', resolve);
  });
  const emptyListPort = emptyListServer.address().port;
  let pendingTargetChild = null;
  const pendingTargetSpawn = (_bin, _args, opts) => {
    const code = `process.stderr.write("DevTools listening on ws://127.0.0.1:${emptyListPort}/devtools/browser/pending\\n"); setInterval(() => {}, 1000);`;
    pendingTargetChild = spawn(process.execPath, ['-e', code], { ...opts, stdio: ['ignore', 'ignore', 'pipe'] });
    return pendingTargetChild;
  };
  try {
    await assert.rejects(
      launchCdpBrowser('unused-bin', { connectTimeoutMs: 5000, targetTimeoutMs: 400, exitWaitMs: 300, spawnImpl: pendingTargetSpawn }),
      (err) => {
        assert.match(err.message, /Chrome must expose a page target within 400ms/);
        const attemptsMatch = /\((\d+) \/json\/list attempts/.exec(err.message);
        assert.ok(attemptsMatch && Number(attemptsMatch[1]) >= 2, `expected repeated /json/list polls, got: ${err.message}`);
        assert.ok(listHits >= 2, `expected /json/list to be fetched more than once, got ${listHits}`);
        return true;
      },
    );
  } finally {
    emptyListServer.closeAllConnections?.();
    await new Promise((resolve) => emptyListServer.close(resolve));
  }
  assert.ok(pendingTargetChild, 'pending-target child spawned');
  assert.ok(pendingTargetChild.exitCode !== null || pendingTargetChild.signalCode !== null, 'pending-target child process must be terminated before rejection');

  // 3. Spawn itself fails (ENOENT executable): process 'error' path also cleans sessionDir.
  await assert.rejects(
    launchCdpBrowser(path.join(os.tmpdir(), `missing-wco-chrome-${process.pid}-${Date.now()}`), { connectTimeoutMs: 2000, exitWaitMs: 300 }),
    /ENOENT/,
  );

  assert.deepEqual(listSessionDirs(), before, 'no wisle-wco-chrome-* session directories left behind after failed startups');
});

test('headless Chromium verifies verbatim chrome inject Windows A geometry, release-minimize, hover, and non-Windows isolation', {
  skip: !chromeBin && process.env.WHALE_REQUIRE_TEST_PREREQS !== '1' ? 'Chromium binary not found in environment' : false,
  timeout: 120_000,
}, async (t) => {
  assert.ok(chromeBin, 'Chromium binary is required when WHALE_REQUIRE_TEST_PREREQS is set');
  const { server, baseUrl } = await startFixtureServer();
  const port = Number(new URL(baseUrl).port);
  let page = null;
  const screenshotDir = process.env.WCO_SCREENSHOT_DIR || '';

  try {
    page = await launchCdpBrowser(chromeBin);
    page.setFixturePort(port);

    await t.test('Windows A geometry holds in Tabs and Classic, after resize/tampering, window state pushes, and double injection', async () => {
      const sample = await page.loadHarness({ platform: 'win32', theme: 'dark', tabs: 'true' });
      assert.equal(sample.desktopTabs, true);
      assertWindowsAGeometry(await readPlateGeometry(page), 'initial Tabs');

      await page.evaluate(() => {
        document.documentElement.setAttribute('data-desktop-tabs', 'false');
      });
      await sleep(160);
      assertWindowsAGeometry(await readPlateGeometry(page), 'switched to Classic via theme observer');

      const tamperedWidth = await page.evaluate(() => {
        const host = document.getElementById('dshd-shell-controls');
        host.style.padding = '6px 8px';
        host.style.width = '108px';
        host.style.alignItems = 'center';
        window.dispatchEvent(new Event('resize'));
        return host.getBoundingClientRect().width;
      });
      assert.equal(tamperedWidth, 108, 'tampered host width applies before resize recovery');
      const resizeStartedAt = Date.now();
      const resizeDeadline = resizeStartedAt + RESIZE_RECOVERY_TIMEOUT_MS;
      let restoredGeometry = await readPlateGeometry(page);
      while (restoredGeometry.host.width !== 112 && Date.now() < resizeDeadline) {
        await sleep(Math.min(RESIZE_RECOVERY_POLL_MS, resizeDeadline - Date.now()));
        restoredGeometry = await readPlateGeometry(page);
      }
      assertWindowsAGeometry(
        restoredGeometry,
        `after resize re-measure restores A (waited ${Date.now() - resizeStartedAt}ms, measured width ${restoredGeometry.host.width})`,
      );

      await page.evaluate(() => {
        for (const fn of window.__wcoTest.stateListeners) fn({ maximized: true, fullscreen: false });
      });
      const maximizedState = await page.evaluate(() => ({
        mode: document.querySelector('#dshd-shell-controls [data-act="maximize"]')?.dataset.mode,
        label: document.querySelector('#dshd-shell-controls [data-act="maximize"]')?.getAttribute('aria-label'),
        maximizedAttr: document.documentElement.hasAttribute('data-window-maximized'),
      }));
      assert.deepEqual(maximizedState, { mode: 'restore', label: '还原', maximizedAttr: true });
      assertWindowsAGeometry(await readPlateGeometry(page), 'maximized state keeps A geometry');

      await page.evaluate(() => {
        for (const fn of window.__wcoTest.stateListeners) fn({ maximized: false, fullscreen: false });
      });
      await sleep(30);
      await page.evaluate(chromeInjectPayload);
      const count = await page.evaluate(() => document.querySelectorAll('#dshd-shell-controls').length);
      assert.equal(count, 1, 're-injecting script must not duplicate host');
      assertWindowsAGeometry(await readPlateGeometry(page), 're-injected script keeps A');
    });

    await t.test('Windows real CDP mouse clicks trigger minimize once on release, cancel on drag-out, keep maximize on press and close on release', async () => {
      await page.loadHarness({ platform: 'win32', theme: 'dark', tabs: 'true' });
      const initial = await readPlateGeometry(page);
      const [minBtn, maxBtn, closeBtn] = initial.buttons;
      const minC = { x: minBtn.left + minBtn.width / 2, y: minBtn.top + minBtn.height / 2 };
      const maxC = { x: maxBtn.left + maxBtn.width / 2, y: maxBtn.top + maxBtn.height / 2 };
      const closeC = { x: closeBtn.left + closeBtn.width / 2, y: closeBtn.top + closeBtn.height / 2 };

      const clearLog = () => page.evaluate(() => {
        window.__wcoTest.actions.length = 0;
        window.__wcoTest.timeline.length = 0;
      });
      const getLog = () => page.evaluate(() => ({
        actions: [...window.__wcoTest.actions],
        timeline: [...window.__wcoTest.timeline],
      }));

      // Minimize center click: nothing on press, one minimize on release click.
      await page.moveMouse(minC.x, minC.y);
      await page.pressMouse(minC.x, minC.y);
      await sleep(30);
      assert.deepEqual((await getLog()).actions, [], 'Windows minimize must not dispatch while pointer is held down');
      await page.releaseMouse(minC.x, minC.y);
      await sleep(50);
      assert.deepEqual((await getLog()).timeline, [
        'pointerdown:minimize',
        'click:minimize:1',
        'action:minimize',
      ], 'Windows minimize dispatches once on release click (inner SVG target delegates via closest)');
      await page.moveMouse(40, 200);
      await sleep(20);

      // Minimize upper edge (top + 2 CSS px) click also triggers once on release.
      await clearLog();
      await page.moveMouse(minC.x, minBtn.top + 2);
      await page.pressMouse(minC.x, minBtn.top + 2);
      await sleep(20);
      assert.deepEqual((await getLog()).actions, [], 'minimize at top+2 stays silent during press');
      await page.releaseMouse(minC.x, minBtn.top + 2);
      await sleep(50);
      assert.deepEqual((await getLog()).actions, ['minimize'], 'minimize at top+2 dispatches once on release');
      await page.moveMouse(40, 200);
      await sleep(20);

      // Press on minimize, drag outside the host, release: no action dispatched.
      await clearLog();
      await page.moveMouse(minC.x, minC.y);
      await page.pressMouse(minC.x, minC.y);
      await sleep(20);
      await page.moveMouse(minBtn.left - 80, minC.y, 1);
      await sleep(20);
      await page.releaseMouse(minBtn.left - 80, minC.y);
      await sleep(60);
      const dragLog = await getLog();
      assert.deepEqual(dragLog.actions, [], 'press-drag-out release must not trigger minimize');
      assert.ok(!dragLog.timeline.includes('click:minimize:1'), 'release off button does not fire click on minimize');
      await page.moveMouse(40, 200);
      await sleep(20);

      // Press on minimize, release on maximize: neither button gets a click action (maximize was not pressed).
      await clearLog();
      await page.moveMouse(minC.x, minC.y);
      await page.pressMouse(minC.x, minC.y);
      await sleep(20);
      await page.moveMouse(maxC.x, maxC.y, 1);
      await sleep(20);
      await page.releaseMouse(maxC.x, maxC.y);
      await sleep(60);
      assert.deepEqual((await getLog()).actions, [], 'press on minimize + release on maximize never fires minimize on click');
      await page.moveMouse(40, 200);
      await sleep(20);

      // Maximize fires on press (before release), and release click does not fire it a second time.
      await clearLog();
      await page.moveMouse(maxC.x, maxC.y);
      await page.pressMouse(maxC.x, maxC.y);
      await sleep(30);
      assert.deepEqual((await getLog()).actions, ['maximize'], 'maximize still dispatches on pointerdown press');
      await page.releaseMouse(maxC.x, maxC.y);
      await sleep(50);
      assert.deepEqual((await getLog()).timeline, [
        'pointerdown:maximize',
        'action:maximize',
        'click:maximize:1',
      ], 'maximize dispatches once (on press), not again on click');
      await page.moveMouse(40, 200);
      await sleep(20);

      // Close still waits for release click.
      await clearLog();
      await page.moveMouse(closeC.x, closeC.y);
      await page.pressMouse(closeC.x, closeC.y);
      await sleep(30);
      assert.deepEqual((await getLog()).actions, [], 'close still waits for release click');
      await page.releaseMouse(closeC.x, closeC.y);
      await sleep(50);
      assert.deepEqual((await getLog()).timeline, [
        'pointerdown:close',
        'click:close:1',
        'action:close',
      ], 'close dispatches once on release click');
      await page.moveMouse(40, 200);
      await sleep(20);

      // Keyboard activation (focus + real Enter/Space key events via CDP and detail 0 programmatic AT click) each fire once.
      const assertFocused = () => page.evaluate(() => ({
        focused: document.hasFocus(),
        activeAct: document.activeElement?.dataset?.act || null,
      }));
      await clearLog();
      await page.evaluate(() => document.querySelector('#dshd-shell-controls [data-act="minimize"]').focus());
      const focusState = await assertFocused();
      assert.equal(focusState.activeAct, 'minimize', `minimize button focused (${JSON.stringify(focusState)})`);
      await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
      await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
      await sleep(60);
      assert.deepEqual((await getLog()).timeline, ['click:minimize:0', 'action:minimize'], 'keyboard Enter fires Windows minimize once via detail 0 click');

      await clearLog();
      await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', text: ' ', unmodifiedText: ' ', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 });
      await sleep(20);
      assert.deepEqual((await getLog()).actions, [], 'Space on button does not fire before keyup');
      await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 });
      await sleep(60);
      assert.deepEqual((await getLog()).timeline, ['click:minimize:0', 'action:minimize'], 'keyboard Space fires Windows minimize once on release (detail 0)');

      await clearLog();
      await page.evaluate(() => document.querySelector('#dshd-shell-controls [data-act="minimize"]').click());
      await sleep(30);
      assert.deepEqual((await getLog()).timeline, ['click:minimize:0', 'action:minimize'], 'AT/programmatic detail 0 click fires Windows minimize once');

      // Verify repeated real mouse clicks do not accumulate listeners or drop events.
      await clearLog();
      for (let i = 0; i < 5; i += 1) {
        await page.moveMouse(minC.x, minC.y);
        await page.pressMouse(minC.x, minC.y);
        await sleep(15);
        await page.releaseMouse(minC.x, minC.y);
        await sleep(35);
      }
      assert.deepEqual((await getLog()).actions, Array(5).fill('minimize'), '5 release clicks produce exactly 5 minimize actions');
      await page.moveMouse(40, 200);
    });

    await t.test('Light and dark theme hover colors stay inside unchanged 28x28 radius-8 buttons at top 10', async () => {
      const expected = {
        dark: {
          restColor: 'rgb(207, 211, 214)',
          normalBg: 'rgba(255, 255, 255, 0.08)',
          normalColor: 'rgb(249, 250, 251)',
        },
        light: {
          restColor: 'rgb(97, 102, 107)',
          normalBg: 'rgba(38, 49, 72, 0.06)',
          normalColor: 'rgb(15, 17, 21)',
        },
      };
      for (const theme of ['dark', 'light']) {
        await page.loadHarness({ platform: 'win32', theme, tabs: 'true' });
        await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 3, mobile: false });
        await page.send('Emulation.setDefaultBackgroundColorOverride', {
          color: theme === 'dark' ? { r: 21, g: 21, b: 23, a: 1 } : { r: 255, g: 255, b: 255, a: 1 },
        });
        await page.moveMouse(40, 200);
        await sleep(220);

        const rest = await readPlateGeometry(page);
        assertWindowsAGeometry(rest, `${theme} rest geometry`);
        for (const b of rest.buttons) {
          assert.equal(b.bg, 'rgba(0, 0, 0, 0)', `${theme} rest bg transparent`);
          assert.equal(b.color, expected[theme].restColor, `${theme} rest color`);
          assert.equal(b.hovered, false);
        }
        if (screenshotDir) {
          await page.capturePng(path.join(screenshotDir, `wco-a-${theme}-rest-corner.png`), { x: 1280 - 260, y: 0, width: 260, height: 90 });
          await page.capturePng(path.join(screenshotDir, `wco-a-${theme}-rest-window.png`));
        }

        for (const act of ['minimize', 'maximize', 'close']) {
          const target = rest.buttons.find((b) => b.act === act);
          const cx = target.left + target.width / 2;
          const cy = target.top + target.height / 2;
          await page.moveMouse(cx, cy);
          await sleep(220);
          const hoveredGeo = await readPlateGeometry(page);
          assertWindowsAGeometry(hoveredGeo, `${theme} hover ${act} geometry unchanged`);
          for (const b of hoveredGeo.buttons) {
            if (b.act === act) {
              assert.equal(b.hovered, true, `${theme} ${act} matches :hover`);
              if (act === 'close') {
                assert.equal(b.bg, 'rgb(232, 17, 35)', `${theme} close hover red bg`);
                assert.equal(b.color, 'rgb(255, 255, 255)', `${theme} close hover white icon`);
              } else {
                assert.equal(b.bg, expected[theme].normalBg, `${theme} ${act} normal hover bg`);
                assert.equal(b.color, expected[theme].normalColor, `${theme} ${act} normal hover icon color`);
              }
            } else {
              assert.equal(b.hovered, false, `${theme} non-target button ${b.act} not hovered`);
              assert.equal(b.bg, 'rgba(0, 0, 0, 0)', `${theme} non-target button ${b.act} stays transparent`);
            }
          }
          if (screenshotDir) {
            await page.capturePng(path.join(screenshotDir, `wco-a-${theme}-hover-${act}-corner.png`), { x: 1280 - 260, y: 0, width: 260, height: 90 });
          }
        }
        await page.moveMouse(40, 200);
        await sleep(180);
        await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      }
    });

    await t.test('Linux and macOS isolation: Linux keeps 6/8 + press-minimize, macOS keeps hidden host and 8px inset', async () => {
      await page.loadHarness({ platform: 'linux', theme: 'dark', tabs: 'true' });
      const linuxGeo = await readPlateGeometry(page);
      assert.equal(linuxGeo.host.width, 108);
      assert.equal(linuxGeo.host.height, 40);
      assert.equal(linuxGeo.host.paddingTop, '6px');
      assert.equal(linuxGeo.host.paddingBottom, '6px');
      assert.equal(linuxGeo.host.paddingRight, '8px');
      assert.equal(linuxGeo.host.alignItems, 'center');
      assert.equal(linuxGeo.host.inlinePadding, '6px 8px');
      assert.equal(linuxGeo.host.inlineAlignItems, 'center');
      assert.equal(linuxGeo.vars.wcoControls, '108px');
      assert.equal(linuxGeo.vars.inlineWcoControls, '108px');
      assert.equal(linuxGeo.buttons.length, 3);
      for (const b of linuxGeo.buttons) {
        assert.equal(b.width, 28);
        assert.equal(b.height, 28);
        assert.equal(b.top, 6);
        assert.equal(b.bottom, 34);
      }
      assert.equal(1280 - linuxGeo.buttons[2].right, 8, 'Linux close right inset stays 8px');

      // Linux minimize still dispatches on pointerdown press (not deferred to click).
      const lmin = linuxGeo.buttons[0];
      await page.moveMouse(lmin.left + 14, lmin.top + 14);
      await page.pressMouse(lmin.left + 14, lmin.top + 14);
      await sleep(30);
      const linuxPressed = await page.evaluate(() => [...window.__wcoTest.actions]);
      assert.deepEqual(linuxPressed, ['minimize'], 'Linux minimize still dispatches on press');
      await page.releaseMouse(lmin.left + 14, lmin.top + 14);
      await sleep(50);
      const linuxReleased = await page.evaluate(() => [...window.__wcoTest.actions]);
      assert.deepEqual(linuxReleased, ['minimize'], 'Linux pointer click does not double-fire minimize');
      await page.moveMouse(40, 200);

      // Linux Classic mode is also unchanged.
      await page.loadHarness({ platform: 'linux', theme: 'light', tabs: 'false' });
      const linuxClassic = await readPlateGeometry(page);
      assert.equal(linuxClassic.host.width, 108);
      assert.equal(linuxClassic.buttons[0].top, 6);
      assert.equal(1280 - linuxClassic.buttons[2].right, 8);

      await page.loadHarness({ platform: 'darwin', theme: 'dark', tabs: 'true' });
      const macGeo = await readPlateGeometry(page);
      assert.equal(macGeo.host.display, 'none', 'macOS injected host stays display:none');
      assert.equal(macGeo.host.buttonCount, 0, 'macOS injected host mounts 0 buttons');
      assert.equal(macGeo.vars.wcoControls, '8px');
      assert.equal(macGeo.vars.inlineWcoControls, '8px');
    });
  } finally {
    if (page) await page.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});
