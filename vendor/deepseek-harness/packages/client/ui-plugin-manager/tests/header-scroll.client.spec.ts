// @vitest-environment jsdom
/** Zero-reflow sticky and compact header tracking via two-sentinel IntersectionObserver + passive scroll fallback. */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createPluginHeaderRef } from '../src/client/header-scroll.ts'

const pageCss = readFileSync(resolve(import.meta.dirname, '../src/client/PluginManagerPage.module.css'), 'utf8')

function harness() {
  const releases: (() => void)[] = []
  onTestFinished(() => {
    for (const release of releases.reverse()) release()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  const intersections: ControlledIntersection[] = []
  const resizes: ControlledResize[] = []

  class ControlledIntersection implements IntersectionObserver {
    readonly root: Element | Document | null
    readonly rootMargin = '0px'
    readonly scrollMargin = '0px'
    readonly thresholds = [0]
    observe = vi.fn<(target: Element) => void>()
    unobserve = vi.fn<(target: Element) => void>()
    disconnect = vi.fn<() => void>()
    takeRecords(): IntersectionObserverEntry[] { return [] }
    constructor(
      private readonly callback: IntersectionObserverCallback,
      options?: IntersectionObserverInit,
    ) {
      this.root = options?.root ?? null
      intersections.push(this)
    }
    deliver(target: Element, isIntersecting: boolean): void {
      this.callback([{ target, isIntersecting } as IntersectionObserverEntry], this)
    }
  }

  class ControlledResize implements ResizeObserver {
    observe = vi.fn<(target: Element, options?: ResizeObserverOptions) => void>()
    unobserve = vi.fn<(target: Element) => void>()
    disconnect = vi.fn<() => void>()
    constructor(private readonly callback: ResizeObserverCallback) { resizes.push(this) }
    deliver(): void { this.callback([], this) }
  }

  vi.stubGlobal('IntersectionObserver', ControlledIntersection)
  vi.stubGlobal('ResizeObserver', ControlledResize)
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 0 })
  vi.stubGlobal('cancelAnimationFrame', vi.fn())

  function fixture(height = 96, ref = createPluginHeaderRef()) {
    const body = document.createElement('div')
    const bar = document.createElement('div')
    const header = document.createElement('header')
    const part = document.createElement('div')
    part.dataset.pluginHeaderPart = 'toolbar'
    header.append(part)
    bar.append(header)
    const content = document.createElement('div')
    content.textContent = 'Plugin cards'
    body.append(bar, content)
    document.body.append(body)
    releases.push(() => { ref(null); body.remove() })

    let currentHeight = height
    Object.defineProperty(bar, 'offsetHeight', { configurable: true, get: () => currentHeight })
    const cloneSpy = vi.spyOn(bar, 'cloneNode')
    const rectSpy = vi.spyOn(bar, 'getBoundingClientRect')

    function scroll(top: number): void {
      body.scrollTop = top
      body.dispatchEvent(new Event('scroll'))
    }

    return {
      body, bar, header, part, content, ref, cloneSpy, rectSpy,
      setHeight: (next: number) => { currentHeight = next },
      scroll,
      attach: () => { ref(bar) },
    }
  }

  return { intersections, resizes, fixture }
}

describe('plugin header zero-reflow sticky observer', () => {
  it('separates scrolled and compact states via two sentinels without cloneNode or inline width writes', () => {
    const h = harness(), f = h.fixture(96)
    f.attach()
    expect(f.cloneSpy).not.toHaveBeenCalled()
    expect(f.rectSpy).not.toHaveBeenCalled()
    expect(f.body.style.getPropertyValue('--plugin-header-scroll-padding')).toBe('104px')
    expect(f.bar.hasAttribute('data-scrolled')).toBe(false)
    expect(f.bar.hasAttribute('data-compact')).toBe(false)

    const scrolledSentinel = f.body.querySelector('[data-plugin-scroll-sentinel="scrolled"]')!
    const compactSentinel = f.body.querySelector('[data-plugin-scroll-sentinel="compact"]')!
    expect(scrolledSentinel).not.toBeNull()
    expect(compactSentinel).not.toBeNull()
    expect(h.intersections[0]!.root).toBe(f.body)
    expect(h.intersections[0]!.observe).toHaveBeenCalledWith(scrolledSentinel)
    expect(h.intersections[0]!.observe).toHaveBeenCalledWith(compactSentinel)

    // Shallow scroll sets data-scrolled without prematurely collapsing into compact.
    h.intersections[0]!.deliver(scrolledSentinel, false)
    expect(f.bar.hasAttribute('data-scrolled')).toBe(true)
    expect(f.bar.hasAttribute('data-compact')).toBe(false)

    // Deep scroll past compact sentinel enters compact mode with zero inline reflow writes.
    h.intersections[0]!.deliver(compactSentinel, false)
    expect(f.bar.hasAttribute('data-scrolled')).toBe(true)
    expect(f.bar.hasAttribute('data-compact')).toBe(true)
    expect(f.part.style.width).toBe('')
    expect(f.part.style.translate).toBe('')
    expect(f.bar.style.getPropertyValue('--plugin-header-paint-height')).toBe('')

    // Re-entering compact sentinel alone keeps hysteresis steady (no bounce).
    h.intersections[0]!.deliver(compactSentinel, true)
    expect(f.bar.hasAttribute('data-compact')).toBe(true)

    // Returning to top clears both scrolled and compact.
    h.intersections[0]!.deliver(scrolledSentinel, true)
    expect(f.bar.hasAttribute('data-scrolled')).toBe(false)
    expect(f.bar.hasAttribute('data-compact')).toBe(false)
    expect(f.cloneSpy).not.toHaveBeenCalled()
  })

  it('updates scroll padding on ResizeObserver without cloning or reflowing parts', () => {
    const h = harness(), f = h.fixture(96)
    f.attach()
    expect(f.body.style.getPropertyValue('--plugin-header-scroll-padding')).toBe('104px')
    f.setHeight(58)
    h.resizes[0]!.deliver()
    expect(f.body.style.getPropertyValue('--plugin-header-scroll-padding')).toBe('66px')
    expect(f.cloneSpy).not.toHaveBeenCalled()
  })

  it('tracks passive scrollTop hysteresis cleanly and cleans up sentinels and observers on detach', () => {
    const h = harness(), f = h.fixture(80)
    f.attach()
    const scrolledSentinel = f.body.querySelector('[data-plugin-scroll-sentinel="scrolled"]')!
    f.scroll(24)
    expect(f.bar.hasAttribute('data-scrolled')).toBe(true)
    expect(f.bar.hasAttribute('data-compact')).toBe(false)

    f.scroll(64)
    expect(f.bar.hasAttribute('data-scrolled')).toBe(true)
    expect(f.bar.hasAttribute('data-compact')).toBe(true)

    // Hysteresis keeps compact until scrolled back near top.
    f.scroll(20)
    expect(f.bar.hasAttribute('data-compact')).toBe(true)

    f.scroll(0)
    expect(f.bar.hasAttribute('data-scrolled')).toBe(false)
    expect(f.bar.hasAttribute('data-compact')).toBe(false)

    f.ref(null)
    expect(h.intersections[0]!.disconnect).toHaveBeenCalledTimes(1)
    expect(h.resizes[0]!.disconnect).toHaveBeenCalledTimes(1)
    expect(f.body.querySelector('[data-plugin-scroll-sentinel]')).toBeNull()
    expect(f.body.style.getPropertyValue('--plugin-header-scroll-padding')).toBe('')

    // Late observer deliveries after detachment are ignored.
    h.intersections[0]!.deliver(scrolledSentinel, false)
    f.scroll(100)
    expect(f.bar.hasAttribute('data-scrolled')).toBe(false)
    expect(f.bar.hasAttribute('data-compact')).toBe(false)
  })

  it('keeps two mounted refs independent and safely rebinds a single ref', () => {
    const h = harness(), ref = createPluginHeaderRef()
    const first = h.fixture(80, ref), second = h.fixture(100, ref)
    first.attach()
    const firstCompact = first.body.querySelector('[data-plugin-scroll-sentinel="compact"]')!
    h.intersections[0]!.deliver(firstCompact, false)
    expect(first.bar.hasAttribute('data-scrolled')).toBe(true)
    expect(first.bar.hasAttribute('data-compact')).toBe(true)

    second.attach()
    expect(first.bar.hasAttribute('data-scrolled')).toBe(false)
    expect(first.bar.hasAttribute('data-compact')).toBe(false)
    expect(first.body.querySelector('[data-plugin-scroll-sentinel]')).toBeNull()
    expect(second.body.style.getPropertyValue('--plugin-header-scroll-padding')).toBe('108px')

    const secondCompact = second.body.querySelector('[data-plugin-scroll-sentinel="compact"]')!
    h.intersections[0]!.deliver(firstCompact, false)
    expect(first.bar.hasAttribute('data-scrolled')).toBe(false)
    h.intersections[1]!.deliver(secondCompact, false)
    expect(second.bar.hasAttribute('data-scrolled')).toBe(true)
    expect(second.bar.hasAttribute('data-compact')).toBe(true)
  })

  it('defines transparent resting bar and pure-CSS compact layout rules in PluginManagerPage.module.css', () => {
    expect(pageCss).toMatch(/\.pageBody > \.pageBar\s*\{[^}]*background:\s*transparent;/s)
    expect(pageCss).toMatch(/\.pageBody > \.pageBar\[data-scrolled\]\s*\{[^}]*background:\s*var\(--dsh-panel-bg/s)
    expect(pageCss).toMatch(/\.pageBar\[data-compact\] \.pageIntro\s*\{\s*display:\s*none;\s*\}/s)
    expect(pageCss).toMatch(/\.pageBarWithTabs\[data-compact\] \.pageHeading\s*\{[^}]*position:\s*absolute;/s)
    expect(pageCss).toMatch(/\.pageBarWithTabs\[data-compact\] \.pageTabs\s*\{[^}]*order:\s*1;/s)
  })
})
