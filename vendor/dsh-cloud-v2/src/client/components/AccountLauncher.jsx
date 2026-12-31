import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  Menu, IconDeviceOutline16, IconSettingsOutlineRegular, IconUserOutlineRegular,
  IconGlobeOutlineRegular, IconChevronRightOutlineRegular, IconChevronLeftOutlineRegular,
  IconLightOutline16, IconDarkOutline16,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { launcherAccount } from '../launcher-status.js';
import { launcherMenuCopy } from '../launcher-menu-copy.js';
import { useLauncherStatus } from './ConnectionNotice.jsx';
import { AccountAvatar } from './AccountControls.jsx';
import './account-launcher.css';

const actionSlot = 'settings.launcher.action';

const focusSoon = (target) => {
  const run = () => {
    const el = typeof target === 'function' ? target() : target?.current;
    el?.focus?.();
  };
  if (typeof queueMicrotask === 'function') queueMicrotask(run);
  else setTimeout(run, 0);
};

function SignOutIcon() {
  return (
    <svg width={16} height={16} viewBox="-.5 -.5 17 17" fill="none" aria-hidden="true" strokeWidth={1.25}>
      <path vectorEffect="non-scaling-stroke" d="M5.5 1.5H3C2.17 1.5 1.5 2.17 1.5 3V13C1.5 13.83 2.17 14.5 3 14.5H5.5M5 8H14.5M10.5 4L14.5 8L10.5 12"
        stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

// Mirrors ui-theme ColorSchemeTiles (light/dark subset only; package boundary keeps tiles local).
// When preference is 'system', highlight the resolved active colorScheme; clicks write explicit light/dark.
const THEME_CUBES = [
  { id: 'light', labelKey: 'appearanceLight', Icon: IconLightOutline16 },
  { id: 'dark', labelKey: 'appearanceDark', Icon: IconDarkOutline16 },
];

function ThemeCubes({ theme, host, copy }) {
  const readSnapshot = useCallback(() => {
    try {
      const snap = theme.getTheme();
      return `${snap?.preference || ''}|${snap?.active?.colorScheme || ''}`;
    } catch {
      return '|';
    }
  }, [theme]);
  const subscribe = useCallback((onChange) => {
    if (typeof host?.on !== 'function') return () => {};
    const off = host.on('theme/change', onChange);
    return typeof off === 'function' ? off : () => {};
  }, [host]);
  const [pref, activeScheme] = useSyncExternalStore(subscribe, readSnapshot).split('|');
  const selected = pref === 'light' || pref === 'dark' ? pref : (activeScheme === 'dark' ? 'dark' : 'light');

  return (
    <div className="dshc-am-cube-row">
      {THEME_CUBES.map(({ id, labelKey, Icon }) => (
        <button key={id} type="button"
          className={'dshc-am-cube' + (selected === id ? ' selected' : '')}
          aria-pressed={selected === id} data-theme-cube={id}
          onClick={(e) => {
            e?.stopPropagation?.();
            theme.setTheme(id);
          }}>
          <Icon />
          {copy[labelKey]}
        </button>
      ))}
    </div>
  );
}

export function AccountLauncher({ store, host, settingsOpen, openSettings, renderSlot }) {
  const trigger = useRef(null);
  const bodyRef = useRef(null);
  const backRef = useRef(null);
  const cancelSignOutRef = useRef(null);
  const [open, setOpen] = useState(false);
  const [action, setAction] = useState(null);
  const [view, setView] = useState('main');
  const [confirmingSignOut, setConfirmingSignOut] = useState(false);
  const [signOutBusy, setSignOutBusy] = useState(false);
  const [signOutError, setSignOutError] = useState('');
  const [shareBusy, setShareBusy] = useState(false);
  const [shareError, setShareError] = useState('');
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
  const theme = typeof host.get === 'function' ? host.get('theme') : null;
  const themeSupported = Boolean(theme && typeof theme.getTheme === 'function' && typeof theme.setTheme === 'function');
  const copy = launcherMenuCopy(language);
  const menu = copy.menuLabel;

  useEffect(() => {
    if (settingsOpen) {
      setOpen(false);
      setView('main');
      setConfirmingSignOut(false);
      void store.refresh();
    }
  }, [settingsOpen, store]);
  useSyncExternalStore(fn => slots.subscribe(actionSlot, fn), () => slots.getVersion(actionSlot));
  const actions = slots.entriesOfSlot(actionSlot).map(({ options: { id, label } }) => ({
    id: 'action:' + id,
    label: (typeof label === 'function' ? label(language) : label) || id,
    icon: id === 'remote' ? <IconDeviceOutline16 size={16} /> : <IconSettingsOutlineRegular size={16} />,
  }));

  useEffect(() => {
    if (action && !actions.some(item => item.id === 'action:' + action)) setAction(null);
  }, [actions, action]);

  // Menu listens for Escape on document capture; window capture must intercept subview Escape first.
  useEffect(() => {
    if (!open || (view !== 'devices' && !confirmingSignOut)) return;
    const onKeyDown = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      if (view === 'devices') {
        setView('main');
        focusSoon(() => bodyRef.current?.querySelector('[data-launcher-item="devices"]'));
      } else {
        setConfirmingSignOut(false);
        focusSoon(() => bodyRef.current?.querySelector('[data-launcher-item="sign-out"]'));
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, view, confirmingSignOut]);

  function closeMenu() {
    setOpen(false);
    setView('main');
    setConfirmingSignOut(false);
    setSignOutError('');
    setShareError('');
  }

  function select(id) {
    if (id === 'connection-action') {
      closeMenu();
      trigger.current?.focus?.();
      void recover();
      return;
    }
    closeMenu();
    trigger.current?.focus?.();
    if (id === 'settings') openSettings();
    else if (id === 'account-open') openSettings('account');
    else if (id.startsWith('action:')) setAction(id.slice(7));
  }

  const healthTone = issue ? (issue.blocking ? 'error' : 'warn') : (state.signedIn || fallback ? 'ok' : 'neutral');
  const healthText = failure || status || (healthTone === 'ok' ? copy.online : healthTone === 'neutral' ? copy.signedOut : '');
  const headerStatusText = healthText || copy.online;
  const headerDotTone = issue ? (issue.blocking ? 'error' : 'warn') : healthTone;
  const showSignOut = Boolean(state.signedIn && account);

  async function confirmSignOut() {
    if (!account || signOutBusy) return;
    setSignOutBusy(true);
    setSignOutError('');
    store.setState?.({ accountError: null });
    try {
      const res = await store.authenticate({ action: 'logout', connectionId: account.connectionId });
      if (res?.ok && res.serverLoggedOut !== false) closeMenu();
      else if (res?.ok) {
        setConfirmingSignOut(false);
        setSignOutError(copy.signOutServerUnconfirmed);
        store.setState?.({ accountError: copy.signOutServerUnconfirmed });
      } else setSignOutError(copy.signOutFailed);
    } catch {
      setSignOutError(copy.signOutFailed);
    } finally {
      setSignOutBusy(false);
    }
  }

  async function toggleSharing() {
    if (shareBusy) return;
    setShareBusy(true);
    setShareError('');
    try {
      const res = await store.authenticate({
        action: 'setCloudShare', connectionId: state.primaryConnectionId, enabled: !cloudShareEnabled,
      });
      if (!res?.ok) setShareError(copy.cloudShareFailed);
    } catch {
      setShareError(copy.cloudShareFailed);
    } finally {
      setShareBusy(false);
    }
  }

  const cloudShare = state.cloudShare;
  const cloudShareEnabled = Boolean(cloudShare?.enabled);
  const deviceList = Array.isArray(state.devices) ? state.devices : [];

  const renderItem = ({ id, icon, text, danger, chevron, onClick, disabled, hasPopup }) => (
    <button key={id} type="button" role="menuitem" className={'dshc-am-item' + (danger ? ' dshc-am-danger' : '')}
      data-launcher-item={id} aria-haspopup={hasPopup ? 'menu' : undefined}
      aria-expanded={hasPopup ? (view === 'devices') : undefined} disabled={disabled} onClick={onClick}>
      {icon && <span className="dshc-am-icon" aria-hidden="true">{icon}</span>}
      <span className="dshc-am-label">{text}</span>
      {chevron && <span className="dshc-am-chevron" aria-hidden="true">{chevron}</span>}
    </button>
  );

  return <>
    <Menu open={open} side="top" portal autoFocus onClose={closeMenu} onSelect={select}
      className="dshc-launcher-root" listClassName="dshc-am-card" items={[]}
      anchor={
        <button ref={trigger} type="button" className="dshc-launcher-trigger"
          data-cloud-launcher={name ? 'signed-in' : 'signed-out'}
          aria-label={[menu, name, status, failure].filter(Boolean).join(' · ')}
          title={[name || copy.settings, status, failure].filter(Boolean).join(' · ')}
          aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(value => !value)}>
          {name
            ? <AccountAvatar key={avatar} src={avatar} initial={Array.from(name)[0].toUpperCase()} />
            : <IconSettingsOutlineRegular size={16} />}
          {issue && issue.kind !== 'connecting' && <span aria-hidden="true" className="dshc-launcher-dot"
            data-avatar-badge={issue.blocking ? 'error' : 'warn'} />}
        </button>
      }>
      <div ref={bodyRef} className="dshc-am-body" onKeyDown={(e) => {
        if (e.key === 'ArrowLeft' && view === 'devices' && !e.target.closest('[role="switch"]')) {
          e.preventDefault();
          e.stopPropagation();
          setView('main');
          focusSoon(() => bodyRef.current?.querySelector('[data-launcher-item="devices"]'));
        }
      }}>
        {view === 'devices' ? <>
          <button ref={backRef} type="button" className="dshc-am-item dshc-am-back"
            data-launcher-item="devices-back" onClick={() => {
              setView('main');
              focusSoon(() => bodyRef.current?.querySelector('[data-launcher-item="devices"]'));
            }}>
            <span className="dshc-am-icon" aria-hidden="true"><IconChevronLeftOutlineRegular size={14} /></span>
            <span className="dshc-am-label">{copy.devicesSharing}</span>
          </button>
          <div className="dshc-am-sep" role="separator" />
          <div className="dshc-am-share-row" data-launcher-item="cloud-share-row">
            <span className="dshc-am-icon" aria-hidden="true"><IconGlobeOutlineRegular size={16} /></span>
            <div className="dshc-am-share-meta">
              <div className="dshc-am-share-title">{copy.cloudShare}</div>
              <div className="dshc-am-share-sub">{copy.cloudShareSub}</div>
            </div>
            <button type="button" className="dshc-am-switch" role="switch"
              aria-label={copy.cloudShare} aria-checked={cloudShareEnabled} disabled={!cloudShare || shareBusy}
              data-launcher-item="cloud-share-switch" onClick={() => void toggleSharing()}>
              <span className="dshc-am-switch-thumb" />
            </button>
          </div>
          {shareError && <div className="dshc-am-error" role="alert">{shareError}</div>}
          <div className="dshc-am-sep" role="separator" />
          {deviceList.length === 0
            ? <div className="dshc-am-empty">{copy.noDevices}</div>
            : deviceList.map((d) => (
              <div className="dshc-am-device" key={d.deviceId || d.id} data-launcher-device={d.current ? 'current' : 'other'}>
                <span className="dshc-am-icon" aria-hidden="true"><IconDeviceOutline16 size={16} /></span>
                <span className="dshc-am-device-name">{d.name}</span>
                {d.current
                  ? <span className="dshc-am-device-tag">{copy.thisDevice}</span>
                  : d.online
                    ? <span className="dshc-am-device-dot" role="img" aria-label={copy.onlineDot} />
                    : <span className="dshc-am-device-tag">{copy.offline}</span>}
              </div>
            ))}
        </> : <>
          <div className="dshc-am-header" data-launcher-header="identity">
            <AccountAvatar key={avatar} src={avatar} initial={name ? Array.from(name)[0].toUpperCase() : 'W'} />
            <div className="dshc-am-header-text">
              <div className="dshc-am-name">{name || 'Wisle'}</div>
              <div className="dshc-am-status">
                <span className="dshc-am-status-dot" data-tone={headerDotTone} aria-hidden="true" />
                <span>{headerStatusText}</span>
              </div>
            </div>
          </div>
          <div className="dshc-am-sep" role="separator" />
          {label && renderItem({
            id: 'connection-action', text: label, disabled: busy, onClick: () => select('connection-action'),
            icon: <IconSettingsOutlineRegular size={16} />,
          })}
          {renderItem({ id: 'settings', icon: <IconSettingsOutlineRegular size={16} />, text: copy.settings, onClick: () => select('settings') })}
          {actions.map(item => renderItem({
            id: item.id, icon: item.icon, text: item.label, onClick: () => select(item.id),
          }))}
          {renderItem({
            id: 'account-open', icon: <IconUserOutlineRegular size={16} />, text: copy.accountSettings,
            onClick: () => select('account-open'),
          })}
          {renderItem({
            id: 'devices', icon: <IconGlobeOutlineRegular size={16} />, text: copy.devicesSharing,
            chevron: <IconChevronRightOutlineRegular size={14} />, hasPopup: true,
            onClick: () => { setView('devices'); focusSoon(backRef); },
          })}
          {themeSupported && <>
            <div className="dshc-am-sep" role="separator" />
            <div className="dshc-am-theme-cubes" data-launcher-item="color-scheme-tiles">
              <ThemeCubes theme={theme} host={host} copy={copy} />
            </div>
          </>}
          {showSignOut && <>
            <div className="dshc-am-sep" role="separator" />
            {confirmingSignOut ? <div className="dshc-am-confirm" role="group" aria-label={copy.signOut}>
              <div className="dshc-am-confirm-text">{copy.signOutConfirmTitle}</div>
              <div className="dshc-am-confirm-actions">
                <button ref={cancelSignOutRef} type="button" className="dshc-am-btn" disabled={signOutBusy}
                  data-launcher-action="sign-out-cancel" onClick={() => setConfirmingSignOut(false)}>
                  {copy.signOutCancel}
                </button>
                <button type="button" className="dshc-am-btn dshc-am-btn-danger" disabled={signOutBusy}
                  data-launcher-action="sign-out-confirm" onClick={() => void confirmSignOut()}>
                  {copy.signOutConfirm}
                </button>
              </div>
            </div> : renderItem({
              id: 'sign-out', icon: <SignOutIcon />, text: copy.signOut, danger: true, disabled: signOutBusy,
              onClick: () => { setSignOutError(''); setConfirmingSignOut(true); focusSoon(cancelSignOutRef); },
            })}
          </>}
          {signOutError && <div className="dshc-am-error" role="alert"
            data-tone={signOutError === copy.signOutServerUnconfirmed ? 'warn' : undefined}>{signOutError}</div>}
        </>}
      </div>
    </Menu>
    {action && renderSlot(actionSlot, { close: () => setAction(null) }, { only: action })}
  </>;
}
