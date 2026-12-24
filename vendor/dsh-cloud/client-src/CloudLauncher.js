/**
 * Sidebar dual-account launcher (`settings.launcher`) and notice banner (`settings.notice`).
 *
 * - Signed out (neither Wisle nor DeepSeek): renders settings/user icon.
 * - Signed in (Wisle and/or DeepSeek): renders 22px avatar with zero-noise healthy state
 *   and a subtle 7x7 corner badge only when local or cloud connection needs attention.
 * - Menu preserves single `settings` entry invariant, restores focus to `triggerRef.current`,
 *   renders contributed `settings.launcher.action` entries, surfaces live connection status
 *   with 1-click reconnect/repair, and routes account management to `openSettings('account')`.
 * - `CloudNotices` renders a frosted-glass dismissible card only for blocking device states
 *   with in-place repair/switch actions.
 */

import * as React from 'react';
import * as Primitives from '@deepseek-ai/dsh-client-ui-primitives';
import {
  Button,
  IconDeviceOutline16,
  IconSettingsOutlineMedium,
  IconSettingsOutlineRegular,
  IconUserOutlineRegular,
  Menu,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { deviceStateNameOf } from './cloud-store.js';
import { isDeviceOnline } from '../../../src/shared/cloud-multiplexer/device-status.js';

const h = React.createElement;
const FALLBACK_DEEPSEEK_STATE = Object.freeze({
  available: false,
  signedIn: false,
  signingIn: false,
  profile: null,
  balance: null,
  avatar: null,
  busy: false,
  error: '',
});

const BLOCKING_DEVICE_STATES = new Set(['foreign', 'tombstone', 'broken', 'orphaned', 'stopped']);
const REPAIRABLE_DEVICE_STATES = new Set(['broken', 'tombstone', 'orphaned']);
const KNOWN_DEVICE_REASON_KEYS = new Set([
  'unauthorized',
  'decrypt-failed',
  'keychain-unavailable',
  'corrupt-envelope',
  'corrupt-payload',
  'corrupt-store',
  'binding-mismatch',
  'slot-isolation-mismatch',
  'missing-token',
  'integrity-error',
  'device-not-found',
  'revoked',
  'second-factor',
  'update-required',
]);

function ReconnectOutlineIcon({ size = 14 }) {
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.4,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    h('path', { d: 'M13.5 8a5.5 5.5 0 1 1-1.35-3.6' }),
    h('path', { d: 'M13.5 3v2.75H10.75' }),
  );
}

function CloseSmallIcon({ size = 12 }) {
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 12 12',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.4,
      strokeLinecap: 'round',
      'aria-hidden': 'true',
    },
    h('path', { d: 'M3 3l6 6M9 3L3 9' }),
  );
}

/**
 * Resolve slot label string across function and literal label definitions.
 * @param {any} entry
 * @param {string} locale
 * @returns {string}
 */
function resolveActionLabel(entry, locale) {
  const label = entry?.options?.label;
  if (typeof label === 'function') {
    try {
      const value = label(locale);
      return typeof value === 'string' && value ? value : String(entry?.options?.id || '');
    } catch {
      return String(entry?.options?.id || '');
    }
  }
  return typeof label === 'string' && label ? label : String(entry?.options?.id || '');
}

/**
 * Subscribe to contributed `settings.launcher.action` entries ordered by `order`.
 * @param {any} slots
 * @param {any} localeService
 * @returns {{ entries: any[], locale: string }}
 */
function useLauncherActions(slots, localeService) {
  const getSnapshot = () => ({
    entries: typeof slots?.entriesOfSlot === 'function'
      ? slots.entriesOfSlot('settings.launcher.action')
      : (slots?.entries?.('settings.launcher.action') || []),
    locale: typeof localeService?.current === 'string' ? localeService.current : 'zh-CN',
  });
  const [snap, setSnap] = React.useState(getSnapshot);
  React.useEffect(() => {
    const update = () => setSnap(getSnapshot());
    update();
    const unsubs = [];
    if (typeof slots?.subscribe === 'function') {
      unsubs.push(slots.subscribe('settings.launcher.action', update));
    }
    if (typeof localeService?.subscribe === 'function') {
      unsubs.push(localeService.subscribe(update));
    }
    return () => {
      for (const unsub of unsubs) unsub?.();
    };
  }, [slots, localeService]);

  const sorted = [...(snap.entries || [])].sort(
    (a, b) => (a?.options?.order ?? 0) - (b?.options?.order ?? 0),
  );
  return { entries: sorted, locale: snap.locale };
}

function resolveConnectionBadge({ cloudBlocking, localDisconnected, cloudReconnecting, cloudOffline }) {
  if (cloudBlocking) return { badgeTone: 'error', badgePulse: false };
  if (cloudReconnecting) return { badgeTone: 'warn', badgePulse: true };
  if (localDisconnected || cloudOffline) return { badgeTone: 'warn', badgePulse: false };
  return { badgeTone: 'none', badgePulse: false };
}

function resolveConnectionStatusText(flags, t) {
  const { localDisconnected, localConnecting, signedIn, loaded, cloudBlocking, cloudReconnecting, cloudOffline, devState } = flags;
  if (localDisconnected) return t('launcher.statusLocalDisconnected');
  if (localConnecting) return t('launcher.statusLocalConnecting');
  if (!signedIn || !loaded) return '';
  if (cloudBlocking) return t('launcher.statusCloudAlert', { state: t(`account.deviceState.${devState}`) });
  // Healthy online state is zero-noise: no status row in the launcher menu.
  if (cloudReconnecting) return t('launcher.statusCloudReconnecting');
  if (cloudOffline) return t('launcher.statusCloudOffline');
  return '';
}

function resolveConnectionAction({ localDisconnected, cloudBlocking, cloudOffline, cloudReconnecting, devState }, t) {
  if (localDisconnected) return { kind: 'local', label: t('launcher.reconnectNow') };
  if (cloudBlocking) {
    if (REPAIRABLE_DEVICE_STATES.has(devState)) return { kind: 'cloud-repair', label: t('launcher.repairConnection') };
    if (devState === 'foreign') return { kind: 'cloud-foreign', label: t('launcher.resolveAccountConflict') };
    return { kind: 'cloud-details', label: t('launcher.checkConnectionDetails') };
  }
  if (cloudOffline || cloudReconnecting) return { kind: 'cloud-reconnect', label: t('launcher.reconnectNow') };
  return null;
}

function resolveLauncherConnectionFlags(cloudState, connectionState) {
  const signedIn = Boolean(cloudState?.signedIn);
  const loaded = Boolean(cloudState?.loaded);
  const tunnelConnected = Boolean(cloudState?.tunnelConnected);
  const devState = deviceStateNameOf(cloudState);
  const cloudBlocking = signedIn && BLOCKING_DEVICE_STATES.has(devState);
  const tunnelState = typeof cloudState?.tunnelState === 'string'
    ? cloudState.tunnelState
    : (tunnelConnected ? 'connected' : 'disconnected');
  const cloudReconnecting = signedIn && !cloudBlocking && !tunnelConnected
    && (tunnelState === 'connecting' || tunnelState === 'reconnecting');
  return {
    localDisconnected: connectionState === 'disconnected',
    localConnecting: connectionState === 'connecting',
    signedIn,
    loaded,
    devState,
    cloudBlocking,
    cloudOnline: signedIn && !cloudBlocking && tunnelConnected,
    cloudReconnecting,
    cloudOffline: signedIn && loaded && !cloudBlocking && !tunnelConnected && !cloudReconnecting,
  };
}

/**
 * Resolve unified avatar badge, menu status summary, and 1-click reconnect action
 * across local Harness connection state and Wisle Cloud tunnel/device state.
 * Healthy online state produces `badgeTone: 'none'` (zero green dot / zero noise).
 * @param {Record<string, any>} cloudState
 * @param {string | undefined} connectionState
 * @param {Function} t
 */
function resolveLauncherConnectionStatus(cloudState, connectionState, t) {
  const flags = resolveLauncherConnectionFlags(cloudState, connectionState);
  const { badgeTone, badgePulse } = resolveConnectionBadge(flags);
  return {
    badgeTone,
    badgePulse,
    statusText: resolveConnectionStatusText(flags, t),
    action: resolveConnectionAction(flags, t),
    devState: flags.devState,
  };
}

/** @param {any} dev @param {string} currentDeviceId @param {string} currentMachineId */
function isCurrentAccountDevice(dev, currentDeviceId, currentMachineId) {
  if (dev.isCurrent || dev.current) return true;
  const id = String(dev.deviceId || dev.id || dev.machineId || '').trim();
  if (currentDeviceId && id && id === currentDeviceId) return true;
  if (currentMachineId && id && id === currentMachineId) return true;
  const machineId = String(dev.machineId || '').trim();
  return Boolean(currentMachineId && machineId && machineId === currentMachineId);
}

/** @param {any} dev @param {Set<string>} seen @param {string} currentDeviceId @param {string} currentMachineId */
function isCountableOtherOnlineDevice(dev, seen, currentDeviceId, currentMachineId) {
  if (!dev || typeof dev !== 'object') return false;
  const id = String(dev.deviceId || dev.id || dev.machineId || '').trim();
  if (id && seen.has(id)) return false;
  if (id) seen.add(id);
  return !isCurrentAccountDevice(dev, currentDeviceId, currentMachineId) && isDeviceOnline(dev);
}

/** Count online devices on this account excluding the current device. @param {any} cloudState */
function countOtherOnlineAccountDevices(cloudState) {
  const devices = Array.isArray(cloudState?.devices) ? cloudState.devices : [];
  const currentDeviceId = String(cloudState?.deviceState?.deviceId || cloudState?.deviceId || '').trim();
  const currentMachineId = String(cloudState?.machineId || cloudState?.cloudShare?.machineId || '').trim();
  const seen = new Set();
  let count = 0;
  for (const dev of devices) {
    if (isCountableOtherOnlineDevice(dev, seen, currentDeviceId, currentMachineId)) count += 1;
  }
  return count;
}

/**
 * Build the clickable Cloud sharing menu row plus the optional
 * "other devices online" line. Device counts exclude this device and stay
 * hidden while sharing is off.
 * @param {any} cloudState @param {Function} t
 */
function buildCloudShareLauncherItems(cloudState, t) {
  if (!cloudState?.signedIn || cloudState?.serverInfo?.capabilities?.cloudSharing === false) return [];
  const shareEnabled = Boolean(cloudState.cloudShare?.enabled && !cloudState.cloudShare?.corrupt);
  const otherOnlineCount = shareEnabled ? countOtherOnlineAccountDevices(cloudState) : 0;
  /** @type {any[]} */
  const items = [
    {
      id: 'cloud-share-status',
      label: h(
        'span',
        {
          className: 'dshc-menuRow dshc-launcherShareLabel',
          'data-cloud-launcher-share': 'true',
          'data-cloud-share-enabled': shareEnabled ? 'true' : 'false',
        },
        h('span', { className: 'dshc-menuRowTitle', 'data-cloud-launcher-share-title': 'true' }, t('cloudShare.title')),
        h(
          'span',
          { className: 'dshc-menuMeta', 'data-cloud-launcher-share-state': 'true' },
          t(shareEnabled ? 'cloudShare.launcherStateOn' : 'cloudShare.launcherStateOff'),
        ),
      ),
    },
  ];
  if (shareEnabled && otherOnlineCount > 0) {
    items.push({
      type: 'label',
      id: 'cloud-share-other-devices',
      text: t('cloudShare.otherDevicesOnline', { count: otherOnlineCount }),
    });
  }
  return items;
}

/**
 * Build `<Menu items={...}>` entries preserving the single Settings entry invariant.
 * @param {Record<string, any>} params
 */
function buildLauncherMenuItems({
  actions,
  locale,
  settingsShortcut,
  hasCloudBridge,
  cloudState,
  deepseekState,
  identity,
  connStatus,
  onOpenAccountSettings,
  t,
}) {
  const headerItems = [];
  if (identity?.signedIn) headerItems.push({ type: 'label', id: 'identity-header', text: identity.label });
  if (connStatus?.statusText) headerItems.push({ type: 'label', id: 'connection-status', text: connStatus.statusText });
  headerItems.push(...buildCloudShareLauncherItems(cloudState, t));
  const connectionActionItems = connStatus?.action
    ? [
      {
        id: 'connection-action',
        label: connStatus.action.label,
        icon: h(ReconnectOutlineIcon, { size: 14 }),
      },
      { type: 'separator', id: 'sep-connection' },
    ]
    : [];
  const settingsItem = {
    id: 'settings',
    label: t('launcher.settings'),
    icon: h(IconSettingsOutlineRegular, { size: 14 }),
    ...(settingsShortcut === undefined ? {} : { shortcut: settingsShortcut }),
  };
  const actionItems = actions.map((entry) => {
    const actionId = entry?.options?.id;
    const label = actionId === 'remote'
      ? t('launcher.remoteConnection')
      : resolveActionLabel(entry, locale);
    return {
      id: `action:${actionId}`,
      label,
      icon: actionId === 'remote'
        ? h(IconDeviceOutline16, { size: 16 })
        : h(IconSettingsOutlineMedium, { size: 16 }),
    };
  });

  const anySignedIn = Boolean(cloudState.signedIn || deepseekState.signedIn);
  const showAccountEntries = Boolean(hasCloudBridge || deepseekState.available || anySignedIn);
  if (!showAccountEntries) {
    return [...headerItems, ...connectionActionItems, settingsItem, ...actionItems];
  }

  return [
    ...headerItems,
    ...connectionActionItems,
    settingsItem,
    ...actionItems,
    { type: 'separator', id: 'sep-account' },
    {
      id: 'account-open',
      label: t('launcher.accountManage'),
      icon: h(IconUserOutlineRegular, { size: 14 }),
    },
  ];
}

/**
 * Resolve signed-in visual identity across Wisle and DeepSeek accounts (Wisle preferred).
 * @param {Record<string, any>} cloudState
 * @param {Record<string, any>} deepseekState
 * @param {Function} t
 */
function resolveLauncherIdentity(cloudState, deepseekState, t) {
  if (cloudState.signedIn) {
    const user = cloudState.user || {};
    const displayName = user.displayName || user.username || user.email || user.id || user.userId || t('launcher.account');
    const avatarUrl = typeof user.avatarUrl === 'string' && user.avatarUrl.trim() ? user.avatarUrl.trim() : '';
    return {
      source: 'wisle',
      signedIn: true,
      label: String(displayName),
      avatarUrl,
      avatarText: String(displayName).trim().slice(0, 1).toUpperCase() || 'W',
    };
  }
  if (deepseekState.signedIn) {
    const profile = deepseekState.profile || {};
    const displayName = profile.name || profile.contact || t('deepseek.title');
    const readyAvatar = deepseekState.avatar?.status === 'ready' ? deepseekState.avatar.url : '';
    return {
      source: 'deepseek',
      signedIn: true,
      label: String(displayName),
      avatarUrl: readyAvatar || '',
      avatarText: String(displayName).trim().slice(0, 1).toUpperCase() || 'D',
    };
  }
  return {
    source: 'none',
    signedIn: false,
    label: t('launcher.settings'),
    avatarUrl: '',
    avatarText: '',
  };
}

/**
 * Render the 22px circular launcher avatar for the active identity.
 * @param {Record<string, any>} props
 */
function LauncherAvatar({ identity, imgFailed, onImgError, onDeepSeekAvatarError }) {
  const isDeepSeek = identity.source === 'deepseek';
  const className = isDeepSeek ? 'dshc-avatar dshc-avatarDeepSeek' : 'dshc-avatar';
  if (identity.avatarUrl && !imgFailed) {
    return h(
      'span',
      { className, 'aria-hidden': 'true' },
      h('img', {
        className: 'dshc-avatarImg',
        src: identity.avatarUrl,
        alt: '',
        referrerPolicy: 'no-referrer',
        onError: () => {
          onImgError();
          if (isDeepSeek) onDeepSeekAvatarError?.();
        },
      }),
    );
  }
  const FishLogo = Primitives.FishLogo;
  const isComponentType = (comp) => typeof comp === 'function' || (typeof comp === 'object' && comp !== null && '$$typeof' in comp);
  if (isDeepSeek && isComponentType(FishLogo) && (!identity.avatarText || identity.avatarText === '深')) {
    return h('span', { className, 'aria-hidden': 'true' }, h(FishLogo, { size: 14 }));
  }
  return h('span', { className, 'aria-hidden': 'true' }, identity.avatarText);
}

function renderLauncherStatusBadge(connStatus) {
  if (connStatus.badgeTone === 'none') return null;
  return h('span', {
    className: [
      'dshc-avatarBadge',
      connStatus.badgeTone === 'error' ? 'dshc-avatarBadgeError' : 'dshc-avatarBadgeWarn',
      connStatus.badgePulse ? 'dshc-avatarBadgePulse' : '',
    ].filter(Boolean).join(' '),
    'data-avatar-badge': connStatus.badgeTone,
    'data-avatar-badge-pulse': connStatus.badgePulse ? 'true' : 'false',
    'aria-hidden': 'true',
  });
}

function renderLauncherTriggerButton({ triggerRef, wide, identity, connStatus, menuOpen, imgFailed, setImgFailed, deepseekStore, t, onToggle }) {
  const triggerGlyph = identity.signedIn
    ? h(LauncherAvatar, {
      identity,
      imgFailed,
      onImgError: () => setImgFailed(true),
      onDeepSeekAvatarError: () => deepseekStore?.avatarFailed?.(),
    })
    : wide
      ? h('span', { className: 'dshc-avatarSignedOut', 'aria-hidden': 'true' }, h(IconUserOutlineRegular, { size: 15 }))
      : h(IconSettingsOutlineMedium, { size: 16 });
  const baseLabel = identity.signedIn ? identity.label : t('launcher.settings');
  const triggerTitle = connStatus.badgeTone !== 'none' && connStatus.statusText
    ? `${baseLabel} · ${connStatus.statusText}`
    : baseLabel;

  return h(
    'button',
    {
      ref: triggerRef,
      type: 'button',
      className: wide ? 'dshc-launcherTrigger dshc-launcherCompact' : 'dshc-launcherTrigger',
      'data-collapsed': !wide,
      'data-signed-out': !identity.signedIn,
      'data-launcher-source': identity.source,
      'aria-haspopup': 'menu',
      'aria-expanded': menuOpen,
      'aria-label': identity.signedIn ? `${identity.label} · ${t('launcher.menu')}` : t('launcher.menu'),
      title: triggerTitle,
      'data-cloud-launcher': identity.signedIn ? 'signed-in' : 'signed-out',
      onClick: onToggle,
    },
    h('span', { className: 'dshc-avatarWrap' }, triggerGlyph, renderLauncherStatusBadge(connStatus)),
  );
}

function runLauncherConnectionAction(kind, { reconnectConnection, cloudStore, cloudState, openSettings }) {
  if (kind === 'local') {
    reconnectConnection?.();
    return;
  }
  if (kind === 'cloud-reconnect') {
    void cloudStore?.reconnect?.();
    return;
  }
  if (kind === 'cloud-repair') {
    const spaceId = cloudState.activeSpaceId || '';
    if (spaceId && typeof cloudStore?.repairDevice === 'function') {
      void cloudStore.repairDevice({ spaceId, confirmed: true });
      return;
    }
  }
  openSettings('account');
}

/**
 * Create the `settings.launcher` component bound to Wisle + DeepSeek stores and local connection state.
 * @param {{
 *   slots: any,
 *   locale: any,
 *   cloudStore: any,
 *   useCloudState: () => Record<string, any>,
 *   deepseekStore?: any,
 *   useDeepSeekState?: () => Record<string, any>,
 *   useConnectionState?: () => (string | undefined),
 *   reconnectConnection?: () => void,
 * }} deps
 */
export function createCloudLauncher({
  slots,
  locale: localeService,
  cloudStore,
  useCloudState,
  deepseekStore = null,
  useDeepSeekState = null,
  useConnectionState = null,
  reconnectConnection = null,
}) {
  /**
   * @param {{ wide?: boolean, settingsOpen?: boolean, settingsShortcut?: { keys: readonly string[], aria?: string }, openSettings: (sectionId?: string) => void, renderSlot: Function, t: Function }} props
   */
  return function CloudLauncher(props) {
    const { wide = true, settingsOpen = false, settingsShortcut, openSettings, renderSlot, t } = props;
    const cloudState = useCloudState();
    const deepseekState = typeof useDeepSeekState === 'function' ? useDeepSeekState() : FALLBACK_DEEPSEEK_STATE;
    const connectionState = typeof useConnectionState === 'function' ? useConnectionState() : undefined;
    const { entries: actions, locale } = useLauncherActions(slots, localeService);
    const [menuOpen, setMenuOpen] = React.useState(false);
    const [selectedAction, setSelectedAction] = React.useState(/** @type {string | null} */ (null));
    const [imgFailed, setImgFailed] = React.useState(false);
    const triggerRef = React.useRef(/** @type {HTMLButtonElement | null} */ (null));
    const settingsWasOpen = React.useRef(false);

    React.useEffect(() => {
      if (settingsOpen && !settingsWasOpen.current) {
        void cloudStore.refreshDetails();
        void deepseekStore?.refresh?.();
      }
      settingsWasOpen.current = settingsOpen;
    }, [settingsOpen]);

    React.useEffect(() => {
      if (selectedAction !== null && !actions.some((a) => a?.options?.id === selectedAction)) {
        setSelectedAction(null);
      }
    }, [actions, selectedAction]);

    const identity = resolveLauncherIdentity(cloudState, deepseekState, t);
    const connStatus = resolveLauncherConnectionStatus(cloudState, connectionState, t);

    React.useEffect(() => {
      setImgFailed(false);
    }, [identity.avatarUrl, identity.source]);

    const closeAction = React.useCallback(() => {
      setSelectedAction(null);
      triggerRef.current?.focus?.();
    }, []);

    const triggerButton = renderLauncherTriggerButton({
      triggerRef,
      wide,
      identity,
      connStatus,
      menuOpen,
      imgFailed,
      setImgFailed,
      deepseekStore,
      t,
      onToggle: () => setMenuOpen((prev) => !prev),
    });

    const openAccountFromLauncher = () => {
      setMenuOpen(false);
      triggerRef.current?.focus?.();
      openSettings('account');
    };

    const menuItems = buildLauncherMenuItems({
      actions,
      locale,
      settingsShortcut,
      hasCloudBridge: cloudStore.isAvailable(),
      cloudState,
      deepseekState,
      identity,
      connStatus,
      onOpenAccountSettings: openAccountFromLauncher,
      t,
    });

    const handleSelect = (id) => {
      setMenuOpen(false);
      if (id === 'connection-action' && connStatus.action) {
        triggerRef.current?.focus?.();
        runLauncherConnectionAction(connStatus.action.kind, { reconnectConnection, cloudStore, cloudState, openSettings });
      } else if (id === 'settings') {
        triggerRef.current?.focus?.();
        openSettings();
      } else if (id === 'account-open' || id === 'cloud-share-status') {
        triggerRef.current?.focus?.();
        openSettings('account');
      } else if (typeof id === 'string' && id.startsWith('action:')) {
        setSelectedAction(id.slice('action:'.length));
      }
    };

    const layerClass = wide ? 'dshc-launcherLayer' : 'dshc-launcherLayer dshc-launcherRail';
    return h(
      'div',
      { className: layerClass, 'data-inset': identity.signedIn && wide },
      h(Menu, {
        open: menuOpen,
        side: 'top',
        portal: true,
        autoFocus: true,
        className: layerClass,
        anchor: triggerButton,
        items: menuItems,
        onClose: () => setMenuOpen(false),
        onSelect: handleSelect,
      }),
      selectedAction !== null && typeof renderSlot === 'function'
        ? renderSlot('settings.launcher.action', { close: closeAction }, { only: selectedAction })
        : null,
    );
  };
}

/**
 * Format specific device failure reason text for blocking `CloudNotices`.
 * @param {Function} t
 * @param {string} devStateName
 * @param {Record<string, any>} deviceState
 * @returns {string}
 */
function resolveNoticeReason(t, devStateName, deviceState) {
  const minVer = typeof deviceState?.minClientVersion === 'string' ? deviceState.minClientVersion.trim() : '';
  if (devStateName === 'stopped' && minVer) {
    return t('account.stoppedUpdateDesc', { version: minVer });
  }
  const rawReason = typeof deviceState?.reason === 'string' ? deviceState.reason.trim() : '';
  if (rawReason && KNOWN_DEVICE_REASON_KEYS.has(rawReason)) {
    return t(`account.deviceReason.${rawReason}`);
  }
  if (devStateName === 'foreign') return t('account.foreignDesc');
  if (devStateName === 'tombstone') return t('account.tombstoneDesc');
  if (devStateName === 'orphaned') return t('account.orphanedDesc');
  if (devStateName === 'stopped') return t('launcher.noticeStopped');
  return t('account.brokenDesc');
}

const NOTICE_TITLE_KEYS = Object.freeze({
  foreign: 'account.foreignTitle',
  tombstone: 'account.tombstoneTitle',
  orphaned: 'account.orphanedTitle',
  stopped: 'account.stoppedTitle',
});

function resolveNoticePrimaryAction({ devStateName, spaceId, cloudStore, openSettings, setActing, t }) {
  if (REPAIRABLE_DEVICE_STATES.has(devStateName)) {
    const primaryLabel = devStateName === 'orphaned'
      ? t('launcher.noticeActionReregister')
      : t('launcher.noticeActionRepair');
    const onPrimary = () => {
      if (spaceId && typeof cloudStore?.repairDevice === 'function') {
        setActing(true);
        void Promise.resolve(cloudStore.repairDevice({ spaceId, confirmed: true })).finally(() => setActing(false));
      } else {
        openSettings('account');
      }
    };
    return { primaryLabel, onPrimary };
  }
  if (devStateName === 'foreign') {
    const onPrimary = () => {
      if (typeof cloudStore?.confirmForeignDevice === 'function') {
        setActing(true);
        void Promise.resolve(cloudStore.confirmForeignDevice({ spaceId, action: 'replace' })).finally(() => setActing(false));
      } else {
        openSettings('account');
      }
    };
    return { primaryLabel: t('account.foreignReplace'), onPrimary };
  }
  return { primaryLabel: '', onPrimary: null };
}

/**
 * Create the `settings.notice` component surfacing critical cloud device conflicts/revocations.
 * Only appears for blocking states requiring user action (`foreign`/`tombstone`/`broken`/`orphaned`/`stopped`),
 * never for transient recoverable disconnects. Supports in-place repair/switch and dismissal.
 * @param {{ cloudStore?: any, useCloudState: () => Record<string, any> }} deps
 */
export function createCloudNotices({ cloudStore = null, useCloudState }) {
  /** @param {{ openSettings: (sectionId?: string) => void, t: Function }} props */
  return function CloudNotices({ openSettings, t }) {
    const state = useCloudState();
    const [dismissedSig, setDismissedSig] = React.useState('');
    const [acting, setActing] = React.useState(false);

    const devStateName = state.signedIn ? deviceStateNameOf(state) : '';
    const isBlocking = Boolean(state.signedIn) && BLOCKING_DEVICE_STATES.has(devStateName);
    const rawReason = typeof state.deviceState?.reason === 'string' ? state.deviceState.reason.trim() : '';
    const minVer = typeof state.deviceState?.minClientVersion === 'string' ? state.deviceState.minClientVersion.trim() : '';
    const noticeSig = isBlocking
      ? `${devStateName}:${rawReason}:${state.deviceState?.deviceId || ''}:${minVer}`
      : '';

    React.useEffect(() => {
      if (!isBlocking && dismissedSig) setDismissedSig('');
    }, [isBlocking, dismissedSig]);

    if (!isBlocking || (dismissedSig && dismissedSig === noticeSig)) return null;

    const titleKey = NOTICE_TITLE_KEYS[devStateName] || 'account.brokenTitle';
    const reasonText = resolveNoticeReason(t, devStateName, state.deviceState || {});
    const busy = acting || Boolean(state.busy);
    const { primaryLabel, onPrimary } = resolveNoticePrimaryAction({
      devStateName,
      spaceId: state.activeSpaceId || '',
      cloudStore,
      openSettings,
      setActing,
      t,
    });

    return h(
      'div',
      {
        className: 'dshc-noticeCard',
        role: 'status',
        'data-cloud-notice': devStateName,
        'data-cloud-notice-tone': devStateName === 'foreign' ? 'warn' : 'error',
      },
      h(
        'div',
        { className: 'dshc-noticeHead' },
        h('span', { className: 'dshc-noticeTitle' }, t(titleKey)),
        h(
          'button',
          {
            type: 'button',
            className: 'dshc-noticeDismiss',
            'data-cloud-notice-action': 'dismiss',
            'aria-label': t('launcher.noticeDismiss'),
            title: t('launcher.noticeDismiss'),
            onClick: () => setDismissedSig(noticeSig),
          },
          h(CloseSmallIcon, { size: 12 }),
        ),
      ),
      h('div', { className: 'dshc-noticeReason' }, reasonText),
      h(
        'div',
        { className: 'dshc-noticeActions' },
        primaryLabel && onPrimary
          ? h(
            Button,
            {
              type: 'button',
              variant: 'primary',
              size: 'sm',
              className: 'dshc-btnPrimary dshc-noticeBtn',
              'data-cloud-notice-action': 'primary',
              loading: busy,
              feedback: t('launcher.working'),
              disabled: busy,
              onClick: onPrimary,
            },
            primaryLabel,
          )
          : null,
        h(
          Button,
          {
            type: 'button',
            variant: 'ghost',
            size: 'sm',
            className: 'dshc-noticeBtn',
            'data-cloud-notice-action': 'details',
            onClick: () => openSettings('account'),
          },
          t('launcher.noticeDetails'),
        ),
      ),
    );
  };
}
