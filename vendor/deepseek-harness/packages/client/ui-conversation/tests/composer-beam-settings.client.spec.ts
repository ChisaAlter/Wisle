// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { createElement } from 'react'
import { ComposerBeam, composerBeamNightFactor } from '../src/client/ComposerBeam.tsx'
import {
  parseComposerBeamConfiguration,
  serializeComposerBeamConfiguration,
} from '../src/client/settings/BeamSettingsModal.tsx'
import {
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
    expect(beam.style.getPropertyValue('--dsh-composer-beam-palette-gradient')).toContain('#112233')
    expect(beam.style.getPropertyValue('--dsh-composer-beam-inner-gradient')).toContain('#112233')
    const bloomGradient = beam.style.getPropertyValue('--dsh-composer-beam-bloom-gradient')
    expect(bloomGradient).toContain('#aabbcc')
    expect(bloomGradient).toContain('rgba(255, 255, 255, 0.72) 71.5%')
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
    expect(stage).toContain('background: var(--dsw-alias-bg-layer-2)')
  })
})
