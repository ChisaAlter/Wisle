/** Connection-wide global terminal activity feed: zero WS open/cancel on session switches. */
import { afterEach, expect, it, vi } from 'vitest'
import { RemoteStream, type ClientRemote } from '@deepseek-ai/dsh-api-gateway/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { streamMethod } from '@deepseek-ai/dsh-remote-mock'
import type {} from '@deepseek-ai/dsh-api-terminal-controller/remote'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TerminalRemote } from '../src/client/model.ts'
import { TerminalRosters, type TerminalRostersOptions } from '../src/client/roster.ts'
import type { WebTerminalId, WebTerminalInfo } from '../src/types.ts'

const sessionId = 'session' as SessionId
const otherSessionId = 'session-2' as SessionId
const info: WebTerminalInfo = { id: 'agent-terminal' as WebTerminalId, sessionId, shell: { name: 'zsh', path: '/bin/zsh', args: ['-i'] }, title: 'dev server', cwd: '/workspace', rows: 24, cols: 80, state: 'running', exitCode: null, origin: 'agent', control: 'agent', sandboxMode: 'workspace-write' }
const otherInfo: WebTerminalInfo = { ...info, id: 'other-terminal' as WebTerminalId, sessionId: otherSessionId, title: 'worker' }
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

function fixture(options: TerminalRostersOptions = {}) {
  const sources: ReadableStreamDefaultController<WebTerminalInfo[]>[] = []
  const cancelled: number[] = []
  const remote: Pick<TerminalRemote, 'watch'> = {
    watch: vi.fn<TerminalRemote['watch']>(streamMethod<TerminalRemote['watch']>(async function* (_session, signal) {
      const index = sources.length
      const reader = new ReadableStream<WebTerminalInfo[]>({ start(controller) { sources.push(controller) } }).getReader()
      // Cancelling the reader wakes the pending read so stream disposal can finish this generator.
      signal?.addEventListener('abort', () => { reader.cancel().catch(() => { /* An ended stream already released or errored this reader. */ }) }, { once: true })
      try {
        while (true) {
          const next = await reader.read()
          if (next.done) return
          yield next.value
        }
      } finally {
        cancelled.push(index)
        reader.releaseLock()
      }
    })),
  }
  const gateway: Pick<ClientRemote, '$stream'> = { $stream: streamOptions => new RemoteStream({ generation: createSnapshotStore(undefined) }, streamOptions) }
  const received = vi.fn<(session: SessionId, terminals: readonly WebTerminalInfo[]) => void>()
  const failed = vi.fn<(error: unknown) => void>()
  const rosters = new TerminalRosters(gateway, remote, received, failed, options)
  cleanups.push(() => rosters.dispose())
  return { rosters, remote, sources, cancelled, received, failed }
}

it('shares one connection-wide global stream across sessions with 0 open/cancel on switch and replays cached rosters', async () => {
  const h = fixture()
  const first = vi.fn()
  const releaseFirst = h.rosters.watch(sessionId, first)
  await expect.poll(() => h.sources.length).toBe(1)
  expect(h.remote.watch).toHaveBeenCalledExactlyOnceWith(undefined, expect.any(AbortSignal))
  h.sources[0]?.enqueue([info, otherInfo])
  await expect.poll(() => first.mock.calls.length).toBe(1)
  expect(first).toHaveBeenCalledWith([info])
  expect(h.received).toHaveBeenCalledWith(sessionId, [info])
  expect(h.received).toHaveBeenCalledWith(otherSessionId, [otherInfo])

  // Switch away from sessionId to otherSessionId and back: 0 WS open, 0 WS cancel.
  releaseFirst()
  releaseFirst()
  expect(h.cancelled).toEqual([])
  const second = vi.fn()
  const releaseSecond = h.rosters.watch(otherSessionId, second)
  expect(second).toHaveBeenCalledExactlyOnceWith([otherInfo])
  expect(h.remote.watch).toHaveBeenCalledOnce()
  expect(h.cancelled).toEqual([])
  expect(h.rosters.activitySummary(sessionId)).toEqual({
    sessionId,
    terminalCount: 1,
    activeTerminalCount: 1,
    agentTerminalCount: 1,
  })
  expect(h.rosters.activitySummary('empty-session' as SessionId)).toEqual({
    sessionId: 'empty-session',
    terminalCount: 0,
    activeTerminalCount: 0,
    agentTerminalCount: 0,
  })
  releaseSecond()
  expect(h.cancelled).toEqual([])
  expect(h.sources).toHaveLength(1)
})

it('opens zero streams when canWatch returns false (LiveShare viewer owner-only contract)', async () => {
  const h = fixture({ canWatch: () => false })
  const release = h.rosters.watch(sessionId, vi.fn())
  h.rosters.resume()
  await new Promise(resolve => setTimeout(resolve, 15))
  expect(h.remote.watch).not.toHaveBeenCalled()
  expect(h.sources).toHaveLength(0)
  release()
})

it('contains a failing listener while other watchers keep receiving rosters', async () => {
  const h = fixture()
  const failure = new Error('listener failed')
  h.rosters.watch(sessionId, () => { throw failure })
  const healthy = vi.fn()
  h.rosters.watch(sessionId, healthy)
  await expect.poll(() => h.sources.length).toBe(1)
  h.sources[0]?.enqueue([info])
  await expect.poll(() => healthy.mock.calls.length).toBe(1)
  expect(h.failed).toHaveBeenCalledWith(failure)
})

it('reports a stream failure and starts a new stream for the next watcher', async () => {
  const h = fixture()
  h.rosters.watch(sessionId, vi.fn())
  await expect.poll(() => h.sources.length).toBe(1)
  h.sources[0]?.enqueue([info])
  h.sources[0]?.error(new Error('Host method unavailable'))
  await expect.poll(() => h.failed.mock.calls.length).toBe(1)
  h.rosters.watch(sessionId, vi.fn())
  await expect.poll(() => h.sources.length).toBe(2)
})

it('reports a roster that closes before its first frame', async () => {
  const h = fixture()
  h.rosters.watch(sessionId, vi.fn())
  await expect.poll(() => h.sources.length).toBe(1)
  h.sources[0]?.close()
  await expect.poll(() => h.failed.mock.calls.length).toBe(1)
  expect(String(h.failed.mock.calls[0]?.[0])).toContain('ended before its first frame')
})

it('treats an end after the first frame as a carrier interruption rather than a failure', async () => {
  const h = fixture()
  h.rosters.watch(sessionId, vi.fn())
  await expect.poll(() => h.sources.length).toBe(1)
  h.sources[0]?.enqueue([info])
  await expect.poll(() => h.received.mock.calls.length).toBe(1)
  h.sources[0]?.close()
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(h.failed).not.toHaveBeenCalled()
})

it('keeps a replacement stream when an earlier watcher releases after its stream failed', async () => {
  const h = fixture()
  const releaseFailed = h.rosters.watch(sessionId, vi.fn())
  await expect.poll(() => h.sources.length).toBe(1)
  h.sources[0]?.error(new Error('broken'))
  await expect.poll(() => h.failed.mock.calls.length).toBe(1)
  const current = vi.fn()
  h.rosters.watch(sessionId, current)
  await expect.poll(() => h.sources.length).toBe(2)
  releaseFailed()
  h.sources[1]?.enqueue([info])
  await expect.poll(() => current.mock.calls.length).toBe(1)
})

it('reopens a failed stream for its remaining watchers on resume and leaves live streams alone', async () => {
  const h = fixture()
  const watcher = vi.fn()
  h.rosters.watch(sessionId, watcher)
  await expect.poll(() => h.sources.length).toBe(1)
  h.rosters.resume()
  expect(h.remote.watch).toHaveBeenCalledOnce()
  h.sources[0]?.error(new Error('Host method unavailable'))
  await expect.poll(() => h.failed.mock.calls.length).toBe(1)
  h.rosters.resume()
  await expect.poll(() => h.sources.length).toBe(2)
  h.sources[1]?.enqueue([info])
  await expect.poll(() => watcher.mock.calls.length).toBe(1)
  expect(watcher).toHaveBeenCalledWith([info])
})

it('accepts a release that arrives after disposal', async () => {
  const h = fixture()
  const release = h.rosters.watch(sessionId, vi.fn())
  await expect.poll(() => h.sources.length).toBe(1)
  await h.rosters.dispose()
  expect(h.cancelled).toEqual([0])
  release()
  expect(h.remote.watch).toHaveBeenCalledOnce()
})
