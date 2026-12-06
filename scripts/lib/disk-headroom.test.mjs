import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import {
  BYTES_PER_GIB,
  DEFAULT_MIN_FREE_GIB,
  assertDiskHeadroom,
  checkDiskHeadroom,
  nearestExistingPath,
  readDiskFreeSpace,
} from './disk-headroom.mjs';

test('nearestExistingPath walks upward until an existing directory is found', () => {
  const root = resolve('.');
  const nested = join(root, 'definitely-does-not-exist-dir', 'sub', 'leaf');
  assert.equal(nearestExistingPath(nested), root);
});

test('checkDiskHeadroom and assertDiskHeadroom pass when available space meets threshold', () => {
  const bsize = 4096;
  const bavail = Math.ceil((62.5 * BYTES_PER_GIB) / bsize);
  const res = checkDiskHeadroom(resolve('.'), {
    minFreeGiB: DEFAULT_MIN_FREE_GIB,
    statfsSync: () => ({ bavail, bsize }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.minFreeGiB, 50);
  assert.ok(res.freeGiB >= 62.5);
  assert.equal(
    assertDiskHeadroom(resolve('.'), { minFreeGiB: 50, statfsSync: () => ({ bavail, bsize }) }).ok,
    true,
  );
});

test('assertDiskHeadroom fails closed when free space is below threshold or stats are invalid', () => {
  const bsize = 4096;
  const bavail = Math.floor((49.5 * BYTES_PER_GIB) / bsize);
  const check = checkDiskHeadroom(resolve('.'), {
    minFreeGiB: 50,
    statfsSync: () => ({ bavail, bsize }),
  });
  assert.equal(check.ok, false);
  assert.throws(
    () => assertDiskHeadroom(resolve('.'), { minFreeGiB: 50, statfsSync: () => ({ bavail, bsize }) }),
    /Insufficient disk headroom.*49\.\d+ GiB free < required 50 GiB/,
  );
  assert.throws(
    () => readDiskFreeSpace(resolve('.'), { statfsSync: () => ({ bavail: -1, bsize }) }),
    /invalid volume stats/,
  );
  assert.throws(
    () => checkDiskHeadroom(resolve('.'), { minFreeGiB: -5, statfsSync: () => ({ bavail, bsize }) }),
    RangeError,
  );
});

test('readDiskFreeSpace queries real host volume stats without throwing', () => {
  const info = readDiskFreeSpace(resolve('.'));
  assert.ok(info.freeBytes > 0);
  assert.ok(info.freeGiB > 0);
});
