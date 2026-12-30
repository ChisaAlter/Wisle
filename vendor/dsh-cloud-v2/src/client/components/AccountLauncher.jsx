import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  Menu, IconDeviceOutline16, IconSettingsOutlineRegular, IconUserOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { deviceSummary, launcherAccount } from '../launcher-status.js';
import { useLauncherStatus } from './ConnectionNotice.jsx';
import { AccountAvatar } from './AccountControls.jsx';

const actionSlot = 'settings.launcher.action';

export function AccountLauncher({ store, host, settingsOpen, settingsShortcut, openSettings, renderSlot }) {
  const trigger = useRef(null);
  const [open, setOpen] = useState(false);
  const [action, setAction] = useState(null);
  const { slots } = host;
  const { state, issue, zh, language, busy, status, failure, label, recover } = useLauncherStatus({ store, host, openSettings });
  const deepseek = useSyncExternalStore(fn => host.on('account-ui/change', fn), () => host.get?.('accountUi')?.getSnapshot());
  const profile = deepseek?.details?.profile;
  const user = profile?.status === 'ready' ? profile.value : null;
  const account = state.signedIn ? launcherAccount(state) : null;
  const fallback = !state.signedIn && deepseek?.view?.status === 'credential-stored';
  const name = account ? account.displayName || account.userId || 'Wisle'
    : fallback ? user?.name || user?.contact || 'DeepSeek' : null;
  const avatar = fallback && deepseek.avatar?.status === 'ready' ? deepseek.avatar.url : account?.avatarUrl;
  const devices = deviceSummary(state);
  const deviceLabel = devices?.sharing === undefined ? (zh ? '我的设备' : 'My devices')
    : devices.sharing ? (zh ? '云端共享已开启' : 'Cloud sharing on') : (zh ? '云端共享已关闭' : 'Cloud sharing off');
  const settings = zh ? '设置' : 'Settings';
  const menu = zh ? '账号与设置菜单' : 'Account and settings menu';

  useEffect(() => {
    if (settingsOpen) {
      setOpen(false);
      void store.refresh();
    }
  }, [settingsOpen, store]);
  useSyncExternalStore(fn => slots.subscribe(actionSlot, fn), () => slots.getVersion(actionSlot));
  const actions = slots.entriesOfSlot(actionSlot).map(({ options: { id, label } }) => ({
    id: 'action:' + id,
    label: (typeof label === 'function' ? label(language) : label) || id,
    icon: id === 'remote' ? <IconDeviceOutline16 size={16} /> : <IconSettingsOutlineRegular size={14} />,
  }));

  useEffect(() => {
    if (action && !actions.some(item => item.id === 'action:' + action)) setAction(null);
  }, [actions, action]);

  function select(id) {
    setOpen(false);
    trigger.current?.focus();
    if (id === 'settings') openSettings();
    else if (id === 'connection-action') void recover();
    else if (id === 'account-open' || id === 'cloud-share-status') openSettings('account');
    else if (id.startsWith('action:')) setAction(id.slice(7));
  }

  return <>
    <Menu open={open} side="top" portal autoFocus onClose={() => setOpen(false)} onSelect={select}
      anchor={
        <button ref={trigger} type="button" className="dshc-launcher-trigger"
          data-cloud-launcher={name ? 'signed-in' : 'signed-out'}
          aria-label={[menu, name, status, failure].filter(Boolean).join(' · ')}
          title={[name || settings, status, failure].filter(Boolean).join(' · ')}
          aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(value => !value)}>
          {name
            ? <AccountAvatar key={avatar} src={avatar} initial={Array.from(name)[0].toUpperCase()} />
            : <IconSettingsOutlineRegular size={16} />}
          {issue && issue.kind !== 'connecting' && <span aria-hidden="true" className="dshc-launcher-dot"
            data-avatar-badge={issue.blocking ? 'error' : 'warn'} />}
        </button>
      }
      items={[
        ...(name ? [{ type: 'label', id: 'identity-header', text: name }] : []),
        ...(status ? [{ type: 'label', id: 'connection-status', text: status }] : []),
        ...(failure ? [{ type: 'label', id: 'connection-failure', text: failure }] : []),
        ...(devices ? [{ id: 'cloud-share-status', label: deviceLabel, icon: <IconDeviceOutline16 size={16} /> }] : []),
        ...(devices?.sharing && devices.online ? [{ type: 'label', id: 'cloud-share-other-devices',
          text: zh ? `其他在线设备：${devices.online}` : `Other devices online: ${devices.online}` }] : []),
        ...(label ? [{ id: 'connection-action', label, disabled: busy }, { type: 'separator', id: 'sep-connection' }] : []),
        { id: 'settings', label: settings, shortcut: settingsShortcut, icon: <IconSettingsOutlineRegular size={14} /> },
        ...actions,
        { type: 'separator', id: 'sep-account' },
        { id: 'account-open', label: zh ? '账号设置' : 'Account settings', icon: <IconUserOutlineRegular size={14} /> },
      ]} />
    {action && renderSlot(actionSlot, { close: () => setAction(null) }, { only: action })}
  </>;
}
