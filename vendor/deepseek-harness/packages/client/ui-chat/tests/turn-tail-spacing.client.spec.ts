/** CSS checks for the Turn tail slot and the running status's entrance after admitted steering. */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const read = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`../src/client/chat/${name}`, import.meta.url)), 'utf8')

const flowRow = 'div:is([data-chat-flow-key], [data-chat-running], [data-slot], [data-submission-echo], [data-pending-steering])'

describe('Turn tail slot spacing', () => {
  it('gives a Turn duration control its gap without a transition while rows fold', () => {
    const view = read('ChatView.module.css')
    // The slot and column must not give the general margin transition higher specificity.
    expect(view).toContain(':where(.column[data-chat-motion] > :global([data-slot="conversation.chat.flow"])) > div:is([data-chat-flow-key],')
    expect(view).toMatch(new RegExp(String.raw`\.column\[data-chat-motion\] > :global\(\[data-slot="conversation\.chat\.flow"\]\) > \[data-chat-flow-kind="turn-process"\] \{\s*transition: none;`))
  })

  it('combines the flow and footer offsets around turn-tail content', () => {
    expect(read('ChatView.module.css')).toMatch(/margin-top:\s*var\(--dsh-chat-flow-gap, 4px\)/)
    const tail = read('TurnTailNodeView.module.css')
    expect(tail).toMatch(/\.root\s*\{[^}]*gap:\s*16px/s)
    expect(tail).toMatch(/\.actions\s*\{[^}]*margin-top:\s*4px/s)
  })

  it('registers the flow gap without inheritance, since a row sets and reads it on itself', () => {
    const view = read('ChatView.module.css').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ').trim()
    expect(view).toContain("@property --dsh-chat-flow-gap { syntax: '<length>'; inherits: false; initial-value: 4px; }")
    // Every declaration and the one flow-row reader sit in this stylesheet on the row itself.
    expect(view.match(/--dsh-chat-flow-gap:/g)).toHaveLength(8)
  })

  it('keeps process rows inside and outside a group on the same gap', () => {
    const group = read('ChatGroupSeat.module.css')
    // Group members never reached the row's registered property: they take the same 4px directly.
    expect(group).not.toContain('--dsh-chat-flow-gap')
    expect(group).toMatch(/\[data-chat-flow-key\]:not\(\[hidden\]\):not\(:empty\) \{\s*margin-top: 4px;/)
  })

  it('keeps the tail slot above a marked steering batch start and out of neighbour gaps', () => {
    const view = read('ChatView.module.css')
    // Only the dock probe and ongoing action look inside their own controls; no row inspects other rows.
    expect(view.match(/:has\([^)]*\)/g)).toEqual([':has([data-session-panel-moving])'])
    expect(read('MessageIconActions.module.css').match(/:has\([^)]*\)/g)).toEqual([':has([data-action-ongoing])'])
    expect(view).toMatch(new RegExp(String.raw`\.flowItem\[data-chat-steering-batch-start\]\s*\{\s*`
      + String.raw`--dsh-chat-flow-gap:\s*calc\(44px \+ var\(--dsh-content-font-delta, 0px\)\);`))
    expect(view).toMatch(/:not\(\.running\):not\(\[data-chat-steering-batch-start\]\)\s*\{\s*--dsh-chat-flow-gap:\s*12px;/)
    expect(view).toMatch(new RegExp(String.raw`:not\(\.running\):not\(\[data-chat-group-part="response"\]\)`
      + String.raw`:not\(\[data-submission-echo\], \[data-pending-steering\]\):not\(\[data-chat-steering-batch-start\]\)`
      + String.raw`\s*\{\s*--dsh-chat-flow-gap:\s*16px;`))
  })

  it('keeps echoes after a running Turn\'s empty control at the input gap', () => {
    const view = read('ChatView.module.css')
    const header = view.slice(view.indexOf('/* The Turn header has 16px clearance'))
    const rule = header.slice(0, header.indexOf('}') + 1)
    const followingRow = `${flowRow}:not([hidden])`
    expect(rule).toContain(String.raw`[data-chat-flow-kind="turn-process"]:not(:empty):not([data-chat-empty]) + ` + followingRow)
    expect(rule).toContain(String.raw`[data-chat-flow-kind="turn-process"] + ` + followingRow + String.raw`:not(.flowItem:empty):not([data-chat-empty])`
      + ':not(.running):not([data-chat-group-part="response"]):not([data-submission-echo], [data-pending-steering])')
  })

  it('gives waiting echoes the same gap as the admitted rows that replace them', () => {
    const view = read('ChatView.module.css')
    const reader = view.slice(0, view.indexOf('margin-top: var(--dsh-chat-flow-gap'))
    const selector = reader.slice(reader.lastIndexOf('*/'))
    expect(selector.split(flowRow).length - 1).toBe(2)
  })

  it('hides the trailing running status and preserves response spacing in the flat virtualized flow', () => {
    const view = read('ChatView.module.css')
    expect(view).toContain('.flowItem[data-chat-flow-kind="turn-tail"] + .running')
    expect(view).toContain(':is(.column, :global([data-slot="conversation.chat.flow"])) > [data-chat-group-part="response"]:not([hidden]):not(:empty):not([data-chat-empty])')
    expect(view).toContain(':where(.column > :global([data-slot="conversation.chat.flow"]) > .flowItem[data-chat-flow-kind="steering"]) + .running')
    expect(view).not.toContain('[data-chat-page]')
  })
})

describe('Running status entrance after admitted steering', () => {
  const row = String.raw`calc\(24px \+ var\(--dsh-content-font-delta, 0px\)\)`

  it('enters its new slot from one slot higher, outside reduced motion', () => {
    const view = read('ChatView.module.css')
    expect(view).toMatch(new RegExp(String.raw`@media \(prefers-reduced-motion: no-preference\) \{\s*:where\(\.column > [^{]*\[data-chat-flow-kind="steering"\]\) \+ \.running \{\s*`
      + String.raw`animation: running-enters-slot var\(--ds-duration-micro\) var\(--ds-ease-spring-smooth\);`))
    expect(view).toMatch(new RegExp(String.raw`@keyframes running-enters-slot \{\s*from \{\s*opacity: 0;\s*`
      + String.raw`translate: 0 calc\(-44px - var\(--dsh-content-font-delta, 0px\)\);\s*\}\s*40% \{\s*opacity: 1;`))
  })

  it('is the only status move, and an input fold changes only its duration', () => {
    const view = read('ChatView.module.css')
    const normalize = (selector: string) => selector.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ').trim()
    // Structure alone names the move, so lifting the switch never adds an animation name and replays it.
    const moves = [...view.matchAll(/([^{}]+)\{\s*animation: running-[\w-]+ /g)].map(match => normalize(match[1]!))
    expect(moves).toHaveLength(1)
    expect(moves[0]).toMatch(/^:where\(/)
    expect(moves[0]).not.toMatch(/data-input-fold/)
    const switches = [...view.matchAll(/([^{}]+)\{\s*animation-duration: 0s;\s*\}/g)].map(match => normalize(match[1]!))
    expect(switches).toEqual(['.column[data-input-fold] .running'])
  })

  it('sizes the first output rows to one font-scaled row', () => {
    expect(read('ReasoningRow.module.css')).toMatch(new RegExp(String.raw`\.root:not\(\[data-expanded\]\) \{[^}]*height: ${row};`))
    expect(read('ChatGroupSeat.module.css')).toMatch(new RegExp(String.raw`\.title \{[^}]*line-height: ${row};`))
    expect(read('AssistantMarkdown.module.css')).toMatch(new RegExp(String.raw`\.root \{[^}]*line-height: ${row};`))
  })
})
