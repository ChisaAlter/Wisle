'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathExists, removeLinkOrDir } = require('./desktop-plugin-link');
const {
  createAliasFilter,
  resolveProjectSourceDir,
  validatePluginSource,
} = require('./desktop-plugin-installer');
const { ensureDesktopDshIm } = require('./dsh-im-desktop');
const { withoutDshCloudAliases } = require('./dsh-cloud-desktop');
const { ensureDesktopDshPad } = require('./dsh-pad-desktop');
const { ensureDesktopDshProject } = require('./dsh-project-desktop');
const { ensureDesktopMarket } = require('./dsh-market-desktop');

const WIRING_MODULES = [
  'platform-session-overlay.js',
  'task-control-overlay.js',
  'dsh-acp-agents-desktop.js',
  'dsh-im-desktop.js',
  'dsh-remote-desktop.js',
  'dsh-whale-desktop.js',
  'dsh-cloud-desktop.js',
  'dsh-pad-desktop.js',
  'dsh-market-desktop.js',
  'dsh-project-desktop.js',
];

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('createAliasFilter trims string entries and handles non-array input', () => {
  const filter = createAliasFilter(['foo', '@scope/bar']);
  assert.deepEqual(filter([' foo ', 'keep', '  @scope/bar\t', 'other']), ['keep', 'other']);
  assert.deepEqual(filter(null), []);
  assert.deepEqual(filter(undefined), []);
  assert.deepEqual(withoutDshCloudAliases([' dsh-cloud ', 'keep', 'dsh-cloud']), ['keep']);
});

test('resolveProjectSourceDir falls back via path.join when ./paths throws', () => {
  const pathsMod = require('./paths');
  const origProjectRoot = pathsMod.projectRoot;
  try {
    pathsMod.projectRoot = () => { throw new Error('electron unavailable'); };
    const resolved = resolveProjectSourceDir('vendor', 'dsh-pad');
    assert.equal(resolved, path.join(__dirname, '..', '..', 'vendor', 'dsh-pad'));
  } finally {
    pathsMod.projectRoot = origProjectRoot;
  }
});

test('dsh-pad-desktop and dsh-project-desktop resolve default vendor paths when ./paths throws', async (t) => {
  const profileDir = makeTempDir(t, 'wisle-fallback-profile-');
  const pathsMod = require('./paths');
  const origProjectRoot = pathsMod.projectRoot;
  try {
    pathsMod.projectRoot = () => { throw new Error('electron unavailable'); };
    const pad = ensureDesktopDshPad({ profileDir, disabledPlugins: ['dsh-pad'] });
    assert.equal(pad.ok, true);
    assert.equal(pad.disabled, true);

    const project = await ensureDesktopDshProject({ profileDir, enabled: false });
    assert.equal(project.ok, true);
    assert.equal(project.disabled, true);
    assert.equal(project.sourceDir, path.join(__dirname, '..', '..', 'vendor', 'dsh-project'));
  } finally {
    pathsMod.projectRoot = origProjectRoot;
  }
});

test('validatePluginSource checks package.json, declared entries, runtime files, requiredFiles, and expectedName', (t) => {
  const dir = makeTempDir(t, 'wisle-validate-src-');
  assert.equal(validatePluginSource(dir).ok, false);

  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'wrong-name',
    main: './lib/index.js',
  }), 'utf8');
  const res = validatePluginSource(dir, {
    requiredFiles: ['cordis.patch.yml'],
    expectedName: 'expected-pkg',
  });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.match(res.error, /lib\/index\.js/);
    assert.match(res.error, /cordis\.patch\.yml/);
    assert.match(res.error, /package\.json:name/);
  }
});

test('dsh-im-desktop runs missingDeclaredEntries and returns missing-source: when entries are absent', (t) => {
  const root = makeTempDir(t, 'wisle-im-entries-');
  const sourceDir = path.join(root, 'source');
  const profileDir = path.join(root, 'profile');
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.writeFileSync(path.join(sourceDir, 'package.json'), JSON.stringify({
    name: '@xmanrui/dsh-im',
    version: '3.0.1',
    main: './lib/index.js',
    exports: { '.': './lib/index.js', './client': './lib/client.js' },
    dependencies: {},
  }), 'utf8');

  const result = ensureDesktopDshIm({ sourceDir, profileDir });
  assert.equal(result.ok, false);
  assert.match(result.error, /^missing-source:/);
  assert.match(result.error, /lib\/index\.js/);
});

test('overlay installer recovers from an unreadable or corrupted overlay path via atomicWriteFileIfChangedSync', (t) => {
  const root = makeTempDir(t, 'wisle-overlay-recover-');
  const profileDir = path.join(root, 'profile');
  const sourceDir = path.join(root, 'source');
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.writeFileSync(path.join(sourceDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-client-ui-settings-market',
  }), 'utf8');

  const first = ensureDesktopMarket({ sourceDir, profileDir });
  assert.equal(first.ok, true);
  // Corrupt the overlay contents and verify atomic rewrite repairs it cleanly.
  fs.writeFileSync(first.overlayFile, 'corrupted-yaml: [\n', 'utf8');
  const repaired = ensureDesktopMarket({ sourceDir, profileDir });
  assert.equal(repaired.ok, true);
  assert.match(fs.readFileSync(repaired.overlayFile, 'utf8'), /id: ui-settings-market/);
});

test('pathExists and removeLinkOrDir handle files, directories, and symlinks safely', (t) => {
  const dir = makeTempDir(t, 'wisle-link-helpers-');
  const target = path.join(dir, 'target');
  fs.mkdirSync(target);
  const link = path.join(dir, 'link');
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(pathExists(link), true);
  removeLinkOrDir(link);
  assert.equal(pathExists(link), false);
  assert.equal(pathExists(target), true);
});

test('all ten wiring modules use desktop-plugin-installer with no duplicate helpers or unguarded overlay reads', () => {
  for (const filename of WIRING_MODULES) {
    const src = fs.readFileSync(path.join(__dirname, filename), 'utf8');
    assert.match(src, /require\('\.\/desktop-plugin-installer'\)/, `${filename} must use desktop-plugin-installer`);
    assert.doesNotMatch(src, /function pathExists\b/, `${filename} must not duplicate pathExists`);
    assert.doesNotMatch(src, /function removeLinkOrDir\b/, `${filename} must not duplicate removeLinkOrDir`);
    assert.doesNotMatch(src, /function defaultSourceDir\b/, `${filename} must not duplicate defaultSourceDir`);
    assert.doesNotMatch(src, /function linkIntoProfileModules\b/, `${filename} must not duplicate linkIntoProfileModules`);
    assert.doesNotMatch(src, /\batomicWriteFileSync\b/, `${filename} must not use atomicWriteFileSync directly`);
  }
  const platformSrc = fs.readFileSync(path.join(__dirname, 'platform-session-overlay.js'), 'utf8');
  assert.doesNotMatch(platformSrc, /\bwithoutPlatformAliases\b/);
});
