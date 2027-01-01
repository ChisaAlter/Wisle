// @vitest-environment jsdom
/** What a reader sees must survive any mix of scrolling, streaming, late layout, history, and Session switches. */
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { makeNode, makeSession, PARTS, TranscriptScreen, type FixtureSession } from './transcript-layout-fixture.client.tsx'

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }) })
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const rows = (from: number, count: number) => Array.from({ length: count }, (_, offset) => {
  const seq = from + offset
  return makeNode(seq, seq % 2 === 0 ? 'user' : 'assistant-step', 'text '.repeat(1 + seq % 40), Math.floor(seq / 2))
})

const FIRST = 10_000

function session(id: string, count: number): FixtureSession {
  return makeSession(id, rows(FIRST, count))
}

type Step =
  | { readonly do: 'scroll'; readonly by: number }
  | { readonly do: 'frame' | 'settle' | 'send' | 'older' }
  | { readonly do: 'stream' | 'viewport' | 'reserve' | 'width'; readonly by: number }
  | { readonly do: 'layout'; readonly at: number; readonly by: number }
  | { readonly do: 'reply' | 'open' | 'background'; readonly at: number }

const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ do: fc.constant('scroll' as const), by: fc.oneof(fc.integer({ min: -300, max: 300 }), fc.integer({ min: -9000, max: 9000 })) }) },
  { weight: 6, arbitrary: fc.constant({ do: 'frame' as const }) },
  { weight: 2, arbitrary: fc.constant({ do: 'settle' as const }) },
  { weight: 3, arbitrary: fc.record({ do: fc.constant('stream' as const), by: fc.integer({ min: 1, max: 200 }) }) },
  { weight: 3, arbitrary: fc.record({ do: fc.constant('layout' as const), at: fc.double({ min: 0, max: 0.999, noNaN: true }), by: fc.integer({ min: -60, max: 900 }) }) },
  { weight: 2, arbitrary: fc.record({ do: fc.constant('reply' as const), at: fc.integer({ min: 1, max: 3 }) }) },
  { weight: 1, arbitrary: fc.constant({ do: 'send' as const }) },
  { weight: 1, arbitrary: fc.constant({ do: 'older' as const }) },
  { weight: 3, arbitrary: fc.record({ do: fc.constant('open' as const), at: fc.integer({ min: 0, max: 5 }) }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant('background' as const), at: fc.integer({ min: 0, max: 5 }) }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant('viewport' as const), by: fc.integer({ min: 300, max: 1400 }) }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant('reserve' as const), by: fc.integer({ min: 40, max: 400 }) }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant('width' as const), by: fc.integer({ min: 400, max: 1000 }) }) },
)

/** Append rows; own input always returns the reader to the tail. */
function append(target: FixtureSession, count: number, kind: 'user' | 'assistant-step'): void {
  const last = target.nodes().at(-1)!.anchorSeq
  target.setNodes([...target.nodes(), ...Array.from({ length: count }, (_, offset) =>
    makeNode(last + 1 + offset, kind, 'more '.repeat(20), Math.floor((last + 1) / 2)))])
}

function prepend(target: FixtureSession): void {
  target.setNodes([...rows(target.nodes()[0]!.anchorSeq - 30, 30), ...target.nodes()])
}

function run(screen: TranscriptScreen, sessions: readonly FixtureSession[], action: Step): void {
  const { current } = screen
  switch (action.do) {
    case 'scroll': screen.scroll(action.by); return
    case 'frame': screen.frame(); return
    case 'settle': screen.settle(); return
    case 'stream': screen.grow(`${current.keys().at(-1)!}#${PARTS - 1}`, action.by); return
    case 'layout': {
      const keys = current.keys()
      const part = Math.floor(action.at * keys.length * PARTS)
      screen.grow(`${keys[Math.floor(part / PARTS)]!}#${part % PARTS}`, action.by)
      return
    }
    case 'reply': screen.commit(() => { append(current, action.at, 'assistant-step') }); return
    case 'send':
      screen.commit(() => { append(current, 1, 'user') })
      screen.atTail = true
      return
    case 'older': screen.commit(() => { prepend(current) }); return
    case 'open': screen.open(sessions[action.at % sessions.length]!); return
    case 'background': {
      const target = sessions[action.at % sessions.length]!
      if (target !== current) screen.commit(() => { append(target, 2, 'assistant-step') })
      return
    }
    case 'viewport': screen.viewportHeight = action.by; return
    case 'reserve': screen.reserve = action.by; return
    case 'width': screen.width = action.by; return
  }
}

function withScreen(
  native: boolean,
  counts: readonly number[],
  body: (screen: TranscriptScreen, sessions: readonly FixtureSession[]) => void,
): void {
  const sessions = counts.map((count, index) => session(`reading-${native}-${index}-${Math.random()}`, count))
  const screen = new TranscriptScreen(sessions, native)
  try {
    body(screen, sessions)
    screen.settle()
  } finally {
    screen.dispose()
    cleanup()
    vi.restoreAllMocks()
  }
}

describe.each([['with native scroll anchoring', true], ['without native scroll anchoring', false]] as const)('%s', (_, native) => {
  it('never paints empty transcript, moves what is being read, or loses the tail', () => {
    fc.assert(fc.property(
      fc.tuple(fc.integer({ min: 2, max: 14 }), fc.integer({ min: 60, max: 240 }), fc.integer({ min: 2, max: 120 })),
      fc.array(step, { minLength: 5, maxLength: 40 }),
      (counts, steps) => {
        withScreen(native, counts, (screen, sessions) => { for (const action of steps) run(screen, sessions, action) })
      },
    ), { numRuns: Number(process.env.RUNS ?? 60) })
  }, 600_000)

  it.each<[string, readonly number[], readonly Step[]]>([
    ['older history arrives at the very top', [40], [
      { do: 'scroll', by: -9000 }, { do: 'frame' }, { do: 'older' }, { do: 'frame' }, { do: 'settle' }, { do: 'older' },
    ]],
    ['a fling lands far outside the mounted rows', [200], [
      { do: 'scroll', by: -8000 }, { do: 'frame' }, { do: 'scroll', by: -5000 }, { do: 'frame' }, { do: 'scroll', by: 7000 },
    ]],
    ['a short Session flings up and rows measure taller than estimated', [12], [
      { do: 'scroll', by: -700 }, { do: 'frame' }, { do: 'scroll', by: -900 }, { do: 'frame' }, { do: 'scroll', by: -9000 },
    ]],
    ['the reader leaves the tail in the same frame as a reply', [60], [
      { do: 'scroll', by: -60 }, { do: 'reply', at: 1 }, { do: 'stream', by: 90 }, { do: 'frame' }, { do: 'reply', at: 2 },
    ]],
    ['rows above the reader grow and shrink', [60], [
      { do: 'scroll', by: -3000 }, { do: 'settle' }, { do: 'layout', at: 0.3, by: 700 }, { do: 'layout', at: 0.4, by: -40 },
      { do: 'layout', at: 0.5, by: 900 }, { do: 'layout', at: 0.6, by: 500 }, { do: 'frame' }, { do: 'layout', at: 0.55, by: 300 },
    ]],
    ['a long Session is reopened in the middle of a row', [2, 120], [
      { do: 'open', at: 1 }, { do: 'settle' }, { do: 'scroll', by: -3333 }, { do: 'settle' }, { do: 'open', at: 0 }, { do: 'settle' },
      { do: 'open', at: 1 }, { do: 'settle' }, { do: 'open', at: 0 }, { do: 'open', at: 1 },
    ]],
    ['a parked Session grew before it is reopened', [2, 120], [
      { do: 'open', at: 1 }, { do: 'settle' }, { do: 'scroll', by: -900 }, { do: 'open', at: 0 }, { do: 'background', at: 1 },
      { do: 'frame' }, { do: 'open', at: 1 }, { do: 'settle' }, { do: 'older' },
    ]],
    ['the composer reserve settles after a Session opened near its floor', [2, 60], [
      { do: 'open', at: 1 }, { do: 'settle' }, { do: 'scroll', by: -60 }, { do: 'settle' }, { do: 'open', at: 0 }, { do: 'settle' },
      { do: 'reserve', by: 40 }, { do: 'open', at: 1 }, { do: 'frame' }, { do: 'reserve', by: 200 }, { do: 'settle' },
    ]],
    ['a wheel of the previous Session arrives after the switch', [2, 60], [
      { do: 'open', at: 1 }, { do: 'frame' }, { do: 'scroll', by: -40 }, { do: 'open', at: 0 }, { do: 'open', at: 1 },
      { do: 'scroll', by: 6360 }, { do: 'frame' }, { do: 'reply', at: 1 }, { do: 'older' },
    ]],
    ['a restored Session is resized in the same frame as a reply', [2, 71], [
      { do: 'open', at: 1 }, { do: 'frame' }, { do: 'scroll', by: -441 }, { do: 'open', at: 0 }, { do: 'open', at: 1 },
      { do: 'older' }, { do: 'settle' }, { do: 'width', by: 400 }, { do: 'reply', at: 1 }, { do: 'settle' },
      { do: 'width', by: 900 }, { do: 'frame' }, { do: 'layout', at: 0.1, by: 400 },
    ]],
    ['the window and the panel beside it resize while reading and at the tail', [60], [
      { do: 'width', by: 430 }, { do: 'frame' }, { do: 'viewport', by: 400 }, { do: 'frame' }, { do: 'scroll', by: -2000 },
      { do: 'settle' }, { do: 'viewport', by: 1300 }, { do: 'frame' }, { do: 'width', by: 900 },
    ]],
    ['the viewport clamps before history arrives and the reader returns to the tail', [2], [
      { do: 'layout', at: 0, by: 479 }, { do: 'scroll', by: 1 }, { do: 'settle' },
      { do: 'viewport', by: 841 }, { do: 'older' }, { do: 'stream', by: 1 },
      { do: 'scroll', by: 1 }, { do: 'reply', at: 1 },
    ]],
    ['a width change clamps a reading position before a reply and a composer resize', [2], [
      { do: 'older' }, { do: 'send' }, { do: 'width', by: 400 }, { do: 'scroll', by: 73 },
      { do: 'viewport', by: 1080 }, { do: 'reply', at: 1 }, { do: 'settle' },
      { do: 'width', by: 887 }, { do: 'reply', at: 1 }, { do: 'scroll', by: 138 }, { do: 'reserve', by: 102 },
    ]],
    ['an unpainted reply between opposite scrolls keeps the painted paragraph (seed 387117615)', [4, 60, 2], [
      { do: 'scroll', by: -89 }, { do: 'frame' }, { do: 'scroll', by: 49 }, { do: 'reply', at: 1 },
      { do: 'width', by: 400 }, { do: 'scroll', by: -49 }, { do: 'frame' },
    ]],
    ['two unpainted replies between opposite scrolls', [4, 60, 2], [
      { do: 'scroll', by: -89 }, { do: 'frame' }, { do: 'scroll', by: 49 }, { do: 'reply', at: 1 }, { do: 'reply', at: 1 },
      { do: 'width', by: 400 }, { do: 'scroll', by: -49 }, { do: 'frame' },
    ]],
    ['composer reserve change and reply between opposite scrolls', [4, 60, 2], [
      { do: 'scroll', by: -89 }, { do: 'frame' }, { do: 'scroll', by: 49 }, { do: 'reply', at: 2 }, { do: 'reserve', by: 160 },
      { do: 'width', by: 400 }, { do: 'scroll', by: -49 }, { do: 'frame' },
    ]],
    ['queue or question reserve growth inside an unpainted round-trip', [4, 60, 2], [
      { do: 'scroll', by: -89 }, { do: 'frame' }, { do: 'scroll', by: 49 }, { do: 'reserve', by: 180 },
      { do: 'width', by: 400 }, { do: 'scroll', by: -49 }, { do: 'frame' },
    ]],
    ['queue open close around a reply then switch session away and back', [4, 60, 2], [
      { do: 'scroll', by: -120 }, { do: 'settle' },
      { do: 'reserve', by: 220 }, { do: 'scroll', by: 37 }, { do: 'reply', at: 1 }, { do: 'width', by: 400 },
      { do: 'open', at: 1 }, { do: 'settle' }, { do: 'reserve', by: 100 }, { do: 'width', by: 720 },
      { do: 'open', at: 0 }, { do: 'settle' },
    ]],
    ['width change followed by reader scroll before frame delivery with live reply', [4, 60, 2], [
      { do: 'scroll', by: -140 }, { do: 'frame' }, { do: 'width', by: 400 }, { do: 'reply', at: 2 },
      { do: 'scroll', by: 65 }, { do: 'width', by: 520 }, { do: 'frame' },
    ]],
    // Measured rows replace estimates, then streaming restores the last observed column height in the same frame.
    ['streaming returns the column to its previous height at the tail', [13], [
      { do: 'stream', by: 98 }, { do: 'reply', at: 1 }, { do: 'stream', by: 37 },
    ]],
    ['the reader scrolls away while streaming restores the previous column height', [13], [
      { do: 'stream', by: 98 }, { do: 'reply', at: 1 }, { do: 'scroll', by: -90 }, { do: 'stream', by: 37 },
    ]],
    ['the last row shrinks at the tail and grows again', [60], [
      { do: 'stream', by: 200 }, { do: 'frame' }, { do: 'layout', at: 0.999, by: -60 }, { do: 'frame' }, { do: 'stream', by: 150 },
      { do: 'reply', at: 1 }, { do: 'settle' }, { do: 'stream', by: 90 },
    ]],
  ])('holds the reading position when %s', (_name, counts, steps) => {
    withScreen(native, counts, (screen, sessions) => { for (const action of steps) run(screen, sessions, action) })
  })

  it('opens at the tail', () => {
    withScreen(native, [120], (screen) => { expect(screen.atTail).toBe(true) })
  })
})
