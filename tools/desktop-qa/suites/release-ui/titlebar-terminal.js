'use strict';

const {
  ensureDesktopOverflowMenu,
  titlebarMenuOpen,
  openActiveSessionForWalk,
  probeActiveTitlebarControls,
} = require('../../../../src/main/smoke/titlebar-probe');
const { sleep, waitUntil, pageEvalHelpers } = require('../../core');
const { probeWindowControls } = require('./window-controls');
/** @import { QaWebContents, QaRecorder, ReleaseUiWalkHelpers } from '../../core/page-globals' */

/** The Git primary action varies with repository state; Commit lives in its menu. */
/** @param {QaWebContents} wc @param {number} [timeoutMs] @param {boolean} [clickItem] */
function probeGitCommitMenu(wc, timeoutMs = 5_000, clickItem = false) {
  return waitUntil(() => pageEvalHelpers(wc, ({ dshShown, dshFind }, /** @type {boolean} */ shouldClick) => {
    const menu = Array.from(document.querySelectorAll('[role="menu"]')).find((el) =>
      el.getAttribute('data-desktop-header-overflow-menu') !== 'true'
      && dshShown(el) && dshFind('^commit$|^提交$', el));
    const commit = menu && dshFind('^commit$|^提交$', menu);
    if (!commit) return null;
    if (shouldClick && !commit.disabled) commit.click();
    return { present: true, enabled: !commit.disabled && commit.getAttribute('aria-disabled') !== 'true' };
  }, clickItem), timeoutMs);
}

/** @param {Electron.WebContents} wc @param {QaRecorder} rec */
async function walkActiveTitlebarPresence(wc, rec) {
  const active = await openActiveSessionForWalk(wc);
  const { branch, git, terminal, surfaces, mode } = await probeActiveTitlebarControls(wc);
  const hint = `mode=${mode || 'missing'}${active.ok ? '' : `; active=${active.reason || active.mode}`}`;
  rec('titlebar.branch', Boolean(branch), branch ? '' : hint);
  rec('titlebar.git', Boolean(git), git ? '' : hint);
  rec('titlebar.terminal', Boolean(terminal), terminal ? '' : hint);
  rec('titlebar.surfaces', Boolean(surfaces), surfaces ? '' : hint);
}

/** @param {Electron.WebContents} wc @param {{ clickTitlebarButton: Function, terminalPattern: string }} helpers @param {QaRecorder} rec */
async function walkTerminalDrawer(wc, helpers, rec) {
  const drawerOpen = await pageEvalHelpers(wc, ({ dshShown }) => {
    const root = document.querySelector('[data-terminal-owner="drawer"]');
    return Boolean(root && dshShown(root) && root.getBoundingClientRect().height > 8);
  });
  if (!drawerOpen) await helpers.clickTitlebarButton(wc, helpers.terminalPattern);
  const drawer = await waitUntil(() => pageEvalHelpers(wc, ({ dshShown, dshFind }) => {
    const root = document.querySelector('[data-terminal-owner="drawer"]');
    return root && dshShown(root) && root.getBoundingClientRect().height >= 8
      ? { newTerminal: Boolean(dshFind('new terminal|新建终端', root)) } : null;
  }), 10_000, 200, (state) => state?.newTerminal);
  rec('terminal.drawer', Boolean(drawer), drawer ? '' : 'drawer did not open');
  rec('terminal.new', Boolean(drawer?.newTerminal), '');
  if (drawer) {
    await helpers.clickTitlebarButton(wc, helpers.terminalPattern);
    await sleep(250);
    await ensureDesktopOverflowMenu(wc, false);
  }
}

/** @param {Electron.WebContents} wc @param {{ clickTitlebarButton: Function }} helpers @param {() => Promise<void>} dismissMenu @param {QaRecorder} rec */
async function walkTitlebarMenus(wc, helpers, dismissMenu, rec) {
  await helpers.clickTitlebarButton(wc, 'switch branch|切换分支');
  const branchMenu = await waitUntil(() => titlebarMenuOpen(wc, 'switch branch|切换分支'), 5_000);
  rec('titlebar.branchMenu', Boolean(branchMenu), branchMenu ? 'opened' : 'did not open');
  await dismissMenu();
  await helpers.clickTitlebarButton(wc, 'git actions|git 操作');
  const gitMenu = await waitUntil(() => titlebarMenuOpen(wc, 'git actions|git 操作'), 5_000);
  rec('titlebar.gitMenu', Boolean(gitMenu), gitMenu ? 'opened' : 'did not open');
  const gitCommit = gitMenu ? await probeGitCommitMenu(wc) : null;
  rec(
    'titlebar.commit',
    Boolean(gitCommit?.present),
    gitCommit ? `Git menu Commit present; enabled=${gitCommit.enabled} (actual commit verified by git.commit)` : 'Git menu Commit missing',
  );
  await dismissMenu();
}

/** @param {Electron.WebContents} wc @param {ReleaseUiWalkHelpers} helpers @param {() => Promise<void>} dismissMenu @param {QaRecorder} rec */
async function walkTitlebarAndTerminal(wc, helpers, dismissMenu, rec) {
  await walkActiveTitlebarPresence(wc, rec);
  const windowControls = await probeWindowControls(wc);
  rec('titlebar.windowControls', windowControls.ok, windowControls.detail);
  await walkTitlebarMenus(wc, helpers, dismissMenu, rec);
  await walkTerminalDrawer(wc, helpers, rec);
}

module.exports = {
  probeGitCommitMenu,
  walkActiveTitlebarPresence,
  walkTerminalDrawer,
  walkTitlebarMenus,
  walkTitlebarAndTerminal,
};
