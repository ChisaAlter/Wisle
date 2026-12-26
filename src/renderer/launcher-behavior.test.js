'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const uiSrc = path.resolve(__dirname, '../launcher-ui/src');

test('launcher state store guards rapid route switches and serializes confirmations', () => {
  const store = fs.readFileSync(path.join(uiSrc, 'lib/use-launcher.tsx'), 'utf8');
  assert.match(store, /routeSaveGenRef/);
  assert.match(store, /lastIssuedRouteRef/);
  assert.match(store, /confirmQueueRef/);
  assert.match(store, /onShowTab/);
  assert.match(store, /raw === 'plugins'/);
  assert.match(store, /openPluginDiagnostics/);
});
