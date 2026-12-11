'use strict';

const TERMINAL_REDACT_TEXT_LIMIT = 32 * 1024;

/**
 * Handle `GET /desktop/terminal/list`: returns read-only active PTY metadata
 * with all strings redacted through `redactAuditSecrets`.
 */
async function handleDesktopTerminalList(/** @type {any} */ res, /** @type {any} */ desktop, /** @type {any} */ helpers) {
  const { sendJson, redactAuditSecrets } = helpers;
  if (typeof desktop.terminalList !== 'function') {
    sendJson(res, 503, { ok: false, error: 'terminal inspection is unavailable' });
    return;
  }
  const sessions = await desktop.terminalList();
  const safeSessions = redactAuditSecrets(
    Array.isArray(sessions) ? sessions : [],
    0,
    TERMINAL_REDACT_TEXT_LIMIT,
  );
  sendJson(res, 200, { ok: true, sessions: safeSessions });
}

/**
 * Handle `POST /desktop/terminal/read`: returns read-only recent command blocks
 * and bounded output tail redacted through `redactAuditSecrets`.
 */
async function handleDesktopTerminalRead(/** @type {any} */ req, /** @type {any} */ res, /** @type {any} */ desktop, /** @type {any} */ helpers) {
  const { readJsonPayload, sendJson, badRequest, redactAuditSecrets } = helpers;
  if (typeof desktop.terminalRead !== 'function') {
    sendJson(res, 503, { ok: false, error: 'terminal inspection is unavailable' });
    return;
  }
  const payload = await readJsonPayload(req, res);
  if (!payload) return;
  const id = typeof payload.id === 'string' ? payload.id.trim() : '';
  if (!id) {
    badRequest(res, 'missing terminal id');
    return;
  }
  const result = await desktop.terminalRead({
    id,
    maxLines: payload.maxLines,
    maxCommands: payload.maxCommands,
    commandId: typeof payload.commandId === 'string' ? payload.commandId.trim() : undefined,
  });
  if (!result || result.ok === false) {
    const status = Number.isInteger(result?.status) ? result.status : 404;
    sendJson(res, status, { ok: false, error: String(result?.error || 'terminal session not found') });
    return;
  }
  const safeResult = redactAuditSecrets(result, 0, TERMINAL_REDACT_TEXT_LIMIT);
  sendJson(res, 200, safeResult);
}

module.exports = {
  handleDesktopTerminalList,
  handleDesktopTerminalRead,
};
