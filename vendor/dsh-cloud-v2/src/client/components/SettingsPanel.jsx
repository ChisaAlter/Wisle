import React, { useLayoutEffect, useRef, useState } from 'react';
import { IconCloud, IconDesktop, IconLocal, IconMore, IconRefresh, IconShare, WisleBrandGlyph } from '../icons.jsx';
import { useCloudV2State } from '../store.js';
import { AccountRow, ExternalCloudForm, OAuthWaitingBanner, authFailureMessage, formatModelSyncGrantTitle } from './AccountControls.jsx';
import { CreditDetails } from './CreditDetails.jsx';
import { ConfirmAction, usePendingAction } from './FormControls.jsx';

// When the owning row disappears, return keyboard focus to its section.
// A user who already moved on to another control keeps that focus.
function useSectionTrigger(busy, fallback) {
  const trigger = useRef(null);
  const [restore, setRestore] = useState(false);
  useLayoutEffect(() => {
    if (!restore || busy) return;
    if (document.activeElement === document.body) {
      const target = trigger.current ?? fallback?.current;
      target?.focus();
    }
    setRestore(false);
  }, [busy, restore, fallback]);
  return [trigger, () => setRestore(true)];
}

function Devices({ store }) {
  const { devices, primaryConnectionId, deviceError, modelSyncGrants } = useCloudV2State(store);
  const { busy, run } = usePendingAction();
  const [refreshTrigger, returnToDevices] = useSectionTrigger(busy);
  const [error, setError] = useState('');
  const [failedDevice, setFailedDevice] = useState(null);
  const [failedSyncDevice, setFailedSyncDevice] = useState(null);
  const [expanded, setExpanded] = useState(null);
  const peerGrants = Array.isArray(modelSyncGrants)
    ? modelSyncGrants.filter((g) => g && g.targetKind === 'peer-device')
    : [];

  function refresh() {
    return run(async () => {
      const res = await store.authenticate({ action: 'refreshDevices', connectionId: primaryConnectionId });
      setError(res.ok ? '' : '未能刷新设备列表，请重试');
      if (res.ok) {
        setFailedDevice(null);
        setFailedSyncDevice(null);
      }
      returnToDevices();
    });
  }

  function remove(d) {
    return run(async () => {
      const res = await store.revokeDevice(d.deviceId);
      setFailedDevice(res.ok ? null : d.deviceId);
      if (res.ok) { setExpanded(null); returnToDevices(); }
      return res.ok;
    });
  }

  function revokeDeviceModelSync(grantKey, deviceId) {
    return run(async () => {
      const res = typeof store.revokeModelSync === 'function'
        ? await store.revokeModelSync(grantKey)
        : { ok: false };
      setFailedSyncDevice(res?.ok ? null : deviceId);
      return res?.ok;
    });
  }

  return (
    <div className="dshc-section">
      <div className="dshc-settings-card-head">
        <h3>我的设备 <span className="dshc-count">{devices.length}</span></h3>
        <button ref={refreshTrigger} type="button" className="dshc-btn-sm ghost" onClick={() => void refresh()} disabled={busy}>
          <IconRefresh size={15} />刷新设备
        </button>
      </div>
      <div className="dshc-settings-card">
        {error || deviceError ? <span role="alert" className="dshc-form-error">{error || '设备列表未能更新，请重试'}</span> : null}
        {!devices.length && !deviceError ? <div className="dshc-credit-footnote">暂无已登录设备</div> : null}
        {devices.map((d) => {
          const deviceGrant = !d.current ? (peerGrants.find((g) => g.deviceId === d.deviceId) ?? null) : null;
          return (
            <div className="dshc-device" key={d.deviceId}>
              <div className="dshc-device-line">
                {d.icon === 'desktop' ? <IconDesktop size={20} /> : <IconLocal size={20} />}
                <span className="dshc-device-name" title={d.name}>{d.name}</span>
                {d.current && <span className="dshc-mini-tag">本机</span>}
                {deviceGrant && (
                  <span className="dshc-mini-tag" title={formatModelSyncGrantTitle(deviceGrant)}
                    data-dshc-model-sync-badge={deviceGrant.grantKey}>自动同步模型</span>
                )}
                <span className="dshc-device-status" data-online={d.online} title={d.note}>
                  {d.online ? '在线' : '离线'}
                </span>
                {d.current ? <span className="dshc-device-slot" /> : (
                  <button type="button" className="dshc-btn-sm ghost dshc-device-slot"
                    aria-label={d.name + ' 的设备操作'} aria-expanded={expanded === d.deviceId}
                    disabled={busy} onClick={() => setExpanded(expanded === d.deviceId ? null : d.deviceId)}>
                    <IconMore size={18} />
                  </button>
                )}
              </div>
              {!d.current && expanded === d.deviceId && (
                <div className="dshc-actions">
                  {d.note && !['当前离线', '在线'].includes(d.note) && <span className="dshc-credit-footnote">{d.note}</span>}
                  {deviceGrant ? (
                    <button
                      type="button"
                      className="dshc-btn-sm ghost"
                      data-dshc-action="revoke-model-sync"
                      data-dshc-grant-key={deviceGrant.grantKey}
                      disabled={busy}
                      onClick={() => void revokeDeviceModelSync(deviceGrant.grantKey, d.deviceId)}
                    >
                      关闭模型同步
                    </button>
                  ) : null}
                  <ConfirmAction target={d.name} label="移除设备" confirm="确认移除" variant="neutral"
                    data-dshc-revoke-device={d.deviceId} busy={busy} onConfirm={() => remove(d)}
                    onCancel={() => { if (d.deviceId === failedDevice) setFailedDevice(null); }} />
                </div>
              )}
              {failedDevice === d.deviceId && <span role="alert" className="dshc-form-error">未能移除此设备，请重试或刷新设备列表</span>}
              {failedSyncDevice === d.deviceId && <span role="alert" className="dshc-form-error">未能关闭此设备的模型同步，请重试</span>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function ModelVaultSetting({ store, account }) {
  const enabled = useCloudV2State(store, state => state.modelVaultEnabled === true);
  const { busy, run } = usePendingAction();
  const [error, setError] = useState(false);

  function toggle() {
    return run(async () => {
      const result = await store.authenticate({
        action: 'setModelVault', connectionId: account.connectionId, spaceId: account.spaceId, enabled: !enabled,
      });
      setError(!result.ok);
      return result.ok;
    });
  }

  return (
    <div className="dshc-settings-row dshc-service">
      <IconCloud size={20} />
      <div>
        <div className="dshc-settings-row-title">模型云端</div>
        <div className="dshc-credit-footnote" id="dshc-vault-policy">在同一账号的当前空间内同步模型配置与 API 密钥。</div>
        {error && <span role="alert" className="dshc-form-error">未能更新设置，请重试</span>}
      </div>
      <button type="button" className="dshc-btn-sm dshc-share-switch" role="switch"
        aria-label="模型云端" aria-describedby="dshc-vault-policy" aria-checked={enabled} disabled={busy}
        onClick={() => void toggle()}><span>{enabled ? '关闭' : '开启'}</span></button>
    </div>
  );
}

function CloudSharing({ store }) {
  const { primaryConnectionId, cloudShare } = useCloudV2State(store);
  const { busy, run } = usePendingAction();
  const [error, setError] = useState('');

  function toggleSharing() {
    return run(async () => {
      const res = await store.authenticate({
        action: 'setCloudShare', connectionId: primaryConnectionId, enabled: !cloudShare.enabled,
      });
      setError(res.ok ? '' : '未能更改云端共享，请重试');
      return res.ok;
    });
  }

  return (
    <>
      <div className="dshc-settings-row dshc-service">
        <IconShare size={20} />
        <div>
          <div className="dshc-settings-row-title">云端共享</div>
          <div className="dshc-credit-footnote">{!cloudShare ? '连接个人空间后可用'
            : cloudShare.enabled && !cloudShare.online ? '已开启，等待本机服务连接'
              : '本机在线时，同账号设备可访问本机的会话、文件夹和大肥鱼。'}</div>
        </div>
        {cloudShare && <button type="button" className="dshc-btn-sm dshc-share-switch" role="switch"
          aria-label="云端共享" aria-checked={cloudShare.enabled} disabled={busy}
          onClick={() => void toggleSharing()}><span>{cloudShare.enabled ? '关闭共享' : '开启共享'}</span></button>}
      </div>
      {error && <span role="alert" className="dshc-form-error">{error}</span>}
    </>
  );
}

export function CloudV2SettingsSection({ store }) {
  const state = useCloudV2State(store);
  const { signedIn, connections, primaryConnectionId, otherClouds, creditScope, pendingOAuth, oauthError } = state;
  const [addCloud, toggleCloud] = useState(false);
  const [connectingCloud, setConnectingCloud] = useState(false);
  const [startPrimaryError, setStartPrimaryError] = useState('');
  const { busy: startingPrimary, run: runPrimary } = usePendingAction();
  const [cloudTrigger, returnToClouds] = useSectionTrigger(connectingCloud);
  const [loginRef, returnToAccounts] = useSectionTrigger(startingPrimary);
  const account = connections.find((c) => c.kind === 'primary-cloud'
    && (!primaryConnectionId || c.connectionId === primaryConnectionId));
  const unavailable = state.available === false || !store.bridge?.authAction;
  const pendingPrimaryOAuth = pendingOAuth?.kind === 'primary-cloud' ? pendingOAuth : null;
  const pendingExternalOAuth = pendingOAuth?.kind === 'other-cloud' ? pendingOAuth : null;
  const primaryOAuthError = startPrimaryError || (oauthError?.kind === 'primary-cloud' ? authFailureMessage(oauthError) : '');

  function startPrimaryOAuth() {
    setStartPrimaryError('');
    store.setState({ accountError: null });
    return runPrimary(async () => {
      const res = await store.startOAuth({ kind: 'primary-cloud' });
      if (!res?.ok) setStartPrimaryError(authFailureMessage(res));
    });
  }

  return (
    <div className="dshc-settings" data-dshc-settings="account">
      {state.accountError ? <div className="dshc-form-error" role="alert">{state.accountError}</div> : null}
      {state.connectionError ? <div role="alert" className="dshc-form-error">{state.connectionError}</div> : null}
      <div className="dshc-settings-card-head">
        <h2 className="dshc-settings-title">我的账号</h2>
        {!signedIn && !unavailable && !pendingPrimaryOAuth && account?.authState !== 'auth_expired' ? (
          <button ref={loginRef} type="button" className="dshc-btn-sm primary" data-dshc-action="oauth-login"
            disabled={startingPrimary} onClick={() => void startPrimaryOAuth()}>
            {startingPrimary ? '正在打开浏览器…' : account?.authState === 'restoring' ? '改用浏览器登录' : '登录 Wisle 账号'}
          </button>
        ) : null}
      </div>
      <div className="dshc-settings-card">
        {!signedIn && !account && !pendingPrimaryOAuth ? (
          <div className="dshc-card-identity">
            <span className="dshc-brand-avatar" aria-hidden="true"><WisleBrandGlyph size={18} /></span>
            <div className="dshc-settings-card-title">登录后可使用云端算力并管理设备</div>
          </div>
        ) : null}
        {state.primaryOrigin && state.primaryOrigin !== 'https://wisle.net' ? (
          <div className="dshc-settings-card-sub">{state.primaryOrigin}</div>
        ) : null}
        {pendingPrimaryOAuth && !signedIn && <OAuthWaitingBanner key={pendingPrimaryOAuth.flowId} pendingOAuth={pendingPrimaryOAuth} store={store} />}
        {!pendingPrimaryOAuth && primaryOAuthError ? <span role="alert" className="dshc-form-error">{primaryOAuthError}</span> : null}
        {account && (signedIn || !pendingPrimaryOAuth) && <AccountRow key={account.connectionId} store={store} account={account}
          selected={account.connectionId === primaryConnectionId} onRemove={returnToAccounts} />}
        {signedIn && <CreditDetails key={creditScope} store={store} />}
        {!signedIn && unavailable ? (
          <div className="dshc-credit-footnote">暂时无法连接云端服务，本机会话仍可使用。</div>
        ) : null}
      </div>
      {signedIn && pendingPrimaryOAuth && pendingPrimaryOAuth.phase !== 'committing' &&
        <OAuthWaitingBanner key={pendingPrimaryOAuth.flowId} pendingOAuth={pendingPrimaryOAuth} store={store} />}
      {signedIn ? <Devices key={primaryConnectionId} store={store} /> : null}
      <div className="dshc-section">
        <h3>云端服务</h3>
        <div className="dshc-settings-card">
          {signedIn && <CloudSharing key={primaryConnectionId} store={store} />}
          {signedIn && account?.spaceId && <ModelVaultSetting key={account.spaceId} store={store} account={account} />}
          <div className="dshc-settings-row dshc-service">
            <IconCloud size={20} />
            <div>
              <div className="dshc-settings-card-title">外部云端</div>
              <div className="dshc-settings-card-sub">连接团队自建服务</div>
            </div>
            <button ref={cloudTrigger} type="button" className="dshc-btn-sm neutral" data-dshc-action="toggle-add-cloud"
              aria-expanded={addCloud} disabled={unavailable || connectingCloud}
              onClick={() => toggleCloud(!addCloud)}>{addCloud ? '取消' : '添加云端'}</button>
          </div>
          {pendingExternalOAuth ? <OAuthWaitingBanner pendingOAuth={pendingExternalOAuth} store={store} /> : null}
          {!addCloud && oauthError?.kind === 'other-cloud' ? (
            <span role="alert" className="dshc-form-error">{authFailureMessage(oauthError)}</span>
          ) : null}
          {addCloud ? <ExternalCloudForm store={store} opened onBusyChange={setConnectingCloud}
            onPending={() => { toggleCloud(false); cloudTrigger.current?.focus(); }}
            onCancel={() => { toggleCloud(false); cloudTrigger.current?.focus(); }}
            onComplete={() => { toggleCloud(false); returnToClouds(); }} /> : null}
          {otherClouds.map((account) => <AccountRow key={account.connectionId} store={store} account={account}
            onRemove={returnToClouds} />)}
        </div>
      </div>
    </div>
  );
}
