'use strict';

// Progress messages and the final result share the import category labels.
/** @param {unknown} rows @param {string} status */
function countStatus(rows, status) {
  return (Array.isArray(rows) ? rows : []).filter((row) => row.status === status).length;
}

/** @type {Record<string, string>} */
const IMPORT_PHASE_LABELS = {
  sessions: '会话',
  attachments: '附件',
  skills: '技能',
  plugins: '插件',
  mcp: 'MCP',
  settings: '设置',
  credentials: '凭据引用',
  presets: '预设',
};

/** @param {any} payload */
function importProgressText(payload) {
  if (!payload || typeof payload !== 'object') return '';
  if (payload.phase === 'done') return '导入完成。';
  if (payload.phase === 'cancelled') return '已取消。';
  if (payload.phase === 'blocked') return '导入被阻止：存在未完成的数据导入任务需要恢复。';
  const label = IMPORT_PHASE_LABELS[payload.phase];
  if (!label) return '';
  const item = payload.rel || payload.id || payload.name || payload.ref || '';
  return `正在导入${label} ${payload.done}/${payload.total}${item ? `：${item}` : ''}`;
}

/** @param {any} rows @param {string} label @param {string} verb @param {string} [copied] */
function summarizeCategory(rows, label, verb, copied = 'copied') {
  const totals = [[copied, verb], ['skipped', '跳过'], ['rejected', '拒绝']]
    .map(([status, action]) => {
      const count = countStatus(rows, status);
      return count ? action + ' ' + count : '';
    }).filter(Boolean);
  return totals.length ? label + ' ' + totals.join(' · ') : '';
}

/** @type {Record<string,string>} */
const IMPORT_FAILURE_LABELS = {
  'missing-from-source': '扫描后来源已变化，未找到此插件。',
  'missing-installer': '当前环境不能重新安装插件。',
  'target-profile-unreadable': '无法读取桌面插件清单，未替换已有插件。',
  'installer-no-result': '安装程序没有确认安装结果。',
  'invalid-settings-yaml': '设置文件格式错误，未写入这组配置。',
  'invalid-credentials-yaml': '密钥文件格式错误，未写入这组配置。',
  'unsupported-setting': '此设置含脚本、别名或不支持的格式。',
  'invalid-mcp-yaml': 'MCP 配置格式错误，未写入这组配置。',
  'import-destination-changed': '导入时目标文件有更新，已保留外部修改。',
  'config-recovery-required': '配置写入尚未完成，需先恢复。',
};

/** @param {any} result */
function collectFailedImportItems(result) {
  /** @type {Map<string, string[]>} */
  const groups = new Map();
  for (const key of ['sessions', 'skills', 'plugins', 'mcp', 'settings', 'credentials', 'presets']) {
    for (const row of Array.isArray(result[key]) ? result[key] : []) {
      if (row && row.status === 'failed') {
        const label = key === 'settings' ? SETTING_LABELS[row.id] : '';
        const reason = importFailureLabel(row.error);
        const names = groups.get(reason) || [];
        names.push(label || row.rel || row.id || row.name || row.ref || '项');
        groups.set(reason, names);
      }
    }
  }
  return [...groups].slice(0, 8).map(([reason, names]) => {
    const label = names.slice(0, 4).join('、') + (names.length > 4 ? '等 ' + names.length + ' 项' : '');
    return label + '：' + reason;
  });
}

/** @param {string} [error] */
function importFailureLabel(error = '') {
  if (Object.hasOwn(IMPORT_FAILURE_LABELS, error)) return IMPORT_FAILURE_LABELS[error];
  if (/^(?:EPERM|EBUSY|EACCES)\b/.test(error)) {
    return error.includes('.credentials.yaml')
      ? '密钥文件被占用或无权读写，本次配置未写入。'
      : '文件被占用或无权读写，请检查文件权限后重试。';
  }
  if (/^ENOSPC\b/.test(error)) return '目标磁盘空间不足。';
  return error || '失败';
}

/** @param {any} result */
function summarizeImport(result) {
  if (!result) return '没有返回结果。';
  if (result.cancelled) return '导入已取消。已复制的内容将保留，下次可按原规则继续导入（已存在的项目会自动跳过）。';
  if (result.empty) return '未选择任何项，没有写入数据。';
  /** @type {Record<string, string>} */
  const refusalLabels = {
    'slim-import-unsupported': '当前为精简启动器：无法安全地停止并隔离正在运行的桌面端，导入已拒绝。请打开完整桌面端启动器执行导入。',
    'import-recovery-blocked': '检测到未完成的数据导入任务，已阻止本次导入以免破坏数据。请先重启桌面端让恢复流程完成，或检查导入目录中的残留任务。',
    'ambiguous-destination': '所选技能存在同名目标目录且来自不同来源，必须每个目标只保留一个来源。请取消其中冲突项后重试。',
    'transaction-needs-recovery': '导入过程中发生需要人工恢复的替换失败，已停止后续写入。请重启桌面端完成恢复后再导入。',
    'shutdown-committed': '应用正在退出，导入已取消。',
    'import-in-progress': '已有导入任务进行中。',
  };
  const attachments = typeof result.attachments === 'string' ? result.attachments : '';
  const lines = [
    summarizeCategory(result.sessions, '会话', '已复制'),
    summarizeCategory(result.skills, '技能', '已复制'),
    summarizeCategory(result.plugins, '插件', '已安装', 'installed'),
    summarizeCategory(result.mcp, 'MCP', '已写入'),
    summarizeCategory(result.settings, '设置', '已写入'),
    summarizeCategory(result.credentials, '凭据引用', '已同步'),
    summarizeCategory(result.presets, '预设', '已复制'),
    attachments === 'copied' ? '附件：已合并' : '',
  ].filter(Boolean);
  const totalFailed = ['sessions', 'skills', 'plugins', 'mcp', 'settings', 'credentials', 'presets']
    .reduce((n, key) => n + countStatus(result[key], 'failed'), 0)
    + (attachments.startsWith('failed:') ? 1 : 0);
  const missing = ['sessions', 'skills', 'mcp', 'settings', 'presets']
    .reduce((n, key) => n + countStatus(result[key], 'missing'), 0);
  const issues = [];
  if (result.error) issues.push(refusalLabels[result.error] || '导入未完成。');
  if (totalFailed) {
    issues.push('共 ' + totalFailed + ' 项失败，来源文件未修改。', ...collectFailedImportItems(result));
    if (attachments.startsWith('failed:')) issues.push('附件：' + importFailureLabel(attachments.slice(7)));
  } else if (result.ok === false && !result.error) {
    issues.push('导入未完成，来源文件未修改。');
  }
  if (missing) issues.push(`来源中已找不到 ${missing} 项，未导入。`);
  const unresolved = (result.credentials || []).filter((/** @type {any} */ row) => row.status === 'missing' || row.status === 'unsupported');
  if (unresolved.length) {
    issues.push(`来源未提供可复制的凭据：${unresolved.map((/** @type {any} */ row) => row.ref).join('、')}。请在模型设置中检查连接。`);
  }
  if (!issues.length) issues.push('导入完成。');
  if (result.kernelStopped) issues.push('桌面端已停止，请在首页重新启动。');
  if (lines.length) issues.push(lines.join('；'));
  return issues.join('\n');
}
