/**
 * Zero-trust Work Item RPC handlers and Git worktree review/publish RPC handlers
 * (`bots.work.diff`, `bots.work.merge`, `bots.work.discard`) composed into `rpc-router.js`.
 * Every item mutation routes through `itemsStore.applyItemCommand` with a host-authenticated
 * owner principal (never trusting `p.actor`).
 */
import { createGitWorktreeManager } from 'dsh-shared/git-worktree';
import {
  parseCandidateDigest,
  resolveExpectedSourceTreeOidForPublish,
} from './items-reviews.js';

/** @param {any} p */
function buildOwnerItemsListQuery(p) {
  /** @type {Record<string, any>} */
  const query = {
    ownerBotId: p?.botId ?? p?.ownerBotId,
    includeClosed: p?.includeClosed === true,
  };
  if (Array.isArray(p?.uids)) query.uids = p.uids;
  if (Array.isArray(p?.chatIds)) query.chatIds = p.chatIds;
  if (p?.chatId) query.chatId = p.chatId;
  if (p?.closedOnly === true) query.closedOnly = true;
  for (const key of ['closedCursor', 'cursor', 'link', 'limit']) {
    if (p?.[key] !== undefined) query[key] = p[key];
  }
  return query;
}

/** @param {any} p */
function normalizeOwnerSnoozeTargets(p) {
  if (Array.isArray(p?.items)) return p.items;
  if (Array.isArray(p?.uids)) return p.uids.map((/** @type {any} */ uid) => ({ uid }));
  const singleUid = p?.uid ?? p?.id;
  if (singleUid) {
    const entry = { uid: singleUid };
    if (p?.othersLastEventId !== undefined) {
      return [{ ...entry, othersLastEventId: p.othersLastEventId }];
    }
    return [entry];
  }
  return [];
}

/** @param {...any} values */
function firstTrimmed(...values) {
  for (const val of values) {
    if (val != null) {
      const s = String(val).trim();
      if (s) return s;
    }
  }
  return '';
}

/** @param {any} runtime @param {string | null} dispatchId */
function lookupDispatchContext(runtime, dispatchId) {
  if (!dispatchId) return { worktreeRec: null, execRec: null, workRec: null, linkedUid: null };
  const workStore = runtime.workStore ?? {};
  const worktreeRec = workStore.getWorktreeRecord ? workStore.getWorktreeRecord(dispatchId) : null;
  const execRec = workStore.getExecutionByDispatch ? workStore.getExecutionByDispatch(dispatchId) : null;
  const workRec = workStore.getWorkByDispatch ? workStore.getWorkByDispatch(dispatchId) : null;
  const linked = typeof runtime.itemsStore?.linksTo === 'function'
    ? runtime.itemsStore.linksTo('dispatch', dispatchId)
    : [];
  const linkedUid = Array.isArray(linked) && linked.length > 0 ? linked[0].uid : null;
  return { worktreeRec, execRec, workRec, linkedUid };
}

/** @param {any} runtime @param {string} itemUid @param {string | null} botId */
function resolveDispatchIdFromItem(runtime, itemUid, botId) {
  if (!itemUid) return null;
  const links = typeof runtime.itemsStore?.links === 'function' ? runtime.itemsStore.links(itemUid) : [];
  const dispatchLinks = Array.isArray(links) ? links.filter((/** @type {any} */ l) => l?.kind === 'dispatch' && l.ref) : [];
  if (dispatchLinks.length > 0) return String(dispatchLinks[dispatchLinks.length - 1].ref).trim() || null;
  const execs = typeof runtime.workStore?.listExecutions === 'function'
    ? runtime.workStore.listExecutions({ ...(botId ? { botId } : {}), limit: 100 })
    : [];
  const matched = Array.isArray(execs) ? execs.find((/** @type {any} */ e) => e?.itemUid === itemUid && e.dispatchId) : null;
  return matched ? String(matched.dispatchId).trim() : null;
}

/** @param {any} runtime @param {any} p */
function resolveWorkTarget(runtime, p) {
  const params = p ?? {};
  const explicitItemUid = firstTrimmed(params.itemUid, params.uid) || null;
  const dispatchId = firstTrimmed(params.dispatchId) || resolveDispatchIdFromItem(runtime, explicitItemUid || '', firstTrimmed(params.botId) || null);
  const { worktreeRec, execRec, workRec, linkedUid } = lookupDispatchContext(runtime, dispatchId);
  const wt = worktreeRec ?? {};
  const ex = execRec ?? {};
  const itemUid = explicitItemUid || firstTrimmed(ex.itemUid, linkedUid) || null;
  const activeReview = itemUid && typeof runtime.itemsStore?.getActiveReview === 'function'
    ? runtime.itemsStore.getActiveReview(itemUid)
    : null;
  const reviewRepo = typeof activeReview?.targetKey === 'string' && activeReview.targetKey.includes('::')
    ? activeReview.targetKey.slice(0, activeReview.targetKey.lastIndexOf('::')).trim()
    : '';
  return {
    dispatchId, worktreeRec, execRec, workRec,
    repoPath: firstTrimmed(params.repoPath, wt.repoRoot, ex.repoRoot, reviewRepo),
    worktreePath: firstTrimmed(params.worktreePath, wt.worktreePath, ex.worktreePath),
    branchName: firstTrimmed(params.branchName, wt.branchName, ex.branchName) || null,
    baseRef: firstTrimmed(params.baseRef, wt.baseSha, ex.baseSha) || undefined,
    itemUid,
  };
}

/**
 * Build zero-trust item RPC handlers using the authenticated host owner principal.
 * @param {any} runtime
 * @param {any} ownerPrincipal
 * @param {(runtime: any, reason: string) => void} triggerOwedMail
 * @param {(runtime: any, trigger: string) => void} scheduleOwedMailReconcile
 */
export function buildItemRpcHandlers(runtime, ownerPrincipal, triggerOwedMail, scheduleOwedMailReconcile) {
  const { itemsStore, botsStore, eventBus } = runtime;
  const hostAdapter = itemsStore.createHostItemAdapter(ownerPrincipal);

  /** @param {any} p */
  const ownerShow = (p) => {
    const uid = String(p?.uid ?? p?.id ?? '');
    const item = itemsStore.get(uid);
    if (!item) throw Object.assign(new Error(`Item not found: ${uid}`), { code: 'not_found' });
    return {
      item,
      links: itemsStore.links(uid),
      reviews: itemsStore.listReviews ? itemsStore.listReviews(uid) : [],
      dependencies: itemsStore.listDependencies ? itemsStore.listDependencies(uid) : [],
      ...itemsStore.events(uid, { after: p?.after ?? 0, limit: p?.limit }),
    };
  };

  /** @param {any} p */
  const ownerStatus = (p) => {
    const uids = p?.uids ?? (p?.uid ? [p.uid] : []);
    const res = hostAdapter.apply({
      type: 'owner_status',
      uids,
      status: p?.status,
      reason: p?.reason,
      note: p?.note,
      requestId: p?.requestId,
    });
    const affected = [...new Set((res.updated ?? []).map((/** @type {any} */ i) => i.ownerBotId))];
    if (affected.length) {
      eventBus.emit({ botIds: affected, kinds: ['items'] });
      triggerOwedMail(runtime, 'ownerStatus');
    }
    return res;
  };

  /** @param {any} p */
  const ownerSnooze = (p) => {
    const res = hostAdapter.apply({
      type: 'owner_snooze',
      items: normalizeOwnerSnoozeTargets(p),
      until: p?.until ?? null,
    });
    const affected = [...new Set((res.items ?? []).map((/** @type {any} */ i) => i.ownerBotId))];
    if (affected.length) eventBus.emit({ botIds: affected, kinds: ['items'] });
    if (runtime.hasCustomWakeBot) scheduleOwedMailReconcile(runtime, 'ownerSnooze');
    return res;
  };

  /** @param {any} p */
  const ownerComment = (p) => {
    const res = hostAdapter.apply({
      type: 'owner_comment',
      uid: p?.uid ?? p?.id,
      text: p?.text,
      images: p?.images,
      files: p?.files,
      requestId: p?.requestId,
      questionEventId: p?.questionEventId ?? p?.answers,
      plain: p?.plain === true,
      askedInConversation: p?.askedInConversation,
    });
    eventBus.emit({ botIds: [res.item.ownerBotId], kinds: ['items'] });
    triggerOwedMail(runtime, 'ownerComment');
    return res;
  };

  /** @param {any} p */
  const reassignItem = (p) => {
    const uid = String(p?.uid ?? p?.id ?? p?.itemUid ?? '');
    const res = itemsStore.reassignItem(uid, {
      toBotId: p?.toBotId ?? p?.ownerBotId ?? p?.targetBotId,
      assigneeKind: p?.assigneeKind,
      reason: p?.reason ?? p?.note,
      toChatId: p?.toChatId,
      dshHome: runtime.dshHome,
      botsStore,
    }, ownerPrincipal);
    const affected = [...new Set([res.previousOwnerBotId, res.item.ownerBotId].filter(Boolean))];
    if (affected.length) eventBus.emit({ botIds: affected, kinds: ['items'] });
    if (res.mailQueued) triggerOwedMail(runtime, 'reassign');
    return res;
  };

  return {
    'bots.items.owner.list': (/** @type {any} */ p) => ({
      items: itemsStore.viewRows(buildOwnerItemsListQuery(p)),
      latestEventId: itemsStore.latestEventId(p?.botId ?? p?.ownerBotId ?? null),
    }),
    'bots.items.owner.show': ownerShow,
    'bots.items.detail': ownerShow,
    'bots.items.owner.opened': (/** @type {any} */ p) => {
      const botId = String(p?.botId ?? p?.id ?? '');
      const seen = Number.isInteger(p?.eventId) ? p.eventId : itemsStore.latestEventId(botId);
      botsStore.updateBot(botId, { itemsSeen: seen });
      eventBus.emit({ botIds: [botId], kinds: ['items'] });
      return { ok: true, botId, itemsSeen: seen };
    },
    'bots.items.owner.status': ownerStatus,
    'bots.items.ownerStatus': ownerStatus,
    'bots.items.owner.snooze': ownerSnooze,
    'bots.items.ownerSnooze': ownerSnooze,
    'bots.items.owner.comment': ownerComment,
    'bots.items.ownerComment': ownerComment,
    'bots.items.owner.reassign': reassignItem,
    'bots.items.ownerReassign': reassignItem,
    'bots.items.reassign': reassignItem,
    'bots.items.add': (/** @type {any} */ p) => {
      const { actor: _ignored, principal: _ignoredP, ...rest } = p ?? {};
      const res = hostAdapter.apply({ ...rest, type: 'create' });
      eventBus.emit({ botIds: [res.item.ownerBotId], kinds: ['items'] });
      return res;
    },
    'bots.items.set': (/** @type {any} */ p) => {
      const { actor: _ignored, principal: _ignoredP, ...rest } = p ?? {};
      const res = hostAdapter.apply({ ...rest, type: 'update', uid: p?.uid ?? p?.id });
      eventBus.emit({ botIds: [res.item.ownerBotId], kinds: ['items'] });
      return res;
    },
    'bots.items.comment': (/** @type {any} */ p) => {
      const { actor: _ignored, principal: _ignoredP, ...rest } = p ?? {};
      const res = hostAdapter.apply({ ...rest, type: 'comment', uid: p?.uid ?? p?.id });
      eventBus.emit({ botIds: [res.item.ownerBotId], kinds: ['items'] });
      return res;
    },
    'bots.items.done': (/** @type {any} */ p) => {
      const uid = p?.uid ?? p?.id;
      const res = hostAdapter.apply({ type: 'owner_accept', uid, note: p?.note, requestId: p?.requestId });
      eventBus.emit({ botIds: [res.item.ownerBotId], kinds: ['items'] });
      return res;
    },
    'bots.items.cancel': (/** @type {any} */ p) => {
      const res = hostAdapter.apply({
        type: 'cancel',
        uid: p?.uid ?? p?.id,
        reason: p?.reason,
        note: p?.note,
        requestId: p?.requestId,
      });
      eventBus.emit({ botIds: [res.item.ownerBotId], kinds: ['items'] });
      return res;
    },
    'bots.items.link': (/** @type {any} */ p) => {
      const res = hostAdapter.apply({ type: 'link', uid: p?.uid ?? p?.id, links: p?.links ?? [] });
      eventBus.emit({ botIds: [res.item.ownerBotId], kinds: ['items'] });
      return res;
    },
    'bots.items.list': (/** @type {any} */ p) => itemsStore.list({
      ...(p ?? {}),
      ...(p?.botId !== undefined ? { botId: p.botId } : {}),
      ...(p?.ownerBotId !== undefined ? { ownerBotId: p.ownerBotId } : {}),
      ...(Array.isArray(p?.botIds) ? { botIds: p.botIds } : {}),
      ...(Array.isArray(p?.uids) ? { uids: p.uids } : {}),
      ...(Array.isArray(p?.chatIds) ? { chatIds: p.chatIds } : {}),
      ...(p?.closedCursor !== undefined ? { closedCursor: p.closedCursor } : {}),
      ...(p?.closedOnly !== undefined ? { closedOnly: p.closedOnly === true } : {}),
      ...(p?.cursor !== undefined ? { cursor: p.cursor } : {}),
      ...(p?.link !== undefined ? { link: p.link } : {}),
    }),
    'bots.items.show': (/** @type {any} */ p) => {
      const uid = String(p?.uid ?? p?.id ?? '');
      const item = itemsStore.get(uid);
      if (!item) throw Object.assign(new Error(`Item not found: ${uid}`), { code: 'not_found' });
      return { item, links: itemsStore.links(uid), ...itemsStore.events(uid, { after: p?.after ?? 0 }) };
    },
  };
}

const HEX_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

/** @param {any} activeReview @param {any} p */
function assertCallerMatchesFrozenReview(activeReview, p) {
  const params = p ?? {};
  const callerSource = firstTrimmed(params.sourceRef, params.candidateOid);
  if (callerSource && activeReview.candidateOid && callerSource !== activeReview.candidateOid) {
    throw Object.assign(
      new Error(`sourceRef (${callerSource}) does not match frozen review candidateOid (${activeReview.candidateOid})`),
      { code: 'review_candidate_mismatch', data: { reviewUid: activeReview.reviewUid } },
    );
  }
  const callerDigest = firstTrimmed(params.candidateDigest);
  if (callerDigest && activeReview.candidateDigest && callerDigest !== activeReview.candidateDigest) {
    const a = parseCandidateDigest(activeReview.candidateDigest);
    const b = parseCandidateDigest(callerDigest);
    const sameTree = a.kind === 'git-tree' && b.kind === 'git-tree' && a.treeOid === b.treeOid;
    const sameCommit = a.kind === 'commit-oid' && b.kind === 'commit-oid' && a.commitOid === b.commitOid;
    if (!sameTree && !sameCommit) {
      throw Object.assign(
        new Error('Requested candidateDigest does not match frozen review candidateDigest'),
        { code: 'review_candidate_mismatch', data: { reviewUid: activeReview.reviewUid } },
      );
    }
  }
}

/** @param {any} gitManager @param {any} target @param {any} activeReview @param {string} targetRef @param {string} expectedTreeOid */
async function assertWorktreeMatchesFrozenReview(gitManager, target, activeReview, targetRef, expectedTreeOid) {
  if (!target.worktreePath) return;
  const frozenOid = firstTrimmed(activeReview.candidateOid);
  const inspected = await gitManager.inspect({
    repoPath: target.repoPath, worktreePath: target.worktreePath,
    baseRef: target.baseRef, targetRef,
  });
  if (expectedTreeOid && inspected.treeOid && inspected.treeOid.toLowerCase() !== expectedTreeOid.toLowerCase()) {
    throw Object.assign(
      new Error(`Worktree tree OID (${inspected.treeOid}) drifted from frozen review tree (${expectedTreeOid})`),
      { code: 'review_candidate_mismatch', data: { reviewUid: activeReview.reviewUid, expectedTreeOid, actualTreeOid: inspected.treeOid } },
    );
  }
  if (frozenOid && HEX_OID_RE.test(frozenOid) && inspected.candidateOid && inspected.candidateOid.toLowerCase() !== frozenOid.toLowerCase()) {
    throw Object.assign(
      new Error(`Worktree commit OID (${inspected.candidateOid}) drifted from frozen review candidateOid (${frozenOid})`),
      { code: 'review_candidate_mismatch', data: { reviewUid: activeReview.reviewUid, expectedCandidateOid: frozenOid, actualCandidateOid: inspected.candidateOid } },
    );
  }
}

/** @param {any} gitManager @param {any} target @param {any} activeReview @param {any} p */
async function resolveFrozenReviewMergeRefs(gitManager, target, activeReview, p) {
  const params = p ?? {};
  const targetRef = firstTrimmed(params.targetRef) || 'HEAD';
  assertCallerMatchesFrozenReview(activeReview, params);
  const sourceRef = firstTrimmed(activeReview.candidateOid, params.sourceRef, target.branchName);
  if (!sourceRef) {
    throw Object.assign(new Error('Frozen review lacks candidateOid and no sourceRef provided'), { code: 'invalid_argument' });
  }
  const expectedSourceTreeOid = resolveExpectedSourceTreeOidForPublish(
    activeReview, sourceRef, target.repoPath, firstTrimmed(params.expectedSourceTreeOid) || null,
  );
  await assertWorktreeMatchesFrozenReview(gitManager, target, activeReview, targetRef, expectedSourceTreeOid);
  const expectedTargetOid = firstTrimmed(params.expectedTargetOid, activeReview.expectedOid) || undefined;
  return { targetRef, sourceRef, expectedTargetOid, expectedSourceTreeOid, candidateDigest: activeReview.candidateDigest };
}

/** @param {any} gitManager @param {any} target @param {any} p */
async function resolveMergeRefs(gitManager, target, p) {
  const params = p ?? {};
  const targetRef = firstTrimmed(params.targetRef) || 'HEAD';
  let sourceRef = firstTrimmed(params.sourceRef, target.branchName);
  let expectedTargetOid = firstTrimmed(params.expectedTargetOid) || undefined;
  let expectedSourceTreeOid = firstTrimmed(params.expectedSourceTreeOid) || undefined;
  let candidateDigest = firstTrimmed(params.candidateDigest) || undefined;

  if (target.worktreePath && (!sourceRef || !expectedTargetOid || !expectedSourceTreeOid)) {
    const inspected = await gitManager.inspect({
      repoPath: target.repoPath, worktreePath: target.worktreePath,
      baseRef: target.baseRef, targetRef,
    });
    sourceRef = sourceRef || inspected.candidateOid || inspected.headOid || '';
    expectedTargetOid = expectedTargetOid || inspected.targetOid || undefined;
    expectedSourceTreeOid = expectedSourceTreeOid || inspected.treeOid || undefined;
    candidateDigest = candidateDigest || inspected.treeOid || undefined;
  }
  if (!sourceRef) {
    throw Object.assign(new Error('sourceRef or worktree branch is required for bots.work.merge'), { code: 'invalid_argument' });
  }
  return { targetRef, sourceRef, expectedTargetOid, expectedSourceTreeOid, candidateDigest };
}

/** @param {any} ctx @param {any} target @param {any} p */
async function executeMergeOrPublish(ctx, target, p) {
  const { itemsStore, hostAdapter, gitManager } = ctx;
  const params = p ?? {};
  if (!target.itemUid && !params.reviewUid) {
    const refs = await resolveMergeRefs(gitManager, target, params);
    const merge = await gitManager.merge({
      repoPath: target.repoPath, sourceRef: refs.sourceRef, targetRef: refs.targetRef,
      expectedTargetOid: refs.expectedTargetOid, expectedSourceTreeOid: refs.expectedSourceTreeOid,
      strategy: params.strategy || 'merge',
    });
    if (!merge.ok) {
      throw Object.assign(new Error(merge.reason || 'Git merge failed'), { code: merge.code || 'publish_conflict', data: merge });
    }
    return { merge };
  }
  let activeReview = params.reviewUid
    ? itemsStore.getReview(params.reviewUid)
    : itemsStore.getActiveReview(target.itemUid);
  if (params.reviewUid && !activeReview) {
    throw Object.assign(new Error(`Review not found: ${params.reviewUid}`), { code: 'not_found' });
  }
  const refs = activeReview
    ? await resolveFrozenReviewMergeRefs(gitManager, target, activeReview, params)
    : await resolveMergeRefs(gitManager, target, params);
  if (!activeReview) {
    activeReview = hostAdapter.apply({
      type: 'submit_for_review', uid: target.itemUid,
      candidateOid: refs.sourceRef, candidateDigest: refs.expectedSourceTreeOid || refs.candidateDigest || refs.sourceRef,
      targetKey: `${target.repoPath}::${refs.targetRef}`, expectedOid: refs.expectedTargetOid,
      profileId: params.profileId,
    }).review;
  }
  return hostAdapter.publishReviewWithGit({
    uid: activeReview.itemUid, reviewUid: activeReview.reviewUid,
    repoPath: target.repoPath, sourceRef: refs.sourceRef, targetRef: refs.targetRef,
    expectedTargetOid: refs.expectedTargetOid, expectedSourceTreeOid: refs.expectedSourceTreeOid,
    strategy: params.strategy || 'merge', autoApprove: true, note: params.note, gitManager,
  });
}

/** @param {any} runtime @param {any} gitManager @param {any} target @param {boolean} allowFallbackBranch */
async function reclaimWorktreeIfNeeded(runtime, gitManager, target, allowFallbackBranch) {
  if (target.dispatchId && typeof runtime.worktreeRunner?.cleanupWorktree === 'function') {
    return runtime.worktreeRunner.cleanupWorktree(target.dispatchId);
  }
  const shouldReclaim = Boolean(target.worktreePath) || (allowFallbackBranch && Boolean(target.branchName));
  if (!shouldReclaim) return null;
  const cleanup = await gitManager.reclaim({
    repoPath: target.repoPath || undefined,
    worktreePath: target.worktreePath || undefined,
    branchName: target.branchName || undefined,
    force: true,
  });
  if (cleanup?.ok && target.dispatchId) runtime.workStore?.markWorktreeCleaned?.(target.dispatchId);
  return cleanup;
}

/** @param {any} itemsStore @param {any} hostAdapter @param {any} target @param {any} p */
function rejectActiveWorkReview(itemsStore, hostAdapter, target, p) {
  if (!target.itemUid && !p?.reviewUid) return { review: null, botId: null };
  const activeReview = p?.reviewUid
    ? itemsStore.getReview(p.reviewUid)
    : itemsStore.getActiveReview(target.itemUid);
  if (!activeReview || !['pending', 'verifying', 'approved', 'publishing'].includes(activeReview.phase)) {
    return { review: null, botId: null };
  }
  const rej = hostAdapter.apply({
    type: 'reject_review', reviewUid: activeReview.reviewUid,
    reason: p?.reason || 'Work discarded by owner',
  });
  return { review: rej.review, botId: rej.item?.ownerBotId ?? null };
}

/**
 * Build worktree inspection, two-phase publish merge, and discard RPC handlers
 * (`bots.work.diff`, `bots.work.merge`, `bots.work.discard`).
 * @param {any} runtime
 * @param {any} ownerPrincipal
 */
export function buildWorkPublishRpcHandlers(runtime, ownerPrincipal) {
  const { itemsStore, workStore, eventBus } = runtime;
  const hostAdapter = itemsStore.createHostItemAdapter(ownerPrincipal);
  const gitManager = runtime.gitManager ?? createGitWorktreeManager();
  const ctx = { itemsStore, hostAdapter, gitManager };

  return {
    'bots.work.diff': async (/** @type {any} */ p) => {
      const target = resolveWorkTarget(runtime, p);
      if (!target.worktreePath && !target.repoPath) {
        throw Object.assign(new Error('dispatchId, worktreePath, or repoPath is required'), { code: 'invalid_argument' });
      }
      const inspected = await gitManager.inspect({
        repoPath: target.repoPath || undefined,
        worktreePath: target.worktreePath || undefined,
        baseRef: target.baseRef,
        targetRef: p?.targetRef || 'HEAD',
        peerRefs: Array.isArray(p?.peerRefs) ? p.peerRefs : undefined,
      });
      return { ...inspected, dispatchId: target.dispatchId, itemUid: target.itemUid, branchName: target.branchName };
    },

    'bots.work.merge': async (/** @type {any} */ p) => {
      const target = resolveWorkTarget(runtime, p);
      if (!target.repoPath) {
        throw Object.assign(new Error('repoPath (or tracked dispatchId) is required for bots.work.merge'), { code: 'invalid_argument' });
      }
      const publishResult = await executeMergeOrPublish(ctx, target, p);
      const cleanup = p?.cleanup !== false && target.dispatchId
        ? await reclaimWorktreeIfNeeded(runtime, gitManager, target, false)
        : null;
      const affectedBot = firstTrimmed(publishResult?.item?.ownerBotId, target.workRec?.botId, target.execRec?.botId) || null;
      if (affectedBot) eventBus?.emit?.({ botIds: [affectedBot], kinds: ['items', 'workers'] });
      return { ok: true, dispatchId: target.dispatchId, ...publishResult, cleanup };
    },

    'bots.work.discard': async (/** @type {any} */ p) => {
      const target = resolveWorkTarget(runtime, p);
      const rejected = rejectActiveWorkReview(itemsStore, hostAdapter, target, p);
      const cleanup = await reclaimWorktreeIfNeeded(runtime, gitManager, target, true);
      if (target.dispatchId) workStore?.closeWorkByDispatch?.(target.dispatchId, { reason: 'owner_reset' });
      const affectedBot = firstTrimmed(target.workRec?.botId, target.execRec?.botId, rejected.botId) || null;
      if (affectedBot) eventBus?.emit?.({ botIds: [affectedBot], kinds: ['items', 'workers'] });
      return { ok: true, discarded: true, dispatchId: target.dispatchId, review: rejected.review, cleanup };
    },
  };
}
