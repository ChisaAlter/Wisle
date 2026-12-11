#!/usr/bin/env node
// Runs all bundled first-party plugin test suites:
// 1. All pure-Node plugin suites via `scripts/run-tests.mjs` `runSuite` (preserving
//    isolated TMPDIR residue checks).
// 2. Build-backed TypeScript plugin suites (e.g. `vendor/dsh-usage-panel`),
//    resolving `esbuild` from root devDependencies and cleaning generated output.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fsSafe from '../src/shared/fs-safe.js';
import { runSuite } from './run-tests.mjs';
import {
  BUILD_BACKED_PLUGIN_SUITES,
  getAllPureNodePluginGlobs,
} from './lib/plugin-test-manifest.mjs';

const { safeRemoveSync } = fsSafe;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** @param {string} relPath */
function hookImportUrl(relPath) {
  return pathToFileURL(path.join(repoRoot, relPath)).href;
}

/** @returns {NodeJS.ProcessEnv} */
function pureNodePluginEnv() {
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  const cliRoot = path.join(repoRoot, 'vendor', 'deepseek-harness', 'apps', 'cli');
  if (!process.env.DSH_CLIENT_HOST_ROOT && fs.existsSync(path.join(cliRoot, 'package.json'))) {
    env.DSH_CLIENT_HOST_ROOT = cliRoot;
  }
  return env;
}

/**
 * @param {import('./lib/plugin-test-manifest.mjs').BuildBackedPluginSuite} suite
 * @returns {number}
 */
function runBuildBackedSuite(suite) {
  const runnerAbs = path.join(repoRoot, suite.runner);
  const args = [];
  if (suite.useEsbuildHook) {
    args.push('--import', hookImportUrl('scripts/plugin-build-esbuild.mjs'));
  }
  args.push(runnerAbs);

  try {
    const res = spawnSync(process.execPath, args, {
      cwd: repoRoot,
      stdio: 'inherit',
      shell: false,
    });
    if (res.error) throw res.error;
    if (res.signal) {
      console.error(`\n插件测试套件 ${suite.dir} 被信号中断：${res.signal}`);
      return 1;
    }
    return res.status ?? 1;
  } finally {
    for (const cleanupRel of suite.cleanupDirs) {
      safeRemoveSync(path.join(repoRoot, cleanupRel));
    }
  }
}

async function main() {
  const globs = getAllPureNodePluginGlobs();
  const nodeArgs = ['--import', hookImportUrl('scripts/lib/harness-peer-hook.mjs')];
  const { code, signal, residue, interrupted, leftover, ownedPath } = await runSuite(globs, {
    nodeArgs,
    env: pureNodePluginEnv(),
  });

  if (leftover) {
    console.error(`\n测试运行的专属临时目录未能回收：${ownedPath}`);
  }
  const exitSignal = interrupted ?? signal;
  if (exitSignal) {
    try {
      process.kill(process.pid, exitSignal);
      return;
    } catch { /* 落到退出码分支 */ }
  }

  let exitCode = code ?? 1;
  if (exitCode === 0 && (residue.length > 0 || leftover)) {
    exitCode = 1;
  }

  for (const suite of BUILD_BACKED_PLUGIN_SUITES) {
    const suiteCode = runBuildBackedSuite(suite);
    if (exitCode === 0 && suiteCode !== 0) {
      exitCode = suiteCode;
    }
  }

  process.exitCode = exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 1;
  });
}
