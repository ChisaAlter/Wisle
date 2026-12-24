import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AUDIT_PHASE,
  COMPANION_MIN_VERSION,
  COMPANION_PACKAGE,
  STATE_VERSION,
  WORK_PHASE,
} from './policies.js';
import { errorText, versionAtLeast } from './verdict.js';

const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const MAX_RENAME_ATTEMPTS = 5;

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function renameWithBoundedRetry(source, target) {
  for (let attempt = 0; attempt < MAX_RENAME_ATTEMPTS; attempt += 1) {
    try {
      await rename(source, target);
      return;
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : undefined;
      if (!RENAME_RETRY_CODES.has(code) || attempt === MAX_RENAME_ATTEMPTS - 1) {
        throw error;
      }
      await sleep(20 * (attempt + 1));
    }
  }
}

function hydrateSessionRecord(saved) {
  const rec = {
    phase: saved.phase === AUDIT_PHASE ? AUDIT_PHASE : WORK_PHASE,
    reviewMode: true,
    startedAt: Number.isFinite(saved.startedAt) && saved.startedAt > 0 ? saved.startedAt : Date.now(),
    iteration: Number.isFinite(saved.iteration) && saved.iteration >= 0 ? Math.floor(saved.iteration) : 0,
    roundsBanked: Number.isFinite(saved.roundsBanked) && saved.roundsBanked >= 0 ? Math.floor(saved.roundsBanked) : 0,
  };
  if (typeof saved.goalId === 'string' && saved.goalId) rec.goalId = saved.goalId;
  if (saved.automatic === true) rec.automatic = true;
  if (typeof saved.lastBankedGoalId === 'string' && saved.lastBankedGoalId) rec.lastBankedGoalId = saved.lastBankedGoalId;
  if (typeof saved.reworkDigest === 'string' && /^[0-9a-f]{32}$/.test(saved.reworkDigest)) rec.reworkDigest = saved.reworkDigest;
  if (typeof saved.reworkGuidance === 'string' && saved.reworkGuidance.trim() && saved.reworkGuidance.length <= 64 * 1024) {
    rec.reworkGuidance = saved.reworkGuidance;
  }
  if (typeof saved.auditDigest === 'string' && /^[0-9a-f]{32}$/.test(saved.auditDigest)) rec.auditDigest = saved.auditDigest;
  return rec;
}

function hydrateSuppressed(list, suppressed) {
  if (!Array.isArray(list)) return;
  for (const sessionId of list) {
    if (typeof sessionId === 'string' && sessionId.length > 0 && sessionId.length <= 512) {
      suppressed.add(sessionId);
    }
  }
}

function hydrateLastStops(entries, lastStops) {
  if (!entries || typeof entries !== 'object') return;
  for (const [sessionId, stop] of Object.entries(entries)) {
    if (!sessionId || sessionId.length > 512 || !stop || typeof stop !== 'object') continue;
    if (typeof stop.reason !== 'string' || !stop.reason || stop.reason.length > 80) continue;
    lastStops.set(sessionId, { reason: stop.reason, at: Number.isFinite(stop.at) ? stop.at : 0 });
  }
}

export async function loadPersistedState(stateFile, { records, suppressed, lastStops }) {
  let raw;
  try {
    raw = await readFile(stateFile, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('state.json contains invalid JSON');
  }
  if (parsed?.version !== STATE_VERSION) return;

  const sessions = parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {};
  for (const [sessionId, saved] of Object.entries(sessions)) {
    if (!sessionId || !saved || typeof saved !== 'object') continue;
    records.set(sessionId, hydrateSessionRecord(saved));
  }
  hydrateSuppressed(parsed.suppressed, suppressed);
  hydrateLastStops(parsed.lastStops, lastStops);
}

export async function writePersistedState(stateDir, stateFile, { records, suppressed, lastStops }) {
  const sessions = {};
  for (const [sessionId, rec] of records) {
    const saved = {};
    if (rec.goalId) saved.goalId = rec.goalId;
    if (rec.phase === AUDIT_PHASE) saved.phase = AUDIT_PHASE;
    if (rec.automatic) saved.automatic = true;
    if (rec.reviewMode) saved.reviewMode = true;
    if (rec.iteration) saved.iteration = rec.iteration;
    if (rec.startedAt) saved.startedAt = rec.startedAt;
    if (rec.roundsBanked) saved.roundsBanked = rec.roundsBanked;
    if (rec.lastBankedGoalId) saved.lastBankedGoalId = rec.lastBankedGoalId;
    if (rec.reworkDigest) saved.reworkDigest = rec.reworkDigest;
    if (rec.reworkGuidance) saved.reworkGuidance = rec.reworkGuidance;
    if (rec.auditDigest) saved.auditDigest = rec.auditDigest;
    sessions[sessionId] = saved;
  }
  const state = { version: STATE_VERSION, sessions };
  if (suppressed.size) state.suppressed = [...suppressed];
  if (lastStops.size) {
    state.lastStops = Object.fromEntries(
      [...lastStops].map(([sessionId, stop]) => [sessionId, { reason: stop.reason, at: stop.at }]),
    );
  }
  const payload = JSON.stringify(state, null, 2);
  await mkdir(stateDir, { recursive: true });
  const temp = `${stateFile}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  await writeFile(temp, payload, { encoding: 'utf8', mode: 0o600 });
  try {
    await renameWithBoundedRetry(temp, stateFile);
  } catch (error) {
    try {
      await rm(temp, { force: true, maxRetries: 3, retryDelay: 25 });
    } catch {
      /* best-effort cleanup of temp file */
    }
    throw error;
  }
}

async function readCompanionPatchMarkers(packageDir) {
  try {
    const [verify, events, goalGuard] = await Promise.all([
      readFile(join(packageDir, 'lib', 'verify.js'), 'utf8'),
      readFile(join(packageDir, 'lib', 'events.js'), 'utf8'),
      readFile(join(packageDir, 'lib', 'goal-guard.js'), 'utf8'),
    ]);
    return {
      steerInstalled: /agent\.steer\(userMessage\((?:DIRECT_CONTINUE_TEXT|reason)\b/.test(verify),
      noReentry: /\bautoTaskBelongsToGoal\b/.test(events),
      ownershipAware: /\bcontinuousModeOwnsSession\b/.test(goalGuard)
        && /\bcontinuousModeOwnsSession\b/.test(events),
    };
  } catch {
    return { steerInstalled: false, noReentry: false, ownershipAware: false };
  }
}

export async function inspectCompanionPackage(companionDir) {
  const base = {
    package: COMPANION_PACKAGE,
    minVersion: COMPANION_MIN_VERSION,
    installed: false,
    compatible: false,
    version: null,
    status: 'unknown',
    detail: '',
  };
  if (!companionDir) {
    return { ...base, detail: '未找到 DSH profile 目录，无法检查外部配套插件。' };
  }
  const packageDir = join(companionDir, 'node_modules', COMPANION_PACKAGE);
  try {
    const pkg = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8'));
    const version = typeof pkg?.version === 'string' ? pkg.version : null;
    if (!versionAtLeast(version, COMPANION_MIN_VERSION)) {
      return {
        ...base,
        installed: true,
        version,
        status: 'outdated',
        detail: `已检测到外部插件 ${COMPANION_PACKAGE}${version ? `@${version}` : ''}，建议升级至 ≥ ${COMPANION_MIN_VERSION} 以启用归属让路。`,
      };
    }
    const markers = await readCompanionPatchMarkers(packageDir);
    if (markers.steerInstalled && markers.noReentry && markers.ownershipAware) {
      return {
        ...base,
        installed: true,
        compatible: true,
        version,
        status: 'ok',
        detail: `已检测到外部插件 ${COMPANION_PACKAGE}@${version}，归属让路与兼容钩子已就绪。`,
      };
    }
    return {
      ...base,
      installed: true,
      version,
      status: 'incompatible',
      detail: `已检测到外部插件 ${COMPANION_PACKAGE}@${version}，缺少持续模式归属让路钩子。`,
    };
  } catch (error) {
    const code = error && typeof error === 'object' ? error.code : undefined;
    if (code === 'ENOENT') {
      return {
        ...base,
        status: 'missing',
        detail: `未安装可选外部插件 ${COMPANION_PACKAGE}（持续模式已独立运行，无需安装）。`,
      };
    }
    return { ...base, status: 'unknown', detail: `无法读取外部插件状态：${errorText(error)}` };
  }
}
