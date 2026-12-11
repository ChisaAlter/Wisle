// Shared Whale UI state-tag stripping, state-patch validation, and persistence helpers.

const WHALE_UI_STATE_TAG_RE = /\n*[ \t]*<whale-ui-state\b[^>]*>[\s\S]*?<\/whale-ui-state>(?:[ \t\n]*<whale-ui-state\b[^>]*>[\s\S]*?<\/whale-ui-state>)*[ \t]*\n*/gu;
const STATE_PATCH_KEY_RE = /^\$[\p{ID_Start}_][\p{ID_Continue}_]*$/u;
const MAX_STATE_PATCH_KEYS = 64;
const MAX_TARGET_ID_LENGTH = 256;
const STATE_STORAGE_PREFIX = 'whale-ui:state:v2:';
const APPLIED_PATCH_STORAGE_KEY = 'whale-ui:applied-patches:v1';
const MAX_APPLIED_PATCH_CALLS = 256;
const CARD_KEY_PREFIXES = new Set(['tool', 'fence', 'gen', 'md']);

/** @type {Map<string, string>} */
const fallbackAppliedCalls = new Map();

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
export function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Strip silent `<whale-ui-state>` context tags and surrounding blank lines from user-facing text.
 * Mirrors desktop `MessageItem.tsx#stripWhaleUiStateTags`.
 * @param {unknown} input
 * @returns {string}
 */
export function stripWhaleUiStateTags(input) {
  const text = typeof input === 'string' ? input : String(input ?? '');
  if (!text.includes('<whale-ui-state')) return text;
  return text
    .replace(/\r\n/gu, '\n')
    .replace(WHALE_UI_STATE_TAG_RE, (match, offset, source) => {
      const before = offset > 0 ? source.slice(0, offset) : '';
      const after = source.slice(offset + match.length);
      if (before.trim() === '' || after.trim() === '') return '';
      return '\n\n';
    })
    .replace(/^\n+|\n+$/gu, '');
}

/**
 * Validate a `statePatch` payload per `src/whale-ui/viewer/protocol.ts`.
 * @param {unknown} patch
 * @returns {patch is Record<string, any>}
 */
export function isValidWhaleUiStatePatch(patch) {
  if (!isPlainRecord(patch)) return false;
  const keys = Object.keys(patch);
  if (keys.length === 0 || keys.length > MAX_STATE_PATCH_KEYS) return false;
  return keys.every((key) => STATE_PATCH_KEY_RE.test(key) && patch[key] !== undefined);
}

/**
 * Merge a `$var` state patch into a persisted or live Whale UI state record using canonical v1 envelope shape.
 * @param {unknown} current
 * @param {Record<string, any>} patch
 * @returns {Record<string, any>}
 */
export function mergeWhaleUiStatePatch(current, patch) {
  const base = isPlainRecord(current) ? current : {};
  const existingValues = base.format === 'whale-ui-state' && isPlainRecord(base.values)
    ? base.values
    : base;
  return {
    format: 'whale-ui-state',
    version: 1,
    values: { ...existingValues, ...patch },
  };
}

/**
 * @param {unknown} rawTargetId
 * @returns {string}
 */
function normalizeTargetId(rawTargetId) {
  if (typeof rawTargetId !== 'string') return '';
  const trimmed = rawTargetId.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_TARGET_ID_LENGTH ? trimmed : '';
}

/**
 * Extract a `state-patch` descriptor from `tool/result` metadata or parsed `render_ui` arguments.
 * @param {any} metaUi
 * @param {any} parsedArgs
 * @param {string} callId
 * @param {boolean} streaming
 * @returns {{ mode: 'state-patch', targetId: string, statePatch: Record<string, any> | null, callId: string, streaming: boolean } | null}
 */
export function extractWhaleUiStatePatch(metaUi, parsedArgs, callId, streaming) {
  if (isPlainRecord(metaUi) && metaUi.mode === 'state-patch') {
    const targetId = normalizeTargetId(metaUi.targetId);
    const statePatch = isValidWhaleUiStatePatch(metaUi.statePatch) ? metaUi.statePatch : null;
    if (targetId && statePatch) {
      return {
        mode: 'state-patch',
        targetId,
        statePatch,
        callId: String(callId || metaUi.callId || ''),
        streaming: false,
      };
    }
  }
  if (isPlainRecord(parsedArgs) && (parsedArgs.targetId !== undefined || parsedArgs.statePatch !== undefined)) {
    return {
      mode: 'state-patch',
      targetId: normalizeTargetId(parsedArgs.targetId),
      statePatch: isValidWhaleUiStatePatch(parsedArgs.statePatch) ? parsedArgs.statePatch : null,
      callId: String(callId || ''),
      streaming: Boolean(streaming),
    };
  }
  return null;
}

/**
 * Detect a streaming (partial JSON) `render_ui` state-patch call before full JSON completes.
 * @param {string} argsRaw
 * @param {string | null} partialTargetId
 * @param {string} callId
 * @param {boolean} streaming
 * @returns {{ mode: 'state-patch', targetId: string, statePatch: null, callId: string, streaming: boolean } | null}
 */
export function extractPartialWhaleUiStatePatch(argsRaw, partialTargetId, callId, streaming) {
  if (partialTargetId === null && !/"statePatch"\s*:/.test(argsRaw)) return null;
  return {
    mode: 'state-patch',
    targetId: normalizeTargetId(partialTargetId),
    statePatch: null,
    callId: String(callId || ''),
    streaming: Boolean(streaming),
  };
}

/** @param {string} segment */
function safeDecodeSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Resolve session-owned candidate instance IDs for a `targetId`, strictly rejecting cross-session prefixes.
 * @param {string} sessionId
 * @param {string} targetId
 * @returns {{ kind: 'latest' | 'candidates' | 'cross-session' | 'invalid', candidates: string[] }}
 */
export function resolveSessionTargetCandidates(sessionId, targetId) {
  const owner = typeof sessionId === 'string' ? sessionId.trim() : '';
  const target = normalizeTargetId(targetId);
  if (!owner || !target) return { kind: 'invalid', candidates: [] };
  if (target === 'latest') return { kind: 'latest', candidates: [] };

  const colon = target.indexOf(':');
  if (colon <= 0) {
    return { kind: 'candidates', candidates: [`${owner}:${target}`, `${owner}:tool:${target}`] };
  }

  const rawPrefix = target.slice(0, colon);
  const decodedPrefix = safeDecodeSegment(rawPrefix);
  if (CARD_KEY_PREFIXES.has(rawPrefix)) {
    return { kind: 'candidates', candidates: [`${owner}:${target}`] };
  }
  if (rawPrefix !== owner && decodedPrefix !== owner) {
    return { kind: 'cross-session', candidates: [] };
  }

  const rest = target.slice(colon + 1);
  const decodedRest = rest.split(':').map(safeDecodeSegment).join(':');
  const candidates = [target];
  const canonical = `${owner}:${decodedRest}`;
  if (!candidates.includes(canonical)) candidates.push(canonical);
  return { kind: 'candidates', candidates };
}

/** @returns {Storage | null} */
function safeStorage() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

/**
 * Read persisted Whale UI interaction state if present; returns `null` when absent.
 * @param {string} instanceId
 * @returns {Record<string, any> | null}
 */
export function readPersistedWhaleUiState(instanceId) {
  const storage = safeStorage();
  if (!storage || !instanceId) return null;
  try {
    const raw = storage.getItem(`${STATE_STORAGE_PREFIX}${instanceId}`);
    if (raw === null) return null;
    const envelope = JSON.parse(raw);
    if (isPlainRecord(envelope) && envelope.version === 2 && isPlainRecord(envelope.state)) {
      return envelope.state;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Persist Whale UI interaction state synchronously.
 * @param {string} instanceId
 * @param {Record<string, any>} nextState
 */
export function savePersistedWhaleUiState(instanceId, nextState) {
  const storage = safeStorage();
  if (!storage || !instanceId || !isPlainRecord(nextState)) return;
  try {
    storage.setItem(`${STATE_STORAGE_PREFIX}${instanceId}`, JSON.stringify({ version: 2, state: nextState }));
  } catch { /* ignore storage quota or privacy-mode errors */ }
}

/**
 * @returns {Array<{ key: string, targetId: string }>}
 */
function loadAppliedPatchEntries() {
  const storage = safeStorage();
  if (!storage) {
    return [...fallbackAppliedCalls.entries()].map(([key, targetId]) => ({ key, targetId }));
  }
  try {
    const raw = storage.getItem(APPLIED_PATCH_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item) => isPlainRecord(item) && typeof item.key === 'string' && typeof item.targetId === 'string',
    );
  } catch {
    return [];
  }
}

/**
 * @param {Array<{ key: string, targetId: string }>} entries
 */
function saveAppliedPatchEntries(entries) {
  const bounded = entries.slice(-MAX_APPLIED_PATCH_CALLS);
  const storage = safeStorage();
  if (!storage) {
    fallbackAppliedCalls.clear();
    for (const entry of bounded) fallbackAppliedCalls.set(entry.key, entry.targetId);
    return;
  }
  try {
    storage.setItem(APPLIED_PATCH_STORAGE_KEY, JSON.stringify(bounded));
  } catch { /* ignore storage quota or privacy-mode errors */ }
}

/**
 * Look up a previously applied `state-patch` call record (`null` if never applied).
 * @param {string} callKey
 * @returns {{ key: string, targetId: string } | null}
 */
export function getAppliedWhaleUiPatchCall(callKey) {
  if (!callKey) return null;
  const entries = loadAppliedPatchEntries();
  return entries.find((item) => item.key === callKey) || null;
}

/**
 * Persist one applied `state-patch` call inside a bounded FIFO set to prevent replay after reload.
 * @param {string} callKey
 * @param {string} targetId
 */
export function recordAppliedWhaleUiPatchCall(callKey, targetId) {
  if (!callKey || !targetId) return;
  const entries = loadAppliedPatchEntries().filter((item) => item.key !== callKey);
  entries.push({ key: callKey, targetId });
  saveAppliedPatchEntries(entries);
}

/**
 * Format the single-line confirmation summary matching desktop `WhaleUiPanelToolView.tsx`.
 * @param {{ targetId?: string, statePatch?: Record<string, any> | null, streaming?: boolean, applied?: boolean, locale?: string }} opts
 * @returns {string}
 */
export function formatWhaleUiStatePatchSummary({ targetId = '', statePatch = null, streaming = false, applied = true, locale = 'zh' }) {
  const isZh = locale !== 'en';
  if (streaming) {
    return isZh ? '正在更新 Whale UI 状态…' : 'Updating Whale UI state…';
  }
  const keys = isPlainRecord(statePatch) ? Object.keys(statePatch).join(', ') : '';
  if (!applied) {
    const target = targetId || 'unknown';
    return isZh
      ? `未找到可更新的 Whale UI 界面（${target}）`
      : `No Whale UI surface found to update (${target})`;
  }
  return isZh
    ? `已原地更新 Whale UI 状态${keys ? `（${keys}）` : ''}`
    : `Updated Whale UI state in place${keys ? ` (${keys})` : ''}`;
}

/**
 * Pure session-scoped `state-patch` router shared by Mobile Web host runtime.
 * Enforces session ownership, target existence, `$var` validation, and persisted `callId` replay guards.
 * @param {{
 *   sessionId: string,
 *   callId: string,
 *   targetId: string,
 *   patch: Record<string, any>,
 *   instances: Map<string, any>,
 *   stateStore: Map<string, any>,
 *   onTouch?: (entry: any) => void,
 *   onPostPatch?: (entry: any, patch: Record<string, any>) => void,
 * }} input
 * @returns {{ applied: boolean, deduplicated: boolean, targetId: string | null, patchedKeys: string[] }}
 */
export function routeWhaleUiStatePatchCall({
  sessionId,
  callId,
  targetId,
  patch,
  instances,
  stateStore,
  onTouch,
  onPostPatch,
}) {
  const owner = String(sessionId || '').trim();
  const id = String(callId || '').trim();
  if (!owner || !id || !isValidWhaleUiStatePatch(patch)) {
    return { applied: false, deduplicated: false, targetId: null, patchedKeys: [] };
  }
  const callKey = `${owner}:${id}`;
  const prior = getAppliedWhaleUiPatchCall(callKey);
  if (prior) {
    return { applied: true, deduplicated: true, targetId: prior.targetId, patchedKeys: Object.keys(patch) };
  }
  const resolved = resolveMountedOrPersistedTarget(owner, targetId, instances, stateStore);
  if (!resolved) {
    return { applied: false, deduplicated: false, targetId: null, patchedKeys: [] };
  }
  const merged = mergeWhaleUiStatePatch(resolved.currentState, patch);
  stateStore.set(resolved.instanceId, merged);
  savePersistedWhaleUiState(resolved.instanceId, merged);
  if (resolved.entry) {
    resolved.entry.state = merged;
    if (onTouch) onTouch(resolved.entry);
    if (onPostPatch) onPostPatch(resolved.entry, patch);
  }
  recordAppliedWhaleUiPatchCall(callKey, resolved.instanceId);
  return { applied: true, deduplicated: false, targetId: resolved.instanceId, patchedKeys: Object.keys(patch) };
}

/**
 * @param {string} owner
 * @param {string} targetId
 * @param {Map<string, any>} instances
 * @param {Map<string, any>} stateStore
 * @returns {{ instanceId: string, entry: any, currentState: Record<string, any> } | null}
 */
function resolveMountedOrPersistedTarget(owner, targetId, instances, stateStore) {
  const lookup = resolveSessionTargetCandidates(owner, targetId);
  if (lookup.kind === 'invalid' || lookup.kind === 'cross-session') return null;
  if (lookup.kind === 'latest') {
    let latest = null;
    for (const entry of instances.values()) {
      if (entry.sessionId === owner) latest = entry;
    }
    return latest ? { instanceId: latest.instanceId, entry: latest, currentState: latest.state || {} } : null;
  }
  for (const candidate of lookup.candidates) {
    const mounted = instances.get(candidate);
    if (mounted && mounted.sessionId === owner) {
      return { instanceId: mounted.instanceId, entry: mounted, currentState: mounted.state || {} };
    }
  }
  for (const candidate of lookup.candidates) {
    const persisted = stateStore.get(candidate) ?? readPersistedWhaleUiState(candidate);
    if (persisted !== null) {
      return { instanceId: candidate, entry: null, currentState: persisted };
    }
  }
  return null;
}
