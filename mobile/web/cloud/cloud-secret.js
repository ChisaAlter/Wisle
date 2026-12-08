/**
 * Constant-time string comparison safe for browser environments without Node crypto.
 * @param {string} left
 * @param {string} right
 * @returns {boolean}
 */
export function constantTimeEqual(left, right) {
  const maxLen = Math.max(left.length, right.length);
  let diff = left.length ^ right.length;
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (left.charCodeAt(i) || 0) ^ (right.charCodeAt(i) || 0);
  }
  return diff === 0;
}
