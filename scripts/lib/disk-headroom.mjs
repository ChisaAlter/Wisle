// Zero-dependency disk headroom guard using Node 24's built-in fs.statfsSync.
import { existsSync, statfsSync as nodeStatfsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export const BYTES_PER_GIB = 1024 ** 3;
export const DEFAULT_MIN_FREE_GIB = 50;

/**
 * Resolve the nearest existing ancestor directory for `targetPath`.
 * @param {string} targetPath
 * @param {(p: string) => boolean} [exists]
 * @returns {string}
 */
export function nearestExistingPath(targetPath, exists = existsSync) {
  let current = resolve(targetPath);
  for (;;) {
    if (exists(current)) return current;
    const parent = dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

/**
 * Read available bytes on the volume backing `targetPath`.
 * @param {string} targetPath
 * @param {{ statfsSync?: (p: string) => { bavail: number, bsize: number }, existsSync?: (p: string) => boolean }} [options]
 * @returns {{ checkedPath: string, freeBytes: number, freeGiB: number }}
 */
export function readDiskFreeSpace(targetPath, options = {}) {
  const statfs = options.statfsSync ?? nodeStatfsSync;
  const checkedPath = nearestExistingPath(targetPath, options.existsSync);
  const stats = statfs(checkedPath);
  const bavail = Number(stats?.bavail);
  const bsize = Number(stats?.bsize);
  if (!Number.isFinite(bavail) || !Number.isFinite(bsize) || bavail < 0 || bsize <= 0) {
    throw new Error(`statfsSync returned invalid volume stats for ${checkedPath}`);
  }
  const freeBytes = bavail * bsize;
  const freeGiB = Math.round((freeBytes / BYTES_PER_GIB) * 100) / 100;
  return { checkedPath, freeBytes, freeGiB };
}

/**
 * Evaluate whether `targetPath`'s volume meets the required free GiB threshold.
 * @param {string} targetPath
 * @param {{ minFreeGiB?: number, statfsSync?: (p: string) => { bavail: number, bsize: number }, existsSync?: (p: string) => boolean }} [options]
 * @returns {{ ok: boolean, checkedPath: string, freeBytes: number, freeGiB: number, minFreeGiB: number }}
 */
export function checkDiskHeadroom(targetPath, options = {}) {
  const minFreeGiB = options.minFreeGiB ?? DEFAULT_MIN_FREE_GIB;
  if (!Number.isFinite(minFreeGiB) || minFreeGiB < 0) {
    throw new RangeError(`minFreeGiB must be a non-negative finite number, got ${minFreeGiB}`);
  }
  const { checkedPath, freeBytes, freeGiB } = readDiskFreeSpace(targetPath, options);
  return {
    ok: freeBytes >= minFreeGiB * BYTES_PER_GIB,
    checkedPath,
    freeBytes,
    freeGiB,
    minFreeGiB,
  };
}

/**
 * Fail-closed disk headroom assertion for heavy build/packaging operations.
 * @param {string} targetPath
 * @param {{ minFreeGiB?: number, statfsSync?: (p: string) => { bavail: number, bsize: number }, existsSync?: (p: string) => boolean }} [options]
 * @returns {{ ok: true, checkedPath: string, freeBytes: number, freeGiB: number, minFreeGiB: number }}
 */
export function assertDiskHeadroom(targetPath, options = {}) {
  const result = checkDiskHeadroom(targetPath, options);
  if (!result.ok) {
    throw new Error(
      `Insufficient disk headroom on ${result.checkedPath}: ${result.freeGiB.toFixed(2)} GiB free < required ${result.minFreeGiB} GiB`,
    );
  }
  return /** @type {{ ok: true, checkedPath: string, freeBytes: number, freeGiB: number, minFreeGiB: number }} */ (result);
}
