'use strict';
const path = require('node:path');

/**
 * Resolve and authorize a project root for workspace bundle and IDE import IPC.
 * @param {unknown} candidate
 * @param {() => Record<string, any>} loadConfig
 * @returns {string | null}
 */
function resolveBundleProjectRoot(candidate, loadConfig) {
  const raw = typeof candidate === 'string' && candidate.trim()
    ? candidate.trim()
    : (loadConfig().workspace || '');
  if (!raw) return null;
  try {
    const { loadWorkspaceAuthority } = require('./workspace-authority');
    const authority = loadWorkspaceAuthority();
    if (authority && typeof authority.resolveAuthorizedCwd === 'function') {
      return authority.resolveAuthorizedCwd(raw);
    }
  } catch {
    // Fallback to resolved path when authority cannot be loaded.
  }
  return path.resolve(raw);
}

/**
 * Register workspace bundle and external IDE import IPC channels.
 * @param {{
 *   handle: (channel: string, handler: (...args: any[]) => any) => void,
 *   loadConfig: () => Record<string, any>,
 *   app: { getPath: (name: 'userData') => string },
 *   sendPluginProgress: (event: any, payload: any) => void,
 *   restartAfterProfileWrite: (event: any, result: any, startHarness: any, downMessage: string) => Promise<any>,
 *   startHarness: any,
 *   harnessDownAfterAdd: string,
 * }} deps
 */
function registerWorkspaceBundleIpc({
  handle,
  loadConfig,
  app,
  sendPluginProgress,
  restartAfterProfileWrite,
  startHarness,
  harnessDownAfterAdd,
}) {
  handle('shell:workspace-bundle-inspect', (/** @type {any} */ _event, /** @type {any} */ options = {}) => {
    const projectRoot = resolveBundleProjectRoot(options?.projectRoot, loadConfig);
    if (!projectRoot) {
      return { ok: false, exists: false, error: 'workspace-not-configured', plugins: [], skills: [], mcpServers: [], requiredEnvVars: [], summary: { total: 0, installed: 0, missing: 0 }, rawYaml: '' };
    }
    const { listInstalledPlugins } = require('./marketplace-install');
    const { inspectWorkspaceBundle } = require('./workspace-bundle');
    return inspectWorkspaceBundle({
      projectRoot,
      installedPlugins: listInstalledPlugins().plugins || [],
    });
  });

  handle('shell:workspace-bundle-apply', async (/** @type {any} */ event, /** @type {any} */ options = {}) => {
    const projectRoot = resolveBundleProjectRoot(options?.projectRoot, loadConfig);
    if (!projectRoot) {
      return { ok: false, error: 'workspace-not-configured', plugins: [], skills: [], mcpServers: [], needsRestart: false };
    }
    const config = loadConfig();
    const { installImportPlugin } = require('./marketplace-install');
    const { applyWorkspaceBundle } = require('./workspace-bundle');
    const result = await applyWorkspaceBundle({
      projectRoot,
      confirmed: options?.confirmed === true,
      selectedPlugins: Array.isArray(options?.selectedPlugins) ? options.selectedPlugins : undefined,
      selectedSkills: Array.isArray(options?.selectedSkills) ? options.selectedSkills : undefined,
      selectedMcpServers: Array.isArray(options?.selectedMcpServers) ? options.selectedMcpServers : undefined,
      envValues: options?.envValues && typeof options.envValues === 'object' ? options.envValues : undefined,
      overwrite: options?.overwrite === true,
      installPluginFn: (/** @type {string} */ spec) => installImportPlugin(spec, {
        token: config.githubToken,
        onProgress: (/** @type {any} */ payload) => sendPluginProgress(event, payload),
      }),
    });
    if (result.needsRestart) {
      const restarted = await restartAfterProfileWrite(event, { ok: true }, startHarness, harnessDownAfterAdd);
      return {
        ...result,
        harnessStarted: restarted.harnessStarted,
        ...(restarted.proceeded === false ? { proceeded: false, code: restarted.code } : {}),
      };
    }
    return result;
  });

  handle('shell:workspace-bundle-export', (/** @type {any} */ _event, /** @type {any} */ options = {}) => {
    const projectRoot = resolveBundleProjectRoot(options?.projectRoot, loadConfig);
    if (!projectRoot) {
      return { ok: false, error: 'workspace-not-configured', yaml: '' };
    }
    const { listInstalledPlugins } = require('./marketplace-install');
    const { exportWorkspaceBundle } = require('./workspace-bundle');
    return exportWorkspaceBundle({
      projectRoot,
      name: typeof options?.name === 'string' ? options.name : '',
      installedPlugins: listInstalledPlugins().plugins || [],
      selectedPlugins: Array.isArray(options?.selectedPlugins) ? options.selectedPlugins : undefined,
      selectedSkills: Array.isArray(options?.selectedSkills) ? options.selectedSkills : undefined,
      selectedMcpServers: Array.isArray(options?.selectedMcpServers) ? options.selectedMcpServers : undefined,
      write: options?.write === true,
    });
  });

  handle('shell:ide-import-scan', async (/** @type {any} */ _event, /** @type {any} */ options = {}) => {
    const projectRoot = resolveBundleProjectRoot(options?.projectRoot, loadConfig) || undefined;
    const { scanImportAsync } = require('./data-import');
    const scan = await scanImportAsync({
      sourcePreset: typeof options?.sourcePreset === 'string' ? options.sourcePreset : 'cursor',
      projectRoot,
      mcpJsonText: typeof options?.mcpJsonText === 'string' ? options.mcpJsonText : undefined,
    });
    const { _ideOptions, ...publicScan } = /** @type {Record<string, any>} */ (scan);
    return publicScan;
  });

  handle('shell:ide-import-apply', async (/** @type {any} */ _event, /** @type {any} */ options = {}) => {
    if (options?.confirmed !== true) {
      return { ok: false, error: 'confirmation-required', mcp: [], skills: [] };
    }
    const projectRoot = resolveBundleProjectRoot(options?.projectRoot, loadConfig) || undefined;
    const { runImport } = require('./data-import');
    return runImport({
      sourcePreset: typeof options?.sourcePreset === 'string' ? options.sourcePreset : 'cursor',
      projectRoot,
      mcpJsonText: typeof options?.mcpJsonText === 'string' ? options.mcpJsonText : undefined,
      selectedMcpIds: Array.isArray(options?.selectedMcpIds) ? options.selectedMcpIds : [],
      selectedSkillIds: Array.isArray(options?.selectedSkillIds) ? options.selectedSkillIds : [],
      overwrite: options?.overwrite === true,
      userDataDir: app.getPath('userData'),
    });
  });
}

module.exports = { registerWorkspaceBundleIpc };
