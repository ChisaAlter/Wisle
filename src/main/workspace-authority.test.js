const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  createWorkspaceAuthority,
  loadWorkspaceAuthority,
  readHarnessRegisteredWorkspacePaths,
  filterRegisteredWorkspaceRoots,
  isHighRiskWorkspaceRoot,
  workspaceRootRefusal,
  highRiskAnchorPaths,
  scratchWorkspacePath,
  hasGitDirSegment,
  resolveInsideAuthorizedBase,
} = require('./workspace-authority');
const { setDesktopDshHome, clearDesktopDshHome } = require('../shared/dsh-home');
const { prerequisiteSkip, requirePrerequisite } = require('../../scripts/lib/test-prerequisites.cjs');

function makeRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auth-'));
}

/** Production authority returns realpath, so macOS `/var` fixtures must compare against `/private/var`. */
function canonical(p) {
  return fs.realpathSync.native(path.resolve(p));
}

/** Best-effort directory link: junction on Windows (no privilege needed), dir symlink elsewhere. */
function makeDirLink(target, link) {
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(target, link, type);
}

/**
 * Probe host link capabilities once in a disposable temp directory so every
 * link test shares the same prerequisite decision and never leaks temp dirs.
 * @param {'dir' | 'file'} kind
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
function probeLinkCapability(kind) {
  const probe = makeRoot();
  try {
    if (kind === 'dir') {
      const target = path.join(probe, 'target-dir');
      fs.mkdirSync(target);
      makeDirLink(target, path.join(probe, 'link-dir'));
    } else {
      const target = path.join(probe, 'target.txt');
      fs.writeFileSync(target, 'probe\n');
      fs.symlinkSync(target, path.join(probe, 'link.txt'));
    }
    return { ok: true };
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : '';
    const message = error instanceof Error ? error.message : String(error);
    const label = kind === 'dir' ? 'directory links (junction/dir symlink)' : 'file symlinks';
    return { ok: false, reason: `${label} unavailable (${code || message})` };
  } finally {
    fs.rmSync(probe, { recursive: true, force: true });
  }
}

const DIR_LINKS = probeLinkCapability('dir');
const FILE_LINKS = probeLinkCapability('file');

function windowsShortPath(directory) {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:WHALE_TEST_DIRECTORY).ShortPath'], {
    env: { ...process.env, WHALE_TEST_DIRECTORY: directory }, encoding: 'utf8', windowsHide: true,
  }).trim();
}

test('resolveAuthorizedCwd accepts the root and its subdirectories', () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root, 'sub'));
    const authority = createWorkspaceAuthority({ workspace: root });
    assert.equal(authority.resolveAuthorizedCwd(root), canonical(root));
    assert.equal(authority.resolveAuthorizedCwd(path.join(root, 'sub')), path.join(canonical(root), 'sub'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Windows DOS directory names share authority with their actual long names', { skip: process.platform !== 'win32' }, (t) => {
  const root = process.env.ProgramFiles;
  const alias = windowsShortPath(root);
  if (alias.toLowerCase() === fs.realpathSync.native(root).toLowerCase()) {
    t.skip('the existing fixture directory has no DOS short name');
    return;
  }
  assert.equal(fs.realpathSync.native(alias), fs.realpathSync.native(root), 'the fixture is a real DOS name for the same directory');
  const canonicalRoot = fs.realpathSync(root);
  const authority = createWorkspaceAuthority({ workspace: root });
  assert.equal(authority.resolveAuthorizedCwd(alias), canonicalRoot);
  assert.deepEqual(createWorkspaceAuthority({ workspace: alias }).authorizedRoots(), [canonicalRoot]);
  assert.equal(authority.resolveInside(alias, 'new-file.txt'), path.join(canonicalRoot, 'new-file.txt'));
  assert.equal(authority.resolveAuthorizedCwd(path.dirname(alias)), null);
});

test('native cache locations do not replace logical workspace directory boundaries', () => {
  const root = makeRoot();
  const native = fs.realpathSync.native;
  const logicalRoot = native(root);
  const cache = path.join(path.dirname(logicalRoot), 'LocalCache', 'virtualized-directory');
  const spellings = new Set([path.resolve(root).toLowerCase(), logicalRoot.toLowerCase()]);
  let cacheChecks = 0;
  fs.realpathSync.native = (target, ...args) => {
    if (spellings.has(path.resolve(target).toLowerCase())) { cacheChecks++; return cache; }
    return native(target, ...args);
  };
  try {
    const authority = createWorkspaceAuthority({ workspace: root });
    assert.equal(authority.resolveAuthorizedCwd(root), logicalRoot);
    assert.deepEqual(authority.authorizedRoots(), [logicalRoot]);
    assert.equal(authority.resolveInside(root, 'new-file.txt'), path.join(logicalRoot, 'new-file.txt'));
    assert.equal(authority.resolveAuthorizedCwd(cache), null);
    assert.ok(cacheChecks > 0, 'native identity inspected the redirected directory without adopting its location');
  } finally {
    fs.realpathSync.native = native;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveAuthorizedCwd rejects paths outside, missing, and file targets', () => {
  const root = makeRoot();
  const outside = makeRoot();
  try {
    fs.writeFileSync(path.join(root, 'note.txt'), 'x');
    const authority = createWorkspaceAuthority({ workspace: root });
    assert.equal(authority.resolveAuthorizedCwd(outside), null);
    assert.equal(authority.resolveAuthorizedCwd(path.join(root, 'missing')), null);
    assert.equal(authority.resolveAuthorizedCwd(path.join(root, 'note.txt')), null);
    assert.equal(authority.resolveAuthorizedCwd(path.join(root, '..', path.basename(root), 'sub')), null);
    assert.equal(authority.resolveAuthorizedCwd(''), null);
    assert.equal(authority.resolveAuthorizedCwd(undefined), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('resolveInside refuses traversal and absolute targets', () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'x');
    const authority = createWorkspaceAuthority({ workspace: root });
    assert.equal(authority.resolveInside(root, 'src/a.ts'), path.join(canonical(root), 'src', 'a.ts'));
    assert.equal(authority.resolveInside(root, '..'), null);
    assert.equal(authority.resolveInside(root, path.join('..', 'outside.txt')), null);
    assert.equal(authority.resolveInside(root, path.resolve(os.tmpdir(), 'absolute.txt')), null);
    assert.equal(authority.resolveInside(root, ''), canonical(root));
    assert.equal(authority.resolveInside(path.join(root, '..'), 'x'), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveInside allows real names that merely begin with two dots', () => {
  // `path.relative` returns `..notes` for a legitimate child named `..notes`.
  // A bare `startsWith('..')` rejects it as traversal and also rejects deeper
  // variants such as `sub/..cache`. Only `..` and `../` are traversal.
  const root = makeRoot();
  try {
    fs.writeFileSync(path.join(root, '..notes'), 'note\n');
    fs.mkdirSync(path.join(root, 'sub'));
    fs.writeFileSync(path.join(root, 'sub', '..cache'), 'cache\n');
    fs.mkdirSync(path.join(root, '..dir'));
    fs.writeFileSync(path.join(root, '..dir', 'inner.txt'), 'inner\n');
    const authority = createWorkspaceAuthority({ workspace: root });

    assert.equal(authority.resolveInside(root, '..notes'), path.join(canonical(root), '..notes'));
    assert.equal(
      authority.resolveInside(root, path.join('sub', '..cache')),
      path.join(canonical(root), 'sub', '..cache'),
    );
    assert.equal(
      authority.resolveInside(root, path.join('..dir', 'inner.txt')),
      path.join(canonical(root), '..dir', 'inner.txt'),
    );

    // Real traversal is still refused.
    assert.equal(authority.resolveInside(root, '..'), null);
    assert.equal(authority.resolveInside(root, path.join('..', 'outside.txt')), null);
    assert.equal(authority.resolveInside(root, path.join('sub', '..', '..', 'outside.txt')), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveInside refuses .git by name and through an inside link', (t) => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root, '.git'));
    fs.writeFileSync(path.join(root, '.git', 'config'), 'secret');
    fs.writeFileSync(path.join(root, '.gitignore'), 'dist\n');
    const authority = createWorkspaceAuthority({ workspace: root });
    assert.equal(authority.resolveInside(root, '.git/config'), null);
    assert.equal(authority.resolveInside(root, '.GIT/config'), null);
    assert.equal(authority.resolveInside(root, '.gitignore'), path.join(canonical(root), '.gitignore'));

    if (!requirePrerequisite(t, DIR_LINKS)) return;
    const link = path.join(root, 'notes');
    makeDirLink(path.join(root, '.git'), link);
    assert.equal(authority.resolveInside(root, 'notes/config'), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveInside refuses a directory link that escapes the workspace', { skip: prerequisiteSkip(DIR_LINKS) }, (t) => {
  if (!requirePrerequisite(t, DIR_LINKS)) return;
  const root = makeRoot();
  const outside = makeRoot();
  try {
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'classified\n');
    makeDirLink(outside, path.join(root, 'escape'));
    const authority = createWorkspaceAuthority({ workspace: root });
    assert.equal(authority.resolveInside(root, path.join('escape', 'secret.txt')), null);
    assert.equal(authority.resolveInside(root, path.join('escape', 'missing.txt')), null);
    assert.equal(authority.resolveAuthorizedCwd(path.join(root, 'escape')), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('resolveInside refuses escaping, .git-targeted, and dangling file symlinks', { skip: FILE_LINKS.ok ? false : FILE_LINKS.reason }, async (t) => {
  // File symlinks on Windows require elevation/Developer Mode; keep this as an optional
  // host-policy fixture rather than failing WHALE_REQUIRE_TEST_PREREQS=1 (directory junctions
  // above already carry the mandatory cross-platform mutation gates).
  if (!FILE_LINKS.ok) {
    t.skip(FILE_LINKS.reason);
    return;
  }

  await t.test('refuses a file link that escapes the workspace', () => {
    const root = makeRoot();
    const outside = makeRoot();
    try {
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'classified\n');
      fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'steal.txt'));
      const authority = createWorkspaceAuthority({ workspace: root });
      assert.equal(authority.resolveInside(root, 'steal.txt'), null);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  await t.test('refuses .git/config reached through an innocuously named file link', () => {
    const root = makeRoot();
    try {
      fs.mkdirSync(path.join(root, '.git'), { recursive: true });
      fs.writeFileSync(path.join(root, '.git', 'config'), 'sentinel-config\n');
      fs.symlinkSync(path.join(root, '.git', 'config'), path.join(root, 'config-link'));
      const authority = createWorkspaceAuthority({ workspace: root });
      assert.equal(authority.resolveInside(root, 'config-link'), null);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await t.test('refuses a dangling file link instead of treating it as absent', () => {
    const root = makeRoot();
    const outside = makeRoot();
    try {
      fs.symlinkSync(path.join(outside, 'new-file.txt'), path.join(root, 'note-link'));
      const authority = createWorkspaceAuthority({ workspace: root });
      assert.equal(authority.resolveInside(root, 'note-link'), null);
      assert.equal(authority.resolveInside(root, path.join('note-link', 'child.txt')), null);
      assert.equal(
        authority.resolveInside(root, 'brand-new.txt'),
        path.join(canonical(root), 'brand-new.txt'),
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

test('resolveInside keeps directory links that stay inside the workspace', { skip: prerequisiteSkip(DIR_LINKS) }, (t) => {
  if (!requirePrerequisite(t, DIR_LINKS)) return;
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root, 'real'));
    fs.writeFileSync(path.join(root, 'real', 'a.ts'), 'x');
    makeDirLink(path.resolve(root, 'real'), path.join(root, 'link'));
    const authority = createWorkspaceAuthority({ workspace: root });
    assert.equal(
      authority.resolveInside(root, path.join('link', 'a.ts')),
      path.join(canonical(root), 'link', 'a.ts'),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveInside refuses .git reached through an innocuously named directory link', { skip: prerequisiteSkip(DIR_LINKS) }, (t) => {
  // The lexical `.git` guard is not enough: a link named `notes` that points at
  // the repository metadata carries no `.git` segment in the request, so a save
  // would land in `.git/hooks/…` and run on the next git invocation.
  if (!requirePrerequisite(t, DIR_LINKS)) return;
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root, '.git', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(root, '.git', 'hooks', 'pre-commit'), 'sentinel\n');
    fs.writeFileSync(path.join(root, '.git', 'config'), 'sentinel-config\n');
    makeDirLink(path.join(root, '.git'), path.join(root, 'notes'));
    const authority = createWorkspaceAuthority({ workspace: root });
    assert.equal(authority.resolveInside(root, path.join('notes', 'hooks', 'pre-commit')), null);
    assert.equal(authority.resolveInside(root, path.join('notes', 'config')), null);
    assert.equal(authority.resolveInside(root, 'notes'), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveInside refuses .git spelled with mixed case and separators', () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root, '.git', 'hooks'), { recursive: true });
    const authority = createWorkspaceAuthority({ workspace: root });
    for (const rel of ['.git', '.GIT', '.Git/hooks/pre-commit', 'sub/.git/config', '.git\\config']) {
      assert.equal(authority.resolveInside(root, rel), null, `${rel} 必须被拒绝`);
    }
    // Ordinary names that merely start with `.git` keep working.
    fs.writeFileSync(path.join(root, '.gitignore'), 'dist/\n');
    assert.notEqual(authority.resolveInside(root, '.gitignore'), null);
    assert.notEqual(authority.resolveInside(root, path.join('src', 'git.txt')), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveAuthorizedCwd refuses a cwd anchored inside .git', (t) => {
  // The `.git` rule must be anchored to the trusted root, not to whichever
  // base the caller picked. Otherwise `writeFile(<root>/.git, 'hooks/x')`
  // produces a relative path with no `.git` segment and the metadata
  // directory becomes writable again.
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root, '.git', 'hooks'), { recursive: true });
    const authority = createWorkspaceAuthority({ workspace: root });

    assert.equal(authority.resolveAuthorizedCwd(path.join(root, '.git')), null);
    assert.equal(authority.resolveAuthorizedCwd(path.join(root, '.git', 'hooks')), null);
    assert.equal(authority.resolveInside(path.join(root, '.git'), 'x'), null);

    // Ordinary nested project cwds keep working.
    fs.mkdirSync(path.join(root, 'src', 'nested'), { recursive: true });
    assert.equal(
      authority.resolveAuthorizedCwd(path.join(root, 'src', 'nested')),
      path.join(canonical(root), 'src', 'nested'),
    );

    // An innocuously named alias must not launder the metadata directory.
    if (!requirePrerequisite(t, DIR_LINKS)) return;
    makeDirLink(path.join(root, '.git'), path.join(root, 'notes'));
    assert.equal(authority.resolveAuthorizedCwd(path.join(root, 'notes')), null);
    assert.equal(authority.resolveInside(path.join(root, 'notes'), 'config'), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveAuthorizedCwd refuses .git even when .git itself is configured or registered as a root', () => {
  // When `.git` itself is a root, `path.relative(root, real)` has no `.git`
  // segment; only `hasGitMetadataTarget(real)` blocks it on every platform.
  const root = makeRoot();
  try {
    const gitDir = path.join(root, '.git');
    const hooksDir = path.join(gitDir, 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });

    const directRoot = createWorkspaceAuthority({ workspace: gitDir });
    assert.equal(directRoot.resolveAuthorizedCwd(gitDir), null);
    assert.equal(directRoot.resolveAuthorizedCwd(hooksDir), null);
    assert.equal(directRoot.resolveInside(gitDir, 'hooks/x'), null);

    const extraRoot = createWorkspaceAuthority({ workspace: root, extraWorkspaces: [gitDir] });
    assert.equal(extraRoot.resolveAuthorizedCwd(gitDir), null);
    assert.equal(extraRoot.resolveAuthorizedCwd(hooksDir), null);
    assert.equal(extraRoot.resolveInside(gitDir, 'hooks/x'), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Windows DOS 8.3 short name for .git is refused as cwd and base', { skip: process.platform !== 'win32' }, (t) => {
  const root = makeRoot();
  try {
    const gitDir = path.join(root, '.git');
    fs.mkdirSync(path.join(gitDir, 'hooks'), { recursive: true });
    const shortGit = windowsShortPath(gitDir);
    if (!shortGit || hasGitDirSegment(shortGit)) {
      t.skip('临时卷未启用 Windows 8.3 短名（ShortPath 仍包含 .git），跳过可选短名夹具');
      return;
    }
    assert.equal(fs.realpathSync.native(shortGit), fs.realpathSync.native(gitDir), 'short path targets the real .git directory');

    const authority = createWorkspaceAuthority({ workspace: root });
    assert.equal(authority.resolveAuthorizedCwd(shortGit), null);
    assert.equal(authority.resolveInside(shortGit, 'hooks/x'), null);

    const shortRootAuthority = createWorkspaceAuthority({ workspace: shortGit });
    assert.equal(shortRootAuthority.resolveAuthorizedCwd(shortGit), null);
    assert.equal(shortRootAuthority.resolveInside(shortGit, 'hooks/x'), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveInside refuses a dangling directory link instead of treating it as absent', { skip: prerequisiteSkip(DIR_LINKS) }, (t) => {
  // realpath also fails for a link whose destination does not exist. Folding
  // that failure into "path not created yet" would hand a later write a path
  // that still follows the link. On Windows a junction to a missing directory
  // exercises this without requiring symlink elevation.
  if (!requirePrerequisite(t, DIR_LINKS)) return;
  const root = makeRoot();
  const outside = makeRoot();
  try {
    const gone = path.join(root, 'gone');
    makeDirLink(path.join(outside, 'missing-dir'), gone);
    assert.equal(fs.lstatSync(gone).isSymbolicLink(), true);

    const authority = createWorkspaceAuthority({ workspace: root });
    assert.equal(authority.resolveInside(root, 'gone'), null);
    assert.equal(authority.resolveInside(root, path.join('gone', 'new.txt')), null);

    // A genuinely missing name stays a valid creation target.
    assert.equal(
      authority.resolveInside(root, 'brand-new.txt'),
      path.join(canonical(root), 'brand-new.txt'),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('resolveAuthorizedCwd accepts a workspace configured through a directory link', { skip: prerequisiteSkip(DIR_LINKS) }, (t) => {
  // Regression for macOS CI: roots used to be kept lexical while candidates
  // were realpath'd, so a /var -> /private/var prefix (or any linked root)
  // made every temp-dir workspace resolve to null.
  if (!requirePrerequisite(t, DIR_LINKS)) return;
  const root = makeRoot();
  const link = path.join(os.tmpdir(), `dsh-auth-root-link-${process.pid}-${Date.now()}`);
  try {
    fs.mkdirSync(path.join(root, 'sub'));
    makeDirLink(root, link);
    const authority = createWorkspaceAuthority({ workspace: link });
    assert.equal(authority.resolveAuthorizedCwd(link), fs.realpathSync.native(root));
    assert.equal(
      authority.resolveAuthorizedCwd(path.join(root, 'sub')),
      fs.realpathSync.native(path.join(root, 'sub')),
    );
  } finally {
    fs.rmSync(link, { force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('empty workspace yields a null root that disables everything', () => {
  const authority = createWorkspaceAuthority({ workspace: '' });
  assert.equal(authority.authorizedRoot(), null);
  assert.equal(authority.resolveAuthorizedCwd(os.tmpdir()), null);
  assert.equal(authority.resolveInside(os.tmpdir(), 'x'), null);
});

test('PTY authority can include the Host-owned no-workspace scratch cwd', () => {
  const home = makeRoot();
  const boot = makeRoot();
  const previousConfig = require.cache[require.resolve('./config')];
  try {
    const scratch = scratchWorkspacePath(home);
    fs.mkdirSync(scratch);
    require.cache[require.resolve('./config')] = {
      id: require.resolve('./config'),
      filename: require.resolve('./config'),
      loaded: true,
      exports: { loadConfig: () => ({ workspace: boot }) },
    };
    setDesktopDshHome(home);

    const ptyAuthority = loadWorkspaceAuthority({ allowScratchCwd: true });
    assert.equal(ptyAuthority.resolveAuthorizedCwd(scratch), canonical(scratch));
    const strictAuthority = loadWorkspaceAuthority();
    assert.equal(strictAuthority.resolveAuthorizedCwd(scratch), null);
  } finally {
    if (previousConfig) require.cache[require.resolve('./config')] = previousConfig;
    else delete require.cache[require.resolve('./config')];
    clearDesktopDshHome();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(boot, { recursive: true, force: true });
  }
});

test('resolveAuthorizedCwd accepts a second authorized root and rejects an outsider', () => {
  const boot = makeRoot();
  const extra = makeRoot();
  const outsider = makeRoot();
  try {
    fs.mkdirSync(path.join(extra, 'src'));
    const authority = createWorkspaceAuthority({
      workspace: boot,
      extraWorkspaces: [extra],
    });
    assert.equal(authority.resolveAuthorizedCwd(boot), canonical(boot));
    assert.equal(authority.resolveAuthorizedCwd(extra), canonical(extra));
    assert.equal(
      authority.resolveAuthorizedCwd(path.join(extra, 'src')),
      path.join(canonical(extra), 'src'),
    );
    assert.equal(authority.resolveAuthorizedCwd(outsider), null);
    assert.equal(authority.resolveInside(extra, 'src'), path.join(canonical(extra), 'src'));
    assert.equal(authority.resolveInside(extra, '..'), null);
    assert.equal(authority.resolveInside(outsider, 'src'), null);
    assert.deepEqual(authority.authorizedRoots(), [canonical(boot), canonical(extra)]);
  } finally {
    fs.rmSync(boot, { recursive: true, force: true });
    fs.rmSync(extra, { recursive: true, force: true });
    fs.rmSync(outsider, { recursive: true, force: true });
  }
});

test('listRegisteredWorkspaces is consulted on every resolve', () => {
  const boot = makeRoot();
  const extra = makeRoot();
  try {
    const listed = [];
    const authority = createWorkspaceAuthority({
      workspace: boot,
      listRegisteredWorkspaces: () => listed,
    });
    assert.equal(authority.resolveAuthorizedCwd(extra), null);
    listed.push(extra);
    assert.equal(authority.resolveAuthorizedCwd(extra), canonical(extra));
  } finally {
    fs.rmSync(boot, { recursive: true, force: true });
    fs.rmSync(extra, { recursive: true, force: true });
  }
});

test('resolveAuthorizedCwd accepts trailing separators and Windows drive-letter case', () => {
  const root = makeRoot();
  try {
    const authority = createWorkspaceAuthority({ workspace: root });
    const withSep = `${root}${path.sep}`;
    assert.equal(authority.resolveAuthorizedCwd(withSep), canonical(withSep));
    if (process.platform === 'win32' && /^[A-Za-z]:/.test(root)) {
      const flipped = root[0] === root[0].toUpperCase()
        ? root[0].toLowerCase() + root.slice(1)
        : root[0].toUpperCase() + root.slice(1);
      assert.notEqual(authority.resolveAuthorizedCwd(flipped), null);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readHarnessRegisteredWorkspacePaths reads workspace.json and ignores junk', () => {
  const home = makeRoot();
  const boot = makeRoot();
  const registered = makeRoot();
  const outsider = makeRoot();
  try {
    assert.deepEqual(readHarnessRegisteredWorkspacePaths(home), []);
    fs.mkdirSync(path.join(home, 'storages'));
    fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), '{not json', 'utf8');
    assert.deepEqual(readHarnessRegisteredWorkspacePaths(home), []);
    fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), `${JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, workspaceIds: ['ws-1'] },
      tables: {
        workspaces: {
          'ws-1': { path: registered, title: '测试' },
          'ws-2': { title: 'missing-path' },
          'ws-3': null,
        },
      },
    }, null, 2)}\n`, 'utf8');
    assert.deepEqual(readHarnessRegisteredWorkspacePaths(home), [registered]);
    const authority = createWorkspaceAuthority({
      workspace: boot,
      listRegisteredWorkspaces: () => readHarnessRegisteredWorkspacePaths(home),
    });
    assert.equal(authority.resolveAuthorizedCwd(registered), canonical(registered));
    assert.equal(authority.resolveAuthorizedCwd(outsider), null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(boot, { recursive: true, force: true });
    fs.rmSync(registered, { recursive: true, force: true });
    fs.rmSync(outsider, { recursive: true, force: true });
  }
});

test('loadWorkspaceAuthority authorizes a harness-registered workspace outside the boot folder', () => {
  const home = makeRoot();
  const boot = makeRoot();
  const sibling = makeRoot();
  const nested = path.join(boot, 'nested');
  fs.mkdirSync(nested);
  const previousConfig = require.cache[require.resolve('./config')];
  try {
    fs.mkdirSync(path.join(home, 'storages'));
    fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), `${JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      tables: {
        workspaces: {
          'ws-sibling': { path: sibling },
          'ws-nested': { path: nested },
        },
      },
    })}\n`, 'utf8');
    require.cache[require.resolve('./config')] = {
      id: require.resolve('./config'),
      filename: require.resolve('./config'),
      loaded: true,
      exports: { loadConfig: () => ({ workspace: boot }) },
    };
    setDesktopDshHome(home);
    const authority = loadWorkspaceAuthority();
    assert.equal(authority.resolveAuthorizedCwd(sibling), canonical(sibling));
    assert.equal(authority.resolveAuthorizedCwd(nested), canonical(nested));
    assert.equal(authority.resolveAuthorizedCwd(boot), canonical(boot));
  } finally {
    if (previousConfig) require.cache[require.resolve('./config')] = previousConfig;
    else delete require.cache[require.resolve('./config')];
    clearDesktopDshHome();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(boot, { recursive: true, force: true });
    fs.rmSync(sibling, { recursive: true, force: true });
  }
});

test('isHighRiskWorkspaceRoot rejects anchors and their ancestors, keeps ordinary projects', () => {
  const base = makeRoot();
  try {
    const anchorParent = path.join(base, 'users', 'me');
    const anchor = path.join(anchorParent, 'AppData');
    const project = path.join(anchorParent, 'Documents', 'proj');
    fs.mkdirSync(anchor, { recursive: true });
    fs.mkdirSync(project, { recursive: true });
    const anchors = [fs.realpathSync.native(anchor)];
    assert.equal(isHighRiskWorkspaceRoot(fs.realpathSync.native(anchor), anchors), true);
    assert.equal(isHighRiskWorkspaceRoot(fs.realpathSync.native(anchorParent), anchors), true);
    assert.equal(isHighRiskWorkspaceRoot(fs.realpathSync.native(project), anchors), false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('filterRegisteredWorkspaceRoots drops the user home and the desktop dsh-home root', () => {
  const home = makeRoot();
  const userData = path.join(home, 'userData');
  const dshHome = path.join(userData, 'dsh-home');
  const sibling = makeRoot();
  fs.mkdirSync(dshHome, { recursive: true });
  try {
    setDesktopDshHome(dshHome);
    const kept = filterRegisteredWorkspaceRoots([
      os.homedir(),
      dshHome,
      userData,
      sibling,
      '',
      42,
    ]);
    assert.deepEqual(kept, [sibling]);
    assert.ok(highRiskAnchorPaths().includes(fs.realpathSync.native(os.homedir())));
  } finally {
    clearDesktopDshHome();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(sibling, { recursive: true, force: true });
  }
});

test('loadWorkspaceAuthority ignores a registered user-home or dsh-home trust root', () => {
  const base = makeRoot();
  const home = path.join(base, 'dsh-home');
  const boot = makeRoot();
  const sibling = makeRoot();
  fs.mkdirSync(home, { recursive: true });
  const previousConfig = require.cache[require.resolve('./config')];
  try {
    fs.mkdirSync(path.join(home, 'storages'));
    fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), `${JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      tables: {
        workspaces: {
          'ws-home': { path: os.homedir() },
          'ws-dsh-home': { path: home },
          'ws-user-data': { path: base },
          'ws-sibling': { path: sibling },
        },
      },
    })}\n`, 'utf8');
    require.cache[require.resolve('./config')] = {
      id: require.resolve('./config'),
      filename: require.resolve('./config'),
      loaded: true,
      exports: { loadConfig: () => ({ workspace: boot }) },
    };
    setDesktopDshHome(home);
    const authority = loadWorkspaceAuthority();
    assert.equal(authority.resolveAuthorizedCwd(os.homedir()), null);
    assert.equal(authority.resolveAuthorizedCwd(home), null);
    assert.equal(authority.resolveAuthorizedCwd(base), null);
    assert.equal(authority.resolveAuthorizedCwd(sibling), canonical(sibling));
  } finally {
    if (previousConfig) require.cache[require.resolve('./config')] = previousConfig;
    else delete require.cache[require.resolve('./config')];
    clearDesktopDshHome();
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(boot, { recursive: true, force: true });
    fs.rmSync(sibling, { recursive: true, force: true });
  }
});

test('loadWorkspaceAuthority ignores a registered filesystem root', () => {
  const home = makeRoot();
  const boot = makeRoot();
  const sibling = makeRoot();
  const outsider = makeRoot();
  const volumeRoot = path.parse(process.cwd()).root;
  const previousConfig = require.cache[require.resolve('./config')];
  try {
    fs.mkdirSync(path.join(home, 'storages'));
    fs.writeFileSync(path.join(home, 'storages', 'workspace.json'), `${JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      tables: {
        workspaces: {
          'ws-volume': { path: volumeRoot },
          'ws-sibling': { path: sibling },
        },
      },
    })}\n`, 'utf8');
    require.cache[require.resolve('./config')] = {
      id: require.resolve('./config'),
      filename: require.resolve('./config'),
      loaded: true,
      exports: { loadConfig: () => ({ workspace: boot }) },
    };
    setDesktopDshHome(home);
    const authority = loadWorkspaceAuthority();
    assert.equal(authority.resolveAuthorizedCwd(volumeRoot), null);
    assert.equal(authority.resolveAuthorizedCwd(outsider), null);
    assert.equal(authority.resolveAuthorizedCwd(sibling), canonical(sibling));
  } finally {
    if (previousConfig) require.cache[require.resolve('./config')] = previousConfig;
    else delete require.cache[require.resolve('./config')];
    clearDesktopDshHome();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(boot, { recursive: true, force: true });
    fs.rmSync(sibling, { recursive: true, force: true });
    fs.rmSync(outsider, { recursive: true, force: true });
  }
});

test('loadWorkspaceAuthority authorizes v2 project.json workspaces and task worktrees while retaining legacy fallback', () => {
  const home = makeRoot();
  const boot = makeRoot();
  const v2Workspace = makeRoot();
  const legacyWorkspace = makeRoot();
  const outsider = makeRoot();
  const previousConfig = require.cache[require.resolve('./config')];
  try {
    const v2Worktree = path.join(home, 'project-worktrees', 'proj-v2', 'task-1');
    fs.mkdirSync(v2Worktree, { recursive: true });
    fs.mkdirSync(path.join(home, 'projects', 'proj-v2'), { recursive: true });
    fs.writeFileSync(path.join(home, 'projects', 'proj-v2', 'project.json'), JSON.stringify({
      id: 'proj-v2',
      name: 'V2 Project',
      workspace: v2Workspace,
      tasks: [
        { id: 'task-1', title: 'Valid worktree', worktreePath: v2Worktree },
        { id: 'task-2', title: 'Untrusted outside path', worktreePath: outsider },
      ],
    }), 'utf8');

    const legacyReal = canonical(legacyWorkspace);
    fs.mkdirSync(path.join(home, 'storages', 'whale_project_local', 'projects'), { recursive: true });
    fs.writeFileSync(path.join(home, 'storages', 'whale_project_local', 'projects', 'proj-v1.json'), JSON.stringify({
      version: 1,
      record: {
        id: 'proj-v1',
        lifecycle: 'ready',
        canonicalWorkingDirectory: legacyReal,
        directoryIdentity: process.platform === 'win32' ? legacyReal.toLowerCase() : legacyReal,
      },
    }), 'utf8');

    require.cache[require.resolve('./config')] = {
      id: require.resolve('./config'),
      filename: require.resolve('./config'),
      loaded: true,
      exports: { loadConfig: () => ({ workspace: boot }) },
    };
    setDesktopDshHome(home);
    const authority = loadWorkspaceAuthority();
    assert.equal(authority.resolveAuthorizedCwd(v2Workspace), canonical(v2Workspace));
    assert.equal(authority.resolveAuthorizedCwd(v2Worktree), canonical(v2Worktree));
    assert.equal(authority.resolveAuthorizedCwd(legacyWorkspace), canonical(legacyWorkspace));
    assert.equal(authority.resolveAuthorizedCwd(outsider), null, 'arbitrary task.worktreePath outside project-worktrees must not gain authority');
  } finally {
    if (previousConfig) require.cache[require.resolve('./config')] = previousConfig;
    else delete require.cache[require.resolve('./config')];
    clearDesktopDshHome();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(boot, { recursive: true, force: true });
    fs.rmSync(v2Workspace, { recursive: true, force: true });
    fs.rmSync(legacyWorkspace, { recursive: true, force: true });
    fs.rmSync(outsider, { recursive: true, force: true });
  }
});

test('createCachedWorkspaceAuthority invalidates on revision or epoch and never caches loadConfig errors', () => {
  const wsA = makeRoot();
  const wsB = makeRoot();
  const configPath = require.resolve('./config');
  const prevConfig = require.cache[configPath];
  const authPath = require.resolve('./workspace-authority');
  const prevAuth = require.cache[authPath];

  let revision = 1;
  let workspace = wsA;
  let failLoad = true;
  let loadCalls = 0;

  require.cache[configPath] = {
    id: configPath,
    filename: configPath,
    loaded: true,
    exports: {
      configRevision: () => revision,
      loadConfig: () => {
        loadCalls++;
        if (failLoad) throw new Error('transient config read error');
        return { workspace };
      },
    },
  };
  delete require.cache[authPath];
  try {
    const { createCachedWorkspaceAuthority, invalidateWorkspaceAuthorities } = require('./workspace-authority');
    const cached = createCachedWorkspaceAuthority();

    assert.deepEqual(cached.get().authorizedRoots(), [], 'transient loadConfig error returns empty authority');
    assert.equal(loadCalls, 1);

    failLoad = false;
    assert.deepEqual(cached.get().authorizedRoots(), [canonical(wsA)], 'transient error was not cached');
    assert.equal(loadCalls, 2);

    assert.deepEqual(cached.get().authorizedRoots(), [canonical(wsA)], 'second call within same epoch and revision hits cache');
    assert.equal(loadCalls, 2);

    workspace = wsB;
    revision = 2;
    assert.deepEqual(cached.get().authorizedRoots(), [canonical(wsB)], 'config revision bump invalidates cache');
    assert.equal(loadCalls, 3);

    invalidateWorkspaceAuthorities();
    assert.deepEqual(cached.get().authorizedRoots(), [canonical(wsB)], 'explicit invalidation forces rebuild');
    assert.equal(loadCalls, 4);
  } finally {
    if (prevConfig) require.cache[configPath] = prevConfig;
    else delete require.cache[configPath];
    if (prevAuth) require.cache[authPath] = prevAuth;
    else delete require.cache[authPath];
    fs.rmSync(wsA, { recursive: true, force: true });
    fs.rmSync(wsB, { recursive: true, force: true });
  }
});

test('highRiskAnchorPaths does not negative-cache absent sensitive anchors created later', () => {
  const base = makeRoot();
  const xdgConfig = path.join(base, 'xdg-config-later');
  const prevXdg = process.env.XDG_CONFIG_HOME;
  try {
    process.env.XDG_CONFIG_HOME = xdgConfig;
    assert.equal(workspaceRootRefusal(base), '');
    assert.equal(isHighRiskWorkspaceRoot(canonical(base)), false);

    fs.mkdirSync(xdgConfig, { recursive: true });
    assert.equal(isHighRiskWorkspaceRoot(canonical(xdgConfig)), true);
    assert.equal(isHighRiskWorkspaceRoot(canonical(base)), true);
    assert.equal(workspaceRootRefusal(xdgConfig), 'system-data');
    assert.equal(workspaceRootRefusal(base), 'system-data');
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('root snapshot cache hits on repeated calls with O(1) root validation and parses each v2 project.json once on cold scan', () => {
  const base = makeRoot();
  const home = path.join(base, 'dsh-home');
  const boot = path.join(base, 'boot');
  fs.mkdirSync(path.join(home, 'storages'), { recursive: true });
  fs.mkdirSync(path.join(home, 'projects'), { recursive: true });
  fs.mkdirSync(path.join(home, 'project-worktrees'), { recursive: true });
  fs.mkdirSync(boot, { recursive: true });

  const projectCount = 5;
  let sampleWorktree = boot;
  for (let i = 0; i < projectCount; i += 1) {
    const pid = `proj-${i}`;
    const wsDir = path.join(base, `ws-${i}`);
    fs.mkdirSync(wsDir, { recursive: true });
    const tasks = [];
    for (let t = 0; t < 2; t += 1) {
      const tid = `task-${t}`;
      const wtDir = path.join(home, 'project-worktrees', pid, tid);
      fs.mkdirSync(wtDir, { recursive: true });
      tasks.push({ id: tid, worktreePath: wtDir });
      if (i === projectCount - 1 && t === 1) sampleWorktree = wtDir;
    }
    fs.mkdirSync(path.join(home, 'projects', pid), { recursive: true });
    fs.writeFileSync(path.join(home, 'projects', pid, 'project.json'), JSON.stringify({
      id: pid,
      workspace: wsDir,
      tasks,
    }), 'utf8');
  }

  const configPath = require.resolve('./config');
  const prevConfig = require.cache[configPath];
  const origReadFileSync = fs.readFileSync;
  const origReaddirSync = fs.readdirSync;
  const origStatSync = fs.statSync;
  try {
    require.cache[configPath] = {
      id: configPath,
      filename: configPath,
      loaded: true,
      exports: { configRevision: () => 1, loadConfig: () => ({ workspace: boot }) },
    };
    setDesktopDshHome(home);
    const { createCachedWorkspaceAuthority, invalidateWorkspaceAuthorities } = require('./workspace-authority');
    invalidateWorkspaceAuthorities();
    const cached = createCachedWorkspaceAuthority();

    let projectJsonReads = 0;
    let readdirCalls = 0;
    let statCalls = 0;
    fs.readFileSync = (filePath, ...rest) => {
      if (String(filePath).endsWith(`${path.sep}project.json`)) projectJsonReads += 1;
      return origReadFileSync(filePath, ...rest);
    };
    fs.readdirSync = (...args) => {
      readdirCalls += 1;
      return origReaddirSync(...args);
    };
    fs.statSync = (...args) => {
      statCalls += 1;
      return origStatSync(...args);
    };

    // Cold scan: each v2 project.json is read once, not twice.
    assert.equal(cached.get().resolveAuthorizedCwd(sampleWorktree), canonical(sampleWorktree));
    assert.equal(projectJsonReads, projectCount);

    // Warm hit: zero project.json reads, zero readdirSync, <= 5 statSync for root validation.
    projectJsonReads = 0;
    readdirCalls = 0;
    statCalls = 0;
    const roots = cached.get().authorizedRoots();
    assert.ok(roots.includes(canonical(sampleWorktree)));
    assert.equal(projectJsonReads, 0);
    assert.equal(readdirCalls, 0);
    assert.ok(statCalls <= 5, `expected <= 5 statSync calls for warm root validation, got ${statCalls}`);

    projectJsonReads = 0;
    readdirCalls = 0;
    assert.equal(cached.get().resolveAuthorizedCwd(sampleWorktree), canonical(sampleWorktree));
    assert.equal(projectJsonReads, 0);
    assert.equal(readdirCalls, 0);
  } finally {
    fs.readFileSync = origReadFileSync;
    fs.readdirSync = origReaddirSync;
    fs.statSync = origStatSync;
    if (prevConfig) require.cache[configPath] = prevConfig;
    else delete require.cache[configPath];
    clearDesktopDshHome();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('root snapshot cache invalidates on invalidateWorkspaceAuthorities, configRevision bump, workspace.json changes, and TTL expiry', () => {
  const base = makeRoot();
  const home = path.join(base, 'dsh-home');
  const boot = path.join(base, 'boot');
  const ws1 = path.join(base, 'ws-1');
  const ws2 = path.join(base, 'ws-2');
  fs.mkdirSync(path.join(home, 'storages'), { recursive: true });
  fs.mkdirSync(boot, { recursive: true });
  fs.mkdirSync(ws1, { recursive: true });
  fs.mkdirSync(ws2, { recursive: true });

  const wsFile = path.join(home, 'storages', 'workspace.json');
  const writeWsRegistry = (entries) => {
    const tmp = `${wsFile}.tmp-${Math.random().toString(36).slice(2)}`;
    fs.writeFileSync(tmp, JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      tables: { workspaces: entries },
    }), 'utf8');
    fs.renameSync(tmp, wsFile);
  };
  writeWsRegistry({ 'ws-1': { path: ws1 } });

  const configPath = require.resolve('./config');
  const prevConfig = require.cache[configPath];
  const origReadFileSync = fs.readFileSync;
  const origDateNow = Date.now;
  let revision = 1;
  let now = 1_700_000_000_000;
  try {
    Date.now = () => now;
    require.cache[configPath] = {
      id: configPath,
      filename: configPath,
      loaded: true,
      exports: { configRevision: () => revision, loadConfig: () => ({ workspace: boot }) },
    };
    setDesktopDshHome(home);
    const { createCachedWorkspaceAuthority, invalidateWorkspaceAuthorities } = require('./workspace-authority');
    invalidateWorkspaceAuthorities();
    const cached = createCachedWorkspaceAuthority();

    let wsReads = 0;
    fs.readFileSync = (filePath, ...rest) => {
      if (String(filePath) === wsFile) wsReads += 1;
      return origReadFileSync(filePath, ...rest);
    };

    // Cold read
    assert.equal(cached.get().resolveAuthorizedCwd(ws1), canonical(ws1));
    assert.equal(wsReads, 1);

    // Warm hit
    assert.equal(cached.get().resolveAuthorizedCwd(ws1), canonical(ws1));
    assert.equal(wsReads, 1);

    // Explicit invalidation
    invalidateWorkspaceAuthorities();
    assert.equal(cached.get().resolveAuthorizedCwd(ws1), canonical(ws1));
    assert.equal(wsReads, 2);

    // configRevision bump
    revision = 2;
    assert.equal(cached.get().resolveAuthorizedCwd(ws1), canonical(ws1));
    assert.equal(wsReads, 3);

    // workspace.json change detected via stat stamp
    writeWsRegistry({ 'ws-1': { path: ws1 }, 'ws-2': { path: ws2 } });
    assert.ok(cached.get().authorizedRoots().includes(canonical(ws2)));
    assert.equal(wsReads, 4);

    // TTL expiry forces refresh even without stamp change
    now += 2_500;
    assert.equal(cached.get().resolveAuthorizedCwd(ws2), canonical(ws2));
    assert.equal(wsReads, 5);
  } finally {
    Date.now = origDateNow;
    fs.readFileSync = origReadFileSync;
    if (prevConfig) require.cache[configPath] = prevConfig;
    else delete require.cache[configPath];
    clearDesktopDshHome();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('resolveAuthorizedCwd refreshes automatically on miss for a newly added v2 task worktree', () => {
  const base = makeRoot();
  const home = path.join(base, 'dsh-home');
  const boot = path.join(base, 'boot');
  const wsDir = path.join(base, 'ws');
  const wt1 = path.join(home, 'project-worktrees', 'proj-v2', 'task-1');
  const wt2 = path.join(home, 'project-worktrees', 'proj-v2', 'task-2');
  const projDir = path.join(home, 'projects', 'proj-v2');
  fs.mkdirSync(boot, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(wt1, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, 'project.json'), JSON.stringify({
    id: 'proj-v2',
    workspace: wsDir,
    tasks: [{ id: 'task-1', worktreePath: wt1 }],
  }), 'utf8');

  const configPath = require.resolve('./config');
  const prevConfig = require.cache[configPath];
  const origReadFileSync = fs.readFileSync;
  try {
    require.cache[configPath] = {
      id: configPath,
      filename: configPath,
      loaded: true,
      exports: { configRevision: () => 1, loadConfig: () => ({ workspace: boot }) },
    };
    setDesktopDshHome(home);
    const { createCachedWorkspaceAuthority, invalidateWorkspaceAuthorities } = require('./workspace-authority');
    invalidateWorkspaceAuthorities();
    const cached = createCachedWorkspaceAuthority();

    // Warm snapshot with only task-1 present.
    assert.equal(cached.get().resolveAuthorizedCwd(wt1), canonical(wt1));

    // Add task-2 worktree and update existing project.json without touching top-level projects/ or project-worktrees/.
    fs.mkdirSync(wt2, { recursive: true });
    fs.writeFileSync(path.join(projDir, 'project.json'), JSON.stringify({
      id: 'proj-v2',
      workspace: wsDir,
      tasks: [
        { id: 'task-1', worktreePath: wt1 },
        { id: 'task-2', worktreePath: wt2 },
      ],
    }), 'utf8');

    // First check against wt2 misses cached snapshot and triggers one synchronous refresh.
    assert.equal(cached.get().resolveAuthorizedCwd(wt2), canonical(wt2));

    // Subsequent check hits the refreshed snapshot with zero project.json reads.
    let projectJsonReads = 0;
    fs.readFileSync = (filePath, ...rest) => {
      if (String(filePath).endsWith(`${path.sep}project.json`)) projectJsonReads += 1;
      return origReadFileSync(filePath, ...rest);
    };
    assert.equal(cached.get().resolveAuthorizedCwd(wt2), canonical(wt2));
    assert.equal(projectJsonReads, 0);
  } finally {
    fs.readFileSync = origReadFileSync;
    if (prevConfig) require.cache[configPath] = prevConfig;
    else delete require.cache[configPath];
    clearDesktopDshHome();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('resolveInsideAuthorizedBase enforces traversal, symlink escape, dangling link, and .git checks', () => {
  const root = makeRoot();
  const outside = makeRoot();
  try {
    const base = canonical(root);
    fs.mkdirSync(path.join(root, '.git', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(root, 'safe.txt'), 'ok', 'utf8');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret', 'utf8');
    makeDirLink(outside, path.join(root, 'escape-dir'));
    makeDirLink(path.join(root, '.git'), path.join(root, 'git-link'));
    try {
      fs.symlinkSync(path.join(outside, 'missing.txt'), path.join(root, 'dangling.txt'));
    } catch { /* Windows without symlink privilege skips dangling check */ }

    assert.equal(resolveInsideAuthorizedBase(base, 'safe.txt'), path.join(base, 'safe.txt'));
    assert.equal(resolveInsideAuthorizedBase(base, '../outside.txt'), null);
    assert.equal(resolveInsideAuthorizedBase(base, '.git/hooks/pre-commit'), null);
    assert.equal(resolveInsideAuthorizedBase(base, 'escape-dir/secret.txt'), null);
    assert.equal(resolveInsideAuthorizedBase(base, 'git-link/hooks/pre-commit'), null);
    if (fs.existsSync(path.join(root, 'dangling.txt')) || (() => { try { fs.lstatSync(path.join(root, 'dangling.txt')); return true; } catch { return false; } })()) {
      assert.equal(resolveInsideAuthorizedBase(base, 'dangling.txt'), null);
    }
    assert.equal(resolveInsideAuthorizedBase('', 'safe.txt'), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('production authority reads project.json once, caches roots, and avoids stale allow/deny on create/delete', (t) => {
  const { invalidateWorkspaceAuthorities } = require('./workspace-authority');
  const home = makeRoot();
  const boot = makeRoot();
  const ws1 = makeRoot();
  const ws2 = makeRoot();
  const previousConfig = require.cache[require.resolve('./config')];
  const origReadFileSync = fs.readFileSync;
  let projectJsonReads = 0;

  t.after(() => {
    fs.readFileSync = origReadFileSync;
    invalidateWorkspaceAuthorities();
    if (previousConfig) require.cache[require.resolve('./config')] = previousConfig;
    else delete require.cache[require.resolve('./config')];
    clearDesktopDshHome();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(boot, { recursive: true, force: true });
    fs.rmSync(ws1, { recursive: true, force: true });
    fs.rmSync(ws2, { recursive: true, force: true });
  });

  const wt1 = path.join(home, 'project-worktrees', 'proj-1', 'task-1');
  const wt2 = path.join(home, 'project-worktrees', 'proj-1', 'task-2');
  fs.mkdirSync(wt1, { recursive: true });
  fs.mkdirSync(path.join(home, 'projects', 'proj-1'), { recursive: true });
  const projFile = path.join(home, 'projects', 'proj-1', 'project.json');
  fs.writeFileSync(projFile, JSON.stringify({
    id: 'proj-1',
    workspace: ws1,
    tasks: [{ id: 'task-1', worktreePath: wt1 }],
  }), 'utf8');

  require.cache[require.resolve('./config')] = {
    id: require.resolve('./config'),
    filename: require.resolve('./config'),
    loaded: true,
    exports: { loadConfig: () => ({ workspace: boot }) },
  };
  setDesktopDshHome(home);
  invalidateWorkspaceAuthorities();

  fs.readFileSync = (file, ...args) => {
    if (typeof file === 'string' && path.basename(file) === 'project.json') {
      projectJsonReads += 1;
    }
    return origReadFileSync.call(fs, file, ...args);
  };

  const authority = loadWorkspaceAuthority();
  assert.equal(authority.resolveAuthorizedCwd(ws1), canonical(ws1));
  assert.equal(projectJsonReads, 1, 'single-pass scan must read each project.json only once');

  // Repeated resolves within TTL hit the registered-roots cache (0 extra project.json reads).
  assert.equal(authority.resolveAuthorizedCwd(wt1), canonical(wt1));
  assert.equal(authority.resolveAuthorizedCwd(ws1), canonical(ws1));
  assert.equal(projectJsonReads, 1, 'subsequent hits within TTL must reuse cached roots');

  // Newly added worktree in the same project gains authority immediately via miss-refresh (0ms no-false-deny).
  fs.mkdirSync(wt2, { recursive: true });
  fs.writeFileSync(projFile, JSON.stringify({
    id: 'proj-1',
    workspace: ws1,
    tasks: [
      { id: 'task-1', worktreePath: wt1 },
      { id: 'task-2', worktreePath: wt2 },
    ],
  }), 'utf8');
  assert.equal(authority.resolveAuthorizedCwd(wt2), canonical(wt2));

  // Creating a new project directory invalidates immediately via directory fingerprint.
  fs.mkdirSync(path.join(home, 'projects', 'proj-2'), { recursive: true });
  fs.writeFileSync(path.join(home, 'projects', 'proj-2', 'project.json'), JSON.stringify({
    id: 'proj-2',
    workspace: ws2,
    tasks: [],
  }), 'utf8');
  assert.equal(authority.resolveAuthorizedCwd(ws2), canonical(ws2));

  // Deleting proj-2 and calling invalidateWorkspaceAuthorities immediately revokes authority (no stale allow).
  fs.rmSync(path.join(home, 'projects', 'proj-2'), { recursive: true, force: true });
  invalidateWorkspaceAuthorities();
  assert.equal(authority.resolveAuthorizedCwd(ws2), null);
});

test('registeredRootsFingerprint invalidates immediately on same-size atomic workspace.json replacement', (t) => {
  const { atomicWriteFileSync } = require('../shared/fs-safe');
  const { invalidateWorkspaceAuthorities } = require('./workspace-authority');
  const home = makeRoot();
  const boot = makeRoot();
  const parent = makeRoot();
  const wsA = path.join(parent, 'ws-a');
  const wsB = path.join(parent, 'ws-b');
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });
  const previousConfig = require.cache[require.resolve('./config')];

  t.after(() => {
    invalidateWorkspaceAuthorities();
    if (previousConfig) require.cache[require.resolve('./config')] = previousConfig;
    else delete require.cache[require.resolve('./config')];
    clearDesktopDshHome();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(boot, { recursive: true, force: true });
    fs.rmSync(parent, { recursive: true, force: true });
  });

  const wsFile = path.join(home, 'storages', 'workspace.json');
  fs.mkdirSync(path.dirname(wsFile), { recursive: true });
  const writeStore = (targetPath) => atomicWriteFileSync(wsFile, JSON.stringify({
    unit: { name: 'workspace' },
    tables: { workspaces: { w1: { path: targetPath } } },
  }), 'utf8');

  require.cache[require.resolve('./config')] = {
    id: require.resolve('./config'),
    filename: require.resolve('./config'),
    loaded: true,
    exports: { loadConfig: () => ({ workspace: boot }) },
  };
  setDesktopDshHome(home);
  invalidateWorkspaceAuthorities();

  writeStore(wsA);
  const authority = loadWorkspaceAuthority();
  assert.equal(authority.resolveAuthorizedCwd(wsA), canonical(wsA));

  // Atomically replace workspace.json with identical byte length inside the same TTL window.
  writeStore(wsB);
  assert.equal(authority.resolveAuthorizedCwd(wsA), null, 'revoked root must not remain allowed via stale mtimeMs/size fingerprint');
  assert.equal(authority.resolveAuthorizedCwd(wsB), canonical(wsB));
});

test('allowBotHomes authorizes verified bot homes and worker worktrees while isolating _meta, bots.db, v1 whale, and symlinks', (t) => {
  const { invalidateWorkspaceAuthorities } = require('./workspace-authority');
  const home = makeRoot();
  const boot = makeRoot();
  const outside = makeRoot();
  const previousConfig = require.cache[require.resolve('./config')];

  t.after(() => {
    invalidateWorkspaceAuthorities();
    if (previousConfig) require.cache[require.resolve('./config')] = previousConfig;
    else delete require.cache[require.resolve('./config')];
    clearDesktopDshHome();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(boot, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  const botsDir = path.join(home, 'data', 'bots');
  const botHome = path.join(botsDir, 'bot');
  const botSubdir = path.join(botHome, 'reports');
  const otherBot = path.join(botsDir, 'other-bot');
  const strayDir = path.join(botsDir, 'stray-folder');
  const badManifestDir = path.join(botsDir, 'bad-manifest');
  const metaDir = path.join(botsDir, '_meta');
  const credsDir = path.join(metaDir, 'bot-credentials');
  const worktreesDir = path.join(metaDir, 'worktrees');
  const validWt = path.join(worktreesDir, 'disp-abc123');
  const invalidWtDirGit = path.join(worktreesDir, 'disp-dir-git');
  const invalidWtNoGit = path.join(worktreesDir, 'disp-no-git');
  const whaleV1 = path.join(home, 'data', 'whale');

  for (const dir of [botSubdir, otherBot, strayDir, badManifestDir, credsDir, validWt, path.join(invalidWtDirGit, '.git'), invalidWtNoGit, whaleV1]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(botsDir, 'bots.db'), 'sqlite-placeholder', 'utf8');
  fs.writeFileSync(path.join(botHome, 'bot.json'), JSON.stringify({ id: 'bot-yuyu', name: '鱼鱼' }), 'utf8');
  fs.writeFileSync(path.join(botHome, 'pelican-bicycle.html'), '<svg/>', 'utf8');
  fs.writeFileSync(path.join(otherBot, 'bot.json'), JSON.stringify({ id: 'bot-other', name: 'Other' }), 'utf8');
  fs.writeFileSync(path.join(otherBot, 'SOUL.md'), '# Other\n', 'utf8');
  fs.writeFileSync(path.join(badManifestDir, 'bot.json'), JSON.stringify({ id: '', name: 'Broken' }), 'utf8');
  // Even a spoofed bot.json inside _meta or data/whale must never authorize those directories.
  fs.writeFileSync(path.join(metaDir, 'bot.json'), JSON.stringify({ id: 'spoof', name: 'Spoof' }), 'utf8');
  fs.writeFileSync(path.join(credsDir, 'bot-yuyu.json'), '{"token":"secret"}', 'utf8');
  fs.writeFileSync(path.join(whaleV1, 'bot.json'), JSON.stringify({ id: 'v1', name: 'V1' }), 'utf8');
  fs.writeFileSync(path.join(validWt, '.git'), 'gitdir: /tmp/repo/.git/worktrees/disp-abc123\n', 'utf8');
  fs.writeFileSync(path.join(validWt, 'index.html'), '<h1>wt</h1>', 'utf8');
  fs.writeFileSync(path.join(outside, 'bot.json'), JSON.stringify({ id: 'outside', name: 'Outside' }), 'utf8');
  fs.writeFileSync(path.join(outside, '.git'), 'gitdir: /tmp/repo/.git/worktrees/outside\n', 'utf8');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'top-secret', 'utf8');

  let linkedBotDir = null;
  let linkedWtDir = null;
  let escapeLink = null;
  let spoofManifestDir = null;
  if (DIR_LINKS.ok) {
    linkedBotDir = path.join(botsDir, 'linked-bot');
    makeDirLink(outside, linkedBotDir);
    linkedWtDir = path.join(worktreesDir, 'disp-linked');
    makeDirLink(outside, linkedWtDir);
    escapeLink = path.join(botHome, 'escape-meta');
    makeDirLink(metaDir, escapeLink);
  }
  if (FILE_LINKS.ok) {
    spoofManifestDir = path.join(botsDir, 'spoof-manifest');
    fs.mkdirSync(spoofManifestDir, { recursive: true });
    fs.symlinkSync(path.join(outside, 'bot.json'), path.join(spoofManifestDir, 'bot.json'));
  }

  require.cache[require.resolve('./config')] = {
    id: require.resolve('./config'),
    filename: require.resolve('./config'),
    loaded: true,
    exports: { loadConfig: () => ({ workspace: boot }) },
  };
  setDesktopDshHome(home);
  invalidateWorkspaceAuthorities();

  // Strict default authority (used by cloud/handoff) must keep bot homes and worktrees unexposed.
  const strict = loadWorkspaceAuthority();
  assert.equal(strict.resolveAuthorizedCwd(botHome), null);
  assert.equal(strict.resolveAuthorizedCwd(validWt), null);

  // Desktop authority with allowBotHomes authorizes verified bot homes and worker worktrees.
  const botAuth = loadWorkspaceAuthority({ allowBotHomes: true });
  assert.equal(botAuth.resolveAuthorizedCwd(botHome), canonical(botHome));
  assert.equal(botAuth.resolveAuthorizedCwd(botSubdir), canonical(botSubdir));
  assert.equal(botAuth.resolveInside(botHome, 'pelican-bicycle.html'), path.join(canonical(botHome), 'pelican-bicycle.html'));
  assert.equal(botAuth.resolveAuthorizedCwd(validWt), canonical(validWt));
  assert.equal(botAuth.resolveInside(validWt, 'index.html'), path.join(canonical(validWt), 'index.html'));
  assert.equal(botAuth.resolveInside(validWt, '.git'), null, '.git metadata inside worktree stays refused');

  // Sensitive roots, parent dirs, invalid folders, and v1 whale remain strictly refused.
  for (const forbidden of [
    home,
    path.join(home, 'data'),
    botsDir,
    metaDir,
    credsDir,
    worktreesDir,
    strayDir,
    badManifestDir,
    invalidWtDirGit,
    invalidWtNoGit,
    whaleV1,
    outside,
    ...(linkedBotDir ? [linkedBotDir] : []),
    ...(linkedWtDir ? [linkedWtDir] : []),
    ...(spoofManifestDir ? [spoofManifestDir] : []),
  ]) {
    assert.equal(botAuth.resolveAuthorizedCwd(forbidden), null, `must refuse cwd ${forbidden}`);
  }

  // Traversal and cross-bot / _meta / bots.db escapes from botHome or worktree are refused.
  for (const rel of [
    '..',
    '../bots.db',
    '../_meta/bot-credentials/bot-yuyu.json',
    '../other-bot/SOUL.md',
    '../../whale/bot.json',
    path.join(outside, 'secret.txt'),
    ...(escapeLink ? ['escape-meta/bot-credentials/bot-yuyu.json'] : []),
  ]) {
    assert.equal(botAuth.resolveInside(botHome, rel), null, `must refuse botHome escape ${rel}`);
  }
  assert.equal(botAuth.resolveInside(validWt, '../../bot-credentials/bot-yuyu.json'), null);

  // Newly created bot home gains authority immediately; deleting it revokes authority immediately.
  const newBot = path.join(botsDir, 'fresh-bot');
  fs.mkdirSync(newBot, { recursive: true });
  fs.writeFileSync(path.join(newBot, 'bot.json'), JSON.stringify({ id: 'bot-fresh', name: 'Fresh' }), 'utf8');
  assert.equal(botAuth.resolveAuthorizedCwd(newBot), canonical(newBot));
  fs.rmSync(newBot, { recursive: true, force: true });
  assert.equal(botAuth.resolveAuthorizedCwd(newBot), null);
});

test('workspace-authority blocks case-insensitive .env*, .kube, .ssh, .aws, .gnupg (including via symlinks) while keeping safe .env templates', (t) => {
  const { identityKey } = require('./workspace-authority');
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root, '.kube'), { recursive: true });
    fs.mkdirSync(path.join(root, 'sub', '.ssh'), { recursive: true });
    fs.writeFileSync(path.join(root, '.env'), 'SECRET=1\n', 'utf8');
    fs.writeFileSync(path.join(root, '.env.local'), 'SECRET=2\n', 'utf8');
    fs.writeFileSync(path.join(root, '.env.example'), 'SAFE=1\n', 'utf8');
    fs.writeFileSync(path.join(root, '.env.defaults'), 'SAFE=2\n', 'utf8');
    fs.writeFileSync(path.join(root, '.kube', 'config'), 'kube\n', 'utf8');

    const authority = createWorkspaceAuthority({ workspace: root });
    for (const blocked of ['.env', '.ENV', '.Env.local', 'sub/.ENV.PRODUCTION', '.kube/config', '.KUBE/config', 'sub/.ssh/id_rsa', '.aws/credentials', '.gnupg/secring.gpg']) {
      assert.equal(authority.resolveInside(root, blocked), null, `must block ${blocked}`);
      assert.equal(resolveInsideAuthorizedBase(canonical(root), blocked), null, `base helper must block ${blocked}`);
    }
    assert.equal(authority.resolveAuthorizedCwd(path.join(root, '.kube')), null);
    assert.equal(authority.resolveAuthorizedCwd(path.join(root, 'sub', '.ssh')), null);

    // Safe templates remain accessible.
    assert.equal(authority.resolveInside(root, '.env.example'), path.join(canonical(root), '.env.example'));
    assert.equal(authority.resolveInside(root, '.env.defaults'), path.join(canonical(root), '.env.defaults'));

    // Win32 identityKey normalization check.
    assert.equal(identityKey('\\\\?\\C:\\Users\\Alice\\Proj\\', 'win32'), 'c:\\users\\alice\\proj');
    assert.equal(identityKey('\\\\?\\UNC\\Srv\\Share\\Dir\\', 'win32'), '\\\\srv\\share\\dir');

    if (!FILE_LINKS.ok) {
      t.skip(FILE_LINKS.reason);
      return;
    }
    fs.symlinkSync(path.join(root, '.env'), path.join(root, 'innocent.txt'));
    assert.equal(authority.resolveInside(root, 'innocent.txt'), null, 'symlink targeting .env must be refused');
    fs.symlinkSync(path.join(root, '.kube', 'config'), path.join(root, 'cluster.yaml'));
    assert.equal(authority.resolveInside(root, 'cluster.yaml'), null, 'symlink targeting .kube/config must be refused');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
