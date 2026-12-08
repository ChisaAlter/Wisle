import {
  CloudGatewayClient,
  exportCloudSessionBundle,
  fetchBillingSummary,
  fetchWithCloudAuth,
  importCloudSessionBundle,
  loginWithToken,
  redeemSubscriptionCode,
  subscribeCloudTokenRefresh,
  updateSpaceSandboxConfig,
} from './cloud-client.js';
import {
  loadCloudSession,
  mergeCloudUserSummary,
  saveCloudSession,
  setActiveCloudSpace,
  subscribeWebSessionStorageSync,
  updateStoredCloudSpace,
} from './cloud-store.js';

/**
 * @typedef {import('./cloud-store.js').CloudSessionState} CloudSessionState
 * @typedef {import('./cloud-store.js').CloudSpaceSummary} CloudSpaceSummary
 * @typedef {import('./cloud-api.js').CloudBillingSummary} CloudBillingSummary
 * @typedef {{
 *   billing: CloudBillingSummary | null,
 *   billingKey: string,
 *   billingLoading: boolean,
 *   billingError: string,
 *   billingSeq?: number,
 *   redeemCode: string,
 *   redeemBusy: boolean,
 *   redeemMessage: string,
 *   redeemError: string,
 *   redeemSeq?: number,
 *   machineSizeBusy: boolean,
 *   machineSizeMessage: string,
 *   machineSizeError: string,
 *   machineSizeSeq?: number,
 *   spacesSyncSeq?: number,
 *   accountSessionSeq?: number,
 *   spacePatchSeqById?: Record<string, number>,
 *   patchedSpaceFieldsById?: Record<string, {
 *     sandboxMachineSize: string,
 *     sandboxMachineSizeExplicit?: boolean | null,
 *     sandboxConfigAllowed?: boolean | null,
 *   }>,
 *   bundleBusy: boolean,
 *   bundleExported: Record<string, any> | null,
 *   bundleImportText: string,
 *   bundleMessage: string,
 *   bundleError: string,
 *   linkedServers?: import('./cloud-linked-servers.js').LinkedServersUiState | null,
 * }} CloudSessionUiForm
 * @typedef {() => { session: CloudSessionState | null, spaceId?: string }} CloudLiveStateGetter
 */

/**
 * @param {CloudSessionUiForm} form
 * @param {'billingSeq' | 'redeemSeq' | 'machineSizeSeq' | 'spacesSyncSeq' | 'accountSessionSeq'} field
 * @returns {number}
 */
function nextOpSeq(form, field) {
  const next = (Number(form[field]) || 0) + 1;
  form[field] = next;
  return next;
}

/**
 * Constant-time string comparison safe for browser environments.
 * @param {string} left
 * @param {string} right
 * @returns {boolean}
 */
function constantTimeStrEqual(left, right) {
  const maxLen = Math.max(left.length, right.length);
  let diff = left.length ^ right.length;
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (left.charCodeAt(i) || 0) ^ (right.charCodeAt(i) || 0);
  }
  return diff === 0;
}

/**
 * Compare two cloud sessions for account identity (stable across silent accessToken refresh).
 * Falls back to constant-time accessToken comparison when `user.id` is absent.
 * @param {CloudSessionState | null | undefined} a
 * @param {CloudSessionState | null | undefined} b
 * @returns {boolean}
 */
export function isSameCloudSession(a, b) {
  if (!a || !b) return false;
  if (String(a.serverOrigin || '') !== String(b.serverOrigin || '')) return false;
  const uidA = String(a.user?.id || '').trim();
  const uidB = String(b.user?.id || '').trim();
  if (uidA && uidB) return uidA === uidB;
  return constantTimeStrEqual(String(a.accessToken || ''), String(b.accessToken || ''));
}

/**
 * @param {CloudSessionState} expectedSession
 * @param {string} expectedSpaceId
 * @param {CloudLiveStateGetter | undefined} getLiveState
 * @returns {boolean}
 */
function isLiveTargetActive(expectedSession, expectedSpaceId, getLiveState) {
  if (!getLiveState) return true;
  const live = getLiveState();
  if (!isSameCloudSession(live?.session, expectedSession)) return false;
  if (typeof live?.spaceId === 'string') {
    return String(live.spaceId).trim() === String(expectedSpaceId || '').trim();
  }
  return true;
}

/**
 * Resolve the `spaceId` to send on `/api/v1/billing/redeem`:
 * only attach `spaceId` when the active Space is owned by the signed-in user;
 * otherwise return `''` so the server performs a personal-account redeem.
 *
 * @param {CloudSessionState | null | undefined} session
 * @param {string} spaceId
 * @param {CloudSpaceSummary | null} [activeSpace]
 * @returns {string}
 */
export function resolveOwnedRedeemSpaceId(session, spaceId, activeSpace = null) {
  const userId = String(session?.user?.id || '').trim();
  const cleanSpace = String(activeSpace?.id || spaceId || '').trim();
  if (!userId || !cleanSpace) return '';
  const target = activeSpace || session?.spaces?.find((item) => item.id === cleanSpace) || null;
  if (!target) return '';
  const ownerId = String(target.ownerUserId || '').trim();
  return ownerId && ownerId === userId ? target.id : '';
}

/**
 * @param {unknown} error
 * @param {string} fallback
 * @returns {string}
 */
export function formatCloudUiError(error, fallback) {
  if (error instanceof Error && error.message) return error.message;
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' && error.message) {
    return error.message;
  }
  return fallback;
}

/**
 * @param {CloudSessionState} session
 * @param {string} spaceId
 * @returns {string}
 */
export function billingCacheKey(session, spaceId) {
  const identity = String(session.user?.id || '').trim() || String(session.accessToken || '');
  return `${session.serverOrigin}::${identity}::${String(spaceId || '').trim()}`;
}

/**
 * @param {CloudSessionUiForm} form
 */
export function resetCloudSpaceUiCache(form) {
  nextOpSeq(form, 'billingSeq');
  nextOpSeq(form, 'redeemSeq');
  nextOpSeq(form, 'machineSizeSeq');
  form.billing = null;
  form.billingKey = '';
  form.billingLoading = false;
  form.billingError = '';
  form.redeemBusy = false;
  form.redeemMessage = '';
  form.redeemError = '';
  form.machineSizeBusy = false;
  form.machineSizeMessage = '';
  form.machineSizeError = '';
}

/** @returns {import('./cloud-linked-servers.js').LinkedServersUiState} */
export function createLinkedServersUiState() {
  return {
    key: '',
    seq: 0,
    actionSeq: 0,
    loaded: false,
    loading: false,
    busy: false,
    enabled: false,
    cached: false,
    issuer: '',
    servers: [],
    error: '',
    message: '',
    nameInput: '',
    originInput: '',
    allowAnyInput: false,
    secretResult: null,
    pendingSwitchUrl: '',
    pendingSwitchLabel: '',
  };
}

/** @param {import('./cloud-linked-servers.js').LinkedServersUiState} state */
function resetLinkedServersUiState(state) {
  if (!state || typeof state !== 'object') return;
  state.seq = (Number(state.seq) || 0) + 1;
  state.actionSeq = (Number(state.actionSeq) || 0) + 1;
  state.key = '';
  state.loaded = false;
  state.loading = false;
  state.busy = false;
  state.enabled = false;
  state.cached = false;
  state.issuer = '';
  state.servers = [];
  state.error = '';
  state.message = '';
  state.secretResult = null;
  state.pendingSwitchUrl = '';
  state.pendingSwitchLabel = '';
}

/**
 * Resolve normalized active Space metadata with synthetic fallback for minimal gateway acknowledgements.
 * @param {CloudSpaceSummary[]} spaces
 * @param {Record<string, any>} cloud
 * @returns {CloudSpaceSummary | null}
 */
export function resolveActiveCloudSpace(spaces, cloud) {
  const spaceId = String(cloud?.spaceId || '');
  const matched = spaces.find((s) => s.id === spaceId) || null;
  if (matched) return { ...matched, role: matched.role || cloud.role || 'member' };
  if (!spaceId) return null;
  return {
    id: spaceId,
    name: String(cloud?.spaceName || spaceId),
    kind: 'personal',
    role: String(cloud?.role || 'member'),
    ownerUserId: '',
    blockServerFallback: false,
    sandboxMachineSize: 's_1c2g',
  };
}

/**
 * @param {CloudSessionUiForm} form
 */
export function resetCloudSessionUiCache(form) {
  nextOpSeq(form, 'billingSeq');
  nextOpSeq(form, 'redeemSeq');
  nextOpSeq(form, 'machineSizeSeq');
  nextOpSeq(form, 'spacesSyncSeq');
  nextOpSeq(form, 'accountSessionSeq');
  form.spacePatchSeqById = {};
  form.patchedSpaceFieldsById = {};
  form.billing = null;
  form.billingKey = '';
  form.billingLoading = false;
  form.billingError = '';
  form.redeemCode = '';
  form.redeemBusy = false;
  form.redeemMessage = '';
  form.redeemError = '';
  form.machineSizeBusy = false;
  form.machineSizeMessage = '';
  form.machineSizeError = '';
  form.bundleBusy = false;
  form.bundleExported = null;
  form.bundleImportText = '';
  form.bundleMessage = '';
  form.bundleError = '';
  if (form.linkedServers) resetLinkedServersUiState(form.linkedServers);
}

/**
 * @param {{
 *   form: CloudSessionUiForm,
 *   session: CloudSessionState,
 *   spaceId: string,
 *   force?: boolean,
 *   storage?: Storage | null,
 *   fetchImpl?: typeof fetch,
 *   getLiveState?: CloudLiveStateGetter,
 *   onDone?: () => void,
 * }} params
 */
export async function loadBillingSummaryState({
  form,
  session,
  spaceId,
  force = false,
  storage = globalThis.localStorage,
  fetchImpl,
  getLiveState,
  onDone,
}) {
  const cleanSpace = String(spaceId || '').trim();
  const key = billingCacheKey(session, cleanSpace);
  if (!force && form.billingKey === key && (form.billing || form.billingLoading || form.billingError)) {
    return;
  }
  if (form.billingKey !== key) {
    form.billing = null;
    form.machineSizeMessage = '';
    form.machineSizeError = '';
  }
  const seq = nextOpSeq(form, 'billingSeq');
  form.billingKey = key;
  form.billingLoading = true;
  form.billingError = '';
  if (force) onDone?.();
  const stillActive = () =>
    form.billingSeq === seq &&
    form.billingKey === key &&
    isLiveTargetActive(session, cleanSpace, getLiveState);
  try {
    const summary = await fetchWithCloudAuth({
      session,
      storage,
      fetchImpl,
      getLiveSession: getLiveState ? () => getLiveState()?.session ?? null : undefined,
      run: (token) => fetchBillingSummary(session.serverOrigin, token, { spaceId: cleanSpace, fetchImpl }),
    });
    if (stillActive()) {
      form.billing = summary;
    }
  } catch (error) {
    if (stillActive()) {
      form.billingError = formatCloudUiError(error, '无法获取账户余额与配额');
    }
  } finally {
    if (form.billingSeq === seq && form.billingKey === key) {
      form.billingLoading = false;
      if (!getLiveState || isSameCloudSession(getLiveState()?.session, session)) {
        onDone?.();
      }
    }
  }
}

/**
 * @param {CloudSessionUiForm} form
 * @param {{ subscription?: import('./cloud-api.js').CloudSubscriptionSummary | null }} result
 * @param {boolean} updateDisplayedBilling
 * @param {(msg: string, opts: { tone: string }) => void} [onToast]
 */
function applySubscriptionRedeemSuccess(form, result, updateDisplayedBilling, onToast) {
  form.redeemCode = '';
  const planLabel = result.subscription?.planName
    || (result.subscription?.planId ? result.subscription.planId.toUpperCase() : '订阅');
  if (!updateDisplayedBilling) {
    form.redeemMessage = `兑换成功，已激活个人账户 ${planLabel}（当前共享空间配额不变）`;
    onToast?.(`订阅兑换码已激活到个人账户（${planLabel}）`, { tone: 'success' });
    return;
  }
  form.redeemMessage = `兑换成功，已激活 ${planLabel}`;
  if (form.billing && result.subscription) {
    form.billing = {
      ...form.billing,
      subscription: result.subscription,
      account: { ...form.billing.account, subscription: result.subscription },
    };
  }
  onToast?.(`订阅兑换码激活成功（${planLabel}）`, { tone: 'success' });
}

/**
 * Merge newly fetched `/api/v1/auth/me` spaces with any confirmed per-space PATCH
 * updates that completed after `patchSeqSnapshot` was captured.
 *
 * @param {CloudSpaceSummary[]} incomingSpaces
 * @param {Record<string, number> | null | undefined} patchSeqSnapshot
 * @param {CloudSessionUiForm} form
 * @returns {CloudSpaceSummary[]}
 */
export function mergeRefreshedSpacesPreservingPatched(incomingSpaces, patchSeqSnapshot, form) {
  if (!Array.isArray(incomingSpaces)) return [];
  const liveSeqs = form?.spacePatchSeqById;
  const liveFields = form?.patchedSpaceFieldsById;
  if (!liveSeqs || !liveFields) return incomingSpaces;
  return incomingSpaces.map((item) => {
    const currentSeq = Number(liveSeqs[item.id] || 0);
    const snapSeq = Number(patchSeqSnapshot?.[item.id] || 0);
    const patched = currentSeq > snapSeq ? liveFields[item.id] : null;
    if (!patched) return item;
    return {
      ...item,
      sandboxMachineSize: patched.sandboxMachineSize || item.sandboxMachineSize,
      ...(typeof patched.sandboxMachineSizeExplicit === 'boolean'
        ? { sandboxMachineSizeExplicit: patched.sandboxMachineSizeExplicit }
        : {}),
      ...(typeof patched.sandboxConfigAllowed === 'boolean'
        ? { sandboxConfigAllowed: patched.sandboxConfigAllowed }
        : {}),
    };
  });
}

/**
 * @param {{
 *   form: CloudSessionUiForm,
 *   session: CloudSessionState,
 *   cleanSpace: string,
 *   cloud?: Record<string, any> | null,
 *   storage?: Storage | null,
 *   accountSeq: number,
 *   getLiveState?: CloudLiveStateGetter,
 *   onSpacesUpdated?: (spaces: CloudSpaceSummary[]) => void,
 * }} params
 */
async function syncSpacesAfterRedeem({
  form,
  session,
  cleanSpace,
  cloud,
  storage,
  fetchImpl,
  accountSeq,
  getLiveState,
  onSpacesUpdated,
}) {
  const syncSeq = nextOpSeq(form, 'spacesSyncSeq');
  const patchSnapshot = { ...(form.spacePatchSeqById || {}) };
  try {
    const me = await fetchWithCloudAuth({
      session,
      storage,
      fetchImpl,
      getLiveSession: getLiveState ? () => getLiveState()?.session ?? null : undefined,
      run: (token) => loginWithToken(session.serverOrigin, token, { spaceId: cleanSpace, fetchImpl }),
    });
    const sameAccountNow =
      (Number(form.accountSessionSeq) || 0) === accountSeq &&
      form.spacesSyncSeq === syncSeq &&
      (!getLiveState || isSameCloudSession(getLiveState()?.session, session));
    if (!sameAccountNow || !Array.isArray(me?.spaces) || me.spaces.length === 0) return;
    const mergedSpaces = mergeRefreshedSpacesPreservingPatched(me.spaces, patchSnapshot, form);
    if (storage && loadCloudSession(storage)) {
      saveCloudSession({ ...(me.user ? { user: me.user } : {}), spaces: mergedSpaces }, storage);
    }
    if (cloud && Array.isArray(cloud.spaces)) {
      cloud.spaces = mergedSpaces;
    }
    if (cloud && me.user) {
      cloud.user = mergeCloudUserSummary(cloud.user, me.user);
    }
    onSpacesUpdated?.(mergedSpaces);
  } catch {
    /* Space refresh is best-effort after a confirmed subscription redeem. */
  }
}

/**
 * @param {{
 *   form: CloudSessionUiForm,
 *   session: CloudSessionState,
 *   cleanSpace: string,
 *   seq: number,
 *   accountSeq: number,
 *   getLiveState?: CloudLiveStateGetter,
 * }} ctx
 */
function buildRedeemGuards({ form, session, cleanSpace, seq, accountSeq, getLiveState }) {
  const sameAccount = () =>
    (Number(form.accountSessionSeq) || 0) === accountSeq &&
    (!getLiveState || isSameCloudSession(getLiveState()?.session, session));
  const stillOnTargetSpace = () =>
    form.redeemSeq === seq && isLiveTargetActive(session, cleanSpace, getLiveState);
  const currentSpaceId = () => (getLiveState ? String(getLiveState()?.spaceId ?? cleanSpace).trim() : cleanSpace);
  return { sameAccount, stillOnTargetSpace, currentSpaceId };
}

/**
 * @param {CloudSubscriptionRedeemParams} params
 */
async function performSubscriptionRedeem(params) {
  const {
    form,
    session,
    spaceId,
    activeSpace = null,
    cloud = null,
    storage = globalThis.localStorage,
    fetchImpl,
    getLiveState,
    onSpacesUpdated,
    onRefresh,
    onToast,
  } = params;
  const cleanCode = String(form.redeemCode || '').trim();
  const cleanSpace = String(spaceId || '').trim();
  const redeemSpaceId = resolveOwnedRedeemSpaceId(session, cleanSpace, activeSpace);
  const seq = nextOpSeq(form, 'redeemSeq');
  const accountSeq = Number(form.accountSessionSeq) || 0;
  form.redeemBusy = true;
  form.redeemError = '';
  form.redeemMessage = '';
  onRefresh?.();
  const { sameAccount, stillOnTargetSpace, currentSpaceId } = buildRedeemGuards({
    form, session, cleanSpace, seq, accountSeq, getLiveState,
  });
  let latestSession = session;
  try {
    const result = await fetchWithCloudAuth({
      session,
      storage,
      fetchImpl,
      getLiveSession: getLiveState ? () => getLiveState()?.session ?? null : undefined,
      onRefreshed: (next) => { latestSession = next; },
      run: (token) => redeemSubscriptionCode(session.serverOrigin, token, cleanCode, {
        spaceId: redeemSpaceId,
        fetchImpl,
      }),
    });
    if (!sameAccount()) return;
    if (stillOnTargetSpace()) {
      applySubscriptionRedeemSuccess(form, result, !cleanSpace || redeemSpaceId === cleanSpace, onToast);
    }
    await syncSpacesAfterRedeem({
      form, session: latestSession, cleanSpace: currentSpaceId(), cloud, storage, fetchImpl, accountSeq, getLiveState, onSpacesUpdated,
    });
    if (!sameAccount()) return;
    const targetBillingSpace = stillOnTargetSpace() ? cleanSpace : currentSpaceId();
    await loadBillingSummaryState({
      form,
      session: latestSession,
      spaceId: targetBillingSpace,
      force: true,
      storage,
      fetchImpl,
      getLiveState,
      onDone: onRefresh,
    });
  } catch (error) {
    if (stillOnTargetSpace()) form.redeemError = formatCloudUiError(error, '兑换订阅码失败');
  } finally {
    if (form.redeemSeq === seq) {
      form.redeemBusy = false;
      if (!getLiveState || isSameCloudSession(getLiveState()?.session, session)) onRefresh?.();
    }
  }
}

/**
 * @typedef {{
 *   form: CloudSessionUiForm,
 *   session: CloudSessionState,
 *   spaceId: string,
 *   activeSpace?: CloudSpaceSummary | null,
 *   cloud?: Record<string, any> | null,
 *   storage?: Storage | null,
 *   getLiveState?: CloudLiveStateGetter,
 *   onSpacesUpdated?: (spaces: CloudSpaceSummary[]) => void,
 *   onRefresh?: () => void,
 *   onToast?: (msg: string, opts: { tone: string }) => void,
 * }} CloudSubscriptionRedeemParams
 */

/**
 * @param {CloudSubscriptionRedeemParams} params
 */
export async function runSubscriptionRedeem(params) {
  const { form, onRefresh } = params;
  if (form.redeemBusy) return;
  if (!String(form.redeemCode || '').trim()) {
    form.redeemError = '请输入订阅兑换码';
    form.redeemMessage = '';
    onRefresh?.();
    return;
  }
  await performSubscriptionRedeem(params);
}

/**
 * Record the latest PATCHed sandbox config fields for one spaceId so an
 * older in-flight `/auth/me` snapshot cannot revert them.
 * @param {CloudSessionUiForm} form
 * @param {CloudSpaceSummary} updated
 */
function recordPatchedSpaceFields(form, updated) {
  if (!form.spacePatchSeqById) form.spacePatchSeqById = {};
  if (!form.patchedSpaceFieldsById) form.patchedSpaceFieldsById = {};
  form.spacePatchSeqById[updated.id] = Number(form.spacePatchSeqById[updated.id] || 0) + 1;
  form.patchedSpaceFieldsById[updated.id] = {
    sandboxMachineSize: updated.sandboxMachineSize,
    ...(typeof updated.sandboxMachineSizeExplicit === 'boolean'
      ? { sandboxMachineSizeExplicit: updated.sandboxMachineSizeExplicit }
      : {}),
    ...(typeof updated.sandboxConfigAllowed === 'boolean'
      ? { sandboxConfigAllowed: updated.sandboxConfigAllowed }
      : {}),
  };
}

/**
 * @param {{
 *   form: CloudSessionUiForm,
 *   session: CloudSessionState,
 *   cloud: Record<string, any>,
 *   spaceId: string,
 *   machineSize: string,
 *   storage?: Storage | null,
 *   getLiveState?: CloudLiveStateGetter,
 *   onRefresh?: () => void,
 *   onToast?: (msg: string, opts: { tone: string }) => void,
 * }} params
 */
export async function runSpaceSandboxConfigUpdate({
  form,
  session,
  cloud,
  spaceId,
  machineSize,
  storage = globalThis.localStorage,
  fetchImpl,
  getLiveState,
  onRefresh,
  onToast,
}) {
  const cleanSpace = String(spaceId || '').trim();
  if (form.machineSizeBusy || !cleanSpace) return;
  const seq = nextOpSeq(form, 'machineSizeSeq');
  form.machineSizeBusy = true;
  form.machineSizeError = '';
  form.machineSizeMessage = '';
  onRefresh?.();
  const stillActive = () =>
    form.machineSizeSeq === seq && isLiveTargetActive(session, cleanSpace, getLiveState);
  try {
    const updated = await fetchWithCloudAuth({
      session,
      storage,
      fetchImpl,
      getLiveSession: getLiveState ? () => getLiveState()?.session ?? null : undefined,
      run: (token) => updateSpaceSandboxConfig(session.serverOrigin, token, cleanSpace, machineSize, { fetchImpl }),
    });
    if (!stillActive()) return;
    recordPatchedSpaceFields(form, updated);
    updateStoredCloudSpace(updated, storage);
    if (cloud && Array.isArray(cloud.spaces)) {
      cloud.spaces = cloud.spaces.map((/** @type {CloudSpaceSummary} */ item) => (
        item.id === updated.id ? { ...item, ...updated } : item
      ));
    }
    const specLabel = updated.sandboxMachineSize === 'm_2c4g' ? '2C/4G (2x)' : '1C/2G (1x)';
    form.machineSizeMessage = `当前空间算力规格已切换为 ${specLabel}`;
    onToast?.(`算力规格已切换为 ${specLabel}`, { tone: 'success' });
  } catch (error) {
    if (stillActive()) {
      form.machineSizeError = formatCloudUiError(error, '更新云沙箱算力规格失败');
    }
  } finally {
    if (form.machineSizeSeq === seq) {
      form.machineSizeBusy = false;
      if (!getLiveState || isSameCloudSession(getLiveState()?.session, session)) {
        onRefresh?.();
      }
    }
  }
}

/**
 * @param {{
 *   form: CloudSessionUiForm,
 *   session: CloudSessionState,
 *   spaceId: string,
 *   sessionId: string,
 *   storage?: Storage | null,
 *   fetchImpl?: typeof fetch,
 *   onRefresh?: () => void,
 *   onDownload?: (exported: Record<string, any>, sessionId: string) => void,
 *   onToast?: (msg: string, opts: { tone: string }) => void,
 * }} params
 */
export async function runCloudBundleExport({
  form,
  session,
  spaceId,
  sessionId,
  storage = globalThis.localStorage,
  fetchImpl,
  onRefresh,
  onDownload,
  onToast,
}) {
  if (form.bundleBusy || !sessionId || !spaceId) return;
  form.bundleBusy = true;
  form.bundleError = '';
  form.bundleMessage = '';
  onRefresh?.();
  try {
    const exported = await fetchWithCloudAuth({
      session,
      storage,
      fetchImpl,
      run: (token) => exportCloudSessionBundle(session.serverOrigin, token, spaceId, sessionId, { fetchImpl }),
    });
    form.bundleExported = exported;
    form.bundleMessage = `已导出会话 Bundle (${exported.bundleId || sessionId})`;
    onDownload?.(exported, sessionId);
    onToast?.('已导出会话 Bundle v1', { tone: 'success' });
  } catch (error) {
    form.bundleError = formatCloudUiError(error, '导出会话 Bundle 失败');
  } finally {
    form.bundleBusy = false;
    onRefresh?.();
  }
}

/**
 * @param {{
 *   form: CloudSessionUiForm,
 *   session: CloudSessionState,
 *   spaceId: string,
 *   storage?: Storage | null,
 *   fetchImpl?: typeof fetch,
 *   onRefresh?: () => void,
 *   onSessionImported?: (result: Record<string, any>) => Promise<void> | void,
 *   onToast?: (msg: string, opts: { tone: string }) => void,
 * }} params
 */
export async function runCloudBundleImport({
  form,
  session,
  spaceId,
  storage = globalThis.localStorage,
  fetchImpl,
  onRefresh,
  onSessionImported,
  onToast,
}) {
  if (form.bundleBusy || !spaceId) return;
  let parsed;
  try {
    parsed = JSON.parse(form.bundleImportText);
  } catch {
    form.bundleError = 'Bundle JSON 格式无效，请检查后重试';
    onRefresh?.();
    return;
  }
  form.bundleBusy = true;
  form.bundleError = '';
  form.bundleMessage = '';
  onRefresh?.();
  try {
    const imported = await fetchWithCloudAuth({
      session,
      storage,
      fetchImpl,
      run: (token) => importCloudSessionBundle(session.serverOrigin, token, spaceId, parsed, { fetchImpl }),
    });
    const count = Number(imported?.importedEventCount || 0);
    form.bundleImportText = '';
    form.bundleMessage = `已导入会话 ${imported?.sessionId || ''}（共 ${count} 条事件）`;
    onToast?.('已导入会话 Bundle 到当前空间', { tone: 'success' });
    await onSessionImported?.(imported);
  } catch (error) {
    form.bundleError = formatCloudUiError(error, '导入会话 Bundle 失败');
  } finally {
    form.bundleBusy = false;
    onRefresh?.();
  }
}

/**
 * Consume server-pushed WS account/billing/device invalidation frames (`account.profile_updated`,
 * `account.subscription_updated`, `devices.updated`), updating persisted user profile and
 * invalidating stale billing/device state.
 *
 * @param {{
 *   frame: Record<string, any>,
 *   form?: CloudSessionUiForm | null,
 *   cloud?: Record<string, any> | null,
 *   storage?: Storage | null,
 *   onRefresh?: () => void,
 *   onSpaceSync?: (ack: Record<string, any>) => void,
 * }} params
 */
export function handleCloudPushFrame({
  frame,
  form = null,
  cloud = null,
  storage = globalThis.localStorage,
  onRefresh,
  onSpaceSync,
}) {
  if (!frame || typeof frame !== 'object') return;
  const type = String(frame.type || '');

  if (type === 'account.profile_updated') {
    const stored = storage ? loadCloudSession(storage) : null;
    const frameUserId = typeof frame.userId === 'string' ? frame.userId.trim() : '';
    const storedUserId = String(stored?.user?.id || cloud?.user?.id || '').trim();
    if (frameUserId && storedUserId && frameUserId !== storedUserId) return;
    const incomingUser = frame.user && typeof frame.user === 'object'
      ? {
        ...frame.user,
        ...(typeof frame.updatedAtMs === 'number' && Number.isFinite(frame.updatedAtMs) && frame.user.updatedAtMs === undefined
          ? { updatedAtMs: frame.updatedAtMs }
          : {}),
      }
      : null;
    if (!incomingUser) return;
    let nextUser = mergeCloudUserSummary(stored?.user ?? cloud?.user ?? null, incomingUser);
    if (stored && storage) {
      const saved = saveCloudSession({ user: nextUser }, storage);
      nextUser = saved.user;
    }
    if (cloud) {
      cloud.user = nextUser;
    }
    onRefresh?.();
    return;
  }

  if (type === 'account.subscription_updated') {
    if (form) {
      nextOpSeq(form, 'billingSeq');
      form.billing = null;
      form.billingKey = '';
      form.billingError = '';
      form.billingLoading = false;
    }
    onRefresh?.();
    return;
  }

  if (type === 'devices.updated') {
    if (cloud) {
      let nextBoundDeviceId = typeof cloud.boundDeviceId === 'string' ? cloud.boundDeviceId : '';
      if (typeof frame.boundDeviceId === 'string') {
        nextBoundDeviceId = frame.boundDeviceId;
      } else if (
        typeof frame.deviceId === 'string' &&
        nextBoundDeviceId &&
        nextBoundDeviceId === frame.deviceId &&
        (frame.action === 'revoked' || frame.revoked === true || frame.status === 'revoked')
      ) {
        nextBoundDeviceId = '';
      }
      cloud.boundDeviceId = nextBoundDeviceId;
      if (Array.isArray(frame.devices)) {
        cloud.devices = frame.devices;
      }
      onSpaceSync?.({
        ...(cloud.client?.helloAck || {}),
        spaceId: cloud.spaceId,
        role: cloud.role,
        runtimeState: cloud.runtimeState,
        boundDeviceId: nextBoundDeviceId,
      });
    }
    onRefresh?.();
  }
}

/**
 * Bind cross-tab same-origin `storage` sync and in-tab token-refresh propagation to
 * an active cloud runtime reference (`{ client, paired, onRefresh, onSpaceSync }`).
 *
 * @param {{
 *   form: CloudSessionUiForm,
 *   getActiveRuntime: () => { client?: any, paired?: any, onRefresh?: () => void, onSpaceSync?: (ack: any, client: any) => void } | null,
 *   onDockRefresh?: () => void,
 *   storage?: Storage | null,
 *   windowObj?: any,
 *   location?: { origin?: string } | null,
 * }} params
 * @returns {() => void}
 */
export function attachCloudSessionSyncBridge({
  form,
  getActiveRuntime,
  onDockRefresh,
  storage = globalThis.localStorage,
  windowObj = globalThis.window,
  location = globalThis.location,
}) {
  const disposeTokenSub = subscribeCloudTokenRefresh((updatedSession) => {
    const rt = getActiveRuntime();
    if (rt?.client && rt.paired?.serverOrigin === updatedSession.serverOrigin) {
      rt.client.updateTokens({
        accessToken: updatedSession.accessToken,
        refreshToken: updatedSession.refreshToken,
      });
      if (updatedSession.user && rt.paired) {
        rt.paired.user = updatedSession.user;
      }
      rt.onRefresh?.();
    }
    onDockRefresh?.();
  });

  const disposeStorageSub = subscribeWebSessionStorageSync({
    onLogout: () => {
      resetCloudSessionUiCache(form);
      const rt = getActiveRuntime();
      rt?.client?.handleExternalLogout?.('已在官网退出 Wisle 账号，请重新登录');
      rt?.onRefresh?.();
      onDockRefresh?.();
    },
    onSessionUpdated: (nextSession, info) => {
      if (info.accountChanged) resetCloudSessionUiCache(form);
      const rt = getActiveRuntime();
      if (rt?.paired && rt.paired.serverOrigin === nextSession.serverOrigin) {
        if (info.accountChanged) {
          rt.client?.handleExternalLogout?.('Wisle 账号已切换，请重新连接');
        } else {
          rt.client?.updateTokens?.({
            accessToken: nextSession.accessToken,
            refreshToken: nextSession.refreshToken,
          });
          if (nextSession.user) rt.paired.user = nextSession.user;
        }
        rt.onRefresh?.();
      }
      onDockRefresh?.();
    },
  }, { storage, windowObj, location });

  return () => {
    disposeTokenSub();
    disposeStorageSub();
  };
}

/**
 * Create and connect a `CloudGatewayClient`, wire token-refresh user profile
 * preservation and WS push-frame handlers (`account.profile_updated`,
 * `account.subscription_updated`, `devices.updated`), and return the paired record.
 *
 * @param {{
 *   form: CloudSessionUiForm,
 *   spaceId?: string,
 *   signal?: AbortSignal,
 *   storage?: Storage | null,
 *   webSocketFactory?: (url: string, protocols?: string[]) => WebSocket,
 *   fetchImpl?: typeof fetch,
 *   onSpaceSync?: (ack: Record<string, any>, client: CloudGatewayClient) => void,
 *   onRefresh?: () => void,
 * }} params
 */
export async function connectCloudGatewaySession({
  form,
  spaceId = '',
  signal,
  storage = globalThis.localStorage,
  webSocketFactory,
  fetchImpl,
  onSpaceSync,
  onRefresh,
}) {
  const session = loadCloudSession(storage);
  if (!session) throw new Error('请先登录 Wisle 云端账号');
  const targetSpaceId = spaceId || session.activeSpaceId || session.spaces[0]?.id || '';
  const spaceObj = session.spaces.find((s) => s.id === targetSpaceId) || session.spaces[0] || null;
  const spaceName = spaceObj?.name || session.serverDisplayName || 'Wisle 云端空间';
  /** @type {{ client: CloudGatewayClient, paired?: Record<string, any>, onRefresh?: () => void }} */
  const runtime = /** @type {any} */ ({});
  const onPushFrame = (/** @type {Record<string, any>} */ frame) => {
    handleCloudPushFrame({
      frame,
      form,
      cloud: runtime.paired || null,
      storage,
      onRefresh: () => {
        runtime.onRefresh?.();
        onRefresh?.();
      },
      onSpaceSync: (ack) => onSpaceSync?.(ack, runtime.client),
    });
  };
  const client = new CloudGatewayClient({
    serverUrl: session.serverOrigin,
    accessToken: session.accessToken,
    refreshToken: session.refreshToken,
    spaceId: targetSpaceId,
    spaceName,
    serverDisplayName: session.serverDisplayName,
    storage,
    ...(webSocketFactory ? { webSocketFactory } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
    onTokenRefreshed: (tokens) => {
      const expiresAtMs = typeof tokens.expiresAtMs === 'number' && Number.isFinite(tokens.expiresAtMs)
        ? tokens.expiresAtMs
        : (typeof tokens.expiresInSec === 'number' && Number.isFinite(tokens.expiresInSec)
          ? Date.now() + tokens.expiresInSec * 1000
          : undefined);
      const saved = saveCloudSession({
        accessToken: tokens.accessToken,
        ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
        ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
        ...(tokens.user !== undefined ? { user: tokens.user } : {}),
      }, storage);
      if (runtime.paired && saved.user) {
        runtime.paired.user = saved.user;
      }
    },
    onSpaceChanged: (ack) => onSpaceSync?.(ack, client),
    onProfileUpdated: onPushFrame,
    onSubscriptionUpdated: onPushFrame,
    onDevicesUpdated: onPushFrame,
  });
  runtime.client = client;
  const closeOnAbort = () => {
    void client.close().catch(() => {});
  };
  signal?.addEventListener('abort', closeOnAbort, { once: true });
  let ack = null;
  try {
    ack = await client.connect();
  } finally {
    signal?.removeEventListener('abort', closeOnAbort);
  }
  if (signal?.aborted) {
    await client.close();
    return null;
  }
  const latest = loadCloudSession(storage) || session;
  const resolvedSpaceId = ack?.spaceId || targetSpaceId;
  if (resolvedSpaceId) setActiveCloudSpace(resolvedSpaceId, storage);
  const matched = latest.spaces.find((s) => s.id === resolvedSpaceId) || latest.spaces[0] || null;
  const resolvedName = matched?.name || spaceName;
  const paired = {
    client,
    serverId: `cloud:${latest.serverId || latest.serverOrigin}:${resolvedSpaceId || 'default'}`,
    spaceId: resolvedSpaceId,
    spaceName: resolvedName,
    computerName: resolvedName,
    serverOrigin: latest.serverOrigin,
    serverDisplayName: latest.serverDisplayName || latest.serverOrigin,
    user: latest.user,
    spaces: latest.spaces,
    role: ack?.role || matched?.role || 'member',
    runtimeState: ack?.runtimeState || 'running',
    boundDeviceId: ack?.boundDeviceId || '',
    transportMode: 'cloud',
    getTransportMode: () => 'cloud',
    refreshComputerName: () => resolvedName,
    getAuthError: () => client.getAuthError(),
  };
  runtime.paired = paired;
  return { paired, runtime };
}
