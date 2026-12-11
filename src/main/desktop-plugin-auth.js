'use strict';

const crypto = require('crypto');
const { constantTimeEqual } = require('../shared/secret');
const {
  capabilityForRoute,
  isFirstPartyOnlyRoute,
} = require('../shared/desktop-capabilities');

/**
 * Resolve the Authorization header against either the host first-party token
 * or a per-plugin scoped capability token.
 * @param {string} header
 * @param {{ token?: string, pluginIdsByToken?: Map<string, string> } | null} active
 * @returns {{ kind: 'host', pluginId: null } | { kind: 'plugin', pluginId: string } | null}
 */
function resolveAuthContext(header, active) {
  if (!active || !active.token) return null;
  const match = /^Bearer\s+(.+)$/i.exec(String(header || '').trim());
  if (!match) return null;
  const supplied = match[1];
  if (constantTimeEqual(supplied, active.token)) {
    return { kind: 'host', pluginId: null };
  }
  if (active.pluginIdsByToken) {
    for (const [pluginToken, pluginId] of active.pluginIdsByToken.entries()) {
      if (constantTimeEqual(supplied, pluginToken)) {
        return { kind: 'plugin', pluginId };
      }
    }
  }
  return null;
}

/**
 * Mint (or return existing) scoped capability token for a third-party plugin.
 * @param {string} pluginId
 * @param {{ pluginTokensById?: Map<string, string>, pluginIdsByToken?: Map<string, string> } | null} active
 * @returns {string}
 */
function mintScopedPluginToken(pluginId, active) {
  const id = String(pluginId || '').trim();
  if (!id || !active) return '';
  if (!active.pluginTokensById) active.pluginTokensById = new Map();
  if (!active.pluginIdsByToken) active.pluginIdsByToken = new Map();
  const existing = active.pluginTokensById.get(id);
  if (existing) return existing;
  const token = `dsh_plug_${crypto.randomBytes(24).toString('hex')}`;
  active.pluginTokensById.set(id, token);
  active.pluginIdsByToken.set(token, id);
  return token;
}

/**
 * Revoke a third-party plugin's scoped token.
 * @param {string} pluginId
 * @param {{ pluginTokensById?: Map<string, string>, pluginIdsByToken?: Map<string, string> } | null} active
 */
function revokeScopedPluginToken(pluginId, active) {
  const id = String(pluginId || '').trim();
  if (!id || !active?.pluginTokensById) return;
  const token = active.pluginTokensById.get(id);
  if (token) {
    active.pluginIdsByToken?.delete(token);
    active.pluginTokensById.delete(id);
  }
}

/**
 * Authorize a third-party plugin request against first-party route locks and
 * live capability grants. Returns `{ allowed: true }` or `{ allowed: false, body, audit }`.
 * @param {string} method
 * @param {string} pathname
 * @param {string} pluginId
 * @param {(pluginId: string, capability: string) => boolean | Promise<boolean>} checkCapability
 */
async function authorizePluginRoute(method, pathname, pluginId, checkCapability) {
  if (isFirstPartyOnlyRoute(pathname)) {
    return {
      allowed: false,
      body: { ok: false, error: 'forbidden', code: 'first-party-only', pluginId },
      audit: {
        route: pathname,
        pluginId,
        decision: 'forbidden_first_party_route',
        allowed: false,
        reason: 'first-party admin route is locked to host token',
      },
    };
  }
  const requiredCap = capabilityForRoute(method, pathname);
  if (!requiredCap) {
    return {
      allowed: false,
      body: { ok: false, error: 'forbidden', code: 'route_not_allowed', pluginId },
      audit: null,
    };
  }
  let granted = false;
  try {
    granted = Boolean(await checkCapability(pluginId, requiredCap));
  } catch {
    granted = false;
  }
  if (!granted) {
    return {
      allowed: false,
      body: { ok: false, error: 'capability denied', code: 'capability_denied', capability: requiredCap, pluginId },
      audit: {
        route: pathname,
        pluginId,
        decision: 'capability_denied',
        allowed: false,
        capability: requiredCap,
        reason: `capability ${requiredCap} is not granted`,
      },
    };
  }
  return { allowed: true };
}

module.exports = {
  resolveAuthContext,
  mintScopedPluginToken,
  revokeScopedPluginToken,
  authorizePluginRoute,
};
