// Git state for the in-memory mobile QA daemon. Each reset gets a fresh tree.
const ok = (value) => ({ ok: true, value });

export function gitFixture() {
  return {
    gitListing: { entries: [{ path: 'mobile/web/app.js', xy: ' M' }, { path: 'assets/logo.png', xy: '??' }] },
    git: {
      isRepo: true,
      refName: 'main',
      hasWorkingTreeChanges: true,
      hasUpstream: true,
      aheadCount: 1,
      behindCount: 0,
      isDefaultRef: true,
      hasPrimaryRemote: true,
      pr: null,
      branches: [
        { name: 'main', isCurrent: true, isRemote: false },
        { name: 'feat', isCurrent: false, isRemote: false },
      ],
    },
  };
}

function workingDiff(gitListing, baseRef) {
  if (baseRef === 'missing') return ok(null);
  return ok({
    files: [
      {
        path: 'mobile/web/app.js', status: 'modified',
        hunks: [{ header: '@@ -10,3 +10,4 @@', lines: [
          { kind: 'context', text: 'const before = 1;' },
          { kind: 'del', text: 'legacyCall();' },
          { kind: 'add', text: 'phase2Call();' },
          { kind: 'add', text: 'phase2Extra();' },
        ] }],
      },
      { path: 'assets/logo.png', status: 'added', hunks: [] },
    ].filter(file => baseRef || gitListing.entries.some(entry => entry.path === file.path)),
    ...(baseRef ? { baseRef } : {}),
  });
}

export function handleGitRpc({ git, gitListing }, action, cwd, payload = {}) {
  if (action === 'git-status' || action === 'git-fetch-status') return ok({ ...git, cwd });
  if (action === 'git-branch-list') return ok({ ok: true, branches: git.branches });
  if (action === 'git-init') {
    git.isRepo = true;
    git.refName = 'main';
    return ok({ ok: true });
  }
  if (action === 'git-create-branch') {
    for (const branch of git.branches) branch.isCurrent = false;
    git.branches.push({ name: payload.name, isCurrent: true, isRemote: false });
    git.refName = payload.name;
    return ok({ ok: true });
  }
  if (action === 'git-switch-branch') {
    git.refName = payload.ref;
    return ok({ ok: true });
  }
  if (action === 'git-commit') {
    const remaining = ({ path }) => !payload.filePaths.includes(path);
    gitListing.entries = gitListing.entries.filter(remaining);
    if (gitListing.review) gitListing.review.files = gitListing.review.files.filter(remaining);
    git.hasWorkingTreeChanges = gitListing.entries.length > 0;
    git.aheadCount += 1;
    return ok({ ok: true });
  }
  if (action === 'git-push') {
    git.aheadCount = 0;
    return ok({ ok: true });
  }
  if (action === 'git-pull') {
    git.behindCount = 0;
    return ok({ ok: true });
  }
  if (action === 'git-create-change-request') return ok({ ok: true, url: 'https://example.com/pr/1' });
  if (action === 'git-publish') {
    git.hasPrimaryRemote = true;
    git.hasUpstream = true;
    return ok({ ok: true });
  }
  if (action === 'git-pull-request') return ok(git.pr);
  if (action === 'git-status-entries') return ok(gitListing);
  if (action === 'git-diff') return workingDiff(gitListing, payload.options?.baseRef);
  throw new Error(`unsupported git action ${action}`);
}
