import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualList } from './virtual-list.js';

const key = (row) => `${row.role}:${row.id}`;

function makeRows(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: `r-${i}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
  }));
}

test('createVirtualList skips virtualization for short lists', () => {
  const vl = createVirtualList();
  const rows = makeRows(10);
  const win = vl.computeWindow(rows, { key, scrollTop: 0, clientHeight: 600, anchor: 'bottom' });
  assert.equal(win.virtualized, false);
  assert.equal(win.start, 0);
  assert.equal(win.end, 10);
  assert.equal(win.topHeight, 0);
  assert.equal(win.bottomHeight, 0);
});

test('createVirtualList bounds mounted rows on 300-row conversations and preserves total height', () => {
  const vl = createVirtualList({ gap: 16, overscanPx: 400, overscanCount: 2, minRowsToVirtualize: 20 });
  const rows = makeRows(300);
  for (const row of rows) vl.measure(key(row), 100);

  // Total height = 300 * 100 + 299 * 16 = 34784
  const expectedTotal = 300 * 100 + 299 * 16;

  // Anchored at bottom: end === 300, bottomHeight === 0, topHeight > 0
  const bottomWin = vl.computeWindow(rows, { key, scrollTop: 0, clientHeight: 700, anchor: 'bottom' });
  assert.equal(bottomWin.virtualized, true);
  assert.equal(bottomWin.end, 300);
  assert.equal(bottomWin.bottomHeight, 0);
  assert.ok(bottomWin.end - bottomWin.start < 30, `expected bounded window, got ${bottomWin.end - bottomWin.start}`);
  assert.equal(bottomWin.totalHeight, expectedTotal);

  // Mid-scroll: topSpacer + mounted rows + bottomSpacer + flex gaps === expectedTotal
  const midWin = vl.computeWindow(rows, { key, scrollTop: 15000, clientHeight: 700, anchor: 'hold' });
  assert.ok(midWin.start > 0 && midWin.end < 300);
  const mountedCount = midWin.end - midWin.start;
  const reconstructed = midWin.topHeight + 16 + mountedCount * 100 + (mountedCount - 1) * 16 + 16 + midWin.bottomHeight;
  assert.equal(reconstructed, expectedTotal);
});

test('createVirtualList measure reports height deltas and reset clears cache', () => {
  const vl = createVirtualList();
  assert.deepEqual(vl.measure('assistant:a1', 120), { changed: true, delta: 0, prev: null, next: 120 });
  assert.deepEqual(vl.measure('assistant:a1', 120), { changed: false, delta: 0 });
  assert.deepEqual(vl.measure('assistant:a1', 165), { changed: true, delta: 45, prev: 120, next: 165 });
  vl.reset();
  assert.equal(vl.heightOf({ role: 'assistant', id: 'a1' }, 'assistant:a1'), 96);
});
