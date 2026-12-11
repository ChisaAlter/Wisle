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
