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

function isCloudKind(kind) {
  return kind === 'primary-cloud' || kind === 'other-cloud';
}

function findLiveTarget(state, candidate) {
  if (!candidate) return null;
  const targets = Array.isArray(state.targets) ? state.targets : [];
  if (candidate.targetKey) {
    const byKey = targets.find((t) => t.targetKey === candidate.targetKey);
    if (byKey) return byKey;
  }
  const byScope = targets.find((t) => t.kind === candidate.kind
    && (!candidate.connectionId || t.connectionId === candidate.connectionId)
    && (!candidate.spaceId || t.spaceId === candidate.spaceId));
  return byScope || candidate;
}

function canDirectCrossCloud(state, currentTarget, destKind, destConnId, destSpaceId) {
  if (!isCloudKind(currentTarget?.kind) || !isCloudKind(destKind)) return false;
  const srcLive = findLiveTarget(state, currentTarget);
  const dstLive = findLiveTarget(state, { kind: destKind, connectionId: destConnId, spaceId: destSpaceId });
  if (!srcLive || !dstLive) return false;
  const same = srcLive.connectionId === dstLive.connectionId
    && (!srcLive.spaceId || !dstLive.spaceId || srcLive.spaceId === dstLive.spaceId);
  if (same) return false;
  return srcLive.capabilities?.crossCloudSwitches === true
    && dstLive.capabilities?.crossCloudSwitches === true;
}

function hasPeerCreateCapability(peerTarget, device) {
  if (!peerTarget || peerTarget.available === false) return false;
  const caps = peerTarget.capabilities;
  if (caps && typeof caps === 'object' && !Array.isArray(caps) && caps.createSession === true) {
    return true;
  }
  return Array.isArray(device.capabilities) && device.capabilities.includes('session:create');
}

function hasPeerMigrationCapability(peerTarget, device) {
  if (!peerTarget || peerTarget.available === false) return false;
  const caps = peerTarget.capabilities;
  if (!caps || typeof caps !== 'object' || Array.isArray(caps)) return false;
  if (caps.transferProtocol === 'wisle-portable/1' && caps.handoffCert !== true) return false;
  if (caps.executionSwitches === true && caps.handoffCert !== true) return false;
  if (Array.isArray(device.capabilities) && device.capabilities.includes('wisle-portable/1') && caps.handoffCert !== true) {
    return false;
  }
  return Number(caps.protocolVersion) >= 2 && caps.stagedRead === true && caps.handoffCert === true;
}

function peerRowReason(state, device, isHero) {
  if (!device.online) return '设备当前离线';
  const connectionId = device.deviceId || device.id;
  const peerTarget = resolveTarget(state, { kind: 'peer-device', connectionId });
  if (isHero) return hasPeerCreateCapability(peerTarget, device) ? '' : '暂不支持在此设备新建会话';
  return hasPeerMigrationCapability(peerTarget, device) ? '' : '暂不支持跨设备迁移';
}

function DeviceRows({ state, isHero, onPick }) {
  const [showOffline, setShowOffline] = useState(false);
  const peers = state.devices.filter((device) => !device.current);
  if (!peers.length) return <EmptyRow label="暂无其他设备" />;
  const onlinePeers = peers.filter((d) => d.online);
  const offlinePeers = peers.filter((d) => !d.online);

  const renderPeer = (device) => {
    const connectionId = device.deviceId || device.id;
    const reason = peerRowReason(state, device, isHero);
    const hasShare = device.online && (device.cloudSharing === true || device.cloudShareEnabled === true);
    const shareLabel = hasShare ? (device.cloudSharing === true ? '共享中' : '可查看协作') : '';
    const peerShare = hasShare ? (device.cloudSharing === true ? 'sharing' : 'enabled') : undefined;
    return (
      <Destination key={connectionId} icon={device.icon === 'desktop' ? IconDesktop : IconLocal}
        name={device.name} reason={reason} trailing={shareLabel} peerShare={peerShare} dataAttr={connectionId}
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

function Destination({ icon: Icon, name, reason, current, cloud, onPick, dataAttr, trailing, peerShare }) {
  return (
    <button
      type="button"
      className="dshc-menu-row dshc-destination"
      role="menuitem"
      data-dshc-sub-cloud={cloud?.id || dataAttr}
      data-dshc-peer-share={peerShare}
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
      {current ? (
        <span className="dshc-menu-trailing dshc-menu-trailing--accent"><IconCheck size={14} /></span>
      ) : trailing ? (
        <span className="dshc-menu-trailing">{trailing}</span>
      ) : null}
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
        else if (!isHero && target?.kind && target.kind !== 'local') {
          if (current) reason = '当前运行环境';
          else if (!canDirectCrossCloud(state, target, 'primary-cloud', opt.connectionId, opt.spaceId)) reason = '请先移回本机';
        }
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
        const current = target?.kind === 'other-cloud'
          && currentId === cloud.connectionId
          && (!cloud.spaceId || !target?.spaceId || target.spaceId === cloud.spaceId);
        let reason = '';
        if (cloud.authenticated === false) reason = '请重新登录';
        else if (cloud.available === false) reason = '暂时无法连接';
        else if (!isHero && target?.kind && target.kind !== 'local') {
          if (current) reason = '当前运行环境';
          else if (!canDirectCrossCloud(state, target, 'other-cloud', cloud.connectionId, cloud.spaceId)) reason = '请先移回本机';
        }
        return (
          <Destination key={cloud.id} icon={IconOtherCloud} name={cloud.name} reason={reason} current={current} cloud={cloud}
            onPick={() => onPick('other-cloud', {
              connectionId: cloud.connectionId, spaceId: cloud.spaceId, otherCloudId: cloud.id, displayName: cloud.name,
            })} />
        );
      })}
    </>
  );
}
