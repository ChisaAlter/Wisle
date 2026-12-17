import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime, {
  createEndTurnTool,
  defineTool,
  END_TURN_NAME,
  registerEndTurnTool,
} from '@deepseek-ai/dsh-tools'

const signal = new AbortController().signal

async function createToolsContext(config?: { builtinEndTurn?: boolean }) {
  const ctx = new Context()
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjections)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime, config)
  await ctx.plugin(NativeToolRegistry)
  return ctx
}

describe('concludeTurn conclusion metadata and built-in end_turn tool', () => {
  it('propagates presentation and reason from end_turn to ToolExecutionSuccess and ToolBatchResult.conclusion', async () => {
    const ctx = await createToolsContext({ builtinEndTurn: true })
    try {
      expect(ctx.tools.get(END_TURN_NAME)).toBeDefined()
      const batch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: brandString<ToolCallId>('call-end-1'),
          name: END_TURN_NAME,
          arguments: JSON.stringify({ reason: 'handled quietly' }),
        }],
        signal,
      })

      expect(batch.concluded).toBe(true)
      expect(batch.conclusion).toEqual({
        presentation: 'silent',
        reason: 'handled quietly',
      })
      const entry = batch.results[0]!
      expect(entry.result.isError).toBe(false)
      if (!entry.result.isError) {
        expect(entry.result.concludesTurn).toBe(true)
        expect(entry.result.conclusion).toEqual({
          presentation: 'silent',
          reason: 'handled quietly',
        })
        expect(entry.result.value).toEqual({
          ok: true,
          presentation: 'silent',
          reason: 'handled quietly',
        })
      }
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('registers end_turn via registerEndTurnTool and preserves backward-compatible plain concludeTurn()', async () => {
    const ctx = await createToolsContext()
    try {
      expect(ctx.tools.get(END_TURN_NAME)).toBeUndefined()
      const dispose = registerEndTurnTool(ctx)
      expect(ctx.tools.get(END_TURN_NAME)).toBeDefined()

      ctx.tools.register(defineTool({
        name: 'plain_stop',
        description: 'Conclude without options.',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(_args, exec) {
          exec.concludeTurn()
          return 'done'
        },
      }))

      const plainBatch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: brandString<ToolCallId>('call-plain'),
          name: 'plain_stop',
          arguments: '{}',
        }],
        signal,
      })
      expect(plainBatch.concluded).toBe(true)
      expect(plainBatch.conclusion).toBeUndefined()

      dispose()
      expect(ctx.tools.get(END_TURN_NAME)).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('revokes silent presentation when a non-silent concluding tool also concludes in the same batch', async () => {
    const ctx = await createToolsContext()
    try {
      ctx.tools.register(createEndTurnTool())
      ctx.tools.register(defineTool({
        name: 'loud_stop',
        description: 'Conclude loudly.',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(_args, exec) {
          exec.concludeTurn({ reason: 'visible summary' })
          return 'loud'
        },
      }))

      const batch = await ctx.tools.execute({
        calls: [
          {
            type: 'tool-call',
            id: brandString<ToolCallId>('call-1'),
            name: END_TURN_NAME,
            arguments: JSON.stringify({ reason: 'quiet' }),
          },
          {
            type: 'tool-call',
            id: brandString<ToolCallId>('call-2'),
            name: 'loud_stop',
            arguments: '{}',
          },
        ],
        signal,
      })
      expect(batch.concluded).toBe(true)
      expect(batch.conclusion).toEqual({ reason: 'visible summary' })
      expect(batch.conclusion?.presentation).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
