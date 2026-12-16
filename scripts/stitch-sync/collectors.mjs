/**
 * Stream collectors for Wisle -> Stitch Loop ingestion:
 *   1. quality-qa          (`wisle_quality_qa`)
 *   2. github-ci           (`wisle_github_ci`)
 *   3. runtime-diagnostics (`wisle_runtime_diagnostics`)
 *   4. usage-sessions      (`wisle_usage_sessions`)
 */

import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  dirSizeBytes,
  expireTimeFromDays,
  redactText,
  resolveWisleUserDataDir,
  ROOT,
  runProcess,
  shortHash,
} from './common.mjs';

/**
 * @typedef {import('./common.mjs').RepoMetadata} RepoMetadata
 * @typedef {import('./common.mjs').SyncOptions} SyncOptions
 * @typedef {{ ok: true; data: any } | { ok: false; error: string; data?: undefined }} GithubFetchResult
 * @typedef {{ crashBySource: Record<string, number>; recentCrashes: Array<{ file: string; source: string; timestamp: string; bytes: number }>; recentBootDumps: Array<{ file: string; bytes: number; mtime: string | null; header: Record<string, string> }>; auditLogFiles: Array<{ name: string; bytes: number; mtime: string | null; lineCount: number; eventTypes: Record<string, number> }> }} DiagnosticsScanState
 */

const CRASH_REPORT_RE =
  /^crash-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)-(host|web-boot|renderer|main)\.log$/u;
const BOOT_LOG_RE = /^dshd-boot-(\d{8}-\d{6})\.log$/u;

/** @param {RepoMetadata} repoMeta */
async function readHealthSummary(repoMeta) {
  const healthRes = await runProcess(['node', 'scripts/health.mjs', '--json'], {
    timeoutMs: 30_000,
  });
  if (healthRes.exitCode !== 0) {
    return {
      available: false,
      reason: redactText(healthRes.stderr || `health.mjs exited ${healthRes.exitCode}`),
    };
  }
  try {
    const h = JSON.parse(healthRes.stdout);
    return {
      available: true,
      version: h.version ?? repoMeta.version,
      eslintSuppressions: {
        total: h.suppressions?.total ?? 0,
        fileCount: h.suppressions?.fileCount ?? 0,
        topRules: Array.isArray(h.suppressions?.byRule) ? h.suppressions.byRule.slice(0, 10) : [],
      },
      typecheckBaseline: h.typecheckBaseline ?? null,
      structureBaseline: h.structureBaseline
        ? {
            totalFiles: h.structureBaseline.totalFiles ?? null,
            totalLines: h.structureBaseline.totalLines ?? null,
            summary: h.structureBaseline.summary ?? null,
          }
        : null,
      longFiles: h.longFiles
        ? {
            threshold: h.longFiles.threshold,
            checkedFiles: h.longFiles.checkedFiles,
            checkedLines: h.longFiles.checkedLines,
            count: h.longFiles.count,
            topFiles: Array.isArray(h.longFiles.files) ? h.longFiles.files.slice(0, 10) : [],
          }
        : null,
    };
  } catch (error) {
    return {
      available: false,
      reason: `Failed to parse health.mjs JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

async function readMutationSummary() {
  const mutationPath = path.join(ROOT, 'work', 'mutation', 'report.json');
  if (!existsSync(mutationPath)) return { available: false };
  try {
    const st = await stat(mutationPath);
    const parsed = JSON.parse(await readFile(mutationPath, 'utf8'));
    const results = Array.isArray(parsed.results) ? parsed.results : [];
    /** @type {Record<string, number>} */
    const outcomes = {};
    /** @type {Record<string, { total: number; detected: number; survived: number }>} */
    const byFile = {};
    /** @type {Array<{ file: string; id: string }>} */
    const survivedSamples = [];
    for (const item of results) {
      const outcome = String(item.outcome ?? 'unknown');
      outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
      const file = String(item.file ?? 'unknown');
      byFile[file] = byFile[file] ?? { total: 0, detected: 0, survived: 0 };
      byFile[file].total += 1;
      if (outcome === 'detected') byFile[file].detected += 1;
      if (outcome === 'survived') {
        byFile[file].survived += 1;
        if (survivedSamples.length < 15) survivedSamples.push({ file, id: String(item.id ?? '') });
      }
    }
    const total = results.length;
    const detected = outcomes.detected ?? 0;
    return {
      available: true,
      updatedAt: st.mtime.toISOString(),
      moduleCount: Array.isArray(parsed.modules) ? parsed.modules.length : Object.keys(byFile).length,
      totalMutants: total,
      outcomes,
      detectionRate: total > 0 ? Number((detected / total).toFixed(4)) : null,
      byFile,
      survivedSamples,
    };
  } catch (error) {
    return { available: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

async function readFlakySummary() {
  const candidates = [process.env.WISLE_FLAKY_DIR?.trim(), path.join(ROOT, 'work', 'flaky')].filter(
    /** @returns {dir is string} */
    (dir) => Boolean(dir),
  );
  for (const dir of candidates) {
    if (!existsSync(dir)) continue;
    const entries = (await readdir(dir).catch(() => /** @type {string[]} */ ([])))
      .filter((f) => f.endsWith('.xml'))
      .sort();
    if (entries.length > 0) {
      return { available: true, roundCount: entries.length, latestFile: entries[entries.length - 1] };
    }
  }
  return { available: false };
}

/** @param {boolean} withEval */
async function readEvalSummary(withEval) {
  const candidates = [
    process.env.WISLE_EVAL_REPORT?.trim(),
    path.join(ROOT, 'work', 'eval', 'report.json'),
  ].filter(/** @returns {p is string} */ (p) => Boolean(p));
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const st = await stat(candidate);
      const parsed = JSON.parse(await readFile(candidate, 'utf8'));
      return {
        available: true,
        updatedAt: st.mtime.toISOString(),
        mode: parsed.mode ?? null,
        score: parsed.score ?? parsed.summary ?? null,
        passed: parsed.passed ?? null,
        total: parsed.total ?? null,
      };
    } catch {
      // ignore invalid file
    }
  }
  if (!withEval) return { available: false };
  const evalRes = await runProcess(['node', 'scripts/eval-harness.mjs', '--offline', '--json'], {
    timeoutMs: 60_000,
  });
  if (evalRes.exitCode !== 0) {
    return {
      available: false,
      liveRun: true,
      exitCode: evalRes.exitCode,
      reason: redactText(evalRes.stderr || evalRes.stdout),
    };
  }
  try {
    const parsed = JSON.parse(evalRes.stdout);
    return { available: true, liveRun: true, summary: parsed.summary ?? parsed.score ?? parsed };
  } catch {
    return { available: true, liveRun: true, exitCode: 0 };
  }
}

/** @param {SyncOptions} options @param {RepoMetadata} repoMeta */
export async function collectQualityQa(options, repoMeta) {
  const collectedAt = new Date().toISOString();
  const [health, mutation, flaky, evalHarness] = await Promise.all([
    readHealthSummary(repoMeta),
    readMutationSummary(),
    readFlakySummary(),
    readEvalSummary(options.withEval),
  ]);

  const data = {
    collectedAt,
    environment: options.environment,
    appVersion: repoMeta.version,
    gitBranch: repoMeta.branch,
    gitSha: repoMeta.gitSha,
    health,
    mutation,
    flaky,
    evalHarness,
  };

  return {
    payload: {
      stream: 'quality-qa',
      dataSource: 'wisle_quality_qa',
      description: `Wisle 工程健康度、变异测试与 QA 评估快照 (${options.environment}, v${repoMeta.version}, ${collectedAt.slice(0, 16)}Z)`,
      schema:
        'wisle.quality_qa.v1: { collectedAt, environment, appVersion, gitBranch, gitSha, health, mutation, flaky, evalHarness }',
      data,
      annotations: {
        environment: options.environment,
        project: 'Wisle',
        stream: 'quality-qa',
        collector: 'scripts/stitch-sync.mjs',
      },
      expireTime: expireTimeFromDays(options.expireDays),
    },
    summary: {
      healthOk: Boolean(health.available),
      eslintSuppressions: health.eslintSuppressions?.total ?? null,
      longFiles: health.longFiles?.count ?? null,
      mutationDetectionRate: mutation.detectionRate ?? null,
      mutants: mutation.totalMutants ?? 0,
    },
  };
}

/** @param {string} endpoint @returns {Promise<GithubFetchResult>} */
async function fetchGithubJson(endpoint) {
  const ghRes = await runProcess(['gh', 'api', endpoint], { timeoutMs: 15_000 });
  if (ghRes.exitCode === 0) return { ok: true, data: JSON.parse(ghRes.stdout) };

  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  /** @type {Record<string, string>} */
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'wisle-stitch-sync' };
  if (token) headers.Authorization = `Bearer ${token}`;
  try {
    const res = await fetch(`https://api.github.com/${endpoint}`, {
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return { ok: false, error: `GitHub HTTP ${res.status}` };
    return { ok: true, data: await res.json() };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** @param {GithubFetchResult} prsRes */
function summarizePrs(prsRes) {
  if (!prsRes.ok || !Array.isArray(prsRes.data)) {
    return { available: /** @type {const} */ (false), error: prsRes.ok ? undefined : prsRes.error };
  }
  /** @type {any[]} */
  const prs = prsRes.data;
  /** @type {Record<string, number>} */
  const labelCounts = {};
  for (const pr of prs) {
    for (const lbl of Array.isArray(pr.labels) ? pr.labels : []) {
      if (lbl?.name) labelCounts[lbl.name] = (labelCounts[lbl.name] ?? 0) + 1;
    }
  }
  return {
    available: /** @type {const} */ (true),
    count: prs.length,
    draftCount: prs.filter((p) => Boolean(p.draft)).length,
    labelCounts,
    recent: prs.slice(0, 10).map((p) => ({
      number: p.number,
      title: redactText(String(p.title ?? ''), 120),
      draft: Boolean(p.draft),
      createdAt: p.created_at,
      updatedAt: p.updated_at,
      headRef: p.head?.ref ?? null,
    })),
  };
}

/** @param {GithubFetchResult} runsRes */
function summarizeWorkflowRuns(runsRes) {
  if (!runsRes.ok || !Array.isArray(runsRes.data?.workflow_runs)) {
    return { available: /** @type {const} */ (false), error: runsRes.ok ? undefined : runsRes.error };
  }
  /** @type {any[]} */
  const runs = runsRes.data.workflow_runs;
  /** @type {Record<string, number>} */
  const byConclusion = {};
  /** @type {Array<{ name: unknown; event: unknown; headBranch: unknown; createdAt: unknown; runNumber: unknown }>} */
  const recentFailures = [];
  for (const run of runs) {
    const key = run.conclusion || run.status || 'unknown';
    byConclusion[key] = (byConclusion[key] ?? 0) + 1;
    if (run.conclusion === 'failure' && recentFailures.length < 10) {
      recentFailures.push({
        name: run.name,
        event: run.event,
        headBranch: run.head_branch,
        createdAt: run.created_at,
        runNumber: run.run_number,
      });
    }
  }
  return {
    available: /** @type {const} */ (true),
    sampledCount: runs.length,
    byConclusion,
    recentFailureCount: recentFailures.length,
    recentFailures,
  };
}

/** @param {GithubFetchResult} releaseRes */
function summarizeRelease(releaseRes) {
  if (!releaseRes.ok || !releaseRes.data || typeof releaseRes.data !== 'object') {
    return { available: false };
  }
  const rel = releaseRes.data;
  return {
    available: true,
    tagName: rel.tag_name ?? null,
    name: redactText(String(rel.name ?? ''), 100),
    prerelease: Boolean(rel.prerelease),
    publishedAt: rel.published_at ?? null,
    assetCount: Array.isArray(rel.assets) ? rel.assets.length : 0,
  };
}

/** @param {string} repo */
async function collectSingleRepoGithub(repo) {
  const [prsRes, runsRes, releaseRes] = await Promise.all([
    fetchGithubJson(`repos/${repo}/pulls?state=open&per_page=30`),
    fetchGithubJson(`repos/${repo}/actions/runs?per_page=25`),
    fetchGithubJson(`repos/${repo}/releases/latest`),
  ]);
  return {
    repo,
    openPrs: summarizePrs(prsRes),
    workflowRuns: summarizeWorkflowRuns(runsRes),
    latestRelease: summarizeRelease(releaseRes),
  };
}

/** @param {SyncOptions} options @param {RepoMetadata} repoMeta */
export async function collectGithubCi(options, repoMeta) {
  const collectedAt = new Date().toISOString();
  const repositories = await Promise.all(options.repos.map((r) => collectSingleRepoGithub(r)));
  const openPrCount = repositories.reduce(
    (sum, r) => sum + (r.openPrs.available ? r.openPrs.count : 0),
    0,
  );
  const recentFailureCount = repositories.reduce(
    (sum, r) => sum + (r.workflowRuns.available ? r.workflowRuns.recentFailureCount : 0),
    0,
  );

  const data = {
    collectedAt,
    environment: options.environment,
    appVersion: repoMeta.version,
    gitBranch: repoMeta.branch,
    gitSha: repoMeta.gitSha,
    totals: { repoCount: repositories.length, openPrCount, recentFailureCount },
    repositories,
  };

  return {
    payload: {
      stream: 'github-ci',
      dataSource: 'wisle_github_ci',
      description: `Wisle 跨仓库 GitHub PR、CI 运行结论与发布状态快照 (${options.repos.join(', ')}, ${collectedAt.slice(0, 16)}Z)`,
      schema:
        'wisle.github_ci.v1: { collectedAt, environment, appVersion, gitBranch, gitSha, totals, repositories: [{ repo, openPrs, workflowRuns, latestRelease }] }',
      data,
      annotations: {
        environment: options.environment,
        project: 'Wisle',
        stream: 'github-ci',
        collector: 'scripts/stitch-sync.mjs',
      },
      expireTime: expireTimeFromDays(options.expireDays),
    },
    summary: { repos: repositories.length, openPrCount, recentFailureCount },
  };
}

/** @param {string} userDataDir */
async function readLastDesktopStart(userDataDir) {
  const startFile = path.join(userDataDir, 'last-desktop-start.json');
  if (!existsSync(startFile)) return { available: false };
  try {
    const parsed = JSON.parse(await readFile(startFile, 'utf8'));
    return {
      available: true,
      ok: Boolean(parsed.ok),
      at: parsed.at ?? null,
      error: parsed.error ? redactText(String(parsed.error), 200) : '',
      logTailLines: Array.isArray(parsed.logTail) ? parsed.logTail.length : 0,
      skippedCount: Array.isArray(parsed.skipped) ? parsed.skipped.length : 0,
    };
  } catch (error) {
    return { available: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/** @param {string} filePath @returns {Promise<Record<string, string>>} */
async function parseBootHeaderLines(filePath) {
  const text = await readFile(filePath, 'utf8');
  /** @type {Record<string, string>} */
  const meta = {};
  for (const line of text.split(/\r?\n/u).slice(0, 20)) {
    const match =
      /^(savedAt|state|error|failure\.phase|failure\.code|failure\.signal|failure\.occurredAt|recovery\.status):\s*(.*)$/u.exec(
        line.trim(),
      );
    if (match) meta[match[1]] = redactText(match[2], 160);
  }
  return meta;
}

/** @param {string} fullPath @param {string} name */
async function summarizeGenericLogFile(fullPath, name) {
  const st = await stat(fullPath).catch(() => null);
  let lineCount = 0;
  /** @type {Record<string, number>} */
  const eventTypes = {};
  if (st && st.size <= 5 * 1024 * 1024) {
    const lines = (await readFile(fullPath, 'utf8').catch(() => ''))
      .split(/\r?\n/u)
      .filter(Boolean);
    lineCount = lines.length;
    if (name.endsWith('.jsonl')) {
      for (const line of lines.slice(-500)) {
        try {
          const obj = JSON.parse(line);
          const key = String(obj.decision ?? obj.event ?? obj.type ?? obj.level ?? 'record');
          eventTypes[key] = (eventTypes[key] ?? 0) + 1;
        } catch {
          eventTypes.parse_error = (eventTypes.parse_error ?? 0) + 1;
        }
      }
    }
  }
  return { name, bytes: st?.size ?? 0, mtime: st?.mtime.toISOString() ?? null, lineCount, eventTypes };
}

/** @param {string} dir @param {DiagnosticsScanState} state */
async function scanDiagnosticsDir(dir, state) {
  if (!existsSync(dir)) return;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const fullPath = path.join(dir, entry.name);
    const crashMatch = CRASH_REPORT_RE.exec(entry.name);
    if (crashMatch) {
      const [, ts, source] = crashMatch;
      state.crashBySource[source] = (state.crashBySource[source] ?? 0) + 1;
      if (state.recentCrashes.length < 15) {
        const st = await stat(fullPath).catch(() => null);
        state.recentCrashes.push({ file: entry.name, source, timestamp: ts, bytes: st?.size ?? 0 });
      }
    } else if (BOOT_LOG_RE.test(entry.name)) {
      if (state.recentBootDumps.length < 10) {
        const st = await stat(fullPath).catch(() => null);
        const header = await parseBootHeaderLines(fullPath).catch(() => ({}));
        state.recentBootDumps.push({
          file: entry.name,
          bytes: st?.size ?? 0,
          mtime: st?.mtime.toISOString() ?? null,
          header,
        });
      }
    } else if (entry.name.endsWith('.jsonl') || entry.name.endsWith('.log')) {
      state.auditLogFiles.push(await summarizeGenericLogFile(fullPath, entry.name));
    }
  }
}

/** @param {SyncOptions} options @param {RepoMetadata} repoMeta */
export async function collectRuntimeDiagnostics(options, repoMeta) {
  const collectedAt = new Date().toISOString();
  const userDataDir = resolveWisleUserDataDir();
  const userDataAvailable = existsSync(userDataDir);
  const lastDesktopStart = await readLastDesktopStart(userDataDir);

  const scanDirs = [
    userDataDir,
    path.join(userDataDir, 'logs'),
    path.join(userDataDir, 'crash-reports'),
    path.join(userDataDir, 'dsh-home', 'logs'),
    ...(process.platform === 'darwin' ? [path.join(os.homedir(), 'Library', 'Logs', 'Wisle')] : []),
  ];
  /** @type {DiagnosticsScanState} */
  const state = { crashBySource: {}, recentCrashes: [], recentBootDumps: [], auditLogFiles: [] };
  for (const dir of scanDirs) {
    await scanDiagnosticsDir(dir, state);
  }

  const crashTotal = Object.values(state.crashBySource).reduce((a, b) => a + b, 0);
  const data = {
    collectedAt,
    environment: options.environment,
    platform: process.platform,
    appVersion: repoMeta.version,
    gitSha: repoMeta.gitSha,
    userDataAvailable,
    lastDesktopStart,
    crashes: { total: crashTotal, bySource: state.crashBySource, recent: state.recentCrashes },
    bootDumps: { total: state.recentBootDumps.length, recent: state.recentBootDumps },
    logFiles: state.auditLogFiles.slice(0, 25),
  };

  return {
    payload: {
      stream: 'runtime-diagnostics',
      dataSource: 'wisle_runtime_diagnostics',
      description: `Wisle 本地启动诊断、崩溃报告与脱敏日志摘要 (${options.environment}, ${process.platform}, ${collectedAt.slice(0, 16)}Z)`,
      schema:
        'wisle.runtime_diagnostics.v1: { collectedAt, environment, platform, appVersion, gitSha, userDataAvailable, lastDesktopStart, crashes, bootDumps, logFiles }',
      data,
      annotations: {
        environment: options.environment,
        project: 'Wisle',
        stream: 'runtime-diagnostics',
        platform: process.platform,
        collector: 'scripts/stitch-sync.mjs',
      },
      expireTime: expireTimeFromDays(options.expireDays),
    },
    summary: {
      userDataAvailable,
      lastStartOk: lastDesktopStart.ok ?? null,
      crashCount: crashTotal,
      logFileCount: state.auditLogFiles.length,
    },
  };
}

/** @param {string} name @returns {'session' | 'bot-chat' | 'bot-home' | 'other'} */
function classifySessionKind(name) {
  if (name.startsWith('session-')) return 'session';
  if (name.startsWith('bot-chat-')) return 'bot-chat';
  if (name.startsWith('bot-home-')) return 'bot-home';
  return 'other';
}

/** @param {string} sessionsRoot */
async function scanSessionsRoot(sessionsRoot) {
  const totals = {
    workspaceCount: 0,
    totalSessions: 0,
    byKind: { session: 0, 'bot-chat': 0, 'bot-home': 0, other: 0 },
    activeLast24h: 0,
    activeLast7d: 0,
    activeLast30d: 0,
    totalSessionBytes: 0,
  };
  /** @type {Array<{ workspaceHash: string; sessionCount: number; bytes: number; latestActivityAt: string | null }>} */
  const topWorkspaces = [];
  if (!existsSync(sessionsRoot)) return { available: false, totals, topWorkspaces };

  const nowMs = Date.now();
  const dayMs = 86_400_000;
  const wsEntries = await readdir(sessionsRoot, { withFileTypes: true }).catch(() => []);
  for (const ws of wsEntries) {
    if (!ws.isDirectory()) continue;
    totals.workspaceCount += 1;
    const wsDir = path.join(sessionsRoot, ws.name);
    const sessEntries = await readdir(wsDir, { withFileTypes: true }).catch(() => []);
    let wsCount = 0;
    let latestMtimeMs = 0;
    let wsBytes = 0;
    for (const s of sessEntries) {
      if (!s.isDirectory()) continue;
      wsCount += 1;
      totals.totalSessions += 1;
      totals.byKind[classifySessionKind(s.name)] += 1;
      const sDir = path.join(wsDir, s.name);
      const st = await stat(sDir).catch(() => null);
      const mtimeMs = st?.mtimeMs ?? 0;
      if (mtimeMs > latestMtimeMs) latestMtimeMs = mtimeMs;
      if (nowMs - mtimeMs <= dayMs) totals.activeLast24h += 1;
      if (nowMs - mtimeMs <= 7 * dayMs) totals.activeLast7d += 1;
      if (nowMs - mtimeMs <= 30 * dayMs) totals.activeLast30d += 1;
      const sz = await dirSizeBytes(sDir);
      wsBytes += sz;
      totals.totalSessionBytes += sz;
    }
    topWorkspaces.push({
      workspaceHash: shortHash(ws.name),
      sessionCount: wsCount,
      bytes: wsBytes,
      latestActivityAt: latestMtimeMs > 0 ? new Date(latestMtimeMs).toISOString() : null,
    });
  }
  topWorkspaces.sort((a, b) => b.sessionCount - a.sessionCount);
  return { available: true, totals, topWorkspaces: topWorkspaces.slice(0, 20) };
}

/** @param {SyncOptions} options @param {RepoMetadata} repoMeta */
export async function collectUsageSessions(options, repoMeta) {
  const collectedAt = new Date().toISOString();
  const userDataDir = resolveWisleUserDataDir();
  const scan = await scanSessionsRoot(path.join(userDataDir, 'dsh-home', 'sessions'));
  const ledgerPath = path.join(userDataDir, 'decision-ledger.sqlite');
  const ledgerStat = existsSync(ledgerPath) ? await stat(ledgerPath).catch(() => null) : null;

  const data = {
    collectedAt,
    environment: options.environment,
    platform: process.platform,
    appVersion: repoMeta.version,
    privacyMode: 'metadata_only_no_chat_content',
    sessionsAvailable: scan.available,
    totals: scan.totals,
    topWorkspaces: scan.topWorkspaces,
    decisionLedger: ledgerStat
      ? { present: true, bytes: ledgerStat.size, updatedAt: ledgerStat.mtime.toISOString() }
      : { present: false },
  };

  return {
    payload: {
      stream: 'usage-sessions',
      dataSource: 'wisle_usage_sessions',
      description: `Wisle 本地会话与工作区活跃度元数据摘要（脱敏，不含对话内容，${options.environment}, ${collectedAt.slice(0, 16)}Z）`,
      schema:
        'wisle.usage_sessions.v1: { collectedAt, environment, platform, appVersion, privacyMode, sessionsAvailable, totals, topWorkspaces, decisionLedger }',
      data,
      annotations: {
        environment: options.environment,
        project: 'Wisle',
        stream: 'usage-sessions',
        privacy: 'metadata-only',
        collector: 'scripts/stitch-sync.mjs',
      },
      expireTime: expireTimeFromDays(options.expireDays),
    },
    summary: {
      sessionsAvailable: scan.available,
      workspaceCount: scan.totals.workspaceCount,
      totalSessions: scan.totals.totalSessions,
      activeLast7d: scan.totals.activeLast7d,
    },
  };
}
