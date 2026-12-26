'use strict';

// Real-Electron layout verification for the React + Base UI + Kubai Icons launcher.
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RendererConsoleTail, attachRendererConsoleTail, writeCrashReport } = require('../main/crash-report');
const { waitForDom, waitForMain } = require('./fixture-wait.cjs');

const root = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'dshd-layout-'));
app.setPath('userData', root);
app.on('window-all-closed', () => {});

const config = () => ({ launcherTheme: 'light', locale: 'zh', themeTokens: { scheme: 'light' }, downloadRoute: 'cnb' });
const handlers = {
  'shell:get-config': config,
  'shell:get-render-mode': () => false,
  'shell:window-state': () => ({ maximized: false, fullscreen: false }),
  'shell:components-list': () => ({ components: [] }),
  'shell:launcher-status': () => ({
    ok: true,
    version: '0.3.19',
    config: config(),
    downloadRoute: 'cnb',
    routes: [{ id: 'cnb', label: 'CNB', detail: '国内镜像', verified: true }, { id: 'github', label: 'GitHub', detail: '国际线路', verified: true }],
    desktop: { state: 'error' },
    lastStart: { ok: false, error: 'fixture failure' },
    forensics: { plugins: [] },
  }),
  'shell:scan-import': () => ({
    ok: true,
    sourceHome: '/fixture/source',
    homeDir: '/fixture/target',
    sourceHasData: true,
    sessions: Array.from({ length: 24 }, (_, i) => ({ rel: `workspace-${Math.floor(i / 4)}/session-${i}`, title: `会话 ${i}`, cwd: `/fixture/workspace-${Math.floor(i / 4)}` })),
    skills: [], plugins: [], mcp: [], settings: [], presets: [],
  }),
  'shell:launcher-check-update': () => ({ status: 'none' }),
  'shell:check-update': () => ({ status: 'none' }),
  'shell:app-confirm:response': () => ({ ok: true }),
};
for (const [channel, fn] of Object.entries(handlers)) ipcMain.handle(channel, fn);

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1060,
    height: 660,
    useContentSize: true,
    frame: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      additionalArguments: ['--dshd-shell-role=launcher'],
    },
  });
  const tail = new RendererConsoleTail();
  attachRendererConsoleTail(win.webContents, tail);
  await win.loadFile(path.join(__dirname, 'launcher.html'));
  const js = (source) => win.webContents.executeJavaScript(source);
  const baseDpr = (await js('devicePixelRatio')) / (win.webContents.getZoomFactor() || 1);

  const waitForStableViewport = async (zoom) => {
    const expectedDpr = baseDpr * zoom;
    await waitForMain(() => Math.abs(win.webContents.getZoomFactor() - zoom) < 0.01, `zoom factor ${zoom}`);
    await js('window.__layoutViewport = null');
    await waitForDom(js, `(() => {
      if (Math.abs(devicePixelRatio - ${expectedDpr}) >= ${0.05 * baseDpr}) return false;
      const now = innerWidth + 'x' + innerHeight + '@' + devicePixelRatio;
      const prev = window.__layoutViewport;
      window.__layoutViewport = { now, same: prev && prev.now === now ? prev.same + 1 : 0 };
      return window.__layoutViewport.same >= 5;
    })()`);
  };

  await waitForDom(js, "Boolean(document.getElementById('home-desktop-title'))");
  await js("console.info('LAYOUT_INFO_CONTROL'); console.error('LAYOUT_ERROR_SENTINEL')");
  const logged = (text) => tail.snapshot().some((line) => line.includes(text));
  await waitForMain(() => logged('LAYOUT_ERROR_SENTINEL'), 'renderer console tail');
  const report = await writeCrashReport(path.join(root, 'logs'), { time: new Date(), source: 'renderer', phase: 'test', app: { name: 'fixture', electron: process.versions.electron }, error: new Error('fixture'), rendererConsole: tail.snapshot() });
  const diagnostics = {
    errorCaptured: logged('LAYOUT_ERROR_SENTINEL'),
    infoCaptured: logged('LAYOUT_INFO_CONTROL'),
    reportHasError: fs.readFileSync(report, 'utf8').includes('LAYOUT_ERROR_SENTINEL'),
    cspErrors: tail.snapshot().filter((l) => /content security policy|refused to/i.test(l)),
  };

  const cases = [];
  for (const scheme of ['light', 'dark']) {
    await js(`document.documentElement.toggleAttribute('data-ds-dark-theme', ${scheme === 'dark'})`);
    for (const [width, height, zoom] of [[1060, 660, 1], [860, 560, 1], [860, 560, 1.25], [1060, 660, 1.5], [860, 560, 2]]) {
      win.setContentSize(width, height);
      win.webContents.setZoomFactor(zoom);
      await js("document.querySelector('[data-tab=import]').click()");
      await waitForDom(js, "document.querySelectorAll('.import-board-body [role=\"checkbox\"]').length >= 6");
      await waitForStableViewport(zoom);
      const measured = await js(`(() => {
        const body = document.querySelector('.import-board-body');
        const firstFold = body.querySelector('button[aria-expanded="false"]');
        const checks = [...body.querySelectorAll('[role="checkbox"]')];
        const btn = document.querySelector('#btn-import');
        const controls = [...checks, btn].filter(Boolean);
        const reachable = controls.map(el => {
          el.scrollIntoView({ block: 'center', inline: 'center' });
          const r = el.getBoundingClientRect();
          const x = r.x + r.width / 2, y = r.y + r.height / 2;
          const hit = document.elementFromPoint(x, y);
          return x >= 0 && x < innerWidth && y >= 0 && y < innerHeight && (hit === el || el.contains(hit) || Boolean(el.closest('label')?.contains(hit)));
        });
        return { bodyHeight: body.getBoundingClientRect().height, scrollHeight: body.scrollHeight, count: checks.length, hasGroups: Boolean(firstFold || checks.length >= 6), reachable };
      })()`);
      cases.push({ scheme, width, height, zoom, ...measured });
    }
  }

  await js("document.querySelector('[data-tab=home]').click()");
  await waitForDom(js, "Boolean(document.getElementById('home-recovery'))");
  const dialogs = [];
  let seq = 0;
  for (const zoom of [1, 1.5, 2]) {
    win.webContents.setZoomFactor(zoom);
    await waitForStableViewport(zoom);
    for (const text of ['更新说明\n'.repeat(120).slice(0, 600), '诊断内容 connection interrupted\n'.repeat(100)]) {
      const id = `layout-test-${++seq}`;
      win.webContents.send('shell:app-confirm', { id, title: '确认更新', body: text, confirmText: '继续', cancelText: '取消' });
      await waitForDom(js, "Boolean(document.getElementById('app-confirm')) && Boolean(document.getElementById('app-confirm-ok'))");
      dialogs.push(await js(`(() => {
        const body = document.getElementById('app-confirm-body');
        return {
          zoom: ${zoom},
          length: ${text.length},
          bodyHeight: body.clientHeight,
          buttons: ['app-confirm-ok', 'app-confirm-cancel'].map(bid => {
            const el = document.getElementById(bid);
            const r = el.getBoundingClientRect();
            const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
            return r.top >= 0 && r.bottom <= innerHeight && (hit === el || el.contains(hit));
          }),
        };
      })()`));
      await js("document.getElementById('app-confirm-cancel').click()");
      await waitForDom(js, "!document.getElementById('app-confirm')");
    }
  }

  process.stdout.write('LAYOUT_RESULT:' + JSON.stringify({ diagnostics, cases, dialogs }) + '\n');
  win.destroy();
  app.exit(0);
}).catch((error) => { process.stderr.write(String(error.stack || error)); app.exit(1); });
