import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chatSettingFromDescribe,
  currentPresetText,
  defaultVisiblePresetId,
  healthyPresetRows,
  isBuiltInPreset,
  isCurrentPresetOnlyChoice,
  presetDisplayText,
  presetMetadata,
  presetModeCopy,
  sessionPresetLabelVisible,
  sessionPresetSelectable,
  visiblePresetModes,
} from './preset-display.js';

const currentRoster = (legacyEnabled = false) => ({
  presets: [
    { id: 'ptc', order: 1, isDefault: true },
    { id: 'chat', order: 2, isDefault: false },
    ...(legacyEnabled ? [{ id: 'standard', order: 3, isDefault: false }] : []),
  ],
  legacyIds: ['standard', 'cordis'],
  legacyEnabled,
  unavailable: {
    standard: { id: 'standard', order: 3 },
    minimal: { id: 'minimal', order: 4 },
    cordis: { id: 'standard', order: 3 },
  },
});

const v0319Roster = () => ({
  presets: [
    { id: 'standard', order: 1, isDefault: true },
    { id: 'chat', order: 2, isDefault: false },
    { id: 'ptc', order: 3, isDefault: false },
    { id: 'minimal', order: 4, isDefault: false },
    { id: 'cordis', order: 5, isDefault: false },
  ],
});

test('isBuiltInPreset only matches shipped keys without a published name', () => {
  for (const id of ['standard', 'chat', 'ptc', 'minimal']) {
    assert.equal(isBuiltInPreset({ id }), true);
    assert.equal(isBuiltInPreset({ id, name: undefined }), true);
    assert.equal(isBuiltInPreset({ id, name: 'Named' }), false, `${id} with published name owns its copy`);
  }
  assert.equal(isBuiltInPreset({ id: 'cordis' }), false);
  assert.equal(isBuiltInPreset(null), false);
  assert.equal(isBuiltInPreset({ id: 'ptcX' }), false);
});

test('presetDisplayText matches desktop locales verbatim in zh and en and preserves custom copy', () => {
  assert.deepEqual(presetDisplayText({ id: 'ptc' }, 'zh'), {
    name: '智能体模式',
    description: '编写代码、撰写文档、分析数据。开启「自动电脑操作」后，智能体还可以操作你授权的应用。',
  });
  assert.deepEqual(presetDisplayText({ id: 'chat' }, 'zh'), {
    name: '聊天模式',
    description: '接近 DeepSeek 网页端的对话体验：按需联网搜索、阅读链接后作答。不读写文件，也不运行命令。',
  });
  assert.deepEqual(presetDisplayText({ id: 'standard' }, 'zh'), {
    name: '传统模式',
    description: 'Agent 直接调用工具来检索资料、编辑文件和运行命令，适用于依赖直接调用工具的工作流。',
  });
  assert.deepEqual(presetDisplayText({ id: 'minimal' }, 'zh'), {
    name: '极简模式',
    description: 'Agent 使用终端和图片读取工具，并支持上下文压缩，适合测试和对比其基础表现。',
  });
  assert.equal(presetDisplayText({ id: 'ptc' }, 'en').name, 'Agent Mode');
  assert.equal(presetDisplayText({ id: 'standard' }, 'en').name, 'Legacy mode');
  assert.equal(presetDisplayText({ id: 'chat' }, 'en').name, 'Chat mode');
  assert.equal(presetDisplayText({ id: 'minimal' }, 'en').name, 'Minimal mode');
  assert.deepEqual(presetDisplayText({ id: 'review', name: '代码评审', description: '自定义说明' }, 'zh'), {
    name: '代码评审', description: '自定义说明',
  });
  assert.deepEqual(presetDisplayText({ id: 'review' }, 'zh'), { name: 'review' });
  assert.equal(presetModeCopy('nav', 'zh'), '会话模式');
  assert.equal(presetModeCopy('nav', 'en'), 'Session modes');
});

test('visiblePresetModes mirrors chatEnabled switch and filters string broken rows', () => {
  const roster = currentRoster(false);
  assert.deepEqual(visiblePresetModes(roster, undefined, true).rows.map((r) => r.id), ['ptc']);
  assert.deepEqual(visiblePresetModes(roster, false, true).rows.map((r) => r.id), ['ptc']);
  const on = visiblePresetModes(roster, true, true);
  assert.equal(on.chatEnabled, true);
  assert.deepEqual(on.rows.map((r) => r.id), ['ptc', 'chat']);
  assert.deepEqual(visiblePresetModes(currentRoster(true), true, true).rows.map((r) => r.id), ['ptc', 'chat', 'standard']);

  // chat.isDefault overrides chatEnabled === false (desktop `chat.isDefault || settings.value?.chatEnabled === true`)
  const chatDefault = { presets: [{ id: 'ptc', isDefault: false }, { id: 'chat', isDefault: true }] };
  assert.deepEqual(visiblePresetModes(chatDefault, false, true).rows.map((r) => r.id), ['ptc', 'chat']);

  // Old host (v0.3.19) has no ui-agent-preset settings namespace -> keep chat offered
  const oldHost = visiblePresetModes(v0319Roster(), undefined, false);
  assert.equal(oldHost.chatEnabled, true);
  assert.deepEqual(oldHost.rows.map((r) => r.id), ['standard', 'chat', 'ptc', 'minimal', 'cordis']);

  // Custom user preset named chat is not governed by built-in switch
  const customChat = { presets: [{ id: 'chat', name: '我的聊天', isDefault: false }] };
  assert.deepEqual(visiblePresetModes(customChat, false, true).rows.map((r) => r.id), ['chat']);

  // broken may be an error string on Host wire; broken rows never offered
  assert.deepEqual(healthyPresetRows({ presets: [{ id: 'ptc' }, { id: 'bad', broken: 'Invalid YAML' }, { id: 'bad2', broken: true }] }).map((r) => r.id), ['ptc']);
});

test('presetMetadata and currentPresetText resolve cordis -> standard, minimal and off-switch chat labels', () => {
  const roster = currentRoster(false);
  assert.deepEqual(presetMetadata(roster, 'cordis'), { id: 'standard', order: 3 });
  assert.equal(currentPresetText(roster, 'cordis', 'zh').name, '传统模式');
  assert.equal(currentPresetText(roster, 'standard', 'zh').name, '传统模式');
  assert.equal(currentPresetText(roster, 'minimal', 'zh').name, '极简模式');
  // chat hidden in visible picker, but existing chat session label still resolves via unfiltered presets
  assert.deepEqual(visiblePresetModes(roster, false, true).rows.map((r) => r.id), ['ptc']);
  assert.equal(currentPresetText(roster, 'chat', 'zh').name, '聊天模式');
  assert.equal(currentPresetText(v0319Roster(), 'cordis', 'zh').name, 'cordis');
  assert.equal(currentPresetText(roster, 'custom-unknown', 'zh').name, 'custom-unknown');
});

test('defaultVisiblePresetId and isCurrentPresetOnlyChoice follow desktop seat semantics', () => {
  const rows = visiblePresetModes(currentRoster(true), true, true).rows;
  assert.equal(defaultVisiblePresetId(rows), 'ptc');
  assert.equal(defaultVisiblePresetId([{ id: 'a' }, { id: 'b', isDefault: true }]), 'b');
  assert.equal(defaultVisiblePresetId([]), '');
  assert.equal(isCurrentPresetOnlyChoice([{ id: 'ptc' }], 'ptc'), true);
  assert.equal(isCurrentPresetOnlyChoice([{ id: 'ptc' }], 'chat'), false);
  assert.equal(isCurrentPresetOnlyChoice([{ id: 'ptc' }, { id: 'chat' }], 'ptc'), false);
  assert.equal(isCurrentPresetOnlyChoice([], 'ptc'), false);
});

test('chatSettingFromDescribe distinguishes missing namespace from unset chatEnabled', () => {
  assert.deepEqual(chatSettingFromDescribe({ namespaces: [{ ns: 'ui-agent-preset', value: {}, revision: 0 }] }), {
    chatSwitchSupported: true, chatValue: undefined, chatRevision: 0,
  });
  assert.equal(chatSettingFromDescribe({ namespaces: [{ ns: 'ui-agent-preset', value: { chatEnabled: true } }] }).chatValue, true);
  assert.deepEqual(chatSettingFromDescribe({ namespaces: [{ ns: 'agent-preset-registry', value: {} }] }), {
    chatSwitchSupported: false, chatValue: undefined,
  });
});

test('sessionPresetLabelVisible and sessionPresetSelectable mirror AgentPresetLabel and composer seat rules', () => {
  const lockedValues = { agentPreset: 'chat', agentPresetSelectable: false, sessionListMetadata: { blank: false } };
  assert.equal(sessionPresetLabelVisible(lockedValues, { sessionId: 's1' }), true);
  assert.equal(sessionPresetSelectable(lockedValues, { sessionId: 's1' }), false);

  const blankValues = { agentPreset: 'ptc', agentPresetSelectable: true, sessionListMetadata: { blank: true } };
  assert.equal(sessionPresetLabelVisible(blankValues, { sessionId: 's1' }), false);
  assert.equal(sessionPresetSelectable(blankValues, { sessionId: 's1' }), true);

  // Started session with unrecorded preset still selectable -> label stays out while chip/seat names it
  const unrecorded = { agentPreset: null, agentPresetSelectable: true, sessionListMetadata: { blank: false } };
  assert.equal(sessionPresetLabelVisible(unrecorded, { sessionId: 's1' }), false);

  // Owner-managed and cloud-viewer / archived sessions never show interactive mode selector
  assert.equal(sessionPresetLabelVisible(lockedValues, { presentation: { owner: 'bot' } }), false);
  assert.equal(sessionPresetSelectable(blankValues, { sessionId: 's1', archived: true }), false);
  assert.equal(sessionPresetSelectable(blankValues, { sessionId: 's1' }, { readOnly: true }), false);
  assert.equal(sessionPresetSelectable(blankValues, { sessionId: 's1' }, { offline: true }), false);
});
