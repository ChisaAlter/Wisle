'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createTestUpdateFlow } = require('./test-fixtures/app-updates');

test('gateInstallUpdate and openDesktopUpdate wait for commandManager.idle() before applying updates', async () => {
  const events = [];
  let releaseCommandManager;
  let entered = Promise.withResolvers();
  const commandManager = {
    idle: () => new Promise((resolve) => {
      events.push('idle:start');
      entered.resolve();
      releaseCommandManager = () => {
        events.push('idle:done');
        resolve();
      };
    }),
  };

  const state = {
    quitting: false,
    stoppingForQuit: false,
    updateCenter: null,
    updateInstalling: false,
    commandManager,
    desktopResources: {
      launcher: {
        installUpdate: async () => {
          events.push(`installUpdate:installing=${state.updateInstalling}`);
          return { launched: true };
        },
      },
    },
  };

  const flow = createTestUpdateFlow({ state });

  // 1. gateInstallUpdate must block until commandManager.idle() resolves.
  const gatePromise = flow.gateInstallUpdate(() => {}, { latest: '0.4.0' });
  await entered.promise;
  assert.deepEqual(events, ['idle:start']);
  assert.equal(state.updateInstalling, false);
  releaseCommandManager();
  await gatePromise;
  assert.deepEqual(events, ['idle:start', 'idle:done', 'installUpdate:installing=true']);
  assert.equal(state.updateInstalling, false);

  // 2. openDesktopUpdate must also wait for commandManager.idle() before installing.
  events.length = 0;
  entered = Promise.withResolvers();
  const openPromise = flow.openDesktopUpdate();
  await entered.promise;
  assert.deepEqual(events, ['idle:start']);
  releaseCommandManager();
  await openPromise;
  assert.deepEqual(events, ['idle:start', 'idle:done', 'installUpdate:installing=true']);
  assert.equal(state.updateInstalling, false);
});
