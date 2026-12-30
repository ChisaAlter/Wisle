// @ts-check

/** @param {number} n @param {number} [digits] */
function round(n, digits = 2) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Light mode (default): timeline trace + CPU profile only, timings stay close
 * to a gate run. Deep mode (--diag-deep): adds invalidation tracking, JS stacks
 * and in-page DOM/listener hooks for attribution; its timings are inflated.
 * @type {{ scenarios: Set<string>, outDir: string | null, deep: boolean, selectorStats: boolean }}
 */
export const DIAG = { scenarios: new Set(), outDir: null, deep: false, selectorStats: false };

const DIAG_TRACE_CATEGORIES = [
  'devtools.timeline', 'disabled-by-default-devtools.timeline', 'disabled-by-default-devtools.timeline.frame',
  'blink.user_timing', 'v8.execute', 'toplevel', 'latencyInfo', 'blink.console',
];
const DIAG_DEEP_TRACE_CATEGORIES = [
  'disabled-by-default-devtools.timeline.invalidationTracking', 'disabled-by-default-devtools.timeline.stack',
];

/** @param {{ diagScenarios: string[], outDir: string | null, diagDeep: boolean, diagSelectorStats: boolean }} opts */
export function configureDiag(opts) {
  if (opts.diagScenarios.length === 0) return;
  if (!opts.outDir) throw new Error('--diag / --trace-scenario require --out <dir>');
  DIAG.outDir = opts.outDir;
  DIAG.deep = opts.diagDeep;
  DIAG.selectorStats = opts.diagSelectorStats;
  for (const s of opts.diagScenarios) DIAG.scenarios.add(s);
  console.warn('[diag] diagnostics enabled: traced scenarios carry tracing/MutationObserver/listener-hook overhead; use a non-diag run for budget numbers.');
}

/** @param {string} scenario */
export function diagEnabledFor(scenario) {
  return DIAG.outDir !== null && (DIAG.scenarios.has('all') || DIAG.scenarios.has(scenario));
}

// macOS may stop scheduling frames for an occluded window. Fail the
// measurement so the runner can still release its isolated desktop.
export const WAIT_FOR_PAINT_JS = `new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('No two paint frames within 12s. Check desktop visibility.')), 12_000);
  requestAnimationFrame(() => requestAnimationFrame(() => {
    clearTimeout(timer);
    resolve();
  }));
})`;

/**
 * In-page diagnostics: React-fiber owner chains + DOM signatures for every
 * childList mutation, class-token / attribute mutation counts, and
 * EventTarget add/removeEventListener interception with call stacks. Installed
 * once; each traced action calls begin()/end().
 */
export const DIAG_PAGE_JS = `(() => {
  if (window.__diag) return true;
  const fnIds = new Map(); const fns = [];
  const fnId = (fn) => { let id = fnIds.get(fn); if (id === undefined) { id = fns.length; fns.push(fn); fnIds.set(fn, id); } return id; };
  let fiberKey = null;
  const fiberOf = (node) => {
    for (let el = node; el && el !== document; el = el.parentNode) {
      if (fiberKey === null) fiberKey = Object.keys(el).find((k) => k.startsWith('__reactFiber$')) || null;
      if (fiberKey !== null && el[fiberKey]) return el[fiberKey];
    }
    return null;
  };
  const compFn = (f) => { const t = f.type; if (typeof t === 'function') return t; if (t && typeof t.render === 'function') return t.render; if (t && typeof t.type === 'function') return t.type; return null; };
  const chain = (node, depth = 5) => {
    const out = []; let f = fiberOf(node);
    while (f && out.length < depth) { const fn = compFn(f); if (fn) { const id = 'f' + fnId(fn); if (out[out.length - 1] !== id) out.push(id); } f = f.return; }
    return out.join('>') || '(no-fiber)';
  };
  const one = (e) => {
    const data = [...e.attributes].map((a) => a.name).filter((n) => n.startsWith('data-')).slice(0, 2);
    const cls = typeof e.className === 'string' ? e.className.split(/\\s+/).filter(Boolean).slice(0, 2) : [];
    return e.tagName.toLowerCase() + (data.length ? '[' + data.join('][') + ']' : '') + (cls.length ? '.' + cls.join('.') : '');
  };
  const sig = (node, levels = 3) => {
    const parts = [];
    for (let e = node && node.nodeType === 1 ? node : node && node.parentElement, i = 0; e && i < levels; e = e.parentElement, i += 1) parts.push(one(e));
    if (node && node.nodeType === 3 && !node.parentElement) return '#text';
    return parts.join(' < ');
  };
  const size = (n) => (n.nodeType === 1 ? n.getElementsByTagName('*').length + 1 : 1);
  const bump = (m, k, n) => { const e = m.get(k) || { count: 0, nodes: 0 }; e.count += 1; e.nodes += n; m.set(k, e); };
  const top = (m, limit = 60) => [...m.entries()].map(([key, v]) => ({ key, ...v })).sort((a, b) => b.nodes - a.nodes || b.count - a.count).slice(0, limit);
  const tgt = (t) => (t === window ? 'window' : t === document ? 'document' : t && t.nodeType === 1 ? one(t) : (t && t.constructor && t.constructor.name) || typeof t);
  const stackKey = () => (new Error().stack || '').split('\\n').slice(3, 11).map((l) => l.trim().replace(/^at /, '')).join(' <- ');
  const origSend = WebSocket.prototype.send;
  WebSocket.prototype.send = function (data) {
    if (window.__diagMarks && typeof data === 'string') {
      let ep = ''; try { const f = JSON.parse(data); ep = String(f.endpoint || f.method || f.type || ''); } catch {}
      performance.mark('diag:ws-send:' + ep);
    }
    return origSend.call(this, data);
  };
  let st = null;
  window.__diag = {
    fns,
    begin() {
      if (st) this.end();
      const s = { added: new Map(), removed: new Map(), attrs: new Map(), addedTotal: 0, removedTotal: 0,
        lAdd: new Map(), lRemove: new Map(), lAddTotal: 0, lRemoveTotal: 0, connectedListenerFree: 0 };
      const handle = (records) => {
        for (const r of records) {
          if (r.type === 'childList') {
            for (const n of r.addedNodes) { const z = size(n); s.addedTotal += z; bump(s.added, chain(n) + ' | ' + sig(n.nodeType === 1 ? n : r.target), z); }
            for (const n of r.removedNodes) { const z = size(n); s.removedTotal += z; bump(s.removed, chain(r.target) + ' | ' + sig(r.target, 2) + ' -/ ' + (n.nodeType === 1 ? one(n) : '#' + n.nodeName), z); }
          } else if (r.type === 'attributes') {
            let key = r.attributeName;
            if (r.attributeName === 'class') {
              const prev = new Set(String(r.oldValue || '').split(/\\s+/).filter(Boolean));
              const next = new Set(String(r.target.getAttribute('class') || '').split(/\\s+/).filter(Boolean));
              const diff = [...next].filter((c) => !prev.has(c)).map((c) => '+' + c).concat([...prev].filter((c) => !next.has(c)).map((c) => '-' + c));
              key = 'class{' + diff.join(' ') + '}';
            } else if (r.attributeName === 'style') {
              key = 'style{' + String(r.target.getAttribute('style') || '').slice(0, 120) + '}';
            }
            bump(s.attrs, key + ' @ ' + sig(r.target, 2) + ' :: ' + chain(r.target, 2), 1);
          }
        }
      };
      s.handle = handle;
      s.mo = new MutationObserver(handle);
      s.mo.observe(document, { childList: true, subtree: true, attributes: true, attributeOldValue: true });
      const proto = EventTarget.prototype; const origAdd = proto.addEventListener; const origRemove = proto.removeEventListener;
      const prevLimit = Error.stackTraceLimit; Error.stackTraceLimit = 16;
      proto.addEventListener = function (type, fn, opts) { s.lAddTotal += 1; bump(s.lAdd, type + ' @ ' + tgt(this) + ' :: ' + stackKey(), 1); return origAdd.call(this, type, fn, opts); };
      proto.removeEventListener = function (type, fn, opts) { s.lRemoveTotal += 1; bump(s.lRemove, type + ' @ ' + tgt(this) + ' :: ' + stackKey(), 1); return origRemove.call(this, type, fn, opts); };
      const onclickDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'onclick');
      s.onclickSets = 0; s.onclickBy = new Map();
      if (onclickDesc && onclickDesc.set) {
        Object.defineProperty(HTMLElement.prototype, 'onclick', { ...onclickDesc, set(v) { if (typeof v === 'function') { s.onclickSets += 1; bump(s.onclickBy, one(this) + ' :: ' + chain(this, 2), 1); } return onclickDesc.set.call(this, v); } });
      }
      s.restore = () => {
        proto.addEventListener = origAdd; proto.removeEventListener = origRemove; Error.stackTraceLimit = prevLimit;
        if (onclickDesc) Object.defineProperty(HTMLElement.prototype, 'onclick', onclickDesc);
      };
      st = s; window.__diagMarks = true;
      return true;
    },
    end() {
      const s = st; if (!s) return null;
      s.handle(s.mo.takeRecords()); s.mo.disconnect(); s.restore(); st = null; window.__diagMarks = false;
      return {
        addedTotal: s.addedTotal, removedTotal: s.removedTotal, listenerAddTotal: s.lAddTotal, listenerRemoveTotal: s.lRemoveTotal,
        onclickPropertySets: s.onclickSets, onclickBy: top(s.onclickBy, 40),
        added: top(s.added), removed: top(s.removed), attrs: top(s.attrs, 80), listenerAdds: top(s.lAdd, 60), listenerRemoves: top(s.lRemove, 40),
        fnCount: fns.length,
      };
    },
  };
  return true;
})()`;

/** @param {any} cdp */
export async function startDiagTrace(cdp) {
  /** @type {any[]} */ const events = [];
  const off = cdp.onEvent((/** @type {any} */ msg) => { if (msg.method === 'Tracing.dataCollected') events.push(...(msg.params?.value || [])); });
  /** @type {Promise<void>} */
  const complete = new Promise((resolve) => {
    const offDone = cdp.onEvent((/** @type {any} */ msg) => { if (msg.method === 'Tracing.tracingComplete') { offDone(); resolve(); } });
  });
  const includedCategories = [...DIAG_TRACE_CATEGORIES, ...(DIAG.deep ? DIAG_DEEP_TRACE_CATEGORIES : []), ...(DIAG.selectorStats ? ['disabled-by-default-blink.debug'] : [])];
  await cdp.send('Tracing.start', { transferMode: 'ReportEvents', traceConfig: { recordMode: 'recordAsMuchAsPossible', includedCategories } });
  return {
    async stop() {
      await cdp.send('Tracing.end');
      await Promise.race([complete, sleep(20_000)]);
      off();
      return events;
    },
  };
}

const TRACE_CHILD_NAMES = [
  'FunctionCall', 'EvaluateScript', 'TimerFire', 'FireAnimationFrame', 'EventDispatch', 'UpdateLayoutTree',
  'Layout', 'PrePaint', 'Paint', 'Layerize', 'Commit', 'MinorGC', 'MajorGC', 'V8.GC_SCAVENGER', 'RunMicrotasks',
  'v8.run', 'ParseAuthorStyleSheet', 'HitTest', 'UpdateLayerTree', 'ScrollLayer', 'FireIdleCallback',
  'ResizeObserver::BroadcastObservations', 'IntersectionObserverController::computeIntersections',
];

/** @param {any} f */
function formatStackFrame(f) {
  return `${f.functionName}@${f.url?.split('/').pop()}:${f.lineNumber}:${f.columnNumber}`;
}

/** @param {any[]} main @param {(ts: number) => number} rel */
function summarizeTraceTasks(main, rel) {
  const tasks = main.filter((e) => (e.name === 'ThreadControllerImpl::RunTask' || e.name === 'RunTask') && e.dur >= 4000);
  const within = (/** @type {any} */ outer, /** @type {any} */ e) => e.ts >= outer.ts && e.ts + e.dur <= outer.ts + outer.dur + 1;
  return tasks.map((task) => {
    const kids = main.filter((e) => e !== task && within(task, e) && TRACE_CHILD_NAMES.includes(e.name));
    /** @type {Record<string, { n: number, ms: number }>} */ const by = {};
    for (const k of kids) {
      const key = k.name === 'EventDispatch' ? `EventDispatch:${k.args?.data?.type}` : k.name;
      by[key] = by[key] || { n: 0, ms: 0 };
      by[key].n += 1;
      by[key].ms = round(by[key].ms + k.dur / 1000, 2);
    }
    const styles = kids.filter((k) => k.name === 'UpdateLayoutTree').map((k) => ({
      at: rel(k.ts), ms: round(k.dur / 1000, 2),
      elementCount: k.args?.elementCount ?? k.args?.data?.elementCount ?? null,
      stack: (k.args?.beginData?.stackTrace || []).slice(0, 4).map(formatStackFrame),
    }));
    const layouts = kids.filter((k) => k.name === 'Layout').map((k) => ({
      at: rel(k.ts), ms: round(k.dur / 1000, 2),
      dirty: k.args?.beginData?.dirtyObjects ?? null, total: k.args?.beginData?.totalObjects ?? null,
      stack: (k.args?.beginData?.stackTrace || []).slice(0, 4).map(formatStackFrame),
    }));
    return { at: rel(task.ts), ms: round(task.dur / 1000, 2), src: task.args?.src_func || task.args?.src_file || null, breakdown: by, styles, layouts };
  });
}

/** @param {any} d */
function formatInvalidationWhat(d) {
  if (d.changedClass) return `class .${d.changedClass}`;
  if (d.changedAttribute) return `attr [${d.changedAttribute}]`;
  if (d.changedId) return `id #${d.changedId}`;
  if (d.changedPseudo) return `pseudo :${d.changedPseudo}`;
  return d.reason || d.extraData || '';
}

/** @param {any[]} events @param {number | undefined} pid @param {number} t0 */
function collectInvalidations(events, pid, t0) {
  /** @type {Map<string, number>} */ const inval = new Map();
  for (const e of events) {
    if (e.pid !== pid || e.ts < t0 || typeof e.name !== 'string' || !e.name.endsWith('InvalidationTracking')) continue;
    const d = e.args?.data || {};
    const selPart = d.selectors ? ` | sel=${JSON.stringify(d.selectors).slice(0, 200)}` : '';
    const setPart = d.invalidationSet ? ` | set=${JSON.stringify(d.invalidationSet).slice(0, 160)}` : '';
    const key = `${e.name} | ${formatInvalidationWhat(d)} | ${d.nodeName || ''}${selPart}${setPart}`;
    inval.set(key, (inval.get(key) || 0) + 1);
  }
  return [...inval.entries()].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count).slice(0, 80);
}

/** @param {any[]} events @param {number | undefined} pid @param {number} t0 */
function collectSelectorStats(events, pid, t0) {
  /** @type {Map<string, { elapsedUs: number, attempts: number, matches: number }>} */ const selectors = new Map();
  for (const e of events) {
    if (e.pid !== pid || e.name !== 'SelectorStats' || e.ts < t0) continue;
    for (const s of e.args?.selector_stats?.selector_timings || []) {
      const cur = selectors.get(s.selector) || { elapsedUs: 0, attempts: 0, matches: 0 };
      cur.elapsedUs += Number(s['elapsed (us)'] ?? s.elapsed ?? 0);
      cur.attempts += Number(s.match_attempts || 0);
      cur.matches += Number(s.match_count || 0);
      selectors.set(s.selector, cur);
    }
  }
  return [...selectors.entries()]
    .map(([selector, v]) => ({ selector: selector.slice(0, 300), elapsedMs: round(v.elapsedUs / 1000, 2), attempts: v.attempts, matches: v.matches }))
    .sort((a, b) => b.elapsedMs - a.elapsedMs).slice(0, 60);
}

/** @param {any[]} events @param {Record<string, any>} clock */
export function summarizeDiagTrace(events, clock) {
  const marks = events.filter((e) => e.cat === 'blink.user_timing' && typeof e.name === 'string' && e.name.startsWith('diag:'));
  const click = marks.find((e) => e.name === 'diag:click-start');
  const pid = click?.pid;
  const threadNames = new Map(events.filter((e) => e.ph === 'M' && e.name === 'thread_name').map((e) => [`${e.pid}:${e.tid}`, e.args?.name]));
  const mainTid = click ? click.tid : events.find((e) => threadNames.get(`${e.pid}:${e.tid}`) === 'CrRendererMain')?.tid;
  const t0 = click ? click.ts : 0;
  const main = events.filter((e) => e.pid === pid && e.tid === mainTid && e.ph === 'X' && typeof e.dur === 'number').sort((a, b) => a.ts - b.ts);
  const rel = (/** @type {number} */ ts) => round((ts - t0) / 1000, 2);
  return {
    clock, pid, mainTid, clickTs: t0,
    selectorStats: collectSelectorStats(events, pid, t0),
    marks: marks.map((m) => ({ name: m.name, at: rel(m.ts) })),
    wsMessageDispatch: main.filter((e) => e.name === 'EventDispatch' && e.args?.data?.type === 'message').map((e) => ({ at: rel(e.ts), ms: round(e.dur / 1000, 2) })),
    tasks: summarizeTraceTasks(main, rel),
    invalidations: collectInvalidations(events, pid, t0),
  };
}

/** @param {any} cdp */
export async function resolveDiagFunctionLocations(cdp) {
  /** @type {Map<string, string>} */ const scripts = new Map();
  const off = cdp.onEvent((/** @type {any} */ msg) => { if (msg.method === 'Debugger.scriptParsed') scripts.set(msg.params.scriptId, msg.params.url); });
  await cdp.send('Debugger.enable');
  const count = Number(await cdp.eval('window.__diag ? window.__diag.fns.length : 0')) || 0;
  /** @type {Record<string, any>} */ const out = {};
  for (let i = 0; i < count; i += 1) {
    try {
      const res = await cdp.send('Runtime.evaluate', { expression: `window.__diag.fns[${i}]`, returnByValue: false });
      const objectId = res.result?.objectId;
      if (!objectId) continue;
      const props = await cdp.send('Runtime.getProperties', { objectId, ownProperties: true });
      const loc = (props.internalProperties || []).find((/** @type {any} */ p) => p.name === '[[FunctionLocation]]')?.value?.value;
      const nameProp = (props.result || []).find((/** @type {any} */ p) => p.name === 'name')?.value?.value;
      out[`f${i}`] = loc ? { url: scripts.get(loc.scriptId) || loc.scriptId, line: loc.lineNumber, column: loc.columnNumber, name: nameProp || '' } : { name: nameProp || '' };
      await cdp.send('Runtime.releaseObject', { objectId });
    } catch (err) { out[`f${i}`] = { error: err instanceof Error ? err.message : String(err) }; }
  }
  await cdp.send('Debugger.disable');
  off();
  return out;
}

/** @param {number | null | undefined} value */
const fmtOpt = (value) => (value === null || value === undefined ? 'n/a' : String(value));
/** @param {number} value */
const signed = (value) => (value > 0 ? `+${value}` : String(value));

/** @param {string} scenario @param {string} metric @param {Record<string, any>} scenarios @param {any} thrash @returns {number | null} */
function extractMetric(scenario, metric, scenarios, thrash) {
  if (scenario === 'warm_thrash_10') {
    const val = /** @type {Record<string, unknown>} */ (thrash)[metric];
    return typeof val === 'number' ? val : null;
  }
  const s = scenarios[scenario];
  if (!s) return null;
  const map = /** @type {Record<string, number | null>} */ ({
    domChangedMs: s.domChangedMs, contentReadyMs: s.contentReadyMs, paintedMs: s.paintedMs,
    recalcStyleMs: s.metrics.recalcStyleMs, recalcStyleCount: s.metrics.recalcStyleCount,
    longTaskCount: s.longTasks.count, findNextMatchSyncMs: s.cpu.findNextMatchSyncMs,
    dshRemoteMachines: s.network.dshRemoteMachines, dshRemoteStatus: s.network.dshRemoteStatus,
    dshAcpCatalog: s.network.dshAcpCatalog, sweepQuietBotChats: s.network.sweepQuietBotChats,
    commandsList: s.network.commandsList, skillsList: s.network.skillsList,
    sessionFollowRttMs: s.network.sessionFollowRttMs, sessionReadOpenRttMs: s.network.sessionReadOpenRttMs,
    ensureBlankCount: s.network.ensureBlankCount, ensureBlankRttMs: s.network.ensureBlankRttMs,
    firstSendAdmissionRttMs: s.network.firstSendAdmissionRttMs, wsOpenCount: s.network.wsOpenCount,
    wsCancelCount: s.network.wsCancelCount,
  });
  return Object.prototype.hasOwnProperty.call(map, metric) ? map[metric] : null;
}

/** @param {Record<string, any>} scenarios @param {any} thrash @param {Record<string, Record<string, number>>} budgetProfile */
export function evaluateBudgets(scenarios, thrash, budgetProfile) {
  const rows = [];
  for (const [scenario, limits] of Object.entries(budgetProfile)) {
    for (const [metric, limit] of Object.entries(limits)) {
      const observed = extractMetric(scenario, metric, scenarios, thrash);
      rows.push({
        scenario, metric, observed, limit,
        delta: observed === null ? null : round(observed - limit, 2),
        exceeded: observed !== null && observed > limit,
      });
    }
  }
  return rows;
}

/** @param {any} report */
export function formatMarkdownSummary(report) {
  const list = Object.values(report.scenarios);
  return [
    `# Desktop 80-Session Switch Perf (${report.platform}/${report.arch})`,
    '',
    `- Revision: \`${report.revision || 'unknown'}\` | MeasuredAt: \`${report.measuredAt}\``,
    `- Seeded: **${report.seed.totalSessions}** V4 Zstd sessions (perf-giant-160 events=${report.seed.giantEvents}) | Mode: \`${report.reportOnly ? 'report-only' : 'gate'}\` | Budget profile: \`${report.budgetProfile}\``,
    '',
    '## 1. Timing, Rendering & Main-Thread Hotspots',
    '',
    '| Scenario | T_ack (ms) | T_content (ms) | paintedMs | LongTasks (n / ms) | RecalcStyle (n / ms) | findNextMatchSync (ms) | Nodes (Δ) |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...list.map((/** @type {any} */ s) => `| ${s.scenario} | ${fmtOpt(s.domChangedMs)} | ${s.contentReadyMs} | ${s.paintedMs} | ${s.longTasks.count} / ${s.longTasks.totalMs} | ${s.metrics.recalcStyleCount} / ${s.metrics.recalcStyleMs} | ${s.cpu.findNextMatchSyncMs} | ${s.metrics.nodes} (${signed(s.metrics.nodesDelta)}) |`),
    '',
    '## 2. Exact Network & WebSocket Counts',
    '',
    '| Scenario | /remote/machines | /remote/status | /acp/catalog | sweepQuiet | commands/list | skills/list | follow/readOpen RTT (ms) | ensureBlank (n / ms) | WS open / cancel |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...list.map((/** @type {any} */ s) => `| ${s.scenario} | ${s.network.dshRemoteMachines} | ${s.network.dshRemoteStatus} | ${s.network.dshAcpCatalog} | ${s.network.sweepQuietBotChats} | ${s.network.commandsList} | ${s.network.skillsList} | ${fmtOpt(s.network.sessionFollowRttMs)} | ${s.network.ensureBlankCount} / ${fmtOpt(s.network.ensureBlankRttMs)} | ${s.network.wsOpenCount} / ${s.network.wsCancelCount} |`),
    '',
    '## 2.5 End-to-End navigationId Read Trace Breakdown',
    '',
    '| Scenario | Endpoint | Source | stat (ms) | read (ms) | decode (ms) | prepare (ms) | proj (ms) | page (ms) | hostTotal (ms) | host->rendererQueue (ms) | clientRtt (ms) | payload (KiB) |',
    '| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...list.flatMap((/** @type {any} */ s) => (s.navTraces || []).map((/** @type {any} */ t) => {
      const h = t.host || {};
      const kib = typeof h.payloadBytes === 'number' ? round(h.payloadBytes / 1024, 1) : 'n/a';
      return `| ${s.scenario} | ${t.endpoint || 'n/a'} | ${h.source || 'n/a'} | ${fmtOpt(h.hostPersistenceStatMs)} | ${fmtOpt(h.hostLogReadMs)} | ${fmtOpt(h.hostDecodeMs)} | ${fmtOpt(h.hostPrepareMs)} | ${fmtOpt(h.hostProjectionsMs)} | ${fmtOpt(h.hostPageBuildMs)} | ${fmtOpt(h.hostTotalMs)} | ${fmtOpt(t.hostToRendererQueueMs)} | ${fmtOpt(t.clientRttMs)} | ${kib} |`;
    })),
    '',
    '## 3. Warm Thrash x10 Growth Slope',
    '',
    '| Metric | Value |',
    '| --- | ---: |',
    `| p50 / p95 / max paintedMs | ${report.warmThrash10.p50PaintedMs} / ${report.warmThrash10.p95PaintedMs} / ${report.warmThrash10.maxPaintedMs} |`,
    `| DOM growth (%) / slope (nodes/switch) | ${report.warmThrash10.domGrowthPct}% / ${report.warmThrash10.domSlopePerSwitch} |`,
    `| Listeners growth (%) / slope (per switch) | ${report.warmThrash10.listenerGrowthPct}% / ${report.warmThrash10.listenerSlopePerSwitch} |`,
    `| Total LongTasks / findNextMatchSync (ms) | ${report.warmThrash10.longTaskCount} / ${report.warmThrash10.findNextMatchSyncMs} |`,
    '',
    '## 4. Budget Diff Check',
    '',
    '| Scenario | Metric | Observed | Budget | Delta | Status |',
    '| --- | --- | ---: | ---: | ---: | --- |',
    ...report.budgetRows.map((/** @type {any} */ r) => `| ${r.scenario} | ${r.metric} | ${fmtOpt(r.observed)} | ${r.limit} | ${r.delta === null ? 'n/a' : signed(r.delta)} | ${r.exceeded ? 'OVER BUDGET' : 'PASS'} |`),
    '',
  ].join('\n');
}
