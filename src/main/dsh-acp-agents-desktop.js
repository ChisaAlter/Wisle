'use strict';

/**
 * Wire the desktop-owned `dsh-acp-agents` Host + Client plugin via a `--patch`
 * overlay and a profile `node_modules/dsh-acp-agents` directory link on every
 * start (full and skip), mirroring `platform-session-overlay.js`.
 */

const { linkIntoProfileModules } = require('./desktop-plugin-link');
const {
  createAliasFilter,
  createOverlayInstaller,
  resolveProjectSourceDir,
} = require('./desktop-plugin-installer');

const DSH_ACP_AGENTS_PACKAGE = 'dsh-acp-agents';
const DSH_ACP_AGENTS_DIR = 'dsh-acp';
const DSH_ACP_AGENTS_INSERT_ID = 'dsh-acp-agents';
const DSH_ACP_AGENTS_ALIASES = [DSH_ACP_AGENTS_PACKAGE, DSH_ACP_AGENTS_INSERT_ID];
const DSH_ACP_AGENTS_OVERLAY_FILENAME = 'desktop-dsh-acp-agents.patch.yml';

const acpAgentsInstaller = createOverlayInstaller({
  packageName: DSH_ACP_AGENTS_PACKAGE,
  overlayFilename: DSH_ACP_AGENTS_OVERLAY_FILENAME,
  label: 'ACP agents',
  resolveSourceDir: () => resolveProjectSourceDir(DSH_ACP_AGENTS_DIR),
  isDisabled: (options) => options.enabled === false,
  linkProfile: (sourceDir, profileDir) => linkIntoProfileModules(sourceDir, profileDir, DSH_ACP_AGENTS_PACKAGE),
  renderOverlay: () => [
    '# Desktop-managed overlay passed to EVERY start (full and skip) via',
    '# --patch: mounts Settings -> Agent (agent-presets) and the T3 Code-style',
    '# Agent-first model selector (conversation.input.model).',
    '# Regenerated on every start; do not edit.',
    '- insert:',
    `    - id: ${DSH_ACP_AGENTS_INSERT_ID}`,
    `      name: ${JSON.stringify(DSH_ACP_AGENTS_PACKAGE)}`,
    '',
  ].join('\n'),
});

/** @param {{ sourceDir?: string, profileDir?: string, enabled?: boolean }} [options] */
function ensureDesktopAcpAgents(options = {}) {
  return acpAgentsInstaller.ensure(options);
}

const withoutAcpAgentsAliases = createAliasFilter(DSH_ACP_AGENTS_ALIASES);

/**
 * Prepare external ACP agents step using the start config snapshot.
 * @param {import('./harness-controller').HarnessController} controller
 * @param {{ acpAgentsEnabled?: boolean }} startConfig
 */
function prepareAcpAgentsStep(controller, startConfig) {
  if (typeof controller.ensureDesktopAcpAgents !== 'function') return null;
  return controller.ensureDesktopAcpAgents({ enabled: startConfig.acpAgentsEnabled === true });
}

/**
 * Record the external ACP agents outcome into patchFiles and Harness logs.
 * @param {import('./harness-controller').HarnessController} controller
 * @param {{ ok?: boolean, added?: boolean, disabled?: boolean, overlayFile?: string } | null | undefined} acpAgents
 * @param {string[]} patchFiles
 */
function recordAcpAgentsResult(controller, acpAgents, patchFiles) {
  if (acpAgents?.overlayFile) patchFiles.push(acpAgents.overlayFile);
  if (acpAgents?.ok && acpAgents.disabled) {
    controller.dsh.log('外部 ACP 智能体插件已按设置关闭', 'app');
  } else if (acpAgents?.ok) {
    controller.dsh.log(acpAgents.added ? '已接入外部 ACP 智能体插件' : '外部 ACP 智能体插件已就绪', 'app');
  }
}

module.exports = {
  DSH_ACP_AGENTS_PACKAGE,
  DSH_ACP_AGENTS_ALIASES,
  DSH_ACP_AGENTS_OVERLAY_FILENAME,
  withoutAcpAgentsAliases,
  ensureDesktopAcpAgents,
  prepareAcpAgentsStep,
  recordAcpAgentsResult,
};
