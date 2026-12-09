import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collect } from './check-regression-guards.mjs';
import { makeFixture } from './lib/fixture.mjs';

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
    'docs/features/README.md': '# Features\n\n- [window](window.md)\n',
    'docs/features/window.md': '# Window\n',
    'docs/features/_template.md': '# Template\n',
    'src/shared/harness-desktop-forks.js': [
      'module.exports = {',
      "  DESKTOP_PACKAGES: [{ dir: 'packages/a', name: 'a' }],",
      "  COMPOSITION_ROWS: [{ file: 'cordis.patch.yml', id: 'a', name: 'a' }],",
      "  FORK_FILE_MARKERS: [{ file: 'packages/a/index.ts', includes: ['marker'] }],",
      '};',
    ].join('\n'),
  });
  assert.deepEqual(collect(root), []);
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

test('unindexed feature card, invalid feature index target, and empty fork marker assertion fail', (t) => {
  const root = makeFixture(t, {
    'docs/features/README.md': '# Features\n\n- [missing](missing.md)\n- [bad](broken%ZZ.md)\n- [enc](window%2Emd?raw=1#sec)\n',
    'docs/features/window.md': '# Window\n',
    'docs/features/orphan.md': '# Orphan\n',
    'src/shared/harness-desktop-forks.js': [
      'module.exports = {',
      "  DESKTOP_PACKAGES: [{ dir: 'a', name: 'a' }],",
      "  COMPOSITION_ROWS: [{ file: 'a', id: 'a', name: 'a' }],",
      "  FORK_FILE_MARKERS: [{ file: 'packages/a/index.ts', includes: [''] }],",
      '};',
    ].join('\n'),
  });
  const out = collect(root).join('\n');
  assert.match(out, /docs\/features\/orphan\.md: active feature card is not indexed/);
  assert.match(out, /indexed feature card "missing\.md" does not exist/);
  assert.match(out, /indexed feature card "broken%ZZ\.md" is invalid/);
  assert.doesNotMatch(out, /window\.md/);
  assert.match(out, /contains an empty assertion string/);

  const noIndexWithActiveCard = makeFixture(t, {
    'docs/features/openui.md': '# Pointer\n',
    'docs/features/new-unindexed.md': '# Unindexed\n',
  });
  const noIndexOut = collect(noIndexWithActiveCard).join('\n');
  assert.match(noIndexOut, /docs\/features\/openui\.md: active feature card requires docs\/features\/README\.md index/);
  assert.match(noIndexOut, /docs\/features\/new-unindexed\.md: active feature card requires docs\/features\/README\.md index/);
});

test('fork marker guard rejects empty or omitted token lists while allowing excludes-only entries', (t) => {
  const excludesOnly = makeFixture(t, {
    'src/shared/harness-desktop-forks.js': [
      'module.exports = {',
      "  DESKTOP_PACKAGES: [{ dir: 'a', name: 'a' }],",
      "  COMPOSITION_ROWS: [{ file: 'a', id: 'a', name: 'a' }],",
      "  FORK_FILE_MARKERS: [{ file: 'packages/a/index.ts', excludes: ['forbidden'] }],",
      '};',
    ].join('\n'),
  });
  assert.deepEqual(collect(excludesOnly), []);

  const emptyMarkers = makeFixture(t, {
    'src/shared/harness-desktop-forks.js': [
      'module.exports = {',
      "  DESKTOP_PACKAGES: [{ dir: 'a', name: 'a' }],",
      "  COMPOSITION_ROWS: [{ file: 'a', id: 'a', name: 'a' }],",
      '  FORK_FILE_MARKERS: [',
      "    { file: 'packages/a/index.ts', includes: [] },",
      "    { file: 'packages/b/index.ts' },",
      '  ],',
      '};',
    ].join('\n'),
  });
  const out = collect(emptyMarkers).join('\n');
  assert.match(out, /fork marker entry for "packages\/a\/index\.ts" must define at least one include or exclude token/);
  assert.match(out, /fork marker entry for "packages\/b\/index\.ts" must define at least one include or exclude token/);
});

test('vendor fork guard validates npm pin, rejects missing/empty/invalid pins, and surfaces assertDesktopForks errors', (t) => {
  const baseForksModule = (assertBody) => [
    'module.exports = {',
    "  DESKTOP_PACKAGES: [{ dir: 'packages/a', name: 'a' }],",
    "  COMPOSITION_ROWS: [{ file: 'cordis.patch.yml', id: 'a', name: 'a' }],",
    "  FORK_FILE_MARKERS: [{ file: 'packages/a/index.ts', includes: ['marker'] }],",
    `  assertDesktopForks(vendorRoot, npmVersion) { ${assertBody} },`,
    '};',
  ].join('\n');

  const valid = makeFixture(t, {
    'vendor/deepseek-harness/package.json': '{}\n',
    'vendor/harness-upstream.json': '{"npm":"0.2.3-alpha.2"}\n',
    'src/shared/harness-desktop-forks.js': baseForksModule(
      "if (npmVersion !== '0.2.3-alpha.2') throw new Error('unexpected npm ' + npmVersion);",
    ),
  });
  assert.deepEqual(collect(valid), []);

  const missingNpm = makeFixture(t, {
    'vendor/deepseek-harness/package.json': '{}\n',
    'vendor/harness-upstream.json': '{"npmVersion":"0.2.3-alpha.2"}\n',
    'src/shared/harness-desktop-forks.js': baseForksModule(''),
  });
  assert.match(collect(missingNpm).join('\n'), /vendor\/harness-upstream\.json: upstream pin must declare a non-empty "npm" version/);

  const whitespaceNpm = makeFixture(t, {
    'vendor/deepseek-harness/package.json': '{}\n',
    'vendor/harness-upstream.json': '{"npm":"   "}\n',
    'src/shared/harness-desktop-forks.js': baseForksModule(''),
  });
  assert.match(collect(whitespaceNpm).join('\n'), /vendor\/harness-upstream\.json: upstream pin must declare a non-empty "npm" version/);

  const invalidJson = makeFixture(t, {
    'vendor/deepseek-harness/package.json': '{}\n',
    'vendor/harness-upstream.json': '{not-json\n',
    'src/shared/harness-desktop-forks.js': baseForksModule(''),
  });
  assert.match(collect(invalidJson).join('\n'), /vendor\/harness-upstream\.json: invalid JSON:/);

  const forkError = makeFixture(t, {
    'vendor/deepseek-harness/package.json': '{}\n',
    'vendor/harness-upstream.json': '{"npm":"0.2.3-alpha.2"}\n',
    'src/shared/harness-desktop-forks.js': baseForksModule(
      "throw new Error('desktop fork marker drifted for ' + npmVersion);",
    ),
  });
  assert.match(collect(forkError).join('\n'), /src\/shared\/harness-desktop-forks\.js: desktop fork marker drifted for 0\.2\.3-alpha\.2/);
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
    'AGENTS.md': 'x'.repeat(260),
    'CLAUDE.md': '# Custom extra prose\n',
    'GEMINI.md': '@AGENTS.md\n',
  });
  const out = collect(root).join('\n');
  assert.match(out, /AGENTS\.md: root AGENTS\.md \(\d+ B\) exceeds 256 B ratchet limit/);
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
  assert.match(unauthOut, /\.cursor\/rules\/reintroduced\.mdc: pruned \.cursor\/rules file/);
  assert.match(unauthOut, /\.devin\/skills\/dshd-checks\/SKILL\.md: pruned \.devin\/skills file/);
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
    'scripts/verify-md-links.mjs': readFileSync(join(scriptsDir, 'verify-md-links.mjs'), 'utf8'),
    'scripts/lib/gate.mjs': readFileSync(join(scriptsDir, 'lib/gate.mjs'), 'utf8'),
    'scripts/lib/node-version.mjs': readFileSync(join(scriptsDir, 'lib/node-version.mjs'), 'utf8'),
    '.nvmrc': '24.22.3\n',
    'package.json': '{"engines":{"node":"^24.22.3 || >=26.13.1"}}\n',
    'AGENTS.md': '# Wisle\n',
    'CLAUDE.md': '@AGENTS.md\n',
    'GEMINI.md': '@AGENTS.md\n',
  });
  const out = execFileSync(process.execPath, [join(root, 'scripts/check-regression-guards.mjs')], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.match(out, /check-regression-guards: ok/);
});
