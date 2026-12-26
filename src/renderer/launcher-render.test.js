'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const uiSrc = path.resolve(__dirname, '../launcher-ui/src');

test('launcher-ui SettingsView includes theme, language, route, and plugin diagnostics', () => {
  const settings = fs.readFileSync(path.join(uiSrc, 'views/SettingsView.tsx'), 'utf8');
  assert.match(settings, /setThemePreference/);
  assert.match(settings, /setAppLocale/);
  assert.match(settings, /id="settings-plugins"/);
  assert.match(settings, /id="opt-ask"/);
  assert.match(settings, /id="opt-auto"/);
});
