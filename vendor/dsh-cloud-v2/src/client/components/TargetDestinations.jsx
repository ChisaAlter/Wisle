import React from 'react';
import { IconCheck, IconDesktop, IconLocal, IconOtherCloud } from '../icons.jsx';
import { useCloudV2State } from '../store.js';
import { resolveTarget } from '../transfer-records.js';

function DeviceRows({ state, isHero, onPick }) {
  const peers = state.devices.filter((device) => !device.current);
  if (!peers.length) return <EmptyRow label="暂无其他设备" />;
  return peers.map((device) => {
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
  });
}

function EmptyRow({ label }) {
  return (
    <button type="button" className="dshc-menu-row" role="menuitem" disabled>
      <span className="dshc-menu-label">{label}</span>
    </button>
  );
}

function Destination({ icon: Icon, name, reason, current, cloud, onPick }) {
  return (
    <button
      type="button"
      className="dshc-menu-row dshc-destination"
      role="menuitem"
      data-dshc-sub-cloud={cloud?.id}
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
export function TargetDestinations({ store, isHero, onPick }) {
  const state = useCloudV2State(store);
  if (state.activeSubmenu === 'devices') return <DeviceRows state={state} isHero={isHero} onPick={onPick} />;
  if (!state.otherClouds.length) return <EmptyRow label="暂无外部云端" />;

  const target = state.targetMenuCurrentTarget;
  const currentId = target?.connectionId ?? state.selectedOtherCloudId;
  return state.otherClouds.map((cloud) => {
    const current = target?.kind === 'other-cloud' && currentId === cloud.connectionId;
    let reason = '';
    if (cloud.authenticated === false) reason = '请重新登录';
    else if (cloud.available === false) reason = '暂时无法连接';
    else if (!isHero && target?.kind && target.kind !== 'local') reason = current ? '当前运行环境' : '请先移至本机';
    return (
      <Destination key={cloud.id} icon={IconOtherCloud} name={cloud.name} reason={reason} current={current} cloud={cloud}
        onPick={() => onPick('other-cloud', {
          connectionId: cloud.connectionId, otherCloudId: cloud.id, displayName: cloud.name,
        })} />
    );
  });
}
