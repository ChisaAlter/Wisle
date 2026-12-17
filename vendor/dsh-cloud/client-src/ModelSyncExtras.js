/**
 * Model card cloud-sync & 3-tier routing extension registered into
 * `settings.models.provider-card.extras` (list slot).
 *
 * Contract guarantees:
 * - "同步到云端" is OFF by default.
 * - Enabling sync requires explicit user-submitted `secret` (`api_key` or `oauth`);
 *   never silently scans env vars or `~/.claude`/`~/.codex`.
 * - Disabling sync calls `setCredentialSync({ enabled: false, revokeUpstream: false })`
 *   and updates UI notice ONLY after confirmed success from runtime.
 * - Exposes the 3-tier routing policy aligned to `credential-broker.js`
 *   (`{ tierOrder: ['personal', 'space', 'server_default'], blockServerFallback }`).
 */

import * as React from 'react';
import * as Primitives from '@deepseek-ai/dsh-client-ui-primitives';
import { Button, Input, SettingsSelect, Switch } from '@deepseek-ai/dsh-client-ui-primitives';
import { buildRoutingPolicy, routingPresetOf } from './cloud-store.js';
import { SafeToast } from './SafeToast.js';

const h = React.createElement;
const isComponentType = (comp) => typeof comp === 'function' || (typeof comp === 'object' && comp !== null && '$$typeof' in comp);

/** Compact 14px cloud outline icon. */
function CloudOutlineGlyph() {
  return h(
    'svg',
    { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
    h('path', {
      d: 'M4.75 12.25h6.5a2.75 2.75 0 0 0 .44-5.46A4 4 0 0 0 4.08 5.6 2.75 2.75 0 0 0 4.75 12.25Z',
      stroke: 'currentColor',
      strokeWidth: 1.25,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }),
  );
}

/** Compact info trigger wrapped in `Tooltip` when provided by ui-primitives. */
function SyncInfoTip({ label }) {
  const Tooltip = Primitives.Tooltip;
  const InfoIcon = Primitives.IconInfoOutline14;
  const trigger = h(
    'span',
    {
      className: 'dshc-extrasTip',
      tabIndex: 0,
      'aria-label': label,
      ...(!isComponentType(Tooltip) ? { title: label } : {}),
    },
    isComponentType(InfoIcon)
      ? h(InfoIcon, { size: 14 })
      : h(
        'svg',
        { width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('circle', { cx: 8, cy: 8, r: 6.25, stroke: 'currentColor', strokeWidth: 1.25 }),
        h('path', { d: 'M8 7.2v3.6M8 5.1h.01', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
      ),
  );
  if (isComponentType(Tooltip)) {
    return h(Tooltip, { label, portal: true, side: 'top' }, trigger);
  }
  return trigger;
}

/**
 * Derive normalized provider identifier from `ProviderCardExtrasOwnerProps.provider`.
 * @param {any} provider
 * @returns {string}
 */
function providerKeyOf(provider) {
  if (!provider || typeof provider !== 'object') return '';
  return String(provider.provider || provider.id || '');
}

/**
 * Build explicit user-entered `secret` object matching `UpsertCredentialSchema`.
 * @param {{ authKind: string, credentialInput: string, baseUrlInput: string, refreshInput: string, expiresAtInput: string }} fields
 */
function buildUserSecretPayload(fields) {
  if (fields.authKind === 'oauth') {
    const accessToken = fields.credentialInput.trim();
    const refreshToken = fields.refreshInput.trim();
    const parsedExp = Number.parseInt(fields.expiresAtInput, 10);
    if (!accessToken || !refreshToken) return null;
    const expiresAtMs = Number.isFinite(parsedExp) && parsedExp > 0 ? parsedExp : Date.now() + 3600_000;
    return { accessToken, refreshToken, expiresAtMs };
  }
  const apiKey = fields.credentialInput.trim();
  if (!apiKey) return null;
  const trimmedBase = fields.baseUrlInput.trim();
  return {
    apiKey,
    ...(trimmedBase ? { baseUrl: trimmedBase } : {}),
  };
}

/** @param {{ providerId: string, busy: boolean, onSubmit: (secret: Record<string, any>) => void, onCancel: () => void, t: Function }} props */
function SecretUploadForm({ providerId, busy, onSubmit, onCancel, t }) {
  const [authKind, setAuthKind] = React.useState('api_key');
  const [credentialInput, setCredentialInput] = React.useState('');
  const [refreshInput, setRefreshInput] = React.useState('');
  const [expiresAtInput, setExpiresAtInput] = React.useState('');
  const [baseUrlInput, setBaseUrlInput] = React.useState('');

  const secretPayload = buildUserSecretPayload({
    authKind,
    credentialInput,
    baseUrlInput,
    refreshInput,
    expiresAtInput,
  });

  return h(
    'div',
    { className: 'dshc-col', 'data-cloud-secret-form': providerId },
    h('div', { className: 'dshc-caption' }, t('modelSync.toggleDesc')),
    h(
      'div',
      { className: 'dshc-row' },
      h(SettingsSelect, {
        variant: 'inline',
        portal: true,
        value: authKind,
        options: [
          { id: 'api_key', label: t('modelSync.apiKeyOption') },
          { id: 'oauth', label: t('modelSync.oauthOption') },
        ],
        onChange: (next) => setAuthKind(next),
        'aria-label': t('modelSync.credentialType'),
      }),
    ),
    h(Input, {
      variant: 'form',
      type: 'password',
      value: credentialInput,
      onChange: (e) => setCredentialInput(e?.target ? e.target.value : String(e || '')),
      placeholder: authKind === 'oauth' ? t('modelSync.accessToken') : t('modelSync.secretPlaceholder'),
      'aria-label': authKind === 'oauth' ? t('modelSync.accessToken') : t('modelSync.secretLabel'),
    }),
    authKind === 'oauth'
      ? h(Input, {
        variant: 'form',
        type: 'password',
        value: refreshInput,
        onChange: (e) => setRefreshInput(e?.target ? e.target.value : String(e || '')),
        placeholder: t('modelSync.refreshToken'),
        'aria-label': t('modelSync.refreshToken'),
      })
      : h(Input, {
        variant: 'form',
        value: baseUrlInput,
        onChange: (e) => setBaseUrlInput(e?.target ? e.target.value : String(e || '')),
        placeholder: t('modelSync.baseUrlPlaceholder'),
        'aria-label': t('modelSync.baseUrlLabel'),
      }),
    authKind === 'oauth'
      ? h(Input, {
        variant: 'form',
        value: expiresAtInput,
        onChange: (e) => setExpiresAtInput(e?.target ? e.target.value : String(e || '')),
        placeholder: t('modelSync.expiresAtMs'),
        'aria-label': t('modelSync.expiresAtMs'),
      })
      : null,
    h(
      'div',
      { className: 'dshc-row' },
      h(
        Button,
        {
          variant: 'primary',
          size: 'sm',
          className: 'dshc-btnPrimary',
          disabled: busy || !secretPayload,
          loading: busy,
          feedback: busy ? t('modelSync.syncingStatus') : undefined,
          onClick: () => { if (secretPayload) onSubmit(secretPayload); },
        },
        t('modelSync.confirmUpload'),
      ),
      h(
        Button,
        {
          variant: 'ghost',
          size: 'sm',
          disabled: busy,
          onClick: onCancel,
        },
        t('modelSync.cancelUpload'),
      ),
    ),
  );
}

function resolveModelSyncScopeState(state, providerId, uploadTarget, selectedScope) {
  const creds = Array.isArray(state.syncedCredentials) ? state.syncedCredentials : [];
  const providerCreds = creds.filter((item) => item && item.provider === providerId && item.enabled !== false
    && (!item.status || item.status === 'active')
    && (item.scope !== 'space' || !item.spaceId || item.spaceId === state.activeSpaceId));
  const personalSynced = providerCreds.some((item) => (item.scope || 'personal') === 'personal');
  const spaceSynced = providerCreds.some((item) => item.scope === 'space');
  const hasAnySynced = personalSynced || spaceSynced;
  const fallbackScope = personalSynced ? 'personal' : (spaceSynced ? 'space' : 'personal');
  const scope = uploadTarget?.scope ?? selectedScope ?? fallbackScope;
  const matching = providerCreds.find((item) => (item.scope || 'personal') === scope) || null;
  const activeSpaceId = String(state.activeSpaceId || '').trim();
  return { hasAnySynced, scope, matching, enabled: Boolean(matching), activeSpaceId };
}

/**
 * Create `ModelSyncExtras` bound to `cloudStore`.
 * @param {{ cloudStore: any, useCloudState: () => Record<string, any> }} deps
 */
export function createModelSyncExtras({ cloudStore, useCloudState }) {
  /** @param {{ provider: any, configured?: boolean, keyConfigured?: boolean, t: Function }} props */
  return function ModelSyncExtras({ provider, t }) {
    const state = useCloudState();
    const providerId = providerKeyOf(provider);
    const [selectedScope, setSelectedScope] = React.useState(/** @type {'personal' | 'space' | null} */ (null));
    const [uploadTarget, setUploadTarget] = React.useState(/** @type {{ scope: 'personal' | 'space', spaceId: string } | null} */ (null));
    const secretPromptOpen = uploadTarget !== null;
    const [feedback, setFeedback] = React.useState(/** @type {{ seq: number, kind: 'ok' | 'error', text: string } | null} */ (null));
    const feedbackSeqRef = React.useRef(0);
    const accountKey = [state.serverOrigin, state.user?.id, providerId].join('|');
    React.useEffect(() => {
      setUploadTarget(null);
      setSelectedScope(null);
      setFeedback(null);
    }, [accountKey]);
    const pushFeedback = (kind, text) => {
      feedbackSeqRef.current += 1;
      setFeedback({ seq: feedbackSeqRef.current, kind, text });
    };

    if (!cloudStore.isAvailable() || !state.signedIn || !providerId || providerId === 'deepseek-account') {
      return null;
    }

    const { hasAnySynced, scope, matching, enabled, activeSpaceId } = resolveModelSyncScopeState(
      state,
      providerId,
      uploadTarget,
      selectedScope,
    );

    const disableSync = async () => {
      setFeedback(null);
      const targetSpaceId = scope === 'space' ? String(matching?.spaceId || activeSpaceId || '').trim() : '';
      if (scope === 'space' && !targetSpaceId && !matching?.id) {
        pushFeedback('error', t('modelSync.noActiveSpace'));
        return;
      }
      const res = await cloudStore.setCredentialSync({
        provider: providerId,
        scope,
        enabled: false,
        revokeUpstream: false,
        ...(matching?.id ? { credentialId: matching.id } : {}),
        ...(scope === 'space' && targetSpaceId ? { spaceId: targetSpaceId } : {}),
      });
      if (res && res.ok !== false) {
        setUploadTarget(null);
        pushFeedback('ok', t('modelSync.offNotice'));
      } else {
        pushFeedback('error', res?.error || t('modelSync.unsyncFailed'));
      }
    };

    const handleToggle = (nextEnabled) => {
      setFeedback(null);
      if (nextEnabled) {
        if (scope === 'space' && !activeSpaceId) {
          pushFeedback('error', t('modelSync.noActiveSpace'));
          return;
        }
        setSelectedScope(scope);
        setUploadTarget({ scope, spaceId: scope === 'space' ? activeSpaceId : '' });
        return;
      }
      void disableSync();
    };

    const submitSecretUpload = async (secret) => {
      setFeedback(null);
      const targetScope = uploadTarget?.scope || scope;
      const targetSpaceId = targetScope === 'space'
        ? String(uploadTarget ? uploadTarget.spaceId : activeSpaceId).trim()
        : '';
      if (targetScope === 'space' && !targetSpaceId) {
        pushFeedback('error', t('modelSync.noActiveSpace'));
        return;
      }
      const res = await cloudStore.setCredentialSync({
        provider: providerId,
        scope: targetScope,
        enabled: true,
        ...(targetScope === 'space' ? { spaceId: targetSpaceId } : {}),
        secret,
        revokeUpstream: false,
      });
      if (res && res.ok !== false) {
        setUploadTarget(null);
        pushFeedback('ok', t('modelSync.onNotice'));
      } else {
        pushFeedback('error', res?.error || t('modelSync.syncFailed'));
      }
    };

    return h(
      'div',
      { className: 'dshc-extras', 'data-cloud-provider-extras': providerId },
      h(
        'div',
        { className: 'dshc-extrasRow' },
        h(
          'div',
          { className: 'dshc-extrasLead' },
          h(CloudOutlineGlyph),
          h('span', null, t('modelSync.shortTitle')),
          h(SyncInfoTip, { label: t('modelSync.toggleDesc') }),
          enabled
            ? h('span', { className: 'dshc-caption' }, `· ${t('modelSync.syncedStatus')}`)
            : null,
        ),
        h(
          'div',
          { className: 'dshc-extrasControls' },
          (hasAnySynced || secretPromptOpen || selectedScope !== null)
            ? h(SettingsSelect, {
              size: 'sm',
              variant: 'inline',
              portal: true,
              value: scope,
              options: [
                { id: 'personal', label: t('modelSync.scopePersonal') },
                { id: 'space', label: t('modelSync.scopeSpace') },
              ],
              onChange: (next) => {
                if (next === 'space' && !activeSpaceId) {
                  pushFeedback('error', t('modelSync.noActiveSpace'));
                  return;
                }
                setSelectedScope(next);
                if (uploadTarget !== null) {
                  setUploadTarget({ scope: next, spaceId: next === 'space' ? activeSpaceId : '' });
                }
                setFeedback(null);
              },
              'aria-label': t('modelSync.scopeLabel'),
            })
            : null,
          h(Switch, {
            checked: enabled,
            disabled: state.busy,
            label: t('modelSync.toggleLabel'),
            onChange: handleToggle,
          }),
        ),
      ),
      feedback
        ? h(SafeToast, {
          key: `sync:${feedback.seq}:${feedback.text}`,
          text: feedback.text,
          tone: feedback.kind === 'error' ? 'error' : 'success',
          holdMs: feedback.kind === 'error' ? 5000 : 3500,
          onDone: () => setFeedback((cur) => (cur && cur.seq === feedback.seq ? null : cur)),
        })
        : null,
      secretPromptOpen
        ? h('div', { className: 'dshc-caption' }, t('modelSync.scopeHint', {
          scope: scope === 'space' ? (state.spaces?.find((/** @type {any} */ sp) => (sp.spaceId || sp.id) === uploadTarget?.spaceId)?.name || uploadTarget?.spaceId) : t('modelSync.scopePersonal'),
        })) : null,
      secretPromptOpen
        ? h(SecretUploadForm, {
          key: accountKey,
          providerId,
          busy: state.busy,
          onSubmit: (secret) => { void submitSecretUpload(secret); },
          onCancel: () => setUploadTarget(null),
          t,
        })
        : null,
    );
  };
}

/**
 * Create single global model-routing footer registered into `settings.models.footer`.
 * @param {{ cloudStore: any, useCloudState: () => Record<string, any> }} deps
 */
export function createCloudModelRoutingFooter({ cloudStore, useCloudState }) {
  /** @param {{ t: Function }} props */
  return function CloudModelRoutingFooter({ t }) {
    const state = useCloudState();
    if (!cloudStore.isAvailable() || !state.signedIn) {
      return null;
    }

    const space = state.spaces?.find((/** @type {any} */ item) => (item.id || item.spaceId) === state.activeSpaceId);
    const blocked = space?.blockServerFallback === true;
    const routingPreset = blocked || state.routingPolicy?.blockServerFallback ? 'personal-no-fallback' : 'personal-first';
    const saved = routingPresetOf(state.routingPolicy);
    const description = [t('modelSync.routingDesc'), blocked ? t('modelSync.spaceBlocked') : '',
      saved === 'space-first' || saved === 'server-first' ? t('modelSync.savedOrder') : ''].filter(Boolean).join(' ');
    const handlePolicyChange = (preset) => {
      void cloudStore.setModelRouting({
        ...(state.activeSpaceId ? { spaceId: state.activeSpaceId } : {}),
        policy: { ...state.routingPolicy, blockServerFallback: blocked || buildRoutingPolicy(preset).blockServerFallback },
      });
    };

    const selectEl = h(SettingsSelect, {
      variant: 'inline',
      portal: true,
      value: routingPreset,
      disabled: blocked || state.busy,
      options: [
        { id: 'personal-first', label: t('modelSync.policyPersonalFirst') },
        { id: 'personal-no-fallback', label: t('modelSync.policyPersonalNoFallback') },
      ],
      onChange: handlePolicyChange,
      'aria-label': t('modelSync.routingLabel'),
    });

    const SettingsGroup = Primitives.SettingsGroup;
    const SettingsRow = Primitives.SettingsRow;
    if (isComponentType(SettingsGroup) && isComponentType(SettingsRow)) {
      return h(
        'div',
        { className: 'dshc-routingCard', 'data-cloud-routing-footer': 'true' },
        h(
          SettingsGroup,
          { title: t('modelSync.routingGroupTitle') },
          h(
            SettingsRow,
            {
              title: t('modelSync.routingLabel'),
              description,
              control: selectEl,
            },
          ),
        ),
      );
    }

    return h(
      'div',
      { className: 'dshc-card dshc-routingCard', 'data-cloud-routing-footer': 'true' },
      h(
        'div',
        { className: 'dshc-rowBetween' },
        h(
          'div',
          { className: 'dshc-col' },
          h('span', { className: 'dshc-cardTitle' }, t('modelSync.routingGroupTitle')),
          h('span', { className: 'dshc-caption' }, description),
        ),
        selectEl,
      ),
    );
  };
}
