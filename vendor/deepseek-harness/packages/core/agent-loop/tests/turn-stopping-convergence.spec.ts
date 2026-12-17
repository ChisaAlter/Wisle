import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment'
import LlmRuntime, {
  createUserMessage,
  type StreamChunk,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { END_TURN_NAME, registerEndTurnTool } from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import AgentRegistry, {
  MAX_TURN_STOPPING_INTERCEPTS,
  type Agent,
  type TurnStoppingPayload,
} from '@deepseek-ai/dsh-agent'
import AgentLoop, { TurnStoppingConvergenceGate } from '@deepseek-ai/dsh-agent-loop'
import { MockAdapter, textResponse, toolCallResponse } from './mock-adapter.ts'

async function createHarness(adapter: MockAdapter, loopConfig: { turnStoppingDeadlineMs?: number } = {}) {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [], ...loopConfig })
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

function sendPrompt(agent: Agent, text: string) {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

function lastTurnEnd(agent: Agent) {
  const ev = agent.session.snapshotEvents().findLast(
    (e): e is SessionEvent<'turn/end'> => e.type === 'turn/end',
  )
  return ev?.data.reason
}

function mixedTextAndEndTurnResponse(text: string, reason = 'quiet'): StreamChunk[] {
  const callId = brandString<ToolCallId>('call-mixed')
  const argumentsJson = JSON.stringify({ reason })
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'block-start', index: 1, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 1, id: callId, name: END_TURN_NAME, argumentsDelta: argumentsJson },
    { type: 'block-end', index: 1, block: { type: 'tool-call', id: callId, name: END_TURN_NAME, arguments: argumentsJson } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

function imageAndEndTurnResponse(): StreamChunk[] {
  const callId = brandString<ToolCallId>('call-img')
  const argumentsJson = JSON.stringify({ reason: 'with attachment' })
  return [
    { type: 'block-start', index: 0, blockType: 'image' },
    {
      type: 'block-end',
      index: 0,
      block: {
        type: 'image',
        attachment: {
          attachmentId: brandString<AttachmentId>('sha256:0000000000000000000000000000000000000000000000000000000000000000'),
          mediaType: 'image/png',
          width: 1,
          height: 1,
          bytes: 64,
        },
      },
    },
    { type: 'block-start', index: 1, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 1, id: callId, name: END_TURN_NAME, argumentsDelta: argumentsJson },
    { type: 'block-end', index: 1, block: { type: 'tool-call', id: callId, name: END_TURN_NAME, arguments: argumentsJson } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

describe('built-in end_turn silent qualification and revocation', () => {
  it('marks turn/end completed with presentation: silent when end_turn runs without visible output', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('c1', END_TURN_NAME, { reason: 'no reply needed' }),
    ])
    const ctx = await createHarness(adapter)
    try {
      registerEndTurnTool(ctx)
      const agent = await ctx.agentLoop.create(brandString<SessionId>('silent-ok'), { provider: 'mock', model: 'mock' })
      sendPrompt(agent, 'ack silently')
      await agent.whenIdle()
      expect(lastTurnEnd(agent)).toEqual({
        kind: 'completed',
        presentation: 'silent',
        reason: 'no reply needed',
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('preserves silent presentation when assistant step emits only whitespace text alongside end_turn', async () => {
    const adapter = new MockAdapter([
      mixedTextAndEndTurnResponse('   \n\t  ', 'whitespace only'),
    ])
    const ctx = await createHarness(adapter)
    try {
      registerEndTurnTool(ctx)
      const agent = await ctx.agentLoop.create(brandString<SessionId>('silent-ws'), { provider: 'mock', model: 'mock' })
      sendPrompt(agent, 'quiet')
      await agent.whenIdle()
      expect(lastTurnEnd(agent)).toEqual({
        kind: 'completed',
        presentation: 'silent',
        reason: 'whitespace only',
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('automatically revokes silent presentation when assistant step also emits visible text', async () => {
    const adapter = new MockAdapter([
      mixedTextAndEndTurnResponse('Here is your actual answer.', 'tried silent'),
    ])
    const ctx = await createHarness(adapter)
    try {
      registerEndTurnTool(ctx)
      const agent = await ctx.agentLoop.create(brandString<SessionId>('silent-revoked-text'), { provider: 'mock', model: 'mock' })
      sendPrompt(agent, 'answer me')
      await agent.whenIdle()
      const reason = lastTurnEnd(agent)
      expect(reason).toEqual({
        kind: 'completed',
        reason: 'tried silent',
      })
      expect(reason && 'presentation' in reason ? reason.presentation : undefined).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('automatically revokes silent presentation when assistant step also emits an attachment block', async () => {
    const adapter = new MockAdapter([imageAndEndTurnResponse()])
    const ctx = await createHarness(adapter)
    try {
      registerEndTurnTool(ctx)
      const agent = await ctx.agentLoop.create(brandString<SessionId>('silent-revoked-img'), { provider: 'mock', model: 'mock' })
      sendPrompt(agent, 'render image')
      await agent.whenIdle()
      const reason = lastTurnEnd(agent)
      expect(reason).toEqual({
        kind: 'completed',
        reason: 'with attachment',
      })
      expect(reason && 'presentation' in reason ? reason.presentation : undefined).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('agent/turn-stopping monotonic convergence gate', () => {
  it('exposes turnEnds feedback collector, grants repair on monotonic progress, and caps at 3 intercepts with incomplete', async () => {
    const adapter = new MockAdapter([
      textResponse('step 1'),
      textResponse('step 2'),
      textResponse('step 3'),
      textResponse('step 4'),
      textResponse('should never run'),
    ])
    const ctx = await createHarness(adapter)
    try {
      const agent = await ctx.agentLoop.create(brandString<SessionId>('gate-cap-3'), { provider: 'mock', model: 'mock' })
      const observedCounts: number[] = []
      let call = 0
      ctx.on('agent/turn-stopping', (payload: TurnStoppingPayload) => {
        call += 1
        observedCounts.push(payload.interceptCount ?? -1)
        expect(payload.maxIntercepts).toBe(MAX_TURN_STOPPING_INTERCEPTS)
        expect(payload.turnEnds).toBeDefined()
        expect(payload.turnEnds!.maxIntercepts).toBe(3)
        expect(payload.turnEnds!.reason).toEqual({ kind: 'completed' })
        expect(typeof payload.deadlineMs).toBe('number')
        // Each stop check monotonically advances trusted phase: 1 -> 2 -> 3 -> 4,
        // so budget reaches the hard cap of 3 intercepts and releases on the 4th check.
        const remaining = call === 1
          ? ['ob-a', 'ob-b', 'ob-c']
          : call === 2
            ? ['ob-b', 'ob-c']
            : ['ob-c']
        payload.turnEnds!.requestIntercept({
          obligationIds: remaining,
          phase: call,
          reason: `phase ${call} still pending`,
          guidance: `finish ${remaining.join(', ')}`,
        })
      })

      sendPrompt(agent, 'run obligations')
      await agent.whenIdle()

      // 1 initial step + 3 granted repair continuations = 4 model calls total
      expect(adapter.requests).toHaveLength(4)
      expect(observedCounts).toEqual([0, 1, 2, 3])
      expect(lastTurnEnd(agent)).toEqual({
        kind: 'incomplete',
        reason: 'turn-stopping max intercepts (3) exceeded',
        obligationIds: ['ob-c'],
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('freezes first-intercept obligations and releases incomplete immediately on stall (new obligations never reset budget)', async () => {
    const adapter = new MockAdapter([
      textResponse('I am done!'),
      textResponse('I swear I am done!'),
      textResponse('should not run'),
    ])
    const ctx = await createHarness(adapter)
    try {
      const agent = await ctx.agentLoop.create(brandString<SessionId>('gate-stall'), { provider: 'mock', model: 'mock' })
      let checks = 0
      ctx.on('agent/turn-stopping', ({ turnEnds }) => {
        checks += 1
        // Second check still has frozen ob-1 open, same phase 1, PLUS a newly spawned subagent ob-new.
        turnEnds!.requestIntercept({
          obligationIds: checks === 1 ? ['ob-1'] : ['ob-1', 'ob-new-subagent'],
          phase: 1,
          reason: 'ob-1 still unresolved',
        })
      })

      sendPrompt(agent, 'do work')
      await agent.whenIdle()

      expect(checks).toBe(2)
      expect(adapter.requests).toHaveLength(2)
      expect(lastTurnEnd(agent)).toEqual({
        kind: 'incomplete',
        reason: 'turn-stopping stalled without monotonic progress',
        obligationIds: ['ob-1'],
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('releases turn as incomplete when wall-clock deadline expires', async () => {
    let fakeNow = 10_000
    const gate = new TurnStoppingConvergenceGate({
      deadlineBudgetMs: 500,
      now: () => fakeNow,
    })

    const first = gate.beginCheck({ kind: 'completed' })
    first.turnEnds.requestIntercept({ obligationIds: ['ob-notes'], phase: 1, reason: 'must read NOTES.md' })
    expect(first.evaluate().kind).toBe('continue')

    // Advance past fixed deadline (10_500); even with monotonic phase advance, deadline wins.
    fakeNow = 10_500
    const second = gate.beginCheck({ kind: 'completed' })
    second.turnEnds.requestIntercept({ obligationIds: ['ob-notes'], phase: 2, reason: 'still reading' })
    expect(second.evaluate()).toEqual({
      kind: 'incomplete',
      reason: {
        kind: 'incomplete',
        reason: 'turn-stopping convergence deadline exceeded',
        obligationIds: ['ob-notes'],
      },
    })
  })
})
