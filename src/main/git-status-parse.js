const { unquoteGitPath } = require('./git-diff');
const { runGit } = require('./git-exec');

/**
 * Git-for-Windows `core.protectNTFS` rejects these device names in any path
 * component, including `NUL.txt` and trailing dots/spaces.
 * @param {unknown} rel
 * @returns {boolean}
 */
function isNtfsReservedGitPath(rel) {
  const normalized = String(rel || '').replaceAll('\\', '/');
  if (!normalized) return false;
  return normalized.split('/').some((part) => {
    const stem = part.replace(/[. ]+$/g, '').split('.')[0];
    return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem);
  });
}

function emptyWorkingTree() {
  return { files: [], insertions: 0, deletions: 0 };
}

function notARepoStatus() {
  return {
    isRepo: false,
    refName: null,
    hasWorkingTreeChanges: false,
    workingTree: emptyWorkingTree(),
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    aheadOfDefaultCount: 0,
    aheadUnreliable: false,
    pr: null,
    isDefaultRef: false,
    hasPrimaryRemote: false,
  };
}

/** @param {string} value */
function parseBranchAb(value) {
  const match = /^\+(\d+)\s+-(\d+)$/.exec(String(value || '').trim());
  if (!match) return { ahead: 0, behind: 0 };
  return { ahead: Number(match[1]), behind: Number(match[2]) };
}

/** @param {string} line @param {number} count */
function skipSpaceFields(line, count) {
  let idx = 0;
  for (let seen = 0; seen < count; seen += 1) {
    const next = line.indexOf(' ', idx);
    if (next < 0) return '';
    idx = next + 1;
  }
  return line.slice(idx);
}

/** @param {unknown} raw */
function unquotePorcelainPath(raw) {
  const value = unquoteGitPath(raw);
  return value.length > 0 ? value : null;
}

/** @param {string} line */
function parsePorcelainV2Path(line) {
  if (line.startsWith('? ') || line.startsWith('! ')) return unquotePorcelainPath(line.slice(2));
  if (line.startsWith('1 ')) return unquotePorcelainPath(skipSpaceFields(line, 8));
  if (line.startsWith('2 ')) return unquotePorcelainPath(skipSpaceFields(line, 9).split('\t')[0]);
  if (line.startsWith('u ')) return unquotePorcelainPath(skipSpaceFields(line, 10));
  return null;
}

/** @param {unknown} stderr */
function isNotWorkTreeStderr(stderr) {
  const lower = String(stderr || '').toLowerCase();
  return lower.includes('not a git repository')
    || lower.includes('must be run in a work tree');
}

/** @param {unknown} stderr */
function isUnbornHeadStderr(stderr) {
  const lower = String(stderr || '').toLowerCase();
  return lower.includes('unknown revision') && lower.includes('path not in the working tree');
}

/**
 * Classify a non-zero or missing `git status --porcelain=v2 --branch` result
 * into `notARepoStatus()` vs `null`, falling back to `rev-parse` only when
 * stderr is not an explicit non-worktree error.
 * @param {string} root
 * @param {{ missing?: boolean, timedOut?: boolean, code?: number | null, stderr?: string }} porcelain
 * @param {typeof runGit} [run]
 */
async function resolvePorcelainFailureStatus(root, porcelain, run = runGit) {
  if (porcelain.missing) return notARepoStatus();
  if (isNotWorkTreeStderr(porcelain.stderr)) return notARepoStatus();
  if (!porcelain.timedOut) {
    const inside = await run(root, ['rev-parse', '--is-inside-work-tree']);
    if (inside.missing || inside.code !== 0 || inside.stdout.trim() !== 'true') {
      return notARepoStatus();
    }
  }
  return null;
}

/**
 * Parse `git status --porcelain=v2 --branch` stdout into branch metadata and
 * NTFS-filtered working tree paths.
 * @param {string} stdout
 */
function parsePorcelainV2Status(stdout) {
  /** @type {string | null} */
  let refName = null;
  /** @type {string | null} */
  let upstreamRef = null;
  let aheadCount = 0;
  let behindCount = 0;
  let sawAheadBehind = false;
  let hasWorkingTreeChanges = false;
  /** @type {Set<string>} */
  const changedFilesWithoutNumstat = new Set();

  for (const line of String(stdout || '').split(/\r?\n/g)) {
    if (line.startsWith('# branch.head ')) {
      const value = line.slice('# branch.head '.length).trim();
      refName = value.startsWith('(') ? null : value;
      continue;
    }
    if (line.startsWith('# branch.upstream ')) {
      const value = line.slice('# branch.upstream '.length).trim();
      upstreamRef = value.length > 0 ? value : null;
      continue;
    }
    if (line.startsWith('# branch.ab ')) {
      const parsed = parseBranchAb(line.slice('# branch.ab '.length).trim());
      aheadCount = parsed.ahead;
      behindCount = parsed.behind;
      sawAheadBehind = true;
      continue;
    }
    if (line.trim().length > 0 && !line.startsWith('#')) {
      const filePath = parsePorcelainV2Path(line);
      if (filePath && isNtfsReservedGitPath(filePath)) continue;
      hasWorkingTreeChanges = true;
      if (filePath) changedFilesWithoutNumstat.add(filePath);
    }
  }

  return {
    refName,
    upstreamRef,
    aheadCount,
    behindCount,
    sawAheadBehind,
    hasWorkingTreeChanges,
    changedFilesWithoutNumstat,
  };
}

/** @param {unknown} stdout */
function parseNumstatEntries(stdout) {
  /** @type {{ path: string, insertions: number, deletions: number }[]} */
  const entries = [];
  for (const line of String(stdout || '').split(/\r?\n/g)) {
    if (line.trim().length === 0) continue;
    const [addedRaw, deletedRaw, ...pathParts] = line.split('\t');
    const rawPath = pathParts.length > 1
      ? (pathParts.at(-1) ?? '').trim()
      : pathParts.join('\t').trim();
    if (rawPath.length === 0) continue;
    const added = addedRaw === '-' ? 0 : Number.parseInt(addedRaw ?? '0', 10);
    const deleted = deletedRaw === '-' ? 0 : Number.parseInt(deletedRaw ?? '0', 10);
    const renameArrowIndex = rawPath.indexOf(' => ');
    const normalizedPath = renameArrowIndex >= 0
      ? rawPath.slice(renameArrowIndex + ' => '.length).trim()
      : rawPath;
    entries.push({
      path: normalizedPath.length > 0 ? normalizedPath : rawPath,
      insertions: Number.isFinite(added) ? added : 0,
      deletions: Number.isFinite(deleted) ? deleted : 0,
    });
  }
  return entries;
}

/** @param {{ path: string, insertions: number, deletions: number }[]} rows */
function mergeNumstatMaps(rows) {
  /** @type {Map<string, { insertions: number, deletions: number }>} */
  const map = new Map();
  for (const entry of rows) {
    const existing = map.get(entry.path) ?? { insertions: 0, deletions: 0 };
    existing.insertions += entry.insertions;
    existing.deletions += entry.deletions;
    map.set(entry.path, existing);
  }
  return Array.from(map.entries()).map(([filePath, stat]) => ({
    path: filePath,
    insertions: stat.insertions,
    deletions: stat.deletions,
  }));
}

/**
 * @param {string} root
 * @param {typeof runGit} [run]
 */
async function readWorkingTreeNumstat(root, run = runGit) {
  const head = await run(root, ['diff', 'HEAD', '--numstat']);
  if (head.code === 0) return parseNumstatEntries(head.stdout);
  if (isUnbornHeadStderr(head.stderr)) {
    const [unstaged, staged] = await Promise.all([
      run(root, ['diff', '--numstat']),
      run(root, ['diff', '--cached', '--numstat']),
    ]);
    return mergeNumstatMaps([
      ...parseNumstatEntries(staged.stdout),
      ...parseNumstatEntries(unstaged.stdout),
    ]);
  }
  return parseNumstatEntries(head.stdout);
}

/**
 * @param {{ path: string, insertions: number, deletions: number }[]} numstatEntries
 * @param {Iterable<string>} porcelainPaths
 */
function buildWorkingTree(numstatEntries, porcelainPaths) {
  /** @type {Map<string, { insertions: number, deletions: number }>} */
  const fileStatMap = new Map();
  let insertions = 0;
  let deletions = 0;
  for (const entry of numstatEntries) {
    if (isNtfsReservedGitPath(entry.path)) continue;
    fileStatMap.set(entry.path, { insertions: entry.insertions, deletions: entry.deletions });
  }
  const files = Array.from(fileStatMap.entries()).map(([filePath, stat]) => {
    insertions += stat.insertions;
    deletions += stat.deletions;
    return { path: filePath, insertions: stat.insertions, deletions: stat.deletions };
  });
  for (const filePath of porcelainPaths) {
    if (fileStatMap.has(filePath) || isNtfsReservedGitPath(filePath)) continue;
    files.push({ path: filePath, insertions: 0, deletions: 0 });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { files, insertions, deletions };
}

module.exports = {
  isNtfsReservedGitPath,
  resolvePorcelainFailureStatus,
  parsePorcelainV2Status,
  readWorkingTreeNumstat,
  buildWorkingTree,
};
