'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const uiSrc = path.resolve(__dirname, '../launcher-ui/src');
const html = fs.readFileSync(path.join(__dirname, 'launcher.html'), 'utf8');

test('launcher-ui bundle exists and AppShell exposes the 5 streamlined tabs', () => {
  const builtJs = path.join(__dirname, 'launcher-ui/launcher-app.js');
  const builtCss = path.join(__dirname, 'launcher-ui/launcher-app.css');
  assert.ok(fs.existsSync(builtJs), 'launcher-app.js must be built');
  assert.ok(fs.existsSync(builtCss), 'launcher-app.css must be built');
  assert.match(html, /launcher-app\.js/);

  const appShell = fs.readFileSync(path.join(uiSrc, 'components/AppShell.tsx'), 'utf8');
  for (const tab of ['home', 'components', 'versions', 'import', 'settings']) {
    assert.match(appShell, new RegExp(`id:\\s*'${tab}'`));
  }
  assert.doesNotMatch(appShell, /id:\s*'plugins'/);
});

test('launcher-ui uses @base-ui/react and kubai-icons-react/line', () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../launcher-ui/package.json'), 'utf8'));
  assert.ok(pkg.dependencies['@base-ui/react']);
  assert.ok(pkg.dependencies['kubai-icons-react']);
  const appShell = fs.readFileSync(path.join(uiSrc, 'components/AppShell.tsx'), 'utf8');
  assert.match(appShell, /from 'kubai-icons-react\/line'/);
});
