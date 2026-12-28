import { realpathSync } from 'node:fs';
import { internalSecret } from 'dsh-shared/internal-secret';
import { constantTimeEqual, readBodyLimited } from 'dsh-shared/secret';
import { check } from './placement-files.js';
import { openPlacementStore } from './placement-store.js';
import { createPlacementService } from './placement-service.js';

/** @typedef {import("./placement-types.js").Host} Host */
/** @typedef {import('node:http').IncomingMessage} Request */
/** @typedef {import('node:http').ServerResponse} Response */
/** @typedef {{placementToken: string, bootEpoch: string}} Credentials */
/** @typedef {(task: () => unknown) => Promise<unknown>} Enqueue */

export const name = 'dsh-cloud-v2';
export const inject = ['webServer', 'sessionPersistence', 'attachments', 'agents', 'workspaceRegistry'];
const path = '/internal/entity-placement';
const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/** @param {Request} req @param {Credentials} credential */
function authenticated(req, credential) {
  const h = req.headers;
  return loopback.has(req.socket.remoteAddress ?? '') && !h.origin &&
    req.method === 'POST' && h['content-type']?.split(';')[0] === 'application/json' &&
    constantTimeEqual(h['x-wisle-placement-token'], credential.placementToken) &&
    constantTimeEqual(h['x-wisle-boot-epoch'], credential.bootEpoch);
}

/** @param {Response} res @param {number} status @param {unknown} data */
function reply(res, status, data) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

/**
 * @param {Credentials} credential
 * @param {ReturnType<typeof createPlacementService>} api
 * @param {Enqueue} run
 * @returns {(req: Request, res: Response) => Promise<void>}
 */
function placementEndpoint(credential, api, run) {
  return async (req, res) => {
    if (!authenticated(req, credential)) return reply(res, 403, { ok: false });
    const method = /** @type {keyof typeof api} */ (req.url?.slice(path.length + 1));
    if (req.url !== path + '/' + method || !Object.hasOwn(api, method)) return reply(res, 404, { ok: false });
    try {
      const args = JSON.parse(await readBodyLimited(req, 128 * 1024 * 1024, { res }));
      const key = method === 'importMigrationManifest' ? args.idempotencyKey : args.opId;
      check(typeof key === 'string' && key.length > 0 && key.length <= 256 &&
        key === req.headers['x-wisle-idempotency-key'], 'PLACEMENT_KEY_INVALID');
      const result = await run(() => api[method](args));
      reply(res, 200, result);
    } catch (error) {
      // Never echo a token, a body, a filesystem path or a validation stack.
      const reason = error instanceof Error && 'code' in error ? error.code : undefined;
      const code = typeof reason === 'string' && /^[A-Z][A-Z0-9_]{1,100}$/.test(reason)
        ? reason : 'PLACEMENT_INVALID';
      reply(res, code === 'BODY_TOO_LARGE' ? 413 : 200, { ok: false, code });
    }
  };
}

/** @param {Host} ctx */
export function apply(ctx) {
  check(process.env.DSH_HOME, 'PLACEMENT_HOME_MISSING');
  const home = realpathSync(process.env.DSH_HOME);
  const store = openPlacementStore(home);
  /** @param {string} kind @param {string} id */
  const writable = (kind, id) => {
    const record = store.owner(kind, id);
    return !record || record.state === 'ACTIVE';
  };
  ctx.provide('entityPlacement', {
    assertWritable({ entityKind, entityId }) {
      check(writable(entityKind, entityId), 'PLACEMENT_LOCKED');
    },
  });
  ctx.on('agent/pre-step', async ({ agent }, next) =>
    writable('session', agent.id) ? next() : { kind: 'reject', reason: 'session/writer-held' });

  // Serialize filesystem work together with lease transitions. A timed-out
  // freeze cannot finish after a later abort and reclaim its old owner.
  let queue = Promise.resolve();
  /** @type {Enqueue} */
  const enqueue = (task) => {
    const result = queue.then(task);
    queue = result.then(() => {}, () => {});
    return result;
  };
  ctx.effect(() => async () => {
    await queue;
    store.close();
  }, 'dsh-cloud-v2:placement');
  const frame = internalSecret('DSH_CLOUD_PLACEMENT_HANDSHAKE');
  if (!frame) return;
  const credentials = JSON.parse(frame);
  check(credentials.type === 'wisle-placement-handshake' && credentials.version === 1 &&
    /^[a-f0-9]{64}$/.test(credentials.placementToken) && credentials.bootEpoch?.length >= 8);
  const api = createPlacementService(ctx, home, store);
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix', path, handler: placementEndpoint(credentials, api, enqueue),
  }));
}
