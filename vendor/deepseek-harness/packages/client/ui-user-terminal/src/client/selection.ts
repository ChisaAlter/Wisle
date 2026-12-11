/** Format a terminal selection or OSC 133 command block for the composer draft. */

/** Structured OSC 133 command block payload attached to the chat composer. */
export type TerminalCommandDraft = {
  command: string
  cwd?: string | undefined
  exitCode?: number | undefined
  output: string
  askToFix?: boolean | undefined
}

/** Max cleaned output bytes embedded into a composer draft. */
export const MAX_DRAFT_OUTPUT_BYTES = 8 * 1024

// eslint-disable-next-line no-control-regex
const ANSI_OSC_RE = /\u001b\][\s\S]*?(?:\u0007|\u001b\\)/g
// eslint-disable-next-line no-control-regex
const ANSI_CSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]/g
// eslint-disable-next-line no-control-regex
const ANSI_ESC_RE = /\u001b[@-Z\\-_]/g
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

/**
 * Strip ANSI escape sequences and non-printable control characters while
 * preserving newlines and tabs.
 * @param text - raw terminal bytes.
 * @returns cleaned text.
 */
export function stripTerminalAnsi(text: string): string {
  return text
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_ESC_RE, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(CONTROL_CHAR_RE, '')
}

/**
 * Normalize selected PTY text: CRLF to LF, trim surrounding blank lines.
 * @param text - raw xterm selection.
 * @returns the body written into a fenced block, or empty when nothing remains.
 */
export function normalizeSelection(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/^\n+|\n+$/g, '')
}

function capDraftTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const sliced = text.slice(text.length - maxChars)
  const nl = sliced.indexOf('\n')
  return nl >= 0 && nl < 256 ? sliced.slice(nl + 1) : sliced
}

/**
 * Extract a cleaned trailing slice of raw terminal buffer for fallback capture
 * in shells without OSC 133 markers.
 * @param buffer - raw PTY scrollback buffer.
 * @param maxLines - maximum trailing lines to keep.
 * @returns normalized cleaned tail text.
 */
export function extractOutputTail(buffer: string, maxLines = 80): string {
  const cleaned = normalizeSelection(stripTerminalAnsi(buffer))
  if (cleaned.length === 0) return ''
  const lines = cleaned.split('\n')
  const tail = lines.length > maxLines ? lines.slice(-maxLines).join('\n') : cleaned
  return capDraftTail(tail, MAX_DRAFT_OUTPUT_BYTES)
}

/**
 * Wrap a terminal selection or structured OSC 133 command block so the model
 * sees command metadata and bounded terminal output clearly.
 * @param input - raw xterm selection string or structured command draft.
 * @returns formatted markdown fragment, or empty when nothing remains.
 */
export function formatTerminalDraft(input: string | TerminalCommandDraft): string {
  if (typeof input === 'string') {
    const body = normalizeSelection(input)
    if (body.length === 0) return ''
    return `\`\`\`terminal\n${body}\n\`\`\``
  }

  const command = input.command.trim()
  const cwd = input.cwd?.trim() ?? ''
  const cleanedOutput = capDraftTail(
    normalizeSelection(stripTerminalAnsi(input.output)),
    MAX_DRAFT_OUTPUT_BYTES,
  )

  if (command.length === 0 && cleanedOutput.length === 0) return ''

  const metaLines: string[] = []
  if (input.askToFix) {
    metaLines.push('Please diagnose and fix this failed terminal command:')
    metaLines.push('')
  }
  if (command.length > 0) metaLines.push(`Command: \`${command}\``)
  if (cwd.length > 0) metaLines.push(`Working directory: \`${cwd}\``)
  if (typeof input.exitCode === 'number' && Number.isFinite(input.exitCode)) {
    metaLines.push(`Exit code: \`${input.exitCode}\``)
  }

  const parts: string[] = []
  if (metaLines.length > 0) parts.push(metaLines.join('\n'))
  if (cleanedOutput.length > 0) parts.push(`\`\`\`terminal\n${cleanedOutput}\n\`\`\``)
  return parts.join('\n\n')
}
