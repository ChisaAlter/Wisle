import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { HarnessError } from '@deepseek-ai/dsh-error';

const MiB = 1024 * 1024;
const OMIT_DIRS = new Set([
  '.git', 'node_modules', '.cache', '__pycache__', '.venv', '.dsh',
  'dist', 'build', '.next', 'target', '.gradle',
]);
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
        if (pattern[i + 2] === '/') {
          expr += '(?:.*/)?';
          i += 2;
        } else {
          expr += '.*';
          i += 1;
        }
      } else {
        expr += '[^/]*';
      }
    } else if (ch === '?') {
      expr += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      expr += '\\' + ch;
    } else {
      expr += ch;
    }
  }
  const prefix = anchored ? '^' : '(?:^|/)';
  const suffix = dirOnly ? '(?:/|$)' : '$';
  return new RegExp(prefix + expr + suffix);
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
    let rules = parentRules;
    if (respectGitignore) {
      const giEntry = dirents.find((d) => d.name === '.gitignore' && d.isFile() && !d.isSymbolicLink());
      if (giEntry) {
        try {
          const raw = await readFile(join(directory, '.gitignore'), 'utf8');
          const localRules = parseGitignore(raw, rel);
          if (localRules.length > 0) rules = [...parentRules, ...localRules];
        } catch {
          // Ignore unreadable .gitignore
        }
      }
    }
    for (const item of dirents) {
      if (item.name === '.git') continue;
      const full = join(directory, item.name);
      const path = rel ? rel + '/' + item.name : item.name;
      check(full !== home, 'WORKSPACE_UNSAFE_PATH');
      // Safely skip symlinks instead of aborting transfer on projects with local symlinks.
      if (item.isSymbolicLink()) {
        skippedSymlinks += 1;
        continue;
      }
      if (item.isDirectory()) {
        if (OMIT_DIRS.has(item.name)) continue;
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

/** @param {import("./placement-types.js").Shadow} request @param {string} home */
export async function readVerifiedWorkspace(request, home) {
  if (!request.workspaceDigest) {
    check(!request.worktreePath);
    return;
  }
  check(request.worktreePath && !(await lstat(request.worktreePath)).isSymbolicLink());
  const workspace = await readWorkspace(request.worktreePath, home, { respectGitignore: false });
  check(workspace, 'WORKSPACE_UNSAFE_PATH');
  const manifest = workspace.entries.map(({ path, contentBase64, mode }) => {
    const bytes = Buffer.from(contentBase64, 'base64');
    return { relPath: path, sha256: hash(bytes), bytes: bytes.length, mode };
  });
  check(hash(JSON.stringify(manifest)) === request.workspaceDigest, 'WORKSPACE_DIGEST_MISMATCH');
  return workspace;
}
