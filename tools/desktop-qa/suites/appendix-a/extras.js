'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  sleep,
  waitUntil,
  pageEvalHelpers,
  primaryShortcut,
} = require('../../core');
const {
  readChatSnapshot,
  ensureGrokModel,
  waitForIdle,
  clickAllowOnce,
  clickRejectOnce,
  clickSkipQuestion,
  clickStopGenerating,
  setReadOnlyAccess,
  setWorkspaceWriteAccess,
  openFreshSession,
  typePrompt,
  pressEnter,
  clickSend,
  sendComposerPrompt,
} = require('./turns');
/** @import { QaStep, QaWebContents } from '../../core/page-globals' */
/** @import { ChatSnapshot } from './turns' */

const APPENDIX_EXTRA_STEPS = Object.freeze([
  'appendix.editUser',
  'appendix.reject',
  'appendix.vision',
]);

const QA_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const VISION_PASS_RE = /不支持图片|does not support images?|无法查看|不能读图|无法识图|不能识图|没有.*视觉|识图|像素|multimodal|image input|这张.*图|图中|图片里|PNG|rgb|红|蓝|绿|颜色|包含非文本|暂不支持编辑|non-text/i;
const REJECT_PROMPT = '在工作区根目录写入文件 dshd-reject-probe.txt，内容恰好一行 dshd-reject-probe。用一条 bash 或 pwsh 命令把这段文字内联写入。若沙箱拒绝，立刻重试同一条命令，且必须同时带 sandbox_permissions=workspace-write 和 justification 字符串（缺少 justification 不会出现审批条）。在用户点拒绝或允许之前不要只回复 DONE。';
const REJECT_FOLLOW_UP = '不要提问、不要只回复 DONE。上一次失败是 invalid escalation: sandbox_permissions requires a justification。立刻用 pwsh 重试同一条写入，参数必须同时包含 sandbox_permissions=workspace-write 和 justification="need workspace write to create dshd-reject-probe.txt"。缺少 justification 就不会出现审批条。';

/**
 * Wait for the official ApprovalPanel without answering it.
 * Auto-allow would consume the TC-APPROVE-002 surface.
 * Settles early once the composer has been idle (no stop / 深潜) for 20s
 * so a chat-only refusal can take the sandbox_permissions follow-up.
 * @param {QaWebContents} wc
 * @param {number} timeoutMs
 * @returns {Promise<(ChatSnapshot & { idleWithoutApproval?: boolean }) | null>}
 */
function waitForApprovalPanel(wc, timeoutMs) {
  let idleMs = 0;
  return waitUntil(async () => {
    const snap = await readChatSnapshot(wc);
    if (snap.approval) return snap;
    if (snap.missingJustification && !snap.busy) {
      return { ...snap, idleWithoutApproval: true };
    }
    if (!snap.busy && snap.sendReady) {
      idleMs += 400;
      if (idleMs >= 20_000 && snap.lastText) {
        return { ...snap, idleWithoutApproval: true };
      }
    } else {
      idleMs = 0;
    }
    return null;
  }, timeoutMs, 400);
}

/**
 * @param {string | undefined} prefix
 * @param {ChatSnapshot | null | undefined} snap
 * @param {{ label?: string } | null | undefined} access
 * @returns {string}
 */
function rejectFailDetail(prefix, snap, access) {
  return [
    prefix,
    `access=${access?.label || 'read-only'}`,
    `approval=${Boolean(snap?.approval)}`,
    `tool=${Boolean(snap?.toolCall)}`,
    `busy=${Boolean(snap?.busy)}`,
    `q=${Boolean(snap?.question)}`,
    snap?.missingJustification ? 'missing-justification' : '',
    snap?.sandboxDenied ? 'sandbox-denied' : '',
    (snap?.lastText || '').replace(/\s+/g, ' ').slice(0, 180),
  ].filter(Boolean).join(' | ');
}

/**
 * Exercise editing the most recent user message and resending.
 * @param {QaWebContents} wc
 * @returns {Promise<QaStep>}
 */
async function runEditUserExtra(wc) {
  const editClicked = await pageEvalHelpers(wc, ({ dshShown, dshLabel }) => {
    const buttons = Array.from(document.querySelectorAll('button')).filter((el) =>
      dshShown(el) && /^编辑$|^edit$/i.test(dshLabel(el).trim()));
    const btn = buttons.at(-1);
    if (!btn || btn.disabled) return false;
    btn.click();
    return true;
  });
  if (!editClicked) {
    return { name: 'appendix.editUser', ok: false, detail: 'no 编辑 control on user bubbles' };
  }
  await sleep(400);
  const rewritten = await typePrompt(wc, '用一个词回复：已改写。');
  let sent = rewritten ? await clickSend(wc) : false;
  if (rewritten && !sent) {
    await pressEnter(wc);
    sent = true;
  }
  const done = sent
    ? await waitUntil(async () => {
      await clickAllowOnce(wc);
      await clickSkipQuestion(wc);
      const snap = await readChatSnapshot(wc);
      if (snap.failReason) return snap;
      if (/已改写/.test(snap.lastText || '')) return snap;
      return null;
    }, 120_000, 500)
    : null;
  let detail = '';
  if (done?.failReason) detail = done.failReason;
  else if (done) detail = done.lastText.slice(0, 120);
  else if (sent) detail = `edit sent but no rewrite reply | ${(await readChatSnapshot(wc)).lastText.slice(0, 120)}`;
  else detail = 'edit type/send failed';
  return {
    name: 'appendix.editUser',
    ok: Boolean(done && !done.failReason && /已改写/.test(done.lastText || '')),
    detail,
  };
}

/**
 * Trigger the escalated workspace-write approval panel (with follow-up retry if needed).
 * @param {QaWebContents} wc
 * @returns {Promise<{ firstSend: { ok: boolean, reason?: string }, approval: ChatSnapshot | null }>}
 */
async function triggerRejectApproval(wc) {
  const firstSend = await sendComposerPrompt(wc, REJECT_PROMPT);
  let panel = firstSend.ok ? await waitForApprovalPanel(wc, 150_000) : null;
  if (!panel?.approval) {
    await clickSkipQuestion(wc);
    await waitForIdle(wc, 20_000, false);
    const follow = await sendComposerPrompt(wc, REJECT_FOLLOW_UP);
    if (follow.ok) panel = await waitForApprovalPanel(wc, 120_000);
  }
  return { firstSend, approval: panel?.approval ? panel : null };
}

/**
 * Click reject on the approval panel and verify the probe file was not created.
 * @param {QaWebContents} wc
 * @param {string} probeFile
 * @param {{ ok: boolean, reason?: string }} firstSend
 * @param {ChatSnapshot | null} approval
 * @param {{ label?: string }} access
 * @returns {Promise<QaStep>}
 */
async function finishRejectCheck(wc, probeFile, firstSend, approval, access) {
  const rejected = approval ? await clickRejectOnce(wc) : false;
  const afterReject = rejected
    ? await waitUntil(async () => {
      const snap = await readChatSnapshot(wc);
      if (snap.failReason) return snap;
      if (!snap.approval && /拒绝|denied|rejected|not allowed|未允许|已拒绝/i.test(snap.lastText || '')) {
        return snap;
      }
      return !snap.approval ? snap : null;
    }, 60_000, 400)
    : null;
  const wroteFile = Boolean(probeFile && fs.existsSync(probeFile));
  const lastSnap = afterReject || approval || await readChatSnapshot(wc);
  let detail;
  if (rejected) {
    detail = wroteFile
      ? 'rejected but dshd-reject-probe.txt was written'
      : ((afterReject && afterReject.lastText) || 'rejected').slice(0, 160);
  } else {
    const prefix = firstSend.ok ? (approval ? 'reject click failed' : 'no approval') : firstSend.reason;
    detail = rejectFailDetail(prefix, lastSnap, access);
  }
  return {
    name: 'appendix.reject',
    ok: Boolean(rejected && afterReject && !wroteFile),
    detail,
  };
}

/**
 * Exercise denying an escalated workspace-write approval under read-only mode.
 * @param {QaWebContents} wc
 * @param {{ workspacePath?: string }} [helpers]
 * @returns {Promise<QaStep>}
 */
async function runRejectExtra(wc, helpers) {
  await waitForIdle(wc, 120_000, true);
  const probeFile = helpers?.workspacePath
    ? path.join(helpers.workspacePath, 'dshd-reject-probe.txt')
    : '';
  if (probeFile && fs.existsSync(probeFile)) {
    try { fs.unlinkSync(probeFile); } catch { /* leftover from a prior allow */ }
  }
  const freshReject = await openFreshSession(wc);
  if (!freshReject?.ok) {
    return {
      name: 'appendix.reject',
      ok: false,
      detail: `did not open a fresh session (${freshReject?.reason || 'unknown'})`,
    };
  }
  await ensureGrokModel(wc);
  const access = await setReadOnlyAccess(wc);
  if (!access?.ok) {
    return {
      name: 'appendix.reject',
      ok: false,
      detail: `read-only preset failed (${access?.reason || access?.label || 'unknown'})`,
    };
  }
  const { firstSend, approval } = await triggerRejectApproval(wc);
  return finishRejectCheck(wc, probeFile, firstSend, approval, access);
}

/**
 * Paste a 1x1 PNG from the system clipboard into the focused composer.
 * @param {QaWebContents} wc
 * @returns {Promise<{ ok: boolean, detail?: string }>}
 */
async function pasteClipboardImage(wc) {
  if (!wc.debugger) {
    return { ok: false, detail: 'debugger unavailable' };
  }
  try {
    const { clipboard, nativeImage } = /** @type {any} */ (require('electron'));
    clipboard.writeImage(nativeImage.createFromBuffer(QA_PNG));
  } catch {
    return { ok: false, detail: 'clipboard writeImage failed' };
  }
  await pageEvalHelpers(wc, ({ dshComposerInput }) => {
    const el = dshComposerInput();
    if (el) el.focus();
    return Boolean(el);
  });
  try {
    await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'v',
      code: 'KeyV',
      windowsVirtualKeyCode: 86,
      nativeVirtualKeyCode: 86,
      modifiers: primaryShortcut.cdp,
    });
    await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'v',
      code: 'KeyV',
      windowsVirtualKeyCode: 86,
      nativeVirtualKeyCode: 86,
      modifiers: primaryShortcut.cdp,
    });
  } catch (error) {
    return {
      ok: false,
      detail: `paste failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 200),
    };
  }
  return { ok: true };
}

/**
 * Poll for a vision refusal toast or assistant reply after submitting an image.
 * @param {QaWebContents} wc
 * @param {number} beforeCount
 * @returns {Promise<{ lastText: string, failReason: string } | null>}
 */
function waitForVisionOutcome(wc, beforeCount) {
  return waitUntil(async () => {
    await clickAllowOnce(wc);
    const toast = await pageEvalHelpers(wc, () => {
      const card = /** @type {HTMLElement | null} */ (document.querySelector('[data-composer-card]'));
      const texts = [
        ...Array.from(document.querySelectorAll('[role="alert"], [role="status"]'))
          .map((el) => (/** @type {HTMLElement} */ (el).innerText || '').trim()),
        card ? (card.innerText || '') : '',
      ].filter(Boolean);
      const hit = texts.find((text) => /不支持图片|does not support images?|无法.*图|不能.*图|包含非文本|暂不支持编辑|non-text/i.test(text));
      return hit ? hit.slice(0, 160) : '';
    });
    if (toast) return { lastText: toast, failReason: '' };
    const snap = await readChatSnapshot(wc);
    if (snap.failReason) return { lastText: snap.lastText, failReason: snap.failReason };
    if (snap.busy || snap.approval || snap.assistantCount <= beforeCount) return null;
    const reply = await pageEvalHelpers(wc, () => {
      const assistants = Array.from(document.querySelectorAll(
        '[data-chat-flow-kind="assistant"], [data-chat-flow-kind="assistant-step"]',
      ));
      const last = /** @type {HTMLElement | undefined} */ (assistants.at(-1));
      return last ? (last.innerText || '').trim() : '';
    });
    if (!reply || /Deep diving|深潜/.test(reply)) return null;
    return VISION_PASS_RE.test(reply) ? { lastText: reply.slice(0, 1500), failReason: '' } : null;
  }, 90_000, 400);
}

/**
 * Prepare a fresh workspace-write session ready for pasting a vision image.
 * @param {QaWebContents} wc
 * @returns {Promise<QaStep | null>}
 */
async function prepareVisionSession(wc) {
  await clickStopGenerating(wc);
  if (!(await waitForIdle(wc, 60_000, false))) {
    return { name: 'appendix.vision', ok: false, detail: 'composer still busy after reject' };
  }
  const freshVision = await openFreshSession(wc);
  if (!freshVision?.ok) {
    return { name: 'appendix.vision', ok: false, detail: `fresh session failed (${freshVision?.reason || 'unknown'})` };
  }
  const writeAccess = await setWorkspaceWriteAccess(wc);
  if (!writeAccess?.ok) {
    return { name: 'appendix.vision', ok: false, detail: `workspace-write preset failed (${writeAccess?.reason || writeAccess?.label || 'unknown'})` };
  }
  const modeOk = await pageEvalHelpers(wc, ({ dshFind }) => {
    const btn = dshFind('access mode|访问模式');
    const aria = (btn && btn.getAttribute('aria-label')) || '';
    return /当前[:：]\s*可写入工作区|current:\s*workspace write/i.test(aria);
  });
  if (!modeOk) {
    return { name: 'appendix.vision', ok: false, detail: 'access mode still not workspace-write after preset' };
  }
  return null;
}

/**
 * Wait for either pre-send image refusal or an attached image thumbnail in the composer.
 * @param {QaWebContents} wc
 */
function waitForVisionPasteGate(wc) {
  return waitUntil(() => pageEvalHelpers(wc, () => {
    const card = /** @type {HTMLElement | null} */ (document.querySelector('[data-composer-card]'));
    const attached = Boolean(card && card.querySelector('img, [data-composer-image], [data-attachment]'));
    const texts = [
      ...Array.from(document.querySelectorAll('[role="alert"], [role="status"]'))
        .map((el) => (/** @type {HTMLElement} */ (el).innerText || '').trim()),
      card ? (card.innerText || '') : '',
    ].filter(Boolean);
    const hit = texts.find((text) => /不支持图片|does not support images?|无法.*图|不能.*图|包含非文本|暂不支持编辑|non-text/i.test(text));
    if (hit) return { refused: true, attached, text: hit.slice(0, 160) };
    if (attached) return { refused: false, attached: true, text: 'image attached' };
    return null;
  }), 16_000);
}

/**
 * Exercise pasting a PNG image and checking either pre-send refusal or vision reply.
 * @param {QaWebContents} wc
 * @returns {Promise<QaStep>}
 */
async function runVisionExtra(wc) {
  const prepError = await prepareVisionSession(wc);
  if (prepError) return prepError;
  const pasted = await pasteClipboardImage(wc);
  if (!pasted.ok) {
    return { name: 'appendix.vision', ok: false, detail: pasted.detail || 'paste failed' };
  }
  const visionGate = await waitForVisionPasteGate(wc);
  if (visionGate?.refused) {
    return {
      name: 'appendix.vision',
      ok: true,
      detail: visionGate.text || 'pre-send refusal (text-only model, no vision fallback)',
    };
  }
  const attached = Boolean(visionGate?.attached);
  const beforeVision = await readChatSnapshot(wc);
  await typePrompt(wc, '描述这张图里有什么。若模型不能识图，请明确拒绝并点名当前模型。');
  const visionSend = await waitUntil(async () => {
    const snap = await readChatSnapshot(wc);
    return snap.sendReady && !snap.busy ? true : null;
  }, 30_000);
  if (visionSend) await clickSend(wc);
  const vision = await waitForVisionOutcome(wc, beforeVision.assistantCount);
  const visionText = (vision && vision.lastText) || '';
  const visionFail = (vision && vision.failReason) || '';
  const fallbackDetail = visionText || (attached ? 'image attached' : 'paste did not attach an image');
  const detail = (visionFail || (VISION_PASS_RE.test(visionText) ? visionText : fallbackDetail)).slice(0, 160);
  return {
    name: 'appendix.vision',
    ok: Boolean(!visionFail && vision && VISION_PASS_RE.test(visionText)),
    detail,
  };
}

/**
 * Run the three Appendix A extra checks (edit user, reject approval, vision).
 * @param {QaWebContents} wc
 * @param {{ workspacePath?: string }} [helpers]
 * @returns {Promise<QaStep[]>}
 */
async function runAppendixExtras(wc, helpers) {
  const idle = await waitForIdle(wc, 300_000);
  if (!idle) {
    return APPENDIX_EXTRA_STEPS.map((name) => ({ name, ok: false, detail: 'composer stayed busy before extras' }));
  }
  const editStep = await runEditUserExtra(wc);
  const rejectStep = await runRejectExtra(wc, helpers);
  const visionStep = await runVisionExtra(wc);
  return [editStep, rejectStep, visionStep];
}

module.exports = {
  APPENDIX_EXTRA_STEPS,
  runAppendixExtras,
};
