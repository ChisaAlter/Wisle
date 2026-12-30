/**
 * Composer send/think beam hit-testing contract: the unfiltered wrapper is
 * pointer-inert and the card body stacks above it.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const inputCss = readFileSync(fileURLToPath(new URL('../src/client/skeleton/InputBar.module.css', import.meta.url)), 'utf8')
const beamCss = readFileSync(fileURLToPath(new URL('../src/client/ComposerBeam.module.css', import.meta.url)), 'utf8')
const elevationCss = readFileSync(new URL('../../ui-theme/src/styles/gradient-shadow-text.css', import.meta.url), 'utf8')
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

describe('ComposerBeam.module.css thinking beam hit testing', () => {
  it('keeps the resting rim and every beam layer on matching circular corners', () => {
    expect(declarations(inputCss, '.card')?.get('corner-shape')).toBe('round')
    expect(declarations(inputCss, '.card')?.get('border-radius')).toBe('20px')
    expect(declarations(inputCss, '.cardWorkspaceTrigger::after')?.get('border-radius')).toBe('inherit')
    expect(declarations(inputCss, '.cardWorkspaceTrigger::after')?.get('corner-shape')).toBe('inherit')
    for (const selector of ['.beamLayer', '.beamInner', '.beamStroke', '.beamBloom::before']) {
      expect(declarations(beamCss, selector)?.get('corner-shape'), selector).toBe('round')
    }
  })

  it('keeps a bounded corner halo in the pointer-inert layer under the card body', () => {
    const layer = declarations(beamCss, '.beamLayer')
    expect(layer?.get('pointer-events')).toBe('none')
    expect(layer?.get('position')).toBe('absolute')
    expect(layer?.get('inset')).toBe('-4px')
    expect(layer?.get('overflow')).toBe('hidden')
    expect(layer?.get('border-radius')).toBe('24px')
    expect(layer?.get('z-index')).toBe('0')
    expect(declarations(beamCss, '.beamInner')?.get('inset')).toBe('4px')
    expect(declarations(beamCss, '.beamStroke')?.get('inset')).toBe('4px')
    expect(declarations(beamCss, '.beamInner')?.get('border-radius')).toBe('20px')
    expect(declarations(beamCss, '.beamStroke')?.get('border-radius')).toBe('20px')
    expect(declarations(inputCss, '.cardBody')?.get('position')).toBe('relative')
    expect(declarations(inputCss, '.cardBody')?.get('z-index')).toBe('1')
  })

  it('masks the bloom source before the outer container blurs it', () => {
    const bloom = declarations(beamCss, '.beamBloom')
    const source = declarations(beamCss, '.beamBloom::before')
    expect(bloom?.get('inset')).toBe('0')
    expect(bloom?.get('filter')).toBe('blur(var(--dsh-composer-beam-glow-blur, 8px)) brightness(1.3) saturate(1.2)')
    expect(bloom?.has('clip-path')).toBe(false)
    expect(bloom?.has('mask')).toBe(false)
    expect(source?.get('content')).toBe("''")
    expect(source?.get('inset')).toBe('4px')
    expect(source?.get('padding')).toBe('2px')
    expect(declarations(beamCss, '.beamStroke')?.get('padding'))
      .toBe(`var(--dsh-composer-beam-track-width, ${source?.get('padding')})`)
    expect(source?.get('border-radius')).toBe('20px')
    expect(source?.get('mask-composite')).toBe('exclude')
    expect(declarations(beamCss, '.beamBloom')?.get('opacity'))
      .toContain('var(--dsh-composer-beam-bloom-opacity, 0.36)')
  })

  it('uses the reference rotating intensity window without clipping the corner arcs twice', () => {
    const stroke = declarations(beamCss, '.beamStroke')
    expect(stroke?.get('padding')).toBe('var(--dsh-composer-beam-track-width, 2px)')
    for (const property of ['-webkit-mask', 'mask']) {
      const mask = stroke?.get(property)
      expect(mask).toBeDefined()
      expect(mask).toContain('conic-gradient')
      expect(mask).toContain('transparent 30%')
      expect(mask).toContain('#fff 52%')
      expect(mask).toContain('transparent 96%')
      expect(mask?.match(/linear-gradient/g)).toHaveLength(2)
    }
    expect(stroke?.has('clip-path')).toBe(false)
    expect(stroke?.get('-webkit-mask-composite')).toBe('source-in, xor')
    expect(stroke?.get('mask-composite')).toBe('intersect, exclude')
    expect(declarations(beamCss, '.beamStroke')?.get('opacity'))
      .toContain('var(--dsh-composer-beam-stroke-opacity, 0.6)')

    const inner = declarations(beamCss, '.beamInner')
    for (const property of ['-webkit-mask', 'mask']) {
      expect(inner?.get(property)?.match(/conic-gradient/g)).toHaveLength(2)
    }
    expect(inner?.get('-webkit-mask-composite')).toBe('source-over')
    expect(inner?.get('mask-composite')).toBe('add')
  })

  it('routes composer elevation through --dsh-composer-* tokens with the inner light under the frost and a restrained focus lift', () => {
    const card = declarations(inputCss, '.card')
    const frost = declarations(inputCss, '.card::before')
    expect(card?.get('--dsw-elevation-stroke-color')).toBe('var(--dsh-composer-border, var(--dsw-alias-border-l2))')
    // Light inside the surface lies under the frost; everything around its edge is drawn by the frost itself.
    expect(card?.get('box-shadow')).toBe('var(--dsh-composer-inner-light, inset 0 0 12px 1px rgba(255, 255, 255, 0.25))')
    expect(frost?.get('box-shadow')).toBe('var(--dsh-composer-shadow, var(--dsw-elevation-stroke)), var(--dsh-composer-rim-feather)')

    const hover = '.card:not(.cardWorkspaceTrigger):hover'
    expect(declarations(inputCss, hover)?.get('box-shadow')).toContain('var(--dsh-composer-hover-inner-light')
    expect(declarations(inputCss, `${hover}::before`)?.get('box-shadow')).toContain('var(--dsh-composer-hover-shadow')

    const focus = declarations(inputCss, '.card:not(.cardWorkspaceTrigger):focus-within')
    for (const name of ['--dsh-composer-shadow', '--dsh-composer-hover-shadow']) {
      expect(focus?.get(name), name).toBe('var(--dsh-composer-focus-shadow, var(--dsw-elevation-prominent))')
    }
    for (const name of ['--dsh-composer-inner-light', '--dsh-composer-hover-inner-light']) {
      expect(focus?.get(name), name).toContain('var(--dsh-composer-focus-inner-light')
    }
    expect(focus?.has('transform')).toBe(false)

    const trigger = declarations(inputCss, '.cardWorkspaceTrigger')
    expect(trigger?.get('--dsh-composer-shadow')).toBe('none')
    expect(trigger?.get('--dsh-composer-hover-shadow')).toBe('none')
    expect(trigger?.get('--dsh-composer-focus-shadow')).toBe('none')
    expect(trigger?.get('--dsh-composer-inner-light')).toBe('none')
  })

  it('draws every frosted stroke on the layer that blurs, never under it', () => {
    const sheets = {
      '.card': inputCss,
      '.miniPlayer': readFileSync(new URL('../../ui-preview/src/client/PreviewPanel.module.css', import.meta.url), 'utf8'),
      '.float': readFileSync(new URL('../../ui-dockkit/src/client/components/dockkit.module.css', import.meta.url), 'utf8'),
    }
    for (const [host, sheet] of Object.entries(sheets)) {
      const frost = declarations(sheet, `${host}::before`)
      expect(frost?.has('backdrop-filter'), host).toBe(true)
      expect(frost?.get('box-shadow'), host).toMatch(/--dsw-elevation-/)
      expect(declarations(sheet, host)?.get('box-shadow') ?? '', host).not.toMatch(/elevation|composer-shadow/)
      // A clipping host would cut off what its frosted layer draws outside the box.
      expect(declarations(sheet, host)?.get('overflow') ?? 'visible', host).toBe('visible')
    }
  })

  it('softens the 1px stroke on 1x displays only', () => {
    expect(elevationCss).toMatch(/--dsh-composer-rim-feather: 0 0 0 0 transparent;[\s\S]*@media \(max-resolution: 1\.49dppx\) \{\s*body \{\s*--dsh-composer-rim-feather: 0 0 0 1\.5px color-mix\(/)
  })

  it('fades all layers together while the beam continues moving until it is hidden', () => {
    const [motion, reduced] = beamCss.split('@media (prefers-reduced-motion: reduce)')
    const layer = declarations(motion ?? '', '.beamLayer')
    expect(reduced).toContain('transition: none')
    expect(layer?.get('opacity')).toBe('0')
    expect(layer?.get('display')).toBe('none')
    expect(layer?.get('transition')).toContain('opacity var(--ds-duration-beam-out)')
    expect(layer?.get('transition')).toContain('display var(--ds-duration-beam-out) allow-discrete')
    expect(declarations(beamCss, '.cardBeam')?.get('transition-duration')).toBe('var(--ds-duration-beam-in)')
    expect(beamCss).toContain('@starting-style')
  })

  it('keeps customization on variables without changing beam geometry', () => {
    expect(declarations(beamCss, '.beamMotion')?.get('animation-name')).toBe('dsh-composer-beam-spin')
    expect(declarations(beamCss, '.beamMotion')?.get('animation-duration'))
      .toBe('var(--dsh-composer-beam-period, 1.96s)')
    expect(declarations(beamCss, '.beamMotion')?.get('animation-timing-function'))
      .toBe('var(--dsh-composer-beam-easing, linear)')
    expect(declarations(beamCss, ".beamLayer[data-beam-direction='counterclockwise'] .beamMotion")?.get('animation-direction'))
      .toBe('reverse, alternate')
    expect(declarations(beamCss, ".beamLayer[data-beam-direction='pingPong'] .beamMotion")?.get('animation-direction'))
      .toBe('alternate')
    expect(beamCss).toContain('var(--dsh-composer-beam-hue-offset, 0deg)')
    expect(declarations(beamCss, ".beamLayer[data-beam-breathing='on'] .beamMotion")?.get('animation-name'))
      .toBe('dsh-composer-beam-spin, dsh-composer-beam-breathe')
  })
})
