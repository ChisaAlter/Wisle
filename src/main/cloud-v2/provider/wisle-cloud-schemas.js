'use strict';

/**
 * Zod wire-contract schemas & envelope helpers for `WisleCloudProvider`.
 *
 * Accepts BOTH live Wisle-Cloud v2 `{ ok: true, data }` JSON envelopes and flat
 * v1/test payloads, normalizing every response fail-closed to canonical types.
 */

const { z } = require('zod');

const ServerInfoSchema = z.object({
  name: z.string().optional(),
  serverName: z.string().optional(),
  serverMode: z.string().optional(),
  authMethods: z.array(z.string()).optional(),
  oauth: z.object({
    enabled: z.boolean().optional(),
    authorizationEndpoint: z.string().optional(),
    tokenEndpoint: z.string().optional(),
  }).passthrough().optional(),
}).passthrough();

const V1_BUNDLE_LIMITS = Object.freeze({
  maxBundleBytes: 50 * 1024 * 1024,
  maxUncompressedBytes: 100 * 1024 * 1024,
  maxProxyBodyBytes: 10 * 1024 * 1024,
});

const ProtocolVersionSchema = z.union([
  z.number().int().min(1),
  z.string().regex(/^[1-9]\d*(?:\.\d+)*$/).transform((s) => Number.parseInt(s, 10)),
]);

const CapabilitiesFeatureFlagsSchema = z.object({
  sessionReadMode: z.enum(['readOpen', 'legacyFollow']).optional(),
  readOpen: z.boolean().optional(),
  createSession: z.boolean().optional(),
  ensureBlank: z.boolean().optional(),
  stagedRead: z.boolean().optional(),
  bots: z.boolean().optional(),
  worktrees: z.boolean().optional(),
  streamingTransfer: z.boolean().optional(),
  creditsLedger: z.boolean().optional(),
  creditHold: z.boolean().optional(),
  coldExport: z.boolean().optional(),
  coldSnapshotExport: z.boolean().optional(),
  handoffCert: z.boolean().optional(),
  executionSwitches: z.boolean().optional(),
  crossCloudSwitches: z.boolean().optional(),
  peerDeviceSwitches: z.boolean().optional(),
  deviceTunnelRpc: z.boolean().optional(),
  scopedDataPlaneToken: z.boolean().optional(),
  tenantIsolation: z.boolean().optional(),
});

const CapabilitiesV2ResponseSchema = z.object({
  apiVersion: z.enum(['v1', 'v2']).optional(),
  protocolVersion: ProtocolVersionSchema.default(2),
  sessionReadMode: CapabilitiesFeatureFlagsSchema.shape.sessionReadMode,
  tenantId: z.string().min(1).nullable().optional(),
  capabilities: CapabilitiesFeatureFlagsSchema.optional(),
  features: CapabilitiesFeatureFlagsSchema.optional(),
  limits: z.object({
    maxBundleBytes: z.number().int().positive(),
    maxUncompressedBytes: z.number().int().positive(),
    maxProxyBodyBytes: z.number().int().positive().optional(),
  }).optional(),
}).refine((val) => Boolean(val.capabilities || val.features), {
  message: 'Capabilities response must contain capabilities or features object',
});

// Uploaded avatars are public files on the account origin. Bad profile data
// must neither prevent login nor direct the renderer to another host.
const AvatarPathSchema = z.string().regex(/^\/api\/v1\/auth\/avatars\/[a-z0-9_-]+\.(?:png|jpe?g|webp)$/i)
  .nullish().catch(null);

const AuthStatusFlatSchema = z.object({
  accountHubSpaceId: z.string().min(1).nullable().optional(),
  userId: z.string().min(1),
  email: z.string().optional(),
  displayName: z.string().optional(),
  avatarUrl: AvatarPathSchema,
  tenantId: z.string().min(1).nullable().optional(),
  authEpoch: z.number().int().nonnegative().optional(),
});

const AuthStatusLiveSchema = z.object({
  accountHubSpaceId: z.string().min(1).nullable().optional(),
  user: z.object({
    id: z.string().min(1),
    email: z.string().nullable().optional(),
    displayName: z.string().nullable().optional(),
    avatarUrl: AvatarPathSchema,
    tenantId: z.string().min(1).nullable().optional(),
    authEpoch: z.number().int().nonnegative().optional(),
  }),
}).transform((val) => ({
  userId: val.user.id,
  ...(val.accountHubSpaceId ? { accountHubSpaceId: val.accountHubSpaceId } : {}),
  ...(val.user.avatarUrl ? { avatarUrl: val.user.avatarUrl } : {}),
  ...(val.user.email ? { email: val.user.email } : {}),
  ...(val.user.displayName ? { displayName: val.user.displayName } : {}),
  tenantId: val.user.tenantId ?? null,
  ...(val.user.authEpoch !== undefined ? { authEpoch: val.user.authEpoch } : {}),
}));

const AuthStatusSchema = z.union([AuthStatusFlatSchema, AuthStatusLiveSchema]);

const SpaceSummarySchema = z.object({
  role: z.string().optional(),
  kind: z.string().optional(),
  ownerUserId: z.string().min(1).optional(),
  id: z.string().min(1),
  name: z.string().min(1),
  status: z.string().min(1).optional(),
  tenantId: z.string().min(1).nullable().optional(),
});

const SpacesResponseSchema = z.union([
  z.object({ spaces: z.array(SpaceSummarySchema) }),
  z.object({ items: z.array(SpaceSummarySchema) }).transform(({ items }) => ({ spaces: items })),
  z.array(SpaceSummarySchema).transform((spaces) => ({ spaces })),
]);

const RuntimeStatusSchema = z.object({
  spaceId: z.string().min(1),
  state: z.enum(['running', 'starting', 'stopped', 'sleeping', 'frozen', 'error']),
  executionMode: z.string().optional(),
  runnerId: z.string().optional(),
  protocolVersion: z.number().int().min(1).optional(),
  endpointUrl: z.string().min(1).optional(),
});

const OfflineScope = z.object({
  spaceId: z.string().min(1), tenantId: z.string().min(1),
  wakeAvoided: z.literal(true), billedMilliCredits: z.literal(0),
});
const offlineId = z.string().min(1).max(128);
const OfflineDirectorySchema = OfflineScope.extend({
  sessions: z.array(z.object({ sessionId: offlineId, workspaceId: offlineId.optional() }).passthrough()),
  workspace: z.object({
    items: z.array(z.object({ workspaceId: offlineId, sessionIds: z.array(offlineId) }).passthrough()),
    archivedSessionIds: z.array(offlineId), pinnedSessionIds: z.array(offlineId).optional(),
  }),
});
const OfflineSnapshotSchema = OfflineScope.extend({
  frame: z.object({
    type: z.literal('snapshot'), header: z.object({ id: offlineId, version: z.literal(4) }).passthrough(),
    cursor: z.number().int().min(-1), projections: z.object({}).passthrough(),
    records: z.array(z.object({ type: z.literal('event'), event: z.object({ seq: z.number().int().nonnegative() }).passthrough() })),
    hasMore: z.literal(false), assistantStream: z.object({}).passthrough(),
  }).refine(frame => frame.cursor === frame.records.length - 1 &&
    frame.records.every(({ event }, index) => event.seq === index), 'Incomplete session snapshot'),
});

const ProbeResponseSchema = z.object({
  state: z.enum(['ready', 'waiting', 'failed']),
  runtimeState: z.enum(['running', 'starting', 'stopped', 'sleeping', 'frozen', 'error']).optional(),
  compatible: z.boolean(),
  protocolVersion: ProtocolVersionSchema,
  sessionReadMode: z.enum(['readOpen', 'legacyFollow']).optional(),
  capabilities: CapabilitiesFeatureFlagsSchema.optional(),
  modelIds: z.array(z.string()).optional(),
  modelCatalogReady: z.boolean().optional(),
  defaultModelId: z.string().min(1).nullable().optional(),
  isolationClass: z.string().optional(),
  reasonCode: z.string().nullable().optional(),
  spaceId: z.string().min(1).optional(),
  tenantId: z.string().min(1).nullable().optional(),
}).transform((val) => ({
  state: val.state,
  ...(val.runtimeState ? { runtimeState: val.runtimeState } : {}),
  compatible: val.compatible,
  protocolVersion: val.protocolVersion,
  sessionReadMode: val.sessionReadMode ?? val.capabilities?.sessionReadMode,
  capabilities: val.capabilities,
  modelIds: val.modelIds,
  modelCatalogReady: val.modelCatalogReady,
  defaultModelId: val.defaultModelId ?? null,
  isolationClass: val.isolationClass,
  reasonCode: val.reasonCode ?? undefined,
  ...(val.spaceId ? { spaceId: val.spaceId } : {}),
  ...(val.tenantId !== undefined ? { tenantId: val.tenantId } : {}),
}));

const SwitchState = z.enum(['REQUESTED', 'FREEZING', 'SEALED', 'PREPARED', 'COMMITTED', 'ABORTED']);
const ActivationSchema = z.object({
  status: z.enum(['activated', 'not-required', 'pending', 'failed']),
  botStateStatus: z.string().optional(),
  everActivated: z.boolean().optional(),
});
const FlatSwitchSchema = z.object({
  opId: z.string().min(1),
  status: SwitchState,
  spaceId: z.string().optional(),
  serverEpoch: z.number().int().nonnegative().optional(),
  rootDigest: z.string().min(1).optional(),
  activation: ActivationSchema.optional(),
  cloudEverActivated: z.boolean().optional(),
}).passthrough();

const ScopedSwitchSchema = z.object({
  switch: z.object({
    operationId: z.string().min(1),
    state: SwitchState,
    spaceId: z.string().min(1),
    resourceId: z.string().min(1),
    resourceKind: z.enum(['session', 'bot']),
    sourceEpoch: z.number().int().positive(),
    serverEpoch: z.number().int().positive().nullable(),
    rootDigest: z.string().nullable(),
    preallocatedTargetIds: z.object({ rawSessionId: z.string().optional() }).passthrough(),
    activationStatus: ActivationSchema.shape.status.nullable(),
    botStateStatus: z.string().nullable(),
    activatedAtMs: z.number().int().nonnegative().nullable(),
  }).passthrough(),
  activation: ActivationSchema.optional(),
  cleanupPending: z.boolean().optional(),
  replayed: z.boolean().optional(),
  leaseEpoch: z.number().int().positive().optional(),
}).transform(({ switch: row, ...meta }) => ({
  ...row,
  opId: row.operationId,
  status: row.state,
  serverEpoch: row.serverEpoch ?? undefined,
  rootDigest: row.rootDigest ?? undefined,
  leaseEpoch: meta.leaseEpoch ?? (row.state === 'COMMITTED' ? row.sourceEpoch + 1 : undefined),
  activation: row.activationStatus
    ? { status: row.activationStatus, botStateStatus: row.botStateStatus ?? undefined }
    : meta.activation,
  cloudEverActivated: row.activationStatus === 'activated' ||
    (row.activatedAtMs != null && row.activationStatus !== 'not-required') || meta.activation?.everActivated === true,
  cleanupPending: meta.cleanupPending,
  replayed: meta.replayed,
}));

const SwitchResponseSchema = z.union([ScopedSwitchSchema, FlatSwitchSchema]);
const SessionReadySchema = z.object({
  sessionId: z.string().min(1),
  spaceId: z.string().min(1),
  ready: z.boolean(),
  state: z.enum(['ready', 'waiting', 'failed']),
  stagedReadVerified: z.boolean().optional(),
  reasonCode: z.string().nullable().optional(),
  modelSelection: z.object({ provider: z.string(), model: z.string() }).nullable(),
  appliedSeq: z.number().int(),
  rootDigest: z.string().nullable().optional(),
  botStateReady: z.boolean().optional(),
}).passthrough();
const SessionExportSchema = z.object({
  bundleId: z.string().min(1),
  bundleSha256: z.string().regex(/^[0-9a-f]{64}$/),
  byteSize: z.number().int().nonnegative(),
}).passthrough();

const DataPlaneTokenSchema = z.object({
  token: z.string().min(1),
  tokenType: z.enum(['Bearer', 'DPoP']).default('Bearer'),
  aud: z.string().min(1).optional(),
  audience: z.string().min(1).optional(),
  scope: z.string().min(1).optional(),
  endpoint: z.string().min(1).optional(),
  jti: z.string().min(1).optional(),
  tenantId: z.string().min(1).optional(),
  spaceId: z.string().min(1).optional(),
  ttlSec: z.number().int().positive().optional(),
  expiresAtMs: z.number().int().positive(),
  gatewayUrl: z.string().min(1).optional(),
}).refine((v) => Boolean(v.aud || v.audience), {
  message: 'Data-plane token must include aud or audience',
}).transform((v) => ({
  token: v.token,
  tokenType: v.tokenType,
  aud: v.aud ?? v.audience ?? 'wisle-data-plane',
  scope: v.scope ?? v.endpoint ?? '/api',
  expiresAtMs: v.expiresAtMs,
  ...(v.jti ? { jti: v.jti } : {}),
  ...(v.tenantId ? { tenantId: v.tenantId } : {}),
  ...(v.spaceId ? { spaceId: v.spaceId } : {}),
  ...(v.ttlSec !== undefined ? { ttlSec: v.ttlSec } : {}),
  ...(v.gatewayUrl ? { gatewayUrl: v.gatewayUrl } : {}),
}));

const CreditsBalanceFlatSchema = z.object({
  currency: z.string().default('milliCredits'),
  cycleId: z.string().min(1).nullable().optional(),
  cycleGrantRemaining: z.number().int().nonnegative(),
  prepaidRemaining: z.number().int().nonnegative(),
  heldMilliCredits: z.number().int().nonnegative().default(0),
  totalAvailable: z.number().int().nonnegative(),
  overrunReceivable: z.number().int().nonnegative().default(0),
  frozen: z.boolean().default(false),
  readOnlyFallback: z.boolean().optional(),
});

const CreditsBalanceLiveSchema = z.object({
  tenantId: z.string().min(1).optional(),
  spaceId: z.string().min(1).nullable().optional(),
  planId: z.string().min(1).optional(),
  cycleId: z.string().min(1).nullable().optional(),
  cycleResetAtMs: z.number().int().nonnegative().optional(),
  availableMilliCredits: z.number().int().nonnegative(),
  heldMilliCredits: z.number().int().nonnegative().default(0),
  cycleGrantedMilliCredits: z.number().int().nonnegative().optional(),
  cycleUsedMilliCredits: z.number().int().nonnegative().optional(),
  cycleRemainingMilliCredits: z.number().int().nonnegative(),
  prepaidMilliCredits: z.number().int().nonnegative(),
  overrunMilliCredits: z.number().int().nonnegative().default(0),
  unmeteredFallbackAllowed: z.boolean().optional(),
}).transform((v) => ({
  currency: 'milliCredits',
  cycleId: v.cycleId ?? null,
  cycleGrantRemaining: v.cycleRemainingMilliCredits,
  cycleGranted: v.cycleGrantedMilliCredits,
  cycleUsed: v.cycleUsedMilliCredits,
  prepaidRemaining: v.prepaidMilliCredits,
  heldMilliCredits: v.heldMilliCredits,
  totalAvailable: v.availableMilliCredits,
  overrunReceivable: v.overrunMilliCredits,
  frozen: v.overrunMilliCredits > 0,
  ...(v.cycleResetAtMs !== undefined ? { cycleResetAtMs: v.cycleResetAtMs } : {}),
  ...(v.planId ? { planId: v.planId } : {}),
}));

const CreditsBalanceSchema = z.union([CreditsBalanceFlatSchema, CreditsBalanceLiveSchema]);

const V1SubscriptionFallbackSchema = z.object({
  plan: z.string().optional(),
  status: z.string().optional(),
  remainingCredits: z.number().nonnegative().optional(),
});

const CreditsLedgerFlatSchema = z.object({
  entries: z.array(z.object({
    id: z.string().min(1),
    account: z.string().min(1),
    amountSigned: z.number().int(),
    opId: z.string().nullable().optional(),
    reason: z.string().min(1),
    entryKind: z.string().optional(),
    createdAtMs: z.number().int().nonnegative(),
  })),
  nextCursor: z.string().nullable().optional(),
});

const CreditsLedgerLiveSchema = z.object({
  tenantId: z.string().min(1).optional(),
  total: z.number().int().nonnegative().optional(),
  nextCursor: z.string().nullable().optional(),
  items: z.array(z.object({
    entryId: z.string().min(1),
    entryKind: z.string().min(1),
    availableDeltaMilliCredits: z.number().int().optional(),
    holdId: z.string().nullable().optional(),
    description: z.string().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    createdAtMs: z.number().int().nonnegative(),
    postings: z.array(z.object({
      postingId: z.string().min(1).optional(),
      accountId: z.string().min(1),
      accountKind: z.string().optional(),
      tenantId: z.string().min(1).optional(),
      amountSigned: z.number().int(),
      balanceAfter: z.number().int().optional(),
    })).default([]),
  })),
}).transform((v) => ({
  entries: v.items.map((item) => {
    const available = item.postings.filter((p) =>
      (!v.tenantId || !p.tenantId || p.tenantId === v.tenantId) &&
      ['cycle_grant', 'prepaid_wallet'].includes(p.accountKind ?? p.accountId.split(':')[0]));
    return {
      id: item.entryId,
      account: available[0]?.accountId ?? item.entryKind,
      amountSigned: item.availableDeltaMilliCredits ?? available.reduce((n, p) => n + p.amountSigned, 0),
      opId: item.holdId ?? (typeof item.metadata?.operationId === 'string' ? item.metadata.operationId : null),
      reason: item.description || item.entryKind,
      entryKind: item.entryKind,
      createdAtMs: item.createdAtMs,
    };
  }),
  nextCursor: v.nextCursor ?? null,
  total: v.total ?? v.items.length,
  items: v.items,
}));

const CreditsLedgerSchema = z.union([CreditsLedgerFlatSchema, CreditsLedgerLiveSchema]);

const CreditHoldFlatSchema = z.object({
  holdId: z.string().min(1),
  opId: z.string().min(1),
  status: z.enum(['HELD', 'SETTLED', 'REFUNDED', 'EXPIRED']),
  amountMilliCredits: z.number().int().nonnegative(),
  cycleId: z.string().min(1).nullable().optional(),
  version: z.number().int().nonnegative().optional(),
  refundReceiptId: z.string().min(1).nullable().optional(),
  settledMilliCredits: z.number().int().nonnegative().optional(),
  refundedMilliCredits: z.number().int().nonnegative().optional(),
  overrunMilliCredits: z.number().int().nonnegative().optional(),
  replayed: z.boolean().optional(),
});

const CreditHoldLiveEnvelopeSchema = z.object({
  hold: z.object({
    holdId: z.string().min(1),
    operationId: z.string().min(1).nullable().optional(),
    expiresAtMs: z.number().int().optional(),
    status: z.enum(['HELD', 'SETTLED', 'REFUNDED', 'EXPIRED']),
    amountMilliCredits: z.number().int().nonnegative(),
    cycleId: z.string().min(1).nullable().optional(),
    version: z.number().int().nonnegative().optional(),
    refundReceiptId: z.string().min(1).nullable().optional(),
    settledMilliCredits: z.number().int().nonnegative().optional(),
    refundedMilliCredits: z.number().int().nonnegative().optional(),
    overrunMilliCredits: z.number().int().nonnegative().optional(),
  }),
  entryId: z.string().min(1).optional(),
  refundReceiptId: z.string().min(1).nullable().optional(),
  replayed: z.boolean().optional(),
}).transform((v) => ({
  holdId: v.hold.holdId,
  opId: v.hold.operationId ?? v.hold.holdId,
  status: v.hold.status,
  expiresAtMs: v.hold.expiresAtMs,
  amountMilliCredits: v.hold.amountMilliCredits,
  cycleId: v.hold.cycleId ?? null,
  version: v.hold.version,
  refundReceiptId: v.refundReceiptId ?? v.hold.refundReceiptId ?? null,
  settledMilliCredits: v.hold.settledMilliCredits,
  refundedMilliCredits: v.hold.refundedMilliCredits,
  overrunMilliCredits: v.hold.overrunMilliCredits,
  replayed: v.replayed === true,
}));

const CreditHoldResponseSchema = z.union([CreditHoldFlatSchema, CreditHoldLiveEnvelopeSchema]);

const CreditRedeemFlatSchema = z.object({
  redeemed: z.boolean(),
  creditedMilliCredits: z.number().int().nonnegative(),
  receiptId: z.string().min(1),
});

const CreditRedeemLiveSchema = z.object({
  entryId: z.string().min(1),
  amountMilliCredits: z.number().int().nonnegative(),
  overrunRepaidMilliCredits: z.number().int().nonnegative().optional(),
  replayed: z.boolean().optional(),
}).transform((v) => ({
  redeemed: true,
  creditedMilliCredits: v.amountMilliCredits,
  receiptId: v.entryId,
  ...(v.overrunRepaidMilliCredits !== undefined ? { overrunRepaidMilliCredits: v.overrunRepaidMilliCredits } : {}),
}));

const CreditRedeemResponseSchema = z.union([CreditRedeemFlatSchema, CreditRedeemLiveSchema]);

const ColdExportFlatSchema = z.object({
  exportId: z.string().min(1),
  snapshotDigest: z.string().regex(/^[0-9a-f]{64}$/),
  downloadUrl: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  expiresAtMs: z.number().int().positive(),
  fromColdStorage: z.boolean().optional(),
  wakeAvoided: z.boolean().optional(),
  billedMilliCredits: z.number().int().nonnegative().optional(),
}).refine((val) => val.fromColdStorage === true || val.wakeAvoided === true, {
  message: 'Cold export must confirm cold storage / wakeAvoided',
});

const ColdExportLiveSchema = z.object({
  coldSnapshot: z.literal(true),
  wakeAvoided: z.literal(true),
  billedMilliCredits: z.literal(0),
  tenantId: z.string().min(1).optional(),
  bundle: z.object({
    bundleId: z.string().min(1),
    bundleSha256: z.string().regex(/^[0-9a-f]{64}$/),
    byteSize: z.number().int().nonnegative(),
    createdAtMs: z.number().int().nonnegative(),
  }).passthrough(),
}).transform((v) => ({
  exportId: v.bundle.bundleId,
  snapshotDigest: v.bundle.bundleSha256,
  downloadUrl: `inline://cold-bundle/${v.bundle.bundleId}`,
  sizeBytes: v.bundle.byteSize,
  expiresAtMs: v.bundle.createdAtMs + 3_600_000,
  fromColdStorage: true,
  wakeAvoided: true,
  billedMilliCredits: 0,
  bundle: v.bundle,
}));

const ColdExportResponseSchema = z.union([ColdExportFlatSchema, ColdExportLiveSchema]);

/**
 * Unwrap live Wisle-Cloud `{ ok: true, data: ... }` JSON envelopes cleanly.
 * @param {unknown} rawJson
 * @returns {unknown}
 */
function unwrapJsonEnvelope(rawJson) {
  if (rawJson && typeof rawJson === 'object' && 'ok' in rawJson && rawJson.ok === true && 'data' in rawJson && rawJson.data !== undefined) {
    return /** @type {{ data: unknown }} */ (rawJson).data;
  }
  return rawJson;
}

/**
 * Parse a JSON error response safely (supports both `{ ok: false, error: { code, message } }`
 * and flat `{ code, message }` shapes).
 * @param {import('../security/ssrf-guard').PinnedResponse} res
 * @returns {{ code: string, message: string, details?: unknown }}
 */
function extractHttpError(res) {
  try {
    const body = /** @type {Record<string, unknown>} */ (res.json());
    const nestedErr = body?.error && typeof body.error === 'object'
      ? /** @type {Record<string, unknown>} */ (body.error)
      : null;
    const code = typeof nestedErr?.code === 'string'
      ? nestedErr.code
      : (typeof body?.code === 'string'
        ? body.code
        : (typeof body?.error === 'string' ? body.error : `HTTP_${res.status}`));
    const message = typeof nestedErr?.message === 'string'
      ? nestedErr.message
      : (typeof body?.message === 'string'
        ? body.message
        : (typeof body?.error_description === 'string' ? body.error_description : `HTTP ${res.status}`));
    return { code, message, details: nestedErr?.details ?? body };
  } catch {
    return { code: `HTTP_${res.status}`, message: `HTTP ${res.status} ${res.statusText}` };
  }
}

module.exports = {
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
};
