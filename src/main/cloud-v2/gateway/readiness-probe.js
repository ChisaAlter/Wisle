'use strict';

/**
 * OpenCode-style Data-Plane Readiness Probe (`probeEnvironment` + `decideProbeAction`).
 *
 * Supports:
 * - v2 endpoints: `GET /api/v1/spaces/:spaceId/runtime/probe` and
 *   `GET /api/v1/spaces/:spaceId/sessions/:sid/ready`
 * - v1 fallback: `provider.getRuntimeStatus` + `models/catalog` probe
 * - Local runtime probe hook
 */

const {
  createDefaultCapabilities,
  createLocalCapabilities,
} = require('../../../shared/env-contract/target-ref');
const { errorCodeOf } = require('../../crypto-envelope');
const { pinnedFetch } = require('../security/ssrf-guard');
const { unwrapJsonEnvelope } = require('../provider/wisle-cloud-schemas');

const MIN_PROTOCOL_VERSION = 1;
const MAX_PROTOCOL_VERSION = 2;

const HARD_FAIL_REASON_CODES = new Set([
  'AUTH_FAILED',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'DEVICE_REVOKED',
  'RUNTIME_FROZEN',
  'RUNTIME_ERROR',
  'INSUFFICIENT_CREDITS',
  'SPACE_NOT_FOUND',
  'PROBE_ABORTED',
  'PROTOCOL_UNSUPPORTED',
]);

const REPLACE_REASON_CODES = new Set([
  'PROTOCOL_INCOMPATIBLE',
  'PROTOCOL_MISMATCH',
  'GENERATION_STALE',
  'RUNTIME_RESTART_REQUIRED',
  'ENDPOINT_ROTATED',
]);

/**
 * @typedef {'ready' | 'waiting' | 'failed'} ProbeState
 * @typedef {'reuse' | 'wait' | 'replace' | 'fail'} ProbeAction
 *
 * @typedef {object} ProbeResult
 * @property {ProbeState} state
 * @property {number} protocolVersion
 * @property {boolean} compatible
 * @property {import('../../../shared/env-contract/target-ref').CapabilitySet} capabilities
 * @property {boolean} modelCatalogReady
 * @property {string | null} defaultModelId
 * @property {boolean | null} sessionReady
 * @property {string} reasonCode
 * @property {'v2' | 'v1-fallback' | 'local'} mode
 *
 * @typedef {object} ProbeContext
 * @property {import('../provider/cloud-provider').CloudProvider} [provider]
 * @property {import('../provider/cloud-provider').CloudRequestContext} [requestContext]
 * @property {string} [origin]
 * @property {string} [spaceId]
 * @property {string} [sessionId]
 * @property {string} [operationId]
 * @property {boolean} [stagedRead]
 * @property {string | null} [tenantId]
 * @property {string} [accessToken]
 * @property {'local' | 'primary-cloud' | 'other-cloud' | 'peer-device'} [kind]
 * @property {Partial<import('../../../shared/env-contract/target-ref').CapabilitySet>} [capabilities]
 * @property {import('../security/ssrf-guard').SsrfPolicy} [ssrfPolicy]
 * @property {import('../security/ssrf-guard').DnsLookupFn} [dnsLookup]
 * @property {number} [timeoutMs]
 * @property {(ctx: ProbeContext, signal?: AbortSignal) => Promise<{ ready: boolean, defaultModelId?: string | null, models?: Array<{ id?: string } | string>, reasonCode?: string }>} [probeModelCatalog]
 * @property {(spaceId: string, sessionId: string, signal?: AbortSignal) => Promise<{ ready: boolean, reasonCode?: string }>} [checkSessionReady]
 */

/** @param {unknown} err @returns {number} */
function statusOfError(err) {
  if (err && typeof err === 'object' && 'status' in err) {
    const raw = /** @type {{ status?: unknown }} */ (err).status;
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  }
  return 0;
}

/** @param {unknown} val @returns {string | null} */
function trimOrNull(val) {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
}

/**
 * Build auth/tenant/space headers for direct pinnedFetch calls.
 * @param {ProbeContext} ctx
 * @returns {Record<string, string>}
 */
function buildProbeHeaders(ctx) {
  const token = ctx.requestContext?.accessToken || ctx.accessToken || '';
  const tenantId = ctx.requestContext?.tenantId !== undefined ? ctx.requestContext.tenantId : (ctx.tenantId ?? null);
  const spaceId = ctx.spaceId || ctx.requestContext?.spaceId || '';
  /** @type {Record<string, string>} */
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (typeof tenantId === 'string' && tenantId.trim()) headers['X-Wisle-Tenant-Id'] = tenantId.trim();
  if (typeof spaceId === 'string' && spaceId.trim()) headers['X-Wisle-Space-Id'] = spaceId.trim();
  return headers;
}

/**
 * Extract normalized model IDs from an array of strings or `{ id }` objects.
 * @param {unknown} list
 * @returns {string[]}
 */
function extractModelIds(list) {
  if (!Array.isArray(list)) return [];
  /** @type {string[]} */
  const ids = [];
  for (const item of list) {
    const id = typeof item === 'string'
      ? trimOrNull(item)
      : (item && typeof item === 'object' ? trimOrNull(/** @type {{ id?: unknown }} */ (item).id) : null);
    if (id) ids.push(id);
  }
  return ids;
}

/**
 * Normalize model catalog payload into `{ ready, defaultModelId }`.
 * @param {unknown} payload
 * @returns {{ ready: boolean, defaultModelId: string | null }}
 */
function parseModelCatalogPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return { ready: false, defaultModelId: null };
  }
  const obj = /** @type {Record<string, unknown>} */ (payload);
  const ids = extractModelIds(Array.isArray(obj.models) ? obj.models : obj.catalog);
  const declaredDefault = trimOrNull(obj.defaultModelId);
  if (obj.ready === false) {
    return { ready: false, defaultModelId: declaredDefault };
  }
  const validDeclared = declaredDefault && (ids.length === 0 || ids.includes(declaredDefault))
    ? declaredDefault
    : null;
  return {
    ready: obj.ready === true || ids.length > 0,
    defaultModelId: validDeclared ?? ids[0] ?? declaredDefault,
  };
}

/**
 * Probe `models/catalog` via caller hook or direct pinnedFetch to space API.
 * @param {ProbeContext} ctx
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<{ ready: boolean, defaultModelId: string | null, reasonCode: string }>}
 */
async function checkModelCatalog(ctx, signal) {
  if (typeof ctx.probeModelCatalog === 'function') {
    const res = await ctx.probeModelCatalog(ctx, signal);
    const parsed = parseModelCatalogPayload(res);
    return {
      ready: parsed.ready,
      defaultModelId: parsed.defaultModelId,
      reasonCode: parsed.ready ? 'OK' : (res.reasonCode || 'MODEL_CATALOG_NOT_READY'),
    };
  }
  const origin = ctx.origin || ctx.provider?.origin || '';
  const spaceId = ctx.spaceId || ctx.requestContext?.spaceId || '';
  if (!origin || !spaceId) {
    return { ready: false, defaultModelId: null, reasonCode: 'MODEL_CATALOG_UNCONFIGURED' };
  }
  const url = `${origin.replace(/\/+$/, '')}/spaces/${encodeURIComponent(spaceId)}/api/models/catalog`;
  const res = await pinnedFetch(
    url,
    { method: 'GET', headers: buildProbeHeaders(ctx), signal },
    { policy: ctx.ssrfPolicy || {}, dnsLookup: ctx.dnsLookup, timeoutMs: ctx.timeoutMs },
  );
  if (!res.ok) {
    const authFail = res.status === 401 || res.status === 403;
    return { ready: false, defaultModelId: null, reasonCode: authFail ? 'AUTH_FAILED' : `MODEL_CATALOG_HTTP_${res.status}` };
  }
  const parsed = parseModelCatalogPayload(res.json());
  return {
    ready: parsed.ready,
    defaultModelId: parsed.defaultModelId,
    reasonCode: parsed.ready ? 'OK' : 'MODEL_CATALOG_EMPTY',
  };
}

/**
 * Interpret an HTTP response from `GET /api/v1/spaces/:spaceId/sessions/:sid/ready`.
 * @param {import('../security/ssrf-guard').PinnedResponse} res
 * @returns {{ ready: boolean, failed: boolean, reasonCode: string }}
 */
function interpretSessionReadyResponse(res) {
  if (res.status === 401 || res.status === 403) {
    return { ready: false, failed: true, reasonCode: 'AUTH_FAILED' };
  }
  if (res.status === 404 || res.status === 409 || res.status === 503) {
    return { ready: false, failed: false, reasonCode: 'SESSION_NOT_READY' };
  }
  if (!res.ok) {
    return { ready: false, failed: true, reasonCode: `SESSION_READY_HTTP_${res.status}` };
  }
  try {
    const body = /** @type {Record<string, unknown>} */ (unwrapJsonEnvelope(res.json()));
    const isReady = body?.ready === true && body?.state !== 'failed' && body?.state !== 'waiting';
    const reason = trimOrNull(body?.reasonCode) || (isReady ? 'OK' : 'SESSION_NOT_READY');
    return { ready: isReady, failed: body?.state === 'failed', reasonCode: reason };
  } catch {
    return { ready: false, failed: true, reasonCode: 'SESSION_READY_INVALID_JSON' };
  }
}

/**
 * Probe v2 session readiness endpoint `GET /api/v1/spaces/:spaceId/sessions/:sid/ready`.
 * @param {ProbeContext} ctx
 * @param {string} spaceId
 * @param {string} sessionId
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<{ ready: boolean, failed: boolean, reasonCode: string }>}
 */
async function checkV2SessionReady(ctx, spaceId, sessionId, signal) {
  if (typeof ctx.checkSessionReady === 'function') {
    const res = await ctx.checkSessionReady(spaceId, sessionId, signal);
    return {
      ready: res.ready === true,
      failed: false,
      reasonCode: res.ready ? 'OK' : (res.reasonCode || 'SESSION_NOT_READY'),
    };
  }
  if (ctx.provider?.getSessionReady) {
    try {
      const session = await ctx.provider.getSessionReady({
        ...(ctx.requestContext || { accessToken: ctx.accessToken || '' }), spaceId, signal,
      }, sessionId, { operationId: ctx.operationId, stagedRead: ctx.stagedRead });
      const ready = session.ready === true && session.state === 'ready' && Boolean(session.modelSelection);
      return { ready, failed: session.state === 'failed', reasonCode: ready ? 'OK' : trimOrNull(session.reasonCode) || 'SESSION_NOT_READY' };
    } catch (err) {
      if ([404, 409, 503].includes(statusOfError(err))) {
        return { ready: false, failed: false, reasonCode: 'SESSION_NOT_READY' };
      }
      throw err;
    }
  }
  return fetchSessionReady(ctx, spaceId, sessionId, signal);
}

/** @param {ProbeContext} ctx @param {string} spaceId @param {string} sessionId @param {AbortSignal | undefined} signal */
async function fetchSessionReady(ctx, spaceId, sessionId, signal) {
  const origin = ctx.origin || ctx.provider?.origin || '';
  if (!origin) {
    return { ready: false, failed: false, reasonCode: 'SESSION_READY_ORIGIN_MISSING' };
  }
  const query = new URLSearchParams();
  if (ctx.operationId) query.set('operationId', ctx.operationId);
  if (ctx.stagedRead) query.set('stagedRead', 'true');
  const url = `${origin.replace(/\/+$/, '')}/api/v1/spaces/${encodeURIComponent(spaceId)}/sessions/${encodeURIComponent(sessionId)}/ready${query.size ? '?' + query : ''}`;
  const res = await pinnedFetch(
    url,
    { method: 'GET', headers: buildProbeHeaders(ctx), signal },
    { policy: ctx.ssrfPolicy || {}, dnsLookup: ctx.dnsLookup, timeoutMs: ctx.timeoutMs },
  );
  return interpretSessionReadyResponse(res);
}

/**
 * @param {number} protocolVersion
 * @param {boolean | undefined} serverCompatible
 * @returns {boolean}
 */
function isProtocolCompatible(protocolVersion, serverCompatible) {
  if (serverCompatible === false) return false;
  return Number.isInteger(protocolVersion)
    && protocolVersion >= MIN_PROTOCOL_VERSION
    && protocolVersion <= MAX_PROTOCOL_VERSION;
}

/**
 * Resolve effective capabilities for a v2 probe response.
 * @param {Record<string, unknown>} raw
 * @param {ProbeContext} ctx
 * @param {number} protocolVersion
 */
function resolveV2ProbeCapabilities(raw, ctx, protocolVersion) {
  const flags = /** @type {Record<string, unknown>} */ (
    raw.capabilities && typeof raw.capabilities === 'object' ? raw.capabilities : {}
  );
  const readMode = raw.sessionReadMode ?? flags.sessionReadMode;
  const merged = { ...ctx.capabilities, ...flags };
  return createDefaultCapabilities({
    ...merged,
    protocolVersion,
    sessionReadMode: readMode === 'readOpen' || readMode === 'legacyFollow' ? readMode
      : flags.readOpen === true ? 'readOpen' : flags.readOpen === false ? 'legacyFollow'
        : (ctx.capabilities?.sessionReadMode || 'legacyFollow'),
    creditsLedger: (flags.creditsLedger ?? flags.creditHold ?? merged.creditsLedger) === true,
    coldExport: (flags.coldExport ?? flags.coldSnapshotExport ?? merged.coldExport) === true,
  });
}

/**
 * Normalize a v2 `/runtime/probe` response into a canonical `ProbeResult`.
 * @param {Record<string, unknown>} raw
 * @param {ProbeContext} ctx
 * @param {string} spaceId
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<ProbeResult>}
 */
async function buildV2ProbeResult(raw, ctx, spaceId, signal) {
  const protocolVersion = typeof raw.protocolVersion === 'number' ? raw.protocolVersion : 2;
  const compatible = isProtocolCompatible(protocolVersion, /** @type {boolean | undefined} */ (raw.compatible));
  const capabilities = resolveV2ProbeCapabilities(raw, ctx, protocolVersion);
  let state = /** @type {ProbeState} */ (raw.state === 'ready' || raw.state === 'waiting' ? raw.state : 'failed');
  let reasonCode = trimOrNull(raw.reasonCode) || (state === 'ready' ? 'OK' : 'RUNTIME_NOT_READY');
  const modelCatalogReady = raw.modelCatalogReady !== undefined ? raw.modelCatalogReady === true : state === 'ready';
  const defaultModelId = trimOrNull(raw.defaultModelId);

  if (!compatible) {
    return {
      state: 'failed',
      protocolVersion,
      compatible: false,
      capabilities,
      modelCatalogReady,
      defaultModelId,
      sessionReady: null,
      reasonCode: trimOrNull(raw.reasonCode) || 'PROTOCOL_INCOMPATIBLE',
      mode: 'v2',
    };
  }
  if (state === 'ready' && !modelCatalogReady) {
    state = 'waiting';
    reasonCode = 'MODEL_CATALOG_NOT_READY';
  }
  /** @type {boolean | null} */
  let sessionReady = null;
  if (state === 'ready' && ctx.sessionId) {
    const sess = await checkV2SessionReady(ctx, spaceId, ctx.sessionId, signal);
    sessionReady = sess.ready;
    if (!sess.ready) {
      state = sess.failed ? 'failed' : 'waiting';
      reasonCode = sess.reasonCode;
    }
  }
  return {
    state,
    protocolVersion,
    compatible: true,
    capabilities,
    modelCatalogReady,
    defaultModelId,
    sessionReady,
    reasonCode,
    mode: 'v2',
  };
}

/**
 * Build a failure/waiting `ProbeResult` from an uncaught probe error.
 * @param {unknown} err
 * @param {ProbeContext} ctx
 * @param {'v2' | 'v1-fallback'} mode
 * @returns {ProbeResult}
 */
function buildErrorProbeResult(err, ctx, mode) {
  const status = statusOfError(err);
  const code = errorCodeOf(err);
  const isAuth = status === 401 || status === 403;
  const reasonCode = isAuth
    ? (code === 'DEVICE_REVOKED' ? 'DEVICE_REVOKED' : 'AUTH_FAILED')
    : (code || (mode === 'v2' ? `PROBE_HTTP_${status || 'ERROR'}` : 'V1_PROBE_ERROR'));
  const protocolVersion = mode === 'v1-fallback' ? 1 : (ctx.capabilities?.protocolVersion ?? 2);
  return {
    state: status >= 500 || status === 429 ? 'waiting' : 'failed',
    protocolVersion,
    compatible: true,
    capabilities: createDefaultCapabilities({ ...ctx.capabilities, protocolVersion }),
    modelCatalogReady: false,
    defaultModelId: null,
    sessionReady: null,
    reasonCode,
    mode,
  };
}

/**
 * Map a v1 runtime status + model catalog probe to `ProbeResult`.
 * @param {ProbeContext} ctx
 * @param {string} spaceId
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<ProbeResult>}
 */
async function probeV1Fallback(ctx, spaceId, signal) {
  const reqCtx = { ...(ctx.requestContext || { accessToken: ctx.accessToken || '' }), signal };
  const capabilities = createDefaultCapabilities({
    ...ctx.capabilities,
    protocolVersion: 1,
    sessionReadMode: ctx.capabilities?.sessionReadMode || 'legacyFollow',
    stagedRead: false,
    bots: ctx.capabilities?.bots ?? true,
  });
  if (!ctx.provider) {
    return {
      state: 'failed',
      protocolVersion: 1,
      compatible: true,
      capabilities,
      modelCatalogReady: false,
      defaultModelId: null,
      sessionReady: null,
      reasonCode: 'PROVIDER_MISSING',
      mode: 'v1-fallback',
    };
  }
  const runtime = await ctx.provider.getRuntimeStatus(reqCtx, spaceId);
  const runtimeState = typeof runtime.state === 'string' ? runtime.state : 'error';
  if (runtimeState === 'starting' || runtimeState === 'stopped') {
    return {
      state: 'waiting',
      protocolVersion: 1,
      compatible: true,
      capabilities,
      modelCatalogReady: false,
      defaultModelId: null,
      sessionReady: null,
      reasonCode: runtimeState === 'starting' ? 'RUNTIME_STARTING' : 'RUNTIME_STOPPED',
      mode: 'v1-fallback',
    };
  }
  if (runtimeState !== 'running') {
    return {
      state: 'failed',
      protocolVersion: 1,
      compatible: true,
      capabilities,
      modelCatalogReady: false,
      defaultModelId: null,
      sessionReady: null,
      reasonCode: runtimeState === 'frozen' ? 'RUNTIME_FROZEN' : 'RUNTIME_ERROR',
      mode: 'v1-fallback',
    };
  }
  const catalog = await checkModelCatalog(ctx, signal);
  if (!catalog.ready) {
    return {
      state: catalog.reasonCode === 'AUTH_FAILED' ? 'failed' : 'waiting',
      protocolVersion: 1,
      compatible: true,
      capabilities,
      modelCatalogReady: false,
      defaultModelId: catalog.defaultModelId,
      sessionReady: null,
      reasonCode: catalog.reasonCode,
      mode: 'v1-fallback',
    };
  }
  return {
    state: 'ready',
    protocolVersion: 1,
    compatible: true,
    capabilities,
    modelCatalogReady: true,
    defaultModelId: catalog.defaultModelId,
    sessionReady: ctx.sessionId ? true : null,
    reasonCode: 'OK',
    mode: 'v1-fallback',
  };
}

/**
 * Probe local desktop environment readiness.
 * @param {ProbeContext} ctx
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<ProbeResult>}
 */
async function probeLocalEnvironment(ctx, signal) {
  const capabilities = createLocalCapabilities();
  const catalog = typeof ctx.probeModelCatalog === 'function'
    ? await checkModelCatalog(ctx, signal)
    : { ready: true, defaultModelId: null, reasonCode: 'OK' };
  return {
    state: catalog.ready ? 'ready' : 'waiting',
    protocolVersion: 2,
    compatible: true,
    capabilities,
    modelCatalogReady: catalog.ready,
    defaultModelId: catalog.defaultModelId,
    sessionReady: ctx.sessionId ? true : null,
    reasonCode: catalog.reasonCode,
    mode: 'local',
  };
}

/**
 * Attempt v2 `/runtime/probe` when enabled; returns `null` when server returns
 * `404`/`501` so caller falls back to v1 probing.
 * @param {ProbeContext} ctx
 * @param {string} spaceId
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<ProbeResult | null>}
 */
async function tryV2Probe(ctx, spaceId, signal) {
  const forceV1 = ctx.capabilities?.protocolVersion === 1 && ctx.capabilities?.stagedRead === false;
  if (forceV1 || !ctx.provider) return null;
  const reqCtx = { ...(ctx.requestContext || { accessToken: ctx.accessToken || '' }), spaceId, signal };
  try {
    const raw = await ctx.provider.probeSpace(reqCtx, spaceId);
    return await buildV2ProbeResult(raw, ctx, spaceId, signal);
  } catch (err) {
    const status = statusOfError(err);
    if (status === 404 || status === 501) return null;
    return buildErrorProbeResult(err, ctx, 'v2');
  }
}

/**
 * OpenCode-style readiness probe supporting v2 `/runtime/probe` + `/sessions/:sid/ready`
 * with automatic v1 fallback (`getRuntimeStatus` + `models/catalog`).
 * @param {ProbeContext} ctx
 * @param {AbortSignal} [signal]
 * @returns {Promise<ProbeResult>}
 */
async function probeEnvironment(ctx, signal) {
  if (signal?.aborted) {
    return {
      state: 'failed',
      protocolVersion: ctx.capabilities?.protocolVersion ?? 1,
      compatible: true,
      capabilities: createDefaultCapabilities(ctx.capabilities),
      modelCatalogReady: false,
      defaultModelId: null,
      sessionReady: null,
      reasonCode: 'PROBE_ABORTED',
      mode: ctx.kind === 'local' ? 'local' : 'v2',
    };
  }
  if (ctx.kind === 'local') return await probeLocalEnvironment(ctx, signal);
  const spaceId = ctx.spaceId || ctx.requestContext?.spaceId || '';
  if (!spaceId) {
    return {
      state: 'failed',
      protocolVersion: 1,
      compatible: true,
      capabilities: createDefaultCapabilities(ctx.capabilities),
      modelCatalogReady: false,
      defaultModelId: null,
      sessionReady: null,
      reasonCode: 'SPACE_ID_REQUIRED',
      mode: 'v2',
    };
  }

  const v2Result = await tryV2Probe(ctx, spaceId, signal);
  if (v2Result) return v2Result;

  try {
    return await probeV1Fallback(ctx, spaceId, signal);
  } catch (err) {
    return buildErrorProbeResult(err, ctx, 'v1-fallback');
  }
}

/**
 * Decide lifecycle action from a `ProbeResult` (`reuse | wait | replace | fail`).
 * @param {ProbeResult} probe
 * @returns {ProbeAction}
 */
function decideProbeAction(probe) {
  if (!probe || typeof probe !== 'object') return 'fail';
  if (HARD_FAIL_REASON_CODES.has(probe.reasonCode)) return 'fail';
  if (REPLACE_REASON_CODES.has(probe.reasonCode) || probe.compatible === false) return 'replace';
  if (probe.state === 'failed') return 'fail';
  if (probe.state === 'waiting') return 'wait';
  if (probe.state === 'ready') {
    return (probe.modelCatalogReady === false || probe.sessionReady === false) ? 'wait' : 'reuse';
  }
  return 'fail';
}

module.exports = {
  probeEnvironment,
  decideProbeAction,
};
