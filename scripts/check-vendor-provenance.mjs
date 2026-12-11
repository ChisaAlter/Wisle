#!/usr/bin/env node
/**
 * Vendor provenance and artifact-consistency check.
 *
 * vendor/provenance.json registers every vendor/ tree with one of these kinds:
 *
 * - `pinned`    — externally pinned monorepo (deepseek-harness). The pin and
 *                 its sync/verification live in harness-upstream.json and
 *                 scripts/sync-upstream.js; this check only requires the row.
 * - `source`    — hand-maintained source trees (desktop-owned or vendored
 *                 upstream source snapshots). No shipped build artifacts.
 * - `rebuild`   — source + committed build artifacts produced by a cheap
 *                 deterministic build (esbuild bundles). The check copies the
 *                 declared inputs into a temp directory, runs the declared
 *                 build commands and compares every declared output
 *                 byte-for-byte (CRLF-normalized). A mismatch means the
 *                 artifact was hand-edited or sources were not rebuilt. When
 *                 sources import across tree boundaries (e.g. dsh-im reaching
 *                 into dsh-shared), `siblings` names the other vendor trees to
 *                 stage next to the temp copy so those relative imports still
 *                 resolve. A tree may additionally carry a `hashed` spec for
 *                 outputs that the deterministic toolchain does not reproduce
 *                 (e.g. artifacts last built by a vendored esbuild).
 * - `hashed`    — source + artifacts whose build is expensive or not
 *                 deterministic. provenance.json records the hash of the
 *                 source file set and of the artifact file set. An artifact
 *                 change without a source change fails (hand-edit); a source
 *                 change without a hash update fails (rebuild + --record).
 * - `artifacts` — artifact-only trees whose sources live in an external repo
 *                 (e.g. dsh-pad). provenance.json records the artifact set
 *                 hash and the external commit; a hash mismatch fails.
 *
 * `node scripts/check-vendor-provenance.mjs` verifies all trees.
 * `node scripts/check-vendor-provenance.mjs --only <dir>` verifies one.
 * `node scripts/check-vendor-provenance.mjs --record <dir>` is the only
 *   legitimate way to refresh a registration: for `rebuild`/`hashed` it runs
 *   the declared build commands inside the real tree before writing hashes;
 *   for `artifacts` it re-records the artifact set hash after a reviewed
 *   upstream resync (update `source.commit` in the same change).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withOwnedTempDir } from '../src/shared/fs-safe.js';

const require = createRequire(import.meta.url);
const { readPin, parsePin } = require('../src/shared/harness-upstream.js');
const { assertDesktopForks } = require('../src/shared/harness-desktop-forks.js');

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const esbuildHookPath = path.join(repoRoot, 'scripts', 'plugin-build-esbuild.mjs');

// Hashing skips dependency installs and OS noise; `links` in a rebuild spec is
// the way to hand a vendored node_modules to a temp build without copying it.
const IGNORED_DIRS = new Set(['node_modules', '.git', '.tmp', 'coverage', '.codegraph']);
const IGNORED_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);
const KNOWN_KINDS = new Set(['pinned', 'source', 'rebuild', 'hashed', 'artifacts']);

/** Recursively list files under `rel` of `base` as POSIX-relative paths. */
export function collectFiles(base, rel) {
  const abs = path.join(base, rel);
  const stat = fs.statSync(abs);
  if (stat.isFile()) return [rel.split(path.sep).join('/')];
  const out = [];
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    const childRel = rel ? path.join(rel, entry.name) : entry.name;
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      out.push(...collectFiles(base, childRel));
    } else if (entry.isFile() && !IGNORED_FILES.has(entry.name)) {
      out.push(childRel.split(path.sep).join('/'));
    }
  }
  return out;
}

/**
 * Hash file content so checkout-platform line endings cannot flip the result:
 * files without NUL bytes are treated as text and hashed with LF endings.
 */
export function contentDigest(abs) {
  const buf = fs.readFileSync(abs);
  const data = buf.includes(0)
    ? buf
    : Buffer.from(buf.toString('utf8').replaceAll('\r\n', '\n'), 'utf8');
  return crypto.createHash('sha256').update(data).digest('hex');
}

/**
 * Hash the set of files reachable from the declared paths. `relPaths` entries
 * may be files or directories; missing entries are reported, not hashed.
 */
export function hashFileSet(pkgDir, relPaths) {
  const files = new Map();
  const missing = [];
  for (const rel of relPaths) {
    if (!fs.existsSync(path.join(pkgDir, rel))) {
      missing.push(rel);
      continue;
    }
    for (const file of collectFiles(pkgDir, rel)) {
      files.set(file, contentDigest(path.join(pkgDir, file)));
    }
  }
  const digest = crypto.createHash('sha256');
  for (const rel of [...files.keys()].sort()) {
    digest.update(`${rel}\0${files.get(rel)}\n`, 'utf8');
  }
  return { digest: digest.digest('hex'), files, missing };
}

/** Differences between the expected (vendored) and rebuilt file sets. */
export function diffFileSets(expected, actual) {
  const diffs = [];
  for (const [rel, digest] of expected) {
    if (!actual.has(rel)) diffs.push(`${rel} missing after rebuild`);
    else if (actual.get(rel) !== digest) diffs.push(`${rel} content differs`);
  }
  for (const rel of actual.keys()) {
    if (!expected.has(rel)) diffs.push(`${rel} produced by rebuild but absent in vendor tree`);
  }
  return diffs.sort();
}

/** Directory names directly under vendor/ that must be registered. */
export function vendorTreeNames(vendorDir) {
  return fs.readdirSync(vendorDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/** Directory names registered in the vendor README table's first column. */
export function readmeTreeNames(readmeText) {
  const names = new Set();
  for (const line of readmeText.split(/\r?\n/)) {
    const match = line.match(/^\|\s*`([^`/\s]+)\/`\s*\|/);
    if (match) names.add(match[1]);
  }
  return names;
}

export function loadProvenance(vendorDir) {
  const file = path.join(vendorDir, 'provenance.json');
  return { file, data: JSON.parse(fs.readFileSync(file, 'utf8')) };
}

function runCommands(commands, cwd, { esbuildHook = true } = {}) {
  for (const argv of commands) {
    const args = esbuildHook
      ? ['--import', pathToFileURL(esbuildHookPath).href, ...argv]
      : [...argv];
    const result = spawnSync(process.execPath, args, {
      cwd,
      stdio: 'pipe',
      encoding: 'utf8',
      windowsHide: true,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      const output = `${result.stderr || ''}${result.stdout || ''}`.trim();
      throw new Error(
        `build command failed in ${cwd}: node ${argv.join(' ')}\n${output.slice(-2000)}`,
      );
    }
  }
}

async function checkRebuildTree(name, spec, pkgDir) {
  const problems = [];
  const vendorDir = path.dirname(pkgDir);
  await withOwnedTempDir('vendor-provenance-', async (tmp) => {
    const staging = path.join(tmp, name);
    fs.mkdirSync(staging, { recursive: true });
    // Sibling trees are staged next to `staging` (not inside it) so imports
    // that climb out of the tree, like ../../dsh-shared/lib/x.mjs, land on the
    // same relative layout the real vendor/ has.
    for (const sibling of spec.siblings ?? []) {
      const source = path.join(vendorDir, sibling);
      if (!fs.existsSync(source)) {
        problems.push(`declared build sibling "${sibling}" is missing`);
        continue;
      }
      fs.cpSync(source, path.join(tmp, sibling), {
        recursive: true,
        filter: (src) => !IGNORED_DIRS.has(path.basename(src)),
      });
    }
    for (const input of spec.inputs ?? []) {
      const source = path.join(pkgDir, input);
      if (!fs.existsSync(source)) {
        problems.push(`declared build input "${input}" is missing`);
        continue;
      }
      fs.cpSync(source, path.join(staging, input), { recursive: true });
    }
    for (const link of spec.links ?? []) {
      const source = path.join(pkgDir, link);
      if (!fs.existsSync(source)) {
        problems.push(`declared build input "${link}" is missing`);
        continue;
      }
      fs.symlinkSync(source, path.join(staging, link), 'junction');
    }
    if (problems.length) return;
    try {
      runCommands(spec.commands, staging, { esbuildHook: spec.esbuildHook !== false });
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
      return;
    }
    for (const output of spec.outputs ?? []) {
      const current = hashFileSet(pkgDir, [output]);
      if (current.missing.length) {
        problems.push(`declared artifact "${output}" is missing in the vendor tree`);
        continue;
      }
      const rebuilt = hashFileSet(staging, [output]);
      if (rebuilt.missing.length) {
        problems.push(`rebuild did not produce "${output}"`);
        continue;
      }
      const diffs = diffFileSets(current.files, rebuilt.files);
      if (diffs.length) {
        problems.push(
          `"${output}" does not match a clean rebuild (hand-edited artifact or stale build):\n` +
          diffs.slice(0, 5).map((d) => `    ${d}`).join('\n'),
        );
      }
    }
  });
  return problems;
}

function checkHashedTree(name, spec, pkgDir) {
  const problems = [];
  const sources = hashFileSet(pkgDir, spec.sources ?? []);
  const artifacts = hashFileSet(pkgDir, spec.artifacts ?? []);
  for (const rel of sources.missing) problems.push(`declared source "${rel}" is missing`);
  for (const rel of artifacts.missing) problems.push(`declared artifact "${rel}" is missing`);
  if (problems.length) return problems;
  const sourceOk = sources.digest === spec.sourceHash;
  const artifactOk = artifacts.digest === spec.artifactHash;
  if (sourceOk && artifactOk) return problems;
  if (sourceOk) {
    problems.push(
      'artifact set changed without a source change — looks hand-edited; ' +
      `restore it or rebuild and re-record with --record ${name}`,
    );
  } else if (artifactOk) {
    problems.push(
      'source set changed but artifacts were not rebuilt — run the registered ' +
      `rebuild and refresh the record with --record ${name}`,
    );
  } else {
    problems.push(
      'recorded source and artifact hashes are both stale — rebuild and ' +
      `re-record with --record ${name}`,
    );
  }
  return problems;
}

function checkArtifactsTree(name, spec, pkgDir) {
  const problems = [];
  const actual = hashFileSet(pkgDir, spec.paths ?? ['.']);
  for (const rel of actual.missing) problems.push(`declared artifact path "${rel}" is missing`);
  if (problems.length) return problems;
  if (actual.digest !== spec.artifactHash) {
    problems.push(
      'artifact set hash does not match the record — the packaged files were ' +
      'modified without resyncing from the registered upstream commit. Restore ' +
      `them or perform the resync and re-record with --record ${name}`,
    );
  }
  return problems;
}

function hashedSpecProblems(spec) {
  const problems = [];
  if (!spec || typeof spec !== 'object') return ['missing "hashed" spec'];
  for (const field of ['sources', 'artifacts', 'sourceHash', 'artifactHash']) {
    if (!spec[field]) problems.push(`"hashed" spec requires "${field}"`);
  }
  return problems;
}

/**
 * @param {string} raw
 * @returns {string}
 */
function normalizeRelPath(raw) {
  return raw.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
}

/**
 * @param {string} raw
 * @returns {string | null}
 */
function externalPathProblem(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return 'external tree requires a non-empty relative "path"';
  }
  if (path.isAbsolute(raw)) {
    return `external tree path "${raw}" must be relative to the repository root`;
  }
  const norm = normalizeRelPath(raw);
  if (!norm || norm === '.' || norm === '..' || norm.startsWith('../') || norm.includes('/../')) {
    return `external tree path "${raw}" must stay inside the repository root`;
  }
  if (norm === 'vendor' || norm.startsWith('vendor/')) {
    return `external tree path "${raw}" is under vendor/ and belongs in "trees"`;
  }
  return null;
}

/**
 * @param {string} name
 * @param {Record<string, any>} entry
 * @param {string} pkgDir
 * @param {string} vendorDir
 * @param {{ assertDesktopForksFn?: (vendorRoot: string, npmVersion: string) => void }} [options]
 * @returns {string[]}
 */
function checkPinnedTree(name, entry, pkgDir, vendorDir, { assertDesktopForksFn = assertDesktopForks } = {}) {
  /** @type {string[]} */
  const problems = [];
  const pinPath = path.join(vendorDir, entry.pin);
  if (!fs.existsSync(pinPath)) {
    return [`declared pin file "${entry.pin}" is missing`];
  }
  let pin;
  try {
    const upstreamPinPath = path.resolve(vendorDir, 'harness-upstream.json');
    pin = path.resolve(pinPath) === upstreamPinPath
      ? readPin(path.dirname(vendorDir))
      : parsePin(fs.readFileSync(pinPath, 'utf8'));
  } catch (error) {
    return [`invalid pin file "${entry.pin}": ${error instanceof Error ? error.message : String(error)}`];
  }

  const pkgJsonPath = path.join(pkgDir, 'package.json');
  if (!fs.existsSync(pkgJsonPath)) {
    return ['package.json is missing'];
  }
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
  } catch (error) {
    return [`package.json is invalid JSON: ${error instanceof Error ? error.message : String(error)}`];
  }
  if (pkg.version !== pin.npm) {
    problems.push(
      `package.json version ${JSON.stringify(pkg.version)} does not match ${entry.pin} npm ${JSON.stringify(pin.npm)}`,
    );
  }
  if (name === 'deepseek-harness' || entry.desktopForks === true) {
    try {
      assertDesktopForksFn(pkgDir, pin.npm);
    } catch (error) {
      problems.push(`desktop forks check failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return problems;
}

/**
 * @param {Record<string, any>} entry
 * @param {string} pkgDir
 * @returns {string[]}
 */
function checkSourceVersion(entry, pkgDir) {
  const expectedVersion = typeof entry.source?.version === 'string' ? entry.source.version.trim() : '';
  if (!expectedVersion) return [];
  const pkgJsonPath = path.join(pkgDir, 'package.json');
  if (!fs.existsSync(pkgJsonPath)) return ['package.json is missing (required to verify source.version)'];
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
  } catch (error) {
    return [`package.json is invalid JSON: ${error instanceof Error ? error.message : String(error)}`];
  }
  if (pkg.version !== expectedVersion) {
    return [
      `package.json version ${JSON.stringify(pkg.version)} does not match registered source.version ${JSON.stringify(expectedVersion)}`,
    ];
  }
  return [];
}

/**
 * @param {string} name
 * @param {Record<string, any>} entry
 * @returns {string[]}
 */
function checkRebuildSchema(name, entry) {
  /** @type {string[]} */
  const problems = [];
  const spec = entry.rebuild;
  if (!spec || !Array.isArray(spec.commands) || spec.commands.length === 0 ||
      !Array.isArray(spec.outputs) || spec.outputs.length === 0) {
    problems.push('kind "rebuild" requires rebuild.commands and rebuild.outputs');
  }
  const invalidSibling = (/** @type {unknown} */ s) =>
    typeof s !== 'string' || !/^[^/\\]+$/.test(s) || s === '.' || s === '..' || s === name;
  if (spec?.siblings !== undefined && (!Array.isArray(spec.siblings) || spec.siblings.some(invalidSibling))) {
    problems.push('rebuild.siblings must be an array of other vendor directory names');
  }
  if (entry.hashed) problems.push(...hashedSpecProblems(entry.hashed));
  return problems;
}

/**
 * @param {string} name
 * @param {Record<string, any>} entry
 * @param {{ isExternal?: boolean }} [options]
 * @returns {string[]}
 */
function checkSchema(name, entry, { isExternal = false } = {}) {
  /** @type {string[]} */
  const problems = [];
  if (isExternal) {
    const pathProblem = externalPathProblem(entry.path);
    if (pathProblem) problems.push(pathProblem);
  }
  if (!KNOWN_KINDS.has(entry.kind)) {
    problems.push(`unknown kind "${entry.kind}"`);
    return problems;
  }
  if (entry.kind === 'pinned' && (typeof entry.pin !== 'string' || entry.pin.trim() === '')) {
    problems.push('kind "pinned" requires a non-empty "pin" file path');
  }
  if (entry.kind === 'rebuild') {
    problems.push(...checkRebuildSchema(name, entry));
  }
  if (entry.kind === 'hashed') {
    problems.push(...hashedSpecProblems(entry.hashed));
    if (!Array.isArray(entry.recordCommands) || entry.recordCommands.length === 0) {
      problems.push('kind "hashed" requires "recordCommands" so --record can rebuild');
    }
  }
  if (entry.kind === 'artifacts' && !entry.artifacts?.artifactHash) {
    problems.push('kind "artifacts" requires "artifacts.artifactHash"');
  }
  return problems;
}

/**
 * @param {string} name
 * @param {Record<string, any>} entry
 * @param {string} vendorDir
 * @param {{
 *   pkgDir?: string,
 *   isExternal?: boolean,
 *   assertDesktopForksFn?: (vendorRoot: string, npmVersion: string) => void,
 * }} [options]
 * @returns {Promise<string[]>}
 */
async function checkTree(name, entry, vendorDir, {
  pkgDir = path.join(vendorDir, name),
  isExternal = false,
  assertDesktopForksFn = assertDesktopForks,
} = {}) {
  const problems = checkSchema(name, entry, { isExternal });
  if (problems.length) return problems;
  const displayPath = isExternal ? normalizeRelPath(entry.path) : `vendor/${name}`;
  if (!fs.existsSync(pkgDir)) return [`registered but ${displayPath} does not exist`];
  if (entry.kind === 'pinned') {
    problems.push(...checkPinnedTree(name, entry, pkgDir, vendorDir, { assertDesktopForksFn }));
  }
  problems.push(...checkSourceVersion(entry, pkgDir));
  if (entry.rebuild) problems.push(...await checkRebuildTree(name, entry.rebuild, pkgDir));
  if (entry.hashed) problems.push(...checkHashedTree(name, entry.hashed, pkgDir));
  if (entry.kind === 'artifacts') problems.push(...checkArtifactsTree(name, entry.artifacts ?? {}, pkgDir));
  return problems;
}

/**
 * Verify that non-vendor/ directories packaged via package.json build.extraResources
 * are registered in provenance.json externalTrees.
 * @param {string} rootDir
 * @param {Record<string, Record<string, any>>} externalTrees
 * @returns {string[]}
 */
function checkExtraResourcesRegistration(rootDir, externalTrees) {
  const pkgPath = path.join(rootDir, 'package.json');
  if (!fs.existsSync(pkgPath)) return [];
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch {
    return [];
  }
  const extraResources = pkg?.build?.extraResources;
  if (!Array.isArray(extraResources)) return [];

  const registeredPaths = new Set();
  for (const entry of Object.values(externalTrees)) {
    if (typeof entry?.path === 'string' && entry.path.trim() !== '') {
      registeredPaths.add(normalizeRelPath(entry.path));
    }
  }

  /** @type {string[]} */
  const problems = [];
  for (const item of extraResources) {
    if (typeof item?.from !== 'string') continue;
    const norm = normalizeRelPath(item.from);
    if (!norm || norm === 'vendor' || norm.startsWith('vendor/') || norm.startsWith('build/')) {
      continue;
    }
    if (!registeredPaths.has(norm)) {
      problems.push(`package.json build.extraResources "${norm}" is not registered in provenance.json externalTrees`);
    }
  }
  return problems;
}

/**
 * @param {string} rootDir
 * @param {Record<string, Record<string, any>>} trees
 * @param {Record<string, Record<string, any>>} externalTrees
 * @returns {string[]}
 */
function checkExternalTreeRegistry(rootDir, trees, externalTrees) {
  /** @type {string[]} */
  const problems = [];
  const seenPaths = new Map();
  for (const [name, entry] of Object.entries(externalTrees)) {
    if (trees[name]) {
      problems.push(`externalTrees "${name}" collides with vendor trees entry "${name}"`);
    }
    if (typeof entry?.path === 'string' && !externalPathProblem(entry.path)) {
      const norm = normalizeRelPath(entry.path);
      if (seenPaths.has(norm)) {
        problems.push(`externalTrees "${name}" duplicates path "${norm}" already registered by "${seenPaths.get(norm)}"`);
      } else {
        seenPaths.set(norm, name);
      }
      if (!fs.existsSync(path.join(rootDir, norm))) {
        problems.push(`provenance.json externalTrees registers missing ${norm}`);
      }
    }
  }
  problems.push(...checkExtraResourcesRegistration(rootDir, externalTrees));
  return problems;
}

/**
 * @param {string} vendorDir
 * @param {string[]} onDisk
 * @param {Record<string, Record<string, any>>} trees
 * @param {Record<string, Record<string, any>>} externalTrees
 * @returns {string[]}
 */
function checkReadmeTable(vendorDir, onDisk, trees, externalTrees) {
  const readmePath = path.join(vendorDir, 'README.md');
  if (!fs.existsSync(readmePath)) return ['vendor/README.md is missing'];
  /** @type {string[]} */
  const problems = [];
  const inReadme = readmeTreeNames(fs.readFileSync(readmePath, 'utf8'));
  for (const name of onDisk) {
    if (!inReadme.has(name)) problems.push(`vendor/${name} has no row in the README table`);
  }
  for (const name of Object.keys(externalTrees).sort()) {
    if (!inReadme.has(name)) problems.push(`external tree ${name} has no row in the README table`);
  }
  for (const name of inReadme) {
    if (!trees[name] && !externalTrees[name]) {
      problems.push(`README table row "${name}/" is not in provenance.json`);
    }
  }
  return problems;
}

/**
 * @param {Record<string, any>} data
 * @param {string} vendorDir
 * @param {string} name
 * @returns {{ entry: Record<string, any>, pkgDir: string, isExternal: boolean, displayName: string } | null}
 */
function resolveRegisteredTree(data, vendorDir, name) {
  const trees = data.trees ?? {};
  const externalTrees = data.externalTrees ?? {};
  if (trees[name]) {
    return {
      entry: trees[name],
      pkgDir: path.join(vendorDir, name),
      isExternal: false,
      displayName: `vendor/${name}`,
    };
  }
  if (externalTrees[name]) {
    const entry = externalTrees[name];
    const relPath = typeof entry.path === 'string' ? entry.path : name;
    return {
      entry,
      pkgDir: path.join(path.dirname(vendorDir), relPath),
      isExternal: true,
      displayName: normalizeRelPath(relPath),
    };
  }
  return null;
}

/**
 * Run the whole registration + consistency check. Returns problem strings.
 * @param {string} vendorDir
 * @param {{ only?: string, assertDesktopForks?: (vendorRoot: string, npmVersion: string) => void }} [options]
 * @returns {Promise<string[]>}
 */
export async function checkVendorProvenance(vendorDir, {
  only,
  assertDesktopForks: assertDesktopForksFn = assertDesktopForks,
} = {}) {
  /** @type {string[]} */
  const problems = [];
  const rootDir = path.dirname(vendorDir);
  const { data } = loadProvenance(vendorDir);
  const trees = data.trees ?? {};
  const externalTrees = data.externalTrees ?? {};
  const registered = Object.keys(trees).sort();
  const externalNames = Object.keys(externalTrees).sort();
  const onDisk = vendorTreeNames(vendorDir);

  for (const name of onDisk) {
    if (!trees[name]) problems.push(`vendor/${name} is not registered in provenance.json`);
  }
  for (const name of registered) {
    if (!onDisk.includes(name)) problems.push(`provenance.json registers missing vendor/${name}`);
  }
  problems.push(...checkExternalTreeRegistry(rootDir, trees, externalTrees));
  problems.push(...checkReadmeTable(vendorDir, onDisk, trees, externalTrees));

  const allNames = [...new Set([...registered, ...externalNames])].sort();
  const names = only ? [only] : allNames;
  for (const name of names) {
    const resolved = resolveRegisteredTree(data, vendorDir, name);
    if (!resolved) {
      problems.push(`--only target "${name}" is not registered`);
      continue;
    }
    const treeProblems = await checkTree(name, resolved.entry, vendorDir, {
      pkgDir: resolved.pkgDir,
      isExternal: resolved.isExternal,
      assertDesktopForksFn,
    });
    for (const problem of treeProblems) {
      problems.push(`${name}: ${problem}`);
    }
  }
  return problems;
}

/**
 * @param {string} name
 * @param {Record<string, any>} entry
 * @param {string} pkgDir
 * @param {string} displayName
 * @returns {boolean}
 */
function applyRecordMutation(name, entry, pkgDir, displayName) {
  if (entry.kind === 'rebuild' || entry.kind === 'hashed') {
    const commands = entry.recordCommands ?? entry.rebuild?.commands;
    if (!commands?.length) {
      throw new Error(`${displayName} declares no rebuild commands to record with`);
    }
    runCommands(commands, pkgDir, { esbuildHook: entry.esbuildHook !== false });
    if (!entry.hashed) return false;
    entry.hashed.sourceHash = hashFileSet(pkgDir, entry.hashed.sources ?? []).digest;
    entry.hashed.artifactHash = hashFileSet(pkgDir, entry.hashed.artifacts ?? []).digest;
    return true;
  }
  if (entry.kind === 'artifacts') {
    const result = hashFileSet(pkgDir, entry.artifacts?.paths ?? ['.']);
    if (result.missing.length) {
      throw new Error(`cannot record ${name}: missing ${result.missing.join(', ')}`);
    }
    entry.artifacts.artifactHash = result.digest;
    return true;
  }
  throw new Error(`${displayName} is kind "${entry.kind}" — nothing to record`);
}

/** Refresh a registration the legitimate way (see the file header). */
export async function recordTree(vendorDir, name) {
  const { file, data } = loadProvenance(vendorDir);
  const resolved = resolveRegisteredTree(data, vendorDir, name);
  if (!resolved) throw new Error(`${name} is not registered in provenance.json`);
  const wrote = applyRecordMutation(name, resolved.entry, resolved.pkgDir, resolved.displayName);
  if (!wrote) return { wrote: false, note: `rebuilt ${name} artifacts in place` };
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return { wrote: true, note: `updated ${file}` };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  const recordIndex = args.indexOf('--record');
  const onlyIndex = args.indexOf('--only');
  const vendorDir = path.join(repoRoot, 'vendor');
  try {
    if (recordIndex !== -1) {
      const name = args[recordIndex + 1];
      if (!name) throw new Error('--record requires a vendor directory name');
      const result = await recordTree(vendorDir, name);
      console.log(`[vendor] ${result.note}`);
    } else {
      const problems = await checkVendorProvenance(vendorDir, {
        only: onlyIndex !== -1 ? args[onlyIndex + 1] : undefined,
      });
      if (problems.length) {
        console.error(`[vendor] provenance check failed (${problems.length}):`);
        for (const problem of problems) console.error(`  ${problem}`);
        process.exitCode = 1;
      } else {
        console.log('[vendor] provenance and artifact consistency verified');
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
