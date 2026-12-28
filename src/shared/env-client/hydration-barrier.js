'use strict';

/**
 * Canonical UI Hydration Barrier (`awaitHydrated`).
 *
 * Enforces Opus 5.6 P0-2 / R2-B2 / R2-Reminder-2 & R2-Reminder-3:
 * Harness `Session.doOpen()` catches `RemoteFailure`, sets `openState = 'error'`,
 * and resolves `ref.ready` normally. Bare `await ref.ready` therefore produces
 * false positives while the transcript or model catalog is unavailable.
 *
 * Open the destination only after checking all these invariants:
 * 1. `openState === 'open'` and `openError === null` (rejects `openState === 'error'`).
 * 2. `boundTargetKey === expect.targetKey`.
 * 3. `boundClientSessionKey === expect.clientSessionKey`.
 * 4. `appliedSeq >= expect.targetThroughSeq` (from target import receipt).
 * 5. Target-scoped model catalog is `'ready'` AND the session's resolved
 *    `modelSelection` exists in that target catalog (falling back to the target
 *    catalog's `defaultModelId` ONLY when catalog is `'ready'` AND the default
 *    is itself present in the target catalog).
 */

/**
 * @typedef {object} TargetModelCatalogSnapshot
 * @property {'idle' | 'loading' | 'ready' | 'error' | string} status
 * @property {{groups?: Array<{id: string, models: Array<{id: string}>}>} | null} [value]
 * @property {Array<{ id?: string } | string>} [models]
 * @property {(modelId: string) => boolean} [hasModel]
 * @property {string | null} [defaultModelId]
 *
 * @typedef {object} SessionSnapshotLike
 * @property {string} openState
 * @property {unknown} openError
 * @property {unknown} [modelSelection]
 *
 * @typedef {object} SessionBindingLike
 * @property {{ getSnapshot: () => SessionSnapshotLike }} session
 * @property {string} [boundTargetKey]
 * @property {() => void} [assertCurrent]
 * @property {string} [targetKey]
 * @property {string} [boundClientSessionKey]
 * @property {string} [clientSessionKey]
 * @property {string} [opId]
 * @property {number} [appliedSeq]
 * @property {{ appliedSeq?: number }} [eventSource]
 * @property {{ getSnapshot: (targetKey: string) => TargetModelCatalogSnapshot | null | undefined }} [modelCatalogDirectory]
 * @property {{ getResolvedModelId?: (targetKey: string) => string | null | undefined }} [modelDirectory]
 *
 * @typedef {object} SessionReferenceLike
 * @property {Promise<SessionBindingLike>} ready
 *
 * @typedef {object} HydrationExpectation
 * @property {string} targetKey
 * @property {string} clientSessionKey
 * @property {string} opId
 * @property {number} targetThroughSeq
 * @property {(targetKey: string, signal?: AbortSignal) => Promise<TargetModelCatalogSnapshot> | TargetModelCatalogSnapshot} [resolveTargetCatalog]
 * @property {boolean} [allowDefaultFallback]
 * @property {{provider: string, model: string}} [model]
 * @property {AbortSignal} [signal]
 * @property {number} [timeoutMs]
 *
 * @typedef {object} HydrationResult
 * @property {true} hydrated
 * @property {string} opId
 * @property {string} targetKey
 * @property {string} clientSessionKey
 * @property {number} appliedSeq
 * @property {string} resolvedModelId
 * @property {boolean} usedDefaultFallback
 */

/**
 * Structured error thrown when any hydration invariant fails.
 */
class HydrationError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'HydrationError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Race a promise against an `AbortSignal` and optional timeout.
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal | undefined} signal
 * @param {number | undefined} timeoutMs
 * @returns {Promise<T>}
 */
function raceWithAbortAndTimeout(promise, signal, timeoutMs) {
  if (signal?.aborted) {
    return Promise.reject(new HydrationError('HYDRATION_ABORTED', 'Hydration aborted before resolution'));
  }
  const hasTimeout = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0;
  if (!signal && !hasTimeout) {
    return promise;
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new HydrationError('HYDRATION_ABORTED', 'Hydration aborted by AbortSignal'));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (hasTimeout) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new HydrationError('HYDRATION_TIMEOUT', `Hydration timed out after ${timeoutMs}ms`, { timeoutMs }));
      }, timeoutMs);
    }

    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

/**
 * Extract a concrete non-empty model ID string from a Harness `modelSelection`
 * value (`string`, `{ modelId }`, `{ model }`, `{ next: { provider, model } }`, `{ lastUsed }`).
 * Rejects empty or `{ lastUsed: null, next: null }` placeholders.
 * @param {unknown} selection
 * @returns {string | null}
 */
function extractCandidateModelId(selection) {
  return modelIdentity(selection)?.model ?? null;
}

/**
 * A provider is part of the selected model's identity. Flat catalogs from
 * older clients can only check the short id and cannot attest to a provider.
 * @param {unknown} selection
 * @returns {{model:string, provider:string|null}|null}
 */
function modelIdentity(selection) {
  if (typeof selection === 'string' && selection.trim()) return { model: selection.trim(), provider: null };
  if (!selection || typeof selection !== 'object') return null;
  const item = /** @type {Record<string,unknown>} */ (selection);
  for (const value of [item.next, item, item.lastUsed]) {
    if (typeof value === 'string' && value.trim()) return { model: value.trim(), provider: null };
    if (!value || typeof value !== 'object') continue;
    const obj = /** @type {Record<string, unknown>} */ (value);
    const id = obj.model ?? obj.modelId ?? obj.id;
    const provider = typeof obj.provider === 'string' && obj.provider.trim() || null;
    if (typeof id === 'string' && id.trim()) return { model: id.trim(), provider };
  }
  return null;
}

/**
 * True when `modelId` is present in `catalog` (supporting `hasModel`, flat `models`, and grouped `value.groups`).
 * @param {TargetModelCatalogSnapshot} catalog
 * @param {string | undefined} modelId
 * @returns {boolean}
 */
function catalogContainsModel(catalog, modelId) {
  if (!modelId) return false;
  if (typeof catalog.hasModel === 'function') {
    return catalog.hasModel(modelId) === true;
  }
  const groups = catalog.value?.groups;
  if (Array.isArray(groups)) {
    const slash = modelId.indexOf('/');
    if (slash > 0 && slash < modelId.length - 1) {
      const provider = modelId.slice(0, slash);
      const model = modelId.slice(slash + 1);
      if (groups.some((g) => g.id === provider && g.models.some((m) => m.id === model))) return true;
    } else if (groups.some((g) => g.models.some((m) => m.id === modelId))) {
      return true;
    }
  }
  if (!Array.isArray(catalog.models)) return false;
  for (const item of catalog.models) {
    if (typeof item === 'string' && item === modelId) return true;
    if (item && typeof item === 'object') {
      const rec = /** @type {{ id?: unknown, model?: unknown }} */ (item);
      if (rec.id === modelId || rec.model === modelId) return true;
    }
  }
  return false;
}

/**
 * Fetch and verify the target-scoped model catalog snapshot is `'ready'`.
 * @param {SessionBindingLike} binding
 * @param {HydrationExpectation} expect
 * @returns {Promise<TargetModelCatalogSnapshot>}
 */
async function resolveReadyTargetCatalog(binding, expect) {
  const catalog = typeof expect.resolveTargetCatalog === 'function'
    ? await raceWithAbortAndTimeout(
      Promise.resolve(expect.resolveTargetCatalog(expect.targetKey, expect.signal)),
      expect.signal,
      expect.timeoutMs,
    )
    : binding.modelCatalogDirectory?.getSnapshot?.(expect.targetKey);

  if (!catalog || typeof catalog !== 'object' || catalog.status !== 'ready') {
    throw new HydrationError(
      'HYDRATION_CATALOG_NOT_READY',
      `Target model catalog for ${expect.targetKey} is not ready`,
      { targetKey: expect.targetKey, catalogStatus: catalog?.status ?? 'missing' },
    );
  }
  return catalog;
}

/**
 * Check whether `{ provider, model }` exists in `catalog` (supporting grouped and flat shapes).
 * @param {TargetModelCatalogSnapshot} catalog
 * @param {{ provider: string | null, model: string } | null} identity
 * @param {string | null | undefined} fallbackId
 * @returns {boolean}
 */
function hasCatalogEntry(catalog, identity, fallbackId) {
  const groups = catalog.value?.groups;
  if (identity?.provider && groups) {
    return groups.some((group) => group.id === identity.provider && group.models.some((m) => m.id === identity.model));
  }
  return catalogContainsModel(catalog, fallbackId ?? undefined);
}

/**
 * @param {{ provider: string | null, model: string } | null} projected
 * @param {TargetModelCatalogSnapshot} catalog
 * @param {{ provider: string, model: string } | null} expModel
 * @returns {string | null}
 */
function formatModelCandidate(projected, catalog, expModel) {
  if (!projected) return null;
  if (projected.provider && (catalog.value?.groups || expModel)) {
    return `${projected.provider}/${projected.model}`;
  }
  return projected.model;
}

/**
 * @param {SessionBindingLike} binding @param {SessionSnapshotLike} snap
 * @param {HydrationExpectation} expect @param {TargetModelCatalogSnapshot} catalog
 */
function resolveSelection(binding, snap, expect, catalog) {
  const picker = binding.modelDirectory?.getResolvedModelId?.(expect.targetKey)?.trim();
  const projected = modelIdentity(snap.modelSelection);
  const expModel = expect.model ?? null;
  const candidate = formatModelCandidate(projected, catalog, expModel);
  const expected = expModel ? `${expModel.provider}/${expModel.model}` : null;
  const selected = candidate ?? picker;
  const expectedInCatalog = expModel ? hasCatalogEntry(catalog, expModel, expected) : false;
  const enforceExact = Boolean(expected && (!expect.allowDefaultFallback || expectedInCatalog));
  const pickerMismatch = Boolean(binding.modelDirectory && picker !== expected);
  if (enforceExact && (selected !== expected || pickerMismatch)) {
    throw new HydrationError('HYDRATION_MODEL_MISMATCH', 'The active model differs from the transferred model');
  }
  const available = hasCatalogEntry(catalog, projected, selected);
  return { expected, expectedInCatalog, selected, picker, candidate, available };
}

/**
 * Resolve and validate the session's model against the target-scoped catalog.
 * @param {SessionBindingLike} binding
 * @param {SessionSnapshotLike} snap
 * @param {HydrationExpectation} expect
 * @returns {Promise<{ resolvedModelId: string, usedDefaultFallback: boolean }>}
 */
async function verifyTargetModelSelection(binding, snap, expect) {
  const catalog = await resolveReadyTargetCatalog(binding, expect);
  const { expected, expectedInCatalog, selected, picker, candidate, available } = resolveSelection(binding, snap, expect, catalog);
  if (selected && available) return { resolvedModelId: selected, usedDefaultFallback: Boolean(expected && selected !== expected) };
  const allowFallback = (!expected && expect.allowDefaultFallback !== false)
    || (expect.allowDefaultFallback === true && !expectedInCatalog);
  if (allowFallback && picker && catalogContainsModel(catalog, picker)) {
    return { resolvedModelId: picker, usedDefaultFallback: true };
  }
  const defaultId = typeof catalog.defaultModelId === 'string' ? catalog.defaultModelId.trim() || null : null;
  if (allowFallback && defaultId && catalogContainsModel(catalog, defaultId)) {
    return { resolvedModelId: defaultId, usedDefaultFallback: true };
  }

  throw new HydrationError(
    'HYDRATION_MODEL_UNRESOLVABLE',
    `Session model "${candidate ?? 'none'}" is missing or not available in target catalog for ${expect.targetKey}`,
    { targetKey: expect.targetKey, candidateModelId: candidate, defaultModelId: defaultId },
  );
}

/**
 * Validate caller inputs to `awaitHydrated`.
 * @param {SessionReferenceLike} ref
 * @param {HydrationExpectation} expect
 */
function assertHydrationInputs(ref, expect) {
  if (!ref || !ref.ready || typeof ref.ready.then !== 'function') {
    throw new HydrationError('HYDRATION_INVALID_REF', 'Session reference must expose a ready promise');
  }
  if (!expect || typeof expect.targetKey !== 'string' || !expect.targetKey.trim()) {
    throw new HydrationError('HYDRATION_INVALID_EXPECTATION', 'awaitHydrated requires targetKey');
  }
  if (typeof expect.clientSessionKey !== 'string' || !expect.clientSessionKey.trim()) {
    throw new HydrationError('HYDRATION_INVALID_EXPECTATION', 'awaitHydrated requires clientSessionKey');
  }
  if (!Number.isSafeInteger(expect.targetThroughSeq) || expect.targetThroughSeq < 0) {
    throw new HydrationError('HYDRATION_INVALID_EXPECTATION', 'awaitHydrated requires finite targetThroughSeq');
  }
}

/**
 * Assert `openState === 'open'` and `openError === null`.
 * @param {SessionBindingLike} binding
 * @returns {SessionSnapshotLike}
 */
function assertSessionOpenSnapshot(binding) {
  if (!binding || !binding.session || typeof binding.session.getSnapshot !== 'function') {
    throw new HydrationError('HYDRATION_INVALID_BINDING', 'Resolved session binding is missing session.getSnapshot()');
  }
  const snap = binding.session.getSnapshot();
  if (snap?.openState !== 'open') {
    throw new HydrationError(
      'HYDRATION_SESSION_OPEN_FAILED',
      `Session openState is "${snap?.openState ?? 'unknown'}" (expected "open")`,
      { openState: snap?.openState ?? null, openError: snap?.openError ?? null },
    );
  }
  if (snap.openError != null) {
    throw new HydrationError(
      'HYDRATION_SESSION_OPEN_FAILED',
      'Session reported non-null openError despite openState="open"',
      { openError: snap.openError },
    );
  }
  return snap;
}

/**
 * Assert targetKey, clientSessionKey, opId, and appliedSeq >= targetThroughSeq.
 * @param {SessionBindingLike} binding
 * @param {HydrationExpectation} expect
 * @returns {number}
 */
function assertBindingIdentityAndCursor(binding, expect) {
  const boundTargetKey = binding.boundTargetKey ?? binding.targetKey ?? null;
  if (boundTargetKey !== expect.targetKey) {
    throw new HydrationError(
      'HYDRATION_TARGET_MISMATCH',
      `Bound targetKey "${boundTargetKey}" does not match expected "${expect.targetKey}"`,
      { boundTargetKey, expectedTargetKey: expect.targetKey },
    );
  }
  const boundClientSessionKey = binding.boundClientSessionKey ?? binding.clientSessionKey ?? null;
  if (boundClientSessionKey !== expect.clientSessionKey) {
    throw new HydrationError(
      'HYDRATION_SESSION_KEY_MISMATCH',
      `Bound clientSessionKey "${boundClientSessionKey}" does not match expected "${expect.clientSessionKey}"`,
      { boundClientSessionKey, expectedClientSessionKey: expect.clientSessionKey },
    );
  }
  if (binding.opId !== undefined && expect.opId && binding.opId !== expect.opId) {
    throw new HydrationError(
      'HYDRATION_OP_MISMATCH',
      `Bound opId "${binding.opId}" does not match expected "${expect.opId}"`,
      { boundOpId: binding.opId, expectedOpId: expect.opId },
    );
  }
  const rawAppliedSeq = binding.appliedSeq ?? binding.eventSource?.appliedSeq ?? -1;
  const appliedSeq = Number.isSafeInteger(rawAppliedSeq) ? rawAppliedSeq : -1;
  if (appliedSeq < expect.targetThroughSeq) {
    throw new HydrationError(
      'HYDRATION_HISTORY_INCOMPLETE',
      `Applied sequence ${appliedSeq} is behind targetThroughSeq ${expect.targetThroughSeq}`,
      { appliedSeq, targetThroughSeq: expect.targetThroughSeq },
    );
  }
  return appliedSeq;
}

/**
 * Canonical hydration barrier verifying open state, target/session binding,
 * history cursor completeness, and target-scoped model resolvability.
 * @param {SessionReferenceLike} ref
 * @param {HydrationExpectation} expect
 * @returns {Promise<HydrationResult>}
 */
async function awaitHydrated(ref, expect) {
  assertHydrationInputs(ref, expect);
  const binding = await raceWithAbortAndTimeout(ref.ready, expect.signal, expect.timeoutMs);
  const snap = assertSessionOpenSnapshot(binding);
  const appliedSeq = assertBindingIdentityAndCursor(binding, expect);
  const modelCheck = await verifyTargetModelSelection(binding, snap, expect);
  // A reconnect or logout can invalidate the binding while the catalog loads.
  binding.assertCurrent?.();
  assertSessionOpenSnapshot(binding);
  assertBindingIdentityAndCursor(binding, expect);

  return {
    hydrated: true,
    opId: expect.opId,
    targetKey: expect.targetKey,
    clientSessionKey: expect.clientSessionKey,
    appliedSeq,
    resolvedModelId: modelCheck.resolvedModelId,
    usedDefaultFallback: modelCheck.usedDefaultFallback,
  };
}

module.exports = {
  HydrationError,
  extractCandidateModelId,
  catalogContainsModel,
  awaitHydrated,
};
