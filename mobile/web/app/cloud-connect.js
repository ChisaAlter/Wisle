// app/cloud-connect.js — Wisle-Cloud connection dock & Space switcher UI.
import {
  OFFICIAL_CLOUD_URL,
  clearCloudSession,
  loadCloudSession,
  loadCloudState,
  normalizeServerUrl,
  saveCloudSession,
  setActiveCloudSpace,
  switchActiveCloudOrigin,
} from '../cloud/cloud-store.js';
import {
  CloudGatewayError,
  fetchAuthProviders,
  fetchServerInfo,
  fetchWithCloudAuth,
  loginWithPassword,
  loginWithToken,
  logoutCloudSession,
  startExternalAuth,
} from '../cloud/cloud-client.js';
import {
  attachCloudSessionSyncBridge,
  billingCacheKey,
  connectCloudGatewaySession,
  createLinkedServersUiState,
  formatCloudUiError,
  isSameCloudSession,
  loadBillingSummaryState,
  mergeRefreshedSpacesPreservingPatched,
  resetCloudSessionUiCache,
  resetCloudSpaceUiCache,
  resolveActiveCloudSpace,
  runCloudBundleExport,
  runCloudBundleImport,
  runSpaceSandboxConfigUpdate,
  runSubscriptionRedeem,
} from '../cloud/cloud-session-ops.js';
import { runtimeMatchesCloudSession, sharedDevicesCacheKey } from '../cloud/cloud-session-state.js';
import { applyLinkedSwitchForm } from '../cloud/cloud-linked-servers.js';
import { mountLinkedServersSection } from '../cloud/cloud-linked-servers-panel.js';
import { appendSavedOriginsSwitcher } from '../cloud/cloud-target-switcher.js';
import {
  buildCloudSummaryLabels,
  downloadExportedBundleJson,
  formatBillingCents,
  openSafeExternalBrowserUrl,
  renderBillingSummarySection,
  renderBundleMigrationSection,
  renderCloudCredentialInputs,
  renderCloudServerSelector,
  renderCloudSpaceSwitcherGroup,
  renderExternalAuthProvidersBlock,
  renderSignedInCloudCardBody,
} from '../cloud/cloud-panels.js';
import { extractSubscription, renderSandboxSpecBlock } from '../cloud/cloud-subscription-panel.js';
import {
  createSharedDevicesUiState, loadCloudSharedDevicesState, renderOnlineSharedDevicesBlock, renderSettingsSharedDevicesSection,
} from '../cloud/cloud-shared-devices-panel.js';
import { extractOnlineSharedDevices, resolveAccountHubSpaceId } from '../host/peer-provenance.js';
import { buttonBusy, clearButtonBusy } from '../ui/button-busy.js?v=20261021-button-feedback';
import { setToast } from './chrome.js?v=20261117-app-split';
import { cloudDockEl } from './context.js?v=20261117-app-split';
import { descNode, ghostButton, groupNode, hairRow, primaryButton, sectionNode, valueNode } from './nodes.js?v=20261117-app-split';

/**
 * @typedef {import('../cloud/cloud-store.js').CloudSessionState} CloudSessionState
 * @typedef {import('../cloud/cloud-store.js').CloudSpaceSummary} CloudSpaceSummary
 * @typedef {import('../cloud/cloud-api.js').CloudAuthProvider} CloudAuthProvider
 * @typedef {import('../cloud/cloud-api.js').CloudBillingSummary} CloudBillingSummary
 * @typedef {{ busy?: boolean, onConnect?: (spaceId?: string) => Promise<void> | void, hasSession?: boolean }} CloudDockHandlers
 */

const form = {
  expanded: false, serverKind: 'official', serverUrl: '', authKind: 'token',
  usernameOrEmail: '', password: '', token: '', probing: false, submitting: false, refreshing: false,
  probeNote: '', error: '', initialized: false,
  /** @type {{ origin: string, items: CloudAuthProvider[], status: 'loading'|'ready'|'unsupported'|'failed' } | null} */
  providers: null,
  externalAuthUrl: '',
  /** @type {CloudBillingSummary | null} */
  billing: null,
  billingDisabled: false, billingKey: '', billingLoading: false, billingError: '', billingSeq: 0,
  redeemCode: '', redeemBusy: false, redeemMessage: '', redeemError: '', redeemSeq: 0,
  machineSizeBusy: false, machineSizeMessage: '', machineSizeError: '', machineSizeSeq: 0,
  spacesSyncSeq: 0,
  spacePatchSeqById: /** @type {Record<string, number>} */ ({}),
  patchedSpaceFieldsById: /** @type {Record<string, any>} */ ({}),
  bundleBusy: false,
  /** @type {Record<string, any> | null} */
  bundleExported: null,
  bundleImportText: '', bundleMessage: '', bundleError: '', switchLoginOpen: false,
  linkedServers: createLinkedServersUiState(),
  sharedDevices: createSharedDevicesUiState(),
};

/** @type {{ client?: any, paired?: Record<string, any>, identity?: { serverOrigin?: string, userId?: string, sessionEpoch?: number }, onRefresh?: () => void } | null} */
let activeCloudRuntime = null;
/** @type {CloudDockHandlers | null} */
let lastDockHandlers = null;
let webSessionSyncAttached = false;

function ensureWebSessionSync() {
  if (webSessionSyncAttached) return;
  webSessionSyncAttached = true;
  attachCloudSessionSyncBridge({
    form,
    getActiveRuntime: () => activeCloudRuntime,
    onDockRefresh: () => { if (lastDockHandlers && cloudDockEl) renderCloudDock(lastDockHandlers); },
  });
}

/** @param {unknown} error @param {string} fallback */
function errorMessage(error, fallback) { return formatCloudUiError(error, fallback); }
function resetCloudUiSessionCache() { resetCloudSessionUiCache(form); }
function clearActiveCloudRuntime({ close = false } = {}) {
  const prev = activeCloudRuntime;
  activeCloudRuntime = null;
  if (close && prev?.client?.close) {
    try {
      void Promise.resolve(prev.client.close()).catch(() => { /* Closing a retired cloud socket is best-effort during logout/account switch. */ });
    } catch { /* ignore */ }
  }
}

/** @param {string} [overrideSpaceId] */
function getLiveCloudState(overrideSpaceId) {
  const liveSession = loadCloudSession(localStorage);
  return {
    session: liveSession,
    spaceId: typeof overrideSpaceId === 'string' ? overrideSpaceId : (liveSession?.activeSpaceId || ''),
  };
}

function syncInitialFormFromStorage() {
  if (form.initialized) return;
  form.initialized = true;
  const saved = loadCloudState(localStorage);
  if (saved.serverMode === 'self-hosted') {
    form.serverKind = 'self-hosted';
    form.serverUrl = saved.serverOrigin;
    form.authKind = 'password';
    return;
  }
  const pageOrigin = typeof globalThis.location?.origin === 'string' ? globalThis.location.origin : '';
  const pagePath = typeof globalThis.location?.pathname === 'string' ? globalThis.location.pathname : '';
  const hostedOnCustomOrigin =
    !saved.accessToken &&
    saved.savedAt === 0 &&
    /^https?:\/\//i.test(pageOrigin) &&
    pageOrigin !== OFFICIAL_CLOUD_URL &&
    pagePath.startsWith('/mobile');
  if (hostedOnCustomOrigin) {
    form.serverKind = 'self-hosted';
    form.serverUrl = pageOrigin;
    form.authKind = 'password';
    return;
  }
  form.serverKind = 'official';
  form.serverUrl = '';
  form.authKind = 'token';
}

function effectiveServerUrl() {
  return form.serverKind === 'official' ? OFFICIAL_CLOUD_URL : form.serverUrl;
}

function providerBlock() {
  const list = form.providers;
  return renderExternalAuthProvidersBlock({
    providers: list?.items ?? [],
    loading: list?.status === 'loading',
    unsupported: list?.status === 'unsupported',
    error: list?.status === 'failed' ? '第三方登录方式加载失败，请重试。' : '',
    pendingUrl: form.externalAuthUrl,
    busy: Boolean(lastDockHandlers?.busy) || form.submitting,
    onRetry: () => { void loadAuthProviders(true); },
    onStartProvider: (provider) => { void handleExternalAuthClick(provider, lastDockHandlers ?? {}); },
  });
}

function updateProviderBlock() {
  // Replacing the login form here would dismiss the keyboard during typing.
  cloudDockEl?.querySelector('.cloud-oauth-block')?.replaceWith(providerBlock());
}

function clearServerDiscovery() {
  form.probeNote = '';
  form.error = '';
  form.externalAuthUrl = '';
  form.providers = null;
}

async function loadAuthProviders(force = false) {
  let origin;
  try { origin = normalizeServerUrl(effectiveServerUrl()); }
  catch { return; } // The address can still be incomplete.
  if (form.providers?.origin === origin && (!force || form.providers.status === 'loading')) return;
  /** @type {NonNullable<typeof form.providers>} */
  const request = { origin, status: 'loading', items: [] };
  form.providers = request;
  updateProviderBlock();
  try {
    request.items = await fetchAuthProviders(origin);
    request.status = 'ready';
  } catch (error) {
    request.status = error instanceof CloudGatewayError && [404, 501].includes(error.status) ? 'unsupported' : 'failed';
  }
  if (form.providers === request) updateProviderBlock();
}

/** Render the «Wisle 云端空间» card inside `#cloud-dock`. @param {CloudDockHandlers} [handlers] */
export function renderCloudDock(handlers = {}) {
  if (!cloudDockEl) return;
  lastDockHandlers = handlers;
  ensureWebSessionSync();
  syncInitialFormFromStorage();
  const busy = Boolean(handlers.busy) || form.submitting || form.refreshing;
  clearButtonBusy(cloudDockEl);
  cloudDockEl.replaceChildren();

  const session = loadCloudSession(localStorage);
  const card = document.createElement('div');
  card.className = 'cloud-card';

  const head = document.createElement('div');
  head.className = 'cloud-head';
  const titleWrap = document.createElement('span');
  titleWrap.className = 'cloud-head-title';
  titleWrap.textContent = 'Wisle 云端空间';
  head.append(titleWrap);
  if (session) {
    const badge = document.createElement('span');
    badge.className = 'cloud-badge';
    badge.textContent = '已登录';
    head.append(badge);
  }
  card.append(head);

  if (session && !form.switchLoginOpen) {
    renderSignedInCard(card, session, { busy, onConnect: handlers.onConnect });
  } else {
    renderSignedOutCard(card, { busy, onConnect: handlers.onConnect, hasSession: Boolean(session) });
  }

  cloudDockEl.append(card);
}

/** @param {CloudSessionState} session @param {string} selectedSpaceId @param {CloudDockHandlers} handlers */
async function refreshCloudSpacesFromSession(session, selectedSpaceId, handlers) {
  form.refreshing = true;
  form.error = '';
  renderCloudDock({ busy: true, onConnect: handlers.onConnect });
  try {
    const syncSeq = (form.spacesSyncSeq || 0) + 1;
    form.spacesSyncSeq = syncSeq;
    const patchSnapshot = { ...(form.spacePatchSeqById || {}) };
    let latestSession = session;
    const me = await fetchWithCloudAuth({
      session,
      storage: localStorage,
      getLiveSession: () => loadCloudSession(localStorage),
      onRefreshed: (next) => { latestSession = next; },
      run: (token) => loginWithToken(session.serverOrigin, token, { spaceId: selectedSpaceId }),
    });
    if (!isSameCloudSession(loadCloudSession(localStorage), session) || form.spacesSyncSeq !== syncSeq) return;
    const mergedSpaces = mergeRefreshedSpacesPreservingPatched(me.spaces, patchSnapshot, form);
    const saved = saveCloudSession({
      ...(me.user ? { user: me.user } : {}),
      spaces: mergedSpaces,
      activeSpaceId: me.activeSpace?.id || selectedSpaceId,
      accountHubSpaceId: me.accountHubSpaceId || session.accountHubSpaceId || '',
    }, localStorage);
    void loadCloudSharedDevicesState({
      uiState: form.sharedDevices, session: saved || latestSession, force: true,
      getLiveSession: () => loadCloudSession(localStorage),
      onDone: () => renderCloudDock({ busy: false, onConnect: handlers.onConnect }),
    });
    await loadBillingSummaryState({
      form,
      session: saved || latestSession,
      spaceId: me.activeSpace?.id || selectedSpaceId,
      force: true,
      getLiveState: () => getLiveCloudState(),
      onDone: () => renderCloudDock({ busy: false, onConnect: handlers.onConnect }),
    });
    setToast('云端空间已更新', { tone: 'success' });
  } catch (error) {
    form.error = errorMessage(error, '无法刷新云端空间，请重试。');
  } finally {
    form.refreshing = false;
    renderCloudDock({ busy: false, onConnect: handlers.onConnect });
  }
}

/** @param {HTMLElement} card @param {CloudSessionState} session @param {CloudDockHandlers} handlers */
function renderSignedInCard(card, session, { busy = false, onConnect }) {
  const spaces = session.spaces.length
    ? session.spaces
    : (session.activeSpaceId ? [{ id: session.activeSpaceId, name: session.activeSpaceId, role: '', kind: 'personal', ownerUserId: '', blockServerFallback: false, sandboxMachineSize: 's_1c2g' }] : []);
  const selectedSpaceId = session.activeSpaceId || resolveAccountHubSpaceId(session) || spaces[0]?.id || '';
  void loadBillingSummaryState({
    form, session, spaceId: selectedSpaceId, getLiveState: () => getLiveCloudState(), onDone: () => renderCloudDock({ onConnect }),
  });
  void loadCloudSharedDevicesState({
    uiState: form.sharedDevices, session, getLiveSession: () => loadCloudSession(localStorage), onDone: () => renderCloudDock({ onConnect }),
  });

  renderSignedInCloudCardBody({
    card,
    session,
    spaces,
    selectedSpaceId,
    billing: form.billing,
    busy,
    submitting: form.submitting,
    refreshing: form.refreshing,
    error: form.error,
    applyButtonBusy: buttonBusy,
    onSpaceSelect: (nextSpaceId) => {
      setActiveCloudSpace(nextSpaceId, localStorage);
      resetCloudSpaceUiCache(form);
      renderCloudDock({ busy, onConnect });
    },
    onConnect: (spaceId) => {
      form.error = '';
      void onConnect?.(spaceId);
    },
    onRefresh: (spaceId) => {
      void refreshCloudSpacesFromSession(session, spaceId, { onConnect });
    },
    onLogout: () => {
      void logoutCloudSession(session.serverOrigin, session.accessToken, session.refreshToken).catch(() => {
        /* Best-effort remote logout; local credentials are cleared below regardless. */
      });
      clearCloudSession(localStorage, { keepServer: true });
      resetCloudAccountCache();
      form.switchLoginOpen = false;
      form.error = '';
      form.expanded = false;
      setToast('已退出 Wisle 云端账号', { tone: 'info' });
      renderCloudDock({ busy: false, onConnect });
    },
  });
  const runtimeDevices = runtimeMatchesCloudSession(activeCloudRuntime, session) && Array.isArray(activeCloudRuntime?.paired?.devices)
    ? activeCloudRuntime.paired.devices : null;
  const cachedDevices = form.sharedDevices.key === sharedDevicesCacheKey(session) ? form.sharedDevices.devices : [];
  const liveDevices = runtimeDevices && runtimeDevices.length ? runtimeDevices : cachedDevices;
  card.append(renderOnlineSharedDevicesBlock({
    devices: liveDevices, loading: form.sharedDevices.loading, error: form.sharedDevices.error, busy,
    onConnectHub: () => { form.error = ''; void onConnect?.(resolveAccountHubSpaceId(session) || selectedSpaceId); },
  }));
  appendSavedOriginsSwitcher({
    card, activeOrigin: session.serverOrigin, activeSpaceId: selectedSpaceId, busy, storage: localStorage,
    onActivateOrigin: (item) => {
      const activated = item.serverOrigin ? switchActiveCloudOrigin(item.serverOrigin, localStorage) : null;
      if (!activated) return;
      resetCloudAccountCache();
      if (item.spaceId) setActiveCloudSpace(item.spaceId, localStorage);
      form.switchLoginOpen = false;
      form.error = '';
      renderCloudDock({ busy: false, onConnect });
      void onConnect?.(item.spaceId || activated.activeSpaceId);
    },
  });
}

/** @param {CloudDockHandlers} handlers */
async function probeConfiguredServer({ onConnect }) {
  form.probing = true;
  form.error = '';
  form.probeNote = '';
  void loadAuthProviders(true);
  renderCloudDock({ busy: true, onConnect });
  try {
    const origin = normalizeServerUrl(effectiveServerUrl());
    const info = await fetchServerInfo(origin);
    if (form.providers?.origin !== origin) return;
    const modeLabel = info?.serverMode === 'official' ? '官方云' : '自建服务器';
    /** @type {Record<string, string>} */
    const methodLabels = { password: '账号密码', token: '访问令牌', oauth: '第三方登录' };
    const methods = Array.isArray(info?.authMethods)
      ? info.authMethods.map((/** @type {string} */ m) => methodLabels[m] || m).join('、')
      : '';
    const caps = info?.capabilities;
    const sandboxNote = caps?.cloudSandbox === false ? ' · 官方云沙箱已暂停' : (caps?.paidBilling === false ? ' · 云端沙箱公测（2C/2G · 600 分钟/30 天）' : '');
    form.probeNote = `${info?.displayName || origin}（${modeLabel}）${methods ? ` · 支持 ${methods}` : ''}${sandboxNote}`;
    if (Array.isArray(info?.authMethods) && !info.authMethods.includes('password')) {
      form.authKind = 'token';
    }
  } catch (error) {
    form.error = errorMessage(error, '无法连接该 Wisle 服务器，请检查地址后重试。');
  } finally {
    form.probing = false;
    renderCloudDock({ busy: false, onConnect });
  }
}

/**
 * @param {CloudAuthProvider} provider
 * @param {CloudDockHandlers} handlers
 */
async function handleExternalAuthClick(provider, handlers) {
  const list = form.providers;
  if (!list?.items.includes(provider)) return;
  form.error = '';
  form.externalAuthUrl = '';
  try {
    const started = await startExternalAuth(list.origin, provider.id, { clientId: 'wisle-mobile-web' });
    if (form.providers !== list) return;
    const launch = openSafeExternalBrowserUrl(started.authorizeUrl);
    form.externalAuthUrl = launch.url;
    form.authKind = 'token';
    setToast(launch.opened ? `已在浏览器打开 ${provider.name} 登录` : `请点击打开 ${provider.name} 授权链接完成登录`, {
      tone: 'info',
    });
  } catch (error) {
    if (form.providers === list) form.error = errorMessage(error, `启动 ${provider.name} 登录失败，请重试。`);
  } finally {
    if (form.providers === list) renderCloudDock(handlers);
  }
}

/**
 * @param {string} origin
 * @returns {Promise<{ accessToken: string, refreshToken: string, expiresAtMs: number | null, user: any, spaces: CloudSpaceSummary[], activeSpaceId: string }>}
 */
async function resolveInitialCredentials(origin) {
  if (form.authKind !== 'password') {
    return {
      accessToken: form.token.trim(),
      refreshToken: '',
      expiresAtMs: null,
      user: null,
      spaces: [],
      activeSpaceId: '',
    };
  }
  const res = await loginWithPassword(origin, {
    usernameOrEmail: form.usernameOrEmail,
    password: form.password,
  });
  return {
    accessToken: res.accessToken,
    refreshToken: res.refreshToken || '',
    expiresAtMs: Number.isFinite(res.expiresInSec) ? Date.now() + res.expiresInSec * 1000 : null,
    user: res.user,
    spaces: res.defaultSpace ? [res.defaultSpace] : [],
    activeSpaceId: res.defaultSpace?.id || '',
  };
}

/** @param {Record<string, any> | null} info */
function extractServerCapabilities(info) {
  return info?.capabilities && typeof info.capabilities === 'object' ? info.capabilities : null;
}

/** @param {string} origin @param {Record<string, any> | null} info @param {any} initial @param {any} me */
function buildAuthenticatedSessionPatch(origin, info, initial, me) {
  const resolvedSpaces = me.spaces.length ? me.spaces : initial.spaces;
  const accountHubSpaceId = me.accountHubSpaceId || '';
  const resolvedActiveSpace = me.activeSpace?.id || initial.activeSpaceId
    || resolveAccountHubSpaceId({ accountHubSpaceId, spaces: resolvedSpaces }) || resolvedSpaces[0]?.id || '';
  return {
    serverOrigin: origin,
    serverMode: info?.serverMode === 'official' ? 'official' : 'self-hosted',
    serverDisplayName: info?.displayName || (origin === OFFICIAL_CLOUD_URL ? 'Wisle Cloud' : origin),
    serverId: info?.serverId || '',
    accessToken: initial.accessToken,
    refreshToken: initial.refreshToken,
    expiresAtMs: initial.expiresAtMs,
    user: me.user || initial.user,
    spaces: resolvedSpaces,
    activeSpaceId: resolvedActiveSpace,
    accountHubSpaceId,
    serverCapabilities: extractServerCapabilities(info),
  };
}

/** @param {string} origin @param {Record<string, any> | null} info */
async function authenticateWithServer(origin, info) {
  const authMethods = Array.isArray(info?.authMethods) ? info.authMethods : [];
  if (form.authKind === 'password' && authMethods.length > 0 && !authMethods.includes('password')) {
    form.authKind = 'token';
    throw new Error('该服务器未开启账号密码登录（官方云请改用访问令牌登录）');
  }
  const initial = await resolveInitialCredentials(origin);
  const me = await loginWithToken(origin, initial.accessToken, { spaceId: initial.activeSpaceId });
  return buildAuthenticatedSessionPatch(origin, info, initial, me);
}

/** @param {CloudDockHandlers['onConnect']} onConnect */
async function handleCloudLoginSubmit(onConnect) {
  if (form.submitting) return;
  form.submitting = true;
  form.error = '';
  renderCloudDock({ busy: true, onConnect });
  try {
    const origin = normalizeServerUrl(effectiveServerUrl());
    const info = await fetchServerInfo(origin);
    const sessionPatch = await authenticateWithServer(origin, info);
    saveCloudSession(sessionPatch, localStorage, { newSession: true });
    resetCloudAccountCache();
    form.password = '';
    form.token = '';
    form.expanded = false;
    form.switchLoginOpen = false;
    form.submitting = false;
    renderCloudDock({ busy: false, onConnect });
    await onConnect?.(sessionPatch.activeSpaceId);
  } catch (error) {
    form.submitting = false;
    form.error = errorMessage(error, '云端登录失败，请检查账号或网络后重试。');
    renderCloudDock({ busy: false, onConnect });
  }
}

/** @param {HTMLElement} card @param {CloudDockHandlers} handlers */
function renderSignedOutCard(card, { busy = false, onConnect, hasSession = false }) {
  const lead = document.createElement('div');
  lead.className = 'cloud-meta';
  lead.textContent = '官方云 · 自建服务器';
  card.append(lead);
  if (hasSession && form.switchLoginOpen) {
    card.append(ghostButton('返回当前服务器', () => { form.switchLoginOpen = false; renderCloudDock({ busy, onConnect }); }));
  }

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'ghost-btn';
  toggle.disabled = busy;
  toggle.textContent = form.expanded ? '收起云端登录' : '登录 Wisle 云端空间';
  toggle.setAttribute('aria-expanded', form.expanded ? 'true' : 'false');
  toggle.addEventListener('click', () => {
    form.expanded = !form.expanded;
    form.error = '';
    renderCloudDock({ busy, onConnect });
  });
  card.append(toggle);

  if (!form.expanded) return;

  void loadAuthProviders();

  const formWrap = document.createElement('form');
  formWrap.className = 'cloud-form';
  renderCloudServerSelector({
    formWrap,
    serverKind: form.serverKind,
    serverUrl: form.serverUrl,
    officialUrl: OFFICIAL_CLOUD_URL,
    busy,
    probing: form.probing,
    probeNote: form.probeNote,
    onServerKindChange: (kind) => {
      form.serverKind = kind;
      if (kind === 'official') form.authKind = 'token';
      clearServerDiscovery();
      renderCloudDock({ busy, onConnect });
    },
    onServerUrlInput: (val) => {
      form.serverUrl = val;
      clearServerDiscovery();
      formWrap.querySelector('.cloud-probe-note')?.remove();
      formWrap.querySelector('.cloud-login-error')?.remove();
      updateProviderBlock();
    },
    onServerUrlChange: () => { void loadAuthProviders(); },
    onProbe: () => { void probeConfiguredServer({ onConnect }); },
  });
  renderCloudCredentialInputs({
    formWrap,
    authKind: form.authKind,
    usernameOrEmail: form.usernameOrEmail,
    password: form.password,
    token: form.token,
    busy,
    onAuthKindChange: (kind) => {
      form.authKind = kind;
      form.error = '';
      renderCloudDock({ busy, onConnect });
    },
    onUsernameInput: (val) => { form.usernameOrEmail = val; },
    onPasswordInput: (val) => { form.password = val; },
    onTokenInput: (val) => { form.token = val; },
  });

  formWrap.append(providerBlock());

  if (form.error) {
    const errEl = document.createElement('p');
    errEl.className = 'cloud-error cloud-login-error';
    errEl.textContent = form.error;
    formWrap.append(errEl);
  }

  const submitBtn = document.createElement('button');
  submitBtn.type = 'submit';
  submitBtn.className = 'primary-btn';
  submitBtn.disabled = busy;
  submitBtn.textContent = '登录并进入云端空间';
  buttonBusy(submitBtn, form.submitting, { label: '登录中…' });

  formWrap.addEventListener('submit', (event) => {
    event.preventDefault();
    void handleCloudLoginSubmit(onConnect);
  });

  formWrap.append(submitBtn);
  card.append(formWrap);
}

const settingsUi = { sectionNode, groupNode, hairRow, valueNode, descNode, ghostButton, primaryButton };

/** Clear cached cloud billing/linked-server state and active runtime before signing out or switching accounts. */
export function resetCloudAccountCache() {
  clearActiveCloudRuntime({ close: true });
  resetCloudUiSessionCache();
}

/**
 * Shared cloud pane setup: binds live refresh callback, resolves session/labels, and syncs billing cache.
 * @param {Record<string, any>} state
 * @param {(() => void) | undefined} onRefresh
 * @param {{ lazyBilling?: boolean }} [opts]
 */
function prepareCloudPane(state, onRefresh, { lazyBilling = false } = {}) {
  const cloud = state.cloud;
  if (!cloud) return null;
  if (activeCloudRuntime && activeCloudRuntime.paired === cloud && onRefresh) activeCloudRuntime.onRefresh = onRefresh;
  const session = loadCloudSession(localStorage);
  const labels = buildCloudSummaryLabels(cloud, session);
  const currentSpaceId = String(cloud.spaceId || '');
  const getLiveState = () => getLiveCloudState(String(state.cloud?.spaceId || ''));
  if (session) {
    if (form.billingKey && form.billingKey !== billingCacheKey(session, currentSpaceId)) resetCloudSpaceUiCache(form);
    if (!lazyBilling || (!form.billing && !form.billingLoading && !form.billingError)) {
      void loadBillingSummaryState({ form, session, spaceId: currentSpaceId, getLiveState, onDone: () => onRefresh?.() });
    }
  }
  return { cloud, session, labels, currentSpaceId, getLiveState };
}

/** @param {Record<string, any>} state @param {() => void} [onRefresh] */
export function getCloudConnectionSummary(state, onRefresh) {
  const ctx = prepareCloudPane(state, onRefresh, { lazyBilling: true });
  if (!ctx) return { spaceLabel: '', balanceText: '', onlineSharedCount: 0, devices: [] };
  const balanceText = form.billing ? formatBillingCents(form.billing.balanceCents, form.billing.currency) : '';
  const devices = Array.isArray(ctx.cloud.devices) && ctx.cloud.devices.length ? ctx.cloud.devices : form.sharedDevices.devices;
  return { spaceLabel: ctx.labels.spaceLabel, balanceText, onlineSharedCount: extractOnlineSharedDevices(devices).length, devices };
}

/** @param {{ options: HTMLElement, state: Record<string, any>, onSwitchSpace?: (spaceId: string) => Promise<void> | void, onRefresh?: () => void }} params */
export function renderCloudSpacesPane({ options, state, onSwitchSpace, onRefresh }) {
  const ctx = prepareCloudPane(state, onRefresh);
  if (!ctx) return;
  const { cloud, session, labels, currentSpaceId, getLiveState } = ctx;
  options.append(sectionNode('当前云端空间', null, groupNode(
    hairRow('空间名称', '', valueNode(labels.spaceLabel)),
    hairRow('服务器', '', valueNode(labels.serverLabel)),
    hairRow('权限 / 状态', '', valueNode(labels.statusLabel)),
  )));
  const devices = Array.isArray(cloud.devices) && cloud.devices.length ? cloud.devices : form.sharedDevices.devices;
  renderSettingsSharedDevicesSection({ options, ui: settingsUi, devices });
  const switcherGroup = renderCloudSpaceSwitcherGroup({
    spaces: labels.spaces, activeSpaceId: cloud.spaceId, switchingTo: cloud.switchingTo, onSwitchSpace,
  });
  if (switcherGroup) options.append(sectionNode('切换云端空间', null, switcherGroup));
  if (!session) return;
  if (session.serverCapabilities?.cloudSandbox === false) {
    options.append(sectionNode(
      '云端沙箱状态',
      null,
      descNode('官方云端沙箱已暂停；账号与跨账号远程连接免费，需要沙箱请连接自建服务器。', 'cloud-info'),
    ));
    return;
  }
  const sub = extractSubscription(form.billing);
  if (sub) {
    const activeSpace = resolveActiveCloudSpace(labels.spaces, cloud);
    options.append(sectionNode(
      '算力规格',
      null,
      renderSandboxSpecBlock({
        ui: settingsUi, sub, activeSpace, busy: form.bundleBusy,
        machineSizeBusy: form.machineSizeBusy, machineSizeMessage: form.machineSizeMessage, machineSizeError: form.machineSizeError,
        onMachineSizeChange: (machineSize) => {
          void runSpaceSandboxConfigUpdate({ form, session, cloud, spaceId: currentSpaceId, machineSize, getLiveState, onRefresh, onToast: setToast });
        },
      }),
    ));
  } else if (form.billingLoading) {
    options.append(sectionNode('算力规格', null, descNode('正在加载算力规格信息…', 'row-desc')));
  }
}

/**
 * Render Settings -> 账号与账单 (account summary, balance, quota, ledger, redemption code, and compute size).
 * @param {{ options: HTMLElement, state: Record<string, any>, onRefresh?: () => void }} params
 */
export function renderCloudBillingPane({ options, state, onRefresh }) {
  const ctx = prepareCloudPane(state, onRefresh);
  if (!ctx) return;
  const { cloud, session, labels, currentSpaceId, getLiveState } = ctx;
  options.append(sectionNode(
    'Wisle 账号',
    null,
    groupNode(
      hairRow('账号', '', valueNode(labels.userLabel)),
      hairRow('服务器', '', valueNode(labels.serverLabel)),
      hairRow('当前空间', '', valueNode(labels.spaceLabel)),
      hairRow('权限 / 状态', '', valueNode(labels.statusLabel)),
    ),
  ));
  if (!session) return;
  const activeSpace = resolveActiveCloudSpace(labels.spaces, cloud);
  renderBillingSummarySection({
    options, ui: settingsUi, billing: form.billing,
    billingDisabled: form.billingDisabled || session.serverCapabilities?.billing === false,
    cloudSandboxPaused: session.serverCapabilities?.cloudSandbox === false,
    paidBilling: session.serverCapabilities?.paidBilling !== false,
    loading: form.billingLoading, error: form.billingError, busy: form.bundleBusy,
    activeSpace, currentUserId: String(session.user?.id || ''),
    redeemCode: form.redeemCode, redeemBusy: form.redeemBusy, redeemMessage: form.redeemMessage, redeemError: form.redeemError,
    onRedeemCodeInput: (next) => { form.redeemCode = next; form.redeemError = ''; form.redeemMessage = ''; },
    onRedeemSubmit: () => { void runSubscriptionRedeem({ form, session, cloud, spaceId: currentSpaceId, activeSpace, getLiveState, onRefresh, onToast: setToast }); },
    machineSizeBusy: form.machineSizeBusy, machineSizeMessage: form.machineSizeMessage, machineSizeError: form.machineSizeError,
    onMachineSizeChange: (machineSize) => { void runSpaceSandboxConfigUpdate({ form, session, cloud, spaceId: currentSpaceId, machineSize, getLiveState, onRefresh, onToast: setToast }); },
    onRefresh: () => { void loadBillingSummaryState({ form, session, spaceId: currentSpaceId, force: true, getLiveState, onDone: () => onRefresh?.() }); },
  });
}

/**
 * Render Settings -> 高级网络与迁移 for cloud mode (session backup and self-hosted servers).
 * @param {{ options: HTMLElement, state: Record<string, any>, onDisconnect?: () => void, onConnectOrigin?: (spaceId?: string) => void | Promise<void>, onRefresh?: () => void, onSessionImported?: (result: Record<string, any>) => Promise<void> | void, onConfirm?: (opts: { title: string, lead: string, label: string, run: () => void | Promise<void> }) => void }} params
 */
export function renderCloudAdvancedPane({ options, state, onDisconnect, onConnectOrigin, onRefresh, onSessionImported, onConfirm }) {
  const ctx = prepareCloudPane(state, onRefresh, { lazyBilling: true });
  if (!ctx?.session) return;
  const { session, currentSpaceId, getLiveState } = ctx;
  const sessionId = String(state.sessionId || '');
  renderBundleMigrationSection({
    options, ui: settingsUi, sessionId, spaceId: currentSpaceId, busy: form.bundleBusy,
    exportedBundle: form.bundleExported, importText: form.bundleImportText, message: form.bundleMessage, error: form.bundleError,
    onExport: () => { void runCloudBundleExport({ form, session, spaceId: currentSpaceId, sessionId, onRefresh, onDownload: downloadExportedBundleJson, onToast: setToast }); },
    onDownloadBundle: () => downloadExportedBundleJson(form.bundleExported, sessionId),
    onImportTextChange: (next) => { form.bundleImportText = next; form.bundleError = ''; },
    onImportSubmit: () => { void runCloudBundleImport({ form, session, spaceId: currentSpaceId, onRefresh, onSessionImported, onToast: setToast }); },
  });
  mountLinkedServersSection({
    options, ui: settingsUi, session, state: form.linkedServers, getLiveState, onRefresh, onToast: setToast,
    onDirectSwitch: (activated) => {
      resetCloudAccountCache();
      form.switchLoginOpen = false;
      form.error = '';
      if (typeof onConnectOrigin === 'function') void onConnectOrigin(activated.activeSpaceId || '');
      else onDisconnect?.();
    },
    onPrepareSwitch: (prep) => { applyLinkedSwitchForm(form, prep); onDisconnect?.(); },
    onConfirm,
  });
}

/** @param {{ spaceId?: string, signal?: AbortSignal, onSpaceSync?: (ack: Record<string, any>, client: any) => void, onDevicesChanged?: (change: any, client: any) => void }} [options] */
export async function openCloudPairedConnection({ spaceId = '', signal, onSpaceSync, onDevicesChanged } = {}) {
  ensureWebSessionSync();
  const res = await connectCloudGatewaySession({
    form, spaceId, signal, storage: localStorage, onSpaceSync,
    onDevicesChanged: (change, client) => {
      if (activeCloudRuntime?.client === client && Array.isArray(change?.devices)) {
        const live = loadCloudSession(localStorage);
        if (live && runtimeMatchesCloudSession(activeCloudRuntime, live)) {
          form.sharedDevices.key = sharedDevicesCacheKey(live);
          form.sharedDevices.devices = change.devices.slice();
          form.sharedDevices.loaded = true;
        }
      }
      onDevicesChanged?.(change, client);
    },
    onRefresh: () => { if (lastDockHandlers && cloudDockEl) renderCloudDock(lastDockHandlers); },
  });
  if (!res) return null;
  const liveSession = loadCloudSession(localStorage);
  if (!liveSession || !runtimeMatchesCloudSession(res.runtime, liveSession)) {
    try {
      void Promise.resolve(res.runtime?.client?.close?.()).catch(() => { /* Discard stale cloud socket after account switched mid-handshake. */ });
    } catch { /* ignore */ }
    return null;
  }
  activeCloudRuntime = res.runtime;
  if (Array.isArray(res.paired.devices) && res.paired.devices.length) {
    form.sharedDevices.key = sharedDevicesCacheKey(liveSession);
    form.sharedDevices.devices = res.paired.devices.slice();
    form.sharedDevices.loaded = true;
  }
  return res.paired;
}
