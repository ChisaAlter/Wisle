'use strict';

/**
 * Pure network host classification utilities (leaf module — zero external deps).
 */

/**
 * Check whether a hostname resolves to a loopback or RFC1918/link-local private IPv4 address.
 * @param {string} host
 * @returns {boolean}
 */
function isLocalOrPrivateHost(host) {
  const clean = String(host || '').trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  if (clean === 'localhost' || clean === '127.0.0.1' || clean === '::1') return true;
  const parts = clean.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = nums;
  return (
    a === 10
    || a === 127
    || (a === 192 && b === 168)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 169 && b === 254)
  );
}

module.exports = {
  isLocalOrPrivateHost,
};
