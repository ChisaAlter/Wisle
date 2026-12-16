#!/usr/bin/env node
/**
 * Real-browser DOM + rendered pixel ink-center alignment QA for the desktop
 * single-row 44px conversation header (bot chrome + host trailing controls)
 * across `zh-CN` / `en-US` and `light` / `dark` themes.
 *
 * Usage:
 *   npm run qa:header-alignment [-- --output <dir>] [-- --runtime-root <dir>] [-- --allow-stale]
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withOwnedTempDir } from '../src/shared/fs-safe.js';
import { checkHarnessClientFreshness } from './check-harness-client-freshness.mjs';
import { newestMtime, shouldBuildDshWhaleClient } from './build-dsh-whale-client.mjs';
import {
  auditHeaderAlignment,
  collectHeaderRowDomMetrics,
  formatHeaderAlignmentReport,
} from './lib/header-alignment-audit.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const localRequire = createRequire(import.meta.url);

/**
 * Verify built Harness & `dsh-whale` client bundles are fresh before running visual QA.
 * @param {string} rootDir
 * @param {string} runtimeRoot
 * @param {{ allowStale?: boolean }} [options]
 * @returns {Promise<string[]>}
 */
export async function verifyClientBundleFreshness(rootDir, runtimeRoot, options = {}) {
  /** @type {string[]} */
  const problems = [];
  const harnessProblems = await checkHarnessClientFreshness(rootDir, { harnessDir: runtimeRoot });
  problems.push(...harnessProblems);

  const whaleRoot = path.join(rootDir, 'vendor', 'dsh-whale');
  const whaleSrc = path.join(whaleRoot, 'src');
  const whaleBundle = path.join(whaleRoot, 'client', 'client.js');
  if (existsSync(whaleSrc)) {
    const sourceMtime = newestMtime(whaleSrc);
    const outputMtime = existsSync(whaleBundle) ? statSync(whaleBundle).mtimeMs : 0;
    if (shouldBuildDshWhaleClient({ sourceMtime, outputMtime })) {
      problems.push('vendor/dsh-whale/client/client.js: stale relative to src/ (run `npm run prepare:dsh-whale-client`)');
    }
  }
  if (problems.length > 0 && !options.allowStale) {
    throw new Error(
      `Refusing to audit stale client bundles (${problems.length} issue(s)); rebuild first or pass --allow-stale:\n`
      + problems.map((p) => `  - ${p}`).join('\n'),
    );
  }
  if (problems.length > 0) {
    console.warn(`[qa:header-alignment] WARNING (--allow-stale):\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  }
  return problems;
}

/**
 * Wait for web fonts, transitions, and two animation frames to settle before capture.
 * @param {any} page
 */
async function waitForLayoutSettled(page) {
  await page.evaluate(async () => {
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
    await Promise.allSettled(
      document.getAnimations()
        .filter((anim) => anim.effect?.getComputedTiming().endTime !== Infinity)
        .map((anim) => anim.finished),
    );
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

/**
 * Open a bot conversation in `desktopTabs` mode and audit DOM + rendered pixel ink alignment
 * across a `zh-CN` / `en-US` × `light` / `dark` matrix on the provided Playwright `browser`.
 * @param {any} browser
 * @param {{
 *   url: string,
 *   outputDir: string,
 *   botName: string,
 *   locales?: readonly string[],
 *   themes?: readonly ('light' | 'dark')[],
 * }} options
 */
export async function auditDesktopTabsHeaderMatrix(browser, options) {
  const locales = options.locales ?? ['zh-CN', 'en-US'];
  const themes = options.themes ?? ['light', 'dark'];
  await fs.mkdir(options.outputDir, { recursive: true });
  /** @type {Array<{ name: string, locale: string, theme: string, ok: boolean, violations: string[], measurements: ReturnType<typeof auditHeaderAlignment>['measurements'] }>} */
  const results = [];

  for (const locale of locales) {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 2,
      locale,
    });
    page.setDefaultTimeout(15_000);
    await page.addInitScript(() => {
      window.localStorage.setItem('dsh.desktop.shellMode.v1', 'tabs');
      document.addEventListener('DOMContentLoaded', () => {
        document.documentElement.dataset.desktopTabs = 'true';
      }, { once: true });
    });
    await page.route('**/open-in-app/apps', (/** @type {any} */ route) => route.fulfill({
      json: { apps: ['finder', 'terminal'] },
    }));
    try {
      await page.goto(options.url, { waitUntil: 'load' });
      const continueBtn = page.getByRole('button', { name: /^(继续|Continue)$/ });
      if (await continueBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
        await continueBtn.click();
      }
      await page.waitForFunction(() => typeof (/** @type {any} */ (window)).__dshWhaleOpen === 'function');
      await page.getByText(options.botName, { exact: true }).first().waitFor();
      await page.evaluate(() => (/** @type {any} */ (window)).__dshWhaleOpen());
      const header = page.locator('[data-dsh-header][data-desktop-single-header="true"]').first();
      await header.waitFor({ state: 'visible' });
      await header.locator('[data-dsh-bots-conv-leading]').waitFor({ state: 'visible' });
      await header.locator('[data-dsh-bots-conv-action="home"]').waitFor({ state: 'visible' });
      await header.locator('[data-panel-toggle="rightbar"]').waitFor({ state: 'visible' });
      // Wait briefly for the directory opener split pill when open-in-app is mounted.
      await header.locator('[data-open-target="directory"]').waitFor({ state: 'visible', timeout: 5000 }).catch((/** @type {unknown} */ err) => {
        console.debug?.('header-alignment: open-in-app pill not mounted:', err instanceof Error ? err.message : String(err));
      });

      for (const theme of themes) {
        const caseName = `${locale}-${theme}`;
        await page.emulateMedia({ colorScheme: theme });
        if (theme === 'dark') {
          await page.locator('body[data-ds-dark-theme]').waitFor({ timeout: 5000 });
        } else {
          await page.locator('body:not([data-ds-dark-theme])').waitFor({ timeout: 5000 });
        }
        await waitForLayoutSettled(page);
        const snapshot = await page.evaluate(collectHeaderRowDomMetrics, {
          headerSelector: '[data-dsh-header][data-desktop-single-header="true"]',
        });
        const pngBuf = await header.screenshot({ animations: 'disabled' });
        await fs.writeFile(path.join(options.outputDir, `header-${caseName}.png`), pngBuf);
        const audit = auditHeaderAlignment(pngBuf, snapshot);
        console.log(formatHeaderAlignmentReport(caseName, audit));
        results.push({
          name: caseName,
          locale,
          theme,
          ok: audit.ok,
          violations: audit.violations,
          measurements: audit.measurements,
        });
      }
    } finally {
      await page.close();
    }
  }

  const reportPath = path.join(options.outputDir, 'header-alignment-report.json');
  await fs.writeFile(reportPath, `${JSON.stringify({ passed: results.every((r) => r.ok), results }, null, 2)}\n`);
  const failed = results.filter((r) => !r.ok);
  if (failed.length > 0) {
    const summary = failed.map((f) => `${f.name}: ${f.violations.join('; ')}`).join('\n');
    throw new Error(`Header alignment audit failed in ${failed.length}/${results.length} matrix cell(s):\n${summary}`);
  }
  return results;
}

/** @param {string} name */
function cliArg(name) {
  const idx = process.argv.indexOf(name);
  return idx < 0 ? undefined : process.argv[idx + 1];
}

/** @returns {Promise<number>} */
async function reserveEphemeralPort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  await new Promise((resolve) => server.close(() => resolve(undefined)));
  return port;
}

/** @param {any} ctx @param {number} port */
function resolveEntryUrl(ctx, port) {
  const baseUrl = `http://127.0.0.1:${port}/`;
  /** @type {Array<{ url?: string, open?: boolean }>} */
  const entryUrls = [];
  ctx.emit(ctx.webServer, 'webserver/entry-url', baseUrl, entryUrls);
  return entryUrls.find((e) => e?.open)?.url ?? entryUrls[0]?.url ?? baseUrl;
}

/**
 * Resolve Playwright Chromium launch options: prefer explicit path, then Playwright's
 * bundled Chromium (CI default), falling back to an installed system Chrome/Edge locally.
 * @param {any} playwright
 * @param {string | undefined} explicitExec
 */
function resolveChromiumLaunchOptions(playwright, explicitExec) {
  if (explicitExec) return { executablePath: explicitExec, headless: true };
  try {
    const bundled = playwright.chromium.executablePath();
    if (bundled && existsSync(bundled)) return { headless: true };
  } catch (err) {
    console.debug?.('header-alignment: playwright executablePath probe failed:', err instanceof Error ? err.message : String(err));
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
  const found = candidates.find((p) => existsSync(p));
  if (found) return { executablePath: found, headless: true };
  return { headless: true };
}

/**
 * Seed one `鱼鱼` bot in the isolated profile so the exact bot conversation header can be audited.
 * @param {any} browser
 * @param {string} url
 * @param {string} botName
 */
async function seedBotInProfile(browser, url, botName) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' });
  page.setDefaultTimeout(15_000);
  await page.route('**/open-in-app/apps', (/** @type {any} */ route) => route.fulfill({
    json: { apps: ['finder', 'terminal'] },
  }));
  try {
    await page.goto(url, { waitUntil: 'load' });
    const continueBtn = page.getByRole('button', { name: '继续', exact: true });
    if (await continueBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
      await continueBtn.click();
    }
    await page.waitForFunction(() => typeof (/** @type {any} */ (window)).__dshWhaleOpen === 'function');
    const dialog = page.getByRole('dialog', { name: '新建大肥鱼队友' });
    await page.evaluate(() => (/** @type {any} */ (window)).__dshWhaleOpen());
    try {
      await dialog.waitFor({ timeout: 5000 });
    } catch {
      await page.evaluate(() => (/** @type {any} */ (window)).__dshWhaleOpen());
      await dialog.waitFor();
    }
    await dialog.getByPlaceholder('给你的大肥鱼起个名字').fill(botName);
    await dialog.getByRole('button', { name: '创建', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    await page.locator('[data-dsh-bots-conv-leading]').waitFor({ state: 'visible' });
  } finally {
    await page.close();
  }
}

async function runCli() {
  const runtimeRoot = path.resolve(cliArg('--runtime-root') ?? path.join(REPO_ROOT, 'vendor', 'deepseek-harness'));
  const outputDir = path.resolve(cliArg('--output') ?? path.join(os.tmpdir(), 'wisle-header-alignment-qa'));
  const allowStale = process.argv.includes('--allow-stale');
  await verifyClientBundleFreshness(REPO_ROOT, runtimeRoot, { allowStale });

  const { ensureDesktopDshWhale } = localRequire(path.join(REPO_ROOT, 'src', 'main', 'dsh-whale-desktop.js'));
  const cliRequire = createRequire(path.join(runtimeRoot, 'apps', 'cli', 'package.json'));
  const load = (/** @type {string} */ mod) => import(pathToFileURL(cliRequire.resolve(mod)).href);

  await withOwnedTempDir('wisle-header-align-qa-', async (/** @type {string} */ home) => {
    const priorHome = process.env.DSH_HOME;
    const priorTelemetry = process.env.DSH_TELEMETRY_DISABLED;
    process.env.DSH_HOME = home;
    process.env.DSH_TELEMETRY_DISABLED = '1';
    /** @type {any} */
    let app;
    /** @type {any} */
    let browser;
    const signals = new Map(
      /** @type {const} */ (['SIGINT', 'SIGTERM']).map((sig) => [sig, new Set(process.listeners(sig))]),
    );
    try {
      const { initProfile, loadLayeredEnv } = await load('@deepseek-ai/dsh-app-boot');
      const profile = path.join(home, 'profiles', 'header-align-qa');
      initProfile(profile, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-whale']);
      const whaleMount = ensureDesktopDshWhale({
        sourceDir: path.join(REPO_ROOT, 'vendor', 'dsh-whale'),
        profileDir: profile,
        harnessRoot: runtimeRoot,
        enabled: true,
      });
      assert.equal(whaleMount.ok, true, whaleMount.error || 'ensureDesktopDshWhale failed');
      const manifestPath = path.join(profile, 'package.json');
      const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
      manifest.dependencies = { 'dsh-whale': `file:${whaleMount.runtimeDir}` };
      await fs.writeFile(manifestPath, JSON.stringify(manifest));

      const port = await reserveEphemeralPort();
      const patch = [
        { id: 'hmr', disabled: true },
        { id: 'client-hmr', disabled: true },
        { id: 'session-telemetry-otel', disabled: true },
        { id: 'agent-default-model', config: { provider: 'scripted', model: 'qa' } },
        { id: 'mcp-servers-file', config: { path: path.join(home, 'mcp.yaml'), watch: false } },
      ];
      const patchFile = path.join(home, 'qa.patch.json');
      await fs.writeFile(patchFile, JSON.stringify(patch));

      const { runProfile, disposeProfileApplication } = await import(
        pathToFileURL(path.join(runtimeRoot, 'apps', 'cli', 'lib', 'profile-boot.js')).href
      );
      app = await runProfile({
        environment: loadLayeredEnv('dsh'),
        profile: 'header-align-qa',
        patchFiles: [patchFile],
        args: ['--no-open', '--host', '127.0.0.1', '--port', String(port)],
      });
      for (const [sig, prev] of signals) {
        for (const listener of process.listeners(sig)) {
          if (!prev.has(listener)) process.removeListener(sig, listener);
        }
      }
      app.dispose = () => disposeProfileApplication(app.ctx);
      const { LlmAdapter } = await load('@deepseek-ai/dsh-llm');
      class Scripted extends LlmAdapter {
        async listModels(/** @type {string} */ provider) {
          return [{ provider, id: 'qa', name: 'Header QA Model' }];
        }
        async resolveModel(/** @type {string} */ provider, /** @type {string} */ id) {
          return { provider, id, name: 'Header QA Model' };
        }
        async *stream() {
          yield { type: 'finish', reason: { kind: 'stop' } };
        }
      }
      app.ctx.llm.registerAdapter(['scripted'], new Scripted());

      const url = resolveEntryUrl(app.ctx, port);
      const webRequire = createRequire(path.join(runtimeRoot, 'apps', 'web', 'package.json'));
      const playwright = webRequire(cliArg('--playwright') ?? 'playwright');
      const browserExec = cliArg('--browser-executable') ?? process.env.DSH_BROWSER_EXECUTABLE;
      browser = await playwright.chromium.launch(resolveChromiumLaunchOptions(playwright, browserExec));

      const botName = '鱼鱼';
      await seedBotInProfile(browser, url, botName);
      await auditDesktopTabsHeaderMatrix(browser, { url, outputDir, botName });
      console.log(`Header alignment QA passed (4/4 matrix cells); evidence: ${outputDir}`);
    } finally {
      await browser?.close();
      await app?.dispose?.();
      if (priorHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = priorHome;
      if (priorTelemetry === undefined) delete process.env.DSH_TELEMETRY_DISABLED;
      else process.env.DSH_TELEMETRY_DISABLED = priorTelemetry;
    }
  });
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  runCli().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
