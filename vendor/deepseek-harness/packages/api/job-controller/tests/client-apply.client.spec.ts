import { Context } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { RemoteStream, type RemoteStreamOptions } from '@deepseek-ai/dsh-api-gateway/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, describe, expect, it } from 'vitest'
import * as JobClient from '../src/client/index.ts'
import type { JobFollowFrame, JobListFrame } from '../src/types.ts'

const contexts = new Set<Context>()

afterEach(async () => {
  await Promise.all([...contexts].map(async (ctx) => { await ctx.fiber.dispose() }))
  contexts.clear()
})

/** Mount the client half over a captured `remote.job` namespace and a real Gateway stream carrier. */
async function mount(): Promise<{ ctx: Context; observeCalls: unknown[]; rowsCalls: unknown[]; killCalls: unknown[] }> {
  const ctx = new Context()
  contexts.add(ctx)
  const observeCalls: unknown[] = []
  const rowsCalls: unknown[] = []
  const killCalls: unknown[] = []
  const connection: ConnectionHandle = {
    interactions: 'answer',
    openWebSocket: () => { throw new Error('unexpected WebSocket') },
    isLoopback: true,
    generation: { getSnapshot: () => ({ id: 1, host: { home: '/home/fixture' } }), subscribe: () => () => {} },
    state: { getSnapshot: () => 'connected' as const, subscribe: () => () => {} },
    rpc: { call: () => Promise.reject(new Error('unexpected generic RPC call')) },
    reconnect: () => {},
    registerGenerationSource: () => () => {},
    start: () => ({ stop: () => {} }),
  }
  const job = {
    // Open a live stream that emits an empty snapshot and stays open until signal abort.
    list: (request: unknown, signal?: AbortSignal) => {
      rowsCalls.push(request)
      return (async function* (): AsyncGenerator<JobListFrame> {
        yield { type: 'rows', jobs: [] }
        await new Promise<void>((resolve) => {
          if (signal?.aborted) { resolve(); return }
          signal?.addEventListener('abort', () => { resolve() }, { once: true })
        })
      })()
    },
    follow: (request: unknown) => {
      observeCalls.push(request)
      return (async function* (): AsyncGenerator<JobFollowFrame> {})()
    },
    kill: async (request: unknown) => {
      killCalls.push(request)
      return { ok: true as const, value: { outcome: 'requested' as const } }
    },
  }
  ctx.reflect.provide('remote', {
    $stream: <Item>(options: RemoteStreamOptions<Item>) => new RemoteStream(connection, options),
    job,
  })
  ctx.reflect.provide('remote.job', job)
  await ctx.plugin(JobClient)
  return { ctx, observeCalls, rowsCalls, killCalls }
}

async function flush(): Promise<void> {
  for (let index = 0; index < 12; index++) await Promise.resolve()
}

describe('Job Controller Client apply', () => {
  it('declares the Remote services it binds', () => {
    expect(JobClient.inject).toEqual(['remote', 'remote.job'])
  })

  it('installs ctx.jobs over the captured job namespace and reuses one global feed across session switches', async () => {
    const { ctx, observeCalls, rowsCalls } = await mount()
    expect(ctx.jobs).toBeDefined()
    const stopRows1 = ctx.jobs.watchRows('session-1' as SessionId)
    const stopObserve = ctx.jobs.observe('session-1' as SessionId, 'bash-1' as never)
    await flush()
    expect(rowsCalls).toEqual([{}])
    expect(observeCalls).toEqual([{ sessionId: 'session-1', jobId: 'bash-1' }])
    // Switching from session-1 to session-2 opens 0 extra job/list streams.
    stopRows1()
    const stopRows2 = ctx.jobs.watchRows('session-2' as SessionId)
    await flush()
    expect(rowsCalls).toEqual([{}])
    stopRows2()
    stopObserve()
    await flush()
    expect(ctx.jobs.state.getSnapshot()).toEqual({ rows: {}, observed: {} })
  })

  it('uses per-session job/list streams for restricted LiveShare viewers without global job/list authority', async () => {
    const ctx = new Context()
    contexts.add(ctx)
    const rowsCalls: unknown[] = []
    const connection: ConnectionHandle = {
      interactions: 'answer',
      openWebSocket: () => { throw new Error('unexpected WebSocket') },
      isLoopback: true,
      generation: { getSnapshot: () => ({ id: 1, host: { home: '/home/fixture' } }), subscribe: () => () => {} },
      state: { getSnapshot: () => 'connected' as const, subscribe: () => () => {} },
      rpc: { call: () => Promise.reject(new Error('unexpected generic RPC call')) },
      reconnect: () => {},
      registerGenerationSource: () => () => {},
      start: () => ({ stop: () => {} }),
    }
    const job = {
      list: (request: unknown) => {
        rowsCalls.push(request)
        return (async function* (): AsyncGenerator<JobListFrame> {})()
      },
      follow: () => (async function* (): AsyncGenerator<JobFollowFrame> {})(),
      kill: async () => ({ ok: true as const, value: { outcome: 'requested' as const } }),
    }
    // LiveShare viewer: whenAccess('job/list', ...) does not grant global access.
    ctx.reflect.provide('remoteAccess', { whenAccess: () => () => {} })
    ctx.reflect.provide('remote', {
      $stream: <Item>(options: RemoteStreamOptions<Item>) => new RemoteStream(connection, options),
      job,
    })
    ctx.reflect.provide('remote.job', job)
    await ctx.plugin(JobClient)
    const stop = ctx.jobs.watchRows('shared-session' as SessionId)
    await flush()
    expect(rowsCalls).toEqual([{ sessionId: 'shared-session' }])
    stop()
  })

  it('prewarms the single global job feed at boot when owner remoteAccess is ready so the first session switch opens 0 streams', async () => {
    const ctx = new Context()
    contexts.add(ctx)
    const rowsCalls: unknown[] = []
    const connection: ConnectionHandle = {
      interactions: 'answer',
      openWebSocket: () => { throw new Error('unexpected WebSocket') },
      isLoopback: true,
      generation: { getSnapshot: () => ({ id: 1, host: { home: '/home/fixture' } }), subscribe: () => () => {} },
      state: { getSnapshot: () => 'connected' as const, subscribe: () => () => {} },
      rpc: { call: () => Promise.reject(new Error('unexpected generic RPC call')) },
      reconnect: () => {},
      registerGenerationSource: () => () => {},
      start: () => ({ stop: () => {} }),
    }
    const job = {
      list: (request: unknown, signal?: AbortSignal) => {
        rowsCalls.push(request)
        return (async function* (): AsyncGenerator<JobListFrame> {
          yield { type: 'rows', jobs: [] }
          await new Promise<void>((resolve) => {
            if (signal?.aborted) { resolve(); return }
            signal?.addEventListener('abort', () => { resolve() }, { once: true })
          })
        })()
      },
      follow: () => (async function* (): AsyncGenerator<JobFollowFrame> {})(),
      kill: async () => ({ ok: true as const, value: { outcome: 'requested' as const } }),
    }
    ctx.reflect.provide('remoteAccess', {
      whenAccess: (_action: string, cb: () => () => void) => cb(),
    })
    ctx.reflect.provide('remote', {
      $stream: <Item>(options: RemoteStreamOptions<Item>) => new RemoteStream(connection, options),
      job,
    })
    ctx.reflect.provide('remote.job', job)
    await ctx.plugin(JobClient)
    await flush()
    // Mounting the service does not eagerly issue job/list RPCs until explicitly prewarmed or watched.
    expect(rowsCalls).toEqual([])
    ctx.jobs.prewarmGlobalFeed?.()
    await flush()
    // Global feed opens once when prewarmed.
    expect(rowsCalls).toEqual([{}])
    // Switching across sessions opens 0 additional job/list streams.
    const stop1 = ctx.jobs.watchRows('session-1' as SessionId)
    stop1()
    const stop2 = ctx.jobs.watchRows('session-2' as SessionId)
    await flush()
    expect(rowsCalls).toEqual([{}])
    stop2()
  })

  it('forwards a kill to the job namespace with the row\'s session', async () => {
    const { ctx, killCalls } = await mount()
    await expect(ctx.jobs.kill('session-1' as SessionId, 'bash-1' as never))
      .resolves.toEqual({ ok: true, value: { outcome: 'requested' } })
    expect(killCalls).toEqual([{ sessionId: 'session-1', jobId: 'bash-1' }])
  })
})
