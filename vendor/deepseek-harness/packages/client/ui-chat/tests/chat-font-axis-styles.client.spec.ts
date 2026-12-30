/**
 * The chat flow's font-size-axis adoption as CSS text. jsdom has no layout,
 * so these read the declarations that make think text, compaction rows, the
 * message clock, and the icon-action buttons follow the Settings font-size
 * preference through --dsh-content-font-size / --dsh-content-font-delta.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { transform } from 'lightningcss'
import { describe, expect, it } from 'vitest'

const read = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`../src/client/chat/${name}`, import.meta.url)), 'utf8')

function declarationsFrom(source: string, selector: string): string[] {
  const declarationText = source.replace(/\/\*[\s\S]*?\*\//g, ' ')
  const rule = new RegExp(`(?:^|[{}])\\s*${selector.replace(/[.[\]():*+^$\\]/g, '\\$&')}\\s*\\{([^{}]*)\\}`).exec(declarationText)
  if (rule === null) throw new Error(`no \`${selector}\` rule`)
  return (rule[1] ?? '').split(';').map(part => part.trim()).filter(Boolean)
}

describe('chat flow font-size axis', () => {
  it('think text reads the secondary tier (one step under the body size)', () => {
    const css = read('ReasoningRow.module.css')
    expect(declarationsFrom(css, '.summary')).toEqual(expect.arrayContaining([
      'font-size: var(--dsh-content-font-size-secondary, 13px)',
      'line-height: calc(20px + var(--dsh-content-font-delta-secondary, 0px))',
      'white-space: nowrap',
    ]))
    expect(declarationsFrom(css, '.summaryText')).toEqual(expect.arrayContaining([
      'overflow: hidden',
      'text-overflow: ellipsis',
    ]))
  })

  it('command and context summaries read the secondary tier on the shared row line', () => {
    expect(declarationsFrom(read('CommandStatusRow.module.css'), '.summary')).toEqual(expect.arrayContaining([
      'font-size: var(--dsh-content-font-size-secondary, 13px)',
      'line-height: calc(24px + var(--dsh-content-font-delta, 0px))',
    ]))
    const context = read('ContextInjectionRow.module.css')
    for (const selector of ['.source', '.summary']) {
      expect(declarationsFrom(context, selector)).toEqual(expect.arrayContaining([
        'font-size: var(--dsh-content-font-size-secondary, 13px)',
        'line-height: calc(24px + var(--dsh-content-font-delta, 0px))',
      ]))
    }
  })

  it('the message clock and action glyphs scale with the text they serve', () => {
    const actions = read('MessageIconActions.module.css')
    // The user clock reads the secondary tier. The assistant tail is one
    // further pixel down, matching its usage trigger and supporting metadata.
    expect(declarationsFrom(actions, '.timeStart')).toEqual(expect.arrayContaining([
      'font-size: var(--dsh-content-font-size-secondary, 13px)',
    ]))
    expect(declarationsFrom(actions, '.timeEnd')).toEqual(expect.arrayContaining([
      'font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
    ]))
    expect(declarationsFrom(actions, '.action svg')).toEqual(expect.arrayContaining([
      'width: calc(15px + var(--dsh-content-font-delta, 0px))',
      'height: calc(15px + var(--dsh-content-font-delta, 0px))',
    ]))
  })

  it('compaction rows follow the axis like the disclosure rows they mirror', () => {
    const css = read('MessageItem.module.css')
    for (const selector of ['.compactionTitle', '.compactionSummary']) {
      expect(declarationsFrom(css, selector)).toEqual(expect.arrayContaining([
        'font-size: var(--dsh-content-font-size-secondary, 13px)',
        'line-height: calc(24px + var(--dsh-content-font-delta, 0px))',
      ]))
    }
    expect(declarationsFrom(css, '.compactionLeading svg')).toEqual(expect.arrayContaining([
      'width: calc(14px + var(--dsh-content-font-delta, 0px))',
      'height: calc(14px + var(--dsh-content-font-delta, 0px))',
    ]))
  })

  it('the inherited-history caption glyph scales with its label', () => {
    expect(declarationsFrom(read('MessageItem.module.css'), '.inheritedHistoryIcon')).toEqual(expect.arrayContaining([
      'width: calc(14px + var(--dsh-content-font-delta, 0px))',
      'height: calc(14px + var(--dsh-content-font-delta, 0px))',
    ]))
  })

  it('expanded bodies indent by 22px + delta so content stays under the shifted title start', () => {
    // The DisclosureRow title starts at leading (16 + delta) + gap 6; a fixed
    // 22px indent would misalign at every non-default size.
    const indent = 'calc(22px + var(--dsh-content-font-delta, 0px))'
    expect(declarationsFrom(read('ReasoningRow.module.css'), '.thinkBody'))
      .toEqual(expect.arrayContaining([`padding: 4px 0 4px ${indent}`]))
    expect(declarationsFrom(read('ContextInjectionRow.module.css'), '.body'))
      .toEqual(expect.arrayContaining([`margin: 4px 0 0 ${indent}`]))
  })

  it('the usage-details trigger reads the secondary tier like its clock label', () => {
    const css = read('TurnUsagePanel.module.css')
    expect(declarationsFrom(css, '.trigger')).toEqual(expect.arrayContaining([
      'font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
      'line-height: calc(24px + var(--dsh-content-font-delta, 0px))',
    ]))
  })

  it('the usage pill sizes its glyph and hit height like the sibling action buttons', () => {
    // The pill sits in the icon row right of the branch action; its data glyph
    // and 28px hit height follow the same delta rule as `.action` so the row
    // stays one height at every font size.
    const css = read('TurnUsagePanel.module.css')
    expect(declarationsFrom(css, '.trigger')).toEqual(expect.arrayContaining([
      'height: calc(28px + var(--dsh-content-font-delta, 0px))',
      'white-space: nowrap',
      'min-width: 0',
    ]))
    expect(declarationsFrom(css, '.trigger svg')).toEqual(expect.arrayContaining([
      'width: calc(15px + var(--dsh-content-font-delta, 0px))',
      'height: calc(15px + var(--dsh-content-font-delta, 0px))',
    ]))
    // A narrow column trims the pill label to an ellipsis instead of letting
    // it overflow or widen the chat column.
    expect(declarationsFrom(css, '.label')).toEqual(expect.arrayContaining([
      'min-width: 0',
      'overflow: hidden',
      'text-overflow: ellipsis',
    ]))
  })

  it('narrow viewports collapse the stat pills to the action-button circle', () => {
    // Below 480px the label hides and the pill takes the sibling `.action`
    // geometry (28px width, 6px padding, centered glyph); the -6px
    // label-padding rebate between adjacent pills resets so the icon pair
    // keeps the row's plain 8px rhythm instead of overlapping.
    const css = read('TurnUsagePanel.module.css')
    const narrow = /@media \(max-width: 480px\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? ''
    expect(narrow).toMatch(/\.trigger \{[^}]*justify-content: center/)
    expect(narrow).toMatch(/\.trigger \{[^}]*width: calc\(28px \+ var\(--dsh-content-font-delta, 0px\)\)/)
    expect(narrow).toMatch(/\.trigger \{[^}]*padding: 6px/)
    expect(narrow).toMatch(/\.trigger \.label \{[^}]*display: none/)
    expect(narrow).toMatch(/\.root \+ \.root \{[^}]*margin-left: 0/)
  })

  it('preserves answer footer height when a later reply takes over the visible actions', () => {
    const css = read('MessageIconActions.module.css')
    expect(declarationsFrom(css, '.actions')).toContain('height: calc(28px + var(--dsh-content-font-delta, 0px))')
    const compactUser = [
      "[data-actions-reveal='hover'] .actions[data-clock='start']",
      "[data-has-later-user] .actions[data-clock='start']",
    ].join(',\n')
    expect(declarationsFrom(css, compactUser)).toContain('height: calc(20px + var(--dsh-content-font-delta-secondary, 0px))')
  })

  it('non-latest turn tails keep their clock visible while hiding action controls until hover or focus', () => {
    const css = read('MessageIconActions.module.css')
    expect(css).toContain("[data-actions-reveal='hover'] .actions .controls,")
    expect(css).toMatch(/\[data-has-later-user\] \.actions \.controls \{\s*opacity: 0/)
    expect(css).toContain("[data-actions-reveal='hover']:hover .actions .controls,")
    expect(css).toContain("[data-actions-reveal='hover']:focus-within .actions .controls,")
    expect(css).toMatch(/\[data-has-later-user\]:focus-within \.actions \.controls \{\s*opacity: 1/)
    expect(css).not.toContain("[data-actions-reveal='always']")
    expect(css.match(/:has\([^)]*\)/g)).toEqual([':has([data-action-ongoing])'])
    expect(declarationsFrom(css, "[data-actions-reveal='hover'] .actions .controls:has([data-action-ongoing])"))
      .toEqual(['opacity: 1', 'pointer-events: auto'])
  })

  it('uses data-has-later-user to keep earlier user clocks shown while revealing controls only on hover', () => {
    const css = read('MessageIconActions.module.css')
    expect(css).toContain("[data-actions-reveal='hover'] .actions[data-clock='start'],")
    expect(css).toContain('position: relative;')
    expect(css).toContain('[data-has-later-user] .actions .controls')
    expect(css).toContain("[data-actions-reveal='hover'] .actions[data-clock='start'] .controls,")
    expect(css).toContain('position: absolute;')
    expect(css).toContain('right: calc(100% + 4px);')
    expect(css).toContain('[data-has-later-user]:hover .actions .controls')
    expect(css).toContain('[data-has-later-user]:focus-within .actions .controls')
  })

  it('preserves the registered find highlight name on the active row and inside nested Markdown', () => {
    const filename = 'ChatView.module.css'
    const sheet = transform({ filename, code: Buffer.from(read(filename)), cssModules: true, minify: true })
    const row = `.${sheet.exports?.column?.name} [data-chat-find-active-match=true]`
    const highlight = '::highlight(dsh-chat-find-active)'
    expect(sheet.code.toString()).toContain(`${row}${highlight},${row} ${highlight}{background:`)
  })

  it('keeps empty outer Seats in flow without adding height or sibling gaps', () => {
    const css = read('ChatView.module.css')
    expect(css.match(/:has\([^)]*\)/g)).toEqual([':has([data-session-panel-moving])'])
    const empty = declarationsFrom(css, '.flowItem:empty,\n.flowItem[data-chat-empty]')
    expect(empty).toContain('height: 0')
    expect(empty).not.toContain('display: none')
    const emptyNot = ':not(.flowItem:empty):not([data-chat-empty])'
    expect(css).toContain(`:is(.column, :global([data-slot="conversation.chat.flow"])) > :not([hidden]):not(.textInteraction):not([data-chat-virtual-spacer])${emptyNot}`)
    expect(css).not.toContain('[data-chat-page]')
    // The spaced siblings are named, not featureless: after `~` a featureless
    // right-hand side restyles the whole subtree of every following row.
    expect(css).toContain(`~ div:is([data-chat-flow-key], [data-chat-running], [data-slot], [data-submission-echo], [data-pending-steering]):not([hidden]):not(.textInteraction):not([data-chat-virtual-spacer])${emptyNot}`)
    expect(css).not.toMatch(/~\s*:not\(\[hidden\]\)/)
  })

  it('the interrupted-turn tag stays fixed like the dense token variants', () => {
    // 11px would fall to an illegible 9px at the 12px floor; the tag is
    // exempt from the axis the same way small/code tokens are.
    expect(declarationsFrom(read('AssistantMarkdown.module.css'), '.stopped')).toEqual(expect.arrayContaining([
      'font-size: 11px',
      'line-height: 18px',
    ]))
  })
})
