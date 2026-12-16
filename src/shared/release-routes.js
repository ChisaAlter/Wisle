'use strict';

// Static release route definitions and pure release-metadata normalizers
// shared by src/main/update.js and src/launcher/release-source.js.

const GITHUB_OWNER = 'ChisaAlter';
const GITHUB_REPO = 'Wisle';
const REPO_URL = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}`;
const RELEASES_PAGE = `${REPO_URL}/releases`;

/** @type {Record<string, { id: string, label: string, detail: string, verified: boolean, apiBase: string, page: string }>} */
const ROUTES = {
  github: {
    id: 'github',
    label: 'GitHub',
    detail: '国外线路 · GitHub Releases 直连',
    verified: true,
    apiBase: `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}`,
    page: RELEASES_PAGE,
  },
  cnb: {
    id: 'cnb',
    label: 'CNB',
    detail: '国内线路 · CNB 镜像',
    // Public metadata uses cnb.cool; api.cnb.cool requires a token.
    // v0.3.3 original attachments passed anonymous size and SHA512 parity.
    verified: true,
    apiBase: 'https://cnb.cool/ayasealter/WhaleIsle/-',
    page: 'https://cnb.cool/ayasealter/WhaleIsle/-/releases',
  },
};

// GitHub release hosts are often unreachable without a proxy in mainland China.
const CHINA_TIME_ZONES = new Set([
  'Asia/Shanghai',
  'Asia/Chongqing',
  'Asia/Chungking',
  'Asia/Harbin',
  'Asia/Urumqi',
  'Asia/Kashgar',
  'PRC',
]);

// Mirror uploads are staged as prereleases. Select stable versions by version
// number so a later backfill of an older release does not become the update.
const DESKTOP_TAG_RE = /^(?:v)?\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?$/i;
const PRERELEASE_TAG_RE = /^(?:v)?\d+\.\d+\.\d+-[0-9a-z.-]+(?:\+[0-9a-z.-]+)?$/i;
const CNB_PAGE_SIZE = 100;
const CNB_MAX_PAGES = 5;

/** @param {any} value */
function normalizeRoute(value) {
  const saved = String(value || '').trim().toLowerCase();
  const key = saved === 'gitee' ? 'cnb' : saved;
  return ROUTES[key] ? key : '';
}

/**
 * Route used until the user picks one: CNB on mainland-China systems
 * (Simplified Chinese locale or a China time zone), GitHub elsewhere and
 * outside a ready Electron app.
 * @param {{ locale?: string, timeZone?: string } | null} [region]
 */
function defaultRouteForRegion(region) {
  if (!region) return 'github';
  return /^zh-(cn|hans)\b/i.test(region.locale || '') || CHINA_TIME_ZONES.has(region.timeZone || '') ? 'cnb' : 'github';
}

function listRoutes() {
  return Object.values(ROUTES).map(({ id, label, detail, verified, page }) => ({
    id,
    label,
    detail,
    verified,
    page,
  }));
}

/**
 * @template {object} T
 * @param {string} route
 * @param {T} [extra]
 */
function routeSnapshot(route, extra = /** @type {T} */ ({})) {
  const desc = ROUTES[route];
  return {
    route,
    repoUrl: desc.page.replace(/(?:\/-)?\/releases$/, ''),
    releasesUrl: desc.page,
    ...extra,
  };
}

// Both providers expose GitHub-shaped release fields.
/** @param {any} release */
function normalizeAssets(release) {
  if (!release || !Array.isArray(release.assets)) {
    return release;
  }
  return {
    ...release,
    assets: release.assets.map((/** @type {any} */ asset) => ({
      ...asset,
      browser_download_url: asset?.browser_download_url || asset?.download_url || '',
    })),
  };
}

/**
 * Validate that a CNB release row is a published desktop release rather than a
 * draft, component tag, or incomplete stable-tag mirror staging upload.
 * Exact tag lookups use this directly so prerelease tags stay reachable regardless of channel.
 * @param {any} row
 */
function isPublishedCnbDesktopRelease(row) {
  if (!row || row.draft) {
    return false;
  }
  const tag = String(row.tag_name || row.name || '').trim();
  if (!DESKTOP_TAG_RE.test(tag)) {
    return false;
  }
  const isPrereleaseTag = PRERELEASE_TAG_RE.test(tag);
  // Mirror staging uploads reuse a stable tag with prerelease=true while
  // attachments are still uploading; only published stable releases or
  // prerelease-tagged builds are eligible.
  return !row.prerelease || isPrereleaseTag;
}

/**
 * @param {any} row
 * @param {{ channel?: 'stable' | 'nightly' }} [options]
 */
function isCnbDesktopRelease(row, { channel = 'stable' } = {}) {
  if (!isPublishedCnbDesktopRelease(row)) {
    return false;
  }
  if (channel === 'nightly') {
    return true;
  }
  const tag = String(row.tag_name || row.name || '').trim();
  return !PRERELEASE_TAG_RE.test(tag);
}

module.exports = {
  GITHUB_OWNER,
  GITHUB_REPO,
  REPO_URL,
  RELEASES_PAGE,
  ROUTES,
  DESKTOP_TAG_RE,
  CNB_PAGE_SIZE,
  CNB_MAX_PAGES,
  normalizeRoute,
  defaultRouteForRegion,
  listRoutes,
  routeSnapshot,
  normalizeAssets,
  isPublishedCnbDesktopRelease,
  isCnbDesktopRelease,
};
