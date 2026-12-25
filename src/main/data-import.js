'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const YAML = require('yaml');
const { SESSION_LOG, currentSessionLog, scanImportPipelineAsync } = require('./data-import-session-meta');
const {
  writeFileAtomicPrivate, inspectPrivateImportFile, publishConfigFiles, validConfigTxn, reconcileConfigFiles,
} = require('./import-config-transaction');
const { readTextFile, readSettings, settingsCandidates, importSettings } = require('./import-settings');
const { getDesktopDshHome, tryGetDesktopDshHome } = require('../shared/dsh-home');
const { atomicWriteFileSync, removeTreeSync } = require('../shared/fs-safe');
const { isPathInside } = require('./workspace-authority');
const { DROPPED, OFFICIAL_TEMPLATE_BUNDLES, listInstalledPluginsAsync, withUserPatchLock } = require('./plugins');
const { isValidGithubSpec, isValidPackageName } = require('../host/install-dsh-plugin-client');
const {
  beginStaging,
  abandonStaging,
  replaceDirJournaled,
  commitStagedDir,
  recoverImportTransactions,
  reconcileImportTransactionsSync,
  overlayDir,
  nextOpId,
  txnName,
  parentChainIsLinkFree,
} = require('./import-transaction');
const {
  IDE_PRESET_IDS,
  buildIdeScanPayload,
  scanIdePreset,
  detectIdeSources,
} = require('./ide-importers');

/** Harness preset/fixture sessions under official `_no-cwd/preset-*`; not user import candidates. */
const HARNESS_PRESET_SESSION_REL = /^_no-cwd\/preset-/;

function isHarnessPresetSessionRel(rel) {
  return HARNESS_PRESET_SESSION_REL.test(String(rel || ''));
}
const UNSUPPORTED_DB = /\.db$/i;
const PATH_TRAVERSAL = /(^|[\\/])\.\.([\\/]|$)/;
const LOCAL_SPEC = /^(file:|link:|workspace:)/i;
/** Registry semver spec from the official profile manifest (`1.2.3`, `^1.2.3`, `~1.2.3`). */
const REGISTRY_SEMVER_SPEC = /^[\^~]?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const MCP_FILE = 'mcp-servers.yaml';
const SKILL_DOC = 'SKILL.md';
const AGENT_PRESETS_DIR = '.agent-presets';
const PRESET_COMPOSITION_FILE = 'agent.cordis.yml';
/** Official preset id charset (vendor `dsh-agent-presets` PRESET_ID). */
const PRESET_ID = /^[a-z0-9][a-z0-9-]*$/;
function officialDshHome() {
  return path.join(os.homedir(), '.dsh');
}

function defaultAgentsSkillsRoot() {
  return path.join(os.homedir(), '.agents', 'skills');
}

function resolveSourceHome(sourceHome) {
  const raw = typeof sourceHome === 'string' && sourceHome.trim() ? sourceHome.trim() : officialDshHome();
  return path.resolve(raw);
}

function destHome(explicit) {
  if (typeof explicit === 'string' && explicit.trim()) {
    return path.resolve(explicit.trim());
  }
  return tryGetDesktopDshHome() || getDesktopDshHome();
}

function journalPath(userDataDir) {
  return path.join(userDataDir, 'import-journal.json');
}

function isUnsafeRel(rel) {
  return !rel || PATH_TRAVERSAL.test(rel) || path.isAbsolute(rel);
}

function isInside(root, target) {
  return isPathInside(root, target);
}

/**
 * @param {string} dirPath
 * @returns {boolean}
 */
function isRealDirNoFollow(dirPath) {
  try {
    const st = fs.lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

/**
 * @param {string} filePath
 * @returns {boolean}
 */
function isRegularFileNoFollow(filePath) {
  try {
    const st = fs.lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

/**
 * Best-effort `name` from SKILL.md YAML frontmatter.
 * @param {string} skillDir
 * @returns {string}
 */

function readSkillDisplayName(skillDir) {
  try {
    const skillDoc = path.join(skillDir, SKILL_DOC);
    if (!isRealDirNoFollow(skillDir) || !isRegularFileNoFollow(skillDoc)) {
      return '';
    }
    const text = fs.readFileSync(skillDoc, 'utf8');
    const fence = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!fence) {
      return '';
    }
    const match = fence[1].match(/^name:\s*(.+)\s*$/m);
    if (!match) {
      return '';
    }
    let value = match[1].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    return value.trim();
  } catch {
    return '';
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Reinstall spec for one manifest row, or null when the row cannot be
 * reinstalled through a supported channel. Supported channels:
 * - `github:owner/repo[#ref]` specs (existing marketplace channel);
 * - registry semver specs, reinstalled as `name@<semver>` (`dsh plugin add`).
 * Anything else (tarball URLs, git+ URLs, npm aliases, dist-tags) must not
 * reach `pnpm add`, so the scan pre-marks it `unsupported`.
 * @param {string} name - manifest dependency name.
 * @param {string} spec - manifest dependency spec.
 * @returns {string | null}
 */
function pluginReinstallSpec(name, spec) {
  const value = String(spec || '').trim();
  if (isValidGithubSpec(value)) {
    return value;
  }
  if (isValidPackageName(name) && REGISTRY_SEMVER_SPEC.test(value)) {
    return `${name}@${value}`;
  }
  return null;
}

// Only the full scan needs to inspect the target profile. The startup
// probe asks solely whether the source contains reinstallable packages.
/** @param {{dependencies?: Record<string,unknown>}|null} manifest
 * @param {{ok:boolean, plugins:{name:string, spec:string}[]}} [installedResult]
 */
function pluginCandidates(manifest, installedResult) {
  const dependencies = manifest?.dependencies && typeof manifest.dependencies === 'object'
    ? manifest.dependencies
    : {};
  const installed = new Map((installedResult?.plugins || []).map((row) => [row.name, row.spec]));
  return Object.entries(dependencies).map(([name, spec]) => {
    const value = String(spec || '').trim();
    const reason = OFFICIAL_TEMPLATE_BUNDLES.has(name)
      ? 'template'
      : DROPPED.includes(name)
        ? 'dropped'
        : LOCAL_SPEC.test(value)
          ? 'local-spec'
          : pluginReinstallSpec(name, value) === null
            ? 'unsupported'
            : '';
    return {
      name,
      spec: value,
      skipped: Boolean(reason),
      reason,
      alreadyInstalled: installed.has(name),
      installedSpec: pluginReinstallSpec(name, installed.get(name) || '') ? installed.get(name) : undefined,
      ...(installedResult?.ok === false ? { targetUnreadable: true } : {}),
    };
  });
}

/**
 * @param {unknown} text
 * @param {{ strict?: boolean }} [options]
 * @returns {Array<Record<string, any>>}
 */
function parseMcpServersYaml(text, options = {}) {
  const source = String(text || '').trim();
  if (!source) return [];
  try {
    const parsed = YAML.parse(source);
    const rows = Array.isArray(parsed?.servers) ? parsed.servers : [];
    return rows.filter((/** @type {any} */ row) => row && typeof row === 'object' && !Array.isArray(row) && row.id != null && String(row.id));
  } catch (error) {
    if (options.strict) throw error;
    return [];
  }
}

/**
 * @param {string} home
 * @param {{ strict?: boolean }} [options]
 * @returns {Array<Record<string, any>>}
 */
function readMcpServers(home, options) {
  return parseMcpServersYaml(readTextFile(path.join(home, MCP_FILE)) || '', options);
}

function dumpMcpServersYaml(servers) {
  const sanitized = (Array.isArray(servers) ? servers : []).map((/** @type {any} */ server) => {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [key, value] of Object.entries(server || {})) {
      if (value === undefined || value === null) continue;
      if ((key === 'headers' || key === 'env') && typeof value === 'object' && !Array.isArray(value)) {
        /** @type {Record<string, string>} */
        const cleanMap = {};
        for (const [mk, mv] of Object.entries(value)) {
          if (mv !== undefined && mv !== null) cleanMap[mk] = String(mv);
        }
        if (Object.keys(cleanMap).length > 0) out[key] = cleanMap;
        continue;
      }
      if (Array.isArray(value)) {
        out[key] = value.filter((item) => item !== undefined && item !== null);
        continue;
      }
      if (typeof value === 'object') continue;
      out[key] = value;
    }
    return out;
  });
  return YAML.stringify({ servers: sanitized });
}

function publicMcpRow(server, destIds) {
  const id = String(server.id);
  return {
    id,
    name: server.serverName || server.name || id,
    endpoint: server.url || server.command || '',
    enabled: server.enabled !== false,
    conflict: destIds.has(id),
  };
}

function isSkillPackage(dir) {
  return isRealDirNoFollow(dir) && isRegularFileNoFollow(path.join(dir, SKILL_DOC));
}

function listSkillPackages(root, prefix) {
  const found = [];
  if (!root || !isRealDirNoFollow(root)) {
    return found;
  }
  if (isSkillPackage(root)) {
    const name = path.basename(root);
    if (!name.startsWith('.')) {
      found.push({
        id: `${prefix}:${name}`,
        name,
        displayName: readSkillDisplayName(root) || name,
        destName: name,
        abs: path.resolve(root),
        source: prefix,
      });
    }
    return found;
  }
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory() || entry.name === '.' || entry.name === '..' || entry.name.startsWith('.')) {
      continue;
    }
    const abs = path.join(root, entry.name);
    if (!isSkillPackage(abs)) {
      continue;
    }
    found.push({
      id: `${prefix}:${entry.name}`,
      name: entry.name,
      displayName: readSkillDisplayName(abs) || entry.name,
      destName: entry.name,
      abs: path.resolve(abs),
      source: prefix,
    });
  }
  return found.sort((a, b) => a.id.localeCompare(b.id));
}

function collectSkills({ source, extraSkillDirs, agentsSkillsRoot, destSkills }) {
  const roots = [
    { prefix: 'home', dir: path.join(source, 'skills') },
    { prefix: 'agents', dir: agentsSkillsRoot || defaultAgentsSkillsRoot() },
  ];
  const extras = Array.isArray(extraSkillDirs) ? extraSkillDirs : [];
  extras.forEach((dir, index) => {
    if (typeof dir === 'string' && dir.trim()) {
      roots.push({ prefix: extras.length === 1 ? 'extra' : `extra${index}`, dir: path.resolve(dir.trim()) });
    }
  });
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
  // Cross-root same-destination collision: `home:foo` and `agents:foo` both
  // write `destSkills/foo`. Tag every member of a colliding group so the UI
  // can require an explicit single-source choice instead of silently
  // overwriting one root's package with another's.
  const byDest = new Map();
  for (const row of skills) {
    const key = process.platform === 'win32' ? row.destName.toLowerCase() : row.destName;
    if (!byDest.has(key)) byDest.set(key, []);
    byDest.get(key).push(row);
  }
  for (const group of byDest.values()) {
    if (group.length > 1) {
      for (const row of group) {
        row.sourceCollision = group.map((peer) => peer.id);
      }
    }
  }
  return { skills, skillRoots: roots.map((row) => path.resolve(row.dir)) };
}

function destHasSkill(destSkills, name) {
  if (!name || isUnsafeRel(name)) {
    return false;
  }
  return isSkillPackage(path.join(destSkills, name));
}

/** Agent preset directories under the source `.agent-presets/` root. */
function presetCandidates(sourceHome, destTarget) {
  const root = path.join(sourceHome, AGENT_PRESETS_DIR);
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const rows = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !PRESET_ID.test(entry.name)) {
      continue;
    }
    const abs = path.join(root, entry.name);
    rows.push({
      id: entry.name,
      abs,
      broken: !fs.existsSync(path.join(abs, PRESET_COMPOSITION_FILE)),
      conflict: fs.existsSync(path.join(destTarget, AGENT_PRESETS_DIR, entry.name)),
    });
  }
  return rows.sort((a, b) => a.id.localeCompare(b.id));
}

/** Async non-blocking import scan (alias of {@link scanImportAsync}). */
async function scanImport(options = {}) {
  return scanImportAsync(options);
}

/**
 * Async non-blocking import scan using streaming JSONL meta, libuv zstd, and async fs I/O.
 * @param {Record<string, any>} [options]
 */
async function scanImportAsync(options = {}) {
  const {
    sourcePreset = 'dsh',
    sourceHome,
    destHome: dest,
    extraSkillDirs,
    agentsSkillsRoot,
    homeDir,
    projectRoot,
    mcpFilePath,
    mcpJsonText,
  } = options;
  const target = destHome(dest);
  const preset = typeof sourcePreset === 'string' && sourcePreset.trim() ? sourcePreset.trim() : 'dsh';
  const ideDetectOptions = { homeDir, projectRoot };

  if (IDE_PRESET_IDS.includes(preset)) {
    return buildIdeScanPayload({
      preset,
      target,
      ideOptions: { homeDir, projectRoot, mcpFilePath, mcpJsonText },
      ideDetectOptions,
      readMcpServers,
      listSkillPackages,
      isInside,
      destHasSkill,
      hasAnySessionDir,
    });
  }

  const base = await scanImportPipelineAsync({
    source: resolveSourceHome(sourceHome),
    target,
    extraSkillDirs,
    agentsSkillsRoot,
    listInstalledPluginsAsync,
    isHarnessPresetSessionRel,
    pluginCandidates,
    parseMcpServersYaml,
    publicMcpRow,
    isInside,
    isUnsafeRel,
  });
  return {
    ...base,
    sourcePreset: 'dsh',
    ideSources: detectIdeSources(ideDetectOptions),
  };
}

function shouldHoldForImport(scan) {
  return Boolean(scan && scan.destEmpty && scan.sourceHasData);
}

/** Whether any directory under `sessionsRoot` holds session logs or legacy dbs (destEmpty peer). */
function hasAnySessionDir(sessionsRoot) {
  if (!fs.existsSync(sessionsRoot)) {
    return false;
  }
  const stack = [sessionsRoot];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isFile() && (SESSION_LOG.test(entry.name) || UNSUPPORTED_DB.test(entry.name))) {
        return true;
      }
      if (entry.isDirectory()) {
        stack.push(path.join(dir, entry.name));
      }
    }
  }
  return false;
}

/** Whether the source holds at least one importable (non-preset, log-backed) session. */
function hasImportableSession(sessionsRoot) {
  if (!fs.existsSync(sessionsRoot)) {
    return false;
  }
  const stack = [{ dir: sessionsRoot, rel: '' }];
  while (stack.length) {
    const { dir, rel } = stack.pop();
    if (isHarnessPresetSessionRel(rel)) {
      continue;
    }
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const logs = entries.filter(entry => entry.isFile() && SESSION_LOG.test(entry.name));
    if (logs.length) {
      const { unsupported, mixedEncoding } = currentSessionLog(logs.map(entry => entry.name));
      if (!unsupported && !mixedEncoding) return true;
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        stack.push({ dir: path.join(dir, entry.name), rel: rel ? `${rel}/${entry.name}` : entry.name });
      }
    }
  }
  return false;
}

function hasAnySkillPackage(root) {
  if (!root || !isRealDirNoFollow(root)) {
    return false;
  }
  if (isSkillPackage(root)) {
    return !path.basename(root).startsWith('.');
  }
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return false;
  }
  return entries.some((entry) => entry.isDirectory()
    && !entry.name.startsWith('.')
    && isSkillPackage(path.join(root, entry.name)));
}

/**
 * Shallow cold-start gate probe: same `destEmpty && sourceHasData` verdict as
 * `shouldHoldForImport(scanImport(...))` but every check early-exits at its
 * first hit and no session display meta is read (no jsonl parse, no zstd
 * decompress, no conflict marking). The full `scanImport` stays import-page
 * only.
 * @returns {{ destEmpty: boolean, sourceHasData: boolean, hold: boolean }}
 */
function probeImportHold({
  sourceHome,
  destHome: dest,
  extraSkillDirs,
  agentsSkillsRoot,
} = {}) {
  const source = resolveSourceHome(sourceHome);
  const target = destHome(dest);
  const destEmpty = !hasAnySessionDir(path.join(target, 'sessions'));
  if (!destEmpty) {
    return { destEmpty, sourceHasData: false, hold: false };
  }
  const skillRoots = [
    path.join(source, 'skills'),
    agentsSkillsRoot || defaultAgentsSkillsRoot(),
    ...(Array.isArray(extraSkillDirs) ? extraSkillDirs : [])
      .filter((dir) => typeof dir === 'string' && dir.trim())
      .map((dir) => path.resolve(dir.trim())),
  ];
  const sourceHasData = hasImportableSession(path.join(source, 'sessions'))
    || fs.existsSync(path.join(source, 'attachments'))
    || skillRoots.some((root) => hasAnySkillPackage(root))
    || pluginCandidates(readJson(path.join(source, 'profiles', 'web', 'package.json'))).some((row) => !row.skipped)
    || readMcpServers(source).length > 0
    || settingsCandidates(readSettings(source), readSettings(target)).some(row => !row.unsupported)
    || presetCandidates(source, target).some((row) => !row.broken);
  return { destEmpty, sourceHasData, hold: destEmpty && sourceHasData };
}

function writeJournal(file, payload) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWriteFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
}

/**
 * A journal file must decode to the COMPLETE supported journal shape — not
 * merely any object with a `phase` key. Cold recovery
 * (`recoverInterruptedImport`) and manual admission (`journalIsBlocked`)
 * must agree on the SAME verdict for a file that exists on disk: a present
 * record that cannot establish recovery state is unknown state and fails
 * closed, never a "safe" read.
 *
 * Contract: object (non-array) + `phase` in SUPPORTED_JOURNAL_PHASES +
 * `destHome` string (the tree the journal governs). When the optional
 * `txnIds` inventory is present it must be an array of strings — a
 * malformed inventory cannot be interpreted safely because recovery
 * derives transaction authorization from it.
 *
 * Anything else present on disk — `null`, `[]`, `{}`,
 * `{"phase":"copying"}` without destHome, an unknown phase value, a bare
 * string/number — is a real file whose content is NOT a supported journal:
 * unknown state (fails closed), not the same thing as a missing file.
 */
const SUPPORTED_JOURNAL_PHASES = new Set(['copying', 'blocked', 'recovered', 'done']);

function isUsableJournalShape(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return false;
  }
  if (typeof parsed.phase !== 'string' || !SUPPORTED_JOURNAL_PHASES.has(parsed.phase)) {
    return false;
  }
  if (typeof parsed.destHome !== 'string' || !parsed.destHome) {
    return false;
  }
  if ('configTxn' in parsed && !validConfigTxn(parsed.configTxn)) return false;
  if ('txnIds' in parsed
      && (!Array.isArray(parsed.txnIds)
          || !parsed.txnIds.every((id) => typeof id === 'string' && id))) {
    return false;
  }
  // The destination-binding map is optional, but when present it must be a
  // well-formed opId→dest record — recovery derives per-transaction
  // destination authority from it, so a malformed map cannot be trusted.
  if ('txnDests' in parsed
      && (!parsed.txnDests || typeof parsed.txnDests !== 'object' || Array.isArray(parsed.txnDests)
          || !Object.values(parsed.txnDests).every((v) => typeof v === 'string' && v))) {
    return false;
  }
  return true;
}

function readImportJournal(userDataDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(journalPath(userDataDir), 'utf8'));
    // Valid JSON is not necessarily a valid journal: `null`, `[]`, `{}` and
    // other non-conforming shapes are present-but-unusable content — unknown
    // recovery state, surfaced as unreadable so admission and recovery both
    // refuse rather than read missing fields as "nothing pending".
    if (!isUsableJournalShape(parsed)) {
      return { unreadable: true, invalid: true, error: 'journal-not-a-journal' };
    }
    return parsed;
  } catch (error) {
    // Missing journal is absence; a present-but-unreadable/malformed journal
    // is UNKNOWN state — the caller must not treat it as "nothing pending".
    if (error && error.code === 'ENOENT') {
      return null;
    }
    return { unreadable: true, error: error && error.message ? error.message : String(error) };
  }
}

/**
 * Whether a journal read result must hold the recovery/admission boundary.
 * True for an explicit `blocked` phase AND for an unreadable/malformed
 * journal (unknown state fails closed — it may conceal pending work).
 * `null` (missing) is not blocked.
 */
function journalIsBlocked(journal) {
  return Boolean(journal) && (journal.phase === 'blocked' || journal.unreadable === true || Boolean(journal.configTxn));
}

/**
 * Register an opId in the userData-owned top journal's `txnIds` list. This
 * is the importer-owned inventory recovery consults: only registered
 * transactions may be reconciled, so a payload-dropped txn file is never
 * executed. Best-effort — a registry write failure leaves the op
 * unregistered (recovery then preserves it as unknown rather than mutating).
 */
function registerTxnId(journalFile, opId, dest) {
  if (!journalFile || !opId) return;
  // Registration is a REQUIRED write-ahead step: if the inventory cannot be
  // persisted, the transaction must not begin — proceeding would mutate the
  // tree under an operation recovery cannot attribute. Surface the failure
  // as a no-mutation refusal rather than silently continuing unregistered.
  // The inventory binds each opId to its intended destination (`txnDests`):
  // an owned ID must only authorize the transaction recorded for its own
  // target, never a lookalike sidecar elsewhere in the recovery tree.
  const journal = readImportJournal(path.dirname(journalFile)) || {};
  const ids = Array.isArray(journal.txnIds) ? journal.txnIds : [];
  if (!ids.includes(opId)) ids.push(opId);
  const txnDests = (journal.txnDests && typeof journal.txnDests === 'object' && !Array.isArray(journal.txnDests))
    ? { ...journal.txnDests }
    : {};
  if (typeof dest === 'string' && dest) txnDests[opId] = dest;
  writeJournal(journalFile, { ...journal, txnIds: ids, txnDests });
}

function removeImportTmpDirs(root) {
  const removed = [];
  if (!root || !fs.existsSync(root)) {
    return removed;
  }
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const abs = path.join(dir, entry.name);
      if (entry.name.endsWith('.import-tmp')) {
        try {
          removeTreeSync(abs);
          removed.push(abs);
        } catch {
          // Leftover staging dirs that cannot be removed stay harmless: the
          // next copyDirAtomic clears its own target tmp before copying.
        }
        continue;
      }
      stack.push(abs);
    }
  }
  return removed.sort();
}

function samePath(left, right) {
  const a = path.resolve(String(left || ''));
  const b = path.resolve(String(right || ''));
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * @param {string} journalFile
 * @param {Record<string, any>} journal
 * @param {boolean} alreadyBlocked
 * @param {{ removedTmp: string[], pending: unknown[] }} outcome
 */
function finishRecoveredJournal(journalFile, journal, alreadyBlocked, outcome) {
  const blocked = outcome.pending.length > 0;
  // An already-`blocked` journal that still has pending transactions must
  // keep reporting unresolved recovery (recovered:false) so the gate holds;
  // reporting `recovered` again would let a later launch auto-start past the
  // preserved staging dirs. Only when pending is fully cleared does the
  // journal move to `recovered` (or `done` when the only reason it blocked was
  // pending post-commit cleanup, so cold start proceeds without prompting to
  // re-import).
  const stillUnresolved = alreadyBlocked && blocked;
  const cleanupOnlyResolved = alreadyBlocked && !blocked && journal.blockedReason === 'import-cleanup-pending';
  const nextJournal = { ...journal };
  if (cleanupOnlyResolved) delete nextJournal.blockedReason;
  writeJournal(journalFile, {
    ...nextJournal,
    phase: blocked ? 'blocked' : (cleanupOnlyResolved ? 'done' : 'recovered'),
    recoveredAt: new Date().toISOString(),
    removedTmp: outcome.removedTmp,
    pendingTxns: outcome.pending,
  });
  return {
    recovered: !stillUnresolved && !cleanupOnlyResolved,
    removedTmp: outcome.removedTmp,
    pendingTxns: outcome.pending,
    blocked,
  };
}

/**
 * Consume a `phase: 'copying'` journal left behind by a crash mid-import:
 * remove stale `.import-tmp` staging dirs under the desktop home (sessions,
 * skills, and the attachments staging dir) and mark the journal `recovered`
 * so the launcher can tell the user to re-run the idempotent, conflict-
 * skipping import. Only the journal's own destHome is cleaned, and only when
 * it matches the resolved desktop home; official sources are never touched.
 * @param {{ userDataDir?: string, destHome?: string }} [options]
 * @returns {{ recovered: boolean, removedTmp: string[], blocked?: boolean, pendingTxns?: unknown[] }}
 */
function recoverInterruptedImport({ userDataDir, destHome: dest } = {}) {
  const target = destHome(dest);
  const journalDir = userDataDir || path.join(target, '..');
  const journal = readImportJournal(journalDir);
  if (!journal) {
    return { recovered: false, removedTmp: [] };
  }
  // An unreadable/malformed journal cannot prove recovery state — hold it
  // as blocked rather than treating it as nothing to recover. The shared
  // reader already normalizes every invalid shape (missing destHome,
  // unsupported phase, malformed inventory, non-object content) to
  // `{unreadable:true}` — recovery and manual admission now consume the
  // same verdict, so no second, stricter interpretation is needed here.
  if (journal.unreadable === true) {
    return { recovered: false, removedTmp: [], blocked: true };
  }
  if (!samePath(journal.destHome, target)) {
    return { recovered: false, removedTmp: [] };
  }
  // A journal already marked `blocked` persists: recovery must keep blocking
  // until the unresolved transactions reconcile, even across later launches
  // with a valid session present (no auto-start bypass).
  const alreadyBlocked = journal.phase === 'blocked';
  if (journal.phase !== 'copying' && !alreadyBlocked) {
    return { recovered: false, removedTmp: [] };
  }
  if (journal.configTxn) {
    try {
      reconcileConfigFiles(target, journal.configTxn);
      delete journal.configTxn;
    } catch {
      writeJournal(journalPath(journalDir), { ...journal, phase: 'blocked' });
      return { recovered: false, removedTmp: [], blocked: true };
    }
  }
  const allowedOpIds = new Set(Array.isArray(journal.txnIds) ? journal.txnIds : []);
  const allowedTxnDests = (journal.txnDests && typeof journal.txnDests === 'object' && !Array.isArray(journal.txnDests))
    ? journal.txnDests
    : undefined;
  const outcome = reconcileImportTransactionsSync(target, { allowedOpIds, allowedTxnDests });
  return finishRecoveredJournal(journalPath(journalDir), journal, alreadyBlocked, outcome);
}

function importIsCancelled(signal) {
  return Boolean(signal && signal.aborted === true);
}

/**
 * Progress sink shared by the import phases. `onProgress` receives
 * `{ phase, done, total, rel|id|name }` per completed item plus a terminal
 * `done`/`cancelled` event from runImport.
 */
function emitImportProgress(onProgress, event) {
  if (typeof onProgress === 'function') {
    onProgress(event);
  }
}

/**
 * Tag a progress event with the import operation's identity so the renderer
 * can drop events belonging to a stale/earlier run.
 */
function progressOf(opId, event) {
  return { ...event, op: opId };
}

/**
 * A cold DSH list reads titles from session-projection-cache, not the log.
 * Derive a listing hint from the selected log, never copy source storages.
 * Deliberately leave out formatVersion: cachedPredecessorTitle can present
 * this identity-matched hint, but hydration must replay the actual log.
 * The first real checkpoint replaces it. Never replace a local checkpoint.
 * @param {string} home
 * @param {{rel:string, id:string, title:string, cwd:string, createdAt:string, titleSeq?:number, isSeeded?:boolean}} row
 */
function rememberImportedTitle(home, row) {
  const { id, title, titleSeq, cwd, isSeeded } = row;
  const createdAt = Number(row.createdAt);
  if (!title || !cwd || typeof isSeeded !== 'boolean' || !row.createdAt || !Number.isSafeInteger(createdAt)
    || createdAt < 0 || titleSeq === undefined || !Number.isSafeInteger(titleSeq) || titleSeq < 0
    || !/^[a-zA-Z0-9_-]+$/.test(id) || id !== path.basename(row.rel)) return;
  const file = path.join(home, 'storages', 'session_projcache', 'sessions', id + '.json');
  try {
    if (inspectPrivateImportFile(file)) return;
    // session-projection-cache/src/spec.ts (per-record) and session-title/src/index.ts
    const record = { identity: { createdAt, cwd, isSeeded }, rows: { title: { ver: 1, seq: titleSeq, val: title } } };
    writeFileAtomicPrivate(file, JSON.stringify({ version: 7, record }) + '\n');
  } catch {
    // A cache miss never undoes a committed conversation. Opening it rebuilds the row.
  }
}

// Async so each copy yields the event loop: large session dirs and the
// attachments tree no longer stall every main-process IPC, and a cancel
// request can be observed between items. The actual swap is a journaled
// transaction so a crash mid-replace keeps at least one intact copy.
async function copyDirAtomic(from, to, { journalFile } = {}) {
  // Write-ahead inventory: allocate the opId and register it BEFORE staging
  // or any rename — and the registration must SUCCEED before mutation.
  // A crash inside the transaction then leaves an attributable journal; a
  // failed registration is a no-mutation refusal (we do not copy under an
  // operation recovery cannot prove ownership of).
  const opId = nextOpId();
  try {
    registerTxnId(journalFile, opId, to);
  } catch (error) {
    const wrapped = new Error(`transaction-registration-failed: ${error.message || error}`);
    wrapped.needsRecovery = false;
    throw wrapped;
  }
  const result = await replaceDirJournaled(from, to, { opId });
  if (!result.ok) {
    const error = new Error(result.error || 'replace-failed');
    error.needsRecovery = result.needsRecovery === true;
    throw error;
  }
  return result;
}

/**
 * Read the importer-owned transaction inventory from the top-level journal.
 * @param {string} journalFile
 * @returns {{ txnIds: string[], txnDests: Record<string, string> }}
 */
function readTxnInventory(journalFile) {
  try {
    const existing = readImportJournal(path.dirname(journalFile));
    const txnIds = Array.isArray(existing?.txnIds) ? existing.txnIds : [];
    const txnDests = (existing?.txnDests && typeof existing.txnDests === 'object' && !Array.isArray(existing.txnDests))
      ? existing.txnDests
      : {};
    return { txnIds, txnDests };
  } catch {
    return { txnIds: [], txnDests: {} };
  }
}

/**
 * Retry cleanup for transactions registered in this run's `txnDests` whose
 * `.import-txn-<opId>` file is still on disk. Only checks opIds registered
 * by this run, ignoring unrelated historical leftovers in the same parent.
 * @param {string} journalFile
 * @returns {Promise<{ cleanupPending: boolean, txnIds: string[], txnDests: Record<string, string> }>}
 */
async function sweepPendingRunTransactions(journalFile) {
  const { txnIds, txnDests } = readTxnInventory(journalFile);
  const allowedOpIds = new Set(txnIds);
  let cleanupPending = false;
  for (const [opId, dest] of Object.entries(txnDests)) {
    if (!allowedOpIds.has(opId) || typeof dest !== 'string' || !dest) continue;
    const txnFile = txnName(dest, opId);
    if (!fs.existsSync(txnFile)) continue;
    await recoverImportTransactions(dest, { allowedOpIds, allowedTxnDests: txnDests });
    if (fs.existsSync(txnFile)) {
      cleanupPending = true;
    }
  }
  return { cleanupPending, txnIds, txnDests };
}

/**
 * Merge `sourceDir` into the tree at `destDir` without deleting files that
 * exist only at the destination. `overwrite` controls whether a source file
 * replaces a same-path destination file; destination-only entries always
 * survive. The merge is staged and published through the same journaled
 * transaction used for plain replaces.
 */
async function mergeDirJournaled(sourceDir, destDir, { overwrite, journalFile } = {}) {
  const opId = nextOpId();
  // Register (required) before staging/commit for the same write-ahead
  // reason as copyDirAtomic — a failed registration refuses before any
  // staging filesystem operation touches the destination tree.
  try {
    registerTxnId(journalFile, opId, destDir);
  } catch (error) {
    const wrapped = new Error(`transaction-registration-failed: ${error.message || error}`);
    wrapped.needsRecovery = false;
    throw wrapped;
  }
  // The staging boundary must be validated BEFORE the first staging
  // filesystem operation, not only at commit. A destination-home parent that
  // is a junction/symlink would receive staging writes outside the permitted
  // tree during mkdir/cp/overlay — inspect the parent chain up front (an
  // inspection failure must not read as "link-free").
  {
    const destParent = path.dirname(destDir);
    let linkFree = false;
    try {
      linkFree = parentChainIsLinkFree(destParent, path.parse(path.resolve(destParent)).root);
    } catch {
      linkFree = false;
    }
    if (!linkFree) {
      const error = new Error('unsafe-destination-link');
      error.needsRecovery = false;
      throw error;
    }
  }
  let tmp;
  try {
    tmp = beginStaging(destDir, opId);
  } catch (error) {
    const wrapped = Object.assign(error instanceof Error ? error : new Error(String(error)), { needsRecovery: false });
    throw wrapped;
  }
  try {
    // Stage the union: destination first, then overlay source files.
    if (fs.existsSync(destDir)) {
      await fs.promises.cp(destDir, tmp, { recursive: true, verbatimSymlinks: true });
    } else {
      await fs.promises.mkdir(tmp, { recursive: true });
    }
    if (fs.existsSync(sourceDir)) {
      await overlayDir(sourceDir, tmp, { overwrite });
    }
  } catch (error) {
    await abandonStaging(destDir, opId, error, { tmp });
    throw error;
  }
  const result = await commitStagedDir(tmp, destDir, { opId });
  if (!result.ok) {
    const error = new Error(result.error || 'replace-failed');
    error.needsRecovery = result.needsRecovery === true;
    throw error;
  }
}

/**
 * @param {{ deferJournalDone: boolean, journalFile: string, scan: { sourceHome: string, destHome: string }, results: Array<{ status: string } & Record<string, any>>, attachments: string, attachmentsFailed: boolean, needsRecovery: boolean }} params
 * @returns {Promise<{ ok: boolean, cancelled?: boolean, error?: string, sessions: Array<{ status: string } & Record<string, any>>, attachments: string, journal: string, needsRecovery: boolean }>}
 */
async function buildSessionsImportResult({
  deferJournalDone,
  journalFile,
  scan,
  results,
  attachments,
  attachmentsFailed,
  needsRecovery,
}) {
  const baseOk = results.every((row) => row.status !== 'failed') && !attachmentsFailed;
  if (deferJournalDone) {
    return { ok: baseOk, sessions: results, attachments, journal: journalFile, needsRecovery };
  }
  const { cleanupPending, txnIds, txnDests } = await sweepPendingRunTransactions(journalFile);
  const blocked = needsRecovery || cleanupPending;
  const blockedReason = needsRecovery
    ? 'transaction-needs-recovery'
    : (cleanupPending ? 'import-cleanup-pending' : undefined);
  writeJournal(journalFile, {
    phase: blocked ? 'blocked' : 'done',
    ...(blockedReason ? { blockedReason } : {}),
    txnIds,
    txnDests,
    sourceHome: scan.sourceHome,
    destHome: scan.destHome,
    items: results,
    attachments,
  });
  return {
    ok: baseOk && !cleanupPending,
    ...(blockedReason ? { error: blockedReason } : {}),
    sessions: results,
    attachments,
    journal: journalFile,
    needsRecovery,
  };
}

async function importSessions({
  sourceHome,
  destHome: dest,
  selectedRels,
  overwrite = false,
  userDataDir,
  extraSkillDirs,
  agentsSkillsRoot,
  importAttachments,
  scan: providedScan,
  signal,
  onProgress,
  deferJournalDone = false,
} = {}) {
  const scan = providedScan || await scanImportAsync({ sourceHome, destHome: dest, extraSkillDirs, agentsSkillsRoot });
  const chosen = Array.isArray(selectedRels) ? selectedRels : scan.sessions.map((row) => row.rel);
  const journalFile = journalPath(userDataDir || path.join(scan.destHome, '..'));
  const results = [];
  // Initialize an explicit, versioned inventory up front. A journal that
  // carries an (initially empty) `txnIds` array enforces the importer-owned
  // transaction rule — field absence would otherwise be indistinguishable
  // from a legacy journal and disable the inventory restriction.
  writeJournal(journalFile, { phase: 'copying', sourceHome: scan.sourceHome, destHome: scan.destHome, items: [], txnIds: [] });

  const byRel = new Map(scan.sessions.map((row) => [row.rel, row]));
  let cancelled = false;
  let done = 0;
  for (const rel of chosen) {
    // Cancel between items: each copyDirAtomic is all-or-nothing, so a stop
    // here leaves no partial session and the journal stays 'copying' — the
    // next cold start's recoverInterruptedImport can clean up and the user
    // gets the resumable hint.
    if (importIsCancelled(signal)) {
      cancelled = true;
      break;
    }
    if (isUnsafeRel(rel)) {
      results.push({ rel, status: 'rejected', error: 'invalid-path' });
    } else {
      const row = byRel.get(rel);
      if (!row) {
        results.push({ rel, status: 'missing' });
      } else if (row.unsupported || row.mixedEncoding) {
        results.push({ rel, status: 'unsupported' });
      } else if (!overwrite && (row.conflict || fs.existsSync(path.join(scan.destHome, 'sessions', ...rel.split('/'))))) {
        results.push({ rel, status: 'skipped' });
      } else {
        try {
          await copyDirAtomic(row.abs, path.join(scan.destHome, 'sessions', ...rel.split('/')), { journalFile });
          rememberImportedTitle(scan.destHome, row);
          results.push({ rel, status: 'copied' });
        } catch (error) {
          const row0 = { rel, status: 'failed', error: error.message || String(error) };
          if (error.needsRecovery === true) {
            row0.needsRecovery = true;
            results.push(row0);
            // An unresolved transaction must stop every later write, not just
            // this phase: break out of the session loop now.
            break;
          }
          results.push(row0);
        }
      }
    }
    done += 1;
    emitImportProgress(onProgress, { phase: 'sessions', done, total: chosen.length, rel });
  }

  let attachments = 'absent';
  let attachmentsNeedsRecovery = false;
  const shouldCopyAttachments = importAttachments !== false;
  const sourceAttachments = path.join(scan.sourceHome, 'attachments');
  cancelled ||= importIsCancelled(signal);
  // A session transaction that already needs recovery must stop the
  // attachment phase too — checking only the cancel signal here let staging
  // and replacement continue after the destination was left unresolved.
  const sessionsNeedRecovery = results.some((row) => row.needsRecovery === true);
  if (cancelled) {
    return { ok: false, cancelled: true, sessions: results, attachments, journal: journalFile, needsRecovery: sessionsNeedRecovery };
  }
  if (!sessionsNeedRecovery && shouldCopyAttachments && fs.existsSync(sourceAttachments)) {
    emitImportProgress(onProgress, { phase: 'attachments', done: 0, total: 1 });
    try {
      await mergeDirJournaled(sourceAttachments, path.join(scan.destHome, 'attachments'), { overwrite, journalFile });
      attachments = 'copied';
    } catch (error) {
      attachments = `failed:${error.message || String(error)}`;
      if (error.needsRecovery === true) attachmentsNeedsRecovery = true;
    }
    emitImportProgress(onProgress, { phase: 'attachments', done: 1, total: 1 });
  }

  const attachmentsFailed = typeof attachments === 'string' && attachments.startsWith('failed:');
  const needsRecovery = attachmentsNeedsRecovery || sessionsNeedRecovery;
  // runImport() commits the journal only after every phase lands; an
  // interrupted later phase must remain recoverable instead of looking done.
  // An unresolved transaction or pending cleanup is reported `blocked`, never
  // `done` — even on the standalone importSessions() path.
  return buildSessionsImportResult({
    deferJournalDone,
    journalFile,
    scan,
    results,
    attachments,
    attachmentsFailed,
    needsRecovery,
  });
}

/** @param {{sourceHome?:string, destHome?:string, selectedNames?:string[], overwrite?:boolean,
 *   installPlugin?:(spec:string)=>Promise<{ok:boolean,error?:string}>|{ok:boolean,error?:string},
 *   scan?:{plugins:ReturnType<typeof pluginCandidates>}, signal?:AbortSignal, onProgress?:Function|null,
 *   extraSkillDirs?:string[], agentsSkillsRoot?:string}} [options]
 */
async function importPlugins({
  sourceHome,
  destHome: dest,
  selectedNames,
  overwrite = false,
  installPlugin,
  extraSkillDirs,
  agentsSkillsRoot,
  scan: providedScan,
  signal,
  onProgress,
} = {}) {
  const scan = providedScan || await scanImportAsync({ sourceHome, destHome: dest, extraSkillDirs, agentsSkillsRoot });
  /** @type {ReturnType<typeof pluginCandidates>} */
  const candidates = scan.plugins;
  const chosen = new Set(
    Array.isArray(selectedNames)
      ? selectedNames
      : candidates.filter(row => !row.skipped).map(row => row.name),
  );
  const rows = new Map(candidates.map(row => [row.name, row]));
  const results = [];
  for (const name of chosen) {
    if (importIsCancelled(signal)) break;
    const row = rows.get(name);
    if (!row) {
      results.push({ name, status: 'failed', error: 'missing-from-source' });
    } else if (row.skipped) {
      results.push({ name, status: 'skipped', reason: row.reason });
    } else if (row.targetUnreadable) {
      results.push({ name, status: 'failed', error: 'target-profile-unreadable' });
    } else if (row.alreadyInstalled && !overwrite) {
      results.push({ name, status: 'skipped', reason: 'installed' });
    } else {
      const spec = pluginReinstallSpec(name, row.spec);
      if (spec === null) {
        results.push({ name, status: 'skipped', reason: 'unsupported' });
      } else if (typeof installPlugin !== 'function') {
        results.push({ name, status: 'failed', error: 'missing-installer' });
      } else {
        try {
          const installed = await installPlugin(spec);
          results.push(installed?.ok === true
            ? { name, status: 'installed' }
            : { name, status: 'failed', error: installed?.error || 'installer-no-result' });
        } catch (error) {
          results.push({ name, status: 'failed', error: error instanceof Error ? error.message : String(error) });
        }
      }
    }
    emitImportProgress(onProgress, { phase: 'plugins', done: results.length, total: chosen.size, name });
  }
  const ok = results.every((row) => row.status !== 'failed');
  return { ok, plugins: results, ...(results.some(r => r.error === 'missing-installer') ? { error: 'missing-installer' } : {}) };
}

function destNameFromSkillId(id) {
  const text = String(id || '');
  const idx = text.indexOf(':');
  return idx === -1 ? text : text.slice(idx + 1);
}

async function importSkills({ scan, selectedIds, overwrite, signal, onProgress, journalFile }) {
  const chosen = Array.isArray(selectedIds) ? selectedIds : [];
  const byId = new Map((scan.skills || []).map((row) => [row.id, row]));
  const results = [];
  let done = 0;
  // Reject ambiguous selections before any write: two distinct source roots
  // may not target the same destName in one run regardless of `overwrite`.
  {
    const byDest = new Map();
    for (const id of chosen) {
      const row = byId.get(id);
      if (!row) continue;
      const key = process.platform === 'win32' ? row.destName.toLowerCase() : row.destName;
      if (!byDest.has(key)) byDest.set(key, []);
      byDest.get(key).push(id);
    }
    const ambiguous = [...byDest.entries()].filter(([, ids]) => new Set(ids).size > 1);
    if (ambiguous.length) {
      for (const [, ids] of ambiguous) {
        for (const id of ids) {
          results.push({ id, status: 'failed', error: 'ambiguous-destination', peers: ids });
        }
      }
      return results;
    }
  }
  for (const id of chosen) {
    if (importIsCancelled(signal)) {
      break;
    }
    const destName = destNameFromSkillId(id);
    if (isUnsafeRel(destName)) {
      results.push({ id, status: 'rejected', error: 'invalid-path' });
    } else {
      const row = byId.get(id);
      if (!row) {
        results.push({ id, status: 'missing' });
      } else if (!(scan.skillRoots || []).some((root) => isInside(root, row.abs)) || isUnsafeRel(row.destName)) {
        results.push({ id, status: 'rejected', error: 'invalid-path' });
      } else if (row.conflict && !overwrite) {
        results.push({ id, status: 'skipped' });
      } else {
        // The conflict verdict above is scan-time. Re-check the live
        // destination right before writing so a directory that appeared
        // since the scan is skipped rather than silently overwritten.
        const liveDest = path.join(scan.destHome, 'skills', row.destName);
        if (fs.existsSync(liveDest) && !overwrite) {
          results.push({ id, status: 'skipped' });
          done += 1;
          emitImportProgress(onProgress, { phase: 'skills', done, total: chosen.length, id });
          continue;
        }
        try {
          await copyDirAtomic(row.abs, path.join(scan.destHome, 'skills', row.destName), { journalFile });
          results.push({ id, status: 'copied' });
        } catch (error) {
          const rec = { id, status: 'failed', error: error.message || String(error) };
          if (error.needsRecovery === true) {
            rec.needsRecovery = true;
            results.push(rec);
            break;
          }
          results.push(rec);
        }
      }
    }
    done += 1;
    emitImportProgress(onProgress, { phase: 'skills', done, total: chosen.length, id });
  }
  results.needsRecovery = results.some((row) => row.needsRecovery === true);
  return results;
}

/** Copy selected agent preset directories into dest `.agent-presets/` (conflict-skip). */
async function importPresets({ scan, selectedIds, overwrite, signal, onProgress, journalFile }) {
  const chosen = Array.isArray(selectedIds) ? selectedIds : [];
  const byId = new Map((scan.presets || []).map((row) => [row.id, row]));
  const results = [];
  let done = 0;
  for (const id of chosen) {
    if (importIsCancelled(signal)) {
      break;
    }
    if (isUnsafeRel(id) || !PRESET_ID.test(String(id || ''))) {
      results.push({ id, status: 'rejected', error: 'invalid-path' });
    } else {
      const row = byId.get(id);
      if (!row) {
        results.push({ id, status: 'missing' });
      } else if (row.broken) {
        results.push({ id, status: 'unsupported' });
      } else if (!isInside(path.join(scan.sourceHome, AGENT_PRESETS_DIR), row.abs)) {
        results.push({ id, status: 'rejected', error: 'invalid-path' });
      } else if (row.conflict && !overwrite) {
        results.push({ id, status: 'skipped' });
      } else {
        try {
          await copyDirAtomic(row.abs, path.join(scan.destHome, AGENT_PRESETS_DIR, id), { journalFile });
          results.push({ id, status: 'copied' });
        } catch (error) {
          const rec = { id, status: 'failed', error: error.message || String(error) };
          if (error.needsRecovery === true) {
            rec.needsRecovery = true;
            results.push(rec);
            break;
          }
          results.push(rec);
        }
      }
    }
    done += 1;
    emitImportProgress(onProgress, { phase: 'presets', done, total: chosen.length, id });
  }
  results.needsRecovery = results.some((row) => row.needsRecovery === true);
  return results;
}

/** @param {ConfigSelection} options @returns {ConfigItem[]} */
function importMcp({ scan, selectedIds, overwrite, changes }) {
  const chosen = Array.isArray(selectedIds) ? selectedIds : [];
  /** @type {ConfigItem[]} */
  const results = [];
  if (!chosen.length) {
    return results;
  }
  const sourceServers = IDE_PRESET_IDS.includes(scan.sourcePreset)
    ? scanIdePreset(scan.sourcePreset, scan._ideOptions || {}).records.map((item) => item.record)
    : readMcpServers(scan.sourceHome, { strict: true });
  const destFile = path.join(scan.destHome, MCP_FILE);
  inspectPrivateImportFile(destFile);
  const destServers = readMcpServers(scan.destHome, { strict: true });
  const destById = new Map(destServers.map((row) => [String(row.id), row]));
  let changed = false;
  for (const id of chosen) {
    const record = sourceServers.find((row) => String(row.id) === String(id));
    if (!record) {
      results.push({ id, status: 'missing' });
      continue;
    }
    if (destById.has(String(id)) && !overwrite) {
      results.push({ id, status: 'skipped' });
      continue;
    }
    destById.set(String(id), record);
    changed = true;
    results.push({ id, status: 'copied' });
  }
  if (changed) {
    changes.set(destFile, dumpMcpServersYaml([...destById.values()]));
  }
  return results;
}

/**
 * @typedef {{id:string, status:string, error?:string}} ConfigItem
 * @typedef {{sourceHome:string, destHome:string, sourcePreset:string, _ideOptions?:Record<string,unknown>}} ConfigSource
 * @typedef {{scan:ConfigSource, selectedIds:string[], overwrite:boolean, changes:Map<string,string>}} ConfigSelection
 * @typedef {{mcp:ConfigItem[],settings:ConfigItem[],credentials:{ref:string,status:string}[],needsRecovery:boolean,configTxn?:import('./import-config-transaction').ConfigTxn}} ConfigResult
 */

/**
 * MCP, instructions, provider settings and their selected refs are one
 * configuration. Do not publish a partial group or undo independent imports.
 * @param {{scan:ConfigSource, selectedMcpIds:string[], selectedSettingIds:string[], overwrite:boolean, journalFile:string}} options
 * @returns {ConfigResult}
 */
function importConfiguration({ scan, selectedMcpIds, selectedSettingIds, overwrite, journalFile }) {
  const changes = new Map();
  /** @type {ConfigResult} */
  const outcome = { mcp: [], settings: [], credentials: [], needsRecovery: false };
  if (!selectedMcpIds.length && !selectedSettingIds.length) return outcome;
  try {
    outcome.mcp = importMcp({ scan, selectedIds: selectedMcpIds, overwrite, changes });
    Object.assign(outcome, importSettings({ scan, selectedIds: selectedSettingIds, overwrite, changes }));
    if (!changes.size) return outcome;
    const journal = readImportJournal(path.dirname(journalFile));
    if (!journal || journal.phase !== 'copying' || !samePath(journal.destHome, scan.destHome)) {
      throw new Error('invalid-import-journal');
    }
    publishConfigFiles(scan.destHome, changes, configTxn => {
      writeJournal(journalFile, { ...journal, configTxn });
    });
  } catch (error) {
    // YAML exceptions may include entire lines of private configuration.
    const message = error instanceof YAML.YAMLParseError ? 'invalid-mcp-yaml'
      : error instanceof Error ? error.message : String(error);
    /** @param {string} id */
    const failed = id => ({ id, status: 'failed', error: message });
    if (!outcome.mcp.length) outcome.mcp = selectedMcpIds.map(failed);
    if (!outcome.settings.length) outcome.settings = selectedSettingIds.map(failed);
    const txn = error instanceof Error && 'configTxn' in error ? error.configTxn : null;
    const committed = validConfigTxn(txn) && txn.phase === 'committed';
    for (const row of [...outcome.mcp, ...outcome.settings, ...outcome.credentials]) {
      if (row.status === 'copied' && !committed) Object.assign(row, { status: 'failed', error: message });
    }
    if (validConfigTxn(txn)) {
      outcome.needsRecovery = true;
      outcome.configTxn = txn;
    }
  }
  return outcome;
}

async function runImport(options = {}) {
  // Preflight, progress and the write phase share the same selection.
  /** @param {unknown} ids @returns {string[]} */
  const unique = (ids) => [...new Set(Array.isArray(ids) ? ids : [])];
  const selectedRels = unique(options.selectedRels);
  const selectedSkillIds = unique(options.selectedSkillIds);
  const selectedPluginNames = unique(options.selectedPluginNames);
  const selectedMcpIds = unique(options.selectedMcpIds);
  const selectedSettingIds = unique(options.selectedSettingIds);
  const selectedPresetIds = unique(options.selectedPresetIds);
  const importAttachments = options.importAttachments === true;
  const empty = selectedRels.length === 0
    && selectedSkillIds.length === 0
    && selectedPluginNames.length === 0
    && selectedMcpIds.length === 0
    && selectedSettingIds.length === 0
    && selectedPresetIds.length === 0
    && !importAttachments;
  const scan = await scanImportAsync(options);
  const journalFile = journalPath(options.userDataDir || path.join(scan.destHome, '..'));
  const signal = options.signal;
  const opId = typeof options.opId === 'string' && options.opId ? options.opId : nextOpId();
  const rawProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  // Every progress event carries this run's identity; a renderer can drop an
  // event whose `op` does not match the operation it is currently tracking.
  const onProgress = rawProgress ? (event) => rawProgress(progressOf(opId, event)) : null;
  if (empty) {
    emitImportProgress(onProgress, { phase: 'done', done: 0, total: 0 });
    return {
      ok: true,
      empty: true,
      sessions: [],
      skills: [],
      plugins: [],
      mcp: [],
      settings: [],
      credentials: [],
      presets: [],
      attachments: 'absent',
      journal: journalFile,
      opId,
    };
  }

  // R5: preflight skill-destination ambiguity BEFORE any phase writes —
  // sessions/attachments must not land while the selected skill set would be
  // rejected. Two distinct source roots targeting the same destName are
  // ambiguous regardless of `overwrite`.
  {
    const byId0 = new Map((scan.skills || []).map((row) => [row.id, row]));
    const byDest0 = new Map();
    for (const id of new Set(selectedSkillIds)) {
      const row = byId0.get(id);
      if (!row) continue;
      const key = process.platform === 'win32' ? row.destName.toLowerCase() : row.destName;
      if (!byDest0.has(key)) byDest0.set(key, []);
      if (!byDest0.get(key).includes(id)) byDest0.get(key).push(id);
    }
    const ambiguous0 = [...byDest0.entries()].filter(([, ids]) => ids.length > 1);
    if (ambiguous0.length) {
      const skillResults = [];
      for (const [, ids] of ambiguous0) {
        for (const id of ids) {
          skillResults.push({ id, status: 'failed', error: 'ambiguous-destination', peers: ids });
        }
      }
      // No journal entry: the selection was rejected in preflight before any
      // write, so there is nothing to recover and nothing to mark done.
      return {
        ok: false,
        empty: false,
        error: 'ambiguous-destination',
        sessions: [],
        skills: skillResults,
        plugins: [],
        mcp: [],
        settings: [],
        credentials: [],
        presets: [],
        attachments: 'absent',
        journal: journalFile,
        opId,
      };
    }
  }

  // One scan feeds every phase; the importers used to rescan the source each.
  const sessions = await importSessions({
    ...options,
    scan,
    selectedRels,
    importAttachments,
    signal,
    onProgress,
    deferJournalDone: true,
  });
  // R1: a transaction that needs recovery must stop every later mutation
  // phase — continuing plugins/settings/presets after a dest tree is left
  // unresolved would write `done` over an unresolved filesystem state and
  // then bypass recovery on next launch. Latch the flag after EVERY phase so
  // a skill/preset failure stops the phases that follow it too, not only the
  // ones after sessions.
  let recoverySoFar = sessions.needsRecovery === true;

  const skills = (importIsCancelled(signal) || recoverySoFar)
    ? []
    : await importSkills({ scan, selectedIds: selectedSkillIds, overwrite: options.overwrite === true, signal, onProgress, journalFile });
  recoverySoFar = recoverySoFar || skills.needsRecovery === true;
  const plugins = (importIsCancelled(signal) || recoverySoFar)
    ? { ok: true, plugins: [] }
    : await importPlugins({
      ...options,
      scan,
      selectedNames: selectedPluginNames,
      signal,
      onProgress,
    });
  /** @type {ConfigResult} */
  const settingsOutcome = (importIsCancelled(signal) || recoverySoFar)
    ? { mcp: [], settings: [], credentials: [], needsRecovery: false }
    : await withUserPatchLock(path.join(scan.destHome, 'profiles', 'web'), () =>
      importConfiguration({ scan, selectedMcpIds, selectedSettingIds, overwrite: options.overwrite === true, journalFile }));
  const mcp = settingsOutcome.mcp;
  recoverySoFar = recoverySoFar || settingsOutcome.needsRecovery;
  const presets = (importIsCancelled(signal) || recoverySoFar)
    ? []
    : await importPresets({ scan, selectedIds: selectedPresetIds, overwrite: options.overwrite === true, signal, onProgress, journalFile });
  recoverySoFar = recoverySoFar || presets.needsRecovery === true;

  // Combine recovery flags from every mutating phase, then give any leftover
  // per-operation transactions from this run one final cleanup pass before
  // deciding between blocked, cancelled, and done.
  const needsRecovery = recoverySoFar
    || skills.needsRecovery === true
    || presets.needsRecovery === true;
  const {
    cleanupPending,
    txnIds: priorTxnIds,
    txnDests: priorTxnDests,
  } = await sweepPendingRunTransactions(journalFile);

  if (needsRecovery || cleanupPending) {
    const blockedReason = needsRecovery ? 'transaction-needs-recovery' : 'import-cleanup-pending';
    // Leave a persistent blocked journal the cold-start gate and every
    // direct start path must honor. Never record `done` here — that would
    // read as "settled" and let recovery be skipped.
    writeJournal(journalFile, {
      phase: 'blocked',
      configTxn: settingsOutcome.configTxn,
      txnIds: priorTxnIds,
      txnDests: priorTxnDests,
      sourceHome: scan.sourceHome,
      destHome: scan.destHome,
      blockedReason,
      sessions: sessions.sessions,
      skills,
      presets,
      attachments: sessions.attachments,
      blockedAt: new Date().toISOString(),
    });
    emitImportProgress(onProgress, { phase: 'blocked', done: 0, total: 0 });
    return {
      ok: false,
      empty: false,
      needsRecovery,
      error: blockedReason,
      sessions: sessions.sessions,
      skills,
      plugins: plugins.plugins,
      mcp,
      settings: settingsOutcome.settings,
      credentials: settingsOutcome.credentials,
      presets,
      attachments: sessions.attachments,
      journal: journalFile,
      opId,
    };
  }
  const cancelled = sessions.cancelled === true || importIsCancelled(signal);
  if (cancelled) {
    emitImportProgress(onProgress, { phase: 'cancelled', done: 0, total: 0 });
    return {
      ok: false,
      cancelled: true,
      empty: false,
      sessions: sessions.sessions,
      skills,
      plugins: plugins.plugins,
      mcp,
      settings: settingsOutcome.settings,
      credentials: settingsOutcome.credentials,
      presets,
      attachments: sessions.attachments,
      journal: journalFile,
      opId,
    };
  }
  writeJournal(journalFile, {
    phase: 'done',
    sourceHome: scan.sourceHome,
    destHome: scan.destHome,
    sessions: sessions.sessions,
    skills,
    plugins: plugins.plugins,
    mcp,
    settings: settingsOutcome.settings,
    credentials: settingsOutcome.credentials,
    presets,
    attachments: sessions.attachments,
  });
  const ok = sessions.ok
    && plugins.ok
    && skills.every((row) => row.status !== 'failed')
    && mcp.every((row) => row.status !== 'failed')
    && settingsOutcome.settings.every((row) => row.status !== 'failed')
    && settingsOutcome.credentials.every((row) => row.status !== 'failed')
    && presets.every((row) => row.status !== 'failed');
  emitImportProgress(onProgress, { phase: 'done', done: 1, total: 1 });
  return {
    ok,
    empty: false,
    sessions: sessions.sessions,
    skills,
    plugins: plugins.plugins,
    mcp,
    settings: settingsOutcome.settings,
    credentials: settingsOutcome.credentials,
    presets,
    attachments: sessions.attachments,
    journal: journalFile,
    opId,
  };
}

module.exports = {
  scanImport,
  scanImportAsync,
  shouldHoldForImport,
  probeImportHold,
  importSessions,
  importPlugins,
  pluginReinstallSpec,
  recoverInterruptedImport,
  readImportJournal,
  journalIsBlocked,
  runImport,
  journalPath,
  readMcpServers,
  dumpMcpServersYaml,
  writeFileAtomicPrivate,
  inspectPrivateImportFile,
};
