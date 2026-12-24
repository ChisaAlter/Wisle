/**
 * Wisle Account and DeepSeek Account summary cards rendered inside
 * the unified Account settings section.
 */

import * as React from 'react';
import * as Primitives from '@deepseek-ai/dsh-client-ui-primitives';
import {
  Button,
  IconSettingsOutlineRegular,
  IconUserOutlineMedium,
  Switch,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { CloudLinkedServersPanel } from './CloudLinkedServersPanel.js';
import {
  ALERT_DEVICE_STATES,
  DeviceStatusBanner,
  DevicesPanel,
  SafeDisclosureRow,
  spaceDetails,
  SpacesPanel,
  TrustAndGrantsPanel,
  formatDeviceState,
} from './CloudDevicePanels.js';
import { BillingSummaryPanel } from './CloudBillingPanel.js';
import { deviceStateNameOf } from './cloud-store.js';
import { CloudInfoTip } from './InfoTip.js';
import { formatDevicePlatformLabel, formatDisambiguatedDeviceName } from './hybrid-environment.js';
import { isDeviceOnline } from '../../../src/shared/cloud-multiplexer/device-status.js';

const h = React.createElement;
const isComponentType = (comp) => typeof comp === 'function' || (typeof comp === 'object' && comp !== null && '$$typeof' in comp);

/** Render compact circular 36px card avatar with clean image fallback. */
function CardAvatar({ brand = false, avatarUrl = '', fallbackGlyph = '', fallbackIcon = null, onError }) {
  const [failed, setFailed] = React.useState(false);
  React.useEffect(() => {
    setFailed(false);
  }, [avatarUrl]);
  const className = brand ? 'dshc-cardAvatar dshc-cardAvatarBrand' : 'dshc-cardAvatar';
  if (avatarUrl && !failed) {
    return h(
      'span',
      { className, 'aria-hidden': 'true' },
      h('img', {
        className: 'dshc-avatarImg',
        src: avatarUrl,
        alt: '',
        referrerPolicy: 'no-referrer',
        onError: () => {
          setFailed(true);
          onError?.();
        },
      }),
    );
  }
  if (fallbackIcon && !fallbackGlyph) {
    return h('span', { className, 'aria-hidden': 'true' }, fallbackIcon);
  }
  return h('span', { className, 'aria-hidden': 'true' }, fallbackGlyph || fallbackIcon);
}

/** Compact filled whale glyph matching `FishLogo` visual weight in both dark and light themes. */
function WisleBrandGlyph() {
  return h(
    'svg',
    {
      width: 18,
      height: 18,
      viewBox: '0 0 24 24',
      fill: 'currentColor',
      'aria-hidden': 'true',
    },
    h('path', {
      d: 'M3.2 14.3c0-4.4 3.6-7.6 8.3-7.6 3.7 0 6.5 2 7.5 5.1.8-.3 1.8-1 2.2-2.1.2-.5.8-.6 1.2-.3.5.4.7 1.3.4 2.4-.4 1.3-1.4 2.4-2.7 2.9-.7 1.7-2.4 2.8-4.7 2.8H7.1c-2.3 0-3.9-1.2-3.9-3.2Zm4.6-2.1a1.1 1.1 0 1 0 2.2 0 1.1 1.1 0 0 0-2.2 0Z',
    }),
    h('path', {
      d: 'M5.5 19.3c2-.9 3.6-.9 5.5 0 1.5.7 2.8.7 4.4 0 .6-.3 1.3 0 1.5.6.2.6 0 1.2-.6 1.5-2.1.9-4 .9-6 0-1.4-.6-2.6-.6-4.1 0-.6.3-1.2 0-1.5-.6-.2-.6 0-1.2.8-1.5Z',
      opacity: 0.72,
    }),
  );
}

/** @param {string} origin */
export function formatOriginHost(origin) {
  if (!origin || typeof origin !== 'string') return '';
  try {
    return new URL(origin).host;
  } catch {
    return origin.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  }
}

function buildAccountCenterUrl(serverOrigin) {
  if (!serverOrigin) return '';
  try {
    return new URL('/account', serverOrigin).toString();
  } catch {
    return '';
  }
}

function resolveWisleSubtitle(state, user, serverHost, isCustomSelfHosted, t) {
  if (state.signedIn) {
    const active = state.spaces?.find((/** @type {any} */ sp) => (sp.spaceId || sp.id) === state.activeSpaceId);
    return [user.email, serverHost, active?.name, spaceDetails(active, t)].filter(Boolean).join(' · ');
  }
  if (state.signInPending) return t('account.wisleWaiting');
  if (isCustomSelfHosted) return t('account.wisleSummaryCustom', { host: serverHost });
  return '';
}

function resolveWisleStatusBadge(state, currentDevState, hasDeviceAlert, t) {
  const tunnelState = typeof state.tunnelState === 'string'
    ? state.tunnelState
    : (state.tunnelConnected ? 'connected' : 'disconnected');
  const tunnelReconnecting = Boolean(state.signedIn) && !hasDeviceAlert && !state.tunnelConnected
    && (tunnelState === 'reconnecting' || tunnelState === 'connecting');
  const tunnelOffline = Boolean(state.signedIn) && !hasDeviceAlert && !state.tunnelConnected && !tunnelReconnecting;
  const statusTagTone = hasDeviceAlert
    ? (currentDevState === 'broken' || currentDevState === 'tombstone' ? 'danger' : 'warning')
    : (tunnelReconnecting || tunnelOffline ? 'warning' : 'outline');
  let statusTagLabel = t('account.wisleBadgeOffline');
  if (state.signedIn) {
    if (hasDeviceAlert) statusTagLabel = formatDeviceState(t, currentDevState);
    else if (state.tunnelConnected) statusTagLabel = t('account.tunnelConnected');
    else statusTagLabel = tunnelReconnecting ? t('account.tunnelReconnecting') : t('account.tunnelDisconnected');
  }
  return { statusTagTone, statusTagLabel, tunnelReconnecting };
}

function resolveUserDisplayName(user, fallback) {
  return user.displayName || user.username || user.email || user.id || user.userId || fallback;
}

function resolveWisleCardMeta(state, t) {
  const user = state.user || {};
  const displayName = resolveUserDisplayName(user, t('account.wisleTitle'));
  const avatarUrl = typeof user.avatarUrl === 'string' && user.avatarUrl.trim() ? user.avatarUrl.trim() : '';
  const initialGlyph = String(displayName).trim().slice(0, 1).toUpperCase() || 'W';
  const taskCount = Array.isArray(state.activeTunnelTasks)
    ? state.activeTunnelTasks.length
    : Number(state.activeTunnelTasks || 0);
  const serverHost = formatOriginHost(state.serverOrigin || '');
  const isCustomSelfHosted = state.serverMode === 'self-hosted' && Boolean(serverHost);
  const subtitle = resolveWisleSubtitle(state, user, serverHost, isCustomSelfHosted, t);
  const currentDevState = deviceStateNameOf(state);
  const hasDeviceAlert = state.signedIn && ALERT_DEVICE_STATES.has(currentDevState);
  const cardWarn = hasDeviceAlert || (state.signedIn && Boolean(state.trustMode?.tamperDetected));
  const { statusTagTone, statusTagLabel, tunnelReconnecting } = resolveWisleStatusBadge(state, currentDevState, hasDeviceAlert, t);
  const oauthDisabled = isCustomSelfHosted && state.serverInfo?.oauth?.enabled === false;
  const accountCenterUrl = buildAccountCenterUrl(state.serverOrigin);
  return {
    displayName,
    avatarUrl,
    initialGlyph,
    taskCount,
    subtitle,
    hasDeviceAlert,
    cardWarn,
    statusTagTone,
    statusTagLabel,
    tunnelReconnecting,
    oauthDisabled,
    accountCenterUrl,
  };
}

function WisleCardHeaderActions({ state, cloudStore, accountCenterUrl, oauthDisabled, onPrimarySignIn, t }) {
  if (state.signedIn) {
    return h('div', { className: 'dshc-row' },
      accountCenterUrl
        ? h(Button, { type: 'button', variant: 'ghost', size: 'sm', 'data-wisle-action': 'account-center', onClick: () => cloudStore.openExternalUrl?.(accountCenterUrl) }, t('account.wisleAccountCenter'))
        : null,
      h(Button, { type: 'button', variant: 'outline', size: 'sm', 'data-wisle-action': 'signout', loading: state.busy, feedback: state.busy ? t('account.signingOut') : undefined, disabled: state.busy, onClick: () => void cloudStore.signOut() }, t('account.signOut')));
  }
  if (state.signInPending) {
    return h('div', { className: 'dshc-row', 'data-cloud-oauth-pending': 'true' },
      state.authorizeUrl
        ? h(Button, { type: 'button', variant: 'outline', size: 'sm', 'data-wisle-action': 'open-auth', onClick: () => cloudStore.openExternalUrl?.(state.authorizeUrl) }, t('account.wisleOpenAuth'))
        : null,
      h(Button, { type: 'button', variant: 'ghost', size: 'sm', 'data-wisle-action': 'cancel', 'data-cloud-action': 'cancel-oauth', disabled: Boolean(state.busy), onClick: () => void cloudStore.cancelSignIn?.() }, t('account.oauthCancel')));
  }
  return h(Button, { type: 'button', variant: 'primary', size: 'md', className: 'dshc-btnPrimary', 'data-wisle-action': oauthDisabled ? 'open-server-modal' : 'signin', loading: Boolean(state.busy), feedback: state.busy ? t('account.signingIn') : undefined, disabled: !cloudStore.isAvailable() || Boolean(state.busy), onClick: onPrimarySignIn },
    oauthDisabled ? t('account.wislePasswordSignIn') : t('account.wisleSignIn'));
}

/** @param {{ state: Record<string, any>, meta: Record<string, any>, cloudStore: any, t: Function }} props */
function WisleReconnectAction({ state, meta, cloudStore, t }) {
  if (!state.signedIn || meta.hasDeviceAlert || state.tunnelConnected || typeof cloudStore?.reconnect !== 'function') return null;
  const reconnecting = Boolean(state.busy || meta.tunnelReconnecting);
  return h(Button, { type: 'button', variant: 'outline', size: 'sm', 'data-wisle-action': 'reconnect', loading: reconnecting, feedback: reconnecting ? t('account.tunnelReconnecting') : undefined, disabled: Boolean(state.busy), onClick: () => void cloudStore.reconnect() },
    meta.tunnelReconnecting ? t('account.tunnelReconnecting') : t('account.tunnelReconnect'));
}

/** @param {{ visible: boolean, onOpenServerModal: () => void, t: Function }} props */
function CloudSandboxPausedBanner({ visible, onOpenServerModal, t }) {
  if (!visible) return null;
  return h('div', { className: 'dshc-infoBanner', 'data-cloud-banner': 'sandbox-paused', role: 'status' },
    h('div', { className: 'dshc-rowBetween' },
      h('div', { className: 'dshc-col' },
        h('strong', null, t('account.cloudSandboxPausedTitle')),
        h('span', { className: 'dshc-caption' }, t('account.cloudSandboxPausedDesc'))),
      h(Button, { type: 'button', variant: 'outline', size: 'sm', 'data-wisle-action': 'switch-self-hosted', onClick: onOpenServerModal }, t('account.cloudSandboxPausedAction'))));
}

/** @param {any} state @param {boolean} supported @param {any} share @param {Function} t */
function resolveCloudShareStatusMeta(state, supported, share, t) {
  const enabled = Boolean(share.enabled);
  const corrupt = Boolean(share.corrupt);
  const statusActive = share.status === 'online' || share.status === 'active' || Boolean(state.tunnelConnected);
  const sharingOnline = supported && enabled && !corrupt && statusActive;
  if (corrupt) return { statusLabel: t('cloudShare.statusOff'), statusTone: 'warning', statusAttr: 'off' };
  if (sharingOnline) return { statusLabel: t('cloudShare.statusOnline'), statusTone: 'outline', statusAttr: 'online' };
  if (supported && enabled) return { statusLabel: t('cloudShare.statusEnabledOffline'), statusTone: 'outline', statusAttr: 'enabled' };
  return { statusLabel: t('cloudShare.statusOff'), statusTone: 'outline', statusAttr: 'off' };
}

/**
 * Top-level Cloud Sharing toggle and scope summary inside signed-in `WisleAccountCard`.
 * @param {{ state: Record<string, any>, cloudStore: any, t: Function }} props
 */
function CloudShareControlPanel({ state, cloudStore, t }) {
  const supported = state.serverInfo?.capabilities?.cloudSharing !== false;
  const share = state.cloudShare || {};
  const enabled = Boolean(share.enabled);
  const preventSleep = Boolean(share.preventSleep);
  const { statusLabel, statusTone, statusAttr } = resolveCloudShareStatusMeta(state, supported, share, t);

  return h(
    'div',
    { className: 'dshc-shareBox', 'data-cloud-section': 'cloud-share' },
    h(
      'div',
      { className: 'dshc-rowBetween' },
      h(
        'div',
        { className: 'dshc-row' },
        h('span', { className: 'dshc-fieldLabel' }, t('cloudShare.title')),
        h(CloudInfoTip, { subject: t('cloudShare.title'), content: t('cloudShare.descDetail') }),
        h(Tag, { tone: statusTone, 'data-cloud-share-status': statusAttr }, statusLabel),
      ),
      h(
        'span',
        { 'data-cloud-action': 'toggle-cloud-share' },
        h(Switch, {
          checked: enabled,
          disabled: Boolean(state.busy || !supported),
          label: t('cloudShare.title'),
          onChange: (/** @type {boolean} */ next) => {
            void cloudStore.cloudShareSet?.({ enabled: next, preventSleep, preventSuspendWhenSharing: preventSleep });
          },
        }),
      ),
    ),
    !supported
      ? h('div', { className: 'dshc-caption', 'data-cloud-share-unsupported': 'true' }, t('cloudShare.serverUnsupported'))
      : null,
    share.corrupt
      ? h('div', { className: 'dshc-error', 'data-cloud-share-corrupt': 'true' }, t('cloudShare.exclusionsCorrupt'))
      : null,
    supported && enabled
      ? h(
        'div',
        { className: 'dshc-rowBetween', 'data-cloud-action': 'toggle-prevent-sleep' },
        h('span', { className: 'dshc-caption' }, t('cloudShare.preventSleep')),
        h(Switch, {
          checked: preventSleep,
          disabled: Boolean(state.busy),
          label: t('cloudShare.preventSleep'),
          onChange: (/** @type {boolean} */ next) => {
            void cloudStore.cloudShareSet?.({ enabled: true, preventSleep: next, preventSuspendWhenSharing: next });
          },
        }),
      )
      : null,
  );
}

/**
 * Opt-in Plane B Account Profile & Extensions Sync toggle & Sync Now action
 * inside signed-in `WisleAccountCard` (below Cloud Sharing, orthogonal to live sharing).
 * @param {{ state: Record<string, any>, cloudStore: any, t: Function }} props
 */
function AccountProfileSyncPanel({ state, cloudStore, t }) {
  const ps = state.profileSync || {};
  const enabled = Boolean(ps.enabled);
  const syncing = Boolean(ps.syncing);
  const hubReady = ps.accountHubReady !== undefined ? Boolean(ps.accountHubReady) : Boolean(state.accountHubSpaceId || state.user?.accountHubSpaceId);
  const statusLabel = syncing ? t('profileSync.statusSyncing') : (enabled ? t('profileSync.statusOn') : t('profileSync.statusOff'));
  const statusAttr = syncing ? 'syncing' : (enabled ? 'on' : 'off');
  const lastSyncLabel = ps.lastSyncAtMs
    ? t('profileSync.lastSynced', { time: new Date(ps.lastSyncAtMs).toLocaleTimeString() })
    : t('profileSync.neverSynced');

  return h('div', { className: 'dshc-shareBox', 'data-cloud-section': 'profile-sync' },
    h('div', { className: 'dshc-rowBetween' },
      h('div', { className: 'dshc-row' },
        h('span', { className: 'dshc-fieldLabel' }, t('profileSync.title')),
        h(CloudInfoTip, { subject: t('profileSync.title'), content: t('profileSync.descDetail') }),
        h(Tag, { tone: 'outline', 'data-profile-sync-status': statusAttr }, statusLabel)),
      h('span', { 'data-cloud-action': 'toggle-profile-sync' },
        h(Switch, {
          checked: enabled,
          disabled: Boolean(state.busy || syncing || (!enabled && !hubReady)),
          loading: syncing,
          label: t('profileSync.title'),
          onChange: (/** @type {boolean} */ next) => {
            void cloudStore.cloudProfileSyncSet?.({ enabled: next });
          },
        }))),
    !hubReady && !enabled ? h('div', { className: 'dshc-caption', 'data-profile-sync-hub-unavailable': 'true' }, t('profileSync.hubUnavailable')) : null,
    ps.lastError ? h('div', { className: 'dshc-error', 'data-profile-sync-error': 'true' }, ps.lastError) : null,
    enabled
      ? h('div', { className: 'dshc-rowBetween' },
        h('span', { className: 'dshc-caption' }, lastSyncLabel),
        h(Button, {
          type: 'button', variant: 'outline', size: 'sm', 'data-cloud-action': 'sync-profile-now',
          loading: syncing, disabled: Boolean(state.busy || syncing),
          onClick: () => { void cloudStore.cloudProfileSyncNow?.(); },
        }, t('profileSync.syncNow')))
      : null);
}

/** @param {any} dev @param {string} deviceId @param {string} machineId @param {string} currentDeviceId @param {string} currentMachineId */
function isCurrentAccountDevice(dev, deviceId, machineId, currentDeviceId, currentMachineId) {
  if (dev?.isCurrent || dev?.current) return true;
  if (currentDeviceId && deviceId === currentDeviceId) return true;
  return Boolean(currentMachineId && machineId && machineId === currentMachineId);
}

/** @param {any} dev @param {boolean} online @param {boolean} isCurrent @param {boolean} localSharing */
function isDeviceActivelySharing(dev, online, isCurrent, localSharing) {
  if (!online) return false;
  if (dev?.cloudSharing === true || dev?.cloudShareEnabled === true || dev?.sharing === true) return true;
  return Boolean(isCurrent && localSharing);
}

/** @param {any} dev @param {number} idx @param {any[]} devices @param {any} state @param {string} currentDeviceId @param {string} currentMachineId @param {boolean} localSharing @param {Function} t */
function resolveAccountDeviceRowData(dev, idx, devices, state, currentDeviceId, currentMachineId, localSharing, t) {
  const rec = dev && typeof dev === 'object' ? dev : {};
  const deviceId = String(rec.deviceId || rec.id || idx);
  const machineId = String(rec.machineId || '').trim();
  const rawName = String(rec.alias || rec.name || rec.hostname || deviceId);
  const displayName = formatDisambiguatedDeviceName(rawName, machineId || deviceId, devices, [machineId, deviceId]);
  const isCurrent = isCurrentAccountDevice(rec, deviceId, machineId, currentDeviceId, currentMachineId);
  const online = isCurrent ? Boolean(state.tunnelConnected || isDeviceOnline(rec)) : isDeviceOnline(rec);
  const isSharing = isDeviceActivelySharing(rec, online, isCurrent, localSharing);
  const platformLabel = formatDevicePlatformLabel(rec.platform || rec.os);
  const metaText = [platformLabel, online ? t('cloudShare.deviceOnline') : t('cloudShare.deviceOffline')].filter(Boolean).join(' · ');
  return { deviceId, displayName, isCurrent, online, isSharing, metaText };
}

/** @param {{ dev: any, idx: number, devices: any[], state: any, currentDeviceId: string, currentMachineId: string, localSharing: boolean, t: Function }} props */
function AccountDeviceSummaryRow({ dev, idx, devices, state, currentDeviceId, currentMachineId, localSharing, t }) {
  const row = resolveAccountDeviceRowData(dev, idx, devices, state, currentDeviceId, currentMachineId, localSharing, t);
  return h(
    'div',
    {
      className: 'dshc-listItem dshc-accountDeviceRow',
      'data-account-device-id': row.deviceId,
      'data-account-device-online': row.online ? 'true' : 'false',
    },
    h(
      'div',
      { className: 'dshc-row dshc-grow' },
      h('span', { className: row.online ? 'dshc-machineDot dshc-machineDotOnline' : 'dshc-machineDot', 'aria-hidden': 'true' }),
      h(
        'div',
        { className: 'dshc-col dshc-grow' },
        h('span', { className: 'dshc-accountDeviceName' }, row.displayName),
        h('span', { className: 'dshc-caption' }, row.metaText),
      ),
    ),
    h(
      'div',
      { className: 'dshc-row' },
      row.isCurrent ? h(Tag, { tone: 'outline' }, t('cloudShare.deviceCurrent')) : null,
      row.isSharing ? h(Tag, { tone: 'outline', 'data-device-sharing': 'true' }, t('cloudShare.statusSharingBadge')) : null,
    ),
  );
}

/**
 * Promoted same-account devices status summary directly below Cloud Sharing toggle.
 * Keeps revocation & trust grants inside collapsed `高级与安全设置`.
 * @param {{ state: Record<string, any>, t: Function }} props
 */
function AccountDevicesSummaryPanel({ state, t }) {
  const devices = Array.isArray(state.devices) ? state.devices : [];
  const currentDeviceId = String(state.deviceState?.deviceId || '').trim();
  const currentMachineId = String(state.machineId || state.cloudShare?.machineId || '').trim();
  const localSharing = Boolean(state.cloudShare?.enabled && !state.cloudShare?.corrupt && state.tunnelConnected);

  return h(
    'div',
    { className: 'dshc-col', 'data-cloud-section': 'account-devices' },
    h('div', { className: 'dshc-fieldLabel' }, t('cloudShare.devicesTitle')),
    devices.length === 0
      ? h('div', { className: 'dshc-caption' }, t('cloudShare.devicesEmpty'))
      : h(
        'div',
        { className: 'dshc-list' },
        devices.map((dev, idx) => h(AccountDeviceSummaryRow, {
          key: String(dev?.deviceId || dev?.id || idx),
          dev,
          idx,
          devices,
          state,
          currentDeviceId,
          currentMachineId,
          localSharing,
          t,
        })),
      ),
  );
}

/** @param {{ state: Record<string, any>, cloudStore: any, billingDisabled: boolean, t: Function }} props */
function WisleAdvancedBody({ state, cloudStore, billingDisabled, t }) {
  return h(
    'div',
    { className: 'dshc-advancedBody' },
    h(CloudLinkedServersPanel, { state, cloudStore, t }),
    h('div', { className: 'dshc-divider' }),
    h(SpacesPanel, { state, cloudStore, t }),
    h(DevicesPanel, { state, cloudStore, t }),
    !billingDisabled ? h('div', { className: 'dshc-divider' }) : null,
    !billingDisabled ? h(BillingSummaryPanel, { state, cloudStore, t }) : null,
    h('div', { className: 'dshc-divider' }),
    h(TrustAndGrantsPanel, { key: JSON.stringify([state.serverOrigin, state.user?.id, state.activeSpaceId]), state, cloudStore, t }),
  );
}

/**
 * Render the unified Wisle Account card symmetrically with `DeepSeekAccountCard`.
 * @param {{ state: Record<string, any>, cloudStore: any, onOpenServerModal: () => void, t: Function }} props
 */
export function WisleAccountCard({ state, cloudStore, onOpenServerModal, t }) {
  const [advancedOpen, setAdvancedOpen] = React.useState(false);
  const meta = resolveWisleCardMeta(state, t);
  const billingDisabled = state.serverInfo?.capabilities?.billing === false || state.billingStatus === 'disabled';
  const cloudSandboxPaused = state.serverInfo?.capabilities?.cloudSandbox === false;

  const handlePrimarySignIn = () => {
    if (!cloudStore.isAvailable()) return;
    if (state.serverMode === 'self-hosted' && (!state.serverOrigin || meta.oauthDisabled)) {
      onOpenServerModal();
      return;
    }
    void cloudStore.signInOAuth();
  };

  return h(
    'div',
    { className: meta.cardWarn ? 'dshc-card dshc-cardWarn' : 'dshc-card', 'data-cloud-section': 'wisle' },
    h(
      'div',
      { className: 'dshc-cardHead' },
      h(
        'div',
        { className: 'dshc-cardIdentity' },
        state.signedIn
          ? h(CardAvatar, { brand: true, avatarUrl: meta.avatarUrl, fallbackGlyph: meta.initialGlyph })
          : h(CardAvatar, { brand: false, fallbackIcon: h(WisleBrandGlyph) }),
        h(
          'div',
          { className: 'dshc-cardIdentityCopy' },
          h(
            'div',
            { className: 'dshc-cardTitle' },
            h('span', null, state.signedIn ? meta.displayName : t('account.wisleTitle')),
            !state.signedIn
              ? h(CloudInfoTip, {
                subject: t('account.wisleSummarySignedOut'),
                content: t('account.wisleSummarySignedOutDetail'),
              })
              : null,
            h(Tag, { tone: meta.statusTagTone }, meta.statusTagLabel),
            h(WisleReconnectAction, { state, meta, cloudStore, t }),
            !billingDisabled && state.signedIn && state.billingSummary?.subscription?.planName
              ? h('span', { 'data-cloud-subscription': 'header-plan' }, h(Tag, { tone: 'outline' }, state.billingSummary.subscription.planName))
              : null,
          ),
          meta.subtitle ? h('div', { className: 'dshc-cardSub' }, meta.subtitle) : null,
        ),
      ),
      h(WisleCardHeaderActions, {
        state,
        cloudStore,
        accountCenterUrl: meta.accountCenterUrl,
        oauthDisabled: meta.oauthDisabled,
        onPrimarySignIn: handlePrimarySignIn,
        t,
      }),
    ),
    !cloudStore.isAvailable()
      ? h('div', { className: 'dshc-caption' }, t('account.desktopRequired'))
      : (state.signedIn
        ? h(
          'div',
          { className: 'dshc-col', 'data-cloud-section': 'identity' },
          meta.taskCount > 0
            ? h('div', { className: 'dshc-caption' }, t('account.activeTasks', { count: meta.taskCount }))
            : null,
          h(DeviceStatusBanner, { state, cloudStore, t }),
          h(CloudSandboxPausedBanner, { visible: cloudSandboxPaused, onOpenServerModal, t }),
          h('div', { className: 'dshc-divider' }),
          h(CloudShareControlPanel, { state, cloudStore, t }),
          h(AccountProfileSyncPanel, { state, cloudStore, t }),
          h(AccountDevicesSummaryPanel, { state, t }),
          h('div', { className: 'dshc-divider' }),
            h(
              SafeDisclosureRow,
              {
                icon: h(IconSettingsOutlineRegular, { size: 16 }),
                title: t('account.advancedTitle'),
                open: advancedOpen,
                onToggle: () => setAdvancedOpen((prev) => !prev),
              },
              h(WisleAdvancedBody, { state, cloudStore, billingDisabled, t }),
            ),
        )
        : null),
  );
}

/**
 * Format decimal wallet strings matching native DeepSeek currency conventions.
 * @param {Array<{ currency: string, balance: string }> | undefined} wallets
 * @returns {string}
 */
function formatWalletList(wallets) {
  if (!Array.isArray(wallets) || wallets.length === 0) return '-';
  return wallets
    .map((w) => {
      const symbol = w?.currency === 'CNY' ? '¥' : '$';
      const val = Number.parseFloat(String(w?.balance ?? '0'));
      return Number.isFinite(val) ? `${symbol}${val.toFixed(2)}` : `${symbol}0.00`;
    })
    .join(' / ');
}

function DeepSeekCardHeaderActions({ state, deepseekStore, t }) {
  if (state.signedIn) {
    return h(
      Button,
      {
        type: 'button',
        variant: 'outline',
        size: 'sm',
        'data-deepseek-action': 'signout',
        loading: Boolean(state.busy),
        feedback: state.busy ? t('account.signingOut') : undefined,
        disabled: Boolean(state.busy),
        onClick: () => void deepseekStore?.signOut?.(),
      },
      t('deepseek.signOut'),
    );
  }
  if (state.signingIn) {
    return h(
      'div',
      { className: 'dshc-row' },
      state.authorizeUrl
        ? h(
          Button,
          {
            type: 'button',
            variant: 'outline',
            size: 'sm',
            'data-deepseek-action': 'open-auth',
            onClick: () => deepseekStore?.openAuthorizeUrl?.(),
          },
          t('deepseek.openAuth'),
        )
        : null,
      h(
        Button,
        {
          type: 'button',
          variant: 'ghost',
          size: 'sm',
          'data-deepseek-action': 'cancel',
          disabled: Boolean(state.busy),
          onClick: () => void deepseekStore?.cancelSignIn?.(),
        },
        t('deepseek.cancel'),
      ),
    );
  }
  return h(
    Button,
    {
      type: 'button',
      variant: 'primary',
      size: 'md',
      className: 'dshc-btnPrimary',
      'data-deepseek-action': 'signin',
      loading: Boolean(state.busy),
      feedback: state.busy ? t('account.signingIn') : undefined,
      disabled: !state.available || Boolean(state.busy),
      onClick: () => void deepseekStore?.signIn?.(),
    },
    t('deepseek.signIn'),
  );
}

function DeepSeekCardSignedInBody({ state, primaryWallets, bonusWallets, onOpenExternal, t }) {
  return h(
    'div',
    { className: 'dshc-col' },
    h('div', { className: 'dshc-divider' }),
    h(
      'div',
      { className: 'dshc-statGrid' },
      h(
        'div',
        { className: 'dshc-statBox', 'data-deepseek-balance': 'primary' },
        h('span', { className: 'dshc-caption' }, t('deepseek.balance')),
        h('span', { className: 'dshc-amount' }, state.balance ? formatWalletList(primaryWallets) : t('deepseek.loading')),
      ),
      bonusWallets.length > 0
        ? h(
          'div',
          { className: 'dshc-statBox', 'data-deepseek-balance': 'bonus' },
          h('span', { className: 'dshc-caption' }, t('deepseek.bonusBalance')),
          h('span', { className: 'dshc-amount' }, formatWalletList(bonusWallets)),
        )
        : null,
    ),
    (state.links?.usageUrl || state.links?.topUpUrl)
      ? h(
        'div',
        { className: 'dshc-row' },
        state.links.usageUrl
          ? h('a', {
            className: 'dshc-link',
            href: state.links.usageUrl,
            target: '_blank',
            rel: 'noreferrer',
            onClick: (e) => onOpenExternal(e, 'usage', state.links.usageUrl),
          }, t('deepseek.usage'))
          : null,
        state.links.topUpUrl
          ? h('a', {
            className: 'dshc-link',
            href: state.links.topUpUrl,
            target: '_blank',
            rel: 'noreferrer',
            onClick: (e) => onOpenExternal(e, 'top-up', state.links.topUpUrl),
          }, t('deepseek.topUp'))
          : null,
      )
      : null,
  );
}

function resolveDeepSeekFallbackIcon() {
  const FishLogo = Primitives.FishLogo;
  if (isComponentType(FishLogo)) return h(FishLogo, { size: 18 });
  const GlobeIcon = Primitives.IconGlobeOutlineRegular;
  if (isComponentType(GlobeIcon)) return h(GlobeIcon, { size: 18 });
  return h(IconUserOutlineMedium, { size: 18 });
}

function resolveDeepSeekWallets(balance) {
  const primaryWallets = Array.isArray(balance?.wallets) ? balance.wallets : [];
  const rawBonus = Array.isArray(balance?.bonusWallets) ? balance.bonusWallets : [];
  const bonusWallets = rawBonus.filter((w) => Number.parseFloat(String(w?.balance ?? '0')) > 0);
  return { primaryWallets, bonusWallets };
}

function resolveDeepSeekCardMeta(state, t) {
  const fallbackIcon = resolveDeepSeekFallbackIcon();
  const profile = state.profile || null;
  const title = state.signedIn ? (profile?.name || profile?.contact || t('deepseek.title')) : t('deepseek.title');
  const subtitle = state.signingIn
    ? t('deepseek.waiting')
    : (state.signedIn ? (profile?.contact || t('deepseek.loading')) : '');
  const avatarUrl = state.signedIn && state.avatar?.status === 'ready' ? state.avatar.url : '';
  const initialGlyph = state.signedIn && profile?.name ? String(profile.name).trim().slice(0, 1).toUpperCase() : '';
  const { primaryWallets, bonusWallets } = resolveDeepSeekWallets(state.balance);
  return { fallbackIcon, title, subtitle, avatarUrl, initialGlyph, primaryWallets, bonusWallets };
}

/**
 * Render the DeepSeek official account card inside the unified Account settings page.
 * @param {{ state: Record<string, any>, deepseekStore: any, t: Function }} props
 */
export function DeepSeekAccountCard({ state, deepseekStore, t }) {
  const {
    fallbackIcon,
    title,
    subtitle,
    avatarUrl,
    initialGlyph,
    primaryWallets,
    bonusWallets,
  } = resolveDeepSeekCardMeta(state, t);
  const openExternal = (event, kind, fallbackUrl) => {
    if (!fallbackUrl) return;
    if (typeof deepseekStore?.openPlatformUrl === 'function') {
      event?.preventDefault?.();
      deepseekStore.openPlatformUrl(kind);
    }
  };

  return h(
    'div',
    { className: 'dshc-card', 'data-cloud-section': 'deepseek' },
    h(
      'div',
      { className: 'dshc-cardHead' },
      h(
        'div',
        { className: 'dshc-cardIdentity' },
        h(CardAvatar, {
          brand: false,
          avatarUrl,
          fallbackGlyph: initialGlyph,
          fallbackIcon,
          onError: () => deepseekStore?.avatarFailed?.(),
        }),
        h(
          'div',
          { className: 'dshc-cardIdentityCopy' },
          h(
            'div',
            { className: 'dshc-cardTitle' },
            h('span', null, title),
            !state.signedIn
              ? h(CloudInfoTip, {
                subject: t('deepseek.summarySignedOut'),
                content: t('deepseek.summarySignedOutDetail'),
              })
              : null,
            h(Tag, { tone: 'outline' }, state.signedIn ? t('deepseek.signedIn') : t('deepseek.signedOut')),
          ),
          h('div', { className: 'dshc-cardSub' }, subtitle),
        ),
      ),
      h(DeepSeekCardHeaderActions, { state, deepseekStore, t }),
    ),
    state.signedIn
      ? h(DeepSeekCardSignedInBody, { state, primaryWallets, bonusWallets, onOpenExternal: openExternal, t })
      : null,
  );
}
