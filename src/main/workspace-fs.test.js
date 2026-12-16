const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createWorkspaceAuthority,
  scratchWorkspacePath,
} = require('./workspace-authority');
const { setDesktopDshHome, clearDesktopDshHome } = require('../shared/dsh-home');
const { execFileSync } = require('node:child_process');
const { createWorkspaceSearcher } = require('./workspace-search.js');
const {
  listDir,
  readFile,
  readFileMedia,
  writeFile,
  createFile,
  createDir,
  renamePath,
  deleteToTrash,
  searchContent,
  searchFiles,
  cancelSearch,
  setWorkspaceAuthority,
  setTrashItem,
} = require('./workspace-fs.js');

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fs-'));
  // Pin the workspace authority so cwd checks pass inside this test root.
  setWorkspaceAuthority(createWorkspaceAuthority({ workspace: dir }));
  return dir;
}

test('workspace reads keep a consistent alias and still refuse a symlink escape', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fs-alias-'));
  const root = path.join(parent, 'long-name');
  const alias = path.join(parent, 'short-name');
  const outside = path.join(parent, 'outside');
  fs.mkdirSync(root); fs.mkdirSync(outside);
  fs.symlinkSync(root, alias, 'junction');
  fs.symlinkSync(outside, path.join(root, 'escape'), 'junction');
  fs.writeFileSync(path.join(root, 'note.txt'), 'inside');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside');
  const legacy = fs.realpathSync;
  const native = fs.realpathSync.native;
  const realRoot = native(root);
  const spelling = native(parent) + path.sep + 'short-name';
  const retainedAlias = (file, ...args) => {
    const real = native(file, ...args);
    return real === realRoot || real.startsWith(realRoot + path.sep)
      ? spelling + real.slice(realRoot.length) : real;
  };
  retainedAlias.native = native;
  fs.realpathSync = retainedAlias;
  try {
    setWorkspaceAuthority(createWorkspaceAuthority({ workspace: alias }));
    const result = await readFile(alias, 'note.txt');
    assert.equal(result.ok, true);
    assert.equal(result.text, 'inside');
    assert.equal((await readFile(alias, 'escape/secret.txt')).ok, false);
  } finally {
    fs.realpathSync = legacy;
    setWorkspaceAuthority(null);
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('workspace reads a logically contained file when native realpath redirects it to an application cache', async () => {
  const cwd = makeTempDir();
  const target = path.join(cwd, 'page.html');
  const native = fs.realpathSync.native;
  fs.writeFileSync(target, '<h1>inside</h1>');
  const spellings = new Set([path.resolve(target).toLowerCase(), native(target).toLowerCase()]);
  let cacheChecks = 0;
  fs.realpathSync.native = (file, ...args) => {
    if (spellings.has(path.resolve(file).toLowerCase())) {
      cacheChecks++;
      return path.join(path.dirname(cwd), 'LocalCache', 'page.html');
    }
    return native(file, ...args);
  };
  try {
    const result = await readFile(cwd, 'page.html');
    assert.equal(result.ok, true);
    assert.equal(result.text, '<h1>inside</h1>');
    assert.ok(cacheChecks > 0, 'the native cache redirection was exercised for the authorized file spelling');
    assert.equal((await readFile(cwd, '../outside.html')).ok, false);
  } finally {
    fs.realpathSync.native = native;
    setWorkspaceAuthority(null);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('logical workspace paths do not allow a short alias to Git metadata', async () => {
  const cwd = makeTempDir();
  const metadata = path.join(cwd, '.git');
  const alias = path.join(cwd, 'GIT~1');
  fs.mkdirSync(path.join(metadata, 'hooks'), { recursive: true });
  const hook = path.join(metadata, 'hooks', 'pre-commit');
  fs.writeFileSync(hook, 'original');
  if (!fs.existsSync(alias)) fs.symlinkSync(metadata, alias, 'junction');
  const legacy = fs.realpathSync;
  const retainedAlias = (file, ...args) => {
    const absolute = path.resolve(file);
    return absolute === alias || absolute.startsWith(alias + path.sep) ? absolute : legacy(file, ...args);
  };
  retainedAlias.native = legacy.native;
  fs.realpathSync = retainedAlias;
  try {
    assert.equal((await readFile(cwd, 'GIT~1/hooks/pre-commit')).ok, false);
    assert.equal((await writeFile(cwd, 'GIT~1/hooks/pre-commit', 'replacement')).ok, false);
    assert.equal(fs.readFileSync(hook, 'utf8'), 'original');
  } finally {
    fs.realpathSync = legacy;
    setWorkspaceAuthority(null);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('listDir returns directories first and rejects path traversal', async () => {
  const cwd = makeTempDir();
  try {
    fs.mkdirSync(path.join(cwd, 'src'));
    fs.writeFileSync(path.join(cwd, 'README.md'), 'hello\n');
    const listed = await listDir(cwd, '');
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.entries, [
      { name: 'src', kind: 'directory' },
      { name: 'README.md', kind: 'file' },
    ]);
    const escaped = await listDir(cwd, '..');
    assert.equal(escaped.ok, false);
    assert.equal(escaped.message, 'Path is outside the workspace.');
    assert.equal(escaped.code, 'workspace/outside');
  } finally {
    setWorkspaceAuthority(null);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('listDir reports workspace/outside when a directory is swapped outside after authorization', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fs-list-swap-'));
  const cwd = path.join(parent, 'workspace');
  const victim = path.join(cwd, 'victim');
  const outside = path.join(parent, 'outside');
  fs.mkdirSync(victim, { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside');
  const authority = createWorkspaceAuthority({ workspace: cwd });
  let swapped = false;
  setWorkspaceAuthority({
    ...authority,
    resolveInside(base, relativePath) {
      const target = authority.resolveInside(base, relativePath);
      assert.ok(target, 'fixture must be authorized before the swap');
      fs.rmdirSync(target);
      fs.symlinkSync(outside, target, process.platform === 'win32' ? 'junction' : 'dir');
      swapped = true;
      return target;
    },
  });
  try {
    const result = await listDir(cwd, 'victim');
    assert.equal(swapped, true);
    assert.equal(fs.realpathSync.native(victim), fs.realpathSync.native(outside));
    assert.deepEqual(result, {
      ok: false,
      message: 'Path is outside the workspace.',
      code: 'workspace/outside',
    });
  } finally {
    setWorkspaceAuthority(null);
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('readFile returns utf8 text and rejects a path outside cwd', async () => {
  const cwd = makeTempDir();
  try {
    fs.writeFileSync(path.join(cwd, 'note.txt'), 'alpha\n');
    const read = await readFile(cwd, 'note.txt');
    assert.equal(read.ok, true);
    assert.equal(read.binary, false);
    assert.equal(read.text, 'alpha\n');
    const escaped = await readFile(cwd, path.join('..', 'outside.txt'));
    assert.equal(escaped.ok, false);
  } finally {
    setWorkspaceAuthority(null);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('listDir accepts a second authorized root and rejects an outsider', async () => {
  const boot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fs-boot-'));
  const extra = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fs-extra-'));
  const outsider = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fs-out-'));
  setWorkspaceAuthority(createWorkspaceAuthority({
    workspace: boot,
    extraWorkspaces: [extra],
  }));
  try {
    fs.writeFileSync(path.join(extra, 'README.md'), 'hello\n');
    fs.writeFileSync(path.join(outsider, 'secret.txt'), 'nope\n');
    const listed = await listDir(extra, '');
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.entries, [{ name: 'README.md', kind: 'file' }]);
    const blocked = await listDir(outsider, '');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.message, 'Path is outside the workspace.');
  } finally {
    setWorkspaceAuthority(null);
    fs.rmSync(boot, { recursive: true, force: true });
    fs.rmSync(extra, { recursive: true, force: true });
    fs.rmSync(outsider, { recursive: true, force: true });
  }
});

/**
 * Issue #97: a session with no workspace cwd generates files under the
 * Host-owned scratch root. The document tab reads through `shell:read-file` /
 * `shell:list-dir`, which resolve through workspace-fs's *lazy production*
 * authority. That authority must include the scratch root (the preview
 * authority already does), while traversal outside it stays refused.
 */
test('workspace-fs authority (shell:read-file / shell:list-dir) accepts the scratch cwd and refuses its parent', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fs-home-'));
  const boot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fs-boot-'));
  const previousConfig = require.cache[require.resolve('./config')];
  try {
    const scratch = scratchWorkspacePath(home);
    fs.mkdirSync(scratch);
    fs.writeFileSync(path.join(scratch, 'pelican-bike.html'), '<h1>ok</h1>\n');
    const outside = path.join(path.dirname(scratch), 'outside.txt');
    fs.writeFileSync(outside, 'classified\n');

    require.cache[require.resolve('./config')] = {
      id: require.resolve('./config'),
      filename: require.resolve('./config'),
      loaded: true,
      exports: { loadConfig: () => ({ workspace: boot }) },
    };
    setDesktopDshHome(home);
    // Drive the production path: no test authority is pinned, so
    // workspace-fs's own lazy authority is what answers both calls.
    setWorkspaceAuthority(null);

    const listed = await listDir(scratch, '');
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.entries, [{ name: 'pelican-bike.html', kind: 'file' }]);

    const read = await readFile(scratch, 'pelican-bike.html');
    assert.equal(read.ok, true);
    assert.equal(read.text, '<h1>ok</h1>\n');

    // Negative: the scratch root is the boundary, not the whole volume/home.
    for (const rel of ['..', path.join('..', 'outside.txt'), outside]) {
      const escapedRead = await readFile(scratch, rel);
      assert.equal(escapedRead.ok, false, `readFile(${rel}) 必须被拒绝`);
      assert.equal(escapedRead.message, 'Path is outside the workspace.');
      const escapedList = await listDir(scratch, rel);
      assert.equal(escapedList.ok, false, `listDir(${rel}) 必须被拒绝`);
      assert.equal(escapedList.message, 'Path is outside the workspace.');
    }
  } finally {
    setWorkspaceAuthority(null);
    if (previousConfig) require.cache[require.resolve('./config')] = previousConfig;
    else delete require.cache[require.resolve('./config')];
    clearDesktopDshHome();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(boot, { recursive: true, force: true });
  }
});

test('readFileMedia returns png bytes and rejects non-images and traversal', async () => {
  const cwd = makeTempDir();
  try {
    fs.writeFileSync(path.join(cwd, 'icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(cwd, 'note.ts'), 'export {}\n');
    const png = await readFileMedia(cwd, 'icon.png');
    assert.equal(png.ok, true);
    assert.equal(png.mime, 'image/png');
    assert.equal(typeof png.base64, 'string');
    const ts = await readFileMedia(cwd, 'note.ts');
    assert.equal(ts.ok, false);
    const escaped = await readFileMedia(cwd, path.join('..', 'icon.png'));
    assert.equal(escaped.ok, false);
    // Past the 1 MB text read limit an image still arrives whole: a prefix
    // would not decode, and the preview showed only the truncation notice.
    const large = Buffer.alloc(3 * 1024 * 1024, 7);
    fs.writeFileSync(path.join(cwd, 'large.png'), large);
    const big = await readFileMedia(cwd, 'large.png');
    assert.equal(big.truncated, false);
    assert.equal(Buffer.from(big.base64, 'base64').length, large.length);
  } finally {
    setWorkspaceAuthority(null);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('conditional saves preserve the exact external file and serialize competing writers', async () => {
  const cwd = makeTempDir();
  const target = path.join(cwd, 'note.txt');
  try {
    for (const bytes of [Buffer.from('else'), Buffer.from([0, 1, 2, 3]), Buffer.alloc(1048577, 97)]) {
      fs.writeFileSync(target, bytes);
      assert.equal((await writeFile(cwd, 'note.txt', 'draft', 'base')).code, 'FILE_CHANGED');
      assert.deepEqual(fs.readFileSync(target), bytes);
    }
    fs.unlinkSync(target);
    assert.equal((await writeFile(cwd, 'note.txt', 'draft', '')).ok, false);
    assert.equal(fs.existsSync(target), false);
    fs.writeFileSync(target, '');
    const results = await Promise.all(['left', 'right'].map(text => writeFile(cwd, 'note.txt', text, '')));
    assert.deepEqual(results.map(result => result.code || 'saved').sort(), ['FILE_CHANGED', 'saved']);
    assert.equal(fs.readFileSync(target, 'utf8'), results[0].ok ? 'left' : 'right');
    assert.deepEqual(fs.readdirSync(cwd), ['note.txt']);
  } finally {
    setWorkspaceAuthority(null);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('writeFile creates missing parent directories', async () => {
  const cwd = makeTempDir();
  try {
    const written = await writeFile(cwd, 'nested/new.txt', 'hi\n');
    assert.equal(written.ok, true);
    assert.equal(fs.readFileSync(path.join(cwd, 'nested', 'new.txt'), 'utf8'), 'hi\n');
  } finally {
    setWorkspaceAuthority(null);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('L-4: writeFile rejects every path with a .git segment, keeps .gitignore/.github writable', async () => {
  const cwd = makeTempDir();
  try {
    fs.mkdirSync(path.join(cwd, '.git'));
    fs.writeFileSync(path.join(cwd, '.git', 'config'), '[core]\n');
    const blocked = [
      '.git/config',
      '.git/hooks/pre-commit',
      'sub/.git/config', // nested repo
      '.GIT/config', // case-insensitive filesystems
      '.git\\hooks\\post-checkout', // windows separators
      'docs/../.git/config', // traversal into .git
      '.git', // gitlink file overwrite (worktrees/submodules)
    ];
    for (const rel of blocked) {
      const result = await writeFile(cwd, rel, 'pwned\n');
      assert.equal(result.ok, false, `${rel} 必须被拒绝`);
      assert.equal(result.message, 'Saving inside .git is not allowed.');
    }
    assert.equal(fs.readFileSync(path.join(cwd, '.git', 'config'), 'utf8'), '[core]\n', '.git/config 不得被改写');

    // 名称仅前缀相似的路径仍可保存（产品契约：普通 dotfile 正常编辑）。
    const gitignore = await writeFile(cwd, '.gitignore', 'dist/\n');
    assert.equal(gitignore.ok, true);
    const workflow = await writeFile(cwd, '.github/workflows/ci.yml', 'on: push\n');
    assert.equal(workflow.ok, true);
    const gitLikeName = await writeFile(cwd, 'src/git.txt', 'ok\n');
    assert.equal(gitLikeName.ok, true);
  } finally {
    setWorkspaceAuthority(null);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('L-4b: writeFile refuses a .git reachable only through an innocuous link', async (t) => {
  const cwd = makeTempDir();
  try {
    fs.mkdirSync(path.join(cwd, '.git', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.git', 'hooks', 'pre-commit'), 'SENTINEL-HOOK\n');
    fs.writeFileSync(path.join(cwd, '.git', 'config'), 'SENTINEL-CONFIG\n');

    // Cover both shapes independently: a directory link to the whole .git and
    // a file link one hop into it. Each case proves its own fixture was
    // created and resolves to the intended target before asserting, so a
    // failed fixture can never pass as a successful denial.
    let dirLinked = false;
    try {
      fs.symlinkSync(
        path.join(cwd, '.git'),
        path.join(cwd, 'notes'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      dirLinked = fs.realpathSync(path.join(cwd, 'notes')) === fs.realpathSync(path.join(cwd, '.git'));
    } catch { /* directory links unavailable on this host */ }
    let fileLinked = false;
    try {
      fs.symlinkSync(path.join(cwd, '.git', 'config'), path.join(cwd, 'config-link'));
      fileLinked = fs.realpathSync(path.join(cwd, 'config-link')) === fs.realpathSync(path.join(cwd, '.git', 'config'));
    } catch { /* file links unavailable on this host */ }
    if (!dirLinked && !fileLinked) {
      t.skip('directory and file links unavailable');
      return;
    }

    if (dirLinked) {
      for (const rel of [
        'notes/hooks/pre-commit',
        'notes/config',
        path.join('notes', '..', 'notes', 'hooks', 'pre-commit'),
      ]) {
        const result = await writeFile(cwd, rel, 'pwned\n');
        assert.equal(result.ok, false, `${rel} 必须被拒绝`);
      }
    }
    if (fileLinked) {
      const result = await writeFile(cwd, 'config-link', 'pwned\n');
      assert.equal(result.ok, false, 'config-link 必须被拒绝');
    }
    assert.equal(
      fs.readFileSync(path.join(cwd, '.git', 'hooks', 'pre-commit'), 'utf8'),
      'SENTINEL-HOOK\n',
      '.git/hooks/pre-commit 不得被改写',
    );
    assert.equal(
      fs.readFileSync(path.join(cwd, '.git', 'config'), 'utf8'),
      'SENTINEL-CONFIG\n',
      '.git/config 不得被改写',
    );
    // git metadata stays hidden from the listing too.
    const listed = await listDir(cwd, '');
    assert.equal(listed.ok, true);
    assert.equal(listed.entries.some((e) => e.name === '.git'), false);
  } finally {
    setWorkspaceAuthority(null);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('L-4c: a link swapped in during the async write window cannot redirect a save into .git', async (t) => {
  const cwd = makeTempDir();
  try {
    fs.mkdirSync(path.join(cwd, '.git', 'hooks'), { recursive: true });
    const sentinel = path.join(cwd, '.git', 'hooks', 'pre-commit');
    fs.writeFileSync(sentinel, 'SENTINEL-HOOK\n');
    fs.mkdirSync(path.join(cwd, 'victim'));

    // Deterministic interleaving at the privileged effect: by the time the
    // implementation calls mkdir it has already passed its containment check
    // and its stat, so swapping `victim` for a link to `.git` here lands
    // squarely inside the check-then-use window rather than racing it.
    const realMkdir = fs.promises.mkdir;
    let swapped = false;
    fs.promises.mkdir = async (...args) => {
      if (!swapped) {
        fs.rmdirSync(path.join(cwd, 'victim'));
        fs.symlinkSync(
          path.join(cwd, '.git'),
          path.join(cwd, 'victim'),
          process.platform === 'win32' ? 'junction' : 'dir',
        );
        // Only mark the swap done once the replacement link actually exists;
        // otherwise a throwing fixture would be reported as a passing denial.
        swapped = true;
      }
      return realMkdir(...args);
    };

    let result;
    try {
      result = await writeFile(cwd, path.join('victim', 'target.txt'), 'pwned\n');
    } finally {
      fs.promises.mkdir = realMkdir;
    }
    if (!swapped) {
      t.skip('directory links unavailable on this host');
      return;
    }

    assert.equal(
      fs.realpathSync(path.join(cwd, 'victim')),
      fs.realpathSync(path.join(cwd, '.git')),
      'fixture swap must land on .git',
    );
    assert.equal(result.ok, false, 'the save must fail closed after the swap');
    assert.equal(
      fs.readFileSync(sentinel, 'utf8'),
      'SENTINEL-HOOK\n',
      '.git 被经链接改写',
    );
    assert.equal(fs.existsSync(path.join(cwd, '.git', 'target.txt')), false);
  } finally {
    setWorkspaceAuthority(null);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('L-4d: writeFile refuses a dangling link instead of writing through it', async (t) => {
  const cwd = makeTempDir();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fs-dangling-'));
  try {
    const outsideTarget = path.join(outside, 'new-file.txt');
    const gitTarget = path.join(cwd, '.git', 'new-file.txt');
    fs.mkdirSync(path.join(cwd, '.git'), { recursive: true });

    const fixtures = [];
    try {
      fs.symlinkSync(outsideTarget, path.join(cwd, 'outside-link'));
      fixtures.push({ rel: 'outside-link', target: outsideTarget });
    } catch { /* file links unavailable on this host */ }

    if (fixtures.length === 0) {
      t.skip('file links unavailable on this host');
      return;
    }

    // Prove the fixture is a link whose destination really is missing.
    for (const fixture of fixtures) {
      assert.equal(fs.lstatSync(path.join(cwd, fixture.rel)).isSymbolicLink(), true);
      assert.equal(fs.existsSync(fixture.target), false, `${fixture.target} 必须不存在`);
    }

    for (const fixture of fixtures) {
      const result = await writeFile(cwd, fixture.rel, 'pwned\n');
      assert.equal(result.ok, false, `${fixture.rel} 必须被拒绝`);
      assert.equal(fs.existsSync(fixture.target), false, `${fixture.target} 不得被创建`);
    }
    assert.equal(fs.existsSync(gitTarget), false);

    // A genuinely missing file is still a valid creation target.
    const created = await writeFile(cwd, path.join('nested', 'brand-new.txt'), 'ok\n');
    assert.equal(created.ok, true);
    assert.equal(fs.readFileSync(path.join(cwd, 'nested', 'brand-new.txt'), 'utf8'), 'ok\n');
  } finally {
    setWorkspaceAuthority(null);
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('listDir hides gitignored names when git is available', async () => {
  const cwd = makeTempDir();
  try {
    fs.writeFileSync(path.join(cwd, '.gitignore'), 'secret.txt\n');
    fs.writeFileSync(path.join(cwd, 'secret.txt'), 'nope');
    fs.writeFileSync(path.join(cwd, 'keep.txt'), 'yes');
    fs.mkdirSync(path.join(cwd, '.git'));
    const listed = await listDir(cwd, '');
    assert.equal(listed.ok, true);
    const names = listed.entries.map((e) => e.name);
    assert.equal(names.includes('.git'), false);
    assert.equal(names.includes('keep.txt'), true);
    if (names.includes('secret.txt')) {
      // git missing: ignore-file skip is best-effort; .git still hidden
    } else {
      assert.equal(names.includes('secret.txt'), false);
    }
  } finally {
    setWorkspaceAuthority(null);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('listDir batch-classifies many entries, including names with spaces, in one pass', async () => {
  const cwd = makeTempDir();
  try {
    fs.writeFileSync(path.join(cwd, '.gitignore'), '*.log\nbuild dir/\n');
    fs.mkdirSync(path.join(cwd, 'build dir'));
    for (let index = 0; index < 30; index += 1) {
      fs.writeFileSync(path.join(cwd, `trace-${index}.log`), 'x');
      fs.writeFileSync(path.join(cwd, `src-${index}.ts`), 'x');
    }
    fs.writeFileSync(path.join(cwd, 'with space.ts'), 'x');
    const listed = await listDir(cwd, '');
    assert.equal(listed.ok, true);
    const names = listed.entries.map((e) => e.name);
    assert.equal(names.includes('with space.ts'), true);
    assert.equal(names.filter((name) => name.endsWith('.ts')).length, 31);
    if (!names.includes('trace-0.log')) {
      // git present: every ignored name is filtered by the single batch call.
      assert.equal(names.some((name) => name.endsWith('.log')), false);
      assert.equal(names.includes('build dir'), false);
    }
  } finally {
    setWorkspaceAuthority(null);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('writeFile replaces utf8 text and rejects traversal, directories, and oversized payloads', async () => {
  const cwd = makeTempDir();
  try {
    fs.writeFileSync(path.join(cwd, 'note.txt'), 'alpha\n');
    fs.mkdirSync(path.join(cwd, 'src'));
    const written = await writeFile(cwd, 'note.txt', 'beta\n');
    assert.equal(written.ok, true);
    assert.equal(fs.readFileSync(path.join(cwd, 'note.txt'), 'utf8'), 'beta\n');
    const escaped = await writeFile(cwd, path.join('..', 'note.txt'), 'nope\n');
    assert.equal(escaped.ok, false);
    const dir = await writeFile(cwd, 'src', 'nope\n');
    assert.equal(dir.ok, false);
    const huge = await writeFile(cwd, 'note.txt', 'x'.repeat(1024 * 1024 + 1));
    assert.equal(huge.ok, false);
    const missing = await writeFile(cwd, '', 'x');
    assert.equal(missing.ok, false);
    const notText = await writeFile(cwd, 'note.txt', 1);
    assert.equal(notText.ok, false);
  } finally {
    setWorkspaceAuthority(null);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('createFile, createDir, renamePath, and deleteToTrash enforce workspace confinement and .git protection', async () => {
  const cwd = makeTempDir();
  const trashed = [];
  setTrashItem(async (absPath) => {
    trashed.push(absPath);
    fs.rmSync(absPath, { recursive: true, force: true });
  });
  try {
    // createDir
    const mk = await createDir(cwd, 'src/utils');
    assert.equal(mk.ok, true);
    assert.equal(fs.statSync(path.join(cwd, 'src', 'utils')).isDirectory(), true);
    // Duplicate dir rejected
    const mkDup = await createDir(cwd, 'src/utils');
    assert.equal(mkDup.ok, false);
    // .git and traversal rejected
    assert.equal((await createDir(cwd, '.git/hooks')).ok, false);
    assert.equal((await createDir(cwd, '../escape')).ok, false);
    assert.equal((await createDir(cwd, 'bad\0name')).ok, false);

    // createFile
    const cf = await createFile(cwd, 'src/utils/helper.ts');
    assert.equal(cf.ok, true);
    assert.equal(fs.readFileSync(path.join(cwd, 'src', 'utils', 'helper.ts'), 'utf8'), '');
    // Duplicate file rejected
    const cfDup = await createFile(cwd, 'src/utils/helper.ts');
    assert.equal(cfDup.ok, false);
    // .git and traversal rejected
    assert.equal((await createFile(cwd, '.git/evil')).ok, false);
    assert.equal((await createFile(cwd, '../evil.ts')).ok, false);

    // renamePath
    const rn = await renamePath(cwd, 'src/utils/helper.ts', 'src/utils/format.ts');
    assert.equal(rn.ok, true);
    assert.equal(fs.existsSync(path.join(cwd, 'src', 'utils', 'helper.ts')), false);
    assert.equal(fs.existsSync(path.join(cwd, 'src', 'utils', 'format.ts')), true);
    // Rename collision rejected
    fs.writeFileSync(path.join(cwd, 'src', 'utils', 'other.ts'), 'x');
    assert.equal((await renamePath(cwd, 'src/utils/format.ts', 'src/utils/other.ts')).ok, false);
    // Rename into .git rejected
    assert.equal((await renamePath(cwd, 'src/utils/format.ts', '.git/format.ts')).ok, false);

    // deleteToTrash
    const del = await deleteToTrash(cwd, 'src/utils/format.ts');
    assert.equal(del.ok, true);
    assert.equal(trashed.length, 1);
    assert.equal(fs.existsSync(path.join(cwd, 'src', 'utils', 'format.ts')), false);
    // Reject workspace root and .git
    assert.equal((await deleteToTrash(cwd, '')).ok, false);
    assert.equal((await deleteToTrash(cwd, '.git')).ok, false);
    assert.equal((await deleteToTrash(cwd, '../outside')).ok, false);
  } finally {
    setTrashItem(null);
    setWorkspaceAuthority(null);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('searchContent searches with flags, skips binary/large/gitignored files, and caps at 500 matches', async () => {
  const cwd = makeTempDir();
  try {
    fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'src', 'app.ts'), 'const Token = 1;\nconst tokenName = 2;\nconst token = 3;\n');
    fs.writeFileSync(path.join(cwd, 'binary.dat'), Buffer.from([0x00, 0x01, 0x74, 0x6f, 0x6b, 0x65, 0x6e]));
    fs.writeFileSync(path.join(cwd, 'huge.txt'), `${'token '.repeat(200_000)}\n`);

    // Case-insensitive literal search (Node.js fallback path since no .git)
    const insensitive = await searchContent(cwd, { query: 'token' });
    assert.equal(insensitive.ok, true);
    assert.equal(insensitive.results.length, 1);
    assert.equal(insensitive.results[0].path, 'src/app.ts');
    assert.equal(insensitive.totalMatches, 3);

    // Case-sensitive search
    const sensitive = await searchContent(cwd, { query: 'Token', caseSensitive: true });
    assert.equal(sensitive.ok, true);
    assert.equal(sensitive.totalMatches, 1);
    assert.equal(sensitive.results[0].matches[0].line, 1);

    // Whole word search
    const word = await searchContent(cwd, { query: 'token', wholeWord: true });
    assert.equal(word.ok, true);
    assert.equal(word.totalMatches, 2); // Token + token, excludes tokenName

    // Regex search + invalid regex error
    const rx = await searchContent(cwd, { query: 'token\\w+', regex: true });
    assert.equal(rx.ok, true);
    assert.equal(rx.totalMatches, 1);
    const badRx = await searchContent(cwd, { query: '[unclosed', regex: true });
    assert.equal(badRx.ok, false);

    // Cap at 500 matches
    const manyLines = Array.from({ length: 600 }, (_, i) => `needle ${i}`).join('\n');
    fs.writeFileSync(path.join(cwd, 'src', 'many.txt'), manyLines);
    const capped = await searchContent(cwd, { query: 'needle' });
    assert.equal(capped.ok, true);
    assert.equal(capped.totalMatches, 500);
    assert.equal(capped.truncated, true);

    // Git repo fast path (`git grep`) + .gitignore filtering
    fs.writeFileSync(path.join(cwd, '.gitignore'), 'ignored.txt\n');
    fs.writeFileSync(path.join(cwd, 'ignored.txt'), 'token should be ignored\n');
    try {
      execFileSync('git', ['init', '-q'], { cwd });
      execFileSync('git', ['add', 'src/app.ts', '.gitignore'], { cwd });
      const gitRes = await searchContent(cwd, { query: 'token', wholeWord: true });
      assert.equal(gitRes.ok, true);
      assert.equal(gitRes.results.some((r) => r.path === 'src/app.ts'), true);
      assert.equal(gitRes.results.some((r) => r.path === 'ignored.txt'), false);
    } catch {
      // git unavailable on host
    }

    // cancelSearch returns ok
    assert.deepEqual(cancelSearch('nonexistent-id'), { ok: true });
  } finally {
    setWorkspaceAuthority(null);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('readFile, readFileMedia, and writeFile invoke workspace root authorization at most once per call', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fs-once-'));
  try {
    fs.writeFileSync(path.join(cwd, 'note.txt'), 'hello\n', 'utf8');
    // Minimal 1x1 PNG header bytes
    fs.writeFileSync(path.join(cwd, 'pixel.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
    let authCalls = 0;
    setWorkspaceAuthority(createWorkspaceAuthority({
      workspace: cwd,
      listRegisteredWorkspaces: () => {
        authCalls += 1;
        return [];
      },
    }));

    authCalls = 0;
    const readRes = await readFile(cwd, 'note.txt');
    assert.equal(readRes.ok, true);
    assert.equal(authCalls, 1, 'readFile should authorize workspace root at most once');

    authCalls = 0;
    const mediaRes = await readFileMedia(cwd, 'pixel.png');
    assert.equal(mediaRes.ok, true);
    assert.equal(authCalls, 1, 'readFileMedia should authorize workspace root at most once');

    authCalls = 0;
    const writeRes = await writeFile(cwd, 'note.txt', 'updated\n');
    assert.equal(writeRes.ok, true);
    assert.equal(authCalls, 1, 'writeFile should authorize workspace root at most once');
  } finally {
    setWorkspaceAuthority(null);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('listDir reuses validated canonical path for unwrapped authority and matches wrapped authority behavior', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fs-reuse-'));
  try {
    fs.mkdirSync(path.join(cwd, 'sub'));
    fs.writeFileSync(path.join(cwd, 'sub', 'a.txt'), 'a\n', 'utf8');
    const auth = createWorkspaceAuthority({ workspace: cwd });
    setWorkspaceAuthority(auth);

    const origRealpath = fs.realpathSync;
    let realpathCalls = 0;
    const countingRealpath = /** @type {typeof fs.realpathSync} */ (Object.assign(
      (p, ...args) => { realpathCalls += 1; return origRealpath(p, ...args); },
      { native: origRealpath.native },
    ));
    fs.realpathSync = countingRealpath;
    let unwrappedRoot;
    let unwrappedSub;
    let wrappedSub;
    let rootCalls;
    let subCalls;
    let wrappedSubCalls;
    try {
      realpathCalls = 0;
      unwrappedRoot = await listDir(cwd, '');
      rootCalls = realpathCalls;
      realpathCalls = 0;
      unwrappedSub = await listDir(cwd, 'sub');
      subCalls = realpathCalls;
      setWorkspaceAuthority({ ...auth, resolveInside: (b, rel) => auth.resolveInside(b, rel) });
      realpathCalls = 0;
      wrappedSub = await listDir(cwd, 'sub');
      wrappedSubCalls = realpathCalls;
    } finally {
      fs.realpathSync = origRealpath;
    }
    assert.equal(unwrappedRoot.ok, true);
    assert.equal(unwrappedSub.ok, true);
    assert.deepEqual(wrappedSub, unwrappedSub);
    assert.ok(rootCalls < subCalls, 'listing root should reuse base without re-canonicalizing target');
    assert.ok(subCalls < wrappedSubCalls, 'unwrapped listDir should skip redundant canonicalInside realpathSync calls');
  } finally {
    setWorkspaceAuthority(null);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('searchFiles matches paths, respects .gitignore, enforces bounds, and blocks .git/symlink escapes', async () => {
  const cwd = makeTempDir();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fs-search-outside-'));
  try {
    fs.mkdirSync(path.join(cwd, 'src', 'utils'), { recursive: true });
    fs.mkdirSync(path.join(cwd, '.git', 'hooks'), { recursive: true });
    fs.mkdirSync(path.join(cwd, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'src', 'app.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(cwd, 'src', 'utils', 'format.ts'), 'export const f = 1;\n');
    fs.writeFileSync(path.join(cwd, 'README.md'), '# docs\n');
    fs.writeFileSync(path.join(cwd, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\n');
    fs.writeFileSync(path.join(cwd, 'node_modules', 'pkg', 'index.ts'), 'export {};\n');
    fs.writeFileSync(path.join(cwd, '.gitignore'), 'ignored-dir/\nnode_modules/\n*.log\n');
    fs.mkdirSync(path.join(cwd, 'ignored-dir'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'ignored-dir', 'secret.ts'), 'export {};\n');
    fs.writeFileSync(path.join(cwd, 'debug.log'), 'log\n');
    fs.writeFileSync(path.join(outside, 'escape.ts'), 'export {};\n');

    try {
      execFileSync('git', ['init', '-q'], { cwd });
    } catch {
      // git unavailable on host
    }

    try {
      fs.symlinkSync(outside, path.join(cwd, 'outside-link'), process.platform === 'win32' ? 'junction' : 'dir');
      fs.symlinkSync(path.join(cwd, '.git'), path.join(cwd, 'git-link'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      // symlinks unavailable on host
    }

    // Subsequence match on path/filename, excluding .git, node_modules, .gitignore, and symlink escapes
    const basic = await searchFiles(cwd, { query: 'fmt' });
    assert.equal(basic.ok, true);
    assert.equal(basic.truncated, false);
    assert.deepEqual(basic.files, ['src/utils/format.ts']);

    const allTs = await searchFiles(cwd, { query: '.ts' });
    assert.equal(allTs.ok, true);
    const paths = allTs.files;
    assert.equal(paths.includes('src/app.ts'), true);
    assert.equal(paths.includes('src/utils/format.ts'), true);
    assert.equal(paths.some((p) => p.includes('ignored-dir')), false);
    assert.equal(paths.some((p) => p.includes('node_modules')), false);
    assert.equal(paths.some((p) => p.includes('outside-link')), false);
    assert.equal(paths.some((p) => p.includes('git-link')), false);

    const gitHook = await searchFiles(cwd, { query: 'pre-commit' });
    assert.equal(gitHook.ok, true);
    assert.equal(gitHook.files.length, 0);

    // maxFiles cap sets truncated = true
    const cappedFiles = await searchFiles(cwd, { query: '.ts', maxFiles: 1 });
    assert.equal(cappedFiles.ok, true);
    assert.equal(cappedFiles.files.length, 1);
    assert.equal(cappedFiles.truncated, true);

    // maxDirs cap sets truncated = true when remaining subdirectories cannot be visited
    const cappedDirs = await searchFiles(cwd, { query: '.ts', maxDirs: 1 });
    assert.equal(cappedDirs.ok, true);
    assert.equal(cappedDirs.truncated, true);

    // Empty query returns all visible non-ignored files up to bounds
    const empty = await searchFiles(cwd, { query: '   ' });
    assert.equal(empty.ok, true);
    assert.equal(empty.files.includes('src/app.ts'), true);
    assert.equal(empty.files.includes('README.md'), true);
    assert.equal(empty.files.some((p) => p.includes('ignored-dir')), false);
    assert.equal(empty.truncated, false);

    // Unauthorized workspace is rejected
    const denied = await searchFiles(outside, { query: 'escape' });
    assert.equal(denied.ok, false);
  } finally {
    setWorkspaceAuthority(null);
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('searchFiles pre-filters plain files before realpath/stat and enforces maxVisitedEntries on wide directories', async () => {
  const cwd = makeTempDir();
  try {
    for (let i = 0; i < 80; i += 1) {
      fs.writeFileSync(path.join(cwd, `noise-${String(i).padStart(2, '0')}.txt`), 'x\n');
    }
    fs.writeFileSync(path.join(cwd, 'target-needle.ts'), 'export const hit = true;\n');

    const origRealpath = fs.realpathSync;
    const origStat = fs.promises.stat;
    let realpathCalls = 0;
    let statCalls = 0;
    fs.realpathSync = /** @type {typeof fs.realpathSync} */ (Object.assign(
      (p, ...args) => { realpathCalls += 1; return origRealpath(p, ...args); },
      { native: origRealpath.native },
    ));
    fs.promises.stat = async (p, ...args) => {
      statCalls += 1;
      return origStat.call(fs.promises, p, ...args);
    };
    let matchRes;
    try {
      matchRes = await searchFiles(cwd, { query: 'target-needle' });
    } finally {
      fs.realpathSync = origRealpath;
      fs.promises.stat = origStat;
    }

    assert.equal(matchRes.ok, true);
    assert.equal(matchRes.truncated, false);
    assert.deepEqual(matchRes.files, ['target-needle.ts']);
    assert.ok(realpathCalls < 15, `expected unmatched plain files to skip realpathSync, got ${realpathCalls}`);
    assert.ok(statCalls < 15, `expected unmatched plain files to skip fs.promises.stat, got ${statCalls}`);

    // maxVisitedEntries truncates wide directory walks safely without scanning every entry
    const capped = await searchFiles(cwd, { query: 'zzz-never-matches', maxVisitedEntries: 10 });
    assert.equal(capped.ok, true);
    assert.deepEqual(capped.files, []);
    assert.equal(capped.truncated, true);
    assert.notEqual(capped.cancelled, true);
  } finally {
    setWorkspaceAuthority(null);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('searchFiles enforces timeoutMs and aborts fallback gitIgnoredSet with truncated: true', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fs-search-timeout-'));
  try {
    fs.writeFileSync(path.join(cwd, 'alpha.ts'), 'a\n');
    let receivedSignal = null;
    let aborted = false;
    const searcher = createWorkspaceSearcher({
      asCwd: () => cwd,
      authority: () => ({}),
      canonicalInside: async (_c, lexical) => lexical,
      entryRelativePath: (dir, name) => (dir ? `${dir}/${name}` : name),
      looksBinary: () => false,
      matchGitIgnoredInProcess: async () => ({ handled: false }),
      gitIgnoredSet: (_c, _relPaths, options) => new Promise((resolve) => {
        receivedSignal = options?.signal ?? null;
        if (options?.signal?.aborted) {
          aborted = true;
          resolve({ ignored: new Set(), gitMissing: true });
          return;
        }
        options?.signal?.addEventListener('abort', () => {
          aborted = true;
          resolve({ ignored: new Set(), gitMissing: true });
        }, { once: true });
      }),
    });

    const started = Date.now();
    const res = await searcher.searchFiles(cwd, { query: 'alpha', timeoutMs: 40 });
    const elapsed = Date.now() - started;

    assert.equal(res.ok, true);
    assert.equal(res.truncated, true);
    assert.notEqual(res.cancelled, true);
    assert.ok(receivedSignal !== null, 'fallback gitIgnoredSet must receive AbortSignal');
    assert.equal(aborted, true, 'timeout must abort in-flight gitIgnoredSet');
    assert.ok(elapsed < 2_000, `timed-out search should settle promptly, took ${elapsed}ms`);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('cancelSearch aborts in-flight fallback gitIgnoredSet during searchFiles', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fs-search-cancel-'));
  try {
    fs.writeFileSync(path.join(cwd, 'beta.ts'), 'b\n');
    let aborted = false;
    let notifyEntered = () => {};
    const entered = new Promise((resolve) => { notifyEntered = resolve; });

    const searcher = createWorkspaceSearcher({
      asCwd: () => cwd,
      authority: () => ({}),
      canonicalInside: async (_c, lexical) => lexical,
      entryRelativePath: (dir, name) => (dir ? `${dir}/${name}` : name),
      looksBinary: () => false,
      matchGitIgnoredInProcess: async () => ({ handled: false }),
      gitIgnoredSet: (_c, _relPaths, options) => new Promise((resolve) => {
        notifyEntered();
        if (options?.signal?.aborted) {
          aborted = true;
          resolve({ ignored: new Set(), gitMissing: true });
          return;
        }
        options?.signal?.addEventListener('abort', () => {
          aborted = true;
          resolve({ ignored: new Set(), gitMissing: true });
        }, { once: true });
      }),
    });

    const pending = searcher.searchFiles(cwd, { query: 'beta', searchId: 'cancel-fallback-1' });
    await entered;
    searcher.cancelSearch('cancel-fallback-1');
    const res = await pending;

    assert.equal(aborted, true, 'cancelSearch must abort fallback gitIgnoredSet signal');
    assert.equal(res.ok, true);
    assert.equal(res.cancelled, true);
    assert.equal(res.truncated, false);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('workspace-fs production authority reads/lists/writes bot home files while blocking _meta, bots.db, and traversal escapes', async (t) => {
  const { invalidateWorkspaceAuthorities } = require('./workspace-authority');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fs-bot-home-'));
  const boot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fs-bot-boot-'));
  const previousConfig = require.cache[require.resolve('./config')];
  t.after(() => {
    setWorkspaceAuthority(null);
    invalidateWorkspaceAuthorities();
    if (previousConfig) require.cache[require.resolve('./config')] = previousConfig;
    else delete require.cache[require.resolve('./config')];
    clearDesktopDshHome();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(boot, { recursive: true, force: true });
  });

  const botsDir = path.join(home, 'data', 'bots');
  const botHome = path.join(botsDir, 'bot');
  const otherBot = path.join(botsDir, 'other');
  const credsDir = path.join(botsDir, '_meta', 'bot-credentials');
  const whaleV1 = path.join(home, 'data', 'whale');
  for (const dir of [botHome, otherBot, credsDir, whaleV1]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(botsDir, 'bots.db'), 'db-bytes', 'utf8');
  fs.writeFileSync(path.join(botHome, 'bot.json'), JSON.stringify({ id: 'bot-1', name: '鱼鱼' }), 'utf8');
  fs.writeFileSync(path.join(botHome, 'pelican-bicycle.html'), '<html><body>pelican</body></html>\n', 'utf8');
  fs.writeFileSync(path.join(botHome, 'preview.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(path.join(otherBot, 'bot.json'), JSON.stringify({ id: 'bot-2', name: 'Other' }), 'utf8');
  fs.writeFileSync(path.join(otherBot, 'SOUL.md'), '# Secret\n', 'utf8');
  fs.writeFileSync(path.join(credsDir, 'bot-1.json'), '{"secret":"no"}', 'utf8');
  fs.writeFileSync(path.join(whaleV1, 'settings.json'), '{"legacy":true}', 'utf8');

  let hasSymlink = false;
  try {
    fs.symlinkSync(path.join(credsDir, 'bot-1.json'), path.join(botHome, 'leak.json'));
    hasSymlink = true;
  } catch (error) {
    if (error.code !== 'EPERM' && error.code !== 'ENOTSUP') throw error;
  }

  require.cache[require.resolve('./config')] = {
    id: require.resolve('./config'),
    filename: require.resolve('./config'),
    loaded: true,
    exports: { loadConfig: () => ({ workspace: boot }) },
  };
  setDesktopDshHome(home);
  invalidateWorkspaceAuthorities();
  setWorkspaceAuthority(null);

  const listed = await listDir(botHome, '');
  assert.equal(listed.ok, true);
  assert.ok(listed.entries.some((entry) => entry.name === 'pelican-bicycle.html' && entry.kind === 'file'));

  const read = await readFile(botHome, 'pelican-bicycle.html');
  assert.equal(read.ok, true);
  assert.equal(read.text, '<html><body>pelican</body></html>\n');

  const media = await readFileMedia(botHome, 'preview.png');
  assert.equal(media.ok, true);
  assert.equal(media.mime, 'image/png');

  const written = await writeFile(botHome, 'notes.md', '# Hello\n');
  assert.equal(written.ok, true);
  assert.equal(fs.readFileSync(path.join(botHome, 'notes.md'), 'utf8'), '# Hello\n');

  for (const rel of [
    '..',
    '../bots.db',
    '../_meta/bot-credentials/bot-1.json',
    '../other/SOUL.md',
    '../../whale/settings.json',
    path.join(credsDir, 'bot-1.json'),
    ...(hasSymlink ? ['leak.json'] : []),
  ]) {
    const escapedRead = await readFile(botHome, rel);
    assert.equal(escapedRead.ok, false, `readFile(${rel}) must be rejected`);
    assert.equal(escapedRead.message, 'Path is outside the workspace.');
    const escapedWrite = await writeFile(botHome, rel, 'pwned');
    assert.equal(escapedWrite.ok, false, `writeFile(${rel}) must be rejected`);
    assert.equal(escapedWrite.message, 'Path is outside the workspace.');
  }

  for (const forbiddenCwd of [botsDir, path.join(botsDir, '_meta'), credsDir, whaleV1]) {
    const blockedList = await listDir(forbiddenCwd, '');
    assert.equal(blockedList.ok, false, `listDir(${forbiddenCwd}) must be rejected`);
    assert.equal(blockedList.message, 'Path is outside the workspace.');
  }
});
