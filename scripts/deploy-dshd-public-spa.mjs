#!/usr/bin/env node
/**
 * Transport-safe mobile/web SPA deployer using OpenSSH key authentication,
 * pinned known_hosts, server-side SHA-256 verification, timestamped atomic
 * symlink releases, post-deploy HTTP smoke checks, automatic rollback on
 * failure, and release retention pruning.
 *
 * Required environment variables:
 *   DSHD_SSH_HOST             VPS hostname or IP (no hardcoded default)
 *   DSHD_SSH_PORT             SSH port (integer 1..65535)
 *   DSHD_SSH_USER             Non-root deploy user ("root" is rejected)
 *   DSHD_PUBLIC_BASE_URL      Public SPA base URL (e.g. https://example.com/dshd/)
 *   DSHD_SSH_PRIVATE_KEY      OpenSSH private key PEM/OpenSSH content
 *     (or DSHD_SSH_PRIVATE_KEY_PATH pointing to an existing key file)
 *   DSHD_SSH_KNOWN_HOSTS      Pinned known_hosts entry/entries for the VPS
 *     (or DSHD_SSH_KNOWN_HOSTS_PATH pointing to an existing known_hosts file)
 *
 * Optional environment variables:
 *   DSHD_REMOTE_ROOT          Remote release root (default: /var/www/dshd-app)
 *   DSHD_KEEP_RELEASES        Number of releases to retain (default: 5)
 *   DSHD_DEPLOY_STAMP         Explicit release stamp (default: UTC timestamp)
 *   DSHD_HTTP_TIMEOUT_MS      HTTP smoke-check timeout in ms (default: 15000)
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFileSync, withOwnedTempDir } from '../src/shared/fs-safe.js';
import {
  DEFAULT_LOCAL_ROOT,
  assertValidStamp,
  createDeployStamp,
  normalizeBasePath,
  packageMobileSpa,
} from './package-dshd-public-spa.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_REMOTE_ROOT = '/var/www/dshd-app';
export const DEFAULT_KEEP_RELEASES = 5;
export const DEFAULT_HTTP_TIMEOUT_MS = 15_000;

const HOST_RE = /^[A-Za-z0-9._:-]+$/;
const USER_RE = /^[A-Za-z_][A-Za-z0-9._-]*$/;
const REMOTE_ROOT_RE = /^\/[A-Za-z0-9._/-]+$/;

/**
 * Single-quote a string safely for POSIX sh.
 * @param {string} value
 * @returns {string}
 */
export function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/**
 * @typedef {object} DeployConfig
 * @property {string} host
 * @property {number} port
 * @property {string} user
 * @property {string} publicBaseUrl
 * @property {string} basePath
 * @property {string} privateKeyContent
 * @property {string} knownHostsContent
 * @property {string} remoteRoot
 * @property {number} keepReleases
 * @property {string | undefined} deployStamp
 * @property {number} httpTimeoutMs
 */

/**
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env
 * @param {string} contentKey
 * @param {string} pathKey
 * @param {string[]} errors
 * @returns {string}
 */
function readSecretOrPath(env, contentKey, pathKey, errors) {
  const inline = String(env[contentKey] || '');
  if (inline.trim()) {
    return inline.endsWith('\n') ? inline : `${inline}\n`;
  }
  const filePath = String(env[pathKey] || '').trim();
  if (!filePath) {
    errors.push(`${contentKey} or ${pathKey} is required`);
    return '';
  }
  if (!existsSync(filePath)) {
    errors.push(`${pathKey} does not exist: ${filePath}`);
    return '';
  }
  const content = readFileSync(filePath, 'utf8');
  if (!content.trim()) {
    errors.push(`${contentKey} or ${pathKey} is required`);
    return '';
  }
  return content.endsWith('\n') ? content : `${content}\n`;
}

/**
 * @param {string | undefined} raw
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @param {string} name
 * @param {string[]} errors
 * @returns {number}
 */
function parseBoundedInt(raw, fallback, min, max, name, errors) {
  const str = String(raw || String(fallback)).trim();
  const value = Number(str);
  if (!Number.isInteger(value) || value < min || value > max) {
    errors.push(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

/**
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env
 * @param {string[]} errors
 * @returns {{ host: string, port: number, user: string }}
 */
function parseSshEndpoint(env, errors) {
  const host = String(env.DSHD_SSH_HOST || '').trim();
  if (!host) {
    errors.push('DSHD_SSH_HOST is required');
  } else if (!HOST_RE.test(host) || host.startsWith('-')) {
    errors.push(`DSHD_SSH_HOST is invalid: "${host}"`);
  }

  const portRaw = String(env.DSHD_SSH_PORT || '').trim();
  const port = Number(portRaw);
  if (!portRaw || !Number.isInteger(port) || port < 1 || port > 65535) {
    errors.push('DSHD_SSH_PORT is required and must be an integer between 1 and 65535');
  }

  const user = String(env.DSHD_SSH_USER || '').trim();
  if (!user) {
    errors.push('DSHD_SSH_USER is required');
  } else if (user.toLowerCase() === 'root') {
    errors.push('DSHD_SSH_USER must be a non-root deploy user (root is forbidden)');
  } else if (!USER_RE.test(user)) {
    errors.push(`DSHD_SSH_USER is invalid: "${user}"`);
  }

  return { host, port, user };
}

/**
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env
 * @param {string[]} errors
 * @returns {{ publicBaseUrl: string, basePath: string }}
 */
function parsePublicBaseUrl(env, errors) {
  const publicUrlRaw = String(env.DSHD_PUBLIC_BASE_URL || '').trim();
  if (!publicUrlRaw) {
    errors.push('DSHD_PUBLIC_BASE_URL is required');
    return { publicBaseUrl: '', basePath: '/dshd/' };
  }
  try {
    const parsed = new URL(publicUrlRaw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      errors.push(`DSHD_PUBLIC_BASE_URL must use http or https: "${publicUrlRaw}"`);
      return { publicBaseUrl: '', basePath: '/dshd/' };
    }
    const normalizedPath = normalizeBasePath(parsed.pathname || '/');
    parsed.pathname = normalizedPath;
    parsed.search = '';
    parsed.hash = '';
    return {
      publicBaseUrl: parsed.toString(),
      basePath: normalizeBasePath(env.DSHD_PUBLIC_BASE_PATH || normalizedPath),
    };
  } catch {
    errors.push(`DSHD_PUBLIC_BASE_URL is not a valid URL: "${publicUrlRaw}"`);
    return { publicBaseUrl: '', basePath: '/dshd/' };
  }
}

/**
 * Validate and normalize deployment configuration from environment variables.
 * Fails immediately when any required secret or connection parameter is missing.
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env
 * @returns {DeployConfig}
 */
export function parseDeployConfig(env = process.env) {
  /** @type {string[]} */
  const errors = [];
  const { host, port, user } = parseSshEndpoint(env, errors);
  const { publicBaseUrl, basePath } = parsePublicBaseUrl(env, errors);
  const privateKeyContent = readSecretOrPath(env, 'DSHD_SSH_PRIVATE_KEY', 'DSHD_SSH_PRIVATE_KEY_PATH', errors);
  const knownHostsContent = readSecretOrPath(env, 'DSHD_SSH_KNOWN_HOSTS', 'DSHD_SSH_KNOWN_HOSTS_PATH', errors);

  const remoteRoot = String(env.DSHD_REMOTE_ROOT || DEFAULT_REMOTE_ROOT).trim().replace(/\/+$/, '');
  if (!REMOTE_ROOT_RE.test(remoteRoot) || remoteRoot.includes('..')) {
    errors.push(`DSHD_REMOTE_ROOT is invalid: "${remoteRoot}"`);
  }

  const keepReleases = parseBoundedInt(env.DSHD_KEEP_RELEASES, DEFAULT_KEEP_RELEASES, 1, 100, 'DSHD_KEEP_RELEASES', errors);
  const httpTimeoutMs = parseBoundedInt(env.DSHD_HTTP_TIMEOUT_MS, DEFAULT_HTTP_TIMEOUT_MS, 1000, 120_000, 'DSHD_HTTP_TIMEOUT_MS', errors);

  /** @type {string | undefined} */
  let deployStamp;
  const rawStamp = String(env.DSHD_DEPLOY_STAMP || '').trim();
  if (rawStamp) {
    try {
      deployStamp = assertValidStamp(rawStamp);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  if (errors.length > 0) {
    throw new Error(`Invalid deploy configuration:\n- ${errors.join('\n- ')}`);
  }

  return {
    host,
    port,
    user,
    publicBaseUrl,
    basePath,
    privateKeyContent,
    knownHostsContent,
    remoteRoot,
    keepReleases,
    deployStamp,
    httpTimeoutMs,
  };
}

/**
 * Build OpenSSH common options enforcing key-only auth and pinned known_hosts.
 * @param {string} keyPath
 * @param {string} knownHostsPath
 * @returns {string[]}
 */
export function buildOpenSshOptions(keyPath, knownHostsPath) {
  return [
    '-i', keyPath,
    '-o', 'IdentitiesOnly=yes',
    '-o', 'BatchMode=yes',
    '-o', 'PasswordAuthentication=no',
    '-o', 'KbdInteractiveAuthentication=no',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', `UserKnownHostsFile=${knownHostsPath}`,
    '-o', 'ConnectTimeout=20',
  ];
}

/**
 * @param {DeployConfig} config
 * @param {string} keyPath
 * @param {string} knownHostsPath
 * @param {string} remoteCommand
 * @returns {string[]}
 */
export function buildSshArgs(config, keyPath, knownHostsPath, remoteCommand) {
  return [
    ...buildOpenSshOptions(keyPath, knownHostsPath),
    '-p', String(config.port),
    `${config.user}@${config.host}`,
    remoteCommand,
  ];
}

/**
 * @param {DeployConfig} config
 * @param {string} keyPath
 * @param {string} knownHostsPath
 * @param {string[]} localFiles
 * @param {string} remoteDir
 * @returns {string[]}
 */
export function buildScpArgs(config, keyPath, knownHostsPath, localFiles, remoteDir) {
  return [
    ...buildOpenSshOptions(keyPath, knownHostsPath),
    '-P', String(config.port),
    ...localFiles,
    `${config.user}@${config.host}:${remoteDir}/`,
  ];
}

/**
 * Build remote POSIX shell script to verify SHA-256 checksums, extract into
 * `<remoteRoot>/releases/<stamp>`, and atomically swap `<remoteRoot>/current`.
 * @param {{ remoteRoot: string, stamp: string, archiveName: string }} params
 * @returns {string}
 */
export function buildRemoteActivateScript({ remoteRoot, stamp, archiveName }) {
  const safeStamp = assertValidStamp(stamp);
  const qRoot = shellQuote(remoteRoot);
  const qStamp = shellQuote(safeStamp);
  const qArchive = shellQuote(archiveName);
  const qArchiveSha = shellQuote(`${archiveName}.sha256`);

  return [
    'set -eu',
    `ROOT=${qRoot}`,
    `STAMP=${qStamp}`,
    `ARCHIVE=${qArchive}`,
    `ARCHIVE_SHA=${qArchiveSha}`,
    'STAGING="$ROOT/.staging"',
    'RELEASES="$ROOT/releases"',
    'CURRENT="$ROOT/current"',
    'TARGET="$RELEASES/$STAMP"',
    'TMP_TARGET="$RELEASES/.extract-$STAMP-$$"',
    'mkdir -p "$STAGING" "$RELEASES"',
    '(cd "$STAGING" && sha256sum -c "$ARCHIVE_SHA")',
    'rm -rf "$TMP_TARGET"',
    'mkdir -p "$TMP_TARGET"',
    'tar -xzf "$STAGING/$ARCHIVE" -C "$TMP_TARGET"',
    '(cd "$TMP_TARGET" && sha256sum -c SHA256SUMS >/dev/null)',
    'PREV_TARGET=""',
    'if [ -L "$CURRENT" ]; then PREV_TARGET=$(readlink "$CURRENT"); fi',
    'rm -rf "$TARGET"',
    'mv "$TMP_TARGET" "$TARGET"',
    'ln -sfn "$TARGET" "$CURRENT"',
    'rm -f "$STAGING/$ARCHIVE" "$STAGING/$ARCHIVE_SHA"',
    'printf "PREV_TARGET=%s\\n" "$PREV_TARGET"',
    'printf "ACTIVE_TARGET=%s\\n" "$TARGET"',
  ].join('\n');
}

/**
 * Build remote POSIX shell script to revert `<remoteRoot>/current` to a prior target.
 * @param {{ remoteRoot: string, previousTarget: string }} params
 * @returns {string}
 */
export function buildRemoteRevertScript({ remoteRoot, previousTarget }) {
  return [
    'set -eu',
    `CURRENT=${shellQuote(`${remoteRoot}/current`)}`,
    `PREV=${shellQuote(previousTarget)}`,
    'if [ -z "$PREV" ] || [ ! -d "$PREV" ]; then',
    '  echo "Cannot revert: previous release directory missing: $PREV" >&2',
    '  exit 1',
    'fi',
    'ln -sfn "$PREV" "$CURRENT"',
    'printf "REVERTED_TARGET=%s\\n" "$PREV"',
  ].join('\n');
}

/**
 * Build remote POSIX shell script to prune releases beyond `keepReleases`
 * while never removing the active `current` target.
 * @param {{ remoteRoot: string, keepReleases: number }} params
 * @returns {string}
 */
export function buildRemotePruneScript({ remoteRoot, keepReleases }) {
  return [
    'set -eu',
    `ROOT=${shellQuote(remoteRoot)}`,
    `KEEP=${String(keepReleases)}`,
    'RELEASES="$ROOT/releases"',
    'CURRENT="$ROOT/current"',
    'ACTIVE=""',
    'if [ -L "$CURRENT" ]; then ACTIVE=$(readlink "$CURRENT"); fi',
    'COUNT=0',
    'for DIR in $(ls -1d "$RELEASES"/* 2>/dev/null | sort -r); do',
    '  [ -d "$DIR" ] || continue',
    '  if [ "$DIR" = "$ACTIVE" ]; then',
    '    COUNT=$((COUNT + 1))',
    '    continue',
    '  fi',
    '  COUNT=$((COUNT + 1))',
    '  if [ "$COUNT" -gt "$KEEP" ]; then',
    '    rm -rf "$DIR"',
    '    printf "PRUNED=%s\\n" "$DIR"',
    '  fi',
    'done',
  ].join('\n');
}

/**
 * Build remote POSIX shell script to roll back to a verified release directory.
 * @param {{ remoteRoot: string, targetStamp?: string }} params
 * @returns {string}
 */
export function buildRemoteRollbackScript({ remoteRoot, targetStamp }) {
  const safeStamp = targetStamp ? assertValidStamp(targetStamp) : '';
  return [
    'set -eu',
    `ROOT=${shellQuote(remoteRoot)}`,
    `REQUESTED_STAMP=${shellQuote(safeStamp)}`,
    'RELEASES="$ROOT/releases"',
    'CURRENT="$ROOT/current"',
    'PREV_TARGET=""',
    'if [ -L "$CURRENT" ]; then PREV_TARGET=$(readlink "$CURRENT"); fi',
    'TARGET=""',
    'if [ -n "$REQUESTED_STAMP" ]; then',
    '  TARGET="$RELEASES/$REQUESTED_STAMP"',
    'else',
    '  for DIR in $(ls -1d "$RELEASES"/* 2>/dev/null | sort -r); do',
    '    [ -d "$DIR" ] || continue',
    '    if [ "$DIR" != "$PREV_TARGET" ]; then',
    '      TARGET="$DIR"',
    '      break',
    '    fi',
    '  done',
    'fi',
    'if [ -z "$TARGET" ] || [ ! -d "$TARGET" ]; then',
    '  echo "No verified rollback release found under $RELEASES" >&2',
    '  exit 1',
    'fi',
    'if [ ! -f "$TARGET/SHA256SUMS" ]; then',
    '  echo "Rollback target missing SHA256SUMS: $TARGET" >&2',
    '  exit 1',
    'fi',
    '(cd "$TARGET" && sha256sum -c SHA256SUMS >/dev/null)',
    'ln -sfn "$TARGET" "$CURRENT"',
    'ACTIVE_STAMP=$(basename "$TARGET")',
    'printf "PREV_TARGET=%s\\n" "$PREV_TARGET"',
    'printf "ACTIVE_TARGET=%s\\n" "$TARGET"',
    'printf "ACTIVE_STAMP=%s\\n" "$ACTIVE_STAMP"',
  ].join('\n');
}

/**
 * Extract stamped CSS and app.js asset paths from HTML.
 * @param {string} html
 * @returns {string[]}
 */
export function extractStampedAssetsFromHtml(html) {
  /** @type {string[]} */
  const assets = [];
  const pattern = /(?:href|src)=(["'])\.\/([^"'?]+\.(?:css|m?js)\?v=[^"']+)\1/g;
  for (const match of html.matchAll(pattern)) {
    if (!assets.includes(match[2])) {
      assets.push(match[2]);
    }
  }
  return assets;
}

/**
 * Run post-deploy HTTP smoke checks against `index.html`, stamped CSS, and stamped `app.js`.
 * @param {{
 *   publicBaseUrl: string,
 *   deployStamp?: string,
 *   stampedAssets?: string[],
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 * }} params
 * @returns {Promise<{ ok: boolean, checkedUrls: string[], errors: string[] }>}
 */
export async function verifyDeployedHttp({
  publicBaseUrl,
  deployStamp,
  stampedAssets,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
}) {
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const checkedUrls = [];
  const baseUrl = publicBaseUrl.endsWith('/') ? publicBaseUrl : `${publicBaseUrl}/`;

  /**
   * @param {string} url
   * @returns {Promise<{ ok: boolean, status: number, text: string }>}
   */
  const fetchText = async (url) => {
    checkedUrls.push(url);
    try {
      const response = await fetchImpl(url, {
        method: 'GET',
        cache: 'no-store',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await response.text();
      return { ok: response.ok, status: response.status, text };
    } catch (err) {
      errors.push(`GET ${url} failed: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false, status: 0, text: '' };
    }
  };

  const indexUrl = `${baseUrl}index.html`;
  const indexRes = await fetchText(indexUrl);
  if (indexRes.status !== 200) {
    if (indexRes.status !== 0) {
      errors.push(`GET ${indexUrl} returned HTTP ${indexRes.status} (expected 200)`);
    }
    return { ok: false, checkedUrls, errors };
  }
  if (!indexRes.text.trim()) {
    errors.push(`GET ${indexUrl} returned empty body`);
  }
  if (!/<base\s+href=/i.test(indexRes.text)) {
    errors.push(`GET ${indexUrl} missing <base href=...> tag`);
  }
  if (deployStamp && !indexRes.text.includes(`?v=${deployStamp}`)) {
    errors.push(`GET ${indexUrl} does not reference deploy stamp ?v=${deployStamp}`);
  }

  const assetsToCheck = (stampedAssets && stampedAssets.length > 0)
    ? stampedAssets
    : extractStampedAssetsFromHtml(indexRes.text);

  if (!assetsToCheck.some((asset) => asset.startsWith('app.js?v='))) {
    errors.push(`No stamped app.js asset found for ${indexUrl}`);
  }
  if (!assetsToCheck.some((asset) => asset.includes('.css?v='))) {
    errors.push(`No stamped CSS asset found for ${indexUrl}`);
  }

  for (const asset of assetsToCheck) {
    const assetUrl = `${baseUrl}${asset.replace(/^\.\//, '')}`;
    const res = await fetchText(assetUrl);
    if (res.status !== 200) {
      if (res.status !== 0) {
        errors.push(`GET ${assetUrl} returned HTTP ${res.status} (expected 200)`);
      }
      continue;
    }
    if (!res.text.trim()) {
      errors.push(`GET ${assetUrl} returned empty body`);
    }
  }

  return {
    ok: errors.length === 0,
    checkedUrls,
    errors,
  };
}

/**
 * Parse `KEY=VALUE` markers emitted by remote activation/rollback commands.
 * @param {string} stdout
 * @returns {Record<string, string>}
 */
function parseRemoteMarkers(stdout) {
  /** @type {Record<string, string>} */
  const markers = {};
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (/^[A-Z0-9_]+$/.test(key)) {
      markers[key] = value;
    }
  }
  return markers;
}

/**
 * Run all existing `mobile/web/**\/*.test.js` suites before any upload starts.
 * @param {string} rootDir
 * @returns {void}
 */
export function runMobileWebTests(rootDir = ROOT) {
  const result = spawnSync(process.execPath, ['--test', 'mobile/web/**/*.test.js'], {
    cwd: rootDir,
    stdio: 'inherit',
  });
  if (result.status !== 0) {
    throw new Error(`mobile/web test suite failed with exit code ${result.status ?? 1}`);
  }
}

/**
 * Default OpenSSH command executor.
 * @param {string} binary
 * @param {string[]} args
 * @returns {{ status: number, stdout: string, stderr: string }}
 */
function defaultRunCommand(binary, args) {
  const res = spawnSync(binary, args, {
    cwd: ROOT,
    encoding: 'utf8',
  });
  if (res.error) {
    throw new Error(`Failed to execute ${binary}: ${res.error.message}`);
  }
  return {
    status: res.status ?? 1,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
  };
}

/**
 * @typedef {object} DeployOptions
 * @property {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @property {string} [localRoot]
 * @property {boolean} [rollback]
 * @property {string} [rollbackStamp]
 * @property {(args: string[], remoteCommand: string) => { status: number, stdout: string, stderr: string }} [runSsh]
 * @property {(args: string[], localFiles: string[], remoteDir: string) => { status: number, stdout: string, stderr: string }} [runScp]
 * @property {typeof fetch} [fetchImpl]
 * @property {() => void} [runTests]
 */

/**
 * Execute a full mobile SPA deployment or rollback.
 * @param {DeployOptions} [options]
 * @returns {Promise<{ mode: 'deploy' | 'rollback', activeStamp: string, previousTarget: string, checkedUrls: string[] }>}
 */
export async function deployMobileSpa(options = {}) {
  const config = parseDeployConfig(options.env || process.env);
  const rollback = Boolean(options.rollback || options.rollbackStamp);
  const execSsh = options.runSsh || ((args) => defaultRunCommand('ssh', args));
  const execScp = options.runScp || ((args) => defaultRunCommand('scp', args));
  const runTests = options.runTests || (() => runMobileWebTests(ROOT));

  if (!rollback) {
    runTests();
  }

  return withOwnedTempDir('dshd-spa-deploy-', async (workDir) => {
    const keyPath = join(workDir, 'id_deploy');
    const knownHostsPath = join(workDir, 'known_hosts');
    atomicWriteFileSync(keyPath, config.privateKeyContent, { encoding: 'utf8', mode: 0o600 });
    atomicWriteFileSync(knownHostsPath, config.knownHostsContent, { encoding: 'utf8', mode: 0o600 });

    /** @param {string} remoteCmd */
    const runRemote = (remoteCmd) => {
      const sshArgs = buildSshArgs(config, keyPath, knownHostsPath, remoteCmd);
      const res = execSsh(sshArgs, remoteCmd);
      if (res.status !== 0) {
        const detail = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
        throw new Error(`SSH command failed (${res.status})${detail ? `: ${detail}` : ''}`);
      }
      return res;
    };

    if (rollback) {
      const rollbackCmd = buildRemoteRollbackScript({
        remoteRoot: config.remoteRoot,
        targetStamp: options.rollbackStamp,
      });
      const res = runRemote(rollbackCmd);
      const markers = parseRemoteMarkers(res.stdout);
      const previousTarget = markers.PREV_TARGET || '';
      const activeStamp = markers.ACTIVE_STAMP || options.rollbackStamp || '';

      const smoke = await verifyDeployedHttp({
        publicBaseUrl: config.publicBaseUrl,
        deployStamp: activeStamp || undefined,
        fetchImpl: options.fetchImpl,
        timeoutMs: config.httpTimeoutMs,
      });
      if (!smoke.ok) {
        if (previousTarget) {
          runRemote(buildRemoteRevertScript({ remoteRoot: config.remoteRoot, previousTarget }));
        }
        throw new Error(
          `Post-rollback HTTP smoke check failed${previousTarget ? ` (reverted current -> ${previousTarget})` : ''}:\n- ${smoke.errors.join('\n- ')}`,
        );
      }

      return {
        mode: 'rollback',
        activeStamp,
        previousTarget,
        checkedUrls: smoke.checkedUrls,
      };
    }

    const deployStamp = config.deployStamp || createDeployStamp();
    const pkg = packageMobileSpa({
      localRoot: options.localRoot || DEFAULT_LOCAL_ROOT,
      outputDir: join(workDir, 'release'),
      deployStamp,
      basePath: config.basePath,
    });

    const stagingDir = `${config.remoteRoot}/.staging`;
    runRemote(`set -eu\nmkdir -p ${shellQuote(stagingDir)} ${shellQuote(`${config.remoteRoot}/releases`)}`);

    const uploadFiles = [pkg.archivePath, pkg.archiveSha256Path];
    const scpArgs = buildScpArgs(config, keyPath, knownHostsPath, uploadFiles, stagingDir);
    const scpRes = execScp(scpArgs, uploadFiles, stagingDir);
    if (scpRes.status !== 0) {
      const detail = [scpRes.stdout, scpRes.stderr].filter(Boolean).join('\n').trim();
      throw new Error(`SCP upload failed (${scpRes.status})${detail ? `: ${detail}` : ''}`);
    }

    const activateCmd = buildRemoteActivateScript({
      remoteRoot: config.remoteRoot,
      stamp: pkg.deployStamp,
      archiveName: pkg.archiveName,
    });
    const activateRes = runRemote(activateCmd);
    const markers = parseRemoteMarkers(activateRes.stdout);
    const previousTarget = markers.PREV_TARGET || '';

    const smoke = await verifyDeployedHttp({
      publicBaseUrl: config.publicBaseUrl,
      deployStamp: pkg.deployStamp,
      stampedAssets: pkg.stampedAssets,
      fetchImpl: options.fetchImpl,
      timeoutMs: config.httpTimeoutMs,
    });

    if (!smoke.ok) {
      if (previousTarget) {
        runRemote(buildRemoteRevertScript({ remoteRoot: config.remoteRoot, previousTarget }));
      }
      throw new Error(
        `Post-deploy HTTP smoke check failed${previousTarget ? ` (reverted current -> ${previousTarget})` : ''}:\n- ${smoke.errors.join('\n- ')}`,
      );
    }

    runRemote(buildRemotePruneScript({
      remoteRoot: config.remoteRoot,
      keepReleases: config.keepReleases,
    }));

    return {
      mode: 'deploy',
      activeStamp: pkg.deployStamp,
      previousTarget,
      checkedUrls: smoke.checkedUrls,
    };
  });
}

/**
 * @param {string[]} argv
 * @returns {{ rollback: boolean, rollbackStamp?: string }}
 */
function parseCliArgs(argv) {
  let rollback = false;
  /** @type {string | undefined} */
  let rollbackStamp;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--rollback') {
      rollback = true;
      if (argv[i + 1] && !argv[i + 1].startsWith('-')) {
        rollbackStamp = argv[i + 1];
        i += 1;
      }
    } else if (arg === '--rollback-stamp' && argv[i + 1]) {
      rollback = true;
      rollbackStamp = argv[i + 1];
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/deploy-dshd-public-spa.mjs [--rollback [stamp]] [--rollback-stamp <stamp>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { rollback, rollbackStamp };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    const result = await deployMobileSpa({
      rollback: cli.rollback,
      rollbackStamp: cli.rollbackStamp,
    });
    console.log(`${result.mode} ok: active release ${result.activeStamp}`);
    console.log(`verified URLs (${result.checkedUrls.length}): ${result.checkedUrls.join(', ')}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
