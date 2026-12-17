/**
 * Server switching & fallback credential controls rendered inside the secondary
 * `CloudServerModal` opened from the subtle footer link on Settings → Account.
 */

import * as React from 'react';
import * as Primitives from '@deepseek-ai/dsh-client-ui-primitives';
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives';
import { extractAuthProviders } from './cloud-store.js';

const h = React.createElement;
const isComponentType = (comp) => typeof comp === 'function' || (typeof comp === 'object' && comp !== null && '$$typeof' in comp);

/**
 * Render `SegmentedControl` when provided by `ui-primitives`, with clean Button-group fallback.
 * @param {{ id: string, label: string, value: string, options: Array<{ value: string, label: string, disabled?: boolean }>, onChange: (val: string) => void }} props
 */
function SafeSegmentedControl({ id, label, value, options, onChange }) {
  const SegmentedControl = Primitives.SegmentedControl;
  if (isComponentType(SegmentedControl)) {
    return h(SegmentedControl, { id, label, value, options, onChange });
  }
  return h(
    'div',
    { className: 'dshc-row', role: 'group', 'aria-label': label },
    options.map((opt) => h(
      Button,
      {
        key: opt.value,
        type: 'button',
        variant: value === opt.value ? 'primary' : 'ghost',
        size: 'sm',
        'aria-pressed': value === opt.value,
        disabled: Boolean(opt.disabled),
        onClick: () => onChange(opt.value),
      },
      opt.label,
    )),
  );
}

/**
 * Render `SettingsFieldRow` when provided by `ui-primitives`, with clean inline fallback.
 * @param {{ label: string, hint?: any, children: any }} props
 */
function SafeFieldRow({ label, hint, children }) {
  const SettingsFieldRow = Primitives.SettingsFieldRow;
  if (isComponentType(SettingsFieldRow)) {
    return h(SettingsFieldRow, { label, className: 'dshc-modalFieldRow', ...(hint ? { hint } : {}) }, children);
  }
  return h(
    'div',
    { className: 'dshc-field' },
    h('span', { className: 'dshc-fieldLabel' }, label),
    children,
    hint || null,
  );
}

/**
 * Render third-party OAuth sign-in buttons (GitHub / Google / OIDC) when configured on a custom server.
 * @param {{ providers: Array<{ id: string, name?: string }>, busy: boolean, onSelect: (providerId: string) => void, t: Function }} props
 */
function ExternalAuthSection({ providers, busy, onSelect, t }) {
  if (!Array.isArray(providers) || providers.length === 0) return null;
  return h(
    'div',
    { className: 'dshc-col', 'data-cloud-section': 'external-auth' },
    h('div', { className: 'dshc-divider' }),
    h('div', { className: 'dshc-fieldLabel' }, t('account.externalTitle')),
    h(
      'div',
      { className: 'dshc-row' },
      providers.map((provider) => h(
        Button,
        {
          key: provider.id,
          type: 'button',
          variant: 'outline',
          size: 'sm',
          'data-auth-provider': provider.id,
          disabled: busy,
          onClick: () => onSelect(provider.id),
        },
        t('account.externalSignIn', { provider: provider.name || provider.id }),
      )),
    ),
  );
}

/** @param {any} info */
function allowsBrowserAuth(info) {
  return info?.oauth?.enabled === true || info?.authMethods?.includes('pkce');
}

function resolveServerDialogState({ state, serverMode, serverOrigin, localProviders, verifiedInfo }) {
  const trimmedOrigin = serverOrigin.trim();
  const savedOrigin = String(state.serverOrigin || '').trim();
  const serverOriginDirty = serverMode === 'self-hosted'
    && Boolean(trimmedOrigin)
    && (trimmedOrigin !== savedOrigin || state.serverMode !== 'self-hosted');
  const stateProviders = state.authProviders || [];
  const sameServer = Boolean(trimmedOrigin) && trimmedOrigin === savedOrigin;
  const showReachable = verifiedInfo?.origin === trimmedOrigin;
  const info = sameServer ? state.serverInfo : (showReachable ? verifiedInfo?.info : null);
  const authProviders = sameServer && stateProviders.length ? stateProviders : (sameServer || showReachable ? localProviders : []);
  const oauthSupported = serverMode === 'official' || allowsBrowserAuth(info);
  const showAuthActions = serverMode === 'self-hosted' && (!state.signedIn || (!sameServer && showReachable));
  return { trimmedOrigin, serverOriginDirty, authProviders, oauthSupported, showReachable, showAuthActions };
}

function ServerOriginField({
  serverMode,
  serverOrigin,
  stateServerOrigin,
  showReachable,
  verifiedInfo,
  serverOriginDirty,
  testingServer,
  trimmedOrigin,
  onOriginChange,
  onApplyServer,
  t,
}) {
  if (serverMode !== 'self-hosted') {
    return stateServerOrigin ? h('div', { className: 'dshc-caption dshc-mono' }, stateServerOrigin) : null;
  }
  return h(
    SafeFieldRow,
    {
      label: t('account.serverOrigin'),
      hint: showReachable
        ? h('div', { className: 'dshc-ok', 'data-cloud-server-status': 'reachable' }, t('account.serverReachable', { name: verifiedInfo.name }))
        : null,
    },
    h(
      'div',
      { className: 'dshc-serverOriginRow' },
      h(Input, {
        variant: 'form',
        className: 'dshc-grow',
        value: serverOrigin,
        onChange: (e) => onOriginChange(e?.target ? e.target.value : String(e || '')),
        onKeyDown: (e) => {
          if (e?.key === 'Enter' && !e.nativeEvent?.isComposing) {
            e?.preventDefault?.();
            if (serverOriginDirty && !testingServer) void onApplyServer();
          }
        },
        placeholder: t('account.serverOriginPlaceholder'),
        'aria-label': t('account.serverOrigin'),
        autoComplete: 'url',
      }),
      serverOriginDirty
        ? h(
          Button,
          {
            type: 'button',
            variant: 'outline',
            size: 'sm',
            'data-cloud-action': 'test-server',
            loading: testingServer,
            feedback: testingServer ? t('account.connectingServer') : undefined,
            disabled: testingServer || !trimmedOrigin,
            onClick: () => void onApplyServer(),
          },
          t('account.connectServer'),
        )
        : null,
    ),
  );
}

function ServerAuthSection({
  register,
  onToggleRegister,
  email,
  onEmailChange,
  secretInput,
  onSecretChange,
  displayName,
  onDisplayNameChange,
  authProviders,
  busy,
  onExternalOAuth,
  onPasswordSubmit,
  t,
}) {
  return h(
    'div',
    { className: 'dshc-col' },
    h('div', { className: 'dshc-divider' }),
    h(
      'form',
      { id: 'dshc-server-auth-form', className: 'dshc-form', onSubmit: onPasswordSubmit },
      h(
        SafeFieldRow,
        { label: t('account.serverFallbackTitle') },
        h(SafeSegmentedControl, {
          id: 'wisle-auth-mode',
          label: t('account.authTabLabel'),
          value: register ? 'register' : 'signin',
          options: [
            { value: 'signin', label: t('account.passwordTabSignIn') },
            { value: 'register', label: t('account.passwordTabRegister') },
          ],
          onChange: onToggleRegister,
        }),
      ),
      h(
        SafeFieldRow,
        { label: t('account.email') },
        h(Input, {
          variant: 'form',
          className: 'dshc-fullInput',
          type: 'email',
          value: email,
          onChange: (e) => onEmailChange(e?.target ? e.target.value : String(e || '')),
          placeholder: t('account.emailPlaceholder'),
          'aria-label': t('account.email'),
          autoComplete: 'email',
        }),
      ),
      h(
        SafeFieldRow,
        { label: t('account.password') },
        h(Input, {
          variant: 'form',
          className: 'dshc-fullInput',
          type: 'password',
          value: secretInput,
          onChange: (e) => onSecretChange(e?.target ? e.target.value : String(e || '')),
          placeholder: t('account.passwordPlaceholder'),
          'aria-label': t('account.password'),
          autoComplete: register ? 'new-password' : 'current-password',
        }),
      ),
      register
        ? h(
          SafeFieldRow,
          { label: t('account.displayName') },
          h(Input, {
            variant: 'form',
            className: 'dshc-fullInput',
            value: displayName,
            onChange: (e) => onDisplayNameChange(e?.target ? e.target.value : String(e || '')),
            placeholder: t('account.displayNamePlaceholder'),
            'aria-label': t('account.displayName'),
            autoComplete: 'nickname',
          }),
        )
        : null,
    ),
    h(ExternalAuthSection, {
      providers: authProviders,
      busy,
      onSelect: onExternalOAuth,
      t,
    }),
  );
}

function ServerDialogFooter({
  onClose,
  showAuthActions,
  oauthSupported,
  oauthDisabled,
  onOAuth,
  submittingPassword,
  submitDisabled,
  onPasswordSubmit,
  register,
  t,
}) {
  return h(
    React.Fragment,
    null,
    h(
      Button,
      { type: 'button', variant: 'ghost', size: 'sm', onClick: onClose },
      t('common.close'),
    ),
    showAuthActions && oauthSupported
      ? h(
        Button,
        {
          type: 'button',
          variant: 'outline',
          size: 'sm',
          disabled: oauthDisabled,
          onClick: onOAuth,
        },
        t('account.oauthSignIn'),
      )
      : null,
    showAuthActions
      ? h(
        Button,
        {
          type: 'submit',
          form: 'dshc-server-auth-form',
          variant: 'primary',
          size: 'sm',
          className: 'dshc-btnPrimary',
          loading: submittingPassword,
          feedback: submittingPassword ? t(register ? 'account.submittingRegister' : 'account.submittingSignIn') : undefined,
          disabled: submitDisabled,
          onClick: (e) => {
            if (!e?.currentTarget?.form) void onPasswordSubmit(e);
          },
        },
        register ? t('account.submitRegister') : t('account.submitSignIn'),
      )
      : null,
  );
}

/**
 * Server configuration and fallback self-hosted authentication modal content + footer.
 * @param {{ open: boolean, onClose: () => void, state: Record<string, any>, cloudStore: any, t: Function }} props
 */
function CloudServerDialog({ open, onClose, state, cloudStore, t }) {
  const officialAvailable = Boolean(state.officialAvailable);
  const initialMode = state.serverMode === 'official' && officialAvailable ? 'official' : 'self-hosted';
  const [serverMode, setServerMode] = React.useState(initialMode);
  const [serverOrigin, setServerOrigin] = React.useState(typeof state.serverOrigin === 'string' ? state.serverOrigin : '');
  const [localProviders, setLocalProviders] = React.useState(/** @type {Array<{ id: string, name?: string }>} */ ([]));
  const [register, setRegister] = React.useState(false);
  const [email, setEmail] = React.useState('');
  const [secretInput, setSecretInput] = React.useState('');
  const [displayName, setDisplayName] = React.useState('');
  const [testingServer, setTestingServer] = React.useState(false);
  const [submittingPassword, setSubmittingPassword] = React.useState(false);
  const [verifiedInfo, setVerifiedInfo] = React.useState(/** @type {{ origin: string, name: string, info: any } | null} */ (null));

  const editingOrigin = React.useRef(false);
  const lastExternalModeRef = React.useRef(initialMode);
  const lastExternalOriginRef = React.useRef(typeof state.serverOrigin === 'string' ? state.serverOrigin : '');

  React.useEffect(() => {
    const resolvedMode = state.serverMode === 'official' && state.officialAvailable ? 'official' : 'self-hosted';
    if (editingOrigin.current) return;
    if (resolvedMode !== lastExternalModeRef.current) {
      lastExternalModeRef.current = resolvedMode;
      setServerMode(resolvedMode);
    }
    if (!state.officialAvailable && serverMode === 'official') {
      setServerMode('self-hosted');
    }
    if (typeof state.serverOrigin === 'string' && state.serverOrigin !== lastExternalOriginRef.current) {
      lastExternalOriginRef.current = state.serverOrigin;
      setServerOrigin(state.serverOrigin);
    }
  }, [state.serverMode, state.serverOrigin, state.officialAvailable]);

  React.useEffect(() => {
    let active = true;
    const origin = verifiedInfo?.origin || (serverMode === state.serverMode ? state.serverOrigin : '');
    setLocalProviders([]);
    if (serverMode !== 'self-hosted' || !origin) return;
    const opts = { serverOrigin: origin };
    const load = async () => {
      try {
        if (typeof cloudStore?.listAuthProviders === 'function') {
          const res = await cloudStore.listAuthProviders(opts);
          if (active && Array.isArray(res?.providers)) setLocalProviders(res.providers);
          return;
        }
        const raw = await globalThis?.window?.shell?.cloud?.listAuthProviders?.(opts);
        if (active && raw) setLocalProviders(extractAuthProviders(raw));
      } catch {
        if (active) setLocalProviders([]);
      }
    };
    void load();
    return () => { active = false; };
  }, [cloudStore, serverMode, state.serverMode, state.serverOrigin, verifiedInfo?.origin]);

  const switchMode = (nextMode) => {
    if (nextMode === 'official' && !officialAvailable) return;
    editingOrigin.current = true;
    setServerMode(nextMode);
    setSecretInput('');
    setVerifiedInfo(null);
    cloudStore.clearFeedback?.();
    if (nextMode === 'official') {
      if (state.signedIn) void cloudStore.switchLinkedServer({ mode: 'official' });
      else void cloudStore.setServer({ mode: 'official' });
      onClose?.();
      return;
    }
    const trimmed = serverOrigin.trim();
    if (state.serverMode === 'official' && trimmed === String(state.serverOrigin || '').trim()) {
      setServerOrigin('');
    }
  };

  const applyServer = async () => {
    const trimmed = serverOrigin.trim();
    if (serverMode === 'self-hosted' && !trimmed) return;
    setVerifiedInfo(null);
    setTestingServer(true);
    try {
      const res = await cloudStore.setServer({
        mode: serverMode,
        ...(trimmed ? { serverOrigin: trimmed } : {}),
        verify: true,
      });
      if (res?.ok !== false) {
        const info = res?.result?.probedServerInfo || res?.result?.serverInfo;
        const serverName = info?.displayName || info?.serverName || info?.name || info?.serverId || trimmed;
        setVerifiedInfo({ origin: trimmed, name: String(serverName), info });
      }
    } finally {
      setTestingServer(false);
    }
  };

  const handleOAuth = () => {
    onClose?.();
    void cloudStore.signInOAuth({
      ...(serverMode === 'self-hosted' && serverOrigin.trim() ? { serverOrigin: serverOrigin.trim() } : {}),
    });
  };

  const handleExternalOAuth = (provider) => {
    const trimmed = serverOrigin.trim();
    const payload = {
      provider,
      ...(trimmed ? { serverOrigin: trimmed } : {}),
    };
    onClose?.();
    if (typeof cloudStore?.signInExternalOAuth === 'function') {
      void cloudStore.signInExternalOAuth(payload);
      return;
    }
    void globalThis?.window?.shell?.cloud?.signInExternalOAuth?.(payload);
  };

  const handlePasswordSubmit = async (event) => {
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    if (submittingPassword || state.busy || !email.trim() || !secretInput || !serverOrigin.trim()) return;
    setSubmittingPassword(true);
    try {
      const res = await cloudStore.signInPassword({
        email: email.trim(),
        password: secretInput,
        ...(register && displayName.trim() ? { displayName: displayName.trim() } : {}),
        register,
        ...(serverOrigin.trim() ? { serverOrigin: serverOrigin.trim() } : {}),
      });
      if (res?.ok !== false) onClose?.();
    } finally {
      setSubmittingPassword(false);
    }
  };

  const {
    trimmedOrigin,
    serverOriginDirty,
    authProviders,
    oauthSupported,
    showReachable,
    showAuthActions,
  } = resolveServerDialogState({ state, serverMode, serverOrigin, localProviders, verifiedInfo });

  const body = h(
    'div',
    { className: 'dshc-form dshc-serverModalBody', 'data-cloud-signed-out-form': 'true' },
    h('p', { className: 'dshc-modalDesc' }, t('account.serverModalDesc')),
    officialAvailable
      ? h(
        SafeFieldRow,
        { label: t('account.serverMode') },
        h(SafeSegmentedControl, {
          id: 'wisle-server-mode',
          label: t('account.serverMode'),
          value: serverMode,
          options: [
            { value: 'official', label: t('launcher.officialCloud') },
            { value: 'self-hosted', label: t('launcher.selfHosted') },
          ],
          onChange: switchMode,
        }),
      )
      : null,
    h(ServerOriginField, {
      serverMode,
      serverOrigin,
      stateServerOrigin: state.serverOrigin,
      showReachable,
      verifiedInfo,
      serverOriginDirty,
      testingServer,
      trimmedOrigin,
      onOriginChange: (nextVal) => {
        editingOrigin.current = true;
        setServerOrigin(nextVal);
        if (nextVal.trim() !== serverOrigin.trim()) setSecretInput('');
        if (verifiedInfo && verifiedInfo.origin !== nextVal.trim()) setVerifiedInfo(null);
      },
      onApplyServer: applyServer,
      t,
    }),
    showAuthActions
      ? h(ServerAuthSection, {
        register,
        onToggleRegister: (next) => {
          setRegister(next === 'register');
          cloudStore.clearFeedback?.();
        },
        email,
        onEmailChange: setEmail,
        secretInput,
        onSecretChange: setSecretInput,
        displayName,
        onDisplayNameChange: setDisplayName,
        authProviders,
        busy: Boolean(state.busy || state.signInPending),
        onExternalOAuth: handleExternalOAuth,
        onPasswordSubmit: handlePasswordSubmit,
        t,
      })
      : null,
  );

  const footer = h(ServerDialogFooter, {
    onClose,
    showAuthActions,
    oauthSupported,
    oauthDisabled: Boolean(state.busy || state.signInPending || !trimmedOrigin),
    onOAuth: handleOAuth,
    submittingPassword,
    submitDisabled: submittingPassword || state.busy || !email.trim() || !secretInput || !trimmedOrigin,
    onPasswordSubmit: handlePasswordSubmit,
    register,
    t,
  });

  const Modal = Primitives.Modal;
  if (isComponentType(Modal)) {
    return h(
      Modal,
      {
        open,
        onClose,
        title: t('account.serverModalTitle'),
        closeLabel: t('common.close'),
        className: 'dshc-serverModal',
        contentClassName: 'dshc-serverModalContent',
        footer,
      },
      body,
    );
  }
  return h(
    'div',
    {
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': t('account.serverModalTitle'),
      'data-cloud-server-modal': 'true',
      className: 'dshc-card',
    },
    h('strong', null, t('account.serverModalTitle')),
    body,
    h('div', { className: 'dshc-modalFooter', 'data-dsh-modal-footer': 'true' }, footer),
  );
}

/**
 * Secondary modal wrapper keeping server switching out of the main Account cards.
 * @param {{ open: boolean, onClose: () => void, state: Record<string, any>, cloudStore: any, t: Function }} props
 */
export function CloudServerModal({ open, onClose, state, cloudStore, t }) {
  if (!open) return null;
  return h(CloudServerDialog, { open, onClose, state, cloudStore, t });
}
