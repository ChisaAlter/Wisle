// @vitest-environment jsdom

import { expect, it, onTestFinished, vi } from 'vitest'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import { ChatNavigation, type ChatNavigationInput } from '../src/client/chat/use-chat-navigation.ts'
import { ChatReading } from '../src/client/chat/use-chat-reading.ts'
import { ChatViewport } from '../src/client/chat/use-chat-viewport.ts'
import { ScrollFollow, scrollMetrics } from '../src/client/chat/use-scroll-follow.ts'

function fixture() {
  const column = document.createElement('div')
  column.dataset.chatFlow = ''
  document.body.append(column)
  const viewport = new ChatViewport()
  const hitTest = Object.getOwnPropertyDescriptor(document, 'elementsFromPoint')
  Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: undefined })
  onTestFinished(() => {
    viewport.detach()
    column.remove()
    if (hitTest === undefined) Reflect.deleteProperty(document, 'elementsFromPoint')
    else Object.defineProperty(document, 'elementsFromPoint', hitTest)
    vi.restoreAllMocks()
  })
  Object.defineProperties(column, {
    clientHeight: { configurable: true, value: 300 },
    scrollHeight: { configurable: true, value: 2_000 },
  })
  vi.spyOn(column, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 300))
  viewport.attach(column, column)
  let prependedHeight = 0
  const group = () => {
    const element = document.createElement('div')
    element.dataset.chatGroupKey = 'group'
    element.style.display = 'contents'
    column.append(element)
    return element
  }
  const row = (parent: HTMLElement, nodeKey: string, top: number, part?: string) => {
    const element = document.createElement('div')
    element.textContent = nodeKey
    element.dataset.chatNodeKey = nodeKey
    element.dataset.chatAnchorKey = part === undefined || part === 'response' ? nodeKey : JSON.stringify([nodeKey, part])
    element.dataset.chatFlowKey = element.dataset.chatAnchorKey
    element.dataset.chatPagingAnchor = ''
    element.dataset.chatTurn = '1'
    parent.append(element)
    vi.spyOn(element, 'getBoundingClientRect').mockImplementation(() =>
      new DOMRect(0, top + prependedHeight - column.scrollTop, 500, 60))
    return element
  }
  return { column, viewport, group, row, prepend: (height: number) => { prependedHeight += height } }
}

it('updates history distance only from scrollport size observations before layout writes', () => {
  let resize: ResizeObserverCallback | undefined
  class Observer implements ResizeObserver {
    constructor(callback: ResizeObserverCallback) { resize = callback }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  vi.stubGlobal('ResizeObserver', Observer)
  onTestFinished(() => { vi.unstubAllGlobals() })
  const h = fixture()
  const edge = document.createElement('div')
  h.column.prepend(edge)
  const height = vi.fn(() => 300)
  Object.defineProperty(h.column, 'clientHeight', { configurable: true, get: height })
  h.viewport.setHistoryEdge(edge)
  expect(height).not.toHaveBeenCalled()
  let afterWrite = false
  vi.spyOn(h.viewport, 'reclaimBelow').mockImplementation(() => { afterWrite = true })
  height.mockImplementation(() => {
    if (afterWrite) throw new Error('height read after a layout writer')
    return 300
  })
  const entry: ResizeObserverEntry = { target: h.column, contentRect: new DOMRect(),
    borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: [] }
  const notify = resize
  const observer = new Observer(() => {})
  notify?.([entry], observer)
  height.mockClear()
  notify?.([], observer)
  vi.spyOn(edge, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, -600, 20, 10))
  expect(h.viewport.confirmHistoryStart()).toBe(true)
  vi.spyOn(edge, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, -700, 20, 10))
  expect(h.viewport.confirmHistoryStart()).toBe(false)
  expect(height).not.toHaveBeenCalled()
})

it('uses the first paging anchor for one-shot history prepending without reading-position lookup', () => {
  const h = fixture()
  const row = h.row(h.column, 'old', 0)
  const scrollerRect = vi.spyOn(h.column, 'getBoundingClientRect')
  const capture = vi.spyOn(h.viewport, 'capturePosition')
  const query = vi.spyOn(h.column, 'querySelector')
  expect(h.viewport.beginHistoryPrepend()).toBe(true)
  expect(capture).not.toHaveBeenCalled()
  expect(query).toHaveBeenCalledTimes(1)
  expect(scrollerRect).toHaveBeenCalledTimes(1)
  h.prepend(120)
  h.viewport.finishHistoryPrepend()
  expect(h.column.scrollTop).toBe(120)
  expect(row.getBoundingClientRect().top).toBe(0)
  h.prepend(30)
  h.viewport.finishHistoryPrepend()
  expect(h.column.scrollTop).toBe(120)
})

it('uses a collapsed group paging anchor when no ordinary content row is visible', () => {
  const h = fixture()
  const group = h.row(h.column, 'group', 0)
  group.dataset.chatGroupKey = 'group'
  const body = document.createElement('div')
  body.hidden = true
  group.append(body)
  h.row(body, 'hidden-member', 20)
  expect(h.viewport.capturePosition()).toBeNull()
  expect(h.viewport.beginHistoryPrepend()).toBe(true)
  h.prepend(120)
  h.viewport.finishHistoryPrepend()
  expect(h.column.scrollTop).toBe(120)
  expect(group.getBoundingClientRect().top).toBe(0)
  expect(h.viewport.preserving).toBe(false)
})

it('restores the captured screen position once without retaining paging ownership', () => {
  const h = fixture()
  const row = h.row(h.column, 'old', 0)
  expect(h.viewport.beginHistoryPrepend()).toBe(true)
  expect(h.viewport.preserving).toBe(false)
  h.column.scrollTop = 25
  h.prepend(120)
  h.viewport.finishHistoryPrepend()
  expect(h.column.scrollTop).toBe(120)
  expect(row.getBoundingClientRect().top).toBe(0)
  expect(h.viewport.preserving).toBe(false)
})

it('does not prepare a correction when no paging anchor exists', () => {
  const h = fixture()
  expect(h.viewport.beginHistoryPrepend()).toBe(false)
  h.prepend(120)
  h.viewport.finishHistoryPrepend()
  expect(h.column.scrollTop).toBe(0)
})

it.each([
  { count: 64, slot: false }, { count: 4096, slot: false },
  { count: 64, slot: true }, { count: 4096, slot: true },
])('locates the reading Turn with logarithmic outer-row measurements ($count rows, slot=$slot)', ({ count, slot }) => {
  const h = fixture()
  const parent = slot ? document.createElement('div') : h.column
  if (slot) {
    parent.dataset.slot = 'conversation.chat.flow'
    parent.style.display = 'contents'
    h.column.append(parent)
  }
  const rows = Array.from({ length: count }, (_, index) => {
    const row = h.row(parent, `turn-${index + 1}`, index * 100)
    row.dataset.chatTurn = String(index + 1)
    return row
  })
  h.viewport.updateTurns(rows.map((row, index) => ({
    turn: index + 1, anchorKey: row.dataset.chatAnchorKey!, prompt: '', response: '',
  })))
  const selected = Math.floor(count * 0.73)
  h.column.scrollTop = selected * 100 + 10
  const hitTest = vi.fn(() => [])
  Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: hitTest })
  const query = vi.spyOn(h.column, 'querySelectorAll')

  expect(h.viewport.readVisibleTurn()).toBe(selected + 1)
  expect(hitTest).not.toHaveBeenCalled()
  expect(query).not.toHaveBeenCalled()
  const measurements = rows.reduce((sum, row) => sum + vi.spyOn(row, 'getBoundingClientRect').mock.calls.length, 0)
  expect(measurements).toBeLessThanOrEqual(Math.ceil(Math.log2(count)) + 1)
})

it('skips virtual spacers at the reading line and locates the visible turn logarithmically', () => {
  const h = fixture()
  const topSpacer = document.createElement('div')
  topSpacer.dataset.chatVirtualSpacer = 'top'
  h.column.append(topSpacer)
  vi.spyOn(topSpacer, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, -h.column.scrollTop, 500, 2000))
  const rows = Array.from({ length: 12 }, (_, index) => {
    const top = 2000 + index * 100
    const row = h.row(h.column, `row-${index}`, top + 10)
    row.dataset.chatTurn = String(21 + index)
    return row
  })
  const bottomSpacer = document.createElement('div')
  bottomSpacer.dataset.chatVirtualSpacer = 'bottom'
  h.column.append(bottomSpacer)
  vi.spyOn(bottomSpacer, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 3200 - h.column.scrollTop, 500, 1000))
  h.viewport.updateTurns([{ turn: 1, anchorKey: '0-a', prompt: '', response: '' }])
  h.column.scrollTop = 2010
  expect(h.viewport.readVisibleTurn()).toBe(21)
  h.column.scrollTop = 2145
  expect(h.viewport.readVisibleTurn()).toBe(22)
  expect(topSpacer.getBoundingClientRect).not.toHaveBeenCalled()
  expect(bottomSpacer.getBoundingClientRect).not.toHaveBeenCalled()
  expect(rows[11]!.getBoundingClientRect).not.toHaveBeenCalled()
})

it('uses outer group geometry and keeps the preceding Turn in a gap', () => {
  const h = fixture()
  h.row(h.column, 'first', 0)
  const group = h.row(h.column, 'group', 100)
  group.dataset.chatGroupKey = 'group'
  group.dataset.chatTurn = '2'
  const body = document.createElement('div')
  group.append(body)
  const member = h.row(body, 'member', -500)
  vi.spyOn(member, 'getBoundingClientRect').mockImplementation(() => { throw new Error('measured inside a group') })
  const empty = h.row(h.column, 'empty', 180)
  empty.textContent = ''
  empty.dataset.chatTurn = '2'
  vi.spyOn(empty, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 180 - h.column.scrollTop, 500, 0))
  const hidden = h.row(h.column, 'hidden-control', 180)
  hidden.dataset.chatTurn = '2'
  hidden.setAttribute('hidden', 'until-found')
  vi.spyOn(hidden, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 180 - h.column.scrollTop, 500, 0))
  const next = h.row(h.column, 'next', 300)
  next.dataset.chatTurn = '3'
  h.viewport.updateTurns([1, 2, 3].map(turn => ({ turn, anchorKey: String(turn), prompt: '', response: '' })))

  for (const collapsed of [false, true]) {
    body.toggleAttribute('hidden', collapsed)
    h.column.scrollTop = 80
    expect(h.viewport.readVisibleTurn()).toBe(2)
    h.column.scrollTop = 160
    expect(h.viewport.readVisibleTurn()).toBe(2)
    h.column.scrollTop = 240
    expect(h.viewport.readVisibleTurn()).toBe(3)
  }
  expect(vi.spyOn(member, 'getBoundingClientRect')).not.toHaveBeenCalled()
  const inserted = h.row(h.column, 'prepended', -100)
  inserted.dataset.chatTurn = '0'
  h.column.prepend(inserted)
  h.column.scrollTop = 160
  expect(h.viewport.readVisibleTurn()).toBe(2)
})

it('reads only the supplied column and reuses a known Turn landing', () => {
  const h = fixture()
  const list = document.createElement('div')
  h.column.replaceWith(list)
  list.append(h.column)
  onTestFinished(() => { list.remove() })
  Object.defineProperties(list, {
    clientHeight: { value: 300 }, scrollHeight: { value: 2_000 },
  })
  vi.spyOn(list, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 300))
  h.viewport.attach(list, h.column)
  h.viewport.updateTurns([{ turn: 7, anchorKey: 'seven', prompt: '', response: '' }])
  const row = h.row(h.column, 'seven', 0)
  row.dataset.chatTurn = '7'
  const rail = document.createElement('nav')
  list.prepend(rail)
  vi.spyOn(rail, 'getBoundingClientRect').mockImplementation(() => { throw new Error('measured the rail') })
  expect(h.viewport.readVisibleTurn()).toBe(7)
  expect(h.viewport.scrollToTurn(7)?.turn).toBe(7)
  vi.spyOn(row, 'getBoundingClientRect').mockClear()
  expect(h.viewport.readVisibleTurn()).toBe(7)
  expect(vi.spyOn(row, 'getBoundingClientRect')).not.toHaveBeenCalled()
  h.viewport.detach()
  expect(h.viewport.readVisibleTurn()).toBeNull()
})

it.each([1, 1000])('selects the first paging marker without measuring other rows (%s later rows)', (count) => {
  const h = fixture()
  const unmarked = h.row(h.column, 'expanded-control', 0)
  delete unmarked.dataset.chatPagingAnchor
  const first = h.row(h.column, 'first', -100)
  const later = Array.from({ length: count }, (_, index) => h.row(h.column, `later-${index}`, 10 + index * 60))
  for (const row of [unmarked, ...later]) {
    vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => { throw new Error('measured an unselected row') })
  }
  const hitTest = vi.fn(() => { throw new Error('paging used a visual hit test') })
  Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: hitTest })
  const candidates = vi.spyOn(h.column, 'querySelectorAll')

  h.viewport.beginPaging()

  expect(hitTest).not.toHaveBeenCalled()
  expect(candidates).not.toHaveBeenCalled()
  expect(vi.spyOn(first, 'getBoundingClientRect')).toHaveBeenCalledTimes(1)
  expect(vi.spyOn(h.column, 'getBoundingClientRect')).toHaveBeenCalledTimes(1)
  expect(h.viewport.preserve()?.position).toMatchObject({ anchorKey: 'first', anchorTop: -100 })
})

it('skips hidden and empty paging markers without reading their geometry', () => {
  const h = fixture()
  const hidden = h.row(h.column, 'hidden', 0)
  hidden.setAttribute('hidden', 'until-found')
  const parent = h.group()
  parent.setAttribute('hidden', 'until-found')
  const child = h.row(parent, 'hidden-child', 20)
  const empty = h.row(h.column, 'empty', 40)
  empty.textContent = ''
  const visible = h.row(h.column, 'visible', 60)
  for (const row of [hidden, child, empty]) {
    vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => { throw new Error('measured an ineligible row') })
  }

  h.viewport.beginPaging()

  expect(vi.spyOn(visible, 'getBoundingClientRect')).toHaveBeenCalledTimes(1)
  expect(h.viewport.preserve()?.position?.anchorKey).toBe('visible')
})

it('does not measure the viewport when no paging marker is available', () => {
  const h = fixture()
  h.viewport.beginPaging()
  expect(h.viewport.preserving).toBe(false)
  expect(vi.spyOn(h.column, 'getBoundingClientRect')).not.toHaveBeenCalled()
})

it('keeps a collapsed header stationary for hidden growth and content inserted before it', () => {
  const h = fixture()
  const header = h.row(h.column, 'collapsed-header', 40)
  const body = document.createElement('div')
  body.setAttribute('hidden', 'until-found')
  header.append(body)
  h.row(body, 'hidden-member', 70)
  h.viewport.beginPaging()

  h.row(body, 'older-hidden-member', 50)
  expect(h.viewport.preserve()?.metrics.top).toBe(0)
  expect(header.getBoundingClientRect().top).toBe(40)

  h.prepend(200)
  expect(h.viewport.preserve()?.metrics.top).toBe(200)
  expect(header.getBoundingClientRect().top).toBe(40)
})

it('captures a grouped member and preserves its reading position after history grows above it', () => {
  const h = fixture()
  const group = h.group()
  h.row(group, 'first', 20)
  h.row(group, 'second', 130)
  h.column.scrollTop = 100

  const position = h.viewport.capturePosition()
  expect(position).toEqual({ anchorKey: 'second', anchorTurn: 1, anchorTop: 30, scrollTop: 100 })
  if (position === null) throw new Error('expected a grouped reading anchor')
  h.viewport.beginPreserving(position)
  h.prepend(200)
  const landing = h.viewport.preserve()
  expect(landing?.metrics.top).toBe(300)
  expect(landing?.position).toEqual({ anchorKey: 'second', anchorTurn: 1, anchorTop: 30, scrollTop: 300 })
})

it('preserves anchorTurn across align/scrollToTurn and delegates unmounted reads/reveals to the virtualizer bridge', () => {
  const h = fixture()
  const topSpacer = document.createElement('div')
  topSpacer.dataset.chatVirtualSpacer = 'top'
  h.column.append(topSpacer)
  vi.spyOn(topSpacer, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, -h.column.scrollTop, 500, 600))

  let revealed = false
  const disconnect = h.viewport.bindVirtualizer({
    turnAtOffset: () => 23,
    revealKey: (key) => {
      if (key !== 'group:t23') return null
      revealed = true
      const target = h.row(h.column, 'group:t23', 420)
      target.dataset.chatTurn = '23'
      return 400
    },
    revealTurn: (turn) => {
      if (turn !== 23) return null
      revealed = true
      if (h.column.querySelector('[data-chat-anchor-key="group:t23"]') === null) {
        const target = h.row(h.column, 'group:t23', 420)
        target.dataset.chatTurn = '23'
      }
      return 400
    },
  })
  onTestFinished(disconnect)

  h.viewport.updateTurns([
    { turn: 1, anchorKey: 't1', prompt: '', response: '' },
    { turn: 23, anchorKey: 't23', prompt: '', response: '' },
  ])

  // Reading line inside the unmounted spacer resolves via O(log M) virtualizer bridge instead of falling back to turn 1.
  h.column.scrollTop = 360
  expect(h.viewport.readVisibleTurn()).toBe(23)

  // restore() and scrollToTurn() synchronously mount the target bounded window and preserve anchorTurn.
  const restored = h.viewport.restore({ anchorKey: 'group:t23', anchorTurn: 23, anchorTop: 20, scrollTop: 400 })
  expect(revealed).toBe(true)
  expect(restored?.position).toEqual(expect.objectContaining({ anchorKey: 'group:t23', anchorTurn: 23 }))

  const jumped = h.viewport.scrollToTurn(23, { anchorKey: 'group:t23', anchorTurn: 23, anchorTop: 24, scrollTop: 400 })
  expect(jumped?.position).toEqual(expect.objectContaining({ anchorKey: 'group:t23', anchorTurn: 23 }))
})

it('reveals an unmounted turn via the virtualizer bridge during scrollToTurnAtOrAfter fallback', () => {
  const h = fixture()
  const revealTurn = vi.fn((turn: number) => {
    if (turn > 6) return null
    const anchor = h.row(h.column, 't6-anchor', 80)
    anchor.dataset.chatTurn = '6'
    anchor.dataset.chatPagingAnchor = ''
    return 56
  })
  const disconnect = h.viewport.bindVirtualizer({ revealTurn })
  onTestFinished(disconnect)

  const fallback = h.viewport.scrollToTurnAtOrAfter(6)
  expect(revealTurn).toHaveBeenCalledTimes(1)
  expect(fallback?.turn).toBe(6)
})

it('anchors an open group to its old content even when the pointer ray hits its header', () => {
  const h = fixture()
  const group = h.group()
  group.dataset.chatAnchorKey = 'group'
  const header = document.createElement('button')
  group.append(header)
  const body = document.createElement('div')
  body.dataset.stepProcessBody = ''
  group.append(body)
  const content = document.createElement('div')
  content.dataset.stepProcessContent = ''
  body.append(content)
  h.row(content, 'old-member', 40)
  Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: () => [header] })

  const position = h.viewport.capturePosition()
  expect(position?.anchorKey).toBe('old-member')
  if (position === null) throw new Error('expected a member anchor')
  h.viewport.beginPreserving(position)
  h.prepend(120)
  expect(h.viewport.preserve()?.metrics.top).toBe(120)
  body.setAttribute('hidden', 'until-found')
  expect(h.viewport.capturePosition()?.anchorKey).toBe('group')
})

it.each([false, true])('ignores a relocating Turn control when paging reveals a steering boundary (hit=%s)', (hit) => {
  const h = fixture()
  const control = h.row(h.column, 'turn-control', 0)
  control.dataset.chatFlowKind = 'turn-process'
  vi.spyOn(control, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, -h.column.scrollTop, 500, 24))
  const group = h.group()
  group.dataset.chatAnchorKey = 'group'
  const old = h.row(group, 'old-message', 60)
  if (hit) Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: () => [control] })

  const position = h.viewport.capturePosition()
  h.viewport.beginPreserving(position)
  const steering = h.row(h.column, 'steering', 30)
  h.column.insertBefore(steering, group)
  h.prepend(200)
  h.viewport.preserve()
  expect(old.getBoundingClientRect().top).toBe(60)
  expect(h.column.scrollTop).toBe(200)
  expect(position?.anchorKey).toBe('old-message')
})

it('navigates by Node identity while retaining a distinct visible part anchor', () => {
  const h = fixture()
  const group = h.group()
  const reasoning = h.row(group, 'assistant', 100, 'reasoning')
  const response = h.row(group, 'assistant', 200, 'response')
  h.viewport.updateTurns([{ turn: 1, anchorKey: 'assistant', prompt: '', response: '' }])

  expect(h.viewport.scrollToTurn(1)?.position?.anchorKey).toBe(reasoning.dataset.chatAnchorKey)
  reasoning.setAttribute('hidden', 'until-found')
  const landing = h.viewport.scrollToTurn(1)
  expect(landing?.metrics.top).toBe(176)
  expect(landing?.position?.anchorKey).toBe(response.dataset.chatAnchorKey)
  expect(h.viewport.restore({ anchorKey: response.dataset.chatAnchorKey!, anchorTop: 8, scrollTop: 0 })?.metrics.top)
    .toBe(192)
})

it('excludes empty rows, hidden ancestors, and transparent group shells from fallback sampling', () => {
  const h = fixture()
  const hidden = h.group()
  hidden.setAttribute('hidden', 'until-found')
  h.row(hidden, 'hidden', 10)
  const group = h.group()
  group.dataset.chatFlowKey = 'group'
  group.dataset.chatAnchorKey = 'group'
  const empty = h.row(group, 'empty', 30)
  empty.textContent = ''
  h.row(group, 'visible', 70)

  expect(h.viewport.capturePosition()?.anchorKey).toBe('visible')
})

it('skips hidden group members when navigating to a fallback Turn row', () => {
  const h = fixture()
  const hidden = h.group()
  hidden.setAttribute('hidden', 'until-found')
  h.row(hidden, 'hidden', 10, 'reasoning')
  const visible = h.row(h.group(), 'visible', 150, 'response')

  const landing = h.viewport.scrollToTurnAtOrAfter(1)
  expect(landing?.metrics.top).toBe(126)
  expect(landing?.position?.anchorKey).toBe(visible.dataset.chatAnchorKey)
})

it('retains the original capture and Turn navigation path for ungrouped Nodes', () => {
  const h = fixture()
  h.row(h.column, 'whole', 90)
  h.viewport.updateTurns([{ turn: 1, anchorKey: 'whole', prompt: '', response: '' }])
  expect(h.viewport.capturePosition()?.anchorKey).toBe('whole')
  expect(h.viewport.scrollToTurn(1)?.metrics.top).toBe(66)
})

it('retains a semantic paging row when segmentation remounts its DOM', () => {
  const h = fixture()
  const original = h.row(h.group(), 'retained', 90)
  h.viewport.beginPreserving()
  original.remove()
  const replacement = h.row(h.group(), 'retained', 290)

  expect(h.viewport.preserve()?.metrics.top).toBe(200)
  expect(replacement.getBoundingClientRect().top).toBe(90)
  h.prepend(100)
  expect(h.viewport.preserve()?.metrics.top).toBe(300)
  expect(replacement.getBoundingClientRect().top).toBe(90)
})

function nestedFixture(height: number, cap: number, trailing = 1000, viewportHeight = 300) {
  const scroller = document.createElement('div')
  scroller.dataset.conversationScroll = ''
  const column = document.createElement('div')
  const body = document.createElement('div')
  body.dataset.stepProcessBody = ''
  const content = document.createElement('div')
  content.dataset.stepProcessContent = ''
  const row = document.createElement('div')
  row.dataset.chatAnchorKey = 'retained'
  row.dataset.chatPagingAnchor = ''
  row.textContent = 'retained content'
  content.append(row)
  body.append(content)
  column.append(body)
  scroller.append(column)
  document.body.append(scroller)
  let outerTop = 0
  let innerTop = 0
  let prefix = 0
  const bodyHeight = () => Math.min(height + prefix, cap)
  const columnHeight = () => 100 + bodyHeight() + trailing
  Object.defineProperties(scroller, {
    clientHeight: { value: viewportHeight },
    scrollHeight: { get: () => Math.max(viewportHeight, columnHeight()) },
    scrollTop: {
      get: () => outerTop,
      set: (value: number) => { outerTop = Math.max(0, Math.min(value, scroller.scrollHeight - viewportHeight)) },
    },
  })
  Object.defineProperties(body, {
    clientHeight: { get: bodyHeight },
    scrollHeight: { get: () => height + prefix },
    scrollTop: {
      get: () => innerTop,
      set: (value: number) => { innerTop = Math.max(0, Math.min(value, body.scrollHeight - bodyHeight())) },
    },
  })
  vi.spyOn(scroller, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, 500, viewportHeight))
  vi.spyOn(column, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, -outerTop, 500, columnHeight()))
  vi.spyOn(body, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 100 - outerTop, 500, bodyHeight()))
  vi.spyOn(content, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 100 - outerTop - innerTop, 500, height + prefix))
  vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 200 + prefix - outerTop - innerTop, 500, 40))
  const observed = new Set<Element>()
  let notifyResize = () => {}
  class Observer implements ResizeObserver {
    constructor(callback: ResizeObserverCallback) { notifyResize = () => { callback([], this) } }
    observe(target: Element): void { observed.add(target) }
    unobserve(target: Element): void { observed.delete(target) }
    disconnect(): void { observed.clear() }
  }
  vi.stubGlobal('ResizeObserver', Observer)
  const viewport = new ChatViewport()
  viewport.attach(column, column)
  viewport.connect({ scroll: () => {}, scrollEnd: () => {}, resize: () => { viewport.preserve() }, interact: () => {} })
  onTestFinished(() => {
    viewport.detach()
    scroller.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
  const begin = () => {
    const top = row.getBoundingClientRect().top
    viewport.beginPreserving({ anchorKey: 'retained', anchorTop: top, scrollTop: scroller.scrollTop })
    return top
  }
  return {
    scroller, column, body, content, row, viewport, observed, begin,
    prepend: (amount: number) => { prefix += amount },
    resize: () => { notifyResize() },
  }
}

it('measures only the selected member and its inner and outer containers once when paging starts', () => {
  const h = nestedFixture(600, 400)
  h.viewport.beginPaging()
  expect(vi.spyOn(h.row, 'getBoundingClientRect')).toHaveBeenCalledTimes(1)
  expect(vi.spyOn(h.body, 'getBoundingClientRect')).toHaveBeenCalledTimes(1)
  expect(vi.spyOn(h.scroller, 'getBoundingClientRect')).toHaveBeenCalledTimes(1)
  expect(vi.spyOn(h.column, 'getBoundingClientRect')).not.toHaveBeenCalled()
  expect(vi.spyOn(h.content, 'getBoundingClientRect')).not.toHaveBeenCalled()
})

it.each([
  { height: 200, cap: 400, prefix: 100, inner: 0, expectedInner: 0, expectedOuter: 180 },
  { height: 300, cap: 400, prefix: 200, inner: 0, expectedInner: 100, expectedOuter: 180 },
  { height: 600, cap: 400, prefix: 200, inner: 40, expectedInner: 240, expectedOuter: 80 },
  { height: 600, cap: Infinity, prefix: 200, inner: 0, expectedInner: 0, expectedOuter: 280 },
])('preserves one anchor across inner and outer scrolling (height=$height, cap=$cap)', (test) => {
  const h = nestedFixture(test.height, test.cap)
  h.scroller.scrollTop = 80
  h.body.scrollTop = test.inner
  const top = h.begin()
  h.prepend(test.prefix)
  h.viewport.preserve()
  expect(h.body.scrollTop).toBe(test.expectedInner)
  expect(h.scroller.scrollTop).toBe(test.expectedOuter)
  expect(h.row.getBoundingClientRect().top).toBe(top)
})

it('restores the captured inner and outer screen position once without subscribing', () => {
  const h = nestedFixture(600, 400)
  h.scroller.scrollTop = 80
  h.body.scrollTop = 40
  const screenTop = h.row.getBoundingClientRect().top
  expect(h.viewport.beginHistoryPrepend()).toBe(true)
  expect(h.viewport.preserving).toBe(false)
  expect(h.observed.has(h.content)).toBe(false)
  h.body.scrollTop = 60
  h.scroller.scrollTop = 90
  h.prepend(200)
  h.viewport.finishHistoryPrepend()
  expect(h.body.scrollTop).toBe(240)
  expect(h.scroller.scrollTop).toBe(80)
  expect(h.row.getBoundingClientRect().top).toBe(screenTop)
  expect(h.observed.has(h.content)).toBe(false)
  h.prepend(20)
  h.resize()
  expect(h.body.scrollTop).toBe(240)
  expect(h.scroller.scrollTop).toBe(80)
})

it('resolves a remounted one-shot anchor without entering retained paging', () => {
  const h = fixture()
  const row = h.row(h.column, 'old', 0)
  expect(h.viewport.beginHistoryPrepend()).toBe(true)
  row.remove()
  const replacement = h.row(h.column, 'old', 0)
  h.column.scrollTop = 25
  h.prepend(120)
  h.viewport.finishHistoryPrepend()
  expect(h.column.scrollTop).toBe(120)
  expect(replacement.getBoundingClientRect().top).toBe(0)
  expect(h.viewport.preserving).toBe(false)
})

it('does not repeat native outer anchoring during a near-zero one-shot prepend', () => {
  const h = fixture()
  const row = h.row(h.column, 'old', 0)
  h.column.scrollTop = 0.5
  const top = row.getBoundingClientRect().top
  expect(h.viewport.beginHistoryPrepend()).toBe(true)
  h.prepend(120)
  // Model the browser's adjustment before the layout effect reads the new geometry.
  h.column.scrollTop = 120.5
  h.viewport.finishHistoryPrepend()
  expect(h.column.scrollTop).toBe(120.5)
  expect(row.getBoundingClientRect().top).toBe(top)
})

it('does not repeat native inner anchoring when the outer scroller is at zero', () => {
  const h = nestedFixture(600, 400)
  h.body.scrollTop = 40
  const top = h.row.getBoundingClientRect().top
  expect(h.viewport.beginHistoryPrepend()).toBe(true)
  h.prepend(200)
  // Same ordering as the Chromium regression: native inner adjustment precedes our correction.
  h.body.scrollTop = 240
  h.viewport.finishHistoryPrepend()
  expect(h.body.scrollTop).toBe(240)
  expect(h.scroller.scrollTop).toBe(0)
  expect(h.row.getBoundingClientRect().top).toBe(top)
  expect(h.viewport.preserving).toBe(false)
})

it('gives paging compensation priority over an active inner follow animation', () => {
  const h = nestedFixture(600, 400)
  const follow = new ScrollFollow(true, 1)
  onTestFinished(follow.bind(h.body))
  const scrollTo = vi.fn((options?: ScrollToOptions | number, y?: number) => {
    if (typeof options === 'number') h.body.scrollTop = y ?? 0
    else if (options?.behavior === 'instant') h.body.scrollTop = options.top ?? 0
  })
  h.body.scrollTo = scrollTo
  h.body.scrollTop = 100
  const top = h.begin()
  follow.toBottom(h.body, scrollMetrics(h.body), 'smooth')
  expect(follow.animating).toBe(true)
  h.prepend(200)
  h.viewport.preserve()
  expect(h.row.getBoundingClientRect().top).toBe(top)
  expect(scrollTo).toHaveBeenLastCalledWith({ top: 300, behavior: 'instant' })
  expect(follow.animating).toBe(false)
  expect(follow.active).toBe(false)
  follow.sample(scrollMetrics(h.body))
  follow.settle(scrollMetrics(h.body))
  expect(follow.active).toBe(false)
  h.body.scrollTop = scrollMetrics(h.body).floor
  expect(follow.sample(scrollMetrics(h.body))).toBe(true)
})

it.each(['wheel', 'touchstart', 'pointerdown', 'keydown', 'beforematch'])(
  'retains the same paging anchor through later content resizes until %s', (intent) => {
    const h = nestedFixture(200, 400)
    h.scroller.scrollTop = 80
    const top = h.begin()
    expect(h.observed.has(h.content)).toBe(true)
    for (const amount of [100, 100, 100]) {
      h.prepend(amount)
      h.resize()
      expect(h.row.getBoundingClientRect().top).toBe(top)
    }
    h.body.dispatchEvent(intent === 'keydown'
      ? new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true })
      : new Event(intent, { bubbles: true }))
    expect(h.viewport.preserving).toBe(false)
    expect(h.observed.has(h.content)).toBe(false)
    const previousTop = h.scroller.scrollTop
    h.prepend(100)
    h.resize()
    expect(h.scroller.scrollTop).toBe(previousTop)
  })

it.each(['typing', 'space', 'arrow', 'pointer'])(
  'keeps the paging anchor when the composer receives %s', (interaction) => {
    const h = nestedFixture(200, 400)
    const composer = document.createElement('div')
    composer.dataset.composerSeat = ''
    const input = document.createElement('textarea')
    composer.append(input)
    h.scroller.append(composer)
    h.scroller.scrollTop = 80
    const top = h.begin()
    const interact = vi.fn()
    h.viewport.connect({ scroll: () => {}, scrollEnd: () => {}, resize: () => { h.viewport.preserve() }, interact })
    input.dispatchEvent(interaction === 'pointer' ? new Event('pointerdown', { bubbles: true })
      : new KeyboardEvent('keydown', { key: interaction === 'space' ? ' ' : interaction === 'arrow' ? 'ArrowUp' : 'a', bubbles: true }))
    expect(h.viewport.preserving).toBe(true)
    expect(interact).not.toHaveBeenCalled()
    h.prepend(200)
    h.resize()
    expect(h.row.getBoundingClientRect().top).toBe(top)
  },
)

it.each(['a', 'Tab', 'Escape', 'Enter'])(
  'keeps the paging anchor for the non-scrolling key %s in the transcript', (key) => {
    const h = nestedFixture(200, 400)
    const top = h.begin()
    h.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
    expect(h.viewport.preserving).toBe(true)
    h.prepend(100)
    h.resize()
    expect(h.row.getBoundingClientRect().top).toBe(top)
  },
)

it('does not compensate twice when native inner anchoring already held the old row', () => {
  const h = nestedFixture(600, 400)
  h.scroller.scrollTop = 80
  h.body.scrollTop = 40
  const top = h.begin()
  h.prepend(200)
  h.body.scrollTop = 240
  h.viewport.preserve()
  expect(h.body.scrollTop).toBe(240)
  expect(h.scroller.scrollTop).toBe(80)
  expect(h.row.getBoundingClientRect().top).toBe(top)
})

it.each([
  { viewportHeight: 800, prefix: 100, outer: 0 },
  { viewportHeight: 450, prefix: 200, outer: 50 },
])('clamps paging to the natural scroll range without adding space (viewport=$viewportHeight)', ({ viewportHeight, prefix, outer }) => {
  const h = nestedFixture(200, 400, 0, viewportHeight)
  h.begin()
  h.prepend(prefix)
  const landing = h.viewport.preserve()
  expect(h.scroller.scrollTop).toBe(outer)
  expect(h.row.getBoundingClientRect().top).toBe(200 + prefix - outer)
  expect(landing?.position?.anchorTop).toBe(h.row.getBoundingClientRect().top)
  expect(h.column.getAttribute('style')).toBeNull()
  h.resize()
  expect(h.scroller.scrollTop).toBe(outer)
})

it('releases a removed paging row without navigating to unrelated content', () => {
  const h = nestedFixture(600, 400)
  h.scroller.scrollTop = 80
  h.begin()
  h.row.remove()
  expect(h.viewport.preserve()).toBeNull()
  expect(h.viewport.preserving).toBe(false)
  expect(h.scroller.scrollTop).toBe(80)
})

it('keeps the margins of both boundary rows from sliding when the mounted window moves', () => {
  const h = fixture()
  h.column.dataset.chatMotion = ''
  const spacer = document.createElement('div')
  spacer.dataset.chatVirtualSpacer = 'top'
  h.column.append(spacer)
  const hidden = h.row(h.column, 'folded', 0)
  hidden.hidden = true
  const first = h.row(h.column, 'first', 0)
  const second = h.row(h.column, 'second', 60)
  h.viewport.holdLeadRow()
  expect([hidden, first, second].map(row => row.style.transition)).toEqual(['', 'none', ''])
  h.viewport.releaseLeadRow()
  expect(first.style.transition).toBe('')

  // A row mounts above: the previous lead gets its own margin back while the new one gives its margin away.
  const above = h.row(h.column, 'above', -60)
  spacer.after(above)
  h.viewport.holdLeadRow()
  expect([above, first].map(row => row.style.transition)).toEqual(['none', 'none'])
  h.viewport.releaseLeadRow()
  expect([above, first].map(row => row.style.transition)).toEqual(['', ''])

  // Nothing slides outside a running or folding Turn, so nothing needs holding.
  delete h.column.dataset.chatMotion
  above.remove()
  h.viewport.holdLeadRow()
  expect(first.style.transition).toBe('')
})

it('moves focus to the transcript when the focused row leaves the mounted window', () => {
  const h = fixture()
  h.column.tabIndex = -1
  const row = h.row(h.column, 'focused', 0)
  row.tabIndex = 0
  row.focus()
  row.remove()
  h.viewport.didCommit()
  expect(document.activeElement).toBe(h.column)
})

interface ReadingWidthBench {
  readonly scroller: HTMLElement
  readonly column: HTMLElement
  readonly row: HTMLElement
  readonly viewport: ChatViewport
  readonly follow: ScrollFollow
  setWidth: (width: number) => void
  reflowWidth: () => void
  deliverResize: () => void
  paragraphTop: (index: number) => number
  paragraphCount: () => number
  scrollToParagraph: (index: number, offset: number) => void
  appendPart: () => void
  replaceParagraph: (index: number) => void
  remountRow: () => void
}

function mountReadingWidthBench(): ReadingWidthBench {
  const host = document.createElement('div')
  host.setAttribute('data-conversation-scroll', '')
  const list = document.createElement('div')
  const column = document.createElement('div')
  column.setAttribute('data-chat-flow', '')
  const flow = document.createElement('div')
  flow.setAttribute('data-slot', 'conversation.chat.flow')
  const baseHeights = [30, 30, 30, 30, 30, 24, 32, 28, 30, 26, 30, 28, 24, 30, 26, 32, 28, 30, 26, 28, 30, 24, 32]
  let rowElement = document.createElement('div')
  rowElement.dataset.chatFlowKey = 'reply-1'
  rowElement.dataset.chatAnchorKey = 'reply-1'
  rowElement.dataset.chatFlowKind = 'assistant-step'
  let paragraphs: HTMLElement[] = baseHeights.map((_, index) => {
    const p = document.createElement('p')
    p.textContent = `第${index + 1}段　清晨的河岸游记段落。`
    return p
  })
  for (const p of paragraphs) rowElement.append(p)
  flow.append(rowElement)
  column.append(flow)
  list.append(column)
  host.append(list)
  document.body.append(host)

  const boxAt = (index: number, width: number) => {
    let y = 0
    for (let k = 0; k < index; k++) y += Math.round(baseHeights[k]! * 720 / width) + 16
    return { y, height: Math.round(baseHeights[index]! * 720 / width) }
  }
  let width = 720
  let laidOutWidth = 720
  let contentHeight = 0
  let top = 0
  const recompute = () => {
    const last = boxAt(baseHeights.length - 1, width)
    contentHeight = last.y + last.height + 200
  }
  recompute()
  const floor = () => Math.max(0, contentHeight - 848)
  Object.defineProperties(host, {
    clientHeight: { configurable: true, get: () => 848 },
    offsetHeight: { configurable: true, get: () => 848 },
    scrollHeight: { configurable: true, get: () => contentHeight },
    scrollTop: {
      configurable: true,
      get: () => top,
      set: (next: number) => { top = Math.max(0, Math.min(floor(), next)) },
    },
  })
  host.getBoundingClientRect = () => new DOMRect(0, 52, width + 248, 848)
  const installParagraphRect = (p: HTMLElement): void => {
    p.getBoundingClientRect = () => {
      const index = paragraphs.indexOf(p)
      const b = boxAt(index < 0 ? 0 : index, laidOutWidth)
      return new DOMRect(0, 52 + b.y - top, laidOutWidth, b.height)
    }
  }
  for (const p of paragraphs) installParagraphRect(p)
  const boundsRect = () => new DOMRect(0, 52 + boxAt(0, laidOutWidth).y - top, laidOutWidth, contentHeight - 200)
  rowElement.getBoundingClientRect = boundsRect
  flow.getBoundingClientRect = boundsRect
  column.getBoundingClientRect = () => new DOMRect(0, 52 - top, laidOutWidth, contentHeight - 200)
  Object.defineProperty(column, 'offsetHeight', { configurable: true, get: () => contentHeight })

  let callback: ResizeObserverCallback | null = null
  class ControlledObserver implements ResizeObserver {
    constructor(cb: ResizeObserverCallback) { if (callback === null) callback = cb }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  vi.stubGlobal('ResizeObserver', ControlledObserver)
  vi.stubGlobal('CSS', { supports: () => true })

  const viewport = new ChatViewport()
  viewport.attach(list, column)
  const follow = new ScrollFollow(false, 25)
  viewport.bindReader({ follow, landedAtTail: () => {}, pending: () => false })
  viewport.connect({
    scroll: () => {},
    scrollEnd: () => {},
    resize: () => {},
    interact: () => {},
  })
  const deliver = (target: Element, w: number, h: number) => {
    const entry = {
      target,
      contentRect: new DOMRect(0, 0, w, h),
      borderBoxSize: [],
      contentBoxSize: [],
      devicePixelContentBoxSize: [],
    }
    callback?.([entry], new ControlledObserver(() => {}))
  }
  deliver(column, width, contentHeight)
  deliver(host, width + 248, 848)

  return {
    scroller: host,
    column,
    get row() { return rowElement },
    viewport,
    follow,
    setWidth(next) { width = next },
    reflowWidth() {
      laidOutWidth = width
      recompute()
    },
    deliverResize() { deliver(column, width, contentHeight) },
    paragraphTop(index) {
      const p = paragraphs[index]!
      return p.getBoundingClientRect().top - host.getBoundingClientRect().top
    },
    paragraphCount() { return paragraphs.length },
    scrollToParagraph(index, offset) {
      top = Math.max(0, Math.min(floor(), boxAt(index, laidOutWidth).y - offset))
      host.dispatchEvent(new Event('scroll'))
    },
    appendPart() {
      const p = document.createElement('p')
      p.textContent = '新增的回复段落。'
      installParagraphRect(p)
      rowElement.append(p)
      paragraphs.push(p)
      baseHeights.push(30)
      recompute()
    },
    replaceParagraph(index) {
      const previous = paragraphs[index]!
      const p = document.createElement('p')
      p.textContent = previous.textContent
      installParagraphRect(p)
      rowElement.replaceChild(p, previous)
      paragraphs[index] = p
    },
    remountRow() {
      const replacement = document.createElement('div')
      replacement.dataset.chatFlowKey = rowElement.dataset.chatFlowKey ?? ''
      replacement.dataset.chatAnchorKey = rowElement.dataset.chatAnchorKey ?? ''
      replacement.dataset.chatFlowKind = rowElement.dataset.chatFlowKind ?? ''
      replacement.getBoundingClientRect = boundsRect
      const nextParagraphs = paragraphs.map((previous) => {
        const p = document.createElement('p')
        p.textContent = previous.textContent
        replacement.append(p)
        return p
      })
      paragraphs = nextParagraphs
      for (const p of paragraphs) installParagraphRect(p)
      flow.replaceChild(replacement, rowElement)
      rowElement = replacement
    },
  }
}

function settleParagraphSix(b: ReadingWidthBench): void {
  b.scrollToParagraph(5, -7)
  b.deliverResize()
  b.viewport.acknowledge({ top: b.scroller.scrollTop, height: 848, floor: b.scroller.scrollHeight - 848 })
  expect(b.paragraphTop(5)).toBeCloseTo(-7, 1)
}

it('keeps rested paragraph 6 at -7 when reflow adds 120px above it and native anchor leaves scrollTop unchanged', () => {
  const b = mountReadingWidthBench()
  try {
    settleParagraphSix(b)
    b.setWidth(400)
    b.reflowWidth()
    expect(b.paragraphTop(5)).toBeCloseTo(113, 1)

    b.deliverResize()
    expect(b.paragraphTop(5)).toBeCloseTo(-7, 1)
    expect(b.viewport.readScroll()?.movedByReader).toBe(false)
  } finally {
    b.viewport.detach()
    b.scroller.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

it('keeps the last painted paragraph as anchor across an unpainted commit between opposite scrolls', () => {
  const b = mountReadingWidthBench()
  try {
    settleParagraphSix(b)
    const paintedScroll = b.scroller.scrollTop

    b.scroller.scrollTop = paintedScroll + 160
    b.viewport.willCommit(false)
    b.appendPart()
    b.viewport.didCommit()

    b.setWidth(400)
    b.reflowWidth()
    b.scroller.scrollTop = paintedScroll
    b.scroller.dispatchEvent(new Event('scroll'))
    b.deliverResize()

    expect(b.paragraphTop(5)).toBeCloseTo(-7, 1)
  } finally {
    b.viewport.detach()
    b.scroller.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

it('takes overflow-anchor ownership while holding a non-tail position and restores default on follow and detach', () => {
  const b = mountReadingWidthBench()
  try {
    settleParagraphSix(b)
    expect(b.scroller.style.overflowAnchor).toBe('none')
    expect(b.viewport.historyConsumption()).toBe('inner-scroll')
    b.scroller.dispatchEvent(new Event('scrollend'))
    expect(b.viewport.historyConsumption()).toBe('preserve')

    b.viewport.scrollToBottom(b.follow)
    expect(b.scroller.style.overflowAnchor).toBe('')
    b.viewport.detach()
    expect(b.scroller.style.overflowAnchor).toBe('')
  } finally {
    b.viewport.detach()
    b.scroller.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }

  const b2 = mountReadingWidthBench()
  try {
    settleParagraphSix(b2)
    expect(b2.scroller.style.overflowAnchor).toBe('none')
    b2.viewport.detach()
    expect(b2.scroller.style.overflowAnchor).toBe('')
  } finally {
    b2.viewport.detach()
    b2.scroller.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

it('defers automatic history consumption until outer scrolling ends instead of locking inertia', () => {
  vi.useFakeTimers()
  const b = mountReadingWidthBench()
  try {
    const reading = new ChatReading(b.viewport, { read: () => null, save: () => {} }, {
      initialized: true, followingTail: false, activeTurn: 1, atFloor: false,
    }, () => {}, b.follow)
    const unbindFolds = reading.bindFolds()
    const consumeOlder = vi.fn(() => true)
    let input: ChatNavigationInput = {
      isOpen: true, firstSeq: SessionSeq(20), hasMore: true, loadingOlder: false,
      historyLoadStatus: 'idle', loadOlder: vi.fn(), consumeOlder, loadThrough: async () => {},
    }
    const navigation = new ChatNavigation(b.viewport, reading, input, () => {}, () => {})
    vi.spyOn(b.viewport, 'confirmHistoryStart').mockReturnValue(true)
    const disconnectViewport = b.viewport.connect({
      scroll: (event) => { reading.onScroll(event) },
      resize: () => {
        if (navigation.contentCommitted()) {
          navigation.reconcile()
          return
        }
        navigation.requestHistoryCheck()
      },
      scrollEnd: (outer) => {
        reading.onScrollEnd(outer)
        navigation.requestHistoryCheck()
      },
      history: () => { navigation.requestHistoryCheck() },
      interact: () => { navigation.readerInteracted() },
      intent: () => {
        reading.readerActed()
        reading.interruptFollow()
      },
    })
    const disconnectReading = reading.connect((sample) => {
      navigation.readerSampled(sample)
      navigation.requestHistoryCheck()
    })
    try {
      navigation.requestHistoryCheck()
      vi.advanceTimersByTime(50)
      expect(input.loadOlder).toHaveBeenCalledOnce()

      settleParagraphSix(b)
      input = { ...input, historyLoadStatus: 'pendingConsumption' }
      navigation.setInput(input)
      expect(b.scroller.style.overflowAnchor).toBe('none')
      navigation.requestHistoryCheck()
      vi.advanceTimersByTime(50)

      const beforeInertia = b.scroller.scrollTop
      b.scroller.scrollTop = beforeInertia - 60
      b.scroller.dispatchEvent(new Event('scroll'))

      expect(b.scroller.scrollTop).toBe(beforeInertia - 60)
      expect(b.viewport.preserving).toBe(false)
      expect(consumeOlder).not.toHaveBeenCalled()

      b.scroller.dispatchEvent(new Event('scrollend'))
      vi.advanceTimersByTime(600)

      expect(consumeOlder).toHaveBeenCalledOnce()
      expect(b.scroller.scrollTop).toBe(beforeInertia - 60)
    } finally {
      disconnectReading()
      disconnectViewport()
      unbindFolds()
      navigation.dispose()
      reading.dispose()
    }
  } finally {
    vi.useRealTimers()
    b.viewport.detach()
    b.scroller.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

it('re-anchors to a replacement paragraph element at the same child path after resize delivery', () => {
  const b = mountReadingWidthBench()
  try {
    settleParagraphSix(b)
    b.replaceParagraph(5)
    b.setWidth(400)
    b.reflowWidth()
    expect(b.paragraphTop(5)).toBeCloseTo(113, 1)

    b.deliverResize()
    expect(b.paragraphTop(5)).toBeCloseTo(-7, 1)
    expect(b.viewport.readScroll()?.movedByReader).toBe(false)
  } finally {
    b.viewport.detach()
    b.scroller.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

it('re-anchors to a replacement paragraph element committed between willCommit and didCommit', () => {
  const b = mountReadingWidthBench()
  try {
    settleParagraphSix(b)
    b.viewport.willCommit(false)
    b.replaceParagraph(5)
    b.setWidth(400)
    b.reflowWidth()
    b.viewport.didCommit()

    expect(b.paragraphTop(5)).toBeCloseTo(-7, 1)
    b.deliverResize()
    expect(b.paragraphTop(5)).toBeCloseTo(-7, 1)
  } finally {
    b.viewport.detach()
    b.scroller.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

it('re-anchors to the paragraph at the same child path inside a row mounted anew with the same flow key', () => {
  const b = mountReadingWidthBench()
  try {
    settleParagraphSix(b)
    const previousRow = b.row
    b.remountRow()
    expect(b.row).not.toBe(previousRow)
    b.setWidth(400)
    b.reflowWidth()
    expect(b.paragraphTop(5)).toBeCloseTo(113, 1)

    b.deliverResize()
    expect(b.paragraphTop(5)).toBeCloseTo(-7, 1)
  } finally {
    b.viewport.detach()
    b.scroller.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

interface SharedAnchorBench {
  readonly host: HTMLElement
  readonly rowB: HTMLElement
  readonly viewportA: ChatViewport
  readonly viewportB: ChatViewport
  readonly followA: ScrollFollow
  deliverSizes: () => void
  scrollReader: (top: number) => void
}

function mountSharedAnchorBench(initialInlineAnchor: string): SharedAnchorBench {
  const host = document.createElement('div')
  host.setAttribute('data-conversation-scroll', '')
  host.style.overflowAnchor = initialInlineAnchor
  document.body.append(host)
  let top = 0
  Object.defineProperties(host, {
    clientHeight: { configurable: true, value: 800 },
    offsetHeight: { configurable: true, value: 800 },
    scrollHeight: { configurable: true, get: () => 4000 },
    scrollTop: {
      configurable: true,
      get: () => top,
      set: (next: number) => { top = Math.max(0, Math.min(3200, next)) },
    },
  })
  host.getBoundingClientRect = () => new DOMRect(0, 0, 800, 800)

  const mountSlot = (index: number) => {
    const list = document.createElement('div')
    const column = document.createElement('div')
    column.setAttribute('data-chat-flow', '')
    const flow = document.createElement('div')
    flow.setAttribute('data-slot', 'conversation.chat.flow')
    const row = document.createElement('div')
    row.dataset.chatFlowKey = `shared-row-${index}`
    row.textContent = 'reply'
    flow.append(row)
    column.append(flow)
    list.append(column)
    host.append(list)
    const columnBox = () => new DOMRect(0, -top, 800, 2000)
    column.getBoundingClientRect = columnBox
    flow.getBoundingClientRect = columnBox
    list.getBoundingClientRect = columnBox
    row.getBoundingClientRect = () => new DOMRect(0, 60 - top, 800, 1600)
    Object.defineProperties(column, {
      offsetHeight: { configurable: true, value: 2000 },
      clientHeight: { configurable: true, value: 2000 },
      scrollHeight: { configurable: true, value: 2000 },
    })
    Object.defineProperty(row, 'offsetHeight', { configurable: true, value: 1600 })
    return { list, column, row }
  }
  const slotA = mountSlot(0)
  const slotB = mountSlot(1)

  const callbacks: Array<{ callback: ResizeObserverCallback; observer: ResizeObserver }> = []
  class ControlledObserver implements ResizeObserver {
    constructor(callback: ResizeObserverCallback) {
      callbacks.push({ callback, observer: this })
    }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  vi.stubGlobal('ResizeObserver', ControlledObserver)
  vi.stubGlobal('CSS', { supports: () => true })

  const viewportA = new ChatViewport()
  const viewportB = new ChatViewport()
  const followA = new ScrollFollow(false, 25)
  const followB = new ScrollFollow(false, 25)
  viewportA.attach(slotA.list, slotA.column)
  viewportA.bindReader({ follow: followA, landedAtTail: () => {}, pending: () => false })
  viewportB.attach(slotB.list, slotB.column)
  viewportB.bindReader({ follow: followB, landedAtTail: () => {}, pending: () => false })

  return {
    host,
    rowB: slotB.row,
    viewportA,
    viewportB,
    followA,
    deliverSizes() {
      const entries: ResizeObserverEntry[] = [slotA.column, host].map(target => ({
        target,
        contentRect: new DOMRect(0, 0, 800, target === host ? 800 : 2000),
        borderBoxSize: [],
        contentBoxSize: [],
        devicePixelContentBoxSize: [],
      }))
      for (const { callback, observer } of [...callbacks]) callback(entries, observer)
    },
    scrollReader(next: number) {
      top = next
      host.dispatchEvent(new Event('scroll'))
    },
  }
}

function disposeSharedAnchorBench(b: SharedAnchorBench): void {
  b.viewportB.detach()
  b.viewportA.detach()
  b.host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
}

it('aggregates inline overflow-anchor across two viewports sharing one scrollport and restores its initial value', () => {
  const b = mountSharedAnchorBench('auto')
  try {
    b.viewportB.setActive(false)
    b.deliverSizes()
    expect(b.host.style.overflowAnchor).toBe('auto')

    b.scrollReader(400)
    expect(b.host.style.overflowAnchor).toBe('none')

    b.viewportB.resetForSession()
    expect(b.host.style.overflowAnchor).toBe('none')

    b.viewportB.detach()
    expect(b.host.style.overflowAnchor).toBe('none')

    b.viewportA.detach()
    expect(b.host.style.overflowAnchor).toBe('auto')
  } finally {
    disposeSharedAnchorBench(b)
  }
})

it('keeps one viewport manual overflow-anchor none when an inactive co-resident fold ends or follows tail', () => {
  const b = mountSharedAnchorBench('')
  try {
    b.viewportB.setActive(false)
    b.deliverSizes()

    b.viewportB.motion.collapse(b.rowB, () => {})
    expect(b.viewportB.motion.foldActive()).toBe(true)
    expect(b.host.style.overflowAnchor).toBe('')

    b.scrollReader(400)
    expect(b.host.style.overflowAnchor).toBe('none')

    b.viewportB.motion.clear()
    expect(b.viewportB.motion.foldActive()).toBe(false)
    expect(b.host.style.overflowAnchor).toBe('none')

    b.viewportA.scrollToBottom(b.followA)
    expect(b.host.style.overflowAnchor).toBe('')
  } finally {
    disposeSharedAnchorBench(b)
  }
})
