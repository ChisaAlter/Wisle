'use strict';

// Real-Electron feedback regression: button busy/done preserves width,
// errors render inline under check button without hijacking confirm dialog.
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { waitForDom } = require('./fixture-wait.cjs');

const root = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'whale-feedback-'));
app.setPath('userData', root);
app.on('window-all-closed', () => {});

let checkMode = 'current';
let resolveCheck = null;
ipcMain.handle('shell:get-config', () => ({ launcherTheme: 'light', locale: 'zh', downloadRoute: 'cnb' }));
ipcMain.handle('shell:get-render-mode', () => false);
ipcMain.handle('shell:window-state', () => ({ maximized: false, fullscreen: false }));
ipcMain.handle('shell:components-list', () => ({ components: [] }));
ipcMain.handle('shell:launcher-status', () => ({
  ok: true,
  version: '0.3.19',
  downloadRoute: 'cnb',
  routes: [{ id: 'cnb', label: 'CNB', detail: '国内镜像', verified: true }],
  desktop: { state: 'ready' },
  config: { launcherTheme: 'light', locale: 'zh', downloadRoute: 'cnb' },
}));
ipcMain.handle('shell:check-update', () => new Promise((resolve) => {
  resolveCheck = () => {
    if (checkMode === 'current') resolve({ status: 'current', currentVersion: '0.3.19' });
    else resolve({ status: 'error', message: 'ETIMEDOUT' });
  };
}));

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1060,
    height: 660,
    show: false,
    frame: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      additionalArguments: ['--dshd-shell-role=launcher'],
    },
  });
  await win.loadFile(path.join(__dirname, 'launcher.html'));
  const js = (s) => win.webContents.executeJavaScript(s);

  await waitForDom(js, "Boolean(document.getElementById('btn-check-update'))");
  const widthBefore = await js("document.getElementById('btn-check-update').getBoundingClientRect().width");

  checkMode = 'current';
  await js("document.getElementById('btn-check-update').click()");
  await waitForDom(js, "document.getElementById('btn-check-update').getAttribute('aria-busy') === 'true'");
  const widthBusy = await js("document.getElementById('btn-check-update').getBoundingClientRect().width");
  resolveCheck();
  await waitForDom(js, "document.getElementById('btn-check-update').textContent.includes('已是最新')");
  const modalOpenOnCurrent = await js("Boolean(document.getElementById('app-confirm'))");

  checkMode = 'error';
  await js("document.getElementById('btn-check-update').click()");
  await waitForDom(js, "document.getElementById('btn-check-update').getAttribute('aria-busy') === 'true'");
  resolveCheck();
  await waitForDom(js, "Boolean(document.querySelector('[data-update-fail]'))");
  const errorText = await js("document.querySelector('[data-update-fail]').textContent");
  const modalOpenOnError = await js("Boolean(document.getElementById('app-confirm'))");

  process.stdout.write('FEEDBACK_RESULT:' + JSON.stringify({
    widthBefore,
    widthBusy,
    modalOpenOnCurrent,
    modalOpenOnError,
    errorText,
  }) + '\n');
  win.destroy();
  app.exit(0);
}).catch((err) => {
  process.stderr.write(String(err.stack || err));
  app.exit(1);
});
