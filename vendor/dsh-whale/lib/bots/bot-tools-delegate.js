/**
 * Unified delegation tool (`bot_delegate`) for Wisle Bots (`dsh-bot`).
 *
 * - Local path (`target === 'local'` or omitted): delegates via native Harness
 *   `ctx.subagents.startActivation`, passing `environment: { cwd, agentPreset: 'dsh-bot-worker' }`,
 *   `sandboxModeOverride`, `delegatedApproval`, and optional provisioned Git worktree.
 * - Remote / Cloud / ACP path: routes through `executeWorkStart` behind the same
 *   return contract.
 */
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseAndValidateVerifyCommand } from 'dsh-shared/verify-command';
import {
  NON_OWNER_IM_REFUSAL_TEXT,
  UNATTENDED_REFUSAL_TEXT,
  isNonOwnerImTurn,
  isSessionTainted,
  isUnattendedPulseTurn,
} from '../call-origin.js';
import { BOT_WORKER_PRESET_ID } from '../preset.js';
import { executeWorkStart } from './bot-tools-work.js';
import { watchSubagentSettlement } from './subagent-lifecycle.js';
import { checkSensitiveTurnRefusal, collectKnownWorkspacesSync } from './bot-tools-workspaces.js';
import { readCordisService, unwrapCordisHost } from './cordis-service.js';
import {
  normalizeComparePath,
  resolveBoundWorkspaceContext,
  resolveDefaultLocalBoundCwd,
  validateLocalWorkspaceCwd,
} from './service-projects.js';

export const BOT_DELEGATE_PARAMETERS = Object.freeze({
  description: { type: 'string', description: 'Short task summary/label shown in Task Deck and subagent cards.', required: true },
  prompt: { type: 'string', description: 'Detailed task instructions for the delegated worker.', required: true },
  workspace: { type: 'string', description: 'Target workspace id, title, cloud ref, or absolute local directory path (defaults to bound workspace).' },
  mode: { type: 'string', description: "Execution permission mode: 'read-only' | 'workspace-write' (default 'workspace-write' for interactive owner, 'read-only' required in read-only/Look Around/pulse)." },
  isolation: { type: 'string', description: "Workspace isolation: 'none' | 'worktree' (default 'none'; 'worktree' requires a Git repo and workspace-write mode)." },
  target: { type: 'string', description: "Execution target: 'local' (default native subagent), 'cloud', 'paired-device', 'ssh', 'acp:<agentId>', or a machine ref." },
  model: { type: 'string', description: 'Optional model override for the delegated worker.' },
  verifyCmd: { type: 'string', description: 'Optional verification command (no shell chaining/redirection) for workspace-write tasks.' },
});

const READ_ONLY_DELEGATE_REFUSAL = '当前回合或权限模式仅允许 read-only 只读委派，禁止 workspace-write、worktree 或验证命令写入。';
const DEFAULT_LOCAL_PROVIDER = 'spawn';

/** @param {string} detail */
const okOut = (detail) => ({ ok: true, detail });
/** @param {string} detail */
const errOut = (detail) => ({ ok: false, detail });
/** @param {unknown} v */
const optStr = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');

/** @param {string} raw */
function sanitizeNameHint(raw) {
  const slug = String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 24);
  return slug || 'bot-task';
}

/** @param {any} runtime */
function getHostCtx(runtime) {
  return unwrapCordisHost(runtime).ctx;
}

/** @param {string} verifyCmd */
function validateOptionalVerifyCmd(verifyCmd) {
  if (!verifyCmd) return null;
  try {
    parseAndValidateVerifyCommand(verifyCmd);
    return null;
  } catch (err) {
    const e = /** @type {any} */ (err);
    const code = e && e.code ? e.code : 'invalid_verify_cmd';
    const msg = e && e.message ? e.message : String(err);
    return `${code}: ${msg}`;
  }
}

/** @param {string} rawMode @param {string} rawIso */
function validateModeAndIsolation(rawMode, rawIso) {
  if (rawMode && rawMode !== 'read-only' && rawMode !== 'workspace-write') {
    return `invalid_argument: mode must be "read-only" or "workspace-write" (got "${rawMode}").`;
  }
  if (rawIso !== 'none' && rawIso !== 'worktree') {
    return `invalid_argument: isolation must be "none" or "worktree" (got "${rawIso}").`;
  }
  return null;
}

/** @param {any} args */
function parseDelegateArgs(args) {
  const input = args && typeof args === 'object' ? args : {};
  const description = optStr(input.description);
  if (!description) return { ok: /** @type {const} */ (false), error: 'invalid_argument: description is required.' };
  const prompt = optStr(input.prompt);
  if (!prompt) return { ok: /** @type {const} */ (false), error: 'invalid_argument: prompt is required.' };

  const rawMode = optStr(input.mode).toLowerCase();
  const rawIso = optStr(input.isolation).toLowerCase() || 'none';
  const modeErr = validateModeAndIsolation(rawMode, rawIso);
  if (modeErr) return { ok: /** @type {const} */ (false), error: modeErr };

  const verifyCmd = optStr(input.verifyCmd);
  const verifyErr = validateOptionalVerifyCmd(verifyCmd);
  if (verifyErr) return { ok: /** @type {const} */ (false), error: verifyErr };

  return {
    ok: /** @type {const} */ (true),
    description,
    prompt,
    workspace: optStr(input.workspace),
    mode: /** @type {'read-only' | 'workspace-write'} */ (rawMode || 'workspace-write'),
    explicitMode: Boolean(rawMode),
    isolation: /** @type {'none' | 'worktree'} */ (rawIso),
    target: optStr(input.target) || 'local',
    model: optStr(input.model),
    verifyCmd,
  };
}

/**
 * Resolve a requested workspace string against known workspaces, workspaceRegistry,
 * or an explicit local path, enforcing `validateLocalWorkspaceCwd`.
 * @param {any} runtime
 * @param {any} caller
 * @param {string} rawWorkspace
 * @returns {{ ok: true, canonicalPath: string } | { ok: false, error: string }}
 */
function resolveLocalWorkspace(runtime, caller, rawWorkspace) {
  const { dshHome: hostDshHome } = unwrapCordisHost(runtime);
  const dshHome = String(hostDshHome ?? process.env.DSH_HOME ?? '').trim();
  if (!rawWorkspace) {
    const bound = resolveBoundWorkspaceContext(runtime, caller.bot, { dshHome });
    if (bound?.needsRebind) {
      return { ok: false, error: `workspace_needs_rebind: Bound workspace "${bound.id}" needs rebind (${bound.rebindReason}).` };
    }
    const defaultCwd = resolveDefaultLocalBoundCwd(runtime, caller.bot, { dshHome });
    if (!defaultCwd) {
      return { ok: false, error: 'workspace_required: No bound local workspace. Call bot_list_workspaces first and pass workspace.' };
    }
    return { ok: true, canonicalPath: defaultCwd };
  }

  if (rawWorkspace.startsWith('cloud:')) {
    return { ok: false, error: 'invalid_workspace: Cloud workspace refs require target="cloud" (not local).' };
  }

  const known = collectKnownWorkspacesSync(runtime, caller.bot, { includeLegacy: true, limit: 100, dshHome }).workspaces;
  const matched = findMatchingKnownWorkspace(known, rawWorkspace);
  if (matched) {
    if (matched.kind === 'cloud' || !matched.path) {
      return { ok: false, error: `workspace_unavailable: Workspace "${rawWorkspace}" has no valid local directory.` };
    }
    const checked = validateLocalWorkspaceCwd(matched.path, { dshHome });
    return checked.ok ? { ok: true, canonicalPath: checked.canonicalPath } : { ok: false, error: `${checked.code}: ${checked.error}` };
  }

  const fromReg = resolveBoundWorkspaceContext(runtime, rawWorkspace, { dshHome });
  if (fromReg && !fromReg.needsRebind && fromReg.kind !== 'cloud' && fromReg.path) {
    const checked = validateLocalWorkspaceCwd(fromReg.path, { dshHome });
    return checked.ok ? { ok: true, canonicalPath: checked.canonicalPath } : { ok: false, error: `${checked.code}: ${checked.error}` };
  }

  if (!path.isAbsolute(rawWorkspace)) {
    return { ok: false, error: `workspace_not_found: Unknown workspace "${rawWorkspace}". Call bot_list_workspaces to inspect known workspaces.` };
  }
  const checked = validateLocalWorkspaceCwd(rawWorkspace, { dshHome });
  return checked.ok ? { ok: true, canonicalPath: checked.canonicalPath } : { ok: false, error: `${checked.code}: ${checked.error}` };
}

/** @param {any[]} known @param {string} rawWorkspace */
function findMatchingKnownWorkspace(known, rawWorkspace) {
  const lower = rawWorkspace.toLowerCase();
  const normCandidate = path.isAbsolute(rawWorkspace) ? normalizeComparePath(rawWorkspace) : null;
  for (const item of known) {
    if (item.id === rawWorkspace || item.registryId === rawWorkspace || item.worktreeId === rawWorkspace) return item;
    if (normCandidate && item.path && normalizeComparePath(item.path) === normCandidate) return item;
  }
  const titleHits = known.filter((item) => typeof item.title === 'string' && item.title.toLowerCase() === lower);
  return titleHits.length === 1 ? titleHits[0] : null;
}

/** @param {any} subagents */
function pickLocalProvider(subagents) {
  if (typeof subagents?.providers === 'function') {
    const list = subagents.providers();
    if (Array.isArray(list)) {
      if (list.some((p) => p?.name === DEFAULT_LOCAL_PROVIDER)) return DEFAULT_LOCAL_PROVIDER;
      const local = list.find((p) => p?.local === true || p?.continuable === true);
      if (local?.name) return String(local.name);
    }
  }
  return DEFAULT_LOCAL_PROVIDER;
}

/**
 * Provision an isolated Git worktree for `startActivation` using Harness's helper
 * (or an injected test double).
 * @param {string} cwd
 * @param {{ nameHint: string, signal?: AbortSignal, options?: any, subagents?: any }} opts
 */
async function provisionSubagentWorktree(cwd, opts) {
  const creator = opts.options?.createSubagentWorktree ?? opts.subagents?.createIsolatedWorktree;
  if (typeof creator === 'function') {
    return creator(cwd, { nameHint: opts.nameHint, baseMode: 'head', signal: opts.signal });
  }
  const mod = await import('@deepseek-ai/dsh-subagent');
  if (typeof mod.createIsolatedSubagentWorktree !== 'function') {
    throw new Error('Harness @deepseek-ai/dsh-subagent does not expose createIsolatedSubagentWorktree.');
  }
  return mod.createIsolatedSubagentWorktree(cwd, {
    nameHint: opts.nameHint,
    baseMode: 'head',
    signal: opts.signal,
  });
}

/** @param {any} spec @param {{ options?: any, subagents?: any }} opts */
async function rollbackSubagentWorktree(spec, opts) {
  if (!spec) return;
  const rollback = opts.options?.rollbackSubagentWorktree ?? opts.subagents?.rollbackIsolatedWorktree;
  if (typeof rollback === 'function') {
    await rollback(spec);
    return;
  }
  const mod = await import('@deepseek-ai/dsh-subagent');
  if (typeof mod.rollbackIsolatedSubagentWorktree === 'function') {
    await mod.rollbackIsolatedSubagentWorktree(spec);
  }
}

/** @param {any} runtime @param {any} linkage @param {any} started @param {any} worktreeSpec @param {(r: any, t: string, e: unknown, m?: any) => void} reportError */
function recordDelegationLinkage(runtime, linkage, started, worktreeSpec, reportError) {
  try {
    if (typeof runtime?.recordDelegationLinkage === 'function') {
      runtime.recordDelegationLinkage(linkage);
    }
    if (runtime && typeof runtime === 'object') {
      if (!(runtime.delegationLinks instanceof Map)) runtime.delegationLinks = new Map();
      runtime.delegationLinks.set(linkage.childId, linkage);
      if (linkage.callId) runtime.delegationLinks.set(`call:${linkage.callId}`, linkage);
    }
    if (worktreeSpec && typeof runtime?.workStore?.upsertWorktreeRecord === 'function') {
      runtime.workStore.upsertWorktreeRecord({
        dispatchId: linkage.childId,
        botId: linkage.botId,
        repoRoot: worktreeSpec.repoRoot,
        worktreePath: worktreeSpec.path,
        branchName: worktreeSpec.branch,
        baseSha: worktreeSpec.baseCommit,
        status: 'active',
      });
    }
  } catch (err) {
    reportError(runtime, 'bot_delegate:linkage', err, { childId: linkage.childId });
  }

  if (started?.result && typeof started.result.then === 'function') {
    started.result.then((/** @type {any} */ res) => {
      const wtStatus = res?.worktree?.status;
      if (linkage.worktree && (wtStatus === 'retained' || wtStatus === 'cleaned')) {
        linkage.worktree.status = wtStatus;
        try {
          runtime?.workStore?.upsertWorktreeRecord?.({
            dispatchId: linkage.childId,
            botId: linkage.botId,
            repoRoot: worktreeSpec?.repoRoot,
            worktreePath: worktreeSpec?.path,
            branchName: worktreeSpec?.branch,
            baseSha: worktreeSpec?.baseCommit,
            status: wtStatus,
          });
        } catch (err) {
          reportError(runtime, 'bot_delegate:worktree-settle', err, { childId: linkage.childId });
        }
      }
    }, (/** @type {any} */ err) => {
      reportError(runtime, 'bot_delegate:settlement', err, { childId: linkage.childId });
    });
  }
}

/** @param {string} prompt @param {string} verifyCmd */
function composeChildPrompt(prompt, verifyCmd) {
  if (!verifyCmd) return prompt;
  return `${prompt}\n\nBefore finishing, run this verification command and report its exit status and output:\n\`${verifyCmd}\``;
}

/** @param {any} runtime @param {any} exec @param {any} options */
function resolveLocalSubagentRuntime(runtime, exec, options) {
  const parentAgent = exec ? (exec.agent ?? null) : null;
  const subagents = (options && options.subagents)
    || readCordisService(parentAgent ? parentAgent.ctx : null, 'subagents')
    || readCordisService(getHostCtx(runtime), 'subagents');
  if (!subagents || typeof subagents.startActivation !== 'function') {
    return { ok: /** @type {const} */ (false), error: 'subagents_unavailable: Harness subagents.startActivation service is unavailable.' };
  }
  if (!parentAgent) {
    return { ok: /** @type {const} */ (false), error: 'parent_agent_unavailable: Active parent agent is required for local subagent delegation.' };
  }
  return { ok: /** @type {const} */ (true), subagents, parentAgent };
}

/** @param {any} parsed @param {any} state @param {any} params */
function buildLocalActivationSpec(parsed, state, params) {
  const { subagents, parentAgent, effectiveCwd, signal, worktreeSpec, options } = params;
  const sandboxModeOverride = (parsed.mode === 'read-only' || state.isUnattended || state.isLookAround || state.isBotReadOnly)
    ? 'read-only'
    : 'workspace-write';
  const delegatedApproval = !state.isUnattended && !state.isLookAround && !state.isTainted;
  const environment = {
    cwd: effectiveCwd,
    agentPreset: BOT_WORKER_PRESET_ID,
    ...(state.isTainted ? { tainted: true } : {}),
  };
  const provider = (options && options.localSubagentProvider) || pickLocalProvider(subagents);
  const spec = {
    provider,
    label: parsed.description,
    parent: parentAgent,
    prompt: [{ type: 'text', text: composeChildPrompt(parsed.prompt, parsed.verifyCmd) }],
    signal,
    delivery: 'parent',
    environment,
    sandboxModeOverride,
    delegatedApproval,
    ...(worktreeSpec ? { worktree: worktreeSpec } : {}),
    ...(parsed.model ? { agentOptions: { model: parsed.model } } : {}),
  };
  return { spec, sandboxModeOverride, delegatedApproval };
}

/** @param {any} worktreeSpec */
function projectWorktreeSummary(worktreeSpec) {
  if (!worktreeSpec) return null;
  return {
    path: worktreeSpec.path,
    branch: worktreeSpec.branch,
    baseCommit: worktreeSpec.baseCommit,
    repoRoot: worktreeSpec.repoRoot,
    status: 'active',
  };
}

/** @param {any} subagents @param {any} spec @param {any} worktreeSpec @param {any} ctxInfo */
async function startActivationWithRollback(subagents, spec, worktreeSpec, ctxInfo) {
  try {
    return { ok: /** @type {const} */ (true), started: await subagents.startActivation(spec) };
  } catch (err) {
    if (worktreeSpec) {
      try {
        await rollbackSubagentWorktree(worktreeSpec, { options: ctxInfo.options, subagents });
      } catch (rbErr) {
        ctxInfo.reportToolAsyncError(ctxInfo.runtime, 'bot_delegate:worktree-rollback', rbErr, { path: worktreeSpec.path });
      }
    }
    const e = /** @type {any} */ (err);
    const code = e && e.code ? e.code : 'delegate_start_failed';
    const msg = e && e.message ? e.message : String(err);
    return { ok: /** @type {const} */ (false), error: `${code}: ${msg}` };
  }
}

/**
 * Execute local native subagent delegation via Harness `ctx.subagents.startActivation`.
 * @param {any} runtime
 * @param {any} caller
 * @param {any} parsed
 * @param {any} state
 * @param {any} deps
 */
/**
 * Same-task dedup within this parent chat: an open subagent with an identical
 * normalized title means the model re-delegated instead of continuing it.
 * @param {any} runtime @param {any} caller @param {any} parsed
 */
function findDuplicateDelegation(runtime, caller, parsed) {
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

/** @param {any} runtime @param {any} caller @param {any} existing @param {any} parsed */
function duplicateDelegationResult(runtime, caller, existing, parsed) {
  void runtime; void caller;
  return okOut(JSON.stringify({
    ok: true, kind: 'local', target: 'local', childId: existing.childSessionId, name: existing.title,
    deduplicated: true, description: parsed.description,
    notice: '已有同一事的子代理在跑，没有重复新开。要补充或纠正请用 bot_worker_send 发给它；然后正常结束本轮。',
  }));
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
 * Two write delegations conflict when they share one git working tree — not
 * only when their cwds are byte-identical. A subagent delegated at a repo root
 * conflicts with a new write delegation anywhere inside that same worktree
 * (and vice versa); a subagent already isolated into its own managed worktree
 * never conflicts with the shared tree it forked from.
 * @param {any} row @param {string} targetTreeRoot
 */
function rowSharesWorktree(row, targetTreeRoot) {
  if (row.mode === 'read-only' || row.sandboxMode === 'read-only') return false;
  // A row already isolated into a managed worktree owns that tree alone.
  if (row.worktreePath) return false;
  const rowCwd = row.effectiveCwd ?? row.cwd ?? '';
  if (!rowCwd) return false;
  return resolveGitWorktreeRootSync(rowCwd) === targetTreeRoot;
}

/**
 * Concurrent write tasks in the same repository must not share one working
 * tree: when an open write-capable subagent already works this git worktree,
 * the new write delegation automatically isolates into its own Git worktree.
 * @param {any} runtime @param {any} caller @param {string} targetPath
 */
function hasOpenWriteConflict(runtime, caller, targetPath) {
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
 * @param {any} runtime @param {any} caller @param {any} parsed @param {any} workspaceRes
 * @param {any} subRt @param {any} signal @param {any} options
 */
async function provisionDelegationWorktree(runtime, caller, parsed, workspaceRes, subRt, signal, options) {
  let autoWorktree = false;
  if (parsed.isolation !== 'worktree' && parsed.mode !== 'read-only') {
    autoWorktree = hasOpenWriteConflict(runtime, caller, workspaceRes.canonicalPath);
  }
  if (parsed.isolation !== 'worktree' && !autoWorktree) return { ok: true, worktreeSpec: null };
  try {
    const worktreeSpec = await provisionSubagentWorktree(workspaceRes.canonicalPath, {
      nameHint: sanitizeNameHint(parsed.description), signal, options, subagents: subRt.subagents,
    });
    return { ok: true, worktreeSpec };
  } catch (err) {
    // Explicit or automatic: when isolation is required and cannot be provided,
    // the delegation must not proceed into the shared tree. Failing closed is
    // what keeps two write-capable subagents out of one working directory; the
    // error is returned to the bot so it can report or retry instead of
    // silently corrupting the checkout.
    const e = /** @type {any} */ (err);
    const reason = (e && e.message) || String(err);
    return {
      ok: false,
      error: autoWorktree
        ? `worktree_create_failed: 检测到同仓库已有写入子代理在跑，需要隔离到新 worktree，但创建失败（${reason}）。任务未派出，请稍候重试或先处理在跑的子代理。`
        : `worktree_create_failed: ${reason}`,
    };
  }
}

/** @param {any} linkage @param {any} started @param {any} worktreeSpec @param {any} built @param {any} parsed @param {any} workspaceRes @param {string} effectiveCwd */
function buildSubagentRegistrationRow(linkage, started, worktreeSpec, built, parsed, workspaceRes, effectiveCwd) {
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
function serializeDelegation(botId, fn) {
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

/**
 * @param {any} runtime @param {any} caller @param {any} parsed @param {any} state @param {any} deps
 */
async function executeLocalDelegationSerialized(runtime, caller, parsed, state, deps) {
  const { exec, options, reportToolAsyncError } = deps;
  const workspaceRes = resolveLocalWorkspace(runtime, caller, parsed.workspace);
  if (!workspaceRes.ok) return errOut(workspaceRes.error);

  const duplicate = findDuplicateDelegation(runtime, caller, parsed);
  if (duplicate) return duplicateDelegationResult(runtime, caller, duplicate, parsed);

  const subRt = resolveLocalSubagentRuntime(runtime, exec, options);
  if (!subRt.ok) return errOut(subRt.error);

  const signal = (exec && exec.signal) || new AbortController().signal;
  const wt = await provisionDelegationWorktree(runtime, caller, parsed, workspaceRes, subRt, signal, options);
  if (!wt.ok) return errOut(String(wt.error ?? 'worktree_create_failed'));
  const worktreeSpec = wt.worktreeSpec;

  const effectiveCwd = (worktreeSpec && (worktreeSpec.childCwd || worktreeSpec.path)) || workspaceRes.canonicalPath;
  const built = buildLocalActivationSpec(parsed, state, {
    subagents: subRt.subagents, parentAgent: subRt.parentAgent, effectiveCwd, signal, worktreeSpec, options,
  });
  const launch = await startActivationWithRollback(subRt.subagents, built.spec, worktreeSpec, { runtime, options, reportToolAsyncError });
  if (!launch.ok) return errOut(launch.error);

  const started = launch.started;
  const callId = exec ? (exec.callId ?? null) : null;
  const childName = started.name ?? started.childId;
  const worktree = projectWorktreeSummary(worktreeSpec);
  const linkage = {
    callId, childId: started.childId, name: childName, botId: caller.bot.id, parentSessionId: caller.sessionId,
    description: parsed.description, workspace: workspaceRes.canonicalPath, effectiveCwd,
    mode: built.sandboxModeOverride, isolation: parsed.isolation, target: 'local',
    sandboxModeOverride: built.sandboxModeOverride, delegatedApproval: built.delegatedApproval,
    tainted: state.isTainted, worktree, createdAt: Date.now(),
  };
  recordDelegationLinkage(runtime, linkage, started, worktreeSpec, reportToolAsyncError);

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

  return okOut(JSON.stringify({
    ok: true, kind: 'local', target: 'local', childId: started.childId, name: childName, callId,
    description: parsed.description, workspace: workspaceRes.canonicalPath, effectiveCwd,
    mode: built.sandboxModeOverride, isolation: parsed.isolation,
    sandboxModeOverride: built.sandboxModeOverride, delegatedApproval: built.delegatedApproval, worktree,
    notice: '\u4efb\u52a1\u5df2\u6d3e\u51fa\u3002\u7528\u4e00\u53e5\u8bdd\u544a\u8bc9\u7528\u6237\u4ea4\u7ed9\u4e86\u8c01\uff0c\u7136\u540e\u6b63\u5e38\u7ed3\u675f\u672c\u8f6e\uff0c\u4e0d\u8981\u7b49\u5f85\u3001\u4e0d\u8981\u8f6e\u8be2\u3001\u4e0d\u8981\u81ea\u5df1\u91cd\u505a\uff1b\u5b8c\u6210\u540e\u7cfb\u7edf\u4f1a\u81ea\u52a8\u53eb\u9192\u4f60\u6838\u5bf9\u7ed3\u679c\u3002',
  }));
}


/**
 * Local write delegations for one bot run one at a time so the same-worktree
 * conflict check stays accurate against rows registered by earlier parallel
 * delegations (see serializeDelegation).
 * @param {any} runtime @param {any} caller @param {any} parsed @param {any} state @param {any} deps
 */
function executeLocalDelegation(runtime, caller, parsed, state, deps) {
  if (parsed.mode === 'read-only') {
    // Read-only workers never write, so they neither need isolation nor contend
    // for the shared tree — no need to queue them behind write delegations.
    return executeLocalDelegationSerialized(runtime, caller, parsed, state, deps);
  }
  return serializeDelegation(caller?.bot?.id, () => executeLocalDelegationSerialized(runtime, caller, parsed, state, deps));
}

/** @param {string} raw */
function parseWorkExecutionJson(raw) {
  try { return JSON.parse(raw); } catch { return { raw }; }
}

/**
 * @param {any} runtime
 * @param {any} caller
 * @param {any} parsed
 * @param {boolean} isAcp
 * @returns {{ ok: true, localCwd: string | undefined } | { ok: false, error: string }}
 */
function resolveRemoteLocalCwd(runtime, caller, parsed, isAcp) {
  const needsLocal = isAcp || (parsed.workspace && !parsed.workspace.startsWith('cloud:') && path.isAbsolute(parsed.workspace));
  if (!needsLocal) return { ok: true, localCwd: undefined };
  const resolved = resolveLocalWorkspace(runtime, caller, parsed.workspace);
  return resolved.ok ? { ok: true, localCwd: resolved.canonicalPath } : resolved;
}

/** @param {any} parsed @param {boolean} isAcp @param {string | null} acpAgent @param {string | undefined} localCwd */
function buildRemoteWorkArgs(parsed, isAcp, acpAgent, localCwd) {
  const lowTarget = parsed.target.toLowerCase();
  const isCloudTarget = !isAcp && (lowTarget === 'cloud' || lowTarget.startsWith('cloud:'));
  const useWorktree = parsed.isolation === 'worktree' || isCloudTarget;
  /** @type {Record<string, any>} */
  const workArgs = {
    machine: isAcp ? 'local' : parsed.target,
    into: useWorktree ? 'new-worktree' : 'same-folder',
    useWorktree,
    title: parsed.description,
    prompt: parsed.prompt,
  };
  if (acpAgent) workArgs.workerAgent = acpAgent;
  if (parsed.model) workArgs.workerModel = parsed.model;
  if (localCwd) workArgs.cwd = localCwd;
  else if (parsed.workspace) workArgs.workspaceRef = parsed.workspace;
  if (parsed.verifyCmd) workArgs.verifyCmd = parsed.verifyCmd;
  return workArgs;
}

/**
 * Route remote / cloud / ACP targets through `executeWorkStart` behind the
 * unified `bot_delegate` response contract.
 * @param {any} runtime
 * @param {any} caller
 * @param {any} parsed
 * @param {any} deps
 */
async function executeRemoteOrAcpDelegation(runtime, caller, parsed, deps) {
  const isAcp = parsed.target.toLowerCase().startsWith('acp:');
  const acpAgent = isAcp ? parsed.target.slice(4).trim() : null;
  if (isAcp && !acpAgent) return errOut('invalid_argument: ACP target must specify an agent id (e.g. "acp:claude-code").');

  const cwdRes = resolveRemoteLocalCwd(runtime, caller, parsed, isAcp);
  if (!cwdRes.ok) return errOut(cwdRes.error);

  const workRes = await executeWorkStart(runtime, caller, buildRemoteWorkArgs(parsed, isAcp, acpAgent, cwdRes.localCwd), deps);
  if (!workRes || !workRes.ok) return workRes;

  const execution = parseWorkExecutionJson(workRes.detail);
  const dispatchId = execution.dispatchId || null;
  const executionId = execution.executionId || null;
  return okOut(JSON.stringify({
    ok: true, kind: isAcp ? 'acp' : 'remote', target: parsed.target,
    childId: dispatchId || executionId, dispatchId, executionId,
    callId: deps.exec ? (deps.exec.callId ?? null) : null,
    description: parsed.description, workspace: cwdRes.localCwd ?? (parsed.workspace || null),
    mode: parsed.mode, isolation: parsed.isolation, execution,
  }));
}

/** @param {any} caller @param {any} exec */
function isLookAroundTurn(caller, exec) {
  const cKind = caller ? caller.kind : '';
  const chatKind = caller && caller.chat ? caller.chat.kind : '';
  const eKind = exec && exec.caller ? exec.caller.kind : '';
  const sKind = exec ? exec.sessionKind : '';
  return cKind === 'look-around' || chatKind === 'look-around' || eKind === 'look-around' || sKind === 'look-around';
}

/** @param {any} exec @param {any} options */
function checkDelegateSensitivity(exec, options) {
  if (!options || !options.allowTaintedReadOnly) return checkSensitiveTurnRefusal(exec);
  if (isNonOwnerImTurn(exec)) {
    return errOut(JSON.stringify({ ok: false, code: 'BOT_NON_OWNER_IM_BLOCKED', error: NON_OWNER_IM_REFUSAL_TEXT }));
  }
  return null;
}

/** @param {any} caller @param {any} exec */
function buildDelegateTurnState(caller, exec) {
  const sessionHolder = exec ? (exec.agent ?? exec.session ?? exec) : null;
  return {
    isUnattended: isUnattendedPulseTurn(exec),
    isLookAround: isLookAroundTurn(caller, exec),
    isBotReadOnly: Boolean(caller && caller.bot && caller.bot.permissionMode === 'read-only'),
    isTainted: isSessionTainted(sessionHolder),
  };
}

/**
 * Execute `bot_delegate` with sensitivity, unattended/read-only, and boundary checks.
 * @param {any} runtime
 * @param {any} caller
 * @param {any} args
 * @param {any} deps
 */
export async function executeBotDelegate(runtime, caller, args, deps) {
  const refused = checkDelegateSensitivity(deps.exec, deps.options);
  if (refused) return refused;

  const parsed = parseDelegateArgs(args);
  if (!parsed.ok) return errOut(parsed.error);

  const state = buildDelegateTurnState(caller, deps.exec);
  const isRestricted = state.isUnattended || state.isLookAround || state.isBotReadOnly || state.isTainted;
  const isWriteRequest = parsed.mode !== 'read-only' || parsed.isolation === 'worktree' || Boolean(parsed.verifyCmd);
  const restrictedMsg = state.isUnattended ? UNATTENDED_REFUSAL_TEXT : READ_ONLY_DELEGATE_REFUSAL;

  if (isWriteRequest && isRestricted) return errOut(restrictedMsg);
  if (parsed.mode === 'read-only' && (parsed.isolation === 'worktree' || parsed.verifyCmd)) {
    return errOut('invalid_argument: isolation="worktree" and verifyCmd require mode="workspace-write".');
  }
  if (parsed.target.toLowerCase() === 'local') {
    return executeLocalDelegation(runtime, caller, parsed, state, deps);
  }
  if (isRestricted) return errOut(restrictedMsg);
  return executeRemoteOrAcpDelegation(runtime, caller, parsed, deps);
}

/**
 * Build the `bot_delegate` tool definition.
 * @param {() => any} getRuntime
 * @param {any} deps
 */
export function buildDelegateTools(getRuntime, deps) {
  const {
    options,
    resolveCallerBot,
    requireConfirm,
    resolveWorktreeRunner,
    resolveItemUid,
    botHomeDir,
    reportToolAsyncError,
    makeTool,
    timeoutMs,
  } = deps;
  return [
    makeTool(
      'bot_delegate',
      'Delegate code exploration, search, edits, shell commands, or test runs to an isolated subagent worker (local native subagent by default, or remote/cloud/ACP target). Pass workspace from bot_list_workspaces or Known Workspaces.',
      BOT_DELEGATE_PARAMETERS,
      async (/** @type {any} */ args, /** @type {any} */ exec) => {
        const runtime = getRuntime();
        if (!runtime) return errOut('Bots runtime unavailable.');
        const caller = resolveCallerBot(runtime, exec);
        if (!caller?.bot) return errOut('Caller bot context unavailable.');
        return executeBotDelegate(runtime, caller, args, {
          options,
          exec,
          requireConfirm,
          resolveWorktreeRunner,
          resolveItemUid,
          botHomeDir,
          reportToolAsyncError,
        });
      },
      timeoutMs,
    ),
  ];
}
