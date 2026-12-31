/**
 * Browser integration QA for the paired mobile/web SPA against the fake
 * host-tunnel DaemonClient (session.list / gitRpc / mux — not ACP agents).
 *
 * Usage: node tools/mobile-web-qa/run-qa.mjs [--screenshots <dir>] [--port 0] [--prefix /dshd/]
 * Requires playwright-core (from `npm run setup` / vendor/chisacode-remote) and Chrome/Edge.
 */

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startQaServer, qaServerOptions, qaServerUrl } from './server.mjs';
import { verifyCommandAttachments, verifyCommandHistoryRecovery, verifyCommandSwitch, verifyComposerTargets } from './commands.mjs';
import { verifyPartialCommit, verifyCleanCommit, verifyInterruptedPush } from './git-cases.mjs';
import { verifyWhaleCard } from './whale-ui.mjs';
import { prepareSessionPanel, verifySessionPanel, verifyUnreadFilter } from './session-panel.mjs';
import { verifyMobileLayout } from './layout.mjs';

function loadPlaywright() {
  const here = dirname(fileURLToPath(import.meta.url));
  const localRequire = createRequire(import.meta.url);
  if (process.env.PLAYWRIGHT_CORE_PATH) return localRequire(process.env.PLAYWRIGHT_CORE_PATH);
  try { return localRequire('playwright-core'); } catch (error) {
    if (error?.code !== 'MODULE_NOT_FOUND') throw error;
  }
  const manifests = [
    resolve(here, '../../vendor/chisacode-remote/package.json'),
    'C:/AI/Deepseek-Harness-Desktop/vendor/chisacode-remote/package.json',
  ];
  for (const manifest of manifests) {
    if (!existsSync(manifest)) continue;
    try { return createRequire(manifest)('playwright-core'); } catch (error) {
      if (error?.code !== 'MODULE_NOT_FOUND') throw error;
    }
  }
  throw new Error('playwright-core not found; run `npm run setup` or set PLAYWRIGHT_CORE_PATH');
}

const { chromium } = loadPlaywright();

function chromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/local/bin/google-chrome',
    '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  return candidates.find((path) => existsSync(path)) || candidates[0];
}

const CHROME = chromePath();
const serverOptions = qaServerOptions();
const ownedShotDir = !serverOptions.screenshots;
let shotDir = serverOptions.screenshots || '';

const results = [];
let failures = 0;
let activePage = null;

async function check(name, fn) {
  try {
    await fn();
    results.push(`ok - ${name}`);
  } catch (error) {
    failures += 1;
    results.push(`NOT OK - ${name}: ${error?.message || error}`);
    if (shotDir) {
      await activePage?.screenshot({ path: join(shotDir, `failure-${failures}.png`), fullPage: true });
    }
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function waitFor(page, fn, message, timeout = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await page.evaluate(fn)) return;
    await sleep(60);
  }
  throw new Error(`timeout: ${message}`);
}

async function clickByText(page, selector, text) {
  const clicked = await page.evaluate(({ sel, needle }) => {
    const nodes = [...document.querySelectorAll(sel)];
    const hit = nodes.find((node) => node.textContent.includes(needle) && !node.disabled);
    if (hit) {
      hit.click();
      return true;
    }
    return false;
  }, { sel: selector, needle: text });
  assert(clicked, `no clickable "${text}" in ${selector}`);
}

async function qaCalls(page, method) {
  return page.evaluate(
    (name) => window.__qa.calls.filter((call) => call.method === name).map((call) => call.args),
    method,
  );
}

async function closeOverlays(page) {
  await page.evaluate(() => {
    document.querySelector('#sheet-root .sheet-mask')?.click();
    document.querySelector('#dialog-root .dialog-mask')?.click();
    if (!document.querySelector('#workspace-page')?.classList.contains('hidden')) document.querySelector('#workspace-back')?.click();
    const closer = document.querySelector('#close-settings');
    if (closer && !document.querySelector('#settings')?.classList.contains('hidden')) closer.click();
  });
}

async function openDrawer(page) {
  await closeOverlays(page);
  await page.evaluate(() => document.querySelector('#menu')?.click());
  await waitFor(page, () => document.querySelector('#phone')?.hasAttribute('data-drawer'), 'drawer open');
}

async function clickId(page, id) {
  const clicked = await page.evaluate((elementId) => {
    const node = document.getElementById(elementId);
    if (!node || node.disabled) return false;
    node.click();
    return true;
  }, id);
  assert(clicked, `no clickable #${id}`);
}

async function setInput(page, selector, value) {
  await page.evaluate(({ sel, next }) => {
    const input = document.querySelector(sel);
    input.value = next;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, { sel: selector, next: value });
}

async function main() {
  const server = await startQaServer(serverOptions);
  const BASE = qaServerUrl(server).replace(/\/$/, '');
  let browser;
  try {
  if (ownedShotDir) shotDir = await mkdtemp(join(tmpdir(), 'mobile-web-qa-'));
  else await mkdir(shotDir, { recursive: true });
  browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', ...(/msedge\.exe$/i.test(CHROME) ? ['--edge-skip-compat-layer-relaunch'] : [])],
  });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
  activePage = page;
  await page.setViewportSize({ width: 390, height: 844 });
  const consoleErrors = [];
  const warnings = [];
  page.on('console', (message) => {
    if (message.type() === 'warning') warnings.push(message.text());
    const url = message.location()?.url || '';
    if (message.type() === 'error' && !message.text().includes('favicon') && !url.includes('favicon')) {
      consoleErrors.push(`${message.text()} (${url})`);
    }
  });
  page.on('pageerror', (error) => consoleErrors.push(String(error)));
  const shot = (name) => page.screenshot({ path: join(shotDir, `${name}.png`) });

  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  await check('配对：offer 链接进入 chat', async () => {
    await clickId(page, 'paste-toggle');
    await page.locator('#paste').pressSequentially(`${BASE}/#offer=QAFAKE`);
    await clickId(page, 'paste-enter');
    await waitFor(page, () => !document.querySelector('#screen-chat').classList.contains('hidden'), 'chat visible');
  });

  await openDrawer(page);
  await check('抽屉：全量 session.list，无 blank / dshbot / 加载更多', async () => {
    await waitFor(page, () => document.querySelectorAll('#drawer-directory .session').length >= 3, 'sessions rendered');
    const view = await page.evaluate(() => ({
      titles: [...document.querySelectorAll('#drawer-directory .session b')].map((node) => node.textContent),
      loadMore: [...document.querySelectorAll('#drawer-directory .session-list-action')]
        .some((node) => node.textContent.includes('加载更多')),
      workspace: document.querySelector('#drawer-directory .workspace-head')?.textContent || '',
    }));
    assert(view.titles.includes('会话 1'), `missing 会话 1: ${view.titles}`);
    assert(view.titles.includes('会话 2'), `missing 会话 2: ${view.titles}`);
    assert(!view.titles.includes('blank'), `blank leaked: ${view.titles}`);
    assert(!view.titles.includes('bot'), `dshbot leaked: ${view.titles}`);
    assert(!view.titles.includes('归档的旧会话'), `archived leaked: ${view.titles}`);
    assert(!view.loadMore, 'load-more still visible');
    assert(view.workspace.includes('mobile'), `workspace head: ${view.workspace}`);
    const lists = await qaCalls(page, 'session.list');
    assert(lists.length >= 1, 'session.list was not called');
    const agents = await qaCalls(page, 'fetchAgents');
    assert(agents.length === 0, `fetchAgents was called: ${JSON.stringify(agents)}`);
  });
  await check('子智能体：列表不显示（与桌面一致），父会话行带数量提示', async () => {
    const view = await page.evaluate(() => ({
      childRows: document.querySelectorAll('#drawer-directory .session-child').length,
      titles: [...document.querySelectorAll('#drawer-directory .session b')].map((node) => node.textContent),
      metas: [...document.querySelectorAll('#drawer-directory .session-meta')].map((node) => node.textContent),
    }));
    assert(view.childRows === 0, `subagent rows rendered: ${view.childRows}`);
    assert(!view.titles.includes('子任务：跑测试'), `subagent title leaked: ${view.titles}`);
    assert(view.metas.some((text) => text.includes('1 个子智能体')), `count hint missing: ${view.metas}`);
  });
  await check('活会话菜单没有删除', async () => {
    await page.locator('#drawer-directory [data-session-id="s-2"] .session-more').click();
    await waitFor(page, () => document.querySelector('#sheet-root .sheet'), 'menu sheet');
    const labels = await page.evaluate(
      () => [...document.querySelectorAll('#sheet-root .sheet-item')].map((node) => node.textContent),
    );
    assert(labels.some((label) => label.includes('归档')), `archive missing: ${labels}`);
    assert(labels.some((label) => label.includes('创建分支会话')), `fork missing: ${labels}`);
    assert(!labels.some((label) => label === '删除' || label.includes('删除会话')), `live delete leaked: ${labels}`);
    await page.evaluate(() => document.querySelector('#sheet-root .sheet-mask')?.click());
  });
  await shot('mobile-web-phase1-sessions');

  await check('搜索：session.search 展示 snippet', async () => {
    await page.click('#drawer-filter-toggle');
    await page.click('#drawer-fulltext-search');
    await page.locator('#sessions-page #search').waitFor({ state: 'visible' });
    await setInput(page, '#search', 'unique-snippet-needle');
    await waitFor(page, () => [...document.querySelectorAll('#session-list .session')].some((n) => n.textContent.includes('unique-snippet-needle')), 'search snippet visible', 3000);
    assert((await qaCalls(page, 'session.search')).length >= 1, 'session.search was not called');
    await setInput(page, '#search', '子任务');
    await waitFor(page, () => (document.querySelector('#session-list')?.textContent || '').includes('没有匹配的会话'), 'subagent search hit filtered', 3000);
    await setInput(page, '#search', '');
    await sleep(250);
  });

  await check('打开会话：host history + 富渲染 + XSS 安全', async () => {
    await page.evaluate(prepareSessionPanel);
    await page.locator('#session-list [data-session-id="s-1"] button.session').click();
    await waitFor(page, () => document.querySelectorAll('#log > *').length > 20, 'timeline rendered');
    const state = await page.evaluate(() => ({
      rows: document.querySelectorAll('#log > *').length,
      hasOlderBtn: Boolean(document.querySelector('#log .load-older')),
      mdCode: Boolean(document.querySelector('#log .md-code')),
      mdHeading: Boolean(document.querySelector('#log .md-heading')),
      toolSummary: document.querySelector('#log .tool-row .flow-summary')?.textContent || '',
      todo: Boolean(document.querySelector('#log .todo-card')),
      changes: Boolean(document.querySelector('#log .changes-card')),
      meta: [...document.querySelectorAll('#log .meta-row')].map((node) => node.textContent).join('|'),
      errorRow: Boolean(document.querySelector('#log .turn-error')),
      reasoning: Boolean(document.querySelector('#log .think-body')),
      injectedImg: Boolean(document.querySelector('#log .assistant img')),
      literalImgText: [...document.querySelectorAll('#log .assistant')]
        .some((node) => node.textContent.includes('<img src=x onerror=alert(1)>')),
      link: document.querySelector('#log .assistant a')?.href || '',
    }));
    assert(state.hasOlderBtn, 'load-older button missing');
    assert(state.mdCode && state.mdHeading, 'markdown blocks missing');
    assert(state.toolSummary.includes('npm test'), 'tool detail summary missing');
    assert(state.todo && state.changes && state.errorRow && state.reasoning, 'rich rows missing');
    assert(state.meta.includes('上下文已压缩') || state.meta.includes('压缩'), `compaction meta: ${state.meta}`);
    assert(state.meta.includes('暂不支持此消息。') && !state.meta.includes('qa_future_kind'), `unknown-type fallback: ${state.meta}`);
    assert(warnings.some((line) => line.includes('unsupported message type') && line.includes('qa_future_kind')), 'missing message type diagnostic');
    assert(!state.injectedImg && state.literalImgText, 'raw HTML was not neutralized');
    assert(state.link === 'https://example.com/doc', 'markdown link missing');
  });
  await shot('mobile-web-phase1-timeline');

  await check('会话详情、旧轮次与已加载消息跳转保留草稿', () => verifySessionPanel(page));
  await check('未读筛选跟随电脑端已读状态', () => verifyUnreadFilter(page));

  await check('向上分页：seq 去重 + 滚动锚点保持', async () => {
    await page.evaluate(() => { document.querySelector('#log').scrollTop = 120; });
    await waitFor(page, () => document.querySelector('#log').textContent.includes('助手第 182 条'), 'first page boundary');
    const anchor = await page.evaluate(() => {
      const log = document.querySelector('#log');
      const row = [...log.children].find((node) => node.textContent.includes('用户第 185 条'));
      return { text: row.textContent, offsetBefore: row.getBoundingClientRect().top };
    });
    await page.evaluate(() => document.querySelector('#log .load-older').click());
    // Only the viewport and its overscan are mounted. Check the seam between pages.
    await waitFor(page, () => document.querySelector('#log').textContent.includes('用户第 181 条'), 'older entries merged');
    const after = await page.evaluate((needle) => {
      const log = document.querySelector('#log');
      const row = [...log.children].find((node) => node.textContent === needle);
      return {
        offsetAfter: row ? row.getBoundingClientRect().top : NaN,
        boundary: [...log.children].filter(node => /第 18[12] 条/.test(node.textContent)).map(node => node.textContent),
      };
    }, anchor.text);
    assert(after.boundary.length === 2 && after.boundary[0].includes('181') && after.boundary[1].includes('182'),
      `history boundary missing, duplicated or out of order: ${after.boundary}`);
    assert(
      Math.abs(after.offsetAfter - anchor.offsetBefore) <= 2,
      `scroll anchor moved ${anchor.offsetBefore} → ${after.offsetAfter}`,
    );
  });

  const emitMuxEvent = (seq, text, afterResize) => page.evaluate(({ seq, text, afterResize }) => {
    const append = (id, value) => {
      const event = {
        type: 'assistant/message',
        seq: id,
        data: { message: { content: [{ type: 'text', text: value }] } },
      };
      // The next history poll must include the same messages as the live stream.
      window.__qa.appendEvent('s-1', event);
      window.__qa.emitMux({
        rpcId: `mux-${id}`,
        envelope: { payload: { type: 'session/event', sessionId: 's-1', event } },
      });
    };
    if (afterResize) {
      // Deliver the next event after the SPA applies the new iframe height
      // but before the browser delivers the row's ResizeObserver callback.
      window.addEventListener('message', function onHeight(event) {
        const frame = document.querySelector('#log .whale-ui-frame');
        if (!frame || event.source !== frame.contentWindow || event.data?.type !== 'height' || event.data.height < 300) return;
        window.removeEventListener('message', onHeight);
        append(seq + 1, afterResize);
      });
    }
    append(seq, text);
  }, { seq, text, afterResize });

  await check('流事件：阅读历史时保持位置不拉底', async () => {
    // Spacer estimates can change scrollTop while keeping the message exactly in place.
    const position = () => page.evaluate(() => {
      const log = document.querySelector('#log');
      const row = [...log.children].find((item) => item.textContent === '用户第 185 条');
      return row.getBoundingClientRect().top - log.getBoundingClientRect().top;
    });
    const before = await position();
    await emitMuxEvent(500, '阅读历史时到达的流事件');
    await waitFor(page, () => document.querySelector('#jump-bottom').hasAttribute('data-unseen'), 'unread while browsing history');
    const after = await position();
    assert(after === before, `reading position moved ${before} → ${after}`);
    await page.click('#jump-bottom');
    await waitFor(page, () => [...document.querySelectorAll('#log .assistant')]
      .filter(n => n.textContent.includes('阅读历史时到达的流事件')).length === 1, 'stream row appended once');
  });

  await check('交互卡片：头像、流程图、柱状图与源码切换', () => verifyWhaleCard(page, emitMuxEvent));
  await shot('mobile-web-whale-card');

  await check('打开会话失败：清空旧内容并显示错误占位', async () => {
    await openDrawer(page);
    await page.evaluate(() => window.__qa.setFail('session.history', 'timeline exploded'));
    await page.locator('#drawer-directory [data-session-id="s-3"] button.session').click();
    await waitFor(page, () => Boolean(document.querySelector('#log .timeline-error')), 'error placeholder rendered');
    const view = await page.evaluate(() => ({
      rows: document.querySelector('#log').children.length,
      placeholder: document.querySelector('#log .timeline-error')?.textContent || '',
      staleAssistant: [...document.querySelectorAll('#log .assistant')].length,
    }));
    assert(view.rows === 1, `stale rows still in log: ${view.rows}`);
    assert(view.staleAssistant === 0, 'previous session rows leaked under the new session');
    assert(view.placeholder.includes('加载会话失败，请重试。') && !view.placeholder.includes('timeline exploded'), `placeholder copy: ${view.placeholder}`);
    assert(warnings.some((line) => line.includes('session history load failed') && line.includes('timeline exploded')), 'missing session history diagnostic');
  });
  await shot('mobile-web-phase3-open-failure');

  await check('打开会话失败：重试恢复时间线', async () => {
    await clickByText(page, '#log .timeline-error button', '重试');
    await waitFor(
      page,
      () => !document.querySelector('#log .timeline-error') && document.querySelectorAll('#log > *').length >= 2,
      'retry recovered the timeline',
    );
    await openDrawer(page);
    await page.locator('#drawer-directory [data-session-id="s-1"] button.session').click();
    await waitFor(page, () => document.querySelectorAll('#log > *').length > 20, 's-1 reopened');
  });

  await check('斜杠命令：/ 弹出 host 命令', async () => {
    await page.locator('#draft').focus();
    await page.locator('#draft').pressSequentially('/');
    await waitFor(page, () => document.querySelectorAll('#slash-pop .slash-item').length >= 2, 'slash popup');
    const names = await page.evaluate(
      () => [...document.querySelectorAll('#slash-pop .slash-item b')].map((node) => node.textContent),
    );
    assert(names.some((name) => name.includes('/permission')), `slash: ${names}`);
    await setInput(page, '#draft', '');
  });
  await shot('mobile-web-phase1-slash');

  await check('窄屏：计划模式运行中，工具栏和附件删除都可点按', () => verifyComposerTargets(page));
  await check('斜杠命令被拒绝时保留草稿和图片，移除图片后可重新发送', () => verifyCommandAttachments(page));
  await check('斜杠命令成功后刷新失败，只重试读取会话', () => verifyCommandHistoryRecovery(page));
  await check('命令已成功，切换会话时历史仍在加载', () => verifyCommandSwitch(page, 'session.history'));
  await check('命令确认晚于会话切换，只清理原草稿', () => verifyCommandSwitch(page, 'commands/execute'));
  await check('命令确认前切回原会话，新输入的文字和同一张新附图片均保留', () =>
    verifyCommandSwitch(page, 'commands/execute', { editBeforeReply: true }));

  await check('模型：chip 显示 effort；selectModel；无 reasoning 的模型无假档', async () => {
    await waitFor(page, () => document.querySelector('#model-chip').textContent.includes('R3'), 'model chip');
    const chip = await page.evaluate(() => document.querySelector('#model-chip').textContent);
    assert(chip.includes('high'), `effort missing on chip: ${chip}`);
    await page.click('#model-chip');
    await waitFor(page, () => document.querySelectorAll('#sheet-root .mode-row').length >= 2, 'model rows');
    const copy = await page.evaluate(() => document.querySelector('#sheet-root').textContent);
    assert(copy.includes('支持思考'), 'reasoning hint missing on R3');
    await clickByText(page, '#sheet-root .mode-row', 'Lite');
    await waitFor(
      page,
      () => document.querySelector('#model-chip').textContent.includes('Lite')
        && [...document.querySelectorAll('#sheet-root .mode-row')].some((node) => node.textContent.includes('DeepSeek R3') && !node.disabled),
      'chip updated to Lite',
    );
    const hasEffortDrill = await page.evaluate(
      () => Boolean(document.querySelector('#sheet-root .drill[data-picker-page="effort"]')),
    );
    assert(!hasEffortDrill, 'fake effort drill shown after Lite');
    const selects = await qaCalls(page, 'session.selectModel');
    assert(selects.length >= 1, 'session.selectModel was not called');
    await clickByText(page, '#sheet-root .mode-row', 'DeepSeek R3');
    await waitFor(
      page,
      () => document.querySelector('#model-chip').textContent.includes('R3')
        && Boolean(document.querySelector('#sheet-root .drill[data-picker-page="effort"]')),
      'R3 selected with effort drill',
    );
    await page.click('#sheet-root .drill[data-picker-page="effort"]');
    await waitFor(
      page,
      () => [...document.querySelectorAll('#sheet-root .mode-row')].some((node) => node.textContent.includes('Low') && !node.disabled),
      'effort rows',
    );
    await clickByText(page, '#sheet-root .mode-row', 'Low');
    await waitFor(page, () => document.querySelector('#model-chip').textContent.includes('low'), 'effort chip');
    await closeOverlays(page);
  });
  await shot('mobile-web-phase1-model');

  await check('审批：mux approval/requested → hostRpc respond', async () => {
    await page.evaluate(() => {
      window.__qa.emitMux({
        rpcId: 'r-approve',
        envelope: {
          type: 'server-request',
          rpcId: 'r-approve',
          payload: {
            type: 'approval/requested',
            sessionId: 's-1',
            approvalId: 'a-1',
            toolName: 'bash',
            reason: 'rm -rf build',
          },
        },
      });
    });
    await waitFor(page, () => !document.querySelector('#approval').classList.contains('hidden'), 'approval visible');
    await shot('mobile-web-phase1-approval');
    await clickByText(page, '#approval-actions button', '允许一次');
    await waitFor(page, () => document.querySelector('#approval').classList.contains('hidden'), 'approval cleared');
    const responds = await qaCalls(page, 'respond');
    assert(responds.length >= 1, 'respond was not called');
  });

  await check('审批：跨端 approval/resolved 清除 pending', async () => {
    await page.evaluate(() => {
      window.__qa.emitMux({
        rpcId: 'r-approve-2',
        envelope: {
          payload: {
            type: 'approval/requested',
            sessionId: 's-1',
            approvalId: 'a-2',
            toolName: 'bash',
            reason: 'ls',
          },
        },
      });
    });
    await waitFor(page, () => !document.querySelector('#approval').classList.contains('hidden'), 'approval visible');
    await page.evaluate(() => {
      window.__qa.emitMux({
        rpcId: 'r-resolve',
        envelope: { type: 'approval/resolved', approvalId: 'a-2' },
      });
    });
    await waitFor(page, () => document.querySelector('#approval').classList.contains('hidden'), 'cleared remotely');
  });

  await check('草稿：文本随会话切换互不串', async () => {
    await page.locator('#draft').focus();
    await page.locator('#draft').pressSequentially('会话1的草稿');
    await openDrawer(page);
    await page.locator('#drawer-directory [data-session-id="s-2"] button.session').click();
    await waitFor(page, () => document.querySelector('#draft').value === '', 's-2 draft empty');
    await page.locator('#draft').focus();
    await page.locator('#draft').pressSequentially('会话2的草稿');
    await openDrawer(page);
    await page.locator('#drawer-directory [data-session-id="s-1"] button.session').click();
    await waitFor(page, () => document.querySelector('#draft').value === '会话1的草稿', 's-1 draft restored');
  });

  await check('子智能体：父会话入口打开只读并可返回', async () => {
    await waitFor(page, () => { const b = document.querySelector('#subagents-btn'); return b && !b.classList.contains('hidden'); }, 'subagent entry visible');
    await page.click('#subagents-btn');
    await waitFor(page, () => [...document.querySelectorAll('#sheet-root .sheet-item')].some((n) => n.textContent.includes('子任务')), 'subagent sheet item');
    assert((await qaCalls(page, 'subagent.list')).length >= 1, 'subagent.list was not called');
    await clickByText(page, '#sheet-root .sheet-item', '子任务');
    await waitFor(page, () => !document.querySelector('#readonly-note').classList.contains('hidden'), 'readonly note');
    const view = await page.evaluate(() => ({
      note: document.querySelector('#readonly-note').textContent,
      composerHidden: document.querySelector('#composer').classList.contains('hidden'),
      title: document.querySelector('#chat-title')?.textContent || '',
    }));
    assert(view.note.includes('子智能体会话（只读）'), `note: ${view.note}`);
    assert(view.composerHidden, 'composer must hide for read-only');
    assert(view.title.includes('子任务'), `child title: ${view.title}`);
    await page.click('#subagents-btn');
    await waitFor(page, () => [...document.querySelectorAll('#sheet-root .sheet-item')].some((n) => n.textContent.includes('返回上级会话')), 'parent entry');
    await clickByText(page, '#sheet-root .sheet-item', '返回上级会话');
    await waitFor(page, () => (document.querySelector('#chat-title')?.textContent || '').includes('会话 1'), 'back to parent');
    // A child absent from session.list must still open through its durable catalog address.
    await page.click('#subagents-btn');
    await waitFor(page, () => [...document.querySelectorAll('#sheet-root .sheet-item')].some((n) => n.textContent.includes('补录子任务')), 'catalog-only child');
    await clickByText(page, '#sheet-root .sheet-item', '补录子任务');
    await waitFor(page, () => !document.querySelector('#readonly-note').classList.contains('hidden'), 'catalog-only readonly');
    const historyCalls = await qaCalls(page, 'session.history');
    assert(historyCalls.some(([p]) => p?.address?.kind === 'subagent' && p.address.childSessionId === 's-sub2' && p.address.parentSessionId === 's-1'), 'subagent history address missing');
    await page.click('#subagents-btn');
    await waitFor(page, () => [...document.querySelectorAll('#sheet-root .sheet-item')].some((n) => n.textContent.includes('返回上级会话')), 'parent entry for catalog child');
    await clickByText(page, '#sheet-root .sheet-item', '返回上级会话');
    await waitFor(page, () => (document.querySelector('#chat-title')?.textContent || '').includes('会话 1'), 'back to parent again');
  });
  await shot('mobile-web-phase1-readonly');

  await check('重命名：host session.rename 后更新标题', async () => {
    await page.click('#menu');
    await page.locator('#drawer-directory [data-session-id="s-2"] .session-more').click();
    await waitFor(page, () => document.querySelector('#sheet-root .sheet'), 'menu sheet open');
    await clickByText(page, '#sheet-root .sheet-item', '重命名');
    await waitFor(page, () => document.querySelector('#dialog-root .dialog input'), 'rename dialog');
    await setInput(page, '#dialog-root .dialog input', '');
    await page.locator('#dialog-root .dialog input').pressSequentially('QA 改名');
    await clickByText(page, '#dialog-root .dialog button', '保存');
    await waitFor(page, () => !document.querySelector('#dialog-root .dialog') && [...document.querySelectorAll('#drawer-directory .session b')].some((n) => n.textContent === 'QA 改名'), 'renamed row visible');
    assert((await qaCalls(page, 'session.rename')).length >= 1, 'session.rename was not called');
  });

  await check('归档：活会话归档后离开抽屉', async () => {
    await page.locator('#drawer-directory .session-row').filter({ hasText: 'QA 改名' }).locator('.session-more').click();
    await clickByText(page, '#sheet-root .sheet-item', '归档');
    await waitFor(page, () => document.querySelector('#dialog-root .dialog'), 'confirm dialog');
    await clickByText(page, '#dialog-root .dialog button', '归档');
    await waitFor(page, () => ![...document.querySelectorAll('#drawer-directory .session b')].some((n) => n.textContent === 'QA 改名'), 'archived row left drawer');
    assert((await qaCalls(page, 'workspace.archiveSession')).length >= 1, 'workspace.archiveSession was not called');
  });

  await check('已归档：取消归档 / 删除走 host', async () => {
    await page.locator('#drawer-directory').getByRole('button', { name: '已归档会话' }).click();
    await waitFor(page, () => document.querySelector('#sheet-root .sheet')?.textContent.includes('归档的旧会话'), 'history sheet');
    const labels = await page.evaluate(() => [...document.querySelectorAll('#sheet-root .sheet-item')].map((n) => n.textContent));
    assert(labels.some((label) => label.includes('删除')), `delete archived missing: ${labels}`);
    await clickByText(page, '#sheet-root .sheet-item', '归档的旧会话');
    await waitFor(page, () => [...document.querySelectorAll('#drawer-directory .session b')].some((n) => n.textContent === '归档的旧会话'), 'unarchived into drawer');
    assert((await qaCalls(page, 'workspace.unarchiveSession')).length >= 1, 'workspace.unarchiveSession was not called');
    await closeOverlays(page);
  });

  await check('新会话：已有工作区 + 无目录 + 浏览本机；零 createAgent', async () => {
    await openDrawer(page);
    await clickId(page, 'new-session');
    await waitFor(page, () => document.querySelector('#sheet-root .sheet')?.textContent.includes('通用对话'), 'chooser');
    const labels = await page.evaluate(
      () => [...document.querySelectorAll('#sheet-root .sheet-item')].map((node) => node.textContent),
    );
    assert(labels.some((label) => label.includes('mobile')), `workspace missing: ${labels}`);
    assert(labels.some((label) => label.includes('浏览电脑文件夹')), `browse missing: ${labels}`);
    await clickByText(page, '#sheet-root .sheet-item', '浏览电脑文件夹');
    await waitFor(page, () => document.querySelector('#sheet-root .sheet')?.textContent.includes('使用此文件夹'), 'browse listing');
    const clickedDir = await page.evaluate(() => {
      const hit = [...document.querySelectorAll('#sheet-root .sheet-item')]
        .find((node) => node.querySelector('.sheet-item-main span')?.textContent === 'new-app');
      if (!hit) return false;
      hit.click();
      return true;
    });
    assert(clickedDir, 'new-app directory row missing');
    await waitFor(page, () => document.querySelector('#sheet-root .sheet')?.textContent.includes('/repo/new-app'), 'entered new-app');
    await clickByText(page, '#sheet-root .task-actions button', '使用此文件夹');
    await waitFor(page, () => !document.querySelector('#sheet-root .sheet'), 'chooser closed');
    const created = await qaCalls(page, 'workspace.create');
    const sessions = await qaCalls(page, 'session.create');
    const agents = await qaCalls(page, 'createAgent');
    assert(created.length >= 1, 'workspace.create was not called');
    assert(sessions.length >= 1, 'session.create was not called');
    assert(agents.length === 0, `createAgent leaked: ${JSON.stringify(agents)}`);
  });

  await check('Git：胶囊 提交并推送；新建并切换分支', async () => {
    await openDrawer(page);
    await page.locator('#drawer-directory [data-session-id="s-1"] button.session').click();
    await waitFor(page, () => document.querySelectorAll('#log > *').length > 2, 's-1 open');
    await page.click('#git-pill');
    await waitFor(page, () => document.querySelector('#workspace-body .git-capsule'), 'git capsule');
    const primary = await page.evaluate(() => document.querySelector('#workspace-body .cap-primary')?.textContent || '');
    assert(['提交并推送', '提交'].includes(primary), `primary: ${primary}`);
    // refreshGit can replace the capsule between pointer-down and pointer-up.
    // Dispatch on the current control, then verify the actual branch RPC/UI.
    await page.$eval('#workspace-body .cap-branch', (node) => node.click());
    await waitFor(page, () => document.querySelector('#sheet-root .sheet')?.textContent.includes('新建并切换'), 'branch sheet');
    await setInput(page, '#sheet-root input.paste', 'qa-branch');
    await clickByText(page, '#sheet-root .sheet-item', '新建并切换分支「qa-branch」');
    await waitFor(page, () => document.querySelector('#dialog-root .dialog'), 'create dialog');
    await clickByText(page, '#dialog-root .dialog button', '新建分支');
    await waitFor(
      page,
      () => !document.querySelector('#dialog-root .dialog')
        && window.__qa.calls.some((call) => call.method === 'git-create-branch' || (call.method === 'gitRpc' && call.args[0] === 'git-create-branch')),
      'git-create-branch called',
    );
    await waitFor(page, () => document.querySelector('#workspace-body .cap-branch:enabled')?.textContent.includes('qa-branch'), 'workspace branch updated');
    await page.click('#workspace-back');
  });


  await check('Git：提交并推送 先 commit 再 push', () => verifyPartialCommit(page, { waitFor, closeOverlays, clickByText, qaCalls }));

  await check('Files/Diff/MCP：正式服务的真实内容，不是空列表', async () => {
    await page.click('#git-pill');
    await waitFor(page, () => document.querySelector('#workspace-body .diff-file'), 'git-diff files');
    await clickByText(page, '#workspace-body .ws-tab', '文件');
    await waitFor(page, () => [...document.querySelectorAll('#workspace-body .file-name')].some((node) => node.textContent === 'README.md'), 'workspaceFiles.list rows');
    await page.click('#workspace-body .cap-menu');
    await clickByText(page, '#sheet-root .sheet-item', '更改与文件');
    await waitFor(page, () => document.querySelector('#workspace-page:not(.hidden) .diff-file') && document.querySelector('#settings.hidden'), 'Git menu returned to changes');
    await page.click('#workspace-back');
    await openDrawer(page);
    await clickId(page, 'nav-settings');
    await clickByText(page, '#options .link-row', 'MCP');
    await waitFor(page, () => document.querySelectorAll('#options .ext-row').length > 0, 'mcpServers.list rows');
    await page.click('#close-settings');
  });
  await shot('mobile-web-phase2-files');

  await check('Git：提交剩余更改后，当前面板和重新打开的面板均为空', () => verifyCleanCommit(page, { waitFor }));
  await check('Git：推送失败后丢弃过时的差异，重试只推送一次', () => verifyInterruptedPush(page, { waitFor }));

  await check('Kill-list：全程零 fetchAgents/createAgent/写文件 RPC', async () => {
    const banned = await page.evaluate(() => {
      const names = [
        'fetchAgents', 'createAgent', 'writeFile', 'saveFile',
        'upsertAgentMcpServer', 'git-stage',
      ];
      return window.__qa.calls.filter((call) => names.includes(call.method)).map((call) => call.method);
    });
    assert(banned.length === 0, `banned RPCs: ${banned.join(', ')}`);
  });

  await check('已保存电脑：断开后连接页列出其它电脑', async () => {
    await closeOverlays(page);
    await openDrawer(page);
    await clickId(page, 'drawer-account');
    await waitFor(page, () => document.querySelector('#settings-title')?.textContent === '连接详情', 'connection details');
    await page.evaluate(() => {
      const key = 'dsh-chisacode-device-secrets';
      const all = JSON.parse(localStorage.getItem(key) || '{}');
      all['qa-second'] = {
        deviceId: 'dev_qa2', deviceSecret: 'secret_qa2',
        daemonPublicKeyB64: 'pk2', relayEndpoint: '10.0.0.2:8411',
        computerName: 'Whale Office',
        savedAt: Date.now() - 86400000,
      };
      all['qa-third'] = {
        deviceId: 'dev_qa3', deviceSecret: 'secret_qa3',
        daemonPublicKeyB64: 'pk3', relayEndpoint: '10.0.0.3:8411',
        computerName: 'Whale Studio',
        savedAt: Date.now() - 1000,
      };
      localStorage.setItem(key, JSON.stringify(all));
    });
    await clickByText(page, '#options button', '断开此电脑');
    await waitFor(page, () => !document.querySelector('#screen-connect').classList.contains('hidden'), 'connect screen');
    const view = await page.evaluate(() => ({
      rows: [...document.querySelectorAll('#saved-computers .saved-open')].map((row) => row.textContent),
      secrets: Object.keys(JSON.parse(localStorage.getItem('dsh-chisacode-device-secrets') || '{}')),
    }));
    assert(!view.secrets.includes('qa-server'), 'disconnect must clear the active secret');
    assert(view.rows.length === 2, `saved rows: ${JSON.stringify(view.rows)}`);
    assert(view.rows[0].includes('Whale Studio'), `readable name + newest first: ${view.rows[0]}`);
    assert(!view.rows.some((row) => row.includes('qa-second') || row.includes('qa-third')), `server ids stay hidden: ${JSON.stringify(view.rows)}`);
  });
  await shot('mobile-web-phase3-saved-computers');

  await check('已保存电脑：忘记移除该台', async () => {
    await page.evaluate(() => {
      const row = [...document.querySelectorAll('#saved-computers .saved-row')]
        .find((node) => node.textContent.includes('Whale Studio'));
      row.querySelector('.saved-forget').click();
    });
    const armed = await page.evaluate(() => [...document.querySelectorAll('#saved-computers .saved-row')]
      .map(row => row.textContent));
    assert(armed.length === 2 && armed[0].includes('Whale Studio') && armed[0].includes('确认移除'), 'first click must only request confirmation');
    await clickByText(page, '#saved-computers .saved-forget', '确认移除');
    await waitFor(page, () => document.querySelectorAll('#saved-computers .saved-row').length === 1, 'row removed after forget');
  });

  await check('已保存电脑：点选后 sticky 重连走 session.list', async () => {
    await page.evaluate(() => {
      window.__qa.calls = window.__qa.calls.filter((call) => call.method !== 'session.list');
      const row = [...document.querySelectorAll('#saved-computers .saved-row')].find((n) => n.textContent.includes('Whale Office'));
      row.querySelector('.saved-open').click();
    });
    await waitFor(page, () => !document.querySelector('#screen-chat').classList.contains('hidden'), 'chat visible');
    await waitFor(page, () => window.__qa.calls.some((call) => call.method === 'session.list'), 'session.list after reconnect');
    assert((await qaCalls(page, 'fetchAgents')).length === 0, 'fetchAgents after reconnect');
  });

  await check('Harness 未就绪：抽屉明示桌面端未启动', async () => {
    await page.evaluate(() => localStorage.clear());
    await page.goto(`${BASE}/?qa=${Date.now()}`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(async () => { await import(new URL('./chisacode/daemon-client.bundle.js', location.href).href); });
    await waitFor(page, () => Boolean(window.__qa), 'fake host world loaded');
    await page.evaluate(() => window.__qa.setFail('session.list', '桌面端未启动'));
    await waitFor(page, () => !document.querySelector('#screen-connect').classList.contains('hidden'), 'connect screen');
    await clickId(page, 'paste-toggle');
    await page.locator('#paste').pressSequentially(`${BASE}/#offer=QAFAKE`);
    await clickId(page, 'paste-enter');
    await waitFor(page, () => !document.querySelector('#screen-chat').classList.contains('hidden'), 'chat visible');
    await openDrawer(page);
    await waitFor(page, () => (document.querySelector('#drawer-directory')?.textContent || '').includes('请先启动桌面端'), 'harness-down copy');
    assert(warnings.some((line) => line.includes('session catalog load failed') && line.includes('桌面端未启动')), 'missing startup diagnostic');
    const titles = await page.evaluate(() => [...document.querySelectorAll('#drawer-directory .session b')].map((n) => n.textContent));
    assert(!titles.includes('新会话') || titles.length === 0, `empty new-session pretend: ${titles}`);
  });

  await check('控制台：0 应用错误', async () => {
    assert(consoleErrors.length === 0, `console errors: ${consoleErrors.join(' | ')}`);
  });

  await check('目录同步失败：抽屉重试恢复真实目录', async () => {
    await clickByText(page, '#drawer-directory button', '重试');
    await waitFor(page, () => document.querySelectorAll('#drawer-directory .session').length >= 3, 'catalog retry');
    const cleared = await page.evaluate(() => (
      !document.querySelector('#banner')?.textContent
      && !(document.querySelector('#drawer-directory')?.textContent || '').includes('请先启动桌面端')
      && !document.querySelector('#toast-root .toast[data-tone="error"]')
    ));
    assert(cleared, 'sync error did not clear');
  });

  await check('移动布局：触点、矮屏、会话状态、顶栏与安全区', () => verifyMobileLayout(page));

  console.log(results.join('\n'));
  console.log(`\n${results.length - failures}/${results.length} checks passed`);
  if (failures > 0) process.exitCode = 1;
  } finally {
    try { await browser?.close(); }
    finally {
      try { await new Promise((resolve) => server.close(resolve)); }
      finally {
        if (ownedShotDir && shotDir) await rm(shotDir, { recursive: true, force: true });
      }
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
