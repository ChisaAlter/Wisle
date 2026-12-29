import { mkdir, realpath, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { check, hash } from './placement-files.js';
import { safeId, verifyShadow, publishShadow } from './placement-log.js';

/** @typedef {import("./placement-types.js").Workspace} Workspace */
/** @typedef {import("./placement-types.js").Host} Host */
/** @typedef {import("./placement-types.js").Store} Store */
/** @typedef {import("./placement-types.js").Fork} Fork */

/** @param {string} dir @param {Workspace | undefined} workspace */
async function restoreWorkspace(dir, workspace) {
  if (!workspace) return;
  for (const entry of workspace.entries) {
    const parts = entry.path.split('/');
    check(parts.every((part) => part && !['.', '..'].includes(part) && !/[\\:\0]/.test(part)));
    const file = join(dir, ...parts);
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    check(await realpath(dirname(file)) === dirname(file), 'WORKSPACE_UNSAFE_PATH');
    const bytes = Buffer.from(entry.contentBase64, 'base64');
    try {
      await writeFile(file, bytes, { flag: 'wx', mode: entry.mode === 0o755 ? 0o755 : 0o644 });
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
      check(await realpath(file) === file && bytes.equals(await readFile(file)), 'FORK_CONFLICT');
    }
  }
}

// A fork can only consume the exact local snapshot that was handed off.
// Never unfreeze the original, share its mutable workspace or resume jobs.
/** @param {Host} ctx @param {string} home @param {Store} store @param {Fork} req */
export async function forkLocal(ctx, home, store, req) {
  const src = req.forkedFrom;
  check(src.entityId === req.sourceEntityId && safeId(req.newEntityId) && src.entityId !== req.newEntityId);
  const parent = store.operation({ ...src, entityKind: req.entityKind });
  check(parent?.phase === 'COMMITTED' && parent.result.state !== 'ACTIVE' && req.snapshot &&
    parent.snapshotDigest === req.snapshotDigest && hash(JSON.stringify(req.snapshot)) === req.snapshotDigest,
  'SNAPSHOT_MISMATCH');
  const bot = req.entityKind === 'bot';
  const whale = bot ? ctx.get('whalePlacement') : undefined;
  check(!bot || (whale && req.automationsPaused), 'BOT_RUNTIME_UNAVAILABLE');
  const id = bot ? 'session-' + hash(req.opId).slice(0, 32) : req.newEntityId;
  const fork = { opId: req.opId, entityKind: req.entityKind, entityId: req.newEntityId };
  let op = store.operation(fork);
  if (op?.phase === 'COMMITTED') return op.result;
  if (!op) {
    check(!store.owner(req.entityKind, req.newEntityId), 'FORK_CONFLICT');
    const bundle = whale ? { ...req.snapshot, teammate: whale.fork(req, id) } : req.snapshot;
    const shadow = { ...fork, rawSessionId: id, bundle, targetInstanceId: 'local', rootDigest: req.snapshotDigest };
    const receipt = await verifyShadow(ctx, home, shadow);
    op = store.reserve(fork, id, 'SHADOW', { receipt, snapshotDigest: req.snapshotDigest }, shadow);
  }
  check(op.snapshotDigest === req.snapshotDigest, 'FORK_CONFLICT');
  if (op.phase !== 'COMMITTING') store.publishing(fork, op);
  const shadow = store.payload(fork);
  await restoreWorkspace(op.receipt.cwd, shadow.bundle.workspace);
  const result = { ok: true, state: 'ACTIVE', automationsPaused: bot, forkedFrom: src,
    ...await publishShadow(ctx, home, shadow, op.receipt) };
  if (whale) await whale.activate({ ...fork, rawSessionId: id, ownerNodeId: 'local', serverEpoch: 1 },
    shadow.bundle.teammate);
  store.finish({ ...fork, state: 'ACTIVE', localGen: 1 }, op, result);
  return result;
}
