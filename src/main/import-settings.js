'use strict';

const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');
const { ensureVersionedCredentialsLayout } = require('../shared/dsh-settings-yaml');
const { WEB_PATCH, inspectPrivateImportFile } = require('./import-config-transaction');

const LEGACY = 'settings.yaml';
const CREDENTIALS = '.credentials.yaml';
const AGENTS = 'AGENTS.md';
const REF_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Stable import IDs also identify sections of the legacy document. The Web
// profile instead addresses the corresponding loader entry and plugin name.
const sections = new Map([
  ['llm-deepseek', 'llm-deepseek-api-key'],
  ['llm-pi-ai', 'llm-pi-ai'],
  ['agent-default-model', 'agent-default-model'],
  ['vision-fallback', 'llm-vision-fallback'],
  ['ui-theme', 'client-ui-theme'],
]);

/** @param {string} file */
function readTextFile(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return null;
    throw error;
  }
}

/** @typedef {import('yaml').Document<any, true>} Doc */
/** @typedef {{ legacy:string|null, patch:string|null, agents:boolean }} Input */
/** @param {string} home @returns {Input} */
function readSettings(home) {
  return {
    legacy: readTextFile(path.join(home, LEGACY)),
    patch: readTextFile(path.join(home, WEB_PATCH)),
    agents: fs.existsSync(path.join(home, AGENTS)),
  };
}

/** @param {string} home @param {(file:string)=>Promise<string|null>} read @param {(file:string)=>Promise<boolean>} exists
 * @returns {Promise<Input>}
 */
async function readSettingsAsync(home, read, exists) {
  const [legacy, patch, agents] = await Promise.all([
    read(path.join(home, LEGACY)), read(path.join(home, WEB_PATCH)), exists(path.join(home, AGENTS)),
  ]);
  return { legacy, patch, agents };
}

/** Keep local tagged expressions intact in unrelated entries, never evaluate them.
 * @param {string|null} text @param {boolean} sequence @returns {Doc}
 */
function documentOf(text, sequence) {
  const doc = /** @type {Doc} */ (YAML.parseDocument(text || '', {
    uniqueKeys: true, prettyErrors: false,
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (/** @type {string} */ value) => value }],
  }));
  if (doc.contents === null) doc.contents = doc.createNode(sequence ? [] : {});
  if (doc.errors.length || doc.warnings.length || !(sequence ? YAML.isSeq(doc.contents) : YAML.isMap(doc.contents))) {
    throw new Error('invalid-settings-yaml');
  }
  return doc;
}

/** @param {Doc} doc @param {string|null} original */
function serialize(doc, original) {
  doc.contents.flow = false;
  const text = doc.toString({ lineWidth: 0 });
  documentOf(text, YAML.isSeq(doc.contents));
  return original?.includes('\r\n') ? text.replace(/\r?\n/g, '\r\n') : text;
}

/** Only move self-contained data. Aliases, injected plugins and JS do not
 * acquire execution privileges via a model or theme checkbox.
 * @param {unknown} value
 * @returns {value is import('yaml').YAMLMap}
 */
function plainConfig(value) {
  if (!YAML.isMap(value)) return false;
  let valid = true;
  YAML.visit(value, (_key, node) => {
    if (YAML.isAlias(node) || (YAML.isNode(node) && (node.tag || node.anchor))
      || (YAML.isMap(node) && node.has('__jsExpr'))) {
      valid = false;
      return YAML.visit.BREAK;
    }
    return undefined;
  });
  return valid;
}

/** @param {string} id @param {import('yaml').YAMLMap} config */
function credentialRefs(id, config) {
  const refs = new Set();
  /** @param {unknown} value */
  function add(value) {
    if (typeof value === 'string' && REF_NAME.test(value)) refs.add(value);
  }
  if (id === 'llm-deepseek') {
    add(config.get('apiKeyEnv') || 'DEEPSEEK_API_KEY');
  } else if (id === 'llm-pi-ai') {
    const providers = config.get('providers');
    if (YAML.isMap(providers)) {
      for (const { value } of providers.items) if (YAML.isMap(value)) add(value.get('apiKeyEnv'));
    }
  }
  return [...refs];
}

/** @param {string} id */
function entryId(id) { return id === 'vision-fallback' ? 'llm-vision-fallback' : id; }

/** @param {Input} input */
function parseSettings(input) {
  const legacy = documentOf(input.legacy, false);
  const patch = documentOf(input.patch, true);
  /** The loader's editor writes to the last matching non-insertion slot.
   * @param {string} id @param {boolean} [requireConfig]
   */
  function locate(id, requireConfig = false) {
    const name = '@deepseek-ai/dsh-' + sections.get(id);
    return /** @type {number} */ (patch.contents.items.findLastIndex((/** @type {unknown} */ row) =>
      YAML.isMap(row) && row.get('id') === entryId(id) && !row.has('insert')
      && (!row.has('name') || row.get('name') === name) && (!requireConfig || row.has('config'))));
  }
  /** @param {string} id */
  function find(id) {
    const index = locate(id, true);
    if (index >= 0) return { value: patch.getIn([index, 'config'], true), active: true };
    if (legacy.has(id)) return { value: legacy.get(id, true), active: false };
    return null;
  }
  return { patch, legacy, locate, find };
}

/** @typedef {{ id:string, conflict:boolean, credentialRefs:string[], active?:boolean, unsupported?:boolean }} Candidate */
/** @param {Input} source @param {Input} dest @returns {Candidate[]} */
function settingsCandidates(source, dest) {
  /** @type {Candidate[]} */
  const rows = [];
  try {
    const from = parseSettings(source);
    const to = parseSettings(dest);
    for (const id of sections.keys()) {
      const entry = from.find(id);
      if (!entry) continue;
      const config = plainConfig(entry.value) ? entry.value : null;
      rows.push({
        id, conflict: Boolean(to.find(id)), active: entry.active,
        credentialRefs: config ? credentialRefs(id, config) : [],
        ...(!config && { unsupported: true }),
      });
    }
  } catch {
    // A malformed settings file must not hide independently readable sessions.
    rows.push({ id: 'invalid-settings', conflict: false, unsupported: true, credentialRefs: [] });
  }
  if (source.agents) rows.push({ id: 'agents-md', conflict: dest.agents, credentialRefs: [] });
  return rows;
}

/** @param {string|null} raw */
function credentialDocument(raw) {
  try {
    const text = raw?.trim() ? ensureVersionedCredentialsLayout(raw).text : 'version: 1\n';
    const doc = documentOf(text, false);
    const refs = doc.get('refs');
    if (refs == null) doc.set('refs', doc.createNode({}));
    else if (!YAML.isMap(refs)) throw new Error();
    return doc;
  } catch {
    throw new Error('invalid-credentials-yaml');
  }
}

/** @typedef {{id:string,status:string,error?:string}} Item */
/** @typedef {{scan:{sourceHome:string,destHome:string},selectedIds:string[],overwrite:boolean,changes:Map<string,string>}} Selection */
/** @param {Selection} options @param {Set<string>} wanted */
function importRefs({ scan, overwrite, changes }, wanted) {
  /** @type {{ref:string,status:string}[]} */
  const results = [];
  if (!wanted.size) return results;
  const file = path.join(scan.destHome, CREDENTIALS);
  inspectPrivateImportFile(file);
  const source = credentialDocument(readTextFile(path.join(scan.sourceHome, CREDENTIALS)));
  const original = readTextFile(file);
  const dest = credentialDocument(original);
  for (const ref of wanted) {
    const key = ['refs', ref];
    const value = source.getIn(key, true);
    let status;
    if (!source.hasIn(key)) status = 'missing';
    else if (!YAML.isScalar(value) || value.tag || value.anchor || typeof value.value !== 'string' || !value.value) status = 'unsupported';
    else if (dest.hasIn(key) && !overwrite) status = 'skipped';
    else {
      // Create just the value: source comments, records and unrelated refs stay behind.
      dest.setIn(key, value.value);
      status = 'copied';
    }
    results.push({ ref, status });
  }
  if (results.some(row => row.status === 'copied')) {
    const refs = dest.get('refs');
    if (YAML.isMap(refs)) refs.flow = false;
    changes.set(file, serialize(dest, original));
  }
  return results;
}

/** @param {Selection} options @returns {Item} */
function importInstructions({ scan, overwrite, changes }) {
  const file = path.join(scan.destHome, AGENTS);
  const source = path.join(scan.sourceHome, AGENTS);
  let status;
  if (!fs.existsSync(source)) status = 'missing';
  else if (!overwrite && fs.existsSync(file)) status = 'skipped';
  else {
    inspectPrivateImportFile(file);
    changes.set(file, fs.readFileSync(source, 'utf8'));
    status = 'copied';
  }
  return { id: 'agents-md', status };
}

/** Only stage selected data. Do not resurrect settings.yaml on a migrated
 * installation: DSH renames it over the user's previous .imported backup.
 * @param {Selection} options
 */
function importSettings(options) {
  const { scan, selectedIds, overwrite, changes } = options;
  /** @type {Item[]} */
  const settings = [];
  const refs = new Set();
  if (selectedIds.includes('agents-md')) settings.push(importInstructions(options));
  const ids = selectedIds.filter(id => id !== 'agents-md');
  if (!ids.length) return { settings, credentials: [] };
  const patchFile = path.join(scan.destHome, WEB_PATCH);
  const legacyFile = path.join(scan.destHome, LEGACY);
  inspectPrivateImportFile(patchFile);
  inspectPrivateImportFile(legacyFile);
  const source = parseSettings(readSettings(scan.sourceHome));
  const before = readSettings(scan.destHome);
  const target = parseSettings(before);
  const migrated = before.patch !== null || fs.existsSync(legacyFile + '.imported');
  let patchChanged = false;
  let legacyChanged = false;
  for (const id of ids) {
    if (!sections.has(id)) {
      settings.push({ id, status: 'rejected', error: 'not-whitelisted' });
      continue;
    }
    const entry = source.find(id);
    if (!entry) {
      settings.push({ id, status: 'missing' });
    } else if (!plainConfig(entry.value)) {
      settings.push({ id, status: 'rejected', error: 'unsupported-setting' });
    } else if (!overwrite && target.find(id)) {
      settings.push({ id, status: 'skipped' });
    } else {
      const usePatch = migrated || entry.active;
      if (usePatch) {
        const index = target.locate(id);
        if (index < 0) target.patch.add(target.patch.createNode({ id: entryId(id), config: entry.value }));
        else target.patch.setIn([index, 'config'], entry.value);
        patchChanged = true;
      }
      // A pending legacy import runs after profile loading. Only an explicit
      // overwrite may change a pending section that would shadow the new value.
      if (!usePatch || target.legacy.has(id)) {
        target.legacy.set(id, entry.value);
        legacyChanged = true;
      }
      for (const ref of credentialRefs(id, entry.value)) refs.add(ref);
      settings.push({ id, status: 'copied' });
    }
  }
  if (patchChanged) changes.set(patchFile, serialize(target.patch, before.patch));
  if (legacyChanged) changes.set(legacyFile, serialize(target.legacy, before.legacy));
  return { settings, credentials: importRefs(options, refs) };
}

module.exports = { readTextFile, readSettings, readSettingsAsync, settingsCandidates, importSettings };
