import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  Menu, IconDeviceOutline16, IconSettingsOutlineRegular, IconUserOutlineRegular,
  IconGlobeOutlineRegular, IconChevronLeftOutlineRegular, IconLightOutline16,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { connectionIssue, launcherAccount } from '../launcher-status.js';
import { launcherMenuCopy } from '../launcher-menu-copy.js';
import { IconDesktop, IconLocal, IconRefresh } from '../icons.jsx';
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

function SignInIcon() {
  return (
    <svg width={16} height={16} viewBox="-.5 -.5 17 17" fill="none" aria-hidden="true" stroke="currentColor" strokeWidth={1}>
      <path vectorEffect="non-scaling-stroke" d="M9.5 1.5H12.5A1.5 1.5 0 0 1 14 3V13A1.5 1.5 0 0 1 12.5 14.5H9.5M1.5 8H10M6.5 4.5L10 8L6.5 11.5"
        strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function canSignIn(state, issue) {
  return state.loaded && !state.signedIn && !issue && !state.launcherBusy && !state.pendingOAuth
    && !state.connections.some(c => c.kind === 'primary-cloud' && c.authState === 'restoring');
}

function SignOutIcon() {
  return (
    <svg width={16} height={16} viewBox="-.5 -.5 17 17" fill="none" aria-hidden="true" strokeWidth={1.25}>
      <path vectorEffect="non-scaling-stroke" d="M5.5 1.5H3C2.17 1.5 1.5 2.17 1.5 3V13C1.5 13.83 2.17 14.5 3 14.5H5.5M5 8H14.5M10.5 4L14.5 8L10.5 12"
        stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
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
  const [signInFailed, setSignInFailed] = useState(false);
  const [confirmingSignOut, setConfirmingSignOut] = useState(false);
  const [signOutBusy, setSignOutBusy] = useState(false);
  const [signOutError, setSignOutError] = useState('');
  const [shareBusy, setShareBusy] = useState(false);
  const [shareError, setShareError] = useState('');
  const { slots } = host;
  const { state, issue, language, busy, status, failure, label, recover } = useLauncherStatus({ store, host, openSettings });
  const deepseek = useSyncExternalStore(fn => host.on('account-ui/change', fn), () => host.get?.('accountUi')?.getSnapshot());
  const profile = deepseek?.details?.profile;
  const user = profile?.status === 'ready' ? profile.value : null;
  const account = state.signedIn ? launcherAccount(state) : null;
  const fallback = !state.signedIn && deepseek?.view?.status === 'credential-stored';
  const name = account ? account.displayName || account.userId || 'Wisle'
    : fallback ? user?.name || user?.contact || 'DeepSeek' : null;
  const avatar = fallback && deepseek.avatar?.status === 'ready' ? deepseek.avatar.url : account?.avatarUrl;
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
    setSignInFailed(false);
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

  const headerStatusText = failure || status || copy.online;
  const headerDotTone = issue ? (issue.blocking ? 'error' : 'warn') : 'ok';
  const showSignOut = Boolean(state.signedIn && account);

  async function signIn() {
    const current = store.getState();
    if (!store.bridge?.authAction || !canSignIn(current, connectionIssue(current, host.connection.state.getSnapshot()))) return;
    const body = bodyRef.current;
    trigger.current?.focus?.();
    setSignInFailed(false);
    store.setState({ launcherBusy: true, accountError: null });
    try {
      const result = await store.startOAuth({ kind: 'primary-cloud' });
      if (body !== bodyRef.current) return;
      if (result?.ok) closeMenu();
      else setSignInFailed(true);
    } finally {
      store.setState({ launcherBusy: false });
    }
  }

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
            : <div className="dshc-am-device-list">
                {deviceList.map((d) => (
                  <div className="dshc-am-device" key={d.deviceId || d.id} data-launcher-device={d.current ? 'current' : 'other'}>
                    <span className="dshc-am-icon" aria-hidden="true">
                      {d.icon === 'desktop' ? <IconDesktop size={16} /> : <IconLocal size={16} />}
                    </span>
                    <span className="dshc-am-device-name">{d.name}</span>
                    {d.current
                      ? <span className="dshc-am-device-tag">{copy.thisDevice}</span>
                      : d.online
                        ? <span className="dshc-am-device-dot" role="img" aria-label={copy.onlineDot} />
                        : <span className="dshc-am-device-tag">{copy.offline}</span>}
                  </div>
                ))}
              </div>}
        </> : <>
          {name ? <div className="dshc-am-header" data-launcher-header="identity">
            <AccountAvatar key={avatar} src={avatar} initial={Array.from(name)[0].toUpperCase()} />
            <div className="dshc-am-header-text">
              <div className="dshc-am-name">{name}</div>
              <div className="dshc-am-status">
                <span className="dshc-am-status-dot" data-tone={headerDotTone} aria-hidden="true" />
                <span>{headerStatusText}</span>
              </div>
            </div>
          </div> : !label && renderItem({
            id: 'sign-in', icon: <SignInIcon />, text: busy || state.pendingOAuth?.kind === 'primary-cloud' ? copy.signingIn : copy.signIn,
            disabled: !store.bridge?.authAction || !canSignIn(state, issue), onClick: () => void signIn(),
          })}
          {!name && signInFailed && <div className="dshc-am-error" role="alert">{copy.signInFailed}</div>}
          {label && renderItem({
            id: 'connection-action', text: label, disabled: busy, onClick: () => select('connection-action'),
            icon: issue.action === 'login' ? <SignInIcon />
              : issue.action === 'details' ? <IconUserOutlineRegular size={16} />
                : <IconRefresh size={16} />,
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
            hasPopup: true,
            onClick: () => { setView('devices'); focusSoon(backRef); },
          })}
          <div className="dshc-am-item dshc-am-eclipse-row" role="group" aria-label={copy.appearance}
            data-launcher-item="appearance-eclipse-row" onClick={e => e?.stopPropagation?.()}>
            <span className="dshc-am-icon" aria-hidden="true"><IconLightOutline16 size={16} /></span>
            <span className="dshc-am-label">{copy.appearance}</span>
            <span className="dshc-am-eclipse-end">
              {renderSlot('theme.eclipse-toggle', {}, { fallback: null })}
            </span>
          </div>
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
