// Shared Whale UI context, state-patch validation, and persistence helpers.
import { parseMarkdown } from './markdown.js';

// The DSH wire preserves text blocks but not custom fields on them. The
// producer appends a separate context block, never an inline fragment.
const STATE_CONTEXT = /^\n\n<whale-ui-state (?:origin="whale-ui" )?surface="[^"<>]+" title="[^"<>]*">\n(\{[^\n]*\})\n<\/whale-ui-state>$/u;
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
function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} blocks @returns {any[]} */
export function visibleUserBlocks(blocks) {
  if (!Array.isArray(blocks)) return [];
  return blocks.filter((block, index) => {
    if (index === 0 || block?.type !== 'text' || typeof block.text !== 'string') return true;
    const match = STATE_CONTEXT.exec(block.text);
    if (!match) return true;
    try { return !isPlainRecord(JSON.parse(match[1])); }
    catch { return true; }
  });
}

/**
 * Validate a `statePatch` payload per `src/whale-ui/viewer/protocol.ts`.
 * @param {unknown} patch
 * @returns {patch is Record<string, any>}
 */
function isValidWhaleUiStatePatch(patch) {
  if (!isPlainRecord(patch)) return false;
  const keys = Object.keys(patch);
  if (keys.length === 0 || keys.length > MAX_STATE_PATCH_KEYS) return false;
  if (!keys.every((key) => STATE_PATCH_KEY_RE.test(key) && patch[key] !== undefined)) return false;
  return new TextEncoder().encode(JSON.stringify(patch)).length <= 32_768;
}

/**
 * Merge a `$var` state patch into a persisted or live Whale UI state record using canonical v1 envelope shape.
 * @param {unknown} current
 * @param {Record<string, any>} patch
 * @returns {Record<string, any>}
 */
function mergeWhaleUiStatePatch(current, patch) {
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

/** @param {any} meta @param {string} callId */
function validPatchMetadata(meta, callId) {
  return isPlainRecord(meta) && meta.version === 1 && meta.mode === 'state-patch'
    && (meta.callId === undefined || meta.callId === callId) && isValidWhaleUiStatePatch(meta.statePatch);
}

/**
 * Arguments describe an intention, never an instruction to modify a card.
 * Only a successful render_ui result owns a validated, executable patch.
 * @param {any} call @param {any} result @param {boolean} streaming
 */
export function settledStatePatch(call, result, streaming) {
  const meta = result?.meta?.whaleUi;
  const callId = String(call.callId || '');
  const targetId = normalizeTargetId(meta?.targetId);
  const descriptor = { mode: 'state-patch', targetId, callId, streaming, statePatch: null };
  if (call.interrupted || result?.canceled) return { ...descriptor, outcome: 'interrupted' };
  if (result?.isError || result?.error) return { ...descriptor, outcome: 'failed' };
  if (streaming) return { ...descriptor, outcome: 'pending' };
  if (call.name !== 'render_ui' || !callId.trim() || !result?.confirmed || !targetId || !validPatchMetadata(meta, callId)) {
    return { ...descriptor, outcome: 'invalid' };
  }
  return { ...descriptor, statePatch: meta.statePatch, outcome: 'confirmed' };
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
function resolveSessionTargetCandidates(sessionId, targetId) {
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
function getAppliedWhaleUiPatchCall(callKey) {
  if (!callKey) return null;
  const entries = loadAppliedPatchEntries();
  return entries.find((item) => item.key === callKey) || null;
}

/**
 * Persist one applied `state-patch` call inside a bounded FIFO set to prevent replay after reload.
 * @param {string} callKey
 * @param {string} targetId
 */
function recordAppliedWhaleUiPatchCall(callKey, targetId) {
  if (!callKey || !targetId) return;
  const entries = loadAppliedPatchEntries().filter((item) => item.key !== callKey);
  entries.push({ key: callKey, targetId });
  saveAppliedPatchEntries(entries);
}

/** @param {string | undefined} outcome @param {boolean} isZh */
function unconfirmedPatchSummary(outcome, isZh) {
  if (outcome === 'failed') return isZh ? '工具调用失败，卡片未更新' : 'Tool failed. Card not updated.';
  if (outcome === 'interrupted') return isZh ? '更新已中断，卡片未更改' : 'Update interrupted. Card unchanged.';
  return isZh ? '没有有效的更新结果，卡片未更改' : 'No valid update result. Card unchanged.';
}

/**
 * Format the single-line confirmation summary matching desktop `WhaleUiPanelToolView.tsx`.
 * @param {{ targetId?: string, statePatch?: Record<string, any> | null, streaming?: boolean, applied?: boolean, outcome?: string, locale?: string }} opts
 * @returns {string}
 */
export function formatWhaleUiStatePatchSummary({ targetId = '', statePatch = null, streaming = false, applied = false, outcome, locale = 'zh' }) {
  const isZh = locale !== 'en';
  if (streaming) {
    return isZh ? '正在更新交互界面状态…' : 'Updating interactive view state…';
  }
  if (outcome !== 'confirmed') return unconfirmedPatchSummary(outcome, isZh);
  const keys = isPlainRecord(statePatch) ? Object.keys(statePatch).join(', ') : '';
  if (!applied) {
    const target = targetId || (isZh ? '未知' : 'unknown');
    return isZh
      ? `未找到可更新的交互界面（${target}）`
      : `No interactive view found to update (${target})`;
  }
  return isZh
    ? `已更新交互界面状态${keys ? `（${keys}）` : ''}`
    : `Updated interactive view state${keys ? ` (${keys})` : ''}`;
}

/** Card keys must match app/log-rows.js and the UI-only fence counter in app/markdown.js.
 * @param {any} row @returns {string[]}
 */
function completedCardKeys(row) {
  if (row.role === 'turn-process') return row.rows.flatMap(completedCardKeys);
  if (row.whaleUi?.program && !row.whaleUi.streaming && !row.call?.interrupted && !row.call?.result?.isError
      && !['failed', 'canceled', 'cancelled', 'interrupted'].includes(row.status)) return ['tool:' + row.id];
  if (row.role !== 'assistant' || row.running || !/whale-ui/i.test(row.text)) return [];
  return parseMarkdown(row.text)
    .filter((/** @type {any} */ block) => block.uiFence && !block.streaming)
    .map((_, index) => (row.id || 'md') + ':fence:' + index);
}

/**
 * Apply confirmed results in log order before virtualization. An older page can
 * supply a missing target, so only remember successful deliveries. Never use
 * a later mounted surface as the historical meaning of "latest".
 * @param {string} sessionId @param {any[]} rows
 * @param {Map<string, any>} states @param {Map<string, any>} results
 * @param {(input: {sessionId: string, callId: string, targetId: string, patch: Record<string, any>}) => ReturnType<typeof routeWhaleUiStatePatchCall>} apply
 */
export function reconcileCardPatches(sessionId, rows, states, results, apply) {
  if (!rows.some(row => row.whaleUi?.outcome === 'confirmed')) return rows;
  let latest = '';
  let cursor = 0;
  return rows.map((row, index) => {
    const ui = row.whaleUi;
    if (ui?.outcome !== 'confirmed' || ui.streaming) return row;
    const key = `${sessionId}:${ui.callId}`;
    let result = results.get(key);
    if (!result) {
      // Only new deliveries need to resolve target identities from history.
      while (cursor < index) {
        for (const cardKey of completedCardKeys(rows[cursor++])) {
          latest = sessionId + ':' + cardKey;
          if (!states.has(latest)) states.set(latest, readPersistedWhaleUiState(latest) || {});
        }
      }
      const targetId = ui.targetId === 'latest' ? latest : ui.targetId;
      result = apply({ sessionId, callId: ui.callId, targetId, patch: ui.statePatch });
      if (result.applied) results.set(key, result);
    }
    return { ...row, whaleUi: { ...ui, result } };
  });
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
