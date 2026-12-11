'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { withUpdateCenter, legacyCheck } = require('./legacy');

test('legacyCheck maps error, available, and current Update Center snapshots', () => {
  assert.deepEqual(legacyCheck({
    phase: 'error',
    current: '0.3.16',
    route: 'github',
    target: { version: '0.3.17', tag: 'v0.3.17', notes: 'fixes' },
    error: { message: 'network timeout' },
  }), {
    status: 'error',
    current: '0.3.16',
    latest: '0.3.17',
    tag: 'v0.3.17',
    notes: 'fixes',
    route: 'github',
    message: 'network timeout',
    updateCenter: true,
  });

  assert.deepEqual(legacyCheck({
    phase: 'available',
    current: '0.3.16',
    route: 'mirror',
    target: { version: '0.3.17', tag: 'v0.3.17', notes: 'release notes' },
    error: null,
  }), {
    status: 'available',
    current: '0.3.16',
    latest: '0.3.17',
    tag: 'v0.3.17',
    notes: 'release notes',
    route: 'mirror',
    message: '',
    updateCenter: true,
  });

  assert.deepEqual(legacyCheck({
    phase: 'idle',
    current: '0.3.17',
    route: 'github',
    target: null,
    error: null,
  }), {
    status: 'current',
    current: '0.3.17',
    latest: '0.3.17',
    tag: '',
    notes: '',
    route: 'github',
    message: '',
    updateCenter: true,
  });
});

test('withUpdateCenter routes checkUpdate, installUpdate phases, and installRelease to Update Center', async () => {
  const calls = [];
  let opened = 0;
  let currentPhase = 'idle';
  const checkSnapshot = {
    phase: 'available',
    current: '0.3.16',
    route: 'github',
    target: { version: '0.3.17', tag: 'v0.3.17', notes: 'notes' },
  };

  const center = {
    snapshot: () => ({ phase: currentPhase }),
    command: async (name, ...args) => {
      calls.push([name, ...args]);
      return checkSnapshot;
    },
  };
  const baseService = {
    status: () => ({ ok: true }),
    extra: 'preserved',
  };

  const wrapped = withUpdateCenter(baseService, center, () => { opened += 1; });

  assert.equal(wrapped.extra, 'preserved');
  assert.deepEqual(wrapped.status(), { ok: true });

  const checkResult = await wrapped.checkUpdate();
  assert.equal(checkResult.status, 'available');
  assert.equal(checkResult.latest, '0.3.17');
  assert.equal(checkResult.updateCenter, true);
  assert.deepEqual(calls, [['check']]);

  const phaseToExpectedCommand = [
    ['ready', 'install'],
    ['available', 'download'],
    ['paused', 'resume'],
    ['error', 'resume'],
  ];

  for (const [phase, expectedCmd] of phaseToExpectedCommand) {
    calls.length = 0;
    opened = 0;
    currentPhase = phase;
    const res = await wrapped.installUpdate();
    assert.equal(opened, 1, `phase=${phase} must open update center`);
    assert.deepEqual(calls, [[expectedCmd]], `phase=${phase} must invoke ${expectedCmd}`);
    assert.deepEqual(res, { status: 'opened', launched: false, updateCenter: true });
  }

  // Non-actionable phase (e.g. already downloading) opens center without issuing a duplicate command.
  calls.length = 0;
  opened = 0;
  currentPhase = 'downloading';
  const downloadingRes = await wrapped.installUpdate();
  assert.equal(opened, 1);
  assert.deepEqual(calls, []);
  assert.deepEqual(downloadingRes, { status: 'opened', launched: false, updateCenter: true });

  // installRelease opens center and delegates to installVersion(tag).
  calls.length = 0;
  opened = 0;
  const releaseRes = await wrapped.installRelease('v0.3.15');
  assert.equal(opened, 1);
  assert.deepEqual(calls, [['installVersion', 'v0.3.15']]);
  assert.deepEqual(releaseRes, { status: 'opened', launched: false, updateCenter: true });
});
