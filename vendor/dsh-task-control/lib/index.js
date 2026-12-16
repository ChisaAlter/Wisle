import { internalSecret } from 'dsh-shared/internal-secret';
import { admit, createControlState, lockStatus, registerTask, unregisterTask } from './state.js';
import { CONTROL_PREFIX, createControlHandler } from './http.js';
import { admittedBefore, disposeGuards, markAdmitted, undrained, wrapJobs, wrapSessionController, wrapWebServer } from './wrap.js';

export const name = 'dsh-task-control';
/** @type {string[]} */
export const inject = [];

/** @param {any} ctx @param {string} label @param {() => any} fn */
function runRedriveHook(ctx, label, fn) {
  try {
    const result = fn();
    if (result && typeof result.catch === 'function') {
      result.catch((/** @type {unknown} */ error) => {
        ctx.logger?.warn?.(`task-control: ${label} failed: ${String(error)}`);
      });
    }
  } catch (error) {
    ctx.logger?.warn?.(`task-control: ${label} failed: ${String(error)}`);
  }
}

/** @param {import('@deepseek-ai/cordis').Context} ctx @param {ReturnType<typeof createControlState>} state @param {Set<() => void>} unlockListeners */
function redriveAfterUnlock(ctx, state, unlockListeners) {
  const schedule = ctx.get('schedule');
  runRedriveHook(ctx, 'schedule re-drive', () => schedule?.runtime?.requestDrive?.());
  const botsTaskControl = ctx.get('botsTaskControl');
  runRedriveHook(ctx, 'botsTaskControl resumeAfterUnlock', () => botsTaskControl?.resumeAfterUnlock?.());
  for (const task of state.registeredTasks.values()) {
    if (typeof task.onUnlock === 'function') {
      runRedriveHook(ctx, `registered task unlock (${task.taskId})`, () => task.onUnlock?.());
    }
  }
  for (const listener of unlockListeners) {
    runRedriveHook(ctx, 'unlock listener', listener);
  }
}

/** @param {import('@deepseek-ai/cordis').Context} ctx */
export function apply(ctx) {
  const state = createControlState();
  const token = internalSecret('DSHD_TASK_CONTROL_TOKEN');
  /** @type {Array<{ webServer: any, route: any, dispose: () => void }>} */
  const controlRoutes = [];
  /** @type {Set<() => void>} */
  const unlockListeners = new Set();
  /** @param {number} epoch */
  const assertEpochCurrent = (epoch) => {
    const current = lockStatus(state);
    if (current.stopping || current.locked || current.lockEpoch !== epoch) {
      throw new Error('应用正在退出或维护，无法继续执行任务。');
    }
  };
  ctx.provide('desktopTaskAdmission', {
    /** @param {string} label */
    begin(label) {
      const permit = admit(state, label);
      if (!permit.accepted) throw new Error(permit.code);
      const epoch = state.lockEpoch;
      return { done: permit.done, assertCurrent() { assertEpochCurrent(epoch); } };
    },
    /**
     * @param {string} taskId
     * @param {{ kind?: string, label?: string, detail?: string, owner?: string, onCancel?: (payload: { owner: string, reason: string }) => void, onUnlock?: () => void }} [meta]
     */
    registerTask(taskId, meta) {
      const entry = registerTask(state, taskId, meta);
      if (!entry.accepted) throw new Error(entry.code);
      const epoch = entry.lockEpoch;
      return {
        taskId: entry.taskId,
        unregister: entry.unregister,
        done: entry.unregister,
        assertCurrent() { assertEpochCurrent(epoch); },
      };
    },
    /** @param {string} taskId */
    unregisterTask(taskId) {
      return unregisterTask(state, taskId);
    },
    listTasks() {
      return Array.from(state.registeredTasks.values(), ({ taskId, kind, label, detail, owner, registeredAt }) => ({
        taskId, kind, label, detail, ...(owner ? { owner } : {}), registeredAt,
      }));
    },
    /** @param {() => void} fn */
    onUnlock(fn) {
      if (typeof fn !== 'function') return () => {};
      unlockListeners.add(fn);
      return () => { unlockListeners.delete(fn); };
    },
    check() { const current = lockStatus(state); return !current.locked && !current.stopping; },
  });

  ctx.on(/** @type {any} */ ('dsh-task-control/cancel'), (/** @type {any} */ payload) => {
    const detail = {
      owner: String(payload?.owner || ''),
      reason: String(payload?.reason || ''),
    };
    for (const task of state.registeredTasks.values()) {
      if (typeof task.onCancel !== 'function') continue;
      try {
        task.onCancel(detail);
      } catch (error) {
        ctx.logger?.warn?.(`task-control: registered task cancel callback failed (${task.taskId}): ${String(error)}`);
      }
    }
  });

  ctx.effect(() => () => {
    state.stopping = true;
    state.registeredTasks.clear();
    unlockListeners.clear();
    for (const { webServer, route, dispose } of controlRoutes) {
      // A later owner may have replaced this path after unregistering our row.
      // Its registration must survive disposal of this plugin.
      if (webServer.prefixes.get(CONTROL_PREFIX) === route) dispose();
    }
    disposeGuards(state);
  }, 'dsh-task-control.lifecycle');

  const installGuards = () => {
    if (state.stopping) return;
    wrapSessionController(state, ctx.get('sessionController'));
    wrapJobs(state, ctx.get('jobs'));
    const webServer = ctx.get('webServer');
    if (wrapWebServer(state, webServer)) {
      const route = {
        kind: 'prefix',
        path: CONTROL_PREFIX,
        auth: 'anonymous',
        handler: createControlHandler(ctx, state, {
          token,
          onUnlock() {
            // Refused schedule deliveries and bot/task queues stay armed; re-drive them
            // so an unlocked Host dispatches immediately instead of stalling.
            redriveAfterUnlock(ctx, state, unlockListeners);
          },
        }),
      };
      controlRoutes.push({ webServer, route, dispose: webServer.register(route) });
    }
  };

  installGuards();
  ctx.on('internal/service', (/** @type {string} */ serviceName) => {
    if (serviceName === 'webServer' || serviceName === 'sessionController' || serviceName === 'jobs') {
      installGuards();
    }
  });

  // Second gate on the /api waterfall: the connection route was registered
  // before this plugin loaded, so it cannot be gated solely by the wrapped
  // registration path in compositions where the route table is rebuilt.
  // 'connection/request' is a desktop-emitted event absent from cordis's
  // built-in Events map, so the name is cast for the overload check.
  ctx.on(/** @type {any} */ ('connection/request'), async (/** @type {any} */ request, /** @type {any} */ response, /** @type {() => Promise<any>} */ next) => {
    if (admittedBefore(request)) return next();
    const admission = admit(state, `conn ${request.method} ${request.url}`);
    if (!admission.accepted) {
      response.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ error: { code: admission.code } }));
      return;
    }
    markAdmitted(request);
    if (undrained(request)) {
      admission.done();
      return next();
    }
    try {
      await next();
    } finally {
      admission.done();
    }
  });
}
