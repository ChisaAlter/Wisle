import type { Locale } from '@/i18n';

const ERROR_LABELS_ZH: Record<string, string> = {
  'missing-tag': '缺少版本号，请刷新版本列表后重试。',
  'release-not-found': '未找到该版本的发布信息，请刷新版本列表。',
  'no-installer': '该版本没有可用的安装包，请选择其他版本。',
  'confirmed-release-unavailable': '所选版本已不可用，请刷新版本列表后重试。',
  'slim-import-unsupported': '精简启动器无法在桌面端运行时导入，请打开完整版桌面端操作。',
  'import-in-progress': '已有导入任务进行中，请稍后重试。',
  'import-recovery-blocked': '存在未完成的导入任务，请先完成恢复再试。',
  'maintenance-in-progress': '后台维护任务进行中，请稍后重试。',
  'desktop-still-running': '桌面端仍在运行，请从托盘退出后重试。',
  'runtime-not-installed': '未检测到已安装的桌面端，请先在首页安装。',
  'runtime-exe-missing': '桌面端程序文件缺失，请重新安装。',
  'runtime-exited': '桌面端启动后立即退出，请到「设置 → 维护与插件排查」查看原因。',
  'runtime-never-started': '桌面端未能启动，请稍后重试。',
  'runtime-spawn-failed': '无法启动桌面端，请重新安装 Wisle 后重试。',
  'runtime-busy': '桌面端正在运行，请先停止后再试。',
  'desktop-only': '该操作需要在桌面端内完成。',
  'no-peer': '桌面端版本过旧，请从托盘退出桌面端后重试。',
  'peer-unreachable': '无法联系运行中的桌面端，请从其托盘菜单退出后重试。',
  'peer-cancelled': '已在桌面端取消该操作。',
  cancelled: '已取消。',
  busy: '桌面端正在处理任务，请稍后重试。',
  'suspects-changed': '插件排查结果已变化，请查看最新结果后重新确认。',
  'operation-in-progress': '已有其他操作进行中，请稍后重试。',
  'config-unreadable': '无法读取桌面端配置，已停止恢复。请检查配置文件和权限后重试。',
  'config-write-failed': '无法写入配置文件，请检查权限后重试。',
  'verify-failed': '配置写入验证失败，请重试。',
  'stop-failed': '停止桌面端失败，请稍后重试。',
  DSH_STOP_FAILED: '停止桌面端失败，请关闭其他占用程序后重试。',
  PROCESS_TREE_STOP_FAILED: '结束相关进程超时，请重启电脑后重试。',
  'protection-busy': '桌面端正在执行保护检查或退出操作，请稍后重试。',
  'shutdown-committed': '应用正在退出，操作已取消。',
  'not-an-import-operation': '当前运行的并非导入任务，无法取消。',
  'not-current-operation': '该导入任务已结束，无法取消。',
  'delta-not-found': '没有可用的增量包，请改用完整下载。',
  'delta-asset-missing': '该版本未提供适用于当前版本的增量包，请改用完整下载。',
  'delta-unverified': '该增量包缺少校验文件，无法验证，请改用完整下载。',
  'executable-renamed': '此版本变更了主程序文件名，无法使用增量包，请改用完整下载。',
  'unsupported-package': '当前安装方式不支持增量更新，请改用完整下载或重新安装。',
  'no-installed-base': '未检测到已安装的桌面端，无法执行增量更新。',
  'base-mismatch': '本机桌面端版本与增量包基础版本不匹配，请改用完整下载。',
  'install-in-progress': '已有安装任务正在进行，请等待完成后再试。',
  'installer-failed': '安装程序未能正常完成，请检查安装向导或系统安全提示后重试。',
  'unbound-target-version': '无法确定目标版本，已取消安装。请重新检查更新。',
  'source-run-no-install': '源码模式不支持直接卸载，请在系统应用管理中卸载 Wisle。',
  'uninstaller-not-found': '未找到卸载程序，请在系统应用管理中卸载 Wisle。',
  'target-not-installed': '未检测到已安装的 Wisle 桌面端。',
  'dshd/drain-timeout': '桌面端任务未在 30 秒内结束，已取消操作，请稍后重试。',
  'dshd/lock-held': '桌面端正在执行其他关闭或更新操作，请稍后重试。',
  preset: '桌面预置插件不可移除。',
  'official-template': '官方模板插件不可禁用。',
  'desktop-builtin': '桌面内置组件不可禁用。',
  'missing-name': '缺少插件名称。',
  'missing-names': '缺少插件名称。',
  'invalid-id': '组件标识无效，请刷新组件列表后重试。',
  'unknown-component': '没有找到这个组件，请刷新组件列表后重试。',
  'unknown-version': '没有该版本可供安装，请刷新版本列表后重试。',
  'already-installed': '组件已安装，请通过更新升级。',
  'not-installed': '组件尚未安装，请先安装。',
  'spawn-failed': '组件启动失败，请查看组件日志或重新安装组件。',
  'early-exit': '组件启动后立即退出，详见组件日志。',
  'payload-missing': '组件文件缺失，请重新安装。',
  'no-newer-version': '已是最新版本。',
  'nothing-to-rollback': '没有可恢复的上一版本。',
  'rollback-payload-missing': '上一版本已被清理，无法恢复。',
};

const ERROR_LABELS_EN: Record<string, string> = {
  'missing-tag': 'Missing release version. Refresh the version list and retry.',
  'release-not-found': 'Release info not found. Refresh the version list.',
  'no-installer': 'No installer available for this version. Choose another.',
  'confirmed-release-unavailable': 'Selected version is no longer available. Refresh and retry.',
  'slim-import-unsupported': 'Slim launcher cannot import while Desktop is running. Use Wisle Desktop.',
  'import-in-progress': 'Another import is already in progress. Try again shortly.',
  'import-recovery-blocked': 'An incomplete import requires recovery first.',
  'maintenance-in-progress': 'A maintenance task is running. Try again shortly.',
  'desktop-still-running': 'Desktop is still running. Quit it from the tray and retry.',
  'runtime-not-installed': 'Desktop is not installed. Install it from Home first.',
  'runtime-exe-missing': 'Desktop executable is missing. Please reinstall.',
  'runtime-exited': 'Desktop exited immediately after launch. Check Settings → Maintenance & Plugin Diagnostics.',
  'runtime-never-started': 'Desktop failed to start. Try again.',
  'runtime-spawn-failed': 'Could not launch Desktop. Reinstall Wisle and retry.',
  'runtime-busy': 'Desktop is running. Stop it before retrying.',
  'desktop-only': 'This action must be performed inside Desktop.',
  'no-peer': 'Desktop version is too old. Quit it from the tray and retry.',
  'peer-unreachable': 'Cannot reach running Desktop. Quit it from the tray menu and retry.',
  'peer-cancelled': 'Cancelled in Desktop.',
  cancelled: 'Cancelled.',
  busy: 'Desktop is busy. Try again shortly.',
  'suspects-changed': 'Plugin diagnostics changed. Review the latest results and confirm again.',
  'operation-in-progress': 'Another operation is in progress. Try again shortly.',
  'config-unreadable': 'Could not read Desktop config. Check file permissions and retry.',
  'config-write-failed': 'Could not write config file. Check permissions and retry.',
  'verify-failed': 'Config verification failed. Try again.',
  'stop-failed': 'Failed to stop Desktop. Try again.',
  DSH_STOP_FAILED: 'Failed to stop Desktop. Close conflicting processes and retry.',
  PROCESS_TREE_STOP_FAILED: 'Timed out stopping related processes. Restart your computer and retry.',
  'protection-busy': 'Desktop is executing a shutdown or protection check. Try again shortly.',
  'shutdown-committed': 'Application is exiting; operation cancelled.',
  'not-an-import-operation': 'No active import task to cancel.',
  'not-current-operation': 'This import task has already finished.',
  'delta-not-found': 'No delta package available. Use the full download instead.',
  'delta-asset-missing': 'No delta package matches your current version. Use the full download.',
  'delta-unverified': 'Delta package lacks checksum verification. Use the full download.',
  'executable-renamed': 'Executable name changed in this release. Use the full download.',
  'unsupported-package': 'Delta updates are unsupported for this install type. Use the full download.',
  'no-installed-base': 'No installed Desktop detected for delta update.',
  'base-mismatch': 'Installed version does not match delta base. Use the full download.',
  'install-in-progress': 'An installation is already running. Wait for it to finish.',
  'installer-failed': 'Installer did not complete. Check the wizard or OS prompts and retry.',
  'unbound-target-version': 'Target version could not be confirmed. Check for updates again.',
  'source-run-no-install': 'Source mode cannot uninstall directly. Use system settings.',
  'uninstaller-not-found': 'Uninstaller not found. Remove Wisle from system settings.',
  'target-not-installed': 'Wisle Desktop is not installed.',
  'dshd/drain-timeout': 'Desktop tasks did not finish within 30s. Try again shortly.',
  'dshd/lock-held': 'Desktop is performing another update or shutdown. Try again shortly.',
  preset: 'Preset plugins cannot be removed.',
  'official-template': 'Official template plugins cannot be disabled.',
  'desktop-builtin': 'Built-in desktop components cannot be disabled.',
  'missing-name': 'Missing plugin name.',
  'missing-names': 'Missing plugin names.',
  'invalid-id': 'Invalid component ID. Refresh and retry.',
  'unknown-component': 'Component not found. Refresh and retry.',
  'unknown-version': 'Version not found for installation. Refresh and retry.',
  'already-installed': 'Component is already installed. Use Update instead.',
  'not-installed': 'Component is not installed yet.',
  'spawn-failed': 'Component failed to start. Check logs or reinstall.',
  'early-exit': 'Component exited immediately after launch. Check logs.',
  'payload-missing': 'Component files are missing. Please reinstall.',
  'no-newer-version': 'Already up to date.',
  'nothing-to-rollback': 'No previous version available to restore.',
  'rollback-payload-missing': 'Previous version was cleaned up and cannot be restored.',
};

const UNREACHABLE_SERVER = /ENOTFOUND|EAI_AGAIN|getaddrinfo|^(?:TypeError:\s*)?(?:fetch failed|failed to fetch)$/i;

const PATTERNS_ZH: Array<[RegExp, string]> = [
  [/ERR_MODULE_NOT_FOUND|Cannot find (?:module|package)/i, '桌面端运行组件文件缺失，请重新安装 Wisle。'],
  [/startup failed:\s*\d+\s+required plugins?\s+did not activate/i, '桌面端核心插件启动失败，请重新安装 Wisle 或查看日志。'],
  [/Desktop host exited unexpectedly/i, '桌面端服务异常退出，请重试或到「设置 → 维护与插件排查」查看原因。'],
  [/too many redirects/i, '下载跳转次数过多，请检查网络或更换下载线路。'],
  [/404|not found/i, '下载资源不存在（404），请刷新版本列表后重试。'],
  [UNREACHABLE_SERVER, '无法连接下载服务器，请检查网络后重试。'],
  [/ETIMEDOUT|ECONNRESET|ECONNREFUSED|socket hang up|timed? ?out/i, '连接超时或被中断，请检查网络后重试。'],
  [/checksum|sha-?256|hash mismatch/i, '下载文件校验失败，已删除该文件，请重试。'],
  [/EPERM|EBUSY|EACCES/i, '文件被占用或没有权限，请关闭相关程序后重试。'],
  [/ENOSPC/i, '磁盘空间不足，请清理后重试。'],
];

const PATTERNS_EN: Array<[RegExp, string]> = [
  [/ERR_MODULE_NOT_FOUND|Cannot find (?:module|package)/i, 'Desktop runtime module missing. Please reinstall Wisle.'],
  [/startup failed:\s*\d+\s+required plugins?\s+did not activate/i, 'Required desktop plugins failed to start. Reinstall or check logs.'],
  [/Desktop host exited unexpectedly/i, 'Desktop service exited unexpectedly. Retry or inspect Settings → Maintenance & Plugin Diagnostics.'],
  [/too many redirects/i, 'Too many download redirects. Check network or switch route.'],
  [/404|not found/i, 'Download resource not found (404). Refresh releases and retry.'],
  [UNREACHABLE_SERVER, 'Cannot reach download server. Check your network and retry.'],
  [/ETIMEDOUT|ECONNRESET|ECONNREFUSED|socket hang up|timed? ?out/i, 'Connection timed out or reset. Check your network and retry.'],
  [/checksum|sha-?256|hash mismatch/i, 'Download checksum mismatch. File removed; please retry.'],
  [/EPERM|EBUSY|EACCES/i, 'File busy or permission denied. Close conflicting apps and retry.'],
  [/ENOSPC/i, 'Insufficient disk space. Free up space and retry.'],
];

function compactLine(raw: string, maxLen = 200): string {
  const lines = String(raw ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !/^at\s+\S/.test(line));
  const picked = (lines[0] || String(raw ?? '').trim()).replace(/\s+/g, ' ').trim();
  if (!picked) return '';
  return picked.length > maxLen ? `${picked.slice(0, maxLen - 1).trimEnd()}…` : picked;
}

export function formatError(input: unknown, locale: Locale, fallback?: string): string {
  const labels = locale === 'en' ? ERROR_LABELS_EN : ERROR_LABELS_ZH;
  const patterns = locale === 'en' ? PATTERNS_EN : PATTERNS_ZH;
  const defaultFallback = fallback ?? (locale === 'en' ? 'Operation failed. Try again.' : '操作失败，请重试。');

  const obj = input && typeof input === 'object' ? (input as Record<string, unknown>) : null;
  const code = obj ? String(obj.error ?? obj.code ?? '') : '';
  let text = typeof input === 'string' ? input : String(obj?.message ?? '');
  text = text
    .replace(/^Error invoking remote method '[^']*':\s*/i, '')
    .replace(/^Error:\s*/, '')
    .trim();

  if (labels[text]) return labels[text];
  for (const [pattern, label] of patterns) {
    if (pattern.test(text)) return label;
  }
  const concise = compactLine(text, 200);
  // Backend and platform errors may contain untranslated Chinese prose. Never
  // leak that raw copy into the English launcher; use the localized fallback.
  if (locale === 'en' && /[\u3400-\u9fff]/u.test(concise)) {
    return labels[code] ?? defaultFallback;
  }
  if (concise && !/^[A-Za-z][\w./:-]*$/.test(concise)) {
    return concise;
  }
  if (labels[code]) return labels[code];
  return defaultFallback;
}

export function importFailureLabel(error: string, locale: Locale): string {
  const zhMap: Record<string, string> = {
    'missing-from-source': '扫描后来源已变化，未找到此插件。',
    'missing-installer': '当前环境无法重新安装插件，请检查桌面端后重试。',
    'target-profile-unreadable': '无法读取桌面插件清单，未替换已有插件。',
    'installer-no-result': '安装程序未确认安装结果，请检查安装是否完成。',
    'invalid-settings-yaml': '设置文件格式错误，未写入这组配置。',
    'invalid-credentials-yaml': '凭据文件格式错误，未写入这组配置。',
    'unsupported-setting': '此设置含脚本、别名或不支持的格式。',
    'invalid-mcp-yaml': 'MCP 配置格式错误，未写入这组配置。',
    'import-destination-changed': '导入时目标文件有更新，已保留外部修改。',
    'config-recovery-required': '配置写入尚未完成，请重启桌面端后重试。',
  };
  const enMap: Record<string, string> = {
    'missing-from-source': 'Plugin disappeared from source after scan.',
    'missing-installer': 'Plugin installer unavailable in this environment.',
    'target-profile-unreadable': 'Could not read Desktop plugin manifest; existing plugins kept.',
    'installer-no-result': 'Installer did not confirm completion.',
    'invalid-settings-yaml': 'Invalid settings YAML; skipped.',
    'invalid-credentials-yaml': 'Invalid credentials YAML; skipped.',
    'unsupported-setting': 'Setting uses scripts, aliases, or unsupported format.',
    'invalid-mcp-yaml': 'Invalid MCP YAML; skipped.',
    'import-destination-changed': 'Destination changed during import; external edits preserved.',
    'config-recovery-required': 'Config write incomplete; restart Desktop and retry.',
  };
  const map = locale === 'en' ? enMap : zhMap;
  if (Object.prototype.hasOwnProperty.call(map, error)) return map[error];
  if (/^(?:EPERM|EBUSY|EACCES)\b/.test(error)) {
    return locale === 'en'
      ? 'File is busy or permission denied.'
      : '文件被占用或无权读写，请检查权限后重试。';
  }
  if (/^ENOSPC\b/.test(error)) {
    return locale === 'en' ? 'Insufficient disk space.' : '目标磁盘空间不足，请清理后重试。';
  }
  if (locale === 'en' && /[\u3400-\u9fff]/u.test(error)) return 'Import failed. Try again.';
  return error || (locale === 'en' ? 'Failed' : '失败');
}

export function importRefusalLabel(error: string, locale: Locale): string {
  const zhMap: Record<string, string> = {
    'slim-import-unsupported': '精简启动器无法在桌面端运行时导入，请打开完整桌面端操作。',
    'import-recovery-blocked': '存在未完成的导入任务，请重启桌面端完成恢复后再试。',
    'ambiguous-destination': '所选技能有同名文件夹冲突，请取消冲突项后重试。',
    'transaction-needs-recovery': '导入替换失败，请重启桌面端完成恢复后再导入。',
    'import-cleanup-pending': '数据已导入，旧文件还被占用，重启后会自动清理。',
    'shutdown-committed': '应用正在退出，导入已取消。',
    'import-in-progress': '已有导入任务进行中，请等待完成后再试。',
  };
  const enMap: Record<string, string> = {
    'slim-import-unsupported': 'Slim launcher cannot import while Desktop is running. Use Wisle Desktop.',
    'import-recovery-blocked': 'Incomplete import task detected. Restart Desktop to recover first.',
    'ambiguous-destination': 'Selected skills share a conflicting name. Uncheck duplicates and retry.',
    'transaction-needs-recovery': 'Import replacement failed. Restart Desktop to recover first.',
    'import-cleanup-pending': 'Data imported; old files remain locked and will clear after restart.',
    'shutdown-committed': 'App is exiting; import cancelled.',
    'import-in-progress': 'Another import is already running. Try again later.',
  };
  const map = locale === 'en' ? enMap : zhMap;
  if (locale === 'en' && /[\u3400-\u9fff]/u.test(error)) return 'Import did not finish. Try again.';
  return map[error] || (locale === 'en' ? 'Import did not finish. Try again.' : '导入未完成，请重试。');
}
