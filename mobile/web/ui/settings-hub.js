// 设置 Hub 分组与 pane 路由。镜像 Android DshScreens.kt SettingsHub / SettingsOverlay 的分组表。

function channelLabel(origin) {
  // A page origin alone cannot identify a relay. Live links use transportModeLabel().
  try {
    const { protocol, port } = new URL(origin);
    if (protocol === 'https:') return 'HTTPS';
    if (protocol === 'http:') return port ? `局域网（端口 ${port}）` : '局域网';
  } catch { /* No origin until a connection is available. */ }
  return '连接方式未知';
}

function gitStatusLine(status) {
  const parts = [];
  if (status?.hasWorkingTreeChanges) parts.push('有未提交改动');
  if (status?.aheadCount > 0) parts.push(`领先 ${status.aheadCount}`);
  if (status?.behindCount > 0) parts.push(`落后 ${status.behindCount}`);
  if (status?.pr?.state === 'open' && status.pr.number != null) parts.push(`PR #${status.pr.number}`);
  if (!parts.length) {
    if (!status?.isRepo) parts.push('非 Git 仓库');
    else if (status.hasUpstream) parts.push('已与上游同步');
    else parts.push(status.hasRemote === false ? '未设置远程仓库' : '未设置上游分支');
  }
  return `${status?.refName ?? '—'} · ${parts.join(' · ')}`;
}

function schemeLabel(scheme) {
  if (scheme === 'dark') return '深色';
  if (scheme === 'light') return '浅色';
  return '跟随系统';
}

function schemeIsDark(scheme, systemDark) {
  if (scheme === 'dark') return true;
  if (scheme === 'light') return false;
  return systemDark === true;
}

// 镜像 Android HostRequestPane 的 pane → openSettings sectionId 映射。
function hostSettingsSection(pane) {
  switch (pane) {
    case 'MCP': return 'mcp';
    case '技能': return 'skills';
    case '插件': return 'plugins';
    case '市场': return 'market';
    default: return '';
  }
}

const NEXT_PROMPT_SETTING_NS = 'ui-conversation';
const NEXT_PROMPT_SETTING_KEY = 'nextPrompt';

/**
 * Extract `ui-conversation.nextPrompt` state from a `settings.describe` reply.
 * Defaults to `{ enabled: true, revision: null, writable: true }` when absent.
 * @param {any} described
 * @returns {{ enabled: boolean, revision: number | null, writable: boolean }}
 */
function extractNextPromptSetting(described) {
  const writable = typeof described?.writable === 'boolean' ? described.writable : true;
  const namespaces = Array.isArray(described?.namespaces) ? described.namespaces : [];
  const conv = namespaces.find((/** @type {any} */ entry) => entry?.ns === NEXT_PROMPT_SETTING_NS);
  const raw = conv?.value?.[NEXT_PROMPT_SETTING_KEY];
  const enabled = typeof raw === 'boolean' ? raw : true;
  const revision = Number.isInteger(conv?.revision) ? conv.revision : null;
  return { enabled, revision, writable };
}

/**
 * Build the Typert `settings.mutate` payload for toggling `ui-conversation.nextPrompt`.
 * @param {number} revision
 * @param {boolean} enabled
 */
function nextPromptMutatePayload(revision, enabled) {
  return {
    args: {
      ns: NEXT_PROMPT_SETTING_NS,
      expectedRevision: revision,
      ops: [{ op: 'set', path: [NEXT_PROMPT_SETTING_KEY], value: Boolean(enabled) }],
    },
  };
}

/**
 * Read `ui-conversation.nextPrompt` from the connected host via `settings.describe`.
 * @param {{
 *   hostCall: (client: any, method: string, payload?: any) => Promise<any>,
 *   client: any,
 *   setting: { enabled: boolean, revision: number | null, writable: boolean, loaded: boolean, loading: boolean, busy: boolean },
 *   onUpdated?: () => void,
 * }} opts
 */
async function syncNextPromptSetting({ hostCall, client, setting, onUpdated }) {
  if (!client || setting.loading) return setting;
  setting.loading = true;
  try {
    const described = await hostCall(client, 'settings.describe', { args: {} });
    const parsed = extractNextPromptSetting(described);
    setting.enabled = parsed.enabled;
    setting.revision = parsed.revision;
    setting.writable = parsed.writable;
    setting.loaded = true;
    onUpdated?.();
  } catch {
    /* older hosts without settings.describe keep default enabled: true */
  } finally {
    setting.loading = false;
  }
  return setting;
}

/**
 * Toggle `ui-conversation.nextPrompt` on the host (`settings.mutate`), with
 * optimistic UI update and rollback on failure.
 * @param {{
 *   hostCall: (client: any, method: string, payload?: any) => Promise<any>,
 *   client: any,
 *   setting: { enabled: boolean, revision: number | null, writable: boolean, loaded: boolean, loading: boolean, busy: boolean },
 *   readOnly?: boolean,
 *   onUpdated?: () => void,
 *   onError?: (message: string) => void,
 * }} opts
 */
async function toggleNextPromptSetting({ hostCall, client, setting, readOnly = false, onUpdated, onError }) {
  if (setting.busy || readOnly || !client || setting.writable === false) return false;
  const previous = setting.enabled;
  const next = !previous;
  setting.busy = true;
  setting.enabled = next;
  onUpdated?.();
  try {
    let revision = setting.revision;
    if (revision === null) {
      const described = await hostCall(client, 'settings.describe', { args: {} });
      const parsed = extractNextPromptSetting(described);
      setting.writable = parsed.writable;
      setting.loaded = true;
      revision = parsed.revision;
      if (parsed.writable === false || revision === null) {
        throw new Error('当前连接不支持修改「下一句提示」设置');
      }
    }
    const updated = await hostCall(client, 'settings.mutate', nextPromptMutatePayload(revision, next));
    if (Number.isInteger(updated?.revision)) {
      setting.revision = updated.revision;
    } else {
      setting.revision = revision + 1;
    }
    if (typeof updated?.value?.[NEXT_PROMPT_SETTING_KEY] === 'boolean') {
      setting.enabled = updated.value[NEXT_PROMPT_SETTING_KEY];
    }
    setting.loaded = true;
    return true;
  } catch (error) {
    setting.enabled = previous;
    onError?.(error instanceof Error && error.message ? error.message : '更新「下一句提示」设置失败，请重试。');
    return false;
  } finally {
    setting.busy = false;
    onUpdated?.();
  }
}

// 统一 5 组设置分类（对齐 Android NativeSettingsScreen.kt SETTINGS_GROUP_ORDER）。
// 每一行保留 targetPane 路由到现有页面，label 使用跨端一致的规范文案。
/**
 * @param {{ channel?: string, accessMode?: string, gitLine?: string, scheme?: string, usage?: string, transport?: string, spaceName?: string, billingHint?: string, onlineSharedCount?: number }} [opts]
 */
function settingsGroups({ channel, accessMode, scheme, usage, transport, spaceName, billingHint, onlineSharedCount = 0 } = {}) {
  const isCloud = transport === 'cloud';
  /** @type {Array<{ pane: string, targetPane?: string, desc?: string, danger?: boolean, action?: string }>} */
  const connectionRows = [
    { pane: '电脑与连接', targetPane: '连接详情', desc: channel || '' },
  ];
  if (isCloud) {
    const sharedText = onlineSharedCount > 0 ? `${onlineSharedCount} 台设备在线共享` : '';
    const spaceDesc = [spaceName || '空间与算力', sharedText].filter(Boolean).join(' · ');
    connectionRows.push(
      { pane: 'Wisle 账号与云空间', targetPane: '云端空间', desc: spaceDesc },
    );
  }
  connectionRows.push(
    { pane: '高级网络与迁移', targetPane: '高级网络与迁移', desc: isCloud ? '中继 · 会话迁移' : '中继 · 代理 · 会话迁移' },
  );
  if (isCloud) {
    connectionRows.push(
      { pane: '账号与账单', targetPane: '账号与账单', desc: billingHint || '余额 · 配额 · 兑换码' },
    );
  }
  connectionRows.push(
    isCloud
      ? { pane: '断开云端连接', desc: '保留登录状态', danger: true, action: 'logout' }
      : { pane: '断开此电脑', desc: '清除当前设备配对凭据', danger: true, action: 'logout' },
  );

  /** @type {Array<{ pane: string, targetPane?: string, desc?: string }>} */
  const preferenceRows = [
    { pane: '外观与排版', targetPane: '外观', desc: schemeLabel(scheme) },
    { pane: '会话与输入', targetPane: '阅读与输入', desc: '字号 · 思考 · 发送键' },
    { pane: '会话模型与权限', targetPane: '权限', desc: accessMode || '由提供商决定' },
  ];
  if (transport === 'lan') {
    preferenceRows.push({ pane: '电脑外观', targetPane: '电脑外观', desc: '在桌面端打开外观设置' });
  }

  return [
    {
      label: '连接与账号',
      rows: connectionRows,
    },
    {
      label: '偏好与交互',
      rows: preferenceRows,
    },
    {
      label: '模型与扩展',
      rows: [
        { pane: '模型与提供商', targetPane: '模型', desc: '当前模型 · 推理等级' },
        { pane: 'MCP 服务器', targetPane: 'MCP', desc: '状态 · 授权 · 工具 · 测试' },
        { pane: '技能', targetPane: '技能', desc: '本地技能 · 启停 · 详情' },
        { pane: '插件', targetPane: '插件', desc: '插件包 · 启停 · 运行状态' },
        { pane: '市场', targetPane: '市场', desc: isCloud ? '需在桌面端浏览' : '浏览与管理扩展' },
      ],
    },
    {
      label: '数据与用量',
      rows: [
        { pane: '归档会话', targetPane: '归档会话', desc: '查看与恢复历史会话', action: 'history' },
        { pane: '当前会话用量', targetPane: '会话用量', desc: usage || '' },
      ],
    },
    {
      label: '关于',
      rows: [{ pane: '关于', targetPane: '关于', desc: 'Wisle（鲸屿）' }],
    },
  ];
}

export {
  channelLabel,
  extractNextPromptSetting,
  gitStatusLine,
  hostSettingsSection,
  nextPromptMutatePayload,
  schemeIsDark,
  schemeLabel,
  settingsGroups,
  syncNextPromptSetting,
  toggleNextPromptSetting,
};
