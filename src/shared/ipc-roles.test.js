'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { IPC_ROLES } = require('./ipc-roles');

test('IPC_ROLES is frozen and defines only top-level desktop roles', () => {
  assert.equal(Object.isFrozen(IPC_ROLES), true);
  assert.deepEqual(IPC_ROLES, {
    BOOT: 'boot',
    HARNESS: 'harness',
    LAUNCHER: 'launcher',
  });
  assert.equal('MARKETPLACE' in IPC_ROLES, false);
});
