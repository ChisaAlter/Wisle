'use strict';

// Real-Electron bound test verifying live Home component lifecycle & update check UX.
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { waitForDom } = require('./fixture-wait.cjs');

const root = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'dshd-bound-'));
app.setPath('userData', root);
app.on('window-all-closed', () => {});

let compState = 'stopped';
const calls = [];
const handlers = {
  'shell:get-config': () => ({ launcherTheme: 'light', locale: 'zh', downloadRoute: 'cnb', quitAfterStart: true, autoStartDesktop: false, askOnUpdate: true }),
  'shell:get-render-mode': () => false,
  'shell:window-state': () => ({ maximized: false, fullscreen: false }),
  'shell:launcher-status': () => ({
    ok: true,
    version: '0.3.19',
    launcherPackage: false,
    downloadRoute: 'cnb',
    routes: [{ id: 'cnb', label: 'CNB', detail: '国内镜像', verified: true }],
    desktop: { state: 'ready' },
    config: { launcherTheme: 'light', locale: 'zh', downloadRoute: 'cnb', quitAfterStart: true, autoStartDesktop: false, askOnUpdate: true },
  }),
  'shell:components-list': () => ({
    components: [{
      id: 'magpie',
      name: 'Magpie',
      source: 'official',
      ownership: 'external-ui-companion',
      state: compState,
      installedVersion: '0.1.7576',
      version: '0.1.7576',
      configurable: true,
      capabilities: {
        canInstall: false,
        canStart: compState !== 'running',
        canStop: compState === 'running',
        canOpen: compState === 'running',
        canUpdate: false,
        canRollback: false,
        canUninstall: true,
      },
    }],
  }),
  'shell:components-start': (id) => { calls.push(`start:${id}`); compState = 'running'; return { ok: true }; },
  'shell:components-stop': (id) => { calls.push(`stop:${id}`); compState = 'stopped'; return { ok: true }; },
  'shell:components-open': (id) => { calls.push(`open:${id}`); return { ok: true }; },
  'shell:check-update': () => ({ status: 'available', latest: '0.3.20', currentVersion: '0.3.19' }),
};
for (const [channel, fn] of Object.entries(handlers)) {
  ipcMain.handle(channel, (_e, arg) => fn(arg));
}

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

  await waitForDom(js, "Boolean(document.querySelector('[data-comp-row=\"magpie\"]'))");
  await js("[...document.querySelectorAll('[data-comp-row=\"magpie\"] button')].find(b => b.textContent.includes('启动'))?.click()");
  await waitForDom(js, "Boolean([...document.querySelectorAll('[data-comp-row=\"magpie\"] button')].find(b => b.textContent.includes('打开设置')))");
  await js("[...document.querySelectorAll('[data-comp-row=\"magpie\"] button')].find(b => b.textContent.includes('打开设置'))?.click()");
  await waitForDom(js, "Boolean([...document.querySelectorAll('[data-comp-row=\"magpie\"] button')].find(b => b.textContent.includes('停用连接') && !b.disabled))");
  await js("[...document.querySelectorAll('[data-comp-row=\"magpie\"] button')].find(b => b.textContent.includes('停用连接'))?.click()");
  await waitForDom(js, "Boolean([...document.querySelectorAll('[data-comp-row=\"magpie\"] button')].find(b => b.textContent.includes('启动')))");

  const magpieGap = await js(`(() => {
    const card = document.querySelector('[data-comp-row="magpie"]');
    const head = card.firstElementChild.getBoundingClientRect();
    const actions = card.lastElementChild.getBoundingClientRect();
    return actions.top - head.bottom;
  })()`);

  await js("document.getElementById('btn-check-update').click()");
  await waitForDom(js, "Boolean(document.getElementById('home-update'))");
  const updateText = await js("document.getElementById('home-update').textContent");

  process.stdout.write('BOUND_RESULT:' + JSON.stringify({ calls, magpieGap, updateText }) + '\n');
  win.destroy();
  app.exit(0);
}).catch((err) => {
  process.stdout.write('BOUND_ERROR:' + String(err.stack || err) + '\n');
  app.exit(1);
});
