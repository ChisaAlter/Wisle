'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const {
  guardStream,
  handleUncaughtException,
  isBrokenPipeStreamError,
  shouldSwallowUncaught,
} = require('./stdio-guard');

function errWith(code, syscall) {
  const err = new Error(`${code}: broken pipe, ${syscall || 'write'}`);
  err.code = code;
  if (syscall) {
    err.syscall = syscall;
  }
  return err;
}

test('stream guard swallows broken-pipe errors without throwing', () => {
  const stream = new EventEmitter();
  const logs = [];
  guardStream(stream, (message) => logs.push(message));
  // Without a listener EventEmitter would throw on 'error'.
  stream.emit('error', errWith('EPIPE', 'write'));
  stream.emit('error', errWith('EIO', 'write'));
  stream.emit('error', errWith('EBADF', 'write'));
  stream.emit('error', errWith('ERR_STREAM_DESTROYED'));
  assert.deepEqual(logs, []);
});

test('stream guard logs non-broken-pipe stream errors', () => {
  const stream = new EventEmitter();
  const logs = [];
  guardStream(stream, (message) => logs.push(message));
  stream.emit('error', errWith('ENOSPC', 'write'));
  assert.equal(logs.length, 1);
  assert.match(logs[0], /ENOSPC/);
});

test('stream guard installs exactly once', () => {
  const stream = new EventEmitter();
  guardStream(stream);
  guardStream(stream);
  assert.equal(stream.listenerCount('error'), 1);
});

test('uncaught classifier only accepts broken-pipe writes', () => {
  assert.equal(shouldSwallowUncaught(errWith('EPIPE', 'write')), true);
  assert.equal(shouldSwallowUncaught(errWith('EPIPE', 'writev')), true);
  assert.equal(shouldSwallowUncaught(errWith('ERR_STREAM_DESTROYED')), true);
  // Read-side failures may be real bugs — must stay visible.
  assert.equal(shouldSwallowUncaught(errWith('EIO', 'read')), false);
  assert.equal(shouldSwallowUncaught(errWith('EBADF', 'write')), false);
  assert.equal(shouldSwallowUncaught(errWith('EPIPE', 'read')), false);
  assert.equal(shouldSwallowUncaught(new Error('TypeError: boom')), false);
  assert.equal(shouldSwallowUncaught(null), false);
});

test('handleUncaughtException swallows EPIPE write and logs it', () => {
  const logs = [];
  let reports = 0;
  const outcome = handleUncaughtException(errWith('EPIPE', 'write'), {
    log: (message) => logs.push(message),
    report: () => { reports += 1; },
  });
  assert.equal(outcome, 'swallowed');
  assert.equal(reports, 0);
  assert.equal(logs.length, 1);
});

test('handleUncaughtException logs every other error and hands it to the crash report', () => {
  const logs = [];
  const reported = [];
  const boom = new Error('boom');
  const outcome = handleUncaughtException(boom, {
    log: (message) => logs.push(message),
    report: (err) => reported.push(err),
  });
  assert.equal(outcome, 'reported');
  assert.deepEqual(reported, [boom]);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /boom/);
});

test('a failing or rejecting report never becomes a second uncaught error', async () => {
  const boom = new Error('boom');
  assert.equal(handleUncaughtException(boom, { report: () => { throw new Error('report failed'); } }), 'reported');
  assert.equal(handleUncaughtException(boom, { report: () => Promise.reject(new Error('report failed')) }), 'reported');
  // An unhandled rejection from the report would fail the test process here.
  await new Promise((resolve) => setImmediate(resolve));
});

test('the guard never shows a native error box', () => {
  const source = fs.readFileSync(path.join(__dirname, 'stdio-guard.js'), 'utf8');
  assert.doesNotMatch(source, /showErrorBox|showMessageBox/);
  assert.equal(handleUncaughtException(new Error('boom')), 'reported');
});

test('isBrokenPipeStreamError covers stdio codes only', () => {
  assert.equal(isBrokenPipeStreamError(errWith('EPIPE', 'write')), true);
  assert.equal(isBrokenPipeStreamError(errWith('ENOSPC', 'write')), false);
  assert.equal(isBrokenPipeStreamError(undefined), false);
});

test('handleUncaughtException routes pre-UI errors to onFatalStartup and keeps post-UI errors stay-alive', () => {
  let startupPhase = true;
  const logs = [];
  const reported = [];
  const fatal = [];
  const deps = {
    log: (message) => logs.push(message),
    report: (err) => reported.push(err),
    isStartupPhase: () => startupPhase,
    onFatalStartup: (err) => fatal.push(err),
  };

  const preUiErr = new Error('pre-UI mkdir failure');
  assert.equal(handleUncaughtException(preUiErr, deps), 'fatal-startup');
  assert.deepEqual(fatal, [preUiErr]);
  assert.deepEqual(reported, []);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /pre-UI mkdir failure/);

  startupPhase = false;
  const postUiErr = new Error('post-UI runtime error');
  assert.equal(handleUncaughtException(postUiErr, deps), 'reported');
  assert.deepEqual(fatal, [preUiErr]);
  assert.deepEqual(reported, [postUiErr]);
  assert.equal(logs.length, 2);
  assert.match(logs[1], /post-UI runtime error/);
});

test('handleUncaughtException still swallows EPIPE write errors during startup phase', () => {
  const logs = [];
  let fatalCalls = 0;
  let reportCalls = 0;
  const outcome = handleUncaughtException(errWith('EPIPE', 'write'), {
    log: (message) => logs.push(message),
    report: () => { reportCalls += 1; },
    isStartupPhase: () => true,
    onFatalStartup: () => { fatalCalls += 1; },
  });
  assert.equal(outcome, 'swallowed');
  assert.equal(fatalCalls, 0);
  assert.equal(reportCalls, 0);
  assert.equal(logs.length, 1);
});

test('handleUncaughtException isolates throwing or rejecting startup hooks', async () => {
  const boom = new Error('startup boom');
  assert.equal(handleUncaughtException(boom, {
    isStartupPhase: () => true,
    onFatalStartup: () => { throw new Error('fatal hook threw'); },
  }), 'fatal-startup');
  assert.equal(handleUncaughtException(boom, {
    isStartupPhase: () => true,
    onFatalStartup: () => Promise.reject(new Error('fatal hook rejected')),
  }), 'fatal-startup');
  assert.equal(handleUncaughtException(boom, {
    isStartupPhase: () => { throw new Error('predicate failed'); },
    onFatalStartup: () => { throw new Error('must not run'); },
  }), 'reported');
  await new Promise((resolve) => setImmediate(resolve));
});
