import { httpError } from './schema.js';

/**
 * Create the worktree recovery handler for `runner.js`.
 * @param {{
 *   ctx: any,
 *   store: any,
 *   getService: (name: string) => any,
 *   taskKey: (projectId: string, taskId: string) => string,
 *   workerIsLive: (task: any) => boolean,
 *   inFlightDispatches: Set<string>,
 *   resolveCoordinatorAgent: (project: any) => Promise<any>,
 *   beginDesktopAdmission: (ctx: any, key: string, opts: any) => any,
 *   tryContinueWorker: (opts: any) => Promise<any>,
 *   spawnFreshWorker: (opts: any) => Promise<string>,
 * }} deps
 */
export function createWorktreeRecovery(deps) {
  const {
    ctx,
    store,
    getService,
    taskKey,
    workerIsLive,
    inFlightDispatches,
    resolveCoordinatorAgent,
    beginDesktopAdmission,
    tryContinueWorker,
    spawnFreshWorker,
  } = deps;

  /**
   * @param {string} projectId
   * @param {string} taskId
   * @param {{ note?: string, targetRef?: string, mode?: string, conflictFiles?: string[] }} [options]
   */
  return async function recoverTaskWorktree(projectId, taskId, options = {}) {
    const { note = '', targetRef = '', mode = 'rebase', conflictFiles = [] } = options;
    const subagents = getService('subagents');
    if (!subagents) {
      throw httpError(503, 'The subagent service is unavailable in this profile, so no worker can recover this worktree.');
    }

    const key = taskKey(projectId, taskId);
    const preflight = await store.withProjectLock(projectId, async () => {
      const project = await store.readProject(projectId);
      const task = project.tasks.find((/** @type {any} */ candidate) => candidate.id === taskId);
      if (!task) throw httpError(404, 'task_not_found');
      if (project.archived) throw httpError(409, 'project_archived');
      if (workerIsLive(task) || inFlightDispatches.has(key)) {
        throw httpError(409, 'task_already_running');
      }
      if (!task.branch && !task.worktreePath) {
        throw httpError(400, 'task_has_no_worktree');
      }
      inFlightDispatches.add(key);
      return { project: structuredClone(project), task: structuredClone(task) };
    });

    const { project, task } = preflight;
    let permit = null;
    try {
      const coordinatorAgent = await resolveCoordinatorAgent(project);
      if (!coordinatorAgent) {
        throw httpError(409, 'Coordinator session is not active; open the project coordinator before recovering a worker.');
      }
      permit = beginDesktopAdmission(ctx, `projects:recover:${project.id}:${task.id}`, {
        lockedMessage: 'Desktop task admission is currently locked; cannot recover worker.',
      });
      const exec = { agent: coordinatorAgent };
      const cont = await tryContinueWorker({ subagents, exec, project, task, note, key, permit });
      const continued = Boolean(cont.continued);
      const message = continued
        ? cont.message
        : await spawnFreshWorker({
            subagents,
            exec,
            project,
            task,
            note,
            key,
            permit,
            continueFailure: cont.reason,
          });
      permit = null;
      const latest = await store.readProject(projectId);
      const updatedTask = latest.tasks.find((/** @type {any} */ candidate) => candidate.id === taskId) || task;
      return { recovered: true, continued, mode, targetRef, conflictFiles, message, task: updatedTask };
    } finally {
      inFlightDispatches.delete(key);
      if (permit) {
        try {
          permit.release();
        } catch {
          // Best-effort cleanup.
        }
      }
    }
  };
}
