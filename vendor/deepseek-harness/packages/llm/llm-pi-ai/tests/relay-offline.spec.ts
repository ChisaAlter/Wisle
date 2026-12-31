import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import { LocalCredentialProvider } from '@deepseek-ai/dsh-credentials-local'
import { liveConfig } from '../../../settings/settings/tests/live-config.ts'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { assemble } from './assemble.ts'
import { closeMockServers, mockServer } from './mock-server.ts'

const configurations = new WeakMap<Context, Awaited<ReturnType<typeof liveConfig>>>()
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
  await closeMockServers()
  vi.unstubAllEnvs()
})

async function boot(dir: string, config: LlmPiAi.Options): Promise<Context> {
  const ctx = new Context()
  cleanups.push(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(LocalCredentialProvider, { path: join(dir, '.credentials.yaml'), watch: false })
  configurations.set(ctx, await liveConfig(ctx, LlmPiAi, config))
  return ctx
}

async function tempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pi-relay-offline-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, '.credentials.yaml'), 'version: 1\nrefs:\n  RELAY_KEY: relay-token\n', { mode: 0o600 })
  return dir
}

describe('pi-ai relay bridge error mapping', () => {
  it('maps bridge offline and missing-route responses to clean non-retryable offline failures', async () => {
    const dir = await tempHome()
    const offlineServer = await mockServer([{
      status: 502,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: { code: 'MODEL_SOURCE_OFFLINE', message: '来源设备当前离线' } }),
    }, {
      status: 502,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: { code: 'MODEL_SOURCE_OFFLINE', message: '来源设备当前离线' } }),
    }])
    const routeGoneServer = await mockServer([{ status: 403, body: '' }])
    const ctx = await boot(dir, {
      providers: {
        'wisle-relay-offline': {
          api: 'openai-completions', apiKeyEnv: 'RELAY_KEY', baseURL: offlineServer.url,
          models: [{ id: 'chat' }],
        },
        'wisle-relay-routegone': {
          api: 'openai-completions', apiKeyEnv: 'RELAY_KEY', baseURL: routeGoneServer.url,
          models: [{ id: 'chat' }],
        },
      },
    })

    for (const provider of ['wisle-relay-offline', 'wisle-relay-routegone']) {
      const result = await assemble(ctx, { provider, model: 'chat', messages: [] })
      expect(result.finish).toMatchObject({
        kind: 'error',
        failure: { code: 'MODEL_SOURCE_OFFLINE', message: '来源设备当前离线' },
      })
      if (result.finish.kind !== 'error') throw new Error('expected error finish')
      expect(result.finish.failure.code).not.toBe('SERVER')
      expect(result.finish.failure.code).not.toBe('AUTH')
      expect(result.finish.failure.code).not.toBe('INTERNAL_ERROR')
      expect(result.finish.failure.message).not.toMatch(/no adapter registered|502|403/iu)
    }
  })

  it('maps removed relay profiles and stale model ids cleanly while leaving non-relay NO_ADAPTER intact', async () => {
    const dir = await tempHome()
    const server = await mockServer([])
    const ctx = await boot(dir, {
      providers: {
        'wisle-relay-stale': {
          api: 'openai-completions', apiKeyEnv: 'RELAY_KEY', baseURL: server.url, models: [{ id: 'chat' }],
        },
        ordinary: {
          api: 'openai-completions', apiKeyEnv: 'RELAY_KEY', baseURL: server.url, models: [{ id: 'chat' }],
        },
      },
    })

    const staleModel = await assemble(ctx, { provider: 'wisle-relay-stale', model: 'removed-model', messages: [] })
    expect(staleModel.finish).toMatchObject({
      kind: 'error', failure: { code: 'MODEL_SOURCE_OFFLINE', message: '来源设备当前离线' },
    })

    await configurations.get(ctx)!.replace({
      providers: { ordinary: { api: 'openai-completions', apiKeyEnv: 'RELAY_KEY', baseURL: server.url, models: [{ id: 'chat' }] } },
    })
    const removedRelay = await assemble(ctx, { provider: 'wisle-relay-stale', model: 'chat', messages: [] })
    expect(removedRelay.finish).toMatchObject({
      kind: 'error', failure: { code: 'MODEL_SOURCE_OFFLINE', message: '来源设备当前离线' },
    })

    await configurations.get(ctx)!.replace({ providers: {} })
    const removedPlain = await assemble(ctx, { provider: 'ordinary', model: 'chat', messages: [] })
    expect(removedPlain.finish).toMatchObject({ kind: 'error', failure: { code: 'NO_ADAPTER' } })
  })
})

describe('relay failure over-normalization guards', () => {
  it('preserves EMPTY_RESPONSE, RATE_LIMIT and caller ABORTED semantics on relay routes', async () => {
    const dir = await tempHome()
    const emptyServer = await mockServer([
      { events: ['{"choices":[{"delta":{"role":"assistant","content":""},"index":0,"finish_reason":null}]}', '{"choices":[{"delta":{},"index":0,"finish_reason":"stop"}]}', '[DONE]'] },
    ])
    const rateServer = await mockServer([
      { status: 429, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: { message: 'rate limit exceeded' } }) },
    ])
    const ctx = await boot(dir, {
      providers: {
        'wisle-relay-empty': { api: 'openai-completions', apiKeyEnv: 'RELAY_KEY', baseURL: emptyServer.url, models: [{ id: 'chat' }] },
        'wisle-relay-rate': { api: 'openai-completions', apiKeyEnv: 'RELAY_KEY', baseURL: rateServer.url, models: [{ id: 'chat' }] },
      },
    })

    const empty = await assemble(ctx, { provider: 'wisle-relay-empty', model: 'chat', messages: [] })
    expect(empty.finish).toMatchObject({ kind: 'error', failure: { code: 'EMPTY_RESPONSE' } })

    const rate = await assemble(ctx, { provider: 'wisle-relay-rate', model: 'chat', messages: [] })
    expect(rate.finish).toMatchObject({ kind: 'error', failure: { code: 'RATE_LIMIT' } })

    const aborted = new AbortController()
    aborted.abort()
    const cancel = await assemble(ctx, { provider: 'wisle-relay-empty', model: 'chat', messages: [], signal: aborted.signal })
    expect(cancel.finish).toMatchObject({ kind: 'aborted', failure: { code: 'ABORTED' } })
  })
})
