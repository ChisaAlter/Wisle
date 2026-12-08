import {
  exportCloudSessionBundle,
  fetchBillingSummary,
  fetchWithCloudAuth,
  importCloudSessionBundle,
  loginWithToken,
  redeemSubscriptionCode,
  updateSpaceSandboxConfig,
} from './cloud-client.js';
import {
  loadCloudSession,
  mergeCloudUserSummary,
  saveCloudSession,
  updateStoredCloudSpace,
} from './cloud-store.js';
import { constantTimeEqual } from './cloud-secret.js';
export {
  attachCloudSessionSyncBridge,
  connectCloudGatewaySession,
  handleCloudPushFrame,
} from './cloud-session-sync.js';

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
export function nextOpSeq(form, field) {
  const next = (Number(form[field]) || 0) + 1;
  form[field] = next;
  return next;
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
  return constantTimeEqual(String(a.accessToken || ''), String(b.accessToken || ''));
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
    key: '', seq: 0, actionSeq: 0, loaded: false, loading: false, busy: false,
    enabled: false, cached: false, issuer: '', servers: [], error: '', message: '',
    nameInput: '', originInput: '', allowAnyInput: false, secretResult: null,
    pendingSwitchUrl: '', pendingSwitchLabel: '',
  };
}

/** @param {import('./cloud-linked-servers.js').LinkedServersUiState} state */
function resetLinkedServersUiState(state) {
  if (!state || typeof state !== 'object') return;
  state.seq = (Number(state.seq) || 0) + 1;
  state.actionSeq = (Number(state.actionSeq) || 0) + 1;
  Object.assign(state, {
    key: '', loaded: false, loading: false, busy: false, enabled: false, cached: false,
    issuer: '', servers: [], error: '', message: '', secretResult: null,
    pendingSwitchUrl: '', pendingSwitchLabel: '',
  });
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
  Object.assign(form, {
    spacePatchSeqById: {}, patchedSpaceFieldsById: {},
    billing: null, billingKey: '', billingLoading: false, billingError: '',
    redeemCode: '', redeemBusy: false, redeemMessage: '', redeemError: '',
    machineSizeBusy: false, machineSizeMessage: '', machineSizeError: '',
    bundleBusy: false, bundleExported: null, bundleImportText: '', bundleMessage: '', bundleError: '',
  });
  if (form.linkedServers) resetLinkedServersUiState(form.linkedServers);
}

/**
 * @param {{
 *   form: CloudSessionUiForm,
 *   seq: number,
 *   key: string,
 *   session: CloudSessionState,
 *   getLiveState?: CloudLiveStateGetter,
 *   onDone?: () => void,
 * }} ctx
 */
function finishBillingSummaryLoad({ form, seq, key, session, getLiveState, onDone }) {
  if (form.billingSeq !== seq || form.billingKey !== key) return;
  form.billingLoading = false;
  if (!getLiveState || isSameCloudSession(getLiveState()?.session, session)) {
    onDone?.();
  }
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
    if (stillActive()) form.billing = summary;
  } catch (error) {
    if (stillActive()) form.billingError = formatCloudUiError(error, '无法获取账户余额与配额');
  } finally {
    finishBillingSummaryLoad({ form, seq, key, session, getLiveState, onDone });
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
 *   cloud?: Record<string, any> | null,
 *   storage?: Storage | null,
 *   accountSeq: number,
 *   syncSeq: number,
 *   patchSnapshot: Record<string, number>,
 *   me: { spaces?: CloudSpaceSummary[], user?: any } | null | undefined,
 *   getLiveState?: CloudLiveStateGetter,
 *   onSpacesUpdated?: (spaces: CloudSpaceSummary[]) => void,
 * }} ctx
 */
function commitSyncedSpaces({
  form,
  session,
  cloud,
  storage,
  accountSeq,
  syncSeq,
  patchSnapshot,
  me,
  getLiveState,
  onSpacesUpdated,
}) {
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
}

/**
 * @param {{
 *   form: CloudSessionUiForm,
 *   session: CloudSessionState,
 *   cleanSpace: string,
 *   cloud?: Record<string, any> | null,
 *   storage?: Storage | null,
 *   fetchImpl?: typeof fetch,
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
    commitSyncedSpaces({
      form, session, cloud, storage, accountSeq, syncSeq, patchSnapshot, me, getLiveState, onSpacesUpdated,
    });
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
 * @param {CloudSubscriptionRedeemParams & {
 *   latestSession: CloudSessionState,
 *   cleanSpace: string,
 *   redeemSpaceId: string,
 *   accountSeq: number,
 *   result: { subscription?: import('./cloud-api.js').CloudSubscriptionSummary | null },
 *   sameAccount: () => boolean,
 *   stillOnTargetSpace: () => boolean,
 *   currentSpaceId: () => string,
 * }} ctx
 */
async function syncPostRedeemState(ctx) {
  const {
    form, latestSession, cleanSpace, redeemSpaceId, cloud, storage, fetchImpl,
    accountSeq, getLiveState, onSpacesUpdated, onRefresh, onToast, result,
    sameAccount, stillOnTargetSpace, currentSpaceId,
  } = ctx;
  if (!sameAccount()) return;
  if (stillOnTargetSpace()) {
    applySubscriptionRedeemSuccess(form, result, !cleanSpace || redeemSpaceId === cleanSpace, onToast);
  }
  await syncSpacesAfterRedeem({
    form, session: latestSession, cleanSpace: currentSpaceId(), cloud, storage, fetchImpl, accountSeq, getLiveState, onSpacesUpdated,
  });
  if (!sameAccount()) return;
  await loadBillingSummaryState({
    form,
    session: latestSession,
    spaceId: stillOnTargetSpace() ? cleanSpace : currentSpaceId(),
    force: true,
    storage,
    fetchImpl,
    getLiveState,
    onDone: onRefresh,
  });
}

/**
 * @param {CloudSubscriptionRedeemParams} params
 */
async function performSubscriptionRedeem(params) {
  const {
    form, session, spaceId, activeSpace = null, cloud = null,
    storage = globalThis.localStorage, fetchImpl, getLiveState, onSpacesUpdated, onRefresh, onToast,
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
      run: (token) => redeemSubscriptionCode(session.serverOrigin, token, cleanCode, { spaceId: redeemSpaceId, fetchImpl }),
    });
    await syncPostRedeemState({
      form, session, latestSession, spaceId, activeSpace, cleanSpace, redeemSpaceId, cloud, storage, fetchImpl,
      accountSeq, getLiveState, onSpacesUpdated, onRefresh, onToast, result, sameAccount, stillOnTargetSpace, currentSpaceId,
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
 *   fetchImpl?: typeof fetch,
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
 *   fetchImpl?: typeof fetch,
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
