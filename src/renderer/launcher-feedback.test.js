'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { electronTestEnv, terminateChild } = require('../../scripts/lib/electron-sandbox.cjs');
const { electronBinary, prerequisiteSkip, requirePrerequisite } = require('../../scripts/lib/test-prerequisites.cjs');
const ELECTRON = electronBinary();
const electron = ELECTRON.binary;

// 子进程的 userData 由父进程创建并回收（#478）。
const tempDirs = [];
test.after(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop(), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});

async function runFixture(bootOnly = false) {
  return new Promise((resolve, reject) => {
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-feedback-'));
    tempDirs.push(fixtureDir);
    const child = spawn(electron, [path.join(__dirname, 'launcher-feedback.child.cjs'), fixtureDir], {
      env: electronTestEnv(electron, { ...process.env, ELECTRON_RUN_AS_NODE: undefined, DSHD_FEEDBACK_BOOT_ONLY: bootOnly ? '1' : '0' }), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      // kill 后等子进程真正退出（上限由 terminateChild 定）再失败，
      // test.after 回收目录时渲染进程已释放 profile（#478）。
      void terminateChild(child).then(() => reject(new Error('feedback fixture timeout')));
    }, 30000);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('exit', code => {
      clearTimeout(timer);
      if (timedOut) return;
      const line = stdout.split(/\r?\n/).find(text => text.startsWith('FEEDBACK_RESULT:'));
      if (code !== 0 || !line) return reject(new Error(`feedback fixture ${code}: ${stderr}\n${stdout}`));
      try { resolve(JSON.parse(line.slice('FEEDBACK_RESULT:'.length))); } catch (error) { reject(error); }
    });
  });
}

test('real Electron: floating results preserve layout, safe confirmation and task cancellation', { skip: prerequisiteSkip(ELECTRON) }, async (t) => {
  requirePrerequisite(t, ELECTRON);
  const result = await runFixture();
  assert.equal(result.checkCalls, result.cases.length, 'both entry points share one pending request');
  for (const item of result.cases) {
    assert.equal(item.pending.modalHidden, true, 'query loads inside existing buttons');
    assert.equal(item.pending.button.busy, 'true');
    assert.equal(item.pending.versionsBusy, 'true');
    assert.equal(item.pending.button.disabled, true);
    assert.equal(item.pending.button.spinner, true, 'the button carries its own spinner');
    assert.equal(item.pending.button.scrolling, false, 'labels that fit stay still');
    assert.equal(item.overflow.scrolling, true, 'overflow scrolls in both themes and window sizes');
    assert.equal(item.overflow.animation, 'shell-button-scroll');
    assert.equal(item.overflow.color, item.pending.button.expectedColor);
    assert.equal(item.overflow.width, item.before.button.width);
    assert.equal(item.overflow.height, item.before.button.height);
    assert.equal(item.pending.button.labelColor, item.pending.button.expectedColor, 'pending text uses the current theme foreground');
    assert.equal(item.pending.button.spinnerColor, item.pending.button.expectedColor, 'the spinner uses the current theme foreground');
    assert.equal(item.current.button.labelColor, item.current.button.expectedColor, 'completion text stays visible after the busy overlay');
    assert.match(item.pending.button.text, /^检查(中…?)?$/, 'the button names its pending step');
    assert.equal(item.pending.button.width, item.before.button.width, 'loading keeps the button width');
    assert.equal(item.pending.button.height, item.before.button.height);
    assert.equal(item.current.homeTop, item.before.homeTop);
    assert.equal(item.current.extraLines, 0);
    assert.equal(item.current.centered, true);
    assert.equal(item.current.floating, true);
    assert.equal(item.current.modalHidden, true, 'operation results do not take over confirmation');
    assert.equal(item.current.toastCount, 0, 'an up-to-date result answers on the button');
    assert.equal(item.current.button.text, '已是最新');
    assert.equal(item.current.versionsText, '已是最新');
    assert.equal(item.current.cancelVisible, false);
    assert.equal(item.current.okVisible, false);
    assert.equal(item.current.button.disabled, false);
    assert.equal(item.current.focus, 'btn-check-update', 'results do not steal focus');
    assert.equal(item.dismissed.toastCount, 0, 'passive refresh does not repeat the result');
    assert.equal(item.dismissed.focus, 'btn-check-update');
  }
  const outcome = status => result.outcomes.find(item => item.status === status);
  assert.equal(outcome('none').versionsText, '暂无更新');
  assert.equal(outcome('none').toastCount, 0);
  assert.equal(outcome('error').toastCount, 0, 'a failed check raises no popup');
  assert.equal(outcome('error').updateFail.length, 1, 'the failure is written under the check button');
  assert.match(outcome('error').updateFail[0], /^更新检查失败：/);
  assert.match(outcome('error').updateFail[0], /超时/);
  assert.equal(outcome('available').toastCount, 0, 'one actionable update pane supplies the result');
  assert.match(outcome('available').updateText, /0\.3\.4/);
  assert.equal(outcome('available').updateVisible, true);
  assert.equal(outcome('available').hiddenOnVersions, true, 'home-update stays hidden on versions tab');
  assert.equal(outcome('available').hiddenOnImport, true, 'home-update stays hidden on import tab');
  assert.equal(outcome('invalid').toastCount, 0);
  assert.match(outcome('invalid').updateFail[0], /^更新检查未完成：/);
  assert.deepEqual(outcome('available').updateFail, [], 'a new check clears the earlier failure');
  assert.deepEqual(result.confirmSafe, { title: '确认删除', focus: 'app-confirm-cancel' });
  assert.equal(result.confirmRetry, 'shell-feedback-action');
  assert.equal(result.retryCalls, 1);
  assert.deepEqual(result.confirmAfterToastEscape, { title: '确认删除', hidden: false, answer: null, toasts: 0 });
  assert.equal(result.confirmAnswer, false);
  assert.deepEqual(result.pluginFailure, { disabled: false, busy: null, body: 'fixture scan failed' });
  assert.equal(result.scan.scanText, '扫描完成');
  assert.equal(result.scan.toastCount, 0, 'the lists show what a scan found');
  assert.equal(result.scan.extraLines, 0);
  assert.match(result.settings.body, /fixture settings save failed/);
  assert.ok(result.installTabTargets.includes('btn-install-cancel'), 'confirmation does not trap a parallel task cancellation');
  assert.ok(result.installTabTargets.some(target => target.includes('shell-feedback-close')), 'pending task panel keeps its own hide control');
  assert.equal(result.installCancelCalls, 1);
  assert.equal(result.installSummaryPending, true);
  for (const terminal of [result.installTerminal, result.importTerminal]) {
    assert.equal(terminal.summaryVisible, true, 'pending dismissal retains terminal review entry');
    assert.equal(terminal.busy, 'false');
    assert.equal(terminal.cancelHidden, true);
    assert.equal(terminal.restored, true);
  }
  assert.match(result.installTerminal.failure, /fixture install failure/);
  assert.match(result.importTerminal.failure, /未完成的数据导入任务/);
  assert.match(result.importRefused.feedback, /取消被拒绝：.*fixture cancellation refused/);
  assert.equal(result.importRefused.toastCount, 0, 'the visible import pane carries the refusal');
  assert.equal(result.importRefused.retryable, true);
  assert.equal(result.importRefused.buttonBusy, 'true', 'a cancellation refusal does not finish the import');
  assert.equal(result.importCalls.length, 1);
  assert.deepEqual(result.importCancelCalls, result.importCalls, 'cancel names its actual operation');
  assert.equal(result.boot.floatingFailure, false, 'boot failure renders inside the unified bottom ticker, not a floating feedback pane');
  assert.equal(result.boot.hasFailureCard, false, 'separate mid-ocean #failure-card is removed');
  assert.equal(result.boot.errorToastCount, 0, 'boot failure spawns zero corner toasts');
  assert.deepEqual(result.boot.longFailure, result.boot.before, 'long failure copy leaves the boot brand in place');
  assert.deepEqual(result.boot.expandedFailure, result.boot.before, 'expanding failure details leaves the boot brand in place');
  assert.deepEqual(result.boot.foldedFailure, result.boot.before, 'folding the bottom error popup leaves the boot brand in place');
  assert.equal(result.boot.failurePopup.mode, 'error');
  assert.equal(result.boot.failurePopup.expanded, true);
  assert.equal(result.boot.failurePopup.belowHorizon, true, 'bottom error popup anchors below the horizon hairline');
  assert.equal(result.boot.failurePopup.belowActions, true, 'bottom error popup never overlaps action buttons');
  assert.equal(result.boot.failurePopup.anchoredBottom, true, 'bottom error popup expands upward from the bottom pill');
  assert.ok(result.boot.failurePopup.height < 160, `collapsed bottom error popup should stay compact (got ${result.boot.failurePopup.height}px)`);
  assert.ok(result.boot.failurePopup.summaryLen < 180, 'boot failure summary must stay concise');
  assert.equal(result.boot.failurePopup.detailHidden, true, 'raw stack details stay collapsed by default');
  assert.equal(result.boot.failurePopup.toggleHidden, false, 'toggle button appears when stack details exist');
  assert.equal(result.boot.expandedPopup.detailHidden, false);
  assert.equal(result.boot.expandedPopup.detailHasStack, true);
  assert.equal(result.boot.expandedPopup.belowActions, true, 'expanded diagnostic well never overlaps actions');
  assert.ok(result.boot.expandedPopup.height < 320, `expanded bottom error popup should stay bounded (got ${result.boot.expandedPopup.height}px)`);
  assert.equal(result.boot.foldedPopup.folded, true);
  assert.ok(result.boot.foldedPopup.height <= 40, `folded bottom error pill should stay compact (got ${result.boot.foldedPopup.height}px)`);
  assert.match(result.boot.foldedPopup.line, /public-url-D_dMK-yI\.js/);
  assert.equal(result.boot.foldedPopup.expandVisible, true);
  assert.deepEqual(result.boot.afterSave, result.boot.before, 'log-save feedback leaves the boot scene in place');
  assert.match(result.boot.saved.text, /^日志已保存：C:\\fixture\\boot\.log$/);
  assert.equal(result.boot.saved.toasts, 0, 'log-save confirmation renders inside bottom ticker with zero corner toasts');
  assert.doesNotMatch(result.boot.saved.ticker, /日志已保存/);
  assert.equal(result.boot.saved.logCount, 1, 'operation feedback does not alter business logs');
  assert.deepEqual(result.errors, []);
  assert.equal(result.recoveryInline.modalHidden, true, 'a failed start does not open a confirmation by itself');
  assert.equal(result.recoveryInline.toastCount, 0, 'a failed start raises no popup');
  assert.equal(result.recoveryInline.guidanceVisible, true, 'the recovery suggestion stays on the home page');
  assert.equal(result.recoveryStickyInline.modalHidden, true, 'a repeated failure does not open a confirmation either');
  assert.equal(result.recoveryPrompt.title, '插件加载失败');
  assert.match(result.recoveryPrompt.body, /dsh-tavern/);
  assert.equal(result.recoveryPrompt.focus, 'app-confirm-cancel');
  assert.equal(result.recoveryPrompt.centered, true);
  assert.equal(result.recoveryCancelled.calls, 0, 'cancel changes no plugins');
  assert.equal(result.recoveryCancelled.modalHidden, true, 'same failure refresh does not nag');
  assert.equal(result.recoveryCancelled.guidanceVisible, true, 'recovery remains reachable after cancellation');
  assert.equal(result.recoveryCancelled.lastStartAt, 'skip-completed-1');
  assert.equal(result.recoveryCancelled.recoveryAt, 'original-failure-1', 'a successful skip start is not a new plugin failure');
  assert.equal(result.recoveryPending.calls, 1, 'double clicks do not duplicate recovery');
  assert.deepEqual(result.recoveryPending.names, ['dsh-tavern']);
  assert.equal(result.recoveryPending.controlsDisabled, true);
  assert.equal(result.recoveryPending.cancelVisible || result.recoveryPending.okVisible, false);
  assert.equal(result.recoverySuccess.title, '已禁用并启动 Wisle');
  assert.equal(result.recoverySuccess.guidanceVisible, false);
  assert.equal(result.recoveryStickyRefresh.lastStartAt, 'skip-completed-2');
  assert.equal(result.recoveryStickyRefresh.recoveryAt, 'original-failure-2');
  assert.equal(result.recoveryStickyRefresh.title, '插件加载失败');
  assert.equal(result.recoveryStickyRefresh.modalHidden, false);
  assert.equal(result.recoveryStickyRefresh.calls, 1, 'a status refresh cannot commit a plugin recovery');
  assert.equal(result.recoveryStickyConfirmed.calls, result.recoveryStickyConfirmed.callsBefore + 1, 'confirming the same failed attempt after skip succeeds is not obsolete');
  assert.deepEqual(result.recoveryStickyConfirmed.names, ['dsh-tavern']);
  assert.match(result.recoveryStillSkipped.body, /仍以跳过用户插件模式启动/);
  assert.equal(result.recoveryStillSkipped.title, '插件已禁用，仍需排查', 'the operation result remains authoritative when status refresh fails');
  assert.match(result.statusReadFailure.body, /暂时无法读取桌面状态/);
  assert.equal(result.nonPluginFailure.modalHidden, true);
  assert.equal(result.nonPluginFailure.guidanceVisible, false, 'port failures never suggest disabling plugins');
  assert.equal(result.stopFailure.toastCount, 0, 'a failed close raises no popup');
  assert.equal(result.pluginRestartFailure.toastCount, 0, 'a restart that fails after a plugin change raises no popup');
  assert.match(result.pluginRestartFailure.verdict, /fixture restart failed/, 'the home diagnostics name the reason');
  assert.equal(result.pluginRestartRecovered.toastCount, 0);
  assert.equal(result.pluginRestartRecovered.boardHidden, true, 'the next successful plugin change clears the stale failure');
  assert.doesNotMatch(result.stopFailure.status, /busy|桌面端正在处理任务/, 'the status line stays short');
  assert.equal(result.stopFailure.verdict, '桌面端正在处理任务，请稍后重试。', 'diagnostics show the translated reason, not the code');
});

test('real Electron: boot controls keep async feedback in place and preserve cancellation', { skip: prerequisiteSkip(ELECTRON) }, async (t) => {
  requirePrerequisite(t, ELECTRON);
  const { boot } = await runFixture(true);
  for (const action of [boot.saveCancelled, boot.saveFailed, boot.cancelFailed, boot.cancelSucceeded, boot.openFailed, boot.openSucceeded]) {
    assert.equal(action.calls, 1, 'two gestures only dispatch one IPC call');
    assert.equal(action.pending.busy, 'true');
    assert.equal(action.pending.disabled, true);
    assert.equal(action.pending.width, action.before.width, 'loading keeps the button width');
    assert.equal(action.pending.height, action.before.height);
    assert.match(action.pending.text, /^(保存|取消|打开)(中…?)?$/, 'the button names its pending step');
    assert.equal(action.after.text, action.before.text, 'the caption returns afterwards');
    assert.deepEqual(action.geometry, boot.before);
    assert.deepEqual(action.afterGeometry, boot.before);
    assert.equal(action.after.busy, null);
  }
  assert.equal(boot.saveCancelled.after.disabled, false);
  assert.equal(boot.saveCancelled.noticeHidden, true, 'SaveDialog cancellation cannot claim a successful save');
  assert.equal(boot.saveCancelled.toasts, 0, 'SaveDialog cancellation spawns zero toasts');
  for (const action of [boot.saveFailed, boot.cancelFailed, boot.openFailed]) {
    assert.equal(action.after.disabled, false, 'failed operations allow the original retry');
    assert.equal(action.toasts, 0, 'boot action errors route into bottom ticker with zero corner toasts');
  }
  assert.equal(boot.saveFailed.dismissVisible, true, 'action error over startup failure exposes dismiss/back affordance');
  assert.match(boot.saveFailed.message, /保存日志失败：.*fixture save disconnected/);
  assert.match(boot.cancelFailed.message, /取消失败：.*fixture cancellation disconnected/);
  assert.match(boot.openFailed.message, /打开启动器失败：.*fixture launcher unavailable/);
  assert.equal(boot.cancelSucceeded.after.hidden, true, 'accepted cancellation ends the scheduled recovery');
  assert.equal(boot.openSucceeded.after.disabled, false);
  assert.equal(boot.openSucceeded.toasts, 0);
});

test('feedback.css uses theme-adaptive foregrounds on frosted feedback panes and button overlays', () => {
  const css = fs.readFileSync(path.join(__dirname, 'feedback.css'), 'utf8');
  assert.doesNotMatch(css, /--dsw-alias-toast-label/, 'frosted shell feedback panes must not paint white-only toast ink over light surfaces');
  assert.match(css, /\.shell-feedback-pane button:not\(\.primary\):not\(\.danger\) > \.shell-button-overlay\s*\{\s*color:\s*var\(--dsw-alias-state-business-primary\);/);
  assert.match(css, /\.shell-feedback-transient\.shell-feedback-paused\s*\{\s*animation-play-state:\s*paused;\s*\}/);
});

test('transient error toasts expose a close button, dismiss on document Escape without closing modals, and pause on hover/focus', () => {
  const vm = require('node:vm');
  const domSource = fs.readFileSync(path.join(__dirname, '..', 'shared', 'dom.js'), 'utf8');
  const feedbackSource = fs.readFileSync(path.join(__dirname, 'feedback.js'), 'utf8');

  class FakeClassList {
    constructor(el) { this.el = el; this.set = new Set(); }
    add(...names) { names.forEach((n) => this.set.add(n)); this.sync(); }
    remove(...names) { names.forEach((n) => this.set.delete(n)); this.sync(); }
    contains(name) { return this.set.has(name); }
    toggle(name, force) {
      const on = force === undefined ? !this.set.has(name) : Boolean(force);
      if (on) this.set.add(name); else this.set.delete(name);
      this.sync();
      return on;
    }
    sync() { this.el._className = [...this.set].join(' '); }
  }

  class FakeNode {
    constructor(tag, ns = null) {
      this.nodeType = tag === '#text' ? 3 : 1;
      this.tagName = String(tag).toUpperCase();
      this.namespaceURI = ns;
      this.children = [];
      this.parentElement = null;
      this.attrs = {};
      this.dataset = {};
      this.listeners = new Map();
      this._className = '';
      this.classList = new FakeClassList(this);
      this.style = {
        props: {},
        setProperty(name, value) { this.props[name] = String(value); },
        removeProperty(name) { delete this.props[name]; },
      };
      this.textContent = '';
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === doc.body) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    get className() { return this._className; }
    set className(val) {
      this._className = String(val || '');
      this.classList.set = new Set(this._className.split(/\s+/).filter(Boolean));
    }
    append(...nodes) { for (const n of nodes) this.appendChild(n); }
    appendChild(child) {
      if (typeof child === 'string') child = doc.createTextNode(child);
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentElement = null;
      this.children = [];
      this.append(...nodes);
    }
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    setAttribute(name, value) {
      this.attrs[name] = String(value);
      if (name === 'class') this.className = value;
    }
    getAttribute(name) { return this.attrs[name] ?? null; }
    hasAttribute(name) { return name in this.attrs; }
    addEventListener(type, fn, capture = false) {
      const key = `${type}:${Boolean(capture)}`;
      if (!this.listeners.has(key)) this.listeners.set(key, []);
      this.listeners.get(key).push(fn);
    }
    removeEventListener(type, fn, capture = false) {
      const key = `${type}:${Boolean(capture)}`;
      const list = this.listeners.get(key);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    dispatch(type, event = {}, capture = false) {
      const key = `${type}:${Boolean(capture)}`;
      const list = [...(this.listeners.get(key) || [])];
      for (const fn of list) {
        fn(event);
        if (event._immediateStopped) break;
      }
    }
    querySelectorAll(selector) {
      const out = [];
      const match = (n) => {
        if (selector.startsWith('.')) return n.classList.contains(selector.slice(1));
        return n.tagName.toLowerCase() === selector.toLowerCase();
      };
      const walk = (n) => {
        for (const c of n.children) {
          if (c.nodeType === 1) {
            if (match(c)) out.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  }

  const docListeners = new Map();
  const doc = {
    body: new FakeNode('body'),
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (ns, tag) => new FakeNode(tag, ns),
    createTextNode: (text) => { const n = new FakeNode('#text'); n.textContent = String(text); return n; },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(type, fn, capture = false) {
      const key = `${type}:${Boolean(capture)}`;
      if (!docListeners.has(key)) docListeners.set(key, []);
      docListeners.get(key).push(fn);
    },
    removeEventListener(type, fn, capture = false) {
      const key = `${type}:${Boolean(capture)}`;
      const list = docListeners.get(key);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchKeydown(key) {
      const event = {
        key,
        _stopped: false,
        _immediateStopped: false,
        _prevented: false,
        preventDefault() { this._prevented = true; },
        stopPropagation() { this._stopped = true; },
        stopImmediatePropagation() { this._stopped = true; this._immediateStopped = true; },
      };
      for (const fn of [...(docListeners.get('keydown:true') || [])]) {
        fn(event);
        if (event._immediateStopped) break;
      }
      if (!event._stopped) {
        for (const fn of [...(docListeners.get('keydown:false') || [])]) {
          fn(event);
          if (event._immediateStopped) break;
        }
      }
      return event;
    },
  };

  const timers = new Map();
  let nextTimerId = 1;
  const ctx = {
    document: doc,
    window: null,
    ResizeObserver: class { observe() {} },
    requestAnimationFrame: () => 1,
    innerHeight: 800,
    innerWidth: 1200,
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    Date,
    Math,
    Number,
    Set,
    WeakSet,
    Array,
    Object,
    String,
    Boolean,
    TypeError,
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  ctx.addEventListener = () => {};
  vm.createContext(ctx);
  vm.runInContext(domSource, ctx);
  vm.runInContext(feedbackSource, ctx);

  let modalClosedCount = 0;
  doc.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') modalClosedCount += 1;
  });

  // 1. Transient error toast must render a focusable close button.
  ctx.shellFeedback.notice({ body: '更新检查失败：请求超时', tone: 'error', holdMs: 4000 });
  const stack = doc.body.querySelector('.shell-feedback-stack');
  assert.ok(stack, 'feedback stack mounted');
  const toast = stack.querySelector('.shell-feedback-toast');
  assert.ok(toast, 'error toast mounted');
  const closeBtn = toast.querySelector('.shell-feedback-close');
  assert.ok(closeBtn, 'transient error toast exposes a close button');
  assert.equal(closeBtn.getAttribute('aria-label'), '关闭提示');
  assert.equal(timers.size, 1, 'auto-dismiss timer scheduled');

  // 2. Hover and focus pause the timer and add .shell-feedback-paused; leaving resumes.
  toast.dispatch('mouseenter', {});
  assert.equal(toast.classList.contains('shell-feedback-paused'), true);
  assert.equal(timers.size, 0, 'timer cleared while hovered');
  toast.dispatch('focusin', {});
  toast.dispatch('mouseleave', {});
  assert.equal(toast.classList.contains('shell-feedback-paused'), true, 'stays paused while focused');
  toast.dispatch('focusout', { relatedTarget: null });
  assert.equal(toast.classList.contains('shell-feedback-paused'), false, 'resumes after hover and focus leave');
  assert.equal(timers.size, 1, 'timer rescheduled after pause ends');

  // 3. Document-level Escape dismisses the toast and stops propagation so the modal stays open.
  const firstEsc = doc.dispatchKeydown('Escape');
  assert.equal(firstEsc._stopped, true);
  assert.equal(stack.querySelectorAll('.shell-feedback-toast').length, 0, 'toast dismissed on Escape');
  assert.equal(modalClosedCount, 0, 'underlying modal stayed open while toast was dismissed');

  // 4. Subsequent Escape with no mounted toasts reaches the modal listener.
  doc.dispatchKeydown('Escape');
  assert.equal(modalClosedCount, 1, 'Escape reaches modal once no toasts remain');

  // 5. Verbose / stack-trace error toasts summarize into concise copy + collapsible detail well and pause while expanded.
  const rawStack = 'TypeError: Cannot read properties of undefined\n    at foo (a.js:1:1)\n    at bar (b.js:2:2)\n    at baz (c.js:3:3)';
  ctx.shellFeedback.notice({ body: rawStack, tone: 'error', holdMs: 5000 });
  const verboseToast = stack.querySelector('.shell-feedback-toast');
  assert.ok(verboseToast, 'verbose error toast mounted');
  assert.equal(verboseToast.querySelector('.shell-feedback-text').textContent, 'TypeError: Cannot read properties of undefined');
  const detailPre = verboseToast.querySelector('.shell-feedback-detail');
  assert.ok(detailPre, 'collapsible detail <pre> rendered');
  assert.equal(detailPre.hidden, true, 'detail starts collapsed');
  assert.match(detailPre.textContent, /at foo \(a\.js:1:1\)/);
  const toggleBtn = verboseToast.querySelector('.shell-feedback-detail-btn');
  assert.ok(toggleBtn, 'details toggle button rendered');
  toggleBtn.dispatch('click', {});
  assert.equal(detailPre.hidden, false, 'clicking details expands <pre>');
  assert.equal(verboseToast.classList.contains('shell-feedback-paused'), true, 'expanding details pauses auto-dismiss');
  toggleBtn.dispatch('click', {});
  assert.equal(detailPre.hidden, true, 'clicking details again collapses <pre>');
  doc.dispatchKeydown('Escape');
});
