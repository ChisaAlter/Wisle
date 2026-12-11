/**
 * `bot_work_start` execution helper: validates multi-machine carrier constraints
 * (`local | cloud | paired-device | ssh`), `cwd` / `workspaceRef` safety boundaries,
 * `verifyCmd` / structured `verifyArgv`, enforces desktop human confirmation,
 * and dispatches coding workers through the unified `execution-engine.js` (`submitExecution`).
 */
import { resolveWorkerTarget } from './acp-worker-bridge.js';
import {
  assertMultimachineSpecRules,
  resolveMachineTarget,
  resolveStructuredVerifyArgv,
} from './execution-carriers.js';
import { createExecutionEngine } from './execution-engine.js';
import { botMetaDir } from './fs-home.js';
import { parseAndValidateVerifyCommand, validateWorkerCwd } from './worktree-runner.js';

export const BOT_WORK_START_PARAMETERS = Object.freeze({
  requestId: { type: 'string', description: 'Optional idempotency request identifier scoped to this bot.' },
  machine: { type: 'string', description: 'Target execution carrier: local | cloud | paired-device | ssh (or machineRef).' },
  machineId: { type: 'string', description: 'Optional target machine identifier / ref.' },
  machineSize: { type: 'string', description: 'Optional cloud sandbox size (allowed ONLY when machine="cloud").' },
  workspaceRef: { type: 'string', description: 'Target workspace reference (used for remote/cloud carriers or as cwd fallback).' },
  workspaceRefs: { type: 'array', description: 'Optional multi-repo workspace refs (forbids into="same-folder").' },
  multiRepo: { type: 'boolean', description: 'Whether dispatch spans multiple repositories (forbids into="same-folder").' },
  cwd: { type: 'string', description: 'Absolute path to target project repository (required for local/cloud diff verification).' },
  into: { type: 'string', description: 'Workspace mode: new-worktree | same-folder (default new-worktree).' },
  baseRef: { type: 'string', description: 'Optional Git base ref for worktree creation (forbids into="same-folder").' },
  branchName: { type: 'string', description: 'Optional target branch name for new-worktree mode.' },
  prompt: { type: 'string', description: 'Task instructions for the coding worker.', required: true },
  itemUid: { type: 'string', description: 'Optional Work Item uid or #number to link and verify.' },
  title: { type: 'string', description: 'Optional worker title.' },
  doneMeans: { type: 'string', description: 'Acceptance criteria for the coding worker.' },
  verifyProfileId: { type: 'string', description: 'Optional allowlisted verification profile id.' },
  verifyCmd: { type: 'string', description: 'Optional command (no shell chaining/redirection) to empirically verify worker output.' },
  verifyArgv: { type: 'array', description: 'Structured verification argv[] (no shell binary/chaining; used by paired-device/ssh).' },
  workerAgent: { type: 'string', description: 'Optional coding worker runtime: omit or "wisle-core" for native worker, or pass an enabled ACP agent id.' },
  workerModel: { type: 'string', description: 'Optional model id for the selected ACP coding worker.' },
  useWorktree: { type: 'boolean', description: 'Isolate inside a detached Git worktree when cwd is a Git repo (default true).' },
  keepWorktree: { type: 'boolean', description: 'Keep the isolated worktree after completion (default false).' },
  estimatedUsd: { type: 'number', description: 'Optional estimated USD cost for upfront in-flight budget reservation.' },
  awaitCompletion: { type: 'boolean', description: 'Wait for worker turn and verification before returning (default false).' },
});

/** @param {string} detail */
const okOut = (detail) => ({ ok: true, detail });
/** @param {string} detail */
const errOut = (detail) => ({ ok: false, detail });
/** @param {unknown} v */
const optStr = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** @param {any} runtime @param {any} caller @param {any} args @param {any} target @param {any} worktreeRunner @param {any} validated @param {any} exec @param {(req: any, exec: any) => Promise<any>} requireConfirm */
async function confirmWorkStart(runtime, caller, args, target, worktreeRunner, validated, exec, requireConfirm) {
  const { safeCwd, verifyCmd, verifyArgv, machine, into } = validated;
  const wantsWorktree = into === 'new-worktree';
  if (machine.machineKind === 'local') {
    const repo = typeof worktreeRunner.detectGitRepository === 'function'
      ? await worktreeRunner.detectGitRepository(safeCwd).catch(() => ({ isGitRepo: false, repoRoot: null, headSha: null }))
      : { isGitRepo: false, repoRoot: null, headSha: null };
    if (wantsWorktree && (!repo.isGitRepo || !repo.repoRoot)) {
      return errOut(`无法在非 Git 目录创建隔离 Worktree：${safeCwd}（如需直写原目录，请显式指定 useWorktree=false）。`);
    }
    if (wantsWorktree && !repo.headSha) {
      return errOut(`无法在无提交（unborn HEAD）的 Git 仓库创建隔离 Worktree：${safeCwd}。`);
    }
  }
  const modeLabel = wantsWorktree
    ? '隔离 Git Worktree'
    : '非隔离直写原目录（已显式请求直写模式，将直接修改原目录）';
  const workerLabel = machine.machineKind !== 'local'
    ? `${machine.machineKind} (${machine.machineRef}${args.machineSize ? ` · ${args.machineSize}` : ''})`
    : (target.kind === 'acp'
      ? `${target.agentName} (ACP${target.model ? ` · 模型: ${target.model}` : ''})`
      : 'Wisle Core (Native)');
  const prompt = String(args.prompt ?? '').trim();
  const verifyDisplay = verifyCmd || (Array.isArray(verifyArgv) ? verifyArgv.join(' ') : '');
  return requireConfirm({
    tool: 'bot_work_start',
    action: 'start',
    effect: 'code',
    summary: `${caller.bot.name} 请求派发编码 Worker：${workerLabel}（${modeLabel}）`,
    details: [
      `编码 Worker: ${workerLabel}`,
      ...(machine.machineKind === 'local' && target.kind === 'acp' && target.model ? [`模型: ${target.model}`] : []),
      `工作目录: ${safeCwd}`,
      `运行模式: ${modeLabel}`,
      ...(verifyDisplay ? [`验证命令: ${verifyDisplay}`] : []),
      `任务说明: ${prompt.slice(0, 300)}`,
    ].join('\n').slice(0, 600),
  }, exec);
}

/** @param {any} runtime @param {any} worktreeRunner @param {string} cwd @param {string} machineKind */
function validateSafeCwdForCarrier(runtime, worktreeRunner, cwd, machineKind) {
  if (machineKind !== 'local' && machineKind !== 'cloud') return { ok: true, safeCwd: cwd };
  try {
    const safeCwd = typeof worktreeRunner.validateWorkerCwd === 'function'
      ? worktreeRunner.validateWorkerCwd(cwd)
      : validateWorkerCwd(cwd, { metaRoot: botMetaDir(runtime.dshHome), dshHome: runtime.dshHome });
    return { ok: true, safeCwd: String(safeCwd) };
  } catch (error) {
    return { ok: false, error: String(/** @type {any} */ (error)?.message ?? error) };
  }
}

/** @param {any} args */
function validateVerifyArguments(args) {
  const verifyCmd = optStr(args.verifyCmd) ?? '';
  if (verifyCmd) {
    const verifyCheck = parseAndValidateVerifyCommand(verifyCmd);
    if (!verifyCheck.ok) return { ok: false, code: 'invalid_verify_cmd', error: verifyCheck.error || 'Invalid verifyCmd.' };
  }
  try {
    const verifyArgv = resolveStructuredVerifyArgv(args.verifyArgv, verifyCmd || null);
    return { ok: true, verifyCmd, verifyArgv };
  } catch (error) {
    const e = /** @type {any} */ (error);
    return { ok: false, code: e?.code || 'invalid_verify_argv', error: String(e?.message ?? error) };
  }
}

/**
 * @param {any} runtime
 * @param {any} worktreeRunner
 * @param {any} args
 * @returns {Record<string, any>}
 */
function validateWorkStartInputs(runtime, worktreeRunner, args) {
  const workspaceRef = optStr(args.workspaceRef);
  const cwd = String(args.cwd ?? workspaceRef ?? '').trim();
  const prompt = String(args.prompt ?? '').trim();
  if (!cwd || !prompt) return { ok: false, error: 'cwd (or workspaceRef) and prompt are required.' };

  let machine;
  try { machine = resolveMachineTarget(args); }
  catch (error) {
    const e = /** @type {any} */ (error);
    return { ok: false, code: e?.code || 'invalid_machine', error: String(e?.message ?? error) };
  }

  const into = optStr(args.into) || (args.useWorktree === false ? 'same-folder' : 'new-worktree');
  const machineSize = optStr(args.machineSize);
  const baseRef = optStr(args.baseRef);
  try {
    assertMultimachineSpecRules({
      machineKind: machine.machineKind, machineSize, into, baseRef,
      multiRepo: args.multiRepo, repos: args.repos, workspaceRefs: args.workspaceRefs,
    });
  } catch (error) {
    const e = /** @type {any} */ (error);
    return { ok: false, code: e?.code || 'invalid_argument', error: String(e?.message ?? error) };
  }

  const cwdRes = validateSafeCwdForCarrier(runtime, worktreeRunner, cwd, machine.machineKind);
  if (!cwdRes.ok) return cwdRes;
  const verifyRes = validateVerifyArguments(args);
  if (!verifyRes.ok) return verifyRes;

  return {
    ok: true, cwd, safeCwd: cwdRes.safeCwd, workspaceRef,
    verifyCmd: verifyRes.verifyCmd, verifyArgv: verifyRes.verifyArgv,
    machine, into, machineSize, baseRef,
  };
}

/** @param {any[]} candidates */
function pickFirstDefined(candidates) {
  for (const c of candidates) {
    if (c !== undefined && c !== null) return c;
  }
  return undefined;
}

/** @param {any} runtime @param {any} bot @param {any} tc */
function resolveTrustedSpaceId(runtime, bot, tc) {
  const ctxSpace = typeof runtime?.ctx?.get === 'function' ? runtime.ctx.get('cloudSpaceId') : null;
  return optStr(runtime?.spaceId) || optStr(bot.spaceId) || optStr(ctxSpace) || optStr(tc.spaceId) || undefined;
}

/** @param {any} runtime @param {string} method @param {string} botId */
function callRuntimePolicyGetter(runtime, method, botId) {
  return typeof runtime?.[method] === 'function' ? runtime[method](botId) : undefined;
}

/** @param {any} runtime @param {any} caller @param {any} exec @param {any} options */
function resolveTrustedWorkPolicies(runtime, caller, exec, options) {
  const tc = exec?.trustedContext ?? {};
  const bot = caller?.bot ?? {};
  const opts = options ?? {};
  const botId = bot.id;
  return {
    spaceId: resolveTrustedSpaceId(runtime, bot, tc),
    pathPrefixes: pickFirstDefined([tc.pathPrefixes, bot.pathPrefixes, callRuntimePolicyGetter(runtime, 'getDevicePathPrefixes', botId), opts.pathPrefixes]),
    commandPrefixes: pickFirstDefined([tc.commandPrefixes, bot.commandPrefixes, callRuntimePolicyGetter(runtime, 'getDeviceCommandPrefixes', botId), opts.commandPrefixes]),
    sealPolicy: pickFirstDefined([tc.sealPolicy, bot.sealPolicy, callRuntimePolicyGetter(runtime, 'getSealPolicy', botId), opts.sealPolicy]),
    inboundPolicy: pickFirstDefined([tc.inboundPolicy, bot.inboundPolicy, callRuntimePolicyGetter(runtime, 'getInboundPolicy', botId), opts.inboundPolicy]),
    scopeCeiling: pickFirstDefined([tc.scopeCeiling, bot.scopeCeiling, opts.scopeCeiling]),
    writePaths: pickFirstDefined([tc.writePaths, bot.writePaths, opts.writePaths]),
    protectedRelPaths: pickFirstDefined([tc.protectedRelPaths, bot.protectedRelPaths, opts.protectedRelPaths]),
  };
}

/** @param {any} runtime @param {any} caller @param {any} args @param {any} validated @param {string | null} itemUid @param {any} exec @param {any} options */
function buildSubmitSpecFromArgs(runtime, caller, args, validated, itemUid, exec, options) {
  const trusted = resolveTrustedWorkPolicies(runtime, caller, exec, options);
  return {
    dispatchId: args.dispatchId,
    requestId: args.requestId,
    botId: caller.bot.id,
    parentSessionId: caller.sessionId,
    machine: args.machine,
    machineKind: validated.machine.machineKind,
    machineId: validated.machine.machineId,
    machineSize: validated.machineSize,
    workspaceRef: validated.workspaceRef,
    workspaceRefs: args.workspaceRefs,
    multiRepo: args.multiRepo,
    repos: args.repos,
    cwd: validated.safeCwd,
    prompt: String(args.prompt ?? '').trim(),
    title: args.title,
    doneMeans: args.doneMeans,
    verifyProfileId: args.verifyProfileId,
    verifyCmd: validated.verifyCmd || undefined,
    verifyArgv: validated.verifyArgv || undefined,
    workerAgent: args.workerAgent,
    workerModel: args.workerModel,
    into: validated.into,
    baseRef: validated.baseRef,
    branchName: args.branchName,
    useWorktree: validated.into === 'new-worktree',
    keepWorktree: args.keepWorktree,
    estimatedUsd: args.estimatedUsd,
    ...trusted,
    itemUid,
    awaitCompletion: args.awaitCompletion === true,
  };
}

/** @param {any} runtime @param {any} caller @param {any} args @param {any} deps */
export async function executeWorkStart(runtime, caller, args, deps) {
  const { options, exec, requireConfirm, resolveWorktreeRunner, resolveItemUid, reportToolAsyncError } = deps;
  const worktreeRunner = resolveWorktreeRunner(runtime, options);
  const validated = validateWorkStartInputs(runtime, worktreeRunner, args);
  if (!validated.ok) {
    return errOut(validated.code ? `${validated.code}: ${validated.error}` : String(validated.error));
  }

  const initialTarget = validated.machine.machineKind === 'local'
    ? resolveWorkerTarget(runtime, caller, args, options)
    : { ok: true, kind: validated.machine.machineKind, agentName: validated.machine.machineRef || validated.machine.machineKind, model: args.workerModel ?? null };
  if (!initialTarget.ok) return errOut(initialTarget.error);

  const refused = await confirmWorkStart(runtime, caller, args, initialTarget, worktreeRunner, validated, exec, requireConfirm);
  if (refused) return refused;

  const itemUid = args.itemUid ? resolveItemUid(runtime.itemsStore, args.itemUid) : null;
  const controlBridge = options?.controlBridge ?? runtime.controlBridge;
  const engine = runtime.executionEngine ?? createExecutionEngine({
    runtime, worktreeRunner, controlBridge,
    onError: (/** @type {any} */ tag, /** @type {any} */ err, /** @type {any} */ meta) => reportToolAsyncError(runtime, tag, err, meta),
  });

  try {
    const result = await engine.submitExecution(
      buildSubmitSpecFromArgs(runtime, caller, args, validated, itemUid, exec, options),
      {
        allowCustomVerifyCmd: Boolean(validated.verifyCmd),
        worktreeRunner,
        controlBridge,
        exec,
        toolOptions: options,
        awaitCompletion: args.awaitCompletion === true,
      },
    );
    return okOut(JSON.stringify(result));
  } catch (error) {
    const e = /** @type {any} */ (error);
    return errOut(e?.code ? `${e.code}: ${String(e?.message ?? error)}` : String(e?.message ?? error));
  }
}
