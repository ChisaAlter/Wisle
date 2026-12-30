import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  collect,
  collectWithSummary,
  findAsymmetricSingleLinePadding,
} from './check-regression-guards.mjs';
import { makeFixture } from './lib/fixture.mjs';

const VALID_PIN_JSON = JSON.stringify({
  repo: 'https://github.com/deepseek-ai/deepseek-harness.git',
  ref: 'v0.2.3-alpha.2',
  sha: '1111111111111111111111111111111111111111',
  npm: '0.2.3-alpha.2',
}, null, 2);

function makeHandForksModule(markerToken = 'HAND_WRITTEN_MARKER_V1') {
  return [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    'const DESKTOP_PACKAGES = [{ dir: "packages/a", name: "@test/a" }];',
    'const COMPOSITION_ROWS = [{ file: "cordis.patch.yml", id: "a", name: "@test/a" }];',
    `const FORK_FILE_MARKERS = [{ file: "packages/a/index.ts", includes: [${JSON.stringify(markerToken)}] }];`,
    'function assertDesktopForks(vendorRoot, npmVersion) {',
    '  const pkg = JSON.parse(fs.readFileSync(path.join(vendorRoot, "package.json"), "utf8"));',
    '  if (pkg.version !== npmVersion) throw new Error(`version mismatch: ${pkg.version} !== ${npmVersion}`);',
    '  const body = fs.readFileSync(path.join(vendorRoot, "packages/a/index.ts"), "utf8");',
    `  if (!body.includes(${JSON.stringify(markerToken)})) throw new Error('missing active marker ${markerToken}');`,
    '  return { desktopPackages: DESKTOP_PACKAGES.length, compositionRows: COMPOSITION_ROWS.length, forkMarkers: FORK_FILE_MARKERS.length, npmVersion };',
    '}',
    'module.exports = { DESKTOP_PACKAGES, COMPOSITION_ROWS, FORK_FILE_MARKERS, assertDesktopForks };',
  ].join('\n');
}

test('compliant regression-guard layout passes cleanly', (t) => {
  const root = makeFixture(t, {
    'README.md': '# WhaleIsle\n',
    'README.en.md': '# WhaleIsle\n',
    '.github/release-notes.en.md': '# Release\n',
    'scripts/eslint-rules/index.mjs': "export default {\n  rules: {\n    'no-raw-html': noRawHtml,\n    complexity,\n  },\n};\n",
    'scripts/eslint-rules/rules.test.mjs': "tester.run('whaleisle/no-raw-html', rule); complexity();\n",
    'AGENTS.md': '# Agents\n',
    'CLAUDE.md': '@AGENTS.md\n',
    'GEMINI.md': '@AGENTS.md\n',
    'vendor/harness-upstream.json': `${VALID_PIN_JSON}\n`,
    'vendor/deepseek-harness/package.json': '{"name":"harness","version":"0.2.3-alpha.2"}\n',
    'vendor/deepseek-harness/packages/a/index.ts': 'export const ok = "HAND_WRITTEN_MARKER_V1";\n',
    'src/shared/harness-desktop-forks.js': makeHandForksModule(),
  });
  const { violations, forkStats } = collectWithSummary(root);
  assert.deepEqual(violations, []);
  assert.deepEqual(forkStats, {
    desktopPackages: 1,
    compositionRows: 1,
    forkMarkers: 1,
    npmVersion: '0.2.3-alpha.2',
  });
});

test('untested custom ESLint rule fails', (t) => {
  const root = makeFixture(t, {
    'scripts/eslint-rules/index.mjs': "export default {\n  rules: {\n    'untested-guard': untestedGuard,\n  },\n};\n",
    'scripts/eslint-rules/rules.test.mjs': '// empty\n',
  });
  assert.match(collect(root).join('\n'), /custom ESLint rule "untested-guard" has no test/);
});

test('retired .i18n.yaml and internal docs .en.md fail while external .en.md pass', (t) => {
  const root = makeFixture(t, {
    'README.en.md': '# Keep\n',
    'README.i18n.yaml': 'retired: true\n',
    'docs/guide.en.md': '# Duplicate\n',
    'docs/guide.i18n.yaml': 'retired: true\n',
  });
  const out = collect(root).join('\n');
  assert.match(out, /README\.i18n\.yaml: retired/);
  assert.match(out, /docs\/guide\.en\.md: internal docs/);
  assert.match(out, /docs\/guide\.i18n\.yaml: retired/);
  assert.doesNotMatch(out, /README\.en\.md/);
});

test('fork marker assertions reject empty strings', (t) => {
  const root = makeFixture(t, {
    'src/shared/harness-desktop-forks.js': [
      'module.exports = {',
      "  DESKTOP_PACKAGES: [{ dir: 'a', name: 'a' }],",
      "  COMPOSITION_ROWS: [{ file: 'a', id: 'a', name: 'a' }],",
      "  FORK_FILE_MARKERS: [{ file: 'packages/a/index.ts', includes: [''] }],",
      '};',
    ].join('\n'),
  });
  const out = collect(root).join('\n');
  assert.match(out, /contains an empty assertion string/);
});

test('vendor fork guard calls assertDesktopForks with trimmed npm, reports fork errors, and rejects missing/empty npm', (t) => {
  const localRequire = createRequire(import.meta.url);
  const basePin = JSON.parse(VALID_PIN_JSON);
  const stubForks = (body) => [
    'const calls = [];',
    'module.exports = {',
    '  calls,',
    "  DESKTOP_PACKAGES: [{ dir: 'packages/a', name: 'a' }],",
    "  COMPOSITION_ROWS: [{ file: 'cordis.patch.yml', id: 'a', name: 'a' }],",
    "  FORK_FILE_MARKERS: [{ file: 'packages/a/index.ts', includes: ['marker'] }],",
    `  assertDesktopForks(vendorRoot, npmVersion) { ${body} },`,
    '};',
  ].join('\n');

  const okRoot = makeFixture(t, {
    'vendor/deepseek-harness/package.json': '{}\n',
    'vendor/harness-upstream.json': JSON.stringify({ ...basePin, npm: ' 0.2.3-alpha.2 ' }),
    'src/shared/harness-desktop-forks.js': stubForks('calls.push([vendorRoot, npmVersion]);'),
  });
  assert.deepEqual(collect(okRoot), []);
  const okMod = localRequire(join(okRoot, 'src/shared/harness-desktop-forks.js'));
  assert.deepEqual(okMod.calls, [[join(okRoot, 'vendor/deepseek-harness'), '0.2.3-alpha.2']]);

  const throwingRoot = makeFixture(t, {
    'vendor/deepseek-harness/package.json': '{}\n',
    'vendor/harness-upstream.json': `${VALID_PIN_JSON}\n`,
    'src/shared/harness-desktop-forks.js': stubForks('throw new Error("fork marker drifted");'),
  });
  assert.match(
    collect(throwingRoot).join('\n'),
    /src\/shared\/harness-desktop-forks\.js: fork marker drifted/,
  );

  for (const [label, meta, expectedPattern] of [
    [
      'missing npm with legacy npmVersion',
      JSON.stringify({ repo: basePin.repo, ref: basePin.ref, sha: basePin.sha, npmVersion: '0.2.3-alpha.2' }),
      /pin has extra keys: npmVersion|pin is missing npm/,
    ],
    [
      'empty npm',
      JSON.stringify({ ...basePin, npm: '' }),
      /pin npm must be a non-empty string/,
    ],
    [
      'whitespace npm',
      JSON.stringify({ ...basePin, npm: '   ' }),
      /pin npm must be a non-empty string/,
    ],
  ]) {
    const badMetaRoot = makeFixture(t, {
      'vendor/deepseek-harness/package.json': '{}\n',
      'vendor/harness-upstream.json': meta,
      'src/shared/harness-desktop-forks.js': stubForks('calls.push([vendorRoot, npmVersion]);'),
    });
    assert.match(
      collect(badMetaRoot).join('\n'),
      expectedPattern,
      label,
    );
    const badMetaMod = localRequire(join(badMetaRoot, 'src/shared/harness-desktop-forks.js'));
    assert.deepEqual(badMetaMod.calls, [], `${label} must not invoke assertDesktopForks`);
  }

  const invalidJsonRoot = makeFixture(t, {
    'vendor/deepseek-harness/package.json': '{}\n',
    'vendor/harness-upstream.json': '{not-json\n',
    'src/shared/harness-desktop-forks.js': stubForks('calls.push([vendorRoot, npmVersion]);'),
  });
  assert.match(
    collect(invalidJsonRoot).join('\n'),
    /src\/shared\/harness-desktop-forks\.js: pin is not JSON/,
  );
  const invalidJsonMod = localRequire(join(invalidJsonRoot, 'src/shared/harness-desktop-forks.js'));
  assert.deepEqual(invalidJsonMod.calls, [], 'invalid JSON must not invoke assertDesktopForks');
});

test('fork marker guard rejects empty or omitted token lists while allowing excludes-only entries', (t) => {
  const excludesOnly = makeFixture(t, {
    'vendor/harness-upstream.json': `${VALID_PIN_JSON}\n`,
    'vendor/deepseek-harness/package.json': '{"name":"harness","version":"0.2.3-alpha.2"}\n',
    'src/shared/harness-desktop-forks.js': [
      'module.exports = {',
      "  DESKTOP_PACKAGES: [{ dir: 'a', name: 'a' }],",
      "  COMPOSITION_ROWS: [{ file: 'a', id: 'a', name: 'a' }],",
      "  FORK_FILE_MARKERS: [{ file: 'packages/a/index.ts', excludes: ['forbidden'] }],",
      '  assertDesktopForks: () => ({}),',
      '};',
    ].join('\n'),
  });
  assert.deepEqual(collect(excludesOnly), []);

  const emptyMarkers = makeFixture(t, {
    'vendor/harness-upstream.json': `${VALID_PIN_JSON}\n`,
    'vendor/deepseek-harness/package.json': '{"name":"harness","version":"0.2.3-alpha.2"}\n',
    'src/shared/harness-desktop-forks.js': [
      'module.exports = {',
      "  DESKTOP_PACKAGES: [{ dir: 'a', name: 'a' }],",
      "  COMPOSITION_ROWS: [{ file: 'a', id: 'a', name: 'a' }],",
      '  FORK_FILE_MARKERS: [',
      "    { file: 'packages/a/index.ts', includes: [] },",
      "    { file: 'packages/b/index.ts' },",
      '  ],',
      '  assertDesktopForks: () => ({}),',
      '};',
    ].join('\n'),
  });
  const out = collect(emptyMarkers).join('\n');
  assert.match(out, /fork marker entry for "packages\/a\/index\.ts" must identify an inventory path or a shared contract/);
  assert.match(out, /fork marker entry for "packages\/b\/index\.ts" must identify an inventory path or a shared contract/);
});

test('design invariants guard blocks boot token leaks, parallel palette, fw 650, backdrop animation, and custom scrollbars', (t) => {
  const clean = makeFixture(t, {
    'src/renderer/boot.css': '.x { color: var(--boot-fg); }\n',
    'src/shared/dsh-webui-tokens.css': '::-webkit-scrollbar { width: 6px; }\n',
    'src/renderer/launcher.css': '/* --boot-ok comment */\n.btn { font-weight: 500; transition: opacity 100ms; }\n',
  });
  assert.deepEqual(collect(clean), []);

  const bad = makeFixture(t, {
    'src/renderer/launcher.css': [
      '.bad1 { color: var(--boot-accent); }',
      '.bad2 { background: #2B5CFF; }',
      '.bad3 { font-weight: 650; }',
      '.bad4 { transition: backdrop-filter 200ms; }',
      '.bad5::-webkit-scrollbar { width: 8px; }',
    ].join('\n'),
    'mobile/web/index.html': '<div style="color:var(--boot-bg)"></div>\n',
  });
  const out = collect(bad).join('\n');
  assert.match(out, /launcher\.css: forbidden --boot-\* token/);
  assert.match(out, /launcher\.css: forbidden parallel blue palette/);
  assert.match(out, /launcher\.css: forbidden font-weight: 650/);
  assert.match(out, /launcher\.css: forbidden transition\/animation on backdrop-filter/);
  assert.match(out, /launcher\.css: forbidden component ::-webkit-scrollbar/);
  assert.match(out, /mobile\/web\/index\.html: forbidden --boot-\* token/);
});

test('focus-ring outline guard rejects bare outline: none/0 without :focus-visible in CSS and HTML', (t) => {
  const clean = makeFixture(t, {
    'src/renderer/sample.css': [
      '.ok1:focus:not(:focus-visible) { outline: none; }',
      '.ok1:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color); }',
      '.ok2:focus { outline: none; }',
      '.ok2:focus-visible { outline: 2px solid var(--dsw-focus-ring-color); }',
      '.box:focus-within .inner:focus { outline: none; }',
      '.delegated-btn:focus-visible { outline: none; }',
      '.row:has(> .delegated-btn:focus-visible) { outline: 2px solid var(--dsw-focus-ring-color); }',
    ].join('\n'),
    'src/renderer/pet.html': '<style>.field:focus:not(:focus-visible) { outline: none; } .field:focus-visible { outline: 2px solid blue; }</style>\n',
  });
  assert.deepEqual(collect(clean), []);

  const bad = makeFixture(t, {
    'src/renderer/sample.css': '.bad-none { outline: none; }\n.bad-zero { outline: 0; }\n.bad-fv:focus-visible { outline: none; }\n',
    'src/renderer/pet.html': '<style>#chat textarea { outline: none; }</style>\n',
    'vendor/dsh-whale/src/client/styles/bots.css': '.dsh-bots-inline-rename { outline: none; }\n',
  });
  const out = collect(bad).join('\n');
  assert.match(out, /sample\.css: forbidden bare outline: none\/0 on "\.bad-none"/);
  assert.match(out, /sample\.css: forbidden bare outline: none\/0 on "\.bad-zero"/);
  assert.match(out, /sample\.css: forbidden bare outline: none\/0 on "\.bad-fv:focus-visible"/);
  assert.match(out, /pet\.html: forbidden bare outline: none\/0 on "#chat textarea"/);
  assert.match(out, /bots\.css: forbidden bare outline: none\/0 on "\.dsh-bots-inline-rename"/);
});

test('retired HTTP RemoteGateway guard rejects resurrected files, legacy URL, and RemoteGateway instantiation', (t) => {
  const bad = makeFixture(t, {
    'src/main/remote.js': 'module.exports = {};\n',
    'src/main/index.js': 'const gw = new RemoteGateway(); const url = "http://125.124.85.212:8411";\n',
    'src/shared/lan.js': 'const LEGACY = "http://125.124.85.212:8411";\n',
  });
  const out = collect(bad).join('\n');
  assert.match(out, /src\/main\/remote\.js: retired HTTP RemoteGateway stack file/);
  assert.match(out, /src\/main\/index\.js: retired legacy HTTP relay URL/);
  assert.match(out, /src\/main\/index\.js: retired RemoteGateway instantiation/);
  assert.doesNotMatch(out, /src\/shared\/lan\.js/);
});

test('AGENTS.md ratchet and root shims reject bloat, missing root AGENTS.md, missing shims, non-pointer overrides, and pruned rules/skills', (t) => {
  const root = makeFixture(t, {
    'AGENTS.md': 'x'.repeat(520),
    'CLAUDE.md': '# Custom extra prose\n',
    'GEMINI.md': '@AGENTS.md\n',
  });
  const out = collect(root).join('\n');
  assert.match(out, /AGENTS\.md: root AGENTS\.md \(\d+ B\) exceeds 512 B ratchet limit/);
  assert.match(out, /CLAUDE\.md: root agent shim must remain "@AGENTS\.md"/);
  assert.doesNotMatch(out, /GEMINI\.md/);

  const missingRoot = makeFixture(t, {
    'CLAUDE.md': '@AGENTS.md\n',
    'GEMINI.md': '@AGENTS.md\n',
  });
  assert.match(collect(missingRoot).join('\n'), /AGENTS\.md: root AGENTS\.md must exist/);

  const missingShim = makeFixture(t, {
    'package.json': '{}\n',
    'AGENTS.md': '# Wisle\n',
    'CLAUDE.md': '@AGENTS.md\n',
  });
  assert.match(collect(missingShim).join('\n'), /GEMINI\.md: root agent shim must exist/);

  const unauthorizedGlobal = makeFixture(t, {
    'package.json': '{}\n',
    'AGENTS.md': '# Wisle\n',
    'CLAUDE.md': '@AGENTS.md\n',
    'GEMINI.md': '@AGENTS.md\n',
    '.cursorrules': 'extra rules\n',
    '.windsurfrules': 'extra rules\n',
    '.clinerules': 'extra rules\n',
    '.github/copilot-instructions.md': 'extra rules\n',
    '.cursor/rules/reintroduced.mdc': '---\nalwaysApply: false\n---\nredirect\n',
    '.devin/skills/dshd-checks/SKILL.md': '# redirect\n',
  });
  const unauthOut = collect(unauthorizedGlobal).join('\n');
  assert.match(unauthOut, /\.cursorrules: unauthorized global agent instruction file/);
  assert.match(unauthOut, /\.windsurfrules: unauthorized global agent instruction file/);
  assert.match(unauthOut, /\.clinerules: unauthorized global agent instruction file/);
  assert.match(unauthOut, /\.github\/copilot-instructions\.md: unauthorized global agent instruction file/);
  assert.match(unauthOut, /\.cursor\/rules\/reintroduced\.mdc: keep project instructions/);
  assert.match(unauthOut, /\.devin\/skills\/dshd-checks\/SKILL\.md: keep project instructions/);
});

test('nvmrc pin guard requires .nvmrc to satisfy package.json engines.node', (t) => {
  const ok = makeFixture(t, {
    '.nvmrc': '24.22.3\n',
    'package.json': '{"engines":{"node":"^24.22.3 || >=26.13.1"}}\n',
    'AGENTS.md': '# Wisle\n',
    'CLAUDE.md': '@AGENTS.md\n',
    'GEMINI.md': '@AGENTS.md\n',
  });
  assert.deepEqual(collect(ok), []);

  const mismatch = makeFixture(t, {
    '.nvmrc': '22.19.0\n',
    'package.json': '{"engines":{"node":"^24.22.3 || >=26.13.1"}}\n',
    'AGENTS.md': '# Wisle\n',
    'CLAUDE.md': '@AGENTS.md\n',
    'GEMINI.md': '@AGENTS.md\n',
  });
  assert.match(collect(mismatch).join('\n'), /\.nvmrc: \.nvmrc \(22\.19\.0\) does not satisfy package\.json#engines\.node/);
});

test('personal user path and real #offer= payload guard rejects leaks while allowing placeholders and tests', (t) => {
  const clean = makeFixture(t, {
    'docs/guide.md': 'Example: C:/Users/alice/project, /Users/dev/app, and URL fragment #offer=<payload>\n',
    'src/main/path.test.js': 'const sample = "C:/Users/realperson/work";\n',
  });
  assert.deepEqual(collect(clean), []);

  const leaked = makeFixture(t, {
    'tools/readme.md': 'SDK at C:/Users/jdoe42/AppData/Local/Android/Sdk\n',
    'scripts/helper.mjs': 'export const mac = "/Users/jdoe42/Desktop";\n',
    'docs/pair.md': 'https://example.test/#offer=eyJ2IjoyLCJ0b2tlbiI6InNlY3JldC1wYXlsb2FkIn0\n',
  });
  const out = collect(leaked).join('\n');
  assert.match(out, /tools\/readme\.md: hardcoded personal user path/);
  assert.match(out, /scripts\/helper\.mjs: hardcoded personal user path/);
  assert.match(out, /docs\/pair\.md: real #offer= pairing payload/);
});

test('generated whale-ui outputs and dsh-acp/artifacts are excluded while tracked dsh-acp leaks fail', (t) => {
  const root = makeFixture(t, {
    'src/renderer/whale-ui/host.css': '.stale { font-weight: 650; } ::-webkit-scrollbar { width: 6px; }\n',
    'src/renderer/whale-ui/viewer.html': '<!-- C:/Users/realperson/work --><div style="color:var(--boot-bg)"></div>\n',
    'dsh-acp/artifacts/qa-log.md': 'Build log: C:/Users/realperson/work\n',
    'dsh-acp/lib/leaked.js': 'const home = "C:/Users/realperson/work";\n',
  });
  const out = collect(root);
  assert.equal(out.some((line) => line.includes('src/renderer/whale-ui/')), false);
  assert.equal(out.some((line) => line.includes('dsh-acp/artifacts/')), false);
  assert.match(out.join('\n'), /dsh-acp\/lib\/leaked\.js: hardcoded personal user path/);
});

test('check-regression-guards runs standalone on a clean checkout without node_modules', (t) => {
  const scriptsDir = dirname(fileURLToPath(import.meta.url));
  const root = makeFixture(t, {
    'scripts/check-regression-guards.mjs': readFileSync(join(scriptsDir, 'check-regression-guards.mjs'), 'utf8'),
    'scripts/lib/css-outline-guard.mjs': readFileSync(join(scriptsDir, 'lib/css-outline-guard.mjs'), 'utf8'),
    'scripts/lib/css-vertical-symmetry-guard.mjs': readFileSync(join(scriptsDir, 'lib/css-vertical-symmetry-guard.mjs'), 'utf8'),
    'scripts/lib/gate.mjs': readFileSync(join(scriptsDir, 'lib/gate.mjs'), 'utf8'),
    'scripts/lib/layer-boundary-cycles.mjs': readFileSync(join(scriptsDir, 'lib/layer-boundary-cycles.mjs'), 'utf8'),
    'scripts/lib/node-version.mjs': readFileSync(join(scriptsDir, 'lib/node-version.mjs'), 'utf8'),
    'scripts/lib/plugin-test-manifest.mjs': readFileSync(join(scriptsDir, 'lib/plugin-test-manifest.mjs'), 'utf8'),
    'scripts/lib/bundled-plugin-tests-guard.mjs': readFileSync(join(scriptsDir, 'lib/bundled-plugin-tests-guard.mjs'), 'utf8'),
    'scripts/lib/production-copy-guard.mjs': readFileSync(join(scriptsDir, 'lib/production-copy-guard.mjs'), 'utf8'),
    'scripts/lib/vendor-fork-guards.mjs': readFileSync(join(scriptsDir, 'lib/vendor-fork-guards.mjs'), 'utf8'),
    '.nvmrc': '24.22.3\n',
    'package.json': '{"engines":{"node":"^24.22.3 || >=26.13.1"}}\n',
    'AGENTS.md': '# Wisle\n',
    'CLAUDE.md': '@AGENTS.md\n',
    'GEMINI.md': '@AGENTS.md\n',
  });
  const out = execFileSync(process.execPath, [realpathSync(join(root, 'scripts/check-regression-guards.mjs'))], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.match(out, /check-regression-guards: ok/);
});

test('verifyVendorForks reads vendor/harness-upstream.json#npm, fails if missing, and validates NON_BEHAVIORAL_UPSTREAM_DIFFS', (t) => {
  const okRoot = makeFixture(t, {
    'vendor/deepseek-harness/package.json': '{"name":"dsh"}\n',
    'vendor/harness-upstream.json': '{"repo":"r","ref":"v1","sha":"0000000000000000000000000000000000000000","npm":"0.2.3-alpha.2"}\n',
    'src/shared/harness-desktop-forks.js': [
      'module.exports = {',
      "  DESKTOP_PACKAGES: [{ dir: 'packages/a', name: 'a' }],",
      "  COMPOSITION_ROWS: [{ file: 'cordis.patch.yml', id: 'a', name: 'a' }],",
      "  FORK_FILE_MARKERS: [{ file: 'packages/a/index.ts', includes: ['marker'] }],",
      "  NON_BEHAVIORAL_UPSTREAM_DIFFS: [{ file: 'pnpm-lock.yaml', reason: 'Lockfile' }],",
      '  assertDesktopForks: (_root, npm) => {',
      "    if (npm !== '0.2.3-alpha.2') throw new Error('wrong npm: ' + npm);",
      '  },',
      '  assertUpstreamDiffCoverage: () => ({ skipped: false, checked: 0 }),',
      '};',
    ].join('\n'),
  });
  assert.deepEqual(collect(okRoot), []);

  const missingNpmRoot = makeFixture(t, {
    'vendor/deepseek-harness/package.json': '{"name":"dsh"}\n',
    'vendor/harness-upstream.json': '{"repo":"r","ref":"v1","sha":"0000000000000000000000000000000000000000"}\n',
    'src/shared/harness-desktop-forks.js': [
      'module.exports = {',
      "  DESKTOP_PACKAGES: [{ dir: 'packages/a', name: 'a' }],",
      "  COMPOSITION_ROWS: [{ file: 'cordis.patch.yml', id: 'a', name: 'a' }],",
      "  FORK_FILE_MARKERS: [{ file: 'packages/a/index.ts', includes: ['marker'] }],",
      '  assertDesktopForks: () => {},',
      '};',
    ].join('\n'),
  });
  assert.match(collect(missingNpmRoot).join('\n'), /pin is missing npm/);

  const badWaiverRoot = makeFixture(t, {
    'src/shared/harness-desktop-forks.js': [
      'module.exports = {',
      "  DESKTOP_PACKAGES: [{ dir: 'packages/a', name: 'a' }],",
      "  COMPOSITION_ROWS: [{ file: 'cordis.patch.yml', id: 'a', name: 'a' }],",
      "  FORK_FILE_MARKERS: [{ file: 'packages/a/index.ts', includes: ['marker'] }],",
      "  NON_BEHAVIORAL_UPSTREAM_DIFFS: [{ file: 'pnpm-lock.yaml', reason: '' }],",
      '};',
    ].join('\n'),
  });
  assert.match(collect(badWaiverRoot).join('\n'), /must include a non-empty reason/);
});

test('bundled plugin test coverage guard rejects unmapped plugins and uncovered test files', (t) => {
  const pkg = (extraVendorFilters) => JSON.stringify({
    build: {
      extraResources: [
        { from: 'vendor', to: 'vendor', filter: extraVendorFilters },
      ],
    },
  });

  const ok = makeFixture(t, {
    'package.json': pkg(['dsh-task-control/**', 'dsh-shared/**']),
    'AGENTS.md': '# Wisle\n',
    'CLAUDE.md': '@AGENTS.md\n',
    'GEMINI.md': '@AGENTS.md\n',
    'vendor/dsh-task-control/tests/sample.test.mjs': 'export {};\n',
    'vendor/dsh-shared/lib/index.js': 'export {};\n',
  });
  assert.deepEqual(collect(ok), []);

  const unmappedPlugin = makeFixture(t, {
    'package.json': pkg(['dsh-new-plugin/**']),
    'AGENTS.md': '# Wisle\n',
    'CLAUDE.md': '@AGENTS.md\n',
    'GEMINI.md': '@AGENTS.md\n',
    'vendor/dsh-new-plugin/tests/feature.test.mjs': 'export {};\n',
  });
  assert.match(
    collect(unmappedPlugin).join('\n'),
    /vendor\/dsh-new-plugin: shipped bundled plugin has 1 test file\(s\) but is not mapped/,
  );

  const uncoveredTestFile = makeFixture(t, {
    'package.json': pkg(['dsh-task-control/**']),
    'AGENTS.md': '# Wisle\n',
    'CLAUDE.md': '@AGENTS.md\n',
    'GEMINI.md': '@AGENTS.md\n',
    'vendor/dsh-task-control/lib/unmapped.test.js': 'export {};\n',
  });
  assert.match(
    collect(uncoveredTestFile).join('\n'),
    /vendor\/dsh-task-control\/lib\/unmapped\.test\.js: bundled plugin test file is not covered/,
  );
});

test('cross-layer cycle detector flags synthetic cross-layer SCCs while allowing intra-layer cycles', (t) => {
  const crossCycle = makeFixture(t, {
    'src/launcher/a.js': "const b = require('../main/b');\nmodule.exports = { b };\n",
    'src/main/b.js': "const c = require('./c');\nmodule.exports = { c };\n",
    'src/main/c.js': "const a = require('../launcher/a');\nmodule.exports = { a };\n",
  });
  const crossOut = collect(crossCycle).join('\n');
  assert.match(crossOut, /cross-layer dependency cycle across \[src\/launcher, src\/main\]/);

  const intraCycle = makeFixture(t, {
    'src/main/a.js': "const b = require('./b');\nmodule.exports = { b };\n",
    'src/main/b.js': "const a = require('./a');\nmodule.exports = { a };\n",
  });
  assert.deepEqual(collect(intraCycle), []);

  const commentOnly = makeFixture(t, {
    'src/launcher/a.js': "const b = require('../main/b');\nmodule.exports = { b };\n",
    'src/main/b.js': "/** @typedef {import('../launcher/a')} A */\nmodule.exports = {};\n",
  });
  assert.deepEqual(collect(commentOnly), []);
});

test('layer-boundary ratchet guard rejects stale baseline entries and accepts live ones', (t) => {
  const valid = makeFixture(t, {
    'src/launcher/a.js': "const b = require('../main/b');\nmodule.exports = { b };\n",
    'src/main/b.js': 'module.exports = {};\n',
    'scripts/layer-boundary-baseline.json': JSON.stringify({
      allowedEdges: { 'src/launcher/a.js': ['src/main/b.js'] },
    }),
  });
  assert.deepEqual(collect(valid), []);

  const stale = makeFixture(t, {
    'src/launcher/a.js': 'module.exports = {};\n',
    'src/main/b.js': 'module.exports = {};\n',
    'scripts/layer-boundary-baseline.json': JSON.stringify({
      allowedEdges: {
        'src/launcher/a.js': ['src/main/b.js'],
        'src/main/deleted.js': ['src/launcher/a.js'],
      },
    }),
  });
  const staleOut = collect(stale).join('\n');
  assert.match(staleOut, /stale layer-boundary allowlist entry "src\/launcher\/a\.js -> src\/main\/b\.js"/);
  assert.match(staleOut, /stale layer-boundary allowlist entry "src\/main\/deleted\.js -> src\/launcher\/a\.js"/);
});

test('fork verification fails closed when pin field is broken, prerequisites are missing, or an active marker is deleted', (t) => {
  const scriptsDir = dirname(fileURLToPath(import.meta.url));
  const scriptPath = join(scriptsDir, 'check-regression-guards.mjs');

  // 1. Corrupt pin field name (`npm` -> `npmVersion`) must fail both collect() and CLI exit code.
  const badPinRoot = makeFixture(t, {
    'vendor/harness-upstream.json': JSON.stringify({
      repo: 'https://github.com/deepseek-ai/deepseek-harness.git',
      ref: 'v0.2.3-alpha.2',
      sha: '1111111111111111111111111111111111111111',
      npmVersion: '0.2.3-alpha.2',
    }),
    'vendor/deepseek-harness/package.json': '{"name":"harness","version":"0.2.3-alpha.2"}\n',
    'vendor/deepseek-harness/packages/a/index.ts': 'export const ok = "HAND_WRITTEN_MARKER_V1";\n',
    'src/shared/harness-desktop-forks.js': makeHandForksModule(),
  });
  assert.match(collect(badPinRoot).join('\n'), /pin has extra keys: npmVersion|pin is missing npm/);
  assert.throws(
    () => execFileSync(process.execPath, [scriptPath, '--root', badPinRoot], { encoding: 'utf8', stdio: 'pipe' }),
    (err) => err && err.status !== 0,
  );

  // 2. Deleting an active marker in the vendored file must fail both collect() and CLI exit code.
  const missingMarkerRoot = makeFixture(t, {
    'vendor/harness-upstream.json': `${VALID_PIN_JSON}\n`,
    'vendor/deepseek-harness/package.json': '{"name":"harness","version":"0.2.3-alpha.2"}\n',
    'vendor/deepseek-harness/packages/a/index.ts': 'export const ok = "DELETED";\n',
    'src/shared/harness-desktop-forks.js': makeHandForksModule(),
  });
  assert.match(collect(missingMarkerRoot).join('\n'), /missing active marker HAND_WRITTEN_MARKER_V1/);
  assert.throws(
    () => execFileSync(process.execPath, [scriptPath, '--root', missingMarkerRoot], { encoding: 'utf8', stdio: 'pipe' }),
    (err) => err && err.status !== 0,
  );

  // 3. Missing vendor/harness-upstream.json, vendor/deepseek-harness/package.json, or assertDesktopForks must NOT silently skip.
  const missingPrereqsRoot = makeFixture(t, {
    'src/shared/harness-desktop-forks.js': [
      'module.exports = {',
      "  DESKTOP_PACKAGES: [{ dir: 'packages/a', name: '@test/a' }],",
      "  COMPOSITION_ROWS: [{ file: 'cordis.patch.yml', id: 'a', name: '@test/a' }],",
      "  FORK_FILE_MARKERS: [{ file: 'packages/a/index.ts', includes: ['x'] }],",
      '};',
    ].join('\n'),
  });
  const prereqOut = collect(missingPrereqsRoot).join('\n');
  assert.match(prereqOut, /vendor\/deepseek-harness\/package\.json: missing pinned vendor harness package\.json/);
  assert.match(prereqOut, /vendor\/harness-upstream\.json: missing vendor\/harness-upstream\.json pin/);
  assert.match(prereqOut, /assertDesktopForks must be exported as a function/);

  // 4. Official repo missing harness-desktop-forks.js must fail closed.
  const officialMissingForks = makeFixture(t, {
    'package.json': '{"name":"deepseek-harness-desktop"}\n',
    'AGENTS.md': '# Wisle\n',
    'CLAUDE.md': '@AGENTS.md\n',
    'GEMINI.md': '@AGENTS.md\n',
  });
  assert.match(collect(officialMissingForks).join('\n'), /missing harness-desktop-forks\.js/);

  // 5. Healthy hand-written fixture prints explicit verified counts via CLI.
  const healthyRoot = makeFixture(t, {
    'vendor/harness-upstream.json': `${VALID_PIN_JSON}\n`,
    'vendor/deepseek-harness/package.json': '{"name":"harness","version":"0.2.3-alpha.2"}\n',
    'vendor/deepseek-harness/packages/a/index.ts': 'export const ok = "HAND_WRITTEN_MARKER_V1";\n',
    'src/shared/harness-desktop-forks.js': makeHandForksModule(),
  });
  const cliOut = execFileSync(process.execPath, [scriptPath, '--root', healthyRoot], { encoding: 'utf8' });
  assert.match(cliOut, /verified 1 desktop packages, 1 composition rows, 1 fork markers \(pin 0\.2\.3-alpha\.2\)/);
  assert.match(cliOut, /check-regression-guards: ok/);
});

test('malformed harness-desktop-forks.js does not abort subsequent guards, rejects non-array includes/excludes, and handles null DESKTOP_PACKAGES', (t) => {
  // 1. Syntax error in harness-desktop-forks.js is reported as violation without blocking later guards.
  const syntaxErrRoot = makeFixture(t, {
    'src/shared/harness-desktop-forks.js': 'module.exports = { BROKEN SYNTAX (\n',
    'src/renderer/launcher.css': '.bad { color: var(--boot-accent); }\n',
  });
  const syntaxOut = collect(syntaxErrRoot).join('\n');
  assert.match(syntaxOut, /failed to load harness-desktop-forks\.js/);
  assert.match(syntaxOut, /launcher\.css: forbidden --boot-\* token/);

  // 2. Non-array includes/excludes fail cleanly instead of iterating string characters or throwing TypeError.
  const nonArrayTokensRoot = makeFixture(t, {
    'vendor/harness-upstream.json': `${VALID_PIN_JSON}\n`,
    'vendor/deepseek-harness/package.json': '{"name":"harness","version":"0.2.3-alpha.2"}\n',
    'vendor/deepseek-harness/packages/a/index.ts': 'export const ok = "s";\n',
    'src/shared/harness-desktop-forks.js': [
      'module.exports = {',
      "  DESKTOP_PACKAGES: [{ dir: 'packages/a', name: '@test/a' }],",
      "  COMPOSITION_ROWS: [{ file: 'cordis.patch.yml', id: 'a', name: '@test/a' }],",
      "  FORK_FILE_MARKERS: [{ file: 'packages/a/index.ts', includes: 'str', excludes: 123 }],",
      '  assertDesktopForks: () => ({ desktopPackages: 1, compositionRows: 1, forkMarkers: 1 }),',
      '};',
    ].join('\n'),
  });
  const nonArrayOut = collect(nonArrayTokensRoot).join('\n');
  assert.match(nonArrayOut, /includes must be an array/);
  assert.match(nonArrayOut, /excludes must be an array/);

  // 3. DESKTOP_PACKAGES: null reports violation and returns cleanly without TypeError in verifyVendorForks.
  const nullPkgsRoot = makeFixture(t, {
    'vendor/harness-upstream.json': `${VALID_PIN_JSON}\n`,
    'vendor/deepseek-harness/package.json': '{"name":"harness","version":"0.2.3-alpha.2"}\n',
    'src/shared/harness-desktop-forks.js': [
      'module.exports = {',
      '  DESKTOP_PACKAGES: null,',
      "  COMPOSITION_ROWS: [{ file: 'cordis.patch.yml', id: 'a', name: '@test/a' }],",
      "  FORK_FILE_MARKERS: [{ file: 'packages/a/index.ts', includes: ['ok'] }],",
      '  assertDesktopForks: () => ({}),',
      '};',
    ].join('\n'),
  });
  const nullPkgsOut = collect(nullPkgsRoot).join('\n');
  assert.match(nullPkgsOut, /DESKTOP_PACKAGES must not be empty/);
});

test('vertical-symmetry guard rejects bidirectional asymmetric padding across all Harness client packages and whale styles while allowing symmetric controls and underlined tabs', (t) => {
  const clean = makeFixture(t, {
    'src/renderer/pill.css': [
      '.sym-pill { white-space: nowrap; padding: 4px 8px; }',
      '.subpx { white-space: nowrap; padding: 1.5px 8px 1px; }',
      '.flex-sym { display: inline-flex; align-items: center; box-sizing: border-box; height: 30px; padding: 0 8px; }',
      'textarea.nowrap, .multiline, pre.line, code.chip, .codeBlock { white-space: nowrap; padding: 2px 6px 0; }',
    ].join('\n'),
    'vendor/dsh-whale/src/client/styles/bots.css': '.dsh-bots-pill { white-space: nowrap; padding: 2px 10px; }\n',
    'vendor/deepseek-harness/packages/client/ui-open-in-app/src/client/OpenTargetButton.module.css': '.split { display: inline-flex; align-items: center; box-sizing: border-box; height: 30px; padding: 0 10px; }\n',
    'vendor/deepseek-harness/packages/client/ui-conversation/src/client/skeleton/ConversationRoot.module.css': [
      '.tab { white-space: nowrap; padding: 0 0 11px; }',
      ".header[data-desktop-single-header='true'] { display: flex; align-items: center; height: 44px; box-sizing: border-box; border-bottom: none; }",
    ].join('\n'),
  });
  assert.deepEqual(collect(clean), []);

  const bad = makeFixture(t, {
    'src/renderer/pill.css': [
      '.bad-downward { white-space: nowrap; padding: 1px 7px 0; }',
      '.bad-override { white-space: nowrap; padding: 0 8px; padding-top: 2px; }',
      '.bad-upward { white-space: nowrap; padding: 0 8px 2px; }',
    ].join('\n'),
    'vendor/dsh-whale/src/client/styles/bots-panels.css': [
      '.dsh-bots-chip { white-space: nowrap; padding-block: 2px 0; }',
      '.dsh-bots-reveal-text { white-space: nowrap; padding: 0 0 1px 7px; }',
    ].join('\n'),
    'vendor/dsh-whale/src/client/styles/bots.css': '.dsh-bots-header-toggle { display: inline-flex; align-items: center; box-sizing: border-box; height: 26px; padding: 0 6px 1px 4px; }\n',
    'vendor/deepseek-harness/packages/client/ui-open-in-app/src/client/OpenTargetButton.module.css': '.badOpener { white-space: nowrap; padding: 0 8px 2px; }\n',
    'vendor/deepseek-harness/packages/client/ui-titlebar/src/client/PanelToggles.module.css': '.badToggle { display: inline-flex; align-items: center; box-sizing: border-box; height: 30px; padding: 2px 0 0; }\n',
  });
  const out = collect(bad).join('\n');
  assert.match(out, /pill\.css: downward asymmetric vertical padding .* "\.bad-downward"/);
  assert.match(out, /pill\.css: downward asymmetric vertical padding .* "\.bad-override"/);
  assert.match(out, /pill\.css: upward asymmetric vertical padding .* "\.bad-upward"/);
  assert.match(out, /bots-panels\.css: downward asymmetric vertical padding .* "\.dsh-bots-chip"/);
  assert.match(out, /bots-panels\.css: upward asymmetric vertical padding .* "\.dsh-bots-reveal-text"/);
  assert.match(out, /bots\.css: upward asymmetric vertical padding .* "\.dsh-bots-header-toggle"/);
  assert.match(out, /OpenTargetButton\.module\.css: upward asymmetric vertical padding .* "\.badOpener"/);
  assert.match(out, /PanelToggles\.module\.css: downward asymmetric vertical padding .* "\.badToggle"/);
  assert.equal(findAsymmetricSingleLinePadding('.a { white-space: nowrap; padding: 0 8px 1px; }').length, 1);
});

test('desktop chrome symmetry guard enforces SessionTabBar, AppFrame, and 44px single-row header border invariants', (t) => {
  const validTabBar = [
    '.bar { display: flex; height: 100%; }',
    '.strip { display: flex; height: 100%; }',
    '.title { white-space: nowrap; line-height: 18px; }',
  ].join('\n');
  const validAppFrame = [
    ':global(html:not([data-window-maximized]):not([data-fullscreen]):not([data-native-window-frame])) .desktopTopbar { padding-top: 1px; }',
    '.desktopTopbar { height: var(--dsh-desktop-topbar-height, 40px); }',
    '.topbarLeading { display: flex; height: 100%; }',
    '.topbarTabs { display: flex; height: 100%; }',
  ].join('\n');
  const validConv = [
    ".header[data-desktop-single-header='true'] { display: flex; align-items: center; height: 44px; box-sizing: border-box; border-bottom: none; }",
    ".header[data-desktop-single-header='true']::after { content: ''; position: absolute; bottom: -0.5px; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }",
  ].join('\n');
  const validRight = [
    ':global([data-desktop-tabs]) .panel :global([data-dockkit-strip]) { height: 44px; min-height: 44px; border-bottom: none; }',
    ':global([data-desktop-tabs]) .panel :global([data-dockkit-strip])::after { content: ""; position: absolute; bottom: -0.5px; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }',
  ].join('\n');

  const ok = makeFixture(t, {
    'vendor/deepseek-harness/packages/client/ui-workspace/src/client/SessionTabBar.module.css': validTabBar,
    'vendor/deepseek-harness/packages/client/ui-layout/src/client/AppFrame.module.css': validAppFrame,
    'vendor/deepseek-harness/packages/client/ui-conversation/src/client/skeleton/ConversationRoot.module.css': validConv,
    'vendor/deepseek-harness/packages/client/ui-sidebar-right/src/client/shell/SidebarRight.module.css': validRight,
  });
  assert.deepEqual(collect(ok), []);

  const broken = makeFixture(t, {
    'vendor/deepseek-harness/packages/client/ui-workspace/src/client/SessionTabBar.module.css': [
      '.bar { display: flex; }',
      '.strip { display: flex; height: 30px; }',
      '.title { white-space: nowrap; padding-bottom: 2px; }',
    ].join('\n'),
    'vendor/deepseek-harness/packages/client/ui-layout/src/client/AppFrame.module.css': [
      ':global(html:not([data-window-maximized]):not([data-fullscreen])) .desktopTopbar { padding-top: 1px; }',
      '.topbarLeading { display: flex; }',
      '.topbarTabs { display: flex; height: auto; }',
    ].join('\n'),
    'vendor/deepseek-harness/packages/client/ui-conversation/src/client/skeleton/ConversationRoot.module.css': [
      ".header[data-desktop-single-header='true'] { display: flex; align-items: center; height: 44px; box-sizing: border-box; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }",
    ].join('\n'),
    'vendor/deepseek-harness/packages/client/ui-sidebar-right/src/client/shell/SidebarRight.module.css': [
      ':global([data-desktop-tabs]) .panel :global([data-dockkit-strip]) { height: 44px; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }',
    ].join('\n'),
  });
  const out = collect(broken).join('\n');
  assert.match(out, /SessionTabBar\.module\.css: .* `\.title` must not declare upward padding-bottom/);
  assert.match(out, /SessionTabBar\.module\.css: .* `\.bar` must retain `height: 100%`/);
  assert.match(out, /SessionTabBar\.module\.css: .* `\.strip` must retain `height: 100%`/);
  assert.match(out, /AppFrame\.module\.css: .* `\.desktopTopbar` `padding-top: 1px`/);
  assert.match(out, /AppFrame\.module\.css: .* `\.topbarLeading` must retain `height: 100%`/);
  assert.match(out, /AppFrame\.module\.css: .* `\.topbarTabs` must retain `height: 100%`/);
  assert.match(out, /ConversationRoot\.module\.css: .* must not declare height-eating one-sided `border-bottom: 0\.5px solid/);
  assert.match(out, /SidebarRight\.module\.css: .* must not declare height-eating one-sided `border-bottom: 0\.5px solid/);
});

test('cross-package desktop shell SSOT guard enforces shared tokens, zero 40/44 or 13/18 forks, and unified sidebar surfaces', (t) => {
  const valid = makeFixture(t, {
    'vendor/deepseek-harness/packages/client/ui-layout/src/client/AppFrame.module.css': [
      ':global(html:not([data-window-maximized]):not([data-fullscreen]):not([data-native-window-frame])) .desktopTopbar { padding-top: 1px; }',
      '.desktopTopbar { height: var(--dsh-desktop-topbar-height, 40px); }',
      '.topbarLeading { display: flex; height: 100%; }',
      '.topbarTabs { display: flex; height: 100%; }',
      '.frame:not([data-desktop-tabs]) .sidebarCol { background-color: var(--dsw-specific-sidebar-fill); }',
    ].join('\n'),
    'vendor/deepseek-harness/packages/client/ui-sidebar/src/client/SidebarRoot.module.css': [
      '.root { background: transparent; }',
      '.topStrip { height: var(--dsh-desktop-topbar-height, 40px); }',
      '.topActions { gap: var(--dsh-sidebar-top-control-gap, 6px); }',
      '.topActions .iconButton { width: var(--dsh-sidebar-top-control-size, 28px); height: var(--dsh-sidebar-top-control-size, 28px); }',
    ].join('\n'),
    'vendor/deepseek-harness/packages/client/ui-sidebar/src/client/HeaderLeadingControls.module.css': [
      '.desktopPair { gap: var(--dsh-sidebar-top-control-gap, 6px); }',
      '.desktopPair .iconButton { width: var(--dsh-sidebar-top-control-size, 28px); height: var(--dsh-sidebar-top-control-size, 28px); }',
    ].join('\n'),
    'src/main/harness-chrome-inject.js': [
      'const CAPTION_HEIGHT = 40;',
      'const CONTROL_WIDTH = 28;',
      'const CONTROL_HEIGHT = 28;',
      "const ROOT_THEME_ATTRS = ['data-dsh-theme', 'data-dsh-skin', 'data-dsh-backdrop'];",
    ].join('\n'),
    'src/main/chrome.js': [
      'const MAC_TRAFFIC_LIGHT_Y = 13;',
      'function syncMacTrafficLights(win) { win.setWindowButtonPosition({ x: 16, y: MAC_TRAFFIC_LIGHT_Y }); }',
    ].join('\n'),
  });
  assert.deepEqual(collect(valid), []);

  const broken = makeFixture(t, {
    'vendor/deepseek-harness/packages/client/ui-layout/src/client/AppFrame.module.css': [
      ':global(html:not([data-window-maximized]):not([data-fullscreen]):not([data-native-window-frame])) .desktopTopbar { padding-top: 1px; }',
      '.desktopTopbar { height: 40px; }',
      '.topbarLeading { display: flex; height: 100%; }',
      '.topbarTabs { display: flex; height: 100%; }',
      '.frame:not([data-desktop-tabs]) .sidebarCol { background-image: var(--dsh-chrome-topbar-pattern, none); }',
    ].join('\n'),
    'vendor/deepseek-harness/packages/client/ui-sidebar/src/client/SidebarRoot.module.css': [
      ':global([data-dsh-frame]:not([data-phone])) .root[data-desktop-tabs-active] { background: transparent; }',
      '.topStrip { height: 44px; }',
    ].join('\n'),
    'vendor/deepseek-harness/packages/client/ui-sidebar/src/client/HeaderLeadingControls.module.css': [
      '.desktopPair { gap: 6px; }',
      '.desktopPair .iconButton { width: 28px; height: 28px; }',
    ].join('\n'),
    'src/main/harness-chrome-inject.js': [
      'const CAPTION_HEIGHT = 40;',
      'const CLASSIC_CAPTION_HEIGHT = 44;',
      'const CONTROL_WIDTH = 34;',
      'const CONTROL_HEIGHT = 28;',
      "const ROOT_THEME_ATTRS = ['data-dsh-skin'];",
    ].join('\n'),
    'src/main/chrome.js': [
      'const MAC_TABS_TRAFFIC_LIGHT_Y = 13;',
      'const MAC_CLASSIC_TRAFFIC_LIGHT_Y = 18;',
    ].join('\n'),
  });
  const out = collect(broken).join('\n');
  assert.match(out, /AppFrame\.module\.css: must consume --dsh-desktop-topbar-height SSOT token/);
  assert.match(out, /AppFrame\.module\.css: classic \.frame:not\(\[data-desktop-tabs\]\) \.sidebarCol must not mount --dsh-chrome-topbar-pattern/);
  assert.match(out, /SidebarRoot\.module\.css: must consume --dsh-desktop-topbar-height SSOT token/);
  assert.match(out, /SidebarRoot\.module\.css: must consume --dsh-sidebar-top-control-size SSOT token/);
  assert.match(out, /SidebarRoot\.module\.css: must consume --dsh-sidebar-top-control-gap SSOT token/);
  assert.match(out, /SidebarRoot\.module\.css: non-phone \.root must not fork background by \[data-desktop-tabs-active\]/);
  assert.match(out, /HeaderLeadingControls\.module\.css: must consume --dsh-sidebar-top-control-size SSOT token/);
  assert.match(out, /HeaderLeadingControls\.module\.css: must consume --dsh-sidebar-top-control-gap SSOT token/);
  assert.match(out, /harness-chrome-inject\.js: forbidden Classic vs Tabs chrome height fork/);
  assert.match(out, /harness-chrome-inject\.js: must define unified CAPTION_HEIGHT = 40 and square CONTROL_WIDTH = 28 \/ CONTROL_HEIGHT = 28/);
  assert.match(out, /harness-chrome-inject\.js: ROOT_THEME_ATTRS must include "data-dsh-theme"/);
  assert.match(out, /chrome\.js: forbidden macOS traffic light Y fork/);
});

test('CSS theme scope guard blocks bare :not([data-dsh-skin]) color/gradient/brand rules unless scoped to [data-dsh-theme=deepseek]', (t) => {
  const clean = makeFixture(t, {
    'vendor/deepseek-harness/packages/client/ui-theme/src/styles/design-platform.css': [
      "html[data-dsh-backdrop='solid'][data-dsh-theme='deepseek']:not([data-dsh-skin]) body { --dsh-chrome-topbar-bg: #f1f4f9; --dsh-chrome-topbar-pattern: none; }",
      "html[data-dsh-backdrop='solid'][data-dsh-theme='deepseek']:not([data-dsh-skin]) body[data-ds-dark-theme] { --dsh-chrome-topbar-bg: #121722; }",
    ].join('\n'),
    'vendor/deepseek-harness/packages/client/ui-theme/src/styles/material.css': [
      "html:not([data-dsh-minimal]):not([data-dsh-skin='codex'])[data-dsh-backdrop='acrylic'] body { --dsh-sidebar-ambient-wash: none; }",
    ].join('\n'),
  });
  assert.deepEqual(collect(clean), []);

  const broken = makeFixture(t, {
    'vendor/deepseek-harness/packages/client/ui-theme/src/styles/design-platform.css': [
      "html[data-dsh-backdrop='solid']:not([data-dsh-skin]) body { --dsh-chrome-topbar-bg: #f1f4f9; }",
      "html[data-dsh-backdrop='solid']:not([data-dsh-skin]) body[data-ds-dark-theme] { background-image: linear-gradient(180deg, #121722, #0a0d14); }",
    ].join('\n'),
  });
  const out = collect(broken).join('\n');
  assert.match(out, /design-platform\.css: forbidden bare :not\(\[data-dsh-skin\]\) color\/gradient\/brand rule "html\[data-dsh-backdrop='solid'\]:not\(\[data-dsh-skin\]\) body" without \[data-dsh-theme='deepseek'\] scope/);
  assert.match(out, /design-platform\.css: forbidden bare :not\(\[data-dsh-skin\]\) color\/gradient\/brand rule "html\[data-dsh-backdrop='solid'\]:not\(\[data-dsh-skin\]\) body\[data-ds-dark-theme\]" without \[data-dsh-theme='deepseek'\] scope/);
});

test('ACP settings token hygiene guard blocks hardcoded hex and rgb()/rgba() leaks in styles-settings.js', (t) => {
  const clean = makeFixture(t, {
    'dsh-acp/client-src/styles-settings.js': [
      'export const SETTINGS_CSS = `',
      '.dsh-acp-badge[data-tone="success"] {',
      '  color: var(--dsw-alias-state-success-primary);',
      '  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent);',
      '}',
      '`;',
    ].join('\n'),
  });
  assert.deepEqual(collect(clean), []);

  const brokenHex = makeFixture(t, {
    'dsh-acp/client-src/styles-settings.js': 'export const SETTINGS_CSS = `.x { color: #ef4444; }`;\n',
  });
  assert.match(
    collect(brokenHex).join('\n'),
    /dsh-acp\/client-src\/styles-settings\.js: forbidden hardcoded color literal "#ef4444"/,
  );

  const brokenRgba = makeFixture(t, {
    'dsh-acp/client-src/styles-settings.js': 'export const SETTINGS_CSS = `.x { background: rgba(24, 24, 27, 0.96); }`;\n',
  });
  assert.match(
    collect(brokenRgba).join('\n'),
    /dsh-acp\/client-src\/styles-settings\.js: forbidden hardcoded color literal "rgba\("/,
  );

  for (const [label, css] of [
    ['hsl()', '.x { color: hsl(210 100% 50%); }'],
    ['hsla()', '.x { color: hsla(210, 100%, 50%, 0.5); }'],
    ['oklch()', '.x { color: oklch(0.65 0.15 240); }'],
    ['oklab()', '.x { color: oklab(0.65 0.1 -0.1); }'],
    ['lab()', '.x { color: lab(50% 40 59.5); }'],
    ['lch()', '.x { color: lch(52.2% 72.2 50); }'],
    ['raw color-mix()', '.x { background: color-mix(in srgb, red 50%, white); }'],
    ['mixed raw color-mix()', '.x { background: color-mix(in srgb, var(--dsw-alias-bg-layer-1) 50%, white); }'],
  ]) {
    const brokenModern = makeFixture(t, {
      'dsh-acp/client-src/styles-settings.js': `export const SETTINGS_CSS = \`${css}\`;\n`,
    });
    assert.match(
      collect(brokenModern).join('\n'),
      /dsh-acp\/client-src\/styles-settings\.js: forbidden hardcoded color literal/,
      label,
    );
  }

  // Fails closed when dsh-acp/ exists but styles-settings.js is missing
  const missingStyles = makeFixture(t, {
    'dsh-acp/package.json': '{"name":"dsh-acp"}\n',
  });
  assert.match(
    collect(missingStyles).join('\n'),
    /dsh-acp\/client-src\/styles-settings\.js: missing ACP settings styles file/,
  );
});

test('production UI copy narrow guard blocks zh/en probe phrases, count labels, short 已开启 labels and snake_case codes', (t) => {
  const clean = makeFixture(t, {
    'vendor/dsh-cloud-v2/src/client/components/Menu.jsx': [
      "const zh = language.startsWith('zh');",
      "const title = zh ? '云端已连接' : 'Cloud connected';",
      "const share = zh ? '云端共享' : 'Cloud sharing';",
      "export const view = <div><span>{title}</span><button aria-label={share}>{zh ? '开启共享' : 'Enable sharing'}</button></div>;",
    ].join('\n'),
    'vendor/deepseek-harness/packages/client/ui-example/src/client/locales.ts': "export const locale = { enabled: '已开启' };\n",
  });
  assert.deepEqual(collect(clean), []);

  for (const [label, snippet, expected] of [
    ['zh probe', "export const a = { text: '云端共享已开启' };", /云端共享已开启/],
    ['en probe on', "export const a = { label: 'Cloud sharing on' };", /Cloud sharing on/],
    ['en probe enabled', "export const a = { label: 'Cloud sharing enabled' };", /Cloud sharing on/],
    ['zh count literal', "export const a = { text: '其他在线设备：1' };", /Other devices online|online device count/],
    ['zh count template', "export const a = { text: `其他在线设备：${n}` };", /online device count/],
    ['en count', "export const a = { text: `Other devices online: ${n}` };", /online device count/],
    ['short zh status', "export const a = '模型同步已开启';", /standalone/],
    ['label bare 已开启', "export const a = { label: '已开启' };", /standalone/],
    ['text snake code', "export const a = { text: 'auth_expired' };", /snake_case/],
    ['label snake code', "export const a = { label: 'device_revoked' };", /snake_case/],
    ['jsx snake code', "export const a = <span>account_mismatch</span>;", /snake_case/],
  ]) {
    const root = makeFixture(t, {
      [`vendor/dsh-cloud-v2/src/client/${label.replace(/\W+/g, '_')}.jsx`]: snippet,
    });
    assert.match(collect(root).join('\n'), expected, label);
  }

  // Comment mentions, test files and fixture directories are ignored.
  const ignored = makeFixture(t, {
    'src/renderer/commented.js': '// 云端共享已开启\n/* Other devices online: 2 */\nexport const ok = 1;\n',
    'src/renderer/menu.test.js': "export const a = { text: '云端共享已开启', label: 'Other devices online' };\n",
    'vendor/dsh-cloud-v2/tests/menu.spec.mjs': "export const a = { text: '其他在线设备：1' };\n",
    'vendor/dsh-cloud-v2/src/client/test-fixtures/mock.js': "export const a = { text: '云端共享已开启' };\n",
  });
  assert.deepEqual(collect(ignored), []);
});
