/**
 * Dual-account `settings.section('account', order: -10)` panel:
 * 1. Wisle Account card (sign in / register / self-hosted connection test, identity, workspaces,
 *    paired devices, and collapsed `DisclosureRow` for usage & local execution security).
 * 2. DeepSeek Account card (bridged from `deepseekStore` via `accountUi` + `remote.account`).
 * 3. Non-layout-shifting `Toast` feedback for errors and status confirmations.
 */

import * as React from 'react';
import * as Primitives from '@deepseek-ai/dsh-client-ui-primitives';
import { CloudServerModal } from './CloudAccountSignedOut.js';
import {
  DeepSeekAccountCard,
  WisleAccountCard,
  formatOriginHost,
} from './CloudAccountCards.js';
import { SafeToast } from './SafeToast.js';

const h = React.createElement;
const isComponentType = (comp) => typeof comp === 'function' || (typeof comp === 'object' && comp !== null && '$$typeof' in comp);
const NOTICE_LOCALE_KEYS = Object.freeze({
  'handoff-local-ok': 'notice.handoffLocalOk',
  'handoff-cloud-ok': 'notice.handoffCloudOk',
  'bundle-export-ok': 'notice.bundleExportOk',
  'bundle-import-ok': 'notice.bundleImportOk',
});

/**
 * Format structured store notice codes into localized UI text.
 * @param {string} notice
 * @param {Function} t
 * @returns {string}
 */
function formatCloudNotice(notice, t) {
  const key = /** @type {Record<string, string>} */ (NOTICE_LOCALE_KEYS)[notice];
  return key ? t(key) : notice;
}

const FALLBACK_DEEPSEEK_STATE = Object.freeze({
  available: false,
  signedIn: false,
  signingIn: false,
  failed: false,
  phase: null,
  attemptId: null,
  authorizeUrl: null,
  links: { usageUrl: '', topUpUrl: '' },
  profile: null,
  balance: null,
  avatar: null,
  busy: false,
  error: '',
});

/**
 * Create the `settings.section` ('account', order -10) component bound to Wisle + DeepSeek stores.
 * @param {{ cloudStore: any, useCloudState: () => Record<string, any>, deepseekStore?: any, useDeepSeekState?: () => Record<string, any> }} deps
 */
export function createCloudAccountSection({
  cloudStore,
  useCloudState,
  deepseekStore = null,
  useDeepSeekState = null,
}) {
  /** @param {{ close?: () => void, indexOnly?: boolean, t: Function }} props */
  return function CloudAccountSection({ indexOnly, t }) {
    const cloudState = useCloudState();
    const deepseekState = typeof useDeepSeekState === 'function' ? useDeepSeekState() : FALLBACK_DEEPSEEK_STATE;
    const [serverModalOpen, setServerModalOpen] = React.useState(false);

    if (indexOnly) {
      return h(
        'div',
        null,
        h('h2', null, t('account.title')),
        h('p', null, t('account.summary')),
        h('span', null, t('account.wisleTitle')),
        h('span', null, t('deepseek.title')),
        h('span', null, t('launcher.selfHosted')),
        h('span', null, t('account.linkedTitle')),
        h('span', null, t('account.billingTitle')),
        h('span', null, t('account.trustTitle')),
        h('span', null, t('account.grantsTitle')),
      );
    }

    const activeError = cloudState.error || deepseekState.error || '';
    const clearToast = () => {
      if (cloudState.error || cloudState.notice) cloudStore.clearFeedback?.();
      if (deepseekState.error) deepseekStore?.clearError?.();
    };
    const customHost = cloudState.serverMode === 'self-hosted' ? formatOriginHost(cloudState.serverOrigin || '') : '';

    const SettingsPage = Primitives.SettingsPage;
    const SettingsPageHeader = Primitives.SettingsPageHeader;

    const headerEl = isComponentType(SettingsPageHeader)
      ? h(SettingsPageHeader, { title: t('account.title'), description: t('account.summary') })
      : h(
        'div',
        { className: 'dshc-pageHeader' },
        h('h2', { className: 'dshc-pageTitle' }, t('account.title')),
        h('div', { className: 'dshc-pageSub' }, t('account.summary')),
      );

    const content = [
      headerEl,
      activeError
        ? h(SafeToast, {
          key: `err:${activeError}`,
          text: activeError,
          tone: 'error',
          holdMs: 5000,
          onDone: clearToast,
        })
        : null,
      !activeError && cloudState.notice
        ? h(SafeToast, {
          key: `notice:${cloudState.notice}`,
          text: formatCloudNotice(cloudState.notice, t),
          tone: 'success',
          holdMs: 3500,
          onDone: clearToast,
        })
        : null,
      h(WisleAccountCard, {
        key: 'wisle-card',
        state: cloudState,
        cloudStore,
        onOpenServerModal: () => setServerModalOpen(true),
        t,
      }),
      h(DeepSeekAccountCard, { key: 'deepseek-card', state: deepseekState, deepseekStore, t }),
      h(
        'div',
        { key: 'server-footer', className: 'dshc-serverFooter' },
        h(
          'button',
          {
            type: 'button',
            className: 'dshc-serverLink',
            'data-cloud-action': 'open-server-modal',
            onClick: () => setServerModalOpen(true),
          },
          customHost ? t('account.serverCurrentCustom', { host: customHost }) : t('account.serverSwitchLink'),
        ),
      ),
      h(CloudServerModal, {
        key: 'server-modal',
        open: serverModalOpen,
        onClose: () => setServerModalOpen(false),
        state: cloudState,
        cloudStore,
        t,
      }),
    ];

    if (isComponentType(SettingsPage)) {
      return h(
        'div',
        { 'data-cloud-account-section': 'true' },
        h(SettingsPage, null, ...content),
      );
    }

    return h(
      'div',
      { className: 'dshc-page', 'data-cloud-account-section': 'true' },
      ...content,
    );
  };
}
