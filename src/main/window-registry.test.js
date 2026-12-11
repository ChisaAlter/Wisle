'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const registry = require('./window-registry');

function fakeWindow(destroyed = false) {
  return {
    destroyed,
    isDestroyed() { return this.destroyed; },
    webContents: { isDestroyed: () => false },
  };
}

function fakeView(destroyed = false) {
  return {
    webContents: {
      destroyed,
      isDestroyed() { return this.destroyed; },
    },
  };
}

function resetRegistry() {
  registry.setMainWindow(null);
  registry.setHarnessView(null);
  registry.setHarnessOrigin('');
  registry.setLauncherWindow(null);
}

test('window-registry stores and filters destroyed window and harness references', () => {
  resetRegistry();
  try {
    assert.equal(registry.getMainWindow(), null);
    assert.equal(registry.getHarnessView(), null);
    assert.equal(registry.getHarnessWebContents(), null);
    assert.equal(registry.getHarnessOrigin(), '');
    assert.equal(registry.getLauncherWindow(), null);

    const win = fakeWindow();
    const otherWin = fakeWindow();
    const view = fakeView();
    const launcher = fakeWindow();

    registry.setMainWindow(win);
    registry.setHarnessView(view);
    registry.setHarnessOrigin('http://127.0.0.1:41234');
    registry.setLauncherWindow(launcher);

    assert.equal(registry.getMainWindow(), win);
    assert.equal(registry.getHarnessView(), view);
    assert.equal(registry.getHarnessWebContents(), view.webContents);
    assert.equal(registry.getHarnessWebContents(win), view.webContents);
    assert.equal(registry.getHarnessWebContents(otherWin), null);
    assert.equal(registry.getHarnessOrigin(), 'http://127.0.0.1:41234');
    assert.equal(registry.getLauncherWindow(), launcher);

    view.webContents.destroyed = true;
    assert.equal(registry.getHarnessView(), null);
    assert.equal(registry.getHarnessWebContents(), null);
    assert.equal(registry.getHarnessOrigin(), '');

    win.destroyed = true;
    launcher.destroyed = true;
    assert.equal(registry.getMainWindow(), null);
    assert.equal(registry.getLauncherWindow(), null);
  } finally {
    resetRegistry();
  }
});

test('window-registry harness-view lifecycle events support subscribe, unsubscribe, and error isolation', () => {
  const events = [];
  const offCreated = registry.onHarnessViewEvent('created', (view, win) => events.push(['created', view, win]));
  const offThrow = registry.onHarnessViewEvent('layout', () => { throw new Error('boom'); });
  const offLayout = registry.onHarnessViewEvent('layout', (win) => events.push(['layout', win]));
  const offShow = registry.onHarnessViewEvent('show', (win) => events.push(['show', win]));
  const offHide = registry.onHarnessViewEvent('hide', (win) => events.push(['hide', win]));

  try {
    registry.emitHarnessViewEvent('created', 'v1', 'w1');
    registry.emitHarnessViewEvent('layout', 'w1');
    registry.emitHarnessViewEvent('show', 'w1');
    registry.emitHarnessViewEvent('hide', 'w1');

    assert.deepEqual(events, [
      ['created', 'v1', 'w1'],
      ['layout', 'w1'],
      ['show', 'w1'],
      ['hide', 'w1'],
    ]);

    offCreated();
    registry.emitHarnessViewEvent('created', 'v2', 'w2');
    assert.equal(events.length, 4);
  } finally {
    offCreated();
    offThrow();
    offLayout();
    offShow();
    offHide();
  }
});

test('window-registry theme event bus isolates failures and supports unsubscribe', () => {
  const received = [];
  const offBad = registry.onThemeChange(() => { throw new Error('subscriber failure'); });
  const offGood = registry.onThemeChange((theme) => received.push(theme));

  try {
    registry.emitThemeChange({ scheme: 'dark' });
    assert.deepEqual(received, [{ scheme: 'dark' }]);

    offGood();
    registry.emitThemeChange({ scheme: 'light' });
    assert.deepEqual(received, [{ scheme: 'dark' }]);
  } finally {
    offBad();
    offGood();
  }
});

test('window-registry locale event bus isolates failures and supports unsubscribe', () => {
  const received = [];
  const offBad = registry.onLocaleChange(() => { throw new Error('subscriber failure'); });
  const offGood = registry.onLocaleChange((locale) => received.push(locale));

  try {
    registry.emitLocaleChange('en');
    assert.deepEqual(received, ['en']);

    offGood();
    registry.emitLocaleChange('zh');
    assert.deepEqual(received, ['en']);
  } finally {
    offBad();
    offGood();
  }
});
