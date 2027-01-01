import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withOwnedTempDir } from '../src/shared/fs-safe.js';
import {
  stageAndPromoteRuntime,
  pruneSqlitePrebuilds,
  probeElectronWeriftRuntime,
  vendoredDependenciesCurrent,
} from './prepare-dshd-remote.mjs';

test('stageAndPromoteRuntime cleans staging on failure without publishing an unverified runtime', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-dshd-remote-stage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const destination = path.join(dir, 'desktop-runtime');

  await assert.rejects(
    () => stageAndPromoteRuntime(destination, async (stagingRoot) => {
      fs.writeFileSync(path.join(stagingRoot, 'partial.txt'), 'unverified');
      throw new Error('probe failed');
    }),
    /probe failed/,
  );

  assert.equal(fs.existsSync(destination), false);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('stageAndPromoteRuntime preserves existing verified runtime on failure and replaces atomically on success', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-dshd-remote-promote-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const destination = path.join(dir, 'desktop-runtime');
  fs.mkdirSync(destination, { recursive: true });
  fs.writeFileSync(path.join(destination, 'version.txt'), 'v1');

  await assert.rejects(
    () => stageAndPromoteRuntime(destination, async (stagingRoot) => {
      fs.writeFileSync(path.join(stagingRoot, 'version.txt'), 'v2-broken');
      throw new Error('abi probe failed');
    }),
    /abi probe failed/,
  );
  assert.equal(fs.readFileSync(path.join(destination, 'version.txt'), 'utf8'), 'v1');
  assert.deepEqual(fs.readdirSync(dir), ['desktop-runtime']);

  await stageAndPromoteRuntime(destination, async (stagingRoot) => {
    fs.writeFileSync(path.join(stagingRoot, 'version.txt'), 'v2-ok');
  });
  assert.equal(fs.readFileSync(path.join(destination, 'version.txt'), 'utf8'), 'v2-ok');
  assert.deepEqual(fs.readdirSync(dir), ['desktop-runtime']);
});

test('failed runtime promotion restores the old runtime or retains its backup if restoration also fails', async () => {
  await withOwnedTempDir('whale-dshd-runtime-recovery-', async (dir) => {
    const destination = path.join(dir, 'desktop-runtime');
    const readVersion = (root) => fs.readFileSync(path.join(root, 'version.txt'), 'utf8');
    const build = (root) => fs.writeFileSync(path.join(root, 'version.txt'), 'v2');
    fs.mkdirSync(destination);
    fs.writeFileSync(path.join(destination, 'version.txt'), 'v1');
    const rename = fs.renameSync;
    const promotionError = new Error('could not promote staging');
    const restorationError = new Error('could not move backup back');
    let rejectRestore = false;
    const mock = test.mock.method(fs, 'renameSync', (from, to) => {
      if (to === destination && path.basename(from).includes('.staging-')) throw promotionError;
      if (to === destination && rejectRestore) throw restorationError;
      rename(from, to);
    });
    let backup = '';
    try {
      await assert.rejects(stageAndPromoteRuntime(destination, build), (error) => error === promotionError);
      assert.equal(readVersion(destination), 'v1');
      assert.deepEqual(fs.readdirSync(dir), ['desktop-runtime']);

      rejectRestore = true;
      await assert.rejects(stageAndPromoteRuntime(destination, build), (error) => {
        const [backupName] = fs.readdirSync(dir);
        assert.match(backupName, /^desktop-runtime\.old-/);
        backup = path.join(dir, backupName);
        assert.ok(error instanceof AggregateError);
        assert.deepEqual(error.errors, [promotionError, restorationError]);
        assert.ok(error.message.includes(backup));
        return true;
      });
      assert.equal(fs.existsSync(destination), false);
      assert.equal(readVersion(backup), 'v1');
    } finally {
      mock.mock.restore();
    }

    await stageAndPromoteRuntime(destination, build);
    assert.equal(readVersion(destination), 'v2');
    assert.equal(readVersion(backup), 'v1');
    assert.deepEqual(fs.readdirSync(dir), ['desktop-runtime', path.basename(backup)]);
  });
});

test('pruneSqlitePrebuilds keeps only the target platform prebuild and strips C++ build artifacts', async () => {
  await withOwnedTempDir('whale-sqlite-prebuild-', async (dir) => {
    const sqlitePkg = path.join(dir, 'better-sqlite3');
    for (const rel of [
      path.join('prebuilds', 'win32-x64.node'),
      path.join('prebuilds', 'darwin-arm64.node'),
      path.join('deps', 'sqlite3.c'),
      path.join('src', 'better_sqlite3.cpp'),
      'binding.gyp',
      path.join('build', 'Release', 'better_sqlite3.node'),
    ]) {
      const targetFile = path.join(sqlitePkg, rel);
      fs.mkdirSync(path.dirname(targetFile), { recursive: true });
      fs.writeFileSync(targetFile, 'stub');
    }

    pruneSqlitePrebuilds(sqlitePkg, 'win32-x64');

    assert.equal(fs.existsSync(path.join(sqlitePkg, 'prebuilds', 'win32-x64.node')), true);
    assert.equal(fs.existsSync(path.join(sqlitePkg, 'prebuilds', 'darwin-arm64.node')), false);
    for (const removed of ['deps', 'src', 'binding.gyp', 'build']) {
      assert.equal(fs.existsSync(path.join(sqlitePkg, removed)), false);
    }
    assert.throws(
      () => pruneSqlitePrebuilds(sqlitePkg, 'linux-arm64'),
      /better-sqlite3 prebuild is missing for linux-arm64/,
    );
  });
});

test('probeElectronWeriftRuntime fails when pruned werift entry is missing or broken', async () => {
  await withOwnedTempDir('whale-werift-probe-', async (dir) => {
    await assert.rejects(
      () => probeElectronWeriftRuntime(dir),
      /pruned werift entry is missing/,
    );

    const brokenEntry = path.join(dir, 'node_modules', 'werift', 'lib', 'index.mjs');
    fs.mkdirSync(path.dirname(brokenEntry), { recursive: true });
    fs.writeFileSync(brokenEntry, 'export const RTCPeerConnection = null;\n');

    await assert.rejects(
      () => probeElectronWeriftRuntime(dir, { timeoutMs: 10_000 }),
      /Electron werift loopback probe failed/,
    );
  });
});

test('vendoredDependenciesCurrent detects stale lock resolutions instead of reusing old node_modules', async () => {
  await withOwnedTempDir('whale-dshd-deps-current-', async (dir) => {
    const writeJson = (rel, value) => {
      const file = path.join(dir, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(value));
    };
    const wantedPackages = {
      '': { name: 'fixture', version: '1.0.0' },
      'node_modules/typescript': { version: '6.0.3', dev: true },
      'node_modules/ws': { version: '8.23.4' },
      'node_modules/zod': { version: '4.6.7' },
      'node_modules/@img/sharp-win32-x64': { version: '0.35.6', optional: true },
      'node_modules/@img/sharp-darwin-arm64': { version: '0.35.6', optional: true, devOptional: true },
      'packages/server': { version: '1.0.3', link: true },
    };
    writeJson('package-lock.json', { lockfileVersion: 3, packages: wantedPackages });
    writeJson('node_modules/typescript/package.json', { name: 'typescript', version: '6.0.3' });

    const currentHidden = {
      'node_modules/typescript': { version: '6.0.3', dev: true },
      'node_modules/ws': { version: '8.23.4' },
      'node_modules/zod': { version: '4.6.7' },
      'node_modules/@img/sharp-win32-x64': { version: '0.35.6', optional: true },
    };
    writeJson('node_modules/.package-lock.json', { lockfileVersion: 3, packages: currentHidden });
    assert.equal(vendoredDependenciesCurrent(dir), true, 'matching tree with platform-skipped optionals is reused');

    for (const [key, staleVersion] of [['node_modules/ws', '8.21.0'], ['node_modules/zod', '4.4.3']]) {
      writeJson('node_modules/.package-lock.json', {
        lockfileVersion: 3,
        packages: { ...currentHidden, [key]: { version: staleVersion } },
      });
      assert.equal(vendoredDependenciesCurrent(dir), false, `${key}@${staleVersion} must force npm ci`);
    }

    writeJson('node_modules/.package-lock.json', { lockfileVersion: 3, packages: currentHidden });
    const missingNonOptional = { ...currentHidden };
    delete missingNonOptional['node_modules/ws'];
    writeJson('node_modules/.package-lock.json', { lockfileVersion: 3, packages: missingNonOptional });
    assert.equal(vendoredDependenciesCurrent(dir), false, 'missing required package entry forces npm ci');

    writeJson('node_modules/.package-lock.json', { lockfileVersion: 3, packages: currentHidden });
    fs.rmSync(path.join(dir, 'node_modules', 'typescript', 'package.json'));
    assert.equal(vendoredDependenciesCurrent(dir), false, 'missing typescript install still forces npm ci');

    writeJson('node_modules/typescript/package.json', { name: 'typescript', version: '6.0.3' });
    fs.writeFileSync(path.join(dir, 'node_modules', '.package-lock.json'), '{broken');
    assert.equal(vendoredDependenciesCurrent(dir), false, 'corrupt hidden lock forces npm ci');

    fs.rmSync(path.join(dir, 'node_modules', '.package-lock.json'));
    assert.equal(vendoredDependenciesCurrent(dir), false, 'absent hidden lock forces npm ci');
  });
});
