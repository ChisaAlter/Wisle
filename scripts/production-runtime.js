'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { DESKTOP_PACKAGES } = require('../src/shared/harness-desktop-forks');
const { RUNTIME_LINKS } = require('../src/shared/runtime-links');
const { missingDeclaredEntries } = require('../src/main/plugin-runtime-files');
const { requiredEngineVersion, officeEngineTargetSlug } = require('../src/main/office-runtime');
const { assertExecutableIntegrity, formatWindowsProcessFailure } = require('./lib/windows-integrity.cjs');

/** Follow installed production edges, including present optional and peer dependencies. */
function productionClosure(roots, resolvePackage, dependencyEntries) {
  const packages = new Map();
  function visit(dir) {
    dir = fs.realpathSync(dir);
    if (packages.has(dir)) return;
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    packages.set(dir, { name: manifest.name, source: dir, manifest });
    for (const [name, kind] of dependencyEntries(manifest)) {
      const dependency = resolvePackage(dir, name);
      if (dependency) visit(dependency);
      else if (kind === 'required') throw new Error(`Missing runtime dependency: ${manifest.name} -> ${name}`);
    }
  }
  for (const root of roots) visit(root);
  return packages;
}

/** Match the official CLI and desktop-host production closures, plus our explicitly mounted desktop packages. */
function selectHarnessRuntimeSources(harnessRoot, resolvePackage, dependencyEntries) {
  harnessRoot = fs.realpathSync(harnessRoot);
  const roots = [
    path.join(harnessRoot, 'apps', 'cli'),
    path.join(harnessRoot, 'apps', 'desktop-host'),
    ...DESKTOP_PACKAGES.map(pkg => path.join(harnessRoot, pkg.dir)),
  ];
  const closure = productionClosure(roots, (from, name) => resolvePackage(from, name, harnessRoot), dependencyEntries);
  return [...closure.values()].filter(pkg => {
    const relative = path.relative(harnessRoot, pkg.source).split(path.sep);
    return ['apps', 'packages', 'vendor', 'native'].includes(relative[0]) && !relative.includes('node_modules');
  });
}

/** Prune only package slots in the staged tree; package subpaths (e.g. zod/v4) are assets. */
function prunePluginDevDependencies(root, resolvePackage, dependencyEntries, target = {}) {
  root = fs.realpathSync(root);
  const closure = productionClosure([root], (from, name) => resolvePackage(from, name, root), dependencyEntries);
  let removed = 0;
  function prune(nodeModules) {
    if (!fs.existsSync(nodeModules)) return;
    const relative = path.relative(root, fs.realpathSync(nodeModules));
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`Plugin dependency tree escapes staging: ${nodeModules}`);
    for (const entry of fs.readdirSync(nodeModules, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const location = path.join(nodeModules, entry.name);
      if (entry.name.startsWith('@')) {
        for (const child of fs.readdirSync(location)) prunePackage(path.join(location, child));
      } else if (!entry.name.startsWith('.')) prunePackage(location);
    }
  }
  function prunePackage(dir) {
    if (!fs.existsSync(path.join(dir, 'package.json'))) return;
    const real = fs.realpathSync(dir);
    const relative = path.relative(root, real);
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`Plugin package escapes staging: ${dir}`);
    if (!closure.has(real)) {
      fs.rmSync(dir, { recursive: true, force: true });
      removed += 1;
    } else prune(path.join(dir, 'node_modules'));
  }
  prune(path.join(root, 'node_modules'));
  // Prune diagnostic/build files from retained packages without assuming arbitrary assets are unused.
  for (const pkg of closure.values()) pruneRuntimeFiles(pkg.source, target, false);
  return removed;
}

/** Apply package-specific omissions only to a staged copy, including nested packages when requested. */
function pruneRuntimeFiles(root, target = {}, includeDependencies = true) {
  let removed = 0;
  function walk(dir, packageRoot, packageName) {
    const manifestFile = path.join(dir, 'package.json');
    if (fs.existsSync(manifestFile)) {
      const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
      if (manifest.name) {
        packageRoot = dir; packageName = manifest.name;
        if (runtimeFileExclusion(packageName, '', target.platform, target.arch)) {
          fs.rmSync(dir, { recursive: true, force: true });
          removed += 1;
          return;
        }
      }
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!includeDependencies && entry.name === 'node_modules') continue;
      const file = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Runtime pruning requires a staged physical tree: ${file}`);
      if (runtimeFileExclusion(packageName, path.relative(packageRoot, file), target.platform, target.arch)) {
        fs.rmSync(file, { recursive: true, force: true });
        removed += 1;
      } else if (entry.isDirectory()) walk(file, packageRoot, packageName);
    }
  }
  walk(root, root, '');
  return removed;
}

const PACKAGE_EXCLUDED_DIRS = new Map([
  ['@mixmark-io/domino', ['test', '.yarn']],
  ['zod', ['src']],
  // The web frontend serves dist/. TypeScript also emits browser tests into lib/types.
  ['@deepseek-ai/dsh-web-frontend', ['public', 'lib/types']],
  ['@xmanrui/dsh-im', ['assets', 'src', 'plugin-src', 'scripts', 'test', 'tests', '__tests__', '.tmp']],
  ['dsh-usage-panel', ['src', 'tests', 'tests-dist', '__tests__', 'docs', 'assets', 'scripts', '.tmp']],
  ['dsh-remote', ['plugin-src', 'tests']],
  ['ssh2', ['test']],
]);

/**
 * @param {string} packageName
 * @param {string[]} parts Path segments relative to this package's root.
 */
function isExcludedPackageDirectory(packageName, parts) {
  const dirs = PACKAGE_EXCLUDED_DIRS.get(packageName);
  if (!dirs) return false;
  const relative = parts.join('/');
  return dirs.some(dir => relative === dir || relative.startsWith(`${dir}/`));
}

/** Official desktop omissions: build metadata and explicitly identified non-target native files. */
function runtimeFileExclusion(packageName, relative, platform = process.platform, arch = process.arch) {
  const parts = relative.split(/[\\/]/);
  const file = parts.at(-1);
  if (parts.some(part => ['.bin', '.build', '.pnpm', '.modules.yaml', '.pnpm-workspace-state-v1.json'].includes(part))) return true;
  if (/\.(?:[cm]?[jt]s|css)\.map$/.test(file) || /\.d\.[cm]?ts$/.test(file) || /\.tsbuildinfo$/.test(file)) return true;
  if (isExcludedPackageDirectory(packageName, parts)) return true;
  if (packageName === 'node-pty' && parts[0] === 'prebuilds') {
    return parts.length > 1 && (parts[1] !== `${platform}-${arch}` || file.endsWith('.pdb'));
  }
  // ConPTY's active DLL/exe live next to conpty.node in prebuilds, not in this build-input copy.
  if (packageName === 'node-pty' && parts[0] === 'third_party' && /\.(?:exe|dll)$/i.test(file)) return true;
  if (packageName === '@mixmark-io/domino' && file === 'yarn.lock') return true;
  if (packageName === '@xmanrui/dsh-im' && parts.length === 1 && (/\.test\.mjs$/.test(file) || file === '.tmp-lock-validation.log')) return true;
  if (packageName === 'dsh-remote' && /\.test\.[cm]?[jt]sx?$/.test(file)) return true;
  const reflink = /^@reflink\/reflink-(.+)$/.exec(packageName || '');
  if (reflink && ['win32', 'darwin'].includes(platform)) {
    const current = `${platform}-${arch}${platform === 'win32' ? '-msvc' : ''}`;
    if (reflink[1] !== current) return true;
  }
  if (packageName === '@deepseek-ai/libreoffice-kit-wasm' && platform === 'win32' && arch === 'x64') return true;
  if (packageName === '@koromix/koffi-win32-x64' && relative.replaceAll('\\', '/') === 'win32_x64/koffi.lib') return true;
  return false;
}

/** A README can be the package's only copy of its license (data-uri-to-buffer is one). */
function isLicenseDocumentation(file) {
  const base = path.basename(file);
  if (/^(license|licence|notice|third[_-]party[_-]notices)(\.|$)/i.test(base)) return true;
  return /^readme(?:\.|$)/i.test(base) && /Copyright\s*(?:\(c\)|©)?\s*\d{4}|Permission is hereby granted|Redistribution and use in source and binary forms|Licensed under the Apache License/i.test(fs.readFileSync(file, 'utf8'));
}

/** Tests and bytecode are not needed by the locked Office APIs; public testing modules remain. */
function pruneOfficeRuntime(payload, target = {}) {
  const manifestFile = path.join(payload, 'runtime.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const python = path.join(payload, 'dependencies', 'python');
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Office pruning requires a staged physical tree: ${file}`);
      if (entry.isDirectory()) {
        if (['test', 'tests', 'benchmarks'].includes(entry.name)) fs.rmSync(file, { recursive: true, force: true });
        else {
          walk(file);
          if (entry.name === '__pycache__' && fs.readdirSync(file).length === 0) fs.rmdirSync(file);
        }
      } else if (entry.name.endsWith('.pyc')) {
        const source = entry.name.replace(/(?:\.cpython-\d+(?:\.opt-\d+)?)?\.pyc$/, '.py');
        const sourceDir = path.basename(dir) === '__pycache__' ? path.dirname(dir) : dir;
        if (fs.existsSync(path.join(sourceDir, source))) fs.unlinkSync(file);
      }
    }
  }
  walk(python);
  pruneRuntimeFiles(path.join(payload, 'dependencies', 'pnpm'), target);
  manifest.payloadDigest = officePayloadDigest(payload, manifest);
  fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest.payloadDigest;
}

/** Bind the installed identity to actual staged bytes, not the original untrimmed input digest. */
function officePayloadDigest(payload, manifest) {
  const { payloadDigest, ...identity } = manifest;
  const hash = crypto.createHash('sha256');
  hash.update(JSON.stringify(identity));
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      const file = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Office identity requires a staged physical tree: ${file}`);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && path.relative(payload, file) !== 'runtime.json') {
        hash.update(`${path.relative(payload, file).replaceAll('\\', '/')}\0${fs.statSync(file).size}\0`);
        const descriptor = fs.openSync(file, 'r');
        try {
          let length;
          while ((length = fs.readSync(descriptor, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, length));
        } finally { fs.closeSync(descriptor); }
        hash.update('\0');
      }
    }
  }
  walk(payload);
  return hash.digest('hex');
}

/**
 * @param {string} harnessDest
 * @param {string} kitDir
 * @param {string} nm
 * @param {boolean} forbidWasm
 * @param {(from: string, name: string, root: string) => string | null} resolvePackageFrom
 */
function assertNoWasmAndValidLinks(harnessDest, kitDir, nm, forbidWasm, resolvePackageFrom) {
  const linksFile = path.join(harnessDest, RUNTIME_LINKS);
  if (fs.existsSync(linksFile)) {
    const manifest = JSON.parse(fs.readFileSync(linksFile, 'utf8'));
    for (const entry of (Array.isArray(manifest?.links) ? manifest.links : [])) {
      if (forbidWasm && typeof entry.path === 'string' && entry.path.endsWith('/@deepseek-ai/libreoffice-kit-wasm')) {
        throw new Error(`RUNTIME_LINKS 包含已排除的 libreoffice-kit-wasm 链接：${entry.path}`);
      }
      if (typeof entry.target === 'string' && !fs.existsSync(path.join(harnessDest, entry.target))) {
        throw new Error(`RUNTIME_LINKS 存在悬空目标：${entry.target}`);
      }
    }
  }
  if (!forbidWasm) return;
  const resolvedWasm = resolvePackageFrom(kitDir, '@deepseek-ai/libreoffice-kit-wasm', harnessDest);
  if (resolvedWasm) throw new Error(`安装包仍可解析到已排除的 libreoffice-kit-wasm：${resolvedWasm}`);
  const directWasm = path.join(nm, 'libreoffice-kit-wasm');
  if (fs.existsSync(directWasm)) throw new Error(`安装包残留已排除的 libreoffice-kit-wasm：${directWasm}`);
  const instancesDir = path.join(harnessDest, 'node_modules', '.dsh-instances');
  if (!fs.existsSync(instancesDir)) return;
  for (const dirEntry of fs.readdirSync(instancesDir, { withFileTypes: true })) {
    if (!dirEntry.isDirectory()) continue;
    const manifestPath = path.join(instancesDir, dirEntry.name, 'package.json');
    if (!fs.existsSync(manifestPath)) continue;
    if (JSON.parse(fs.readFileSync(manifestPath, 'utf8'))?.name === '@deepseek-ai/libreoffice-kit-wasm') {
      throw new Error(`安装包 .dsh-instances 残留已排除的 libreoffice-kit-wasm：${manifestPath}`);
    }
  }
}

/**
 * @param {string} engineDir
 * @param {string} expectedVersion
 * @param {string} targetSlug
 */
function assertEngineManifestAndFiles(engineDir, expectedVersion, targetSlug) {
  const engineManifest = JSON.parse(fs.readFileSync(path.join(engineDir, 'package.json'), 'utf8'));
  const prebuilds = JSON.parse(fs.readFileSync(path.join(engineDir, 'prebuilds.json'), 'utf8'));
  if (engineManifest.version !== expectedVersion || prebuilds.version !== expectedVersion || prebuilds.status !== 'built'
    || prebuilds.platform !== targetSlug || prebuilds.engine?.kind !== 'native'
    || typeof prebuilds.engine.executable !== 'string' || typeof prebuilds.engine.programDirectory !== 'string') {
    throw new Error(`Office 引擎与 kit 不一致：expected@${expectedVersion} engine@${engineManifest.version} prebuilds=${prebuilds.platform}/${prebuilds.status}`);
  }
  for (const relative of [prebuilds.engine.executable, prebuilds.engine.programDirectory]) {
    const file = path.join(engineDir, relative);
    if (!fs.existsSync(file)) throw new Error(`Office 引擎资源缺失：${file}`);
  }
}

/**
 * @param {string} harnessDest
 * @param {string} nm
 * @param {string} kitDir
 * @param {string} engineDir
 * @param {string} enginePkgName
 * @param {{ countResolvers: (root: string, pkgName: string, targetDir: string) => number; longPath: (p: string) => string }} helpers
 */
function pruneStaleOfficeSiblings(harnessDest, nm, kitDir, engineDir, enginePkgName, helpers) {
  if (fs.existsSync(path.join(harnessDest, RUNTIME_LINKS))) return;
  // Node resolves imports from real directories. The stage can be reached via
  // an alias such as /var on macOS, so compare identities before any removal.
  const active = new Set([fs.realpathSync(kitDir), fs.realpathSync(engineDir)]);
  for (const sibling of ['libreoffice-kit', enginePkgName]) {
    const stale = path.join(nm, sibling);
    const manifestFile = path.join(stale, 'package.json');
    if (!fs.existsSync(manifestFile) || active.has(fs.realpathSync(stale))) continue;
    const staleVersion = JSON.parse(fs.readFileSync(manifestFile, 'utf8')).version;
    if (helpers.countResolvers(harnessDest, `@deepseek-ai/${sibling}`, stale) > 0) continue;
    console.log(`Office 孤儿副本清理: @deepseek-ai/${sibling}@${staleVersion}（零解析者，实际解析到 ${sibling === enginePkgName ? engineDir : kitDir}）`);
    fs.rmSync(helpers.longPath(stale), { recursive: true, force: true });
  }
}

/**
 * @param {string} harnessDest
 * @param {{ platform?: string; arch?: string }} target
 * @param {{ forbidWasm?: boolean }} options
 * @param {{ resolvePackageFrom: (from: string, name: string, root: string) => string | null; countResolvers: (root: string, pkgName: string, targetDir: string) => number; longPath: (p: string) => string }} helpers
 */
function verifyLibreOfficeKitClosure(harnessDest, target, options, helpers) {
  const platform = target.platform || process.platform;
  const arch = target.arch || process.arch;
  const targetSlug = officeEngineTargetSlug(platform, arch) || `${platform}-${arch}`;
  const forbidWasm = options.forbidWasm ?? (platform === 'win32' && arch === 'x64');
  const nm = path.join(harnessDest, 'node_modules', '@deepseek-ai');
  const providerDir = path.join(nm, 'dsh-office-kit');
  const kitDir = helpers.resolvePackageFrom(providerDir, '@deepseek-ai/libreoffice-kit', harnessDest);
  const enginePkgName = `libreoffice-kit-${targetSlug}`;
  const engineDir = kitDir ? helpers.resolvePackageFrom(kitDir, `@deepseek-ai/${enginePkgName}`, harnessDest) : null;
  if (!kitDir || !engineDir) {
    throw new Error(`安装包的 LibreOffice Kit 闭包不完整：dsh-office-kit 无法解析 kit/engine（kit=${kitDir || 'unresolved'} engine=${engineDir || 'unresolved'}）`);
  }
  const missingClosure = [
    path.join(providerDir, 'package.json'), path.join(nm, 'dsh-tool-document', 'package.json'),
    path.join(nm, 'dsh-skill-office', 'package.json'), path.join(nm, 'dsh-tool-workspace-dependencies', 'package.json'),
    path.join(kitDir, 'lib', 'cli.js'), path.join(engineDir, 'prebuilds.json'),
  ].filter(file => !fs.existsSync(file));
  if (missingClosure.length > 0) throw new Error(`安装包的 LibreOffice Kit 闭包不完整：${missingClosure.join(', ')}`);
  const kit = JSON.parse(fs.readFileSync(path.join(kitDir, 'package.json'), 'utf8'));
  const engineVersion = requiredEngineVersion(kit, `@deepseek-ai/${enginePkgName}`);
  pruneStaleOfficeSiblings(harnessDest, nm, kitDir, engineDir, enginePkgName, helpers);
  assertEngineManifestAndFiles(engineDir, engineVersion, targetSlug);
  assertNoWasmAndValidLinks(harnessDest, kitDir, nm, forbidWasm, helpers.resolvePackageFrom);
  return { kitVersion: kit.version, engineDir };
}

/**
 * Copy official Node launcher wrappers (`node` and `node.cmd`) into packaged `resources/runtime/bin`.
 * @param {string} projectDir
 * @param {string} resources
 * @param {{ platform?: string }} [target]
 * @returns {string}
 */
function copyNodeBinScripts(projectDir, resources, target = {}) {
  const srcDir = path.join(projectDir, 'vendor', 'deepseek-harness', 'apps', 'desktop', 'scripts', 'node-bin');
  const destDir = path.join(resources, 'runtime', 'bin');
  fs.mkdirSync(destDir, { recursive: true });
  for (const name of ['node', 'node.cmd']) {
    const src = path.join(srcDir, name);
    if (!fs.existsSync(src)) throw new Error(`安装包缺少官方 Node 包装脚本：${src}`);
    fs.copyFileSync(src, path.join(destDir, name));
  }
  const platform = target?.platform || process.platform;
  if (platform !== 'win32') fs.chmodSync(path.join(destDir, 'node'), 0o755);
  return destDir;
}

/**
 * Locate the target platform's Electron main binary inside `context.appOutDir`.
 * @param {{ appOutDir: string, electronPlatformName?: string, packager?: { appInfo?: { productFilename?: string, sanitizedProductName?: string }, config?: { executableName?: string } } }} context
 * @param {{ platform?: string }} [target]
 * @returns {string}
 */
function resolvePackagedElectronExe(context, target = {}) {
  const platform = target?.platform || context?.electronPlatformName || process.platform;
  const appInfo = context?.packager?.appInfo;
  const product = appInfo?.productFilename || 'Wisle';
  if (platform === 'win32') return path.join(context.appOutDir, `${product}.exe`);
  if (platform === 'darwin') return path.join(context.appOutDir, `${product}.app`, 'Contents', 'MacOS', product);
  const candidates = [
    context?.packager?.config?.executableName,
    appInfo?.sanitizedProductName,
    product.toLowerCase(),
    product,
  ].filter(Boolean);
  for (const name of candidates) {
    const candidate = path.join(context.appOutDir, String(name));
    if (fs.existsSync(candidate)) return candidate;
  }
  return path.join(context.appOutDir, product.toLowerCase());
}

/**
 * Wrap `spawnSync` so Electron binaries execute as Node with `--expose-internals` and piped stdio.
 * @param {typeof spawnSync} [baseSpawn]
 * @param {string[]} [execPrefixArgs]
 * @returns {typeof spawnSync}
 */
function createElectronAsNodeSpawnSync(baseSpawn = spawnSync, execPrefixArgs = ['--expose-internals']) {
  return /** @type {typeof spawnSync} */ ((command, args = [], spawnOptions = {}) => {
    const prefix = Array.isArray(execPrefixArgs) ? execPrefixArgs : [];
    const childArgs = Array.isArray(args) ? [...prefix, ...args] : [...prefix];
    const opts = /** @type {Record<string, any>} */ (spawnOptions || {});
    const env = { ...(opts.env || process.env), ELECTRON_RUN_AS_NODE: '1' };
    return baseSpawn(command, childArgs, { ...opts, env, stdio: 'pipe', windowsHide: true });
  });
}

/**
 * Walk node_modules up to `stopDir` matching Node's realpath package resolution.
 * @param {string} fromDir
 * @param {string} packageName
 * @param {string} stopDir
 * @returns {string | null}
 */
function resolvePackageInTree(fromDir, packageName, stopDir) {
  let current = fs.realpathSync(fromDir);
  const stop = fs.realpathSync(stopDir);
  const segments = String(packageName).split('/');
  while (true) {
    const candidate = path.join(current, 'node_modules', ...segments);
    if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
    if (current === stop) return null;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * Read and verify a staged package manifest and all declared entry files.
 * @param {string} pkgDir
 * @param {string} label
 * @returns {Record<string, any>}
 */
function readVerifiedPackageManifest(pkgDir, label) {
  const manifestFile = path.join(pkgDir, 'package.json');
  if (!fs.existsSync(manifestFile)) throw new Error(`安装包缺少 ${label} manifest：${manifestFile}`);
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const missing = missingDeclaredEntries(pkgDir, manifest);
  if (missing.length > 0) throw new Error(`安装包缺少 ${label} 声明入口：${missing.join(', ')}`);
  return manifest;
}

/**
 * Verify `apps/desktop-host`, `@deepseek-ai/dsh-desktop-host`, and `@deepseek-ai/dsh-host-authentication-desktop` before tar archiving.
 * @param {string} harnessDest
 * @param {{ npm?: string } | null} [pin]
 * @param {(fromDir: string, packageName: string, stopDir: string) => string | null} [resolvePackage]
 */
function assertPackagedDesktopHost(harnessDest, pin = null, resolvePackage = resolvePackageInTree) {
  const hostSourceDir = path.join(harnessDest, 'apps', 'desktop-host');
  readVerifiedPackageManifest(hostSourceDir, 'apps/desktop-host');
  for (const rel of ['lib/index.js', 'lib/cli.js']) {
    if (!fs.existsSync(path.join(hostSourceDir, rel))) {
      throw new Error(`安装包缺少 apps/desktop-host/${rel}`);
    }
  }
  const hostPkgDir = resolvePackage(harnessDest, '@deepseek-ai/dsh-desktop-host', harnessDest);
  if (!hostPkgDir) throw new Error('安装包无法从 harnessDest 解析 @deepseek-ai/dsh-desktop-host');
  const hostManifest = readVerifiedPackageManifest(hostPkgDir, '@deepseek-ai/dsh-desktop-host');
  if (!fs.existsSync(path.join(hostPkgDir, 'lib', 'cli.js'))) {
    throw new Error('安装包缺少 @deepseek-ai/dsh-desktop-host/lib/cli.js');
  }
  if (pin?.npm && hostManifest.version !== pin.npm) {
    throw new Error(`@deepseek-ai/dsh-desktop-host 版本 ${hostManifest.version} 与 pin.npm ${pin.npm} 不一致`);
  }
  for (const depName of Object.keys(hostManifest.dependencies || {})) {
    if (!resolvePackage(hostPkgDir, depName, harnessDest)) {
      throw new Error(`@deepseek-ai/dsh-desktop-host 缺少生产依赖：${depName}`);
    }
  }
  const authDir = resolvePackage(hostPkgDir, '@deepseek-ai/dsh-host-authentication-desktop', harnessDest);
  if (!authDir) throw new Error('安装包无法解析 @deepseek-ai/dsh-host-authentication-desktop');
  const authManifest = readVerifiedPackageManifest(authDir, '@deepseek-ai/dsh-host-authentication-desktop');
  if (pin?.npm && authManifest.version !== pin.npm) {
    throw new Error(`@deepseek-ai/dsh-host-authentication-desktop 版本 ${authManifest.version} 与 pin.npm ${pin.npm} 不一致`);
  }
}

const DESKTOP_HOST_LOAD_PROBE = `
  const path = require('node:path');
  const { createRequire } = require('node:module');
  const { pathToFileURL } = require('node:url');
  const harnessRoot = process.argv[1];
  if (!process.versions.electron) throw new Error('expected ELECTRON_RUN_AS_NODE=1 on Electron binary');
  const hostReq = createRequire(path.join(harnessRoot, 'apps', 'desktop-host', 'package.json'));
  const bootPkg = hostReq.resolve('@deepseek-ai/dsh-app-boot/package.json');
  const { requireBuiltin } = createRequire(bootPkg)('node-addon-require-builtin');
  if (!requireBuiltin('internal/modules/esm/loader') || !requireBuiltin('internal/bootstrap/realm')) {
    throw new Error('requireBuiltin failed under --expose-internals');
  }
  (async () => {
    await import(pathToFileURL(path.join(harnessRoot, 'apps', 'desktop-host', 'lib', 'index.js')).href);
    const cliMod = await import(pathToFileURL(path.join(harnessRoot, 'apps', 'desktop-host', 'lib', 'cli.js')).href);
    if (typeof cliMod.runDesktopCli !== 'function') throw new Error('missing runDesktopCli export');
    const authMod = await import(pathToFileURL(hostReq.resolve('@deepseek-ai/dsh-host-authentication-desktop')).href);
    if (typeof authMod.apply !== 'function') throw new Error('missing DesktopAuthentication.apply export');
  })().catch((error) => { console.error(error); process.exitCode = 1; });
`;

/**
 * Load `@deepseek-ai/dsh-desktop-host` in a real Electron Node-mode subprocess.
 * @param {string} harnessDest
 * @param {string} productExe
 * @param {{ platform?: string, arch?: string }} [target]
 * @param {{ spawnSync?: typeof spawnSync, env?: Record<string, string | undefined>, skipIntegrityCheck?: boolean }} [options]
 */
function assertDesktopHostElectronLoad(harnessDest, productExe, target = {}, options = {}) {
  if ((target?.platform && target.platform !== process.platform)
    || (target?.arch && target.arch !== process.arch)) {
    throw new Error('desktop-host Electron load verification requires a native runner matching the desktop target');
  }
  if (!options?.skipIntegrityCheck) assertExecutableIntegrity(productExe);
  const run = options?.spawnSync || spawnSync;
  const result = run(productExe, ['--expose-internals', '-e', DESKTOP_HOST_LOAD_PROBE, harnessDest], {
    cwd: harnessDest,
    encoding: 'utf8',
    stdio: 'pipe',
    windowsHide: true,
    timeout: 30_000,
    env: { ...process.env, ...(options?.env || {}), ELECTRON_RUN_AS_NODE: '1' },
  });
  if (result.error || result.status !== 0) {
    throw new Error(formatWindowsProcessFailure(result, {
      label: 'desktop-host Electron 加载自检失败',
      binary: productExe,
      cwd: harnessDest,
    }));
  }
}

/**
 * Verify packaged Windows `runtime/bin` launchers and unpacked `node-pty` ConPTY binaries.
 * @param {string} resources
 * @param {string} [arch]
 */
function assertPackagedNodeBinAndConpty(resources, arch = process.arch) {
  for (const name of ['node.cmd', 'node']) {
    const launcher = path.join(resources, 'runtime', 'bin', name);
    if (!fs.existsSync(launcher)) throw new Error(`安装包缺少官方 Node 包装脚本：${launcher}`);
  }
  const prebuildDir = path.join(resources, 'app.asar.unpacked', 'node_modules', 'node-pty', 'prebuilds', `win32-${arch}`);
  for (const rel of [path.join('conpty', 'OpenConsole.exe'), path.join('conpty', 'conpty.dll'), 'conpty.node']) {
    const file = path.join(prebuildDir, rel);
    if (!fs.existsSync(file)) throw new Error(`安装包缺少 ConPTY 文件：${file}`);
    assertExecutableIntegrity(file);
  }
}

/**
 * Write a non-source `@deepseek-ai/dsh-desktop-runtime` manifest at the root of
 * the staged Harness directory instead of copying `@deepseek-ai/dsh-root`.
 * Prevents `sourceNativePackage()` and `officialBundleTargets()` from mistaking
 * the packaged runtime for a monorepo source checkout.
 * @param {string} harnessDest
 * @param {Array<{ name: string, manifest?: { version?: string } }>} sources
 * @param {{ npm?: string } | null} [pin]
 */
function writePackagedHarnessManifest(harnessDest, sources = [], pin = null) {
  const version = (pin && typeof pin.npm === 'string' && pin.npm.trim()) || '0.0.0';
  /** @type {Record<string, string>} */
  const dependencies = {};
  for (const pkg of [...sources].sort((a, b) => String(a.name).localeCompare(String(b.name), 'en'))) {
    if (pkg && typeof pkg.name === 'string' && pkg.name) {
      dependencies[pkg.name] = typeof pkg.manifest?.version === 'string' && pkg.manifest.version
        ? pkg.manifest.version
        : version;
    }
  }
  const manifest = {
    name: '@deepseek-ai/dsh-desktop-runtime',
    private: true,
    version,
    type: 'module',
    dependencies,
  };
  fs.mkdirSync(harnessDest, { recursive: true });
  fs.writeFileSync(path.join(harnessDest, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/**
 * Verify a helper executable and its optional build record JSON (platform + sha256 + optional sdk).
 * @param {string} helperExe
 * @param {{ recordPath?: string, expectedPlatform: string, expectedSdk?: string, label: string }} spec
 */
function assertHelperWithRecord(helperExe, { recordPath, expectedPlatform, expectedSdk, label }) {
  if (!fs.lstatSync(helperExe, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`安装包缺少 Windows 原生辅助程序（${label}）：${helperExe}`);
  }
  assertExecutableIntegrity(helperExe);
  if (!recordPath) return;
  if (!fs.existsSync(recordPath)) {
    throw new Error(`安装包缺少 Windows 原生辅助程序构建记录（${label}）：${recordPath}`);
  }
  const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  const digest = crypto.createHash('sha256').update(fs.readFileSync(helperExe)).digest('hex');
  if (record?.platform !== expectedPlatform || record?.sha256 !== digest) {
    throw new Error(`安装包 Windows 原生辅助程序（${label}）与构建记录不匹配：platform=${record?.platform} expected=${expectedPlatform}`);
  }
  if (expectedSdk && record?.sdk !== expectedSdk) {
    throw new Error(`安装包 Windows 原生辅助程序（${label}）链接的 LibreOffice Kit SDK (${record?.sdk}) 与运行时 (${expectedSdk}) 不一致`);
  }
}

/**
 * Verify all three Windows native CUA / capture helper binaries inside the
 * assembled Harness runtime before archiving.
 * @param {string} harnessDest
 * @param {{ platform?: string, arch?: string }} [target]
 * @param {{ kitVersion?: string }} [options]
 */
function verifyWindowsNativeHelpers(harnessDest, target = {}, options = {}) {
  const platform = target.platform || process.platform;
  if (platform !== 'win32') return;
  const arch = target.arch || process.arch;
  const nm = path.join(harnessDest, 'node_modules', '@deepseek-ai');

  const cuaWinDir = path.join(nm, 'dsh-cua-windows');
  if (fs.existsSync(path.join(cuaWinDir, 'package.json'))) {
    const cuaWinExe = path.join(cuaWinDir, 'native', 'bin', `win-${arch}`, 'dsh-cua-windows.exe');
    assertHelperWithRecord(cuaWinExe, {
      expectedPlatform: `win-${arch}`,
      label: '@deepseek-ai/dsh-cua-windows',
    });
  }

  const cuaAnimDir = path.join(nm, 'dsh-cua-animations');
  if (fs.existsSync(path.join(cuaAnimDir, 'package.json'))) {
    const animDir = path.join(cuaAnimDir, 'native', 'bin', `win32-${arch}`);
    assertHelperWithRecord(path.join(animDir, 'dsh-cua-animator.exe'), {
      recordPath: path.join(animDir, 'dsh-cua-animator.json'),
      expectedPlatform: `win32-${arch}`,
      label: '@deepseek-ai/dsh-cua-animations',
    });
  }

  const appCastDir = path.join(nm, 'dsh-app-cast');
  if (fs.existsSync(path.join(appCastDir, 'package.json'))) {
    const castDir = path.join(appCastDir, 'native', 'bin', `win32-${arch}`);
    assertHelperWithRecord(path.join(castDir, 'dsh-app-cast-helper.exe'), {
      recordPath: path.join(castDir, 'dsh-app-cast-helper.json'),
      expectedPlatform: `win32-${arch}`,
      expectedSdk: options.kitVersion,
      label: '@deepseek-ai/dsh-app-cast',
    });
  }
}

/**
 * Verify packaged Windows binaries without requiring a standalone `resources/node.exe`.
 * @param {{ context: any, resources: string, pnpmDest: string, target: { arch?: string }, extraFiles?: string[] }} params
 */
function verifyPackagedWindowsBinaries({ context, resources, pnpmDest, target, extraFiles = [] }) {
  const productExe = resolvePackagedElectronExe(context, { platform: 'win32' });
  const pnpmEntry = path.join(pnpmDest, 'bin', 'pnpm.mjs');
  if (!fs.existsSync(pnpmEntry)) {
    throw new Error(`安装包缺少内置 pnpm 入口：${pnpmEntry}`);
  }
  const required = [
    productExe,
    ...extraFiles.map(file => path.join(resources, file)),
  ];
  const pnpmNative = path.join(pnpmDest, 'pnpm-native.exe');
  if (fs.existsSync(pnpmNative)) required.push(pnpmNative);
  for (const binary of required) assertExecutableIntegrity(binary);
  assertPackagedNodeBinAndConpty(resources, target?.arch || process.arch);
  const pythonExe = path.join(resources, 'runtime', 'primary-runtime', 'dependencies', 'python', 'python.exe');
  if (fs.existsSync(pythonExe)) assertExecutableIntegrity(pythonExe);
}

module.exports = { productionClosure, selectHarnessRuntimeSources, prunePluginDevDependencies, runtimeFileExclusion,
  pruneRuntimeFiles, isLicenseDocumentation, pruneOfficeRuntime, officePayloadDigest, verifyLibreOfficeKitClosure,
  copyNodeBinScripts, resolvePackagedElectronExe, createElectronAsNodeSpawnSync, assertPackagedDesktopHost,
  assertDesktopHostElectronLoad, assertPackagedNodeBinAndConpty, verifyPackagedWindowsBinaries,
  writePackagedHarnessManifest, verifyWindowsNativeHelpers };
