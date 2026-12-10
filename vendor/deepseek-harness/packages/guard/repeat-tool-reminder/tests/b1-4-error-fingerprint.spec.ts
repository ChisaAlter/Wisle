import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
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
    const notices = [...eventNotices, ...preStepObserved]
    expect(notices.some(t => t.includes('same error pattern repeatedly'))).toBe(true)
    expect(notices.some(t => t.includes('consecutive_same_errors: 4'))).toBe(true)
    expect(notices.some(t => t.includes('Repeat tool guard hard stop'))).toBe(true)
  })
})
