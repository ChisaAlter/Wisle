'use strict';

// Shared zero-dependency i18n runtime for Wisle's desktop lifecycle windows
// (boot, update-center, launcher, magpie-shell) and shared helpers
// (window-controls, feedback). Works both as a classic browser <script>
// (publishing window.shellI18n / globalThis.shellI18n) and as a CommonJS
// module in main-process code and Node unit tests, mirroring src/shared/dom.js.

/**
 * @typedef {'zh' | 'en'} ShellLocale
 */

/**
 * @typedef {Object} ShellI18n
 * @property {readonly ShellLocale[]} SUPPORTED_LOCALES
 * @property {ShellLocale} DEFAULT_LOCALE
 * @property {Readonly<Record<ShellLocale, Readonly<Record<string, string>>>>} CATALOG
 * @property {(raw: unknown) => ShellLocale} normalizeLocale
 * @property {(locale: unknown) => string} htmlLangFor
 * @property {(options?: { search?: string, lang?: string, datasetLocale?: string }) => ShellLocale} resolveInitialLocale
 * @property {() => ShellLocale} getLocale
 * @property {(locale: unknown) => ShellLocale} setLocale
 * @property {(key: string, vars?: Record<string, unknown>, locale?: unknown) => string} t
 * @property {(root?: ParentNode | Document | null, locale?: unknown) => void} hydrate
 * @property {(listener: (locale: ShellLocale) => void) => () => void} subscribe
 * @property {(api?: Record<string, any> | null) => () => void} watchLocale
 */

const shellI18n = (() => {
  /** @type {readonly ShellLocale[]} */
  const SUPPORTED_LOCALES = Object.freeze(['zh', 'en']);
  /** @type {ShellLocale} */
  const DEFAULT_LOCALE = 'zh';

  /** @type {Record<string, readonly [string, string]>} */
  const ENTRIES = {
    // --- Window controls ---
    'wc.minimize': ['最小化', 'Minimize'],
    'wc.maximize': ['最大化', 'Maximize'],
    'wc.restore': ['还原', 'Restore'],
    'wc.close': ['关闭', 'Close'],

    // --- Shared feedback defaults ---
    'feedback.noticeTitle': ['提示', 'Notice'],
    'feedback.closeNotice': ['关闭提示', 'Close notice'],
    'feedback.progressTitle': ['操作进度', 'Operation progress'],
    'feedback.closeProgress': ['关闭进度提示', 'Close progress'],
    'feedback.viewPrefix': ['查看{label}', 'View {label}'],

    // --- Main process update notices & titles ---
    'main.update.windowTitle': ['更新', 'Updates'],
    'main.update.availableTitle': ['发现新版本', 'New version available'],
    'main.update.availableBody': ['新版本可用，回到窗口查看更新说明。', 'A new version is available. Return to the window to view release notes.'],
    'main.update.readyTitle': ['新版本已准备好', 'Update ready to install'],
    'main.update.readyBody': ['新版本已在后台下载完成，点击安装并重启。', 'The new version has finished downloading in the background. Click to install and restart.'],
    'main.update.noNotes': ['该版本未提供更新说明。', 'No release notes provided for this version.'],

    // --- Boot & boot recovery ---
    'boot.status.idle': ['待机', 'Idle'],
    'boot.status.starting': ['启动中', 'Starting'],
    'boot.status.ready': ['就绪', 'Ready'],
    'boot.status.stopping': ['正在停止', 'Stopping'],
    'boot.status.error': ['启动失败', 'Startup failed'],
    'boot.status.runtimeCrash': ['桌面端意外退出', 'Desktop exited unexpectedly'],
    'boot.status.startupError': ['桌面端启动失败', 'Desktop failed to start'],
    'boot.status.skipStarting': ['正在以官方组合启动', 'Starting with official bundle'],
    'boot.status.pluginFailed': ['插件加载失败', 'Plugin loading failed'],
    'boot.status.pluginLoading': ['正在加载插件', 'Loading plugins'],
    'boot.status.pluginLoadingCount': ['正在加载插件 {ready}/{total}', 'Loading plugins {ready}/{total}'],

    'boot.hint.ready': ['正在打开 Web UI。', 'Opening Web UI.'],
    'boot.hint.stopping': ['正在停止运行时。', 'Stopping runtime.'],
    'boot.hint.error': ['可立即重启，或根据日志调整配置。', 'Restart now or review logs to adjust settings.'],
    'boot.hint.runtimeCrash': ['桌面端已返回恢复页面，失效的 Web UI 和手机 Remote 已停止使用旧进程。', 'Returned to recovery screen. The previous Web UI and mobile Remote have disconnected from the exited process.'],
    'boot.hint.skipStarting': ['第三方插件导致上次启动失败，已暂时跳过', 'Third-party plugins caused the last startup failure and have been temporarily skipped'],
    'boot.hint.pluginFailed': ['运行时已就绪，但客户端插件未能完成装载。', 'Runtime is ready, but client plugins failed to load.'],
    'boot.hint.pluginLoading': ['运行时已就绪，正在装载客户端插件。', 'Runtime is ready; loading client plugins.'],

    'boot.action.retry': ['重试', 'Retry'],
    'boot.action.restartNow': ['立即重启', 'Restart now'],
    'boot.action.cancelRestart': ['取消自动重启', 'Cancel auto-restart'],
    'boot.action.openLauncher': ['回启动器排查', 'Troubleshoot in Launcher'],
    'boot.action.saveLog': ['下载日志', 'Download log'],

    'boot.busy.restarting': ['重启中…', 'Restarting…'],
    'boot.busy.cancelling': ['取消中…', 'Cancelling…'],
    'boot.busy.opening': ['打开中…', 'Opening…'],
    'boot.busy.saving': ['保存中…', 'Saving…'],

    'boot.recovery.scheduled': ['{seconds} 秒后进行第 {attempt}/{maxAttempts} 次自动重启。', 'Auto-restart {attempt}/{maxAttempts} in {seconds}s.'],
    'boot.recovery.restarting': ['正在进行第 {attempt}/{maxAttempts} 次自动重启。', 'Running auto-restart {attempt}/{maxAttempts}.'],
    'boot.recovery.monitoring': ['第 {attempt}/{maxAttempts} 次自动重启已完成，正在确认运行稳定。', 'Auto-restart {attempt}/{maxAttempts} completed; verifying stability.'],
    'boot.recovery.exhausted': ['已完成 {attempt} 次自动重启，仍未稳定运行。自动恢复已停止。', 'Completed {attempt} auto-restarts without stabilizing. Auto-recovery stopped.'],
    'boot.recovery.disabled': ['自动恢复已在设置中关闭。', 'Auto-recovery is disabled in settings.'],
    'boot.recovery.cancelled': ['本轮自动恢复已取消。', 'Auto-recovery cancelled for this session.'],

    'boot.failure.enoent': ['桌面运行时文件缺失，请重新安装桌面端。', 'Desktop runtime files are missing. Please reinstall Wisle.'],
    'boot.failure.eaddrinuse': ['启动所需端口被其他程序占用，请关闭占用程序后重试。', 'Required port is already in use. Close the conflicting app and retry.'],
    'boot.failure.eacces': ['没有权限访问所需资源，请检查安全软件拦截或重新安装。', 'Permission denied accessing required resources. Check security software or reinstall.'],
    'boot.failure.exited': ['桌面运行时进程已退出，可重试或回启动器排查。', 'Desktop runtime process exited. Retry or troubleshoot in the Launcher.'],
    'boot.failure.detailsSuffix': ['{text}（详情见下方日志）', '{text} (see logs below)'],
    'boot.failure.generic': ['启动失败，请下载日志后回启动器排查。', 'Startup failed. Download logs and troubleshoot in the Launcher.'],
    'boot.failure.detailsTitle': ['启动详情', 'Startup details'],

    'boot.ticker.viewAllTitle': ['查看全部日志', 'View full log'],
    'boot.ticker.allLogs': ['全部日志', 'All logs'],
    'boot.drawer.title': ['启动日志', 'Startup Log'],
    'boot.drawer.close': ['关闭', 'Close'],
    'boot.drawer.allLogsLabel': ['全部启动日志', 'All startup logs'],
    'boot.drawer.lineCount': ['{count} 行', '{count} lines'],

    'boot.error.bridgeUnavailable': ['桌面壳接口不可用', 'Desktop shell bridge is unavailable'],
    'boot.error.restartRejected': ['重启请求被拒绝，请重试', 'Restart request was rejected; please retry'],
    'boot.error.cancelFailed': ['取消失败：{message}', 'Failed to cancel: {message}'],
    'boot.error.openLauncherFailed': ['打开启动器失败：{message}', 'Failed to open Launcher: {message}'],
    'boot.error.saveLogFailed': ['保存日志失败：{message}', 'Failed to save log: {message}'],
    'boot.error.unknown': ['未知错误', 'Unknown error'],
    'boot.notice.logSaved': ['日志已保存：{path}', 'Log saved: {path}'],

    // --- Update Center ---
    'updateCenter.docTitle': ['更新', 'Updates'],
    'updateCenter.title': ['软件更新', 'Software Updates'],
    'updateCenter.close': ['关闭', 'Close'],
    'updateCenter.notesLangLabel': ['更新说明语言', 'Release notes language'],
    'updateCenter.notesRegionLabel': ['更新说明', 'Release notes'],
    'updateCenter.routeLabel': ['下载线路', 'Download route'],
    'updateCenter.proxyLabel': ['更新代理', 'Update proxy'],
    'updateCenter.proxyHint': ['留空跟随系统代理。用于更新与组件下载，只支持普通 HTTP 代理；修改后会重新检查更新。', 'Leave blank to follow system proxy. Supports HTTP proxies; changing this re-checks for updates.'],
    'updateCenter.autoDownloadLabel': ['有新版本时在后台自动下载', 'Auto-download updates in background'],
    'updateCenter.proxyInvalidTitle': ['代理设置无效', 'Invalid proxy setting'],
    'updateCenter.proxyInvalidFormat': ['代理设置无效：{message}', 'Invalid proxy setting: {message}'],

    'updateCenter.eta.seconds': ['剩余约 {value} 秒', '~{value}s left'],
    'updateCenter.eta.minutes': ['剩余约 {value} 分钟', '~{value}m left'],
    'updateCenter.eta.hoursMinutes': ['剩余约 {hours} 小时 {minutes} 分钟', '~{hours}h {minutes}m left'],
    'updateCenter.sizeLine': ['需下载 {size}', 'Download {size}'],
    'updateCenter.releasedAt': ['发布于 {date}', 'Released {date}'],
    'updateCenter.currentShort': ['当前 v{version}', 'Current v{version}'],
    'updateCenter.resumedFrom': ['从 {size} 处继续', 'Resumed from {size}'],
    'updateCenter.retrying': ['连接中断，正在重试（{attempt}/{maxAttempts}）', 'Connection interrupted, retrying ({attempt}/{maxAttempts})'],

    'updateCenter.headline.current': ['已是最新版本 v{version}', 'Up to date v{version}'],
    'updateCenter.headline.idle': ['当前版本 v{version}', 'Current version v{version}'],
    'updateCenter.headline.checking': ['正在检查更新…', 'Checking for updates…'],
    'updateCenter.headline.available': ['新版本 v{version}', 'New version v{version}'],
    'updateCenter.headline.downloading': ['正在下载 v{version}', 'Downloading v{version}'],
    'updateCenter.headline.paused': ['已暂停 v{version}', 'Paused v{version}'],
    'updateCenter.headline.verifying': ['正在校验 v{version}', 'Verifying v{version}'],
    'updateCenter.headline.ready': ['v{version} 已准备好', 'v{version} is ready'],
    'updateCenter.headline.installing': ['正在安装 v{version}', 'Installing v{version}'],

    'updateCenter.subline.checkedAt': ['上次检查 {time} · 线路 {route}', 'Last checked {time} · Route {route}'],
    'updateCenter.subline.checking': ['当前 v{version} · 线路 {route}', 'Current v{version} · Route {route}'],
    'updateCenter.subline.installing': ['安装程序启动后，Wisle 会自动退出并完成更新。', 'Wisle will quit automatically once the installer starts.'],

    'updateCenter.badge.ready': ['可以安装', 'Ready to install'],
    'updateCenter.progress.background': ['后台下载', 'Background download'],
    'updateCenter.progress.paused': ['已暂停', 'Paused'],
    'updateCenter.progress.stopped': ['已停止', 'Stopped'],
    'updateCenter.progress.verifying': ['正在核对安装包完整性（SHA512）…', 'Verifying package integrity (SHA512)…'],
    'updateCenter.progress.launchingInstaller': ['正在启动安装程序…', 'Launching installer…'],

    'updateCenter.action.check': ['检查更新', 'Check for updates'],
    'updateCenter.action.checking': ['正在检查…', 'Checking…'],
    'updateCenter.action.download': ['下载更新', 'Download update'],
    'updateCenter.action.downloadFullSize': ['完整下载（{size}）', 'Full download ({size})'],
    'updateCenter.action.downloadFull': ['完整下载', 'Full download'],
    'updateCenter.action.pause': ['暂停', 'Pause'],
    'updateCenter.action.cancelDownload': ['取消下载', 'Cancel download'],
    'updateCenter.action.resume': ['继续下载', 'Resume download'],
    'updateCenter.action.redownload': ['重新下载', 'Download again'],
    'updateCenter.action.redownloadFull': ['重新完整下载', 'Full download again'],
    'updateCenter.action.redownloadAndInstall': ['重新下载并安装', 'Download again and install'],
    'updateCenter.action.retryInstall': ['重试安装', 'Retry install'],
    'updateCenter.action.verifying': ['正在校验…', 'Verifying…'],
    'updateCenter.action.installNow': ['安装并重启', 'Install and restart'],
    'updateCenter.action.openDmg': ['打开安装映像', 'Open disk image'],
    'updateCenter.action.later': ['稍后', 'Later'],
    'updateCenter.action.installing': ['正在安装…', 'Installing…'],
    'updateCenter.action.retry': ['重试', 'Retry'],
    'updateCenter.action.switchRoute': ['改用 {route} 线路', 'Switch to {route}'],

    'updateCenter.error.check': ['检查更新失败', 'Update check failed'],
    'updateCenter.error.download': ['下载未完成', 'Download incomplete'],
    'updateCenter.error.install': ['安装没有启动', 'Installer did not start'],
    'updateCenter.error.setRoute': ['切换线路失败', 'Failed to switch route'],
    'updateCenter.error.setAutoDownload': ['更新自动下载设置失败', 'Failed to update auto-download setting'],
    'updateCenter.error.pause': ['暂停下载失败', 'Failed to pause download'],
    'updateCenter.error.cancel': ['取消下载失败', 'Failed to cancel download'],
    'updateCenter.error.generic': ['更新失败', 'Update failed'],
    'updateCenter.error.unknownReason': ['未知原因', 'Unknown reason'],
    'updateCenter.error.networkHint': ['。网络连接不稳定或该线路暂时无法访问。', '. Network connection is unstable or this route is temporarily unreachable.'],
    'updateCenter.error.format': ['{lead}：{message}{networkHint}', '{lead}: {message}{networkHint}'],
    'updateCenter.error.manualInstall': ['请在打开的安装映像中完成更新。', 'Complete the update in the opened disk image.'],

    // --- Magpie Shell ---
    'magpie.metaLabel': ['Magpie 实例信息', 'Magpie instance info'],
    'magpie.reload': ['重新加载 Magpie', 'Reload Magpie'],
    'magpie.ownership.external': ['本机实例', 'Local instance'],
    'magpie.ownership.managedShared': ['托管 · 共享配置', 'Managed · Shared config'],
    'magpie.ownership.managed': ['启动器托管', 'Launcher managed'],

    // --- Launcher static & core UI ---
    'launcher.nav.label': ['启动器分区', 'Launcher sections'],
    'launcher.nav.home': ['首页', 'Home'],
    'launcher.nav.components': ['组件', 'Components'],
    'launcher.nav.versions': ['版本', 'Versions'],
    'launcher.nav.import': ['导入', 'Import'],
    'launcher.nav.plugins': ['插件排查', 'Plugins'],
    'launcher.nav.settings': ['设置', 'Settings'],
    'launcher.rail.routeTitle': ['切换下载线路', 'Switch download route'],
    'launcher.rail.routeLabel': ['线路', 'Route'],
    'launcher.rail.routeListbox': ['下载线路', 'Download route'],
    'launcher.route.unselected': ['未选择', 'None'],
    'launcher.route.disabled': ['未启用', 'Disabled'],
    'launcher.route.unverified': ['（待验证）', ' (Unverified)'],

    'launcher.home.title': ['首页', 'Home'],
    'launcher.home.lede': ['桌面端与组件，一处管理。', 'Manage Wisle Desktop and components in one place.'],
    'launcher.home.manageVersions': ['版本管理', 'Versions'],
    'launcher.home.eyebrowDesktop': ['桌面应用', 'Desktop App'],
    'launcher.home.desktopTitle': ['Wisle 桌面端', 'Wisle Desktop'],
    'launcher.home.readingVersion': ['读取版本…', 'Reading version…'],
    'launcher.home.desktopDesc': ['在桌面端开始对话，管理模型与工作区。', 'Launch your local desktop workspace, models, and sessions.'],
    'launcher.home.readingStatus': ['正在读取状态…', 'Reading status…'],
    'launcher.home.startDesktop': ['启动桌面端', 'Start Desktop'],
    'launcher.home.stopDesktop': ['关闭桌面端', 'Stop Desktop'],
    'launcher.home.checkUpdate': ['检查更新', 'Check for Updates'],
    'launcher.home.runningNote': ['桌面端运行时，关闭启动器窗口不会停止桌面端。可从托盘重新打开启动器。', 'Closing the Launcher will not stop a running Desktop. Reopen it anytime from the system tray.'],
    'launcher.home.eyebrowUpdate': ['桌面端更新', 'Desktop Update'],
    'launcher.home.updateNow': ['立即更新', 'Update now'],
    'launcher.home.viewVersions': ['查看版本', 'View versions'],
    'launcher.home.installTitle': ['安装桌面端', 'Install Desktop'],
    'launcher.home.installLede': ['未检测到本机安装的桌面端。选择下载线路后安装。', 'No local Desktop installation detected. Select a download route to install.'],
    'launcher.home.installLedeSlim': ['未检测到本机安装的桌面端。选择下载线路后安装，安装完成后可在本窗口启动。', 'No local Desktop installation detected. Select a download route to install and launch from here.'],
    'launcher.home.installLedeSource': ['未检测到本机安装的正式版。可先下载安装（不影响当前源码运行），或直接启动源码版。', 'No release build installed locally. Download and install one, or start the source build directly.'],
    'launcher.home.downloadInstall': ['下载并安装桌面端', 'Download & Install Desktop'],
    'launcher.home.cancel': ['取消', 'Cancel'],
    'launcher.home.verifyNote': ['下载后校验文件完整性', 'File integrity is verified after download'],
    'launcher.home.installingTitle': ['正在安装桌面端', 'Installing Desktop'],
    'launcher.home.deltaBadge': ['增量包', 'Delta'],
    'launcher.home.myComponents': ['我的组件', 'My Components'],
    'launcher.home.myComponentsDesc': ['按需开启，扩展 Wisle 的能力。', 'Enable optional components to extend Wisle.'],
    'launcher.home.manageComponents': ['管理组件', 'Manage Components'],
    'launcher.home.pluginFailTitle': ['插件加载失败', 'Plugin Loading Failed'],
    'launcher.home.disableAndStart': ['禁用并启动 Wisle', 'Disable & Start Wisle'],
    'launcher.home.viewPlugins': ['查看插件排查', 'Inspect Plugins'],
    'launcher.home.diagnosticsTitle': ['启动诊断', 'Startup Diagnostics'],
    'launcher.home.pluginRecovery': ['插件恢复', 'Plugin Recovery'],
    'launcher.home.skipUserPlugins': ['跳过用户插件启动', 'Start without user plugins'],
    'launcher.home.retryFullPlugins': ['恢复完整插件并启动', 'Restore all plugins & start'],
    'launcher.home.disableSuspects': ['禁用失败插件并启动', 'Disable failing plugins & start'],

    'launcher.state.ready': ['已就绪', 'Ready'],
    'launcher.state.starting': ['启动中', 'Starting'],
    'launcher.state.stopping': ['关闭中', 'Stopping'],
    'launcher.state.error': ['异常', 'Error'],
    'launcher.state.stopped': ['未运行', 'Stopped'],
    'launcher.state.runningExternal': ['运行中', 'Running'],

    'launcher.versions.title': ['版本', 'Versions'],
    'launcher.versions.currentRoute': ['当前线路', 'Current route'],
    'launcher.versions.needInstallTitle': ['需要先安装桌面端', 'Desktop installation required'],
    'launcher.versions.needInstallDesc': ['选择线路后可继续浏览版本列表并下载安装。', 'Choose a download route to browse releases and install.'],
    'launcher.versions.goHomeInstall': ['回到首页安装', 'Go to Home to install'],
    'launcher.versions.localVersion': ['本机版本', 'Installed Version'],
    'launcher.versions.runningVersion': ['当前运行', 'Currently Running'],
    'launcher.versions.upToDate': ['已是最新', 'Up to date'],
    'launcher.versions.processing': ['正在处理…', 'Processing…'],
    'launcher.versions.allVersions': ['全部版本', 'All Versions'],
    'launcher.versions.clickRowHint': [' · 点击版本行查看详情', ' · Click a version for details'],
    'launcher.versions.refreshList': ['刷新列表', 'Refresh'],
    'launcher.versions.uninstallApp': ['卸载本机应用', 'Uninstall Desktop'],
    'launcher.versions.openAppSettings': ['打开应用设置', 'Open App Settings'],
    'launcher.versions.sourceRun': ['源码运行', 'Source build'],
    'launcher.versions.notInstalled': ['未安装', 'Not installed'],
    'launcher.versions.unknownVersion': ['版本未知', 'Unknown version'],
    'launcher.versions.updateToVersion': ['更新到此版本', 'Update to this version'],
    'launcher.versions.fullDownload': ['完全下载', 'Full download'],
    'launcher.versions.switchToVersion': ['切换至此版本', 'Switch to this version'],
    'launcher.versions.deltaUpdate': ['增量更新', 'Delta update'],

    'launcher.import.title': ['导入', 'Import'],
    'launcher.import.needInstallDesc': ['导入写入桌面端 dsh-home；精简启动器仅预览扫描结果，安装完成后可前往完整桌面端执行导入。', 'Imports write into Desktop dsh-home; Slim Launcher only previews scan results—open the full Desktop app after installing to run the import.'],
    'launcher.import.lede': ['勾选要导入鲸屿的内容。来源文件保持不变，工作区文件不会复制。', 'Choose what to import into Wisle. Source files stay unchanged. Workspace files are not copied.'],
    'launcher.import.previewLede': ['这里只预览可导入的内容，请在完整桌面端选择并导入。', 'Preview only. Open the full desktop app to select and import items.'],
    'launcher.import.slimBannerTitle': ['精简启动器仅支持只读预览', 'Slim Launcher supports read-only preview only'],
    'launcher.import.slimBannerDesc': ['桌面端已安装。前往完整桌面端可直接勾选项目并安全执行导入。', 'Desktop is installed. Open the full Desktop app to select items and safely run the import.'],
    'launcher.import.openDesktopImport': ['打开完整桌面端执行导入', 'Open full Desktop to import'],
    'launcher.import.scopeSummary': ['将迁移：会话、附件、技能、插件、MCP 与个性化设置；工作区文件不迁移。', 'Migrates: sessions, attachments, skills, plugins, MCP, and personal settings. Workspace files are not migrated.'],
    'launcher.import.viewScopeDetail': ['查看完整迁移清单', 'View full migration list'],
    'launcher.import.scopeDetail': ['迁移项：会话、附件、技能、可重装插件、MCP、Web 或旧版设置中的提供方、默认模型、视觉模型与主题（只同步所选模型引用的密钥）、预设、全局指令。不迁移：工作区文件、完整配置目录、node_modules、storages/ 内部状态、旧 SQLite 会话库、OAuth 会话态与未被引用的凭据。', 'Included: sessions, attachments, skills, reinstallable plugins, MCP, Web or legacy provider, default model, vision and theme settings (only keys referenced by selected models are copied), presets, and global instructions. Excluded: workspace files, full profiles and node_modules, internal storages/, legacy SQLite session stores, OAuth session state, and unreferenced credentials.'],
    'launcher.import.pickSource': ['选择目录', 'Choose folder'],
    'launcher.import.pickSkill': ['添加技能目录', 'Add skill folder'],
    'launcher.import.rescan': ['重新扫描', 'Rescan'],
    'launcher.import.catsLabel': ['导入类别', 'Import categories'],
    'launcher.import.cat.sessions': ['会话', 'Sessions'],
    'launcher.import.cat.skills': ['技能', 'Skills'],
    'launcher.import.cat.plugins': ['插件', 'Plugins'],
    'launcher.import.cat.mcp': ['MCP', 'MCP'],
    'launcher.import.cat.settings': ['设置', 'Settings'],
    'launcher.import.cat.presets': ['预设', 'Presets'],
    'launcher.import.groupByDir': ['按目录分组', 'Grouped by folder'],
    'launcher.import.selectAll': ['全选本栏', 'Select all'],
    'launcher.import.selectNone': ['全不选', 'Clear all'],
    'launcher.import.defaultScope': ['保留已有同名项及关联凭据；跳过已安装的插件。不导入附件。', 'Keep existing items and linked credentials; skip installed plugins. Do not import attachments.'],
    'launcher.import.overwriteTitle': ['覆盖已有', 'Overwrite existing'],
    'launcher.import.overwriteTooltip': ['覆盖同名会话、技能、MCP，并重装已勾选插件。', 'Overwrite matching sessions, skills, and MCP entries, and reinstall selected plugins.'],
    'launcher.import.attachmentsTitle': ['导入附件', 'Import attachments'],
    'launcher.import.attachmentsTooltip': ['有会话被勾选时默认开启。整树拷贝 attachments/，不按会话切割。', 'Enabled by default when sessions are selected. Copies the entire attachments/ directory.'],
    'launcher.import.noneSelected': ['未选择', 'None selected'],
    'launcher.import.startImport': ['开始导入', 'Start Import'],
    'launcher.import.progressTitle': ['导入进度', 'Import Progress'],
    'launcher.import.cancelImport': ['取消导入', 'Cancel Import'],

    'launcher.plugins.title': ['插件排查', 'Plugins'],
    'launcher.plugins.needInstallDesc': ['插件名单来自桌面端运行时；安装完成后可查看与禁用，并在完整桌面端移除插件。', 'Plugin list comes from the Desktop runtime; install Desktop to inspect, disable, or remove plugins in the full Desktop app.'],
    'launcher.plugins.lede': ['查看已安装插件，并根据启动日志识别可疑冲突。禁用或移除后可重新启动桌面端。', 'Inspect installed plugins and identify suspected conflicts from startup logs. Restart Desktop after disabling or removing.'],
    'launcher.plugins.refresh': ['刷新', 'Refresh'],

    'launcher.settings.title': ['设置', 'Settings'],
    'launcher.settings.lede': ['以下选项仅作用于启动器。完整应用设置请在桌面端中调整。', 'These options apply only to the Launcher. Adjust full app settings inside Wisle Desktop.'],
    'launcher.settings.groupDownload': ['下载与更新', 'Downloads & Updates'],
    'launcher.settings.routeTitle': ['下载线路', 'Download route'],
    'launcher.settings.routeDesc': ['桌面端安装与更新的下载来源。两条线路提供同一候选构建的相同文件；切换只影响之后发起的查询与下载，进行中的任务仍走原线路。', 'Download source for Desktop installs and updates. Both routes serve identical builds; switching applies only to new checks and downloads.'],
    'launcher.settings.groupBehavior': ['启动与窗口行为', 'Startup & Window Behavior'],
    'launcher.settings.quitAfterStartTitle': ['就绪后关闭启动器', 'Close Launcher when Desktop is ready'],
    'launcher.settings.quitAfterStartDesc': ['桌面端就绪后自动关闭本窗口。若主窗口未打开，关闭启动器将退出应用。', 'Automatically close this window once Desktop is ready. If the main window is closed, closing the Launcher exits the app.'],
    'launcher.settings.closeToTrayTitle': ['关闭时最小化到托盘', 'Minimize to tray on close'],
    'launcher.settings.closeToTrayDesc': ['开启后点关闭按钮窗口会收进托盘，组件继续运行；托盘菜单可重新打开或完全退出。', 'Keep components running in the system tray when closing the window. Reopen or quit from the tray menu.'],
    'launcher.settings.autoStartTitle': ['打开后自动启动桌面端', 'Auto-start Desktop on launch'],
    'launcher.settings.autoStartDescFull': ['与桌面端「通用设置 → 启动时」同步。否：仅打开启动器；是：跳过启动器直接进桌面（启动器仍可从托盘右键打开）。存在更新确认、待导入或上次启动失败时不自动启动。', 'Synced with Desktop "General → On Startup". Off: open Launcher only; On: skip Launcher and launch Desktop directly (Launcher stays available from the tray). Skipped when an update confirmation, pending import, or startup failure requires attention.'],
    'launcher.settings.autoStartDescSlim': ['独立保存于启动器配置（不同步桌面端「通用设置」）。开启后启动器冷启动会自动启动已安装的桌面端；关闭则仅打开启动器。存在更新确认、待导入或上次启动失败时不自动启动。', 'Saved only in Launcher config (not synced with Desktop General settings). On: launch installed Desktop automatically on cold start; Off: open Launcher only. Skipped when an update confirmation, pending import, or startup failure requires attention.'],
    'launcher.settings.askOnUpdateTitle': ['发现新正式版时询问', 'Prompt when a new release is available'],
    'launcher.settings.askOnUpdateDesc': ['关闭后仍可在「版本」中手动安装。草稿不会出现在 latest。', 'When off, you can still install updates manually from Versions. Draft releases never appear as latest.'],

    'launcher.modal.cancel': ['取消', 'Cancel'],
    'launcher.modal.confirm': ['确定', 'Confirm'],

    // --- Launcher dynamic copy ---
    'launcher.home.versionInstalled': ['已安装', 'Installed'],
    'launcher.home.versionPending': ['待安装', 'Not installed'],
    'launcher.home.statusMissing': ['尚未安装桌面端', 'Desktop not installed'],
    'launcher.home.statusDesktop': ['桌面端{state}', 'Desktop {state}'],
    'launcher.home.statusSkipPlugins': ['当前跳过用户插件', 'Skipping user plugins'],
    'launcher.home.statusDiagFailed': ['启动或关闭未完成，详见启动诊断', 'Start or stop incomplete — see Startup Diagnostics'],
    'launcher.home.statusDiagSkippedBuiltins': ['部分内置功能未加载，详见启动诊断', 'Some built-in features skipped — see Startup Diagnostics'],
    'launcher.home.statusWaited': ['已等待 {seconds} 秒', 'Waited {seconds}s'],
    'launcher.home.retryStart': ['重试启动', 'Retry Start'],
    'launcher.home.startingBusy': ['启动中…', 'Starting…'],
    'launcher.home.startingAria': ['正在启动桌面端…', 'Starting Desktop…'],
    'launcher.home.stoppingBusy': ['关闭中…', 'Stopping…'],
    'launcher.home.stoppingAria': ['正在关闭桌面端…', 'Stopping Desktop…'],
    'launcher.home.checkingUpdate': ['正在检查更新…', 'Checking for updates…'],
    'launcher.home.noUpdate': ['暂无更新', 'No updates'],
    'launcher.home.updateAvailableLine': ['可更新至 v{latest}{current}', 'Update available: v{latest}{current}'],
    'launcher.home.updateCurrentSuffix': ['（当前 v{current}）', ' (current v{current})'],

    'launcher.center.available': ['可更新至 {version}（当前 v{current}）', 'Update available: {version} (current v{current})'],
    'launcher.center.downloading': ['正在下载 {version}{percent}', 'Downloading {version}{percent}'],
    'launcher.center.paused': ['{version} 下载已暂停{percent}', '{version} download paused{percent}'],
    'launcher.center.verifying': ['正在校验 {version}', 'Verifying {version}'],
    'launcher.center.ready': ['{version} 已准备好，可以安装', '{version} is ready to install'],
    'launcher.center.installing': ['正在安装 {version}', 'Installing {version}'],
    'launcher.center.error': ['{version} 更新未完成', '{version} update incomplete'],
    'launcher.center.actionProgress': ['查看进度', 'View progress'],
    'launcher.center.actionView': ['查看', 'View'],
    'launcher.center.actionReason': ['查看原因', 'View details'],

    'launcher.progress.installTitle': ['安装进度', 'Install progress'],
    'launcher.progress.updateNotesTitle': ['更新说明', 'Release notes'],
    'launcher.route.unverifiedNote': ['{label}：待验证，暂不可用', '{label}: unverified, unavailable'],
    'launcher.route.unverifiedDesc': ['（待验证，暂不可用）', ' (Unverified, unavailable)'],

    'launcher.versions.foundNew': ['发现新版本 {version}', 'Update available {version}'],
    'launcher.versions.noReleases': ['暂无可列出的正式版。', 'No releases available.'],
    'launcher.versions.latest': ['最新', 'Latest'],
    'launcher.versions.current': ['当前', 'Current'],
    'launcher.versions.prerelease': ['预发布', 'Pre-release'],
    'launcher.versions.noInstaller': ['无安装包', 'No installer'],
    'launcher.versions.unavailable': ['不可用', 'Unavailable'],
    'launcher.versions.running': ['运行中', 'Running'],
    'launcher.versions.installed': ['已安装', 'Installed'],
    'launcher.versions.currentlyRunningThis': ['当前正在运行此版本', 'Currently running this version'],
    'launcher.versions.currentlyInstalledThis': ['当前已安装此版本', 'Currently installed version'],
  };

  /** @type {Record<string, string>} */
  const zhTable = {};
  /** @type {Record<string, string>} */
  const enTable = {};
  for (const [key, pair] of Object.entries(ENTRIES)) {
    zhTable[key] = pair[0];
    enTable[key] = pair[1];
  }
  const ZH = Object.freeze(zhTable);
  const EN = Object.freeze(enTable);

  /** @type {Readonly<Record<ShellLocale, Readonly<Record<string, string>>>>} */
  const CATALOG = Object.freeze({ zh: ZH, en: EN });

  /**
   * @param {unknown} raw
   * @returns {ShellLocale}
   */
  function normalizeLocale(raw) {
    const clean = String(raw || '').trim().toLowerCase().replace(/_/g, '-');
    return (clean === 'en' || clean.startsWith('en-')) ? 'en' : DEFAULT_LOCALE;
  }

  /**
   * @param {unknown} locale
   * @returns {string}
   */
  function htmlLangFor(locale) {
    return normalizeLocale(locale) === 'en' ? 'en' : 'zh-CN';
  }

  /**
   * @param {unknown} raw
   * @returns {ShellLocale | null}
   */
  function parseLocaleHint(raw) {
    const clean = String(raw || '').trim().toLowerCase().replace(/_/g, '-');
    if (!clean) return null;
    if (clean === 'en' || clean.startsWith('en-')) return 'en';
    if (clean === 'zh' || clean.startsWith('zh-')) return 'zh';
    return null;
  }

  /**
   * @param {string | undefined} explicitSearch
   * @returns {ShellLocale | null}
   */
  function readSearchLocale(explicitSearch) {
    const search = explicitSearch !== undefined
      ? explicitSearch
      : (typeof location !== 'undefined' && typeof location.search === 'string' ? location.search : '');
    if (!search || typeof URLSearchParams !== 'function') return null;
    try {
      const params = new URLSearchParams(search);
      return parseLocaleHint(params.get('locale') ?? params.get('lang'));
    } catch {
      return null;
    }
  }

  /**
   * @param {{ search?: string, lang?: string, datasetLocale?: string }} [options]
   * @returns {ShellLocale}
   */
  function resolveInitialLocale(options) {
    const fromSearch = readSearchLocale(options?.search);
    if (fromSearch) return fromSearch;
    const root = typeof document !== 'undefined' ? document.documentElement : null;
    const fromData = parseLocaleHint(options?.datasetLocale ?? root?.dataset?.locale);
    if (fromData) return fromData;
    const fromLang = parseLocaleHint(options?.lang ?? root?.getAttribute?.('lang') ?? root?.lang);
    return fromLang || DEFAULT_LOCALE;
  }

  /** @type {ShellLocale} */
  let currentLocale = resolveInitialLocale();
  /** @type {Set<(locale: ShellLocale) => void>} */
  const listeners = new Set();

  /** @returns {ShellLocale} */
  function getLocale() {
    return currentLocale;
  }

  /**
   * @param {string} key
   * @param {Record<string, unknown>} [vars]
   * @param {unknown} [locale]
   * @returns {string}
   */
  function t(key, vars, locale) {
    const loc = locale === undefined ? currentLocale : normalizeLocale(locale);
    const table = CATALOG[loc] || CATALOG[DEFAULT_LOCALE];
    const template = Object.prototype.hasOwnProperty.call(table, key)
      ? table[key]
      : (Object.prototype.hasOwnProperty.call(CATALOG[DEFAULT_LOCALE], key) ? CATALOG[DEFAULT_LOCALE][key] : key);
    if (!vars || typeof vars !== 'object') return template;
    return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name) => (
      Object.prototype.hasOwnProperty.call(vars, name) && vars[name] !== undefined && vars[name] !== null
        ? String(vars[name])
        : match
    ));
  }

  /**
   * @param {Element} el
   * @param {ShellLocale} loc
   */
  function hydrateAttrs(el, loc) {
    const spec = el.getAttribute?.('data-i18n-attr');
    if (!spec || typeof el.setAttribute !== 'function') return;
    for (const pair of spec.split(/[;,]/)) {
      const idx = pair.indexOf(':');
      if (idx <= 0) continue;
      const attr = pair.slice(0, idx).trim();
      const key = pair.slice(idx + 1).trim();
      if (attr && key) el.setAttribute(attr, t(key, undefined, loc));
    }
  }

  /** @param {ShellLocale} loc */
  function hydrateTitle(loc) {
    if (typeof document === 'undefined') return;
    const titleEl = typeof document.querySelector === 'function' ? document.querySelector('title[data-i18n]') : null;
    const titleKey = titleEl?.getAttribute?.('data-i18n')
      || document.documentElement?.getAttribute?.('data-i18n-title');
    if (!titleKey) return;
    const nextTitle = t(titleKey, undefined, loc);
    if (titleEl) titleEl.textContent = nextTitle;
    try {
      document.title = nextTitle;
    } catch {
      // Synthetic test documents may expose a read-only title.
    }
  }

  /**
   * @param {ParentNode | Document | null} [root]
   * @param {unknown} [locale]
   */
  function hydrate(root, locale) {
    const target = root || (typeof document !== 'undefined' ? document : null);
    if (!target || typeof target.querySelectorAll !== 'function') return;
    const loc = locale === undefined ? currentLocale : normalizeLocale(locale);
    for (const el of target.querySelectorAll('[data-i18n]')) {
      const key = el.getAttribute?.('data-i18n');
      if (key) el.textContent = t(key, undefined, loc);
    }
    for (const el of target.querySelectorAll('[data-i18n-attr]')) {
      hydrateAttrs(el, loc);
    }
    if (typeof document !== 'undefined' && target === document) {
      hydrateTitle(loc);
    }
  }

  /** @param {ShellLocale} loc */
  function syncDocumentLang(loc) {
    if (typeof document === 'undefined' || !document.documentElement) return;
    const lang = htmlLangFor(loc);
    try {
      document.documentElement.lang = lang;
    } catch {
      // Ignore read-only lang on minimal fake DOMs.
    }
    if (typeof document.documentElement.setAttribute === 'function') {
      document.documentElement.setAttribute('lang', lang);
    }
  }

  /**
   * @param {unknown} locale
   * @returns {ShellLocale}
   */
  function setLocale(locale) {
    const next = normalizeLocale(locale);
    const changed = next !== currentLocale;
    currentLocale = next;
    syncDocumentLang(next);
    hydrate(typeof document !== 'undefined' ? document : null, next);
    if (changed) {
      for (const listener of [...listeners]) {
        try {
          listener(next);
        } catch {
          // Keep notifying remaining subscribers even if one throws.
        }
      }
    }
    return next;
  }

  /**
   * @param {(locale: ShellLocale) => void} listener
   * @returns {() => void}
   */
  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  /**
   * @param {Record<string, any> | null} [api]
   * @returns {() => void}
   */
  function watchLocale(api) {
    const source = api || (typeof window !== 'undefined'
      ? (/** @type {any} */ (window).shell
        || /** @type {any} */ (window).whaleUpdateCenter
        || /** @type {any} */ (window).magpieShell)
      : null);
    if (!source || typeof source.onLocale !== 'function') return () => {};
    const unsubscribe = source.onLocale((/** @type {unknown} */ nextLocale) => {
      setLocale(nextLocale);
    });
    return typeof unsubscribe === 'function' ? unsubscribe : () => {};
  }

  if (typeof document !== 'undefined') {
    syncDocumentLang(currentLocale);
    if (document.readyState === 'loading' && typeof document.addEventListener === 'function') {
      document.addEventListener('DOMContentLoaded', () => hydrate(document, currentLocale), { once: true });
    } else {
      hydrate(document, currentLocale);
    }
  }

  /** @type {ShellI18n} */
  return Object.freeze({
    SUPPORTED_LOCALES,
    DEFAULT_LOCALE,
    CATALOG,
    normalizeLocale,
    htmlLangFor,
    resolveInitialLocale,
    getLocale,
    setLocale,
    t,
    hydrate,
    subscribe,
    watchLocale,
  });
})();

if (typeof window !== 'undefined') {
  /** @type {any} */ (window).shellI18n = shellI18n;
}
if (typeof globalThis !== 'undefined') {
  /** @type {any} */ (globalThis).shellI18n = shellI18n;
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = shellI18n;
}
