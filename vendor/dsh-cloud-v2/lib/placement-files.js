import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { HarnessError } from '@deepseek-ai/dsh-error';

const MiB = 1024 * 1024;
const omit = new Set(['.git', 'node_modules', '.DS_Store', '.cache', '__pycache__', '.venv', '.dsh']);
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

/** @param {string | undefined} cwd @param {string} home */
export async function readWorkspace(cwd, home) {
  if (!cwd) return undefined;
  const root = await realpath(cwd);
  check(root !== dirname(root) && root !== resolve(homedir()) && root !== home, 'WORKSPACE_UNSAFE_PATH');
  /** @type {import("./placement-types.js").Workspace["entries"]} */
  const entries = [];
  let total = 0;
  /** @param {string} directory @param {string} rel @param {number} depth */
  async function walk(directory, rel, depth) {
    check(depth <= 64, 'WORKSPACE_FILE_LIMIT');
    for (const item of await readdir(directory, { withFileTypes: true })) {
      if (omit.has(item.name)) continue;
      const full = join(directory, item.name);
      const path = rel ? rel + '/' + item.name : item.name;
      check(!item.isSymbolicLink() && full !== home, 'WORKSPACE_UNSAFE_PATH');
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
  return { projectName: basename(root), excludedRules: Array.from(omit), entries };
}

/** @param {import("./placement-types.js").Shadow} request @param {string} home */
export async function readVerifiedWorkspace(request, home) {
  if (!request.workspaceDigest) {
    check(!request.worktreePath);
    return;
  }
  check(request.worktreePath && !(await lstat(request.worktreePath)).isSymbolicLink());
  const workspace = await readWorkspace(request.worktreePath, home);
  check(workspace, 'WORKSPACE_UNSAFE_PATH');
  const manifest = workspace.entries.map(({ path, contentBase64, mode }) => {
    const bytes = Buffer.from(contentBase64, 'base64');
    return { relPath: path, sha256: hash(bytes), bytes: bytes.length, mode };
  });
  check(hash(JSON.stringify(manifest)) === request.workspaceDigest, 'WORKSPACE_DIGEST_MISMATCH');
  return workspace;
}
