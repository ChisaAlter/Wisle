'use strict';

const path = require('node:path');

/** @import { DshPageHelpers, QaRecorder, QaWebContents } from '../../core/page-globals' */

const PICKER_DIALOG_PATTERN = 'select workspace folder|选择工作区文件夹';

/**
 * Extract the lowercased target folder basename for both POSIX and Windows paths.
 * @param {string} workspacePath
 * @returns {string}
 */
function expectedWorkspaceFolderName(workspacePath) {
  const raw = String(workspacePath || '').trim();
  if (!raw) return '';
  if (raw.includes('\\')) {
    return path.win32.basename(path.win32.resolve(raw)).toLowerCase();
  }
  return path.basename(path.resolve(raw)).toLowerCase();
}

/**
 * @param {string} crumbName
 * @param {string} expectedFolderName
 * @returns {boolean}
 */
function crumbMatchesExpectedFolder(crumbName, expectedFolderName) {
  const clean = String(crumbName || '').trim().toLowerCase();
  if (!clean) return false;
  if (!expectedFolderName) return true;
  return clean === expectedFolderName;
}

/**
 * @typedef {{
 *   sleep: (ms: number) => Promise<void>,
 *   waitUntil: <T>(probe: () => T | Promise<T>, timeoutMs: number, intervalMs?: number, isReady?: (value: Awaited<T> | null) => unknown) => Promise<Awaited<T> | null>,
 *   pageScript: (wc: QaWebContents, body: string, args?: Record<string, unknown>) => Promise<unknown>,
 *   pageEvalHelpers: <A extends unknown[], R>(wc: QaWebContents, fn: (helpers: DshPageHelpers, ...args: A) => R, ...args: A) => Promise<Awaited<R>>,
 *   clickNamed: (wc: QaWebContents, pattern: string, rootSelector?: string) => Promise<unknown>,
 *   pressEnter: (wc: any) => Promise<void>,
 * }} WorkspaceConnectDeps
 */

/**
 * Open the path editor inside the directory picker dialog and wait for its input.
 * @param {QaWebContents} wc
 * @param {WorkspaceConnectDeps} deps
 * @param {number} timeoutMs
 * @returns {Promise<boolean>}
 */
async function ensurePathEditorOpen(wc, deps, timeoutMs) {
  const alreadyOpen = await deps.pageScript(wc, `
    const dialog = dshDialogNamed(args.dialogPattern);
    if (!dialog) return false;
    return Boolean(Array.from(dialog.querySelectorAll('input, textarea')).find(dshShown));
  `, { dialogPattern: PICKER_DIALOG_PATTERN });
  if (alreadyOpen) return true;

  await deps.pageScript(wc, `
    const dialog = dshDialogNamed(args.dialogPattern);
    if (!dialog) return false;
    const btn = Array.from(dialog.querySelectorAll('button')).find((el) =>
      dshShown(el) && !el.disabled && /edit path|编辑路径/i.test(dshLabel(el)));
    if (!btn) return false;
    btn.click();
    return true;
  `, { dialogPattern: PICKER_DIALOG_PATTERN });

  return Boolean(await deps.waitUntil(() => deps.pageScript(wc, `
    const dialog = dshDialogNamed(args.dialogPattern);
    if (!dialog) return false;
    return Boolean(Array.from(dialog.querySelectorAll('input, textarea')).find(dshShown));
  `, { dialogPattern: PICKER_DIALOG_PATTERN }), timeoutMs, 80));
}

/**
 * Submit Enter to the active path input via CDP debugger when attached, falling back to DOM keydown.
 * @param {any} wc
 * @param {WorkspaceConnectDeps} deps
 */
async function submitPathInputEnter(wc, deps) {
  await deps.pageScript(wc, `
    const dialog = dshDialogNamed(args.dialogPattern);
    const input = dialog && Array.from(dialog.querySelectorAll('input, textarea')).find(dshShown);
    if (input) input.focus();
    return Boolean(input);
  `, { dialogPattern: PICKER_DIALOG_PATTERN });

  if (wc?.debugger && typeof wc.debugger.sendCommand === 'function'
      && (typeof wc.debugger.isAttached !== 'function' || wc.debugger.isAttached())) {
    await deps.pressEnter(wc);
    return;
  }
  await deps.pageScript(wc, `
    const dialog = dshDialogNamed(args.dialogPattern);
    const input = dialog && Array.from(dialog.querySelectorAll('input, textarea')).find(dshShown);
    if (!input) return false;
    input.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true,
    }));
    return true;
  `, { dialogPattern: PICKER_DIALOG_PATTERN });
}

/**
 * Probe the current directory picker navigation state so Open is only clicked
 * after the breadcrumb actually lands on the requested workspace folder.
 * @param {QaWebContents} wc
 * @param {WorkspaceConnectDeps} deps
 * @returns {Promise<{ closed: boolean, hasInput: boolean, openEnabled: boolean, lastCrumb: string } | null>}
 */
async function probePickerLandingState(wc, deps) {
  return /** @type {Promise<{ closed: boolean, hasInput: boolean, openEnabled: boolean, lastCrumb: string } | null>} */ (
    deps.pageScript(wc, `
      const dialog = dshDialogNamed(args.dialogPattern);
      if (!dialog) return { closed: true, hasInput: false, openEnabled: false, lastCrumb: '' };
      const hasInput = Boolean(Array.from(dialog.querySelectorAll('input, textarea')).find(dshShown));
      const openBtn = Array.from(dialog.querySelectorAll('button')).find((el) =>
        dshShown(el) && /^(open|打开)$/i.test(dshLabel(el)));
      const nav = dialog.querySelector('[role="navigation"]');
      const crumbs = nav ? Array.from(nav.querySelectorAll('button')).filter(dshShown) : [];
      const lastCrumb = crumbs.length > 0 ? dshLabel(crumbs[crumbs.length - 1]) : '';
      return {
        closed: false,
        hasInput,
        openEnabled: Boolean(openBtn && !openBtn.disabled),
        lastCrumb,
      };
    `, { dialogPattern: PICKER_DIALOG_PATTERN })
  );
}

/**
 * Navigate the in-app directory picker to `workspacePath` and confirm only after
 * the breadcrumb settles on the target folder (never blindly clicking Open on Home).
 * @param {any} wc
 * @param {string} workspacePath
 * @param {WorkspaceConnectDeps} deps
 * @param {{ maxAttempts?: number, editorTimeoutMs?: number, navigateTimeoutMs?: number }} [timing]
 * @returns {Promise<{ ok: boolean, detail: string }>}
 */
async function navigatePickerToTargetAndOpen(wc, workspacePath, deps, timing = {}) {
  const maxAttempts = timing.maxAttempts ?? 3;
  const editorTimeoutMs = timing.editorTimeoutMs ?? 4_000;
  const navigateTimeoutMs = timing.navigateTimeoutMs ?? 6_000;
  const expectedFolderName = expectedWorkspaceFolderName(workspacePath);
  let lastObservedCrumb = '';

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const editorOpen = await ensurePathEditorOpen(wc, deps, editorTimeoutMs);
    if (!editorOpen) {
      return { ok: false, detail: 'path editor missing' };
    }
    const filled = await deps.pageScript(wc, `
      const dialog = dshDialogNamed(args.dialogPattern);
      if (!dialog) return false;
      const input = Array.from(dialog.querySelectorAll('input, textarea')).find(dshShown);
      if (!input) return false;
      input.focus();
      return dshSetValue(input, args.path);
    `, { dialogPattern: PICKER_DIALOG_PATTERN, path: workspacePath });
    if (!filled) {
      return { ok: false, detail: 'path editor fill failed' };
    }

    await submitPathInputEnter(wc, deps);
    const landed = await deps.waitUntil(
      () => probePickerLandingState(wc, deps),
      navigateTimeoutMs,
      120,
      (state) => Boolean(state && (state.closed || (!state.hasInput && state.openEnabled))),
    );
    if (landed?.closed) {
      return { ok: true, detail: '' };
    }
    lastObservedCrumb = landed?.lastCrumb || '';
    if (landed && !landed.hasInput && landed.openEnabled && crumbMatchesExpectedFolder(lastObservedCrumb, expectedFolderName)) {
      await deps.pageScript(wc, `
        const dialog = dshDialogNamed(args.dialogPattern);
        const btn = dialog && Array.from(dialog.querySelectorAll('button')).find((el) =>
          dshShown(el) && /^(open|打开)$/i.test(dshLabel(el)) && !el.disabled);
        if (!btn) return false;
        btn.click();
        return true;
      `, { dialogPattern: PICKER_DIALOG_PATTERN });
      return { ok: true, detail: '' };
    }
  }

  return {
    ok: false,
    detail: `picker landed on "${lastObservedCrumb || 'unknown'}" instead of "${expectedFolderName || workspacePath}"`,
  };
}

/**
 * Wait for the picker dialog to close and dismiss a stuck dialog once composer is ready.
 * @param {any} wc
 * @param {{ pressEscape?: Function }} helpers
 * @param {WorkspaceConnectDeps} deps
 * @returns {Promise<{ pickerClosed: boolean, connected: boolean }>}
 */
async function settlePickerCloseAndComposer(wc, helpers, deps) {
  let pickerClosed = Boolean(await deps.waitUntil(() => deps.pageEvalHelpers(wc, ({ dshDialogNamed }, pattern) =>
    !dshDialogNamed(pattern), PICKER_DIALOG_PATTERN), 12_000));
  const connected = Boolean(await deps.waitUntil(() => deps.pageEvalHelpers(wc, ({ dshComposerReady }) => dshComposerReady()), 15_000));
  if (connected && !pickerClosed) {
    await deps.pageEvalHelpers(wc, ({ dshDialogNamed, dshShown, dshLabel }, pattern) => {
      const dialog = dshDialogNamed(pattern);
      if (!dialog) return false;
      const close = Array.from(dialog.querySelectorAll('button')).find((el) =>
        dshShown(el) && /^(cancel|取消|close|关闭)$/i.test(dshLabel(el)));
      if (close) {
        close.click();
        return true;
      }
      return false;
    }, PICKER_DIALOG_PATTERN);
    if (typeof helpers.pressEscape === 'function') {
      for (let i = 0; i < 4; i += 1) {
        await helpers.pressEscape(wc);
        await deps.sleep(100);
      }
    }
    pickerClosed = Boolean(await deps.waitUntil(() => deps.pageEvalHelpers(wc, ({ dshDialogNamed }, pattern) =>
      !dshDialogNamed(pattern), PICKER_DIALOG_PATTERN), 5_000));
  }
  return { pickerClosed, connected };
}

/**
 * Connect the configured desktop workspace through the in-app directory picker.
 * @param {any} wc
 * @param {{ workspacePath?: string, pressEscape?: Function, maxAttempts?: number, editorTimeoutMs?: number, navigateTimeoutMs?: number }} helpers
 * @param {QaRecorder} rec
 * @param {WorkspaceConnectDeps} deps
 * @returns {Promise<boolean>}
 */
async function connectWorkspaceViaPicker(wc, helpers, rec, deps) {
  const workspacePath = helpers.workspacePath;
  rec('workspace.path', Boolean(workspacePath), workspacePath || 'missing', true);
  if (!workspacePath) {
    rec('workspace.connected', false, 'helpers.workspacePath missing');
    return false;
  }

  let clicked = await deps.clickNamed(wc, '^add workspace$|^添加工作区$');
  if (!clicked) {
    clicked = await deps.pageScript(wc, `
      const more = document.querySelector('[data-dsh-workspace-more="true"]');
      if (!(more instanceof HTMLElement) || !dshShown(more)) return false;
      more.click();
      return true;
    `);
  }
  rec('workspace.addClicked', Boolean(clicked), '', true);
  await deps.sleep(300);
  await deps.pageEvalHelpers(wc, ({ dshShown, dshLabel }) => {
    const item = /** @type {HTMLElement | undefined} */ (Array.from(document.querySelectorAll('[role="menuitem"]')).find((el) =>
      dshShown(el) && /add workspace|添加工作区/i.test(dshLabel(el))));
    if (!item) return false;
    item.click();
    return true;
  });

  const picker = await deps.waitUntil(() => deps.pageEvalHelpers(wc, ({ dshDialogNamed }, pattern) =>
    Boolean(dshDialogNamed(pattern)), PICKER_DIALOG_PATTERN), 10_000);
  rec('workspace.picker', Boolean(picker), picker ? '' : 'directory picker missing');
  if (!picker) {
    rec('workspace.connected', false, 'picker did not open');
    return false;
  }

  const navOutcome = await navigatePickerToTargetAndOpen(wc, workspacePath, deps, {
    maxAttempts: helpers.maxAttempts,
    editorTimeoutMs: helpers.editorTimeoutMs,
    navigateTimeoutMs: helpers.navigateTimeoutMs,
  });
  if (!navOutcome.ok) {
    rec('workspace.connected', false, navOutcome.detail);
    return false;
  }

  const { pickerClosed, connected } = await settlePickerCloseAndComposer(wc, helpers, deps);
  rec('workspace.pickerClosed', pickerClosed, pickerClosed ? '' : 'picker stayed open', true);
  rec(
    'workspace.connected',
    connected,
    connected ? workspacePath : 'session still locked',
  );
  return connected;
}

module.exports = { connectWorkspaceViaPicker };
