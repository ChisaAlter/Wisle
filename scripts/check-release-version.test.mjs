import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  assertReleaseVersion,
  checkReleaseAgainstLatest,
  fetchLatestDesktopTag,
  latestDesktopTagFromReleases,
} from './check-release-version.mjs';

const CLI_PATH = fileURLToPath(new URL('./check-release-version.mjs', import.meta.url));

test('release version matches candidate and advances latest semantically', () => {
  assert.doesNotThrow(() => assertReleaseVersion('v0.3.3', '0.3.3', 'v0.3.2'));
  assert.doesNotThrow(() => assertReleaseVersion('v0.3.10', '0.3.10', 'v0.3.9'));
  assert.throws(() => assertReleaseVersion('v0.3.3', '0.3.3', 'v0.3.3'), /newer/);
  assert.throws(() => assertReleaseVersion('v0.3.3', '0.3.3', 'v0.3.4'), /newer/);
  assert.throws(() => assertReleaseVersion('v0.3.3', '0.3.4'), /match/);
  assert.throws(() => assertReleaseVersion('v0.3.3-beta', '0.3.3-beta'), /stable/);
});

test('0.3.19==0.3.19 and lower versions are rejected while 0.3.20>0.3.19 passes', () => {
  assert.throws(() => assertReleaseVersion('v0.3.19', '0.3.19', 'v0.3.19'), /must be newer than current latest v0\.3\.19/);
  assert.throws(() => assertReleaseVersion('v0.3.19', '0.3.19', 'v0.3.20'), /must be newer/);
  assert.throws(() => assertReleaseVersion('v0.3.9', '0.3.9', 'v0.3.10'), /must be newer/);
  assert.doesNotThrow(() => assertReleaseVersion('v0.3.20', '0.3.20', 'v0.3.19'));
});

test('latestDesktopTagFromReleases ignores non-desktop, draft and prerelease tags and compares semver', () => {
  assert.equal(latestDesktopTagFromReleases([
    { tag_name: 'whalebridge-v99.0.0', draft: false, prerelease: false },
    { tag_name: 'android-v9.9.9', draft: false, prerelease: false },
    { tag_name: 'magpie-v0.1.4708', draft: false, prerelease: false },
    { tag_name: 'v9.9.9', draft: true, prerelease: false },
    { tag_name: 'v9.8.0', draft: false, prerelease: true },
    { tag_name: 'v0.3.9', draft: false, prerelease: false },
    { tag_name: 'v0.3.19', draft: false, prerelease: false },
  ]), 'v0.3.19');
  assert.equal(latestDesktopTagFromReleases([]), undefined);
  assert.equal(latestDesktopTagFromReleases([{ tag_name: 'android-v9.9.9', draft: false, prerelease: false }]), undefined);
  assert.throws(() => latestDesktopTagFromReleases(null), /array/);
});

test('fetchLatestDesktopTag paginates all releases and finds cross-page semver maximum', async () => {
  const pages = {
    1: Array.from({ length: 100 }, (_, i) => ({ tag_name: `v0.1.${i}`, draft: false, prerelease: false })),
    2: Array.from({ length: 100 }, (_, i) => ({ tag_name: `v0.2.${i}`, draft: false, prerelease: false })),
    3: [
      { tag_name: 'whalebridge-v50.0.0', draft: false, prerelease: false },
      { tag_name: 'v0.3.18', draft: false, prerelease: false },
      { tag_name: 'v0.3.19', draft: false, prerelease: false },
    ],
  };
  const seen = [];
  const latest = await fetchLatestDesktopTag(async (apiPath) => {
    const page = Number(new URL(apiPath, 'https://api.github.com').searchParams.get('page'));
    seen.push(page);
    return pages[page];
  }, 'repos/ChisaAlter/Wisle');
  assert.equal(latest, 'v0.3.19');
  assert.deepEqual(seen, [1, 2, 3]);
});

test('checkReleaseAgainstLatest fails closed on stale or unpumped versions via injected request', async () => {
  const releases = [
    { tag_name: 'v0.3.19', draft: false, prerelease: false },
    { tag_name: 'android-v0.3.11', draft: false, prerelease: false },
  ];
  const request = async (apiPath) => {
    assert.ok(apiPath.startsWith('repos/ChisaAlter/Wisle/releases?'));
    return releases;
  };
  await assert.rejects(
    checkReleaseAgainstLatest({ version: '0.3.19', intent: 'primary', request, repo: 'ChisaAlter/Wisle' }),
    /must be newer than current latest v0\.3\.19/,
  );
  await assert.rejects(
    checkReleaseAgainstLatest({ version: '0.3.18', intent: 'primary', request, repo: 'ChisaAlter/Wisle' }),
    /must be newer/,
  );
  const ok = await checkReleaseAgainstLatest({ version: '0.3.20', intent: 'primary', request, repo: 'ChisaAlter/Wisle' });
  assert.deepEqual(ok, { tag: 'v0.3.20', latestTag: 'v0.3.19' });
});

test('checkReleaseAgainstLatest allows macos-supplement on the published version without network and rejects bad intents', async () => {
  const request = async () => { throw new Error('network must not be called'); };
  assert.deepEqual(
    await checkReleaseAgainstLatest({ version: '0.3.19', intent: 'macos-supplement', request, repo: 'ChisaAlter/Wisle' }),
    { tag: 'v0.3.19' },
  );
  await assert.rejects(
    checkReleaseAgainstLatest({ version: '0.3.19-rc.1', intent: 'macos-supplement', request, repo: 'ChisaAlter/Wisle' }),
    /stable/,
  );
  await assert.rejects(
    checkReleaseAgainstLatest({ version: '0.3.20', intent: 'diagnostic', request, repo: 'ChisaAlter/Wisle' }),
    /Unsupported release intent/,
  );
  const first = await checkReleaseAgainstLatest({
    version: '1.0.0', intent: 'primary', request: async () => [], repo: 'owner/new-repo',
  });
  assert.deepEqual(first, { tag: 'v1.0.0' });
});

test('CLI positional mode exits non-zero on stale/mismatched tags and zero on newer tag', () => {
  const run = (args, extraEnv = {}) => spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
  });
  const pass = run(['v0.3.20', 'v0.3.19']);
  assert.equal(pass.status, 0, pass.stderr);
  assert.match(pass.stdout, /Release version verified: v0\.3\.20/);

  const equal = run(['v0.3.20', 'v0.3.20']);
  assert.equal(equal.status, 1);
  assert.match(equal.stderr, /must be newer/);

  const mismatch = run(['v0.3.19', 'v0.3.19']);
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /does not match stable package version 0\.3\.20/);

  const noTokenEnv = { ...process.env };
  delete noTokenEnv.GH_TOKEN;
  const missingToken = spawnSync(process.execPath, [CLI_PATH, '--latest-published', 'primary'], {
    encoding: 'utf8',
    env: { ...noTokenEnv, GITHUB_REPOSITORY: 'ChisaAlter/Wisle' },
  });
  assert.equal(missingToken.status, 1);
  assert.match(missingToken.stderr, /GH_TOKEN is required/);
});
