import { mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { ToolCallId, createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, interruptedTurnClosers } from '@deepseek-ai/dsh-session'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import {
  JsonlSessionPersistence,
  MAX_ZSTD_FRAME_EVENTS,
  MAX_ZSTD_FRAME_UNCOMPRESSED_BYTES,
  readModelPath,
  splitEventsForZstdFrames,
} from '../src/index.ts'
import { eventLines, logPath, toHeaderLine } from '../src/format.ts'
import { publishReadModelAtomic } from '../src/read-model.ts'
import { compressZstdFrame, createZstdFrameDecoder, scanZstdFrames } from '../src/zstd.ts'

const createdRoots: string[] = []

async function createTempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-read-model-'))
  createdRoots.push(dir)
  return dir
}

afterEach(async () => {
  while (createdRoots.length > 0) {
    const dir = createdRoots.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

async function buildTurns(id: SessionId, turns: number, opts: { toolEvery?: number; leaveInterrupted?: boolean; largePayloadTurn?: number } = {}): Promise<readonly SessionEvent[]> {
  const { toolEvery = 4, leaveInterrupted = false, largePayloadTurn } = opts
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(MemorySessionDataService)
  const session = await createUnpublishedSession(ctx, { id })
  for (let turn = 1; turn <= turns; turn += 1) {
    const user = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `Turn ${turn} prompt` }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    if (turn === 1) {
      session.append('session/title', { title: `Session ${id}`, messageSeqs: [user.seq], source: { kind: 'fallback' } })
    }
    session.append('turn/start', { turn })
    let step = 1
    session.append('step/start', { turn, step })
    if (toolEvery > 0 && turn % toolEvery === 0) {
      const callId = ToolCallId(`call-${turn}`)
      const args = JSON.stringify({ path: `src/file-${turn}.ts` })
      session.append('assistant/message', {
        stream: [],
        turn,
        step,
        message: createAssistantMessage({
          content: [{ type: 'tool-call', id: callId, name: 'read', arguments: args }],
          source: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
        }),
      }, { surfaceOp: 'append' })
      const callEv = session.append('tool/call', { turn, step, callId, name: 'read', arguments: args })
      const body = largePayloadTurn === turn ? 'X'.repeat(24 * 1024) : `result-${turn}`
      session.append('tool/result', {
        turn,
        step,
        message: createToolResultMessage({
          callId,
          content: [{ type: 'text', text: body }],
          isError: false,
        }),
      }, { surfaceOp: 'append', sourceEventSeqs: [callEv.seq] })
      session.append('step/end', { turn, step })
      step += 1
      session.append('step/start', { turn, step })
    }
    if (leaveInterrupted && turn === turns) {
      // Leave final turn open without step/end or turn/end
      break
    }
    session.append('assistant/message', {
      stream: [],
      turn,
      step,
      message: createAssistantMessage({
        content: [{ type: 'text', text: `Answer for turn ${turn}\n${'const a = 1;\n'.repeat(8)}` }],
        source: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  return session.snapshotEvents()
}

function makeHeader(id: SessionId, cwd: string, extra: Partial<SessionHeader> = {}): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id,
    cwd,
    createdAt: 1_700_000_000_000,
    isSeeded: false,
    delegationDepth: 0,
    ...extra,
  }
}

describe('Versioned Read Model & Bounded Zstd Frames', () => {
  it('enforces uncompressed byte and event count caps per Zstd frame on writes', async () => {
    const root = await createTempRoot()
    const id = brandString<SessionId>('bounded-zstd-160')
    const events = await buildTurns(id, 40, { toolEvery: 2 })
    expect(events.length).toBeGreaterThan(MAX_ZSTD_FRAME_EVENTS * 3)

    const chunks = splitEventsForZstdFrames(events)
    expect(chunks.length).toBeGreaterThan(3)
    for (const chunk of chunks) {
      const lines = chunk.trimEnd().split('\n')
      expect(lines.length).toBeLessThanOrEqual(MAX_ZSTD_FRAME_EVENTS)
      if (lines.length > 1) {
        expect(Buffer.byteLength(chunk, 'utf8')).toBeLessThanOrEqual(MAX_ZSTD_FRAME_UNCOMPRESSED_BYTES)
      }
    }

    const pers = new JsonlSessionPersistence(new Context(), { root, compression: 'zstd' })
    const header = makeHeader(id, root)
    const handle = await pers.create(header)
    await handle.append(events)
    await handle.close()

    const fileBytes = await readFile(logPath(root, root, id, 'zstd'))
    const { frames, tornStart } = scanZstdFrames(fileBytes)
    expect(tornStart).toBeUndefined()
    // 1 header frame + multiple bounded event frames
    expect(frames.length).toBeGreaterThan(4)

    const decoder = createZstdFrameDecoder()
    try {
      let frameIdx = 0
      for (const plaintext of decoder.decode(fileBytes, frames)) {
        if (frameIdx > 0) {
          const lines = plaintext.toString('utf8').trimEnd().split('\n')
          expect(lines.length).toBeLessThanOrEqual(MAX_ZSTD_FRAME_EVENTS)
          if (lines.length > 1) {
            expect(plaintext.byteLength).toBeLessThanOrEqual(MAX_ZSTD_FRAME_UNCOMPRESSED_BYTES)
          }
        }
        frameIdx += 1
      }
    } finally {
      decoder.close()
    }
  })

  it('serves indexed tail and older pages without reading all frames and matches full log exactly', async () => {
    const root = await createTempRoot()
    const id = brandString<SessionId>('indexed-paging-80')
    const events = await buildTurns(id, 80, { toolEvery: 4 })

    const writer = new JsonlSessionPersistence(new Context(), { root, compression: 'zstd' })
    const handle = await writer.create(makeHeader(id, root))
    await handle.append(events)
    await handle.close()

    await writer.ensureReadModel(id)

    // Fresh cold persistence instance (empty in-memory caches)
    const reader = new JsonlSessionPersistence(new Context(), { root, compression: 'zstd' })
    const tail = await reader.readIndexedPage(id, {
      maxMessages: 20,
      turnWindow: { minMessages: 10, minTurns: 2 },
    })
    expect(tail.trace.source).toBe('read-model')
    expect(tail.durableCommittedSeq).toBe(events.length - 1)
    expect(tail.cursor).toBe(events.length - 1)
    expect(tail.hasMore).toBe(true)
    expect(tail.trace.framesRead).toBeLessThan(tail.trace.totalFrames)

    // Verify older middle page (well outside the 64-event tailCache) reads only targeted Zstd frames
    const middleBeforeSeq = Math.floor(events.length / 2)
    const older = await reader.readIndexedPage(id, {
      beforeSeq: middleBeforeSeq,
      throughSeq: tail.cursor,
      maxMessages: 10,
      turnWindow: { minMessages: 6, minTurns: 2 },
    })
    expect(older.trace.source).toBe('read-model')
    expect(older.trace.usedTailCache).toBe(false)
    expect(older.trace.framesRead).toBeGreaterThan(0)
    expect(older.trace.framesRead).toBeLessThan(older.trace.totalFrames)
    expect(older.events.at(-1)!.seq).toBe(middleBeforeSeq - 1)
    // Bit-exact match with original events
    const expectedSlice = events.slice(older.events[0]!.seq, middleBeforeSeq)
    expect(older.events).toEqual(expectedSlice)
  })

  it('handles legacy single-giant-frame V4 files via tailCache with 0 Zstd frame decodes on cold open', async () => {
    const root = await createTempRoot()
    const id = brandString<SessionId>('legacy-giant-frame')
    const events = await buildTurns(id, 60, { toolEvery: 3 })
    const header = makeHeader(id, root)

    // First create normally so directory exists, then replace with a legacy single-event-frame V4 file
    const pers = new JsonlSessionPersistence(new Context(), { root, compression: 'zstd' })
    const h = await pers.create(header)
    await h.flush()
    await h.close()

    const headerFrame = await compressZstdFrame(JSON.stringify(toHeaderLine(header)) + '\n')
    const giantEventFrame = await compressZstdFrame(eventLines(events) + '\n')
    await writeFile(logPath(root, root, id, 'zstd'), Buffer.concat([headerFrame, giantEventFrame]))

    // First read builds sidecar (full-fallback), second cold instance opens via tailCache!
    const cold1 = new JsonlSessionPersistence(new Context(), { root, compression: 'zstd' })
    await cold1.ensureReadModel(id)

    const cold2 = new JsonlSessionPersistence(new Context(), { root, compression: 'zstd' })
    const page = await cold2.readIndexedPage(id, { maxMessages: 8, turnWindow: { minMessages: 4, minTurns: 2 } })
    expect(page.trace.source).toBe('read-model')
    expect(page.trace.usedTailCache).toBe(true)
    expect(page.trace.framesRead).toBe(0)
    expect(page.trace.totalFrames).toBe(1)
    expect(page.events).toEqual(events.slice(page.events[0]!.seq))
  })

  it('never pollutes durableCommittedSeq or V4 log with logical interrupted-turn closers', async () => {
    const root = await createTempRoot()
    const id = brandString<SessionId>('interrupted-turn')
    const events = await buildTurns(id, 5, { leaveInterrupted: true })
    const expectedClosers = interruptedTurnClosers(events)
    expect(expectedClosers.length).toBeGreaterThan(0)

    const pers = new JsonlSessionPersistence(new Context(), { root, compression: 'zstd' })
    const h = await pers.create(makeHeader(id, root))
    await h.append(events)
    await h.close()
    const fileBefore = await readFile(logPath(root, root, id, 'zstd'))

    const index = await pers.ensureReadModel(id)
    expect(index.durableCommittedSeq).toBe(events.length - 1)
    expect(index.indexedThroughSeq).toBe(events.length - 1)
    expect(index.indexedThroughSeq).toBeLessThanOrEqual(index.durableCommittedSeq)
    expect(index.hasInterruptedTurn).toBe(true)

    const cold = new JsonlSessionPersistence(new Context(), { root, compression: 'zstd' })
    const tail = await cold.readIndexedPage(id, { maxMessages: 50 })
    expect(tail.durableCommittedSeq).toBe(events.length - 1)
    expect(tail.cursor).toBe(events.length - 1 + expectedClosers.length)
    expect(tail.events).toEqual([...events, ...expectedClosers])
    // V4 log bytes must remain byte-for-byte untouched
    const fileAfter = await readFile(logPath(root, root, id, 'zstd'))
    expect(fileAfter.equals(fileBefore)).toBe(true)
  })

  it('catches up small appended tails incrementally and fails closed on corrupt or tampered sidecar', async () => {
    const root = await createTempRoot()
    const id = brandString<SessionId>('catchup-and-failclosed')
    const full = await buildTurns(id, 10, { toolEvery: 5 })
    const splitAt = full.length - 6
    const firstBatch = full.slice(0, splitAt)
    const secondBatch = full.slice(splitAt)

    const pers = new JsonlSessionPersistence(new Context(), { root, compression: 'zstd' })
    const h = await pers.create(makeHeader(id, root))
    await h.append(firstBatch)
    await h.close()
    await pers.ensureReadModel(id)

    // Append second batch on a fresh writer -> sidecar lags by 1 small frame
    const writer2 = new JsonlSessionPersistence(new Context(), { root, compression: 'zstd' })
    const h2 = await writer2.open(id, 'write')
    await h2.append(secondBatch)
    await h2.close()

    const coldCatchup = new JsonlSessionPersistence(new Context(), { root, compression: 'zstd' })
    const caughtUp = await coldCatchup.readIndexedPage(id, { maxMessages: 50 })
    expect(caughtUp.trace.source).toBe('read-model-catchup')
    expect(caughtUp.durableCommittedSeq).toBe(full.length - 1)
    expect(caughtUp.events).toEqual(full)

    // Corrupt sidecar JSON -> Fail-Closed full fallback
    const sidecar = readModelPath(root, id)
    await writeFile(sidecar, '{corrupt json!!!', 'utf8')
    const coldCorrupt = new JsonlSessionPersistence(new Context(), { root, compression: 'zstd' })
    const afterCorrupt = await coldCorrupt.readIndexedPage(id, { maxMessages: 50 })
    expect(afterCorrupt.trace.source).toBe('full-fallback')
    expect(afterCorrupt.trace.fallbackReason).toBe('invalid-json')
    expect(afterCorrupt.events).toEqual(full)

    // Tamper schemaVersion & integrityDigest -> Fail-Closed full fallback
    const validIndex = await coldCorrupt.ensureReadModel(id)
    await writeFile(sidecar, JSON.stringify({ ...validIndex, schemaVersion: 999 }), 'utf8')
    const coldTampered = new JsonlSessionPersistence(new Context(), { root, compression: 'zstd' })
    const afterTamper = await coldTampered.readIndexedPage(id, { maxMessages: 50 })
    expect(afterTamper.trace.source).toBe('full-fallback')
    expect(afterTamper.trace.fallbackReason).toBe('schema-version-mismatch:999')
    expect(afterTamper.events).toEqual(full)

    // Tamper indexedThroughSeq > durableCommittedSeq -> Fail-Closed full fallback
    await writeFile(sidecar, JSON.stringify({ ...validIndex, indexedThroughSeq: validIndex.durableCommittedSeq + 5 }), 'utf8')
    const coldBadCursor = new JsonlSessionPersistence(new Context(), { root, compression: 'zstd' })
    const afterBadCursor = await coldBadCursor.readIndexedPage(id, { maxMessages: 50 })
    expect(afterBadCursor.trace.source).toBe('full-fallback')
    expect(afterBadCursor.trace.fallbackReason).toBe('cursor-invariant-violation')
    expect(afterBadCursor.events).toEqual(full)
  })

  it('retries publishReadModelAtomic on transient Windows rename errors and succeeds cleanly', async () => {
    const root = await createTempRoot()
    const id = brandString<SessionId>('atomic-retry-success')
    const events = await buildTurns(id, 2)
    const pers = new JsonlSessionPersistence(new Context(), { root, compression: 'zstd' })
    const h = await pers.create(makeHeader(id, root))
    await h.append(events)
    await h.close()
    const index = await pers.ensureReadModel(id)

    const targetPath = join(root, 'custom-sidecar', 'retry-ok.json')
    const retryDelays: number[] = []
    const transientCodes = ['EPERM', 'EBUSY', 'EACCES'] as const
    let attempts = 0

    await publishReadModelAtomic(targetPath, index, {
      rename: async (from, to) => {
        attempts += 1
        if (attempts <= transientCodes.length) {
          throw Object.assign(new Error(`transient ${transientCodes[attempts - 1]}`), {
            code: transientCodes[attempts - 1],
          })
        }
        await rename(from, to)
      },
      wait: async (ms) => {
        retryDelays.push(ms)
      },
    })

    expect(attempts).toBe(4)
    expect(retryDelays).toEqual([15, 40, 80])
    expect(JSON.parse(await readFile(targetPath, 'utf8'))).toEqual(index)
    const dirEntries = await readdir(join(root, 'custom-sidecar'))
    expect(dirEntries).toEqual(['retry-ok.json'])
  })

  it('cleans up temp file and rethrows original error when rename retries are exhausted or non-retryable', async () => {
    const root = await createTempRoot()
    const id = brandString<SessionId>('atomic-retry-exhausted')
    const events = await buildTurns(id, 2)
    const pers = new JsonlSessionPersistence(new Context(), { root, compression: 'zstd' })
    const h = await pers.create(makeHeader(id, root))
    await h.append(events)
    await h.close()
    const index = await pers.ensureReadModel(id)

    const dir = join(root, 'custom-sidecar-fail')
    const exhaustedPath = join(dir, 'exhausted.json')
    const busyError = Object.assign(new Error('EBUSY: file locked'), { code: 'EBUSY' })
    const delays: number[] = []
    let attempts = 0
    let seenTempFile = ''

    await expect(publishReadModelAtomic(exhaustedPath, index, {
      rename: async (from) => {
        attempts += 1
        seenTempFile = from
        throw busyError
      },
      wait: async (ms) => {
        delays.push(ms)
      },
    })).rejects.toBe(busyError)

    expect(attempts).toBe(4)
    expect(delays).toEqual([15, 40, 80])
    expect(seenTempFile).toContain('.tmp')
    expect(await readdir(dir)).toEqual([])

    // Non-retryable error must fail fast without retrying and still remove temp file
    const nonRetryPath = join(dir, 'non-retry.json')
    const enoentError = Object.assign(new Error('ENOENT: missing parent'), { code: 'ENOENT' })
    const fastDelays: number[] = []
    let fastAttempts = 0

    await expect(publishReadModelAtomic(nonRetryPath, index, {
      rename: async () => {
        fastAttempts += 1
        throw enoentError
      },
      wait: async (ms) => {
        fastDelays.push(ms)
      },
    })).rejects.toBe(enoentError)

    expect(fastAttempts).toBe(1)
    expect(fastDelays).toEqual([])
    expect(await readdir(dir)).toEqual([])
  })
})
