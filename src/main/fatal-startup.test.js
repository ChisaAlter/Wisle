'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMainFailureReporter } = require('./crash-report');
const {
  DEFAULT_FATAL_STARTUP_TIMEOUT_MS,
  formatFailureSummary,
  createFatalStartupHandler,
} = require('./fatal-startup');

const tempDirs = [];
test.after(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test('DEFAULT_FATAL_STARTUP_TIMEOUT_MS is 3000 ms', () => {
  assert.equal(DEFAULT_FATAL_STARTUP_TIMEOUT_MS, 3000);
});

test('fatal startup handler logs, writes crash-*-main.log, shows dialog with report path, releases lock, and exits 1', async () => {
  const dir = tempDir('wisle-fatal-startup-');
  const events = [];
  const logs = [];
  const dialogs = [];
  const exitCodes = [];
  const report = createMainFailureReporter({
    directory: () => dir,
    isReady: () => false,
    describeApp: () => ({
      name: 'Wisle',
      version: '0.3.17',
      platform: 'win32',
      arch: 'x64',
      electron: '45.0.0',
      node: '24.0.0',
      locale: 'zh-CN',
    }),
    now: () => new Date('2026-12-09T10:00:00.000Z'),
  });

  const handleFatal = createFatalStartupHandler({
    productName: 'Wisle',
    log: (message, level) => {
      logs.push({ message, level });
      events.push('log');
    },
    report: async (err) => {
      events.push('report');
      return report(err);
    },
    isAppReady: () => true,
    isDialogSuppressed: () => false,
    showErrorDialog: async (options) => {
      events.push('dialog');
      dialogs.push(options);
    },
    releaseSingleInstanceLock: () => {
      events.push('release-lock');
    },
    exit: (code) => {
      events.push(`exit:${code}`);
      exitCodes.push(code);
    },
    timeoutMs: 2000,
  });

  const err = Object.assign(new Error('EACCES: permission denied, mkdir workspace'), { code: 'EACCES' });
  await handleFatal(err, 'whenReady');

  assert.equal(logs.length, 1);
  assert.equal(logs[0].level, 'error');
  assert.match(logs[0].message, /whenReady/);
  assert.match(logs[0].message, /permission denied/);

  const files = fs.readdirSync(dir);
  assert.equal(files.length, 1);
  assert.match(files[0], /^crash-2026-12-09T10-00-00-000Z-main\.log$/);
  const reportContent = fs.readFileSync(path.join(dir, files[0]), 'utf8');
  assert.ok(reportContent.includes('phase: startup'));
  assert.ok(reportContent.includes('permission denied'));

  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].title, 'Wisle 启动失败');
  assert.ok(dialogs[0].detail.includes('permission denied'));
  assert.ok(dialogs[0].detail.includes(files[0]));

  assert.deepEqual(exitCodes, [1]);
  assert.deepEqual(events, ['log', 'report', 'release-lock', 'dialog', 'exit:1']);
});

test('fatal startup handler suppresses dialog when QA/smoke flag is active or app is not ready', async () => {
  for (const scenario of [
    { name: 'QA suppressed', isAppReady: true, isDialogSuppressed: true },
    { name: 'app not ready', isAppReady: false, isDialogSuppressed: false },
  ]) {
    let dialogCalls = 0;
    let lockReleases = 0;
    const exitCodes = [];
    const handleFatal = createFatalStartupHandler({
      report: async () => '/tmp/crash-main.log',
      isAppReady: () => scenario.isAppReady,
      isDialogSuppressed: () => scenario.isDialogSuppressed,
      showErrorDialog: () => { dialogCalls += 1; },
      releaseSingleInstanceLock: () => { lockReleases += 1; },
      exit: (code) => exitCodes.push(code),
      timeoutMs: 1000,
    });

    await handleFatal(new Error(scenario.name), 'uncaughtException');
    assert.equal(dialogCalls, 0, scenario.name);
    assert.equal(lockReleases, 1, scenario.name);
    assert.deepEqual(exitCodes, [1], scenario.name);
  }
});

test('fatal startup handler bounds exit within timeout when crash report hangs', async () => {
  let dialogCalls = 0;
  let lockReleases = 0;
  const exitCodes = [];
  let releasePendingReport;
  const pendingReport = new Promise((resolve) => { releasePendingReport = resolve; });

  const handleFatal = createFatalStartupHandler({
    report: () => pendingReport,
    isAppReady: () => true,
    isDialogSuppressed: () => false,
    showErrorDialog: () => { dialogCalls += 1; },
    releaseSingleInstanceLock: () => { lockReleases += 1; },
    exit: (code) => exitCodes.push(code),
    timeoutMs: 40,
  });

  const started = Date.now();
  const promise = handleFatal(new Error('hung report'), 'whenReady');
  await new Promise((resolve) => setTimeout(resolve, 100));
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 1000);
  assert.equal(lockReleases, 1);
  assert.deepEqual(exitCodes, [1]);
  assert.equal(dialogCalls, 0, 'dialog must not open after timeout exit');

  // Even if the hung report later settles, exit and dialog must not fire again.
  releasePendingReport('/tmp/late-report.log');
  await promise;
  assert.equal(dialogCalls, 0);
  assert.equal(lockReleases, 1);
  assert.deepEqual(exitCodes, [1]);
});

test('fatal startup handler bounds exit within timeout when error dialog hangs', async () => {
  let lockReleases = 0;
  const exitCodes = [];
  let releasePendingDialog;
  const pendingDialog = new Promise((resolve) => { releasePendingDialog = resolve; });

  const handleFatal = createFatalStartupHandler({
    report: async () => '/tmp/crash-main.log',
    isAppReady: () => true,
    isDialogSuppressed: () => false,
    showErrorDialog: () => pendingDialog,
    releaseSingleInstanceLock: () => { lockReleases += 1; },
    exit: (code) => exitCodes.push(code),
    timeoutMs: 40,
  });

  const promise = handleFatal(new Error('hung dialog'), 'whenReady');
  await new Promise((resolve) => setTimeout(resolve, 100));

  assert.equal(lockReleases, 1);
  assert.deepEqual(exitCodes, [1]);

  releasePendingDialog();
  await promise;
  assert.equal(lockReleases, 1);
  assert.deepEqual(exitCodes, [1]);
});

test('fatal startup handler exits cleanly even when report, dialog, and lock release throw', async () => {
  const exitCodes = [];
  const handleFatal = createFatalStartupHandler({
    log: () => { throw new Error('log broken'); },
    report: async () => { throw new Error('disk full'); },
    isAppReady: () => true,
    isDialogSuppressed: () => false,
    showErrorDialog: async () => { throw new Error('no display'); },
    releaseSingleInstanceLock: () => { throw new Error('lock api failed'); },
    exit: (code) => exitCodes.push(code),
    timeoutMs: 1000,
  });

  await handleFatal(new Error('root startup failure'), 'whenReady');
  assert.deepEqual(exitCodes, [1]);
});

test('fatal startup handler latches so repeated or recursive errors exit immediately without duplicate reports or dialogs', async () => {
  let reportCalls = 0;
  let dialogCalls = 0;
  let lockReleases = 0;
  const exitCodes = [];
  let releaseFirstReport;
  const firstReport = new Promise((resolve) => { releaseFirstReport = resolve; });

  const handleFatal = createFatalStartupHandler({
    report: () => {
      reportCalls += 1;
      return firstReport;
    },
    isAppReady: () => true,
    isDialogSuppressed: () => false,
    showErrorDialog: () => { dialogCalls += 1; },
    releaseSingleInstanceLock: () => { lockReleases += 1; },
    exit: (code) => exitCodes.push(code),
    timeoutMs: 2000,
  });

  const first = handleFatal(new Error('first error'), 'whenReady');
  // Recursive/second error arrives while first teardown is still in flight.
  await handleFatal(new Error('recursive error'), 'uncaughtException');

  assert.equal(reportCalls, 1);
  assert.equal(dialogCalls, 0);
  assert.equal(lockReleases, 1);
  assert.deepEqual(exitCodes, [1]);

  releaseFirstReport('/tmp/crash-main.log');
  await first;
  assert.equal(reportCalls, 1);
  assert.equal(dialogCalls, 0);
  assert.equal(lockReleases, 1);
  assert.deepEqual(exitCodes, [1]);
});

test('formatFailureSummary caps verbose stack-trace errors for native dialogs without losing crash report details', async () => {
  const dir = tempDir('wisle-fatal-summary-');
  const dialogs = [];
  const report = createMainFailureReporter({
    directory: () => dir,
    isReady: () => false,
    describeApp: () => ({
      name: 'Wisle',
      version: '0.3.17',
      platform: 'win32',
      arch: 'x64',
      electron: '45.0.0',
      node: '24.0.0',
      locale: 'zh-CN',
    }),
    now: () => new Date('2026-12-09T10:05:00.000Z'),
  });

  const hugeError = new Error([
    'dsh: startup failed: 3 required plugins did not activate',
    'Failed plugins (3):',
    '  web-startup',
    `    failed to import: Error [ERR_MODULE_NOT_FOUND]: Cannot find module '${'a'.repeat(400)}.js'`,
    '        at finalizeResolution (node:internal/modules/esm/resolve:274:11)',
    '        at moduleResolve (node:internal/modules/esm/resolve:864:18)',
  ].join('\n'));

  const summary = formatFailureSummary(hugeError);
  assert.ok(summary.length <= 280);
  assert.equal(summary.includes('\n'), false);
  assert.doesNotMatch(summary, /at finalizeResolution/);

  const handleFatal = createFatalStartupHandler({
    productName: 'Wisle',
    report: async (err) => report(err),
    isAppReady: () => true,
    isDialogSuppressed: () => false,
    showErrorDialog: async (options) => dialogs.push(options),
    exit: () => {},
    timeoutMs: 2000,
  });

  await handleFatal(hugeError, 'whenReady');
  assert.equal(dialogs.length, 1);
  assert.doesNotMatch(dialogs[0].detail, /at finalizeResolution/);
  assert.ok(dialogs[0].detail.includes('诊断报告：'));
});
