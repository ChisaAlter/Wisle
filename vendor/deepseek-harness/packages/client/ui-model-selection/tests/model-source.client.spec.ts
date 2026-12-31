import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import { describe, expect, it, vi } from 'vitest'
import {
  buildRelayCatalogSlice, classifyModelError, createDefaultRelayBridge, fetchPeerSessionCatalog,
  isCatalogKeyForTarget, modelCloudBadgeKind, modelErrorMessageKey, modelSourceKey, nativeModelSources,
  parsePeerSessionAddress, resolveSessionModelOrigin, selectPeerSessionModel, unwrapSessionModelCatalog,
  withoutInternalRelayGroups, type SessionModelOrigin,
} from '../src/client/model-source.ts'
import { en, zh } from '../src/client/locales.ts'

const sampleCatalog = (model: string): ModelCatalog => ({
  default: { provider: 'src', model },
  routableProviders: ['src'],
  groups: [{ id: 'src', name: 'Source Provider', models: [{ id: model, name: `Name ${model}` }] }],
  failures: [],
})

const peerOrigin = (machineId = 'mch_a'): Extract<SessionModelOrigin, { kind: 'peer' }> => ({
  kind: 'peer',
  targetKey: 'space-tk',
  catalogKey: `space-tk\u0000peer:${machineId}`,
  machineId,
  sessionAddress: `peer~${machineId}~local-sess`,
})

describe('model source origin resolution', () => {
  it('parses strict peer~ addresses and rejects malformed or non-peer ids', () => {
    expect(parsePeerSessionAddress('peer~mch_1~sess-1')).toEqual({ machineId: 'mch_1', localRawId: 'sess-1' })
    expect(parsePeerSessionAddress('peer~mch_1~ws~sess')).toEqual({ machineId: 'mch_1', localRawId: 'ws~sess' })
    for (const bad of ['peer~', 'peer~m~', 'peer~~s', 'peer~mch\n~s', 'a'.repeat(64), 'cloud:sp:peer~x~y', '', null, 42]) {
      expect(parsePeerSessionAddress(bad)).toBeNull()
    }
  })

  it('derives peer origin from native summary session id before client id and isolates cache keys by machine', () => {
    const bySummary = resolveSessionModelOrigin({
      sessionId: 'renderer-sha256',
      targetKey: 'space-tk',
      summary: { target: { nativeSessionId: 'peer~mch_a~local-1' } },
      registryNativeSessionId: 'peer~mch_b~other',
    })
    expect(bySummary).toMatchObject({ kind: 'peer', machineId: 'mch_a', sessionAddress: 'peer~mch_a~local-1' })

    const byRegistry = resolveSessionModelOrigin({
      sessionId: 'renderer-sha256',
      targetKey: 'space-tk',
      summary: { target: { nativeSessionId: 'not-a-peer-id' } },
      registryNativeSessionId: 'peer~mch_b~local-2',
    })
    expect(byRegistry).toMatchObject({ kind: 'peer', machineId: 'mch_b' })

    const bySessionId = resolveSessionModelOrigin({
      sessionId: 'peer~mch_c~direct',
      targetKey: 'space-tk',
    })
    expect(bySessionId).toMatchObject({ kind: 'peer', machineId: 'mch_c', sessionAddress: 'peer~mch_c~direct' })

    if (bySummary.kind !== 'peer' || byRegistry.kind !== 'peer' || bySessionId.kind !== 'peer') {
      throw new Error('expected all three to be peer origins')
    }
    expect(bySummary.catalogKey).not.toBe(byRegistry.catalogKey)
    expect(bySummary.catalogKey).not.toBe('space-tk')
    expect(isCatalogKeyForTarget(bySummary.catalogKey, 'space-tk')).toBe(true)
    expect(isCatalogKeyForTarget(bySummary.catalogKey, 'local')).toBe(false)

    const localOrigin = resolveSessionModelOrigin({ sessionId: 's-local', targetKey: 'local' })
    expect(localOrigin).toEqual({ kind: 'target', targetKey: 'local', catalogKey: 'local' })
  })
})

describe('peer session/modelCatalog and session/selectModel transport', () => {
  it('unwraps both Wisle-Cloud host.session.catalog envelopes and direct ModelCatalog shapes', () => {
    const direct = sampleCatalog('m1')
    expect(unwrapSessionModelCatalog({ ok: true, value: direct })).toEqual(direct)
    expect(unwrapSessionModelCatalog({ ok: true, value: { models: direct, permissionPresets: { presets: [] } } })).toEqual(direct)
    expect(unwrapSessionModelCatalog(direct)).toEqual(direct)
    expect(() => unwrapSessionModelCatalog({ ok: true, value: { models: null } })).toThrow()
    expect(() => unwrapSessionModelCatalog({ ok: false, error: { code: 'peer/offline', message: 'Target shared device is offline' } }))
      .toThrow('Target shared device is offline')
  })

  it('requests session/modelCatalog with both sessionId carriers and never calls sandbox models/catalog', async () => {
    const call = vi.fn(async (_channel: string, endpoint: string, _payload?: unknown) => {
      if (endpoint === 'session/modelCatalog') {
        return { ok: true, value: { models: sampleCatalog('source-m'), permissionPresets: {} } }
      }
      throw new Error(`unexpected endpoint ${endpoint}`)
    })
    const registry = { get: (key: string) => (key === 'space-tk' ? { rpc: { call } } : null) }
    const origin = peerOrigin('mch_win')
    const result = await fetchPeerSessionCatalog(origin, registry)
    expect(result.groups[0]?.models[0]?.id).toBe('source-m')
    expect(call).toHaveBeenCalledTimes(1)
    expect(call.mock.calls[0]?.[1]).toBe('session/modelCatalog')
    const payload = call.mock.calls[0]?.[2] as { args: { sessionId: string; request: { sessionId: string } } }
    expect(payload.args.sessionId).toBe(origin.sessionAddress)
    expect(payload.args.request.sessionId).toBe(origin.sessionAddress)
  })

  it('executes peer selectModel on the owning space target with native session id', async () => {
    const call = vi.fn(async (_channel: string, _endpoint: string, _payload?: unknown) => ({ ok: true, value: { selected: { provider: 'p', model: 'm' } } }))
    const registry = { get: () => ({ rpc: { call } }) }
    const result = await selectPeerSessionModel(peerOrigin('mch_mac'), { provider: 'p', model: 'm', reasoningEffort: 'high' }, registry)
    expect(result.ok).toBe(true)
    expect(call.mock.calls[0]?.[1]).toBe('session/selectModel')
    const payload = call.mock.calls[0]?.[2] as { args: { request: { sessionId: string; provider: string } } }
    expect(payload.args.request.sessionId).toBe('peer~mch_mac~local-sess')
    expect(payload.args.request.provider).toBe('p')
  })

  it('maps source model-unavailable masked as INTERNAL_ERROR and peer offline to clean semantic failures', async () => {
    const unavailableRegistry = {
      get: () => ({
        rpc: {
          call: async () => ({
            ok: false,
            error: {
              code: 'INTERNAL_ERROR',
              message: 'Select an available model before sending a message.',
              details: { rawCode: 'session/model-unavailable' },
            },
          }),
        },
      }),
    }
    const unavailable = await selectPeerSessionModel(peerOrigin(), { provider: 'od', model: 'x' }, unavailableRegistry)
    expect(unavailable.ok).toBe(false)
    if (!unavailable.ok) {
      expect(unavailable.error.code).not.toBe('INTERNAL_ERROR')
      expect(classifyModelError(unavailable.error).kind).toBe('model-unavailable')
    }

    const offlineRegistry = {
      get: () => ({
        rpc: {
          call: async () => ({
            ok: false,
            error: { code: 'peer/offline', message: 'Target shared device is offline', details: {} },
          }),
        },
      }),
    }
    const offline = await selectPeerSessionModel(peerOrigin(), { provider: 'p', model: 'm' }, offlineRegistry)
    expect(offline.ok).toBe(false)
    if (!offline.ok) {
      expect(classifyModelError(offline.error).kind).toBe('source-offline')
    }

    const throwingRegistry = { get: () => ({ rpc: { call: async () => { throw new Error('socket hang up\n    at tls.js:1') } } }) }
    const thrown = await selectPeerSessionModel(peerOrigin(), { provider: 'p', model: 'm' }, throwingRegistry)
    expect(thrown.ok).toBe(false)
    if (!thrown.ok) expect(thrown.error.message).not.toContain('at ')
  })
})

describe('error classification and concise localized copy', () => {
  it('classifies offline, timeout, model-unavailable, writer-held and unknown codes accurately', () => {
    expect(classifyModelError({ code: 'INTERNAL_ERROR', details: { rawCode: 'session/model-unavailable' } }).kind)
      .toBe('model-unavailable')
    expect(classifyModelError(new Error('Select an available model before sending a message.')).kind).toBe('model-unavailable')
    for (const code of ['peer/offline', 'PEER_OFFLINE', 'DEVICE_OFFLINE', 'MODEL_SOURCE_OFFLINE', 'target/offline']) {
      expect(classifyModelError({ code, message: code }).kind).toBe('source-offline')
    }
    expect(classifyModelError({ code: 'MODEL_RELAY_TIMEOUT' }).kind).toBe('timeout')
    expect(classifyModelError({ code: 'session/writer-held' }).kind).toBe('session-in-use')
    expect(classifyModelError({ code: 'MODEL_RELAY_UNAVAILABLE' }).kind).toBe('relay-unavailable')
    expect(classifyModelError(new Error('ECONNRESET'), { operation: 'load' }).kind).toBe('catalog-unavailable')
    expect(classifyModelError(new Error('ECONNRESET'), { operation: 'select' }).kind).toBe('generic')
  })

  it('maps every failure kind to clean zh/en strings with no INTERNAL_ERROR, raw code or placeholder', () => {
    const cases: Array<{ kind: Parameters<typeof modelErrorMessageKey>[0]; opts?: { isPeer?: boolean; operation?: 'load' | 'select' } }> = [
      { kind: 'source-offline' },
      { kind: 'model-unavailable', opts: { isPeer: false } },
      { kind: 'model-unavailable', opts: { isPeer: true } },
      { kind: 'session-in-use' },
      { kind: 'timeout' },
      { kind: 'relay-unavailable' },
      { kind: 'catalog-unavailable', opts: { isPeer: true } },
      { kind: 'catalog-unavailable', opts: { isPeer: false } },
      { kind: 'generic', opts: { operation: 'select' } },
    ]
    for (const entry of cases) {
      const key = modelErrorMessageKey(entry.kind, entry.opts)
      for (const text of [zh[key], en[key]]) {
        expect(text.length).toBeGreaterThan(3)
        expect(text).not.toMatch(/INTERNAL_ERROR|model-unavailable|peer\/offline|\{message\}|Error:/i)
        expect(text).not.toContain('\n')
      }
    }
    expect(zh[modelErrorMessageKey('source-offline')]).toBe('来源设备当前离线')
    expect(en[modelErrorMessageKey('source-offline')]).toBe('Source device is offline')
  })
})

describe('relay slice and bridge adapter', () => {
  it('groups relay entries by source device, deduplicates models and tracks availability', () => {
    const slice = buildRelayCatalogSlice([
      { execution: 'relay', relayKey: 'rk1', sourceDeviceId: 'dev-a', modelId: 'm1', label: 'Qwen Local', deviceName: 'Studio' },
      { execution: 'relay', relayKey: 'rk2', sourceDeviceId: 'dev-a', modelId: 'm1', label: 'Dup' },
      { execution: 'relay', relayKey: 'rk3', sourceDeviceId: 'dev-b', modelId: 'm1', label: 'Offline M1', online: false },
      { execution: 'relay', relayKey: '', sourceDeviceId: '', modelId: 'bad' },
    ], '其他设备')
    expect(slice.groups).toHaveLength(2)
    expect(slice.groups[0]).toMatchObject({ name: 'Studio', models: [{ id: 'm1', name: 'Qwen Local' }] })
    expect(slice.groups[1]).toMatchObject({ name: '其他设备', models: [{ id: 'm1', name: 'Offline M1' }] })
    const firstKey = `${slice.groups[0]!.id}\u0000m1`
    const offlineKey = `${slice.groups[1]!.id}\u0000m1`
    expect(slice.sources[firstKey]?.available).toBe(true)
    expect(slice.sources[offlineKey]?.available).toBe(false)
  })

  it('removes internal wisle-relay- native provider groups from display groups', () => {
    const groups = withoutInternalRelayGroups([
      { id: 'wisle-relay-dev1', name: 'internal', models: [{ id: 'x', name: 'x' }] },
      { id: 'wisle-vault-123', name: 'Vault', models: [{ id: 'y', name: 'y' }] },
    ])
    expect(groups.map(g => g.id)).toEqual(['wisle-vault-123'])
  })

  it('adapts preload cloudV2 modelRelay IPC methods and returns null when absent', async () => {
    expect(createDefaultRelayBridge({})).toBeNull()
    const modelRelayList = vi.fn(async () => ({
      ok: true,
      value: [{ execution: 'relay', relayKey: 'rk', sourceDeviceId: 'd1', modelId: 'mm', label: 'MM' }],
    }))
    const modelRelayResolveRoute = vi.fn(async () => ({
      ok: true, value: { provider: 'wisle-relay-x', model: 'mm' },
    }))
    const bridge = createDefaultRelayBridge({ shell: { cloudV2: { modelRelayList, modelRelayResolveRoute } } })!
    const entries = await bridge.list()
    expect(entries).toHaveLength(1)
    expect(await bridge.resolveHarnessRoute(entries[0]!)).toEqual({ provider: 'wisle-relay-x', model: 'mm' })

    const offlineBridge = createDefaultRelayBridge({
      shell: {
        cloudV2: {
          modelRelayList: async () => ({ ok: false, code: 'INTERNAL_ERROR' }),
          modelRelayResolveRoute: async () => ({ ok: false, code: 'MODEL_SOURCE_OFFLINE', message: 'offline' }),
        },
      },
    })!
    expect(await offlineBridge.list()).toEqual([])
    await expect(offlineBridge.resolveHarnessRoute({
      execution: 'relay', relayKey: 'r', sourceDeviceId: 'd', modelId: 'm', label: 'm',
    })).rejects.toMatchObject({ code: 'MODEL_SOURCE_OFFLINE' })
  })
})

describe('modelCloudBadgeKind and native source metadata', () => {
  it('marks cloud vault and other-device models while leaving local providers unbadged', () => {
    expect(modelCloudBadgeKind('deepseek-official')).toBeNull()
    expect(modelCloudBadgeKind('my-local-openai', { kind: 'local', available: true })).toBeNull()

    expect(modelCloudBadgeKind('wisle-vault-abc123')).toBe('vault')
    expect(modelCloudBadgeKind('custom-provider', { kind: 'cloud-vault', available: true })).toBe('vault')

    expect(modelCloudBadgeKind('wisle-model-relay:dev-1', { kind: 'relay', available: true })).toBe('peer')
    expect(modelCloudBadgeKind('wisle-relay-dev1')).toBe('peer')
    expect(modelCloudBadgeKind('wisle-model-relay:dev-1')).toBe('peer')
    expect(modelCloudBadgeKind('custom', {
      kind: 'relay',
      available: true,
      entry: {
        execution: 'relay', relayKey: 'k', sourceDeviceId: 'dev-1', modelId: 'm', label: 'M',
      },
    })).toBe('peer')

    expect(modelCloudBadgeKind('peer~mch_mac~provider')).toBe('peer')
    expect(modelCloudBadgeKind('ordinary-p', { kind: 'peer-source', available: true })).toBe('peer')
    expect(modelCloudBadgeKind('mac-local', undefined, true)).toBe('peer')
    expect(modelCloudBadgeKind('wisle-vault-x', { kind: 'peer-source', available: true })).toBe('vault')
  })

  it('builds peer-source metadata for peer~ groups and peer-origin catalogs without overriding vault models', () => {
    const groups = [
      { id: 'wisle-vault-a1', name: 'Cloud', models: [{ id: 'net', name: 'Net' }] },
      { id: 'peer~mch_1~prov', name: 'Peer', models: [{ id: 'p1', name: 'P1' }] },
      { id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'local', name: 'Local' }] },
    ]
    const localSources = nativeModelSources(groups)
    expect(localSources[modelSourceKey('wisle-vault-a1', 'net')]).toEqual({ kind: 'cloud-vault', available: true })
    expect(localSources[modelSourceKey('peer~mch_1~prov', 'p1')]).toEqual({ kind: 'peer-source', available: true })
    expect(localSources[modelSourceKey('deepseek-official', 'local')]).toBeUndefined()

    const peerSources = nativeModelSources(groups, { peerOrigin: true })
    expect(peerSources[modelSourceKey('deepseek-official', 'local')]).toEqual({ kind: 'peer-source', available: true })
    expect(peerSources[modelSourceKey('wisle-vault-a1', 'net')]).toEqual({ kind: 'cloud-vault', available: true })
  })
})
