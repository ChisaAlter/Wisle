'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const test = require('node:test');
const { trayMenuTemplate } = require('./tray-menu');
const { resolveDesktopLocale } = require('./desktop-locale');
const { setActiveDesktopLocale } = require('./desktop-locale-state');

test('tray menu lists show, launcher, settings, marketplace, restart, and quit in zh-CN', () => {
  setActiveDesktopLocale('zh', { persist: false });
  const clicks = [];
  const items = trayMenuTemplate({
    onShow: () => clicks.push('show'),
    onOpenLauncher: () => clicks.push('launcher'),
    onSettings: () => clicks.push('settings'),
    onMarketplace: () => clicks.push('market'),
    onRestart: () => clicks.push('restart'),
    onQuit: () => clicks.push('quit'),
    onPetToggle: (enabled) => clicks.push(enabled ? 'pet-on' : 'pet-off'),
    petEnabled: () => true,
  });
  const labels = items.map((item) => item.label || item.type);
  assert.deepEqual(labels, ['显示窗口', '打开启动器', '设置…', '插件市场', '重启 Wisle 服务', '桌面宠物', 'separator', '退出']);
  items.find((item) => item.label === '显示窗口').click();
  items.find((item) => item.label === '打开启动器').click();
  items.find((item) => item.label === '设置…').click();
  items.find((item) => item.label === '插件市场').click();
  items.find((item) => item.label === '重启 Wisle 服务').click();
  items.find((item) => item.label === '桌面宠物').click({ checked: false });
  items.find((item) => item.label === '退出').click();
  assert.deepEqual(clicks, ['show', 'launcher', 'settings', 'market', 'restart', 'pet-off', 'quit']);
});

test('tray menu localizes labels for English and Japanese', () => {
  const base = {
    onShow: () => {},
    onOpenLauncher: () => {},
    onSettings: () => {},
    onMarketplace: () => {},
    onRestart: () => {},
    onQuit: () => {},
    onPetToggle: () => {},
    petEnabled: () => false,
    onBgDesktop: () => {},
  };
  const labels = (items) => items.map((item) => item.label || item.type);
  assert.deepEqual(labels(trayMenuTemplate({ ...base, locale: resolveDesktopLocale('en') })), [
    'Show window', 'Open launcher', 'Settings…', 'Plugin marketplace', 'Restart core service',
    'Background desktop…', 'Desktop pet', 'separator', 'Quit',
  ]);
  assert.deepEqual(labels(trayMenuTemplate({ ...base, locale: resolveDesktopLocale('ja') })), [
    'ウィンドウを表示', 'ランチャーを開く', '設定…', 'プラグインマーケット', 'コアサービスを再起動',
    'バックグラウンドデスクトップ…', 'デスクトップペット', 'separator', '終了',
  ]);
});

test('tray menu omits the desktop pet item when pet actions are missing', () => {
  setActiveDesktopLocale('zh', { persist: false });
  const base = {
    onShow: () => {},
    onOpenLauncher: () => {},
    onSettings: () => {},
    onMarketplace: () => {},
    onRestart: () => {},
    onQuit: () => {},
  };
  const expected = ['显示窗口', '打开启动器', '设置…', '插件市场', '重启 Wisle 服务', 'separator', '退出'];
  const labels = (items) => items.map((item) => item.label || item.type);
  assert.deepEqual(labels(trayMenuTemplate(base)), expected);
  assert.deepEqual(labels(trayMenuTemplate({ ...base, onPetToggle: () => {} })), expected);
  assert.deepEqual(labels(trayMenuTemplate({ ...base, petEnabled: () => true })), expected);
});

test('tray menu inserts background desktop entry only when onBgDesktop is provided', () => {
  setActiveDesktopLocale('zh', { persist: false });
  const clicks = [];
  const items = trayMenuTemplate({
    onShow: () => {},
    onOpenLauncher: () => {},
    onSettings: () => {},
    onMarketplace: () => {},
    onRestart: () => {},
    onQuit: () => {},
    onBgDesktop: () => clicks.push('bg-desktop'),
  });
  const entry = items.find((item) => item.label === '后台桌面…');
  assert.ok(entry);
  entry.click();
  assert.deepEqual(clicks, ['bg-desktop']);
});

test('tray menu inserts Manage dsh Command entry when onManageCommand is provided', () => {
  const clicks = [];
  const items = trayMenuTemplate({
    onShow: () => {},
    onOpenLauncher: () => {},
    onSettings: () => {},
    onMarketplace: () => {},
    onRestart: () => {},
    onQuit: () => {},
    onManageCommand: () => clicks.push('manage-command'),
    manageCommandLabel: () => 'Manage dsh Command…',
  });
  const entry = items.find((item) => item.label === 'Manage dsh Command…');
  assert.ok(entry);
  entry.click();
  assert.deepEqual(clicks, ['manage-command']);
});

function createFakeNativeImage(width, height, { representations = null } = {}) {
  const reps = representations ? [...representations] : [{ scaleFactor: 1, width, height }];
  return {
    width,
    height,
    representations: reps,
    isEmpty: () => reps.length === 0,
    resize({ width: nextW, height: nextH, quality }) {
      const resized = createFakeNativeImage(nextW, nextH);
      resized.quality = quality;
      return resized;
    },
    toPNG() {
      return Buffer.from(`png:${width}x${height}`);
    },
    getSize() {
      if (reps.length > 0) {
        const rep1 = reps.find((r) => r.scaleFactor === 1) || reps[0];
        return {
          width: Math.round(rep1.width / (rep1.scaleFactor || 1)),
          height: Math.round(rep1.height / (rep1.scaleFactor || 1)),
        };
      }
      return { width, height };
    },
    toBitmap() {
      const size = this.getSize();
      return Buffer.alloc(size.width * size.height * 4, 0xaa);
    },
    addRepresentation(rep) {
      reps.push(rep);
    },
  };
}

function loadTrayWithMocks(t, { platform, sourceImage }) {
  const originalLoad = Module._load;
  const platformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { configurable: true, value: platform });

  const trayInstances = [];
  const trayImagesSet = [];

  class FakeTray extends EventEmitter {
    constructor(image) {
      super();
      this.initialImage = image;
      this.currentImage = image;
      this.toolTip = '';
      this.menu = null;
      this.destroyed = false;
      trayInstances.push(this);
    }
    setImage(image) {
      this.currentImage = image;
      trayImagesSet.push(image);
    }
    setToolTip(tip) { this.toolTip = tip; }
    setContextMenu(menu) { this.menu = menu; }
    destroy() { this.destroyed = true; }
  }

  const fakeNativeImage = {
    createEmpty: () => createFakeNativeImage(0, 0, { representations: [] }),
    createFromPath: () => createFakeNativeImage(0, 0, { representations: [] }),
  };

  const trayPath = require.resolve('./tray');
  delete require.cache[trayPath];
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') {
      return {
        Tray: FakeTray,
        Menu: { buildFromTemplate: (tpl) => tpl },
        nativeImage: fakeNativeImage,
      };
    }
    if (request === './window') {
      return {
        showMain() {},
        iconImage: () => sourceImage,
        openHarnessSettings() {},
        openMarketplace() {},
      };
    }
    if (request === './paths') {
      return { assetFile: (name) => name };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  t.after(() => {
    try { require(trayPath).destroyTray(); } catch { /* ignore */ }
    Module._load = originalLoad;
    delete require.cache[trayPath];
    Object.defineProperty(process, 'platform', platformDesc);
  });

  const mod = require(trayPath);
  return { mod, trayInstances, trayImagesSet, fakeNativeImage };
}

test('darwin tray builds crisp 18pt multi-representation (@1x 18px + @2x 36px) icon and 18x18 base bitmap', (t) => {
  const source1024 = createFakeNativeImage(1024, 1024);
  const { mod, trayInstances, trayImagesSet } = loadTrayWithMocks(t, {
    platform: 'darwin',
    sourceImage: source1024,
  });

  mod.createTray({ onRestart() {}, onQuit() {} });
  assert.equal(trayInstances.length, 1);
  const tray = trayInstances[0];
  assert.notEqual(tray.initialImage, source1024, 'must not pass raw 1024x1024 image to macOS Tray');
  assert.deepEqual(tray.initialImage.getSize(), { width: 18, height: 18 });
  assert.deepEqual(
    tray.initialImage.representations.map((r) => ({
      scaleFactor: r.scaleFactor,
      width: r.width,
      height: r.height,
      buffer: r.buffer.toString('utf8'),
    })),
    [
      { scaleFactor: 1, width: 18, height: 18, buffer: 'png:18x18' },
      { scaleFactor: 2, width: 36, height: 36, buffer: 'png:36x36' },
    ],
  );

  const baseBitmap = mod.getBaseTrayIcon();
  assert.ok(baseBitmap);
  assert.equal(baseBitmap.width, 18);
  assert.equal(baseBitmap.height, 18);
  assert.equal(baseBitmap.bgra.length, 18 * 18 * 4);

  // Tooltip-only badge update (used on darwin) keeps the crisp 18pt multi-rep base image.
  mod.setTrayBadge({ tooltip: 'Wisle (1 pending approval)' });
  assert.equal(tray.currentImage, tray.initialImage);
  assert.equal(tray.toolTip, 'Wisle (1 pending approval)');

  // Custom badged image with scaleFactor 2 is applied cleanly and cleared back to baseTrayImage.
  const badged = createFakeNativeImage(36, 36, {
    representations: [{ scaleFactor: 2, width: 36, height: 36 }],
  });
  mod.setTrayBadge({ image: badged, tooltip: 'Wisle (2)' });
  assert.equal(tray.currentImage, badged);
  assert.deepEqual(tray.currentImage.getSize(), { width: 18, height: 18 });
  mod.setTrayBadge(null);
  assert.equal(tray.currentImage, tray.initialImage);
  assert.equal(tray.toolTip, 'Wisle');
  assert.ok(trayImagesSet.length >= 3);
});

test('win32 tray resizes to 24x24 and linux retains source image', (t) => {
  const source1024 = createFakeNativeImage(1024, 1024);
  const win = loadTrayWithMocks(t, { platform: 'win32', sourceImage: source1024 });
  win.mod.createTray({ onRestart() {}, onQuit() {} });
  assert.deepEqual(win.trayInstances[0].initialImage.getSize(), { width: 24, height: 24 });

  const fallback = win.mod.resizeTrayImage(source1024, {
    platform: 'darwin',
    nativeImageModule: { createEmpty: () => ({ isEmpty: () => true }) },
  });
  assert.deepEqual(fallback.getSize(), { width: 18, height: 18 });

  const linuxResized = win.mod.resizeTrayImage(source1024, { platform: 'linux' });
  assert.equal(linuxResized, source1024);
});
