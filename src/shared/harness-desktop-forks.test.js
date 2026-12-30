'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  DESKTOP_PACKAGES,
  COMPOSITION_ROWS,
  FORK_FILE_MARKERS,
  NON_BEHAVIORAL_UPSTREAM_DIFFS,
  syncDesktopPackageVersions,
  assertDesktopForks,
  assertUpstreamDiffCoverage,
} = require('./harness-desktop-forks');
const { runDesktopForkAssertions } = require('./harness-desktop-forks-assert');

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

const LAYOUT = '@deepseek-ai/dsh-client-ui-layout';
const WEB_PATCH = 'packages/bundle/web-app/cordis.patch.yml';
const BASE_PATCH = 'packages/bundle/base/cordis.patch.yml';
const SCOPED = 'packages/client/ui-renderer/src/client/scoped-slots.tsx';
const VERSION = '0.2.3-alpha.2';

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-forks-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const deps = {};
  const references = [];
  for (const pkg of DESKTOP_PACKAGES) {
    const manifest = { name: pkg.name, version: pkg.version ?? VERSION };
    if (pkg.name === 'dsh-plugin-codex-ui') manifest.dsh = { client: { platform: 'web' } };
    writeFile(root, `${pkg.dir}/package.json`, JSON.stringify(manifest));
    deps[pkg.name] = 'workspace:^';
    if (!pkg.skipTsconfig && pkg.dir.startsWith('packages/client/')) references.push({ path: `./${pkg.dir}` });
  }
  writeFile(root, 'packages/bundle/web-app/package.json', JSON.stringify({ dependencies: deps }));
  writeFile(root, 'packages/bundle/base/package.json', '{}');
  writeFile(root, 'tsconfig.client.json', JSON.stringify({ references }));
  writeFile(root, 'package.json', JSON.stringify({ scripts: { 'build:lib:client': 'node ./copy-ghostty-assets.mjs' } }));
  writeFile(root, 'packages/api/workspace-controller/package.json', JSON.stringify({ dependencies: { '@deepseek-ai/dsh-home-paths': 'workspace:*' } }));
  writeFile(root, 'packages/client/ui-session-panel/package.json', JSON.stringify({
    devDependencies: { [LAYOUT]: 'workspace:*' }, dsh: { client: { inject: [LAYOUT] } },
  }));
  writeFile(root, SCOPED, `const store = scope === "session-maybe" ? {key : ""} : binding`);
  writeFile(root, WEB_PATCH, `- insert:
    - id: visual-replies
      name: '@deepseek-ai/dsh-client-ui-visual-replies'
    - id: "ui-codex-sidebar" # desktop
      name: dsh-plugin-codex-ui
`);
  writeFile(root, BASE_PATCH, `- insert:
    - id: session-query-sqlite
      name: '@deepseek-ai/dsh-session-query-sqlite'
      config:
        preparedSessionCacheSize:   16 # cached sessions
`);
  return root;
}

function checkFixture(root, vendorVersion = VERSION, files = []) {
  const rows = ['visual-replies', 'ui-codex-sidebar', 'session-query-sqlite'];
  const markers = files.map(file => {
    const marker = FORK_FILE_MARKERS.find(m => m.file === file);
    assert.ok(marker, `missing fork registration for ${file}`);
    return marker;
  });
  runDesktopForkAssertions(root, vendorVersion, {
    desktopPackages: DESKTOP_PACKAGES,
    compositionRows: COMPOSITION_ROWS.filter(row => rows.includes(row.id)),
    forkFileMarkers: markers,
  });
}

test('the fork registry covers the pinned checkout and has one entry per path', () => {
  const root = path.join(__dirname, '..', '..');
  const vendor = path.join(root, 'vendor', 'deepseek-harness');
  const pin = JSON.parse(fs.readFileSync(path.join(root, 'vendor', 'harness-upstream.json'), 'utf8'));
  assertDesktopForks(vendor, pin.npm);
  assert.equal(new Set(FORK_FILE_MARKERS.map(entry => entry.file)).size, FORK_FILE_MARKERS.length);
});

test('inventory follows paths across refactors, style changes and test renames', (t) => {
  const root = makeFixture(t);
  const model = 'packages/client/ui-model-selection/src/client/directory.ts';
  const behavior = 'packages/client/ui-model-selection/tests/browser-plugin.client.spec.ts';
  const draft = 'packages/client/ui-conversation/src/client/input/hub.ts';
  const css = 'packages/client/ui-conversation/src/client/skeleton/InputBar.module.css';
  const check = () => checkFixture(root, VERSION, [model, behavior, draft, css]);
  writeFile(root, model, 'class Directory { select(model : string) {} }');
  writeFile(root, behavior, `it('selects a model', () => {})`);
  writeFile(root, draft, 'export { InputHub } from "./new-hub.ts"');
  writeFile(root, css, '.composer { display: flex }');
  check();
  fs.unlinkSync(path.join(root, draft));
  assert.throws(check, /missing desktop fork file: .*input\/hub\.ts/);
});

test('model picker contributions cannot reintroduce the default-model switch', (t) => {
  const root = makeFixture(t);
  const slot = 'packages/client/ui-model-selection/src/client/slots.ts';
  const picker = 'packages/client/ui-model-selection/src/client/ModelSelect.tsx';
  const check = () => checkFixture(root, VERSION, [slot, picker]);
  writeFile(root, slot, 'interface ModelSelectInjected { select(): void }');
  writeFile(root, picker, "t('menu.alsoDefault')");
  assert.throws(check, /menu.alsoDefault/);
  writeFile(root, picker, "t('menu.model')");
  check();
  writeFile(root, slot, 'interface ModelSelectInjected { setSessionOnly(value: boolean): void }');
  assert.throws(check, /setSessionOnly/);
});

test('a missing desktop package or a dev-only dependency cannot ship', (t) => {
  const root = makeFixture(t);
  checkFixture(root);
  const bundle = 'packages/bundle/web-app/package.json';
  const { dependencies } = JSON.parse(fs.readFileSync(path.join(root, bundle), 'utf8'));
  const name = '@deepseek-ai/dsh-client-ui-titlebar';
  delete dependencies[name];
  writeFile(root, bundle, JSON.stringify({ dependencies, devDependencies: { [name]: 'workspace:*' } }));
  assert.throws(() => checkFixture(root), /bundle package.json is missing .*titlebar/);
  fs.unlinkSync(path.join(root, 'packages/client/ui-titlebar/package.json'));
  assert.throws(() => checkFixture(root), /missing desktop packages: .*ui-titlebar/);
});

test('Cordis checks the active plugin and numeric value in the matching row', (t) => {
  const root = makeFixture(t);
  checkFixture(root);
  const form = fs.readFileSync(path.join(root, WEB_PATCH), 'utf8');
  writeFile(root, WEB_PATCH, form.replace('dsh-plugin-codex-ui', 'other # dsh-plugin-codex-ui'));
  assert.throws(() => checkFixture(root), /id ui-codex-sidebar does not name dsh-plugin-codex-ui/);
  writeFile(root, WEB_PATCH, form.replace('visual-replies', 'unrelated'));
  assert.throws(() => checkFixture(root), /missing composition id visual-replies/);
  writeFile(root, WEB_PATCH, form);
  const config = fs.readFileSync(path.join(root, BASE_PATCH), 'utf8');
  writeFile(root, BASE_PATCH, config.replace('   16', ' 10'));
  assert.throws(() => checkFixture(root), /preparedSessionCacheSize/);
});

test('terminal asset copy must be part of the client build', (t) => {
  const root = makeFixture(t);
  writeFile(root, 'package.json', '{"description":"copy-ghostty-assets.mjs"}');
  assert.throws(() => checkFixture(root), /copy-ghostty-assets/);
});

test('public runtime exports survive regrouping and aliases but not comments or type-only exports', (t) => {
  const root = makeFixture(t);
  const file = 'packages/client/ui-primitives/src/client/index.ts';
  const check = () => checkFixture(root, VERSION, [file]);
  const source = `export { Impl as SettingsSelect } from './select.ts'
export { ReviewDiff, ResizeSeparator, DEFAULT_PROGRESSIVE_CHUNK_LINES, InfoTip } from './review.ts'
export {
  SettingsPage, SettingsPageHeader, SettingsGroup, SettingsRow, SettingsFieldRow, SettingsTextarea, SettingsDirtyBar,
} from './layout.ts'`;
  writeFile(root, file, source);
  check();
  writeFile(root, file, `// ${source}\nexport type { SettingsSelect } from './type.ts'`);
  assert.throws(check, /must export SettingsSelect/);
});

test('Models extension slots require their runtime kind and scope even when a type declaration remains', (t) => {
  const root = makeFixture(t);
  const file = 'packages/client/ui-settings-models/src/client/index.ts';
  const check = () => checkFixture(root, VERSION, [file]);
  const source = `interface Slots { 'settings.models.header': { kind: 'list'; scope: 'root' } }
const children = {
  'settings.models.header': {scope:"root", kind: "list"},
  'settings.models.provider-card.extras': {kind:'list', scope:'root'},
}
on('authorization/settled', refresh)`;
  writeFile(root, file, source);
  check();
  writeFile(root, file, source.replace('scope:"root"', 'scope:"session-maybe"'));
  assert.throws(check, /settings.models.header/);
  writeFile(root, file, source.replace('  \'settings.models.header\'', '  // \'settings.models.header\''));
  assert.throws(check, /settings.models.header/);
});

test('shared access policy keeps desktop management endpoints owner-only', (t) => {
  const root = makeFixture(t);
  const file = 'packages/experimental/liveshare/src/endpoint-classification.ts';
  const check = () => checkFixture(root, VERSION, [file]);
  const entries = { 'skillInventory/create': 'owner-only', 'session/setPresentation': 'owner-only', 'authorization/start': 'owner-only', 'credentials/describeRecords': 'owner-only' };
  writeFile(root, file, `export const roles = ${JSON.stringify(entries)}`);
  check();
  entries['session/setPresentation'] = 'reader-session-input';
  writeFile(root, file, `export const roles = ${JSON.stringify(entries)} // 'session/setPresentation': 'owner-only'`);
  assert.throws(check, /session\/setPresentation/);
});

test('the account plugin leaves the launcher slot to the desktop', (t) => {
  const root = makeFixture(t);
  const file = 'packages/client/ui-settings-account/src/client/index.ts';
  const check = () => checkFixture(root, VERSION, [file]);
  writeFile(root, file, "register('deepseek-account.runtime', 'settings.models.header') // settings.launcher");
  check();
  fs.appendFileSync(path.join(root, file), "\nregister('settings.launcher')");
  assert.throws(check, /settings.launcher/);
});

test('assertUpstreamDiffCoverage enforces marker or waiver coverage and skips shallow clones gracefully', (t) => {
  const { spawnSync } = require('node:child_process');
  const git = (cwd, args) => spawnSync('git', args, { cwd, encoding: 'utf8', shell: false });

  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'diff-cov-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'test']);
  writeFile(repo, 'vendor/harness-upstream.json', '{"repo":"x","ref":"v1","sha":"0000000000000000000000000000000000000000","npm":"1.0.0"}\n');
  writeFile(repo, 'vendor/deepseek-harness/packages/client/a/src/index.ts', 'export const a = 1;\n');
  writeFile(repo, 'vendor/deepseek-harness/packages/client/a/tests/index.spec.ts', 'test();\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'baseline']);

  // Clean repo passes
  const cleanRes = assertUpstreamDiffCoverage(repo, {
    desktopPackages: [],
    forkMarkers: [],
    nonBehavioralDiffs: [],
  });
  assert.equal(cleanRes.skipped, false);
  assert.equal(cleanRes.checked, 0);

  // Modifying a test file alone passes
  writeFile(repo, 'vendor/deepseek-harness/packages/client/a/tests/index.spec.ts', 'test(2);\n');
  const testOnlyRes = assertUpstreamDiffCoverage(repo, {
    desktopPackages: [],
    forkMarkers: [],
    nonBehavioralDiffs: [],
  });
  assert.equal(testOnlyRes.skipped, false);

  // Modifying an unguarded upstream source file fails with exact path
  writeFile(repo, 'vendor/deepseek-harness/packages/client/a/src/index.ts', 'export const a = 2;\n');
  assert.throws(
    () => assertUpstreamDiffCoverage(repo, {
      desktopPackages: [],
      forkMarkers: [],
      nonBehavioralDiffs: [],
    }),
    /packages\/client\/a\/src\/index\.ts/,
  );

  // Adding a fork marker covers it
  const coveredRes = assertUpstreamDiffCoverage(repo, {
    desktopPackages: [],
    forkMarkers: [{ file: 'packages/client/a/src/index.ts', inventory: true }],
    nonBehavioralDiffs: [],
  });
  assert.equal(coveredRes.skipped, false);

  // Adding a waiver with a reason covers it; empty reason throws
  const waivedRes = assertUpstreamDiffCoverage(repo, {
    desktopPackages: [],
    forkMarkers: [],
    nonBehavioralDiffs: [{ file: 'packages/client/a/src/index.ts', reason: 'Non-behavioral formatting tweak.' }],
  });
  assert.equal(waivedRes.skipped, false);

  assert.throws(
    () => assertUpstreamDiffCoverage(repo, {
      desktopPackages: [],
      forkMarkers: [],
      nonBehavioralDiffs: [{ file: 'packages/client/a/src/index.ts', reason: '   ' }],
    }),
    /missing a non-empty reason/,
  );

  // A sync stages the merged vendor tree before the desktop pin is committed.
  const source = 'vendor/deepseek-harness/packages/client/a/src/index.ts';
  git(repo, ['add', 'vendor/deepseek-harness']);
  const tree = git(repo, ['write-tree', '--prefix=vendor/deepseek-harness/']).stdout.trim();
  const sha = git(repo, ['commit-tree', tree, '-m', 'upstream release']).stdout.trim();
  writeFile(repo, 'vendor/harness-upstream.json', JSON.stringify({ repo: 'x', ref: 'v2', sha, npm: '2.0.0' }));
  const checkSync = () => assertUpstreamDiffCoverage(repo, {
    desktopPackages: [], forkMarkers: [], nonBehavioralDiffs: [],
  });
  assert.equal(checkSync().checked, 0);
  writeFile(repo, source, 'export const a = 3;\n');
  assert.throws(checkSync, /packages\/client\/a\/src\/index\.ts/);
  git(repo, ['add', 'vendor']);
  assert.throws(checkSync, /packages\/client\/a\/src\/index\.ts/);

  // Shallow clone with no parent on baseline commit skips gracefully
  const shallowRes = assertUpstreamDiffCoverage(repo, {
    desktopPackages: [],
    forkMarkers: [],
    nonBehavioralDiffs: [],
    git: (_cwd, args) => {
      if (args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree') return { status: 0, stdout: 'true\n', stderr: '' };
      if (args[0] === 'log') return { status: 0, stdout: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n', stderr: '' };
      if (args[0] === 'rev-parse' && args[1] === '--is-shallow-repository') return { status: 0, stdout: 'true\n', stderr: '' };
      if (args[0] === 'rev-parse' && args[1] === '--verify') return { status: 128, stdout: '', stderr: 'unknown revision' };
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(shallowRes.skipped, true);
  assert.match(shallowRes.reason, /shallow clone/);

  // Real repository passes cleanly (or skips gracefully in shallow CI clones)
  const repoRoot = path.resolve(__dirname, '..', '..');
  const isShallow = git(repoRoot, ['rev-parse', '--is-shallow-repository']).stdout.trim() === 'true';
  const realRes = assertUpstreamDiffCoverage(repoRoot);
  if (isShallow && realRes.skipped) {
    assert.match(realRes.reason || '', /shallow clone|no git history/);
  } else {
    assert.equal(realRes.skipped, false);
  }
  assert.ok(NON_BEHAVIORAL_UPSTREAM_DIFFS.length > 0);
});

test('syncDesktopPackageVersions aligns only unpinned desktop packages and preserves pinned overrides', (t) => {
  const root = makeFixture(t);
  const expectedUpdated = DESKTOP_PACKAGES
    .filter((pkg) => pkg.version === undefined)
    .map((pkg) => `${pkg.dir}/package.json`);

  const codexPath = path.join(root, 'packages', 'client', 'ui-codex-sidebar', 'package.json');
  const visualPath = path.join(root, 'packages', 'client', 'ui-visual-replies', 'package.json');
  const codexBefore = fs.readFileSync(codexPath, 'utf8');
  const visualBefore = fs.readFileSync(visualPath, 'utf8');

  assert.throws(() => checkFixture(root, '0.2.3-alpha.3'), /version is 0\.2\.3-alpha\.2, expected 0\.2\.3-alpha\.3/);

  const updated = syncDesktopPackageVersions(root, '0.2.3-alpha.3');
  assert.deepEqual(updated, expectedUpdated);

  for (const rel of expectedUpdated) {
    const raw = fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8');
    assert.ok(raw.endsWith('\n'), `${rel} should keep trailing newline`);
    assert.ok(raw.includes('\n  "version": "0.2.3-alpha.3"'), `${rel} should preserve 2-space indentation`);
    assert.equal(JSON.parse(raw).version, '0.2.3-alpha.3');
  }

  assert.equal(fs.readFileSync(codexPath, 'utf8'), codexBefore);
  assert.equal(fs.readFileSync(visualPath, 'utf8'), visualBefore);
  assert.equal(JSON.parse(codexBefore).version, '0.2.0');
  assert.equal(JSON.parse(visualBefore).version, '0.2.1-alpha.1');

  checkFixture(root, '0.2.3-alpha.3');

  // Idempotent when versions already match
  assert.deepEqual(syncDesktopPackageVersions(root, '0.2.3-alpha.3'), []);

  // Missing manifests are skipped gracefully
  const missingManifestPath = path.join(root, ...expectedUpdated[0].split('/'));
  fs.rmSync(missingManifestPath);
  const updatedAfterDelete = syncDesktopPackageVersions(root, '0.2.3-alpha.4');
  assert.equal(updatedAfterDelete.length, expectedUpdated.length - 1);
  assert.equal(updatedAfterDelete.includes(expectedUpdated[0]), false);
});

