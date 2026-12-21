/**
 * Leaf state/sequence helpers shared by `cloud-session-ops.js` and
 * `cloud-session-sync.js`. Kept free of imports from either module so
 * the cloud session layer remains acyclic.
 */

/**
 * @typedef {import('./cloud-session-ops.js').CloudSessionUiForm} CloudSessionUiForm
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
 * @param {CloudSessionUiForm} form
 */
export function resetCloudSpaceUiCache(form) {
  nextOpSeq(form, 'billingSeq');
  nextOpSeq(form, 'redeemSeq');
  nextOpSeq(form, 'machineSizeSeq');
  form.billing = null;
  form.billingDisabled = false;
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
 * @param {CloudSessionUiForm} form
 */
export function resetCloudSessionUiCache(form) {
  nextOpSeq(form, 'billingSeq');
  nextOpSeq(form, 'redeemSeq');
  nextOpSeq(form, 'machineSizeSeq');
  nextOpSeq(form, 'spacesSyncSeq');
  nextOpSeq(form, 'accountSessionSeq');
  Object.assign(form, {
    providers: null, externalAuthUrl: '', probeNote: '',
    spacePatchSeqById: {}, patchedSpaceFieldsById: {},
    billing: null, billingDisabled: false, billingKey: '', billingLoading: false, billingError: '',
    redeemCode: '', redeemBusy: false, redeemMessage: '', redeemError: '',
    machineSizeBusy: false, machineSizeMessage: '', machineSizeError: '',
    bundleBusy: false, bundleExported: null, bundleImportText: '', bundleMessage: '', bundleError: '',
  });
  if (form.linkedServers) resetLinkedServersUiState(form.linkedServers);
  if (form.sharedDevices && typeof form.sharedDevices === 'object') {
    form.sharedDevices.seq = (Number(form.sharedDevices.seq) || 0) + 1;
    Object.assign(form.sharedDevices, { key: '', loading: false, loaded: false, devices: [], error: '' });
  }
}

/**
 * Canonical per-account key for same-account shared device caches.
 * @param {import('./cloud-store.js').CloudSessionState | null | undefined} session
 * @returns {string}
 */
export function sharedDevicesCacheKey(session) {
  if (!session) return '';
  const uid = String(session.user?.id || '').trim() || String(session.accessToken || '');
  return `${session.serverOrigin}::${uid}`;
}

/** @param {{ identity?: { serverOrigin?: string, userId?: string, sessionEpoch?: number }, paired?: Record<string, any> }} rt */
function readRuntimeIdentityParts(rt) {
  const identity = rt.identity;
  const paired = rt.paired;
  return {
    origin: identity?.serverOrigin || paired?.serverOrigin || '',
    userId: String(identity?.userId || paired?.user?.id || '').trim(),
    epoch: Number(identity?.sessionEpoch) || 0,
  };
}

/**
 * Check whether an active cloud gateway runtime still belongs to the given signed-in session.
 * Prevents stale devices from a previously signed-out account from rendering under a new account.
 * @param {{ identity?: { serverOrigin?: string, userId?: string, sessionEpoch?: number }, paired?: Record<string, any> } | null | undefined} rt
 * @param {import('./cloud-store.js').CloudSessionState | null | undefined} session
 * @returns {boolean}
 */
export function runtimeMatchesCloudSession(rt, session) {
  if (!rt?.paired || !session) return false;
  const parts = readRuntimeIdentityParts(rt);
  if (!parts.origin || parts.origin !== session.serverOrigin) return false;
  const sessionUid = String(session.user?.id || '').trim();
  if ((parts.userId || sessionUid) && parts.userId !== sessionUid) return false;
  const sessionEpoch = Number(session.sessionEpoch) || 0;
  return !((parts.epoch || sessionEpoch) && parts.epoch !== sessionEpoch);
}
