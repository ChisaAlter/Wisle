'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const releaseSource = require('./release-source');

function makeRelease(tag, extra = {}) {
  const version = tag.replace(/^v/i, '');
  return {
    tag_name: tag,
    draft: false,
    prerelease: false,
    html_url: `https://example.test/releases/${tag}`,
    body: `notes ${tag}`,
    assets: [
      { name: `Wisle-Setup-${version}.exe`, size: 1000, browser_download_url: `https://example.test/${version}.exe` },
      { name: 'SHA512SUMS.txt', size: 128, browser_download_url: 'https://example.test/SHA512SUMS.txt' },
    ],
    ...extra,
  };
}

test('CNB releaseRaw excludes drafts and mirror staging uploads while honoring stable vs nightly channels', async (t) => {
  const previousFetch = global.fetch;
  const rows = [
    makeRelease('v2.0.0', { draft: true, prerelease: false }),
    makeRelease('v1.9.0', { draft: false, prerelease: true }), // mirror staging upload (stable tag + prerelease=true)
    makeRelease('v1.2.3-nightly.2', { draft: false, prerelease: true }),
    makeRelease('v1.2.3-nightly.10', { draft: false, prerelease: true }),
    makeRelease('v1.2.2', { draft: false, prerelease: false }),
  ];
  global.fetch = async () => ({ ok: true, status: 200, json: async () => rows });
  t.after(() => { global.fetch = previousFetch; });

  const stable = await releaseSource.releaseRaw('cnb', null, { channel: 'stable' });
  assert.equal(stable?.tag_name, 'v1.2.2', 'stable channel ignores drafts, staging uploads, and prereleases');

  const nightly = await releaseSource.releaseRaw('cnb', null, { channel: 'nightly' });
  assert.equal(nightly?.tag_name, 'v1.2.3-nightly.10', 'nightly channel picks highest published prerelease and skips staging uploads');
});

test('GitHub releaseRaw queries /releases/latest on stable and scans published desktop releases on nightly', async (t) => {
  const previousFetch = global.fetch;
  const urls = [];
  const stableRel = makeRelease('v1.2.2');
  const nightlyRel = makeRelease('v1.2.3-nightly.1', { prerelease: true });
  const draftRel = makeRelease('v9.9.9-nightly.1', { draft: true, prerelease: true });
  const componentRel = makeRelease('magpie-v9.9.9');
  global.fetch = async (url) => {
    const href = String(url);
    urls.push(href);
    const body = href.endsWith('/releases/latest')
      ? stableRel
      : [draftRel, componentRel, nightlyRel, stableRel];
    return { ok: true, status: 200, json: async () => body };
  };
  t.after(() => { global.fetch = previousFetch; });

  const stable = await releaseSource.releaseRaw('github', null, { channel: 'stable' });
  assert.equal(stable?.tag_name, 'v1.2.2');
  assert.ok(urls[0].endsWith('/releases/latest'));

  const nightly = await releaseSource.releaseRaw('github', null, { channel: 'nightly' });
  assert.equal(nightly?.tag_name, 'v1.2.3-nightly.1');
  assert.ok(urls[1].includes('/releases?per_page=30'));
});

test('latestFor never triggers a downgrade when a nightly build returns to stable', async (t) => {
  const previousFetch = global.fetch;
  const stableOlder = makeRelease('v1.2.2');
  const stableNewer = makeRelease('v1.2.3');
  let currentFeed = stableOlder;
  global.fetch = async () => ({ ok: true, status: 200, json: async () => currentFeed });
  t.after(() => { global.fetch = previousFetch; });

  const noDowngrade = await releaseSource.latestFor('github', { installedVersion: '1.2.3-nightly.1', channel: 'stable' });
  assert.equal(noDowngrade.status, 'current');
  assert.equal(noDowngrade.latest, '1.2.2');

  currentFeed = stableNewer;
  const upgrade = await releaseSource.latestFor('github', { installedVersion: '1.2.3-nightly.1', channel: 'stable' });
  assert.equal(upgrade.status, 'available');
  assert.equal(upgrade.latest, '1.2.3');
});

test('CNB exact tag lookups allow published prerelease tags regardless of channel while still rejecting drafts and staging uploads', async (t) => {
  const { fetchRouteReleaseRaw } = require('../main/update-route-fetch');
  const previousFetch = global.fetch;
  const byTag = {
    'v1.2.3-nightly.10': makeRelease('v1.2.3-nightly.10', { prerelease: true }),
    'v1.2.3-rc.1': makeRelease('v1.2.3-rc.1', { prerelease: true }),
    'v2.0.0': makeRelease('v2.0.0', { prerelease: true }), // mirror staging upload
    'v2.0.1-nightly.1': makeRelease('v2.0.1-nightly.1', { draft: true, prerelease: true }),
    'magpie-v1.0.0': makeRelease('magpie-v1.0.0', { prerelease: false }),
  };
  global.fetch = async (url) => {
    const tag = decodeURIComponent(String(url).split('/releases/tags/')[1] || '');
    const body = byTag[tag];
    if (!body) return { ok: false, status: 404, json: async () => null };
    return { ok: true, status: 200, json: async () => body };
  };
  t.after(() => { global.fetch = previousFetch; });

  for (const tag of ['v1.2.3-nightly.10', 'v1.2.3-rc.1']) {
    const launcherRawDefault = await releaseSource.releaseRaw('cnb', tag);
    assert.equal(launcherRawDefault?.tag_name, tag);
    const launcherRawStable = await releaseSource.releaseRaw('cnb', tag, { channel: 'stable' });
    assert.equal(launcherRawStable?.tag_name, tag);
    const mainRaw = await fetchRouteReleaseRaw({
      route: 'cnb',
      tag,
      userAgentVersion: '1.2.3-nightly.2',
      githubJson: async () => null,
      compareVersions: () => 0,
      channel: 'stable',
    });
    assert.equal(mainRaw?.tag_name, tag);
  }

  for (const rejectedTag of ['v2.0.0', 'v2.0.1-nightly.1', 'magpie-v1.0.0']) {
    assert.equal(await releaseSource.releaseRaw('cnb', rejectedTag), null);
    assert.equal(await fetchRouteReleaseRaw({
      route: 'cnb',
      tag: rejectedTag,
      userAgentVersion: '1.2.3',
      githubJson: async () => null,
      compareVersions: () => 0,
      channel: 'nightly',
    }), null);
  }
});
