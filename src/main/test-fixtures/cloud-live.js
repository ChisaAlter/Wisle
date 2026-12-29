'use strict';

// Shared by the provider contract suite and the real desktop round trips.
// Each server has an independent credential store, workspace and loopback port.
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createUniqueDir } = require('../../shared/fs-safe');

function isolatedEnvironment(home) {
  return {
    ...Object.fromEntries(['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'WINDIR', 'COMSPEC', 'LANG']
      .filter(key => process.env[key]).map(key => [key, process.env[key]])),
    HOME: home, USERPROFILE: home, TMP: home, TEMP: home, TMPDIR: home,
    APPDATA: home, LOCALAPPDATA: home, DSH_HOME: home,
    DEEPSEEK_API_KEY: 'loopback-only',
    DEEPSEEK_BASE_URL: 'http://127.0.0.1:1',
  };
}

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const WISLE_CLOUD_SERVER_PATH = process.env.WISLE_CLOUD_DIST_SERVER
  ? path.resolve(process.env.WISLE_CLOUD_DIST_SERVER)
  : path.resolve(REPO_ROOT, '..', 'Wisle-Cloud', 'dist', 'server.js');
const LIVE_SERVER_AVAILABLE = fs.existsSync(WISLE_CLOUD_SERVER_PATH);

/**
 * Spawn the REAL compiled `Wisle-Cloud/dist/server.js` with an ephemeral port and
 * a fresh temporary SQLite DB & data directories.
 */
async function startLiveWisleCloudProcess({ runnerEntryPath } = {}) {
  const tmpRoot = createUniqueDir(os.tmpdir(), 'wisle-live-e2e-');
  const sqlitePath = path.join(tmpRoot, 'wisle-cloud.sqlite');
  const jwtSecret = crypto.randomBytes(32).toString('hex');
  const masterKey = crypto.randomBytes(32).toString('hex');

  const env = {
    ...isolatedEnvironment(tmpRoot),
    WISLE_HOST: '127.0.0.1',
    WISLE_PORT: '0',
    WISLE_SERVER_ID: 'srv_stage6_live_e2e',
    WISLE_SERVER_MODE: 'self-hosted',
    WISLE_DEFAULT_EXECUTION_MODE: 'self_hosted_process',
    WISLE_DB_DIALECT: 'sqlite',
    WISLE_SQLITE_PATH: sqlitePath,
    WISLE_JWT_SECRET: jwtSecret,
    WISLE_CREDENTIALS_MASTER_KEY: masterKey,
    WISLE_AUTH_METHODS: 'password,pkce',
    WISLE_BILLING_ENABLED: 'true',
    WISLE_SUBSCRIPTION_ENFORCE: 'false',
    WISLE_RUNNER_WORKSPACE_ROOT: path.join(tmpRoot, 'workspaces'),
    ...(runnerEntryPath ? { WISLE_RUNNER_ENTRY_PATH: path.resolve(runnerEntryPath) } : {}),
    WISLE_HANDOFF_STORAGE_ROOT: path.join(tmpRoot, 'handoffs'),
    WISLE_BUNDLE_STORAGE_ROOT: path.join(tmpRoot, 'bundles'),
    WISLE_AVATAR_STORAGE_ROOT: path.join(tmpRoot, 'avatars'),
    WISLE_DRIVE_STORAGE_ROOT: path.join(tmpRoot, 'drive'),
  };

  const child = spawn(process.execPath, [WISLE_CLOUD_SERVER_PATH], {
    cwd: tmpRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  let stderrBuf = '';

  const baseUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for live Wisle-Cloud server.\nSTDOUT:\n${stdoutBuf}\nSTDERR:\n${stderrBuf}`));
    }, 15_000);

    const onData = (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const m = stdoutBuf.match(/Wisle-Cloud listening on (http:\/\/127\.0\.0\.1:\d+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    };

    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.stdout.on('data', onData);
    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
    });
    child.once('exit', (code, sig) => {
      clearTimeout(timer);
      reject(new Error(`Live Wisle-Cloud exited early (code=${code}, sig=${sig}).\nSTDOUT:\n${stdoutBuf}\nSTDERR:\n${stderrBuf}`));
    });
  }).catch(async (error) => {
    await stop();
    throw error;
  });

  const wsBaseUrl = baseUrl.replace(/^http:/, 'ws:');

  async function stop() {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        const killTimer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }, 5000);
        child.once('exit', () => {
          clearTimeout(killTimer);
          resolve(undefined);
        });
      });
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  return { baseUrl, wsBaseUrl, sqlitePath, tmpRoot, stop };
}

/**
 * Raw JSON HTTP helper for registration/login/session bootstrap against live server.
 * @param {string} baseUrl
 * @param {string} pathname
 * @param {{ method?: string, token?: string, headers?: Record<string, string>, body?: unknown }} [opts]
 */
async function rawApiJson(baseUrl, pathname, opts = {}) {
  const headers = {
    Accept: 'application/json',
    ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
    ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(opts.headers || {}),
  };
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { rawText: text };
  }
  return { status: res.status, headers: res.headers, json };
}

/**
 * Seed a single-use credit redemption code directly into the live test SQLite DB
 * so `POST /api/v1/credits/redeem` can be exercised end-to-end via `WisleCloudProvider`.
 * @param {string} sqlitePath
 * @param {{ code: string, amountMilliCredits: number, bucketKind?: 'prepaid_wallet' | 'cycle_grant' }} opts
 */
function seedRedemptionCode(sqlitePath, opts) {
  const normalized = opts.code.trim().toUpperCase();
  const codeHash = crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
  const codeHint = normalized.slice(-4);
  const db = new DatabaseSync(sqlitePath);
  try {
    const stmt = db.prepare(`
      INSERT INTO credit_redemption_codes (
        id, code_hash, code_hint, amount_milli_credits, bucket_kind,
        disabled, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, 0, ?)
    `);
    stmt.run(
      `crc_${crypto.randomBytes(8).toString('hex')}`,
      codeHash,
      codeHint,
      opts.amountMilliCredits,
      opts.bucketKind || 'prepaid_wallet',
      Date.now(),
    );
  } finally {
    db.close();
  }
}

module.exports = {
  isolatedEnvironment, REPO_ROOT, WISLE_CLOUD_SERVER_PATH, LIVE_SERVER_AVAILABLE,
  startLiveWisleCloudProcess, rawApiJson, seedRedemptionCode,
};
