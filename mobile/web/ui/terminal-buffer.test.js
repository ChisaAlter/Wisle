import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TERMINAL_SHORTCUT_KEYS,
  computeTerminalGrid,
  createTerminalBuffer,
  snapshotStateToLines,
  stripAnsi,
} from './terminal-buffer.js';

test('stripAnsi removes CSI and OSC sequences while keeping readable text', () => {
  const input = '\x1b]0;zsh\x07\x1b[32m✓\x1b[0m src/app.test.js\r\n';
  assert.equal(stripAnsi(input), '✓ src/app.test.js\r\n');
});

test('terminal buffer caps scrollback lines and bytes', () => {
  const buf = createTerminalBuffer({ maxLines: 5, maxBytes: 120 });
  for (let i = 1; i <= 12; i += 1) {
    buf.append(`line-${i}\n`);
  }
  assert.ok(buf.getLineCount() <= 5);
  assert.ok(buf.getByteCount() <= 120);
  assert.ok(buf.getText().includes('line-12'));
  assert.ok(!buf.getText().includes('line-1\n'));
});

test('terminal buffer handles carriage return overwrite and backspace', () => {
  const buf = createTerminalBuffer();
  buf.append('progress 10%\rprogress 100%\nabcd\be');
  assert.equal(buf.getText(), 'progress 100%\nabce');
});

test('terminal buffer replaces content from binary restore and snapshot frames', () => {
  const buf = createTerminalBuffer();
  buf.append('stale output\n');
  buf.replaceFromRestore(new TextEncoder().encode('\x1b[32mrestored\x1b[0m\n'));
  assert.equal(buf.getText(), 'restored\n');

  const lines = snapshotStateToLines({
    scrollback: [[{ char: 'h' }, { char: 'i' }, { char: ' ' }]],
    grid: [[{ char: '$' }, { char: ' ' }]],
  });
  assert.deepEqual(lines, ['hi', '$']);
  buf.replaceFromSnapshot({ grid: [[{ char: 'o' }, { char: 'k' }]], scrollback: [] });
  assert.equal(buf.getText(), 'ok');
});

test('TERMINAL_SHORTCUT_KEYS provides Ctrl+C, Ctrl+D, Tab, Esc, and arrow keys', () => {
  const byLabel = new Map(TERMINAL_SHORTCUT_KEYS.map((k) => [k.label, k.seq]));
  assert.equal(byLabel.get('Ctrl+C'), '\x03');
  assert.equal(byLabel.get('Ctrl+D'), '\x04');
  assert.equal(byLabel.get('Tab'), '\t');
  assert.equal(byLabel.get('Esc'), '\x1b');
  assert.equal(byLabel.get('↑'), '\x1b[A');
  assert.equal(byLabel.get('↓'), '\x1b[B');
  assert.equal(byLabel.get('←'), '\x1b[D');
  assert.equal(byLabel.get('→'), '\x1b[C');
});

test('computeTerminalGrid returns clamped positive rows and cols', () => {
  const mobile = computeTerminalGrid(390, 320);
  assert.ok(mobile.cols >= 32 && mobile.cols <= 200);
  assert.ok(mobile.rows >= 10 && mobile.rows <= 80);
});
