/**
 * Canonical in-kernel secret redaction facade for `@deepseek-ai/dsh-tools` and
 * Harness core publication boundaries (`SafeOutput.publish`).
 *
 * Re-exports the zero-dependency redaction kernel from `@deepseek-ai/dsh-session`
 * and adds tool-level publication helpers (`redactContentBlocks`,
 * `redactContentBlocksWithStatus`, `redactToolResult`, `safeOutputPublish`)
 * with nested partial-failure status propagation and strict fail-closed envelopes.
 *
 * @module @deepseek-ai/dsh-tools/redaction
 */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type {
  RedactionProfile,
  RedactTextOptions,
  RedactValueOptions,
  SecretRedactor,
  UserMessage,
} from '@deepseek-ai/dsh-session'
import {
  CREDENTIAL_URL_PATTERNS,
  DEFAULT_REDACTION_PROFILE,
  MIN_ACTIVE_SECRET_LENGTH,
  REDACTED_MARKER,
  REDACTION_FAILURE_TEXT,
  REDACTION_PROFILES,
  SECRET_ASSIGNMENT_PATTERN,
  SECRET_KEY_NAME_RE,
  SECRET_TOKEN_PATTERNS,
  containsSecret,
  createSecretPool,
  createSecretRedactor,
  createStreamRedactor,
  defaultSecretRedactor,
  deriveSecretVariants,
  isBenignIdentifier,
  redactText,
  redactValue,
  redactValueWithStatus,
  registerActiveSecret,
  unregisterActiveSecret,
} from '@deepseek-ai/dsh-session'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { ToolErrorInfo, ToolExecutionResult } from './contracts.ts'

export {
  CREDENTIAL_URL_PATTERNS,
  DEFAULT_REDACTION_PROFILE,
  MIN_ACTIVE_SECRET_LENGTH,
  REDACTED_MARKER,
  REDACTION_FAILURE_TEXT,
  REDACTION_PROFILES,
  SECRET_ASSIGNMENT_PATTERN,
  SECRET_KEY_NAME_RE,
  SECRET_TOKEN_PATTERNS,
  containsSecret,
  createSecretPool,
  createSecretRedactor,
  createStreamRedactor,
  defaultSecretRedactor,
  deriveSecretVariants,
  isBenignIdentifier,
  redactText,
  redactValue,
  redactValueWithStatus,
  registerActiveSecret,
  unregisterActiveSecret,
}

export type {
  RedactionProfile,
  RedactTextOptions,
  RedactTextResult,
  RedactValueOptions,
  RedactValueResult,
  SecretPool,
  SecretRedactor,
  StreamRedactor,
  StreamRedactorOptions,
} from '@deepseek-ai/dsh-session'

export type SafeOutputAudience = 'tool-output' | 'spill' | 'session-log' | 'ptc-program' | 'audit' | 'memory'

export interface RedactContentBlocksResult {
  readonly ok: boolean
  readonly blocks: ContentBlock[]
  readonly redacted: boolean
  readonly hadFailure: boolean
  readonly errorCode?: string
}

function profileForAudience(audience: SafeOutputAudience): RedactionProfile {
  if (audience === 'audit') return 'audit'
  if (audience === 'memory') return 'memory'
  return 'tool-output'
}

/**
 * Redact every text block in a ContentBlock array while propagating explicit
 * failure status (`ok`, `hadFailure`, `errorCode`) instead of relying on
 * sentinel text string equality.
 */
export function redactContentBlocksWithStatus(
  blocks: readonly ContentBlock[],
  redactor: SecretRedactor = defaultSecretRedactor,
  options: RedactTextOptions = {},
): RedactContentBlocksResult {
  try {
    let changed = false
    let redacted = false
    let hadFailure = false
    let errorCode: string | undefined
    const out = blocks.map((block): ContentBlock => {
      if (block.type !== 'text') return block
      const res = redactor.redactText(block.text, options)
      if (!res.ok) {
        changed = true
        redacted = true
        hadFailure = true
        errorCode ??= res.errorCode
        return { type: 'text', text: REDACTION_FAILURE_TEXT }
      }
      if (res.redacted) {
        changed = true
        redacted = true
        return { ...block, text: res.text }
      }
      return block
    })
    return {
      ok: !hadFailure,
      blocks: changed ? out : [...blocks],
      redacted,
      hadFailure,
      ...errorCode !== undefined ? { errorCode } : {},
    }
  } catch {
    return {
      ok: false,
      blocks: [{ type: 'text', text: REDACTION_FAILURE_TEXT }],
      redacted: true,
      hadFailure: true,
      errorCode: 'REDACTION_ENGINE_FAILURE',
    }
  }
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
  return redactContentBlocksWithStatus(blocks, redactor, options).blocks
}

function redactAdditionalContextsWithStatus(
  contexts: readonly UserMessage[] | undefined,
  redactor: SecretRedactor,
  options: RedactTextOptions,
): { readonly ok: boolean; readonly contexts: UserMessage[] | undefined; readonly errorCode?: string } {
  if (contexts === undefined || contexts.length === 0) {
    return { ok: true, contexts: contexts as UserMessage[] | undefined }
  }
  let ok = true
  let errorCode: string | undefined
  const out: UserMessage[] = []
  for (const msg of contexts) {
    const res = redactContentBlocksWithStatus(msg.content, redactor, options)
    if (!res.ok) {
      ok = false
      errorCode ??= res.errorCode
    }
    out.push({ ...msg, content: res.blocks })
  }
  return {
    ok,
    contexts: out,
    ...errorCode !== undefined ? { errorCode } : {},
  }
}

function failClosedToolResult(includeReason: boolean): ToolExecutionResult {
  return {
    isError: true,
    content: [{ type: 'text', text: REDACTION_FAILURE_TEXT }],
    error: {
      message: REDACTION_FAILURE_TEXT,
      info: {
        name: 'RedactionError',
        code: 'REDACTION_ENGINE_FAILURE',
        ...includeReason ? { reason: REDACTION_FAILURE_TEXT } : {},
      },
    },
  }
}

/**
 * Redact all publication surfaces of a {@link ToolExecutionResult}: `content`,
 * `value`, `meta`, `error.message`, complete `error.info`, and `additionalContexts`.
 * Fails closed to a deterministic error envelope if ANY nested surface fails redaction.
 */
export function redactToolResult(
  result: ToolExecutionResult,
  redactor: SecretRedactor = defaultSecretRedactor,
  options: RedactTextOptions = {},
): ToolExecutionResult {
  const hadReason = result.isError && result.error.info?.reason !== undefined
  try {
    const contentRes = redactContentBlocksWithStatus(result.content, redactor, options)
    if (!contentRes.ok) return failClosedToolResult(hadReason)

    let meta: JsonValue | undefined
    if (result.meta !== undefined) {
      const metaRes = redactor.redactValueWithStatus(result.meta, options)
      if (!metaRes.ok || metaRes.hadFailure) return failClosedToolResult(hadReason)
      meta = metaRes.value as JsonValue
    }

    const ctxRes = redactAdditionalContextsWithStatus(result.additionalContexts, redactor, options)
    if (!ctxRes.ok) return failClosedToolResult(hadReason)

    if (result.isError) {
      const msgRes = redactor.redactText(result.error.message, options)
      if (!msgRes.ok) return failClosedToolResult(hadReason)

      let safeInfo: ToolErrorInfo | undefined
      if (result.error.info !== undefined) {
        const infoRes = redactor.redactValueWithStatus(result.error.info, options)
        if (!infoRes.ok || infoRes.hadFailure || typeof infoRes.value !== 'object' || infoRes.value === null) {
          return failClosedToolResult(hadReason)
        }
        safeInfo = infoRes.value as ToolErrorInfo
      }

      return {
        isError: true,
        content: contentRes.blocks,
        error: {
          message: msgRes.text,
          ...safeInfo === undefined ? {} : { info: safeInfo },
        },
        ...meta !== undefined ? { meta } : {},
        ...ctxRes.contexts !== undefined ? { additionalContexts: ctxRes.contexts } : {},
      }
    }

    const valueRes = redactor.redactValueWithStatus(result.value, options)
    if (!valueRes.ok || valueRes.hadFailure) return failClosedToolResult(hadReason)

    let redactedConclusion = result.conclusion
    if (result.concludesTurn && result.conclusion?.reason !== undefined) {
      const reasonRes = redactor.redactText(result.conclusion.reason, options)
      if (!reasonRes.ok) return failClosedToolResult(hadReason)
      redactedConclusion = {
        ...result.conclusion.presentation !== undefined ? { presentation: result.conclusion.presentation } : {},
        reason: reasonRes.text,
      }
    }

    return {
      isError: false,
      value: valueRes.value as JsonValue,
      content: contentRes.blocks,
      ...meta !== undefined ? { meta } : {},
      ...ctxRes.contexts !== undefined ? { additionalContexts: ctxRes.contexts } : {},
      ...result.concludesTurn ? { concludesTurn: true as const } : {},
      ...result.concludesTurn && redactedConclusion !== undefined ? { conclusion: redactedConclusion } : {},
    }
  } catch {
    return failClosedToolResult(hadReason)
  }
}

/**
 * Canonical `SafeOutput.publish(audience, candidate)` entrypoint for Harness core.
 * Uses `redactValueWithStatus` so any nested partial failure (throwing getter,
 * nested engine error, or node budget exhaustion) fails closed with `ok: false`.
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
    const res = redactor.redactValueWithStatus(candidate, opts)
    if (!res.ok || res.hadFailure) {
      return {
        ok: false,
        failureText: REDACTION_FAILURE_TEXT,
        errorCode: res.errorCode ?? 'REDACTION_ENGINE_FAILURE',
      }
    }
    return { ok: true, value: res.value as T }
  } catch {
    return { ok: false, failureText: REDACTION_FAILURE_TEXT, errorCode: 'REDACTION_ENGINE_FAILURE' }
  }
}
