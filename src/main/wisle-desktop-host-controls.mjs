/**
 * Pure host-control, admission-lock, diagnostic formatting, and IPC routing
 * helpers extracted from wisle-desktop-host.mjs.
 */

import * as nodeModule from 'node:module';
import { inspect } from 'node:util';

const require = nodeModule.createRequire(import.meta.url);
const { constantTimeEqual } = require('../shared/secret.js');

const BASE64URL_SECRET_RE = /^[A-Za-z0-9_-]{43}$/u;
const MAX_FATAL_DIAGNOSTIC_CHARS = 64 * 1024;
const MAX_ORIGINAL_ERROR_CHARS = 8 * 1024;
const MAX_STARTUP_ENTRY_CHARS = 8 * 1024;

/** @param {unknown} value @returns {value is Record<string, unknown>} */
export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} message @returns {message is { type: 'desktop-auth', secret: string }} */
export function isValidDesktopAuthMessage(message) {
  if (!isPlainObject(message) || message.type !== 'desktop-auth') return false;
  if (Object.keys(message).length !== 2 || typeof message.secret !== 'string') return false;
  if (!BASE64URL_SECRET_RE.test(message.secret)) return false;
  const canonical = Buffer.from(message.secret, 'base64url').toString('base64url');
  return constantTimeEqual(canonical, message.secret);
}

/** @param {any} ctx @returns {{ active: boolean, liveAgents: any[] } | null} */
export function hasActiveDesktopTasks(ctx) {
  const agents = ctx.get?.('agents');
  const jobs = ctx.get?.('jobs');
  if (!agents || !jobs) return null;
  const liveAgents = agents.list();
  const active = liveAgents.some((/** @type {any} */ agent) => agent.status === 'running'
    || agent.inbox?.nextTurn?.length > 0
    || agent.inbox?.nextStep?.length > 0)
    || [undefined, ...liveAgents].some((/** @type {any} */ agent) => jobs.list(agent?.id)
      .some((/** @type {any} */ job) => job.status === 'running' || job.status === 'stopping'));
  return { active, liveAgents };
}

/** @param {any} ctx */
export function installHostControls(ctx) {
  let locked = false;
  let lockGeneration = 0;
  let stopped = false;
  const pendingRequests = new Set();
  ctx.effect?.(() => () => { stopped = true; });
  ctx.on?.('connection/request', async (/** @type {any} */ _request, /** @type {any} */ response, /** @type {() => Promise<void>} */ next) => {
    if (locked) {
      response.writeHead(503);
      response.end();
      return;
    }
    /** @type {() => void} */
    let resolveDone = () => {};
    const done = /** @type {Promise<void>} */ (new Promise((resolve) => {
      resolveDone = () => resolve();
    }));
    pendingRequests.add(done);
    try { await next(); } finally {
      pendingRequests.delete(done);
      resolveDone();
    }
  });
  return {
    /** @param {'inspect' | 'lock' | 'unlock'} action */
    async updateTasks(action) {
      if (stopped) throw new Error('desktop update: Host is stopping');
      if (action === 'unlock') { locked = false; lockGeneration += 1; }
      const state = hasActiveDesktopTasks(ctx);
      if (!state) return false;
      if (action === 'lock') {
        locked = true;
        const generation = ++lockGeneration;
        await Promise.all(pendingRequests);
        if (stopped) throw new Error('desktop update: Host is stopping');
        if (generation !== lockGeneration) throw new Error('desktop update: admission lock was superseded');
        return Boolean(hasActiveDesktopTasks(ctx)?.active);
      }
      return state.active;
    },
    async quitInspection() {
      if (stopped) throw new Error('desktop quit: Host is stopping');
      const state = hasActiveDesktopTasks(ctx);
      if (!state) return { activeTasks: false, scheduledTasks: false };
      let scheduledTasks = false;
      for (const agent of state.liveAgents) {
        const activity = await ctx.waterfall?.('workspace/session-activity', { sessionId: agent.id }, () => Promise.resolve([]));
        if (Array.isArray(activity) && activity.some((/** @type {any} */ entry) => entry.kind === 'schedule')) {
          scheduledTasks = true;
          break;
        }
      }
      return { activeTasks: state.active, scheduledTasks };
    },
  };
}

/** @param {string} text @param {number} limit @param {string} label @returns {string} */
export function truncateText(text, limit, label) {
  if (text.length <= limit) return text;
  const clipped = text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '');
  return `${clipped}\n… (${label} truncated at ${limit} characters)`;
}

/** @param {unknown} error @param {any} [StartupError] @returns {string} */
export function formatFatalDiagnostic(error, StartupError) {
  const original = inspect(error, { depth: 4, maxArrayLength: 50 });
  /** @type {string[]} */
  const sections = [];
  const seen = new Set();
  /** @param {unknown} value */
  function visit(value) {
    if (!(value instanceof Error) || seen.has(value)) return;
    seen.add(value);
    if (typeof StartupError === 'function' && value instanceof StartupError) {
      const se = /** @type {any} */ (value);
      if (se.startup?.configurationPath) sections.push(`Configuration file: ${se.startup.configurationPath}`);
      const entries = inspect(se.entries, { depth: 6, maxArrayLength: null, maxStringLength: 4096 });
      sections.push('--- startup entries ---', truncateText(entries, MAX_STARTUP_ENTRY_CHARS, 'startup entries'));
      if (se.composition) {
        const { plugins, services, omittedPlugins, omittedServices } = se.composition;
        const sources = [...new Set(plugins.map((/** @type {any} */ plugin) => plugin.source))];
        sections.push(
          '--- startup composition ---',
          `Omitted plugin rows: ${omittedPlugins}; omitted missing-service observations: ${omittedServices}.`,
          '--- missing services ---', ...services.map((/** @type {any} */ service) => JSON.stringify(service)),
          '--- plugin sources (sourceIndex) ---', ...sources.map((source, index) => JSON.stringify({ index, source })),
          '--- plugins (inactive first) ---', ...plugins.map((/** @type {any} */ { source, ...plugin }) => JSON.stringify({ ...plugin, sourceIndex: sources.indexOf(source) })),
        );
      }
    }
    visit(value.cause);
    if (value instanceof AggregateError) value.errors.forEach(visit);
  }
  visit(error);
  sections.unshift(sections.length === 0 ? original : truncateText(original, MAX_ORIGINAL_ERROR_CHARS, 'original error'));
  return truncateText(sections.join('\n'), MAX_FATAL_DIAGNOSTIC_CHARS, 'Host diagnostic');
}

/**
 * @param {unknown} message
 * @param {any} state
 * @param {() => Promise<void>} stopFn
 * @param {(payload: Record<string, unknown>) => Promise<void>} sendIpc
 * @returns {Promise<void> | undefined}
 */
export function handleControlIpc(message, state, stopFn, sendIpc) {
  if (!isPlainObject(message) || typeof message.type !== 'string') return undefined;
  if (message.type === 'shutdown') {
    return stopFn();
  }
  if (message.type === 'quit-inspection' && typeof message.requestId === 'number' && Number.isSafeInteger(message.requestId)) {
    const requestId = message.requestId;
    return (async () => {
      try {
        if (state.stopping || !state.controls?.quitInspection) throw new Error('desktop quit: Host is unavailable');
        const inspection = await state.controls.quitInspection();
        await sendIpc({ type: 'quit-inspection', requestId, ...inspection });
      } catch (error) {
        await sendIpc({
          type: 'quit-inspection',
          requestId,
          activeTasks: true,
          scheduledTasks: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })().catch((error) => { console.error(error); });
  }
  if (message.type === 'update-tasks' && typeof message.requestId === 'number' && Number.isSafeInteger(message.requestId)
    && ['inspect', 'lock', 'unlock'].includes(String(message.action))) {
    const requestId = message.requestId;
    const action = message.action;
    return (async () => {
      try {
        if (state.stopping || !state.controls?.updateTasks) throw new Error('desktop update: Host is unavailable');
        const active = await state.controls.updateTasks(action);
        await sendIpc({ type: 'update-tasks', requestId, active });
      } catch (error) {
        await sendIpc({
          type: 'update-tasks',
          requestId,
          active: true,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })().catch((error) => { console.error(error); });
  }
  return undefined;
}

/**
 * @param {any} state
 * @param {() => Promise<void>} stopFn
 * @param {{ onReadyHandshake: (v: { authSecret: string, bootConfig: any }) => void, onFatalHandshake: (e: Error) => void }} callbacks
 * @param {{ sendIpc: (payload: Record<string, unknown>) => Promise<void>, addMessageListener?: (listener: (message: unknown) => void) => void }} hooks
 * @returns {(message: unknown) => void}
 */
export function installMessageRouter(state, stopFn, callbacks, hooks) {
  /** @type {string | null} */
  let authSecret = null;
  /** @type {any} */
  let bootConfig = null;
  /** @param {unknown} message */
  const listener = (message) => {
    if (isPlainObject(message) && message.type === 'desktop-auth') {
      if (authSecret !== null) {
        void stopFn();
        return;
      }
      if (!isValidDesktopAuthMessage(message)) {
        callbacks.onFatalHandshake(new Error('Invalid desktop-auth credential received from parent'));
        return;
      }
      authSecret = message.secret;
      if (bootConfig) callbacks.onReadyHandshake({ authSecret, bootConfig });
      return;
    }
    if (isPlainObject(message) && message.type === 'wisle-boot-config') {
      if (bootConfig !== null) return;
      bootConfig = message;
      if (authSecret !== null) callbacks.onReadyHandshake({ authSecret, bootConfig });
      return;
    }
    void handleControlIpc(message, state, stopFn, hooks.sendIpc);
  };
  const addMessageListener = hooks.addMessageListener || ((fn) => { process.on('message', fn); });
  addMessageListener(listener);
  return listener;
}
