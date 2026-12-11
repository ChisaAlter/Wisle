'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  waitUntil,
  pageEvalHelpers,
  makeRecorder,
} = require('../../core');
/** @import { QaStep, QaWebContents } from '../../core/page-globals' */

const PERSIST_STEPS = Object.freeze([
  'persist.closeToTray',
  'persist.theme',
  'persist.workspace',
  'persist.sessions',
  'persist.model',
  'persist.wallpaper',
]);

/**
 * @param {unknown} left
 * @param {unknown} right
 * @returns {boolean}
 */
function sameFsPath(left, right) {
  const a = String(left || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const b = String(right || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return Boolean(a) && a === b;
}

// Matches legacy `session.jsonl` / `session.jsonl.zstd` as well as versioned
// persisted logs (`session.v4.jsonl`, `session.v4.jsonl.zstd`, etc.).
const SESSION_LOG_FILE_RE = /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/;

/**
 * Count persisted session jsonl files beneath `root`.
 * @param {string} root
 * @returns {number}
 */
function countSessionJsonl(root) {
  if (!root) return 0;
  let n = 0;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    if (!dir) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.name === 'node_modules' || ent.name === '.git') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (SESSION_LOG_FILE_RE.test(ent.name)) n += 1;
    }
  }
  return n;
}

/**
 * Verify persisted config, workspace, sessions, model, and wallpaper after relaunch.
 * @param {QaWebContents} wc
 * @param {{ loadConfig: () => Record<string, unknown>, workspacePath?: string }} helpers
 */
async function runPersistQa(wc, helpers) {
  /** @type {QaStep[]} */
  const steps = [];
  const rec = makeRecorder(steps, { tag: '[DSH_QA_SHELL]' });
  const config = helpers.loadConfig();
  rec('persist.closeToTray', config.closeToTray === true, `closeToTray=${config.closeToTray}`);
  rec('persist.theme', config.theme === 'midnight', `theme=${config.theme}`);
  const connected = await waitUntil(() => pageEvalHelpers(wc, ({ dshComposerReady }) => (
    dshComposerReady() ? true : null
  )), 25_000);
  const wantWorkspace = helpers.workspacePath || config.workspace;
  rec(
    'persist.workspace',
    Boolean(connected) && sameFsPath(config.workspace, wantWorkspace),
    connected
      ? `config=${config.workspace}; want=${wantWorkspace}`
      : 'composer locked after relaunch',
  );

  const { app } = require('electron');
  const { desktopDshHomeFromUserData } = require('../../../../src/shared/dsh-home');
  let jsonl = 0;
  let jsonlError = '';
  try {
    jsonl = countSessionJsonl(desktopDshHomeFromUserData(app.getPath('userData')));
  } catch (error) {
    jsonlError = String(error).slice(0, 200);
  }
  const readSessionUi = () => pageEvalHelpers(wc, ({ dshShown }) => {
    const matchMenuAria = (/** @type {Element} */ el) =>
      /会话[“"]|session actions for/i.test(el.getAttribute('aria-label') || '');
    // `.rowActions` stays CSS `display: none` until `:hover`, so check visible sidebar
    // session rows that own an action button as well as any directly shown action buttons.
    const candidates = [
      ...Array.from(document.querySelectorAll('[data-row-key^="session:"][role="treeitem"]')),
      ...Array.from(document.querySelectorAll('button')),
    ];
    /** @type {Element[]} */
    const collected = [];
    for (const node of candidates) {
      if (!dshShown(node)) continue;
      if (node.tagName === 'BUTTON') {
        if (matchMenuAria(node)) collected.push(node);
      } else {
        const btn = Array.from(node.querySelectorAll('button')).find(matchMenuAria);
        if (btn) collected.push(btn);
      }
    }
    const unique = Array.from(new Set(collected));
    return {
      menus: unique.length,
      labels: unique.map((el) => el.getAttribute('aria-label') || '').slice(0, 4),
    };
  });
  /** @type {{ menus: number, labels: string[] }} */
  let sessionUi = { menus: 0, labels: [] };
  await waitUntil(async () => {
    sessionUi = await readSessionUi();
    return sessionUi.menus >= 1 ? true : null;
  }, 6_000);
  rec(
    'persist.sessions',
    jsonl >= 1 && sessionUi.menus >= 1,
    jsonlError || `jsonl=${jsonl}; sidebarMenus=${sessionUi.menus}; ${sessionUi.labels.join(' | ')}`,
  );

  const readModelLabel = () => pageEvalHelpers(wc, ({ composerModelTrigger, dshLabel }) => {
    const trigger = composerModelTrigger();
    return trigger
      ? (trigger.getAttribute('aria-label') || dshLabel(trigger)).slice(0, 120)
      : '';
  });
  const model = await waitUntil(async () => {
    const current = await readModelLabel();
    return current && !/加载中|loading/i.test(current) && /grok-4\.6/i.test(current) ? current : null;
  }, 8_000) || await readModelLabel();
  rec('persist.model', /grok-4\.6/i.test(model), model || 'model trigger missing');

  const wallpaper = await pageEvalHelpers(wc, () => ({
    attr: document.documentElement.hasAttribute('data-dsh-wallpaper'),
    node: Boolean(document.getElementById('dsh-wallpaper')),
  }));
  rec(
    'persist.wallpaper',
    Boolean(wallpaper?.attr || wallpaper?.node),
    wallpaper?.attr
      ? 'data-dsh-wallpaper'
      : (wallpaper?.node ? '#dsh-wallpaper' : 'no wallpaper after relaunch'),
  );

  const failed = steps.filter((s) => !s.ok && !s.optional).map((s) => s.name);
  return { ok: failed.length === 0, failed, steps };
}

/**
 * @param {{ ok?: boolean, failed?: string[], steps?: QaStep[] } | null | undefined} qa
 */
function assertPersistQaResult(qa) {
  if (!qa || qa.ok !== true) {
    throw new Error(`Persist QA failed: ${(qa?.failed || []).join(', ') || 'unknown'}`);
  }
  const names = new Set((qa.steps || []).map((step) => step.name));
  const missing = PERSIST_STEPS.filter((name) => !names.has(name));
  if (missing.length > 0) {
    throw new Error(`Persist QA omitted ${missing.join(', ')}`);
  }
}

module.exports = {
  PERSIST_STEPS,
  countSessionJsonl,
  runPersistQa,
  assertPersistQaResult,
};
