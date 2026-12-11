'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const {
  dshInstallAnchorCandidates,
  resolveDshInstallAnchors,
  resolveDshInstallAnchor,
  resolveOfficialDesktopHostEntry,
  resolveOfficialDesktopHostCliEntry,
  resolveDshBinEntry,
  resolveDshCliEntry,
  resolveDshWebDistIndex,
} = require('./dsh-install-anchor');

/** @param {string} file @param {string} [body] */
function touch(file, body = '{}') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, 'utf8');
  return file;
}

test('resolveDshInstallAnchor prefers official node_modules/@deepseek-ai/dsh over apps/cli', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-anchor-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.equal(resolveDshInstallAnchor(null), null);
  assert.equal(resolveDshInstallAnchor(''), null);
  assert.equal(resolveDshInstallAnchor(root), null);

  const sourceAnchor = path.join(root, 'apps', 'cli', 'package.json');
  const officialAnchor = path.join(root, 'node_modules', '@deepseek-ai', 'dsh', 'package.json');

  touch(sourceAnchor, '{"name":"@deepseek-ai/dsh"}');
  assert.equal(resolveDshInstallAnchor(root), sourceAnchor);
  assert.deepEqual(resolveDshInstallAnchors(root), [sourceAnchor]);

  touch(officialAnchor, '{"name":"@deepseek-ai/dsh"}');
  assert.equal(resolveDshInstallAnchor(root), officialAnchor);
  assert.deepEqual(resolveDshInstallAnchors(root), [officialAnchor, sourceAnchor]);
  assert.deepEqual(
    dshInstallAnchorCandidates(root, { includeRootPackage: true }),
    [officialAnchor, sourceAnchor, path.join(root, 'package.json')],
  );
});

test('resolveDshCliEntry follows exact 5-tier priority and semantic entry helpers isolate their targets', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cli-entry-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.equal(resolveDshCliEntry(root), null);
  assert.equal(resolveOfficialDesktopHostEntry(root), null);
  assert.equal(resolveOfficialDesktopHostCliEntry(root), null);
  assert.equal(resolveDshBinEntry(root), null);
  assert.equal(resolveDshWebDistIndex(root), null);

  const tier5 = touch(path.join(root, 'apps', 'cli', 'src', 'bin.ts'), '');
  assert.equal(resolveDshCliEntry(root), tier5);
  assert.equal(resolveDshBinEntry(root), null);

  const tier4 = touch(path.join(root, 'apps', 'cli', 'lib', 'bin.js'), '');
  assert.equal(resolveDshCliEntry(root), tier4);
  assert.equal(resolveDshBinEntry(root), tier4);

  const tier3 = touch(path.join(root, 'apps', 'desktop-host', 'lib', 'cli.js'), '');
  assert.equal(resolveDshCliEntry(root), tier3);
  assert.equal(resolveOfficialDesktopHostCliEntry(root), tier3);

  const tier2 = touch(path.join(root, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), '');
  assert.equal(resolveDshCliEntry(root), tier2);
  assert.equal(resolveDshBinEntry(root), tier2);

  const tier1 = touch(path.join(root, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js'), '');
  assert.equal(resolveDshCliEntry(root), tier1);
  assert.equal(resolveOfficialDesktopHostCliEntry(root), tier1);
  assert.equal(resolveDshBinEntry(root), tier2);

  const srcHost = touch(path.join(root, 'apps', 'desktop-host', 'lib', 'index.js'), '');
  assert.equal(resolveOfficialDesktopHostEntry(root), srcHost);
  const officialHost = touch(path.join(root, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'index.js'), '');
  assert.equal(resolveOfficialDesktopHostEntry(root), officialHost);

  const srcWeb = touch(path.join(root, 'apps', 'web', 'dist', 'index.html'), '');
  assert.equal(resolveDshWebDistIndex(root), srcWeb);
  const officialWeb = touch(path.join(root, 'node_modules', '@deepseek-ai', 'dsh-web-frontend', 'dist', 'index.html'), '');
  assert.equal(resolveDshWebDistIndex(root), officialWeb);
});

test('dsh-install-anchor can be loaded via ESM createRequire without external packages', async () => {
  const { createRequire } = require('node:module');
  const req = createRequire(pathToFileURL(path.join(__dirname, '..', 'host', 'install-dsh-plugin.mjs')).href);
  const loaded = req('../shared/dsh-install-anchor.js');
  assert.equal(typeof loaded.resolveDshInstallAnchor, 'function');
  assert.equal(typeof loaded.resolveDshCliEntry, 'function');
});

test('converged dual-anchor consumers accept official node_modules/@deepseek-ai layout without apps/cli', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dual-consumers-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const officialAnchor = touch(path.join(root, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), '{"name":"@deepseek-ai/dsh"}');
  touch(path.join(root, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), 'export function runCli() {}');
  touch(path.join(root, 'node_modules', '@deepseek-ai', 'dsh-web-frontend', 'dist', 'index.html'), '<html></html>');
  const termLib = path.join(root, 'node_modules', '@deepseek-ai', 'dsh-client-ui-user-terminal', 'lib');
  touch(path.join(termLib, 'client.js'), '// terminal');
  touch(path.join(termLib, 'assets', 'ghostty-vt.wasm'), 'wasm');
  touch(path.join(termLib, 'assets', 'ghostty-write-pty.wasm'), 'wasm');
  touch(path.join(termLib, 'assets', 'SymbolsNerdFontMono-Regular.woff2'), 'woff2');

  const { isHarnessRootReady, resolveHarnessPeerDirectories } = require('../main/desktop-plugin-runtime');
  const { hasBuiltHarness } = require('../main/harness-extract');
  const { healDanglingBundles } = require('../main/plugins');
  const { officeRuntimeEnv } = require('../main/office-runtime');

  assert.equal(isHarnessRootReady(root), true);
  assert.equal(hasBuiltHarness(root), true);
  const peerDir = touch(path.join(root, 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', 'cordis', 'package.json'), '{"name":"cordis"}');
  const peers = resolveHarnessPeerDirectories(root, { peerDependencies: { cordis: '^4.0.0' } });
  assert.equal(peers.get('cordis'), fs.realpathSync.native(path.dirname(peerDir)));

  const profileDir = path.join(root, 'profile');
  touch(path.join(root, 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', 'official-bundle', 'package.json'), '{"name":"official-bundle","version":"1.0.0"}');
  touch(path.join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web',
    private: true,
    dependencies: { 'official-bundle': '^1.0.0' },
    dsh: { profile: { bundles: ['official-bundle'] } },
  }));
  assert.deepEqual(healDanglingBundles({ profileDir, installAnchor: [officialAnchor] }).removed, []);

  // Preserve explicit empty-string DSH_PRIMARY_RUNTIME opt-out semantics.
  const disabledEnv = officeRuntimeEnv({ env: { DSH_PRIMARY_RUNTIME: '' }, resourcesPath: root, projectRoot: root });
  assert.deepEqual(disabledEnv, {});
});
