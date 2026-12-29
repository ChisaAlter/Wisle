'use strict';

const { isMap, isScalar, parseDocument } = require('yaml');

/**
 * Parse YAML document strictly with `uniqueKeys: true`.
 * Redacts value quotes in error messages when `redact` is true (for `.credentials.yaml`).
 * @param {string} text
 * @param {string} label
 * @param {{ redact?: boolean }} [options]
 * @returns {import('yaml').Document<any, true>}
 */
function parseYamlStrict(text, label, options = {}) {
  const doc = /** @type {import('yaml').Document<any, true>} */ (parseDocument(text, { uniqueKeys: true }));
  if (doc.errors.length > 0) {
    const detail = options.redact
      ? doc.errors.map((e) => e.code || 'YAML_PARSE_ERROR').join(', ')
      : doc.errors[0].message;
    throw Object.assign(new Error(`${label} 格式有误，请检查后重试。`), { detail });
  }
  return doc;
}

/**
 * Serialize YAML AST and validate the resulting text has no parse errors or duplicate keys.
 * @param {import('yaml').Document} doc
 * @param {string} label
 * @param {{ redact?: boolean, eol?: string }} [options]
 * @returns {string}
 */
function serializeAndVerifyYaml(doc, label, options = {}) {
  const eol = options.eol || '\n';
  let out = doc.toString();
  if (eol === '\r\n') {
    out = out.replace(/\r?\n/g, '\r\n');
  }
  if (out && !out.endsWith(eol)) {
    out += eol;
  }
  parseYamlStrict(out, label, { redact: options.redact });
  return out;
}

/** @param {string} raw */
function hasYamlDirectives(raw) {
  return /^(?:(?:---|\.\.\.)(?=\s|$)|%(?:YAML|TAG)\b)/m.test(raw);
}

/** @param {import('yaml').YAMLMap} map */
function isFlatScalarMap(map) {
  return map.items.every((pair) => isScalar(pair.key) && isScalar(pair.value));
}

/**
 * Migrate an unversioned `.credentials.yaml` to the `version: 1` layout
 * required by `@deepseek-ai/dsh-credentials-local` >= 0.2.3 without losing any
 * existing entries, comments, or values.
 * @param {string} raw
 * @returns {{ text: string, migrated: boolean }}
 */
function ensureVersionedCredentialsLayout(raw) {
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const doc = parseYamlStrict(raw, '.credentials.yaml', { redact: true });
  const root = doc.contents;
  if (root === null || (isMap(root) && root.items.length === 0)) {
    const suffix = raw.endsWith('\n') || raw === '' ? '' : eol;
    const out = `${raw}${suffix}version: 1${eol}refs:${eol}`;
    parseYamlStrict(out, '.credentials.yaml', { redact: true });
    return { text: out, migrated: true };
  }
  if (!isMap(root)) {
    throw new Error('.credentials.yaml 格式无效：顶层必须是映射结构');
  }
  if (root.has('version')) {
    if (root.get('version') !== 1) {
      throw Object.assign(new Error('.credentials.yaml 版本不受支持，请检查文件。'), { detail: String(JSON.stringify(root.get('version'))) });
    }
    return { text: raw, migrated: false };
  }
  if (root.has('refs') || root.has('records')) {
    if (!hasYamlDirectives(raw)) {
      const candidate = `version: 1${eol}${raw}`;
      parseYamlStrict(candidate, '.credentials.yaml', { redact: true });
      return { text: candidate, migrated: true };
    }
    root.items.unshift(doc.createPair('version', 1));
    return { text: serializeAndVerifyYaml(doc, '.credentials.yaml', { redact: true, eol }), migrated: true };
  }
  if (!hasYamlDirectives(raw) && !root.flow && isFlatScalarMap(root)) {
    const trimmed = raw.replace(/\r?\n$/, '');
    const indented = trimmed.split(/\r?\n/).map((line) => (line.length === 0 ? line : `  ${line}`)).join(eol);
    const candidate = `version: 1${eol}refs:${eol}${indented}${eol}`;
    parseYamlStrict(candidate, '.credentials.yaml', { redact: true });
    return { text: candidate, migrated: true };
  }
  root.flow = false;
  const wrapped = /** @type {import('yaml').Document<any, true>} */ (parseDocument('version: 1\nrefs: {}\n', { uniqueKeys: true }));
  wrapped.set('refs', root);
  return { text: serializeAndVerifyYaml(wrapped, '.credentials.yaml', { redact: true, eol }), migrated: true };
}

module.exports = { parseYamlStrict, serializeAndVerifyYaml, ensureVersionedCredentialsLayout };
