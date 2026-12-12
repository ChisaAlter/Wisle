'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { logicalRealpathSync } = require('./logical-realpath');

const MAX_CACHE_ENTRIES = 256;
const MAX_DOUBLE_STAR_SEGMENTS = 4;
const CONFIG_ESCAPES = /** @type {Record<string, string>} */ ({ n: '\n', t: '\t', b: '\b', '"': '"', '\\': '\\' });

/**
 * @typedef {{ mtimeMs: number, ctimeMs: number, size: number, ino: number }} StatSig
 * @typedef {{ idx: number, negated: boolean }} RuleOutcome
 * @typedef {{ any: RuleOutcome | null, dir: RuleOutcome | null }} RuleSlot
 * @typedef {{ idx: number, negated: boolean, dirOnly: boolean, regex: RegExp, body: string }} IndexedRule
 * @typedef {{ prefilter: RegExp | null, rules: IndexedRule[] }} RuleBucket
 * @typedef {{
 *   unsupported: false,
 *   hasRules: boolean,
 *   ignoreCase: boolean,
 *   literalRules: Map<string, RuleSlot>,
 *   extRules: Map<string, RuleSlot>,
 *   unanchoredBucket: RuleBucket,
 *   anchoredByFirstSeg: Map<string, RuleBucket>,
 *   anchoredBucket: RuleBucket,
 * }} CompiledRuleIndex
 * @typedef {{ unsupported: true } | CompiledRuleIndex} CompiledIgnoreFile
 * @typedef {{ hasInclude: boolean, invalid: boolean, entries: Array<[string, string | null]> }} ParsedGitConfig
 * @typedef {{ ignoreCase: boolean, excludesFileRaw: string | undefined, bare: boolean, worktree: string | undefined, worktreeConfig: boolean }} ConfigState
 * @typedef {{ kind: 'none' } | { kind: 'fallback' } | { kind: 'repo', gitDir: string, commonDir: string, workTreeRoot: string, hasExplicitWorkTree: boolean }} GitContext
 * @typedef {{ baseRel: string, depth: number, index: CompiledRuleIndex }} RuleLayer
 */

/** @type {Map<string, { sig: StatSig, value: ParsedGitConfig }>} */
const configFileCache = new Map();
/** @type {Map<string, { sig: StatSig, value: CompiledIgnoreFile }>} */
const ignoreFileCache = new Map();
/** @type {Map<string, { sig: StatSig, value: { gitDir: string, commonDir: string } | null }>} */
const gitDirEntryCache = new Map();
/** @type {{ key: string, paths: string[] } | null} */
let systemConfigCache = null;

/** @param {string} s */
const isAscii = (s) => !/[^\x00-\x7F]/.test(s);
/** @param {StatSig} a @param {StatSig} b */
const sigMatches = (a, b) => a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.size === b.size && a.ino === b.ino;
/** @template T @param {Map<string, T>} cache @param {string} key @param {T} entry */
function setBoundedCache(cache, key, entry) {
  cache.delete(key);
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, entry);
}

/** @param {string} p */
const pathForCompare = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
/** @param {unknown} err */
const isMissingErr = (err) => ['ENOENT', 'ENOTDIR'].includes(/** @type {NodeJS.ErrnoException} */ (err)?.code || '');
/** @param {string} root @param {string} candidate */
const isSameOrInside = (root, candidate) => {
  const rel = path.relative(pathForCompare(root), pathForCompare(candidate));
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
};
/** @param {string} target */
const canonicalizeExisting = (target) => { try { return logicalRealpathSync(target); } catch { return null; } };
/** @param {string} str @param {number} endIdx */
function countTrailingSlashes(str, endIdx) {
  let n = 0;
  for (let i = endIdx - 1; i >= 0 && str[i] === '\\'; i -= 1) n += 1;
  return n;
}
/** @param {NodeJS.ProcessEnv} env @param {string} name */
const xdgGitPath = (env, name) => {
  const xdg = env.XDG_CONFIG_HOME || (os.homedir() ? path.join(os.homedir(), '.config') : '');
  return xdg ? path.join(xdg, 'git', name) : '';
};
/** @param {string} filePath @returns {Promise<{ stat: fs.Stats | null, error: boolean }>} */
async function statFileOrNull(filePath) {
  try { return { stat: await fs.promises.stat(filePath), error: false }; } catch (err) {
    return { stat: null, error: !isMissingErr(err) };
  }
}

/** @template T @param {Map<string, { sig: StatSig, value: T }>} cache @param {string} key @param {string} filePath @param {(text: string) => T} parser @returns {Promise<{ value: T | null, error: boolean }>} */
async function readParsedCached(cache, key, filePath, parser) {
  const probed = await statFileOrNull(filePath);
  if (probed.error) return { value: null, error: true };
  if (!probed.stat?.isFile()) { cache.delete(key); return { value: null, error: false }; }
  const sig = { mtimeMs: probed.stat.mtimeMs, ctimeMs: probed.stat.ctimeMs, size: probed.stat.size, ino: probed.stat.ino };
  const hit = cache.get(key);
  if (hit && sigMatches(hit.sig, sig)) return { value: hit.value, error: false };
  try {
    const value = parser(await fs.promises.readFile(filePath, 'utf8'));
    setBoundedCache(cache, key, { sig, value });
    return { value, error: false };
  } catch (err) {
    cache.delete(key);
    return { value: null, error: !isMissingErr(err) };
  }
}

/** @param {string} commonDir @param {NodeJS.ProcessEnv} env */
async function hasGitStore(commonDir, env) {
  const [obj, refs, rt] = await Promise.all([
    env.GIT_OBJECT_DIRECTORY ? Promise.resolve(null) : statFileOrNull(path.join(commonDir, 'objects')),
    statFileOrNull(path.join(commonDir, 'refs')),
    statFileOrNull(path.join(commonDir, 'reftable')),
  ]);
  if (obj && (obj.error || !obj.stat?.isDirectory())) return false;
  return Boolean((!refs.error && refs.stat?.isDirectory()) || (!rt.error && rt.stat?.isDirectory()));
}
/** @param {string} dotGitPath @param {boolean} parentCanonical @param {fs.Stats} lstat */
async function resolveDotGitPath(dotGitPath, parentCanonical, lstat) {
  if (lstat.isDirectory()) return parentCanonical ? dotGitPath : canonicalizeExisting(dotGitPath);
  const stat = lstat.isSymbolicLink() ? (await statFileOrNull(dotGitPath)).stat : lstat;
  if (stat?.isDirectory()) return canonicalizeExisting(dotGitPath);
  if (!stat?.isFile()) return null;
  try {
    const m = /^gitdir:[ \t]*(.+?)[ \t]*$/.exec((await fs.promises.readFile(dotGitPath, 'utf8')).split(/\r?\n/, 1)[0]);
    return m ? canonicalizeExisting(path.resolve(path.dirname(dotGitPath), m[1])) : null;
  } catch { return null; }
}
/** @param {string} dotGitPath @param {NodeJS.ProcessEnv} env @param {boolean} parentCanonical */
async function resolveGitDirEntry(dotGitPath, env, parentCanonical) {
  const cacheKey = `${dotGitPath}\0${env.GIT_OBJECT_DIRECTORY || ''}\0${parentCanonical ? '1' : '0'}`;
  let lstat;
  try {
    lstat = await fs.promises.lstat(dotGitPath);
  } catch {
    gitDirEntryCache.delete(cacheKey);
    return null;
  }
  const sig = { mtimeMs: lstat.mtimeMs, ctimeMs: lstat.ctimeMs, size: lstat.size, ino: lstat.ino };
  const hit = gitDirEntryCache.get(cacheKey);
  if (hit && sigMatches(hit.sig, sig)) return hit.value;
  const gitDir = await resolveDotGitPath(dotGitPath, parentCanonical, lstat);
  if (!gitDir) {
    setBoundedCache(gitDirEntryCache, cacheKey, { sig, value: null });
    return null;
  }
  const [commonRel, head, ownStore] = await Promise.all([
    fs.promises.readFile(path.join(gitDir, 'commondir'), 'utf8').catch(() => ''),
    statFileOrNull(path.join(gitDir, 'HEAD')),
    hasGitStore(gitDir, env),
  ]);
  /** @type {{ gitDir: string, commonDir: string } | null} */
  let value = null;
  if (!head.error && head.stat?.isFile()) {
    const trimmed = commonRel.trim();
    if (!trimmed) {
      value = ownStore ? { gitDir, commonDir: gitDir } : null;
    } else {
      const commonDir = canonicalizeExisting(path.resolve(gitDir, trimmed)) || gitDir;
      value = (await hasGitStore(commonDir, env)) ? { gitDir, commonDir } : null;
    }
  }
  setBoundedCache(gitDirEntryCache, cacheKey, { sig, value });
  return value;
}

/** @param {string} realCwd @param {string} realTarget @param {boolean | undefined} targetHasDotGit */
async function hasNestedDotGit(realCwd, realTarget, targetHasDotGit) {
  const stopKey = pathForCompare(realCwd);
  /** @type {string[]} */
  const dirs = [];
  for (let dir = realTarget; pathForCompare(dir) !== stopKey; ) {
    if (dir === realTarget) {
      if (targetHasDotGit === true) return true;
      if (targetHasDotGit !== false) dirs.push(dir);
    } else {
      dirs.push(dir);
    }
    const parent = path.dirname(dir);
    if (parent === dir) return true;
    dir = parent;
  }
  if (dirs.length === 0) return false;
  const hits = await Promise.all(
    dirs.map((d) => fs.promises.lstat(path.join(d, '.git')).then(() => true, () => false)),
  );
  return hits.some(Boolean);
}
/** @param {string} cwd @param {string} realTarget @param {NodeJS.ProcessEnv} env @param {string | undefined} realCwdOpt @param {boolean | undefined} targetHasDotGit @returns {Promise<GitContext>} */
async function resolveGitContext(cwd, realTarget, env, realCwdOpt, targetHasDotGit) {
  const realCwd = realCwdOpt || canonicalizeExisting(cwd);
  if (!realCwd) return { kind: 'fallback' };
  const insideCwd = isSameOrInside(realCwd, realTarget);
  if (insideCwd && await hasNestedDotGit(realCwd, realTarget, targetHasDotGit)) return { kind: 'fallback' };
  if (typeof env.GIT_DIR === 'string' && env.GIT_DIR) {
    const info = await resolveGitDirEntry(path.resolve(cwd, env.GIT_DIR), env, false);
    if (!info) return { kind: 'none' };
    const envWt = typeof env.GIT_WORK_TREE === 'string' && env.GIT_WORK_TREE ? env.GIT_WORK_TREE : '';
    const rawRoot = envWt ? path.resolve(cwd, envWt) : path.resolve(cwd);
    const workTreeRoot = canonicalizeExisting(rawRoot) || rawRoot;
    return isSameOrInside(workTreeRoot, realTarget)
      ? { kind: 'repo', gitDir: info.gitDir, commonDir: info.commonDir, workTreeRoot, hasExplicitWorkTree: Boolean(envWt) }
      : { kind: 'fallback' };
  }
  if (!insideCwd) return { kind: 'fallback' };
  const targetKey = targetHasDotGit === false ? pathForCompare(realTarget) : '';
  for (let dir = realCwd; ; dir = path.dirname(dir)) {
    if (!targetKey || pathForCompare(dir) !== targetKey) {
      const info = await resolveGitDirEntry(path.join(dir, '.git'), env, true);
      if (info) return { kind: 'repo', gitDir: info.gitDir, commonDir: info.commonDir, workTreeRoot: dir, hasExplicitWorkTree: false };
    }
    if (path.dirname(dir) === dir) return { kind: 'none' };
  }
}
/** @param {string | null} value */
function parseGitBool(value) {
  if (value === null) return true;
  const s = value.trim().toLowerCase();
  if (/^(?:true|yes|on)$/.test(s)) return true;
  if (/^(?:false|no|off|)$/.test(s)) return false;
  return /^[+-]?\d+$/.test(s) ? Number(s) !== 0 : null;
}
/** @param {string} raw */
function parseGitConfigValue(raw) {
  let out = ''; let inQuote = false; let pending = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (!inQuote && (ch === '#' || ch === ';')) break;
    if (ch === '"') { out += pending; pending = ''; inQuote = !inQuote; }
    else if (ch === '\\') {
      const mapped = i + 1 < raw.length ? CONFIG_ESCAPES[raw[++i]] : undefined;
      if (mapped === undefined) return { value: '', invalid: true };
      out += pending + mapped; pending = '';
    } else if (!inQuote && (ch === ' ' || ch === '\t')) { if (out) pending += ch; }
    else { out += pending + ch; pending = ''; }
  }
  return { value: out, invalid: inQuote };
}
/** @param {string} text @returns {ParsedGitConfig} */
function parseGitConfigText(text) {
  const lines = (text.startsWith('\uFEFF') ? text.slice(1) : text).split(/\r?\n/);
  /** @type {Array<[string, string | null]>} */
  const entries = [];
  let section = '';
  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i].trimStart();
    while (line.endsWith('\\') && i + 1 < lines.length && countTrailingSlashes(line, line.length) % 2 === 1) line = line.slice(0, -1) + lines[++i];
    if (!line || line[0] === '#' || line[0] === ';') continue;
    if (line[0] === '[') {
      const m = /^\[\s*([A-Za-z0-9-]+)(?:\s+"(?:[^"\\]|\\.)*"|\.[A-Za-z0-9-]+)?\s*\]/.exec(line);
      if (!m) return { hasInclude: false, invalid: true, entries };
      section = m[1].toLowerCase();
      if (section === 'include' || section === 'includeif') return { hasInclude: true, invalid: false, entries };
      continue;
    }
    if (section !== 'core' && section !== 'extensions') continue;
    const eq = line.indexOf('=');
    const key = (eq === -1 ? line.replace(/[#;].*$/, '') : line.slice(0, eq)).trim().toLowerCase();
    if (eq === -1) { entries.push([`${section}.${key}`, null]); continue; }
    const decoded = parseGitConfigValue(line.slice(eq + 1));
    if (decoded.invalid) return { hasInclude: false, invalid: true, entries };
    entries.push([`${section}.${key}`, decoded.value]);
  }
  return { hasInclude: false, invalid: false, entries };
}
/** @param {ConfigState} state @param {string} fullKey @param {string | null} val */
function applyConfigKey(state, fullKey, val) {
  if (fullKey === 'include.path' || fullKey.startsWith('includeif.')) return true;
  if (fullKey === 'core.ignorecase' || fullKey === 'core.bare' || fullKey === 'extensions.worktreeconfig') {
    const flag = parseGitBool(val);
    if (flag === null) return true;
    if (fullKey === 'core.ignorecase') state.ignoreCase = flag;
    else if (fullKey === 'core.bare') state.bare = flag;
    else state.worktreeConfig = flag;
  } else if (fullKey === 'core.excludesfile') state.excludesFileRaw = val ?? '';
  else if (fullKey === 'core.worktree') state.worktree = val ?? '';
  return false;
}
/** @param {ConfigState} state @param {NodeJS.ProcessEnv} env */
function applyEnvGitConfig(state, env) {
  if (env.GIT_CONFIG_PARAMETERS) return true;
  if (!env.GIT_CONFIG_COUNT) return false;
  const count = Number.parseInt(env.GIT_CONFIG_COUNT, 10);
  if (!Number.isInteger(count) || count < 0) return true;
  for (let i = 0; i < count; i += 1) {
    if (applyConfigKey(state, String(env[`GIT_CONFIG_KEY_${i}`] || '').toLowerCase(), String(env[`GIT_CONFIG_VALUE_${i}`] || ''))) return true;
  }
  return false;
}
/** @param {string | undefined} raw @param {NodeJS.ProcessEnv} env @returns {{ fallback: true } | { fallback: false, path: string | null }} */
function resolveExcludesFilePath(raw, env) {
  if (raw === undefined) return { fallback: false, path: xdgGitPath(env, 'ignore') || null };
  if (raw === '') return { fallback: false, path: null };
  let expanded = raw;
  if (raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')) {
    const home = os.homedir();
    if (!home) return { fallback: true };
    expanded = raw.length === 1 ? home : path.join(home, raw.slice(2));
  } else if (raw.startsWith('~')) return { fallback: true };
  return path.isAbsolute(expanded) ? { fallback: false, path: expanded } : { fallback: true };
}
/** @param {NodeJS.ProcessEnv} env */
function discoverWindowsGitSystemConfigs(env) {
  const pathEnv = env.PATH || env.Path || '';
  const programData = env.PROGRAMDATA || env.ProgramData || 'C:\\ProgramData';
  const key = `${programData}\0${pathEnv}`;
  if (systemConfigCache && systemConfigCache.key === key) return systemConfigCache.paths;
  const seen = new Set();
  /** @type {string[]} */
  const found = [];
  /** @param {string} p */
  const add = (p) => { const k = pathForCompare(p); if (!seen.has(k)) { seen.add(k); found.push(p); } };
  add(path.join(programData, 'Git', 'config'));
  for (const rawEntry of pathEnv.split(path.delimiter)) {
    const dir = rawEntry.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    const exe = path.join(dir, 'git.exe');
    if (!fs.existsSync(exe)) continue;
    const realDir = path.dirname(canonicalizeExisting(exe) || exe);
    for (const rel of [['..', 'etc', 'gitconfig'], ['..', '..', 'etc', 'gitconfig']]) {
      const cfg = path.resolve(realDir, ...rel);
      if (fs.existsSync(cfg)) add(cfg);
    }
    break;
  }
  return (systemConfigCache = { key, paths: found }).paths;
}
/** @param {NodeJS.ProcessEnv} env */
function systemGitConfigPaths(env) {
  if (env.GIT_CONFIG_NOSYSTEM === '1') return [];
  if (env.GIT_CONFIG_SYSTEM !== undefined) return env.GIT_CONFIG_SYSTEM ? [env.GIT_CONFIG_SYSTEM] : [];
  return process.platform === 'win32' ? discoverWindowsGitSystemConfigs(env) : ['/etc/gitconfig'];
}
/** @param {string} gitDir @param {string} commonDir @param {boolean} hasExplicitWorkTree @param {NodeJS.ProcessEnv} env */
async function loadGitIgnoreConfig(gitDir, commonDir, hasExplicitWorkTree, env) {
  const globalPaths = env.GIT_CONFIG_GLOBAL !== undefined
    ? (env.GIT_CONFIG_GLOBAL ? [env.GIT_CONFIG_GLOBAL] : [])
    : [xdgGitPath(env, 'config'), os.homedir() ? path.join(os.homedir(), '.gitconfig') : ''].filter(Boolean);
  const paths = [...systemGitConfigPaths(env), ...globalPaths, path.join(commonDir, 'config')];
  const loaded = await Promise.all(paths.map((p) => readParsedCached(configFileCache, p, p, parseGitConfigText)));
  // Git defaults ignore_case to false when unset; `git init` writes `ignorecase = true` into `.git/config`.
  /** @type {ConfigState} */
  const state = { ignoreCase: false, excludesFileRaw: undefined, bare: false, worktree: undefined, worktreeConfig: false };
  /** @param {{ value: ParsedGitConfig | null, error: boolean }} item */
  const merge = (item) => item.error || Boolean(item.value && (item.value.hasInclude || item.value.invalid || item.value.entries.some(([k, v]) => applyConfigKey(state, k, v))));
  if (loaded.some(merge)) return { fallback: /** @type {const} */ (true) };
  if (state.worktreeConfig) {
    const wtFile = path.join(gitDir, 'config.worktree');
    if (merge(await readParsedCached(configFileCache, wtFile, wtFile, parseGitConfigText))) return { fallback: /** @type {const} */ (true) };
  }
  if (applyEnvGitConfig(state, env) || (!hasExplicitWorkTree && (state.bare || state.worktree))) return { fallback: /** @type {const} */ (true) };
  const excludes = resolveExcludesFilePath(state.excludesFileRaw, env);
  return excludes.fallback ? { fallback: /** @type {const} */ (true) } : { fallback: /** @type {const} */ (false), ignoreCase: state.ignoreCase, excludesFile: excludes.path };
}

/** @param {string} ch */
const escapeRegExpChar = (ch) => (/[\\^$.*+?()[\]{}|/]/.test(ch) ? `\\${ch}` : ch);
/** @param {string} seg @param {number} i @param {number} bodyLen */
function readClassChar(seg, i, bodyLen) {
  const ch = seg[i];
  if (ch === '\\') return i + 1 >= seg.length ? null : { text: /[\\\]\-^]/.test(seg[i + 1]) ? `\\${seg[i + 1]}` : seg[i + 1], next: i + 2 };
  if (ch === '-') return { text: bodyLen === 0 || seg[i + 1] === ']' ? '\\-' : '-', next: i + 1 };
  return { text: ch === '^' ? '\\^' : ch, next: i + 1 };
}
/** @param {string} seg @param {number} start @returns {{ unsupported: true } | { unsupported: false, regex: string, nextIndex: number }} */
function compileCharClass(seg, start) {
  let i = start + 1;
  const negated = i < seg.length && (seg[i] === '!' || seg[i] === '^');
  if (negated) i += 1;
  let body = '';
  if (i < seg.length && seg[i] === ']') { body = '\\]'; i += 1; }
  while (i < seg.length) {
    const ch = seg[i];
    if (ch === ']') return { unsupported: false, regex: `(?!\\/)[${negated ? '^' : ''}${body}]`, nextIndex: i + 1 };
    if (ch === '[' && /[:.=]/.test(seg[i + 1] || '')) return { unsupported: true };
    const atom = readClassChar(seg, i, body.length);
    if (!atom) return { unsupported: true };
    body += atom.text; i = atom.next;
  }
  return { unsupported: true };
}
/** @param {string} seg @returns {{ unsupported?: true, neverMatch?: true, regex?: string, literal?: string | null }} */
function compileSegment(seg) {
  let out = '';
  let literal = '';
  let isLiteral = true;
  for (let i = 0; i < seg.length; i += 1) {
    const ch = seg[i];
    if (ch === '\\') {
      if (i + 1 >= seg.length) return { neverMatch: true };
      const next = seg[++i];
      out += escapeRegExpChar(next);
      if (isLiteral) literal += next;
    } else if (ch === '*') {
      while (seg[i + 1] === '*') i += 1;
      out += '[^/]*';
      isLiteral = false;
    } else if (ch === '?') {
      out += '[^/]';
      isLiteral = false;
    } else if (ch === '[') {
      const cls = compileCharClass(seg, i);
      if (cls.unsupported) return { unsupported: true };
      out += cls.regex;
      i = cls.nextIndex - 1;
      isLiteral = false;
    } else {
      out += escapeRegExpChar(ch);
      if (isLiteral) literal += ch;
    }
  }
  return { regex: out, literal: isLiteral ? literal : null };
}
/** @param {string} seg @returns {string | null} */
function extractSimpleExt(seg) {
  let i = 0;
  while (i < seg.length && seg[i] === '*') i += 1;
  if (i === 0) return null;
  if (seg[i] === '\\' && seg[i + 1] === '.') i += 2;
  else if (seg[i] === '.') i += 1;
  else return null;
  const rest = compileSegment(seg.slice(i));
  if (!rest.literal || rest.literal.includes('.')) return null;
  return rest.literal;
}
/** @param {string} pattern @returns {{ unsupported: true } | { unsupported: false, segs: string[], doubleStars: number }} */
function normalizePatternSegments(pattern) {
  const rawSegs = pattern.split('/');
  /** @type {string[]} */
  const segs = [];
  let doubleStars = 0;
  for (let i = 0; i < rawSegs.length; i += 1) {
    const seg = rawSegs[i];
    if (i < rawSegs.length - 1 && countTrailingSlashes(seg, seg.length) % 2 === 1) return { unsupported: true };
    if (seg === '**') {
      if (segs[segs.length - 1] === '**') continue;
      if (++doubleStars > MAX_DOUBLE_STAR_SEGMENTS) return { unsupported: true };
    }
    segs.push(seg);
  }
  return { unsupported: false, segs, doubleStars };
}
/** @param {number} idx @param {number} total */
const doubleStarSegment = (idx, total) => (idx === 0 ? '(?:.+/)?' : (idx === total - 1 ? '/.+' : '(?:/|/.+/)'));
/** @param {string} pattern @param {boolean} ignoreCase @returns {{ unsupported?: true, neverMatch?: true, regex?: RegExp, body?: string, literal?: string | null, ext?: string | null, firstSegLiteral?: string | null }} */
function compilePattern(pattern, ignoreCase) {
  const norm = normalizePatternSegments(pattern);
  if (norm.unsupported) return { unsupported: true };
  const { segs, doubleStars } = norm;
  if (segs.length === 1 && segs[0] === '**') {
    return { regex: new RegExp('^.+$', ignoreCase ? 'i' : ''), body: '.+', literal: null, ext: null, firstSegLiteral: null };
  }
  let body = '';
  /** @type {string | null} */
  let literal = null;
  /** @type {string | null} */
  let ext = null;
  /** @type {string | null} */
  let firstSegLiteral = null;
  for (let i = 0; i < segs.length; i += 1) {
    if (segs[i] === '**') { body += doubleStarSegment(i, segs.length); continue; }
    if (i > 0 && segs[i - 1] !== '**') body += '/';
    const c = compileSegment(segs[i]);
    if (c.unsupported) return { unsupported: true };
    if (c.neverMatch) return { neverMatch: true };
    if (i === 0 && doubleStars === 0 && typeof c.literal === 'string') firstSegLiteral = c.literal;
    if (segs.length === 1) {
      literal = typeof c.literal === 'string' ? c.literal : null;
      if (literal === null) ext = extractSimpleExt(segs[0]);
    }
    body += c.regex;
  }
  try {
    return { regex: new RegExp(`^${body}$`, ignoreCase ? 'i' : ''), body, literal, ext, firstSegLiteral };
  } catch {
    return { unsupported: true };
  }
}
/** @param {Map<string, RuleSlot>} map @param {string} key @param {boolean} dirOnly @param {number} idx @param {boolean} negated */
function recordSlot(map, key, dirOnly, idx, negated) {
  let slot = map.get(key);
  if (!slot) { slot = { any: null, dir: null }; map.set(key, slot); }
  if (dirOnly) slot.dir = { idx, negated };
  else slot.any = { idx, negated };
}
/** @param {IndexedRule[]} rules @param {boolean} ignoreCase @returns {RuleBucket} */
function buildRuleBucket(rules, ignoreCase) {
  if (rules.length === 0) return { prefilter: null, rules };
  if (rules.length === 1) return { prefilter: rules[0].regex, rules };
  try {
    const combined = `^(?:${rules.map((r) => `(?:${r.body})`).join('|')})$`;
    return { prefilter: new RegExp(combined, ignoreCase ? 'i' : ''), rules };
  } catch {
    return { prefilter: null, rules };
  }
}
/** @param {string} key @param {boolean} ignoreCase */
const canIndexKey = (key, ignoreCase) => !ignoreCase || isAscii(key);
/** @param {string} key @param {boolean} ignoreCase */
const indexKey = (key, ignoreCase) => (ignoreCase ? key.toLowerCase() : key);
/** @param {string} rawLine @returns {{ line: string, negated: boolean, dirOnly: boolean, anchored: boolean } | null} */
function parseIgnoreLine(rawLine) {
  let line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  if (!line || line[0] === '#') return null;
  let end = line.length;
  while (end > 0 && line[end - 1] === ' ' && countTrailingSlashes(line, end - 1) % 2 === 0) end -= 1;
  line = line.slice(0, end);
  const negated = line[0] === '!'; if (negated) line = line.slice(1);
  const dirOnly = line.endsWith('/'); if (dirOnly) line = line.slice(0, -1);
  const anchored = line.includes('/'); if (line[0] === '/') line = line.slice(1);
  return line ? { line, negated, dirOnly, anchored } : null;
}
/**
 * @param {{
 *   literalRules: Map<string, RuleSlot>,
 *   extRules: Map<string, RuleSlot>,
 *   unanchoredRules: IndexedRule[],
 *   anchoredSegRaw: Map<string, IndexedRule[]>,
 *   anchoredRules: IndexedRule[],
 * }} acc
 * @param {{ negated: boolean, dirOnly: boolean, anchored: boolean }} parsed
 * @param {{ regex: RegExp, body: string, literal?: string | null, ext?: string | null, firstSegLiteral?: string | null }} compiled
 * @param {number} idx
 * @param {boolean} ignoreCase
 */
function addCompiledRule(acc, parsed, compiled, idx, ignoreCase) {
  const { negated, dirOnly, anchored } = parsed;
  if (!anchored) {
    if (typeof compiled.literal === 'string' && canIndexKey(compiled.literal, ignoreCase)) {
      recordSlot(acc.literalRules, indexKey(compiled.literal, ignoreCase), dirOnly, idx, negated);
    } else if (typeof compiled.ext === 'string' && canIndexKey(compiled.ext, ignoreCase)) {
      recordSlot(acc.extRules, indexKey(compiled.ext, ignoreCase), dirOnly, idx, negated);
    } else {
      acc.unanchoredRules.push({ idx, negated, dirOnly, regex: compiled.regex, body: compiled.body });
    }
    return;
  }
  if (typeof compiled.firstSegLiteral === 'string' && canIndexKey(compiled.firstSegLiteral, ignoreCase)) {
    const segKey = indexKey(compiled.firstSegLiteral, ignoreCase);
    let list = acc.anchoredSegRaw.get(segKey);
    if (!list) { list = []; acc.anchoredSegRaw.set(segKey, list); }
    list.push({ idx, negated, dirOnly, regex: compiled.regex, body: compiled.body });
    return;
  }
  acc.anchoredRules.push({ idx, negated, dirOnly, regex: compiled.regex, body: compiled.body });
}
/** @param {string} text @param {boolean} ignoreCase @returns {CompiledIgnoreFile} */
function compileGitIgnoreText(text, ignoreCase) {
  const acc = {
    literalRules: /** @type {Map<string, RuleSlot>} */ (new Map()),
    extRules: /** @type {Map<string, RuleSlot>} */ (new Map()),
    unanchoredRules: /** @type {IndexedRule[]} */ ([]),
    anchoredSegRaw: /** @type {Map<string, IndexedRule[]>} */ (new Map()),
    anchoredRules: /** @type {IndexedRule[]} */ ([]),
  };
  let nextIdx = 0;
  for (const rawLine of (text.startsWith('\uFEFF') ? text.slice(1) : text).split('\n')) {
    const parsed = parseIgnoreLine(rawLine);
    if (!parsed) continue;
    const compiled = compilePattern(parsed.line, ignoreCase);
    if (compiled.unsupported) return { unsupported: true };
    if (!compiled.regex || compiled.body === undefined) continue;
    addCompiledRule(acc, parsed, { ...compiled, regex: compiled.regex, body: compiled.body }, nextIdx++, ignoreCase);
  }
  /** @type {Map<string, RuleBucket>} */
  const anchoredByFirstSeg = new Map();
  for (const [segKey, list] of acc.anchoredSegRaw) anchoredByFirstSeg.set(segKey, buildRuleBucket(list, ignoreCase));
  return {
    unsupported: false,
    hasRules: nextIdx > 0,
    ignoreCase,
    literalRules: acc.literalRules,
    extRules: acc.extRules,
    unanchoredBucket: buildRuleBucket(acc.unanchoredRules, ignoreCase),
    anchoredByFirstSeg,
    anchoredBucket: buildRuleBucket(acc.anchoredRules, ignoreCase),
  };
}
/** @param {RuleSlot | undefined} slot @param {boolean} isDir @param {RuleOutcome | null} best @returns {RuleOutcome | null} */
function pickSlot(slot, isDir, best) {
  if (!slot) return best;
  if (slot.any && (!best || slot.any.idx > best.idx)) best = slot.any;
  if (isDir && slot.dir && (!best || slot.dir.idx > best.idx)) best = slot.dir;
  return best;
}
/** @param {RuleBucket} bucket @param {string} targetStr @param {boolean} isDir @param {RuleOutcome | null} best @returns {RuleOutcome | null} */
function matchBucket(bucket, targetStr, isDir, best) {
  const { rules, prefilter } = bucket;
  if (rules.length === 0) return best;
  if (best && rules[rules.length - 1].idx <= best.idx) return best;
  if (prefilter && !prefilter.test(targetStr)) return best;
  for (let i = rules.length - 1; i >= 0; i -= 1) {
    const r = rules[i];
    if (best && r.idx <= best.idx) break;
    if (r.dirOnly && !isDir) continue;
    if (r.regex.test(targetStr)) return { idx: r.idx, negated: r.negated };
  }
  return best;
}
/** @param {RuleLayer} layer @param {string} wtRel @param {string} baseName @param {boolean} isDir @returns {RuleOutcome | null} */
function matchLayer(layer, wtRel, baseName, isDir) {
  const idx = layer.index;
  const keyName = idx.ignoreCase ? baseName.toLowerCase() : baseName;
  /** @type {RuleOutcome | null} */
  let best = null;
  if (idx.literalRules.size > 0) best = pickSlot(idx.literalRules.get(keyName), isDir, best);
  if (idx.extRules.size > 0) {
    const dot = keyName.lastIndexOf('.');
    if (dot !== -1 && dot + 1 < keyName.length) best = pickSlot(idx.extRules.get(keyName.slice(dot + 1)), isDir, best);
  }
  best = matchBucket(idx.unanchoredBucket, baseName, isDir, best);
  if (idx.anchoredByFirstSeg.size > 0 || idx.anchoredBucket.rules.length > 0) {
    const relFromBase = layer.baseRel ? wtRel.slice(layer.baseRel.length + 1) : wtRel;
    if (idx.anchoredByFirstSeg.size > 0) {
      const slash = relFromBase.indexOf('/');
      const firstSeg = slash === -1 ? relFromBase : relFromBase.slice(0, slash);
      const segBucket = idx.anchoredByFirstSeg.get(idx.ignoreCase ? firstSeg.toLowerCase() : firstSeg);
      if (segBucket) best = matchBucket(segBucket, relFromBase, isDir, best);
    }
    best = matchBucket(idx.anchoredBucket, relFromBase, isDir, best);
  }
  return best;
}
/** @param {string} wtRel @param {string} baseName @param {boolean} isDir @param {RuleLayer[]} layers @param {number} maxDepth */
function isEntryIgnored(wtRel, baseName, isDir, layers, maxDepth) {
  for (let i = layers.length - 1; i >= 0; i -= 1) {
    const layer = layers[i];
    if (layer.depth > maxDepth) continue;
    const winner = matchLayer(layer, wtRel, baseName, isDir);
    if (winner !== null) return !winner.negated;
  }
  return false;
}
/** @param {{ commonDir: string, workTreeRoot: string }} ctx @param {{ ignoreCase: boolean, excludesFile: string | null }} cfg @param {string[]} dirSegments @param {boolean | undefined} targetHasGitIgnore @returns {Promise<{ fallback: true } | { fallback: false, layers: RuleLayer[], dirPosix: string }>} */
async function loadRuleLayers(ctx, cfg, dirSegments, targetHasGitIgnore) {
  const specs = [
    ...(cfg.excludesFile ? [{ filePath: cfg.excludesFile, baseRel: '', depth: -1 }] : []),
    { filePath: path.join(ctx.commonDir, 'info', 'exclude'), baseRel: '', depth: -1 },
  ];
  if (dirSegments.length > 0 || targetHasGitIgnore !== false) {
    specs.push({ filePath: path.join(ctx.workTreeRoot, '.gitignore'), baseRel: '', depth: 0 });
  }
  let curDir = ctx.workTreeRoot; let curBase = '';
  for (let i = 0; i < dirSegments.length; i += 1) {
    curDir = path.join(curDir, dirSegments[i]);
    curBase = curBase ? `${curBase}/${dirSegments[i]}` : dirSegments[i];
    if (i < dirSegments.length - 1 || targetHasGitIgnore !== false) {
      specs.push({ filePath: path.join(curDir, '.gitignore'), baseRel: curBase, depth: i + 1 });
    }
  }
  const loaded = await Promise.all(specs.map((s) => readParsedCached(ignoreFileCache, `${s.filePath}\0${cfg.ignoreCase ? '1' : '0'}`, s.filePath, (t) => compileGitIgnoreText(t, cfg.ignoreCase))));
  /** @type {RuleLayer[]} */
  const layers = [];
  for (let i = 0; i < specs.length; i += 1) {
    const val = loaded[i].value;
    if (loaded[i].error || val?.unsupported) return { fallback: true };
    if (val && val.hasRules) layers.push({ baseRel: specs[i].baseRel, depth: specs[i].depth, index: val });
  }
  return { fallback: false, layers, dirPosix: curBase };
}
/**
 * Classify a listed directory's entries against gitignore rules in-process.
 * @param {{ cwd: string, realCwd?: string, relativePath: string, target?: string, realTarget: string, candidates: Array<{ name: string, isDirectory: boolean | (() => boolean) }>, relPaths: string[], targetHasDotGit?: boolean, targetHasGitIgnore?: boolean, env?: NodeJS.ProcessEnv }} options
 * @returns {Promise<{ handled: true, ignored: Set<string> } | { handled: false }>}
 */
async function matchGitIgnoredInProcess(options) {
  const { cwd, realCwd, target, realTarget, candidates, relPaths, targetHasDotGit, targetHasGitIgnore, env = process.env } = options;
  if (candidates.length === 0) return { handled: true, ignored: new Set() };
  if (target && pathForCompare(target) !== pathForCompare(realTarget)) return { handled: false };
  const ctx = await resolveGitContext(cwd, realTarget, env, realCwd, targetHasDotGit);
  if (ctx.kind !== 'repo') return ctx.kind === 'none' ? { handled: true, ignored: new Set() } : { handled: false };
  const cfg = await loadGitIgnoreConfig(ctx.gitDir, ctx.commonDir, ctx.hasExplicitWorkTree, env);
  if (cfg.fallback || !isSameOrInside(ctx.workTreeRoot, realTarget)) return { handled: false };
  const relDir = path.relative(ctx.workTreeRoot, realTarget);
  const dirSegments = relDir ? relDir.split(path.sep).filter(Boolean) : [];
  const loaded = await loadRuleLayers(ctx, cfg, dirSegments, targetHasGitIgnore);
  if (loaded.fallback) return { handled: false };
  if (loaded.layers.length === 0) return { handled: true, ignored: new Set() };
  let ancPath = '';
  for (let i = 0; i < dirSegments.length; i += 1) {
    ancPath = ancPath ? `${ancPath}/${dirSegments[i]}` : dirSegments[i];
    if (isEntryIgnored(ancPath, dirSegments[i], true, loaded.layers, i)) return { handled: true, ignored: new Set(relPaths) };
  }
  /** @type {Set<string>} */
  const ignored = new Set();
  for (let i = 0; i < candidates.length; i += 1) {
    const c = candidates[i];
    const isDir = typeof c.isDirectory === 'function' ? c.isDirectory() : Boolean(c.isDirectory);
    if (isEntryIgnored(loaded.dirPosix ? `${loaded.dirPosix}/${c.name}` : c.name, c.name, isDir, loaded.layers, Infinity)) ignored.add(relPaths[i]);
  }
  return { handled: true, ignored };
}
module.exports = { matchGitIgnoredInProcess };
