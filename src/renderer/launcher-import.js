'use strict';

// 导入页：扫描、分组渲染与勾选状态。
// 启动器按功能拆分的经典脚本：与页面其余脚本共享同一全局作用域，跨文件函数与状态在调用时解析。

/** @type {string | undefined} */
let importSourceHome;
/** @type {string} */
let importSourcePreset = 'dsh';
/** @type {string[]} */
const extraSkillDirs = [];

function skillSourceLabel(source) {
  if (source === 'home') {
    return '官方技能目录';
  }
  if (source === 'agents') {
    return '用户技能目录';
  }
  if (typeof source === 'string' && source.startsWith('ide')) {
    return '外部 IDE 技能目录';
  }
  return '额外目录';
}

function pluginSkipLabel(reason) {
  if (reason === 'template') {
    return '官方模板';
  }
  if (reason === 'dropped') {
    return '已下架';
  }
  if (reason === 'local-spec') {
    return '本地依赖';
  }
  if (reason === 'unsupported') {
    return '暂不支持';
  }
  return reason || '跳过';
}

function checkedValues(name) {
  return [...document.querySelectorAll(`input[name="${name}"]:checked:not(:disabled)`)].map((node) => node.value);
}

/** @param {string} name */
function setGroupChecked(name, on) {
  document.querySelectorAll(`input[name="${name}"]:not(:disabled)`).forEach((node) => {
    /** @type {HTMLInputElement} */ (node).checked = Boolean(on);
  });
}

const IMPORT_CATS = {
  sessions: { name: 'session-rel', hint: '按目录分组' },
  skills: { name: 'skill-id', hint: '官方、用户与额外目录' },
  plugins: { name: 'plugin-name', hint: '重新安装（不复制依赖）' },
  mcp: { name: 'mcp-id', hint: '按 ID 合并（隐藏密钥）' },
  settings: { name: 'setting-id', hint: '按项导入（仅同步关联凭据）' },
  presets: { name: 'preset-id', hint: '按目录复制' },
};

/** @type {Record<string, string>} */
const SETTING_LABELS = {
  'invalid-settings': '设置文件无法解析',
  'llm-deepseek': 'DeepSeek 模型与提供商',
  'llm-pi-ai': '自定义模型提供商',
  'agent-default-model': '默认模型',
  'vision-fallback': '视觉回退模型',
  'ui-theme': '主题与外观',
  'agents-md': '全局指令 AGENTS.md',
};

function settingRowMeta(row) {
  if (row.id === 'agents-md') {
    return '保留原文';
  }
  if (row.id === 'invalid-settings') return '设置文件异常，仍可导入其他项';
  if (row.unsupported) return '格式暂不支持';
  const from = row.active ? '当前配置' : '旧版配置';
  const refs = Array.isArray(row.credentialRefs) ? row.credentialRefs : [];
  return refs.length ? from + ' · 关联凭据 ' + refs.join('、') : from;
}

let importCat = 'sessions';
let importHomeDir = '';
let importListRendered = false;
let attachmentsTouched = false;
let importBusy = false;

function isSlimImportBlocked() {
  return typeof lastStatus !== 'undefined' && lastStatus?.launcherPackage === true;
}

/** @param {boolean} [busy] */
function renderExtraSkillDirs(busy = importBusy) {
  const list = $('import-extra-skill-dirs');
  const summary = $('import-skill-roots');
  if (summary) {
    summary.hidden = extraSkillDirs.length === 0;
    summary.textContent = extraSkillDirs.length
      ? `额外技能目录 ${extraSkillDirs.length} 个`
      : '';
  }
  if (!list) {
    return;
  }
  list.hidden = extraSkillDirs.length === 0;
  mount(list, ...extraSkillDirs.map((dir) => h('li', { class: 'import-extra-dir' },
    h('span', { class: 'import-extra-dir-path', title: dir }, dir),
    h('button', {
      type: 'button',
      class: 'ghost small',
      dataset: { removeSkillDir: dir },
      disabled: busy || undefined,
      'aria-label': `移除额外技能目录 ${dir}`,
    }, '移除'))));
}

function isSlimDesktopInstalled() {
  return lastStatus?.installed?.registeredInstall !== false;
}

function syncImportSlimState() {
  const slim = isSlimImportBlocked();
  const desktopInstalled = isSlimDesktopInstalled();
  const panel = $('panel-import');
  if (panel) {
    panel.classList.toggle('is-slim-preview', slim);
  }
  const lede = $('import-lede');
  if (lede) {
    lede.textContent = slim
      ? lt('launcher.import.previewLede', '仅预览 · 请在完整桌面端执行导入')
      : lt('launcher.import.lede', '选择导入项（不修改原文件，不复制工作区）');
  }
  const note = $('import-slim-note');
  if (note) {
    note.hidden = !slim || !desktopInstalled;
  }
  const boardBody = $('import-board-body');
  if (boardBody) {
    boardBody.querySelectorAll('input[type="checkbox"]').forEach((raw) => {
      const node = /** @type {HTMLInputElement} */ (raw);
      if (slim) {
        if (!node.disabled) {
          node.dataset.slimDisabled = '1';
          node.disabled = true;
        }
        node.hidden = true;
      } else {
        if (node.dataset.slimDisabled === '1') {
          delete node.dataset.slimDisabled;
          node.disabled = false;
        }
        node.hidden = false;
      }
    });
  }
  for (const id of ['import-overwrite', 'import-attachments', 'btn-import-select-all', 'btn-import-select-none']) {
    const el = /** @type {HTMLInputElement | HTMLButtonElement | null} */ ($(id));
    if (!el) continue;
    el.disabled = slim || importBusy;
  }
  const attachmentsEl = /** @type {HTMLInputElement | null} */ ($('import-attachments'));
  if (slim && attachmentsEl) {
    attachmentsEl.checked = false;
  }
  const importRunBtn = /** @type {HTMLButtonElement | null} */ ($('btn-import'));
  if (importRunBtn) {
    importRunBtn.hidden = slim;
    if (!importBusy) {
      importRunBtn.disabled = slim;
    }
  }
  const footerHandoffBtn = /** @type {HTMLButtonElement | null} */ ($('btn-import-footer-handoff'));
  if (footerHandoffBtn) {
    footerHandoffBtn.hidden = !slim;
  }
  if (boardBody && $('import-sessions')) {
    syncSessionClusters();
    syncImportSummary();
  }
}

const IMPORT_COLLAPSE_AT = 8;

function sessionGroupKey(rel) {
  const text = String(rel || '');
  const slash = text.indexOf('/');
  return slash === -1 ? text : text.slice(0, slash);
}

function sessionItemTitle(rel) {
  const text = String(rel || '');
  const key = sessionGroupKey(text);
  return text.startsWith(`${key}/`) ? text.slice(key.length + 1) : text;
}

function shortenHomePath(cwd) {
  const home = String(importHomeDir || '').replace(/[/\\]+$/, '');
  const text = String(cwd || '');
  if (!text) {
    return '';
  }
  if (home && (text === home || text.startsWith(`${home}\\`) || text.startsWith(`${home}/`))) {
    const rest = text.slice(home.length).replace(/\\/g, '/');
    return rest ? `~${rest}` : '~';
  }
  return text.replace(/\\/g, '/');
}

function sessionGroupLabel(key, items) {
  const withCwd = (items || []).find((row) => row && row.cwd);
  if (withCwd && withCwd.cwd) {
    return shortenHomePath(withCwd.cwd);
  }
  if (key === '_no-cwd') {
    return '无工作区';
  }
  if (/^--.+--$/.test(key)) {
    return `工作区（${key.slice(2, -2)}）`;
  }
  return key || '未分组';
}

function sessionRowTitle(row) {
  return (row && (row.title || row.id)) || sessionItemTitle(row && row.rel);
}

function formatCreatedAt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    return '';
  }
  try {
    return new Date(n).toLocaleString();
  } catch {
    return '';
  }
}

function sessionRowMeta(row) {
  const notes = [];
  if (row.id) {
    notes.push(row.id);
  }
  const when = formatCreatedAt(row.createdAt);
  if (when) {
    notes.push(when);
  }
  if (row.mixedEncoding) {
    notes.push('字符编码异常');
  }
  if (row.unsupported) {
    notes.push('暂不支持');
  }
  if (row.compressedLog) {
    notes.push('未解析压缩记录');
  }
  return notes.join(' · ');
}

function countChecked(name) {
  return document.querySelectorAll(`input[name="${name}"]:checked:not(:disabled)`).length;
}

function countBoxes(name) {
  return document.querySelectorAll(`input[name="${name}"]`).length;
}

function showImportCat(name) {
  if (!IMPORT_CATS[name]) {
    return;
  }
  importCat = name;
  document.querySelectorAll('[data-import-cat]').forEach((button) => {
    const on = button.dataset.importCat === name;
    button.classList.toggle('is-active', on);
    button.setAttribute('aria-selected', on ? 'true' : 'false');
    button.tabIndex = on ? 0 : -1;
  });
  document.querySelectorAll('[data-import-pane]').forEach((pane) => {
    const on = pane.dataset.importPane === name;
    pane.classList.toggle('is-active', on);
    pane.hidden = !on;
  });
  $('import-board-hint').textContent = IMPORT_CATS[name].hint;
}

function syncImportSummary() {
  const slim = isSlimImportBlocked();
  const sessionsTotal = countBoxes('session-rel');
  const skillsTotal = countBoxes('skill-id');
  const pluginsTotal = countBoxes('plugin-name');
  const mcpTotal = countBoxes('mcp-id');
  const settingsTotal = countBoxes('setting-id');
  const presetsTotal = countBoxes('preset-id');
  const sessionsChecked = countChecked('session-rel');
  const skillsChecked = countChecked('skill-id');
  const pluginsChecked = countChecked('plugin-name');
  const mcpChecked = countChecked('mcp-id');
  const settingsChecked = countChecked('setting-id');
  const presetsChecked = countChecked('preset-id');
  $('import-sessions-count').textContent = slim ? String(sessionsTotal) : `${sessionsChecked}/${sessionsTotal}`;
  $('import-skills-count').textContent = slim ? String(skillsTotal) : `${skillsChecked}/${skillsTotal}`;
  $('import-plugins-count').textContent = slim ? String(pluginsTotal) : `${pluginsChecked}/${pluginsTotal}`;
  $('import-mcp-count').textContent = slim ? String(mcpTotal) : `${mcpChecked}/${mcpTotal}`;
  $('import-settings-count').textContent = slim ? String(settingsTotal) : `${settingsChecked}/${settingsTotal}`;
  $('import-presets-count').textContent = slim ? String(presetsTotal) : `${presetsChecked}/${presetsTotal}`;
  // Selection counts live on their own line — they must never overwrite the
  // persistent terminal summary in #import-result.
  const selLine = $('import-selection-line');
  if (selLine) {
    selLine.textContent = slim
      ? `已扫描 会话 ${sessionsTotal} · 技能 ${skillsTotal} · 插件 ${pluginsTotal} · MCP ${mcpTotal} · 设置 ${settingsTotal} · 预设 ${presetsTotal} · 仅预览`
      : `已选 会话 ${sessionsChecked} · 技能 ${skillsChecked} · 插件 ${pluginsChecked} · MCP ${mcpChecked} · 设置 ${settingsChecked} · 预设 ${presetsChecked}`;
  }
  const scope = $('import-scope');
  if (scope) {
    scope.textContent = [
      $('import-overwrite').checked
        ? '覆盖同名项与关联凭据 · 重装已选插件'
        : '保留同名项 · 跳过已装插件',
      $('import-attachments').checked
        ? `合并迁移全部附件（同名${$('import-overwrite').checked ? '覆盖' : '保留'}）`
        : '不含附件',
    ].join(' · ');
  }
}

function syncSessionClusters() {
  const host = $('import-sessions');
  host.querySelectorAll('[data-import-cluster]').forEach((input) => {
    const key = input.dataset.importCluster;
    const boxes = [...host.querySelectorAll('input[name="session-rel"]')]
      .filter((node) => !node.disabled && sessionGroupKey(node.value) === key);
    const selected = boxes.filter((node) => node.checked).length;
    input.checked = boxes.length > 0 && selected === boxes.length;
    input.indeterminate = selected > 0 && selected < boxes.length;
  });
}

function setSessionGroupExpanded(key, expanded) {
  const host = $('import-sessions');
  const fold = host.querySelector(`[data-import-fold="${CSS.escape(key)}"]`);
  if (fold) {
    fold.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    fold.classList.toggle('is-collapsed', !expanded);
  }
  host.querySelectorAll(`[data-import-group-item="${CSS.escape(key)}"]`).forEach((node) => {
    node.hidden = !expanded;
  });
}

function captureImportSelections() {
  if (!importListRendered) {
    return null;
  }
  return {
    'session-rel': new Set(checkedValues('session-rel')),
    'skill-id': new Set(checkedValues('skill-id')),
    'plugin-name': new Set(checkedValues('plugin-name')),
    'mcp-id': new Set(checkedValues('mcp-id')),
    'setting-id': new Set(checkedValues('setting-id')),
    'preset-id': new Set(checkedValues('preset-id')),
  };
}

function captureSessionFoldState() {
  const folded = new Map();
  $('import-sessions').querySelectorAll('[data-import-fold]').forEach((button) => {
    folded.set(button.dataset.importFold, button.getAttribute('aria-expanded') !== 'false');
  });
  return folded;
}

function shouldCheckImportItem(selections, name, value, defaultChecked) {
  if (!selections || !selections[name]) {
    return defaultChecked;
  }
  return selections[name].has(value);
}

/** @param {string} key @param {any[]} items @param {boolean} expanded @param {boolean} slimPackage */
function buildSessionClusterNode(key, items, expanded, slimPackage) {
  const enabled = slimPackage ? [] : items.filter((row) => !row.unsupported && !row.mixedEncoding);
  const label = sessionGroupLabel(key, items);
  return h('li', { class: 'import-cluster' },
    h('div', { class: 'import-cluster-head' },
      h('button', {
        type: 'button',
        class: `import-fold${expanded ? '' : ' is-collapsed'}`,
        dataset: { importFold: key },
        'aria-expanded': expanded ? 'true' : 'false',
        'aria-label': `折叠或展开分组：${label}`,
      },
        h('svg', { class: 'import-fold-icon', viewBox: '0 0 16 16', 'aria-hidden': 'true' },
          h('path', { fill: 'currentColor', d: 'M6.2 3.2 10.8 8 6.2 12.8 5.2 11.8 8.8 8 5.2 4.2z' }))),
      h('label', { class: 'check-row' },
        h('input', {
          type: 'checkbox',
          dataset: { importCluster: key, slimDisabled: slimPackage && items.some((row) => !row.unsupported && !row.mixedEncoding) ? '1' : undefined },
          checked: enabled.length ? true : undefined,
          disabled: enabled.length ? undefined : true,
          hidden: slimPackage || undefined,
        }),
        h('span', { class: 'row-main' },
          h('span', { class: 'row-title' }, label),
          h('span', { class: 'row-meta' }, `${items.length} 项`)))));
}

/** @param {string} key @param {any} row @param {boolean} expanded @param {boolean} slimPackage @param {any} selections */
function buildSessionRowNode(key, row, expanded, slimPackage, selections) {
  const unsupported = Boolean(row.unsupported || row.mixedEncoding);
  const disabled = unsupported || slimPackage;
  const checked = !disabled && shouldCheckImportItem(selections, 'session-rel', row.rel, true);
  const rowBadge = unsupported
    ? badge('不兼容', true)
    : (row.conflict ? badge('已存在') : null);
  return h('li', { class: 'import-item', dataset: { importGroupItem: key }, hidden: expanded ? undefined : true },
    h('label', { class: 'check-row' },
      h('input', {
        type: 'checkbox',
        name: 'session-rel',
        value: row.rel,
        dataset: { slimDisabled: slimPackage && !unsupported ? '1' : undefined },
        disabled: disabled || undefined,
        checked: checked || undefined,
        hidden: slimPackage || undefined,
      }),
      h('span', { class: 'row-main' },
        h('span', { class: 'row-title' }, sessionRowTitle(row), rowBadge),
        h('span', { class: 'row-meta' }, sessionRowMeta(row)))));
}

/** @param {any[]} rows @param {{ selections?: any, foldState?: Map<string, boolean>, slimPackage?: boolean }} [options] */
function renderSessionList(rows, options = {}) {
  const selections = options.selections;
  const foldState = options.foldState;
  const slimPackage = Boolean(options.slimPackage);
  const host = $('import-sessions');
  if (!rows.length) {
    mount(host, h('li', {}, h('span', { class: 'row-meta' }, '没有可列出的项。')));
    return;
  }
  /** @type {Map<string, any[]>} */
  const groups = new Map();
  for (const row of rows) {
    const key = sessionGroupKey(row.rel);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)?.push(row);
  }
  /** @param {any[]} items */
  const rank = (items) => (items.some((r) => r?.title) ? 2 : 0) + (items.some((r) => r?.cwd) ? 1 : 0);
  const groupEntries = [...groups.entries()].sort((left, right) => (
    rank(right[1]) - rank(left[1])
    || sessionGroupLabel(left[0], left[1]).localeCompare(sessionGroupLabel(right[0], right[1]), 'zh')
  ));
  /** @type {any[]} */
  const nodes = [];
  for (const [key, items] of groupEntries) {
    const expanded = foldState?.has(key) ? Boolean(foldState.get(key)) : items.length < IMPORT_COLLAPSE_AT;
    nodes.push(buildSessionClusterNode(key, items, expanded, slimPackage));
    for (const row of items) {
      nodes.push(buildSessionRowNode(key, row, expanded, slimPackage, selections));
    }
  }
  mount(host, ...nodes);
}

function renderCheckList(targetId, rows, options) {
  const host = $(targetId);
  const selections = options.selections;
  const slimPackage = Boolean(options.slimPackage);
  if (!rows.length) {
    mount(host, h('li', {}, h('span', { class: 'row-meta' }, '没有可列出的项。')));
    return;
  }
  mount(host, ...rows.map((row) => {
    const disabled = options.disabled(row);
    const defaultChecked = !disabled;
    const checked = !disabled && shouldCheckImportItem(selections, options.name, options.value(row), defaultChecked);
    const marks = typeof options.marks === 'function' ? options.marks(row) : null;
    const skipText = disabled ? options.skipLabel(row) : '';
    return h('li', {},
      h('label', { class: 'check-row' },
        h('input', {
          type: 'checkbox',
          name: options.name,
          value: options.value(row),
          disabled: disabled || undefined,
          checked: checked || undefined,
          hidden: slimPackage || undefined,
        }),
        h('span', { class: 'row-main' },
          h('span', { class: 'row-title' },
            options.title(row),
            skipText ? badge(skipText, true) : null,
            marks,
            !disabled && row.conflict ? badge('已存在') : null),
          h('span', { class: 'row-meta' }, options.meta(row)))));
  }));
}

function scanOptions() {
  return {
    sourcePreset: importSourcePreset,
    sourceHome: importSourcePreset === 'dsh' ? importSourceHome : undefined,
    extraSkillDirs: extraSkillDirs.slice(),
  };
}

/** @param {string} preset */
function setImportPreset(preset) {
  const next = ['dsh', 'cursor', 'claude', 'vscode'].includes(preset) ? preset : 'dsh';
  if (next === importSourcePreset) return;
  importSourcePreset = next;
  document.querySelectorAll('.import-preset-btn').forEach((btn) => {
    const active = /** @type {HTMLElement} */ (btn).dataset.importPreset === next;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  const pickSourceBtn = $('btn-pick-source');
  if (pickSourceBtn) {
    pickSourceBtn.hidden = next !== 'dsh';
  }
  if (next !== 'dsh' && importCat !== 'mcp' && importCat !== 'skills') {
    showImportCat('mcp');
  }
  void refreshImport({ silent: true });
}

/** @param {Array<{ preset: string, mcpCount?: number, skillDirCount?: number }>} [sources] */
function renderIdePresetCounts(sources) {
  if (!Array.isArray(sources)) return;
  for (const row of sources) {
    const el = $(`preset-count-${row.preset}`);
    if (!el) continue;
    const count = Number(row.mcpCount || 0) + Number(row.skillDirCount || 0);
    el.hidden = count <= 0;
    el.textContent = count > 0 ? String(count) : '';
  }
}

/** @param {any} scan @param {any[]} sessions @param {boolean} [slimPackage] */
function syncDefaultAttachments(scan, sessions, slimPackage = isSlimImportBlocked()) {
  const el = /** @type {HTMLInputElement | null} */ ($('import-attachments'));
  if (!el) return;
  if (slimPackage) {
    el.checked = false;
    return;
  }
  if (!attachmentsTouched) {
    el.checked = Boolean(scan?.hasAttachments) && sessions.some((row) => !row.unsupported && !row.mixedEncoding);
  }
}

async function refreshImport(options = {}) {
  const api = pageShell();
  if (!api) {
    return;
  }
  const btn = $('btn-scan');
  let showFeedback = options.silent !== true;
  const savedSelections = captureImportSelections();
  const foldState = captureSessionFoldState();
  if (btn.disabled) return;
  const restore = launcherButtonBusy(btn, '正在扫描…');
  try {
    const scan = await api.scanImport(scanOptions());
    renderIdePresetCounts(scan?.ideSources);
    importHomeDir = typeof scan?.homeDir === 'string' ? scan.homeDir : '';
    /** @type {Record<string, string>} */
    const presetLabels = { dsh: '官方旧版数据', cursor: 'Cursor', claude: 'Claude', vscode: 'VS Code' };
    const presetPrefix = importSourcePreset !== 'dsh' ? `[${presetLabels[importSourcePreset] || importSourcePreset}] ` : '';
    const sourceLine = scan?.sourceHome
      ? `${presetPrefix}${scan.sourceHome}${scan.sourceHasData ? '（有可导入数据）' : '（没有可导入数据）'}${scan.destEmpty ? '；桌面会话为空' : ''}`
      : '还没有扫描结果。';
    $('import-source').textContent = sourceLine;
    $('import-source').title = scan?.sourceHome || '';
    renderExtraSkillDirs();

    const slimPackage = isSlimImportBlocked();
    const sessions = Array.isArray(scan?.sessions) ? scan.sessions : [];
    const skills = Array.isArray(scan?.skills) ? scan.skills : [];
    const plugins = Array.isArray(scan?.plugins) ? scan.plugins : [];
    const mcp = Array.isArray(scan?.mcp) ? scan.mcp : [];
    const settings = Array.isArray(scan?.settings) ? scan.settings : [];
    const presets = Array.isArray(scan?.presets) ? scan.presets : [];
    const renderOptions = { selections: savedSelections, foldState, slimPackage };

    renderSessionList(sessions, renderOptions);
/** @param {any} row */
    renderCheckList('import-skills', skills, {
      name: 'skill-id',
      value: (/** @type {any} */ row) => row.id,
      title: (/** @type {any} */ row) => row.displayName || row.name,
      meta: (/** @type {any} */ row) => {
        const base = skillSourceLabel(row.source);
        if (Array.isArray(row.sourceCollision) && row.sourceCollision.length > 1) {
          const peers = row.sourceCollision.filter((/** @type {any} */ id) => id !== row.id).join('、');
          return `${base} · 同名冲突：与 ${peers} 写入同一目录，二者选其一`;
        }
        return base;
      },
      disabled: () => slimPackage,
      skipLabel: () => '',
      marks: (/** @type {any} */ row) => (Array.isArray(row.sourceCollision) && row.sourceCollision.length > 1
        ? badge('同名冲突', true)
        : null),
      selections: savedSelections,
      slimPackage,
    });
    renderCheckList('import-plugins', plugins, {
      name: 'plugin-name',
      value: (/** @type {any} */ row) => row.name,
      title: (/** @type {any} */ row) => row.name,
      meta: (/** @type {any} */ row) => {
        if (row.skipped) return pluginSkipLabel(row.reason);
        if (row.targetUnreadable) return IMPORT_FAILURE_LABELS['target-profile-unreadable'];
        if (slimPackage) return '在完整桌面端中按名单重装';
        if (row.alreadyInstalled) {
          const dest = row.installedSpec ? `桌面：${row.installedSpec} · ` : '';
          return `${dest}来源：${row.spec} · 未勾选覆盖时保留桌面版本`;
        }
        return row.spec || '';
      },
      disabled: (/** @type {any} */ row) => Boolean(row.skipped || row.targetUnreadable) || slimPackage,
      skipLabel: (/** @type {any} */ row) => (row.skipped || row.targetUnreadable ? '跳过' : ''),
      marks: (/** @type {any} */ row) => (!row.skipped && row.alreadyInstalled ? badge('已安装') : null),
      selections: savedSelections,
      slimPackage,
    });
    renderCheckList('import-mcp', mcp, {
      name: 'mcp-id',
      value: (/** @type {any} */ row) => row.id,
      title: (/** @type {any} */ row) => row.name || row.id,
      meta: (/** @type {any} */ row) => [
        row.enabled === false ? '已停用' : '已启用',
        row.transport || '',
        row.id,
        row.endpoint,
        row.hasSecrets ? '含密钥（预览已遮罩）' : '',
      ].filter(Boolean).join(' · '),
      marks: (/** @type {any} */ row) => (row.hasSecrets ? h('span', { class: 'badge' }, '密钥已遮罩') : null),
      disabled: () => slimPackage,
      skipLabel: () => '',
      selections: savedSelections,
      slimPackage,
    });
    renderCheckList('import-settings', settings, {
      name: 'setting-id',
      value: (/** @type {any} */ row) => row.id,
      title: (/** @type {any} */ row) => SETTING_LABELS[row.id] || row.id,
      meta: (/** @type {any} */ row) => settingRowMeta(row),
      disabled: (/** @type {any} */ row) => Boolean(row.unsupported) || slimPackage,
      skipLabel: (/** @type {any} */ row) => row.unsupported ? '跳过' : '',
      selections: savedSelections,
      slimPackage,
    });
    renderCheckList('import-presets', presets, {
      name: 'preset-id',
      value: (/** @type {any} */ row) => row.id,
      title: (/** @type {any} */ row) => row.id,
      meta: (/** @type {any} */ row) => (row.broken ? '预设配置文件缺失或无效' : '预设配置'),
      disabled: (/** @type {any} */ row) => Boolean(row.broken) || slimPackage,
      skipLabel: (/** @type {any} */ row) => (row.broken ? '预设损坏' : ''),
      selections: savedSelections,
      slimPackage,
    });

    syncDefaultAttachments(scan, sessions, slimPackage);
    importListRendered = true;
    syncImportSlimState();
  } catch (error) {
    showFeedback = false;
    setHint(errText(error));
  } finally {
    restore();
  }
  // The lists below show what was found; the button only confirms the scan.
  if (showFeedback) window.shellFeedback.buttonDone(btn, '扫描完成');
}
