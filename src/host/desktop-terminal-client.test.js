'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  executeDesktopTerminalList,
  executeDesktopTerminalRead,
  renderTerminalList,
  renderTerminalRead,
} = require('./desktop-terminal-client');

test('executeDesktopTerminalList calls GET /desktop/terminal/list with Bearer auth and renders summary', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          ok: true,
          sessions: [
            {
              id: 'term-1',
              cwd: '/projects/wisle',
              hasShellIntegration: true,
              latestCommand: { id: 'c1', command: 'npm test', exitCode: 1 },
            },
          ],
        };
      },
    };
  };

  const result = await executeDesktopTerminalList({ url: 'http://127.0.0.1:4321', token: 'tok' }, fakeFetch);
  assert.equal(result.ok, true);
  assert.equal(result.sessions.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:4321/desktop/terminal/list');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.headers.authorization, 'Bearer tok');

  const rendered = renderTerminalList(result);
  assert.match(rendered, /Terminal 1 \(term-1\)/);
  assert.match(rendered, /npm test \(exit 1\)/);
});

test('executeDesktopTerminalRead validates id, posts to /desktop/terminal/read, and renders command output', async () => {
  const missing = await executeDesktopTerminalRead({ url: 'http://127.0.0.1:4321', token: 'tok' }, {});
  assert.equal(missing.ok, false);
  assert.match(missing.error, /missing terminal id/);

  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          ok: true,
          id: 'term-1',
          cwd: '/projects/wisle',
          hasShellIntegration: true,
          activeCommand: null,
          commands: [
            {
              id: 'c1',
              command: 'npm test',
              cwd: '/projects/wisle',
              exitCode: 1,
              outputTail: 'TypeError: boom',
            },
          ],
          outputTail: 'TypeError: boom',
        };
      },
    };
  };

  const result = await executeDesktopTerminalRead(
    { url: 'http://127.0.0.1:4321', token: 'tok' },
    { id: 'term-1', maxLines: 40 },
    fakeFetch,
  );
  assert.equal(result.ok, true);
  assert.equal(calls[0].url, 'http://127.0.0.1:4321/desktop/terminal/read');
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].init.body), { id: 'term-1', maxLines: 40 });

  const rendered = renderTerminalRead(result);
  assert.match(rendered, /Terminal term-1/);
  assert.match(rendered, /Command: npm test \(exit 1/);
  assert.match(rendered, /TypeError: boom/);
});
