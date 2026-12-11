'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

function loadUpdatesStateWithFakeIpc(t) {
  const handlers = new Map();
  const ipcRegisterPath = require.resolve('./ipc-register');
  const updatesStatePath = require.resolve('./updates-state');
  const prevIpcRegister = require.cache[ipcRegisterPath];
  const prevUpdatesState = require.cache[updatesStatePath];
  require.cache[ipcRegisterPath] = {
    id: ipcRegisterPath,
    filename: ipcRegisterPath,
    loaded: true,
    exports: {
      registerIpc: ({ channel, handler }) => { handlers.set(channel, handler); },
    },
  };
  delete require.cache[updatesStatePath];
  t.after(() => {
    if (prevIpcRegister) require.cache[ipcRegisterPath] = prevIpcRegister;
    else delete require.cache[ipcRegisterPath];
    if (prevUpdatesState) require.cache[updatesStatePath] = prevUpdatesState;
    else delete require.cache[updatesStatePath];
  });
  return { ...require('./updates-state'), handlers };
}

test('createUpdatesState registers channel IPC handlers, classifies failures, and broadcasts to harness windows', async (t) => {
  const { createUpdatesState, UPDATE_IPC, handlers } = loadUpdatesStateWithFakeIpc(t);
  let mode = 'apply';
  const state = createUpdatesState({
    onOpen: async () => {},
    initialChannelState: { channel: 'stable', packagedChannel: 'stable', changing: false },
    onSetChannel: async (channel) => {
      if (mode === 'permission') throw Object.assign(new Error('denied'), { code: 'EACCES' });
      if (mode === 'installing') throw Object.assign(new Error('installing'), { channelFailureReason: 'apply' });
      return { kind: 'applied', state: { channel, packagedChannel: 'stable', changing: false } };
    },
  });

  const getHandler = handlers.get(UPDATE_IPC.channelGet);
  const setHandler = handlers.get(UPDATE_IPC.channelSet);
  assert.equal(typeof getHandler, 'function');
  assert.equal(typeof setHandler, 'function');
  assert.deepEqual(getHandler(), { channel: 'stable', packagedChannel: 'stable', changing: false });

  await assert.rejects(() => setHandler({}, 'beta'), /unsupported channel/);

  const applied = await setHandler({}, 'nightly');
  assert.deepEqual(applied, { kind: 'applied', state: { channel: 'nightly', packagedChannel: 'stable', changing: false } });
  assert.deepEqual(getHandler(), { channel: 'nightly', packagedChannel: 'stable', changing: false });

  mode = 'permission';
  const permFail = await setHandler({}, 'stable');
  assert.equal(permFail.kind, 'failed');
  assert.equal(permFail.reason, 'permission');

  mode = 'installing';
  const installFail = await setHandler({}, 'stable');
  assert.equal(installFail.kind, 'failed');
  assert.equal(installFail.reason, 'apply');

  const sent = [];
  state.presentChannel({ channel: 'nightly', packagedChannel: 'stable', changing: true });
  state.broadcastChannel([
    { isDestroyed: () => false, send: (ch, payload) => sent.push({ ch, payload }) },
    { isDestroyed: () => true, send: () => { throw new Error('must not send to destroyed'); } },
  ]);
  assert.deepEqual(sent, [{
    ch: 'shell:updates-channel-changed',
    payload: { channel: 'nightly', packagedChannel: 'stable', changing: true },
  }]);
});
