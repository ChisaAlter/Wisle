#!/usr/bin/env node
/**
 * `npm run setup`: one command to a working local development environment.
 *
 * Reuses the existing entry points in order: engines check → npm ci →
 * setup:harness → prepare-whale-ui → prepare-dshd-remote.
 * Ready steps skip fast, so the command is safe to re-run.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { assertNodeVersion } from './lib/node-version.mjs';
import { harnessInstallReason, officialBuildReason, pnpmInstallEnv } from './prestart-ensure.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { harnessHasGhosttyAssets } = require('../src/shared/ghostty-assets.js');
const { missingPluginRuntimeClosure } = require('./after-pack.js');
const { ensureSourceRuntimeIntegrity } = require('./lib/windows-integrity.cjs');

const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const harness = path.join(root, 'vendor', 'deepseek-harness');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const childEnv = pnpmInstallEnv();

function run(command, args, { shell = false, env = childEnv } = {}) {
  console.log(`> ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, {
    cwd: root, env, stdio: 'inherit', shell, windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}

/** npm records the tree it wrote in node_modules/.package-lock.json. */
function rootDepsCurrent() {
  const hiddenPath = path.join(root, 'node_modules', '.package-lock.json');
  if (!fs.existsSync(hiddenPath)) return false;
  const wanted = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8')).packages ?? {};
  let installed;
  try {
    installed = JSON.parse(fs.readFileSync(hiddenPath, 'utf8')).packages ?? {};
  } catch {
    return false;
  }
  for (const [key, meta] of Object.entries(wanted)) {
    if (key === '' || meta.link === true) continue;
    const have = installed[key];
    if (have === undefined) {
      // Platform-skipped optional entries are absent from the hidden lock.
      if (meta.optional === true || meta.devOptional === true) continue;
      return false;
    }
    if (have.version !== meta.version) return false;
  }
  return true;
}

function electronDistBinary() {
  const dist = path.join(root, 'node_modules', 'electron', 'dist');
  if (process.platform === 'win32') return path.join(dist, 'electron.exe');
  if (process.platform === 'darwin') {
    return path.join(dist, 'Electron.app', 'Contents', 'MacOS', 'Electron');
  }
  return path.join(dist, 'electron');
}

/**
 * @param {{
 *   rootDir?: string,
 *   harnessDir?: string,
 *   harnessInstallReasonFn?: typeof harnessInstallReason,
 *   officialBuildReasonFn?: typeof officialBuildReason,
 *   missingPluginRuntimeClosureFn?: (dir: string) => string[],
 *   harnessHasGhosttyAssetsFn?: (dir: string) => boolean,
 * }} [options]
 * @returns {Promise<boolean>}
 */
export async function harnessReady({
  rootDir = root,
  harnessDir = path.join(rootDir, 'vendor', 'deepseek-harness'),
  harnessInstallReasonFn = harnessInstallReason,
  officialBuildReasonFn = officialBuildReason,
  missingPluginRuntimeClosureFn = missingPluginRuntimeClosure,
  harnessHasGhosttyAssetsFn = harnessHasGhosttyAssets,
} = {}) {
  if (harnessInstallReasonFn(harnessDir)) return false;
  if (await officialBuildReasonFn(harnessDir, rootDir)) return false;
  if (!fs.existsSync(path.join(rootDir, 'src', 'main', 'preview-guest-preload.bundle.js'))) return false;
  if (missingPluginRuntimeClosureFn(path.join(rootDir, 'vendor', 'dsh-usage-panel')).length > 0) return false;
  if (missingPluginRuntimeClosureFn(path.join(rootDir, 'vendor', 'dsh-im')).length > 0) return false;
  if (missingPluginRuntimeClosureFn(path.join(rootDir, 'vendor', 'dsh-remote')).length > 0) return false;
  return harnessHasGhosttyAssetsFn(harnessDir);
}

async function main() {
  assertNodeVersion(process.versions.node, manifest.engines?.node);
  console.log(`[setup] Node v${process.versions.node} 满足 engines ${manifest.engines.node}`);

  if (rootDepsCurrent()) {
    console.log('[setup] 根目录 node_modules 与 package-lock.json 一致，跳过 npm ci');
  } else {
    run(npm, ['ci'], { shell: process.platform === 'win32' });
  }
  if (!fs.existsSync(electronDistBinary())) {
    run(process.execPath, [path.join('node_modules', 'electron', 'install.js')]);
  }
  ensureSourceRuntimeIntegrity(root);

  if (await harnessReady({ rootDir: root, harnessDir: harness })) {
    console.log('[setup] Harness 依赖与官方客户端构建已就绪，跳过 setup:harness');
  } else {
    run(process.execPath, [path.join('scripts', 'setup-harness.js')]);
  }

  // prepare-whale-ui installs the whale-ui dependencies and self-skips a fresh
  // build; typecheck:whale-ui only needs the dependency half.
  run(process.execPath, [path.join('scripts', 'prepare-whale-ui.mjs')]);
  run(process.execPath, [path.join('scripts', 'prepare-launcher-ui.mjs')]);

  // The vendored daemon dist feeds the dshd-remote behavior tests (strict
  // WHALE_REQUIRE_TEST_PREREQS mode included); the script self-skips once the
  // vendored workspace deps and packages/*/dist are fresh.
  run(process.execPath, [path.join('scripts', 'prepare-dshd-remote.mjs')]);

  // Configure repository-local `.githooks` using the caller's real env (not
  // pnpmInstallEnv's forced CI=true) so local setup enables pre-commit checks
  // while real CI runners still skip silently.
  run(process.execPath, [path.join('scripts', 'install-hooks.mjs')], { env: process.env });

  console.log('[setup] 开发环境就绪');
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  await main();
}
