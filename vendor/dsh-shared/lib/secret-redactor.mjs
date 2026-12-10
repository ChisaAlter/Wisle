/**
 * Shell-independent canonical secret redaction engine for Wisle desktop main,
 * first-party vendored plugins (`vendor/dsh-*`), and Harness core verification.
 *
 * Unifies all four legacy `SECRET_PATTERNS` copies:
 * - src/main/desktop-skill-recorder.js
 * - src/main/desktop-install-control.js
 * - vendor/dsh-whale/lib/bots/memory-helpers.js
 * - vendor/dsh-whale/src/shared/bot-memory-lines.js
 *
 * Profiles:
 * - `'tool-output'` (default): active secret pool + `SECRET_TOKEN_PATTERNS` +
 *   protocol-prefixed credential URLs (`https://user:pass@host`). Safe for source
 *   code and CLI output (never mutates `const token = getToken();`,
 *   `"npm:lodash-es@4.17.21"`, or `nginx:1.25@sha256:...`).
 * - `'memory'` / `'audit'`: additionally applies broad key=value assignment rules,
 *   bare `user:pass@host` URL rules, and sensitive object key redaction.
 *
 * Invariants:
 * 1. Zero Electron / shell / filesystem dependencies (pure Node + JS).
 * 2. Active runtime secret pool redacts secrets >= 8 chars plus URL-encoded and Base64 variants.
 * 3. Preserves benign UUIDs and 40-char Git commit SHAs unless explicitly registered in the active pool.
 * 4. Stateful stream redactor suppresses multi-chunk PEM private keys across arbitrary splits.
 * 5. Fails closed: any internal engine error returns `REDACTION_FAILURE_TEXT`, NEVER raw plaintext.
 */

export const REDACTED_MARKER = '[REDACTED]';
export const REDACTION_FAILURE_TEXT = '[REDACTION_ERROR: output withheld for safety]';
export const MIN_ACTIVE_SECRET_LENGTH = 8;
export const REDACTION_PROFILES = Object.freeze(['tool-output', 'memory', 'audit']);
export const DEFAULT_REDACTION_PROFILE = 'tool-output';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const GIT_SHA40_RE = /^[0-9a-f]{40}$/i;
const ALREADY_REDACTED_RE = /^\[(?:redacted|redacted-secret|redacted-credential)\]$/i;
const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_END_CARRY_CHARS = 80;

export const SECRET_KEY_NAME_RE = /(?:secret|token|password|passwd|apikey|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|webhook[_-]?secret|account[_-]?key|authorization|cookie|private[_-]?key|credential)/i;

const SECRET_ASSIGNMENT_KEY =
  '(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|webhook[_-]?secret|account[_-]?key|private[_-]?key|secret|token|password|passwd|cookie)';

/**
 * Unified high-confidence token & private key patterns merged from all 4 legacy copies.
 * @type {readonly RegExp[]}
 */
export const SECRET_TOKEN_PATTERNS = Object.freeze([
  // Closed or truncated PEM private key blocks
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  // Bearer authorization tokens
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  // JSON Web Tokens (header.payload.signature)
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  // OpenAI / Anthropic / Stripe / DeepSeek `sk-*` keys
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g,
  // GitHub classic & fine-grained PATs
  /\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  // GitLab PATs
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  // Slack tokens
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  // Google API keys
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  // AWS Access Key IDs
  /\bAKIA[0-9A-Z]{16}\b/g,
]);

// Credentialed URLs: index 0 requires an explicit protocol (safe for tool-output),
// index 1 matches bare `user:pass@host` (enabled only in `memory` / `audit` profiles).
export const CREDENTIAL_URL_PATTERNS = Object.freeze([
  /((?:https?|wss?|ftp|postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?):\/\/)([^:@/\s]+):([^@/\s]+)@/gi,
  /\b([A-Za-z][A-Za-z0-9._%+-]*):([^\s@/:]{4,})@(?=[A-Za-z0-9.-]+)/g,
]);

// Key-value assignments in prose, shell, query strings, YAML, or JSON (enabled in `memory` / `audit`).
export const SECRET_ASSIGNMENT_PATTERN = new RegExp(
  `((?:["']?\\b${SECRET_ASSIGNMENT_KEY}\\b["']?)\\s*[:=]\\s*['"]?)(\\[(?:REDACTED|redacted|redacted-secret|redacted-credential)\\]|[^\\s'",;&\\}\\]]{6,})(['"]?)`,
  'gi',
);

/**
 * @param {string | undefined} raw
 * @param {string} fallback
 * @returns {'tool-output' | 'memory' | 'audit'}
 */
function resolveProfile(raw, fallback) {
  const chosen = raw === undefined ? fallback : raw;
  if (chosen !== 'tool-output' && chosen !== 'memory' && chosen !== 'audit') {
    throw new Error(`Unsupported redaction profile: ${String(chosen)}`);
  }
  return chosen;
}

/**
 * True when `value` is a standard UUID or 40-char hex Git commit SHA.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isBenignIdentifier(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return UUID_RE.test(trimmed) || GIT_SHA40_RE.test(trimmed);
}

/**
 * Encode a UTF-8 string to standard Base64 without requiring Node's `Buffer` global
 * so browser bundles (such as `vendor/dsh-whale/client/client.js`) work identically.
 * @param {string} value
 * @returns {string}
 */
function encodeUtf8ToBase64(value) {
  const NodeBuffer = globalThis.Buffer;
  if (NodeBuffer && typeof NodeBuffer.from === 'function') {
    return NodeBuffer.from(value, 'utf8').toString('base64');
  }
  const bytes = new globalThis.TextEncoder().encode(value);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return globalThis.btoa(binary);
}

/**
 * Compute literal, URL-encoded, and Base64/Base64URL variants for a secret >= 8 chars.
 * @param {string} secret
 * @returns {string[]}
 */
export function deriveSecretVariants(secret) {
  if (typeof secret !== 'string' || secret.length < MIN_ACTIVE_SECRET_LENGTH) {
    return [];
  }
  /** @type {Set<string>} */
  const variants = new Set([secret]);
  try {
    const uri = encodeURIComponent(secret);
    if (uri.length >= MIN_ACTIVE_SECRET_LENGTH) variants.add(uri);
    const plusUri = uri.replaceAll('%20', '+');
    if (plusUri.length >= MIN_ACTIVE_SECRET_LENGTH) variants.add(plusUri);
  } catch {
    // Lone surrogate strings cannot be URI-encoded; keep literal and base64 variants.
  }
  const b64 = encodeUtf8ToBase64(secret);
  if (b64.length >= MIN_ACTIVE_SECRET_LENGTH) variants.add(b64);
  const b64NoPad = b64.replace(/=+$/, '');
  if (b64NoPad.length >= MIN_ACTIVE_SECRET_LENGTH) variants.add(b64NoPad);
  const b64Url = b64NoPad.replaceAll('+', '-').replaceAll('/', '_');
  if (b64Url.length >= MIN_ACTIVE_SECRET_LENGTH) variants.add(b64Url);
  return [...variants].sort((a, b) => b.length - a.length);
}

/**
 * Create an isolated runtime active secret pool.
 */
export function createSecretPool() {
  /** @type {Map<string, string[]>} */
  const entries = new Map();
  let anonSeq = 0;
  /** @type {string[] | null} */
  let cachedVariants = null;

  function invalidate() {
    cachedVariants = null;
  }

  /**
   * Register a runtime secret. Accepts either `register(secret)` or `register(id, secret)`.
   * Secrets shorter than 8 characters are ignored to avoid false positives.
   * @param {string} idOrSecret
   * @param {string} [maybeSecret]
   * @returns {string | null} registration id (or null if ignored)
   */
  function register(idOrSecret, maybeSecret) {
    const hasExplicitId = maybeSecret !== undefined;
    const secret = hasExplicitId ? maybeSecret : idOrSecret;
    if (typeof secret !== 'string' || secret.length < MIN_ACTIVE_SECRET_LENGTH) {
      return null;
    }
    const id = hasExplicitId
      ? String(idOrSecret)
      : `anon:${++anonSeq}`;
    entries.set(id, deriveSecretVariants(secret));
    invalidate();
    return id;
  }

  /**
   * Remove a registered runtime secret by id.
   * @param {string} id
   * @returns {boolean}
   */
  function unregister(id) {
    const deleted = entries.delete(String(id));
    if (deleted) invalidate();
    return deleted;
  }

  /** @param {string} id */
  function has(id) {
    return entries.has(String(id));
  }

  function clear() {
    entries.clear();
    invalidate();
  }

  function size() {
    return entries.size;
  }

  /**
   * Return deduplicated active variants ordered longest-first.
   * @returns {string[]}
   */
  function snapshotVariants() {
    if (cachedVariants !== null) return cachedVariants;
    /** @type {Set<string>} */
    const all = new Set();
    for (const list of entries.values()) {
      for (const variant of list) all.add(variant);
    }
    cachedVariants = [...all].sort((a, b) => b.length - a.length);
    return cachedVariants;
  }

  return Object.freeze({
    register,
    unregister,
    has,
    clear,
    size,
    snapshotVariants,
  });
}

/**
 * Apply broad `memory`/`audit` rules (bare `user:pass@host` + `key=val` assignments).
 * @param {string} input
 * @param {string} rep
 * @returns {{ text: string, hits: number }}
 */
function applyBroadSecretRules(input, rep) {
  let text = input;
  let hits = 0;
  const bareUrlRe = CREDENTIAL_URL_PATTERNS[1];
  bareUrlRe.lastIndex = 0;
  text = text.replace(bareUrlRe, (full, _user, pass) => {
    if (ALREADY_REDACTED_RE.test(pass)) return full;
    hits += 1;
    return `${rep}@`;
  });
  SECRET_ASSIGNMENT_PATTERN.lastIndex = 0;
  text = text.replace(SECRET_ASSIGNMENT_PATTERN, (full, prefix, val, suffix) => {
    if (ALREADY_REDACTED_RE.test(val)) return full;
    hits += 1;
    return `${prefix}${rep}${suffix}`;
  });
  return { text, hits };
}

/**
 * Create an isolated secret redactor bound to its own active secret pool.
 * @param {{
 *   pool?: ReturnType<typeof createSecretPool>,
 *   marker?: string,
 *   profile?: 'tool-output' | 'memory' | 'audit',
 *   extraPatterns?: RegExp[],
 * }} [config]
 */
export function createSecretRedactor(config = {}) {
  const pool = config.pool ?? createSecretPool();
  const marker = typeof config.marker === 'string' && config.marker ? config.marker : REDACTED_MARKER;
  const defaultProfile = resolveProfile(config.profile, DEFAULT_REDACTION_PROFILE);
  const extraPatterns = Array.isArray(config.extraPatterns) ? config.extraPatterns : [];

  /**
   * Redact secrets from a single string. Fails closed on any internal engine exception.
   * @param {unknown} raw
   * @param {{ marker?: string, profile?: 'tool-output' | 'memory' | 'audit', extraSecrets?: string[] }} [options]
   * @returns {{ ok: true, text: string, redacted: boolean, matchCount: number } | { ok: false, text: string, redacted: true, matchCount: 0, errorCode: string }}
   */
  function redactText(raw, options = {}) {
    try {
      const profile = resolveProfile(options.profile, defaultProfile);
      const rep = typeof options.marker === 'string' && options.marker ? options.marker : marker;
      let text = String(raw ?? '');
      if (text.length === 0) {
        return { ok: true, text: '', redacted: false, matchCount: 0 };
      }

      let matchCount = 0;

      // 1. Active secret pool + per-call extraSecrets (literal + URL + Base64 variants, longest-first).
      const activeVariants = options.extraSecrets && options.extraSecrets.length > 0
        ? [...new Set([
          ...pool.snapshotVariants(),
          ...options.extraSecrets.flatMap((s) => deriveSecretVariants(s)),
        ])].sort((a, b) => b.length - a.length)
        : pool.snapshotVariants();

      for (const variant of activeVariants) {
        if (!variant || !text.includes(variant)) continue;
        const parts = text.split(variant);
        matchCount += parts.length - 1;
        text = parts.join(rep);
      }

      // 2. Protocol-prefixed credentialed URLs (`https://user:pass@host`, always active).
      const protoUrlRe = CREDENTIAL_URL_PATTERNS[0];
      protoUrlRe.lastIndex = 0;
      text = text.replace(protoUrlRe, (_m, proto) => {
        matchCount += 1;
        return `${proto}${rep}@`;
      });

      // 3. Broad rules (bare `user:pass@host` + `key=val` assignments) ONLY in `memory` / `audit`.
      if (profile === 'memory' || profile === 'audit') {
        const broad = applyBroadSecretRules(text, rep);
        text = broad.text;
        matchCount += broad.hits;
      }

      // 4. Unified high-confidence token & PEM private key patterns (always active).
      for (const pattern of SECRET_TOKEN_PATTERNS) {
        pattern.lastIndex = 0;
        text = text.replace(pattern, (match) => {
          if (isBenignIdentifier(match)) return match;
          matchCount += 1;
          return rep;
        });
      }

      // 5. Caller-supplied extra regex patterns (fail-closed if broken).
      for (const pattern of extraPatterns) {
        if (!(pattern instanceof RegExp)) {
          throw new TypeError('extraPatterns entries must be RegExp instances');
        }
        pattern.lastIndex = 0;
        text = text.replace(pattern, () => {
          matchCount += 1;
          return rep;
        });
      }

      return { ok: true, text, redacted: matchCount > 0, matchCount };
    } catch {
      // Fail-closed: NEVER return the original raw string on redaction error.
      return {
        ok: false,
        text: REDACTION_FAILURE_TEXT,
        redacted: true,
        matchCount: 0,
        errorCode: 'REDACTION_ENGINE_FAILURE',
      };
    }
  }

  /**
   * True when `raw` matches any active pool secret or profile-enabled secret pattern.
   * Fails closed (`true`) if the engine encounters an internal error.
   * @param {unknown} raw
   * @param {{ profile?: 'tool-output' | 'memory' | 'audit', extraSecrets?: string[] }} [options]
   * @returns {boolean}
   */
  function containsSecret(raw, options = {}) {
    const res = redactText(raw, options);
    return !res.ok || res.redacted;
  }

  /**
   * Recursively redact strings, arrays, and plain objects.
   * In `'memory'` / `'audit'` profiles, non-empty string values under `SECRET_KEY_NAME_RE`
   * keys are redacted; in `'tool-output'`, object keys are not blindly stripped so code/AST
   * payloads stay intact while all token/URL/active-pool values are still redacted.
   * Fails closed on throwing getters or engine errors without leaking raw content.
   * @param {unknown} value
   * @param {{ profile?: 'tool-output' | 'memory' | 'audit', maxDepth?: number, maxArrayLength?: number, maxStringLength?: number, extraSecrets?: string[] }} [options]
   * @returns {unknown}
   */
  function redactValue(value, options = {}) {
    let profile;
    try {
      profile = resolveProfile(options.profile, defaultProfile);
    } catch {
      return REDACTION_FAILURE_TEXT;
    }
    const redactKeyValues = profile === 'memory' || profile === 'audit';
    const maxDepth = options.maxDepth ?? 8;
    const maxArrayLength = options.maxArrayLength ?? 200;
    const maxStringLength = options.maxStringLength ?? 0;
    /** @type {WeakSet<object>} */
    const seen = new WeakSet();

    /**
     * @param {unknown} node
     * @param {number} depth
     * @returns {unknown}
     */
    function walk(node, depth) {
      if (node === null || node === undefined) return node;
      if (typeof node === 'string') {
        const res = redactText(node, options);
        return maxStringLength > 0 ? res.text.slice(0, maxStringLength) : res.text;
      }
      if (typeof node === 'number' || typeof node === 'boolean') return node;
      if (depth > maxDepth) return '[TRUNCATED]';
      if (typeof node !== 'object') return REDACTION_FAILURE_TEXT;
      if (seen.has(node)) return '[CIRCULAR]';
      seen.add(node);

      if (Array.isArray(node)) {
        return node.slice(0, maxArrayLength).map((item) => walk(item, depth + 1));
      }

      /** @type {Record<string, unknown>} */
      const out = {};
      for (const key of Object.keys(node)) {
        let child;
        try {
          child = /** @type {Record<string, unknown>} */ (node)[key];
        } catch {
          out[key] = REDACTION_FAILURE_TEXT;
          continue;
        }
        if (redactKeyValues && SECRET_KEY_NAME_RE.test(key) && typeof child === 'string' && child.length > 0 && !ALREADY_REDACTED_RE.test(child)) {
          out[key] = marker;
        } else {
          out[key] = walk(child, depth + 1);
        }
      }
      return out;
    }

    try {
      return walk(value, 0);
    } catch {
      return REDACTION_FAILURE_TEXT;
    }
  }

  /**
   * Create a stateful chunk-boundary-safe streaming redactor:
   * - Holds a bounded lookbehind window so split tokens or split `BEGIN ... PRIVATE KEY`
   *   headers are caught across chunk boundaries.
   * - Tracks `inPemBlock` state across chunks so multi-chunk PEM private key bodies
   *   of arbitrary length are completely suppressed until `-----END ... PRIVATE KEY-----`
   *   (or stream EOF).
   * @param {{ lookbehindChars?: number, profile?: 'tool-output' | 'memory' | 'audit', marker?: string }} [streamOptions]
   */
  function createStreamRedactor(streamOptions = {}) {
    const streamProfile = resolveProfile(streamOptions.profile, defaultProfile);
    const rep = typeof streamOptions.marker === 'string' && streamOptions.marker ? streamOptions.marker : marker;
    const minLookbehind = Math.max(80, streamOptions.lookbehindChars ?? 256);
    let buffer = '';
    let inPemBlock = false;
    let pemEndCarry = '';

    function currentOverlap() {
      const variants = pool.snapshotVariants();
      const maxVariant = variants.length > 0 ? variants[0].length : 0;
      return Math.max(minLookbehind, maxVariant + 16);
    }

    /**
     * Feed one chunk and receive the safely finalized redacted prefix.
     * @param {string} chunk
     * @returns {{ ok: boolean, text: string, redacted: boolean }}
     */
    function push(chunk) {
      let pending = String(chunk ?? '');
      let emitted = '';
      let redacted = false;

      while (pending.length > 0) {
        if (inPemBlock) {
          const searchBuf = pemEndCarry + pending;
          const endMatch = PEM_END_RE.exec(searchBuf);
          redacted = true;
          if (!endMatch) {
            pemEndCarry = searchBuf.slice(-PEM_END_CARRY_CHARS);
            return { ok: true, text: emitted, redacted: true };
          }
          inPemBlock = false;
          pemEndCarry = '';
          pending = searchBuf.slice(endMatch.index + endMatch[0].length);
          continue;
        }

        const combined = buffer + pending;
        buffer = '';
        pending = '';

        const beginMatch = PEM_BEGIN_RE.exec(combined);
        if (beginMatch) {
          const before = combined.slice(0, beginMatch.index);
          if (before.length > 0) {
            const resBefore = redactText(before, { profile: streamProfile, marker: rep });
            if (!resBefore.ok) {
              inPemBlock = false;
              pemEndCarry = '';
              return { ok: false, text: resBefore.text, redacted: true };
            }
            emitted += resBefore.text;
          }
          emitted += rep;
          redacted = true;
          inPemBlock = true;
          pemEndCarry = '';
          pending = combined.slice(beginMatch.index + beginMatch[0].length);
          continue;
        }

        const overlap = currentOverlap();
        if (combined.length <= overlap) {
          buffer = combined;
          return { ok: true, text: emitted, redacted };
        }
        const res = redactText(combined, { profile: streamProfile, marker: rep });
        if (!res.ok) {
          return { ok: false, text: res.text, redacted: true };
        }
        if (res.redacted) redacted = true;
        const safeCut = Math.max(0, res.text.length - overlap);
        emitted += res.text.slice(0, safeCut);
        buffer = res.text.slice(safeCut);
      }

      return { ok: true, text: emitted, redacted };
    }

    /**
     * Flush remaining buffered text at end of stream.
     * Any unclosed PEM block was already replaced by `rep` on BEGIN; its body is dropped.
     * @returns {{ ok: boolean, text: string, redacted: boolean }}
     */
    function flush() {
      if (inPemBlock) {
        inPemBlock = false;
        pemEndCarry = '';
        return { ok: true, text: '', redacted: true };
      }
      if (!buffer) return { ok: true, text: '', redacted: false };
      const tail = buffer;
      buffer = '';
      const res = redactText(tail, { profile: streamProfile, marker: rep });
      return { ok: res.ok, text: res.text, redacted: res.redacted };
    }

    return Object.freeze({ push, flush });
  }

  return Object.freeze({
    pool,
    registerSecret: pool.register,
    unregisterSecret: pool.unregister,
    clearSecrets: pool.clear,
    redactText,
    redactValue,
    containsSecret,
    createStreamRedactor,
  });
}

export const defaultSecretRedactor = createSecretRedactor();
export const registerActiveSecret = defaultSecretRedactor.registerSecret;
export const unregisterActiveSecret = defaultSecretRedactor.unregisterSecret;
export const redactText = defaultSecretRedactor.redactText;
export const redactValue = defaultSecretRedactor.redactValue;
export const containsSecret = defaultSecretRedactor.containsSecret;
