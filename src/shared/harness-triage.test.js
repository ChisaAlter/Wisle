'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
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
} = require('./harness-triage');

const SHA_A = '4b399c39a6d1479cd84ca591b4d7c88e24d38a96';
const SHA_B = '1111111111111111111111111111111111111111';
const SHA_C = '2222222222222222222222222222222222222222';
const SHA_D = '3333333333333333333333333333333333333333';

test('parseGithubOwnerRepo extracts owner and repo from URLs and slugs', () => {
  assert.deepEqual(
    parseGithubOwnerRepo('https://github.com/deepseek-ai/deepseek-harness.git'),
    { owner: 'deepseek-ai', repo: 'deepseek-harness' },
  );
  assert.deepEqual(
    parseGithubOwnerRepo('ChisaAlter/Wisle'),
    { owner: 'ChisaAlter', repo: 'Wisle' },
  );
  assert.throws(() => parseGithubOwnerRepo('not-a-repo'), /cannot parse GitHub owner\/repo/);
});

test('parseDshTagVersion and compareDshTags order prereleases and stable releases properly', () => {
  assert.deepEqual(parseDshTagVersion('dsh-v0.2.3-alpha.2'), {
    major: 0,
    minor: 2,
    patch: 3,
    prerelease: ['alpha', 2],
    raw: 'dsh-v0.2.3-alpha.2',
  });
  assert.equal(parseDshTagVersion('not-a-tag'), null);
  assert.ok(compareDshTags('dsh-v0.2.3-alpha.2', 'dsh-v0.2.3-alpha.10') < 0);
  assert.ok(compareDshTags('dsh-v0.2.3-alpha.10', 'dsh-v0.2.3-rc.1') < 0);
  assert.ok(compareDshTags('dsh-v0.2.3-rc.1', 'dsh-v0.2.3') < 0);
  assert.ok(compareDshTags('dsh-v0.2.3', 'dsh-v0.2.4-alpha.1') < 0);
});

test('filterNewerTags keeps only tags strictly newer than the current pin', () => {
  const pin = { ref: 'dsh-v0.2.3-alpha.2', sha: SHA_A };
  const candidates = [
    { ref: 'dsh-v0.2.2-rc.5', sha: SHA_B, prerelease: true, releaseName: '', releaseBody: '', publishedAt: null, htmlUrl: null },
    { ref: 'dsh-v0.2.3-alpha.2', sha: SHA_A, prerelease: true, releaseName: '', releaseBody: '', publishedAt: null, htmlUrl: null },
    { ref: 'dsh-v0.2.3', sha: SHA_D, prerelease: false, releaseName: '', releaseBody: '', publishedAt: null, htmlUrl: null },
    { ref: 'dsh-v0.2.3-rc.1', sha: SHA_C, prerelease: true, releaseName: '', releaseBody: '', publishedAt: null, htmlUrl: null },
    { ref: 'non-semver-tag', sha: SHA_B, prerelease: false, releaseName: '', releaseBody: '', publishedAt: null, htmlUrl: null },
  ];
  const filtered = filterNewerTags(candidates, pin);
  assert.deepEqual(filtered.map((c) => c.ref), ['dsh-v0.2.3-rc.1', 'dsh-v0.2.3']);
});

test('fetchJsonWithRetry retries rate limits and transient errors with bounded backoff', async () => {
  let calls = 0;
  const delays = [];
  const fakeFetch = async () => {
    calls += 1;
    if (calls === 1) {
      return new Response('rate limited', { status: 429, headers: { 'retry-after': '1' } });
    }
    if (calls === 2) {
      throw new Error('ECONNRESET');
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const data = await fetchJsonWithRetry('https://api.github.com/test', {
    fetchImpl: fakeFetch,
    maxAttempts: 4,
    baseDelayMs: 10,
    sleep: async (ms) => { delays.push(ms); },
  });
  assert.deepEqual(data, { ok: true });
  assert.equal(calls, 3);
  assert.equal(delays.length, 2);
});

test('fetchJsonWithRetry throws GITHUB_RATE_LIMIT when 403 rate limit exhausts retries', async () => {
  const fakeFetch = async () => new Response('limit', {
    status: 403,
    headers: { 'x-ratelimit-remaining': '0' },
  });
  await assert.rejects(
    () => fetchJsonWithRetry('https://api.github.com/test', {
      fetchImpl: fakeFetch,
      maxAttempts: 2,
      baseDelayMs: 1,
      sleep: async () => { /* no-op */ },
    }),
    (err) => err && err.code === 'GITHUB_RATE_LIMIT',
  );
});

test('discoverUpstreamReleases resolves annotated tags and filters against pin', async () => {
  const fakeFetch = async (url) => {
    const str = String(url);
    if (str.endsWith('/git/ref/tags/dsh-v0.2.4')) {
      return new Response(JSON.stringify({ object: { type: 'tag', sha: SHA_B } }), { status: 200 });
    }
    if (str.endsWith(`/git/tags/${SHA_B}`)) {
      return new Response(JSON.stringify({ object: { type: 'commit', sha: SHA_C } }), { status: 200 });
    }
    if (str.endsWith('/releases/tags/dsh-v0.2.4')) {
      return new Response(JSON.stringify({
        tag_name: 'dsh-v0.2.4',
        name: 'dsh-v0.2.4',
        prerelease: false,
        body: 'Fixes a critical crash on startup',
        published_at: '2026-12-01T00:00:00Z',
        html_url: 'https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.4',
      }), { status: 200 });
    }
    if (str.includes('/tags?')) {
      return new Response(JSON.stringify([
        { name: 'dsh-v0.2.3-alpha.2', commit: { sha: SHA_A } },
        { name: 'dsh-v0.2.3-rc.1', commit: { sha: SHA_C } },
      ]), { status: 200 });
    }
    if (str.includes('/releases?')) {
      return new Response(JSON.stringify([
        { tag_name: 'dsh-v0.2.3-rc.1', name: 'RC 1', prerelease: true, body: 'Release candidate', draft: false },
      ]), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const single = await discoverUpstreamReleases({
    pin: { ref: 'dsh-v0.2.3-alpha.2', sha: SHA_A },
    targetRef: 'dsh-v0.2.4',
    fetchImpl: fakeFetch,
  });
  assert.equal(single.length, 1);
  assert.equal(single[0].sha, SHA_C);
  assert.equal(single[0].prerelease, false);
  assert.match(single[0].releaseBody, /crash/);

  const discovered = await discoverUpstreamReleases({
    pin: { ref: 'dsh-v0.2.3-alpha.2', sha: SHA_A },
    fetchImpl: fakeFetch,
  });
  assert.deepEqual(discovered.map((c) => c.ref), ['dsh-v0.2.3-rc.1']);
});

test('classifyWisleDryRun classifies paths into 4 buckets with fork-marker precedence over deferrable paths', () => {
  const models = 'packages/client/ui-settings-models/src/client/index.ts';
  const result = classifyWisleDryRun({
    conflicts: [
      'packages/client/ui-theme/src/theme-settings.ts',
      'packages/client/ui-theme/tests/theme-family.client.spec.ts', // test file WITH fork marker -> forkMarkerConflict!
      'packages/bundle/web-app/cordis.patch.yml',
      'packages/core/agent/src/new-feature.ts',
      'pnpm-lock.yaml',
    ],
    changedFiles: [
      'packages/client/ui-theme/src/theme-settings.ts',
      'packages/client/ui-theme/tests/theme-family.client.spec.ts',
      models,
      'packages/client/ui-git/src/client/NewPanel.tsx',
      'packages/bundle/web-app/cordis.patch.yml',
      'packages/core/agent/src/new-feature.ts',
      'docs/changelog.md',
      'packages/core/agent/tests/unrelated.spec.ts',
      'pnpm-lock.yaml',
    ],
  });

  assert.deepEqual(result.conflicts.forkMarkerConflict, [
    'packages/client/ui-theme/src/theme-settings.ts',
    'packages/client/ui-theme/tests/theme-family.client.spec.ts',
  ]);
  assert.deepEqual(result.conflicts.desktopPackageOrComposition, [
    'packages/bundle/web-app/cordis.patch.yml',
  ]);
  assert.deepEqual(result.conflicts.upstreamOnlyCode, [
    'packages/core/agent/src/new-feature.ts',
  ]);
  assert.deepEqual(result.conflicts.deferrableChurn, ['pnpm-lock.yaml']);

  assert.ok(result.changedFiles.forkMarkerConflict.includes(models));
  const contract = result.affectedForkMarkers.find(m => m.file === models);
  assert.equal(contract?.slots?.['settings.models.header'], 'list/root');
  assert.ok(result.changedFiles.desktopPackageOrComposition.includes('packages/client/ui-git/src/client/NewPanel.tsx'));
  assert.ok(result.changedFiles.deferrableChurn.includes('docs/changelog.md'));
  assert.ok(result.changedFiles.deferrableChurn.includes('packages/core/agent/tests/unrelated.spec.ts'));
  assert.ok(result.affectedDesktopPackages.some((p) => p.dir === 'packages/client/ui-git'));
  assert.ok(result.affectedCompositionRows.some((r) => r.file === 'packages/bundle/web-app/cordis.patch.yml'));
});

test('assignTriagePriority scores Adopt, Review, and Deferrable while ignoring deferrable-only churn', () => {
  assert.equal(hasSecurityOrCrashKeywords('Fix CVE-2026-12345 auth bypass'), true);
  assert.equal(hasSecurityOrCrashKeywords('Update README and docs'), false);

  const deferrableOnly = classifyWisleDryRun({
    conflicts: ['pnpm-lock.yaml', 'docs/guide.md'],
    changedFiles: ['pnpm-lock.yaml', 'docs/guide.md', 'packages/foo/tests/bar.spec.ts'],
  });
  const prereleaseDeferrable = assignTriagePriority({
    prerelease: true,
    releaseBody: 'Docs and lockfile updates',
    classification: deferrableOnly,
  });
  assert.equal(prereleaseDeferrable.tier, 'Deferrable: Low Impact');
  assert.equal(prereleaseDeferrable.conflictSeverity, 'none');

  const stableClean = assignTriagePriority({
    prerelease: false,
    releaseBody: 'Stable release with polish',
    classification: deferrableOnly,
  });
  assert.equal(stableClean.tier, 'Priority: Adopt');

  const withForkConflict = classifyWisleDryRun({
    conflicts: ['packages/client/ui-theme/src/theme-settings.ts'],
    changedFiles: ['packages/client/ui-theme/src/theme-settings.ts'],
  });
  const moderateReview = assignTriagePriority({
    prerelease: false,
    releaseBody: 'Refactor theme settings',
    classification: withForkConflict,
  });
  assert.equal(moderateReview.tier, 'Review: Moderate Conflict');
  assert.equal(moderateReview.conflictSeverity, 'high');

  const securityOverride = assignTriagePriority({
    prerelease: true,
    releaseBody: 'Security hotfix for crash in parser',
    classification: withForkConflict,
  });
  assert.equal(securityOverride.tier, 'Priority: Adopt');
  assert.equal(securityOverride.hasSecurityOrCrashSignal, true);
});

test('formatWisleTriageIssue and upsertTriageIssue produce idempotent updates instead of duplicates', async () => {
  const classification = classifyWisleDryRun({
    conflicts: ['packages/client/ui-theme/src/theme-settings.ts'],
    changedFiles: ['packages/client/ui-theme/src/theme-settings.ts', 'docs/notes.md'],
  });
  const priority = assignTriagePriority({
    prerelease: false,
    releaseBody: 'Stable release',
    classification,
  });
  const formatted = formatWisleTriageIssue({
    candidate: {
      ref: 'dsh-v0.2.4',
      sha: SHA_C,
      prerelease: false,
      releaseName: 'dsh-v0.2.4',
      releaseBody: 'Stable release',
      publishedAt: '2026-12-01T00:00:00Z',
      htmlUrl: 'https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.4',
    },
    pin: { ref: 'dsh-v0.2.3-alpha.2', sha: SHA_A, npm: '0.2.3-alpha.2' },
    classification,
    priority,
    baseDivergenceCount: 42,
  });

  assert.equal(formatted.marker, buildIssueMarker('dsh-v0.2.4'));
  assert.ok(formatted.body.includes(formatted.marker));
  assert.ok(formatted.body.includes(`npm run sync:harness -- --ref dsh-v0.2.4 --sha ${SHA_C}`));
  assert.ok(formatted.body.includes('packages/client/ui-theme/src/theme-settings.ts'));

  /** @type {Array<{ number: number, title: string, body: string, html_url: string }>} */
  const issues = [];
  const fakeFetch = async (url, init) => {
    const method = init?.method || 'GET';
    if (method === 'GET') {
      return new Response(JSON.stringify(issues), { status: 200 });
    }
    const payload = JSON.parse(String(init?.body || '{}'));
    if (method === 'POST') {
      const created = { number: issues.length + 1, title: payload.title, body: payload.body, html_url: 'https://github.com/ChisaAlter/Wisle/issues/1' };
      issues.push(created);
      return new Response(JSON.stringify(created), { status: 201 });
    }
    if (method === 'PATCH') {
      const num = Number(String(url).split('/').pop());
      const target = issues.find((i) => i.number === num);
      assert.ok(target);
      target.title = payload.title;
      target.body = payload.body;
      return new Response(JSON.stringify(target), { status: 200 });
    }
    return new Response('unexpected', { status: 400 });
  };

  const first = await upsertTriageIssue({
    repository: 'ChisaAlter/Wisle',
    token: 'fake-token',
    marker: formatted.marker,
    title: formatted.title,
    body: formatted.body,
    fetchImpl: fakeFetch,
  });
  assert.equal(first.action, 'created');
  assert.equal(first.number, 1);

  const second = await upsertTriageIssue({
    repository: 'ChisaAlter/Wisle',
    token: 'fake-token',
    marker: formatted.marker,
    title: formatted.title,
    body: `${formatted.body}\nupdated`,
    fetchImpl: fakeFetch,
  });
  assert.equal(second.action, 'updated');
  assert.equal(second.number, 1);
  assert.equal(issues.length, 1);
});

test('upsertTriageIssue paginates Link headers past 100 PRs, stops early on marker hit, and PATCHes', async () => {
  const marker = buildIssueMarker('dsh-v0.2.5');
  const baseIssuesUrl = 'https://api.github.com/repos/ChisaAlter/Wisle/issues';
  const page1Url = `${baseIssuesUrl}?state=all&per_page=100`;
  const page2Url = `${baseIssuesUrl}?state=all&per_page=100&page=2`;
  const page3Url = `${baseIssuesUrl}?state=all&per_page=100&page=3`;

  const prsPage1 = Array.from({ length: 100 }, (_, i) => ({
    number: 500 - i,
    body: marker, // PR carrying the marker must be ignored
    pull_request: { url: `https://api.github.com/repos/ChisaAlter/Wisle/pulls/${500 - i}` },
  }));
  const page2Items = [
    { number: 200, body: 'unrelated issue' },
    { number: 142, body: `${marker}\nold body`, html_url: 'https://github.com/ChisaAlter/Wisle/issues/142' },
  ];

  /** @type {Array<{ method: string, url: string }>} */
  const requests = [];
  const fakeFetch = async (url, init) => {
    const str = String(url);
    const method = init?.method || 'GET';
    requests.push({ method, url: str });
    if (method === 'GET' && str === page1Url) {
      return new Response(JSON.stringify(prsPage1), {
        status: 200,
        headers: { link: `<${page2Url}>; rel="next", <${page3Url}>; rel="last"` },
      });
    }
    if (method === 'GET' && str === page2Url) {
      return new Response(JSON.stringify(page2Items), {
        status: 200,
        headers: { link: `<${page3Url}>; rel="next", <${page3Url}>; rel="last"` },
      });
    }
    if (method === 'GET' && str === page3Url) {
      throw new Error('should have stopped early after finding marker on page 2');
    }
    if (method === 'PATCH' && str === `${baseIssuesUrl}/142`) {
      return new Response(JSON.stringify({ number: 142, html_url: 'https://github.com/ChisaAlter/Wisle/issues/142' }), { status: 200 });
    }
    if (method === 'POST' && str === baseIssuesUrl) {
      return new Response(JSON.stringify({ number: 999, html_url: 'https://github.com/ChisaAlter/Wisle/issues/999' }), { status: 201 });
    }
    return new Response('unexpected', { status: 400 });
  };

  const updated = await upsertTriageIssue({
    repository: 'ChisaAlter/Wisle',
    token: 'fake-token',
    marker,
    title: 'Updated title',
    body: `${marker}\nnew body`,
    fetchImpl: fakeFetch,
  });
  assert.equal(updated.action, 'updated');
  assert.equal(updated.number, 142);
  assert.deepEqual(requests, [
    { method: 'GET', url: page1Url },
    { method: 'GET', url: page2Url },
    { method: 'PATCH', url: `${baseIssuesUrl}/142` },
  ]);

  // Respects maxPages cap when marker is beyond maxPages
  requests.length = 0;
  const capped = await upsertTriageIssue({
    repository: 'ChisaAlter/Wisle',
    token: 'fake-token',
    marker,
    title: 'New title',
    body: `${marker}\nnew body`,
    maxPages: 1,
    fetchImpl: fakeFetch,
  });
  assert.equal(capped.action, 'created');
  assert.equal(capped.number, 999);
  assert.deepEqual(requests, [
    { method: 'GET', url: page1Url },
    { method: 'POST', url: baseIssuesUrl },
  ]);
});

test('discoverUpstreamReleases aggregates multi-page /tags and /releases via Link headers', async () => {
  const base = 'https://api.github.com/repos/deepseek-ai/deepseek-harness';
  const tagsP1 = `${base}/tags?per_page=100`;
  const tagsP2 = `${base}/tags?per_page=100&page=2`;
  const relsP1 = `${base}/releases?per_page=100`;
  const relsP2 = `${base}/releases?per_page=100&page=2`;

  const fakeFetch = async (url) => {
    const str = String(url);
    if (str === tagsP1) {
      return new Response(JSON.stringify([
        { name: 'dsh-v0.2.3-alpha.2', commit: { sha: SHA_A } },
      ]), { status: 200, headers: { link: `<${tagsP2}>; rel="next"` } });
    }
    if (str === tagsP2) {
      return new Response(JSON.stringify([
        { name: 'dsh-v0.2.4', commit: { sha: SHA_C } },
      ]), { status: 200 });
    }
    if (str === relsP1) {
      return new Response(JSON.stringify([
        { tag_name: 'dsh-v0.2.3-alpha.2', name: 'Alpha 2', prerelease: true, body: 'Old', draft: false },
      ]), { status: 200, headers: { link: `<${relsP2}>; rel="next"` } });
    }
    if (str === relsP2) {
      return new Response(JSON.stringify([
        { tag_name: 'dsh-v0.2.4', name: 'Stable 0.2.4', prerelease: false, body: 'Fixes critical crash', draft: false },
      ]), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const discovered = await discoverUpstreamReleases({
    pin: { ref: 'dsh-v0.2.3-alpha.2', sha: SHA_A },
    fetchImpl: fakeFetch,
  });
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0].ref, 'dsh-v0.2.4');
  assert.equal(discovered[0].sha, SHA_C);
  assert.equal(discovered[0].prerelease, false);
  assert.equal(discovered[0].releaseName, 'Stable 0.2.4');
  assert.match(discovered[0].releaseBody, /crash/);
});

test('Wisle triage workflow declares contents: read, issues: write, and no write/auto-merge steps', () => {
  const wfPath = path.join(__dirname, '..', '..', '.github', 'workflows', 'harness-upstream-triage.yml');
  const content = fs.readFileSync(wfPath, 'utf8');
  assert.match(content, /schedule:/);
  assert.match(content, /workflow_dispatch:/);
  assert.match(content, /contents:\s*read/);
  assert.match(content, /issues:\s*write/);
  assert.match(content, /persist-credentials:\s*false/);
  assert.doesNotMatch(content, /contents:\s*write/);
  assert.doesNotMatch(content, /pull-requests:\s*write/);
  assert.doesNotMatch(content, /git\s+push|git\s+commit|gh\s+pr\s+create|sync-upstream\.js/);
});
