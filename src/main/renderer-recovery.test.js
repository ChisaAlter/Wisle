'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const {
  UNRESPONSIVE,
  unresponsiveReason,
  isUnresponsiveReason,
  RETRY_URL,
  REVEAL_REPORT_URL,
  DISABLE_PLUGINS_URL,
  RESTART_URL,
  createReloadBudget,
  failurePageHtml,
  reasonDetail,
  attachRecovery,
} = require('./renderer-recovery');
const { SUPPORTED_LOCALES, resolveDesktopLocale } = require('./desktop-locale');
const { setActiveDesktopLocale } = require('./desktop-locale-state');
const { createRendererRecoveryHandlers } = require('./window-renderer-recovery');

function fakeContents(url = 'http://127.0.0.1:3081/') {
  const contents = new EventEmitter();
  Object.assign(contents, { url, destroyed: false, reloads: 0, loaded: [] });
  contents.getURL = () => contents.url;
  contents.isDestroyed = () => contents.destroyed;
  contents.reloadIgnoringCache = () => { contents.reloads += 1; };
  contents.loadURL = async (next) => { contents.loaded.push(next); contents.url = next; };
  return contents;
}

function attach(contents, extra = {}) {
  setActiveDesktopLocale('zh', { persist: false });
  const reasons = [];
  const recovery = attachRecovery(contents, {
    label: '桌面端主',
    report: async (why) => { reasons.push(why); return 'C:\\logs\\crash\\one.log'; },
    wait: async () => {},
    ...extra,
  });
  contents.emit('did-finish-load');
  return { ...recovery, reasons };
}

test('a crashed page reloads by itself, without asking', async () => {
  const contents = fakeContents();
  const { recover, reasons } = attach(contents);
  await recover('crashed');
  assert.deepEqual(reasons, ['crashed']);
  assert.equal(contents.reloads, 1);
  assert.deepEqual(contents.loaded, []);
});

test('reloading that keeps failing ends on a failure page inside the surface', async () => {
  const contents = fakeContents();
  const { recover } = attach(contents);
  await recover('crashed');
  await recover('crashed');
  await recover('crashed');
  assert.equal(contents.reloads, 3);
  assert.deepEqual(contents.loaded, []);
  await recover('oom');
  assert.equal(contents.reloads, 3, 'no fourth automatic reload');
  assert.equal(contents.loaded.length, 1);
  assert.match(contents.loaded[0], /^data:text\/html;charset=utf-8,/u);
  const html = decodeURIComponent(contents.loaded[0].split(',')[1]);
  assert.match(html, /桌面端主界面没有恢复/u);
  assert.match(html, /oom/u);
  assert.match(html, /C:\\logs\\crash\\one\.log/u);
  assert.ok(html.includes(`href="${RETRY_URL}"`));
});

test('the failure page is not replaced or reloaded while it is showing', async () => {
  const contents = fakeContents();
  const { recover, reasons } = attach(contents, { budget: createReloadBudget({ delaysMs: [] }) });
  await recover('crashed');
  assert.equal(contents.loaded.length, 1);
  await recover('crashed again');
  assert.equal(contents.loaded.length, 1);
  assert.equal(contents.reloads, 0);
  assert.deepEqual(reasons, ['crashed', 'crashed again'], 'every failure is still reported');
});

test('the retry link reloads the last good page and restores the reload budget', async () => {
  const contents = fakeContents('http://127.0.0.1:3081/chat');
  const { recover } = attach(contents, { budget: createReloadBudget({ delaysMs: [] }) });
  await recover('crashed');
  assert.match(contents.url, /^data:/u);
  let prevented = false;
  contents.emit('will-navigate', { preventDefault: () => { prevented = true; } }, RETRY_URL);
  assert.equal(prevented, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(contents.url, 'http://127.0.0.1:3081/chat');
  assert.equal(contents.loaded.at(-1), 'http://127.0.0.1:3081/chat');
});

test('other navigations are left to the navigation guards', () => {
  const contents = fakeContents();
  attach(contents);
  let prevented = false;
  contents.emit('will-navigate', { preventDefault: () => { prevented = true; } }, 'https://example.com/');
  assert.equal(prevented, false);
});

test('events that are not failures never trigger recovery', async () => {
  const contents = fakeContents();
  const { reasons } = attach(contents);
  contents.emit('render-process-gone', {}, { reason: 'clean-exit' });
  contents.emit('render-process-gone', {}, { reason: 'killed' });
  contents.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'http://x/', true);
  contents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'http://x/', false);
  contents.emit('did-fail-load', {}, -2, 'ERR_FAILED', 'data:text/html,x', true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(reasons, []);
  assert.equal(contents.reloads, 0);
});

test('a main-frame load failure and a crash both recover', async () => {
  const contents = fakeContents();
  const { reasons } = attach(contents);
  contents.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', 'http://127.0.0.1:3081/', true);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(reasons, ['页面加载失败（ERR_CONNECTION_REFUSED）']);
  assert.equal(contents.reloads, 1);
});

test('a hang is only reloaded when it lasts, and answering again cancels it', async () => {
  const contents = fakeContents();
  const { reasons } = attach(contents, { graceMs: 20 });
  contents.emit('unresponsive');
  contents.emit('responsive');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(reasons, []);
  assert.equal(contents.reloads, 0);

  contents.emit('unresponsive');
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(reasons, [UNRESPONSIVE]);
  assert.equal(contents.reloads, 1);
});

test('reloads back off, and the budget refills once its window has passed', () => {
  let at = 0;
  const budget = createReloadBudget({ delaysMs: [10, 20], windowMs: 1000, now: () => at });
  assert.deepEqual([budget.take(), budget.take(), budget.take()], [10, 20, null]);
  at = 1001;
  assert.equal(budget.take(), 10);
  budget.reset();
  assert.equal(budget.take(), 10);
});

test('each automatic reload waits longer than the one before', async () => {
  const contents = fakeContents();
  const waits = [];
  const { recover } = attach(contents, { wait: async (ms) => { waits.push(ms); } });
  await recover('a');
  await recover('b');
  await recover('c');
  assert.deepEqual(waits, [1000, 3000, 8000]);
});

test('the failure page escapes what it prints and long reasons keep their tail', () => {
  setActiveDesktopLocale('zh', { persist: false });
  const html = failurePageHtml({ label: '<b>', why: '<script>alert(1)</script>', reportPath: 'C:\\a&b' });
  assert.doesNotMatch(html, /<script>alert/u);
  assert.match(html, /&lt;script&gt;/u);
  assert.match(html, /C:\\a&amp;b/u);
  assert.match(html, /<html lang="zh-CN">/u);
  const long = Array.from({ length: 40 }, (_, index) => `line ${index}`).join('\n');
  const detail = reasonDetail(long);
  assert.match(detail, /^（已截断）/u);
  assert.match(detail, /line 39$/u);
  assert.doesNotMatch(detail, /line 0\b/u);
});

test('failurePageHtml emits active <html lang> and localized recovery copy across all 8 languages', () => {
  const long = Array.from({ length: 40 }, (_, index) => `line ${index}`).join('\n');
  for (const code of SUPPORTED_LOCALES) {
    const locale = resolveDesktopLocale(code);
    const html = failurePageHtml({
      label: (active) => active.messages.recoverySurfaceMain,
      why: long,
      reportPath: '/tmp/report.log',
      locale,
    });
    assert.ok(html.includes(`<html lang="${locale.id}">`), `${code}: expected lang=${locale.id}`);
    assert.ok(html.includes("content=\"default-src 'none'; style-src 'unsafe-inline'\""), `${code}: CSP preserved`);
    assert.ok(html.includes(`href="${RETRY_URL}">${locale.messages.recoveryRetry}</a>`), `${code}: retry link localized`);
    assert.ok(html.includes(locale.messages.recoveryPageTitle), `${code}: title localized`);
    assert.ok(html.includes(locale.messages.recoveryTruncated), `${code}: truncated marker localized`);
    assert.ok(isUnresponsiveReason(unresponsiveReason(locale)), `${code}: unresponsive reason recognized`);
  }
});

test('attachRecovery emits localized load-failure, process-exit, and unresponsive reasons in English', async () => {
  setActiveDesktopLocale('en', { persist: false });
  const contents = fakeContents();
  const reasons = [];
  attachRecovery(contents, {
    label: (active) => active.messages.recoverySurfaceMain,
    report: async (why) => { reasons.push(why); return undefined; },
    budget: createReloadBudget({ delaysMs: [0, 0, 0] }),
    wait: async () => {},
    graceMs: 10,
  });
  contents.emit('did-finish-load');
  contents.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', 'http://127.0.0.1:3081/', true);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reasons[0], 'Page failed to load (ERR_CONNECTION_REFUSED)');

  contents.emit('render-process-gone', {}, {});
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reasons[1], 'Renderer process exited');

  contents.emit('unresponsive');
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(reasons[2], 'Interface unresponsive');
});

test('crash recovery never raises a dialog', () => {
  for (const file of ['renderer-recovery.js', 'window.js']) {
    const source = fs.readFileSync(path.join(__dirname, file), 'utf8');
    assert.doesNotMatch(source, /showMessageBox|showErrorBox|confirmDialog|recoveryConfirm/u, file);
  }
});

test('window-renderer-recovery also never raises a dialog', () => {
  const source = fs.readFileSync(path.join(__dirname, 'window-renderer-recovery.js'), 'utf8');
  assert.doesNotMatch(source, /showMessageBox|showErrorBox|confirmDialog|recoveryConfirm/u);
});

test('desktop-locale supplies all five diagnostic report keys in en and zh', () => {
  const requiredKeys = [
    'getDiagnosticReport',
    'reportPending',
    'reportUnavailable',
    'reportShareHint',
    'reportRevealFailed',
  ];
  for (const code of ['en', 'zh-CN']) {
    const { messages } = resolveDesktopLocale(code);
    for (const key of requiredKeys) {
      assert.equal(typeof messages[key], 'string', `${code}.${key} should be a string`);
      assert.ok(messages[key].length > 0, `${code}.${key} should be non-empty`);
    }
  }
});

test('failurePageHtml renders localized copy, CSP, and all four actions in en and zh-CN', () => {
  const enLocale = resolveDesktopLocale('en');
  const enHtml = failurePageHtml({
    label: '桌面端主',
    why: 'oom',
    reportPath: '/tmp/crash.log',
    locale: enLocale,
  });
  assert.match(enHtml, /<html lang="en">/u);
  assert.ok(enHtml.includes(`content="default-src 'none'; style-src 'unsafe-inline'"`));
  assert.doesNotMatch(enHtml, /<script/iu);
  assert.match(enHtml, /Main window did not recover/u);
  assert.ok(enHtml.includes(enLocale.messages.getDiagnosticReport));
  assert.ok(enHtml.includes(enLocale.messages.restartApplication));
  assert.ok(enHtml.includes(enLocale.messages.disableThirdPartyPlugins));
  assert.ok(enHtml.includes(`href="${RETRY_URL}"`));
  assert.ok(enHtml.includes(`href="${REVEAL_REPORT_URL}"`));
  assert.ok(enHtml.includes(`href="${DISABLE_PLUGINS_URL}"`));
  assert.ok(enHtml.includes(`href="${RESTART_URL}"`));
  assert.ok(enHtml.includes('/tmp/crash.log'));

  const zhLocale = resolveDesktopLocale('zh-CN');
  const zhHtml = failurePageHtml({
    label: '启动器',
    why: 'crashed',
    reportPath: 'C:\\logs\\crash.log',
    locale: zhLocale,
  });
  assert.match(zhHtml, /<html lang="zh-CN">/u);
  assert.match(zhHtml, /启动器界面没有恢复/u);
  assert.ok(zhHtml.includes(zhLocale.messages.getDiagnosticReport));
  assert.ok(zhHtml.includes(zhLocale.messages.restartApplication));
  assert.ok(zhHtml.includes(zhLocale.messages.disableThirdPartyPlugins));
});

test('failurePageHtml detects listen EADDRINUSE and omits plugin-disable action', () => {
  const enLocale = resolveDesktopLocale('en');
  const html = failurePageHtml({
    label: '桌面端',
    why: 'Error: listen EADDRINUSE: address already in use 127.0.0.1:3080',
    reportPath: '/tmp/eaddrinuse.log',
    locale: enLocale,
  });
  assert.ok(html.includes(enLocale.messages.startupAddressInUse));
  assert.ok(!html.includes(`href="${DISABLE_PLUGINS_URL}"`));
  assert.ok(html.includes(`href="${RETRY_URL}"`));
  assert.ok(html.includes(`href="${REVEAL_REPORT_URL}"`));
  assert.ok(html.includes(`href="${RESTART_URL}"`));
});

test('failurePageHtml shows reportUnavailable and hides reveal button when reportPath is missing', () => {
  const enLocale = resolveDesktopLocale('en');
  const html = failurePageHtml({
    label: '桌面端主',
    why: 'crashed',
    reportPath: undefined,
    locale: enLocale,
  });
  assert.ok(html.includes(enLocale.messages.reportUnavailable));
  assert.ok(!html.includes(`href="${REVEAL_REPORT_URL}"`));
  assert.ok(html.includes(`href="${RETRY_URL}"`));
  assert.ok(html.includes(`href="${RESTART_URL}"`));
});

test('failurePageHtml escapes statusMessage and dynamic fields', () => {
  const html = failurePageHtml({
    label: '<img src=x>',
    why: 'err & <tag>',
    reportPath: '/tmp/a"b\'c.log',
    statusMessage: '<svg onload=alert(1)>',
    locale: resolveDesktopLocale('en'),
  });
  assert.doesNotMatch(html, /<img|<svg/u);
  assert.ok(html.includes('&lt;img src=x&gt;'));
  assert.ok(html.includes('&lt;svg onload=alert(1)&gt;'));
  assert.ok(html.includes('/tmp/a&quot;b&#39;c.log'));
});

test('dshd-recovery://reveal-report reveals the report and updates status on success and failure', async () => {
  const revealed = [];
  let shouldFail = false;
  const enLocale = resolveDesktopLocale('en');
  const contents = fakeContents();
  const { recover } = attach(contents, {
    budget: createReloadBudget({ delaysMs: [] }),
    getLocale: () => enLocale,
    revealReport: async (reportPath) => {
      revealed.push(reportPath);
      if (shouldFail) throw new Error('explorer failed');
    },
  });
  await recover('oom');

  let prevented = false;
  contents.emit('will-navigate', { preventDefault: () => { prevented = true; } }, REVEAL_REPORT_URL);
  assert.equal(prevented, true);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(revealed, ['C:\\logs\\crash\\one.log']);
  const successHtml = decodeURIComponent(contents.loaded.at(-1).split(',')[1]);
  assert.ok(successHtml.includes(enLocale.messages.reportShareHint));
  assert.ok(successHtml.includes('C:\\logs\\crash\\one.log'));

  shouldFail = true;
  prevented = false;
  contents.emit('will-navigate', { preventDefault: () => { prevented = true; } }, REVEAL_REPORT_URL);
  assert.equal(prevented, true);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  const failureHtml = decodeURIComponent(contents.loaded.at(-1).split(',')[1]);
  assert.ok(failureHtml.includes(enLocale.messages.reportRevealFailed));
  assert.ok(failureHtml.includes('C:\\logs\\crash\\one.log'));
});

test('dshd-recovery://disable-plugins and dshd-recovery://restart invoke their callbacks only on the failure page', async () => {
  const disabledContexts = [];
  let restarts = 0;
  const contents = fakeContents();
  const { recover } = attach(contents, {
    budget: createReloadBudget({ delaysMs: [] }),
    disablePluginsAndRestart: async (ctx) => { disabledContexts.push(ctx); },
    restartApp: async () => { restarts += 1; },
  });

  // Before the failure page is showing, dshd-recovery:// links must not trigger actions.
  let preventedBefore = false;
  contents.emit('will-navigate', { preventDefault: () => { preventedBefore = true; } }, DISABLE_PLUGINS_URL);
  contents.emit('will-navigate', { preventDefault: () => { preventedBefore = true; } }, RESTART_URL);
  assert.equal(preventedBefore, false);
  assert.deepEqual(disabledContexts, []);
  assert.equal(restarts, 0);

  await recover('crashed');

  let preventedDisable = false;
  contents.emit('will-navigate', { preventDefault: () => { preventedDisable = true; } }, DISABLE_PLUGINS_URL);
  assert.equal(preventedDisable, true);

  let preventedRestart = false;
  contents.emit('will-navigate', { preventDefault: () => { preventedRestart = true; } }, RESTART_URL);
  assert.equal(preventedRestart, true);

  // Unknown dshd-recovery:// paths remain unintercepted for navigation guards.
  let preventedUnknown = false;
  contents.emit('will-navigate', { preventDefault: () => { preventedUnknown = true; } }, 'dshd-recovery://unknown');
  assert.equal(preventedUnknown, false);

  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(disabledContexts, [{
    label: '桌面端主',
    why: 'crashed',
    reportPath: 'C:\\logs\\crash\\one.log',
  }]);
  assert.equal(restarts, 1);
});

test('createRendererRecoveryHandlers wires locale, revealReport, disablePluginsAndRestart, and restartApp', () => {
  const events = [];
  const saved = [];
  const handlers = createRendererRecoveryHandlers({
    loadConfig: () => ({ locale: 'en' }),
    saveConfig: (patch) => { saved.push(patch); events.push('saveConfig'); },
    showItemInFolder: (target) => { events.push(`show:${target}`); },
    existsSync: (target) => target === '/tmp/exists.log',
    relaunch: () => { events.push('relaunch'); },
    quit: () => { events.push('quit'); },
    getAppVersion: () => '0.3.17',
    now: () => Date.UTC(2026, 11, 9, 10, 0, 0),
  });

  assert.equal(handlers.getLocale().id, 'en');
  handlers.revealReport('/tmp/exists.log');
  assert.throws(() => handlers.revealReport('/tmp/missing.log'));

  handlers.disablePluginsAndRestart({ label: '桌面端主', why: 'oom' });
  assert.deepEqual(saved, [{
    pluginRecovery: {
      skipUserPlugins: true,
      reason: 'oom',
      at: '2026-12-09T10:00:00.000Z',
      appVersion: '0.3.17',
    },
  }]);

  handlers.restartApp();
  assert.deepEqual(events, [
    'show:/tmp/exists.log',
    'saveConfig',
    'relaunch',
    'quit',
    'relaunch',
    'quit',
  ]);
});
