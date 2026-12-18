/**
 * Shell base styles stay independent from the dynamically loaded theme bundle,
 * and the shell sheet is where the darwin window drag surface is declared.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { INTERACTIVE_SELECTOR } from '../src/window-drag/regions.ts'

const THEME_PACKAGE = '@deepseek-ai/dsh-client-ui-theme'
const baseCss = readFileSync(fileURLToPath(new URL('../src/base.css', import.meta.url)), 'utf8')

/**
 * Import specifiers of the sheet, in source order. Quote style and surrounding
 * whitespace are intentionally irrelevant; duplicate imports remain visible.
 * @param css - stylesheet text.
 * @returns import specifiers in declaration order.
 */
function importOrder(css: string): string[] {
  return [...css.matchAll(/@import\s+['"]([^'"]+)['"]/g)].map(([, specifier = '']) => specifier)
}

const imports = importOrder(baseCss)
const normalizedCss = baseCss
  .replaceAll(/\/\*[\s\S]*?\*\//g, '')
  .replaceAll(/\s+/g, ' ')
const literalContentSelectors = [
  'code',
  'pre',
  '[data-diff]',
  '[data-read]',
  '[data-search]',
  '[data-terminal]',
]

describe('web shell base.css', () => {
  it('leaves theme styles to the dynamic ui-theme client entry', () => {
    expect(imports).toEqual([])
    expect(baseCss).not.toContain(THEME_PACKAGE)
  })

  it('declares exactly the scoped interactive subtraction the drag contract publishes', () => {
    // One source for the selector: the model constant. The shared rule must be
    // scoped to `[data-window-drag]` or `[data-window-drag-controls]` so
    // overflow-clipped scrollable controls outside chrome rows never erase the
    // caption band on Windows/Linux or macOS.
    const unscoped = /(?:^|[{},])\s*:(?:is|where)\([^)]*\):where\(:not\(\[data-window-drag-exclude\] \*\)\)\s*[{,]/.exec(normalizedCss)
    expect(unscoped, 'base.css must not declare an unscoped global interactive no-drag rule').toBeNull()
    // Each scope is a plain top-level ancestor compound (selector-filter
    // rejectable, no `:where(a, b)` list), and the control list stays in
    // `:where()` so the rule's specificity is the scope attribute alone.
    const scoped = (scope: string) => `\\[${scope}\\] :where\\(([^)]*)\\):where\\(:not\\(\\[data-window-drag-exclude\\] \\*\\)\\)`
    const rule = new RegExp(`(?:^|\\})\\s*${scoped('data-window-drag')},\\s*${scoped('data-window-drag-controls')}\\s*\\{[^}]*app-region:\\s*no-drag`).exec(normalizedCss)
    expect(rule, 'base.css declares no scoped cross-platform interactive no-drag rule').not.toBeNull()
    for (const list of [rule![1]!, rule![2]!]) {
      expect(list.split(',').map(part => part.trim()).join(', ')).toBe(INTERACTIVE_SELECTOR)
    }
  })

  it('resets inherited app-region per element without an ancestor walk', () => {
    // The reset sits in the lowest cascade layer so every unlayered owner wins
    // regardless of specificity, and it is a bare `*`: an ancestor-qualified
    // universal reset walks to the root for every element on each recalc.
    // Windows titlebar shells revert the layer and keep native inheritance.
    expect(normalizedCss).toContain(
      '@layer dsh-app-region-reset { * { -webkit-app-region: initial; } html[data-windows-titlebar] * { -webkit-app-region: revert-layer; } }',
    )
    expect(normalizedCss).not.toMatch(/html:not\(\[data-windows-titlebar\]\) \*\)?\s*\{/)
  })

  it('excludes explicit non-drag viewports across integrated shells', () => {
    expect(normalizedCss).toContain('html:not([data-windows-titlebar]) [data-window-drag-exclude] { -webkit-app-region: no-drag; }')
  })

  it('declares the darwin drag surface through the mark chrome rows set', () => {
    // One rule for the whole surface: a chrome row marks itself
    // `data-window-drag`, so its own box is the draggable geometry and no sheet
    // has to declare drag per row. The ui-theme app-region gate holds the other
    // half — that this is the only darwin drag rule in the package tree.
    expect(normalizedCss).toContain(
      "html[data-platform='darwin'] [data-window-drag] { -webkit-app-region: drag; }",
    )
  })

  it('keeps the one-frame recall mark out of the drag surface while it is set', () => {
    // The shell's drag watcher sets the recall mark while a marked row's box is
    // moving (electron#32341 recollects the window's drag rects only on a
    // computed-value change). The box it subtracts is the body's own, and the row
    // marks and caption band inside it still win in document order, so the pulse
    // changes what Electron collects without changing the composed surface.
    expect(normalizedCss).toContain(
      'html[data-platform]:not([data-windows-titlebar]) [data-window-drag-recall] { -webkit-app-region: no-drag; }',
    )
  })

  it('auto-spaces prose while preserving literal content', () => {
    expect(baseCss).toMatch(/body\s*\{[^}]*text-autospace:\s*normal;/)
    expect(normalizedCss).toContain(
      `${literalContentSelectors.join(', ')} { text-autospace: no-autospace; }`,
    )
  })
})
