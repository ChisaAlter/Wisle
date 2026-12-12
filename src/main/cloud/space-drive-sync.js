'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteFile, renameWithRetry, safeRemove } = require('../../shared/fs-safe');
const { constantTimeEqual } = require('../../shared/secret');
const { assertUrlNotBlockedControlOrigin } = require('./control-origin-guard');
const {
  createCloudError,
  errorMessageOf,
  isPlainObject,
  normalizeNonEmptyId,
  normalizeServerOrigin,
} = require('./crypto-envelope');

const DEFAULT_CHUNK_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const CONTENT_RANGE_RE = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i;

/** @param {Buffer | Uint8Array} data @returns {string} */
function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** @param {string} filePath @returns {Promise<{ sha256: string, bytes: number }>} */
async function hashFileSha256(filePath) {
  return await new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.byteLength;
      hash.update(buf);
    });
    stream.once('error', reject);
    stream.once('end', () => resolve({ sha256: hash.digest('hex'), bytes }));
  });
}

/** @param {unknown} rawPath @returns {string} */
function normalizeArtifactPath(rawPath) {
  const cleaned = String(rawPath ?? '').trim().replaceAll('\\', '/').replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('\0')) {
    throw createCloudError('VALIDATION_ERROR', 'artifactPath must be a non-empty relative POSIX path');
  }
  const segments = cleaned.split('/').filter(Boolean);
  if (segments.length === 0 || segments.some((seg) => seg === '.' || seg === '..')) {
    throw createCloudError('VALIDATION_ERROR', `Unsafe Space Drive artifactPath: ${String(rawPath)}`);
  }
  return segments.join('/');
}

/** @param {string} artifactPath @returns {string} */
function encodeArtifactPath(artifactPath) {
  return artifactPath.split('/').map((seg) => encodeURIComponent(seg)).join('/');
}

/** @param {unknown} raw @param {string} field @returns {string} */
function assertSha256Hex(raw, field) {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!SHA256_HEX_RE.test(val)) {
    throw createCloudError('VALIDATION_ERROR', `${field} must be a 64-character hex SHA-256 digest`);
  }
  return val;
}

/** @param {Record<string, any>} manifest @returns {string} */
function computeDriveManifestSha256(manifest) {
  const { manifestSha256: _omit, ...canonical } = manifest;
  return sha256Hex(Buffer.from(JSON.stringify(canonical), 'utf8'));
}

/** @param {Response} response @returns {Promise<Record<string, any> | null>} */
async function tryParseJson(response) {
  try {
    const text = await response.text();
    if (!text) return null;
    const parsed = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** @param {Response} response @param {Record<string, any> | null} body @returns {Error} */
function createEtagConflictError(response, body) {
  const currentEtag = response.headers.get('etag')
    || (typeof body?.currentEtag === 'string' ? body.currentEtag : null)
    || (typeof body?.error?.details?.currentEtag === 'string' ? body.error.details.currentEtag : null);
  const message = body?.error?.message || body?.error || 'Space Drive ETag precondition failed (412)';
  return Object.assign(createCloudError('DRIVE_ETAG_CONFLICT', String(message)), { status: 412, currentEtag });
}

/** @param {Response} response @param {Record<string, any> | null} body @param {string} fallbackCode @param {string} label */
function createDriveHttpError(response, body, fallbackCode, label) {
  const code = body?.error?.code || fallbackCode;
  const msg = body?.error?.message || `${label} failed with HTTP ${response.status}`;
  return Object.assign(createCloudError(code, String(msg)), { status: response.status });
}

/** @param {Record<string, any> | null} body */
function unwrapDataEnvelope(body) {
  return body?.ok === true && isPlainObject(body.data) ? body.data : body;
}

/** @param {unknown} rawData @returns {Buffer} */
function coerceUploadBuffer(rawData) {
  if (Buffer.isBuffer(rawData)) return rawData;
  if (rawData instanceof Uint8Array) return Buffer.from(rawData);
  return Buffer.from(String(rawData ?? ''), 'utf8');
}

/** @param {Record<string, any>} data @param {string} spaceId @param {string | null} headerEtag */
function parseVerifiedManifest(data, spaceId, headerEtag) {
  if (!isPlainObject(data) || !Array.isArray(data.entries)) {
    throw createCloudError('INVALID_RESPONSE', 'Space Drive manifest response missing entries array');
  }
  if (typeof data.manifestSha256 === 'string' && data.manifestSha256.trim()) {
    const expected = assertSha256Hex(data.manifestSha256, 'manifestSha256');
    if (!constantTimeEqual(computeDriveManifestSha256(data), expected)) {
      throw createCloudError('DRIVE_DIGEST_MISMATCH', 'Space Drive manifest SHA-256 verification failed');
    }
  }
  const entries = data.entries.map((entry) => {
    if (!isPlainObject(entry)) {
      throw createCloudError('INVALID_RESPONSE', 'Space Drive manifest entry must be an object');
    }
    return {
      path: normalizeArtifactPath(entry.path),
      sha256: assertSha256Hex(entry.sha256, `entries[${String(entry.path)}].sha256`),
      size: Number(entry.size),
      etag: typeof entry.etag === 'string' ? entry.etag : '',
    };
  });
  return {
    ok: true,
    spaceId,
    etag: headerEtag || (typeof data.etag === 'string' ? data.etag : ''),
    manifestSha256: typeof data.manifestSha256 === 'string' ? data.manifestSha256 : computeDriveManifestSha256(data),
    entries,
  };
}

/** @param {string} partFile @returns {Promise<number>} */
async function readExistingPartOffset(partFile) {
  try {
    const st = await fs.promises.stat(partFile);
    return st.isFile() && st.size > 0 ? st.size : 0;
  } catch {
    return 0;
  }
}

/** @param {Response} res @param {number} offset @param {number} chunkLen @param {string} partFile */
async function parseAndValidateContentRange(res, offset, chunkLen, partFile) {
  const contentRange = res.headers.get('content-range') || '';
  const match = CONTENT_RANGE_RE.exec(contentRange.trim());
  if (!match) {
    await safeRemove(partFile);
    throw createCloudError('INVALID_RESPONSE', `Invalid Content-Range header on 206 response: ${contentRange}`);
  }
  const rangeStart = Number(match[1]);
  const rangeEnd = Number(match[2]);
  const rangeTotal = Number(match[3]);
  if (rangeStart !== offset || chunkLen !== (rangeEnd - rangeStart + 1)) {
    await safeRemove(partFile);
    throw createCloudError('INVALID_RESPONSE', `Content-Range mismatch: expected offset ${offset}, got ${contentRange}`);
  }
  return { nextOffset: rangeEnd + 1, totalSize: rangeTotal };
}

/** @param {Record<string, any>} params */
function parseUploadParams(params) {
  const artifactPath = normalizeArtifactPath(params?.artifactPath);
  const buffer = coerceUploadBuffer(params?.data);
  const fullSha256 = sha256Hex(buffer);
  if (params?.expectedSha256 !== undefined) {
    const expected = assertSha256Hex(params.expectedSha256, 'expectedSha256');
    if (!constantTimeEqual(fullSha256, expected)) {
      throw createCloudError('DRIVE_DIGEST_MISMATCH', `Local payload SHA-256 mismatch for ${artifactPath}`);
    }
  }
  const chunkSize = Number.isInteger(params?.chunkSize) && Number(params.chunkSize) > 0
    ? Number(params.chunkSize)
    : DEFAULT_CHUNK_BYTES;
  const startOffset = Number.isInteger(params?.resumeOffset) && Number(params.resumeOffset) >= 0
    ? Math.min(Number(params.resumeOffset), buffer.byteLength)
    : 0;
  const expectedEtag = typeof params?.expectedEtag === 'string' ? params.expectedEtag.trim() : '';
  return { artifactPath, buffer, fullSha256, chunkSize, startOffset, expectedEtag };
}

/**
 * Create a Space Drive `/api/v1/spaces/:spaceId/drive/*` sync client supporting:
 * - Artifact manifest SHA-256 verification
 * - Conditional `If-Match` ETag uploads (HTTP 412 -> `DRIVE_ETAG_CONFLICT`)
 * - Chunked `Content-Range` resumable uploads and `Range` `.part` resumable downloads
 * - Mandatory `assertUrlNotBlockedControlOrigin` SSRF protection on every request
 *
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   getSession?: () => { serverOrigin: string, accessToken: string, activeSpaceId?: string | null } | null,
 *   withFreshAuth?: <T>(fn: (session: { serverOrigin: string, accessToken: string }) => Promise<T>) => Promise<T>,
 *   blockedControlOrigins?: string[] | (() => string[]),
 *   lookupHost?: (host: string, opts?: any) => Promise<any>,
 *   timeoutMs?: number,
 * }} [deps]
 */
function createSpaceDriveSyncClient(deps = {}) {
  const fetchImpl = typeof deps.fetchImpl === 'function' ? deps.fetchImpl : fetch;
  const timeoutMs = Number.isFinite(deps.timeoutMs) && Number(deps.timeoutMs) > 0
    ? Number(deps.timeoutMs)
    : DEFAULT_TIMEOUT_MS;

  /**
   * @template T
   * @param {{ serverOrigin?: string, accessToken?: string }} overrides
   * @param {(ctx: { serverOrigin: string, accessToken: string }) => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async function withAuthContext(overrides, fn) {
    if (typeof overrides.serverOrigin === 'string' && overrides.serverOrigin.trim()) {
      return await fn({
        serverOrigin: normalizeServerOrigin(overrides.serverOrigin),
        accessToken: typeof overrides.accessToken === 'string' ? overrides.accessToken.trim() : '',
      });
    }
    if (typeof deps.withFreshAuth === 'function') {
      return await deps.withFreshAuth(({ serverOrigin, accessToken }) => fn({
        serverOrigin: normalizeServerOrigin(serverOrigin),
        accessToken,
      }));
    }
    const session = typeof deps.getSession === 'function' ? deps.getSession() : null;
    if (!session?.serverOrigin) {
      throw createCloudError('CLOUD_NOT_SIGNED_IN', 'Space Drive sync requires an active cloud session or serverOrigin');
    }
    return await fn({
      serverOrigin: normalizeServerOrigin(session.serverOrigin),
      accessToken: typeof session.accessToken === 'string' ? session.accessToken.trim() : '',
    });
  }

  /** @param {string} url @param {RequestInit} init @returns {Promise<Response>} */
  async function guardedFetch(url, init) {
    await assertUrlNotBlockedControlOrigin(url, {
      blockedOrigins: deps.blockedControlOrigins,
      lookupImpl: deps.lookupHost,
    });
    let res;
    try {
      res = await fetchImpl(url, {
        ...init,
        redirect: 'manual',
        signal: init.signal || AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (/** @type {any} */ (error)?.code === 'SSRF_CONTROL_ORIGIN_BLOCKED') throw error;
      throw createCloudError('DRIVE_REQUEST_FAILED', `Space Drive request failed: ${errorMessageOf(error)}`);
    }
    if (res.status >= 300 && res.status < 400) {
      throw Object.assign(
        createCloudError('SSRF_REDIRECT_BLOCKED', `Space Drive redirect (HTTP ${res.status}) is blocked (fail-closed)`),
        { status: res.status, location: res.headers.get('location') || '' },
      );
    }
    return res;
  }

  /** @param {unknown} rawSpaceId @returns {string} */
  function resolveSpaceId(rawSpaceId) {
    return normalizeNonEmptyId(rawSpaceId ?? deps.getSession?.()?.activeSpaceId, 'spaceId', 128);
  }

  /** @param {string} serverOrigin @param {string} spaceId @param {string} artifactPath */
  function artifactUrl(serverOrigin, spaceId, artifactPath) {
    const encoded = encodeArtifactPath(artifactPath);
    return new URL(`/api/v1/spaces/${encodeURIComponent(spaceId)}/drive/artifacts/${encoded}`, serverOrigin).toString();
  }

  /**
   * Fetch and SHA-256 verify `/api/v1/spaces/:spaceId/drive/manifest`.
   * @param {{ spaceId?: string, pathPrefix?: string, serverOrigin?: string, accessToken?: string }} [params]
   */
  async function fetchManifest(params = {}) {
    const spaceId = resolveSpaceId(params.spaceId);
    const qs = typeof params.pathPrefix === 'string' && params.pathPrefix.trim()
      ? `?prefix=${encodeURIComponent(normalizeArtifactPath(params.pathPrefix))}`
      : '';
    return await withAuthContext(params, async ({ serverOrigin, accessToken }) => {
      const url = new URL(`/api/v1/spaces/${encodeURIComponent(spaceId)}/drive/manifest${qs}`, serverOrigin).toString();
      /** @type {Record<string, string>} */
      const headers = { Accept: 'application/json' };
      if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
      const res = await guardedFetch(url, { method: 'GET', headers });
      const body = await tryParseJson(res);
      if (!res.ok || body?.ok === false) {
        throw createDriveHttpError(res, body, 'DRIVE_MANIFEST_FAILED', 'Space Drive manifest request');
      }
      return parseVerifiedManifest(/** @type {Record<string, any>} */ (unwrapDataEnvelope(body)), spaceId, res.headers.get('etag'));
    });
  }

  /**
   * Send a single upload chunk and validate status/ETag/envelope.
   * @param {Record<string, any>} step
   */
  async function sendUploadChunk(step) {
    /** @type {Record<string, string>} */
    const headers = {
      'Content-Type': 'application/octet-stream',
      'X-Content-SHA256': step.fullSha256,
      'X-Chunk-SHA256': sha256Hex(step.slice),
    };
    if (step.accessToken) headers.Authorization = `Bearer ${step.accessToken}`;
    if (step.expectedEtag) headers['If-Match'] = step.expectedEtag;
    if (step.isChunked && step.totalBytes > 0) {
      headers['Content-Range'] = `bytes ${step.offset}-${step.endExclusive - 1}/${step.totalBytes}`;
    }
    const res = await guardedFetch(step.url, { method: 'PUT', headers, body: /** @type {any} */ (step.slice) });
    const body = await tryParseJson(res);
    if (res.status === 412) throw createEtagConflictError(res, body);
    if (!res.ok || body?.ok === false) {
      throw createDriveHttpError(res, body, 'DRIVE_UPLOAD_FAILED', 'Space Drive upload');
    }
    const data = unwrapDataEnvelope(body);
    const etag = res.headers.get('etag') || (typeof data?.etag === 'string' ? data.etag : '');
    return { etag, data };
  }

  /**
   * Upload an artifact with `If-Match` ETag concurrency control and optional chunked resumable transfer.
   * @param {{
   *   spaceId?: string,
   *   artifactPath: string,
   *   data: Buffer | Uint8Array | string,
   *   expectedEtag?: string,
   *   expectedSha256?: string,
   *   chunkSize?: number,
   *   resumeOffset?: number,
   *   serverOrigin?: string,
   *   accessToken?: string,
   * }} params
   */
  async function uploadArtifact(params) {
    const spaceId = resolveSpaceId(params?.spaceId);
    const spec = parseUploadParams(params || {});
    return await withAuthContext(params || {}, async ({ serverOrigin, accessToken }) => {
      const url = artifactUrl(serverOrigin, spaceId, spec.artifactPath);
      const totalBytes = spec.buffer.byteLength;
      const isChunked = totalBytes > spec.chunkSize || spec.startOffset > 0;
      let offset = spec.startOffset;
      let chunksSent = 0;
      let lastEtag = '';
      /** @type {Record<string, any> | null} */
      let lastData = null;

      do {
        const endExclusive = isChunked ? Math.min(offset + spec.chunkSize, totalBytes) : totalBytes;
        const stepRes = await sendUploadChunk({
          url,
          accessToken,
          expectedEtag: spec.expectedEtag,
          fullSha256: spec.fullSha256,
          slice: spec.buffer.subarray(offset, endExclusive),
          isChunked,
          offset,
          endExclusive,
          totalBytes,
        });
        chunksSent += 1;
        if (stepRes.etag) lastEtag = stepRes.etag;
        lastData = stepRes.data;
        offset = endExclusive;
      } while (offset < totalBytes);

      const remoteSha = typeof lastData?.sha256 === 'string' ? lastData.sha256.trim().toLowerCase() : '';
      if (remoteSha && !constantTimeEqual(remoteSha, spec.fullSha256)) {
        throw createCloudError('DRIVE_DIGEST_MISMATCH', `Remote server SHA-256 mismatch after uploading ${spec.artifactPath}`);
      }
      return {
        ok: true,
        spaceId,
        artifactPath: spec.artifactPath,
        bytes: totalBytes,
        sha256: spec.fullSha256,
        etag: lastEtag,
        chunksSent,
        resumedFromOffset: spec.startOffset,
      };
    });
  }

  /** @param {Record<string, any>} step */
  async function fetchDownloadRangeStep(step) {
    /** @type {Record<string, string>} */
    const headers = {};
    if (step.accessToken) headers.Authorization = `Bearer ${step.accessToken}`;
    if (step.pinnedEtag) headers['If-Match'] = step.pinnedEtag;
    if (step.chunkSize > 0) headers.Range = `bytes=${step.offset}-${step.offset + step.chunkSize - 1}`;
    else if (step.offset > 0) headers.Range = `bytes=${step.offset}-`;

    const res = await guardedFetch(step.url, { method: 'GET', headers });
    if (res.status === 412) {
      const body = await tryParseJson(res);
      await safeRemove(step.partFile);
      throw createEtagConflictError(res, body);
    }
    if (res.status !== 200 && res.status !== 206) {
      const body = await tryParseJson(res);
      throw createDriveHttpError(res, body, 'DRIVE_DOWNLOAD_FAILED', 'Space Drive download');
    }
    const etagHeader = res.headers.get('etag');
    if (etagHeader && step.pinnedEtag && step.pinnedEtag !== etagHeader) {
      await safeRemove(step.partFile);
      throw createEtagConflictError(res, { currentEtag: etagHeader });
    }
    const headerSha = res.headers.get('x-content-sha256')?.trim().toLowerCase() || '';
    const chunk = Buffer.from(await res.arrayBuffer());
    return {
      res,
      chunk,
      nextEtag: etagHeader || step.pinnedEtag,
      nextShaHeader: SHA256_HEX_RE.test(headerSha) ? headerSha : step.remoteShaHeader,
    };
  }

  /**
   * Download an artifact to `targetFile` using HTTP `Range` resumable `.part` staging,
   * `If-Match` ETag checking, and full-file SHA-256 verification before atomic promotion.
   * @param {{
   *   spaceId?: string,
   *   artifactPath: string,
   *   targetFile: string,
   *   expectedSha256?: string,
   *   expectedEtag?: string,
   *   chunkSize?: number,
   *   serverOrigin?: string,
   *   accessToken?: string,
   * }} params
   */
  async function downloadArtifact(params) {
    const spaceId = resolveSpaceId(params?.spaceId);
    const artifactPath = normalizeArtifactPath(params?.artifactPath);
    const targetFile = path.resolve(normalizeNonEmptyId(params?.targetFile, 'targetFile', 1024));
    const partFile = `${targetFile}.part`;
    const expectedSha = params?.expectedSha256 !== undefined
      ? assertSha256Hex(params.expectedSha256, 'expectedSha256')
      : '';
    const chunkSize = Number.isInteger(params?.chunkSize) && Number(params.chunkSize) > 0
      ? Number(params.chunkSize)
      : 0;

    await fs.promises.mkdir(path.dirname(targetFile), { recursive: true });
    let offset = await readExistingPartOffset(partFile);
    const resumedFromBytes = offset;

    return await withAuthContext(params || {}, async ({ serverOrigin, accessToken }) => {
      const url = artifactUrl(serverOrigin, spaceId, artifactPath);
      let pinnedEtag = typeof params?.expectedEtag === 'string' ? params.expectedEtag.trim() : '';
      let remoteShaHeader = '';
      let totalSize = -1;
      let rangeRequests = 0;

      while (totalSize < 0 || offset < totalSize) {
        const step = await fetchDownloadRangeStep({
          url, accessToken, pinnedEtag, remoteShaHeader, chunkSize, offset, partFile,
        });
        rangeRequests += 1;
        pinnedEtag = step.nextEtag;
        remoteShaHeader = step.nextShaHeader;
        if (step.res.status === 200) {
          await atomicWriteFile(partFile, step.chunk, { encoding: null, mode: 0o600 });
          offset = step.chunk.byteLength;
          totalSize = step.chunk.byteLength;
          break;
        }
        const rangeInfo = await parseAndValidateContentRange(step.res, offset, step.chunk.byteLength, partFile);
        await fs.promises.appendFile(partFile, step.chunk, { mode: 0o600 });
        offset = rangeInfo.nextOffset;
        totalSize = rangeInfo.totalSize;
      }

      const verified = await hashFileSha256(partFile);
      const digestTarget = expectedSha || remoteShaHeader;
      if (digestTarget && !constantTimeEqual(verified.sha256, digestTarget)) {
        await safeRemove(partFile);
        throw createCloudError('DRIVE_DIGEST_MISMATCH', `Downloaded Space Drive artifact SHA-256 mismatch for ${artifactPath}`);
      }
      await renameWithRetry(partFile, targetFile);
      return {
        ok: true,
        spaceId,
        artifactPath,
        targetFile,
        bytes: verified.bytes,
        sha256: verified.sha256,
        etag: pinnedEtag,
        resumedFromBytes,
        rangeRequests,
      };
    });
  }

  return {
    fetchManifest,
    uploadArtifact,
    downloadArtifact,
  };
}

module.exports = {
  createSpaceDriveSyncClient,
};
