import js from '@eslint/js';
import globals from 'globals';
import whaleisle from './scripts/eslint-rules/index.mjs';

// Checked scope: own sources only. Anything not matched by the `files`
// patterns below is not linted; the ignores list marks scope-internal
// third-party or bundled artifacts.
const CHECKED_FILES = [
  'src/**/*.{js,mjs,cjs}',
  'scripts/**/*.{js,mjs,cjs}',
  'mobile/web/**/*.{js,mjs,cjs}',
  'tools/**/*.{js,mjs,cjs}',
  'vendor/dsh-whale/lib/**/*.{js,mjs,cjs}',
  'vendor/dsh-project/lib/**/*.{js,mjs,cjs}',
  'vendor/dsh-deepseek-tools/lib/**/*.{js,mjs,cjs}',
  'vendor/dsh-task-control/lib/**/*.{js,mjs,cjs}',
  'vendor/dsh-platform-session/lib/**/*.{js,mjs,cjs}',
  'vendor/dsh-remote/**/*.{js,mjs,cjs}',
  'vendor/dsh-shared/**/*.{js,mjs,cjs}',
  'vendor/dsh-cloud/**/*.{js,mjs,cjs}',
  'dsh-acp/**/*.{js,mjs,cjs}',
];

// Node CommonJS sources: src/main, src/launcher, src/preload, src/host,
// src/shared, src/main-launcher and script-side .js/.cjs.
const NODE_CJS_FILES = [
  'src/main/**/*.{js,cjs}',
  'src/preload/**/*.{js,cjs}',
  'src/shared/**/*.{js,cjs}',
  'src/launcher/**/*.{js,cjs}',
  'src/host/**/*.{js,cjs}',
  'src/main-launcher/**/*.{js,cjs}',
  'src/renderer/**/*.cjs',
  'scripts/**/*.{js,cjs}',
  'tools/desktop-qa/**/*.js',
  'tools/**/*.cjs',
  'vendor/dsh-remote/**/*.cjs',
  'dsh-acp/**/*.cjs',
];

// Node ESM sources: every .mjs plus the ESM plugin lib trees.
const NODE_ESM_FILES = [
  'src/**/*.mjs',
  'scripts/**/*.mjs',
  'tools/**/*.mjs',
  'vendor/dsh-whale/lib/**/*.{js,mjs}',
  'vendor/dsh-project/lib/**/*.{js,mjs}',
  'vendor/dsh-deepseek-tools/lib/**/*.{js,mjs}',
  'vendor/dsh-task-control/lib/**/*.{js,mjs}',
  'vendor/dsh-platform-session/lib/**/*.{js,mjs}',
  'vendor/dsh-remote/lib/**/*.{js,mjs}',
  'vendor/dsh-remote/plugin-src/**/*.mjs',
  'vendor/dsh-shared/lib/**/*.{js,mjs}',
  'vendor/dsh-cloud/lib/**/*.{js,mjs}',
  'vendor/dsh-cloud/scripts/**/*.mjs',
  'vendor/dsh-cloud/tests/**/*.{js,mjs}',
  'dsh-acp/lib/**/*.{js,mjs}',
  'dsh-acp/tests/**/*.{js,mjs}',
  'dsh-acp/tools/**/*.{js,mjs}',
];

// Classic page scripts (no import/export): the renderer and the plugin
// client injected into the harness page through __ModuleLoader__.
const BROWSER_SCRIPT_FILES = [
  'src/renderer/**/*.js',
  'dsh-acp/client/**/*.js',
];

// Page-side ESM.
const BROWSER_MODULE_FILES = [
  'mobile/web/**/*.{js,mjs}',
  'vendor/dsh-remote/plugin-src/client/**/*.js',
  'vendor/dsh-cloud/client-src/**/*.js',
  'dsh-acp/client-src/**/*.js',
];

// Base no-restricted-syntax selectors. File-scoped blocks below must re-include
// these because a later flat-config entry replaces the whole option array.
const RESTRICTED_SYNTAX_BASE = [
  {
    selector: 'Property[key.name="sandbox"][value.value=false], Property[key.value="sandbox"][value.value=false]',
    message: '渲染进程必须开启 Chromium 沙箱；确有必要时用 eslint-disable-next-line 并在 -- 后写明理由。',
  },
  {
    selector: 'Property[key.name="nodeIntegration"][value.value=true], Property[key.value="nodeIntegration"][value.value=true]',
    message: '渲染进程禁止开启 nodeIntegration；确有必要时用 eslint-disable-next-line 并在 -- 后写明理由。',
  },
  {
    selector: 'Property[key.name="contextIsolation"][value.value=false], Property[key.value="contextIsolation"][value.value=false]',
    message: '渲染进程必须开启 contextIsolation；确有必要时用 eslint-disable-next-line 并在 -- 后写明理由。',
  },
  {
    selector: 'Property[key.name="webSecurity"][value.value=false], Property[key.value="webSecurity"][value.value=false]',
    message: '渲染进程禁止关闭 webSecurity；确有必要时用 eslint-disable-next-line 并在 -- 后写明理由。',
  },
  {
    selector: 'CallExpression[callee.object.name="process"][callee.property.name="kill"][arguments.0.type="UnaryExpression"][arguments.0.operator="-"]',
    message: '按进程组发信号请改用 src/shared/process-tree.js 的 killProcessTree。',
  },
  {
    selector: "CallExpression[callee.name=/^(spawn|spawnSync|exec|execSync|execFile|execFileSync)$/][arguments.0.value='taskkill']:has(Literal[value=/^\\/t$/i])",
    message: 'taskkill /T 按树终止请改用 src/shared/process-tree.js 的 killProcessTree。',
  },
  {
    selector: "CallExpression[callee.object.name=/^(child_process|cp)$/][callee.property.name=/^(spawn|spawnSync|exec|execSync|execFile|execFileSync)$/][arguments.0.value='taskkill']:has(Literal[value=/^\\/t$/i])",
    message: 'taskkill /T 按树终止请改用 src/shared/process-tree.js 的 killProcessTree。',
  },
];

// Direct removal primitives that must go through src/shared/fs-safe.js
// safeRemove (never throws, can log). Member calls on the conventional
// fs / fs.promises / fsPromises handles are all covered.
const RESTRICTED_FS_REMOVE = [
  {
    selector: 'CallExpression[callee.object.name="fs"][callee.property.name=/^(rmSync|unlinkSync)$/]',
    message: '删除改用 src/shared/fs-safe.js 的 safeRemove/safeRemoveSync（失败不抛出、可记录）；不得直接调用 fs.rmSync/fs.unlinkSync。',
  },
  {
    selector: 'CallExpression[callee.object.object.name="fs"][callee.object.property.name="promises"][callee.property.name=/^(rm|unlink)$/]',
    message: '删除改用 src/shared/fs-safe.js 的 safeRemove（失败不抛出、可记录）；不得直接调用 fs.promises.rm/fs.promises.unlink。',
  },
  {
    selector: 'CallExpression[callee.object.name="fsPromises"][callee.property.name=/^(rm|unlink)$/]',
    message: '删除改用 src/shared/fs-safe.js 的 safeRemove（失败不抛出、可记录）；不得直接调用 fsPromises.rm/fsPromises.unlink。',
  },
];

// Direct writes that must go through src/shared/fs-safe.js atomicWriteFile
// (same-directory temp + rename; a crash mid-write cannot truncate the file).
const RESTRICTED_FS_WRITE = [
  {
    selector: 'CallExpression[callee.object.name="fs"][callee.property.name=/^(writeFile|writeFileSync)$/]',
    message: '写入改用 src/shared/fs-safe.js 的 atomicWriteFile/atomicWriteFileSync（同目录临时文件 + rename）；不得直接调用 fs.writeFile/fs.writeFileSync。',
  },
  {
    selector: 'CallExpression[callee.object.object.name="fs"][callee.object.property.name="promises"][callee.property.name="writeFile"]',
    message: '写入改用 src/shared/fs-safe.js 的 atomicWriteFile（同目录临时文件 + rename）；不得直接调用 fs.promises.writeFile。',
  },
  {
    selector: 'CallExpression[callee.object.name=/^(fsPromises|fsp)$/][callee.property.name=/^(writeFile|writeFileSync)$/]',
    message: '写入改用 src/shared/fs-safe.js 的 atomicWriteFile/atomicWriteFileSync（同目录临时文件 + rename）；不得直接调用 fsPromises/fsp.writeFile。',
  },
];

// Direct renames that must go through src/shared/fs-safe.js renameWithRetry/
// renameWithRetrySync (bounded Windows EPERM/EACCES/EBUSY sharing-violation retry).
const RESTRICTED_FS_RENAME = [
  {
    selector: 'CallExpression[callee.object.name="fs"][callee.property.name=/^(rename|renameSync)$/]',
    message: '重命名改用 src/shared/fs-safe.js 的 renameWithRetry/renameWithRetrySync（Windows 共享冲突退避重试）；不得直接调用 fs.rename/fs.renameSync。',
  },
  {
    selector: 'CallExpression[callee.object.object.name="fs"][callee.object.property.name="promises"][callee.property.name="rename"]',
    message: '重命名改用 src/shared/fs-safe.js 的 renameWithRetry（Windows 共享冲突退避重试）；不得直接调用 fs.promises.rename。',
  },
  {
    selector: 'CallExpression[callee.object.name=/^(fsPromises|fsp)$/][callee.property.name=/^(rename|renameSync)$/]',
    message: '重命名改用 src/shared/fs-safe.js 的 renameWithRetry/renameWithRetrySync（Windows 共享冲突退避重试）；不得直接调用 fsPromises/fsp.rename。',
  },
];

// Raw mkdtemp in scripts and main/launcher runtime must go through
// src/shared/fs-safe.js (withOwnedTempDir or createUniqueDir).
const RESTRICTED_MKDTEMP = [
  {
    selector: 'CallExpression[callee.name=/^(mkdtemp|mkdtempSync)$/], CallExpression[callee.property.name=/^(mkdtemp|mkdtempSync)$/]',
    message: '临时目录改用 src/shared/fs-safe.js 的 withOwnedTempDir（finally 自动回收）或 createUniqueDir（跨作用域显式接管清理）；确需特殊回收方式时用 eslint-disable-next-line 并在 -- 后写明理由。',
  },
];

export default [
  {
    ignores: [
      '**/node_modules/**', // 第三方依赖
      '**/dist/**', // 构建输出
      '**/*.bundle.js', // esbuild 打包产物（src/main/preview-guest-preload、mobile/web/chisacode/daemon-client）
      '**/*.min.js', // 压缩产物
      '**/.*/**', // 点目录（.devin/.cursor/.github/.git 等）不在检查范围
      // 范围外目录：检查范围见 CHECKED_FILES
      'components/**',
      'prototypes/**',
      'tests/**',
      'docs/**',
      'build/**',
      'assets/**',
      'work/**',
      'mobile/android/**', // React Native 工程（本期范围外）
      'mobile/prototype/**', // 原型稿（本期范围外）
      'mobile/*.js', // React Native 入口（含 JSX，本期范围外；mobile/web 仍检查）
      // 上游 vendor（不检查）
      'vendor/deepseek-harness/**',
      'vendor/chisacode-remote/**',
      'vendor/dsh-usage-panel/**',
      'vendor/dsh-im/**',
      'vendor/dsh-pad/**',
      'vendor/open-intelligent-ui/**',
      'vendor/dshmarket/**',
      // 自有插件只检查 lib/ 源码（ignores 不能在已忽略目录内重新包含子目录，故逐个列出范围外部分）
      'vendor/dsh-whale/client/**', // 页面侧注入脚本（本期范围外）
      'vendor/dsh-whale/presets/**', // 数据资源
      'vendor/dsh-whale/stickers/**', // 数据资源
      'vendor/dsh-project/client/**', // 页面侧注入脚本（本期范围外）
      'vendor/dsh-project/tests/**', // 插件测试（本期范围外）
      'vendor/dsh-deepseek-tools/client/**', // 页面侧注入脚本（本期范围外）
      'vendor/dsh-deepseek-tools/tests/**', // 插件测试（本期范围外）
      'vendor/dsh-remote/lib/client.js', // 打包产物（esbuild，源码在 plugin-src/client）
      'vendor/dsh-cloud/client/client.js', // 打包产物（esbuild，源码在 vendor/dsh-cloud/client-src）
      'dsh-acp/client/client.js', // 打包产物（esbuild，源码在 dsh-acp/client-src）
      'dsh-acp/lib/vendor/**', // 打包产物（tools/runtime-build 输出）
      // 范围内的打包 / 第三方产物
      'src/whale-ui/**', // TS 项目，由 tsc 负责
      'src/renderer/whale-ui/**', // 同上（任务约定路径）
      'src/renderer/openui/**', // gitignore 生成产物
      'mobile/web/whale-ui/**', // 同上
      'src/renderer/welcome/welcome.js', // 打包产物（React production bundle）
      'src/renderer/pet-live2d/anime4k.js', // 第三方 UMD bundle（anime4k.LICENSE）
      'src/renderer/pet-live2d/ort/**', // 第三方产物（ONNX Runtime wasm 加载器）
    ],
  },
  {
    files: CHECKED_FILES,
    plugins: { whaleisle },
    languageOptions: { ecmaVersion: 'latest' },
    rules: {
      ...js.configs.recommended.rules,
      'no-unused-vars': ['error', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrorsIgnorePattern: '^_',
        ignoreRestSiblings: true,
      }],
      'whaleisle/no-empty-promise-catch': 'error',
      'whaleisle/open-external-http': 'error',
      'whaleisle/no-secret-compare': 'error',
      'whaleisle/no-request-body-accumulate': 'error',
      'whaleisle/temp-marker-issue': 'error',
      'no-restricted-syntax': ['error', ...RESTRICTED_SYNTAX_BASE],
    },
  },
  {
    files: NODE_CJS_FILES,
    languageOptions: {
      sourceType: 'commonjs',
      globals: globals.node,
    },
  },
  {
    files: NODE_ESM_FILES,
    languageOptions: {
      sourceType: 'module',
      globals: globals.node,
    },
  },
  {
    files: BROWSER_SCRIPT_FILES,
    languageOptions: {
      sourceType: 'script',
      globals: globals.browser,
    },
  },
  {
    files: BROWSER_MODULE_FILES,
    languageOptions: {
      sourceType: 'module',
      globals: globals.browser,
    },
  },
  // Renderer unit tests run under Node CommonJS while exercising DOM fixtures.
  {
    files: ['src/renderer/**/*.test.js'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: { ...globals.node, ...globals.browser },
    },
  },
  // Mobile web unit tests run under Node ESM while exercising browser APIs.
  {
    files: ['mobile/web/**/*.test.{js,mjs}'],
    languageOptions: {
      globals: { ...globals.node, ...globals.browser },
    },
  },
  // Injected scripts in src/main execute in the target browser page context.
  {
    files: [
      'src/main/harness-chrome-inject.js',
      'src/main/star-prompt-inject.js',
    ],
    languageOptions: {
      sourceType: 'script',
      globals: globals.browser,
    },
  },
  // Preloads, dual-runtime shared helpers, and browser-evaluated QA scripts
  // access both Node and DOM globals.
  {
    files: [
      'src/preload/**/*.js',
      'src/main/preview-guest-preload.js',
      'src/main/preview-pip-preload.js',
      'src/main/desktop-tabs-geometry-guard.js',
      'src/main/preview-pick-helpers.js',
      'src/main/smoke/welcome-presentation.js',
      'src/shared/dom.js',
      'src/shared/focus.js',
      'src/shared/launcher-recovery.js',
      'src/shared/live-announcer.js',
      'src/shared/release-notes.js',
      'src/shared/shell-i18n.js',
      'src/shared/status-indicator.js',
      'scripts/c-acceptance/*.mjs',
      'scripts/run-whale-big-fish-qa.mjs',
      'scripts/whale-ui-contrast/audit-page.cjs',
      'tools/desktop-qa/**/*.js',
      'tools/**/*.mjs',
    ],
    languageOptions: {
      globals: { ...globals.node, ...globals.browser },
    },
  },
  // Browser-evaluated QA helpers injected into Electron webContents.
  {
    files: ['tools/desktop-qa/**/*.js'],
    languageOptions: {
      globals: {
        composerModelTrigger: 'readonly',
        dshComposerInput: 'readonly',
        dshComposerReady: 'readonly',
        dshComposerSend: 'readonly',
        dshComposerText: 'readonly',
        dshDialog: 'readonly',
        dshFind: 'readonly',
        dshLabel: 'readonly',
        dshShown: 'readonly',
      },
    },
  },
  // Classic renderer scripts that conditionally export via module.exports / require for Node tests.
  {
    files: [
      'src/renderer/boot-recovery.js',
      'src/renderer/feedback.js',
      'src/renderer/file-preview.js',
      'src/renderer/ipc-resilience.js',
      'src/renderer/pet-dialogue.js',
      'src/renderer/pet-wander.js',
      'src/renderer/update-center-model.js',
      'src/renderer/update-center.js',
      'src/renderer/window-controls.js',
    ],
    languageOptions: {
      globals: {
        module: 'readonly',
        require: 'readonly',
      },
    },
  },
  // Classic multi-script launcher HTML page: explicit cross-script globals.
  {
    files: ['src/renderer/launcher*.js'],
    ignores: ['**/*.test.js'],
    languageOptions: {
      globals: {
        $: 'readonly',
        ERROR_LABELS: 'readonly',
        IMPORT_CATS: 'readonly',
        activateTab: 'readonly',
        adoptUpdateCenter: 'readonly',
        appConfirm: 'readonly',
        appNotice: 'readonly',
        askPluginRecovery: 'readonly',
        attachmentsTouched: 'writable',
        badge: 'readonly',
        bindTablist: 'readonly',
        centerView: 'writable',
        checkUpdateNow: 'readonly',
        checkedValues: 'readonly',
        closeRoutePops: 'readonly',
        confirmClosed: 'writable',
        confirmResolve: 'writable',
        desktopActionBusy: 'readonly',
        desktopActionError: 'writable',
        desktopIsRunning: 'readonly',
        disableableSuspectNames: 'readonly',
        errText: 'readonly',
        extraSkillDirs: 'readonly',
        formatBytes: 'readonly',
        h: 'readonly',
        handoffToDesktop: 'readonly',
        hintUnlessShown: 'readonly',
        importBusy: 'writable',
        importCat: 'writable',
        importListRendered: 'writable',
        importProgressPanel: 'writable',
        importProgressText: 'readonly',
        importSourceHome: 'writable',
        installBusy: 'writable',
        installDelta: 'readonly',
        installPhaseText: 'readonly',
        installRuntime: 'readonly',
        installTag: 'readonly',
        isSlimImportBlocked: 'readonly',
        lastStatus: 'writable',
        lastUpdateCheck: 'writable',
        launcherButtonBusy: 'readonly',
        lt: 'readonly',
        module: 'readonly',
        mount: 'readonly',
        mountComponents: 'readonly',
        mountFeedbackSurfaces: 'readonly',
        openUpdateCenter: 'readonly',
        pageShell: 'readonly',
        paintProgress: 'readonly',
        pickDownloadRoute: 'readonly',
        progressPanels: 'readonly',
        refreshImport: 'readonly',
        refreshPlugins: 'readonly',
        refreshReleases: 'readonly',
        refreshStatus: 'readonly',
        renderCenterNotice: 'readonly',
        renderHomeRecovery: 'readonly',
        renderHomeStatus: 'readonly',
        renderInstallCard: 'readonly',
        renderRouteControls: 'readonly',
        renderRouteOptions: 'readonly',
        renderUpdateCheck: 'readonly',
        renderVersionsHead: 'readonly',
        reportUpdateNotice: 'readonly',
        require: 'readonly',
        routeLabel: 'readonly',
        runDesktopAction: 'readonly',
        scanOptions: 'readonly',
        selectedRoute: 'readonly',
        sessionGroupKey: 'readonly',
        setGroupChecked: 'readonly',
        setHint: 'readonly',
        setImportPreset: 'readonly',
        setRoutePop: 'readonly',
        setSessionGroupExpanded: 'readonly',
        settleConfirm: 'readonly',
        showImportCat: 'readonly',
        showTab: 'readonly',
        showUpdateFailure: 'readonly',
        summarizeImport: 'readonly',
        syncImportSlimState: 'readonly',
        syncImportSummary: 'readonly',
        syncLauncherDisabledSubtrees: 'readonly',
        syncLauncherState: 'readonly',
        syncSessionClusters: 'readonly',
        syncSettingsControls: 'readonly',
        syncUpdateNoticeVisibility: 'readonly',
        uninstallErrorHint: 'readonly',
        updateBusy: 'writable',
        updateCenterApi: 'readonly',
        updateCheckNotice: 'readonly',
        updateNoticeAvailable: 'writable',
        updateNoticePanel: 'writable',
        updateNoticeVersion: 'writable',
      },
    },
    rules: {
      'no-redeclare': ['error', { builtinGlobals: false }],
      'no-unused-vars': ['error', {
        vars: 'local',
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrorsIgnorePattern: '^_',
      }],
    },
  },
  // Classic multi-script pet-live2d HTML page: explicit cross-script globals.
  {
    files: ['src/renderer/pet-live2d*.js'],
    ignores: ['**/*.test.js'],
    languageOptions: {
      globals: {
        Anime4KJS: 'readonly',
        CHARACTER_URL: 'readonly',
        CROP: 'writable',
        DRAG_THRESHOLD: 'readonly',
        EXIT_HYSTERESIS: 'readonly',
        FRAME: 'writable',
        GRAB_FRAC: 'readonly',
        HOVER_PADDING: 'readonly',
        IDLE_TOPICS: 'writable',
        LINES: 'writable',
        MODEL_URL: 'readonly',
        PANEL_CHIP_GAP: 'readonly',
        PANEL_CHIP_H: 'readonly',
        PANEL_CHIP_W: 'readonly',
        PANEL_FEED_H: 'readonly',
        PANEL_FEED_TOP: 'readonly',
        PANEL_GRID_TOP: 'readonly',
        PANEL_HEAD_H: 'readonly',
        PANEL_PAD: 'readonly',
        PANEL_ROWS: 'readonly',
        PERSONA_BIAS: 'readonly',
        PetDialogue: 'readonly',
        PetPhysics: 'readonly',
        PetWander: 'readonly',
        RIG_FEET: 'readonly',
        RIG_GRAB: 'readonly',
        STILL_ANCHOR: 'readonly',
        STILL_FADE: 'readonly',
        TAP_KINDS: 'readonly',
        TAP_REACTION_MS: 'readonly',
        __setPerfOverrides: 'readonly',
        action: 'writable',
        activityPair: 'readonly',
        allocOutput: 'readonly',
        applyLiveState: 'readonly',
        applySettings: 'readonly',
        bindChatDom: 'readonly',
        blitBubble: 'readonly',
        blitPanel: 'readonly',
        blitRig: 'readonly',
        bubble: 'writable',
        bubbleCloseRect: 'writable',
        bubbleHoldUntil: 'writable',
        bubbleQueue: 'writable',
        bubbleStyle: 'readonly',
        canvas: 'readonly',
        care: 'readonly',
        celebrateLevelUp: 'readonly',
        charRect: 'writable',
        charRectFrames: 'writable',
        chatAppend: 'readonly',
        chatAppendImage: 'readonly',
        chatBusy: 'writable',
        chatClosePicker: 'readonly',
        chatDom: 'readonly',
        chatEl: 'readonly',
        chatFeedbackEl: 'readonly',
        chatFeedbackRect: 'writable',
        chatFlatModels: 'writable',
        chatFocusWindow: 'readonly',
        chatGroups: 'writable',
        chatLog: 'readonly',
        chatOpen: 'writable',
        chatPart: 'readonly',
        chatPickPending: 'writable',
        chatPickerEl: 'readonly',
        chatPickerOpen: 'writable',
        chatPickerRect: 'writable',
        chatPollTimer: 'writable',
        chatRect: 'writable',
        chatRenderEfforts: 'readonly',
        chatRenderEmpty: 'readonly',
        chatRenderHistory: 'readonly',
        chatRenderModels: 'readonly',
        chatSelKey: 'writable',
        chatServerSeq: 'writable',
        chatSetBusy: 'readonly',
        chatShared: 'writable',
        chatShowPicker: 'readonly',
        chatStartPoll: 'readonly',
        chatStopPoll: 'readonly',
        chatSyncPickTitle: 'readonly',
        chatTogglePicker: 'readonly',
        clamp01: 'readonly',
        clampDrawPos: 'readonly',
        clearStill: 'readonly',
        clickBlip: 'readonly',
        closeChatFeedback: 'readonly',
        closeHover: 'writable',
        closePanel: 'readonly',
        closeVisible: 'writable',
        come: 'writable',
        createSession: 'readonly',
        ctx2d: 'writable',
        dequeueBubble: 'readonly',
        dialogueStore: 'writable',
        dispatchPanelCell: 'readonly',
        displayRects: 'writable',
        downClient: 'writable',
        dragMoved: 'writable',
        dragTrail: 'writable',
        dragging: 'writable',
        drawBowl: 'readonly',
        drawBubble: 'readonly',
        drawLive: 'readonly',
        drawParticles: 'readonly',
        drawPos: 'writable',
        drawRig: 'readonly',
        drawStill: 'readonly',
        drawToken: 'readonly',
        dropAmbientBubbles: 'readonly',
        dshState: 'writable',
        exitInteractiveTimer: 'writable',
        facing: 'writable',
        feed: 'writable',
        feedButtonHit: 'readonly',
        frameIsSr: 'writable',
        fx: 'readonly',
        gpuPixels: 'writable',
        grabOffset: 'writable',
        growth: 'writable',
        h: 'readonly',
        holdBubbles: 'readonly',
        homeRect: 'writable',
        idle: 'readonly',
        imageTensor: 'writable',
        inferBusy: 'writable',
        inferenceGapMs: 'readonly',
        initGpuPixels: 'readonly',
        initSr: 'readonly',
        interactive: 'writable',
        landFromPhys: 'readonly',
        landT: 'writable',
        lastBubbleRect: 'writable',
        lastFeedRect: 'writable',
        lastFullClear: 'writable',
        lastPaintRect: 'writable',
        lastPanelRect: 'writable',
        lastParticleRect: 'writable',
        lastRigRect: 'writable',
        liveFx: 'readonly',
        loadImageTensor: 'readonly',
        loadRig: 'readonly',
        loadStill: 'readonly',
        lookBusyUntil: 'writable',
        maybePresent: 'readonly',
        mountNodes: 'readonly',
        needsFullClear: 'writable',
        onCursorMove: 'readonly',
        ort: 'readonly',
        outCanvas: 'writable',
        overPet: 'readonly',
        overlayOrigin: 'writable',
        paintRequested: 'writable',
        painted: 'writable',
        panel: 'writable',
        panelCache: 'readonly',
        panelCacheKey: 'readonly',
        panelCellAt: 'readonly',
        panelCloseHit: 'readonly',
        panelCloseRect: 'readonly',
        panelTrace: 'readonly',
        particles: 'readonly',
        patTrack: 'readonly',
        pendingLevelUp: 'writable',
        petBodyBounds: 'readonly',
        petH: 'readonly',
        petLifetime: 'readonly',
        petPerf: 'readonly',
        petShell: 'readonly',
        petW: 'readonly',
        physLastT: 'writable',
        physPoint: 'writable',
        physVel: 'writable',
        playStill: 'readonly',
        pointer: 'readonly',
        pose: 'readonly',
        poseGpuBuffer: 'writable',
        poseTensor: 'writable',
        powerSaving: 'readonly',
        presentCeilingMs: 'readonly',
        pushBubble: 'readonly',
        relocatePoll: 'writable',
        renderFrame: 'readonly',
        renderLoopActive: 'writable',
        reportRoam: 'readonly',
        reportSurfaceRegions: 'readonly',
        requestFrame: 'readonly',
        resizeCanvas: 'readonly',
        resolveLoopCadence: 'readonly',
        rig: 'readonly',
        rigDirtyRect: 'readonly',
        rigScale: 'readonly',
        rigStateSignature: 'readonly',
        rigStateT0: 'writable',
        rigSwing: 'writable',
        rigSwingV: 'writable',
        rigT: 'writable',
        rng: 'readonly',
        runAction: 'readonly',
        say: 'writable',
        scheduleWander: 'readonly',
        session: 'writable',
        sessionOnGpu: 'writable',
        setInteractive: 'readonly',
        setStill: 'readonly',
        settings: 'writable',
        sleepEnter: 'readonly',
        sleeping: 'writable',
        smooth: 'readonly',
        spawn: 'readonly',
        srEnabledOverride: 'writable',
        srOut: 'writable',
        srReady: 'writable',
        startRelocatePoll: 'readonly',
        stats: 'writable',
        stepPose: 'readonly',
        stillAnimatingNow: 'writable',
        stillCtl: 'readonly',
        stillDrawRect: 'readonly',
        stillEpoch: 'writable',
        stills: 'readonly',
        surfaceRegionKey: 'writable',
        syncChatPos: 'readonly',
        tapTimes: 'writable',
        throwT: 'writable',
        thrown: 'writable',
        tickPhysics: 'readonly',
        tickStill: 'readonly',
        toggleChat: 'readonly',
        togglePanel: 'readonly',
        wake: 'readonly',
        wakeLoopFn: 'writable',
        wander: 'readonly',
        wanderSuppressed: 'readonly',
        windowOccluded: 'writable',
        wireDialogue: 'readonly',
      },
    },
    rules: {
      'no-redeclare': ['error', { builtinGlobals: false }],
      'no-unused-vars': ['error', {
        vars: 'local',
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrorsIgnorePattern: '^_',
      }],
    },
  },
  // openExternalHttp is the single audited wrapper around shell.openExternal.
  {
    files: ['src/main/open-external.js'],
    plugins: { whaleisle },
    rules: { 'whaleisle/open-external-http': 'off' },
  },
  // The shared tree-stop primitive is the one place allowed to signal -pid
  // and run taskkill /T; every caller goes through killProcessTree.
  {
    files: ['src/shared/process-tree.js'],
    rules: { 'no-restricted-syntax': 'off' },
  },
  // The shared request-body primitive is the one place allowed to accumulate
  // req 'data' chunks; every caller goes through readBodyLimited.
  // Standalone bundled plugin dsh-acp ships independently and implements its own
  // bounded request-body reader with oversize drain in lib/http-transport.js.
  {
    files: ['src/shared/secret.js', 'dsh-acp/lib/http-transport.js'],
    rules: { 'whaleisle/no-request-body-accumulate': 'off' },
  },
  {
    files: [['src/main/**/*.{js,mjs,cjs}', '!src/main/**/*.test.{js,mjs,cjs}', '!src/renderer/**/*.child.cjs']],
    plugins: { whaleisle },
    rules: { 'whaleisle/ipc-handler-reads-event': 'error' },
  },
  // All main-process channels mount through ipc-register (#434): direct
  // ipcMain registration is allowed only inside the wrapper itself. Test
  // files keep their fake ipcMain objects outside the gate.
  {
    files: CHECKED_FILES,
    ignores: ['src/main/ipc-register.js', '**/*.test.{js,mjs,cjs}', 'src/renderer/**/*.child.cjs'],
    plugins: { whaleisle },
    rules: { 'whaleisle/ipc-via-register': 'error' },
  },
  // #436: every channel literal a registration or preload IPC call carries must
  // be declared in src/shared/ipc-contract.js — channel tables (IPC constants
  // passed by reference) stay test-checked, literals are lint-checked.
  {
    files: [
      'src/main/**/*.{js,mjs,cjs}',
      'src/launcher/**/*.{js,mjs,cjs}',
      'src/main-launcher/**/*.{js,mjs,cjs}',
      'src/preload/**/*.{js,mjs,cjs}',
    ],
    ignores: ['**/*.test.{js,mjs,cjs}', 'src/shared/ipc-contract.js'],
    plugins: { whaleisle },
    rules: { 'whaleisle/ipc-channel-contract': 'error' },
  },
  // Unauthorized sender rejections must reuse unauthorizedError() from
  // src/main/ipc-register.js instead of hand-rolling ERR_DSH_IPC_SENDER objects.
  {
    files: CHECKED_FILES,
    ignores: [
      'src/main/ipc-register.js',
      'src/main/ipc-authorization.js',
      '**/*.test.{js,mjs,cjs}',
      'src/renderer/**/*.child.cjs',
    ],
    plugins: { whaleisle },
    rules: { 'whaleisle/no-manual-ipc-sender-error': 'error' },
  },
  // Contract invoke rows must declare errorMode and must not use pass-through validators.
  {
    files: ['src/shared/ipc-contract.js', 'src/shared/ipc-validators.js'],
    plugins: { whaleisle },
    rules: { 'whaleisle/no-passthrough-ipc-validator': 'error' },
  },
  {
    files: [
      'src/renderer/**/*.{js,mjs,cjs}',
      'src/launcher/**/*.{js,mjs,cjs}',
      'mobile/web/**/*.{js,mjs}',
      'src/main/*inject*.{js,mjs,cjs}',
      'src/main/preview-*.{js,mjs,cjs}',
    ],
    plugins: { whaleisle },
    rules: { 'whaleisle/no-raw-html': 'error' },
  },
  // UI surfaces must use in-app Modal / #app-confirm instead of blocking native dialogs.
  {
    files: [
      'src/renderer/**/*.{js,mjs,cjs}',
      'src/launcher/**/*.{js,mjs,cjs}',
      'mobile/web/**/*.{js,mjs}',
      'vendor/dsh-remote/plugin-src/client/**/*.{js,mjs}',
      'vendor/dsh-cloud/client-src/**/*.{js,mjs}',
      'dsh-acp/client-src/**/*.{js,mjs}',
    ],
    ignores: ['**/*.test.{js,mjs,cjs}', '**/*.child.cjs', '**/*.fixture.*', '**/*-test-kit.cjs'],
    plugins: { whaleisle },
    rules: { 'whaleisle/no-window-confirm': 'error' },
  },
  // Desktop host/launcher/preload/shared runtime must never read or mutate process.env.DSH_HOME.
  {
    files: [
      'src/main/**/*.{js,mjs,cjs}',
      'src/launcher/**/*.{js,mjs,cjs}',
      'src/main-launcher/**/*.{js,mjs,cjs}',
      'src/host/**/*.{js,mjs,cjs}',
      'src/preload/**/*.{js,mjs,cjs}',
      'src/shared/**/*.{js,mjs,cjs}',
    ],
    ignores: ['**/*.test.{js,mjs,cjs}', 'src/main/smoke/**'],
    plugins: { whaleisle },
    rules: { 'whaleisle/no-process-env-dsh-home': 'error' },
  },
  // scripts and desktop runtime non-test code must not hand-roll mkdtemp dirs.
  {
    files: [
      'scripts/**/*.{js,mjs,cjs}',
      'src/main/**/*.{js,mjs,cjs}',
      'src/launcher/**/*.{js,mjs,cjs}',
      'src/main-launcher/**/*.{js,mjs,cjs}',
      'src/host/**/*.{js,mjs,cjs}',
    ],
    ignores: ['**/*.test.{js,mjs,cjs}', '**/*.child.cjs', '**/*.fixture.*', '**/*-test-kit.cjs'],
    rules: { 'no-restricted-syntax': ['error', ...RESTRICTED_SYNTAX_BASE, ...RESTRICTED_MKDTEMP] },
  },
  // Runtime fs-safe write + rename gate: all non-test src/main, src/launcher,
  // and src/shared files must route direct writes and renames through
  // src/shared/fs-safe.js (atomicWriteFile*/renameWithRetry*), except the
  // audited primitives themselves and smoke harnesses.
  {
    files: [
      'src/main/**/*.{js,mjs,cjs}',
      'src/launcher/**/*.{js,mjs,cjs}',
    ],
    ignores: [
      '**/*.test.{js,mjs,cjs}',
      '**/*.child.cjs',
      '**/*.fixture.*',
      '**/*-test-kit.cjs',
      'src/main/smoke/**',
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...RESTRICTED_SYNTAX_BASE,
        ...RESTRICTED_MKDTEMP,
        ...RESTRICTED_FS_WRITE,
        ...RESTRICTED_FS_RENAME,
      ],
    },
  },
  {
    files: ['src/shared/**/*.{js,mjs,cjs}'],
    ignores: [
      '**/*.test.{js,mjs,cjs}',
      'src/shared/fs-safe.js',
      'src/shared/file-lock.js',
      'src/shared/process-tree.js',
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...RESTRICTED_SYNTAX_BASE,
        ...RESTRICTED_FS_WRITE,
        ...RESTRICTED_FS_RENAME,
      ],
    },
  },
  // fs-safe (#432): deletion in update-center, workspace-fs, usage-panel-preset,
  // and config must not throw or bypass safeRemoveSync; every call goes through fs-safe.js.
  {
    files: [
      'src/main/update-center/**/*.{js,cjs}',
      'src/main/workspace-fs.js',
      'src/main/usage-panel-preset.js',
      'src/main/config.js',
    ],
    ignores: ['**/*.test.{js,mjs,cjs}'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...RESTRICTED_SYNTAX_BASE,
        ...RESTRICTED_MKDTEMP,
        ...RESTRICTED_FS_REMOVE,
        ...RESTRICTED_FS_WRITE,
        ...RESTRICTED_FS_RENAME,
      ],
    },
  },
  // #443: production ownership only. Existing over-budget files/functions
  // retain explicit ceilings in structure-baseline.json; new ones get 800/20.
  {
    files: CHECKED_FILES,
    ignores: ['**/*.test.{js,mjs,cjs}', '**/*.child.cjs', '**/*.fixture.*', '**/*-test-kit.cjs'],
    rules: {
      'whaleisle/max-lines': 'error',
      'whaleisle/complexity': 'error',
    },
  },
  // Main-process lstatSync calls must never swallow EACCES/EPERM via parameterless catch.
  {
    files: ['src/main/**/*.{js,mjs,cjs}'],
    ignores: ['**/*.test.{js,mjs,cjs}', 'src/main/smoke/**'],
    plugins: { whaleisle },
    rules: { 'whaleisle/no-silent-lstat-catch': 'error' },
  },
  // Negative tests must match concrete error semantics, never the bare Error constructor.
  {
    files: [
      'src/**/*.test.{js,mjs,cjs}',
      'scripts/**/*.test.{js,mjs,cjs}',
      'mobile/web/**/*.test.{js,mjs,cjs}',
      'tools/desktop-qa/**/*.test.{js,mjs,cjs}',
    ],
    plugins: { whaleisle },
    rules: { 'whaleisle/no-bare-error-assert': 'error' },
  },
  // State-machine and fuzz tests must build command sequences via commandSequence
  // so minCommands is enforced and unknown fast-check options throw immediately.
  {
    files: ['src/**/*.{property,fuzz}.test.{js,mjs,cjs}'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...RESTRICTED_SYNTAX_BASE,
        {
          selector: 'CallExpression[callee.object.name="fc"][callee.property.name="commands"]',
          message: '请改用 scripts/lib/fuzz.cjs 的 commandSequence（禁止直接调用 fc.commands，避免静默忽略未知选项或生成空序列）。',
        },
      ],
    },
  },
  // Full-layer boundary policy with checked-in ratchet baseline
  // (scripts/layer-boundary-baseline.json). Isolates test/fixture/child scripts
  // (including renderer smoke child scripts) from production layer scope.
  {
    files: [
      'src/shared/**/*.{js,mjs,cjs}',
      'src/launcher/**/*.{js,mjs,cjs}',
      'src/main/**/*.{js,mjs,cjs}',
      'src/main-launcher/**/*.{js,mjs,cjs}',
      'src/preload/**/*.{js,mjs,cjs}',
      'src/renderer/**/*.{js,mjs,cjs}',
      'src/host/**/*.{js,mjs,cjs}',
      'mobile/web/**/*.{js,mjs,cjs}',
    ],
    ignores: [
      '**/*.test.{js,mjs,cjs}',
      '**/*.spec.{js,mjs,cjs}',
      '**/*.child.cjs',
      '**/*.fixture.*',
      '**/*-test-kit.cjs',
    ],
    plugins: { whaleisle },
    rules: {
      'whaleisle/layer-boundary': [
        'error',
        {
          layers: {
            'src/shared': ['src/shared'],
            'src/launcher': ['src/launcher', 'src/shared'],
            'src/main': ['src/main', 'src/shared', 'src/host'],
            'src/main-launcher': ['src/main-launcher', 'src/shared', 'src/launcher', 'src/main'],
            'src/preload': ['src/preload', 'src/shared'],
            'src/renderer': ['src/renderer', 'src/shared'],
            'src/host': ['src/host', 'src/shared'],
            'mobile/web': ['mobile/web', 'src/shared'],
          },
        },
      ],
    },
  },
  // Mobile web layer boundary & zero-cycle gate: enforce 4-layer hierarchy in
  // mobile/web/app/ and disallow circular ES module imports across mobile/web/.
  {
    files: ['mobile/web/**/*.{js,mjs}'],
    ignores: ['**/*.test.{js,mjs,cjs}'],
    plugins: { whaleisle },
    rules: { 'whaleisle/mobile-web-boundary': 'error' },
  },
  // Main-process circular-dependency guardrail: prevent new static require/import
  // cycles in src/main/**. Pre-existing out-of-scope cycles stay allowlisted.
  {
    files: ['src/main/**/*.{js,cjs}'],
    ignores: ['**/*.test.{js,mjs,cjs}', '**/*.bundle.js'],
    plugins: { whaleisle },
    rules: {
      'whaleisle/no-circular-deps': ['error', {
        rootDir: 'src/main',
        allowCycles: [
          ['src/main/update.js', 'src/main/update-updater.js'],
        ],
      }],
    },
  },
];
