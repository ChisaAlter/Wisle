'use strict';

const { waitUntil, pageEval, pageEvalHelpers, pageScript } = require('../../core');
const {
  gitHeadSubject,
  gitPorcelain,
  dirtyQaNote,
  typeIntoDialogTextarea,
  typeIntoComposer,
  clickNamed,
} = require('./workspace');
const { probeGitCommitMenu } = require('./titlebar-terminal');
/** @import { QaRecorder, ReleaseUiWalkHelpers } from '../../core/page-globals' */

/** @param {Electron.WebContents} wc @param {string} kind */
async function openRightTab(wc, kind) {
  const guide = await pageEvalHelpers(wc, ({ dshShown }) => {
    const panel = document.querySelector('[data-sidebar-right-panel][data-sidebar-right-open]');
    if (!panel) return false;
    const existing = panel.querySelector('[data-sidebar-right-guide]');
    if (existing && dshShown(existing)) return true;
    const add = /** @type {HTMLButtonElement | undefined} */ (Array.from(panel.querySelectorAll('[data-dockkit-add-tab]'))
      .find((el) => dshShown(el) && !(/** @type {HTMLButtonElement} */ (el)).disabled));
    if (!add) return false;
    add.click();
    return true;
  });
  if (!guide) return false;
  const entry = await waitUntil(() => pageEvalHelpers(wc, ({ dshShown }, wanted) => {
    const panel = document.querySelector('[data-sidebar-right-panel][data-sidebar-right-open]');
    const node = panel && panel.querySelector(`[data-sidebar-right-guide-entry="${wanted}"]`);
    if (!node || !dshShown(node)) return false;
    const trigger = /** @type {HTMLButtonElement | null} */ (node.matches('button') ? node : node.querySelector('button'));
    if (!trigger || trigger.disabled) return false;
    trigger.click();
    return true;
  }, kind), 5_000);
  return Boolean(entry);
}

/** @param {Electron.WebContents} wc @param {{ search?: boolean } | null} filesSnap @param {QaRecorder} rec */
async function walkFilesMention(wc, filesSnap, rec) {
  const mention = filesSnap
    ? await waitUntil(() => pageEvalHelpers(wc, ({ dshFind }) => {
      const panel = document.querySelector('[data-files-panel]');
      return Boolean(panel && dshFind('mention in composer|引用到输入框|add reference|引用到对话|引用到会话', panel));
    }), 10_000)
    : null;
  rec('files.mentionVisible', Boolean(mention), mention ? 'visible' : 'mention control missing');
  if (!mention) {
    rec('files.mentionAppended', false, 'mention control missing');
    return;
  }
  await typeIntoComposer(wc, '');
  const clicked = await pageEvalHelpers(wc, ({ dshShown, dshLabel, dshFind }) => {
    const panel = document.querySelector('[data-files-panel]');
    if (!panel) return false;
    const row = Array.from(panel.querySelectorAll('li')).find((el) =>
      dshShown(el) && /note\.md/i.test(el.querySelector('span')?.textContent || dshLabel(el)));
    const btn = row && dshFind('mention in composer|引用到输入框|add reference|引用到对话|引用到会话', row);
    if (!btn || btn.disabled) return false;
    btn.click();
    return true;
  });
  const draft = (clicked
    ? await waitUntil(() => pageEvalHelpers(wc, ({ dshComposerText }) => {
      const value = dshComposerText();
      return /\[note\.md\]\(note\.md\)/.test(value) ? value : null;
    }), 8_000)
    : null) || await pageEvalHelpers(wc, ({ dshComposerText }) => dshComposerText());
  rec(
    'files.mentionAppended',
    Boolean(clicked) && /\[note\.md\]\(note\.md\)/.test(String(draft || '')),
    draft || (clicked ? 'composer draft missing markdown link' : 'note.md mention click missed'),
  );
}

/** @param {Electron.WebContents} wc @param {boolean} filesOpened @param {QaRecorder} rec */
async function probeAndRecordFilesPanel(wc, filesOpened, rec) {
  const files = await waitUntil(() => pageEvalHelpers(wc, ({ dshShown, dshFind }) => {
    const panel = /** @type {HTMLElement | null} */ (document.querySelector('[data-files-panel]'));
    if (!panel || !dshShown(panel)) return null;
    const text = panel.innerText || '';
    const readme = /README\.md/i.test(text);
    const note = /note\.md/i.test(text);
    if (!readme && !note) return null;
    return {
      search: Boolean(dshFind('search files|搜索文件', panel)),
      readme,
      note,
      text: text.slice(0, 160),
    };
  }), 20_000, 200, (state) => state?.search && state?.readme && state?.note);
  const filesSnap = files || await pageEvalHelpers(wc, ({ dshFind }) => {
    const panel = /** @type {HTMLElement | null} */ (document.querySelector('[data-files-panel]'));
    if (!panel) return null;
    const text = panel.innerText || '';
    return {
      search: Boolean(dshFind('search files|搜索文件', panel)),
      readme: /README\.md/i.test(text),
      note: /note\.md/i.test(text),
      text: text.slice(0, 160),
    };
  });
  rec('files.panel', Boolean(filesOpened && filesSnap), filesSnap ? '' : 'native Files tab missing');
  const tabClose = await pageEvalHelpers(wc, ({ dshShown, dshLabel }) => {
    const panel = document.querySelector('[data-sidebar-right-panel][data-sidebar-right-open]');
    const tab = panel && Array.from(panel.querySelectorAll('[data-dockkit-tab]'))
      .find((el) => dshShown(el) && /files|文件/i.test(dshLabel(el)));
    if (!tab) return null;
    const close = tab.querySelector('[data-dockkit-tab-close]');
    if (!close) return null;
    const tabBox = tab.getBoundingClientRect();
    const closeBox = close.getBoundingClientRect();
    return {
      closeRight: closeBox.left >= tabBox.left + tabBox.width / 2,
      labelLeft: Math.round(tabBox.left),
      closeLeft: Math.round(closeBox.left),
    };
  });
  rec(
    'files.tabCloseRight',
    Boolean(tabClose?.closeRight),
    tabClose ? `label=${tabClose.labelLeft} close=${tabClose.closeLeft}` : 'tab close control missing',
  );
  rec('files.search', Boolean(filesSnap?.search), '');
  rec('files.readme', Boolean(filesSnap?.readme), filesSnap?.readme ? '' : (filesSnap?.text || 'README.md not listed'));
  rec('files.note', Boolean(filesSnap?.note), filesSnap?.note ? '' : (filesSnap?.text || 'note.md not listed'));
  return filesSnap;
}

/** @param {Electron.WebContents} wc @param {ReleaseUiWalkHelpers} helpers @param {QaRecorder} rec */
async function walkRightbarAndFiles(wc, helpers, rec) {
  const rightbarOpen = await pageEval(wc, () => Boolean(
    document.querySelector('[data-sidebar-right-panel][data-sidebar-right-open]')));
  if (!rightbarOpen) {
    await helpers.clickTitlebarButton(wc, helpers.surfacesPattern);
  }
  const rightbar = await waitUntil(() => pageEvalHelpers(wc, ({ dshShown }) => {
    const panel = document.querySelector('[data-sidebar-right-panel][data-sidebar-right-open]');
    return panel && dshShown(panel) && panel.getBoundingClientRect().width > 8;
  }), 10_000);
  rec('rightbar.open', Boolean(rightbar), rightbar ? '' : 'native right Sidebar stayed collapsed');
  const legacy = await pageEval(wc, () => {
    const frame = document.querySelector('[data-surfaces-collapsed]');
    const column = frame && Array.from(frame.children).find((el) =>
      /surfacesCol/.test(el.className || ''));
    return {
      collapsed: Boolean(frame),
      width: column ? column.getBoundingClientRect().width : null,
      occupied: Boolean(document.querySelector('[data-surfaces-tab], [data-surfaces-empty]')),
    };
  });
  rec(
    'rightbar.legacyDormant',
    Boolean(legacy?.collapsed && (legacy.width === null || legacy.width <= 1) && !legacy.occupied),
    `legacy width=${legacy?.width ?? 'missing'} occupied=${legacy?.occupied}`,
  );
  const filesOpened = await openRightTab(wc, 'files');
  const filesSnap = await probeAndRecordFilesPanel(wc, filesOpened, rec);
  await walkFilesMention(wc, filesSnap, rec);
  return filesSnap;
}

/** @param {Electron.WebContents} wc @param {ReleaseUiWalkHelpers} helpers @param {() => Promise<void>} dismiss @param {() => Promise<void>} dismissMenu @param {QaRecorder} rec */
async function walkGitCommit(wc, helpers, dismiss, dismissMenu, rec) {
  await dismiss();
  dirtyQaNote(helpers.workspacePath);
  await waitUntil(() => gitPorcelain(helpers.workspacePath) || null, 8_000);
  const beforeSubject = gitHeadSubject(helpers.workspacePath);
  let commitDialog = null;
  for (let attempt = 0; attempt < 5 && !commitDialog; attempt += 1) {
    await helpers.clickTitlebarButton(wc, 'git actions|git 操作');
    await probeGitCommitMenu(wc, 3_000, true);
    commitDialog = await waitUntil(() => pageEvalHelpers(wc, ({ dshDialogNamed, dshShown, dshFind }) => {
      const dialog = dshDialogNamed('commit changes|提交更改');
      if (!dialog || !dshShown(dialog)) return null;
      const note = Array.from(dialog.querySelectorAll('li')).some((el) => /note\.md/i.test(el.textContent || ''));
      if (!note) return null;
      return {
        message: Boolean(dialog.querySelector('textarea')),
        submit: Boolean(dshFind('^commit$|^提交$', dialog)),
        note,
      };
    }), 8_000, 200, (state) => state?.note && state?.message && state?.submit);
    if (!commitDialog) await dismissMenu();
  }
  rec('git.commitDialog', Boolean(commitDialog), commitDialog ? 'note.md listed' : 'commit dialog did not list note.md', true);
  const commitMessage = `qa: commit note.md ${Date.now()}`;
  if (commitDialog) {
    await pageScript(wc, `
      const dialog = dshDialogNamed('commit changes|提交更改');
      if (!dialog) return false;
      const edit = dshFind('^edit$|^编辑$', dialog);
      if (edit && !edit.disabled) edit.click();
      Array.from(dialog.querySelectorAll('input[type="checkbox"]')).forEach((input) => {
        const label = input.getAttribute('aria-label') || '';
        if (/^files$|^文件$/i.test(label)) return;
        const want = /note\\.md$/i.test(label);
        if (want !== input.checked) input.click();
      });
      return Boolean(dialog.querySelector('textarea'));
    `, {});
    await typeIntoDialogTextarea(wc, 'commit changes|提交更改', commitMessage);
    await clickNamed(wc, '^commit$|^提交$', '[role="dialog"]');
  }
  const committed = await waitUntil(() => {
    const subject = gitHeadSubject(helpers.workspacePath);
    return subject && subject !== beforeSubject ? subject : null;
  }, 20_000);
  rec('git.commit', Boolean(committed), committed || `HEAD still ${beforeSubject || 'empty'}`);
  await dismiss();
}

/** @param {Electron.WebContents} wc @param {QaRecorder} rec */
async function walkBrowserAndTerminalTabs(wc, rec) {
  const browserOpened = await openRightTab(wc, 'browser');
  const browser = await waitUntil(() => pageEvalHelpers(wc, ({ dshShown, dshFind }) => {
    const panel = document.querySelector('[data-preview-panel]');
    if (!panel || !dshShown(panel)) return null;
    const unavailable = panel.querySelector('[data-preview-unavailable]');
    const toolbar = panel.querySelector('[data-preview-toolbar]');
    const url = Boolean(dshFind('search or enter url|搜索或输入 url', panel) || panel.querySelector('input'));
    return {
      unavailable: Boolean(unavailable && dshShown(unavailable)),
      toolbar: Boolean(toolbar && dshShown(toolbar)),
      url,
    };
  }), 10_000, 200, (state) => state?.unavailable || state?.url || state?.toolbar);
  const browserDiagnostic = !browser ? await pageEvalHelpers(wc, ({ dshLabel }) => {
    const panel = document.querySelector('[data-sidebar-right-panel][data-sidebar-right-open]');
    return {
      guide: Array.from(panel?.querySelectorAll('[data-sidebar-right-guide-entry]') || [])
        .map((el) => el.getAttribute('data-sidebar-right-guide-entry')),
      tabs: Array.from(panel?.querySelectorAll('[data-dockkit-tab]') || [])
        .map((el) => dshLabel(el).slice(0, 35)),
    };
  }) : null;
  rec(
    'browser.panel',
    Boolean(browserOpened && browser && !browser.unavailable),
    browser?.unavailable ? 'preview unavailable' : `open=${browserOpened} ${JSON.stringify(browserDiagnostic || {})}`,
  );
  rec('browser.url', Boolean(browser?.url || browser?.toolbar), '');

  const terminalOpened = await openRightTab(wc, 'terminal');
  const termSurface = await waitUntil(() => pageEvalHelpers(wc, ({ dshShown }) => {
    const root = document.querySelector('[data-sidebar-terminal]');
    return Boolean(root && dshShown(root) && root.getBoundingClientRect().height > 8);
  }), 10_000);
  rec('terminal.surface', Boolean(terminalOpened && termSurface), `open=${terminalOpened} body=${Boolean(termSurface)}`);
}

/** @param {Electron.WebContents} wc @param {{ search?: boolean } | null} filesSnap @param {QaRecorder} rec */
async function walkSecondaryRightTabs(wc, filesSnap, rec) {
  if (filesSnap?.search) {
    await pageEvalHelpers(wc, ({ dshFind, dshSetValue }) => {
      const panel = document.querySelector('[data-files-panel]');
      const input = panel && (dshFind('search files|搜索文件', panel) || panel.querySelector('input'));
      if (!input) return false;
      input.focus();
      return dshSetValue(input, 'note');
    });
    const filtered = await waitUntil(() => pageEval(wc, () => {
      const panel = /** @type {HTMLElement | null} */ (document.querySelector('[data-files-panel]'));
      return Boolean(panel && /note\.md/i.test(panel.innerText || ''));
    }), 8_000);
    rec('files.searchFilter', Boolean(filtered), filtered ? 'note.md' : 'filter missed note.md', true);
  }

  await openRightTab(wc, 'agents');
  const agents = await waitUntil(() => pageEvalHelpers(wc, ({ dshShown }) => {
    const panel = /** @type {HTMLElement | null} */ (document.querySelector('[data-agents-panel]'));
    if (!panel || !dshShown(panel)) return null;
    const text = panel.innerText || '';
    return { empty: /no agents yet|no subagents|还没有子代理|暂无子智能体/i.test(text) };
  }), 10_000, 200, (state) => state?.empty);
  rec('agents.panel', Boolean(agents), '');
  rec('agents.empty', Boolean(agents?.empty), agents?.empty ? '' : 'empty copy missing');

  await openRightTab(wc, 'diff');
  const diff = await waitUntil(() => pageEvalHelpers(wc, ({ dshShown }) => {
    const panel = /** @type {HTMLElement | null} */ (document.querySelector('[data-diff-panel]'));
    if (!panel || !dshShown(panel)) return null;
    const text = panel.innerText || '';
    if (/差异仅适用于|only available in Git/i.test(text)) return null;
    return { text: text.slice(0, 120) };
  }), 12_000);
  const diffSnap = diff || await pageEvalHelpers(wc, ({ dshShown }) => {
    const panel = /** @type {HTMLElement | null} */ (document.querySelector('[data-diff-panel]'));
    return panel && dshShown(panel) ? { text: (panel.innerText || '').slice(0, 120) } : null;
  });
  rec('diff.panel', Boolean(diffSnap) && !/差异仅适用于|only available in Git/i.test(diffSnap?.text || ''), diffSnap?.text || '');

  await walkBrowserAndTerminalTabs(wc, rec);
}

module.exports = {
  openRightTab,
  walkRightbarAndFiles,
  walkGitCommit,
  walkSecondaryRightTabs,
};
