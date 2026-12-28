'use strict';

/**
 * Main-process-only TrustTier derivation, fail-closed RPC policy gate, and
 * orthogonal `computeBilling` + `modelBilling` classification.
 *
 * Security invariant: `TrustTier` is NEVER accepted from renderer input — it is
 * strictly derived in the main process from verified target kind, canonical
 * origin comparison against the official primary cloud origin, and cryptographic
 * peer/BYO attestation flags.
 */

const { z } = require('zod');
const {
  TARGET_KINDS,
  TRUST_TIERS,
  COMPUTE_BILLING,
  MODEL_BILLING,
  canonicalizeOrigin,
} = require('../../../shared/env-contract/target-ref');

const DeriveTrustTierSchema = z.object({
  kind: z.enum([
    TARGET_KINDS.LOCAL,
    TARGET_KINDS.PRIMARY_CLOUD,
    TARGET_KINDS.PEER_DEVICE,
    TARGET_KINDS.OTHER_CLOUD,
  ]),
  origin: z.string().min(1),
  primaryOrigin: z.string().min(1).optional(),
  verifiedOwnerPeer: z.boolean().optional(),
  attestedByo: z.boolean().optional(),
});

const ClassifyBillingSchema = z.object({
  kind: z.enum([
    TARGET_KINDS.LOCAL,
    TARGET_KINDS.PRIMARY_CLOUD,
    TARGET_KINDS.PEER_DEVICE,
    TARGET_KINDS.OTHER_CLOUD,
  ]),
  modelSource: z.enum(['official-proxy', 'byok', 'provider-direct']),
});

const EvaluateRpcPolicySchema = z.object({
  trustTier: z.enum([
    TRUST_TIERS.T0_LOCAL,
    TRUST_TIERS.T1_MANAGED_CLOUD,
    TRUST_TIERS.T1_OWNER_PEER,
    TRUST_TIERS.T1_BYO_ATTESTED,
    TRUST_TIERS.T2_EXTERNAL_UNTRUSTED,
  ]),
  method: z.string().min(1).max(128),
  hasExplicitConsent: z.boolean().optional(),
  standingGrant: z.boolean().optional(),
});

/** Methods explicitly forbidden for remote standing grants (master-plan §3 Stage 1). */
const FORBIDDEN_STANDING_GRANT_PREFIXES = Object.freeze([
  'computer-use.',
  'computerUse.',
  'desktop.input.',
  'host.credentials.',
  'vault.',
]);

/** Safe read/probe RPCs allowed even on untrusted T2 targets (after SSRF/auth). */
const T2_READONLY_RPC_ALLOWLIST = Object.freeze(new Set([
  'capabilities.get',
  'health.probe',
  'models.catalog',
  'session.readOpen',
  'session.follow',
  'session.page',
  'session.list',
  'space.list',
]));

/** T2 RPCs requiring explicit per-operation user consent + secret scan gate. */
const T2_CONSENT_REQUIRED_RPCS = Object.freeze(new Set([
  'session.prompt',
  'session.create',
  'transfer.prepare',
  'transfer.upload',
  'transfer.commit',
  'bots.transfer.exportSnapshot',
  'bots.transfer.importShadow',
]));

/** T1 (Managed Cloud / Verified Owner Peer / Attested BYO) RPC allowlist. */
const T1_RPC_ALLOWLIST = Object.freeze(new Set([
  ...T2_READONLY_RPC_ALLOWLIST,
  ...T2_CONSENT_REQUIRED_RPCS,
  'session.cancel',
  'session.rename',
  'session.delete',
  'session.fork',
  'runtime.wake',
  'runtime.status',
  'credits.balance',
  'credits.ledger',
  'credits.redeem',
  'coldExport.request',
  'bots.list',
  'bots.read',
  'bots.prompt',
  'workspace.readFile',
  'workspace.listFiles',
]));

/** Local T0 RPC prefixes allowed on the local desktop daemon. */
const T0_ALLOWED_PREFIXES = Object.freeze([
  'capabilities.',
  'health.',
  'models.',
  'session.',
  'space.',
  'runtime.',
  'transfer.',
  'entityPlacement.',
  'bots.',
  'workspace.',
  'worktree.',
  'credits.',
  'coldExport.',
]);

/**
 * Derive authoritative `TrustTier` in main process.
 * Any malformed or unverified input fails closed to `T2_EXTERNAL_UNTRUSTED`.
 * @param {unknown} rawInput
 * @returns {import('../../../shared/env-contract/target-ref').TrustTier}
 */
function deriveTrustTier(rawInput) {
  const parsed = DeriveTrustTierSchema.safeParse(rawInput);
  if (!parsed.success) {
    return TRUST_TIERS.T2_EXTERNAL_UNTRUSTED;
  }
  const { kind, origin, primaryOrigin, verifiedOwnerPeer, attestedByo } = parsed.data;
  if (kind === TARGET_KINDS.LOCAL) {
    return origin.trim() === 'local' ? TRUST_TIERS.T0_LOCAL : TRUST_TIERS.T2_EXTERNAL_UNTRUSTED;
  }
  if (kind === TARGET_KINDS.PRIMARY_CLOUD) {
    if (!primaryOrigin) return TRUST_TIERS.T2_EXTERNAL_UNTRUSTED;
    try {
      const normOrigin = canonicalizeOrigin(origin);
      const normPrimary = canonicalizeOrigin(primaryOrigin);
      return normOrigin === normPrimary
        ? TRUST_TIERS.T1_MANAGED_CLOUD
        : TRUST_TIERS.T2_EXTERNAL_UNTRUSTED;
    } catch {
      return TRUST_TIERS.T2_EXTERNAL_UNTRUSTED;
    }
  }
  if (kind === TARGET_KINDS.PEER_DEVICE) {
    return verifiedOwnerPeer === true
      ? TRUST_TIERS.T1_OWNER_PEER
      : TRUST_TIERS.T2_EXTERNAL_UNTRUSTED;
  }
  if (kind === TARGET_KINDS.OTHER_CLOUD) {
    return attestedByo === true
      ? TRUST_TIERS.T1_BYO_ATTESTED
      : TRUST_TIERS.T2_EXTERNAL_UNTRUSTED;
  }
  return TRUST_TIERS.T2_EXTERNAL_UNTRUSTED;
}

/**
 * Classify orthogonal `computeBilling` and `modelBilling` (master-plan §2.5).
 * - `primary-cloud + byok` => `metered-official` compute, `byok-unmetered` model.
 * - `local / peer-device / other-cloud + byok` => both unmetered.
 * @param {unknown} rawInput
 * @returns {{ computeBilling: import('../../../shared/env-contract/target-ref').ComputeBilling, modelBilling: import('../../../shared/env-contract/target-ref').ModelBilling }}
 */
function classifyBilling(rawInput) {
  const parsed = ClassifyBillingSchema.safeParse(rawInput);
  if (!parsed.success) {
    const err = /** @type {Error & { code?: string }} */ (new Error('Invalid billing classification input'));
    err.code = 'BILLING_CLASSIFICATION_INVALID';
    throw err;
  }
  const { kind, modelSource } = parsed.data;
  const computeBilling = kind === TARGET_KINDS.PRIMARY_CLOUD
    ? COMPUTE_BILLING.METERED_OFFICIAL
    : COMPUTE_BILLING.UNMETERED_USER;

  /** @type {import('../../../shared/env-contract/target-ref').ModelBilling} */
  let modelBilling = MODEL_BILLING.BYOK_UNMETERED;
  if (modelSource === 'official-proxy') {
    modelBilling = MODEL_BILLING.METERED_OFFICIAL;
  } else if (modelSource === 'provider-direct') {
    modelBilling = MODEL_BILLING.PROVIDER_DIRECT;
  }
  return { computeBilling, modelBilling };
}

/**
 * One estimate for the destination menu and the operation journal. This
 * temporary reservation does not determine compute or model usage charges.
 * @param {string} computeBilling
 * @param {{ creditsLedger?: boolean } | undefined} capabilities
 * @param {number} [estimate]
 */
function transferHoldMilliCredits(computeBilling, capabilities, estimate) {
  if (computeBilling !== COMPUTE_BILLING.METERED_OFFICIAL) return 0;
  if (Number.isSafeInteger(estimate) && estimate && estimate > 0) return estimate;
  return capabilities?.creditsLedger === true ? 1_000 : 0;
}

/**
 * @param {string} method
 * @returns {boolean}
 */
function isForbiddenStandingGrantMethod(method) {
  return FORBIDDEN_STANDING_GRANT_PREFIXES.some((prefix) => method.startsWith(prefix));
}

/**
 * @typedef {object} RpcPolicyDecision
 * @property {boolean} allowed
 * @property {string} reasonCode
 * @property {boolean} requiresSecretScan
 * @property {boolean} requiresExplicitConsent
 */

/**
 * Fail-closed RPC policy gate based on main-process-derived `TrustTier`.
 * @param {unknown} rawInput
 * @returns {RpcPolicyDecision}
 */
function evaluateRpcPolicy(rawInput) {
  const parsed = EvaluateRpcPolicySchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      allowed: false,
      reasonCode: 'POLICY_INPUT_INVALID',
      requiresSecretScan: true,
      requiresExplicitConsent: true,
    };
  }
  const { trustTier, method, hasExplicitConsent = false, standingGrant = false } = parsed.data;

  if (standingGrant && isForbiddenStandingGrantMethod(method)) {
    return {
      allowed: false,
      reasonCode: 'COMPUTER_USE_STANDING_GRANT_FORBIDDEN',
      requiresSecretScan: true,
      requiresExplicitConsent: true,
    };
  }

  if (trustTier === TRUST_TIERS.T0_LOCAL) {
    const ok = T0_ALLOWED_PREFIXES.some((prefix) => method.startsWith(prefix));
    return {
      allowed: ok,
      reasonCode: ok ? 'ALLOWED_LOCAL' : 'RPC_METHOD_DENIED',
      requiresSecretScan: false,
      requiresExplicitConsent: false,
    };
  }

  if (isForbiddenStandingGrantMethod(method)) {
    return {
      allowed: false,
      reasonCode: 'REMOTE_SENSITIVE_RPC_FORBIDDEN',
      requiresSecretScan: true,
      requiresExplicitConsent: true,
    };
  }

  if (
    trustTier === TRUST_TIERS.T1_MANAGED_CLOUD
    || trustTier === TRUST_TIERS.T1_OWNER_PEER
    || trustTier === TRUST_TIERS.T1_BYO_ATTESTED
  ) {
    const ok = T1_RPC_ALLOWLIST.has(method);
    return {
      allowed: ok,
      reasonCode: ok ? 'ALLOWED_T1' : 'RPC_METHOD_DENIED',
      requiresSecretScan: method.startsWith('transfer.') || method.startsWith('bots.transfer.'),
      requiresExplicitConsent: false,
    };
  }

  // T2_EXTERNAL_UNTRUSTED
  if (T2_READONLY_RPC_ALLOWLIST.has(method)) {
    return {
      allowed: true,
      reasonCode: 'ALLOWED_T2_READONLY',
      requiresSecretScan: false,
      requiresExplicitConsent: false,
    };
  }
  if (T2_CONSENT_REQUIRED_RPCS.has(method)) {
    if (!hasExplicitConsent) {
      return {
        allowed: false,
        reasonCode: 'T2_EXPLICIT_CONSENT_REQUIRED',
        requiresSecretScan: true,
        requiresExplicitConsent: true,
      };
    }
    return {
      allowed: true,
      reasonCode: 'ALLOWED_T2_WITH_CONSENT',
      requiresSecretScan: true,
      requiresExplicitConsent: true,
    };
  }
  return {
    allowed: false,
    reasonCode: 'TRUST_TIER_DENIED',
    requiresSecretScan: true,
    requiresExplicitConsent: true,
  };
}

module.exports = {
  deriveTrustTier,
  classifyBilling,
  transferHoldMilliCredits,
  evaluateRpcPolicy,
};
