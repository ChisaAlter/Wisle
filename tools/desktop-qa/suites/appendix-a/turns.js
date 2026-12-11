'use strict';

const {
  sleep,
  waitUntil,
  pageEvalHelpers,
} = require('../../core');
const { typeIntoComposer } = require('../release-ui/workspace');
/** @import { DshPageHelpers, QaWebContents } from '../../core/page-globals' */

/**
 * @typedef {{ code: string }} AppendixTurnContext
 * @typedef {{
 *   id: string,
 *   prompt: string,
 *   expect: (text: string, ctx: AppendixTurnContext) => boolean,
 *   expectTool?: boolean,
 * }} AppendixTurn
 * @typedef {{
 *   kinds: string[],
 *   assistantCount: number,
 *   lastText: string,
 *   failReason: string,
 *   toolCall: boolean,
 *   approval: boolean,
 *   question: boolean,
 *   missingJustification: boolean,
 *   sandboxDenied: boolean,
 *   sendReady: boolean,
 *   busy: boolean,
 *   modelLabel: string,
 * }} ChatSnapshot
 */

/** @type {ReadonlyArray<AppendixTurn>} */
const APPENDIX_TURNS = Object.freeze([
  {
    id: 'appendix.turn1.connect',
    prompt: '用一句话回复：你已连通，并给出一个三位数验证码。',
    expect: (text) => /连通/.test(text) && /\b\d{3}\b/.test(text),
  },
  {
    id: 'appendix.turn2.recall',
    prompt: '刚才的验证码是多少？只回答数字。',
    expect: (text, ctx) => (ctx.code ? text.includes(ctx.code) : /\b\d{3}\b/.test(text)),
  },
  {
    id: 'appendix.turn3.readReadme',
    prompt: '阅读工作区根目录的 README 或 README.md（若存在），用三句话总结它是什么产品。',
    expect: (text) => /chisaterminal|终端模拟器|xterm|powershell hook|electron-store|harness|desktop|deepseek/i.test(text)
      && !/不存在 README|没有 README|no README/i.test(text),
    expectTool: true,
  },
  {
    id: 'appendix.turn4.shell',
    prompt: '在工作区执行一命令打印当前目录名，把命令输出原样贴给我。',
    expect: (text) => text.trim().length > 0,
    expectTool: true,
  },
  {
    id: 'appendix.turn5.summary',
    prompt: '汇总：验证码、产品一句话、目录名各一行。',
    expect: (text, ctx) => Boolean(ctx.code) && text.includes(ctx.code),
  },
]);

/**
 * @param {string} text
 * @returns {string}
 */
function extractCode(text) {
  const match = String(text || '').match(/\b(\d{3})\b/);
  return match ? match[1] : '';
}

/**
 * Point the smoke copy of settings.yaml at grok-4.6 on the official DeepSeek
 * route (the desktop home used for appendix A, never ~/.dsh).
 * @param {string} yamlText
 * @returns {string}
 */
function pinAgentDefaultModel(yamlText) {
  const pinned = 'agent-default-model:\n  provider: deepseek-official\n  model: grok-4.6\n';
  if (!/^agent-default-model:/m.test(String(yamlText || ''))) {
    return `${String(yamlText || '').replace(/\s*$/, '\n')}${pinned}`;
  }
  return String(yamlText).replace(
    /^agent-default-model:\n(?: {2}[^\n]*\n)*/m,
    pinned,
  );
}

/**
 * Drop a copied `vision-fallback` route from the smoke home so Appendix A
 * exercises the unconfigured path (pre-send refusal on a text-only model)
 * instead of a region-blocked vision model from official ~/.dsh.
 * @param {string} yamlText
 * @returns {string}
 */
function stripVisionFallback(yamlText) {
  return String(yamlText || '').replace(/^vision-fallback:(?:\n(?: {2}[^\n]*)+)?\n?/m, '');
}

/**
 * Capture live chat flow and composer state from the renderer DOM.
 * @param {DshPageHelpers} helpers
 * @returns {ChatSnapshot}
 */
function chatSnapshot({ dshFind, dshLabel, dshComposerSend }) {
  const flow = /** @type {HTMLElement | null} */ (document.querySelector('[data-chat-flow]'));
  const nodes = Array.from(document.querySelectorAll('[data-chat-flow-kind]'));
  const kinds = nodes
    .map((el) => el.getAttribute('data-chat-flow-kind') || '')
    .filter(Boolean);
  const assistants = Array.from(document.querySelectorAll(
    '[data-chat-flow-kind="assistant"], [data-chat-flow-kind="assistant-step"]',
  ));
  const last = /** @type {HTMLElement | undefined} */ (assistants.at(-1) || nodes.at(-1));
  const lastText = last ? (last.innerText || '').slice(0, 1500) : '';
  const body = (flow && flow.innerText) || '';
  const sendBtn = dshComposerSend();
  const card = document.querySelector('[data-composer-card]');
  const stop = card && dshFind('stop generating|停止生成', card);
  const trigger = card && Array.from(card.querySelectorAll('button')).find((el) =>
    /选择模型|select model/i.test(dshLabel(el)));
  return {
    kinds,
    assistantCount: assistants.length,
    lastText,
    failReason: /network_error|本轮运行失败|PI_AI_ERROR/i.test(lastText + body)
      ? (lastText || body).slice(0, 240)
      : '',
    toolCall: kinds.includes('tool-call') || kinds.includes('tool-result'),
    approval: Boolean(document.querySelector('[data-approval-key]')),
    question: Boolean(dshFind('跳过本题|skip this question')),
    missingJustification: /sandbox_permissions requires a justification/i.test(body + lastText),
    sandboxDenied: /file access denied under read-only/i.test(body + lastText),
    sendReady: Boolean(sendBtn && !sendBtn.disabled),
    busy: Boolean(stop) || /Deep diving|深潜/.test(body + lastText),
    modelLabel: trigger ? dshLabel(trigger) : '',
  };
}

/**
 * @param {QaWebContents} wc
 * @returns {Promise<ChatSnapshot>}
 */
function readChatSnapshot(wc) {
  return pageEvalHelpers(wc, chatSnapshot);
}

/**
 * @param {QaWebContents} wc
 * @returns {Promise<boolean>}
 */
function clickAllowOnce(wc) {
  return pageEvalHelpers(wc, ({ dshFind }) => {
    const btn = /** @type {HTMLButtonElement | null} */ (dshFind('allow once|允许一次'));
    if (!btn || btn.disabled) return false;
    btn.click();
    return true;
  });
}

/**
 * @param {QaWebContents} wc
 * @returns {Promise<boolean>}
 */
function clickRejectOnce(wc) {
  return pageEvalHelpers(wc, ({ dshFind }) => {
    const panel = document.querySelector('[data-approval-key]');
    const btn = /** @type {HTMLButtonElement | null} */ (panel
      ? dshFind('^deny$|^reject$|^拒绝$', panel)
      : dshFind('^deny$|^reject$|^拒绝$'));
    if (!btn || btn.disabled) return false;
    btn.click();
    return true;
  });
}

/**
 * @param {QaWebContents} wc
 * @returns {Promise<boolean>}
 */
function clickSkipQuestion(wc) {
  return pageEvalHelpers(wc, ({ dshFind }) => {
    const btn = /** @type {HTMLButtonElement | null} */ (dshFind('跳过本题|skip this question'));
    if (!btn || btn.disabled) return false;
    btn.click();
    return true;
  });
}

/**
 * @param {QaWebContents} wc
 * @returns {Promise<boolean>}
 */
function clickStopGenerating(wc) {
  return pageEvalHelpers(wc, ({ dshFind }) => {
    const btn = /** @type {HTMLButtonElement | null} */ (dshFind('stop generating|停止生成'));
    if (!btn || btn.disabled) return false;
    btn.click();
    return true;
  });
}

/**
 * @param {QaWebContents} wc
 * @returns {Promise<boolean>}
 */
function clickSend(wc) {
  return pageEvalHelpers(wc, ({ dshComposerSend }) => {
    const btn = dshComposerSend();
    if (!btn || btn.disabled) return false;
    btn.click();
    return true;
  });
}

/**
 * @param {QaWebContents} wc
 * @param {number} [timeoutMs]
 * @param {boolean} [allowOnce]
 * @returns {Promise<ChatSnapshot | null>}
 */
function waitForIdle(wc, timeoutMs = 300_000, allowOnce = true) {
  return waitUntil(async () => {
    if (allowOnce) await clickAllowOnce(wc);
    await clickSkipQuestion(wc);
    const snap = await readChatSnapshot(wc);
    if (snap.approval || snap.busy || snap.question) return null;
    return snap;
  }, timeoutMs, 400);
}

/**
 * @param {QaWebContents} wc
 * @returns {Promise<string>}
 */
async function ensureGrokModel(wc) {
  const label = await pageEvalHelpers(wc, ({ dshLabel }) => {
    const card = document.querySelector('[data-composer-card]');
    const trigger = card && Array.from(card.querySelectorAll('button')).find((el) =>
      /选择模型|select model/i.test(dshLabel(el)));
    return trigger ? dshLabel(trigger) : '';
  });
  if (/grok-4\.6/i.test(label)) return label;
  await pageEvalHelpers(wc, ({ dshLabel }) => {
    const card = document.querySelector('[data-composer-card]');
    const trigger = card && Array.from(card.querySelectorAll('button')).find((el) =>
      /选择模型|select model/i.test(dshLabel(el)));
    if (!trigger || trigger.disabled) return false;
    trigger.click();
    return true;
  });
  await sleep(400);
  await pageEvalHelpers(wc, ({ dshFind }) => {
    const modelRow = /** @type {HTMLElement | null} */ (dshFind('模型'));
    if (modelRow) modelRow.click();
    return Boolean(modelRow);
  });
  await sleep(400);
  const picked = await pageEvalHelpers(wc, ({ dshShown, dshLabel }) => {
    const item = /** @type {HTMLButtonElement | undefined} */ (
      Array.from(document.querySelectorAll('[role="menuitemradio"], [role="menuitem"]'))
        .find((el) => dshShown(el) && /grok-4\.6/i.test(dshLabel(el)))
    );
    if (!item || item.disabled) return false;
    item.click();
    return true;
  });
  const after = await waitUntil(async () => {
    const snap = await readChatSnapshot(wc);
    return /grok-4\.6/i.test(snap.modelLabel) ? snap.modelLabel : null;
  }, 8_000);
  return after || (picked ? 'grok-4.6' : label);
}

/**
 * Switch the session permission preset to read-only so a workspace write
 * must escalate through the approval panel (workspace-write echo does not).
 * @param {QaWebContents} wc
 * @returns {Promise<{ ok: boolean, already?: boolean, label?: string, reason?: string }>}
 */
async function setReadOnlyAccess(wc) {
  const opened = await pageEvalHelpers(wc, ({ dshFind }) => {
    const btn = /** @type {HTMLButtonElement | null} */ (dshFind('access mode|访问模式'));
    if (!btn || btn.disabled) return { ok: false, reason: btn ? 'disabled' : 'no-trigger' };
    const aria = btn.getAttribute('aria-label') || '';
    if (/当前[:：]\s*仅可查看|current:\s*read only/i.test(aria) && !/可写入工作区|workspace write/i.test(aria)) {
      return { ok: true, already: true, label: aria };
    }
    btn.click();
    return { ok: true, already: false, label: aria };
  });
  if (!opened.ok || opened.already) return opened;
  await sleep(300);
  const picked = await pageEvalHelpers(wc, ({ dshShown, dshFind }) => {
    const items = Array.from(document.querySelectorAll('[role="menuitem"]')).filter(dshShown);
    const item = /** @type {HTMLElement | null} */ (items.find((el) => {
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      return /^(仅可查看|read only)$/i.test(text);
    }) || dshFind('^仅可查看$|^read only$'));
    if (!item) return { ok: false, reason: 'no-readonly-item' };
    item.click();
    return { ok: true, label: (item.getAttribute('aria-label') || item.textContent || '').trim().slice(0, 80) };
  });
  if (!picked.ok) return picked;
  const applied = await waitUntil(() => pageEvalHelpers(wc, ({ dshFind }) => {
    const btn = dshFind('access mode|访问模式');
    const aria = (btn && btn.getAttribute('aria-label')) || '';
    return btn
      && /当前[:：]\s*仅可查看|current:\s*read only/i.test(aria)
      && !/可写入工作区|workspace write/i.test(aria)
      ? { ok: true, label: aria }
      : null;
  }), 8_000);
  return applied || { ok: false, reason: 'preset-did-not-apply' };
}

/**
 * Switch the session permission preset to workspace-write so vision paste/send
 * is not blocked by a prior read-only reject step.
 * @param {QaWebContents} wc
 * @returns {Promise<{ ok: boolean, already?: boolean, label?: string, reason?: string }>}
 */
async function setWorkspaceWriteAccess(wc) {
  const opened = await pageEvalHelpers(wc, ({ dshFind }) => {
    const btn = /** @type {HTMLButtonElement | null} */ (dshFind('access mode|访问模式'));
    if (!btn || btn.disabled) return { ok: false, reason: btn ? 'disabled' : 'no-trigger' };
    const aria = btn.getAttribute('aria-label') || '';
    if (/当前[:：]\s*可写入工作区|current:\s*workspace write/i.test(aria)) {
      return { ok: true, already: true, label: aria };
    }
    btn.click();
    return { ok: true, already: false, label: aria };
  });
  if (!opened.ok || opened.already) return opened;
  await sleep(300);
  const picked = await pageEvalHelpers(wc, ({ dshShown, dshFind }) => {
    const items = Array.from(document.querySelectorAll('[role="menuitem"]')).filter(dshShown);
    const item = /** @type {HTMLElement | null} */ (items.find((el) => {
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      return /^(可写入工作区|workspace write)$/i.test(text);
    }) || dshFind('^可写入工作区$|^workspace write$'));
    if (!item) return { ok: false, reason: 'no-workspace-write-item' };
    item.click();
    return { ok: true, label: (item.getAttribute('aria-label') || item.textContent || '').trim().slice(0, 80) };
  });
  if (!picked.ok) return picked;
  const applied = await waitUntil(() => pageEvalHelpers(wc, ({ dshFind }) => {
    const btn = dshFind('access mode|访问模式');
    const aria = (btn && btn.getAttribute('aria-label')) || '';
    return btn && /当前[:：]\s*可写入工作区|current:\s*workspace write/i.test(aria)
      ? { ok: true, label: aria }
      : null;
  }), 8_000);
  return applied || { ok: false, reason: 'preset-did-not-apply' };
}

/**
 * Open a blank composer session so a prior read-only reject turn does not
 * block vision paste/send on the same access chip state.
 * @param {QaWebContents} wc
 * @returns {Promise<{ ok: boolean, label?: string, reason?: string }>}
 */
async function openFreshSession(wc) {
  const clicked = await pageEvalHelpers(wc, ({ dshShown, dshLabel }) => {
    const buttons = Array.from(document.querySelectorAll('button')).filter(dshShown);
    const btn = buttons.find((el) => {
      const aria = el.getAttribute('aria-label') || '';
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      return /新建会话|new session in/i.test(aria) || (text === '新会话' && /新建|new session/i.test(aria + text));
    }) || buttons.find((el) => {
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      return text === '新会话' || text === '新对话';
    });
    if (!btn || btn.disabled) {
      return { ok: false, reason: btn ? 'disabled' : 'no-button' };
    }
    btn.click();
    return { ok: true, label: dshLabel(btn).slice(0, 80) };
  });
  if (!clicked.ok) return clicked;
  const switched = await waitUntil(() => pageEvalHelpers(wc, () => {
    const flow = /** @type {HTMLElement | null} */ (document.querySelector('[data-chat-flow]'));
    const text = (flow && flow.innerText) || '';
    return /验证码|已改写|dshd-reject-probe|user rejected/i.test(text) ? null : true;
  }), 12_000);
  return switched ? { ok: true, label: clicked.label } : { ok: false, reason: 'session-still-shows-prior-turn' };
}

/**
 * @param {QaWebContents} wc
 * @param {string} prompt
 * @returns {Promise<boolean>}
 */
function typePrompt(wc, prompt) {
  return typeIntoComposer(wc, prompt);
}

/**
 * @param {QaWebContents} wc
 * @returns {Promise<void>}
 */
async function pressEnter(wc) {
  if (!wc.debugger) return;
  const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
  await wc.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', ...key });
  await wc.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
}

/**
 * @param {QaWebContents} wc
 * @param {string} prompt
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
async function sendComposerPrompt(wc, prompt) {
  const typed = await typePrompt(wc, prompt);
  if (!typed) return { ok: false, reason: 'composer did not accept the prompt' };
  const sendReady = await waitUntil(async () => {
    const snap = await readChatSnapshot(wc);
    return snap.sendReady && !snap.busy ? true : null;
  }, 30_000);
  if (!sendReady) return { ok: false, reason: 'send stayed disabled (busy or no model)' };
  const sent = await clickSend(wc);
  if (!sent) return { ok: false, reason: 'send click failed' };
  return { ok: true };
}

/**
 * Submit a prompt via the send button or Enter fallback.
 * @param {QaWebContents} wc
 * @returns {Promise<boolean>}
 */
async function submitComposerPrompt(wc) {
  if (await clickSend(wc)) return true;
  await pressEnter(wc);
  const cleared = await waitUntil(async () => {
    const value = await pageEvalHelpers(wc, ({ dshComposerText }) => dshComposerText());
    return value === '' ? true : null;
  }, 2_000);
  return Boolean(cleared);
}

/**
 * @param {QaWebContents} wc
 * @param {AppendixTurn} turn
 * @param {AppendixTurnContext} ctx
 * @returns {Promise<{ ok: boolean, detail: string, toolCall: boolean, text: string }>}
 */
async function runTurn(wc, turn, ctx) {
  const idle = await waitForIdle(wc, 300_000);
  if (!idle) {
    return { ok: false, detail: 'composer stayed busy before send', toolCall: false, text: '' };
  }
  const before = await readChatSnapshot(wc);
  if (!(await typePrompt(wc, turn.prompt))) {
    return { ok: false, detail: 'composer did not accept the prompt', toolCall: false, text: '' };
  }
  const sendReady = await waitUntil(async () => {
    const snap = await readChatSnapshot(wc);
    return snap.sendReady && !snap.busy ? true : null;
  }, 60_000);
  if (!sendReady) {
    return { ok: false, detail: 'send stayed disabled (busy or no model)', toolCall: false, text: '' };
  }
  if (!(await submitComposerPrompt(wc))) {
    return { ok: false, detail: 'send click failed', toolCall: false, text: '' };
  }

  const done = await waitUntil(async () => {
    await clickAllowOnce(wc);
    await clickSkipQuestion(wc);
    const snap = await readChatSnapshot(wc);
    if (snap.failReason) return snap;
    const replied = snap.assistantCount > before.assistantCount
      && Boolean(snap.lastText)
      && !snap.approval
      && !snap.busy
      && !snap.question;
    return replied ? snap : null;
  }, 300_000, 500);

  if (!done) {
    await clickStopGenerating(wc);
    const snap = await readChatSnapshot(wc);
    return {
      ok: false,
      detail: `no assistant reply (assistants=${snap.assistantCount} approval=${snap.approval} busy=${snap.busy} q=${snap.question}) | ${(snap.lastText || '').replace(/\s+/g, ' ').slice(0, 180)}`,
      toolCall: snap.toolCall,
      text: snap.lastText,
    };
  }
  if (done.failReason) {
    return {
      ok: false,
      detail: done.failReason.replace(/\s+/g, ' ').slice(0, 240),
      toolCall: done.toolCall,
      text: done.lastText,
    };
  }

  const text = done.lastText;
  const toolOk = turn.expectTool ? Boolean(done.toolCall) : true;
  const textOk = turn.expect(text, ctx);
  return {
    ok: Boolean(toolOk && textOk),
    detail: [
      turn.expectTool ? (done.toolCall ? 'tool-card' : 'no-tool-card') : '',
      text.slice(0, 240).replace(/\s+/g, ' '),
    ].filter(Boolean).join(' | '),
    toolCall: done.toolCall,
    text,
  };
}

module.exports = {
  APPENDIX_TURNS,
  extractCode,
  pinAgentDefaultModel,
  stripVisionFallback,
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
  runTurn,
};
