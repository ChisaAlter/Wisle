const fs = require('node:fs');
const path = require('node:path');
const { getSshBridge } = require('./ssh-bridge');
const { resolveInsideAuthorizedBase } = require('./workspace-authority');
const {
  runGit,
  GIT_MAX_OUTPUT_BYTES,
} = require('./git-exec');

const MAX_UNTRACKED_BYTES = 256 * 1024;
const UNTRACKED_CONCURRENCY = 8;
const BINARY_PREFIX_BYTES = 8192;
const IGNORED_UNTRACKED_LSTAT_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR']);

/**
 * @typedef {{
 *   path: string,
 *   status: 'added',
 *   binary?: boolean,
 *   tooLarge?: boolean,
 *   hunks: Array<{ header: string, lines: Array<{ kind: 'add' | 'eof', text: string }> }>,
 * }} UntrackedDiffEntry
 */

/**
 * @param {string} rel
 * @returns {boolean}
 */
function isNtfsReservedPatchPath(rel) {
  const normalized = String(rel || '').replaceAll('\\', '/');
  return normalized.split('/').some((part) => {
    const stem = part.replace(/[. ]+$/g, '').split('.')[0];
    return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem);
  });
}

/**
 * @param {unknown} rel
 * @returns {rel is string}
 */
function isSafeRelativePathSyntax(rel) {
  if (typeof rel !== 'string' || rel.trim() === '' || /[\0\r\n]/.test(rel)) {
    return false;
  }
  if (path.isAbsolute(rel) || rel.startsWith('/') || rel.startsWith('\\') || /^[A-Za-z]:/.test(rel)) {
    return false;
  }
  const parts = rel.replaceAll('\\', '/').split('/');
  if (parts.some((seg) => seg === '' || seg === '.' || seg === '..' || seg.toLowerCase() === '.git')) {
    return false;
  }
  if (isNtfsReservedPatchPath(rel)) return false;
  return true;
}

/**
 * @param {string} target
 * @returns {Promise<boolean>}
 */
async function hasBinaryNullByte(target) {
  const handle = await fs.promises.open(target, 'r');
  try {
    const probe = Buffer.allocUnsafe(BINARY_PREFIX_BYTES);
    const { bytesRead } = await handle.read(probe, 0, BINARY_PREFIX_BYTES, 0);
    return probe.subarray(0, bytesRead).includes(0);
  } finally {
    await handle.close();
  }
}

/**
 * @param {string} relativePath
 * @returns {boolean}
 */
function hasGitSegment(relativePath) {
  return relativePath.split(/[\\/]+/).some((seg) => seg.toLowerCase() === '.git');
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isIgnoredUntrackedFsError(error) {
  const code = /** @type {NodeJS.ErrnoException} */ (error)?.code;
  return typeof code === 'string' && IGNORED_UNTRACKED_LSTAT_CODES.has(code);
}

/**
 * @param {string} target
 * @returns {Promise<fs.Stats | null>}
 */
async function lstatUntrackedTarget(target) {
  try {
    return await fs.promises.lstat(target);
  } catch (error) {
    if (isIgnoredUntrackedFsError(error)) return null;
    throw error;
  }
}

/**
 * @param {string} baseRoot
 * @param {string} candidatePath
 * @returns {boolean}
 */
function isStrictlyInsideRoot(baseRoot, candidatePath) {
  const rel = path.relative(baseRoot, candidatePath);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * @param {string} root
 * @param {string} rel
 * @param {string} [realRoot]
 * @returns {Promise<{ realTarget: string, size: number } | null>}
 */
async function resolveVerifiedUntrackedFile(root, rel, realRoot) {
  const target = realRoot
    ? path.resolve(root, rel)
    : resolveInsideAuthorizedBase(root, rel);
  if (!target) return null;
  if (realRoot && !isStrictlyInsideRoot(root, target)) return null;

  const stat = await lstatUntrackedTarget(target);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;

  let resolvedRoot;
  let realTarget;
  try {
    resolvedRoot = realRoot || await fs.promises.realpath(root);
    realTarget = await fs.promises.realpath(target);
  } catch {
    return null;
  }
  if (!isStrictlyInsideRoot(resolvedRoot, realTarget)) return null;
  if (hasGitSegment(path.relative(resolvedRoot, realTarget))) return null;
  return { realTarget, size: stat.size };
}

/**
 * @param {string} rel
 * @param {string} realTarget
 * @param {number} size
 * @returns {Promise<UntrackedDiffEntry | null>}
 */
async function buildUntrackedDiffEntry(rel, realTarget, size) {
  if (size > MAX_UNTRACKED_BYTES) {
    try {
      return (await hasBinaryNullByte(realTarget))
        ? { path: rel, status: 'added', binary: true, hunks: [] }
        : { path: rel, status: 'added', tooLarge: true, hunks: [] };
    } catch (error) {
      if (isIgnoredUntrackedFsError(error)) return null;
      throw error;
    }
  }
  let buf;
  try {
    buf = await fs.promises.readFile(realTarget);
  } catch (error) {
    if (isIgnoredUntrackedFsError(error)) return null;
    throw error;
  }
  if (buf.includes(0)) {
    return { path: rel, status: 'added', binary: true, hunks: [] };
  }
  return untrackedTextDiff(rel, buf);
}

/**
 * Match the EOF marker emitted by git diff, without counting it as content.
 * @param {string} rel
 * @param {Buffer} buffer
 * @returns {UntrackedDiffEntry}
 */
function untrackedTextDiff(rel, buffer) {
  const body = buffer.toString('utf8').replace(/\r\n/g, '\n');
  const rows = body.split('\n');
  if (rows.at(-1) === '') rows.pop();
  /** @type {UntrackedDiffEntry['hunks'][number]['lines']} */
  const lines = rows.map(text => ({ kind: 'add', text }));
  if (body && !body.endsWith('\n')) lines.push({ kind: 'eof', text: 'No newline at end of file' });
  return {
    path: rel,
    status: 'added',
    hunks: [{ header: `@@ -0,0 +1,${rows.length} @@`, lines }],
  };
}

/**
 * @param {string} root
 * @param {unknown} rel
 * @param {string} [realRoot]
 * @returns {Promise<UntrackedDiffEntry | null>}
 */
async function untrackedAsDiffWithRoot(root, rel, realRoot) {
  if (!isSafeRelativePathSyntax(rel)) return null;
  const verified = await resolveVerifiedUntrackedFile(root, rel, realRoot);
  if (!verified) return null;
  return buildUntrackedDiffEntry(rel, verified.realTarget, verified.size);
}

/**
 * @param {any} binding
 * @param {string} root
 * @param {unknown} rel
 * @returns {Promise<UntrackedDiffEntry | null>}
 */
async function remoteUntrackedAsDiff(binding, root, rel) {
  if (!isSafeRelativePathSyntax(rel)) return null;
  if (!resolveInsideAuthorizedBase(root, rel)) return null;
  if (hasGitSegment(rel)) return null;
  const remoteFile = await getSshBridge().readRemoteFile(binding, rel, MAX_UNTRACKED_BYTES);
  if (!remoteFile) return null;
  if (remoteFile.binary) return { path: rel, status: 'added', binary: true, hunks: [] };
  if (remoteFile.tooLarge) return { path: rel, status: 'added', tooLarge: true, hunks: [] };
  if (!remoteFile.buffer) return null;
  return untrackedTextDiff(rel, remoteFile.buffer);
}

/**
 * Estimate serialized payload bytes for an untracked diff entry.
 * @param {UntrackedDiffEntry} entry
 * @returns {number}
 */
function estimateUntrackedEntryBytes(entry) {
  let bytes = Buffer.byteLength(entry.path, 'utf8') + 80;
  for (const hunk of entry.hunks) {
    for (const line of hunk.lines) {
      bytes += Buffer.byteLength(line.text, 'utf8') + 25;
    }
  }
  return bytes;
}

/**
 * @param {string} rawPaths
 * @param {string | null} targetPath
 * @param {Array<{ path: string }>} files
 * @returns {string[]}
 */
function collectUntrackedCandidates(rawPaths, targetPath, files) {
  const seenPaths = new Set(files.map((file) => file.path));
  /** @type {string[]} */
  const candidates = [];
  for (const rel of rawPaths.split('\0')) {
    if (!rel) continue;
    if (targetPath && rel !== targetPath) continue;
    if (seenPaths.has(rel)) continue;
    seenPaths.add(rel);
    candidates.push(rel);
  }
  return candidates;
}

/**
 * @param {string} root
 * @param {Array<{ path: string }>} files
 * @param {string | null} targetPath
 * @param {number} [maxBytes]
 * @returns {Promise<boolean>}
 */
async function appendUntrackedDiffs(root, files, targetPath, maxBytes = GIT_MAX_OUTPUT_BYTES) {
  const lsArgs = targetPath
    ? ['--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '-z', '--', targetPath]
    : ['ls-files', '--others', '--exclude-standard', '-z'];
  const untracked = await runGit(root, lsArgs);
  let truncated = Boolean(untracked.truncated);
  if ((untracked.code !== 0 && !truncated) || !untracked.stdout) return truncated;

  const rawPaths = truncated
    ? untracked.stdout.slice(0, Math.max(0, untracked.stdout.lastIndexOf('\0')))
    : untracked.stdout;
  const candidates = collectUntrackedCandidates(rawPaths, targetPath, files);
  if (candidates.length === 0) return truncated;

  const budget = Math.max(0, maxBytes);
  if (budget <= 0) return true;

  const remoteBinding = await getSshBridge().resolveWorkspace(root);
  /** @type {string | undefined} */
  let realRoot;
  if (!remoteBinding) {
    try {
      realRoot = await fs.promises.realpath(root);
    } catch {
      return truncated;
    }
  }

  /** @type {Array<{ entry: UntrackedDiffEntry, bytes: number } | null>} */
  const results = new Array(candidates.length).fill(null);
  let nextIndex = 0;
  let readBytes = 0;
  let budgetExhausted = false;

  const workerCount = Math.min(UNTRACKED_CONCURRENCY, candidates.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (!budgetExhausted && nextIndex < candidates.length) {
      const idx = nextIndex;
      nextIndex += 1;
      const added = remoteBinding
        ? await remoteUntrackedAsDiff(remoteBinding, root, candidates[idx])
        : await untrackedAsDiffWithRoot(root, candidates[idx], realRoot);
      if (!added) continue;
      const bytes = estimateUntrackedEntryBytes(added);
      results[idx] = { entry: added, bytes };
      readBytes += bytes;
      if (readBytes > budget) {
        budgetExhausted = true;
      }
    }
  });
  await Promise.all(workers);

  let acceptedBytes = 0;
  for (let i = 0; i < nextIndex; i += 1) {
    const item = results[i];
    if (!item) continue;
    if (acceptedBytes + item.bytes > budget) {
      truncated = true;
      break;
    }
    acceptedBytes += item.bytes;
    files.push(item.entry);
  }

  return truncated;
}

module.exports = {
  isSafeRelativePathSyntax,
  untrackedAsDiffWithRoot,
  appendUntrackedDiffs,
};
