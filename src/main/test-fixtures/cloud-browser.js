'use strict';

const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { harnessRoot } = require('./cloud-desktop');

function browserConfig() {
  const executable = process.env.WISLE_CLOUD_TEST_CHROMIUM;
  if (!fs.existsSync(path.join(harnessRoot, 'apps/web/dist/index.html'))) return { missing: 'Harness client needs npm run setup' };
  const localRequire = createRequire(path.join(harnessRoot, 'apps/web/package.json'));
  let playwright;
  try { playwright = localRequire.resolve('playwright'); } catch {
    return { missing: 'Harness Playwright needs npm run setup' };
  }
  const { chromium } = localRequire(playwright);
  if (executable) return { chromium, executablePath: executable };
  const executablePath = [
    chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium',
  ].find(file => fs.existsSync(file));
  if (!executablePath) return { missing: 'Set WISLE_CLOUD_TEST_CHROMIUM or install Playwright Chromium' };
  return { chromium, executablePath };
}

function initPage({ names, origin }) {
  if (location.origin !== origin || window.top !== window) return;
  const listeners = new Set();
  window.updateCloud = event => { for (const listener of listeners) listener(event); };
  const cloudV2 = Object.fromEntries(names.map(name => [name, arg => window.callCloud(name, arg)]));
  cloudV2.onStateChanged = listener => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  window.shell = { cloudV2 };
}

// Installs before any renderer plugin. Save transient additions as well as
// checking the settled DOM. A row removed immediately can still flash.
function observeFeedback(origin) {
  if (location.origin !== origin || window.top !== window) return;
  window.flash = [];
  const retired = [
    '[data-dshc-toast-slot]', '.dshc-toast-slot', '[data-dsh-toast-stack]', '[data-dsh-toast]',
    '.dsh-bots-toasts', '[data-toast-stack]', '.shell-feedback-stack', '.dsh-acp-banner-stack',
    '[data-radix-toast-viewport]', '[data-sonner-toaster]', '[data-snackbar]', '[data-slot="toast"]',
  ].join(',');
  const feedback = [
    '[data-dsh-feedback]', '[data-dsh-feedback-region]', '[data-dshc-issue]', '[data-dshc-strip]',
    '#feedback-region', '.feedback-row', '.bots-pending-action',
    '[role="alert"]', '[role="status"]', '[aria-live="polite"]', '[aria-live="assertive"]',
  ].join(',');
  const owner = [
    '[data-composer-dock-slot]', '[data-composer-seat]', '[data-dsh-frame-region]', '[data-dsh-frame]',
    '[role="dialog"]', '[role="alertdialog"]', '[role="menu"]', '[data-dshc-settings]', '[data-conversation-scroll]',
  ].join(',');
  const inspectRow = row => {
    const style = getComputedStyle(row);
    const clipped = style.clipPath === 'inset(50%)' || style.clip === 'rect(0px, 0px, 0px, 0px)';
    if (clipped && row.offsetWidth <= 1 && row.offsetHeight <= 1) return;
    // A static child inside a floating stack is still an overlay. Stop at
    // the owning surface, which may itself be a dialog, menu or dock.
    for (let item = row; item && !item.matches(owner); item = item.parentElement) {
      // The mobile application itself follows the visual viewport when
      // the keyboard moves it. Only a full-screen root can own the row.
      if (item.matches('body > #phone.phone')) {
        const bounds = item.getBoundingClientRect();
        const viewport = window.visualViewport;
        if (Math.abs(bounds.left) <= 1 && Math.abs(bounds.width - innerWidth) <= 1 &&
          Math.abs(bounds.top - (viewport?.offsetTop ?? 0)) <= 1 &&
          Math.abs(bounds.height - (viewport?.height ?? innerHeight)) <= 1) break;
      }
      const position = getComputedStyle(item).position;
      if (['absolute', 'fixed', 'sticky'].includes(position)) {
        window.flash.push('floating feedback ' + (item.getAttribute('class') || item.tagName));
        break;
      }
    }
  };
  const inspect = node => {
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    if (node.matches(retired) || node.querySelector(retired)) window.flash.push('retired feedback host');
    const rows = [...node.querySelectorAll(feedback)];
    if (node.matches(feedback)) rows.push(node);
    for (const row of rows) inspectRow(row);
  };
  window.checkInlineLayout = () => document.querySelectorAll(feedback).forEach(inspectRow);
  // Reusing a previously inline status inside a repositioned container
  // must be observable even if no node is added during the animation.
  new MutationObserver(records => {
    const changed = new Set();
    for (const record of records) {
      if (record.type === 'attributes') changed.add(record.target);
      else for (const node of record.addedNodes) changed.add(node);
    }
    for (const node of changed) inspect(node);
  }).observe(document, {
    childList: true, subtree: true, attributes: true,
    attributeFilter: [
      'role', 'aria-live', 'class', 'style', 'data-slot', 'data-snackbar', 'data-dshc-toast-slot', 'data-dsh-toast',
      'data-dsh-toast-stack', 'data-toast-stack', 'data-radix-toast-viewport', 'data-sonner-toaster',
      'data-dsh-feedback', 'data-dsh-feedback-region', 'data-dshc-issue', 'data-dshc-strip',
    ],
  });
}

async function openRenderer(desktop, options) {
  const { ipc, ready } = desktop;
  const origin = new URL(ready.baseUrl).origin;
  const browser = await options.chromium.launch({
    executablePath: options.executablePath, headless: true,
    args: ['--no-first-run', '--disable-background-networking'],
  });
  try {
    const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1320, height: 860 } });
    const [name, value] = ready.authenticationCookie.split('=');
    await context.addCookies([{ name, value, url: origin, httpOnly: true }]);
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    const errors = [], events = [], replies = [];
    page.on('pageerror', error => errors.push(error.message));
    const names = Object.keys(ipc).filter(key => !key.startsWith('on'));
    await page.exposeFunction('callCloud', async (method, arg) => {
      assert.ok(names.includes(method), method);
      if (method === 'dataRequest' && arg.action === 'upload') arg.bytes = Object.values(arg.bytes);
      const result = await ipc[method](arg);
      if (method === 'transferRespond' && arg.stage === 'ui_hydrated') replies.push({ ...arg, accepted: result.ok });
      return result;
    });
    const unsubscribe = ipc.onStateChanged(next => {
      if (next.transferEvent) events.push(next.transferEvent);
      void page.evaluate(event => window.updateCloud?.(event), next).catch(error => {
        if (!page.isClosed()) errors.push(error.message);
      });
    });
    await page.addInitScript(observeFeedback, origin);
    await page.addInitScript(initPage, { names, origin });
    await page.goto(ready.baseUrl);
    await page.waitForFunction(() => Boolean(window.__DSH_CLOUD_V2_SWITCH__));
    const proceed = page.getByText('继续', { exact: true }).first();
    const trigger = page.locator('[data-dshc-target-trigger]:visible').last();
    // A new profile renders the composer before the onboarding coordinator
    // mounts. Complete that first-run step through its actual control.
    await proceed.click();
    await proceed.waitFor({ state: 'hidden' });
    await trigger.waitFor();
    return {
      page, trigger, events, replies,
      async choose(kind) {
        await trigger.click();
        await page.locator(`[data-dshc-pick="${kind}"]:visible`).first().click();
      },
      async send(message) {
        const editor = page.locator('[contenteditable="true"]:visible').last();
        await editor.click();
        await page.keyboard.insertText(message);
        await page.keyboard.press('Enter');
        // An optimistic draft in the editor is not evidence of delivery.
        await page.locator('[data-conversation-scroll]:visible').last().getByText(message, { exact: true }).last().waitFor();
        await page.waitForFunction(() => {
          const active = [...document.querySelectorAll('[contenteditable="true"]')].findLast(el => el.getClientRects().length);
          return active && !active.innerText.trim();
        });
      },
      async checkFeedback() {
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        assert.deepEqual(await page.evaluate(() => {
          window.checkInlineLayout();
          return [...new Set(window.flash)];
        }), []);
        assert.deepEqual(errors, []);
      },
      async close() { unsubscribe(); await browser.close(); },
    };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

async function switchLocation(ui, kind, choose = () => ui.choose(kind)) {
  const at = ui.events.length;
  const start = performance.now();
  await choose();
  const terminal = ['COMPLETED', 'ROLLED_BACK', 'CONFIRMING', 'COMMITTED_UNHEALTHY', 'ROLLING_BACK'];
  while (!ui.events.slice(at).some(event => terminal.includes(event.state))) {
    if (performance.now() - start > 25_000) {
      assert.fail('Switch to ' + kind + ' stalled at ' + ui.events.at(-1)?.state);
    }
    await delay(20);
  }
  const end = ui.events.at(-1);
  assert.equal(end.state, 'COMPLETED', end.lastErrorCode);
  assert.equal(end.canCancel, false);
  const states = ui.events.slice(at);
  assert.ok(states.some(event => event.state === 'PREFLIGHT' && event.canCancel));
  assert.ok(states.some(event => event.state === 'COMMITTING' && !event.canCancel));
  await ui.page.locator(`[data-dshc-target-trigger="dshc_composer_${end.targetClientSessionKey}"]:visible`).first().waitFor();
  const reply = ui.replies.find(row => row.opId === end.opId);
  assert.equal(reply?.accepted, true);
  assert.equal(reply.hydrated, true);
  assert.equal(reply.clientSessionKey, end.targetClientSessionKey);
  assert.equal(reply.targetKey, end.dstTargetKey);
  assert.ok(reply.appliedSeq >= end.targetThroughSeq);
  assert.equal(reply.resolvedModelId, 'deepseek-official/deepseek-flash');
  return end;
}

module.exports = { browserConfig, observeFeedback, openRenderer, switchLocation };
