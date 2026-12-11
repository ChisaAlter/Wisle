/**
 * Worker handoff context loading and non-worktree baseline/concurrency tracking
 * for `runner.js`.
 */
import { workerIsLive } from './schema.js';

/** @param {any} entry */
export function normalizeWritePathRule(entry) {
  const norm = String(entry || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

/** @param {any} pathsA @param {any} pathsB */
export function areWritePathsDisjoint(pathsA, pathsB) {
  const a = Array.isArray(pathsA) ? pathsA.map(normalizeWritePathRule).filter(Boolean) : [];
  const b = Array.isArray(pathsB) ? pathsB.map(normalizeWritePathRule).filter(Boolean) : [];
  if (a.length === 0 || b.length === 0) return false;
  for (const left of a) {
    for (const right of b) {
      if (left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`)) {
        return false;
      }
    }
  }
  return true;
}

/** @param {any} library @param {any} project */
async function indexArtifactsByTaskId(library, project) {
  /** @type {Map<string, string[]>} */
  const map = new Map();
  if (!library) return map;
  try {
    const lib = await library.readLibrary(project);
    for (const entry of lib?.artifacts || []) {
      const rel = entry?.taskId ? entry.relativePath || entry.title : '';
      if (!rel) continue;
      if (!map.has(entry.taskId)) map.set(entry.taskId, []);
      map.get(entry.taskId)?.push(rel);
    }
  } catch {
    return new Map();
  }
  return map;
}

/**
 * Load Project Library index text and resolved upstream dependency summaries/artifacts
 * for injection into a fresh worker prompt.
 * @param {any} library
 * @param {any} project
 * @param {any} task
 */
export async function loadWorkerHandoffContext(library, project, task) {
  const libraryIndexText = library ? library.libraryIndexSync(project.id) : '';
  const depIds = Array.isArray(task?.dependsOn) ? task.dependsOn : [];
  if (depIds.length === 0) {
    return { libraryIndexText, upstreamDependencies: [] };
  }
  const artifactsByTaskId = await indexArtifactsByTaskId(library, project);
  const taskById = new Map((project.tasks || []).map(/** @param {any} candidate */ (candidate) => [candidate.id, candidate]));
  const upstreamDependencies = [];
  for (const depId of depIds) {
    const depTask = taskById.get(depId);
    if (!depTask) continue;
    upstreamDependencies.push({
      id: depTask.id,
      title: depTask.title,
      status: depTask.status,
      branch: depTask.branch || '',
      output: depTask.output || '',
      artifacts: artifactsByTaskId.get(depTask.id) || [],
    });
  }
  return { libraryIndexText, upstreamDependencies };
}

/**
 * Tracks active non-worktree runs to preserve dispatch-time dirty baselines and
 * detect concurrent non-worktree workers without disjoint `writePaths`.
 * @param {(projectId: string, taskId: string) => string} taskKey
 */
export function createNonWorktreeRunTracker(taskKey) {
  /** @type {Map<string, { projectId: string, taskId: string, baselinePaths: Set<string> | null, writePaths: string[], concurrentConflict: boolean }>} */
  const runs = new Map();

  /** @param {any} project @param {any} task @param {Set<string> | null | undefined} baselinePaths */
  function register(project, task, baselinePaths) {
    const key = taskKey(project.id, task.id);
    const writePaths = Array.isArray(task.writePaths) ? [...task.writePaths] : [];
    let concurrentConflict = false;

    for (const [otherKey, other] of runs.entries()) {
      if (otherKey === key || other.projectId !== project.id) continue;
      if (!areWritePathsDisjoint(writePaths, other.writePaths)) {
        concurrentConflict = true;
        other.concurrentConflict = true;
      }
    }
    for (const candidate of project.tasks || []) {
      if (!candidate || candidate.id === task.id) continue;
      if (!workerIsLive(candidate) || candidate.worktreePath) continue;
      if (!areWritePathsDisjoint(writePaths, candidate.writePaths)) {
        concurrentConflict = true;
      }
    }

    runs.set(key, {
      projectId: project.id,
      taskId: task.id,
      baselinePaths: baselinePaths instanceof Set ? baselinePaths : null,
      writePaths,
      concurrentConflict,
    });
  }

  /** @param {string} key */
  function consume(key) {
    const entry = runs.get(key) || null;
    if (entry) runs.delete(key);
    return entry
      ? { baselinePaths: entry.baselinePaths, concurrentConflict: entry.concurrentConflict }
      : null;
  }

  /** @param {string} key */
  function remove(key) {
    runs.delete(key);
  }

  function clear() {
    runs.clear();
  }

  return { register, consume, remove, clear };
}
