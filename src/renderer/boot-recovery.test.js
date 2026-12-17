'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {
  skipStartingCopy,
  startupErrorLabel,
  retryActionLabel,
  downloadLogLabel,
  openLauncherLabel,
  showLauncherBridge,
  isImportantBootLog,
} = require('./boot-recovery');

test('skip starting copy matches the spec', () => {
  assert.deepEqual(skipStartingCopy(), {
    status: '安全模式启动中',
    hint: '已跳过第三方插件启动。',
  });
});

test('recovery-fail label is 桌面端启动失败 and retry stays 重试', () => {
  assert.equal(startupErrorLabel(), '桌面端启动失败');
  assert.equal(retryActionLabel(false), '重试');
  assert.equal(retryActionLabel(true), '立即重启');
  assert.equal(downloadLogLabel(), '下载日志');
});

test('launcher bridge shows only on a settled startup failure', () => {
  assert.equal(openLauncherLabel(), '打开启动器');
  assert.equal(showLauncherBridge('error'), true);
  // Starting / ready / stopping never show the bridge — plugin-level
  // recovery lives on the launcher Recovery Board, reached from failures.
  for (const state of ['idle', 'starting', 'ready', 'stopping']) {
    assert.equal(showLauncherBridge(state), false, state);
  }
  // An error is not settled while auto-recovery is in flight; once the
  // restart has run its course (monitoring / exhausted / cancelled) the
  // bridge comes back.
  assert.equal(showLauncherBridge('error', 'scheduled'), false);
  assert.equal(showLauncherBridge('error', 'restarting'), false);
  assert.equal(showLauncherBridge('error', 'monitoring'), true);
  assert.equal(showLauncherBridge('error', 'exhausted'), true);
  assert.equal(showLauncherBridge('error', 'cancelled'), true);
});

test('boot page error actions are transient-only plus the launcher bridge', () => {
  const html = fs.readFileSync(path.join(__dirname, 'boot.html'), 'utf8');
  const actions = html.slice(html.indexOf('id="actions"'), html.indexOf('</div>', html.indexOf('id="actions"')));
  assert.match(actions, /id="retry"/);
  assert.match(actions, /id="cancel-restart"/);
  assert.match(actions, /id="open-launcher"[^>]*hidden/);
  assert.match(actions, /id="save-log"/);
  // No plugin-level recovery controls on the boot page — the Recovery Board
  // owns attribution / per-plugin disable / skip.
  assert.doesNotMatch(actions, /disable|skip|forensic/i);
});

test('boot log filter keeps plugin-tree lines', () => {
  assert.equal(isImportantBootLog('plugin tree failed to load'), true);
  assert.equal(isImportantBootLog('cannot get property "tools" without inject'), true);
  assert.equal(isImportantBootLog('cannot resolve profile bundle "ghost"'), true);
  assert.equal(isImportantBootLog('listening on 127.0.0.1'), false);
});

test('boot.html keeps the scene clean and unifies errors into the bottom ticker + log drawer', () => {
  const html = fs.readFileSync(path.join(__dirname, 'boot.html'), 'utf8');
  const ticker = html.indexOf('id="ticker"');
  const drawer = html.indexOf('id="logdrawer"');
  assert.ok(ticker > 0, 'ticker exists');
  assert.ok(drawer > ticker, 'logdrawer follows ticker');
  // No separate mid-ocean failure card; all boot errors expand from the bottom ticker.
  assert.doesNotMatch(html, /id="failure-card"/);
  const core = html.slice(html.indexOf('class="core"'), ticker);
  assert.match(core, /id="status"/);
  assert.match(core, /id="actions"/);
  assert.doesNotMatch(core, /id="failure"|id="log"|id="ticker"/);
  // Bottom ticker hosts both the compact pill and the unified upward-expanding error popup.
  const tickerHtml = html.slice(ticker, drawer);
  for (const id of ['ticker-inner', 'ticker-line', 'ticker-count', 'failure', 'failure-detail', 'failure-toggle', 'failure-copy', 'failure-open-logs', 'ticker-collapse', 'ticker-expand', 'ticker-notice']) {
    assert.match(tickerHtml, new RegExp(`id="${id}"`), id);
  }
  // The full log list lives inside the drawer only.
  assert.ok(html.indexOf('id="log"') > drawer, 'id="log" inside logdrawer');
  assert.ok(html.indexOf('id="log-close"') > drawer, 'id="log-close" inside logdrawer');
});

test('boot.js wires the log drawer toggle and never spawns corner feedback toasts', () => {
  const js = fs.readFileSync(path.join(__dirname, 'boot.js'), 'utf8');
  for (const id of ['logdrawer', 'ticker-inner', 'ticker-line', 'ticker-count', 'log-count', 'log-close']) {
    assert.match(js, new RegExp(`getElementById\\('${id}'\\)`), id);
  }
  assert.match(js, /Escape/);
  assert.doesNotMatch(js, /shellFeedback\.notice\s*\(/, 'boot.js must route errors into the unified bottom ticker instead of corner toasts');
});

test('boot.html loads recovery and shared floating feedback before boot.js', () => {
  const html = fs.readFileSync(path.join(__dirname, 'boot.html'), 'utf8');
  const recovery = html.indexOf('src="boot-recovery.js"');
  const boot = html.indexOf('src="boot.js"');
  const feedback = html.indexOf('src="feedback.js"');
  assert.ok(recovery >= 0);
  assert.ok(boot > recovery);
  assert.ok(feedback > recovery && boot > feedback);
  assert.match(html, /href="feedback\.css"/);
});

test('boot-recovery helpers return English copy when locale is en', () => {
  assert.deepEqual(skipStartingCopy('en'), {
    status: 'Safe mode starting',
    hint: 'Starting without third-party plugins.',
  });
  assert.equal(startupErrorLabel('en'), 'Desktop failed to start');
  assert.equal(retryActionLabel(false, 'en'), 'Retry');
  assert.equal(retryActionLabel(true, 'en'), 'Restart now');
  assert.equal(downloadLogLabel('en'), 'Download log');
  assert.equal(openLauncherLabel('en'), 'Open Launcher');
});

test('describeBootFailure classifies missing module, required plugins (dotted/(required)/inline), and strips stacks', () => {
  const { describeBootFailure, extractFailedPluginNames } = require('./boot-recovery');
  const mod = describeBootFailure({
    message: 'dsh: startup failed: 3 required plugins did not activate',
    detail: "Failed plugins (3):\n  web-startup (required)\n    Error [ERR_MODULE_NOT_FOUND]: Cannot find module 'C:\\\\app\\\\public-url-D_dMK-yI.js'\n    at Module._resolveFilename (node:internal/modules/cjs/loader:1:1)",
  });
  assert.match(mod.summary, /public-url-D_dMK-yI\.js/);
  assert.ok(mod.summary.length < 160);
  assert.match(mod.detail, /ERR_MODULE_NOT_FOUND/);

  assert.deepEqual(
    extractFailedPluginNames('Failed plugins (2):\n  foo.bar (required)\n  web-startup\n    Package: x'),
    ['foo.bar', 'web-startup'],
  );
  assert.deepEqual(
    extractFailedPluginNames('dsh: startup failed: 2 required plugins did not activate (web-startup, foo.bar) — boom'),
    ['web-startup', 'foo.bar'],
  );
  const plug = describeBootFailure({
    message: 'dsh: startup failed: 2 required plugins did not activate (web-startup, foo.bar) — boom',
  });
  assert.match(plug.summary, /web-startup, foo\.bar/);
});

