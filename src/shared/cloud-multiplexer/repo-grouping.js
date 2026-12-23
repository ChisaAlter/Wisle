'use strict';

/**
 * Pure, runtime-agnostic Git remote normalization and `.git/config` URL extraction
 * helpers shared across Electron Main (`cloud-share-streams.js`, `git-remote-key.js`)
 * and renderer/browser (`cloud-multiplexer`, `dsh-cloud`).
 *
 * Canonical form (Scheme A): `<host[:non-default-port]>/<owner>/<repo>` (lowercased,
 * credentials stripped, trailing `/` and `.git` removed).
 * Examples:
 * - `git@github.com:Owner/Repo.git` -> `'github.com/owner/repo'`
 * - `https://github.com/Owner/Repo.git` -> `'github.com/owner/repo'`
 * - `ssh://git@github.com/Owner/Repo` -> `'github.com/owner/repo'`
 */

const SUPPORTED_SCHEMES = new Set(['http:', 'https:', 'ssh:', 'git:', 'git+http:', 'git+https:', 'git+ssh:']);
const DEFAULT_PORTS = Object.freeze({
  'http:': '80',
  'git+http:': '80',
  'https:': '443',
  'git+https:': '443',
  'ssh:': '22',
  'git+ssh:': '22',
  'git:': '9418',
});

/**
 * Strip leading/trailing slashes and optional trailing `.git` suffix from a repo path.
 * @param {string} rawPath
 * @returns {string}
 */
function normalizeRepoPath(rawPath) {
  let clean = rawPath.replaceAll('\\', '/').replace(/\/+/g, '/');
  clean = clean.replace(/^\/+/, '').replace(/\/+$/, '');
  if (!clean) return '';
  if (clean.toLowerCase().endsWith('.git')) {
    clean = clean.slice(0, -4).replace(/\/+$/, '');
  }
  return clean.toLowerCase();
}

/**
 * Normalize a standard scheme-prefixed Git remote URL (`https://`, `ssh://`, `git://`, ...).
 * @param {string} trimmed
 * @returns {string}
 */
function normalizeSchemeUrl(trimmed) {
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return '';
  }
  const proto = parsed.protocol.toLowerCase();
  if (!SUPPORTED_SCHEMES.has(proto)) return '';
  const host = parsed.hostname.toLowerCase();
  if (!host) return '';
  const port = parsed.port && parsed.port !== DEFAULT_PORTS[/** @type {keyof typeof DEFAULT_PORTS} */ (proto)]
    ? `:${parsed.port}`
    : '';
  const repoPath = normalizeRepoPath(parsed.pathname);
  if (!repoPath) return '';
  return `${host}${port}/${repoPath}`;
}

/**
 * Normalize SCP-like SSH syntax (`git@github.com:Owner/Repo.git` or `github.com:Owner/Repo.git`).
 * Rejects Windows drive paths (`C:\...`, `C:/...`) and local paths.
 * @param {string} trimmed
 * @returns {string}
 */
function normalizeScpUrl(trimmed) {
  // Reject Windows drive letters (`C:...`) and paths starting with `/` or `.`.
  if (/^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('.')) return '';
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx <= 0) return '';
  const authority = trimmed.slice(0, colonIdx);
  const rawPath = trimmed.slice(colonIdx + 1).split(/[?#]/)[0];
  if (!rawPath || authority.includes('/') || authority.includes('\\')) return '';
  const atIdx = authority.lastIndexOf('@');
  const hostPart = (atIdx >= 0 ? authority.slice(atIdx + 1) : authority).trim().toLowerCase();
  // Require a plausible hostname (dotted domain, bracketed IPv6, or localhost) when no user@ prefix.
  if (!hostPart || hostPart.length < 2) return '';
  if (atIdx < 0 && !hostPart.includes('.') && hostPart !== 'localhost') return '';
  const repoPath = normalizeRepoPath(rawPath);
  if (!repoPath) return '';
  return `${hostPart}/${repoPath}`;
}

/**
 * Normalize a raw Git remote URL into a canonical lowercase `<host>/<path>` grouping key.
 * Returns `''` for empty, local-filesystem, or invalid URLs.
 * @param {unknown} rawUrl
 * @returns {string}
 */
function normalizeGitRemoteUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed || /\s/.test(trimmed)) return '';
  if (trimmed.includes('://')) return normalizeSchemeUrl(trimmed);
  return normalizeScpUrl(trimmed);
}

/**
 * Parse a `[remote "<name>"]` section header, returning the remote name or `null`.
 * @param {string} line
 * @returns {string | null}
 */
function parseRemoteSectionName(line) {
  const secMatch = line.match(/^\[([^\]]+)\]/);
  if (!secMatch) return null;
  const remoteMatch = secMatch[1].trim().match(/^remote\s+"([^"]+)"$/i);
  return remoteMatch ? remoteMatch[1] : null;
}

/**
 * Parse a `url = <value>` entry line inside a remote section, returning the unquoted URL or `''`.
 * @param {string} line
 * @returns {string}
 */
function parseRemoteUrlEntry(line) {
  const eqIdx = line.indexOf('=');
  if (eqIdx <= 0) return '';
  if (line.slice(0, eqIdx).trim().toLowerCase() !== 'url') return '';
  const raw = line.slice(eqIdx + 1).trim();
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    return raw.slice(1, -1).trim();
  }
  return raw.replace(/\s+[#;].*$/, '').trim();
}

/**
 * Parse raw `.git/config` text and extract the preferred remote URL (`origin` first,
 * falling back to the first `[remote "..."]` section with a non-empty `url = ...`).
 * @param {unknown} configText
 * @returns {string}
 */
function extractGitRemoteUrlFromConfigText(configText) {
  if (typeof configText !== 'string' || !configText) return '';
  /** @type {Map<string, string>} */
  const remotes = new Map();
  /** @type {string | null} */
  let currentRemote = null;

  for (const rawLine of configText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[')) {
      currentRemote = parseRemoteSectionName(line);
      continue;
    }
    if (!currentRemote) continue;
    const url = parseRemoteUrlEntry(line);
    if (url) remotes.set(currentRemote, url);
  }

  return remotes.get('origin') || remotes.values().next().value || '';
}

module.exports = {
  normalizeGitRemoteUrl,
  extractGitRemoteUrlFromConfigText,
};
