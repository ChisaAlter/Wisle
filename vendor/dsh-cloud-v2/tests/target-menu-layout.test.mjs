import test from 'node:test';
import assert from 'node:assert/strict';
import { targetMenuLayout, targetSubmenuLayout } from '../src/client/target-menu-layout.js';

test('a short window keeps the menu above its trigger when there is room', () => {
  const position = targetMenuLayout({
    anchor: { left: 238, top: 278, bottom: 302 },
    width: 232, height: 212, viewportWidth: 568, viewportHeight: 320, above: true,
  });
  assert.deepEqual(position.primary, { left: 238, top: 63, maxHeight: 263 });
  assert.deepEqual(targetSubmenuLayout(position, 147, 808, 320), {
    left: 39, top: 12, width: 196, maxHeight: 296,
  });
});

test('narrow stacked submenus stay anchored to the same edge and scroll long lists', () => {
  const options = { width: 232, height: 260, viewportWidth: 320, viewportHeight: 640 };
  const above = targetMenuLayout({ ...options, anchor: { left: 114, top: 578, bottom: 622 }, above: true });
  assert.equal(above.side, null);
  assert.deepEqual(targetSubmenuLayout(above, 150, 1100, 640), {
    left: 76, top: 12, maxHeight: 563,
  });
  assert.equal(targetSubmenuLayout(above, 150, 54, 640).top, 521);
  const below = targetMenuLayout({ ...options, anchor: { left: 4, top: 22, bottom: 66 }, above: true });
  assert.equal(below.side, null);
  assert.deepEqual(targetSubmenuLayout(below, 150, 1100, 640), {
    left: 12, top: 69, maxHeight: 559,
  });
});

test('respect the 12px viewport inset and 3px trigger and submenu gaps across menu sizes', () => {
  for (const [viewportWidth, viewportHeight] of [[320, 640], [568, 320], [844, 390], [1280, 800]]) {
    for (const left of [0, viewportWidth / 2, viewportWidth - 100]) {
      for (const top of [0, viewportHeight / 2, viewportHeight - 44]) {
        const anchor = { left, top, bottom: top + 44 };
        for (const height of [94, 260, 1500]) {
          for (const above of [true, false]) {
            const position = targetMenuLayout({ anchor, width: 232, height, viewportWidth, viewportHeight, above });
            const first = position.primary;
            const second = targetSubmenuLayout(position, height - 44, height + 40, viewportHeight);
            for (const [menu, h] of [[first, height], [second, height + 40]]) {
              assert.ok(menu.left >= 12 && menu.left + (menu.width ?? 232) <= viewportWidth - 12);
              assert.ok(menu.maxHeight > 0 && menu.top >= 12);
              assert.ok(menu.top + Math.min(h, menu.maxHeight) <= viewportHeight - 12);
            }
            assert.ok(first.top >= anchor.bottom + 3 || first.top + Math.min(height, first.maxHeight) <= anchor.top - 3);
            if (position.side !== null) {
              assert.ok(second.left >= first.left + 232 + 3 || first.left >= second.left + second.width + 3);
            }
          }
        }
      }
    }
  }
});
