/** Office font notice dialog uses the frosted menu surface and blur tokens. */
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const css = readFileSync(new URL('../src/client/office/FontNotice.module.css', import.meta.url), 'utf8')

it('paints the font notice popover with --dsw-specific-menu and --dsw-menu-backdrop-filter', () => {
  expect(css).toMatch(/\.panel\s*\{[^}]*background:\s*var\(--dsw-specific-menu,\s*var\(--dsw-alias-bg-layer-2\)\);[^}]*backdrop-filter:\s*var\(--dsw-menu-backdrop-filter,\s*none\);/)
})
