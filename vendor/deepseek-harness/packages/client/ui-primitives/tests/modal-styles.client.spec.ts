/** Modal backdrop scrim uses the optical mask token with opaque fallback. */
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const css = readFileSync(new URL('../src/client/Modal.module.css', import.meta.url), 'utf8')

it('uses --dsh-modal-mask-bg with fallback on the mask and keeps backdrop blur on the dialog surface', () => {
  expect(css).toMatch(/\.mask::after\s*\{[^}]*background:\s*var\(--dsh-modal-mask-bg,\s*var\(--dsw-alias-bg-mask-1\)\);/)
  expect(css).toMatch(/\.dialog::before\s*\{[^}]*backdrop-filter:\s*var\(--dsh-modal-backdrop-filter,\s*none\);/)
})
