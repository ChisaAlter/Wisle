/** Isolated named-profile UI QA; reuse a built Harness with --runtime-root. No model network calls. */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { withOwnedTempDir } from '../src/shared/fs-safe.js';
import { auditDesktopTabsHeaderMatrix, waitForLayoutSettled } from './qa-header-alignment.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { ensureDesktopDshWhale } = createRequire(import.meta.url)(path.join(root, 'src/main/dsh-whale-desktop.js'));
const arg = (/** @type {string} */ name) => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const runtime = path.resolve(arg('--runtime-root') ?? path.join(root, 'vendor/deepseek-harness'));
const output = path.resolve(arg('--output') ?? path.join(root, 'work/whale-big-fish-qa'));
const cli = createRequire(path.join(runtime, 'apps/cli/package.json'));
const load = (/** @type {string} */ name) => import(pathToFileURL(cli.resolve(name)).href);

const STANDING_TASK_TITLE = '每日构建巡检';
const STANDING_TASK_PROMPT = '检查当日构建与待审阅改动并汇总。';

/** @param {any} ctx @param {number} port */
function resolveQaEntryUrl(ctx, port) {
  const baseUrl = `http://127.0.0.1:${port}/`;
  /** @type {Array<{ url?: string, open?: boolean }>} */
  const entryUrls = [];
  ctx.emit(ctx.webServer, 'webserver/entry-url', baseUrl, entryUrls);
  return entryUrls.find((entry) => entry?.open)?.url ?? entryUrls[0]?.url ?? baseUrl;
}

/** @param {any} playwright @param {string | undefined} explicitExec */
function resolveBrowserLaunchOptions(playwright, explicitExec) {
  if (explicitExec) return { executablePath: explicitExec, headless: true };
  try {
    const bundled = playwright.chromium.executablePath();
    if (bundled && existsSync(bundled)) return { headless: true };
  } catch (err) {
    console.debug?.('big-fish-qa executablePath probe failed:', err instanceof Error ? err.message : String(err));
  }
  const candidates = process.platform === 'darwin'
    ? [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ]
    : process.platform === 'win32'
      ? [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      ]
      : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  const found = candidates.find((candidate) => existsSync(candidate));
  return found ? { executablePath: found, headless: true } : { headless: true };
}

/**
 * Assert Supervisor Teammate conversation chrome contract: leading bot pill + Task Deck toggle +
 * Settings action mounted, while legacy fixed rightbar (`BotRightPanel`), rightbar toggle, legacy
 * `home` action, and fullscreen overlay remain completely absent.
 * @param {any} page
 * @param {string} botName
 */
async function assertSupervisorHeaderContract(page, botName) {
  await page.locator('[data-dsh-bots-conv-leading]').waitFor({ state: 'visible' });
  await page.locator('[data-dsh-bots-conv-leading]').getByText(botName, { exact: true }).first().waitFor();
  await page.locator('[data-dsh-bots-conv-action="task-deck"]').waitFor({ state: 'visible' });
  await page.locator('[data-dsh-bots-conv-action="settings"]').waitFor({ state: 'visible' });
  assert.equal(await page.locator('[data-dsh-bots-conv-action="home"]').count(), 0, 'legacy home action must not exist');
  assert.equal(await page.locator('[data-panel-toggle="rightbar"]').count(), 0, 'rightbar toggle must not mount on bot session');
  assert.equal(await page.locator('[data-dsh-bots-right-panel]').count(), 0, 'legacy BotRightPanel must not exist');
  assert.equal(await page.locator('html[data-dsh-whale-mode]').count(), 0, 'legacy fullscreen overlay must not exist');
}

/**
 * Verify visible Task Deck cards follow the auto-fill golden-ratio geometry (`aspect-ratio: 1.618 / 1`,
 * bounded height `130px..156px`).
 * @param {any} deck
 * @param {number} minCards
 */
async function assertGoldenRatioCards(deck, minCards) {
  /** @type {Array<{ width: number, height: number, ratio: number }>} */
  const cards = await deck.locator('.dsh-td-card').evaluateAll((/** @type {HTMLElement[]} */ els) => els
    .map((el) => {
      const r = el.getBoundingClientRect();
      return { width: r.width, height: r.height, ratio: r.height > 0 ? r.width / r.height : 0 };
    })
    .filter((box) => box.width > 0 && box.height > 0));
  assert.ok(cards.length >= minCards, `Expected at least ${minCards} visible Task Deck cards, got ${cards.length}`);
  for (const box of cards) {
    assert.ok(box.width >= 180, `Task Deck card width ${box.width.toFixed(1)}px too narrow`);
    assert.ok(box.height >= 120 && box.height <= 165, `Task Deck card height ${box.height.toFixed(1)}px outside [120, 165]px`);
    assert.ok(
      box.ratio >= 1.35 && box.ratio <= 1.85,
      `Task Deck card aspect ratio ${box.ratio.toFixed(3)} outside golden-ratio band [1.35, 1.85] (${box.width.toFixed(1)}x${box.height.toFixed(1)})`,
    );
  }
}

/**
 * Audit Floating Right Task Deck (`aside[data-bot-task-deck="true"]`), golden-ratio cards,
 * standing task creation & toggle interaction, layered Task Detail Modal, Teammate Overview,
 * and full-page Settings (`[data-dsh-bots-conv-action="settings"]`).
 * @param {any} page
 * @param {string} outputDir
 * @param {string} botName
 */
async function auditFloatingTaskDeckAndSettings(page, outputDir, botName) {
  const deckToggle = page.locator('[data-dsh-bots-conv-action="task-deck"]');
  const deck = page.locator('aside[data-bot-task-deck="true"]');
  assert.equal(await deck.count(), 0, 'Task Deck must start unmounted while closed');
  assert.equal(await deckToggle.getAttribute('aria-expanded'), 'false');

  await deckToggle.click();
  await page.locator('aside[data-bot-task-deck="true"][data-state="open"]').waitFor({ state: 'visible' });
  assert.equal(await deck.getAttribute('data-state'), 'open');
  assert.equal(await deck.getAttribute('role'), null, 'Task Deck <aside> must not carry role="dialog"');
  assert.equal(await deck.getAttribute('aria-modal'), null, 'Task Deck <aside> must not carry aria-modal');
  assert.ok(await deck.getAttribute('aria-label'), 'Task Deck <aside> must expose aria-label');
  assert.equal(await deckToggle.getAttribute('aria-expanded'), 'true');

  await deck.locator('[data-task-deck-section="standing"]').waitFor({ state: 'visible' });
  await deck.locator('article[data-standing-kind="look-around"]').waitFor({ state: 'visible' });
  await deck.locator('[data-new-standing-trigger]').waitFor({ state: 'visible' });
  await assertGoldenRatioCards(deck, 2);

  // Create a standing schedule card through the `+ 新建常驻` modal.
  await deck.locator('[data-new-standing-trigger]').click();
  const createForm = page.locator('[data-new-standing-form]');
  await createForm.waitFor({ state: 'visible' });
  await createForm.locator('input[type="text"]').first().fill(STANDING_TASK_TITLE);
  await createForm.locator('textarea').fill(STANDING_TASK_PROMPT);
  await createForm.getByRole('button', { name: '创建常驻任务', exact: true }).click();
  await createForm.waitFor({ state: 'detached' });

  const scheduleCard = deck.locator('article[data-standing-kind="schedule"]').filter({ hasText: STANDING_TASK_TITLE }).first();
  await scheduleCard.waitFor({ state: 'visible' });
  await assertGoldenRatioCards(deck, 3);

  // Inline Switch toggles standing task state without accidentally opening the Task Detail Modal.
  const cardSwitch = scheduleCard.getByRole('switch');
  assert.equal(await cardSwitch.getAttribute('aria-checked'), 'true');
  await cardSwitch.click();
  await page.waitForFunction(
    (/** @type {string} */ title) => {
      const cards = Array.from(document.querySelectorAll('article[data-standing-kind="schedule"]'));
      const card = cards.find((el) => el.textContent?.includes(title));
      return card?.getAttribute('data-enabled') === 'false';
    },
    STANDING_TASK_TITLE,
  );
  assert.equal(await page.locator('[data-task-detail-variant]').count(), 0, 'inline switch click must not open detail modal');
  await cardSwitch.click();
  await page.waitForFunction(
    (/** @type {string} */ title) => {
      const cards = Array.from(document.querySelectorAll('article[data-standing-kind="schedule"]'));
      const card = cards.find((el) => el.textContent?.includes(title));
      return card?.getAttribute('data-enabled') === 'true';
    },
    STANDING_TASK_TITLE,
  );

  assert.equal(await page.locator('html[data-dsh-whale-mode]').count(), 0);
  await page.screenshot({ path: path.join(outputDir, 'bots-desktop.png'), animations: 'disabled' });

  // Open Standing Task Detail Modal via stretched primary trigger; Esc closes ONLY the modal.
  await scheduleCard.locator('.dsh-td-card-trigger').click();
  const detailModal = page.locator('[data-task-detail-variant="standing"]');
  await detailModal.waitFor({ state: 'visible' });
  await detailModal.getByText(STANDING_TASK_TITLE, { exact: true }).first().waitFor();
  await detailModal.getByText(STANDING_TASK_PROMPT, { exact: true }).first().waitFor();
  await detailModal.locator('.dsh-td-safety-box').waitFor({ state: 'visible' });
  await page.screenshot({ path: path.join(outputDir, 'task-detail-modal.png') });

  await page.keyboard.press('Escape');
  await detailModal.waitFor({ state: 'detached' });
  assert.equal(await deck.isVisible(), true, 'Esc on Task Detail Modal must keep floating Task Deck open');
  assert.equal(await deck.getAttribute('data-state'), 'open');

  // Teammate Overview subview inside Task Deck, then close Task Deck cleanly.
  await deck.locator('[data-task-deck-action="overview"]').click();
  const overview = deck.locator('[data-task-deck-overview]');
  await overview.waitFor({ state: 'visible' });
  await overview.getByText(botName, { exact: true }).first().waitFor();
  await overview.getByText('已授权工作区', { exact: true }).waitFor();
  await deck.locator('[data-task-deck-action="overview"]').click();
  await deck.locator('[data-task-deck-section="standing"]').waitFor({ state: 'visible' });
  await deck.locator('[data-task-deck-action="close"]').click();
  await deck.waitFor({ state: 'detached' });
  assert.equal(await deckToggle.getAttribute('aria-expanded'), 'false');

  // Full-page Settings via header gear button (`host="page"`), never legacy fixed rightbar.
  await page.locator('[data-dsh-bots-conv-action="settings"]').click();
  const settingsPage = page.locator('[data-dsh-bots-settings-host="page"]');
  await settingsPage.waitFor({ state: 'visible' });
  await settingsPage.getByText(botName, { exact: true }).first().waitFor();
  assert.equal(await page.locator('[data-dsh-bots-right-panel]').count(), 0);
  assert.equal(await page.locator('html[data-dsh-whale-mode]').count(), 0);
  await page.screenshot({ path: path.join(outputDir, 'bots-settings-page.png') });

  await settingsPage.locator('.dsh-bots-settings-crumb-link').first().click();
  await settingsPage.waitFor({ state: 'detached' });
  await assertSupervisorHeaderContract(page, botName);
}

/** @param {any} page @param {string} outputDir */
async function assertResponsiveBotLayout(page, outputDir) {
  // Resizing across the phone breakpoint moves the sidebar off screen and
  // repositions the floating canvas. Do not record a mid-transition frame.
  for (const [width, name, phone] of /** @type {const} */ ([
    [760, 'narrow', true], [390, 'phone', true], [768, 'compact', false],
  ])) {
    await page.setViewportSize({ width, height: 820 });
    await page.locator(phone ? '[data-dsh-frame][data-phone]' : '[data-dsh-frame]:not([data-phone])').waitFor();
    await waitForLayoutSettled(page);
    const sidebar = page.locator('[data-dsh-frame-region="sidebar"]');
    const bounds = await sidebar.boundingBox();
    assert.ok(bounds, `${name}: sidebar must remain mounted`);
    if (phone) {
      assert.ok(bounds.x + bounds.width <= 0, `${name}: closed drawer covers the conversation`);
      await page.locator('[data-sidebar-opener]').click({ trial: true });
    } else {
      assert.ok(bounds.x === 0 && bounds.width > 0, 'compact sidebar must remain onscreen');
    }
    await page.locator('[data-dsh-bots-conv-action="task-deck"]').click({ trial: true });
    const canvas = await page.locator('.dshpad-root iframe').boundingBox();
    assert.ok(canvas && canvas.x >= 0 && canvas.x + canvas.width <= width, `${name}: canvas clipped`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, `${name}: horizontal overflow`);
    await page.screenshot({ path: path.join(outputDir, `bots-${name}.png`) });
  }
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.locator('body[data-ds-dark-theme]').waitFor();
  await waitForLayoutSettled(page);
  await page.screenshot({ path: path.join(outputDir, 'bots-dark.png') });
}

/** @param {any} ctx @param {string} home */
async function seedQaWorkspace(ctx, home) {
  const qaWorkspaceDir = path.join(home, 'qa-workspace');
  await fs.mkdir(qaWorkspaceDir, { recursive: true });
  const workspaceController = typeof ctx.get === 'function' ? ctx.get('workspaceController') : null;
  if (workspaceController && typeof workspaceController.create === 'function') {
    await workspaceController.create({ path: qaWorkspaceDir });
  }
}

await withOwnedTempDir('whale-big-fish-qa-', async (home) => {
const priorHome = process.env.DSH_HOME, priorTelemetry = process.env.DSH_TELEMETRY_DISABLED;
process.env.DSH_HOME = home; process.env.DSH_TELEMETRY_DISABLED = '1';
/** @type {any} */
let app;
/** @type {any} */
let browser;
/** @type {any} */
let page;
const signals = new Map(
  /** @type {const} */ (['SIGINT', 'SIGTERM']).map((signal) => [signal, new Set(process.listeners(signal))]),
);
await fs.mkdir(output, { recursive: true });
try {
  const { initProfile, loadLayeredEnv } = await load('@deepseek-ai/dsh-app-boot');
  const profile = path.join(home, 'profiles/big-fish-qa');
  initProfile(profile, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-whale', 'dsh-pad']);
  const whaleMount = ensureDesktopDshWhale({
    sourceDir: path.join(root, 'vendor/dsh-whale'),
    profileDir: profile,
    harnessRoot: runtime,
    enabled: true,
  });
  assert.equal(whaleMount.ok, true, whaleMount.error || 'ensureDesktopDshWhale failed');
  await fs.mkdir(path.join(profile, 'node_modules'), { recursive: true });
  await fs.symlink(path.join(root, 'vendor', 'dsh-pad'), path.join(profile, 'node_modules', 'dsh-pad'), 'junction');
  const manifestPath = path.join(profile, 'package.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  manifest.dependencies = { 'dsh-whale': `file:${whaleMount.runtimeDir}`, 'dsh-pad': `file:${path.join(root, 'vendor/dsh-pad')}` };
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  const server = net.createServer(); await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  await new Promise(resolve => server.close(() => resolve(undefined)));
  const disabled = ['hmr', 'client-hmr', 'session-telemetry-otel'];
  const patch = [...disabled.map(id => ({ id, disabled: true })),
    { id: 'agent-default-model', config: { provider: 'scripted', model: 'qa' } },
    { id: 'mcp-servers-file', config: { path: path.join(home, 'mcp.yaml'), watch: false } },
    { id: 'dsh-pad', config: { updateCheck: false } }];
  const patchFile = path.join(home, 'qa.patch.json'); await fs.writeFile(patchFile, JSON.stringify(patch));
  await fs.mkdir(path.join(home, 'dsh-pad'), { recursive: true });
  await fs.writeFile(path.join(home, 'dsh-pad/panels.json'), JSON.stringify({ version: 1, panels: [{ id: 'p_qa', version: 1, position: 0, collapsed: false, span: 1,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    definition: { title: '今日工作台', html: '<main style="padding:16px;font:14px system-ui"><strong>先完成重要的事</strong><p>面板与原有 dsh-pad 共用一份数据。</p><p id="readout">尚未读取</p><button onclick="this.textContent=\'已点击\'">检查交互</button></main>', css: '', script: 'dsh.onData(data => { document.querySelector("#readout").textContent = data.sources.check?.ok ? "已授权读数：" + data.sources.check.value.trim() : "尚未读取"; });', height: 'auto', sources: [{ id: 'check', kind: 'command', command: 'echo 42', parse: 'text', intervalSec: 60, timeoutMs: 5000 }] } }] }));
  const { runProfile, disposeProfileApplication } = await import(pathToFileURL(path.join(runtime, 'apps/cli/lib/profile-boot.js')).href);
  app = await runProfile({ environment: loadLayeredEnv('dsh'), profile: 'big-fish-qa', patchFiles: [patchFile], args: ['--no-open', '--host', '127.0.0.1', '--port', String(port)] });
  // This runner owns shutdown so its finally can reclaim the synthetic profile.
  for (const [signal, previous] of signals) for (const listener of process.listeners(signal)) if (!previous.has(listener)) process.removeListener(signal, listener);
  app.dispose = () => disposeProfileApplication(app.ctx);
  const { LlmAdapter } = await load('@deepseek-ai/dsh-llm');
  class Scripted extends LlmAdapter {
    /** @param {string} provider */
    async listModels(provider) { return [{ provider, id: 'qa', name: '本地验收模型' }]; }
    /** @param {string} provider @param {string} id */
    async resolveModel(provider, id) { return { provider, id, name: '本地验收模型' }; }
    /** @param {any} options */
    async *stream(options) {
      const request = JSON.stringify(options.messages);
      if (request.includes('等待停止')) {
        await new Promise(resolve => { if (options.signal?.aborted) resolve(undefined); else options.signal?.addEventListener('abort', () => resolve(undefined), { once: true }); });
        return;
      }
      const text = '已整理今日清单：检查布局、验证任务、确认面板。请人工确认成果。';
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  app.ctx.llm.registerAdapter(['scripted'], new Scripted());
  await seedQaWorkspace(app.ctx, home);
  const url = resolveQaEntryUrl(app.ctx, port);
  console.log(`QA_URL=${url}\nQA_HOME=${home}`);
  // --serve is useful for inspecting the same candidate, with cleanup on Ctrl+C.
  if (process.argv.includes('--serve')) await new Promise(resolve => { process.once('SIGINT', resolve); process.once('SIGTERM', resolve); });
  else {
    const playwright = createRequire(path.join(runtime, 'apps/web/package.json'))(arg('--playwright') ?? 'playwright');
    browser = await playwright.chromium.launch(resolveBrowserLaunchOptions(playwright, arg('--browser-executable')));
    page = await browser.newPage({ viewport: { width: 1440, height: 960 }, locale: 'zh-CN' });
    await page.route('**/open-in-app/apps', (/** @type {any} */ route) => route.fulfill({ json: { apps: ['finder', 'terminal'] } }));
    /** @type {string[]} */
    const errors = []; page.on('pageerror', (/** @type {Error} */ error) => errors.push(error.message));
    page.setDefaultTimeout(10000);
    await page.goto(url);
    await page.getByRole('button', { name: '继续', exact: true }).click();
    await page.waitForFunction(() => typeof (/** @type {any} */ (window)).__dshWhaleOpen === 'function');
    await page.getByText('你的大肥鱼队友', { exact: true }).waitFor();
    await page.getByRole('button', { name: '新建队友', exact: true }).waitFor();
    assert.equal(await page.locator('html[data-dsh-whale-mode]').count(), 0, 'legacy fullscreen overlay must not exist');
    const newBotDialog = page.getByRole('dialog', { name: '新建大肥鱼队友' });
    await page.waitForLoadState('networkidle').catch((/** @type {unknown} */ err) => {
      console.debug?.('big-fish-qa networkidle skipped:', err instanceof Error ? err.message : err);
    });
    await page.evaluate(() => /** @type {any} */ (window).__dshWhaleOpen());
    try {
      await newBotDialog.waitFor({ timeout: 5000 });
    } catch {
      await page.evaluate(() => /** @type {any} */ (window).__dshWhaleOpen());
      await newBotDialog.waitFor();
    }
    await newBotDialog.getByPlaceholder('给你的大肥鱼起个名字').fill('鲸鱼娘');
    await newBotDialog.getByRole('button', { name: '创建', exact: true }).click();
    await newBotDialog.waitFor({ state: 'detached' });

    await assertSupervisorHeaderContract(page, '鲸鱼娘');
    await auditFloatingTaskDeckAndSettings(page, output, '鲸鱼娘');

    const sessionPanelToggle = page.locator('[data-session-panel-toggle]');
    if (await sessionPanelToggle.isVisible().catch(() => false)) {
      if (await sessionPanelToggle.getAttribute('aria-expanded') !== 'true') {
        await sessionPanelToggle.click();
      }
      await page.locator('[data-session-panel] [data-row-part="body"]').filter({ hasText: '画布' }).click();
    } else {
      await page.locator('#dshpad-ball').click();
    }
    await page.getByText('今日工作台', { exact: true }).waitFor();
    await page.locator('.dshpad-root iframe').waitFor();
    const frame = page.frameLocator('.dshpad-root iframe');
    await frame.getByText('已授权读数：42', { exact: true }).waitFor();
    await frame.getByRole('button', { name: '检查交互' }).click();
    await frame.getByRole('button', { name: '已点击' }).waitFor();
    await page.screenshot({ path: path.join(output, 'panels-desktop.png') });

    await assertResponsiveBotLayout(page, output);

    await page.reload();
    await page.waitForFunction(() => typeof (/** @type {any} */ (window)).__dshWhaleOpen === 'function');
    await page.getByText('鲸鱼娘', { exact: true }).first().waitFor();
    await page.evaluate(() => /** @type {any} */ (window).__dshWhaleOpen());
    await assertSupervisorHeaderContract(page, '鲸鱼娘');
    await page.locator('[data-dsh-bots-conv-action="task-deck"]').click();
    const reloadedDeck = page.locator('aside[data-bot-task-deck="true"][data-state="open"]');
    await reloadedDeck.waitFor({ state: 'visible' });
    await reloadedDeck.locator('article[data-standing-kind="schedule"]').filter({ hasText: STANDING_TASK_TITLE }).first().waitFor({ state: 'visible' });
    assert.equal(await page.locator('html[data-dsh-whale-mode]').count(), 0);
    await page.close();
    page = null;
    const headerMatrix = await auditDesktopTabsHeaderMatrix(browser, {
      url,
      outputDir: path.join(output, 'header-alignment'),
      botName: '鲸鱼娘',
    });
    await fs.writeFile(path.join(output, 'browser-errors.json'), JSON.stringify(errors, null, 2));
    assert.deepEqual(errors, []);
    await fs.writeFile(path.join(output, 'result.json'), JSON.stringify({
      passed: true,
      checks: [
        'orca empty state and new bot modal via __dshWhaleOpen',
        'bot creation and supervisor home chat without legacy rightbar/home actions',
        'floating Task Deck (<aside>), golden-ratio cards, standing task create/toggle, Task Detail Modal Esc layering, and Teammate Overview',
        'full-page bot settings host=page without fullscreen overlay',
        'dsh-pad dock iframe authorization and interaction',
        '760px and 390px drawer, 768px compact sidebar, floating canvas, Task Deck access and desktop dark mode',
        'reload persistence of supervisor home chat and standing task deck card',
        `desktopTabs header alignment matrix (${headerMatrix.length}/${headerMatrix.length} zh-CN/en-US light/dark)`,
      ],
      model: 'local scripted adapter; no external model calls',
    }, null, 2));
    console.log(`Big Fish UI QA passed; evidence: ${output}`);
  }
} catch (error) {
  if (page && !page.isClosed()) await page.screenshot({ path: path.join(output, 'failure.png') });
  throw error;
} finally {
  await browser?.close();
  await app?.dispose?.();
  if (priorHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = priorHome;
  if (priorTelemetry === undefined) delete process.env.DSH_TELEMETRY_DISABLED; else process.env.DSH_TELEMETRY_DISABLED = priorTelemetry;
}
});
