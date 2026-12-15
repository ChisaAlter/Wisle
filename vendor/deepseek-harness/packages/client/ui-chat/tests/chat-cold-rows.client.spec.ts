// @vitest-environment jsdom
/**
 * Cold rows: rows far from the reader skip layout through `content-visibility`. jsdom has neither
 * IntersectionObserver nor layout, so the observers are stand-ins the case fires by hand. The stylesheet
 * half lives in chat-cold-rows-styles.client.spec.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  bindHistoryPage, COLD_ATTRIBUTE, COLD_HEIGHT_PROPERTY, ColdRows, collectSearchableText, readLayoutSignature,
  revealHistoryTurn,
} from '../src/client/chat/chat-cold-rows.ts'

interface FakeEntry { target: Element; isIntersecting: boolean; boundingClientRect: { height: number } }

class FakeIntersectionObserver {
  static readonly all: FakeIntersectionObserver[] = []
  readonly observed = new Set<Element>()
  disconnected = false
  constructor(readonly callback: (entries: FakeEntry[]) => void, readonly options: IntersectionObserverInit) {
    FakeIntersectionObserver.all.push(this)
  }

  observe(target: Element): void { this.observed.add(target) }
  unobserve(target: Element): void { this.observed.delete(target) }
  disconnect(): void { this.disconnected = true; this.observed.clear() }
  fire(target: Element, isIntersecting: boolean, height = 0): void {
    this.callback([{ target, isIntersecting, boundingClientRect: { height } }])
  }
}

/** The two observers, by margin: warming at 200%, cooling at 300%. */
function observers(): { warm: FakeIntersectionObserver; cold: FakeIntersectionObserver } {
  const warm = FakeIntersectionObserver.all.find(observer => observer.options.rootMargin === '200% 0px 200% 0px')
  const cold = FakeIntersectionObserver.all.find(observer => observer.options.rootMargin === '300% 0px 300% 0px')
  if (warm === undefined || cold === undefined) throw new Error('observers missing')
  return { warm, cold }
}

function transcript(rows: number) {
  const scroller = document.createElement('div')
  const column = document.createElement('div')
  const flow = document.createElement('div')
  flow.setAttribute('data-slot', 'conversation.chat.flow')
  const items: HTMLElement[] = []
  for (let index = 0; index < rows; index++) items.push(row(flow, index))
  column.append(flow)
  scroller.append(column)
  document.body.append(scroller)
  return { scroller, column, flow, items }
}

function row(flow: HTMLElement, index: number): HTMLElement {
  const element = document.createElement('div')
  element.setAttribute('data-chat-flow-key', `row-${String(index)}`)
  flow.append(element)
  return element
}

beforeEach(() => {
  FakeIntersectionObserver.all.length = 0
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
})

afterEach(() => {
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

describe('ColdRows', () => {
  it('releases a measured page, reveals the exact turn synchronously and respects active content and search', () => {
    const { scroller, column, flow } = transcript(6)
    const page = document.createElement('div')
    page.dataset.chatPage = '5'
    page.dataset.chatEnd = '9'
    flow.prepend(page)
    const sleep = vi.fn(() => { page.dataset.chatParked = '[]' })
    const wake = vi.fn(() => { delete page.dataset.chatParked })
    const release = bindHistoryPage(page, { sleep, wake })
    const controller = new ColdRows()
    controller.attach(scroller, column)
    const { cold, warm } = observers()
    cold.fire(page, false, 601.5)
    expect(sleep).toHaveBeenCalledWith(601.5)
    revealHistoryTurn(column, 9)
    expect(wake).not.toHaveBeenCalled()
    revealHistoryTurn(column, 7)
    expect(wake).toHaveBeenCalledOnce()
    page.append(document.createElement('textarea'))
    cold.fire(page, false, 600)
    expect(sleep).toHaveBeenCalledOnce()
    warm.fire(page, true)
    page.replaceChildren()
    column.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true }))
    cold.fire(page, false, 600)
    expect(sleep).toHaveBeenCalledOnce()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    cold.fire(page, false, 600)
    expect(sleep).toHaveBeenCalledTimes(2)
    page.dispatchEvent(new Event('beforematch'))
    expect(page.hasAttribute('data-chat-parked')).toBe(false)
    release()
    controller.detach()
  })

  it('keeps indexed pages asleep for native find and wakes only the matching page', () => {
    const { column, scroller, flow } = transcript(5)
    Object.defineProperty(column, 'onbeforematch', { value: null })
    const first = document.createElement('div')
    const other = document.createElement('div')
    const wake = vi.fn()
    for (const page of [first, other]) {
      page.dataset.chatPage = page === first ? '1' : '5'
      page.dataset.chatParked = '[]'
      flow.prepend(page)
      bindHistoryPage(page, { wake: () => { wake(page) }, sleep: vi.fn() })
    }
    const controller = new ColdRows()
    controller.attach(scroller, column)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true }))
    expect(wake).not.toHaveBeenCalled()
    first.dispatchEvent(new Event('beforematch'))
    expect(wake.mock.calls).toEqual([[first]])
    const input = document.createElement('textarea')
    column.append(input)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true }))
    expect(wake).toHaveBeenCalledOnce()
    column.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true }))
    expect(wake).toHaveBeenCalledWith(other)
    controller.detach()
  })

  it('restores an indexed range into the matching text node after waking a page', () => {
    const { column, scroller, flow } = transcript(5)
    const page = document.createElement('div')
    page.dataset.chatPage = '5'
    page.dataset.chatParked = '[]'
    const proxy = document.createElement('div')
    proxy.textContent = 'one target two target'
    page.append(proxy)
    flow.prepend(page)
    const target = document.createElement('p')
    target.textContent = 'two target'
    target.scrollIntoView = vi.fn()
    bindHistoryPage(page, { sleep: vi.fn(), wake: () => {
      delete page.dataset.chatParked
      page.replaceChildren('one target ', target)
    } })
    const controller = new ColdRows()
    controller.attach(scroller, column)
    const selection = document.getSelection()!
    selection.setBaseAndExtent(proxy.firstChild!, 15, proxy.firstChild!, 21)
    document.dispatchEvent(new Event('selectionchange'))
    expect(selection.anchorNode).toBe(target.firstChild)
    expect(selection.toString()).toBe('target')
    expect(target.scrollIntoView).toHaveBeenCalledOnce()
    selection.removeAllRanges()
    controller.detach()
  })

  it('marks a row beyond the cold margin and remembers its height, leaving near rows alone', () => {
    const { scroller, column, items } = transcript(10)
    const cold = new ColdRows()
    cold.attach(scroller, column)
    const { warm, cold: coldObserver } = observers()
    expect([...warm.observed]).toEqual(items)
    expect([...coldObserver.observed]).toEqual(items)

    coldObserver.fire(items[0]!, false, 419.6015625)
    expect(items[0]!.hasAttribute(COLD_ATTRIBUTE)).toBe(true)
    // Written whole (layout units), so the transcript keeps its length to the pixel.
    expect(items[0]!.style.getPropertyValue(COLD_HEIGHT_PROPERTY)).toBe('419.6015625px')
    // Inside the cold margin the row keeps rendering, however far it is from the viewport proper.
    coldObserver.fire(items[1]!, true, 300)
    expect(items[1]!.hasAttribute(COLD_ATTRIBUTE)).toBe(false)
  })

  it('warms a cold row once it comes within the warm margin', () => {
    const { scroller, column, items } = transcript(10)
    new ColdRows().attach(scroller, column)
    const { warm, cold } = observers()
    cold.fire(items[2]!, false, 100)
    expect(items[2]!.hasAttribute(COLD_ATTRIBUTE)).toBe(true)
    warm.fire(items[2]!, true, 100)
    expect(items[2]!.hasAttribute(COLD_ATTRIBUTE)).toBe(false)
    // Leaving the warm margin alone does not cool it: only the farther margin does.
    warm.fire(items[3]!, false, 100)
    expect(items[3]!.hasAttribute(COLD_ATTRIBUTE)).toBe(false)
  })

  it('keeps the newest rows, and any row holding focus, warm', () => {
    const { scroller, column, items } = transcript(10)
    const button = document.createElement('button')
    items[1]!.append(button)
    button.focus()
    new ColdRows().attach(scroller, column)
    const { cold } = observers()
    for (const index of [9, 8, 7, 6]) cold.fire(items[index]!, false, 50)
    cold.fire(items[1]!, false, 50)
    for (const index of [9, 8, 7, 6, 1]) expect(items[index]!.hasAttribute(COLD_ATTRIBUTE)).toBe(false)
    cold.fire(items[5]!, false, 50)
    expect(items[5]!.hasAttribute(COLD_ATTRIBUTE)).toBe(true)
  })

  it('stands in for the content box: padding and borders come off the measured height', () => {
    const { scroller, column, items } = transcript(8)
    items[0]!.style.padding = '10px 0 6px'
    items[0]!.style.borderTop = '2px solid red'
    new ColdRows().attach(scroller, column)
    observers().cold.fire(items[0]!, false, 100)
    expect(items[0]!.style.getPropertyValue(COLD_HEIGHT_PROPERTY)).toBe('82px')
  })

  it('leaves hidden rows and rows in a fold alone', () => {
    const { scroller, column, items } = transcript(10)
    items[0]!.hidden = true
    items[1]!.setAttribute('data-chat-motion', '')
    new ColdRows().attach(scroller, column)
    observers().cold.fire(items[0]!, false, 50)
    observers().cold.fire(items[1]!, false, 50)
    expect(items[0]!.hasAttribute(COLD_ATTRIBUTE)).toBe(false)
    expect(items[1]!.hasAttribute(COLD_ATTRIBUTE)).toBe(false)
  })

  it('does not write a zero height, so the stylesheet fallback stays in force', () => {
    const { scroller, column, items } = transcript(8)
    new ColdRows().attach(scroller, column)
    observers().cold.fire(items[0]!, false, 0)
    expect(items[0]!.hasAttribute(COLD_ATTRIBUTE)).toBe(true)
    expect(items[0]!.style.getPropertyValue(COLD_HEIGHT_PROPERTY)).toBe('')
  })

  it('observes rows that arrive later and stops watching rows that leave', async () => {
    const { scroller, column, flow, items } = transcript(6)
    new ColdRows().attach(scroller, column)
    const { warm, cold } = observers()
    const added = row(flow, 6)
    items[0]!.remove()
    await Promise.resolve()
    expect(warm.observed.has(added)).toBe(true)
    expect(cold.observed.has(added)).toBe(true)
    expect(warm.observed.has(items[0]!)).toBe(false)
    expect(cold.observed.has(items[0]!)).toBe(false)
  })

  it('observes a prepended history page as one measured unit and releases it on removal', async () => {
    const { scroller, column, flow } = transcript(8)
    new ColdRows().attach(scroller, column)
    const { warm, cold } = observers()
    const page = document.createElement('div')
    page.dataset.chatPage = '1'
    page.dataset.chatEnd = '5'
    const child = row(page, -1)
    flow.prepend(page)
    await Promise.resolve()
    expect(cold.observed.has(page)).toBe(true)
    expect(cold.observed.has(child)).toBe(false)
    cold.fire(page, false, 6080.5)
    expect(page.style.getPropertyValue(COLD_HEIGHT_PROPERTY)).toBe('6080.5px')
    expect(page.hasAttribute(COLD_ATTRIBUTE)).toBe(true)
    warm.fire(page, true)
    expect(page.hasAttribute(COLD_ATTRIBUTE)).toBe(false)
    page.remove()
    await Promise.resolve()
    expect(warm.observed.has(page)).toBe(false)
    expect(cold.observed.has(page)).toBe(false)
    expect(page.style.getPropertyValue(COLD_HEIGHT_PROPERTY)).toBe('')
  })

  it('follows a flow anchor that appears after the column', async () => {
    const scroller = document.createElement('div')
    const column = document.createElement('div')
    scroller.append(column)
    document.body.append(scroller)
    new ColdRows().attach(scroller, column)
    const flow = document.createElement('div')
    flow.setAttribute('data-slot', 'conversation.chat.flow')
    const first = row(flow, 0)
    column.append(flow)
    await Promise.resolve()
    expect(observers().cold.observed.has(first)).toBe(true)
  })

  it('releases a replaced slot including warmed rows and ignores subsequent changes to the old slot', async () => {
    const { scroller, column, flow, items } = transcript(8)
    new ColdRows().attach(scroller, column)
    const { warm, cold } = observers()
    cold.fire(items[0]!, false, 90)
    warm.fire(items[0]!, true)
    const replacement = flow.cloneNode(false) as HTMLElement
    const current = row(replacement, 1)
    flow.replaceWith(replacement)
    await Promise.resolve()
    row(flow, 8)
    await Promise.resolve()
    expect([...warm.observed]).toEqual([current])
    expect([...cold.observed]).toEqual([current])
    expect(items[0]!.style.getPropertyValue(COLD_HEIGHT_PROPERTY)).toBe('')
  })

  it('handles row moves and appends without a full column scan', async () => {
    const { scroller, column, flow, items } = transcript(8)
    new ColdRows().attach(scroller, column)
    const children = vi.spyOn(flow, 'children', 'get')
    flow.append(items[0]!)
    const added = row(flow, 8)
    await Promise.resolve()
    expect(children).not.toHaveBeenCalled()
    expect(observers().warm.observed).toEqual(new Set([...items, added]))
  })

  it('gives every row back to normal layout on detach', () => {
    const { scroller, column, items } = transcript(10)
    const rows = new ColdRows()
    rows.attach(scroller, column)
    const { warm, cold } = observers()
    cold.fire(items[0]!, false, 80)
    cold.fire(items[1]!, false, 90)
    rows.detach()
    for (const item of items) {
      expect(item.hasAttribute(COLD_ATTRIBUTE)).toBe(false)
      expect(item.style.getPropertyValue(COLD_HEIGHT_PROPERTY)).toBe('')
    }
    expect(warm.disconnected).toBe(true)
    expect(cold.disconnected).toBe(true)
  })

  it('does nothing where IntersectionObserver is unavailable', () => {
    vi.stubGlobal('IntersectionObserver', undefined)
    const { scroller, column } = transcript(4)
    expect(() => { new ColdRows().attach(scroller, column) }).not.toThrow()
    expect(FakeIntersectionObserver.all).toHaveLength(0)
  })

  it('invalidates cached heights and wakes parked pages when column width or presentation mode changes, ignoring hidden zero widths', () => {
    const { scroller, column, flow } = transcript(6)
    let width = 680
    Object.defineProperty(column, 'clientWidth', { configurable: true, get: () => width })
    const page = document.createElement('div')
    page.dataset.chatPage = '1'
    page.dataset.chatEnd = '5'
    flow.prepend(page)
    const sleep = vi.fn(() => { page.dataset.chatParked = '[]' })
    const wake = vi.fn(() => { delete page.dataset.chatParked })
    const release = bindHistoryPage(page, { sleep, wake })
    const invalidated = vi.fn()
    const controller = new ColdRows()
    controller.configureLayout('standard:all', invalidated)
    controller.attach(scroller, column)
    const { cold } = observers()
    cold.fire(page, false, 640)
    expect(sleep).toHaveBeenCalledWith(640)
    expect(page.hasAttribute(COLD_ATTRIBUTE)).toBe(true)

    // Background tab hiding collapses width to 0: keep cached cold geometry intact.
    width = 0
    controller.checkLayout()
    expect(invalidated).not.toHaveBeenCalled()
    expect(wake).not.toHaveBeenCalled()

    // Real column resize invalidates cached heights and wakes parked pages to re-measure.
    width = 480
    controller.checkLayout()
    expect(invalidated).toHaveBeenCalledTimes(1)
    expect(invalidated).toHaveBeenLastCalledWith(readLayoutSignature(column, 'standard:all'))
    expect(wake).toHaveBeenCalledTimes(1)
    expect(page.hasAttribute(COLD_ATTRIBUTE)).toBe(false)
    expect(page.style.getPropertyValue(COLD_HEIGHT_PROPERTY)).toBe('')

    cold.fire(page, false, 920)
    expect(sleep).toHaveBeenLastCalledWith(920)

    // Switching transcript display mode also invalidates parked heights.
    controller.configureLayout('verbose:all', invalidated)
    expect(invalidated).toHaveBeenCalledTimes(2)
    expect(wake).toHaveBeenCalledTimes(2)
    release()
    controller.detach()
  })

  it('allows parking disabled aria-expanded controls while protecting interactive disclosures, form fields, details and canvas', () => {
    const { scroller, column, flow } = transcript(6)
    const page = document.createElement('div')
    page.dataset.chatPage = '1'
    page.dataset.chatEnd = '5'
    const disabledControl = document.createElement('button')
    disabledControl.disabled = true
    disabledControl.setAttribute('aria-expanded', 'true')
    page.append(disabledControl)
    flow.prepend(page)
    const sleep = vi.fn(() => { page.dataset.chatParked = '[]' })
    const wake = vi.fn(() => { delete page.dataset.chatParked })
    const release = bindHistoryPage(page, { sleep, wake })
    const controller = new ColdRows()
    controller.attach(scroller, column)
    const { cold, warm } = observers()

    cold.fire(page, false, 500)
    expect(sleep).toHaveBeenCalledTimes(1)
    warm.fire(page, true)

    for (const blocker of [
      () => Object.assign(document.createElement('input'), { value: 'draft' }),
      () => document.createElement('select'),
      () => Object.assign(document.createElement('details'), { open: true }),
      () => document.createElement('canvas'),
      () => {
        const btn = document.createElement('button')
        btn.setAttribute('aria-expanded', 'true')
        return btn
      },
    ]) {
      page.replaceChildren(blocker())
      cold.fire(page, false, 500)
      expect(sleep).toHaveBeenCalledTimes(1)
      warm.fire(page, true)
    }

    release()
    controller.detach()
  })

  it('filters hidden/visuallyHidden/aria-hidden text, inserts block newlines, wakes focusNode drags, and unlocks finding on scroll/outside click', () => {
    const { scroller, column, flow } = transcript(6)
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 })
    const page = document.createElement('div')
    page.dataset.chatPage = '1'
    page.dataset.chatEnd = '5'
    page.innerHTML = [
      '<p>alpha</p>',
      '<p>beta</p>',
      '<div hidden>plain-hidden-secret</div>',
      '<div hidden="until-found"><p>searchable-process</p></div>',
      '<span aria-hidden="true">decorative</span>',
      '<span class="abc_visuallyHidden_123">sr-status</span>',
      '<style>.x{color:red}</style>',
    ].join('')
    expect(collectSearchableText(page)).toBe('alpha\nbeta\nsearchable-process')

    flow.prepend(page)
    const sleep = vi.fn(() => { page.dataset.chatParked = '[]' })
    const wake = vi.fn(() => { delete page.dataset.chatParked })
    const release = bindHistoryPage(page, { sleep, wake })
    const controller = new ColdRows()
    controller.attach(scroller, column)
    const { cold } = observers()
    cold.fire(page, false, 600)
    expect(sleep).toHaveBeenCalledTimes(1)

    // Reverse drag selection whose focusNode lands inside the parked page wakes it.
    const outside = document.createElement('p')
    outside.textContent = 'tail'
    flow.append(outside)
    const proxy = document.createElement('div')
    proxy.textContent = 'alpha\nbeta'
    page.replaceChildren(proxy)
    const selection = document.getSelection()!
    selection.setBaseAndExtent(outside.firstChild!, 2, proxy.firstChild!, 3)
    document.dispatchEvent(new Event('selectionchange'))
    expect(wake).toHaveBeenCalledTimes(1)
    selection.removeAllRanges()

    // Entering finding mode via Ctrl+A unlocks parking on far scroll without Escape.
    column.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true }))
    cold.fire(page, false, 600)
    expect(sleep).toHaveBeenCalledTimes(1)
    scroller.scrollTop = 900
    scroller.dispatchEvent(new Event('scroll'))
    cold.fire(page, false, 600)
    expect(sleep).toHaveBeenCalledTimes(2)

    // Clicking outside the column when no selection remains also unlocks finding.
    column.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true }))
    cold.fire(page, false, 600)
    expect(sleep).toHaveBeenCalledTimes(2)
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    cold.fire(page, false, 600)
    expect(sleep).toHaveBeenCalledTimes(3)

    release()
    controller.detach()
  })
})
