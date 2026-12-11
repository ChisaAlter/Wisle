'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const {
  DESKTOP_PACKAGES,
  COMPOSITION_ROWS,
  FORK_FILE_MARKERS,
} = require('./harness-desktop-forks');
const { assertFullSha, DEFAULT_REPO } = require('./harness-upstream');

const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_BASE_DELAY_MS = 250;
const DEFAULT_MAX_DELAY_MS = 10_000;
const DEFAULT_MAX_RETRY_AFTER_MS = 60_000;
const DEFAULT_MAX_PAGES = 50;

const SECURITY_OR_CRASH_KEYWORDS = [
  /\bsecurity\b/i, /\bvulnerabilit(?:y|ies)\b/i, /\bcve-\d{4}-\d+\b/i, /\bxss\b/i, /\brce\b/i,
  /\binjection\b/i, /\bauth(?:entication)?\s+bypass\b/i, /\bcrash(?:es|ed|ing)?\b/i, /\bpanic\b/i,
  /\bsegfault\b/i, /\boom\b/i, /\bdeadlock\b/i, /\bdata\s+loss\b/i, /\bcritical\s+fix\b/i, /\bhotfix\b/i,
];

const DEFERRABLE_PATTERNS = [
  /^docs\//, /^website\//, /^examples\//, /^benchmarks\//, /^snapshots\//, /^\.agents\//, /^\.github\//,
  /(^|\/)tests\//, /(^|\/)__tests__\//, /\.(?:spec|test)\.[cm]?[jt]sx?$/, /\.snap$/,
  /(^|\/)README(?:\.[a-zA-Z-]+)?\.(?:md|yaml)$/, /\.md$/, /(^|\/)(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock)$/,
];

const DESKTOP_BUNDLE_WATCH_FILES = new Set([
  'packages/bundle/base/package.json',
  'packages/bundle/web-app/package.json',
  'tsconfig.client.json',
  'packages/client/ui-layout/src/client/index.ts',
  'packages/client/ui-renderer/src/client/scoped-slots.tsx',
]);

/** @typedef {{ major: number, minor: number, patch: number, prerelease: Array<number | string>, raw: string }} ParsedDshVersion */
/** @typedef {{ ref: string, sha: string, prerelease: boolean, releaseName: string, releaseBody: string, publishedAt: string | null, htmlUrl: string | null }} UpstreamCandidate */
/** @typedef {{ forkMarkerConflict: string[], desktopPackageOrComposition: string[], upstreamOnlyCode: string[], deferrableChurn: string[] }} ClassifiedBuckets */
/** @typedef {{ conflicts: ClassifiedBuckets, changedFiles: ClassifiedBuckets, affectedForkMarkers: Array<{ file: string, conflicted: boolean, includes: string[], excludes: string[] }>, affectedDesktopPackages: Array<{ dir: string, name: string, conflicted: boolean }>, affectedCompositionRows: Array<{ file: string, id: string, name: string, conflicted: boolean }> }} WisleClassification */
/** @typedef {{ tier: 'Priority: Adopt' | 'Review: Moderate Conflict' | 'Deferrable: Low Impact', isPrerelease: boolean, hasSecurityOrCrashSignal: boolean, conflictSeverity: 'none' | 'moderate' | 'high', reasons: string[] }} TriagePriority */

/**
 * @param {string} repoUrl
 * @returns {{ owner: string, repo: string }}
 */
function parseGithubOwnerRepo(repoUrl = DEFAULT_REPO) {
  const cleaned = String(repoUrl || DEFAULT_REPO).trim().replace(/\.git$/, '');
  const match = /(?:github\.com[:/])([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(cleaned)
    || /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(cleaned);
  if (!match) {
    throw new Error(`cannot parse GitHub owner/repo from ${JSON.stringify(repoUrl)}`);
  }
  return { owner: match[1], repo: match[2] };
}

/**
 * Parse a DSH release tag (e.g. `dsh-v0.2.3-alpha.2`, `dsh-v0.2.3`, `v0.2.3-rc.1`).
 * @param {string} tag
 * @returns {ParsedDshVersion | null}
 */
function parseDshTagVersion(tag) {
  const match = /^(?:dsh-)?v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(tag || '').trim());
  if (!match) {
    return null;
  }
  const prerelease = match[4]
    ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
    raw: String(tag).trim(),
  };
}

/**
 * Compare two prerelease identifier arrays according to SemVer 2.0.0.
 * @param {Array<number | string>} left
 * @param {Array<number | string>} right
 * @returns {number}
 */
function comparePrerelease(left, right) {
  if (left.length === 0 && right.length === 0) return 0;
  if (left.length === 0) return 1;
  if (right.length === 0) return -1;
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= left.length) return -1;
    if (i >= right.length) return 1;
    const a = left[i];
    const b = right[i];
    if (a === b) continue;
    const aNum = typeof a === 'number';
    const bNum = typeof b === 'number';
    if (aNum && bNum) return a < b ? -1 : 1;
    if (aNum !== bNum) return aNum ? -1 : 1;
    return String(a) < String(b) ? -1 : 1;
  }
  return 0;
}

/**
 * Compare two DSH tags. Returns negative if a < b, 0 if equal, positive if a > b.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareDshTags(a, b) {
  const pa = parseDshTagVersion(a);
  const pb = parseDshTagVersion(b);
  if (!pa && !pb) return String(a).localeCompare(String(b));
  if (!pa) return -1;
  if (!pb) return 1;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  return comparePrerelease(pa.prerelease, pb.prerelease);
}

/**
 * Filter upstream candidates strictly newer than the current pinned ref.
 * @param {UpstreamCandidate[]} candidates
 * @param {{ ref: string, sha: string }} pin
 * @returns {UpstreamCandidate[]}
 */
function filterNewerTags(candidates, pin) {
  const pinParsed = parseDshTagVersion(pin.ref);
  return candidates
    .filter((candidate) => {
      if (candidate.ref === pin.ref || candidate.sha === pin.sha) {
        return false;
      }
      const parsed = parseDshTagVersion(candidate.ref);
      if (!parsed) {
        return false;
      }
      if (!pinParsed) {
        return true;
      }
      return compareDshTags(candidate.ref, pin.ref) > 0;
    })
    .sort((a, b) => compareDshTags(a.ref, b.ref));
}

/**
 * @param {string | null | undefined} value
 * @param {number} [now]
 * @param {number} [maxDelayMs]
 * @returns {number | null}
 */
function parseRetryAfterMs(value, now = Date.now(), maxDelayMs = DEFAULT_MAX_RETRY_AFTER_MS) {
  if (typeof value !== 'string' || !value.trim()) {
    return null;
  }
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(maxDelayMs, Math.max(0, Number(trimmed) * 1000));
  }
  const ts = Date.parse(trimmed);
  if (!Number.isFinite(ts)) {
    return null;
  }
  return Math.min(maxDelayMs, Math.max(0, ts - now));
}

/**
 * @param {Response} response
 * @returns {boolean}
 */
function isRateLimitResponse(response) {
  if (response.status === 429) return true;
  if (response.status === 403) {
    const remaining = response.headers?.get?.('x-ratelimit-remaining');
    if (remaining === '0') return true;
  }
  return false;
}

/**
 * @param {Response} response
 * @param {number} attempt
 * @param {{ baseDelayMs?: number, maxDelayMs?: number, maxRetryAfterMs?: number, now?: number }} options
 * @returns {number}
 */
function computeBackoffMs(response, attempt, options) {
  const maxRetryAfterMs = options.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS;
  const retryAfter = parseRetryAfterMs(response.headers?.get?.('retry-after'), options.now, maxRetryAfterMs);
  if (retryAfter !== null) return retryAfter;
  const resetHeader = response.headers?.get?.('x-ratelimit-reset');
  if (resetHeader && /^\d+$/.test(resetHeader.trim())) {
    const delta = Number(resetHeader.trim()) * 1000 - (options.now ?? Date.now());
    if (delta > 0) return Math.min(maxRetryAfterMs, delta);
  }
  const base = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const max = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  return Math.min(max, base * (2 ** Math.max(0, attempt - 1)));
}

/**
 * @param {string} message
 * @param {string} code
 * @param {number} [status]
 * @returns {Error & { code: string, status?: number }}
 */
function createApiError(message, code, status) {
  const err = /** @type {Error & { code: string, status?: number }} */ (new Error(message));
  err.code = code;
  if (status !== undefined) err.status = status;
  return err;
}

/** @param {{ token?: string, body?: unknown }} options @returns {Record<string, string>} */
function buildApiHeaders(options) {
  /** @type {Record<string, string>} */
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'wisle-harness-triage' };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  return headers;
}

/** @param {typeof fetch} fetchImpl @param {string} url @param {RequestInit} init */
async function tryFetch(fetchImpl, url, init) {
  try {
    return { response: await fetchImpl(url, init), error: null };
  } catch (error) {
    return { response: null, error };
  }
}

/**
 * @param {Response} response
 * @param {string} url
 * @param {boolean} rateLimited
 * @param {boolean} retryable
 */
async function throwApiResponseError(response, url, rateLimited, retryable) {
  const text = await response.text().catch(() => '');
  const code = rateLimited ? 'GITHUB_RATE_LIMIT' : (retryable ? 'GITHUB_TRANSIENT_ERROR' : 'GITHUB_API_ERROR');
  throw createApiError(`GitHub API HTTP ${response.status} for ${url}: ${text.slice(0, 300)}`, code, response.status);
}

/**
 * @param {string | null | undefined} linkHeader
 * @returns {string | null}
 */
function parseNextLink(linkHeader) {
  if (typeof linkHeader !== 'string' || !linkHeader.trim()) return null;
  for (const part of linkHeader.split(',')) {
    const match = /<([^>]+)>/.exec(part);
    if (match && /;\s*rel\s*=\s*(?:"[^"]*\bnext\b[^"]*"|next\b)/i.test(part)) return match[1];
  }
  return null;
}

/**
 * Fetch JSON and response headers from GitHub API with bounded retries.
 * @param {string} url
 * @param {{ token?: string, method?: string, body?: unknown, fetchImpl?: typeof fetch, maxAttempts?: number, baseDelayMs?: number, maxDelayMs?: number, maxRetryAfterMs?: number, sleep?: (ms: number) => Promise<void> }} [options]
 * @returns {Promise<{ data: any, headers: Headers }>}
 */
async function fetchJsonResponseWithRetry(url, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const sleep = options.sleep ?? ((ms) => (ms > 0 ? delay(ms) : Promise.resolve()));
  const init = {
    method: options.method || 'GET',
    headers: buildApiHeaders(options),
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  };
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const { response, error } = await tryFetch(fetchImpl, url, { ...init, signal: AbortSignal.timeout(30_000) });
    if (error || !response) {
      if (attempt >= maxAttempts) {
        throw createApiError(`GitHub API network error for ${url}: ${error instanceof Error ? error.message : String(error)}`, 'GITHUB_NETWORK_ERROR');
      }
      await sleep(Math.min(options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS, (options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS) * (2 ** (attempt - 1))));
      continue;
    }
    if (response.ok) return { data: await response.json(), headers: response.headers };
    const rateLimited = isRateLimitResponse(response);
    const retryable = rateLimited || RETRYABLE_STATUSES.has(response.status);
    if (retryable && attempt < maxAttempts) {
      await response.body?.cancel?.().catch(() => { /* ignore body cancel error */ });
      await sleep(computeBackoffMs(response, attempt, options));
      continue;
    }
    await throwApiResponseError(response, url, rateLimited, retryable);
  }
  throw createApiError(`GitHub API exhausted retries for ${url}`, 'GITHUB_TRANSIENT_ERROR');
}

/**
 * Fetch JSON from GitHub API with bounded retries on rate limits, 5xx, and transient network errors.
 * @param {string} url
 * @param {Parameters<typeof fetchJsonResponseWithRetry>[1]} [options]
 * @returns {Promise<any>}
 */
async function fetchJsonWithRetry(url, options = {}) {
  const { data } = await fetchJsonResponseWithRetry(url, options);
  return data;
}

/**
 * Fetch paginated JSON arrays following RFC 5988 Link rel="next" headers up to maxPages.
 * @param {string} initialUrl
 * @param {Parameters<typeof fetchJsonResponseWithRetry>[1] & { maxPages?: number, stopWhen?: (item: any) => boolean }} [options]
 * @returns {Promise<any[]>}
 */
async function fetchPaginatedJson(initialUrl, options = {}) {
  const maxPages = Math.max(1, options.maxPages ?? DEFAULT_MAX_PAGES);
  /** @type {any[]} */
  const items = [];
  const visited = new Set();
  /** @type {string | null} */
  let nextUrl = initialUrl;
  for (let page = 0; page < maxPages && nextUrl && !visited.has(nextUrl); page += 1) {
    visited.add(nextUrl);
    const { data, headers } = await fetchJsonResponseWithRetry(nextUrl, options);
    if (!Array.isArray(data)) break;
    for (const item of data) {
      items.push(item);
      if (options.stopWhen?.(item)) return items;
    }
    nextUrl = parseNextLink(headers?.get?.('link'));
  }
  return items;
}

/** @param {string} owner @param {string} repo @param {string} ref @param {Parameters<typeof fetchJsonWithRetry>[1]} [options] @returns {Promise<string>} */
async function resolveTagCommitSha(owner, repo, ref, options = {}) {
  const base = `https://api.github.com/repos/${owner}/${repo}`;
  const refData = await fetchJsonWithRetry(`${base}/git/ref/tags/${encodeURIComponent(ref)}`, options);
  const obj = refData?.object;
  if (!obj || typeof obj.sha !== 'string') throw new Error(`unable to resolve tag ${ref} in ${owner}/${repo}`);
  if (obj.type === 'tag') {
    const tagData = await fetchJsonWithRetry(`${base}/git/tags/${obj.sha}`, options);
    return assertFullSha(tagData?.object?.sha);
  }
  return assertFullSha(obj.sha);
}

/** @param {string} owner @param {string} repo @param {string} ref @param {string} sha @param {any} release @returns {UpstreamCandidate} */
function buildCandidate(owner, repo, ref, sha, release) {
  const parsed = parseDshTagVersion(ref);
  const prerelease = release ? Boolean(release.prerelease) : Boolean(parsed && parsed.prerelease.length > 0);
  return {
    ref,
    sha,
    prerelease,
    releaseName: release?.name || ref,
    releaseBody: release?.body || '',
    publishedAt: release?.published_at || null,
    htmlUrl: release?.html_url || `https://github.com/${owner}/${repo}/releases/tag/${encodeURIComponent(ref)}`,
  };
}

/** @param {string} owner @param {string} repo @param {string} targetRef @param {Parameters<typeof fetchJsonWithRetry>[1]} apiOpts @returns {Promise<UpstreamCandidate[]>} */
async function discoverSingleTag(owner, repo, targetRef, apiOpts) {
  const ref = String(targetRef).trim();
  const sha = await resolveTagCommitSha(owner, repo, ref, apiOpts);
  let release = null;
  try {
    release = await fetchJsonWithRetry(`https://api.github.com/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(ref)}`, apiOpts);
  } catch (error) {
    if (/** @type {{ status?: number }} */ (error)?.status !== 404) throw error;
  }
  return [buildCandidate(owner, repo, ref, sha, release)];
}

/**
 * Discover upstream tags and release metadata from deepseek-ai/deepseek-harness.
 * @param {{ repoUrl?: string, pin: { ref: string, sha: string }, targetRef?: string, token?: string, fetchImpl?: typeof fetch, maxAttempts?: number, baseDelayMs?: number, maxPages?: number, sleep?: (ms: number) => Promise<void> }} options
 * @returns {Promise<UpstreamCandidate[]>}
 */
async function discoverUpstreamReleases(options) {
  const { owner, repo } = parseGithubOwnerRepo(options.repoUrl || DEFAULT_REPO);
  const apiOpts = { token: options.token, fetchImpl: options.fetchImpl, maxAttempts: options.maxAttempts, baseDelayMs: options.baseDelayMs, maxPages: options.maxPages, sleep: options.sleep };
  if (options.targetRef) return discoverSingleTag(owner, repo, options.targetRef, apiOpts);
  const base = `https://api.github.com/repos/${owner}/${repo}`;
  const [tags, releases] = await Promise.all([
    fetchPaginatedJson(`${base}/tags?per_page=100`, apiOpts),
    fetchPaginatedJson(`${base}/releases?per_page=100`, apiOpts),
  ]);
  /** @type {Map<string, any>} */
  const releaseByTag = new Map();
  for (const rel of Array.isArray(releases) ? releases : []) {
    if (rel && !rel.draft && typeof rel.tag_name === 'string') releaseByTag.set(rel.tag_name, rel);
  }
  /** @type {UpstreamCandidate[]} */
  const candidates = [];
  for (const tag of Array.isArray(tags) ? tags : []) {
    if (!tag || typeof tag.name !== 'string' || typeof tag.commit?.sha !== 'string') continue;
    candidates.push(buildCandidate(owner, repo, tag.name, assertFullSha(tag.commit.sha), releaseByTag.get(tag.name)));
  }
  return filterNewerTags(candidates, options.pin);
}

/**
 * @param {string} filePath
 * @returns {boolean}
 */
function isDeferrablePath(filePath) {
  return DEFERRABLE_PATTERNS.some((pattern) => pattern.test(filePath));
}

/**
 * Build fast lookup indexes from harness-desktop-forks definitions (including waves 1-5).
 */
function buildForkIndex() {
  /** @type {Map<string, Array<{ file: string, includes: string[], excludes: string[] }>>} */
  const markersByFile = new Map();
  for (const marker of FORK_FILE_MARKERS) {
    const list = markersByFile.get(marker.file) || [];
    list.push({
      file: marker.file,
      includes: marker.includes || [],
      excludes: marker.excludes || [],
    });
    markersByFile.set(marker.file, list);
  }
  /** @type {Map<string, Array<{ file: string, id: string, name: string }>>} */
  const compositionByFile = new Map();
  for (const row of COMPOSITION_ROWS) {
    const list = compositionByFile.get(row.file) || [];
    list.push({ file: row.file, id: row.id, name: row.name });
    compositionByFile.set(row.file, list);
  }
  return { markersByFile, compositionByFile };
}

/**
 * @param {string} filePath
 * @returns {{ dir: string, name: string } | null}
 */
function matchDesktopPackage(filePath) {
  for (const pkg of DESKTOP_PACKAGES) {
    if (filePath === pkg.dir || filePath.startsWith(`${pkg.dir}/`)) {
      return pkg;
    }
  }
  return null;
}

/**
 * Classify a single path into one of the four Wisle triage buckets.
 * Fork markers always take highest precedence so a test/doc file carrying a recorded
 * fork marker is never misclassified as deferrable churn.
 * @param {string} filePath
 * @param {{ markersByFile: Map<string, any[]>, compositionByFile: Map<string, any[]> }} index
 * @returns {'forkMarkerConflict' | 'desktopPackageOrComposition' | 'upstreamOnlyCode' | 'deferrableChurn'}
 */
function classifySinglePath(filePath, index) {
  if (index.markersByFile.has(filePath)) {
    return 'forkMarkerConflict';
  }
  if (matchDesktopPackage(filePath) || index.compositionByFile.has(filePath) || DESKTOP_BUNDLE_WATCH_FILES.has(filePath)) {
    return 'desktopPackageOrComposition';
  }
  if (isDeferrablePath(filePath)) {
    return 'deferrableChurn';
  }
  return 'upstreamOnlyCode';
}

/**
 * Classify Wisle dry-run changed files and conflict paths against FORK_FILE_MARKERS,
 * DESKTOP_PACKAGES, and COMPOSITION_ROWS (including waves 1 through 5).
 * @param {{ conflicts: string[], changedFiles: string[] }} dryRun
 * @returns {WisleClassification}
 */
function classifyWisleDryRun(dryRun) {
  const index = buildForkIndex();
  /** @type {ClassifiedBuckets} */
  const conflicts = { forkMarkerConflict: [], desktopPackageOrComposition: [], upstreamOnlyCode: [], deferrableChurn: [] };
  /** @type {ClassifiedBuckets} */
  const changedFiles = { forkMarkerConflict: [], desktopPackageOrComposition: [], upstreamOnlyCode: [], deferrableChurn: [] };
  const conflictSet = new Set(dryRun.conflicts || []);
  const allPaths = [...new Set([...(dryRun.changedFiles || []), ...(dryRun.conflicts || [])])].sort();

  /** @type {Map<string, { file: string, conflicted: boolean, includes: string[], excludes: string[] }>} */
  const affectedMarkers = new Map();
  /** @type {Map<string, { dir: string, name: string, conflicted: boolean }>} */
  const affectedPackages = new Map();
  /** @type {Map<string, { file: string, id: string, name: string, conflicted: boolean }>} */
  const affectedComposition = new Map();

  for (const filePath of allPaths) {
    const bucket = classifySinglePath(filePath, index);
    const isConflicted = conflictSet.has(filePath);
    changedFiles[bucket].push(filePath);
    if (isConflicted) {
      conflicts[bucket].push(filePath);
    }
    const markers = index.markersByFile.get(filePath);
    if (markers) {
      const includes = [...new Set(markers.flatMap((m) => m.includes))];
      const excludes = [...new Set(markers.flatMap((m) => m.excludes))];
      affectedMarkers.set(filePath, { file: filePath, conflicted: isConflicted, includes, excludes });
    }
    const pkg = matchDesktopPackage(filePath);
    if (pkg) {
      const prev = affectedPackages.get(pkg.dir);
      affectedPackages.set(pkg.dir, { dir: pkg.dir, name: pkg.name, conflicted: Boolean(prev?.conflicted || isConflicted) });
    }
    const compRows = index.compositionByFile.get(filePath);
    if (compRows) {
      for (const row of compRows) {
        const key = `${row.file}#${row.id}`;
        const prev = affectedComposition.get(key);
        affectedComposition.set(key, { ...row, conflicted: Boolean(prev?.conflicted || isConflicted) });
      }
    }
  }

  return {
    conflicts,
    changedFiles,
    affectedForkMarkers: [...affectedMarkers.values()],
    affectedDesktopPackages: [...affectedPackages.values()],
    affectedCompositionRows: [...affectedComposition.values()],
  };
}

/**
 * Check whether release notes contain security or crash keywords.
 * @param {string} text
 * @returns {boolean}
 */
function hasSecurityOrCrashKeywords(text) {
  const input = String(text || '');
  return SECURITY_OR_CRASH_KEYWORDS.some((pattern) => pattern.test(input));
}

/**
 * Assign a triage priority tier from release metadata and conflict classification.
 * Unrelated deferrable churn (docs, tests, lockfiles) is ignored unless it conflicts with a fork marker.
 * @param {{
 *   prerelease: boolean,
 *   releaseName?: string,
 *   releaseBody?: string,
 *   classification: WisleClassification,
 * }} input
 * @returns {TriagePriority}
 */
function assignTriagePriority(input) {
  const isPrerelease = Boolean(input.prerelease);
  const notes = `${input.releaseName || ''}\n${input.releaseBody || ''}`;
  const hasSecurityOrCrashSignal = hasSecurityOrCrashKeywords(notes);
  const forkConflicts = input.classification.conflicts.forkMarkerConflict.length;
  const desktopConflicts = input.classification.conflicts.desktopPackageOrComposition.length;
  const upstreamConflicts = input.classification.conflicts.upstreamOnlyCode.length;
  const nonDeferrableConflicts = forkConflicts + desktopConflicts + upstreamConflicts;

  /** @type {'none' | 'moderate' | 'high'} */
  let conflictSeverity = 'none';
  if (forkConflicts > 0 || desktopConflicts > 0 || nonDeferrableConflicts >= 5) {
    conflictSeverity = 'high';
  } else if (nonDeferrableConflicts > 0) {
    conflictSeverity = 'moderate';
  }

  /** @type {string[]} */
  const reasons = [];
  if (hasSecurityOrCrashSignal) {
    reasons.push('Release notes contain security or crash fix keywords.');
  }
  reasons.push(isPrerelease ? 'Upstream tag is a prerelease.' : 'Upstream tag is a stable release.');
  if (forkConflicts > 0) {
    reasons.push(`${forkConflicts} conflict(s) touch recorded FORK_FILE_MARKERS.`);
  }
  if (desktopConflicts > 0) {
    reasons.push(`${desktopConflicts} conflict(s) touch DESKTOP_PACKAGES or COMPOSITION_ROWS.`);
  }
  if (upstreamConflicts > 0) {
    reasons.push(`${upstreamConflicts} conflict(s) in upstream-only code paths.`);
  }
  if (nonDeferrableConflicts === 0) {
    reasons.push('Zero non-deferrable merge conflicts detected.');
  }

  /** @type {TriagePriority['tier']} */
  let tier = 'Deferrable: Low Impact';
  if (hasSecurityOrCrashSignal) {
    tier = 'Priority: Adopt';
  } else if (!isPrerelease) {
    tier = nonDeferrableConflicts === 0 ? 'Priority: Adopt' : 'Review: Moderate Conflict';
  } else if (nonDeferrableConflicts > 0) {
    tier = 'Review: Moderate Conflict';
  }

  return {
    tier,
    isPrerelease,
    hasSecurityOrCrashSignal,
    conflictSeverity,
    reasons,
  };
}

/**
 * @param {string} ref
 * @returns {string}
 */
function buildIssueMarker(ref) {
  return `<!-- dsh-upstream-triage:wisle:${ref} -->`;
}

/**
 * @param {string[]} items
 * @param {string} heading
 * @param {number} [limit]
 * @returns {string}
 */
function renderFileListSection(items, heading, limit = 25) {
  if (items.length === 0) {
    return `- **${heading}**: 0\n`;
  }
  const shown = items.slice(0, limit).map((item) => `  - \`${item}\``).join('\n');
  const suffix = items.length > limit ? `\n  - ... and ${items.length - limit} more` : '';
  return `<details>\n<summary><strong>${heading}</strong> (${items.length})</summary>\n\n${shown}${suffix}\n\n</details>\n`;
}

/**
 * Format an idempotent GitHub Issue title and Markdown body for a triaged Wisle upstream tag.
 * @param {{
 *   candidate: UpstreamCandidate,
 *   pin: { ref: string, sha: string, npm: string },
 *   classification: WisleClassification,
 *   priority: TriagePriority,
 *   baseDivergenceCount: number,
 * }} input
 * @returns {{ marker: string, title: string, body: string }}
 */
function formatWisleTriageIssue(input) {
  const { candidate, pin, classification, priority, baseDivergenceCount } = input;
  const marker = buildIssueMarker(candidate.ref);
  const title = `[Upstream DSH Triage] ${candidate.ref} — ${priority.tier}`;
  const totalConflicts =
    classification.conflicts.forkMarkerConflict.length +
    classification.conflicts.desktopPackageOrComposition.length +
    classification.conflicts.upstreamOnlyCode.length +
    classification.conflicts.deferrableChurn.length;
  const totalChanged =
    classification.changedFiles.forkMarkerConflict.length +
    classification.changedFiles.desktopPackageOrComposition.length +
    classification.changedFiles.upstreamOnlyCode.length +
    classification.changedFiles.deferrableChurn.length;

  const lines = [
    marker,
    `## Upstream DSH Release Triage: \`${candidate.ref}\``,
    '',
    '| Metric | Value |',
    '| --- | --- |',
    `| **Priority** | \`${priority.tier}\` |`,
    `| **Upstream Tag** | [\`${candidate.ref}\`](${candidate.htmlUrl || `https://github.com/deepseek-ai/deepseek-harness/releases/tag/${encodeURIComponent(candidate.ref)}`}) |`,
    `| **Upstream Commit SHA** | \`${candidate.sha}\` |`,
    `| **Current Wisle Pin** | \`${pin.ref}\` (\`${pin.sha.slice(0, 12)}\`) |`,
    `| **Release Type** | ${priority.isPrerelease ? 'Prerelease' : 'Stable'} |`,
    `| **Security / Crash Signal** | ${priority.hasSecurityOrCrashSignal ? 'Yes' : 'No'} |`,
    `| **Total Changed Files** | ${totalChanged} |`,
    `| **Total Conflicts** | ${totalConflicts} (severity: \`${priority.conflictSeverity}\`) |`,
    `| **Fork-Marker Conflicts** | ${classification.conflicts.forkMarkerConflict.length} |`,
    `| **Desktop Package / Composition Conflicts** | ${classification.conflicts.desktopPackageOrComposition.length} |`,
    `| **Upstream-Only Code Conflicts** | ${classification.conflicts.upstreamOnlyCode.length} |`,
    `| **Deferrable Churn (Docs / Tests / Lockfile)** | ${classification.changedFiles.deferrableChurn.length} changed (${classification.conflicts.deferrableChurn.length} conflicted) |`,
    `| **Local Base Divergence** | ${baseDivergenceCount} file(s) |`,
    '',
    '### Priority Rationale',
    ...priority.reasons.map((reason) => `- ${reason}`),
    '',
    '### Conflict Breakdown',
    renderFileListSection(classification.conflicts.forkMarkerConflict, 'Fork-Marker Conflicts'),
    renderFileListSection(classification.conflicts.desktopPackageOrComposition, 'Desktop-Package / Composition Conflicts'),
    renderFileListSection(classification.conflicts.upstreamOnlyCode, 'Upstream-Only Code Conflicts'),
    renderFileListSection(classification.conflicts.deferrableChurn, 'Deferrable Churn Conflicts (Docs / Tests / Lockfile)'),
    '### Affected Fork Invariants',
    `- **Fork Markers Touched**: ${classification.affectedForkMarkers.length}`,
    ...classification.affectedForkMarkers.slice(0, 20).map((m) => `  - \`${m.file}\`${m.conflicted ? ' **(CONFLICT)**' : ''}`),
    `- **Desktop Packages Touched**: ${classification.affectedDesktopPackages.length}`,
    ...classification.affectedDesktopPackages.map((p) => `  - \`${p.dir}\` (\`${p.name}\`)${p.conflicted ? ' **(CONFLICT)**' : ''}`),
    `- **Composition Rows Touched**: ${classification.affectedCompositionRows.length}`,
    ...classification.affectedCompositionRows.slice(0, 20).map((r) => `  - \`${r.file}\` -> \`${r.id}\` (\`${r.name}\`)${r.conflicted ? ' **(CONFLICT)**' : ''}`),
    '',
    '### Manual Adoption Commands',
    'No branch changes or merges were performed by this monitor. To preview or adopt manually:',
    '',
    '```bash',
    `# Dry-run locally`,
    `npm run sync:harness -- --dry-run --ref ${candidate.ref} --sha ${candidate.sha}`,
    '',
    `# Start manual sync`,
    `npm run sync:harness -- --ref ${candidate.ref} --sha ${candidate.sha}`,
    '```',
    '',
  ];

  return {
    marker,
    title,
    body: lines.join('\n'),
  };
}

/**
 * Create or update an idempotent GitHub Issue for a given upstream tag marker.
 * @param {{ repository: string, token: string, marker: string, title: string, body: string, fetchImpl?: typeof fetch, maxAttempts?: number, baseDelayMs?: number, maxPages?: number, sleep?: (ms: number) => Promise<void> }} options
 * @returns {Promise<{ action: 'created' | 'updated', number: number, url: string }>}
 */
async function upsertTriageIssue(options) {
  const { owner, repo } = parseGithubOwnerRepo(options.repository);
  const apiOpts = { token: options.token, fetchImpl: options.fetchImpl, maxAttempts: options.maxAttempts, baseDelayMs: options.baseDelayMs, sleep: options.sleep };
  const issuesUrl = `https://api.github.com/repos/${owner}/${repo}/issues`;
  /** @type {any} */
  let matched = null;
  await fetchPaginatedJson(`${issuesUrl}?state=all&per_page=100`, {
    ...apiOpts,
    maxPages: options.maxPages,
    stopWhen: (issue) => {
      if (!issue?.pull_request && typeof issue?.body === 'string' && issue.body.includes(options.marker)) {
        matched = issue;
        return true;
      }
      return false;
    },
  });
  if (matched) {
    const updated = await fetchJsonWithRetry(`${issuesUrl}/${matched.number}`, {
      ...apiOpts,
      method: 'PATCH',
      body: { title: options.title, body: options.body },
    });
    return { action: 'updated', number: updated.number, url: updated.html_url || '' };
  }
  const created = await fetchJsonWithRetry(issuesUrl, {
    ...apiOpts,
    method: 'POST',
    body: { title: options.title, body: options.body },
  });
  return { action: 'created', number: created.number, url: created.html_url || '' };
}

module.exports = {
  parseGithubOwnerRepo,
  parseDshTagVersion,
  compareDshTags,
  filterNewerTags,
  fetchJsonWithRetry,
  discoverUpstreamReleases,
  classifyWisleDryRun,
  hasSecurityOrCrashKeywords,
  assignTriagePriority,
  buildIssueMarker,
  formatWisleTriageIssue,
  upsertTriageIssue,
};
