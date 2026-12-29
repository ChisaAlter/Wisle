/**
 * Wisle thin wrapper around official @deepseek-ai/dsh boot & DesktopAuthentication host packages.
 * Communicates with the Electron parent via Node IPC using the official desktop-host protocol.
 */

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';

const require = nodeModule.createRequire(import.meta.url);
require('../shared/vendor-module-loader.js').installVendorModuleHooks();
const {
  INTERNAL_SECRET_KEYS,
  constantTimeEqual,
  storeInternalSecrets,
  stripSensitiveEnvKeys,
  deleteSensitiveEnvKeys,
  sanitizeInternalSecrets,
} = require('../shared/secret.js');
const { resolveDshInstallAnchor } = require('../shared/dsh-install-anchor.js');
const { pathKeys, prependPath } = require('../shared/env-path.js');
const { formatConnectHost } = require('../shared/host-url.js');
const { flushCompileCacheSafe, scheduleCompileCacheFlush } = require('../shared/compile-cache-flush.js');

const DSH_HOME_KEY = ['DSH', 'HOME'].join('_');
const BASE64URL_SECRET_RE = /^[A-Za-z0-9_-]{43}$/u;
const MAX_FATAL_DIAGNOSTIC_CHARS = 64 * 1024;
const MAX_ORIGINAL_ERROR_CHARS = 8 * 1024;
const MAX_STARTUP_ENTRY_CHARS = 8 * 1024;
const HOST_INTERNAL_SECRET_KEYS = Object.freeze([
  ...INTERNAL_SECRET_KEYS,
  'DSH_CAPTAIN_CLOUD_CONTROL_TOKEN',
]);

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
  const anchor = resolveDshInstallAnchor(harnessRoot);
  if (anchor) return anchor;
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

/** @param {unknown} rawSecrets */
function applyInternalSecrets(rawSecrets) {
  deleteSensitiveEnvKeys(process.env);
  const clean = sanitizeInternalSecrets(rawSecrets, HOST_INTERNAL_SECRET_KEYS);
  storeInternalSecrets(Object.entries(clean));
}

/** @param {unknown} rawEnv */
function applyPublicEnv(rawEnv) {
  if (!isPlainObject(rawEnv)) return;
  Object.assign(process.env, stripSensitiveEnvKeys(/** @type {Record<string, string | undefined>} */ (rawEnv)));
}

/** @param {any} bootConfig */
function applyBootEnvironment(bootConfig) {
  applyInternalSecrets(bootConfig.internalSecrets);
  applyPublicEnv(bootConfig.env);
  if (typeof bootConfig.dshHome === 'string' && bootConfig.dshHome.length > 0) process.env[DSH_HOME_KEY] = bootConfig.dshHome;
  if (!process.env.DSH_HARNESS_ROOT && typeof bootConfig.harnessRoot === 'string' && bootConfig.harnessRoot.length > 0) {
    process.env.DSH_HARNESS_ROOT = bootConfig.harnessRoot;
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

/**
 * @param {() => Promise<void>} stopFn
 * @param {{ onReadyHandshake: (v: { authSecret: string, bootConfig: any }) => void, onFatalHandshake: (e: Error) => void }} callbacks
 */
function installMessageRouter(stopFn, callbacks) {
  /** @type {string | null} */
  let authSecret = null;
  /** @type {any} */
  let bootConfig = null;
  process.on('message', (/** @type {unknown} */ message) => {
    if (!isPlainObject(message) || typeof message.type !== 'string') return;
    if (message.type === 'desktop-auth') {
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
    if (message.type === 'wisle-boot-config') {
      if (bootConfig !== null) return;
      bootConfig = message;
      if (authSecret !== null) callbacks.onReadyHandshake({ authSecret, bootConfig });
      return;
    }
    if (message.type === 'shutdown') {
      void stopFn();
    }
  });
}

/** @param {any} bootConfig */
function buildPackageManagerOption(bootConfig) {
  if (!bootConfig.pnpmEntry) return {};
  const currentPathKey = pathKeys(process.env)[0] || (process.platform === 'win32' ? 'Path' : 'PATH');
  /** @type {Record<string, string>} */
  const baseEnv = {
    ELECTRON_RUN_AS_NODE: '1',
    DSH_DESKTOP_NODE_EXECUTABLE: process.execPath,
    [currentPathKey]: process.env[currentPathKey] || '',
  };
  const packageManagerEnv = prependPath(
    baseEnv,
    bootConfig.nodeBinDir ? [bootConfig.nodeBinDir] : [],
  );
  return {
    packageManager: {
      command: process.execPath,
      args: ['--expose-internals', bootConfig.pnpmEntry],
      env: packageManagerEnv,
    },
  };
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

  state.runningPromise = profileBoot.runProfile({
    environment,
    profile: profileName,
    resolvedProfile: { profile: loadedProfile, installAnchor },
    patchFiles: Array.isArray(bootConfig.patchFiles) ? bootConfig.patchFiles : [],
    skipUserPlugins: Boolean(bootConfig.skipUserPlugins),
    args: ['--no-open', '--host', host, '--port', port],
    ...buildPackageManagerOption(bootConfig),
  });

  const running = await state.runningPromise;
  if (state.stopping || !process.connected) return;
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
  scheduleCompileCacheFlush();
}

async function main() {
  const runId = randomUUID();
  /** @type {{ stopping: boolean, stopPromise: Promise<void> | null, runningPromise: Promise<any> | null, startupErrorClass: any }} */
  const state = { stopping: false, stopPromise: null, runningPromise: null, startupErrorClass: null };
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
        flushCompileCacheSafe();
        await sendIpc({ type: 'shutdown-complete' });
        if (process.connected) process.disconnect();
        if (!process.exitCode) process.exit(0);
      }
    })();
    return state.stopPromise;
  };

  installMessageRouter(stopFn, {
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
