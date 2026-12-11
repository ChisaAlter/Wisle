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
