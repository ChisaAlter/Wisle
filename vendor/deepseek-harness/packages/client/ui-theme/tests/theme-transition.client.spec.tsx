// @vitest-environment jsdom
/** Smooth theme cross-fade driver, no-starfield appearance extras, and clean scheme switch. */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import { stubConfigForm } from '@deepseek-ai/dsh-client-test-runtime'
import { ThemeRuntime } from '../src/client/index.ts'
import { EclipseToggle } from '../src/client/EclipseToggle.tsx'
import { ColorSchemeTiles } from '../src/client/ColorSchemeTiles.tsx'
import type { ThemeKey } from '../src/client/locales.ts'
import { applyAppearanceDocumentExtras, disposeAppearanceDocumentExtras } from '../src/appearance-apply.ts'
import {
  THEME_TRANSITION_ATTR, resetThemeTransition, runThemeTransition,
} from '../src/theme-transition.ts'
import { DEFAULT_THEME_SETTINGS, type ThemeSettings } from '../src/theme-settings.ts'

const section = (overrides: Partial<ThemeSettings> = {}): ThemeSettings => ({
  ...DEFAULT_THEME_SETTINGS, customThemes: [], ...overrides,
})

const extrasFor = (colorScheme: 'light' | 'dark') => ({
  fontFamilySans: '', fontFamilyCode: '', fontSizeInterface: 14, fontSizeCode: 12,
  colorScheme,
})

afterEach(() => {
  cleanup()
  resetThemeTransition()
  disposeAppearanceDocumentExtras()
  document.body.removeAttribute('data-ds-dark-theme')
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('runThemeTransition', () => {
  it('commits synchronously and runs a temporary CSS color transition when View Transitions are unavailable', () => {
    vi.useFakeTimers()
    expect('startViewTransition' in document).toBe(false)
    const commit = vi.fn()
    runThemeTransition(commit)
    expect(commit).toHaveBeenCalledTimes(1)
    expect(document.documentElement.hasAttribute(THEME_TRANSITION_ATTR)).toBe(true)
    vi.advanceTimersByTime(350)
    expect(document.documentElement.hasAttribute(THEME_TRANSITION_ATTR)).toBe(false)
  })

  it('runs the commit inside startViewTransition without setting the fallback attribute', () => {
    const order: string[] = []
    const vt = { finished: Promise.resolve(), skipTransition: vi.fn() }
    const startViewTransition = vi.fn((update: () => void) => {
      order.push('start')
      update()
      order.push('after-update')
      return vt
    })
    Object.defineProperty(document, 'startViewTransition', { value: startViewTransition, configurable: true })
    try {
      runThemeTransition(() => { order.push('commit') })
      expect(order).toEqual(['start', 'commit', 'after-update'])
      expect(document.documentElement.hasAttribute(THEME_TRANSITION_ATTR)).toBe(false)
    } finally {
      Reflect.deleteProperty(document, 'startViewTransition')
    }
  })

  it('bypasses animation under prefers-reduced-motion and minimal mode while keeping sync commits', () => {
    const startViewTransition = vi.fn()
    Object.defineProperty(document, 'startViewTransition', { value: startViewTransition, configurable: true })
    const reducedMatchMedia = vi.fn((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query, addEventListener() {}, removeEventListener() {},
    }))
    try {
      vi.stubGlobal('matchMedia', reducedMatchMedia)
      const reducedCommit = vi.fn()
      runThemeTransition(reducedCommit)
      expect(reducedCommit).toHaveBeenCalledTimes(1)
      expect(startViewTransition).not.toHaveBeenCalled()
      expect(document.documentElement.hasAttribute(THEME_TRANSITION_ATTR)).toBe(false)

      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: false, media: query, addEventListener() {}, removeEventListener() {},
      }))
      const minimalCommit = vi.fn()
      runThemeTransition(minimalCommit, { minimalMode: true })
      expect(minimalCommit).toHaveBeenCalledTimes(1)
      expect(startViewTransition).not.toHaveBeenCalled()
      expect(document.documentElement.hasAttribute(THEME_TRANSITION_ATTR)).toBe(false)
    } finally {
      Reflect.deleteProperty(document, 'startViewTransition')
    }
  })

  it('still commits once if startViewTransition throws synchronously', () => {
    Object.defineProperty(document, 'startViewTransition', {
      value: () => { throw new Error('document not active') }, configurable: true,
    })
    try {
      const commit = vi.fn()
      runThemeTransition(commit)
      expect(commit).toHaveBeenCalledTimes(1)
    } finally {
      Reflect.deleteProperty(document, 'startViewTransition')
    }
  })
})

describe('ThemeRuntime.setTheme smooth transition', () => {
  it('keeps synchronous preference, event, and persistence semantics in non-View-Transition environments', () => {
    const ctx = new Context()
    const host = stubConfigForm<ThemeSettings>()
    host.publish({ status: 'ready', value: section({ preference: 'light' }), revision: 1, writable: true })
    const theme = new ThemeRuntime(ctx, host.scope)
    const events: string[] = []
    ctx.on('theme/change', (snap: { preference: string }) => { events.push(snap.preference) })

    theme.setTheme('dark')
    expect(theme.getTheme().preference).toBe('dark')
    expect(events).toEqual(['dark'])
  })

  it('never drops the latest intent or lets superseded callbacks win when update callbacks are deferred', () => {
    const callbacks: (() => void)[] = []
    const skipTransition = vi.fn()
    Object.defineProperty(document, 'startViewTransition', {
      configurable: true,
      value: (cb: () => void) => {
        callbacks.push(cb)
        return { updateCallbackDone: new Promise(() => {}), finished: new Promise(() => {}), skipTransition }
      },
    })
    try {
      const ctx = new Context()
      const host = stubConfigForm<ThemeSettings>()
      host.publish({ status: 'ready', value: section({ preference: 'light' }), revision: 1, writable: true })
      const theme = new ThemeRuntime(ctx, host.scope)

      theme.setTheme('dark')
      expect(callbacks.length).toBe(1)
      theme.setTheme('light')
      expect(callbacks.length).toBe(2)

      callbacks[0]?.()
      expect(theme.getTheme().preference).toBe('light')
      callbacks[1]?.()
      expect(theme.getTheme().preference).toBe('light')

      theme.setTheme('dark')
      expect(callbacks.length).toBe(3)
      callbacks[2]?.()
      expect(theme.getTheme().preference).toBe('dark')
      void ctx.fiber.dispose()
    } finally {
      Reflect.deleteProperty(document, 'startViewTransition')
    }
  })

  it('cannot commit or write a pending theme preference after runtime disposal', async () => {
    const callbacks: (() => void)[] = []
    Object.defineProperty(document, 'startViewTransition', {
      configurable: true,
      value: (cb: () => void) => {
        callbacks.push(cb)
        return { updateCallbackDone: new Promise(() => {}), finished: new Promise(() => {}), skipTransition: vi.fn() }
      },
    })
    try {
      const ctx = new Context()
      const host = stubConfigForm<ThemeSettings>()
      host.publish({ status: 'ready', value: section({ preference: 'light' }), revision: 1, writable: true })
      const theme = new ThemeRuntime(ctx, host.scope)
      let publishes = 0
      ctx.on('theme/change', () => { publishes += 1 })

      theme.setTheme('dark')
      expect(callbacks.length).toBe(1)
      await ctx.fiber.dispose()
      const afterDisposePublishes = publishes
      callbacks[0]?.()
      await Promise.resolve()
      expect(theme.getTheme().preference).toBe('light')
      expect(publishes).toBe(afterDisposePublishes)
    } finally {
      Reflect.deleteProperty(document, 'startViewTransition')
    }
  })

  it('submits the theme write inside startViewTransition and never mounts an eclipse or starfield canvas', () => {
    const ctx = new Context()
    const host = stubConfigForm<ThemeSettings>()
    host.publish({ status: 'ready', value: section({ preference: 'light' }), revision: 1, writable: true })
    const theme = new ThemeRuntime(ctx, host.scope)
    applyAppearanceDocumentExtras(extrasFor('light'))
    const appliedSchemes: string[] = []
    document.body.setAttribute('data-ds-dark-theme', '')
    document.body.removeAttribute('data-ds-dark-theme')

    const startViewTransition = vi.fn((update: () => void) => {
      update()
      applyAppearanceDocumentExtras(extrasFor(theme.getTheme().active.colorScheme))
      appliedSchemes.push(document.body.hasAttribute('data-ds-dark-theme') ? 'dark' : 'light')
      return { finished: Promise.resolve() }
    })
    Object.defineProperty(document, 'startViewTransition', { value: startViewTransition, configurable: true })
    try {
      ctx.on('theme/change', (snap: { active: { colorScheme: 'light' | 'dark' } }) => {
        if (snap.active.colorScheme === 'dark') document.body.setAttribute('data-ds-dark-theme', '')
        else document.body.removeAttribute('data-ds-dark-theme')
      })
      theme.setTheme('dark')
      expect(startViewTransition).toHaveBeenCalledTimes(1)
      expect(appliedSchemes).toEqual(['dark'])
      expect(theme.getTheme().preference).toBe('dark')
      applyAppearanceDocumentExtras(extrasFor('dark'))
      expect(document.getElementById('dsh-eclipse-fx')).toBeNull()
      expect(document.querySelector('[data-dsh-eclipse-fx]')).toBeNull()
    } finally {
      Reflect.deleteProperty(document, 'startViewTransition')
    }
  })
})

describe('theme transition styles and controls', () => {
  it('ships a 300ms cross-fade and 240ms CSS fallback without starfield or flip-burst rules', () => {
    const base = readFileSync(resolve(import.meta.dirname, '../src/styles/base.css'), 'utf8')
    expect(base).toContain('::view-transition-new(root)')
    expect(base).toContain('dsh-theme-crossfade 300ms')
    expect(base).toContain('data-dsh-theme-transition')
    expect(base).toContain('transition-duration: 240ms')
    expect(base).not.toContain('dsh-eclipse-fx')
    expect(base).not.toContain('data-dsh-theme-flipping')

    const sectionCss = readFileSync(resolve(import.meta.dirname, '../src/client/AppearanceSection.module.css'), 'utf8')
    const themeCubeRule = sectionCss.match(/\.themeCube,\s*\.materialTile\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(themeCubeRule).toContain('transition: border-color var(--ds-transition-duration, 220ms)')
  })

  it('ColorSchemeTiles defaults to three settings tiles and honors a two-tile modes subset', () => {
    const t = (key: ThemeKey): string => key
    const { rerender } = render(<ColorSchemeTiles preference="dark" t={t} setTheme={() => {}} />)
    expect(screen.getAllByRole('button').map(b => b.textContent)).toEqual(['appearance.light', 'appearance.dark', 'appearance.system'])
    rerender(<ColorSchemeTiles preference="light" t={t} setTheme={() => {}} modes={['light', 'dark']} />)
    const buttons = screen.getAllByRole('button')
    expect(buttons.map(b => b.textContent)).toEqual(['appearance.light', 'appearance.dark'])
    expect(buttons[0]?.getAttribute('aria-pressed')).toBe('true')
  })

  it('renders a clean CSS switch that emits the next scheme without canvas effects', () => {
    const onToggle = vi.fn()
    const t = (key: ThemeKey): string => key
    const { container } = render(<EclipseToggle resolvedMode="light" t={t} onToggle={onToggle} />)
    const sw = screen.getByRole('switch')
    expect(sw.getAttribute('aria-checked')).toBe('false')
    expect(container.querySelector('canvas')).toBeNull()
    fireEvent.click(sw)
    expect(onToggle).toHaveBeenCalledWith('dark')

    render(<EclipseToggle resolvedMode="dark" t={t} onToggle={onToggle} />)
    for (const button of screen.getAllByRole('switch')) {
      if (button.getAttribute('aria-checked') === 'true') fireEvent.click(button)
    }
    expect(onToggle).toHaveBeenLastCalledWith('light')
  })
})
