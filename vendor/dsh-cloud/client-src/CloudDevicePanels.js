/**
 * Device status banner, workspaces list, paired devices panel, and
 * `.seal` trust & standing grants management for Wisle Cloud settings.
 */

import * as React from 'react';
import * as Primitives from '@deepseek-ai/dsh-client-ui-primitives';
import {
  Button,
  Input,
  SettingsSelect,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { decodeDevicePresence } from '../../../src/shared/cloud-multiplexer/device-status.js';
import { TRUST_MODES, deviceStateNameOf } from './cloud-store.js';

const h = React.createElement;
const isComponentType = (comp) => typeof comp === 'function' || (typeof comp === 'object' && comp !== null && '$$typeof' in comp);

const DEVICE_STATE_KEYS = Object.freeze([
  'unpaired',
  'active',
  'signed-out',
  'offline',
  'busy',
  'foreign',
  'tombstone',
  'orphaned',
  'broken',
  'stopped',
]);

export const ALERT_DEVICE_STATES = new Set(['foreign', 'broken', 'tombstone', 'orphaned', 'stopped']);

const TRUST_REASON_KEYS = Object.freeze({
  'seal-tamper': 'account.trustReason.seal-tamper',
  'keychain-unavailable': 'account.trustReason.keychain-unavailable',
  'macos-rebrand-key-mismatch': 'account.trustReason.macos-rebrand-key-mismatch',
});

/**
 * Translate raw device-trust lock reasons into localized user copy.
 * @param {unknown} rawReason
 * @param {Function} t
 * @returns {string}
 */
function formatTrustLockReason(rawReason, t) {
  const text = typeof rawReason === 'string' ? rawReason.trim() : '';
  if (!text) return t('account.lockedEnforce');
  const directKey = /** @type {Record<string, string>} */ (TRUST_REASON_KEYS)[text];
  if (directKey) return t(directKey);
  if (text.startsWith('trust-tampered')) return t('account.trustReason.trust-tampered');
  if (/^[a-z0-9_.:-]+$/i.test(text)) return t('account.lockedEnforce');
  return text;
}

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

const REPAIRABLE_BANNER_KEYS = Object.freeze({
  tombstone: Object.freeze({
    title: 'account.tombstoneTitle',
    desc: 'account.tombstoneDesc',
    action: 'account.tombstoneAction',
  }),
  orphaned: Object.freeze({
    title: 'account.orphanedTitle',
    desc: 'account.orphanedDesc',
    action: 'account.orphanedAction',
  }),
  broken: Object.freeze({
    title: 'account.brokenTitle',
    desc: 'account.brokenDesc',
    action: 'account.brokenAction',
  }),
});

/** @param {Function} t @param {string} stateName */
export function formatDeviceState(t, stateName) {
  const key = DEVICE_STATE_KEYS.includes(stateName) ? stateName : 'unpaired';
  return t(`account.deviceState.${key}`);
}

/** @param {Function} t @param {unknown} rawReason */
function formatDeviceReason(t, rawReason) {
  const reason = typeof rawReason === 'string' ? rawReason.trim() : '';
  if (!reason) return '';
  if (KNOWN_DEVICE_REASON_KEYS.has(reason)) {
    return t(`account.deviceReason.${reason}`);
  }
  return reason;
}

function ForeignDeviceBanner({ spaceId, busy, cloudStore, t }) {
  return h(
    'div',
    { className: 'dshc-listItem dshc-deviceBanner', 'data-foreign-device-banner': 'true', 'data-cloud-device-banner': 'foreign' },
    h(
      'div',
      { className: 'dshc-col dshc-grow' },
      h('strong', null, t('account.foreignTitle')),
      h('div', { className: 'dshc-caption' }, t('account.foreignDesc')),
    ),
    h(
      'div',
      { className: 'dshc-row' },
      h(
        Button,
        {
          type: 'button',
          variant: 'primary',
          size: 'sm',
          className: 'dshc-btnPrimary',
          loading: Boolean(busy),
          feedback: busy ? t('account.foreignReplacing') : undefined,
          disabled: busy,
          onClick: () => void cloudStore.confirmForeignDevice({ spaceId, action: 'replace' }),
        },
        t('account.foreignReplace'),
      ),
      h(
        Button,
        {
          type: 'button',
          variant: 'ghost',
          size: 'sm',
          disabled: busy,
          onClick: () => void cloudStore.confirmForeignDevice({ spaceId, action: 'cancel' }),
        },
        t('account.foreignCancel'),
      ),
    ),
  );
}

function StoppedDeviceBanner({ minClientVersion, reasonText, t }) {
  const minVer = typeof minClientVersion === 'string' ? minClientVersion.trim() : '';
  const desc = minVer
    ? t('account.stoppedUpdateDesc', { version: minVer })
    : (reasonText || t('account.stoppedDesc'));
  return h(
    'div',
    { className: 'dshc-listItem dshc-deviceBanner', 'data-cloud-device-banner': 'stopped' },
    h(
      'div',
      { className: 'dshc-col dshc-grow' },
      h('strong', null, t('account.stoppedTitle')),
      h('div', { className: 'dshc-caption' }, desc),
    ),
  );
}

/**
 * Shared actionable alert banner for non-healthy device states (`foreign`, `broken`, `tombstone`, `orphaned`, `stopped`).
 * Rendered directly on `WisleAccountCard` so clicking the sidebar notice immediately surfaces diagnosis and recovery.
 * @param {{ state: Record<string, any>, cloudStore: any, t: Function }} props
 */
export function DeviceStatusBanner({ state, cloudStore, t }) {
  const currentDevState = deviceStateNameOf(state);
  if (!ALERT_DEVICE_STATES.has(currentDevState)) return null;
  const spaceId = state.activeSpaceId || '';
  const rawReason = typeof state.deviceState?.reason === 'string' ? state.deviceState.reason.trim() : '';
  const reasonText = formatDeviceReason(t, rawReason);

  if (currentDevState === 'foreign') {
    return h(ForeignDeviceBanner, { spaceId, busy: state.busy, cloudStore, t });
  }
  if (currentDevState === 'stopped') {
    return h(StoppedDeviceBanner, { minClientVersion: state.deviceState?.minClientVersion, reasonText, t });
  }

  const keys = REPAIRABLE_BANNER_KEYS[currentDevState] || REPAIRABLE_BANNER_KEYS.broken;
  const isKeychainUnavailable = currentDevState === 'broken' && rawReason === 'keychain-unavailable';
  const canRepair = typeof cloudStore?.repairDevice === 'function' && Boolean(spaceId);
  const bannerClassName = currentDevState === 'broken' || currentDevState === 'tombstone'
    ? 'dshc-listItem dshc-deviceBanner dshc-deviceBannerError'
    : 'dshc-listItem dshc-deviceBanner';

  return h(
    'div',
    {
      className: bannerClassName,
      'data-cloud-device-banner': currentDevState,
      ...(rawReason ? { 'data-cloud-device-reason': rawReason } : {}),
    },
    h(
      'div',
      { className: 'dshc-col dshc-grow' },
      h('strong', null, t(keys.title)),
      h('div', { className: 'dshc-caption' }, reasonText || t(keys.desc)),
    ),
    h(
      'div',
      { className: 'dshc-row' },
      isKeychainUnavailable
        ? h(
          Button,
          {
            type: 'button',
            variant: 'ghost',
            size: 'sm',
            'data-cloud-action': 'retry-device-check',
            disabled: state.busy,
            onClick: () => void cloudStore.refreshDetails?.(),
          },
          t('account.keychainRetryAction'),
        )
        : null,
      h(
        Button,
        {
          type: 'button',
          variant: 'primary',
          size: 'sm',
          className: 'dshc-btnPrimary',
          'data-cloud-action': 'repair-device',
          loading: state.busy,
          feedback: state.busy ? t('account.repairingDevice') : undefined,
          disabled: state.busy || !canRepair,
          onClick: () => void cloudStore.repairDevice({ spaceId, confirmed: true }),
        },
        t(keys.action),
      ),
    ),
  );
}

/**
 * Render `DisclosureRow` when provided by ui-primitives, with clean button fallback in minimal unit mocks.
 * @param {{ icon: any, title: string, open: boolean, onToggle: () => void, children?: any }} props
 */
export function SafeDisclosureRow({ icon, title, open, onToggle, children }) {
  const DisclosureRow = Primitives.DisclosureRow;
  if (isComponentType(DisclosureRow)) {
    return h(
      'div',
      { 'data-cloud-advanced-toggle': open ? 'open' : 'closed' },
      h(
        DisclosureRow,
        {
          icon,
          title,
          open,
          expandable: true,
          expandOnRowClick: true,
          onToggle,
        },
        children,
      ),
    );
  }
  return h(
    'div',
    { className: 'dshc-col' },
    h(
      Button,
      {
        type: 'button',
        variant: 'ghost',
        size: 'sm',
        'data-cloud-advanced-toggle': open ? 'open' : 'closed',
        'aria-expanded': open,
        onClick: onToggle,
      },
      title,
    ),
    open ? children : null,
  );
}

/** @param {any} space @param {Function} t */
export function spaceDetails(space, t) {
  const kind = ['personal', 'team'].includes(space?.kind) ? t(`account.spaceKind.${space.kind}`) : '';
  const role = ['owner', 'admin', 'member', 'viewer'].includes(space?.role) ? t(`account.spaceRole.${space.role}`) : '';
  return [kind, role].filter(Boolean).join(' · ');
}

/** @param {{ state: Record<string, any>, cloudStore: any, t: Function }} props */
export function SpacesPanel({ state, cloudStore, t }) {
  const spaces = Array.isArray(state.spaces) ? state.spaces : [];
  if (spaces.length === 0) return null;
  return h(
    'div',
    { className: 'dshc-col', 'data-cloud-section': 'spaces' },
    h('div', { className: 'dshc-fieldLabel' }, t('account.spacesTitle')),
    h(
      'div',
      { className: 'dshc-list' },
      spaces.map((sp, index) => {
        const id = typeof sp === 'string' ? sp : (sp?.spaceId || sp?.id || String(index));
        const title = (typeof sp === 'object' && sp?.name) ? sp.name : id;
        const active = id === state.activeSpaceId;
        const rawMachineSize = typeof sp === 'object' ? sp?.sandboxMachineSize : '';
        const machineSize = rawMachineSize === 'm_2c4g'
          ? t('account.subMachineM2c4g')
          : (rawMachineSize === 's_2c2g' ? t('account.subMachineS2c2g') : t('account.subMachineS1c2g'));
        return h(
          'div',
          { key: id, className: 'dshc-listItem' },
          h('div', { className: 'dshc-col' }, h('span', null, title),
            h('span', { className: 'dshc-caption' }, spaceDetails(sp, t))),
          h(
            'div',
            { className: 'dshc-row' },
            h('span', { 'data-cloud-space-machine': id }, h(Tag, { tone: 'outline' }, machineSize)),
            active ? h(Tag, { tone: 'outline' }, t('account.spaceActive')) : h(Button, {
              type: 'button', size: 'sm', variant: 'outline', disabled: state.busy,
              'data-cloud-space-switch': id, 'aria-label': t('account.switchSpaceNamed', { name: title }),
              onClick: () => void cloudStore.switchSpace(id),
            }, t('account.switchSpace')),
          ),
        );
      }),
    ),
  );
}

/** @param {Record<string, any> | null | undefined} dev */
function resolveDeviceRowState(dev) {
  const presence = decodeDevicePresence(dev);
  if (presence.revoked || dev?.status === 'revoked') return 'tombstone';
  if (dev?.state && dev.state !== 'active') return dev.state;
  if (!presence.online) return 'offline';
  return presence.busy ? 'busy' : 'active';
}

/** @param {{ state: Record<string, any>, cloudStore: any, t: Function }} props */
export function DevicesPanel({ state, cloudStore, t }) {
  const devices = Array.isArray(state.devices) ? state.devices : [];
  const spaceId = state.activeSpaceId || '';
  const pairing = deviceStateNameOf(state);
  const currentDevState = pairing === 'active' && !state.tunnelConnected ? 'offline' : pairing;
  const deviceReason = formatDeviceReason(t, state.deviceState?.reason);

  return h(
    'div',
    { className: 'dshc-col', 'data-cloud-section': 'devices' },
    h(
      'div',
      { className: 'dshc-rowBetween' },
      h(
        'div',
        { className: 'dshc-row' },
        h('span', { className: 'dshc-fieldLabel' }, t('account.devicesTitle')),
        h(Tag, { tone: ALERT_DEVICE_STATES.has(currentDevState) ? 'warning' : 'outline' }, formatDeviceState(t, currentDevState)),
      ),
      h(
        Button,
        {
          type: 'button',
          variant: 'ghost',
          size: 'sm',
          disabled: state.busy,
          onClick: () => void cloudStore.listDevices(spaceId ? { spaceId } : undefined),
        },
        t('account.devicesRefresh'),
      ),
    ),
    !ALERT_DEVICE_STATES.has(currentDevState) && deviceReason
      ? h('div', { className: 'dshc-caption' }, deviceReason)
      : null,
    h(DeviceStatusBanner, { state, cloudStore, t }),
    devices.length === 0
      ? h('div', { className: 'dshc-caption' }, t('account.devicesEmpty'))
      : h(
        'div',
        { className: 'dshc-list' },
        devices.map((dev, idx) => {
          const deviceId = dev?.deviceId || dev?.id || String(idx);
          const name = dev?.name || dev?.hostname || deviceId;
          const devState = resolveDeviceRowState(dev);
          return h(
            'div',
            { key: deviceId, className: 'dshc-listItem' },
            h(
              'div',
              { className: 'dshc-col' },
              h('span', null, name),
              h('span', { className: 'dshc-caption dshc-mono' }, `${deviceId} · ${formatDeviceState(t, devState)}`),
            ),
            h(
              Button,
              {
                type: 'button',
                variant: 'ghost',
                size: 'sm',
                disabled: state.busy || devState === 'tombstone' || dev?.status === 'revoked',
                onClick: () => void cloudStore.revokeDevice({ deviceId, reason: 'revoked' }),
              },
              t('account.revokeDevice'),
            ),
          );
        }),
      ),
  );
}

/** @param {Record<string, any>} grant @param {Function} t */
function grantDetails(grant, t) {
  const tier = grant.allowedTier || grant.scope;
  return t('account.grantDetails', {
    device: grant.deviceId || t('account.grantAnyDevice'),
    scope: t(tier === 'run' ? 'account.grantScopeRun' : 'account.grantScopeReadOnly'),
    expiry: grant.expiresAtMs ? new Date(grant.expiresAtMs).toLocaleString() : t('account.grantUnknownExpiry'),
  });
}

/** @param {{ state: Record<string, any>, cloudStore: any, t: Function }} props */
export function TrustAndGrantsPanel({ state, cloudStore, t }) {
  const [scope, setScope] = React.useState('read-only');
  const [workspacePath, setWorkspacePath] = React.useState('');
  const [logicalRepoKey, setLogicalRepoKey] = React.useState('');
  const [label, setLabel] = React.useState('');
  const [ttlDays, setTtlDays] = React.useState('30');
  const grants = Array.isArray(state.standingGrants) ? state.standingGrants : [];
  const trust = state.trustMode || {};
  const effectiveTrustMode = trust.effectiveMode || trust.mode || 'enforce';
  const downgradeLocked = Boolean(trust.lockedToEnforce || trust.canDowngrade === false);
  const grantsLocked = trust.canIssueStandingGrant === false || !state.activeSpaceId || !state.deviceState?.deviceId;

  const handleGrant = async () => {
    if (grantsLocked) return;
    const parsed = Number.parseInt(ttlDays, 10);
    const clampedDays = Number.isFinite(parsed) ? Math.min(30, Math.max(1, parsed)) : 30;
    const trimmedPath = workspacePath.trim();
    const trimmedRepo = logicalRepoKey.trim();
    if (!trimmedPath && !trimmedRepo) return;
    const result = await cloudStore.grantStanding({
      spaceId: state.activeSpaceId,
      deviceId: state.deviceState?.deviceId,
      scope: scope === 'run' ? 'run' : 'read-only',
      ...(trimmedPath ? { workspacePath: trimmedPath } : {}),
      ...(trimmedRepo ? { logicalRepoKey: trimmedRepo } : {}),
      ttlDays: clampedDays,
      ...(label.trim() ? { label: label.trim() } : {}),
    });
    if (!result?.ok) return;
    setWorkspacePath('');
    setLogicalRepoKey('');
    setLabel('');
  };

  return h(
    'div',
    { className: 'dshc-col', 'data-cloud-section': 'trust-grants' },
    h(
      'div',
      { className: 'dshc-rowBetween' },
      h('span', { className: 'dshc-fieldLabel' }, t('account.trustTitle')),
      h(Tag, { tone: 'outline', 'data-seal-status': trust.sealIntact === false ? 'tampered' : 'intact' },
        trust.tamperDetected || trust.sealIntact === false ? t('account.sealTampered') : t('account.sealIntact')),
    ),
    h('div', { className: 'dshc-caption' }, t('account.trustDesc')),
    downgradeLocked ? h('div', { className: 'dshc-error', 'data-trust-locked': 'true' }, formatTrustLockReason(trust.reason, t)) : null,
    h(
      'div',
      { className: 'dshc-row', role: 'group', 'aria-label': t('account.trustTitle') },
      TRUST_MODES.map((mode) => h(
        Button,
        {
          key: mode,
          type: 'button',
          variant: effectiveTrustMode === mode ? 'primary' : 'ghost',
          size: 'sm',
          'aria-pressed': effectiveTrustMode === mode,
          disabled: state.busy || (downgradeLocked && mode !== 'enforce'),
          onClick: () => void cloudStore.setTrustMode({ mode }),
        },
        t(`account.trust.${mode}`),
      )),
    ),
    h('div', { className: 'dshc-fieldLabel dshc-sectionTopGap' }, t('account.grantsTitle')),
    grants.length === 0
      ? h('div', { className: 'dshc-caption' }, t('account.grantsEmpty'))
      : h(
        'div',
        { className: 'dshc-list' },
        grants.map((grant, idx) => {
          const grantId = grant?.grantId || grant?.id || String(idx);
          const desc = grant?.label || grant?.workspacePath || grant?.logicalRepoKey || grant?.pathPrefixes?.[0] || grantId;
          return h(
            'div',
            { key: grantId, className: 'dshc-listItem' },
            h(
              'div',
              { className: 'dshc-col' },
              h('span', null, desc),
              grant.label && grant.workspacePath ? h('span', { className: 'dshc-caption' }, grant.workspacePath) : null,
              h('span', { className: 'dshc-caption' }, grantDetails(grant, t)),
              !grant.remoteGrantId ? h('span', { className: 'dshc-caption' }, t('account.grantLocal')) : null,
            ),
            h(
              Button,
              {
                type: 'button',
                variant: 'ghost',
                size: 'sm',
                disabled: state.busy,
                onClick: () => void cloudStore.revokeStanding({ grantId }),
              },
              t('account.grantRevoke'),
            ),
          );
        }),
      ),
    h(
      'div',
      { className: 'dshc-grantForm' },
      h(
        'div',
        { className: 'dshc-grantRow1' },
        h(SettingsSelect, {
          variant: 'inline',
          portal: true,
          value: scope,
          options: [
            { id: 'read-only', label: t('account.grantScopeReadOnly') },
            { id: 'run', label: t('account.grantScopeRun') },
          ],
          onChange: (next) => setScope(next),
          'aria-label': t('account.grantScope'),
        }),
        h(Input, {
          value: workspacePath,
          onChange: (e) => setWorkspacePath(e?.target ? e.target.value : String(e || '')),
          placeholder: t('account.grantPathPlaceholder'),
        }),
        h(Input, {
          value: ttlDays,
          onChange: (e) => setTtlDays(e?.target ? e.target.value : String(e || '')),
          placeholder: t('account.grantTtlPlaceholder'),
        }),
      ),
      h(
        'div',
        { className: 'dshc-grantRow2' },
        h(Input, {
          value: logicalRepoKey,
          onChange: (e) => setLogicalRepoKey(e?.target ? e.target.value : String(e || '')),
          placeholder: t('account.grantRepoPlaceholder'),
        }),
        h(Input, {
          value: label,
          onChange: (e) => setLabel(e?.target ? e.target.value : String(e || '')),
          placeholder: t('account.grantLabelPlaceholder'),
        }),
        h(
          Button,
          {
            type: 'button',
            variant: 'outline',
            size: 'sm',
            disabled: state.busy || grantsLocked || (!workspacePath.trim() && !logicalRepoKey.trim()),
            onClick: handleGrant,
          },
          t('account.grantAdd'),
        ),
      ),
    ),
  );
}
