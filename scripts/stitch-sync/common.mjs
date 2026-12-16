/**
 * Shared runtime, redaction, state, and Stitch CLI helpers for Wisle stitch-sync.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(MODULE_DIR, '..', '..');
const STATE_PATH = path.join(ROOT, '.stitch', 'sync-state.json');
const PROJECT_STITCH_CONFIG_PATH = path.join(ROOT, '.stitch.json');
const MAX_PAYLOAD_BYTES = 9 * 1024 * 1024;

/**
 * @typedef {{ version: number; workspace: string; contexts: Record<string, { contextId: string; updatedAt: string }> }} SyncState
 * @typedef {{ version: string; branch: string; gitSha: string }} RepoMetadata
 * @typedef {{ stream: string; dataSource: string; description: string; schema: string; data: unknown; annotations: Record<string, string>; expireTime: string }} ContextPayload
 * @typedef {{ stream: string; dataSource: string; action: 'create' | 'edit'; contextId: string | undefined; dryRun: boolean; ok: boolean; payloadBytes: number; summary: Record<string, unknown>; error?: string }} PublishResult
 * @typedef {{ streamTokens: string[]; streams: ('quality-qa' | 'github-ci' | 'runtime-diagnostics' | 'usage-sessions')[]; dryRun: boolean; mode: 'rolling' | 'append'; expireDays: number; environment: string; workspace: string | undefined; repos: string[]; withEval: boolean; uploadFile: string | undefined; uploadName: string | undefined; uploadDesc: string | undefined; jsonOutput: boolean }} SyncOptions
 */

/** @param {string | undefined} raw @param {number} fallback */
export function parsePositiveInt(raw, fallback) {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** @param {number} days */
export function expireTimeFromDays(days) {
  return new Date(Date.now() + days * 86_400_000).toISOString();
}

/** @param {unknown} value */
export function shortHash(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 12);
}

/** @param {unknown} input @param {number} [maxLen] */
export function redactText(input, maxLen = 240) {
  if (typeof input !== 'string') return '';
  const text = input
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/giu, 'Bearer [REDACTED]')
    .replace(/(sk|ghp|gho|ghu|ghs|AIza)[A-Za-z0-9_-]{12,}/gu, '$1_[REDACTED]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu, '[EMAIL_REDACTED]')
    .replace(/\/Users\/[^/\s"'`]+/gu, '/Users/[USER]')
    .replace(/\/home\/[^/\s"'`]+/gu, '/home/[USER]')
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+/gu, 'C:\\Users\\[USER]')
    .replace(/\s+/gu, ' ')
    .trim();
  return text.length > maxLen ? `${text.slice(0, maxLen - 3)}...` : text;
}

export function resolveWisleUserDataDir() {
  if (process.env.WISLE_USER_DATA?.trim()) {
    return process.env.WISLE_USER_DATA.trim();
  }
  const home = os.homedir();
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Deepseek-Harness-Desktop');
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, 'Deepseek-Harness-Desktop');
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(xdg, 'Deepseek-Harness-Desktop');
}

/** @returns {NodeJS.ProcessEnv} */
function buildChildEnv() {
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === 'string') env[k] = v;
  }
  const hasProxy = Boolean(env.HTTP_PROXY || env.HTTPS_PROXY || env.http_proxy || env.https_proxy);
  if (hasProxy && !env.NODE_USE_ENV_PROXY) {
    env.NODE_USE_ENV_PROXY = '1';
  }
  return env;
}

/**
 * @param {string[]} cmd
 * @param {{ cwd?: string; timeoutMs?: number }} [options]
 * @returns {Promise<{ exitCode: number; stdout: string; stderr: string }>}
 */
export async function runProcess(cmd, options = {}) {
  const [command, ...args] = cmd;
  if (!command) return { exitCode: 127, stdout: '', stderr: 'Empty command' };

  return await new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? ROOT,
      env: buildChildEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    /** @type {Buffer[]} */
    const stdoutChunks = [];
    /** @type {Buffer[]} */
    const stderrChunks = [];
    let settled = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer = null;

    /** @param {number} exitCode @param {string} [extraStderr] */
    const finish = (exitCode, extraStderr) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderrBase = Buffer.concat(stderrChunks).toString('utf8');
      const stderr = extraStderr ? `${stderrBase}${stderrBase ? '\n' : ''}${extraStderr}` : stderrBase;
      resolve({ exitCode, stdout, stderr });
    };

    child.stdout?.on('data', (/** @type {Buffer} */ chunk) => stdoutChunks.push(chunk));
    child.stderr?.on('data', (/** @type {Buffer} */ chunk) => stderrChunks.push(chunk));
    child.on('error', (/** @type {unknown} */ err) =>
      finish(127, err instanceof Error ? err.message : String(err)),
    );
    child.on('close', (/** @type {number | null} */ code) => finish(typeof code === 'number' ? code : 1));

    if (options.timeoutMs) {
      timer = setTimeout(() => {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        finish(124, `Process timed out after ${options.timeoutMs}ms`);
      }, options.timeoutMs);
    }
  });
}

/** @type {string[] | null} */
let cachedStitchPrefix = null;

async function resolveWindowsStitchCandidates() {
  const candidates = [];
  if (process.env.APPDATA) {
    for (const entry of ['stitch.js', 'cli.js']) {
      candidates.push(
        path.join(process.env.APPDATA, 'npm', 'node_modules', '@google', 'stitch', 'dist', entry),
      );
    }
  }
  const npmRoot = await runProcess(['cmd', '/c', 'npm', 'root', '-g'], { timeoutMs: 8_000 });
  if (npmRoot.exitCode === 0 && npmRoot.stdout.trim()) {
    const rootDir = npmRoot.stdout.trim();
    candidates.unshift(
      path.join(rootDir, '@google', 'stitch', 'dist', 'stitch.js'),
      path.join(rootDir, '@google', 'stitch', 'dist', 'cli.js'),
    );
  }
  return candidates;
}

async function resolveStitchCommandPrefix() {
  if (cachedStitchPrefix) return cachedStitchPrefix;
  if (process.env.STITCH_BIN?.trim()) {
    cachedStitchPrefix = [process.env.STITCH_BIN.trim()];
    return cachedStitchPrefix;
  }
  if (process.platform === 'win32') {
    const candidates = await resolveWindowsStitchCandidates();
    const hit = candidates.find((c) => existsSync(c));
    if (hit) {
      cachedStitchPrefix = ['node', hit];
      return cachedStitchPrefix;
    }
  }
  cachedStitchPrefix = ['stitch'];
  return cachedStitchPrefix;
}

/** @param {string[]} args */
async function runStitch(args) {
  const prefix = await resolveStitchCommandPrefix();
  const result = await runProcess([...prefix, ...args], { cwd: ROOT, timeoutMs: 60_000 });
  /** @type {any} */
  let parsed;
  const trimmed = result.stdout.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = undefined;
    }
  }
  return { ...result, parsed };
}

/** @param {string | undefined} explicit */
export async function resolveWorkspaceId(explicit) {
  if (explicit) return explicit;
  if (existsSync(PROJECT_STITCH_CONFIG_PATH)) {
    const parsed = JSON.parse(await readFile(PROJECT_STITCH_CONFIG_PATH, 'utf8'));
    if (typeof parsed.workspace === 'string' && parsed.workspace.trim()) {
      return parsed.workspace.trim();
    }
  }
  throw new Error(
    '未找到 Stitch 工作区 ID，请先运行 `stitch config set workspace <id>` 或设置 STITCH_WORKSPACE / --workspace。',
  );
}

/** @param {string} workspace @returns {Promise<SyncState>} */
export async function readLocalSyncState(workspace) {
  try {
    const parsed = JSON.parse(await readFile(STATE_PATH, 'utf8'));
    if (parsed.version === 1 && parsed.workspace === workspace && parsed.contexts) {
      return parsed;
    }
  } catch {
    // fresh state
  }
  return { version: 1, workspace, contexts: {} };
}

/** @param {SyncState} state */
export async function writeLocalSyncState(state) {
  await mkdir(path.dirname(STATE_PATH), { recursive: true });
  await writeFile(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

/** @param {string} workspace @returns {Promise<Array<{ dataSource?: string; id?: string }>>} */
export async function listRemoteContexts(workspace) {
  const res = await runStitch(['find', 'contexts', '-w', workspace, '--limit', '100', '--json']);
  const items = res.exitCode === 0 ? res.parsed?.data?.items : null;
  return Array.isArray(items) ? items : [];
}

/** @returns {Promise<RepoMetadata>} */
export async function readRepoMetadata() {
  let version = '0.0.0';
  try {
    const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
    if (typeof pkg.version === 'string') version = pkg.version;
  } catch {
    // ignore
  }
  const [branchRes, shaRes] = await Promise.all([
    runProcess(['git', 'rev-parse', '--abbrev-ref', 'HEAD'], { timeoutMs: 5_000 }),
    runProcess(['git', 'rev-parse', '--short', 'HEAD'], { timeoutMs: 5_000 }),
  ]);
  return {
    version,
    branch: branchRes.exitCode === 0 ? branchRes.stdout.trim() : 'unknown',
    gitSha: shaRes.exitCode === 0 ? shaRes.stdout.trim() : 'unknown',
  };
}

/** @param {string} dirPath @param {number} [depth] @returns {Promise<number>} */
export async function dirSizeBytes(dirPath, depth = 0) {
  if (depth > 3) return 0;
  const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
  let total = 0;
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isFile()) {
      const st = await stat(full).catch(() => null);
      total += st?.size ?? 0;
    } else if (entry.isDirectory()) {
      total += await dirSizeBytes(full, depth + 1);
    }
  }
  return total;
}

/** @param {any} parsed @returns {string | undefined} */
function extractContextId(parsed) {
  if (!parsed || typeof parsed !== 'object') return undefined;
  if (typeof parsed.data?.id === 'string' && parsed.data.id) return parsed.data.id;
  if (typeof parsed.id === 'string' && parsed.id) return parsed.id;
  const name = typeof parsed.data?.name === 'string' ? parsed.data.name : parsed.name;
  if (typeof name === 'string' && name.includes('/contexts/')) {
    return name.split('/contexts/').pop();
  }
  return undefined;
}

/**
 * @param {{ workspace: string; payload: ContextPayload; existingContextId: string | undefined; dryRun: boolean; summary: Record<string, unknown> }} params
 * @returns {Promise<PublishResult>}
 */
export async function publishContext({ workspace, payload, existingContextId, dryRun, summary }) {
  const bodyJson = JSON.stringify({
    dataSource: payload.dataSource,
    description: payload.description,
    schema: payload.schema,
    data: payload.data,
    annotations: payload.annotations,
    expireTime: payload.expireTime,
  });
  const payloadBytes = Buffer.byteLength(bodyJson, 'utf8');
  const action = existingContextId ? 'edit' : 'create';
  if (payloadBytes > MAX_PAYLOAD_BYTES) {
    return {
      stream: payload.stream,
      dataSource: payload.dataSource,
      action,
      contextId: existingContextId,
      dryRun,
      ok: false,
      payloadBytes,
      summary,
      error: `Payload exceeds 9MB safety cap (${payloadBytes} bytes)`,
    };
  }

  const args =
    action === 'edit' && existingContextId
      ? ['edit', 'context', existingContextId, '-w', workspace, '--json', bodyJson]
      : ['create', 'context', '-w', workspace, '--json', bodyJson];
  if (dryRun) args.push('--dry-run');

  const res = await runStitch(args);
  const ok = res.exitCode === 0 && res.parsed?.success !== false;
  return {
    stream: payload.stream,
    dataSource: payload.dataSource,
    action,
    contextId: extractContextId(res.parsed) ?? existingContextId,
    dryRun,
    ok,
    payloadBytes,
    summary,
    error: ok ? undefined : res.stderr.trim() || res.stdout.trim() || `stitch exited ${res.exitCode}`,
  };
}

/** @param {string} workspace @param {SyncOptions} options */
export async function handleUploadFile(workspace, options) {
  const targetPath = path.resolve(ROOT, options.uploadFile ?? '');
  if (!existsSync(targetPath)) {
    throw new Error(`File not found: ${targetPath}`);
  }
  const args = ['upload', 'file', targetPath, '-w', workspace, '--json'];
  if (options.uploadName) args.push('--name', options.uploadName);
  if (options.uploadDesc) args.push('--description', options.uploadDesc);
  if (options.dryRun) args.push('--dry-run');

  const res = await runStitch(args);
  const ok = res.exitCode === 0 && res.parsed?.success !== false;
  if (options.jsonOutput) {
    console.log(
      JSON.stringify(
        { ok, workspace, dryRun: options.dryRun, file: targetPath, response: res.parsed },
        null,
        2,
      ),
    );
  } else {
    console.log(
      `[wisle stitch-sync] upload file=${targetPath} workspace=${workspace} dryRun=${options.dryRun} status=${ok ? 'OK' : 'FAIL'}`,
    );
    if (!ok) console.error(res.stderr || res.stdout);
  }
  if (!ok) process.exit(1);
}
