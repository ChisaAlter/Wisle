'use strict';

/**
 * Privilege-split IPC bridge for Seam C's main-process `cloudV2.modelRelay` object.
 *
 * - Mounted only through `cloud-v2-ipc.js`'s `mount` + `request` helpers, which
 *   enforce `HARNESS_ONLY` + main-frame sender authorization (`src/main/ipc-register.js`)
 *   and strict Zod input validation before touching main-process services.
 * - Renderer can never pass arbitrary fields to `resolveHarnessRoute`: input keys are
 *   `.strict()` and bounded, and Seam C re-verifies the entry against its own list.
 * - Returned relay entries pass an explicit field allowlist so baseUrl, credentials,
 *   tokens or provider config never cross into the renderer.
 * - Missing relay service degrades to an empty list / clean unavailability code,
 *   never INTERNAL_ERROR or a stack trace.
 */

const { z } = require('zod');
const { ipcFailure } = require('../../ipc-register');
const { errorCodeOf } = require('../../crypto-envelope');

const MODEL_RELAY_LIST_CHANNEL = 'shell:cloud-v2-model-relay-list';
const MODEL_RELAY_RESOLVE_ROUTE_CHANNEL = 'shell:cloud-v2-model-relay-resolve-route';

const RelayCapabilitiesSchema = z.union([
  z.array(z.string().max(64)).max(32),
  z.record(z.string(), z.boolean()),
]).optional();

const ResolveRelayRouteSchema = z.object({
  execution: z.literal('relay'),
  relayKey: z.string().min(1).max(512),
  sourceDeviceId: z.string().min(1).max(128),
  modelId: z.string().min(1).max(256),
  providerKind: z.string().max(64).optional(),
  label: z.string().max(200).optional(),
  capabilities: RelayCapabilitiesSchema,
  online: z.boolean().optional(),
  deviceName: z.string().max(128).optional(),
  sourceDeviceName: z.string().max(128).optional(),
  hostName: z.string().max(128).optional(),
}).strict();

/** @param {unknown} value @returns {string} */
function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @param {unknown} raw @returns {Record<string, unknown> | null} */
function toPublicRelayEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = /** @type {Record<string, unknown>} */ (raw);
  const relayKey = cleanText(row.relayKey);
  const sourceDeviceId = cleanText(row.sourceDeviceId);
  const modelId = cleanText(row.modelId);
  if (!relayKey || !sourceDeviceId || !modelId || row.execution !== 'relay') return null;
  const label = cleanText(row.label) || modelId;
  const providerKind = cleanText(row.providerKind);
  const deviceName = cleanText(row.deviceName);
  const sourceDeviceName = cleanText(row.sourceDeviceName);
  const hostName = cleanText(row.hostName);
  const parsedCaps = RelayCapabilitiesSchema.safeParse(row.capabilities);
  return {
    execution: 'relay',
    relayKey,
    sourceDeviceId,
    modelId,
    label,
    ...(providerKind ? { providerKind } : {}),
    ...(parsedCaps.success && parsedCaps.data !== undefined ? { capabilities: parsedCaps.data } : {}),
    ...(typeof row.online === 'boolean' ? { online: row.online } : {}),
    ...(deviceName ? { deviceName } : {}),
    ...(sourceDeviceName ? { sourceDeviceName } : {}),
    ...(hostName ? { hostName } : {}),
  };
}

/**
 * Register model relay IPC channels onto the Cloud v2 mount helpers.
 * @param {object} deps
 * @param {(channel: string, handler: (...args: any[]) => any) => void} deps.mount
 * @param {<T>(schema: z.ZodType<T>, failure: string, run: (cloud: any, input: T) => Promise<unknown>,
 *   unavailable?: string) => (...args: any[]) => Promise<unknown>} deps.request
 */
function registerModelRelayIpc({ mount, request }) {
  mount(MODEL_RELAY_LIST_CHANNEL, request(
    z.object({}).strict(),
    'MODEL_RELAY_LIST_FAILED',
    async (cloud) => {
      if (typeof cloud.modelRelay?.list !== 'function') return { ok: true, value: [] };
      try {
        if (typeof cloud.accounts?.restore === 'function') await cloud.accounts.restore();
        const raw = await cloud.modelRelay.list();
        const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.items) ? raw.items : []);
        return { ok: true, value: list.map(toPublicRelayEntry).filter(Boolean) };
      } catch (error) {
        const code = errorCodeOf(error) || 'MODEL_RELAY_LIST_FAILED';
        return ipcFailure(code, cleanText(error instanceof Error ? error.message : '') || code);
      }
    },
  ));

  mount(MODEL_RELAY_RESOLVE_ROUTE_CHANNEL, request(
    ResolveRelayRouteSchema,
    'MODEL_RELAY_ROUTE_FAILED',
    async (cloud, input) => {
      if (typeof cloud.modelRelay?.resolveHarnessRoute !== 'function') {
        return ipcFailure('MODEL_RELAY_UNAVAILABLE', 'Relay route is unavailable');
      }
      try {
        if (typeof cloud.accounts?.restore === 'function') await cloud.accounts.restore();
        const route = await cloud.modelRelay.resolveHarnessRoute(input);
        const provider = cleanText(route?.provider);
        const model = cleanText(route?.model);
        if (!provider || !model) return ipcFailure('MODEL_RELAY_UNAVAILABLE', 'Relay route is unavailable');
        return { ok: true, value: { provider, model } };
      } catch (error) {
        const code = errorCodeOf(error) || 'MODEL_RELAY_ROUTE_FAILED';
        return ipcFailure(code, cleanText(error instanceof Error ? error.message : '') || code);
      }
    },
  ));
}

module.exports = {
  registerModelRelayIpc,
  MODEL_RELAY_LIST_CHANNEL,
  MODEL_RELAY_RESOLVE_ROUTE_CHANNEL,
};
