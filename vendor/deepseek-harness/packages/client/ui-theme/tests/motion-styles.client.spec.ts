/**
 * Motion stylesheet contract: recipes transition only opacity and transform,
 * and reduced-motion zeros every duration token the recipes read.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const STYLES = new URL('../src/styles/', import.meta.url)
const read = (name: string): string => readFileSync(fileURLToPath(new URL(name, STYLES)), 'utf8')

const baseCss = read('base.css')
const motionCss = read('motion.css')

describe('motion recipes', () => {
  it('declares unified kinetic easing curves and semantic duration tokens in base.css', () => {
    expect(baseCss).toMatch(/--ds-ease-spring-snappy:\s*cubic-bezier\(0\.22,\s*1\.24,\s*0\.36,\s*1\)/)
    expect(baseCss).toMatch(/--ds-ease-spring-smooth:\s*cubic-bezier\(0\.22,\s*1,\s*0\.36,\s*1\)/)
    expect(baseCss).toMatch(/--ds-ease-silk-exit:\s*cubic-bezier\(0\.32,\s*0,\s*0\.67,\s*0\)/)
    expect(baseCss).toMatch(/--ds-ease-micro-press:\s*cubic-bezier\(0\.2,\s*0,\s*0,\s*1\)/)
    expect(baseCss).toMatch(/--ds-duration-instant:\s*80ms/)
    expect(baseCss).toMatch(/--ds-duration-micro:\s*140ms/)
    expect(baseCss).toMatch(/--ds-duration-panel:\s*220ms/)
    expect(baseCss).toMatch(/--ds-duration-panel-out:\s*160ms/)
    expect(baseCss).toMatch(/--ds-duration-beam-in:\s*320ms/)
    expect(baseCss).toMatch(/--ds-duration-beam-out:\s*420ms/)
    expect(baseCss).toMatch(/--ds-duration-emphasis:\s*360ms/)
  })

  it('declares overlay, popover, fade, swap, flip, and directional slide recipes', () => {
    expect(motionCss).toContain("[data-dsh-motion='overlay']")
    expect(motionCss).toContain("[data-dsh-motion='popover']")
    expect(motionCss).toContain("[data-dsh-motion='fade']")
    expect(motionCss).toContain("[data-dsh-motion='swap']")
    expect(motionCss).toContain("[data-dsh-motion='flip']")
    expect(motionCss).toContain("[data-dsh-motion='slide-start']")
    expect(motionCss).toContain("[data-dsh-motion='slide-end']")
    expect(motionCss).toContain("[data-dsh-motion='slide-up']")
    expect(motionCss).toContain('data-dsh-motion-part')
  })

  it('transitions only opacity and transform', () => {
    const transitions = [...motionCss.matchAll(/transition(?:-property)?:\s*([^;]+);/g)]
      .map(([, value = '']) => value)
    expect(transitions.length).toBeGreaterThan(0)
    for (const value of transitions) {
      const properties = value
        .split(',')
        .map(part => part.trim().split(/\s+/)[0])
        .filter(name => name !== undefined && name !== 'opacity' && name !== 'transform')
      expect(properties, value).toEqual([])
    }
  })

  it('zeros duration tokens under prefers-reduced-motion', () => {
    expect(baseCss).toContain('@media (prefers-reduced-motion: reduce)')
    expect(baseCss).toMatch(/--ds-duration-instant:\s*0s/)
    expect(baseCss).toMatch(/--ds-duration-micro:\s*0s/)
    expect(baseCss).toMatch(/--ds-duration-panel:\s*0s/)
    expect(baseCss).toMatch(/--ds-duration-panel-out:\s*0s/)
    expect(baseCss).toMatch(/--ds-duration-beam-in:\s*0s/)
    expect(baseCss).toMatch(/--ds-duration-beam-out:\s*0s/)
    expect(baseCss).toMatch(/--ds-duration-emphasis:\s*0s/)
    expect(baseCss).toMatch(/--ds-motion-duration-overlay:\s*0s/)
    expect(baseCss).toMatch(/--ds-motion-duration-popover:\s*0s/)
    expect(baseCss).toMatch(/--ds-motion-duration-swap:\s*0s/)
    expect(baseCss).toMatch(/--ds-motion-duration-flip:\s*0s/)
    expect(motionCss).toContain('@media (prefers-reduced-motion: reduce)')
  })

  it('disables opacity-0 keyframe mount animations while the host window is hidden', () => {
    expect(motionCss).toMatch(/html\[data-dshd-window-hidden\]\s+\[data-dsh-motion='swap'\][\s\S]*animation:\s*none\s*!important;/)
    expect(motionCss).toMatch(/html\[data-dshd-window-hidden\]\s+\[data-dsh-motion='flip'\]\s*>\s*\[data-dsh-motion-part\]/)
    expect(motionCss).toMatch(/html\[data-dshd-window-hidden\]\s+\[data-dsh-motion='flip'\]\s*>\s*\[data-dsh-motion-part='outgoing'\][\s\S]*display:\s*none\s*!important;/)
  })
})
