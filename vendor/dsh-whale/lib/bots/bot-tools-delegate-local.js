/**
 * Serialization chain and post-launch bookkeeping helpers for local `bot_delegate` calls.
 */
import { spawnSync } from 'node:child_process';
import { watchSubagentSettlement } from './subagent-lifecycle.js';
import { normalizeComparePath } from './service-projects.js';

const LOCAL_DELEGATE_NOTICE = '\u4efb\u52a1\u5df2\u6d3e\u51fa\u3002\u7528\u4e00\u53e5\u8bdd\u544a\u8bc9\u7528\u6237\u4ea4\u7ed9\u4e86\u8c01\uff0c\u7136\u540e\u6b63\u5e38\u7ed3\u675f\u672c\u8f6e\uff0c\u4e0d\u8981\u7b49\u5f85\u3001\u4e0d\u8981\u8f6e\u8be2\u3001\u4e0d\u8981\u81ea\u5df1\u91cd\u505a\uff1b\u5b8c\u6210\u540e\u7cfb\u7edf\u4f1a\u81ea\u52a8\u53eb\u9192\u4f60\u6838\u5bf9\u7ed3\u679c\u3002';

/**
 * Per-bot promise chains serializing local write delegations. The conflict
 * check reads durable rows, but registration happens only after the activation
 * start resolves — without serialization two delegations issued in the same
 * turn (the common "连发三句" case) can both pass the check before either
 * registers and both land in one working tree.
 * @type {Map<string, Promise<any>>}
 */
const delegationChains = new Map();

/**
 * Run `fn` after every prior delegation for this bot settled, regardless of
 * their outcomes.
 * @param {string} botId @param {() => Promise<any>} fn
 */
export function serializeDelegation(botId, fn) {
  const key = String(botId ?? '');
  const prior = delegationChains.get(key) ?? Promise.resolve();
  const run = prior.catch(() => {
    /* A failed earlier delegation must not block later ones in the chain. */
  }).then(fn);
  // The chain stores a never-releasing tail so one failure cannot reject every
  // later delegation; the entry is dropped once this run is the chain's end.
  const tail = run.catch(() => {
    /* The tail exists only to keep the chain unrolled; errors surface to callers. */
  });
  delegationChains.set(key, tail);
  void tail.then(() => {
    if (delegationChains.get(key) === tail) delegationChains.delete(key);
  });
  return run;
}

/** @param {any} linkage @param {any} started @param {any} worktreeSpec @param {any} built @param {any} parsed @param {any} workspaceRes @param {string} effectiveCwd */
export function buildSubagentRegistrationRow(linkage, started, worktreeSpec, built, parsed, workspaceRes, effectiveCwd) {
  return {
    id: linkage.childId,
    botId: linkage.botId,
    parentSessionId: linkage.parentSessionId,
    childSessionId: started.childId,
    title: parsed.description,
    prompt: parsed.prompt,
    cwd: workspaceRes.canonicalPath,
    effectiveCwd,
    mode: built.sandboxModeOverride,
    isolation: parsed.isolation,
    sandboxMode: built.sandboxModeOverride,
    worktreePath: worktreeSpec?.path ?? null,
    repoRoot: worktreeSpec?.repoRoot ?? null,
    branchName: worktreeSpec?.branch ?? null,
    baseSha: worktreeSpec?.baseCommit ?? null,
  };
}

/**
 * Same-task dedup within this parent chat: an open subagent with an identical
 * normalized title means the model re-delegated instead of continuing it.
 * @param {any} runtime @param {any} caller @param {any} parsed
 */
export function findDuplicateDelegation(runtime, caller, parsed) {
  try {
    const grouped = runtime.subagentStore?.listSubagentsByBot?.(caller.bot.id, { chatIds: [caller.sessionId] });
    const existing = (grouped?.get(caller.sessionId) ?? []).find((/** @type {any} */ row) =>
      (row.state === 'running' || row.state === 'needs_you')
      && String(row.title ?? '').trim().toLowerCase() === String(parsed.description ?? '').trim().toLowerCase());
    return existing ?? null;
  } catch {
    /* Dedup is best-effort; delegation continues on lookup failure. */
    return null;
  }
}

/** @param {any} existing @param {any} parsed */
export function duplicateDelegationResult(existing, parsed) {
  return {
    ok: true,
    detail: JSON.stringify({
      ok: true, kind: 'local', target: 'local', childId: existing.childSessionId, name: existing.title,
      deduplicated: true, description: parsed.description,
      notice: '已有同一事的子代理在跑，没有重复新开。要补充或纠正请用 bot_worker_send 发给它；然后正常结束本轮。',
    }),
  };
}

/**
 * Resolve the git working-tree identity for one directory: the top-level of the
 * worktree containing it, or the directory itself when it is not inside a git
 * worktree. Synchronous because the delegation conflict check must not yield
 * between inspection and registration.
 * @param {string} dir
 */
function resolveGitWorktreeRootSync(dir) {
  try {
    const res = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const top = typeof res.stdout === 'string' ? res.stdout.trim() : '';
    if (res.status === 0 && top) return normalizeComparePath(top);
  } catch {
    /* Fall through to the directory itself. */
  }
  return normalizeComparePath(dir);
}

/**
 * Two write delegations conflict when they share one git working tree.
 * @param {any} row @param {string} targetTreeRoot
 */
function rowSharesWorktree(row, targetTreeRoot) {
  if (row.mode === 'read-only' || row.sandboxMode === 'read-only') return false;
  if (row.worktreePath) return false;
  const rowCwd = row.effectiveCwd ?? row.cwd ?? '';
  if (!rowCwd) return false;
  return resolveGitWorktreeRootSync(rowCwd) === targetTreeRoot;
}

/**
 * Concurrent write tasks in the same repository must not share one working tree.
 * @param {any} runtime @param {any} caller @param {string} targetPath
 */
export function hasOpenWriteConflict(runtime, caller, targetPath) {
  try {
    const grouped = runtime.subagentStore?.listSubagentsByBot?.(caller.bot.id, { limit: 200 });
    const open = [...(grouped?.values() ?? [])].flat().filter((/** @type {any} */ row) =>
      row.state === 'running' || row.state === 'needs_you');
    const targetTreeRoot = resolveGitWorktreeRootSync(targetPath);
    return open.some((/** @type {any} */ row) => rowSharesWorktree(row, targetTreeRoot));
  } catch {
    /* Auto-isolation is best-effort; explicit isolation still applies. */
    return false;
  }
}

/**
 * Persist linkage, register the continuable subagent row, watch settlement,
 * and build the unified `bot_delegate` JSON response payload.
 * @param {any} params
 */
export function finalizeLocalDelegation(params) {
  const {
    runtime, caller, parsed, state, deps, started, worktreeSpec,
    workspaceRes, effectiveCwd, built, worktree, recordDelegationLinkage,
  } = params;
  const { exec, reportToolAsyncError } = deps;
  const callId = exec ? (exec.callId ?? null) : null;
  const childName = started.name ?? started.childId;
  const botHome = typeof deps.botHomeDir === 'function' ? deps.botHomeDir(runtime, caller.bot) : null;
  const linkage = {
    callId, childId: started.childId, name: childName, botId: caller.bot.id, parentSessionId: caller.sessionId,
    description: parsed.description, workspace: workspaceRes.canonicalPath, effectiveCwd,
    mode: built.sandboxModeOverride, isolation: parsed.isolation, target: 'local',
    sandboxModeOverride: built.sandboxModeOverride, delegatedApproval: built.delegatedApproval,
    tainted: state.isTainted, worktree, createdAt: Date.now(),
    ...(parsed.deliverableChecks ? { deliverableChecks: parsed.deliverableChecks } : {}),
  };
  recordDelegationLinkage(runtime, linkage, started, worktreeSpec, reportToolAsyncError, botHome);

  // Durable registration + settlement watch: drives the sidebar rows, the
  // continuation tools, and the parent-chat wake on completion.
  try {
    runtime.subagentStore?.registerSubagent?.(
      buildSubagentRegistrationRow(linkage, started, worktreeSpec, built, parsed, workspaceRes, effectiveCwd));
    watchSubagentSettlement(runtime, linkage, started);
    runtime.eventBus?.emit?.({ botIds: [caller.bot.id], kinds: ['workers', 'chats', 'status'] });
  } catch (err) {
    reportToolAsyncError(runtime, 'bot_delegate:subagent-register', err, { childId: linkage.childId });
  }

  return JSON.stringify({
    ok: true, kind: 'local', target: 'local', childId: started.childId, name: childName, callId,
    description: parsed.description, workspace: workspaceRes.canonicalPath, effectiveCwd,
    mode: built.sandboxModeOverride, isolation: parsed.isolation,
    sandboxModeOverride: built.sandboxModeOverride, delegatedApproval: built.delegatedApproval, worktree,
    notice: LOCAL_DELEGATE_NOTICE,
    ...(parsed.deliverableChecks ? { deliverableChecksCount: parsed.deliverableChecks.length, deliverableChecksMode: 'on_completion' } : {}),
  });
}
