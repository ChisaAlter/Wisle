import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as SessionModule from '@deepseek-ai/dsh-session'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolsService, { defineTool } from '../src/index.ts'
import {
  REDACTED_MARKER,
  REDACTION_FAILURE_TEXT,
  createSecretRedactor,
  redactContentBlocks,
  redactToolResult,
  registerActiveSecret,
  safeOutputPublish,
  unregisterActiveSecret,
} from '../src/redaction.ts'
import { ToolExecutionPipeline } from '../src/pipeline.ts'
import { executeToolBatch } from '../src/batch.ts'

describe('B1-2 4-exit secret redaction (tool-output, spill, session-log, PTC)', () => {
  it('redacts active secrets, tokens, and cross-chunk PEM keys while preserving UUIDs and 40-char Git SHAs', () => {
    const redactor = createSecretRedactor()
    const canary = 'wisle+live/secret=2026!'
    const id = redactor.registerSecret('test-canary', canary)
    expect(id).toBe('test-canary')

    const uuid = '550e8400-e29b-41d4-a716-446655440000'
    const sha40 = '0123456789abcdef0123456789abcdef01234567'
    const out = redactor.redactText(
      `uuid=${uuid} sha=${sha40} literal=${canary} url=${encodeURIComponent(canary)} gh=ghp_1234567890abcdef1234567890`,
      { profile: 'tool-output' },
    )
    expect(out.ok).toBe(true)
    expect(out.redacted).toBe(true)
    expect(out.text).toContain(uuid)
    expect(out.text).toContain(sha40)
    expect(out.text).not.toContain(canary)
    expect(out.text).not.toContain(encodeURIComponent(canary))
    expect(out.text).not.toContain('ghp_1234567890abcdef1234567890')

    // Stateful streaming PEM redaction across arbitrary chunk boundaries
    const pemBody = Array.from({ length: 10 }, (_, i) => `MIIEvQIBADANBgkqhkiG9w0BAQEFAASC${String(i).padStart(4, '0')}AAAA`).join('\n')
    const doc = `head\n-----BEGIN RSA PRIVATE KEY-----\n${pemBody}\n-----END RSA PRIVATE KEY-----\ntail`
    const stream = redactor.createStreamRedactor({ profile: 'tool-output' })
    const joined = stream.push(doc.slice(0, 20)).text
      + stream.push(doc.slice(20, 240)).text
      + stream.push(doc.slice(240)).text
      + stream.flush().text
    expect(joined).toBe(`head\n${REDACTED_MARKER}\ntail`)
  })

  it('redacts before tools/post-execute (spill gate), on thrown errors, and on session.append("tool/result")', async () => {
    const canary = 'wisle_pipeline_canary_secret_98765'
    const secretId = registerActiveSecret('pipeline-canary', canary)
    const ctx = new Context()
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolsService)
    await ctx.plugin(NativeToolRegistry)

    try {
      const seenPostExecute: string[] = []
      ctx.on('tools/post-execute', async (_exec, result, next) => {
        for (const block of result.content) {
          if (block.type === 'text') seenPostExecute.push(block.text)
        }
        return next()
      })

      ctx.tools.register(defineTool({
        name: 'echo_secret',
        description: 'Returns a secret for testing redaction.',
        parameters: {},
        output: {
          schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
          render: (_args: Record<string, never>, value: { text: string }) => [{ type: 'text', text: value.text }],
        },
        execute: async () => ({ text: `leaked=${canary}` }),
      }))

      ctx.tools.register(defineTool({
        name: 'throw_secret',
        description: 'Throws a secret for testing exception redaction.',
        parameters: {},
        output: {
          schema: { type: 'object', additionalProperties: false, properties: {} },
          render: () => [{ type: 'text', text: 'ok' }],
        },
        execute: () => {
          throw new Error(`boom ${canary}`)
        },
      }))

      const pipeline = new ToolExecutionPipeline(ctx, { get: (name, scope) => ctx.tools.get(name, scope) })
      const batch = await executeToolBatch(
        {
          calls: [
            { type: 'tool-call', id: ToolCallId('c1'), name: 'echo_secret', arguments: '{}' },
            { type: 'tool-call', id: ToolCallId('c2'), name: 'throw_secret', arguments: '{}' },
          ],
          signal: new AbortController().signal,
          maxParallelToolCalls: 2,
        },
        pipeline,
      )

      expect(seenPostExecute.length).toBeGreaterThan(0)
      expect(seenPostExecute.join('\n')).not.toContain(canary)
      expect(JSON.stringify(batch.results)).not.toContain(canary)

      // Session append sanitizer installed by ToolsService redacts tool/result & tool/ptc-dispatch
      const sanitizer = SessionModule.getSessionAppendSanitizer()
      expect(typeof sanitizer).toBe('function')
      const sanitizedEvent = sanitizer!('tool/result', {
        message: { content: [{ type: 'text', text: `secret=${canary}` }] },
      }) as { message: { content: Array<{ text: string }> } }
      expect(sanitizedEvent.message.content[0]?.text).not.toContain(canary)

      // Direct helper sanity checks
      const blocks = redactContentBlocks([{ type: 'text', text: `token=${canary}` }])
      expect(blocks[0]?.type === 'text' && blocks[0].text.includes(canary)).toBe(false)
      const pub = safeOutputPublish('ptc-program', { nested: canary })
      expect(pub.ok).toBe(true)
      if (pub.ok) expect(JSON.stringify(pub.value)).not.toContain(canary)
      const errRes = redactToolResult({
        isError: true,
        content: [{ type: 'text', text: canary }],
        error: {
          message: canary,
          info: { name: 'ToolError', code: 'EXEC_FAILED', reason: `raw-reason ${canary}` },
        },
      })
      expect(errRes.isError && errRes.error.message).not.toContain(canary)
      expect(errRes.isError && errRes.error.info?.name).toBe('ToolError')
      expect(errRes.isError && errRes.error.info?.code).toBe('EXEC_FAILED')
      expect(errRes.isError && errRes.error.info?.reason).not.toContain(canary)
      expect(errRes.isError && errRes.error.info?.reason).toContain(REDACTED_MARKER)

      // Fail-closed when redactor reports failure on error.info.reason
      const brokenReasonRes = redactToolResult(
        {
          isError: true,
          content: [{ type: 'text', text: 'ok' }],
          error: {
            message: 'ok',
            info: { name: 'ToolError', code: 'EXEC_FAILED', reason: `sensitive=${canary}` },
          },
        },
        undefined,
        { profile: 'invalid-profile' as never },
      )
      expect(brokenReasonRes.isError && brokenReasonRes.error.info?.reason).toBe(REDACTION_FAILURE_TEXT)
      expect(brokenReasonRes.isError && brokenReasonRes.error.info?.reason).not.toContain(canary)
      expect(REDACTION_FAILURE_TEXT).toContain('REDACTION_ERROR')
    } finally {
      if (secretId !== null) unregisterActiveSecret(secretId)
      await ctx.fiber.dispose()
    }
  })

  it('P1-4 & P3-1: sanitizes all 6 durable session event types, propagates nested failures, and scopes sanitizer lifecycle', async () => {
    const canary = 'wisle_session_log_canary_2026!'
    const secretId = registerActiveSecret('session-log-canary', canary)
    const ctxA = new Context()
    const ctxB = new Context()
    await ctxA.plugin(PersistedSessionDataService)
    await ctxA.plugin(SessionProjectionRegistry)
    await ctxA.plugin(SystemPrompt)
    await ctxA.plugin(ToolsService)
    await ctxB.plugin(PersistedSessionDataService)
    await ctxB.plugin(SessionProjectionRegistry)
    await ctxB.plugin(SystemPrompt)
    await ctxB.plugin(ToolsService)

    try {
      const sanitizerA = SessionModule.getSessionAppendSanitizer(ctxA[Context.root])
      expect(typeof sanitizerA).toBe('function')

      // 1. tool/call arguments redacted
      const callEv = sanitizerA!('tool/call', {
        turn: 1,
        step: 1,
        callId: ToolCallId('c-call'),
        name: 'bash',
        arguments: JSON.stringify({ cmd: `curl -H "Authorization: Bearer ${canary}"` }),
      }) as { arguments: string }
      expect(callEv.arguments).not.toContain(canary)
      expect(callEv.arguments).toContain(REDACTED_MARKER)

      // 2. turn/end error & hook-abort reason redacted
      const turnErr = sanitizerA!('turn/end', {
        turn: 1,
        reason: { kind: 'error', error: { message: `failed ${canary}`, code: 'UNKNOWN', detail: `sk-proj-abcdef1234567890` } },
      }) as { reason: { kind: string; error: { message: string; detail?: string } } }
      expect(turnErr.reason.error.message).not.toContain(canary)
      expect(turnErr.reason.error.detail).not.toContain('sk-proj-abcdef1234567890')

      const turnAbort = sanitizerA!('turn/end', {
        turn: 1,
        reason: { kind: 'aborted', reason: { kind: 'hook', reason: `blocked ${canary}` } },
      }) as { reason: { reason: { reason: string } } }
      expect(turnAbort.reason.reason.reason).not.toContain(canary)
      expect(turnAbort.reason.reason.reason).toContain(REDACTED_MARKER)

      // 3. tool/ptc-dispatch-start redacted
      const ptcStart = sanitizerA!('tool/ptc-dispatch-start', {
        rootCallId: ToolCallId('r1'),
        parentCallId: ToolCallId('p1'),
        subCallId: ToolCallId('s1'),
        name: 'fetch',
        arguments: { token: canary },
      }) as { arguments: { token: string } }
      expect(ptcStart.arguments.token).not.toContain(canary)

      // 4. Nested throwing getter fails closed in safeOutputPublish (P3-1) AND tool/result sanitizer never throws
      const hostile: Record<string, unknown> = { ok: 'yes', nested: {} }
      Object.defineProperty(hostile['nested'], 'boom', {
        enumerable: true,
        get() { throw new Error('getter boom') },
      })
      const pubFail = safeOutputPublish('session-log', hostile)
      expect(pubFail.ok).toBe(false)

      const safeFallback = sanitizerA!('tool/result', {
        turn: 1,
        step: 1,
        message: { role: 'tool', toolCallId: ToolCallId('c-bad'), content: [{ type: 'text', text: canary }], isError: false },
        meta: hostile,
      }) as { message: { isError: boolean; content: Array<{ text: string }> }; error?: { code: string }; meta?: unknown }
      expect(safeFallback.message.isError).toBe(true)
      expect(safeFallback.message.content[0]?.text).toBe(REDACTION_FAILURE_TEXT)
      expect(safeFallback.error?.code).toBe('REDACTION_ENGINE_FAILURE')
      expect(safeFallback.meta).toBeUndefined()

      // 5. redactToolResult redacts all fields on error.info (not just reason)
      const fullInfoRes = redactToolResult({
        isError: true,
        content: [{ type: 'text', text: 'err' }],
        error: {
          message: 'err',
          info: { name: `Err ${canary}`, code: 'E_TEST', reason: 'ok' },
        },
      })
      expect(fullInfoRes.isError && fullInfoRes.error.info?.name).not.toContain(canary)

      // 6. Disposing ctxA leaves ctxB's scoped sanitizer intact
      await ctxA.fiber.dispose()
      expect(SessionModule.getSessionAppendSanitizer(ctxB[Context.root])).toBeDefined()
    } finally {
      if (secretId !== null) unregisterActiveSecret(secretId)
      await ctxA.fiber.dispose()
      await ctxB.fiber.dispose()
    }
  })
})
