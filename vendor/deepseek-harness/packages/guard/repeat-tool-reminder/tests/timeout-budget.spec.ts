import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, HarnessError } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as RepeatToolGuard from '@deepseek-ai/dsh-repeat-tool-reminder'
import type { Config } from '@deepseek-ai/dsh-repeat-tool-reminder'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'

async function createGuardHarness(config: Config = {}): Promise<Context> {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(RepeatToolGuard, config)
  return ctx
}

function guardNotices(agent: { session: { snapshotEvents(): readonly SessionEvent[] } }): { summary: string; text: string }[] {
  return agent.session.snapshotEvents()
    .filter((e): e is SessionEvent<'user/message'> => e.type === 'user/message' && e.data.source.kind === 'repeat-tool-reminder')
    .map(e => ({
      summary: (e.data.source as { summary?: string }).summary ?? '',
      text: e.data.content.map(b => b.type === 'text' ? b.text : '').join(''),
    }))
}

function toolResults(agent: { session: { snapshotEvents(): readonly SessionEvent[] } }): SessionEvent<'tool/result'>[] {
  return agent.session.snapshotEvents().filter((e): e is SessionEvent<'tool/result'> => e.type === 'tool/result')
}

describe('per-turn TOOL_TIMEOUT budget tracker', () => {
  it('groups glob + grep into the shared search bucket across interleaved non-error calls, reminds at 2, blocks at 3, and keeps other tools + replies working', async () => {
    const ctx = await createGuardHarness()

    let globCalls = 0
    let grepCalls = 0
    let readCalls = 0

    ctx.tools.register(defineContentToolFixture({
      name: 'glob',
      description: 'glob',
      parameters: { pattern: { type: 'string' } },
      async execute() {
        globCalls += 1
        throw new HarnessError('tool call timed out after 30000ms', 'TOOL_TIMEOUT')
      },
    }))
    ctx.tools.register(defineContentToolFixture({
      name: 'grep',
      description: 'grep',
      parameters: { pattern: { type: 'string' } },
      async execute() {
        grepCalls += 1
        throw new HarnessError('tool call timed out after 30000ms', 'TOOL_TIMEOUT')
      },
    }))
    ctx.tools.register(defineContentToolFixture({
      name: 'read',
      description: 'read',
      parameters: { path: { type: 'string' } },
      async execute(args) {
        readCalls += 1
        return [{ type: 'text', text: `content of ${(args as { path: string }).path}` }]
      },
    }))
    ctx.tools.register(defineContentToolFixture({
      name: 'other_err',
      description: 'non-timeout error',
      parameters: { q: { type: 'string' } },
      async execute() {
        throw new Error('EACCES unrelated error')
      },
    }))

    const adapter = new MockAdapter([
      toolCallResponse('c1', 'glob', { pattern: '*.ts' }),          // search timeout 1
      toolCallResponse('c2', 'read', { path: 'a.ts' }),             // interleaved success (must NOT reset timeout budget)
      toolCallResponse('c3', 'grep', { pattern: 'foo' }),           // search timeout 2 -> urgent reminder
      toolCallResponse('c4', 'other_err', { q: '1' }),              // interleaved non-timeout error (must NOT reset)
      toolCallResponse('c5', 'read', { path: 'b.ts' }),             // interleaved success (must NOT reset)
      toolCallResponse('c6', 'glob', { pattern: '*.md' }),          // search timeout 3 -> blocks search bucket
      toolCallResponse('c7', 'grep', { pattern: 'bar' }),           // denied with REPEAT_TOOL_TIMEOUT_BLOCKED (post-block #1)
      toolCallResponse('c8', 'read', { path: 'c.ts' }),             // other tool STILL works!
      toolCallResponse('c9', 'glob', { pattern: '*.json' }),        // denied with REPEAT_TOOL_TIMEOUT_BLOCKED (post-block #2)
      textResponse('Here is what I found using read.'),             // replying to user STILL works!
    ])
    ctx.llm.registerAdapter(['mock'], adapter)

    const agent = await ctx.agentLoop.create(brandString<SessionId>('timeout-shared-bucket'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'find files' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    // glob ran twice (c1, c6) and was denied on c9; grep ran once (c3) and was denied on c7; read ran all 3 times.
    expect(globCalls).toBe(2)
    expect(grepCalls).toBe(1)
    expect(readCalls).toBe(3)

    const results = toolResults(agent)
    const c7 = results.find(r => r.data.message.toolCallId === 'c7')
    const c8 = results.find(r => r.data.message.toolCallId === 'c8')
    const c9 = results.find(r => r.data.message.toolCallId === 'c9')
    expect(c7?.data.error).toEqual({ name: 'RepeatToolTimeoutBlockedError', code: 'REPEAT_TOOL_TIMEOUT_BLOCKED' })
    expect(c8?.data.message.isError).toBe(false)
    expect(c9?.data.error).toEqual({ name: 'RepeatToolTimeoutBlockedError', code: 'REPEAT_TOOL_TIMEOUT_BLOCKED' })

    const notices = guardNotices(agent)
    expect(notices.some(n => n.summary === 'search timeout × 2' && n.text.includes('Urgent timeout budget warning'))).toBe(true)
    expect(notices.some(n => n.summary === 'search 超时已拦截（3 次）' && n.text.includes('Timeout circuit breaker tripped'))).toBe(true)
    // Turn was NOT hard-stopped: agent completed with a normal reply.
    expect(notices.some(n => n.text.includes('Repeat tool guard hard stop'))).toBe(false)
    const lastEvent = agent.session.snapshotEvents().at(-1)
    expect(lastEvent?.type).toBe('turn/end')
    expect((lastEvent?.data as { reason?: { kind?: string } } | undefined)?.reason?.kind).not.toBe('blocked')
  })

  it('escalates to recordHardStop after >= 3 post-block denials on a blocked bucket', async () => {
    const ctx = await createGuardHarness({
      // Keep error-fingerprint thresholds low to also prove REPEAT_TOOL_TIMEOUT_BLOCKED is in NON_RETRY_ERROR_CODES.
      errorFingerprintThresholds: [2],
      errorFingerprintHardStopThreshold: 2,
    })

    let globCalls = 0
    ctx.tools.register(defineContentToolFixture({
      name: 'glob',
      description: 'glob',
      parameters: { pattern: { type: 'string' } },
      async execute() {
        globCalls += 1
        throw new HarnessError('tool call timed out', 'TOOL_TIMEOUT')
      },
    }))

    const adapter = new MockAdapter([
      toolCallResponse('t1', 'glob', { pattern: 'a*' }),
      toolCallResponse('t2', 'glob', { pattern: 'b*' }),
      toolCallResponse('t3', 'glob', { pattern: 'c*' }), // trips bucket block
      toolCallResponse('d1', 'glob', { pattern: 'd*' }), // post-block denial 1
      toolCallResponse('d2', 'glob', { pattern: 'e*' }), // post-block denial 2 (must NOT trigger errorFingerprint hard-stop!)
      toolCallResponse('d3', 'glob', { pattern: 'f*' }), // post-block denial 3 -> recordHardStop!
      toolCallResponse('d4', 'glob', { pattern: 'g*' }), // never reached because agent/pre-step rejects
      textResponse('never reached'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)

    const agent = await ctx.agentLoop.create(brandString<SessionId>('timeout-post-block-escalation'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'search' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(globCalls).toBe(3)
    const results = toolResults(agent)
    expect(results).toHaveLength(6)
    expect(results.slice(3, 6).map(r => r.data.error?.code)).toEqual([
      'REPEAT_TOOL_TIMEOUT_BLOCKED',
      'REPEAT_TOOL_TIMEOUT_BLOCKED',
      'REPEAT_TOOL_TIMEOUT_BLOCKED',
    ])
    const events = agent.session.snapshotEvents()
    expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'blocked' } } })
    expect(guardNotices(agent).some(n => n.text.includes('Repeat tool guard hard stop') && n.text.includes('post-block denials'))).toBe(true)
  })

  it('hard-stops the turn when total turn timeouts reach turnTimeoutHardStopThreshold across different buckets', async () => {
    const ctx = await createGuardHarness()

    let totalExecs = 0
    for (const toolName of ['glob', 'bash', 'web_fetch']) {
      ctx.tools.register(defineContentToolFixture({
        name: toolName,
        description: toolName,
        parameters: { q: { type: 'string' } },
        async execute() {
          totalExecs += 1
          throw new HarnessError('tool call timed out', 'TOOL_TIMEOUT')
        },
      }))
    }

    const adapter = new MockAdapter([
      toolCallResponse('c1', 'glob', { q: '1' }),       // search: 1, total: 1
      toolCallResponse('c2', 'glob', { q: '2' }),       // search: 2, total: 2
      toolCallResponse('c3', 'bash', { q: '1' }),       // bash: 1, total: 3
      toolCallResponse('c4', 'bash', { q: '2' }),       // bash: 2, total: 4
      toolCallResponse('c5', 'web_fetch', { q: '1' }),  // web_fetch: 1, total: 5 -> hard-stop!
      toolCallResponse('c6', 'web_fetch', { q: '2' }),  // never reached
      textResponse('never reached'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)

    const agent = await ctx.agentLoop.create(brandString<SessionId>('timeout-turn-total'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(totalExecs).toBe(5)
    expect(agent.session.snapshotEvents().at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'blocked' } } })
    expect(guardNotices(agent).some(n => n.text.includes('Repeat tool guard hard stop') && n.text.includes('5 tool timeouts'))).toBe(true)
  })

  it('clears timeoutBudgets unconditionally on normal turn/end so subsequent turns start fresh', async () => {
    const ctx = await createGuardHarness()

    let shouldTimeout = true
    let globCalls = 0
    ctx.tools.register(defineContentToolFixture({
      name: 'glob',
      description: 'glob',
      parameters: { pattern: { type: 'string' } },
      async execute() {
        globCalls += 1
        if (shouldTimeout) throw new HarnessError('tool call timed out', 'TOOL_TIMEOUT')
        return [{ type: 'text', text: 'ok.ts' }]
      },
    }))

    const adapter = new MockAdapter([
      // Turn 1: 3 timeouts trip the bucket block, then model replies normally (non-blocked turn/end).
      toolCallResponse('t1-1', 'glob', { pattern: 'a' }),
      toolCallResponse('t1-2', 'glob', { pattern: 'b' }),
      toolCallResponse('t1-3', 'glob', { pattern: 'c' }),
      textResponse('turn 1 complete despite blocked search'),
      // Turn 2: bucket must be unblocked and timeout counter reset to 0.
      toolCallResponse('t2-1', 'glob', { pattern: 'd' }),
      textResponse('turn 2 complete'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)

    const agent = await ctx.agentLoop.create(brandString<SessionId>('timeout-turn-end-reset'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'turn 1' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(globCalls).toBe(3)

    // Verify turn 1 ended cleanly (not blocked), and turn 2 unblocks glob!
    shouldTimeout = false
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'turn 2' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(globCalls).toBe(4)
    const t2Result = toolResults(agent).find(r => r.data.message.toolCallId === 't2-1')
    expect(t2Result?.data.message.isError).toBe(false)
  })

  it('counts TOOL_TIMEOUT even when exec.signal is aborted while ignoring genuine user AbortError cancellations', async () => {
    const ctx = await createGuardHarness({
      timeoutReminderThreshold: 2,
      timeoutBlockThreshold: 3,
    })

    // Simulate a tools/execute wrapper that aborts exec.signal on both timeouts and cancellations.
    ctx.on('tools/execute', async (exec, next) => {
      const args = exec.arguments as { mode?: string }
      if (args.mode === 'timeout-with-aborted-signal') {
        const controller = new AbortController()
        controller.abort('deadline')
        exec.signal = controller.signal
        return {
          isError: true,
          content: [{ type: 'text', text: 'Error: tool call timed out after 50ms' }],
          error: { message: 'tool call timed out after 50ms', info: { name: 'AbortError', code: 'TOOL_TIMEOUT' } },
        }
      }
      if (args.mode === 'user-cancel') {
        const controller = new AbortController()
        controller.abort('user cancelled')
        exec.signal = controller.signal
        return {
          isError: true,
          content: [{ type: 'text', text: 'Error: cancelled by user' }],
          error: { message: 'cancelled by user', info: { name: 'AbortError', code: 'TOOL_ABORTED' } },
        }
      }
      return next()
    })

    let probeCalls = 0
    ctx.tools.register(defineContentToolFixture({
      name: 'probe',
      description: 'probe',
      parameters: { mode: { type: 'string' }, id: { type: 'string' } },
      async execute() {
        probeCalls += 1
        return [{ type: 'text', text: 'ok' }]
      },
    }))

    const adapter = new MockAdapter([
      // 4 genuine user cancellations must NEVER trigger timeout reminders or blocks!
      toolCallResponse('u1', 'probe', { mode: 'user-cancel', id: '1' }),
      toolCallResponse('u2', 'probe', { mode: 'user-cancel', id: '2' }),
      toolCallResponse('u3', 'probe', { mode: 'user-cancel', id: '3' }),
      toolCallResponse('u4', 'probe', { mode: 'user-cancel', id: '4' }),
      // 3 TOOL_TIMEOUT results WITH aborted signal + name='AbortError' MUST count and trip the block!
      toolCallResponse('to1', 'probe', { mode: 'timeout-with-aborted-signal', id: '1' }),
      toolCallResponse('to2', 'probe', { mode: 'timeout-with-aborted-signal', id: '2' }),
      toolCallResponse('to3', 'probe', { mode: 'timeout-with-aborted-signal', id: '3' }),
      toolCallResponse('after', 'probe', { mode: 'ok', id: '4' }), // must be denied!
      textResponse('done'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)

    const agent = await ctx.agentLoop.create(brandString<SessionId>('timeout-vs-user-abort'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(probeCalls).toBe(0)
    const notices = guardNotices(agent)
    expect(notices.filter(n => n.summary === 'probe timeout × 2' || n.summary === 'probe 超时已拦截（3 次）')).toHaveLength(2)
    expect(notices.some(n => n.summary === 'probe timeout × 2')).toBe(true)
    expect(notices.some(n => n.summary === 'probe 超时已拦截（3 次）')).toBe(true)
    const afterResult = toolResults(agent).find(r => r.data.message.toolCallId === 'after')
    expect(afterResult?.data.error).toEqual({ name: 'RepeatToolTimeoutBlockedError', code: 'REPEAT_TOOL_TIMEOUT_BLOCKED' })
  })

  it('validates timeout budget configuration fail-loud', async () => {
    const spine = async (): Promise<Context> => {
      const ctx = new Context()
      onTestFinished(async () => { await ctx.fiber.dispose() })
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(AgentLoop, { agents: [] })
      return ctx
    }

    await expect((await spine()).plugin(RepeatToolGuard, { timeoutReminderThreshold: 0 }))
      .rejects.toThrow(/timeoutReminderThreshold/)
    await expect((await spine()).plugin(RepeatToolGuard, { timeoutBlockThreshold: 1 }))
      .rejects.toThrow(/timeoutBlockThreshold/)
    await expect((await spine()).plugin(RepeatToolGuard, { timeoutReminderThreshold: 4, timeoutBlockThreshold: 3 }))
      .rejects.toThrow(/must not exceed timeoutBlockThreshold/)
    await expect((await spine()).plugin(RepeatToolGuard, { turnTimeoutHardStopThreshold: 1 }))
      .rejects.toThrow(/turnTimeoutHardStopThreshold/)
    await expect((await spine()).plugin(RepeatToolGuard, { timeoutGroups: { '  ': ['glob'] } }))
      .rejects.toThrow(/timeoutGroups/)
    await expect((await spine()).plugin(RepeatToolGuard, { timeoutGroups: { search: [''] } }))
      .rejects.toThrow(/timeoutGroups/)
  })
})
