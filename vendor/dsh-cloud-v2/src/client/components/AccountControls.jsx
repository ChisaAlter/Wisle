import React, { useLayoutEffect, useState } from 'react';
import { AccountField, ConfirmAction, dismissOnEscape, useFieldError, usePendingAction } from './FormControls.jsx';

function failure(result) {
  switch (result?.code) {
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

// The form is unmounted after a successful login. No credentials go into the
// shared store, address registry, diagnostics, or browser persistence.
export function SignIn({ store, external = false, opened, onComplete, onCancel, onBusyChange, loginRef }) {
  const { busy, run } = usePendingAction(onBusyChange);
  const { field, formRef, report, feedback, clear } = useFieldError();
  useLayoutEffect(() => {
    if (opened) formRef.current?.elements.namedItem(external ? 'origin' : 'username')?.focus();
  }, [external, opened, formRef]);
  function submit(event) {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    const origin = data.get('origin')?.trim();
    if (external) {
      if (!origin) return report('origin', '请输入外部云端地址');
      let url;
      try { url = new URL(origin); } catch { /* Show the same feedback for malformed addresses. */ }
      if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        return report('origin', '请填写以 https:// 或 http:// 开头、不含账号和密码的服务地址');
      }
    }
    const login = { usernameOrEmail: data.get('username').trim(), password: data.get('password') };
    if (!login.usernameOrEmail) return report('username', '请输入用户名或邮箱');
    if (!login.password) return report('password', '请输入密码');
    clear();
    store.setState({ accountError: null });
    const displayName = data.get('displayName')?.trim();
    void run(async () => {
      const result = external
        ? await store.addOtherCloud({
            ...login, origin, allowPrivateNetwork: data.has('private'),
            ...(displayName ? { displayName } : {}),
          })
        : await store.authenticate({ action: 'login', ...login });
      if (result?.ok && result.connection?.authenticated) {
        onComplete?.();
        return;
      }
      const target = ['INVALID_CREDENTIALS', 'AUTH_REQUIRED', 'UNAUTHORIZED', 'OAUTH_REFRESH_REVOKED', 'INVALID_GRANT', 'FORBIDDEN'].includes(result?.code)
        ? 'password' : external && ['SSRF_PRIVATE_IP_BLOCKED', 'SSRF_PRIVATE_NETWORK'].includes(result?.code) ? 'private'
        : external && [
          'PRIMARY_ORIGIN_MISMATCH',
          'SSRF_LOOPBACK_BLOCKED',
          'SSRF_LOOPBACK_ORIGIN_DENIED',
          'SSRF_REDIRECT_BLOCKED',
          'SSRF_IMDS_BLOCKED',
          'SSRF_RESERVED_IP_BLOCKED',
          'SSRF_INSECURE_HTTP_BLOCKED',
          'INSECURE_ORIGIN',
        ].includes(result?.code) ? 'origin' : null;
      report(target, failure(result));
    });
  }
  return (
    <form ref={formRef} noValidate className="dshc-inline-form dshc-signin" onSubmit={submit} aria-busy={busy}
      onKeyDown={onCancel ? (e) => dismissOnEscape(e, () => { if (!busy) onCancel(); }) : undefined}>
      {external ? (
        <>
          <AccountField {...field('displayName')} caption="显示名称（可选）" feedback={feedback}
            readOnly={busy} maxLength={128} />
          <AccountField {...field('origin')} caption="外部云端地址" feedback={feedback}
            type="url" readOnly={busy} placeholder="https://cloud.example.com" required maxLength={512} />
        </>
      ) : null}
      <AccountField {...field('username')} caption="用户名或邮箱" feedback={feedback} inputRef={loginRef}
        readOnly={busy} autoComplete="username" required maxLength={255} />
      <AccountField {...field('password')} caption="密码" feedback={feedback}
        type="password" readOnly={busy} autoComplete="current-password" required maxLength={4096} />
      {external ? (
        <div className="dshc-permission">
          <label className="dshc-check"><input type="checkbox" {...field('private')} disabled={busy} />我信任此内网服务，允许连接私有地址</label>
          {feedback('private')}
        </div>
      ) : null}
      <button className="dshc-btn-sm primary" type="submit" disabled={busy}
        data-dshc-action={external ? 'confirm-add-cloud' : 'login'}>
        {busy ? '连接中…' : external ? '连接外部云端' : '登录'}
      </button>
      {feedback()}
    </form>
  );
}

export function AccountRow({ store, account, selected, onRemove }) {
  const { busy, run } = usePendingAction();
  const [error, setError] = useState('');
  const { connectionId, displayName, spaces, spaceId } = account;
  const external = account.kind === 'other-cloud';
  const ready = account.authenticated === true;
  const space = spaces?.find((item) => item.id === spaceId);
  function change(action, extra) {
    setError('');
    store.setState({ accountError: null });
    return run(async () => {
      const res = await store.authenticate({ action, connectionId, ...extra });
      const removing = action === 'logout' || action === 'removeOtherCloud';
      if (!res?.ok) setError(removing ? '未能断开此账号，请检查连接后重试' : failure(res));
      if (res?.serverLoggedOut === false) {
        store.setState({ accountError: '本机已退出，服务端会话注销尚未确认' });
      }
      if (res?.ok && removing) onRemove?.();
      return res?.ok;
    });
  }
  return (
    <div className="dshc-settings-row dshc-account-row">
      <div>
        <div className="dshc-settings-row-title">
          {displayName || account.userId}
          {selected ? <span className="dshc-mini-tag ok">当前账号</span> : null}
          {!ready ? <span className="dshc-mini-tag">未连接</span> : null}
        </div>
        <div className="dshc-settings-row-meta">
          {external ? account.origin : null}
          {space && spaces.length === 1 ? (external ? ' · ' : '') + space.name : null}
          {!ready ? ' 请重新登录或重试连接' : null}
        </div>
      </div>
      <div className="dshc-actions">
        {ready && spaces?.length > 1 ? (
          <select className="dshc-text-input" aria-label="当前空间" value={spaceId} disabled={busy}
            onChange={(e) => void change('selectSpace', { spaceId: e.target.value })}>
            {spaces.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        ) : null}
        {ready && !selected && !external ? (
          <button type="button" className="dshc-btn-sm neutral" disabled={busy}
            onClick={() => void change('selectAccount')}>切换账号</button>
        ) : null}
        {!ready ? (
          <button type="button" className="dshc-btn-sm neutral" disabled={busy}
            onClick={() => void change('reconnect')}>重新连接</button>
        ) : null}
        <ConfirmAction label={external || !ready ? '移除' : '退出登录'} busy={busy}
          confirm={external || !ready ? '确认移除' : '确认退出'} target={displayName || account.userId}
          data-dshc-action={external ? 'remove-other-cloud' : 'logout'} onCancel={() => setError('')}
          onConfirm={() => change(external ? 'removeOtherCloud' : 'logout')} />
      </div>
      {error ? <span className="dshc-form-error" role="alert">{error}</span> : null}
    </div>
  );
}
