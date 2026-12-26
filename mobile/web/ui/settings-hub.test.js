import test from 'node:test';
import assert from 'node:assert/strict';
import {
  channelLabel,
  extractNextPromptSetting,
  gitStatusLine,
  schemeLabel,
  schemeIsDark,
  hostSettingsSection,
  nextPromptMutatePayload,
  settingsGroups,
  syncNextPromptSetting,
  toggleNextPromptSetting,
} from './settings-hub.js';
import { parseVcsStatus } from '../git/vcs-parse.js';

test('channelLabel never invents a relay or the default port when transport is unknown', () => {
  assert.equal(channelLabel('https://relay.example'), 'HTTPS');
  assert.equal(channelLabel('HTTPS://RELAY.EXAMPLE'), 'HTTPS');
  assert.equal(channelLabel('http://192.168.1.23:3180'), '局域网（端口 3180）');
  assert.equal(channelLabel('http://127.0.0.1:7654'), '局域网（端口 7654）');
  assert.equal(channelLabel('http://192.168.1.23'), '局域网');
  assert.equal(channelLabel(''), '连接方式未知');
});

test('gitStatusLine only reports sync when the current branch has an upstream', () => {
  assert.equal(gitStatusLine(parseVcsStatus(null)), '— · 非 Git 仓库');
  assert.equal(gitStatusLine(parseVcsStatus({ isRepo: true, refName: 'local', hasRemote: false })), 'local · 未设置远程仓库');
  assert.equal(gitStatusLine(parseVcsStatus({ isRepo: true, refName: 'legacy' })), 'legacy · 未设置上游分支');
  assert.equal(gitStatusLine(parseVcsStatus({ isRepo: true, refName: 'feat', hasPrimaryRemote: true })), 'feat · 未设置上游分支');
  assert.equal(gitStatusLine(parseVcsStatus({ isRepo: true, refName: 'topic', hasRemote: true, hasPrimaryRemote: false })), 'topic · 未设置上游分支');
  assert.equal(
    gitStatusLine(parseVcsStatus({ isRepo: true, refName: 'main', hasWorkingTreeChanges: true, aheadCount: 2 })),
    'main · 有未提交改动 · 领先 2',
  );
  assert.equal(
    gitStatusLine(parseVcsStatus({ isRepo: true, refName: 'feat', behindCount: 1, pr: { state: 'open', number: 7 } })),
    'feat · 落后 1 · PR #7',
  );
  assert.equal(
    gitStatusLine(parseVcsStatus({ isRepo: true, refName: 'feat', hasUpstream: true, pr: { state: 'closed', number: 7 } })),
    'feat · 已与上游同步',
  );
});

test('schemeLabel and schemeIsDark cover light/dark/system', () => {
  assert.equal(schemeLabel('light'), '浅色');
  assert.equal(schemeLabel('dark'), '深色');
  assert.equal(schemeLabel('system'), '跟随系统');
  assert.equal(schemeIsDark('dark', false), true);
  assert.equal(schemeIsDark('light', true), false);
  assert.equal(schemeIsDark('system', true), true);
  assert.equal(schemeIsDark('system', false), false);
});

// 对应 Android HostRequestPane 的 sectionId 映射。
test('hostSettingsSection maps host panes to desktop settings sections', () => {
  assert.equal(hostSettingsSection('MCP'), 'mcp');
  assert.equal(hostSettingsSection('技能'), 'skills');
  assert.equal(hostSettingsSection('插件'), 'plugins');
  assert.equal(hostSettingsSection('市场'), 'market');
  assert.equal(hostSettingsSection('模型'), '');
  assert.equal(hostSettingsSection('关于'), '');
});

test('settingsGroups follows the unified 5-group Scheme A taxonomy', () => {
  const groups = settingsGroups({
    channel: 'HTTPS 中继',
    accessMode: '只读',
    gitLine: 'main · 已与上游同步',
    scheme: 'system',
    usage: '输入 1.2K · 输出 300',
  });
  assert.deepEqual(groups.map((group) => group.label), [
    '连接与账号', '偏好与交互', '模型与扩展', '数据与用量', '关于',
  ]);
  assert.deepEqual(
    groups.flatMap((group) => group.rows.map((row) => row.pane)),
    [
      '电脑与连接', '高级网络与迁移', '断开此电脑',
      '外观与排版', '会话与输入', '会话模型与权限',
      '模型与提供商', 'MCP 服务器', '技能', '插件', '市场',
      '归档会话', '当前会话用量',
      '关于',
    ],
  );
  const disconnect = groups[0].rows[2];
  assert.equal(disconnect.danger, true);
  assert.equal(disconnect.action, 'logout');
  assert.equal(groups[0].rows[0].desc, 'HTTPS 中继');
  assert.equal(groups[1].rows[0].desc, '跟随系统');
  assert.equal(groups[1].rows[2].desc, '只读');
  assert.equal(groups[3].rows[1].desc, '输入 1.2K · 输出 300');
  // Workspace is decoupled from Settings and lives in #workspace-page.
  assert.equal(groups.some((group) => group.rows.some((row) => row.pane === '工作区')), false);
  // Desktop-only 电脑外观 appears only on LAN transport.
  const lanGroups = settingsGroups({ transport: 'lan' });
  assert.equal(lanGroups[1].rows.some((row) => row.pane === '电脑外观'), true);
});

test('会话模型与权限 row falls back to provider-decided copy when no snapshot mode exists', () => {
  const groups = settingsGroups({ channel: '', accessMode: '', gitLine: '', scheme: 'light' });
  const row = groups[1].rows.find((entry) => entry.pane === '会话模型与权限');
  assert.equal(row.desc, '由提供商决定');
});

test('settingsGroups surfaces Wisle 账号与云空间 and 账号与账单 in cloud mode', () => {
  const groups = settingsGroups({
    channel: 'Wisle 云端直连',
    accessMode: '自动审批',
    gitLine: 'main · 已与上游同步',
    scheme: 'light',
    usage: '当前会话',
    transport: 'cloud',
    spaceName: 'Tokyo-Space-01',
    billingHint: '余额 ¥48.20 · 配额与兑换码',
  });
  assert.deepEqual(
    groups[0].rows.map((row) => row.pane),
    ['电脑与连接', 'Wisle 账号与云空间', '高级网络与迁移', '账号与账单', '断开云端连接'],
  );
  assert.equal(groups[0].rows[4].desc, '保留登录状态');
  assert.equal(groups[0].rows[1].desc, 'Tokyo-Space-01');
  assert.equal(groups[0].rows[3].desc, '余额 ¥48.20 · 配额与兑换码');
});

test('ui-conversation.nextPrompt helpers parse defaults, mutate host settings, and roll back on error', async () => {
  assert.deepEqual(extractNextPromptSetting(null), { enabled: true, revision: null, writable: true });
  assert.deepEqual(extractNextPromptSetting({
    writable: true,
    namespaces: [{ ns: 'ui-conversation', revision: 4, value: { nextPrompt: false } }],
  }), { enabled: false, revision: 4, writable: true });

  assert.deepEqual(nextPromptMutatePayload(4, true), {
    args: {
      ns: 'ui-conversation',
      expectedRevision: 4,
      ops: [{ op: 'set', path: ['nextPrompt'], value: true }],
    },
  });

  const calls = [];
  const setting = { enabled: true, revision: null, writable: true, loaded: false, loading: false, busy: false };
  const fakeClient = { id: 'host' };
  const hostCall = async (_client, method, payload) => {
    calls.push([method, payload]);
    if (method === 'settings.describe') {
      return { writable: true, namespaces: [{ ns: 'ui-conversation', revision: 7, value: { nextPrompt: true } }] };
    }
    if (method === 'settings.mutate') {
      return { ns: 'ui-conversation', revision: 8, value: { nextPrompt: payload.args.ops[0].value } };
    }
    throw new Error(`unexpected ${method}`);
  };

  await syncNextPromptSetting({ hostCall, client: fakeClient, setting });
  assert.equal(setting.enabled, true);
  assert.equal(setting.revision, 7);
  assert.equal(setting.loaded, true);

  const ok = await toggleNextPromptSetting({ hostCall, client: fakeClient, setting });
  assert.equal(ok, true);
  assert.equal(setting.enabled, false);
  assert.equal(setting.revision, 8);
  assert.deepEqual(calls.at(-1), ['settings.mutate', nextPromptMutatePayload(7, false)]);

  const errors = [];
  const failed = await toggleNextPromptSetting({
    hostCall: async () => { throw new Error('network down'); },
    client: fakeClient,
    setting,
    onError: (msg) => errors.push(msg),
  });
  assert.equal(failed, false);
  assert.equal(setting.enabled, false);
  assert.deepEqual(errors, ['network down']);
});
