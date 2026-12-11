'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { missingDeclaredEntries } = require('../src/main/plugin-runtime-files');
const { DESKTOP_PACKAGES, HOST_COMPILED_RUNTIME_MARKERS } = require('../src/shared/harness-desktop-forks');

/**
 * Every registered desktop fork package must ship resolvable in the packaged
 * runtime with its declared runtime entries on disk.
 * @param {string} harnessDest
 */
function assertDesktopForkRuntime(harnessDest) {
  const problems = [];
  for (const pkg of DESKTOP_PACKAGES) {
    const dir = path.join(harnessDest, 'node_modules', ...pkg.name.split('/'));
    const manifestFile = path.join(dir, 'package.json');
    if (!fs.existsSync(manifestFile)) {
      problems.push(pkg.name);
      continue;
    }
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    } catch {
      problems.push(`${pkg.name}/package.json`);
      continue;
    }
    for (const rel of missingDeclaredEntries(dir, manifest)) {
      problems.push(`${pkg.name}/${rel}`);
    }
  }
  if (problems.length > 0) {
    throw new Error(`安装包缺少桌面组件包运行时：${problems.join(', ')}`);
  }
}

/** @param {string} libDir */
function collectPackageCompiledJs(libDir) {
  /** @type {string[]} */
  const chunks = [];
  /** @param {string} dir */
  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name !== 'types') walk(path.join(dir, entry.name));
      } else if (entry.isFile() && /\.(?:js|mjs|cjs)$/i.test(entry.name)) {
        chunks.push(fs.readFileSync(path.join(dir, entry.name), 'utf8'));
      }
    }
  };
  walk(libDir);
  return chunks.join('\n');
}

/**
 * Verify compiled host package JS bundles (`lib/` JS files, excluding `lib/types/`)
 * contain all required B1-2/B1-4 runtime symbols and exclude removed legacy markers.
 * @param {string} harnessDest
 */
function assertHostCompiledMarkers(harnessDest) {
  const problems = [];
  for (const entry of HOST_COMPILED_RUNTIME_MARKERS) {
    const libDir = path.join(harnessDest, 'node_modules', ...entry.pkg.split('/'), 'lib');
    if (!fs.existsSync(path.join(libDir, 'index.js'))) {
      problems.push(`${entry.pkg}/lib/index.js 缺失`);
      continue;
    }
    const text = collectPackageCompiledJs(libDir);
    for (const token of entry.includes || []) {
      if (!text.includes(token)) problems.push(`${entry.pkg} 缺少编译产物标记 ${JSON.stringify(token)}`);
    }
    for (const token of entry.excludes || []) {
      if (text.includes(token)) problems.push(`${entry.pkg} 仍含禁用编译产物标记 ${JSON.stringify(token)}`);
    }
  }
  if (problems.length > 0) {
    throw new Error(`安装包 Harness host 编译产物过期或不完整（请重跑 npm run setup:harness）：${problems.join('; ')}`);
  }
}

/** @param {string} resources @param {string} name */
function assertVendoredDirHasNoTests(resources, name) {
  const root = path.join(resources, 'vendor', name);
  if (!fs.existsSync(root)) return;
  /** @type {string[]} */
  const leaked = [];
  /** @param {string} dir */
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && /\.test\.[^./\\]+$/i.test(entry.name)) {
        leaked.push(path.relative(root, full));
      }
    }
  };
  walk(root);
  if (leaked.length > 0) {
    throw new Error(`安装包 vendor/${name} 包含测试文件：${leaked.join(', ')}`);
  }
}

module.exports = {
  assertDesktopForkRuntime,
  assertHostCompiledMarkers,
  assertVendoredDirHasNoTests,
};
