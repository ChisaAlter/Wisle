'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteFileSync } = require('./fs-safe');

/**
 * @typedef {{ file: string, inventory?: boolean, includes?: string[], excludes?: string[],
 *   exports?: string[], slots?: Record<string, string>, ownerOnly?: string[] }} ForkMarker
 * @typedef {{ file: string, id: string, name: string, config?: Record<string, number | boolean> }} CompositionRow
 */

/** @param {string} vendorRoot @param {string} rel */
function readRel(vendorRoot, rel) {
  return fs.readFileSync(path.join(vendorRoot, rel), 'utf8');
}

/** The sync command and pre-install CI job run without npm dependencies.
 * @param {string} text
 */
function withoutComments(text) {
  return text.replace(
    /'(?:\\.|[^'\\\r\n])*'|"(?:\\.|[^"\\\r\n])*"|`(?:\\.|[^`\\])*`|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    part => part.startsWith('/') ? ' ' : part,
  );
}

/** @param {string} vendorRoot */
function assertDesktopManifests(vendorRoot) {
  const build = JSON.parse(readRel(vendorRoot, 'package.json')).scripts?.['build:lib:client'];
  if (!build?.includes('copy-ghostty-assets.mjs')) {
    throw new Error('package.json client build is missing copy-ghostty-assets.mjs');
  }
  const controller = JSON.parse(readRel(vendorRoot, 'packages/api/workspace-controller/package.json'));
  if (!controller.dependencies?.['@deepseek-ai/dsh-home-paths']) {
    throw new Error('workspace-controller is missing its runtime dependency on dsh-home-paths');
  }
  const panel = JSON.parse(readRel(vendorRoot, 'packages/client/ui-session-panel/package.json'));
  const layout = '@deepseek-ai/dsh-client-ui-layout';
  if (!panel.dsh?.client?.inject?.includes(layout) || !(panel.devDependencies?.[layout] || panel.dependencies?.[layout])) {
    throw new Error('ui-session-panel must depend on and inject ui-layout');
  }
}

/**
 * @param {string} vendorRoot
 * @param {string} npmVersion
 * @param {Array<{ dir: string, name: string, version?: string, skipTsconfig?: boolean }>} desktopPackages
 */
function assertDesktopPackages(vendorRoot, npmVersion, desktopPackages) {
  const missing = [];
  const webApp = JSON.parse(readRel(vendorRoot, 'packages/bundle/web-app/package.json'));
  const baseApp = JSON.parse(readRel(vendorRoot, 'packages/bundle/base/package.json'));
  const deps = { ...baseApp.dependencies, ...webApp.dependencies };
  const clientTsconfig = withoutComments(readRel(vendorRoot, 'tsconfig.client.json'));
  const clientRefs = Array.from(clientTsconfig.matchAll(/"path"\s*:\s*"(?:\.\/)?([^"]+)"/g), m => m[1]);

  for (const pkg of desktopPackages) {
    const manifestPath = path.join(vendorRoot, pkg.dir, 'package.json');
    if (!fs.existsSync(manifestPath)) {
      missing.push(pkg.dir);
      continue;
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (manifest.name !== pkg.name) {
      throw new Error(`${pkg.dir} name is ${manifest.name}, expected ${pkg.name}`);
    }
    const expectedVersion = pkg.version ?? npmVersion;
    if (manifest.version !== expectedVersion) {
      throw new Error(`${pkg.dir} version is ${manifest.version}, expected ${expectedVersion}`);
    }
    if (!deps[pkg.name]) {
      throw new Error(`bundle package.json is missing ${pkg.name}`);
    }
    if (pkg.name === 'dsh-plugin-codex-ui' && manifest.dsh?.client?.platform !== 'web') {
      throw new Error(`${pkg.dir} must declare the web client platform`);
    }
    if (!pkg.skipTsconfig && pkg.dir.startsWith('packages/client/') && !clientRefs.some(ref => ref === pkg.dir || ref.startsWith(`${pkg.dir}/`))) {
      throw new Error(`tsconfig.client.json is missing ${pkg.dir}`);
    }
  }
  if (missing.length > 0) {
    throw new Error(`missing desktop packages: ${missing.join(', ')}`);
  }
}

/** Cordis patch rows use block lists with an id, name and optional config.
 * @param {string} text
 */
function compositionBlocks(text) {
  const rows = new Map();
  for (const block of text.split(/(?=^[ \t]*-[ \t]+id:)/m)) {
    const id = /^[ \t]*-[ \t]+id:\s*['"]?([\w.-]+)['"]?\s*$/m.exec(block)?.[1];
    if (id) rows.set(id, block);
  }
  return rows;
}

/** @param {string} text */
function withoutYamlComments(text) {
  return text.replace(/(^|[ \t]+)#[^\r\n]*/gm, '');
}

/** @param {string} vendorRoot @param {CompositionRow[]} compositionRows */
function assertCompositionRows(vendorRoot, compositionRows) {
  const files = new Map();
  for (const row of compositionRows) {
    if (!files.has(row.file)) {
      files.set(row.file, compositionBlocks(withoutYamlComments(readRel(vendorRoot, row.file))));
    }
    const block = files.get(row.file).get(row.id);
    if (!block) throw new Error(`${row.file} is missing composition id ${row.id}`);
    const name = /^\s*name:\s*['"]?([^'"\s]+)['"]?\s*$/m.exec(block)?.[1];
    if (name !== row.name) throw new Error(`${row.file} id ${row.id} does not name ${row.name}`);
    for (const [key, expected] of Object.entries(row.config ?? {})) {
      const field = new RegExp(`^\\s*${key}:\\s*${expected}\\s*$`, 'm');
      if (!field.test(block)) throw new Error(`${row.file} id ${row.id} requires ${key} = ${expected}`);
    }
  }
}

/** @param {string} source */
function runtimeExports(source) {
  const names = new Set();
  for (const match of source.matchAll(/\bexport\s+(?:async\s+)?(?:function|const|class|let|var)\s+(\w+)/g)) names.add(match[1]);
  for (const list of source.matchAll(/\bexport\s*\{([^}]*)\}/g)) {
    for (const item of list[1].split(',')) {
      const entry = item.trim();
      if (entry && !/^type\s/.test(entry)) names.add(entry.split(/\s+as\s+/).at(-1));
    }
  }
  return names;
}

/** @param {string} source @param {ForkMarker} marker */
function assertClientSlots(source, marker) {
  const slots = new Map();
  for (const match of source.matchAll(/(?:['"]([\w.-]+)['"]|\b(\w+))\s*:\s*\{([^{};]*)\}/g)) {
    const [, quoted, bare, props] = match;
    const kind = /\bkind\s*:\s*['"]([\w-]+)['"]/.exec(props)?.[1];
    const scope = /\bscope\s*:\s*['"]([\w-]+)['"]/.exec(props)?.[1];
    if (kind && scope) slots.set(quoted ?? bare, `${kind}/${scope}`);
  }
  for (const [slot, expected] of Object.entries(marker.slots ?? {})) {
    if (slots.get(slot) !== expected) throw new Error(`${marker.file} must register ${slot} as ${expected}`);
  }
}

/** @param {string} vendorRoot @param {ForkMarker} marker */
function assertForkFile(vendorRoot, marker) {
  const { file } = marker;
  if (marker.inventory) {
    if (!fs.statSync(path.join(vendorRoot, file), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`missing desktop fork file: ${file}`);
    }
    return;
  }
  const text = readRel(vendorRoot, file);
  const source = file.endsWith('.yml') ? withoutYamlComments(text) : withoutComments(text);
  for (const token of marker.includes ?? []) {
    if (!source.includes(token)) throw new Error(`${file} is missing ${token}`);
  }
  for (const token of marker.excludes ?? []) {
    if (source.includes(token)) throw new Error(`${file} must not contain ${token}`);
  }
  if (marker.exports) {
    const exported = runtimeExports(source);
    for (const name of marker.exports) {
      if (!exported.has(name)) throw new Error(`${file} must export ${name}`);
    }
  }
  if (marker.slots) assertClientSlots(source, marker);
  for (const key of marker.ownerOnly ?? []) {
    if (!new RegExp(`['"]${key}['"]\\s*:\\s*['"]owner-only['"]`).test(source)) {
      throw new Error(`${file} must mark ${key} owner-only`);
    }
  }
}

/**
 * @param {string} vendorRoot
 * @param {string} npmVersion
 * @param {{
 *   desktopPackages: Array<{ dir: string, name: string, version?: string, skipTsconfig?: boolean }>,
 *   compositionRows: CompositionRow[],
 *   forkFileMarkers: ForkMarker[],
 * }} spec
 */
function runDesktopForkAssertions(vendorRoot, npmVersion, spec) {
  assertDesktopPackages(vendorRoot, npmVersion, spec.desktopPackages);
  assertCompositionRows(vendorRoot, spec.compositionRows);
  assertDesktopManifests(vendorRoot);
  const scoped = withoutComments(readRel(vendorRoot, 'packages/client/ui-renderer/src/client/scoped-slots.tsx'));
  if (!/['"]session-maybe['"]/.test(scoped) || !/\bkey\s*:\s*(?:''|"")/.test(scoped)) {
    throw new Error('scoped-slots.tsx no longer binds session-maybe to an empty string');
  }
  for (const marker of spec.forkFileMarkers) assertForkFile(vendorRoot, marker);
}

/**
 * Align unpinned desktop-owned package manifests under `vendorRoot` to `npmVersion`.
 * Skips packages with an explicit `version` override or missing manifest file.
 * @param {string} vendorRoot
 * @param {string} npmVersion
 * @param {Array<{ dir: string, name: string, version?: string, skipTsconfig?: boolean }>} desktopPackages
 * @returns {string[]}
 */
function syncDesktopPackageVersions(vendorRoot, npmVersion, desktopPackages) {
  /** @type {string[]} */
  const updated = [];
  for (const pkg of desktopPackages) {
    if (pkg.version !== undefined) {
      continue;
    }
    const relPath = `${pkg.dir}/package.json`;
    const manifestPath = path.join(vendorRoot, ...pkg.dir.split('/'), 'package.json');
    if (!fs.existsSync(manifestPath)) {
      continue;
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (manifest.version === npmVersion) {
      continue;
    }
    manifest.version = npmVersion;
    atomicWriteFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    updated.push(relPath);
  }
  return updated;
}

module.exports = {
  runDesktopForkAssertions,
  syncDesktopPackageVersions,
};
