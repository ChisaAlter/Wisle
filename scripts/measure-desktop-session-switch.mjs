#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { atomicWriteFileSync } from '../src/shared/fs-safe.js';
import { killProcessTree, spawnTreeOptions } from '../src/shared/process-tree.js';
import { createWritableSmokeDirs, electronSpawnEnv, initGitWorkspace, reservePort, writeSmokeConfig } from './smoke-workspace.mjs';
import {
  DIAG, DIAG_PAGE_JS, configureDiag, diagEnabledFor, evaluateBudgets, formatMarkdownSummary,
  resolveDiagFunctionLocations, startDiagTrace, summarizeDiagTrace,
} from './measure-desktop-session-switch-diag.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_BUDGETS_PATH = fileURLToPath(new URL('./desktop-session-perf-budgets.json', import.meta.url));

/** @typedef {{ dshRemoteMachines: number, dshRemoteStatus: number, dshAcpCatalog: number, sweepQuietBotChats: number, commandsList: number, skillsList: number, sessionFollowCount: number, sessionFollowRttMs: number | null, sessionFollowRtts: number[], sessionReadOpenCount: number, sessionReadOpenRttMs: number | null, ensureBlankCount: number, ensureBlankRttMs: number | null, firstSendAdmissionCount: number, firstSendAdmissionRttMs: number | null, wsOpenCount: number, wsCancelCount: number }} NetworkStats */
/** @typedef {{ navigationId?: string, sessionId?: string, endpoint?: string, clientRttMs?: number, clientToHostQueueMs?: number, hostToRendererQueueMs?: number, host?: Record<string, any> }} NavTraceEntry */
/** @typedef {{ scriptMs: number, layoutMs: number, recalcStyleMs: number, taskMs: number, layoutCount: number, recalcStyleCount: number, nodes: number, nodesDelta: number, listeners: number, listenersDelta: number, heapMb: number }} PerfMetricsDiff */
/** @typedef {{ scenario: string, label: string, wallMs: number, prevSession: string | null, curSession: string | null, clickSyncMs: number, domChangedMs: number | null, contentReadyMs: number, paintedMs: number, chatFlowItems: number, phase: string | null, longTasks: { count: number, totalMs: number, maxMs: number }, metrics: PerfMetricsDiff, cpu: { activeCpuMs: number, findNextMatchSyncMs: number, topSelf: Array<{ name: string, selfMs: number }> }, network: NetworkStats, navTraces: NavTraceEntry[] }} ActionResult */
/** @typedef {{ scenario: string, metric: string, observed: number | null, limit: number, delta: number | null, exceeded: boolean }} BudgetRow */

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** @param {number} value @param {number} [digits] */
const round = (value, digits = 1) => Number(value.toFixed(digits));

/** @param {NodeJS.ProcessEnv} base */
function measurementEnv(base) {
  const env = { ...base };
  delete env.ELECTRON_RUN_AS_NODE;
  for (const key of Object.keys(env)) {
    if (key === 'DSH_SMOKE' || key.startsWith('DSH_QA') || key === 'DSH_REMOTE_PHONE_HOST' || key === 'DSH_THEME_SMOKE') {
      delete env[key];
    }
  }
  env.DSH_NAV_TRACE = '1';
  return env;
}

/** @param {any} session @param {any} dshLlm @param {string} sessionId @param {number} turn @param {number} step */
function appendToolTurn(session, dshLlm, sessionId, turn, step) {
  const calls = Array.from({ length: 4 }, (_, i) => ({
    callId: `call-${sessionId}-${turn}-${i}`,
    args: JSON.stringify({ path: `src/mod-${turn}-${i}.ts`, query: 'x'.repeat(80) }),
  }));
  session.append('assistant/message', {
    stream: [], turn, step,
    message: dshLlm.createAssistantMessage({
      content: [
        { type: 'reasoning', text: `Thinking about turn ${turn} tools... ${'reason '.repeat(12)}` },
        ...calls.map((c) => ({ type: 'tool-call', id: c.callId, name: 'read', arguments: c.args })),
      ],
      source: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    }),
    usage: { inputTokens: 3000 + turn * 20, outputTokens: 250, cacheReadTokens: 1500, reasoningTokens: 40 },
  }, { surfaceOp: 'append' });
  const callEvs = calls.map((c) => session.append('tool/call', { turn, step, callId: c.callId, name: 'read', arguments: c.args }));
  for (let i = 0; i < calls.length; i += 1) {
    session.append('tool/result', {
      turn, step,
      message: dshLlm.createToolResultMessage({
        callId: calls[i].callId,
        content: [{ type: 'text', text: `File content for turn ${turn} item ${i}\n${'const line = 42;\n'.repeat(16)}` }],
        isError: false,
      }),
    }, { surfaceOp: 'append', sourceEventSeqs: [callEvs[i].seq] });
  }
  session.append('step/end', { turn, step, reason: 'tool-calls' });
  const nextStep = step + 1;
  session.append('step/start', { turn, step: nextStep });
  return nextStep;
}

/** @param {string} sessionId @param {string} title @param {number} turnCount @param {number} toolEvery @param {number} offsetMs @param {any} dshLlm */
export function buildSessionEvents(sessionId, title, turnCount, toolEvery, offsetMs, dshLlm) {
  /** @type {Array<Record<string, any>>} */ const recorded = [];
  const session = { append(/** @type {string} */ type, /** @type {any} */ data, /** @type {Record<string, any>} */ meta = {}) { const event = { type, seq: recorded.length, time: Date.now(), data, ...meta }; recorded.push(event); return event; }, snapshotEvents: () => recorded.map((event) => ({ ...event })) };
  const baseTime = Date.now() - offsetMs;
  for (let turn = 1; turn <= turnCount; turn += 1) {
    const user = session.append('user/message', dshLlm.createUserMessage({
      content: [{ type: 'text', text: `Turn ${turn} prompt: 请分析模块 ${turn} 的状态机实现并给出优化建议。` }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' });
    if (turn === 1) session.append('session/title', { title, messageSeqs: [user.seq], source: { kind: 'fallback' } });
    session.append('turn/start', { turn });
    session.append('request/header', {
      header: { config: { provider: 'deepseek-official', model: 'deepseek-v4-flash' } },
      reason: turn === 1 ? 'initial' : 'change',
    });
    let step = 1;
    session.append('step/start', { turn, step });
    if (toolEvery > 0 && turn % toolEvery === 0) step = appendToolTurn(session, dshLlm, sessionId, turn, step);
    const codeBlock = turn % 4 === 0
      ? `\n\n\`\`\`ts\n${Array.from({ length: 24 }, (_, k) => `export const step_${turn}_${k} = ${k * turn};`).join('\n')}\n\`\`\``
      : '';
    session.append('assistant/message', {
      stream: [], turn, step,
      message: dshLlm.createAssistantMessage({
        content: [{ type: 'text', text: `### 第 ${turn} 轮分析结论\n\n关于模块 ${turn} 的说明，含 **Markdown** 与代码：\n- 要点 1：减少阻塞\n- 要点 2：稳定渲染${codeBlock}` }],
        source: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      }),
      usage: { inputTokens: 3500 + turn * 20, outputTokens: 300, cacheReadTokens: 1500 },
    }, { surfaceOp: 'append' });
    session.append('step/end', { turn, step, reason: 'stop' });
    session.append('turn/end', { turn, reason: 'stop' });
  }
  const events = session.snapshotEvents().map(
    (/** @type {Record<string, unknown>} */ ev, /** @type {number} */ idx) => ({ ...ev, time: baseTime + idx + 1 }),
  );
  return { baseTime, events };
}

/** @param {string} userData @param {string} canonicalWorkspace */
async function seedSessions(userData, canonicalWorkspace) {
  const jsonlDir = path.join(ROOT, 'vendor', 'deepseek-harness', 'packages', 'session', 'session-persistence-jsonl');
  const requireFromJsonl = createRequire(path.join(jsonlDir, 'package.json'));
  const dshSessionPath = requireFromJsonl.resolve('@deepseek-ai/dsh-session');
  const requireFromSession = createRequire(dshSessionPath);
  const dshSession = await import(pathToFileURL(dshSessionPath).href);
  const dshLlm = await import(pathToFileURL(requireFromSession.resolve('@deepseek-ai/dsh-llm')).href);
  const { Context: CordisContext } = await import(pathToFileURL(requireFromJsonl.resolve('@deepseek-ai/cordis')).href);
  const { JsonlSessionPersistence } = await import(pathToFileURL(path.join(jsonlDir, 'lib', 'index.js')).href);

  const pers = new JsonlSessionPersistence(new CordisContext(), {
    root: path.join(userData, 'dsh-home', 'sessions'),
    compression: 'zstd',
    listConcurrency: 3,
  });

  /** @type {(id: string, title: string, turns: number, toolEvery: number, offsetMs: number) => Promise<void>} */
  const writeOne = async (id, title, turns, toolEvery, offsetMs) => {
    const { baseTime, events } = buildSessionEvents(id, title, turns, toolEvery, offsetMs, dshLlm);
    const handle = await pers.create({
      version: dshSession.SESSION_FORMAT_VERSION,
      id, cwd: canonicalWorkspace, createdAt: baseTime, isSeeded: false, delegationDepth: 0,
    });
    await handle.append(events);
    await handle.close();
  };

  await writeOne('perf-small-01', '轻量对话 4轮', 4, 4, 60_000);
  await writeOne('perf-mid-30', '中型对话 30轮', 30, 3, 120_000);
  await writeOne('perf-heavy-80', '重型对话 80轮', 80, 4, 180_000);
  await writeOne('perf-giant-160', '超长对话 160轮', 160, 4, 240_000);
  for (let i = 2; i <= 77; i += 1) {
    await writeOne(`perf-small-${String(i).padStart(3, '0')}`, `历史对话 #${i}`, 4, i <= 11 ? 4 : 0, 300_000 + i * 10_000);
  }

  const ro = await pers.open('perf-giant-160', { access: 'read' });
  const check = await ro.read(0);
  await ro.close();
  const listed = await pers.list();
  if (listed.length !== 80) throw new Error(`Expected 80 seeded V4 Zstd sessions, got ${listed.length}`);
  return { totalSessions: listed.length, giantEvents: check.events.length };
}

class CdpClient {
  /** @param {string} wsUrl */
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    /** @type {Map<number, { resolve: (value: any) => void, reject: (err: Error) => void }>} */
    this.pending = new Map();
    /** @type {Set<(msg: { method: string, params?: any }) => void>} */
    this.listeners = new Set();
    /** @type {WebSocket | null} */
    this.ws = null;
  }
  async connect() {
    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', () => resolve(undefined), { once: true });
      ws.addEventListener('error', (err) => reject(new Error(String(err))), { once: true });
    });
    ws.addEventListener('message', (ev) => this.handleMessage(String(ev.data)));
  }
  /** @param {string} raw */
  handleMessage(raw) {
    const msg = JSON.parse(raw);
    if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (!entry) return;
      if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else entry.resolve(msg.result);
      return;
    }
    if (typeof msg.method === 'string') for (const fn of this.listeners) fn(msg);
  }
  /** @param {(msg: { method: string, params?: any }) => void} fn */
  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  /** @param {string} method @param {Record<string, unknown>} [params] */
  send(method, params = {}) {
    const ws = this.ws;
    if (!ws) return Promise.reject(new Error('CDP WebSocket is not connected'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }
  /** @param {string} expression */
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'CDP eval error');
    return res.result?.value;
  }
  close() {
    if (!this.ws) return;
    try { this.ws.close(); } catch { this.ws = null; }
  }
}

/** @returns {NetworkStats} */
function emptyNetworkStats() {
  return {
    dshRemoteMachines: 0, dshRemoteStatus: 0, dshAcpCatalog: 0, sweepQuietBotChats: 0,
    commandsList: 0, skillsList: 0, sessionFollowCount: 0, sessionFollowRttMs: null,
    sessionFollowRtts: [], sessionReadOpenCount: 0, sessionReadOpenRttMs: null,
    ensureBlankCount: 0, ensureBlankRttMs: null, firstSendAdmissionCount: 0, firstSendAdmissionRttMs: null,
    wsOpenCount: 0, wsCancelCount: 0,
  };
}

/** @param {string} urlStr */
function parsePathname(urlStr) {
  try { return new URL(urlStr).pathname; } catch { return urlStr; }
}

/** @param {unknown} raw @returns {Record<string, any> | null} */
function safeJsonParse(raw) {
  if (typeof raw !== 'string' || raw[0] !== '{') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch { return null; }
}

/** @param {NetworkStats} stats @param {string} pathname @param {string} endpoint @param {string} rpcMethod */
function countHttpEndpoints(stats, pathname, endpoint, rpcMethod) {
  if (pathname.includes('/dsh-remote/machines')) stats.dshRemoteMachines += 1;
  if (pathname.includes('/dsh-remote/status')) stats.dshRemoteStatus += 1;
  if (pathname.includes('/dsh-acp-agents/catalog')) stats.dshAcpCatalog += 1;
  if (pathname.includes('sweepQuiet') || rpcMethod === 'bots.chats.sweepQuiet') stats.sweepQuietBotChats += 1;
  if (pathname.includes('/api/commands/list') || endpoint === 'commands/list') stats.commandsList += 1;
  if (pathname.includes('/api/skills/list') || endpoint === 'skills/list') stats.skillsList += 1;
}

class NetworkCollector {
  /** @param {CdpClient} cdp */
  constructor(cdp) {
    this.capturing = false;
    /** @type {NetworkStats} */ this.stats = emptyNetworkStats();
    /** @type {Set<string>} */ this.seenRequests = new Set();
    /** @type {Map<string, { startedAt: number, endpoint: string }>} */ this.wsFollowSentAt = new Map();
    /** @type {Map<string, { startedAt: number, endpoint: string }>} */ this.httpFollowSentAt = new Map();
    /** @type {number[]} */ this.readOpenRtts = [];
    /** @type {number[]} */ this.ensureBlankRtts = [];
    /** @type {number[]} */ this.promptAdmissionRtts = [];
    this.unsubscribe = cdp.onEvent((msg) => this.handleEvent(msg));
  }
  start() {
    this.stats = emptyNetworkStats();
    this.seenRequests.clear(); this.wsFollowSentAt.clear(); this.httpFollowSentAt.clear();
    this.readOpenRtts = []; this.ensureBlankRtts = []; this.promptAdmissionRtts = [];
    this.capturing = true;
  }
  /** @returns {NetworkStats} */
  stop() {
    this.capturing = false;
    const rtts = this.stats.sessionFollowRtts;
    this.stats.sessionFollowRttMs = rtts.length > 0 ? round(Math.max(...rtts), 1) : null;
    this.stats.sessionReadOpenRttMs = this.readOpenRtts.length > 0 ? round(Math.max(...this.readOpenRtts), 1) : null;
    this.stats.ensureBlankRttMs = this.ensureBlankRtts.length > 0 ? round(Math.max(...this.ensureBlankRtts), 1) : null;
    this.stats.firstSendAdmissionRttMs = this.promptAdmissionRtts.length > 0 ? round(this.promptAdmissionRtts[0], 1) : null;
    return { ...this.stats, sessionFollowRtts: [...rtts] };
  }
  /** @param {{ method: string, params?: any }} msg */
  handleEvent(msg) {
    if (!this.capturing) return;
    if (msg.method === 'Network.requestWillBeSent') this.handleHttpRequest(msg.params);
    else if (msg.method === 'Network.loadingFinished') this.handleHttpFinished(msg.params);
    else if (msg.method === 'Network.webSocketFrameSent') this.handleWsSent(msg.params?.response?.payloadData);
    else if (msg.method === 'Network.webSocketFrameReceived') this.handleWsReceived(msg.params?.response?.payloadData);
  }
  /** @param {string} endpoint @param {string} callId @param {Map<string, { startedAt: number, endpoint: string }>} targetMap */
  trackEndpoint(endpoint, callId, targetMap) {
    if (!callId) return;
    if (endpoint === 'session/follow' || endpoint === 'session/read/open' || endpoint === 'session/readOpen') {
      this.stats.sessionFollowCount += 1;
      if (endpoint !== 'session/follow') this.stats.sessionReadOpenCount += 1;
      targetMap.set(callId, { startedAt: performance.now(), endpoint });
      return;
    }
    if (endpoint === 'session/ensureBlank') {
      this.stats.ensureBlankCount += 1;
      targetMap.set(callId, { startedAt: performance.now(), endpoint });
    } else if (endpoint === 'session/prompt') {
      this.stats.firstSendAdmissionCount += 1;
      targetMap.set(callId, { startedAt: performance.now(), endpoint });
    }
  }
  /** @param {any} params */
  handleHttpRequest(params) {
    const reqId = typeof params?.requestId === 'string' ? params.requestId : '';
    if (reqId && this.seenRequests.has(reqId)) return;
    if (reqId) this.seenRequests.add(reqId);
    const pathname = parsePathname(String(params?.request?.url || ''));
    const body = safeJsonParse(params?.request?.postData);
    const endpoint = typeof body?.endpoint === 'string' ? body.endpoint : '';
    const rpcMethod = typeof body?.method === 'string' ? body.method : '';
    countHttpEndpoints(this.stats, pathname, endpoint, rpcMethod);
    this.trackEndpoint(endpoint, reqId, this.httpFollowSentAt);
  }
  /** @param {any} params */
  handleHttpFinished(params) {
    const reqId = typeof params?.requestId === 'string' ? params.requestId : '';
    const entry = this.httpFollowSentAt.get(reqId);
    if (entry === undefined) return;
    this.httpFollowSentAt.delete(reqId);
    const rtt = round(performance.now() - entry.startedAt, 1);
    if (entry.endpoint === 'session/ensureBlank') {
      this.ensureBlankRtts.push(rtt);
      return;
    }
    if (entry.endpoint === 'session/prompt') {
      this.promptAdmissionRtts.push(rtt);
      return;
    }
    this.stats.sessionFollowRtts.push(rtt);
    if (entry.endpoint !== 'session/follow') this.readOpenRtts.push(rtt);
  }
  /** @param {unknown} payload */
  handleWsSent(payload) {
    const frame = safeJsonParse(payload);
    if (!frame) return;
    const kind = String(frame.type || frame.op || '');
    const endpoint = String(frame.endpoint || frame.method || '');
    const callId = String(frame.streamId ?? frame.id ?? '');
    if (kind === 'open') this.stats.wsOpenCount += 1;
    if (kind === 'cancel') this.stats.wsCancelCount += 1;
    if (endpoint === 'commands/list') this.stats.commandsList += 1;
    if (endpoint === 'skills/list') this.stats.skillsList += 1;
    this.trackEndpoint(endpoint, callId, this.wsFollowSentAt);
  }
  /** @param {unknown} payload */
  handleWsReceived(payload) {
    const frame = safeJsonParse(payload);
    if (!frame) return;
    const callId = frame.streamId != null ? String(frame.streamId) : (frame.id != null ? String(frame.id) : '');
    const entry = callId ? this.wsFollowSentAt.get(callId) : undefined;
    if (entry === undefined) return;
    this.wsFollowSentAt.delete(callId);
    const rtt = round(performance.now() - entry.startedAt, 1);
    if (entry.endpoint === 'session/ensureBlank') {
      this.ensureBlankRtts.push(rtt);
      return;
    }
    if (entry.endpoint === 'session/prompt') {
      this.promptAdmissionRtts.push(rtt);
      return;
    }
    this.stats.sessionFollowRtts.push(rtt);
    if (entry.endpoint !== 'session/follow') this.readOpenRtts.push(rtt);
  }
}

/** @param {any} profile */
function buildProfileIndex(profile) {
  /** @type {Map<number, { id: number, fn: string, url: string, line: number, selfUs: number }>} */ const nodes = new Map();
  /** @type {Map<number, number>} */ const parentOf = new Map();
  for (const n of profile?.nodes || []) {
    nodes.set(n.id, { id: n.id, fn: n.callFrame?.functionName || '(anonymous)', url: n.callFrame?.url || '', line: (n.callFrame?.lineNumber ?? 0) + 1, selfUs: 0 });
    for (const c of n.children || []) parentOf.set(c, n.id);
  }
  return { nodes, parentOf };
}

/** @param {number} startId @param {Map<number, { fn: string }>} nodes @param {Map<number, number>} parentOf @param {string} needle */
function chainMatches(startId, nodes, parentOf, needle) {
  /** @type {Set<number>} */
  const seen = new Set();
  /** @type {number | undefined} */
  let cur = startId;
  while (cur !== undefined && !seen.has(cur)) {
    seen.add(cur);
    if (nodes.get(cur)?.fn.includes(needle)) return true;
    cur = parentOf.get(cur);
  }
  return false;
}

/** @param {any} profile @param {number} [limit] */
function summarizeCpuProfile(profile, limit = 8) {
  const { nodes, parentOf } = buildProfileIndex(profile);
  const samples = Array.isArray(profile?.samples) ? profile.samples : [];
  const deltas = Array.isArray(profile?.timeDeltas) ? profile.timeDeltas : [];
  let activeUs = 0;
  let findNextMatchSyncUs = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const dt = deltas[i] || 0;
    const leaf = nodes.get(samples[i]);
    if (!leaf || leaf.fn === '(idle)' || leaf.fn === '(program)') continue;
    activeUs += dt;
    leaf.selfUs += dt;
    if (chainMatches(leaf.id, nodes, parentOf, 'findNextMatchSync')) findNextMatchSyncUs += dt;
  }
  /** @type {Map<string, number>} */
  const bySelf = new Map();
  for (const n of nodes.values()) {
    if (n.selfUs <= 0) continue;
    let url = n.url.replace(/^http:\/\/127\.0\.0\.1:\d+\//, '');
    if (url.length > 70) url = `${url.slice(0, 32)}...${url.slice(-32)}`;
    const key = `${n.fn} @ ${url}:${n.line}`;
    bySelf.set(key, (bySelf.get(key) || 0) + n.selfUs);
  }
  const topSelf = [...bySelf.entries()]
    .map(([name, us]) => ({ name, selfMs: round(us / 1000, 1) }))
    .sort((a, b) => b.selfMs - a.selfMs)
    .slice(0, limit);
  return { activeCpuMs: round(activeUs / 1000, 1), findNextMatchSyncMs: round(findNextMatchSyncUs / 1000, 1), topSelf };
}

/** @param {{ metrics?: Array<{ name: string, value: number }> }} res */
function metricsMap(res) {
  /** @type {Record<string, number>} */
  const out = {};
  for (const m of res.metrics || []) out[m.name] = m.value;
  return out;
}

/** @param {Record<string, number>} before @param {Record<string, number>} after @returns {PerfMetricsDiff} */
function diffMetrics(before, after) {
  const ms = (/** @type {string} */ k) => round(((after[k] || 0) - (before[k] || 0)) * 1000, 1);
  const num = (/** @type {string} */ k) => Math.round((after[k] || 0) - (before[k] || 0));
  return {
    scriptMs: ms('ScriptDuration'), layoutMs: ms('LayoutDuration'),
    recalcStyleMs: ms('RecalcStyleDuration'), taskMs: ms('TaskDuration'),
    layoutCount: num('LayoutCount'), recalcStyleCount: num('RecalcStyleCount'),
    nodes: Math.round(after.Nodes || 0), nodesDelta: num('Nodes'),
    listeners: Math.round(after.JSEventListeners || 0), listenersDelta: num('JSEventListeners'),
    heapMb: round((after.JSHeapUsedSize || 0) / (1024 * 1024), 1),
  };
}

/** @param {number[]} values */
function linearSlope(values) {
  const n = values.length;
  if (n < 2) return 0;
  let sx = 0; let sy = 0; let sxy = 0; let sxx = 0;
  for (let i = 0; i < n; i += 1) {
    sx += i; sy += values[i]; sxy += i * values[i]; sxx += i * i;
  }
  const denom = n * sxx - sx * sx;
  return denom === 0 ? 0 : round((n * sxy - sx * sy) / denom, 2);
}

/** @param {number[]} sorted @param {number} ratio */
function percentile(sorted, ratio) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1));
  return round(sorted[idx], 1);
}

/** @param {number} cdpPort @param {number} port */
async function waitForHarnessTarget(cdpPort, port) {
  const deadline = Date.now() + 90_000;
  /** @type {string[]} */
  let lastTargets = [];
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json`);
      /** @type {Array<{ type?: string, url?: string, webSocketDebuggerUrl?: string }>} */
      const list = await res.json();
      lastTargets = list.map((t) => `${t.type}:${t.url}`);
      const target = list.find((t) => t.url && t.url.startsWith(`http://127.0.0.1:${port}/`));
      if (target?.webSocketDebuggerUrl) return target;
    } catch {
      await sleep(300);
      continue;
    }
    await sleep(350);
  }
  throw new Error(`Timed out waiting for Harness target on port ${port}. targets=${JSON.stringify(lastTargets)}`);
}

/** @param {CdpClient} cdp */
async function waitForWorkbenchReady(cdp) {
  for (let i = 0; i < 120; i += 1) {
    const ready = await cdp.eval(`(() => {
      const btn = [...document.querySelectorAll('button')].find(b => /继续|Continue/i.test(b.textContent || ''));
      if (btn && btn.closest('[role="dialog"]')) btn.click();
      return {
        hasSidebar: !!document.querySelector('[data-dsh-sidebar]'),
        rows: document.querySelectorAll('[data-row-key^="session:"]').length,
        conv: document.querySelector('[data-conversation-session]')?.getAttribute('data-conversation-session') || null,
      };
    })()`);
    if (ready?.hasSidebar && ready.rows >= 4 && ready.conv) return ready;
    await sleep(400);
  }
  throw new Error('Timed out waiting for desktop workbench sidebar and initial conversation');
}

// Diagnostics helpers live in ./measure-desktop-session-switch-diag.mjs.

/** @param {CdpClient} cdp @param {NetworkCollector} net @param {string} scenario @param {string} label @param {string} actionJs @param {string} checkFnJs @param {number} [settleMs] @returns {Promise<ActionResult>} */
async function measureAction(cdp, net, scenario, label, actionJs, checkFnJs, settleMs = 350) {
  const diag = diagEnabledFor(scenario);
  await cdp.eval(`(() => { window.__perfLongTasks = []; window.__DSH_NAV_TRACE__ = true; window.__dshNavTraces = []; return true; })()`);
  if (diag && DIAG.deep) await cdp.eval('window.__diag.begin()');
  const trace = diag ? await startDiagTrace(cdp) : null;
  net.start();
  const before = metricsMap(await cdp.send('Performance.getMetrics'));
  await cdp.send('Profiler.start');
  const wall0 = performance.now();
  const inPage = await cdp.eval(`(async () => {
    const diagMark = ${diag ? '(name) => performance.mark(name)' : '() => {}'};
    const t0 = performance.now();
    const prevSession = document.querySelector('[data-conversation-session]')?.getAttribute('data-conversation-session') || null;
    const checkFn = ${checkFnJs};
    let domChangedAt = null;
    let resolved = false;
    const done = new Promise((resolve) => {
      const inspect = () => {
        if (resolved) return;
        const cur = document.querySelector('[data-conversation-session]')?.getAttribute('data-conversation-session') || null;
        if (domChangedAt === null && cur !== prevSession) domChangedAt = performance.now() - t0;
        if (checkFn(prevSession, cur)) {
          resolved = true; mo.disconnect(); clearTimeout(timer); resolve(cur);
        }
      };
      const mo = new MutationObserver(() => inspect());
      mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-conversation-session', 'data-content-phase'] });
      const timer = setTimeout(() => {
        if (!resolved) { resolved = true; mo.disconnect(); resolve(document.querySelector('[data-conversation-session]')?.getAttribute('data-conversation-session') || null); }
      }, 15000);
      const clickStart = performance.now();
      window.__diagClock = { perfNow: clickStart, dateNow: Date.now(), timeOrigin: performance.timeOrigin };
      diagMark('diag:click-start');
      ${actionJs}
      diagMark('diag:click-sync-end');
      window.__clickSyncMs = Number((performance.now() - clickStart).toFixed(1));
      inspect();
    });
    const curSession = await done;
    const contentReadyMs = Number((performance.now() - t0).toFixed(1));
    diagMark('diag:content-ready');
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const paintedMs = Number((performance.now() - t0).toFixed(1));
    diagMark('diag:painted');
    await new Promise(r => setTimeout(r, ${settleMs}));
    return {
      prevSession, curSession, clickSyncMs: window.__clickSyncMs,
      domChangedMs: domChangedAt === null ? null : Number(domChangedAt.toFixed(1)),
      contentReadyMs, paintedMs,
      chatFlowItems: document.querySelectorAll('[data-chat-flow-key]').length,
      phase: document.querySelector('[data-content-phase]')?.getAttribute('data-content-phase') || null,
      longTasks: Array.isArray(window.__perfLongTasks) ? [...window.__perfLongTasks] : [],
      navTraces: Array.isArray(window.__dshNavTraces) ? [...window.__dshNavTraces] : [],
      diagClock: window.__diagClock || null,
    };
  })()`);
  const wallMs = round(performance.now() - wall0, 1);
  const { profile } = await cdp.send('Profiler.stop');
  const after = metricsMap(await cdp.send('Performance.getMetrics'));
  const network = net.stop();
  const lt = Array.isArray(inPage.longTasks) ? inPage.longTasks : [];
  if (diag && trace && DIAG.outDir) {
    const events = await trace.stop();
    const dom = DIAG.deep ? await cdp.eval('window.__diag.end()') : null;
    const dir = path.join(DIAG.outDir, 'diag');
    mkdirSync(dir, { recursive: true });
    atomicWriteFileSync(path.join(dir, `${scenario}.trace.json`), JSON.stringify({ traceEvents: events }));
    atomicWriteFileSync(path.join(dir, `${scenario}.cpuprofile`), JSON.stringify(profile));
    const summary = summarizeDiagTrace(events, inPage.diagClock || {});
    atomicWriteFileSync(path.join(dir, `${scenario}.diag.json`), JSON.stringify({
      scenario, mode: DIAG.deep ? 'deep' : 'light', paintedMs: inPage.paintedMs, contentReadyMs: inPage.contentReadyMs, longTasks: lt,
      metrics: diffMetrics(before, after),
      navTraces: inPage.navTraces, trace: summary, dom,
    }, null, 2) + '\n');
  }
  return {
    scenario, label, wallMs,
    prevSession: inPage.prevSession, curSession: inPage.curSession,
    clickSyncMs: inPage.clickSyncMs, domChangedMs: inPage.domChangedMs,
    contentReadyMs: inPage.contentReadyMs, paintedMs: inPage.paintedMs,
    chatFlowItems: inPage.chatFlowItems, phase: inPage.phase,
    longTasks: {
      count: lt.length,
      totalMs: round(lt.reduce((/** @type {number} */ a, /** @type {number} */ b) => a + b, 0), 1),
      maxMs: lt.length > 0 ? round(Math.max(...lt), 1) : 0,
    },
    metrics: diffMetrics(before, after),
    cpu: summarizeCpuProfile(profile),
    network,
    navTraces: Array.isArray(inPage.navTraces) ? inPage.navTraces : [],
  };
}

/** @param {string} sessionId */
const clickSessionRowJs = (sessionId) => `
  const row = document.querySelector('[data-row-key="session:${sessionId}"] [role="button"], [data-row-key="session:${sessionId}"] button, [data-row-key="session:${sessionId}"]');
  if (!row) throw new Error('Session row not found: ${sessionId}');
  row.click();
`;
/** @param {string} sessionId */
const waitSessionReadyJs = (sessionId) => `(prev, cur) => cur === '${sessionId}' && document.querySelectorAll('[data-chat-flow-key]').length > 0`;

/** @param {CdpClient} cdp @param {NetworkCollector} net */
async function runWarmThrash10(cdp, net) {
  /** @type {ActionResult[]} */ const steps = [];
  const targets = ['perf-mid-30', 'perf-giant-160'];
  for (let i = 0; i < 10; i += 1) {
    const id = targets[i % 2];
    steps.push(await measureAction(cdp, net, `warm_thrash_${i + 1}`, `Thrash #${i + 1} -> ${id}`, clickSessionRowJs(id), waitSessionReadyJs(id), 150));
  }
  const painted = steps.map((s) => s.paintedMs).sort((a, b) => a - b);
  const nodeSeries = steps.map((s) => s.metrics.nodes);
  const listenerSeries = steps.map((s) => s.metrics.listeners);
  const [firstNodes, lastNodes] = [nodeSeries[0] || 1, nodeSeries[nodeSeries.length - 1] || 0];
  const [firstListeners, lastListeners] = [listenerSeries[0] || 1, listenerSeries[listenerSeries.length - 1] || 0];
  return {
    iterations: steps.length, p50PaintedMs: percentile(painted, 0.5), p95PaintedMs: percentile(painted, 0.95),
    maxPaintedMs: painted.length > 0 ? round(painted[painted.length - 1], 1) : 0,
    longTaskCount: steps.reduce((sum, s) => sum + s.longTasks.count, 0),
    findNextMatchSyncMs: round(steps.reduce((sum, s) => sum + s.cpu.findNextMatchSyncMs, 0), 1),
    nodesSeries: nodeSeries, listenersSeries: listenerSeries,
    domGrowthPct: round(((lastNodes - firstNodes) / Math.max(firstNodes, 1)) * 100, 2),
    domSlopePerSwitch: linearSlope(nodeSeries),
    listenerGrowthPct: round(((lastListeners - firstListeners) / Math.max(firstListeners, 1)) * 100, 2),
    listenerSlopePerSwitch: linearSlope(listenerSeries),
  };
}

// Budget evaluation and markdown formatting live in ./measure-desktop-session-switch-diag.mjs.

/** @param {string[]} argv */
function parseArgs(argv) {
  const opts = { reportOnly: false, outDir: /** @type {string | null} */ (null), budgetsPath: DEFAULT_BUDGETS_PATH, profile: /** @type {string | null} */ (null), diagScenarios: /** @type {string[]} */ ([]), diagDeep: false, diagSelectorStats: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--report-only') opts.reportOnly = true;
    else if (arg === '--out') opts.outDir = path.resolve(argv[++i] || '');
    else if (arg === '--budgets') opts.budgetsPath = path.resolve(argv[++i] || '');
    else if (arg === '--profile') opts.profile = argv[++i] || null;
    else if (arg === '--diag') opts.diagScenarios.push('all');
    else if (arg === '--diag-deep') opts.diagDeep = true;
    else if (arg === '--diag-selector-stats') opts.diagSelectorStats = true;
    else if (arg === '--trace-scenario') opts.diagScenarios.push(...String(argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean));
    else throw new Error(`Unknown argument: ${arg}\nUsage: node scripts/measure-desktop-session-switch.mjs [--report-only] [--out <dir>] [--budgets <file>] [--profile <name>] [--diag | --trace-scenario <name[,name]>] [--diag-deep] [--diag-selector-stats]`);
  }
  return opts;
}

/** @param {import('node:child_process').ChildProcess | null} child @param {string} smokeRoot */
async function cleanupRun(child, smokeRoot) {
  if (child && child.exitCode === null && child.signalCode === null && child.pid) {
    const closed = once(child, 'close');
    await killProcessTree(child.pid).catch((err) => console.warn(`killProcessTree warning: ${err.message}`));
    await Promise.race([closed, sleep(5000)]);
  }
  await sleep(400);
  try { rmSync(smokeRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 }); } catch (err) {
    await sleep(600);
    try { rmSync(smokeRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 }); }
    catch (err2) { console.warn(`cleanup warning (${smokeRoot}): ${err2 instanceof Error ? err2.message : String(err)}`); }
  }
}

/** @param {CdpClient} cdp @param {NetworkCollector} net */
async function runAllScenarios(cdp, net) {
  /** @type {Record<string, ActionResult>} */
  const scenarios = {};
  const switches = [
    ['cold_switch_4', 'Cold switch -> perf-small-01 (4 turns)', 'perf-small-01'],
    ['cold_switch_30', 'Cold switch -> perf-mid-30 (30 turns)', 'perf-mid-30'],
    ['cold_switch_80', 'Cold switch -> perf-heavy-80 (80 turns)', 'perf-heavy-80'],
    ['cold_switch_160', 'Cold switch -> perf-giant-160 (160 turns)', 'perf-giant-160'],
    ['warm_switch_30', 'Warm switch -> perf-mid-30 (30 turns)', 'perf-mid-30'],
    ['warm_switch_160', 'Warm switch -> perf-giant-160 (160 turns)', 'perf-giant-160'],
  ];
  for (const [key, label, id] of switches) {
    scenarios[key] = await measureAction(cdp, net, key, label, clickSessionRowJs(id), waitSessionReadyJs(id));
  }
  scenarios.new_session_reuse_blank = await measureAction(
    cdp, net, 'new_session_reuse_blank', 'New session (reuse blank)',
    `const btn = document.querySelector('[data-dsh-session-tab-new]') || document.querySelector('[data-dsh-sidebar-new-inline]'); if (!btn) throw new Error('No new session button'); btn.click();`,
    `(prev, cur) => cur !== null && cur !== prev`,
  );
  await measureAction(cdp, net, 'thrash_prep', 'Prep -> perf-giant-160', clickSessionRowJs('perf-giant-160'), waitSessionReadyJs('perf-giant-160'), 150);
  const warmThrash10 = await runWarmThrash10(cdp, net);
  return { scenarios, warmThrash10 };
}

/** @param {CdpClient} cdp */
async function setupMeasurementPage(cdp) {
  for (const domain of ['Runtime.enable', 'Performance.enable', 'Network.enable', 'Profiler.enable']) await cdp.send(domain);
  await cdp.send('Profiler.setSamplingInterval', { interval: 200 });
  const initialReady = await waitForWorkbenchReady(cdp);
  await cdp.eval(`(() => { window.__perfLongTasks = []; if (typeof PerformanceObserver === 'function') { try { new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__perfLongTasks.push(Number(e.duration.toFixed(1))); }).observe({ entryTypes: ['longtask'] }); } catch (err) { window.__perfLongTaskErr = String(err); } } return true; })()`);
  if (DIAG.outDir) await cdp.eval(DIAG_PAGE_JS);
  return initialReady;
}

/** @param {any} report @param {string | null} outDir @param {boolean} reportOnly @param {string} profileName */
function emitMeasurementReport(report, outDir, reportOnly, profileName) {
  const markdown = formatMarkdownSummary(report);
  if (outDir) {
    mkdirSync(outDir, { recursive: true });
    atomicWriteFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    atomicWriteFileSync(path.join(outDir, 'summary.md'), markdown);
  }
  console.log(markdown);
  console.log('--- JSON REPORT ---');
  console.log(JSON.stringify(report, null, 2));
  if (report.violations.length > 0 && !reportOnly) {
    console.error(`\n[PERF GATE FAILED] ${report.violations.length} budget violation(s) under profile "${profileName}".`);
    process.exitCode = 1;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const budgetsDoc = JSON.parse(readFileSync(opts.budgetsPath, 'utf8'));
  const profileName = opts.profile || budgetsDoc.activeProfile || 'final';
  const budgetProfile = budgetsDoc.profiles?.[profileName];
  if (!budgetProfile) throw new Error(`Budget profile "${profileName}" not found in ${opts.budgetsPath}`);
  configureDiag(opts);

  const dirs = createWritableSmokeDirs('dsh-session-perf-');
  /** @type {import('node:child_process').ChildProcess | null} */ let child = null;
  /** @type {CdpClient | null} */ let cdp = null;
  let processLog = '';
  try {
    initGitWorkspace(dirs.workspace);
    const canonicalWorkspace = realpathSync(dirs.workspace);
    const seedStart = performance.now();
    const seed = await seedSessions(dirs.userData, canonicalWorkspace);
    const seedMs = round(performance.now() - seedStart, 0);
    const [port, cdpPort] = [await reservePort(), await reservePort()];
    writeSmokeConfig(dirs.userData, canonicalWorkspace, port);
    child = spawn(
      process.env.ELECTRON_PATH || String(require('electron')),
      ['.', `--user-data-dir=${dirs.userData}`, '--no-first-run', `--remote-debugging-port=${cdpPort}`],
      { cwd: ROOT, ...spawnTreeOptions(), env: measurementEnv(electronSpawnEnv()), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    child.stdout?.on('data', (chunk) => { processLog = (processLog + String(chunk)).slice(-120_000); });
    child.stderr?.on('data', (chunk) => { processLog = (processLog + String(chunk)).slice(-120_000); });
    const target = await waitForHarnessTarget(cdpPort, port);
    cdp = new CdpClient(String(target.webSocketDebuggerUrl));
    await cdp.connect();
    const initialReady = await setupMeasurementPage(cdp);
    const net = new NetworkCollector(cdp);
    await sleep(1800);

    const { scenarios, warmThrash10 } = await runAllScenarios(cdp, net);
    if (DIAG.outDir) {
      const dir = path.join(DIAG.outDir, 'diag');
      mkdirSync(dir, { recursive: true });
      atomicWriteFileSync(path.join(dir, 'fn-locations.json'), JSON.stringify(await resolveDiagFunctionLocations(cdp), null, 2) + '\n');
    }
    const git = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
    const budgetRows = evaluateBudgets(scenarios, warmThrash10, budgetProfile);
    const violations = budgetRows.filter((r) => r.exceeded);
    const report = {
      schemaVersion: 1, ok: true, platform: process.platform, arch: process.arch,
      revision: git.status === 0 ? git.stdout.trim() : null,
      measuredAt: new Date().toISOString(),
      reportOnly: opts.reportOnly, budgetProfile: profileName,
      seed: { ...seed, seedMs, initialSession: initialReady.conv },
      scenarios, warmThrash10, budgetRows, violations,
    };
    emitMeasurementReport(report, opts.outDir, opts.reportOnly, profileName);
  } catch (err) {
    if (processLog) console.error('--- ELECTRON PROCESS LOG (tail) ---\n' + processLog.slice(-4000));
    throw err;
  } finally {
    cdp?.close();
    await cleanupRun(child, dirs.smokeRoot);
    if (existsSync(dirs.smokeRoot)) console.warn(`Temp dir still present after cleanup: ${dirs.smokeRoot}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.stack || err.message : String(err));
    process.exitCode = 1;
  });
}
