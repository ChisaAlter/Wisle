/**
 * `bot_work_start` execution helper: validates `cwd` safety boundary and `verifyCmd`,
 * enforces desktop human confirmation, and dispatches coding workers through the
 * unified `execution-engine.js` (`submitExecution`).
 */
import { resolveWorkerTarget } from './acp-worker-bridge.js';
import { createExecutionEngine } from './execution-engine.js';
import { botMetaDir } from './fs-home.js';
import { parseAndValidateVerifyCommand, validateWorkerCwd } from './worktree-runner.js';

/** @param {string} detail */
const okOut = (detail) => ({ ok: true, detail });
/** @param {string} detail */
const errOut = (detail) => ({ ok: false, detail });

/** @param {any} runtime @param {any} caller @param {any} args @param {any} target @param {any} worktreeRunner @param {string} safeCwd @param {string} verifyCmd @param {any} exec @param {(req: any, exec: any) => Promise<any>} requireConfirm */
async function confirmWorkStart(runtime, caller, args, target, worktreeRunner, safeCwd, verifyCmd, exec, requireConfirm) {
  const repo = typeof worktreeRunner.detectGitRepository === 'function'
    ? await worktreeRunner.detectGitRepository(safeCwd).catch(() => ({ isGitRepo: false, repoRoot: null, headSha: null }))
    : { isGitRepo: false, repoRoot: null, headSha: null };
  const wantsWorktree = args.into ? args.into === 'new-worktree' : args.useWorktree !== false;
  if (wantsWorktree && (!repo.isGitRepo || !repo.repoRoot)) {
    return errOut(`无法在非 Git 目录创建隔离 Worktree：${safeCwd}（如需直写原目录，请显式指定 useWorktree=false）。`);
  }
  if (wantsWorktree && !repo.headSha) {
    return errOut(`无法在无提交（unborn HEAD）的 Git 仓库创建隔离 Worktree：${safeCwd}。`);
  }
  const modeLabel = wantsWorktree
    ? '隔离 Git Worktree'
    : '非隔离直写原目录（已显式请求直写模式，将直接修改原目录）';
  const workerLabel = target.kind === 'acp'
    ? `${target.agentName} (ACP${target.model ? ` · 模型: ${target.model}` : ''})`
    : 'Wisle Core (Native)';
  const prompt = String(args.prompt ?? '').trim();
  return requireConfirm({
    tool: 'bot_work_start',
    action: 'start',
    effect: 'code',
    summary: `${caller.bot.name} 请求派发编码 Worker：${target.agentName}（${modeLabel}）`,
    details: [
      `编码 Worker: ${workerLabel}`,
      ...(target.kind === 'acp' && target.model ? [`模型: ${target.model}`] : []),
      `工作目录: ${safeCwd}`,
      `运行模式: ${modeLabel}`,
      ...(verifyCmd ? [`验证命令: ${verifyCmd}`] : []),
      `任务说明: ${prompt.slice(0, 300)}`,
    ].join('\n').slice(0, 600),
  }, exec);
}

/**
 * @param {any} runtime
 * @param {any} worktreeRunner
 * @param {any} args
 * @returns {{ ok: false, error: string } | { ok: true, cwd: string, safeCwd: string, verifyCmd: string }}
 */
function validateWorkStartInputs(runtime, worktreeRunner, args) {
  const cwd = String(args.cwd ?? '').trim();
  const prompt = String(args.prompt ?? '').trim();
  if (!cwd || !prompt) return { ok: false, error: 'cwd and prompt are required.' };

  let safeCwd;
  try {
    safeCwd = typeof worktreeRunner.validateWorkerCwd === 'function'
      ? worktreeRunner.validateWorkerCwd(cwd)
      : validateWorkerCwd(cwd, { metaRoot: botMetaDir(runtime.dshHome), dshHome: runtime.dshHome });
  } catch (error) {
    return { ok: false, error: String(/** @type {any} */ (error)?.message ?? error) };
  }

  const verifyCmd = args.verifyCmd ? String(args.verifyCmd).trim() : '';
  if (verifyCmd) {
    const verifyCheck = parseAndValidateVerifyCommand(verifyCmd);
    if (!verifyCheck.ok) return { ok: false, error: verifyCheck.error || 'Invalid verifyCmd.' };
  }
  return { ok: true, cwd, safeCwd: String(safeCwd), verifyCmd };
}

/** @param {any} runtime @param {any} caller @param {any} args @param {any} deps */
export async function executeWorkStart(runtime, caller, args, deps) {
  const { options, exec, requireConfirm, resolveWorktreeRunner, resolveItemUid, reportToolAsyncError } = deps;
  const worktreeRunner = resolveWorktreeRunner(runtime, options);
  const validated = validateWorkStartInputs(runtime, worktreeRunner, args);
  if (!validated.ok) return errOut(validated.error);

  const initialTarget = resolveWorkerTarget(runtime, caller, args, options);
  if (!initialTarget.ok) return errOut(initialTarget.error);

  const refused = await confirmWorkStart(
    runtime, caller, args, initialTarget, worktreeRunner, validated.safeCwd, validated.verifyCmd, exec, requireConfirm,
  );
  if (refused) return refused;

  const itemUid = args.itemUid ? resolveItemUid(runtime.itemsStore, args.itemUid) : null;
  const engine = runtime.executionEngine ?? createExecutionEngine({
    runtime,
    worktreeRunner,
    onError: (tag, err, meta) => reportToolAsyncError(runtime, tag, err, meta),
  });

  try {
    const result = await engine.submitExecution({
      dispatchId: args.dispatchId,
      botId: caller.bot.id,
      parentSessionId: caller.sessionId,
      cwd: validated.safeCwd,
      prompt: String(args.prompt ?? '').trim(),
      title: args.title,
      doneMeans: args.doneMeans,
      verifyProfileId: args.verifyProfileId,
      verifyCmd: validated.verifyCmd || undefined,
      workerAgent: args.workerAgent,
      workerModel: args.workerModel,
      into: args.into,
      useWorktree: args.useWorktree !== false,
      keepWorktree: args.keepWorktree,
      itemUid,
      awaitCompletion: args.awaitCompletion === true,
    }, {
      // Desktop confirmation above explicitly displayed and authorized `verifyCmd`.
      allowCustomVerifyCmd: Boolean(validated.verifyCmd),
      worktreeRunner,
      exec,
      toolOptions: options,
      awaitCompletion: args.awaitCompletion === true,
    });
    return okOut(JSON.stringify(result));
  } catch (error) {
    return errOut(String(/** @type {any} */ (error)?.message ?? error));
  }
}
