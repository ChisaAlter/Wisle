// @vitest-environment jsdom

import { createRef, StrictMode } from 'react'
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { TurnNavigator, type TurnNavigatorHandle } from '../src/client/chat/TurnNavigator.tsx'
import type { TurnRailItem } from '../src/client/chat/turn-rail-items.ts'
import { zh } from '../src/client/locale.ts'
import { installTurnNavigatorObserver } from './turn-navigator-fixture.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const items: readonly TurnRailItem[] = Array.from({ length: 1_000 }, (_, index) => ({
  turn: index + 1,
  prompt: `prompt ${String(index + 1)}`,
  response: '',
  anchor: { kind: 'loaded', key: `turn:${String(index + 1)}` },
}))
const t = makeTranslate(zh, commonZh)

describe('TurnNavigator', () => {
  it('observes only its own virtual viewport, without measuring the host or its sibling composer', () => {
    const observed: Element[] = []
    vi.stubGlobal('ResizeObserver', class {
      observe(target: Element): void { observed.push(target) }
      unobserve(): void {}
      disconnect(): void {}
    })
    const height = vi.spyOn(Element.prototype, 'clientHeight', 'get')
    const seatHeight = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
    const view = render(
      <div>
        <div data-conversation-scroll="">
          <TurnNavigator items={items} activeTurn={1} busyTurn={null} onNavigate={vi.fn()} t={t} />
        </div>
        <div data-composer-seat="" />
      </div>,
    )
    const nav = view.getByRole('navigation')
    const host = view.container.querySelector('[data-conversation-scroll]')!
    const seat = view.container.querySelector('[data-composer-seat]')!
    expect(observed).toContain(nav.firstElementChild)
    expect(observed).not.toContain(host)
    expect(observed).not.toContain(seat)
    expect(height.mock.contexts).not.toContain(host)
    expect(seatHeight.mock.contexts).not.toContain(seat)
    expect(nav.style.getPropertyValue('--turn-rail-band')).toBe('')
  })

  it('places the latest committed active turn on its first viewport size without scroll commands', () => {
    const observer = installTurnNavigatorObserver(null)
    const onNavigate = vi.fn()
    const view = render(<TurnNavigator items={items} activeTurn={1} busyTurn={null} onNavigate={onNavigate} t={t} />)
    const nav = view.getByRole('navigation')
    const scroller = nav.firstElementChild as HTMLElement
    const scrollTo = vi.spyOn(scroller, 'scrollTo')
    const rect = vi.spyOn(scroller, 'getBoundingClientRect').mockImplementation(() => { throw new Error('synchronous rect read') })
    Object.defineProperty(scroller, 'scrollHeight', { get: () => { throw new Error('scroll extent read') } })
    Object.defineProperty(scroller, 'clientHeight', { get: () => { throw new Error('viewport height read') } })

    view.rerender(<TurnNavigator items={items} activeTurn={1_000} busyTurn={null} onNavigate={onNavigate} t={t} />)
    act(() => { observer.resize(300) })

    expect(scroller.scrollTop).toBe(9_702)
    expect(scrollTo).not.toHaveBeenCalled()
    expect(rect).not.toHaveBeenCalled()
    expect(within(nav).getAllByRole('button').length).toBeLessThan(40)
    expect(view.getByRole('button', { name: '跳转到第 1000 轮' }).getAttribute('aria-current')).toBe('true')
    expect(view.queryByRole('button', { name: '跳转到第 1 轮' })).toBeNull()
  })

  it('exposes separate activation and fixed-height scrolling controls without querying the scroll extent', async () => {
    installTurnNavigatorObserver()
    const ref = createRef<TurnNavigatorHandle>()
    const onNavigate = vi.fn()
    const view = render(<TurnNavigator ref={ref} items={items} activeTurn={1} busyTurn={null} onNavigate={onNavigate} t={t} />)
    await view.findByRole('button', { name: '跳转到第 1 轮' })
    const scroller = view.getByRole('navigation').firstElementChild as HTMLElement
    Object.defineProperty(scroller, 'scrollHeight', { get: () => { throw new Error('scroll extent read') } })
    Object.defineProperty(scroller, 'clientHeight', { get: () => { throw new Error('viewport height read') } })

    await act(async () => { ref.current?.scrollToTurn(500) })
    expect(scroller.scrollTop).toBe(4_846)
    expect(view.getByRole('button', { name: '跳转到第 500 轮' })).toBeTruthy()
    expect(onNavigate).not.toHaveBeenCalled()

    act(() => { ref.current?.activateTurn(700) })
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith(items[699])
    expect(scroller.scrollTop).toBe(4_846)
  })

  it('keeps keyboard focus mounted while scrolling to another virtual range', async () => {
    installTurnNavigatorObserver()
    const ref = createRef<TurnNavigatorHandle>()
    const view = render(
      <StrictMode>
        <TurnNavigator ref={ref} items={items} activeTurn={1} busyTurn={null} onNavigate={vi.fn()} t={t} />
      </StrictMode>,
    )
    const first = await view.findByRole('button', { name: '跳转到第 1 轮' })
    act(() => { first.focus() })
    await act(async () => { ref.current?.scrollToTurn(900) })

    expect(document.activeElement).toBe(first)
    expect(first.isConnected).toBe(true)
    expect(view.getByRole('button', { name: '跳转到第 900 轮' })).toBeTruthy()
    fireEvent.pointerMove(view.getByRole('button', { name: '跳转到第 900 轮' }))
    expect(view.getByRole('tooltip').textContent).toBe('prompt 900')
    act(() => { first.blur() })
    expect(first.isConnected).toBe(false)
  })

  it('keeps active marks inside the safe band still and centers only after crossing either edge', async () => {
    installTurnNavigatorObserver(288)
    const props = { items, activeTurn: 50, busyTurn: null, onNavigate: vi.fn(), t }
    const view = render(<TurnNavigator {...props} />)
    await view.findByRole('button', { name: '跳转到第 50 轮' })
    const scroller = view.getByRole('navigation').firstElementChild as HTMLElement
    const scrollTo = vi.spyOn(scroller, 'scrollTo')
    Object.defineProperty(scroller, 'scrollHeight', { get: () => { throw new Error('scroll extent read') } })
    Object.defineProperty(scroller, 'clientHeight', { get: () => { throw new Error('viewport height read') } })
    vi.spyOn(scroller, 'getBoundingClientRect').mockImplementation(() => { throw new Error('synchronous rect read') })
    expect(scroller.scrollTop).toBe(352)

    for (const activeTurn of [38, 62]) {
      await act(async () => { view.rerender(<TurnNavigator {...props} activeTurn={activeTurn} />) })
      expect(scroller.scrollTop).toBe(352)
    }
    expect(scrollTo).not.toHaveBeenCalled()

    act(() => { view.rerender(<TurnNavigator {...props} activeTurn={63} />) })
    await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)) })
    expect(scroller.scrollTop).toBe(482)
    expect(scrollTo).not.toHaveBeenCalled()

    act(() => { view.rerender(<TurnNavigator {...props} activeTurn={51} />) })
    await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)) })
    expect(scroller.scrollTop).toBe(482)
    expect(scrollTo).not.toHaveBeenCalled()

    act(() => { view.rerender(<TurnNavigator {...props} activeTurn={50} />) })
    await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)) })
    expect(scroller.scrollTop).toBe(352)
    expect(scrollTo).not.toHaveBeenCalled()
  })

  it('does not let scroll-induced pointer entry replace a hover or focused preview', async () => {
    installTurnNavigatorObserver()
    const view = render(<TurnNavigator items={items} activeTurn={1} busyTurn={null} onNavigate={vi.fn()} t={t} />)
    const twentieth = await view.findByRole('button', { name: '跳转到第 20 轮' })
    const nav = view.getByRole('navigation')
    const scroller = nav.firstElementChild as HTMLElement
    vi.spyOn(scroller, 'getBoundingClientRect').mockImplementation(() => { throw new Error('synchronous rect read') })
    fireEvent.pointerEnter(nav)
    fireEvent.pointerEnter(twentieth)
    fireEvent.pointerMove(twentieth)
    expect(view.getByRole('tooltip').textContent).toBe('prompt 20')

    scroller.scrollTop = 100
    await act(async () => {
      fireEvent.scroll(scroller)
      await new Promise(resolve => requestAnimationFrame(resolve))
    })
    fireEvent.pointerEnter(view.getByRole('button', { name: '跳转到第 30 轮' }))
    expect(view.getByRole('tooltip').textContent).toBe('prompt 20')

    const focused = view.getByRole('button', { name: '跳转到第 21 轮' })
    act(() => { focused.focus() })
    const previewId = view.getByRole('tooltip').id
    scroller.scrollTop = 600
    await act(async () => {
      fireEvent.scroll(scroller)
      await new Promise(resolve => requestAnimationFrame(resolve))
    })
    const underPointer = view.getByRole('button', { name: '跳转到第 70 轮' })
    fireEvent.pointerEnter(underPointer)
    expect(document.activeElement).toBe(focused)
    expect(view.getByRole('tooltip').textContent).toBe('prompt 21')
    expect(focused.getAttribute('aria-describedby')).toBe(previewId)

    fireEvent.pointerMove(underPointer)
    expect(view.getByRole('tooltip').textContent).toBe('prompt 70')
    expect(underPointer.getAttribute('aria-describedby')).toBe(previewId)
  })

  it('reuses pooled mark buttons across session item switches and delegates clicks', async () => {
    installTurnNavigatorObserver(300)
    const onNavigate = vi.fn()
    const otherItems: readonly TurnRailItem[] = Array.from({ length: 120 }, (_, index) => ({
      turn: index + 501,
      prompt: `other ${String(index + 501)}`,
      response: '',
      anchor: { kind: 'loaded', key: `other:${String(index + 501)}` },
    }))
    const view = render(<TurnNavigator items={items} activeTurn={1} busyTurn={null} onNavigate={onNavigate} t={t} />)
    await view.findByRole('button', { name: '跳转到第 1 轮' })
    const nav = view.getByRole('navigation')
    const beforeButtons = within(nav).getAllByRole('button')
    expect(beforeButtons.length).toBeGreaterThan(10)

    await act(async () => {
      view.rerender(<TurnNavigator items={otherItems} activeTurn={501} busyTurn={null} onNavigate={onNavigate} t={t} />)
      await new Promise(resolve => requestAnimationFrame(resolve))
    })
    const afterButtons = within(nav).getAllByRole('button')
    expect(afterButtons[0]).toBe(beforeButtons[0])
    expect(afterButtons[1]).toBe(beforeButtons[1])

    fireEvent.click(view.getByRole('button', { name: '跳转到第 505 轮' }))
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith(otherItems[4])
  })

  it('keeps pooled marks mounted when parked inactive or resized to zero height', async () => {
    const observer = installTurnNavigatorObserver(300)
    const view = render(<TurnNavigator items={items} activeTurn={1} busyTurn={null} active onNavigate={vi.fn()} t={t} />)
    await view.findByRole('button', { name: '跳转到第 1 轮' })
    const nav = view.getByRole('navigation')
    const beforeButtons = within(nav).getAllByRole('button')
    expect(beforeButtons.length).toBeGreaterThan(10)

    act(() => {
      view.rerender(<TurnNavigator items={items} activeTurn={1} busyTurn={null} active={false} onNavigate={vi.fn()} t={t} />)
      observer.resize(0)
    })
    const parkedButtons = within(nav).getAllByRole('button')
    expect(parkedButtons.length).toBe(beforeButtons.length)
    expect(parkedButtons[0]).toBe(beforeButtons[0])
  })
})
