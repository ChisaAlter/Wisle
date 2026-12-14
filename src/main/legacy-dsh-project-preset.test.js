'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { withOwnedTempDir } = require('../shared/fs-safe');
const { removeLegacyDshProjectPreset } = require('./legacy-dsh-project-preset');

test('removeLegacyDshProjectPreset removes desktop overlay and owned symlink while preserving user project data', async () => {
  await withOwnedTempDir('legacy-dsh-project-', async (root) => {
    const dshHome = path.join(root, 'dsh-home');
    const profileDir = path.join(dshHome, 'profiles', 'web');
    const ownedDir = path.join(profileDir, 'desktop-plugins', 'dsh-project');
    const runtimeDir = path.join(ownedDir, 'runtime');
    const nodeModulesDir = path.join(profileDir, 'node_modules');
    const projectsDir = path.join(dshHome, 'projects', 'proj-1');
    const worktreesDir = path.join(dshHome, 'project-worktrees', 'wt-1');

    fs.mkdirSync(runtimeDir, { recursive: true });
    fs.mkdirSync(nodeModulesDir, { recursive: true });
    fs.mkdirSync(projectsDir, { recursive: true });
    fs.mkdirSync(worktreesDir, { recursive: true });

    const overlayFile = path.join(ownedDir, 'desktop-project.patch.yml');
    fs.writeFileSync(overlayFile, '- insert:\n    - id: dsh-project\n', 'utf8');
    fs.writeFileSync(path.join(projectsDir, 'project.json'), '{"id":"proj-1"}\n', 'utf8');
    fs.writeFileSync(path.join(worktreesDir, 'README.md'), 'user worktree\n', 'utf8');

    const linkPath = path.join(nodeModulesDir, 'dsh-project');
    const type = process.platform === 'win32' ? 'junction' : 'dir';
    const peer = path.join(root, 'other-install', 'vendor', 'cordis');
    fs.mkdirSync(peer, { recursive: true });
    fs.writeFileSync(path.join(peer, 'index.js'), 'peer');
    fs.writeFileSync(path.join(runtimeDir, 'index.js'), 'plugin');
    fs.symlinkSync(peer, path.join(runtimeDir, 'peer'), type);
    fs.symlinkSync(runtimeDir, linkPath, type);

    const first = removeLegacyDshProjectPreset({ profileDir });
    assert.deepEqual(first, { ok: true, changed: true, removedLink: true, removedOverlay: true });
    assert.equal(fs.existsSync(overlayFile), false);
    assert.equal(fs.existsSync(linkPath), false);
    assert.equal(fs.readFileSync(path.join(runtimeDir, 'index.js'), 'utf8'), 'plugin');
    assert.equal(fs.readFileSync(path.join(peer, 'index.js'), 'utf8'), 'peer');

    // User project metadata and worktrees must remain untouched.
    assert.equal(fs.readFileSync(path.join(projectsDir, 'project.json'), 'utf8'), '{"id":"proj-1"}\n');
    assert.equal(fs.readFileSync(path.join(worktreesDir, 'README.md'), 'utf8'), 'user worktree\n');

    // Second invocation is an idempotent no-op.
    const second = removeLegacyDshProjectPreset({ profileDir });
    assert.deepEqual(second, { ok: true, changed: false, removedLink: false, removedOverlay: false });
  });
});

test('removeLegacyDshProjectPreset never removes non-owned symlinks or real directories under node_modules', async () => {
  await withOwnedTempDir('legacy-dsh-project-keep-', async (root) => {
    const profileDir = path.join(root, 'profile');
    const foreignDir = path.join(root, 'foreign-plugin');
    const nodeModulesDir = path.join(profileDir, 'node_modules');
    fs.mkdirSync(foreignDir, { recursive: true });
    fs.mkdirSync(nodeModulesDir, { recursive: true });

    const foreignLink = path.join(nodeModulesDir, 'dsh-project');
    fs.symlinkSync(foreignDir, foreignLink, process.platform === 'win32' ? 'junction' : 'dir');

    const resLink = removeLegacyDshProjectPreset({ profileDir });
    assert.deepEqual(resLink, { ok: true, changed: false, removedLink: false, removedOverlay: false });
    assert.equal(fs.lstatSync(foreignLink).isSymbolicLink(), true);

    fs.unlinkSync(foreignLink);
    const realDir = path.join(nodeModulesDir, 'dsh-project');
    fs.mkdirSync(realDir, { recursive: true });
    fs.writeFileSync(path.join(realDir, 'keep.txt'), 'real-install', 'utf8');

    const resDir = removeLegacyDshProjectPreset({ profileDir });
    assert.deepEqual(resDir, { ok: true, changed: false, removedLink: false, removedOverlay: false });
    assert.equal(fs.readFileSync(path.join(realDir, 'keep.txt'), 'utf8'), 'real-install');
  });
});

test('a directory occupying the legacy overlay slot is not a disposable patch file', async () => {
  await withOwnedTempDir('legacy-dsh-overlay-', async (profileDir) => {
    const slot = path.join(profileDir, 'desktop-plugins', 'dsh-project', 'desktop-project.patch.yml');
    fs.mkdirSync(slot, { recursive: true });
    fs.writeFileSync(path.join(slot, 'keep'), 'history');
    assert.equal(removeLegacyDshProjectPreset({ profileDir }).changed, false);
    assert.equal(fs.readFileSync(path.join(slot, 'keep'), 'utf8'), 'history');
  });
});

test('an external plugin directory is not a desktop-owned overlay parent', async () => {
  await withOwnedTempDir('legacy-dsh-link-', async (root) => {
    const profileDir = path.join(root, 'profile');
    const plugins = path.join(profileDir, 'desktop-plugins');
    const external = path.join(root, 'other-install');
    const patch = path.join(external, 'desktop-project.patch.yml');
    fs.mkdirSync(plugins, { recursive: true });
    fs.mkdirSync(external);
    fs.writeFileSync(patch, 'not ours');
    fs.symlinkSync(external, path.join(plugins, 'dsh-project'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(removeLegacyDshProjectPreset({ profileDir }).changed, false);
    assert.equal(fs.readFileSync(patch, 'utf8'), 'not ours');
  });
});
