'use strict';

const { z } = require('zod');
const { pinnedFetch } = require('../security/ssrf-guard');

const version = z.number().int().nonnegative().safe();
const id = z.string().min(1).max(512);
const entry = z.object({
  id, version, label: z.string().min(1), baseUrl: z.string().url(), apiFormat: z.string(),
  enabled: z.boolean(), hasCredential: z.boolean(),
  models: z.array(z.object({
    id: z.string().min(1), label: z.string(), contextWindow: z.number().int().positive().optional(),
  })).max(1024),
});
const settings = z.object({ enabled: z.boolean() });
const page = z.object({
  version, models: z.array(entry), deleted: z.array(z.object({ id, version })),
});
const secret = z.object({ id, version, apiKey: z.string().min(1).max(32768) });

/** @param {string} spaceId */
function routes(spaceId) {
  if (!spaceId || spaceId === '.' || spaceId === '..') throw new Error('Invalid space');
  const root = `/api/v1/spaces/${encodeURIComponent(spaceId)}/models`;
  return {
    settings: `${root}/settings`,
    list: (/** @type {number} */ since) => `${root}?sinceVersion=${since}`,
    item: (/** @type {string} */ key) => `${root}/${encodeURIComponent(id.parse(key))}`,
  };
}

/** @param {any} accounts @param {any} session @param {AbortSignal} signal */
function createVaultApi(accounts, session, signal, transport = pinnedFetch) {
  const { origin, spaceId, userId } = session.conn;
  const paths = routes(spaceId);
  if (new URL(origin).protocol !== 'https:' || new URL(origin).origin !== origin || !userId) {
    throw new Error('Invalid model vault origin');
  }

  /** @template T
   * @param {string} path @param {import('zod').ZodType<T>} schema @param {object} [body] */
  async function request(path, schema, body) {
    const ctx = await accounts.requestContext(session);
    signal.throwIfAborted();
    if (accounts.current() !== session || ctx.spaceId !== spaceId || ctx.userId !== userId || !ctx.accessToken) {
      throw new Error('Model vault session changed');
    }
    const response = await transport(origin + path, {
      method: body ? 'PUT' : 'GET',
      headers: {
        Authorization: `Bearer ${ctx.accessToken}`, 'X-Wisle-Space-Id': spaceId,
        ...(ctx.tenantId ? { 'X-Wisle-Tenant-Id': ctx.tenantId } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : null,
      signal: AbortSignal.any([signal, ctx.signal]),
    }, { timeoutMs: 15000, maxResponseBytes: 4 * 1024 * 1024 });
    if (!response.ok) throw new Error('Model vault request rejected');
    const parsed = z.object({ data: schema }).safeParse(await response.json());
    if (!parsed.success) throw new Error('Invalid model vault response: ' + parsed.error.issues.map(i => i.path.join('.') + ':' + i.code).join(','));
    return parsed.data.data;
  }

  return {
    settings: (/** @type {boolean | undefined} */ enabled = undefined) =>
      request(paths.settings, settings, enabled === undefined ? undefined : { enabled }),
    list: (/** @type {number} */ since) => request(paths.list(since), page),
    upsert: (/** @type {string} */ key, /** @type {object} */ value) => request(paths.item(key), entry, value),
    getCredential: (/** @type {string} */ key) => request(`${paths.item(key)}/credential`, secret),
  };
}

module.exports = { createVaultApi };
