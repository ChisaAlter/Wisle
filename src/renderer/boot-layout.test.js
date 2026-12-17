'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { electronTestEnv, terminateChild } = require('../../scripts/lib/electron-sandbox.cjs');
const { electronBinary, prerequisiteSkip, requirePrerequisite } = require('../../scripts/lib/test-prerequisites.cjs');

const ELECTRON = electronBinary();
const electron = ELECTRON.binary;

const CHILD_SOURCE = `'use strict';
const { app, BrowserWindow } = require('electron');
const path = require('node:path');

const [userDataDir, bootFile] = process.argv.slice(2);
app.setPath('userData', userDataDir);
app.on('window-all-closed', (event) => event.preventDefault());

async function measure(width, height) {
  const win = new BrowserWindow({
    width,
    height,
    useContentSize: true,
    frame: false,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  await win.loadFile(bootFile);
  await win.webContents.executeJavaScript(
    'document.fonts.ready.then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))',
  );
  const metrics = await win.webContents.executeJavaScript(\`(() => {
    const brand = document.querySelector('.brand');
    const sub = document.querySelector('.brand-sub');
    const sr = brand && brand.querySelector('.brand-sr');
    const word = brand && brand.querySelector('svg.brand-word');
    const glyphs = word && word.querySelector('.brand-glyphs');
    let titleText;
    let titleWidth;
    let titleBottom;
    if (word && glyphs) {
      const wordRect = word.getBoundingClientRect();
      const vb = word.viewBox && word.viewBox.baseVal;
      const scaleX = vb && vb.width > 0 ? wordRect.width / vb.width : 1;
      const glyphLength = typeof glyphs.getComputedTextLength === 'function' ? glyphs.getComputedTextLength() : 0;
      const srText = sr ? sr.textContent.trim() : '';
      const glyphText = glyphs.textContent.trim();
      titleText = srText && srText === glyphText ? srText : (srText + '|' + glyphText);
      titleWidth = glyphLength > 0 ? glyphLength * scaleX : wordRect.width;
      titleBottom = wordRect.bottom;
    } else {
      const titleNode = brand && brand.firstChild;
      const titleRange = document.createRange();
      titleRange.selectNodeContents(titleNode);
      const titleRect = titleRange.getBoundingClientRect();
      titleText = titleNode.textContent;
      titleWidth = titleRect.width;
      titleBottom = titleRect.bottom;
    }
    const subRange = document.createRange();
    subRange.selectNodeContents(sub.firstChild);
    const subRect = subRange.getBoundingClientRect();
    const statusRect = document.getElementById('status').getBoundingClientRect();
    const horizonRect = document.querySelector('.horizon').getBoundingClientRect();
    const actionsRect = document.getElementById('actions').getBoundingClientRect();
    const tickerEl = document.getElementById('ticker');
    const tickerRect = document.getElementById('ticker-inner').getBoundingClientRect();
    const readBrand = () => {
      const r = brand.getBoundingClientRect();
      return { x: Number(r.x.toFixed(2)), y: Number(r.y.toFixed(2)), width: Number(r.width.toFixed(2)), height: Number(r.height.toFixed(2)) };
    };
    const brandInitial = readBrand();
    // Simulate a verbose startup error with collapsible stack detail in the unified bottom popup.
    const longStack = Array.from({ length: 30 }, (_, i) => '    at frame' + i + ' (file:///C:/app/chunk-' + i + '.js:' + (i + 1) + ':5)').join(String.fromCharCode(10));
    if (typeof showFailure === 'function') {
      showFailure('运行组件文件缺失（public-url-D_dMK-yI.js），请重新构建或重新安装 Wisle。', 'Error [ERR_MODULE_NOT_FOUND]' + String.fromCharCode(10) + longStack);
    }
    const tickerCollapsedRect = document.getElementById('ticker-inner').getBoundingClientRect();
    const brandErrorCollapsed = readBrand();
    const toggleBtn = document.getElementById('failure-toggle');
    if (toggleBtn && !toggleBtn.hidden) toggleBtn.click();
    const tickerExpandedRect = document.getElementById('ticker-inner').getBoundingClientRect();
    const brandErrorExpanded = readBrand();
    const collapseBtn = document.getElementById('ticker-collapse');
    if (collapseBtn) collapseBtn.click();
    const tickerFoldedRect = document.getElementById('ticker-inner').getBoundingClientRect();
    const brandErrorFolded = readBrand();
    return {
      width: window.innerWidth,
      height: window.innerHeight,
      titleText,
      titleWidth: Number(titleWidth.toFixed(2)),
      titleBottom: Number(titleBottom.toFixed(2)),
      subText: sub.textContent,
      subWidth: Number(subRect.width.toFixed(2)),
      subTop: Number(subRect.top.toFixed(2)),
      statusBottom: Number(statusRect.bottom.toFixed(2)),
      horizonTop: Number(horizonRect.top.toFixed(2)),
      actionsBottom: Number(actionsRect.bottom.toFixed(2)),
      tickerMode: tickerEl ? tickerEl.dataset.mode : '',
      tickerTop: Number(tickerRect.top.toFixed(2)),
      tickerCollapsedTop: Number(tickerCollapsedRect.top.toFixed(2)),
      tickerExpandedTop: Number(tickerExpandedRect.top.toFixed(2)),
      tickerFoldedHeight: Number(tickerFoldedRect.height.toFixed(2)),
      hasFailureCard: Boolean(document.getElementById('failure-card')),
      toastCount: document.querySelectorAll('.shell-feedback-toast').length,
      brandInitial,
      brandErrorCollapsed,
      brandErrorExpanded,
      brandErrorFolded,
      fontSize: getComputedStyle(glyphs || brand).fontSize,
    };
  })()\`);
  win.destroy();
  return metrics;
}

app.whenReady().then(async () => {
  try {
    const cases = [
      await measure(1280, 800),
      await measure(960, 640),
    ];
    console.log('BOOT_LAYOUT_RESULT:' + JSON.stringify(cases));
  } catch (error) {
    console.error(error && error.stack ? error.stack : String(error));
    process.exitCode = 1;
  } finally {
    app.quit();
  }
});
`;

test('real Electron: boot page title Wisle renders wider than subtitle across regular and short viewports', { skip: prerequisiteSkip(ELECTRON) }, async (t) => {
  requirePrerequisite(t, ELECTRON);
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshd-boot-layout-'));
  const userDataDir = path.join(fixtureDir, 'user-data');
  const childScript = path.join(fixtureDir, 'measure-boot.cjs');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(childScript, CHILD_SOURCE, 'utf8');
  t.after(() => fs.rmSync(fixtureDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));

  const bootFile = path.join(__dirname, 'boot.html');
  const cases = await new Promise((resolve, reject) => {
    const child = spawn(
      electron,
      [childScript, userDataDir, bootFile],
      {
        env: electronTestEnv(electron, { ...process.env, ELECTRON_RUN_AS_NODE: undefined }),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void terminateChild(child).then(() => reject(new Error('boot layout fixture timeout')));
    }, 30000);
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (timedOut) return;
      const line = stdout.split(/\r?\n/).find((text) => text.startsWith('BOOT_LAYOUT_RESULT:'));
      if (code !== 0 || !line) {
        return reject(new Error(`boot layout fixture ${code}: ${stderr}\n${stdout}`));
      }
      try {
        resolve(JSON.parse(line.slice('BOOT_LAYOUT_RESULT:'.length)));
      } catch (error) {
        reject(error);
      }
    });
  });

  for (const item of cases) {
    assert.equal(item.titleText, 'Wisle');
    assert.equal(item.subText, 'BASED ON DEEPSEEK HARNESS');
    assert.ok(
      item.titleWidth > item.subWidth,
      `expected boot title (${item.titleWidth}px @ ${item.fontSize}) to be wider than subtitle (${item.subWidth}px) at ${item.width}x${item.height}`,
    );
    assert.ok(
      item.subTop > item.titleBottom,
      `expected subtitle top (${item.subTop}px) below title bottom (${item.titleBottom}px) at ${item.width}x${item.height}`,
    );
    assert.ok(
      item.horizonTop > item.statusBottom,
      `expected status bottom (${item.statusBottom}px) above horizon (${item.horizonTop}px) at ${item.width}x${item.height}`,
    );
    assert.equal(item.hasFailureCard, false, 'mid-ocean #failure-card must not exist');
    assert.equal(item.toastCount, 0, 'boot screen must not spawn separate corner toasts');
    assert.deepEqual(item.brandErrorCollapsed, item.brandInitial, `brand geometry must stay immutable in error popup at ${item.width}x${item.height}`);
    assert.deepEqual(item.brandErrorExpanded, item.brandInitial, `brand geometry must stay immutable with expanded detail at ${item.width}x${item.height}`);
    assert.deepEqual(item.brandErrorFolded, item.brandInitial, `brand geometry must stay immutable when folded at ${item.width}x${item.height}`);
    assert.ok(
      item.tickerCollapsedTop > item.actionsBottom,
      `expected bottom error popup top (${item.tickerCollapsedTop}px) below actions bottom (${item.actionsBottom}px) at ${item.width}x${item.height}`,
    );
    assert.ok(
      item.tickerExpandedTop > item.actionsBottom,
      `expected expanded detail bottom popup top (${item.tickerExpandedTop}px) below actions bottom (${item.actionsBottom}px) at ${item.width}x${item.height}`,
    );
    assert.ok(
      item.tickerFoldedHeight <= 40,
      `expected folded bottom error pill to stay compact (${item.tickerFoldedHeight}px) at ${item.width}x${item.height}`,
    );
  }
});
