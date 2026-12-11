/**
 * Execution helpers for the `projects_artifacts` member tool.
 */

/**
 * @param {any} service
 * @param {any} project
 * @param {string} filterTaskId
 * @param {{ formatLibrarySummary: (lib: any, opts?: any) => string, formatTaskArtifactLine: (art: any) => string }} formatters
 */
async function listProjectArtifacts(service, project, filterTaskId, { formatLibrarySummary, formatTaskArtifactLine }) {
  const lib = await service.library.readLibrary(project);
  if (!filterTaskId) return formatLibrarySummary(lib, { maxRefs: 50, maxArtifacts: 50 });
  const filtered = (lib.artifacts || []).filter(/** @param {any} entry */ (entry) => entry.taskId === filterTaskId);
  if (filtered.length === 0) return `No recorded artifacts for task ${filterTaskId} in project ${project.id}.`;
  return [`Artifacts for task ${filterTaskId} (${filtered.length}):`, ...filtered.map(formatTaskArtifactLine)].join('\n');
}

/**
 * @param {any} service
 * @param {any} project
 * @param {any} args
 * @param {any} exec
 * @param {(context: any) => string} sessionIdOf
 */
async function registerProjectArtifacts(service, project, args, exec, sessionIdOf) {
  const items = Array.isArray(args?.artifacts) ? args.artifacts : [];
  if (items.length === 0) {
    throw new Error('artifacts array with at least one entry is required for action "register".');
  }
  const workerInfo = service.store.getWorkerInfo?.(sessionIdOf(exec));
  let targetTaskId = '';
  if (workerInfo) {
    if (workerInfo.projectId !== project.id) {
      throw new Error(`Worker session belongs to project ${workerInfo.projectId}, not ${project.id}.`);
    }
    targetTaskId = workerInfo.taskId;
  } else {
    targetTaskId = typeof args?.task_id === 'string' ? args.task_id.trim() : '';
    if (!targetTaskId) throw new Error('task_id is required when a coordinator registers artifacts.');
  }
  const task = project.tasks.find(/** @param {any} candidate */ (candidate) => candidate.id === targetTaskId);
  if (!task) throw new Error(`Task ${targetTaskId} not found in project ${project.id}.`);
  const recorded = await service.library.recordTaskArtifacts(project, task, items, { source: 'explicit' });
  if (recorded.length === 0) {
    return `No valid artifacts were registered for task ${task.id} (paths must point to existing files inside the task worktree or project workspace).`;
  }
  return `Registered ${recorded.length} artifact(s) for task ${task.id}: ${recorded.map(/** @param {any} entry */ (entry) => entry.relativePath).join(', ')}.`;
}

/**
 * @param {any} service
 * @param {any} args
 * @param {any} exec
 * @param {{
 *   sessionIdOf: (context: any) => string,
 *   formatLibrarySummary: (lib: any, opts?: any) => string,
 *   formatTaskArtifactLine: (art: any) => string,
 * }} helpers
 */
export async function executeArtifactsTool(service, args, exec, helpers) {
  const project = await service.readProject(String(args?.project_id || ''));
  const action = typeof args?.action === 'string' && args.action.trim()
    ? args.action.trim().toLowerCase()
    : 'list';
  if (action === 'list') {
    const filterTaskId = typeof args?.task_id === 'string' ? args.task_id.trim() : '';
    return listProjectArtifacts(service, project, filterTaskId, helpers);
  }
  if (action === 'register') return registerProjectArtifacts(service, project, args, exec, helpers.sessionIdOf);
  throw new Error(`Unsupported projects_artifacts action "${action}". Expected "list" or "register".`);
}
