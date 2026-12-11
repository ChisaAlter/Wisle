const { runGit, safeRefName } = require('./git-exec');

function parseRemoteHost(remoteUrl) {
  const trimmed = String(remoteUrl || '').trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('git@')) {
    const hostWithPath = trimmed.slice('git@'.length);
    const separatorIndex = hostWithPath.search(/[:/]/);
    if (separatorIndex <= 0) return null;
    return hostWithPath.slice(0, separatorIndex).toLowerCase();
  }
  try {
    return new URL(trimmed).host.toLowerCase();
  } catch {
    return null;
  }
}

function parseHostName(host) {
  try {
    return new URL(`https://${host}`).hostname.toLowerCase();
  } catch {
    return String(host || '').replace(/:\d+$/u, '').toLowerCase();
  }
}

/**
 * Stable remote comparison key.
 * @param {string} value
 * @returns {string}
 */
function normalizeGitRemoteUrl(value) {
  const normalized = String(value || '')
    .trim()
    .replace(/\/+$/g, '')
    .replace(/\.git$/i, '')
    .toLowerCase();
  if (/^(?:ssh|https?|git):\/\//i.test(normalized)) {
    try {
      const url = new URL(normalized);
      const repositoryPath = url.pathname
        .split('/')
        .filter((segment) => segment.length > 0)
        .join('/');
      if (url.hostname && repositoryPath.includes('/')) {
        return `${url.hostname}/${repositoryPath}`;
      }
    } catch {
      return normalized;
    }
  }
  const scp = /^git@([^:/\s]+)[:/]([^/\s]+(?:\/[^/\s]+)+)$/i.exec(normalized);
  if (scp?.[1] && scp[2]) return `${scp[1]}/${scp[2]}`;
  return normalized;
}

/**
 * GitHub `owner/repo` from common remote URL shapes.
 * @param {string} url
 * @returns {string | null}
 */
function parseGitHubRepositoryNameWithOwner(url) {
  const trimmed = String(url || '').trim();
  if (!trimmed) return null;
  const match = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/github\.com\/|git:\/\/github\.com\/)([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i.exec(trimmed);
  const name = match?.[1]?.trim() ?? '';
  return name || null;
}

function providerFromRemoteUrl(url) {
  const trimmed = String(url || '').trim();
  if (!trimmed) return undefined;
  const host = parseRemoteHost(trimmed);
  if (!host) {
    // Fallback for odd aliases: keep previous substring heuristics.
    const lower = trimmed.toLowerCase();
    if (lower.includes('github')) {
      return { kind: 'github', name: 'GitHub', baseUrl: 'https://github.com' };
    }
    return { kind: 'unknown', name: 'source control', baseUrl: '' };
  }
  const hostname = parseHostName(host);
  if (hostname === 'github.com' || hostname.includes('github')) {
    return {
      kind: 'github',
      name: hostname === 'github.com' ? 'GitHub' : 'GitHub Self-Hosted',
      baseUrl: `https://${host}`,
    };
  }
  if (hostname === 'gitlab.com' || hostname.includes('gitlab')) {
    return {
      kind: 'gitlab',
      name: hostname === 'gitlab.com' ? 'GitLab' : 'GitLab Self-Hosted',
      baseUrl: `https://${host}`,
    };
  }
  if (hostname === 'dev.azure.com' || hostname.endsWith('.visualstudio.com')) {
    return { kind: 'azure-devops', name: 'Azure DevOps', baseUrl: `https://${host}` };
  }
  if (hostname === 'bitbucket.org' || hostname.includes('bitbucket')) {
    return {
      kind: 'bitbucket',
      name: hostname === 'bitbucket.org' ? 'Bitbucket' : 'Bitbucket Self-Hosted',
      baseUrl: `https://${host}`,
    };
  }
  return { kind: 'unknown', name: host, baseUrl: `https://${host}` };
}

const DEFAULT_BASE_BRANCH_CANDIDATES = ['main', 'master'];

/**
 * Parse `git remote -v` output into ordered unique remote names and first-seen
 * fetch URLs. Splits on the first tab and trailing ` (fetch)` suffix so local
 * paths or URLs containing spaces stay intact.
 * @param {string} stdout
 * @returns {{ names: string[], fetchUrls: Map<string, string> }}
 */
function parseRemoteVerbose(stdout) {
  const names = [];
  const seenNames = new Set();
  const fetchUrls = new Map();
  for (const line of String(stdout || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const tabIndex = line.indexOf('\t');
    const rawName = (tabIndex >= 0 ? line.slice(0, tabIndex) : line).trim();
    const name = safeRefName(rawName);
    if (!name) continue;
    if (!seenNames.has(name)) {
      seenNames.add(name);
      names.push(name);
    }
    if (tabIndex < 0) continue;
    const rest = line.slice(tabIndex + 1);
    if (!rest.endsWith(' (fetch)')) continue;
    const url = rest.slice(0, -' (fetch)'.length).trim();
    if (url && !fetchUrls.has(name)) {
      fetchUrls.set(name, url);
    }
  }
  return { names, fetchUrls };
}

/**
 * Every helper below takes an optional `run` seam: a refresh passes the
 * read-context runner so sibling IPC calls reuse one set of child processes,
 * while every other caller keeps spawning directly.
 * @param {string} cwd
 * @param {(cwd: string, args: string[], limits?: object) => Promise<object>} [run]
 * @returns {Promise<{ names: string[], fetchUrls: Map<string, string> }>}
 */
async function listRemoteDetails(cwd, run = runGit) {
  const listed = await run(cwd, ['remote', '-v']);
  if (listed.code !== 0) return { names: [], fetchUrls: new Map() };
  return parseRemoteVerbose(listed.stdout);
}

/** @param {string} cwd */
async function listRemoteNames(cwd, run = runGit) {
  const { names } = await listRemoteDetails(cwd, run);
  return names;
}

async function resolvePrimaryRemoteName(cwd, run = runGit) {
  const remotes = await listRemoteNames(cwd, run);
  const primary = remotes.includes('origin') ? 'origin' : (remotes[0] || null);
  return primary ? safeRefName(primary) : null;
}

/**
 * Prefer origin, else the first non-unknown remote, else the first remote.
 * @param {{ names: string[], fetchUrls: Map<string, string> }} remoteDetails
 * @returns {{ provider: object, remoteName: string, remoteUrl: string } | null}
 */
function selectProviderContextFromRemotes(remoteDetails) {
  const candidates = [];
  for (const name of remoteDetails.names) {
    const remoteUrl = remoteDetails.fetchUrls.get(name);
    if (!remoteUrl) continue;
    const provider = providerFromRemoteUrl(remoteUrl);
    if (!provider) continue;
    candidates.push({ provider, remoteName: name, remoteUrl });
  }
  return candidates.find((item) => item.remoteName === 'origin')
    || candidates.find((item) => item.provider.kind !== 'unknown')
    || candidates[0]
    || null;
}

/**
 * Prefer origin, else the first non-unknown remote.
 * @param {string} cwd
 * @returns {Promise<{ provider: object, remoteName: string, remoteUrl: string } | null>}
 */
async function selectProviderContext(cwd, run = runGit) {
  const remoteDetails = await listRemoteDetails(cwd, run);
  return selectProviderContextFromRemotes(remoteDetails);
}

/** Change-request wording for progress phases. */
function changeRequestTerms(provider) {
  if (provider?.kind === 'gitlab') return { shortLabel: 'MR', singular: 'merge request' };
  if (provider?.kind === 'unknown') return { shortLabel: 'change request', singular: 'change request' };
  return { shortLabel: 'PR', singular: 'pull request' };
}

async function defaultRefName(cwd, hasPrimaryRemote, run = runGit) {
  // Default branch from the primary remote, not a hardcoded origin.
  if (hasPrimaryRemote) {
    const primary = await resolvePrimaryRemoteName(cwd, run);
    if (primary) {
      const symbolic = await run(cwd, ['symbolic-ref', '--quiet', `refs/remotes/${primary}/HEAD`]);
      if (symbolic.code === 0) {
        const prefix = `refs/remotes/${primary}/`;
        const raw = symbolic.stdout.trim();
        const name = safeRefName(raw.startsWith(prefix) ? raw.slice(prefix.length) : raw.replace(/^refs\/remotes\/[^/]+\//, ''));
        if (name) return name;
      }
    }
  }
  const probes = await Promise.all(
    DEFAULT_BASE_BRANCH_CANDIDATES.map((candidate) => (
      run(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${candidate}`])
    )),
  );
  for (let index = 0; index < DEFAULT_BASE_BRANCH_CANDIDATES.length; index += 1) {
    if (probes[index].code === 0) return DEFAULT_BASE_BRANCH_CANDIDATES[index];
  }
  return null;
}

/**
 * Normalize and deduplicate candidate base branch names while preserving order.
 * @param {(string | null | undefined)[]} rawCandidates
 * @param {string | null} primary
 * @param {string} refName
 * @returns {string[]}
 */
function normalizeBaseBranchCandidates(rawCandidates, primary, refName) {
  const normalizedCandidates = [];
  const seen = new Set();
  for (const candidate of rawCandidates) {
    if (!candidate) continue;
    let normalized = candidate;
    if (normalized.startsWith('origin/')) normalized = normalized.slice('origin/'.length);
    else if (primary && primary !== 'origin' && normalized.startsWith(`${primary}/`)) {
      normalized = normalized.slice(primary.length + 1);
    }
    const safeNormalized = safeRefName(normalized);
    if (!safeNormalized || safeNormalized === refName || seen.has(safeNormalized)) continue;
    seen.add(safeNormalized);
    normalizedCandidates.push(safeNormalized);
  }
  return normalizedCandidates;
}

/**
 * No-upstream base: gh-merge-base, then default, then main/master.
 * Prefers the primary remote-tracking ref when it exists.
 * @param {string} cwd
 * @param {string} refName
 * @returns {Promise<string | null>}
 */
async function resolveBaseBranchForNoUpstream(cwd, refName, run = runGit) {
  const configuredPromise = run(cwd, ['config', '--get', `branch.${refName}.gh-merge-base`]);
  const primary = await resolvePrimaryRemoteName(cwd, run);
  const [configured, defaultRef] = await Promise.all([
    configuredPromise,
    defaultRefName(cwd, Boolean(primary), run),
  ]);
  const normalizedCandidates = normalizeBaseBranchCandidates([
    configured.code === 0 ? configured.stdout.trim() : '',
    defaultRef,
    ...DEFAULT_BASE_BRANCH_CANDIDATES,
  ], primary, refName);
  if (normalizedCandidates.length === 0) return null;
  const refPatterns = [];
  for (const normalized of normalizedCandidates) {
    if (primary) refPatterns.push(`refs/remotes/${primary}/${normalized}`);
    refPatterns.push(`refs/heads/${normalized}`);
  }
  const refs = await run(cwd, ['for-each-ref', '--format=%(refname)', ...refPatterns]);
  if (refs.code !== 0) return null;
  const existing = new Set(
    String(refs.stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
  );
  for (const normalized of normalizedCandidates) {
    if (primary && existing.has(`refs/remotes/${primary}/${normalized}`)) {
      return `${primary}/${normalized}`;
    }
    if (existing.has(`refs/heads/${normalized}`)) {
      return normalized;
    }
  }
  return null;
}

async function computeAheadCountAgainstBase(cwd, refName, run = runGit) {
  const baseRef = safeRefName(await resolveBaseBranchForNoUpstream(cwd, refName, run));
  if (!baseRef) return { count: 0, unreliable: false };
  const listed = await run(cwd, ['rev-list', '--count', '--end-of-options', `${baseRef}..HEAD`]);
  if (listed.code !== 0) return { count: 0, unreliable: true };
  const count = Number(listed.stdout.trim());
  if (!Number.isFinite(count)) return { count: 0, unreliable: true };
  return { count: Math.max(0, count), unreliable: false };
}

async function resolveCurrentUpstream(cwd, run = runGit) {
  const up = await run(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  const ref = up.stdout.trim();
  if (up.code !== 0 || !ref || ref === '@{upstream}') return null;
  const remotes = await listRemoteNames(cwd, run);
  for (const remote of remotes) {
    const prefix = `${remote}/`;
    if (ref.startsWith(prefix)) {
      const branchName = safeRefName(ref.slice(prefix.length));
      if (!branchName) return null;
      return { remoteName: remote, branchName, upstreamRef: `${remote}/${branchName}` };
    }
  }
  const slash = ref.indexOf('/');
  if (slash <= 0 || slash === ref.length - 1) return null;
  const remoteName = safeRefName(ref.slice(0, slash));
  const branchName = safeRefName(ref.slice(slash + 1));
  if (!remoteName || !branchName) return null;
  return { remoteName, branchName, upstreamRef: `${remoteName}/${branchName}` };
}

async function resolvePushRemoteName(cwd, refName) {
  const branchPush = await runGit(cwd, ['config', '--get', `branch.${refName}.pushRemote`]);
  if (branchPush.code === 0 && branchPush.stdout.trim()) return safeRefName(branchPush.stdout);
  const pushDefault = await runGit(cwd, ['config', '--get', 'remote.pushDefault']);
  if (pushDefault.code === 0 && pushDefault.stdout.trim()) return safeRefName(pushDefault.stdout);
  return resolvePrimaryRemoteName(cwd);
}

/**
 * Strip a remote-name prefix from a local ref.
 * @param {string} cwd
 * @param {string} branchName
 * @returns {Promise<string>}
 */
async function resolvePublishBranchName(cwd, branchName) {
  const remotes = await listRemoteNames(cwd);
  const trimmed = String(branchName || '').trim();
  for (const remoteName of remotes) {
    const prefix = `${remoteName}/`;
    if (trimmed.startsWith(prefix)) {
      const rest = trimmed.slice(prefix.length).trim();
      if (rest) return rest;
    }
  }
  return trimmed;
}

/**
 * Find the first remote whose URL matches `targetUrl`.
 * @param {string} cwd
 * @param {string} targetUrl
 * @returns {Promise<string | null>}
 */
async function resolveRemoteNameForUrl(cwd, targetUrl) {
  const expected = normalizeGitRemoteUrl(targetUrl);
  for (const name of await listRemoteNames(cwd)) {
    const safeName = safeRefName(name);
    if (!safeName) continue;
    const url = await runGit(cwd, ['remote', 'get-url', '--end-of-options', safeName]);
    if (url.code === 0 && normalizeGitRemoteUrl(url.stdout) === expected) return safeName;
  }
  return null;
}

/**
 * Resolve validated `git push` arguments and resulting upstream ref.
 * @param {string} cwd
 * @param {{ hasUpstream?: boolean, refName: string }} status
 * @returns {Promise<{ ok: true, args: string[], upstreamBranch: string | null } | { ok: false, error: string }>}
 */
async function resolvePushPlan(cwd, status) {
  if (status.hasUpstream) {
    const upstream = await resolveCurrentUpstream(cwd);
    if (!upstream) return { ok: true, args: ['push'], upstreamBranch: null };
    const remote = safeRefName(upstream.remoteName);
    const branch = safeRefName(upstream.branchName);
    if (!remote || !branch) {
      return { ok: false, error: 'Cannot push because the configured upstream remote or branch name is invalid.' };
    }
    return {
      ok: true,
      args: ['push', '--end-of-options', remote, `HEAD:refs/heads/${branch}`],
      upstreamBranch: `${remote}/${branch}`,
    };
  }
  const remote = safeRefName(await resolvePushRemoteName(cwd, status.refName));
  if (!remote) {
    return { ok: false, error: 'Cannot push because no git remote is configured for this repository.' };
  }
  const publishBranch = safeRefName(await resolvePublishBranchName(cwd, status.refName));
  if (!publishBranch) {
    return { ok: false, error: 'Cannot push because the current branch name is invalid.' };
  }
  return {
    ok: true,
    args: ['push', '-u', '--end-of-options', remote, `HEAD:refs/heads/${publishBranch}`],
    upstreamBranch: `${remote}/${publishBranch}`,
  };
}

module.exports = {
  normalizeGitRemoteUrl,
  parseGitHubRepositoryNameWithOwner,
  providerFromRemoteUrl,
  listRemoteDetails,
  listRemoteNames,
  resolvePrimaryRemoteName,
  resolveRemoteNameForUrl,
  selectProviderContext,
  selectProviderContextFromRemotes,
  changeRequestTerms,
  defaultRefName,
  resolveBaseBranchForNoUpstream,
  computeAheadCountAgainstBase,
  resolveCurrentUpstream,
  resolvePushRemoteName,
  resolvePushPlan,
};
