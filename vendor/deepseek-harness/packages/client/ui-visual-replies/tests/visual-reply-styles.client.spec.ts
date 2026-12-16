/** Visual reply expanded modal syncs with optical modal panel background tokens. */
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const css = readFileSync(new URL('../src/client/VisualReply.module.css', import.meta.url), 'utf8')

it('uses --dsh-modal-panel-bg with elevated fallback on the expanded modal backing', () => {
  expect(css).toMatch(/\.dialog\.dialog::before\s*\{[^}]*background:\s*var\(--dsh-modal-panel-bg,\s*var\(--dsh-panel-elevated-surface-bg,\s*var\(--dsw-alias-bg-layer-2\)\)\);/)
})
