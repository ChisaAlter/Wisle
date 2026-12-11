/**
 * WhaleIsle Projects — Host plugin entry point.
 *
 * Mounts:
 * - `projects` service (`ctx.provide('projects', service)`) for `dsh-task-control` & `dsh-whale`
 * - Dynamic coordinator system prompt section (`projects:coordinator`, order 700)
 * - Lightweight compatibility aliases for legacy Project preset ids
 * - `/projects-api` HTTP + SSE routes
 * - The 8 `projects_*` agent tools
 * - `subagent/end` settlement listener
 */
import z from '@deepseek-ai/schemastery';
import { internalSecret } from './internal-secret.mjs';
import { settleIdleHandoffGrantsForTurn } from './bridge.js';
import { registerProjectsHttp } from './http.js';
import { COORDINATOR_PRESET_ID, registerProjectPresets } from './presets.js';
import {
  COORDINATOR_CONTEXT_NAME,
  COORDINATOR_CONTEXT_ORDER,
  COORDINATOR_SECTION_NAME,
  COORDINATOR_SECTION_ORDER,
} from './runner.js';
import { messageOf } from './schema.js';
import { createWorkerScopeGuard } from './scope-guard.js';
import { ProjectService } from './service.js';
import { registerProjectTools } from './tools.js';

export const name = 'dsh-project';
export const inject = ['tools'];
export const Config = z.object({});

function createDesktopBridge() {
  return async (action, payload = {}) => {
    const base = process.env.DSH_DESKTOP_INSTALL_URL;
    const token = internalSecret('DSH_DESKTOP_INSTALL_TOKEN');
    if (!base || !token) {
      const error = new Error('Project desktop bridge is unavailable.');
      error.status = 503;
      throw error;
    }
    const response = await fetch(new URL('/desktop/project', base), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ action, ...payload }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.ok === false) {
      const error = new Error(result.error || `Project desktop request failed (${response.status}).`);
      error.status = response.ok ? 500 : response.status;
      throw error;
    }
    return result;
  };
}

/** @param {any} project @param {any} session */
function resolveFinishedTurnHandoffId(project, session) {
  const events = session?.snapshotEvents?.();
  if (!Array.isArray(events) || events.length === 0) return { foundUserMsg: false, handoffId: '' };
  const grants = Array.isArray(project?.handoffGrants) ? project.handoffGrants : [];
  const grantIds = new Set(grants.map((/** @type {any} */ g) => g?.handoffId).filter(Boolean));
  let endIdx = events.length - 1;
  if (events[endIdx]?.type === 'turn/end') endIdx -= 1;
  for (let i = endIdx; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev?.type === 'turn/start' || ev?.type === 'turn/end') break;
    if (ev?.type !== 'user/message') continue;
    const source = ev.data?.source ?? {};
    const candidates = [source.handoffId, source.rpcId, ev.data?.id]
      .filter((v) => typeof v === 'string' && v.trim())
      .map((v) => v.trim());
    const matched = candidates.find((cid) => grantIds.has(cid)) || '';
    return { foundUserMsg: true, handoffId: matched };
  }
  return { foundUserMsg: false, handoffId: '' };
}

/** @param {any} ctx @param {any} service */
function registerLifecycleListeners(ctx, service) {
  if (typeof ctx.on !== 'function') return;
  try {
    const disposeSubagent = ctx.on('subagent/end', (/** @type {any} */ info) => {
      void service.settleWorker(info).catch((/** @type {unknown} */ error) => {
        console.warn(`dsh-project: could not settle worker ${info?.id}: ${messageOf(error)}`);
      });
    });
    if (typeof disposeSubagent === 'function') {
      ctx.effect(() => disposeSubagent, 'dsh-project: subagent/end listener');
    }
    const disposeSession = ctx.on('session/event', (/** @type {any} */ session, /** @type {any} */ event) => {
      if (event?.type !== 'turn/end') return;
      const sid = typeof session?.id === 'string' ? session.id.trim() : '';
      if (!sid) return;
      const project = service.store.getCoordinatorInfo(sid);
      if (!project) return;
      const turnInfo = resolveFinishedTurnHandoffId(project, session);
      const targetHandoffId = turnInfo.handoffId;
      void settleIdleHandoffGrantsForTurn(service, sid, targetHandoffId).catch(() => {
        /* Best-effort cleanup of task-less handoff grants when coordinator turn ends. */
      });
    }, { global: true });
    if (typeof disposeSession === 'function') {
      ctx.effect(() => disposeSession, 'dsh-project: coordinator session/event turn/end listener');
    }
  } catch (error) {
    console.warn(`dsh-project: lifecycle listener unavailable: ${messageOf(error)}`);
  }
}

export function apply(ctx) {
  const service = new ProjectService(ctx, {
    home: process.env.DSH_HOME || process.env.DSHD_HOME || '',
    desktop: createDesktopBridge(),
  });

  ctx.provide('projects', service);

  ctx.effect(() => () => {
    service.dispose();
  }, 'dsh-project: dispose workers and permits');

  ctx.inject(['systemPrompt'], (promptCtx) => {
    try {
      promptCtx.effect(
        () =>
          promptCtx.systemPrompt.section({
            name: COORDINATOR_SECTION_NAME,
            order: COORDINATOR_SECTION_ORDER,
            interpolate: false,
            text: (context) => service.runner.coordinatorSectionFor(context),
          }),
        'dsh-project: coordinator system prompt section',
      );
      if (typeof promptCtx.systemPrompt.context === 'function') {
        promptCtx.effect(
          () =>
            promptCtx.systemPrompt.context({
              name: COORDINATOR_CONTEXT_NAME,
              order: COORDINATOR_CONTEXT_ORDER,
              interpolate: false,
              required: true,
              text: (context) => service.runner.coordinatorDynamicContextFor(context),
            }),
          'dsh-project: coordinator dynamic runtime context',
        );
      } else {
        promptCtx.effect(
          () =>
            promptCtx.systemPrompt.section({
              name: COORDINATOR_CONTEXT_NAME,
              order: COORDINATOR_SECTION_ORDER + 50,
              interpolate: false,
              text: (context) => service.runner.coordinatorDynamicContextFor(context),
            }),
          'dsh-project: coordinator dynamic runtime section fallback',
        );
      }
    } catch (error) {
      console.warn(`dsh-project: could not register coordinator prompt section: ${messageOf(error)}`);
    }
  });

  if (typeof ctx.tools?.guard === 'function') {
    try {
      const disposeGuard = ctx.tools.guard(createWorkerScopeGuard(service));
      if (typeof disposeGuard === 'function') {
        ctx.effect(() => disposeGuard, 'dsh-project: worker scopeCeiling guard');
      }
    } catch (error) {
      console.warn(`dsh-project: could not register worker scope guard: ${messageOf(error)}`);
    }
  }

  registerProjectPresets(ctx);
  registerProjectsHttp(ctx, service);
  registerProjectTools(ctx, service);
  registerLifecycleListeners(ctx, service);
}

export { COORDINATOR_PRESET_ID, ProjectService };
