import { describe, expect, it } from 'vitest'
import { extractOutputTail, formatTerminalDraft, normalizeSelection } from '../src/client/selection.ts'

describe('formatTerminalDraft', () => {
  it('wraps normalized text in a terminal fence', () => {
    expect(formatTerminalDraft('\r\nls\r\n\n')).toBe('```terminal\nls\n```')
  })

  it('returns empty when the selection is only whitespace', () => {
    expect(normalizeSelection('\n\n')).toBe('')
    expect(formatTerminalDraft('\n')).toBe('')
  })

  it('formats structured failed command metadata and strips ANSI escapes', () => {
    const draft = formatTerminalDraft({
      command: 'npm test',
      cwd: '/projects/wisle',
      exitCode: 1,
      output: '\u001b[31mFAIL\u001b[0m formatUser\r\nTypeError: boom\r\n',
      askToFix: true,
    })
    expect(draft).toContain('Please diagnose and fix this failed terminal command:')
    expect(draft).toContain('Command: `npm test`')
    expect(draft).toContain('Working directory: `/projects/wisle`')
    expect(draft).toContain('Exit code: `1`')
    expect(draft).toContain('```terminal\nFAIL formatUser\nTypeError: boom\n```')
  })

  it('extracts a cleaned trailing output slice for shells without OSC 133', () => {
    const raw = '\u001b[32mline-1\u001b[0m\r\nline-2\r\nline-3\r\n'
    expect(extractOutputTail(raw, 2)).toBe('line-2\nline-3')
  })
})
