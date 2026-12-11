import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, HarnessError } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as RepeatToolGuard from '@deepseek-ai/dsh-repeat-tool-reminder'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'

describe('K6 error-fingerprint guard (varying arguments, same normalized error)', () => {
  it('normalizes timestamps, durations, UUIDs, paths, line/col, hex hashes, and numeric ids into one fingerprint', () => {
    const a = RepeatToolGuard.normalizeErrorFingerprint(
      'bash',
      '2026-12-10T10:15:30.123Z EACCES permission denied at C:\\Users\\dev\\a\\file.ts:42:10 (pid=1234, req=550e8400-e29b-41d4-a716-446655440000, sha=deadbeef1234, 150ms)',
    )
    const b = RepeatToolGuard.normalizeErrorFingerprint(
      'bash',
      '2026-12-11T09:00:01Z EACCES permission denied at /home/ci/other/path.ts:99:1 (pid=9876, req=11111111-2222-3333-4444-555555555555, sha=cafebabe5678, 2.5s)',
    )
    expect(a).toBe(b)
    expect(a.startsWith('bash::')).toBe(true)
  })

  it('emits gentle reminder at 2, detailed reminder at 4, and hard-stops at 6 across varying arguments even on thrown errors', async () => {
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, { agents: [] })
    const preStepObserved: string[] = []
    let hardStopRejected = false
    ctx.on('agent/pre-step', async (input, next) => {
      for (const m of input.messages) {
        if (m.source.kind === 'repeat-tool-reminder') {
          preStepObserved.push(m.content.map(b => b.type === 'text' ? b.text : '').join(''))
        }
      }
      const decision = await next()
      if (decision.kind === 'reject') hardStopRejected = true
      return decision
    })
    await ctx.plugin(RepeatToolGuard, {
      errorFingerprintThresholds: [2, 4],
      errorFingerprintHardStopThreshold: 6,
    })

    let attempt = 0
    ctx.tools.register(defineContentToolFixture({
      name: 'shell',
      description: 'Run command',
      parameters: { cmd: { type: 'string' } },
      async execute(_args) {
        attempt += 1
        throw new Error(`EACCES permission denied on /tmp/dir-${attempt}/file.txt:12:4 at 2026-12-10T00:00:0${attempt}Z (pid=${1000 + attempt})`)
      },
    }))

    const adapter = new MockAdapter([
      toolCallResponse('c1', 'shell', { cmd: 'run-1' }),
      toolCallResponse('c2', 'shell', { cmd: 'run-2' }),
      toolCallResponse('c3', 'shell', { cmd: 'run-3' }),
      toolCallResponse('c4', 'shell', { cmd: 'run-4' }),
      toolCallResponse('c5', 'shell', { cmd: 'run-5' }),
      toolCallResponse('c6', 'shell', { cmd: 'run-6' }),
      toolCallResponse('c7', 'shell', { cmd: 'run-7-must-never-run' }),
      textResponse('unreachable'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)

    const agent = await ctx.agentLoop.create(brandString<SessionId>('err-fp-agent'), {
      provider: 'mock',
      model: 'mock',
    })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'try it' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    // 6th error tripped hard-stop, so 7th tool call was blocked by agent/pre-step rejection.
    expect(attempt).toBe(6)
    expect(hardStopRejected).toBe(true)
    const eventNotices = agent.session.snapshotEvents()
      .filter((e): e is SessionEvent<'user/message'> => e.type === 'user/message' && e.data.source.kind === 'repeat-tool-reminder')
      .map(e => e.data.content.map(b => b.type === 'text' ? b.text : '').join(''))
    // Hard-stop notice MUST be persisted directly in the session log even when pre-step rejects.
    expect(eventNotices.some(t => t.includes('same error pattern repeatedly'))).toBe(true)
    expect(eventNotices.some(t => t.includes('consecutive_same_errors: 4'))).toBe(true)
    expect(eventNotices.some(t => t.includes('Repeat tool guard hard stop'))).toBe(true)
    expect(preStepObserved.length).toBeGreaterThan(0)
  })

  it('preserves HTTP status, exit codes, and TS codes while normalizing volatile IDs and deduplicating/windowing error text', () => {
    expect(RepeatToolGuard.normalizeErrorFingerprint('http', 'HTTP status 404 Not Found'))
      .not.toBe(RepeatToolGuard.normalizeErrorFingerprint('http', 'HTTP status 500 Internal Server Error'))
    expect(RepeatToolGuard.normalizeErrorFingerprint('bash', 'Command failed with exit code 1'))
      .not.toBe(RepeatToolGuard.normalizeErrorFingerprint('bash', 'Command failed with exit code 127'))
    expect(RepeatToolGuard.normalizeErrorFingerprint('tsc', 'error TS2345: Argument mismatch'))
      .not.toBe(RepeatToolGuard.normalizeErrorFingerprint('tsc', 'error TS2304: Cannot find name'))

    const longStack = [
      'Error: build failed',
      'at step 1',
      ...Array.from({ length: 12 }, (_, i) => `    at frame_${i} (${'x'.repeat(25)})`),
      'Caused by: ROOT_CAUSE_TOKEN_XYZ',
      'exit code 2',
    ].join('\n')
    const extracted = RepeatToolGuard.extractToolErrorText({
      isError: true,
      content: [{ type: 'text', text: longStack }],
      error: { message: 'build failed', info: { name: 'Error', code: 'EXEC_FAILED' } },
    })
    expect(extracted).toContain('ROOT_CAUSE_TOKEN_XYZ')
    expect(extracted.split('build failed').length - 1).toBe(1)
  })

  it('keeps soft reminders at 2 and 4 for exploratory ENOENT/NOT_FOUND errors but exempts them from hard-stop', async () => {
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(RepeatToolGuard, {
      errorFingerprintThresholds: [2, 4],
      errorFingerprintHardStopThreshold: 6,
    })

    let calls = 0
    ctx.tools.register(defineContentToolFixture({
      name: 'read',
      description: 'Read file',
      parameters: { path: { type: 'string' } },
      async execute(args) {
        calls += 1
        throw new Error(`ENOENT: no such file or directory, open '${String((args as { path: string }).path)}'`)
      },
    }))

    const adapter = new MockAdapter([
      toolCallResponse('c1', 'read', { path: '/a/1.ts' }),
      toolCallResponse('c2', 'read', { path: '/a/2.ts' }),
      toolCallResponse('c3', 'read', { path: '/a/3.ts' }),
      toolCallResponse('c4', 'read', { path: '/a/4.ts' }),
      toolCallResponse('c5', 'read', { path: '/a/5.ts' }),
      toolCallResponse('c6', 'read', { path: '/a/6.ts' }),
      toolCallResponse('c7', 'read', { path: '/a/7.ts' }),
      textResponse('found nothing'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)

    const agent = await ctx.agentLoop.create(brandString<SessionId>('enoent-agent'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'probe files' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(calls).toBe(7)
    const eventNotices = agent.session.snapshotEvents()
      .filter((e): e is SessionEvent<'user/message'> => e.type === 'user/message' && e.data.source.kind === 'repeat-tool-reminder')
      .map(e => e.data.content.map(b => b.type === 'text' ? b.text : '').join(''))
    expect(eventNotices.some(t => t.includes('same error pattern repeatedly'))).toBe(true)
    expect(eventNotices.some(t => t.includes('consecutive_same_errors: 4'))).toBe(true)
    expect(eventNotices.some(t => t.includes('Repeat tool guard hard stop'))).toBe(false)
  })

  it('ignores cancellation/abort error codes and starts varying-arg count at 2 after a same-arg error streak', async () => {
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(RepeatToolGuard, {
      thresholds: [10],
      hardStopThreshold: 20,
      errorFingerprintThresholds: [2, 4],
      errorFingerprintHardStopThreshold: 6,
    })

    let calls = 0
    ctx.tools.register(defineContentToolFixture({
      name: 'shell',
      description: 'Run command',
      parameters: { cmd: { type: 'string' } },
      async execute() {
        calls += 1
        throw new Error('EPERM operation not permitted')
      },
    }))

    // 5 identical-arg failures followed by 1 varying-arg failure -> count becomes 2 (gentle reminder), NOT hard-stop!
    const adapter = new MockAdapter([
      toolCallResponse('s1', 'shell', { cmd: 'same' }),
      toolCallResponse('s2', 'shell', { cmd: 'same' }),
      toolCallResponse('s3', 'shell', { cmd: 'same' }),
      toolCallResponse('s4', 'shell', { cmd: 'same' }),
      toolCallResponse('s5', 'shell', { cmd: 'same' }),
      toolCallResponse('s6', 'shell', { cmd: 'different-1' }),
      toolCallResponse('s7', 'shell', { cmd: 'different-2' }),
      textResponse('recovered'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)

    const agent = await ctx.agentLoop.create(brandString<SessionId>('same-then-vary'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'run' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(calls).toBe(7)
    const eventNotices = agent.session.snapshotEvents()
      .filter((e): e is SessionEvent<'user/message'> => e.type === 'user/message' && e.data.source.kind === 'repeat-tool-reminder')
      .map(e => e.data.content.map(b => b.type === 'text' ? b.text : '').join(''))
    expect(eventNotices.some(t => t.includes('same error pattern repeatedly'))).toBe(true)
    expect(eventNotices.some(t => t.includes('Repeat tool guard hard stop'))).toBe(false)
  })

  it('names errorFingerprintThresholds in config validation errors and blocks remaining pre-execute calls once hard-stopped', async () => {
    const badCtx = new Context()
    onTestFinished(async () => { await badCtx.fiber.dispose() })
    await mountAgentLoopTestDependencies(badCtx)
    await badCtx.plugin(AgentLoop, { agents: [] })
    await expect(badCtx.plugin(RepeatToolGuard, { errorFingerprintThresholds: [] }))
      .rejects.toThrow(/errorFingerprintThresholds/)
    await expect(badCtx.plugin(RepeatToolGuard, { errorFingerprintThresholds: [2, 2] }))
      .rejects.toThrow(/errorFingerprintThresholds/)

    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(RepeatToolGuard, {
      errorFingerprintThresholds: [2],
      errorFingerprintHardStopThreshold: 2,
    })

    let executions = 0
    ctx.tools.register(defineContentToolFixture({
      name: 'shell',
      description: 'Run',
      parameters: { cmd: { type: 'string' } },
      async execute() {
        executions += 1
        throw new Error('EACCES denied')
      },
    }))

    // Three sequential tool calls in one step: calls 1 & 2 trigger hard-stop on call 2;
    // call 3 is denied immediately in tools/pre-execute with REPEAT_TOOL_HARD_STOP.
    const multiToolStep: import('@deepseek-ai/dsh-llm').StreamChunk[] = [
      ...(['a', 'b', 'c'] as const).flatMap((cmd, index) => {
        const callId = brandString<import('@deepseek-ai/dsh-llm').ToolCallId>(`p${index + 1}`)
        const argsJson = JSON.stringify({ cmd })
        return [
          { type: 'block-start' as const, index, blockType: 'tool-call' as const },
          { type: 'tool-call-delta' as const, index, id: callId, name: 'shell', argumentsDelta: argsJson },
          { type: 'block-end' as const, index, block: { type: 'tool-call' as const, id: callId, name: 'shell', arguments: argsJson } },
        ]
      }),
      { type: 'usage', usage: { inputTokens: 10, outputTokens: 10 } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ]
    const adapter = new MockAdapter([
      multiToolStep,
      textResponse('never reached'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('pre-exec-hard-stop'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(executions).toBe(2)
    const toolResults = agent.session.snapshotEvents()
      .filter((e): e is SessionEvent<'tool/result'> => e.type === 'tool/result')
    expect(toolResults[2]?.data.error?.code).toBe('REPEAT_TOOL_HARD_STOP')
  })

  it('ignores NON_RETRY_ERROR_CODES and tracks downstream post-execute blocks', async () => {
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(RepeatToolGuard, {
      errorFingerprintThresholds: [2],
      errorFingerprintHardStopThreshold: 6,
    })

    // Downstream post-execute hook turns successful tool calls into a block error.
    ctx.on('tools/post-execute', async (exec, _result, next) => {
      if (exec.name === 'blocked_tool') {
        return {
          kind: 'block' as const,
          feedback: [{ type: 'text' as const, text: 'policy blocked operation' }],
          info: { name: 'PolicyBlockError', code: 'POLICY_BLOCKED' },
        }
      }
      return next()
    })

    ctx.tools.register(defineContentToolFixture({
      name: 'blocked_tool',
      description: 'Tool blocked in post-execute',
      parameters: { arg: { type: 'string' } },
      async execute() { return [{ type: 'text', text: 'raw ok' }] },
    }))

    ctx.tools.register(defineContentToolFixture({
      name: 'cancelled_tool',
      description: 'Tool returning cancellation code',
      parameters: { arg: { type: 'string' } },
      async execute() {
        throw new HarnessError('user cancelled approval', 'APPROVAL_CANCELLED')
      },
    }))

    const adapter = new MockAdapter([
      toolCallResponse('c1', 'cancelled_tool', { arg: '1' }),
      toolCallResponse('c2', 'cancelled_tool', { arg: '2' }),
      toolCallResponse('b1', 'blocked_tool', { arg: 'x' }),
      toolCallResponse('b2', 'blocked_tool', { arg: 'y' }),
      textResponse('done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('downstream-and-cancel'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    const notices = agent.session.snapshotEvents()
      .filter((e): e is SessionEvent<'user/message'> => e.type === 'user/message' && e.data.source.kind === 'repeat-tool-reminder')
      .map(e => ({
        summary: (e.data.source as { summary?: string }).summary ?? '',
        text: e.data.content.map(b => b.type === 'text' ? b.text : '').join(''),
      }))
    // cancelled_tool produced ZERO reminders; blocked_tool produced a reminder at count 2.
    expect(notices.some(n => n.summary.includes('cancelled_tool'))).toBe(false)
    expect(notices.some(n => n.summary === 'blocked_tool error × 2')).toBe(true)
  })
})
