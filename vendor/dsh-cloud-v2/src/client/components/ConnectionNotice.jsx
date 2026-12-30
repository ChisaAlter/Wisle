import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { useCloudV2State } from '../store.js';
import { connectionIssue, recoverConnection } from '../launcher-status.js';

const copy = {
  local: ['本机连接已断开', 'Local connection lost'],
  connecting: ['正在连接本机', 'Connecting locally'],
  unavailable: ['无法加载云端连接状态', 'Cloud status unavailable'],
  offline: ['云端已离线', 'Cloud offline'],
  reconnecting: ['正在重新连接云端', 'Reconnecting to cloud'],
  broken: ['云端连接恢复失败', 'Cloud connection failed'],
  expired: ['Wisle 登录已过期', 'Wisle sign-in expired'],
  revoked: ['此设备的授权已撤销', 'Device authorization revoked'],
  conflict: ['云端账号与当前配置不匹配', 'Cloud account mismatch'],
  space: ['请检查云端空间及访问权限', 'Check cloud space and permissions'],
  login: ['重新登录', 'Sign in again'],
  details: ['查看账号设置', 'Account settings'],
  repair: ['一键修复', 'Repair connection'],
  reconnect: ['立即重连', 'Reconnect now'],
  refresh: ['重试', 'Retry'],
  busy: ['正在处理…', 'Working…'],
  failed: ['操作失败，请重试', 'Action failed. Try again.'],
};

export function useLauncherStatus({ store, host, openSettings }) {
  const { active: language } = useSyncExternalStore(fn => host.locale.subscribe(fn), () => host.locale.getSnapshot());
  const zh = language.startsWith('zh');
  const local = useSyncExternalStore(fn => host.connection.state.subscribe(fn), () => host.connection.state.getSnapshot());
  const state = useCloudV2State(store);
  const issue = connectionIssue(state, local);
  const t = key => copy[key][zh ? 0 : 1];
  const busy = state.launcherBusy;
  useEffect(() => {
    if (state.launcherFailure && state.launcherFailure !== (issue?.key ?? issue?.kind)) {
      store.setState({ launcherFailure: null });
    }
  }, [store, state.launcherFailure, issue?.key, issue?.kind]);
  return {
    state, issue, zh, language, busy,
    status: issue && t(issue.kind),
    failure: issue && state.launcherFailure === (issue.key ?? issue.kind) && t('failed'),
    label: issue?.action && t(busy ? 'busy' : issue.action === 'local' ? 'reconnect' : issue.action),
    recover: () => recoverConnection(store, host.connection, issue, openSettings),
  };
}

export function ConnectionNotice(props) {
  const { issue, status, failure, label, recover, busy, zh } = useLauncherStatus(props);
  const [dismissed, setDismissed] = useState(null);
  useEffect(() => { setDismissed(null); }, [issue?.key]);
  if (!issue?.blocking || dismissed === issue.key) return null;
  return <div role="status" className="dshc-connection-notice" data-cloud-notice={issue.kind}>
    <div>{status}</div>
    <button type="button" className="dshc-notice-close" aria-label={zh ? '关闭提示' : 'Dismiss'}
      onClick={() => setDismissed(issue.key)}>×</button>
    {failure && <div className="dshc-form-error">{failure}</div>}
    <div className="dshc-actions">
      <button type="button" className="dshc-btn-sm neutral" disabled={busy} onClick={recover}>{label}</button>
      {issue.action !== 'details' && <button type="button" className="dshc-btn-sm ghost"
        onClick={() => props.openSettings('account')}>{zh ? '详情' : 'Details'}</button>}
    </div>
  </div>;
}
