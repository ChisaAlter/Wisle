import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { check, hash, readRegularFile, readVerifiedWorkspace, readWorkspace } from './placement-files.js';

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
  return {
    workspaceId: project.id, directory: await directoryIdentity(project.path),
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
 * Preflight runs without writing anything. On activation, a retry may see a
 * mix of original and already published files. Reject any third version.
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
  for (const path of new Set([...before.keys(), ...local.keys(), ...remote.keys()])) {
    const target = remote.get(path);
    if (local.get(path) === (target && fingerprint(target))) continue;
    check(local.get(path) === before.get(path), 'WORKSPACE_LOCAL_CHANGES');
    changes.push({ path, target });
  }
  if (publish) {
    for (const { path, target } of changes) await applyChange(project.path, path, before.get(path), target);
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
