const fs = require('node:fs');
const path = require('node:path');
const { getDesktopDshHome } = require('../shared/dsh-home');

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,100}$/;

const REGISTRY_STAMP_REL_PATHS = [
  ['storages', 'workspace.json'],
  ['projects'],
  ['project-worktrees'],
  ['storages', 'whale_project_local', 'projects'],
  ['storages', 'whale_project_local.json'],
];

/**
 * @param {string} resolved
 * @returns {string}
 */
function identityKey(resolved) {
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * @returns {string}
 */
function dshHome() {
  return getDesktopDshHome();
}

/**
 * Paths persisted by `dsh-workspace` under `$DSH_HOME/storages/workspace.json`.
 * Missing, unreadable, or malformed files yield an empty list rather than
 * disabling the boot workspace.
 * @param {string} [homeDir] - harness home; defaults to the desktop DSH home.
 * @returns {string[]} registered workspace paths.
 */
function readHarnessRegisteredWorkspacePaths(homeDir = dshHome()) {
  const file = path.join(homeDir, 'storages', 'workspace.json');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  let document;
  try {
    document = JSON.parse(text);
  } catch {
    return [];
  }
  if (typeof document !== 'object' || document === null) return [];
  const unit = document.unit;
  if (typeof unit !== 'object' || unit === null || unit.name !== 'workspace') {
    return [];
  }
  const tables = document.tables;
  if (typeof tables !== 'object' || tables === null) return [];
  const records = tables.workspaces;
  if (typeof records !== 'object' || records === null || Array.isArray(records)) {
    return [];
  }
  /** @type {string[]} */
  const paths = [];
  for (const record of Object.values(records)) {
    if (typeof record !== 'object' || record === null) continue;
    if (typeof record.path === 'string' && record.path.trim() !== '') {
      paths.push(record.path);
    }
  }
  return paths;
}

/**
 * @param {string} parentReal
 * @param {string} segment
 * @returns {string | null}
 */
function safeChild(parentReal, segment) {
  const current = path.join(parentReal, segment);
  try {
    if (fs.lstatSync(current).isSymbolicLink()
      || identityKey(fs.realpathSync.native(current)) !== identityKey(current)) return null;
  } catch {
    return null;
  }
  return current;
}

/**
 * @param {string} filePath
 * @returns {Record<string, unknown> | null}
 */
function readJsonObject(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * @param {Record<string, unknown>} doc
 * @returns {string | null}
 */
function resolveV2ProjectWorkspace(doc) {
  if (typeof doc.workspace !== 'string' || !doc.workspace.trim()) return null;
  try {
    const real = fs.realpathSync.native(path.resolve(doc.workspace));
    return fs.statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/**
 * @param {Record<string, unknown>} doc
 * @param {string | null} worktreesDir
 * @param {string} projectId
 * @param {(candidate: string) => void} pushUnique
 */
function collectV2TaskExecutionPaths(doc, worktreesDir, projectId, pushUnique) {
  const tasks = Array.isArray(doc?.tasks) ? doc.tasks : [];
  if (tasks.length === 0 || !worktreesDir) return;
  /** @type {string | null | undefined} */
  let projectWorktreeDir;
  for (const task of tasks) {
    const taskId = typeof task?.id === 'string' ? task.id : '';
    if (!SAFE_ID_RE.test(taskId)) continue;
    if (typeof task?.worktreePath !== 'string' || !task.worktreePath.trim()) continue;
    if (projectWorktreeDir === undefined) {
      projectWorktreeDir = safeChild(worktreesDir, projectId);
    }
    if (!projectWorktreeDir) return;
    const cwd = safeChild(projectWorktreeDir, taskId);
    if (!cwd) continue;
    try {
      const declaredReal = fs.realpathSync.native(path.resolve(task.worktreePath));
      if (identityKey(declaredReal) === identityKey(cwd) && fs.statSync(cwd).isDirectory()) {
        pushUnique(cwd);
      }
    } catch { /* Missing or moved worktree grants no authority. */ }
  }
}

/**
 * @param {Record<string, unknown>} record
 * @param {string} projectId
 * @param {string} workstreamId
 * @param {string} cwd
 * @returns {boolean}
 */
function isValidLegacyReceipt(record, projectId, workstreamId, cwd) {
  return record.projectId === projectId
    && record.workstreamId === workstreamId
    && record.ownership === 'project'
    && record.mode === 'worktree'
    && record.state === 'ready'
    && typeof record.receipt === 'string'
    && Boolean(record.receipt)
    && typeof record.canonicalPath === 'string'
    && identityKey(record.canonicalPath) === identityKey(cwd)
    && record.directoryIdentity === identityKey(cwd);
}

/**
 * @param {string} projectDir
 * @param {string | null} worktreesDir
 * @param {string} projectId
 * @param {(candidate: string) => void} pushUnique
 */
function collectLegacyProjectExecutionPaths(projectDir, worktreesDir, projectId, pushUnique) {
  if (!worktreesDir) return;
  const internalDir = safeChild(projectDir, 'internal');
  if (!internalDir) return;
  const bindings = safeChild(internalDir, 'desktop-workspaces');
  if (!bindings) return;
  let files;
  try { files = fs.readdirSync(bindings); } catch { return; }
  /** @type {string | null | undefined} */
  let projectWorktreeDir;
  for (const filename of files) {
    const workstreamId = filename.replace(/\.json$/, '');
    if (filename !== `${workstreamId}.json` || !SAFE_ID_RE.test(workstreamId)) continue;
    const file = safeChild(bindings, filename);
    if (!file) continue;
    if (projectWorktreeDir === undefined) {
      projectWorktreeDir = safeChild(worktreesDir, projectId);
    }
    if (!projectWorktreeDir) return;
    const cwd = safeChild(projectWorktreeDir, workstreamId);
    if (!cwd) continue;
    try {
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!record || typeof record !== 'object') continue;
      if (!isValidLegacyReceipt(record, projectId, workstreamId, cwd)) continue;
      if (!fs.statSync(cwd).isDirectory()) continue;
      pushUnique(cwd);
    } catch { /* An unavailable or invalid receipt grants no authority. */ }
  }
}

/**
 * @param {{
 *   projectDir: string,
 *   worktreesDir: string | null,
 *   projectId: string,
 *   includeWorkspaces: boolean,
 *   includeExecution: boolean,
 *   v2WorkspacePaths: string[],
 *   pushUniqueExecution: (candidate: string) => void,
 * }} params
 */
function scanSingleProjectDir({
  projectDir,
  worktreesDir,
  projectId,
  includeWorkspaces,
  includeExecution,
  v2WorkspacePaths,
  pushUniqueExecution,
}) {
  const projectFile = safeChild(projectDir, 'project.json');
  const doc = projectFile ? readJsonObject(projectFile) : null;
  if (doc) {
    if (includeWorkspaces) {
      const workspace = resolveV2ProjectWorkspace(doc);
      if (workspace) v2WorkspacePaths.push(workspace);
    }
    if (includeExecution) {
      collectV2TaskExecutionPaths(doc, worktreesDir, projectId, pushUniqueExecution);
    }
  }
  if (includeExecution) {
    collectLegacyProjectExecutionPaths(projectDir, worktreesDir, projectId, pushUniqueExecution);
  }
}

/**
 * Single-pass scan of `$DSH_HOME/projects/` so each v2 `project.json` is read
 * and parsed once per cache miss for both project workspaces and task worktrees.
 * @param {string} [homeDir]
 * @param {{ includeWorkspaces?: boolean, includeExecution?: boolean }} [options]
 * @returns {{ v2WorkspacePaths: string[], executionPaths: string[] }}
 */
function scanProjectsDirectory(homeDir = dshHome(), {
  includeWorkspaces = true,
  includeExecution = true,
} = {}) {
  /** @type {string[]} */
  const v2WorkspacePaths = [];
  /** @type {string[]} */
  const executionPaths = [];
  let realHome;
  try { realHome = fs.realpathSync.native(homeDir); } catch { return { v2WorkspacePaths, executionPaths }; }
  const projectsDir = safeChild(realHome, 'projects');
  if (!projectsDir) return { v2WorkspacePaths, executionPaths };
  let projectIds;
  try { projectIds = fs.readdirSync(projectsDir); } catch { return { v2WorkspacePaths, executionPaths }; }
  const worktreesDir = includeExecution ? safeChild(realHome, 'project-worktrees') : null;
  /** @type {Set<string>} */
  const seenExecution = new Set();
  /** @param {string} candidate */
  const pushUniqueExecution = (candidate) => {
    const key = identityKey(candidate);
    if (!seenExecution.has(key)) {
      seenExecution.add(key);
      executionPaths.push(candidate);
    }
  };
  for (const projectId of projectIds) {
    if (!SAFE_ID_RE.test(projectId)) continue;
    const projectDir = safeChild(projectsDir, projectId);
    if (!projectDir) continue;
    scanSingleProjectDir({
      projectDir,
      worktreesDir,
      projectId,
      includeWorkspaces,
      includeExecution,
      v2WorkspacePaths,
      pushUniqueExecution,
    });
  }
  return { v2WorkspacePaths, executionPaths };
}

/**
 * App-created worktrees are execution directories, not user Workspace rows.
 * Only exact ready receipts beneath the desktop home add a root; neither the
 * Project store nor a receipt-supplied arbitrary path becomes authorized.
 * @param {string} [homeDir]
 * @returns {string[]}
 */
function readProjectExecutionPaths(homeDir = dshHome()) {
  return scanProjectsDirectory(homeDir, {
    includeWorkspaces: false,
    includeExecution: true,
  }).executionPaths;
}

/**
 * @param {unknown} projects
 * @returns {string[]}
 */
function verifiedProjectPaths(projects) {
  if (!Array.isArray(projects)) return [];
  return projects.flatMap(project => {
    if (!project || !['ready', 'archived'].includes(project.lifecycle) || typeof project.canonicalWorkingDirectory !== 'string') return [];
    try {
      const real = fs.realpathSync.native(project.canonicalWorkingDirectory);
      return identityKey(real) === project.directoryIdentity && identityKey(real) === identityKey(project.canonicalWorkingDirectory) ? [real] : [];
    } catch { return []; }
  });
}

/**
 * @param {string} homeDir
 * @returns {unknown[] | null}
 */
function readPerRecordProjects(homeDir) {
  const dir = path.join(homeDir, 'storages', 'whale_project_local', 'projects');
  let names;
  try { names = fs.readdirSync(dir); } catch { return null; }
  /** @type {unknown[]} */
  const projects = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const doc = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (doc?.version === 1 && doc.record && typeof doc.record === 'object') projects.push(doc.record);
    } catch { /* One malformed record file never disables other registered projects. */ }
  }
  return projects;
}

/**
 * @param {string} homeDir
 * @returns {string[]}
 */
function readLegacyProjectRegisteredPaths(homeDir) {
  const perRecord = readPerRecordProjects(homeDir);
  if (perRecord !== null) {
    return verifiedProjectPaths(perRecord);
  }
  try {
    const file = path.join(homeDir, 'storages', 'whale_project_local.json');
    const document = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (document.unit?.name === 'whale_project_local') {
      return verifiedProjectPaths(document.tables?.state?.catalog?.projects);
    }
  } catch { /* No legacy single-file project catalog. */ }
  return [];
}

/**
 * Project selections are registered roots without creating ordinary Workspace rows.
 * @param {string} [homeDir]
 * @returns {string[]}
 */
function readProjectRegisteredPaths(homeDir = dshHome()) {
  const { v2WorkspacePaths } = scanProjectsDirectory(homeDir, {
    includeWorkspaces: true,
    includeExecution: false,
  });
  const roots = [...v2WorkspacePaths, ...readLegacyProjectRegisteredPaths(homeDir)];
  /** @type {Set<string>} */
  const seen = new Set();
  return roots.filter(root => {
    const key = identityKey(root);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * @param {string} targetPath
 * @returns {string}
 */
function statStamp(targetPath) {
  try {
    const st = fs.statSync(targetPath, { bigint: true });
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error)?.code || 'ERR';
    return `missing:${code}`;
  }
}

/**
 * @param {string | null | undefined} homeDir
 * @returns {string}
 */
function computeRegistryStamp(homeDir) {
  if (!homeDir) return 'no-home';
  return REGISTRY_STAMP_REL_PATHS
    .map((parts) => statStamp(path.join(homeDir, ...parts)))
    .join('|');
}

module.exports = {
  computeRegistryStamp,
  readHarnessRegisteredWorkspacePaths,
  readLegacyProjectRegisteredPaths,
  readProjectExecutionPaths,
  readProjectRegisteredPaths,
  scanProjectsDirectory,
};
