'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createProjectEnvironment } = require('./project-environment');
const { createWorkspaceAuthority, readProjectExecutionPaths, readProjectRegisteredPaths } = require('./workspace-authority');
const { runGit } = require('./git-exec');

async function fixture(t, isGit = true) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-project-environment-'));
  const source = path.join(directory, 'source'), home = path.join(directory, 'home');
  fs.mkdirSync(source); fs.mkdirSync(home);
  t.after(() => {
    assert.ok(path.resolve(directory).startsWith(path.join(os.tmpdir(), 'whale-project-environment-')));
    fs.rmSync(directory, { force: true, recursive: true });
  });
  const git = async (cwd, args) => {
    const result = await runGit(cwd, args); assert.equal(result.code, 0, result.stderr); return result.stdout.trim();
  };
  fs.writeFileSync(path.join(source, 'file.txt'), 'baseline\n');
  if (isGit) {
    await git(source, ['init', '-b', 'main']); await git(source, ['config', 'user.name', 'Project Fixture']);
    await git(source, ['config', 'user.email', 'project-fixture@example.invalid']);
    await git(source, ['config', 'core.autocrlf', 'false']);
    await git(source, ['add', 'file.txt']); await git(source, ['commit', '-m', 'baseline']);
  }
  const authority = createWorkspaceAuthority({ workspace: source });
  return { directory, source, home, git, authority, environment: createProjectEnvironment({ home, authority }) };
}

test('a selected Project directory gains authority from its own persisted registration, without a Workspace row', async t => {
  const { directory, home } = await fixture(t, false);
  const selected = path.join(directory, 'new-project'); fs.mkdirSync(selected);
  const authority = createWorkspaceAuthority({ workspace: '', listRegisteredWorkspaces: () => readProjectRegisteredPaths(home) });
  const environment = createProjectEnvironment({ home, authority });
  const choice = await environment.dispatch({ action: 'select-directory', workingDirectory: selected });
  assert.equal(authority.resolveAuthorizedCwd(selected), null, 'selection alone grants no ongoing file access');
  fs.mkdirSync(path.join(home, 'storages'));
  const row = { lifecycle: 'ready', canonicalWorkingDirectory: choice.canonicalPath, directoryIdentity: choice.identity };
  const save = () => fs.writeFileSync(path.join(home, 'storages', 'whale_project_local.json'), JSON.stringify({ unit: { name: 'whale_project_local', version: 1 }, tables: { state: { catalog: { projects: [row] } } } }));
  save();
  assert.equal(environment.canonicalize(selected).canonicalPath, choice.canonicalPath);
  assert.equal(fs.existsSync(path.join(home, 'storages', 'workspace.json')), false);
  row.directoryIdentity = 'changed'; save();
  assert.throws(() => environment.canonicalize(selected), /未获授权/);
  await assert.rejects(environment.dispatch({ action: 'select-directory', workingDirectory: path.parse(selected).root }), /不能作为/);
});

test('a folder that cannot host a Project is refused with its reason, before and at creation', async t => {
  const { directory, home } = await fixture(t, false);
  const { setDesktopDshHome, clearDesktopDshHome } = require('../shared/dsh-home');
  const userData = path.join(directory, 'user-data'), config = path.join(directory, 'xdg-config'), ordinary = path.join(directory, 'repo'), file = path.join(directory, 'note.txt');
  for (const dir of [path.join(userData, 'dsh-home'), config, ordinary]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, 'x');
  const previousConfig = process.env.XDG_CONFIG_HOME;
  setDesktopDshHome(path.join(userData, 'dsh-home')); process.env.XDG_CONFIG_HOME = config;
  t.after(() => { clearDesktopDshHome(); if (previousConfig === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previousConfig; });
  const environment = createProjectEnvironment({ home, authority: createWorkspaceAuthority({ workspace: '' }) });
  const check = workingDirectory => environment.dispatch({ action: 'check-directory', workingDirectory });
  assert.deepEqual(await check(ordinary), { ok: true, allowed: true });
  for (const [target, reason, message] of [
    [path.parse(ordinary).root, 'root', /磁盘根目录/],
    [os.homedir(), 'home', /用户主目录/],
    [config, 'system-data', /系统配置目录/],
    [userData, 'app-data', /Wisle 自己的数据目录/],
    [path.join(userData, 'dsh-home'), 'app-data', /Wisle 自己的数据目录/],
    [file, 'not-directory', /不是文件夹/],
    [path.join(directory, 'absent'), 'missing', /找不到/],
  ]) {
    assert.deepEqual(await check(target), { ok: true, allowed: false, reason }, target);
    await assert.rejects(environment.dispatch({ action: 'select-directory', workingDirectory: target }), error => message.test(error.message) && error.code === `project/directory-${reason}`);
  }
  assert.deepEqual(await check('relative/path'), { ok: true, allowed: false, reason: 'missing' });
});

test('explicit real Git worktrees preserve dirty user data and retain committed branches after cleanup', async t => {
  const { source, home, git, environment } = await fixture(t);
  fs.writeFileSync(path.join(source, 'file.txt'), 'user draft\n');
  fs.writeFileSync(path.join(source, 'user-untracked.txt'), 'user material');
  const payload = { projectId: 'project-one', workstreamId: 'stream-one', workingDirectory: source, mode: 'worktree', baseCommit: 'main' };
  const [workspace, repeated] = await Promise.all([environment.dispatch({ action: 'prepare-workspace', ...payload }), environment.dispatch({ action: 'prepare-workspace', ...payload })]);
  assert.equal(workspace.receipt, repeated.receipt);
  assert.equal((await environment.prepareWorkspace(payload)).receipt, workspace.receipt);
  assert.equal(workspace.ownership, 'project');
  assert.equal(fs.readFileSync(path.join(source, 'file.txt'), 'utf8'), 'user draft\n');
  assert.equal(fs.readFileSync(path.join(workspace.canonicalPath, 'file.txt'), 'utf8'), 'baseline\n');
  assert.equal(await git(source, ['branch', '--show-current']), 'main');
  assert.deepEqual(readProjectExecutionPaths(home), [workspace.canonicalPath]);
  assert.equal(fs.existsSync(path.join(home, 'storages', 'workspace.json')), false);
  fs.writeFileSync(path.join(workspace.canonicalPath, 'file.txt'), 'worker result\n');
  const snapshot = await environment.snapshot({ projectId: payload.projectId, workstreamId: payload.workstreamId, workspace });
  assert.equal(snapshot.dirty, true); assert.equal(snapshot.files[0].path, 'file.txt');
  assert.match(snapshot.files[0].sha256, /^[a-f0-9]{64}$/); assert.match(snapshot.diff, /worker result/);
  await assert.rejects(environment.cleanupWorkspace(payload.projectId, payload.workstreamId, workspace), /未提交/);
  await git(workspace.canonicalPath, ['add', 'file.txt']); await git(workspace.canonicalPath, ['commit', '-m', 'worker result']);
  const resultCommit = await git(workspace.canonicalPath, ['rev-parse', 'HEAD']);
  const cleaned = await environment.cleanupWorkspace(payload.projectId, payload.workstreamId, workspace);
  assert.equal(cleaned.branchRetained, workspace.branch); assert.equal(fs.existsSync(workspace.canonicalPath), false);
  assert.deepEqual(readProjectExecutionPaths(home), []);
  assert.equal(await git(source, ['rev-parse', workspace.branch]), resultCommit);
  assert.equal(fs.readFileSync(path.join(source, 'user-untracked.txt'), 'utf8'), 'user material');
  await assert.rejects(environment.prepareWorkspace(payload), /清理/);
});

test('real Git Project worktrees check out tracked long paths without changing repository configuration', async t => {
  const { source, git, environment } = await fixture(t);
  const relativeFile = path.join('nested-source-'.repeat(4), 'nested-module-'.repeat(4), 'tracked-result.txt');
  const original = path.join(source, relativeFile), bytes = Buffer.from('Real tracked long-path content\n第二行\n', 'utf8');
  fs.mkdirSync(path.dirname(original), { recursive: true }); fs.writeFileSync(original, bytes);
  await git(source, ['-c', 'core.longpaths=true', 'add', '--', relativeFile]);
  await git(source, ['commit', '-m', 'tracked long relative path']);
  const configFile = path.join(source, '.git', 'config'), config = fs.readFileSync(configFile);
  const payload = { projectId: `project-${'p'.repeat(36)}`, workstreamId: `work-${'w'.repeat(36)}`, workingDirectory: source, mode: 'worktree' };
  const workspace = await environment.prepareWorkspace(payload), checkedOut = path.join(workspace.canonicalPath, relativeFile);
  assert.ok(checkedOut.length > 260, 'the actual checkout exceeds the legacy Windows full-path limit');
  assert.ok(checkedOut.split(/[\\/]/).every(part => part.length < 255), 'no path segment exceeds the filesystem component limit');
  assert.deepEqual(fs.readFileSync(checkedOut), bytes);
  assert.equal(workspace.ownership, 'project');
  assert.equal(await git(workspace.canonicalPath, ['rev-parse', 'HEAD']), workspace.baseCommit);
  const clean = await environment.snapshot({ projectId: payload.projectId, workstreamId: payload.workstreamId, workspace });
  assert.equal(clean.dirty, false); assert.deepEqual(clean.files, []); assert.equal(clean.diff, '', 'tracked long paths are not falsely reported as deletions');
  fs.writeFileSync(checkedOut, Buffer.concat([bytes, Buffer.from('Actual change\n')]));
  const changed = await environment.snapshot({ projectId: payload.projectId, workstreamId: payload.workstreamId, workspace });
  assert.equal(changed.dirty, true); assert.equal(changed.files.length, 1); assert.equal(changed.files[0].path, relativeFile.replaceAll('\\', '/'));
  assert.match(changed.diff, /Actual change/); assert.equal(changed.files[0].sha256, require('node:crypto').createHash('sha256').update(fs.readFileSync(checkedOut)).digest('hex'));
  assert.deepEqual(fs.readFileSync(configFile), config, 'checkout and subsequent inspections do not persist core.longpaths in shared config');
  assert.deepEqual(fs.readFileSync(original), bytes);
});

test('cleanup preserves ignored files even when Git reports no ordinary changes', async t => {
  const { source, git, environment } = await fixture(t);
  fs.writeFileSync(path.join(source, '.gitignore'), '*.secret\n');
  await git(source, ['add', '.gitignore']); await git(source, ['commit', '-m', 'ignore local material']);
  const workspace = await environment.prepareWorkspace({ projectId: 'ignored-project', workstreamId: 'ignored-work', workingDirectory: source, mode: 'worktree' });
  const material = path.join(workspace.canonicalPath, 'user.secret'); fs.writeFileSync(material, 'preserve me');
  assert.equal((await environment.checkWorkspace('ignored-project', 'ignored-work', workspace)).dirty, false);
  await assert.rejects(environment.cleanupWorkspace('ignored-project', 'ignored-work', workspace), /忽略/);
  assert.equal(fs.readFileSync(material, 'utf8'), 'preserve me');
});

test('pre-existing temporary receipt hardlinks do not overwrite user material', async t => {
  const { source, home, environment } = await fixture(t, false);
  const folder = path.join(home, 'projects', 'linked-project', 'internal', 'desktop-workspaces'); fs.mkdirSync(folder, { recursive: true });
  const material = path.join(source, 'material.txt'); fs.writeFileSync(material, 'preserve me');
  fs.linkSync(material, path.join(folder, 'linked-work.json.tmp'));
  await environment.prepareWorkspace({ projectId: 'linked-project', workstreamId: 'linked-work', workingDirectory: source });
  assert.equal(fs.readFileSync(material, 'utf8'), 'preserve me');
});

test('default existing mode binds non-Git directories without Git initialization or shell execution', async t => {
  const { source, home, environment } = await fixture(t, false);
  const payload = { projectId: 'nongit-project', workstreamId: 'nongit-stream', workingDirectory: source, setup: { command: 'exit 99' } };
  const workspace = await environment.prepareWorkspace(payload);
  assert.equal(workspace.mode, 'existing'); assert.equal(workspace.ownership, 'user');
  assert.equal(workspace.canonicalPath, fs.realpathSync.native(source)); assert.equal(workspace.branch, null);
  assert.equal(fs.existsSync(path.join(source, '.git')), false);
  const snapshot = await environment.snapshot({ projectId: payload.projectId, workstreamId: payload.workstreamId, workspace });
  assert.equal(snapshot.isGit, false); assert.equal(snapshot.dirty, null); assert.equal(snapshot.fingerprint, null);
  await assert.rejects(environment.cleanupWorkspace(payload.projectId, payload.workstreamId), /用户选择/);
  await assert.rejects(environment.prepareWorkspace({ ...payload, workstreamId: 'parallel', mode: 'worktree' }), /有效提交/);
  for (const action of ['run-script', 'services', 'stop-services']) await assert.rejects(environment.dispatch({ action, ...payload }), /不支持/);
  assert.equal(fs.readFileSync(path.join(source, 'file.txt'), 'utf8'), 'baseline\n');
  assert.equal(fs.existsSync(path.join(home, 'project-worktrees')), false);
});

test('directory aliases share identity, while linked Project roots cannot create or delete outside content', async t => {
  const { source, home, directory, environment } = await fixture(t);
  const alias = path.join(directory, 'source-alias'); fs.symlinkSync(source, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(environment.canonicalize(alias), environment.canonicalize(source));
  await assert.rejects(environment.prepareWorkspace({ projectId: '../outside', workstreamId: 'stream', workingDirectory: source, mode: 'worktree' }), /projectId/);
  const outside = path.join(directory, 'outside'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'sentinel'), 'preserve');
  fs.symlinkSync(outside, path.join(home, 'project-worktrees'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(environment.prepareWorkspace({ projectId: 'project-three', workstreamId: 'stream', workingDirectory: source, mode: 'worktree' }), /链接替换/);
  assert.deepEqual(fs.readdirSync(outside), ['sentinel']); fs.unlinkSync(path.join(home, 'project-worktrees'));
  fs.symlinkSync(outside, path.join(home, 'projects'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(environment.prepareWorkspace({ projectId: 'project-three', workstreamId: 'stream', workingDirectory: source }), /链接替换/);
  assert.deepEqual(fs.readdirSync(outside), ['sentinel']); assert.deepEqual(readProjectExecutionPaths(home), []);
});

test('recovered existing bindings allow user branch switches while project worktrees still reject branch drift and receipt mismatch', async t => {
  const { source, home, git, authority, environment } = await fixture(t);
  const payload = { projectId: 'existing-project', workstreamId: 'stream', workingDirectory: source };
  const workspace = await environment.prepareWorkspace(payload);
  const recovered = createProjectEnvironment({ home, authority });
  assert.equal((await recovered.checkWorkspace(payload.projectId, payload.workstreamId, workspace)).receipt, workspace.receipt);
  await assert.rejects(recovered.checkWorkspace(payload.projectId, payload.workstreamId, { ...workspace, receipt: 'wrong' }), /回执不一致/);
  await git(source, ['checkout', '-b', 'user-changed']);
  const afterSwitch = await recovered.checkWorkspace(payload.projectId, payload.workstreamId, workspace);
  assert.equal(afterSwitch.valid, true);
  assert.equal(afterSwitch.branch, 'user-changed');
  assert.equal(afterSwitch.branchChanged, true);
  const preparedAgain = await recovered.prepareWorkspace(payload);
  assert.equal(preparedAgain.branch, 'user-changed');
  assert.equal(fs.readFileSync(path.join(source, 'file.txt'), 'utf8'), 'baseline\n');

  // Project-owned isolated worktrees still enforce their exact branch.
  const wtPayload = { projectId: 'existing-project', workstreamId: 'isolated-stream', workingDirectory: source, mode: 'worktree' };
  const wt = await environment.prepareWorkspace(wtPayload);
  await git(wt.canonicalPath, ['checkout', '-b', 'drifted-worktree-branch']);
  await assert.rejects(recovered.checkWorkspace(wtPayload.projectId, wtPayload.workstreamId, wt), /分支已变化/);
});

test('open-path authorizes only docs or a bound working directory and rejects internal files and junction escapes', async t => {
  const { source, home, directory, authority } = await fixture(t);
  const opened = [], environment = createProjectEnvironment({ home, authority, openPath: async file => { opened.push(file); return ''; } });
  const projectId = 'open-project', workstreamId = 'open-stream';
  const workspace = await environment.prepareWorkspace({ projectId, workstreamId, workingDirectory: source });
  await environment.openPath({ projectId, workstreamId, workspace, path: workspace.canonicalPath });
  assert.deepEqual(opened, [workspace.canonicalPath]);
  const docs = path.join(home, 'projects', projectId, 'docs'); fs.mkdirSync(docs);
  const report = path.join(docs, 'result.txt'); fs.writeFileSync(report, 'result');
  await environment.openPath({ projectId, path: report }); assert.equal(opened[1], fs.realpathSync.native(report));
  await assert.rejects(environment.openPath({ projectId, path: path.join(source, 'file.txt') }), /不属于/);
  await assert.rejects(environment.openPath({ projectId, workstreamId, path: home }), /不属于/);
  const internal = path.join(home, 'projects', projectId, 'internal', 'private.txt'); fs.writeFileSync(internal, 'private');
  await assert.rejects(environment.openPath({ projectId, path: internal }), /不属于/);
  const outside = path.join(directory, 'outside-open'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'private.txt'), 'private');
  fs.symlinkSync(outside, path.join(docs, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(environment.openPath({ projectId, path: path.join(docs, 'escape', 'private.txt') }), /不属于/);
  assert.equal(opened.length, 2);
});

test('retired orphan pull-request endpoint is rejected cleanly', async t => {
  const { source, environment } = await fixture(t);
  await assert.rejects(environment.dispatch({ action: 'pull-request', workingDirectory: source, repository: 'example/project', number: 7 }), /不支持的 Project 操作/);
});

test('controlled snapshot refs survive aggressive git gc --prune=now and release-snapshots cleans only owned snapshot refs', async t => {
  const { source, git, environment } = await fixture(t);
  const start = await environment.dispatch({ action: 'baseline', projectId: 'gc-project', workingDirectory: source });
  assert.match(start.ref, /^refs\/whale-project\/snapshots\/gc-project\/[a-f0-9]{40,64}$/);
  fs.writeFileSync(path.join(source, 'file.txt'), 'change surviving gc\n');
  const delivered = await environment.dispatch({ action: 'changes', projectId: 'gc-project', workingDirectory: source, base: start.tree, diff: true });
  assert.match(delivered.endRef, /^refs\/whale-project\/snapshots\/gc-project\/[a-f0-9]{40,64}$/);
  await git(source, ['gc', '--prune=now']);
  const afterGc = await environment.dispatch({ action: 'changes', projectId: 'gc-project', workingDirectory: source, base: start.tree, end: delivered.end, diff: true });
  assert.match(afterGc.diff, /\+change surviving gc/);
  const reverted = await environment.dispatch({ action: 'revert', projectId: 'gc-project', workingDirectory: source, base: start.tree, end: delivered.end });
  assert.equal(reverted.applied, true);
  assert.equal(fs.readFileSync(path.join(source, 'file.txt'), 'utf8'), 'baseline\n');
  await assert.rejects(environment.dispatch({ action: 'release-snapshots', projectId: 'gc-project', workingDirectory: source, refs: ['refs/heads/main'] }), /非受控快照引用/);
  await assert.rejects(environment.dispatch({ action: 'release-snapshots', projectId: 'gc-project', workingDirectory: source, refs: ['refs/whale-project/snapshots/other-project/abc'] }), /非受控快照引用/);
  const released = await environment.dispatch({ action: 'release-snapshots', projectId: 'gc-project', workingDirectory: source, refs: [start.ref, delivered.endRef] });
  assert.equal(released.released, 2);
  const remainingRefs = await git(source, ['for-each-ref', 'refs/whale-project/snapshots/gc-project']);
  assert.equal(remainingRefs, '');
  assert.equal(await git(source, ['branch', '--show-current']), 'main');
});

test('directory validation refuses UNC shares, device prefixes, Windows ADS and trailing dot/space segments', async t => {
  const { home } = await fixture(t, false);
  const environment = createProjectEnvironment({ home, authority: createWorkspaceAuthority({ workspace: '' }) });
  const badPaths = ['\\\\server\\share\\repo', '//server/share/repo', '\\\\?\\C:\\repo', '\\\\.\\PhysicalDrive0'];
  if (process.platform === 'win32') badPaths.push('C:\\repo\\stream:ads', 'C:\\repo\\trailing-space ', 'C:\\repo\\trailing-dot.');
  for (const candidate of badPaths) {
    assert.deepEqual(await environment.dispatch({ action: 'check-directory', workingDirectory: candidate }), { ok: true, allowed: false, reason: 'unsafe-path' }, candidate);
    await assert.rejects(environment.dispatch({ action: 'select-directory', workingDirectory: candidate }), error => error.code === 'project/directory-unsafe-path', candidate);
  }
});

test('readProjectRegisteredPaths supports per-record project files as well as legacy single-file fallback', async t => {
  const { directory, home } = await fixture(t, false);
  const selected = path.join(directory, 'per-record-project'); fs.mkdirSync(selected);
  const real = fs.realpathSync.native(selected);
  const dir = path.join(home, 'storages', 'whale_project_local', 'projects');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'project-per-record.json'), JSON.stringify({
    version: 1,
    record: {
      id: 'project-per-record',
      lifecycle: 'ready',
      canonicalWorkingDirectory: real,
      directoryIdentity: process.platform === 'win32' ? real.toLowerCase() : real,
    },
  }));
  assert.deepEqual(readProjectRegisteredPaths(home), [real]);
});

test('requirement changes use a private index, exclude earlier edits, revert cleanly and refuse conflicting reverts', async t => {
  const { source, git, environment } = await fixture(t);
  fs.writeFileSync(path.join(source, 'earlier.txt'), 'user work before the requirement\n');
  await git(source, ['add', 'earlier.txt']);
  const statusBefore = await git(source, ['status', '--porcelain']), stagedBefore = await git(source, ['diff', '--cached', '--name-only']);
  const start = await environment.dispatch({ action: 'baseline', workingDirectory: source });
  assert.equal(start.isGit, true); assert.match(start.tree, /^[a-f0-9]{40,64}$/);
  assert.equal(await git(source, ['status', '--porcelain']), statusBefore, 'capturing a baseline leaves the user index and files untouched');
  assert.equal(await git(source, ['diff', '--cached', '--name-only']), stagedBefore);

  fs.writeFileSync(path.join(source, 'file.txt'), 'changed by the requirement\n');
  fs.writeFileSync(path.join(source, 'added.txt'), 'new file\n');
  const delivered = await environment.dispatch({ action: 'changes', workingDirectory: source, base: start.tree, diff: true });
  assert.deepEqual(delivered.files.map(file => [file.path, file.status, file.added, file.removed]), [['added.txt', 'A', 1, 0], ['file.txt', 'M', 1, 1]]);
  assert.match(delivered.diff, /\+changed by the requirement/); assert.doesNotMatch(delivered.diff, /earlier\.txt/);
  const again = await environment.dispatch({ action: 'changes', workingDirectory: source, base: start.tree, end: delivered.end });
  assert.equal(again.end, delivered.end);

  const checked = await environment.dispatch({ action: 'revert', workingDirectory: source, base: start.tree, end: delivered.end, checkOnly: true });
  assert.deepEqual(checked, { ok: true, applied: false });
  assert.equal(fs.readFileSync(path.join(source, 'file.txt'), 'utf8'), 'changed by the requirement\n', 'preflight does not apply the patch');
  assert.equal(fs.readFileSync(path.join(source, 'added.txt'), 'utf8'), 'new file\n');
  assert.equal(await git(source, ['diff', '--cached', '--name-only']), stagedBefore);

  const reverted = await environment.dispatch({ action: 'revert', workingDirectory: source, base: start.tree, end: delivered.end });
  assert.equal(reverted.applied, true);
  assert.equal(fs.readFileSync(path.join(source, 'file.txt'), 'utf8'), 'baseline\n');
  assert.equal(fs.existsSync(path.join(source, 'added.txt')), false);
  assert.equal(fs.readFileSync(path.join(source, 'earlier.txt'), 'utf8'), 'user work before the requirement\n', 'earlier user work survives the revert');

  const second = await environment.dispatch({ action: 'baseline', workingDirectory: source });
  fs.writeFileSync(path.join(source, 'file.txt'), 'requirement edit\n');
  const end = (await environment.dispatch({ action: 'changes', workingDirectory: source, base: second.tree })).end;
  fs.writeFileSync(path.join(source, 'file.txt'), 'user edit after delivery\n');
  const conflict = await environment.dispatch({ action: 'revert', workingDirectory: source, base: second.tree, end });
  assert.equal(conflict.applied, false); assert.equal(conflict.conflict, true); assert.ok(conflict.message);
  const preflightConflict = await environment.dispatch({ action: 'revert', workingDirectory: source, base: second.tree, end, checkOnly: true });
  assert.equal(preflightConflict.applied, false); assert.equal(preflightConflict.conflict, true);
  assert.equal(fs.readFileSync(path.join(source, 'file.txt'), 'utf8'), 'user edit after delivery\n', 'a conflicting revert changes nothing');
  await assert.rejects(environment.dispatch({ action: 'revert', workingDirectory: source, base: 'not-a-tree', end }), /无效的改动记录/);
});

test('requirement baselines report non-Git directories without failing', async t => {
  const { source, environment } = await fixture(t, false);
  assert.deepEqual(await environment.dispatch({ action: 'baseline', workingDirectory: source }), { ok: true, isGit: false });
});

test('requirement capture refuses junction escapes before writing Git objects or changing the user index', async t => {
  const { source, directory, home, authority, git } = await fixture(t);
  const environment = createProjectEnvironment({ home, authority, runGit: (cwd, args, limits) => {
    assert.ok(!args.includes('status'), 'requirement tracking must authorize paths before any status scan');
    return runGit(cwd, args, limits);
  } });
  const scope = path.join(source, 'project[1]'), outside = path.join(directory, 'outside-snapshot');
  fs.mkdirSync(scope); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(scope, 'local.txt'), 'authorized project content\n');
  fs.writeFileSync(path.join(outside, 'external.txt'), 'outside the selected project\n');
  fs.writeFileSync(path.join(outside, '.gitignore'), '*\n');
  const start = await environment.baseline({ workingDirectory: scope });
  fs.symlinkSync(outside, path.join(scope, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const objects = await git(source, ['cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype)']);
  const index = fs.readFileSync(path.join(source, '.git', 'index'));
  const refs = await git(source, ['for-each-ref', '--format=%(refname) %(objectname)']);

  await assert.rejects(environment.baseline({ workingDirectory: scope }), /需求快照路径超出授权工作目录.*linked/);
  await assert.rejects(environment.changes({ workingDirectory: scope, base: start.tree }), /需求快照路径超出授权工作目录.*linked/);
  assert.equal(await git(source, ['cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype)']), objects,
    'rejected captures do not even add an unreferenced external blob');
  assert.deepEqual(fs.readFileSync(path.join(source, '.git', 'index')), index);
  assert.equal(await git(source, ['for-each-ref', '--format=%(refname) %(objectname)']), refs);
  assert.equal(fs.readFileSync(path.join(outside, 'external.txt'), 'utf8'), 'outside the selected project\n');
  assert.equal(fs.readFileSync(path.join(scope, 'local.txt'), 'utf8'), 'authorized project content\n');
});

test('requirement capture also validates tracked files after their parent is replaced by a junction', async t => {
  const { source, directory, git, environment } = await fixture(t);
  const tracked = path.join(source, 'tracked'), outside = path.join(directory, 'outside-tracked');
  fs.mkdirSync(tracked); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(tracked, 'file.txt'), 'tracked local content\n');
  fs.writeFileSync(path.join(outside, 'file.txt'), 'external replacement content\n');
  await git(source, ['add', 'tracked/file.txt']);
  await git(source, ['commit', '-m', 'tracked directory']);
  fs.renameSync(tracked, path.join(source, 'saved-tracked'));
  fs.symlinkSync(outside, tracked, process.platform === 'win32' ? 'junction' : 'dir');
  await git(source, ['read-tree', '--empty']);
  await git(source, ['read-tree', 'HEAD']);
  const index = fs.readFileSync(path.join(source, '.git', 'index'));
  const objects = await git(source, ['cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype)']);

  await assert.rejects(environment.baseline({ workingDirectory: source }), /需求快照路径超出授权工作目录.*tracked/);
  assert.equal(await git(source, ['cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype)']), objects);
  assert.deepEqual(fs.readFileSync(path.join(source, '.git', 'index')), index, 'read-only repository inspection does not refresh the user index');
  assert.equal(fs.readFileSync(path.join(source, 'saved-tracked', 'file.txt'), 'utf8'), 'tracked local content\n');
  assert.equal(fs.readFileSync(path.join(outside, 'file.txt'), 'utf8'), 'external replacement content\n');
});

test('requirement capture keeps in-directory links and Git-ignored external junctions usable', async t => {
  const { source, directory, git, environment } = await fixture(t);
  const inside = path.join(source, 'inside'), outside = path.join(directory, 'ignored-outside');
  fs.mkdirSync(inside); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(inside, 'result.txt'), 'authorized linked content\n');
  fs.writeFileSync(path.join(outside, 'ignored.txt'), 'excluded from capture\n');
  fs.writeFileSync(path.join(source, '.gitignore'), 'ignored-link\n');
  fs.symlinkSync(inside, path.join(source, 'inside-link'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.symlinkSync(outside, path.join(source, 'ignored-link'), process.platform === 'win32' ? 'junction' : 'dir');
  const status = await git(source, ['status', '--porcelain']);

  const start = await environment.baseline({ workingDirectory: source });
  const entries = await git(source, ['ls-tree', '-r', start.tree]);
  assert.match(entries, /inside\/result\.txt/);
  assert.match(entries, process.platform === 'win32' ? /inside-link\/result\.txt/ : /120000 blob [a-f0-9]+\tinside-link/);
  assert.doesNotMatch(entries, /ignored-link|ignored\.txt/);
  assert.equal(await git(source, ['status', '--porcelain']), status);
});

test('requirement revert refuses a delivered path redirected outside the project after capture', async t => {
  const { source, directory, environment } = await fixture(t);
  const target = path.join(source, 'linked'), outside = path.join(directory, 'outside-revert');
  fs.mkdirSync(target); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(target, 'result.txt'), 'before the requirement\n');
  const start = await environment.baseline({ workingDirectory: source });
  fs.writeFileSync(path.join(target, 'result.txt'), 'delivered requirement\n');
  const delivered = await environment.changes({ workingDirectory: source, base: start.tree });
  fs.renameSync(target, path.join(source, 'saved-local'));
  fs.writeFileSync(path.join(outside, 'result.txt'), 'delivered requirement\n');
  fs.writeFileSync(path.join(outside, '.gitattributes'), '*.txt -diff\n');
  fs.symlinkSync(outside, target, process.platform === 'win32' ? 'junction' : 'dir');

  await assert.rejects(environment.changes({ workingDirectory: source, base: start.tree, end: delivered.end, diff: true }), /需求快照路径超出授权工作目录.*linked/);
  for (const checkOnly of [true, false]) {
    await assert.rejects(environment.revert({ workingDirectory: source, base: start.tree, end: delivered.end, checkOnly }), /需求快照路径超出授权工作目录.*linked/);
  }
  assert.equal(fs.readFileSync(path.join(outside, 'result.txt'), 'utf8'), 'delivered requirement\n');
  assert.equal(fs.readFileSync(path.join(source, 'saved-local', 'result.txt'), 'utf8'), 'delivered requirement\n');
});

test('saved requirement changes retain ordinary repository ancestor attributes for a Project subdirectory', async t => {
  const { source, environment } = await fixture(t);
  const scope = path.join(source, 'app'); fs.mkdirSync(scope);
  fs.writeFileSync(path.join(source, '.gitattributes'), '*.txt -diff\n');
  fs.writeFileSync(path.join(scope, 'result.txt'), 'before the requirement\n');
  const start = await environment.baseline({ workingDirectory: scope });
  fs.writeFileSync(path.join(scope, 'result.txt'), 'delivered requirement\n');
  const delivered = await environment.changes({ workingDirectory: scope, base: start.tree });
  const saved = await environment.changes({ workingDirectory: scope, base: start.tree, end: delivered.end, diff: true });
  assert.deepEqual(saved.files.map(file => [file.path, file.binary]), [['app/result.txt', true]]);
  assert.match(saved.diff, /Binary files/);
  assert.equal((await environment.revert({ workingDirectory: scope, base: start.tree, end: delivered.end })).applied, true);
  assert.equal(fs.readFileSync(path.join(scope, 'result.txt'), 'utf8'), 'before the requirement\n');
});

test('requirement tracking uses the registered workstream directory and rejects a mismatched receipt', async t => {
  const { source, home, authority, environment: preparing } = await fixture(t);
  const payload = { projectId: 'snapshot-project', workstreamId: 'snapshot-stream', workingDirectory: source, mode: 'worktree' };
  const workspace = await preparing.prepareWorkspace(payload);
  const environment = createProjectEnvironment({ home, authority, runGit: (cwd, args, limits) => {
    assert.ok(!args.includes('status'), 'tracking a registered workspace must use metadata-only receipt checks');
    return runGit(cwd, args, limits);
  } });
  const scoped = { projectId: payload.projectId, workstreamId: payload.workstreamId, workspace, workingDirectory: source };
  const start = await environment.baseline(scoped);
  fs.writeFileSync(path.join(workspace.canonicalPath, 'file.txt'), 'registered member result\n');
  const end = await environment.changes({ ...scoped, base: start.tree, diff: true });
  assert.deepEqual(end.files.map(file => file.path), ['file.txt']);
  assert.match(end.diff, /registered member result/);
  assert.equal(fs.readFileSync(path.join(source, 'file.txt'), 'utf8'), 'baseline\n');
  await assert.rejects(environment.baseline({ ...scoped, workspace: { ...workspace, receipt: 'wrong' } }), /回执不一致/);
  await assert.rejects(environment.revert({ ...scoped, workspace: { ...workspace, receipt: 'wrong' }, base: start.tree, end: end.end }), /回执不一致/);
  assert.equal((await environment.revert({ ...scoped, base: start.tree, end: end.end, checkOnly: true })).applied, false);
  assert.equal(fs.readFileSync(path.join(workspace.canonicalPath, 'file.txt'), 'utf8'), 'registered member result\n');
  assert.equal((await environment.revert({ ...scoped, base: start.tree, end: end.end })).applied, true);
  assert.equal(fs.readFileSync(path.join(workspace.canonicalPath, 'file.txt'), 'utf8'), 'baseline\n');
});

test('v2 open-path authorizes project memory and registered task worktrees while still blocking project.json and untrusted dirs', async t => {
  const { home } = await fixture(t, false);
  const projectId = 'p-v2open01';
  const taskId = 't-wt000001';
  const projectDir = path.join(home, 'projects', projectId);
  const memoryDir = path.join(projectDir, 'memory');
  const wtDir = path.join(home, 'project-worktrees', projectId, taskId);
  const outsideDir = path.join(home, 'project-worktrees', projectId, 't-unregistered');
  fs.mkdirSync(memoryDir, { recursive: true });
  fs.mkdirSync(wtDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const memoryFile = path.join(memoryDir, 'architecture.md');
  const wtFile = path.join(wtDir, 'result.txt');
  const outsideFile = path.join(outsideDir, 'leak.txt');
  const projectFile = path.join(projectDir, 'project.json');
  fs.writeFileSync(memoryFile, '# Memory\n');
  fs.writeFileSync(wtFile, 'ok\n');
  fs.writeFileSync(outsideFile, 'no\n');
  fs.writeFileSync(projectFile, JSON.stringify({
    id: projectId,
    name: 'V2 OpenPath',
    tasks: [{ id: taskId, worktreePath: fs.realpathSync.native(wtDir) }],
  }));

  const opened = [];
  const environment = createProjectEnvironment({
    home,
    authority: createWorkspaceAuthority({ workspace: '' }),
    openPath: async target => { opened.push(target); return ''; },
  });

  const memRes = await environment.dispatch({ action: 'open-path', projectId, path: memoryFile });
  assert.equal(memRes.ok, true);
  assert.equal(memRes.canonicalPath, fs.realpathSync.native(memoryFile));

  const wtRes = await environment.dispatch({ action: 'open-path', projectId, taskId, path: wtFile });
  assert.equal(wtRes.ok, true);
  assert.equal(wtRes.canonicalPath, fs.realpathSync.native(wtFile));

  await assert.rejects(
    environment.dispatch({ action: 'open-path', projectId, path: projectFile }),
    /不属于/,
  );
  await assert.rejects(
    environment.dispatch({ action: 'open-path', projectId, path: outsideFile }),
    /不属于/,
  );
  assert.equal(opened.length, 2);

  // Registered library.json reference & artifact files are authorized, while library.json itself and tampered internal DSH files stay blocked!
  const externalRefDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-env-libref-'));
  t.after(() => fs.rmSync(externalRefDir, { recursive: true, force: true }));
  const refFile = path.join(externalRefDir, 'design-ref.md');
  fs.writeFileSync(refFile, '# Design Ref\n');
  const libraryFile = path.join(projectDir, 'library.json');
  fs.writeFileSync(libraryFile, JSON.stringify({
    version: 1,
    references: [
      { id: 'ref-1', path: fs.realpathSync.native(refFile), title: 'design-ref.md' },
      { id: 'ref-tampered', path: fs.realpathSync.native(projectFile), title: 'project.json' },
    ],
    artifacts: [],
  }));

  const refRes = await environment.dispatch({ action: 'open-path', projectId, path: refFile });
  assert.equal(refRes.ok, true);
  assert.equal(refRes.canonicalPath, fs.realpathSync.native(refFile));
  assert.equal(opened.length, 3);

  await assert.rejects(
    environment.dispatch({ action: 'open-path', projectId, path: libraryFile }),
    /不属于/,
  );
  await assert.rejects(
    environment.dispatch({ action: 'open-path', projectId, path: projectFile }),
    /不属于/,
  );
});

test('authorizeUntrackedPaths batches check-ignore once per directory while still refusing non-ignored external junctions', async t => {
  const { source, directory, home, authority, git } = await fixture(t);
  const outside = path.join(directory, 'outside-batch');
  const outsideEscaped = path.join(directory, 'outside-escaped');
  fs.mkdirSync(outside);
  fs.mkdirSync(outsideEscaped);
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'ignored external\n');
  fs.writeFileSync(path.join(outsideEscaped, 'leak.txt'), 'must refuse\n');
  fs.writeFileSync(path.join(outsideEscaped, '.gitignore'), '*\n');
  fs.writeFileSync(path.join(source, '.gitignore'), 'ignored-*\nignored-junction\n');
  for (let i = 0; i < 12; i++) {
    const dir = path.join(source, `ignored-${i}`);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'skip.txt'), `skip ${i}\n`);
  }
  for (let i = 0; i < 6; i++) {
    const dir = path.join(source, `untracked-${i}`);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'keep.txt'), `keep ${i}\n`);
  }
  fs.symlinkSync(outside, path.join(source, 'ignored-junction'), process.platform === 'win32' ? 'junction' : 'dir');

  const calls = [];
  const environment = createProjectEnvironment({
    home,
    authority,
    runGit: (cwd, args, limits) => {
      calls.push({ cwd, args, limits });
      return runGit(cwd, args, limits);
    },
  });

  const start = await environment.baseline({ workingDirectory: source });
  const checkIgnoreCalls = calls.filter(call => call.args.includes('check-ignore'));
  assert.equal(checkIgnoreCalls.length, 1, 'root directory with 19 candidate directories should spawn only one batched check-ignore');
  assert.ok(checkIgnoreCalls[0].args.includes('--stdin'));
  assert.ok(checkIgnoreCalls[0].args.includes('-z'));
  assert.equal(typeof checkIgnoreCalls[0].limits?.input, 'string');

  const entries = await git(source, ['ls-tree', '-r', start.tree]);
  for (let i = 0; i < 6; i++) assert.match(entries, new RegExp(`untracked-${i}/keep\\.txt`));
  assert.doesNotMatch(entries, /ignored-\d+|ignored-junction|secret\.txt/);

  // Adding a non-ignored external junction must still be refused even with batched check-ignore.
  fs.symlinkSync(outsideEscaped, path.join(source, 'escaped-junction'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(environment.baseline({ workingDirectory: source }), /需求快照路径超出授权工作目录.*escaped-junction/);
});

test('changeScope invokes repositoryAt once and snapshot invokes git status once with deterministic fingerprints', async t => {
  const { source, home, authority, git, environment: preparing } = await fixture(t);
  const crypto = require('node:crypto');
  const payload = { projectId: 'probe-project', workstreamId: 'probe-stream', workingDirectory: source, mode: 'worktree' };
  const workspace = await preparing.prepareWorkspace(payload);

  const calls = [];
  const environment = createProjectEnvironment({
    home,
    authority,
    runGit: (cwd, args, limits) => {
      calls.push({ cwd, args });
      return runGit(cwd, args, limits);
    },
  });

  const scoped = { projectId: payload.projectId, workstreamId: payload.workstreamId, workspace, workingDirectory: source };
  await environment.baseline(scoped);
  const toplevelCalls = calls.filter(call => call.args.includes('--show-toplevel'));
  const statusCallsInBaseline = calls.filter(call => call.args.includes('status'));
  assert.equal(toplevelCalls.length, 1, 'changeScope must reuse verifyWorkspace repositoryAt instead of calling it twice');
  assert.equal(statusCallsInBaseline.length, 0, 'baseline must not invoke git status');

  // Create more than HASH_CONCURRENCY dirty files to exercise bounded parallel hashing and verify deterministic order/fingerprint.
  fs.writeFileSync(path.join(workspace.canonicalPath, 'file.txt'), 'modified tracked file\n');
  for (let i = 0; i < 12; i++) {
    const name = `batch-${String(i).padStart(2, '0')}.txt`;
    fs.writeFileSync(path.join(workspace.canonicalPath, name), `payload-${i}-${'x'.repeat(i * 17)}\n`);
  }

  calls.length = 0;
  const snap1 = await environment.snapshot({ projectId: payload.projectId, workstreamId: payload.workstreamId, workspace });
  assert.equal(calls.filter(call => call.args.includes('status')).length, 1, 'workstream snapshot must invoke git status only once');

  calls.length = 0;
  const snap2 = await environment.snapshot({ projectId: payload.projectId, workstreamId: payload.workstreamId, workspace });
  assert.equal(calls.filter(call => call.args.includes('status')).length, 1, 'repeated workstream snapshot must invoke git status only once');

  // Verify exact ordering and SHA-256 fingerprint against reference calculation.
  const expectedFiles = snap1.files.map(item => ({
    path: item.path,
    status: item.status,
    sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(workspace.canonicalPath, item.path))).digest('hex'),
  }));
  const head = await git(workspace.canonicalPath, ['rev-parse', 'HEAD']);
  const expectedFingerprint = crypto.createHash('sha256').update(JSON.stringify({ head, files: expectedFiles })).digest('hex');
  assert.deepEqual(snap1.files, expectedFiles);
  assert.equal(snap1.fingerprint, expectedFingerprint);
  assert.equal(snap2.fingerprint, expectedFingerprint);
  assert.deepEqual(snap2.files, snap1.files);

  // Non-workstream snapshot also runs git status only once.
  calls.length = 0;
  const sourceSnap = await environment.snapshot({ workingDirectory: source });
  assert.equal(calls.filter(call => call.args.includes('status')).length, 1, 'workingDirectory snapshot must invoke git status only once');
  assert.equal(sourceSnap.isGit, true);
  assert.equal(sourceSnap.dirty, false);
});

test('publish-pr validates repository, branch existence, delegates to publishBranchPr, and rejects non-Git or missing branches', async t => {
  const { source, home, git, authority } = await fixture(t, true);
  await git(source, ['checkout', '-b', 'dsh/project-demo/integration']);
  fs.writeFileSync(path.join(source, 'feature.txt'), 'staged change\n');
  await git(source, ['add', 'feature.txt']);
  await git(source, ['commit', '-m', 'stage task']);
  await git(source, ['checkout', 'main']);

  const calls = [];
  const environment = createProjectEnvironment({
    home,
    authority,
    publishBranchPr: async (repoRoot, input) => {
      calls.push({ repoRoot, input });
      return {
        ok: true,
        existing: false,
        url: 'https://github.com/example/repo/pull/42',
        number: 42,
        title: input.title,
        branch: input.branch,
        base: input.base,
        headSha: 'abc1234',
      };
    },
  });

  const res = await environment.dispatch({
    action: 'publish-pr',
    workingDirectory: source,
    branch: 'dsh/project-demo/integration',
    baseBranch: 'main',
    title: 'Project Integration PR',
    body: 'Staged tasks',
  });
  assert.equal(res.ok, true);
  assert.equal(res.url, 'https://github.com/example/repo/pull/42');
  assert.equal(res.number, 42);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input.branch, 'dsh/project-demo/integration');
  assert.equal(calls[0].input.baseBranch, 'main');
  assert.equal(calls[0].input.title, 'Project Integration PR');

  // Non-existent branch is rejected cleanly before invoking publishBranchPr
  const missingBranch = await environment.dispatch({
    action: 'publish-pr',
    workingDirectory: source,
    branch: 'dsh/project-demo/does-not-exist',
    baseBranch: 'main',
  });
  assert.equal(missingBranch.ok, false);
  assert.match(missingBranch.error, /不存在/);
  assert.equal(calls.length, 1);

  // Non-Git workspace is rejected cleanly
  const nonGit = await fixture(t, false);
  const nonGitRes = await nonGit.environment.dispatch({
    action: 'publish-pr',
    workingDirectory: nonGit.source,
    branch: 'dsh/project-demo/integration',
    baseBranch: 'main',
  });
  assert.equal(nonGitRes.ok, false);
  assert.match(nonGitRes.error, /Git/);
});

test('open-path blocks executable, script, shortcut, and macOS bundle targets while keeping resolve-path and ordinary directories working', async t => {
  const { source, home, authority } = await fixture(t, false);
  const projectId = 'exec-guard-project';
  const opened = [];
  const environment = createProjectEnvironment({
    home,
    authority,
    openPath: async target => { opened.push(target); return ''; },
  });

  // Blocked regular files (including case variations, .js, and non-allowlisted extensions)
  const blockedFiles = [
    'benign-marker.bat',
    'RUN.BAT',
    'script.cmd',
    'tool.exe',
    'setup.ps1',
    'launch.command',
    'Launch.Command',
    'shortcut.desktop',
    'target.lnk',
    'app.js',
    'fake.app',
    'inert.tool',
    'inert.jar',
    'inert.chm',
    'inert.msc',
    'inert.msix',
    'inert.webloc',
    'inert.sh',
    'vector.svg',
    'page.html',
  ];
  for (const name of blockedFiles) {
    const filePath = path.join(source, name);
    fs.writeFileSync(filePath, 'echo test\n');
    await assert.rejects(
      environment.dispatch({ action: 'open-path', projectId, workingDirectory: source, path: filePath }),
      /拒绝直接打开可执行文件/,
      `open-path must reject ${name}`,
    );
  }

  // Blocked macOS executable bundle directories (.app, .action, .workflow, .scptd, .osax, .pkg, Contents/Info.plist)
  for (const bundleName of ['Evil.app', 'Automator.action', 'Runner.workflow', 'Inert.scptd', 'Ext.osax', 'Installer.pkg']) {
    const bundleDir = path.join(source, bundleName);
    fs.mkdirSync(bundleDir);
    await assert.rejects(
      environment.dispatch({ action: 'open-path', projectId, workingDirectory: source, path: bundleDir }),
      /拒绝直接打开可执行文件/,
      `open-path must reject bundle directory ${bundleName}`,
    );
  }

  const plistBundle = path.join(source, 'DisguisedBundle');
  fs.mkdirSync(path.join(plistBundle, 'Contents'), { recursive: true });
  fs.writeFileSync(path.join(plistBundle, 'Contents', 'Info.plist'), '<plist/>');
  await assert.rejects(
    environment.dispatch({ action: 'open-path', projectId, workingDirectory: source, path: plistBundle }),
    /拒绝直接打开可执行文件/,
    'open-path must reject directory containing Contents/Info.plist',
  );

  // Symlink edge cases: safe link -> .app bundle, safe link -> blocked target, blocked link -> safe target
  const safeTxt = path.join(source, 'notes.txt');
  fs.writeFileSync(safeTxt, 'hello\n');
  const blockedBat = path.join(source, 'benign-marker.bat');
  const safeLinkToBlocked = path.join(source, 'innocent.txt');
  const blockedLinkToSafe = path.join(source, 'disguised.bat');
  const safeLinkToBundle = path.join(source, 'innocent-folder');
  fs.symlinkSync(path.join(source, 'Evil.app'), safeLinkToBundle, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(
    environment.dispatch({ action: 'open-path', projectId, workingDirectory: source, path: safeLinkToBundle }),
    /拒绝直接打开可执行文件/,
    'open-path must reject symlink innocent-folder',
  );
  try {
    fs.symlinkSync(blockedBat, safeLinkToBlocked);
    fs.symlinkSync(safeTxt, blockedLinkToSafe);
    for (const linkPath of [safeLinkToBlocked, blockedLinkToSafe]) {
      await assert.rejects(
        environment.dispatch({ action: 'open-path', projectId, workingDirectory: source, path: linkPath }),
        /拒绝直接打开可执行文件/,
        `open-path must reject symlink ${path.basename(linkPath)}`,
      );
    }
  } catch (error) {
    if (error.code !== 'EPERM' && error.code !== 'ENOTSUP') throw error;
  }

  assert.deepEqual(opened, [], 'openPath spy must never be invoked for blocked targets');

  // resolve-path still resolves .js source files for in-app preview
  const jsFile = path.join(source, 'app.js');
  const resolvedJs = await environment.dispatch({ action: 'resolve-path', projectId, workingDirectory: source, path: jsFile });
  assert.equal(resolvedJs.ok, true);
  assert.equal(resolvedJs.canonicalPath, fs.realpathSync.native(jsFile));
  assert.equal(opened.length, 0);

  // Regular directories (including non-bundle dotted names) and non-executable files still open
  const normalDir = path.join(source, 'subdir');
  const dottedDir = path.join(source, 'node.js');
  fs.mkdirSync(normalDir);
  fs.mkdirSync(dottedDir);
  const openedDir = await environment.dispatch({ action: 'open-path', projectId, workingDirectory: source, path: normalDir });
  assert.equal(openedDir.ok, true);
  const openedDottedDir = await environment.dispatch({ action: 'open-path', projectId, workingDirectory: source, path: dottedDir });
  assert.equal(openedDottedDir.ok, true);
  const safeYaml = path.join(source, 'config.yaml');
  fs.writeFileSync(safeYaml, 'mode: safe\n');
  const openedTxt = await environment.dispatch({ action: 'open-path', projectId, workingDirectory: source, path: safeTxt });
  assert.equal(openedTxt.ok, true);
  const openedYaml = await environment.dispatch({ action: 'open-path', projectId, workingDirectory: source, path: safeYaml });
  assert.equal(openedYaml.ok, true);
  assert.deepEqual(opened, [
    fs.realpathSync.native(normalDir),
    fs.realpathSync.native(dottedDir),
    fs.realpathSync.native(safeTxt),
    fs.realpathSync.native(safeYaml),
  ]);
});

test('POST /desktop/project open-path rejects blocked executable targets with non-200 error and zero openPath calls', async t => {
  const { startDesktopInstallControl, stopDesktopInstallControl, desktopInstallReady } = require('./desktop-install-control');
  const { source, home, authority } = await fixture(t, false);
  const opened = [];
  const environment = createProjectEnvironment({
    home,
    authority,
    openPath: async target => { opened.push(target); return ''; },
  });
  const batFile = path.join(source, 'benign-marker.bat');
  fs.writeFileSync(batFile, 'echo hi\n');

  startDesktopInstallControl({
    installPlugin: async () => ({ ok: true }),
    startHarness: async () => {},
    confirmModelAction: async () => true,
    desktop: { project: payload => environment.dispatch(payload) },
  });
  t.after(() => stopDesktopInstallControl());

  const { url, token } = await desktopInstallReady();
  const res = await fetch(new URL('/desktop/project', url), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({
      action: 'open-path',
      projectId: 'demo',
      workingDirectory: source,
      path: batFile,
    }),
  });
  assert.notEqual(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(opened.length, 0);
});

