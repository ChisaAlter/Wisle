import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { createScope } from '@deepseek-ai/dsh-api-session-controller/client'
import { ProjectionValueStore } from '@deepseek-ai/dsh-api-session-controller/src/client/sessions/projection-store.ts'
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session/types'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { RemoteError, TestRemote } from '@deepseek-ai/dsh-client-test-runtime'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import type { ModelSelection } from '@deepseek-ai/dsh-agent/types'
import { ModelDirectoryResolver } from '../src/client/service.ts'
import {
  modelErrorMessageKey, modelSourceKey, type EnvRegistryLike, type RelayBridge, type RelayModelEntry,
} from '../src/client/model-source.ts'
import { en, zh } from '../src/client/locales.ts'

const sid = (value: string): SessionId => value as SessionId

function catalogOf(provider: string, models: readonly string[], defaultModel = models[0]!): ModelCatalog {
  return {
    default: { provider, model: defaultModel },
    routableProviders: [provider],
    groups: [{ id: provider, name: `Group ${provider}`, models: models.map(id => ({ id, name: `Label ${id}` })) }],
    failures: [],
  }
}

interface BenchOptions {
  envRegistry: EnvRegistryLike
  summaries: Record<string, { target: { targetKey: string; kind?: string; nativeSessionId?: string } }>
  nativeSessionIds?: Record<string, string>
  relayBridge?: RelayBridge | null
  hostCatalog?: ModelCatalog
  selectSpy?: ReturnType<typeof vi.fn>
}

function makeBench(options: BenchOptions) {
  const ctx = new Context()
  const projections = new Map<SessionId, ProjectionValueStore>()
  const bindings = new Map<SessionId, Record<string, unknown>>()
  const scopes = new Map<SessionId, Context>()
  let selected: ModelSelection | null = null
  let seq = 0

  const localSessionSelect = options.selectSpy ?? vi.fn(async (payload: {
    sessionId: SessionId
    provider: string
    model: string
    reasoningEffort?: string
  }) => {
    selected = { provider: payload.provider, model: payload.model }
    projections.get(payload.sessionId)?.apply('modelSelection', { lastUsed: null, next: selected }, SessionSeq(++seq))
    return { ok: true as const, value: { selected } }
  })
  const modelsRemote = {
    catalog: vi.fn(async () => ({ ok: true as const, value: options.hostCatalog ?? catalogOf('local-p', ['local-m1']) })),
  }
  const sessionRemote = { selectModel: localSessionSelect }
  const subagentRemote = { selectModelByUser: vi.fn() }
  Object.assign(new TestRemote(ctx), { session: sessionRemote, subagents: subagentRemote, models: modelsRemote })
  ctx.reflect.provide('remote.models', modelsRemote)
  ctx.provide('remote.session', sessionRemote)
  ctx.provide('remote.subagents', subagentRemote)

  ctx.provide('sessions', {
    list: { getSnapshot: () => ({ byId: options.summaries }) },
    scope: (id: SessionId) => scopes.get(id),
    binding: (id: SessionId) => bindings.get(id),
    subagentAddress: () => undefined,
  })
  const localeRuntime = new LocaleRuntime(ctx)
  localeRuntime.setLocale('zh')
  localeRuntime.register('model', { zh, en })
  ctx.provide('locale', localeRuntime)

  const mint = (key: string, next: ModelSelection | null = null) => {
    const id = sid(key)
    const handle = createScope(ctx, id)
    scopes.set(id, handle.ctx)
    const projection = new ProjectionValueStore()
    projection.apply('modelSelection', { lastUsed: null, next }, SessionSeq(0))
    projections.set(id, projection)
    const binding = {
      sessionId: id,
      session: {
        sessionId: id,
        getSnapshot: () => ({ blank: false }),
        projections: { faceOf: (name: string) => projection.faceOf(name) },
      },
      ctx: handle.ctx,
    }
    bindings.set(id, binding)
    return id
  }

  const envRegistryWithNative: EnvRegistryLike = {
    ...options.envRegistry,
    nativeSessionId: (key: string) => options.nativeSessionIds?.[key] ?? null,
  }
  const resolver = new ModelDirectoryResolver(ctx, {
    envRegistry: envRegistryWithNative,
    ...(options.relayBridge !== undefined ? { relayBridge: options.relayBridge } : {}),
  })

  return {
    ctx,
    resolver,
    mint,
    localSessionSelect,
    modelsRemote,
    scopeDisposer: () => {},
  }
}

describe('peer session model routing through ModelDirectoryResolver', () => {
  it('loads peer catalog from source via session/modelCatalog and selects on source with native sessionId', async () => {
    const sourceCatalog = catalogOf('mac-local', ['mac-m1', 'mac-m2'], 'mac-m1')
    const rpcCalls: Array<{ channel: string; endpoint: string; payload: unknown }> = []
    const envClient = {
      rpc: {
        call: vi.fn(async (channel: string, endpoint: string, payload: unknown) => {
          rpcCalls.push({ channel, endpoint, payload })
          if (endpoint === 'session/modelCatalog') {
            return { ok: true, value: { models: sourceCatalog, permissionPresets: { presets: [] } } }
          }
          if (endpoint === 'session/selectModel') return { ok: true, value: { selected: { provider: 'mac-local', model: 'mac-m2' } } }
          throw new Error(`unexpected ${endpoint}`)
        }),
      },
      fetchModelCatalog: vi.fn(async () => catalogOf('sandbox', ['od/sandbox-only'])),
    }
    const b = makeBench({
      summaries: { clientPeer: { target: { targetKey: 'space-tk', kind: 'peer-device', nativeSessionId: 'peer~mch_mac~sess-native' } } },
      nativeSessionIds: { clientPeer: 'peer~mch_mac~sess-native' },
      envRegistry: { get: (key: string) => (key === 'space-tk' ? envClient : undefined) },
    })

    const dir = b.resolver.directoryFor(mintIn(b, 'clientPeer'))
    await dir.load()
    expect(dir.store.getSnapshot().groups.map(g => g.models.map(m => m.id))).toEqual([['mac-m1', 'mac-m2']])
    expect(dir.store.getSnapshot().sources?.[modelSourceKey('mac-local', 'mac-m2')]).toMatchObject({
      kind: 'peer-source', available: true,
    })
    expect(envClient.fetchModelCatalog).not.toHaveBeenCalled()
    expect(b.modelsRemote.catalog).toHaveBeenCalledTimes(1)
    const catalogCall = rpcCalls.find(c => c.endpoint === 'session/modelCatalog')
    expect(catalogCall?.channel).toBe('/api')
    const catPayload = catalogCall?.payload as { args: { request: { sessionId: string } } }
    expect(catPayload.args.request.sessionId).toBe('peer~mch_mac~sess-native')

    const selected = await dir.select({ provider: 'mac-local', model: 'mac-m2' })
    expect(selected.ok).toBe(true)
    const selectCall = rpcCalls.find(c => c.endpoint === 'session/selectModel')
    const selectPayload = selectCall?.payload as { args: { request: { sessionId: string; model: string } } }
    expect(selectPayload.args.request.sessionId).toBe('peer~mch_mac~sess-native')
    expect(selectPayload.args.request.model).toBe('mac-m2')
    expect(b.localSessionSelect).not.toHaveBeenCalled()
    b.scopeDisposer()
  })

  it('isolates model catalog caches across peer machines, cloud space and local targets', async () => {
    const fetches: Record<string, number> = {}
    const clients = {
      'space-tk': {
        rpc: {
          call: vi.fn(async (_ch: string, endpoint: string, payload: unknown) => {
            if (endpoint !== 'session/modelCatalog') throw new Error('unexpected')
            const sidArg = (payload as { args: { request: { sessionId: string } } }).args.request.sessionId
            const machine = sidArg.split('~')[1]!
            fetches[machine] = (fetches[machine] ?? 0) + 1
            return { ok: true, value: { models: catalogOf(`${machine}-provider`, [`${machine}-model`]) } }
          }),
        },
        fetchModelCatalog: async () => catalogOf('od', ['od/cloud-model']),
      },
      'cloud-tk': {
        fetchModelCatalog: async () => catalogOf('od', ['od/cloud-model']),
      },
    }
    const registry: EnvRegistryLike = {
      get: (key: string) => key === 'space-tk' ? clients['space-tk'] : key === 'cloud-tk' ? clients['cloud-tk'] : undefined,
    }
    const b = makeBench({
      hostCatalog: catalogOf('local-p', ['local-model']),
      envRegistry: registry,
      summaries: {
        peerA1: { target: { targetKey: 'space-tk', nativeSessionId: 'peer~mch_a~s1' } },
        peerA2: { target: { targetKey: 'space-tk', nativeSessionId: 'peer~mch_a~s2' } },
        peerB: { target: { targetKey: 'space-tk', nativeSessionId: 'peer~mch_b~s3' } },
        spaceS: { target: { targetKey: 'cloud-tk', nativeSessionId: 'cloud-s1' } },
        localS: { target: { targetKey: 'local' } },
      },
      nativeSessionIds: {
        peerA1: 'peer~mch_a~s1', peerA2: 'peer~mch_a~s2', peerB: 'peer~mch_b~s3',
      },
    })
    for (const key of ['peerA1', 'peerA2', 'peerB', 'spaceS', 'localS']) mintIn(b, key)

    const [a1, a2, bb, cloud, local] = ['peerA1', 'peerA2', 'peerB', 'spaceS', 'localS'].map(k => b.resolver.directoryFor(sid(k)))
    await Promise.all([a1!.load(), a2!.load(), bb!.load(), cloud!.load(), local!.load()])

    expect(a1!.store.getSnapshot().groups[0]?.models[0]?.id).toBe('mch_a-model')
    expect(a2!.store.getSnapshot().groups[0]?.models[0]?.id).toBe('mch_a-model')
    expect(bb!.store.getSnapshot().groups[0]?.models[0]?.id).toBe('mch_b-model')
    expect(cloud!.store.getSnapshot().groups[0]?.models[0]?.id).toBe('od/cloud-model')
    expect(local!.store.getSnapshot().groups[0]?.models[0]?.id).toBe('local-model')
    expect(fetches).toEqual({ mch_a: 1, mch_b: 1 })
    expect(b.modelsRemote.catalog).toHaveBeenCalledTimes(1)

    b.resolver.disconnectTarget('space-tk')
    expect(a2!.store.getSnapshot().groups).toEqual([])
    await a1!.load()
    expect(fetches.mch_a).toBe(2)
    expect(a2!.store.getSnapshot().groups[0]?.models[0]?.id).toBe('mch_a-model')
    expect(local!.store.getSnapshot().groups[0]?.models[0]?.id).toBe('local-model')
    b.scopeDisposer()
  })

  it('maps masked INTERNAL_ERROR model-unavailable and source offline without leaking codes or stacks', async () => {
    const selectResponses: Array<{ ok: boolean; error?: unknown; value?: unknown }> = []
    const envClient = {
      rpc: {
        call: vi.fn(async (_ch: string, endpoint: string) => {
          if (endpoint === 'session/modelCatalog') {
            return { ok: true, value: { models: catalogOf('src', ['m1']), permissionPresets: {} } }
          }
          const next = selectResponses.shift()!
          return next
        }),
      },
    }
    const b = makeBench({
      envRegistry: { get: () => envClient },
      summaries: { p1: { target: { targetKey: 'space-tk', nativeSessionId: 'peer~mch_x~orig' } } },
      nativeSessionIds: { p1: 'peer~mch_x~orig' },
    })
    const dir = b.resolver.directoryFor(mintIn(b, 'p1'))
    await dir.load()

    selectResponses.push({
      ok: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Select an available model before sending a message.',
        details: { rawCode: 'session/model-unavailable' },
      },
    })
    const missing = await dir.select({ provider: 'src', model: 'm2' })
    expect(missing.ok).toBe(false)
    expect(dir.store.getSnapshot().errorKind).toBe('model-unavailable')
    const missingKey = modelErrorMessageKey(dir.store.getSnapshot().errorKind!, { isPeer: true })
    expect(zh[missingKey]).toBe('该模型在来源设备上不可用。')
    expect(en[missingKey]).toBe('This model isn’t available on the source device.')

    selectResponses.push({
      ok: false,
      error: { code: 'peer/offline', message: 'Target shared device is offline', details: {} },
    })
    const offline = await dir.select({ provider: 'src', model: 'm1' })
    expect(offline.ok).toBe(false)
    expect(dir.store.getSnapshot().errorKind).toBe('source-offline')
    expect(zh[modelErrorMessageKey('source-offline')]).toBe('来源设备当前离线')
    expect(dir.store.getSnapshot().error).not.toContain('INTERNAL_ERROR')
    expect(dir.store.getSnapshot().error).not.toContain('\n')
    b.scopeDisposer()
  })

  it('exposes source-offline catalog state cleanly when source machine is offline at load time', async () => {
    const envClient = {
      rpc: {
        call: vi.fn(async () => ({
          ok: false,
          error: { code: 'peer/offline', message: 'Target shared device is offline', details: { originMachineId: 'mch_off' } },
        })),
      },
    }
    const b = makeBench({
      envRegistry: { get: () => envClient },
      summaries: { p1: { target: { targetKey: 'space-tk', nativeSessionId: 'peer~mch_off~s' } } },
      nativeSessionIds: { p1: 'peer~mch_off~s' },
    })
    const dir = b.resolver.directoryFor(mintIn(b, 'p1'))
    await expect(dir.load()).rejects.toThrow()
    const snap = dir.store.getSnapshot()
    expect(snap.status).toBe('error')
    expect(snap.errorKind).toBe('source-offline')
    expect(snap.error).not.toContain('INTERNAL_ERROR')
    expect(zh[modelErrorMessageKey(snap.errorKind!, { isPeer: true })]).toBe('来源设备当前离线')
    b.scopeDisposer()
  })

  it('routes local cloud-vault models locally, relays via Seam C route resolver, and hides internal relay groups', async () => {
    const hostCatalog: ModelCatalog = {
      default: { provider: 'deepseek-official', model: 'local-1' },
      routableProviders: ['deepseek-official'],
      groups: [
        { id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'local-1', name: 'Local 1' }] },
        { id: 'wisle-vault-a1', name: 'Cloud Vault', models: [{ id: 'vault-net', name: 'Vault Net' }] },
        { id: 'wisle-relay-dev9', name: 'Internal Relay', models: [{ id: 'magpie/q', name: 'Internal Q' }] },
      ],
      failures: [],
    }
    const resolveRoute = vi.fn(async () => ({ provider: 'wisle-relay-dev9', model: 'magpie/q' }))
    const listRelay = vi.fn(async (): Promise<RelayModelEntry[]> => [
      { execution: 'relay', relayKey: 'dev9:magpie:magpie/q', sourceDeviceId: 'dev9', modelId: 'magpie/q', label: 'Qwen (Relay)', deviceName: 'Studio PC' },
      { execution: 'relay', relayKey: 'dev9:magpie:off', sourceDeviceId: 'dev9', modelId: 'off', label: 'Offline Model', online: false },
    ])
    const b = makeBench({
      hostCatalog,
      envRegistry: {},
      relayBridge: { list: listRelay, resolveHarnessRoute: resolveRoute },
      summaries: { local1: { target: { targetKey: 'local' } } },
    })
    await b.resolver.refreshRelayModels(true)
    const id = mintIn(b, 'local1')
    const dir = b.resolver.directoryFor(id)
    await dir.load()

    const groupIds = dir.store.getSnapshot().groups.map(g => g.id)
    expect(groupIds).toEqual(['deepseek-official', 'wisle-vault-a1', 'wisle-model-relay:dev9'])
    expect(groupIds).not.toContain('wisle-relay-dev9')
    expect(dir.store.getSnapshot().sources?.['wisle-vault-a1\u0000vault-net']).toMatchObject({ kind: 'cloud-vault', available: true })

    const vaultResult = await dir.select({ provider: 'wisle-vault-a1', model: 'vault-net' })
    expect(vaultResult.ok).toBe(true)
    expect(b.localSessionSelect).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: id, provider: 'wisle-vault-a1', model: 'vault-net' }))
    expect(resolveRoute).not.toHaveBeenCalled()

    const relayResult = await dir.select({ provider: 'wisle-model-relay:dev9', model: 'magpie/q' })
    expect(relayResult.ok).toBe(true)
    expect(resolveRoute).toHaveBeenCalledTimes(1)
    expect(b.localSessionSelect).toHaveBeenLastCalledWith(expect.objectContaining({ provider: 'wisle-relay-dev9', model: 'magpie/q' }))
    expect(dir.store.getSnapshot().current).toMatchObject({ provider: 'wisle-model-relay:dev9', model: 'magpie/q' })
    expect(dir.store.getSnapshot().routable).toBe(true)

    const offlineResult = await dir.select({ provider: 'wisle-model-relay:dev9', model: 'off' })
    expect(offlineResult.ok).toBe(false)
    expect(dir.store.getSnapshot().errorKind).toBe('source-offline')
    expect(resolveRoute).toHaveBeenCalledTimes(1)
    b.scopeDisposer()
  })

  it('keeps local model-unavailable copy distinct from peer source model-unavailable copy', async () => {
    const localSelect = vi.fn(async () => ({
      ok: false as const,
      error: new RemoteError('session/model-unavailable', 'Model missing locally', { provider: 'od', model: 'cloud-only' }),
    }))
    const b = makeBench({
      envRegistry: {},
      selectSpy: localSelect,
      summaries: { local1: { target: { targetKey: 'local' } } },
    })
    const id = mintIn(b, 'local1')
    const dir = b.resolver.directoryFor(id)
    await dir.load()
    const result = await dir.select({ provider: 'od', model: 'cloud-only' })
    expect(result.ok).toBe(false)
    expect(dir.store.getSnapshot().errorKind).toBe('model-unavailable')
    expect(zh[modelErrorMessageKey(dir.store.getSnapshot().errorKind!, { isPeer: false })]).toBe('该模型在当前设备不可用。')
    b.scopeDisposer()
  })

  it('does not attach requester-local relay rows to remote cloud session catalogs', async () => {
    const listRelay = vi.fn(async (): Promise<RelayModelEntry[]> => [
      { execution: 'relay', relayKey: 'rk-cloud-check', sourceDeviceId: 'dev-local', modelId: 'm-relay', label: 'Local Relay' },
    ])
    const b = makeBench({
      hostCatalog: catalogOf('local-p', ['local-only']),
      envRegistry: {
        get: (key: string) => key === 'cloud-tk' ? { fetchModelCatalog: async () => catalogOf('cloud-prov', ['cloud-model']) } : undefined,
      },
      relayBridge: {
        list: listRelay,
        resolveHarnessRoute: async () => ({ provider: 'wisle-relay-local', model: 'm-relay' }),
      },
      summaries: { cloudS: { target: { targetKey: 'cloud-tk', kind: 'primary-cloud' } } },
    })
    await b.resolver.refreshRelayModels(true)
    const id = mintIn(b, 'cloudS')
    const dir = b.resolver.directoryFor(id)
    await dir.load()
    const snap = dir.store.getSnapshot()
    expect(snap.groups.map(g => g.id)).toEqual(['cloud-prov'])
    expect(snap.groups.some(g => g.id.startsWith('wisle-model-relay:'))).toBe(false)
  })

  it('keeps unresolved restored native relay routes without guessing a source device by model id', async () => {
    const nativeB = { provider: 'wisle-relay-nativeB', model: 'shared-model' }
    const b = makeBench({
      hostCatalog: catalogOf('local-p', ['local-m1']),
      envRegistry: {},
      relayBridge: {
        list: async () => [
          { execution: 'relay', relayKey: 'rk-a', sourceDeviceId: 'devA', modelId: 'shared-model', label: 'A Model', deviceName: 'Device A' },
          { execution: 'relay', relayKey: 'rk-b', sourceDeviceId: 'devB', modelId: 'shared-model', label: 'B Model', deviceName: 'Device B' },
        ],
        resolveHarnessRoute: async () => nativeB,
      },
      summaries: { localRestored: { target: { targetKey: 'local' } } },
    })
    await b.resolver.refreshRelayModels(true)
    b.mint('localRestored', nativeB)
    const dir = b.resolver.directoryFor(sid('localRestored'))
    await dir.load()
    expect(dir.store.getSnapshot().current).toEqual(nativeB)
    expect(dir.store.getSnapshot().current?.provider).not.toBe('wisle-model-relay:devA')
  })

  it('abandons a relay route resolution superseded by resetConnected before calling selectModel', async () => {
    const deferred = Promise.withResolvers<{ provider: string; model: string }>()
    const b = makeBench({
      hostCatalog: catalogOf('local-p', ['local-1']),
      envRegistry: {},
      relayBridge: {
        list: async () => [
          { execution: 'relay', relayKey: 'rk-stale', sourceDeviceId: 'dev1', modelId: 'm-relay', label: 'Relay M' },
        ],
        resolveHarnessRoute: () => deferred.promise,
      },
      summaries: { local1: { target: { targetKey: 'local' } } },
    })
    await b.resolver.refreshRelayModels(true)
    const id = mintIn(b, 'local1')
    const dir = b.resolver.directoryFor(id)
    await dir.load()

    const stalePromise = dir.select({ provider: 'wisle-model-relay:dev1', model: 'm-relay' })
    dir.resetConnected()
    const fresh = await dir.select({ provider: 'local-p', model: 'local-1' })
    expect(fresh.ok).toBe(true)
    deferred.resolve({ provider: 'wisle-relay-stale', model: 'm-relay' })
    const staleResult = await stalePromise
    expect(staleResult.ok).toBe(true)

    expect(b.localSessionSelect).toHaveBeenCalledTimes(1)
    expect(b.localSessionSelect).toHaveBeenCalledWith(expect.objectContaining({ provider: 'local-p', model: 'local-1' }))
    expect(dir.store.getSnapshot().current).toMatchObject({ provider: 'local-p', model: 'local-1' })
  })
})

function mintIn(bench: Awaited<ReturnType<typeof makeBench>>, key: string): SessionId {
  return bench.mint(key)
}
