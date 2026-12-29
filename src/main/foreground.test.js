'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { createForegroundPolicy, bindHarnessFocusHandoff } = require('./foreground');

function fixture({ visible = [], focused = null } = {}) {
  const app = new EventEmitter();
  const state = { focused, visible };
  const BrowserWindow = {
    getAllWindows: () => state.visible.map(() => ({ isDestroyed: () => false, isVisible: () => true })),
    getFocusedWindow: () => state.focused,
  };
  const deferred = [];
  const policy = createForegroundPolicy({ app, BrowserWindow, defer: fn => deferred.push(fn) });
  const settle = () => { while (deferred.length) deferred.shift()(); };
  const win = () => {
    const calls = [];
    return { calls, show: () => calls.push('show'), showInactive: () => calls.push('showInactive'), flashFrame: on => calls.push(`flash:${on}`) };
  };
  return { app, state, policy, settle, win };
}

test('a window ready while the user is still with us is activated', () => {
  const f = fixture();
  const main = f.win();
  assert.equal(f.policy.present(main), 'activated');
  assert.deepEqual(main.calls, ['show']);
});

test('a window ready after the user switched apps appears inactive and flashes', () => {
  const f = fixture();
  f.app.emit('browser-window-focus');
  f.state.focused = null;
  f.app.emit('browser-window-blur');
  f.settle();
  const main = f.win();
  assert.equal(f.policy.present(main), 'inactive');
  assert.deepEqual(main.calls, ['showInactive', 'flash:true']);
  f.app.emit('browser-window-focus');
  assert.equal(f.policy.isAway(), false);
});

test('moving focus between our own windows is not leaving', () => {
  const f = fixture();
  f.state.focused = { id: 2 };
  f.app.emit('browser-window-blur');
  f.settle();
  assert.equal(f.policy.isAway(), false);
});

test('a policy created while our visible windows are unfocused starts away', () => {
  const f = fixture({ visible: ['launcher'], focused: null });
  assert.equal(f.policy.isAway(), true);
});

test('background presentation never activates or flashes', () => {
  const f = fixture();
  const main = f.win();
  assert.equal(f.policy.present(main, false), 'inactive');
  assert.deepEqual(main.calls, ['showInactive']);
});

test('bindHarnessFocusHandoff cleanup guards destroyed BrowserWindow without touching webContents', () => {
  let destroyed = false;
  const winEmitter = new EventEmitter();
  const wcEmitter = new EventEmitter();
  const win = {
    isDestroyed: () => destroyed,
    on: (ev, fn) => winEmitter.on(ev, fn),
    removeListener: (ev, fn) => {
      if (destroyed) throw new TypeError('Object has been destroyed');
      winEmitter.removeListener(ev, fn);
    },
    get webContents() {
      if (destroyed) throw new TypeError('Object has been destroyed');
      return {
        isDestroyed: () => false,
        on: (ev, fn) => wcEmitter.on(ev, fn),
        removeListener: (ev, fn) => wcEmitter.removeListener(ev, fn),
      };
    },
  };
  const dispose = bindHarnessFocusHandoff(win, () => ({ view: null, revealed: false }));
  assert.equal(winEmitter.listenerCount('focus'), 1);
  assert.equal(wcEmitter.listenerCount('focus'), 1);
  assert.equal(wcEmitter.listenerCount('did-finish-load'), 1);

  destroyed = true;
  assert.doesNotThrow(() => dispose());
});

test('bindHarnessFocusHandoff cleanup removes listeners when window is alive', () => {
  const winEmitter = new EventEmitter();
  const wcEmitter = new EventEmitter();
  const win = {
    isDestroyed: () => false,
    on: (ev, fn) => winEmitter.on(ev, fn),
    removeListener: (ev, fn) => winEmitter.removeListener(ev, fn),
    webContents: {
      isDestroyed: () => false,
      on: (ev, fn) => wcEmitter.on(ev, fn),
      removeListener: (ev, fn) => wcEmitter.removeListener(ev, fn),
    },
  };
  const dispose = bindHarnessFocusHandoff(win, () => ({ view: null, revealed: false }));
  dispose();
  assert.equal(winEmitter.listenerCount('focus'), 0);
  assert.equal(wcEmitter.listenerCount('focus'), 0);
  assert.equal(wcEmitter.listenerCount('did-finish-load'), 0);
});
