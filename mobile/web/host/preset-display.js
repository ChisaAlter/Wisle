// Pure session-mode roster display rules mirrored from desktop ui-agent-preset
// (display.ts + settings-store.ts + PresetPicker.tsx). Zero DOM and zero app imports.

const COPY = {
  zh: {
    presetStandardName: '传统模式',
    presetStandardDescription: 'Agent 直接调用工具来检索资料、编辑文件和运行命令，适用于依赖直接调用工具的工作流。',
    presetChatName: '聊天模式',
    presetChatDescription: '接近 DeepSeek 网页端的对话体验：按需联网搜索、阅读链接后作答。不读写文件，也不运行命令。',
    presetAgentName: '智能体模式',
    presetAgentDescription: '编写代码、撰写文档、分析数据。开启「自动电脑操作」后，智能体还可以操作你授权的应用。',
    presetMinimalName: '极简模式',
    presetMinimalDescription: 'Agent 使用终端和图片读取工具，并支持上下文压缩，适合测试和对比其基础表现。',
    nav: '会话模式',
    headerHint: '本任务开始时选择的会话模式',
    seatHint: '选择新任务的会话模式',
    composerSeatHint: '选择继续本任务的会话模式',
  },
  en: {
    presetStandardName: 'Legacy mode',
    presetStandardDescription: 'The agent calls tools directly to search, edit files, and run commands. Use this mode for workflows that depend on direct tool calls.',
    presetChatName: 'Chat mode',
    presetChatDescription: 'A conversation close to DeepSeek Chat on the web. It searches the web and reads links as needed, and does not read or change files or run commands.',
    presetAgentName: 'Agent Mode',
    presetAgentDescription: 'Write code, draft documents, and analyze data. With Computer Use enabled, the agent can work in apps you authorize.',
    presetMinimalName: 'Minimal mode',
    presetMinimalDescription: 'The agent uses a terminal and image reading, with context compaction. Useful for testing and comparing its basic performance.',
    nav: 'Session modes',
    headerHint: 'The mode selected when this task started',
    seatHint: 'Choose a mode for your new task',
    composerSeatHint: 'Choose a mode to continue this task',
  },
};

const BUILT_IN_KEYS = {
  standard: { name: 'presetStandardName', description: 'presetStandardDescription' },
  chat: { name: 'presetChatName', description: 'presetChatDescription' },
  ptc: { name: 'presetAgentName', description: 'presetAgentDescription' },
  minimal: { name: 'presetMinimalName', description: 'presetMinimalDescription' },
};

/** @param {string} lang @returns {keyof typeof COPY} */
function presetLocale(lang) {
  return lang === 'en' ? 'en' : 'zh';
}

/** @param {string} key @param {string} [lang] */
export function presetModeCopy(key, lang = 'zh') {
  const dict = COPY[presetLocale(lang)];
  return /** @type {Record<string, string>} */ (dict)[key] || '';
}

/** @param {any} obj @param {string} key */
function hasOwn(obj, key) {
  return Boolean(obj) && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * Shipped presets publish no name of their own; declarations with a name own their copy.
 * @param {any} preset
 * @returns {boolean}
 */
export function isBuiltInPreset(preset) {
  return Boolean(preset) && typeof preset === 'object'
    && (preset.name === undefined || preset.name === null || preset.name === '')
    && typeof preset.id === 'string' && hasOwn(BUILT_IN_KEYS, preset.id);
}

/**
 * @param {any} preset
 * @param {string} [lang]
 * @returns {{ name: string, description?: string }}
 */
export function presetDisplayText(preset, lang = 'zh') {
  const row = preset && typeof preset === 'object' ? preset : { id: '' };
  const dict = COPY[presetLocale(lang)];
  if (isBuiltInPreset(row)) {
    const keys = BUILT_IN_KEYS[/** @type {keyof typeof BUILT_IN_KEYS} */ (row.id)];
    const lookup = /** @type {Record<string, string>} */ (dict);
    return { name: lookup[keys.name], description: lookup[keys.description] };
  }
  const fallbackId = typeof row.id === 'string' ? row.id : '';
  const name = (typeof row.name === 'string' && row.name.trim()) || fallbackId;
  return row.description === undefined ? { name } : { name, description: row.description };
}

/**
 * Healthy unfiltered rows (offered by Host or available through legacy/presetChoices inputs).
 * @param {any} source Roster object (`{presets}`) or raw presets array.
 */
export function healthyPresetRows(source) {
  const list = Array.isArray(source) ? source : (Array.isArray(source?.presets) ? source.presets : []);
  return list.filter((/** @type {any} */ item) => Boolean(item) && typeof item === 'object'
    && typeof (item.id || item.agentPreset) === 'string' && (item.id || item.agentPreset).length > 0
    && (item.broken === undefined || item.broken === null || item.broken === false)
    && item.hidden !== true);
}

/**
 * Desktop `visibleModes`: Chat is filtered out only when it is a shipped preset,
 * not default, and `ui-agent-preset.chatEnabled !== true`. Old hosts without the
 * `ui-agent-preset` settings namespace pass `chatSwitchSupported: false` and keep Chat.
 * @param {any} source Roster object or healthy/raw rows array.
 * @param {boolean | undefined} [chatValue] Value of `ui-agent-preset.chatEnabled` from settings.describe.
 * @param {boolean} [chatSwitchSupported]
 * @returns {{ rows: any[], chatEnabled: boolean | undefined }}
 */
export function visiblePresetModes(source, chatValue = undefined, chatSwitchSupported = true) {
  const rawList = Array.isArray(source) ? source : (Array.isArray(source?.presets) ? source.presets : []);
  const base = healthyPresetRows(rawList);
  const chat = rawList.find((/** @type {any} */ row) => row && row.id === 'chat' && isBuiltInPreset(row));
  if (!chat) return { rows: base, chatEnabled: undefined };
  if (chatSwitchSupported === false) return { rows: base, chatEnabled: true };
  const chatEnabled = Boolean(chat.isDefault || chatValue === true);
  return {
    rows: chatEnabled ? base : base.filter((/** @type {any} */ row) => row !== chat),
    chatEnabled,
  };
}

/**
 * Desktop `presetMetadata`: unfiltered healthy options first, then `unavailable`
 * (so Host's `unavailable.cordis` `{id:'standard'}` resolves to standard copy).
 * @param {any} roster
 * @param {string} id
 * @returns {any | undefined}
 */
export function presetMetadata(roster, id) {
  if (typeof id !== 'string' || !id) return undefined;
  const found = healthyPresetRows(roster?.presets || roster).find((/** @type {any} */ row) => (row.id || row.agentPreset) === id);
  if (found) return found;
  if (hasOwn(roster?.unavailable, id)) {
    const meta = roster.unavailable[id];
    if (meta && typeof meta === 'object') return meta;
  }
  return undefined;
}

/**
 * @param {any} roster
 * @param {string} id
 * @param {string} [lang]
 * @returns {{ name: string, description?: string }}
 */
export function currentPresetText(roster, id, lang = 'zh') {
  return presetDisplayText(presetMetadata(roster, id) || { id }, lang);
}

/**
 * @param {any[]} visibleRows
 * @returns {string}
 */
export function defaultVisiblePresetId(visibleRows) {
  const rows = Array.isArray(visibleRows) ? visibleRows : [];
  return rows.find((row) => row?.isDefault)?.id || rows[0]?.id || '';
}

/**
 * Desktop `PresetPicker.isCurrentPresetOnlyChoice`.
 * @param {any[]} options
 * @param {string} current
 */
export function isCurrentPresetOnlyChoice(options, current) {
  return Array.isArray(options) && options.length === 1 && options[0]?.id === current;
}

/**
 * Read `ui-agent-preset` chat switch from `settings.describe` response.
 * Missing namespace (older Host without the plugin's Config schema) disables filtering.
 * @param {any} describeResult
 * @returns {{ chatSwitchSupported: boolean, chatValue: boolean | undefined, chatRevision?: number }}
 */
export function chatSettingFromDescribe(describeResult) {
  const namespaces = Array.isArray(describeResult?.namespaces) ? describeResult.namespaces : [];
  const entry = namespaces.find((/** @type {any} */ item) => item && item.ns === 'ui-agent-preset');
  if (!entry) return { chatSwitchSupported: false, chatValue: undefined };
  const value = entry.value && typeof entry.value === 'object' ? entry.value.chatEnabled : undefined;
  return {
    chatSwitchSupported: true,
    chatValue: typeof value === 'boolean' ? value : undefined,
    chatRevision: typeof entry.revision === 'number' ? entry.revision : undefined,
  };
}

/**
 * Topbar read-only mode label visibility: locked non-blank sessions only
 * (blank sessions show the hero mode chip instead of the header label).
 * @param {any} values Projection values of the open session.
 * @param {any} [row] Session catalog row.
 */
export function sessionPresetLabelVisible(values, row) {
  if (values?.presentation?.owner || row?.presentation?.owner) return false;
  if (typeof values?.agentPreset !== 'string' || !values.agentPreset) return false;
  return values.sessionListMetadata?.blank === false && values.agentPresetSelectable !== true;
}

/**
 * Whether the open session can still switch mode before its first turn locks the preset.
 * @param {any} values Projection values of the open session.
 * @param {any} [row] Session catalog row.
 * @param {{ offline?: boolean, readOnly?: boolean }} [env]
 */
export function sessionPresetSelectable(values, row, env = {}) {
  if (env.offline || env.readOnly) return false;
  if (!row || row.archived || row.presentation?.owner || values?.presentation?.owner) return false;
  return values?.agentPresetSelectable !== undefined
    ? values.agentPresetSelectable === true
    : values?.sessionListMetadata?.blank !== false;
}
