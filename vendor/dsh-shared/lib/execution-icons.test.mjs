import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ICON_STROKE_LINECAP,
  ICON_STROKE_LINEJOIN,
  ICON_STROKE_WIDTH,
  ICON_VIEWBOX,
  MICRO_BADGE_MAX_PX,
  cloudPath,
  executionIconSvgProps,
  laptopPath,
  smallLaptopPath,
} from './execution-icons.mjs';

test('execution-icons exposes canonical 24x24 paths and 1.5px stroke geometry', () => {
  assert.equal(ICON_VIEWBOX, '0 0 24 24');
  assert.equal(ICON_STROKE_WIDTH, 1.5);
  assert.equal(ICON_STROKE_LINECAP, 'round');
  assert.equal(ICON_STROKE_LINEJOIN, 'round');
  assert.equal(MICRO_BADGE_MAX_PX, 14);
  assert.ok(cloudPath.startsWith('M'));
  assert.ok(laptopPath.startsWith('M'));
  assert.ok(smallLaptopPath.startsWith('M'));
});

test('executionIconSvgProps applies non-scaling-stroke for micro badges (<=14px) and standard 1.5px stroke otherwise', () => {
  const standard = executionIconSvgProps({ size: 16 });
  assert.equal(standard.width, 16);
  assert.equal(standard.height, 16);
  assert.equal(standard.viewBox, '0 0 24 24');
  assert.equal(standard.strokeWidth, 1.5);
  assert.equal(standard.strokeLinecap, 'round');
  assert.equal(standard.strokeLinejoin, 'round');
  assert.equal(standard.vectorEffect, undefined);

  const micro = executionIconSvgProps({ size: 14 });
  assert.equal(micro.vectorEffect, 'non-scaling-stroke');

  const forcedMicro = executionIconSvgProps({ size: 18, micro: true });
  assert.equal(forcedMicro.vectorEffect, 'non-scaling-stroke');
});
