'use strict';

const assert = require('node:assert/strict');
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
  assert.deepEqual(labels, ['显示窗口', '打开启动器', '设置…', '插件市场', '重启 Harness', '桌面宠物', 'separator', '退出']);
  items.find((item) => item.label === '显示窗口').click();
  items.find((item) => item.label === '打开启动器').click();
  items.find((item) => item.label === '设置…').click();
  items.find((item) => item.label === '插件市场').click();
  items.find((item) => item.label === '重启 Harness').click();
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
    'Show Window', 'Open Launcher', 'Settings…', 'Plugin Marketplace', 'Restart Harness',
    'Background Desktop…', 'Desktop Pet', 'separator', 'Quit',
  ]);
  assert.deepEqual(labels(trayMenuTemplate({ ...base, locale: resolveDesktopLocale('ja') })), [
    'ウィンドウを表示', 'ランチャーを開く', '設定…', 'プラグインマーケット', 'Harness を再起動',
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
  const expected = ['显示窗口', '打开启动器', '设置…', '插件市场', '重启 Harness', 'separator', '退出'];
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
