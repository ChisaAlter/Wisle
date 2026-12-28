const { contextBridge, ipcRenderer, webUtils } = require('electron');

const SHELL_ROLES = new Set(['boot', 'harness', 'launcher', 'pet', 'pet-live2d']);

function shellRole(argv = process.argv) {
  const prefix = '--dshd-shell-role=';
  const value = argv.find((item) => typeof item === 'string' && item.startsWith(prefix));
  const role = value ? value.slice(prefix.length) : '';
  // The covered boot window replaces boot.html with a blank data URL.
  if (role === 'boot' && globalThis.window?.location?.protocol === 'data:') return null;
  return SHELL_ROLES.has(role) ? role : null;
}

// The owning view passes REMOTE_FEATURE_ENABLED through additionalArguments.
// Omit the remote methods and settings entry when the flag is absent or off.
function remoteFeatureEnabled(argv = process.argv) {
  const prefix = '--dshd-remote-feature=';
  const value = argv.find((item) => typeof item === 'string' && item.startsWith(prefix));
  return value ? value.slice(prefix.length) === '1' : false;
}

// Render hints (src/main/gpu-tier.js) arrive the same way; an absent flag
// means a full-effects machine.
function lowPowerGpu(argv = process.argv) {
  return argv.includes('--dshd-low-power-gpu=1');
}

// Windows 11 acrylic capability or Windows 10/11 crystal transparency arrives from src/main/window-material.js.
function windowMaterialSupported(argv = process.argv) {
  return argv.includes('--dshd-window-material=acrylic');
}

function windowCrystalFlagSupported(argv = process.argv) {
  return windowMaterialSupported(argv) || argv.includes('--dshd-window-material=crystal');
}

function windowTransparencyDisabledFlag(argv = process.argv) {
  return argv.includes('--dshd-window-transparency-disabled=1');
}

function nativeWindowFrameFlag(argv = process.argv) {
  return argv.includes('--dshd-native-window-frame=1');
}

/**
 * @param {Electron.IpcRenderer} renderer
 * @param {string} channel
 * @returns {(...args: unknown[]) => Promise<unknown>}
 */
function invoke(renderer, channel) {
  return (...args) => renderer.invoke(channel, ...args);
}

/**
 * @param {Electron.IpcRenderer} renderer
 * @param {string} channel
 * @returns {(...args: unknown[]) => void}
 */
function send(renderer, channel) {
  return (...args) => renderer.send(channel, ...args);
}

/**
 * @param {Electron.IpcRenderer} renderer
 * @param {string} channel
 * @returns {(handler: (payload: unknown) => void) => () => void}
 */
function subscribe(renderer, channel) {
  return (handler) => {
    const listener = (/** @type {Electron.IpcRendererEvent} */ _event, /** @type {unknown} */ payload) => handler(payload);
    renderer.on(channel, listener);
    return () => renderer.removeListener(channel, listener);
  };
}

/** @param {unknown} input */
function allowShortcutInput(input) {
  const payload = /** @type {{ kind?: unknown, frameName?: unknown } | null | undefined} */ (input);
  if (!payload || (payload.kind !== 'iframe' && payload.kind !== 'webview')) return true;
  if (typeof document === 'undefined' || typeof payload.frameName !== 'string' || payload.frameName === '') return false;
  const element = /** @type {(Element & { name?: unknown }) | null} */ (document.activeElement);
  if (!element || !element.isConnected || typeof element.matches !== 'function') return false;
  if (payload.kind === 'iframe') {
    if (typeof HTMLIFrameElement === 'function' && !(element instanceof HTMLIFrameElement)) return false;
    return element.matches('iframe[data-sidebar-browser-frame], iframe[data-html-preview]')
      && element.name === payload.frameName;
  }
  return element.matches('webview[data-sidebar-browser-frame]')
    && typeof element.getAttribute === 'function'
    && element.getAttribute('name') === payload.frameName;
}

/** @param {(handler: (payload: unknown) => void) => () => void} listen */
function filterShortcutInput(listen) {
  return (/** @type {(payload: unknown) => void} */ handler) => listen((payload) => {
    if (allowShortcutInput(payload)) handler(payload);
  });
}

/**
 * Read host platform, architecture, and hostname safely under Electron sandboxed preloads
 * where Node built-ins such as `os` may be unavailable.
 */
function resolveHostPlatformInfo() {
  let hostname = '';
  let arch = process.arch || '';
  try {
    const os = require('os');
    if (typeof os.hostname === 'function') hostname = os.hostname() || '';
    if (!arch && typeof os.arch === 'function') arch = os.arch() || '';
  } catch {
    // Sandboxed Electron preload omits Node's os module; fall back to env vars below.
  }
  return {
    platform: process.platform,
    arch,
    hostname: hostname || process.env.COMPUTERNAME || process.env.HOSTNAME || process.env.HOST || '',
  };
}

/** @param {Electron.IpcRenderer} renderer */
function windowApi(renderer) {
  return {
    ...resolveHostPlatformInfo(),
    windowAction: send(renderer, 'shell:window'),
    getWindowState: invoke(renderer, 'shell:window-state'),
    onWindowState: subscribe(renderer, 'shell:window-state'),
    onTheme: subscribe(renderer, 'shell:theme'),
    onLocale: subscribe(renderer, 'shell:locale'),
  };
}

/** @param {Electron.IpcRenderer} renderer */
function configApi(renderer) {
  return {
    getConfig: invoke(renderer, 'shell:get-config'),
    saveConfig: invoke(renderer, 'shell:save-config'),
  };
}

/** @param {Electron.IpcRenderer} renderer */
function bootApi(renderer) {
  return {
    ...windowApi(renderer),
    getConfig: invoke(renderer, 'shell:get-config'),
    getState: invoke(renderer, 'shell:get-state'),
    restart: invoke(renderer, 'shell:restart'),
    cancelRestart: invoke(renderer, 'shell:cancel-restart'),
    saveBootLog: invoke(renderer, 'shell:save-boot-log'),
    openLauncher: invoke(renderer, 'shell:open-launcher'),
    onState: subscribe(renderer, 'shell:state'),
    onLog: subscribe(renderer, 'shell:log'),
    onPluginBoot: subscribe(renderer, 'shell:plugin-boot'),
  };
}

/**
 * @param {Electron.IpcRenderer} renderer
 * @param {boolean} remoteFeature
 */
function harnessApi(renderer, remoteFeature) {
  const whaleUiViewer = invoke(renderer, 'shell:whale-ui-viewer');
  const whaleUiApi = invoke(renderer, 'shell:whale-ui-api');
  const whaleUiBundle = invoke(renderer, 'shell:whale-ui-bundle');
  return {
    // Generated pages are interactive only where the host vetoes navigation.
    visualReplyIsolation: true,
    ...windowApi(renderer),
    ...configApi(renderer),
    openExternal: invoke(renderer, 'shell:open-external'),
    openWindowsTransparencySettings: invoke(renderer, 'shell:open-windows-transparency-settings'),
    whaleUiViewer,
    whaleUiApi,
    whaleUiBundle,
    // Existing desktop integrations use these names for the same Whale UI renderer.
    openuiViewer: whaleUiViewer,
    openuiApi: whaleUiApi,
    openuiBundle: whaleUiBundle,
    openSettings: invoke(renderer, 'shell:open-settings'),
    onOpenSession: subscribe(renderer, 'shell:open-session'),
    pickWorkspaceDirectory: invoke(renderer, 'shell:pick-workspace-directory'),
    reloadPage: invoke(renderer, 'shell:reload-page'),
    // Live2D pet settings section writes — normalize + persist + push to
    // the live pet window through the pet manager.
    saveLive2dPetSettings: invoke(renderer, 'shell:live2d-pet-settings'),
    reportStarPromptActivity: send(renderer, 'shell:star-prompt-activity'),
    getStarPromptState: invoke(renderer, 'shell:star-prompt-state'),
    starPromptAction: invoke(renderer, 'shell:star-prompt-action'),
    onStarPromptChanged: subscribe(renderer, 'shell:star-prompt-changed'),
    openLauncher: invoke(renderer, 'shell:open-launcher'),
    retryFullPlugins: invoke(renderer, 'shell:retry-full-plugins'),
    checkUpdate: invoke(renderer, 'shell:check-update'),
    installUpdate: invoke(renderer, 'shell:install-update'),
    onUpdateProgress: subscribe(renderer, 'shell:update-progress'),
    // Update center (src/main/update-center/service.js): one shared job and overlay.
    updateCenter: {
      state: invoke(renderer, 'shell:update-center-state'),
      command: invoke(renderer, 'shell:update-center-command'),
      open: invoke(renderer, 'shell:update-center-open'),
      onState: subscribe(renderer, 'shell:update-center'),
    },
    reportChrome: send(renderer, 'shell:chrome-metrics'),
    listMarketplace: invoke(renderer, 'shell:list-marketplace'),
    listWallpaperCatalog: invoke(renderer, 'shell:list-wallpaper-catalog'),
    downloadWallpaper: invoke(renderer, 'shell:download-wallpaper'),
    listInstalledPlugins: invoke(renderer, 'shell:list-installed-plugins'),
    inspectWorkspaceBundle: invoke(renderer, 'shell:workspace-bundle-inspect'),
    applyWorkspaceBundle: invoke(renderer, 'shell:workspace-bundle-apply'),
    exportWorkspaceBundle: invoke(renderer, 'shell:workspace-bundle-export'),
    scanIdeImport: invoke(renderer, 'shell:ide-import-scan'),
    applyIdeImport: invoke(renderer, 'shell:ide-import-apply'),
    checkMarketplaceUpdates: invoke(renderer, 'shell:check-marketplace-updates'),
    getMarketplaceState: invoke(renderer, 'shell:marketplace-state'),
    getMarketplaceDetails: invoke(renderer, 'shell:marketplace-details'),
    setMarketplaceFavorite: invoke(renderer, 'shell:marketplace-favorite'),
    updateMarketplacePlugins: invoke(renderer, 'shell:update-marketplace-plugins'),
    installMarketplacePlugin: invoke(renderer, 'shell:install-marketplace-plugin'),
    updateMarketplacePlugin: invoke(renderer, 'shell:update-marketplace-plugin'),
    uninstallPlugin: invoke(renderer, 'shell:uninstall-plugin'),
    reloadHarness: invoke(renderer, 'shell:reload-harness'),
    reloadPlugin: invoke(renderer, 'shell:reload-plugin'),
    pickLocalPluginDir: invoke(renderer, 'shell:pick-local-plugin-dir'),
    sideloadLocalPlugin: invoke(renderer, 'shell:sideload-local-plugin'),
    getPluginCapabilities: invoke(renderer, 'shell:get-plugin-capabilities'),
    setPluginCapability: invoke(renderer, 'shell:set-plugin-capability'),
    onPluginProgress: subscribe(renderer, 'shell:plugin-progress'),
    gitStatus: invoke(renderer, 'shell:git-status'),
    gitFetchForStatus: invoke(renderer, 'shell:git-fetch-status'),
    gitReadPullRequest: invoke(renderer, 'shell:git-pull-request'),
    gitInit: invoke(renderer, 'shell:git-init'),
    gitDiff: invoke(renderer, 'shell:git-diff'),
    gitCheckLargeFiles: invoke(renderer, 'shell:git-check-large-files'),
    gitCommitPreview: invoke(renderer, 'shell:git-commit-preview'),
    gitCommit: invoke(renderer, 'shell:git-commit'),
    gitPush: invoke(renderer, 'shell:git-push'),
    gitPull: invoke(renderer, 'shell:git-pull'),
    onGitProgress: subscribe(renderer, 'shell:git-progress'),
    onGitWorkspacesChanged: subscribe(renderer, 'shell:git-workspaces-changed'),
    gitCreateChangeRequest: invoke(renderer, 'shell:git-create-change-request'),
    gitPublishRepository: invoke(renderer, 'shell:git-publish'),
    openWorkspacePath: invoke(renderer, 'shell:open-workspace-path'),
    listDir: invoke(renderer, 'shell:list-dir'),
    readFile: invoke(renderer, 'shell:read-file'),
    readFileMedia: invoke(renderer, 'shell:read-file-media'),
    writeFile: invoke(renderer, 'shell:write-file'),
    createFile: invoke(renderer, 'shell:create-file'),
    createDir: invoke(renderer, 'shell:create-dir'),
    renamePath: invoke(renderer, 'shell:rename-path'),
    deleteToTrash: invoke(renderer, 'shell:delete-to-trash'),
    searchFiles: invoke(renderer, 'shell:search-files'),
    searchContent: invoke(renderer, 'shell:search-content'),
    cancelSearch: invoke(renderer, 'shell:cancel-search'),
    listEditors: invoke(renderer, 'shell:list-editors'),
    openInEditor: invoke(renderer, 'shell:open-in-editor'),
    showItemInFolder: invoke(renderer, 'shell:show-item-in-folder'),
    openDshHome: invoke(renderer, 'shell:open-dsh-home'),
    openWithSystemDefault: invoke(renderer, 'shell:open-with-default'),
    gitStage: invoke(renderer, 'shell:git-stage'),
    gitStagePatch: invoke(renderer, 'shell:git-stage-patch'),
    gitUnstage: invoke(renderer, 'shell:git-unstage'),
    gitUnstagePatch: invoke(renderer, 'shell:git-unstage-patch'),
    gitDiscard: invoke(renderer, 'shell:git-discard'),
    gitStatusEntries: invoke(renderer, 'shell:git-status-entries'),
    gitBranchList: invoke(renderer, 'shell:git-branch-list'),
    gitSwitchBranch: invoke(renderer, 'shell:git-switch-branch'),
    gitCreateBranch: invoke(renderer, 'shell:git-create-branch'),
    ptyCreate: invoke(renderer, 'shell:pty-create'),
    ptyCanCreate: invoke(renderer, 'shell:pty-can-create'),
    ptyWrite: invoke(renderer, 'shell:pty-write'),
    ptyAck: invoke(renderer, 'shell:pty-ack'),
    ptyResize: invoke(renderer, 'shell:pty-resize'),
    ptyKill: invoke(renderer, 'shell:pty-kill'),
    onPtyData: subscribe(renderer, 'shell:pty-data'),
    onPtyCommand: subscribe(renderer, 'shell:pty-command'),
    onPtyExit: subscribe(renderer, 'shell:pty-exit'),
    sshForwardOpen: invoke(renderer, 'shell:ssh-forward-open'),
    sshForwardStop: invoke(renderer, 'shell:ssh-forward-stop'),
    sshForwardList: invoke(renderer, 'shell:ssh-forward-list'),
    previewOpen: invoke(renderer, 'shell:preview-open'),
    previewWorkspaceFile: invoke(renderer, 'shell:preview-workspace-file'),
    previewOpenFileWindow: invoke(renderer, 'shell:preview-open-file-window'),
    previewNavigate: invoke(renderer, 'shell:preview-navigate'),
    previewBack: invoke(renderer, 'shell:preview-back'),
    previewForward: invoke(renderer, 'shell:preview-forward'),
    previewReload: invoke(renderer, 'shell:preview-reload'),
    previewHardReload: invoke(renderer, 'shell:preview-hard-reload'),
    previewStop: invoke(renderer, 'shell:preview-stop'),
    previewZoomIn: invoke(renderer, 'shell:preview-zoom-in'),
    previewZoomOut: invoke(renderer, 'shell:preview-zoom-out'),
    previewResetZoom: invoke(renderer, 'shell:preview-zoom-reset'),
    previewSetColorScheme: invoke(renderer, 'shell:preview-color-scheme'),
    previewClearCookies: invoke(renderer, 'shell:preview-clear-cookies'),
    previewClearCache: invoke(renderer, 'shell:preview-clear-cache'),
    previewCaptureScreenshot: invoke(renderer, 'shell:preview-capture-screenshot'),
    previewPickElement: invoke(renderer, 'shell:preview-pick-element'),
    previewCancelPick: invoke(renderer, 'shell:preview-cancel-pick'),
    previewSetAnnotationTheme: invoke(renderer, 'shell:preview-annotation-theme'),
    previewOpenPictureInPicture: invoke(renderer, 'shell:preview-open-pip'),
    previewClosePictureInPicture: invoke(renderer, 'shell:preview-close-pip'),
    previewStartRecording: invoke(renderer, 'shell:preview-start-recording'),
    previewStopRecording: invoke(renderer, 'shell:preview-stop-recording'),
    onPreviewRecordingFrame: subscribe(renderer, 'shell:preview-recording-frame'),
    previewSaveRecording: invoke(renderer, 'shell:preview-save-recording'),
    previewRevealArtifact: invoke(renderer, 'shell:preview-reveal-artifact'),
    previewCopyArtifactToClipboard: invoke(renderer, 'shell:preview-copy-artifact'),
    previewState: invoke(renderer, 'shell:preview-state'),
    previewOpenDevTools: invoke(renderer, 'shell:preview-devtools'),
    previewDiscover: invoke(renderer, 'shell:preview-discover'),
    previewResize: invoke(renderer, 'shell:preview-resize'),
    previewHide: invoke(renderer, 'shell:preview-hide'),
    previewShow: invoke(renderer, 'shell:preview-show'),
    previewClose: invoke(renderer, 'shell:preview-close'),
    onPreviewStateChange: subscribe(renderer, 'shell:preview-state-change'),
    onOpenPreviewUrl: subscribe(renderer, 'shell:open-preview-url'),
    onOpenWorkbenchFile: subscribe(renderer, 'shell:open-workbench-file'),
    cloud: {
      getState: invoke(renderer, 'shell:cloud-get-state'),
      syncProfile: invoke(renderer, 'shell:cloud-sync-profile'),
      reconnect: invoke(renderer, 'shell:cloud-reconnect'),
      setServer: invoke(renderer, 'shell:cloud-set-server'),
      signInOAuth: invoke(renderer, 'shell:cloud-sign-in-oauth'),
      cancelSignIn: invoke(renderer, 'shell:cloud-cancel-sign-in'),
      signInPassword: invoke(renderer, 'shell:cloud-sign-in-password'),
      signOut: invoke(renderer, 'shell:cloud-sign-out'),
      confirmForeignDevice: invoke(renderer, 'shell:cloud-confirm-foreign-device'),
      repairDevice: invoke(renderer, 'shell:cloud-repair-device'),
      listDevices: invoke(renderer, 'shell:cloud-list-devices'),
      revokeDevice: invoke(renderer, 'shell:cloud-revoke-device'),
      setTrustMode: invoke(renderer, 'shell:cloud-set-trust-mode'),
      resetTrust: invoke(renderer, 'shell:cloud-reset-trust'),
      grantStanding: invoke(renderer, 'shell:cloud-grant-standing'),
      revokeStanding: invoke(renderer, 'shell:cloud-revoke-standing'),
      listSyncedCredentials: invoke(renderer, 'shell:cloud-credential-sync-list'),
      setCredentialSync: invoke(renderer, 'shell:cloud-credential-sync-set'),
      setModelRouting: invoke(renderer, 'shell:cloud-credential-routing-set'),
      handoffToLocal: invoke(renderer, 'shell:cloud-handoff-to-local'),
      handoffToCloud: invoke(renderer, 'shell:cloud-handoff-to-cloud'),
      listAuthProviders: invoke(renderer, 'shell:cloud-auth-providers'),
      signInExternalOAuth: invoke(renderer, 'shell:cloud-sign-in-external'),
      getBillingSummary: invoke(renderer, 'shell:cloud-billing-summary'),
      redeemSubscriptionCode: invoke(renderer, 'shell:cloud-subscription-redeem'), setSpaceSandboxConfig: invoke(renderer, 'shell:cloud-space-sandbox-config'),
      exportSessionToCloud: invoke(renderer, 'shell:cloud-session-export'), importSessionFromCloud: invoke(renderer, 'shell:cloud-session-import'),
      startCloudSwitch: invoke(renderer, 'shell:cloud-switch-start'), getCloudSwitch: invoke(renderer, 'shell:cloud-switch-get'), listPendingCloudSwitches: invoke(renderer, 'shell:cloud-switch-list-pending'),
      listLinkedServers: invoke(renderer, 'shell:cloud-linked-servers-list'), createLinkedServer: invoke(renderer, 'shell:cloud-linked-server-create'),
      updateLinkedServer: invoke(renderer, 'shell:cloud-linked-server-update'), rotateLinkedServerSecret: invoke(renderer, 'shell:cloud-linked-server-rotate-secret'),
      deleteLinkedServer: invoke(renderer, 'shell:cloud-linked-server-delete'), switchLinkedServer: invoke(renderer, 'shell:cloud-linked-server-switch'),
      cloudShareGet: invoke(renderer, 'shell:cloud-share-get'), cloudShareSet: invoke(renderer, 'shell:cloud-share-set'),
      cloudShareStatus: invoke(renderer, 'shell:cloud-share-status'), cloudShareSetExclusion: invoke(renderer, 'shell:cloud-share-set-exclusion'),
      cloudProfileSyncGet: invoke(renderer, 'shell:cloud-profile-sync-get'), cloudProfileSyncSet: invoke(renderer, 'shell:cloud-profile-sync-set'), cloudProfileSyncNow: invoke(renderer, 'shell:cloud-profile-sync-now'), resolveWorkspaceGitRemotes: invoke(renderer, 'shell:cloud-resolve-workspace-git-remotes'),
      onStateChanged: subscribe(renderer, 'shell:cloud-state-changed'),
    },
    bgDesktop: {
      status: invoke(renderer, 'shell:bg-desktop-status'),
      openPanel: invoke(renderer, 'shell:bg-desktop-open-panel'),
      command: invoke(renderer, 'shell:bg-desktop-command'),
      onState: subscribe(renderer, 'shell:bg-desktop-state'),
    },
    ...(remoteFeature ? {
      getRemote: invoke(renderer, 'shell:get-remote'),
      accountRemote: invoke(renderer, 'shell:account-remote'),
      saveRemote: invoke(renderer, 'shell:save-remote'),
      rotateRemoteToken: invoke(renderer, 'shell:rotate-remote-token'),
      revokeRemotePairingLink: invoke(renderer, 'shell:revoke-remote-pairing-link'),
      unbindRemoteDevice: invoke(renderer, 'shell:unbind-remote-device'),
      renameRemoteDevice: invoke(renderer, 'shell:rename-remote-device'),
    } : {}),
  };
}

/** @param {Electron.IpcRenderer} renderer */
function launcherApi(renderer) {
  return {
    ...windowApi(renderer),
    getConfig: invoke(renderer, 'shell:get-config'),
    saveLauncherConfig: invoke(renderer, 'shell:save-launcher-config'),
    launcherStatus: invoke(renderer, 'shell:launcher-status'),
    checkUpdate: invoke(renderer, 'shell:check-update'),
    installUpdate: invoke(renderer, 'shell:install-update'),
    onUpdateProgress: subscribe(renderer, 'shell:update-progress'),
    // Update center (src/main/update-center/service.js): one shared job and overlay.
    updateCenter: {
      state: invoke(renderer, 'shell:update-center-state'),
      command: invoke(renderer, 'shell:update-center-command'),
      open: invoke(renderer, 'shell:update-center-open'),
      onState: subscribe(renderer, 'shell:update-center'),
    },
    scanImport: invoke(renderer, 'shell:scan-import'),
    runImport: invoke(renderer, 'shell:run-import'),
    cancelImport: invoke(renderer, 'shell:cancel-import'),
    onImportProgress: subscribe(renderer, 'shell:import-progress'),
    pickImportSource: invoke(renderer, 'shell:pick-import-source'),
    pickSkillDir: invoke(renderer, 'shell:pick-skill-dir'),
    listReleases: invoke(renderer, 'shell:list-releases'),
    installRelease: invoke(renderer, 'shell:install-release'),
    pluginForensics: invoke(renderer, 'shell:plugin-forensics'),
    disablePlugin: invoke(renderer, 'shell:disable-plugin'),
    disableSuspectsAndStart: invoke(renderer, 'shell:disable-suspects-and-start'),
    enablePlugin: invoke(renderer, 'shell:enable-plugin'),
    removePlugin: invoke(renderer, 'shell:remove-plugin'),
    startDesktop: invoke(renderer, 'shell:start-desktop'),
    stopDesktop: invoke(renderer, 'shell:stop-desktop'),
    uninstallApp: invoke(renderer, 'shell:uninstall-app'),
    installRuntime: invoke(renderer, 'shell:install-runtime'),
    cancelRuntimeInstall: invoke(renderer, 'shell:cancel-runtime-install'),
    installDelta: invoke(renderer, 'shell:install-delta'),
    componentsList: invoke(renderer, 'shell:components-list'),
    componentsInstall: invoke(renderer, 'shell:components-install'),
    componentsStart: invoke(renderer, 'shell:components-start'),
    componentsStop: invoke(renderer, 'shell:components-stop'),
    componentsUpdate: invoke(renderer, 'shell:components-update'),
    componentsRollback: invoke(renderer, 'shell:components-rollback'),
    componentsUninstall: invoke(renderer, 'shell:components-uninstall'),
    componentsUninstallInfo: invoke(renderer, 'shell:components-uninstall-info'),
    componentsOpen: invoke(renderer, 'shell:components-open'),
    onComponentsProgress: subscribe(renderer, 'shell:components-progress'),
    skipUserPlugins: invoke(renderer, 'shell:start-desktop-skipped'),
    retryFullPlugins: invoke(renderer, 'shell:retry-full-plugins'),
    onPluginProgress: subscribe(renderer, 'shell:plugin-progress'),
    onDesktopFailed: subscribe(renderer, 'shell:desktop-failed'),
    onDesktopReady: subscribe(renderer, 'shell:desktop-ready'),
    onDesktopStopped: subscribe(renderer, 'shell:desktop-stopped'),
    onShowTab: subscribe(renderer, 'shell:show-tab'),
    onLauncherHint: subscribe(renderer, 'shell:launcher-hint'),
    onAppConfirm: subscribe(renderer, 'shell:app-confirm'),
    respondAppConfirm: invoke(renderer, 'shell:app-confirm:response'),
  };
}

/** @param {Electron.IpcRenderer} renderer */
function petApi(renderer) {
  return {
    getState: invoke(renderer, 'shell:pet-state'),
    commitDrag: invoke(renderer, 'shell:pet-drag-commit'),
    openMenu: invoke(renderer, 'shell:pet-menu'),
    onState: subscribe(renderer, 'shell:pet-state'),
    onTheme: subscribe(renderer, 'shell:theme'),
  };
}

/** @param {Electron.IpcRenderer} renderer */
function live2dPetApi(renderer) {
  return {
    onLocale: subscribe(renderer, 'shell:locale'),
    setInteractive: invoke(renderer, 'shell:live2d-interactive'),
    dragCommit: invoke(renderer, 'shell:live2d-drag-commit'),
    relocate: invoke(renderer, 'shell:live2d-relocate'),
    hidePet: invoke(renderer, 'shell:live2d-hide'),
    getGrowth: invoke(renderer, 'shell:live2d-growth'),
    feedTokens: invoke(renderer, 'shell:live2d-feed'),
    care: invoke(renderer, 'shell:live2d-care'),
    onMove: subscribe(renderer, 'shell:live2d-move'),
    onLayout: subscribe(renderer, 'shell:live2d-layout'),
    onCursor: subscribe(renderer, 'shell:live2d-cursor'),
    onGrowth: subscribe(renderer, 'shell:live2d-growth'),
    getSettings: invoke(renderer, 'shell:live2d-settings-get'),
    onSettings: subscribe(renderer, 'shell:live2d-settings'),
    // 「⚙ 设置」格 navigates to the pet section of the main window's
    // Settings shell — the pet overlay has no settings UI of its own.
    openSettings: invoke(renderer, 'shell:live2d-open-settings'),
    reportRoam: invoke(renderer, 'shell:live2d-roam'),
    fileEat: invoke(renderer, 'shell:live2d-file-eat'),
    // Later-round surface (handlers land with the DSH-link work); callers
    // are optional-chained and must tolerate rejection while unimplemented.
    chat: invoke(renderer, 'shell:live2d-chat'),
    chatFocus: invoke(renderer, 'shell:live2d-chat-focus'),
    chatState: invoke(renderer, 'shell:live2d-chat-state'),
    chatSelectModel: invoke(renderer, 'shell:live2d-chat-select-model'),
    openWhale: invoke(renderer, 'shell:live2d-open-whale'),
    lookScreen: invoke(renderer, 'shell:live2d-look'),
    onDsh: subscribe(renderer, 'shell:live2d-dsh'),
    onPower: subscribe(renderer, 'shell:live2d-power'),
  };
}

/**
 * @param {string | null} role
 * @param {Electron.IpcRenderer} renderer
 * @param {boolean} [remoteFeature]
 */
function buildShellApi(role, renderer, remoteFeature = remoteFeatureEnabled()) {
  if (role === 'boot') return bootApi(renderer);
  if (role === 'harness') return harnessApi(renderer, remoteFeature);
  if (role === 'launcher') return launcherApi(renderer);
  if (role === 'pet') return petApi(renderer);
  if (role === 'pet-live2d') return live2dPetApi(renderer);
  return null;
}

const role = shellRole();
const isMainFrame = process.isMainFrame === true;
const api = isMainFrame ? buildShellApi(role, ipcRenderer) : null;

// Mirror native fullscreen/maximized/hidden state before first paint for
// macOS traffic-light insets and window/workspace corner geometry.
if (isMainFrame && role !== null && ['boot', 'harness', 'launcher'].includes(role)
    && typeof window !== 'undefined' && typeof document !== 'undefined') {
  const windowState = { fullscreen: false, maximized: false, hidden: false };
  const isNativeFrame = nativeWindowFrameFlag();
  const markWindow = () => {
    const root = document.documentElement;
    if (root === null) return;
    root.dataset.platform = process.platform;
    root.toggleAttribute('data-fullscreen', windowState.fullscreen);
    root.toggleAttribute('data-window-maximized', windowState.maximized);
    root.toggleAttribute('data-dshd-window-hidden', windowState.hidden);
    if (isNativeFrame) root.toggleAttribute('data-native-window-frame', true);
  };
  /** @param {unknown} state */
  const applyWindowState = (state) => {
    const view = /** @type {{ fullscreen?: unknown, maximized?: unknown, visible?: unknown } | null | undefined} */ (state);
    windowState.fullscreen = Boolean(view?.fullscreen);
    windowState.maximized = Boolean(view?.maximized);
    if (typeof view?.visible === 'boolean') windowState.hidden = !view.visible;
    markWindow();
  };
  if (document.documentElement === null) {
    window.addEventListener('DOMContentLoaded', markWindow, { once: true });
  } else {
    markWindow();
  }
  if (api !== null && 'onWindowState' in api) {
    api.onWindowState(applyWindowState);
    api.getWindowState().then(applyWindowState).catch(() => { /* Initial geometry is optional; subsequent onWindowState pushes remain authoritative. */ });
  }
}

// Desktop shortcut bridge (upstream ctx.shortcuts contract): the trusted
// product main frame is marked for runtime detection, and a deliberately
// narrow dshDesktop facade — keyboard + shortcuts only, never the full
// official product API (browser/updates) — routes through the shell channels.
if (role === 'harness' && isMainFrame) {
  const isLowPowerGpu = lowPowerGpu();
  const markPlatform = () => {
    if (typeof document === 'undefined' || document.documentElement === null) return;
    const root = document.documentElement;
    root.dataset.platform = process.platform;
    if (isLowPowerGpu && typeof root.toggleAttribute === 'function') {
      root.toggleAttribute('data-dsh-low-power-gpu', true);
    } else if (isLowPowerGpu && typeof root.setAttribute === 'function') {
      root.setAttribute('data-dsh-low-power-gpu', '');
    }
    root.dataset.shortcutPolicy = 'native-first';
    // Read-only pre-paint mirror aligned with ui-layout/shell-mode.ts: once
    // ui-layout activates it owns all writes and DOM synchronization.
    if (root.dataset.desktopTabs === undefined) {
      if (typeof root.hasAttribute === 'function' && root.hasAttribute('data-windows-titlebar')) {
        root.dataset.desktopTabs = 'false';
      } else {
        let stored = null;
        try {
          stored = window.localStorage.getItem('dsh.desktop.shellMode.v1');
        } catch { /* ignore storage restrictions */ }
        root.dataset.desktopTabs = stored === 'classic' ? 'false' : 'true';
      }
    }
  };
  if (typeof window !== 'undefined' && typeof document !== 'undefined' && document.documentElement === null) {
    window.addEventListener('DOMContentLoaded', markPlatform, { once: true });
  } else {
    markPlatform();
  }
  contextBridge.exposeInMainWorld('dshDesktop', {
    protocolVersion: 1,
    onboarding: false,
    deviceInfo: invoke(ipcRenderer, 'shell:device-info'),
    // Integrated or software GPU: ui-theme starts with heavy effects off.
    renderHints: { lowPowerGpu: isLowPowerGpu },
    rendering: {
      setMinimalMode: invoke(ipcRenderer, 'shell:set-render-mode'),
      claimSuggestion: invoke(ipcRenderer, 'shell:claim-minimal-suggestion'),
    },
    fileActions: {
      save: invoke(ipcRenderer, 'shell:file-save'),
      readClipboardImage: invoke(ipcRenderer, 'shell:clipboard-image-read'),
    },
    fileDrag: {
      prepare: invoke(ipcRenderer, 'shell:file-drag-prepare'),
      cancel: (/** @type {unknown} */ requestId) => {
        void ipcRenderer.invoke('shell:file-drag-cancel', requestId).catch(() => {
          // Main-process shutdown cancels any remaining preparations.
        });
      },
      start: invoke(ipcRenderer, 'shell:file-drag-start'),
      release: (/** @type {unknown} */ handle) => {
        void ipcRenderer.invoke('shell:file-drag-release', handle).catch(() => {
          // Main-process shutdown also releases every prepared file.
        });
      },
    },
    keyboard: {
      closeWindow: invoke(ipcRenderer, 'shell:shortcuts-close-window'),
      subscribe: filterShortcutInput(subscribe(ipcRenderer, 'shell:shortcuts-input')),
    },
    shortcuts: {
      get: (/** @type {unknown} */ definitions) => ipcRenderer.invoke(
        'shell:shortcuts-get', definitions,
        (() => { try { return window.localStorage.getItem('dsh.keybindings.v1'); } catch { return null; } })(),
      ),
      edit: invoke(ipcRenderer, 'shell:shortcuts-edit'),
      recording: invoke(ipcRenderer, 'shell:shortcuts-recording'),
      subscribe: subscribe(ipcRenderer, 'shell:shortcuts-changed'),
    },
    // Upstream DesktopUpdateBridge contract: status/channel/notify only; open()
    // joins the shell-owned update flow without skipping confirmation.
    updates: {
      channels: { get: invoke(ipcRenderer, 'shell:updates-channel-get'), set: invoke(ipcRenderer, 'shell:updates-channel-set'), subscribe: subscribe(ipcRenderer, 'shell:updates-channel-changed') },
      status: invoke(ipcRenderer, 'shell:updates-status'),
      open: invoke(ipcRenderer, 'shell:updates-open'),
      subscribe: subscribe(ipcRenderer, 'shell:updates-changed'),
    },
    // Upstream DesktopBrowserBridge: lease-scoped webview guests, one open-
    // requested subscription per lease. Partitions are main-owned.
    browser: (() => {
      /** @type {Map<string, Set<(url: string) => void>>} */
      const openListeners = new Map();
      ipcRenderer.on('shell:browser-open-requested', (_event, request) => {
        if (typeof request !== 'object' || request === null
          || typeof request.lease !== 'string' || typeof request.url !== 'string') return;
        const callbacks = openListeners.get(request.lease);
        if (callbacks === undefined) return;
        for (const callback of [...callbacks]) {
          try { callback(request.url); } catch (error) { console.error('browser link handler failed', error); }
        }
      });
      return {
        acquire: invoke(ipcRenderer, 'shell:browser-acquire'),
        release: invoke(ipcRenderer, 'shell:browser-release'),
        onOpenRequested: (/** @type {string} */ lease, /** @type {(url: string) => void} */ listener) => {
          let callbacks = openListeners.get(lease);
          if (callbacks === undefined) {
            callbacks = new Set();
            openListeners.set(lease, callbacks);
          }
          callbacks.add(listener);
          return () => {
            callbacks.delete(listener);
            if (callbacks.size === 0 && openListeners.get(lease) === callbacks) openListeners.delete(lease);
          };
        },
      };
    })(),
  });

  // Upstream PlatformBridge (globalThis.dshPlatform): non-secret commands to
  // the main-owned embedded document; credentials never cross this bridge.
  contextBridge.exposeInMainWorld('dshPlatform', {
    open: (/** @type {unknown} */ page, /** @type {unknown} */ bounds) => ipcRenderer.invoke('dsh-platform:open', page, bounds),
    setBounds: (/** @type {unknown} */ bounds) => ipcRenderer.invoke('dsh-platform:bounds', bounds),
    close: () => ipcRenderer.invoke('dsh-platform:close'),
  });
  // Host-path bridge (upstream __DSH_HOST_PATHS__ contract): lets dropped files
  // in the composer resolve to real filesystem paths so ui-conversation emits
  // @path references instead of uploading bytes. Images stay uploads upstream.
  contextBridge.exposeInMainWorld('__DSH_HOST_PATHS__', {
    pathFor: (/** @type {File} */ file) => {
      try { return webUtils.getPathForFile(file); } catch { return ''; }
    },
  });
  // Bidirectional locale bridge (upstream __DSH_LOCALE__ contract): lets the
  // Web UI locale plugin bootstrap OS languages + saved preference and push
  // live language switches back to native menus, tray, dialogs, and recovery.
  contextBridge.exposeInMainWorld('__DSH_LOCALE__', {
    read: () => ipcRenderer.invoke('dsh-desktop:locale-bootstrap'),
    onChange: (/** @type {string} */ locale) => { ipcRenderer.send('dsh-desktop:locale-changed', locale); },
  });
  // Unified documentElement attribute observer for native-theme + window-material bridges:
  // mirrors html[data-ds-theme-source] to nativeTheme and html[data-dsh-window-material] /
  // html[data-dsh-backdrop] back to the main process with a single MutationObserver.
  const acrylicSupported = windowMaterialSupported();
  const crystalBridgeSupported = windowCrystalFlagSupported();
  const transparencyInitiallyDisabled = (acrylicSupported || crystalBridgeSupported) && windowTransparencyDisabledFlag();
  try {
    /** @type {string | undefined} */
    let sentTheme;
    const sendTheme = () => {
      const root = document.documentElement;
      if (!root) return;
      const value = root.getAttribute('data-ds-theme-source');
      if (value === null || value === sentTheme) return;
      sentTheme = value;
      ipcRenderer.send('shell:native-theme', value);
    };

    const materialBridgeActive = acrylicSupported || crystalBridgeSupported;
    /** @type {string | undefined} */
    let sentMaterial;
    let transparencyDisabledState = transparencyInitiallyDisabled;
    let liveTransparencyPushSeq = 0;

    const sendMaterial = () => {
      if (!materialBridgeActive) return;
      const root = document.documentElement;
      if (!root) return;
      const attrMat = root.getAttribute('data-dsh-window-material');
      const backdrop = root.getAttribute('data-dsh-backdrop');
      const transparencyDisabled = root.hasAttribute('data-window-transparency-disabled');
      const value = !transparencyDisabled && (attrMat === 'crystal' || backdrop === 'crystal')
        ? 'crystal'
        : (acrylicSupported && !transparencyDisabled && (attrMat === 'acrylic' || backdrop === 'acrylic'))
          ? 'acrylic'
          : 'none';
      if (value === sentMaterial) return;
      sentMaterial = value;
      ipcRenderer.send('shell:window-material', value);
    };

    const applyTransparencyEnabled = (/** @type {boolean} */ enabled) => {
      transparencyDisabledState = enabled !== true;
      const root = document.documentElement;
      if (!root) return;
      if (transparencyDisabledState) {
        root.setAttribute('data-window-transparency-disabled', '');
      } else if (typeof root.removeAttribute === 'function') {
        root.removeAttribute('data-window-transparency-disabled');
      } else if (typeof root.toggleAttribute === 'function') {
        root.toggleAttribute('data-window-transparency-disabled', false);
      }
      sendMaterial();
    };

    const syncRootAttrs = () => {
      sendTheme();
      sendMaterial();
    };

    let installed = false;
    const installRootBridge = () => {
      if (installed) return true;
      const root = document.documentElement;
      if (!root) return false;
      installed = true;
      if (materialBridgeActive) {
        if (acrylicSupported) root.setAttribute('data-window-material-supported', '');
        if (transparencyDisabledState) root.setAttribute('data-window-transparency-disabled', '');
        root.setAttribute('data-window-crystal-supported', '');
      }
      if (typeof MutationObserver === 'function') {
        const attributeFilter = materialBridgeActive
          ? ['data-ds-theme-source', 'data-dsh-window-material', 'data-dsh-backdrop', 'data-window-transparency-disabled']
          : ['data-ds-theme-source'];
        new MutationObserver(syncRootAttrs).observe(root, { attributeFilter });
      }
      syncRootAttrs();
      return true;
    };

    if (materialBridgeActive && typeof ipcRenderer.on === 'function') {
      ipcRenderer.on('shell:window-transparency', (_event, enabled) => {
        liveTransparencyPushSeq += 1;
        applyTransparencyEnabled(enabled);
      });
    }
    if (materialBridgeActive && typeof ipcRenderer.invoke === 'function') {
      const seqAtQuery = liveTransparencyPushSeq;
      void Promise.resolve(ipcRenderer.invoke('shell:get-window-transparency'))
        .then((enabled) => {
          if (liveTransparencyPushSeq !== seqAtQuery || typeof enabled !== 'boolean') return;
          applyTransparencyEnabled(enabled);
        })
        .catch(() => { /* Live transparency query is cosmetic; fallback keeps argv and live push sync. */ });
    }
    if (!installRootBridge()) {
      if (typeof MutationObserver === 'function') {
        const watcher = new MutationObserver(() => {
          if (installRootBridge()) watcher.disconnect();
        });
        watcher.observe(document, { childList: true });
      }
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('DOMContentLoaded', () => { installRootBridge(); }, { once: true });
      }
    }
  } catch {
    // Theme & material mirroring is cosmetic; an unavailable document root is not fatal.
  }
}

if (api) contextBridge.exposeInMainWorld('shell', api);
if (typeof module !== 'undefined') module.exports = { buildShellApi, shellRole, remoteFeatureEnabled };

if (isMainFrame && typeof document !== 'undefined' && role !== null && ['boot', 'harness', 'launcher'].includes(role)) {
  const applyRendering = (/** @type {boolean} */ minimal) => {
    if (!document.documentElement) return;
    if (document.documentElement.hasAttribute('data-dsh-minimal') !== minimal) {
      document.documentElement.toggleAttribute('data-dsh-minimal', minimal);
      document.dispatchEvent(new Event('dsh:render-mode'));
    }
  };
  const initializeRendering = async () => {
    if (process.argv.includes('--dshd-minimal=1')) applyRendering(true);
    // Minimal rendering CSS is loaded via external static stylesheets (render-policy.css / ui-theme minimal.css)
    // so pages enforcing `style-src 'self'` never hit inline <style> CSP violations.
    // Harness receives the authoritative profile mode in its boot theme payload.
    if (role !== 'harness') applyRendering((await ipcRenderer.invoke('shell:get-render-mode').catch(() => false)) === true);
  };
  ipcRenderer.on('shell:render-mode', (_event, value) => applyRendering(value === true));
  ipcRenderer.on('shell:render-resume', () => document.dispatchEvent(new Event('dsh:render-resume')));
  if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', initializeRendering, { once: true });
  else void initializeRendering();
}
