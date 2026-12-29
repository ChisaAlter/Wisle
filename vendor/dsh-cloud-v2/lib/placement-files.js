import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { HarnessError } from '@deepseek-ai/dsh-error';

const MiB = 1024 * 1024;
const ALWAYS_OMIT_DIRS = new Set([
  '.git', 'node_modules', '.cache', '__pycache__', '.venv', '.dsh',
]);
const ROOT_OMIT_DIRS = new Set([
  'dist', 'build', '.next', 'target', '.gradle',
]);
const OMIT_DIRS = new Set([...ALWAYS_OMIT_DIRS, ...ROOT_OMIT_DIRS]);
const OMIT_FILES = new Set(['.DS_Store', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa']);
const SAFE_ENV_TEMPLATE_RE = /^\.env\.(?:example|sample|template|dist|defaults)$/i;
const SENSITIVE_FILE_RE = /^(?:\.env(?:\..+)?|.*\.(?:pem|key|p12|pfx))$/i;

/** @param {string} name */
function isSensitiveDefaultFile(name) {
  if (OMIT_FILES.has(name)) return true;
  if (SAFE_ENV_TEMPLATE_RE.test(name)) return false;
  return SENSITIVE_FILE_RE.test(name);
}

/**
 * Parse a `.gitignore` character class starting at `start` (`pattern[start] === '['`).
 * @param {string} pattern
 * @param {number} start
 * @returns {{ expr: string, nextIndex: number }}
 */
function parseGitignoreCharClass(pattern, start) {
  let j = start + 1;
  const negate = j < pattern.length && (pattern[j] === '!' || pattern[j] === '^');
  if (negate) j += 1;
  if (j < pattern.length && pattern[j] === ']') j += 1;
  while (j < pattern.length && pattern[j] !== ']') {
    j += pattern[j] === '\\' && j + 1 < pattern.length ? 2 : 1;
  }
  if (j >= pattern.length) return { expr: '\\[', nextIndex: start };
  const inner = pattern.slice(start + 1 + (negate ? 1 : 0), j).replace(/\]/g, '\\]');
  return { expr: '[' + (negate ? '^' : '') + inner + ']', nextIndex: j };
}

/**
 * Convert a single `.gitignore` glob pattern into a RegExp matching relative POSIX paths.
 * @param {string} pattern
 * @param {boolean} dirOnly
 * @param {boolean} anchored
 */
function compileGitignorePattern(pattern, dirOnly, anchored) {
  let expr = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        const hasSlash = pattern[i + 2] === '/';
        expr += hasSlash ? '(?:.*/)?' : '.*';
        i += hasSlash ? 2 : 1;
      } else {
        expr += '[^/]*';
      }
    } else if (ch === '?') {
      expr += '[^/]';
    } else if (ch === '[') {
      const parsed = parseGitignoreCharClass(pattern, i);
      expr += parsed.expr;
      i = parsed.nextIndex;
    } else {
      expr += '\\^$.|+(){}]'.includes(ch) ? '\\' + ch : ch;
    }
  }
  const prefix = anchored ? '^' : '(?:^|/)';
  const suffix = dirOnly ? '(?:/|$)' : '$';
  try {
    return new RegExp(prefix + expr + suffix);
  } catch {
    const escaped = pattern.replace(/[\\^$.|+()[\]{}*?]/g, '\\$&');
    return new RegExp(prefix + escaped + suffix);
  }
}

/**
 * Parse a `.gitignore` file into ordered rules scoped to `baseRel`.
 * @param {string} raw
 * @param {string} baseRel
 * @returns {Array<{ negated: boolean, dirOnly: boolean, re: RegExp, baseRel: string }>}
 */
function parseGitignore(raw, baseRel) {
  /** @type {Array<{ negated: boolean, dirOnly: boolean, re: RegExp, baseRel: string }>} */
  const rules = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    let negated = false;
    let body = line;
    if (body.startsWith('!')) {
      negated = true;
      body = body.slice(1);
    }
    if (!body) continue;
    const dirOnly = body.endsWith('/');
    if (dirOnly) body = body.replace(/\/+$/, '');
    const anchored = body.startsWith('/') || body.includes('/');
    if (body.startsWith('/')) body = body.slice(1);
    if (!body) continue;
    rules.push({ negated, dirOnly, re: compileGitignorePattern(body, dirOnly, anchored), baseRel });
  }
  return rules;
}

/**
 * Evaluate ordered `.gitignore` rules for `relPath`.
 * @param {Array<{ negated: boolean, dirOnly: boolean, re: RegExp, baseRel: string }>} rules
 * @param {string} relPath
 * @param {boolean} isDir
 * @returns {boolean}
 */
function isIgnoredByRules(rules, relPath, isDir) {
  let ignored = false;
  for (const rule of rules) {
    let scoped = relPath;
    if (rule.baseRel) {
      if (!relPath.startsWith(rule.baseRel + '/')) continue;
      scoped = relPath.slice(rule.baseRel.length + 1);
    }
    if (rule.dirOnly && !isDir) {
      // Directory-only rule also ignores descendants inside that directory.
      if (!rule.re.test(scoped + '/')) continue;
    } else if (!rule.re.test(scoped)) {
      continue;
    }
    ignored = !rule.negated;
  }
  return ignored;
}

/** @param {string | Uint8Array} bytes */
export const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * @param {unknown} valid
 * @param {string} [code]
 * @returns {asserts valid}
 */
export function check(valid, code = 'PLACEMENT_INVALID') {
  if (!valid) throw new HarnessError('Session placement request rejected', code);
}

/** @param {string} path @param {string} root */
export async function readRegularFile(path, root) {
  const actual = await realpath(path);
  check(actual === path && dirname(root) !== root && actual.startsWith(root + (process.platform === 'win32' ? '\\' : '/')),
    'WORKSPACE_UNSAFE_PATH');
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const before = await file.stat();
    check(before.isFile() && before.size <= 8 * MiB, 'WORKSPACE_FILE_LIMIT');
    const bytes = await file.readFile();
    const after = await file.stat();
    check(after.mtimeMs === before.mtimeMs && bytes.length === before.size, 'WORKSPACE_CHANGED');
    return { bytes, mode: before.mode & 0o111 ? 0o755 : 0o644 };
  } finally {
    await file.close();
  }
}

/**
 * @param {string} directory
 * @param {string} rel
 * @param {import('node:fs').Dirent[]} dirents
 * @param {Array<{ negated: boolean, dirOnly: boolean, re: RegExp, baseRel: string }>} parentRules
 */
async function extendGitignoreRules(directory, rel, dirents, parentRules) {
  const giEntry = dirents.find((d) => d.name === '.gitignore' && d.isFile() && !d.isSymbolicLink());
  if (!giEntry) return parentRules;
  try {
    const localRules = parseGitignore(await readFile(join(directory, '.gitignore'), 'utf8'), rel);
    return localRules.length > 0 ? [...parentRules, ...localRules] : parentRules;
  } catch {
    return parentRules;
  }
}

/** @param {string | undefined} cwd @param {string} home @param {{ respectGitignore?: boolean }} [opts] */
export async function readWorkspace(cwd, home, opts = {}) {
  if (!cwd) return undefined;
  const root = await realpath(cwd);
  check(root !== dirname(root) && root !== resolve(homedir()) && root !== home, 'WORKSPACE_UNSAFE_PATH');
  const respectGitignore = opts.respectGitignore !== false;
  /** @type {import("./placement-types.js").Workspace["entries"]} */
  const entries = [];
  let total = 0;
  let skippedSymlinks = 0;
  /** @param {string} directory @param {string} rel @param {number} depth @param {Array<{ negated: boolean, dirOnly: boolean, re: RegExp, baseRel: string }>} parentRules */
  async function walk(directory, rel, depth, parentRules) {
    check(depth <= 64, 'WORKSPACE_FILE_LIMIT');
    const dirents = await readdir(directory, { withFileTypes: true });
    const rules = respectGitignore ? await extendGitignoreRules(directory, rel, dirents, parentRules) : parentRules;
    for (const item of dirents) {
      if (item.name === '.git') continue;
      const full = join(directory, item.name);
      const path = rel ? rel + '/' + item.name : item.name;
      check(full !== home, 'WORKSPACE_UNSAFE_PATH');
      if (item.isSymbolicLink()) {
        skippedSymlinks += 1;
        continue;
      }
      if (item.isDirectory()) {
        if (ALWAYS_OMIT_DIRS.has(item.name) || (depth === 0 && ROOT_OMIT_DIRS.has(item.name))) continue;
        if (respectGitignore && rules.length > 0 && isIgnoredByRules(rules, path, true)) continue;
        await walk(full, path, depth + 1, rules);
        continue;
      }
      if (isSensitiveDefaultFile(item.name)) continue;
      if (respectGitignore && rules.length > 0 && isIgnoredByRules(rules, path, false)) continue;
      check(item.isFile() && entries.length < 5000, 'WORKSPACE_FILE_LIMIT');
      const { bytes, mode } = await readRegularFile(full, root);
      total += bytes.length;
      check(total <= 32 * MiB, 'WORKSPACE_FILE_LIMIT');
      entries.push({ path, mode, contentBase64: bytes.toString('base64') });
    }
  }
  await walk(root, '', 0, []);
  entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const excludedRules = [
    ...OMIT_DIRS,
    '.DS_Store',
    '.env*',
    '*.pem',
    '*.key',
    ...(respectGitignore ? ['.gitignore'] : []),
    ...(skippedSymlinks > 0 ? [`symlinks:${skippedSymlinks}`] : []),
  ];
  return { projectName: basename(root), excludedRules, entries };
}

/**
 * Unfiltered raw workspace walk for verifying staged snapshot directories and
 * isolated return worktrees. Skips only `.git` metadata (never part of portable
 * snapshots), applies no `.gitignore` / `OMIT_DIRS` / `SENSITIVE_FILE_RE` filters,
 * and fails closed on symlinks or unsafe paths.
 * @param {string | undefined} cwd
 * @param {string} home
 */
export async function readRawWorkspace(cwd, home) {
  if (!cwd) return undefined;
  const root = await realpath(cwd);
  check(root !== dirname(root) && root !== resolve(homedir()) && root !== home, 'WORKSPACE_UNSAFE_PATH');
  /** @type {import("./placement-types.js").Workspace["entries"]} */
  const entries = [];
  let total = 0;
  /** @param {string} directory @param {string} rel @param {number} depth */
  async function walk(directory, rel, depth) {
    check(depth <= 64, 'WORKSPACE_FILE_LIMIT');
    const dirents = await readdir(directory, { withFileTypes: true });
    for (const item of dirents) {
      if (item.name === '.git') continue;
      const full = join(directory, item.name);
      const path = rel ? rel + '/' + item.name : item.name;
      check(full !== home, 'WORKSPACE_UNSAFE_PATH');
      check(!item.isSymbolicLink(), 'WORKSPACE_UNSAFE_PATH');
      if (item.isDirectory()) {
        await walk(full, path, depth + 1);
        continue;
      }
      check(item.isFile() && entries.length < 5000, 'WORKSPACE_FILE_LIMIT');
      const { bytes, mode } = await readRegularFile(full, root);
      total += bytes.length;
      check(total <= 32 * MiB, 'WORKSPACE_FILE_LIMIT');
      entries.push({ path, mode, contentBase64: bytes.toString('base64') });
    }
  }
  await walk(root, '', 0);
  entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { projectName: basename(root), excludedRules: ['.git'], entries };
}

/** @param {import("./placement-types.js").Shadow} request @param {string} home */
export async function readVerifiedWorkspace(request, home) {
  if (!request.workspaceDigest) {
    check(!request.worktreePath);
    return;
  }
  check(request.worktreePath && !(await lstat(request.worktreePath)).isSymbolicLink());
  const workspace = await readRawWorkspace(request.worktreePath, home);
  check(workspace, 'WORKSPACE_UNSAFE_PATH');
  const manifest = workspace.entries.map(({ path, contentBase64, mode }) => {
    const bytes = Buffer.from(contentBase64, 'base64');
    return { relPath: path, sha256: hash(bytes), bytes: bytes.length, mode };
  });
  check(hash(JSON.stringify(manifest)) === request.workspaceDigest, 'WORKSPACE_DIGEST_MISMATCH');
  return workspace;
}

/**
 * Verify a returned workspace directory after `returnProject(..., true)`.
 * - Isolated return directories (`inPlace: false`): full raw manifest digest match.
 * - In-place return into the original local `cwd` (`inPlace: true`): verify that
 *   every file in the verified staged snapshot exists in `cwd` with identical bytes
 *   and execute mode, AND every non-excluded file visible to `readWorkspace(cwd, home)`
 *   matches the staged snapshot (so untouched `.gitignore`-ignored local files never
 *   trigger post-commit `WORKSPACE_DIGEST_MISMATCH`).
 * @param {import("./placement-types.js").Shadow} request
 * @param {string} home
 * @param {string} cwd
 * @param {{ inPlace?: boolean }} [opts]
 */
export async function verifyReturnedWorkspace(request, home, cwd, opts = {}) {
  if (!request.workspaceDigest) {
    check(!request.worktreePath);
    return;
  }
  if (!opts.inPlace) {
    return await readVerifiedWorkspace({ ...request, worktreePath: cwd }, home);
  }
  const staged = await readVerifiedWorkspace(request, home);
  check(staged && cwd && !(await lstat(cwd)).isSymbolicLink(), 'WORKSPACE_UNSAFE_PATH');
  const root = await realpath(cwd);
  /** @type {Map<string, { mode: number, sha256: string }>} */
  const stagedMap = new Map();
  for (const entry of staged.entries) {
    const parts = entry.path.split('/');
    check(parts.every((part) => part && !['.', '..'].includes(part) && !/[\\:\0]/.test(part)), 'WORKSPACE_UNSAFE_PATH');
    const expectedSha = hash(Buffer.from(entry.contentBase64, 'base64'));
    stagedMap.set(entry.path, { mode: entry.mode, sha256: expectedSha });
    const full = join(root, ...parts);
    /** @type {{ bytes: Buffer, mode: number }} */
    let actual;
    try {
      actual = await readRegularFile(full, root);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        check(false, 'WORKSPACE_DIGEST_MISMATCH');
      }
      throw error;
    }
    check(actual.mode === entry.mode && hash(actual.bytes) === expectedSha, 'WORKSPACE_DIGEST_MISMATCH');
  }
  const returned = await readWorkspace(root, home);
  check(returned, 'WORKSPACE_UNSAFE_PATH');
  for (const entry of returned.entries) {
    const expected = stagedMap.get(entry.path);
    check(expected, 'WORKSPACE_DIGEST_MISMATCH');
    const actualSha = hash(Buffer.from(entry.contentBase64, 'base64'));
    check(entry.mode === expected.mode && actualSha === expected.sha256, 'WORKSPACE_DIGEST_MISMATCH');
  }
  return staged;
}
