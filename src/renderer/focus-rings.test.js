'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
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
const CDP_EVENT_TIMEOUT_MS = 20_000;
const MAX_STDERR_TAIL = 16_384;

function buildChildTmpEnv(tmpDir) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!TMP_ENV_NAMES.has(key.toUpperCase())) env[key] = value;
  }
  env.TMPDIR = tmpDir;
  env.TEMP = tmpDir;
  env.TMP = tmpDir;
  return env;
}

function waitForProcessExit(proc, timeoutMs) {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      proc.off('exit', onExit);
      resolve(false);
    }, timeoutMs);
    function onExit() {
      clearTimeout(timer);
      resolve(true);
    }
    proc.once('exit', onExit);
  });
}

async function forceKillProcessTree(proc) {
  if (proc.exitCode !== null || proc.signalCode !== null || !proc.pid) return;
  try {
    await killProcessTree(proc.pid, { graceMs: 1000 });
  } catch { /* ignore already-exited browser */ }
}

const MIME_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

function findChromiumBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].filter(Boolean);
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  return null;
}

function startStaticServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      let rel = decodeURIComponent(urlPath).replace(/^\/+/, '');
      // Mirror Electron's renderer token resolution for pet-live2d.html
      if (rel === 'src/renderer/dsh-webui-tokens.css') {
        rel = 'src/shared/dsh-webui-tokens.css';
      }
      const abs = path.resolve(ROOT, rel);
      if (!abs.startsWith(ROOT) || !fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(abs).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      fs.createReadStream(abs).pipe(res);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function formatStderrSuffix(stderr) {
  const trimmed = String(stderr || '').trim();
  return trimmed ? `\nChrome stderr:\n${trimmed}` : '';
}

function waitForWebSocketOpen(ws, proc, timeoutMs = CDP_CONNECT_TIMEOUT_MS, getStderr = () => '') {
  if (proc && (proc.exitCode !== null || proc.signalCode !== null)) {
    return Promise.reject(new Error(`Chrome exited before CDP WebSocket opened (code=${proc.exitCode}, signal=${proc.signalCode})${formatStderrSuffix(getStderr())}`));
  }
  if (ws.readyState === 1) return Promise.resolve();
  if (ws.readyState >= 2) {
    return Promise.reject(new Error(`CDP WebSocket already closed (readyState=${ws.readyState})${formatStderrSuffix(getStderr())}`));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.removeEventListener('open', onOpen);
      ws.removeEventListener('error', onError);
      ws.removeEventListener('close', onClose);
      proc?.off?.('exit', onExit);
      proc?.off?.('error', onProcError);
      if (err) reject(err);
      else resolve();
    };
    const onOpen = () => settle(null);
    const onError = (evt) => {
      const detail = evt?.error?.message || evt?.message || 'WebSocket error';
      settle(new Error(`CDP WebSocket failed to open: ${detail}${formatStderrSuffix(getStderr())}`));
    };
    const onClose = (evt) => {
      settle(new Error(`CDP WebSocket closed before opening (code=${evt?.code ?? 'unknown'})${formatStderrSuffix(getStderr())}`));
    };
    const onExit = (code, signal) => {
      settle(new Error(`Chrome exited before CDP WebSocket opened (code=${code}, signal=${signal})${formatStderrSuffix(getStderr())}`));
    };
    const onProcError = (err) => {
      settle(new Error(`Chrome process error before CDP WebSocket opened: ${err?.message || err}${formatStderrSuffix(getStderr())}`));
    };
    const timer = setTimeout(() => {
      settle(new Error(`Timed out after ${timeoutMs}ms opening CDP WebSocket${formatStderrSuffix(getStderr())}`));
    }, timeoutMs);
    timer.unref?.();
    ws.addEventListener('open', onOpen);
    ws.addEventListener('error', onError);
    ws.addEventListener('close', onClose);
    proc?.on?.('exit', onExit);
    proc?.on?.('error', onProcError);
  });
}

function createCdpClient(ws, proc, {
  commandTimeoutMs = CDP_COMMAND_TIMEOUT_MS,
  eventTimeoutMs = CDP_EVENT_TIMEOUT_MS,
  getStderr = () => '',
} = {}) {
  let nextId = 1;
  /** @type {Map<number, { resolve: (value: any) => void, reject: (err: Error) => void, timer: ReturnType<typeof setTimeout> }>} */
  const pending = new Map();
  /** @type {Set<{ method: string, resolve: (value: any) => void, reject: (err: Error) => void, timer: ReturnType<typeof setTimeout> }>} */
  const eventWaiters = new Set();
  /** @type {Error | null} */
  let closedError = null;
  let detached = false;

  const detach = () => {
    if (detached) return;
    detached = true;
    ws.removeEventListener('message', onMessage);
    ws.removeEventListener('close', onClose);
    ws.removeEventListener('error', onError);
    proc?.off?.('exit', onExit);
    proc?.off?.('error', onProcError);
  };

  const abortAll = (reason) => {
    if (closedError) return;
    closedError = new Error(`${reason}${formatStderrSuffix(getStderr())}`);
    detach();
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(closedError);
    }
    pending.clear();
    for (const waiter of eventWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(closedError);
    }
    eventWaiters.clear();
  };

  const onMessage = (evt) => {
    let msg;
    try {
      msg = JSON.parse(String(evt.data));
    } catch {
      return;
    }
    if (msg.id && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else entry.resolve(msg.result);
    } else if (msg.method && eventWaiters.size > 0) {
      for (const waiter of Array.from(eventWaiters)) {
        if (waiter.method !== msg.method) continue;
        eventWaiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve(msg.params);
      }
    }
  };

  const onClose = (evt) => abortAll(`CDP WebSocket closed unexpectedly (code=${evt?.code ?? 'unknown'})`);
  const onError = (evt) => abortAll(`CDP WebSocket error: ${evt?.error?.message || evt?.message || 'unknown'}`);
  const onExit = (code, signal) => abortAll(`Chrome exited unexpectedly during CDP session (code=${code}, signal=${signal})`);
  const onProcError = (err) => abortAll(`Chrome process error during CDP session: ${err?.message || err}`);

  ws.addEventListener('message', onMessage);
  ws.addEventListener('close', onClose);
  ws.addEventListener('error', onError);
  proc?.on?.('exit', onExit);
  proc?.on?.('error', onProcError);

  if (proc && (proc.exitCode !== null || proc.signalCode !== null)) {
    abortAll(`Chrome exited before CDP commands started (code=${proc.exitCode}, signal=${proc.signalCode})`);
  } else if (ws.readyState >= 2) {
    abortAll(`CDP WebSocket already closed (readyState=${ws.readyState})`);
  }

  function send(method, params = {}, timeoutMs = commandTimeoutMs) {
    if (closedError) return Promise.reject(closedError);
    if (ws.readyState !== 1) {
      return Promise.reject(new Error(`CDP WebSocket is not open for ${method} (readyState=${ws.readyState})`));
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for CDP response to ${method}${formatStderrSuffix(getStderr())}`));
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  function onceEvent(method, timeoutMs = eventTimeoutMs) {
    if (closedError) return Promise.reject(closedError);
    return new Promise((resolve, reject) => {
      const waiter = {
        method,
        resolve,
        reject,
        timer: setTimeout(() => {
          eventWaiters.delete(waiter);
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for CDP event ${method}${formatStderrSuffix(getStderr())}`));
        }, timeoutMs),
      };
      waiter.timer.unref?.();
      eventWaiters.add(waiter);
    });
  }

  function dispose() {
    abortAll('CDP session disposed');
  }

  return { send, onceEvent, dispose };
}

async function launchCdpSession(chromeBin) {
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-focus-chrome-'));
  const userDataDir = path.join(sessionDir, 'profile');
  const chromeTmpDir = path.join(sessionDir, 'tmp');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(chromeTmpDir, { recursive: true });
  // Leave stdout ignored so headless Chrome on Windows can never deadlock on an unread pipe buffer.
  const proc = spawn(chromeBin, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-extensions',
    '--disable-crash-reporter',
    '--disable-background-networking',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ], {
    ...spawnTreeOptions(),
    env: buildChildTmpEnv(chromeTmpDir),
    stdio: ['ignore', 'ignore', 'pipe'],
  });

  let stderrTail = '';
  let onStderrChunk = null;
  proc.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    stderrTail = (stderrTail + text).slice(-MAX_STDERR_TAIL);
    if (onStderrChunk) onStderrChunk(stderrTail);
  });

  let ws = null;
  let client = null;
  let cleanupPromise = null;
  function cleanup() {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      onStderrChunk = null;
      client?.dispose();
      if (ws) {
        try { ws.close(); } catch { /* ignore websocket teardown errors */ }
      }
      const exited = await waitForProcessExit(proc, 5000);
      if (!exited) {
        await forceKillProcessTree(proc);
        await waitForProcessExit(proc, 3000);
      }
      fs.rmSync(sessionDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    })();
    return cleanupPromise;
  }

  try {
    const wsUrl = await new Promise((resolve, reject) => {
      let settled = false;
      const settle = (err, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        onStderrChunk = null;
        proc.off('exit', onExit);
        proc.off('error', onProcError);
        if (err) reject(err);
        else resolve(value);
      };
      const checkStderr = (buf) => {
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(buf);
        if (m) settle(null, m[1]);
      };
      const onExit = (code, signal) => {
        settle(new Error(`Chrome exited early (code=${code}, signal=${signal})${formatStderrSuffix(stderrTail)}`));
      };
      const onProcError = (err) => {
        settle(new Error(`Failed to spawn Chrome: ${err?.message || err}`));
      };
      const timer = setTimeout(() => {
        settle(new Error(`Timed out waiting for Chrome DevTools${formatStderrSuffix(stderrTail)}`));
      }, CDP_CONNECT_TIMEOUT_MS);
      timer.unref?.();
      onStderrChunk = checkStderr;
      proc.on('exit', onExit);
      proc.on('error', onProcError);
      checkStderr(stderrTail);
    });

    const baseHttp = wsUrl.replace(/^ws:\/\//, 'http://').replace(/\/devtools\/browser\/.*$/, '');
    const targetDeadline = Date.now() + 5_000;
    let pageTarget = null;
    while (Date.now() < targetDeadline && !pageTarget) {
      const listRes = await fetch(`${baseHttp}/json/list`, { signal: AbortSignal.timeout(15_000) });
      assert.equal(listRes.ok, true, `Chrome /json/list returned HTTP ${listRes.status}`);
      const targets = await listRes.json();
      pageTarget = targets.find((t) => t.type === 'page') || targets[0] || null;
      if (!pageTarget?.webSocketDebuggerUrl) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        pageTarget = null;
      }
    }
    assert.ok(pageTarget?.webSocketDebuggerUrl, 'expected a page target from Chrome CDP');

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await waitForWebSocketOpen(ws, proc, CDP_CONNECT_TIMEOUT_MS, () => stderrTail);

    client = createCdpClient(ws, proc, {
      commandTimeoutMs: CDP_COMMAND_TIMEOUT_MS,
      eventTimeoutMs: CDP_EVENT_TIMEOUT_MS,
      getStderr: () => stderrTail,
    });

    await client.send('Page.enable');
    await client.send('Runtime.enable');
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: 960,
      height: 720,
      deviceScaleFactor: 2,
      mobile: false,
    });
  } catch (err) {
    await forceKillProcessTree(proc);
    await cleanup();
    throw err;
  }

  const { send, onceEvent } = client;

  async function evaluate(fnSource, ...args) {
    const expression = `(${fnSource})(${args.map((a) => JSON.stringify(a)).join(',')})`;
    const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result?.value;
  }

  async function navigate(url) {
    const loaded = onceEvent('Page.loadEventFired');
    await send('Page.navigate', { url });
    await loaded;
  }

  async function setContent(html) {
    const frameTree = await send('Page.getFrameTree');
    await send('Page.setDocumentContent', { frameId: frameTree.frameTree.frame.id, html });
  }

  async function pressTab(shift = false) {
    const modifiers = shift ? 8 : 0;
    await send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'Tab',
      code: 'Tab',
      windowsVirtualKeyCode: 9,
      nativeVirtualKeyCode: 9,
      modifiers,
    });
    await send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Tab',
      code: 'Tab',
      windowsVirtualKeyCode: 9,
      nativeVirtualKeyCode: 9,
      modifiers,
    });
  }

  async function clickSelector(selector) {
    const box = await evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, selector);
    assert.ok(box, `clickSelector could not find ${selector}`);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
  }

  async function focusViaKeyboard(selector) {
    // Move focus to a temporary sentinel just before the target or focus via Tab
    await evaluate((sel) => {
      const target = document.querySelector(sel);
      if (!target) throw new Error(`Missing element: ${sel}`);
      let sentinel = document.getElementById('__focus_sentinel__');
      if (!sentinel) {
        sentinel = document.createElement('button');
        sentinel.id = '__focus_sentinel__';
        sentinel.type = 'button';
        sentinel.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;padding:0;border:0;';
        sentinel.textContent = 's';
      }
      target.parentElement.insertBefore(sentinel, target);
      sentinel.focus();
    }, selector);
    await pressTab(false);
    await evaluate(() => {
      const sentinel = document.getElementById('__focus_sentinel__');
      if (sentinel) sentinel.remove();
    });
  }

  async function inspectRing(selector) {
    return evaluate((sel) => {
      const element = document.querySelector(sel);
      if (!element) return { missing: true };
      const style = getComputedStyle(element);
      const resolveColor = (value) => {
        const probe = document.createElement('span');
        probe.style.color = value;
        document.body.append(probe);
        const text = getComputedStyle(probe).color;
        probe.remove();
        const parts = /([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/.exec(text);
        return { text, rgb: [Number(parts?.[1] ?? 0), Number(parts?.[2] ?? 0), Number(parts?.[3] ?? 0)] };
      };
      const tokenColor = style.getPropertyValue('--dsw-alias-state-business-primary').trim();
      const focusColor = tokenColor ? resolveColor(tokenColor) : null;
      const ringColor = style.outlineStyle === 'none' ? null : resolveColor(style.outlineColor);

      // Contrast against the composited surface behind the ring
      let contrast = null;
      if (ringColor) {
        const parseRgba = (value) => {
          const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)/.exec(value);
          if (!m) return null;
          return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
        };
        const layers = [];
        const start = Number.parseFloat(style.outlineOffset) >= 0 ? element.parentElement : element;
        for (let node = start; node instanceof HTMLElement; node = node.parentElement) {
          const rgba = parseRgba(getComputedStyle(node).backgroundColor);
          if (!rgba || rgba[3] === 0) continue;
          layers.push(rgba);
          if (rgba[3] >= 0.999) break;
        }
        const isDark = document.documentElement.hasAttribute('data-ds-dark-theme')
          || document.body.hasAttribute('data-ds-dark-theme');
        let bg = isDark ? [24, 26, 31] : [255, 255, 255];
        for (let idx = layers.length - 1; idx >= 0; idx -= 1) {
          const [r, g, b, a] = layers[idx];
          bg = [
            r * a + bg[0] * (1 - a),
            g * a + bg[1] * (1 - a),
            b * a + bg[2] * (1 - a),
          ];
        }
        const luminance = (rgb) => {
          const channel = (v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
          return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
        };
        const a = luminance(ringColor.rgb);
        const b = luminance(bg);
        contrast = Math.round(((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)) * 100) / 100;
      }

      // Clipping check (mirrors focus-rings.e2e.ts ringCutBy)
      const width = Number.parseFloat(style.outlineWidth) || 0;
      const offset = Number.parseFloat(style.outlineOffset) || 0;
      const box = element.getBoundingClientRect();
      const ringBox = {
        left: box.left - width - offset,
        top: box.top - width - offset,
        right: box.right + width + offset,
        bottom: box.bottom + width + offset,
      };
      const cuts = [];
      for (let node = element.parentElement; node !== null; node = node.parentElement) {
        const ov = getComputedStyle(node);
        if (ov.overflow === 'visible' && ov.overflowX === 'visible' && ov.overflowY === 'visible') continue;
        const rect = node.getBoundingClientRect();
        const cut = {
          left: Math.max(0, rect.left - ringBox.left),
          top: Math.max(0, rect.top - ringBox.top),
          right: Math.max(0, ringBox.right - rect.right),
          bottom: Math.max(0, ringBox.bottom - rect.bottom),
        };
        if (cut.left + cut.top + cut.right + cut.bottom > 0.5) {
          cuts.push(`${node.tagName.toLowerCase()}${node.className ? `.${String(node.className).trim().replace(/\s+/g, '.')}` : ''} cuts ${JSON.stringify(cut)}`);
        }
      }

      return {
        active: document.activeElement === element || element.contains(document.activeElement),
        focusVisible: element.matches(':focus-visible'),
        focusColor: focusColor?.text || null,
        outlineColor: ringColor?.text || null,
        outlineStyle: style.outlineStyle,
        outlineWidth: style.outlineWidth,
        outlineOffset: style.outlineOffset,
        contrast,
        cuts,
      };
    }, selector);
  }

  async function saveScreenshot(name) {
    const dir = process.env.FOCUS_RING_SCREENSHOT_DIR;
    if (!dir) return;
    fs.mkdirSync(dir, { recursive: true });
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(dir, `${name}.png`), Buffer.from(data, 'base64'));
  }

  async function close() {
    try {
      if (ws && ws.readyState === 1) {
        await send('Browser.close', {}, 3000);
      }
    } catch { /* ignore CDP shutdown errors */ }
    await cleanup();
  }

  return { send, evaluate, navigate, setContent, pressTab, clickSelector, focusViaKeyboard, inspectRing, saveScreenshot, close };
}

function assertVisibleFocusRing(report, label) {
  assert.equal(report.missing, undefined, `${label}: element missing`);
  assert.equal(report.active, true, `${label}: element not active`);
  assert.equal(report.outlineStyle, 'solid', `${label}: expected solid outline, got ${report.outlineStyle}`);
  assert.equal(report.outlineWidth, '2px', `${label}: expected 2px outline, got ${report.outlineWidth}`);
  assert.equal(report.outlineColor, report.focusColor, `${label}: outline color ${report.outlineColor} !== token ${report.focusColor}`);
  assert.ok(report.contrast !== null && report.contrast >= 3, `${label}: contrast ${report.contrast} < 3.0`);
  assert.deepEqual(report.cuts, [], `${label}: focus ring clipped by ancestor(s)`);
}

const chromeBin = findChromiumBinary();

test('CDP connection and command helpers reject promptly on timeout, socket close, and Chrome exit', async () => {
  // 1. waitForWebSocketOpen rejects on timeout, close, and process exit
  const slowWs = Object.assign(new EventTarget(), { readyState: 0 });
  const aliveProc = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  await assert.rejects(
    waitForWebSocketOpen(slowWs, aliveProc, 30),
    /Timed out after 30ms opening CDP WebSocket/,
  );

  const closingWs = Object.assign(new EventTarget(), { readyState: 0 });
  const closePromise = waitForWebSocketOpen(closingWs, aliveProc, 5000);
  closingWs.dispatchEvent(Object.assign(new Event('close'), { code: 1006 }));
  await assert.rejects(closePromise, /closed before opening/);

  const exitingWs = Object.assign(new EventTarget(), { readyState: 0 });
  const dyingProc = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  const exitPromise = waitForWebSocketOpen(exitingWs, dyingProc, 5000, () => 'fatal crash');
  dyingProc.exitCode = 1;
  dyingProc.emit('exit', 1, null);
  await assert.rejects(exitPromise, /Chrome exited before CDP WebSocket opened.*fatal crash/s);

  // 2. createCdpClient rejects send() on command timeout
  const timeoutWs = Object.assign(new EventTarget(), { readyState: 1, send() {} });
  const timeoutClient = createCdpClient(timeoutWs, aliveProc, { commandTimeoutMs: 30, eventTimeoutMs: 30 });
  await assert.rejects(timeoutClient.send('Runtime.evaluate'), /Timed out after 30ms waiting for CDP response/);
  timeoutClient.dispose();

  // 3. createCdpClient rejects in-flight send() and onceEvent() when WebSocket closes
  const dropWs = Object.assign(new EventTarget(), { readyState: 1, send() {} });
  const dropClient = createCdpClient(dropWs, aliveProc, { commandTimeoutMs: 5000, eventTimeoutMs: 5000 });
  const pendingSend = dropClient.send('Page.navigate');
  const pendingEvent = dropClient.onceEvent('Page.loadEventFired');
  dropWs.readyState = 3;
  dropWs.dispatchEvent(Object.assign(new Event('close'), { code: 1006 }));
  await assert.rejects(pendingSend, /CDP WebSocket closed unexpectedly/);
  await assert.rejects(pendingEvent, /CDP WebSocket closed unexpectedly/);

  // 4. createCdpClient rejects in-flight send() when Chrome process exits
  const crashWs = Object.assign(new EventTarget(), { readyState: 1, send() {} });
  const crashProc = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  const crashClient = createCdpClient(crashWs, crashProc, { commandTimeoutMs: 5000, getStderr: () => 'oom' });
  const crashSend = crashClient.send('Input.dispatchKeyEvent');
  crashProc.exitCode = 137;
  crashProc.emit('exit', 137, null);
  await assert.rejects(crashSend, /Chrome exited unexpectedly during CDP session.*oom/s);
});

test('browser focus-ring checks across approval-popup, pet-live2d, mobile web, Whale Bots, and OnboardingModal', {
  skip: !chromeBin && !process.env.WHALE_REQUIRE_TEST_PREREQS ? 'Chromium binary not found in environment' : false,
}, async () => {
  assert.ok(chromeBin, 'Chromium binary is required when WHALE_REQUIRE_TEST_PREREQS is set');
  const { server, baseUrl } = await startStaticServer();
  let cdp = null;
  try {
    cdp = await launchCdpSession(chromeBin);
    for (const theme of ['light', 'dark']) {
      await cdp.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: theme }],
      });

      // 1. approval-popup.html
      await cdp.navigate(`${baseUrl}/src/renderer/approval-popup.html`);
      await cdp.evaluate((isDark) => {
        document.documentElement.toggleAttribute('data-ds-dark-theme', isDark);
        document.body.style.background = isDark ? 'rgb(24, 26, 31)' : 'rgb(244, 246, 249)';
        const card = document.getElementById('card');
        card.setAttribute('data-state', 'open');
        document.getElementById('kind-label').textContent = 'Pending Approval';
        document.getElementById('card-title').textContent = 'Run shell command';
        const desc = document.getElementById('card-description');
        desc.hidden = false;
        desc.textContent = 'Whale Bot #1 is requesting permission to execute a command in your local workspace.';
        const preview = document.getElementById('card-preview');
        preview.hidden = false;
        preview.textContent = 'git push origin feature/auth-refresh --force-with-lease';
        document.getElementById('open-session-btn').textContent = 'Open Session';
        const actions = document.getElementById('actions');
        const deny = document.createElement('button');
        deny.className = 'action-btn action-btn-outline';
        deny.textContent = 'Deny';
        const allow = document.createElement('button');
        allow.className = 'action-btn action-btn-primary';
        allow.textContent = 'Allow Once';
        actions.replaceChildren(deny, allow);
      }, theme === 'dark');

      await cdp.clickSelector('#body');
      const bodyPointer = await cdp.inspectRing('#body');
      assert.equal(bodyPointer.outlineStyle, 'none', `approval-popup (${theme}) pointer click on .body should stay silent`);

      await cdp.focusViaKeyboard('#body');
      const bodyKey = await cdp.inspectRing('#body');
      assertVisibleFocusRing(bodyKey, `approval-popup .body (${theme})`);
      await cdp.saveScreenshot(`approval-popup-body-${theme}`);

      await cdp.focusViaKeyboard('#open-session-btn');
      assertVisibleFocusRing(await cdp.inspectRing('#open-session-btn'), `approval-popup .link-btn (${theme})`);

      // 2. pet-live2d.html
      await cdp.navigate(`${baseUrl}/src/renderer/pet-live2d.html`);
      await cdp.evaluate((isDark) => {
        document.documentElement.toggleAttribute('data-ds-dark-theme', isDark);
        document.body.style.background = isDark ? 'rgb(24, 26, 31)' : 'rgb(244, 246, 249)';
        const chat = document.getElementById('pet-chat');
        chat.hidden = false;
        chat.style.left = '40px';
        chat.style.top = '40px';
      }, theme === 'dark');

      await cdp.focusViaKeyboard('#pc-input');
      assertVisibleFocusRing(await cdp.inspectRing('#pc-input'), `pet-live2d #pc-input (${theme})`);
      await cdp.saveScreenshot(`pet-live2d-input-${theme}`);

      // 3. mobile/web/index.html
      await cdp.navigate(`${baseUrl}/mobile/web/index.html`);
      await cdp.evaluate((isDark) => {
        document.documentElement.toggleAttribute('data-ds-dark-theme', isDark);
        document.getElementById('paste-panel').classList.remove('hidden');
      }, theme === 'dark');

      await cdp.focusViaKeyboard('#paste');
      assertVisibleFocusRing(await cdp.inspectRing('#paste'), `mobile/web .paste (${theme})`);
      await cdp.saveScreenshot(`mobile-paste-${theme}`);

      await cdp.evaluate(() => {
        document.getElementById('screen-connect').classList.add('hidden');
        document.getElementById('screen-chat').classList.remove('hidden');
      });
      await cdp.focusViaKeyboard('#draft');
      assertVisibleFocusRing(await cdp.inspectRing('#draft'), `mobile/web .composer textarea (${theme})`);
      await cdp.saveScreenshot(`mobile-composer-${theme}`);

      await cdp.evaluate(() => {
        document.getElementById('sessions-page').classList.remove('hidden');
      });
      await cdp.focusViaKeyboard('#search');
      assertVisibleFocusRing(await cdp.inspectRing('#search'), `mobile/web .sessions-page .search (${theme})`);

      // 5. Whale Bots & OnboardingModal stylesheets with shared tokens
      const botsCss = fs.readFileSync(path.join(ROOT, 'vendor/dsh-whale/src/client/styles/bots.css'), 'utf8');
      const modalCss = fs.readFileSync(path.join(ROOT, 'vendor/deepseek-harness/packages/client/ui-settings-models/src/client/OnboardingModal.module.css'), 'utf8');
      const tokensCss = fs.readFileSync(path.join(ROOT, 'src/shared/dsh-webui-tokens.css'), 'utf8');
      await cdp.setContent(`<!doctype html>
        <html ${theme === 'dark' ? 'data-ds-dark-theme' : ''}>
          <head>
            <style>${tokensCss}</style>
            <style>${botsCss}</style>
            <style>${modalCss}</style>
          </head>
          <body style="padding:32px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);width:320px;">
            <div class="dsh-bots-search-box" id="bots-search-box">
              <input class="dsh-bots-search-input" id="bots-search-input" type="text" placeholder="Search bots..." />
            </div>
            <div class="dsh-bots-resize-handle" id="bots-resize" role="separator" tabindex="0"></div>
            <input class="dsh-bots-inline-rename" id="bots-rename" type="text" value="Whale Bot #1" />
            <div class="content">
              <h2 class="title" id="modal-title" tabindex="-1">Welcome to Wisle</h2>
            </div>
          </body>
        </html>`);

      await cdp.focusViaKeyboard('#bots-search-input');
      assertVisibleFocusRing(await cdp.inspectRing('#bots-search-box'), `Whale Bots .dsh-bots-search-box (${theme})`);
      await cdp.saveScreenshot(`whale-bots-search-${theme}`);

      await cdp.focusViaKeyboard('#bots-resize');
      assertVisibleFocusRing(await cdp.inspectRing('#bots-resize'), `Whale Bots .dsh-bots-resize-handle (${theme})`);

      await cdp.focusViaKeyboard('#bots-rename');
      assertVisibleFocusRing(await cdp.inspectRing('#bots-rename'), `Whale Bots .dsh-bots-inline-rename (${theme})`);

      // OnboardingModal .title: pointer click stays silent, keyboard focus shows ring
      await cdp.clickSelector('#modal-title');
      const titlePointer = await cdp.inspectRing('#modal-title');
      assert.equal(titlePointer.outlineStyle, 'none', `OnboardingModal .title (${theme}) pointer focus should stay silent`);

      await cdp.evaluate(() => {
        const el = document.getElementById('modal-title');
        el.tabIndex = 0;
      });
      await cdp.focusViaKeyboard('#modal-title');
      assertVisibleFocusRing(await cdp.inspectRing('#modal-title'), `OnboardingModal .title (${theme})`);
    }
  } finally {
    if (cdp) await cdp.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});
