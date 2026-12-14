'use strict';

/**
 * Wave 5 upstream fork markers for dual-account UI decoupling and Models page extension slots.
 * @type {Array<{ file: string, includes?: string[], excludes?: string[] }>}
 */
const WAVE5_FORK_FILE_MARKERS = [
  // Models page list extension slots (`settings.models.header` & `settings.models.provider-card.extras`).
  {
    file: 'packages/client/ui-settings-models/src/client/slot-contract.ts',
    includes: [
      "'settings.models.header': { kind: 'list'; scope: 'root'; owner: ModelsHeaderOwnerProps }",
      "'settings.models.provider-card.extras': { kind: 'list'; scope: 'root'; owner: ProviderCardExtrasOwnerProps }",
      'export interface ModelsHeaderOwnerProps',
      'oauthConfigured?: boolean',
    ],
  },
  {
    file: 'packages/client/ui-settings-models/src/client/index.ts',
    includes: [
      'ModelsHeaderOwnerProps',
      "'settings.models.header': { kind: 'list', scope: 'root' }",
      "'settings.models.provider-card.extras': { kind: 'list', scope: 'root' }",
    ],
  },
  {
    file: 'packages/client/ui-settings-models/src/client/ProviderOAuthControl.tsx',
    includes: ['extras?: ReactNode', '{extras}'],
  },
  {
    file: 'packages/client/ui-settings-models/src/client/ModelsSection.tsx',
    includes: [
      "'settings.models.header'",
      "'settings.models.provider-card.extras'",
      'providerCardOwnerProps',
      'renderProviderCardSeats',
    ],
  },
  {
    file: 'packages/client/ui-settings-models/tests/apply.client.spec.ts',
    includes: [
      "expect(before.slots.spec('settings.models.header')).toMatchObject({ kind: 'list', scope: 'root' })",
      "expect(before.slots.spec('settings.models.provider-card.extras')).toMatchObject({ kind: 'list', scope: 'root' })",
    ],
  },
  {
    file: 'packages/client/ui-settings-models/tests/components.client.spec.tsx',
    includes: ["call[0] === 'settings.models.header'", "call[0] === 'settings.models.provider-card.extras'"],
  },
  {
    file: 'packages/client/ui-settings-models/tests/provider-oauth.client.spec.tsx',
    includes: ['models-header-slot', 'provider-extras-slot'],
  },
  // DeepSeek Account decoupling: yield `settings.launcher`, `settings.notice`, and `settings.section('account')`; mount runtime overlay & Models header.
  {
    file: 'packages/client/ui-settings-account/src/client/locales.ts',
    includes: [
      "deepSeekAccountTitle: 'DeepSeek Account'",
      "deepSeekAccountTitle: 'DeepSeek 账号'",
      "deepSeekAccountSearchBillingHint: '同时用于内置 DeepSeek 搜索与网页抓取计费'",
    ],
  },
  {
    file: 'packages/client/ui-settings-account/src/client/account-view-helpers.ts',
    includes: ['isAttemptActive', 'selectBonusWallets', 'formatWalletAmounts', 'resolveAccountStatusText'],
  },
  {
    file: 'packages/client/ui-settings-account/src/client/SignInDialog.tsx',
    includes: ['contactUs?: () => void', 'onClick={contactUs}'],
  },
  {
    file: 'packages/client/ui-settings-account/src/client/SignInDialog.module.css',
    includes: ['.contactButton'],
  },
  {
    file: 'packages/client/ui-settings-account/src/client/DeepSeekAccountGlobalOverlay.tsx',
    includes: [
      'export function DeepSeekAccountGlobalOverlay',
      'SettingsNavigationState',
      'useSettingsNavigation',
      'modelSignInRequired',
      'sessionExpired',
      '<SignInDialog',
      'contactUs={contactUs}',
      'deepseek-account:contact-us',
      'openApiKeySettings',
    ],
  },
  {
    file: 'packages/client/ui-settings-account/src/client/DeepSeekAccountModelsHeader.tsx',
    includes: [
      'export function DeepSeekAccountModelsHeader',
      'deepSeekAccountTitle',
      'deepSeekAccountSearchBillingHint',
      'contactUs: () => void',
      'onClick={contactUs}',
      'openPlatformPage',
      '<SignOutDialog',
      'hasRunningAccountTasks',
    ],
  },
  {
    file: 'packages/client/ui-settings-account/src/client/DeepSeekAccountModelsHeader.module.css',
    includes: ['.signedOutIdentity', '.balanceRow', '.amountItem', '.dangerButton:not(:disabled)'],
  },
  {
    file: 'packages/client/ui-settings-account/src/client/index.ts',
    includes: [
      "id: 'deepseek-account.runtime'",
      "id: 'deepseek-account'",
      "'settings.models.header'",
      'contactUs: operations.contactUs',
      'bindSettingsNavigation',
    ],
    excludes: [
      "inject('settings.launcher'",
      "inject('settings.notice'",
      "id: 'account', order: -10",
      'shell?.openExternal',
      'settings.launcher.action',
    ],
  },
  {
    file: 'packages/client/ui-settings-account/tests/apply.client.spec.ts',
    includes: [
      'deepseek-account.runtime',
      'does not invoke shell.openExternal from the renderer when Desktop main owns browser authorization',
    ],
  },
  {
    file: 'packages/client/ui-settings-account/tests/access-revocation.client.spec.ts',
    includes: [
      "'shell.overlay', 'settings.models.header', 'shell.quota-notice', 'settings.models.sign-in'",
      'legacySurfaces()',
    ],
  },
  {
    file: 'packages/client/ui-settings-account/tests/global-overlay.client.spec.tsx',
    includes: [
      'DeepSeekAccountGlobalOverlay',
      'renders SignInDialog when loginVisible outside onboarding and wires feedback and API key actions',
    ],
  },
  {
    file: 'packages/client/ui-settings-account/tests/models-header.client.spec.tsx',
    includes: ['DeepSeekAccountModelsHeader', 'zh.deepSeekAccountSearchBillingHint', 'zh.contactUsSignedOut'],
  },
  // Cross-package contract tests updated because ui-settings-account yields `settings.launcher` and `settings.section('account')`.
  {
    file: 'packages/client/ui-settings-general/src/client/shell-contract.ts',
    includes: ['launcherOccupied: HostObservable<boolean>'],
  },
  {
    file: 'packages/client/ui-settings-general/src/client/index.ts',
    includes: ["launcherOccupied: {", "ctx.slots.entries('settings.launcher').length > 0"],
  },
  {
    file: 'packages/client/ui-settings-general/src/client/SettingsRoot.tsx',
    includes: ['useLauncherOccupied', 'const showLauncher = hasLauncher && launcher != null'],
  },
  {
    file: 'packages/client/ui-settings-general/tests/section-icon.client.spec.tsx',
    includes: ["screen.getByRole('button', { name: 'Settings' })"],
    excludes: ["screen.getByRole('button', { name: 'Account menu' })"],
  },
  {
    file: 'packages/client/ui-settings-general/tests/settings-root.client.spec.tsx',
    includes: ['useLauncherOccupied', 'emptyLauncherSlot'],
  },
  {
    file: 'packages/client/ui-settings-general/tests/shell.client.spec.ts',
    includes: [
      'leaves settings.section account free on account/watch and projects an explicit account section first',
      "{ name: 'settings.section', id: 'account', order: -10, label: 'Account' }",
      'tracks settings.launcher occupancy reactively via launcherOccupied hook',
    ],
  },
  {
    file: 'packages/client/ui-account-notifications/tests/apply.client.spec.ts',
    includes: [
      "entries('settings.models.sign-in')",
      '@deepseek-ai/test-notice-host',
      "'settings.launcher.notifications'",
    ],
  },
  // Connection dynamic __DSH_TRANSPORT__ proxy, loopback network-watch bypass, and optional resetStreams hook.
  {
    file: 'packages/client/connection/src/rpc.ts',
    includes: ['readonly resetStreams?: () => void'],
  },
  {
    file: 'packages/client/connection/src/client/index.ts',
    includes: [
      'function createDynamicConnectionRpc',
      'const explicitTransport = options.transport',
      'openConnectionWebSocket(path, current?.createWebSocket, current?.streamBaseUrl)',
      "Object.defineProperty(dynamicRpc, 'resetStreams'",
      'const stopNetworkWatch = handle.isLoopback ? () => {} : watchBrowserNetwork(controller)',
    ],
  },
  {
    file: 'packages/client/connection/tests/client-apply.client.spec.ts',
    includes: [
      'dynamically tracks __DSH_TRANSPORT__ changes across reconnect() and preserves explicit transport',
      'ignores browser offline and online events for loopback connections without suspending retries',
    ],
  },
  // Gateway RemoteStreamMuxClient suspend/restart & workspace-controller generation-change restart for Bug 8.
  {
    file: 'packages/api/gateway/src/client/stream-client.ts',
    includes: [
      'get active(): boolean',
      'suspend(): void',
      "'api gateway: Remote stream carrier suspended'",
    ],
  },
  {
    file: 'packages/api/gateway/src/client/index.ts',
    includes: [
      'if (this.streams.active) this.streams.reconnect()',
      'else this.streams.start()',
      'this.streams.suspend()',
      'connection.rpc.resetStreams?.()',
    ],
  },
  {
    file: 'packages/api/gateway/src/index.ts',
    includes: ['const DEFAULT_WEBSOCKET_HEARTBEAT_INTERVAL_MS = 5_000'],
  },
  {
    file: 'packages/api/gateway/src/stream-server.ts',
    includes: ['const MAX_MISSED_HEARTBEATS = 3'],
  },
  {
    file: 'packages/api/gateway/tests/gateway.client.spec.ts',
    includes: [
      'suspends and restarts RemoteStreamMuxClient cleanly when rpc.open hot-switches across reconnects',
      'suspends active and candidate sockets with carrier error without restarting maintain',
    ],
  },
  {
    file: 'packages/api/workspace-controller/src/client/index.ts',
    includes: [
      'workspace-controller.client.generation',
      'control.restart()',
    ],
  },
  {
    file: 'packages/api/workspace-controller/tests/transport.client.spec.ts',
    includes: [
      'restarts workspace/follow and applies the replacement baseline on new Connection generation',
    ],
  },
  {
    file: 'packages/boot/app-boot/src/profile-resolution/resolver.ts',
    includes: [
      "import { realModuleDirectory } from './legacy-links.ts'",
      'function prefixesFrom(path: string, canonical: string)',
      'hasMovedDirectories(): boolean',
      "if (!router.hasMovedDirectories() || !result.url.startsWith('file:')) return result",
      'if (!router.hasMovedDirectories() || !isAbsolute(filename)) return filename',
    ],
  },
  {
    file: 'packages/boot/app-boot/src/profile.ts',
    includes: [
      'interface ResolutionTraversalCache',
      'function createResolutionTraversalCache()',
      'function cachedRealModuleDirectory(',
      'function searchPathsForAnchor(',
    ],
  },
  {
    file: 'packages/client/ui-conversation/src/client/skeleton/ConversationContent.tsx',
    includes: [
      'function isChatFlowBoundary(el: Element): boolean',
      'function observeNonFlowTree(observer: MutationObserver, el: Element, seat: HTMLElement): void',
      'const ComposerInputDock = memo(function ComposerInputDock',
      'const hasMultilineOrAttachment = useInput(',
      'const hasEditSession = useInput(s => s.edit != null) === true',
      '<ComposerInputDock session={session} useInput={useInput} renderSlot={renderSlot} />',
    ],
  },
  {
    file: 'packages/client/ui-chat/src/client/chat/MessageItem.tsx',
    includes: [
      'const latestUserRowKeyCache = new WeakMap<ChatSnapshot, string | null>()',
      'function latestUserRowKey(snapshot: ChatSnapshot): string | null',
      'const latestKey = latestUserRowKey(snapshot)',
    ],
  },
  {
    file: 'packages/client/ui-theme/src/cursor-fx.ts',
    includes: [
      'const markGeometryDirty = (): void => {',
      'function syncGeometry(): void',
      'const cols = Math.max(1, Math.ceil(cssWidth / cellPx))',
      'resizeObserver?.disconnect()',
    ],
  },
  // Settings UI overhaul & desktop polish markers.
  {
    file: 'packages/client/ui-primitives/src/Switch.module.css',
    includes: [
      ".switch[aria-checked='true'] {\n  background: var(--dsw-alias-switch-track-checked);\n}",
      '.input:checked + .track {\n  background: var(--dsw-alias-switch-track-checked);\n}',
    ],
    excludes: [
      ".switch[aria-checked='true'] {\n  background: var(--dsw-alias-state-business-primary);",
      '.input:checked + .track {\n  background: var(--dsw-alias-state-business-primary);',
      ".switch[aria-checked='true'] {\n  background: var(--dsw-alias-brand-primary);",
      '.input:checked + .track {\n  background: var(--dsw-alias-brand-primary);',
      ".switch[aria-checked='true'] {\n  background: var(--dsw-alias-label-primary);",
      '.input:checked + .track {\n  background: var(--dsw-alias-label-primary);',
    ],
  },
  {
    file: 'packages/client/ui-primitives/tests/switch.client.spec.tsx',
    includes: [
      'uses monochrome switch-track-checked and switch-thumb-checked colors across both switch forms',
      'dsw-alias-switch-track-checked',
      'dsw-alias-switch-thumb-checked',
      '--(dsw-alias-state-business-primary|dsw-alias-brand-primary|dsw-alias-label-primary)',
    ],
  },
  {
    file: 'packages/client/ui-theme/src/derive.ts',
    includes: [
      'hexToOklch',
      "'--dsw-alias-label-primary-foreground': onPrimary",
      "'--dsw-alias-button-primary-fill': neutralControlFill",
      "'--dsw-alias-button-primary-hover': primaryHover",
      "'--dsw-alias-switch-track-checked': neutralControlFill",
      "'--dsw-alias-switch-thumb-checked': neutralControlFg",
    ],
    excludes: [
      "'--dsw-alias-button-primary-fill': seeds.accent",
      "'--dsw-alias-button-primary-hover': accentHover",
      "tokens['--dsw-alias-button-primary-fill'] = neutralControlFill",
      "tokens['--dsw-alias-switch-track-checked'] = neutralControlFill",
    ],
  },
  {
    file: 'packages/client/ui-theme/src/styles/design-platform.css',
    includes: [
      '--dsw-alias-switch-thumb-checked: #ffffff;',
      '--dsw-alias-switch-track-checked: #14161a;',
      '--dsw-alias-switch-thumb-checked: #111215;',
      '--dsw-alias-switch-track-checked: #f4f6fa;',
    ],
    excludes: [
      '--dsw-alias-switch-track-checked: #2f6bff;',
      '--dsw-alias-switch-track-checked: #5e9bff;',
    ],
  },
  {
    file: 'packages/client/ui-theme/src/boot-theme.ts',
    includes: ['deriveThemeTokens(family[mode], mode)'],
  },
  {
    file: 'packages/client/ui-theme/src/client/index.ts',
    includes: ['deriveThemeTokens(family[mode], mode)'],
  },
  {
    file: 'packages/client/ui-theme/src/client/ThemeLibrary.tsx',
    includes: ['BUILTIN_FAMILY_NAME_KEYS', 'formatThemeFamilyName'],
  },
  {
    file: 'packages/client/ui-theme/src/client/ThemeEditor.tsx',
    includes: ['foregroundModalSurfaces', 'observeComposition', "event.key !== 'Escape'", 'event.stopImmediatePropagation?.()'],
  },
  {
    file: 'packages/client/ui-theme/src/client/WallpaperSources.tsx',
    includes: ['const showKind = kind.trim().toLowerCase() !== source.name.trim().toLowerCase()', '{showKind ? <span className={css.sourceKind}>{kind}</span> : null}'],
  },
  {
    file: 'packages/client/ui-theme/tests/derive.client.spec.ts',
    includes: [
      "expect(tokens['--dsw-alias-button-primary-fill']).toBe('#0f1115')",
      "expect(tokens['--dsw-alias-label-primary-foreground']).toBe('#ffffff')",
    ],
  },
  {
    file: 'packages/client/ui-theme/tests/appearance-section.client.spec.tsx',
    includes: [
      'closes ThemeEditor on Escape without closing the enclosing Modal and clears preview',
      'localizes built-in theme names in English while keeping Chinese defaults',
    ],
    excludes: ["'高级 token'"],
  },
  {
    file: 'packages/client/ui-plugin-manager/src/client/locales.ts',
    includes: ['将关闭当前设置并切换到插件页面', 'closes Settings and switches to the Plugins page'],
    excludes: ['不会再自动关闭当前设置窗口', 'without closing Settings automatically'],
  },
  {
    file: 'packages/client/ui-plugin-manager/tests/settings-link.client.spec.tsx',
    includes: ['closes Settings'],
  },
  {
    file: 'packages/client/ui-settings-market/src/client/MarketSection.tsx',
    includes: ['catalogReady', 'loadingCard', 'errorCard'],
  },
  {
    file: 'packages/client/ui-settings-market/src/client/MarketSection.module.css',
    includes: ['.loadingCard', '.errorCard'],
  },
  {
    file: 'packages/client/ui-settings-market/tests/market-section.client.spec.tsx',
    includes: ['shows a loading card initially and a retry-able error card when the catalog cannot load', 'expect(within(alert).getByText(en.loadError)).toBeTruthy()'],
  },
  {
    file: 'packages/client/ui-settings-skills/src/client/locales.ts',
    includes: ['Wisle 技能目录', 'Wisle skills directory'],
    excludes: ['DSH 技能目录', 'DSH skills directory'],
  },
  {
    file: 'packages/client/ui-settings-skills/src/client/SkillsSection.module.css',
    includes: ['.actionSpacer'],
  },
  {
    file: 'packages/client/ui-settings-skills/tests/skills-section.client.spec.tsx',
    includes: [
      'shows the error card without a duplicate toast on a failed first load and retries from it',
      "expect(readOnlyRow.lastElementChild?.lastElementChild?.getAttribute('aria-hidden')).toBe('true')",
    ],
  },
  {
    file: 'packages/client/ui-settings-mcp/src/client/locales.ts',
    includes: ['errorSeparator', '内置 MCP', 'Built-in MCP'],
    excludes: ['$DSH_HOME/mcp-servers.yaml', '组成配置条目只读', '受管文档', 'mcp-client'],
  },
  {
    file: 'packages/client/ui-settings-mcp/src/client/McpSection.module.css',
    includes: ['.dangerAction', '.editorModal'],
  },
  {
    file: 'packages/client/ui-settings-mcp/tests/mcp-section.client.spec.tsx',
    includes: ['shows a loading status row while initial load is pending', "expect(document.querySelector('[data-dsh-toast]')).toBeNull()"],
  },
  {
    file: 'packages/client/ui-agent-preset/src/client/locales.ts',
    includes: ['capabilities to Wisle', 'Wisle plugin'],
    excludes: ['capabilities to DSH', 'DSH plugin'],
  },
  {
    file: 'packages/client/ui-agent-preset/src/client/guide-locales.ts',
    includes: ['about Wisle', 'built-in documentation guidance'],
    excludes: ['dsh-doc', '定制 DSH'],
  },
  {
    file: 'packages/experimental/auto-review/locale/zh.json',
    includes: ['「自动审查」'],
    excludes: ['“自动审查”'],
  },
  {
    file: 'packages/experimental/badge-skill-bundle/locale/es.json',
    includes: ['«con tecnología de dsh»'],
    excludes: ['"con tecnología de dsh"'],
  },
  {
    file: 'packages/experimental/hooks-claude-code/locale/ru.json',
    includes: ['hooks.json в Claude Code'],
    excludes: ['Claude Codeooks.json'],
  },
  {
    file: 'packages/experimental/hooks-codex/locale/ru.json',
    includes: ['Codex hooks.json'],
    excludes: ['Codexooks.json'],
  },
  {
    file: 'packages/client/ui-action-cards/src/client/locales.ts',
    includes: ['Wisle'],
    excludes: ['DSH'],
  },
  {
    file: 'packages/client/ui-action-cards/tests/settings-row.client.spec.tsx',
    includes: ['Wisle'],
  },
  {
    file: 'packages/client/ui-settings-session-log/src/client/locales.ts',
    includes: ['上传会话日志'],
    excludes: ['Session Log'],
  },
  {
    file: 'packages/client/ui-settings-session-log/tests/expected/upload-row.zh.txt',
    includes: ['上传会话日志'],
    excludes: ['Session Log'],
  },
  {
    file: 'packages/client/ui-shortcuts/src/client/Reference.module.css',
    includes: ['height: min(628px, 100%);', 'scroll-padding-bottom: 16px;'],
    excludes: ['translateY(30px)', 'max-height: calc(100dvh - 108px)'],
  },
  {
    file: 'packages/client/ui-settings-general/src/client/PetSection.tsx',
    includes: ['pet.assistantDisabledTitle'],
    excludes: ['pet.whaleAssistant'],
  },
  {
    file: 'packages/client/ui-settings-general/src/client/PetSection.module.css',
    includes: ['.tabs > button', 'white-space: nowrap;'],
  },
  {
    file: 'packages/client/ui-settings-general/tests/remote-workspace-row.client.spec.tsx',
    includes: ['without a per-row restart hint'],
  },
  {
    file: 'packages/client/ui-settings-general/tests/dsh-im-row.client.spec.tsx',
    includes: ['without dsh-im jargon or per-row restart hints'],
  },
  {
    file: 'packages/client/ui-settings-general/tests/acp-agents-row.client.spec.tsx',
    includes: ['without a per-row restart hint'],
  },
  {
    file: 'packages/client/ui-settings-general/tests/pet-section.client.spec.tsx',
    includes: ['without duplicating the bots toggle'],
  },
  {
    file: 'packages/client/ui-settings-general/tests/whale-assistant-row.client.spec.tsx',
    includes: ["expect(en['pet.whaleAssistantDesc']).toContain('under Whale')"],
  },
  {
    file: 'packages/client/ui-settings-general/tests/components.client.spec.tsx',
    includes: ['aligns autoStartDesktop and features copy with dropdown options and Wisle naming'],
  },
  {
    file: 'packages/client/ui-settings-remote/src/client/locales.ts',
    includes: ['Wisle 后台服务', 'Wisle remote pairing', 'relay.whaleisle.net:443'],
    excludes: ['本机 daemon', 'dshd pairing', 'ayase.cn:443'],
  },
  {
    file: 'packages/client/ui-primitives/src/Toast.module.css',
    includes: ['right: 20px;', 'bottom: 20px;', 'flex-direction: column-reverse;'],
  },
  {
    file: 'packages/client/ui-primitives/src/index.ts',
    includes: [
      'SettingsPage',
      'SettingsPageHeader',
      'SettingsGroup',
      'SettingsRow',
      'SettingsFieldRow',
      'SettingsTextarea',
      'SettingsDirtyBar',
    ],
  },
  {
    file: 'packages/host/skill-inventory/src/index.ts',
    includes: [
      'detail = await view.registry.get(summary.name, view.options)',
      'readFailures === skills.length',
      'readError',
    ],
  },
  {
    file: 'packages/client/ui-settings-models/src/client/store.ts',
    includes: [
      'accountManaged: accountHasModels || accountHasOverrides',
      "this.schema.hasPath(namespace.user, [...entry.settingsPath, 'models'])",
      "this.schema.getPath(namespace.user, [...entry.settingsPath, 'modelOverrides'])",
    ],
    excludes: [
      "hasPath(namespace.base, [...entry.settingsPath, 'models'])",
      "getPath(namespace.base, [...entry.settingsPath, 'modelOverrides'])",
      "hasPath(namespace.value, [...entry.settingsPath, 'models'])",
    ],
  },
  {
    file: 'packages/client/ui-conversation/src/client/skeleton/ConversationContent.tsx',
    includes: ['onOpenWorkspacePicker: handleOpenWorkspacePicker'],
  },
  {
    file: 'packages/client/ui-settings-general/src/client/SettingsRoot.tsx',
    includes: ['data-dsh-modal-header=""'],
  },
  {
    file: 'packages/client/ui-settings-general/src/client/SettingsRoot.module.css',
    includes: [
      '[role="dialog"][aria-modal="true"]:not([aria-hidden="true"]):not([data-state="closed"]):not([hidden]):not([aria-hidden="true"] *):not([data-state="closed"] *):not([hidden] *)',
      'visibility: hidden !important;',
    ],
    excludes: [':not([data-dsh-motion="overlay"])'],
  },
  {
    file: 'packages/client/ui-conversation/src/client/settings/BeamSettingsModal.module.css',
    includes: ['box-shadow: var(--dsw-shadow-lv1);'],
    excludes: ['box-shadow: 0 1px 4px rgb(0 0 0 / 20%);'],
  },
  {
    file: 'packages/client/ui-settings-general/src/client/AboutSection.tsx',
    includes: ['https://github.com/ChisaAlter/Wisle'],
  },
  {
    file: 'packages/client/ui-settings-remote/src/client/GatewaySettingsTab.tsx',
    includes: ['SettingsDirtyBar', '<SettingsDirtyBar'],
  },
  {
    file: 'packages/experimental/client-ui-forge/src/client/mount.ts',
    includes: [
      'const emptyWorktreeFace: WorktreeToggleInjected = {',
      'const worktreeFace = (sessionId: SessionId | undefined): WorktreeToggleInjected => {',
      'if (sessionId === undefined) return emptyWorktreeFace',
    ],
  },
  {
    file: 'packages/client/ui-theme/src/client/AppearanceSection.tsx',
    includes: ["<SettingsPageHeader title={t('nav')} />", 'terminalFontSize', "t('type.sizeTerminal')"],
  },
  {
    file: 'packages/client/ui-agent-preset/src/client/AgentPresetLabel.module.css',
    includes: ['background: transparent;', 'height: 28px;', 'border-radius: var(--dsw-radius-sm);'],
    excludes: ['--dsw-alias-interactive-bg-hover'],
  },
  {
    file: 'packages/client/ui-conversation/src/client/skeleton/InputBar.module.css',
    includes: ['padding: 0 var(--dsh-composer-side-clearance) 6px;', '.dock:empty {', 'display: none;'],
    excludes: ['.dock[data-composer-footer]:empty'],
  },
  {
    file: 'packages/client/ui-conversation/src/client/chat/PeakValleyRow.module.css',
    includes: ['flex: 0 1 auto;'],
    excludes: ['grid-row: 2;', '.placeholder'],
  },
  {
    file: 'packages/client/ui-titlebar/src/client/PanelToggles.module.css',
    includes: ['background: var(--dsw-alias-interactive-bg-active);', 'color: var(--dsw-alias-label-tertiary);'],
    excludes: ['box-shadow'],
  },
  {
    file: 'packages/client/ui-chat/src/client/chat/TurnNavigator.module.css',
    includes: ['background: var(--dsw-specific-menu);', 'backdrop-filter: var(--dsw-menu-backdrop-filter);'],
  },
  {
    file: 'packages/client/ui-sidebar/src/client/SidebarRoot.tsx',
    includes: ['data-dsh-sidebar-dock', 'data-dsh-shell-mode-toggle', 'data-dsh-sidebar-top-strip', 'data-dsh-sidebar-search', 'data-dsh-persistent-rail-bar'],
  },
  {
    file: 'packages/client/ui-theme/tests/app-region-styles.client.spec.ts',
    includes: ["selector: '.railTop'"],
  },
  {
    file: 'packages/client/ui-workspace/src/client/rows/WorkspaceBrowser.tsx',
    includes: ['data-dsh-sidebar-new-inline', 'data-dsh-workspace-more'],
  },
  {
    file: 'packages/client/ui-conversation/src/client/skeleton/InputBar.tsx',
    includes: ["renderSlot('conversation.composer.dock.leading'"],
  },
  {
    file: 'packages/client/ui-conversation/src/client/chat/PeakValleyRow.tsx',
    includes: ['const showCost = costVisible && priced'],
  },
  // Stage 1 deterministic frontend GPU/memory-leak & main-thread fixes.
  {
    file: 'packages/client/ui-theme/src/cursor-fluid.ts',
    includes: ['deleteFramebuffer', 'deleteTexture', 'LOW_POWER_DYE_RESOLUTION', 'WINDOW_HIDDEN_ATTR', 'ResizeObserver'],
    excludes: ['const DYE_RESOLUTION = 1440'],
  },
  {
    file: 'packages/client/ui-theme/src/styles/gradient-shadow-text.css',
    includes: ['[data-menu-material],', '--dsw-elevation-stroke: 0 0 0 0.5px var(--dsw-elevation-stroke-color);'],
    excludes: ['body * {'],
  },
  {
    file: 'packages/client/web/src/window-drag/recall.ts',
    includes: ['IGNORED_SUBTREE_SELECTOR', 'rowTextObserver'],
    excludes: ['observer.observe(doc.body, { subtree: true, childList: true, attributes: true, characterData: true })'],
  },
  {
    file: 'packages/client/ui-conversation/src/client/skeleton/ConversationContent.tsx',
    includes: ['scanNonFlowScrollerFlags', 'scrollFrame = requestAnimationFrame(flushScroll)', 'useConversation(snapshot => snapshot.activeTargets.size > 0)'],
  },
  {
    file: 'packages/client/ui-conversation/src/client/skeleton/InputBar.tsx',
    includes: ['const hasInput = useInput(() => true) === true', "const draftEmpty = useInput(s => s.draft === '') ?? true"],
    excludes: ['const input = useInput(s => s)'],
  },
  // Compact status seat sizing, transparent recovered checkmark, and quiet recovery confirmation.
  {
    file: 'packages/client/ui-primitives/src/ConnectionIndicator.module.css',
    includes: [
      'width: var(--dsh-status-seat-size, 36px);',
      '.compact.success {',
      'background: transparent;',
      'border-color: transparent;',
      'background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, transparent);',
    ],
    excludes: ['--dsw-alias-state-success-tertiary'],
  },
  {
    file: 'packages/client/ui-settings-general/src/client/SettingsRoot.module.css',
    includes: [
      '--dsh-status-seat-size: 36px;',
      '--dsh-status-seat-size: 28px;',
    ],
  },
  {
    file: 'packages/client/ui-settings-general/src/client/DesktopUpdateIndicator.module.css',
    includes: [
      'width: var(--dsh-status-seat-size, 36px);',
      'height: var(--dsh-status-seat-size, 36px);',
      'border: 0.5px solid',
    ],
  },
  {
    file: 'packages/client/ui-settings-general/src/client/SettingsRoot.tsx',
    includes: [
      'const RECOVERY_CONFIRMATION_MS = 1_200',
      'const RECOVERY_SILENT_GRACE_MS = 400',
      'recoveryEligible',
    ],
  },
  // B1-2: Single-engine 4-exit secret redaction (tool-output, spill, session-log, PTC) & active secret registration.
  { file: 'packages/core/tools/src/redaction.ts', includes: ['REDACTION_FAILURE_TEXT', 'safeOutputPublish', 'redactToolResult', 'createStreamRedactor', 'redactContentBlocksWithStatus'] },
  { file: 'packages/core/tools/src/index.ts', includes: ['setSessionAppendSanitizer', "export * from './redaction.ts'", 'sanitizeSessionLogEvent'] },
  { file: 'packages/core/tools/src/pipeline.ts', includes: ['redactToolResult(projected)', 'redactToolResult(finalResult)'] },
  { file: 'packages/core/tools/src/batch.ts', includes: ['const safeResult = redactToolResult(result)'] },
  { file: 'packages/core/session/src/index.ts', includes: ['setSessionAppendSanitizer', 'sanitizeEventDataSync', "export * from './redaction-core.ts'", 'fallbackSanitizedEventData'] },
  { file: 'packages/core/session/src/redaction-core.ts', includes: ['REDACTION_FAILURE_TEXT', 'createStreamRedactor', 'redactValueWithStatus', 'BARE_URL_NON_CREDENTIAL_PREFIXES', 'inOversizedSecret'] },
  { file: 'packages/core/session/src/known-event-types.ts', includes: ["'subagent/parked'", "'subagent/worktree-seed'"] },
  { file: 'packages/core/agent-loop/src/agent.ts', includes: ["safeOutputPublish('session-log', event.data)", "code: 'REDACTION_ENGINE_FAILURE'"] },
  { file: 'packages/spill/spill/src/index.ts', includes: ['SpillRedactionError', 'sanitizeSpillText'] },
  { file: 'packages/spill/spill-local/src/index.ts', includes: ['sanitizeSpillText(input.content)'] },
  { file: 'packages/spill/spill-policy/src/index.ts', includes: ['redactContentBlocksWithStatus(rawContent)', 'REDACTION_FAILURE_TEXT'] },
  { file: 'packages/fs/tool-fs-search/src/search-core.ts', includes: ["safeOutputPublish('spill', content)"] },
  { file: 'packages/context/session-reference/src/spill.ts', includes: ['sanitizeReferencedSessionData'] },
  { file: 'packages/core/tool-executor-ptc/src/ptc.ts', includes: ['withholding durable copy (fail-closed)', "safeOutputPublish('ptc-program'"], excludes: ['logging the original settled content'] },
  { file: 'packages/core/tool-executor-ptc/src/runtime-types.ts', includes: ['A throwing listener fails closed'], excludes: ['logging the original settled content'] },
  { file: 'packages/mcp/mcp-client/src/credentials.ts', includes: ['registerActiveSecret', 'unregisterActiveSecret', 'dispose(): void'] },
  // B1-4: Subagent durable parked & working-tree dirty snapshot, error-fingerprint guard, MCP global 20-tool inline cap, and user-questions blocking intent guard.
  { file: 'packages/bundle/web-app/presets/standard.patch.yml', includes: ['interrupt: true'], excludes: ['deferLoading: true'] },
  { file: 'packages/bundle/web-app/presets/ptc.patch.yml', includes: ['interrupt: true'], excludes: ['deferLoading: true'] },
  { file: 'packages/bundle/web-app/presets/cordis.patch.yml', includes: ['interrupt: true'] },
  { file: 'apps/cli/tests/web-agent-presets.e2e.ts', includes: ['enables interruption by default in %s', 'disables interruption through a complete %s declaration override'] },
  { file: 'scripts/build-stage-credentials.mjs', includes: ['CLIENT_TSBUILDINFO_ARTIFACT', 'CLIENT_PACKAGE_DECLARATION_ARTIFACT', 'HOST_TYPERT_ARTIFACT', 'HOST_TSBUILDINFO_ARTIFACT', 'isClientPhaseTsdownConfig'] },
  { file: 'packages/subagent/subagent/src/types.ts', includes: ['SubagentParkedEventData', 'SubagentWorktreeBaseMode', 'SubagentWorktreeSeedEventData', "'subagent/worktree-seed'"] },
  { file: 'packages/subagent/subagent/src/error.ts', includes: ['WORKTREE_DIRTY_TOO_LARGE'] },
  { file: 'packages/subagent/subagent/src/child-agent.ts', includes: ['WORKING_TREE_SEED_CONTEXT'] },
  { file: 'packages/subagent/subagent/src/worktree.ts', includes: ['SUBAGENT_SEED_REF_PREFIX', 'DEFAULT_MAX_DIRTY_FILES', 'GIT_OPTIONAL_LOCKS', 'submodule.recurse=false', 'update-index', 'verifyRealDirectory', 'validateDirtyLimit'] },
  { file: 'packages/subagent/subagent/src/manager.ts', includes: ['isSessionParked', "append('subagent/parked'", "append('subagent/worktree-seed'", 'hasWorkingTreeSeed', 'async isParked(sessionId: SessionId, signal?: AbortSignal)'] },
  { file: 'packages/subagent/subagent/src/index.ts', includes: ['async isParked(sessionId: SessionId, signal?: AbortSignal)', 'SUBAGENT_SEED_REF_PREFIX'] },
  { file: 'packages/subagent/tool-subagent/src/index.ts', includes: ['worktree_base', 'baseMode: worktreeBase', 'worktreeAdopted', 'did not adopt requested isolation "worktree"'] },
  { file: 'packages/subagent/tool-subagent-control/src/index.ts', includes: ['durably parked across restarts'] },
  { file: 'packages/guard/repeat-tool-reminder/src/index.ts', includes: ['normalizeErrorFingerprint', 'DEFAULT_ERROR_FINGERPRINT_THRESHOLDS', 'REPEAT_TOOL_HARD_STOP', 'NON_RETRY_ERROR_CODES', 'isExploratoryNotFoundError'] },
  { file: 'packages/mcp/mcp-client/src/config.ts', includes: ['globalInlineCap'] },
  { file: 'packages/mcp/mcp-client/src/connection.ts', includes: ['globalInlineCap', '(binding as { dispose?: () => void }).dispose?.()'] },
  { file: 'packages/mcp/mcp-client/src/deferred-tools.ts', includes: ['DEFAULT_GLOBAL_INLINE_TOOL_CAP', 'countInlineMcpTools', 'createGlobalInlineToolBudget', 'getScopeInlineBudget', 'setServerCount'] },
  { file: 'packages/mcp/mcp-client/src/tools.ts', includes: ['countInlineMcpTools(ctx, opts.serverName)', 'globalInlineCap', 'stickyInlineRefresh'] },
  { file: 'packages/interaction/user-questions/src/index.ts', includes: ['isOwnerOnlyBlockingIntent'] },
  { file: 'packages/interaction/user-questions/src/projection.ts', includes: ['questionIntentSchema'] },
  { file: 'scripts/build.ts', includes: ['cleanStaleHostBundleChunks', "'host-typert': 'host'"] },
  // Unified shared focus-ring tokens and :focus-visible styling in upstream-owned desktop welcome and onboarding CSS.
  { file: 'apps/desktop/renderer/welcome.css', includes: ['--dsw-focus-ring-width: 2px;', '--dsw-focus-ring-color:', '.key-field input:focus-visible', '.actions button:focus-visible'] },
  { file: 'packages/client/ui-settings-models/src/client/OnboardingModal.module.css', includes: ['.title:focus:not(:focus-visible)', '.title:focus-visible'] },
  // WCAG 2.2 SC 2.5.8 shared target-size tokens and ::before hit-area expansion.
  { file: 'packages/client/ui-theme/src/styles/base.css', includes: ['--dsw-target-size-min: 24px;', '--dsw-target-size-touch: 44px;'] },
  { file: 'packages/client/ui-user-terminal/src/client/TerminalWorkspace.module.css', includes: ['.sessionClose::before', 'min-width: var(--dsw-target-size-min);', 'min-height: var(--dsw-target-size-min);'] },
  { file: 'packages/client/ui-diff/src/client/DiffPanel.module.css', includes: ['min-width: var(--dsw-target-size-min);', 'min-height: var(--dsw-target-size-min);'] },
  { file: 'packages/client/ui-primitives/src/ReviewDiff.module.css', includes: ['.lineCommentBtn::before', 'min-width: var(--dsw-target-size-min);', 'min-height: var(--dsw-target-size-min);'] },
  // Accessibility live-region and error-identification bindings (WCAG 4.1.3 & 3.3.1).
  { file: 'packages/client/ui-settings-models/src/client/ProviderEditor.tsx', includes: ['const credentialErrorId = `${props.provider}-credential-error`', 'aria-errormessage={hasCredentialError ? credentialErrorId : undefined}', "role={protocolKeyMissing ? undefined : 'alert'}"] },
  { file: 'packages/client/ui-primitives/src/ConnectionBanner.tsx', includes: ['return <div className={css.banner} role="status">{label}</div>'] },
  // WAI-ARIA roving tablist and desktopTabs chrome focus restoration.
  { file: 'packages/client/ui-workspace/src/client/SessionTabBar.tsx', includes: ['readonly focusable: boolean', 'tabIndex={focusable ? 0 : -1}', 'if (event.target !== event.currentTarget) return', 'handleTabListKeyDown', 'focusableTabId'] },
  { file: 'packages/client/ui-workspace/src/client/SessionTabBar.module.css', includes: ['.tab:focus-within .dot', '.closeBtn:focus-visible'] },
  { file: 'packages/client/ui-sidebar/src/client/stores.ts', includes: ['bindFocusHandlers', 'focusControl'] },
  { file: 'packages/client/ui-sidebar/src/client/HeaderLeadingControls.tsx', includes: ['sidebarChrome.bindFocusHandlers', 'ref={searchBtnRef}', 'ref={toggleBtnRef}'] },
  { file: 'packages/client/ui-sidebar/src/client/SidebarRoot.tsx', includes: ["sidebarChrome?.focusControl('toggle')", "sidebarChrome?.focusControl('search')"] },
];

/**
 * Compiled host runtime markers verified in `scripts/after-pack.js` against each package's
 * built `lib/` JS files (excluding `lib/types/`) so stale pre-B1-2/B1-4 host artifacts fail fast.
 * @type {Array<{ pkg: string, includes?: string[], excludes?: string[] }>}
 */
const HOST_COMPILED_RUNTIME_MARKERS = [
  { pkg: '@deepseek-ai/dsh-session', includes: ['REDACTION_FAILURE_TEXT', 'createStreamRedactor', 'setSessionAppendSanitizer', 'redactValueWithStatus'] },
  { pkg: '@deepseek-ai/dsh-tools', includes: ['safeOutputPublish', 'redactToolResult', 'redactContentBlocksWithStatus', 'createEndTurnTool'] },
  { pkg: '@deepseek-ai/dsh-agent-loop', includes: ['session-log', 'TurnStoppingConvergenceGate'] },
  { pkg: '@deepseek-ai/dsh-spill', includes: ['sanitizeSpillText', 'SpillRedactionError'] },
  { pkg: '@deepseek-ai/dsh-spill-policy', includes: ['REDACTION_FAILURE_TEXT'] },
  { pkg: '@deepseek-ai/dsh-spill-local', includes: ['sanitizeSpillText'] },
  { pkg: '@deepseek-ai/dsh-tool-executor-ptc', includes: ['ptc-program', 'withholding durable copy (fail-closed)', '__ptcCatalog', 'ptc:dynamic-catalog-boundary'], excludes: ['logging the original settled content'] },
  { pkg: '@deepseek-ai/dsh-mcp-client', includes: ['registerActiveSecret', 'unregisterActiveSecret', 'countInlineMcpTools'] },
  { pkg: '@deepseek-ai/dsh-subagent', includes: ['WORKTREE_DIRTY_TOO_LARGE', 'SUBAGENT_SEED_REF_PREFIX', 'subagent/parked', 'SubagentBriefTracker', 'prepareIsolatedWorktree'] },
  { pkg: '@deepseek-ai/dsh-tool-subagent', includes: ['worktree_base'] },
  { pkg: '@deepseek-ai/dsh-repeat-tool-reminder', includes: ['normalizeErrorFingerprint'] },
  { pkg: '@deepseek-ai/dsh-user-questions', includes: ['isOwnerOnlyBlockingIntent'] },
];

module.exports = { WAVE5_FORK_FILE_MARKERS, HOST_COMPILED_RUNTIME_MARKERS };
