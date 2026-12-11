'use strict';

const { getCachedLoginShellEnvironment } = require('../shared/login-shell-environment');

const DEFAULT_OPEN_COLS = 120;
const DEFAULT_OPEN_ROWS = 30;
const TERMINAL_ENV_BLOCKLIST = new Set(['PORT', 'ELECTRON_RENDERER_PORT', 'ELECTRON_RUN_AS_NODE', 'DSH_DESKTOP_NODE_EXECUTABLE']);
const leftoverEnvPrefix = ['T', '3CODE_'].join('');

// Marker variables the AppImage runtime injects into the process it launches.
// They describe the AppImage itself, not the user's session, so terminals must
// not inherit them.
const APPIMAGE_RUNTIME_ENV_KEYS = ['APPIMAGE', 'APPDIR', 'ARGV0', 'OWD'];
// Colon-separated search-path variables the AppImage runtime points at its
// temporary mount (e.g. /tmp/.mount_*/usr/bin, the bundled glib schemas,
// and an $APPDIR/usr/share XDG data entry). Only the mount segments are
// dropped; the user's real entries are preserved.
const APPIMAGE_PATH_LIKE_ENV_KEYS = [
  'PATH',
  'LD_LIBRARY_PATH',
  'XDG_DATA_DIRS',
  'GSETTINGS_SCHEMA_DIR',
];

/** @param {string} key */
function shouldExcludeTerminalEnvKey(key) {
  const normalizedKey = key.toUpperCase();
  if (normalizedKey.startsWith(leftoverEnvPrefix)) {
    return true;
  }
  if (normalizedKey.startsWith('VITE_')) {
    return true;
  }
  return TERMINAL_ENV_BLOCKLIST.has(normalizedKey);
}

/**
 * @param {string} segment
 * @param {string} appDir
 */
function isPathSegmentUnderAppDir(segment, appDir) {
  return segment === appDir || segment.startsWith(`${appDir}/`);
}

/** @param {Record<string, string>} env */
function stripAppImageRuntimeEnv(env) {
  if (env.APPIMAGE === undefined && env.APPDIR === undefined) return env;

  /** @type {Record<string, string>} */
  const scrubbed = { ...env };
  for (const key of APPIMAGE_RUNTIME_ENV_KEYS) {
    delete scrubbed[key];
  }

  const appDir = env.APPDIR?.replace(/\/+$/, '');
  if (appDir) {
    for (const key of APPIMAGE_PATH_LIKE_ENV_KEYS) {
      const value = scrubbed[key];
      if (value === undefined) continue;
      const kept = value
        .split(':')
        .filter((segment) => segment.length > 0 && !isPathSegmentUnderAppDir(segment, appDir));
      if (kept.length > 0) {
        scrubbed[key] = kept.join(':');
      } else {
        delete scrubbed[key];
      }
    }
  }

  return scrubbed;
}

/**
 * @param {Record<string, string | undefined>} baseEnv
 * @param {Record<string, string>} [runtimeEnv]
 */
function createTerminalSpawnEnv(baseEnv, runtimeEnv) {
  /** @type {Record<string, string>} */
  const spawnEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (shouldExcludeTerminalEnvKey(key)) continue;
    spawnEnv[key] = value;
  }
  if (runtimeEnv) {
    for (const [key, value] of Object.entries(runtimeEnv)) {
      spawnEnv[key] = value;
    }
  }
  return stripAppImageRuntimeEnv(spawnEnv);
}

/**
 * @param {{ cwd: string, cols?: number, rows?: number }} opts
 * @param {string} [platform]
 * @param {Record<string, string | undefined>} [env]
 */
function ptySpawnOptions({ cwd, cols, rows }, platform = process.platform, env = getCachedLoginShellEnvironment()) {
  const spawnEnv = createTerminalSpawnEnv(env);
  // Windows node-pty never writes `name` into $TERM. Electron stamps
  // TERM=dumb on the GUI process; Ink then skips color. Drop only that stamp.
  if (platform === 'win32' && spawnEnv.TERM === 'dumb') {
    delete spawnEnv.TERM;
  }
  return {
    cwd,
    cols: cols ?? DEFAULT_OPEN_COLS,
    rows: rows ?? DEFAULT_OPEN_ROWS,
    name: platform === 'win32' ? 'xterm-color' : 'xterm-256color',
    env: spawnEnv,
  };
}

module.exports = {
  DEFAULT_OPEN_COLS,
  DEFAULT_OPEN_ROWS,
  createTerminalSpawnEnv,
  ptySpawnOptions,
};
