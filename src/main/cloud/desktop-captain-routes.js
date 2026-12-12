'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { constantTimeEqual } = require('../../shared/secret');
const { tryGetDesktopDshHome } = require('../../shared/dsh-home');
const {
  CAPTAIN_CLOUD_CONTROL_SCOPE,
  isCaptainCloudControlRoute,
  assertTargetNotBlockedControlOrigin,
  registerControlSecret,
  unregisterControlSecret,
} = require('./control-origin-guard');
const { createCloudError, errorCodeOf, errorMessageOf, isPlainObject, normalizeNonEmptyId } = require('./crypto-envelope');
const {
  COMMAND_EXEC_METHODS,
  assertCommandPrefixesAllowed,
  assertPathPrefixesAllowed,
  hasCommandExecutionParams,
  parseStructuredArgv,
  validateCommandPrefixesSpec,
} = require('./tunnel-dispatch-helpers');
const { executeDecisionLedgerAction } = require('../approval-monitor/decision-ledger-service');

const VALID_MACHINE_KINDS = new Set(['local', 'cloud', 'paired-device', 'ssh']);
const VALID_SPACE_SESSION_ACTIONS = new Set(['start', 'status', 'stop', 'fetch-diff']);
const VALID_BILLING_ACTIONS = new Set(['reserve', 'settle', 'release', 'meter']);
const VALID_CLOUD_MACHINE_SIZES = new Set(['s_1c2g', 'm_2c4g']);

const SENSITIVE_LABEL_RE = /(?:^|[\s(@/\\])(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f]{0,4}:[0-9a-f:]+|[a-z]:\\|\/(?:Users|home|root|etc|var|opt)\/|[^\s@]+@[^\s@]+)/i;

/**
 * Resolve `Authorization: Bearer <token>` against minted `captain-cloud-control` scope tokens.
 * @param {string} header
 * @param {{ captainIdsByToken?: Map<string, string> } | null} active
 * @returns {{ kind: 'scoped', scope: string, callerId: string } | null}
 */
function resolveCaptainAuthContext(header, active) {
  if (!active || !active.captainIdsByToken || active.captainIdsByToken.size === 0) return null;
  const match = /^Bearer\s+(.+)$/i.exec(String(header || '').trim());
  if (!match) return null;
  const supplied = match[1];
  for (const [token, callerId] of active.captainIdsByToken.entries()) {
    if (constantTimeEqual(supplied, token)) {
      return { kind: 'scoped', scope: CAPTAIN_CLOUD_CONTROL_SCOPE, callerId };
    }
  }
  return null;
}

/**
 * Mint (or return existing) dedicated `captain-cloud-control` scope token.
 * Physically isolated from host admin tokens and third-party plugin tokens.
 * @param {string} callerId
 * @param {{ captainTokensById?: Map<string, string>, captainIdsByToken?: Map<string, string> } | null} active
 * @returns {string}
 */
function mintCaptainControlToken(callerId, active) {
  const id = String(callerId || 'captain-default').trim() || 'captain-default';
  if (!active) return '';
  if (!active.captainTokensById) active.captainTokensById = new Map();
  if (!active.captainIdsByToken) active.captainIdsByToken = new Map();
  const existing = active.captainTokensById.get(id);
  if (existing) return existing;
  const token = `dsh_capt_${crypto.randomBytes(24).toString('hex')}`;
  active.captainTokensById.set(id, token);
  active.captainIdsByToken.set(token, id);
  registerControlSecret(token);
  return token;
}

/**
 * Revoke a `captain-cloud-control` scope token by callerId or raw token.
 * @param {string} callerIdOrToken
 * @param {{ captainTokensById?: Map<string, string>, captainIdsByToken?: Map<string, string> } | null} active
 */
function revokeCaptainControlToken(callerIdOrToken, active) {
  const key = String(callerIdOrToken || '').trim();
  if (!key || !active) return;
  const byId = active.captainTokensById?.get(key);
  if (byId) {
    active.captainTokensById?.delete(key);
    active.captainIdsByToken?.delete(byId);
    unregisterControlSecret(byId);
    return;
  }
  const ownerId = active.captainIdsByToken?.get(key);
  if (ownerId) {
    active.captainIdsByToken?.delete(key);
    active.captainTokensById?.delete(ownerId);
    unregisterControlSecret(key);
  }
}

/**
 * Enforce bidirectional scope isolation for `captain-cloud-control` and `/desktop/cloud-*` routes.
 * Returns `{ allowed: true }` or `{ allowed: false, status, body, audit }`.
 * @param {string} method
 * @param {string} pathname
 * @param {{ kind: string, scope?: string, callerId?: string, pluginId?: string | null }} auth
 */
function authorizeCaptainScopeBoundary(method, pathname, auth) {
  const isCaptainRoute = isCaptainCloudControlRoute(method, pathname);
  if (auth.kind === 'scoped') {
    if (auth.scope === CAPTAIN_CLOUD_CONTROL_SCOPE && isCaptainRoute) {
      return { allowed: true };
    }
    return {
      allowed: false,
      status: 403,
      body: {
        ok: false,
        error: 'forbidden',
        code: 'scope_route_forbidden',
        scope: auth.scope || CAPTAIN_CLOUD_CONTROL_SCOPE,
      },
      audit: {
        route: pathname,
        pluginId: auth.callerId || CAPTAIN_CLOUD_CONTROL_SCOPE,
        decision: 'scope_route_forbidden',
        allowed: false,
        reason: `scope ${auth.scope} is isolated from ${pathname}`,
      },
    };
  }
  if (auth.kind === 'plugin' && (pathname.startsWith('/desktop/cloud-') || pathname === '/desktop/decision-ledger')) {
    return {
      allowed: false,
      status: 403,
      body: {
        ok: false,
        error: 'forbidden',
        code: 'captain_scope_required',
        pluginId: auth.pluginId || 'unknown',
      },
      audit: {
        route: pathname,
        pluginId: auth.pluginId || 'unknown',
        decision: 'captain_scope_required',
        allowed: false,
        reason: `route ${pathname} requires ${CAPTAIN_CLOUD_CONTROL_SCOPE} scope`,
      },
    };
  }
  return { allowed: true };
}

/**
 * Sanitize a machine label so IPs, hostnames, usernames, and host absolute paths never leak.
 * @param {unknown} rawLabel
 * @param {string} kind
 * @param {string} machineRef
 * @returns {string}
 */
function sanitizePublicMachineLabel(rawLabel, kind, machineRef) {
  const text = typeof rawLabel === 'string' ? rawLabel.trim().slice(0, 120) : '';
  if (text && !SENSITIVE_LABEL_RE.test(text) && !text.includes('.seal')) {
    return text;
  }
  const suffix = crypto.createHash('sha256').update(machineRef).digest('hex').slice(0, 6);
  if (kind === 'ssh') return `SSH Host (${suffix})`;
  if (kind === 'paired-device') return `Paired Device (${suffix})`;
  if (kind === 'cloud') return 'Wisle Cloud Sandbox';
  return 'Local Desktop';
}

/**
 * Strict public allowlist projection for one authorized machine entry.
 * Strips `.seal`, credentials, IPs, SSH host/user/port, absolute paths, and `rawItems`.
 * @param {Record<string, any>} item
 * @returns {{ machineRef: string, kind: 'local' | 'cloud' | 'paired-device' | 'ssh', online: boolean, label: string, capabilities: string[], sizes?: string[] } | null}
 */
function projectPublicMachine(item) {
  if (!isPlainObject(item)) return null;
  const kind = typeof item.kind === 'string' ? item.kind.trim() : '';
  if (!VALID_MACHINE_KINDS.has(kind)) return null;
  const machineRef = typeof item.machineRef === 'string' && item.machineRef.trim()
    ? item.machineRef.trim().slice(0, 160)
    : (typeof item.id === 'string' && item.id.trim() ? `${kind}:${item.id.trim().slice(0, 120)}` : '');
  if (!machineRef) return null;
  const capabilities = Array.isArray(item.capabilities)
    ? Array.from(new Set(item.capabilities.filter((c) => typeof c === 'string' && c.trim()).map((c) => c.trim().slice(0, 64))))
    : [];
  const projected = {
    machineRef,
    kind: /** @type {'local' | 'cloud' | 'paired-device' | 'ssh'} */ (kind),
    online: Boolean(item.online),
    label: sanitizePublicMachineLabel(item.label ?? item.name, kind, machineRef),
    capabilities,
  };
  if (kind === 'cloud') {
    const sizes = Array.isArray(item.sizes)
      ? item.sizes.filter((s) => typeof s === 'string' && VALID_CLOUD_MACHINE_SIZES.has(s.trim())).map((s) => s.trim())
      : [];
    if (sizes.length > 0) {
      return { ...projected, sizes: Array.from(new Set(sizes)) };
    }
  }
  return projected;
}

/**
 * Check whether a candidate machine is authorized for the calling bot/space/principal.
 * @param {Record<string, any>} item
 * @param {{ botId: string, spaceId?: string, principalKind: string }} caller
 * @returns {boolean}
 */
function isMachineAuthorizedForCaller(item, caller) {
  if (!isPlainObject(item)) return false;
  if (item.authorized === false || item.revoked === true || item.tombstoned === true) return false;
  if (Array.isArray(item.allowedBotIds) && !item.allowedBotIds.includes(caller.botId)) return false;
  if (Array.isArray(item.allowedPrincipalKinds) && !item.allowedPrincipalKinds.includes(caller.principalKind)) return false;
  if (typeof item.spaceId === 'string' && item.spaceId.trim()) {
    if (!caller.spaceId || item.spaceId.trim() !== caller.spaceId) return false;
  }
  if (Array.isArray(item.allowedSpaceIds)) {
    if (!caller.spaceId || !item.allowedSpaceIds.includes(caller.spaceId)) return false;
  }
  return true;
}

/**
 * Load saved SSH machines from `$DSH_HOME/remote-workspaces/machines.json` via `dsh-remote/lib/registry.js`
 * and convert them into redacted candidate records without exposing host/IP/username/paths.
 * @param {string} [remoteWorkspacesRoot]
 * @returns {Promise<Array<Record<string, any>>>}
 */
async function loadSavedSshMachineCandidates(remoteWorkspacesRoot) {
  const desktopHome = tryGetDesktopDshHome();
  const root = remoteWorkspacesRoot
    || (desktopHome ? path.join(desktopHome, 'remote-workspaces') : path.join(os.homedir(), '.dsh', 'remote-workspaces'));
  const machinesFile = path.join(root, 'machines.json');
  if (!fs.existsSync(machinesFile)) return [];
  try {
    const registryUrl = pathToFileURL(path.join(__dirname, '..', '..', '..', 'vendor', 'dsh-remote', 'lib', 'registry.js')).href;
    const registry = await import(registryUrl);
    const store = registry.loadMachines(machinesFile);
    const list = Array.isArray(store?.list) ? store.list : [];
    return list
      .filter((/** @type {any} */ entry) => entry && typeof entry.id === 'string' && entry.id.trim())
      .map((/** @type {any} */ entry) => ({
        machineRef: `ssh:${entry.id.trim()}`,
        kind: 'ssh',
        online: Boolean(entry.lastConnectedAt || entry.online),
        label: entry.name && entry.name !== entry.host ? entry.name : '',
        capabilities: ['worktree', 'git', 'fs', 'subprocess'],
        authorized: entry.authorized !== false,
      }));
  } catch {
    return [];
  }
}

/**
 * Filter candidate machines by authorization FIRST, count `totalAuthorized`, then apply
 * `includeOffline` and strict public allowlist projection.
 * @param {Array<Record<string, any>>} candidates
 * @param {{ botId: string, spaceId?: string, principalKind: string }} caller
 * @param {boolean} includeOffline
 */
function buildAuthorizedMachinesResponse(candidates, caller, includeOffline) {
  const authorized = [];
  const seenRefs = new Set();
  for (const raw of candidates) {
    if (!isMachineAuthorizedForCaller(raw, caller)) continue;
    const projected = projectPublicMachine(raw);
    if (!projected || seenRefs.has(projected.machineRef)) continue;
    seenRefs.add(projected.machineRef);
    authorized.push(projected);
  }
  const totalAuthorized = authorized.length;
  const machines = includeOffline ? authorized : authorized.filter((m) => m.online);
  return { ok: true, machines, totalAuthorized };
}

/** @param {unknown} payload */
function parseCloudMachinesRequest(payload) {
  if (!isPlainObject(payload) || !isPlainObject(payload.caller)) {
    return { ok: false, error: 'cloud-machines requires caller object' };
  }
  const botId = typeof payload.caller.botId === 'string' ? payload.caller.botId.trim() : '';
  const principalKind = typeof payload.caller.principalKind === 'string' ? payload.caller.principalKind.trim() : '';
  const spaceId = typeof payload.caller.spaceId === 'string' && payload.caller.spaceId.trim()
    ? payload.caller.spaceId.trim()
    : undefined;
  if (!botId || !principalKind) {
    return { ok: false, error: 'caller.botId and caller.principalKind are required' };
  }
  return {
    ok: true,
    request: {
      caller: { botId, principalKind, ...(spaceId ? { spaceId } : {}) },
      includeOffline: payload.includeOffline === true,
    },
  };
}

/** @param {any} req @param {any} res @param {any} desktop @param {{ readJsonPayload: Function, sendJson: Function, badRequest: Function }} io */
async function handleDesktopCloudMachines(req, res, desktop, { readJsonPayload, sendJson, badRequest }) {
  const payload = await readJsonPayload(req, res);
  if (!payload) return;
  const parsed = parseCloudMachinesRequest(payload);
  if (!parsed.ok || !parsed.request) {
    badRequest(res, parsed.error || 'invalid cloud-machines payload');
    return;
  }
  /** @type {Array<Record<string, any>>} */
  const candidates = [];
  if (typeof desktop.cloudMachines === 'function') {
    const raw = await desktop.cloudMachines(parsed.request);
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.machines) ? raw.machines : []);
    candidates.push(...list);
  } else {
    candidates.push({
      machineRef: 'local',
      kind: 'local',
      online: true,
      label: 'Local Desktop',
      capabilities: ['worktree', 'same-folder', 'subprocess', 'fs', 'git'],
    });
    if (typeof desktop.cloudStatus === 'function') {
      const st = await desktop.cloudStatus({});
      if (st?.signedIn) {
        candidates.push({
          machineRef: 'cloud:default',
          kind: 'cloud',
          online: true,
          label: 'Wisle Cloud Sandbox',
          capabilities: ['worktree', 'sandbox', 'diff'],
          sizes: ['s_1c2g', 'm_2c4g'],
          ...(st.activeSpaceId ? { spaceId: st.activeSpaceId } : {}),
        });
      }
    }
    if (typeof desktop.listSshMachines === 'function') {
      const sshList = await desktop.listSshMachines(parsed.request);
      if (Array.isArray(sshList)) candidates.push(...sshList);
    } else if (desktop.includeDefaultSshRegistry === true) {
      candidates.push(...(await loadSavedSshMachineCandidates(desktop.remoteWorkspacesRoot)));
    }
  }
  sendJson(res, 200, buildAuthorizedMachinesResponse(candidates, parsed.request.caller, parsed.request.includeOffline));
}

/** @param {string} method @param {Record<string, any>} params @param {unknown} commandPrefixes */
function validateDeviceRpcCommands(method, params, commandPrefixes) {
  if (COMMAND_EXEC_METHODS.has(method) || hasCommandExecutionParams(params)) {
    const spec = parseStructuredArgv(params);
    if (commandPrefixes !== undefined) {
      validateCommandPrefixesSpec(commandPrefixes);
      assertCommandPrefixesAllowed(spec.argv, commandPrefixes);
    }
    params.command = spec.command;
    params.args = spec.args;
    params.argv = spec.argv;
    return;
  }
  if (commandPrefixes !== undefined) {
    validateCommandPrefixesSpec(commandPrefixes);
  }
}

/** @param {unknown} payload @param {any} desktop */
async function validateCloudDeviceRpcPayload(payload, desktop) {
  if (!isPlainObject(payload)) throw createCloudError('VALIDATION_ERROR', 'cloud-device-rpc body must be an object');
  const machineRef = normalizeNonEmptyId(payload.machineRef, 'machineRef', 160);
  const method = normalizeNonEmptyId(payload.method, 'method', 128);
  const requestId = normalizeNonEmptyId(payload.requestId, 'requestId', 128);
  const params = isPlainObject(payload.params) ? { ...payload.params } : {};
  const leaseTtlMs = payload.leaseTtlMs !== undefined ? Number(payload.leaseTtlMs) : undefined;
  if (leaseTtlMs !== undefined && (!Number.isFinite(leaseTtlMs) || leaseTtlMs <= 0)) {
    throw createCloudError('VALIDATION_ERROR', 'leaseTtlMs must be a positive number');
  }
  assertPathPrefixesAllowed(params, payload.pathPrefixes);
  validateDeviceRpcCommands(method, params, payload.commandPrefixes);
  if (method === 'ports.forward') {
    await assertTargetNotBlockedControlOrigin({
      targetHost: typeof params.targetHost === 'string' && params.targetHost.trim() ? params.targetHost.trim() : '127.0.0.1',
      targetPort: Number(params.targetPort),
      blockedOrigins: desktop.blockedControlOrigins,
      lookupImpl: desktop.lookupHost,
    });
  }
  return {
    machineRef,
    method,
    params,
    requestId,
    ...(leaseTtlMs !== undefined ? { leaseTtlMs } : {}),
    ...(Array.isArray(payload.pathPrefixes) ? { pathPrefixes: payload.pathPrefixes } : {}),
    ...(Array.isArray(payload.commandPrefixes) ? { commandPrefixes: payload.commandPrefixes } : {}),
  };
}

const DEVICE_RPC_FORBIDDEN_CODES = new Set(['PATH_PREFIX_DENIED', 'COMMAND_PREFIX_DENIED', 'SSRF_CONTROL_ORIGIN_BLOCKED']);

/**
 * Validate and execute `POST /desktop/cloud-device-rpc`.
 * Enforces `pathPrefixes`, structured `argv[]` only, `commandPrefixes`, and control-origin SSRF blocking.
 * @param {any} req @param {any} res @param {any} desktop @param {{ readJsonPayload: Function, sendJson: Function, badRequest: Function }} io
 */
async function handleDesktopCloudDeviceRpc(req, res, desktop, { readJsonPayload, sendJson }) {
  const payload = await readJsonPayload(req, res);
  if (!payload) return;
  let validated;
  try {
    validated = await validateCloudDeviceRpcPayload(payload, desktop);
  } catch (error) {
    const code = errorCodeOf(error);
    sendJson(res, DEVICE_RPC_FORBIDDEN_CODES.has(code) ? 403 : 400, { ok: false, code: code || 'VALIDATION_ERROR', error: errorMessageOf(error) });
    return;
  }
  if (typeof desktop.cloudDeviceRpc !== 'function') {
    sendJson(res, 503, { ok: false, code: 'CLOUD_DEVICE_RPC_UNAVAILABLE', error: 'cloudDeviceRpc handler is unavailable' });
    return;
  }
  try {
    const result = await desktop.cloudDeviceRpc(validated);
    sendJson(res, 200, isPlainObject(result) ? { ok: result.ok !== false, ...result } : { ok: true, result });
  } catch (error) {
    const code = errorCodeOf(error);
    sendJson(res, DEVICE_RPC_FORBIDDEN_CODES.has(code) ? 403 : 500, { ok: false, code: code || 'CLOUD_DEVICE_RPC_FAILED', error: errorMessageOf(error) });
  }
}

/** @param {Record<string, any>} payload */
function parseOptionalSpaceSessionInputs(payload) {
  /** @type {Record<string, any>} */
  const extra = {};
  if (typeof payload.spaceId === 'string' && payload.spaceId.trim()) extra.spaceId = payload.spaceId.trim();
  if (payload.workspaceRef !== undefined) extra.workspaceRef = payload.workspaceRef;
  if (typeof payload.dispatchId === 'string' && payload.dispatchId.trim()) extra.dispatchId = payload.dispatchId.trim();
  if (Number.isFinite(payload.leaseTtlMs) && Number(payload.leaseTtlMs) > 0) extra.leaseTtlMs = Number(payload.leaseTtlMs);
  if (payload.prompt !== undefined) {
    if (typeof payload.prompt !== 'string' || !payload.prompt.trim()) {
      return { ok: false, error: 'prompt must be a non-empty string' };
    }
    extra.prompt = payload.prompt;
  }
  if (payload.verifyArgv !== undefined) {
    try {
      extra.verifyArgv = parseStructuredArgv({ argv: payload.verifyArgv }).argv;
    } catch (err) {
      return { ok: false, error: errorMessageOf(err) };
    }
  }
  return { ok: true, extra };
}

/** @param {unknown} payload */
function parseCloudSpaceSessionRequest(payload) {
  if (!isPlainObject(payload)) return { ok: false, error: 'cloud-space-session body must be an object' };
  const action = typeof payload.action === 'string' ? payload.action.trim() : '';
  if (!VALID_SPACE_SESSION_ACTIONS.has(action)) return { ok: false, error: `unsupported cloud-space-session action: ${action || 'missing'}` };
  const machineRef = typeof payload.machineRef === 'string' ? payload.machineRef.trim() : '';
  const requestId = typeof payload.requestId === 'string' ? payload.requestId.trim() : '';
  if (!machineRef || !requestId) return { ok: false, error: 'machineRef and requestId are required' };
  const machineSize = payload.machineSize !== undefined ? String(payload.machineSize).trim() : '';
  if (machineSize && !VALID_CLOUD_MACHINE_SIZES.has(machineSize)) return { ok: false, error: `unsupported machineSize: ${machineSize}` };
  const extras = parseOptionalSpaceSessionInputs(payload);
  if (!extras.ok) return { ok: false, error: extras.error };
  return {
    ok: true,
    request: {
      action,
      machineRef,
      requestId,
      ...(machineSize ? { machineSize } : {}),
      ...extras.extra,
    },
  };
}

/** @param {any} req @param {any} res @param {any} desktop @param {{ readJsonPayload: Function, sendJson: Function, badRequest: Function }} io */
async function handleDesktopCloudSpaceSession(req, res, desktop, { readJsonPayload, sendJson, badRequest }) {
  const payload = await readJsonPayload(req, res);
  if (!payload) return;
  const parsed = parseCloudSpaceSessionRequest(payload);
  if (!parsed.ok || !parsed.request) { badRequest(res, parsed.error || 'invalid cloud-space-session payload'); return; }
  if (typeof desktop.cloudSpaceSession !== 'function') {
    sendJson(res, 503, { ok: false, code: 'CLOUD_SPACE_SESSION_UNAVAILABLE', error: 'cloudSpaceSession handler is unavailable' });
    return;
  }
  const result = await desktop.cloudSpaceSession(parsed.request);
  sendJson(res, 200, isPlainObject(result) ? { ok: result.ok !== false, ...result } : { ok: true, result });
}

/** @param {unknown} raw @param {string} fieldName */
function parseOptionalNonNegInt(raw, fieldName) {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
    return { ok: false, error: `${fieldName} must be a non-negative integer` };
  }
  return { ok: true, value: raw };
}

/** @param {Record<string, any>} payload @param {string[]} keys */
function pickOptionalTrimmedStrings(payload, keys) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const key of keys) {
    const val = payload[key];
    if (typeof val === 'string' && val.trim()) out[key] = val.trim();
  }
  return out;
}

/** @param {unknown} payload */
function parseCloudWorkspaceMoveRequest(payload) {
  if (!isPlainObject(payload)) return { ok: false, error: 'cloud-workspace-move body must be an object' };
  const reqFields = pickOptionalTrimmedStrings(payload, ['requestId', 'sourceMachineRef', 'targetMachineRef']);
  if (!reqFields.requestId || !reqFields.sourceMachineRef || !reqFields.targetMachineRef || payload.workspaceRef === undefined) {
    return { ok: false, error: 'requestId, sourceMachineRef, targetMachineRef, and workspaceRef are required' };
  }
  const expectedAuthEpoch = parseOptionalNonNegInt(payload.expectedAuthEpoch, 'expectedAuthEpoch');
  if (!expectedAuthEpoch.ok) return { ok: false, error: expectedAuthEpoch.error };
  const hasGen = payload.expectedGeneration !== undefined;
  const expectedSourceGen = parseOptionalNonNegInt(
    hasGen ? payload.expectedGeneration : payload.expectedSourceGeneration,
    hasGen ? 'expectedGeneration' : 'expectedSourceGeneration',
  );
  if (!expectedSourceGen.ok) return { ok: false, error: expectedSourceGen.error };
  const optionalStrings = pickOptionalTrimmedStrings(payload, [
    'moveId', 'sourcePath', 'expectedHostId', 'targetHostId', 'spaceId', 'sessionId',
  ]);
  return {
    ok: true,
    request: {
      ...reqFields,
      ...optionalStrings,
      workspaceRef: payload.workspaceRef,
      ...(payload.targetWorkspaceRef !== undefined ? { targetWorkspaceRef: payload.targetWorkspaceRef } : {}),
      ...(payload.commitRemoteLocation === true ? { commitRemoteLocation: true } : {}),
      ...(expectedAuthEpoch.value !== undefined ? { expectedAuthEpoch: expectedAuthEpoch.value } : {}),
      ...(expectedSourceGen.value !== undefined
        ? { expectedSourceGeneration: expectedSourceGen.value, expectedGeneration: expectedSourceGen.value }
        : {}),
    },
  };
}

/** @param {string} code */
function workspaceMoveErrorStatus(code) {
  if (
    code === 'MOVE_AUTH_EPOCH_CONFLICT'
    || code === 'MOVE_SOURCE_GENERATION_CONFLICT'
    || code === 'MOVE_LOCATION_CAS_CONFLICT'
    || code === 'REQUEST_ID_CONFLICT'
  ) return 409;
  return code === 'MOVE_STAGING_DIGEST_MISMATCH' || code === 'VALIDATION_ERROR' ? 400 : 500;
}

/** @param {any} req @param {any} res @param {any} desktop @param {{ readJsonPayload: Function, sendJson: Function, badRequest: Function }} io */
async function handleDesktopCloudWorkspaceMove(req, res, desktop, { readJsonPayload, sendJson, badRequest }) {
  const payload = await readJsonPayload(req, res);
  if (!payload) return;
  const parsed = parseCloudWorkspaceMoveRequest(payload);
  if (!parsed.ok || !parsed.request) { badRequest(res, parsed.error || 'invalid cloud-workspace-move payload'); return; }
  if (typeof desktop.cloudWorkspaceMove !== 'function') {
    sendJson(res, 503, { ok: false, code: 'CLOUD_WORKSPACE_MOVE_UNAVAILABLE', error: 'cloudWorkspaceMove handler is unavailable' });
    return;
  }
  try {
    const result = await desktop.cloudWorkspaceMove(parsed.request);
    sendJson(res, 200, isPlainObject(result) ? { ok: result.ok !== false, ...result } : { ok: true, result });
  } catch (error) {
    const code = errorCodeOf(error);
    sendJson(res, workspaceMoveErrorStatus(code), { ok: false, code: code || 'CLOUD_WORKSPACE_MOVE_FAILED', error: errorMessageOf(error) });
  }
}

/** @param {unknown} payload */
function parseCloudBillingRequest(payload) {
  if (!isPlainObject(payload)) return { ok: false, error: 'cloud-billing body must be an object' };
  const action = typeof payload.action === 'string' ? payload.action.trim() : '';
  const dispatchId = typeof payload.dispatchId === 'string' ? payload.dispatchId.trim() : '';
  if (!VALID_BILLING_ACTIONS.has(action) || !dispatchId) {
    return { ok: false, error: 'cloud-billing requires valid action (reserve|settle|release|meter) and dispatchId' };
  }
  return {
    ok: true,
    request: {
      action,
      dispatchId,
      ...(typeof payload.reservationId === 'string' && payload.reservationId.trim() ? { reservationId: payload.reservationId.trim() } : {}),
      ...(payload.estimatedUsd !== undefined ? { estimatedUsd: Number(payload.estimatedUsd) } : {}),
      ...(payload.actualUsd !== undefined ? { actualUsd: Number(payload.actualUsd) } : {}),
      ...(payload.deltaUsd !== undefined ? { deltaUsd: Number(payload.deltaUsd) } : {}),
      ...(payload.cumulativeUsd !== undefined ? { cumulativeUsd: Number(payload.cumulativeUsd) } : {}),
      ...(payload.hardCapUsd !== undefined ? { hardCapUsd: Number(payload.hardCapUsd) } : {}),
      ...(typeof payload.usageEventId === 'string' && payload.usageEventId.trim() ? { usageEventId: payload.usageEventId.trim() } : {}),
      ...(typeof payload.reason === 'string' && payload.reason.trim() ? { reason: payload.reason.trim() } : {}),
    },
  };
}

/** @param {string} code */
function billingErrorStatus(code) {
  if (code === 'BILLING_INSUFFICIENT_BUDGET') return 402;
  if (
    code === 'BILLING_RESERVATION_CONFLICT'
    || code === 'BILLING_SETTLE_CONFLICT'
    || code === 'BILLING_ALREADY_SETTLED'
    || code === 'METERING_EVENT_CONFLICT'
  ) return 409;
  return 400;
}

/** @param {any} req @param {any} res @param {any} desktop @param {{ readJsonPayload: Function, sendJson: Function, badRequest: Function }} io */
async function handleDesktopCloudBilling(req, res, desktop, { readJsonPayload, sendJson, badRequest }) {
  const payload = await readJsonPayload(req, res);
  if (!payload) return;
  const parsed = parseCloudBillingRequest(payload);
  if (!parsed.ok || !parsed.request) { badRequest(res, parsed.error || 'invalid cloud-billing payload'); return; }
  const handler = parsed.request.action === 'meter' && typeof desktop.cloudWorkerMetering === 'function'
    ? desktop.cloudWorkerMetering
    : desktop.cloudBilling;
  if (typeof handler !== 'function') {
    sendJson(res, 503, { ok: false, code: 'CLOUD_BILLING_UNAVAILABLE', error: 'cloudBilling handler is unavailable' });
    return;
  }
  try {
    const result = await handler(parsed.request);
    if (
      parsed.request.action === 'reserve'
      && result?.ok !== false
      && result?.reservation
      && typeof desktop.syncWorkerMeteringReservation === 'function'
    ) {
      desktop.syncWorkerMeteringReservation(result.reservation);
    }
    sendJson(res, 200, isPlainObject(result) ? { ok: result.ok !== false, ...result } : { ok: true, result });
  } catch (error) {
    const code = errorCodeOf(error);
    sendJson(res, billingErrorStatus(code), { ok: false, code: code || 'CLOUD_BILLING_FAILED', error: errorMessageOf(error) });
  }
}

/** @param {any} req @param {any} res @param {any} desktop @param {{ readJsonPayload: Function, sendJson: Function, badRequest: Function }} io */
async function handleDesktopDecisionLedger(req, res, desktop, { readJsonPayload, sendJson }) {
  const payload = await readJsonPayload(req, res);
  if (!payload) return;
  const direct = typeof desktop.decisionLedger === 'function'
    ? desktop.decisionLedger
    : (desktop.decisionCoordinator && desktop.deliveryLedger
      ? (/** @type {any} */ body) => executeDecisionLedgerAction(desktop.decisionCoordinator, desktop.deliveryLedger, body)
      : null);
  if (!direct) {
    sendJson(res, 503, { ok: false, code: 'DECISION_LEDGER_UNAVAILABLE', error: 'decisionLedger handler is unavailable' });
    return;
  }
  try {
    const result = await direct(payload);
    sendJson(res, 200, isPlainObject(result) ? result : { ok: true, result });
  } catch (error) {
    const code = errorCodeOf(error);
    const isValidation = error instanceof TypeError || code === 'VALIDATION_ERROR';
    sendJson(res, isValidation ? 400 : 500, {
      ok: false,
      code: isValidation ? 'VALIDATION_ERROR' : (code || 'DECISION_LEDGER_FAILED'),
      error: errorMessageOf(error),
    });
  }
}

/**
 * Dispatch the narrow `captain-cloud-control` routes (`/desktop/cloud-*` and `/desktop/decision-ledger`). Returns `true` if handled.
 * @param {any} req @param {any} res @param {string} pathname @param {any} desktop
 * @param {{ readJsonPayload: Function, sendJson: Function, badRequest: Function }} io
 * @returns {Promise<boolean>}
 */
async function dispatchCaptainCloudRoute(req, res, pathname, desktop, io) {
  if (req.method !== 'POST') return false;
  if (pathname === '/desktop/cloud-machines') { await handleDesktopCloudMachines(req, res, desktop, io); return true; }
  if (pathname === '/desktop/cloud-device-rpc') { await handleDesktopCloudDeviceRpc(req, res, desktop, io); return true; }
  if (pathname === '/desktop/cloud-space-session') { await handleDesktopCloudSpaceSession(req, res, desktop, io); return true; }
  if (pathname === '/desktop/cloud-workspace-move') { await handleDesktopCloudWorkspaceMove(req, res, desktop, io); return true; }
  if (pathname === '/desktop/cloud-billing') { await handleDesktopCloudBilling(req, res, desktop, io); return true; }
  if (pathname === '/desktop/decision-ledger') { await handleDesktopDecisionLedger(req, res, desktop, io); return true; }
  return false;
}

module.exports = {
  resolveCaptainAuthContext,
  mintCaptainControlToken,
  revokeCaptainControlToken,
  authorizeCaptainScopeBoundary,
  dispatchCaptainCloudRoute,
};
