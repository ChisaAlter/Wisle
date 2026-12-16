/** Remote access modal overlays consume optical mask, blur, and panel tokens. */
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const css = readFileSync(new URL('../src/client/RemoteSection.module.css', import.meta.url), 'utf8')

it('syncs the remote overlay mask and dialogs with dynamic background optical tokens', () => {
  expect(css).toMatch(/\.mask\s*\{[^}]*background:\s*var\(--dsh-modal-mask-bg,\s*var\(--dsw-alias-bg-mask-1\)\);[^}]*backdrop-filter:\s*var\(--dsh-modal-backdrop-filter,\s*none\);/)
  expect(css).toMatch(/\.panel\s*\{[^}]*background:\s*var\(--dsh-modal-panel-bg,\s*var\(--dsh-panel-elevated-surface-bg,\s*var\(--dsw-alias-bg-layer-1\)\)\);/)
  expect(css).toMatch(/\.devicePanel\s*\{[^}]*background:\s*var\(--dsh-modal-panel-bg,\s*var\(--dsh-panel-elevated-surface-bg,\s*var\(--dsw-alias-bg-layer-1\)\)\);/)
})
