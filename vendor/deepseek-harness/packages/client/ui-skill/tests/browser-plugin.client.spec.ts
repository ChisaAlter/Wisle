import { es, fr, de, ru, pt } from '../src/client/locales.ts'
/**
 * ui-skill browser half: source and keyed toolview registration +
 * locale dictionaries + source duplicate-name proof +
 * fiber-teardown removal (HMR safety) against the real InputTriggerService, then
 * the source behavior contract driven directly on the captured source with
 * real ClientSessionContext projections — sessionId addressing, the
 * session-keyed catalog cache (single-flight per key, scope-birth warm
 * prewarm, plugin-manager/changed and connection/reset clears), shared fuzzy
 * name ranking, RPC-failure
 * rejection, pick → plain-text outcome (the plain-text-reference decision:
 * .agents/notes/archived/architecture/2026-07-25-web-input-machine-and-slash-pipeline.md),
 * the synchronous
 * lexicon reads over the settled cache, and the reference codec's two
 * projections. Direct driving is deliberate: this spec owns only the
 * source's own contract.
 */
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { InputTriggerService } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import { RemoteError, TestRemote, TestSessions } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionFixture } from '@deepseek-ai/dsh-client-test-runtime'
import type { InjectParams } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { RemoteFailure } from '@deepseek-ai/dsh-api-remotes/client'
import type { ClientSessionContext, InputTriggerSource } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import { apply, inject } from '../src/client/index.ts'
import { SkillRow as SkillToolRow } from '../src/client/SkillRow.tsx'
import { SkillReference, type SkillReferenceInjected } from '../src/client/SkillReference.tsx'
import { UserTextRegistry } from '../../ui-conversation/src/client/conversation/user-text-registry.ts'

type SkillRow = { name: string; description: string; whenToUse?: string; path?: string; modelInvocable?: boolean }
type ListResult =
  | { ok: true; value: { skills: SkillRow[] } }
  | { ok: false; error: RemoteFailure }
type ListFn = (payload: object, signal?: AbortSignal) => Promise<ListResult>

interface PresentationCapture {
  slots: SlotRegistry
  dictionaries: Array<{ namespace: string; dictionaries: unknown }>
  localeDisposed: boolean
}

/** Provide the presentation registries and capture the plugin's registrations. */
function providePresentation(ctx: Context): PresentationCapture {
  const slots = new SlotRegistry(ctx)
  const userText = new UserTextRegistry(ctx)
  ctx.provide('uiConversation', { userText } as never)
  slots.register({
    name: 'root',
    children: {
      'tool.call.toolview': { kind: 'keyed', scope: 'session' },
      'conversation.user.text.node': { kind: 'keyed', scope: 'session', inline: true },
    },
  } as never, () => null)
  const capture: PresentationCapture = {
    slots,
    dictionaries: [],
    localeDisposed: false,
  }
  ctx.provide('locale', {
    register(namespace: string, dictionaries: unknown) {
      capture.dictionaries.push({ namespace, dictionaries })
      return () => { capture.localeDisposed = true }
    },
    // Minimal bound-translate fake: zh dictionary lookup, key passthrough on miss.
    bind: () => (key: string) => key === 'menu.userOnly' ? '仅手动触发' : key,
  })
  return capture
}

/** Boot the plugin over fake slash/connection faces; returns the captured source and its ctx. */
async function bench(list: ListFn, addressed?: SessionId, opening: Pick<SessionFixture, 'initialOpen' | 'snapshot'> = {}) {
  const ctx = new Context()
  const openResource = vi.fn()
  ctx.provide('sidebarRight', { openResource })
  let captured: InputTriggerSource | undefined
  ctx.provide('inputTriggers', { registerSource: (src: InputTriggerSource) => { captured = src; return () => {} } })
  const sessions = new TestSessions(async (action) => { await action() }, ctx)
  ctx.provide('sessions', sessions)
  onTestFinished(async () => {
    await sessions.disposeScopes()
    await ctx.fiber.dispose()
  })
  for (const id of ['s1', 's2', 'preview', 'first', 'second', 'child']) {
    await sessions.add({ id, ...opening })
    sessions.retainFor(ctx, id === addressed
      ? { parentSessionId: sid('parent'), childSessionId: addressed, mode: 'continuable' }
      : sid(id))
  }
  const remote = new TestRemote(ctx, { skills: { list } })
  const presentation = providePresentation(ctx)
  const fiber = ctx.plugin({ inject: [...inject], apply })
  onTestFinished(async () => { await fiber.dispose() })
  await fiber.await()
  return { ctx, source: captured!, remote, fiber, openResource, sessions, presentation }
}

const CATALOG: SkillRow[] = [
  { name: 'commit-helper', description: 'commit flow', modelInvocable: true },
  { name: 'code-review', description: 'review flow', whenToUse: 'reviews', modelInvocable: true },
  { name: 'deploy', description: 'deploy flow', modelInvocable: true },
]

const listOk = (skills: SkillRow[]): ListFn => () => Promise.resolve({ ok: true as const, value: { skills } })

/** Counting fake: records payloads, resolves the shared catalog. */
function countingList(skills: SkillRow[] = CATALOG) {
  const payloads: object[] = []
  const list: ListFn = (payload) => {
    payloads.push(payload)
    return listOk(skills)(payload)
  }
  return { list, payloads }
}

const sid = (id: string) => id as SessionId

const proj = (id: string): ClientSessionContext => ({ sessionId: sid(id) })

const req = (query: string, signal?: AbortSignal) =>
  ({ query, position: 'leading' as const, drilled: false, signal: signal ?? new AbortController().signal })

describe('apply', () => {
  it('declares the services it binds', () => {
    expect(inject).toEqual(['inputTriggers', 'sessions', 'slots', 'locale', 'remote', 'remote.skills', 'sidebarRight', 'uiConversation'])
  })

  it('registers the dedicated skill row and its locale dictionaries', async () => {
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    ctx.provide('sidebarRight', { openResource: vi.fn() })
    ctx.provide('inputTriggers', { registerSource: () => () => {} })
    ctx.provide('sessions', { subagentAddress: () => undefined })
    new TestRemote(ctx, { skills: { list: listOk(CATALOG) } })
    const presentation = providePresentation(ctx)
    await ctx.plugin({ inject: [...inject], apply }).await()
    const entry = presentation.slots.entries('tool.call.toolview')[0]
    expect(entry?.options).toMatchObject({ key: 'skill' })
    expect(entry?.locale).toBe('skill')
    expect(entry?.component).toBe(SkillToolRow)
    expect(presentation.dictionaries).toEqual([{
      namespace: 'skill', dictionaries: {
        es, fr, de, ru, pt,
        zh: {
          'row.title': '加载技能',
          'row.running': '加载中',
          'row.preparing': '准备中',
          'row.failed': '加载失败',
          'row.stopped': '已停止',
          'row.instructions': '说明',
          'row.inspect': '查看',
          'menu.userOnly': '仅手动触发',
        },
        en: {
          'row.title': 'Load skill',
          'row.running': 'Loading',
          'row.preparing': 'Preparing',
          'row.failed': 'Load failed',
          'row.stopped': 'Stopped',
          'row.instructions': 'Instructions',
          'row.inspect': 'Inspect',
          'menu.userOnly': 'Manual only',
        },
        ja: {
          'row.title': 'スキル',
          'row.running': 'スキルを読み込み中',
          'row.preparing': 'スキルの読み込みを準備中',
          'row.failed': 'スキルの読み込みに失敗しました',
          'row.stopped': 'スキルの読み込みが停止しました',
          'row.instructions': '手順',
          'row.inspect': '検査',
          'menu.userOnly': 'ユーザー専用',
        },
      },
    }])
  })

  it('registers the "/" skill source; disposal frees the name (HMR safety)', async () => {
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    ctx.provide('sidebarRight', { openResource: vi.fn() })
    // InputTriggerService itself injects 'sessions'; the stub unblocks its fiber.
    ctx.provide('sessions', {})
    await ctx.plugin(InputTriggerService).await()
    new TestRemote(ctx, { skills: { list: listOk(CATALOG) } })
    const presentation = providePresentation(ctx)
    const fiber = ctx.plugin({ inject: [...inject], apply })
    await fiber.await()
    const inputTriggers = ctx.get('inputTriggers') as InputTriggerService
    const rival = {
      trigger: '/' as const,
      name: 'skill',
      candidates: () => Promise.resolve([]),
      onPick: () => undefined,
    }
    // Live registration holds the (trigger, name) seat…
    expect(() => inputTriggers.registerSource(rival)).toThrow(/already registered/)
    // …and fiber teardown releases it.
    await fiber.dispose()
    expect(() => inputTriggers.registerSource(rival)).not.toThrow()
    expect(presentation.slots.entries('tool.call.toolview')).toHaveLength(0)
    expect(presentation.localeDisposed).toBe(true)
  })
})

describe('candidates: sessionId addressing', () => {
  it('drops a late lexicon refresh without observing access through a disposed source', async () => {
    const { ctx, source, fiber } = await bench(listOk(CATALOG))
    const whenAccess = vi.fn(() => () => {})
    ctx.provide('remoteAccess' as never, { whenAccess } as never)
    const session = proj('s1')
    await source.candidates(session, req(''))
    expect(source.lexicon!(session)).toContain('deploy')
    expect(whenAccess).toHaveBeenCalled()
    await fiber.dispose()
    whenAccess.mockClear()
    expect(source.lexicon!(session)).toBeUndefined()
    expect(whenAccess).not.toHaveBeenCalled()
  })

  it('waits for history and retains the Session until the shared skill RPC settles', async () => {
    const opened = Promise.withResolvers<undefined>()
    const response = Promise.withResolvers<ListResult>()
    const list = vi.fn(() => response.promise)
    const b = await bench(list, undefined, { initialOpen: () => opened.promise })
    try {
      const pending = b.source.candidates(proj('s1'), req(''))
      expect(b.sessions.retainInfo(sid('s1')).getSnapshot().retainedBy.skillCatalog).toBe(1)
      expect(list).not.toHaveBeenCalled()
      opened.resolve(undefined)
      await vi.waitFor(() => { expect(list).toHaveBeenCalledOnce() })
      expect(b.sessions.retainInfo(sid('s1')).getSnapshot().referenceCount).toBe(2)
      response.resolve({ ok: true, value: { skills: CATALOG } })
      await pending
      expect(b.sessions.retainInfo(sid('s1')).getSnapshot().referenceCount).toBe(1)
    } finally {
      opened.resolve(undefined)
      response.resolve({ ok: true, value: { skills: CATALOG } })
    }
  })

  it.each([true, false])('refuses an unsuccessful history open (reported error: %s)', async (reported) => {
    const error = new RemoteError('gateway/internal', 'history unavailable', {})
    const list = vi.fn(listOk(CATALOG))
    const b = await bench(list, undefined, { snapshot: { openState: 'error', openError: reported ? error : null } })
    await expect(b.source.candidates(proj('s1'), req(''))).rejects.toThrow(reported ? 'history unavailable' : 'is not open')
    expect(list).not.toHaveBeenCalled()
    expect(b.sessions.retainInfo(sid('s1')).getSnapshot().referenceCount).toBe(1)
  })

  it('does not reopen a released Session for skill discovery', async () => {
    const list = vi.fn(listOk(CATALOG))
    const b = await bench(list)
    await b.sessions.binding(sid('s1'))!.ctx.fiber.dispose()
    await expect(b.source.candidates(proj('s1'), req(''))).rejects.toThrow('requires a retained session')
    expect(list).not.toHaveBeenCalled()
    expect(b.sessions.binding(sid('s1'))).toBeUndefined()
  })

  it('releases the shared read when the plugin unloads before history is ready', async () => {
    const opened = Promise.withResolvers<undefined>()
    const list = vi.fn(listOk(CATALOG))
    const b = await bench(list, undefined, { initialOpen: () => opened.promise })
    try {
      const pending = expect(b.source.candidates(proj('s1'), req(''))).rejects.toThrow()
      await b.fiber.dispose()
      await pending
      expect(list).not.toHaveBeenCalled()
      expect(b.sessions.retainInfo(sid('s1')).getSnapshot().referenceCount).toBe(1)
    } finally {
      opened.resolve(undefined)
    }
  })

  it('lists via {sessionId} and ranks prefix, substring, then fuzzy name matches', async () => {
    const { list, payloads } = countingList()
    const { source } = await bench(list)
    const items = await source.candidates(proj('s1'), req('co'))
    // Exact payload: session address only — no agent or transport vocabulary.
    expect(payloads).toEqual([{ sessionId: 's1' }])
    expect(items).toEqual([
      { name: 'commit-helper', description: 'commit flow' },
      { name: 'code-review', description: 'review flow' },
    ])
    const names = async (query: string) => (await source.candidates(proj('s1'), req(query))).map(c => c.name)
    // 'de' prefixes deploy and occurs inside code-review: the prefix ranks first.
    await expect(names('de')).resolves.toEqual(['deploy', 'code-review'])
    await expect(names('REV')).resolves.toEqual(['code-review'])
    await expect(names('zzz')).resolves.toEqual([])
    // Descriptions do not match: 'flow' appears only in descriptions.
    await expect(names('flow')).resolves.toEqual([])
  })

  it('rejects on a failed result (the slash shell owns the menu-side fold)', async () => {
    const { source } = await bench(() => Promise.resolve({
      ok: false, error: new RemoteError('gateway/internal', 'boom', {}),
    }))
    await expect(source.candidates(proj('s1'), req('co')))
      .rejects.toThrow('skills/list failed: gateway/internal: boom')
  })

  it('does not fetch Agent-bound skills for an addressed child', async () => {
    const { list, payloads } = countingList()
    const { source } = await bench(list, sid('child'))
    await expect(source.candidates(proj('child'), req(''))).resolves.toEqual([])
    source.warm!(proj('child'))
    expect(payloads).toEqual([])
  })
})

describe('catalog cache', () => {
  it('re-polls on the same session filter locally: one RPC across keystrokes', async () => {
    const { list, payloads } = countingList()
    const { source } = await bench(list)
    await source.candidates(proj('s1'), req(''))
    const second = await source.candidates(proj('s1'), req('co'))
    expect(payloads).toHaveLength(1)
    expect(second).toEqual([
      { name: 'commit-helper', description: 'commit flow' },
      { name: 'code-review', description: 'review flow' },
    ])
    // A different session is its own key — one more RPC, not two.
    await source.candidates(proj('s2'), req(''))
    expect(payloads).toEqual([{ sessionId: 's1' }, { sessionId: 's2' }])
  })

  it('single-flight: concurrent candidates on one cold key share one RPC', async () => {
    const { list, payloads } = countingList()
    const { source } = await bench(list)
    const [a, b] = await Promise.all([
      source.candidates(proj('s1'), req('dep')),
      source.candidates(proj('s1'), req('co')),
    ])
    expect(payloads).toHaveLength(1)
    expect(a).toEqual([{ name: 'deploy', description: 'deploy flow' }])
    expect(b).toHaveLength(2)
  })

  it('an aborted caller yields empty but leaves the shared fetch warm', async () => {
    const { list, payloads } = countingList()
    const { source } = await bench(list)
    const aborted = new AbortController()
    aborted.abort()
    await expect(source.candidates(proj('s1'), req('co', aborted.signal))).resolves.toEqual([])
    // The fetch settled into the cache: the next caller pays zero RPC.
    await expect(source.candidates(proj('s1'), req('co'))).resolves.toHaveLength(2)
    expect(payloads).toHaveLength(1)
  })

  it('a failed fetch does not poison the key: the next caller retries', async () => {
    let fail = true
    const payloads: object[] = []
    const { source } = await bench((payload) => {
      payloads.push(payload)
      return fail
        ? Promise.resolve({ ok: false as const, error: new RemoteError('gateway/internal', 'boom', {}) })
        : listOk(CATALOG)(payload)
    })
    await expect(source.candidates(proj('s1'), req(''))).rejects.toThrow('boom')
    fail = false
    await expect(source.candidates(proj('s1'), req(''))).resolves.toHaveLength(3)
    expect(payloads).toHaveLength(2)
  })

  it('the scope-birth warm avoids cold HTTP on switch and reuses warm WorkspaceCapabilityBase in O(1)', async () => {
    const { list, payloads } = countingList()
    const { source, sessions } = await bench(list)
    sessions.list.update((draft) => {
      draft.byId[sid('s1')]!.cwd = '/workspace-warm'
      draft.byId[sid('s2')]!.cwd = '/workspace-warm'
    })
    // Cold switch: warm() does not trigger an eager skills/list HTTP pull.
    source.warm!(proj('s1'))
    expect(payloads).toHaveLength(0)
    // First explicit menu query populates the WorkspaceCapabilityBase once.
    await expect(source.candidates(proj('s1'), req(''))).resolves.toHaveLength(3)
    expect(payloads).toEqual([{ sessionId: 's1' }])
    // Switching to another session in the same workspace hits warm() synchronously with 0 RPCs.
    source.warm!(proj('s2'))
    expect(source.lexicon!(proj('s2'))).toEqual(['commit-helper', 'code-review', 'deploy'])
    await expect(source.candidates(proj('s2'), req(''))).resolves.toHaveLength(3)
    expect(payloads).toHaveLength(1)
  })

  it('agent-preset/selected clears only the recomposed session', async () => {
    const { list, payloads } = countingList()
    const { source, remote } = await bench(list)
    await source.candidates(proj('s1'), req(''))
    await source.candidates(proj('s2'), req(''))
    expect(payloads).toHaveLength(2)
    // The catalog a preset supplies is the preset's; the other session's
    // composition did not change, so its cached catalog still holds.
    remote.emit('agent-preset/selected', [sid('s1'), 'minimal'])
    await source.candidates(proj('s1'), req(''))
    await source.candidates(proj('s2'), req(''))
    expect(payloads).toHaveLength(3)
    expect(payloads[2]).toEqual({ sessionId: 's1' })
  })

  it('connection/reset clears every cached session', async () => {
    const { list, payloads } = countingList()
    const { ctx, source } = await bench(list)
    await source.candidates(proj('s1'), req(''))
    await source.candidates(proj('s2'), req(''))
    expect(payloads).toHaveLength(2)
    ctx.emit('connection/reset')
    await source.candidates(proj('s1'), req(''))
    await source.candidates(proj('s2'), req(''))
    expect(payloads).toHaveLength(4)
  })

  it('plugin-manager/changed clears every cached session', async () => {
    const { list, payloads } = countingList()
    const { source, remote } = await bench(list)
    await source.candidates(proj('s1'), req(''))
    await source.candidates(proj('s2'), req(''))
    expect(payloads).toHaveLength(2)
    // A switched plugin may register into the global layer every session reads.
    remote.emit('plugin-manager/changed', [{ reason: 'bundle' }])
    await source.candidates(proj('s1'), req(''))
    await source.candidates(proj('s2'), req(''))
    expect(payloads).toHaveLength(4)
  })
})

describe('lexicon', () => {
  it('is undefined before the session catalog settles and serves names after', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const { source } = await bench(async (payload) => {
      await gate
      return listOk(CATALOG)(payload)
    })
    // Cold: nothing cached for the session.
    expect(source.lexicon!(proj('s1'))).toBeUndefined()
    const pending = source.candidates(proj('s1'), req(''))
    // In flight: still no synchronous snapshot.
    expect(source.lexicon!(proj('s1'))).toBeUndefined()
    release!()
    await pending
    expect(source.lexicon!(proj('s1'))).toEqual(['commit-helper', 'code-review', 'deploy'])
    // Another session's key is independent — cold until its own fetch.
    expect(source.lexicon!(proj('s2'))).toBeUndefined()
  })

  it('subscribeLexicon notifies on catalog settle and on invalidation, per session', async () => {
    const { list } = countingList()
    const { ctx, source } = await bench(list)
    const s1 = vi.fn()
    const s2 = vi.fn()
    source.subscribeLexicon!(proj('s1'), s1)
    source.subscribeLexicon!(proj('s2'), s2)
    await source.candidates(proj('s1'), req(''))
    expect(s1).toHaveBeenCalledTimes(1)
    expect(s2).not.toHaveBeenCalled()
    // Reset invalidates every cached session: each key notifies its own listeners.
    await source.candidates(proj('s2'), req(''))
    ctx.emit('connection/reset')
    expect(s1).toHaveBeenCalledTimes(2)
    expect(s2).toHaveBeenCalledTimes(2)
  })

  it('an unsubscribed lexicon listener stops receiving notifications', async () => {
    const { list } = countingList()
    const { source } = await bench(list)
    const listener = vi.fn()
    const off = source.subscribeLexicon!(proj('s1'), listener)
    off()
    await source.candidates(proj('s1'), req(''))
    expect(listener).not.toHaveBeenCalled()
  })
})

describe('pick lands plain text', () => {
  it('onPick returns the literal /name text with a closing space', async () => {
    const { source } = await bench(listOk(CATALOG))
    const outcome = source.onPick({
      candidate: { name: 'commit-helper', description: 'commit flow' },
      session: proj('s1'),
      position: 'leading',
      via: 'menu',
      action: 'pick',
      span: { start: 0, end: 4, draftRev: 7 },
    })
    expect(outcome).toEqual({ text: '/commit-helper ' })
  })

  it('keeps the legacy reference codec removed and stays out of adjudication', async () => {
    const { source } = await bench(listOk(CATALOG))
    // Determinism lives host-side (the pre-step gesture boundary), so the
    // source neither claims lines nor serializes reference markup.
    expect(source.codec).toBeUndefined()
    expect(typeof source.matchSpace).toBe('undefined')
    expect(typeof source.matchEnter).toBe('undefined')
  })
})

describe('user-only marking', () => {
  it('prefixes the description of candidates the model cannot invoke', async () => {
    const rows: SkillRow[] = [
      { name: 'shared-skill', description: 'both surfaces', modelInvocable: true },
      { name: 'user-only-skill', description: 'user surface only', modelInvocable: false },
    ]
    const { source } = await bench(listOk(rows))
    const candidates = await source.candidates(proj('s1'), req(''))
    expect(candidates).toEqual([
      { name: 'shared-skill', description: 'both surfaces' },
      { name: 'user-only-skill', description: '仅手动触发 · user surface only' },
    ])
  })
})

describe('reference preview', () => {
  const rows: SkillRow[] = [
    { name: 'review', description: 'Review', path: '/skills/review/SKILL.md' },
    { name: 'virtual', description: 'Virtual' },
  ]

  it('routes sent skill previews through the reference entry’s own Session and ignores an absent scope', async () => {
    const b = await bench(listOk(rows))
    const entry = b.presentation.slots.entries('conversation.user.text.node').find(row => row.options.key === 'skill')
    expect(entry?.component).toBe(SkillReference)
    if (entry?.inject === undefined) throw new Error('Skill reference injector was not registered')
    const injectReference = entry.inject as (
      ...params: InjectParams<'conversation.user.text.node', undefined>
    ) => Pick<SkillReferenceInjected, 'openSkill'>
    const openReference = vi.spyOn(b.source, 'openReference')
    const first = injectReference(sid('first'))
    const second = injectReference(sid('second'))
    first.openSkill('review')
    await b.source.candidates(proj('first'), req(''))
    expect(openReference).toHaveBeenLastCalledWith(proj('first'), { ref: '/review' })
    expect(b.openResource).toHaveBeenLastCalledWith('dsh-resource://file/session/first//skills/review/SKILL.md')
    second.openSkill('review')
    await b.source.candidates(proj('second'), req(''))
    expect(openReference).toHaveBeenLastCalledWith(proj('second'), { ref: '/review' })
    expect(b.openResource).toHaveBeenLastCalledWith('dsh-resource://file/session/second//skills/review/SKILL.md')
    vi.spyOn(b.sessions, 'scope').mockReturnValueOnce(undefined)
    first.openSkill('review')
    expect(openReference).toHaveBeenCalledTimes(2)
    expect(b.openResource).toHaveBeenCalledTimes(2)
  })

  it('finishes the first click after a shared warm fetch and reloads after reconnect', async () => {
    const gate = Promise.withResolvers<ListResult>()
    const list = vi.fn<ListFn>().mockReturnValueOnce(gate.promise).mockImplementation(listOk(rows))
    const { ctx, source, openResource } = await bench(list)
    const session = proj('preview')
    source.warm!(session)
    expect(source.openReference!(session, { ref: '/review' })).toBe(true)
    const candidates = source.candidates(session, req(''))
    expect(openResource).not.toHaveBeenCalled()
    await vi.waitFor(() => { expect(list).toHaveBeenCalledTimes(1) })
    gate.resolve({ ok: true, value: { skills: rows } })
    await candidates
    expect(openResource).toHaveBeenCalledExactlyOnceWith('dsh-resource://file/session/preview//skills/review/SKILL.md')
    expect(source.openReference!(session, { ref: '/virtual' })).toBe(false)
    expect(source.openReference!(session, { ref: '/missing' })).toBe(false)
    expect(source.openReference!(session, { ref: '/review' })).toBe(true)
    ctx.emit('connection/reset')
    expect(source.openReference!(session, { ref: '/review' })).toBe(true)
    await source.candidates(session, req(''))
    expect(list).toHaveBeenCalledTimes(2)
    expect(openResource).toHaveBeenCalledTimes(3)
  })

  it('keeps pending clicks bound to their own Session when another Session opens', async () => {
    const first = Promise.withResolvers<ListResult>()
    const second = Promise.withResolvers<ListResult>()
    const list = vi.fn<ListFn>().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const { source, openResource } = await bench(list)
    source.openReference!(proj('first'), { ref: '/review' })
    const firstDone = source.candidates(proj('first'), req(''))
    source.openReference!(proj('second'), { ref: '/review' })
    const secondDone = source.candidates(proj('second'), req(''))
    second.resolve({ ok: true, value: { skills: [{ ...rows[0]!, path: '/second/SKILL.md' }] } })
    await secondDone
    expect(openResource).toHaveBeenLastCalledWith('dsh-resource://file/session/second//second/SKILL.md')
    first.resolve({ ok: true, value: { skills: rows } })
    await firstDone
    expect(openResource).toHaveBeenLastCalledWith('dsh-resource://file/session/first//skills/review/SKILL.md')
    expect(list.mock.calls.map(([payload]) => payload)).toEqual([{ sessionId: 'first' }, { sessionId: 'second' }])
  })

  it.each(['reset', 'preset', 'plugin', 'dispose'] as const)('cancels a pending preview on %s even if the RPC completes late', async (reason) => {
    const gate = Promise.withResolvers<ListResult>()
    const { ctx, source, remote, fiber, openResource } = await bench(() => gate.promise)
    const session = proj('preview')
    const listener = vi.fn()
    source.subscribeLexicon!(session, listener)
    source.openReference!(session, { ref: '/review' })
    const completion = expect(source.candidates(session, req(''))).rejects.toThrow()
    if (reason === 'reset') ctx.emit('connection/reset')
    else if (reason === 'preset') remote.emit('agent-preset/selected', [session.sessionId, 'minimal'])
    else if (reason === 'plugin') remote.emit('plugin-manager/changed', [{ reason: 'plugin' }])
    else await fiber.dispose()
    expect(listener).toHaveBeenCalledTimes(1)
    gate.resolve({ ok: true, value: { skills: rows } })
    await completion
    expect(source.lexicon!(session)).toBeUndefined()
    expect(listener).toHaveBeenCalledTimes(1)
    expect(openResource).not.toHaveBeenCalled()
  })

  it('reports a failed preview fetch and allows the next click to retry', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => { error.mockRestore() })
    const list = vi.fn<ListFn>().mockRejectedValueOnce(new Error('offline')).mockImplementation(listOk(rows))
    const { source, openResource } = await bench(list)
    const session = proj('preview')
    source.openReference!(session, { ref: '/review' })
    await vi.waitFor(() => { expect(error).toHaveBeenCalledWith('[ui-skill] reference preview failed:', expect.any(Error)) })
    expect(openResource).not.toHaveBeenCalled()
    source.openReference!(session, { ref: '/review' })
    await source.candidates(session, req(''))
    expect(openResource).toHaveBeenCalledOnce()
  })

  it('does not fetch or preview a skill from addressed subagent history', async () => {
    const list = vi.fn(listOk(rows))
    const { source, openResource } = await bench(list, sid('child'))
    expect(source.openReference!(proj('child'), { ref: '/review' })).toBe(false)
    expect(list).not.toHaveBeenCalled()
    expect(openResource).not.toHaveBeenCalled()
  })
})

describe('WorkspaceCapabilityBase + SessionCapabilityDelta + CapabilityStamp', () => {
  it('shares WorkspaceCapabilityBase across sessions in the same canonical workspace and preset with 0 extra skills/list RPCs and immediate lexicon', async () => {
    const { list, payloads } = countingList()
    const { source, sessions } = await bench(list)
    sessions.list.update((draft) => {
      draft.byId[sid('s1')]!.cwd = 'C:\\Work\\Demo\\'
      draft.byId[sid('s2')]!.cwd = 'c:/Work/Demo'
      draft.byId[sid('first')]!.cwd = 'c:/Work/Demo'
    })

    await source.candidates(proj('s1'), req(''))
    expect(payloads).toEqual([{ sessionId: 's1' }])

    // Cold switch to s2 and new session 'first' in the same workspace: 0 extra RPCs, lexicon immediately hot.
    source.warm!(proj('s2'))
    source.warm!(proj('first'))
    expect(source.lexicon!(proj('s2'))).toEqual(['commit-helper', 'code-review', 'deploy'])
    const c2 = await source.candidates(proj('s2'), req('commit'))
    expect(c2.map(c => c.name)).toEqual(['commit-helper'])
    expect(payloads).toHaveLength(1)
  })

  it('deduplicates concurrent warm/candidates across same-workspace sessions and notifies every lexicon listener', async () => {
    const gate = Promise.withResolvers<ListResult>()
    const list = vi.fn(() => gate.promise)
    const { source, sessions } = await bench(list)
    sessions.list.update((draft) => {
      draft.byId[sid('s1')]!.cwd = '/shared'
      draft.byId[sid('s2')]!.cwd = '/shared'
    })
    const l1 = vi.fn()
    const l2 = vi.fn()
    source.subscribeLexicon!(proj('s1'), l1)
    source.subscribeLexicon!(proj('s2'), l2)

    const p1 = source.candidates(proj('s1'), req(''))
    const p2 = source.candidates(proj('s2'), req(''))
    await vi.waitFor(() => { expect(list).toHaveBeenCalledTimes(1) })
    gate.resolve({ ok: true, value: { skills: CATALOG } })
    await Promise.all([p1, p2])
    expect(l1).toHaveBeenCalledOnce()
    expect(l2).toHaveBeenCalledOnce()
    expect(source.lexicon!(proj('s2'))).toEqual(['commit-helper', 'code-review', 'deploy'])
  })

  it('isolates catalogs across workspaces, presets, presentation owners, and restricted viewers', async () => {
    const { list, payloads } = countingList()
    const { ctx, source, sessions } = await bench(list)
    sessions.list.update((draft) => {
      draft.byId[sid('s1')]!.cwd = '/repo-a'
      draft.byId[sid('s2')]!.cwd = '/repo-b'
      draft.byId[sid('first')]!.cwd = '/repo-a'
      draft.byId[sid('first')]!.projectionValues = { agentPreset: 'custom' }
      draft.byId[sid('second')]!.cwd = '/repo-a'
      draft.byId[sid('second')]!.presentation = { owner: 'dsh-whale:bot-9', title: 'Bot', composer: 'managed' }
    })

    await source.candidates(proj('s1'), req(''))
    await source.candidates(proj('s2'), req(''))
    await source.candidates(proj('first'), req(''))
    await source.candidates(proj('second'), req(''))
    expect(payloads).toEqual([
      { sessionId: 's1' },
      { sessionId: 's2' },
      { sessionId: 'first' },
      { sessionId: 'second' },
    ])

    // Non-owner LiveShare viewer fails closed to per-session isolation.
    ctx.provide('remoteAccess' as never, {
      whenAccess: () => () => {},
      source: () => ({ getSnapshot: () => true }),
    } as never)
    sessions.list.update((draft) => {
      draft.byId[sid('preview')]!.cwd = '/repo-a'
    })
    await source.candidates(proj('preview'), req(''))
    expect(payloads.at(-1)).toEqual({ sessionId: 'preview' })
  })

  it('isolates agent-preset/selected into a SessionCapabilityDelta without invalidating peers on the old preset', async () => {
    let call = 0
    const list: ListFn = () => {
      call += 1
      return Promise.resolve({
        ok: true as const,
        value: {
          skills: call === 1
            ? CATALOG
            : [{ name: 'preset-only-skill', description: 'new preset', modelInvocable: true }],
        },
      })
    }
    const { source, sessions, remote } = await bench(list)
    sessions.list.update((draft) => {
      draft.byId[sid('s1')]!.cwd = '/shared'
      draft.byId[sid('s2')]!.cwd = '/shared'
    })
    await source.candidates(proj('s1'), req(''))
    await source.candidates(proj('s2'), req(''))
    expect(call).toBe(1)

    remote.emit('agent-preset/selected', [sid('s1'), 'minimal'])
    // s2 stays hot on the shared base; s1 pulls its new delta on demand.
    expect(source.lexicon!(proj('s2'))).toEqual(['commit-helper', 'code-review', 'deploy'])
    expect(source.lexicon!(proj('s1'))).toBeUndefined()
    const nextS1 = await source.candidates(proj('s1'), req(''))
    expect(nextS1.map(c => c.name)).toEqual(['preset-only-skill'])
    expect(source.lexicon!(proj('s2'))).toEqual(['commit-helper', 'code-review', 'deploy'])
  })
})
