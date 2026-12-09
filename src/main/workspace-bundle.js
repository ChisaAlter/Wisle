'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const YAML = require('yaml');

const { getDesktopDshHome, tryGetDesktopDshHome } = require('../shared/dsh-home');
const { atomicWriteFileSync } = require('../shared/fs-safe');
const { isPathInside } = require('./workspace-authority');
const { isValidGithubSpec } = require('../host/install-dsh-plugin-client');
const { DROPPED, OFFICIAL_TEMPLATE_BUNDLES, isDroppedPluginName } = require('./plugins');
const { githubIdentity } = require('./marketplace-spec');
const {
  readMcpServers,
  dumpMcpServersYaml,
  writeFileAtomicPrivate,
  inspectPrivateImportFile,
} = require('./data-import');
const {
  BUNDLE_SCHEMA_VERSION,
  BUNDLE_REL_PATH,
  SAFE_SKILL_ID,
  extractEnvPlaceholders,
  substituteEnvString,
  sanitizeMcpServerForBundle,
  validateBundlePluginSpec,
  validateBundleSkill,
  parseBundleYaml,
} = require('./workspace-bundle-schema');

const SKILL_DOC = 'SKILL.md';
const MCP_FILE = 'mcp-servers.yaml';

/** @param {string | undefined} explicit */
function resolveDshHome(explicit) {
  if (typeof explicit === 'string' && explicit.trim()) {
    return path.resolve(explicit.trim());
  }
  return tryGetDesktopDshHome() || getDesktopDshHome();
}

/**
 * @param {string} dshHome
 * @param {string} projectRoot
 * @param {string} skillId
 */
function isSkillInstalled(dshHome, projectRoot, skillId) {
  if (!skillId || !SAFE_SKILL_ID.test(skillId)) return false;
  return fs.existsSync(path.join(dshHome, 'skills', skillId, SKILL_DOC))
    || fs.existsSync(path.join(projectRoot, '.dsh', 'skills', skillId, SKILL_DOC));
}

/**
 * @param {Record<string, any>} pluginEntry
 * @param {Array<Record<string, any>>} installedPlugins
 */
function isPluginInstalled(pluginEntry, installedPlugins) {
  const targetGh = pluginEntry.reinstallSpec?.startsWith('github:')
    ? githubIdentity(pluginEntry.reinstallSpec)
    : '';
  for (const inst of installedPlugins) {
    if (inst.name && inst.name === pluginEntry.name) return true;
    if (targetGh && inst.spec && githubIdentity(inst.spec) === targetGh) return true;
  }
  return false;
}

/** @param {Record<string, any>} options */
function inspectWorkspaceBundle({
  projectRoot,
  dshHome: explicitDshHome,
  installedPlugins = [],
  env = process.env,
}) {
  const root = path.resolve(String(projectRoot || ''));
  const dshHome = resolveDshHome(explicitDshHome);
  const bundlePath = path.join(root, BUNDLE_REL_PATH);
  const projectName = path.basename(root);

  if (!fs.existsSync(bundlePath)) {
    return {
      ok: true,
      exists: false,
      projectRoot: root,
      projectName,
      bundlePath,
      bundleRelPath: '.dsh/bundle.yaml',
      version: BUNDLE_SCHEMA_VERSION,
      name: '',
      plugins: [],
      skills: [],
      mcpServers: [],
      requiredEnvVars: [],
      summary: { total: 0, installed: 0, missing: 0 },
      rawYaml: '',
    };
  }

  const rawYaml = fs.readFileSync(bundlePath, 'utf8');
  const parsed = parseBundleYaml(rawYaml, root);
  if (!parsed.ok) {
    return {
      ok: false,
      exists: true,
      error: parsed.error,
      projectRoot: root,
      projectName,
      bundlePath,
      bundleRelPath: '.dsh/bundle.yaml',
      version: parsed.version,
      name: '',
      plugins: [],
      skills: [],
      mcpServers: [],
      requiredEnvVars: [],
      summary: { total: 0, installed: 0, missing: 0 },
      rawYaml,
    };
  }

  const installedMcpIds = new Set(readMcpServers(dshHome).map((/** @type {any} */ s) => String(s.id)));
  const plugins = parsed.plugins.map((/** @type {any} */ p) => ({
    name: p.name,
    spec: p.spec,
    reinstallSpec: p.reinstallSpec,
    valid: p.valid,
    error: p.error || null,
    status: p.valid && isPluginInstalled(p, installedPlugins) ? 'installed' : 'missing',
  }));
  const skills = parsed.skills.map((/** @type {any} */ s) => ({
    id: s.id,
    name: s.name,
    source: s.source,
    sourceType: s.sourceType,
    valid: s.valid,
    error: s.error || null,
    status: s.valid && isSkillInstalled(dshHome, root, s.id) ? 'installed' : 'missing',
  }));

  /** @type {Map<string, Set<string>>} */
  const envVarUsers = new Map();
  const mcpServers = parsed.mcpServers.map((/** @type {any} */ m) => {
    for (const v of m.envVars) {
      let set = envVarUsers.get(v);
      if (!set) {
        set = new Set();
        envVarUsers.set(v, set);
      }
      set.add(m.id);
    }
    return {
      id: m.id,
      name: m.name,
      transport: m.transport,
      endpoint: m.endpoint,
      valid: m.valid,
      error: m.error || null,
      status: m.valid && installedMcpIds.has(m.id) ? 'installed' : 'missing',
      envVars: m.envVars,
      maskedEnv: m.maskedEnv,
      maskedHeaders: m.maskedHeaders,
    };
  });

  const requiredEnvVars = [...envVarUsers.entries()].map(([varName, users]) => ({
    name: varName,
    isSet: Boolean(env && typeof env[varName] === 'string' && env[varName].trim().length > 0),
    usedBy: [...users],
  }));

  const allItems = [...plugins, ...skills, ...mcpServers];
  return {
    ok: true,
    exists: true,
    projectRoot: root,
    projectName,
    bundlePath,
    bundleRelPath: '.dsh/bundle.yaml',
    version: parsed.version,
    name: parsed.name,
    plugins,
    skills,
    mcpServers,
    requiredEnvVars,
    summary: {
      total: allItems.length,
      installed: allItems.filter((i) => i.status === 'installed').length,
      missing: allItems.filter((i) => i.status === 'missing').length,
    },
    rawYaml,
  };
}

/**
 * @param {string} sourceDir
 * @param {string} destDir
 */
function copySkillDirAtomic(sourceDir, destDir) {
  if (!fs.existsSync(path.join(sourceDir, SKILL_DOC))) {
    throw new Error('skill-missing-SKILL.md');
  }
  const parent = path.dirname(destDir);
  fs.mkdirSync(parent, { recursive: true });
  const stage = path.join(parent, `.${path.basename(destDir)}.bundle-tmp-${randomUUID()}`);
  try {
    fs.cpSync(sourceDir, stage, { recursive: true, dereference: false });
    if (fs.existsSync(destDir)) fs.rmSync(destDir, { recursive: true, force: true });
    fs.renameSync(stage, destDir);
  } catch (error) {
    try { fs.rmSync(stage, { recursive: true, force: true }); } catch { /* ignore */ }
    throw error;
  }
}

/**
 * @param {Record<string, any> | undefined} env
 * @param {Record<string, any> | undefined} envValues
 */
function buildEffectiveEnv(env, envValues) {
  /** @type {Record<string, string>} */
  const out = {};
  const source = env && typeof env === 'object' ? env : process.env;
  for (const [k, v] of Object.entries(source)) {
    if (typeof v === 'string') out[k] = v;
  }
  if (envValues && typeof envValues === 'object') {
    for (const [k, v] of Object.entries(envValues)) {
      if (typeof v === 'string' && v.trim()) out[k] = v.trim();
    }
  }
  return out;
}

/**
 * @param {Array<Record<string, any>>} plugins
 * @param {Set<string> | null} chosen
 * @param {Function | undefined} installPluginFn
 */
async function applyBundlePlugins(plugins, chosen, installPluginFn) {
  const results = [];
  let changed = false;
  for (const plugin of plugins) {
    if (chosen && !chosen.has(plugin.name)) continue;
    const recheck = validateBundlePluginSpec({ name: plugin.name, spec: plugin.spec });
    if (!plugin.valid || !recheck.valid || !recheck.reinstallSpec) {
      results.push({ name: plugin.name, spec: plugin.spec, status: 'rejected', error: recheck.error || plugin.error || 'invalid-plugin-spec' });
      continue;
    }
    if (typeof installPluginFn !== 'function') {
      results.push({ name: plugin.name, spec: recheck.reinstallSpec, status: 'failed', error: 'plugin-installer-unavailable' });
      continue;
    }
    try {
      const res = await installPluginFn(recheck.reinstallSpec);
      if (res && res.ok) {
        changed = true;
        results.push({ name: plugin.name, spec: recheck.reinstallSpec, status: 'installed' });
      } else {
        results.push({ name: plugin.name, spec: recheck.reinstallSpec, status: 'failed', error: (res && res.error) || 'plugin-install-failed' });
      }
    } catch (error) {
      results.push({ name: plugin.name, spec: recheck.reinstallSpec, status: 'failed', error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { results, changed };
}

/**
 * @param {Record<string, any>} skill
 * @param {string} destDir
 * @param {Function | undefined} installGithubSkillFn
 */
async function applySingleSkill(skill, destDir, installGithubSkillFn) {
  if (skill.sourceType === 'project' && skill.resolvedPath) {
    try {
      copySkillDirAtomic(skill.resolvedPath, destDir);
      return { id: skill.id, status: 'installed' };
    } catch (error) {
      return { id: skill.id, status: 'failed', error: error instanceof Error ? error.message : String(error) };
    }
  }
  if (skill.sourceType !== 'github' || !skill.github) {
    return { id: skill.id, status: 'rejected', error: 'invalid-skill' };
  }
  if (typeof installGithubSkillFn !== 'function') {
    return { id: skill.id, status: 'failed', error: 'github-skill-installer-unavailable' };
  }
  try {
    const res = await installGithubSkillFn({ id: skill.id, ...skill.github, destDir });
    return res && res.ok
      ? { id: skill.id, status: 'installed' }
      : { id: skill.id, status: 'failed', error: (res && res.error) || 'github-skill-install-failed' };
  } catch (error) {
    return { id: skill.id, status: 'failed', error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * @param {Array<Record<string, any>>} skills
 * @param {Set<string> | null} chosen
 * @param {string} destSkillsRoot
 * @param {boolean} overwrite
 * @param {Function | undefined} installGithubSkillFn
 */
async function applyBundleSkills(skills, chosen, destSkillsRoot, overwrite, installGithubSkillFn) {
  const results = [];
  for (const skill of skills) {
    if (chosen && !chosen.has(skill.id)) continue;
    if (!skill.valid) {
      results.push({ id: skill.id, status: 'rejected', error: skill.error || 'invalid-skill' });
      continue;
    }
    const destDir = path.join(destSkillsRoot, skill.id);
    if (!isPathInside(destSkillsRoot, destDir)) {
      results.push({ id: skill.id, status: 'rejected', error: 'unsafe-skill-dest' });
      continue;
    }
    if (fs.existsSync(path.join(destDir, SKILL_DOC)) && !overwrite) {
      results.push({ id: skill.id, status: 'skipped' });
      continue;
    }
    results.push(await applySingleSkill(skill, destDir, installGithubSkillFn));
  }
  return results;
}

/**
 * @param {Record<string, any>} record
 * @param {Record<string, string>} effectiveEnv
 */
function substituteRecordEnv(record, effectiveEnv) {
  /** @type {Record<string, any>} */
  const next = { ...record };
  if (Array.isArray(next.args)) next.args = next.args.map((a) => substituteEnvString(a, effectiveEnv));
  if (typeof next.url === 'string') next.url = substituteEnvString(next.url, effectiveEnv);
  for (const field of ['env', 'headers']) {
    if (next[field] && typeof next[field] === 'object') {
      /** @type {Record<string, string>} */
      const map = {};
      for (const [k, v] of Object.entries(next[field])) map[k] = substituteEnvString(String(v), effectiveEnv);
      next[field] = map;
    }
  }
  return next;
}

/**
 * @param {Array<Record<string, any>>} mcpServers
 * @param {Set<string> | null} chosen
 * @param {string} dshHome
 * @param {boolean} overwrite
 * @param {Record<string, string>} effectiveEnv
 */
function applyBundleMcpServers(mcpServers, chosen, dshHome, overwrite, effectiveEnv) {
  const selected = mcpServers.filter((/** @type {any} */ m) => !chosen || chosen.has(m.id));
  if (!selected.length) return [];
  const destFile = path.join(dshHome, MCP_FILE);
  inspectPrivateImportFile(destFile);
  const byId = new Map(readMcpServers(dshHome, { strict: true }).map((row) => [String(row.id), row]));
  const results = [];
  let changed = false;
  for (const entry of selected) {
    if (!entry.valid || !entry.record) {
      results.push({ id: entry.id, status: 'rejected', error: entry.error || 'invalid-mcp-server' });
      continue;
    }
    if (byId.has(entry.id) && !overwrite) {
      results.push({ id: entry.id, status: 'skipped' });
      continue;
    }
    byId.set(entry.id, substituteRecordEnv(entry.record, effectiveEnv));
    changed = true;
    results.push({ id: entry.id, status: 'installed' });
  }
  if (changed) {
    writeFileAtomicPrivate(destFile, dumpMcpServersYaml([...byId.values()]));
  }
  return results;
}

/** @param {Record<string, any>} options */
async function applyWorkspaceBundle(options) {
  if (options?.confirmed !== true) {
    return { ok: false, requiresConfirmation: true, error: 'confirmation-required', plugins: [], skills: [], mcpServers: [], needsRestart: false };
  }
  const root = path.resolve(String(options.projectRoot || ''));
  const dshHome = resolveDshHome(options.dshHome);
  const bundlePath = path.join(root, BUNDLE_REL_PATH);
  if (!fs.existsSync(bundlePath)) {
    return { ok: false, error: 'bundle-not-found', plugins: [], skills: [], mcpServers: [], needsRestart: false };
  }
  const parsed = parseBundleYaml(fs.readFileSync(bundlePath, 'utf8'), root);
  if (!parsed.ok) {
    return { ok: false, error: parsed.error, plugins: [], skills: [], mcpServers: [], needsRestart: false };
  }

  const chosenPlugins = Array.isArray(options.selectedPlugins) ? new Set(options.selectedPlugins) : null;
  const chosenSkills = Array.isArray(options.selectedSkills) ? new Set(options.selectedSkills) : null;
  const chosenMcp = Array.isArray(options.selectedMcpServers) ? new Set(options.selectedMcpServers) : null;
  const overwrite = options.overwrite === true;
  const effectiveEnv = buildEffectiveEnv(options.env, options.envValues);

  const pluginOutcome = await applyBundlePlugins(parsed.plugins, chosenPlugins, options.installPluginFn);
  const skillResults = await applyBundleSkills(parsed.skills, chosenSkills, path.join(dshHome, 'skills'), overwrite, options.installGithubSkillFn);
  const mcpResults = applyBundleMcpServers(parsed.mcpServers, chosenMcp, dshHome, overwrite, effectiveEnv);

  const isSettled = (/** @type {{ status: string }} */ r) => r.status === 'installed' || r.status === 'skipped';
  const ok = pluginOutcome.results.every(isSettled) && skillResults.every(isSettled) && mcpResults.every(isSettled);
  return {
    ok,
    plugins: pluginOutcome.results,
    skills: skillResults,
    mcpServers: mcpResults,
    needsRestart: pluginOutcome.changed,
  };
}

/**
 * @param {string} rootDir
 * @param {string} projectRoot
 * @param {boolean} isProjectScoped
 */
function listExportableSkills(rootDir, projectRoot, isProjectScoped) {
  if (!rootDir || !fs.existsSync(rootDir)) return [];
  let entries = [];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const rows = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || !SAFE_SKILL_ID.test(entry.name)) continue;
    const abs = path.join(rootDir, entry.name);
    if (!fs.existsSync(path.join(abs, SKILL_DOC))) continue;
    rows.push({
      id: entry.name,
      name: entry.name,
      source: isProjectScoped ? `./${path.relative(projectRoot, abs).split(path.sep).join('/')}` : `./.dsh/skills/${entry.name}`,
    });
  }
  return rows.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * @param {Array<Record<string, any>>} installedPlugins
 * @param {Set<string> | null} pluginFilter
 */
function collectExportablePlugins(installedPlugins, pluginFilter) {
  const plugins = [];
  for (const inst of installedPlugins) {
    if (!inst || typeof inst.name !== 'string') continue;
    if (OFFICIAL_TEMPLATE_BUNDLES.has(inst.name) || DROPPED.includes(inst.name) || isDroppedPluginName(inst.name)) continue;
    if (pluginFilter && !pluginFilter.has(inst.name)) continue;
    const candidateSpec = inst.spec && isValidGithubSpec(inst.spec)
      ? inst.spec
      : (inst.version ? `^${inst.version}` : (inst.spec || ''));
    const checked = validateBundlePluginSpec({ name: inst.name, spec: candidateSpec });
    if (checked.valid) plugins.push({ name: checked.name, spec: checked.spec });
  }
  return plugins;
}

/** @param {Record<string, any>} options */
function exportWorkspaceBundle({
  projectRoot,
  dshHome: explicitDshHome,
  name = '',
  installedPlugins = [],
  selectedPlugins,
  selectedSkills,
  selectedMcpServers,
  write = false,
}) {
  const root = path.resolve(String(projectRoot || ''));
  const dshHome = resolveDshHome(explicitDshHome);
  const bundlePath = path.join(root, BUNDLE_REL_PATH);
  if (!isPathInside(root, bundlePath)) {
    return { ok: false, error: 'unsafe-bundle-path', yaml: '', bundlePath };
  }

  const plugins = collectExportablePlugins(installedPlugins, Array.isArray(selectedPlugins) ? new Set(selectedPlugins) : null);
  const projectSkills = listExportableSkills(path.join(root, '.dsh', 'skills'), root, true);
  const seenSkillIds = new Set(projectSkills.map((s) => s.id));
  const skillFilter = Array.isArray(selectedSkills) ? new Set(selectedSkills) : null;
  const skills = [...projectSkills, ...listExportableSkills(path.join(dshHome, 'skills'), root, false).filter((s) => !seenSkillIds.has(s.id))]
    .filter((s) => !skillFilter || skillFilter.has(s.id));
  const mcpFilter = Array.isArray(selectedMcpServers) ? new Set(selectedMcpServers) : null;
  const mcpServers = readMcpServers(dshHome)
    .filter((s) => !mcpFilter || mcpFilter.has(String(s.id)))
    .map((s) => sanitizeMcpServerForBundle(s));

  const yamlText = YAML.stringify({
    version: BUNDLE_SCHEMA_VERSION,
    ...(name && name.trim() ? { name: name.trim() } : {}),
    plugins,
    skills,
    mcpServers,
  });

  if (write) {
    fs.mkdirSync(path.dirname(bundlePath), { recursive: true });
    atomicWriteFileSync(bundlePath, yamlText, { encoding: 'utf8' });
  }

  return {
    ok: true,
    bundlePath,
    bundleRelPath: '.dsh/bundle.yaml',
    yaml: yamlText,
    counts: { plugins: plugins.length, skills: skills.length, mcpServers: mcpServers.length },
  };
}

module.exports = {
  BUNDLE_SCHEMA_VERSION,
  BUNDLE_REL_PATH,
  extractEnvPlaceholders,
  sanitizeMcpServerForBundle,
  validateBundlePluginSpec,
  validateBundleSkill,
  parseBundleYaml,
  inspectWorkspaceBundle,
  applyWorkspaceBundle,
  exportWorkspaceBundle,
};
