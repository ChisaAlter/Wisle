'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const {
  CONTINUOUS_MODE_PACKAGE,
  CONTINUOUS_MODE_INSERT_ID,
  CONTINUOUS_MODE_OVERLAY_FILENAME,
  CONTINUOUS_MODE_BEGIN,
  CONTINUOUS_MODE_END,
  withoutContinuousModeAliases,
  continuousModeImplicated,
  ensureDesktopContinuousMode,
  ensureDesktopContinuousModeAsync,
} = require('./dsh-continuous-mode-desktop');

function makeSource(root, { peerDependencies } = {}) {
  const dir = path.join(root, 'source');
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: CONTINUOUS_MODE_PACKAGE,
    version: '1.13.2',
    type: 'module',
    exports: {
      '.': './index.js',
      './client': './client.js',
      './package.json': './package.json',
    },
    ...(peerDependencies ? { peerDependencies } : {}),
  }, null, 2), 'utf8');
  fs.writeFileSync(path.join(dir, 'index.js'), 'export const name = "dsh-continuous-mode";\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'client.js'), 'window.__ModuleLoader__.load({ id: "dsh-continuous-mode", factory() { return {}; } });\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'lib', 'policies.js'), 'export const API_PREFIX = "/continuous-mode/api-v2";\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'cordis.patch.yml'),
    `- insert:\n    - id: ${CONTINUOUS_MODE_INSERT_ID}\n      name: "dsh-continuous-mode"\n`,
    'utf8',
  );
  return dir;
}

function overlayPath(profileDir) {
  return path.join(profileDir, 'desktop-plugins', CONTINUOUS_MODE_PACKAGE, CONTINUOUS_MODE_OVERLAY_FILENAME);
}

test('ensureDesktopContinuousMode stages runtime, junctions node_modules, and writes overlay without touching cordis.patch.yml', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dshd-cm-'));
  try {
    const source = makeSource(root);
    const profileDir = path.join(root, 'profile');
    const result = ensureDesktopContinuousMode({ sourceDir: source, profileDir });
    assert.equal(result.ok, true);
    assert.equal(result.added, true);
    assert.equal(result.overlayFile, overlayPath(profileDir));
    assert.equal(result.href, pathToFileURL(result.runtimeDir).href);

    const linked = path.join(profileDir, 'node_modules', CONTINUOUS_MODE_PACKAGE);
    assert.equal(fs.realpathSync(linked), fs.realpathSync(result.runtimeDir));
    assert.equal(fs.existsSync(path.join(linked, 'index.js')), true);
    assert.equal(fs.existsSync(path.join(linked, 'client.js')), true);
    assert.equal(fs.existsSync(path.join(linked, 'lib', 'policies.js')), true);

    const overlay = fs.readFileSync(result.overlayFile, 'utf8');
    assert.match(overlay, new RegExp(`id: ${CONTINUOUS_MODE_INSERT_ID}`));
    assert.match(overlay, /name: "dsh-continuous-mode"/);
    assert.equal(fs.existsSync(path.join(profileDir, 'cordis.patch.yml')), false);

    const again = ensureDesktopContinuousMode({ sourceDir: source, profileDir });
    assert.equal(again.ok, true);
    assert.equal(again.added, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ensureDesktopContinuousModeAsync links @deepseek-ai/schemastery peer from harnessRoot', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dshd-cm-peer-'));
  try {
    const source = makeSource(root, { peerDependencies: { '@deepseek-ai/schemastery': '^3.18.2' } });
    const profileDir = path.join(root, 'profile');
    const harnessRoot = path.join(root, 'harness');
    const schemasteryDir = path.join(harnessRoot, 'node_modules', '@deepseek-ai', 'schemastery');
    fs.mkdirSync(schemasteryDir, { recursive: true });
    fs.writeFileSync(path.join(harnessRoot, 'package.json'), JSON.stringify({ name: 'harness-stub' }), 'utf8');
    fs.writeFileSync(path.join(schemasteryDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/schemastery', version: '3.18.2' }), 'utf8');

    const result = await ensureDesktopContinuousModeAsync({ sourceDir: source, profileDir, harnessRoot });
    assert.equal(result.ok, true);
    const linkedPeer = path.join(result.runtimeDir, 'node_modules', '@deepseek-ai', 'schemastery');
    assert.equal(fs.existsSync(path.join(linkedPeer, 'package.json')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ensureDesktopContinuousMode removes legacy managed block and respects enabled:false', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dshd-cm-mig-'));
  try {
    const source = makeSource(root);
    const profileDir = path.join(root, 'profile');
    fs.mkdirSync(profileDir, { recursive: true });
    const patchFile = path.join(profileDir, 'cordis.patch.yml');
    fs.writeFileSync(patchFile, [
      '- insert:',
      '    - id: user-row',
      '      name: "user-row"',
      CONTINUOUS_MODE_BEGIN,
      '- insert:',
      `    - id: ${CONTINUOUS_MODE_INSERT_ID}`,
      `      name: ${JSON.stringify(CONTINUOUS_MODE_PACKAGE)}`,
      CONTINUOUS_MODE_END,
      '',
    ].join('\n'), 'utf8');

    const mounted = ensureDesktopContinuousMode({ sourceDir: source, profileDir });
    assert.equal(mounted.ok, true);
    assert.equal(mounted.patchChanged, true);
    assert.equal(fs.existsSync(mounted.overlayFile), true);
    assert.doesNotMatch(fs.readFileSync(patchFile, 'utf8'), new RegExp(CONTINUOUS_MODE_INSERT_ID));

    const disabled = ensureDesktopContinuousMode({ sourceDir: source, profileDir, enabled: false });
    assert.equal(disabled.ok, true);
    assert.equal(disabled.disabled, true);
    assert.equal(fs.existsSync(overlayPath(profileDir)), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('withoutContinuousModeAliases strips aliases and continuousModeImplicated detects failure evidence', () => {
  assert.deepEqual(
    withoutContinuousModeAliases(['dsh-continuous-mode', 'continuous-mode', 'other-plugin']),
    ['other-plugin'],
  );
  assert.equal(continuousModeImplicated("Cannot find package 'dsh-continuous-mode' imported from profile"), true);
  assert.equal(continuousModeImplicated("Cannot find package 'unrelated-plugin' imported from profile"), false);
});
