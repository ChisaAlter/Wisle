import React, { useLayoutEffect, useState } from 'react';
import { AUTH_STATES, deriveTargetUxState } from '../../../../../src/shared/env-contract/target-state.js';
import { useCloudV2State } from '../store.js';
import { resolveTargetAxes } from '../transfer-records.js';
import { AccountField, ConfirmAction, dismissOnEscape, useFieldError, usePendingAction } from './FormControls.jsx';

function formatHost(origin) {
  if (!origin || typeof origin !== 'string') return '';
  try { return new URL(origin).host; } catch { return origin; }
}

export function authFailureMessage(result) {
  switch (result?.code) {
    case 'OAUTH_UNSUPPORTED': return '该服务未启用浏览器授权，请使用账号和密码登录';
    case 'OAUTH_CANCELLED': return '已取消浏览器授权';
    case 'OAUTH_TIMEOUT': return '浏览器授权已超时，请重新登录';
    case 'OAUTH_OPEN_BROWSER_FAILED': return '无法打开系统浏览器，请检查默认浏览器设置';
    case 'OAUTH_CALLBACK_ERROR': return '浏览器授权未完成，请重试';
    case 'OAUTH_CODE_MISSING':
    case 'OAUTH_STATE_MISSING':
    case 'OAUTH_STATE_INVALID': return '授权校验未通过，请重新发起登录';
    case 'OAUTH_STATE_REPLAYED': return '该授权链接已失效，请重新发起登录';
    case 'OAUTH_ORIGIN_MISMATCH': return '授权地址与目标服务不一致，已阻止重定向';
    case 'OAUTH_TOKEN_EXCHANGE_FAILED': return '未能完成授权验证，请重试';
    case 'OAUTH_NO_PENDING_FLOW': return '当前没有等待中的浏览器授权';
    case 'INVALID_CREDENTIALS':
    case 'AUTH_REQUIRED':
    case 'UNAUTHORIZED': return '请检查账号和密码后重新登录';
    case 'OAUTH_REFRESH_REVOKED':
    case 'INVALID_GRANT': return '登录授权已失效，请重新登录';
    case 'FORBIDDEN': return '当前账号无权访问此服务，请检查账号权限';
    case 'PRIMARY_ORIGIN_MISMATCH': return '此地址属于 Wisle 云端，请在主账号区域登录';
    case 'SPACE_ACCESS_DENIED': return '请确认你仍是这个空间的成员';
    case 'SPACE_ID_REQUIRED': return '该账号属于多个空间，请先选择默认空间后重试';
    case 'SSRF_PRIVATE_IP_BLOCKED':
    case 'SSRF_PRIVATE_NETWORK': return '这是内网地址，请先确认你信任该服务';
    case 'SSRF_LOOPBACK_BLOCKED':
    case 'SSRF_LOOPBACK_ORIGIN_DENIED': return '禁止连接未授权的本地回环地址';
    case 'SSRF_REDIRECT_BLOCKED': return '目标云端发生了未授权跳转，已阻止连接';
    case 'SSRF_IMDS_BLOCKED': return '禁止连接云元数据服务地址';
    case 'SSRF_RESERVED_IP_BLOCKED': return '禁止连接保留地址或组播地址';
    case 'SSRF_INSECURE_HTTP_BLOCKED':
    case 'INSECURE_ORIGIN': return '请使用受信任的 HTTPS 地址，或勾选信任内网服务';
    case 'PROXY_CONNECT_FAILED': return '代理连接失败，请检查代理配置和网络';
    case 'SSRF_TIMEOUT':
    case 'SSRF_DNS_EMPTY': return '无法连接到目标云端地址，请检查网络、DNS 或代理设置';
    case 'WORKTREE_CLEANUP_PENDING': return '上一次切换的工作树仍在清理中，请稍后重试';
    case 'WORKTREE_SYMLINK_ESCAPE': return '项目包含指向工作区外的符号链接，已阻止操作';
    case 'WORKTREE_GIT_DIR_FORBIDDEN': return '禁止修改项目中的 .git 目录';
    case 'CONNECTION_CHANGED': return '连接已变化，请重新选择空间';
    case 'VALIDATION_ERROR': return '请检查网络地址和登录信息';
    default: return '未能连接云端，请检查服务地址、登录信息和网络';
  }
}

export function OAuthWaitingBanner({ pendingOAuth, store }) {
  const { busy, run } = usePendingAction();
  const [error, setError] = useState('');
  const host = pendingOAuth?.kind === 'other-cloud' ? formatHost(pendingOAuth.origin) : '';
  const committing = pendingOAuth.phase === 'committing';
  const waiting = !committing && pendingOAuth.phase !== 'exchanging';

  function reopen() {
    setError('');
    void run(async () => {
      const res = await store.reopenOAuth(pendingOAuth.flowId);
      if (!res?.ok) setError(authFailureMessage(res));
    });
  }

  function cancel() {
    setError('');
    void run(async () => {
      const res = await store.cancelOAuth(pendingOAuth.flowId);
      if (!res?.ok) setError(authFailureMessage(res));
    });
  }

  return (
    <div className="dshc-oauth-wait" role="status" data-dshc-oauth-wait={pendingOAuth?.kind || 'primary-cloud'}>
      <div className="dshc-oauth-wait-main">
        <span className="dshc-oauth-dot" aria-hidden="true" />
        <span>
          {waiting ? '正在等待浏览器完成授权…' : '正在完成登录…'}
          {host ? <span className="dshc-mono">（{host}）</span> : null}
        </span>
      </div>
      {!committing && <div className="dshc-actions">
        {waiting && <button type="button" className="dshc-btn-sm neutral" data-dshc-action="oauth-reopen"
          disabled={busy} onClick={reopen}>重新打开浏览器</button>}
        <button type="button" className="dshc-btn-sm ghost" data-dshc-action="oauth-cancel"
          disabled={busy} onClick={cancel}>取消</button>
      </div>}
      {error ? <span role="alert" className="dshc-form-error">{error}</span> : null}
    </div>
  );
}

// External/self-hosted clouds use browser OAuth PKCE first and transition to
// password mode ONLY when the server explicitly returns `OAUTH_UNSUPPORTED`.
// Passwords never go into React state, the shared store, or persistence.
export function ExternalCloudForm({ store, opened, onPending, onComplete, onCancel, onBusyChange }) {
  const { busy, run } = usePendingAction(onBusyChange);
  const { field, formRef, report, feedback, clear } = useFieldError();
  const [mode, setMode] = useState('oauth');

  useLayoutEffect(() => {
    if (!opened) return;
    const focusName = mode === 'password' ? 'username' : 'origin';
    formRef.current?.elements.namedItem(focusName)?.focus();
  }, [opened, mode, formRef]);

  function mapErrorField(code) {
    if (['INVALID_CREDENTIALS', 'AUTH_REQUIRED', 'UNAUTHORIZED', 'OAUTH_REFRESH_REVOKED', 'INVALID_GRANT', 'FORBIDDEN'].includes(code)) {
      return 'password';
    }
    if (['SSRF_PRIVATE_IP_BLOCKED', 'SSRF_PRIVATE_NETWORK'].includes(code)) return 'private';
    if ([
      'PRIMARY_ORIGIN_MISMATCH',
      'OAUTH_ORIGIN_MISMATCH',
      'SSRF_LOOPBACK_BLOCKED',
      'SSRF_LOOPBACK_ORIGIN_DENIED',
      'SSRF_REDIRECT_BLOCKED',
      'SSRF_IMDS_BLOCKED',
      'SSRF_RESERVED_IP_BLOCKED',
      'SSRF_INSECURE_HTTP_BLOCKED',
      'INSECURE_ORIGIN',
    ].includes(code)) return 'origin';
    return null;
  }

  function submit(event) {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    const origin = data.get('origin')?.trim();
    if (!origin) return report('origin', '请输入外部云端地址');
    let url;
    try { url = new URL(origin); } catch { /* Show the same feedback for malformed addresses. */ }
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      return report('origin', '请填写以 https:// 或 http:// 开头、不含账号和密码的服务地址');
    }
    const displayName = data.get('displayName')?.trim();
    const allowPrivateNetwork = data.has('private');

    if (mode === 'password') {
      const login = { usernameOrEmail: data.get('username')?.trim() || '', password: data.get('password') || '' };
      if (!login.usernameOrEmail) return report('username', '请输入用户名或邮箱');
      if (!login.password) return report('password', '请输入密码');
      clear();
      store.setState({ accountError: null });
      void run(async () => {
        const result = await store.addOtherCloud({
          ...login, origin, allowPrivateNetwork,
          ...(displayName ? { displayName } : {}),
        });
        if (result?.ok && result.connection?.authenticated) {
          onComplete?.();
          return;
        }
        report(mapErrorField(result?.code), authFailureMessage(result));
      });
      return;
    }

    clear();
    store.setState({ accountError: null });
    void run(async () => {
      const result = await store.startOAuth({
        kind: 'other-cloud',
        origin,
        allowPrivateNetwork,
        ...(displayName ? { displayName } : {}),
      });
      if (result?.ok && result.pending) {
        onPending?.();
        return;
      }
      if (result?.code === 'OAUTH_UNSUPPORTED') {
        clear();
        setMode('password');
        return;
      }
      report(mapErrorField(result?.code), authFailureMessage(result));
    });
  }

  const originField = field('origin');
  return (
    <form ref={formRef} noValidate className="dshc-inline-form dshc-signin" onSubmit={submit} aria-busy={busy}
      onKeyDown={onCancel ? (e) => dismissOnEscape(e, () => { if (!busy) onCancel(); }) : undefined}>
      <AccountField {...field('displayName')} caption="显示名称（可选）" feedback={feedback}
        readOnly={busy} maxLength={128} />
      <AccountField {...originField} caption="服务地址" feedback={feedback}
        type="url" readOnly={busy} placeholder="https://cloud.example.com" required maxLength={512}
        onChange={(e) => {
          originField.onChange?.(e);
          if (mode === 'password') setMode('oauth');
        }} />
      {mode === 'password' ? (
        <>
          <p className="dshc-oauth-note" role="status">{authFailureMessage({ code: 'OAUTH_UNSUPPORTED' })}</p>
          <AccountField {...field('username')} caption="用户名或邮箱" feedback={feedback}
            readOnly={busy} autoComplete="username" required maxLength={255} />
          <AccountField {...field('password')} caption="密码" feedback={feedback}
            type="password" readOnly={busy} autoComplete="current-password" required maxLength={4096} />
        </>
      ) : null}
      <div className="dshc-permission">
        <label className="dshc-check"><input type="checkbox" {...field('private')} disabled={busy} />我信任此内网服务，允许连接私有地址</label>
        {feedback('private')}
      </div>
      <button className="dshc-btn-sm primary" type="submit" disabled={busy}
        data-dshc-action="confirm-add-cloud">
        {busy ? '连接中…' : mode === 'password' ? '连接外部云端' : '在浏览器中连接'}
      </button>
      {feedback()}
    </form>
  );
}

export function formatModelSyncGrantTitle(grant) {
  const providers = Array.isArray(grant?.syncedProviders) ? grant.syncedProviders : [];
  if (!providers.length) return '切换时将自动同步本地模型';
  const names = providers.slice(0, 4).map((p) => p?.name || p?.id).filter(Boolean);
  const suffix = providers.length > 4 ? `等 ${providers.length} 个供应商` : '';
  return `已授权自动同步本地模型（${names.join('、')}${suffix}）`;
}

export function AccountAvatar({ src, initial }) {
  const [failed, setFailed] = useState(false);
  return (
    <span className="dshc-account-avatar" aria-hidden="true">
      {src && !failed ? (
        <img src={src} alt="" referrerPolicy="no-referrer" draggable={false} onError={() => setFailed(true)} />
      ) : initial}
    </span>
  );
}

export function AccountRow({ store, account, selected, onRemove }) {
  const { busy, run } = usePendingAction();
  const [error, setError] = useState('');
  const [managing, setManaging] = useState(false);
  const email = useCloudV2State(store, (s) => s.user?.email);
  const targetStates = useCloudV2State(store, (s) => s.targetStates);
  const offlineTargets = useCloudV2State(store, (s) => s.offlineTargets);
  const targets = useCloudV2State(store, (s) => s.targets);
  const modelSyncGrants = useCloudV2State(store, (s) => (Array.isArray(s.modelSyncGrants) ? s.modelSyncGrants : []));
  const { connectionId, displayName, spaces, spaceId } = account;
  const external = account.kind === 'other-cloud';
  const label = displayName || account.userId || (external ? formatHost(account.origin) : 'Wisle');
  const initial = String(label).trim().slice(0, 1).toUpperCase() || (external ? 'E' : 'W');
  const accountGrants = modelSyncGrants.filter(
    (g) => g && g.connectionId === connectionId && g.targetKind === account.kind,
  );
  const activeGrant = accountGrants.find((g) => g.spaceId === spaceId) ?? null;
  const otherSpaceGrants = accountGrants.filter((g) => g !== activeGrant);
  const matchingTarget = account.targetKey
    ? targets.find((t) => t.targetKey === account.targetKey) ?? null
    : targets.find((t) => t.connectionId === connectionId && t.kind === account.kind && (!spaceId || t.spaceId === spaceId)) ?? null;
  const axes = resolveTargetAxes({ target: matchingTarget, connection: account, targetStates, offlineTargets });
  const ux = deriveTargetUxState(axes);
  const isRestoring = axes.authState === AUTH_STATES.RESTORING;
  const isAuthExpired = axes.authState === AUTH_STATES.AUTH_EXPIRED;
  const isSignedOut = axes.authState === AUTH_STATES.SIGNED_OUT;
  const ready = axes.authState === AUTH_STATES.AUTHENTICATED;
  const liveGen = matchingTarget?.generationId ?? account.generationId;
  const disabledReason = matchingTarget?.disabledReason || account.disabledReason || null;
  const spaceUnavailable = ready
    && (liveGen === 0 || (matchingTarget?.accessGates?.canControl === false && !ux.label))
    && Boolean(disabledReason);
  const spaceTag = disabledReason === 'SPACE_ACCESS_DENIED'
    ? '无空间权限'
    : disabledReason === 'SPACE_ID_REQUIRED'
      ? '需选择空间'
      : '暂未连接';
  const space = spaces?.find((item) => item.id === spaceId);

  function change(action, extra) {
    setError('');
    store.setState({ accountError: null });
    return run(async () => {
      const res = await store.authenticate({ action, connectionId, ...extra });
      const removing = action === 'logout' || action === 'removeOtherCloud';
      if (!res?.ok) setError(removing ? '未能断开此账号，请检查连接后重试' : authFailureMessage(res));
      if (res?.serverLoggedOut === false) {
        store.setState({ accountError: '本机已退出，服务端会话注销尚未确认' });
      }
      if (res?.ok && removing) onRemove?.();
      return res?.ok;
    });
  }

  function relogin() {
    setError('');
    store.setState({ accountError: null });
    return run(async () => {
      const res = await store.startOAuth({
        kind: account.kind,
        ...(external ? {
          origin: account.origin,
          ...(displayName ? { displayName } : {}),
          allowPrivateNetwork: account.allowPrivateNetwork === true,
        } : {}),
      });
      if (!res?.ok) setError(authFailureMessage(res));
      return res?.ok;
    });
  }

  function openCenter() {
    setError('');
    return run(async () => {
      const res = await store.openAccountCenter(connectionId);
      if (!res?.ok) setError(authFailureMessage(res));
      return res?.ok;
    });
  }

  function revokeModelSync(grantKey) {
    setError('');
    return run(async () => {
      const res = typeof store.revokeModelSync === 'function'
        ? await store.revokeModelSync(grantKey)
        : { ok: false };
      if (!res?.ok) setError(res?.message || '未能关闭模型同步，请重试');
      return res?.ok;
    });
  }

  const statusTag = isRestoring
    ? <span className="dshc-mini-tag">恢复中</span>
    : isAuthExpired
      ? <span className="dshc-mini-tag warn">{ux.label}</span>
      : spaceUnavailable
        ? <span className="dshc-mini-tag warn">{spaceTag}</span>
        : ux.label
          ? <span className="dshc-mini-tag">{ux.label}</span>
          : isSignedOut
            ? <span className="dshc-mini-tag">未登录</span>
            : liveGen === 0 && ready
              ? <span className="dshc-mini-tag">暂未连接</span>
              : null;
  const canRemove = external || !ready;
  const showReconnect = (!ready && !isRestoring && !isAuthExpired) || spaceUnavailable || (ready && liveGen === 0);
  const managed = ready && selected && !external && !showReconnect;
  const showEmail = selected && email?.includes('@') && email !== label;
  return (
    <div className="dshc-settings-row dshc-account-row" data-current={selected || undefined}>
      <div className="dshc-settings-row-left">
        <AccountAvatar key={account.avatarUrl} src={account.avatarUrl} initial={initial} />
        <div>
          <div className="dshc-settings-row-title">
            {label}
            {statusTag}
          </div>
          <div className="dshc-settings-row-meta">
            {external ? account.origin : showEmail ? email : null}
            {space && spaces.length === 1 && !showEmail ? (external ? ' · ' : '') + space.name : null}
          </div>
        </div>
      </div>
      {managed && (
        <button type="button" className="dshc-btn-sm neutral" data-dshc-action="manage-account" aria-expanded={managing}
          onClick={() => setManaging(!managing)}>管理账号</button>
      )}
      {(!managed || managing) && (
        <div className="dshc-actions dshc-account-actions">
          {ready && spaces?.length > 1 ? (
            <select className="dshc-text-input dshc-space-select" aria-label="当前空间" value={spaceId || ''} disabled={busy}
              onChange={(e) => void change('selectSpace', { spaceId: e.target.value })}>
              {spaces.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          ) : null}
          {ready && selected && !external ? (
            <button type="button" className="dshc-btn-sm neutral" data-dshc-action="account-center" disabled={busy}
              onClick={() => void openCenter()}>账号中心</button>
          ) : null}
          {isAuthExpired ? (
            <button type="button" className="dshc-btn-sm primary" data-dshc-action="relogin-account" disabled={busy}
              onClick={() => void relogin()}>重新登录</button>
          ) : null}
          {showReconnect ? (
            <button type="button" className="dshc-btn-sm neutral" disabled={busy}
              onClick={() => void change('reconnect')}>重新连接</button>
          ) : null}
          <ConfirmAction label={canRemove ? '移除' : '退出登录'} busy={busy}
            confirm={canRemove ? '确认移除' : '确认退出'} target={label}
            data-dshc-action={external ? 'remove-other-cloud' : 'logout'} onCancel={() => setError('')}
            onConfirm={() => change(external ? 'removeOtherCloud' : 'logout')} />
        </div>
      )}
      {accountGrants.length > 0 ? (
        <div className="dshc-model-sync-sublist">
          {activeGrant ? (
            <div className="dshc-model-sync-subrow">
              <span className="dshc-model-sync-sublabel" title={formatModelSyncGrantTitle(activeGrant)}
                data-dshc-model-sync-badge={activeGrant.grantKey}>
                自动同步模型
                {activeGrant.syncedProviders?.length > 0 ? ` · ${activeGrant.syncedProviders.length} 个供应商` : ''}
              </span>
              <button type="button" className="dshc-btn-sm ghost" data-dshc-action="revoke-model-sync"
                data-dshc-grant-key={activeGrant.grantKey} disabled={busy}
                onClick={() => void revokeModelSync(activeGrant.grantKey)}>关闭模型同步</button>
            </div>
          ) : null}
          {otherSpaceGrants.map((grant) => (
            <div className="dshc-model-sync-subrow" key={grant.grantKey} data-dshc-model-sync-badge={grant.grantKey}>
              <span className="dshc-model-sync-sublabel" title={formatModelSyncGrantTitle(grant)}>
                {grant.spaceName || grant.displayName || '云端空间'} · 自动同步模型
                {grant.syncedProviders?.length > 0 ? `（${grant.syncedProviders.length} 个供应商）` : ''}
              </span>
              <button
                type="button"
                className="dshc-btn-sm ghost"
                data-dshc-action="revoke-model-sync"
                data-dshc-grant-key={grant.grantKey}
                disabled={busy}
                onClick={() => void revokeModelSync(grant.grantKey)}
              >
                关闭
              </button>
            </div>
          ))}
        </div>
      ) : null}
      {error ? <span className="dshc-form-error" role="alert">{error}</span> : null}
    </div>
  );
}
