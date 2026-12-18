'use strict';

const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  inspectFileCommand,
  installFileCommand,
  removeFileCommand,
} = require('./command-installation');

const isWin = process.platform === 'win32';
let linkHelper;
let helperDir;

test.before(async () => {
  if (process.platform !== 'darwin') return;
  helperDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wisle-link-helper-'));
  linkHelper = path.join(helperDir, 'link-entry');
  require('node:child_process').execFileSync('clang', [path.join(__dirname, 'cli/link-entry.c'), '-o', linkHelper]);
});

test.after(async () => {
  if (helperDir) await fsp.rm(helperDir, { recursive: true, force: true });
});

async function makeFixture(t, fsOverrides) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wisle-command-link-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const launcher = path.join(root, 'desktop-launcher');
  await fsp.writeFile(launcher, '#!/bin/sh\necho desktop\n', { mode: 0o755 });
  const options = {
    destination: path.join(root, 'dsh'),
    linkHelper,
    launcher,
    ...(fsOverrides ? { fs: { ...fsp, ...fsOverrides } } : {}),
  };
  return { root, options };
}

test('installs and removes only its own link with a valid SHA-256 receipt', { skip: isWin }, async (t) => {
  const f = await makeFixture(t);
  const before = await inspectFileCommand(f.options);
  assert.equal(before.managed, false);
  assert.equal(before.kind, 'missing');
  assert.match(before.fingerprint, /^[a-f0-9]{64}$/);

  const installed = await installFileCommand(f.options, before.fingerprint);
  assert.equal(installed.managed, true);
  assert.equal(installed.available, true);
  assert.equal(await fsp.readlink(f.options.destination), f.options.launcher);

  const receipt = JSON.parse(await fsp.readFile(path.join(f.root, '.dsh-desktop-command.json'), 'utf8'));
  assert.equal(receipt.schemaVersion, 1);
  assert.equal(receipt.launcher, f.options.launcher);
  assert.match(receipt.installedFingerprint, /^[a-f0-9]{64}$/);

  await removeFileCommand(f.options, installed.fingerprint);
  await assert.rejects(() => fsp.lstat(f.options.destination), { code: 'ENOENT' });
  await assert.rejects(() => fsp.lstat(path.join(f.root, '.dsh-desktop-command.json')), { code: 'ENOENT' });
  assert.equal(await fsp.readFile(f.options.launcher, 'utf8'), '#!/bin/sh\necho desktop\n');
});

test('preserves raw target of an existing relative symlink and restores it on removal', { skip: isWin }, async (t) => {
  const f = await makeFixture(t);
  await fsp.writeFile(path.join(f.root, 'npm-cli'), 'npm\n', { mode: 0o755 });
  await fsp.symlink('npm-cli', f.options.destination);

  const installed = await installFileCommand(f.options, (await inspectFileCommand(f.options)).fingerprint);
  assert.ok(installed.backup);
  assert.equal(await fsp.readlink(installed.backup), 'npm-cli');

  await removeFileCommand(f.options, installed.fingerprint);
  assert.equal(await fsp.readlink(f.options.destination), 'npm-cli');
  assert.equal(await fsp.readFile(f.options.destination, 'utf8'), 'npm\n');
});

test('restores a regular executable with its bytes and permission bits', { skip: isWin }, async (t) => {
  const f = await makeFixture(t);
  const bytes = Buffer.from([0, 1, 2, 255]);
  await fsp.writeFile(f.options.destination, bytes, { mode: 0o751 });

  const installed = await installFileCommand(f.options, (await inspectFileCommand(f.options)).fingerprint);
  await removeFileCommand(f.options, installed.fingerprint);

  assert.deepEqual(await fsp.readFile(f.options.destination), bytes);
  assert.equal((await fsp.lstat(f.options.destination)).mode & 0o777, 0o751);
});

test('rejects stale confirmation with ESTALE without touching replacement', { skip: isWin }, async (t) => {
  const f = await makeFixture(t);
  const before = await inspectFileCommand(f.options);
  await fsp.symlink('another-command', f.options.destination);

  await assert.rejects(
    () => installFileCommand(f.options, before.fingerprint),
    { code: 'ESTALE' },
  );
  assert.equal(await fsp.readlink(f.options.destination), 'another-command');
});

test('repairs a broken managed link without replacing the original backup', { skip: isWin }, async (t) => {
  const f = await makeFixture(t);
  await fsp.symlink('npm-cli', f.options.destination);
  const first = await installFileCommand(f.options, (await inspectFileCommand(f.options)).fingerprint);

  const moved = path.join(f.root, 'moved-desktop');
  await fsp.writeFile(moved, 'moved\n', { mode: 0o755 });
  await fsp.unlink(f.options.launcher);
  const options = { ...f.options, launcher: moved };

  const broken = await inspectFileCommand(options);
  assert.equal(broken.managed, true);
  assert.equal(broken.available, false);

  const repaired = await installFileCommand(options, broken.fingerprint);
  assert.equal(repaired.backup, first.backup);
  assert.equal(await fsp.readlink(options.destination), moved);

  await removeFileCommand(options, repaired.fingerprint);
  assert.equal(await fsp.readlink(options.destination), 'npm-cli');
});

test('leaves externally replaced command intact and preserves old backup on remove', { skip: isWin }, async (t) => {
  const f = await makeFixture(t);
  await fsp.symlink('old-npm', f.options.destination);
  const installed = await installFileCommand(f.options, (await inspectFileCommand(f.options)).fingerprint);

  await fsp.unlink(f.options.destination);
  await fsp.symlink('new-npm', f.options.destination);

  const state = await inspectFileCommand(f.options);
  assert.equal(state.managed, false);
  const removed = await removeFileCommand(f.options, state.fingerprint);
  assert.equal(await fsp.readlink(f.options.destination), 'new-npm');
  assert.equal(removed.preservedBackup, installed.backup);
  assert.equal(await fsp.readlink(installed.backup), 'old-npm');
});

test('refuses to restore a modified backup with EOWNERSHIP', { skip: isWin }, async (t) => {
  const f = await makeFixture(t);
  await fsp.writeFile(f.options.destination, 'original\n', { mode: 0o755 });
  const installed = await installFileCommand(f.options, (await inspectFileCommand(f.options)).fingerprint);

  await fsp.writeFile(installed.backup, 'tampered backup\n');
  await assert.rejects(
    () => removeFileCommand(f.options, installed.fingerprint),
    { code: 'EOWNERSHIP' },
  );
  assert.equal(await fsp.readlink(f.options.destination), f.options.launcher);
});

test('retains ownership and original inode when receipt publication fails during repair', { skip: isWin }, async (t) => {
  let failReceipt = false;
  const f = await makeFixture(t, {
    rename: async (from, to) => {
      if (failReceipt && String(to).endsWith('.dsh-desktop-command.json')) {
        throw Object.assign(new Error('No space for receipt'), { code: 'ENOSPC' });
      }
      return fsp.rename(from, to);
    },
  });
  const installed = await installFileCommand(f.options, (await inspectFileCommand(f.options)).fingerprint);
  const inode = (await fsp.lstat(f.options.destination)).ino;

  failReceipt = true;
  await assert.rejects(
    () => installFileCommand(f.options, installed.fingerprint),
    { code: 'ENOSPC' },
  );
  failReceipt = false;

  assert.equal((await fsp.lstat(f.options.destination)).ino, inode);
  assert.equal((await inspectFileCommand(f.options)).managed, true);
  await removeFileCommand(f.options, (await inspectFileCommand(f.options)).fingerprint);
  await assert.rejects(() => fsp.lstat(f.options.destination), { code: 'ENOENT' });
});

test('rejects directories (EUNSUPPORTED) and non-executable launchers (ENOENT)', { skip: isWin }, async (t) => {
  const f = await makeFixture(t);
  await fsp.mkdir(f.options.destination);
  await assert.rejects(
    async () => installFileCommand(f.options, (await inspectFileCommand(f.options)).fingerprint),
    { code: 'EUNSUPPORTED' },
  );
  assert.equal((await fsp.lstat(f.options.destination)).isDirectory(), true);

  await fsp.rm(f.options.destination, { recursive: true });
  await fsp.chmod(f.options.launcher, 0o644);
  await assert.rejects(
    async () => installFileCommand(f.options, (await inspectFileCommand(f.options)).fingerprint),
    { code: 'ENOENT' },
  );
});

test('rejects symlinked receipts and backup paths outside the command directory', { skip: isWin }, async (t) => {
  const f = await makeFixture(t);
  const receipt = path.join(f.root, '.dsh-desktop-command.json');
  await fsp.symlink(f.options.launcher, receipt);
  await assert.rejects(() => inspectFileCommand(f.options), { code: 'EOWNERSHIP' });

  await fsp.unlink(receipt);
  await fsp.writeFile(receipt, JSON.stringify({
    schemaVersion: 1,
    launcher: f.options.launcher,
    installedFingerprint: '0'.repeat(64),
    backup: { name: '../../other-file', fingerprint: '0'.repeat(64) },
  }));
  await assert.rejects(() => inspectFileCommand(f.options), { code: 'EOWNERSHIP' });
  assert.equal(await fsp.readFile(f.options.launcher, 'utf8'), '#!/bin/sh\necho desktop\n');
});

test('serializes simultaneous installs so only one stale snapshot succeeds', { skip: isWin }, async (t) => {
  const f = await makeFixture(t);
  const state = await inspectFileCommand(f.options);
  const results = await Promise.allSettled([
    installFileCommand(f.options, state.fingerprint),
    installFileCommand(f.options, state.fingerprint),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(results.filter((r) => r.status === 'rejected').length, 1);
  assert.equal((await inspectFileCommand(f.options)).managed, true);
});
