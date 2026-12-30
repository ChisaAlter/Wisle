'use strict';

const { MACHINE_ID_RE } = require('../security/machine-identity');
const PEER_PREFIX = 'peer~';
const WORKSPACE_SCOPE_INFIX = 'ws~';

/**
 * @param {unknown} id
 * @returns {{ machineId: string, localRawId: string } | null}
 */
function parsePeerId(id) {
  if (typeof id !== 'string' || !id.startsWith(PEER_PREFIX)) return null;
  const secondDelim = id.indexOf('~', PEER_PREFIX.length);
  if (secondDelim <= PEER_PREFIX.length) return null;
  const machineId = id.slice(PEER_PREFIX.length, secondDelim);
  if (!MACHINE_ID_RE.test(machineId)) return null;
  const localRawId = id.slice(secondDelim + 1);
  if (!localRawId || localRawId.trim().length === 0 || /[\0\r\n]/.test(localRawId)) return null;
  return { machineId, localRawId };
}

/**
 * Parse `peer~<machineId>~ws~<localWorkspaceId>` strictly for `workspaceFileScopeId`
 * and `workspaceFiles.*` directory-scope parameters. Never use on ordinary `sessionId`
 * fields (a session whose local ID happens to start with `ws~` must remain a session).
 * @param {unknown} scopeId
 * @returns {{ machineId: string, localWorkspaceId: string } | null}
 */
function parsePeerWorkspaceFileScopeId(scopeId) {
  const parsed = parsePeerId(scopeId);
  if (!parsed || !parsed.localRawId.startsWith(WORKSPACE_SCOPE_INFIX)) return null;
  const localWorkspaceId = parsed.localRawId.slice(WORKSPACE_SCOPE_INFIX.length);
  if (!localWorkspaceId || localWorkspaceId.trim().length === 0 || /[\0\r\n]/.test(localWorkspaceId)) {
    return null;
  }
  return {
    machineId: parsed.machineId,
    localWorkspaceId,
  };
}
module.exports = { parsePeerWorkspaceFileScopeId };
