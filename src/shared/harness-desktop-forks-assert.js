'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteFileSync } = require('./fs-safe');

/**
 * @param {string} vendorRoot
 * @param {string} rel
 * @returns {string}
 */
function readRel(vendorRoot, rel) {
  return fs.readFileSync(path.join(vendorRoot, ...rel.split('/')), 'utf8');
}

/**
 * @param {string} text
 * @param {string} id
 * @returns {string | null}
 */
function rowBlock(text, id) {
  const pattern = new RegExp(`^\\s*- id: ${id}\\s*$`, 'm');
  const match = pattern.exec(text);
  if (!match) {
    return null;
  }
  const start = match.index;
  const after = text.slice(start + match[0].length);
  const next = after.search(/^\s*- id:/m);
  return text.slice(start, start + match[0].length + (next === -1 ? after.length : next));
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
  const deps = {
    ...baseApp.dependencies,
    ...baseApp.devDependencies,
    ...webApp.dependencies,
    ...webApp.devDependencies,
  };
  const clientTsconfig = readRel(vendorRoot, 'tsconfig.client.json');

  for (const pkg of desktopPackages) {
    const manifestPath = path.join(vendorRoot, ...pkg.dir.split('/'), 'package.json');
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
    if (!pkg.skipTsconfig && pkg.dir.startsWith('packages/client/') && !clientTsconfig.includes(`./${pkg.dir}`)) {
      throw new Error(`tsconfig.client.json is missing ${pkg.dir}`);
    }
  }
  if (missing.length > 0) {
    throw new Error(`missing desktop packages: ${missing.join(', ')}`);
  }
}

/**
 * @param {string} vendorRoot
 * @param {Array<{ file: string, id: string, name: string, configIncludes?: string[] }>} compositionRows
 */
function assertCompositionRows(vendorRoot, compositionRows) {
  const files = new Map();
  for (const row of compositionRows) {
    if (!files.has(row.file)) {
      files.set(row.file, readRel(vendorRoot, row.file));
    }
    const block = rowBlock(files.get(row.file), row.id);
    if (!block) {
      throw new Error(`${row.file} is missing composition id ${row.id}`);
    }
    if (!block.includes(row.name)) {
      throw new Error(`${row.file} id ${row.id} does not name ${row.name}`);
    }
    for (const snippet of row.configIncludes || []) {
      if (!block.includes(snippet)) {
        throw new Error(`${row.file} id ${row.id} is missing ${snippet}`);
      }
    }
  }
}

/**
 * @param {string} file
 * @param {string} text
 * @param {string[] | undefined} tokens
 * @param {boolean} mustContain
 * @param {string} field
 */
function assertMarkerTokens(file, text, tokens, mustContain, field) {
  if (tokens === undefined) return;
  if (!Array.isArray(tokens)) throw new Error(`${file} ${field} must be an array`);
  for (const snippet of tokens) {
    if (mustContain ? !text.includes(snippet) : text.includes(snippet)) {
      throw new Error(`${file} ${mustContain ? 'no longer contains' : 'must not contain'} ${JSON.stringify(snippet)}`);
    }
  }
}

/**
 * @param {string} vendorRoot
 * @param {Array<{ file: string, includes?: string[], excludes?: string[] }>} forkFileMarkers
 */
function assertForkFileMarkers(vendorRoot, forkFileMarkers) {
  for (const marker of forkFileMarkers) {
    const text = readRel(vendorRoot, marker.file);
    assertMarkerTokens(marker.file, text, marker.includes, true, 'includes');
    assertMarkerTokens(marker.file, text, marker.excludes, false, 'excludes');
  }
}

/**
 * @param {string} vendorRoot
 * @param {string} npmVersion
 * @param {{
 *   desktopPackages: Array<{ dir: string, name: string, version?: string, skipTsconfig?: boolean }>,
 *   compositionRows: Array<{ file: string, id: string, name: string, configIncludes?: string[] }>,
 *   layoutMarkers: string[],
 *   forkFileMarkers: Array<{ file: string, includes?: string[], excludes?: string[] }>,
 * }} spec
 */
function runDesktopForkAssertions(vendorRoot, npmVersion, spec) {
  assertDesktopPackages(vendorRoot, npmVersion, spec.desktopPackages);
  assertCompositionRows(vendorRoot, spec.compositionRows);

  const layout = readRel(vendorRoot, 'packages/client/ui-layout/src/client/index.ts');
  for (const marker of spec.layoutMarkers) {
    if (!layout.includes(marker)) {
      throw new Error(`ui-layout is missing ${marker}`);
    }
  }

  const scoped = readRel(vendorRoot, 'packages/client/ui-renderer/src/client/scoped-slots.tsx');
  if (!scoped.includes('session-maybe') || !scoped.includes("{ key: '' }")) {
    throw new Error('scoped-slots.tsx no longer binds session-maybe to an empty string');
  }

  assertForkFileMarkers(vendorRoot, spec.forkFileMarkers);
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
