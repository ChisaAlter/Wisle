'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  shouldShowRecovery,
  recoveryVerdict,
  desktopRuntimeDamageVerdict,
  sortPluginRows,
  pluginErrorLabel,
  disableableSuspectNames,
  startupRecoveryGuidance,
  skippedBuiltins,
  skippedBuiltinsVerdict,
} = require('./launcher-recovery');

test('skipped built-ins come only from a successful start and are named in the verdict', () => {
  const lastStart = { ok: true, skipped: [{ label: '用量统计', error: 'missing-zod' }, { label: '插件市场', error: '' }] };
  assert.deepEqual(skippedBuiltins(lastStart), [{ label: '用量统计', error: 'missing-zod' }, { label: '插件市场', error: '' }]);
  assert.deepEqual(skippedBuiltins({ ok: false, error: 'boom', skipped: lastStart.skipped }), []);
  assert.deepEqual(skippedBuiltins({ ok: true }), []);
  assert.deepEqual(skippedBuiltins(null), []);
  assert.match(skippedBuiltinsVerdict(lastStart), /用量统计（missing-zod）、插件市场。/);
  assert.match(skippedBuiltinsVerdict(lastStart), /其余功能正常/);
  assert.equal(recoveryVerdict(lastStart, null, null), skippedBuiltinsVerdict(lastStart));
  assert.match(recoveryVerdict({ ok: false, error: 'boom', skipped: lastStart.skipped }, null, null), /上次启动失败，请查看日志或重试/);
});

test('shouldShowRecovery covers sticky skip, last failure, suspects, and generic causes', () => {
  assert.equal(shouldShowRecovery(null, { skipUserPlugins: true }, null, null), true);
  assert.equal(shouldShowRecovery({ ok: false, error: 'boom' }, null, null, null), true);
  assert.equal(shouldShowRecovery(null, null, { genericCause: 'oom' }, null), true);
  assert.equal(shouldShowRecovery(null, null, { suspects: [{ name: 'evil' }] }, null), true);
  assert.equal(shouldShowRecovery(null, null, null, { state: 'error' }), true);
  assert.equal(shouldShowRecovery({ ok: null }, null, { plugins: [] }, { state: 'ready' }), false);
});

test('recoveryVerdict explains sticky skip and suspects', () => {
  assert.match(
    recoveryVerdict(null, { skipUserPlugins: true }, null),
    /跳过用户插件/,
  );
  assert.match(
    recoveryVerdict(null, null, { suspects: [{ name: 'evil-pack' }] }),
    /evil-pack/,
  );
  assert.match(
    recoveryVerdict({ ok: false, error: 'tree failed' }, null, null),
    /上次启动失败/,
  );
});

test('sortPluginRows prioritizes orphans and suspects', () => {
  const rows = sortPluginRows([
    { name: 'zeta', suspect: false },
    { name: 'alpha', suspect: true },
    { name: 'orphan', orphan: true, suspect: true },
  ]);
  assert.deepEqual(rows.map((row) => row.name), ['orphan', 'alpha', 'zeta']);
});

test('in-box runtime damage outranks sticky skip and blames no plugin', () => {
  const forensics = {
    desktopRuntimeDamage: true,
    orphanSuspects: [
      { name: '@deepseek-ai/dsh-client-ui-settings-market', inBox: true },
      { name: 'ghost-pack', inBox: false },
    ],
  };
  const verdict = recoveryVerdict(null, { skipUserPlugins: true }, forensics);
  assert.match(verdict, /内置组件损坏/);
  assert.match(verdict, /@deepseek-ai\/dsh-client-ui-settings-market/);
  assert.doesNotMatch(verdict, /ghost-pack/);
  assert.doesNotMatch(verdict, /恢复完整插件/);
  assert.match(verdict, /重装 Wisle/);
  assert.equal(desktopRuntimeDamageVerdict(forensics), verdict);

  const rows = sortPluginRows([
    { name: 'orphan', orphan: true, suspect: true },
    { name: '@deepseek-ai/dsh-client-ui-settings-market', orphan: true, suspect: true, inBox: true },
  ]);
  assert.equal(rows[0].name, '@deepseek-ai/dsh-client-ui-settings-market');
});

test('pluginErrorLabel maps known codes', () => {
  assert.equal(pluginErrorLabel('official-template'), '官方模板插件不可禁用。');
  assert.equal(pluginErrorLabel('unknown-code'), 'unknown-code');
});

test('session cache diagnosis outranks sticky skip without recommending plugin removal', () => {
  const verdict = recoveryVerdict(null, { skipUserPlugins: true }, { genericCause: 'session-cache' });
  assert.match(verdict, /历史会话数据不兼容/);
  assert.match(verdict, /勿删原始会话数据/);
  assert.doesNotMatch(verdict, /恢复完整插件/);
});

test('port-excluded diagnosis outranks sticky skip: a reserved port is not a plugin problem', () => {
  const verdict = recoveryVerdict(null, { skipUserPlugins: true }, { genericCause: 'port-excluded' });
  assert.match(verdict, /系统保留/);
  assert.match(verdict, /无权监听/);
  assert.doesNotMatch(verdict, /恢复完整插件/);
});

function failedPluginStatus(extra = {}) {
  return {
    lastStart: { ok: false, at: '2026-10-06T10:00:00Z' },
    desktop: { state: 'error' },
    forensics: { pluginTreeFailure: true, plugins: [{ name: 'dsh-tavern', suspect: true }] },
    ...extra,
  };
}

test('startup guidance names only installed disableable users and asks before changing them', () => {
  const status = failedPluginStatus();
  status.forensics.plugins.push(
    { name: 'healthy-user' },
    { name: 'disabled-user', suspect: true, disabled: true },
    { name: 'preset', suspect: true, preset: true },
    { name: 'official', suspect: true, officialTemplate: true },
    { name: 'missing', suspect: true, orphan: true },
    { name: 'builtin', suspect: true, inBox: true },
  );
  assert.deepEqual(disableableSuspectNames(status.forensics), ['dsh-tavern']);
  const guidance = startupRecoveryGuidance(status);
  assert.equal(guidance.kind, 'disable');
  assert.deepEqual(guidance.names, ['dsh-tavern']);
  assert.equal(guidance.confirmText, '禁用并启动 Wisle');
  assert.match(guidance.body, /不删插件或会话数据/);
  assert.match(guidance.body, /设置 → 维护与插件排查/);
});

test('automatic skip retains the targeted recommendation even after successful boot', () => {
  const status = failedPluginStatus({ lastStart: { ok: true }, desktop: { state: 'ready' }, recovery: { skipUserPlugins: true } });
  assert.equal(startupRecoveryGuidance(status).kind, 'disable');
  assert.match(recoveryVerdict(status.lastStart, status.recovery, status.forensics), /dsh-tavern.*禁用并启动 Wisle/);
  assert.equal(startupRecoveryGuidance({ ...status, recovery: { skipUserPlugins: false } }), null);
});

test('unknown plugin failures offer explicit skip, while generic and built-in failures never do', () => {
  const status = failedPluginStatus();
  status.forensics.plugins = [];
  const guidance = startupRecoveryGuidance(status);
  assert.equal(guidance.kind, 'skip');
  assert.deepEqual(guidance.names, []);
  assert.equal(startupRecoveryGuidance({ ...status, recovery: { skipUserPlugins: true } }), null);
  for (const genericCause of ['oom', 'port-excluded', 'port-in-use', 'missing-node', 'session-cache']) {
    const forensics = { ...failedPluginStatus().forensics, genericCause };
    assert.deepEqual(disableableSuspectNames(forensics), []);
    assert.equal(startupRecoveryGuidance({ ...status, forensics }), null);
  }
  assert.equal(startupRecoveryGuidance({ ...status, forensics: { ...status.forensics, desktopRuntimeDamage: true } }), null);
});

test('recoveryVerdict summarizes verbose multi-line lastStart errors and appends a log hint', () => {
  const verboseError = [
    'dsh: startup failed: 3 required plugins did not activate',
    '',
    'Failed plugins (3):',
    '  web-startup',
    "    failed to import: Error [ERR_MODULE_NOT_FOUND]: Cannot find module 'C:\\repo\\lib\\public-url-D_dMK-yI.js'",
    '        at finalizeResolution (node:internal/modules/esm/resolve:274:11)',
  ].join('\n');
  const verdict = recoveryVerdict({ ok: false, error: verboseError }, null, null);
  assert.match(verdict, /^上次启动失败，请查看日志或重试。$/);
  assert.doesNotMatch(verdict, /public-url-D_dMK-yI\.js/);
  assert.doesNotMatch(verdict, /at finalizeResolution/);
  assert.equal(verdict.includes('\n'), false);

  const withSeparateDetail = recoveryVerdict(
    { ok: false, error: 'plugin boot failed', detail: '--- startup composition ---\nmissing-plugin' },
    null,
    null,
  );
  assert.equal(withSeparateDetail, '上次启动失败，请查看日志或重试。');
});

test('explicit locale=en returns English copy with zero CJK across all recovery branches', () => {
  const cjk = /[\u4e00-\u9fff]/;
  const en = { locale: 'en' };
  const suspectStatus = failedPluginStatus();
  const skipStatus = failedPluginStatus({ forensics: { pluginTreeFailure: true, plugins: [] } });
  const damageForensics = {
    desktopRuntimeDamage: true,
    orphanSuspects: [{ name: '@deepseek-ai/dsh-client-ui-settings-market', inBox: true }],
  };
  const skippedStart = { ok: true, skipped: [{ label: 'Usage stats', error: 'missing-zod' }] };

  const disableGuidance = startupRecoveryGuidance(suspectStatus, en);
  assert.equal(disableGuidance.kind, 'disable');
  assert.match(disableGuidance.body, /Settings → Maintenance & Plugin Diagnostics/);
  assert.doesNotMatch(disableGuidance.title + disableGuidance.body + disableGuidance.confirmText, cjk);

  const skipGuidance = startupRecoveryGuidance(skipStatus, en);
  assert.equal(skipGuidance.kind, 'skip');
  assert.doesNotMatch(skipGuidance.title + skipGuidance.body + skipGuidance.confirmText, cjk);

  const outputs = [
    pluginErrorLabel('official-template', en),
    pluginErrorLabel('unknown-code', en),
    desktopRuntimeDamageVerdict(damageForensics, en),
    skippedBuiltinsVerdict(skippedStart, en),
    recoveryVerdict(null, { skipUserPlugins: true }, { genericCause: 'session-cache' }, en),
    recoveryVerdict(null, { skipUserPlugins: true }, damageForensics, en),
    recoveryVerdict(null, { skipUserPlugins: true }, { genericCause: 'port-excluded' }, en),
    recoveryVerdict(null, { skipUserPlugins: true }, suspectStatus.forensics, en),
    recoveryVerdict(null, { skipUserPlugins: true }, null, en),
    recoveryVerdict(null, null, { genericCause: 'oom' }, en),
    recoveryVerdict(null, null, { suspects: [{ name: 'evil-pack' }] }, en),
    recoveryVerdict({ ok: false, error: 'tree failed' }, null, null, en),
    recoveryVerdict(skippedStart, null, null, en),
    recoveryVerdict(null, null, null, en),
  ];

  for (const out of outputs) {
    assert.ok(out.length > 0);
    assert.doesNotMatch(out, cjk, `Unexpected CJK in English output: ${out}`);
  }
  assert.match(recoveryVerdict({ ok: false, error: 'tree failed' }, null, null, en), /Last startup failed/);
  assert.match(desktopRuntimeDamageVerdict(damageForensics, en), /Built-in desktop components are damaged/);
  assert.match(skippedBuiltinsVerdict(skippedStart, en), /Usage stats \(missing-zod\)/);
  assert.equal(pluginErrorLabel('official-template', en), 'Official template plugins cannot be disabled.');
});
