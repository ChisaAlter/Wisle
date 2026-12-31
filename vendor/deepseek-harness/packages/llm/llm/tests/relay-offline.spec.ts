import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { BlockAssembler, LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type { FinishReason, GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'

class RelaylessAdapter extends LlmAdapter {
  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.provider.startsWith('wisle-relay-')) {
      throw new LlmError(`no adapter registered for provider "${options.provider}"`, 'NO_ADAPTER')
    }
    throw new LlmError('plain adapter failure', 'NO_ADAPTER')
  }
}

async function runStream(ctx: Context, provider: string): Promise<FinishReason> {
  const assembler = new BlockAssembler()
  for await (const chunk of ctx.llm.stream({ provider, model: 'chat', messages: [] })) assembler.push(chunk)
  return assembler.finish
}

describe('internal relay missing-adapter failure mapping', () => {
  it('maps unregistered wisle-relay providers to clean offline failures while keeping non-relay NO_ADAPTER', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    try {
      const relayFinish = await runStream(ctx, 'wisle-relay-deadbeef')
      expect(relayFinish).toMatchObject({
        kind: 'error',
        failure: { code: 'MODEL_SOURCE_OFFLINE', message: '来源设备当前离线' },
      })
      await expect(ctx.llm.prepareCall({ provider: 'wisle-relay-deadbeef', model: 'chat' })).rejects.toMatchObject({
        code: 'MODEL_SOURCE_OFFLINE', message: '来源设备当前离线',
      })
      expect(JSON.stringify(relayFinish)).not.toMatch(/no adapter registered|INTERNAL_ERROR/u)

      const plainFinish = await runStream(ctx, 'ordinary-missing')
      expect(plainFinish).toMatchObject({ kind: 'error', failure: { code: 'NO_ADAPTER' } })
      await expect(ctx.llm.prepareCall({ provider: 'ordinary-missing', model: 'chat' })).rejects.toMatchObject({
        code: 'NO_ADAPTER',
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('normalizes NO_ADAPTER thrown inside the adapter boundary for relay routes only', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter(['wisle-relay-owned', 'ordinary-owned'], new RelaylessAdapter())
    try {
      expect(await runStream(ctx, 'wisle-relay-owned')).toMatchObject({
        kind: 'error',
        failure: { code: 'MODEL_SOURCE_OFFLINE', message: '来源设备当前离线' },
      })
      expect(await runStream(ctx, 'ordinary-owned')).toMatchObject({
        kind: 'error',
        failure: { code: 'NO_ADAPTER', message: 'plain adapter failure' },
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
