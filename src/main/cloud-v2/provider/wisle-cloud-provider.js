'use strict';

/**
 * Typed Wisle-Cloud Control-Plane HTTP Client (`CloudProvider` implementation).
 *
 * Serves both `Primary Cloud` and self-hosted `Other Cloud` origins:
 * - Routes every request through `ssrf-guard.pinnedFetch` (DNS-rebinding safe + no 3xx redirects).
 * - Enforces `assertNoTokenInUrl` (`JWT_IN_QUERY_FORBIDDEN`) and optional DPoP proofs.
 * - Injects `X-Wisle-Tenant-Id` (ONLY when `tenantId !== null`) and `X-Wisle-Space-Id`.
 * - Auto-negotiates `GET /api/v1/capabilities` (v2 vs v1 fallback on 404/501).
 * - Strictly validates every server response with `zod` (fail-closed on malformed payloads).
 */

const {
  TARGET_KINDS,
  canonicalizeOrigin,
  createDefaultCapabilities,
} = require('../../../shared/env-contract/target-ref');
const { createCloudError, errorCodeOf } = require('../../crypto-envelope');
const { z } = require('zod');
const { pinnedFetch } = require('../security/ssrf-guard');
const { assertNoTokenInUrl, createDpopProof } = require('../auth/oauth-pkce');
const {
  V1_BUNDLE_LIMITS,
  ServerInfoSchema,
  CapabilitiesV2ResponseSchema,
  AuthStatusSchema,
  SpacesResponseSchema,
  RuntimeStatusSchema,
  OfflineDirectorySchema,
  OfflineSnapshotSchema,
  ProbeResponseSchema,
  SwitchResponseSchema,
  SessionReadySchema,
  SessionExportSchema,
  DataPlaneTokenSchema,
  CreditsBalanceSchema,
  V1SubscriptionFallbackSchema,
  CreditsLedgerSchema,
  CreditHoldResponseSchema,
  CreditRedeemResponseSchema,
  ColdExportResponseSchema,
  unwrapJsonEnvelope,
  extractHttpError,
} = require('./wisle-cloud-schemas');

const DeviceChallengeSchema = z.object({
  challengeId: z.string().min(1),
  deviceId: z.string().min(1),
  nonce: z.string().min(1),
  messageToSign: z.string().min(1),
  expiresAtMs: z.number().int().positive(),
  keyFingerprint: z.string().min(1),
});

const DeviceRpcResponseSchema = z.object({
  result: z.unknown(),
}).strict();

/**
 * @typedef {import('./cloud-provider').CloudRequestContext} CloudRequestContext
 */

/**
 * Build authenticated request headers (DPoP/Bearer + optional tenant/space scope).
 * @param {object} params
 * @param {'GET' | 'POST'} params.method
 * @param {string} params.url
 * @param {CloudRequestContext} params.ctx
 * @param {string | undefined} params.spaceId
 * @param {Record<string, string> | undefined} params.extraHeaders
 * @param {boolean} params.hasBody
 * @param {{ privateKey: import('node:crypto').KeyObject, publicKey: import('node:crypto').KeyObject } | null} params.dpopPair
 */
function buildRequestHeaders({ method, url, ctx, spaceId, extraHeaders, hasBody, dpopPair }) {
  /** @type {Record<string, string>} */
  const headers = {
    Accept: 'application/json',
    ...(ctx.accessToken ? { Authorization: `${dpopPair ? 'DPoP' : 'Bearer'} ${ctx.accessToken}` } : {}),
    ...(extraHeaders || {}),
  };
  if (dpopPair && ctx.accessToken) {
    const { proof } = createDpopProof({
      htm: method,
      htu: url,
      privateKey: dpopPair.privateKey,
      publicKey: dpopPair.publicKey,
      accessToken: ctx.accessToken,
      nonce: ctx.dpopNonce,
    });
    headers.DPoP = proof;
  }
  if (typeof ctx.tenantId === 'string' && ctx.tenantId.trim().length > 0) {
    headers['X-Wisle-Tenant-Id'] = ctx.tenantId.trim();
  }
  const effectiveSpaceId = spaceId || ctx.spaceId;
  if (typeof effectiveSpaceId === 'string' && effectiveSpaceId.trim().length > 0) {
    headers['X-Wisle-Space-Id'] = effectiveSpaceId.trim();
  }
  if (hasBody) {
    headers['Content-Type'] = 'application/json';
  }
  return headers;
}

/**
 * Create a typed `WisleCloudProvider` speaking to `origin` over SSRF-hardened `pinnedFetch`.
 * @param {object} options
 * @param {string} [options.id]
 * @param {'primary-cloud' | 'other-cloud'} [options.kind]
 * @param {string} options.origin
 * @param {import('../security/ssrf-guard').SsrfPolicy} [options.ssrfPolicy]
 * @param {import('../security/ssrf-guard').DnsLookupFn} [options.dnsLookup]
 * @param {number} [options.timeoutMs]
 * @param {() => { privateKey: import('node:crypto').KeyObject, publicKey: import('node:crypto').KeyObject } | null} [options.getDpopKeyPair]
 * @param {(info: { reason: string, connectionId?: string, userId?: string, tenantId?: string | null }) => void} [options.onDeviceRevoked]
 */
function createWisleCloudProvider(options) {
  const origin = canonicalizeOrigin(options.origin);
  if (origin === 'local') {
    throw createCloudError('VALIDATION_ERROR', 'WisleCloudProvider origin cannot be "local"');
  }
  const kind = options.kind ?? TARGET_KINDS.PRIMARY_CLOUD;
  const id = options.id || (kind === TARGET_KINDS.PRIMARY_CLOUD ? 'wisle-cloud' : `self-hosted:${origin}`);
  const fetchOptions = {
    policy: options.ssrfPolicy || {},
    dnsLookup: options.dnsLookup,
    timeoutMs: options.timeoutMs,
  };

  /**
   * Perform an authenticated, SSRF-pinned JSON API request and validate with `schema`.
   * @template {import('zod').ZodTypeAny} S
   * @param {object} req
   * @param {'GET' | 'POST'} req.method
   * @param {string} req.pathname
   * @param {CloudRequestContext} req.ctx
   * @param {Record<string, unknown>} [req.body]
   * @param {string} [req.spaceId]
   * @param {Record<string, string>} [req.extraHeaders]
   * @param {S} req.schema
   * @param {Record<number, string>} [req.statusErrorMap]
   * @param {number} [req.timeoutMs]
   * @returns {Promise<import('zod').infer<S>>}
   */
  async function requestJson({ method, pathname, ctx, body, spaceId, extraHeaders, schema, statusErrorMap, timeoutMs }) {
    const url = `${origin}${pathname}`;
    assertNoTokenInUrl(url);

    const dpopPair = typeof options.getDpopKeyPair === 'function' ? options.getDpopKeyPair() : null;
    const headers = buildRequestHeaders({
      method,
      url,
      ctx,
      spaceId,
      extraHeaders,
      hasBody: body !== undefined,
      dpopPair,
    });
    const bodyStr = body !== undefined ? JSON.stringify(body) : null;

    const isBundle = /\/(?:export(?:-active|-cold)?|cold-export)$|\/runtime\/offline\?sessionId=/.test(pathname);
    const res = await pinnedFetch(url, { method, headers, body: bodyStr, signal: ctx.signal }, {
      ...fetchOptions,
      ...(isBundle ? { maxResponseBytes: V1_BUNDLE_LIMITS.maxUncompressedBytes } : {}),
      timeoutMs: options.timeoutMs ?? timeoutMs ?? (isBundle ? 60_000 : undefined),
    });

    if (!res.ok) {
      const errInfo = extractHttpError(res);
      if (res.status === 401 && errInfo.code === 'DEVICE_REVOKED') {
        options.onDeviceRevoked?.({
          reason: 'DEVICE_REVOKED',
          connectionId: ctx.connectionId,
          userId: ctx.userId,
          tenantId: ctx.tenantId ?? null,
        });
        throw createCloudError('DEVICE_REVOKED', errInfo.message, { status: 401 });
      }
      const mappedCode = statusErrorMap?.[res.status] || errInfo.code;
      throw createCloudError(mappedCode, errInfo.message, { status: res.status, serverCode: errInfo.code, details: errInfo.details });
    }

    /** @type {unknown} */
    let rawJson;
    try {
      rawJson = res.json();
    } catch {
      throw createCloudError('PROVIDER_SCHEMA_INVALID', `Endpoint ${pathname} returned non-JSON body`);
    }
    if (rawJson && typeof rawJson === 'object' && 'ok' in rawJson && rawJson.ok === false) {
      const info = extractHttpError(res);
      throw createCloudError(info.code, info.message, { status: res.status, details: info.details });
    }
    const parsed = schema.safeParse(unwrapJsonEnvelope(rawJson));
    if (!parsed.success) {
      throw createCloudError(
        'PROVIDER_SCHEMA_INVALID',
        `Endpoint ${pathname} failed schema validation: ${parsed.error.message}`,
      );
    }
    return parsed.data;
  }

  /** @param {CloudRequestContext} ctx */
  async function negotiateCapabilities(ctx) {
    try {
      const v2 = await requestJson({
        method: 'GET',
        pathname: '/api/v1/capabilities',
        ctx,
        schema: CapabilitiesV2ResponseSchema,
      });
      const flags = v2.capabilities || v2.features || {};
      const sessionReadMode = v2.sessionReadMode ?? flags.sessionReadMode
        ?? (flags.readOpen === true ? 'readOpen' : 'legacyFollow');
      return {
        apiVersion: v2.apiVersion || (v2.protocolVersion >= 2 ? 'v2' : 'v1'),
        tenantId: v2.tenantId ?? null,
        capabilities: {
          ...createDefaultCapabilities({
            protocolVersion: v2.protocolVersion,
            sessionReadMode,
            ...(typeof flags.ensureBlank === 'boolean' ? { ensureBlank: flags.ensureBlank } : {}),
            createSession: flags.createSession === true,
            stagedRead: flags.stagedRead === true,
            bots: flags.bots === true,
            worktrees: flags.worktrees === true,
            streamingTransfer: flags.streamingTransfer === true,
            creditsLedger: flags.creditsLedger === true || flags.creditHold === true,
            coldExport: flags.coldExport === true || flags.coldSnapshotExport === true,
            handoffCert: flags.handoffCert === true,
            executionSwitches: flags.executionSwitches === true,
          }),
          crossCloudSwitches: flags.crossCloudSwitches === true,
          peerDeviceSwitches: flags.peerDeviceSwitches === true,
          deviceTunnelRpc: flags.deviceTunnelRpc === true,
        },
        limits: v2.limits ?? V1_BUNDLE_LIMITS,
      };
    } catch (err) {
      const status = err && typeof err === 'object' && 'status' in err ? /** @type {{ status?: number }} */ (err).status : 0;
      if (status === 404 || status === 501) {
        return {
          apiVersion: 'v1',
          tenantId: null,
          capabilities: {
            ...createDefaultCapabilities({
              protocolVersion: 1,
              sessionReadMode: 'legacyFollow',
              stagedRead: false,
              bots: true,
              worktrees: false,
              streamingTransfer: false,
              creditsLedger: false,
              coldExport: false,
              handoffCert: false,
            }),
            crossCloudSwitches: false,
            peerDeviceSwitches: false,
            deviceTunnelRpc: false,
          },
          limits: V1_BUNDLE_LIMITS,
        };
      }
      throw err;
    }
  }

  const credentialsSchema = z.object({
    accessToken: z.string().min(1),
    refreshToken: z.string().min(1),
    expiresAtMs: z.number().int().positive(),
    user: z.object({ id: z.string().min(1) }),
    defaultSpace: z.object({ id: z.string().min(1) }),
  });
  const deviceSchema = z.object({
    id: z.string().min(1), deviceId: z.string().min(1), spaceId: z.string().min(1),
    ownerUserId: z.string().min(1), name: z.string(), alias: z.string().nullable(),
    platform: z.string(), online: z.boolean(), state: z.enum(['active', 'tombstone']),
    lastSeenAtMs: z.number().nullable(), status: z.string(),
    capabilities: z.array(z.string()),
    machineId: z.string().nullable().optional(),
    hostname: z.string().optional(),
    arch: z.string().optional(),
    clientVersion: z.string().optional(),
    protocolVersion: z.string().optional(),
    keyFingerprint: z.string().nullable().optional(),
    ed25519PublicKey: z.string().nullable().optional(),
    cloudShareEnabled: z.boolean().optional(),
    cloudSharing: z.boolean().optional(),
    shareCapabilities: z.array(z.string()).optional(),
    current: z.boolean().optional(),
    isCurrent: z.boolean().optional(),
  });

  /** @param {CloudRequestContext} ctx */
  async function getAuthStatus(ctx) {
    return await requestJson({ method: 'GET', pathname: '/api/v1/auth/me', ctx, schema: AuthStatusSchema });
  }

  /** @param {CloudRequestContext} ctx */
  async function listSpaces(ctx) {
    return await requestJson({ method: 'GET', pathname: '/api/v1/spaces', ctx, schema: SpacesResponseSchema });
  }

  /** @param {CloudRequestContext} ctx @param {string} spaceId @param {'wake' | 'status'} action */
  function runtimeRequest(ctx, spaceId, action) {
    const wake = action === 'wake';
    return requestJson({
      method: wake ? 'POST' : 'GET',
      pathname: `/api/v1/spaces/${encodeURIComponent(spaceId)}/runtime/${action}`,
      ctx, spaceId,
      // Cold launches have a dedicated server health window. Ordinary reads
      // should still fail quickly if an existing connection goes away.
      ...(wake ? { body: {}, timeoutMs: 60_000 } : {}),
      schema: RuntimeStatusSchema.refine(row => row.spaceId === spaceId, 'Unexpected runtime space'),
    });
  }

  /** @param {CloudRequestContext} ctx @param {string} spaceId */
  function getRuntimeStatus(ctx, spaceId) {
    return runtimeRequest(ctx, spaceId, 'status');
  }

  /** @param {CloudRequestContext} ctx @param {string} spaceId */
  async function ensureRuntimeAwake(ctx, spaceId) {
    try {
      return await runtimeRequest(ctx, spaceId, 'wake');
    } catch (error) {
      // A lost HTTP response need not mean the launch failed. Never replay
      // a write, or convert an explicit rejection into a success.
      if (ctx.signal?.aborted || (error instanceof Error && 'status' in error) ||
          !['SSRF_TIMEOUT', 'ECONNRESET', 'ETIMEDOUT'].includes(errorCodeOf(error))) throw error;
      const observed = await getRuntimeStatus(ctx, spaceId);
      if (observed.state !== 'running' && observed.state !== 'starting') throw error;
      return observed;
    }
  }

  /** @param {CloudRequestContext} ctx @param {string} spaceId */
  async function probeSpace(ctx, spaceId) {
    return await requestJson({
      method: 'GET',
      pathname: `/api/v1/spaces/${encodeURIComponent(spaceId)}/runtime/probe`,
      ctx,
      spaceId,
      schema: ProbeResponseSchema,
    });
  }

  /** @param {CloudRequestContext} ctx @param {string} spaceId @param {string} [sessionId] */
  async function readOffline(ctx, spaceId, sessionId) {
    const base = `/api/v1/spaces/${encodeURIComponent(spaceId)}/runtime/offline`;
    const data = sessionId
      ? await requestJson({ method: 'GET', pathname: base + '?sessionId=' + encodeURIComponent(sessionId),
          ctx, spaceId, schema: OfflineSnapshotSchema })
      : await requestJson({ method: 'GET', pathname: base, ctx, spaceId, schema: OfflineDirectorySchema });
    if (data.spaceId !== spaceId || data.tenantId !== ctx.tenantId ||
        (sessionId && (!('frame' in data) || data.frame.header.id !== sessionId))) {
      throw createCloudError('SESSION_TARGET_MISMATCH', 'Offline session does not match the selected account');
    }
    return data;
  }

  /**
   * One route builder for every stage. Scope and operation are also checked on
   * replies so a late response cannot certify the next switch in the same tab.
   * @param {CloudRequestContext} ctx
   * @param {string} opId
   * @param {'create'|'seal'|'prepare'|'commit'|'abort'|'status'} phase
   * @param {Record<string, unknown>} [body]
   */
  async function switchRequest(ctx, opId, phase, body) {
    const spaceId = ctx.spaceId;
    if (!spaceId || (body?.spaceId && body.spaceId !== spaceId) || !opId || opId === '.' || opId === '..') {
      throw createCloudError('SWITCH_SCOPE_REQUIRED', 'Switch requires matching space and operation identifiers');
    }
    const base = `/api/v1/spaces/${encodeURIComponent(spaceId)}/switches`;
    const op = `${base}/${encodeURIComponent(opId)}`;
    const result = await requestJson({
      method: phase === 'status' ? 'GET' : 'POST',
      pathname: phase === 'create' ? base : phase === 'status' ? op : `${op}/${phase}`,
      ctx, spaceId, body, schema: SwitchResponseSchema,
    });
    if (result.opId !== opId || (result.spaceId && result.spaceId !== spaceId)) {
      throw createCloudError('SWITCH_SCOPE_MISMATCH', 'Switch response did not match the requested operation');
    }
    return result;
  }

  /** @param {CloudRequestContext} ctx @param {Record<string, unknown>} payload */
  function createSwitch(ctx, payload) {
    return switchRequest(ctx, String(payload.operationId ?? ''), 'create', payload);
  }

  /** @param {CloudRequestContext} ctx @param {string} opId @param {Record<string, unknown>} payload */
  function sealSwitch(ctx, opId, payload) {
    return switchRequest(ctx, opId, 'seal', payload);
  }

  /** @param {CloudRequestContext} ctx @param {Record<string, unknown>} payload */
  function prepareSwitch(ctx, payload) {
    return switchRequest(ctx, String(payload.opId ?? payload.operationId ?? ''), 'prepare', payload);
  }

  /** @param {CloudRequestContext} ctx @param {string} opId @param {Record<string, unknown>} [payload] */
  function commitSwitch(ctx, opId, payload = {}) {
    return switchRequest(ctx, opId, 'commit', payload);
  }

  /** @param {CloudRequestContext} ctx @param {string} opId @param {Record<string, unknown>} [payload] */
  function abortSwitch(ctx, opId, payload = {}) {
    return switchRequest(ctx, opId, 'abort', payload);
  }

  /** @param {CloudRequestContext} ctx @param {string} opId */
  function getSwitchStatus(ctx, opId) {
    return switchRequest(ctx, opId, 'status');
  }

  /** @param {CloudRequestContext} ctx @param {string} sid @param {{operationId?: string, stagedRead?: boolean}} [opts] */
  async function getSessionReady(ctx, sid, opts = {}) {
    if (!ctx.spaceId || !sid) throw createCloudError('SWITCH_SCOPE_REQUIRED', 'Missing session scope');
    const query = new URLSearchParams();
    if (opts.operationId) query.set('operationId', opts.operationId);
    if (opts.stagedRead) query.set('stagedRead', 'true');
    const result = await requestJson({
      method: 'GET', ctx,
      pathname: `/api/v1/spaces/${encodeURIComponent(ctx.spaceId)}/sessions/${encodeURIComponent(sid)}/ready${query.size ? '?' + query : ''}`,
      schema: SessionReadySchema,
    });
    if (result.sessionId !== sid || result.spaceId !== ctx.spaceId || (opts.stagedRead && !result.stagedReadVerified)) {
      throw createCloudError('SWITCH_SCOPE_MISMATCH', 'Session scope was not verified');
    }
    return result;
  }

  /** @param {CloudRequestContext} ctx @param {string} sid @param {{switchOperationId?: string, freezeOperationId?: string, includeWorkspace?: boolean, activeOnly?: boolean}} [opts] */
  async function exportSession(ctx, sid, { activeOnly, ...body } = {}) {
    if (!ctx.spaceId || !sid) throw createCloudError('SWITCH_SCOPE_REQUIRED', 'Missing session scope');
    const result = await requestJson({
      method: 'POST', ctx, body,
      pathname: `/api/v1/spaces/${encodeURIComponent(ctx.spaceId)}/sessions/${encodeURIComponent(sid)}/${activeOnly ? 'export-active' : 'export'}`,
      schema: SessionExportSchema,
    });
    if (result.sessionId !== sid || result.spaceId !== ctx.spaceId) {
      throw createCloudError('SWITCH_SCOPE_MISMATCH', 'Export does not belong to the requested session');
    }
    return result;
  }

  /** @param {CloudRequestContext} ctx @param {string} spaceId @param {Record<string, unknown>} [req] */
  async function issueDataPlaneToken(ctx, spaceId, req = {}) {
    return await requestJson({
      method: 'POST',
      pathname: `/api/v1/spaces/${encodeURIComponent(spaceId)}/data-plane-token`,
      ctx,
      spaceId,
      body: req,
      schema: DataPlaneTokenSchema,
    });
  }

  /** @param {CloudRequestContext} ctx */
  async function getCreditsBalance(ctx) {
    try {
      return await requestJson({
        method: 'GET',
        pathname: '/api/v1/credits/balance' + (ctx.spaceId ? '?spaceId=' + encodeURIComponent(ctx.spaceId) : ''),
        ctx,
        schema: CreditsBalanceSchema,
      });
    } catch (err) {
      const status = err && typeof err === 'object' && 'status' in err ? /** @type {{ status?: number }} */ (err).status : 0;
      if (status === 404 || status === 501) {
        const sub = await requestJson({
          method: 'GET',
          pathname: '/api/v1/billing/subscription',
          ctx,
          schema: V1SubscriptionFallbackSchema,
        });
        const rem = Math.floor(sub.remainingCredits ?? 0);
        return {
          currency: 'milliCredits',
          cycleId: null,
          cycleGrantRemaining: rem,
          prepaidRemaining: 0,
          heldMilliCredits: 0,
          totalAvailable: rem,
          overrunReceivable: 0,
          frozen: sub.status === 'frozen' || sub.status === 'exhausted',
          readOnlyFallback: true,
        };
      }
      throw err;
    }
  }

  /** @param {CloudRequestContext} ctx @param {{ cursor?: string, limit?: number }} [query] */
  async function getCreditsLedger(ctx, query = {}) {
    const qs = new URLSearchParams();
    if (ctx.spaceId) qs.set('spaceId', ctx.spaceId);
    if (query.cursor) qs.set(/^\d+$/.test(query.cursor) ? 'offset' : 'cursor', query.cursor);
    if (typeof query.limit === 'number') qs.set('limit', String(query.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return await requestJson({
      method: 'GET',
      pathname: `/api/v1/credits/ledger${suffix}`,
      ctx,
      schema: CreditsLedgerSchema,
    });
  }

  /** @param {CloudRequestContext} ctx @param {{ opId: string, estimatedMilliCredits?: number, amountMilliCredits?: number, purpose?: string, reason?: string, spaceId?: string, cycleId?: string, idempotencyKey?: string }} req */
  async function createCreditHold(ctx, req) {
    const amountMilliCredits = req.amountMilliCredits ?? req.estimatedMilliCredits;
    const idempotencyKey = req.idempotencyKey ?? req.opId;
    const payload = {
      ...req,
      ...(amountMilliCredits !== undefined ? { amountMilliCredits } : {}),
      ...(req.opId ? { operationId: req.opId } : {}),
      ...(req.purpose && !req.reason ? { reason: req.purpose } : {}),
      ...(req.spaceId || ctx.spaceId ? { spaceId: req.spaceId || ctx.spaceId } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
    };
    return await requestJson({
      method: 'POST',
      pathname: '/api/v1/credits/holds',
      ctx,
      body: payload,
      extraHeaders: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined,
      schema: CreditHoldResponseSchema,
      statusErrorMap: {
        402: 'INSUFFICIENT_CREDITS',
        409: 'CREDIT_HOLD_CONFLICT',
      },
    });
  }

  /** @param {CloudRequestContext} ctx @param {string} holdId @param {{ actualMilliCredits: number, idempotencyKey?: string, reason?: string }} req */
  async function settleCreditHold(ctx, holdId, req) {
    return await requestJson({
      method: 'POST',
      pathname: `/api/v1/credits/holds/${encodeURIComponent(holdId)}/settle`,
      ctx,
      body: req,
      extraHeaders: req.idempotencyKey ? { 'Idempotency-Key': req.idempotencyKey } : undefined,
      schema: CreditHoldResponseSchema,
      statusErrorMap: {
        402: 'INSUFFICIENT_CREDITS',
        409: 'CREDIT_HOLD_CONFLICT',
      },
    });
  }

  /** @param {CloudRequestContext} ctx @param {string} holdId @param {{ reason?: string, idempotencyKey?: string }} req */
  async function refundCreditHold(ctx, holdId, req) {
    return await requestJson({
      method: 'POST',
      pathname: `/api/v1/credits/holds/${encodeURIComponent(holdId)}/refund`,
      ctx,
      body: req,
      extraHeaders: req.idempotencyKey ? { 'Idempotency-Key': req.idempotencyKey } : undefined,
      schema: CreditHoldResponseSchema,
      statusErrorMap: {
        409: 'CREDIT_HOLD_CONFLICT',
      },
    });
  }

  /** @param {CloudRequestContext} ctx @param {string} code */
  async function redeemCreditCode(ctx, code) {
    return await requestJson({
      method: 'POST',
      pathname: '/api/v1/credits/redeem',
      ctx,
      body: { code, spaceId: ctx.spaceId ?? undefined },
      schema: CreditRedeemResponseSchema,
      statusErrorMap: {
        409: 'CREDIT_CODE_ALREADY_REDEEMED',
      },
    });
  }

  /** @param {CloudRequestContext} ctx @param {string} spaceId @param {{ format?: string, entityId?: string, sessionId?: string, switchOperationId?: string, freezeOperationId?: string, includeWorkspace?: boolean }} [req] */
  async function requestColdExport(ctx, spaceId, req = {}) {
    const sid = req.sessionId || req.entityId;
    const pathname = sid
      ? `/api/v1/spaces/${encodeURIComponent(spaceId)}/sessions/${encodeURIComponent(sid)}/export-cold`
      : `/api/v1/spaces/${encodeURIComponent(spaceId)}/cold-export`;
    return await requestJson({
      method: 'POST',
      pathname,
      ctx,
      spaceId,
      body: req,
      schema: ColdExportResponseSchema,
      statusErrorMap: {
        402: 'INSUFFICIENT_CREDITS',
        404: 'COLD_EXPORT_UNSUPPORTED',
        429: 'COLD_EXPORT_RATE_LIMITED',
        501: 'COLD_EXPORT_UNSUPPORTED',
      },
    });
  }

  return {
    id,
    kind,
    origin,
    negotiateCapabilities,
    getAuthStatus,
    listSpaces,
    /** @param {CloudRequestContext} [ctx] */
    getServerInfo(ctx = { accessToken: '' }) {
      return requestJson({ method: 'GET', pathname: '/api/v1/server-info', ctx, schema: ServerInfoSchema });
    },
    /** @param {{ code: string, codeVerifier: string, redirectUri: string, clientId: string }} params */
    exchangeAuthorizationCode(params) {
      return requestJson({
        method: 'POST', pathname: '/api/v1/auth/oauth/token', ctx: { accessToken: '' },
        body: { grantType: 'authorization_code', code: params.code, codeVerifier: params.codeVerifier, redirectUri: params.redirectUri, clientId: params.clientId },
        schema: credentialsSchema,
      });
    },
    /** @param {string} usernameOrEmail @param {string} password */
    login(usernameOrEmail, password) {
      return requestJson({
        method: 'POST', pathname: '/api/v1/auth/login', ctx: { accessToken: '' },
        body: { usernameOrEmail, password }, schema: credentialsSchema,
      });
    },
    /** @param {string} refreshToken @param {Partial<CloudRequestContext>} [meta] */
    refresh(refreshToken, meta = {}) {
      return requestJson({
        method: 'POST', pathname: '/api/v1/auth/oauth/token',
        ctx: {
          accessToken: '',
          connectionId: meta.connectionId,
          userId: meta.userId,
          tenantId: meta.tenantId ?? null,
          spaceId: meta.spaceId ?? null,
          signal: meta.signal,
        },
        body: { grantType: 'refresh_token', refreshToken }, schema: credentialsSchema,
      });
    },
    /** @param {CloudRequestContext} ctx @param {string|null} [refreshToken] */
    logout(ctx, refreshToken) {
      return requestJson({
        method: 'POST', pathname: '/api/v1/auth/logout', ctx,
        body: refreshToken ? { refreshToken } : {}, schema: z.object({ loggedOut: z.literal(true) }),
      });
    },
    /** @param {CloudRequestContext} ctx */
    async listDevices(ctx) {
      if (!ctx.spaceId) throw createCloudError('SPACE_ID_REQUIRED', 'Select a space first');
      const result = await requestJson({
        method: 'GET', pathname: `/api/v1/devices?spaceId=${encodeURIComponent(ctx.spaceId)}`, ctx,
        schema: z.object({ items: z.array(deviceSchema) }),
      });
      return result.items.filter((d) => d.spaceId === ctx.spaceId && d.ownerUserId === ctx.userId && d.state === 'active');
    },
    /** @param {CloudRequestContext} ctx @param {Record<string, unknown>} payload */
    async registerDevice(ctx, payload) {
      const spaceId = typeof payload.spaceId === 'string' && payload.spaceId.trim() ? payload.spaceId.trim() : ctx.spaceId;
      const body = {
        ...payload,
        ...(spaceId ? { spaceId } : {}),
        protocolVersion: typeof payload.protocolVersion === 'string' && payload.protocolVersion.trim()
          ? payload.protocolVersion.trim()
          : '1.0',
      };
      // `deviceSchema` omits `deviceSecret`, so Zod strips it before returning.
      return requestJson({
        method: 'POST', pathname: '/api/v1/devices/register', ctx, spaceId: spaceId ?? undefined,
        body, schema: deviceSchema,
      });
    },
    /** @param {CloudRequestContext} ctx @param {string} deviceId */
    async createDeviceChallenge(ctx, deviceId) {
      const challenge = await requestJson({
        method: 'POST', pathname: `/api/v1/devices/${encodeURIComponent(deviceId)}/challenge`, ctx,
        body: {}, schema: DeviceChallengeSchema,
      });
      if (challenge.deviceId !== deviceId) {
        throw createCloudError('DEVICE_MISMATCH', 'Device challenge did not match the requested device');
      }
      return challenge;
    },
    /** @param {CloudRequestContext} ctx @param {string} deviceId @param {{ rpcId?: string, method: string, params?: unknown, sessionId?: string, timeoutMs?: number, standingGrantId?: string | null }} body */
    async dispatchDeviceRpc(ctx, deviceId, body) {
      const httpTimeoutMs = typeof body.timeoutMs === 'number' && body.timeoutMs > 0
        ? Math.max(15_000, body.timeoutMs + 5_000)
        : undefined;
      return requestJson({
        method: 'POST', pathname: `/api/v1/devices/${encodeURIComponent(deviceId)}/rpc`, ctx,
        body: { ...body, params: body.params ?? {} },
        schema: DeviceRpcResponseSchema,
        ...(httpTimeoutMs ? { timeoutMs: httpTimeoutMs } : {}),
      });
    },
    /** @param {CloudRequestContext} ctx @param {string} deviceId */
    async revokeDevice(ctx, deviceId) {
      return requestJson({
        method: 'POST', pathname: `/api/v1/devices/${encodeURIComponent(deviceId)}/revoke`, ctx,
        body: {}, schema: deviceSchema,
      });
    },
    /** @param {CloudRequestContext} ctx @param {string} botId */
    async getBotPlacement(ctx, botId) {
      if (!ctx.spaceId) throw createCloudError('SPACE_ID_REQUIRED', 'Missing team space');
      const body = await requestJson({
        method: 'GET', pathname: `/api/v1/spaces/${encodeURIComponent(ctx.spaceId)}/bots/${encodeURIComponent(botId)}`,
        ctx, schema: z.object({ placement: z.record(z.string(), z.unknown()) }),
      });
      return body.placement;
    },
    getRuntimeStatus,
    ensureRuntimeAwake,
    probeSpace,
    readOffline,
    createSwitch,
    sealSwitch,
    prepareSwitch,
    abortSwitch,
    getSessionReady,
    exportSession,
    commitSwitch,
    getSwitchStatus,
    issueDataPlaneToken,
    getCreditsBalance,
    getCreditsLedger,
    /** @param {CloudRequestContext} ctx @param {string} holdId */
    getCreditHold(ctx, holdId) {
      return requestJson({
        method: 'GET', ctx, pathname: '/api/v1/credits/holds/' + encodeURIComponent(holdId),
        schema: CreditHoldResponseSchema,
      });
    },
    createCreditHold,
    settleCreditHold,
    refundCreditHold,
    redeemCreditCode,
    requestColdExport,
  };
}

module.exports = {
  createWisleCloudProvider,
};
