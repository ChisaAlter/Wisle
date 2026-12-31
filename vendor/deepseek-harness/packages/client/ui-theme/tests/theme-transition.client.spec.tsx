// @vitest-environment jsdom
/** Smooth CSS palette transition driver (never root View Transitions), theme seat slot, and Appearance controls. */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import { stubConfigForm } from '@deepseek-ai/dsh-client-test-runtime'
import { ThemeRuntime, type ThemeSnapshot } from '../src/client/index.ts'
import { ColorSchemeTiles } from '../src/client/ColorSchemeTiles.tsx'
import { ThemeEclipseToggleSeat, type ThemeEclipseToggleSeatProps } from '../src/client/EclipseToggleSeat.tsx'
import type { ThemeKey } from '../src/client/locales.ts'
import { applyAppearanceDocumentExtras, disposeAppearanceDocumentExtras } from '../src/appearance-apply.ts'
import {
  THEME_TRANSITION_ATTR, THEME_TRANSITION_MS, resetThemeTransition, runThemeTransition,
} from '../src/theme-transition.ts'
import { DEFAULT_THEME_SETTINGS, type ThemeSettings } from '../src/theme-settings.ts'

const section = (overrides: Partial<ThemeSettings> = {}): ThemeSettings => ({
  ...DEFAULT_THEME_SETTINGS, customThemes: [], ...overrides,
})

const extrasFor = (colorScheme: 'light' | 'dark') => ({
  fontFamilySans: '', fontFamilyCode: '', fontSizeInterface: 14, fontSizeCode: 12,
  colorScheme,
})

function mockMatchMedia(reduced: boolean): void {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(prefers-reduced-motion: reduce)' ? reduced : false,
    media: query, addEventListener() {}, removeEventListener() {},
    addListener() {}, removeListener() {}, dispatchEvent: () => false,
  }))
}

beforeEach(() => {
  mockMatchMedia(false)
})

afterEach(() => {
  cleanup()
  resetThemeTransition()
  disposeAppearanceDocumentExtras()
  document.body.removeAttribute('data-ds-dark-theme')
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('runThemeTransition (CSS color crossfade, never root View Transitions)', () => {
  it('commits synchronously under the transition attribute and cleans it up after the fade window', () => {
    vi.useFakeTimers()
    const commit = vi.fn()
    runThemeTransition(commit)
    expect(commit).toHaveBeenCalledTimes(1)
    expect(document.documentElement.hasAttribute(THEME_TRANSITION_ATTR)).toBe(true)
    vi.advanceTimersByTime(THEME_TRANSITION_MS + 100)
    expect(document.documentElement.hasAttribute(THEME_TRANSITION_ATTR)).toBe(false)
  })

  it('never calls root startViewTransition even when the browser implements it', () => {
    const startViewTransition = vi.fn((update: () => void) => { update(); return { finished: Promise.resolve() } })
    Object.defineProperty(document, 'startViewTransition', { value: startViewTransition, configurable: true })
    try {
      const commit = vi.fn(() => { document.body.setAttribute('data-ds-dark-theme', '') })
      runThemeTransition(commit)
      expect(commit).toHaveBeenCalledTimes(1)
      expect(startViewTransition).not.toHaveBeenCalled()
      expect(document.body.hasAttribute('data-ds-dark-theme')).toBe(true)
      expect(document.documentElement.hasAttribute(THEME_TRANSITION_ATTR)).toBe(true)
    } finally {
      Reflect.deleteProperty(document, 'startViewTransition')
    }
  })

  it('handles nested commits reentrantly so inner cleanup timer owns the attribute lifecycle', () => {
    vi.useFakeTimers()
    const innerCommit = vi.fn()
    runThemeTransition(() => {
      runThemeTransition(innerCommit)
    })
    expect(innerCommit).toHaveBeenCalledTimes(1)
    expect(document.documentElement.hasAttribute(THEME_TRANSITION_ATTR)).toBe(true)
    vi.advanceTimersByTime(THEME_TRANSITION_MS + 100)
    expect(document.documentElement.hasAttribute(THEME_TRANSITION_ATTR)).toBe(false)
  })

  it('bypasses transition animation under prefers-reduced-motion and minimalMode with synchronous commits', () => {
    mockMatchMedia(true)
    const reducedCommit = vi.fn()
    runThemeTransition(reducedCommit)
    expect(reducedCommit).toHaveBeenCalledTimes(1)
    expect(document.documentElement.hasAttribute(THEME_TRANSITION_ATTR)).toBe(false)

    mockMatchMedia(false)
    const minimalCommit = vi.fn()
    runThemeTransition(minimalCommit, { minimalMode: true })
    expect(minimalCommit).toHaveBeenCalledTimes(1)
    expect(document.documentElement.hasAttribute(THEME_TRANSITION_ATTR)).toBe(false)
  })
})

describe('ThemeRuntime.setTheme smooth CSS transition', () => {
  it('keeps synchronous preference, event, persistence and crossfade attribute without View Transitions', () => {
    const startViewTransition = vi.fn()
    Object.defineProperty(document, 'startViewTransition', { value: startViewTransition, configurable: true })
    try {
      const ctx = new Context()
      const host = stubConfigForm<ThemeSettings>()
      host.publish({ status: 'ready', value: section({ preference: 'light' }), revision: 1, writable: true })
      const theme = new ThemeRuntime(ctx, host.scope)
      const events: string[] = []
      ctx.on('theme/change', (snap: { preference: string }) => { events.push(snap.preference) })

      theme.setTheme('dark')
      expect(theme.getTheme().preference).toBe('dark')
      expect(events).toEqual(['dark'])
      expect(startViewTransition).not.toHaveBeenCalled()
      expect(document.documentElement.hasAttribute(THEME_TRANSITION_ATTR)).toBe(true)
      void ctx.fiber.dispose()
    } finally {
      Reflect.deleteProperty(document, 'startViewTransition')
    }
  })

  it('rapid light -> dark -> light intents settle on the latest preference immediately', () => {
    const ctx = new Context()
    const host = stubConfigForm<ThemeSettings>()
    host.publish({ status: 'ready', value: section({ preference: 'light' }), revision: 1, writable: true })
    const theme = new ThemeRuntime(ctx, host.scope)

    theme.setTheme('dark')
    theme.setTheme('light')
    expect(theme.getTheme().preference).toBe('light')
    theme.setTheme('dark')
    expect(theme.getTheme().preference).toBe('dark')
    expect(document.documentElement.hasAttribute(THEME_TRANSITION_ATTR)).toBe(true)
    void ctx.fiber.dispose()
  })

  it('cannot commit or write a theme preference after runtime disposal', async () => {
    const ctx = new Context()
    const host = stubConfigForm<ThemeSettings>()
    host.publish({ status: 'ready', value: section({ preference: 'light' }), revision: 1, writable: true })
    const theme = new ThemeRuntime(ctx, host.scope)
    let publishes = 0
    ctx.on('theme/change', () => { publishes += 1 })

    await ctx.fiber.dispose()
    const afterDisposePublishes = publishes
    theme.setTheme('dark')
    expect(theme.getTheme().preference).toBe('light')
    expect(publishes).toBe(afterDisposePublishes)
    expect(document.documentElement.hasAttribute(THEME_TRANSITION_ATTR)).toBe(false)
  })

  it('commits palette via CSS transition without mounting root View Transition or leaving star canvas', () => {
    const startViewTransition = vi.fn()
    Object.defineProperty(document, 'startViewTransition', { value: startViewTransition, configurable: true })
    try {
      const ctx = new Context()
      const host = stubConfigForm<ThemeSettings>()
      host.publish({ status: 'ready', value: section({ preference: 'light' }), revision: 1, writable: true })
      const theme = new ThemeRuntime(ctx, host.scope)
      applyAppearanceDocumentExtras(extrasFor('light'))
      ctx.on('theme/change', (snap: { active: { colorScheme: 'light' | 'dark' } }) => {
        if (snap.active.colorScheme === 'dark') document.body.setAttribute('data-ds-dark-theme', '')
        else document.body.removeAttribute('data-ds-dark-theme')
      })

      theme.setTheme('dark')
      applyAppearanceDocumentExtras(extrasFor('dark'))
      expect(startViewTransition).not.toHaveBeenCalled()
      expect(document.body.hasAttribute('data-ds-dark-theme')).toBe(true)
      expect(document.documentElement.hasAttribute(THEME_TRANSITION_ATTR)).toBe(true)
      expect(document.getElementById('dsh-eclipse-fx')).toBeNull()
      expect(document.querySelector('[data-dsh-eclipse-fx]')).toBeNull()
      void ctx.fiber.dispose()
    } finally {
      Reflect.deleteProperty(document, 'startViewTransition')
    }
  })
})

describe('theme transition styles and controls', () => {
  it('ships 340ms CSS palette crossfade without root View Transition or flip-burst rules', () => {
    const base = readFileSync(resolve(import.meta.dirname, '../src/styles/base.css'), 'utf8')
    expect(base).not.toContain('::view-transition-new(root)')
    expect(base).not.toContain('dsh-theme-crossfade')
    expect(base).toContain('data-dsh-theme-transition')
    expect(base).toContain('transition-duration: 340ms')
    expect(base).toContain('cubic-bezier(0.42, 0, 0.58, 1)')
    expect(base).not.toContain('data-dsh-theme-flipping')

    const sectionCss = readFileSync(resolve(import.meta.dirname, '../src/client/AppearanceSection.module.css'), 'utf8')
    const themeCubeRule = sectionCss.match(/\.themeCube,\s*\.materialTile\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(themeCubeRule).toContain('transition: border-color var(--ds-transition-duration-fast)')
  })

  it('ColorSchemeTiles renders the three settings tiles and emits writes', () => {
    const setTheme = vi.fn()
    const t = (key: ThemeKey): string => key
    render(<ColorSchemeTiles preference="dark" t={t} setTheme={setTheme} />)
    const buttons = screen.getAllByRole('button')
    expect(buttons.map(b => b.textContent)).toEqual(['appearance.light', 'appearance.dark', 'appearance.system'])
    fireEvent.click(buttons[0]!)
    expect(setTheme).toHaveBeenCalledWith('light')
  })

  it('ThemeEclipseToggleSeat renders the shared planet switch from theme snapshot and routes setTheme', () => {
    const ctx = new Context()
    const host = stubConfigForm<ThemeSettings>()
    host.publish({ status: 'ready', value: section({ preference: 'light' }), revision: 1, writable: true })
    const theme = new ThemeRuntime(ctx, host.scope)
    const baseSnap = theme.getTheme()
    const lightSnap: ThemeSnapshot = {
      ...baseSnap, minimalMode: true, preference: 'light', active: { ...baseSnap.active, colorScheme: 'light' },
    }
    const darkSnap: ThemeSnapshot = {
      ...baseSnap, minimalMode: true, preference: 'dark', active: { ...baseSnap.active, colorScheme: 'dark' },
    }
    void ctx.fiber.dispose()

    const setTheme = vi.fn()
    const makeUseTheme = (snap: ThemeSnapshot): ThemeEclipseToggleSeatProps['useTheme'] =>
      <S,>(selector: (s: ThemeSnapshot) => S): S => selector(snap)
    // Rendered through React directly here, only these three props are consumed; the
    // slot renderer supplies GlobalStandardProps at runtime in production.
    const props = {
      useTheme: makeUseTheme(lightSnap),
      setTheme,
      t: ((key: ThemeKey) => (key === 'appearance.eclipseToggle' ? '明暗切换' : key)) as ThemeEclipseToggleSeatProps['t'],
    } as ThemeEclipseToggleSeatProps
    const view = render(<ThemeEclipseToggleSeat {...props} />)
    const toggle = screen.getByRole('switch', { name: '明暗切换' })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(toggle.querySelector('canvas')).not.toBeNull()

    fireEvent.click(toggle)
    expect(setTheme).toHaveBeenCalledWith('dark')
    expect(document.getElementById('dsh-eclipse-fx')).toBeNull()

    view.rerender(<ThemeEclipseToggleSeat {...props} useTheme={makeUseTheme(darkSnap)} />)
    expect(toggle.getAttribute('aria-checked')).toBe('true')
  })
})
