'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const IDE_PRESET_IDS = ['cursor', 'claude', 'vscode', 'mcp-json'];
const SECRET_KEY_PATTERN = /(?:token|secret|key|auth|password|passwd|credential|bearer|cookie|private|api[-_]?key)/i;
const ENV_PLACEHOLDER_PATTERN = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;
const MASKED_VALUE = '********';

/**
 * Determine whether an env/header key name is likely to hold a secret.
 * @param {string} key
 * @returns {boolean}
 */
function isSecretKey(key) {
  return SECRET_KEY_PATTERN.test(String(key || ''));
}

/**
 * Determine whether a string is already an `${ENV_VAR}` placeholder.
 * @param {string} value
 * @returns {boolean}
 */
function isEnvPlaceholder(value) {
  return ENV_PLACEHOLDER_PATTERN.test(String(value || '').trim());
}

/**
 * Normalize a flat string map (env or headers).
 * @param {unknown} input
 * @returns {Record<string, string> | undefined}
 */
function normalizeStringMap(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return undefined;
  }
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    const key = String(k || '').trim();
    if (!key || v === undefined || v === null) continue;
    out[key] = String(v);
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Produce a masked copy of an env/header map for safe preview display.
 * Secret-looking keys and non-placeholder literal values are masked so raw
 * credentials never cross IPC or appear in UI previews.
 * @param {Record<string, string> | undefined} map
 * @param {{ maskAllNonPlaceholder?: boolean }} [options]
 * @returns {{ masked: Record<string, string>, secretKeys: string[] }}
 */
function maskStringMap(map, { maskAllNonPlaceholder = false } = {}) {
  /** @type {Record<string, string>} */
  const masked = {};
  /** @type {string[]} */
  const secretKeys = [];
  if (!map || typeof map !== 'object') {
    return { masked, secretKeys };
  }
  for (const [key, rawVal] of Object.entries(map)) {
    const value = String(rawVal ?? '');
    if (!value) {
      masked[key] = '';
      continue;
    }
    if (isEnvPlaceholder(value)) {
      masked[key] = value;
      continue;
    }
    if (maskAllNonPlaceholder || isSecretKey(key) || /^bearer\s+/i.test(value)) {
      masked[key] = MASKED_VALUE;
      secretKeys.push(key);
    } else {
      masked[key] = value;
    }
  }
  return { masked, secretKeys };
}

/**
 * @param {string} id
 * @param {string} serverName
 * @param {boolean} enabled
 * @param {Record<string, any>} entry
 * @param {string} command
 */
function normalizeStdioMcpEntry(id, serverName, enabled, entry, command) {
  /** @type {Record<string, any>} */
  const record = { id, serverName, enabled, transport: 'stdio', command };
  if (Array.isArray(entry.args)) {
    const args = entry.args.filter((/** @type {any} */ item) => item !== undefined && item !== null).map((/** @type {any} */ item) => String(item));
    if (args.length) record.args = args;
  }
  const env = normalizeStringMap(entry.env);
  if (env) record.env = env;
  if (typeof entry.cwd === 'string' && entry.cwd.trim()) record.cwd = entry.cwd.trim();
  return record;
}

/**
 * @param {string} id
 * @param {string} serverName
 * @param {boolean} enabled
 * @param {Record<string, any>} entry
 * @param {string} rawUrl
 */
function normalizeHttpMcpEntry(id, serverName, enabled, entry, rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  /** @type {Record<string, any>} */
  const record = { id, serverName, enabled, transport: 'streamable-http', url: rawUrl };
  const headers = normalizeStringMap(entry.headers);
  if (headers) record.headers = headers;
  return record;
}

/**
 * Normalize one external MCP server definition (Cursor, Claude, VS Code,
 * or generic `.mcp.json`) into a `$DSH_HOME/mcp-servers.yaml` record.
 * Returns null if the entry is neither valid stdio nor valid HTTP/SSE.
 *
 * @param {string} id
 * @param {unknown} raw
 * @returns {Record<string, any> | null}
 */
function normalizeExternalMcpEntry(id, raw) {
  const cleanId = String(id || '').trim();
  if (!cleanId || !raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  /** @type {Record<string, any>} */
  const entry = raw;
  const serverName = (typeof entry.serverName === 'string' && entry.serverName.trim())
    || (typeof entry.name === 'string' && entry.name.trim())
    || cleanId;
  const enabled = entry.disabled === true ? false : entry.enabled !== false;

  const command = typeof entry.command === 'string' ? entry.command.trim() : '';
  if (command) {
    return normalizeStdioMcpEntry(cleanId, serverName, enabled, entry, command);
  }
  const rawUrl = (typeof entry.url === 'string' && entry.url.trim())
    || (typeof entry.serverUrl === 'string' && entry.serverUrl.trim())
    || (typeof entry.httpUrl === 'string' && entry.httpUrl.trim())
    || '';
  return rawUrl ? normalizeHttpMcpEntry(cleanId, serverName, enabled, entry, rawUrl) : null;
}

/**
 * Parse a JSON object (from `.mcp.json`, `~/.cursor/mcp.json`, `~/.claude.json`,
 * or `.vscode/mcp.json`) into normalized MCP server records.
 * Strictly read-only in-memory parsing.
 *
 * @param {unknown} parsed
 * @param {{ sourceFile?: string, projectRoot?: string }} [options]
 * @returns {Array<{ record: Record<string, any>, sourceFile: string }>}
 */
function extractMcpServersFromConfig(parsed, { sourceFile = '', projectRoot = '' } = {}) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return [];
  }
  /** @type {Record<string, any>} */
  const doc = parsed;
  /** @type {Map<string, { record: Record<string, any>, sourceFile: string }>} */
  const byId = new Map();

  const ingestMap = (/** @type {unknown} */ mapObj) => {
    if (!mapObj || typeof mapObj !== 'object' || Array.isArray(mapObj)) return;
    for (const [id, raw] of Object.entries(mapObj)) {
      const record = normalizeExternalMcpEntry(id, raw);
      if (record) {
        byId.set(record.id, { record, sourceFile });
      }
    }
  };

  // Standard `.mcp.json` / Cursor / Claude top-level `mcpServers`
  ingestMap(doc.mcpServers);
  // VS Code `.vscode/mcp.json` / user `mcp.json` uses `servers`
  ingestMap(doc.servers);

  // Claude `~/.claude.json` also stores per-project `projects[projectPath].mcpServers`
  if (doc.projects && typeof doc.projects === 'object' && !Array.isArray(doc.projects)) {
    const resolvedProject = projectRoot ? path.resolve(projectRoot) : '';
    for (const [projKey, projVal] of Object.entries(doc.projects)) {
      if (!projVal || typeof projVal !== 'object' || Array.isArray(projVal)) continue;
      if (resolvedProject) {
        const normalizedKey = path.resolve(projKey);
        if (normalizedKey !== resolvedProject) continue;
      }
      ingestMap(projVal.mcpServers);
    }
  }

  return [...byId.values()];
}

/**
 * Parse a raw JSON string (e.g. from pasted `.mcp.json`) into normalized records.
 * @param {string} jsonText
 * @param {{ sourceFile?: string, projectRoot?: string }} [options]
 * @returns {{ ok: boolean, servers: Array<{ record: Record<string, any>, sourceFile: string }>, error?: string }}
 */
function parseMcpJsonText(jsonText, options = {}) {
  const trimmed = String(jsonText || '').trim();
  if (!trimmed) {
    return { ok: false, servers: [], error: 'empty-json' };
  }
  try {
    const parsed = JSON.parse(trimmed);
    const servers = extractMcpServersFromConfig(parsed, options);
    return { ok: true, servers };
  } catch (error) {
    return { ok: false, servers: [], error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Strictly read-only JSON file reader. Returns null on missing/unreadable/invalid JSON.
 * @param {string} filePath
 * @returns {unknown | null}
 */
function readJsonReadOnly(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    const text = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Resolve the OS-specific VS Code user `mcp.json` path (read-only).
 * @param {string} homeDir
 * @param {NodeJS.Platform} [platform]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
function resolveVscodeUserMcpPath(homeDir, platform = process.platform, env = process.env) {
  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'Code', 'User', 'mcp.json');
  }
  if (platform === 'win32') {
    const appData = env?.APPDATA && env.APPDATA.trim()
      ? env.APPDATA.trim()
      : path.join(homeDir, 'AppData', 'Roaming');
    return path.join(appData, 'Code', 'User', 'mcp.json');
  }
  const xdgConfig = env?.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim()
    ? env.XDG_CONFIG_HOME.trim()
    : path.join(homeDir, '.config');
  return path.join(xdgConfig, 'Code', 'User', 'mcp.json');
}

/**
 * Resolve all candidate read-only MCP config files and skill roots for an IDE preset.
 *
 * @param {string} preset - 'cursor' | 'claude' | 'vscode' | 'mcp-json'
 * @param {{ homeDir?: string, projectRoot?: string, mcpFilePath?: string, platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv }} [options]
 * @returns {{ preset: string, mcpFiles: string[], skillDirs: string[] }}
 */
function resolveIdePresetPaths(preset, options = {}) {
  const homeDir = options.homeDir ? path.resolve(options.homeDir) : os.homedir();
  const projectRoot = typeof options.projectRoot === 'string' && options.projectRoot.trim()
    ? path.resolve(options.projectRoot.trim())
    : '';
  const platform = options.platform || process.platform;
  const env = options.env || process.env;

  if (preset === 'cursor') {
    const mcpFiles = [path.join(homeDir, '.cursor', 'mcp.json')];
    const skillDirs = [path.join(homeDir, '.cursor', 'skills')];
    if (projectRoot) {
      mcpFiles.push(path.join(projectRoot, '.cursor', 'mcp.json'));
      skillDirs.push(path.join(projectRoot, '.cursor', 'skills'));
    }
    return { preset, mcpFiles, skillDirs };
  }

  if (preset === 'claude') {
    const mcpFiles = [path.join(homeDir, '.claude.json')];
    const skillDirs = [path.join(homeDir, '.claude', 'skills')];
    if (projectRoot) {
      mcpFiles.push(path.join(projectRoot, '.mcp.json'));
      skillDirs.push(path.join(projectRoot, '.claude', 'skills'));
    }
    return { preset, mcpFiles, skillDirs };
  }

  if (preset === 'vscode') {
    const mcpFiles = [resolveVscodeUserMcpPath(homeDir, platform, env)];
    if (projectRoot) {
      mcpFiles.push(path.join(projectRoot, '.vscode', 'mcp.json'));
    }
    return { preset, mcpFiles, skillDirs: [] };
  }

  if (preset === 'mcp-json') {
    const mcpFiles = [];
    if (typeof options.mcpFilePath === 'string' && options.mcpFilePath.trim()) {
      mcpFiles.push(path.resolve(options.mcpFilePath.trim()));
    } else if (projectRoot) {
      mcpFiles.push(path.join(projectRoot, '.mcp.json'));
    }
    return { preset, mcpFiles, skillDirs: [] };
  }

  return { preset: String(preset || ''), mcpFiles: [], skillDirs: [] };
}

/**
 * Build a secret-free public preview row for an MCP server record.
 * Never exposes plaintext secret values.
 *
 * @param {Record<string, any>} record
 * @param {Set<string>} destIds
 * @param {string} [sourceFile]
 */
function buildPublicIdeMcpRow(record, destIds, sourceFile = '') {
  const id = String(record.id);
  const envMask = maskStringMap(record.env, { maskAllNonPlaceholder: true });
  const headerMask = maskStringMap(record.headers, { maskAllNonPlaceholder: true });
  const secretKeys = [...new Set([...envMask.secretKeys, ...headerMask.secretKeys])];
  const endpoint = record.url
    ? String(record.url)
    : [record.command, ...(Array.isArray(record.args) ? record.args : [])].filter(Boolean).join(' ');
  return {
    id,
    name: record.serverName || record.name || id,
    transport: record.transport || (record.url ? 'streamable-http' : 'stdio'),
    endpoint,
    enabled: record.enabled !== false,
    conflict: destIds instanceof Set ? destIds.has(id) : false,
    sourceFile,
    hasSecrets: secretKeys.length > 0,
    secretKeys,
    envKeys: record.env ? Object.keys(record.env) : [],
    headerKeys: record.headers ? Object.keys(record.headers) : [],
    maskedEnv: envMask.masked,
    maskedHeaders: headerMask.masked,
  };
}

/**
 * Scan one external IDE preset (strictly read-only) for MCP server records and
 * candidate skill directories. Later files in `mcpFiles` (project-scoped) take
 * precedence over earlier files (user-scoped) when IDs collide.
 *
 * @param {string} preset
 * @param {{ homeDir?: string, projectRoot?: string, mcpFilePath?: string, mcpJsonText?: string, platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv }} [options]
 * @returns {{ preset: string, mcpFilesChecked: string[], mcpFilesFound: string[], skillDirs: string[], records: Array<{ record: Record<string, any>, sourceFile: string }> }}
 */
function scanIdePreset(preset, options = {}) {
  const resolved = resolveIdePresetPaths(preset, options);
  /** @type {Map<string, { record: Record<string, any>, sourceFile: string }>} */
  const merged = new Map();
  /** @type {string[]} */
  const mcpFilesFound = [];

  if (preset === 'mcp-json' && typeof options.mcpJsonText === 'string' && options.mcpJsonText.trim()) {
    const parsed = parseMcpJsonText(options.mcpJsonText, {
      sourceFile: options.mcpFilePath || '.mcp.json',
      projectRoot: options.projectRoot || '',
    });
    if (parsed.ok) {
      for (const item of parsed.servers) {
        merged.set(item.record.id, item);
      }
    }
  } else {
    for (const filePath of resolved.mcpFiles) {
      const parsed = readJsonReadOnly(filePath);
      if (!parsed) continue;
      mcpFilesFound.push(filePath);
      const items = extractMcpServersFromConfig(parsed, {
        sourceFile: filePath,
        projectRoot: options.projectRoot || '',
      });
      for (const item of items) {
        merged.set(item.record.id, item);
      }
    }
  }

  return {
    preset: resolved.preset,
    mcpFilesChecked: resolved.mcpFiles,
    mcpFilesFound,
    skillDirs: resolved.skillDirs,
    records: [...merged.values()],
  };
}

/**
 * Detect available external IDE sources (Cursor, Claude, VS Code) without
 * modifying any files. Returns lightweight counts for UI preset badges.
 *
 * @param {{ homeDir?: string, projectRoot?: string, platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv }} [options]
 * @returns {Array<{ preset: string, available: boolean, mcpCount: number, skillDirCount: number, mcpFilesFound: string[] }>}
 */
function detectIdeSources(options = {}) {
  return ['cursor', 'claude', 'vscode'].map((preset) => {
    const scanned = scanIdePreset(preset, options);
    const existingSkillDirs = scanned.skillDirs.filter((dir) => {
      try {
        return fs.existsSync(dir) && fs.statSync(dir).isDirectory();
      } catch {
        return false;
      }
    });
    return {
      preset,
      available: scanned.records.length > 0 || existingSkillDirs.length > 0,
      mcpCount: scanned.records.length,
      skillDirCount: existingSkillDirs.length,
      mcpFilesFound: scanned.mcpFilesFound,
    };
  });
}

/**
 * Collect skill packages from external IDE skill roots without mutating them.
 * @param {{ skillDirs: string[], destSkills: string, listSkillPackages: Function, isInside: Function, destHasSkill: Function }} params
 */
function collectIdeSkills({ skillDirs, destSkills, listSkillPackages, isInside, destHasSkill }) {
  const roots = (Array.isArray(skillDirs) ? skillDirs : [])
    .filter((dir) => typeof dir === 'string' && dir.trim())
    .map((dir, index) => ({
      prefix: index === 0 ? 'ide' : `ide${index}`,
      dir: path.resolve(dir.trim()),
    }));
  const seen = new Set();
  const skills = [];
  for (const root of roots) {
    for (const row of listSkillPackages(root.dir, root.prefix)) {
      if (seen.has(row.id) || !isInside(root.dir, row.abs)) {
        continue;
      }
      seen.add(row.id);
      skills.push({
        ...row,
        conflict: destHasSkill(destSkills, row.destName),
      });
    }
  }
  const byDest = new Map();
  for (const row of skills) {
    const key = process.platform === 'win32' ? row.destName.toLowerCase() : row.destName;
    if (!byDest.has(key)) byDest.set(key, []);
    byDest.get(key).push(row);
  }
  for (const group of byDest.values()) {
    if (group.length > 1) {
      for (const row of group) {
        row.sourceCollision = group.map((/** @type {any} */ peer) => peer.id);
      }
    }
  }
  return { skills, skillRoots: roots.map((row) => path.resolve(row.dir)) };
}

/**
 * Assemble a full data-import scan payload for an external IDE preset.
 * @param {{ preset: string, target: string, ideOptions: Record<string, any>, ideDetectOptions: Record<string, any>, readMcpServers: Function, listSkillPackages: Function, isInside: Function, destHasSkill: Function, hasAnySessionDir: Function }} params
 */
function buildIdeScanPayload({
  preset,
  target,
  ideOptions,
  ideDetectOptions,
  readMcpServers,
  listSkillPackages,
  isInside,
  destHasSkill,
  hasAnySessionDir,
}) {
  const ideScan = scanIdePreset(preset, ideOptions);
  const destServers = readMcpServers(target);
  const destIds = new Set(destServers.map((/** @type {any} */ row) => String(row.id)));
  const mcp = ideScan.records.map((item) => buildPublicIdeMcpRow(item.record, destIds, item.sourceFile));
  const destSkills = path.join(target, 'skills');
  const { skills, skillRoots } = collectIdeSkills({
    skillDirs: ideScan.skillDirs,
    destSkills,
    listSkillPackages,
    isInside,
    destHasSkill,
  });
  const destEmpty = !hasAnySessionDir(path.join(target, 'sessions'));
  const fallbackSource = ideOptions.projectRoot
    ? path.resolve(ideOptions.projectRoot)
    : (ideOptions.homeDir ? path.resolve(ideOptions.homeDir) : os.homedir());
  return {
    sourcePreset: preset,
    sourceHome: ideScan.mcpFilesFound[0] || ideScan.mcpFilesChecked[0] || fallbackSource,
    destHome: target,
    destEmpty,
    sourceHasData: mcp.length > 0 || skills.length > 0,
    sessions: [],
    skills,
    skillRoots,
    plugins: [],
    mcp,
    settings: [],
    presets: [],
    attachments: { present: false, count: 0, bytes: 0 },
    mcpFilesFound: ideScan.mcpFilesFound,
    ideSources: detectIdeSources(ideDetectOptions),
    _ideOptions: ideOptions,
  };
}

module.exports = {
  IDE_PRESET_IDS,
  MASKED_VALUE,
  isSecretKey,
  isEnvPlaceholder,
  maskStringMap,
  normalizeExternalMcpEntry,
  extractMcpServersFromConfig,
  parseMcpJsonText,
  resolveVscodeUserMcpPath,
  resolveIdePresetPaths,
  buildPublicIdeMcpRow,
  buildIdeScanPayload,
  scanIdePreset,
  detectIdeSources,
};
