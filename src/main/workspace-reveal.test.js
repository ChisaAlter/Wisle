'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createWorkspaceAuthority } = require('./workspace-authority');
const { openWorkspacePath, setWorkspaceAuthority } = require('./git');
const { requirePrerequisite } = require('../../scripts/lib/test-prerequisites.cjs');

test('Finder opens the authorized workspace root, including a non-Git workspace, but rejects escapes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-reveal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const boot = path.join(dir, 'boot');
  const active = path.join(dir, 'active');
  const outside = path.join(dir, 'outside');
  for (const folder of [boot, active, outside, path.join(active, '.git')]) fs.mkdirSync(folder);
  try {
    fs.symlinkSync(outside, path.join(active, 'escape'), 'junction');
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'ENOTSUP') {
      requirePrerequisite(t, false, `directory-link creation unavailable (${error.code}): ${error.message}`);
      return;
    }
    throw error;
  }
  setWorkspaceAuthority(createWorkspaceAuthority({ workspace: boot, extraWorkspaces: [active] }));
  t.after(() => setWorkspaceAuthority(null));
  const opened = [];
  const electron = require.resolve('electron');
  const previous = require.cache[electron];
  require.cache[electron] = { exports: { shell: { openPath: async target => { opened.push(target); return ''; } } } };
  t.after(() => { if (previous) require.cache[electron] = previous; else delete require.cache[electron]; });
  assert.equal((await openWorkspacePath(active, '.')).ok, true);
  assert.deepEqual(opened, [fs.realpathSync.native(active)]);
  for (const relative of ['../outside', 'escape', '.git']) {
    assert.equal((await openWorkspacePath(active, relative)).ok, false, relative);
  }
  assert.equal((await openWorkspacePath(outside, '.')).ok, false);
  assert.equal(opened.length, 1);
});

test('openWorkspacePath blocks macOS bundle directories, symlinks, and non-allowlisted files while opening normal folders and safe files', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-open-policy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspaceDir = path.join(dir, 'workspace');
  fs.mkdirSync(workspaceDir);

  setWorkspaceAuthority(createWorkspaceAuthority({ workspace: workspaceDir }));
  t.after(() => setWorkspaceAuthority(null));

  const opened = [];
  const electron = require.resolve('electron');
  const previous = require.cache[electron];
  require.cache[electron] = { exports: { shell: { openPath: async target => { opened.push(target); return ''; } } } };
  t.after(() => { if (previous) require.cache[electron] = previous; else delete require.cache[electron]; });

  // macOS executable bundle directories (including case variant and trailing slash)
  const bundleDirs = ['InertBundle.app', 'InertAction.action', 'InertWorkflow.workflow', 'Inert.scptd', 'UPPER.APP'];
  for (const name of bundleDirs) {
    fs.mkdirSync(path.join(workspaceDir, name), { recursive: true });
    assert.equal((await openWorkspacePath(workspaceDir, name)).ok, false, `must block bundle dir ${name}`);
    assert.equal((await openWorkspacePath(workspaceDir, `${name}/`)).ok, false, `must block trailing slash ${name}/`);
  }

  // Disguised directory containing Contents/Info.plist
  const plistDir = path.join(workspaceDir, 'DisguisedBundle');
  fs.mkdirSync(path.join(plistDir, 'Contents'), { recursive: true });
  fs.writeFileSync(path.join(plistDir, 'Contents', 'Info.plist'), '<plist/>');
  assert.equal((await openWorkspacePath(workspaceDir, 'DisguisedBundle')).ok, false);

  // Non-allowlisted files (including scripts and active web markup like .svg/.html)
  const blockedFiles = ['inert.tool', 'inert.jar', 'inert.chm', 'inert.msc', 'inert.msix', 'inert.webloc', 'inert.sh', 'script.js', 'icon.svg', 'page.html'];
  for (const name of blockedFiles) {
    fs.writeFileSync(path.join(workspaceDir, name), 'echo hi\n');
    assert.equal((await openWorkspacePath(workspaceDir, name)).ok, false, `must block file ${name}`);
  }

  // Symlink pointing to .app bundle and symlink with .app name pointing to normal dir
  const normalDir = path.join(workspaceDir, 'NormalDir');
  fs.mkdirSync(normalDir);
  try {
    fs.symlinkSync(path.join(workspaceDir, 'InertBundle.app'), path.join(workspaceDir, 'innocent-link'), process.platform === 'win32' ? 'junction' : 'dir');
    fs.symlinkSync(normalDir, path.join(workspaceDir, 'Fake.app'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal((await openWorkspacePath(workspaceDir, 'innocent-link')).ok, false, 'must block symlink to .app');
    assert.equal((await openWorkspacePath(workspaceDir, 'Fake.app')).ok, false, 'must block .app symlink to normal dir');
  } catch (error) {
    if (error.code !== 'EPERM' && error.code !== 'ENOTSUP') throw error;
  }

  assert.deepEqual(opened, [], 'shell.openPath must not be called for any blocked target');

  // Normal directories and allowlisted document/config files still open
  const safeFile = path.join(workspaceDir, 'notes.md');
  const safeConfig = path.join(workspaceDir, 'config.yaml');
  fs.writeFileSync(safeFile, '# Hello\n');
  fs.writeFileSync(safeConfig, 'enabled: true\n');
  assert.equal((await openWorkspacePath(workspaceDir, '.')).ok, true);
  assert.equal((await openWorkspacePath(workspaceDir, 'NormalDir')).ok, true);
  assert.equal((await openWorkspacePath(workspaceDir, 'notes.md')).ok, true);
  assert.equal((await openWorkspacePath(workspaceDir, 'config.yaml')).ok, true);
  assert.deepEqual(opened, [
    fs.realpathSync.native(workspaceDir),
    fs.realpathSync.native(normalDir),
    fs.realpathSync.native(safeFile),
    fs.realpathSync.native(safeConfig),
  ]);
});
