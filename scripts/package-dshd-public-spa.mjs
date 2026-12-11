#!/usr/bin/env node
/**
 * Deterministically build, stamp, and verify the mobile/web SPA release bundle.
 *
 * Produces:
 *   <out>/bundle/                       Stamped self-contained mobile/web tree (zero *.test.js)
 *   <out>/SHA256SUMS                    Sorted SHA-256 checksums for every file in bundle/
 *   <out>/dshd-mobile-spa-<stamp>.tar.gz         Deterministic POSIX ustar gzip archive
 *   <out>/dshd-mobile-spa-<stamp>.tar.gz.sha256  SHA-256 checksum for the release archive
 *   <out>/manifest.json                 Release metadata (stamp, assets, checksums, archive)
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { atomicWriteFileSync, safeRemoveSync } from '../src/shared/fs-safe.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_LOCAL_ROOT = join(ROOT, 'mobile', 'web');
export const DEFAULT_OUT_DIR = join(ROOT, '.tmp', 'mobile-spa-release');
export const DEFAULT_BASE_PATH = '/dshd/';
export const STAMP_RE = /^[A-Za-z0-9._-]+$/;

/**
 * @param {string} basePath
 * @returns {string}
 */
export function normalizeBasePath(basePath = DEFAULT_BASE_PATH) {
  const trimmed = String(basePath || '').trim();
  if (!trimmed) return DEFAULT_BASE_PATH;
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return withLeading.endsWith('/') ? withLeading : `${withLeading}/`;
}

/**
 * @param {Date} [now]
 * @returns {string}
 */
export function createDeployStamp(now = new Date()) {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

/**
 * @param {string} stamp
 * @returns {string}
 */
export function assertValidStamp(stamp) {
  const value = String(stamp || '').trim();
  if (!value || !STAMP_RE.test(value) || value === '.' || value === '..' || value.includes('..')) {
    throw new Error(`Invalid deploy stamp "${value}": must match ${STAMP_RE} without ".."`);
  }
  return value;
}

/**
 * @param {string} rootDir
 * @param {string} filePath
 * @returns {string}
 */
function toPosixRel(rootDir, filePath) {
  return relative(rootDir, filePath).split(sep).join('/');
}

/**
 * @param {string} relPosix
 * @returns {boolean}
 */
export function shouldSkipFile(relPosix) {
  return relPosix.split('/').some((part) => part.endsWith('.test.js'));
}

/**
 * @param {string} rootDir
 * @param {string} [dir]
 * @param {Array<{ local: string, rel: string }>} [acc]
 * @returns {Array<{ local: string, rel: string }>}
 */
export function collectMobileWebFiles(rootDir, dir = rootDir, acc = []) {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      collectMobileWebFiles(rootDir, full, acc);
      continue;
    }
    const rel = toPosixRel(rootDir, full);
    if (shouldSkipFile(rel)) continue;
    acc.push({ local: full, rel });
  }
  return acc.sort((a, b) => a.rel.localeCompare(b.rel));
}

/**
 * @param {string} html
 * @param {string} [basePath]
 * @returns {{ html: string, changed: boolean }}
 */
export function injectBaseHref(html, basePath = DEFAULT_BASE_PATH) {
  const normalized = normalizeBasePath(basePath);
  const existing = html.match(/<base\s+href=(["'])([^"']+)\1\s*\/?>/i);
  if (existing) {
    if (existing[2] === normalized) {
      return { html, changed: false };
    }
    return {
      html: html.replace(existing[0], `<base href="${normalized}">`),
      changed: true,
    };
  }
  if (!html.includes('<head>')) {
    throw new Error('mobile/web/index.html has no <head> tag');
  }
  return {
    html: html.replace('<head>', `<head>\n  <base href="${normalized}">`),
    changed: true,
  };
}

/**
 * @param {string} html
 * @param {string} stamp
 * @returns {{ html: string, count: number, stampedAssets: string[] }}
 */
export function stampAssetVersions(html, stamp) {
  const safeStamp = assertValidStamp(stamp);
  const pattern = /(href|src)=(["'])(\.\/[^"'?]+\.(?:css|m?js))(?:\?v=[^"']*)?\2/g;
  let count = 0;
  /** @type {string[]} */
  const stampedAssets = [];
  const nextHtml = html.replace(pattern, (_match, attr, quote, assetPath) => {
    count += 1;
    const cleanRel = assetPath.replace(/^\.\//, '');
    const stamped = `${cleanRel}?v=${safeStamp}`;
    if (!stampedAssets.includes(stamped)) {
      stampedAssets.push(stamped);
    }
    return `${attr}=${quote}${assetPath}?v=${safeStamp}${quote}`;
  });
  return { html: nextHtml, count, stampedAssets };
}

/**
 * @param {string} source
 * @param {string} stamp
 * @returns {{ source: string, count: number }}
 */
export function stampModuleVersions(source, stamp) {
  const safeStamp = assertValidStamp(stamp);
  const pattern = /(from\s+|import\s*(?:\(\s*)?)(["'])(\.{1,2}\/[^"'?]+\.m?js)(?:\?v=[^"']*)?\2/g;
  let count = 0;
  const nextSource = source.replace(pattern, (_match, prefix, quote, specifier) => {
    count += 1;
    return `${prefix}${quote}${specifier}?v=${safeStamp}${quote}`;
  });
  return { source: nextSource, count };
}

/**
 * Pre-deploy source guards matching mobile/web deploy & app-structure contracts.
 * @param {string} localRoot
 * @param {Array<{ local: string, rel: string }>} files
 * @returns {void}
 */
export function validateMobileWebSources(localRoot, files) {
  const relSet = new Set(files.map((f) => f.rel));
  if (!relSet.has('index.html')) {
    throw new Error('mobile/web/index.html missing');
  }
  if (!relSet.has('host/backend.js') || !relSet.has('host/catalog.js')) {
    throw new Error('mobile/web/host/backend.js or catalog.js missing; host cutover must be uploaded');
  }
  const appJsPath = join(localRoot, 'app.js');
  const appSessionPath = join(localRoot, 'app', 'session.js');
  if (!existsSync(appJsPath) || !existsSync(appSessionPath)) {
    throw new Error('mobile/web/app.js or mobile/web/app/session.js missing');
  }
  const appJs = readFileSync(appJsPath, 'utf8');
  // #442: the SPA catalog call moved from app.js into app/session.js during the
  // split; the guard checks its new home so a stale pre-split tree still fails.
  const appSessionJs = readFileSync(appSessionPath, 'utf8');
  if (appJs.includes('fetchAgents') || appSessionJs.includes('fetchAgents')) {
    throw new Error('refuse to publish SPA sources that still mention fetchAgents');
  }
  if (!appSessionJs.includes("hostCall(client, 'session.list'")) {
    throw new Error('refuse to publish SPA without hostCall session.list');
  }

  // Enforce mobile/web/app-structure.test.js:L59-L75 and mobile/web/ui/dom.js:L3-L6:
  // relative imports in mobile/web/app/*.js must stay inside mobile/web/ and
  // sibling imports must carry ?v= stamps.
  const appDir = join(localRoot, 'app');
  if (existsSync(appDir)) {
    const appFiles = readdirSync(appDir).filter((f) => f.endsWith('.js') && !f.endsWith('.test.js')).sort();
    for (const file of appFiles) {
      const text = readFileSync(join(appDir, file), 'utf8');
      for (const match of text.matchAll(/from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
        const spec = match[1] || match[2];
        if (!/^\.{1,2}\//.test(spec)) {
          throw new Error(`mobile/web/app/${file}: unexpected bare specifier ${spec}`);
        }
        const [specPath, query] = spec.split('?v=');
        const resolvedRel = posix.normalize(posix.join('app', specPath));
        if (resolvedRel.startsWith('..') || !relSet.has(resolvedRel)) {
          throw new Error(`mobile/web/app/${file}: ${spec} does not resolve inside mobile/web`);
        }
        if (specPath.startsWith('./') && !query) {
          throw new Error(`mobile/web/app/${file}: sibling import ${spec} missing ?v= stamp`);
        }
      }
    }
  }
}

/**
 * Verify a stamped bundle directory matches all deploy contracts.
 * @param {string} bundleDir
 * @param {string} stamp
 * @param {string} basePath
 * @returns {void}
 */
export function verifyStampedBundle(bundleDir, stamp, basePath) {
  const safeStamp = assertValidStamp(stamp);
  const normalizedBase = normalizeBasePath(basePath);
  const bundleFiles = collectMobileWebFiles(bundleDir);
  // Check raw directory walk for any stray *.test.js files.
  /** @param {string} dir */
  const assertNoTestFiles = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) {
        assertNoTestFiles(full);
      } else if (name.endsWith('.test.js')) {
        throw new Error(`Stamped bundle must not contain test file: ${toPosixRel(bundleDir, full)}`);
      }
    }
  };
  assertNoTestFiles(bundleDir);

  const relSet = new Set(bundleFiles.map((f) => f.rel));
  const indexHtml = readFileSync(join(bundleDir, 'index.html'), 'utf8');
  if (!indexHtml.includes(`<base href="${normalizedBase}">`)) {
    throw new Error(`Stamped index.html missing <base href="${normalizedBase}">`);
  }
  if (!indexHtml.includes(`./app.js?v=${safeStamp}`)) {
    throw new Error(`Stamped index.html missing ./app.js?v=${safeStamp}`);
  }
  if (!indexHtml.includes(`./app.css?v=${safeStamp}`)) {
    throw new Error(`Stamped index.html missing ./app.css?v=${safeStamp}`);
  }

  for (const file of bundleFiles) {
    if (!file.rel.startsWith('app/') || !file.rel.endsWith('.js')) continue;
    const text = readFileSync(file.local, 'utf8');
    for (const match of text.matchAll(/from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      const spec = match[1] || match[2];
      const [specPath, query] = spec.split('?v=');
      const resolvedRel = posix.normalize(posix.join(posix.dirname(file.rel), specPath));
      if (resolvedRel.startsWith('..') || !relSet.has(resolvedRel)) {
        throw new Error(`Stamped ${file.rel}: ${spec} does not resolve inside bundle`);
      }
      if (query !== safeStamp) {
        throw new Error(`Stamped ${file.rel}: ${spec} expected ?v=${safeStamp}`);
      }
    }
  }
}

/**
 * @param {Buffer} buffer
 * @returns {string}
 */
export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * Split a POSIX relative path into POSIX ustar (prefix, name) fields.
 * @param {string} relPath
 * @returns {{ name: string, prefix: string }}
 */
function splitUstarPath(relPath) {
  const bytes = Buffer.byteLength(relPath, 'utf8');
  if (bytes <= 100) {
    return { name: relPath, prefix: '' };
  }
  const idx = relPath.indexOf('/', Math.max(0, relPath.length - 101));
  if (idx > 0) {
    const prefix = relPath.slice(0, idx);
    const name = relPath.slice(idx + 1);
    if (Buffer.byteLength(prefix, 'utf8') <= 155 && Buffer.byteLength(name, 'utf8') <= 100) {
      return { name, prefix };
    }
  }
  throw new Error(`Tar entry path exceeds POSIX ustar limits: ${relPath}`);
}

/**
 * Build a 512-byte POSIX ustar header block for a regular file.
 * @param {string} relPath
 * @param {number} size
 * @param {number} mode
 * @returns {Buffer}
 */
function createUstarHeader(relPath, size, mode) {
  const header = Buffer.alloc(512, 0);
  const { name, prefix } = splitUstarPath(relPath);
  header.write(name, 0, 100, 'utf8');
  header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header.write('0', 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  header.write('root', 265, 32, 'ascii');
  header.write('root', 297, 32, 'ascii');
  header.write('0000000\0', 329, 8, 'ascii');
  header.write('0000000\0', 337, 8, 'ascii');
  if (prefix) {
    header.write(prefix, 345, 155, 'utf8');
  }
  let sum = 0;
  for (let i = 0; i < 512; i += 1) {
    sum += header[i];
  }
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

/**
 * Create a deterministic `.tar.gz` buffer from sorted `(rel, content)` entries.
 * @param {Array<{ rel: string, content: Buffer, mode?: number }>} entries
 * @returns {Buffer}
 */
export function createDeterministicTarGz(entries) {
  const sorted = [...entries].sort((a, b) => a.rel.localeCompare(b.rel));
  /** @type {Buffer[]} */
  const chunks = [];
  for (const entry of sorted) {
    const mode = entry.mode ?? 0o644;
    chunks.push(createUstarHeader(entry.rel, entry.content.length, mode));
    chunks.push(entry.content);
    const rem = entry.content.length % 512;
    if (rem !== 0) {
      chunks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  const tarBuffer = Buffer.concat(chunks);
  const gzBuffer = gzipSync(tarBuffer, { level: 9 });
  // Zero gzip header mtime (bytes 4..7) and pin OS byte (byte 9) to Unix (3)
  // for cross-platform bit-for-bit determinism.
  if (gzBuffer.length >= 10) {
    gzBuffer[4] = 0;
    gzBuffer[5] = 0;
    gzBuffer[6] = 0;
    gzBuffer[7] = 0;
    gzBuffer[9] = 3;
  }
  return gzBuffer;
}

/**
 * @typedef {object} PackageResult
 * @property {string} deployStamp
 * @property {string} basePath
 * @property {string} outputDir
 * @property {string} bundleDir
 * @property {string} archiveName
 * @property {string} archivePath
 * @property {string} archiveSha256
 * @property {string} archiveSha256Path
 * @property {string} checksumsPath
 * @property {string} manifestPath
 * @property {number} fileCount
 * @property {number} stampedModuleRefs
 * @property {string[]} stampedAssets
 * @property {Record<string, string>} checksums
 */

/**
 * Package, stamp, checksum, and verify `mobile/web` into `outputDir`.
 * @param {{ localRoot?: string, outputDir?: string, deployStamp?: string, basePath?: string }} [options]
 * @returns {PackageResult}
 */
export function packageMobileSpa(options = {}) {
  const localRoot = resolve(options.localRoot || DEFAULT_LOCAL_ROOT);
  const outputDir = resolve(options.outputDir || DEFAULT_OUT_DIR);
  const deployStamp = assertValidStamp(options.deployStamp || process.env.DSHD_DEPLOY_STAMP || createDeployStamp());
  const basePath = normalizeBasePath(options.basePath || process.env.DSHD_PUBLIC_BASE_PATH || DEFAULT_BASE_PATH);

  const files = collectMobileWebFiles(localRoot);
  validateMobileWebSources(localRoot, files);

  const bundleDir = join(outputDir, 'bundle');
  safeRemoveSync(bundleDir);
  mkdirSync(bundleDir, { recursive: true });

  /** @type {Array<{ rel: string, content: Buffer }>} */
  const bundleEntries = [];
  /** @type {Record<string, string>} */
  const checksums = {};
  let stampedModuleRefs = 0;
  /** @type {string[]} */
  let stampedAssets = [];

  for (const item of files) {
    /** @type {Buffer} */
    let content;
    if (item.rel === 'index.html') {
      const rawHtml = readFileSync(item.local, 'utf8');
      const withBase = injectBaseHref(rawHtml, basePath);
      const stamped = stampAssetVersions(withBase.html, deployStamp);
      stampedAssets = stamped.stampedAssets;
      content = Buffer.from(stamped.html, 'utf8');
    } else if (item.rel.endsWith('.js') || item.rel.endsWith('.mjs')) {
      const rawSource = readFileSync(item.local, 'utf8');
      const stamped = stampModuleVersions(rawSource, deployStamp);
      stampedModuleRefs += stamped.count;
      content = Buffer.from(stamped.source, 'utf8');
    } else {
      content = readFileSync(item.local);
    }

    const dest = join(bundleDir, ...item.rel.split('/'));
    mkdirSync(dirname(dest), { recursive: true });
    atomicWriteFileSync(dest, content, { mode: 0o644 });
    checksums[item.rel] = sha256Hex(content);
    bundleEntries.push({ rel: item.rel, content });
  }

  verifyStampedBundle(bundleDir, deployStamp, basePath);

  const checksumLines = Object.keys(checksums)
    .sort()
    .map((relPath) => `${checksums[relPath]}  ${relPath}`);
  const checksumText = `${checksumLines.join('\n')}\n`;
  const checksumsPath = join(outputDir, 'SHA256SUMS');
  const bundleChecksumsPath = join(bundleDir, 'SHA256SUMS');
  atomicWriteFileSync(checksumsPath, checksumText, { encoding: 'utf8', mode: 0o644 });
  atomicWriteFileSync(bundleChecksumsPath, checksumText, { encoding: 'utf8', mode: 0o644 });

  const manifestData = {
    deployStamp,
    basePath,
    fileCount: bundleEntries.length,
    stampedModuleRefs,
    stampedAssets,
    checksums,
  };
  const bundleManifestText = `${JSON.stringify(manifestData, null, 2)}\n`;
  atomicWriteFileSync(join(bundleDir, 'manifest.json'), bundleManifestText, { encoding: 'utf8', mode: 0o644 });

  const archiveEntries = [
    ...bundleEntries,
    { rel: 'SHA256SUMS', content: Buffer.from(checksumText, 'utf8') },
    { rel: 'manifest.json', content: Buffer.from(bundleManifestText, 'utf8') },
  ];
  const archiveName = `dshd-mobile-spa-${deployStamp}.tar.gz`;
  const archivePath = join(outputDir, archiveName);
  const archiveBuffer = createDeterministicTarGz(archiveEntries);
  atomicWriteFileSync(archivePath, archiveBuffer, { mode: 0o644 });

  const archiveSha256 = sha256Hex(archiveBuffer);
  const archiveSha256Path = join(outputDir, `${archiveName}.sha256`);
  atomicWriteFileSync(archiveSha256Path, `${archiveSha256}  ${archiveName}\n`, { encoding: 'utf8', mode: 0o644 });

  const manifestPath = join(outputDir, 'manifest.json');
  const fullManifest = {
    ...manifestData,
    archiveName,
    archiveSha256,
  };
  atomicWriteFileSync(manifestPath, `${JSON.stringify(fullManifest, null, 2)}\n`, { encoding: 'utf8', mode: 0o644 });

  return {
    deployStamp,
    basePath,
    outputDir,
    bundleDir,
    archiveName,
    archivePath,
    archiveSha256,
    archiveSha256Path,
    checksumsPath,
    manifestPath,
    fileCount: bundleEntries.length,
    stampedModuleRefs,
    stampedAssets,
    checksums,
  };
}

/**
 * @param {string[]} argv
 * @returns {{ outDir: string, stamp?: string, basePath?: string, json: boolean }}
 */
function parseCliArgs(argv) {
  let outDir = DEFAULT_OUT_DIR;
  /** @type {string | undefined} */
  let stamp;
  /** @type {string | undefined} */
  let basePath;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out' && argv[i + 1]) {
      outDir = argv[i + 1];
      i += 1;
    } else if (arg === '--stamp' && argv[i + 1]) {
      stamp = argv[i + 1];
      i += 1;
    } else if (arg === '--base-path' && argv[i + 1]) {
      basePath = argv[i + 1];
      i += 1;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/package-dshd-public-spa.mjs [--out <dir>] [--stamp <stamp>] [--base-path </dshd/>] [--json]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { outDir, stamp, basePath, json };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    const result = packageMobileSpa({
      outputDir: args.outDir,
      deployStamp: args.stamp,
      basePath: args.basePath,
    });
    if (args.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`packaged mobile/web release ${result.deployStamp}`);
      console.log(`  files: ${result.fileCount} (excluded **/*.test.js)`);
      console.log(`  stamped module refs: ${result.stampedModuleRefs}`);
      console.log(`  stamped assets: ${result.stampedAssets.join(', ')}`);
      console.log(`  archive: ${result.archivePath}`);
      console.log(`  archive sha256: ${result.archiveSha256}`);
      console.log(`  manifest: ${result.manifestPath}`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
