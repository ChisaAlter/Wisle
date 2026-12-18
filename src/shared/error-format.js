'use strict';

/**
 * Pure error-formatting helpers separating concise user-facing summaries from
 * verbose multi-KB diagnostics (stack traces, StartupError composition dumps,
 * and child-process output tails).
 */

const MAX_SUMMARY_CHARS = 220;
const MAX_DETAIL_CHARS = 16 * 1024;
const MAX_FATAL_DIALOG_SUMMARY_CHARS = 280;

const ANSI_ESCAPE_RE = /\x1B\[[0-9;]*[A-Za-z]/g;
const ELECTRON_IPC_PREFIX_RE = /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i;
const STACK_FRAME_LINE_RE = /^\s*at\s+(?:async\s+)?(?:\S+\s+\(.*\)|(?:file:\/\/|node:|[A-Za-z]:\\|\/).*:\d+(?::\d+)?|\S+:\d+:\d+)/;
const DIAGNOSTIC_SECTION_RE = /^---\s+(?:startup entries|startup composition|missing services|plugin sources|plugins)\b/i;
const NODE_VERSION_LINE_RE = /^Node\.js\s+v\d+\.\d+\.\d+/i;
const STARTUP_REQUIRED_RE = /^((?:\S+:\s+)?startup failed:\s+[1-9]\d*\s+required plugins?\s+did not activate)\b/i;
const PORT_BIND_LINE_RE = /\blisten\s+(?:EADDRINUSE|EACCES|EADDRNOTAVAIL)\b[^\n]*/i;
const MODULE_NOT_FOUND_RE = /(?:Error\s+\[ERR_MODULE_NOT_FOUND\]|ERR_MODULE_NOT_FOUND):\s*Cannot find (module|package)\s+['"]([^'"]+)['"]/i;
const CANNOT_FIND_MODULE_RE = /Cannot find (module|package)\s+['"]([^'"]+)['"]/i;
const GENERIC_HEADLINE_RE = /^(?:startup failed|desktop host fatal error|plugin boot failed|error|failed)$/i;

/**
 * Truncate text safely without splitting UTF-16 surrogate pairs.
 * @param {string} text
 * @param {number} maxChars
 * @param {string} [ellipsis]
 * @returns {string}
 */
function clipText(text, maxChars, ellipsis = '…') {
  const str = String(text || '');
  if (!Number.isFinite(maxChars) || maxChars <= 0 || str.length <= maxChars) return str;
  const budget = Math.max(1, maxChars - ellipsis.length);
  const head = str.slice(0, budget).replace(/[\uD800-\uDBFF]$/u, '').trimEnd();
  return `${head}${ellipsis}`;
}

/**
 * Strip ANSI escape sequences and normalize line endings.
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeRawText(raw) {
  return String(raw == null ? '' : raw)
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/\r\n?/g, '\n')
    .trim();
}

/**
 * Strip Node.js stack frames and structured diagnostic dump sections from raw text.
 * @param {unknown} raw
 * @returns {string}
 */
function stripStackFrames(raw) {
  const normalized = normalizeRawText(raw);
  if (!normalized) return '';
  /** @type {string[]} */
  const kept = [];
  for (const line of normalized.split('\n')) {
    const trimmed = line.trim();
    if (DIAGNOSTIC_SECTION_RE.test(trimmed)) break;
    if (STACK_FRAME_LINE_RE.test(line)) continue;
    if (NODE_VERSION_LINE_RE.test(trimmed)) continue;
    kept.push(line);
  }
  return kept.join('\n').trim();
}

/**
 * Shorten an absolute/file-URL module path to a readable package or file basename.
 * @param {string} specifier
 * @returns {string}
 */
function shortenModuleSpecifier(specifier) {
  const cleaned = String(specifier || '').trim().replace(/^file:\/\/\/?/i, '');
  if (!cleaned) return '';
  if (cleaned.startsWith('@') || (!cleaned.includes('/') && !cleaned.includes('\\'))) {
    return cleaned;
  }
  const normalized = cleaned.replace(/\\/g, '/');
  const nmIndex = normalized.lastIndexOf('/node_modules/');
  if (nmIndex !== -1) {
    return normalized.slice(nmIndex + '/node_modules/'.length);
  }
  const segments = normalized.split('/').filter(Boolean);
  return segments.length ? segments[segments.length - 1] : cleaned;
}

/**
 * Extract a concise module-not-found cause snippet when present.
 * @param {string} text
 * @returns {string}
 */
function extractMissingModuleCause(text) {
  const errMatch = text.match(MODULE_NOT_FOUND_RE);
  if (errMatch) {
    const kind = errMatch[1].toLowerCase();
    const target = shortenModuleSpecifier(errMatch[2]);
    return `ERR_MODULE_NOT_FOUND: Cannot find ${kind} '${target}'`;
  }
  const plainMatch = text.match(CANNOT_FIND_MODULE_RE);
  if (plainMatch) {
    const kind = plainMatch[1].toLowerCase();
    const target = shortenModuleSpecifier(plainMatch[2]);
    return `Cannot find ${kind} '${target}'`;
  }
  return '';
}

/**
 * Extract a concise root-cause line from a startup failure block.
 * @param {string} text
 * @returns {string}
 */
function extractRootCause(text) {
  const portMatch = text.match(PORT_BIND_LINE_RE);
  if (portMatch) {
    return portMatch[0].trim();
  }
  const missingModule = extractMissingModuleCause(text);
  if (missingModule) {
    return missingModule;
  }
  for (const line of stripStackFrames(text).split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^(?:failed to import|invalid entry options|disabled expression failed):\s*/i.test(trimmed)) {
      return trimmed.replace(/^(?:failed to import|invalid entry options|disabled expression failed):\s*/i, '');
    }
    if (/^(?:[A-Z]\w*Error|Error)\s*(?:\[[^\]]+\])?:\s*\S/.test(trimmed)) {
      return trimmed;
    }
    if (/^[A-Za-z0-9@._/-]+:\s*import failed\b/i.test(trimmed)) {
      return trimmed;
    }
  }
  return '';
}

/**
 * Parse official app-boot `startupDiagnostic` output into a single concise summary line.
 * @param {string} text
 * @returns {string}
 */
function extractStartupPluginSummary(text) {
  const lines = normalizeRawText(text).split('\n');
  const firstNonEmpty = lines.find((line) => line.trim().length > 0)?.trim() || '';
  const headlineMatch = firstNonEmpty.match(STARTUP_REQUIRED_RE);
  if (!headlineMatch) return '';

  const headline = headlineMatch[1].trim();
  /** @type {string[]} */
  const pluginIds = [];
  let inFailedSection = false;
  for (const line of lines.slice(1)) {
    const trimmed = line.trim();
    if (DIAGNOSTIC_SECTION_RE.test(trimmed)) break;
    if (/^Failed plugins\s*\(\d+\):/i.test(trimmed)) {
      inFailedSection = true;
      continue;
    }
    if (/^Plugins waiting for services\s*\(\d+\):/i.test(trimmed)) {
      inFailedSection = false;
      continue;
    }
    if (inFailedSection && /^ {2}[A-Za-z0-9@._/-]+(?:\s+\(required\))?$/.test(line)) {
      const id = trimmed.replace(/\s+\(required\)$/i, '');
      if (id && !pluginIds.includes(id)) pluginIds.push(id);
    }
  }

  const shownIds = pluginIds.slice(0, 3);
  const idSuffix = shownIds.length
    ? ` (${shownIds.join(', ')}${pluginIds.length > shownIds.length ? `, +${pluginIds.length - shownIds.length}` : ''})`
    : '';
  const cause = extractRootCause(text);
  return cause ? `${headline}${idSuffix} — ${cause}` : `${headline}${idSuffix}`;
}

/**
 * Return the first meaningful, non-stack, non-dump line from raw error text.
 * @param {string} text
 * @returns {string}
 */
function firstMeaningfulLine(text) {
  const cleaned = stripStackFrames(text);
  if (!cleaned) return '';
  const lines = cleaned.split('\n').map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return '';
  for (const line of lines) {
    // Skip bare wrappers like `Error:` or inspect punctuation lines.
    if (/^(?:Error:|[{[\]},]+)$/i.test(line)) continue;
    return line;
  }
  return lines[0];
}

/**
 * Resolve a concrete cause from a companion diagnostic when the primary headline is generic.
 * @param {string} head
 * @param {string} diagnostic
 * @returns {string}
 */
function enrichGenericHeadline(head, diagnostic) {
  if (!diagnostic || !GENERIC_HEADLINE_RE.test(head)) return '';
  const diagStartup = extractStartupPluginSummary(diagnostic);
  if (diagStartup) return diagStartup;
  const diagFirst = diagnostic.split('\n').map((l) => l.trim()).find(Boolean) || '';
  if (!diagFirst || DIAGNOSTIC_SECTION_RE.test(diagFirst) || /^[{[\]]/.test(diagFirst)) return '';
  const cause = extractRootCause(diagnostic) || firstMeaningfulLine(diagnostic);
  if (!cause || head.toLowerCase().includes(cause.toLowerCase())) return '';
  return `${head}: ${cause}`;
}

/**
 * Summarize an arbitrary error string into a concise single-line UI message
 * without stack frames or 64 KiB diagnostic dumps.
 * @param {unknown} raw
 * @param {{ maxChars?: number, fallback?: string, diagnostic?: unknown }} [options]
 * @returns {string}
 */
function summarizeErrorText(raw, options = {}) {
  const maxChars = Number.isFinite(options.maxChars) ? /** @type {number} */ (options.maxChars) : MAX_SUMMARY_CHARS;
  const fallback = options.fallback !== undefined ? String(options.fallback) : 'Unknown error';
  const primary = normalizeRawText(raw).replace(ELECTRON_IPC_PREFIX_RE, '').trim();
  const diagnostic = normalizeRawText(options.diagnostic);

  if (!primary && !diagnostic) return fallback;

  const startupSummary = extractStartupPluginSummary(primary);
  if (startupSummary) return clipText(startupSummary.replace(/\s+/g, ' ').trim(), maxChars);

  const head = firstMeaningfulLine(primary);
  if (!head) {
    const diagHead = firstMeaningfulLine(diagnostic);
    return diagHead ? clipText(diagHead.replace(/\s+/g, ' ').trim(), maxChars) : fallback;
  }

  const enriched = enrichGenericHeadline(head, diagnostic);
  if (enriched) return clipText(enriched.replace(/\s+/g, ' ').trim(), maxChars);

  if (primary.includes('\n')) {
    const extraCause = extractRootCause(primary);
    if (extraCause && !head.toLowerCase().includes(extraCause.toLowerCase())) {
      return clipText(`${head} — ${extraCause}`.replace(/\s+/g, ' ').trim(), maxChars);
    }
  }

  return clipText(head.replace(/\s+/g, ' ').trim(), maxChars);
}

/**
 * Cap verbose diagnostic detail text for IPC snapshots and persisted records.
 * @param {unknown} raw
 * @param {number} [maxChars]
 * @returns {string}
 */
function capDiagnosticDetail(raw, maxChars = MAX_DETAIL_CHARS) {
  const normalized = normalizeRawText(raw);
  if (!normalized) return '';
  if (!Number.isFinite(maxChars) || maxChars <= 0 || normalized.length <= maxChars) {
    return normalized;
  }
  const notice = `\n… (truncated at ${maxChars} characters)`;
  const budget = Math.max(1, maxChars - notice.length);
  const head = normalized.slice(0, budget).replace(/[\uD800-\uDBFF]$/u, '');
  return `${head}${notice}`;
}

/**
 * Determine whether raw text contains multi-line, stack-trace, or overly long
 * diagnostic content that benefited from summarization.
 * @param {unknown} raw
 * @param {number} [maxChars]
 * @returns {boolean}
 */
function isVerboseErrorText(raw, maxChars = MAX_SUMMARY_CHARS) {
  const normalized = normalizeRawText(raw);
  if (!normalized) return false;
  return normalized.includes('\n') || normalized.length > maxChars;
}

/**
 * Determine whether raw text contains stack frames or structured diagnostic dump sections.
 * @param {unknown} raw
 * @returns {boolean}
 */
function hasStackOrDiagnosticDump(raw) {
  const normalized = normalizeRawText(raw);
  if (!normalized) return false;
  for (const line of normalized.split('\n')) {
    if (STACK_FRAME_LINE_RE.test(line) || DIAGNOSTIC_SECTION_RE.test(line.trim())) {
      return true;
    }
  }
  return false;
}

module.exports = {
  MAX_SUMMARY_CHARS,
  MAX_DETAIL_CHARS,
  MAX_FATAL_DIALOG_SUMMARY_CHARS,
  clipText,
  stripStackFrames,
  shortenModuleSpecifier,
  extractStartupPluginSummary,
  summarizeErrorText,
  capDiagnosticDetail,
  isVerboseErrorText,
  hasStackOrDiagnosticDump,
};
