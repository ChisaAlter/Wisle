'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const {
  MAIN_VENDOR_ENTRYPOINTS,
  resolveVendorRoot,
  resolveVendorDir,
  resolveVendorFile,
  resolvePackageExportTarget,
  installVendorModuleHooks,
  auditMainVendorImports,
  assertPackagedVendorModulesLoad,
} = require('../shared/vendor-module-loader');

const REPO_ROOT = path.resolve(__dirname, '../..');

/**
 * Copy a packaged-like `resources/` subset (`vendor/{dsh-shared,dsh-whale,dsh-remote}`
 * plus `app.asar.unpacked/src/shared/{secret,secret-redactor,vendor-module-loader}.js`)
 * into an isolated `os.tmpdir()` directory outside the repo so `<repo>/node_modules`
 * is physically unreachable from ancestor walks.
 * @param {import('node:test').TestContext} t
 */
function stageIsolatedPackagedResources(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-packaged-vendor-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const resourcesDir = path.join(root, 'Resources');
  const vendorDest = path.join(resourcesDir, 'vendor');
  const filterNoTests = (src) => !/\.test\.(?:js|mjs|cjs)$/.test(src);

  fs.cpSync(path.join(REPO_ROOT, 'vendor', 'dsh-shared'), path.join(vendorDest, 'dsh-shared'), {
    recursive: true,
    filter: filterNoTests,
  });

  // Ship only the runtime slice of dsh-whale (no node_modules, no client src, no tests)
  const whaleDest = path.join(vendorDest, 'dsh-whale');
  fs.mkdirSync(whaleDest, { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'vendor', 'dsh-whale', 'package.json'), path.join(whaleDest, 'package.json'));
  fs.cpSync(path.join(REPO_ROOT, 'vendor', 'dsh-whale', 'lib'), path.join(whaleDest, 'lib'), {
    recursive: true,
    filter: filterNoTests,
  });
  fs.cpSync(path.join(REPO_ROOT, 'vendor', 'dsh-whale', 'src', 'shared'), path.join(whaleDest, 'src', 'shared'), {
    recursive: true,
    filter: filterNoTests,
  });

  // Ship dsh-remote with its own bundled node_modules (as after-pack does), no dsh-shared
  const remoteDest = path.join(vendorDest, 'dsh-remote');
  fs.mkdirSync(remoteDest, { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'vendor', 'dsh-remote', 'package.json'), path.join(remoteDest, 'package.json'));
  fs.cpSync(path.join(REPO_ROOT, 'vendor', 'dsh-remote', 'lib'), path.join(remoteDest, 'lib'), {
    recursive: true,
    filter: filterNoTests,
  });
  const remoteNm = path.join(REPO_ROOT, 'vendor', 'dsh-remote', 'node_modules');
  if (fs.existsSync(remoteNm)) {
    fs.cpSync(remoteNm, path.join(remoteDest, 'node_modules'), { recursive: true, dereference: true });
  }

  // Mirror app.asar.unpacked/src/shared/* so secret.mjs and secret-redactor.js run identically to packaged builds
  const unpackedShared = path.join(resourcesDir, 'app.asar.unpacked', 'src', 'shared');
  fs.mkdirSync(unpackedShared, { recursive: true });
  for (const name of ['secret.js', 'secret-redactor.js', 'vendor-module-loader.js']) {
    fs.copyFileSync(path.join(REPO_ROOT, 'src', 'shared', name), path.join(unpackedShared, name));
  }

  return { root, resourcesDir, vendorDest, unpackedShared };
}

test('isolated packaged layout reproduces ERR_MODULE_NOT_FOUND without hooks and succeeds with hooks + singleton parity', (t) => {
  const { resourcesDir, vendorDest, unpackedShared } = stageIsolatedPackagedResources(t);
  const dbEntryUrl = pathToFileURL(path.join(vendorDest, 'dsh-whale', 'lib', 'bots', 'db.js')).href;

  // 1. Negative control: without hooks, importing dsh-whale/lib/bots/db.js outside repo fails with ERR_MODULE_NOT_FOUND.
  const withoutHooks = spawnSync(
    process.execPath,
    ['-e', `import(${JSON.stringify(dbEntryUrl)}).then(() => process.exit(0), (e) => { console.error(e.code + ':' + e.message); process.exit(2); });`],
    { cwd: os.tmpdir(), encoding: 'utf8', timeout: 20_000 },
  );
  assert.equal(withoutHooks.status, 2, `expected isolated import without hooks to fail, got status=${withoutHooks.status}`);
  assert.match(withoutHooks.stderr, /ERR_MODULE_NOT_FOUND.*dsh-shared/);

  // 2. Positive check: assertPackagedVendorModulesLoad passes against the isolated packaged resources dir.
  assert.doesNotThrow(() => assertPackagedVendorModulesLoad(resourcesDir, process.execPath));

  // 3. Full isolated child check: secret-redactor singleton parity between unpacked src/shared/secret-redactor.js and dsh-whale!
  const loaderFile = path.join(unpackedShared, 'vendor-module-loader.js');
  const redactorFile = path.join(unpackedShared, 'secret-redactor.js');
  const probeScript = `
    const loader = require(${JSON.stringify(loaderFile)});
    loader.installVendorModuleHooks({ resourcesPath: ${JSON.stringify(resourcesDir)} });
    const sharedRedactor = require(${JSON.stringify(redactorFile)});
    const dshSharedCjs = require(loader.resolveVendorFile('dsh-shared', 'lib/secret-redactor.cjs', { resourcesPath: ${JSON.stringify(resourcesDir)} }));
    (async () => {
      const botSecretFilter = await loader.importVendorModule('dsh-whale', 'src/shared/bot-secret-filter.js', { resourcesPath: ${JSON.stringify(resourcesDir)} });
      const canary = 'wisle_isolated_singleton_canary_998877665544332211';
      dshSharedCjs.registerActiveSecret(canary);
      try {
        const fromShared = sharedRedactor.redactText('Authorization: Bearer ' + canary);
        if (!fromShared.redacted || fromShared.text.includes(canary)) {
          throw new Error('src/shared/secret-redactor.js missed secret registered in vendor/dsh-shared');
        }
        const fromWhale = botSecretFilter.redactSecretLike('Authorization: Bearer ' + canary);
        if (typeof fromWhale !== 'string' || fromWhale.includes(canary)) {
          throw new Error('dsh-whale bot-secret-filter missed active secret singleton');
        }
      } finally {
        dshSharedCjs.unregisterActiveSecret(canary);
      }
      // Verify dsh-shared/lib/workspace-access.mjs export key resolves from dsh-whale
      const svcProjects = await loader.importVendorModule('dsh-whale', 'lib/bots/service-projects.js', { resourcesPath: ${JSON.stringify(resourcesDir)} });
      if (!svcProjects || typeof svcProjects !== 'object') throw new Error('service-projects failed');
    })().catch((err) => { console.error(err && err.stack ? err.stack : err); process.exit(1); });
  `;
  const withHooks = spawnSync(process.execPath, ['-e', probeScript], {
    cwd: os.tmpdir(),
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(withHooks.status, 0, `isolated probe failed:\n${withHooks.stderr}\n${withHooks.stdout}`);
});

test('resolvePackageExportTarget handles exact, conditional, wildcard exports and rejects escapes', (t) => {
  const pkgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-exports-test-'));
  t.after(() => fs.rmSync(pkgDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(pkgDir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'lib', 'mod.mjs'), 'export const x = 1;\n');
  fs.writeFileSync(path.join(pkgDir, 'lib', 'mod.cjs'), 'module.exports = { x: 1 };\n');
  fs.writeFileSync(path.join(pkgDir, 'lib', 'wild.mjs'), 'export const w = 1;\n');

  const manifest = {
    exports: {
      './dual': { import: './lib/mod.mjs', require: './lib/mod.cjs' },
      './w/*': './lib/*.mjs',
      './escape': '../outside.js',
    },
  };
  assert.equal(
    path.basename(resolvePackageExportTarget(pkgDir, manifest, './dual', ['node', 'import', 'default']) || ''),
    'mod.mjs',
  );
  assert.equal(
    path.basename(resolvePackageExportTarget(pkgDir, manifest, './dual', ['node', 'require', 'default']) || ''),
    'mod.cjs',
  );
  assert.equal(
    path.basename(resolvePackageExportTarget(pkgDir, manifest, './w/wild', ['node', 'import', 'default']) || ''),
    'wild.mjs',
  );
  assert.equal(resolvePackageExportTarget(pkgDir, manifest, './escape'), null);
  assert.equal(resolvePackageExportTarget(pkgDir, manifest, './missing'), null);
});

test('resolveVendorDir and resolveVendorFile reject path traversal and resolve real repo vendor', () => {
  assert.ok(fs.existsSync(path.join(resolveVendorRoot(), 'dsh-shared', 'package.json')));
  assert.ok(fs.existsSync(resolveVendorDir('dsh-whale')));
  assert.ok(fs.existsSync(resolveVendorFile('dsh-shared', 'lib/git-worktree.mjs')));
  assert.throws(() => resolveVendorDir('../etc'), /Invalid vendor package name/);
  assert.throws(() => resolveVendorFile('dsh-shared', '../../package.json'), /escapes package/);
  assert.ok(MAIN_VENDOR_ENTRYPOINTS.length >= 7);
  const hook = installVendorModuleHooks();
  assert.equal(typeof hook.deregister, 'function');
});

test('auditMainVendorImports passes on repo and catches direct vendor dynamic imports & undeclared bare imports', (t) => {
  assert.deepEqual(auditMainVendorImports(REPO_ROOT), []);

  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-vendor-audit-'));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  fs.mkdirSync(path.join(fixture, 'src', 'main', 'cloud'), { recursive: true });
  fs.writeFileSync(
    path.join(fixture, 'src', 'main', 'cloud', 'bad.js'),
    "const url = pathToFileURL(path.join(__dirname, '..', '..', '..', 'vendor', 'dsh-remote', 'lib', 'registry.js')).href;\nconst m = await import(url);\n",
  );
  const sharedDir = path.join(fixture, 'vendor', 'dsh-shared');
  fs.mkdirSync(path.join(sharedDir, 'lib'), { recursive: true });
  fs.writeFileSync(
    path.join(sharedDir, 'package.json'),
    JSON.stringify({ name: 'dsh-shared', exports: { './good': './lib/good.mjs', './missing': './lib/missing.mjs' } }),
  );
  fs.writeFileSync(path.join(sharedDir, 'lib', 'good.mjs'), "import x from 'forbidden-dep';\nexport { x };\n");

  const remoteLib = path.join(fixture, 'vendor', 'dsh-remote', 'lib');
  fs.mkdirSync(remoteLib, { recursive: true });
  fs.writeFileSync(path.join(fixture, 'vendor', 'dsh-remote', 'package.json'), JSON.stringify({ name: 'dsh-remote', dependencies: {} }));
  fs.writeFileSync(
    path.join(remoteLib, 'binding.js'),
    "import 'dsh-shared/not-exported';\nimport 'undeclared-peer';\n",
  );

  const violations = auditMainVendorImports(fixture);
  const joined = violations.join('\n');
  assert.match(joined, /src\/main\/cloud\/bad\.js: direct dynamic import from vendor/);
  assert.match(joined, /export "\.\/missing" does not resolve/);
  assert.match(joined, /vendor\/dsh-shared must stay a pure leaf.*forbidden-dep/);
  assert.match(joined, /bare import "dsh-shared\/not-exported" is not exported/);
  assert.match(joined, /bare import "undeclared-peer" reachable from main-process vendor entrypoint/);
});
