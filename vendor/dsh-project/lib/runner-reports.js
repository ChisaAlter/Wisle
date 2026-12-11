/**
 * Batched coordinator report-back queue and settlement artifact/diff collection for `runner.js`.
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { compactOutputSummary, formatCoordinatorReportReceipt } from './runner-prompts.js';
import { workerIsLive } from './schema.js';

const DEFAULT_NOTIFY_BATCH_MS = 1_500;
const MAX_NOTIFIED_REVISIONS = 500;

/**
 * @param {{
 *   store: any,
 *   worktree: any,
 *   library?: any,
 *   getService: (name: string) => any,
 *   resolveCoordinatorAgent: (project: any) => Promise<any>,
 *   notifyBatchMs?: number,
 * }} deps
 */
export function createReportDispatcher({
  store,
  worktree,
  library = null,
  getService,
  resolveCoordinatorAgent,
  notifyBatchMs = DEFAULT_NOTIFY_BATCH_MS,
}) {
  /** @type {Map<string, { timer: any, items: Map<string, any> }>} */
  const pendingReports = new Map();
  /** @type {Set<string>} */
  const notifiedRevisions = new Set();
  let disposed = false;

  /** @param {string} revKey */
  function recordNotifiedRevision(revKey) {
    if (notifiedRevisions.has(revKey)) return false;
    notifiedRevisions.add(revKey);
    if (notifiedRevisions.size > MAX_NOTIFIED_REVISIONS) {
      const oldest = notifiedRevisions.values().next().value;
      if (oldest !== undefined) notifiedRevisions.delete(oldest);
    }
    return true;
  }

  /**
   * @param {any} project
   * @param {any[]} items
   * @param {boolean} allSettled
   */
  async function deliverCoordinatorReport(project, items, allSettled) {
    const sid = typeof project?.coordinatorSessionId === 'string' ? project.coordinatorSessionId.trim() : '';
    if (!sid || disposed) return false;
    const receiptText = formatCoordinatorReportReceipt(project, items, allSettled);
    const taskIds = items.map((item) => item.taskId);
    const requestId = `dsh-project-report:${project.id}:${taskIds.join(',')}:${items.map((item) => item.settledAt).join(',')}`.slice(0, 180);

    const controller = getService('sessionController');
    if (typeof controller?.prompt === 'function') {
      try {
        await controller.prompt(
          {
            sessionId: sid,
            requestId,
            mode: 'queue',
            content: [{ type: 'text', text: receiptText }],
          },
          new AbortController().signal,
        );
        return true;
      } catch {
        // Fall through to live coordinator.followup fallback.
      }
    }

    const coordinator = await resolveCoordinatorAgent(project);
    if (typeof coordinator?.followup === 'function') {
      try {
        const message = createUserMessage({
          content: [{ type: 'text', text: receiptText }],
          source: {
            kind: 'user',
            form: 'relay',
            plugin: 'dsh-project:worker-report',
            projectId: project.id,
            taskIds,
          },
        });
        await coordinator.followup(message);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  /** @param {string} projectId */
  async function flushCoordinatorReports(projectId) {
    const bucket = pendingReports.get(projectId);
    if (!bucket) return;
    clearTimeout(bucket.timer);
    pendingReports.delete(projectId);
    if (disposed || bucket.items.size === 0) return;

    let project;
    try {
      project = await store.readProject(projectId);
    } catch {
      return;
    }
    if (project.archived || project.paused || !project.coordinatorSessionId) return;

    const items = [...bucket.items.values()];
    const allSettled = !(project.tasks || []).some(
      /** @param {any} candidate */ (candidate) =>
        workerIsLive(candidate)
        || candidate.status === 'running'
        || (candidate.status === 'queued' && (project.autonomy === 'auto' || candidate.approved === true)),
    );

    const delivered = await deliverCoordinatorReport(project, items, allSettled);
    if (delivered) {
      store.emitChange({
        type: 'coordinator.notified',
        projectId,
        taskIds: items.map((item) => item.taskId),
        allSettled,
      });
    }
  }

  /** @param {string} rawPath */
  function normalizeRelPosix(rawPath) {
    return String(rawPath || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  }

  /** @param {string} rawPath */
  function pathCompareKey(rawPath) {
    const norm = normalizeRelPosix(rawPath);
    return process.platform === 'win32' ? norm.toLowerCase() : norm;
  }

  /** @param {string} relPosix @param {string[]} writePaths */
  function matchesWritePaths(relPosix, writePaths) {
    if (!Array.isArray(writePaths) || writePaths.length === 0) return true;
    const target = pathCompareKey(relPosix);
    return writePaths.some((raw) => {
      const rule = pathCompareKey(raw);
      if (!rule) return false;
      return target === rule || target.startsWith(`${rule}/`);
    });
  }

  /** @param {string} rawPath @param {string} repoPrefix @param {string} prefixSlash */
  function toWorkspaceRelativePath(rawPath, repoPrefix, prefixSlash) {
    let relPath = normalizeRelPosix(rawPath);
    if (!relPath) return '';
    if (!prefixSlash) return relPath;
    if (relPath.startsWith(prefixSlash)) return relPath.slice(prefixSlash.length);
    return relPath === repoPrefix ? '' : relPath;
  }

  /**
   * Convert shared-workspace diff files to workspace-relative paths and filter out
   * deleted files, dispatch-time baseline dirty paths, and paths outside `task.writePaths`.
   * @param {any} diff
   * @param {any} task
   * @param {Set<string> | string[] | null | undefined} baselinePaths
   */
  function selectNonWorktreeArtifacts(diff, task, baselinePaths) {
    const files = Array.isArray(diff?.files) ? diff.files : [];
    const repoPrefix = normalizeRelPosix(diff?.repoPrefix || '');
    const prefixSlash = repoPrefix ? `${repoPrefix}/` : '';
    const baselineKeys = new Set(
      baselinePaths ? [...baselinePaths].map(pathCompareKey).filter(Boolean) : [],
    );
    const writePaths = Array.isArray(task?.writePaths) ? task.writePaths : [];
    const eligible = [];
    for (const entry of files) {
      if (!entry?.path || String(entry.status || '').toUpperCase() === 'D') continue;
      const relPath = toWorkspaceRelativePath(entry.path, repoPrefix, prefixSlash);
      if (!relPath || baselineKeys.has(pathCompareKey(relPath))) continue;
      if (!matchesWritePaths(relPath, writePaths)) continue;
      eligible.push({ ...entry, path: relPath });
    }
    return eligible;
  }

  /** @param {any} project @param {any} task @param {any} diff @param {any} settlementMeta */
  async function collectReviewArtifacts(project, task, diff, settlementMeta) {
    if (task.status !== 'review' || !library || !Array.isArray(diff?.files) || diff.files.length === 0) return;
    if (task.worktreePath) {
      await library.collectWorktreeArtifacts(project, task, diff.files);
      return;
    }
    if (settlementMeta?.concurrentConflict) return;
    const eligible = selectNonWorktreeArtifacts(diff, task, settlementMeta?.baselinePaths);
    if (eligible.length === 0) return;
    if (typeof library.collectWorkspaceArtifacts === 'function') {
      await library.collectWorkspaceArtifacts(project, task, eligible);
      return;
    }
    await library.recordTaskArtifacts(project, task, eligible.map((entry) => ({ path: entry.path })), {
      source: 'workspace',
      replaceSource: true,
    });
  }

  /** @param {any} project @param {any} task @param {{ baselinePaths?: Set<string> | null, concurrentConflict?: boolean } | null} [settlementMeta] */
  async function collectSettlementArtifactsAndDiff(project, task, settlementMeta = null) {
    let changedFiles = 0;
    let mergeability = null;
    /** @type {string[]} */
    let artifactPaths = [];

    if (task.worktreePath || (task.status === 'review' && project.workspace)) {
      try {
        const diff = await worktree.getTaskDiff(project, task);
        if (diff && diff.available) {
          changedFiles = Array.isArray(diff.files) ? diff.files.length : 0;
          mergeability = diff.mergeability || null;
          await collectReviewArtifacts(project, task, diff, settlementMeta);
        }
      } catch {
        // Diff/artifact collection is best-effort and never blocks settlement.
      }
    }

    if (library) {
      try {
        const lib = await library.readLibrary(project);
        artifactPaths = (lib.artifacts || [])
          .filter(/** @param {any} entry */ (entry) => entry.taskId === task.id)
          .map(/** @param {any} entry */ (entry) => entry.relativePath || entry.title)
          .filter(Boolean);
      } catch {
        artifactPaths = [];
      }
    }

    return { changedFiles, mergeability, artifactPaths };
  }

  /** @param {string} projectId */
  function getOrCreateReportBucket(projectId) {
    let bucket = pendingReports.get(projectId);
    if (bucket) return bucket;
    const delay = Math.max(0, Number(notifyBatchMs) || 0);
    const timer = setTimeout(() => {
      void flushCoordinatorReports(projectId).catch(() => {
        // Best-effort batched coordinator report-back.
      });
    }, delay);
    timer.unref?.();
    bucket = { timer, items: new Map() };
    pendingReports.set(projectId, bucket);
    return bucket;
  }

  /** @param {any} project @param {any} task @param {{ baselinePaths?: Set<string> | null, concurrentConflict?: boolean } | null} [settlementMeta] */
  async function enqueueCoordinatorReport(project, task, settlementMeta = null) {
    if (disposed || !project || !task) return;
    if (!['review', 'failed', 'blocked'].includes(task.status)) return;
    if (task.stopReason === 'stopped_by_user' || task.stopReason === 'interrupted_by_restart') return;

    // Always collect review artifacts & diff metadata even when coordinatorSessionId is absent or paused.
    const { changedFiles, mergeability, artifactPaths } = await collectSettlementArtifactsAndDiff(
      project,
      task,
      settlementMeta,
    );
    if (disposed || project.archived || project.paused || !project.coordinatorSessionId) return;

    const settledAt = Number(task.finishedAt || task.updatedAt) || Date.now();
    if (!recordNotifiedRevision(`${project.id}:${task.id}:${settledAt}`)) return;

    const bucket = getOrCreateReportBucket(project.id);
    bucket.items.set(task.id, {
      taskId: task.id,
      title: task.title,
      status: task.status,
      stopReason: task.stopReason || '',
      verification: task.verification || '',
      verificationReceipt: task.verificationReceipt || null,
      summary: compactOutputSummary(task.output),
      changedFiles,
      mergeability,
      artifacts: artifactPaths,
      settledAt,
    });
  }

  function dispose() {
    disposed = true;
    for (const bucket of pendingReports.values()) {
      clearTimeout(bucket.timer);
    }
    pendingReports.clear();
    notifiedRevisions.clear();
  }

  return { enqueueCoordinatorReport, dispose };
}
