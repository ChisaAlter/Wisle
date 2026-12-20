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
}
