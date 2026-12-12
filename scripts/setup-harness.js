const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { readPin } = require('../src/shared/harness-upstream');
const { assertDesktopForks } = require('../src/shared/harness-desktop-forks');

const root = path.join(__dirname, '..');
const vendor = path.join(root, 'vendor', 'deepseek-harness');
const pnpm = path.join(root, 'node_modules', 'pnpm', 'bin', 'pnpm.mjs');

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

function main() {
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
  main();
}

module.exports = {
  resolveHarnessBuildScope,
  harnessBuildCommandArgs,
  parseHarnessPackageManager,
  assertHarnessPnpmVersion,
  assertHarnessCheckoutMatchesPin,
  ensureVendoredPluginRuntimeDeps,
};
