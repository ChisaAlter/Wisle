'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const test = require('node:test');

const originalLoad = Module._load;
const trayPath = require.resolve('./tray');
try {
  Module._load = function (request, parent, isMain) {
    if (request === 'electron' && parent?.filename === trayPath) {
      return { Tray: class {}, Menu: {}, nativeImage: {} };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  require('./tray');
} finally {
  Module._load = originalLoad;
}
const { launcherTrayTemplate } = require('./tray');

test('slim tray menu is reopen + quit only — components outlive the window', () => {
  const calls = [];
  const template = launcherTrayTemplate({
    onShow: () => calls.push('show'),
    onQuit: () => calls.push('quit'),
  });
  const actions = template.filter((row) => row.click);
  assert.equal(actions.length, 2);
  assert.equal(actions[0].label, '显示窗口');
  assert.equal(actions[1].label, '退出');
  actions[0].click();
  actions[1].click();
  assert.deepEqual(calls, ['show', 'quit']);
});

test('slim tray keeps the live component status in the selected locale', () => {
  const options = {
    onShow() {},
    onQuit() {},
  };
  const en = launcherTrayTemplate({
    ...options,
    locale: 'en-GB',
    statusLabel: 'Components running: 2',
  });
  const zh = launcherTrayTemplate({
    ...options,
    locale: 'zh-CN',
    statusLabel: '运行中的组件：2 个',
  });
  assert.equal(en[0].label, 'Components running: 2');
  assert.equal(zh[0].label, '运行中的组件：2 个');
});

test('slim tray menu actions localize to English', () => {
  const template = launcherTrayTemplate({
    onShow() {},
    onQuit() {},
    locale: 'en',
  });
  const actions = template.filter((row) => row.click);
  assert.deepEqual(actions.map((row) => row.label), ['Show window', 'Quit']);
});

function createFakeImage(width, height, { representations = null } = {}) {
  const reps = representations ? [...representations] : [{ scaleFactor: 1, width, height }];
  return {
    representations: reps,
    isEmpty: () => reps.length === 0,
    resize: ({ width: nextW, height: nextH }) => createFakeImage(nextW, nextH),
    toPNG: () => Buffer.from(`png:${width}x${height}`),
    getSize: () => {
      const rep1 = reps.find((r) => r.scaleFactor === 1) || reps[0] || { width, height, scaleFactor: 1 };
      return {
        width: Math.round(rep1.width / (rep1.scaleFactor || 1)),
        height: Math.round(rep1.height / (rep1.scaleFactor || 1)),
      };
    },
    addRepresentation: (rep) => { reps.push(rep); },
  };
}

test('createLauncherTray resizes macOS menu-bar icon to 18pt (@1x + @2x) and Windows to 24px', (t) => {
  const originalLoad = Module._load;
  const platformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  const launcherTrayPath = require.resolve('./tray');
  const mainTrayPath = require.resolve('../main/tray');

  t.after(() => {
    Module._load = originalLoad;
    delete require.cache[launcherTrayPath];
    delete require.cache[mainTrayPath];
    Object.defineProperty(process, 'platform', platformDesc);
  });

  for (const platform of ['darwin', 'win32']) {
    Object.defineProperty(process, 'platform', { configurable: true, value: platform });
    const created = [];
    const source1024 = createFakeImage(1024, 1024);

    class FakeTray extends EventEmitter {
      constructor(image) {
        super();
        this.image = image;
        created.push(this);
      }
      setToolTip() {}
      setContextMenu() {}
      popUpContextMenu() {}
    }

    const fakeNativeImage = {
      createEmpty: () => createFakeImage(0, 0, { representations: [] }),
      createFromPath: () => createFakeImage(0, 0, { representations: [] }),
    };

    delete require.cache[launcherTrayPath];
    delete require.cache[mainTrayPath];
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'electron') {
        return {
          Tray: FakeTray,
          Menu: { buildFromTemplate: (tpl) => tpl },
          nativeImage: fakeNativeImage,
        };
      }
      if (request === '../main/window' || request === './window') {
        return {
          iconImage: () => source1024,
          showMain() {},
          openHarnessSettings() {},
          openMarketplace() {},
        };
      }
      if (request === '../main/paths' || request === './paths') {
        return { assetFile: (name) => name };
      }
      return originalLoad.call(this, request, parent, isMain);
    };

    const { createLauncherTray } = require(launcherTrayPath);
    createLauncherTray({ onShow() {}, onQuit() {} });
    assert.equal(created.length, 1);

    if (platform === 'darwin') {
      assert.deepEqual(created[0].image.getSize(), { width: 18, height: 18 });
      assert.deepEqual(
        created[0].image.representations.map((r) => [r.scaleFactor, r.width, r.height]),
        [[1, 18, 18], [2, 36, 36]],
      );
    } else {
      assert.deepEqual(created[0].image.getSize(), { width: 24, height: 24 });
    }
  }
});
