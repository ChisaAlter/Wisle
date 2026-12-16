// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { createElement } from 'react'
import { boostNeonColor, ComposerBeam, composerBeamNightFactor } from '../src/client/ComposerBeam.tsx'
import {
  parseComposerBeamConfiguration,
  serializeComposerBeamConfiguration,
} from '../src/client/settings/BeamSettingsModal.tsx'
import {
  COMPOSER_BEAM_PALETTE_COLORS,
  DEFAULT_COMPOSER_BEAM_STYLE,
  normalizeComposerBeamStyle,
} from '../src/submission-settings.ts'

const style = {
  ...DEFAULT_COMPOSER_BEAM_STYLE,
  direction: 'pingPong' as const,
  period: 60,
  trackWidth: 4,
  glowBlur: 0,
  palette: { kind: 'custom' as const, colors: ['#112233', '#aabbcc'] },
  night: { enabled: true, fromMinute: 1320, toMinute: 360, dim: 50 },
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('composer beam settings', () => {
  it('normalizes new ranges, enums, and custom colors while preserving the legacy defaults', () => {
    expect(normalizeComposerBeamStyle({
      ...style,
      direction: 'backwards',
      period: 999,
      trackWidth: -1,
      glowBlur: 99,
      palette: { kind: 'custom', colors: ['#112233', 'rgb(1, 2, 3)'] },
    })).toEqual({
      ...style,
      period: 60,
      direction: 'clockwise',
      trackWidth: 0.5,
      glowBlur: 12,
      palette: { kind: 'preset', id: 'legacy' },
    })
    expect(normalizeComposerBeamStyle({
      ...DEFAULT_COMPOSER_BEAM_STYLE,
      direction: 'pingPong',
      trackWidth: 0.5,
      glowBlur: 12,
      palette: { kind: 'custom', colors: ['#112233', '#AABBCC'] },
    })).toMatchObject({
      direction: 'pingPong',
      trackWidth: 0.5,
      glowBlur: 12,
      palette: { kind: 'custom', colors: ['#112233', '#aabbcc'] },
    })
  })

  it('applies night dimming to normal, cross-midnight, and all-day windows', () => {
    const crossMidnight = { ...style, night: { enabled: true, fromMinute: 1320, toMinute: 360, dim: 50 } }
    expect(composerBeamNightFactor(crossMidnight, new Date(2026, 0, 1, 23, 0))).toBe(0.5)
    expect(composerBeamNightFactor(crossMidnight, new Date(2026, 0, 1, 2, 0))).toBe(0.5)
    expect(composerBeamNightFactor(crossMidnight, new Date(2026, 0, 1, 12, 0))).toBe(1)

    const daytime = { ...style, night: { enabled: true, fromMinute: 540, toMinute: 1020, dim: 25 } }
    expect(composerBeamNightFactor(daytime, new Date(2026, 0, 1, 9, 0))).toBe(0.75)
    expect(composerBeamNightFactor(daytime, new Date(2026, 0, 1, 17, 0))).toBe(1)

    const allDay = { ...style, night: { enabled: true, fromMinute: 600, toMinute: 600, dim: 80 } }
    expect(composerBeamNightFactor(allDay, new Date(2026, 0, 1, 12, 0))).toBeCloseTo(0.2)
  })

  it('round-trips only the beam envelope and ignores unknown JSON fields', () => {
    const serialized = serializeComposerBeamConfiguration(style, { Calm: style })
    const parsed = parseComposerBeamConfiguration(serialized)
    expect(parsed.style).toEqual(style)
    expect(parsed.presets).toEqual({ Calm: style })

    const withUnknown = JSON.parse(serialized) as Record<string, unknown>
    withUnknown.unrelated = { shouldBeIgnored: true }
    withUnknown.style = { ...(withUnknown.style as object), unrelated: true }
    expect(parseComposerBeamConfiguration(JSON.stringify(withUnknown)).style).toEqual(style)
  })

  it('emits 4-layer optical gradients, OKLCH hue shifts, and bi-phase hue-cycle variables', () => {
    const { container } = render(createElement(ComposerBeam, { active: true, appearance: style }))
    const beam = container.querySelector('[data-composer-beam]') as HTMLElement
    expect(beam.dataset.beamDirection).toBe('pingPong')
    expect(beam.dataset.beamMode).toBe('legacy')
    expect(beam.dataset.beamBreathing).toBe('off')
    expect(beam.dataset.beamHueCycle).toBe('on')
    expect(beam.dataset.beamHuePhases).toBe('2')
    expect(beam.style.getPropertyValue('--dsh-composer-beam-track-width')).toBe('4px')
    expect(beam.style.getPropertyValue('--dsh-composer-beam-glow-blur')).toBe('0px')
    const boostedSecond = boostNeonColor('#aabbcc')
    const secondRgb = [
      Number.parseInt(boostedSecond.slice(1, 3), 16),
      Number.parseInt(boostedSecond.slice(3, 5), 16),
      Number.parseInt(boostedSecond.slice(5, 7), 16),
    ].join(', ')
    const strokeGradientValue = beam.style.getPropertyValue('--dsh-composer-beam-palette-gradient')
    expect(strokeGradientValue).toContain('transparent 0%, transparent 30%')
    expect(strokeGradientValue).toContain('transparent 96%, transparent 100%')
    expect(strokeGradientValue).toContain('rgba(255, 255, 255, 0.5) 64%')
    expect(strokeGradientValue).toContain(`rgba(${secondRgb}, 0.838) 50%`)

    const innerGradientValue = beam.style.getPropertyValue('--dsh-composer-beam-inner-gradient')
    expect(innerGradientValue).toContain('transparent 0%, transparent 12%')
    expect(innerGradientValue).toContain('transparent 94%, transparent 100%')
    expect(innerGradientValue).toContain(`rgba(${secondRgb}, 0.84) 50%`)

    const bloomGradient = beam.style.getPropertyValue('--dsh-composer-beam-bloom-gradient')
    expect(bloomGradient).toContain('transparent 0%, transparent 50%')
    expect(bloomGradient).toContain('transparent 86%, transparent 100%')
    expect(bloomGradient).toContain('rgba(255, 255, 255, 0.44) 70.5%')
    // Symmetric -range and +range gradients emitted for stroke, inner cavity, and halo layers.
    const negStroke = beam.style.getPropertyValue('--dsh-composer-beam-neg-gradient')
    const posStroke = beam.style.getPropertyValue('--dsh-composer-beam-alt-gradient')
    const negInner = beam.style.getPropertyValue('--dsh-composer-beam-inner-neg-gradient')
    const posInner = beam.style.getPropertyValue('--dsh-composer-beam-inner-alt-gradient')
    const negBloom = beam.style.getPropertyValue('--dsh-composer-beam-bloom-neg-gradient')
    const posBloom = beam.style.getPropertyValue('--dsh-composer-beam-bloom-alt-gradient')
    expect(negStroke).not.toBe('')
    expect(posStroke).not.toBe('')
    expect(negStroke).not.toBe(posStroke)
    expect(negInner).not.toBe('')
    expect(posInner).not.toBe('')
    expect(negInner).not.toBe(posInner)
    expect(negBloom).not.toBe('')
    expect(posBloom).not.toBe('')
    expect(negBloom).not.toBe(posBloom)

    // Non-zero global hue shifts actual palette stops in OKLCH space rather than rotating the conic start angle.
    const rotated = render(createElement(ComposerBeam, {
      active: true,
      appearance: { ...style, hue: 90, hueCycle: { enabled: false, range: 0, period: 12 } },
    }))
    const rotatedBeam = rotated.container.querySelector('[data-composer-beam]') as HTMLElement
    expect(rotatedBeam.style.getPropertyValue('--dsh-composer-beam-palette-gradient'))
      .not.toBe(beam.style.getPropertyValue('--dsh-composer-beam-palette-gradient'))
  })

  it('drops breathing floor to 0 under 100% night dimming and switches to tri-phase hue relay for range > 45deg', () => {
    const wideHue = {
      ...style,
      bloom: 60,
      glowBlur: 10,
      breathing: { enabled: true, amplitude: 0.5, period: 4 },
      hueCycle: { enabled: true, range: 90, period: 10 },
      night: { enabled: true, fromMinute: 0, toMinute: 0, dim: 100 },
    }
    const { container } = render(createElement(ComposerBeam, { active: true, appearance: wideHue }))
    const beam = container.querySelector('[data-composer-beam]') as HTMLElement
    expect(beam.style.getPropertyValue('--dsh-composer-beam-night-factor')).toBe('0')
    expect(beam.style.getPropertyValue('--dsh-composer-beam-breathe-low')).toBe('0')
    expect(beam.dataset.beamHuePhases).toBe('3')
    expect(beam.style.getPropertyValue('--dsh-composer-beam-mid-gradient')).not.toBe('')
    expect(beam.style.getPropertyValue('--dsh-composer-beam-inner-mid-gradient')).not.toBe('')
    expect(beam.style.getPropertyValue('--dsh-composer-beam-bloom-mid-gradient')).not.toBe('')

    // Envelope holds halo, inner reflection, and stroke; each layer carries 3 rotors (neg, mid, pos).
    const envelope = beam.firstElementChild as HTMLElement
    expect(envelope.children).toHaveLength(3)
    expect((envelope.children[0] as HTMLElement).children).toHaveLength(3)
    expect((envelope.children[1] as HTMLElement).children).toHaveLength(3)
    expect((envelope.children[2] as HTMLElement).children).toHaveLength(3)
  })

  it('keeps data-beam-hue-cycle off when hueCycle.range is 0 with single rotors per optical layer', () => {
    const zeroRangeLegacy = {
      ...DEFAULT_COMPOSER_BEAM_STYLE,
      palette: { kind: 'preset' as const, id: 'legacy' as const },
      bloom: 60,
      glowBlur: 10,
      hueCycle: { enabled: true, range: 0, period: 10 },
    }
    const { container } = render(createElement(ComposerBeam, { active: true, appearance: zeroRangeLegacy }))
    const beam = container.querySelector('[data-composer-beam]') as HTMLElement
    expect(beam.dataset.beamHueCycle).toBe('off')
    expect(beam.dataset.beamHuePhases).toBe('1')
    expect(beam.style.getPropertyValue('--dsh-composer-beam-neg-gradient')).toBe('')
    expect(beam.style.getPropertyValue('--dsh-composer-beam-bloom-neg-gradient')).toBe('')
    const envelope = beam.firstElementChild as HTMLElement
    expect(envelope.children).toHaveLength(3)
    expect((envelope.children[0] as HTMLElement).children).toHaveLength(1)
    expect((envelope.children[1] as HTMLElement).children).toHaveLength(1)
    expect((envelope.children[2] as HTMLElement).children).toHaveLength(1)
  })

  it('runs the 5-state interruptible lifecycle (unmounted -> entering -> active -> exiting -> unmounted)', () => {
    vi.useFakeTimers()
    const { container, rerender } = render(createElement(ComposerBeam, { active: false, appearance: DEFAULT_COMPOSER_BEAM_STYLE }))
    expect(container.querySelector('[data-composer-beam]')).toBeNull()

    rerender(createElement(ComposerBeam, { active: true, appearance: DEFAULT_COMPOSER_BEAM_STYLE }))
    const entering = container.querySelector('[data-composer-beam]') as HTMLElement
    expect(entering).not.toBeNull()
    expect(entering.dataset.beamPhase).toBe('entering')

    act(() => { vi.advanceTimersByTime(50) })
    expect(entering.dataset.beamPhase).toBe('active')

    // Deactivating transitions through exiting and unmounts only after the 420ms afterglow window.
    rerender(createElement(ComposerBeam, { active: false, appearance: DEFAULT_COMPOSER_BEAM_STYLE }))
    expect((container.querySelector('[data-composer-beam]') as HTMLElement).dataset.beamPhase).toBe('exiting')

    act(() => { vi.advanceTimersByTime(200) })
    expect(container.querySelector('[data-composer-beam]')).not.toBeNull()

    // Re-activating mid-exit interrupts teardown cleanly without unmounting.
    rerender(createElement(ComposerBeam, { active: true, appearance: DEFAULT_COMPOSER_BEAM_STYLE }))
    act(() => { vi.advanceTimersByTime(50) })
    expect((container.querySelector('[data-composer-beam]') as HTMLElement).dataset.beamPhase).toBe('active')

    // Full exit unmounts cleanly at 420ms.
    rerender(createElement(ComposerBeam, { active: false, appearance: DEFAULT_COMPOSER_BEAM_STYLE }))
    act(() => { vi.advanceTimersByTime(420) })
    expect(container.querySelector('[data-composer-beam]')).toBeNull()
  })

  it('rejects unsupported JSON envelopes and inputs larger than 64KiB', () => {
    expect(() => parseComposerBeamConfiguration(JSON.stringify({ core: 'other', version: 1 }))).toThrow()
    expect(() => parseComposerBeamConfiguration(JSON.stringify({ core: 'dsh-composer-beam', version: 2 }))).toThrow()
    expect(() => parseComposerBeamConfiguration('x'.repeat(65 * 1024))).toThrow()

    const invalidColor = JSON.parse(serializeComposerBeamConfiguration(style, {})) as {
      style: { palette: unknown }
    }
    invalidColor.style.palette = { kind: 'custom', colors: ['#112233', 'var(--bad)'] }
    expect(() => parseComposerBeamConfiguration(JSON.stringify(invalidColor))).toThrow()

    const invalidName = JSON.parse(serializeComposerBeamConfiguration(style, {})) as {
      presets: Record<string, unknown>
    }
    invalidName.presets = { ' bad ': style }
    expect(() => parseComposerBeamConfiguration(JSON.stringify(invalidName))).toThrow()

    const tooMany = JSON.parse(serializeComposerBeamConfiguration(style, {})) as {
      presets: Record<string, unknown>
    }
    tooMany.presets = Object.fromEntries(Array.from({ length: 6 }, (_unused, index) => [`p${index}`, style]))
    expect(() => parseComposerBeamConfiguration(JSON.stringify(tooMany))).toThrow()
  })

  it('pins the preview stage on an opaque surface at the top of the settings scroll region', () => {
    const modalCss = readFileSync(
      resolve(process.cwd(), 'packages/client/ui-conversation/src/client/settings/BeamSettingsModal.module.css'),
      'utf8',
    )
    const stage = modalCss.match(/\.previewStage\s*\{[^}]*\}/)?.[0] ?? ''
    expect(stage).toContain('position: sticky')
    expect(stage).toContain('top: 0')
    expect(stage).toContain('background: var(--dsh-modal-panel-bg, var(--dsw-alias-bg-layer-2))')
  })

  it('boosts neon palette stops in sRGB and renders single-arc windowed aurora gradients for legacy defaults', () => {
    expect(boostNeonColor('not-a-hex')).toBe('not-a-hex')
    const boostedLegacy = COMPOSER_BEAM_PALETTE_COLORS.legacy.map(color => boostNeonColor(color))
    expect(boostedLegacy).toEqual(['#ff3886', '#1ebaff', '#25ff54', '#08f9e2', '#8657ff', '#ff991c', '#ff36ff'])

    const { container } = render(createElement(ComposerBeam, {
      active: true,
      appearance: DEFAULT_COMPOSER_BEAM_STYLE,
    }))
    const beam = container.querySelector('[data-composer-beam]') as HTMLElement
    const stroke = beam.style.getPropertyValue('--dsh-composer-beam-palette-gradient')
    const inner = beam.style.getPropertyValue('--dsh-composer-beam-inner-gradient')
    const bloom = beam.style.getPropertyValue('--dsh-composer-beam-bloom-gradient')

    expect(stroke).toContain('transparent 0%, transparent 30%')
    expect(stroke).toContain('rgba(255, 153, 28, 1) 71.43%')
    expect(stroke).toContain('rgba(134, 87, 255, 1) 57.14%')
    expect(stroke).toContain('transparent 96%, transparent 100%')

    expect(inner).toContain('transparent 0%, transparent 12%')
    expect(inner).toContain('rgba(37, 255, 84, 0.271) 28.57%')
    expect(inner).toContain('rgba(255, 153, 28, 0.96) 71.43%')
    expect(inner).toContain('transparent 94%, transparent 100%')

    expect(bloom).toContain('rgba(255, 255, 255, 0.44) 70.5%')
    expect(bloom).toContain('transparent 0%, transparent 50%')
    expect(bloom).toContain('rgba(255, 153, 28, 0.976) 71.43%')
    expect(bloom).toContain('transparent 86%, transparent 100%')
  })

  it('keeps .beamHalo mounted and hue cycling active when dshDesktop.renderHints.lowPowerGpu is true', () => {
    vi.stubGlobal('dshDesktop', { renderHints: { lowPowerGpu: true } })
    const { container } = render(createElement(ComposerBeam, {
      active: true,
      appearance: DEFAULT_COMPOSER_BEAM_STYLE,
    }))
    const beam = container.querySelector('[data-composer-beam]') as HTMLElement
    expect(beam.dataset.beamHueCycle).toBe('on')
    const envelope = beam.firstElementChild as HTMLElement
    expect(envelope.children).toHaveLength(3)
    expect(container.querySelector('[class*="beamHalo"]')).not.toBeNull()
    expect(container.querySelector('[class*="beamInner"]')).not.toBeNull()
    expect(container.querySelector('[class*="beamStroke"]')).not.toBeNull()
    const outset = Number.parseFloat(beam.style.getPropertyValue('--dsh-composer-beam-halo-outset'))
    const feather = Number.parseFloat(beam.style.getPropertyValue('--dsh-composer-beam-halo-feather'))
    expect(outset).toBe(12)
    expect(feather).toBe(11.52)
    expect(feather).toBeLessThanOrEqual(outset)
    expect(beam.style.getPropertyValue('--dsh-composer-beam-inner-opacity')).toBe('0.48')
  })

  it('pauses beam animations and night interval when blurred/hidden and reacts to reduced-motion changes', async () => {
    vi.useFakeTimers()
    let focused = true
    vi.spyOn(document, 'hasFocus').mockImplementation(() => focused)
    let reducedMatches = false
    const listeners = new Set<() => void>()
    vi.stubGlobal('matchMedia', () => ({
      get matches() { return reducedMatches },
      addEventListener: (_type: string, cb: () => void) => { listeners.add(cb) },
      removeEventListener: (_type: string, cb: () => void) => { listeners.delete(cb) },
    }))

    const nightEnabled = {
      ...DEFAULT_COMPOSER_BEAM_STYLE,
      night: { enabled: true, fromMinute: 1320, toMinute: 360, dim: 50 },
    }
    const { container } = render(createElement(ComposerBeam, {
      active: true,
      appearance: nightEnabled,
    }))

    const beam = () => container.querySelector('[data-composer-beam]') as HTMLElement | null
    act(() => { vi.advanceTimersByTime(50) })
    expect(beam()?.dataset.beamPhase).toBe('active')
    expect(beam()?.dataset.beamPaused).toBeUndefined()
    expect(vi.getTimerCount()).toBe(1)

    // Window blur pauses animations and clears the 60s night-dim interval timer.
    focused = false
    act(() => { window.dispatchEvent(new Event('blur')) })
    expect(beam()?.dataset.beamPaused).toBe('true')
    expect(vi.getTimerCount()).toBe(0)

    // Focus restores active animation and restarts the night clock timer.
    focused = true
    act(() => { window.dispatchEvent(new Event('focus')) })
    expect(beam()?.dataset.beamPaused).toBeUndefined()
    expect(vi.getTimerCount()).toBe(1)

    // data-dshd-window-hidden sets dormant pause immediately via MutationObserver.
    await act(async () => {
      document.documentElement.setAttribute('data-dshd-window-hidden', '')
      await Promise.resolve()
    })
    expect(beam()?.dataset.beamPaused).toBe('true')
    expect(vi.getTimerCount()).toBe(0)

    await act(async () => {
      document.documentElement.removeAttribute('data-dshd-window-hidden')
      await Promise.resolve()
    })
    expect(beam()?.dataset.beamPaused).toBeUndefined()

    // Dynamic prefers-reduced-motion toggle unmounts the beam immediately.
    reducedMatches = true
    act(() => { listeners.forEach(cb => { cb() }) })
    expect(beam()).toBeNull()
  })
})
