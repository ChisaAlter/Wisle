'use strict';

/**
 * Prerelease-aware SemVer 2.0.0 normalization/comparison and update channel helpers.
 * Zero runtime dependencies so packaged builds never depend on devDependencies.
 */

const DESKTOP_VERSION_TAG_RE = /^v?\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?$/i;
const PRERELEASE_VERSION_RE = /^\d+\.\d+\.\d+-[0-9a-z.-]+$/i;

/** @param {unknown} value @returns {string} */
function normalizeVersion(value) {
  return String(value || '')
    .trim()
    .replace(/^v/i, '')
    .split('+')[0];
}

/** @param {unknown} value @returns {'stable' | 'nightly' | ''} */
function normalizeUpdateChannel(value) {
  const saved = String(value || '').trim().toLowerCase();
  return saved === 'stable' || saved === 'nightly' ? saved : '';
}

/** @param {unknown} version @returns {'stable' | 'nightly'} */
function packagedChannelFromVersion(version) {
  return PRERELEASE_VERSION_RE.test(normalizeVersion(version)) ? 'nightly' : 'stable';
}

/** @param {unknown} value */
function parseVersionParts(value) {
  const normalized = normalizeVersion(value);
  const dash = normalized.indexOf('-');
  const coreStr = dash === -1 ? normalized : normalized.slice(0, dash);
  const preStr = dash === -1 ? '' : normalized.slice(dash + 1);
  return {
    core: coreStr.split('.').map((part) => Number.parseInt(part, 10) || 0),
    pre: preStr ? preStr.split('.') : [],
  };
}

/** @param {string} x @param {string} y @returns {-1 | 0 | 1} */
function compareIdentifier(x, y) {
  if (x === y) return 0;
  const xNumeric = /^\d+$/.test(x);
  const yNumeric = /^\d+$/.test(y);
  if (xNumeric && yNumeric) {
    const delta = Number(x) - Number(y);
    return delta === 0 ? 0 : delta > 0 ? 1 : -1;
  }
  if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
  return x < y ? -1 : 1;
}

/** @param {string[]} left @param {string[]} right @returns {-1 | 0 | 1} */
function comparePrerelease(left, right) {
  if (left.length === 0 && right.length === 0) return 0;
  if (left.length === 0) return 1;
  if (right.length === 0) return -1;
  const preLen = Math.max(left.length, right.length);
  for (let i = 0; i < preLen; i += 1) {
    if (left[i] === undefined) return -1;
    if (right[i] === undefined) return 1;
    const cmp = compareIdentifier(left[i], right[i]);
    if (cmp !== 0) return cmp;
  }
  return 0;
}

/** @param {unknown} left @param {unknown} right @returns {-1 | 0 | 1} */
function compareVersions(left, right) {
  const a = parseVersionParts(left);
  const b = parseVersionParts(right);
  const len = Math.max(a.core.length, b.core.length);
  for (let i = 0; i < len; i += 1) {
    const delta = (a.core[i] || 0) - (b.core[i] || 0);
    if (delta !== 0) return delta > 0 ? 1 : -1;
  }
  return comparePrerelease(a.pre, b.pre);
}

/** @param {unknown} list @returns {any} */
function pickLatestPublishedRelease(list) {
  const published = (Array.isArray(list) ? list : []).filter((row) => {
    if (!row || row.draft) return false;
    const tag = String(row.tag_name || row.name || '').trim();
    return DESKTOP_VERSION_TAG_RE.test(tag);
  });
  return published.sort((a, b) => compareVersions(b.tag_name || b.name, a.tag_name || a.name))[0] || null;
}

module.exports = {
  normalizeVersion,
  compareVersions,
  normalizeUpdateChannel,
  packagedChannelFromVersion,
  pickLatestPublishedRelease,
};
