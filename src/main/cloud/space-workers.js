'use strict';

const { createCloudError, errorCodeOf, errorMessageOf } = require('./crypto-envelope');

const LOCAL_MACHINE = {
  machineRef: 'local', kind: 'local', online: true, label: '本机',
  capabilities: ['worktree', 'same-folder', 'subprocess', 'fs', 'git'],
};
const OFFLINE = new Set(['SERVER_UNREACHABLE', 'RUNTIME_UNAVAILABLE', 'SESSION_CHANGED', 'NOT_SIGNED_IN']);

/** @type {Record<string, string>} */
const START_ISSUES = {
  runner_entry_missing: '运行程序缺失',
  spawn_failed: '启动失败',
  readiness_timeout: '启动超时',
  runner_exited: '服务意外退出',
  stop_failed: '停止结果未确认',
  settlement_pending: '正在结束任务',
  runtime_interrupted: '服务已中断',
  runtime_unconfirmed: '无法确认任务状态',
};

/** A reachable node may have only the projection service. Do not call it
 * offline, nor assume that a successful login supplies a dispatch route.
 * @param {any} status
 */
function unavailableReason(status) {
  if (status.state === 'running') return '无法接收任务';
  if (status.state === 'starting') return status.statusReason === 'recovering' ? '正在恢复' : '正在启动';
  if (status.state === 'sleeping') return '已休眠';
  return START_ISSUES[status.statusReason] || (status.state === 'stopped' ? '已停止' : '运行异常');
}

/** @param {unknown} err */
function runtimeFailureReason(err) {
  const http = /** @type {{ status?: number }} */ (err)?.status;
  if (http === 404 || http === 501) return '暂不支持状态查询';
  if (http === 403) return '无访问权限';
  return errorCodeOf(err) === 'INVALID_RESPONSE' ? '无法确认空间状态' : '无法连接到云端';
}

/** @param {any} status */
function acceptsWork(status) {
  return status?.workerDispatch === true && status.state === 'running';
}

/** Captain requests are bound to a specific Space, not whichever server happens
 * to be signed in when a receipt arrives.
 * @param {{apiClient: any, withFreshAuth: Function, getContext: () => any}} deps
 */
function createSpaceWorkers({ apiClient, withFreshAuth, getContext }) {
  /** @param {any} ctx @param {Function} call */
  async function bound(ctx, call) {
    function check() {
      const current = getContext();
      if (!current || current.epoch !== ctx.epoch || current.spaceId !== ctx.spaceId) {
        throw createCloudError('SESSION_CHANGED', '账号或工作区已切换，请重新操作。');
      }
    }
    let result;
    try {
      result = await withFreshAuth(async (/** @type {any} */ session) => {
        check();
        return call(session, ctx.spaceId);
      });
    } catch (err) {
      // A late failure from the previous Space must not add its offline machine to the new one.
      check();
      throw err;
    }
    check();
    return result;
  }

  /** @param {any} ctx */
  async function runtime(ctx) {
    const status = await bound(ctx, apiClient.getSpaceRuntime);
    if (!status || status.spaceId !== ctx.spaceId) throw createCloudError('INVALID_RESPONSE', '云端未返回当前工作区的运行状态，请稍后重试。');
    return status;
  }

  /** @param {any} input */
  async function cloudMachines({ caller, includeOffline }) {
    const ctx = getContext();
    if (!ctx || ctx.role === 'viewer' || (caller.spaceId && caller.spaceId !== ctx.spaceId)) return [LOCAL_MACHINE];
    let status;
    let reason = '';
    try { status = await runtime(ctx); } catch (err) {
      if (!includeOffline || errorCodeOf(err) === 'SESSION_CHANGED') return [LOCAL_MACHINE];
      reason = runtimeFailureReason(err);
    }
    const online = acceptsWork(status);
    if (!online && !includeOffline) return [LOCAL_MACHINE];
    const node = !status ? '云端' : status.executionMode === 'cloud_sandbox' ? '云端沙箱' : '自建服务器';
    if (status && !online) reason = unavailableReason(status);
    return [LOCAL_MACHINE, {
      kind: 'cloud', machineRef: 'cloud:' + ctx.spaceId, online,
      label: online ? node : node + ' · ' + reason,
      capabilities: online ? ['report', 'read-only', 'session-history', 'stop'] : [],
      ...(status?.machineSize ? { sizes: [status.machineSize] } : {}),
    }];
  }

  /** @param {any} payload */
  async function cloudSpaceSession(payload) {
    const { action, machineRef, dispatchId, requestId, prompt, workspaceRef, verifyArgv, checkpoint } = payload;
    const ctx = getContext();
    if (!ctx || machineRef !== 'cloud:' + ctx.spaceId || (payload.spaceId && payload.spaceId !== ctx.spaceId)) {
      return { ok: false, offline: action !== 'start', code: 'SESSION_CHANGED', error: '请切回发起任务时的账号和工作区。' };
    }
    if (!dispatchId || ctx.role === 'viewer') return { ok: false, code: 'INVALID_DISPATCH', error: '需要任务编号和工作区写入权限。' };
    try {
      if (action === 'start') {
        const target = await runtime(ctx);
        if (!acceptsWork(target)) {
          return { ok: false, code: 'WORKER_UNAVAILABLE', error: unavailableReason(target) + '。' };
        }
        if (payload.machineSize && payload.machineSize !== target.machineSize) {
          return { ok: false, code: 'MACHINE_SIZE_CHANGED', error: '云端运行规格与所选规格不一致，请重新选择。' };
        }
      }
      const result = await bound(ctx, (/** @type {any} */ session, /** @type {string} */ spaceId) =>
        apiClient.dispatchSpaceWorker(session, spaceId, { action, dispatchId, requestId, prompt, workspaceRef, verifyArgv, checkpoint }));
      if (result?.dispatchId !== dispatchId || (action !== 'fetch-diff' && result.spaceId !== ctx.spaceId)) {
        throw createCloudError('INVALID_RESPONSE', '云端返回的结果与任务编号或工作区不匹配，请重试。');
      }
      return { ...result, ok: true };
    } catch (err) {
      const code = errorCodeOf(err);
      return { ok: false, offline: OFFLINE.has(code), code, error: errorMessageOf(err) };
    }
  }
  /** @param {{ dispatchId: string, sessionId: string | null, machineRef: string | null }} run */
  async function stopMeteredWorker(run) {
    const ctx = getContext();
    if (!ctx) throw createCloudError('CLOUD_NOT_SIGNED_IN', '请登录发起任务时的账号，再确认任务已停止。');
    const { dispatchId } = run;
    const machineRef = run.machineRef || 'cloud:' + ctx.spaceId;
    const command = async (/** @type {string} */ action) => {
      const result = await cloudSpaceSession({ machineRef, dispatchId, requestId: 'cap:' + action + ':' + dispatchId, action });
      if (!result.ok) throw createCloudError(result.code, result.error || '无法确认任务是否已停止，请稍后重试。');
      if (run.sessionId && run.sessionId !== result.sessionId) {
        throw createCloudError('WORKER_SESSION_CHANGED', '计费记录与当前会话不匹配，请刷新后重试。');
      }
      return result;
    };
    let result = await command('status');
    if (['running', 'preparing', 'parked'].includes(result.state)) result = await command('stop');
    if (result.state === 'stopping') result = await command('status');
    return result;
  }

  return { cloudMachines, cloudSpaceSession, stopMeteredWorker };
}

module.exports = { createSpaceWorkers, LOCAL_MACHINE };
