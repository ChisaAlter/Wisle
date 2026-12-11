'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { registerSshForwardIpc } = require('./ssh-forward-ipc');

function createFakeIpcMain() {
  const handlers = new Map();
  return {
    handlers,
    ipcMain: {
      handle(channel, fn) { handlers.set(channel, fn); },
    },
  };
}

function createFakeSender(id = 1) {
  const listeners = new Map();
  let destroyed = false;
  return {
    id,
    isDestroyed: () => destroyed,
    once(event, fn) {
      listeners.set(event, fn);
      return this;
    },
    fire(event) {
      const fn = listeners.get(event);
      listeners.delete(event);
      fn?.();
    },
    destroy() {
      destroyed = true;
      this.fire('destroyed');
    },
  };
}

test('ssh-forward IPC passes through local workspaces and opens/lists/stops remote forwards', async () => {
  const { handlers, ipcMain } = createFakeIpcMain();
  const active = new Map();
  let seq = 0;

  const fakeBridge = {
    async resolveWorkspace(cwd) {
      if (cwd === '/ws/remote') {
        return { machine: { host: 'gpu-node', port: 22, username: 'dev' }, remoteCwd: '/srv/api' };
      }
      return null;
    },
    async openEphemeralForward(binding, { url, sessionId }) {
      const id = `efw-${++seq}`;
      const record = {
        ok: true,
        forwarded: true,
        reused: false,
        id,
        localUrl: `http://127.0.0.1:${54120 + seq}/`,
        remoteUrl: url,
        remotePort: 5173,
        localPort: 54120 + seq,
        host: binding.machine.host,
        username: binding.machine.username,
        sessionId,
      };
      active.set(id, record);
      return record;
    },
    stopEphemeralForward(id) {
      return active.delete(id);
    },
    listEphemeralForwards(sessionId) {
      return [...active.values()].filter((item) => !sessionId || item.sessionId === sessionId);
    },
  };

  const controller = registerSshForwardIpc(ipcMain, fakeBridge, {
    workspaceAuthority: {
      resolveAuthorizedCwd: (cwd) => (typeof cwd === 'string' && cwd.startsWith('/ws/') ? cwd : null),
    },
  });

  const senderA = createFakeSender(1);
  const senderB = createFakeSender(2);
  const open = handlers.get('shell:ssh-forward-open');
  const stop = handlers.get('shell:ssh-forward-stop');
  const list = handlers.get('shell:ssh-forward-list');

  // Unauthorized workspace rejected
  const unauth = await open({ sender: senderA }, { cwd: '/etc', url: 'http://localhost:5173/' });
  assert.equal(unauth.ok, false);

  // Local workspace passes through without forwarding
  const local = await open({ sender: senderA }, { cwd: '/ws/local', url: 'http://localhost:5173/' });
  assert.deepEqual(local, { ok: true, forwarded: false, localUrl: 'http://localhost:5173/' });

  // Remote workspace opens ephemeral forward owned by senderA
  const remote = await open({ sender: senderA }, { cwd: '/ws/remote', url: 'http://localhost:5173/', sessionId: 'sess-1' });
  assert.equal(remote.ok, true);
  assert.equal(remote.forwarded, true);
  assert.equal(remote.id, 'efw-1');

  // Sender A sees it; Sender B cannot see or stop it
  assert.equal((await list({ sender: senderA }, 'sess-1')).length, 1);
  assert.equal((await list({ sender: senderB }, 'sess-1')).length, 0);
  const deniedStop = await stop({ sender: senderB }, 'efw-1');
  assert.equal(deniedStop.ok, false);
  assert.equal(active.size, 1);

  // Sender A can stop it
  const stopped = await stop({ sender: senderA }, 'efw-1');
  assert.equal(stopped.ok, true);
  assert.equal(active.size, 0);

  // Reaping on did-navigate tears down owned forwards automatically
  const second = await open({ sender: senderA }, { cwd: '/ws/remote', url: 'http://localhost:3000/', sessionId: 'sess-2' });
  assert.equal(second.ok, true);
  assert.equal(active.size, 1);
  senderA.fire('did-navigate');
  assert.equal(active.size, 0);

  controller.stopAll();
});
