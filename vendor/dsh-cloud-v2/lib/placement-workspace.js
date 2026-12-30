import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readdir, realpath, rename, rm, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { check, hash, readRawWorkspace, readRegularFile, readVerifiedWorkspace, readWorkspace } from './placement-files.js';

const execFileAsync = promisify(execFile);
const GIT_SAFE_ARGS = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.symlinks=false',
  '-c', 'protocol.file.allow=never',
];
const SENSITIVE_ENV_PATTERNS = [
  /^WISLE_.*(?:TOKEN|SECRET|KEY|AUTH|COOKIE)/i,
  /^DSH_.*(?:TOKEN|SECRET|KEY|AUTH|COOKIE)/i,
  /^(?:OPENAI|ANTHROPIC|DEEPSEEK|AWS_SECRET|AWS_SESSION|GITHUB|STRIPE|SLACK)_/i,
  /(?:_API_KEY|_SECRET_KEY|_ACCESS_TOKEN|_REFRESH_TOKEN|_PRIVATE_KEY)$/i,
];

/**
 * Strip sensitive credentials/tokens before spawning external git subprocesses.
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env
 * @returns {Record<string, string>}
 */
export function sanitizeSubprocessEnv(env) {
  /** @type {Record<string, string>} */
  const clean = {};
  for (const [k, v] of Object.entries(env || {})) {
    if (typeof v !== 'string') continue;
    if (SENSITIVE_ENV_PATTERNS.some((re) => re.test(k))) continue;
    clean[k] = v;
  }
  return clean;
}

/** @typedef {import('./placement-types.js').Workspace} Workspace */
/** @typedef {import('./placement-types.js').Host} Host */
/** @typedef {import('./placement-types.js').Store} Store */
/** @typedef {import('./placement-types.js').Shadow} Shadow */
/** @typedef {import('./placement-types.js').ProjectOrigin} ProjectOrigin */
/** @typedef {Workspace['entries'][number]} File */

/** @param {File} file */
const fingerprint = file => file.mode + ':' + hash(Buffer.from(file.contentBase64, 'base64'));

/** @param {string} path */
async function directoryIdentity(path) {
  const stat = await lstat(path, { bigint: true });
  check(stat.isDirectory() && await realpath(path) === path, 'WORKSPACE_UNSAFE_PATH');
  return stat.dev + ':' + stat.ino;
}

// The Host compares cwd with its advertised scratchCwd verbatim. Preserve
// that spelling (including the macOS /var alias) while checking the actual
// directory. This shared area never travels with one conversation.
/** @param {Host} ctx @param {string} home */
export async function scratchDirectory(ctx, home) {
  const path = ctx.get('workspaceController')?.scratchCwd;
  check(path && await realpath(dirname(path)) === home && await realpath(path) === join(home, basename(path)),
    'WORKSPACE_UNSAFE_PATH');
  return path;
}

/** @param {Host} ctx @param {string} home @param {string | undefined} cwd */
export async function sessionWorkspace(ctx, home, cwd) {
  if (!cwd) return;
  const scratch = await scratchDirectory(ctx, home);
  if (await realpath(cwd) === await realpath(scratch)) return;
  return readWorkspace(cwd, home);
}

// This binding lives only in the local placement journal. Never include a
// machine's directory or registration id in the portable session.
/** @param {Host} ctx @param {string} id @param {Workspace | undefined} workspace @param {string | undefined} cwd */
export async function rememberProject(ctx, id, workspace, cwd) {
  if (!workspace) return;
  const matches = ctx.workspaceRegistry.list().filter(w => w.sessionIds.includes(id));
  if (!matches.length) return;
  const [project] = matches;
  check(matches.length === 1 && cwd && await realpath(cwd) === project.path, 'WORKSPACE_ORIGIN_MISMATCH');
  const title = typeof project.title === 'string' && project.title.trim()
    ? project.title.trim()
    : basename(project.path);
  return {
    workspaceId: project.id, title, directory: await directoryIdentity(project.path),
    files: workspace.entries.map(file => ({ path: file.path, hash: fingerprint(file) })),
  };
}

/** @param {Store} store @param {Shadow} request */
export function originalProject(store, request) {
  const link = request.returnFrom;
  if (!link) return;
  const prior = store.operation({ entityKind: 'session', opId: link.opId, entityId: link.entityId });
  check(request.entityKind === 'session' && prior?.phase === 'COMMITTED' &&
    prior.result.state === 'REMOTE_OWNED' && prior.sessionId === link.entityId &&
    prior.snapshotDigest === link.snapshotDigest && store.owner('session', prior.sessionId)?.id === link.opId,
  'WORKSPACE_ORIGIN_MISMATCH');
  return /** @type {ProjectOrigin | undefined} */ (prior.project);
}

/** @param {string} root @param {string} relative */
async function localPath(root, relative) {
  const parts = relative.split('/');
  check(parts.every(part => part && !['.', '..'].includes(part) && !/[\\:\0]/.test(part)), 'WORKSPACE_UNSAFE_PATH');
  let parent = root;
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part);
    try {
      await mkdir(parent, { mode: 0o700 });
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    }
    await directoryIdentity(parent);
  }
  return join(root, ...parts);
}

/** @param {string} root @param {string} file @param {string} expected */
async function unchanged(root, file, expected) {
  const { mode, bytes } = await readRegularFile(file, root);
  check(mode + ':' + hash(bytes) === expected, 'WORKSPACE_LOCAL_CHANGES');
}

/**
 * Check each old file just before replacement. A concurrent addition makes
 * link() fail instead of overwriting it. The full source and destination
 * snapshots remain durable until placement and session publication succeed.
 * @param {string} root @param {string} relative @param {string | undefined} old
 * @param {File | undefined} next
 */
async function applyChange(root, relative, old, next) {
  const path = await localPath(root, relative);
  if (!next) {
    check(old, 'WORKSPACE_LOCAL_CHANGES');
    await unchanged(root, path, old);
    await unlink(path);
    return;
  }
  const temp = join(dirname(path), '.wisle-' + randomUUID() + '.tmp');
  const mode = old ? (await lstat(path)).mode & 0o777 : 0o600;
  const execute = next.mode & 0o111 ? (mode & 0o111) || ((mode & 0o444) >> 2) : 0;
  const handle = await open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(Buffer.from(next.contentBase64, 'base64'));
      await handle.chmod((mode & 0o666) | execute);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (old) {
      await unchanged(root, path, old);
      await rename(temp, path);
      return;
    }
    await link(temp, path);
  } finally {
    await unlink(temp).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

/**
 * Check whether any directory prefix or target file along `relative` inside `root`
 * is a symlink (protecting in-place writes from symlink traversal into external dirs).
 * @param {string} root
 * @param {string} relative
 */
async function assertNoSymlinkOnPath(root, relative) {
  const parts = relative.split('/');
  let cursor = root;
  for (const part of parts) {
    cursor = join(cursor, part);
    try {
      const info = await lstat(cursor);
      check(!info.isSymbolicLink(), 'WORKSPACE_UNSAFE_PATH');
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
      throw error;
    }
  }
}

/**
 * Return the HEAD commit SHA when `repoDir` is a valid Git repository with at least
 * one commit; otherwise return `null` (non-Git or empty/stub `.git`).
 * @param {string} repoDir
 * @returns {Promise<string | null>}
 */
async function resolveGitHeadCommit(repoDir) {
  try {
    const { stdout } = await execFileAsync('git', [...GIT_SAFE_ARGS, '-C', repoDir, 'rev-parse', '--verify', 'HEAD'], {
      timeout: 5000,
      env: sanitizeSubprocessEnv(process.env),
    });
    const sha = stdout.trim();
    return /^[0-9a-f]{40,64}$/i.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/**
 * Check whether `refs/heads/<branchName>` already exists in `repoDir`.
 * @param {string} repoDir
 * @param {string} branchName
 * @param {Record<string, string>} env
 * @returns {Promise<boolean>}
 */
async function gitBranchExists(repoDir, branchName, env) {
  try {
    await execFileAsync('git', [
      ...GIT_SAFE_ARGS, '-C', repoDir, 'show-ref', '--verify', '--quiet', `refs/heads/${branchName}`,
    ], { timeout: 5000, env });
    return true;
  } catch {
    return false;
  }
}

/**
 * Sync the verified cloud snapshot entries into an isolated Git worktree directory
 * while keeping its `.git` file intact.
 * @param {string} worktreeDir
 * @param {Map<string, File>} remote
 */
async function syncEntriesToWorktree(worktreeDir, remote) {
  const existing = await readRawWorkspace(worktreeDir, dirname(worktreeDir));
  const existingPaths = new Set((existing?.entries ?? []).map((e) => e.path));
  for (const relPath of existingPaths) {
    if (!remote.has(relPath)) {
      await unlink(join(worktreeDir, ...relPath.split('/'))).catch((err) => {
        if (err?.code !== 'ENOENT') throw err;
      });
    }
  }
  for (const [relPath, file] of remote.entries()) {
    const targetPath = await localPath(worktreeDir, relPath);
    const temp = join(dirname(targetPath), '.wisle-' + randomUUID() + '.tmp');
    const mode = file.mode & 0o111 ? 0o755 : 0o644;
    const handle = await open(temp, 'wx', 0o600);
    try {
      try {
        await handle.writeFile(Buffer.from(file.contentBase64, 'base64'));
        await handle.chmod(mode);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temp, targetPath);
    } finally {
      await unlink(temp).catch((err) => {
        if (err?.code !== 'ENOENT') throw err;
      });
    }
  }
  // Prune empty non-.git directories left behind by deleted files.
  /** @param {string} dir */
  async function pruneEmpty(dir) {
    const items = await readdir(dir, { withFileTypes: true });
    for (const item of items) {
      if (item.name === '.git' || !item.isDirectory() || item.isSymbolicLink()) continue;
      const child = join(dir, item.name);
      await pruneEmpty(child);
      const remaining = await readdir(child);
      if (remaining.length === 0) await rm(child, { recursive: true, force: true });
    }
  }
  await pruneEmpty(worktreeDir);
}

/**
 * Materialize (idempotently) an isolated landing directory when the original local
 * project has diverged while the session ran in the cloud.
 * - For real Git repos: creates an isolated Git worktree branch under `home/cloud-v2-placement/returns/<slug>`.
 * - For non-Git folders: lands directly at the verified staged snapshot directory (`request.worktreePath`).
 * Original local files in `projectPath` are NEVER modified.
 * @param {string} projectPath
 * @param {string} home
 * @param {Shadow} request
 * @param {Map<string, File>} remote
 * @param {boolean} publish
 * @returns {Promise<string>}
 */
async function landDivergedReturn(projectPath, home, request, remote, publish) {
  const headCommit = await resolveGitHeadCommit(projectPath);
  if (!headCommit) {
    check(request.worktreePath, 'WORKSPACE_SNAPSHOT_MISSING');
    return await realpath(request.worktreePath);
  }
  const slug = hash(request.opId).slice(0, 16);
  const returnsRoot = join(home, 'cloud-v2-placement', 'returns');
  await mkdir(returnsRoot, { recursive: true, mode: 0o700 });
  const realReturnsRoot = await realpath(returnsRoot);
  const worktreeDir = join(realReturnsRoot, `return-${slug}`);
  const branchName = `wisle/return-${slug}`;
  if (publish) {
    let exists = false;
    try {
      const info = await lstat(worktreeDir);
      exists = info.isDirectory() && !info.isSymbolicLink();
    } catch {
      exists = false;
    }
    if (!exists) {
      const env = sanitizeSubprocessEnv(process.env);
      try {
        await execFileAsync('git', [
          ...GIT_SAFE_ARGS, '-C', projectPath, 'worktree', 'add', '-b', branchName, worktreeDir, headCommit,
        ], { timeout: 15_000, env });
      } catch (err) {
        const stderr = String(/** @type {{ stderr?: unknown }} */ (err)?.stderr ?? '');
        const isBranchCollision = /already exists/i.test(stderr)
          || await gitBranchExists(projectPath, branchName, env);
        if (!isBranchCollision) throw err;
        // Branch already exists (e.g. idempotent retry); attach detached at HEAD.
        await execFileAsync('git', [
          ...GIT_SAFE_ARGS, '-C', projectPath, 'worktree', 'add', '--detach', worktreeDir, headCommit,
        ], { timeout: 15_000, env });
      }
    }
    await syncEntriesToWorktree(worktreeDir, remote);
  }
  return worktreeDir;
}

/**
 * Preflight runs without writing anything.
 * - Clean local working tree: applies cloud changes in-place and returns `project.path`.
 * - Diverged local working tree (local edits made while session ran in cloud): NEVER aborts
 *   or interrupts the user — seamlessly lands into an isolated Git worktree or verified
 *   snapshot directory, leaving original local edits 100% untouched.
 * - Local symlink collision on an incoming write path: fails closed (`WORKSPACE_UNSAFE_PATH`).
 * @param {Host} ctx @param {string} home @param {Shadow} request
 * @param {ProjectOrigin} origin @param {boolean} publish
 */
export async function returnProject(ctx, home, request, origin, publish) {
  const project = ctx.workspaceRegistry.get(origin.workspaceId);
  check(project && request.returnFrom && project.sessionIds.includes(request.returnFrom.entityId) &&
    await directoryIdentity(project.path) === origin.directory, 'WORKSPACE_ORIGIN_MISMATCH');
  check(request.workspaceDigest && request.worktreePath, 'WORKSPACE_SNAPSHOT_MISSING');
  // Plan the update from the same bytes that passed the digest check. The
  // staging directory may have changed since the earlier prepare operation.
  const staged = await readVerifiedWorkspace(request, home);
  const current = await readWorkspace(project.path, home);
  check(current && staged, 'WORKSPACE_SNAPSHOT_MISSING');
  const before = new Map(origin.files.map(f => [f.path, f.hash]));
  const local = new Map(current.entries.map(f => [f.path, fingerprint(f)]));
  const remote = new Map(staged.entries.map(f => [f.path, f]));
  const changes = [];
  let diverged = false;
  for (const relPath of new Set([...before.keys(), ...local.keys(), ...remote.keys()])) {
    const target = remote.get(relPath);
    if (local.get(relPath) === (target && fingerprint(target))) continue;
    if (local.get(relPath) !== before.get(relPath)) {
      diverged = true;
      continue;
    }
    changes.push({ path: relPath, target });
  }
  if (diverged) {
    return await landDivergedReturn(project.path, home, request, remote, publish);
  }
  for (const { path: relPath } of changes) {
    await assertNoSymlinkOnPath(project.path, relPath);
  }
  if (publish) {
    for (const { path: relPath, target } of changes) await applyChange(project.path, relPath, before.get(relPath), target);
  }
  return project.path;
}

/** @param {Host} ctx @param {string} cwd @param {string} sessionId */
export async function registerSession(ctx, cwd, sessionId) {
  const registry = ctx.workspaceRegistry;
  const project = await registry.resolveByPath(cwd) ?? await registry.create(cwd);
  if (!project.sessionIds.includes(sessionId)) await project.attachSession(sessionId);
  check(project.sessionIds.includes(sessionId), 'WORKSPACE_SESSION_MISSING');
}
