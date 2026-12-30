'use strict';

const {
  sleep,
  waitUntil,
  pageEvalHelpers,
  pageScript,
  remoteHasError,
  summarizeRemoteQaDetail,
} = require('../../core');
const { typeIntoComposer } = require('../release-ui/workspace');
const { openActiveSessionForWalk } = require('../../../../src/main/smoke/titlebar-probe');
/** @import { QaRecorder, QaWebContents, RemoteQaSnapshot } from '../../core/page-globals' */

/** Console substrings that prove the old draft crash path. */
const SESSIONS_INJECT_TRIPWIRE = /cannot get property ["']sessions["'] without inject/i;

/**
 * Wait for the selection action in the surface that owns the selection.
 * @param {QaWebContents} wc
 * @param {string} surface
 * @param {number} timeoutMs
 */
async function clickSelectionAction(wc, surface, timeoutMs) {
  return Boolean(await waitUntil(() => pageEvalHelpers(wc, ({ dshFind }, /** @type {string} */ selector) => {
    const root = document.querySelector(selector);
    const btn = root && dshFind(/^(?:add to (?:session|chat)|(?:加入|添加到)(?:会话|对话))$/i, root);
    if (!btn || btn.disabled || btn.getAttribute('aria-disabled') === 'true') return null;
    btn.click();
    return true;
  }, surface), timeoutMs));
}

/**
 * @typedef {{
 *   pressEscape: (wc: QaWebContents) => Promise<unknown>,
 *   clickTitlebarButton: (wc: QaWebContents, pattern: string) => Promise<unknown>,
 *   surfacesPattern: string,
 *   terminalPattern: string,
 *   workspacePath?: string,
 *   workspaceConnected?: boolean,
 *   probeRemote: () => Promise<RemoteQaSnapshot>,
 *   pageErrors?: string[],
 * }} ComposerQaHelpers
 */

/**
 * @param {string[] | undefined} pageErrors
 * @returns {string[]}
 */
function tripwireHits(pageErrors) {
  return (pageErrors || []).filter((line) => SESSIONS_INJECT_TRIPWIRE.test(String(line)));
}

/**
 * @param {QaWebContents} wc
 * @returns {Promise<string>}
 */
function readComposer(wc) {
  return pageEvalHelpers(wc, ({ dshComposerText }) => dshComposerText());
}

/**
 * @param {QaWebContents} wc
 * @returns {Promise<boolean>}
 */
async function clearComposer(wc) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (await typeIntoComposer(wc, '')) return true;
    await sleep(200);
  }
  return (await readComposer(wc)) === '';
}

/**
 * @param {QaWebContents} wc
 * @param {ComposerQaHelpers} helpers
 * @returns {Promise<boolean>}
 */
async function ensureSurfacesOpen(wc, helpers) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const open = await pageEvalHelpers(wc, () => {
      const frameEl = document.querySelector('[class*="frame"]');
      return Boolean(frameEl && !frameEl.hasAttribute('data-surfaces-collapsed'));
    });
    if (open) return true;
    await helpers.clickTitlebarButton(wc, helpers.surfacesPattern);
    await sleep(400);
  }
  return false;
}

/**
 * @param {QaWebContents} wc
 * @returns {Promise<boolean>}
 */
async function openFilesSurface(wc) {
  await pageScript(wc, `
    window.dispatchEvent(new CustomEvent('dshd-open-surface', { detail: { kind: 'files' } }));
    return true;
  `);
  await sleep(300);
  await pageEvalHelpers(wc, ({ dshShown, dshLabel }) => {
    const tab = Array.from(document.querySelectorAll('button')).find((el) =>
      dshShown(el) && /^(files|文件)$/i.test(dshLabel(el).trim()));
    if (tab) tab.click();
    return Boolean(tab);
  });
  const panel = await waitUntil(() => pageEvalHelpers(wc, ({ dshShown }) => {
    const el = document.querySelector('[data-files-panel]');
    return el && dshShown(el) ? true : null;
  }), 15_000);
  return Boolean(panel);
}

/**
 * @param {QaWebContents} wc
 * @param {ComposerQaHelpers} helpers
 * @returns {Promise<boolean>}
 */
async function openTerminalDrawer(wc, helpers) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const open = await pageEvalHelpers(wc, ({ dshShown }) => {
      const root = document.querySelector('[data-terminal-owner="drawer"]');
      return Boolean(root && dshShown(root) && root.getBoundingClientRect().height > 8);
    });
    if (open) break;
    await helpers.clickTitlebarButton(wc, helpers.terminalPattern);
    await sleep(500);
  }
  const drawer = await waitUntil(() => pageEvalHelpers(wc, ({ dshShown }) => {
    const root = document.querySelector('[data-terminal-owner="drawer"]');
    return root && dshShown(root) && root.getBoundingClientRect().height > 8 ? true : null;
  }), 10_000);
  if (!drawer) return false;
  const hasPane = await pageEvalHelpers(wc, () => {
    const root = document.querySelector('[data-terminal-owner="drawer"]');
    return Boolean(root && root.querySelector('[data-terminal-pane]'));
  });
  if (!hasPane) {
    await pageEvalHelpers(wc, ({ dshFind }) => {
      const root = document.querySelector('[data-terminal-owner="drawer"]');
      const btn = /** @type {HTMLButtonElement | null} */ (root && dshFind('new terminal|新建终端', root));
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    });
    await waitUntil(() => pageEvalHelpers(wc, () => {
      const root = document.querySelector('[data-terminal-owner="drawer"]');
      return root && root.querySelector('[data-terminal-pane]') ? true : null;
    }), 15_000);
  }
  return true;
}

/**
 * Drag-select text via CDP with Blink focus emulation enabled so hidden windows dispatch selection events.
 * @param {QaWebContents} wc
 * @param {{ x: number, y: number, endX: number, endY?: number }} target
 */
async function dragSelectWithFocusEmulation(wc, target) {
  if (!wc.debugger || !wc.debugger.isAttached()) return;
  const endY = target.endY ?? target.y;
  await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    .catch(() => { /* Emulation domain is optional when debugger detaches mid-run. */ });
  try {
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: target.x, y: target.y, button: 'left', clickCount: 1 });
    for (let i = 1; i <= 6; i += 1) {
      const x = target.x + ((target.endX - target.x) * i) / 6;
      const y = target.y + ((endY - target.y) * i) / 6;
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
    }
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target.endX, y: endY, button: 'left', clickCount: 1 });
  } finally {
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false })
      .catch(() => { /* Target may already be closed when restoring focus emulation. */ });
  }
}

/**
 * Drag-select across lines 1-2 of the visible FilePreview source textarea so React onSelect mounts Add to chat.
 * @param {QaWebContents} wc
 * @returns {Promise<boolean>}
 */
async function selectPreviewTextarea(wc) {
  const target = await pageEvalHelpers(wc, () => {
    const preview = Array.from(document.querySelectorAll('[data-file-preview]')).find((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 40 && r.height > 40 && !el.closest('[inert], [aria-hidden="true"]');
    });
    const ta = preview && preview.querySelector('textarea');
    if (!ta || String(ta.value || '').length <= 0) return null;
    ta.scrollIntoView({ block: 'center' });
    const box = ta.getBoundingClientRect();
    const cs = getComputedStyle(ta);
    const padLeft = Number.parseFloat(cs.paddingLeft) || 16;
    const padTop = Number.parseFloat(cs.paddingTop) || 12;
    const lineH = Number.parseFloat(cs.lineHeight) || 20;
    return {
      x: box.left + padLeft + 2,
      y: box.top + padTop + 6,
      endX: box.left + Math.max(padLeft + 40, Math.min(box.width - 8, padLeft + 240)),
      endY: box.top + padTop + lineH + 8,
    };
  });
  if (!target) return false;
  if (typeof wc.focus === 'function') wc.focus();
  await dragSelectWithFocusEmulation(wc, target);
  await wc.executeJavaScript(`(() => {
    const root = document.querySelector('[data-file-preview]');
    const ta = root && root.querySelector('textarea');
    if (!ta) return false;
    if (ta.selectionStart === ta.selectionEnd) {
      ta.focus();
      ta.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      ta.setSelectionRange(0, String(ta.value || '').length);
    }
    document.dispatchEvent(new Event('selectionchange'));
    ta.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    return true;
  })()`, true);
  return true;
}

/**
 * Snapshot FilePreview textarea selection range, focus state, and toolbar buttons for diagnostics.
 * @param {QaWebContents} wc
 * @returns {Promise<string>}
 */
async function readPreviewSelectionDiag(wc) {
  const diag = await pageEvalHelpers(wc, () => {
    const root = document.querySelector('[data-file-preview]');
    const ta = root && root.querySelector('textarea');
    const buttons = root
      ? Array.from(root.querySelectorAll('button')).map((el) => el.getAttribute('aria-label') || (el.textContent || '').trim()).slice(0, 8)
      : [];
    return {
      selStart: ta ? ta.selectionStart : null,
      selEnd: ta ? ta.selectionEnd : null,
      valueLen: ta ? String(ta.value || '').length : null,
      hasFocus: document.hasFocus(),
      activeIsTextarea: Boolean(ta && document.activeElement === ta),
      buttons,
    };
  });
  return JSON.stringify(diag);
}

/**
 * Exercise Files Mention writing a markdown link into an empty composer draft.
 * @param {QaWebContents} wc
 * @param {ComposerQaHelpers} helpers
 * @param {string[]} pageErrors
 * @param {QaRecorder} rec
 */
async function runMentionCase(wc, helpers, pageErrors, rec) {
  await ensureSurfacesOpen(wc, helpers);
  const filesOpen = await openFilesSurface(wc);
  const clearedBeforeMention = await clearComposer(wc);
  const errorsBeforeMention = pageErrors.length;
  if (filesOpen) {
    await waitUntil(() => pageEvalHelpers(wc, () => {
      const panel = /** @type {HTMLElement | null} */ (document.querySelector('[data-files-panel]'));
      return panel && /note\.md/i.test(panel.innerText || '') ? true : null;
    }), 15_000);
    const clicked = await pageEvalHelpers(wc, ({ dshShown, dshLabel, dshFind }) => {
      const panel = document.querySelector('[data-files-panel]');
      if (!panel) return false;
      const row = Array.from(panel.querySelectorAll('li')).find((el) =>
        dshShown(el) && /note\.md/i.test((el.querySelector('span') && el.querySelector('span')?.textContent) || dshLabel(el)));
      const btn = /** @type {HTMLButtonElement | null} */ ((row && dshFind('mention in composer|引用到输入框|add reference|引用到对话|引用到会话', row))
        || dshFind('mention in composer|引用到输入框|add reference|引用到对话|引用到会话', panel));
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    });
    const mentionDraft = clicked
      ? (await waitUntil(() => pageEvalHelpers(wc, ({ dshComposerText }) => {
        const value = dshComposerText();
        return /^\[note\.md\]\(note\.md\)$/.test(value.trim()) ? value : null;
      }), 5_000)) || (await readComposer(wc))
      : '';
    rec(
      'case.mention.writesMarkdown',
      Boolean(clearedBeforeMention)
        && Boolean(clicked)
        && /\[note\.md\]\(note\.md\)/.test(String(mentionDraft))
        && !/__dshd_clear_/.test(String(mentionDraft)),
      clicked
        ? `cleared=${clearedBeforeMention}; draft=${JSON.stringify(mentionDraft)}`
        : 'Mention control missing or disabled',
    );
  } else {
    rec('case.mention.writesMarkdown', false, 'files panel did not open');
  }
  const mentionTrip = tripwireHits(pageErrors.slice(errorsBeforeMention));
  rec(
    'case.mention.noSessionsCrash',
    mentionTrip.length === 0,
    mentionTrip.length ? mentionTrip.join(' | ') : 'no sessions-without-inject console error',
  );
}

/**
 * Exercise FilePreview Add to chat appending an L-range fence.
 * @param {QaWebContents} wc
 * @param {ComposerQaHelpers} helpers
 * @param {string[]} pageErrors
 * @param {QaRecorder} rec
 */
async function runPreviewCase(wc, helpers, pageErrors, rec) {
  const clearedBeforePreview = await clearComposer(wc);
  const errorsBeforePreview = pageErrors.length;
  await ensureSurfacesOpen(wc, helpers);
  await openFilesSurface(wc);
  const openedNote = await pageEvalHelpers(wc, ({ dshShown }) => {
    const panel = document.querySelector('[data-files-panel]');
    if (!panel) return false;
    const row = /** @type {HTMLElement | null} */ (panel.querySelector('[data-item-path="note.md"]'));
    if (!row || !dshShown(row)) return false;
    row.click();
    return true;
  });
  const previewReady = openedNote
    ? await waitUntil(async () => {
      await ensureSurfacesOpen(wc, helpers);
      return pageEvalHelpers(wc, ({ dshShown, dshLabel }) => {
        const tab = Array.from(document.querySelectorAll('button')).find((el) =>
          dshShown(el) && /^note\.md$/i.test(dshLabel(el).trim()));
        if (tab) tab.click();
        const root = document.querySelector('[data-file-preview]');
        if (!root || root.closest('[inert], [aria-hidden="true"]')) return null;
        const box = root.getBoundingClientRect();
        if (box.width < 40 || box.height < 40 || box.left < 0 || box.right > window.innerWidth + 1) return null;
        if (!root.querySelector('textarea')) {
          const source = Array.from(root.querySelectorAll('button')).find((el) =>
            dshShown(el) && /^(source|源码)$/i.test(dshLabel(el).trim()));
          if (source) source.click();
        }
        const ta = root.querySelector('textarea');
        return ta && String(ta.value || '').length > 0 ? { value: String(ta.value).slice(0, 80) } : null;
      });
    }, 15_000)
    : null;
  if (previewReady) {
    await selectPreviewTextarea(wc);
    await sleep(400);
    const add = await clickSelectionAction(wc, '[data-file-preview]', 5_000);
    let previewDraft = '';
    if (add) {
      previewDraft = (await waitUntil(() => pageEvalHelpers(wc, ({ dshComposerText }) => {
        const value = dshComposerText();
        return /```text[\s\S]*```/.test(value) || /note\.md:L\d+/i.test(value) ? value : null;
      }), 5_000)) || (await readComposer(wc));
    }
    const previewMissDiag = !add ? await readPreviewSelectionDiag(wc) : '';
    rec(
      'case.preview.addToChat',
      Boolean(clearedBeforePreview)
        && /L1 to L\d+ `note\.md`/.test(previewDraft)
        && /```text[\s\S]*composer official qa[\s\S]*```/.test(previewDraft)
        && !/__dshd_clear_/.test(previewDraft),
      previewDraft
        ? `cleared=${clearedBeforePreview}; draft=${JSON.stringify(previewDraft).slice(0, 240)}`
        : (add ? 'clicked but draft missing L-range/fence' : `Add to chat missing after selection; ${previewMissDiag}`),
    );
  } else {
    const diag = openedNote
      ? await pageEvalHelpers(wc, ({ dshShown, dshLabel }) => {
        const root = document.querySelector('[data-file-preview]');
        if (!root) return { root: false };
        return {
          root: true,
          shown: dshShown(root),
          textareas: root.querySelectorAll('textarea').length,
          buttons: Array.from(root.querySelectorAll('button')).map((el) => dshLabel(el)).slice(0, 8),
          tabs: Array.from(document.querySelectorAll('[data-surfaces-tabs] button')).map((el) => dshLabel(el)).slice(0, 8),
        };
      })
      : null;
    rec('case.preview.addToChat', false, openedNote ? `preview source textarea missing; preview=${JSON.stringify(diag)}` : 'could not open note.md row');
  }
  const previewTrip = tripwireHits(pageErrors.slice(errorsBeforePreview));
  rec(
    'case.preview.noSessionsCrash',
    previewTrip.length === 0,
    previewTrip.length ? previewTrip.join(' | ') : 'no sessions-without-inject console error',
  );
}

/**
 * Verify local `$` skill menu and desktop `@` path source remain absent.
 * @param {QaWebContents} wc
 * @param {() => Promise<void>} dismiss
 * @param {QaRecorder} rec
 */
async function runTriggerGuards(wc, dismiss, rec) {
  await dismiss();
  const clearedBeforeDollar = await clearComposer(wc);
  await typeIntoComposer(wc, '$fo');
  await sleep(600);
  const dollar = await pageEvalHelpers(wc, ({ dshComposerText, dshFind, dshShown, dshLabel }) => ({
    typed: dshComposerText(),
    foo: Boolean(dshFind('foo-skill')),
    // Any leftover chrome menu is irrelevant; only a local $ skill hit fails this case.
    skillHits: Array.from(document.querySelectorAll('[role="menuitem"]'))
      .filter(dshShown)
      .map((el) => dshLabel(el))
      .filter((label) => /skill|技能|foo/i.test(label))
      .slice(0, 5),
  }));
  rec(
    'case.dollar.noLocalSkillMenu',
    Boolean(clearedBeforeDollar) && dollar?.typed === '$fo' && !dollar.foo && dollar.skillHits.length === 0,
    JSON.stringify({ cleared: clearedBeforeDollar, ...dollar }),
  );

  const clearedBeforeAt = await clearComposer(wc);
  await typeIntoComposer(wc, '@');
  await sleep(800);
  const at = await pageEvalHelpers(wc, ({ dshComposerText }) => ({
    typed: dshComposerText(),
    pathRows: document.querySelectorAll('[data-source="path"]').length,
  }));
  rec(
    'case.at.noDesktopPathSource',
    Boolean(clearedBeforeAt) && at?.typed === '@' && at.pathRows === 0,
    JSON.stringify({ cleared: clearedBeforeAt, ...at }),
  );
  await clearComposer(wc);
}

/**
 * Type a marker in the terminal drawer, drag-select it, and click Add to chat.
 * @param {QaWebContents} wc
 * @param {{ x: number, y: number, endX: number, endY: number }} host
 * @param {string} marker
 * @returns {Promise<{ addChat: boolean, draft: string, reason?: string }>}
 */
async function driveTerminalSelectionAddToChat(wc, host, marker) {
  const dbg = wc.debugger;
  if (!dbg) return { addChat: false, draft: '' };
  await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: host.x, y: host.y, button: 'left', clickCount: 1 });
  await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: host.x, y: host.y, button: 'left', clickCount: 1 });
  const focused = await waitUntil(() => pageEvalHelpers(wc, () =>
    document.activeElement?.matches('[data-terminal-owner="drawer"] [data-terminal-pane] textarea'),
  ), 3_000);
  if (!focused) return { addChat: false, draft: '', reason: 'terminal input did not receive focus' };
  for (const ch of `echo ${marker}`) {
    await dbg.sendCommand('Input.dispatchKeyEvent', { type: 'char', text: ch });
  }
  await dbg.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await dbg.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await sleep(1200);
  // The number of prompt rows varies by shell and by platform.
  await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: host.x, y: host.y, button: 'left', clickCount: 1 });
  for (let i = 1; i <= 6; i += 1) {
    const x = host.x + ((host.endX - host.x) * i) / 6;
    const y = host.y + ((host.endY - host.y) * i) / 6;
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
  }
  await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: host.endX, y: host.endY, button: 'left', clickCount: 1 });
  await sleep(500);
  const addChat = await clickSelectionAction(wc, '[data-terminal-owner="drawer"]', 6_000);
  let draft = '';
  if (addChat) {
    draft = (await waitUntil(() => pageEvalHelpers(wc, ({ dshComposerText }) => {
      const value = dshComposerText();
      return /```terminal[\s\S]*```/.test(value) ? value : null;
    }), 5_000)) || (await readComposer(wc));
  }
  return { addChat, draft };
}

/**
 * Exercise Terminal selection Add to chat writing a terminal fence.
 * @param {QaWebContents} wc
 * @param {ComposerQaHelpers} helpers
 * @param {() => Promise<void>} dismiss
 * @param {string[]} pageErrors
 * @param {QaRecorder} rec
 */
async function runTerminalCase(wc, helpers, dismiss, pageErrors, rec) {
  await dismiss();
  // The blank workspace has no terminal action. Switch before clearing its draft.
  await openActiveSessionForWalk(wc);
  const clearedBeforeTerminal = await clearComposer(wc);
  const errorsBeforeTerminal = pageErrors.length;
  const drawer = await openTerminalDrawer(wc, helpers);
  if (drawer && wc.debugger && wc.debugger.isAttached()) {
    const host = await waitUntil(() => pageEvalHelpers(wc, ({ dshShown }) => {
      const root = document.querySelector('[data-terminal-owner="drawer"]');
      const pane = root && root.querySelector('[data-terminal-pane]');
      if (!pane || !dshShown(pane)) return null;
      // The pane is mounted while Ghostty loads. Clicking the empty host can
      // drop the command and leave only a shell prompt in the selection.
      if (pane.parentElement?.querySelector(':scope > [role="status"]') || !pane.querySelector('textarea:enabled')) return null;
      const target = pane.querySelector('canvas');
      // Ghostty exposes its textarea to assistive technology and marks the
      // drawing canvas aria-hidden. Verify the actual pointer target instead.
      if (!target?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return null;
      const box = target.getBoundingClientRect();
      if (box.width < 8 || box.height < 8) return null;
      if (!pane.contains(document.elementFromPoint(box.left + 3, box.top + 4))) return null;
      return {
        x: box.left + 3,
        y: box.top + 4,
        endX: box.right - 12,
        endY: box.bottom - 8,
      };
    }), 20_000);
    if (host) {
      const marker = `dshd-composer-qa-${Date.now()}`;
      const { addChat, draft, reason } = await driveTerminalSelectionAddToChat(wc, host, marker);
      const selected = /```terminal([\s\S]*?)```/.exec(draft)?.[1];
      rec(
        'case.terminal.addToChat',
        Boolean(clearedBeforeTerminal)
          && Boolean(selected?.includes(marker))
          && !/__dshd_clear_/.test(draft),
        draft
          ? `cleared=${clearedBeforeTerminal}; terminal fence=${Boolean(selected)}; marker=${Boolean(selected?.includes(marker))}`
          : reason || (addChat ? 'clicked but draft missing fence' : 'selection bar / Add to chat missing after drag-select'),
      );
    } else {
      const diag = await pageEvalHelpers(wc, ({ dshLabel }) => {
        const root = /** @type {HTMLElement | null} */ (document.querySelector('[data-terminal-owner="drawer"]'));
        if (!root) return { drawer: false };
        return {
          drawer: true,
          height: root.getBoundingClientRect().height,
          panes: root.querySelectorAll('[data-terminal-pane]').length,
          canvas: root.querySelectorAll('canvas').length,
          buttons: Array.from(root.querySelectorAll('button')).map((el) => dshLabel(el)).slice(0, 6),
          body: (root.innerText || '').slice(0, 120),
        };
      });
      rec('case.terminal.addToChat', false, `terminal pane not ready; ${JSON.stringify(diag)}`);
    }
  } else {
    rec('case.terminal.addToChat', false, drawer ? 'CDP debugger not attached' : 'terminal drawer did not open');
  }
  const terminalTrip = tripwireHits(pageErrors.slice(errorsBeforeTerminal));
  rec(
    'case.terminal.noSessionsCrash',
    terminalTrip.length === 0,
    terminalTrip.length ? terminalTrip.join(' | ') : 'no sessions-without-inject console error',
  );
}

/**
 * Build the loopback pairing URL when listening with a hash offer, preserving the pairing URL port.
 * @param {RemoteQaSnapshot | null | undefined} snap
 * @returns {string}
 */
function pairingUrlAndPort(snap) {
  if (!snap || !Array.isArray(snap.urls)) return '';
  const hit = /** @type {{ pairingUrl?: unknown } | undefined} */ (
    snap.urls.find((row) => Boolean(row && typeof row === 'object' && 'pairingUrl' in row && row.pairingUrl))
  );
  const raw = hit?.pairingUrl || '';
  if (typeof raw !== 'string' || !raw.trim()) return '';
  try {
    const parsed = new URL(raw);
    if (!parsed.hash.includes('#offer=')) return '';
    parsed.hostname = '127.0.0.1';
    return parsed.toString();
  } catch {
    return '';
  }
}

/**
 * Load the loopback phone pairing SPA in a sandboxed guest window.
 * @param {string} loopback
 */
async function probePhonePairingSpa(loopback) {
  const { BrowserWindow } = require('electron');
  const guest = new BrowserWindow({
    show: true,
    width: 420,
    height: 720,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  try {
    await guest.loadURL(loopback);
    const html = await guest.webContents.executeJavaScript('document.documentElement.innerHTML');
    const pairingOk = /screen-connect/.test(html) && /screen-chat/.test(html) && !/data-composer-card/.test(html);
    if (!pairingOk) {
      return {
        pairingOk: false,
        pairingDetail: `unexpected document: ${String(html).slice(0, 160)}`,
        spaSessionOk: false,
        spaSessionDetail: 'pairing spa skipped',
      };
    }
    const connected = await waitUntil(async () => {
      const snap = await guest.webContents.executeJavaScript(`({
        chat: Boolean(document.getElementById('screen-chat') && !document.getElementById('screen-chat').classList.contains('hidden')),
        sessions: document.querySelectorAll('#session-list button').length,
      })`);
      return snap.chat ? snap : null;
    }, 25_000);
    return {
      pairingOk: true,
      pairingDetail: 'loopback hash offer served phone SPA',
      spaSessionOk: Boolean(connected),
      spaSessionDetail: connected ? `connected; sessions=${connected.sessions}` : 'phone chat screen did not connect in time',
    };
  } catch (error) {
    return {
      pairingOk: false,
      pairingDetail: error instanceof Error ? error.message : String(error),
      spaSessionOk: false,
      spaSessionDetail: 'pairing spa error',
    };
  } finally {
    if (!guest.isDestroyed()) guest.close();
  }
}

/**
 * Verify remote gateway and pairing SPA behavior for parked vs unparked builds.
 * @param {{ probeRemote: () => Promise<RemoteQaSnapshot> }} helpers
 * @param {QaRecorder} rec
 */
async function runComposerRemoteCases(helpers, rec) {
  const { REMOTE_FEATURE_ENABLED } = require('../../../../src/main/config');
  /** @type {RemoteQaSnapshot} */
  let remoteSnap = await helpers.probeRemote().catch((error) => ({ error: String(error) }));
  if (!REMOTE_FEATURE_ENABLED) {
    rec('case.remote.available', Boolean(remoteSnap && remoteSnap.available === false && remoteSnap.enabled === false), summarizeRemoteQaDetail(remoteSnap));
    rec('case.remote.listening', remoteSnap != null && remoteSnap.listening !== true, remoteSnap ? `listening=${remoteSnap.listening}` : 'no snapshot');
    rec('case.remote.spa', remoteSnap != null && remoteSnap.available === false, 'parked: no pairing SPA');
    rec('case.remote.pairingSpa', remoteSnap != null && remoteSnap.available === false, 'parked: no phone pairing session');
    return;
  }

  remoteSnap = await waitUntil(async () => {
    const next = await helpers.probeRemote().catch(() => null);
    return next && next.listening === true && pairingUrlAndPort(next) ? next : null;
  }, 15_000) || remoteSnap;

  const availableOk = Boolean(remoteSnap && remoteSnap.available === true && remoteSnap.enabled === true && !remoteHasError(remoteSnap));
  const listeningOk = Boolean(remoteSnap && remoteSnap.listening === true);
  rec('case.remote.available', availableOk, summarizeRemoteQaDetail(remoteSnap));
  rec('case.remote.listening', listeningOk, remoteSnap ? `listening=${remoteSnap.listening}` : 'no snapshot');

  const loopback = pairingUrlAndPort(remoteSnap);
  const spa = loopback
    ? await probePhonePairingSpa(loopback)
    : { pairingOk: false, pairingDetail: 'no pairing url', spaSessionOk: false, spaSessionDetail: 'pairing spa skipped' };
  rec('case.remote.spa', spa.pairingOk, spa.pairingDetail);
  rec('case.remote.pairingSpa', spa.spaSessionOk, spa.spaSessionDetail);
}

module.exports = {
  SESSIONS_INJECT_TRIPWIRE,
  runMentionCase,
  runPreviewCase,
  runTriggerGuards,
  runTerminalCase,
  pairingUrlAndPort,
  runComposerRemoteCases,
};
