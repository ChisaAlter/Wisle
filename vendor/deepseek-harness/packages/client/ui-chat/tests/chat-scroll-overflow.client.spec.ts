/** The transcript scroller never exposes horizontal scrollable overflow. */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const read = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`../src/client/chat/${name}`, import.meta.url)), 'utf8')

const rule = (css: string, selector: string): string => {
  const start = css.indexOf(`${selector} {`)
  return css.slice(start, css.indexOf('}', start) + 1)
}

describe('Transcript scroll overflow', () => {
  it('keeps live footer geometry on the floating chrome and out of the transcript', () => {
    const view = read('ChatView.module.css')
    const rail = read('TurnNavigator.module.css')
    expect(rule(view, '.root')).toContain('--dsh-composer-height: initial;')
    expect(rule(view, '.root')).toContain('--dsh-conversation-viewport-height: initial;')
    expect(rule(view, '.toBottomSlot:is(:global([data-conversation-scroll]) *)')).toContain(
      'bottom: calc(var(--dsh-composer-height, 0px) + 16px);',
    )
    expect(rule(rail, '.frame')).toContain('--turn-rail-band: 100dvh;')
    expect(rule(rail, ':global([data-conversation-scroll]) .frame')).toContain(
      '--turn-rail-band: max(0px, calc(var(--dsh-conversation-viewport-height, 100dvh) - var(--dsh-composer-height, 0px)));',
    )
  })

  it('clips the horizontal axis in both scrollport modes', () => {
    // The text-interaction surface is absolutely positioned inside the message
    // column and can reach past its right edge; an `auto` horizontal axis turns
    // that into a scroll range whose appearance and resolution jitter the
    // transcript while the tail is pinned.
    const css = read('ChatView.module.css')
    expect(rule(css, '.scroll')).toMatch(/overflow-x:\s*clip/)
    expect(rule(css, '.scroll:is(:global([data-conversation-scroll]) *)')).toMatch(/overflow-x:\s*clip/)
  })
})
