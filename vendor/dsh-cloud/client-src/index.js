/**
 * Wisle Cloud (`dsh-cloud`) browser client plugin entrypoint.
 */

import * as React from 'react';
import { NS, en, setActiveCloudLocale, zh } from './locales.js';
import { installCloudStyles } from './styles.js';
import { createCloudStore } from './cloud-store.js';
import { authContextOf, sameAuthContext } from './cloud-store-normalize.js';
import { createDeepSeekAccountStore } from './deepseek-account-store.js';
import { createRemoteHostRegistry, remoteHostRegistry } from './remote-host-registry.js';
import { bootstrapCloudMultiplexer } from './multiplexer-boot.js';
import { createCloudLauncher, createCloudNotices } from './CloudLauncher.js';
import { createCloudAccountSection } from './CloudAccountSection.js';
import { createModelSyncExtras, createCloudModelRoutingFooter } from './ModelSyncExtras.js';
import {
  CloudOutlineIcon,
  createCloudSessionController,
  createCloudSessionMenuContribution,
  createCloudSessionOverlayHost,
  createHeroTargetSelector,
  createSessionHandoffActions,
  createSessionRowBadge,
} from './HybridExecutionUi.js';
import {
  createCloudWorkspaceMenuContribution,
  createWorkspaceRowBadge,
} from './hybrid-session-controller.js';

const SHARE_STYLE_ID = 'dsh-cloud-share';
const SHARE_CSS = `
.dshc-wsBadge {
  display: inline-flex;
  align-items: center;
  width: fit-content;
  flex: 0 1 auto;
  align-self: center;
  min-width: 0;
  max-width: 112px;
  margin-left: 6px;
  padding: 1px 5px 2px;
  border-radius: 4px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  line-height: 14px;
  font-weight: 400;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  vertical-align: middle;
}
[data-slot='sidebar.workspace.row.badge'] .dshc-wsBadge {
  margin-left: 0;
}
.dshc-wsBadgeText {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dshc-peerOfflineBanner {
  position: fixed;
  left: 50%;
  bottom: 148px;
  transform: translateX(-50%);
  z-index: 60;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: min(460px, calc(100vw - 32px));
  padding: 6px 12px 7px;
  border-radius: var(--dsw-radius-md, 8px);
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-specific-menu, var(--dsw-alias-bg-layer-1));
  backdrop-filter: var(--dsw-menu-backdrop-filter);
  -webkit-backdrop-filter: var(--dsw-menu-backdrop-filter);
  box-shadow: var(--dsh-popover-shadow, 0 4px 16px rgba(0, 0, 0, 0.08));
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
  pointer-events: auto;
}
.dshc-peerOfflineText {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dshc-shareBox {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-layer-1);
}
.dshc-shareSwitch {
  position: relative;
  display: inline-flex;
  align-items: center;
  flex: none;
  width: 34px;
  height: 20px;
  padding: 2px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: 999px;
  background: var(--dsw-alias-bg-skeleton);
  cursor: pointer;
  transition: background-color 140ms ease, border-color 140ms ease;
}
.dshc-shareSwitch[aria-checked='true'] {
  border-color: var(--dsw-alias-state-business-primary);
  background: var(--dsw-alias-state-business-primary);
}
.dshc-shareSwitch:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.dshc-shareSwitch:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}
.dshc-shareSwitchThumb {
  width: 14px;
  height: 14px;
  border-radius: 999px;
  background: var(--dsw-alias-label-primary-foreground);
  transform: translateX(0);
  transition: transform 140ms ease;
}
.dshc-shareSwitch[aria-checked='true'] .dshc-shareSwitchThumb {
  transform: translateX(14px);
}
.dshc-accountDeviceRow {
  padding: 10px 12px;
}
.dshc-accountDeviceName {
  font-size: 13px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dshc-launcherShareRow {
  display: block;
  width: 100%;
  padding: 2px 0 3px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  line-height: 16px;
  text-align: left;
  cursor: pointer;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dshc-launcherShareRow:hover {
  color: var(--dsw-alias-label-primary);
}
.dshc-launcherShareRow:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}
@media (prefers-reduced-motion: reduce) {
  .dshc-shareSwitch, .dshc-shareSwitchThumb { transition: none; }
}
`;

function installCloudShareStyles() {
  if (typeof document === 'undefined' || !document.head) return () => {};
  const existing = document.querySelector(`style[data-plugin-css="${SHARE_STYLE_ID}"]`);
  if (existing) return () => {};
  const style = document.createElement('style');
  style.dataset.plugin = 'dsh-cloud';
  style.dataset.pluginCss = SHARE_STYLE_ID;
  style.textContent = SHARE_CSS;
  document.head.appendChild(style);
  return () => style.remove();
}

export const name = 'dsh-cloud';
export const inject = ['slots', 'locale'];

/**
 * Check whether a slot key already carries a spec declaration (shadow-safe registration).
 * @param {any} slots
 * @param {string} key
 * @returns {boolean}
 */
function hasSlotSpec(slots, key) {
  if (!slots) return false;
  if (typeof slots.specDynamic === 'function') return Boolean(slots.specDynamic(key));
  if (typeof slots.spec === 'function') return Boolean(slots.spec(key));
  return false;
}

function safeGetService(target, key) {
  try {
    return typeof target?.get === 'function' ? target.get(key) : null;
  } catch {
    return null;
  }
}

/** @param {unknown} id */
function isCloudVirtualSessionId(id) {
  return typeof id === 'string' && id.startsWith('cloud:');
}

/** @param {any} sessionsSvc */
function purgeCloudSessionsFromManager(sessionsSvc) {
  if (typeof sessionsSvc?.handleSessionDeleted !== 'function') return;
  try {
    const ids = sessionsSvc.list?.getSnapshot?.()?.ids;
    if (!Array.isArray(ids)) return;
    for (const sid of [...ids]) {
      if (isCloudVirtualSessionId(sid)) sessionsSvc.handleSessionDeleted(sid);
    }
  } catch {
    /* Keep account cleanup resilient if sessions service is tearing down. */
  }
}

/** @param {boolean} dispatchEventFallback */
function purgeCloudSessionsFromStorage(dispatchEventFallback) {
  if (typeof window === 'undefined') return;
  try {
    const rawTabs = window.localStorage?.getItem('dsh.desktop.sessionTabs.v1');
    if (rawTabs) {
      const parsed = JSON.parse(rawTabs);
      if (Array.isArray(parsed)) {
        const filtered = parsed.filter((id) => !isCloudVirtualSessionId(id));
        if (filtered.length !== parsed.length) {
          window.localStorage.setItem('dsh.desktop.sessionTabs.v1', JSON.stringify(filtered));
        }
      }
    }
    const rawCurrent = window.localStorage?.getItem('dsh.sessions.current');
    if (rawCurrent) {
      const parsed = JSON.parse(rawCurrent);
      if (parsed && typeof parsed === 'object' && isCloudVirtualSessionId(parsed.sessionId)) {
        window.localStorage.setItem('dsh.sessions.current', JSON.stringify({}));
      }
    }
  } catch {
    /* Ignore storage quota or sandbox denials. */
  }
  if (!dispatchEventFallback) return;
  try {
    window.dispatchEvent(new CustomEvent('dsh:sessions-purged', { detail: { prefix: 'cloud:' } }));
  } catch {
    /* Ignore environments without CustomEvent. */
  }
}

/**
 * Wire `dsh-cloud` slots, locale dictionaries, styles, dual-account stores, and multiplexer bootstrap onto Cordis client `ctx`.
 * @param {any} ctx
 */
export function apply(ctx) {
  const cloudStore = createCloudStore();
  const deepseekStore = createDeepSeekAccountStore({ ctx });
  const useCloudState = () => React.useSyncExternalStore(cloudStore.subscribe, cloudStore.getSnapshot, cloudStore.getSnapshot);
  const useDeepSeekState = () => React.useSyncExternalStore(deepseekStore.subscribe, deepseekStore.getSnapshot, deepseekStore.getSnapshot);

  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-cloud: dictionaries');
  ctx.effect(() => {
    const syncLocale = () => setActiveCloudLocale(ctx.locale?.current);
    syncLocale();
    const unsub = typeof ctx.locale?.subscribe === 'function' ? ctx.locale.subscribe(syncLocale) : null;
    return () => {
      if (typeof unsub === 'function') unsub();
      setActiveCloudLocale('zh');
    };
  }, 'dsh-cloud: active-locale');
  ctx.effect(installCloudStyles, 'dsh-cloud: styles');
  ctx.effect(installCloudShareStyles, 'dsh-cloud: share styles');

  let injectedConnection = null;
  let injectedSessions = null;
  /** @type {any} */
  let injectedUiSession = null;
  /** @type {any} */
  let injectedLayout = null;
  let injectedUiWorkspace = null;
  /** @type {any} */
  let injectedWorkspaces = null;
  const connectionListeners = new Set();
  /** @type {(() => void) | null} */
  let offConnectionState = null;
  const emitConnectionState = () => {
    for (const listener of [...connectionListeners]) {
      listener();
    }
  };
  const getSessions = () => injectedSessions || safeGetService(ctx, 'sessions');
  const getUiSession = () => injectedUiSession || safeGetService(ctx, 'uiSession');
  const getLayout = () => injectedLayout || safeGetService(ctx, 'layout');
  const getConnection = () => injectedConnection || safeGetService(ctx, 'connection');
  const bindConnectionState = (conn) => {
    if (offConnectionState) {
      offConnectionState();
      offConnectionState = null;
    }
    if (conn?.state && typeof conn.state.subscribe === 'function') {
      const unsub = conn.state.subscribe(emitConnectionState);
      offConnectionState = typeof unsub === 'function' ? unsub : null;
    }
    emitConnectionState();
  };
  const getConnectionSnapshot = () => {
    const conn = getConnection();
    return typeof conn?.state?.getSnapshot === 'function' ? conn.state.getSnapshot() : undefined;
  };
  const subscribeConnectionState = (listener) => {
    connectionListeners.add(listener);
    return () => { connectionListeners.delete(listener); };
  };
  const useConnectionState = () => React.useSyncExternalStore(
    subscribeConnectionState,
    getConnectionSnapshot,
    getConnectionSnapshot,
  );
  const reconnectConnection = () => {
    const conn = getConnection();
    if (conn && typeof conn.reconnect === 'function') {
      try {
        conn.reconnect();
      } catch {
        /* Keep launcher reconnect resilient if connection loop has not started yet. */
      }
    }
  };
  const t = ctx.locale.bind(NS);
  const getUiWorkspace = () => injectedUiWorkspace || safeGetService(ctx, 'uiWorkspace');
  const getWorkspaces = () => injectedWorkspaces || safeGetService(ctx, 'workspaces');
  const sessionController = createCloudSessionController({ cloudStore, translate: t, getSessions, getUiWorkspace, getWorkspaces });

  /**
   * Dismiss all open `cloud:*` tabs, active `uiSession`, recent views, and transient cloud UI
   * state whenever the user signs out or switches cloud accounts (BUG-D1).
   */
  const clearCloudSessionsOnAccountChange = () => {
    sessionController.resetForAccountChange?.();
    const uiWs = getUiWorkspace();
    const hasWorkspaceClear = typeof uiWs?.clearMatchingSessions === 'function';
    if (hasWorkspaceClear) {
      try {
        uiWs.clearMatchingSessions(isCloudVirtualSessionId);
      } catch {
        /* Fall through to defense-in-depth storage cleanup. */
      }
    }
    purgeCloudSessionsFromManager(getSessions());
    purgeCloudSessionsFromStorage(!hasWorkspaceClear);
  };

  const muxBridge = bootstrapCloudMultiplexer({
    cloudStore,
    connection: safeGetService(ctx, 'connection'),
    getConnection,
    refreshSessions: () => getSessions()?.refresh?.(),
    onAccountContextCleared: () => {
      clearCloudSessionsOnAccountChange();
    },
  });

  let muxBootSynced = false;
  const syncMuxOnce = () => {
    if (muxBootSynced) {
      const snap = cloudStore.getSnapshot();
      if (snap.loaded) {
        muxBridge.applyState(snap);
        return;
      }
    }
    muxBootSynced = true;
    void muxBridge.sync();
  };

  if (typeof ctx.inject === 'function') {
    ctx.inject(['connection'], (scope) => {
      scope.effect(() => {
        injectedConnection = scope.connection || safeGetService(scope, 'connection');
        bindConnectionState(injectedConnection);
        if (muxBootSynced && muxBridge.isActive()) {
          reconnectConnection();
        }
        return () => {
          injectedConnection = null;
          bindConnectionState(safeGetService(ctx, 'connection'));
        };
      }, 'dsh-cloud: connection');
    });
    ctx.inject(['sessions'], (scope) => {
      scope.effect(() => {
        injectedSessions = scope.sessions || safeGetService(scope, 'sessions');
        return () => { injectedSessions = null; };
      }, 'dsh-cloud: sessions');
    });
    ctx.inject(['uiSession'], (/** @type {any} */ scope) => {
      scope.effect(() => {
        injectedUiSession = scope.uiSession || safeGetService(scope, 'uiSession');
        return () => { injectedUiSession = null; };
      }, 'dsh-cloud: uiSession');
    });
    ctx.inject(['layout'], (/** @type {any} */ scope) => {
      scope.effect(() => {
        injectedLayout = scope.layout || safeGetService(scope, 'layout');
        return () => { injectedLayout = null; };
      }, 'dsh-cloud: layout');
    });
    ctx.inject(['uiWorkspace'], (scope) => {
      scope.effect(() => {
        injectedUiWorkspace = scope.uiWorkspace || safeGetService(scope, 'uiWorkspace');
        const snap = cloudStore.getSnapshot();
        if (snap.loaded && !snap.signedIn) {
          clearCloudSessionsOnAccountChange();
        }
        return () => { injectedUiWorkspace = null; };
      }, 'dsh-cloud: uiWorkspace');
    });
    ctx.inject(['workspaces'], (scope) => {
      scope.effect(() => {
        injectedWorkspaces = scope.workspaces || safeGetService(scope, 'workspaces');
        return () => { injectedWorkspaces = null; };
      }, 'dsh-cloud: workspaces');
    });
    ctx.inject(['accountUi'], (scope) => {
      scope.effect(() => deepseekStore.bindAccountUi(scope.accountUi || safeGetService(scope, 'accountUi')), 'dsh-cloud: accountUi');
    });
    ctx.inject(['remote', 'remote.account'], (scope) => {
      scope.effect(() => deepseekStore.bindRemoteAccount(scope.remote?.account || safeGetService(scope, 'remote.account')), 'dsh-cloud: remote.account');
    });
    ctx.inject(['theme'], (scope) => {
      scope.effect(() => deepseekStore.bindTheme(scope.theme || safeGetService(scope, 'theme')), 'dsh-cloud: theme');
    });
    ctx.inject(['contextMenus'], (scope) => {
      const contextMenus = scope.contextMenus || safeGetService(scope, 'contextMenus');
      if (!contextMenus || typeof contextMenus.register !== 'function') return;
      for (const target of ['session', 'sessionHeader']) {
        scope.effect(() => contextMenus.register(createCloudSessionMenuContribution({
          target,
          cloudStore,
          controller: sessionController,
          getSessions,
          getUiWorkspace,
          observeLocale: ctx.locale,
          t,
        })), `dsh-cloud: ${target} context menu`);
      }
      scope.effect(() => contextMenus.register(createCloudWorkspaceMenuContribution({
        cloudStore,
        getWorkspaces,
        controller: sessionController,
        observeLocale: ctx.locale,
        t,
      })), 'dsh-cloud: workspace context menu');
    });
  }

  ctx.effect(() => {
    bindConnectionState(getConnection());
    let lastAuthCtx = authContextOf(cloudStore.getSnapshot());
    const unsubAuthIsolation = cloudStore.subscribe(() => {
      const snap = cloudStore.getSnapshot();
      const nextCtx = authContextOf(snap);
      const sameAccount = sameAuthContext(lastAuthCtx, nextCtx, { checkSpace: false });
      const accountCleared = Boolean(lastAuthCtx.signedIn) && (!nextCtx.signedIn || !sameAccount);
      lastAuthCtx = nextCtx;
      if (accountCleared) {
        clearCloudSessionsOnAccountChange();
        if (muxBootSynced) {
          muxBridge.applyState(snap);
        }
      }
    });
    const stopDeepSeek = deepseekStore.start();
    void cloudStore.start().then(() => {
      const snap = cloudStore.getSnapshot();
      lastAuthCtx = authContextOf(snap);
      if (snap.loaded) {
        muxBootSynced = true;
        muxBridge.applyState(snap);
      } else {
        syncMuxOnce();
      }
    });
    return () => {
      muxBootSynced = false;
      unsubAuthIsolation();
      if (offConnectionState) {
        offConnectionState();
        offConnectionState = null;
      }
      connectionListeners.clear();
      stopDeepSeek?.();
      deepseekStore.dispose();
      muxBridge.dispose();
      cloudStore.dispose();
    };
  }, 'dsh-cloud: dual account stores and multiplexer');

  const CloudLauncher = createCloudLauncher({
    slots: ctx.slots,
    locale: ctx.locale,
    cloudStore,
    useCloudState,
    deepseekStore,
    useDeepSeekState,
    useConnectionState,
    reconnectConnection,
  });
  const CloudNotices = createCloudNotices({ cloudStore, useCloudState });
  const CloudAccountSection = createCloudAccountSection({
    cloudStore,
    useCloudState,
    deepseekStore,
    useDeepSeekState,
  });
  const ModelSyncExtras = createModelSyncExtras({ cloudStore, useCloudState });
  const CloudModelRoutingFooter = createCloudModelRoutingFooter({ cloudStore, useCloudState });
  const CloudSessionRowBadge = createSessionRowBadge({ useCloudState });
  const CloudWorkspaceRowBadge = createWorkspaceRowBadge({ useCloudState, getWorkspaces });
  const SessionTabLocation = createSessionRowBadge({ useCloudState, tab: true });
  const HeroTargetSelector = createHeroTargetSelector({
    cloudStore,
    useCloudState,
    sessionController,
    getConnection: () => injectedConnection || safeGetService(ctx, 'connection'),
    getSessions,
    getUiWorkspace,
    getWorkspaces: () => injectedWorkspaces || safeGetService(ctx, 'workspaces'),
  });
  const CloudSessionHeaderActions = createSessionHandoffActions({ cloudStore, useCloudState, sessionController, getUiWorkspace });
  const CloudSessionOverlayHost = createCloudSessionOverlayHost({
    cloudStore,
    useCloudState,
    sessionController,
    getUiWorkspace,
    getSessions,
    getUiSession,
    getLayout,
  });
  const CloudContextMenuIcon = () => React.createElement(CloudOutlineIcon, { size: 14 });

  ctx.effect(() => ctx.slots.inject('settings.launcher', () => {
    const childDeclared = hasSlotSpec(ctx.slots, 'settings.launcher.action');
    return ctx.slots.register({
      name: 'settings.launcher',
      locale: NS,
      priority: -10,
      ...(childDeclared ? {} : { children: { 'settings.launcher.action': { kind: 'list', scope: 'root' } } }),
    }, CloudLauncher);
  }), 'dsh-cloud: settings.launcher');

  ctx.effect(() => ctx.slots.inject('settings.notice', () => ctx.slots.register({
    name: 'settings.notice',
    locale: NS,
    priority: -10,
  }, CloudNotices)), 'dsh-cloud: settings.notice');

  ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'account',
    order: -10,
    priority: -10,
    label: () => t('account.nav'),
    locale: NS,
  }, CloudAccountSection)), 'dsh-cloud: settings.section(account)');

  ctx.effect(() => ctx.slots.inject('settings.models.provider-card.extras', () => ctx.slots.register({
    name: 'settings.models.provider-card.extras',
    id: 'dsh-cloud-sync',
    order: 10,
    locale: NS,
  }, ModelSyncExtras)), 'dsh-cloud: provider-card extras');

  ctx.effect(() => ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
    name: 'settings.models.footer',
    id: 'dsh-cloud-routing',
    order: 10,
    locale: NS,
  }, CloudModelRoutingFooter)), 'dsh-cloud: models footer routing');

  ctx.effect(() => ctx.slots.inject('sidebar.session.row.badge', () => ctx.slots.register({
    name: 'sidebar.session.row.badge',
    id: 'dsh-cloud-session-badge',
    order: 5,
    locale: NS,
  }, CloudSessionRowBadge)), 'dsh-cloud: sidebar session badge');

  ctx.effect(() => ctx.slots.inject('sidebar.workspace.row.badge', () => ctx.slots.register({
    name: 'sidebar.workspace.row.badge',
    id: 'dsh-cloud-workspace-badge',
    order: 5,
    locale: NS,
  }, CloudWorkspaceRowBadge)), 'dsh-cloud: sidebar workspace badge');

  ctx.effect(() => ctx.slots.inject('conversation.hero.workspace.row.badge', () => ctx.slots.register({
    name: 'conversation.hero.workspace.row.badge',
    id: 'dsh-cloud-hero-workspace-badge',
    order: 5,
    locale: NS,
  }, CloudWorkspaceRowBadge)), 'dsh-cloud: hero workspace badge');

  ctx.effect(() => ctx.slots.inject('workspace.picker.row.badge', () => ctx.slots.register({
    name: 'workspace.picker.row.badge',
    id: 'dsh-cloud-picker-workspace-badge',
    order: 5,
    locale: NS,
  }, CloudWorkspaceRowBadge)), 'dsh-cloud: picker workspace badge');

  ctx.effect(() => ctx.slots.inject('shell.titlebar.tabs.leading', () => ctx.slots.register({
    name: 'shell.titlebar.tabs.leading',
    id: 'dsh-cloud-session-location',
    order: 1000,
    locale: NS,
  }, SessionTabLocation)), 'dsh-cloud: session tab location');

  ctx.effect(() => ctx.slots.inject('conversation.composer.dock.leading', () => ctx.slots.register({
    name: 'conversation.composer.dock.leading',
    id: 'dsh-cloud-target',
    order: 10,
    locale: NS,
    residency: 'rebind',
  }, HeroTargetSelector)), 'dsh-cloud: composer dock leading target');

  ctx.effect(() => ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions',
    id: 'dsh-cloud-handoff',
    order: 20,
    locale: NS,
  }, CloudSessionHeaderActions)), 'dsh-cloud: session header handoff');

  ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'dsh-cloud-session-overlay',
    order: 20,
    locale: NS,
  }, CloudSessionOverlayHost)), 'dsh-cloud: session overlay host');

  ctx.effect(() => ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
    name: 'contextMenu.icon',
    key: 'dsh-cloud.cloud',
  }, CloudContextMenuIcon)), 'dsh-cloud: contextMenu icon');
}

export {
  NS,
  en,
  zh,
  createCloudStore,
  createDeepSeekAccountStore,
  bootstrapCloudMultiplexer,
  createCloudLauncher,
  createCloudNotices,
  createCloudAccountSection,
  createModelSyncExtras,
  createCloudModelRoutingFooter,
  createSessionRowBadge,
  createWorkspaceRowBadge,
  createHeroTargetSelector,
  createSessionHandoffActions,
  createCloudSessionController,
  createCloudSessionOverlayHost,
  createCloudSessionMenuContribution,
  createCloudWorkspaceMenuContribution,
  createRemoteHostRegistry,
  remoteHostRegistry,
};
