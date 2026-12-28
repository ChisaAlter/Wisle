import React, { useLayoutEffect, useRef, useState } from 'react';
import { IconLocal, IconPeer } from '../icons.jsx';
import { useCloudV2State } from '../store.js';
import { AccountRow, SignIn } from './AccountControls.jsx';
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
  const { devices, primaryConnectionId, deviceError } = useCloudV2State(store);
  const { busy, run } = usePendingAction();
  const [refreshTrigger, returnToDevices] = useSectionTrigger(busy);
  const [error, setError] = useState('');
  const [failedDevice, setFailedDevice] = useState(null);

  function refresh() {
    return run(async () => {
      const res = await store.authenticate({ action: 'refreshDevices', connectionId: primaryConnectionId });
      setError(res.ok ? '' : '未能刷新设备列表，请重试');
      if (res.ok) setFailedDevice(null);
      returnToDevices();
    });
  }

  function remove(d) {
    return run(async () => {
      const res = await store.revokeDevice(d.deviceId);
      setFailedDevice(res.ok ? null : d.deviceId);
      if (res.ok) returnToDevices();
      return res.ok;
    });
  }

  return (
    <div className="dshc-settings-card">
      <div className="dshc-settings-card-head">
        <div className="dshc-settings-card-title">我的设备</div>
        <button ref={refreshTrigger} type="button" className="dshc-btn-sm ghost" onClick={() => void refresh()} disabled={busy}>刷新设备</button>
      </div>
      {error || deviceError ? <span role="alert" className="dshc-form-error">{error || '设备列表未能更新，请重试'}</span> : null}
      {!devices.length && !deviceError ? <div className="dshc-credit-footnote">暂无已登录设备</div> : null}
      {devices.map((d) => (
        <div className="dshc-settings-row" key={d.deviceId}>
          <div className="dshc-settings-row-left">
            {d.current ? <IconLocal size={16} /> : <IconPeer size={16} />}
            <div>
              <div className="dshc-settings-row-title">
                {d.name}
                <span className={`dshc-mini-tag ${d.online ? 'ok' : ''}`}>{d.online ? '在线' : '离线'}</span>
              </div>
              {d.note && <div className="dshc-settings-row-meta">{d.note}</div>}
            </div>
          </div>
          {!d.current && (
            <ConfirmAction target={d.name} label="移除设备" confirm="确认移除" variant="neutral"
              data-dshc-revoke-device={d.deviceId} busy={busy} onConfirm={() => remove(d)}
              onCancel={() => { if (d.deviceId === failedDevice) setFailedDevice(null); }} />
          )}
          {failedDevice === d.deviceId && <span role="alert" className="dshc-form-error">未能移除此设备，请重试或刷新设备列表</span>}
        </div>
      ))}
    </div>
  );
}

export function CloudV2SettingsSection({ store }) {
  const state = useCloudV2State(store);
  const { signedIn, connections, primaryConnectionId, otherClouds, creditScope } = state;
  const [addCloud, toggleCloud] = useState(false);
  const [addAccount, toggleAccount] = useState(false);
  const [connectingCloud, setConnectingCloud] = useState(false);
  const [connectingAccount, setConnectingAccount] = useState(false);
  const [cloudTrigger, returnToClouds] = useSectionTrigger(connectingCloud);
  const loginRef = useRef(null);
  const [accountTrigger, returnToAccounts] = useSectionTrigger(connectingAccount, loginRef);
  const accounts = connections.filter((c) => c.kind === 'primary-cloud');
  const unavailable = state.available === false || !store.bridge?.authAction;
  return (
    <div className="dshc-settings" data-dshc-settings="account-cloud-devices">
      <h2 className="dshc-settings-title">账号、云端与设备</h2>
      {state.accountError ? <div className="dshc-form-error" role="alert">{state.accountError}</div> : null}
      {state.connectionError ? <div role="alert" className="dshc-form-error">{state.connectionError}</div> : null}
      <div className="dshc-settings-card">
        <div className="dshc-settings-card-head">
          <div>
            <div className="dshc-settings-card-title">主云端与订阅点数</div>
            <div className="dshc-settings-card-sub">{state.primaryOrigin || 'Wisle 云端'}</div>
          </div>
          {signedIn ? (
            <button ref={accountTrigger} type="button" className="dshc-btn-sm neutral" aria-expanded={addAccount}
              disabled={unavailable || connectingAccount} onClick={() => toggleAccount(!addAccount)}>
              {addAccount ? '取消' : '添加账号'}
            </button>
          ) : null}
        </div>
        {accounts.map((account) => (
          <AccountRow key={account.connectionId} store={store} account={account} selected={account.connectionId === primaryConnectionId}
            onRemove={returnToAccounts} />
        ))}
        {(!signedIn || addAccount) && (unavailable ? (
          <div className="dshc-credit-footnote">暂时无法连接云端服务，本机会话仍可使用。</div>
        ) : <SignIn store={store} loginRef={loginRef} opened={addAccount} onBusyChange={setConnectingAccount}
          onCancel={signedIn ? () => { toggleAccount(false); accountTrigger.current?.focus(); } : undefined}
          onComplete={() => { toggleAccount(false); returnToAccounts(); }} />)}
        {signedIn ? <CreditDetails key={creditScope} store={store} /> : null}
      </div>
      {signedIn ? <Devices key={primaryConnectionId} store={store} /> : null}
      <div className="dshc-settings-card">
        <div className="dshc-settings-card-head">
          <div>
            <div className="dshc-settings-card-title">其他云端</div>
            <div className="dshc-settings-card-sub">连接团队的自建服务，仅使用该服务的账号登录。</div>
          </div>
          <button ref={cloudTrigger} type="button" className="dshc-btn-sm neutral" data-dshc-action="toggle-add-cloud"
            aria-expanded={addCloud} disabled={unavailable || connectingCloud}
            onClick={() => toggleCloud(!addCloud)}>{addCloud ? '取消' : '添加外部云端'}</button>
        </div>
        {addCloud ? <SignIn store={store} external opened onBusyChange={setConnectingCloud}
          onCancel={() => { toggleCloud(false); cloudTrigger.current?.focus(); }}
          onComplete={() => { toggleCloud(false); returnToClouds(); }} /> : null}
        {otherClouds.map((account) => <AccountRow key={account.connectionId} store={store} account={account}
          onRemove={returnToClouds} />)}
      </div>
    </div>
  );
}
