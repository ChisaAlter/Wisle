/**
 * Tool event parsing helpers shared by prompt hooks: names, args, target
 * paths, call ids, failure detection, and NOTES.md read detection.
 */
import path from 'node:path';

const NOTES_READ_TOOLS = new Set(['read', 'read_file', 'view_file']);

/** @param {string} a @param {string} b */
function samePath(a, b) {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

/** @param {any} event */
export function extractToolNameFromEvent(event) {
  if (!String(event?.type ?? '').startsWith('tool/')) return null;
  const name = event?.data?.name ?? event?.data?.toolName ?? event?.data?.tool ?? '';
  return typeof name === 'string' && name.trim() ? name.trim() : null;
}

/** @param {unknown} raw */
export function parseToolArgsObject(raw) {
  if (raw && typeof raw === 'object') return /** @type {Record<string, any>} */ (raw);
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch { return null; }
}

/** @param {any} event */
export function extractToolTargetPath(event) {
  const data = event?.data;
  const args = parseToolArgsObject(data?.arguments)
    ?? parseToolArgsObject(data?.args)
    ?? parseToolArgsObject(data?.input)
    ?? (data && typeof data === 'object' ? data : null);
  if (!args) return '';
  for (const key of ['path', 'filePath', 'file_path', 'target', 'Path']) {
    if (typeof args[key] === 'string' && args[key].trim()) return args[key].trim();
  }
  return '';
}

/** @param {any} event */
export function extractToolCallId(event) {
  const d = event?.data;
  if (!d || typeof d !== 'object') return '';
  const msg = d.message && typeof d.message === 'object' ? d.message : null;
  const candidates = [d.callId, d.toolCallId, d.tool_call_id, msg?.toolCallId, msg?.callId, msg?.tool_call_id, d.id];
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

/** @param {any} event */
export function isToolResultFailure(event) {
  const d = event?.data;
  if (!d || typeof d !== 'object') return false;
  return d.isError === true || d.message?.isError === true || Boolean(d.error)
    || d.ok === false || d.status === 'error' || d.status === 'failed';
}

/** @param {string | null} toolName @param {any} event @param {string} homeDir */
export function isNotesReadToolEvent(toolName, event, homeDir) {
  if (!toolName || !NOTES_READ_TOOLS.has(toolName.toLowerCase())) return false;
  const rawTarget = extractToolTargetPath(event);
  if (!rawTarget) return false;
  const normalized = rawTarget.replace(/\\/gu, '/');
  if (normalized === 'NOTES.md' || normalized === './NOTES.md') return true;
  if (!homeDir) return false;
  try { return samePath(rawTarget, path.join(homeDir, 'NOTES.md')); } catch { return false; }
}
