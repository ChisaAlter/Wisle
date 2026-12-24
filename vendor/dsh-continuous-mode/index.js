import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  API_PREFIX,
  AUDIT_PHASE,
  AUTO_ENABLE_POLICY,
  AUTO_ENABLE_TOOL,
  NATIVE_REVIEW_LIMITS,
  REVIEWER_LABEL,
  REVIEW_GATE_POLICY,
  buildAuditPolicy,
  buildContinuousPolicy,
  buildSetupPolicy,
} from './lib/policies.js';
import {
  HttpError,
  boundedInteger,
  errorText,
  isHumanMessageEvent,
} from './lib/verdict.js';
import {
  inspectCompanionPackage,
  loadPersistedState,
  writePersistedState,
} from './lib/state-io.js';
import { cleanupReviewer, waitForReviewerTurn } from './lib/reviewer.js';
import { handleContinuousHttp } from './lib/http.js';
import {
  buildStatusSnapshot,
  createReworkGoalFor,
  enableAutomaticallyFor,
  handleGoalChangedFor,
  reconcileAgent,
  runBlindReviewLoop,
  setEnabledFor,
} from './lib/reconcile.js';
import {
  applyBlindVerdictFor,
  createLegacyAuditGoalFor,
  ensureGoalArmedFor,
  handleNativeWorkCompleteFor,
  reconcileGoalOwnershipFor,
  stopAfterReviewFor,
} from './lib/review-lifecycle.js';

let configSchema;
try {
  const schemastery = await import('@deepseek-ai/schemastery');
  configSchema = schemastery.default ?? schemastery;
} catch {
  // Plain Node unit tests do not ship the DSH runtime's schema package.
}

export const name = 'dsh-continuous-mode';
export const inject = ['agents', 'goals', 'systemPrompt', 'webServer', 'tools'];
export const Config = configSchema?.object
  ? configSchema.object({
      autoEnable: configSchema.boolean()
        .default(false)
        .description('AI 自主开启')
        .extra('info', '开启后，智能体在遇到复杂、多步骤任务时可自行开启持续模式并创建任务目标（若你手动关闭过持续模式，智能体不会再次自动开启）。关闭后，仅能由你在模型菜单中手动开启。')
        .volatile(),
      maxIterations: configSchema.number()
        .default(48)
        .description('最大整改次数')
        .extra('info', '设置持续模式允许的最大整改次数（默认 48 次）。每次独立复核未通过并开启新一轮整改计为一次；达到上限后自动关闭持续模式并向你汇报当前结果。')
        .volatile(),
      maxWallMinutes: configSchema.number()
        .default(1440)
        .description('最长运行时长')
        .extra('info', '设置单次持续模式的最长实际运行时间（单位：分钟，默认 1440 分钟即 24 小时）。到达上限后，不会再开启新一轮工作，待当前工作结束后交还控制权。')
        .volatile(),
      maxTotalRounds: configSchema.number()
        .default(1024)
        .description('最大自动轮次')
        .extra('info', '设置跨所有整改目标累计的自动工作轮次上限（默认 1024 轮）。达到上限后停止开启新的工作轮次。')
        .volatile(),
      maxReviewFailures: configSchema.number()
        .default(3)
        .description('复核失败重试次数')
        .extra('info', '设置独立复核不可用或未返回有效结论时的最大尝试次数（默认 3 次）。重试次数用尽后会关闭持续模式，不会把未复核的工作当作通过。')
        .volatile(),
      reviewTimeoutMinutes: configSchema.number()
        .default(20)
        .description('单次复核超时')
        .extra('info', '设置单次独立复核的最长等待时间（单位：分钟，默认 20 分钟）。超时后计为一次复核失败，并按最大重试次数自动重试。')
        .volatile(),
    })
  : undefined;

const OWNERSHIP_REGISTRY = Symbol.for('dsh.continuous-mode.ownership.v1');
const ownershipRegistry = globalThis[OWNERSHIP_REGISTRY] instanceof Set
  ? globalThis[OWNERSHIP_REGISTRY]
  : (globalThis[OWNERSHIP_REGISTRY] = new Set());

function buildReviewLimits(options) {
  const reviewTimeoutMinutes = boundedInteger(
    options.reviewTimeoutMinutes,
    NATIVE_REVIEW_LIMITS.reviewTimeoutMs / 60000,
    1,
    24 * 60,
  );
  return {
    maxIterations: boundedInteger(options.maxIterations, NATIVE_REVIEW_LIMITS.maxIterations, 1, 10000),
    maxWallMinutes: boundedInteger(options.maxWallMinutes, NATIVE_REVIEW_LIMITS.maxWallMinutes, 1, 60 * 24 * 30),
    maxTotalRounds: boundedInteger(options.maxTotalRounds, NATIVE_REVIEW_LIMITS.maxTotalRounds, 1, 100000),
    maxReviewFailures: boundedInteger(options.maxReviewFailures, NATIVE_REVIEW_LIMITS.maxReviewFailures, 1, 10),
    reviewTimeoutMs: boundedInteger(options.reviewTimeoutMs, reviewTimeoutMinutes * 60 * 1000, 50, 12 * 60 * 60 * 1000),
    reviewRetryDelayMs: boundedInteger(options.reviewRetryDelayMs, NATIVE_REVIEW_LIMITS.reviewRetryDelayMs, 1, 60 * 1000),
  };
}

function buildAutoEnableToolSpec(service) {
  return {
    name: AUTO_ENABLE_TOOL,
    description: 'Turn Persistent quality mode ON for this direct-human session and create its single native goal from an outcome-focused objective you author. Call this ONLY when the current user request is a genuinely complex, multi-step deliverable that benefits from extra autonomous work, verification and refinement. Do not call it for simple questions, small edits or after the user disabled the mode manually. This atomically enables the switch and creates the goal; do not call create_goal separately.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        objective: {
          type: 'string',
          minLength: 8,
          maxLength: 4000,
          description: 'Outcome-focused goal in your own words: desired deliverable, constraints, quality bar and how completion should be judged.',
        },
      },
      required: ['objective'],
    },
    host: 'independent',
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          enabled: { type: 'boolean' },
          goalId: { type: 'string' },
          objective: { type: 'string' },
          phase: { type: 'string' },
          activation: { type: 'string' },
          created: { type: 'boolean' },
          message: { type: 'string' },
        },
        required: ['ok', 'enabled', 'goalId', 'objective', 'phase', 'activation', 'created', 'message'],
      },
      render: (_args, value) => [{ type: 'text', text: value?.message ?? 'Persistent quality mode enabled.' }],
    },
    execute: async (args, exec) => {
      try {
        const result = await service.enableAutomatically(exec?.agent, args?.objective);
        return {
          ok: true,
          enabled: true,
          goalId: result.goalId,
          objective: result.objective,
          phase: result.phase,
          activation: result.activation,
          created: result.created,
          message: `${result.created ? 'Persistent quality mode is now ON and its native goal is created.' : 'Persistent quality mode is ON and its existing goal is active.'} Continue working on the objective now; do not call create_goal again for this request.`,
        };
      } catch (error) {
        throw new Error(errorText(error));
      }
    },
  };
}

function toDisposer(handle) {
  if (typeof handle === 'function') return handle;
  if (typeof handle?.dispose === 'function') return () => handle.dispose();
  return undefined;
}

function readOptionalService(ctx, key) {
  if (!ctx) return undefined;
  if (typeof ctx.get === 'function') {
    try { return ctx.get(key); } catch { /* optional Cordis service lookup */ return undefined; }
  }
  return ctx[key];
}

export class ContinuousModeService {
  constructor(ctx, options = {}) {
    this.ctx = ctx;
    this.agents = ctx.agents;
    this.goals = ctx.goals;
    this.agentTeams = options.agentTeams ?? readOptionalService(ctx, 'agentTeams');
    this.systemPrompt = ctx.systemPrompt;
    this.webServer = ctx.webServer;
    this.tools = options.tools ?? ctx.tools ?? readOptionalService(ctx, 'tools');
    const autoEnableOption = options.autoEnable;
    this._autoEnableRegistered = false;
    Object.defineProperty(this, 'autoEnable', {
      enumerable: true,
      get() { return this.syncAutoEnableTool(); },
    });
    this._readAutoEnable = () => {
      let value = autoEnableOption;
      if (typeof value?.get === 'function') value = value.get();
      else if (typeof value === 'function') value = value();
      return value === true;
    };
    this.autoToolRegistered = false;
    this.logger = options.logger ?? readOptionalService(ctx, 'logger') ?? console;
    this.stateDir = options.stateDir ?? join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'continuous-mode');
    this.stateFile = join(this.stateDir, 'state.json');
    this.records = new Map();
    this.suppressed = new Set();
    this.lastStops = new Map();
    this.chains = new Map();
    this.reviewRuns = new Map();
    this.reviewTasks = new Set();
    this.cleanupTasks = new Set();
    this.retryTimers = new Map();
    const profileName = process.env.DSH_PROFILE || 'web';
    this.companionDir = options.companionDir
      ?? process.env.DSH_PROFILE_DIR
      ?? (process.env.DSH_HOME ? join(process.env.DSH_HOME, 'profiles', profileName) : join(homedir(), '.dsh', 'profiles', profileName));
    this.companionCacheMs = boundedInteger(options.companionCacheMs, 15000, 0, 10 * 60 * 1000);
    this.companionCache = undefined;
    this.reviewLimits = buildReviewLimits(options);
    this.offFns = [];
    this.unregisterPrompt = undefined;
    this.unregisterHttp = undefined;
    this.unregisterTool = undefined;
    this.writeChain = Promise.resolve();
    this.disposed = false;
    this.ready = Promise.resolve();
    ownershipRegistry.add(this);
  }

  ownsSession(sessionId) {
    return !this.disposed && this.records.has(sessionId);
  }

  isTeamEnabled(agent) {
    if (!agent || this.isDelegatedAgent(agent)) return false;
    const teams = this.agentTeams ?? readOptionalService(this.ctx, 'agentTeams');
    if (typeof teams?.isEnabled !== 'function') return false;
    try { return teams.isEnabled(agent) === true; } catch { return false; }
  }

  getDesktopAdmission() {
    return readOptionalService(this.ctx, 'desktopTaskAdmission');
  }

  isDesktopAdmissionOpen() {
    const admission = this.getDesktopAdmission();
    if (typeof admission?.check !== 'function') return true;
    try { return admission.check() !== false; } catch { return true; }
  }

  trackCleanup(promise) {
    const tracked = Promise.resolve(promise);
    this.cleanupTasks.add(tracked);
    tracked.finally(() => { this.cleanupTasks.delete(tracked); });
    return tracked;
  }

  start() {
    this.ready = loadPersistedState(this.stateFile, this)
      .catch((error) => { this.logger.warn?.(`[continuous-mode] could not load saved state: ${errorText(error)}`); })
      .then(() => {
        if (this.disposed) return;
        this.registerPrompt();
        this.syncAutoEnableTool();
        this.reconcileAll();
      });
    this.offFns.push(
      this.ctx.on('goal/changed', (payload) => this.whenReady(() => this.onGoalChanged(payload))),
      this.ctx.on('agent/created', (payload) => this.whenReady(() => this.onAgentCreated(payload))),
      this.ctx.on('agent/status', (payload) => this.whenReady(() => this.onAgentStatus(payload))),
      this.ctx.on('agent/error', (payload) => this.whenReady(() => this.onAgentError(payload))),
      this.ctx.on('session/event', (session, event) => this.whenReady(() => this.onSessionEvent(session, event))),
    );
    this.registerHttp();
  }

  whenReady(fn) {
    return this.ready
      .then(() => (this.disposed ? undefined : fn()))
      .catch((error) => { this.logger.warn?.(`[continuous-mode] event handling failed: ${errorText(error)}`); });
  }

  syncAutoEnableTool() {
    const enabled = this._readAutoEnable();
    if (enabled && !this._autoEnableRegistered && !this.disposed) {
      this._autoEnableRegistered = true;
      this.registerTool();
    } else if (!enabled && this._autoEnableRegistered) {
      this._autoEnableRegistered = false;
      try { this.unregisterTool?.(); } catch (error) { this.logger.warn?.(`[continuous-mode] tool unregister failed: ${errorText(error)}`); }
      this.unregisterTool = undefined;
      this.autoToolRegistered = false;
    }
    return enabled;
  }

  registerPrompt() {
    if (this.unregisterPrompt || this.disposed) return;
    this.unregisterPrompt = this.systemPrompt.section({
      name: 'continuous-mode:policy',
      order: this.systemPrompt.getSectionOrder('TOOL_GOAL') + 1,
      retirement: 'The continuous-mode policy is no longer active.',
      text: (context) => {
        const agent = context?.agent;
        if (this.isDelegatedAgent(agent)) return '';
        const id = agent?.id;
        const rec = id ? this.records.get(id) : undefined;
        if (!rec) return id && this.autoEnable && this.autoToolRegistered && !this.suppressed.has(id) ? AUTO_ENABLE_POLICY : '';
        const teamEnabled = this.isTeamEnabled(agent);
        if (rec.phase === AUDIT_PHASE) return rec.reviewMode === true ? REVIEW_GATE_POLICY : buildAuditPolicy(teamEnabled);
        return rec.goalId === undefined
          ? buildSetupPolicy(teamEnabled)
          : buildContinuousPolicy(teamEnabled, rec.reworkGuidance);
      },
    });
  }

  isDelegatedAgent(agent) {
    const header = agent?.session?.header;
    if (!header) return false;
    return header.origin === 'subagent' || (Number.isFinite(header.delegationDepth) && header.delegationDepth > 0);
  }

  registerTool() {
    if (this.unregisterTool || this.disposed || !this.tools || typeof this.tools.register !== 'function') {
      if (!this.disposed) this.logger.warn?.('[continuous-mode] tools.register is unavailable; automatic enabling was not registered');
      return;
    }
    try {
      this.unregisterTool = toDisposer(this.tools.register(buildAutoEnableToolSpec(this)));
      this.autoToolRegistered = true;
    } catch (error) {
      this.logger.warn?.(`[continuous-mode] could not register automatic enabling tool: ${errorText(error)}`);
    }
  }

  registerHttp() {
    if (!this.webServer || typeof this.webServer.register !== 'function') {
      this.logger.warn?.('[continuous-mode] webServer.register is unavailable; composer toggle API was not registered');
      return;
    }
    this.unregisterHttp = toDisposer(this.webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      auth: 'required',
      handler: (request, response, peer) => this.handleHttp(request, response, peer),
    }));
  }

  writeNow() { return writePersistedState(this.stateDir, this.stateFile, this); }

  persist() {
    const next = this.writeChain
      .catch((error) => { this.logger.warn?.(`[continuous-mode] previous state write failed: ${errorText(error)}`); })
      .then(() => this.writeNow());
    this.writeChain = next;
    return next;
  }

  persistBestEffort(contextLabel = 'save state') {
    return this.persist().catch((error) => { this.logger.warn?.(`[continuous-mode] could not ${contextLabel}: ${errorText(error)}`); });
  }

  queueSave() { void this.persistBestEffort('save state'); }
  supportsBlindReview() { return typeof this.agents?.create === 'function'; }

  cancelReview(sessionId) {
    const run = this.reviewRuns.get(sessionId);
    if (run) {
      run.cancelled = true;
      run.wake?.();
      this.reviewRuns.delete(sessionId);
      void this.releaseReviewer(run);
    }
    const timer = this.retryTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.retryTimers.delete(sessionId);
    }
  }

  scheduleReconcileRetry(agent, rec, delayMs = this.reviewLimits.reviewRetryDelayMs) {
    const sessionId = agent?.id;
    if (!sessionId || this.disposed || this.records.get(sessionId) !== rec || this.retryTimers.has(sessionId)) return;
    const timer = setTimeout(() => {
      this.retryTimers.delete(sessionId);
      if (!this.disposed && this.records.get(sessionId) === rec) void this.enqueueReconcile(agent);
    }, Math.max(0, delayMs));
    timer.unref?.();
    this.retryTimers.set(sessionId, timer);
  }

  async pauseGoalQuietly(agent, goalId) {
    if (!agent || !goalId) return;
    try {
      const live = this.goals.get(agent);
      if (live && live.id === goalId && live.phase === 'active') {
        await this.goals.pause(agent, { id: live.id, revision: live.revision });
      }
    } catch (error) {
      this.logger.warn?.(`[continuous-mode] could not pause goal ${goalId}: ${errorText(error)}`);
    }
  }

  releaseReviewer(run) {
    const reviewer = run?.reviewer;
    if (!reviewer) return Promise.resolve();
    run.reviewer = undefined;
    if (run.handle === reviewer.handle) run.handle = undefined;
    return this.trackCleanup(cleanupReviewer(this, reviewer.handle, reviewer.childId, reviewer.workspace));
  }

  waitForReviewer(agent, objective, run) { return waitForReviewerTurn(this, agent, objective, run); }
  stopAfterReview(agent, rec, reason, detail) { return stopAfterReviewFor(this, agent, rec, reason, detail); }
  applyBlindVerdict(agent, rec, goal, verdict, run) { return applyBlindVerdictFor(this, agent, rec, goal, verdict, run); }
  runBlindReview(agent, rec, goal, run) { return runBlindReviewLoop(this, agent, rec, goal, run); }
  createReworkGoal(agent, rec) { return createReworkGoalFor(this, agent, rec); }
  handleNativeWorkComplete(agent, rec, goal) { return handleNativeWorkCompleteFor(this, agent, rec, goal); }
  reconcileGoalOwnership(agent, rec, goal) { return reconcileGoalOwnershipFor(this, agent, rec, goal); }
  createLegacyAuditGoal(agent, rec, goal) { return createLegacyAuditGoalFor(this, agent, rec, goal); }
  ensureGoalArmed(agent, rec, goal) { return ensureGoalArmedFor(this, agent, rec, goal); }
  reconcileInner(agent) { return reconcileAgent(this, agent); }
  status(sessionId) { return buildStatusSnapshot(this, sessionId); }
  onGoalChanged(payload) { handleGoalChangedFor(this, payload); }
  enableAutomatically(agent, rawObjective) { return enableAutomaticallyFor(this, agent, rawObjective); }
  setEnabled(sessionId, enabled, options = {}) { return setEnabledFor(this, sessionId, enabled, options); }
  handleHttp(request, response, peer) { return handleContinuousHttp(this, request, response, peer); }
  publicReview(rec) { return rec?.lastReview ?? null; }

  waitReviewRetryDelay(run) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { run.wake = undefined; resolve(); }, this.reviewLimits.reviewRetryDelayMs);
      timer.unref?.();
      run.wake = () => { clearTimeout(timer); resolve(); };
    });
  }

  registerReviewAdmission(sessionId, run) {
    const admission = this.getDesktopAdmission();
    if (typeof admission?.registerTask !== 'function') return null;
    const taskId = `continuous-review:${sessionId}:${randomUUID().slice(0, 8)}`;
    const lease = admission.registerTask(taskId, {
      kind: 'continuous-review',
      label: REVIEWER_LABEL,
      owner: sessionId,
      onCancel: () => { if (!run.cancelled) this.cancelReview(sessionId); },
    });
    return () => {
      try {
        if (typeof lease?.unregister === 'function') lease.unregister();
        else if (typeof lease?.done === 'function') lease.done();
        else admission.unregisterTask?.(taskId);
      } catch (error) {
        this.logger.warn?.(`[continuous-mode] admission unregister failed: ${errorText(error)}`);
      }
    };
  }

  launchBlindReview(agent, rec, goal) {
    if (this.reviewRuns.has(agent.id) || rec.reviewing || this.disposed) return;
    if (!this.isDesktopAdmissionOpen()) {
      this.logger.warn?.(`[continuous-mode] ${agent.id}: desktop admission locked; deferring independent review.`);
      this.stopRecord(agent, agent.id, 'desktop-maintenance', '应用正在退出或维护，已安全停止独立复核。');
      this.queueSave();
      return;
    }
    const run = { cancelled: false, settled: false, handle: undefined };
    this.reviewRuns.set(agent.id, run);
    rec.reviewing = true;
    rec.stage = 'reviewing';
    rec.reviewStartedAt = Date.now();
    const task = this.runBlindReview(agent, rec, goal, run);
    run.promise = task;
    this.reviewTasks.add(task);
    task
      .catch((error) => { this.logger.warn?.(`[continuous-mode] blind review task rejected: ${errorText(error)}`); })
      .finally(() => {
        this.reviewTasks.delete(task);
        if (!run.settled && this.reviewRuns.get(agent.id) === run) this.reviewRuns.delete(agent.id);
      });
  }

  stopRecord(agent, sessionId, reason, detail) {
    const rec = this.records.get(sessionId);
    if (!rec) return false;
    delete rec.reworkGuidance;
    this.cancelReview(sessionId);
    const stopped = this.disableRecord(sessionId, reason, detail);
    if (stopped && rec.lastReview) {
      const stop = this.lastStops.get(sessionId);
      if (stop) stop.review = rec.lastReview;
    }
    return stopped;
  }

  setRecordError(sessionId, error) {
    const rec = this.records.get(sessionId);
    if (!rec) return;
    rec.lastError = errorText(error);
    this.logger.warn?.(`[continuous-mode] ${sessionId}: ${rec.lastError}`);
  }

  reconcileAll() {
    for (const [sessionId, rec] of [...this.records]) {
      if (rec.suspended || (rec.goalId === undefined && rec.phase !== AUDIT_PHASE)) continue;
      const agent = this.agents.get(sessionId);
      if (agent) this.enqueueReconcile(agent);
    }
  }

  onAgentCreated(payload) {
    const agent = payload?.agent;
    if (agent && this.records.has(agent.id)) this.enqueueReconcile(agent);
  }

  onAgentStatus(payload) {
    const agent = payload?.agent;
    if (agent && payload?.status === 'idle' && this.records.has(agent.id)) this.enqueueReconcile(agent);
  }

  onAgentError(payload) {
    const agent = payload?.agent;
    if (!agent || !this.records.has(agent.id)) return;
    this.pauseManagedGoal(agent, this.records.get(agent.id));
    this.stopRecord(agent, agent.id, 'agent-error');
    this.queueSave();
  }

  pauseManagedGoal(agent, rec) {
    if (!agent || !rec || rec.goalId === undefined) return;
    try {
      const goal = this.goals.get(agent);
      if (!goal || goal.id !== rec.goalId || goal.phase !== 'active') return;
      rec.adjusting = true;
      let result;
      try { result = this.goals.pause(agent, { id: goal.id, revision: goal.revision }); } finally { delete rec.adjusting; }
      Promise.resolve(result).catch((error) => { this.logger.warn?.(`[continuous-mode] pause managed goal failed: ${errorText(error)}`); });
    } catch (error) {
      this.logger.warn?.(`[continuous-mode] pause managed goal threw: ${errorText(error)}`);
    }
  }

  onSessionEvent(session, event) {
    const sessionId = session?.id;
    const rec = sessionId && this.records.get(sessionId);
    if (!rec || !event) return;
    if (isHumanMessageEvent(event) && (rec.phase === AUDIT_PHASE || rec.reviewing === true || rec.stage === 'reworking')) {
      rec.reviewDirty = true;
    }
    if (event.type === 'turn/end') {
      const kind = event.data?.reason?.kind;
      if (kind && kind !== 'completed') {
        const agent = this.agents.get(sessionId);
        this.suppressAutomatic(sessionId);
        this.pauseManagedGoal(agent, rec);
        this.stopRecord(agent, sessionId, kind === 'aborted' ? 'aborted' : 'interrupted');
        this.queueSave();
      }
    }
  }

  disableRecord(sessionId, reason, detail) {
    if (!this.records.has(sessionId)) return false;
    this.records.delete(sessionId);
    this.lastStops.delete(sessionId);
    const stop = { reason, at: Date.now() };
    if (typeof detail === 'string' && detail) stop.detail = detail;
    this.lastStops.set(sessionId, stop);
    if (this.lastStops.size > 200) {
      const oldest = this.lastStops.keys().next().value;
      if (oldest !== undefined) this.lastStops.delete(oldest);
    }
    return true;
  }

  enqueueReconcile(agent) {
    const sessionId = agent.id;
    const previous = this.chains.get(sessionId) ?? Promise.resolve();
    const run = previous
      .catch((error) => { this.logger.warn?.(`[continuous-mode] previous reconcile failed: ${errorText(error)}`); })
      .then(() => this.reconcileInner(agent))
      .catch((error) => { this.setRecordError(sessionId, error); });
    this.chains.set(sessionId, run);
    run.finally(() => { if (this.chains.get(sessionId) === run) this.chains.delete(sessionId); });
    return run;
  }

  async inspectCompanion(force = false) {
    const now = Date.now();
    if (!force && this.companionCache && now - this.companionCache.at < this.companionCacheMs) return this.companionCache.value;
    const value = await inspectCompanionPackage(this.companionDir);
    this.companionCache = { at: now, value };
    return value;
  }

  async control(sessionId, action) {
    await this.ready;
    if (this.disposed) throw new HttpError(503, 'continuous mode service is stopping');
    if (action === 'stop') return this.setEnabled(sessionId, false);
    const rec = this.records.get(sessionId);
    const agent = this.agents.get(sessionId);
    if (!rec) throw new HttpError(409, 'continuous mode is not enabled for this session');
    if (!['pause', 'resume', 'reconcile'].includes(action)) throw new HttpError(400, 'unsupported control action');
    if (action === 'pause') return this.pauseControl(sessionId, agent, rec);
    if (action === 'resume') return this.resumeControl(sessionId, agent, rec);
    if (rec.suspended) throw new HttpError(409, 'continuous mode is paused; resume it before reconciling');
    if (!agent) throw new HttpError(404, 'session is not active');
    await this.enqueueReconcile(agent);
    return this.status(sessionId);
  }

  async pauseControl(sessionId, agent, rec) {
    if (rec.suspended) return this.status(sessionId);
    rec.suspended = true;
    try {
      const goal = agent ? this.goals.get(agent) : undefined;
      if (goal && rec.goalId !== undefined && goal.id === rec.goalId && goal.phase === 'active') {
        rec.adjusting = true;
        try { await this.goals.pause(agent, { id: goal.id, revision: goal.revision }); } finally { delete rec.adjusting; }
      }
    } catch (error) {
      rec.suspended = false;
      throw new HttpError(500, `could not pause managed goal: ${errorText(error)}`);
    }
    await this.persist().catch((error) => this.setRecordError(sessionId, error));
    return this.status(sessionId);
  }

  async resumeControl(sessionId, agent, rec) {
    if (!rec.suspended) return this.status(sessionId);
    rec.suspended = false;
    delete rec.lastError;
    await this.persist().catch((error) => this.setRecordError(sessionId, error));
    if (agent) await this.enqueueReconcile(agent);
    return this.status(sessionId);
  }

  suppressAutomatic(sessionId) {
    if (!sessionId || this.suppressed.has(sessionId)) return false;
    this.suppressed.add(sessionId);
    if (this.suppressed.size > 500) {
      const oldest = this.suppressed.values().next().value;
      if (oldest !== undefined) this.suppressed.delete(oldest);
    }
    return true;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    ownershipRegistry.delete(this);
    for (const sessionId of [...this.reviewRuns.keys()]) this.cancelReview(sessionId);
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    for (const off of this.offFns.splice(0)) {
      try {
        if (typeof off === 'function') off();
        else off?.dispose?.();
      } catch (error) {
        this.logger.warn?.(`[continuous-mode] listener cleanup failed: ${errorText(error)}`);
      }
    }
    for (const [label, fn] of [['prompt', this.unregisterPrompt], ['HTTP', this.unregisterHttp], ['tool', this.unregisterTool]]) {
      try { fn?.(); } catch (error) { this.logger.warn?.(`[continuous-mode] ${label} cleanup failed: ${errorText(error)}`); }
    }
    this.unregisterPrompt = undefined;
    this.unregisterHttp = undefined;
    this.unregisterTool = undefined;
  }
}

const activeServices = new WeakMap();

function readAutoEnable(config) {
  const value = config?.autoEnable;
  if (typeof value?.get === 'function') return value.get() === true;
  return value === true;
}

export function apply(ctx, config) {
  const previous = activeServices.get(ctx);
  if (previous) {
    try { previous.dispose(); } catch (error) { (readOptionalService(ctx, 'logger') ?? console).warn?.(`[continuous-mode] previous service dispose failed: ${errorText(error)}`); }
  }
  const service = new ContinuousModeService(ctx, {
    autoEnable: () => readAutoEnable(config),
    maxIterations: config?.maxIterations,
    maxWallMinutes: config?.maxWallMinutes,
    maxTotalRounds: config?.maxTotalRounds,
    maxReviewFailures: config?.maxReviewFailures,
    reviewTimeoutMinutes: config?.reviewTimeoutMinutes,
  });
  activeServices.set(ctx, service);
  ctx.effect(() => {
    service.start();
    return () => {
      if (activeServices.get(ctx) === service) {
        service.dispose();
        activeServices.delete(ctx);
      }
    };
  });
}
