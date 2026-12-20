const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');
const vm = require('node:vm');
const { presentWindow } = require('./window-geometry-guard');

test('Windows window icons use the multi-size ICO instead of the full-resolution PNG', () => {
  const source = fs.readFileSync(path.join(__dirname, 'window.js'), 'utf8');
  const snippet = source.slice(source.indexOf('function iconImage()'), source.indexOf('function createMainWindow'));
  const loaded = [];
  const iconImage = vm.runInNewContext(`${snippet}\niconImage`, {
    process: { platform: 'win32' }, assetFile: name => name,
    nativeImage: { createFromPath(name) { loaded.push(name); return { isEmpty: () => false }; } },
  });
  iconImage();
  assert.deepEqual(loaded, ['icon.ico']);
});

test('missing Windows ICO falls back to a bounded PNG while other platforms retain PNG', () => {
  const source = fs.readFileSync(path.join(__dirname, 'window.js'), 'utf8');
  const snippet = source.slice(source.indexOf('function iconImage()'), source.indexOf('function createMainWindow'));
  for (const platform of ['win32', 'linux', 'darwin']) {
    const loaded = [], resized = [];
    const iconImage = vm.runInNewContext(`${snippet}\niconImage`, {
      process: { platform }, assetFile: name => name,
      nativeImage: { createFromPath(name) {
        loaded.push(name);
        return { isEmpty: () => name === 'icon.ico', resize(size) { resized.push([size.width, size.height]); return this; } };
      } },
    });
    iconImage();
    assert.deepEqual(loaded, platform === 'win32' ? ['icon.ico', 'icon.png'] : ['icon.png']);
    assert.deepEqual(resized, platform === 'win32' ? [[48, 48]] : []);
  }
});

test('dockIconImage prefers macOS-padded icon-mac.png with fallback to icon.png and applyDevDockIcon only runs unpackaged on darwin', () => {
  const source = fs.readFileSync(path.join(__dirname, 'window.js'), 'utf8');
  const snippet = source.slice(source.indexOf('function iconImage()'), source.indexOf('function createMainWindow'));

  // 1) Prefers icon-mac.png when available, falls back to icon.png when missing/empty.
  for (const macMissing of [false, true]) {
    const loaded = [];
    const { dockIconImage } = vm.runInNewContext(`${snippet}\n({ dockIconImage })`, {
      process: { platform: 'darwin' },
      assetFile: (name) => name,
      nativeImage: {
        createFromPath(name) {
          loaded.push(name);
          return { name, isEmpty: () => macMissing && name === 'icon-mac.png' };
        },
      },
    });
    const img = dockIconImage();
    assert.deepEqual(loaded, macMissing ? ['icon-mac.png', 'icon.png'] : ['icon-mac.png']);
    assert.equal(img.name, macMissing ? 'icon.png' : 'icon-mac.png');
  }

  // 2) applyDevDockIcon sets Dock icon only on unpackaged darwin, never packaged or non-darwin.
  for (const [platform, isPackaged, expectedCalls] of [
    ['darwin', false, ['icon-mac.png']],
    ['darwin', true, []],
    ['win32', false, []],
    ['linux', false, []],
  ]) {
    const dockSetCalls = [];
    const { applyDevDockIcon } = vm.runInNewContext(`${snippet}\n({ applyDevDockIcon })`, {
      process: { platform },
      assetFile: (name) => name,
      nativeImage: {
        createFromPath: (name) => ({ name, isEmpty: () => false }),
      },
    });
    const fakeApp = {
      isPackaged,
      dock: { setIcon: (img) => dockSetCalls.push(img.name) },
    };
    const applied = applyDevDockIcon(fakeApp);
    assert.equal(applied, expectedCalls.length > 0, `${platform} packaged=${isPackaged}`);
    assert.deepEqual(dockSetCalls, expectedCalls, `${platform} packaged=${isPackaged}`);
  }
});

test('boot caption disables drag while the harness WebContentsView covers it', () => {
  const css = fs.readFileSync(path.join(__dirname, '../renderer/boot.css'), 'utf8');
  assert.match(css, /body\[data-harness-covered\] \.caption/);
  assert.match(css, /body\[data-harness-covered\] \.caption[\s\S]*?-webkit-app-region:\s*no-drag/);
});

test('covered boot document blanks out so minimize/restore gaps show the window background', () => {
  const css = fs.readFileSync(path.join(__dirname, '../renderer/boot.css'), 'utf8');
  assert.match(css, /html:has\(body\[data-harness-covered\]\)[\s\S]*?background:\s*transparent/);
  assert.match(css, /body\[data-harness-covered\][\s\S]*?visibility:\s*hidden/);
});

test('boot reveals harness directly via lightweight opacity hold without capturePage curtain', () => {
  const src = fs.readFileSync(path.join(__dirname, 'window.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '../renderer/boot.css'), 'utf8');
  assert.match(src, /HARNESS_FADE_CSS/);
  assert.match(src, /insertCSS\(HARNESS_FADE_CSS\)/);
  assert.match(src, /data-dshd-harness-fade/);
  assert.doesNotMatch(src, /capturePage\(/, 'cold startup must not trigger full-window GPU readbacks');
  assert.doesNotMatch(src, /createBootCurtain/, 'cold startup must not spawn a third temporary BrowserWindow');
  assert.doesNotMatch(css, /body\[data-harness-fade\] \.scene/);
});

function revealFixture({ rejectCss = false, chrome = Promise.resolve(), warm = Promise.resolve() } = {}) {
  const events = [];
  const view = { webContents: {
    isDestroyed: () => false,
    insertCSS() { events.push('hold-css'); return rejectCss ? Promise.reject(new Error('injection')) : Promise.resolve('css-key'); },
    removeInsertedCSS() { events.push('remove-css'); return Promise.resolve(); },
    executeJavaScript(script) {
      if (script.includes('requestAnimationFrame')) {
        events.push('warm');
        return warm;
      }
      events.push(script.includes('removeAttribute') ? 'clear-hold' : 'hold');
      return Promise.resolve();
    },
  } };
  const childViews = [];
  const win = {
    isDestroyed: () => false,
    contentView: {
      children: childViews,
      addChildView(candidate) {
        events.push('attach');
        const idx = childViews.indexOf(candidate);
        if (idx !== -1) childViews.splice(idx, 1);
        childViews.push(candidate);
      },
      removeChildView(candidate) {
        const idx = childViews.indexOf(candidate);
        if (idx !== -1) childViews.splice(idx, 1);
      },
    },
    isMaximized: () => false, getContentBounds: () => ({ width: 1440, height: 920 }),
    webContents: { executeJavaScript: () => Promise.resolve() },
  };
  const source = fs.readFileSync(path.join(__dirname, 'window.js'), 'utf8');
  const snippet = source.slice(source.indexOf('const HARNESS_FADE_'), source.indexOf('function watchPluginBoot'));
  const context = {
    harnessView: view, harnessRevealed: false,
    setBootHarnessCovered(_win, covered) { events.push(covered ? 'covered' : 'uncovered'); },
    layoutHarnessView() { events.push('layout'); },
    emitHarnessViewEvent() {},
    prepareHarnessChrome() {},
    syncHarnessChrome() { events.push('chrome'); return chrome; },
    consumePendingMarketplaceJump() {},
    consumePendingSessionJump() {},
    setTimeout() { events.push('main-timer'); },
  };
  const api = vm.runInNewContext(`${snippet}\n({ reveal: revealHarnessView, cancel() { harnessView = null; harnessRevealed = false; } })`, context);
  return { ...api, win, events };
}

test('reveal waits for chrome before layout and two-frame warm before covering boot', async () => {
  let chromeReady, warmDone;
  const fixture = revealFixture({
    chrome: new Promise(resolve => { chromeReady = resolve; }),
    warm: new Promise(resolve => { warmDone = resolve; }),
  });
  const outcome = fixture.reveal(fixture.win);
  await new Promise(setImmediate);
  assert.ok(fixture.events.includes('chrome'));
  assert.ok(!fixture.events.includes('layout'));
  chromeReady();
  await new Promise(setImmediate);
  assert.ok(fixture.events.includes('warm'));
  assert.ok(!fixture.events.includes('covered'));
  warmDone();
  await outcome;
  assert.ok(fixture.events.indexOf('covered') > fixture.events.indexOf('warm'));
  assert.ok(fixture.events.includes('remove-css'));
});

test('reveal never creates a curtain renderer or invokes capturePage', async () => {
  const fixture = revealFixture();
  await fixture.reveal(fixture.win);
  assert.ok(fixture.events.includes('attach'));
  assert.ok(fixture.events.includes('warm'));
  assert.ok(fixture.events.includes('covered'));
});

test('failed fade injection still mounts a visible full-size desktop', async () => {
  const fixture = revealFixture({ rejectCss: true });
  await fixture.reveal(fixture.win);
  await new Promise(setImmediate);
  assert.ok(fixture.events.includes('attach'));
  assert.ok(fixture.events.includes('layout'));
  assert.ok(fixture.events.includes('clear-hold'));
  assert.ok(fixture.events.includes('covered'));
});

test('cancelled reveal never hides the next boot page', async () => {
  let chromeReady;
  const fixture = revealFixture({ chrome: new Promise(resolve => { chromeReady = resolve; }) });
  const outcome = fixture.reveal(fixture.win);
  await new Promise(setImmediate);
  fixture.cancel();
  chromeReady();
  await outcome;
  assert.ok(!fixture.events.includes('covered'));
});

test('cancellation during warm frames does not cover the next boot page', async () => {
  let warmDone;
  const fixture = revealFixture({ warm: new Promise(resolve => { warmDone = resolve; }) });
  const outcome = fixture.reveal(fixture.win);
  await new Promise(setImmediate);
  assert.ok(fixture.events.includes('warm'));
  fixture.cancel();
  warmDone();
  await outcome;
  assert.ok(!fixture.events.includes('covered'));
  assert.ok(fixture.events.includes('remove-css'));
});

test('failed renderer warm releases the hold before covering boot', async () => {
  let failWarm;
  const fixture = revealFixture({ warm: new Promise((resolve, reject) => { failWarm = reject; }) });
  const outcome = fixture.reveal(fixture.win);
  await new Promise(setImmediate);
  failWarm(new Error('renderer warm failed'));
  await outcome;
  assert.ok(fixture.events.indexOf('clear-hold') < fixture.events.indexOf('covered'));
  assert.ok(fixture.events.includes('remove-css'));
});

test('prepareLauncher defers launcher.html load and queues sendToLauncher until showLauncher loads it', async () => {
  const source = fs.readFileSync(path.join(__dirname, 'window.js'), 'utf8').replace(/\r\n/g, '\n');
  const slice = source.slice(
    source.indexOf('function isLauncherLoaded'),
    source.indexOf('function closeLauncherWindow'),
  );
  const sent = [];
  let loaded = false;
  let loadCalls = 0;
  let shown = 0;
  class FakeLauncherWindow {
    constructor() {
      this.webContents = {
        getURL: () => (loaded ? 'file:///app/launcher.html' : ''),
        send: (channel, payload) => sent.push({ channel, payload }),
      };
    }
    isDestroyed() { return false; }
    isMinimized() { return false; }
    once() {}
    on() {}
    loadFile() {
      loadCalls += 1;
      return Promise.resolve().then(() => { loaded = true; });
    }
    show() { shown += 1; }
    focus() {}
    showInactive() { shown += 1; }
  }
  const api = vm.runInNewContext(
    `let launcherWindow = null;
const getLauncherWindow = () => (launcherWindow && !launcherWindow.isDestroyed() ? launcherWindow : null);
const setLauncherWindow = (win) => { launcherWindow = win || null; };
${slice}
({ prepareLauncher, showLauncher, sendToLauncher, getLauncherWindow })`,
    {
      BrowserWindow: FakeLauncherWindow,
      shellWindowChrome: o => o,
      iconImage: () => null,
      preloadFile: () => 'preload.js',
      rendererFile: name => name,
      attachWindowsAppDetails() {},
      markWindowTransparent() {},
      attachIntegratedChrome() {},
      hideNativeMenu() {},
      attachPrivilegedNavigationGuards() {},
      attachRendererRecovery() {},
      isLauncherNavigationUrl: url => url.includes('launcher.html'),
      presentWindow,
    },
  );
  const win = await api.prepareLauncher();
  assert.equal(win, api.getLauncherWindow());
  assert.equal(loadCalls, 0);
  api.sendToLauncher('shell:show-tab', { tab: 'import' });
  api.sendToLauncher('shell:launcher-hint', { check: { status: 'none' } });
  assert.deepEqual(sent, []);
  await api.showLauncher();
  assert.equal(loadCalls, 1);
  assert.equal(shown, 1);
  assert.deepEqual(sent, [
    { channel: 'shell:show-tab', payload: { tab: 'import' } },
    { channel: 'shell:launcher-hint', payload: { check: { status: 'none' } } },
  ]);
  api.sendToLauncher('shell:desktop-ready', { ok: true });
  assert.equal(sent.length, 3);
});

test('sendToLauncher coalesces progress/tab spam, never drops newest control messages, and showLauncher tolerates mid-load destroy', async () => {
  const source = fs.readFileSync(path.join(__dirname, 'window.js'), 'utf8').replace(/\r\n/g, '\n');
  const slice = source.slice(
    source.indexOf('function isLauncherLoaded'),
    source.indexOf('function closeLauncherWindow'),
  );
  const sent = [];
  let loaded = false;
  let destroyed = false;
  let resolveLoad;
  let shown = 0;
  class FakeLauncherWindow {
    constructor() {
      this.webContents = {
        getURL: () => (loaded ? 'file:///app/launcher.html' : ''),
        send: (channel, payload) => {
          sent.push({ channel, payload });
          if (channel === 'shell:show-tab' && payload.tab === 'settings') {
            api.sendToLauncher('shell:launcher-hint', { check: { status: 'follow-up' } });
          }
        },
      };
    }
    isDestroyed() { return destroyed; }
    isMinimized() { return false; }
    once() {}
    on() {}
    loadFile() {
      return new Promise((resolve) => {
        resolveLoad = () => { loaded = true; resolve(); };
      });
    }
    show() { if (destroyed) throw new Error('Object has been destroyed'); shown += 1; }
    focus() { if (destroyed) throw new Error('Object has been destroyed'); }
    showInactive() { if (destroyed) throw new Error('Object has been destroyed'); shown += 1; }
  }
  const api = vm.runInNewContext(
    `let launcherWindow = null;
const getLauncherWindow = () => (launcherWindow && !launcherWindow.isDestroyed() ? launcherWindow : null);
const setLauncherWindow = (win) => { launcherWindow = win || null; };
${slice}
({ prepareLauncher, showLauncher, sendToLauncher, getLauncherWindow })`,
    {
      BrowserWindow: FakeLauncherWindow,
      shellWindowChrome: o => o,
      iconImage: () => null,
      preloadFile: () => 'preload.js',
      rendererFile: name => name,
      attachWindowsAppDetails() {},
      markWindowTransparent() {},
      attachIntegratedChrome() {},
      hideNativeMenu() {},
      attachPrivilegedNavigationGuards() {},
      attachRendererRecovery() {},
      isLauncherNavigationUrl: url => url.includes('launcher.html'),
      presentWindow,
    },
  );
  await api.prepareLauncher();
  for (let i = 0; i < 40; i += 1) {
    api.sendToLauncher('shell:update-progress', { percent: i });
  }
  api.sendToLauncher('shell:show-tab', { tab: 'home' });
  api.sendToLauncher('shell:show-tab', { tab: 'settings' });
  api.sendToLauncher('shell:desktop-failed', { error: 'boom' });

  const showing = api.showLauncher();
  resolveLoad();
  await showing;
  assert.equal(shown, 1);
  assert.deepEqual(sent, [
    { channel: 'shell:update-progress', payload: { percent: 39 } },
    { channel: 'shell:show-tab', payload: { tab: 'settings' } },
    { channel: 'shell:launcher-hint', payload: { check: { status: 'follow-up' } } },
    { channel: 'shell:desktop-failed', payload: { error: 'boom' } },
  ]);

  // Mid-load destruction must not throw on show/focus.
  loaded = false;
  const showingDestroyed = api.showLauncher();
  destroyed = true;
  resolveLoad();
  await showingDestroyed;
  assert.equal(shown, 1);
});

test('setBootHarnessCovered loads an explicit no-drag blank document before throttling mainWindow webContents when covered', async () => {
  const source = fs.readFileSync(path.join(__dirname, 'window.js'), 'utf8');
  const snippet = source.slice(source.indexOf('function setBootHarnessCovered'), source.indexOf('function disposePrewarmedHarnessView'));
  const events = [];
  const loaded = [];
  const throttled = [];
  let resolveLoad;
  const fn = vm.runInNewContext(`${snippet}\nsetBootHarnessCovered`, {
    isLocalAppNavigationUrl: (u) => u.includes('boot.html'),
  });
  const win = {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      getURL: () => 'file:///app/src/renderer/boot.html',
      setBackgroundThrottling: (v) => {
        events.push(`throttle:${v}`);
        throttled.push(v);
      },
      loadURL: (u) => {
        events.push('loadURL');
        loaded.push(u);
        return new Promise((resolve) => { resolveLoad = resolve; });
      },
      executeJavaScript: () => Promise.resolve(),
    },
  };
  fn(win, true);
  assert.equal(loaded.length, 1);
  assert.notEqual(loaded[0], 'about:blank', 'must not load about:blank which leaves stale parent HTCAPTION regions');
  assert.match(decodeURIComponent(loaded[0]), /-webkit-app-region:\s*no-drag/);
  assert.deepEqual(throttled, [], 'must not throttle before the no-drag blank document finishes loading');

  resolveLoad();
  await new Promise(setImmediate);
  assert.deepEqual(events, ['loadURL', 'throttle:true']);

  // Uncovering cancels any in-flight covered throttle so a stale loadURL resolution cannot re-throttle boot.
  let resolveStaleLoad;
  win.webContents.loadURL = (u) => {
    loaded.push(u);
    return new Promise((resolve) => { resolveStaleLoad = resolve; });
  };
  fn(win, true);
  fn(win, false);
  resolveStaleLoad();
  await new Promise(setImmediate);
  assert.deepEqual(throttled, [true, false]);
});

test('harness view keeps painting while the window is hidden so restore does not flash a blank surface', () => {
  const src = fs.readFileSync(path.join(__dirname, 'window.js'), 'utf8');
  assert.match(src, /backgroundThrottling:\s*false/);
});

test('boot download-log ghost button only stays disabled while saving', async () => {
  const html = fs.readFileSync(path.join(__dirname, '../renderer/boot.html'), 'utf8');
  const boot = fs.readFileSync(path.join(__dirname, '../renderer/boot.js'), 'utf8');
  assert.match(html, /id="save-log"/);
  assert.match(html, /<button type="button" class="ghost" id="save-log">/);
  assert.match(boot, /invoke\('saveBootLog'\)/);
  for (const outcome of [
    { result: { canceled: true }, message: null },
    { result: { ok: true, path: 'boot.log' }, message: '日志已保存：boot.log' },
    { result: { ok: false, error: 'write denied' }, message: '保存日志失败：write denied' },
    { error: new Error('save failed'), message: '保存日志失败：save failed' },
  ]) {
    const elements = new Map();
    function element() {
      const attributes = new Map();
      return {
        disabled: false, hidden: false, dataset: {}, handlers: {},
        classList: { toggle() {} }, append() {},
        addEventListener(name, handler) { this.handlers[name] = handler; },
        getAttribute(name) { return attributes.get(name) ?? null; },
        setAttribute(name, value) { attributes.set(name, value); },
        removeAttribute(name) { attributes.delete(name); },
      };
    }
    let onState, resolveSave, rejectSave, saveCalls = 0;
    const notices = [];
    const pending = new Promise((resolve, reject) => { resolveSave = resolve; rejectSave = reject; });
    vm.runInNewContext(boot, {
      document: {
        body: element(), createElement: element, addEventListener() {},
        getElementById(id) {
          if (!elements.has(id)) elements.set(id, element());
          return elements.get(id);
        },
      },
      window: {
        shell: {
          getState: () => Promise.resolve({ state: 'error' }),
          onState(handler) { onState = handler; },
          saveBootLog() { saveCalls += 1; return pending; },
        },
        shellFeedback: {
          mountProgress: () => ({ show() {}, hide() {} }),
          buttonBusy: () => () => {},
          notice(value) { notices.push(value); },
        },
      },
      setInterval: () => 1, clearInterval() {},
    });
    await new Promise(setImmediate);
    const button = elements.get('save-log');
    const scheduled = { state: 'error', recovery: { status: 'scheduled', nextRetryAt: Date.now() + 1_000 } };
    onState(scheduled);
    assert.equal(button.disabled, false, 'scheduled recovery still allows log download');
    const saving = button.handlers.click();
    assert.equal(button.disabled, true);
    assert.equal(button.getAttribute('aria-busy'), 'true');
    onState(scheduled);
    assert.equal(button.disabled, true, 'state updates must preserve an in-flight save');
    await button.handlers.click();
    assert.equal(saveCalls, 1, 'a pending save must not invoke the dialog twice');
    if (outcome.error) rejectSave(outcome.error);
    else resolveSave(outcome.result);
    await saving;
    assert.equal(button.disabled, false, 'every outcome restores log download');
    assert.equal(button.getAttribute('aria-busy'), null);
    assert.equal(notices.length, 0, 'boot page must route feedback into the bottom ticker without corner toasts');
    if (outcome.message === null) {
      assert.equal(elements.get('ticker-notice').hidden, true);
    } else if (outcome.result?.ok) {
      assert.equal(elements.get('ticker-notice').hidden, false);
      assert.equal(elements.get('ticker-notice').textContent, outcome.message);
    } else {
      assert.equal(elements.get('ticker').dataset.mode, 'error');
      assert.equal(elements.get('failure').textContent, outcome.message);
    }
  }
});

test('boot keeps the sea-horizon scene with a bottom ticker and a log drawer', () => {
  const css = fs.readFileSync(path.join(__dirname, '../renderer/boot.css'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '../renderer/boot.html'), 'utf8');
  const tokens = fs.readFileSync(path.join(__dirname, '../renderer/boot-tokens.css'), 'utf8');
  // Sea-horizon canvas: scene layer, clean 62% waterline, underwater tint.
  assert.match(html, /<main class="scene">/);
  assert.match(css, /\.scene\s*\{[\s\S]*?background:\s*var\(--boot-scene\)/);
  assert.match(css, /\.horizon\s*\{[\s\S]*?top:\s*62%/);
  assert.match(css, /\.underwater\s*\{[\s\S]*?top:\s*62%/);
  assert.match(tokens, /--boot-scene:\s*linear-gradient/);
  // Logs ride a one-line bottom ticker; the full buffer sits in a drawer.
  assert.match(html, /<div class="ticker"/);
  assert.match(html, /id="ticker-line"/);
  assert.match(html, /id="logdrawer"/);
  assert.match(css, /\.ticker\s*\{[\s\S]*?bottom:\s*0/);
  assert.match(css, /\.logdrawer\s*\{[\s\S]*?align-items:\s*flex-end/);
  // The instrument-canvas furniture is gone.
  assert.doesNotMatch(html, /log-dock|page-details|detail-handle|class="rail|class="scan"|class="meta"/);
});

test('boot page chrome stays minimal: caption drag strip and covered-blanking only', () => {
  const css = fs.readFileSync(path.join(__dirname, '../renderer/boot.css'), 'utf8');
  assert.match(css, /\.caption\s*\{[\s\S]*?-webkit-app-region:\s*drag/);
  assert.doesNotMatch(css, /\.rail|\.scan\s*\{|\.meta\s*\{|--boot-rail|--boot-log-inset/);
});

test('window-control buttons are a no-drag hit target and ignore SVG pointer events', () => {
  const css = fs.readFileSync(path.join(__dirname, '../renderer/window-controls.css'), 'utf8');
  assert.match(css, /\.window-controls[\s\S]*?-webkit-app-region:\s*no-drag/);
  assert.match(css, /\.window-controls button svg[\s\S]*?pointer-events:\s*none/);
});

test('shared boot and launcher window controls match the square main-window geometry', () => {
  const css = fs.readFileSync(path.join(__dirname, '../renderer/window-controls.css'), 'utf8');
  const plate = css.match(/\.window-controls\s*\{([^}]+)\}/)?.[1] || '';
  const button = css.match(/\.window-controls button\s*\{([^}]+)\}/)?.[1] || '';
  assert.match(plate, /box-sizing:\s*border-box;/);
  assert.match(plate, /height:\s*var\(--caption-h, 48px\);/);
  assert.match(plate, /gap:\s*0;/);
  assert.match(plate, /padding:\s*8px;/);
  assert.match(button, /width:\s*32px;/);
  assert.match(button, /height:\s*32px;/);
  assert.match(button, /border-radius:\s*8px;/);
});

test('harness view relayouts on maximize and unmaximize', () => {
  const src = fs.readFileSync(path.join(__dirname, 'window.js'), 'utf8');
  assert.match(src, /win\.on\('maximize', relayout\)/);
  assert.match(src, /win\.on\('unmaximize', relayout\)/);
});

test('harness view relayouts after cross-monitor moves and metric changes', () => {
  const src = fs.readFileSync(path.join(__dirname, 'window.js'), 'utf8');
  assert.match(src, /win\.on\('moved', relayout\)/);
  assert.match(src, /win\.on\('restore', relayout\)/);
  assert.match(src, /watchDisplayChanges\(screen, relayoutOnDisplayChange\)/);
  assert.match(src, /win\.once\('closed',[\s\S]*?unwatchDisplayChanges\(\)/);
});

test('injected chrome re-applies on navigation commit and re-asserts on window return', () => {
  const src = fs.readFileSync(path.join(__dirname, 'window.js'), 'utf8');
  assert.match(src, /webContents\.on\('did-navigate', applyChrome\)/);
  assert.match(src, /win\.on\('focus', reassertChrome\)/);
  assert.match(src, /win\.on\('show', reassertChrome\)/);
});

test('chrome inject retries transient eval rejections and maximize state reads geometry', () => {
  const src = fs.readFileSync(path.join(__dirname, 'chrome.js'), 'utf8');
  assert.match(src, /CHROME_INJECT_RETRY_MS/);
  assert.match(src, /isEffectivelyMaximized/);
  assert.match(src, /win\.on\('resize', syncMaximizedState\)/);
});

test('setBootHarnessCovered toggles the boot flag only on boot.html', () => {
  const electronPath = require.resolve('electron');
  const previous = require.cache[electronPath];
  require.cache[electronPath] = {
    id: electronPath,
    filename: electronPath,
    loaded: true,
    exports: {
      WebContentsView: class {},
      BrowserWindow: class {},
      shell: { openExternal() {} },
      nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
      app: { isPackaged: false },
    },
  };
  try {
    delete require.cache[require.resolve('./window.js')];
    delete require.cache[require.resolve('./chrome.js')];
    delete require.cache[require.resolve('./paths.js')];
    const { rendererFile } = require('./paths.js');
    const { setBootHarnessCovered } = require('./window.js');
    const scripts = [];
    const bootWin = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        getURL: () => pathToFileURL(rendererFile('boot.html')).href,
        executeJavaScript(code) {
          scripts.push(code);
          return Promise.resolve();
        },
      },
    };
    setBootHarnessCovered(bootWin, true);
    setBootHarnessCovered(bootWin, false);
    assert.match(scripts[0], /toggleAttribute\('data-harness-covered', true\)/);
    assert.match(scripts[1], /toggleAttribute\('data-harness-covered', false\)/);

    const otherWin = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        getURL: () => 'http://127.0.0.1:3080/',
        executeJavaScript() {
          throw new Error('must not run on the harness view');
        },
      },
    };
    setBootHarnessCovered(otherWin, true);
  } finally {
    if (previous) {
      require.cache[electronPath] = previous;
    } else {
      delete require.cache[electronPath];
    }
    delete require.cache[require.resolve('./window.js')];
    delete require.cache[require.resolve('./chrome.js')];
    delete require.cache[require.resolve('./paths.js')];
  }
});

test('showBoot cancels a plugin boot watch before its first probe', { timeout: 1_000 }, async () => {
  const electronPath = require.resolve('electron');
  const chromePath = require.resolve('./chrome.js');
  const pathsPath = require.resolve('./paths.js');
  const acrylicPath = require.resolve('./window-acrylic');
  const cached = new Map([
    [electronPath, require.cache[electronPath]],
    [chromePath, require.cache[chromePath]],
    [pathsPath, require.cache[pathsPath]],
    [acrylicPath, require.cache[acrylicPath]],
  ]);

  class FakeWebContents extends EventEmitter {
    constructor() {
      super();
      this.destroyed = false;
      this.url = '';
      this.probes = 0;
    }

    isDestroyed() { return this.destroyed; }
    getURL() { return this.url; }
    setWindowOpenHandler(handler) { this.windowOpenHandler = handler; }
    send() {}
    insertCSS() { return Promise.resolve('fade-css-key'); }
    close() { this.destroyed = true; }

    loadURL(url) {
      this.url = url;
      return Promise.resolve();
    }

    executeJavaScript(script) {
      if (script.includes('data-dshd-boot-status')) {
        this.probes += 1;
      }
      return Promise.resolve({
        pending: true,
        ready: 0,
        total: 0,
        failed: false,
        hasApp: false,
        error: '',
      });
    }
  }

  class FakeWebContentsView {
    constructor(options) {
      this.webContents = new FakeWebContents();
      this.webContents.ownerOptions = options;
      this.boundsLog = [];
    }

    setBounds(bounds) { this.boundsLog.push(bounds); }
  }

  class FakeBrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.webContents = new FakeWebContents();
      this.webContents.ownerOptions = options;
      this.views = [];
      this.contentView = {
        children: this.views,
        addChildView: (view) => {
          const idx = this.views.indexOf(view);
          if (idx !== -1) this.views.splice(idx, 1);
          this.views.push(view);
        },
        removeChildView: (view) => {
          const idx = this.views.indexOf(view);
          if (idx !== -1) this.views.splice(idx, 1);
        },
      };
    }

    isDestroyed() { return false; }
    setBackgroundColor() {}
    getContentBounds() { return { width: 1_440, height: 920 }; }
    show() {}
    setAppDetails(details) { this.appDetails = details; }

    loadFile(file) {
      this.webContents.url = `file:///${file.replaceAll('\\\\', '/')}`;
      return Promise.resolve();
    }
  }

  require.cache[electronPath] = {
    id: electronPath,
    filename: electronPath,
    loaded: true,
    exports: {
      app: { isPackaged: false, getAppPath: () => 'C:/app' },
      WebContentsView: FakeWebContentsView,
      BrowserWindow: FakeBrowserWindow,
      shell: { openExternal() {} },
      nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
    },
  };
  require.cache[chromePath] = {
    id: chromePath,
    filename: chromePath,
    loaded: true,
    exports: {
      shellWindowChrome: (options) => options,
      attachIntegratedChrome() {},
      hideNativeMenu() {},
      prepareHarnessChrome() {},
      syncHarnessChrome() {},
      currentTheme: () => ({ bg: '#ffffff' }),
      markWindowTransparent() {},
      paintBackground() {},
    },
  };
  require.cache[pathsPath] = {
    id: pathsPath,
    filename: pathsPath,
    loaded: true,
    exports: {
      rendererFile: (name) => path.join(__dirname, '..', 'renderer', name),
      assetFile: (name) => path.join(__dirname, '..', '..', 'assets', name),
      preloadFile: () => 'C:/app/preload.js',
    },
  };

  try {
    require.cache[acrylicPath] = {
      id: acrylicPath, filename: acrylicPath, loaded: true,
      exports: { prepareWindowAcrylic: () => false },
    };
    delete require.cache[require.resolve('./window.js')];
    const { getHarnessWebContents, getMainWindow, showBoot, showHarness } = require('./window.js');
    const outcome = showHarness('http://127.0.0.1:3080/').then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    await new Promise((resolve) => setImmediate(resolve));
    const harnessContents = getHarnessWebContents();
    assert.ok(harnessContents);
    assert.equal(harnessContents.probes, 0);
    assert.deepEqual(
      getMainWindow().webContents.ownerOptions.webPreferences.additionalArguments,
      [
        '--dshd-shell-role=boot',
        ...(process.platform === 'win32' ? ['--dshd-native-window-frame=1'] : []),
      ],
    );
    const { REMOTE_FEATURE_ENABLED } = require('./config');
    const { windowsAcrylicSupported, windowsCrystalSupported } = require('./window-material');
    assert.deepEqual(
      harnessContents.ownerOptions.webPreferences.additionalArguments,
      [
        '--dshd-shell-role=harness',
        `--dshd-remote-feature=${REMOTE_FEATURE_ENABLED ? '1' : '0'}`,
        ...(process.platform === 'win32' ? ['--dshd-native-window-frame=1'] : []),
        ...(windowsAcrylicSupported()
          ? ['--dshd-window-material=acrylic']
          : (windowsCrystalSupported() ? ['--dshd-window-material=crystal'] : [])),
      ],
    );

    const sameOrigin = { prevented: false, preventDefault() { this.prevented = true; } };
    harnessContents.emit('will-navigate', sameOrigin, 'http://127.0.0.1:3080/chat');
    assert.equal(sameOrigin.prevented, false);

    const differentOrigin = { prevented: false, preventDefault() { this.prevented = true; } };
    harnessContents.emit('will-navigate', differentOrigin, 'http://127.0.0.1:5173/');
    assert.equal(differentOrigin.prevented, true);

    await showBoot();
    let timeout;
    const result = await Promise.race([
      outcome,
      new Promise((resolve) => {
        timeout = setTimeout(() => resolve({ timedOut: true }), 250);
      }),
    ]);
    clearTimeout(timeout);
    assert.equal(result.timedOut, undefined, 'cancelled plugin watch must settle');
    assert.equal(result.error?.code, 'HARNESS_OPERATION_CANCELLED');
    assert.equal(harnessContents.probes, 0);
    assert.equal(harnessContents.isDestroyed(), true);
  } finally {
    for (const [modulePath, entry] of cached) {
      if (entry) require.cache[modulePath] = entry;
      else delete require.cache[modulePath];
    }
    delete require.cache[require.resolve('./window.js')];
  }
});

test('showBoot prewarms one hidden WebContentsView after renderHints settle, showHarness reuses it, and hideHarnessView cleans up unused views', { timeout: 2_000 }, async () => {
  const electronPath = require.resolve('electron');
  const chromePath = require.resolve('./chrome.js');
  const pathsPath = require.resolve('./paths.js');
  const acrylicPath = require.resolve('./window-acrylic');
  const cached = new Map([
    [electronPath, require.cache[electronPath]],
    [chromePath, require.cache[chromePath]],
    [pathsPath, require.cache[pathsPath]],
    [acrylicPath, require.cache[acrylicPath]],
  ]);
  const createdViews = [];

  class FakeWebContents extends EventEmitter {
    constructor() { super(); this.destroyed = false; this.url = ''; }
    isDestroyed() { return this.destroyed; }
    getURL() { return this.url; }
    setWindowOpenHandler() {}
    send() {}
    close() { this.destroyed = true; }
    loadURL(url) { this.url = url; return Promise.resolve(); }
    executeJavaScript() { return Promise.resolve({ pending: true, ready: 0, total: 0, failed: false, hasApp: false, error: '' }); }
  }
  class FakeWebContentsView {
    constructor(options) {
      this.webContents = new FakeWebContents();
      this.webContents.ownerOptions = options;
      createdViews.push(this);
    }
    setBounds() {}
  }
  class FakeBrowserWindow extends EventEmitter {
    constructor() {
      super();
      this.webContents = new FakeWebContents();
      this.views = [];
      this.contentView = {
        children: this.views,
        addChildView: (view) => {
          const idx = this.views.indexOf(view);
          if (idx !== -1) this.views.splice(idx, 1);
          this.views.push(view);
        },
        removeChildView: (view) => {
          const idx = this.views.indexOf(view);
          if (idx !== -1) this.views.splice(idx, 1);
        },
      };
    }
    isDestroyed() { return false; }
    setBackgroundColor() {}
    getContentBounds() { return { width: 1_440, height: 920 }; }
    show() {}
    setAppDetails() {}
    loadFile(file) { this.webContents.url = pathToFileURL(path.resolve(file)).href; return Promise.resolve(); }
  }

  require.cache[electronPath] = {
    id: electronPath, filename: electronPath, loaded: true,
    exports: {
      app: { isPackaged: false, getAppPath: () => 'C:/app' },
      WebContentsView: FakeWebContentsView, BrowserWindow: FakeBrowserWindow,
      shell: { openExternal() {} }, nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
    },
  };
  require.cache[chromePath] = {
    id: chromePath, filename: chromePath, loaded: true,
    exports: {
      shellWindowChrome: (options) => options, attachIntegratedChrome() {}, hideNativeMenu() {},
      prepareHarnessChrome() {}, syncHarnessChrome() {}, currentTheme: () => ({ bg: '#ffffff' }),
      markWindowTransparent() {}, paintBackground() {},
    },
  };
  require.cache[pathsPath] = {
    id: pathsPath, filename: pathsPath, loaded: true,
    exports: {
      rendererFile: (name) => path.join(__dirname, '..', 'renderer', name),
      assetFile: (name) => path.join(__dirname, '..', '..', 'assets', name),
      preloadFile: () => path.join(__dirname, '..', 'preload', 'index.js'),
    },
  };
  require.cache[acrylicPath] = {
    id: acrylicPath, filename: acrylicPath, loaded: true,
    exports: { prepareWindowAcrylic: () => false },
  };

  try {
    delete require.cache[require.resolve('./window.js')];
    const {
      getHarnessView, getMainWindow, hideHarnessView, setRenderHintsSource, showBoot, showHarness,
    } = require('./window.js');
    let resolveHints;
    setRenderHintsSource(new Promise((resolve) => { resolveHints = resolve; }));
    await showBoot();
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(createdViews.length, 0, 'prewarm must wait for renderHintsReady');
    assert.equal(getHarnessView(), null);

    resolveHints({ lowPower: true });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(createdViews.length, 1, 'prewarm creates one hidden WebContentsView once renderHints settle');
    assert.equal(getHarnessView(), null, 'prewarmed view stays hidden from getHarnessView until claimed');
    assert.ok(createdViews[0].webContents.ownerOptions.webPreferences.additionalArguments.includes('--dshd-low-power-gpu=1'));

    const outcome = showHarness('http://127.0.0.1:3080/').catch((error) => error);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(createdViews.length, 1, 'showHarness reuses the prewarmed WebContentsView instead of spawning a second one');
    assert.equal(getHarnessView(), createdViews[0]);

    await showBoot();
    const cancelled = await outcome;
    assert.equal(cancelled?.code, 'HARNESS_OPERATION_CANCELLED');
    assert.equal(createdViews[0].webContents.isDestroyed(), true);

    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(createdViews.length, 2, 'subsequent boot schedules a fresh prewarm');
    hideHarnessView(getMainWindow());
    assert.equal(createdViews[1].webContents.isDestroyed(), true, 'hideHarnessView disposes an unclaimed prewarmed view');
  } finally {
    for (const [modulePath, entry] of cached) {
      if (entry) require.cache[modulePath] = entry;
      else delete require.cache[modulePath];
    }
    delete require.cache[require.resolve('./window.js')];
  }
});

test('boot retry restores button and shows error when restart resolves with { ok: false, error }', async () => {
  const boot = fs.readFileSync(path.join(__dirname, '../renderer/boot.js'), 'utf8');
  const elements = new Map();
  function element() {
    const attributes = new Map();
    return {
      disabled: false, hidden: false, textContent: '', innerHTML: '', dataset: {}, handlers: {},
      classList: { toggle() {}, add() {}, remove() {} }, append() {},
      addEventListener(name, handler) { this.handlers[name] = handler; },
      getAttribute(name) { return attributes.get(name) ?? null; },
      setAttribute(name, value) { attributes.set(name, value); },
      removeAttribute(name) { attributes.delete(name); },
      querySelectorAll() { return []; },
      querySelector() { return null; },
    };
  }
  let resolveRestart;
  const restartPending = new Promise((resolve) => { resolveRestart = resolve; });
  const body = element();
  vm.runInNewContext(boot, {
    document: {
      body, createElement: element, addEventListener() {},
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, element());
        return elements.get(id);
      },
    },
    window: {
      shell: {
        getState: () => Promise.resolve({ state: 'error', error: 'initial failure' }),
        onState() {},
        restart: () => restartPending,
      },
      shellFeedback: {
        mountProgress: () => ({ show() {}, hide() {} }),
        buttonBusy: () => () => {},
        notice() {},
      },
    },
    setInterval: () => 1, clearInterval() {},
  });
  await new Promise(setImmediate);
  const retry = elements.get('retry');
  const actions = elements.get('actions');
  retry.handlers.click();
  assert.equal(body.dataset.state, 'starting');
  assert.equal(actions.hidden, true);

  resolveRestart({ ok: false, error: '重启被拒绝' });
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(retry.disabled, false, 'retry button must re-enable after { ok: false, error }');
  assert.equal(actions.hidden, false);
  assert.equal(body.dataset.state, 'error');
  assert.match(elements.get('failure').textContent || '', /重启被拒绝/);
});

test('watchPluginBoot fails closed without revealHarnessView when PLUGIN_BOOT_TIMEOUT_MS expires with !hasApp', { timeout: 2_000 }, async () => {
  const electronPath = require.resolve('electron');
  const chromePath = require.resolve('./chrome.js');
  const pathsPath = require.resolve('./paths.js');
  const acrylicPath = require.resolve('./window-acrylic');
  const renderModePath = require.resolve('./render-mode');
  const cached = new Map([
    [electronPath, require.cache[electronPath]],
    [chromePath, require.cache[chromePath]],
    [pathsPath, require.cache[pathsPath]],
    [acrylicPath, require.cache[acrylicPath]],
    [renderModePath, require.cache[renderModePath]],
  ]);

  let currentNow = 10_000;
  let hasApp = false;
  const originalDateNow = Date.now;
  Date.now = () => currentNow;

  class FakeWebContents extends EventEmitter {
    constructor() {
      super();
      this.destroyed = false;
      this.url = '';
      this.probes = 0;
      this.sent = [];
      this.insertedCss = 0;
    }

    isDestroyed() { return this.destroyed; }
    getURL() { return this.url; }
    setWindowOpenHandler() {}
    send(channel, payload) { this.sent.push({ channel, payload }); }
    insertCSS() { this.insertedCss += 1; return Promise.resolve('fade-css-key'); }
    removeInsertedCSS() { return Promise.resolve(); }
    capturePage() { return Promise.resolve({ toDataURL: () => '' }); }
    close() { this.destroyed = true; }

    loadURL(url) {
      this.url = url;
      return Promise.resolve();
    }

    executeJavaScript(script) {
      if (script.includes('data-dshd-boot-status')) {
        this.probes += 1;
        if (!hasApp) currentNow += 95_000;
        return Promise.resolve({
          pending: true,
          ready: 1,
          total: 3,
          failed: false,
          hasApp,
          error: '',
        });
      }
      if (script.includes('prefers-reduced-motion')) return Promise.resolve(true);
      return Promise.resolve(undefined);
    }
  }

  class FakeWebContentsView {
    constructor(options) {
      this.webContents = new FakeWebContents();
      this.webContents.ownerOptions = options;
      this.boundsLog = [];
    }

    setBounds(bounds) { this.boundsLog.push(bounds); }
  }

  class FakeBrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.webContents = new FakeWebContents();
      this.webContents.ownerOptions = options;
      this.views = [];
      this.addedViews = [];
      this.topViews = [];
      this.contentBounds = { width: 1_440, height: 920 };
      this.contentView = {
        children: this.views,
        addChildView: (view) => {
          this.addedViews.push(view);
          const idx = this.views.indexOf(view);
          if (idx !== -1) {
            this.views.splice(idx, 1);
            this.topViews.push(view);
          }
          this.views.push(view);
        },
        removeChildView: (view) => {
          const idx = this.views.indexOf(view);
          if (idx !== -1) this.views.splice(idx, 1);
        },
      };
    }

    isDestroyed() { return Boolean(this.destroyed); }
    isMaximized() { return false; }
    setBackgroundColor() {}
    getContentBounds() { return this.contentBounds; }
    show() {}
    destroy() { this.destroyed = true; this.emit('closed'); }
    setAppDetails() {}

    loadFile(file) {
      this.webContents.url = `file:///${file.replaceAll('\\', '/')}`;
      return Promise.resolve();
    }
  }

  require.cache[electronPath] = {
    id: electronPath,
    filename: electronPath,
    loaded: true,
    exports: {
      app: { isPackaged: false, getAppPath: () => 'C:/app' },
      WebContentsView: FakeWebContentsView,
      BrowserWindow: FakeBrowserWindow,
      shell: { openExternal() {} },
      nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
    },
  };
  require.cache[chromePath] = {
    id: chromePath,
    filename: chromePath,
    loaded: true,
    exports: {
      shellWindowChrome: (options) => options,
      attachIntegratedChrome() {},
      hideNativeMenu() {},
      prepareHarnessChrome() {},
      syncHarnessChrome() { return Promise.resolve(); },
      currentTheme: () => ({ bg: '#ffffff' }),
      markWindowTransparent() {},
      paintBackground() {},
    },
  };
  require.cache[pathsPath] = {
    id: pathsPath,
    filename: pathsPath,
    loaded: true,
    exports: {
      rendererFile: (name) => path.join(__dirname, '..', 'renderer', name),
      assetFile: (name) => path.join(__dirname, '..', '..', 'assets', name),
      preloadFile: () => 'C:/app/preload.js',
    },
  };
  require.cache[acrylicPath] = {
    id: acrylicPath,
    filename: acrylicPath,
    loaded: true,
    exports: { prepareWindowAcrylic: () => false },
  };
  require.cache[renderModePath] = {
    id: renderModePath,
    filename: renderModePath,
    loaded: true,
    exports: { getMinimalMode: () => true },
  };

  try {
    delete require.cache[require.resolve('./window.js')];
    const {
      getMainWindow, getHarnessWebContents, showBoot, showHarness, dismissMainWindow, isHarnessLoaded,
    } = require('./window.js');
    await showBoot();
    const win = getMainWindow();
    const error = await showHarness('http://127.0.0.1:3080/').then(
      () => null,
      (err) => err,
    );
    assert.ok(error instanceof Error, 'timeout with !hasApp must reject showHarness');
    assert.match(error.message, /超时/);
    assert.equal(isHarnessLoaded(win), false, 'revealHarnessView must stay unrevealed on boot timeout');
    assert.equal(win.topViews.length, 0);
    assert.equal(getHarnessWebContents().insertedCss, 0);
    assert.deepEqual(win.views[0]?.boundsLog, [{ x: 0, y: 0, width: 0, height: 0 }]);
    const bootMessages = win.webContents.sent.filter((msg) => msg.channel === 'shell:plugin-boot');
    assert.ok(bootMessages.length >= 1);
    const lastStatus = bootMessages.at(-1).payload;
    assert.equal(lastStatus.failed, true);
    assert.equal(lastStatus.settled, false);
    assert.equal(lastStatus.pending, false);
    assert.match(lastStatus.error, /超时/);

    // Verify settled status reveals cleanly when hasApp is true even right at deadline.
    hasApp = true;
    currentNow = 20_000;
    const status = await showHarness('http://127.0.0.1:3080/');
    assert.equal(status.hasApp, true);
    assert.equal(isHarnessLoaded(win), true, 'settled launch must reveal harness view');
    assert.equal(win.topViews.length, 1);
    assert.equal(getHarnessWebContents().insertedCss, 1);
    assert.ok(win.views[0]?.boundsLog.some((bounds) => bounds.width > 0 && bounds.height > 0));

    // Verify bindHarnessWindowLifecycle relayouts the harness WebContentsView on window resize.
    win.contentBounds = { width: 1_600, height: 1_000 };
    win.emit('resize');
    assert.deepEqual(win.views[0]?.boundsLog.at(-1), { x: 0, y: 0, width: 1_600, height: 1_000 });

    dismissMainWindow();
  } finally {
    Date.now = originalDateNow;
    for (const [modulePath, entry] of cached) {
      if (entry) require.cache[modulePath] = entry;
      else delete require.cache[modulePath];
    }
    delete require.cache[require.resolve('./window.js')];
  }
});

test('harness window lifecycle registers one consolidated closed listener that cleans up screen and powerMonitor', async () => {
  const electronPath = require.resolve('electron');
  const chromePath = require.resolve('./chrome.js');
  const pathsPath = require.resolve('./paths.js');
  const acrylicPath = require.resolve('./window-acrylic');
  const cached = new Map([
    [electronPath, require.cache[electronPath]],
    [chromePath, require.cache[chromePath]],
    [pathsPath, require.cache[pathsPath]],
    [acrylicPath, require.cache[acrylicPath]],
  ]);
  const fakeScreen = new EventEmitter();
  let displays = [{ workArea: { x: 0, y: 0, width: 1440, height: 900 } }];
  fakeScreen.getAllDisplays = () => displays;
  fakeScreen.getPrimaryDisplay = () => displays[0];
  fakeScreen.getDisplayMatching = () => displays[0];
  const fakePowerMonitor = new EventEmitter();

  class FakeWebContents extends EventEmitter {
    constructor() { super(); this.destroyed = false; this.url = ''; this.invalidations = 0; }
    isDestroyed() { return this.destroyed; }
    getURL() { return this.url; }
    setWindowOpenHandler() {}
    send() {}
    invalidate() { this.invalidations += 1; }
    close() { this.destroyed = true; }
    loadURL(url) { this.url = url; return Promise.resolve(); }
    executeJavaScript() { return Promise.resolve({ pending: true, ready: 0, total: 0, failed: false, hasApp: false, error: '' }); }
  }
  class FakeWebContentsView {
    constructor() { this.webContents = new FakeWebContents(); }
    setBounds() {}
  }
  class FakeBrowserWindow extends EventEmitter {
    constructor() {
      super();
      this.webContents = new FakeWebContents();
      this.views = [];
      this.contentView = {
        children: this.views,
        addChildView: (view) => {
          const idx = this.views.indexOf(view);
          if (idx !== -1) this.views.splice(idx, 1);
          this.views.push(view);
        },
        removeChildView: (view) => {
          const idx = this.views.indexOf(view);
          if (idx !== -1) this.views.splice(idx, 1);
        },
      };
      this.bounds = { x: 2400, y: 100, width: 1200, height: 800 };
      this.boundsCalls = [];
    }
    isDestroyed() { return false; }
    isMinimized() { return false; }
    isFullScreen() { return false; }
    getBounds() { return { ...this.bounds }; }
    setBounds(next) { this.bounds = { ...next }; this.boundsCalls.push({ ...next }); }
    setBackgroundColor() {}
    getContentBounds() { return { width: 1200, height: 800 }; }
    show() {}
    setAppDetails() {}
    loadFile(file) { this.webContents.url = pathToFileURL(path.resolve(file)).href; return Promise.resolve(); }
  }

  require.cache[electronPath] = {
    id: electronPath, filename: electronPath, loaded: true,
    exports: {
      app: { isPackaged: false, getAppPath: () => 'C:/app' },
      WebContentsView: FakeWebContentsView, BrowserWindow: FakeBrowserWindow,
      screen: fakeScreen, powerMonitor: fakePowerMonitor,
      shell: { openExternal() {} }, nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
    },
  };
  require.cache[chromePath] = {
    id: chromePath, filename: chromePath, loaded: true,
    exports: {
      shellWindowChrome: (o) => o, attachIntegratedChrome() {}, hideNativeMenu() {},
      prepareHarnessChrome() {}, syncHarnessChrome() {}, currentTheme: () => ({ bg: '#ffffff' }),
      markWindowTransparent() {}, paintBackground() {},
    },
  };
  require.cache[pathsPath] = {
    id: pathsPath, filename: pathsPath, loaded: true,
    exports: {
      rendererFile: (n) => path.join(__dirname, '..', 'renderer', n),
      assetFile: (n) => path.join(__dirname, '..', '..', 'assets', n),
      preloadFile: () => 'C:/app/preload.js',
    },
  };
  require.cache[acrylicPath] = {
    id: acrylicPath, filename: acrylicPath, loaded: true,
    exports: { prepareWindowAcrylic: () => false },
  };
  try {
    delete require.cache[require.resolve('./window.js')];
    const { getMainWindow, showBoot, showHarness } = require('./window.js');
    await showBoot();
    const win = getMainWindow();
    const closedBefore = win.listenerCount('closed');
    const pending = showHarness('http://127.0.0.1:3080/').then(() => null, (err) => err);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(win.listenerCount('closed') - closedBefore, 1, 'must register a single consolidated closed listener');
    assert.equal(fakeScreen.listenerCount('display-metrics-changed'), 1);
    assert.equal(fakeScreen.listenerCount('display-removed'), 1);
    assert.equal(fakeScreen.listenerCount('display-added'), 1);
    assert.equal(fakePowerMonitor.listenerCount('resume'), 1);
    assert.equal(fakePowerMonitor.listenerCount('unlock-screen'), 1);

    // Off-screen main window clamps back onto active display and invalidates surfaces on display-removed / display-added
    fakeScreen.emit('display-removed');
    assert.deepEqual(win.boundsCalls, [{ x: 240, y: 100, width: 1200, height: 800 }]);
    assert.equal(win.webContents.invalidations, 1);
    fakeScreen.emit('display-added');
    assert.equal(win.webContents.invalidations, 2);

    win.emit('closed');
    const cancelled = await pending;
    assert.equal(cancelled?.code, 'HARNESS_OPERATION_CANCELLED');
    assert.equal(fakeScreen.listenerCount('display-metrics-changed'), 0);
    assert.equal(fakeScreen.listenerCount('display-removed'), 0);
    assert.equal(fakeScreen.listenerCount('display-added'), 0);
    assert.equal(fakePowerMonitor.listenerCount('resume'), 0);
    assert.equal(fakePowerMonitor.listenerCount('unlock-screen'), 0);
  } finally {
    for (const [modulePath, entry] of cached) {
      if (entry) require.cache[modulePath] = entry;
      else delete require.cache[modulePath];
    }
    delete require.cache[require.resolve('./window.js')];
  }
});

test('revealHarnessView and window/boot focus hand off focus to harnessView without stealing focus from sibling child views', async () => {
  const electronPath = require.resolve('electron');
  const chromePath = require.resolve('./chrome.js');
  const pathsPath = require.resolve('./paths.js');
  const acrylicPath = require.resolve('./window-acrylic');
  const cached = new Map([
    [electronPath, require.cache[electronPath]],
    [chromePath, require.cache[chromePath]],
    [pathsPath, require.cache[pathsPath]],
    [acrylicPath, require.cache[acrylicPath]],
  ]);

  let focusedContents = null;
  class FakeWebContents extends EventEmitter {
    constructor() { super(); this.destroyed = false; this.url = ''; this.focusCalls = 0; }
    isDestroyed() { return this.destroyed; }
    isFocused() { return focusedContents === this; }
    focus() { this.focusCalls += 1; focusedContents = this; }
    getURL() { return this.url; }
    setWindowOpenHandler() {}
    send() {}
    invalidate() {}
    insertCSS() { return Promise.resolve('css-key'); }
    removeInsertedCSS() { return Promise.resolve(); }
    close() { this.destroyed = true; }
    loadURL(url) { this.url = url; return Promise.resolve(); }
    executeJavaScript() {
      return Promise.resolve({ pending: false, ready: 1, total: 1, failed: false, hasApp: true, error: '' });
    }
  }
  class FakeWebContentsView {
    constructor() { this.webContents = new FakeWebContents(); }
    setBounds() {}
  }
  class FakeBrowserWindow extends EventEmitter {
    constructor() {
      super();
      this.webContents = new FakeWebContents();
      this.views = [];
      this.focused = true;
      this.contentView = {
        children: this.views,
        addChildView: (view) => {
          const idx = this.views.indexOf(view);
          if (idx !== -1) this.views.splice(idx, 1);
          this.views.push(view);
        },
        removeChildView: (view) => {
          const idx = this.views.indexOf(view);
          if (idx !== -1) this.views.splice(idx, 1);
        },
      };
    }
    isDestroyed() { return false; }
    isFocused() { return this.focused; }
    isMinimized() { return false; }
    getContentBounds() { return { width: 1200, height: 800 }; }
    setBackgroundColor() {}
    show() {}
    destroy() { this.emit('closed'); }
    setAppDetails() {}
    loadFile(file) { this.webContents.url = pathToFileURL(path.resolve(file)).href; return Promise.resolve(); }
  }

  require.cache[electronPath] = {
    id: electronPath, filename: electronPath, loaded: true,
    exports: {
      app: { isPackaged: false, getAppPath: () => 'C:/app' },
      WebContentsView: FakeWebContentsView, BrowserWindow: FakeBrowserWindow,
      shell: { openExternal() {} }, nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
    },
  };
  require.cache[chromePath] = {
    id: chromePath, filename: chromePath, loaded: true,
    exports: {
      shellWindowChrome: (o) => o, attachIntegratedChrome() {}, hideNativeMenu() {},
      prepareHarnessChrome() {}, syncHarnessChrome() { return Promise.resolve(); },
      reassertHarnessChrome() { return Promise.resolve(); },
      currentTheme: () => ({ bg: '#ffffff' }), markWindowTransparent() {}, paintBackground() {},
    },
  };
  require.cache[pathsPath] = {
    id: pathsPath, filename: pathsPath, loaded: true,
    exports: {
      rendererFile: (n) => path.join(__dirname, '..', 'renderer', n),
      assetFile: (n) => path.join(__dirname, '..', '..', 'assets', n),
      preloadFile: () => 'C:/app/preload.js',
    },
  };
  require.cache[acrylicPath] = {
    id: acrylicPath, filename: acrylicPath, loaded: true,
    exports: { prepareWindowAcrylic: () => false },
  };
  try {
    delete require.cache[require.resolve('./window.js')];
    const { getMainWindow, getHarnessWebContents, showBoot, showHarness, dismissMainWindow } = require('./window.js');
    await showBoot();
    const win = getMainWindow();
    focusedContents = win.webContents;
    await showHarness('http://127.0.0.1:3080/');
    const harnessWc = getHarnessWebContents();
    assert.equal(harnessWc.focusCalls, 1, 'revealHarnessView must hand focus to harnessView when window is focused');
    assert.equal(focusedContents, harnessWc);

    // Simulating OS window refocus landing on covered boot webContents hands focus back to harnessView.
    focusedContents = win.webContents;
    win.webContents.emit('focus');
    assert.equal(harnessWc.focusCalls, 2);
    assert.equal(focusedContents, harnessWc);

    // Simulating async covered-blank boot navigation commit taking focus hands it right back to harnessView.
    focusedContents = win.webContents;
    win.webContents.emit('did-finish-load');
    assert.equal(harnessWc.focusCalls, 3);
    assert.equal(focusedContents, harnessWc);

    // Unfocused window must not steal focus.
    win.focused = false;
    focusedContents = null;
    win.emit('focus');
    assert.equal(harnessWc.focusCalls, 3);

    // Another focused sibling WebContentsView (e.g. preview pane) must retain focus.
    win.focused = true;
    const previewView = new FakeWebContentsView();
    win.contentView.addChildView(previewView);
    focusedContents = previewView.webContents;
    win.emit('focus');
    assert.equal(harnessWc.focusCalls, 3, 'must not steal focus from a focused sibling child WebContentsView');
    assert.equal(focusedContents, previewView.webContents);

    dismissMainWindow();
  } finally {
    for (const [modulePath, entry] of cached) {
      if (entry) require.cache[modulePath] = entry;
      else delete require.cache[modulePath];
    }
    delete require.cache[require.resolve('./window.js')];
  }
});
