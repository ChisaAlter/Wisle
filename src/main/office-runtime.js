'use strict';

/**
 * Desktop Office runtime composition (P3): mounts the vendored
 * `@deepseek-ai/dsh-tool-workspace-dependencies` and
 * `@deepseek-ai/dsh-skill-office` plugins into the composed web profile via a
 * desktop-owned `--patch` overlay (`desktop-plugins/office/
 * desktop-office.patch.yml`), mirroring the upstream Desktop Host's
 * `desktop-office` apply (`apps/desktop-host/src/office.ts`).
 *
 * Contract:
 * - `workspace-dependencies` gets `source` (the locked bundled payload:
 *   Node + Python + Office wheels) and `root` (the Harness-home install
 *   directory `dsh-home/dsh-runtimes/dsh-primary-runtime`). The plugin owns
 *   staging → validate → atomic rename there; the old payload survives a
 *   failed replacement.
 * - `skill-office` gets `assetRoot` (payload-sibling `office-skills`) and
 *   `pythonEnvironment: workspace-dependencies`. The rc.2 `office-kit` provider
 *   owns rendering/conversion/recalculation and its native Kit dependency.
 *   The payload still supplies standalone Node for workspace scripts.
 * - Windows x64 requires the native engine package
 *   `@deepseek-ai/libreoffice-kit-win32-x64`; there is no WASM fallback.
 * - The overlay rides EVERY start (full and --skip-user-plugins) — Office is
 *   desktop built-in, not a user plugin, so the disable list never applies.
 * - `DSH_PRIMARY_RUNTIME` overrides the bundled payload directory; an empty
 *   string is the explicit opt-out (upstream carrier semantics).
 * - Windows packaged builds ship the payload at resources/runtime/primary-runtime
 *   and the skills at resources/runtime/office-skills (afterPack asserts
 *   both); a missing Windows packaged payload is runtime damage and fails the start.
 *   Other desktop targets do not currently ship this payload and stay bootable.
 *   A missing dev payload (build/office-runtime, produced by
 *   `npm run prepare:office-runtime`) only warns — dev shells stay bootable.
 */

const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');
const { getDesktopDshHome } = require('../shared/dsh-home');
const { webProfileDir } = require('./plugins');
const { atomicWriteFileSync } = require('../shared/fs-safe');
const { resolveDshInstallAnchor, resolveDshInstallAnchors } = require('../shared/dsh-install-anchor');

const OFFICE_DIR_NAME = 'office';
const OFFICE_OVERLAY_FILENAME = 'desktop-office.patch.yml';
const PRIMARY_RUNTIME_DIRNAME = 'dsh-primary-runtime';
const OFFICE_SKILLS_DIRNAME = 'office-skills';
const OFFICE_SKILL_FOLDERS = [
  'office',
];
const KIT_PACKAGE = '@deepseek-ai/libreoffice-kit';
const KIT_CLI_ENTRY = path.join('lib', 'cli.js');
const WORKSPACE_DEPENDENCIES_PACKAGE = '@deepseek-ai/dsh-tool-workspace-dependencies';
const OFFICE_KIT_PACKAGE = '@deepseek-ai/dsh-office-kit';
const SKILL_OFFICE_PACKAGE = '@deepseek-ai/dsh-skill-office';

/**
 * @param {string} file
 * @param {string} contents
 */
function writeAtomic(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWriteFileSync(file, contents, { encoding: 'utf8' });
}

/**
 * @returns {string | undefined}
 */
function hostGlibcVersion() {
  try {
    const report = /** @type {{ header?: { glibcVersionRuntime?: string } }} */ (process.report.getReport());
    const version = report.header?.glibcVersionRuntime;
    return typeof version === 'string' && version ? version : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Target suffix shared by the native engine package name
 * (`@deepseek-ai/libreoffice-kit-<slug>`) and `prebuilds.json`'s `platform`.
 * Linux native builds are glibc-only; musl hosts fall back to WASM in the kit.
 * @param {string} platform
 * @param {string} arch
 * @returns {string | null}
 */
function officeEngineTargetSlug(platform, arch) {
  if (!['x64', 'arm64'].includes(arch)) return null;
  if (platform === 'win32' || platform === 'darwin') return `${platform}-${arch}`;
  if (platform === 'linux') return `linux-${arch}-glibc`;
  return null;
}

/**
 * @param {unknown} value
 * @returns {number[] | null}
 */
function parseGlibcVersion(value) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?$/.test(value)) return null;
  const parts = value.split('.').map(Number);
  return parts.every((part) => Number.isSafeInteger(part)) ? parts : null;
}

/**
 * @param {string} target
 * @param {unknown} minimum - `prebuilds.engine.glibcMinimum` (optional).
 * @param {string | undefined} hostGlibc
 * @returns {boolean}
 */
function officeEngineLibcCompatible(target, minimum, hostGlibc) {
  if (!target.endsWith('-glibc')) return minimum === undefined;
  if (!hostGlibc) return false;
  if (minimum === undefined) return true;
  const minParts = parseGlibcVersion(minimum);
  const hostParts = parseGlibcVersion(hostGlibc);
  if (!minParts || !hostParts) return false;
  for (let i = 0; i < Math.max(minParts.length, hostParts.length); i += 1) {
    const m = minParts[i] ?? 0;
    const h = hostParts[i] ?? 0;
    if (m !== h) return m < h;
  }
  return true;
}

/**
 * The native engine package a target requires, or null where the kit's own
 * resolver legally falls back to WASM (Linux musl or without a native build).
 * @param {string} platform
 * @param {string} arch
 * @param {string | null} [glibcVersion]
 * @returns {string|null}
 */
function requiredEnginePackage(platform = process.platform, arch = process.arch, glibcVersion = hostGlibcVersion()) {
  const slug = officeEngineTargetSlug(platform, arch);
  if (!slug || (platform === 'linux' && !glibcVersion)) return null;
  return `${KIT_PACKAGE}-${slug}`;
}

/**
 * A kit patch can reuse a previously published, explicitly pinned native engine.
 * @param {{version: string, optionalDependencies?: Record<string, string>}} kit
 * @param {string} engineName
 */
function requiredEngineVersion(kit, engineName) {
  return kit.optionalDependencies?.[engineName] ?? kit.version;
}

function defaultProjectRoot() {
  try {
    return require('./paths').projectRoot();
  } catch {
    return path.join(__dirname, '..', '..');
  }
}

function defaultHarnessRoot() {
  try {
    return require('./paths').harnessRoot();
  } catch {
    return '';
  }
}

/** @param {string} profileDir */
function officeOverlayDir(profileDir) {
  return path.join(profileDir, 'desktop-plugins', OFFICE_DIR_NAME);
}

/**
 * Candidate bundled payload directories in precedence order. An explicit
 * `DSH_PRIMARY_RUNTIME` (even a wrong one) wins — the carrier semantics treat
 * it as the user's chosen payload, so its failure must surface as-is.
 * @param {{ env?: NodeJS.ProcessEnv, isPackaged?: boolean, resourcesPath?: string,
 *   projectRoot?: string, bundledRuntimeDir?: string }} options
 * @returns {{ candidates: string[], disabled: boolean }}
 */
function officeRuntimeCandidates(options = {}) {
  const env = options.env || process.env;
  if (typeof env.DSH_PRIMARY_RUNTIME === 'string') {
    if (env.DSH_PRIMARY_RUNTIME.trim() === '') return { candidates: [], disabled: true };
    return { candidates: [path.resolve(env.DSH_PRIMARY_RUNTIME)], disabled: false };
  }
  const resourcesPath = options.resourcesPath || process.resourcesPath || '';
  const bundled = options.bundledRuntimeDir
    || (options.isPackaged
      ? path.join(resourcesPath, 'runtime', 'primary-runtime')
      : path.join(defaultProjectRoot(), 'build', 'office-runtime', 'primary-runtime'));
  return { candidates: [bundled], disabled: false };
}

/**
 * Read and validate a payload manifest. Throws on any structural or
 * platform/architecture mismatch — the error text names the expectation so
 * the caller surfaces it verbatim.
 * @param {string} source - Payload directory containing runtime.json.
 * @returns {{ platform?: unknown, arch?: unknown, payloadDigest?: unknown }} parsed manifest
 */
function readRuntimeManifest(source) {
  const file = path.join(source, 'runtime.json');
  if (!fs.existsSync(file)) {
    throw Object.assign(new Error('内置 Office 组件缺少配置文件，请重新下载并重装 Wisle。'), { detail: file });
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw Object.assign(new Error('内置 Office 组件配置损坏，请重新下载并重装 Wisle。'), {
      detail: error instanceof Error ? error.message : String(error), cause: error,
    });
  }
  if (!manifest || typeof manifest !== 'object'
    || manifest.platform !== process.platform || manifest.arch !== process.arch) {
    throw Object.assign(new Error('内置 Office 组件与当前系统不匹配，请重新下载安装包。'), {
      detail: `expected ${process.platform}/${process.arch}, manifest ${manifest && manifest.platform}/${manifest && manifest.arch}`,
    });
  }
  if (typeof manifest.payloadDigest !== 'string' || !manifest.payloadDigest) {
    throw new Error('内置 Office 组件配置不完整，请重新下载并重装 Wisle。');
  }
  return manifest;
}

/**
 * Resolve the LibreOffice Kit package inside the harness runtime and assert
 * the win-x64 native engine when required. Missing pieces throw actionable
 * Chinese errors (buildLaunch preflight surfaces them verbatim).
 * @param {string} harnessRoot - Source or extracted harness root.
 * @returns {{ cli: string, packageDir: string, version: string,
 *   enginePackageDir?: string }}
 */
function resolveOfficeKit(harnessRoot) {
  const anchors = resolveDshInstallAnchors(harnessRoot);
  let providerManifestFile;
  for (const cliAnchor of anchors) {
    try {
      const requireFromCli = createRequire(cliAnchor);
      const webManifestFile = requireFromCli.resolve('@deepseek-ai/dsh-web-app/package.json');
      providerManifestFile = createRequire(webManifestFile).resolve(`${OFFICE_KIT_PACKAGE}/package.json`);
      break;
    } catch {
      // Try next install anchor candidate (official layout before source layout).
    }
  }
  if (!providerManifestFile) {
    throw Object.assign(new Error('内置 Office 组件缺失，请重新下载并重装 Wisle。'), { detail: OFFICE_KIT_PACKAGE });
  }
  // Resolve from the rc.2 Office provider, which owns the Kit dependency.
  const requireFromProvider = createRequire(providerManifestFile);
  let manifestFile;
  try {
    manifestFile = requireFromProvider.resolve(`${KIT_PACKAGE}/package.json`);
  } catch {
    throw Object.assign(new Error('内置 Office 组件缺失，请重新下载并重装 Wisle。'), { detail: KIT_PACKAGE });
  }
  const packageDir = path.dirname(manifestFile);
  const cli = path.join(packageDir, KIT_CLI_ENTRY);
  if (!fs.existsSync(cli)) {
    throw Object.assign(new Error('内置 Office 组件不完整，请重新下载并重装 Wisle。'), { detail: cli });
  }
  const kit = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const version = kit.version;
  const engineName = requiredEnginePackage();
  if (!engineName) {
    return { cli, packageDir, version };
  }
  // cli.js resolves engine packages relative to itself.
  const requireFromKit = createRequire(manifestFile);
  let engineManifestFile;
  try {
    engineManifestFile = requireFromKit.resolve(`${engineName}/package.json`);
  } catch {
    throw Object.assign(new Error('内置 Office 引擎组件缺失，请重新下载并重装 Wisle。'), { detail: engineName });
  }
  const enginePackageDir = path.dirname(engineManifestFile);
  const engineManifest = JSON.parse(fs.readFileSync(engineManifestFile, 'utf8'));
  const engineVersion = requiredEngineVersion(kit, engineName);
  if (engineManifest.version !== engineVersion) {
    throw Object.assign(new Error('内置 Office 引擎版本不匹配，请重新下载并重装 Wisle。'), { detail: `${engineName}@${engineManifest.version}, kit needs ${engineVersion}` });
  }
  const prebuildsFile = path.join(enginePackageDir, 'prebuilds.json');
  if (!fs.existsSync(prebuildsFile)) {
    throw Object.assign(new Error('内置 Office 引擎文件缺失，请重新下载并重装 Wisle。'), { detail: prebuildsFile });
  }
  const prebuilds = JSON.parse(fs.readFileSync(prebuildsFile, 'utf8'));
  const target = engineName.slice(KIT_PACKAGE.length + 1);
  if (prebuilds.status !== 'built' || prebuilds.platform !== target || prebuilds.version !== engineVersion
    || prebuilds.engine?.kind !== 'native' || typeof prebuilds.engine.executable !== 'string'
    || typeof prebuilds.engine.programDirectory !== 'string'
    || !officeEngineLibcCompatible(target, prebuilds.engine.glibcMinimum, hostGlibcVersion())) {
    throw Object.assign(new Error('内置 Office 组件配置无效，请重新下载并重装 Wisle。'), { detail: `${prebuildsFile} platform=${prebuilds.platform} status=${prebuilds.status}` });
  }
  const executable = path.join(enginePackageDir, prebuilds.engine.executable);
  if (!fs.existsSync(executable)) {
    throw Object.assign(new Error('内置 Office 引擎文件缺失，请重新下载并重装 Wisle。'), { detail: executable });
  }
  const program = path.join(enginePackageDir, prebuilds.engine.programDirectory);
  if (!fs.existsSync(program)) throw Object.assign(new Error('内置 Office 引擎文件夹缺失，请重新下载并重装 Wisle。'), { detail: program });
  return { cli, packageDir, version, enginePackageDir };
}

/**
 * The expected kit CLI path inside a not-yet-extracted packaged runtime:
 * afterPack flattens every package into `<harnessRoot>/node_modules`.
 * @param {string} harnessRoot
 * @returns {string}
 */
function expectedPackagedKitCli(harnessRoot) {
  return path.join(harnessRoot, 'node_modules', ...KIT_PACKAGE.split('/'), KIT_CLI_ENTRY);
}

/**
 * Carrier environment for `dsh web` children: declares the bundled payload as
 * `DSH_BUNDLED_PRIMARY_RUNTIME`, mirroring the official carrier. A user
 * `DSH_PRIMARY_RUNTIME` (override or empty-string opt-out) passes through
 * untouched — childSpawnEnv inherits the parent environment.
 * @param {{ env?: NodeJS.ProcessEnv, isPackaged?: boolean, resourcesPath?: string,
 *   projectRoot?: string, bundledRuntimeDir?: string }} [options]
 * @returns {{ DSH_BUNDLED_PRIMARY_RUNTIME?: string }}
 */
function officeRuntimeEnv(options = {}) {
  const env = options.env || process.env;
  if (typeof env.DSH_PRIMARY_RUNTIME === 'string') return {};
  let isPackaged = options.isPackaged;
  if (isPackaged === undefined) {
    try {
      isPackaged = require('electron').app.isPackaged === true;
    } catch {
      isPackaged = false;
    }
  }
  const { candidates } = officeRuntimeCandidates({ ...options, isPackaged });
  const source = candidates.find((dir) => fs.existsSync(path.join(dir, 'runtime.json')));
  return source ? { DSH_BUNDLED_PRIMARY_RUNTIME: source } : {};
}

/** @param {unknown} error @returns {{ ok: false, error: string, detail?: any }} */
function officeErrorResult(error) {
  return { ok: false, error: error instanceof Error ? error.message : String(error), detail: /** @type {any} */ (error)?.detail };
}

/**
 * Write the desktop office overlay and validate the bundled payload. Runs
 * before `dsh.start` extracts the packaged Harness, so package-dir checks
 * apply only when the harness tree is already readable (dev always;
 * packaged on every start after the first).
 *
 * @param {{ profileDir?: string, harnessRoot?: string, env?: NodeJS.ProcessEnv,
 *   isPackaged?: boolean, platform?: string, resourcesPath?: string, projectRoot?: string,
 *   dshHome?: string }} [options]
 * @returns {{ ok: boolean, added?: boolean, disabled?: boolean, present?: boolean,
 *   error?: string, detail?: any, warning?: string, overlayFile?: string, source?: string,
 *   root?: string, assetRoot?: string, node?: string, cli?: string,
 *   payloadDigest?: string }}
 */
function ensureDesktopOfficeRuntime(options = {}) {
  let isPackaged = options.isPackaged;
  if (isPackaged === undefined) {
    try {
      isPackaged = require('electron').app.isPackaged === true;
    } catch {
      isPackaged = false;
    }
  }
  const profileDir = options.profileDir || webProfileDir();
  const overlayFile = path.join(officeOverlayDir(profileDir), OFFICE_OVERLAY_FILENAME);
  const env = options.env || process.env;
  const { candidates, disabled } = officeRuntimeCandidates({ ...options, isPackaged });
  const removeOverlay = () => {
    if (fs.existsSync(overlayFile)) fs.unlinkSync(overlayFile);
  };
  if (disabled) {
    removeOverlay();
    return { ok: true, disabled: true, present: false };
  }
  const source = candidates.find((dir) => fs.existsSync(path.join(dir, 'runtime.json')));
  if (!source) {
    removeOverlay();
    const platform = options.platform || process.platform;
    if (isPackaged && platform !== 'win32' && !env.DSH_PRIMARY_RUNTIME) {
      return { ok: true, present: false, warning: '当前系统未提供内置 Office 组件，Office 技能不可用。' };
    }
    if (isPackaged) {
      return {
        ok: false,
        present: false,
        error: '安装包缺少内置 Office 组件，请重新下载并重装。',
      };
    }
    return {
      ok: true,
      present: false,
      warning: 'Office 运行时未构建，Office 技能不可用。请运行 npm run prepare:office-runtime',
    };
  }
  let manifest;
  try {
    manifest = readRuntimeManifest(source);
  } catch (error) {
    return officeErrorResult(error);
  }
  const node = path.join(
    source, 'dependencies', 'node', 'bin',
    process.platform === 'win32' ? 'node.exe' : 'node',
  );
  if (!fs.existsSync(node)) {
    return { ok: false, error: '内置 Office 组件缺失，请重新下载并重装 Wisle。' };
  }
  const assetRoot = path.join(path.dirname(source), OFFICE_SKILLS_DIRNAME);
  const missingAssets = OFFICE_SKILL_FOLDERS.map((name) => path.join(assetRoot, name, 'SKILL.md'))
    .filter((file) => !fs.existsSync(file));
  if (missingAssets.length) {
    return { ok: false, error: 'Office 技能文件缺失，请重新下载并重装 Wisle。', detail: missingAssets.join('；') };
  }
  const harnessRoot = options.harnessRoot || defaultHarnessRoot();
  let cli;
  if (harnessRoot && resolveDshInstallAnchor(harnessRoot)) {
    try {
      ({ cli } = resolveOfficeKit(harnessRoot));
    } catch (error) {
      return officeErrorResult(error);
    }
  } else if (harnessRoot) {
    // Packaged first boot: extraction has not run yet; afterPack already
    // asserted the flattened closure, so assert at the canonical location.
    cli = expectedPackagedKitCli(harnessRoot);
  } else {
    return { ok: false, error: '无法定位 Office 组件，请重新安装 Wisle。' };
  }
  const dshHome = options.dshHome || getDesktopDshHome();
  const root = path.join(dshHome, 'dsh-runtimes', PRIMARY_RUNTIME_DIRNAME);
  const overlayContents = [
    '# Desktop-managed overlay passed to every start (full and skip) via',
    '# --patch: configure the existing rc.2 Office rows, never the profile',
    '# user layer. Regenerated on every start; do not edit.',
    '- id: workspace-dependencies',
    `  name: ${JSON.stringify(WORKSPACE_DEPENDENCIES_PACKAGE)}`,
    '  disabled: false',
    '  config:',
    `    source: ${JSON.stringify(source)}`,
    `    root: ${JSON.stringify(root)}`,
    '- id: skill-office',
    `  name: ${JSON.stringify(SKILL_OFFICE_PACKAGE)}`,
    '  disabled: false',
    '  config:',
    `    assetRoot: ${JSON.stringify(assetRoot)}`,
    '    pythonEnvironment: workspace-dependencies',
    '',
  ].join('\n');
  let added = false;
  const existing = overlayFile && fs.existsSync(overlayFile)
    ? fs.readFileSync(overlayFile, 'utf8')
    : '';
  if (existing !== overlayContents) {
    writeAtomic(overlayFile, overlayContents);
    added = !existing;
  }
  return {
    ok: true,
    added,
    present: true,
    overlayFile,
    source,
    root,
    assetRoot,
    node,
    cli,
    payloadDigest: /** @type {string} */ (manifest.payloadDigest),
  };
}

module.exports = {
  OFFICE_OVERLAY_FILENAME,
  OFFICE_SKILLS_DIRNAME,
  OFFICE_SKILL_FOLDERS,
  requiredEnginePackage,
  requiredEngineVersion,
  officeEngineTargetSlug,
  officeRuntimeCandidates,
  readRuntimeManifest,
  officeRuntimeEnv,
  ensureDesktopOfficeRuntime,
};
