'use strict';

/**
 * Low-level Harness `dsh-home` JSONL / Zstandard session file primitives.
 * Strictly accesses `<dshHome>/sessions/**` JSONL artifacts; never touches SQLite.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { createCloudError } = require('./crypto-envelope');

const ZSTD_MAGIC = 0xFD2FB528;
const DEFAULT_MAX_SESSION_LOG_BYTES = 64 * 1024 * 1024;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/** @param {Buffer | string} buf */
function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** @param {string} a @param {string} b */
function sha256EqualHex(a, b) {
  const normA = String(a || '').trim().toLowerCase();
  const normB = String(b || '').trim().toLowerCase();
  if (!SHA256_HEX_RE.test(normA) || !SHA256_HEX_RE.test(normB)) return false;
  return crypto.timingSafeEqual(Buffer.from(normA, 'utf8'), Buffer.from(normB, 'utf8'));
}

/**
 * Deterministic canonical JSON serialization matching `Wisle-Cloud`'s `computeBundleSha256`.
 * @param {unknown} value
 * @returns {string}
 */
function canonicalJsonStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(',')}]`;
  }
  const entries = Object.entries(/** @type {Record<string, unknown>} */ (value))
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : (a > b ? 1 : 0)));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJsonStringify(v)}`).join(',')}}`;
}

/** @param {Record<string, unknown>} manifest */
function computeBundleSha256(manifest) {
  return sha256Hex(canonicalJsonStringify(manifest));
}

/** @param {string} raw @param {string} label */
function assertNoTraversalString(raw, label) {
  if (typeof raw !== 'string') throw createCloudError('VALIDATION_ERROR', `${label} must be a string`);
  if (raw.includes('\0')) throw createCloudError('BUNDLE_PATH_TRAVERSAL', `Null byte forbidden in ${label}`);
  let current = raw;
  for (let pass = 0; pass < 2; pass += 1) {
    if (current.includes('..') || current.includes('\\')) {
      throw createCloudError('BUNDLE_PATH_TRAVERSAL', `Path traversal forbidden in ${label}`);
    }
    if (!current.includes('%')) break;
    try {
      const decoded = decodeURIComponent(current);
      if (decoded === current) break;
      current = decoded;
    } catch {
      throw createCloudError('VALIDATION_ERROR', `Malformed percent-encoding in ${label}`);
    }
  }
  if (current.includes('..') || current.includes('\\') || current.includes('\0')) {
    throw createCloudError('BUNDLE_PATH_TRAVERSAL', `Path traversal forbidden in ${label}`);
  }
  return current;
}

/** @param {string} subdir */
function assertSafeRelativeSubdir(subdir) {
  const clean = assertNoTraversalString(subdir, 'workspaceRef.relativeSubdir');
  if (clean !== '.' && (clean.startsWith('/') || /^[A-Za-z]:/.test(clean))) {
    throw createCloudError('BUNDLE_PATH_TRAVERSAL', 'relativeSubdir must be relative');
  }
}

/** @param {string} name */
function assertSafeLeafFilename(name) {
  const decoded = assertNoTraversalString(name, 'originalName');
  if (name.includes('/') || decoded.includes('/') || decoded.includes('\\') || decoded === '.' || decoded === '..') {
    throw createCloudError('BUNDLE_PATH_TRAVERSAL', 'Invalid filename with path separators');
  }
}

/** @param {string} raw @param {string} label */
function assertSafeSha256(raw, label) {
  const norm = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!SHA256_HEX_RE.test(norm)) {
    throw createCloudError('VALIDATION_ERROR', `Invalid ${label}: expected 64 lowercase hex chars`);
  }
  return norm;
}

const B64_INVALID = 255;
const B64_PAD = 64;
const B64_WS = 65;
const B64_TABLE = (() => {
  const table = new Uint8Array(128).fill(B64_INVALID);
  for (let c = 65; c <= 90; c += 1) table[c] = c - 65; // A-Z
  for (let c = 97; c <= 122; c += 1) table[c] = c - 71; // a-z
  for (let c = 48; c <= 57; c += 1) table[c] = c + 4; // 0-9
  table[43] = 62; // +
  table[47] = 63; // /
  table[61] = B64_PAD; // =
  table[9] = B64_WS; // \t
  table[10] = B64_WS; // \n
  table[11] = B64_WS; // \v
  table[12] = B64_WS; // \f
  table[13] = B64_WS; // \r
  table[32] = B64_WS; // space
  return table;
})();

/** @param {string} raw @param {number} index */
function classifyBase64Char(raw, index) {
  const code = raw.charCodeAt(index);
  if (code < 128) return B64_TABLE[code];
  return /\s/.test(raw[index]) ? B64_WS : B64_INVALID;
}

/**
 * Validate strict Base64 syntax (ignoring whitespace) without allocating a copy of `raw`.
 * @param {string} raw
 * @param {string} label
 */
function scanStrictBase64(raw, label) {
  let nonWsCount = 0;
  let padCount = 0;
  let hasWhitespace = false;
  for (let i = 0; i < raw.length; i += 1) {
    const cls = classifyBase64Char(raw, i);
    if (cls === B64_WS) {
      hasWhitespace = true;
      continue;
    }
    if (cls === B64_INVALID) {
      throw createCloudError('VALIDATION_ERROR', `${label} is invalid base64`);
    }
    if (padCount > 0) {
      if (cls === B64_PAD && padCount === 1 && (nonWsCount & 3) === 3) {
        padCount = 2;
        nonWsCount += 1;
        continue;
      }
      throw createCloudError('VALIDATION_ERROR', `${label} is invalid base64`);
    }
    if (cls === B64_PAD) {
      if ((nonWsCount & 3) < 2) {
        throw createCloudError('VALIDATION_ERROR', `${label} is invalid base64`);
      }
      padCount = 1;
      nonWsCount += 1;
      continue;
    }
    nonWsCount += 1;
  }
  if ((nonWsCount & 3) !== 0) {
    throw createCloudError('VALIDATION_ERROR', `${label} is invalid base64`);
  }
  return { nonWsCount, padCount, hasWhitespace };
}

/**
 * Decode already-validated Base64 containing whitespace directly into a pre-sized Buffer.
 * @param {string} raw
 * @param {number} decodedBytes
 */
function decodeWhitespaceBase64(raw, decodedBytes) {
  const out = Buffer.allocUnsafe(decodedBytes);
  let outPos = 0;
  let acc = 0;
  let quadPos = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const cls = classifyBase64Char(raw, i);
    if (cls === B64_WS || cls === B64_PAD) continue;
    acc = (acc << 6) | cls;
    quadPos += 1;
    if (quadPos === 4) {
      out[outPos++] = (acc >>> 16) & 0xff;
      out[outPos++] = (acc >>> 8) & 0xff;
      out[outPos++] = acc & 0xff;
      acc = 0;
      quadPos = 0;
    }
  }
  if (quadPos === 2) {
    out[outPos++] = (acc >>> 4) & 0xff;
  } else if (quadPos === 3) {
    out[outPos++] = (acc >>> 10) & 0xff;
    out[outPos++] = (acc >>> 2) & 0xff;
  }
  return out;
}

/** @param {string} raw @param {string} label @param {number} [maxBytes] @param {string} [tooLargeCode] */
function decodeStrictBase64(raw, label, maxBytes = DEFAULT_MAX_SESSION_LOG_BYTES, tooLargeCode = 'VALIDATION_ERROR') {
  if (typeof raw !== 'string') throw createCloudError('VALIDATION_ERROR', `${label} must be base64`);
  if (raw.length === 0) return Buffer.alloc(0);
  const { nonWsCount, padCount, hasWhitespace } = scanStrictBase64(raw, label);
  if (nonWsCount === 0) return Buffer.alloc(0);
  const decodedBytes = (nonWsCount / 4) * 3 - padCount;
  if (decodedBytes > maxBytes) {
    throw createCloudError(tooLargeCode, `${label} exceeds size limit (${maxBytes} bytes)`);
  }
  const out = hasWhitespace ? decodeWhitespaceBase64(raw, decodedBytes) : Buffer.from(raw, 'base64');
  if (out.byteLength > maxBytes) {
    throw createCloudError(tooLargeCode, `${label} exceeds size limit (${maxBytes} bytes)`);
  }
  return out;
}

/** @param {string} root @param {string} target */
function isRelativeInside(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** @param {string} root @param {string} target */
function assertContainedPath(root, target) {
  const absRoot = path.resolve(root);
  const absTarget = path.resolve(target);
  const rel = path.relative(absRoot, absTarget);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw createCloudError('BUNDLE_PATH_TRAVERSAL', `Path escapes container root: ${target}`);
  }
  return absTarget;
}

/** @param {string} targetPath */
function lstatIfExists(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * @param {string} cursor
 * @param {string | null} rootReal
 * @returns {import('node:fs').Stats | null}
 */
function verifyPathSegmentNoSymlink(cursor, rootReal) {
  const st = lstatIfExists(cursor);
  if (!st) return null;
  if (st.isSymbolicLink()) {
    throw createCloudError('BUNDLE_PATH_TRAVERSAL', `Symlink forbidden at path segment: ${cursor}`);
  }
  if (rootReal && !isRelativeInside(rootReal, fs.realpathSync.native(cursor))) {
    throw createCloudError('BUNDLE_PATH_TRAVERSAL', `Realpath escapes container root: ${cursor}`);
  }
  return st;
}

/**
 * Walk every path segment under `rootDir` up to `targetPath` using `lstatSync`
 * (never `existsSync`, so dangling symlinks are caught too) and verify realpath containment.
 * @param {string} rootDir
 * @param {string} targetPath
 * @param {{ forbidTargetDirectory?: boolean, verifiedDirs?: Set<string> }} [opts]
 * @returns {{ safePath: string, targetStat: import('node:fs').Stats | null }}
 */
function assertNoSymlinkSegmentsUnder(rootDir, targetPath, opts = {}) {
  const absRoot = path.resolve(rootDir);
  const absTarget = assertContainedPath(absRoot, targetPath);
  const verifiedDirs = opts.verifiedDirs instanceof Set ? opts.verifiedDirs : null;
  const rootStat = lstatIfExists(absRoot);
  if (rootStat?.isSymbolicLink()) {
    throw createCloudError('BUNDLE_PATH_TRAVERSAL', `Symlink forbidden at container root: ${absRoot}`);
  }
  const rootReal = rootStat ? fs.realpathSync.native(absRoot) : null;
  const segments = path.relative(absRoot, absTarget).split(path.sep).filter(Boolean);
  let cursor = absRoot;
  let lastStat = null;
  for (let i = 0; i < segments.length; i += 1) {
    cursor = path.join(cursor, segments[i]);
    const isLast = i === segments.length - 1;
    if (verifiedDirs && !isLast && verifiedDirs.has(cursor)) continue;
    const st = verifyPathSegmentNoSymlink(cursor, rootReal);
    if (!st) {
      lastStat = null;
      break;
    }
    if (verifiedDirs && !isLast && st.isDirectory()) verifiedDirs.add(cursor);
    if (isLast) lastStat = st;
  }
  if (opts.forbidTargetDirectory && lastStat?.isDirectory()) {
    throw createCloudError('BUNDLE_PATH_TRAVERSAL', `Directory forbidden at file target: ${absTarget}`);
  }
  return { safePath: absTarget, targetStat: lastStat };
}

/**
 * Injective path-segment encoder matching `dsh-session-persistence-jsonl`.
 * @param {string} raw
 */
function encodeSegment(raw) {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw createCloudError('VALIDATION_ERROR', 'Session path segment must be non-empty');
  }
  if (raw === '.') return '~002E';
  if (raw === '..') return '~002E~002E';
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    const ch = String.fromCharCode(code);
    out += (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch))
      ? ch
      : `~${code.toString(16).toUpperCase().padStart(4, '0')}`;
  }
  return out;
}

/**
 * Readable project directory key matching `dsh-session-persistence-jsonl`.
 * @param {string} cwd
 */
function projectKey(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) {
    throw createCloudError('VALIDATION_ERROR', 'Project cwd must be non-empty');
  }
  let readable = '';
  let sepRun = false;
  for (let i = 0; i < cwd.length; i += 1) {
    const code = cwd.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!sepRun) readable += '-';
      sepRun = true;
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      sepRun = false;
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`;
      sepRun = false;
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root';
  return `--${slug.slice(0, 251)}--`;
}

/**
 * Advance over Zstandard frame blocks starting at `offset`; returns next offset or `-1` if incomplete.
 * @param {Buffer} buffer
 * @param {number} offset
 */
function skipZstdBlocks(buffer, offset) {
  let cursor = offset;
  while (true) {
    if (buffer.length - cursor < 3) return -1;
    const blk = buffer.readUIntLE(cursor, 3);
    cursor += 3;
    const lastBlock = (blk & 1) !== 0;
    const blkType = (blk >>> 1) & 0x03;
    if (blkType === 0x03) throw createCloudError('BUNDLE_CORRUPT_LOG', 'Invalid Zstd block type');
    const payloadBytes = blkType === 0x01 ? 1 : (blk >>> 3);
    if (buffer.length - cursor < payloadBytes) return -1;
    cursor += payloadBytes;
    if (lastBlock) return cursor;
  }
}

/**
 * Scan complete concatenated Zstandard frames in `buffer`.
 * @param {Buffer} buffer
 */
function scanZstdFrames(buffer) {
  /** @type {Array<{ start: number, end: number }>} */
  const frames = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 5 || buffer.readUInt32LE(offset) !== ZSTD_MAGIC) break;
    offset += 4;
    const descriptor = buffer.readUInt8(offset++);
    if ((descriptor & 0x18) !== 0) {
      throw createCloudError('BUNDLE_CORRUPT_LOG', `Invalid Zstd frame descriptor at byte ${offset - 1}`);
    }
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictFlag = descriptor & 0x03;
    const dictBytes = dictFlag === 3 ? 4 : dictFlag;
    const sizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : (1 << contentSizeFlag);
    const hdrTail = (singleSegment ? 0 : 1) + dictBytes + sizeBytes;
    if (buffer.length - offset < hdrTail) break;
    offset = skipZstdBlocks(buffer, offset + hdrTail);
    if (offset < 0) break;
    if (checksum) {
      if (buffer.length - offset < 4) break;
      offset += 4;
    }
    frames.push({ start, end: offset });
  }
  return frames;
}

/**
 * Decode a local `.jsonl` or concatenated-frame `.jsonl.zstd` session log buffer with output cap.
 * @param {Buffer} raw
 * @param {boolean} isZstd
 * @param {number} [maxOutputBytes]
 */
function decodeSessionLogBytes(raw, isZstd, maxOutputBytes = DEFAULT_MAX_SESSION_LOG_BYTES) {
  const cap = Number.isFinite(maxOutputBytes) && Number(maxOutputBytes) > 0
    ? Number(maxOutputBytes)
    : DEFAULT_MAX_SESSION_LOG_BYTES;
  if (!isZstd) {
    if (raw.byteLength > cap) {
      throw createCloudError('BUNDLE_TOO_LARGE', `Session log exceeds maximum size (${cap} bytes)`);
    }
    return raw;
  }
  if (typeof zlib.zstdDecompressSync !== 'function') {
    throw createCloudError('ZSTD_UNAVAILABLE', 'Node runtime does not support zstdDecompressSync');
  }
  const frames = scanZstdFrames(raw);
  if (frames.length === 0) return Buffer.alloc(0);
  /** @type {Buffer[]} */
  const chunks = [];
  let totalBytes = 0;
  for (const frame of frames) {
    const remaining = cap - totalBytes;
    if (remaining <= 0) {
      throw createCloudError('BUNDLE_TOO_LARGE', `Decompressed session log exceeds maximum size (${cap} bytes)`);
    }
    let chunk;
    try {
      chunk = zlib.zstdDecompressSync(raw.subarray(frame.start, frame.end), { maxOutputLength: remaining });
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'ERR_BUFFER_TOO_LARGE') {
        throw createCloudError('BUNDLE_TOO_LARGE', `Decompressed session log exceeds maximum size (${cap} bytes)`);
      }
      throw createCloudError('BUNDLE_CORRUPT_LOG', 'Failed to decompress Zstandard session log frame');
    }
    totalBytes += chunk.byteLength;
    if (totalBytes > cap) {
      throw createCloudError('BUNDLE_TOO_LARGE', `Decompressed session log exceeds maximum size (${cap} bytes)`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, totalBytes);
}

/**
 * Compress header and events into a valid multi-frame Zstandard JSONL artifact (checksum enabled).
 * @param {string} headerJsonLine
 * @param {string} eventsText
 */
function encodeSessionLogZstd(headerJsonLine, eventsText) {
  if (typeof zlib.zstdCompressSync !== 'function') {
    throw createCloudError('ZSTD_UNAVAILABLE', 'Node runtime does not support zstdCompressSync');
  }
  const zstdOpts = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } };
  const frame1 = zlib.zstdCompressSync(Buffer.from(`${headerJsonLine}\n`, 'utf8'), zstdOpts);
  if (!eventsText) return frame1;
  const frame2 = zlib.zstdCompressSync(Buffer.from(eventsText, 'utf8'), zstdOpts);
  return Buffer.concat([frame1, frame2]);
}

/**
 * Resolve candidate session directories beneath `sessionsRoot`.
 * @param {string} sessionsRoot
 * @param {string} encodedId
 * @param {string | undefined} cwd
 */
function listCandidateSessionDirs(sessionsRoot, encodedId, cwd) {
  if (cwd !== undefined) {
    return [path.join(sessionsRoot, cwd ? projectKey(cwd) : '_no-cwd', encodedId)];
  }
  return fs.readdirSync(sessionsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => path.join(sessionsRoot, entry.name, encodedId));
}

/**
 * Pick the highest-generation JSONL file inside one candidate directory.
 * @param {string} sessionsRoot
 * @param {string} dir
 * @param {{ path: string, version: number, isZstd: boolean } | null} currentBest
 */
function pickBestSessionLogInDir(sessionsRoot, dir, currentBest) {
  if (!fs.existsSync(dir)) return currentBest;
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) return currentBest;
  let best = currentBest;
  for (const fileEntry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!fileEntry.isFile() || fileEntry.isSymbolicLink()) continue;
    const m = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/.exec(fileEntry.name);
    if (!m) continue;
    const version = m[1] ? Number(m[1]) : 0;
    const isZstd = Boolean(m[2]);
    const fullPath = assertContainedPath(sessionsRoot, path.join(dir, fileEntry.name));
    if (!best || version > best.version || (version === best.version && isZstd && !best.isZstd)) {
      best = { path: fullPath, version, isZstd };
    }
  }
  return best;
}

/**
 * Locate the highest-generation JSONL session artifact for `sessionId` under `dshHome/sessions`.
 * Never reads SQLite databases.
 * @param {string} dshHome
 * @param {string} sessionId
 * @param {string | undefined} [cwd]
 */
function findLocalSessionLogFile(dshHome, sessionId, cwd) {
  const sessionsRoot = path.join(path.resolve(dshHome), 'sessions');
  if (!fs.existsSync(sessionsRoot)) {
    throw createCloudError('SESSION_NOT_FOUND', `Local sessions directory not found under ${dshHome}`);
  }
  const encodedId = encodeSegment(sessionId);
  let best = null;
  for (const dir of listCandidateSessionDirs(sessionsRoot, encodedId, cwd)) {
    best = pickBestSessionLogInDir(sessionsRoot, dir, best);
  }
  if (!best) {
    throw createCloudError('SESSION_NOT_FOUND', `Local JSONL session log not found for ${sessionId}`);
  }
  return best;
}

module.exports = {
  SHA256_HEX_RE,
  sha256Hex,
  sha256EqualHex,
  computeBundleSha256,
  assertSafeRelativeSubdir,
  assertSafeLeafFilename,
  assertSafeSha256,
  decodeStrictBase64,
  assertNoSymlinkSegmentsUnder,
  encodeSegment,
  projectKey,
  decodeSessionLogBytes,
  encodeSessionLogZstd,
  findLocalSessionLogFile,
};
