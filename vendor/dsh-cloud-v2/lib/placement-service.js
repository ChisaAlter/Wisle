import { check, hash } from './placement-files.js';
import { capture, verifyShadow, publishShadow, safeId } from './placement-log.js';
import { confirmActiveSession } from './placement-receipt.js';
import { forkLocal } from './placement-fork.js';
import { originalProject, returnProject } from './placement-workspace.js';

/** @typedef {import("./placement-types.js").Host} Host */
/** @typedef {import("./placement-types.js").Entity} Entity */
/** @typedef {import("./placement-types.js").Operation} Operation */
/** @typedef {import("./placement-types.js").Migration} Migration */
/** @typedef {import("./placement-types.js").Commit} Commit */
/** @typedef {import("./placement-types.js").Shadow} Shadow */
/** @typedef {import("./placement-types.js").Fork} Fork */
/** @typedef {import("./placement-types.js").Store} Store */

/** @param {Host} ctx */
function botService(ctx) {
  const service = ctx.get('whalePlacement');
  check(service, 'BOT_RUNTIME_UNAVAILABLE');
  return service;
}

/** @param {Entity} req */
function verifyIdentity(req) {
  check(['bot', 'session'].includes(req.entityKind) && typeof req.entityId === 'string' &&
    req.entityId.length > 0 && req.entityId.length <= 512);
}

/** @param {Commit} req */
function verifyCommit(req) {
  const cert = req.handoffCert;
  const proof = cert ?? req.v1Receipt;
  check(proof?.opId === req.opId && /^[a-f0-9]{64}$/.test(proof.rootDigest) &&
    Number.isSafeInteger(req.localGen) && req.localGen > 0, 'PLACEMENT_UNVERIFIED');
  if (cert) {
    check(req.state === 'HANDED_OFF' && cert.entityId === req.entityId && cert.entityKind === req.entityKind &&
      cert.toGen === req.localGen && cert.dstNodeId === req.ownerNodeId && cert.signature, 'PLACEMENT_UNVERIFIED');
  } else {
    const receipt = req.v1Receipt;
    check(['REMOTE_OWNED', 'ACTIVE'].includes(req.state) && receipt?.terminalState === 'COMMITTED' &&
      receipt.kind === 'v1-tls-authority' && req.serverEpoch > 0 && receipt.serverEpoch === req.serverEpoch,
    'PLACEMENT_UNVERIFIED');
  }
  return hash(JSON.stringify([proof.rootDigest, req.state, req.localGen, req.serverEpoch, req.targetKey,
    req.ownerNodeId, req.frozenSnapshotDigest, req.state === 'ACTIVE' ? req.rawSessionId : null]));
}

/** @param {{ workspaceId?: string, title?: string } | null | undefined} project */
function projectMetaOf(project) {
  if (!project || typeof project.workspaceId !== 'string' || !project.workspaceId.trim()) return undefined;
  return {
    workspaceId: project.workspaceId.trim(),
    ...(typeof project.title === 'string' && project.title.trim() ? { title: project.title.trim() } : {}),
  };
}

/** @param {Host} ctx @param {string} home @param {Store} store */
export function createPlacementService(ctx, home, store) {
  /** @param {Operation & {targetKey: string}} req */
  async function freezeEntity(req) {
    verifyIdentity(req);
    let op = store.operation(req);
    if (op) {
      check(op.targetKey === req.targetKey && ['FREEZING', 'FROZEN'].includes(op.phase), 'PLACEMENT_CONFLICT');
      if (op.phase === 'FROZEN') {
        const projectMeta = projectMetaOf(op.project);
        return { ok: true, localGen: op.localGen, snapshot: store.payload(req), ...(projectMeta ? { projectMeta } : {}) };
      }
    }
    const whale = req.entityKind === 'bot' ? botService(ctx) : null;
    if (!whale) {
      const owner = ctx.get('whalePlacement');
      check(!owner || !(await owner.ownsSession(req.entityId)), 'MANAGED_SESSION');
    }
    if (!op) {
      const source = whale ? await whale.source(req.entityId) : { sessionId: req.entityId };
      check(safeId(source.sessionId), 'SESSION_ID_INVALID');
      op = store.reserve(req, source.sessionId, 'FREEZING', { targetKey: req.targetKey, epoch: source.epoch });
    }
    const teammate = await whale?.freeze(req.entityId, req.opId, op.epoch, op.sessionId);
    const { snapshot, project } = await capture(ctx, home, op.sessionId, teammate);
    const snapshotDigest = hash(JSON.stringify(snapshot));
    store.save(req, 'FROZEN', { ...op, snapshotDigest, project }, snapshot);
    const projectMeta = projectMetaOf(project);
    return { ok: true, localGen: op.localGen, snapshot, ...(projectMeta ? { projectMeta } : {}) };
  }

  /** @param {Shadow} req */
  async function importShadowSnapshot(req) {
    verifyIdentity(req);
    const op = store.operation(req);
    const identity = hash(JSON.stringify(req));
    if (op) {
      check(op.phase === 'SHADOW' && op.shadowIdentity === identity, 'PLACEMENT_CONFLICT');
      return op.receipt;
    }
    const verified = await verifyShadow(ctx, home, req);
    const project = originalProject(store, req);
    const landedPath = project ? await returnProject(ctx, home, req, project, false) : null;
    if (landedPath) verified.cwd = landedPath;
    const previous = store.owner(req.entityKind, req.entityId);
    const inPlaceResume = Boolean(project && landedPath && landedPath === ctx.workspaceRegistry.get(project.workspaceId)?.path);
    const receipt = {
      ...verified, nextLocalGen: (previous?.generation ?? 0) + 1,
      ...(inPlaceResume ? { resumesLocalSessionId: req.returnFrom?.entityId } : {}),
    };
    store.reserve(req, req.rawSessionId, 'SHADOW', { receipt, shadowIdentity: identity }, req);
    return receipt;
  }

  /** @param {Commit} req */
  async function commitPlacement(req) {
    verifyIdentity(req);
    const identity = verifyCommit(req);
    const op = store.operation(req);
    check(op && (!op.identity || op.identity === identity), 'PLACEMENT_CONFLICT');
    if (op.phase === 'COMMITTED') return op.result;
    const local = req.state === 'ACTIVE';
    check(req.localGen === op.localGen + 1 && [local ? 'SHADOW' : 'FROZEN', 'COMMITTING'].includes(op.phase),
      'PLACEMENT_STALE');
    if (local) {
      check(req.localShadowActivate && op.receipt.rawSessionId === req.rawSessionId &&
        op.receipt.targetInstanceId === req.ownerNodeId && req.v1Receipt?.rootDigest === op.receipt.rootDigest,
      'SHADOW_MISMATCH');
    } else {
      check(op.snapshotDigest && req.frozenSnapshotDigest === op.snapshotDigest, 'SNAPSHOT_MISMATCH');
    }
    op.identity = identity;
    if (op.phase !== 'COMMITTING') store.publishing(req, op);
    const result = { ok: true, state: req.state, activated: true, rawSessionId: op.sessionId };
    if (local) {
      const shadow = store.payload(req);
      Object.assign(result, await publishShadow(ctx, home, shadow, op.receipt, originalProject(store, shadow)));
      if (req.entityKind === 'bot') await botService(ctx).activate(req, shadow.bundle.teammate);
    } else if (req.entityKind === 'bot') {
      await botService(ctx).retire(req, op.epoch);
    }
    store.finish(req, op, result);
    return result;
  }

  /** @param {Operation} req */
  async function getPlacement(req) {
    verifyIdentity(req);
    const op = store.operation(req);
    check(op?.phase === 'COMMITTED' && store.owner('session', op.sessionId)?.id === req.opId, 'PLACEMENT_STALE');
    if (op.result.state === 'ACTIVE') {
      await confirmActiveSession(ctx, req.entityKind, op.sessionId, op.result);
    }
    return op.result;
  }

  /** @param {Operation & {unfreeze?: boolean, abortShadow?: boolean}} req */
  async function retireLease(req) {
    verifyIdentity(req);
    const op = store.operation(req);
    if (!req.unfreeze && !req.abortShadow) {
      check(op?.phase === 'COMMITTED', 'PLACEMENT_UNVERIFIED');
      return { ok: true, state: op.result.state };
    }
    if (req.entityKind === 'bot' && ['FREEZING', 'FROZEN'].includes(op?.phase)) {
      await botService(ctx).unfreeze(req.entityId, req.opId, op.epoch);
    }
    store.abort(req);
    return { ok: true, state: 'ABORTED' };
  }

  /** @param {Migration} req */
  async function importMigrationManifest(req) {
    check(/^[a-f0-9]{64}$/.test(req.manifestSha256) && Array.isArray(req.dispositions));
    // Validate the complete inventory and replay key before touching any
    // teammate. A newer placement must never be thawed by an old inventory.
    if (store.imported(req)) return store.migrate(req);
    for (const row of req.dispositions) verifyIdentity(row);
    for (const row of req.dispositions) {
      if (store.owner(row.entityKind, row.entityId)) continue;
      if (row.unfreezeRequired && row.entityKind === 'bot' && row.disposition === 'LOCAL_OWNED') {
        await botService(ctx).unfreeze(row.entityId, row.operationId, row.leaseEpoch);
      }
    }
    return store.migrate(req);
  }

  return {
    freezeEntity, importShadowSnapshot, commitPlacement, getPlacement, retireLease, importMigrationManifest,
    /** @param {Operation} req */
    exportEntitySnapshot: (req) => {
      verifyIdentity(req);
      check(store.operation(req)?.phase === 'FROZEN', 'PLACEMENT_UNVERIFIED');
      return { ok: true, snapshot: store.payload(req) };
    },
    /** @param {Fork} req */
    forkEntity: (req) => forkLocal(ctx, home, store, req),
  };
}
