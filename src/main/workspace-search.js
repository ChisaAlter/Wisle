const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { logicalRealpathSync } = require('./logical-realpath');
const { spawnTreeOptions } = require('../shared/process-tree');
const { gitChildEnv, killProcessTree, probeGitExecutable } = require('./git-exec');
const {
  isPathInside,
  hasGitDirSegment,
  hasGitMetadataTarget,
} = require('./workspace-authority');

const MAX_SEARCH_FILE_BYTES = 1024 * 1024;
const MAX_SEARCH_MATCHES = 500;
const MAX_SEARCH_LINE_CHARS = 240;
const SEARCH_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_SEARCH_DIRS = 500;
const MAX_SEARCH_DIRS_LIMIT = 5_000;
const DEFAULT_MAX_SEARCH_FILES = 500;
const MAX_SEARCH_FILES_LIMIT = 5_000;
const DEFAULT_MAX_SEARCH_ENTRIES = 20_000;
const MAX_SEARCH_ENTRIES_LIMIT = 100_000;
const NAME_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** @type {Map<string, { cancel: () => void }>} */
const activeSearches = new Map();

/** @param {string} message @param {string} [code] */
function fail(message, code) {
  return code ? { ok: false, code, message } : { ok: false, message };
}

/** @param {string} literal */
function escapeRegexLiteral(literal) {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Compile a JS RegExp for line matching in both Node walk and git grep verification.
 * @param {string} query
 * @param {{ caseSensitive: boolean, wholeWord: boolean, regex: boolean }} opts
 * @returns {{ ok: true, pattern: RegExp } | { ok: false, message: string }}
 */
function compileSearchRegex(query, opts) {
  const source = opts.regex ? query : escapeRegexLiteral(query);
  const wrapped = opts.wholeWord ? `\\b(?:${source})\\b` : source;
  const flags = opts.caseSensitive ? 'g' : 'gi';
  try {
    return { ok: true, pattern: new RegExp(wrapped, flags) };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : 'Invalid regular expression.' };
  }
}

/**
 * Trim a matching line to a bounded preview while preserving match position.
 * @param {string} lineText
 * @param {number} matchIndex
 * @param {number} matchLength
 */
function formatLinePreview(lineText, matchIndex, matchLength) {
  const clean = lineText.replace(/\r$/, '');
  if (clean.length <= MAX_SEARCH_LINE_CHARS) {
    return { preview: clean, column: matchIndex + 1, length: matchLength };
  }
  const half = Math.floor(MAX_SEARCH_LINE_CHARS / 2);
  let start = Math.max(0, matchIndex - half);
  const end = Math.min(clean.length, start + MAX_SEARCH_LINE_CHARS);
  if (end - start < MAX_SEARCH_LINE_CHARS) {
    start = Math.max(0, end - MAX_SEARCH_LINE_CHARS);
  }
  const prefix = start > 0 ? '…' : '';
  const suffix = end < clean.length ? '…' : '';
  const adjustedStart = Math.max(0, matchIndex - start) + prefix.length;
  const adjustedLen = Math.max(0, Math.min(matchLength, end - matchIndex));
  return {
    preview: `${prefix}${clean.slice(start, end)}${suffix}`,
    column: adjustedStart + 1,
    length: adjustedLen,
  };
}

/** @param {string} target */
async function pathExists(target) {
  try {
    await fs.promises.lstat(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Check whether `base` sits inside a Git worktree (has `.git` at `base` or an ancestor).
 * @param {string} base
 */
async function isInsideGitRepo(base) {
  let dir = base;
  while (true) {
    if (await pathExists(path.join(dir, '.git'))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/**
 * Parse a `git grep --null -n --column` output line.
 * @param {string} rawLine
 */
function parseGitGrepLine(rawLine) {
  const firstNull = rawLine.indexOf('\0');
  if (firstNull === -1) return null;
  const relPath = rawLine.slice(0, firstNull).replace(/\\/g, '/');
  const rest = rawLine.slice(firstNull + 1);
  const parts = rest.split('\0');
  if (parts.length >= 3 && /^\d+$/.test(parts[0]) && /^\d+$/.test(parts[1])) {
    const lineNum = Number.parseInt(parts[0], 10);
    const colNum = Number.parseInt(parts[1], 10);
    if (!Number.isFinite(lineNum) || lineNum < 1) return null;
    return { relPath, lineNum, colNum, lineText: parts.slice(2).join('\0') };
  }
  const colonMatch = /^(\d+):(\d+):(.*)$/.exec(rest);
  if (!colonMatch) return null;
  const lineNum = Number.parseInt(colonMatch[1], 10);
  const colNum = Number.parseInt(colonMatch[2], 10);
  if (!Number.isFinite(lineNum) || lineNum < 1) return null;
  return { relPath, lineNum, colNum, lineText: colonMatch[3] };
}

/**
 * Fast-path content search using `git grep` inside Git repositories.
 * @param {string} command
 * @param {string} base
 * @param {string} query
 * @param {{ caseSensitive: boolean, wholeWord: boolean, regex: boolean, maxMatches: number }} opts
 * @param {RegExp} jsRegex
 * @param {{ cancelled: boolean, onCancel: (fn: () => void) => void }} token
 */
function runGitGrep(command, base, query, opts, jsRegex, token) {
  return new Promise((resolve) => {
    const args = ['-C', base, 'grep', '-I', '-n', '--column', '--null', '--untracked', '--no-color'];
    if (!opts.caseSensitive) args.push('-i');
    if (opts.wholeWord) args.push('-w');
    if (opts.regex) args.push('-E');
    else args.push('-F');
    args.push('-e', query, '--', '.');

    const child = spawn(command, args, {
      windowsHide: true,
      env: gitChildEnv(),
      ...spawnTreeOptions(),
    });
    let settled = false;
    /** @type {Map<string, Array<{ line: number, column: number, length: number, preview: string }>>} */
    const byFile = new Map();
    /** @type {Map<string, boolean>} */
    const fileAllowedCache = new Map();
    let totalMatches = 0;
    let truncated = false;
    let remainder = '';

    /** @param {{ fallback: boolean, enoent: boolean, truncated?: boolean }} outcome */
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const results = [];
      for (const [filePath, matches] of byFile.entries()) {
        if (matches.length > 0) results.push({ path: filePath, matches });
      }
      resolve({
        fallback: outcome.fallback,
        enoent: outcome.enoent,
        results,
        totalMatches,
        truncated: Boolean(outcome.truncated ?? truncated),
      });
    };

    token.onCancel(() => {
      killProcessTree(child);
      finish({ fallback: false, enoent: false });
    });

    const timer = setTimeout(() => {
      killProcessTree(child);
      finish({ fallback: true, enoent: false });
    }, SEARCH_TIMEOUT_MS);

    child.on('error', (error) => {
      const code = /** @type {NodeJS.ErrnoException} */ (error)?.code;
      finish({ fallback: true, enoent: code === 'ENOENT' });
    });

    /** @param {string} relPath */
    const isFileWithinBounds = (relPath) => {
      const cached = fileAllowedCache.get(relPath);
      if (cached !== undefined) return cached;
      if (!relPath || hasGitDirSegment(relPath)) {
        fileAllowedCache.set(relPath, false);
        return false;
      }
      const abs = path.resolve(base, relPath);
      if (!isPathInside(base, abs)) {
        fileAllowedCache.set(relPath, false);
        return false;
      }
      try {
        const real = logicalRealpathSync(abs);
        if (!isPathInside(base, real) || hasGitDirSegment(path.relative(base, real)) || hasGitMetadataTarget(real)) {
          fileAllowedCache.set(relPath, false);
          return false;
        }
        const stat = fs.statSync(real);
        const allowed = stat.isFile() && stat.size <= MAX_SEARCH_FILE_BYTES;
        fileAllowedCache.set(relPath, allowed);
        return allowed;
      } catch {
        fileAllowedCache.set(relPath, false);
        return false;
      }
    };

    /** @param {string} rawLine */
    const processLine = (rawLine) => {
      if (!rawLine || token.cancelled || truncated) return;
      const parsed = parseGitGrepLine(rawLine);
      if (!parsed || !isFileWithinBounds(parsed.relPath)) return;
      jsRegex.lastIndex = 0;
      const firstMatch = jsRegex.exec(parsed.lineText);
      const matchIndex = firstMatch ? firstMatch.index : Math.max(0, parsed.colNum - 1);
      const matchLen = firstMatch ? firstMatch[0].length : query.length;
      const formatted = formatLinePreview(parsed.lineText, matchIndex, matchLen);
      let list = byFile.get(parsed.relPath);
      if (!list) {
        list = [];
        byFile.set(parsed.relPath, list);
      }
      list.push({
        line: parsed.lineNum,
        column: formatted.column,
        length: formatted.length,
        preview: formatted.preview,
      });
      totalMatches += 1;
      if (totalMatches >= opts.maxMatches) {
        truncated = true;
        killProcessTree(child);
      }
    };

    child.stdout.on('data', (chunk) => {
      if (token.cancelled || truncated) return;
      remainder += chunk.toString('utf8');
      let nl = remainder.indexOf('\n');
      while (nl !== -1) {
        processLine(remainder.slice(0, nl));
        remainder = remainder.slice(nl + 1);
        if (truncated || token.cancelled) break;
        nl = remainder.indexOf('\n');
      }
    });

    child.on('close', (code) => {
      if (remainder && !token.cancelled && !truncated) {
        processLine(remainder);
      }
      if (token.cancelled || truncated) {
        finish({ fallback: false, enoent: false, truncated });
        return;
      }
      if (code !== 0 && code !== 1) {
        finish({ fallback: true, enoent: false });
        return;
      }
      finish({ fallback: false, enoent: false });
    });
  });
}

/**
 * Scan one UTF-8 file's lines for matches up to the remaining budget.
 * @param {string} real
 * @param {RegExp} jsRegex
 * @param {number} remaining
 * @param {{ cancelled: boolean }} token
 * @param {(buf: Buffer) => boolean} looksBinary
 */
async function scanTextFile(real, jsRegex, remaining, token, looksBinary) {
  let buf;
  try {
    buf = await fs.promises.readFile(real);
  } catch {
    return { matches: [], truncated: false };
  }
  if (token.cancelled || looksBinary(buf)) return { matches: [], truncated: false };
  const lines = buf.toString('utf8').split('\n');
  /** @type {Array<{ line: number, column: number, length: number, preview: string }>} */
  const matches = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (token.cancelled) break;
    jsRegex.lastIndex = 0;
    const m = jsRegex.exec(lines[i]);
    if (!m) continue;
    const formatted = formatLinePreview(lines[i], m.index, m[0].length);
    matches.push({
      line: i + 1,
      column: formatted.column,
      length: formatted.length,
      preview: formatted.preview,
    });
    if (matches.length >= remaining) {
      return { matches, truncated: true };
    }
  }
  return { matches, truncated: false };
}

/**
 * Create a cancellation token registered under `searchId` if provided.
 * @param {string} searchId
 */
function createSearchToken(searchId) {
  if (searchId) cancelSearch(searchId);
  /** @type {Array<() => void>} */
  const cancelCallbacks = [];
  const token = {
    cancelled: false,
    /** @param {() => void} fn */
    onCancel(fn) {
      if (this.cancelled) fn();
      else cancelCallbacks.push(fn);
    },
  };
  const cancel = () => {
    if (token.cancelled) return;
    token.cancelled = true;
    for (const fn of cancelCallbacks.splice(0)) {
      try { fn(); } catch { /* ignore */ }
    }
  };
  if (searchId) activeSearches.set(searchId, { cancel });
  return { token, cancel };
}

/**
 * Cancel an in-flight content search by id.
 * @param {string} searchId
 */
function cancelSearch(searchId) {
  if (typeof searchId !== 'string' || !searchId) return { ok: true };
  const active = activeSearches.get(searchId);
  if (active) {
    activeSearches.delete(searchId);
    active.cancel();
  }
  return { ok: true };
}

/**
 * Parse and normalize search options.
 * @param {Record<string, unknown>} options
 */
function normalizeSearchOptions(options) {
  const query = typeof options?.query === 'string' ? options.query : '';
  const rawMax = typeof options?.maxMatches === 'number' && Number.isFinite(options.maxMatches)
    ? Math.floor(options.maxMatches)
    : MAX_SEARCH_MATCHES;
  return {
    query,
    caseSensitive: Boolean(options?.caseSensitive),
    wholeWord: Boolean(options?.wholeWord),
    regex: Boolean(options?.regex),
    maxMatches: Math.max(1, Math.min(rawMax, MAX_SEARCH_MATCHES)),
    searchId: typeof options?.searchId === 'string' ? options.searchId.trim() : '',
  };
}

/**
 * Normalize a file-name search query to match client picker semantics.
 * @param {unknown} raw
 */
function normalizeFileSearchQuery(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return trimmed.replace(/^[@./]+/, '').toLowerCase().replace(/\s+/g, '');
}

/** @typedef {{ cwd: string, auth: any, base: string, realBase: string, query: string, maxFiles: number, maxVisitedEntries: number, entriesVisited: number, files: string[], visitedDirs: Set<string>, queue: Array<{ relDir: string, absDir: string }> }} FileSearchContext */

/** @param {string} value @param {string} needle */
function matchesSubsequence(value, needle) {
  if (!needle) return true;
  const lower = value.toLowerCase();
  let qi = 0;
  for (let i = 0; i < lower.length; i += 1) {
    if (lower[i] !== needle[qi]) continue;
    qi += 1;
    if (qi === needle.length) return true;
  }
  return false;
}

/** @param {string} query @param {string} name @param {string} rel */
function matchesFileSearchQuery(query, name, rel) {
  return !query || matchesSubsequence(name, query) || matchesSubsequence(rel, query);
}

/** @param {unknown} raw @param {number} fallback @param {number} limit */
function clampSearchLimit(raw, fallback, limit) {
  const value = typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : fallback;
  return Math.max(1, Math.min(value, limit));
}

/**
 * Parse and normalize bounded file-walk search options.
 * @param {Record<string, unknown>} options
 */
function normalizeFileSearchOptions(options) {
  return {
    query: normalizeFileSearchQuery(options?.query),
    maxDirs: clampSearchLimit(options?.maxDirs, DEFAULT_MAX_SEARCH_DIRS, MAX_SEARCH_DIRS_LIMIT),
    maxFiles: clampSearchLimit(options?.maxFiles, DEFAULT_MAX_SEARCH_FILES, MAX_SEARCH_FILES_LIMIT),
    maxVisitedEntries: clampSearchLimit(options?.maxVisitedEntries, DEFAULT_MAX_SEARCH_ENTRIES, MAX_SEARCH_ENTRIES_LIMIT),
    timeoutMs: clampSearchLimit(options?.timeoutMs, SEARCH_TIMEOUT_MS, SEARCH_TIMEOUT_MS),
    searchId: typeof options?.searchId === 'string' ? options.searchId.trim() : '',
  };
}

/**
 * Build the `searchContent` and `searchFiles` functions wired to `workspace-fs` confinement helpers.
 * @param {{
 *   asCwd: (cwd: string) => string | null,
 *   authority: () => any,
 *   canonicalInside: (cwd: string, lexical: string, auth: any, base: string) => Promise<string | null>,
 *   entryRelativePath: (dir: string, name: string) => string,
 *   looksBinary: (buf: Buffer) => boolean,
 *   matchGitIgnoredInProcess: (input: any) => Promise<{ handled: boolean, ignored?: Set<string> }>,
 *   gitIgnoredSet?: (cwd: string, relPaths: string[], options?: { signal?: AbortSignal }) => Promise<{ ignored: Set<string>, gitMissing: boolean }>,
 * }} deps
 */
function createWorkspaceSearcher(deps) {
  const {
    asCwd,
    authority,
    canonicalInside,
    entryRelativePath,
    looksBinary,
    matchGitIgnoredInProcess,
    gitIgnoredSet,
  } = deps;

  /**
   * Bounded Node.js directory walk fallback when outside Git or when git grep is unavailable.
   * @param {string} cwd
   * @param {string} base
   * @param {RegExp} jsRegex
   * @param {number} maxMatches
   * @param {{ cancelled: boolean }} token
   */
  async function walkSearchContent(cwd, base, jsRegex, maxMatches, token) {
    /** @type {Array<{ path: string, matches: Array<{ line: number, column: number, length: number, preview: string }> }>} */
    const results = [];
    let totalMatches = 0;
    let truncated = false;
    const visitedDirs = new Set([base]);
    const auth = authority();

    /** @param {string} relDir @param {string} absDir */
    const readVisibleEntries = async (relDir, absDir) => {
      let entries;
      try {
        entries = await fs.promises.readdir(absDir, { withFileTypes: true });
      } catch {
        return [];
      }
      const candidates = entries.filter((entry) => entry.name !== '.git');
      if (candidates.length === 0) return [];
      const relPaths = candidates.map((entry) => entryRelativePath(relDir, entry.name));
      const fast = await matchGitIgnoredInProcess({
        cwd,
        relativePath: relDir,
        target: absDir,
        realTarget: absDir,
        candidates,
        relPaths,
      });
      const ignored = (fast.handled && fast.ignored) ? fast.ignored : new Set();
      return candidates
        .map((entry, idx) => ({ entry, rel: relPaths[idx] }))
        .filter(({ rel }) => !ignored.has(rel))
        .sort((a, b) => NAME_COLLATOR.compare(a.entry.name, b.entry.name));
    };

    /** @param {string} relDir @param {string} absDir */
    const visitDir = async (relDir, absDir) => {
      if (token.cancelled || truncated) return;
      const sorted = await readVisibleEntries(relDir, absDir);
      for (const { entry, rel } of sorted) {
        if (token.cancelled || truncated) return;
        if (hasGitDirSegment(rel)) continue;
        const real = await canonicalInside(cwd, path.join(absDir, entry.name), auth, base);
        if (!real) continue;
        let stat;
        try { stat = await fs.promises.stat(real); } catch { continue; }
        if (stat.isDirectory()) {
          if (visitedDirs.has(real)) continue;
          visitedDirs.add(real);
          await visitDir(rel, real);
          continue;
        }
        if (!stat.isFile() || stat.size > MAX_SEARCH_FILE_BYTES) continue;
        const scanned = await scanTextFile(real, jsRegex, maxMatches - totalMatches, token, looksBinary);
        if (scanned.matches.length > 0) {
          results.push({ path: rel, matches: scanned.matches });
          totalMatches += scanned.matches.length;
        }
        if (scanned.truncated || totalMatches >= maxMatches) truncated = true;
      }
    };

    await visitDir('', base);
    return { results, totalMatches, truncated };
  }

  /**
   * Try `git grep` fast path when inside a Git repository.
   * @param {string} base
   * @param {ReturnType<typeof normalizeSearchOptions>} opts
   * @param {RegExp} pattern
   * @param {{ cancelled: boolean, onCancel: (fn: () => void) => void }} token
   */
  async function tryGitGrep(base, opts, pattern, token) {
    if (!(await isInsideGitRepo(base)) || token.cancelled) return null;
    let res = await runGitGrep('git', base, opts.query, opts, pattern, token);
    if (res.enoent && !token.cancelled) {
      const fallbackGit = probeGitExecutable();
      if (fallbackGit) {
        res = await runGitGrep(fallbackGit, base, opts.query, opts, pattern, token);
      }
    }
    return res.fallback ? null : res;
  }

  /**
   * Search workspace text files for content matches.
   * @param {string} cwd
   * @param {Record<string, unknown>} [options]
   */
  async function searchContent(cwd, options = {}) {
    const base = asCwd(cwd);
    if (!base) return fail('Path is outside the workspace.', 'workspace/outside');
    const opts = normalizeSearchOptions(options);
    if (opts.query.trim() === '') {
      return { ok: true, results: [], totalMatches: 0, truncated: false };
    }
    const compiled = compileSearchRegex(opts.query, opts);
    if (!compiled.ok) return fail(compiled.message, 'search/invalid-regex');

    const { token, cancel } = createSearchToken(opts.searchId);
    try {
      const gitRes = await tryGitGrep(base, opts, compiled.pattern, token);
      if (gitRes) {
        return {
          ok: true,
          results: gitRes.results,
          totalMatches: gitRes.totalMatches,
          truncated: gitRes.truncated,
          ...(token.cancelled ? { cancelled: true } : {}),
        };
      }
      if (token.cancelled) {
        return { ok: true, results: [], totalMatches: 0, truncated: false, cancelled: true };
      }
      const walked = await walkSearchContent(cwd, base, compiled.pattern, opts.maxMatches, token);
      return {
        ok: true,
        results: walked.results,
        totalMatches: walked.totalMatches,
        truncated: walked.truncated,
        ...(token.cancelled ? { cancelled: true } : {}),
      };
    } finally {
      if (opts.searchId && activeSearches.get(opts.searchId)?.cancel === cancel) {
        activeSearches.delete(opts.searchId);
      }
    }
  }

  /**
   * Read a directory, filter `.git`/`.gitignore`, and sort dirs before files.
   * @param {string} cwd @param {string} realCwd @param {string} relDir @param {string} absDir
   * @param {{ cancelled: boolean }} token @param {AbortSignal} signal
   * @returns {Promise<Array<{ entry: fs.Dirent, rel: string }>>}
   */
  async function listVisibleDirEntries(cwd, realCwd, relDir, absDir, token, signal) {
    if (token.cancelled || signal.aborted) return [];
    let entries;
    try {
      entries = await fs.promises.readdir(absDir, { withFileTypes: true });
    } catch {
      return [];
    }
    if (token.cancelled || signal.aborted) return [];

    const candidates = entries.filter((entry) => entry.name.toLowerCase() !== '.git');
    if (candidates.length === 0) return [];

    const relPaths = candidates.map((entry) => entryRelativePath(relDir, entry.name));
    const fast = await matchGitIgnoredInProcess({
      cwd,
      realCwd,
      relativePath: relDir,
      target: absDir,
      realTarget: absDir,
      candidates,
      relPaths,
    });
    if (token.cancelled || signal.aborted) return [];
    let ignored;
    if (fast.handled && fast.ignored) {
      ignored = fast.ignored;
    } else if (typeof gitIgnoredSet === 'function') {
      const fallback = await gitIgnoredSet(cwd, relPaths, { signal });
      ignored = fallback.gitMissing ? new Set() : fallback.ignored;
    } else {
      ignored = new Set();
    }
    if (token.cancelled || signal.aborted) return [];

    return candidates
      .map((entry, idx) => ({ entry, rel: relPaths[idx] }))
      .filter(({ rel }) => !ignored.has(rel))
      .sort((a, b) => {
        const aDir = a.entry.isDirectory();
        const bDir = b.entry.isDirectory();
        if (aDir !== bDir) return aDir ? -1 : 1;
        return NAME_COLLATOR.compare(a.entry.name, b.entry.name);
      });
  }

  /**
   * Process one entry during `searchFiles`: pre-filter plain files by query before
   * canonicalization/stat, enqueue subdirectories with cycle protection, and collect matches.
   * @param {FileSearchContext} ctx @param {string} absDir @param {fs.Dirent} entry @param {string} rel
   * @returns {Promise<boolean>}
   */
  async function visitFileSearchEntry(ctx, absDir, entry, rel) {
    if (hasGitDirSegment(rel)) return false;
    const isPlainFile = entry.isFile() && !entry.isSymbolicLink();
    if (isPlainFile && !matchesFileSearchQuery(ctx.query, entry.name, rel)) return false;
    const real = await canonicalInside(ctx.cwd, path.join(absDir, entry.name), ctx.auth, ctx.base);
    if (!real) return false;
    let stat;
    try {
      stat = await fs.promises.stat(real);
    } catch {
      return false;
    }
    if (stat.isDirectory()) {
      if (!ctx.visitedDirs.has(real)) {
        ctx.visitedDirs.add(real);
        ctx.queue.push({ relDir: rel, absDir: real });
      }
      return false;
    }
    if (!stat.isFile()) return false;
    if (!isPlainFile && !matchesFileSearchQuery(ctx.query, entry.name, rel)) return false;
    if (ctx.files.length >= ctx.maxFiles) return true;
    ctx.files.push(rel);
    return false;
  }

  /**
   * Scan one directory's visible entries while enforcing timeout and visited-entry caps.
   * @param {FileSearchContext} ctx @param {{ relDir: string, absDir: string }} current
   * @param {{ cancelled: boolean }} token @param {AbortSignal} signal @param {() => boolean} isTimedOut
   * @returns {Promise<boolean>}
   */
  async function scanFileSearchDir(ctx, current, token, signal, isTimedOut) {
    const visible = await listVisibleDirEntries(ctx.cwd, ctx.realBase, current.relDir, current.absDir, token, signal);
    if (isTimedOut()) return true;
    for (const { entry, rel } of visible) {
      if (token.cancelled) return false;
      if (isTimedOut() || ctx.entriesVisited >= ctx.maxVisitedEntries) return true;
      ctx.entriesVisited += 1;
      if (await visitFileSearchEntry(ctx, current.absDir, entry, rel)) return true;
    }
    return false;
  }

  /**
   * Bounded BFS file-name walk honoring `.gitignore`, workspace authority,
   * `.git` confinement, visited-entry cap, and total timeout (`SEARCH_TIMEOUT_MS`).
   * @param {string} cwd
   * @param {Record<string, unknown>} [options]
   */
  async function searchFiles(cwd, options = {}) {
    const auth = authority();
    const base = asCwd(cwd);
    if (!base) return fail('Path is outside the workspace.', 'workspace/outside');
    const realBase = await canonicalInside(cwd, base, auth, base);
    if (!realBase) return fail('Path is outside the workspace.', 'workspace/outside');

    const opts = normalizeFileSearchOptions(options);
    const { token, cancel } = createSearchToken(opts.searchId);
    const abortController = new AbortController();
    token.onCancel(() => { abortController.abort(); });
    let timedOut = false;
    const deadline = Date.now() + opts.timeoutMs;
    const isTimedOut = () => timedOut || Date.now() >= deadline;
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      abortController.abort();
    }, opts.timeoutMs);

    /** @type {FileSearchContext} */
    const ctx = {
      cwd,
      auth,
      base,
      realBase,
      query: opts.query,
      maxFiles: opts.maxFiles,
      maxVisitedEntries: opts.maxVisitedEntries,
      entriesVisited: 0,
      files: [],
      visitedDirs: new Set([realBase]),
      queue: [{ relDir: '', absDir: realBase }],
    };
    let truncated = false;
    let dirsVisited = 0;

    try {
      while (ctx.queue.length > 0 && !token.cancelled && !truncated) {
        if (isTimedOut() || dirsVisited >= opts.maxDirs || ctx.entriesVisited >= opts.maxVisitedEntries) {
          truncated = true;
          break;
        }
        const current = ctx.queue.shift();
        if (!current) break;
        dirsVisited += 1;
        if (await scanFileSearchDir(ctx, current, token, abortController.signal, isTimedOut)) {
          truncated = true;
        }
      }

      return {
        ok: true,
        files: ctx.files,
        truncated,
        ...(token.cancelled ? { cancelled: true } : {}),
      };
    } finally {
      clearTimeout(timeoutTimer);
      if (opts.searchId && activeSearches.get(opts.searchId)?.cancel === cancel) {
        activeSearches.delete(opts.searchId);
      }
    }
  }

  return { searchFiles, searchContent, cancelSearch };
}

module.exports = {
  createWorkspaceSearcher,
};
