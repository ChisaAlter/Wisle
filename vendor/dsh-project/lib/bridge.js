/**
 * Cross-plugin bridge exposing bounded Project status and confirmed handoffs to `dsh-whale`.
 * Preserves the exact contract consumed by `vendor/dsh-whale/lib/project-bridge-tools.js`.
 */
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { safeReadStoreFileSync, samePath } from './files.js';
import {
  COORDINATOR_PRESET_ID,
  counts,
  normalizeHandoffGrant,
  workerIsLive,
} from './schema.js';

const VALID_SCOPES = new Set(['readonly', 'research', 'docs', 'development']);
const DOC_EXT_RE = /\.(md|mdx|txt|rst|adoc)$/i;
const MAX_GOAL_CHARS = 4000;
const MAX_TITLE_CHARS = 160;
const MAX_LIST_ITEMS = 20;
const MAX_ITEM_CHARS = 500;
const MAX_WRITE_PATHS = 32;
const MAX_SOURCE_SUMMARY_CHARS = 1500;
const MAX_NOTES_PREVIEW_CHARS = 2000;

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function trimText(value, limit) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';
  return raw.length > limit ? `${raw.slice(0, limit)}…` : raw;
}

function normalizeStringList(value, label, { maxItems = MAX_LIST_ITEMS, maxChars = MAX_ITEM_CHARS } = {}) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxItems) {
    throw fail('invalid_request', `${label} 最多允许 ${maxItems} 项。`);
  }
  const out = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length > maxChars) {
      throw fail('invalid_request', `${label} 中的每一项都必须是长度不超过 ${maxChars} 的字符串。`);
    }
    const trimmed = entry.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

function normalizeWritePaths(rawPaths, scopeCeiling) {
  const paths = normalizeStringList(rawPaths, 'writePaths', { maxItems: MAX_WRITE_PATHS, maxChars: MAX_ITEM_CHARS });
  for (const entry of paths) {
    if (isAbsolute(entry) || entry.split(/[\\/]+/).some((part) => part === '..' || part.toLowerCase() === '.git')) {
      throw fail('invalid_scope', `不允许的写入路径 "${entry}"：必须使用目标仓库内的相对路径，禁止包含 ".." 或 ".git"。`);
    }
  }
  if ((scopeCeiling === 'readonly' || scopeCeiling === 'research') && paths.length > 0) {
    throw fail('invalid_scope', `${scopeCeiling} 权限上限不允许声明可写路径 writePaths。`);
  }
  if (scopeCeiling === 'docs' && paths.some((entry) => !DOC_EXT_RE.test(entry))) {
    throw fail('invalid_scope', 'docs 权限上限下 writePaths 只能包含文档扩展名（.md/.mdx/.txt/.rst/.adoc）。');
  }
  return paths;
}

function findBridgeProject(service, { projectId, cwd } = {}) {
  const id = typeof projectId === 'string' ? projectId.trim() : '';
  const dir = typeof cwd === 'string' ? cwd.trim() : '';
  if (!id && !dir) {
    return { project: null, reason: '请至少提供 projectId 或 cwd。' };
  }
  const projects = service.getCachedProjects();
  if (id) {
    const match = projects.find((item) => item.id === id) ?? null;
    if (!match) return { project: null, reason: `未找到 ID 为「${id}」的 Project。` };
    if (dir && match.workspace && !samePath(match.workspace, dir)) {
      return { project: null, reason: '提供的 projectId 与 cwd 不匹配同一个 Project 目录。' };
    }
    return { project: match, reason: '' };
  }
  const byDir = projects.find((item) => item.workspace && samePath(item.workspace, dir)) ?? null;
  if (!byDir) return { project: null, reason: `未找到绑定工作目录「${dir}」的 Project。` };
  return { project: byDir, reason: '' };
}

function readNotesPreview(service, project) {
  try {
    const memDir = service.memory.memoryDir(project.id);
    const indexRaw = safeReadStoreFileSync(memDir, 'MEMORY.md', 8192);
    if (indexRaw) {
      return indexRaw.length > MAX_NOTES_PREVIEW_CHARS
        ? `${indexRaw.slice(0, MAX_NOTES_PREVIEW_CHARS)}…`
        : indexRaw;
    }
  } catch {
    // Fallback to legacy notes.md if present.
  }
  try {
    const projDir = service.store.projectDir(project.id);
    const legacy = safeReadStoreFileSync(projDir, 'notes.md', 8192);
    if (legacy) {
      return legacy.length > MAX_NOTES_PREVIEW_CHARS
        ? `${legacy.slice(0, MAX_NOTES_PREVIEW_CHARS)}…`
        : legacy;
    }
  } catch {
    // No preview available.
  }
  return '';
}

function buildProjectSummary(project) {
  const tasks = Array.isArray(project.tasks) ? project.tasks : [];
  const tally = counts(tasks);
  const runningCount = tasks.filter(workerIsLive).length;
  const activeRequests = tasks
    .filter((task) => task.status !== 'resolved')
    .slice(0, 8)
    .map((task) => ({
      id: task.id,
      title: task.title,
      status: task.status,
      approved: task.approved === true,
    }));
  const recentDeliveries = tasks
    .filter((task) => task.status === 'resolved' || task.status === 'review')
    .slice(-5)
    .map((task) => ({
      id: task.id,
      title: task.title,
      status: task.status,
      summary: trimText(task.output, 300),
      at: task.finishedAt || task.updatedAt || 0,
    }));

  const state = project.archived
    ? 'archived'
    : project.paused
      ? 'paused'
      : runningCount > 0
        ? 'running'
        : 'idle';

  return {
    projectId: project.id,
    title: project.name,
    canonicalWorkingDirectory: project.workspace || '',
    lifecycle: project.archived ? 'archived' : 'ready',
    paused: project.paused === true,
    archiving: false,
    activity: { state, running: runningCount, counts: tally },
    updatedAt: project.updatedAt || 0,
    activeRequests,
    recentDeliveries,
  };
}

export function listBridgeSummaries(service) {
  if (!service || service.available !== true) {
    return { available: false, projects: [], error: service?.error || 'Project host is unavailable.' };
  }
  const projects = service
    .getCachedProjects()
    .map((project) => buildProjectSummary(project))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return { available: true, projects };
}

export function inspectBridgeProject(service, { projectId, cwd } = {}) {
  if (!service || service.available !== true) {
    return { available: false, found: false, project: null, error: service?.error || 'Project host is unavailable.' };
  }
  const { project, reason } = findBridgeProject(service, { projectId, cwd });
  if (!project) {
    return { available: true, found: false, project: null, error: reason };
  }
  const summary = buildProjectSummary(project);
  const tasks = (project.tasks || [])
    .slice()
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, 15)
    .map((task) => ({
      id: task.id,
      title: task.title,
      status: task.status,
      approved: task.approved === true,
      branch: task.branch || '',
      updatedAt: task.updatedAt || 0,
    }));
  return {
    available: true,
    found: true,
    project: {
      ...summary,
      coordinatorSessionId: project.coordinatorSessionId || '',
      tasks,
      workstreams: tasks,
      notesPreview: readNotesPreview(service, project),
    },
  };
}

function findMatchingHandoffEvent(events, handoffId) {
  if (!Array.isArray(events)) return null;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev?.type !== 'user/message') continue;
    const source = ev.data?.source ?? {};
    if (source.handoffId === handoffId || source.rpcId === handoffId || ev.data?.id === handoffId) {
      return ev;
    }
  }
  return null;
}

function formatHandoffPrompt({
  handoffId,
  title,
  goal,
  scopeCeiling,
  writePaths,
  constraints,
  conditions,
  sourceSummary,
}) {
  const lines = [
    '[Whale Assistant Handoff]',
    `handoffId: ${handoffId}`,
    `title: ${title}`,
    `scopeCeiling: ${scopeCeiling}`,
  ];
  if (writePaths.length) lines.push(`writePaths: ${writePaths.join(', ')}`);
  lines.push(`goal: ${goal}`);
  if (constraints.length) {
    lines.push('constraints:');
    for (const item of constraints) lines.push(`- ${item}`);
  }
  if (conditions.length) {
    lines.push('conditions:');
    for (const item of conditions) lines.push(`- ${item}`);
  }
  if (sourceSummary) lines.push(`sourceSummary: ${sourceSummary}`);
  lines.push(
    '',
    '请 Project 协调者严格在目标工作区边界与上述权限上限内，调用 projects_add_task（透传 scopeCeiling 与 writePaths）登记任务并按审批策略调用 projects_dispatch 派发执行。',
  );
  return lines.join('\n');
}

function assertHandoffAvailable(service, input) {
  if (input?.confirmedByDesktop !== true) {
    throw fail('unauthorized', '移交给 Project 必须先通过桌面端显式确认。');
  }
  if (!service || service.available !== true || service.closing) {
    throw fail('unavailable', service?.error || 'Project 服务当前不可用。');
  }
  if (typeof service.admissionOpen === 'function' && !service.admissionOpen()) {
    throw fail('admission_locked', '桌面任务准入已锁定，暂不接收移交。');
  }
  const { project, reason } = findBridgeProject(service, { projectId: input.projectId, cwd: input.cwd });
  if (!project) throw fail('missing', reason || '未找到目标 Project。');
  if (project.archived) throw fail('unavailable', `Project「${project.name}」已归档，当前不可接收移交。`);
  return project;
}

function parseHandoffPayload(project, input) {
  const goal = typeof input.goal === 'string' ? input.goal.trim() : '';
  if (!goal || goal.length > MAX_GOAL_CHARS) {
    throw fail('invalid_request', `goal 不能为空且长度不能超过 ${MAX_GOAL_CHARS} 字符。`);
  }
  const rawTitle = typeof input.title === 'string' ? input.title.trim() : '';
  const title = (rawTitle || goal.split(/\r?\n/u)[0] || project.name).slice(0, MAX_TITLE_CHARS);
  const scopeCeiling = typeof input.scopeCeiling === 'string' && input.scopeCeiling.trim()
    ? input.scopeCeiling.trim()
    : 'research';
  if (!VALID_SCOPES.has(scopeCeiling)) {
    throw fail('invalid_scope', `无效的权限上限 scopeCeiling：${scopeCeiling}（仅支持 readonly/research/docs/development）。`);
  }
  const rawHandoffId = typeof input.handoffId === 'string' ? input.handoffId.trim() : '';
  return {
    goal,
    title,
    scopeCeiling,
    writePaths: normalizeWritePaths(input.writePaths, scopeCeiling),
    constraints: normalizeStringList(input.constraints, 'constraints'),
    conditions: normalizeStringList(input.conditions, 'conditions'),
    sourceSummary: trimText(input.sourceSummary, MAX_SOURCE_SUMMARY_CHARS),
    sourceSessionId: typeof input.sourceSessionId === 'string' ? input.sourceSessionId.trim().slice(0, 200) : '',
    handoffId: rawHandoffId && rawHandoffId.length <= 200 ? rawHandoffId : randomUUID(),
  };
}

/**
 * Tracks only in-process concurrent delivery promises to coalesce duplicate parallel
 * calls for the same `(projectId, handoffId)`. Authorization grants themselves live
 * exclusively in durable `project.json` (`project.handoffGrants`).
 * @type {WeakMap<object, Map<string, Promise<any>>>}
 */
const inFlightDeliveriesByService = new WeakMap();

/** @param {any} service */
function inFlightDeliveriesOf(service) {
  let map = inFlightDeliveriesByService.get(service);
  if (!map) {
    map = new Map();
    inFlightDeliveriesByService.set(service, map);
  }
  return map;
}

/** @param {any} service @param {string} projectId @param {string} handoffId */
function assertNoCrossProjectGrantConflict(service, projectId, handoffId) {
  for (const candidate of service.getCachedProjects()) {
    if (candidate.id === projectId) continue;
    if (Array.isArray(candidate.handoffGrants)
      && candidate.handoffGrants.some((/** @type {any} */ grant) => grant?.handoffId === handoffId)) {
      throw fail('conflict', '相同的 handoffId 已关联到另一个 Project，禁止重复路由。');
    }
  }
}

/** @param {any} service @param {any} project */
async function ensureCoordinatorViaService(service, project) {
  try {
    const ensured = await service.ensureCoordinatorSession(project.id, { restore: true });
    return ensured?.coordinatorSessionId || '';
  } catch (error) {
    const err = /** @type {{ status?: number, code?: string, message?: string } | null} */ (error);
    if (err?.status === 503) {
      throw fail('unavailable', `Project「${project.name}」尚未启动协调者会话，请先在项目页启动协调者。`);
    }
    throw fail(err?.code || 'unavailable', err?.message || `无法启动 Project「${project.name}」的协调者会话。`);
  }
}

async function ensureCoordinatorSessionId(service, project, sessionController) {
  if (typeof service?.ensureCoordinatorSession === 'function') {
    const ensuredSid = await ensureCoordinatorViaService(service, project);
    if (ensuredSid) return ensuredSid;
  }
  let sid = typeof project.coordinatorSessionId === 'string' ? project.coordinatorSessionId.trim() : '';
  if (!sid && typeof sessionController?.create === 'function') {
    const created = await sessionController.create({
      ...(project.workspace ? { cwd: project.workspace } : {}),
      agentPreset: COORDINATOR_PRESET_ID,
    });
    sid = String(created?.sessionId || created?.id || '');
    if (sid) await service.updateProject(project.id, { coordinatorSessionId: sid });
  }
  if (!sid) {
    throw fail('unavailable', `Project「${project.name}」尚未启动协调者会话，请先在项目页启动协调者。`);
  }
  return sid;
}

async function resolveHandoffTarget(service, project) {
  const ctx = service.ctx || {};
  const get = typeof ctx.get === 'function' ? (k) => ctx.get(k) : (k) => ctx[k];
  const sessionController = get('sessionController') || ctx.sessionController;
  const agents = get('agents') || ctx.agents;
  const coordinatorSessionId = await ensureCoordinatorSessionId(service, project, sessionController);
  let coordinator = agents?.get?.(coordinatorSessionId) || null;
  if (!coordinator && typeof sessionController?.resolveAgent === 'function') {
    try {
      const resolved = await sessionController.resolveAgent(coordinatorSessionId);
      coordinator = resolved?.agent ?? resolved ?? null;
    } catch {
      coordinator = null;
    }
  }
  return { sessionController, coordinator, coordinatorSessionId };
}

/** @param {any} args */
async function deliverHandoffMessage({ sessionController, coordinator, coordinatorSessionId, promptText, grant, signal }) {
  if (typeof sessionController?.prompt === 'function') {
    await sessionController.prompt(
      {
        sessionId: coordinatorSessionId,
        requestId: grant.handoffId,
        mode: 'queue',
        content: [{ type: 'text', text: promptText }],
      },
      signal ?? new AbortController().signal,
    );
    const matched = findMatchingHandoffEvent(coordinator?.session?.snapshotEvents?.(), grant.handoffId);
    return String(matched?.data?.id ?? grant.handoffId);
  }
  if (typeof coordinator?.followup === 'function') {
    const message = createUserMessage({
      content: [{ type: 'text', text: promptText }],
      source: {
        kind: 'user',
        form: 'relay',
        plugin: grant.sourcePlugin || 'dsh-whale:handoff',
        handoffId: grant.handoffId,
        rpcId: grant.handoffId,
        ...(grant.sourceSessionId ? { sourceSessionId: grant.sourceSessionId } : {}),
      },
    });
    await coordinator.followup(message);
    return String(message.id ?? grant.handoffId);
  }
  throw fail('unavailable', 'Project 协调会话当前不支持消息投递。');
}

/**
 * @param {any} grant
 * @param {string} projectName
 * @param {string} coordinatorSessionId
 * @param {string} messageId
 * @param {boolean} deduplicated
 */
function buildHandoffResponse(grant, projectName, coordinatorSessionId, messageId, deduplicated) {
  return {
    accepted: true,
    deduplicated,
    projectId: grant.projectId,
    title: projectName,
    coordinatorSessionId: grant.coordinatorSessionId || coordinatorSessionId || '',
    handoffId: grant.handoffId,
    messageId: String(messageId || grant.outbox?.messageId || grant.handoffId),
  };
}

/** @param {any} current @param {any} target @param {any} payload @param {string} promptText */
function createInitialGrant(current, target, payload, promptText) {
  const now = Date.now();
  return normalizeHandoffGrant({
    handoffId: payload.handoffId,
    projectId: current.id,
    coordinatorSessionId: target.coordinatorSessionId,
    scopeCeiling: payload.scopeCeiling,
    writePaths: [...payload.writePaths],
    sourceSessionId: payload.sourceSessionId,
    sourcePlugin: 'dsh-whale:handoff',
    title: payload.title,
    goal: payload.goal,
    createdAt: now,
    updatedAt: now,
    hadTasks: false,
    outbox: {
      status: 'pending',
      messageId: '',
      attempts: 1,
      lastError: '',
      deliveredAt: 0,
      promptText,
    },
  }, current.id);
}

/**
 * Stage 2 (under `withProjectLock`): persist the immutable grant + `pending` outbox
 * BEFORE any message delivery. Retries read ONLY the persisted grant and never
 * overwrite authorization fields (`scopeCeiling`, `writePaths`, source, timestamps).
 * @param {any} service
 * @param {string} projectId
 * @param {any} target
 * @param {any} payload
 * @param {string} deliveryKey
 */
async function persistImmutableGrantStage(service, projectId, target, payload, deliveryKey) {
  const inFlight = inFlightDeliveriesOf(service);
  return service.store.withProjectLock(projectId, async () => {
    const current = await service.store.readProject(projectId);
    if (current.archived) {
      throw fail('unavailable', `Project「${current.name}」已归档，当前不可接收移交。`);
    }
    current.handoffGrants = Array.isArray(current.handoffGrants) ? current.handoffGrants : [];
    const existing = current.handoffGrants.find((/** @type {any} */ g) => g.handoffId === payload.handoffId);

    if (existing) {
      if (existing.outbox?.status === 'delivered') {
        return {
          action: 'deduplicated',
          grant: structuredClone(existing),
          projectName: current.name,
        };
      }
      const running = inFlight.get(deliveryKey);
      if (running) {
        return {
          action: 'await_inflight',
          promise: running,
          grant: structuredClone(existing),
          projectName: current.name,
        };
      }
      // Retry of a crashed `pending` or `failed` delivery: strictly reuse persisted grant!
      const now = Date.now();
      existing.outbox.status = 'pending';
      existing.outbox.attempts = (existing.outbox.attempts || 0) + 1;
      existing.updatedAt = now;
      if (!existing.coordinatorSessionId && target.coordinatorSessionId) {
        existing.coordinatorSessionId = target.coordinatorSessionId;
      }
      if (!existing.outbox.promptText) {
        existing.outbox.promptText = formatHandoffPrompt({
          handoffId: existing.handoffId,
          title: existing.title || current.name,
          goal: existing.goal || '',
          scopeCeiling: existing.scopeCeiling,
          writePaths: existing.writePaths || [],
          constraints: [],
          conditions: [],
          sourceSummary: '',
        });
      }
      current.activeHandoffId = existing.handoffId;
      current.updatedAt = now;
      await service.store.writeProject(current);
      return {
        action: 'deliver',
        grant: structuredClone(existing),
        projectName: current.name,
      };
    }

    const promptText = formatHandoffPrompt(payload);
    const grant = createInitialGrant(current, target, payload, promptText);
    if (!grant) throw fail('invalid_argument', 'handoffId 无效，无法创建授权记录。');
    current.handoffGrants.push(grant);
    current.activeHandoffId = grant.handoffId;
    current.updatedAt = grant.createdAt;
    await service.store.writeProject(current);
    return {
      action: 'deliver',
      grant: structuredClone(grant),
      projectName: current.name,
    };
  });
}

/** @param {any} service @param {string} projectId @param {string} handoffId @param {any} outcome */
async function recordOutboxOutcome(service, projectId, handoffId, outcome) {
  await service.store.withProjectLock(projectId, async () => {
    const current = await service.store.readProject(projectId);
    const grant = (current.handoffGrants || []).find((/** @type {any} */ g) => g.handoffId === handoffId);
    if (!grant) return;
    const now = Date.now();
    if (outcome.ok) {
      grant.outbox.status = 'delivered';
      grant.outbox.messageId = String(outcome.messageId || handoffId);
      grant.outbox.deliveredAt = now;
      grant.outbox.lastError = '';
    } else {
      grant.outbox.status = 'failed';
      grant.outbox.lastError = String(outcome.error || 'delivery_failed').slice(0, 500);
    }
    grant.updatedAt = now;
    current.updatedAt = now;
    await service.store.writeProject(current);
  });
}

/** @param {any} service @param {any} project @param {any} target @param {any} stage2 @param {any} signal */
async function executeStage3Delivery(service, project, target, stage2, signal) {
  const { grant, projectName } = stage2;
  const existingEvent = findMatchingHandoffEvent(
    target.coordinator?.session?.snapshotEvents?.(),
    grant.handoffId,
  );
  if (existingEvent) {
    const existingMessageId = String(existingEvent.data?.id ?? grant.handoffId);
    await recordOutboxOutcome(service, project.id, grant.handoffId, {
      ok: true,
      messageId: existingMessageId,
    });
    return buildHandoffResponse(grant, projectName, target.coordinatorSessionId, existingMessageId, true);
  }

  try {
    const messageId = await deliverHandoffMessage({
      ...target,
      promptText: grant.outbox.promptText,
      grant,
      signal,
    });
    await recordOutboxOutcome(service, project.id, grant.handoffId, { ok: true, messageId });
    return buildHandoffResponse(grant, projectName, target.coordinatorSessionId, messageId, false);
  } catch (error) {
    await recordOutboxOutcome(service, project.id, grant.handoffId, {
      ok: false,
      error: error instanceof Error ? error.message : String(error ?? 'delivery_failed'),
    }).catch(() => {
      // Preserve original delivery error if status write-back fails.
    });
    throw error;
  }
}

/**
 * Three-stage deadlock-free handoff:
 * 1) Lock-free: ensure/resolve coordinator session.
 * 2) Under `withProjectLock`: durably persist immutable grant + `pending` outbox in `project.json`.
 * 3) Lock-free: deliver message using persisted grant, then record `delivered` / `failed`.
 */
export async function acceptAuthorizedHandoff(service, input = {}) {
  const project = assertHandoffAvailable(service, input);
  const payload = parseHandoffPayload(project, input);
  assertNoCrossProjectGrantConflict(service, project.id, payload.handoffId);

  // Stage 1 (lock-free): prepare or restore coordinator session.
  const target = await resolveHandoffTarget(service, project);

  // Stage 2 (locked): persist immutable grant + pending outbox (no nested locks).
  const deliveryKey = `${project.id}:${payload.handoffId}`;
  const stage2 = await persistImmutableGrantStage(service, project.id, target, payload, deliveryKey);

  if (stage2.action === 'deduplicated') {
    return buildHandoffResponse(
      stage2.grant,
      stage2.projectName,
      target.coordinatorSessionId,
      stage2.grant.outbox?.messageId,
      true,
    );
  }
  if (stage2.action === 'await_inflight') {
    const shared = await stage2.promise;
    return { ...shared, deduplicated: true };
  }

  // Stage 3 (lock-free delivery + short locked outbox status write-back).
  const inFlight = inFlightDeliveriesOf(service);
  const deliveryPromise = executeStage3Delivery(service, project, target, stage2, input.signal);
  inFlight.set(deliveryKey, deliveryPromise);
  try {
    return await deliveryPromise;
  } finally {
    if (inFlight.get(deliveryKey) === deliveryPromise) {
      inFlight.delete(deliveryKey);
    }
  }
}
