import { describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { ok } from '@deepseek-ai/dsh-remote-mock'
import { BlankSessionCoordinator, blankOperationKey, orderBlankCandidates } from '../src/blank-reuse.ts'
import { SessionManager } from '../src/client/sessions/manager.ts'
import type { SessionRemotes } from '../src/client/sessions/remotes.ts'
import type { SessionEnsureBlankValue, SessionReadBaseline } from '../src/types.ts'

const sid = (id: string) => brandString<SessionId>(id)
const wid = (id: string) => brandString<WorkspaceId>(id)

function makeBlankBaseline(id: SessionId, cwd = '/work/a'): SessionReadBaseline {
  return {
    type: 'baseline',
    header: {
      version: 4,
      id,
      cwd,
      createdAt: 1_700_000_000_000,
      isSeeded: false,
      delegationDepth: 0,
    },
    version: { generation: 4, revision: 'live:-1' },
    cursor: -1,
    durableCursor: -1,
    essential: {
      running: false,
      blank: true,
      hasPendingInteraction: false,
      composerPolicy: 'editable',
    },
    projections: { asOfSeq: -1, values: {} },
    page: {
      blocks: [],
      records: [],
      hasMore: false,
      totalBytes: 0,
      truncated: false,
    },
    readModelSource: 'live',
  }
}

function makeEnsureBlankReceipt(id: SessionId, reused: boolean, cwd = '/work/a'): SessionEnsureBlankValue {
  return {
    sessionId: id,
    reused,
    session: {
      sessionId: id,
      agentAvailable: true,
      running: false,
      blank: true,
      cwd,
      updatedAt: 1_700_000_000_000,
    },
    baseline: makeBlankBaseline(id, cwd),
  }
}

describe('BlankSessionPort.ensureBlank concurrency, idempotency & zero-follow hydration', () => {
  it('deduplicates concurrent and retried operationId calls while isolating distinct targets', async () => {
    const coordinator = new BlankSessionCoordinator()
    let invocations = 0
    let releaseFirst!: () => void
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve })

    const keyA = blankOperationKey('op-1', 'ws:w1', undefined)
    const keyB = blankOperationKey('op-1', 'ws:w2', undefined)
    const keyPreset = blankOperationKey('op-1', 'ws:w1', 'preset-x')
    expect(keyA).not.toBe(keyB)
    expect(keyA).not.toBe(keyPreset)

    const first = coordinator.run(keyA, 'ws:w1', async () => {
      invocations += 1
      await gate
      return makeEnsureBlankReceipt(sid('blank-1'), true)
    })
    const concurrentSameOp = coordinator.run(keyA, 'ws:w1', async () => {
      invocations += 1
      return makeEnsureBlankReceipt(sid('should-not-run'), false)
    })

    releaseFirst()
    const [r1, r2] = await Promise.all([first, concurrentSameOp])
    expect(invocations).toBe(1)
    expect(r1.sessionId).toBe(sid('blank-1'))
    expect(r2).toBe(r1)

    // Retry with same operationId after completion returns deterministic cached receipt
    const retry = await coordinator.run(keyA, 'ws:w1', async () => {
      invocations += 1
      return makeEnsureBlankReceipt(sid('should-not-run-2'), false)
    })
    expect(invocations).toBe(1)
    expect(retry).toBe(r1)

    // Different location with same operationId executes independently
    const otherLoc = await coordinator.run(keyB, 'ws:w2', async () => {
      invocations += 1
      return makeEnsureBlankReceipt(sid('blank-2'), false, '/work/b')
    })
    expect(invocations).toBe(2)
    expect(otherLoc.sessionId).toBe(sid('blank-2'))
  })

  it('serializes concurrent distinct operations on the same location in arrival order', async () => {
    const coordinator = new BlankSessionCoordinator()
    const order: string[] = []
    let releaseFirst!: () => void
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve })

    const p1 = coordinator.run(blankOperationKey('op-a', 'ws:w1', undefined), 'ws:w1', async () => {
      order.push('start-1')
      await gate
      order.push('end-1')
      return makeEnsureBlankReceipt(sid('s1'), true)
    })
    const p2 = coordinator.run(blankOperationKey('op-b', 'ws:w1', undefined), 'ws:w1', async () => {
      order.push('start-2')
      order.push('end-2')
      return makeEnsureBlankReceipt(sid('s1'), true)
    })

    await Promise.resolve()
    expect(order).toEqual(['start-1'])
    releaseFirst()
    await Promise.all([p1, p2])
    expect(order).toEqual(['start-1', 'end-1', 'start-2', 'end-2'])
  })

  it('orders preferredSessionId first without duplicating candidates', () => {
    const ordered = orderBlankCandidates(sid('b'), [sid('a'), sid('b'), sid('c'), sid('a')])
    expect(ordered).toEqual([sid('b'), sid('a'), sid('c')])
  })

  it('hydrates ReadBaseline from ensureBlank with 0 secondary session/follow or session/readOpen RPCs', async () => {
    const blankId = sid('reused-blank-1')
    const ensureBlankSpy = vi.fn(async () => ok(makeEnsureBlankReceipt(blankId, true)))
    const followSpy = vi.fn()
    const readOpenSpy = vi.fn()
    const remotes = {
      $stream: vi.fn(),
      commands: { execute: vi.fn() },
      subagents: { prompt: vi.fn(), interruptByUser: vi.fn() },
      session: {
        ensureBlank: ensureBlankSpy,
        follow: followSpy,
        readOpen: readOpenSpy,
      },
    } as unknown as SessionRemotes
    const manager = new SessionManager(remotes)

    const result = await manager.ensureBlank({
      operationId: 'op-reuse-1',
      workspaceId: wid('ws-1'),
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.sessionId).toBe(blankId)
      expect(result.value.reused).toBe(true)
    }

    // Session is already hydrated and open: calling open() issues ZERO follow/readOpen streams!
    const session = manager.get(blankId)
    expect(session.getSnapshot().openState).toBe('open')
    expect(session.getSnapshot().blank).toBe(true)
    await session.open()
    expect(followSpy).not.toHaveBeenCalled()
    expect(readOpenSpy).not.toHaveBeenCalled()
    expect(ensureBlankSpy).toHaveBeenCalledTimes(1)

    await manager.dispose()
  })
})
