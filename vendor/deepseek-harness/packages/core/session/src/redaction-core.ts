/**
 * Zero-dependency canonical in-kernel secret redaction engine for DeepSeek Harness
 * (`@deepseek-ai/dsh-session`, re-exported by `@deepseek-ai/dsh-tools`, consumed by
 * `@deepseek-ai/dsh-spill`, `@deepseek-ai/dsh-spill-local`, `@deepseek-ai/dsh-session-reference`,
 * `@deepseek-ai/dsh-tool-fs-search`, and `@deepseek-ai/dsh-agent-loop`).
 *
 * Strictly isomorphic with desktop `vendor/dsh-shared/lib/secret-redactor.mjs` without
 * importing Node-only builtins or desktop shell paths:
 * - Default profile `'tool-output'` applies active secret pool + high-confidence
 *   token/PEM patterns + protocol-prefixed credential URLs (`https://user:pass@host`,
 *   `redis://:pass@host`) without corrupting benign code, UUIDs, 40-char Git SHAs,
 *   or query/fragment emails.
 * - `'memory'` / `'audit'` profiles additionally apply broad `key=value`, bare
 *   `user:pass@host`, and sensitive object key redaction.
 * - Stateful stream redactor keeps `rawBuffer` unredacted, enforces sticky PEM
 *   swallowing even on prefix errors, holds long sensitive tokens up to
 *   `maxSensitiveHold`, and enters sticky oversized-secret swallowing past the cap.
 * - Fails closed: any internal engine error emits {@link REDACTION_FAILURE_TEXT},
 *   NEVER raw plaintext.
 *
 * @module @deepseek-ai/dsh-session/redaction-core
 */

export const REDACTED_MARKER = '[REDACTED]'
export const REDACTION_FAILURE_TEXT = '[REDACTION_ERROR: output withheld for safety]'
export const MIN_ACTIVE_SECRET_LENGTH = 8
export const REDACTION_PROFILES = Object.freeze(['tool-output', 'memory', 'audit'] as const)
export const DEFAULT_REDACTION_PROFILE: RedactionProfile = 'tool-output'

export type RedactionProfile = 'tool-output' | 'memory' | 'audit'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const GIT_SHA40_RE = /^[0-9a-f]{40}$/i
const ALREADY_REDACTED_RE = /^\[(?:redacted|redacted-secret|redacted-credential)\]$/i
const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]{0,64}PRIVATE KEY-----/
const PEM_END_RE = /-----END [A-Z0-9 ]{0,64}PRIVATE KEY-----/
const PEM_END_CARRY_CHARS = 96

const DEFAULT_MAX_DEPTH = Number.POSITIVE_INFINITY
const DEFAULT_MAX_NODES = 50_000
const BINARY_STREAM_THRESHOLD = 256 * 1024
const BINARY_STREAM_CHUNK_BYTES = 64 * 1024

export const SECRET_KEY_NAME_RE = /(?:secret|token|password|passwd|apikey|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|webhook[_-]?secret|account[_-]?key|authorization|cookie|private[_-]?key|credential)/i

const SECRET_ASSIGNMENT_KEY =
  '(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|webhook[_-]?secret|account[_-]?key|private[_-]?key|secret|token|password|passwd|cookie)'

const BARE_URL_NON_CREDENTIAL_PREFIXES = new Set([
  'npm',
  'pnpm',
  'yarn',
  'jsr',
  'pkg',
  'package',
  'workspace',
  'catalog',
  'mailto',
  'email',
  'mail',
  'author',
  'contact',
  'maintainer',
  'from',
  'to',
  'cc',
  'bcc',
  'docker',
  'oci',
  'image',
])

const BARE_URL_HOST_PREFIX_RE = /^(localhost|[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/
const SEMVER_HOST_RE = /^\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9.-]+)?$/

export const SECRET_TOKEN_PATTERNS: readonly RegExp[] = Object.freeze([
  /-----BEGIN [A-Z0-9 ]{0,64}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,64}PRIVATE KEY-----|$)/g,
  /\bBearer[ \t]+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
])

export const CREDENTIAL_URL_PATTERNS: readonly RegExp[] = Object.freeze([
  /((?:https?|wss?|ftps?|sftp|ssh|postgres(?:ql)?|mysql|rediss?|amqps?|mongodb(?:\+srv)?|ldaps?|smtps?|imaps?|pop3s?|nats|mqtts?|socks5h?|clickhouse):\/\/)([^:@/\s?#]{0,128}):([^@/\s?#]+)@/gi,
  /(?<![A-Za-z0-9._%+-])([A-Za-z][A-Za-z0-9._%+-]{0,127}):([^\s@/:?#]{4,256})@(?=(?:localhost|[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)(?:[:/?#\s'"),;\]]|$))/g,
])

export const SECRET_ASSIGNMENT_PATTERN = new RegExp(
  `((?:["']?\\b${SECRET_ASSIGNMENT_KEY}\\b["']?)\\s*[:=]\\s*)(?:"((?:\\\\.|[^"\\\\\\r\\n]){1,4096})"|'((?:\\\\.|[^'\\\\\\r\\n]){1,4096})'|(['"]?)(\\[(?:redacted|redacted-secret|redacted-credential)\\](?=$|[\\s'",;&\\}\\]])|(?:\\[(?:redacted|redacted-secret|redacted-credential)\\])+[^\\s'",;&\\}\\]]+|[^\\s'",;&\\}\\]]{6,}))`,
  'gi',
)

const STREAM_SENSITIVE_TOKEN_RE = /(?:^|[\s"'=:(])(?:eyJ[A-Za-z0-9_-]{8,}|(?:sk-(?:proj-|ant-|live-|test-)?|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AIza|AKIA)[A-Za-z0-9_-]*)/
const STREAM_SENSITIVE_BEARER_RE = /\bBearer[ \t]+\S/i
const STREAM_SENSITIVE_PROTO_URL_RE = /(?:https?|wss?|ftps?|sftp|ssh|postgres(?:ql)?|mysql|rediss?|amqps?|mongodb(?:\+srv)?|ldaps?|smtps?|imaps?|pop3s?|nats|mqtts?|socks5h?|clickhouse):\/\//i
const STREAM_PARTIAL_PEM_RE = /-----BEGIN(?: [A-Z0-9 ]{0,64})?(?:PRIVATE KEY)?-{0,5}$|-{1,5}$/
const STREAM_ASSIGNMENT_PREFIX_RE = new RegExp(
  `(?:^|[\\s{"',;(])["']?\\b${SECRET_ASSIGNMENT_KEY}\\b["']?\\s*[:=]`,
  'i',
)
const STREAM_OPEN_ASSIGNMENT_TAIL_RE = new RegExp(
  `["']?\\b${SECRET_ASSIGNMENT_KEY}\\b["']?\\s*[:=]\\s*(?:"(?:\\\\.|[^"\\\\\\r\\n])*|'(?:\\\\.|[^'\\\\\\r\\n])*|[ \\t]*)$`,
  'i',
)

export interface RedactTextOptions {
  readonly marker?: string
  readonly profile?: RedactionProfile
  readonly extraSecrets?: readonly string[]
}

export type RedactTextResult =
  | { readonly ok: true; readonly text: string; readonly redacted: boolean; readonly matchCount: number }
  | { readonly ok: false; readonly text: string; readonly redacted: true; readonly matchCount: 0; readonly errorCode: string }

export interface RedactValueOptions extends RedactTextOptions {
  readonly maxDepth?: number
  readonly maxArrayLength?: number
  readonly maxStringLength?: number
  readonly maxNodes?: number
}

export interface RedactValueResult {
  readonly ok: boolean
  readonly value: unknown
  readonly redacted: boolean
  readonly hadFailure: boolean
  readonly errorCode?: string
}

export interface SecretPool {
  register(idOrSecret: string, maybeSecret?: string): string | null
  unregister(id: string): boolean
  has(id: string): boolean
  clear(): void
  size(): number
  snapshotVariants(): readonly string[]
}

export interface StreamRedactorOptions {
  readonly lookbehindChars?: number
  readonly maxHoldChars?: number
  readonly profile?: RedactionProfile
  readonly marker?: string
  readonly extraSecrets?: readonly string[]
}

export interface StreamRedactor {
  push(chunk: string): { readonly ok: boolean; readonly text: string; readonly redacted: boolean }
  flush(): { readonly ok: boolean; readonly text: string; readonly redacted: boolean }
}

export interface SecretRedactor {
  readonly pool: SecretPool
  registerSecret(idOrSecret: string, maybeSecret?: string): string | null
  unregisterSecret(id: string): boolean
  clearSecrets(): void
  redactText(raw: unknown, options?: RedactTextOptions): RedactTextResult
  redactValue(value: unknown, options?: RedactValueOptions): unknown
  redactValueWithStatus(value: unknown, options?: RedactValueOptions): RedactValueResult
  containsSecret(raw: unknown, options?: RedactTextOptions): boolean
  createStreamRedactor(options?: StreamRedactorOptions): StreamRedactor
}

function resolveProfile(raw: string | undefined, fallback: RedactionProfile): RedactionProfile {
  const chosen = raw === undefined ? fallback : raw
  if (chosen !== 'tool-output' && chosen !== 'memory' && chosen !== 'audit') {
    throw new Error(`Unsupported redaction profile: ${String(chosen)}`)
  }
  return chosen
}

export function isBenignIdentifier(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  return UUID_RE.test(trimmed) || GIT_SHA40_RE.test(trimmed)
}

function encodeUtf8ToBase64(value: string): string {
  const NodeBuffer = (globalThis as { Buffer?: typeof Buffer }).Buffer
  if (NodeBuffer && typeof NodeBuffer.from === 'function') {
    return NodeBuffer.from(value, 'utf8').toString('base64')
  }
  const bytes = new globalThis.TextEncoder().encode(value)
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!)
  }
  return globalThis.btoa(binary)
}

export function deriveSecretVariants(secret: string): string[] {
  if (typeof secret !== 'string' || secret.length < MIN_ACTIVE_SECRET_LENGTH) {
    return []
  }
  const variants = new Set<string>([secret])
  try {
    const uri = encodeURIComponent(secret)
    if (uri.length >= MIN_ACTIVE_SECRET_LENGTH) variants.add(uri)
    const plusUri = uri.replaceAll('%20', '+')
    if (plusUri.length >= MIN_ACTIVE_SECRET_LENGTH) variants.add(plusUri)
  } catch {
    // Lone surrogate strings cannot be URI-encoded; keep literal and base64 variants.
  }
  const b64 = encodeUtf8ToBase64(secret)
  if (b64.length >= MIN_ACTIVE_SECRET_LENGTH) variants.add(b64)
  const b64NoPad = b64.replace(/=+$/, '')
  if (b64NoPad.length >= MIN_ACTIVE_SECRET_LENGTH) variants.add(b64NoPad)
  const b64Url = b64NoPad.replaceAll('+', '-').replaceAll('/', '_')
  if (b64Url.length >= MIN_ACTIVE_SECRET_LENGTH) variants.add(b64Url)
  return [...variants].sort((a, b) => b.length - a.length)
}

export function createSecretPool(): SecretPool {
  const entries = new Map<string, string[]>()
  let anonSeq = 0
  let cachedVariants: string[] | null = null

  function invalidate(): void {
    cachedVariants = null
  }

  function register(idOrSecret: string, maybeSecret?: string): string | null {
    const hasExplicitId = maybeSecret !== undefined
    const secret = hasExplicitId ? maybeSecret : idOrSecret
    if (typeof secret !== 'string' || secret.length < MIN_ACTIVE_SECRET_LENGTH) {
      return null
    }
    const id = hasExplicitId ? String(idOrSecret) : `anon:${++anonSeq}`
    entries.set(id, deriveSecretVariants(secret))
    invalidate()
    return id
  }

  function unregister(id: string): boolean {
    const deleted = entries.delete(String(id))
    if (deleted) invalidate()
    return deleted
  }

  function has(id: string): boolean {
    return entries.has(String(id))
  }

  function clear(): void {
    entries.clear()
    invalidate()
  }

  function size(): number {
    return entries.size
  }

  function snapshotVariants(): readonly string[] {
    if (cachedVariants !== null) return cachedVariants
    const all = new Set<string>()
    for (const list of entries.values()) {
      for (const variant of list) all.add(variant)
    }
    cachedVariants = [...all].sort((a, b) => b.length - a.length)
    return cachedVariants
  }

  return Object.freeze({ register, unregister, has, clear, size, snapshotVariants })
}

function applyBroadSecretRules(input: string, rep: string): { text: string; hits: number } {
  let text = input
  let hits = 0

  const bareUrlRe = CREDENTIAL_URL_PATTERNS[1]!
  bareUrlRe.lastIndex = 0
  text = text.replace(bareUrlRe, (full: string, user: string, pass: string, offset: number, wholeString: string) => {
    if (ALREADY_REDACTED_RE.test(pass)) return full
    if (BARE_URL_NON_CREDENTIAL_PREFIXES.has(String(user).toLowerCase())) return full
    const afterAt = wholeString.slice(offset + full.length)
    const hostMatch = BARE_URL_HOST_PREFIX_RE.exec(afterAt)
    const host = hostMatch ? hostMatch[1] ?? '' : ''
    if (host && SEMVER_HOST_RE.test(host)) return full
    hits += 1
    return `${rep}@`
  })

  SECRET_ASSIGNMENT_PATTERN.lastIndex = 0
  text = text.replace(
    SECRET_ASSIGNMENT_PATTERN,
    (
      full: string,
      prefix: string,
      dqVal: string | undefined,
      sqVal: string | undefined,
      unquotedQuote: string | undefined,
      bareVal: string | undefined,
    ) => {
      if (dqVal !== undefined) {
        if (ALREADY_REDACTED_RE.test(dqVal) || dqVal.trim().length < 6) return full
        hits += 1
        return `${prefix}"${rep}"`
      }
      if (sqVal !== undefined) {
        if (ALREADY_REDACTED_RE.test(sqVal) || sqVal.trim().length < 6) return full
        hits += 1
        return `${prefix}'${rep}'`
      }
      if (bareVal !== undefined) {
        if (ALREADY_REDACTED_RE.test(bareVal)) return full
        hits += 1
        return `${prefix}${unquotedQuote ?? ''}${rep}`
      }
      return full
    },
  )

  return { text, hits }
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value) as object | null
  return proto === Object.prototype || proto === null
}

function isBufferOrUint8Array(value: unknown): value is Uint8Array {
  const NodeBuffer = (globalThis as { Buffer?: typeof Buffer }).Buffer
  if (NodeBuffer && typeof NodeBuffer.isBuffer === 'function' && NodeBuffer.isBuffer(value)) {
    return true
  }
  return value instanceof Uint8Array
}

function isBinaryContainer(value: unknown): value is ArrayBuffer | ArrayBufferView {
  return value instanceof ArrayBuffer || ArrayBuffer.isView(value)
}

function lastWhitespaceIndex(str: string, beforeIndex: number): number {
  for (let i = Math.min(beforeIndex, str.length) - 1; i >= 0; i -= 1) {
    const code = str.charCodeAt(i)
    if (code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11) {
      return i
    }
  }
  return -1
}

function adjustCutForActiveVariants(combined: string, initialCut: number, activeVariants: readonly string[]): number {
  let cut = initialCut
  if (cut <= 0 || activeVariants.length === 0) return cut
  let moved = true
  while (moved && cut > 0) {
    moved = false
    for (const variant of activeVariants) {
      if (!variant || variant.length < 2) continue
      const searchFrom = Math.max(0, cut - variant.length + 1)
      const found = combined.indexOf(variant, searchFrom)
      if (found !== -1 && found < cut && found + variant.length > cut) {
        cut = found
        moved = true
      }
    }
  }
  return cut
}

function findSafeStreamCut(combined: string, targetCut: number, profile: RedactionProfile): number {
  let maxCut = Math.max(0, Math.min(targetCut, combined.length))
  if (maxCut === 0) return 0

  const lastNlAll = combined.lastIndexOf('\n')
  const tailLineStart = lastNlAll + 1
  const tailDashIdx = combined.indexOf('-----', Math.max(tailLineStart, combined.length - PEM_END_CARRY_CHARS))
  if (tailDashIdx !== -1 && combined.length - tailDashIdx <= PEM_END_CARRY_CHARS) {
    maxCut = Math.min(maxCut, tailDashIdx)
  } else {
    const trailingDashes = /-{1,4}$/.exec(combined)
    if (trailingDashes && trailingDashes.index < maxCut) {
      maxCut = trailingDashes.index
    }
  }
  if (maxCut <= 0) return 0

  if (profile === 'memory' || profile === 'audit') {
    const nlIdx = combined.lastIndexOf('\n', maxCut - 1)
    if (nlIdx !== -1) {
      return nlIdx + 1
    }
  }

  let wsIdx = lastWhitespaceIndex(combined, maxCut)
  let cut = wsIdx >= 0 ? wsIdx + 1 : 0

  while (cut > 0) {
    const prefix = combined.slice(0, cut)
    const trimmedHoriz = prefix.replace(/[ \t]+$/, '')
    if (/\bBearer$/i.test(trimmedHoriz)) {
      const bearerStart = trimmedHoriz.length - 6
      wsIdx = lastWhitespaceIndex(combined, bearerStart)
      cut = wsIdx >= 0 ? wsIdx + 1 : 0
      continue
    }
    const lineStart = prefix.lastIndexOf('\n') + 1
    const linePrefix = prefix.slice(lineStart)
    const dashPos = linePrefix.lastIndexOf('-----')
    if (dashPos !== -1 && (cut - (lineStart + dashPos)) < PEM_END_CARRY_CHARS) {
      cut = lineStart + dashPos
      continue
    }
    if (profile === 'memory' || profile === 'audit') {
      const openAssign = STREAM_OPEN_ASSIGNMENT_TAIL_RE.exec(linePrefix)
      if (openAssign) {
        cut = lineStart + openAssign.index
        continue
      }
    }
    break
  }

  return cut
}

function classifySensitiveStreamPrefix(text: string, profile: RedactionProfile): { sensitive: boolean; quotedAssignment: boolean } {
  if (
    STREAM_SENSITIVE_TOKEN_RE.test(text)
    || STREAM_SENSITIVE_BEARER_RE.test(text)
    || STREAM_SENSITIVE_PROTO_URL_RE.test(text)
    || STREAM_PARTIAL_PEM_RE.test(text)
  ) {
    return { sensitive: true, quotedAssignment: false }
  }
  if ((profile === 'memory' || profile === 'audit') && STREAM_ASSIGNMENT_PREFIX_RE.test(text)) {
    const quoted = STREAM_OPEN_ASSIGNMENT_TAIL_RE.test(text) && /[:=]\s*["']/.test(text)
    return { sensitive: true, quotedAssignment: quoted }
  }
  return { sensitive: false, quotedAssignment: false }
}

export function createSecretRedactor(config: {
  pool?: SecretPool
  marker?: string
  profile?: RedactionProfile
  extraPatterns?: readonly RegExp[]
} = {}): SecretRedactor {
  const pool = config.pool ?? createSecretPool()
  const marker = typeof config.marker === 'string' && config.marker ? config.marker : REDACTED_MARKER
  const defaultProfile = resolveProfile(config.profile, DEFAULT_REDACTION_PROFILE)
  const extraPatterns = Array.isArray(config.extraPatterns) ? config.extraPatterns : []

  function resolveActiveVariants(extraSecrets: readonly string[] | undefined): readonly string[] {
    if (extraSecrets && extraSecrets.length > 0) {
      return [...new Set([
        ...pool.snapshotVariants(),
        ...extraSecrets.flatMap(s => deriveSecretVariants(s)),
      ])].sort((a, b) => b.length - a.length)
    }
    return pool.snapshotVariants()
  }

  function redactText(raw: unknown, options: RedactTextOptions = {}): RedactTextResult {
    try {
      const profile = resolveProfile(options.profile, defaultProfile)
      const rep = typeof options.marker === 'string' && options.marker ? options.marker : marker
      let text = String(raw ?? '')
      if (text.length === 0) {
        return { ok: true, text: '', redacted: false, matchCount: 0 }
      }

      let matchCount = 0
      const activeVariants = resolveActiveVariants(options.extraSecrets)

      for (const variant of activeVariants) {
        if (!variant || !text.includes(variant)) continue
        const parts = text.split(variant)
        matchCount += parts.length - 1
        text = parts.join(rep)
      }

      const protoUrlRe = CREDENTIAL_URL_PATTERNS[0]!
      protoUrlRe.lastIndex = 0
      text = text.replace(protoUrlRe, (full: string, proto: string, _user: string, pass: string) => {
        if (ALREADY_REDACTED_RE.test(pass)) return full
        matchCount += 1
        return `${proto}${rep}@`
      })

      if (profile === 'memory' || profile === 'audit') {
        const broad = applyBroadSecretRules(text, rep)
        text = broad.text
        matchCount += broad.hits
      }

      for (const pattern of SECRET_TOKEN_PATTERNS) {
        pattern.lastIndex = 0
        text = text.replace(pattern, (match: string) => {
          if (isBenignIdentifier(match)) return match
          matchCount += 1
          return rep
        })
      }

      for (const pattern of extraPatterns) {
        if (!(pattern instanceof RegExp)) {
          throw new TypeError('extraPatterns entries must be RegExp instances')
        }
        pattern.lastIndex = 0
        text = text.replace(pattern, () => {
          matchCount += 1
          return rep
        })
      }

      return { ok: true, text, redacted: matchCount > 0, matchCount }
    } catch {
      return {
        ok: false,
        text: REDACTION_FAILURE_TEXT,
        redacted: true,
        matchCount: 0,
        errorCode: 'REDACTION_ENGINE_FAILURE',
      }
    }
  }

  function containsSecret(raw: unknown, options: RedactTextOptions = {}): boolean {
    const res = redactText(raw, options)
    return !res.ok || res.redacted
  }

  function createStreamRedactor(streamOptions: StreamRedactorOptions = {}): StreamRedactor {
    const streamProfile = resolveProfile(streamOptions.profile, defaultProfile)
    const rep = typeof streamOptions.marker === 'string' && streamOptions.marker ? streamOptions.marker : marker
    const minLookbehind = Math.max(96, streamOptions.lookbehindChars ?? 256)
    const extraSecrets = streamOptions.extraSecrets
    const textOpts: RedactTextOptions = extraSecrets !== undefined
      ? { profile: streamProfile, marker: rep, extraSecrets }
      : { profile: streamProfile, marker: rep }

    let rawBuffer = ''
    let inPemBlock = false
    let pemEndCarry = ''
    let inOversizedSecret = false
    let oversizedStopQuoted = false

    function currentOverlap(): number {
      const variants = resolveActiveVariants(extraSecrets)
      const maxVariant = variants.length > 0 ? variants[0]!.length : 0
      return Math.max(minLookbehind, maxVariant + 16)
    }

    function consumePemChunk(input: string): string | null {
      const searchBuf = pemEndCarry + input
      const endMatch = PEM_END_RE.exec(searchBuf)
      if (!endMatch) {
        pemEndCarry = searchBuf.slice(-PEM_END_CARRY_CHARS)
        return null
      }
      inPemBlock = false
      pemEndCarry = ''
      return searchBuf.slice(endMatch.index + endMatch[0].length)
    }

    function push(chunk: string): { readonly ok: boolean; readonly text: string; readonly redacted: boolean } {
      let pending = String(chunk ?? '')
      let emitted = ''
      let redacted = false

      while (pending.length > 0) {
        if (inPemBlock) {
          redacted = true
          const afterEnd = consumePemChunk(pending)
          if (afterEnd === null) {
            return { ok: true, text: emitted, redacted: true }
          }
          pending = afterEnd
          continue
        }

        if (inOversizedSecret) {
          redacted = true
          const stopRe = oversizedStopQuoted ? /[\r\n"']/ : /\s/
          const stopMatch = stopRe.exec(pending)
          if (!stopMatch) {
            return { ok: true, text: emitted, redacted: true }
          }
          inOversizedSecret = false
          const resumeIdx = oversizedStopQuoted && (stopMatch[0] === '"' || stopMatch[0] === "'")
            ? stopMatch.index + 1
            : stopMatch.index
          oversizedStopQuoted = false
          pending = pending.slice(resumeIdx)
          continue
        }

        const combined = rawBuffer + pending
        rawBuffer = ''
        pending = ''

        const beginMatch = PEM_BEGIN_RE.exec(combined)
        if (beginMatch) {
          const before = combined.slice(0, beginMatch.index)
          const afterBegin = combined.slice(beginMatch.index + beginMatch[0].length)
          inPemBlock = true
          pemEndCarry = ''
          redacted = true
          if (before.length > 0) {
            const resBefore = redactText(before, textOpts)
            if (!resBefore.ok) {
              const afterEnd = consumePemChunk(afterBegin)
              if (afterEnd !== null) {
                rawBuffer = afterEnd
              }
              return { ok: false, text: resBefore.text, redacted: true }
            }
            emitted += resBefore.text
          }
          emitted += rep
          pending = afterBegin
          continue
        }

        const overlap = currentOverlap()
        if (combined.length <= overlap) {
          rawBuffer = combined
          return { ok: true, text: emitted, redacted }
        }

        const maxHoldChars = Math.max(overlap, streamOptions.maxHoldChars ?? 8192)
        const maxSensitiveHold = Math.max(maxHoldChars, 16384)
        const activeVariants = resolveActiveVariants(extraSecrets)

        const targetCut = combined.length - overlap
        let cut = findSafeStreamCut(combined, targetCut, streamProfile)
        if (cut > 0) {
          cut = adjustCutForActiveVariants(combined, cut, activeVariants)
        }

        if (cut > 0) {
          const emitRaw = combined.slice(0, cut)
          const res = redactText(emitRaw, textOpts)
          if (!res.ok) {
            rawBuffer = combined.slice(cut)
            return { ok: false, text: res.text, redacted: true }
          }
          if (res.redacted) redacted = true
          emitted += res.text
          rawBuffer = combined.slice(cut)
          return { ok: true, text: emitted, redacted }
        }

        const { sensitive, quotedAssignment } = classifySensitiveStreamPrefix(combined, streamProfile)
        if (sensitive) {
          if (combined.length < maxSensitiveHold) {
            rawBuffer = combined
            return { ok: true, text: emitted, redacted }
          }
          emitted += rep
          redacted = true
          inOversizedSecret = true
          oversizedStopQuoted = quotedAssignment
          rawBuffer = ''
          return { ok: true, text: emitted, redacted: true }
        }

        if (combined.length < maxHoldChars) {
          rawBuffer = combined
          return { ok: true, text: emitted, redacted }
        }

        let forcedCut = combined.length - overlap
        forcedCut = adjustCutForActiveVariants(combined, forcedCut, activeVariants)
        if (forcedCut <= 0) {
          if (combined.length < maxSensitiveHold) {
            rawBuffer = combined
            return { ok: true, text: emitted, redacted }
          }
          emitted += rep
          redacted = true
          inOversizedSecret = true
          oversizedStopQuoted = false
          rawBuffer = ''
          return { ok: true, text: emitted, redacted: true }
        }

        const emitRaw = combined.slice(0, forcedCut)
        const res = redactText(emitRaw, textOpts)
        if (!res.ok) {
          rawBuffer = combined.slice(forcedCut)
          return { ok: false, text: res.text, redacted: true }
        }
        if (res.redacted) redacted = true
        emitted += res.text
        rawBuffer = combined.slice(forcedCut)
      }

      return { ok: true, text: emitted, redacted }
    }

    function flush(): { readonly ok: boolean; readonly text: string; readonly redacted: boolean } {
      if (inPemBlock) {
        inPemBlock = false
        pemEndCarry = ''
        rawBuffer = ''
        return { ok: true, text: '', redacted: true }
      }
      if (inOversizedSecret) {
        inOversizedSecret = false
        oversizedStopQuoted = false
        rawBuffer = ''
        return { ok: true, text: '', redacted: true }
      }
      if (!rawBuffer) return { ok: true, text: '', redacted: false }
      const tail = rawBuffer
      rawBuffer = ''
      const res = redactText(tail, textOpts)
      return { ok: res.ok, text: res.text, redacted: res.redacted }
    }

    return Object.freeze({ push, flush })
  }

  function redactValueWithStatus(value: unknown, options: RedactValueOptions = {}): RedactValueResult {
    let profile: RedactionProfile
    try {
      profile = resolveProfile(options.profile, defaultProfile)
    } catch {
      return {
        ok: false,
        value: REDACTION_FAILURE_TEXT,
        redacted: true,
        hadFailure: true,
        errorCode: 'REDACTION_ENGINE_FAILURE',
      }
    }

    const redactKeyValues = profile === 'memory' || profile === 'audit'
    const rep = typeof options.marker === 'string' && options.marker ? options.marker : marker
    const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH
    const maxArrayLength = options.maxArrayLength ?? Number.POSITIVE_INFINITY
    const maxStringLength = options.maxStringLength ?? 0
    const maxNodes = options.maxNodes ?? DEFAULT_MAX_NODES
    const textOpts: RedactTextOptions = options.extraSecrets !== undefined
      ? { profile, marker: rep, extraSecrets: options.extraSecrets }
      : { profile, marker: rep }

    let totalRedacted = false
    let totalFailed = false
    let firstErrorCode: string | undefined
    let visitedNodes = 0

    function markFailure(code: string): void {
      totalFailed = true
      totalRedacted = true
      if (firstErrorCode === undefined) firstErrorCode = code
    }

    interface LeafResult {
      readonly value: unknown
      readonly redacted: boolean
      readonly failed: boolean
      readonly errorCode?: string
    }

    function redactStringLeaf(str: string): LeafResult {
      const res = redactText(str, textOpts)
      if (!res.ok) {
        markFailure(res.errorCode)
        return { value: REDACTION_FAILURE_TEXT, redacted: true, failed: true, errorCode: res.errorCode }
      }
      if (res.redacted) totalRedacted = true
      const out = maxStringLength > 0 && res.text.length > maxStringLength
        ? res.text.slice(0, maxStringLength)
        : res.text
      return { value: out, redacted: res.redacted, failed: false }
    }

    function redactBinaryLeaf(bin: ArrayBuffer | ArrayBufferView): LeafResult {
      try {
        const bytes = bin instanceof ArrayBuffer
          ? new Uint8Array(bin)
          : new Uint8Array(bin.buffer, bin.byteOffset, bin.byteLength)
        if (bytes.byteLength === 0) {
          return { value: bin, redacted: false, failed: false }
        }
        const decoder = new globalThis.TextDecoder('utf-8', { fatal: false })
        let outText = ''
        let didRedact = false
        if (bytes.byteLength <= BINARY_STREAM_THRESHOLD) {
          const decoded = decoder.decode(bytes)
          const res = redactText(decoded, textOpts)
          if (!res.ok) {
            markFailure(res.errorCode)
            return { value: REDACTION_FAILURE_TEXT, redacted: true, failed: true, errorCode: res.errorCode }
          }
          if (!res.redacted) {
            return { value: bin, redacted: false, failed: false }
          }
          outText = res.text
          didRedact = true
        } else {
          const stream = createStreamRedactor(textOpts)
          const parts: string[] = []
          for (let offset = 0; offset < bytes.byteLength; offset += BINARY_STREAM_CHUNK_BYTES) {
            const slice = bytes.subarray(offset, Math.min(offset + BINARY_STREAM_CHUNK_BYTES, bytes.byteLength))
            const chunkText = decoder.decode(slice, { stream: true })
            if (chunkText.length > 0) {
              const pushed = stream.push(chunkText)
              if (!pushed.ok) {
                markFailure('REDACTION_ENGINE_FAILURE')
                return { value: REDACTION_FAILURE_TEXT, redacted: true, failed: true, errorCode: 'REDACTION_ENGINE_FAILURE' }
              }
              if (pushed.redacted) didRedact = true
              if (pushed.text.length > 0) parts.push(pushed.text)
            }
          }
          const finalDecoded = decoder.decode()
          if (finalDecoded.length > 0) {
            const pushed = stream.push(finalDecoded)
            if (!pushed.ok) {
              markFailure('REDACTION_ENGINE_FAILURE')
              return { value: REDACTION_FAILURE_TEXT, redacted: true, failed: true, errorCode: 'REDACTION_ENGINE_FAILURE' }
            }
            if (pushed.redacted) didRedact = true
            if (pushed.text.length > 0) parts.push(pushed.text)
          }
          const flushed = stream.flush()
          if (!flushed.ok) {
            markFailure('REDACTION_ENGINE_FAILURE')
            return { value: REDACTION_FAILURE_TEXT, redacted: true, failed: true, errorCode: 'REDACTION_ENGINE_FAILURE' }
          }
          if (flushed.redacted) didRedact = true
          if (!didRedact) {
            return { value: bin, redacted: false, failed: false }
          }
          if (flushed.text.length > 0) parts.push(flushed.text)
          outText = parts.join('')
        }

        totalRedacted = true
        const encoded = new globalThis.TextEncoder().encode(outText)
        const NodeBuffer = (globalThis as { Buffer?: typeof Buffer }).Buffer
        if (NodeBuffer && typeof NodeBuffer.isBuffer === 'function' && NodeBuffer.isBuffer(bin)) {
          return { value: NodeBuffer.from(encoded), redacted: true, failed: false }
        }
        if (bin instanceof ArrayBuffer) {
          return {
            value: encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength),
            redacted: true,
            failed: false,
          }
        }
        return { value: encoded, redacted: true, failed: false }
      } catch {
        markFailure('REDACTION_ENGINE_FAILURE')
        return { value: REDACTION_FAILURE_TEXT, redacted: true, failed: true, errorCode: 'REDACTION_ENGINE_FAILURE' }
      }
    }

    function redactUrlSearchParamsLeaf(params: URLSearchParams): LeafResult {
      try {
        const out = new URLSearchParams()
        let didRedact = false
        let didFail = false
        let errCode: string | undefined
        for (const [k, v] of params.entries()) {
          const kRes = redactText(k, textOpts)
          const safeK = kRes.ok ? kRes.text : REDACTION_FAILURE_TEXT
          if (!kRes.ok) {
            didFail = true
            didRedact = true
            errCode ??= kRes.errorCode
            markFailure(kRes.errorCode)
          } else if (kRes.redacted) {
            didRedact = true
            totalRedacted = true
          }

          let safeV: string
          if (redactKeyValues && SECRET_KEY_NAME_RE.test(k) && v.length > 0 && !ALREADY_REDACTED_RE.test(v)) {
            safeV = rep
            didRedact = true
            totalRedacted = true
          } else {
            const vRes = redactText(v, textOpts)
            safeV = vRes.ok ? vRes.text : REDACTION_FAILURE_TEXT
            if (!vRes.ok) {
              didFail = true
              didRedact = true
              errCode ??= vRes.errorCode
              markFailure(vRes.errorCode)
            } else if (vRes.redacted) {
              didRedact = true
              totalRedacted = true
            }
          }
          out.append(safeK, safeV)
        }
        const encoded = out.toString()
        const finalStr = maxStringLength > 0 && encoded.length > maxStringLength
          ? encoded.slice(0, maxStringLength)
          : encoded
        return errCode !== undefined
          ? { value: finalStr, redacted: didRedact, failed: didFail, errorCode: errCode }
          : { value: finalStr, redacted: didRedact, failed: didFail }
      } catch {
        markFailure('REDACTION_ENGINE_FAILURE')
        return { value: REDACTION_FAILURE_TEXT, redacted: true, failed: true, errorCode: 'REDACTION_ENGINE_FAILURE' }
      }
    }

    type TryLeafOutcome =
      | {
        readonly done: true
        readonly value: unknown
        readonly redacted: boolean
        readonly failed: boolean
        readonly errorCode?: string
        readonly hitDepth: boolean
        readonly hitCycle: boolean
      }
      | { readonly done: false }

    function tryLeaf(node: unknown, depth: number): TryLeafOutcome {
      if (node === null || node === undefined || typeof node === 'number' || typeof node === 'boolean') {
        return { done: true, value: node, redacted: false, failed: false, hitDepth: false, hitCycle: false }
      }
      if (typeof node === 'string') {
        const res = redactStringLeaf(node)
        return {
          done: true,
          value: res.value,
          redacted: res.redacted,
          failed: res.failed,
          ...res.errorCode !== undefined ? { errorCode: res.errorCode } : {},
          hitDepth: false,
          hitCycle: false,
        }
      }
      if (typeof node !== 'object') {
        markFailure('REDACTION_ENGINE_FAILURE')
        return {
          done: true,
          value: REDACTION_FAILURE_TEXT,
          redacted: true,
          failed: true,
          errorCode: 'REDACTION_ENGINE_FAILURE',
          hitDepth: false,
          hitCycle: false,
        }
      }
      if (node instanceof Date) {
        return { done: true, value: new Date(node.getTime()), redacted: false, failed: false, hitDepth: false, hitCycle: false }
      }
      if (node instanceof RegExp) {
        const res = redactText(node.toString(), textOpts)
        if (!res.ok) {
          markFailure(res.errorCode)
          return {
            done: true,
            value: REDACTION_FAILURE_TEXT,
            redacted: true,
            failed: true,
            errorCode: res.errorCode,
            hitDepth: false,
            hitCycle: false,
          }
        }
        if (res.redacted) {
          totalRedacted = true
          return { done: true, value: res.text, redacted: true, failed: false, hitDepth: false, hitCycle: false }
        }
        return { done: true, value: node, redacted: false, failed: false, hitDepth: false, hitCycle: false }
      }
      if (node instanceof URL) {
        const res = redactStringLeaf(node.href)
        return {
          done: true,
          value: res.value,
          redacted: res.redacted,
          failed: res.failed,
          ...res.errorCode !== undefined ? { errorCode: res.errorCode } : {},
          hitDepth: false,
          hitCycle: false,
        }
      }
      if (node instanceof URLSearchParams) {
        const res = redactUrlSearchParamsLeaf(node)
        return {
          done: true,
          value: res.value,
          redacted: res.redacted,
          failed: res.failed,
          ...res.errorCode !== undefined ? { errorCode: res.errorCode } : {},
          hitDepth: false,
          hitCycle: false,
        }
      }
      if (isBinaryContainer(node)) {
        const res = redactBinaryLeaf(node)
        return {
          done: true,
          value: res.value,
          redacted: res.redacted,
          failed: res.failed,
          ...res.errorCode !== undefined ? { errorCode: res.errorCode } : {},
          hitDepth: false,
          hitCycle: false,
        }
      }
      if (depth > maxDepth) {
        return { done: true, value: '[TRUNCATED]', redacted: false, failed: false, hitDepth: true, hitCycle: false }
      }
      return { done: false }
    }

    interface BaseFrame {
      readonly source: object
      readonly depth: number
      subRedacted: boolean
      subFailed: boolean
      subErrorCode: string | undefined
      hitDepth: boolean
      hitCycle: boolean
      maxChildHeight: number
    }
    interface ArrayFrame extends BaseFrame {
      readonly kind: 'array'
      readonly source: unknown[]
      readonly len: number
      index: number
      out: unknown[] | null
      changed: boolean
      pendingIdx: number
      pendingOrig: unknown
    }
    interface ObjectFrame extends BaseFrame {
      readonly kind: 'object'
      readonly source: Record<string, unknown>
      readonly isClassInstance: boolean
      readonly keys: string[]
      index: number
      out: Record<string, unknown> | null
      changed: boolean
      pendingKey: string
      pendingOrig: unknown
    }
    interface ErrorFrame extends BaseFrame {
      readonly kind: 'error'
      readonly source: Error
      readonly pairs: Array<[string, unknown, boolean]>
      index: number
      out: Record<string, unknown>
      pendingKey: string
    }
    interface MapFrame extends BaseFrame {
      readonly kind: 'map'
      readonly source: Map<unknown, unknown>
      readonly entries: Array<[unknown, unknown]>
      index: number
      stage: 'key' | 'value'
      currentKey: unknown
      out: Map<unknown, unknown>
    }
    interface SetFrame extends BaseFrame {
      readonly kind: 'set'
      readonly source: Set<unknown>
      readonly items: unknown[]
      index: number
      out: Set<unknown>
    }
    type Frame = ArrayFrame | ObjectFrame | ErrorFrame | MapFrame | SetFrame

    interface MemoEntry {
      readonly value: unknown
      readonly redacted: boolean
      readonly failed: boolean
      readonly errorCode?: string
      readonly height: number
    }

    try {
      const rootLeaf = tryLeaf(value, 0)
      if (rootLeaf.done) {
        const ok = !totalFailed
        return firstErrorCode !== undefined
          ? { ok, value: rootLeaf.value, redacted: totalRedacted, hadFailure: totalFailed, errorCode: firstErrorCode }
          : { ok, value: rootLeaf.value, redacted: totalRedacted, hadFailure: totalFailed }
      }

      const rootObj = value as object
      const activeAncestors = new Set<object>()
      const memo = new Map<object, MemoEntry>()

      function makeFrame(container: object, depth: number): Frame | null {
        visitedNodes += 1
        if (visitedNodes > maxNodes) {
          markFailure('REDACTION_NODE_BUDGET_EXCEEDED')
          return null
        }
        if (Array.isArray(container)) {
          const len = Math.min(container.length, maxArrayLength)
          const truncated = container.length > maxArrayLength
          return {
            kind: 'array',
            source: container,
            depth,
            len,
            index: 0,
            out: truncated ? container.slice(0, len) : null,
            changed: truncated,
            pendingIdx: -1,
            pendingOrig: undefined,
            subRedacted: false,
            subFailed: false,
            subErrorCode: undefined,
            hitDepth: false,
            hitCycle: false,
            maxChildHeight: 0,
          }
        }
        if (container instanceof Map) {
          const entries: Array<[unknown, unknown]> = []
          let idx = 0
          for (const entry of container.entries()) {
            if (idx >= maxArrayLength) break
            entries.push(entry)
            idx += 1
          }
          return {
            kind: 'map',
            source: container,
            depth,
            entries,
            index: 0,
            stage: 'key',
            currentKey: undefined,
            out: new Map<unknown, unknown>(),
            subRedacted: false,
            subFailed: false,
            subErrorCode: undefined,
            hitDepth: false,
            hitCycle: false,
            maxChildHeight: 0,
          }
        }
        if (container instanceof Set) {
          const items: unknown[] = []
          let idx = 0
          for (const item of container.values()) {
            if (idx >= maxArrayLength) break
            items.push(item)
            idx += 1
          }
          return {
            kind: 'set',
            source: container,
            depth,
            items,
            index: 0,
            out: new Set<unknown>(),
            subRedacted: false,
            subFailed: false,
            subErrorCode: undefined,
            hitDepth: false,
            hitCycle: false,
            maxChildHeight: 0,
          }
        }
        if (container instanceof Error) {
          const pairs: Array<[string, unknown, boolean]> = []
          const seenKeys = new Set<string>()
          const rec = container as unknown as Record<string, unknown>
          const addProp = (k: string): void => {
            if (seenKeys.has(k)) return
            seenKeys.add(k)
            try {
              const v = rec[k]
              if (v !== undefined) pairs.push([k, v, false])
            } catch {
              pairs.push([k, REDACTION_FAILURE_TEXT, true])
            }
          }
          addProp('name')
          addProp('message')
          addProp('stack')
          if ('cause' in container) addProp('cause')
          if (Array.isArray((container as { errors?: unknown }).errors)) addProp('errors')
          for (const k of Object.keys(container)) addProp(k)
          return {
            kind: 'error',
            source: container,
            depth,
            pairs,
            index: 0,
            out: {},
            pendingKey: '',
            subRedacted: false,
            subFailed: false,
            subErrorCode: undefined,
            hitDepth: false,
            hitCycle: false,
            maxChildHeight: 0,
          }
        }

        const isClassInstance = !isPlainObject(container)
        return {
          kind: 'object',
          source: container as Record<string, unknown>,
          isClassInstance,
          depth,
          keys: Object.keys(container),
          index: 0,
          out: null,
          changed: false,
          pendingKey: '',
          pendingOrig: undefined,
          subRedacted: false,
          subFailed: false,
          subErrorCode: undefined,
          hitDepth: false,
          hitCycle: false,
          maxChildHeight: 0,
        }
      }

      function ensureArrayOut(frame: ArrayFrame, upto: number): unknown[] {
        if (frame.out === null) {
          const copy = new Array<unknown>(frame.len)
          for (let i = 0; i < upto; i += 1) copy[i] = frame.source[i]
          frame.out = copy
        }
        return frame.out
      }

      function ensureObjectOut(frame: ObjectFrame, upto: number): Record<string, unknown> {
        if (frame.out === null) {
          const proto = frame.isClassInstance ? Object.prototype : (Object.getPrototypeOf(frame.source) as object | null)
          const copy = (proto === null ? Object.create(null) : {}) as Record<string, unknown>
          for (let i = 0; i < upto; i += 1) {
            const prevKey = frame.keys[i]!
            copy[prevKey] = frame.source[prevKey]
          }
          frame.out = copy
        }
        return frame.out
      }

      const firstFrame = makeFrame(rootObj, 0)
      if (firstFrame === null) {
        return {
          ok: false,
          value: REDACTION_FAILURE_TEXT,
          redacted: true,
          hadFailure: true,
          errorCode: firstErrorCode ?? 'REDACTION_NODE_BUDGET_EXCEEDED',
        }
      }
      activeAncestors.add(rootObj)
      const stack: Frame[] = [firstFrame]

      function applyToParent(
        parent: Frame,
        finished: unknown,
        childRedacted: boolean,
        childFailed: boolean,
        childErrorCode: string | undefined,
        childHitDepth: boolean,
        childHitCycle: boolean,
        childHeight: number,
      ): void {
        if (childRedacted) parent.subRedacted = true
        if (childFailed) {
          parent.subFailed = true
          if (parent.subErrorCode === undefined) parent.subErrorCode = childErrorCode
        }
        if (childHitDepth) parent.hitDepth = true
        if (childHitCycle) parent.hitCycle = true
        if (childHeight + 1 > parent.maxChildHeight) parent.maxChildHeight = childHeight + 1

        if (parent.kind === 'array') {
          if (!Object.is(finished, parent.pendingOrig)) {
            const out = ensureArrayOut(parent, parent.pendingIdx)
            out[parent.pendingIdx] = finished
            parent.changed = true
          } else if (parent.out !== null) {
            parent.out[parent.pendingIdx] = finished
          }
        } else if (parent.kind === 'object') {
          if (!Object.is(finished, parent.pendingOrig)) {
            const out = ensureObjectOut(parent, parent.index - 1)
            out[parent.pendingKey] = finished
            parent.changed = true
          } else if (parent.out !== null) {
            parent.out[parent.pendingKey] = finished
          }
        } else if (parent.kind === 'error') {
          parent.out[parent.pendingKey] = finished
        } else if (parent.kind === 'set') {
          parent.out.add(finished)
        } else {
          if (parent.stage === 'key') {
            parent.currentKey = finished
            parent.stage = 'value'
          } else {
            parent.out.set(parent.currentKey, finished)
            parent.stage = 'key'
            parent.index += 1
          }
        }
      }

      type ResolveChildOutcome =
        | { readonly pushed: true }
        | {
          readonly pushed: false
          readonly value: unknown
          readonly redacted: boolean
          readonly failed: boolean
          readonly errorCode?: string
          readonly hitDepth: boolean
          readonly hitCycle: boolean
          readonly height: number
        }

      function resolveChild(child: unknown, childDepth: number): ResolveChildOutcome {
        const leaf = tryLeaf(child, childDepth)
        if (leaf.done) {
          return {
            pushed: false,
            value: leaf.value,
            redacted: leaf.redacted,
            failed: leaf.failed,
            ...leaf.errorCode !== undefined ? { errorCode: leaf.errorCode } : {},
            hitDepth: leaf.hitDepth,
            hitCycle: leaf.hitCycle,
            height: 0,
          }
        }
        const obj = child as object
        if (activeAncestors.has(obj)) {
          return {
            pushed: false,
            value: '[CIRCULAR]',
            redacted: false,
            failed: false,
            hitDepth: false,
            hitCycle: true,
            height: 0,
          }
        }
        const cached = memo.get(obj)
        if (cached !== undefined && childDepth + cached.height <= maxDepth) {
          if (cached.redacted) totalRedacted = true
          if (cached.failed) markFailure(cached.errorCode ?? 'REDACTION_ENGINE_FAILURE')
          return {
            pushed: false,
            value: cached.value,
            redacted: cached.redacted,
            failed: cached.failed,
            ...cached.errorCode !== undefined ? { errorCode: cached.errorCode } : {},
            hitDepth: false,
            hitCycle: false,
            height: cached.height,
          }
        }
        const nextFrame = makeFrame(obj, childDepth)
        if (nextFrame === null) {
          return {
            pushed: false,
            value: REDACTION_FAILURE_TEXT,
            redacted: true,
            failed: true,
            errorCode: 'REDACTION_NODE_BUDGET_EXCEEDED',
            hitDepth: false,
            hitCycle: false,
            height: 0,
          }
        }
        activeAncestors.add(obj)
        stack.push(nextFrame)
        return { pushed: true }
      }

      while (stack.length > 0) {
        const frame = stack[stack.length - 1]!

        let done = false
        if (frame.kind === 'array') done = frame.index >= frame.len
        else if (frame.kind === 'object') done = frame.index >= frame.keys.length
        else if (frame.kind === 'error') done = frame.index >= frame.pairs.length
        else if (frame.kind === 'set') done = frame.index >= frame.items.length
        else done = frame.index >= frame.entries.length

        if (done) {
          stack.pop()
          activeAncestors.delete(frame.source)
          const finished: unknown = (frame.kind === 'array' || frame.kind === 'object')
            ? (frame.changed && frame.out !== null ? frame.out : frame.source)
            : frame.out
          if (!frame.hitDepth && !frame.hitCycle) {
            memo.set(frame.source, {
              value: finished,
              redacted: frame.subRedacted,
              failed: frame.subFailed,
              ...frame.subErrorCode !== undefined ? { errorCode: frame.subErrorCode } : {},
              height: frame.maxChildHeight,
            })
          }
          if (stack.length === 0) {
            const ok = !totalFailed
            return firstErrorCode !== undefined
              ? { ok, value: finished, redacted: totalRedacted, hadFailure: totalFailed, errorCode: firstErrorCode }
              : { ok, value: finished, redacted: totalRedacted, hadFailure: totalFailed }
          }
          applyToParent(
            stack[stack.length - 1]!,
            finished,
            frame.subRedacted,
            frame.subFailed,
            frame.subErrorCode,
            frame.hitDepth,
            frame.hitCycle,
            frame.maxChildHeight,
          )
          continue
        }

        if (frame.kind === 'array') {
          const slotIdx = frame.index
          frame.index += 1
          const child = frame.source[slotIdx]
          frame.pendingIdx = slotIdx
          frame.pendingOrig = child
          const resolved = resolveChild(child, frame.depth + 1)
          if (!resolved.pushed) {
            applyToParent(frame, resolved.value, resolved.redacted, resolved.failed, resolved.errorCode, resolved.hitDepth, resolved.hitCycle, resolved.height)
          }
          continue
        }

        if (frame.kind === 'set') {
          const item = frame.items[frame.index]
          frame.index += 1
          const resolved = resolveChild(item, frame.depth + 1)
          if (!resolved.pushed) {
            applyToParent(frame, resolved.value, resolved.redacted, resolved.failed, resolved.errorCode, resolved.hitDepth, resolved.hitCycle, resolved.height)
          }
          continue
        }

        if (frame.kind === 'map') {
          const [rawK, rawV] = frame.entries[frame.index]!
          if (frame.stage === 'key') {
            const resolved = resolveChild(rawK, frame.depth + 1)
            if (!resolved.pushed) {
              applyToParent(frame, resolved.value, resolved.redacted, resolved.failed, resolved.errorCode, resolved.hitDepth, resolved.hitCycle, resolved.height)
            }
          } else {
            const keyIsSensitive = redactKeyValues
              && typeof rawK === 'string'
              && SECRET_KEY_NAME_RE.test(rawK)
            if (
              keyIsSensitive
              && ((typeof rawV === 'string' && rawV.length > 0 && !ALREADY_REDACTED_RE.test(rawV))
                || (isBufferOrUint8Array(rawV) && rawV.byteLength > 0))
            ) {
              totalRedacted = true
              applyToParent(frame, rep, true, false, undefined, false, false, 0)
            } else {
              const resolved = resolveChild(rawV, frame.depth + 1)
              if (!resolved.pushed) {
                applyToParent(frame, resolved.value, resolved.redacted, resolved.failed, resolved.errorCode, resolved.hitDepth, resolved.hitCycle, resolved.height)
              }
            }
          }
          continue
        }

        if (frame.kind === 'error') {
          const [key, rawVal, getterFailed] = frame.pairs[frame.index]!
          frame.index += 1
          frame.pendingKey = key
          if (getterFailed) {
            markFailure('REDACTION_ENGINE_FAILURE')
            applyToParent(frame, REDACTION_FAILURE_TEXT, true, true, 'REDACTION_ENGINE_FAILURE', false, false, 0)
            continue
          }
          if (
            redactKeyValues
            && SECRET_KEY_NAME_RE.test(key)
            && ((typeof rawVal === 'string' && rawVal.length > 0 && !ALREADY_REDACTED_RE.test(rawVal))
              || (isBufferOrUint8Array(rawVal) && rawVal.byteLength > 0))
          ) {
            totalRedacted = true
            applyToParent(frame, rep, true, false, undefined, false, false, 0)
            continue
          }
          const resolved = resolveChild(rawVal, frame.depth + 1)
          if (!resolved.pushed) {
            applyToParent(frame, resolved.value, resolved.redacted, resolved.failed, resolved.errorCode, resolved.hitDepth, resolved.hitCycle, resolved.height)
          }
          continue
        }

        const slotIdx = frame.index
        frame.index += 1
        const key = frame.keys[slotIdx]!
        let child: unknown
        try {
          child = frame.source[key]
        } catch {
          markFailure('REDACTION_ENGINE_FAILURE')
          const out = ensureObjectOut(frame, slotIdx)
          out[key] = REDACTION_FAILURE_TEXT
          frame.changed = true
          frame.subRedacted = true
          frame.subFailed = true
          frame.subErrorCode ??= 'REDACTION_ENGINE_FAILURE'
          continue
        }

        if (
          redactKeyValues
          && SECRET_KEY_NAME_RE.test(key)
          && ((typeof child === 'string' && child.length > 0 && !ALREADY_REDACTED_RE.test(child))
            || (isBufferOrUint8Array(child) && child.byteLength > 0))
        ) {
          totalRedacted = true
          const out = ensureObjectOut(frame, slotIdx)
          out[key] = rep
          frame.changed = true
          frame.subRedacted = true
          continue
        }

        frame.pendingKey = key
        frame.pendingOrig = child
        const resolved = resolveChild(child, frame.depth + 1)
        if (!resolved.pushed) {
          applyToParent(frame, resolved.value, resolved.redacted, resolved.failed, resolved.errorCode, resolved.hitDepth, resolved.hitCycle, resolved.height)
        }
      }

      const ok = !totalFailed
      return firstErrorCode !== undefined
        ? { ok, value, redacted: totalRedacted, hadFailure: totalFailed, errorCode: firstErrorCode }
        : { ok, value, redacted: totalRedacted, hadFailure: totalFailed }
    } catch {
      return {
        ok: false,
        value: REDACTION_FAILURE_TEXT,
        redacted: true,
        hadFailure: true,
        errorCode: 'REDACTION_ENGINE_FAILURE',
      }
    }
  }

  function redactValue(value: unknown, options: RedactValueOptions = {}): unknown {
    return redactValueWithStatus(value, options).value
  }

  return Object.freeze({
    pool,
    registerSecret: pool.register,
    unregisterSecret: pool.unregister,
    clearSecrets: pool.clear,
    redactText,
    redactValue,
    redactValueWithStatus,
    containsSecret,
    createStreamRedactor,
  })
}

export const defaultSecretRedactor: SecretRedactor = createSecretRedactor()
export const registerActiveSecret = defaultSecretRedactor.registerSecret
export const unregisterActiveSecret = defaultSecretRedactor.unregisterSecret
export const redactText = defaultSecretRedactor.redactText
export const redactValue = defaultSecretRedactor.redactValue
export const redactValueWithStatus = defaultSecretRedactor.redactValueWithStatus
export const containsSecret = defaultSecretRedactor.containsSecret
export const createStreamRedactor = defaultSecretRedactor.createStreamRedactor
