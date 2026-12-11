import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { apply } from '../src/host/index.ts'
import { initState, applyEvent } from '../src/host/projection.ts'
import { scanFallback } from '../src/host/scan.ts'
import { openStatsCache } from '../src/host/stats-cache.ts'
import type { HostSessionQuery } from '../src/host/types.ts'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { Overview, ProjectPage, RpcResult, SessionPage } from '../src/shared/contract.ts'

test('overview refresh replaces session totals, observes new usage and removes deleted sessions', async () => {
  const previousHome = process.env.DSH_HOME
  const previousMagpie = process.env.MAGPIE_USAGE_FILE
  const home = mkdtempSync(join(tmpdir(), 'usage-refresh-'))
  process.env.DSH_HOME = home
  // Pin the optional Magpie source to a file that does not exist: this suite
  // locks the log-derived totals, and must never read the developer's ledger.
  process.env.MAGPIE_USAGE_FILE = join(home, 'no-magpie-usage.jsonl')
  const cleanups: Array<() => void> = []
  let handler!: (endpoint: string, payload: unknown) => Promise<RpcResult<Overview>>
  let tokens = 10
  let deleted = false
  let listed = 0
  let observed = 0
  let released = 0
  const header = { id: 'session-test', createdAt: 1, isSeeded: false }
  const services: Record<string, unknown> = {
    settings: { describe: () => [{ ns: 'ui-conversation', value: {} }] },
    sessionProjections: { register: () => () => {} },
    sessionQuery: {
      listSessions: async () => { listed += 1; return deleted ? [] : [{ header, persisted: true }] },
      observeSession: async () => {
        observed += 1
        const events: SessionEvent[] = [
          { type: 'assistant/message', seq: 0, time: Date.now(), data: { turn: 1, step: 1, usage: { inputTokens: tokens } } },
          { type: 'step/end', seq: 1, time: Date.now(), data: { turn: 1, step: 1 } },
        ]
        return {
          header,
          projections: { asOfSeq: 1, values: { usagePanel: events.reduce(applyEvent, initState(undefined, 0)) } },
          get events() { throw new Error('projection reads must not materialize the complete log') },
          [Symbol.dispose]: () => { released += 1 },
        }
      },
      readSession: async () => { throw new Error('statistics must use the shared observation') },
      readTitle: async () => ({ title: 'test' }),
    },
    sessionProjectionCache: {
      // A cache miss is legitimate for live sessions / unavailable storage.
      cachedSnapshot: () => undefined,
      coldSnapshot: (_header: unknown, inherited: number, events: SessionEvent[]) => ({
        asOfSeq: 1,
        values: { usagePanel: events.reduce(applyEvent, initState(undefined, inherited)) },
      }),
    },
    connection: { rpc: { handle: (_channel: string, next: typeof handler) => { handler = next; return () => {} } } },
  }
  const ctx = {
    get: (name: string) => services[name],
    sessionProjections: services.sessionProjections,
    on: () => () => {},
    interval: () => () => {},
    effect: (effect: () => () => void) => cleanups.push(effect()),
  } as unknown as Context
  try {
    apply(ctx)
    // A full event-loop turn lets any boot microtasks run before the first request.
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(listed, 0)
    assert.equal(observed, 0)
    const read = async () => {
      const result = await handler('overview', { force: true })
      assert.equal(result.ok, true)
      if (!result.ok) throw new Error(result.error.message)
      return result.value
    }
    assert.equal((await read()).allTime.totals.total, 10)
    const second = await read()
    assert.equal(second.allTime.totals.total, 10)
    assert.equal(second.topSessions.length, 1)
    tokens = 17
    assert.equal((await read()).allTime.totals.total, 17)
    deleted = true
    assert.equal((await read()).allTime.totals.total, 0)
    assert.equal(observed, 3)
    assert.equal(released, observed)
  } finally {
    for (const cleanup of cleanups) cleanup()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousMagpie === undefined) delete process.env.MAGPIE_USAGE_FILE
    else process.env.MAGPIE_USAGE_FILE = previousMagpie
    rmSync(home, { recursive: true, force: true })
  }
})

test('SQLite statsCache is lazy-opened on first query/write and closed cleanly on ctx.effect dispose', async () => {
  const previousHome = process.env.DSH_HOME
  const previousMagpie = process.env.MAGPIE_USAGE_FILE
  const home = mkdtempSync(join(tmpdir(), 'usage-sqlite-lazy-'))
  process.env.DSH_HOME = home
  process.env.MAGPIE_USAGE_FILE = join(home, 'no-magpie-usage.jsonl')
  const cleanups: Array<() => void> = []
  let handler!: (endpoint: string, payload: unknown) => Promise<RpcResult<Overview>>
  const header = { id: 'session-lazy', createdAt: 1, isSeeded: false }
  const services: Record<string, unknown> = {
    settings: { describe: () => [{ ns: 'ui-conversation', value: {} }] },
    sessionProjections: { register: () => () => {} },
    sessionQuery: {
      listSessions: async () => [{ header, persisted: true }],
      observeSession: async () => {
        const events: SessionEvent[] = [
          { type: 'assistant/message', seq: 0, time: Date.now(), data: { turn: 1, step: 1, usage: { inputTokens: 42 } } },
          { type: 'step/end', seq: 1, time: Date.now(), data: { turn: 1, step: 1 } },
        ]
        return {
          header,
          projections: { asOfSeq: 1, values: { usagePanel: events.reduce(applyEvent, initState(undefined, 0)) } },
          [Symbol.dispose]: () => {},
        }
      },
      readTitle: async () => ({ title: 'lazy' }),
    },
    sessionProjectionCache: {
      cachedSnapshot: () => undefined,
      coldSnapshot: (_header: unknown, inherited: number, events: SessionEvent[]) => ({
        asOfSeq: 1,
        values: { usagePanel: events.reduce(applyEvent, initState(undefined, inherited)) },
      }),
    },
    connection: { rpc: { handle: (_channel: string, next: typeof handler) => { handler = next; return () => {} } } },
  }
  const ctx = {
    get: (name: string) => services[name],
    sessionProjections: services.sessionProjections,
    on: () => () => {},
    interval: () => () => {},
    effect: (effect: () => () => void) => cleanups.push(effect()),
  } as unknown as Context

  const dbPath = join(home, 'dsh-usage-panel.sqlite')
  try {
    apply(ctx)
    await new Promise<void>(resolve => setImmediate(resolve))
    await new Promise<void>(resolve => setTimeout(resolve, 25))
    // Must not open or create SQLite file eagerly during apply()
    assert.equal(existsSync(dbPath), false)

    const result = await handler('overview', { force: true })
    assert.equal(result.ok, true)
    await new Promise<void>(resolve => setImmediate(resolve))
    await new Promise<void>(resolve => setTimeout(resolve, 25))
    assert.equal(existsSync(dbPath), true)
  } finally {
    for (const cleanup of cleanups) cleanup()
    await new Promise<void>(resolve => setTimeout(resolve, 25))
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousMagpie === undefined) delete process.env.MAGPIE_USAGE_FILE
    else process.env.MAGPIE_USAGE_FILE = previousMagpie
    // Succeeds only when the SQLite DatabaseSync handle was closed on dispose
    rmSync(home, { recursive: true, force: true })
  }
})

function makeUsageState(tokens: number) {
  const events: SessionEvent[] = [
    { type: 'assistant/message', seq: 0, time: Date.now(), data: { turn: 1, step: 1, usage: { inputTokens: tokens } } },
    { type: 'step/end', seq: 1, time: Date.now(), data: { turn: 1, step: 1 } },
  ]
  return events.reduce(applyEvent, initState(undefined, 0))
}

test('warm SQLite cache serves immediately with SWR background refresh, single listSessions, and sessionsMore/projectsMore await inflight', async () => {
  const previousHome = process.env.DSH_HOME
  const previousMagpie = process.env.MAGPIE_USAGE_FILE
  const home = mkdtempSync(join(tmpdir(), 'usage-sqlite-swr-'))
  process.env.DSH_HOME = home
  process.env.MAGPIE_USAGE_FILE = join(home, 'no-magpie-usage.jsonl')

  const header = { id: 'session-swr', createdAt: 100, cwd: '/repo/swr', isSeeded: false }

  const mountPlugin = (opts: {
    tokens: () => number
    observeGate?: () => Promise<void>
    counters: { listed: number; observed: number }
  }) => {
    const cleanups: Array<() => void> = []
    let handler!: (endpoint: string, payload: unknown) => Promise<RpcResult<unknown>>
    const services: Record<string, unknown> = {
      settings: { describe: () => [{ ns: 'ui-conversation', value: {} }] },
      sessionProjections: { register: () => () => {} },
      sessionQuery: {
        listSessions: async () => {
          opts.counters.listed += 1
          return [{ header, persisted: true }]
        },
        observeSession: async () => {
          opts.counters.observed += 1
          if (opts.observeGate) await opts.observeGate()
          return {
            header,
            projections: { asOfSeq: 1, values: { usagePanel: makeUsageState(opts.tokens()), title: 'swr-session' } },
            [Symbol.dispose]: () => {},
          }
        },
        readTitle: async () => ({ title: 'swr-session' }),
      },
      sessionProjectionCache: { cachedSnapshot: () => undefined },
      connection: { rpc: { handle: (_channel: string, next: typeof handler) => { handler = next; return () => {} } } },
    }
    const ctx = {
      get: (name: string) => services[name],
      sessionProjections: services.sessionProjections,
      on: () => () => {},
      interval: () => () => {},
      effect: (effect: () => () => void) => cleanups.push(effect()),
    } as unknown as Context
    apply(ctx)
    return { handler, dispose: () => { for (const c of cleanups) c() } }
  }

  try {
    // 1. Prime SQLite cache with tokens = 100 via a cold scan.
    const primeCounters = { listed: 0, observed: 0 }
    const first = mountPlugin({ tokens: () => 100, counters: primeCounters })
    const primed = await first.handler('overview', { force: false }) as RpcResult<Overview>
    assert.equal(primed.ok, true)
    if (!primed.ok) throw new Error(primed.error.message)
    assert.equal(primed.value.allTime.totals.total, 100)
    // Single listSessions call across cache probe + scan + deferred put
    assert.equal(primeCounters.listed, 1)
    await new Promise<void>(resolve => setImmediate(resolve))
    await new Promise<void>(resolve => setTimeout(resolve, 25))
    assert.equal(primeCounters.listed, 1)
    first.dispose()

    // 2. Restart plugin with slow observeSession returning 250 tokens.
    let releaseBg!: () => void
    const bgGate = new Promise<void>(resolve => { releaseBg = resolve })
    const warmCounters = { listed: 0, observed: 0 }
    const second = mountPlugin({
      tokens: () => 250,
      observeGate: () => bgGate,
      counters: warmCounters,
    })

    // Non-forced overview() must return the cached 100 immediately without waiting on bgGate!
    const warmRes = await second.handler('overview', { force: false }) as RpcResult<Overview>
    assert.equal(warmRes.ok, true)
    if (!warmRes.ok) throw new Error(warmRes.error.message)
    assert.equal(warmRes.value.allTime.totals.total, 100)
    // listSessions called exactly once (reused by background scan)
    assert.equal(warmCounters.listed, 1)

    // sessionsMore() and projectsMore() started while sessionIndex is empty must await inflight
    const sessionsPagePromise = second.handler('sessions.more', { offset: 0, sort: 'tokens' }) as Promise<RpcResult<SessionPage>>
    const projectsPagePromise = second.handler('projects.more', { offset: 0, sort: 'tokens' }) as Promise<RpcResult<ProjectPage>>

    // Release the background scan
    releaseBg()
    const [sessionsPage, projectsPage] = await Promise.all([sessionsPagePromise, projectsPagePromise])
    assert.equal(sessionsPage.ok, true)
    if (!sessionsPage.ok) throw new Error(sessionsPage.error.message)
    assert.equal(sessionsPage.value.sessions.length, 1)
    assert.equal(sessionsPage.value.sessions[0]?.totals.total, 250)

    assert.equal(projectsPage.ok, true)
    if (!projectsPage.ok) throw new Error(projectsPage.error.message)
    assert.equal(projectsPage.value.rows.length, 1)
    assert.equal(projectsPage.value.rows[0]?.project, '/repo/swr')

    // Subsequent overview() returns the refreshed 250 from memory cache
    const refreshed = await second.handler('overview', { force: false }) as RpcResult<Overview>
    assert.equal(refreshed.ok, true)
    if (!refreshed.ok) throw new Error(refreshed.error.message)
    assert.equal(refreshed.value.allTime.totals.total, 250)
    assert.equal(warmCounters.listed, 1)
    second.dispose()
  } finally {
    await new Promise<void>(resolve => setTimeout(resolve, 25))
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousMagpie === undefined) delete process.env.MAGPIE_USAGE_FILE
    else process.env.MAGPIE_USAGE_FILE = previousMagpie
    rmSync(home, { recursive: true, force: true })
  }
})

test('SQLite ledger skips unchanged persisted sessions on non-forced scans and deletes removed sessions', async () => {
  const previousHome = process.env.DSH_HOME
  const previousMagpie = process.env.MAGPIE_USAGE_FILE
  const home = mkdtempSync(join(tmpdir(), 'usage-sqlite-ledger-'))
  process.env.DSH_HOME = home
  process.env.MAGPIE_USAGE_FILE = join(home, 'no-magpie-usage.jsonl')

  const headerA = { id: 'session-a', createdAt: 10, isSeeded: false }
  const headerB = { id: 'session-b', createdAt: 20, isSeeded: false }
  let seqA = 5
  let tokensA = 30
  let includeB = true
  const observedIds: string[] = []

  const mountPlugin = () => {
    const cleanups: Array<() => void> = []
    let handler!: (endpoint: string, payload: unknown) => Promise<RpcResult<Overview>>
    const services: Record<string, unknown> = {
      settings: { describe: () => [{ ns: 'ui-conversation', value: {} }] },
      sessionProjections: { register: () => () => {} },
      sessionQuery: {
        listSessions: async () => includeB
          ? [{ header: headerA, persisted: true }, { header: headerB, persisted: true }]
          : [{ header: headerA, persisted: true }],
        observeSession: async (id: string) => {
          observedIds.push(id)
          if (id === 'session-a') {
            return {
              header: headerA,
              projections: { asOfSeq: seqA, values: { usagePanel: makeUsageState(tokensA), title: 'A' } },
              [Symbol.dispose]: () => {},
            }
          }
          return {
            header: headerB,
            projections: { asOfSeq: 3, values: { usagePanel: makeUsageState(20), title: 'B' } },
            [Symbol.dispose]: () => {},
          }
        },
        readTitle: async (id: string) => ({ title: id }),
      },
      sessionProjectionCache: {
        cachedSnapshot: (meta: { id: string }) => {
          if (meta.id === 'session-a') {
            return { asOfSeq: seqA, values: { usagePanel: makeUsageState(tokensA), title: 'A' } }
          }
          if (meta.id === 'session-b') {
            return { asOfSeq: 3, values: { usagePanel: makeUsageState(20), title: 'B' } }
          }
          return undefined
        },
      },
      connection: { rpc: { handle: (_channel: string, next: typeof handler) => { handler = next; return () => {} } } },
    }
    const ctx = {
      get: (name: string) => services[name],
      sessionProjections: services.sessionProjections,
      on: () => () => {},
      interval: () => () => {},
      effect: (effect: () => () => void) => cleanups.push(effect()),
    } as unknown as Context
    apply(ctx)
    return { handler, dispose: () => { for (const c of cleanups) c() } }
  }

  try {
    // 1. Initial scan populates SQLite ledger for both sessions.
    const first = mountPlugin()
    const res1 = await first.handler('overview', { force: false })
    assert.equal(res1.ok, true)
    if (!res1.ok) throw new Error(res1.error.message)
    assert.equal(res1.value.allTime.totals.total, 50)
    assert.deepEqual(observedIds.sort(), ['session-a', 'session-b'])
    await new Promise<void>(resolve => setImmediate(resolve))
    await new Promise<void>(resolve => setTimeout(resolve, 25))
    first.dispose()

    // 2. Restart with session-a unchanged (seq 5) and session-b unchanged (seq 3).
    // Even on a fresh instance (empty in-memory sessionStateMap), ledger + cachedSnapshot
    // should skip observeSession for both sessions during the background refresh!
    observedIds.length = 0
    const second = mountPlugin()
    const res2 = await second.handler('overview', { force: false })
    assert.equal(res2.ok, true)
    // Wait for background scan to finish
    await new Promise<void>(resolve => setTimeout(resolve, 40))
    assert.deepEqual(observedIds, [])

    // 3. Advance session-a to seq 8 and remove session-b; restart and scan non-forced.
    // Since corpus shape changed (sessionsTotal 2 -> 1), SQLite stats misses and scans:
    // session-a must be re-observed (seq 8 != ledger 5), and session-b removed.
    seqA = 8
    tokensA = 90
    includeB = false
    const res3 = await second.handler('overview', { force: true })
    assert.equal(res3.ok, true)
    if (!res3.ok) throw new Error(res3.error.message)
    assert.equal(res3.value.allTime.totals.total, 90)
    assert.deepEqual(observedIds, ['session-a'])
    second.dispose()

    // Verify SQLite ledger persisted session-a = 8 and deleted session-b.
    const db = await openStatsCache(home, () => {})
    assert.ok(db !== null)
    assert.equal(await db.ledgerGet('session-a'), 8)
    assert.equal(await db.ledgerGet('session-b'), null)
    db.close()
  } finally {
    await new Promise<void>(resolve => setTimeout(resolve, 25))
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousMagpie === undefined) delete process.env.MAGPIE_USAGE_FILE
    else process.env.MAGPIE_USAGE_FILE = previousMagpie
    rmSync(home, { recursive: true, force: true })
  }
})

test('projection scan and fallback scan bound concurrency to 16', async () => {
  const previousHome = process.env.DSH_HOME
  const previousMagpie = process.env.MAGPIE_USAGE_FILE
  const home = mkdtempSync(join(tmpdir(), 'usage-concurrency-'))
  process.env.DSH_HOME = home
  process.env.MAGPIE_USAGE_FILE = join(home, 'no-magpie-usage.jsonl')

  const totalSessions = 40
  const records = Array.from({ length: totalSessions }, (_, i) => ({
    header: { id: `session-${i}`, createdAt: i + 1, isSeeded: false },
    persisted: true,
  }))

  let inFlightProj = 0
  let maxInFlightProj = 0
  const cleanups: Array<() => void> = []
  let handler!: (endpoint: string, payload: unknown) => Promise<RpcResult<Overview>>

  const services: Record<string, unknown> = {
    settings: { describe: () => [{ ns: 'ui-conversation', value: {} }] },
    sessionProjections: { register: () => () => {} },
    sessionQuery: {
      listSessions: async () => records,
      observeSession: async (id: string) => {
        inFlightProj += 1
        if (inFlightProj > maxInFlightProj) maxInFlightProj = inFlightProj
        await new Promise<void>(resolve => setTimeout(resolve, 5))
        inFlightProj -= 1
        return {
          header: { id, createdAt: 1, isSeeded: false },
          projections: { asOfSeq: 1, values: { usagePanel: makeUsageState(1), title: id } },
          [Symbol.dispose]: () => {},
        }
      },
      readTitle: async (id: string) => ({ title: id }),
    },
    sessionProjectionCache: { cachedSnapshot: () => undefined },
    connection: { rpc: { handle: (_channel: string, next: typeof handler) => { handler = next; return () => {} } } },
  }
  const ctx = {
    get: (name: string) => services[name],
    sessionProjections: services.sessionProjections,
    on: () => () => {},
    interval: () => () => {},
    effect: (effect: () => () => void) => cleanups.push(effect()),
  } as unknown as Context

  try {
    apply(ctx)
    const projRes = await handler('overview', { force: true })
    assert.equal(projRes.ok, true)
    if (!projRes.ok) throw new Error(projRes.error.message)
    assert.equal(projRes.value.allTime.totals.total, totalSessions)
    assert.ok(maxInFlightProj > 1, `expected parallel observeSession, got max concurrency ${maxInFlightProj}`)
    assert.ok(maxInFlightProj <= 16, `expected concurrency <= 16, got ${maxInFlightProj}`)

    // Fallback scan concurrency & pre-listed sessions reuse
    let inFlightFallback = 0
    let maxInFlightFallback = 0
    let fallbackListCalls = 0
    const now = Date.now()
    const fallbackSq = {
      listSessions: async () => { fallbackListCalls += 1; return records },
      readSession: async (id: string) => {
        inFlightFallback += 1
        if (inFlightFallback > maxInFlightFallback) maxInFlightFallback = inFlightFallback
        await new Promise<void>(resolve => setTimeout(resolve, 5))
        inFlightFallback -= 1
        return {
          session: { id, createdAt: 1, isSeeded: false },
          inheritedEventCount: 0,
          events: [
            { type: 'assistant/message', seq: 0, time: now, data: { turn: 1, step: 1, usage: { inputTokens: 2 } } },
            { type: 'step/end', seq: 1, time: now, data: { turn: 1, step: 1 } },
          ],
        }
      },
      readTitle: async () => undefined,
    } as unknown as HostSessionQuery

    const fbRes = await scanFallback({
      sq: fallbackSq,
      providerNames: {},
      logFailure: assert.fail,
      storeIndex: () => {},
      storeFailed: () => {},
      sessions: records as never,
    }, now)
    assert.equal(fbRes.allTime.totals.total, totalSessions * 2)
    assert.equal(fallbackListCalls, 0)
    assert.ok(maxInFlightFallback > 1, `expected parallel readSession, got max concurrency ${maxInFlightFallback}`)
    assert.ok(maxInFlightFallback <= 16, `expected concurrency <= 16, got ${maxInFlightFallback}`)
  } finally {
    for (const c of cleanups) c()
    await new Promise<void>(resolve => setTimeout(resolve, 25))
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousMagpie === undefined) delete process.env.MAGPIE_USAGE_FILE
    else process.env.MAGPIE_USAGE_FILE = previousMagpie
    rmSync(home, { recursive: true, force: true })
  }
})
