'use strict';

/**
 * Single Source of Truth (SSOT) sensitive secret-file & credential-path barrier
 * shared across live tunnel RPCs (`trust-policy.js`, `workspace-authority.js`,
 * `tunnel-dispatch.js`, `workspaceFiles.*`) and offline workspace snapshots
 * (`workspace-sync.js`).
 *
 * Leaf module: depends only on Node built-ins (`node:os`, `node:path`) so it
 * can be imported anywhere in `src/main/**` without introducing circular deps.
 */

const os = require('node:os');
const path = require('node:path');

/**
 * Lowercase safe `.env.*` template filenames explicitly exempted from blocking.
 */
const SECRET_ENV_FILE_EXEMPT_NAMES = Object.freeze(new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.dist',
  '.env.defaults',
]));

/**
 * Lowercase sensitive user/project credential directory segments blocked on
 * every path segment (fixing `.kube` omission alongside `.ssh`/`.aws`/`.gnupg`).
 */
const SENSITIVE_CREDENTIAL_SEGMENTS = Object.freeze(new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
]));

/**
 * Case-insensitive `.env` / `.env.*` detection.
 * Blocks `.env`, `.ENV`, `.Env.local`, `.env.production`, etc. while allowing
 * safe templates (`.env.example`, `.env.sample`, `.env.template`, `.env.dist`,
 * `.env.defaults` — case-insensitive). Also catches Windows trailing dot/space
 * aliases of `.env` (e.g. `.env.`, `.env `).
 * @param {unknown} name
 * @returns {boolean}
 */
function isSecretEnvFileName(name) {
  if (typeof name !== 'string' || name.length === 0) return false;
  const lower = name.toLowerCase();
  if (lower === '.env') return true;
  if (lower.startsWith('.env.')) {
    return !SECRET_ENV_FILE_EXEMPT_NAMES.has(lower);
  }
  const winTrimmed = lower.replace(/[.\s]+$/, '');
  return winTrimmed === '.env';
}

/**
 * True when a single path segment or basename is either a high-risk credential
 * directory (`.ssh`, `.aws`, `.gnupg`, `.kube`, case-insensitive) or a secret
 * `.env` / `.env.*` filename.
 * @param {unknown} segment
 * @returns {boolean}
 */
function isSensitivePathSegment(segment) {
  if (typeof segment !== 'string' || segment.length === 0) return false;
  const lower = segment.toLowerCase();
  if (SENSITIVE_CREDENTIAL_SEGMENTS.has(lower)) return true;
  const winTrimmed = lower.replace(/[.\s]+$/, '');
  if (SENSITIVE_CREDENTIAL_SEGMENTS.has(winTrimmed)) return true;
  return isSecretEnvFileName(segment);
}

/**
 * True when any segment (directory or basename) of `candidatePath` matches a
 * sensitive credential directory or secret `.env*` filename.
 * Handles both POSIX `/` and Windows `\` separators.
 * @param {unknown} candidatePath
 * @returns {boolean}
 */
function hasSensitivePathSegment(candidatePath) {
  if (typeof candidatePath !== 'string' || candidatePath.length === 0) return false;
  const segments = candidatePath.split(/[\\/]+/);
  for (const seg of segments) {
    if (seg && isSensitivePathSegment(seg)) return true;
  }
  return false;
}

/**
 * @param {string} root
 * @param {string} target
 * @param {NodeJS.Platform} platform
 * @returns {boolean}
 */
function isContainedLexical(root, target, platform) {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const normRoot = platform === 'win32' ? root.toLowerCase() : root;
  const normTarget = platform === 'win32' ? target.toLowerCase() : target;
  const rel = pathImpl.relative(normRoot, normTarget);
  if (!rel) return true;
  if (pathImpl.isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith(`..${pathImpl.sep}`);
}

/**
 * Unified sensitive path check covering:
 * 1) Any `.ssh`, `.aws`, `.gnupg`, `.kube`, or secret `.env` / `.env.*` segment
 *    or basename in the raw or resolved path (case-insensitive);
 * 2) Containment under `<home>/.ssh`, `<home>/.aws`, `<home>/.gnupg`, `<home>/.kube`.
 * @param {unknown} candidatePath
 * @param {{ homeDir?: string, platform?: NodeJS.Platform }} [options]
 * @returns {boolean}
 */
function isSensitiveSecretPath(candidatePath, options = {}) {
  if (typeof candidatePath !== 'string' || !candidatePath.trim()) return false;
  if (hasSensitivePathSegment(candidatePath)) return true;
  const platform = options.platform || process.platform;
  const resolved = platform === process.platform
    ? path.resolve(candidatePath)
    : (platform === 'win32' ? path.win32.resolve(candidatePath) : path.posix.resolve(candidatePath));
  if (hasSensitivePathSegment(resolved)) return true;
  const home = typeof options.homeDir === 'string' && options.homeDir.trim()
    ? options.homeDir.trim()
    : os.homedir();
  if (!home) return false;
  const joinImpl = platform === 'win32' ? path.win32.join : path.posix.join;
  for (const dirName of SENSITIVE_CREDENTIAL_SEGMENTS) {
    if (isContainedLexical(joinImpl(home, dirName), resolved, platform)) {
      return true;
    }
  }
  return false;
}

module.exports = {
  SECRET_ENV_FILE_EXEMPT_NAMES,
  SENSITIVE_CREDENTIAL_SEGMENTS,
  isSecretEnvFileName,
  isSensitivePathSegment,
  hasSensitivePathSegment,
  isSensitiveSecretPath,
};
