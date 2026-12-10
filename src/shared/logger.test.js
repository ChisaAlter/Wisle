'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  LOG_LEVELS,
  SECRET_KEY_RE,
  configureDefaultLogger,
  createConsoleSink,
  createLogger,
  createRingBufferSink,
  createRotatingFileSink,
  formatLogEntry,
  getLogger,
  getMainLogBuffer,
  ignoreExpectedError,
  redactValue,
} = require('./logger');
const browserLogger = require('./browser-logger');

const tempDirs = [];
test.after(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test('createLogger filters by level and formats ISO timestamps and subsystem scope', () => {
  const recorded = [];
  const fixedNow = () => new Date('2026-12-09T10:20:30.456Z');
  const logger = createLogger({
    scope: 'ipc',
    level: 'warn',
    now: fixedNow,
    sinks: [(entry, line) => recorded.push({ entry, line })],
  });

  logger.debug('hidden debug');
  logger.info('hidden info');
  logger.warn('dropped channel', { channel: 'shell:ping' });
  logger.error('handler exploded', new Error('kaboom'));

  assert.equal(recorded.length, 2);
  assert.equal(recorded[0].entry.level, 'warn');
  assert.equal(recorded[0].entry.scope, 'ipc');
  assert.equal(recorded[0].entry.timestamp, '2026-12-09T10:20:30.456Z');
  assert.equal(
    recorded[0].line,
    '2026-12-09T10:20:30.456Z [WARN] [ipc] dropped channel {"channel":"shell:ping"}',
  );
  assert.equal(recorded[1].entry.level, 'error');
  assert.match(recorded[1].line, /^2026-12-09T10:20:30\.456Z \[ERROR\] \[ipc\] handler exploded /);
  assert.match(recorded[1].line, /"message":"kaboom"/);

  logger.setLevel('debug');
  assert.equal(logger.getLevel(), 'debug');
  logger.debug('now visible');
  assert.equal(recorded.length, 3);

  logger.setLevel('silent');
  logger.error('silenced');
  assert.equal(recorded.length, 3);
  assert.ok(LOG_LEVELS.debug < LOG_LEVELS.info && LOG_LEVELS.warn < LOG_LEVELS.error);
});

test('child loggers compose scopes and inherit/merge structured metadata', () => {
  const entries = [];
  const root = createLogger({
    scope: 'main',
    level: 'debug',
    now: () => new Date('2026-12-09T00:00:00.000Z'),
    sinks: [(entry) => entries.push(entry)],
  });
  const child = root.child('chrome', { windowId: 7 });
  const grandChild = child.child('material', { material: 'acrylic' });

  grandChild.warn('apply failed', { reason: 'unsupported' });

  assert.equal(entries.length, 1);
  assert.equal(entries[0].scope, 'main:chrome:material');
  assert.deepEqual(entries[0].meta, {
    windowId: 7,
    material: 'acrylic',
    reason: 'unsupported',
  });
});

test('secret redaction masks credential keys and inline secrets while preserving non-secrets', () => {
  assert.equal(SECRET_KEY_RE.test('githubToken'), true);
  assert.equal(SECRET_KEY_RE.test('sessionSecret'), true);
  assert.equal(SECRET_KEY_RE.test('userPassword'), true);
  assert.equal(SECRET_KEY_RE.test('muxCookie'), true);
  assert.equal(SECRET_KEY_RE.test('outputTokens'), false);

  const cyclic = { name: 'node', apiToken: 'ghp_super_secret' };
  cyclic.self = cyclic;

  const hostile = {};
  Object.defineProperty(hostile, 'boom', {
    enumerable: true,
    get() { throw new Error('getter failed'); },
  });

  const redacted = redactValue({
    githubToken: 'ghp_123456',
    nested: {
      clientSecret: 'sec_999',
      password: 'hunter2',
      sessionCookie: 'sid=abc',
      outputTokens: 4200,
    },
    cyclic,
    hostile,
    header: 'Authorization: Bearer my-jwt-token-value',
    query: 'token=raw_secret_val&ok=1',
  });

  assert.equal(redacted.githubToken, '[REDACTED]');
  assert.equal(redacted.nested.clientSecret, '[REDACTED]');
  assert.equal(redacted.nested.password, '[REDACTED]');
  assert.equal(redacted.nested.sessionCookie, '[REDACTED]');
  assert.equal(redacted.nested.outputTokens, 4200);
  assert.equal(redacted.cyclic.apiToken, '[REDACTED]');
  assert.equal(redacted.cyclic.self, '[Circular]');
  assert.equal(redacted.hostile.boom, '[Unreadable]');
  assert.equal(redacted.header, 'Authorization: Bearer [REDACTED]');
  assert.equal(redacted.query, 'token=[REDACTED]');

  const lines = [];
  const logger = createLogger({
    scope: 'auth',
    level: 'info',
    sinks: [(_entry, line) => lines.push(line)],
  });
  logger.info('request failed with Bearer secret-abc-123', {
    accessToken: 'tok_live_999',
    refreshCookie: 'cookie_xyz',
    tokensUsed: 12,
  });
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /secret-abc-123|tok_live_999|cookie_xyz/);
  assert.match(lines[0], /"accessToken":"\[REDACTED\]"/);
  assert.match(lines[0], /"refreshCookie":"\[REDACTED\]"/);
  assert.match(lines[0], /"tokensUsed":12/);
});

test('ring buffer bounds entries and UTF-8 bytes without splitting multibyte characters', () => {
  const ring = createRingBufferSink({ maxEntries: 3, maxBytes: 1024 });
  const logger = createLogger({
    scope: 'ring',
    level: 'info',
    now: () => new Date('2026-12-09T00:00:00.000Z'),
    sinks: [ring],
  });
  for (let i = 1; i <= 5; i += 1) {
    logger.info(`event-${i}`);
  }
  assert.equal(ring.size(), 3);
  assert.deepEqual(
    ring.entries().map((e) => e.message),
    ['event-3', 'event-4', 'event-5'],
  );

  // UTF-8 byte boundary truncation
  const tiny = createRingBufferSink({ maxEntries: 10, maxBytes: 12 });
  const entry = { timestamp: '2026-12-09T00:00:00.000Z', level: 'info', scope: 'x', message: '鲸'.repeat(20) };
  tiny.write(entry, formatLogEntry(entry));
  const kept = tiny.snapshot().join('');
  assert.ok(Buffer.byteLength(kept, 'utf8') <= 12);
  assert.equal(tiny.byteLength(), Buffer.byteLength(kept, 'utf8'));
  assert.ok(!kept.includes('\uFFFD'));

  tiny.clear();
  assert.equal(tiny.size(), 0);
  assert.equal(tiny.byteLength(), 0);
});

test('sink failures never throw and never block subsequent sinks', () => {
  const delivered = [];
  const logger = createLogger({
    scope: 'resilience',
    level: 'info',
    sinks: [
      () => { throw new Error('broken sink 1'); },
      { write() { throw new Error('broken sink 2'); } },
      (entry, line) => delivered.push({ entry, line }),
    ],
  });

  assert.doesNotThrow(() => {
    logger.warn('still delivered');
  });
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].entry.message, 'still delivered');
});

test('rotating file sink writes, rotates, and never throws on invalid paths', () => {
  const dir = tempDir('wisle-log-rotate-');
  const filePath = path.join(dir, 'app.log');
  const fileSink = createRotatingFileSink({ filePath, maxBytes: 1024, maxFiles: 2 });
  const logger = createLogger({
    scope: 'file',
    level: 'info',
    now: () => new Date('2026-12-09T00:00:00.000Z'),
    sinks: [fileSink],
  });
  for (let i = 0; i < 30; i += 1) {
    logger.info(`entry-${i}-${'a'.repeat(40)}`);
  }
  assert.equal(fs.existsSync(filePath), true);
  assert.equal(fs.existsSync(`${filePath}.1`), true);

  // Unwritable path (file used as directory) must not throw
  const badSink = createRotatingFileSink({ filePath: path.join(filePath, 'nested', 'bad.log') });
  assert.doesNotThrow(() => {
    badSink.write({ timestamp: '2026-12-09T00:00:00.000Z', level: 'error', scope: 'x', message: 'fail' }, 'line');
  });
});

test('console sink resolves console methods dynamically so test spies observe logs', () => {
  const captured = [];
  const fakeConsole = {
    info: (line) => captured.push(['info', line]),
    warn: (line) => captured.push(['warn', line]),
    error: (line) => captured.push(['error', line]),
    debug: (line) => captured.push(['debug', line]),
  };
  const logger = createLogger({
    scope: 'console-test',
    level: 'debug',
    now: () => new Date('2026-12-09T00:00:00.000Z'),
    sinks: [createConsoleSink(fakeConsole)],
  });
  logger.warn('careful');
  logger.error('bad');
  assert.equal(captured.length, 2);
  assert.equal(captured[0][0], 'warn');
  assert.match(captured[0][1], /\[WARN\] \[console-test\] careful/);
  assert.equal(captured[1][0], 'error');
});

test('ignoreExpectedError emits debug log with expectedReason and default ring buffer captures warnings', () => {
  const entries = [];
  const logger = createLogger({
    scope: 'cleanup',
    level: 'debug',
    sinks: [(entry) => entries.push(entry)],
  });
  logger.ignoreExpectedError('window already closed', new Error('Object has been destroyed'));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].level, 'debug');
  assert.equal(entries[0].meta.expectedReason, 'window already closed');
  assert.equal(entries[0].meta.error.message, 'Object has been destroyed');

  // Singleton ring buffer captures warn/error and ignoreExpectedError never throws
  const ring = getMainLogBuffer();
  ring.clear();
  const prevWarn = console.warn;
  console.warn = () => {};
  try {
    getLogger('ipc').warn('test singleton warning', { sessionToken: 'secret-1' });
    ignoreExpectedError('ipc', 'benign race', new Error('gone'));
  } finally {
    console.warn = prevWarn;
  }
  const lines = ring.snapshot();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /\[WARN\] \[ipc\] test singleton warning/);
  assert.doesNotMatch(lines[0], /secret-1/);
  ring.clear();

  // configureDefaultLogger smoke check
  const prevLevel = getLogger('probe').getLevel();
  configureDefaultLogger({ level: prevLevel });
  assert.equal(getLogger('probe').getLevel(), prevLevel);
});

test('browser-logger and mobile/web/ui/logger provide scoped redacting browser adapters', async () => {
  const browserLines = [];
  const bLog = browserLogger.createLogger({
    scope: 'pet',
    level: 'warn',
    now: () => new Date('2026-12-09T00:00:00.000Z'),
    sinks: [(_entry, line) => browserLines.push(line)],
  });
  bLog.info('ignored');
  bLog.warn('failed', { authToken: 'secret-tok', count: 3 });
  assert.equal(browserLines.length, 1);
  assert.match(browserLines[0], /^2026-12-09T00:00:00\.000Z \[WARN\] \[pet\] failed /);
  assert.doesNotMatch(browserLines[0], /secret-tok/);

  const mobileMod = await import('../../mobile/web/ui/logger.js');
  const mobileLines = [];
  const mLog = mobileMod.createLogger({
    scope: 'mobile:git',
    level: 'warn',
    now: () => new Date('2026-12-09T00:00:00.000Z'),
    sinks: [(_entry, line) => mobileLines.push(line)],
  });
  mLog.warn('refresh failed', { cookie: 'sid=123', branch: 'main' });
  assert.equal(mobileLines.length, 1);
  assert.doesNotMatch(mobileLines[0], /sid=123/);
  assert.match(mobileLines[0], /"branch":"main"/);
  assert.deepEqual(mobileMod.redactValue({ sessionToken: 'abc', ok: 1 }), { sessionToken: '[REDACTED]', ok: 1 });
  assert.doesNotThrow(() => mobileMod.ignoreExpectedError('mobile:git', 'aborted', new Error('abort')));
});
