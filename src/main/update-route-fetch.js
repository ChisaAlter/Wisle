'use strict';

// Route-aware release metadata fetching (GitHub / CNB) used by src/main/update.js.

const { systemFetch } = require('./system-proxy');
const { CHECK_TIMEOUT_MS, isTimeoutError } = require('./update-checksum');
const {
  ROUTES,
  DESKTOP_TAG_RE,
  CNB_PAGE_SIZE,
  CNB_MAX_PAGES,
  isCnbDesktopRelease,
} = require('../shared/release-routes');

/**
 * @param {string} url
 * @param {string} userAgentVersion
 * @param {number} [timeoutMs]
 * @param {{ signal?: AbortSignal }} [options]
 */
async function cnbJson(url, userAgentVersion, timeoutMs = CHECK_TIMEOUT_MS, { signal } = {}) {
  let response;
  try {
    response = await systemFetch(url, {
      headers: {
        Accept: 'application/vnd.cnb.api+json',
        'User-Agent': `Deepseek-Harness-Desktop/${userAgentVersion}`,
      },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (isTimeoutError(error)) {
      throw new Error(`CNB 请求超时（${Math.round(timeoutMs / 1000)}s）`, { cause: error });
    }
    throw error;
  }
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`CNB ${response.status}`);
  }
  return response.json();
}

/**
 * @param {string} apiBase
 * @param {string} userAgentVersion
 * @param {{ timeoutMs?: number, signal?: AbortSignal, minDesktopCount?: number, channel?: 'stable' | 'nightly' }} [options]
 */
async function fetchCnbDesktopReleases(apiBase, userAgentVersion, { timeoutMs, signal, minDesktopCount = Infinity, channel = 'stable' } = {}) {
  /** @type {any[]} */
  const desktop = [];
  const seen = new Set();
  for (let page = 1; page <= CNB_MAX_PAGES; page += 1) {
    const list = await cnbJson(
      `${apiBase}/releases?page_size=${CNB_PAGE_SIZE}&page=${page}`,
      userAgentVersion,
      timeoutMs,
      { signal },
    );
    const rows = Array.isArray(list) ? list : [];
    if (rows.length === 0) break;
    for (const row of rows) {
      if (!isCnbDesktopRelease(row, { channel })) continue;
      const key = String(row.tag_name || row.id || '');
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      desktop.push(row);
    }
    if (desktop.length >= minDesktopCount) break;
    if (desktop.length > 0 && rows.length < CNB_PAGE_SIZE) break;
  }
  return desktop;
}

/**
 * @param {{ route: string, tag: string | null | undefined, userAgentVersion: string, githubJson: (url: string, timeoutMs?: number, options?: { signal?: AbortSignal }) => Promise<any>, compareVersions: (a: string, b: string) => number, timeoutMs?: number, signal?: AbortSignal, channel?: 'stable' | 'nightly' }} params
 */
async function fetchRouteReleaseRaw({ route, tag, userAgentVersion, githubJson, compareVersions, timeoutMs, signal, channel = 'stable' }) {
  const desc = ROUTES[route];
  if (!desc) return null;
  const activeChannel = channel === 'nightly' ? 'nightly' : 'stable';
  const fetchJson = (/** @type {string} */ url) => (
    route === 'cnb' ? cnbJson(url, userAgentVersion, timeoutMs, { signal }) : githubJson(url, timeoutMs, { signal })
  );
  if (tag) {
    const release = await fetchJson(`${desc.apiBase}/releases/tags/${encodeURIComponent(String(tag).trim())}`);
    return route === 'cnb' && !isCnbDesktopRelease(release, { channel: activeChannel }) ? null : release;
  }
  if (route === 'cnb') {
    const list = await fetchCnbDesktopReleases(desc.apiBase, userAgentVersion, { timeoutMs, signal, channel: activeChannel });
    return list.sort((a, b) => compareVersions(b.tag_name || b.name, a.tag_name || a.name))[0] || null;
  }
  if (activeChannel === 'nightly') {
    const list = await fetchJson(`${desc.apiBase}/releases?per_page=30`);
    const published = (Array.isArray(list) ? list : []).filter((/** @type {any} */ row) => {
      if (!row || row.draft) return false;
      const versionTag = String(row.tag_name || row.name || '').trim();
      return DESKTOP_TAG_RE.test(versionTag);
    });
    return published.sort((a, b) => compareVersions(b.tag_name || b.name, a.tag_name || a.name))[0] || null;
  }
  return fetchJson(`${desc.apiBase}/releases/latest`);
}

module.exports = {
  fetchCnbDesktopReleases,
  fetchRouteReleaseRaw,
};
