/**
 * Next-gen composer send/think beam contract:
 * - Unmounted at rest; 5-state interruptible lifecycle (entering -> active -> exiting -> unmounted)
 * - 4-layer pure GPU compositor architecture (.beamHalo + .beamInner + .beamStroke + comet head)
 * - Zero registered CSS custom properties and zero CSS filter pipelines
 * - Scoped optical backdrop on .card::before without milky dark-mode white inner glow
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const inputCss = readFileSync(fileURLToPath(new URL('../src/client/skeleton/InputBar.module.css', import.meta.url)), 'utf8')
const beamCss = readFileSync(fileURLToPath(new URL('../src/client/ComposerBeam.module.css', import.meta.url)), 'utf8')
const themeCss = readFileSync(new URL('../../ui-theme/src/styles/base.css', import.meta.url), 'utf8')

function declarations(source: string, selector: string): Map<string, string> | undefined {
  const withoutComments = source.replace(/\/\*[\s\S]*?\*\//g, ' ')
  const found = new Map<string, string>()
  for (const [, selectorList = '', body = ''] of withoutComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selectorList.split(',').map(value => value.trim()).includes(selector)) continue
    for (const part of body.split(';')) {
      const colon = part.indexOf(':')
      if (colon === -1) continue
      const value = part.slice(colon + 1).trim().replace(/\s+/g, ' ')
        .replace(/var\((--dsw-radius-[\w-]+)\)/g, (_, name: string) => {
          const token = new RegExp(`${name}:\\s*([^;]+);`).exec(themeCss)?.[1]
          if (token === undefined) throw new Error(`Missing radius token: ${name}`)
          return token
        })
      found.set(part.slice(0, colon).trim(), value)
    }
  }
  return found.size === 0 ? undefined : found
}

describe('ComposerBeam.module.css next-gen 4-layer compositor thinking beam', () => {
  it('lets the composer card and beam layers follow the active skin corner-shape smoothly', () => {
    expect(declarations(inputCss, '.card')?.has('corner-shape')).toBe(false)
    for (const selector of ['.beamLayer', '.beamHalo', '.beamInner', '.beamStroke']) {
      expect(declarations(beamCss, selector)?.has('corner-shape'), selector).toBe(false)
    }
  })

  it('keeps the beam pointer-inert underneath the card body with concentric inset geometry', () => {
    const layer = declarations(beamCss, '.beamLayer')
    expect(layer?.get('pointer-events')).toBe('none')
    expect(layer?.get('position')).toBe('absolute')
    expect(layer?.get('inset')).toBe('calc(-1 * var(--dsh-composer-beam-halo-outset, 10px))')
    expect(layer?.get('border-radius')).toBe('var(--dsh-composer-radius, 26px)')
    expect(layer?.get('z-index')).toBe('0')

    const halo = declarations(beamCss, '.beamHalo')
    expect(halo?.get('inset')).toBe('0')
    expect(halo?.get('overflow')).toBe('hidden')
    expect(halo?.get('border-radius')).toBe('calc(var(--dsh-composer-radius, 22px) + var(--dsh-composer-beam-halo-outset, 12px))')
    expect(halo?.get('-webkit-mask-composite')).toBe('source-over, source-over, source-over, source-over, source-over, source-over, source-over')
    expect(halo?.get('mask-composite')).toBe('add')
    const haloMask = halo?.get('mask') ?? ''
    expect(haloMask).toMatch(/radial-gradient\(\s*circle farthest-side/)
    expect(haloMask).toContain('max(0px, calc(100% - 2 *')
    expect(haloMask).toContain('rgba(255, 255, 255, 0.05)')
    expect(haloMask).toContain('rgba(255, 255, 255, 0.58)')

    const inner = declarations(beamCss, '.beamInner')
    expect(inner?.get('inset')).toBe('var(--dsh-composer-beam-halo-outset, 10px)')
    expect(inner?.get('border-radius')).toBe('var(--dsh-composer-radius, 22px)')
    expect(inner?.get('-webkit-mask-composite')).toBe('source-over, source-over, source-over, source-over, source-over, source-over, source-over')
    expect(inner?.get('mask-composite')).toBe('add')
    const innerMask = inner?.get('mask-image') ?? ''
    expect(innerMask).toContain('radial-gradient(ellipse 180px 32px at 74% 100%')
    expect(innerMask).toContain('transparent 20px')
    expect(innerMask).not.toContain('transparent 40px')

    const stroke = declarations(beamCss, '.beamStroke')
    expect(stroke?.get('inset')).toBe('var(--dsh-composer-beam-halo-outset, 10px)')
    expect(stroke?.get('border-radius')).toBe('var(--dsh-composer-radius, 22px)')
    expect(stroke?.get('mask-composite')).toBe('exclude')

    expect(declarations(inputCss, '.cardBody')?.get('position')).toBe('relative')
    expect(declarations(inputCss, '.cardBody')?.get('z-index')).toBe('1')
  })

  it('runs 100% on the compositor with zero @property or filter pipelines and supports bi/tri-phase hue relay + unified breathing', () => {
    expect(beamCss).not.toContain('@property')
    expect(beamCss).not.toContain('filter:')

    const rotor = declarations(beamCss, '.beamRotor')
    expect(rotor?.get('will-change')).toBe('transform')
    expect(rotor?.get('animation-name')).toBe('dsh-composer-beam-spin')
    expect(rotor?.get('animation-duration')).toBe('var(--dsh-composer-beam-period, 1.96s)')
    expect(rotor?.get('animation-timing-function')).toBe('var(--dsh-composer-beam-easing, linear)')

    expect(declarations(beamCss, ".cardBeam[data-beam-direction='counterclockwise'] .beamRotor")?.get('animation-direction'))
      .toBe('reverse')
    expect(declarations(beamCss, ".cardBeam[data-beam-direction='pingPong'] .beamRotor")?.get('animation-direction'))
      .toBe('alternate')

    // Lifecycle phases drive staggered enter/exit fades without halting rotation.
    expect(declarations(beamCss, ".beamLayer[data-beam-phase='active']")?.get('opacity')).toBe('1')
    expect(declarations(beamCss, ".beamLayer[data-beam-phase='exiting']")?.get('opacity')).toBe('0')

    // Unified breathing & night-factor envelope wraps stroke, inner cavity, and halo together.
    expect(declarations(beamCss, '.beamBreathingEnvelope')?.get('opacity')).toBe('var(--dsh-composer-beam-night-factor, 1)')
    expect(declarations(beamCss, ".cardBeam[data-beam-breathing='on'] .beamBreathingEnvelope")?.get('animation'))
      .toContain('dsh-composer-beam-breathe')

    // Bi-phase & tri-phase hue-cycle keyframes run purely on opacity.
    expect(declarations(beamCss, '.beamRotorAlt')?.get('animation-name')).toContain('dsh-composer-beam-hue-blend')
    expect(declarations(beamCss, '.beamRotorMid')?.get('animation-name')).toContain('dsh-composer-beam-hue-tri-mid')
    expect(declarations(beamCss, ".cardBeam[data-beam-hue-phases='3'] .beamRotorAlt")?.get('animation-name'))
      .toContain('dsh-composer-beam-hue-tri-pos')
    expect(declarations(beamCss, ".cardBeam[data-beam-hue-cycle='on'] .beamRotor")?.get('background'))
      .toContain('--dsh-composer-beam-neg-gradient')
    expect(declarations(beamCss, ".cardBeam[data-beam-hue-cycle='on'] .beamInnerRotor")?.get('background'))
      .toContain('--dsh-composer-beam-inner-neg-gradient')
    expect(declarations(beamCss, ".cardBeam[data-beam-hue-cycle='on'] .beamHaloRotor")?.get('background'))
      .toContain('--dsh-composer-beam-bloom-neg-gradient')
    expect(beamCss).toContain('rotate(360deg)')
    expect(beamCss).toContain('@keyframes dsh-composer-beam-hue-tri-mid')
    expect(beamCss).toContain('@keyframes dsh-composer-beam-hue-tri-pos')
  })

  it('removes the milky dark-mode white inner glow and routes composer backdrop through the optical material token', () => {
    const shadow = declarations(inputCss, '.card')?.get('box-shadow')
    expect(shadow).toBe('var(--dsh-composer-shadow, var(--dsw-elevation-stroke))')
    expect(shadow).not.toContain('rgba(255, 255, 255, 0.25)')
    expect(declarations(inputCss, '.card::before')?.get('backdrop-filter'))
      .toBe('var(--dsh-composer-backdrop-filter, none)')
  })

  it('uses a restrained floating elevation shadow on focus-within without loud accent border or glow rings', () => {
    const focusDecls = declarations(inputCss, '.card:not(.cardWorkspaceTrigger):focus-within')
    expect(focusDecls?.get('--dsh-composer-shadow')).toBe('var(--dsh-composer-focus-shadow, var(--dsw-elevation-prominent))')
    expect(focusDecls?.get('--dsh-composer-hover-shadow')).toBe('var(--dsh-composer-focus-shadow, var(--dsw-elevation-prominent))')
    expect(focusDecls?.get('--dsh-composer-shadow')).not.toContain('--dsw-alias-state-business-primary')
    expect(focusDecls?.has('transform')).toBe(false)
  })

  it('uses half-resolution diffused halo/inner rotor stages and pauses animations when dormant or hidden', () => {
    expect(declarations(beamCss, '.beamHaloRotor')?.get('width')).toBe('72.5%')
    expect(declarations(beamCss, '.beamHaloRotor')?.get('scale')).toBe('2')
    expect(declarations(beamCss, '.beamInnerRotor')?.get('width')).toBe('72.5%')
    expect(declarations(beamCss, '.beamInnerRotor')?.get('scale')).toBe('2')
    expect(beamCss).toContain(".beamLayer[data-beam-paused='true']")
    expect(beamCss).toContain('animation-play-state: paused !important;')
    expect(beamCss).toContain(':global(html[data-dshd-window-hidden]) .beamLayer')
    expect(beamCss).toContain(':global(html[data-dsh-low-power-gpu]) .beamLayer')
  })
})
