'use strict';

/**
 * Dual-Layer Secret Scanner & Non-Destructive Export Redactor.
 *
 * Layer 1 (Path Barrier): Reuses `src/shared/secret-file-barrier.js` (including
 *   case-insensitive `.env` / `.env.*`, Windows trailing dot/space aliases,
 *   `.ssh`/`.aws`/`.gnupg`/`.kube`, while exempting `.env.example` etc.) plus
 *   private key & credential filename checks.
 * Layer 2 (Streaming Content Scanner): Maintains an `>= 8 KiB` cross-chunk
 *   overlap window + multi-line PEM state machine + provider secret patterns +
 *   Shannon entropy `>= 4.5` detector with bounded Base64 inspection.
 *
 * Non-destructive guarantees:
 * - Workspace diffs & Git blobs: BLOCK on hit without mutating files or rewriting Git history!
 * - Session/teammate JSONL export: redact ONLY on a newly produced export copy; NEVER mutate local source!
 */

const path = require('node:path');
const {
  isSecretEnvFileName,
  hasSensitivePathSegment,
  isSensitiveSecretPath,
} = require('../../../shared/secret-file-barrier');

const DEFAULT_OVERLAP_BYTES = 8192;
const DEFAULT_ENTROPY_THRESHOLD = 4.5;
const DEFAULT_MAX_MATCHES = 200;
const MAX_BASE64_DECODE_BUDGET = 32768;

const SENSITIVE_FILENAMES = Object.freeze(new Set([
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'id_ed25519_sk',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '_netrc',
  '.git-credentials',
  'credentials.json',
  'application_default_credentials.json',
]));

const SENSITIVE_EXTENSIONS = Object.freeze(new Set([
  '.pem',
  '.p12',
  '.pfx',
  '.key',
  '.jks',
  '.keystore',
]));

/** @type {ReadonlyArray<{ id: string, label: string, regex: RegExp }>} */
const PROVIDER_SECRET_RULES = Object.freeze([
  { id: 'aws-access-key', label: 'AWS Access Key ID', regex: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[0-9A-Z]{16}\b/g },
  { id: 'github-pat', label: 'GitHub Personal Access Token', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b/g },
  { id: 'github-fine-pat', label: 'GitHub Fine-Grained PAT', regex: /\bgithub_pat_[A-Za-z0-9_]{40,}\b/g },
  { id: 'anthropic-key', label: 'Anthropic API Key', regex: /\bsk-ant-(?:api\d+-)?[A-Za-z0-9_-]{24,}\b/g },
  { id: 'openai-key', label: 'OpenAI/Provider API Key', regex: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{24,}\b/g },
  { id: 'stripe-key', label: 'Stripe Live Secret Key', regex: /\b(?:sk|rk)_live_[A-Za-z0-9]{24,}\b/g },
  { id: 'slack-token', label: 'Slack Token', regex: /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/g },
  { id: 'google-api-key', label: 'Google API Key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { id: 'jwt-token', label: 'JSON Web Token', regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16,}\b/g },
  { id: 'private-key-header', label: 'Private Key PEM Block', regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g },
]);

const SENSITIVE_KEY_NAME_RE = /(?:secret|token|password|passwd|api[_-]?key|private[_-]?key|access[_-]?key|auth[_-]?key)/i;
const GENERIC_ASSIGNMENT_RE = /(?:['"]?)([A-Za-z0-9_.-]*(?:secret|token|password|passwd|api[_-]?key|private[_-]?key|access[_-]?key|auth[_-]?key)[A-Za-z0-9_.-]*)(?:['"]?)\s*[:=]\s*(?:['"]([^\s'"]{20,160})['"]|([A-Za-z0-9+/=_~.!@#$%^&*-]{20,160}))/gi;
const PEM_FULL_RE = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g;
const PEM_PARTIAL_RE = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*$/g;
const PEM_END_RE = /-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g;
const BASE64_CANDIDATE_RE = /\b[A-Za-z0-9+/]{36,}={0,2}\b/g;

/**
 * @typedef {object} SecretFinding
 * @property {string} ruleId
 * @property {string} label
 * @property {string} path
 * @property {'path' | 'content' | 'entropy' | 'pem' | 'base64'} layer
 * @property {number} offset
 * @property {string} [oid]
 * @property {number} [entropy]
 */

/**
 * Compute Shannon entropy in bits per character.
 * @param {string} str
 * @returns {number}
 */
function shannonEntropy(str) {
  if (typeof str !== 'string' || str.length === 0) return 0;
  /** @type {Map<string, number>} */
  const freq = new Map();
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    freq.set(ch, (freq.get(ch) || 0) + 1);
  }
  let entropy = 0;
  const len = str.length;
  for (const count of freq.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/**
 * Normalize a single basename trimming Windows trailing dots/spaces.
 * @param {string} raw
 * @returns {string}
 */
function normalizeWinBase(raw) {
  return raw.toLowerCase().replace(/[.\s]+$/, '');
}

/**
 * Layer 1 path barrier: reuses `secret-file-barrier.js` and adds private-key /
 * credential filename checks while preserving `.env.example` exemptions.
 * @param {string} candidatePath
 * @param {{ homeDir?: string, platform?: NodeJS.Platform }} [options]
 * @returns {{ blocked: boolean, reason: string | null }}
 */
function checkSecretFilePath(candidatePath, options = {}) {
  if (typeof candidatePath !== 'string' || !candidatePath.trim()) {
    return { blocked: false, reason: null };
  }
  if (hasSensitivePathSegment(candidatePath) || isSensitiveSecretPath(candidatePath, options)) {
    return { blocked: true, reason: 'SENSITIVE_PATH_BARRIER' };
  }
  const segments = candidatePath.split(/[\\/]+/).filter(Boolean);
  const rawBase = segments.length > 0 ? segments[segments.length - 1] : '';
  if (isSecretEnvFileName(rawBase)) {
    return { blocked: true, reason: 'SECRET_ENV_FILE' };
  }
  const winBase = normalizeWinBase(rawBase);
  if (SENSITIVE_FILENAMES.has(winBase)) {
    return { blocked: true, reason: 'SENSITIVE_CREDENTIAL_FILE' };
  }
  const ext = path.posix.extname(winBase);
  if (SENSITIVE_EXTENSIONS.has(ext)) {
    return { blocked: true, reason: 'SENSITIVE_KEY_EXTENSION' };
  }
  return { blocked: false, reason: null };
}

/**
 * Scan a single text window for provider patterns, PEM blocks, high-entropy assignments,
 * and bounded base64-encoded secrets.
 * @param {string} text
 * @param {object} ctx
 * @param {string} ctx.filePath
 * @param {number} ctx.baseOffset
 * @param {number} ctx.entropyThreshold
 * @param {number} ctx.maxMatches
 * @param {Set<string>} ctx.seenKeys
 * @param {SecretFinding[]} ctx.findings
 * @param {string} [ctx.oid]
 */
function scanTextWindow(text, ctx) {
  const pushFinding = (/** @type {SecretFinding} */ finding) => {
    if (ctx.findings.length >= ctx.maxMatches) return;
    const dedupeKey = `${finding.ruleId}:${finding.offset}:${finding.path}`;
    if (ctx.seenKeys.has(dedupeKey)) return;
    ctx.seenKeys.add(dedupeKey);
    ctx.findings.push(finding);
  };

  for (const rule of PROVIDER_SECRET_RULES) {
    rule.regex.lastIndex = 0;
    let m;
    while ((m = rule.regex.exec(text)) !== null) {
      pushFinding({
        ruleId: rule.id,
        label: rule.label,
        path: ctx.filePath,
        layer: rule.id === 'private-key-header' ? 'pem' : 'content',
        offset: ctx.baseOffset + m.index,
        ...(ctx.oid ? { oid: ctx.oid } : {}),
      });
    }
  }

  GENERIC_ASSIGNMENT_RE.lastIndex = 0;
  let assign;
  while ((assign = GENERIC_ASSIGNMENT_RE.exec(text)) !== null) {
    const val = assign[2] || assign[3];
    if (!val || /^\[REDACTED(?::[^\]]+)?\]$/i.test(val)) continue;
    const ent = shannonEntropy(val);
    if (ent >= ctx.entropyThreshold) {
      pushFinding({
        ruleId: 'high-entropy-secret',
        label: `High-entropy credential assignment (${assign[1]})`,
        path: ctx.filePath,
        layer: 'entropy',
        offset: ctx.baseOffset + assign.index,
        entropy: Number(ent.toFixed(2)),
        ...(ctx.oid ? { oid: ctx.oid } : {}),
      });
    }
  }

  // Bounded Base64 inspection for obfuscated provider tokens
  let decodeBudget = MAX_BASE64_DECODE_BUDGET;
  BASE64_CANDIDATE_RE.lastIndex = 0;
  let b64;
  while (decodeBudget > 0 && (b64 = BASE64_CANDIDATE_RE.exec(text)) !== null) {
    const sample = b64[0];
    if (sample.length > decodeBudget) continue;
    decodeBudget -= sample.length;
    const decoded = Buffer.from(sample, 'base64').toString('utf8');
    for (const rule of PROVIDER_SECRET_RULES) {
      rule.regex.lastIndex = 0;
      if (rule.regex.test(decoded)) {
        pushFinding({
          ruleId: `base64:${rule.id}`,
          label: `Base64-encoded ${rule.label}`,
          path: ctx.filePath,
          layer: 'base64',
          offset: ctx.baseOffset + b64.index,
          ...(ctx.oid ? { oid: ctx.oid } : {}),
        });
        break;
      }
    }
  }
}

/**
 * Create a streaming overlap-window content scanner (`>= 8 KiB` tail overlap + PEM state machine).
 * Catches secrets split across arbitrary chunk boundaries.
 * @param {{ filePath?: string, oid?: string, overlapBytes?: number, entropyThreshold?: number, maxMatches?: number }} [options]
 */
function createStreamScanner(options = {}) {
  const filePath = options.filePath || '<stream>';
  const oid = options.oid;
  const overlapBytes = Math.max(DEFAULT_OVERLAP_BYTES, options.overlapBytes ?? DEFAULT_OVERLAP_BYTES);
  const entropyThreshold = options.entropyThreshold ?? DEFAULT_ENTROPY_THRESHOLD;
  const maxMatches = options.maxMatches ?? DEFAULT_MAX_MATCHES;

  let tail = '';
  let totalOffset = 0;
  let inPemBlock = false;
  let pemStartOffset = -1;
  /** @type {Set<string>} */
  const seenKeys = new Set();
  /** @type {SecretFinding[]} */
  const findings = [];

  /**
   * Feed a chunk (Buffer or string) into the streaming scanner.
   * @param {Buffer | string} chunk
   */
  function push(chunk) {
    const chunkStr = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    if (!chunkStr) return;
    const windowStr = tail + chunkStr;
    const baseOffset = totalOffset - tail.length;

    scanTextWindow(windowStr, {
      filePath,
      oid,
      baseOffset,
      entropyThreshold,
      maxMatches,
      seenKeys,
      findings,
    });

    // Multi-line PEM state machine across chunk boundaries
    if (!inPemBlock) {
      const beginIdx = windowStr.indexOf('-----BEGIN ');
      if (beginIdx !== -1 && windowStr.includes('PRIVATE KEY-----')) {
        inPemBlock = true;
        pemStartOffset = baseOffset + beginIdx;
      }
    }
    if (inPemBlock) {
      PEM_END_RE.lastIndex = 0;
      if (PEM_END_RE.test(windowStr)) {
        const key = `pem-complete:${pemStartOffset}:${filePath}`;
        if (!seenKeys.has(key) && findings.length < maxMatches) {
          seenKeys.add(key);
          findings.push({
            ruleId: 'private-key-pem-block',
            label: 'Complete multi-chunk Private Key PEM block',
            path: filePath,
            layer: 'pem',
            offset: Math.max(0, pemStartOffset),
            ...(oid ? { oid } : {}),
          });
        }
        inPemBlock = false;
        pemStartOffset = -1;
      }
    }

    totalOffset += chunkStr.length;
    tail = windowStr.length > overlapBytes
      ? windowStr.slice(windowStr.length - overlapBytes)
      : windowStr;
  }

  /**
   * Finalize scanning and return accumulated findings.
   * @returns {{ blocked: boolean, findings: SecretFinding[] }}
   */
  function finish() {
    return {
      blocked: findings.length > 0,
      findings: [...findings],
    };
  }

  return { push, finish };
}

/**
 * Scan workspace diff entries (path barrier + streaming content chunks).
 * Blocks on hit without modifying any file.
 * @param {Array<{ path: string, chunks?: Array<Buffer | string>, content?: Buffer | string }>} entries
 * @param {{ entropyThreshold?: number, overlapBytes?: number, homeDir?: string, platform?: NodeJS.Platform }} [options]
 * @returns {{ blocked: boolean, findings: SecretFinding[] }}
 */
function scanWorkspaceEntries(entries, options = {}) {
  /** @type {SecretFinding[]} */
  const findings = [];
  for (const entry of entries) {
    const pathVerdict = checkSecretFilePath(entry.path, options);
    if (pathVerdict.blocked) {
      findings.push({
        ruleId: pathVerdict.reason || 'SENSITIVE_PATH_BARRIER',
        label: `Blocked sensitive path: ${entry.path}`,
        path: entry.path,
        layer: 'path',
        offset: 0,
      });
      continue;
    }
    const scanner = createStreamScanner({
      filePath: entry.path,
      overlapBytes: options.overlapBytes,
      entropyThreshold: options.entropyThreshold,
    });
    if (Array.isArray(entry.chunks)) {
      for (const ch of entry.chunks) scanner.push(ch);
    } else if (entry.content !== undefined) {
      scanner.push(entry.content);
    }
    const res = scanner.finish();
    findings.push(...res.findings);
  }
  return { blocked: findings.length > 0, findings };
}

/**
 * Scan decompressed Git blob objects individually.
 * Strictly blocks on any hit WITHOUT rewriting Git history or commit SHAs.
 * @param {Array<{ oid: string, path: string, content?: Buffer | string, chunks?: Array<Buffer | string> }>} blobs
 * @param {{ entropyThreshold?: number, overlapBytes?: number }} [options]
 * @returns {{ blocked: boolean, reason: string | null, findings: SecretFinding[] }}
 */
function scanGitBlobs(blobs, options = {}) {
  /** @type {SecretFinding[]} */
  const findings = [];
  for (const blob of blobs) {
    const pathVerdict = checkSecretFilePath(blob.path);
    if (pathVerdict.blocked) {
      findings.push({
        ruleId: pathVerdict.reason || 'SENSITIVE_PATH_BARRIER',
        label: `Blocked sensitive path in Git blob ${blob.oid}: ${blob.path}`,
        path: blob.path,
        oid: blob.oid,
        layer: 'path',
        offset: 0,
      });
      continue;
    }
    const scanner = createStreamScanner({
      filePath: blob.path,
      oid: blob.oid,
      overlapBytes: options.overlapBytes,
      entropyThreshold: options.entropyThreshold,
    });
    if (Array.isArray(blob.chunks)) {
      for (const ch of blob.chunks) scanner.push(ch);
    } else if (blob.content !== undefined) {
      scanner.push(blob.content);
    }
    findings.push(...scanner.finish().findings);
  }
  return {
    blocked: findings.length > 0,
    reason: findings.length > 0 ? 'GIT_BLOB_SECRET_DETECTED' : null,
    findings,
  };
}

/**
 * Redact secrets inside a single text string (full & partial PEM, provider tokens,
 * high-entropy assignments, and bounded base64-encoded provider tokens).
 * @param {string} input
 * @param {number} entropyThreshold
 * @param {{ count: number, findings: SecretFinding[] }} acc
 * @returns {string}
 */
function redactTextSegment(input, entropyThreshold, acc) {
  let output = input;
  const record = (
    /** @type {string} */ ruleId,
    /** @type {string} */ label,
    /** @type {SecretFinding['layer']} */ layer,
    /** @type {number} */ offset,
    /** @type {number | undefined} */ entropy,
  ) => {
    acc.count += 1;
    acc.findings.push({
      ruleId,
      label,
      path: '<export-copy>',
      layer,
      offset,
      ...(entropy !== undefined ? { entropy } : {}),
    });
  };

  // 1. Full PEM blocks, then partial/truncated PEM blocks
  output = output.replace(PEM_FULL_RE, (_m, offset) => {
    record('private-key-pem-block', 'Private Key PEM Block', 'pem', offset, undefined);
    return '[REDACTED:private-key-pem-block]';
  });
  output = output.replace(PEM_PARTIAL_RE, (_m, offset) => {
    record('private-key-partial-pem', 'Partial Private Key PEM Block', 'pem', offset, undefined);
    return '[REDACTED:private-key-partial-pem]';
  });

  // 2. Known provider tokens
  for (const rule of PROVIDER_SECRET_RULES) {
    if (rule.id === 'private-key-header') continue;
    rule.regex.lastIndex = 0;
    output = output.replace(rule.regex, (_m, offset) => {
      record(rule.id, rule.label, 'content', offset, undefined);
      return `[REDACTED:${rule.id}]`;
    });
  }

  // 3. High-entropy secret assignments
  GENERIC_ASSIGNMENT_RE.lastIndex = 0;
  output = output.replace(GENERIC_ASSIGNMENT_RE, (full, keyName, quotedVal, bareVal, offset) => {
    const secretVal = quotedVal || bareVal;
    if (!secretVal || /^\[REDACTED(?::[^\]]+)?\]$/i.test(secretVal)) return full;
    const ent = shannonEntropy(secretVal);
    if (ent < entropyThreshold) return full;
    record('high-entropy-secret', `High-entropy credential (${keyName})`, 'entropy', offset, Number(ent.toFixed(2)));
    return full.replace(secretVal, '[REDACTED:high-entropy-secret]');
  });

  // 4. Bounded Base64-encoded provider tokens
  let decodeBudget = MAX_BASE64_DECODE_BUDGET;
  BASE64_CANDIDATE_RE.lastIndex = 0;
  output = output.replace(BASE64_CANDIDATE_RE, (sample, offset) => {
    if (decodeBudget <= 0 || sample.length > decodeBudget) return sample;
    decodeBudget -= sample.length;
    const decoded = Buffer.from(sample, 'base64').toString('utf8');
    for (const rule of PROVIDER_SECRET_RULES) {
      rule.regex.lastIndex = 0;
      if (rule.regex.test(decoded)) {
        record(`base64:${rule.id}`, `Base64-encoded ${rule.label}`, 'base64', offset, undefined);
        return `[REDACTED:base64:${rule.id}]`;
      }
    }
    return sample;
  });

  return output;
}

/**
 * Recursively redact parsed JSON values while preserving valid JSON structure.
 * @param {unknown} value
 * @param {string | null} parentKey
 * @param {number} entropyThreshold
 * @param {{ count: number, findings: SecretFinding[] }} acc
 * @returns {unknown}
 */
function redactJsonValue(value, parentKey, entropyThreshold, acc) {
  if (typeof value === 'string') {
    if (
      parentKey
      && SENSITIVE_KEY_NAME_RE.test(parentKey)
      && value.length >= 20
      && !/^\[REDACTED(?::[^\]]+)?\]$/i.test(value)
      && shannonEntropy(value) >= entropyThreshold
    ) {
      acc.count += 1;
      acc.findings.push({
        ruleId: 'high-entropy-secret',
        label: `High-entropy JSON field (${parentKey})`,
        path: '<export-copy>',
        layer: 'entropy',
        offset: 0,
        entropy: Number(shannonEntropy(value).toFixed(2)),
      });
      return '[REDACTED:high-entropy-secret]';
    }
    return redactTextSegment(value, entropyThreshold, acc);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactJsonValue(item, null, entropyThreshold, acc));
  }
  if (value && typeof value === 'object') {
    /** @type {Record<string, unknown>} */
    const next = {};
    for (const [k, v] of Object.entries(value)) {
      next[k] = redactJsonValue(v, k, entropyThreshold, acc);
    }
    return next;
  }
  return value;
}

/**
 * Redact secrets ONLY on a newly produced export copy of session/teammate JSONL.
 * Processes line-by-line (parsing valid JSON lines so escaped quotes, JSON key-value
 * secrets, and partial PEMs are redacted without corrupting JSONL framing).
 * Never mutates the caller's source string/buffer or any local file.
 * @param {string} sourceJsonl
 * @param {{ entropyThreshold?: number }} [options]
 * @returns {{ redactedText: string, redactionCount: number, findings: SecretFinding[] }}
 */
function redactSessionJsonlForExport(sourceJsonl, options = {}) {
  const entropyThreshold = options.entropyThreshold ?? DEFAULT_ENTROPY_THRESHOLD;
  /** @type {{ count: number, findings: SecretFinding[] }} */
  const acc = { count: 0, findings: [] };
  const lines = String(sourceJsonl).split('\n');
  const redactedLines = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        return JSON.stringify(redactJsonValue(parsed, null, entropyThreshold, acc));
      } catch {
        // Malformed JSON line falls back to plain-text redaction
      }
    }
    return redactTextSegment(line, entropyThreshold, acc);
  });

  return {
    redactedText: redactedLines.join('\n'),
    redactionCount: acc.count,
    findings: acc.findings,
  };
}

module.exports = {
  shannonEntropy,
  checkSecretFilePath,
  createStreamScanner,
  scanWorkspaceEntries,
  scanGitBlobs,
  redactSessionJsonlForExport,
};
