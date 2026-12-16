'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');

function runNodeCheck(code, env = {}) {
  return execFileSync(process.execPath, ['-e', code], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  }).trim();
}

test('secret-redactor and git-snapshot-core load from app.asar.unpacked without process.resourcesPath', (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-vendor-loader-unpacked-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const unpackedShared = path.join(tmpRoot, 'resources', 'app.asar.unpacked', 'src', 'shared');
  const vendorLib = path.join(tmpRoot, 'resources', 'vendor', 'dsh-shared', 'lib');
  fs.mkdirSync(unpackedShared, { recursive: true });
  fs.mkdirSync(vendorLib, { recursive: true });

  fs.copyFileSync(path.join(ROOT, 'src', 'shared', 'secret-redactor.js'), path.join(unpackedShared, 'secret-redactor.js'));
  fs.copyFileSync(path.join(ROOT, 'src', 'shared', 'git-snapshot-core.js'), path.join(unpackedShared, 'git-snapshot-core.js'));
  fs.writeFileSync(
    path.join(vendorLib, 'secret-redactor.cjs'),
    "module.exports = { REDACTED_MARKER: '[REDACTED]', SECRET_KEY_NAME_RE: /token/i, redactText: () => ({ ok: true, text: 'ok', redacted: false, matchCount: 0 }), redactValue: (v) => v };\n",
  );
  fs.writeFileSync(
    path.join(vendorLib, 'git-snapshot-core.cjs'),
    "module.exports = { marker: 'unpacked-git-snapshot-core' };\n",
  );

  const output = runNodeCheck(`
    if (process.resourcesPath !== undefined) throw new Error('expected undefined resourcesPath in plain node worker');
    const redactor = require(${JSON.stringify(path.join(unpackedShared, 'secret-redactor.js'))});
    const { loadGitSnapshotCore } = require(${JSON.stringify(path.join(unpackedShared, 'git-snapshot-core.js'))});
    console.log(JSON.stringify({
      marker: redactor.REDACTED_MARKER,
      gitCore: loadGitSnapshotCore().marker,
    }));
  `);
  assert.deepEqual(JSON.parse(output), {
    marker: '[REDACTED]',
    gitCore: 'unpacked-git-snapshot-core',
  });
});

test('secret-redactor and git-snapshot-core resolve via process.resourcesPath in packaged main layout', (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-vendor-loader-main-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const appShared = path.join(tmpRoot, 'app', 'src', 'shared');
  const resourcesDir = path.join(tmpRoot, 'resources');
  const vendorLib = path.join(resourcesDir, 'vendor', 'dsh-shared', 'lib');
  fs.mkdirSync(appShared, { recursive: true });
  fs.mkdirSync(vendorLib, { recursive: true });

  fs.copyFileSync(path.join(ROOT, 'src', 'shared', 'secret-redactor.js'), path.join(appShared, 'secret-redactor.js'));
  fs.copyFileSync(path.join(ROOT, 'src', 'shared', 'git-snapshot-core.js'), path.join(appShared, 'git-snapshot-core.js'));
  fs.writeFileSync(
    path.join(vendorLib, 'secret-redactor.cjs'),
    "module.exports = { REDACTED_MARKER: '[MAIN-REDACTED]', SECRET_KEY_NAME_RE: /secret/i, redactText: () => ({ ok: true, text: 'ok', redacted: false, matchCount: 0 }), redactValue: (v) => v };\n",
  );
  fs.writeFileSync(
    path.join(vendorLib, 'git-snapshot-core.cjs'),
    "module.exports = { marker: 'resources-git-snapshot-core' };\n",
  );

  const output = runNodeCheck(`
    Object.defineProperty(process, 'resourcesPath', { value: ${JSON.stringify(resourcesDir)}, configurable: true });
    const redactor = require(${JSON.stringify(path.join(appShared, 'secret-redactor.js'))});
    const { loadGitSnapshotCore } = require(${JSON.stringify(path.join(appShared, 'git-snapshot-core.js'))});
    console.log(JSON.stringify({
      marker: redactor.REDACTED_MARKER,
      gitCore: loadGitSnapshotCore().marker,
    }));
  `);
  assert.deepEqual(JSON.parse(output), {
    marker: '[MAIN-REDACTED]',
    gitCore: 'resources-git-snapshot-core',
  });
});
