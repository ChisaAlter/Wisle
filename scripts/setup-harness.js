const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { readPin } = require('../src/shared/harness-upstream');
const { assertDesktopForks } = require('../src/shared/harness-desktop-forks');

const root = path.join(__dirname, '..');
const vendor = path.join(root, 'vendor', 'deepseek-harness');
const pnpm = path.join(root, 'node_modules', 'pnpm', 'bin', 'pnpm.mjs');

/** @returns {NodeJS.ProcessEnv} */
function harnessEnv() {
  const bin = path.join(root, 'node_modules', '.bin');
  return {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH || ''}`,
  };
}

/**
 * @param {{ packageManager?: unknown } | null | undefined} pkg
 * @returns {{ name: 'pnpm', version: string, major: number, raw: string }}
 */
function parseHarnessPackageManager(pkg) {
  const raw = typeof pkg?.packageManager === 'string' ? pkg.packageManager.trim() : '';
  const match = /^pnpm@(\d+)\.(\d+)\.(\d+)(?:[-+][^\s]+)?$/.exec(raw);
  if (!match) {
    throw new Error(
      `setup:harness vendor/deepseek-harness/package.json 缺少有效的 packageManager（期望 pnpm@<major>.<minor>.<patch>，实际为 ${JSON.stringify(raw || pkg?.packageManager)}）`,
    );
  }
  const major = Number(match[1]);
  return {
    name: 'pnpm',
    version: `${match[1]}.${match[2]}.${match[3]}`,
    major,
    raw,
  };
}

/**
 * @param {{
 *   vendorDir: string,
 *   pnpmBin: string,
 *   env?: NodeJS.ProcessEnv,
 *   probeVersion?: () => string,
 * }} options
 * @returns {{ expectedVersion: string, expectedMajor: number, actualVersion: string, actualMajor: number }}
 */
function assertHarnessPnpmVersion({ vendorDir, pnpmBin, env = harnessEnv(), probeVersion }) {
  const pkgPath = path.join(vendorDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const expected = parseHarnessPackageManager(pkg);

  let rawVersion;
  if (typeof probeVersion === 'function') {
    rawVersion = String(probeVersion()).trim();
  } else {
    if (!fs.existsSync(pnpmBin)) {
      throw new Error(`setup:harness 缺少根目录 pnpm（${pnpmBin}），请先在仓库根目录运行 npm ci`);
    }
    const result = spawnSync(process.execPath, [pnpmBin, '--version'], {
      cwd: vendorDir,
      encoding: 'utf8',
      env,
      shell: false,
    });
    if (result.error) {
      throw new Error(`setup:harness 无法执行 pnpm --version：${result.error.message}`);
    }
    if (result.status !== 0) {
      const detail = `${result.stderr || ''}${result.stdout || ''}`.trim();
      throw new Error(`setup:harness pnpm --version 失败（exit ${result.status}）：${detail}`);
    }
    rawVersion = String(result.stdout || '').trim();
  }

  const actualMatch = /^(\d+)\.(\d+)\.(\d+)/.exec(rawVersion);
  if (!actualMatch) {
    throw new Error(`setup:harness 无法解析 pnpm --version 输出：${JSON.stringify(rawVersion)}`);
  }
  const actualMajor = Number(actualMatch[1]);
  const actualVersion = `${actualMatch[1]}.${actualMatch[2]}.${actualMatch[3]}`;
  if (actualMajor !== expected.major) {
    throw new Error(
      `setup:harness pnpm 主版本不一致：解析到 pnpm@${actualVersion}（主版本 ${actualMajor}），` +
      `但 vendor/deepseek-harness/package.json 声明 packageManager=${expected.raw}（主版本 ${expected.major}）。` +
      `请保持 pnpm 的 manage-package-manager-versions 启用或对齐 pnpm@${expected.major} 后重试。`,
    );
  }
  return {
    expectedVersion: expected.version,
    expectedMajor: expected.major,
    actualVersion,
    actualMajor,
  };
}

/**
 * @param {string} rootDir
 * @param {string} vendorDir
 * @param {{ assertDesktopForksFn?: (vendorRoot: string, npmVersion: string) => void }} [options]
 * @returns {{ pin: ReturnType<typeof readPin>, pkg: Record<string, any> }}
 */
function assertHarnessCheckoutMatchesPin(rootDir, vendorDir, { assertDesktopForksFn = assertDesktopForks } = {}) {
  const pin = readPin(rootDir);
  const pkgPath = path.join(vendorDir, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    throw new Error(`setup:harness 缺少 ${pkgPath}`);
  }
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  if (pkg.version !== pin.npm) {
    throw new Error(
      `setup:harness vendor/deepseek-harness/package.json version ${JSON.stringify(pkg.version)} ` +
      `与 vendor/harness-upstream.json pin.npm ${JSON.stringify(pin.npm)} 不一致`,
    );
  }
  assertDesktopForksFn(vendorDir, pin.npm);
  return { pin, pkg };
}

/**
 * @param {string} rootDir
 * @param {{
 *   installPluginRuntimeDeps: (dir: string, opts?: Record<string, any>) => any,
 *   assertVendoredPluginRuntimeDeps: (resources: string, name: string) => void,
 *   missingPluginRuntimeClosure: (dir: string) => string[],
 * }} [deps]
 */
function ensureVendoredPluginRuntimeDeps(rootDir, deps) {
  const {
    installPluginRuntimeDeps,
    assertVendoredPluginRuntimeDeps,
    missingPluginRuntimeClosure,
  } = deps || require('./after-pack');

  const usagePanel = path.join(rootDir, 'vendor', 'dsh-usage-panel');
  if (fs.existsSync(path.join(usagePanel, 'package.json'))) {
    installPluginRuntimeDeps(usagePanel, { skipIfComplete: true });
  }
  const dshIm = path.join(rootDir, 'vendor', 'dsh-im');
  if (fs.existsSync(path.join(dshIm, 'package.json'))) {
    // Never fully trust a half-broken tree, but do not delete a healthy one: the
    // deep closure check decides, and any missing entry still forces reinstall.
    installPluginRuntimeDeps(dshIm, {
      skipIfComplete: false,
      verify: missingPluginRuntimeClosure,
    });
    assertVendoredPluginRuntimeDeps(rootDir, 'dsh-im');
  }
  const dshRemote = path.join(rootDir, 'vendor', 'dsh-remote');
  if (fs.existsSync(path.join(dshRemote, 'package.json'))) {
    installPluginRuntimeDeps(dshRemote, { skipIfComplete: true });
    assertVendoredPluginRuntimeDeps(rootDir, 'dsh-remote');
  }
}

function runGit(args, cwd) {
  console.log(`> git ${args.join(' ')}`);
  const result = spawnSync('git', args, {
    cwd,
    stdio: 'inherit',
    env: harnessEnv(),
    shell: false,
  });
  if (result.status !== 0) {
    process.exit(result.status || 1);
  }
}

function runNode(args, cwd) {
  console.log(`> node ${args.join(' ')}`);
  const result = spawnSync(process.execPath, args, {
    cwd,
    stdio: 'inherit',
    env: harnessEnv(),
    shell: false,
  });
  if (result.status !== 0) {
    process.exit(result.status || 1);
  }
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {'complete' | 'artifacts'}
 */
function resolveHarnessBuildScope(env = process.env) {
  const raw = String(env.WHALE_HARNESS_BUILD_SCOPE ?? '').trim();
  if (!raw || raw === 'complete') return 'complete';
  if (raw === 'artifacts') return 'artifacts';
  throw new Error(`Unsupported WHALE_HARNESS_BUILD_SCOPE=${JSON.stringify(raw)}; expected "complete" or "artifacts"`);
}

/**
 * @param {string} pnpmBin
 * @param {'complete' | 'artifacts'} scope
 * @returns {string[]}
 */
function harnessBuildCommandArgs(pnpmBin, scope) {
  const args = [pnpmBin, 'run', 'build:official'];
  if (scope === 'artifacts') args.push('--scope', 'artifacts');
  return args;
}

/**
 * Detect whether a `.NET 10.x` SDK is available on PATH for building `dsh-cua-windows`.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
function hasDotnet10Sdk(env = process.env) {
  const result = spawnSync('dotnet', ['--list-sdks'], {
    encoding: 'utf8',
    env,
    shell: false,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) return false;
  return /^10\.\d+\.\d+/m.test(String(result.stdout || ''));
}

/**
 * Copy a prebuilt `dsh-cua-windows` win-<arch> payload from `prebuiltDir` when supplied.
 * @param {string} prebuiltDir
 * @param {string} targetDir
 * @returns {boolean}
 */
function stagePrebuiltCuaWindowsHelper(prebuiltDir, targetDir) {
  if (!prebuiltDir) return false;
  const candidate = fs.existsSync(path.join(prebuiltDir, 'dsh-cua-windows.exe'))
    ? prebuiltDir
    : path.join(prebuiltDir, path.basename(targetDir));
  if (!fs.existsSync(path.join(candidate, 'dsh-cua-windows.exe'))) return false;
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(targetDir), { recursive: true });
  fs.cpSync(candidate, targetDir, { recursive: true, dereference: true });
  return fs.existsSync(path.join(targetDir, 'dsh-cua-windows.exe'));
}

/**
 * Check whether a built helper + its `.json` sha256 record are already fresh on disk.
 * @param {string} helperExe
 * @param {string} recordPath
 * @param {string} expectedPlatform
 */
function hasValidHelperRecord(helperExe, recordPath, expectedPlatform) {
  if (!fs.existsSync(helperExe) || !fs.existsSync(recordPath)) return false;
  try {
    const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    if (record?.platform !== expectedPlatform || typeof record?.sha256 !== 'string') return false;
    const digest = crypto.createHash('sha256').update(fs.readFileSync(helperExe)).digest('hex');
    return record.sha256 === digest;
  } catch {
    return false;
  }
}

/**
 * Build missing Windows C++ helpers (`dsh-cua-animations`, `dsh-app-cast`) via VS BuildTools.
 * @param {string} vendorDir
 * @param {string} arch
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<string[]>}
 */
async function ensureWindowsCppHelpers(vendorDir, arch, env) {
  const missing = [];
  const nativeEnvModule = path.join(vendorDir, 'apps', 'desktop', 'scripts', 'native-package-builds.mjs');
  /** @type {NodeJS.ProcessEnv | null} */
  let nativeEnv = null;
  const resolveNativeEnv = async () => {
    if (nativeEnv) return nativeEnv;
    if (!fs.existsSync(nativeEnvModule)) return null;
    const mod = await import(pathToFileURL(nativeEnvModule).href);
    nativeEnv = mod.nativeBuildEnvironment(arch, env);
    return nativeEnv;
  };
  const specs = [
    {
      dir: path.join(vendorDir, 'packages', 'computer-use', 'cua-animations'),
      exe: path.join('native', 'bin', `win32-${arch}`, 'dsh-cua-animator.exe'),
      record: path.join('native', 'bin', `win32-${arch}`, 'dsh-cua-animator.json'),
      label: '@deepseek-ai/dsh-cua-animations',
    },
    {
      dir: path.join(vendorDir, 'packages', 'computer-use', 'app-cast'),
      exe: path.join('native', 'bin', `win32-${arch}`, 'dsh-app-cast-helper.exe'),
      record: path.join('native', 'bin', `win32-${arch}`, 'dsh-app-cast-helper.json'),
      label: '@deepseek-ai/dsh-app-cast',
    },
  ];
  for (const spec of specs) {
    if (!fs.existsSync(path.join(spec.dir, 'package.json'))) continue;
    const exePath = path.join(spec.dir, spec.exe);
    const recordPath = path.join(spec.dir, spec.record);
    if (hasValidHelperRecord(exePath, recordPath, `win32-${arch}`)) continue;
    try {
      const buildEnv = await resolveNativeEnv();
      if (!buildEnv) throw new Error(`missing ${nativeEnvModule}`);
      console.log(`[setup:harness] building Windows native helper ${spec.label} (win32-${arch})...`);
      const cppBuildEnv = {
        ...buildEnv,
        CL: [buildEnv.CL, '/D_SILENCE_EXPERIMENTAL_COROUTINE_DEPRECATION_WARNINGS'].filter(Boolean).join(' '),
      };
      const res = spawnSync(process.execPath, [path.join(spec.dir, 'native', 'build.mjs'), '--arch', arch], {
        cwd: spec.dir, env: cppBuildEnv, stdio: 'inherit', shell: false,
      });
      if (res.error || res.status !== 0 || !hasValidHelperRecord(exePath, recordPath, `win32-${arch}`)) {
        throw new Error(res.error ? res.error.message : `exit ${res.status}`);
      }
    } catch (error) {
      missing.push(`${spec.label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return missing;
}

/**
 * Ensure `dsh-cua-windows.exe` via existing binary, `DSH_CUA_WINDOWS_PREBUILT_DIR`, or `.NET 10 SDK`.
 * @param {string} vendorDir
 * @param {string} arch
 * @param {NodeJS.ProcessEnv} env
 * @param {string} pnpmBin
 * @returns {string | null}
 */
function ensureWindowsCuaDotnetHelper(vendorDir, arch, env, pnpmBin) {
  const cuaWinDir = path.join(vendorDir, 'packages', 'computer-use', 'cua-windows');
  if (!fs.existsSync(path.join(cuaWinDir, 'package.json'))) return null;
  const targetDir = path.join(cuaWinDir, 'native', 'bin', `win-${arch}`);
  const exePath = path.join(targetDir, 'dsh-cua-windows.exe');
  if (fs.existsSync(exePath)) return null;
  const prebuiltDir = String(env.DSH_CUA_WINDOWS_PREBUILT_DIR || '').trim();
  if (prebuiltDir && stagePrebuiltCuaWindowsHelper(prebuiltDir, targetDir)) {
    console.log(`[setup:harness] staged prebuilt dsh-cua-windows.exe from ${prebuiltDir}`);
    return null;
  }
  if (!hasDotnet10Sdk(env)) {
    return '@deepseek-ai/dsh-cua-windows: 未找到 .NET 10 SDK 且未提供 DSH_CUA_WINDOWS_PREBUILT_DIR'
      + '（请安装 .NET 10 SDK 或指定与当前 pin 版本一致的预编译 win-x64 目录）';
  }
  const scriptName = arch === 'arm64' ? 'build:native:arm64' : 'build:native:x64';
  console.log(`[setup:harness] building @deepseek-ai/dsh-cua-windows (${scriptName})...`);
  const res = spawnSync(process.execPath, [pnpmBin, '--dir', cuaWinDir, 'run', scriptName], {
    cwd: vendorDir, env, stdio: 'inherit', shell: false,
  });
  if (res.error || res.status !== 0 || !fs.existsSync(exePath)) {
    return `@deepseek-ai/dsh-cua-windows: dotnet publish failed (${res.error ? res.error.message : `exit ${res.status}`})`;
  }
  return null;
}

/**
 * Ensure the three Windows CUA / AppCast native helpers exist in `vendorDir`.
 * Reuses valid prebuilt/cached outputs first; compiles C++ helpers via VS BuildTools
 * and `dsh-cua-windows` via `.NET 10 SDK` (or `DSH_CUA_WINDOWS_PREBUILT_DIR`).
 * Fails fast when `CI=true` or `WHALE_REQUIRE_NATIVE_HELPERS=1`; otherwise warns
 * clearly while `after-pack.js` remains strictly fail-closed for installer builds.
 * @param {string} vendorDir
 * @param {{ arch?: string, env?: NodeJS.ProcessEnv, pnpmBin?: string }} [options]
 */
async function ensureWindowsNativeHelpers(vendorDir, options = {}) {
  if (process.platform !== 'win32') return;
  const arch = options.arch || process.arch;
  const env = options.env || harnessEnv();
  const pnpmBin = options.pnpmBin || pnpm;
  const strict = env.WHALE_REQUIRE_NATIVE_HELPERS === '1' || env.CI === 'true';
  const missing = await ensureWindowsCppHelpers(vendorDir, arch, env);
  const dotnetErr = ensureWindowsCuaDotnetHelper(vendorDir, arch, env, pnpmBin);
  if (dotnetErr) missing.push(dotnetErr);
  if (missing.length > 0) {
    const detail = `Windows 原生辅助程序未就绪：\n- ${missing.join('\n- ')}`;
    if (strict) throw new Error(detail);
    console.warn(`[setup:harness] WARN: ${detail}\n打包 Windows 安装包时 after-pack 将强制校验并拦截缺失产物。`);
  }
}

async function main() {
  const pin = readPin(root);
  if (!fs.existsSync(path.join(vendor, 'package.json'))) {
    fs.mkdirSync(path.dirname(vendor), { recursive: true });
    runGit(['clone', '--depth', '1', '--branch', pin.ref, pin.repo, vendor], root);
    const head = spawnSync('git', ['rev-parse', 'HEAD'], {
      cwd: vendor,
      encoding: 'utf8',
      shell: false,
    }).stdout.trim();
    if (head !== pin.sha) {
      console.error(`setup:harness HEAD ${head} != pin.sha ${pin.sha}`);
      process.exit(1);
    }
  }

  assertHarnessCheckoutMatchesPin(root, vendor);
  const pnpmInfo = assertHarnessPnpmVersion({ vendorDir: vendor, pnpmBin: pnpm, env: harnessEnv() });
  console.log(`[setup:harness] pnpm=${pnpmInfo.actualVersion} (expected major=${pnpmInfo.expectedMajor})`);

  const scope = resolveHarnessBuildScope();
  const commitMode = process.env.DSH_CLIENT_COMMIT_HASH ? 'pinned-commit' : 'git-head';
  console.log(`[setup:harness] build:official scope=${scope} commit-mode=${commitMode}`);

  runNode([pnpm, 'install', '--frozen-lockfile', '--prefer-offline'], vendor);
  await ensureWindowsNativeHelpers(vendor, { env: harnessEnv(), pnpmBin: pnpm });
  runNode(harnessBuildCommandArgs(pnpm, scope), vendor);
  runNode(['scripts/prepare-preview-guest-preload.cjs'], root);

  // Root build:lib:client copies Ghostty wasm/font; still ensure lib/assets beside client.js.
  const { ensureGhosttyAssetsInHarness, harnessHasGhosttyAssets, missingGhosttyAssetPaths } = require(
    '../src/shared/ghostty-assets',
  );
  const ghostty = ensureGhosttyAssetsInHarness(vendor);
  if (!harnessHasGhosttyAssets(vendor)) {
    console.error(`setup:harness 缺少终端 Ghostty 资源：${missingGhosttyAssetPaths(vendor).join(', ')}`);
    console.error(ghostty.detail);
    process.exit(1);
  }
  console.log(`Ghostty assets: ${ghostty.detail}`);

  ensureVendoredPluginRuntimeDeps(root);

  console.log(`官方源码已就绪：${vendor}`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}

module.exports = {
  resolveHarnessBuildScope,
  harnessBuildCommandArgs,
  parseHarnessPackageManager,
  assertHarnessPnpmVersion,
  assertHarnessCheckoutMatchesPin,
  ensureVendoredPluginRuntimeDeps,
  hasDotnet10Sdk,
  stagePrebuiltCuaWindowsHelper,
  ensureWindowsNativeHelpers,
};
