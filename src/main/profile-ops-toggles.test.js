const { test } = require('node:test');
const assert = require('node:assert/strict');

const importGuard = require('./import-guard');
const { applyRendererConfigPatch } = require('./profile-ops');

function store(initial) {
  let config = { ...initial };
  return { io: { load: () => config, save: patch => { config = { ...config, ...patch }; return config; } }, read: () => config };
}

test('only a change to openAtLogin updates the system login item', async () => {
  const config = store({ openAtLogin: true });
  const calls = [];
  const app = { isPackaged: false, setLoginItemSettings: options => calls.push(options) };
  const options = { app, configIO: config.io };
  await applyRendererConfigPatch({ closeToTray: false }, options);
  await applyRendererConfigPatch({ openAtLogin: true }, options);
  assert.deepEqual(calls, []);
  await applyRendererConfigPatch({ openAtLogin: false }, options);
  await applyRendererConfigPatch({ openAtLogin: true }, options);
  assert.deepEqual(calls, [{ openAtLogin: false }, { openAtLogin: true }]);
});

test('QA config writes stay in the temporary profile without changing system login items', async (t) => {
  const config = store({ openAtLogin: false });
  const calls = [];
  const app = { isPackaged: false, setLoginItemSettings: options => calls.push(options) };
  const options = { app, configIO: config.io };
  const old = process.env.DSH_SMOKE;
  t.after(() => {
    if (old === undefined) delete process.env.DSH_SMOKE;
    else process.env.DSH_SMOKE = old;
  });
  process.env.DSH_SMOKE = '1';
  await applyRendererConfigPatch({ openAtLogin: true }, options);
  assert.equal(config.read().openAtLogin, true);
  assert.deepEqual(calls, []);
});

test('a cancelled toggle restart writes the toggle back and reports it to the Settings window', async () => {
  const config = store({ remoteWorkspaceEnabled: true, whaleAssistantEnabled: false }), logs = [];
  const saved = await applyRendererConfigPatch({ remoteWorkspaceEnabled: false }, {
    harness: {}, configIO: config.io, waitForRestart: true, log: line => logs.push(line),
    startHarness: async () => ({ proceeded: false, code: 'cancelled' }),
  });
  assert.equal(saved.remoteWorkspaceEnabled, true);
  assert.equal(saved.restartCancelled, true);
  assert.equal(config.read().remoteWorkspaceEnabled, true, 'The config keeps matching the running Harness');
  assert.match(logs[0], /cancelled/);
  assert.equal(importGuard.isMaintenanceHeld(), false);
});

test('cancelling a plugin restart reverts only the plugin in a mixed settings change', async () => {
  const config = store({ remoteWorkspaceEnabled: true, openAtLogin: false });
  const calls = [];
  const saved = await applyRendererConfigPatch({ remoteWorkspaceEnabled: false, openAtLogin: true }, {
    app: { isPackaged: false, setLoginItemSettings: options => calls.push(options) },
    harness: {}, configIO: config.io, waitForRestart: true,
    startHarness: async () => ({ proceeded: false, code: 'cancelled' }),
  });
  assert.equal(saved.restartCancelled, true);
  assert.deepEqual(config.read(), { remoteWorkspaceEnabled: true, openAtLogin: true });
  assert.deepEqual(calls, [{ openAtLogin: true }]);
});

test('a completed toggle restart keeps the new value without asking again', async () => {
  const config = store({ whaleAssistantEnabled: false });
  const restarts = [];
  const saved = await applyRendererConfigPatch({ whaleAssistantEnabled: true }, {
    harness: {}, configIO: config.io, waitForRestart: true, startHarness: async (_token, options) => { restarts.push(options); },
  });
  assert.deepEqual(restarts, [{ preConfirmed: true }]);
  assert.equal(saved.whaleAssistantEnabled, true);
  assert.equal(saved.restartCancelled, undefined);
  assert.equal(config.read().whaleAssistantEnabled, true);
});

test('a restart that fails after teardown is not mistaken for a refusal', async () => {
  for (const startHarness of [async () => ({ ok: false, error: 'start failed' }), async () => { throw new Error('boom'); }]) {
    const config = store({ remoteWorkspaceEnabled: true });
    const saved = await applyRendererConfigPatch({ remoteWorkspaceEnabled: false }, { harness: {}, configIO: config.io, waitForRestart: true, startHarness });
    assert.equal(saved.remoteWorkspaceEnabled, false);
    assert.equal(config.read().remoteWorkspaceEnabled, false, 'The attempted start used the new value');
  }
});

test('callers that do not wait get the saved config first and a refused restart still writes the toggle back', async () => {
  const config = store({ whaleAssistantEnabled: false });
  let settle;
  const settled = new Promise(resolve => { settle = resolve; });
  const saved = applyRendererConfigPatch({ whaleAssistantEnabled: true }, {
    harness: {}, configIO: config.io,
    startHarness: async () => { setImmediate(settle); return { proceeded: false, code: 'maintenance-in-progress' }; },
  });
  assert.equal(saved.whaleAssistantEnabled, true, 'Returned synchronously before the restart');
  await settled;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(config.read().whaleAssistantEnabled, false);
  assert.equal(importGuard.isMaintenanceHeld(), false);
});

test('patches without a built-in plugin toggle neither restart nor wait', () => {
  const config = store({ closeToTray: true });
  const saved = applyRendererConfigPatch({ closeToTray: false }, {
    harness: {}, configIO: config.io, waitForRestart: true, startHarness: async () => { throw new Error('must not restart'); },
  });
  assert.equal(saved.closeToTray, false);
  assert.equal(importGuard.isMaintenanceHeld(), false);
});

for (const refused of [false, true]) {
  test(`the IM toggle restarts Harness and ${refused ? 'restores its value on refusal' : 'keeps the new value on success'}`, async () => {
    const config = store({ dshImEnabled: true });
    let restarts = 0;
    const saved = await applyRendererConfigPatch({ dshImEnabled: false }, {
      harness: {}, configIO: config.io, waitForRestart: true,
      startHarness: async () => {
        restarts++;
        assert.equal(config.read().dshImEnabled, false);
        return refused ? { proceeded: false, code: 'cancelled' } : undefined;
      },
    });
    assert.equal(restarts, 1);
    assert.equal(saved.dshImEnabled, refused);
    assert.equal(config.read().dshImEnabled, refused);
    assert.equal(saved.restartCancelled, refused ? true : undefined);
    assert.equal(importGuard.isMaintenanceHeld(), false);
  });
}

for (const refused of [false, true]) {
  test(`the ACP agents toggle restarts Harness and ${refused ? 'restores its value on refusal' : 'keeps the new value on success'}`, async () => {
    const config = store({ acpAgentsEnabled: false });
    let restarts = 0;
    const saved = await applyRendererConfigPatch({ acpAgentsEnabled: true }, {
      harness: {}, configIO: config.io, waitForRestart: true,
      startHarness: async () => {
        restarts++;
        assert.equal(config.read().acpAgentsEnabled, true);
        return refused ? { proceeded: false, code: 'cancelled' } : undefined;
      },
    });
    assert.equal(restarts, 1);
    assert.equal(saved.acpAgentsEnabled, !refused);
    assert.equal(config.read().acpAgentsEnabled, !refused);
    assert.equal(saved.restartCancelled, refused ? true : undefined);
    assert.equal(importGuard.isMaintenanceHeld(), false);
  });
}

test('applyRendererConfigPatch prompts for confirmation on CREDENTIALS_DECRYPT_MISMATCH and retries when approved', async () => {
  let config = { githubToken: '' };
  let confirmCalls = 0;
  const io = {
    load: () => config,
    save: (patch, opts) => {
      if (!opts?.overwriteUnreadableCredentials) {
        throw Object.assign(new Error('mismatch'), { code: 'CREDENTIALS_DECRYPT_MISMATCH' });
      }
      config = { ...config, ...patch };
      return config;
    },
  };

  await assert.rejects(
    () => applyRendererConfigPatch({ githubToken: 'ghp_new' }, {
      configIO: io,
      confirmOverwriteUnreadableCredentials: async () => {
        confirmCalls += 1;
        return false;
      },
    }),
    (err) => err && err.code === 'CREDENTIALS_DECRYPT_MISMATCH',
  );
  assert.equal(confirmCalls, 1);
  assert.equal(config.githubToken, '');
  assert.equal(importGuard.isMaintenanceHeld(), false);

  const saved = await applyRendererConfigPatch({ githubToken: 'ghp_new' }, {
    configIO: io,
    confirmOverwriteUnreadableCredentials: async () => {
      confirmCalls += 1;
      return true;
    },
  });
  assert.equal(confirmCalls, 2);
  assert.equal(saved.githubToken, 'ghp_new');
  assert.equal(config.githubToken, 'ghp_new');
  assert.equal(importGuard.isMaintenanceHeld(), false);
});

test('saving the existing built-in toggle does not restart a healthy service', async () => {
  const config = store({ whaleAssistantEnabled: true });
  let restarts = 0;
  const saved = await applyRendererConfigPatch({ whaleAssistantEnabled: true }, {
    configIO: config.io, harness: {}, waitForRestart: true,
    startHarness: async () => { restarts += 1; },
  });
  assert.equal(saved.whaleAssistantEnabled, true);
  assert.equal(restarts, 0);
  assert.equal(importGuard.isMaintenanceHeld(), false);
});

test('a failed overwrite prompt releases maintenance before the next config edit', async () => {
  for (const prompt of [
    () => { throw new Error('prompt failed'); },
    async () => { throw new Error('prompt failed'); },
  ]) {
    const mismatch = Object.assign(new Error('mismatch'), { code: 'CREDENTIALS_DECRYPT_MISMATCH' });
    const configIO = { load: () => ({}), save: () => { throw mismatch; } };
    await assert.rejects(async () => applyRendererConfigPatch({ closeToTray: true }, {
      configIO, confirmOverwriteUnreadableCredentials: prompt,
    }), /prompt failed/);
    assert.equal(importGuard.isMaintenanceHeld(), false);
    assert.equal(applyRendererConfigPatch({ closeToTray: true }, { configIO: store({}).io }).closeToTray, true);
  }
});
