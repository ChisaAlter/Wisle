import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { BlankSessionCoordinator, blankOperationKey, orderBlankCandidates } from '../src/blank-reuse.ts'
import type { SessionEnsureBlankValue, SessionReadBaseline } from '../src/types.ts'

const sid = (id: string) => brandString<SessionId>(id)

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

describe('BlankSessionPort.ensureBlank concurrency, idempotency', () => {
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
    expect(blankOperationKey('op-1', 'ws:w1', undefined, 'peer-one'))
      .not.toBe(blankOperationKey('op-1', 'ws:w1', undefined, 'peer-two'))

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

  it('releases a failed operation and allows the same caller to retry it', async () => {
    const coordinator = new BlankSessionCoordinator()
    const key = blankOperationKey('failed-op', 'ws:w1', undefined, 'peer-one')
    await expect(coordinator.run(key, 'ws:w1', async () => { throw new Error('creation failed') }))
      .rejects.toThrow('creation failed')
    const receipt = makeEnsureBlankReceipt(sid('new-blank'), false)
    await expect(coordinator.run(key, 'ws:w1', async () => receipt)).resolves.toBe(receipt)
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
})
