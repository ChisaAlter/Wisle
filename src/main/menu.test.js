'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { resolveDesktopLocale, formatDesktopMessage } = require('./desktop-locale');

function loadMenu(platform, shortcuts, optionsOrLocale = {}) {
  const localeCode = typeof optionsOrLocale === 'string' ? optionsOrLocale : 'zh';
  const extraOptions = typeof optionsOrLocale === 'string' ? {} : optionsOrLocale;
  const calls = [];
  let applicationMenu;
  let dockMenu;
  const activeLocale = resolveDesktopLocale(localeCode);
  const modules = {
    electron: {
      BrowserWindow: {
        getFocusedWindow: () => ({ close: () => calls.push(['closeFocusedWindow']) }),
      },
      Menu: {
        buildFromTemplate: template => template,
        setApplicationMenu: menu => { applicationMenu = menu; },
      },
      app: {
        name: 'Wisle',
        // Non-Mac platforms have no Dock API.
        ...(platform === 'darwin' ? { dock: { setMenu: menu => { dockMenu = menu; } } } : {}),
      },
      shell: {
        openPath: target => calls.push(['openPath', target]),
        openExternal: target => calls.push(['openExternal', target]),
      },
      webContents: { getFocusedWebContents: () => ({ redo: () => calls.push(['nativeRedo']) }) },
    },
    './window': {
      openHarnessSettings: section => calls.push(['settings', section]),
      openMarketplace: () => calls.push(['marketplace']),
    },
    './config': { loadConfig: () => ({ workspace: '/workspace/project' }) },
    './desktop-locale': { formatDesktopMessage },
    './desktop-locale-state': { getActiveDesktopLocale: () => activeLocale },
  };
  const context = {
    require: id => {
      assert.ok(id in modules, `Unexpected dependency: ${id}`);
      return modules[id];
    },
    process: { platform },
    module: { exports: {} },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'menu.js'), 'utf8'), context);
  context.module.exports.buildMenu({
    onOpenWorkspace: () => calls.push(['workspace']),
    onOpenLauncher: () => calls.push(['launcher']),
    onRestart: () => calls.push(['restart']),
    onReload: () => calls.push(['reload']),
    shortcuts,
    ...extraOptions,
  });
  return { applicationMenu, dockMenu, calls };
}

test('macOS exposes native application, editing and window menus', () => {
  const { applicationMenu: menu, dockMenu, calls } = loadMenu('darwin');
  const app = menu.find(item => item.label === 'Wisle');
  for (const role of ['about', 'services', 'hide', 'hideOthers', 'unhide', 'quit']) {
    assert.ok(app.submenu.some(item => item.role === role), role);
  }
  const settings = app.submenu.find(item => item.label === '设置…');
  assert.equal(settings.accelerator, 'CmdOrCtrl+,');
  settings.click();
  assert.deepEqual(calls.pop(), ['settings', undefined]);
  const file = menu.find(item => item.label === '文件');
  assert.equal(file.submenu.some(item => item.label === '设置…'), false);
  const closeItem = file.submenu.at(-1);
  assert.equal(closeItem.role, undefined);
  assert.equal(closeItem.label, '关闭窗口');
  assert.equal(closeItem.accelerator, 'Command+W');
  closeItem.click();
  assert.deepEqual(calls.pop(), ['closeFocusedWindow']);
  file.submenu.find(item => item.label === '在 Finder 中打开工作区').click();
  assert.deepEqual(calls.pop(), ['openPath', '/workspace/project']);
  const edit = menu.find(item => item.role === 'editMenu');
  assert.ok(edit);
  const pasteItems = edit.submenu.filter(item => item.role === 'pasteAndMatchStyle');
  assert.equal(pasteItems.length, 2);
  assert.equal(pasteItems[0].accelerator, 'Shift+Command+V');
  assert.deepEqual({ ...pasteItems[1] }, {
    role: 'pasteAndMatchStyle',
    accelerator: 'Option+Shift+Command+V',
    visible: false,
    acceleratorWorksWhenHidden: true,
  });
  const substitutionsIndex = edit.submenu.findIndex(item => item.label === '替换');
  const speechIndex = edit.submenu.findIndex(item => item.label === '语音');
  assert.ok(substitutionsIndex !== -1 && speechIndex !== -1 && substitutionsIndex < speechIndex);
  assert.deepEqual(
    [...edit.submenu[substitutionsIndex].submenu.map(item => item.role ?? item.type)],
    ['showSubstitutions', 'separator', 'toggleSmartQuotes', 'toggleSmartDashes', 'toggleTextReplacement'],
  );
  const window = menu.find(item => item.role === 'windowMenu');
  for (const role of ['minimize', 'zoom', 'front']) {
    assert.ok(window.submenu.some(item => item.role === role), role);
  }
  dockMenu[0].click();
  dockMenu[1].click();
  assert.deepEqual(calls, [['workspace'], ['launcher']]);
});

test('Mac settings keep registry dispatch and do not restore an unbound accelerator', () => {
  for (const bound of [true, false]) {
    const dispatched = [];
    const { applicationMenu, calls } = loadMenu('darwin', {
      currentRevision: () => 4,
      acceleratorFor: id => bound && id === 'settings.open' ? 'Command+Alt+S' : undefined,
      dispatchMenuCommand: id => { dispatched.push(id); return true; },
    });
    const settings = applicationMenu[0].submenu.find(item => item.label === '设置…');
    assert.equal(settings.accelerator, bound ? 'Command+Alt+S' : undefined);
    settings.click();
    assert.deepEqual(dispatched, ['settings.open']);
    assert.deepEqual(calls, []);
  }
});

test('Mac Close menu dispatches page.close, clears unbound keycaps, and guards fallback close while blocked', () => {
  for (const bound of [true, false]) {
    const dispatched = [];
    const { applicationMenu, calls } = loadMenu('darwin', {
      currentRevision: () => 7,
      acceleratorFor: id => bound && id === 'page.close' ? 'Command+Shift+W' : undefined,
      dispatchMenuCommand: id => { dispatched.push(id); return true; },
      isInputBlocked: () => false,
    });
    const closeItem = applicationMenu.find(item => item.label === '文件').submenu.at(-1);
    assert.equal(closeItem.accelerator, bound ? 'Command+Shift+W' : undefined);
    closeItem.click();
    assert.deepEqual(dispatched, ['page.close']);
    assert.deepEqual(calls, []);
  }

  // Non-Harness focused window or unblocked fallback closes the focused window.
  const unblocked = loadMenu('darwin', {
    currentRevision: () => 7,
    acceleratorFor: () => 'Command+W',
    dispatchMenuCommand: () => false,
    isInputBlocked: () => false,
  });
  unblocked.applicationMenu.find(item => item.label === '文件').submenu.at(-1).click();
  assert.deepEqual(unblocked.calls, [['closeFocusedWindow']]);

  // Harness recording or overlay block must not bypass interception to close the window.
  const blocked = loadMenu('darwin', {
    currentRevision: () => 7,
    acceleratorFor: () => 'Command+W',
    dispatchMenuCommand: () => false,
    isInputBlocked: () => true,
  });
  blocked.applicationMenu.find(item => item.label === '文件').submenu.at(-1).click();
  assert.deepEqual(blocked.calls, []);
});

for (const platform of ['darwin', 'win32', 'linux']) {
  test(`${platform} blocks menu fallbacks while the main window owns a recording or overlay`, () => {
    let blocked = true;
    const { applicationMenu, dockMenu, calls } = loadMenu(platform, {
      currentRevision: () => undefined,
      dispatchMenuCommand: () => false,
      isInputBlocked: () => blocked,
    });
    const file = applicationMenu.find(item => item.label === '文件').submenu;
    const settings = (platform === 'darwin' ? applicationMenu[0].submenu : file).find(item => item.label === '设置…');
    const workspace = file.find(item => item.label === '打开工作区…');
    const market = file.find(item => item.label === '插件市场…');
    const run = applicationMenu.find(item => item.label === '运行').submenu;
    settings.click();
    workspace.click();
    market.click();
    dockMenu?.[0].click();
    run[0].click();
    run[1].click();
    assert.deepEqual(calls, []);
    blocked = false;
    settings.click();
    workspace.click();
    market.click();
    run[0].click();
    run[1].click();
    assert.deepEqual(calls, [['settings', undefined], ['workspace'], ['marketplace'], ['restart'], ['reload']]);
  });
}

test('Mac Finder resolves the current workspace through the renderer registry, not the boot config', () => {
  const dispatched = [];
  const { applicationMenu, calls } = loadMenu('darwin', {
    currentRevision: () => 4,
    acceleratorFor: () => undefined,
    dispatchMenuCommand: id => { dispatched.push(id); return false; },
  });
  applicationMenu.find(item => item.label === '文件').submenu.find(item => item.label === '在 Finder 中打开工作区').click();
  assert.deepEqual(dispatched, ['workspace.reveal']);
  assert.deepEqual(calls, [], 'blocked dispatch must not open a stale boot workspace');
});

test('Mac native redo sends the same editing key as Command-Shift-Z and preserves native fallback', () => {
  for (const owned of [true, false]) {
    const keys = [];
    const { applicationMenu, calls } = loadMenu('darwin', {
      currentRevision: () => undefined,
      sendEditingKey: (key, modifiers) => { keys.push([key, Array.from(modifiers)]); return owned; },
    });
    const edit = applicationMenu.find(item => item.role === 'editMenu');
    const redo = edit.submenu.find(item => item.label === '重做');
    assert.equal(redo.role, undefined, 'Electron roles override click handlers');
    assert.equal(redo.accelerator, 'Command+Shift+Z');
    redo.click();
    assert.deepEqual(keys, [['Z', ['meta', 'shift']]]);
    assert.deepEqual(calls, owned ? [] : [['nativeRedo']]);
    for (const role of ['undo', 'cut', 'copy', 'paste', 'pasteAndMatchStyle', 'delete', 'selectAll']) {
      assert.ok(edit.submenu.some(item => item.role === role), role);
    }
  }
});

for (const platform of ['win32', 'linux']) {
  test(`${platform} exposes editMenu without Mac-only windowMenu or Dock calls`, () => {
    const { applicationMenu: menu, dockMenu, calls } = loadMenu(platform);
    assert.equal(dockMenu, undefined);
    assert.equal(menu.some(item => item.role === 'windowMenu'), false);
    const edit = menu.find(item => item.role === 'editMenu');
    assert.equal(edit?.label, '编辑');
    assert.equal(menu.some(item => item.label === 'Wisle'), false);
    const file = menu.find(item => item.label === '文件');
    assert.equal(file.submenu.at(-1).role, 'quit');
    file.submenu.find(item => item.label === '设置…').click();
    assert.deepEqual(calls.pop(), ['settings', undefined]);
    assert.ok(file.submenu.some(item => item.label === '在文件管理器中打开工作区'));
  });
}

test('buildMenu localizes application, platform, and macOS dock menus for English and Japanese', () => {
  const enMac = loadMenu('darwin', undefined, 'en');
  assert.equal(enMac.applicationMenu[0].submenu.find(i => i.role === 'about').label, 'About Wisle');
  assert.equal(enMac.applicationMenu[0].submenu.find(i => i.role === 'quit').label, 'Quit Wisle');
  assert.ok(enMac.applicationMenu.some(i => i.label === 'File'));
  assert.ok(enMac.applicationMenu.some(i => i.label === 'Run'));
  assert.ok(enMac.applicationMenu.some(i => i.label === 'View'));
  assert.ok(enMac.applicationMenu.some(i => i.label === 'Help'));
  assert.deepEqual([...enMac.dockMenu.map(i => i.label)], ['Open workspace…', 'Open launcher']);

  const jaWin = loadMenu('win32', undefined, 'ja');
  const jaFile = jaWin.applicationMenu.find(i => i.label === 'ファイル');
  assert.ok(jaFile);
  assert.ok(jaFile.submenu.some(i => i.label === 'ワークスペースを開く…'));
  assert.ok(jaFile.submenu.some(i => i.label === '設定…'));
  assert.ok(jaWin.applicationMenu.some(i => i.label === '実行'));
  assert.ok(jaWin.applicationMenu.some(i => i.label === 'ヘルプ'));
});

test('Manage dsh Command appears in macOS app menu and Windows File menu, and is omitted on Linux', () => {
  const macClicks = [];
  const mac = loadMenu('darwin', undefined, {
    onManageCommand: () => macClicks.push('mac'),
    manageCommandLabel: 'Manage dsh Command…',
  });
  const macApp = mac.applicationMenu.find(item => item.label === 'Wisle');
  const macEntry = macApp.submenu.find(item => item.label === 'Manage dsh Command…');
  assert.ok(macEntry);
  macEntry.click();
  assert.deepEqual(macClicks, ['mac']);
  assert.equal(
    mac.applicationMenu.find(item => item.label === '文件').submenu.some(item => item.label === 'Manage dsh Command…'),
    false,
  );

  const winClicks = [];
  const win = loadMenu('win32', undefined, {
    onManageCommand: () => winClicks.push('win'),
    manageCommandLabel: '管理 dsh 命令…',
  });
  const winFile = win.applicationMenu.find(item => item.label === '文件');
  const winEntry = winFile.submenu.find(item => item.label === '管理 dsh 命令…');
  assert.ok(winEntry);
  winEntry.click();
  assert.deepEqual(winClicks, ['win']);

  const linux = loadMenu('linux', undefined, {
    onManageCommand: () => { throw new Error('Linux should not expose Manage dsh Command'); },
    manageCommandLabel: 'Manage dsh Command…',
  });
  const linuxFile = linux.applicationMenu.find(item => item.label === '文件');
  assert.equal(linuxFile.submenu.some(item => item.label === 'Manage dsh Command…'), false);
});
