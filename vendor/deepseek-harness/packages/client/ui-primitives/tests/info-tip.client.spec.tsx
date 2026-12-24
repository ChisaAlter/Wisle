// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  InfoTip, SettingsFieldRow, SettingsGroup, SettingsPageHeader, SettingsRow,
} from '../src/client/index.ts'

class MockResizeObserver implements ResizeObserver {
  constructor(private readonly callback: ResizeObserverCallback) {}
  observe(target: Element): void {
    const size = { inlineSize: 240, blockSize: 96 }
    this.callback([{
      target,
      borderBoxSize: [size],
      contentBoxSize: [size],
      devicePixelContentBoxSize: [size],
      contentRect: new DOMRect(0, 0, size.inlineSize, size.blockSize),
    }], this)
  }
  unobserve(): void {}
  disconnect(): void {}
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', MockResizeObserver)
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
    matches: query === '(any-hover: hover)' || query.includes('prefers-reduced-motion'),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })))
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('InfoTip', () => {
  it('synthesizes Chinese and English accessible labels from subject and honors explicit ariaLabel', () => {
    const { rerender } = render(<InfoTip subject="云端共享" content="完整说明" />)
    expect(screen.getByRole('button', { name: '关于「云端共享」的说明' })).toBeTruthy()

    rerender(<InfoTip subject="Cloud sharing" content="Full details" />)
    expect(screen.getByRole('button', { name: 'About Cloud sharing' })).toBeTruthy()

    rerender(<InfoTip subject="Cloud sharing" ariaLabel="Custom info label" content="Full details" />)
    expect(screen.getByRole('button', { name: 'Custom info label' })).toBeTruthy()
  })

  it('toggles pinned popover on click and dismisses on second click, Escape, and outside pointerdown', () => {
    render(<InfoTip subject="云端共享" content={'开启后可跨设备访问。\n• 仅同步已选工作区\n• 可随时关闭'} />)
    const trigger = screen.getByRole('button', { name: '关于「云端共享」的说明' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('tooltip')).toBeNull()

    // Click to open & pin
    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    const tooltip = screen.getByRole('tooltip')
    expect(tooltip.getAttribute('data-pinned')).toBe('true')
    expect(tooltip.querySelector('p')?.textContent).toBe('开启后可跨设备访问。')
    const items = [...tooltip.querySelectorAll('li')].map(el => el.textContent)
    expect(items).toEqual(['仅同步已选工作区', '可随时关闭'])

    // Second click closes
    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('tooltip')).toBeNull()

    // Click to reopen, then Escape dismisses
    fireEvent.click(trigger)
    expect(screen.getByRole('tooltip')).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).toBeNull()

    // Click to reopen, then outside pointerdown dismisses
    fireEvent.click(trigger)
    expect(screen.getByRole('tooltip')).toBeTruthy()
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('opens on hover after delay and stays open while pointer moves into the popover', () => {
    vi.useFakeTimers()
    try {
      render(<InfoTip subject="工具并行上限" content="调高加快并行步骤。" delayMs={200} />)
      const trigger = screen.getByRole('button', { name: '关于「工具并行上限」的说明' })

      fireEvent.pointerEnter(trigger, { pointerType: 'mouse' })
      expect(screen.queryByRole('tooltip')).toBeNull()
      act(() => { vi.advanceTimersByTime(200) })
      const tooltip = screen.getByRole('tooltip')
      expect(tooltip).toBeTruthy()

      // Moving from trigger to popover keeps it open
      fireEvent.pointerLeave(trigger)
      fireEvent.pointerEnter(tooltip)
      act(() => { vi.advanceTimersByTime(300) })
      expect(screen.getByRole('tooltip')).toBeTruthy()

      // Leaving popover closes after grace delay
      fireEvent.pointerLeave(tooltip)
      act(() => { vi.advanceTimersByTime(200) })
      expect(screen.queryByRole('tooltip')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('opens on keyboard focus and closes on blur', () => {
    render(<InfoTip subject="快捷键" content="按 Tab 采纳建议。" />)
    fireEvent.keyDown(document.body, { key: 'Tab' })
    const trigger = screen.getByRole('button', { name: '关于「快捷键」的说明' })
    fireEvent.focus(trigger)
    expect(screen.getByRole('tooltip').textContent).toContain('按 Tab 采纳建议。')
    fireEvent.blur(trigger)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('integrates with SettingsLayout primitives via info prop', () => {
    render(
      <>
        <SettingsPageHeader title="外观" info="自定义主题与壁纸。" />
        <SettingsGroup title="内置功能" info="按需开关内置模块。">
          <SettingsRow title="思考炫光" info="思考时在输入框周围显示边光。" />
          <SettingsFieldRow label="并行调用上限" info="设置单步内最多同时运行的工具调用数。">
            <input aria-label="并行调用上限" />
          </SettingsFieldRow>
        </SettingsGroup>
      </>,
    )
    expect(screen.getByRole('button', { name: '关于「外观」的说明' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '关于「内置功能」的说明' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '关于「思考炫光」的说明' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '关于「并行调用上限」的说明' })).toBeTruthy()
  })
})
