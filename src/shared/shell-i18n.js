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
    'infoTip.about': ['关于「{label}」的说明', 'About {label}'],
    'wc.minimize': ['最小化', 'Minimize'],
    'wc.maximize': ['最大化', 'Maximize'],
    'wc.restore': ['还原', 'Restore'],
    'wc.close': ['关闭', 'Close'],

    // --- Shared feedback defaults ---
    'feedback.noticeTitle': ['提示', 'Notice'],
    'feedback.closeNotice': ['关闭提示', 'Close notice'],
    'feedback.progressTitle': ['操作进度', 'Operation progress'],
    'feedback.closeProgress': ['关闭进度提示', 'Close progress'],
    'feedback.viewPrefix': ['查看 {label}', 'View {label}'],
    'feedback.showDetails': ['查看详情', 'Details'],
    'feedback.hideDetails': ['收起详情', 'Hide details'],
    'feedback.copyError': ['复制', 'Copy'],
    'feedback.copied': ['已复制', 'Copied'],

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
    'boot.status.skipStarting': ['安全模式启动中', 'Safe mode starting'],
    'boot.status.pluginFailed': ['插件加载失败', 'Plugin loading failed'],
    'boot.status.pluginLoading': ['正在加载插件', 'Loading plugins'],
    'boot.status.pluginLoadingCount': ['正在加载插件 {ready}/{total}', 'Loading plugins {ready}/{total}'],

    'boot.hint.ready': ['正在打开主界面。', 'Opening Wisle.'],
    'boot.hint.stopping': ['正在停止服务。', 'Stopping service.'],
    'boot.hint.error': ['可立即重启，或下载日志查看问题原因。', 'Restart now or download the log to see what went wrong.'],
    'boot.hint.runtimeCrash': ['已进入恢复页，连接已断开。', 'Returned to recovery; connections closed.'],
    'boot.hint.skipStarting': ['已跳过第三方插件启动。', 'Starting without third-party plugins.'],
    'boot.hint.pluginFailed': ['Wisle 服务已就绪，插件加载失败。', 'Core service is ready; plugins failed to load.'],
    'boot.hint.pluginLoading': ['Wisle 服务已就绪，正在加载插件。', 'Core service is ready; loading plugins.'],

    'boot.action.retry': ['重试', 'Retry'],
    'boot.action.restartNow': ['立即重启', 'Restart now'],
    'boot.action.cancelRestart': ['取消自动重启', 'Cancel auto-restart'],
    'boot.action.openLauncher': ['打开启动器', 'Open Launcher'],
    'boot.action.saveLog': ['下载日志', 'Download log'],

    'boot.busy.restarting': ['重启中…', 'Restarting…'],
    'boot.busy.cancelling': ['取消中…', 'Cancelling…'],
    'boot.busy.opening': ['打开中…', 'Opening…'],
    'boot.busy.saving': ['保存中…', 'Saving…'],

    'boot.recovery.scheduled': ['{seconds} 秒后进行第 {attempt}/{maxAttempts} 次自动重启。', 'Auto-restart {attempt}/{maxAttempts} in {seconds}s.'],
    'boot.recovery.restarting': ['正在进行第 {attempt}/{maxAttempts} 次自动重启。', 'Running auto-restart {attempt}/{maxAttempts}.'],
    'boot.recovery.monitoring': ['第 {attempt}/{maxAttempts} 次重启已完成，正在检查稳定性。', 'Auto-restart {attempt}/{maxAttempts} finished; checking stability.'],
    'boot.recovery.exhausted': ['已自动重启 {attempt} 次仍未恢复，自动重启已停止。', 'Still unstable after {attempt} auto-restarts. Auto-recovery stopped.'],
    'boot.recovery.disabled': ['自动恢复已在设置中关闭。', 'Auto-recovery is disabled in settings.'],
    'boot.recovery.cancelled': ['本轮自动恢复已取消。', 'Auto-recovery cancelled for this session.'],

    'boot.failure.enoent': ['Wisle 运行文件缺失，请重新安装 Wisle。', 'Wisle runtime files are missing. Reinstall Wisle.'],
    'boot.failure.eaddrinuse': ['启动所需端口被其他程序占用，请关闭占用程序后重试。', 'Required port is already in use. Close the conflicting app and retry.'],
    'boot.failure.eacces': ['没有权限访问所需资源，请检查安全软件拦截或重新安装。', 'Permission denied accessing required resources. Check security software or reinstall.'],
    'boot.failure.exited': ['桌面端进程已退出，请重试，或回到启动器排查。', 'The desktop process exited. Try again or troubleshoot in the launcher.'],
    'boot.failure.moduleNotFound': ['组件文件缺失，请重新安装 Wisle。', 'A component file is missing. Reinstall Wisle.'],
    'boot.failure.moduleNotFoundGeneric': ['运行组件文件缺失，请重新安装 Wisle。', 'A required runtime component is missing. Reinstall Wisle.'],
    'boot.failure.pluginsNotActivated': ['核心插件未能启动（{plugins}）。请重新安装 Wisle 或重试。', 'Core plugins couldn’t start ({plugins}). Reinstall Wisle or try again.'],
    'boot.failure.pluginsNotActivatedCount': ['{count} 个核心插件未能启动，请查看诊断详情或日志。', '{count} required plugins failed to start. Check details or logs.'],
    'boot.failure.hostExited': ['桌面端服务异常退出，请重试或查看诊断详情。', 'The desktop service exited unexpectedly. Try again or view details.'],
    'boot.failure.detailsSuffix': ['{text}（详情见下方日志）', '{text} (see logs below)'],
    'boot.failure.generic': ['启动失败，请下载日志后回到启动器排查。', 'Startup failed. Download the log and troubleshoot in the launcher.'],
    'boot.failure.detailsTitle': ['启动详情', 'Startup details'],
    'boot.failure.regionLabel': ['错误详情', 'Error details'],
    'boot.failure.showDetails': ['详情', 'Details'],
    'boot.failure.hideDetails': ['收起详情', 'Hide details'],
    'boot.failure.copyDetails': ['复制诊断', 'Copy diagnostics'],
    'boot.failure.copied': ['已复制', 'Copied'],
    'boot.failure.viewLogs': ['查看全部日志', 'View full log'],
    'boot.failure.back': ['返回', 'Back'],
    'boot.failure.dismiss': ['关闭', 'Dismiss'],

    'boot.ticker.viewAllTitle': ['查看全部日志', 'View full log'],
    'boot.ticker.allLogs': ['全部日志', 'All logs'],
    'boot.ticker.collapse': ['收起', 'Collapse'],
    'boot.ticker.expand': ['展开', 'Expand'],
    'boot.ticker.expandTitle': ['展开错误详情', 'Expand error details'],
    'boot.ticker.warning': ['警告', 'Warning'],
    'boot.drawer.title': ['启动日志', 'Startup log'],
    'boot.drawer.close': ['关闭', 'Close'],
    'boot.drawer.allLogsLabel': ['全部启动日志', 'All startup logs'],
    'boot.drawer.lineCount': ['{count} 行', '{count} lines'],
    'boot.drawer.copyLogs': ['复制日志', 'Copy logs'],
    'boot.drawer.copied': ['已复制', 'Copied'],

    // --- Live2D pet quick chat ---
    'pet.chat.title': ['鲸鱼娘', 'Whale'],
    'pet.chat.openMain': ['在主会话中打开', 'Open in main chat'],
    'pet.chat.close': ['关闭', 'Close'],
    'pet.chat.empty': ['和鲸鱼娘说点什么…', 'Say something to Whale…'],
    'pet.chat.model': ['选择模型', 'Choose model'],
    'pet.chat.effort': ['选择档位', 'Choose effort'],
    'pet.chat.modelLabel': ['模型', 'Model'],
    'pet.chat.thinkingLabel': ['思考', 'Thinking'],
    'pet.chat.pickerLabel': ['模型与思考', 'Model and reasoning'],
    'pet.chat.composerPlaceholder': ['说点什么…（最多 2000 字）', 'Say something… (up to 2,000 characters)'],
    'pet.chat.composerLabel': ['给鲸鱼娘发消息', 'Message Whale'],
    'pet.chat.send': ['发送', 'Send'],
    'pet.chat.sending': ['正在发送…', 'Sending…'],
    'pet.chat.stickerAlt': ['表情包', 'Sticker'],
    'pet.chat.effortOff': ['关闭', 'Off'],
    'pet.chat.effortMinimal': ['最低', 'Minimal'],
    'pet.chat.effortLow': ['低', 'Low'],
    'pet.chat.effortMedium': ['中', 'Medium'],
    'pet.chat.effortHigh': ['高', 'High'],
    'pet.chat.effortXhigh': ['极高', 'Extra high'],
    'pet.chat.effortMax': ['最大', 'Maximum'],
    'pet.chat.modelPickerCurrent': ['选择模型，当前{current}', 'Choose model, current: {current}'],
    'pet.chat.effortPickerCurrent': ['选择模型与思考，当前{current}', 'Choose model and reasoning, current: {current}'],
    'pet.chat.modelSwitchFailed': ['无法切换模型，请重试。', 'Could not switch model. Try again.'],
    'pet.chat.tooLong': ['最多发送 2000 字，请缩短后再发送', 'Messages can be up to 2,000 characters. Shorten it and try again.'],
    'pet.chat.turnAborted': ['本轮会话已停止', 'This turn was stopped'],
    'pet.chat.timeout': ['等待回复超时', 'Timed out waiting for a reply'],
    'pet.chat.turnFailed': ['本轮未能完成', 'This turn could not be completed'],
    'pet.chat.openMainDetails': ['{status}，请点击 ↗ 在主会话查看详情', '{status}. Click ↗ to view details in the main chat.'],
    'pet.chat.connectionFailed': ['无法连接到服务，请稍后重试。', 'Could not connect to the service. Try again later.'],
    'pet.panel.settings': ['设置', 'Settings'],
    'pet.panel.wake': ['叫醒', 'Wake up'],
    'pet.panel.chat': ['聊聊', 'Chat'],
    'pet.panel.look': ['看看', 'Look'],
    'pet.panel.pat': ['摸摸头', 'Pet'],
    'pet.panel.nap': ['睡觉', 'Sleep'],
    'pet.panel.hide': ['隐藏', 'Hide'],
    'pet.panel.satiety': ['饱食', 'Satiety'],
    'pet.panel.mood': ['心情', 'Mood'],
    'pet.panel.affection': ['亲密', 'Affection'],
    'pet.panel.working': ['工作中', 'Working'],
    'pet.panel.growth': ['成长值', 'Growth'],
    'pet.panel.growthNext': ['→ 再长 {amount} 点升「{name}」', '→ {amount} more to reach “{name}”'],
    'pet.panel.maxLevel': ['{name} · 已满级', '{name} · Max level'],
    'pet.panel.growthLoading': ['成长值读取中…', 'Loading growth…'],
    'pet.panel.todayUsed': ['今日消耗 {amount}', 'Used today {amount}'],
    'pet.panel.fed': ['已投喂 {amount}', 'Fed {amount}'],
    'pet.panel.feed': ['投喂 +{amount}', 'Feed +{amount}'],
    'pet.panel.feedUnavailable': ['暂无可投喂算力', 'No compute available to feed'],
    'pet.panel.name': ['鲸鱼娘', 'Whale'],
    'pet.panel.levelName1': ['幼鲸', 'Baby Whale'],
    'pet.panel.levelName2': ['小鲸', 'Little Whale'],
    'pet.panel.levelName3': ['干饭鲸', 'Feast Whale'],
    'pet.panel.levelName4': ['鲸鱼娘', 'Whale'],
    'pet.panel.levelName5': ['大肥鱼', 'Big Fish'],
    'pet.panel.levelName6': ['干饭大王', 'Feast Champion'],
    'pet.panel.levelName7': ['米饭女帝', 'Rice Empress'],
    'pet.panel.levelName8': ['鲸吞四海', 'Ocean Devourer'],
    'pet.panel.levelName9': ['星海饭皇', 'Starsea Feast Emperor'],
    'pet.panel.levelName10': ['干饭真神', 'Feast Deity'],
    'pet.panel.affectionName1': ['陌生', 'Stranger'],
    'pet.panel.affectionName2': ['相识', 'Acquaintance'],
    'pet.panel.affectionName3': ['亲近', 'Close'],
    'pet.panel.affectionName4': ['信赖', 'Trusted'],
    'pet.panel.affectionName5': ['形影不离', 'Inseparable'],
    'pet.panel.satietyFull': ['肚肚圆滚滚', 'Full'],
    'pet.panel.satietyOk': ['不饿', 'Not hungry'],
    'pet.panel.satietyHungry': ['有点饿', 'A little hungry'],
    'pet.panel.satietyEmpty': ['饿扁了', 'Very hungry'],
    'pet.panel.moodJoyful': ['超开心', 'Very happy'],
    'pet.panel.moodGood': ['心情不错', 'In a good mood'],
    'pet.panel.moodLow': ['蔫蔫的', 'Feeling low'],
    'pet.panel.moodGrumpy': ['闹别扭中', 'Grumpy'],
    'pet.panel.looking': ['正在看屏幕', 'Looking at the screen'],

    'boot.error.bridgeUnavailable': ['桌面端暂不可用，请重试或重启应用。', 'Desktop app is unavailable. Try again or restart.'],
    'boot.error.restartRejected': ['重启请求被拒绝，请重试', 'Couldn’t restart. Try again.'],
    'boot.error.cancelFailed': ['取消失败，请重试。', 'Couldn’t cancel. Try again.'],
    'boot.error.openLauncherFailed': ['无法打开启动器，请重试。', 'Couldn’t open the launcher. Try again.'],
    'boot.error.saveLogFailed': ['无法保存日志，请重试。', 'Couldn’t save the log. Try again.'],
    'boot.error.unknown': ['操作失败，请重试或查看日志。', 'Something went wrong. Try again or check the log.'],
    'boot.notice.logSaved': ['日志已保存：{path}', 'Log saved: {path}'],

    // --- Update Center ---
    'updateCenter.docTitle': ['更新', 'Updates'],
    'updateCenter.title': ['软件更新', 'Software updates'],
    'updateCenter.close': ['关闭', 'Close'],
    'updateCenter.notesLangLabel': ['更新说明语言', 'Release notes language'],
    'updateCenter.notesRegionLabel': ['更新说明', 'Release notes'],
    'updateCenter.routeLabel': ['下载线路', 'Download route'],
    'updateCenter.proxyLabel': ['更新代理', 'Update proxy'],
    'updateCenter.proxyHint': ['更新代理', 'Update proxy'],
    'updateCenter.proxyInfo': ['设置检查和下载更新时使用的网络代理（如 http://127.0.0.1:7890）。\\n• 留空时自动跟随系统代理。\\n• 仅支持 HTTP 代理，不支持其他代理协议。', 'Set a network proxy for checking and downloading updates (e.g. http://127.0.0.1:7890).\\n• Leave blank to follow the system proxy.\\n• HTTP proxy only.'],
    'updateCenter.autoDownloadLabel': ['后台自动下载更新', 'Auto-download updates'],
    'updateCenter.autoDownloadInfo': ['默认开启。检测到新版本时会在后台自动下载安装包（若你手动暂停下载，则会保持暂停直到手动继续）。\n下载完成后不会自动重启或强制安装，仍需你手动点击「安装并重启」或「打开安装包」完成更新；关闭后需手动点击下载。', 'Enabled by default. Automatically downloads new updates in the background (downloads you pause stay paused until you resume them).\nUpdates never auto-install or force a restart—you still trigger installation manually. Turn off to download updates manually.'],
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
    'updateCenter.headline.verifying': ['正在验证 v{version}', 'Verifying v{version}'],
    'updateCenter.headline.ready': ['v{version} 已准备好', 'v{version} is ready'],
    'updateCenter.headline.installing': ['正在安装 v{version}', 'Installing v{version}'],

    'updateCenter.subline.checkedAt': ['上次检查 {time} · 线路 {route}', 'Last checked {time} · Route {route}'],
    'updateCenter.subline.checking': ['当前 v{version} · 线路 {route}', 'Current v{version} · Route {route}'],
    'updateCenter.subline.installing': ['正在启动安装程序，Wisle 将自动重启。', 'Starting the installer. Wisle will restart automatically.'],

    'updateCenter.badge.ready': ['可安装', 'Ready'],
    'updateCenter.progress.background': ['后台下载', 'Background download'],
    'updateCenter.progress.paused': ['已暂停', 'Paused'],
    'updateCenter.progress.stopped': ['已停止', 'Stopped'],
    'updateCenter.progress.verifying': ['正在验证安装包…', 'Verifying package…'],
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
    'updateCenter.action.redownloadFull': ['重新完整下载', 'Download full again'],
    'updateCenter.action.redownloadAndInstall': ['重新下载安装', 'Redownload & install'],
    'updateCenter.action.retryInstall': ['重试安装', 'Retry install'],
    'updateCenter.action.verifying': ['正在验证…', 'Verifying…'],
    'updateCenter.action.installNow': ['安装并重启', 'Install and restart'],
    'updateCenter.action.openDmg': ['打开安装包', 'Open installer'],
    'updateCenter.action.later': ['稍后', 'Later'],
    'updateCenter.action.installing': ['正在安装…', 'Installing…'],
    'updateCenter.action.retry': ['重试', 'Retry'],
    'updateCenter.action.switchRoute': ['改用 {route} 线路', 'Switch to {route}'],

    'updateCenter.error.check': ['检查更新失败', 'Update check failed'],
    'updateCenter.error.download': ['下载未完成', 'Download incomplete'],
    'updateCenter.error.install': ['未能启动安装程序', 'Installer did not start'],
    'updateCenter.error.setRoute': ['切换线路失败', 'Couldn’t switch the route'],
    'updateCenter.error.setAutoDownload': ['自动下载设置保存失败', 'Couldn’t save the auto-download setting'],
    'updateCenter.error.pause': ['暂停下载失败', 'Couldn’t pause the download'],
    'updateCenter.error.cancel': ['取消下载失败', 'Couldn’t cancel the download'],
    'updateCenter.error.generic': ['更新失败', 'Update failed'],
    'updateCenter.error.unknownReason': ['原因未知，请重试。', 'Unknown cause. Try again.'],
    'updateCenter.error.networkHint': ['网络异常或线路不可达。', 'Network issue or route unreachable.'],
    'updateCenter.error.format': ['{lead}：{message}{networkHint}', '{lead}: {message}{networkHint}'],
    'updateCenter.error.manualInstall': ['请在打开的安装包中完成更新。', 'Finish the update in the opened installer.'],
    'updateCenter.startup.headline': ['无法加载更新状态', 'Couldn’t load update status'],
    'updateCenter.startup.subline': ['更新服务启动失败，请重试。', 'Couldn’t start the update service. Try again.'],
    'updateCenter.startup.copyError': ['复制错误详情', 'Copy error details'],
    'updateCenter.startup.retry': ['重试', 'Retry'],
    'updateCenter.startup.retrying': ['正在重试…', 'Retrying…'],
    'updateCenter.startup.fallback': ['无法连接到更新服务，请稍后重试。', 'Couldn’t connect to the update service. Try again later.'],

    // --- Release routes ---
    'route.github.detail': ['国际线路 · GitHub', 'International · GitHub'],
    'route.cnb.detail': ['国内线路 · CNB 镜像', 'China · CNB mirror'],

    // --- Magpie Shell ---
    'magpie.metaLabel': ['Magpie 信息', 'Magpie info'],
    'magpie.reload': ['重新加载 Magpie', 'Reload Magpie'],
    'magpie.ownership.external': ['本机安装', 'Installed on this computer'],
    'magpie.ownership.managedShared': ['由启动器管理 · 共享配置', 'Launcher-managed · shared config'],
    'magpie.ownership.managed': ['由启动器管理', 'Managed by launcher'],

    // --- Launcher static & core UI ---
    'launcher.docHeading': ['Wisle 启动器', 'Wisle Launcher'],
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
    'launcher.home.manageVersions': ['版本管理', 'Versions'],
    'launcher.home.desktopTitle': ['Wisle 桌面端', 'Wisle Desktop'],
    'launcher.home.readingVersion': ['读取版本…', 'Reading version…'],
    'launcher.home.readingStatus': ['读取状态…', 'Loading status…'],
    'launcher.home.startDesktop': ['启动桌面端', 'Start desktop'],
    'launcher.home.stopDesktop': ['关闭桌面端', 'Stop desktop'],
    'launcher.home.checkUpdate': ['检查更新', 'Check for updates'],
    'launcher.home.runningNote': ['关闭启动器不影响桌面端运行', 'Closing Launcher keeps Desktop running'],
    'launcher.home.eyebrowUpdate': ['桌面端更新', 'Desktop update'],
    'launcher.home.updateNow': ['立即更新', 'Update now'],
    'launcher.home.viewVersions': ['查看版本', 'View versions'],
    'launcher.home.installTitle': ['安装桌面端', 'Install desktop'],
    'launcher.home.installLede': ['未安装桌面端，选择线路后下载安装。', 'Desktop not installed. Choose a route to install.'],
    'launcher.home.installLedeSlim': ['未安装桌面端，选择线路后下载安装。', 'Desktop not installed. Choose a route to install.'],
    'launcher.home.installLedeSource': ['未安装正式版，可下载安装或运行开发版。', 'No release installed. Install one or run the development build.'],
    'launcher.home.downloadInstall': ['下载并安装', 'Download & install'],
    'launcher.home.cancel': ['取消', 'Cancel'],
    'launcher.home.verifyNote': ['自动验证完整性', 'Verified automatically'],
    'launcher.home.installingTitle': ['正在安装桌面端', 'Installing desktop'],
    'launcher.home.deltaBadge': ['增量包', 'Delta'],
    'launcher.home.myComponents': ['我的组件', 'My components'],
    'launcher.home.manageComponents': ['管理组件', 'Manage components'],
    'launcher.home.pluginFailTitle': ['插件加载失败', 'Plugin loading failed'],
    'launcher.home.disableAndStart': ['禁用并启动 Wisle', 'Disable & Start Wisle'],
    'launcher.home.viewPlugins': ['查看插件排查', 'Inspect plugins'],
    'launcher.home.diagnosticsTitle': ['启动诊断', 'Startup diagnostics'],
    'launcher.home.pluginRecovery': ['插件恢复', 'Plugin recovery'],
    'launcher.home.skipUserPlugins': ['安全模式启动', 'Safe mode'],
    'launcher.home.retryFullPlugins': ['完整模式启动', 'Full mode'],
    'launcher.home.disableSuspects': ['禁用并启动', 'Disable & start'],

    'launcher.state.ready': ['已就绪', 'Ready'],
    'launcher.state.starting': ['启动中', 'Starting'],
    'launcher.state.stopping': ['关闭中', 'Stopping'],
    'launcher.state.error': ['异常', 'Error'],
    'launcher.state.stopped': ['未运行', 'Stopped'],
    'launcher.state.runningExternal': ['运行中', 'Running'],

    'launcher.versions.title': ['版本', 'Versions'],
    'launcher.versions.currentRoute': ['当前线路', 'Current route'],
    'launcher.versions.needInstallTitle': ['未安装桌面端', 'Desktop not installed'],
    'launcher.versions.needInstallDesc': ['选择线路以浏览并安装版本。', 'Choose a route to browse and install.'],
    'launcher.versions.goHomeInstall': ['去首页安装', 'Install on Home'],
    'launcher.versions.localVersion': ['本机版本', 'Installed version'],
    'launcher.versions.runningVersion': ['当前运行', 'Currently running'],
    'launcher.versions.upToDate': ['已是最新', 'Up to date'],
    'launcher.versions.processing': ['正在处理…', 'Processing…'],
    'launcher.versions.allVersions': ['全部版本', 'All versions'],
    'launcher.versions.clickRowHint': [' · 点击展开详情', ' · Click to expand'],
    'launcher.versions.refreshList': ['刷新列表', 'Refresh'],
    'launcher.versions.uninstallApp': ['卸载应用', 'Uninstall'],
    'launcher.versions.openAppSettings': ['打开应用设置', 'Open app settings'],
    'launcher.versions.sourceRun': ['开发模式', 'Development mode'],
    'launcher.versions.notInstalled': ['未安装', 'Not installed'],
    'launcher.versions.unknownVersion': ['版本未知', 'Unknown version'],
    'launcher.versions.updateToVersion': ['更新到此版本', 'Update to this version'],
    'launcher.versions.fullDownload': ['完整下载', 'Full download'],
    'launcher.versions.switchToVersion': ['切换至此版本', 'Switch to this version'],
    'launcher.versions.deltaUpdate': ['增量更新', 'Delta update'],

    'launcher.import.title': ['导入', 'Import'],
    'launcher.import.presetsLabel': ['导入来源预设', 'Import source presets'],
    'launcher.import.presetDsh': ['官方旧版数据', 'Official legacy data'],
    'launcher.import.needInstallDesc': ['精简启动器仅支持预览，安装完整桌面端后即可导入。', 'Preview only in Slim Launcher. Install Desktop to import.'],
    'launcher.import.lede': ['勾选导入项（不修改原文件）', 'Select items to import (source files aren’t modified)'],
    'launcher.import.previewLede': ['仅预览 · 请在桌面端导入', 'Preview only · Import in Desktop'],
    'launcher.import.slimBannerTitle': ['只读预览', 'Read-only preview'],
    'launcher.import.slimBannerDesc': ['请打开完整桌面端选择并导入。', 'Open Wisle Desktop to select and import.'],
    'launcher.import.openDesktopImport': ['在桌面端导入', 'Import in Desktop'],
    'launcher.import.scopeSummary': ['可迁移会话、附件、技能、插件、MCP 和设置（不含工作区）', 'Migrates sessions, attachments, skills, plugins, MCP, and settings (no workspaces)'],
    'launcher.import.viewScopeDetail': ['迁移清单', 'Migration scope'],
    'launcher.import.scopeDetail': ['迁移：会话、附件、技能、可重装插件、MCP、模型提供商与模型设置（仅同步所选模型引用的密钥）、主题、预设与全局指令。\\n不迁移：工作区文件、完整配置文件夹、依赖文件、本地缓存、旧版会话数据库、登录状态与未引用凭据。', 'Included: sessions, attachments, skills, reinstallable plugins, MCP, provider and model settings (only keys referenced by selected models), theme, presets, and global instructions.\\nExcluded: workspace files, full profile folders, dependencies, local cache, legacy session databases, sign-in state, and unreferenced credentials.'],
    'launcher.import.pickSource': ['选择文件夹', 'Choose folder'],
    'launcher.import.pickSkill': ['添加技能文件夹', 'Add skill folder'],
    'launcher.import.rescan': ['重新扫描', 'Rescan'],
    'launcher.import.catsLabel': ['导入类别', 'Import categories'],
    'launcher.import.cat.sessions': ['会话', 'Sessions'],
    'launcher.import.cat.skills': ['技能', 'Skills'],
    'launcher.import.cat.plugins': ['插件', 'Plugins'],
    'launcher.import.cat.mcp': ['MCP', 'MCP'],
    'launcher.import.cat.settings': ['设置', 'Settings'],
    'launcher.import.cat.presets': ['预设', 'Presets'],
    'launcher.import.groupByDir': ['按文件夹分组', 'Grouped by folder'],
    'launcher.import.selectAll': ['全选本栏', 'Select all'],
    'launcher.import.selectNone': ['全不选', 'Clear all'],
    'launcher.import.defaultScope': ['保留同名项 · 跳过已装插件 · 不含附件', 'Keep existing · Skip installed plugins · No attachments'],
    'launcher.import.overwriteTitle': ['覆盖已有', 'Overwrite existing'],
    'launcher.import.overwriteTooltip': ['覆盖同名会话、技能、MCP，并重装已勾选插件。', 'Overwrite matching sessions, skills, and MCP entries, and reinstall selected plugins.'],
    'launcher.import.attachmentsTitle': ['导入附件', 'Import attachments'],
    'launcher.import.attachmentsTooltip': ['有会话被勾选时默认开启，将完整复制整个附件文件夹，不按单个会话拆分。', 'Enabled by default when sessions are selected. Copies the entire attachments folder rather than filtering by session.'],
    'launcher.import.noneSelected': ['未选择', 'None selected'],
    'launcher.import.startImport': ['开始导入', 'Start import'],
    'launcher.import.progressTitle': ['导入进度', 'Import progress'],
    'launcher.import.cancelImport': ['取消导入', 'Cancel import'],

    'launcher.plugins.title': ['插件排查', 'Plugins'],
    'launcher.plugins.needInstallDesc': ['安装桌面端后可查看与管理插件。', 'Install Desktop to view and manage plugins.'],
    'launcher.plugins.lede': ['已安装插件与冲突排查', 'Installed plugins & conflict diagnostics'],
    'launcher.plugins.refresh': ['刷新', 'Refresh'],

    'launcher.settings.title': ['设置', 'Settings'],
    'launcher.settings.lede': ['仅作用于启动器', 'Launcher-only options'],
    'launcher.settings.groupDownload': ['下载与更新', 'Downloads & updates'],
    'launcher.settings.routeTitle': ['下载线路', 'Download route'],
    'launcher.settings.routeDesc': ['下载线路', 'Download route'],
    'launcher.settings.routeInfo': ['选择安装和更新 Wisle 桌面端及组件时使用的下载源（如国内线路或国际线路）。\\n• 切换线路后仅对之后发起的下载与更新生效，不会中断正在进行的任务。', 'Choose the download mirror used to install and update Wisle Desktop and components.\\n• Switching routes only applies to future downloads and updates; active transfers are unaffected.'],
    'launcher.settings.groupBehavior': ['启动与窗口行为', 'Startup & window behavior'],
    'launcher.settings.quitAfterStartTitle': ['就绪后关闭启动器', 'Auto-close Launcher'],
    'launcher.settings.quitAfterStartDesc': ['就绪后关闭启动器', 'Auto-close Launcher'],
    'launcher.settings.quitAfterStartInfo': ['开启后，Wisle 桌面端启动就绪时会自动关闭启动器窗口，不影响桌面端继续运行。\\n• 关闭后，启动器窗口会保持打开，便于随时管理组件、版本和插件。', 'When turned on, the Launcher window closes automatically once Wisle Desktop is ready, without affecting Desktop.\\n• When turned off, the Launcher window stays open for managing components, versions, and plugins.'],
    'launcher.settings.closeToTrayTitle': ['关闭时隐藏到后台', 'Hide to background on close'],
    'launcher.settings.closeToTrayDesc': ['关闭时隐藏到后台', 'Hide to background on close'],
    'launcher.settings.closeToTrayInfo': ['开启后，关闭启动器窗口时不会退出程序，而是隐藏到后台保持已启动的组件继续运行，随时可从系统状态栏或托盘图标重新打开。\\n• 关闭后，关闭窗口会退出启动器，由它启动的组件也会停止。', 'When turned on, closing the Launcher window hides it in the background so running components stay active; reopen it anytime from the status bar or system tray.\\n• When turned off, closing the window quits the Launcher and stops the components it started.'],
    'launcher.settings.autoStartTitle': ['自动启动桌面端', 'Auto-start Desktop'],
    'launcher.settings.autoStartDescFull': ['自动启动桌面端', 'Auto-start Desktop'],
    'launcher.settings.autoStartInfoFull': ['开启后，打开启动器时会自动直接启动 Wisle 桌面端。\\n• 若检测到待处理的版本更新、待导入数据或上次启动失败，会自动暂停并停留在启动器界面。\\n• 关闭后，需手动点击「启动桌面端」。\\n• 此设置与 Wisle 桌面端内的设置保持同步。', 'When turned on, opening the Launcher automatically starts Wisle Desktop.\\n• Auto-start pauses on the Launcher screen when an update, pending import, or previous startup failure needs attention.\\n• When turned off, you start Desktop manually.\\n• Synced with your Wisle Desktop settings.'],
    'launcher.settings.autoStartDescSlim': ['自动启动桌面端', 'Auto-start Desktop'],
    'launcher.settings.autoStartInfoSlim': ['开启后，打开启动器时会自动直接启动 Wisle 桌面端。\\n• 若检测到待处理的版本更新、待导入数据或上次启动失败，会自动暂停并停留在启动器界面。\\n• 关闭后，需手动点击「启动桌面端」。\\n• 精简启动器下此项仅保存在启动器本地。', 'When turned on, opening the Launcher automatically starts Wisle Desktop.\\n• Auto-start pauses on the Launcher screen when an update, pending import, or previous startup failure needs attention.\\n• When turned off, you start Desktop manually.\\n• In Slim Launcher, this setting is stored locally in the Launcher only.'],
    'launcher.settings.askOnUpdateTitle': ['发现新版本时提醒', 'Update prompts'],
    'launcher.settings.askOnUpdateDesc': ['发现新版本时提醒', 'Update prompts'],
    'launcher.settings.askOnUpdateInfo': ['开启后，检测到新的正式版 Wisle 桌面端时会弹出更新提醒（不包含预发布版本）。\\n• 关闭后不再主动弹窗提醒，你仍可随时前往「版本」页手动检查并更新。', 'When turned on, you’ll be prompted whenever a new stable version of Wisle Desktop is available (pre-releases are excluded).\\n• When turned off, update prompts are silenced, and you can still check and update manually under Versions.'],

    'launcher.modal.cancel': ['取消', 'Cancel'],
    'launcher.modal.confirm': ['确定', 'Confirm'],

    // --- Launcher dynamic copy ---
    'launcher.home.versionInstalled': ['已安装', 'Installed'],
    'launcher.home.versionPending': ['待安装', 'Not installed'],
    'launcher.home.statusMissing': ['未安装', 'Not installed'],
    'launcher.home.statusDesktop': ['桌面端{state}', 'Desktop {state}'],
    'launcher.home.statusSkipPlugins': ['安全模式', 'Safe mode'],
    'launcher.home.statusDiagFailed': ['启动异常，详见启动诊断', 'Startup issue — see Diagnostics'],
    'launcher.home.statusDiagSkippedBuiltins': ['部分组件未加载，详见诊断', 'Partial load — see Diagnostics'],
    'launcher.home.statusWaited': ['已等待 {seconds} 秒', 'Waited {seconds}s'],
    'launcher.home.retryStart': ['重试启动', 'Retry start'],
    'launcher.home.startingBusy': ['启动中…', 'Starting…'],
    'launcher.home.startingAria': ['正在启动桌面端…', 'Starting Desktop…'],
    'launcher.home.stoppingBusy': ['关闭中…', 'Stopping…'],
    'launcher.home.stoppingAria': ['正在停止桌面端…', 'Stopping the desktop app…'],
    'launcher.home.checkingUpdate': ['正在检查更新…', 'Checking for updates…'],
    'launcher.home.noUpdate': ['暂无更新', 'No updates'],
    'launcher.home.updateAvailableLine': ['可更新至 v{latest}{current}', 'Update available: v{latest}{current}'],
    'launcher.home.updateCurrentSuffix': ['（当前 v{current}）', ' (current v{current})'],

    'launcher.center.available': ['可更新至 {version}（当前 v{current}）', 'Update available: {version} (current v{current})'],
    'launcher.center.downloading': ['正在下载 {version}{percent}', 'Downloading {version}{percent}'],
    'launcher.center.paused': ['{version} 下载已暂停{percent}', '{version} download paused{percent}'],
    'launcher.center.verifying': ['正在验证 {version}', 'Verifying {version}'],
    'launcher.center.ready': ['{version} 可安装', '{version} ready'],
    'launcher.center.installing': ['正在安装 {version}', 'Installing {version}'],
    'launcher.center.error': ['{version} 更新未完成', '{version} update incomplete'],
    'launcher.center.actionProgress': ['查看进度', 'View progress'],
    'launcher.center.actionView': ['查看', 'View'],
    'launcher.center.actionReason': ['查看原因', 'View details'],

    'launcher.progress.installTitle': ['安装进度', 'Install progress'],
    'launcher.progress.updateNotesTitle': ['更新说明', 'Release notes'],
    'launcher.route.unverifiedNote': ['{label}：待验证，暂不可用', '{label}: unverified, unavailable'],
    'launcher.route.unverifiedDesc': ['（待验证，暂不可用）', ' (Unverified, unavailable)'],

    'launcher.versions.foundNew': ['发现新版本 {version}', 'Update available: {version}'],
    'launcher.versions.noReleases': ['暂无可列出的正式版。', 'No releases available.'],
    'launcher.versions.latest': ['最新', 'Latest'],
    'launcher.versions.current': ['当前', 'Current'],
    'launcher.versions.prerelease': ['预发布', 'Pre-release'],
    'launcher.versions.noInstaller': ['无安装包', 'No installer'],
    'launcher.versions.unavailable': ['不可用', 'Unavailable'],
    'launcher.versions.running': ['运行中', 'Running'],
    'launcher.versions.installed': ['已安装', 'Installed'],
    'launcher.versions.currentlyRunningThis': ['当前运行版本', 'Running'],
    'launcher.versions.currentlyInstalledThis': ['当前已安装', 'Installed'],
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
