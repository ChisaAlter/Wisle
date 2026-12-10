/**
 * Canonical in-kernel secret redaction engine for `@deepseek-ai/dsh-tools` and
 * Harness core publication boundaries (`SafeOutput.publish`).
 *
 * Isomorphic with desktop `vendor/dsh-shared/lib/secret-redactor.mjs` without
 * importing desktop shell paths (`src/` or `vendor/dsh-shared/`):
 * - Default profile `'tool-output'` applies active secret pool + high-confidence
 *   token/PEM patterns + protocol-prefixed credential URLs (`https://user:pass@host`)
 *   without corrupting benign code, UUIDs, or 40-char Git commit SHAs.
 * - `'memory'` / `'audit'` profiles additionally apply broad `key=value`, bare
 *   `user:pass@host`, and sensitive object key redaction.
 * - Stateful stream redactor suppresses multi-chunk PEM private keys across
 *   arbitrary chunk boundaries.
 * - Fails closed: any internal engine error emits {@link REDACTION_FAILURE_TEXT},
 *   NEVER raw plaintext.
 *
 * @module @deepseek-ai/dsh-tools/redaction
 */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { ToolExecutionResult } from './contracts.ts'

export const REDACTED_MARKER = '[REDACTED]'
export const REDACTION_FAILURE_TEXT = '[REDACTION_ERROR: output withheld for safety]'
export const MIN_ACTIVE_SECRET_LENGTH = 8
export const REDACTION_PROFILES = Object.freeze(['tool-output', 'memory', 'audit'] as const)
export const DEFAULT_REDACTION_PROFILE: RedactionProfile = 'tool-output'

export type RedactionProfile = 'tool-output' | 'memory' | 'audit'
export type SafeOutputAudience = 'tool-output' | 'spill' | 'session-log' | 'ptc-program' | 'audit' | 'memory'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const GIT_SHA40_RE = /^[0-9a-f]{40}$/i
const ALREADY_REDACTED_RE = /^\[(?:redacted|redacted-secret|redacted-credential)\]$/i
const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/
const PEM_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY-----/
const PEM_END_CARRY_CHARS = 80

export const SECRET_KEY_NAME_RE = /(?:secret|token|password|passwd|apikey|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|webhook[_-]?secret|account[_-]?key|authorization|cookie|private[_-]?key|credential)/i

const SECRET_ASSIGNMENT_KEY =
  '(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|webhook[_-]?secret|account[_-]?key|private[_-]?key|secret|token|password|passwd|cookie)'

export const SECRET_TOKEN_PATTERNS: readonly RegExp[] = Object.freeze([
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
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
  /((?:https?|wss?|ftp|postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?):\/\/)([^:@/\s]+):([^@/\s]+)@/gi,
  /\b([A-Za-z][A-Za-z0-9._%+-]*):([^\s@/:]{4,})@(?=[A-Za-z0-9.-]+)/g,
])

export const SECRET_ASSIGNMENT_PATTERN = new RegExp(
  `((?:["']?\\b${SECRET_ASSIGNMENT_KEY}\\b["']?)\\s*[:=]\\s*['"]?)(\\[(?:REDACTED|redacted|redacted-secret|redacted-credential)\\]|[^\\s'",;&\\}\\]]{6,})(['"]?)`,
  'gi',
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
}

export interface SecretPool {
  register(idOrSecret: string, maybeSecret?: string): string | null
  unregister(id: string): boolean
  has(id: string): boolean
  clear(): void
  size(): number
  snapshotVariants(): readonly string[]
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
  containsSecret(raw: unknown, options?: RedactTextOptions): boolean
  createStreamRedactor(options?: { lookbehindChars?: number; profile?: RedactionProfile; marker?: string }): StreamRedactor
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
    // Ignore lone surrogates; keep literal and base64 variants.
  }
  const buf = Buffer.from(secret, 'utf8')
  const b64 = buf.toString('base64')
  if (b64.length >= MIN_ACTIVE_SECRET_LENGTH) variants.add(b64)
  const b64NoPad = b64.replace(/=+$/, '')
  if (b64NoPad.length >= MIN_ACTIVE_SECRET_LENGTH) variants.add(b64NoPad)
  const b64Url = buf.toString('base64url')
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
  text = text.replace(bareUrlRe, (full: string, _user: string, pass: string) => {
    if (ALREADY_REDACTED_RE.test(pass)) return full
    hits += 1
    return `${rep}@`
  })
  SECRET_ASSIGNMENT_PATTERN.lastIndex = 0
  text = text.replace(SECRET_ASSIGNMENT_PATTERN, (full: string, prefix: string, val: string, suffix: string) => {
    if (ALREADY_REDACTED_RE.test(val)) return full
    hits += 1
    return `${prefix}${rep}${suffix}`
  })
  return { text, hits }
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

  function redactText(raw: unknown, options: RedactTextOptions = {}): RedactTextResult {
    try {
      const profile = resolveProfile(options.profile, defaultProfile)
      const rep = typeof options.marker === 'string' && options.marker ? options.marker : marker
      let text = String(raw ?? '')
      if (text.length === 0) {
        return { ok: true, text: '', redacted: false, matchCount: 0 }
      }

      let matchCount = 0
      const activeVariants = options.extraSecrets && options.extraSecrets.length > 0
        ? [...new Set([
          ...pool.snapshotVariants(),
          ...options.extraSecrets.flatMap(s => deriveSecretVariants(s)),
        ])].sort((a, b) => b.length - a.length)
        : pool.snapshotVariants()

      for (const variant of activeVariants) {
        if (!variant || !text.includes(variant)) continue
        const parts = text.split(variant)
        matchCount += parts.length - 1
        text = parts.join(rep)
      }

      const protoUrlRe = CREDENTIAL_URL_PATTERNS[0]!
      protoUrlRe.lastIndex = 0
      text = text.replace(protoUrlRe, (_m: string, proto: string) => {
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

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

  function redactValue(value: unknown, options: RedactValueOptions = {}): unknown {
    let profile: RedactionProfile
    try {
      profile = resolveProfile(options.profile, defaultProfile)
    } catch {
      return REDACTION_FAILURE_TEXT
    }
    const redactKeyValues = profile === 'memory' || profile === 'audit'
    const rep = typeof options.marker === 'string' && options.marker ? options.marker : marker
    const maxDepth = options.maxDepth ?? Number.POSITIVE_INFINITY
    const maxArrayLength = options.maxArrayLength ?? Number.POSITIVE_INFINITY
    const maxStringLength = options.maxStringLength ?? 0

    if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') {
      return value
    }
    if (typeof value === 'string') {
      const res = redactText(value, options)
      return maxStringLength > 0 ? res.text.slice(0, maxStringLength) : res.text
    }
    if (typeof value !== 'object') return REDACTION_FAILURE_TEXT
    if (!Array.isArray(value) && !isPlainObject(value)) {
      // Preserve non-plain class instances (e.g. PtcImage, Buffer, Date, Uint8Array).
      return value
    }
    if (0 > maxDepth) return '[TRUNCATED]'

    interface ArrayFrame {
      readonly kind: 'array'
      readonly source: unknown[]
      readonly depth: number
      readonly len: number
      index: number
      out: unknown[] | null
      changed: boolean
      pendingIdx: number
      pendingOrig: unknown
    }
    interface ObjectFrame {
      readonly kind: 'object'
      readonly source: Record<string, unknown>
      readonly depth: number
      readonly keys: string[]
      index: number
      out: Record<string, unknown> | null
      changed: boolean
      pendingKey: string
      pendingOrig: unknown
    }
    type Frame = ArrayFrame | ObjectFrame

    const ensureArrayOut = (frame: ArrayFrame, upto: number): unknown[] => {
      if (frame.out === null) {
        const copy = new Array<unknown>(frame.len)
        for (let i = 0; i < upto; i += 1) copy[i] = frame.source[i]
        frame.out = copy
      }
      return frame.out
    }

    const ensureObjectOut = (frame: ObjectFrame, upto: number): Record<string, unknown> => {
      if (frame.out === null) {
        const proto = Object.getPrototypeOf(frame.source) as object | null
        const copy = (proto === null ? Object.create(null) : {}) as Record<string, unknown>
        for (let i = 0; i < upto; i += 1) {
          const prevKey = frame.keys[i]!
          copy[prevKey] = frame.source[prevKey]
        }
        frame.out = copy
      }
      return frame.out
    }

    const makeFrame = (container: object, depth: number): Frame => {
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
        }
      }
      return {
        kind: 'object',
        source: container as Record<string, unknown>,
        depth,
        keys: Object.keys(container),
        index: 0,
        out: null,
        changed: false,
        pendingKey: '',
        pendingOrig: undefined,
      }
    }

    try {
      const activeAncestors = new Set<object>([value])
      const stack: Frame[] = [makeFrame(value, 0)]

      while (stack.length > 0) {
        const frame = stack[stack.length - 1]!
        const limit = frame.kind === 'array' ? frame.len : frame.keys.length

        if (frame.index >= limit) {
          stack.pop()
          activeAncestors.delete(frame.source)
          const finished: unknown = frame.changed && frame.out !== null ? frame.out : frame.source
          if (stack.length === 0) return finished
          const parent = stack[stack.length - 1]!
          if (parent.kind === 'array') {
            if (!Object.is(finished, parent.pendingOrig)) {
              const out = ensureArrayOut(parent, parent.pendingIdx)
              out[parent.pendingIdx] = finished
              parent.changed = true
            } else if (parent.out !== null) {
              parent.out[parent.pendingIdx] = finished
            }
          } else {
            if (!Object.is(finished, parent.pendingOrig)) {
              const out = ensureObjectOut(parent, parent.index - 1)
              out[parent.pendingKey] = finished
              parent.changed = true
            } else if (parent.out !== null) {
              parent.out[parent.pendingKey] = finished
            }
          }
          continue
        }

        const slotIdx = frame.index
        frame.index += 1

        let child: unknown
        let key = ''
        if (frame.kind === 'array') {
          child = frame.source[slotIdx]
        } else {
          key = frame.keys[slotIdx]!
          try {
            child = frame.source[key]
          } catch {
            const out = ensureObjectOut(frame, slotIdx)
            out[key] = REDACTION_FAILURE_TEXT
            frame.changed = true
            continue
          }
          if (
            redactKeyValues
            && SECRET_KEY_NAME_RE.test(key)
            && typeof child === 'string'
            && child.length > 0
            && !ALREADY_REDACTED_RE.test(child)
          ) {
            const out = ensureObjectOut(frame, slotIdx)
            out[key] = rep
            frame.changed = true
            continue
          }
        }

        let nextVal: unknown = child
        let descend = false
        if (child === null || child === undefined || typeof child === 'number' || typeof child === 'boolean') {
          nextVal = child
        } else if (typeof child === 'string') {
          const res = redactText(child, options)
          nextVal = maxStringLength > 0 ? res.text.slice(0, maxStringLength) : res.text
        } else if (typeof child !== 'object') {
          nextVal = REDACTION_FAILURE_TEXT
        } else if (!Array.isArray(child) && !isPlainObject(child)) {
          // Preserve class instances (PtcImage, Buffer, Date, Uint8Array, etc.) unchanged.
          nextVal = child
        } else if (activeAncestors.has(child)) {
          nextVal = '[CIRCULAR]'
        } else if (frame.depth + 1 > maxDepth) {
          nextVal = '[TRUNCATED]'
        } else {
          descend = true
        }

        if (descend) {
          if (frame.kind === 'array') {
            frame.pendingIdx = slotIdx
            frame.pendingOrig = child
          } else {
            frame.pendingKey = key
            frame.pendingOrig = child
          }
          activeAncestors.add(child as object)
          stack.push(makeFrame(child as object, frame.depth + 1))
          continue
        }

        if (!Object.is(nextVal, child)) {
          if (frame.kind === 'array') {
            const out = ensureArrayOut(frame, slotIdx)
            out[slotIdx] = nextVal
          } else {
            const out = ensureObjectOut(frame, slotIdx)
            out[key] = nextVal
          }
          frame.changed = true
        } else if (frame.out !== null) {
          if (frame.kind === 'array') {
            frame.out[slotIdx] = nextVal
          } else {
            frame.out[key] = nextVal
          }
        }
      }

      return value
    } catch {
      return REDACTION_FAILURE_TEXT
    }
  }

  function createStreamRedactor(streamOptions: {
    lookbehindChars?: number
    profile?: RedactionProfile
    marker?: string
  } = {}): StreamRedactor {
    const streamProfile = resolveProfile(streamOptions.profile, defaultProfile)
    const rep = typeof streamOptions.marker === 'string' && streamOptions.marker ? streamOptions.marker : marker
    const minLookbehind = Math.max(80, streamOptions.lookbehindChars ?? 256)
    let buffer = ''
    let inPemBlock = false
    let pemEndCarry = ''

    function currentOverlap(): number {
      const variants = pool.snapshotVariants()
      const maxVariant = variants.length > 0 ? variants[0]!.length : 0
      return Math.max(minLookbehind, maxVariant + 16)
    }

    function push(chunk: string): { readonly ok: boolean; readonly text: string; readonly redacted: boolean } {
      let pending = String(chunk ?? '')
      let emitted = ''
      let redacted = false

      while (pending.length > 0) {
        if (inPemBlock) {
          const searchBuf = pemEndCarry + pending
          const endMatch = PEM_END_RE.exec(searchBuf)
          redacted = true
          if (!endMatch) {
            pemEndCarry = searchBuf.slice(-PEM_END_CARRY_CHARS)
            return { ok: true, text: emitted, redacted: true }
          }
          inPemBlock = false
          pemEndCarry = ''
          pending = searchBuf.slice(endMatch.index + endMatch[0].length)
          continue
        }

        const combined = buffer + pending
        buffer = ''
        pending = ''

        const beginMatch = PEM_BEGIN_RE.exec(combined)
        if (beginMatch) {
          const before = combined.slice(0, beginMatch.index)
          if (before.length > 0) {
            const resBefore = redactText(before, { profile: streamProfile, marker: rep })
            if (!resBefore.ok) {
              inPemBlock = false
              pemEndCarry = ''
              return { ok: false, text: resBefore.text, redacted: true }
            }
            emitted += resBefore.text
          }
          emitted += rep
          redacted = true
          inPemBlock = true
          pemEndCarry = ''
          pending = combined.slice(beginMatch.index + beginMatch[0].length)
          continue
        }

        const overlap = currentOverlap()
        if (combined.length <= overlap) {
          buffer = combined
          return { ok: true, text: emitted, redacted }
        }
        const res = redactText(combined, { profile: streamProfile, marker: rep })
        if (!res.ok) {
          return { ok: false, text: res.text, redacted: true }
        }
        if (res.redacted) redacted = true
        const safeCut = Math.max(0, res.text.length - overlap)
        emitted += res.text.slice(0, safeCut)
        buffer = res.text.slice(safeCut)
      }

      return { ok: true, text: emitted, redacted }
    }

    function flush(): { readonly ok: boolean; readonly text: string; readonly redacted: boolean } {
      if (inPemBlock) {
        inPemBlock = false
        pemEndCarry = ''
        return { ok: true, text: '', redacted: true }
      }
      if (!buffer) return { ok: true, text: '', redacted: false }
      const tail = buffer
      buffer = ''
      const res = redactText(tail, { profile: streamProfile, marker: rep })
      return { ok: res.ok, text: res.text, redacted: res.redacted }
    }

    return Object.freeze({ push, flush })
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
  })
}

export const defaultSecretRedactor: SecretRedactor = createSecretRedactor()
export const registerActiveSecret = defaultSecretRedactor.registerSecret
export const unregisterActiveSecret = defaultSecretRedactor.unregisterSecret
export const redactText = defaultSecretRedactor.redactText
export const redactValue = defaultSecretRedactor.redactValue
export const containsSecret = defaultSecretRedactor.containsSecret

function profileForAudience(audience: SafeOutputAudience): RedactionProfile {
  if (audience === 'audit') return 'audit'
  if (audience === 'memory') return 'memory'
  return 'tool-output'
}

/**
 * Redact every text block in a ContentBlock array; fails closed on engine error
 * without ever leaking original content.
 */
export function redactContentBlocks(
  blocks: readonly ContentBlock[],
  redactor: SecretRedactor = defaultSecretRedactor,
  options: RedactTextOptions = {},
): ContentBlock[] {
  try {
    let changed = false
    const out = blocks.map((block): ContentBlock => {
      if (block.type !== 'text') return block
      const res = redactor.redactText(block.text, options)
      if (!res.ok) {
        changed = true
        return { type: 'text', text: REDACTION_FAILURE_TEXT }
      }
      if (res.redacted) {
        changed = true
        return { ...block, text: res.text }
      }
      return block
    })
    return changed ? out : [...blocks]
  } catch {
    return [{ type: 'text', text: REDACTION_FAILURE_TEXT }]
  }
}

function redactAdditionalContexts(
  contexts: readonly UserMessage[] | undefined,
  redactor: SecretRedactor,
  options: RedactTextOptions,
): UserMessage[] | undefined {
  if (contexts === undefined || contexts.length === 0) return contexts as UserMessage[] | undefined
  return contexts.map(msg => ({
    ...msg,
    content: redactContentBlocks(msg.content, redactor, options),
  }))
}

/**
 * Redact all publication surfaces of a {@link ToolExecutionResult}: `content`,
 * `value`, `meta`, `error.message`, `error.info.reason`, and `additionalContexts`.
 * Fails closed to a deterministic error envelope if redaction throws.
 */
export function redactToolResult(
  result: ToolExecutionResult,
  redactor: SecretRedactor = defaultSecretRedactor,
  options: RedactTextOptions = {},
): ToolExecutionResult {
  try {
    const content = redactContentBlocks(result.content, redactor, options)
    const meta = result.meta === undefined
      ? undefined
      : redactor.redactValue(result.meta, options) as JsonValue
    const additionalContexts = redactAdditionalContexts(result.additionalContexts, redactor, options)
    if (result.isError) {
      const msgRes = redactor.redactText(result.error.message, options)
      let safeInfo = result.error.info
      if (safeInfo !== undefined && typeof safeInfo.reason === 'string') {
        const reasonRes = redactor.redactText(safeInfo.reason, options)
        safeInfo = {
          ...safeInfo,
          reason: reasonRes.ok ? reasonRes.text : REDACTION_FAILURE_TEXT,
        }
      }
      return {
        isError: true,
        content,
        error: {
          message: msgRes.ok ? msgRes.text : REDACTION_FAILURE_TEXT,
          ...safeInfo === undefined ? {} : { info: safeInfo },
        },
        ...meta !== undefined ? { meta } : {},
        ...additionalContexts !== undefined ? { additionalContexts } : {},
      }
    }
    const value = redactor.redactValue(result.value, options) as JsonValue
    return {
      isError: false,
      value,
      content,
      ...meta !== undefined ? { meta } : {},
      ...additionalContexts !== undefined ? { additionalContexts } : {},
      ...result.concludesTurn ? { concludesTurn: true as const } : {},
    }
  } catch {
    return {
      isError: true,
      content: [{ type: 'text', text: REDACTION_FAILURE_TEXT }],
      error: {
        message: REDACTION_FAILURE_TEXT,
        info: { name: 'RedactionError', code: 'REDACTION_ENGINE_FAILURE' },
      },
    }
  }
}

/**
 * Canonical `SafeOutput.publish(audience, candidate)` entrypoint for Harness core.
 * Fails closed (`ok: false`, deterministic safe failure envelope) on any error.
 */
export function safeOutputPublish<T>(
  audience: SafeOutputAudience,
  candidate: T,
  redactor: SecretRedactor = defaultSecretRedactor,
  options: RedactValueOptions = {},
): { readonly ok: true; readonly value: T } | { readonly ok: false; readonly failureText: string; readonly errorCode: string } {
  const effectiveProfile = options.profile ?? profileForAudience(audience)
  const opts: RedactValueOptions = { ...options, profile: effectiveProfile }
  try {
    if (typeof candidate === 'string') {
      const res = redactor.redactText(candidate, opts)
      if (!res.ok) return { ok: false, failureText: REDACTION_FAILURE_TEXT, errorCode: res.errorCode }
      return { ok: true, value: res.text as unknown as T }
    }
    const sanitized = redactor.redactValue(candidate, opts)
    if (sanitized === REDACTION_FAILURE_TEXT && typeof candidate === 'object' && candidate !== null) {
      return { ok: false, failureText: REDACTION_FAILURE_TEXT, errorCode: 'REDACTION_ENGINE_FAILURE' }
    }
    return { ok: true, value: sanitized as T }
  } catch {
    return { ok: false, failureText: REDACTION_FAILURE_TEXT, errorCode: 'REDACTION_ENGINE_FAILURE' }
  }
}
