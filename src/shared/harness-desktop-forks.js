'use strict';

const { CLIENT_FILES } = require('./harness-desktop-forks-client');
const { FORK_FILES } = require('./harness-desktop-forks-files');
const {
  runDesktopForkAssertions,
  syncDesktopPackageVersions: syncDesktopPackageVersionsImpl,
} = require('./harness-desktop-forks-assert');
const {
  NON_BEHAVIORAL_UPSTREAM_DIFFS,
  runUpstreamDiffCoverage,
} = require('./harness-upstream-diff-coverage');

/** @type {Array<{ dir: string, name: string, version?: string, skipTsconfig?: boolean }>} */
const DESKTOP_PACKAGES = [
  { dir: 'packages/experimental/agent-team-profile', name: '@deepseek-ai/dsh-experimental-agent-team-profile' },
  { dir: 'packages/client/ui-agents-panel', name: '@deepseek-ai/dsh-client-ui-agents-panel' },
  { dir: 'packages/client/ui-codex-sidebar', name: 'dsh-plugin-codex-ui', version: '0.2.0', skipTsconfig: true },
  { dir: 'packages/client/ui-diff', name: '@deepseek-ai/dsh-client-ui-diff' },
  { dir: 'packages/client/ui-files', name: '@deepseek-ai/dsh-client-ui-files' },
  { dir: 'packages/client/ui-git', name: '@deepseek-ai/dsh-client-ui-git' },
  { dir: 'packages/client/ui-message-edit', name: '@deepseek-ai/dsh-client-ui-message-edit' },
  { dir: 'packages/client/ui-preview', name: '@deepseek-ai/dsh-client-ui-preview' },
  { dir: 'packages/client/ui-settings-mcp', name: '@deepseek-ai/dsh-client-ui-settings-mcp' },
  { dir: 'packages/client/ui-settings-remote', name: '@deepseek-ai/dsh-client-ui-settings-remote' },
  { dir: 'packages/client/ui-settings-market', name: '@deepseek-ai/dsh-client-ui-settings-market' },
  { dir: 'packages/client/ui-settings-skills', name: '@deepseek-ai/dsh-client-ui-settings-skills' },
  { dir: 'packages/client/ui-surfaces', name: '@deepseek-ai/dsh-client-ui-surfaces' },
  { dir: 'packages/client/ui-titlebar', name: '@deepseek-ai/dsh-client-ui-titlebar' },
  { dir: 'packages/client/ui-user-terminal', name: '@deepseek-ai/dsh-client-ui-user-terminal' },
  { dir: 'packages/client/ui-visual-replies', name: '@deepseek-ai/dsh-client-ui-visual-replies', version: '0.2.1-alpha.1' },
  { dir: 'packages/host/mcp-servers', name: '@deepseek-ai/dsh-host-mcp-servers' },
  { dir: 'packages/host/skill-inventory', name: '@deepseek-ai/dsh-host-skill-inventory' },
  { dir: 'packages/llm/llm-vision-fallback', name: '@deepseek-ai/dsh-llm-vision-fallback' },
  { dir: 'packages/mcp/mcp-servers-file', name: '@deepseek-ai/dsh-mcp-servers-file' },
  { dir: 'packages/client/ui-directory-picker-browse', name: '@deepseek-ai/dsh-client-ui-directory-picker-browse' },
  { dir: 'packages/host/directory-picker-browse', name: '@deepseek-ai/dsh-host-directory-picker-browse' },
];

/** @type {import('./harness-desktop-forks-assert').CompositionRow[]} */
const COMPOSITION_ROWS = [
  { file: 'packages/bundle/base/cordis.patch.yml', id: 'dsh-deepseek-tools', name: 'dsh-deepseek-tools' },
  { file: 'packages/bundle/base/cordis.patch.yml', id: 'llm-vision-fallback', name: '@deepseek-ai/dsh-llm-vision-fallback', config: { maxOutputTokens: 2048, timeoutMs: 120000 } },
  { file: 'packages/bundle/base/cordis.patch.yml', id: 'mcp-servers-file', name: '@deepseek-ai/dsh-mcp-servers-file' },
  { file: 'packages/bundle/base/cordis.patch.yml', id: 'session-query-sqlite', name: '@deepseek-ai/dsh-session-query-sqlite', config: { preparedSessionCacheSize: 16 } },
  { file: 'packages/bundle/web-app/cordis.patch.yml', id: 'visual-replies', name: '@deepseek-ai/dsh-client-ui-visual-replies' },
  { file: 'packages/bundle/web-app/cordis.patch.yml', id: 'directory-picker', name: '@deepseek-ai/dsh-host-directory-picker-browse' },
  { file: 'packages/bundle/web-app/cordis.patch.yml', id: 'mcp-servers', name: '@deepseek-ai/dsh-host-mcp-servers' },
  { file: 'packages/bundle/web-app/cordis.patch.yml', id: 'skill-inventory', name: '@deepseek-ai/dsh-host-skill-inventory' },
  { file: 'packages/bundle/web-app/cordis.patch.yml', id: 'ui-codex-sidebar', name: 'dsh-plugin-codex-ui' },
  { file: 'packages/bundle/web-app/cordis.patch.yml', id: 'ui-titlebar', name: '@deepseek-ai/dsh-client-ui-titlebar' },
  { file: 'packages/bundle/web-app/cordis.patch.yml', id: 'ui-git', name: '@deepseek-ai/dsh-client-ui-git' },
  { file: 'packages/bundle/web-app/cordis.patch.yml', id: 'ui-user-terminal', name: '@deepseek-ai/dsh-client-ui-user-terminal' },
  { file: 'packages/bundle/web-app/cordis.patch.yml', id: 'ui-surfaces', name: '@deepseek-ai/dsh-client-ui-surfaces' },
  { file: 'packages/bundle/web-app/cordis.patch.yml', id: 'ui-files', name: '@deepseek-ai/dsh-client-ui-files' },
  { file: 'packages/bundle/web-app/cordis.patch.yml', id: 'ui-diff', name: '@deepseek-ai/dsh-client-ui-diff' },
  { file: 'packages/bundle/web-app/cordis.patch.yml', id: 'ui-preview', name: '@deepseek-ai/dsh-client-ui-preview' },
  { file: 'packages/bundle/web-app/cordis.patch.yml', id: 'ui-agents-panel', name: '@deepseek-ai/dsh-client-ui-agents-panel' },
  { file: 'packages/bundle/web-app/cordis.patch.yml', id: 'ui-settings-remote', name: '@deepseek-ai/dsh-client-ui-settings-remote' },
  { file: 'packages/bundle/web-app/cordis.patch.yml', id: 'ui-settings-mcp', name: '@deepseek-ai/dsh-client-ui-settings-mcp' },
  { file: 'packages/bundle/web-app/cordis.patch.yml', id: 'ui-settings-skills', name: '@deepseek-ai/dsh-client-ui-settings-skills' },
  { file: 'packages/bundle/web-app/cordis.patch.yml', id: 'ui-message-edit', name: '@deepseek-ai/dsh-client-ui-message-edit' },
  { file: 'packages/bundle/web-app/cordis.patch.yml', id: 'ui-directory-picker-browse', name: '@deepseek-ai/dsh-client-ui-directory-picker-browse' },
  { file: 'packages/bundle/sdk-minimal/cordis.patch.yml', id: 'llm-deepseek', name: '@deepseek-ai/dsh-llm-deepseek-api-key', config: { streamIdleTimeoutMs: 300000 } },
  ...['standard', 'ptc'].map(preset => ({
    file: `packages/bundle/web-app/presets/${preset}.patch.yml`,
    id: 'tool-subagent-control', name: '@deepseek-ai/dsh-tool-subagent-control', config: { interrupt: true },
  })),
];

/** @type {Array<{ pkg: string, includes?: string[], excludes?: string[] }>} */
const HOST_COMPILED_RUNTIME_MARKERS = [
  { pkg: '@deepseek-ai/dsh-session', includes: ['REDACTION_FAILURE_TEXT', 'createStreamRedactor', 'setSessionAppendSanitizer', 'redactValueWithStatus'] },
  { pkg: '@deepseek-ai/dsh-tools', includes: ['safeOutputPublish', 'redactToolResult', 'redactContentBlocksWithStatus', 'createEndTurnTool'] },
  { pkg: '@deepseek-ai/dsh-agent-loop', includes: ['session-log', 'TurnStoppingConvergenceGate'] },
  { pkg: '@deepseek-ai/dsh-spill', includes: ['sanitizeSpillText', 'SpillRedactionError'] },
  { pkg: '@deepseek-ai/dsh-spill-policy', includes: ['REDACTION_FAILURE_TEXT'] },
  { pkg: '@deepseek-ai/dsh-spill-local', includes: ['sanitizeSpillText'] },
  { pkg: '@deepseek-ai/dsh-tool-registry-ptc', includes: ['ptc-program', 'withholding durable copy (fail-closed)', '__ptcCatalog', 'ptc:dynamic-catalog-boundary'], excludes: ['logging the original settled content'] },
  { pkg: '@deepseek-ai/dsh-mcp-client', includes: ['registerActiveSecret', 'unregisterActiveSecret', 'countInlineMcpTools'] },
  { pkg: '@deepseek-ai/dsh-subagent', includes: ['WORKTREE_DIRTY_TOO_LARGE', 'SUBAGENT_SEED_REF_PREFIX', 'subagent/parked', 'SubagentBriefTracker', 'prepareIsolatedWorktree', 'sandboxModeOverride', 'delegatedApproval'] },
  { pkg: '@deepseek-ai/dsh-tool-subagent', includes: ['worktree_base'] },
  { pkg: '@deepseek-ai/dsh-repeat-tool-reminder', includes: ['normalizeErrorFingerprint', 'REPEAT_TOOL_TIMEOUT_BLOCKED'] },
  { pkg: '@deepseek-ai/dsh-tool-fs-search', includes: ['SEARCH_BROAD_ROOT', 'expandHomePrefix', 'isBroadSearchRoot'] },
  { pkg: '@deepseek-ai/dsh-user-approval', includes: ['canBypassFullAccessNever', 'explicitConfirm', 'normalizeApprovalDetails'] },
  { pkg: '@deepseek-ai/dsh-schedule', includes: ['schedule/before-deliver', 'cloneScheduleMetadata'] },
  { pkg: '@deepseek-ai/dsh-session-query', includes: ['rightbar'] },
  { pkg: '@deepseek-ai/dsh-user-questions', includes: ['isOwnerOnlyBlockingIntent'] },
];

// Only cross-package names, persisted keys, wire values and bundle settings belong here.
/** @type {import('./harness-desktop-forks-assert').ForkMarker[]} */
const FORK_FILE_MARKERS = [
  ...FORK_FILES.concat(CLIENT_FILES).map(file => ({ file, inventory: true })),

  // Model providers extend these slots. The DeepSeek account must leave the launcher to the host.
  {
    file: 'packages/client/ui-settings-models/src/client/index.ts',
    includes: ['authorization/settled'],
    slots: { 'settings.models.header': 'list/root', 'settings.models.provider-card.extras': 'list/root' },
  },
  {
    file: 'packages/client/ui-settings-models/src/client/slot-contract.ts',
    includes: ['settings.models.header', 'settings.models.provider-card.extras', 'ModelsHeaderOwnerProps', 'oauthConfigured'],
  },
  {
    file: 'packages/client/ui-settings-account/src/client/index.ts',
    includes: ['deepseek-account.runtime', 'settings.models.header'],
    excludes: ['settings.launcher', 'settings.notice'],
  },

  // Public extension slots and the desktop bridge.
  // Hydration preserves the loading probes supplied by the desktop boot page.
  { file: 'packages/client/ui-renderer/src/client/renderer.ts', includes: ['data-dshd-boot-'] },
  {
    file: 'packages/client/ui-layout/src/client/index.ts',
    slots: { surfaces: 'single/session-maybe', 'shell.titlebar.trailing': 'list/root', 'shell.terminalDrawer': 'single/session-maybe' },
  },
  { file: 'packages/client/ui-layout/src/client/service.ts', includes: ['ShellMode', 'ShellModeSnapshot', 'LayoutChromeSnapshot'] },
  { file: 'packages/client/ui-sidebar/src/client/index.ts', slots: { 'sidebar.sections.before': 'list/root', 'sidebar.sections.after': 'list/root' } },
  { file: 'packages/client/ui-sidebar/src/client/contract/slots.ts', includes: ['sidebar.sections.before', 'sidebar.sections.after'] },
  { file: 'packages/client/ui-workspace/src/client/index.ts', slots: { 'sidebar.session.row.badge': 'list/root', 'shell.titlebar.tabs.leading': 'list/root' }, includes: ['workspace.directory', 'session.delete'] },
  { file: 'packages/client/ui-workspace/src/client/contract/slots.ts', includes: ['sidebar.session.row.badge', 'shell.titlebar.tabs.leading'] },
  { file: 'packages/client/ui-workspace/src/client/navigation.ts', includes: ['scratchCwd', 'registerDirectoryAction'] },
  { file: 'packages/client/ui-workspace/src/client/session-tabs.ts', includes: ['dsh.desktop.sessionTabs.v1'] },
  { file: 'packages/client/ui-workspace/src/client/shortcuts.ts', includes: ['workspace.reveal', 'openWorkspacePath'] },
  { file: 'packages/client/ui-session-panel/src/client/index.ts', includes: ['shell.titlebar.trailing'], excludes: ['conversation.session.header.utilities'] },
  { file: 'packages/client/ui-jobs/src/client/index.ts', includes: ['conversation.session.panel.activity.icon'] },
  { file: 'packages/computer-use/cua/src/client/mount.ts', includes: ['conversation.session.panel.activity.icon'] },
  // Mobile result notifications use the same optional exit kind on live and reconnected feeds.
  { file: 'packages/client/ui-session-status/src/index.ts', includes: ['endKind', 'completedTurn'] },
  { file: 'packages/client/ui-session-status/src/types.ts', includes: ['endKind?', 'SessionReadState'] },
  { file: 'packages/client/ui-titlebar/src/client/apply.ts', includes: ['surfaces.toggle', 'terminal.drawer.toggle', 'dsh:toggle-bot-task-deck'] },
  { file: 'packages/client/ui-surfaces/src/client/apply.ts', includes: ['surfaces.whale-ui', 'openResourceIn', 'openTabIn', 'subscribeOpenWorkbenchFile'] },
  { file: 'packages/client/ui-surfaces/src/client/index.ts', includes: ['WhaleUiOwnerProps'] },
  { file: 'packages/client/ui-surfaces/src/client/SurfacesRoot.tsx', includes: ['surfaces.whale-ui', 'openOfficeDocument'] },
  { file: 'packages/client/ui-surfaces/src/client/openpath-intercept.ts', includes: ['surfaceOnly'] },
  { file: 'packages/client/ui-chat/src/client/chat/register-node-renderers.ts', includes: ['surfaces.whale-ui'] },
  { file: 'packages/client/ui-chat/src/index.ts', includes: ['DSHD_WHALE_UI_ENABLED', 'whale-ui'] },
  { file: 'packages/client/ui-chat/src/client/chat/WhaleUiFrame.tsx', includes: ['state-patch', 'whaleUiViewer', 'open-file'] },
  {
    file: 'packages/client/ui-primitives/src/client/index.ts',
    exports: [
      'SettingsSelect', 'ReviewDiff', 'ResizeSeparator', 'DEFAULT_PROGRESSIVE_CHUNK_LINES', 'InfoTip',
      'SettingsPage', 'SettingsPageHeader', 'SettingsGroup', 'SettingsRow', 'SettingsFieldRow', 'SettingsTextarea', 'SettingsDirtyBar',
    ],
  },
  { file: 'packages/client/ui-conversation/src/client/apply.ts', slots: { 'conversation.composer.dock.leading': 'list/session-maybe' }, includes: ['settings.appearance.item'] },
  { file: 'packages/client/ui-conversation/src/client/contract/slots.ts', includes: ['HeroOptionsOwnerProps', 'openWithDraft'] },
  { file: 'packages/client/ui-conversation/src/client/skeleton/ConversationRoot.module.css', includes: ['data-conversation-leading-title'] },
  { file: 'packages/client/ui-conversation/src/client/input/desktop-draft-images.ts', includes: ['wisle.draft-images.v1.'] },
  { file: 'packages/client/ui-attachment/src/AttachmentRail.tsx', includes: ['data-image-remove', 'css.belowRemove'] },
  { file: 'packages/client/ui-attachment/src/AttachmentRail.module.css', includes: ['.belowRemove'] },
  { file: 'packages/client/ui-attachment/src/client/ComposerAttachments.tsx', includes: ['data-image-remove'] },
  { file: 'packages/client/ui-attachment/src/client/ComposerAttachments.module.css', includes: ['.remove::before'] },
  { file: 'packages/client/ui-user-questions/src/client/QuestionComposer.tsx', includes: ['data-single'] },
  { file: 'packages/client/ui-user-questions/src/client/QuestionComposer.module.css', includes: ['.footer[data-single] .pager'] },
  { file: 'packages/client/ui-model-selection/src/client/ModelSelect.tsx', excludes: ['menu.alsoDefault'] },
  { file: 'packages/client/ui-model-selection/src/client/slots.ts', includes: ['ModelSelectInjected'], excludes: ['setSessionOnly'] },
  { file: 'packages/client/ui-model-selection/src/client/service.ts', includes: ['llm/models-updated'] },
  { file: 'packages/client/ui-settings/src/client/contract/slots.ts', includes: ['settings.appearance.item', 'SettingsAppearanceItemOwnerProps'] },
  { file: 'packages/client/ui-settings-general/src/client/index.ts', slots: { 'settings.launcher': 'single/root' } },
  { file: 'packages/client/ui-settings-general/src/client/desktop-shell.ts', includes: ['remoteWorkspaceEnabled', 'dshImEnabled', 'acpAgentsEnabled', 'approvalPopupEnabled'] },
  { file: 'packages/client/ui-files/src/client/shell.ts', includes: ['searchContent', 'cancelSearch', 'deleteToTrash'] },
  { file: 'packages/client/ui-files/src/client/FilePreview.tsx', includes: ['FILE_CHANGED'] },
  { file: 'packages/client/ui-git/src/client/GitActionsControl.tsx', includes: ['gitCommitPreview', 'review_changed'] },
  { file: 'packages/client/ui-diff/src/client/shell.ts', includes: ['gitStagePatch', 'gitUnstagePatch', 'appendComposerText'] },
  { file: 'packages/client/ui-directory-picker-browse/src/client/index.ts', includes: ['pickWorkspaceDirectory'] },
  { file: 'packages/client/ui-theme/src/theme-settings.ts', includes: ['minimalMode', 'minimalModeSuggestions', 'minimalModeSnoozedUntil', 'skinWallpaperEnabled', 'windowAcrylic'] },
  { file: 'packages/client/ui-theme/src/appearance-apply.ts', includes: ['data-dsh-minimal', 'dsh:render-mode'] },
  { file: 'packages/client/ui-theme/src/wallpaper.ts', includes: ['data-dsh-transparent', 'data-dsh-window-material'] },
  { file: 'packages/client/connection/src/rpc.ts', includes: ['resetStreams'] },
  { file: 'packages/client/shortcuts/src/policy.ts', includes: ['local-first'] },

  // Shared session, tool and authorization APIs.
  { file: 'packages/api/session-controller/src/commands.ts', includes: ['presentation rightbar must be "none" when provided'] },
  { file: 'packages/api/session-controller/src/index.ts', includes: ['session/before-cancel', 'idleReleaseMs', 'modelController.catalog()'] },
  { file: 'packages/api/session-controller/src/types.ts', includes: ['workspaceId', 'agentPreset'] },
  { file: 'packages/api/workspace-controller/src/types.ts', includes: ['scratchCwd'] },
  { file: 'packages/api/remotes/src/client/index.ts', includes: ['AuthorizationStreamEvent', 'CredentialRecordInfo'] },
  { file: 'packages/api/remotes/src/remote-events.ts', includes: ['authorization/settled'] },
  { file: 'packages/credentials/authorization/src/types.ts', includes: ['authorization/settled', 'AuthorizationWirePrompt'] },
  { file: 'packages/credentials/credentials/src/types.ts', includes: ['CredentialRecordInfo'] },
  { file: 'packages/core/agent-loop/src/index.ts', exports: ['TurnStoppingConvergenceGate'], includes: ['maxTokensRecoveryLimit', 'turnStoppingDeadlineMs'] },
  { file: 'packages/core/session/src/index.ts', exports: ['setSessionAppendSanitizer'], includes: ['./redaction-core.ts'] },
  { file: 'packages/core/session/src/redaction-core.ts', exports: ['createStreamRedactor', 'redactValueWithStatus', 'REDACTION_FAILURE_TEXT'] },
  { file: 'packages/core/session/src/known-event-types.ts', includes: ['subagent/parked', 'subagent/worktree-seed'] },
  { file: 'packages/core/tools/src/index.ts', includes: ['./redaction.ts', './end-turn.ts', 'setSessionAppendSanitizer'] },
  { file: 'packages/core/tools/src/redaction.ts', exports: ['redactContentBlocksWithStatus', 'redactToolResult', 'safeOutputPublish'] },
  { file: 'packages/core/tools/src/end-turn.ts', exports: ['createEndTurnTool', 'registerEndTurnTool'] },
  { file: 'packages/core/tool-registry-ptc/src/ts-types.ts', includes: ['__ptcCatalog', 'ptc:dynamic-catalog-boundary'] },
  { file: 'packages/core/tool-registry-ptc/src/ptc.ts', includes: ['ptc-program', 'safeOutputPublish'] },
  { file: 'packages/llm/llm/src/types.ts', includes: ['compactionThreshold', 'contextManagement'] },
  { file: 'packages/llm/llm/src/content.ts', exports: ['requireValidToolCallIdentity'] },
  { file: 'packages/llm/llm/src/retry-policy.ts', includes: ['STREAM_CLOSED'] },
  { file: 'packages/llm/llm-pi-ai/src/adapter.ts', includes: ['LLM_REQUEST_TIMEOUT'] },
  { file: 'packages/llm/llm-pi-ai/src/auth.ts', exports: ['getOrCreateDeviceId'] },
  { file: 'packages/mcp/mcp-client/src/config.ts', includes: ['globalInlineCap'] },
  { file: 'packages/mcp/mcp-client/src/index.ts', includes: ['toolDiscoveryMode', 'statusLastError'] },
  { file: 'packages/mcp/mcp-client/src/credentials.ts', includes: ['registerActiveSecret', 'unregisterActiveSecret'] },
  { file: 'packages/plan/plan-mode/src/execution-gate.ts', exports: ['evaluatePlanModeToolGate'] },
  { file: 'packages/preset/agent-preset-registry/src/definition.ts', includes: ['hidden'] },
  { file: 'packages/preset/agent-preset-registry/src/index.ts', includes: ['hidden'] },
  { file: 'packages/sandbox/sandbox-windows-acl/src/index.ts', exports: ['revokeWorkspaceGrant'], includes: ['extraDirs', 'extraWriteSids', 'revokeWorkspaceAclOnDispose'] },
  { file: 'packages/sandbox/sandbox-windows-acl/src/runner.ts', includes: ['--extra-dir', '--extra-sid'] },
  { file: 'packages/sandbox/sandbox-local/src/index.ts', includes: ['revokeWorkspaceAclOnDispose'] },
  { file: 'packages/spill/spill/src/index.ts', includes: ['SpillRedactionError', 'sanitizeSpillText'] },
  { file: 'packages/spill/spill-policy/src/index.ts', includes: ['maxReadInlineTokens', 'redactContentBlocksWithStatus'] },
  { file: 'packages/subagent/subagent/src/types.ts', includes: ['ContinuableEnvironment', 'admissionPolicy', 'agentPreset', 'SubagentParkedEventData', 'SubagentWorktreeSeedEventData', 'sandboxModeOverride', 'delegatedApproval'] },
  {
    file: 'packages/subagent/subagent/src/index.ts',
    includes: ['registerContinuationPolicy', 'SubagentInterruptOptions', 'isParked', 'subagent/brief'],
    exports: ['createIsolatedSubagentWorktree', 'SUBAGENT_SEED_REF_PREFIX', 'SubagentBriefTracker', 'prepareIsolatedWorktree'],
  },
  { file: 'packages/subagent/tool-subagent/src/index.ts', includes: ['subagent/delegate', 'worktreeIsolation', 'worktree_base'] },
  { file: 'packages/lsp/lsp/src/types.ts', includes: ['LspDiagnostic', 'supportsFile'] },
  { file: 'packages/experimental/liveshare/src/endpoint-classification.ts', ownerOnly: ['skillInventory/create', 'session/setPresentation', 'authorization/start', 'credentials/describeRecords'] },

  // Boot and deployment settings consumed outside their packages.
  { file: 'apps/cli/src/args.ts', includes: ['skip-user-plugins'] },
  { file: 'apps/cli/config/agent-presets/standard/agent.cordis.yml', includes: ['hooks-claude-code', 'hooks-codex', 'DSH_PROJECT_HOOKS'] },
  { file: 'packages/boot/app-boot/src/profile-context.ts', includes: ['DSHD_PROFILE_DEFAULT_PATCH'], exports: ['readProfileDefaultPatches'] },
  { file: 'packages/boot/app-boot/src/profile.ts', includes: ['DSHD_PLUGIN_MARKET_INDEX'] },
  { file: 'packages/bundle/base/cordis.patch.yml', includes: ['DSH_FS_OBSERVATION_POLICY'] },
  { file: 'packages/experimental/plugin-market-bundle/cordis.patch.yml', includes: ['DSHD_PLUGIN_MARKET_INDEX'] },
  { file: 'packages/shell/bash-local/src/index.ts', includes: ['GIT_TERMINAL_PROMPT'] },
  { file: 'packages/shell/pwsh-local/src/index.ts', includes: ['GIT_TERMINAL_PROMPT', 'PYTHONUTF8'] },
  { file: 'patches/@earendil-works__pi-ai@1.9.0.patch', includes: ['forceDeveloperRole', 'openai-organization', 'buildRedirectUri'] },
];

/**
 * @param {string} vendorRoot
 * @param {string} npmVersion
 * @param {typeof DESKTOP_PACKAGES} [desktopPackages]
 * @returns {string[]}
 */
function syncDesktopPackageVersions(vendorRoot, npmVersion, desktopPackages = DESKTOP_PACKAGES) {
  return syncDesktopPackageVersionsImpl(vendorRoot, npmVersion, desktopPackages);
}

/**
 * @param {string} vendorRoot
 * @param {string} npmVersion
 */
function assertDesktopForks(vendorRoot, npmVersion) {
  runDesktopForkAssertions(vendorRoot, npmVersion, {
    desktopPackages: DESKTOP_PACKAGES,
    compositionRows: COMPOSITION_ROWS,
    forkFileMarkers: FORK_FILE_MARKERS,
  });
}

/**
 * @param {string} repoRoot
 * @param {{
 *   baselineCommit?: string,
 *   desktopPackages?: typeof DESKTOP_PACKAGES,
 *   forkMarkers?: typeof FORK_FILE_MARKERS,
 *   nonBehavioralDiffs?: typeof NON_BEHAVIORAL_UPSTREAM_DIFFS,
 *   git?: (cwd: string, args: string[]) => { status: number, stdout: string, stderr: string },
 * }} [options]
 * @returns {{ skipped: boolean, reason?: string, baseline?: string, checked?: number }}
 */
function assertUpstreamDiffCoverage(repoRoot, options = {}) {
  return runUpstreamDiffCoverage(repoRoot, {
    ...options,
    desktopPackages: options.desktopPackages || DESKTOP_PACKAGES,
    forkMarkers: options.forkMarkers || FORK_FILE_MARKERS,
    nonBehavioralDiffs: options.nonBehavioralDiffs || NON_BEHAVIORAL_UPSTREAM_DIFFS,
  });
}

module.exports = {
  DESKTOP_PACKAGES,
  COMPOSITION_ROWS,
  FORK_FILE_MARKERS,
  NON_BEHAVIORAL_UPSTREAM_DIFFS,
  HOST_COMPILED_RUNTIME_MARKERS,
  syncDesktopPackageVersions,
  assertDesktopForks,
  assertUpstreamDiffCoverage,
};
