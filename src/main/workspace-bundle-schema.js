'use strict';

const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');

const { isPathInside, resolveInsideAuthorizedBase } = require('./workspace-authority');
const { logicalRealpathSync } = require('./logical-realpath');
const { isValidPackageName } = require('../host/install-dsh-plugin-client');
const { DROPPED, OFFICIAL_TEMPLATE_BUNDLES, isDroppedPluginName } = require('./plugins');
const { isAllowedMarketplaceSpec, parseGithubSpec } = require('./marketplace-spec');
const { pluginReinstallSpec } = require('./data-import');
const {
  isSecretKey,
  isEnvPlaceholder,
  maskStringMap,
  normalizeExternalMcpEntry,
} = require('./ide-importers');

const BUNDLE_SCHEMA_VERSION = 1;
const BUNDLE_REL_PATH = path.join('.dsh', 'bundle.yaml');
const ENV_REF_GLOBAL = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const GITHUB_SKILL_SOURCE = /^github:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:#([^#]+))?$/;
const SAFE_SKILL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Extract all `${ENV_VAR}` names referenced in a string or nested object/array.
 * @param {unknown} value
 * @param {Set<string>} [into]
 * @returns {string[]}
 */
function extractEnvPlaceholders(value, into = new Set()) {
  if (typeof value === 'string') {
    let match;
    ENV_REF_GLOBAL.lastIndex = 0;
    while ((match = ENV_REF_GLOBAL.exec(value)) !== null) {
      into.add(match[1]);
    }
    return [...into];
  }
  if (Array.isArray(value)) {
    for (const item of value) extractEnvPlaceholders(item, into);
    return [...into];
  }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) extractEnvPlaceholders(v, into);
  }
  return [...into];
}

/**
 * Substitute `${ENV_VAR}` placeholders using provided envValues/env.
 * @param {string} text
 * @param {Record<string, string>} values
 * @returns {string}
 */
function substituteEnvString(text, values) {
  return String(text).replace(ENV_REF_GLOBAL, (full, name) => {
    const val = Object.prototype.hasOwnProperty.call(values, name) ? values[name] : '';
    return typeof val === 'string' && val.length > 0 ? val : full;
  });
}

/**
 * @param {string} serverId
 * @param {string} key
 */
function toPlaceholderVarName(serverId, key) {
  const cleanKey = String(key || '').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (/^[A-Z_][A-Z0-9_]*$/.test(cleanKey) && cleanKey.length >= 3 && cleanKey !== 'AUTHORIZATION') {
    return cleanKey;
  }
  const prefix = String(serverId || 'MCP').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'MCP';
  const suffix = cleanKey === 'AUTHORIZATION' ? 'TOKEN' : (cleanKey || 'SECRET');
  const combined = `${prefix}_${suffix}`;
  return /^[A-Z_]/.test(combined) ? combined : `MCP_${combined}`;
}

/**
 * @param {string} serverId
 * @param {unknown} env
 */
function sanitizeEnvMap(serverId, env) {
  if (!env || typeof env !== 'object' || Array.isArray(env)) return undefined;
  /** @type {Record<string, string>} */
  const safeEnv = {};
  for (const [k, v] of Object.entries(env)) {
    const val = String(v ?? '');
    safeEnv[k] = (!val || isEnvPlaceholder(val)) ? val : `\${${toPlaceholderVarName(serverId, k)}}`;
  }
  return Object.keys(safeEnv).length ? safeEnv : undefined;
}

/**
 * @param {string} serverId
 * @param {unknown} headers
 */
function sanitizeHeadersMap(serverId, headers) {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return undefined;
  /** @type {Record<string, string>} */
  const safeHeaders = {};
  for (const [k, v] of Object.entries(headers)) {
    const val = String(v ?? '');
    if (!val || isEnvPlaceholder(val) || extractEnvPlaceholders(val).length > 0) {
      safeHeaders[k] = val;
    } else if (/^bearer\s+/i.test(val)) {
      safeHeaders[k] = `Bearer \${${toPlaceholderVarName(serverId, k)}}`;
    } else if (isSecretKey(k)) {
      safeHeaders[k] = `\${${toPlaceholderVarName(serverId, k)}}`;
    } else {
      safeHeaders[k] = val;
    }
  }
  return Object.keys(safeHeaders).length ? safeHeaders : undefined;
}

/**
 * Sanitize an MCP server record for secret-free `.dsh/bundle.yaml` export.
 * @param {Record<string, any>} record
 * @returns {Record<string, any>}
 */
function sanitizeMcpServerForBundle(record) {
  const id = String(record.id || '').trim();
  const transport = record.transport || (record.url ? 'streamable-http' : 'stdio');
  /** @type {Record<string, any>} */
  const out = { id, name: record.serverName || record.name || id, transport };
  if (transport === 'stdio') {
    out.command = String(record.command || '').trim();
    if (Array.isArray(record.args) && record.args.length) out.args = record.args.map((a) => String(a));
    if (typeof record.cwd === 'string' && record.cwd.trim()) out.cwd = record.cwd.trim();
    const env = sanitizeEnvMap(id, record.env);
    if (env) out.env = env;
    return out;
  }
  out.url = String(record.url || '').trim();
  const headers = sanitizeHeadersMap(id, record.headers);
  if (headers) out.headers = headers;
  return out;
}

/** @param {unknown} raw */
function parsePluginNameAndSpec(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('github:')) {
      const parsed = parseGithubSpec(trimmed);
      return { name: parsed ? parsed.repo : trimmed, spec: trimmed };
    }
    const atIdx = trimmed.lastIndexOf('@');
    return atIdx > 0
      ? { name: trimmed.slice(0, atIdx).trim(), spec: trimmed.slice(atIdx + 1).trim() }
      : { name: trimmed, spec: '' };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { name: '', spec: '' };
  }
  const obj = /** @type {Record<string, any>} */ (raw);
  let name = typeof obj.name === 'string' ? obj.name.trim() : '';
  const spec = typeof obj.spec === 'string' ? obj.spec.trim() : '';
  if (!name && spec.startsWith('github:')) {
    const parsed = parseGithubSpec(spec);
    if (parsed) name = parsed.repo;
  }
  return { name, spec };
}

/**
 * @param {string} name
 * @param {string} reinstallSpec
 */
function passesMarketplaceAllowList(name, reinstallSpec) {
  if (reinstallSpec.startsWith('github:')) {
    const parsed = parseGithubSpec(reinstallSpec);
    return Boolean(parsed && isAllowedMarketplaceSpec(reinstallSpec, {
      homepage: `https://github.com/${parsed.owner}/${parsed.repo}`,
    }));
  }
  return isValidPackageName(name) && isAllowedMarketplaceSpec(name, { npm: name });
}

/**
 * Validate a bundle plugin entry through BOTH `isAllowedMarketplaceSpec` and `pluginReinstallSpec`.
 * @param {unknown} raw
 */
function validateBundlePluginSpec(raw) {
  const { name, spec } = parsePluginNameAndSpec(raw);
  if (!name || !spec) {
    return { valid: false, name, spec, reinstallSpec: null, error: 'missing-name-or-spec' };
  }
  if (DROPPED.includes(name) || isDroppedPluginName(name)) {
    return { valid: false, name, spec, reinstallSpec: null, error: 'dropped-plugin' };
  }
  if (OFFICIAL_TEMPLATE_BUNDLES.has(name)) {
    return { valid: false, name, spec, reinstallSpec: null, error: 'official-template-bundle' };
  }
  const normalizedSpec = (!spec.startsWith('github:') && spec.startsWith(`${name}@`))
    ? spec.slice(name.length + 1)
    : spec;
  const reinstallSpec = pluginReinstallSpec(name, normalizedSpec);
  if (!reinstallSpec) {
    return { valid: false, name, spec, reinstallSpec: null, error: 'unsupported-plugin-spec' };
  }
  if (!passesMarketplaceAllowList(name, reinstallSpec)) {
    return { valid: false, name, spec, reinstallSpec: null, error: 'disallowed-marketplace-spec' };
  }
  return { valid: true, name, spec: normalizedSpec, reinstallSpec };
}

/**
 * @param {string} id
 * @param {string} name
 * @param {string} source
 */
function validateGithubSkillSource(id, name, source) {
  const match = GITHUB_SKILL_SOURCE.exec(source);
  if (!match) {
    return { valid: false, id, name, source, sourceType: 'invalid', error: 'invalid-github-skill-source' };
  }
  const subpath = (match[3] || '').replace(/^\/+/, '');
  if (subpath.includes('..') || subpath.includes('\\')) {
    return { valid: false, id, name, source, sourceType: 'invalid', error: 'unsafe-github-skill-path' };
  }
  return { valid: true, id, name, source, sourceType: 'github', github: { owner: match[1], repo: match[2], subpath } };
}

/**
 * Check whether an error is a filesystem ENOENT.
 * @param {unknown} error
 * @returns {boolean}
 */
function isEnoentError(error) {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT');
}

/**
 * Validate `.dsh` and `.dsh/bundle.yaml` under `projectRoot`, enforcing
 * canonical containment via `resolveInsideAuthorizedBase` and rejecting
 * symlinks, dangling links, non-directory `.dsh`, non-file `bundle.yaml`, and
 * non-ENOENT inspection errors fail-closed.
 * @param {string} projectRoot
 * @returns {{
 *   safe: boolean,
 *   exists: boolean,
 *   error: string | null,
 *   bundlePath: string,
 *   canonicalBundlePath: string,
 * }}
 */
function validateWorkspaceBundlePath(projectRoot) {
  if (typeof projectRoot !== 'string' || !projectRoot.trim()) {
    const fallbackPath = path.join(path.resolve(''), BUNDLE_REL_PATH);
    return { safe: false, exists: false, error: 'unsafe-bundle-path', bundlePath: fallbackPath, canonicalBundlePath: fallbackPath };
  }
  const root = path.resolve(projectRoot);
  const bundlePath = path.join(root, BUNDLE_REL_PATH);
  if (!isPathInside(root, bundlePath)) {
    return { safe: false, exists: false, error: 'unsafe-bundle-path', bundlePath, canonicalBundlePath: bundlePath };
  }

  try {
    fs.lstatSync(root);
  } catch (error) {
    if (isEnoentError(error)) {
      return { safe: true, exists: false, error: null, bundlePath, canonicalBundlePath: bundlePath };
    }
    return { safe: false, exists: false, error: 'unsafe-bundle-path', bundlePath, canonicalBundlePath: bundlePath };
  }

  let canonicalRoot;
  try {
    if (!fs.statSync(root).isDirectory()) {
      return { safe: false, exists: false, error: 'unsafe-bundle-path', bundlePath, canonicalBundlePath: bundlePath };
    }
    canonicalRoot = logicalRealpathSync(root);
  } catch {
    return { safe: false, exists: false, error: 'unsafe-bundle-path', bundlePath, canonicalBundlePath: bundlePath };
  }

  const dshDir = path.join(canonicalRoot, '.dsh');
  const canonicalBundlePath = path.join(canonicalRoot, BUNDLE_REL_PATH);

  let dshStat;
  try {
    dshStat = fs.lstatSync(dshDir);
  } catch (error) {
    if (isEnoentError(error)) {
      const authorizedMissing = resolveInsideAuthorizedBase(canonicalRoot, BUNDLE_REL_PATH);
      if (!authorizedMissing) {
        return { safe: false, exists: false, error: 'unsafe-bundle-path', bundlePath, canonicalBundlePath };
      }
      return { safe: true, exists: false, error: null, bundlePath, canonicalBundlePath: authorizedMissing };
    }
    return { safe: false, exists: false, error: 'unsafe-bundle-path', bundlePath, canonicalBundlePath };
  }
  if (dshStat.isSymbolicLink() || !dshStat.isDirectory() || !resolveInsideAuthorizedBase(canonicalRoot, '.dsh')) {
    return { safe: false, exists: false, error: 'unsafe-bundle-path', bundlePath, canonicalBundlePath };
  }

  let fileStat;
  try {
    fileStat = fs.lstatSync(canonicalBundlePath);
  } catch (error) {
    if (isEnoentError(error)) {
      const authorizedMissingFile = resolveInsideAuthorizedBase(canonicalRoot, BUNDLE_REL_PATH);
      if (!authorizedMissingFile) {
        return { safe: false, exists: false, error: 'unsafe-bundle-path', bundlePath, canonicalBundlePath };
      }
      return { safe: true, exists: false, error: null, bundlePath, canonicalBundlePath: authorizedMissingFile };
    }
    return { safe: false, exists: false, error: 'unsafe-bundle-path', bundlePath, canonicalBundlePath };
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    return { safe: false, exists: false, error: 'unsafe-bundle-path', bundlePath, canonicalBundlePath };
  }
  const authorizedFile = resolveInsideAuthorizedBase(canonicalRoot, BUNDLE_REL_PATH);
  if (!authorizedFile) {
    return { safe: false, exists: false, error: 'unsafe-bundle-path', bundlePath, canonicalBundlePath };
  }
  return { safe: true, exists: true, error: null, bundlePath, canonicalBundlePath: authorizedFile };
}

/**
 * Validate that a project-relative skill directory stays canonically inside
 * `projectRoot` and that neither the skill directory nor any existing
 * intermediate segment under `projectRoot` is a symlink.
 * @param {string} projectRoot
 * @param {string} source
 * @returns {{ valid: true, resolvedPath: string } | { valid: false, error: 'unsafe-project-skill-path' | 'skill-path-outside-project' }}
 */
function validateProjectSkillPath(projectRoot, source) {
  if (typeof projectRoot !== 'string' || !projectRoot.trim()) {
    return { valid: false, error: 'unsafe-project-skill-path' };
  }
  if (path.isAbsolute(source) || /(^|[\\/])\.\.([\\/]|$)/.test(source)) {
    return { valid: false, error: 'unsafe-project-skill-path' };
  }
  let canonicalRoot;
  try {
    const resolvedRoot = path.resolve(projectRoot);
    if (!fs.statSync(resolvedRoot).isDirectory()) {
      return { valid: false, error: 'unsafe-project-skill-path' };
    }
    canonicalRoot = logicalRealpathSync(resolvedRoot);
  } catch {
    return { valid: false, error: 'unsafe-project-skill-path' };
  }

  const resolved = path.resolve(canonicalRoot, source);
  if (!isPathInside(canonicalRoot, resolved)) {
    return { valid: false, error: 'skill-path-outside-project' };
  }

  const authorized = resolveInsideAuthorizedBase(canonicalRoot, source);
  if (!authorized) {
    return { valid: false, error: 'skill-path-outside-project' };
  }

  const rel = path.relative(canonicalRoot, authorized);
  if (rel) {
    let cursor = canonicalRoot;
    for (const segment of rel.split(path.sep).filter(Boolean)) {
      cursor = path.join(cursor, segment);
      let stat;
      try {
        stat = fs.lstatSync(cursor);
      } catch (error) {
        if (isEnoentError(error)) break;
        return { valid: false, error: 'unsafe-project-skill-path' };
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return { valid: false, error: 'unsafe-project-skill-path' };
      }
    }
  }

  return { valid: true, resolvedPath: authorized };
}

/**
 * Validate a bundle skill entry (project-relative path or github:owner/repo#path).
 * @param {unknown} raw
 * @param {string} projectRoot
 */
function validateBundleSkill(raw, projectRoot) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, id: '', name: '', source: '', sourceType: 'invalid', error: 'invalid-skill-entry' };
  }
  const obj = /** @type {Record<string, any>} */ (raw);
  const source = typeof obj.source === 'string' ? obj.source.trim() : (typeof obj.path === 'string' ? obj.path.trim() : '');
  const id = typeof obj.id === 'string' && obj.id.trim()
    ? obj.id.trim()
    : (source ? path.basename(source.replace(/#.*$/, '').replace(/\/+$/, '')) : '');
  const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : id;

  if (!id || !SAFE_SKILL_ID.test(id)) {
    return { valid: false, id, name, source, sourceType: 'invalid', error: 'invalid-skill-id' };
  }
  if (!source) {
    return { valid: false, id, name, source, sourceType: 'invalid', error: 'missing-skill-source' };
  }
  if (source.startsWith('github:')) {
    return validateGithubSkillSource(id, name, source);
  }
  const checked = validateProjectSkillPath(projectRoot, source);
  if (!checked.valid) {
    return { valid: false, id, name, source, sourceType: 'invalid', error: checked.error };
  }
  return { valid: true, id, name, source, sourceType: 'project', resolvedPath: checked.resolvedPath };
}

/** @param {Record<string, any>} item */
function parseBundleMcpEntry(item) {
  const id = typeof item.id === 'string' ? item.id.trim() : '';
  const record = normalizeExternalMcpEntry(id, item);
  if (!record) {
    return {
      valid: false,
      id: id || 'unknown',
      name: item.name || id || 'unknown',
      transport: item.transport || 'stdio',
      endpoint: '',
      record: null,
      envVars: [],
      maskedEnv: {},
      maskedHeaders: {},
      error: 'invalid-mcp-server',
    };
  }
  const envVars = extractEnvPlaceholders({ args: record.args, env: record.env, url: record.url, headers: record.headers });
  const envMask = maskStringMap(record.env, { maskAllNonPlaceholder: true });
  const headerMask = maskStringMap(record.headers, { maskAllNonPlaceholder: true });
  const endpoint = record.url
    ? String(record.url)
    : [record.command, ...(Array.isArray(record.args) ? record.args : [])].filter(Boolean).join(' ');
  return {
    valid: true,
    id: record.id,
    name: record.serverName || record.id,
    transport: record.transport,
    endpoint,
    record,
    envVars,
    maskedEnv: envMask.masked,
    maskedHeaders: headerMask.masked,
    hasLiteralSecrets: envMask.secretKeys.length > 0 || headerMask.secretKeys.length > 0,
  };
}

/**
 * Parse and validate a `.dsh/bundle.yaml` text document.
 * @param {string} yamlText
 * @param {string} projectRoot
 */
function parseBundleYaml(yamlText, projectRoot) {
  let doc;
  try {
    doc = YAML.parse(String(yamlText || ''));
  } catch (error) {
    return {
      ok: false,
      error: `invalid-yaml: ${error instanceof Error ? error.message : String(error)}`,
      version: null,
      name: '',
      plugins: [],
      skills: [],
      mcpServers: [],
    };
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { ok: false, error: 'empty-or-invalid-bundle', version: null, name: '', plugins: [], skills: [], mcpServers: [] };
  }
  const version = Number(doc.version);
  if (version !== BUNDLE_SCHEMA_VERSION) {
    return { ok: false, error: `unsupported-bundle-version: ${doc.version}`, version: doc.version ?? null, name: '', plugins: [], skills: [], mcpServers: [] };
  }
  const plugins = (Array.isArray(doc.plugins) ? doc.plugins : []).map((/** @type {unknown} */ entry) => validateBundlePluginSpec(entry));
  const skills = (Array.isArray(doc.skills) ? doc.skills : []).map((/** @type {unknown} */ entry) => validateBundleSkill(entry, projectRoot));
  const mcpServers = (Array.isArray(doc.mcpServers) ? doc.mcpServers : [])
    .filter((/** @type {unknown} */ item) => Boolean(item && typeof item === 'object' && !Array.isArray(item)))
    .map(parseBundleMcpEntry);

  return {
    ok: true,
    version,
    name: typeof doc.name === 'string' ? doc.name.trim() : '',
    plugins,
    skills,
    mcpServers,
  };
}

module.exports = {
  BUNDLE_SCHEMA_VERSION,
  BUNDLE_REL_PATH,
  SAFE_SKILL_ID,
  isEnoentError,
  validateWorkspaceBundlePath,
  extractEnvPlaceholders,
  substituteEnvString,
  sanitizeMcpServerForBundle,
  validateBundlePluginSpec,
  validateBundleSkill,
  parseBundleYaml,
};
