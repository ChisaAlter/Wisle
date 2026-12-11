'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  missingRuntimeFiles,
  missingRuntimeFilesAsync,
} = require('./plugin-runtime-files');

function createPackageTree(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-runtime-files-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const resourcesPath = path.join(root, 'resources');
  const pkgDir = path.join(resourcesPath, 'vendor', 'demo-plugin');
  const depADir = path.join(pkgDir, 'node_modules', 'dep-a');
  const depBDir = path.join(depADir, 'node_modules', 'dep-b');
  fs.mkdirSync(path.join(depBDir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
    name: 'demo-plugin',
    dependencies: { 'dep-a': '^1.0.0' },
  }));
  fs.writeFileSync(path.join(depADir, 'package.json'), JSON.stringify({
    name: 'dep-a',
    main: 'index.js',
    dependencies: { 'dep-b': '^1.0.0' },
  }));
  fs.writeFileSync(path.join(depADir, 'index.js'), 'module.exports = {};\n');
  fs.writeFileSync(path.join(depBDir, 'package.json'), JSON.stringify({
    name: 'dep-b',
    exports: { '.': './lib/entry.js' },
  }));
  fs.writeFileSync(path.join(depBDir, 'lib', 'entry.js'), 'module.exports = {};\n');
  return { root, resourcesPath, pkgDir, depADir, depBDir };
}

test('missingRuntimeFilesAsync matches missingRuntimeFiles on healthy and broken dependency trees', async (t) => {
  const { pkgDir, depBDir } = createPackageTree(t);
  assert.deepEqual(await missingRuntimeFilesAsync(pkgDir), []);
  assert.deepEqual(missingRuntimeFiles(pkgDir), []);

  fs.unlinkSync(path.join(depBDir, 'lib', 'entry.js'));
  const expected = missingRuntimeFiles(pkgDir);
  const actual = await missingRuntimeFilesAsync(pkgDir);
  assert.deepEqual(actual, expected);
  assert.deepEqual(actual, ['dep-a/dep-b/lib/entry.js']);
});

test('missingRuntimeFilesAsync uses persistent packaged cache across restarts and invalidates on appVersion change', async (t) => {
  const { root, resourcesPath, pkgDir, depBDir } = createPackageTree(t);
  const cacheFile = path.join(root, 'userData', 'runtime-files-cache.json');
  const packagedV1 = { isPackaged: true, appVersion: '1.0.0', resourcesPath, cacheFile };

  // First check populates the persistent cache file.
  assert.deepEqual(await missingRuntimeFilesAsync(pkgDir, { packaged: packagedV1 }), []);
  assert.equal(fs.existsSync(cacheFile), true);

  // Remove a nested file and reload the module fresh to simulate a cold restart.
  fs.unlinkSync(path.join(depBDir, 'lib', 'entry.js'));
  delete require.cache[require.resolve('./plugin-runtime-files')];
  const freshMod = require('./plugin-runtime-files');

  // Same appVersion + resourcesPath hits persistent cache without walking deps.
  assert.deepEqual(await freshMod.missingRuntimeFilesAsync(pkgDir, { packaged: packagedV1 }), []);

  // Upgraded appVersion invalidates the persistent cache and detects the missing file.
  const packagedV2 = { isPackaged: true, appVersion: '1.0.1', resourcesPath, cacheFile };
  assert.deepEqual(await freshMod.missingRuntimeFilesAsync(pkgDir, { packaged: packagedV2 }), ['dep-a/dep-b/lib/entry.js']);
});

test('missingRuntimeFilesAsync serializes concurrent cache writes per normalized cacheFile without losing entries', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-runtime-files-concurrent-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const resourcesPath = path.join(root, 'resources');
  const cacheFile = path.join(root, 'userData', 'runtime-files-cache.json');
  const altCacheFile = path.join(root, 'userData', '..', 'userData', 'runtime-files-cache.json');

  const makePlugin = (name) => {
    const dir = path.join(resourcesPath, 'vendor', name);
    const depDir = path.join(dir, 'node_modules', 'dep-x');
    fs.mkdirSync(depDir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      name,
      dependencies: { 'dep-x': '^1.0.0' },
    }));
    fs.writeFileSync(path.join(depDir, 'package.json'), JSON.stringify({
      name: 'dep-x',
      main: 'index.js',
    }));
    fs.writeFileSync(path.join(depDir, 'index.js'), 'module.exports = {};\n');
    return dir;
  };

  const pkgDirs = Array.from({ length: 5 }, (_, idx) => makePlugin(`plugin-${idx}`));
  const extraPkgDir = makePlugin('plugin-extra');

  let activeRenames = 0;
  let maxActiveRenames = 0;
  let renameCount = 0;
  const origRename = fs.promises.rename;
  t.mock.method(fs.promises, 'rename', async (from, to) => {
    renameCount += 1;
    const callIdx = renameCount;
    activeRenames += 1;
    maxActiveRenames = Math.max(maxActiveRenames, activeRenames);
    try {
      // Stagger delays so unserialized concurrent writes would overlap and overwrite newer entries.
      await new Promise((resolve) => setTimeout(resolve, callIdx === 1 ? 25 : 5));
      return await origRename.call(fs.promises, from, to);
    } finally {
      activeRenames -= 1;
    }
  });

  const results = await Promise.all(pkgDirs.map((dir, idx) => missingRuntimeFilesAsync(dir, {
    packaged: {
      isPackaged: true,
      appVersion: '2.0.0',
      resourcesPath,
      cacheFile: idx === 2 ? altCacheFile : cacheFile,
    },
  })));
  for (const missing of results) assert.deepEqual(missing, []);
  assert.equal(maxActiveRenames, 1, 'concurrent persistent cache writes must never overlap on rename');

  const persisted = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  for (const dir of pkgDirs) {
    assert.equal(persisted.passed[path.resolve(dir)], true, `missing persisted entry for ${dir}`);
  }

  // An entry written externally to disk before the next async persist must be preserved on re-read/merge.
  const externalDir = path.resolve(resourcesPath, 'vendor', 'external-plugin');
  persisted.passed[externalDir] = true;
  fs.writeFileSync(cacheFile, `${JSON.stringify(persisted, null, 2)}\n`, 'utf8');

  assert.deepEqual(await missingRuntimeFilesAsync(extraPkgDir, {
    packaged: { isPackaged: true, appVersion: '2.0.0', resourcesPath, cacheFile },
  }), []);
  const merged = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(merged.passed[externalDir], true, 're-read/merge must keep entries already on disk');
  assert.equal(merged.passed[path.resolve(extraPkgDir)], true);
  for (const dir of pkgDirs) {
    assert.equal(merged.passed[path.resolve(dir)], true);
  }
});
