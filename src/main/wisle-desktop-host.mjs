/**
 * Wisle thin wrapper around official @deepseek-ai/dsh boot & DesktopAuthentication host packages.
 * Communicates with the Electron parent via Node IPC using the official desktop-host protocol.
 */

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';

const require = nodeModule.createRequire(import.meta.url);
const { constantTimeEqual, storeInternalSecrets } = require('../shared/secret.js');

const SECRET_ENV_KEYS = new Set([
  'DSH_DESKTOP_INSTALL_TOKEN',
  'DSHD_TASK_CONTROL_TOKEN',
  'DSHD_PLATFORM_TOKEN',
]);
const DSH_HOME_KEY = ['DSH', 'HOME'].join('_');
const BASE64URL_SECRET_RE = /^[A-Za-z0-9_-]{43}$/u;
const MAX_FATAL_DIAGNOSTIC_CHARS = 64 * 1024;
const MAX_ORIGINAL_ERROR_CHARS = 8 * 1024;
const MAX_STARTUP_ENTRY_CHARS = 8 * 1024;

/** @param {Record<string, unknown>} payload @returns {Promise<void>} */
function sendIpc(payload) {
  const send = process.send;
  if (!process.connected || typeof send !== 'function') {
    return Promise.resolve();
  }
  return /** @type {Promise<void>} */ (new Promise((resolve) => {
    /** @type {Function} */ (send).call(process, payload, (/** @type {Error | null} */ error) => {
      if (error) console.error(error);
      resolve();
    });
  }));
}

function flushCacheSafe() {
  try {
    nodeModule.flushCompileCache?.();
  } catch {
    /* best-effort V8 compile cache flush */
  }
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} message @returns {message is { type: 'desktop-auth', secret: string }} */
function isValidDesktopAuthMessage(message) {
  if (!isPlainObject(message) || message.type !== 'desktop-auth') return false;
  if (Object.keys(message).length !== 2 || typeof message.secret !== 'string') return false;
  if (!BASE64URL_SECRET_RE.test(message.secret)) return false;
  const canonical = Buffer.from(message.secret, 'base64url').toString('base64url');
  return constantTimeEqual(canonical, message.secret);
}

/** @param {string} harnessRoot */
function resolveInstallAnchor(harnessRoot) {
  const candidates = [
    join(harnessRoot, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
    join(harnessRoot, 'apps', 'cli', 'package.json'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`Harness install anchor not found under ${harnessRoot}`);
}

/** @param {string[]} anchors @param {string} specifier */
function resolvePackageEntry(anchors, specifier) {
  for (const anchor of anchors) {
    try {
      return nodeModule.createRequire(anchor).resolve(specifier);
    } catch {
      /* try next anchor */
    }
  }
  throw new Error(`Unable to resolve official host package ${specifier}`);
}

/** @param {string} harnessRoot */
async function importOfficialHostPackages(harnessRoot) {
  const installAnchor = resolveInstallAnchor(harnessRoot);
  const anchors = [
    join(harnessRoot, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'package.json'),
    join(harnessRoot, 'apps', 'desktop-host', 'package.json'),
    installAnchor,
  ].filter((candidate) => existsSync(candidate));
  const [appBoot, profileBoot, authPkg] = await Promise.all([
    import(pathToFileURL(resolvePackageEntry(anchors, '@deepseek-ai/dsh-app-boot')).href),
    import(pathToFileURL(resolvePackageEntry(anchors, '@deepseek-ai/dsh/profile-boot')).href),
    import(pathToFileURL(resolvePackageEntry(anchors, '@deepseek-ai/dsh-host-authentication-desktop')).href),
  ]);
  const DesktopAuthentication = authPkg.DesktopAuthentication
    ?? (typeof authPkg.apply === 'function' ? authPkg : authPkg.default);
  if (!DesktopAuthentication) {
    throw new Error('Loaded @deepseek-ai/dsh-host-authentication-desktop without plugin export');
  }
  return { installAnchor, appBoot, profileBoot, DesktopAuthentication };
}

/** @param {Record<string, string | undefined>} env */
function pathEnvKey(env) {
  if (process.platform !== 'win32') return 'PATH';
  return Object.keys(env).find((key) => key.toLowerCase() === 'path') || 'PATH';
}

/** @param {string | undefined} binDir @param {string | undefined} existingPath */
function prependPath(binDir, existingPath) {
  if (!binDir) return existingPath || '';
  return existingPath ? `${binDir}${delimiter}${existingPath}` : binDir;
}

/** @param {unknown} rawSecrets */
function applyInternalSecrets(rawSecrets) {
  for (const key of SECRET_ENV_KEYS) delete process.env[key];
  /** @type {Array<[string, string]>} */
  const entries = [];
  if (!isPlainObject(rawSecrets)) {
    storeInternalSecrets(entries);
    return;
  }
  for (const [key, value] of Object.entries(rawSecrets)) {
    if (typeof value === 'string' && value.length > 0) entries.push([key, value]);
  }
  storeInternalSecrets(entries);
}

/** @param {unknown} rawEnv */
function applyPublicEnv(rawEnv) {
  if (!isPlainObject(rawEnv)) return;
  for (const [key, value] of Object.entries(rawEnv)) {
    if (!SECRET_ENV_KEYS.has(key) && typeof value === 'string') process.env[key] = value;
  }
}

/** @param {any} bootConfig */
function applyBootEnvironment(bootConfig) {
  applyInternalSecrets(bootConfig.internalSecrets);
  applyPublicEnv(bootConfig.env);
  if (typeof bootConfig.dshHome === 'string' && bootConfig.dshHome.length > 0) process.env[DSH_HOME_KEY] = bootConfig.dshHome;
  if (!process.env.DSH_HARNESS_ROOT && typeof bootConfig.harnessRoot === 'string' && bootConfig.harnessRoot.length > 0) {
    process.env.DSH_HARNESS_ROOT = bootConfig.harnessRoot;
  }
  if (typeof bootConfig.nodeBinDir === 'string' && bootConfig.nodeBinDir.length > 0) {
    const key = pathEnvKey(process.env);
    process.env[key] = prependPath(bootConfig.nodeBinDir, process.env[key]);
  }
  if (bootConfig.primaryRuntime !== undefined) process.env.DSH_PRIMARY_RUNTIME = String(bootConfig.primaryRuntime);
  if (typeof bootConfig.workspace === 'string' && bootConfig.workspace.length > 0 && existsSync(bootConfig.workspace)) {
    process.chdir(bootConfig.workspace);
  }
}

/** @param {any} appBoot @param {string} installAnchor @param {any} bootConfig */
function loadTargetProfile(appBoot, installAnchor, bootConfig) {
  const profileName = typeof bootConfig.profile === 'string' && bootConfig.profile ? bootConfig.profile : 'web';
  const effectiveHome = typeof bootConfig.dshHome === 'string' && bootConfig.dshHome
    ? bootConfig.dshHome
    : (process.env[DSH_HOME_KEY] || join(homedir(), '.dsh'));
  const projectDir = join(effectiveHome, 'profiles', profileName);
  const options = {
    userLayer: !bootConfig.skipUserPlugins,
    bundles: bootConfig.skipUserPlugins ? 'template' : 'manifest',
  };
  const loadedProfile = (existsSync(join(projectDir, 'package.json')) || typeof appBoot.loadProfile !== 'function')
    ? appBoot.loadProfileDirectory('dsh', projectDir, installAnchor, options)
    : appBoot.loadProfile('dsh', profileName, installAnchor, effectiveHome, options);
  appBoot.reportSkippedBundles?.('dsh', loadedProfile);
  return { profileName, loadedProfile };
}

/** @param {any} ctx */
function hasActiveDesktopTasks(ctx) {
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
function installHostControls(ctx) {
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

/** @param {string} text @param {number} limit @param {string} label */
function truncateText(text, limit, label) {
  if (text.length <= limit) return text;
  const clipped = text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '');
  return `${clipped}\n… (${label} truncated at ${limit} characters)`;
}

/** @param {unknown} error @param {any} [StartupError] */
function formatFatalDiagnostic(error, StartupError) {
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

/** @param {string | undefined} host */
function formatConnectHost(host) {
  if (!host || host === '0.0.0.0' || host === '::' || host === '::0') return '127.0.0.1';
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

/** @param {unknown} message @param {any} state @param {() => Promise<void>} stopFn */
function handleControlIpc(message, state, stopFn) {
  if (!isPlainObject(message) || typeof message.type !== 'string') return;
  if (message.type === 'shutdown') {
    void stopFn();
    return;
  }
  if (message.type === 'quit-inspection' && typeof message.requestId === 'number' && Number.isSafeInteger(message.requestId)) {
    const requestId = message.requestId;
    void (async () => {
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
    return;
  }
  if (message.type === 'update-tasks' && typeof message.requestId === 'number' && Number.isSafeInteger(message.requestId)
    && ['inspect', 'lock', 'unlock'].includes(String(message.action))) {
    const requestId = message.requestId;
    const action = message.action;
    void (async () => {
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
}

/**
 * @param {any} state
 * @param {() => Promise<void>} stopFn
 * @param {{ onReadyHandshake: (v: { authSecret: string, bootConfig: any }) => void, onFatalHandshake: (e: Error) => void }} callbacks
 */
function installMessageRouter(state, stopFn, callbacks) {
  /** @type {string | null} */
  let authSecret = null;
  /** @type {any} */
  let bootConfig = null;
  process.on('message', (/** @type {unknown} */ message) => {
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
    handleControlIpc(message, state, stopFn);
  });
}

/** @param {any} bootConfig @param {string} authSecret @param {any} state */
async function bootHost(bootConfig, authSecret, state) {
  if (!bootConfig || typeof bootConfig.harnessRoot !== 'string' || !bootConfig.harnessRoot) {
    throw new Error('Missing harnessRoot in wisle-boot-config');
  }
  applyBootEnvironment(bootConfig);
  const { installAnchor, appBoot, profileBoot, DesktopAuthentication } = await importOfficialHostPackages(bootConfig.harnessRoot);
  state.startupErrorClass = appBoot.StartupError;

  const environment = appBoot.loadLayeredEnv('dsh');
  if (bootConfig.primaryRuntime !== undefined) {
    const value = String(bootConfig.primaryRuntime);
    process.env.DSH_PRIMARY_RUNTIME = value;
    if (isPlainObject(environment)) environment.DSH_PRIMARY_RUNTIME = value;
  }
  const { profileName, loadedProfile } = loadTargetProfile(appBoot, installAnchor, bootConfig);
  const host = typeof bootConfig.host === 'string' && bootConfig.host ? bootConfig.host : '127.0.0.1';
  const port = String(bootConfig.port || 0);
  const pathKey = pathEnvKey(process.env);

  state.runningPromise = profileBoot.runProfile({
    environment,
    profile: profileName,
    resolvedProfile: { profile: loadedProfile, installAnchor },
    patchFiles: Array.isArray(bootConfig.patchFiles) ? bootConfig.patchFiles : [],
    skipUserPlugins: Boolean(bootConfig.skipUserPlugins),
    args: ['--no-open', '--host', host, '--port', port],
    ...(bootConfig.pnpmEntry ? {
      packageManager: {
        command: process.execPath,
        args: ['--expose-internals', bootConfig.pnpmEntry],
        env: {
          ELECTRON_RUN_AS_NODE: '1',
          DSH_DESKTOP_NODE_EXECUTABLE: process.execPath,
          PATH: prependPath(bootConfig.nodeBinDir, process.env[pathKey]),
        },
      },
    } : {}),
  });

  const running = await state.runningPromise;
  if (state.stopping || !process.connected) return;
  state.controls = installHostControls(running.ctx);
  await running.ctx.plugin(DesktopAuthentication, { readSecret: () => authSecret }).await();
  if (state.stopping || !process.connected) return;

  const admission = running.ctx.connection.authentication.authenticate({
    headers: { cookie: `dsh-desktop-session=${authSecret}` },
  });
  if ('rejection' in admission) {
    throw new Error('Desktop authentication provider did not accept its startup credential');
  }
  const url = `${running.ctx.webServer.protocol}//${formatConnectHost(host)}:${String(running.ctx.webServer.port)}/`;
  const injections = running.ctx.webServer.collectIndexInjections(admission.peer);
  if (state.stopping || !process.connected) return;

  await sendIpc({ type: 'ready', url, injections });
  setTimeout(flushCacheSafe, 1500).unref();
}

async function main() {
  const runId = randomUUID();
  /** @type {{ stopping: boolean, stopPromise: Promise<void> | null, runningPromise: Promise<any> | null, controls: any, startupErrorClass: any }} */
  const state = { stopping: false, stopPromise: null, runningPromise: null, controls: null, startupErrorClass: null };
  /** @type {(v: { authSecret: string, bootConfig: any }) => void} */
  let resolveHandshake = () => {};
  /** @type {(e: Error) => void} */
  let rejectHandshake = () => {};
  /** @type {Promise<{ authSecret: string, bootConfig: any }>} */
  const handshakeReady = new Promise((resolve, reject) => {
    resolveHandshake = resolve;
    rejectHandshake = reject;
  });

  const stopFn = () => {
    if (state.stopPromise) return state.stopPromise;
    state.stopping = true;
    state.stopPromise = (async () => {
      rejectHandshake(new Error('Host stopped during startup handshake'));
      let running;
      try {
        running = state.runningPromise ? await state.runningPromise.catch(() => undefined) : undefined;
        if (running?.shutdown) await running.shutdown.shutdown(0);
      } finally {
        flushCacheSafe();
        await sendIpc({ type: 'shutdown-complete' });
        if (process.connected) process.disconnect();
        if (!process.exitCode) process.exit(0);
      }
    })();
    return state.stopPromise;
  };

  installMessageRouter(state, stopFn, {
    onReadyHandshake: resolveHandshake,
    onFatalHandshake: rejectHandshake,
  });
  process.once('disconnect', () => { void stopFn(); });
  await sendIpc({ type: 'starting', runId });

  try {
    const { authSecret, bootConfig } = await handshakeReady;
    if (state.stopping) return;
    await bootHost(bootConfig, authSecret, state);
  } catch (error) {
    if (state.stopping) return;
    const message = error instanceof Error ? error.message : String(error);
    const diagnostic = formatFatalDiagnostic(error, state.startupErrorClass);
    await sendIpc({ type: 'fatal', message, diagnostic });
    console.error(error);
    if (process.connected) process.disconnect();
    process.exit(1);
  }
}

void main();
