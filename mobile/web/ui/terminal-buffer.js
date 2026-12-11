/**
 * Pure terminal buffer, ANSI stripping, touch shortcut sequences, and grid sizing
 * for mobile web. Capped scrollback prevents long build logs from freezing mobile browsers.
 */

const MAX_TERMINAL_LINES = 600;
const MAX_TERMINAL_BYTES = 96 * 1024;

/** Touch accessory keys displayed above the mobile soft keyboard. */
export const TERMINAL_SHORTCUT_KEYS = [
  { id: 'ctrl-c', label: 'Ctrl+C', seq: '\x03' },
  { id: 'ctrl-d', label: 'Ctrl+D', seq: '\x04' },
  { id: 'tab', label: 'Tab', seq: '\t' },
  { id: 'esc', label: 'Esc', seq: '\x1b' },
  { id: 'up', label: '↑', seq: '\x1b[A' },
  { id: 'down', label: '↓', seq: '\x1b[B' },
  { id: 'left', label: '←', seq: '\x1b[D' },
  { id: 'right', label: '→', seq: '\x1b[C' },
];

// Matches OSC sequences, CSI sequences, and 2-byte ESC sequences.
const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ANSI_ESCAPE_RE = new RegExp(
  `${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|${ESC}\\[[0-?]*[ -/]*[@-~]|${ESC}[@-Z\\\\-_]`,
  'g',
);
const CONTROL_CHAR_RE = new RegExp(
  `[${String.fromCharCode(0x00)}-${String.fromCharCode(0x07)}${String.fromCharCode(0x0b)}${String.fromCharCode(0x0c)}${String.fromCharCode(0x0e)}-${String.fromCharCode(0x1f)}\\x7f]`,
  'g',
);

/**
 * Strip ANSI escape sequences and non-printable control characters (except \n, \r, \t, \b).
 * @param {string} raw
 * @returns {string}
 */
export function stripAnsi(raw) {
  if (!raw) return '';
  return String(raw)
    .replace(ANSI_ESCAPE_RE, '')
    .replace(CONTROL_CHAR_RE, '');
}

/**
 * Flatten a protocol TerminalState snapshot (scrollback + grid cells) into plain lines.
 * @param {{ scrollback?: Array<Array<{ char?: string }>>, grid?: Array<Array<{ char?: string }>> } | null | undefined} state
 * @returns {string[]}
 */
export function snapshotStateToLines(state) {
  if (!state || typeof state !== 'object') return [];
  const rows = [
    ...(Array.isArray(state.scrollback) ? state.scrollback : []),
    ...(Array.isArray(state.grid) ? state.grid : []),
  ];
  const lines = rows.map((row) =>
    Array.isArray(row) ? row.map((cell) => (typeof cell?.char === 'string' ? cell.char : '')).join('').replace(/\s+$/, '') : '',
  );
  while (lines.length > 1 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

/**
 * Create a memory-capped terminal scrollback buffer.
 * @param {{ maxLines?: number, maxBytes?: number }} [options]
 */
export function createTerminalBuffer({ maxLines = MAX_TERMINAL_LINES, maxBytes = MAX_TERMINAL_BYTES } = {}) {
  /** @type {string[]} */
  let lines = [''];
  let totalBytes = 0;

  function trimToLimits() {
    if (lines.length > maxLines) {
      lines = lines.slice(lines.length - maxLines);
    }
    let size = 0;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      size += lines[i].length + 1;
      if (size > maxBytes && i > 0) {
        lines = lines.slice(i + 1);
        break;
      }
    }
    if (!lines.length) lines = [''];
    totalBytes = lines.reduce((sum, line) => sum + line.length + 1, 0);
  }

  /** @param {string | Uint8Array} chunk */
  function append(chunk) {
    const text = typeof chunk === 'string'
      ? chunk
      : new TextDecoder('utf-8', { fatal: false }).decode(chunk);
    const cleaned = stripAnsi(text);
    if (!cleaned) return;
    let current = lines[lines.length - 1] ?? '';
    for (let i = 0; i < cleaned.length; i += 1) {
      const ch = cleaned[i];
      if (ch === '\r') {
        if (cleaned[i + 1] === '\n') {
          lines[lines.length - 1] = current;
          lines.push('');
          current = '';
          i += 1;
        } else {
          // Carriage return overwrites current line (progress bars, prompts).
          current = '';
        }
      } else if (ch === '\n') {
        lines[lines.length - 1] = current;
        lines.push('');
        current = '';
      } else if (ch === '\b') {
        current = current.slice(0, -1);
      } else {
        current += ch;
      }
    }
    lines[lines.length - 1] = current;
    trimToLimits();
  }

  /** @param {string | Uint8Array} chunk */
  function replaceFromRestore(chunk) {
    lines = [''];
    totalBytes = 0;
    append(chunk);
  }

  /** @param {object} snapshotState */
  function replaceFromSnapshot(snapshotState) {
    const next = snapshotStateToLines(snapshotState);
    lines = next.length ? next : [''];
    trimToLimits();
  }

  function clear() {
    lines = [''];
    totalBytes = 0;
  }

  return {
    append,
    replaceFromRestore,
    replaceFromSnapshot,
    clear,
    getLines: () => lines.slice(),
    getText: () => lines.join('\n'),
    getLineCount: () => lines.length,
    getByteCount: () => totalBytes,
  };
}

/**
 * Compute terminal rows/cols from a viewport's CSS pixel dimensions.
 * @param {number} widthPx
 * @param {number} heightPx
 * @param {{ charWidth?: number, lineHeight?: number, minCols?: number, minRows?: number }} [metrics]
 * @returns {{ cols: number, rows: number }}
 */
export function computeTerminalGrid(
  widthPx,
  heightPx,
  { charWidth = 7.6, lineHeight = 18, minCols = 32, minRows = 10 } = {},
) {
  const safeW = Number.isFinite(widthPx) && widthPx > 0 ? widthPx : 360;
  const safeH = Number.isFinite(heightPx) && heightPx > 0 ? heightPx : 320;
  const cols = Math.max(minCols, Math.min(200, Math.floor((safeW - 24) / charWidth)));
  const rows = Math.max(minRows, Math.min(80, Math.floor((safeH - 24) / lineHeight)));
  return { cols, rows };
}
