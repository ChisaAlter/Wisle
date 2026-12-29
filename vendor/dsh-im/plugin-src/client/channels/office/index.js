import * as React from 'react';
import { ActionButton, FeedbackToast } from '../../feedback.js';

import { h, localizeText } from '../../i18n.js';
import { InfoTip } from '../../info-tip.js';
import {
  OFFICE_HOOK_NOT_FOUND,
  OFFICE_RPC_ENDPOINTS,
  normalizeOfficeStatus,
  officeHookUrls,
  unwrapOfficeRpc,
} from './api.js';

const DEVICE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{2,63}$/i;

function Button({ children, kind = 'secondary', ...props }) {
  return h(ActionButton, {
    ...props,
    variant: kind === 'primary' ? 'primary' : 'outline',
    size: 'md',
    shape: 'pill',
    type: 'button',
    className: 'ddt-button',
    'data-kind': kind,
  }, children);
}

function mapText(value) {
  return Object.entries(value ?? {}).map(([key, item]) => `${key}=${item}`).join('\n');
}

function parseMap(value, label) {
  const output = {};
  for (const raw of value.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const index = line.indexOf('=');
    if (index < 1 || !line.slice(index + 1).trim()) {
      throw new Error(label === '工作区映射'
        ? '工作区映射每行需使用「别名=路径」格式'
        : '指令预设映射每行需使用「别名=指令」格式');
    }
    output[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  return output;
}

function stateLabel(model) {
  if (model.connected) return '已连接 Office';
  if (!model.configured) return '尚未配置';
  if (model.state === 'connecting') return '正在连接';
  if (model.state === 'reconnecting') return '等待重连';
  if (model.state === 'missing-token') return '凭据缺失';
  return '已配置';
}

function connectionError(error) {
  return error?.code === 'office-hook-unavailable' ? OFFICE_HOOK_NOT_FOUND : error?.message;
}

function emptyOfficeForm() {
  return {
    baseUrl: '', deviceId: 'local-wisle', deviceToken: '',
    maxConcurrency: '1', heartbeatSeconds: '30', workspaces: '', instructionPresets: '',
  };
}

export function OfficeSettingsTab({ rpcCall, initialStatus }) {
  const [model, setModel] = React.useState(normalizeOfficeStatus(initialStatus));
  const [phase, setPhase] = React.useState(initialStatus === undefined ? 'loading' : 'ready');
  const [busy, setBusy] = React.useState('');
  const [feedbackSequence, setFeedbackSequence] = React.useState(0);
  const [error, setError] = React.useState('');
  const [completed, setCompleted] = React.useState('');
  const [form, setForm] = React.useState(emptyOfficeForm);

  const invoke = React.useCallback(async (endpoint, payload = {}) => {
    if (typeof rpcCall !== 'function') throw new Error('AI Office 设置暂不可用，请检查后台连接');
    return unwrapOfficeRpc(await rpcCall(endpoint, payload));
  }, [rpcCall]);

  const adopt = React.useCallback((value, updateForm = true) => {
    const next = normalizeOfficeStatus(value?.snapshot ?? value);
    setModel(next);
    if (updateForm) setForm(next.config ? {
      baseUrl: next.config.baseUrl,
      deviceId: next.config.deviceId,
      maxConcurrency: String(next.config.maxConcurrency),
      heartbeatSeconds: String(next.config.heartbeatSeconds),
      workspaces: mapText(next.config.workspaces),
      instructionPresets: mapText(next.config.instructionPresets),
      deviceToken: '',
    } : emptyOfficeForm());
    return next;
  }, []);

  const load = React.useCallback(async () => {
    try { adopt(await invoke(OFFICE_RPC_ENDPOINTS.status)); setPhase('ready'); setError(''); }
    catch (caught) { setPhase('error'); setError(connectionError(caught)); }
  }, [adopt, invoke]);

  React.useEffect(() => { void load(); }, [load]);

  // The connector opens its event stream after configure/reconnect returns.
  React.useEffect(() => {
    if (busy || !['connecting', 'reconnecting'].includes(model.state)) return;
    let active = true;
    const timer = window.setTimeout(async () => {
      try {
        const status = await invoke(OFFICE_RPC_ENDPOINTS.status);
        if (active) setModel(normalizeOfficeStatus(status));
      } catch (caught) {
        if (active) setError(connectionError(caught));
      }
    }, model.state === 'connecting' ? 1000 : 15000);
    return () => { active = false; window.clearTimeout(timer); };
  }, [busy, invoke, model]);

  const run = async (name, operation) => {
    if (busy) return;
    setFeedbackSequence((current) => current + 1);
    setBusy(name); setError(''); setCompleted('');
    try {
      const value = await operation();
      if (name === 'test' && value?.tested !== true) throw new Error('连接测试未完成，请重试。');
      const next = adopt(value, name === 'save' || name === 'remove');
      if (name === 'remove' && next.configured) throw new Error('未能移除连接配置，请重试。');
      setCompleted(name);
    }
    catch (caught) { setError(connectionError(caught)); }
    finally { setBusy(''); }
  };

  const hooks = React.useMemo(() => {
    if (!form.baseUrl.trim()) return null;
    try { return officeHookUrls(form.baseUrl); } catch { return null; }
  }, [form.baseUrl]);
  const trimmedBaseUrl = form.baseUrl.trim();
  const trimmedDeviceId = form.deviceId.trim();
  const trimmedDeviceToken = form.deviceToken.trim();
  const sameConfiguredTarget = Boolean(
    model.configured && model.config
    && trimmedBaseUrl === (model.config.baseUrl ?? '')
    && trimmedDeviceId === (model.config.deviceId ?? ''),
  );
  const hasToken = (sameConfiguredTarget && model.tokenConfigured) || trimmedDeviceToken.length > 0;
  const invalidAddress = Boolean(trimmedBaseUrl) && !hooks;
  const deviceIdValid = DEVICE_ID_PATTERN.test(trimmedDeviceId);
  const maxConcurrency = Number(form.maxConcurrency);
  const heartbeatSeconds = Number(form.heartbeatSeconds);
  const timingValid = form.maxConcurrency.trim() !== ''
    && Number.isInteger(maxConcurrency) && maxConcurrency >= 1 && maxConcurrency <= 4
    && form.heartbeatSeconds.trim() !== ''
    && Number.isInteger(heartbeatSeconds) && heartbeatSeconds >= 10 && heartbeatSeconds <= 300;
  const valid = hooks && deviceIdValid && hasToken && timingValid;
  const dirty = !model.configured || !model.config
    || trimmedBaseUrl !== (model.config.baseUrl ?? '')
    || trimmedDeviceId !== (model.config.deviceId ?? '')
    || form.deviceToken.trim() !== ''
    || form.maxConcurrency.trim() !== String(model.config.maxConcurrency)
    || form.heartbeatSeconds.trim() !== String(model.config.heartbeatSeconds)
    || form.workspaces !== mapText(model.config.workspaces)
    || form.instructionPresets !== mapText(model.config.instructionPresets);
  const health = model.health ?? {};
  const feedbackError = error || (!busy && completed !== 'test' && connectionError(health.error));
  const notice = completed === 'test' ? '连接测试通过。'
    : completed === 'remove' ? '连接已移除。'
      : completed ? stateLabel(model) : '';

  if (phase === 'loading') return h('div', { className: 'ddt-card ddt-loading', 'aria-busy': 'true' }, '正在加载 AI Office…');

  return h('section', { className: 'dof-page', 'aria-label': 'AI Office 设置' },
    h('div', { className: 'dof-hero' },
      h('div', { className: 'dof-heroCopy' },
        h('h3', { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } }, 'AI Office',
          h(InfoTip, { subject: localizeText('AI Office'), content: localizeText('由本机主动出站连接至你配置的 AI Office 服务，不在本机开放监听端口。\n• 连接后可按下方工作区与指令映射接收并执行远端任务。\n• 设备令牌仅保存在本机。') }))),
      h('span', { className: 'dof-status', 'data-connected': String(model.connected) },
        h('span', { className: 'dof-dot' }), stateLabel(model))),
    model.configured ? h('div', { className: 'dof-metrics' },
      h('div', { className: 'dof-metric' }, h('span', null, '最近心跳'), h('strong', null, health.lastHeartbeatAt ?? '尚无')),
      h('div', { className: 'dof-metric' }, h('span', null, '最近事件'), h('strong', null, health.lastEventType ?? '尚无')),
      h('div', { className: 'dof-metric' }, h('span', null, '重连次数'), h('strong', null, String(health.reconnects ?? 0))),
      h('div', { className: 'dof-metric' }, h('span', null, '待处理任务'), h('strong', null, String(health.jobsOffered ?? 0))),
      h('div', { className: 'dof-metric' }, h('span', null, '运行中任务'), h('strong', null, String(health.jobs?.running ?? 0))),
      h('div', { className: 'dof-metric' }, h('span', null, '已完成任务'), h('strong', null, String(health.jobs?.completed ?? 0)))) : null,
    h('div', { className: 'dof-card' },
      h('div', { className: 'dof-cardTitle' }, h('h4', null, '设备连接'), h('span', null, '令牌仅存本机')),
      h('div', { className: 'dof-grid' },
        h('label', { className: 'dof-field', 'data-wide': 'true' }, '服务地址',
          h('input', { value: form.baseUrl, placeholder: 'https://office.example.com', 'aria-invalid': invalidAddress,
            onChange: (event) => setForm({ ...form, baseUrl: event.target.value }) }),
          invalidAddress && h('small', null, '请输入有效的 HTTPS 服务地址。')),
        h('label', { className: 'dof-field' }, '设备标识',
          h('input', { value: form.deviceId, placeholder: 'local-wisle', onChange: (event) => setForm({ ...form, deviceId: event.target.value }) })),
        h('label', { className: 'dof-field' }, '设备令牌',
          h('input', { type: 'password', value: form.deviceToken, placeholder: model.tokenConfigured ? '已保存（留空不变）' : '一次性设备令牌', autoComplete: 'new-password', onChange: (event) => setForm({ ...form, deviceToken: event.target.value }) })),
        h('label', { className: 'dof-field' }, '最大并发',
          h('input', { type: 'number', min: 1, max: 4, value: form.maxConcurrency, onChange: (event) => setForm({ ...form, maxConcurrency: event.target.value }) })),
        h('label', { className: 'dof-field' }, '心跳间隔（秒）',
          h('input', { type: 'number', min: 10, max: 300, value: form.heartbeatSeconds, onChange: (event) => setForm({ ...form, heartbeatSeconds: event.target.value }) })),
        h('label', { className: 'dof-field', 'data-wide': 'true' },
          h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } }, '工作区映射',
            h(InfoTip, { subject: localizeText('工作区映射'), content: localizeText('每行填写一条，格式为「别名=/绝对路径」（例如 office-project=/path/to/project）。\n• 仅向 AI Office 暴露别名，不暴露本机真实路径。') })),
          h('textarea', { value: form.workspaces, placeholder: 'office-project=/path/to/ai-office', onChange: (event) => setForm({ ...form, workspaces: event.target.value }) })),
        h('label', { className: 'dof-field', 'data-wide': 'true' },
          h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } }, '指令预设映射',
            h(InfoTip, { subject: localizeText('指令预设映射'), content: localizeText('每行填写一条，格式为「别名=指令内容」。\n• 远端任务指定该别名时，将自动套用对应的预设指令。') })),
          h('textarea', { value: form.instructionPresets, placeholder: 'action-items=转换为负责人、截止时间和验收标准明确的工单', onChange: (event) => setForm({ ...form, instructionPresets: event.target.value }) }))),
      feedbackError
        ? h(FeedbackToast, { text: feedbackError, tone: 'error', sequence: feedbackSequence })
        : notice ? h(FeedbackToast, { text: notice, tone: 'success', holdMs: 6000, sequence: feedbackSequence }) : null,
      h('div', { className: 'dof-actions' },
        h(Button, { kind: 'primary', disabled: Boolean(busy) || !valid || !dirty, onClick: () => void run('save', () => invoke(OFFICE_RPC_ENDPOINTS.configure, {
          baseUrl: form.baseUrl,
          deviceId: form.deviceId,
          ...(form.deviceToken ? { deviceToken: form.deviceToken } : {}),
          maxConcurrency: Number(form.maxConcurrency),
          heartbeatSeconds: Number(form.heartbeatSeconds),
          workspaces: parseMap(form.workspaces, '工作区映射'),
          instructionPresets: parseMap(form.instructionPresets, '指令预设映射'),
        })), loading: busy === 'save', feedback: busy === 'save' ? '保存中…' : undefined, }, '保存并连接'),
        h(Button, { disabled: !model.configured || Boolean(busy), onClick: () => void run('test', () => invoke(OFFICE_RPC_ENDPOINTS.test)), loading: busy === 'test', feedback: busy === 'test' ? '测试中…' : undefined, }, '测试连接'),
        h(Button, { disabled: !model.configured || Boolean(busy), loading: busy === 'reconnect', feedback: busy === 'reconnect' ? '重连中…' : undefined, onClick: () => void run('reconnect', () => invoke(OFFICE_RPC_ENDPOINTS.reconnect)) }, '重新连接'),
        h(Button, { kind: 'danger', disabled: !model.configured || Boolean(busy), loading: busy === 'remove', feedback: busy === 'remove' ? '移除中…' : undefined, onClick: () => void run('remove', () => invoke(OFFICE_RPC_ENDPOINTS.remove, { confirm: true })) }, '移除连接'))),
    hooks && h('div', { className: 'dof-card' },
      h('div', { className: 'dof-cardTitle' }, h('h4', null, '接口地址预览'), h('span', null, '按服务地址自动生成')),
      h('div', { className: 'dof-hooks' },
        [['SSE', hooks.stream], ['Heartbeat', hooks.heartbeat], ['Job', hooks.job], ['Result', hooks.result]].map(([label, url]) => h('div', { className: 'dof-hook', key: label }, h('strong', null, label), h('code', null, url))))));
}
