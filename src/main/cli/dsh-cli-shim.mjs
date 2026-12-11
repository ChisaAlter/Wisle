/**
 * Stable CLI runtime resolver invoked by the unversioned `dsh` / `dsh.cmd` shims.
 * Resolves the active packaged harness under `extractedHarnessRoot()`
 * (`<userData>/runtime/<appVersion>`) and executes it with the bundled Node and pnpm.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const USER_DATA_CANDIDATES = ['Deepseek-Harness-Desktop', 'Wisle'];
const require = createRequire(import.meta.url);

/**
 * Load `resolveDshBinEntry` from the staged sibling module (packaged) or
 * `src/shared/dsh-install-anchor.js` (source tree), falling back to an inline
 * dual-anchor lookup when invoked from an isolated directory.
 * @returns {(root: string | null | undefined) => string | null}
 */
function loadResolveDshBinEntry() {
  for (const candidate of ['./dsh-install-anchor.js', '../../shared/dsh-install-anchor.js']) {
    try {
      const mod = require(candidate);
      if (typeof mod?.resolveDshBinEntry === 'function') {
        return mod.resolveDshBinEntry;
      }
    } catch (error) {
      if (/** @type {{ code?: string }} */ (error)?.code !== 'MODULE_NOT_FOUND') {
        throw error;
      }
    }
  }
  return (root) => {
    if (typeof root !== 'string' || !root.trim()) return null;
    for (const segments of [
      ['node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'],
      ['apps', 'cli', 'lib', 'bin.js'],
    ]) {
      const candidate = path.join(root, ...segments);
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  };
}

const resolveDshBinEntry = loadResolveDshBinEntry();

/**
 * Read the packaged app version recorded by after-pack.
 * @param {string} resources
 * @returns {string | null}
 */
function readPackagedVersion(resources) {
  const versionFile = path.join(resources, 'runtime', 'cli', 'version.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(versionFile, 'utf8'));
    if (typeof parsed?.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // Fall through to app package.json if version.json is absent.
  }
  const appPkg = path.join(resources, 'app', 'package.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(appPkg, 'utf8'));
    if (typeof parsed?.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // Unavailable.
  }
  return null;
}

/**
 * Compute candidate userData directories matching Electron's app.getPath('userData')
 * with Wisle's `preserveUserDataPath` identity.
 * @param {{ platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, homeDir?: string }} [options]
 * @returns {string[]}
 */
function candidateUserDataDirs(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const homeDir = options.homeDir || os.homedir();
  if (typeof env.DSH_USER_DATA === 'string' && env.DSH_USER_DATA.trim()) {
    return [path.resolve(env.DSH_USER_DATA.trim())];
  }
  if (platform === 'darwin') {
    const appData = path.join(homeDir, 'Library', 'Application Support');
    return USER_DATA_CANDIDATES.map((name) => path.join(appData, name));
  }
  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
    return USER_DATA_CANDIDATES.map((name) => path.join(appData, name));
  }
  const appData = env.XDG_CONFIG_HOME || path.join(homeDir, '.config');
  return USER_DATA_CANDIDATES.map((name) => path.join(appData, name));
}

/**
 * Locate the active harness CLI entry and bundled pnpm entry for a packaged Wisle installation.
 * @param {{
 *   resources: string,
 *   platform?: NodeJS.Platform,
 *   env?: NodeJS.ProcessEnv,
 *   homeDir?: string,
 * }} options
 * @returns {{ cli: string | null, pnpm: string | null, harnessRoot: string | null, version: string | null }}
 */
export function resolveCliRuntime(options) {
  const resources = path.resolve(options.resources);
  const version = readPackagedVersion(resources);
  /** @type {string[]} */
  const roots = [];
  if (version) {
    for (const userData of candidateUserDataDirs(options)) {
      roots.push(path.join(userData, 'runtime', version));
    }
  }
  // Fallback to a loose packaged vendor tree when present.
  roots.push(path.join(resources, 'vendor', 'deepseek-harness'));

  let harnessRoot = null;
  let cli = null;
  for (const root of roots) {
    const candidate = resolveDshBinEntry(root);
    if (candidate) {
      harnessRoot = root;
      cli = candidate;
      break;
    }
  }

  const pnpmCandidate = path.join(resources, 'pnpm', 'bin', 'pnpm.mjs');
  const pnpm = fs.existsSync(pnpmCandidate) ? pnpmCandidate : null;
  return { cli, pnpm, harnessRoot, version };
}

/**
 * Build `packageManager` options passed to `mod.runCli`, enabling Electron
 * node mode (`--expose-internals`, `ELECTRON_RUN_AS_NODE=1`, and
 * `DSH_DESKTOP_NODE_EXECUTABLE`) when running under Electron.
 * @param {string | null} pnpm
 * @param {{ execPath?: string, versions?: NodeJS.ProcessVersions | { electron?: string } }} [options]
 * @returns {{ packageManager: { command: string, args: string[], env: Record<string, string> } } | undefined}
 */
export function buildCliRunOptions(pnpm, options = {}) {
  if (!pnpm) return undefined;
  const execPath = options.execPath ?? process.execPath;
  const versions = options.versions ?? process.versions;
  const isElectron = Boolean(versions?.electron);
  return {
    packageManager: {
      command: execPath,
      args: isElectron ? ['--expose-internals', pnpm] : [pnpm],
      env: isElectron
        ? {
          ELECTRON_RUN_AS_NODE: '1',
          DSH_DESKTOP_NODE_EXECUTABLE: execPath,
        }
        : {},
    },
  };
}

async function main() {
  const [resourcesArg, ...cliArgs] = process.argv.slice(2);
  const resources = resourcesArg
    ? path.resolve(resourcesArg)
    : path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
  const resolved = resolveCliRuntime({ resources });
  if (!resolved.cli) {
    process.stderr.write(
      'Wisle CLI: active harness runtime not found. Launch Wisle once to extract the runtime, then retry.\n',
    );
    process.exitCode = 1;
    return;
  }
  process.argv = [process.execPath, resolved.cli, ...cliArgs];
  const mod = await import(pathToFileURL(resolved.cli).href);
  if (typeof mod.runCli === 'function') {
    await mod.runCli(buildCliRunOptions(resolved.pnpm));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
