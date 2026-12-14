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
const ANSI_ESCAPE_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;

/**
 * Strip ANSI escape sequences and non-printable control characters (except \n, \r, \t, \b).
 * @param {string} raw
 * @returns {string}
 */
export function stripAnsi(raw) {
  if (!raw) return '';
  return String(raw)
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/[\x00-\x07\x0b\x0c\x0e-\x1f\x7f]/g, '');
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

  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let viewportRows = 24;
  let screenStart = 0;
  let pendingReturn = false;
  let escapeTail = '';
  let paintingGrid = false;

  function trimToLimits() {
    const excess = Math.max(0, lines.length - maxLines);
    if (excess) {
      lines = lines.slice(excess);
      screenStart = Math.max(0, screenStart - excess);
    }
    const bytes = encoder.encode(lines.join('\n'));
    if (bytes.length > maxBytes) {
      let start = bytes.length - maxBytes;
      while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
      const tail = new TextDecoder().decode(bytes.subarray(start)).split('\n');
      screenStart = Math.max(0, screenStart - (lines.length - tail.length));
      lines = tail;
      totalBytes = bytes.length - start;
    } else {
      totalBytes = bytes.length;
    }
  }

  /** @param {string | Uint8Array} chunk */
  function decodeText(chunk) {
    const input = escapeTail + (typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true }));
    const partial = input.match(/\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*)?$/)?.[0] || '';
    escapeTail = partial.length <= 4096 ? partial : '';
    return input.slice(0, input.length - partial.length);
  }

  /** @param {string | Uint8Array} chunk */
  function append(chunk) {
    const text = decodeText(chunk);
    let current = lines.pop() || '';
    /** @param {string} str */
    function write(str) {
      for (const ch of str) {
        if (ch === '\r') { pendingReturn = true; continue; }
        if (ch === '\n') {
          lines.push(current);
          current = '';
          if (!paintingGrid) screenStart = Math.max(screenStart, lines.length + 1 - viewportRows);
        } else if (ch === '\b' || ch === '\t' || (ch >= ' ' && ch !== '\x7f')) {
          if (pendingReturn) current = '';
          if (ch === '\b') current = current.replace(/.$/u, '');
          else current += ch;
        } else continue;
        pendingReturn = false;
      }
    }
    /** @param {string} code */
    function control(code) {
      if (code === '\x1b[H' || code === '\x1b[2J') {
        // A ConPTY resize redraws the viewport, not the earlier scrollback.
        lines.length = screenStart;
        current = '';
        pendingReturn = false;
        paintingGrid = true;
      } else if (code === '\x1b[?25h') {
        paintingGrid = false;
      } else if (code.endsWith('H') && code.startsWith('\x1b[')) {
        const col = Number(code.slice(2, -1).split(';')[1] || 1);
        if (paintingGrid) {
          // Restore frames pad the screen before moving back to the prompt.
          while (current.trim() === '' && lines.length > screenStart) current = lines.pop() || '';
          paintingGrid = false;
        } else if (col === 1 && current) {
          // ConPTY may move the prompt with an absolute position, without a LF.
          lines.push(current);
          current = '';
        } else if (col > 1 && !current && lines.at(-1)?.length === col) {
          current = (lines.pop() || '').slice(0, -1);
        }
        pendingReturn = false;
      }
    }
    let cursor = 0;
    for (const escape of text.matchAll(ANSI_ESCAPE_RE)) {
      write(text.slice(cursor, escape.index));
      control(escape[0]);
      cursor = escape.index + escape[0].length;
    }
    write(text.slice(cursor));
    lines.push(current);
    trimToLimits();
  }

  /** @param {string | Uint8Array} chunk */
  function replaceFromRestore(chunk) {
    clear();
    paintingGrid = true;
    append(chunk);
    paintingGrid = false;
    screenStart = Math.max(0, lines.length - viewportRows);
  }

  /** @param {{scrollback?: Array<Array<{char?: string}>>, grid?: Array<Array<{char?: string}>>}} snapshotState */
  function replaceFromSnapshot(snapshotState) {
    clear();
    const next = snapshotStateToLines(snapshotState);
    lines = next.length ? next : [''];
    screenStart = Math.min(snapshotState?.scrollback?.length || 0, lines.length - 1);
    trimToLimits();
  }

  function clear() {
    lines = [''];
    decoder.decode();
    totalBytes = 0;
    pendingReturn = false;
    escapeTail = '';
    screenStart = 0;
    paintingGrid = false;
  }

  /** @param {number} rows */
  function resize(rows) {
    viewportRows = Math.max(1, rows);
  }

  return {
    append,
    resize,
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
