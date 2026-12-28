import React, { useState } from 'react';
import { IconCheck, IconChevronRight, IconCloud, IconDesktop, IconLocal, IconOtherCloud } from '../icons.jsx';
import { useCloudV2State } from '../store.js';
import { resolveTarget } from '../transfer-records.js';

export function listCloudDestinations(state) {
  const primaryAccounts = (state.connections || []).filter((c) => c.kind === 'primary-cloud');
  const primaryOptions = [];
  for (const conn of primaryAccounts) {
    const spaces = Array.isArray(conn.spaces) ? conn.spaces : [];
    if (spaces.length > 1) {
      for (const sp of spaces) {
        const spName = sp.name || sp.id;
        primaryOptions.push({
          key: `${conn.connectionId}:${sp.id}`,
          kind: 'primary-cloud',
          connectionId: conn.connectionId,
          spaceId: sp.id,
          name: primaryAccounts.length > 1 ? `${conn.displayName || 'Wisle 云端'} · ${spName}` : spName,
          origin: conn.origin,
          authenticated: conn.authenticated !== false,
          available: conn.available !== false,
          activeSpaceId: conn.spaceId,
        });
      }
    } else {
      const onlySpace = spaces[0];
      primaryOptions.push({
        key: `${conn.connectionId}:${conn.spaceId || 'default'}`,
        kind: 'primary-cloud',
        connectionId: conn.connectionId,
        spaceId: conn.spaceId || onlySpace?.id || null,
        name: primaryAccounts.length > 1
          ? (conn.displayName || conn.userId || 'Wisle 云端')
          : (onlySpace?.name || conn.displayName || 'Wisle 云端'),
        origin: conn.origin,
        authenticated: conn.authenticated !== false,
        available: conn.available !== false,
        activeSpaceId: conn.spaceId,
      });
    }
  }
  const otherClouds = state.otherClouds || [];
  const total = primaryOptions.length + otherClouds.length;
  const hasMultipleClouds = total > 1 || (!state.signedIn && otherClouds.length > 0);
  return { primaryOptions, otherClouds, hasMultipleClouds };
}

function DeviceRows({ state, isHero, onPick }) {
  const [showOffline, setShowOffline] = useState(false);
  const peers = state.devices.filter((device) => !device.current);
  if (!peers.length) return <EmptyRow label="暂无其他设备" />;
  const onlinePeers = peers.filter((d) => d.online);
  const offlinePeers = peers.filter((d) => !d.online);

  const renderPeer = (device) => {
    const connectionId = device.deviceId || device.id;
    const selector = { kind: 'peer-device', connectionId };
    // Discovery alone doesn't mean the client can open or transfer to this peer.
    let reason = '';
    if (!device.online) reason = '设备当前离线';
    else if (!device.supportsMigration) reason = '需升级对端客户端';
    else if (!resolveTarget(state, selector)) reason = isHero ? '暂不支持新建会话' : '暂不支持迁移';
    return (
      <Destination key={connectionId} icon={device.icon === 'desktop' ? IconDesktop : IconLocal}
        name={device.name} reason={reason}
        onPick={() => onPick('peer-device', { connectionId, displayName: device.name })} />
    );
  };

  return (
    <>
      {onlinePeers.map(renderPeer)}
      {offlinePeers.length > 0 && (
        <>
          {onlinePeers.length > 0 && <div className="dshc-pop-divider" />}
          <button
            type="button"
            className="dshc-menu-row dshc-menu-row--muted"
            role="menuitem"
            data-dshc-action="toggle-offline-peers"
            aria-expanded={showOffline ? 'true' : 'false'}
            onClick={(event) => {
              event.stopPropagation();
              setShowOffline((v) => !v);
            }}
          >
            <span className="dshc-machineDot" aria-hidden="true" />
            <span className="dshc-menu-label">离线</span>
            <span className="dshc-menu-trailing dshc-tabular">
              {offlinePeers.length}
              <IconChevronRight size={12} />
            </span>
          </button>
          {showOffline && offlinePeers.map(renderPeer)}
        </>
      )}
    </>
  );
}

function EmptyRow({ label }) {
  return (
    <button type="button" className="dshc-menu-row" role="menuitem" disabled>
      <span className="dshc-menu-label">{label}</span>
    </button>
  );
}

function Destination({ icon: Icon, name, reason, current, cloud, onPick, dataAttr }) {
  return (
    <button
      type="button"
      className="dshc-menu-row dshc-destination"
      role="menuitem"
      data-dshc-sub-cloud={cloud?.id || dataAttr}
      aria-current={current || undefined}
      disabled={Boolean(reason)}
      title={cloud?.origin || name}
      onClick={reason ? undefined : onPick}
    >
      <span className="dshc-menu-icon"><Icon size={16} /></span>
      <span className="dshc-menu-label">
        <span className="dshc-destination-name">{name}</span>
        {reason && <span className="dshc-destination-note">{reason}</span>}
      </span>
      {current && (
        <span className="dshc-menu-trailing dshc-menu-trailing--accent"><IconCheck size={14} /></span>
      )}
    </button>
  );
}

/** Show the same reason to keyboard, mouse and touch users, including on disabled rows. */
export function TargetDestinations({ store, isHero, transferBlock, onPick }) {
  const state = useCloudV2State(store);
  if (state.activeSubmenu === 'devices') return <DeviceRows state={state} isHero={isHero} onPick={onPick} />;

  const { primaryOptions, otherClouds } = listCloudDestinations(state);
  if (!primaryOptions.length && !otherClouds.length) return <EmptyRow label="暂无云端环境" />;

  const target = state.targetMenuCurrentTarget;
  const currentId = target?.connectionId ?? state.selectedOtherCloudId;
  return (
    <>
      {!state.signedIn && (
        <Destination
          icon={IconCloud}
          name="登录 Wisle 云端"
          reason=""
          current={false}
          onPick={() => onPick('primary-cloud')}
        />
      )}
      {primaryOptions.map((opt) => {
        const current = target?.kind === 'primary-cloud'
          && target?.connectionId === opt.connectionId
          && (!opt.spaceId || !target?.spaceId || target.spaceId === opt.spaceId);
        let reason = '';
        if (opt.authenticated === false) reason = '请重新登录';
        else if (opt.available === false) reason = '暂时无法连接';
        else if (transferBlock) reason = transferBlock;
        else if (!isHero && target?.kind && target.kind !== 'local') reason = current ? '当前运行环境' : '请先移回本机';
        return (
          <Destination
            key={opt.key}
            icon={IconCloud}
            name={opt.name}
            reason={reason}
            current={current}
            cloud={opt}
            dataAttr={opt.key}
            onPick={() => onPick('primary-cloud', {
              connectionId: opt.connectionId,
              spaceId: opt.spaceId,
              displayName: opt.name,
            })}
          />
        );
      })}
      {(primaryOptions.length > 0 || !state.signedIn) && otherClouds.length > 0 && (
        <div className="dshc-pop-divider" />
      )}
      {otherClouds.map((cloud) => {
        const current = target?.kind === 'other-cloud' && currentId === cloud.connectionId;
        let reason = '';
        if (cloud.authenticated === false) reason = '请重新登录';
        else if (cloud.available === false) reason = '暂时无法连接';
        else if (!isHero && target?.kind && target.kind !== 'local') reason = current ? '当前运行环境' : '请先移回本机';
        return (
          <Destination key={cloud.id} icon={IconOtherCloud} name={cloud.name} reason={reason} current={current} cloud={cloud}
            onPick={() => onPick('other-cloud', {
              connectionId: cloud.connectionId, otherCloudId: cloud.id, displayName: cloud.name,
            })} />
        );
      })}
    </>
  );
}
