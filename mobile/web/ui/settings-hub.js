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
    if (!status?.isRepo) parts.push('无仓库状态');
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
        throw new Error('当前连接不支持修改智能后续提示设置');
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
    onError?.(error instanceof Error && error.message ? error.message : '更新下一句提示设置失败');
    return false;
  } finally {
    setting.busy = false;
    onUpdated?.();
  }
}

// 设置首页分组（与 Android 完整设置的分区对应）。每一行都通向可用页面：
// 手机偏好只存本机，MCP / 技能 / 插件调用已配对 Host 的正式管理服务。
/**
 * @param {{ channel?: string, accessMode?: string, gitLine?: string, scheme?: string, usage?: string, transport?: string, spaceName?: string, billingHint?: string, onlineSharedCount?: number }} [opts]
 */
function settingsGroups({ channel, accessMode, gitLine, scheme, usage, transport, spaceName, billingHint, onlineSharedCount = 0 } = {}) {
  /** @type {Array<{ pane: string, desc: string, danger?: boolean, action?: string }>} */
  const connectionRows = [
    { pane: '连接详情', desc: channel || '' },
  ];
  if (transport === 'cloud') {
    const sharedText = onlineSharedCount > 0 ? `${onlineSharedCount} 台在线共享` : '';
    const spaceDesc = [spaceName || '空间与算力', sharedText].filter(Boolean).join(' · ');
    connectionRows.push(
      { pane: '云端空间', desc: spaceDesc },
      { pane: '账号与账单', desc: billingHint || '余额 · 配额 · 兑换码' },
    );
  }
  connectionRows.push(
    transport === 'cloud'
      ? { pane: '断开云端连接', desc: '保留登录状态', danger: true, action: 'logout' }
      : { pane: '断开此电脑', desc: '清除当前设备配对凭据', danger: true, action: 'logout' },
  );
  return [
    {
      label: '当前连接',
      rows: connectionRows,
    },
    {
      label: '当前会话',
      rows: [
        { pane: '权限', desc: accessMode || '由提供商决定' },
        { pane: '模型', desc: '当前会话' },
        { pane: '会话用量', desc: usage || '当前会话' },
      ],
    },
    {
      label: '工作区',
      rows: [
        { pane: '工作区', desc: gitLine || '' },
        { pane: '文件', desc: '目录浏览 · 预览' },
      ],
    },
    {
      label: '当前设备',
      rows: [
        { pane: '外观', desc: schemeLabel(scheme) },
        { pane: '阅读与输入', desc: '字号 · 思考 · 发送键' },
      ],
    },
    {
      label: transport === 'cloud' ? '云端空间' : '电脑端',
      rows: [
        { pane: '自动化', desc: transport === 'cloud' ? '需连接电脑直连' : '定时任务 · 自主循环' },
        { pane: 'MCP', desc: 'MCP 服务器' },
        { pane: '技能', desc: '技能开关' },
        { pane: '插件', desc: '插件管理' },
      ],
    },
    {
      label: '关于',
      rows: [{ pane: '关于', desc: 'Wisle（鲸屿）' }],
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
