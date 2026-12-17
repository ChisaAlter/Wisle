'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_SUMMARY_CHARS,
  MAX_DETAIL_CHARS,
  clipText,
  stripStackFrames,
  shortenModuleSpecifier,
  summarizeErrorText,
  capDiagnosticDetail,
  isVerboseErrorText,
  hasStackOrDiagnosticDump,
} = require('./error-format');

test('summarizeErrorText condenses official StartupError with stack traces into a concise 1-line summary', () => {
  const raw = [
    'dsh: startup failed: 3 required plugins did not activate',
    '',
    'Failed plugins (3):',
    '  web-startup',
    '    Package: @deepseek-ai/dsh-web-app/startup',
    "    failed to import: Error [ERR_MODULE_NOT_FOUND]: Cannot find module 'C:\\AI\\Deepseek-Harness-Desktop\\vendor\\deepseek-harness\\packages\\bundle\\web-app\\lib\\public-url-D_dMK-yI.js' imported from C:\\AI\\Deepseek-Harness-Desktop\\vendor\\deepseek-harness\\packages\\bundle\\web-app\\lib\\startup.js",
    '        at finalizeResolution (node:internal/modules/esm/resolve:274:11)',
    '        at moduleResolve (node:internal/modules/esm/resolve:864:18)',
    '  web-runtime (required)',
    '    Package: @deepseek-ai/dsh-web-app',
    '    failed to import: Error [ERR_MODULE_NOT_FOUND]: Cannot find module',
    '  webserver (required)',
    '    Package: @deepseek-ai/dsh-web-server',
  ].join('\n');

  const summary = summarizeErrorText(raw);
  assert.ok(summary.length <= MAX_SUMMARY_CHARS);
  assert.equal(summary.includes('\n'), false);
  assert.match(summary, /dsh: startup failed: 3 required plugins did not activate/);
  assert.match(summary, /web-startup/);
  assert.match(summary, /web-runtime/);
  assert.match(summary, /ERR_MODULE_NOT_FOUND/);
  assert.match(summary, /public-url-D_dMK-yI\.js/);
  assert.doesNotMatch(summary, /at finalizeResolution/);
});

test('summarizeErrorText preserves port-bind root cause in StartupError summary', () => {
  const raw = [
    'dsh: startup failed: 1 required plugin did not activate',
    '',
    'Failed plugins (1):',
    '  webserver (required)',
    '    Error: listen EADDRINUSE: address already in use 127.0.0.1:3080',
    '        at Server.setupListenHandle [as _listen2] (node:net:1898:16)',
  ].join('\n');

  const summary = summarizeErrorText(raw);
  assert.match(summary, /listen EADDRINUSE/);
  assert.doesNotMatch(summary, /setupListenHandle/);
});

test('summarizeErrorText strips Electron IPC prefixes, ANSI codes, and diagnostic section dumps', () => {
  const ipcErr = "\x1B[31mError invoking remote method 'shell:restart': Error: EACCES: permission denied\x1B[0m\n    at ipcMain (electron/js2c/browser_init:1:2)";
  assert.equal(summarizeErrorText(ipcErr), 'EACCES: permission denied');

  const withDump = summarizeErrorText('plugin boot failed', {
    diagnostic: '--- startup composition ---\n{"plugins":[]}',
  });
  assert.equal(withDump, 'plugin boot failed');

  const withConcreteDiag = summarizeErrorText('startup failed', {
    diagnostic: 'ERR_MODULE_NOT_FOUND: Cannot find module cordis-broken-plugin',
  });
  assert.equal(withConcreteDiag, 'startup failed: ERR_MODULE_NOT_FOUND: Cannot find module cordis-broken-plugin');
});

test('clipText and capDiagnosticDetail preserve surrogate pairs and bound multi-KB payloads', () => {
  const emoji = '🚀'.repeat(20);
  const clipped = clipText(emoji, 11);
  assert.ok(clipped.endsWith('…'));
  assert.equal(/[\uD800-\uDBFF]$/.test(clipped.slice(0, -1)), false);

  const giant = 'x'.repeat(MAX_DETAIL_CHARS + 5000);
  const capped = capDiagnosticDetail(giant);
  assert.ok(capped.length <= MAX_DETAIL_CHARS);
  assert.match(capped, /truncated at 16384 characters/);
});

test('stripStackFrames, shortenModuleSpecifier, and predicates handle edge cases', () => {
  assert.equal(
    shortenModuleSpecifier('C:\\repo\\node_modules\\@deepseek-ai\\dsh-web-app\\lib\\startup.js'),
    '@deepseek-ai/dsh-web-app/lib/startup.js',
  );
  assert.equal(
    shortenModuleSpecifier('file:///C:/repo/lib/public-url-D_dMK-yI.js'),
    'public-url-D_dMK-yI.js',
  );
  assert.equal(
    stripStackFrames('Error: boom\n    at foo (bar.js:1:2)\n--- startup entries ---\nsecret'),
    'Error: boom',
  );
  assert.equal(hasStackOrDiagnosticDump('Error: boom\n    at foo (bar.js:1:2)'), true);
  assert.equal(hasStackOrDiagnosticDump('web boot: 1 entry did not activate\nuser-pack: import failed'), false);
  assert.equal(isVerboseErrorText('short error'), false);
  assert.equal(isVerboseErrorText('line1\nline2'), true);
});
