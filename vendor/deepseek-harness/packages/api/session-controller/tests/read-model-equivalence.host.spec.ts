import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { ToolCallId, createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, SessionLogOffset, buildForkSeed } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import { createLiveSession, createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { SessionQueryEngine } from '@deepseek-ai/dsh-session-query'
import { JsonlSessionPersistence } from '@deepseek-ai/dsh-session-persistence-jsonl'
import { eventLines, logPath, toHeaderLine } from '@deepseek-ai/dsh-session-persistence-jsonl/src/format.ts'
import { compressZstdFrame } from '@deepseek-ai/dsh-session-persistence-jsonl/src/zstd.ts'
import { HistoryController, history as paginateObservation, projections as projectObservation } from '../src/history/controller.ts'
import { WebController } from '../src/web/controller.ts'
import {
  SESSION_READ_DEFAULT_MAX_BLOCKS,
  SESSION_READ_DEFAULT_MAX_BYTES,
  type SessionFollowFrame,
  type SessionReadBaseline,
  type SessionReadFrame,
} from '../src/types.ts'

class TestSessionQuery extends SessionQueryEngine {
  async searchSessions() { return { items: [], hasMore: false } }
  async searchEvents() { return { session: {} as SessionHeader, items: [], hasMore: false } }
}

const tempRoots: string[] = []

async function makeTempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-read-equiv-'))
  tempRoots.push(dir)
  return dir
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    await rm(tempRoots.pop()!, { recursive: true, force: true })
  }
})

async function buildRichEvents(
  id: SessionId,
  turns: number,
  opts: { toolEvery?: number; interrupted?: boolean; largeToolTurn?: number } = {},
): Promise<readonly SessionEvent[]> {
  const { toolEvery = 4, interrupted = false, largeToolTurn } = opts
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(MemorySessionDataService)
  const s = await createUnpublishedSession(ctx, { id })
  for (let turn = 1; turn <= turns; turn += 1) {
    const u = s.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `Turn ${turn} prompt` }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    if (turn === 1) {
      s.append('session/title', { title: `Equiv ${id}`, messageSeqs: [u.seq], source: { kind: 'fallback' } })
    }
    s.append('turn/start', { turn })
    let step = 1
    s.append('step/start', { turn, step })
    if (toolEvery > 0 && turn % toolEvery === 0) {
      const callId = ToolCallId(`tc-${turn}`)
      const args = JSON.stringify({ path: `mod-${turn}.ts` })
      s.append('assistant/message', {
        stream: [],
        turn,
        step,
        message: createAssistantMessage({
          content: [{ type: 'tool-call', id: callId, name: 'read', arguments: args }],
          source: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
        }),
      }, { surfaceOp: 'append' })
      const callEv = s.append('tool/call', { turn, step, callId, name: 'read', arguments: args })
      const text = largeToolTurn === turn ? 'L'.repeat(24 * 1024) : `tool-output-${turn}`
      s.append('tool/result', {
        turn,
        step,
        message: createToolResultMessage({
          callId,
          content: [{ type: 'text', text }],
          isError: false,
        }),
      }, { surfaceOp: 'append', sourceEventSeqs: [callEv.seq] })
      s.append('step/end', { turn, step })
      step += 1
      s.append('step/start', { turn, step })
    }
    if (interrupted && turn === turns) {
      break
    }
    s.append('assistant/message', {
      stream: [],
      turn,
      step,
      message: createAssistantMessage({
        content: [{ type: 'text', text: `Response turn ${turn}` }],
        source: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      }),
    }, { surfaceOp: 'append' })
    s.append('step/end', { turn, step })
    s.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  return s.snapshotEvents()
}

async function mountHost(root: string) {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  const persistence = new JsonlSessionPersistence(ctx, { root, compression: 'zstd', listConcurrency: 3 })
  await ctx.plugin(TestSessionQuery, { preparedSessionCacheSize: 8 })
  const historyController = new HistoryController(ctx)
  const promoted: string[] = []
  const webController = new WebController(ctx, historyController, (obs) => {
    promoted.push(obs.header.id)
    obs[Symbol.dispose]()
  })
  return { ctx, persistence, historyController, webController, promoted }
}

/** Normalize a read baseline / follow snapshot for exact 0-diff comparison over the same seq range. */
function normalizeRange(records: readonly { readonly event: { readonly seq: number; readonly type: string; readonly data: unknown } }[]) {
  return records.map(r => ({ seq: r.event.seq, type: r.event.type, data: r.event.data }))
}

describe('Versioned Read Model vs Full Observation 0-Diff Equivalence & Trace', () => {
  it('matches legacy full Observation with 0 differences across multi-frame, giant-frame, interrupted, and forked logs', async () => {
    const root = await makeTempRoot()
    const seedHost = await mountHost(root)

    const parentEvents = await buildRichEvents(brandString<SessionId>('equiv-160'), 160, { toolEvery: 4 })
    const forkCutSeq = parentEvents.find(e => e.type === 'turn/end')!.seq
    const forkedSeed = buildForkSeed(parentEvents, forkCutSeq)
    const forkCtx = new Context()
    onTestFinished(() => forkCtx.fiber.dispose())
    await forkCtx.plugin(MemorySessionDataService)
    const forkedSession = await createUnpublishedSession(forkCtx, {
      id: brandString<SessionId>('equiv-forked'),
      seed: forkedSeed,
      meta: {
        cwd: root,
        createdAt: 4000,
        parentSession: brandString<SessionId>('equiv-160'),
        isSeeded: true,
        delegationDepth: 0,
      },
      inheritedEventCount: SessionLogOffset(forkCutSeq + 1),
    })
    const uAfterFork = forkedSession.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Follow-up after fork' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    void uAfterFork
    forkedSession.append('turn/start', { turn: 2 })
    forkedSession.append('step/start', { turn: 2, step: 1 })
    forkedSession.append('assistant/message', {
      stream: [],
      turn: 2,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'Forked answer' }],
        source: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      }),
    }, { surfaceOp: 'append' })
    forkedSession.append('step/end', { turn: 2, step: 1 })
    forkedSession.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    const cases: Array<{
      name: string
      id: SessionId
      events: readonly SessionEvent[]
      header: SessionHeader
      inheritedEventCount?: number
      forceGiantFrame?: boolean
    }> = [
      {
        name: 'multi-frame-160-turns',
        id: brandString<SessionId>('equiv-160'),
        events: parentEvents,
        header: { version: SESSION_FORMAT_VERSION, id: brandString<SessionId>('equiv-160'), cwd: root, createdAt: 1000, isSeeded: false, delegationDepth: 0 },
      },
      {
        name: 'legacy-giant-single-frame',
        id: brandString<SessionId>('equiv-giant'),
        events: await buildRichEvents(brandString<SessionId>('equiv-giant'), 40, { toolEvery: 2 }),
        header: { version: SESSION_FORMAT_VERSION, id: brandString<SessionId>('equiv-giant'), cwd: root, createdAt: 2000, isSeeded: false, delegationDepth: 0 },
        forceGiantFrame: true,
      },
      {
        name: 'interrupted-turn',
        id: brandString<SessionId>('equiv-interrupted'),
        events: await buildRichEvents(brandString<SessionId>('equiv-interrupted'), 6, { toolEvery: 2, interrupted: true }),
        header: { version: SESSION_FORMAT_VERSION, id: brandString<SessionId>('equiv-interrupted'), cwd: root, createdAt: 3000, isSeeded: false, delegationDepth: 0 },
      },
      {
        name: 'forked-inherited-prefix',
        id: brandString<SessionId>('equiv-forked'),
        events: forkedSession.snapshotEvents(),
        header: forkedSession.header,
        inheritedEventCount: Number(forkedSession.inheritedEventCount),
      },
    ]

    for (const c of cases) {
      const h = await seedHost.persistence.create(c.header, c.inheritedEventCount === undefined
        ? undefined
        : { inheritedEventCount: SessionLogOffset(c.inheritedEventCount) })
      if (c.forceGiantFrame) {
        await h.flush()
        await h.close()
        const hf = await compressZstdFrame(JSON.stringify(toHeaderLine(c.header)) + '\n')
        const ef = await compressZstdFrame(eventLines(c.events) + '\n')
        await writeFile(logPath(root, root, c.id, 'zstd'), Buffer.concat([hf, ef]))
      } else {
        await h.append(c.events)
        await h.close()
      }
      await seedHost.persistence.ensureReadModel(c.id)
    }
    await seedHost.ctx.fiber.dispose()

    // Cold host: compare new readOpen vs legacy full observation
    const host = await mountHost(root)
    const agentCreatedSpy = vi.fn()
    host.ctx.on('agent/created' as never, agentCreatedSpy)

    for (const c of cases) {
      const ac = new AbortController()
      const stream = host.webController.readOpen({
        address: { kind: 'session', sessionId: c.id },
        anchor: { kind: 'tail' },
        maxMessages: 20,
        turnWindow: { minMessages: 8, minTurns: 2 },
        budget: { maxBlocks: SESSION_READ_DEFAULT_MAX_BLOCKS, maxBytes: SESSION_READ_DEFAULT_MAX_BYTES },
        navigationId: `nav-${c.name}`,
        trace: true,
      }, ac.signal)
      const iter = stream[Symbol.asyncIterator]()
      const first = (await iter.next()).value as SessionReadFrame
      ac.abort()
      await iter.return?.()

      expect(first.type).toBe('baseline')
      const baseline = first as SessionReadBaseline
      expect(baseline.readModelSource).toBe('read-model')
      expect(baseline.page.blocks.length).toBeLessThanOrEqual(SESSION_READ_DEFAULT_MAX_BLOCKS)
      expect(baseline.page.totalBytes).toBeLessThanOrEqual(SESSION_READ_DEFAULT_MAX_BYTES)
      expect(baseline.trace?.navigationId).toBe(`nav-${c.name}`)
      expect(baseline.trace?.hostTotalMs).toBeGreaterThanOrEqual(0)

      // Compare against legacy full Observation over the exact same seq range
      using fullObs = await host.ctx.sessionQuery.observeSession(c.id, { projectionMode: 'all' })
      expect(baseline.cursor).toBe(fullObs.cursor)
      expect(baseline.header).toEqual(fullObs.header)
      expect(baseline.projections).toEqual(projectObservation(fullObs))

      const fullTail = paginateObservation(fullObs, {
        maxMessages: 20,
        turnWindow: { minMessages: 8, minTurns: 2 },
      })
      const baselineStartSeq = baseline.page.records[0]?.event.seq ?? 0
      const fullRecordsInSameRange = fullTail.records.filter(r => r.event.seq >= baselineStartSeq)
      expect(normalizeRange(baseline.page.records)).toEqual(normalizeRange(fullRecordsInSameRange))

      // Verify interrupted-turn durableCursor invariant
      if (c.name === 'interrupted-turn') {
        expect(baseline.durableCursor).toBeLessThan(baseline.cursor)
      } else {
        expect(baseline.durableCursor).toBe(baseline.cursor)
      }
    }

    // Pure reading MUST trigger 0 agent activations and 0 promotions
    expect(agentCreatedSpy).not.toHaveBeenCalled()
    expect(host.promoted).toHaveLength(0)

    await host.ctx.fiber.dispose()
  })

  it('bounds >16 KiB payloads with segmentRef and expands full content via session/readPage', async () => {
    const root = await makeTempRoot()
    const id = brandString<SessionId>('equiv-large-payload')
    const events = await buildRichEvents(id, 4, { toolEvery: 2, largeToolTurn: 4 })

    const host = await mountHost(root)
    const h = await host.persistence.create({
      version: SESSION_FORMAT_VERSION,
      id,
      cwd: root,
      createdAt: 5000,
      isSeeded: false,
      delegationDepth: 0,
    })
    await h.append(events)
    await h.close()
    await host.persistence.ensureReadModel(id)

    const ac = new AbortController()
    const baseline = await host.historyController.readBaseline({
      address: { kind: 'session', sessionId: id },
      budget: { maxBlocks: 32, maxBytes: 128 * 1024, maxInlineTextBytes: 16 * 1024 },
      trace: true,
    }, ac.signal)

    const truncatedBlock = baseline.page.blocks.find(b => b.truncated === true && b.segmentRef !== undefined)
    expect(truncatedBlock).toBeDefined()
    expect(Buffer.byteLength(truncatedBlock!.previewText ?? '', 'utf8')).toBeLessThanOrEqual(16 * 1024)

    // Expand exact seq on demand via session/readPage
    const expanded = await host.historyController.readPage({
      address: { kind: 'session', sessionId: id },
      expandSeq: truncatedBlock!.seq,
    }, ac.signal)
    expect(expanded.records).toHaveLength(1)
    expect(expanded.records[0]!.event.seq).toBe(truncatedBlock!.seq)
    expect(JSON.stringify(expanded.records[0]!.event).length).toBeGreaterThan(24 * 1024)

    await host.ctx.fiber.dispose()
  })

  it('omits a hydrated page only for its exact cursor and keeps the next event in both cases', async () => {
    const root = await makeTempRoot()
    const id = brandString<SessionId>('equiv-attach')
    const host = await mountHost(root)
    const ac = new AbortController()
    const attach = (fromCursor: number) => host.webController.readOpen({
      address: { kind: 'session', sessionId: id }, fromCursor,
    }, ac.signal)[Symbol.asyncIterator]()
    const same = attach(0)
    const ahead = attach(2)
    try {
      const live = await createLiveSession(host.ctx, {
        id,
        meta: { cwd: root, isSeeded: false, delegationDepth: 0 },
      })
      live.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      expect((await same.next()).value).toMatchObject({ type: 'baseline', cursor: 0, page: { records: [] } })
      expect((await ahead.next()).value).toMatchObject({
        type: 'baseline', cursor: 0, page: { records: [{ type: 'event', event: { seq: 0 } }] },
      })
      live.append('turn/start', { turn: 1 })
      for (const stream of [same, ahead]) {
        expect((await stream.next()).value).toMatchObject({ type: 'event', event: { seq: 1 } })
      }
    } finally {
      ac.abort()
      await same.return?.()
      await ahead.return?.()
      await host.ctx.fiber.dispose()
    }
  })

  it('emits full navigationId Trace stages on legacy follow and delivers gap-free increments on readOpen', async () => {
    const root = await makeTempRoot()
    const id = brandString<SessionId>('equiv-live-stream')
    const host = await mountHost(root)

    const live = await createLiveSession(host.ctx, {
      id,
      meta: { cwd: root, isSeeded: false, delegationDepth: 0 },
    })
    live.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'hello' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const ac = new AbortController()
    const stream = host.webController.readOpen({
      address: { kind: 'session', sessionId: id },
      navigationId: 'nav-live-1',
      trace: true,
    }, ac.signal)
    const iter = stream[Symbol.asyncIterator]()
    const first = (await iter.next()).value as SessionReadBaseline
    expect(first.type).toBe('baseline')
    expect(first.cursor).toBe(0)
    expect(first.trace?.navigationId).toBe('nav-live-1')
    expect(first.trace?.hostRequestReceivedAt).toBeGreaterThan(0)
    expect(first.trace?.hostSnapshotSentAt).toBeGreaterThanOrEqual(first.trace!.hostRequestReceivedAt)

    // Emit live event after baseline -> arrives as seq 1 with zero gap/duplication
    live.append('turn/start', { turn: 1 })
    const second = (await iter.next()).value as SessionReadFrame
    expect(second.type).toBe('event')
    if (second.type === 'event') expect(second.event.seq).toBe(1)

    // Also verify follow trace emission
    const followAc = new AbortController()
    const followIter = host.webController.follow({
      address: { kind: 'session', sessionId: id },
      navigationId: 'nav-follow-1',
      trace: true,
    }, followAc.signal)[Symbol.asyncIterator]()
    const snap = (await followIter.next()).value as SessionFollowFrame
    expect(snap.type).toBe('snapshot')
    if (snap.type === 'snapshot') {
      expect(snap.trace?.navigationId).toBe('nav-follow-1')
      expect(snap.trace?.source).toBe('live')
    }

    ac.abort()
    followAc.abort()
    await iter.return?.()
    await followIter.return?.()
    await host.ctx.fiber.dispose()
  })

  it('meets <= 70ms cold readOpen budget across 4 / 30 / 80 / 160 turn V4 Zstd sessions', async () => {
    const root = await makeTempRoot()
    const seedHost = await mountHost(root)
    const sizes: Array<[string, number, number]> = [
      ['perf-4', 4, 4],
      ['perf-30', 30, 3],
      ['perf-80', 80, 4],
      ['perf-160', 160, 4],
    ]
    for (const [rawId, turns, te] of sizes) {
      const id = brandString<SessionId>(rawId)
      const h = await seedHost.persistence.create({
        version: SESSION_FORMAT_VERSION,
        id,
        cwd: root,
        createdAt: 10000 + turns,
        isSeeded: false,
        delegationDepth: 0,
      })
      await h.append(await buildRichEvents(id, turns, { toolEvery: te }))
      await h.close()
      await seedHost.persistence.ensureReadModel(id)
    }
    await seedHost.ctx.fiber.dispose()

    // Passively warm read-model + deterministic projectionCheckpoint in one Host,
    // then verify a brand-new cold Host hits <15ms with 0 prepare & 0 full-log projection replay.
    const warmHost = await mountHost(root)
    for (const [rawId] of sizes) {
      const warmed = await warmHost.ctx.sessionQuery.warmReadModel(brandString<SessionId>(rawId))
      expect(warmed).toBe(true)
      // Second call on same session is an O(1) no-op
      expect(await warmHost.ctx.sessionQuery.warmReadModel(brandString<SessionId>(rawId))).toBe(false)
    }
    await warmHost.ctx.fiber.dispose()

    const coldHost = await mountHost(root)
    await coldHost.persistence.list()
    for (const [rawId] of sizes) {
      const id = brandString<SessionId>(rawId)
      const ac = new AbortController()
      const baseline = await coldHost.historyController.readBaseline({
        address: { kind: 'session', sessionId: id },
        maxMessages: 50,
        turnWindow: { minMessages: 16, minTurns: 2 },
        budget: { maxBlocks: 32, maxBytes: 128 * 1024 },
        navigationId: `bench-${rawId}`,
        trace: true,
      }, ac.signal)
      expect(baseline.readModelSource).toBe('read-model')
      expect(baseline.trace?.hostPrepareMs).toBe(0)
      expect(baseline.trace?.hostProjectionsMs).toBeLessThan(5)
      expect(baseline.trace?.hostTotalMs).toBeLessThan(15)
      expect(baseline.page.blocks.length).toBeLessThanOrEqual(32)
      expect(baseline.page.totalBytes).toBeLessThanOrEqual(128 * 1024)
    }
    await coldHost.ctx.fiber.dispose()
  })

  it('defers sidecar/projection writes strictly after yield baseline and attributes fallback read cost accurately', async () => {
    const root = await makeTempRoot()
    const id = brandString<SessionId>('perf-deferred-160')
    const seedHost = await mountHost(root)
    const h = await seedHost.persistence.create({
      version: SESSION_FORMAT_VERSION,
      id,
      cwd: root,
      createdAt: 20000,
      isSeeded: false,
      delegationDepth: 0,
    })
    await h.append(await buildRichEvents(id, 160, { toolEvery: 4 }))
    await h.close()
    await seedHost.ctx.fiber.dispose()

    const host = await mountHost(root)
    await host.persistence.list()
    const updateSpy = vi.spyOn(host.persistence, 'updateReadModelProjections')

    const ac = new AbortController()
    const stream = host.webController.readOpen({
      address: { kind: 'session', sessionId: id },
      maxMessages: 50,
      turnWindow: { minMessages: 16, minTurns: 2 },
      budget: { maxBlocks: 32, maxBytes: 128 * 1024 },
      navigationId: 'nav-deferred-first',
      trace: true,
    }, ac.signal)
    const iter = stream[Symbol.asyncIterator]()
    const first = (await iter.next()).value as SessionReadBaseline
    expect(first.type).toBe('baseline')

    // Sidecar/projection persistence MUST NOT block yield baseline!
    expect(updateSpy).not.toHaveBeenCalled()

    // Verify trace stages account for fallback read cost without a hidden gap
    const t = first.trace!
    const stageSum = (t.hostPersistenceStatMs ?? 0)
      + (t.hostLogReadMs ?? 0)
      + (t.hostDecodeMs ?? 0)
      + (t.hostPrepareMs ?? 0)
      + (t.hostProjectionsMs ?? 0)
      + (t.hostPageBuildMs ?? 0)
    expect(t.hostTotalMs - stageSum).toBeLessThan(15)

    ac.abort()
    await iter.return?.()

    // Host teardown waits for the checkpoint even when the subscriber leaves immediately.
    await host.ctx.fiber.dispose()
    expect(updateSpy).toHaveBeenCalledTimes(1)

    // A new Host reuses the deferred deterministic checkpoint.
    const coldHost2 = await mountHost(root)
    await coldHost2.persistence.list()
    const ac2 = new AbortController()
    const second = await coldHost2.historyController.readBaseline({
      address: { kind: 'session', sessionId: id },
      maxMessages: 50,
      turnWindow: { minMessages: 16, minTurns: 2 },
      budget: { maxBlocks: 32, maxBytes: 128 * 1024 },
      navigationId: 'nav-deferred-second',
      trace: true,
    }, ac2.signal)
    expect(second.readModelSource).toBe('read-model')
    expect(second.trace?.hostPrepareMs).toBe(0)
    expect(second.trace?.hostProjectionsMs).toBeLessThan(5)
    expect(second.trace?.hostTotalMs).toBeLessThan(15)
    await coldHost2.ctx.fiber.dispose()
  })
})
