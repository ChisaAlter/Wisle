'use strict';

/**
 * CloudProvider Contract & Provider Registry.
 *
 * Isolates all cloud control-plane protocol calls behind a clean interface so
 * Wave 1 supports both official `Wisle-Cloud` (`primary-cloud`) and self-hosted
 * `Wisle-Cloud` (`other-cloud`), while Wave 2 can plug in heterogeneous providers
 * without changing transfer/auth/UI layers.
 */

const { createCloudError } = require('../../crypto-envelope');

const REQUIRED_PROVIDER_METHODS = Object.freeze([
  'negotiateCapabilities',
  'getAuthStatus',
  'listSpaces',
  'getRuntimeStatus',
  'ensureRuntimeAwake',
  'probeSpace',
  'prepareSwitch',
  'commitSwitch',
  'getSwitchStatus',
  'issueDataPlaneToken',
  'getCreditsBalance',
  'getCreditsLedger',
  'createCreditHold',
  'settleCreditHold',
  'refundCreditHold',
  'redeemCreditCode',
  'requestColdExport',
]);

/**
 * @typedef {object} CloudRequestContext
 * @property {string} accessToken
 * @property {string} [connectionId]
 * @property {string} [userId]
 * @property {string | null} [tenantId]
 * @property {string | null} [spaceId]
 * @property {string} [dpopNonce]
 * @property {AbortSignal} [signal]
 *
 * @typedef {object} CloudProvider
 * @property {string} id
 * @property {'primary-cloud' | 'other-cloud'} kind
 * @property {string} origin
 * @property {(ctx: CloudRequestContext) => Promise<Record<string, unknown>>} negotiateCapabilities
 * @property {(ctx: CloudRequestContext) => Promise<Record<string, unknown>>} getAuthStatus
 * @property {(ctx: CloudRequestContext) => Promise<Record<string, unknown>>} listSpaces
 * @property {(ctx: CloudRequestContext, spaceId: string) => Promise<Record<string, unknown>>} getRuntimeStatus
 * @property {(ctx: CloudRequestContext, spaceId: string) => Promise<Record<string, unknown>>} ensureRuntimeAwake
 * @property {(ctx: CloudRequestContext, spaceId: string) => Promise<Record<string, unknown>>} probeSpace
 * @property {(ctx: CloudRequestContext, payload: Record<string, unknown>) => Promise<Record<string, unknown>>} [createSwitch]
 * @property {(ctx: CloudRequestContext, id: string) => Promise<Record<string, unknown>>} [getBotPlacement]
 * @property {(ctx: CloudRequestContext, opId: string, payload: Record<string, unknown>) => Promise<Record<string, unknown>>} sealSwitch
 * @property {(ctx: CloudRequestContext, opId: string, payload?: Record<string, unknown>) => Promise<Record<string, unknown>>} [abortSwitch]
 * @property {(ctx: CloudRequestContext, sid: string, opts?: {operationId?: string, stagedRead?: boolean}) => Promise<Record<string, unknown>>} [getSessionReady]
 * @property {(ctx: CloudRequestContext, sid: string, opts?: {switchOperationId?: string, freezeOperationId?: string, includeWorkspace?: boolean, activeOnly?: boolean}) => Promise<Record<string, unknown>>} [exportSession]
 * @property {(ctx: CloudRequestContext, holdId: string) => Promise<Record<string, unknown>>} [getCreditHold]
 * @property {(ctx: CloudRequestContext, payload: Record<string, unknown>) => Promise<Record<string, unknown>>} prepareSwitch
 * @property {(ctx: CloudRequestContext, opId: string, payload?: Record<string, unknown>) => Promise<Record<string, unknown>>} commitSwitch
 * @property {(ctx: CloudRequestContext, opId: string) => Promise<Record<string, unknown>>} getSwitchStatus
 * @property {(ctx: CloudRequestContext, spaceId: string, req?: Record<string, unknown>) => Promise<Record<string, unknown>>} issueDataPlaneToken
 * @property {(ctx: CloudRequestContext) => Promise<Record<string, unknown>>} getCreditsBalance
 * @property {(ctx: CloudRequestContext, query?: { cursor?: string, limit?: number }) => Promise<Record<string, unknown>>} getCreditsLedger
 * @property {(ctx: CloudRequestContext, req: { opId: string, estimatedMilliCredits: number, purpose: string, cycleId?: string }) => Promise<Record<string, unknown>>} createCreditHold
 * @property {(ctx: CloudRequestContext, holdId: string, req: { actualMilliCredits: number, idempotencyKey: string }) => Promise<Record<string, unknown>>} settleCreditHold
 * @property {(ctx: CloudRequestContext, holdId: string, req: { reason: string, idempotencyKey: string }) => Promise<Record<string, unknown>>} refundCreditHold
 * @property {(ctx: CloudRequestContext, code: string) => Promise<Record<string, unknown>>} redeemCreditCode
 * @property {(ctx: CloudRequestContext, spaceId: string, req?: { format?: string, entityId?: string, sessionId?: string, switchOperationId?: string, freezeOperationId?: string, includeWorkspace?: boolean }) => Promise<Record<string, unknown>>} requestColdExport
 */

/**
 * Validate that a candidate object implements the full `CloudProvider` contract.
 * @param {unknown} candidate
 * @returns {CloudProvider}
 */
function assertCloudProviderContract(candidate) {
  if (!candidate || typeof candidate !== 'object') {
    throw createCloudError('PROVIDER_INVALID', 'CloudProvider must be an object');
  }
  const obj = /** @type {Record<string, unknown>} */ (candidate);
  if (typeof obj.id !== 'string' || !obj.id.trim()) {
    throw createCloudError('PROVIDER_INVALID', 'CloudProvider.id must be a non-empty string');
  }
  if (typeof obj.origin !== 'string' || !obj.origin.trim()) {
    throw createCloudError('PROVIDER_INVALID', 'CloudProvider.origin must be a non-empty string');
  }
  for (const method of REQUIRED_PROVIDER_METHODS) {
    if (typeof obj[method] !== 'function') {
      throw createCloudError('PROVIDER_INVALID', `CloudProvider "${obj.id}" is missing method "${method}"`);
    }
  }
  return /** @type {CloudProvider} */ (/** @type {unknown} */ (obj));
}

/**
 * Create a registry mapping `providerId` to validated `CloudProvider` instances.
 */
function createProviderRegistry() {
  /** @type {Map<string, CloudProvider>} */
  const providers = new Map();

  /**
   * @param {CloudProvider} provider
   */
  function register(provider) {
    const validated = assertCloudProviderContract(provider);
    providers.set(validated.id, validated);
    return validated;
  }

  /**
   * @param {string} providerId
   * @returns {boolean}
   */
  function unregister(providerId) {
    return providers.delete(providerId);
  }

  /**
   * @param {string} providerId
   * @returns {CloudProvider | null}
   */
  function get(providerId) {
    return providers.get(providerId) ?? null;
  }

  /**
   * @param {string} providerId
   * @returns {boolean}
   */
  function has(providerId) {
    return providers.has(providerId);
  }

  /**
   * @returns {CloudProvider[]}
   */
  function list() {
    return [...providers.values()];
  }

  return {
    register,
    unregister,
    get,
    has,
    list,
  };
}

module.exports = {
  createProviderRegistry,
  assertCloudProviderContract,
};
