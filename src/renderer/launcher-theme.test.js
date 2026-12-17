const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { launcherSources, createLauncherDocument, dispatch } = require('./launcher-test-kit.cjs');

const rendererDir = __dirname;
const html = fs.readFileSync(path.join(rendererDir, 'launcher.html'), 'utf8');
const css = fs.readFileSync(path.join(rendererDir, 'launcher.css'), 'utf8');
const tokensCss = fs.readFileSync(path.join(rendererDir, '../shared/dsh-webui-tokens.css'), 'utf8');
const themeSrc = fs.readFileSync(path.join(rendererDir, 'theme.js'), 'utf8');
const windowControlsSrc = fs.readFileSync(path.join(rendererDir, 'window-controls.js'), 'utf8');
const domSrc = fs.readFileSync(path.join(rendererDir, '../shared/dom.js'), 'utf8');
const feedbackSrc = fs.readFileSync(path.join(rendererDir, 'feedback.js'), 'utf8');

// The launcher page ships as several classic scripts sharing one scope; the
// source-contract checks below scan the concatenated page scripts so the
// file split (#440) cannot weaken them.
const pageJs = () => [...launcherSources().values()].join('\n');

test('launcher.html is an official shell, not the boot canvas', () => {
  assert.match(html, /data-shell-theme="official"/);
  assert.match(html, /dsh-webui-tokens\.css/);
  assert.match(html, /src="theme\.js"/);
  assert.doesNotMatch(html, /data-boot-theme/);
  assert.doesNotMatch(html, /boot-tokens\.css/);
});

test('launcher.css uses official tokens with no second palette', () => {
  assert.match(css, /var\(--dsw-alias-bg-base\)/);
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}/);
  assert.doesNotMatch(css, /prefers-color-scheme/);
  assert.doesNotMatch(css, /\[data-theme\]/);
  assert.doesNotMatch(css, /--boot-/);
});

function loadApplyTheme(htmlAttrs) {
  const attrs = { ...htmlAttrs };
  const rootVars = new Map();
  const bodyVars = new Map();
  const document = {
    documentElement: {
      getAttribute: (name) => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null),
      hasAttribute: (name) => Object.prototype.hasOwnProperty.call(attrs, name),
      toggleAttribute(name, on) {
        if (on) attrs[name] = '';
        else delete attrs[name];
      },
      style: {
        setProperty(name, value) { rootVars.set(name, value); },
        removeProperty(name) { rootVars.delete(name); },
        colorScheme: '',
      },
    },
    body: {
      toggleAttribute() {},
      style: {
        setProperty(name, value) { bodyVars.set(name, value); },
        removeProperty(name) { bodyVars.delete(name); },
      },
    },
  };
  const sandbox = { document, window: {}, console };
  vm.runInNewContext(`${themeSrc}\nthis.applyTheme = applyTheme;`, sandbox);
  return { applyTheme: sandbox.applyTheme, rootVars, bodyVars, attrs };
}

test('theme.js clears wallpaper seeds on official shells and still sets dark attribute', () => {
  const { applyTheme, rootVars, bodyVars, attrs } = loadApplyTheme({ 'data-shell-theme': 'official' });
  applyTheme({
    scheme: 'dark',
    bg: '#14100b',
    fg: '#e7f6f1',
    muted: '#8a9a94',
    accent: '#3dd6b5',
    line: '#2a3a34',
  });
  assert.ok(Object.prototype.hasOwnProperty.call(attrs, 'data-ds-dark-theme'));
  assert.equal(rootVars.get('--dsw-alias-bg-base'), undefined);
  assert.equal(rootVars.get('--dsw-specific-sidebar-fill'), undefined);
  assert.equal(rootVars.get('--dsh-chrome-topbar-bg'), undefined);
  assert.equal(bodyVars.get('background'), undefined);
});

test('theme.js still paints wallpaper seeds and derives sidebar/topbar chrome tokens on ordinary shells', () => {
  const { applyTheme, rootVars } = loadApplyTheme({});
  applyTheme({ scheme: 'light', bg: '#f3efe6', fg: '#1a1714' });
  assert.equal(rootVars.get('--dsw-alias-bg-base'), '#f3efe6');
  assert.match(rootVars.get('--dsw-specific-sidebar-fill'), /^color-mix\(in srgb, #f3efe6/);
  assert.equal(rootVars.get('--dsh-chrome-topbar-bg'), rootVars.get('--dsw-specific-sidebar-fill'));

  applyTheme({ scheme: 'dark', bg: '#181a1f', fg: '#e7f6f1' });
  assert.match(rootVars.get('--dsw-specific-sidebar-fill'), /^color-mix\(in srgb, #181a1f .* #000000\)$/);
  assert.equal(rootVars.get('--dsh-chrome-topbar-bg'), rootVars.get('--dsw-specific-sidebar-fill'));
});

test('launcher page scripts do not redeclare the preload shell binding', () => {
  const js = pageJs();
  assert.doesNotMatch(js, /function\s+shell\s*\(/);
  assert.match(js, /function\s+pageShell\s*\(/);
});

test('launcher import pane lists sessions skills plugins and MCP without dumping JSON', () => {
  const js = pageJs();
  assert.match(html, /id="import-sessions"/);
  assert.match(html, /id="import-skills"/);
  assert.match(html, /id="import-plugins"/);
  assert.match(html, /id="import-mcp"/);
  assert.match(html, /id="btn-pick-skill"/);
  assert.match(html, /data-import-cat/);
  assert.match(html, /class="import-foot"/);
  assert.match(html, /id="btn-import"/);
  assert.match(js, /selectedSkillIds/);
  assert.match(js, /pickSkillDir/);
  assert.match(js, /showImportCat/);
  assert.match(js, /sessionGroupKey/);
  assert.match(js, /sessionGroupLabel/);
  assert.match(js, /setSessionGroupExpanded/);
  assert.match(js, /data-import-fold/);
  assert.match(js, /IMPORT_COLLAPSE_AT/);
  assert.match(css, /\.import-fold/);
  assert.match(css, /\.import-list li\[hidden\]/);
  assert.doesNotMatch(js, /JSON\.stringify\(result/);
});

test('launcher import rescan preserves selections and shows scan feedback', () => {
  const js = pageJs();
  assert.match(html, /id="installed-uninstall-note"/);
  assert.match(html, /id="btn-scan"/);
  assert.match(js, /captureImportSelections/);
  assert.match(js, /captureSessionFoldState/);
  assert.match(js, /launcherButtonBusy\(btn, '正在扫描…'\)/);
  assert.match(js, /buttonDone\(btn, '扫描完成'\)/);
  assert.doesNotMatch(js, /appNotice\(\{ title: '扫描完成'/);
  assert.doesNotMatch(html, /id="import-scan-status"/);
  assert.match(js, /importListRendered/);
});

test('launcher rail footer route chip opens the shared route popover', () => {
  const js = pageJs();
  assert.match(html, /id="rail-route-btn"/);
  assert.match(html, /id="rail-route-pop"/);
  assert.match(html, /route-pop-up/);
  assert.match(js, /rail-route-btn/);
  assert.match(js, /rail-route-pop/);
  assert.match(css, /\.route-pop\.route-pop-up/);
  assert.match(css, /\.route-pop-wrap\.rail-route-wrap/);
  assert.match(css, /\.line-chip-btn/);
});

test('launcher home toggles start/stop desktop from running state', () => {
  const js = pageJs();
  assert.match(js, /desktopIsRunning/);
  assert.match(js, /关闭桌面端/);
  assert.match(js, /stopDesktop/);
});

test('launcher versions panel: current version on top, expandable release rows, inline route dropdown', () => {
  const js = pageJs();
  assert.match(html, /id="ver-now"/);
  assert.match(html, /id="ver-num"/);
  assert.match(html, /id="release-list"/);
  assert.match(html, /id="versions-route-pop"/);
  assert.match(html, /id="versions-route-btn"/);
  assert.match(html, /id="btn-uninstall-app"/);
  assert.match(js, /renderVersionLead/);
  assert.match(js, /data-rel-toggle/);
  assert.match(js, /releaseDetailNode/);
  assert.match(js, /setRoutePop/);
  assert.match(js, /closeRoutePops/);
  assert.match(js, /renderRouteOptions/);
  assert.match(js, /完整下载/);
  assert.match(js, /data-delta-tag/);
  assert.match(js, /增量更新/);
  assert.match(js, /切换至此版本/);
  assert.match(js, /uninstallApp/);
  assert.match(css, /\.ver-now/);
  assert.match(css, /\.rel-detail/);
  assert.match(css, /\.route-pop/);
});

test('launcher.css uses shared tokens for radii/shadows, focus-visible on route-opt, and scaleX progress', () => {
  assert.doesNotMatch(css, /border-radius:\s*6px/);
  assert.doesNotMatch(css, /border-radius:\s*10px/);
  assert.doesNotMatch(css, /--dsw-font-family-mono/);
  assert.doesNotMatch(css, /--dsw-alias-layer-fill-0/);
  assert.doesNotMatch(css, /html\[data-ds-dark-theme\]\s*\.badge\.warn/);
  assert.match(css, /\.shell\s*\{[^}]*corner-shape:\s*round/s);
  assert.match(css, /\.route-pop\s*\{[^}]*background:\s*var\(--dsw-specific-menu\);[^}]*backdrop-filter:\s*var\(--dsw-menu-backdrop-filter\)/s);
  assert.match(css, /\.comp-manage-menu\s*\{[^}]*background:\s*var\(--dsw-specific-menu\);[^}]*backdrop-filter:\s*var\(--dsw-menu-backdrop-filter\)/s);
  assert.match(css, /\.route-chip-label\s*\{[^}]*white-space:\s*nowrap/s);
  assert.match(css, /\.route-opt:focus-visible/);
  assert.match(css, /box-shadow:\s*var\(--dsw-shadow-lv3\)/);
  assert.match(css, /\.bar > i[\s\S]*?transform:\s*scaleX\(0\)/);
  assert.match(css, /prefers-reduced-motion:\s*reduce[\s\S]*?\.bar > i/);
});

test('dsh-webui-tokens.css defines layer-3 and settings-card-fill tokens', () => {
  assert.match(tokensCss, /--dsw-alias-bg-layer-3:\s*rgb\(255,\s*255,\s*255\)/);
  assert.match(tokensCss, /--dsw-alias-bg-layer-3:\s*rgb\(34,\s*37,\s*45\)/);
  assert.match(tokensCss, /--dsw-alias-settings-card-fill:\s*var\(--dsw-alias-bg-layer-2\)/);
});

test('launcher.css fixes switches, import scroll containment, overlays, and component popovers', () => {
  assert.match(css, /\.switch input:checked \+ \.switch-ui\s*\{\s*background:\s*var\(--dsw-alias-switch-track-checked\);/);
  assert.match(css, /\.switch input\[aria-busy='true'\]:checked \+ \.switch-ui::before\s*\{\s*border-color:\s*var\(--dsw-alias-label-primary-foreground\);/);
  assert.match(css, /\.import-pane\.is-active\s*\{[^}]*min-height:\s*0;/);
  assert.match(css, /\.import-board\s*\{[^}]*min-height:\s*168px;/);
  assert.doesNotMatch(css, /min-height:\s*min-content/);
  assert.match(css, /\.shell::after\s*\{[^}]*z-index:\s*200;/);
  assert.match(css, /\.comp-manage-wrap/);
  assert.match(css, /\.comp-manage-trigger/);
  assert.match(css, /\.comp-manage-menu\.is-up/);
  assert.match(css, /\.comp-ownership/);
  assert.match(css, /\.badge\.neutral/);
  assert.match(css, /\.badge\.red/);
  assert.match(css, /\.import-extra-dirs/);
});

test('launcher.html loads theme hint early, renders 16px outline rail icons, and exposes Wave 3 DOM slots', () => {
  const head = html.split('</head>')[0];
  assert.match(head, /<script src="theme\.js"><\/script>/);
  const tabIcons = html.match(/<svg class="tab-icon"[^>]*>/g) || [];
  assert.equal(tabIcons.length, 6);
  for (const tag of tabIcons) {
    assert.match(tag, /viewBox="0 0 16 16"/);
    assert.match(tag, /fill="none"/);
    assert.match(tag, /stroke="currentColor"/);
    assert.match(tag, /stroke-width="1\.3"/);
  }
  assert.match(html, /id="btn-version-install-cancel"[^>]*hidden/);
  assert.match(html, /id="import-slim-note"[^>]*hidden/);
  assert.match(html, /id="import-extra-skill-dirs"[^>]*hidden/);
});

test('theme.js synchronously applies initial dark/light hint before first paint', () => {
  for (const [search, dataset, expectedDark] of [
    ['?dark=1', {}, true],
    ['?dark=0', { dark: '1' }, false],
    ['', { scheme: 'dark' }, true],
  ]) {
    const attrs = { 'data-shell-theme': 'official' };
    const rootStyle = { setProperty() {}, removeProperty() {}, colorScheme: '' };
    const document = {
      documentElement: {
        dataset,
        getAttribute: (name) => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null),
        hasAttribute: (name) => Object.prototype.hasOwnProperty.call(attrs, name),
        toggleAttribute: (name, on) => { if (on) attrs[name] = ''; else delete attrs[name]; },
        style: rootStyle,
      },
      body: null,
    };
    vm.runInNewContext(themeSrc, { document, window: {}, console, location: { search }, URLSearchParams });
    assert.equal(Object.prototype.hasOwnProperty.call(attrs, 'data-ds-dark-theme'), expectedDark);
    assert.equal(rootStyle.colorScheme, expectedDark ? 'dark' : 'light');
  }
});

test('window-controls.js mountWindowControls is idempotent across repeated mounts', () => {
  const doc = createLauncherDocument();
  const host = doc.querySelector('.window-controls');
  const listeners = new Map();
  const rawAdd = host.addEventListener.bind(host);
  host.addEventListener = (type, fn, opts) => {
    listeners.set(type, (listeners.get(type) || 0) + 1);
    return rawAdd(type, fn, opts);
  };
  const actionCalls = [];
  let stateListeners = 0;
  const win = {
    devicePixelRatio: 1,
    addEventListener() {},
    setTimeout(fn) { fn(); return 1; },
    shell: {
      platform: 'win32',
      windowAction(act) { actionCalls.push(act); },
      getWindowState() { return Promise.resolve({ maximized: false, fullscreen: false }); },
      onWindowState() { stateListeners += 1; },
    },
  };
  const sandbox = {
    document: doc,
    window: win,
    console,
    setTimeout: win.setTimeout,
    module: undefined,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(`${domSrc}\n${windowControlsSrc}`, sandbox);
  // Second call simulates DOMContentLoaded re-invoking mountWindowControls on the same host.
  win.mountWindowControls(host);
  assert.equal(stateListeners, 1);
  assert.equal(listeners.get('pointerdown'), 1);
  assert.equal(listeners.get('click'), 1);
  const maxBtn = host.querySelector('[data-act="maximize"]');
  dispatch(maxBtn, { type: 'pointerdown', button: 0, preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(actionCalls, ['maximize']);
});

test('feedback.js preserves holdMs: null/0 notices and avoids observing document.body subtree', () => {
  const doc = createLauncherDocument();
  const scheduledTimers = [];
  const observedTargets = [];
  let nextTimerId = 1;
  const FakeMutationObserver = class {
    observe(target) { observedTargets.push(target); }
    disconnect() {}
  };
  const win = {
    innerWidth: 1000,
    innerHeight: 700,
    addEventListener() {},
  };
  const sandbox = {
    document: doc,
    window: win,
    MutationObserver: FakeMutationObserver,
    ResizeObserver: class { observe() {} },
    requestAnimationFrame: () => 1,
    setTimeout: (fn, ms) => { const id = nextTimerId++; scheduledTimers.push({ id, fn, ms }); return id; },
    clearTimeout: () => {},
    innerWidth: 1000,
    innerHeight: 700,
    module: undefined,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(`${domSrc}\n${feedbackSrc}`, sandbox);
  const persistNull = win.shellFeedback.notice({ body: '持久提示 null', holdMs: null });
  const persistZero = win.shellFeedback.notice({ body: '持久提示 zero', holdMs: 0 });
  assert.equal(scheduledTimers.length, 0);
  assert.equal(doc.querySelectorAll('.shell-feedback-toast').length, 2);
  assert.equal(doc.querySelectorAll('.shell-feedback-toast .shell-feedback-close').length, 2);
  assert.equal(observedTargets.includes(doc.body), false);
  persistNull.close();
  persistZero.close();
  win.shellFeedback.notice({ body: '自动消失' });
  assert.equal(scheduledTimers.length, 1);
  assert.equal(scheduledTimers[0].ms, 5200);
  win.shellFeedback.notice({ body: '错误停留更久', tone: 'error' });
  assert.equal(scheduledTimers.length, 2);
  assert.equal(scheduledTimers[1].ms, 9000);
});

test('feedback.js avoids visible #app-confirm modal and active controls in narrow windows, then returns to bottom-right', () => {
  const doc = createLauncherDocument();
  const rafQueue = [];
  const winListeners = new Map();
  const win = {
    innerWidth: 640,
    innerHeight: 500,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
  };
  let mutationCb = null;
  const sandbox = {
    document: doc,
    window: win,
    MutationObserver: class {
      constructor(cb) { if (!mutationCb) mutationCb = cb; }
      observe() {}
      disconnect() {}
    },
    ResizeObserver: class { observe() {} },
    requestAnimationFrame: (fn) => { rafQueue.push(fn); return rafQueue.length; },
    setTimeout: () => 1,
    clearTimeout: () => {},
    innerWidth: 640,
    innerHeight: 500,
    module: undefined,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(`${domSrc}\n${feedbackSrc}`, sandbox);

  const flushRaf = () => {
    while (rafQueue.length) rafQueue.shift()();
  };
  const triggerPlacement = () => {
    for (const fn of winListeners.get('resize') || []) fn();
    flushRaf();
  };
  const installVisible = (el, rect) => {
    el.checkVisibility = () => !el.hasAttribute('hidden');
    el.getBoundingClientRect = () => rect;
  };
  const toRect = (left, top, width, height) => ({
    left, top, width, height, right: left + width, bottom: top + height,
  });

  const n1 = win.shellFeedback.notice({ body: '确认中提示', holdMs: null });
  const stackEl = doc.getElementById('shell-feedback-stack');
  const toastEl = doc.querySelector('.shell-feedback-toast');
  installVisible(toastEl, toRect(300, 420, 320, 60));

  // Case 1: visible #app-confirm .modal-card overlaps default bottom-right area (top=190..490).
  const confirmMask = doc.getElementById('app-confirm');
  const modalCard = confirmMask.querySelector('.modal-card');
  confirmMask.removeAttribute('hidden');
  installVisible(modalCard, toRect(120, 190, 400, 290));
  flushRaf();
  assert.equal(stackEl.style.top, 'auto');
  const bottomEdgeWithModal = win.innerHeight - Number.parseFloat(stackEl.style.bottom);
  const maxHWithModal = Number.parseFloat(stackEl.style.maxHeight);
  assert.equal(bottomEdgeWithModal, 182);
  assert.equal(maxHWithModal, 158);

  // Case 2: confirm closed, active panel bottom button #btn-import overlaps bottom-right area.
  confirmMask.setAttribute('hidden', '');
  doc.querySelectorAll('.panel.is-active').forEach((panel) => panel.classList.remove('is-active'));
  const importPanel = doc.getElementById('panel-import');
  importPanel.classList.add('is-active');
  const importBtn = doc.getElementById('btn-import');
  installVisible(importBtn, toRect(460, 430, 140, 40));
  mutationCb([]);
  flushRaf();
  assert.equal(stackEl.style.top, 'auto');
  const bottomEdgeWithBtn = win.innerHeight - Number.parseFloat(stackEl.style.bottom);
  const maxHWithBtn = Number.parseFloat(stackEl.style.maxHeight);
  assert.equal(bottomEdgeWithBtn, 422);
  assert.equal(maxHWithBtn, 398);

  // Case 3: obstacle outside horizontal span clears avoidance and restores CSS bottom-right docking.
  installVisible(importBtn, toRect(40, 430, 140, 40));
  triggerPlacement();
  assert.equal(stackEl.style.top, undefined);
  assert.equal(stackEl.style.bottom, undefined);
  assert.equal(stackEl.dataset.avoidGutter, undefined);

  // Case 4 (860x560 narrow window): tall modal blocks ALL vertical bands [24..536] -> moves into side gutter cleanly.
  win.innerWidth = 860;
  win.innerHeight = 560;
  sandbox.innerWidth = 860;
  sandbox.innerHeight = 560;
  confirmMask.removeAttribute('hidden');
  installVisible(toastEl, toRect(520, 480, 318, 58));
  installVisible(modalCard, toRect(240, 24, 380, 512));
  triggerPlacement();
  assert.equal(stackEl.dataset.avoidGutter, 'true');
  assert.equal(stackEl.style.right, '20px');
  assert.equal(Number.parseFloat(stackEl.style.width), 212);
  assert.equal(Number.parseFloat(stackEl.style.bottom), 20);

  // Case 5 (1024x768 window): modal leaves a tiny 4px vertical sliver [24..28] + 176px right gutter -> uses gutter instead of 4px squeeze.
  win.innerWidth = 1024;
  win.innerHeight = 768;
  sandbox.innerWidth = 1024;
  sandbox.innerHeight = 768;
  installVisible(toastEl, toRect(584, 684, 420, 64));
  installVisible(modalCard, toRect(204, 36, 616, 712));
  triggerPlacement();
  assert.equal(stackEl.dataset.avoidGutter, 'true');
  assert.equal(stackEl.style.right, '20px');
  assert.equal(Number.parseFloat(stackEl.style.width), 176);
  assert.equal(Number.parseFloat(stackEl.style.maxHeight), 724);
  n1.close();
});

test('feedback.js reschedules placement on document scroll events', () => {
  const doc = createLauncherDocument();
  const docListeners = new Map();
  const rawDocAdd = typeof doc.addEventListener === 'function' ? doc.addEventListener.bind(doc) : null;
  doc.addEventListener = (type, fn, opts) => {
    if (!docListeners.has(type)) docListeners.set(type, []);
    docListeners.get(type).push(fn);
    if (rawDocAdd) rawDocAdd(type, fn, opts);
  };
  const rafQueue = [];
  const win = {
    innerWidth: 640,
    innerHeight: 500,
    addEventListener() {},
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  const sandbox = {
    window: win,
    document: doc,
    console,
    MutationObserver: class { observe() {} },
    ResizeObserver: class { observe() {} },
    requestAnimationFrame: (fn) => { rafQueue.push(fn); return rafQueue.length; },
    setTimeout: win.setTimeout,
    clearTimeout: win.clearTimeout,
    innerWidth: 640,
    innerHeight: 500,
  };
  vm.runInNewContext(`${domSrc}\n${feedbackSrc}`, sandbox);
  const flushRaf = () => {
    while (rafQueue.length > 0) {
      const fn = rafQueue.shift();
      fn();
    }
  };
  doc.querySelectorAll('.panel.is-active').forEach((panel) => panel.classList.remove('is-active'));
  const importPanel = doc.getElementById('panel-import');
  importPanel.classList.add('is-active');
  const importBtn = doc.getElementById('btn-import');
  let btnRect = { top: 40, left: 420, right: 600, bottom: 80, width: 180, height: 40 };
  importBtn.getBoundingClientRect = () => btnRect;
  importBtn.checkVisibility = () => true;

  const n = win.shellFeedback.notice({ body: '滚动重排测试', holdMs: null });
  const stackEl = doc.getElementById('shell-feedback-stack');
  const toastEl = doc.querySelector('.shell-feedback-toast');
  toastEl.getBoundingClientRect = () => ({ top: 424, left: 360, right: 620, bottom: 480, width: 260, height: 56 });
  toastEl.checkVisibility = () => true;
  flushRaf();
  assert.equal(stackEl.style.bottom, undefined);

  const scrollHandlers = docListeners.get('scroll') || [];
  assert.ok(scrollHandlers.length >= 1, 'feedback.js should register capture scroll listener');
  btnRect = { top: 440, left: 420, right: 600, bottom: 484, width: 180, height: 44 };
  for (const fn of scrollHandlers) fn();
  flushRaf();

  const movedBottom = Number.parseFloat(stackEl.style.bottom);
  const bottomEdgeAfterScroll = win.innerHeight - movedBottom;
  assert.ok(Number.isFinite(movedBottom) && bottomEdgeAfterScroll <= 440 - 8, `expected scroll trigger to raise stack above scrolled button, got bottom=${movedBottom}`);
  n.close();
});

function parseCssBlockVars(source, selectorPattern) {
  const match = source.match(selectorPattern);
  assert.ok(match, `expected CSS block matching ${selectorPattern}`);
  const vars = {};
  for (const [, name, value] of match[1].matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    vars[name] = value.trim();
  }
  return vars;
}

function parseRgbColor(value) {
  const m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i.exec(value.trim());
  assert.ok(m, `expected rgb()/rgba() color, got "${value}"`);
  let a = 1;
  if (m[4] !== undefined) a = m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
  return { r: parseFloat(m[1]), g: parseFloat(m[2]), b: parseFloat(m[3]), a };
}

function blendOver(fg, bg) {
  const a = fg.a + bg.a * (1 - fg.a);
  if (a === 0) return { r: 0, g: 0, b: 0, a: 0 };
  const mix = (f, b) => (f * fg.a + b * bg.a * (1 - fg.a)) / a;
  return { r: mix(fg.r, bg.r), g: mix(fg.g, bg.g), b: mix(fg.b, bg.b), a };
}

function wcagContrast(fg, bg) {
  const opaqueBg = bg.a < 1 ? blendOver(bg, { r: 255, g: 255, b: 255, a: 1 }) : bg;
  const opaqueFg = fg.a < 1 ? blendOver(fg, opaqueBg) : fg;
  const lin = (c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const lum = (col) => 0.2126 * lin(col.r) + 0.7152 * lin(col.g) + 0.0722 * lin(col.b);
  const l1 = lum(opaqueFg);
  const l2 = lum(opaqueBg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test('shared desktop, mobile, and boot semantic tokens meet WCAG 2.2 SC 1.4.3 and SC 1.4.11', () => {
  const mobileTokensCss = fs.readFileSync(path.join(rendererDir, '../../mobile/web/tokens.css'), 'utf8');
  const mobileAppCss = fs.readFileSync(path.join(rendererDir, '../../mobile/web/app.css'), 'utf8');
  const bootTokensCss = fs.readFileSync(path.join(rendererDir, 'boot-tokens.css'), 'utf8');
  const bootCss = fs.readFileSync(path.join(rendererDir, 'boot.css'), 'utf8');
  const whaleViewerCss = fs.readFileSync(path.join(rendererDir, '../whale-ui/viewer/styles.css'), 'utf8');
  const whaleComponentsCss = fs.readFileSync(path.join(rendererDir, '../whale-ui/components/styles.css'), 'utf8');

  const rootRe = /:root\s*\{([\s\S]*?)\n\}/;
  const darkRe = /html\[data-ds-dark-theme\],\s*body\[data-ds-dark-theme\]\s*\{([\s\S]*?)\n\}/;

  const desktopLight = parseCssBlockVars(tokensCss, rootRe);
  const desktopDark = parseCssBlockVars(tokensCss, darkRe);
  const mobileLight = parseCssBlockVars(mobileTokensCss, rootRe);
  const mobileDark = parseCssBlockVars(mobileTokensCss, darkRe);

  const syncedKeys = [
    '--dsw-alias-border-control',
    '--dsw-alias-label-caption',
    '--dsw-alias-state-business-primary',
    '--dsw-alias-state-success-primary',
    '--dsw-alias-state-success-text',
    '--dsw-alias-state-warn-label',
    '--dsw-alias-state-warn-primary',
  ];
  for (const key of syncedKeys) {
    assert.equal(mobileLight[key], desktopLight[key], `mobile light ${key} must match desktop`);
    assert.equal(mobileDark[key], desktopDark[key], `mobile dark ${key} must match desktop`);
  }

  const assertPair = (label, fgColor, bgColor, minRatio) => {
    const ratio = wcagContrast(fgColor, bgColor);
    assert.ok(ratio >= minRatio, `${label}: expected >= ${minRatio}:1, got ${ratio.toFixed(2)}:1`);
  };

  // Light mode text pairs (>= 4.5:1)
  const lightBase = parseRgbColor(desktopLight['--dsw-alias-bg-base']);
  const lightSidebar = parseRgbColor(desktopLight['--dsw-specific-sidebar-fill']);
  const lightWarnTint = parseRgbColor(desktopLight['--dsw-alias-state-warn-tertiary']);
  const lightSuccess = parseRgbColor(desktopLight['--dsw-alias-state-success-primary']);
  const lightSuccessTint = blendOver({ ...lightSuccess, a: 0.14 }, parseRgbColor('rgb(229, 239, 243)'));

  assertPair('light caption on base', parseRgbColor(desktopLight['--dsw-alias-label-caption']), lightBase, 4.5);
  assertPair('light caption on sidebar', parseRgbColor(desktopLight['--dsw-alias-label-caption']), lightSidebar, 4.5);
  assertPair('light warn-label on base', parseRgbColor(desktopLight['--dsw-alias-state-warn-label']), lightBase, 4.5);
  assertPair('light warn-label on sidebar', parseRgbColor(desktopLight['--dsw-alias-state-warn-label']), lightSidebar, 4.5);
  assertPair('light warn-label on warn-tertiary', parseRgbColor(desktopLight['--dsw-alias-state-warn-label']), lightWarnTint, 4.5);
  assertPair('light business-primary on base', parseRgbColor(desktopLight['--dsw-alias-state-business-primary']), lightBase, 4.5);
  assertPair('light business-primary on sidebar', parseRgbColor(desktopLight['--dsw-alias-state-business-primary']), lightSidebar, 4.5);
  assertPair('light avatar fg on business-primary', parseRgbColor(desktopLight['--dsw-alias-label-primary-foreground']), parseRgbColor(desktopLight['--dsw-alias-state-business-primary']), 4.5);
  assertPair('light success-primary on base', lightSuccess, lightBase, 4.5);
  assertPair('light success-text on 14% tint', parseRgbColor(desktopLight['--dsw-alias-state-success-text']), lightSuccessTint, 4.5);

  // Light mode non-text borders & status indicators (>= 3.0:1)
  const lightBorderControl = parseRgbColor(desktopLight['--dsw-alias-border-control']);
  assertPair('light border-control on base', lightBorderControl, lightBase, 3.0);
  assertPair('light border-control on sidebar', lightBorderControl, lightSidebar, 3.0);
  assertPair('light warn-primary on base', parseRgbColor(desktopLight['--dsw-alias-state-warn-primary']), lightBase, 3.0);
  assertPair('light warn-primary on sidebar', parseRgbColor(desktopLight['--dsw-alias-state-warn-primary']), lightSidebar, 3.0);
  assertPair('light success-primary indicator on base', lightSuccess, lightBase, 3.0);

  // Dark mode text pairs (>= 4.5:1)
  const darkBase = parseRgbColor(desktopDark['--dsw-alias-bg-base']);
  const darkLayer1 = parseRgbColor(desktopDark['--dsw-alias-bg-layer-1']);
  const darkLayer3 = parseRgbColor(desktopDark['--dsw-alias-bg-layer-3']);
  assertPair('dark caption on base', parseRgbColor(desktopDark['--dsw-alias-label-caption']), darkBase, 4.5);
  assertPair('dark caption on layer-1', parseRgbColor(desktopDark['--dsw-alias-label-caption']), darkLayer1, 4.5);
  assertPair('dark caption on layer-3', parseRgbColor(desktopDark['--dsw-alias-label-caption']), darkLayer3, 4.5);
  assertPair('dark warn-label on base', parseRgbColor(desktopDark['--dsw-alias-state-warn-label']), darkBase, 4.5);
  assertPair('dark warn-label on layer-1', parseRgbColor(desktopDark['--dsw-alias-state-warn-label']), darkLayer1, 4.5);
  assertPair('dark business-primary on base', parseRgbColor(desktopDark['--dsw-alias-state-business-primary']), darkBase, 4.5);
  assertPair('dark avatar fg on business-primary', parseRgbColor(desktopDark['--dsw-alias-label-primary-foreground']), parseRgbColor(desktopDark['--dsw-alias-state-business-primary']), 4.5);
  assertPair('dark success-primary on base', parseRgbColor(desktopDark['--dsw-alias-state-success-primary']), darkBase, 4.5);
  assertPair('dark success-text on base', parseRgbColor(desktopDark['--dsw-alias-state-success-text']), darkBase, 4.5);

  // Dark mode non-text borders & status indicators (>= 3.0:1)
  const darkBorderControl = parseRgbColor(desktopDark['--dsw-alias-border-control']);
  assertPair('dark border-control on base', darkBorderControl, darkBase, 3.0);
  assertPair('dark border-control on layer-1', darkBorderControl, darkLayer1, 3.0);
  assertPair('dark border-control on layer-3', darkBorderControl, darkLayer3, 3.0);
  assertPair('dark warn-primary on layer-1', parseRgbColor(desktopDark['--dsw-alias-state-warn-primary']), darkLayer1, 3.0);

  // Boot screen tokens (>= 4.5:1)
  const bootLight = parseCssBlockVars(bootTokensCss, rootRe);
  const bootDark = parseCssBlockVars(bootTokensCss, darkRe);
  const lightPillOverWhite = blendOver(parseRgbColor(bootLight['--boot-under-pill']), parseRgbColor('rgb(255, 255, 255)'));
  const lightPillOverOcean = blendOver(parseRgbColor(bootLight['--boot-under-pill']), parseRgbColor('rgb(84, 128, 152)'));
  const darkPillOverOcean = blendOver(parseRgbColor(bootDark['--boot-under-pill']), parseRgbColor('rgb(4, 13, 23)'));
  assertPair('boot light under on pill (white fallback)', parseRgbColor(bootLight['--boot-under']), lightPillOverWhite, 4.5);
  assertPair('boot light under on pill (ocean)', parseRgbColor(bootLight['--boot-under']), lightPillOverOcean, 4.5);
  assertPair('boot dark under on pill (ocean)', parseRgbColor(bootDark['--boot-under']), darkPillOverOcean, 4.5);
  assertPair('boot light alert-ink on alert', parseRgbColor(bootLight['--boot-alert-ink']), parseRgbColor(bootLight['--boot-alert']), 4.5);
  assertPair('boot dark alert-ink on alert', parseRgbColor(bootDark['--boot-alert-ink']), parseRgbColor(bootDark['--boot-alert']), 4.5);

  // Interactive control border & component contracts
  assert.match(css, /\.ghost\s*\{[^}]*border:\s*1px solid var\(--dsw-alias-border-control\)/);
  assert.match(mobileAppCss, /\.ghost-btn\s*\{[^}]*border:\s*1px solid var\(--dsw-alias-border-control\)/);
  assert.doesNotMatch(mobileAppCss, /\.connect-entry-hint\s*\{[^}]*opacity:/);
  assert.match(mobileAppCss, /\.cloud-badge\s*\{[^}]*color:\s*var\(--dsw-alias-state-success-text\)/);
  assert.match(mobileAppCss, /\.avatar\s*\{[^}]*color:\s*var\(--dsw-alias-label-primary-foreground\)/);
  assert.match(whaleViewerCss, /--whale-border-control:\s*var\(--dsw-alias-border-control\)/);
  assert.match(whaleComponentsCss, /\.whale-button\[data-variant=outline\]\s*\{[^}]*border-color:\s*var\(--whale-border-control\)/);
  assert.match(whaleComponentsCss, /\.whale-input\s*\{[^}]*border:\s*1px solid var\(--whale-border-control\)/);
  assert.match(whaleComponentsCss, /\.whale-segments\s*\{[^}]*border:\s*1px solid var\(--whale-border-control\)/);
  assert.match(whaleComponentsCss, /\.whale-radio-group\[data-variant=cards\]\s*>\s*\.whale-radio-option\s*\{[^}]*border:\s*1px solid var\(--whale-border-control\)/);
  assert.match(whaleComponentsCss, /\.whale-radio-group\[data-variant=pills\]\s*>\s*\.whale-radio-option\s*\{[^}]*border:\s*1px solid var\(--whale-border-control\)/);
  assert.match(bootCss, /\.ticker-inner\s*\{[^}]*background:\s*var\(--boot-under-pill\)/);
  assert.doesNotMatch(bootCss, /\.ticker-count\s*\{[^}]*opacity:/);
  assert.doesNotMatch(bootCss, /\.ticker-open\s*\{[^}]*opacity:/);
  assert.match(bootCss, /@media\s*\(forced-colors:\s*active\)[\s\S]*?\.brand\s*\{[\s\S]*?color:\s*CanvasText/);
});

test('feedback.js exposes announce(message, options) backed by persistent polite/assertive live regions', () => {
  const liveAnnouncerSrc = fs.readFileSync(path.join(__dirname, '../shared/live-announcer.js'), 'utf8');
  const doc = createLauncherDocument();
  const win = {
    innerWidth: 1000,
    innerHeight: 700,
    addEventListener() {},
  };
  const sandbox = {
    document: doc,
    window: win,
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} },
    requestAnimationFrame: () => 1,
    setTimeout,
    clearTimeout,
    innerWidth: 1000,
    innerHeight: 700,
    module: undefined,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(`${domSrc}\n${liveAnnouncerSrc}\n${feedbackSrc}`, sandbox);

  assert.equal(typeof win.shellFeedback.announce, 'function');
  const regions = doc.querySelectorAll('.whale-live-region');
  assert.equal(regions.length, 2);
  assert.equal(regions[0].getAttribute('role'), 'status');
  assert.equal(regions[1].getAttribute('role'), 'alert');

  assert.equal(win.shellFeedback.announce('已保存设置'), true);
  assert.equal(regions[0].textContent, '已保存设置');
  assert.equal(win.shellFeedback.announce('已保存设置'), false);

  assert.equal(win.shellFeedback.announce('连接断开', { politeness: 'assertive' }), true);
  assert.equal(regions[1].textContent, '连接断开');
});
