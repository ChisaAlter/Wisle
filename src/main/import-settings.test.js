'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');
const { withOwnedTempDir } = require('../shared/fs-safe');
const { scanImportAsync, probeImportHold, runImport } = require('./data-import');
const { validConfigTxn } = require('./import-config-transaction');

const PATCH = 'profiles/web/cordis.patch.yml';
const KEYS = '.credentials.yaml';
const sourcePatch = [
  '- id: llm-pi-ai',
  '  name: "@deepseek-ai/dsh-llm-pi-ai"',
  '  config: { providers: { lab: { apiKeyEnv: LAB_KEY } } }',
  '- id: ui-theme',
  '  config: { preference: dark }',
  '- id: llm-vision-fallback',
  '  config: { model: vision }',
  '- id: agent-default-model',
  '  config: { provider: lab, model: small }',
  '- id: unrelated',
  '  config: { never: move }',
  '',
].join('\n');

function put(home, file, text) {
  const full = path.join(home, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
}
function get(home, file) { return fs.readFileSync(path.join(home, file), 'utf8'); }

function sample(run) {
  return withOwnedTempDir('isle-settings-', async root => {
    const sourceHome = path.join(root, 'official');
    const destHome = path.join(root, 'desktop');
    const options = { sourceHome, destHome, agentsSkillsRoot: path.join(root, 'no-skills'), userDataDir: path.join(root, 'user') };
    put(sourceHome, PATCH, sourcePatch);
    put(sourceHome, KEYS, 'version: 1\nrefs: { LAB_KEY: "sample-only", OTHER: unrelated }\nrecords: { session: foreign }\n');
    await run(options, sourceHome, destHome);
  });
}

test('active web profile alone holds first launch, imports only its data and referenced keys, never OAuth', () =>
  sample(async (options, source, dest) => {
    assert.equal(probeImportHold(options).hold, true);
    const scan = await scanImportAsync(options);
    assert.equal(scan.sourceHasData, true);
    assert.deepEqual(scan.settings.map(s => s.id), ['llm-pi-ai', 'agent-default-model', 'vision-fallback', 'ui-theme']);
    assert.deepEqual(scan.settings[0].credentialRefs, ['LAB_KEY']);
    assert.doesNotMatch(JSON.stringify(scan), /sample-only|providers|foreign/);
    const result = await runImport({ ...options, selectedSettingIds: scan.settings.map(s => s.id) });
    assert.ok(result.ok);
    assert.ok(result.settings.every(row => row.status === 'copied'));
    assert.equal(fs.existsSync(path.join(dest, 'settings.yaml')), false);
    const rows = YAML.parse(get(dest, PATCH));
    assert.deepEqual(rows.map(row => row.id), ['llm-pi-ai', 'agent-default-model', 'llm-vision-fallback', 'ui-theme']);
    assert.equal(rows[0].config.providers.lab.apiKeyEnv, 'LAB_KEY');
    assert.deepEqual(YAML.parse(get(dest, KEYS)), { version: 1, refs: { LAB_KEY: 'sample-only' } });
    assert.doesNotMatch(fs.readFileSync(result.journal, 'utf8'), /sample-only|providers|foreign/);
    assert.equal(get(source, PATCH), sourcePatch);
  }));

test('reuse the last matching config and preserve existing slot metadata, local JS and credentials', () =>
  sample(async (options, source, dest) => {
    const local = '# user patch\n- id: foreign\n  config: { adapter: !!js "keep()" }\n- id: ui-theme\n  config: { preference: auto }\n- id: ui-theme\n  disabled: false\n  config: { preference: light }\n';
    put(dest, PATCH, local);
    put(dest, KEYS, 'version: 1\nrefs: {}\nrecords: { local: stay }\n');
    put(source, 'settings.yaml', 'ui-theme: { preference: stale }\n');
    const scan = await scanImportAsync(options);
    assert.equal(scan.settings.find(s => s.id === 'ui-theme').conflict, true);
    const skipped = await runImport({ ...options, selectedSettingIds: ['ui-theme'] });
    assert.equal(skipped.settings[0].status, 'skipped');
    assert.equal(get(dest, PATCH), local);
    const result = await runImport({ ...options, selectedSettingIds: ['ui-theme', 'llm-pi-ai'], overwrite: true });
    assert.ok(result.ok);
    const text = get(dest, PATCH);
    assert.match(text, /# user patch/);
    assert.match(text, /!!js .*keep\(\)/);
    const rows = YAML.parse(text, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: String }] });
    assert.equal(rows.length, 4);
    assert.equal(rows[1].config.preference, 'auto');
    assert.deepEqual(rows[2], { id: 'ui-theme', disabled: false, config: { preference: 'dark' } });
    assert.deepEqual(YAML.parse(get(dest, KEYS)), { version: 1, refs: { LAB_KEY: 'sample-only' }, records: { local: 'stay' } });
  }));

test('legacy → active keeps the one-time backup and honours conflicts both ways', () =>
  sample(async (options, source, dest) => {
    put(source, PATCH, '[]\n');
    put(source, 'settings.yaml', 'ui-theme: { preference: dark }\nvision-fallback: { model: vision }\n');
    put(dest, PATCH, '- id: ui-theme\n  config: { preference: light }\n');
    put(dest, 'settings.yaml.imported', '# previous backup');
    const value = await runImport({ ...options, selectedSettingIds: ['ui-theme', 'vision-fallback'] });
    assert.deepEqual(value.settings.map(s => s.status), ['skipped', 'copied']);
    assert.equal(fs.existsSync(path.join(dest, 'settings.yaml')), false);
    assert.equal(get(dest, 'settings.yaml.imported'), '# previous backup');
    assert.equal(YAML.parse(get(dest, PATCH))[1].id, 'llm-vision-fallback');
    put(source, PATCH, sourcePatch);
    put(dest, 'settings.yaml', 'agent-default-model: { model: original }\n');
    assert.equal((await scanImportAsync(options)).settings.find(s => s.id === 'agent-default-model').conflict, true);
  }));

test('do not transplant slot operations, foreign components, aliases or executable configuration', () =>
  sample(async (options, source, dest) => {
    put(source, PATCH, [
      '- id: llm-pi-ai', '  insert: after', '  config: { providers: {} }',
      '- id: agent-default-model', '  name: third-party', '  config: { model: other }',
      '- id: llm-deepseek', '  config: { baseURL: !!js "example()" }',
      '- id: ui-theme', '  config: { preference: { __jsExpr: danger } }',
      '- id: other', '  config: &ref { model: other }',
      '- id: llm-vision-fallback', '  config: *ref', '',
    ].join('\n'));
    const scan = await scanImportAsync(options);
    assert.equal(scan.settings.some(row => !row.unsupported), false);
    assert.equal(probeImportHold(options).hold, false);
    const result = await runImport({ ...options, selectedSettingIds: ['llm-pi-ai', 'agent-default-model', 'llm-deepseek', 'ui-theme', 'vision-fallback'] });
    assert.ok(result.settings.every(s => ['missing', 'rejected'].includes(s.status)));
    assert.equal(fs.existsSync(path.join(dest, PATCH)), false);
  }));

test('a bad destination or credential document cannot leak content or leave partial settings', () =>
  sample(async (options, source, dest) => {
    const old = '- id: ui-theme\n  config: { preference: light }\n';
    put(dest, PATCH, old);
    put(dest, KEYS, 'version: 1\nrefs: { LAB_KEY: private-value, LAB_KEY: wrong }\n');
    const result = await runImport({ ...options, selectedSettingIds: ['llm-pi-ai'], overwrite: true });
    assert.equal(result.ok, false);
    assert.equal(get(dest, PATCH), old);
    assert.doesNotMatch(JSON.stringify(result) + fs.readFileSync(result.journal, 'utf8'), /private-value|sample-only/);
    put(dest, PATCH, 'not-a-sequence: private-value\n');
    const next = await runImport({ ...options, selectedSettingIds: ['ui-theme'], overwrite: true });
    assert.equal(next.ok, false);
    assert.equal(get(dest, PATCH), 'not-a-sequence: private-value\n');
    assert.doesNotMatch(JSON.stringify(next), /private-value/);
  }));

test('only the exact nested web patch is an import recovery target', () => {
  const valid = name => validConfigTxn({ id: 'bca5e101-e123-4512-8584-000000000000', phase: 'staging', files: [{ name, prior: null }] });
  assert.equal(valid(PATCH), true);
  for (const bad of ['../' + PATCH, 'profiles/../' + PATCH, 'profiles/web/package.json', 'profiles/cli/cordis.patch.yml', 'cordis.patch.yml']) {
    assert.equal(valid(bad), false);
  }
});
