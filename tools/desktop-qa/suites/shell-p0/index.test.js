'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const {
  SHELL_P0_STEPS,
  PERSIST_STEPS,
  RECOVERY_STEPS,
  surfacesCollapsed,
  probeShortcutToggle,
  countSessionJsonl,
  assertShellP0QaResult,
  assertPersistQaResult,
  assertRecoveryQaResult,
} = require('.');

test('shell P0 steps cover shortcuts, tray, close, and persist write', () => {
  assert.ok(SHELL_P0_STEPS.includes('shell.shortcut.settings'));
  assert.ok(SHELL_P0_STEPS.includes('shell.shortcut.surfaces'));
  assert.ok(SHELL_P0_STEPS.includes('shell.window.maximizeRestore'));
  assert.ok(SHELL_P0_STEPS.includes('shell.window.minimizeRestore'));
  assert.ok(SHELL_P0_STEPS.includes('shell.desk.closeToTray'));
  assert.ok(SHELL_P0_STEPS.includes('shell.desk.trayMarketplace'));
  assert.ok(SHELL_P0_STEPS.includes('shell.desk.closeWouldQuit'));
  assert.ok(PERSIST_STEPS.includes('persist.theme'));
  assert.ok(PERSIST_STEPS.includes('persist.sessions'));
  assert.ok(PERSIST_STEPS.includes('persist.model'));
  assert.ok(PERSIST_STEPS.includes('persist.wallpaper'));
  assert.ok(RECOVERY_STEPS.includes('recovery.crashShowsBoot'));
});

test('assertShellP0QaResult rejects omitted steps', () => {
  assert.throws(
    () => assertShellP0QaResult({ ok: true, failed: [], steps: [] }),
    /omitted/,
  );
  assert.doesNotThrow(() => assertShellP0QaResult({
    ok: true,
    failed: [],
    steps: SHELL_P0_STEPS.map((name) => ({ name, ok: true, detail: '' })),
  }));
});

test('countSessionJsonl counts session.jsonl and session.jsonl.zstd', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dshd-sess-'));
  try {
    const dir = path.join(root, 'sessions', 'ws', 'session-1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'other.jsonl'), 'no');
    fs.writeFileSync(path.join(dir, 'session.v4.20260101.backup.jsonl'), 'bak');
    assert.equal(countSessionJsonl(root), 0);
    fs.writeFileSync(path.join(dir, 'session.jsonl.zstd'), 'z');
    assert.equal(countSessionJsonl(root), 1);
    fs.writeFileSync(path.join(dir, 'session.jsonl'), 'j');
    assert.equal(countSessionJsonl(root), 2);
    const v4Dir = path.join(root, 'sessions', 'ws', 'session-v4');
    fs.mkdirSync(v4Dir, { recursive: true });
    fs.writeFileSync(path.join(v4Dir, 'session.v4.jsonl.zstd'), 'z4');
    assert.equal(countSessionJsonl(root), 3);
    fs.writeFileSync(path.join(v4Dir, 'session.v4.jsonl'), 'j4');
    assert.equal(countSessionJsonl(root), 4);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('assertPersistQaResult and assertRecoveryQaResult require their rows', () => {
  assert.throws(() => assertPersistQaResult({ ok: false, failed: ['persist.theme'], steps: [] }), /persist\.theme/);
  assert.throws(() => assertRecoveryQaResult({ ok: false, failed: ['recovery.retryRestoresUi'], steps: [] }), /recovery\.retryRestoresUi/);
  assert.doesNotThrow(() => assertPersistQaResult({
    ok: true,
    failed: [],
    steps: PERSIST_STEPS.map((name) => ({ name, ok: true, detail: '' })),
  }));
  assert.doesNotThrow(() => assertRecoveryQaResult({
    ok: true,
    failed: [],
    steps: RECOVERY_STEPS.map((name) => ({ name, ok: true, detail: '' })),
  }));
});

test('shell P0 QA is wired into the main-process smoke path', () => {
  const repoRoot = path.join(__dirname, '..', '..', '..', '..');
  const smokeDir = path.join(repoRoot, 'src', 'main', 'smoke');
  const smoke = ['index.js', 'source-qa.js']
    .map((name) => path.join(smokeDir, name))
    .filter((file) => fs.existsSync(file))
    .map((file) => fs.readFileSync(file, 'utf8'))
    .join('\n');
  assert.match(smoke, /runShellP0Qa/);
  assert.match(smoke, /DSH_QA_SHELL/);
  assert.match(smoke, /DSH_QA_PERSIST/);
  assert.match(smoke, /DSH_QA_RECOVERY/);
  const installedFull = fs.readFileSync(
    path.join(repoRoot, 'tests', 'installed-qa', 'run-installed-full.mjs'),
    'utf8',
  );
  assert.match(installedFull, /DSH_QA_PERSIST/);
  assert.match(installedFull, /assertPersistQaResult/);
  const shell = ['shortcuts.js', 'window-tray.js', 'persist.js', 'recovery.js', 'index.js']
    .map((name) => fs.readFileSync(path.join(__dirname, name), 'utf8'))
    .join('\n');
  assert.match(shell, /persist\.sessions/);
  assert.match(shell, /persist\.model/);
  assert.match(shell, /persist\.wallpaper/);
  assert.match(shell, /session\.jsonl/);
  assert.match(shell, /session\.jsonl\.zstd/);
  assert.match(shell, /data-dsh-wallpaper/);
  assert.match(installedFull, /countSessionJsonl/);
  assert.match(installedFull, /packedWalkerMissedZstd/);
  // The quit interception itself stays in the production entry (quitApp).
  const index = fs.readFileSync(path.join(repoRoot, 'src', 'main', 'index.js'), 'utf8');
  assert.match(index, /DSH_QA_SHELL/);
  assert.match(index, /quit intercepted/);
});

test('surfacesCollapsed requires data-rightbar-collapsed and [data-rightbar-col] width to agree (contradiction or missing col returns null)', async () => {
  let rightbarCollapsed = true;
  let rightbarWidth = 0;
  let includeRightbar = true;
  const frameEl = {
    hasAttribute: (name) => name === 'data-surfaces-collapsed' || (name === 'data-rightbar-collapsed' && rightbarCollapsed),
    getAttribute: (name) => (name === 'data-surfaces-collapsed' ? 'true' : null),
  };
  const rightbarEl = {
    getBoundingClientRect: () => ({ width: rightbarWidth }),
  };
  const wc = {
    async executeJavaScript(script) {
      return vm.runInNewContext(script, {
        document: {
          querySelector: (sel) => {
            if (sel.includes('[data-dsh-frame]')) return frameEl;
            if (sel === '[data-rightbar-col]') return includeRightbar ? rightbarEl : null;
            return null;
          },
        },
        getComputedStyle: () => ({ display: 'flex', visibility: 'visible' }),
      });
    },
  };
  assert.equal(await surfacesCollapsed(wc), true, 'collapsed attr + width 0 returns true');
  rightbarWidth = 360;
  assert.equal(await surfacesCollapsed(wc), null, 'collapsed attr with 360px visible rightbar must return null (contradiction)');
  rightbarCollapsed = false;
  assert.equal(await surfacesCollapsed(wc), false, 'expanded attr + width 360 returns false even while retired data-surfaces-collapsed stays true');
  rightbarWidth = 0;
  assert.equal(await surfacesCollapsed(wc), null, 'expanded attr with zero-width rightbar must return null (contradiction)');
  includeRightbar = false;
  rightbarCollapsed = true;
  assert.equal(await surfacesCollapsed(wc), null, 'missing [data-rightbar-col] must return null instead of reporting collapsed');
});

test('probeShortcutToggle gates sendInputEvent on focus/dialog preconditions and uses native sendInputEvent when ready', async () => {
  const sent = [];
  let state = true;
  const makeWin = (focused) => ({
    isDestroyed: () => false,
    isMinimized: () => false,
    show() {},
    moveTop() {},
    focus() {},
    isFocused: () => focused,
  });
  const makeWc = (dialogOpen, hasFrame) => ({
    isDestroyed: () => false,
    focus() {},
    focusedFrame: hasFrame ? {} : null,
    debugger: { isAttached: () => false },
    sendInputEvent(ev) {
      sent.push(ev);
      if (ev.type === 'keyDown') state = !state;
    },
    async executeJavaScript() {
      return dialogOpen;
    },
  });

  const blocked = await probeShortcutToggle(makeWin(false), makeWc(false, true), async () => {}, {
    label: 'Collapsed',
    chord: { key: '\\', code: 'Backslash', vk: 220 },
    read: async () => state,
    focusTimeoutMs: 50,
  });
  assert.equal(blocked.ok, false);
  assert.match(blocked.detail, /focus precondition failed/);
  assert.equal(sent.length, 0, 'must not dispatch shortcut keys when window focus precondition fails');

  const okRes = await probeShortcutToggle(makeWin(true), makeWc(false, true), async () => {}, {
    label: 'Collapsed',
    chord: { key: '\\', code: 'Backslash', vk: 220 },
    read: async () => state,
    focusTimeoutMs: 100,
  });
  assert.equal(okRes.ok, true, okRes.detail);
  assert.equal(sent.length, 4, 'must dispatch toggle + restore keyDown/keyUp via native sendInputEvent');
  assert.equal(sent[0].keyCode, '\\');
  assert.equal(state, true, 'must restore initial state after verifying flip');
});

test('run-shell-p0-qa seeds sessions, model, and wallpaper via DSH_QA before persist verification', () => {
  const runner = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'scripts', 'run-shell-p0-qa.mjs'), 'utf8');
  const qaIndex = runner.indexOf("DSH_QA: '1'");
  const shellIndex = runner.indexOf("DSH_QA_SHELL: '1'");
  const persistIndex = runner.indexOf("DSH_QA_PERSIST: '1'");
  assert.ok(
    qaIndex >= 0 && shellIndex > qaIndex && persistIndex > shellIndex,
    'run-shell-p0-qa must execute DSH_QA=1 before DSH_QA_SHELL=1 and DSH_QA_PERSIST=1',
  );
  assert.match(runner, /assertReleaseQaResult/);
  assert.match(runner, /rmSync\(qaDirs\.resultPath, \{ force: true \}\)/);
});
