/**
 * Core data schema, constants, normalization, and pure domain helpers for Projects.
 * Single source of truth shared across store, memory, worktree, runner, tools, and HTTP.
 */
import { randomBytes } from 'node:crypto';

export const STATUSES = Object.freeze(['queued', 'running', 'review', 'failed', 'blocked', 'resolved']);
export const COORDINATOR_TASK_STATUSES = Object.freeze(['queued', 'failed', 'blocked']);
export const HUMAN_TASK_FIELDS = Object.freeze(['status', 'stage', 'force']);
export const HUMAN_STATUSES = Object.freeze(['resolved', 'review']);
export const AUTONOMY = Object.freeze(['manual', 'auto']);
export const SCOPE_CEILINGS = Object.freeze(['readonly', 'research', 'docs', 'development']);
export const COORDINATOR_PRESET_ID = 'dsh-project-coordinator';
export const VERIFICATION_STATES = Object.freeze(['not_required', 'passed', 'failed']);
export const HANDOFF_OUTBOX_STATUSES = Object.freeze(['pending', 'delivered', 'failed']);
export const HANDOFF_FAILED_TTL_MS = 24 * 60 * 60 * 1000;
export const LINK_KINDS = Object.freeze(['task', 'pr', 'issue', 'file', 'url']);
export const COMMENT_AUTHORS = Object.freeze(['human', 'coordinator', 'system']);

export const MAX_GOAL = 16_000;
export const MAX_BRIEF = 8_000;
export const MAX_OUTPUT = 4_000;
export const MAX_NOTE = 4_000;
export const MAX_PENDING_NOTES = 20;
export const MAX_TASKS = 200;
export const MAX_DEPENDS_ON = 20;
export const MAX_LINKS = 20;
export const MAX_LINK_TARGET = 500;
export const MAX_LINK_LABEL = 160;
export const MAX_COMMENTS = 50;
export const MAX_COMMENT_TEXT = 4_000;
export const MAX_VERIFY_CMD = 2_000;
export const MAX_VERIFY_TAIL = 1_600;
export const MAX_VERIFY_PROFILES = 20;
export const VERIFY_PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const MAX_HANDOFF_PROMPT = 12_000;
export const MAX_MODEL = 200;
export const MAX_PRESET = 120;
export const MAX_EFFORT = 60;
export const MAX_VERIFY_COMMAND = 500;
export const MAX_BRANCH_NAME = 200;
export const MAX_CONCURRENCY = 8;
export const DEFAULT_CONCURRENCY = 3;

export const MEMORY_BUDGET = 64_000;
export const MEMORY_BUDGET_MIN = 4_000;
export const MEMORY_BUDGET_MAX = 200_000;
export const MAX_MEMORY = 200_000;
export const MEMORY_TARGET_RATIO = 0.6;
export const MEMORY_INDEX_LIMIT = 4_000;
export const MEMORY_INDEX_TOOL_LIMIT = 8_000;
export const MEMORY_DESCRIPTION_MAX = 80;
export const MEMORY_SEARCH_LIMIT = 10;
export const MEMORY_NAME_MAX = 60;
export const MEMORY_TYPE_MAX = 40;
export const MEMORY_STALE_MARKERS = Object.freeze(['[superseded]', '[archived]']);

export const PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function newId(prefix) {
  return `${prefix}-${randomBytes(4).toString('hex')}`;
}

export function messageOf(error) {
  if (error instanceof Error) return error.message;
  return String(error ?? '');
}

/**
 * @param {number} status
 * @param {string} message
 * @param {Record<string, any>} [extra]
 */
export function httpError(status, message, extra = undefined) {
  const error = /** @type {Error & Record<string, any>} */ (new Error(message));
  error.status = status;
  if (extra && typeof extra === 'object') Object.assign(error, extra);
  return error;
}

export function text(value, max) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/g;

/** Lightweight local token estimate (CJK ~0.7 tok/char, ASCII/Latin ~0.28 tok/char). */
export function estimateTokens(value) {
  const raw = typeof value === 'string' ? value : '';
  if (!raw) return 0;
  const cjk = (raw.match(CJK_CHAR_RE) || []).length;
  const other = raw.length - cjk;
  return Math.max(1, Math.ceil(cjk * 0.7 + other * 0.28));
}

export function intIn(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(Math.max(Math.round(number), min), max);
}

export function modelValue(value) {
  return text(value, MAX_MODEL).trim();
}

export function presetValue(value) {
  return text(value, MAX_PRESET).trim();
}

export function effortValue(value) {
  return text(value, MAX_EFFORT).trim();
}

/** @param {any} value */
export function verifyCommandValue(value) {
  return text(value, MAX_VERIFY_COMMAND).trim();
}

/** @param {any} value */
export function branchNameValue(value) {
  return text(value, MAX_BRANCH_NAME).trim();
}

/** @param {string} projectId */
export function defaultIntegrationBranch(projectId) {
  return `dsh/project-${projectId}/integration`;
}

/**
 * Translate a stored `provider/model` or bare model id into `agentOptions` route fields.
 * Returns undefined when unset so callers omit `agentOptions`.
 */
export function modelRoute(value) {
  const raw = modelValue(value);
  if (!raw) return undefined;
  const slash = raw.indexOf('/');
  if (slash > 0 && slash < raw.length - 1) {
    return { provider: raw.slice(0, slash), model: raw.slice(slash + 1) };
  }
  return { model: raw };
}

export function dependencyIds(value) {
  if (!Array.isArray(value)) return [];
  const ids = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const id = entry.trim();
    if (!id || ids.includes(id)) continue;
    ids.push(id);
  }
  return ids;
}

function attachSessionFields(task, raw) {
  if (typeof raw.childSessionId === 'string' && raw.childSessionId.trim()) {
    task.childSessionId = raw.childSessionId.trim();
  }
  if (typeof raw.childName === 'string' && raw.childName.trim()) {
    task.childName = text(raw.childName.trim(), 200);
  }
  if (raw.childRoute && typeof raw.childRoute === 'object') {
    task.childRoute = {
      model: text(raw.childRoute.model, MAX_MODEL),
      agentPreset: text(raw.childRoute.agentPreset, MAX_PRESET),
      effort: text(raw.childRoute.effort, MAX_EFFORT),
    };
  }
  if (Array.isArray(raw.pendingNotes)) {
    const notes = raw.pendingNotes
      .filter((note) => typeof note === 'string' && note.trim())
      .slice(-MAX_PENDING_NOTES)
      .map((note) => text(note.trim(), MAX_BRIEF));
    if (notes.length > 0) task.pendingNotes = notes;
  }
  if (typeof raw.stopReason === 'string' && raw.stopReason.trim()) {
    task.stopReason = text(raw.stopReason.trim(), 120);
  }
}

function attachWorktreeFields(task, raw) {
  if (typeof raw.branch === 'string' && raw.branch.trim()) {
    task.branch = text(raw.branch.trim(), 200);
  }
  if (typeof raw.worktreePath === 'string' && raw.worktreePath.trim()) {
    task.worktreePath = text(raw.worktreePath.trim(), 1024);
  }
  if (typeof raw.baseCommit === 'string' && /^[0-9a-f]{7,64}$/i.test(raw.baseCommit.trim())) {
    task.baseCommit = raw.baseCommit.trim();
  }
  if (typeof raw.worktreeDegraded === 'string' && raw.worktreeDegraded.trim()) {
    task.worktreeDegraded = text(raw.worktreeDegraded.trim(), 60);
  }
  if (typeof raw.worktreeNote === 'string' && raw.worktreeNote.trim()) {
    task.worktreeNote = text(raw.worktreeNote.trim(), 600);
  }
  if (Number(raw.startedAt)) task.startedAt = Number(raw.startedAt);
  if (Number(raw.finishedAt)) task.finishedAt = Number(raw.finishedAt);
}

function attachScopeFields(task, raw) {
  if (typeof raw.scopeCeiling === 'string' && SCOPE_CEILINGS.includes(raw.scopeCeiling.trim())) {
    task.scopeCeiling = raw.scopeCeiling.trim();
  }
  if (raw.writeDenied === true) {
    task.writeDenied = true;
  }
  const writePathsForbidden = task.writeDenied === true
    || task.scopeCeiling === 'readonly'
    || task.scopeCeiling === 'research';
  if (!writePathsForbidden && Array.isArray(raw.writePaths)) {
    const paths = raw.writePaths
      .filter((entry) => typeof entry === 'string' && entry.trim())
      .slice(0, 32)
      .map((entry) => text(entry.trim(), 500));
    if (paths.length > 0) task.writePaths = paths;
  }
  if (typeof raw.handoffId === 'string' && raw.handoffId.trim()) {
    task.handoffId = text(raw.handoffId.trim(), 200);
  }
}

const LINK_SCHEME_RE = /^([A-Za-z][A-Za-z0-9+.-]*):/;

/** @param {any} raw @param {string} target */
function inferLinkKind(raw, target) {
  const explicit = typeof raw.kind === 'string' ? raw.kind.trim().toLowerCase() : '';
  if (LINK_KINDS.includes(explicit)) return explicit;
  if (typeof raw.taskId === 'string' || TASK_ID_RE.test(target)) return 'task';
  if (typeof raw.path === 'string') return 'file';
  if (/^https?:\/\//i.test(target)) return 'url';
  return 'file';
}

/** @param {string} kind @param {string} target */
function isValidLinkTarget(kind, target) {
  if (kind === 'url' || kind === 'pr' || kind === 'issue') {
    const schemeMatch = LINK_SCHEME_RE.exec(target);
    return !schemeMatch || /^https?$/i.test(schemeMatch[1]);
  }
  if (kind === 'file') {
    return !target.split(/[\\/]+/).some((/** @type {string} */ part) => part === '..');
  }
  return kind !== 'task' || TASK_ID_RE.test(target);
}

/** @param {any} raw */
function normalizeSingleLink(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rawTarget = raw.target ?? raw.url ?? raw.path ?? raw.ref ?? raw.taskId;
  const target = text(typeof rawTarget === 'string' ? rawTarget.trim() : '', MAX_LINK_TARGET);
  if (!target || /[\0\r\n]/.test(target)) return null;
  const kind = inferLinkKind(raw, target);
  if (!isValidLinkTarget(kind, target)) return null;
  const label = text(typeof raw.label === 'string' ? raw.label.trim() : '', MAX_LINK_LABEL);
  return { kind, target, ...(label ? { label } : {}) };
}

/** @param {any} rawLinks */
export function normalizeTaskLinks(rawLinks) {
  if (!Array.isArray(rawLinks)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of rawLinks) {
    if (out.length >= MAX_LINKS) break;
    const norm = normalizeSingleLink(entry);
    if (!norm) continue;
    const dedupeKey = `${norm.kind}\u0000${norm.target}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(norm);
  }
  return out;
}

/** @param {any} rawComments */
export function normalizeTaskComments(rawComments) {
  if (!Array.isArray(rawComments)) return [];
  const out = [];
  for (const entry of rawComments.slice(-MAX_COMMENTS)) {
    if (!entry || typeof entry !== 'object') continue;
    const body = text(typeof entry.text === 'string' ? entry.text.trim() : '', MAX_COMMENT_TEXT);
    if (!body) continue;
    const rawAuthor = typeof entry.author === 'string' ? entry.author.trim().toLowerCase() : '';
    const author = COMMENT_AUTHORS.includes(rawAuthor) ? rawAuthor : 'human';
    const id = typeof entry.id === 'string' && entry.id.trim()
      ? text(entry.id.trim(), 80)
      : newId('c');
    out.push({
      id,
      author,
      text: body,
      createdAt: Number(entry.createdAt) || Date.now(),
    });
  }
  return out;
}

/** @param {any} raw */
export function normalizeVerificationReceipt(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const verification = typeof raw.verification === 'string' && VERIFICATION_STATES.includes(raw.verification.trim())
    ? raw.verification.trim()
    : '';
  if (!verification) return null;
  /** @type {Record<string, any>} */
  const receipt = {
    verification,
    checkedAt: Number(raw.checkedAt) || Date.now(),
  };
  if (typeof raw.command === 'string' && raw.command.trim()) {
    receipt.command = text(raw.command.trim(), MAX_VERIFY_CMD);
  }
  if (typeof raw.headSha === 'string' && /^[0-9a-f]{7,64}$/i.test(raw.headSha.trim())) {
    receipt.headSha = raw.headSha.trim();
  }
  if (Number.isInteger(raw.exitCode)) receipt.exitCode = raw.exitCode;
  if (raw.timedOut === true) receipt.timedOut = true;
  if (Number.isFinite(raw.durationMs) && raw.durationMs >= 0) receipt.durationMs = Math.round(raw.durationMs);
  if (typeof raw.tail === 'string' && raw.tail.trim()) {
    receipt.tail = text(raw.tail.trim(), MAX_VERIFY_TAIL);
  }
  if (typeof raw.reason === 'string' && raw.reason.trim()) {
    receipt.reason = text(raw.reason.trim(), 200);
  }
  return receipt;
}

/** @param {any} task @param {any} raw */
function attachVerificationAndCollaborationFields(task, raw) {
  if (typeof raw.verifyCmd === 'string' && raw.verifyCmd.trim()) {
    task.verifyCmd = text(raw.verifyCmd.trim(), MAX_VERIFY_CMD);
  }
  if (typeof raw.verifyProfile === 'string' && VERIFY_PROFILE_NAME_RE.test(raw.verifyProfile.trim())) {
    task.verifyProfile = raw.verifyProfile.trim();
  }
  const receipt = normalizeVerificationReceipt(raw.verificationReceipt);
  if (receipt) {
    task.verification = receipt.verification;
    task.verificationReceipt = receipt;
  } else if (typeof raw.verification === 'string' && VERIFICATION_STATES.includes(raw.verification.trim())) {
    task.verification = raw.verification.trim();
  }
  const links = normalizeTaskLinks(raw.links);
  if (links.length > 0) task.links = links;
  const comments = normalizeTaskComments(raw.comments);
  if (comments.length > 0) task.comments = comments;
}

/** @param {any} rawOutbox */
function normalizeHandoffOutbox(rawOutbox) {
  const box = rawOutbox && typeof rawOutbox === 'object' ? rawOutbox : {};
  const rawStatus = typeof box.status === 'string' ? box.status.trim() : '';
  const status = HANDOFF_OUTBOX_STATUSES.includes(rawStatus) ? rawStatus : 'pending';
  return {
    status,
    messageId: typeof box.messageId === 'string' ? text(box.messageId.trim(), 200) : '',
    attempts: Math.max(0, Math.round(Number(box.attempts) || 0)),
    lastError: typeof box.lastError === 'string' ? text(box.lastError.trim(), 500) : '',
    deliveredAt: Number(box.deliveredAt) || 0,
    promptText: typeof box.promptText === 'string' ? text(box.promptText, MAX_HANDOFF_PROMPT) : '',
  };
}

/** @param {any} rawPaths @param {string} scopeCeiling */
function normalizeGrantPaths(rawPaths, scopeCeiling) {
  if (scopeCeiling === 'readonly' || scopeCeiling === 'research' || !Array.isArray(rawPaths)) return [];
  return rawPaths
    .filter((entry) => typeof entry === 'string' && entry.trim())
    .slice(0, 32)
    .map((entry) => text(entry.trim(), 500));
}

/** @param {any} raw @param {string} projectId */
export function normalizeHandoffGrant(raw, projectId) {
  if (!raw || typeof raw !== 'object') return null;
  const handoffId = typeof raw.handoffId === 'string' ? text(raw.handoffId.trim(), 200) : '';
  if (!handoffId) return null;
  const rawScope = typeof raw.scopeCeiling === 'string' ? raw.scopeCeiling.trim() : '';
  const scopeCeiling = SCOPE_CEILINGS.includes(rawScope) ? rawScope : 'research';
  const createdAt = Number(raw.createdAt) || Date.now();
  const sourcePlugin = typeof raw.sourcePlugin === 'string' ? text(raw.sourcePlugin.trim(), 120) : '';
  return {
    handoffId,
    projectId: typeof raw.projectId === 'string' && raw.projectId.trim() ? raw.projectId.trim() : projectId,
    coordinatorSessionId: typeof raw.coordinatorSessionId === 'string' ? text(raw.coordinatorSessionId.trim(), 128) : '',
    scopeCeiling,
    writePaths: normalizeGrantPaths(raw.writePaths, scopeCeiling),
    sourceSessionId: typeof raw.sourceSessionId === 'string' ? text(raw.sourceSessionId.trim(), 200) : '',
    sourcePlugin: sourcePlugin || 'dsh-whale:handoff',
    title: text(raw.title, 160).trim(),
    goal: text(raw.goal, 4_000).trim(),
    createdAt,
    updatedAt: Number(raw.updatedAt) || createdAt,
    hadTasks: raw.hadTasks === true,
    ...(Number(raw.settledAt) > 0 ? { settledAt: Number(raw.settledAt) } : {}),
    outbox: normalizeHandoffOutbox(raw.outbox),
  };
}

/** @param {any} tasks */
function collectOpenHandoffRefs(tasks) {
  const openRefs = new Set();
  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (task?.handoffId && task.status !== 'resolved') openRefs.add(task.handoffId);
  }
  return openRefs;
}

/** @param {any} grant @param {Set<string>} openRefs @param {number} now */
function shouldKeepHandoffGrant(grant, openRefs, now) {
  const isReferenced = openRefs.has(grant.handoffId);
  if (isReferenced) return true;
  const outboxStatus = grant.outbox?.status || 'pending';
  if (Number(grant.settledAt) > 0) return false;
  if (grant.hadTasks && outboxStatus === 'delivered') return false;
  if (outboxStatus === 'failed') {
    const stamp = Number(grant.updatedAt) || Number(grant.createdAt) || now;
    return now - stamp <= HANDOFF_FAILED_TTL_MS;
  }
  return outboxStatus === 'pending' || (outboxStatus === 'delivered' && !grant.hadTasks);
}

/**
 * Retain every handoff grant that is still pending, within retry TTL after failure,
 * referenced by an open (non-resolved) task, or active before its turn settles.
 * @param {any} project
 * @param {number} [now]
 */
export function pruneSettledHandoffGrants(project, now = Date.now()) {
  if (!project) return false;
  const hadLegacyActive = Object.hasOwn(project, 'activeHandoffId');
  if (hadLegacyActive) delete project.activeHandoffId;
  if (!Array.isArray(project.handoffGrants)) return hadLegacyActive;
  const openRefs = collectOpenHandoffRefs(project.tasks);
  const beforeLen = project.handoffGrants.length;
  const kept = [];
  for (const grant of project.handoffGrants) {
    if (!grant?.handoffId) continue;
    if (shouldKeepHandoffGrant(grant, openRefs, now)) kept.push(grant);
  }
  project.handoffGrants = kept;
  return hadLegacyActive || kept.length !== beforeLen;
}

export function normalizeTask(raw = {}) {
  const accepted = raw.status === 'done' || raw.resolved === true;
  const task = {
    id: typeof raw.id === 'string' && TASK_ID_RE.test(raw.id) ? raw.id : newId('t'),
    title: text(raw.title, 200).trim() || 'Untitled task',
    brief: text(raw.brief, MAX_BRIEF),
    status: accepted ? 'resolved' : STATUSES.includes(raw.status) ? raw.status : 'queued',
    approved: raw.approved === true,
    dependsOn: dependencyIds(raw.dependsOn),
    output: text(raw.output, MAX_OUTPUT),
    model: modelValue(raw.model),
    agentPreset: presetValue(raw.agentPreset),
    reasoningEffort: effortValue(raw.reasoningEffort),
    createdAt: Number(raw.createdAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Date.now(),
  };
  attachSessionFields(task, raw);
  attachWorktreeFields(task, raw);
  attachScopeFields(task, raw);
  attachVerificationAndCollaborationFields(task, raw);
  return task;
}

export function memoryBudgetOf(project) {
  return intIn(project?.memoryBudget, MEMORY_BUDGET_MIN, MEMORY_BUDGET_MAX, MEMORY_BUDGET);
}

/** @param {any} raw */
function normalizeLastVerification(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  return {
    ok: raw.ok === true,
    exitCode: Number.isFinite(Number(raw.exitCode)) ? Number(raw.exitCode) : null,
    timedOut: raw.timedOut === true,
    durationMs: Number(raw.durationMs) || 0,
    command: verifyCommandValue(raw.command),
    output: text(raw.output, 65_536),
    truncated: raw.truncated === true,
    integrationCommit: text(raw.integrationCommit, 64).trim(),
    at: Number(raw.at) || 0,
  };
}

/** @param {any} raw */
function normalizeLastPr(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.url !== 'string' || !raw.url.trim()) {
    return undefined;
  }
  const num = Number(raw.number);
  return {
    url: text(raw.url, 1024).trim(),
    ...(Number.isFinite(num) && num > 0 ? { number: num } : {}),
    title: text(raw.title, 300).trim(),
    status: text(raw.status, 40).trim(),
    branch: branchNameValue(raw.branch),
    baseBranch: branchNameValue(raw.baseBranch),
    at: Number(raw.at) || 0,
  };
}

/** @param {any} raw */
export function normalizeVerifyProfiles(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  /** @type {Record<string, string>} */
  const out = {};
  for (const [rawKey, rawCmd] of Object.entries(raw)) {
    if (Object.keys(out).length >= MAX_VERIFY_PROFILES) break;
    const key = typeof rawKey === 'string' ? rawKey.trim() : '';
    const cmd = typeof rawCmd === 'string' ? text(rawCmd.trim(), MAX_VERIFY_CMD) : '';
    if (!key || !VERIFY_PROFILE_NAME_RE.test(key) || !cmd) continue;
    out[key] = cmd;
  }
  return out;
}

/** @param {any} raw @param {string} id */
function normalizeProjectGrants(raw, id) {
  const seen = new Set();
  const handoffGrants = [];
  for (const entry of Array.isArray(raw.handoffGrants) ? raw.handoffGrants : []) {
    const grant = normalizeHandoffGrant(entry, id);
    if (!grant || seen.has(grant.handoffId)) continue;
    seen.add(grant.handoffId);
    handoffGrants.push(grant);
  }
  return { handoffGrants };
}

/** @param {any} raw */
function normalizeLastCompaction(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    at: Number(raw.at) || 0,
    before: Number(raw.before) || 0,
    after: Number(raw.after) || 0,
    archived: Number(raw.archived) || 0,
  };
}

export function normalizeProject(raw = {}) {
  const id = typeof raw.id === 'string' && PROJECT_ID_RE.test(raw.id) ? raw.id : newId('p');
  const rawAny = /** @type {any} */ (raw);
  const lastVerification = normalizeLastVerification(rawAny.lastVerification);
  const lastPr = normalizeLastPr(rawAny.lastPr);
  const { handoffGrants } = normalizeProjectGrants(raw, id);
  const verifyProfiles = normalizeVerifyProfiles(rawAny.verifyProfiles);
  const lastCompaction = normalizeLastCompaction(raw.lastCompaction);
  const coordinatorSessionId = typeof raw.coordinatorSessionId === 'string' ? raw.coordinatorSessionId.trim() : '';
  return {
    version: 2,
    id,
    name: text(raw.name, 120).trim() || 'Untitled project',
    goal: text(raw.goal, MAX_GOAL),
    workspace: text(raw.workspace, 1024).trim(),
    autonomy: AUTONOMY.includes(raw.autonomy) ? raw.autonomy : 'auto',
    concurrency: intIn(raw.concurrency, 1, MAX_CONCURRENCY, DEFAULT_CONCURRENCY),
    paused: raw.paused === true,
    archived: raw.archived === true,
    worktreeIsolation: raw.worktreeIsolation === true,
    verifyCommand: verifyCommandValue(rawAny.verifyCommand),
    integrationBranch: branchNameValue(rawAny.integrationBranch),
    prBaseBranch: branchNameValue(rawAny.prBaseBranch),
    model: modelValue(raw.model),
    agentPreset: presetValue(raw.agentPreset),
    reasoningEffort: effortValue(raw.reasoningEffort),
    autoCompact: raw.autoCompact !== false,
    memoryBudget: memoryBudgetOf(raw),
    ...(lastVerification ? { lastVerification } : {}),
    ...(lastPr ? { lastPr } : {}),
    ...(Object.keys(verifyProfiles).length > 0 ? { verifyProfiles } : {}),
    ...(lastCompaction ? { lastCompaction } : {}),
    ...(coordinatorSessionId ? { coordinatorSessionId } : {}),
    ...(handoffGrants.length > 0 ? { handoffGrants } : {}),
    createdAt: Number(raw.createdAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Date.now(),
    tasks: Array.isArray(raw.tasks) ? raw.tasks.slice(0, MAX_TASKS).map(normalizeTask) : [],
  };
}

export function counts(tasks = []) {
  const result = { queued: 0, running: 0, review: 0, failed: 0, blocked: 0, resolved: 0 };
  for (const task of tasks) {
    if (task && Object.hasOwn(result, task.status)) {
      result[task.status] += 1;
    }
  }
  return result;
}

export function formatCounts(tally) {
  const parts = STATUSES.filter((key) => (tally[key] || 0) > 0).map((key) => `${tally[key]} ${key}`);
  return parts.join(', ') || 'none';
}

export function summarizeProject(project) {
  return {
    id: project.id,
    name: project.name,
    workspace: project.workspace,
    autonomy: project.autonomy,
    concurrency: project.concurrency,
    paused: project.paused === true,
    archived: project.archived === true,
    worktreeIsolation: project.worktreeIsolation === true,
    verifyCommand: verifyCommandValue(project.verifyCommand),
    integrationBranch: branchNameValue(project.integrationBranch),
    prBaseBranch: branchNameValue(project.prBaseBranch),
    model: project.model || '',
    agentPreset: project.agentPreset || '',
    reasoningEffort: project.reasoningEffort || '',
    autoCompact: project.autoCompact !== false,
    memoryBudget: memoryBudgetOf(project),
    ...(project.verifyProfiles && Object.keys(project.verifyProfiles).length > 0
      ? { verifyProfiles: project.verifyProfiles }
      : {}),
    ...(project.lastCompaction ? { lastCompaction: project.lastCompaction } : {}),
    ...(project.coordinatorSessionId ? { coordinatorSessionId: project.coordinatorSessionId } : {}),
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    counts: counts(project.tasks),
  };
}

/**
 * Whether a worker subagent is still live behind a task.
 * Checking `finishedAt` keeps concurrency accurate even if the human resolves
 * a task while its worker is still running.
 */
export function workerIsLive(task) {
  if (!task || !task.childSessionId || task.finishedAt) return false;
  return task.status === 'running' || task.status === 'resolved';
}

export function taskRoute(task) {
  return {
    model: task?.model || '',
    agentPreset: task?.agentPreset || '',
    effort: task?.reasoningEffort || '',
  };
}

export function effectiveTaskRoute(project, task) {
  return {
    model: modelValue(task?.model || project?.model),
    agentPreset: presetValue(task?.agentPreset || project?.agentPreset),
    effort: effortValue(task?.reasoningEffort || project?.reasoningEffort),
  };
}

export function routeChanged(task, project = null) {
  const recorded = task?.childRoute;
  if (!recorded) return false;
  const wanted = project ? effectiveTaskRoute(project, task) : taskRoute(task);
  return recorded.model !== wanted.model
    || recorded.agentPreset !== wanted.agentPreset
    || recorded.effort !== wanted.effort;
}

export function dependencyCycle(task, byId) {
  const path = [];
  const settled = new Set();
  const walk = (current) => {
    const at = path.indexOf(current.id);
    if (at !== -1) return [...path.slice(at), current.id];
    if (settled.has(current.id)) return null;
    path.push(current.id);
    for (const id of current.dependsOn || []) {
      const next = byId.get(id);
      if (!next) continue;
      const cycle = walk(next);
      if (cycle) return cycle;
    }
    path.pop();
    settled.add(current.id);
    return null;
  };
  return walk(task);
}

export function dependencyGate(project, task) {
  const byId = new Map((project.tasks || []).map((candidate) => [candidate.id, candidate]));
  const missing = [];
  const unresolved = [];
  for (const id of task.dependsOn || []) {
    const dependency = byId.get(id);
    if (!dependency) missing.push(id);
    else if (dependency.status !== 'resolved') unresolved.push(dependency);
  }
  return {
    self: (task.dependsOn || []).includes(task.id),
    missing,
    unresolved,
    cycle: dependencyCycle(task, byId),
  };
}

export function blocksToText(blocks) {
  if (!Array.isArray(blocks)) return '';
  const parts = [];
  for (const block of blocks) {
    if (block && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n').trim();
}
