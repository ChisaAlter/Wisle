import { API_PREFIX } from './policies.js';
import {
  HttpError,
  errorText,
  readJsonBody,
  validateSessionId,
  writeJson,
} from './verdict.js';

function assertMethod(request, response, expected) {
  if (request.method === expected) return;
  response.setHeader?.('allow', expected);
  throw new HttpError(405, 'method not allowed');
}

async function handleStatusRoute(service, request, response, url) {
  assertMethod(request, response, 'GET');
  const sessionId = validateSessionId(url.searchParams.get('sessionId'));
  writeJson(response, 200, { ok: true, state: await service.status(sessionId) });
}

async function handleToggleRoute(service, request, response) {
  assertMethod(request, response, 'POST');
  if (request.headers?.['x-continuous-mode'] !== 'toggle') {
    throw new HttpError(403, 'missing same-origin request header');
  }
  const body = await readJsonBody(request);
  const sessionId = validateSessionId(body.sessionId);
  if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled must be a boolean');
  writeJson(response, 200, { ok: true, state: await service.setEnabled(sessionId, body.enabled) });
}

async function handleControlRoute(service, request, response) {
  assertMethod(request, response, 'POST');
  if (request.headers?.['x-continuous-mode'] !== 'control') {
    throw new HttpError(403, 'missing same-origin request header');
  }
  const body = await readJsonBody(request);
  const sessionId = validateSessionId(body.sessionId);
  if (typeof body.action !== 'string' || !['pause', 'resume', 'reconcile', 'stop'].includes(body.action)) {
    throw new HttpError(400, 'action must be pause, resume, reconcile, or stop');
  }
  writeJson(response, 200, { ok: true, state: await service.control(sessionId, body.action) });
}

export async function handleContinuousHttp(service, request, response, peer) {
  try {
    if (peer?.principal?.kind && peer.principal.kind !== 'owner') {
      throw new HttpError(403, 'owner permission required');
    }
    const url = new URL(request.url ?? '/', 'http://dsh.internal');
    if (url.pathname === `${API_PREFIX}/status`) {
      await handleStatusRoute(service, request, response, url);
      return;
    }
    if (url.pathname === `${API_PREFIX}/toggle`) {
      await handleToggleRoute(service, request, response);
      return;
    }
    if (url.pathname === `${API_PREFIX}/control`) {
      await handleControlRoute(service, request, response);
      return;
    }
    throw new HttpError(404, 'not found');
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    if (!(error instanceof HttpError)) {
      service.logger.warn?.(`[continuous-mode] HTTP request failed: ${errorText(error)}`);
    }
    writeJson(response, status, { ok: false, error: error instanceof HttpError ? error.message : 'internal error' });
  }
}
