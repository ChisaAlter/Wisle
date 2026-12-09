'use strict';

/**
 * Application-owned temporary exports for native dragging and platform-safe
 * export filename resolution. Ported from upstream
 * `apps/desktop/src/file-drag-files.ts` and `packages/util/file-drag/src/index.ts`.
 */

const { randomUUID } = require('node:crypto');
const { rm, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { createUniqueDir } = require('../shared/fs-safe');

// Aggregate temporary bytes, including incomplete writes and failed removals.
const MAX_TOTAL_DRAG_FILE_BYTES = 64 * 1024 * 1024;
// Native receivers may open the path after startDrag returns.
const DELIVERED_FILE_RETENTION_MS = 60_000;

/**
 * Preferred and compatible extensions by canonical lowercase MIME type.
 * First entry is the preferred extension; all entries are treated as compatible
 * so existing compatible suffixes (e.g. `.jpeg` for `image/jpeg`) survive.
 * @type {Record<string, readonly string[]>}
 */
const MIME_EXTENSIONS = Object.freeze({
  'image/png': ['png'],
  'image/jpeg': ['jpg', 'jpeg', 'jpe'],
  'image/gif': ['gif'],
  'image/webp': ['webp'],
  'image/svg+xml': ['svg', 'svgz'],
  'image/avif': ['avif'],
  'image/bmp': ['bmp'],
  'image/x-ms-bmp': ['bmp'],
  'image/tiff': ['tif', 'tiff'],
  'image/x-icon': ['ico'],
  'image/vnd.microsoft.icon': ['ico'],
  'image/heic': ['heic'],
  'image/heif': ['heif'],
  'image/apng': ['apng'],
  'application/pdf': ['pdf'],
  'application/json': ['json', 'map'],
  'application/zip': ['zip'],
  'application/gzip': ['gz'],
  'application/x-tar': ['tar'],
  'application/xml': ['xml'],
  'text/plain': ['txt', 'text', 'conf', 'def', 'list', 'log', 'in', 'ini'],
  'text/markdown': ['md', 'markdown'],
  'text/html': ['html', 'htm', 'shtml'],
  'text/css': ['css'],
  'text/csv': ['csv'],
  'text/javascript': ['js', 'mjs'],
  'application/javascript': ['js', 'mjs'],
  'text/xml': ['xml'],
  'video/mp4': ['mp4', 'mp4v', 'mpg4'],
  'video/webm': ['webm'],
  'video/quicktime': ['mov', 'qt'],
  'audio/mpeg': ['mp3', 'mpga', 'mp2', 'mp2a', 'm2a', 'm3a'],
  'audio/wav': ['wav'],
  'audio/ogg': ['ogg', 'oga', 'opus'],
  'audio/webm': ['weba'],
  'audio/flac': ['flac'],
});

const WINDOWS_DEVICE_NAME_RE = /^(con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:\.|$)/iu;
const UTF8_ENCODER = new TextEncoder();

/**
 * Truncate `value` without splitting Unicode code points so its UTF-8 byte
 * length does not exceed `maxBytes`.
 * @param {string} value
 * @param {number} maxBytes
 * @returns {string}
 */
function truncateUtf8(value, maxBytes) {
  let result = '';
  let remaining = maxBytes;
  for (const character of value) {
    const length = UTF8_ENCODER.encode(character).length;
    if (length > remaining) break;
    result += character;
    remaining -= length;
  }
  return result;
}

/**
 * Resolve one platform-safe export filename. Explicit suffix wins; compatible
 * suffixes survive. A known conflicting suffix is replaced from MIME; unknown
 * MIME never rejects a supplied name.
 * @param {{ name?: string | undefined, mediaType: string, outputExtension?: string | undefined }} request
 * @returns {string}
 */
function resolveDragFileName(request) {
  const { name = 'file', mediaType, outputExtension } = request;
  let clean = String(name || 'file').replace(/[<>:"/\\|?*\x00-\x1f]/gu, '_').replace(/^[. ]+|[. ]+$/gu, '') || 'file';
  const dot = clean.lastIndexOf('.');
  const suffix = dot < 0 ? '' : clean.slice(dot + 1);
  const declared = String(mediaType || '').replace(/;.*$/su, '').trim().toLowerCase();
  const known = MIME_EXTENSIONS[declared];
  const preferred = known ? known[0] : null;
  const explicit = typeof outputExtension === 'string'
    ? outputExtension.replace(/^\./u, '').replace(/[^a-z\d_-]/giu, '')
    : '';
  const compatible = known !== undefined && known.includes(suffix.toLowerCase());
  const extension = explicit || (suffix === '' || (preferred !== null && !compatible) ? preferred : suffix);
  if (extension) {
    clean = `${dot < 0 ? clean : clean.slice(0, dot)}.${extension}`;
  }
  if (WINDOWS_DEVICE_NAME_RE.test(clean)) {
    clean = `_${clean}`;
  }
  const finalDot = clean.lastIndexOf('.');
  const tail = finalDot < 0 ? '' : clean.slice(finalDot);
  const extensionTail = truncateUtf8(tail, 32);
  const stem = finalDot < 0 ? clean : clean.slice(0, finalDot);
  return `${truncateUtf8(stem, 255 - UTF8_ENCODER.encode(extensionTail).length)}${extensionTail}`;
}

/**
 * @typedef {object} DragFileEntry
 * @property {string | undefined} directory
 * @property {string} path
 * @property {number} bytes
 * @property {boolean} ready
 * @property {boolean} used
 * @property {ReturnType<typeof setTimeout> | undefined} [timer]
 */

/**
 * Temporary export staging manager; retains cleanup ownership until removal
 * succeeds, with a 64 MiB aggregate cap and 60-second delivered retention.
 */
class DragFiles {
  /**
   * @param {string} temporaryDirectory - OS directory for private temporary exports.
   * @param {{ retentionMs?: number, maxTotalBytes?: number }} [options]
   */
  constructor(temporaryDirectory, options = {}) {
    /** @type {string} */
    this.temporaryDirectory = temporaryDirectory;
    /** @type {number} */
    this.retentionMs = typeof options.retentionMs === 'number'
      ? options.retentionMs
      : DELIVERED_FILE_RETENTION_MS;
    /** @type {number} */
    this.maxTotalBytes = typeof options.maxTotalBytes === 'number'
      ? options.maxTotalBytes
      : MAX_TOTAL_DRAG_FILE_BYTES;
    /** @type {Map<string, DragFileEntry>} */
    this.files = new Map();
    /** @type {Set<Promise<string>>} */
    this.pending = new Set();
    /** @type {Map<string, Promise<void>>} */
    this.releasing = new Map();
    /** @type {number} */
    this.stagedBytes = 0;
    /** @type {boolean} */
    this.disposed = false;
  }

  /**
   * @param {Uint8Array} bytes
   * @param {{ name?: string | undefined, mediaType: string, outputExtension?: string | undefined }} naming
   * @returns {Promise<string>}
   */
  prepare(bytes, naming) {
    if (this.disposed || bytes.byteLength > this.maxTotalBytes - this.stagedBytes) {
      return Promise.reject(new Error('File drag temporary storage unavailable'));
    }
    this.stagedBytes += bytes.byteLength;
    const operation = this.write(bytes, resolveDragFileName(naming));
    this.pending.add(operation);
    void operation.then(
      () => { this.pending.delete(operation); },
      () => { this.pending.delete(operation); },
    );
    return operation;
  }

  /**
   * @param {Uint8Array} bytes
   * @param {string} name
   * @returns {Promise<string>}
   */
  async write(bytes, name) {
    /** @type {string} */
    let directory;
    try {
      directory = createUniqueDir(this.temporaryDirectory, 'dsh-file-drag-');
    } catch (error) {
      this.stagedBytes -= bytes.byteLength;
      throw error;
    }
    const handle = randomUUID();
    /** @type {DragFileEntry} */
    const file = {
      directory,
      path: join(directory, name),
      bytes: bytes.byteLength,
      used: false,
      ready: false,
    };
    this.files.set(handle, file);
    try {
      await writeFile(file.path, bytes, { flag: 'wx', mode: 0o600 });
      if (this.disposed) throw new Error('File transfer closed');
      file.ready = true;
      return handle;
    } catch (error) {
      await this.remove(handle, file);
      throw error;
    }
  }

  /**
   * @param {unknown} handle
   * @param {boolean} [retain]
   * @returns {string | undefined}
   */
  take(handle, retain = true) {
    if (typeof handle !== 'string') return undefined;
    const file = this.files.get(handle);
    if (file === undefined || !file.ready || this.disposed || this.releasing.has(handle)) return undefined;
    if (retain && !file.used) {
      file.used = true;
      file.timer = setTimeout(() => {
        void this.remove(handle, file).catch((error) => { console.error(error); });
      }, this.retentionMs);
      file.timer.unref();
    }
    return file.path;
  }

  /**
   * Release unused preparations immediately; used exports retain a bounded read
   * grace period until their unref timer fires or `dispose()` runs.
   * @param {unknown} handle
   * @returns {Promise<void>}
   */
  async release(handle) {
    if (typeof handle !== 'string') return;
    const file = this.files.get(handle);
    if (file === undefined || file.used) return;
    await this.remove(handle, file);
  }

  /**
   * @param {string} handle
   * @param {DragFileEntry} file
   * @returns {Promise<void>}
   */
  remove(handle, file) {
    const existing = this.releasing.get(handle);
    if (existing !== undefined) return existing;
    clearTimeout(file.timer);
    file.ready = false;
    const removal = file.directory === undefined
      ? Promise.resolve()
      : rm(file.directory, { recursive: true, force: true });
    const operation = removal.then(() => {
      this.files.delete(handle);
      this.stagedBytes -= file.bytes;
    }).finally(() => {
      this.releasing.delete(handle);
    });
    this.releasing.set(handle, operation);
    return operation;
  }

  /**
   * Stop preparation, await every write/release, and retry all tracked removals
   * before reporting failure.
   * @returns {Promise<void>}
   */
  async dispose() {
    this.disposed = true;
    await Promise.allSettled(this.pending);
    await Promise.allSettled(this.releasing.values());
    const results = await Promise.allSettled(
      [...this.files].map(([handle, file]) => this.remove(handle, file)),
    );
    const failure = results.find((result) => result.status === 'rejected');
    if (failure && failure.status === 'rejected') throw failure.reason;
  }
}

module.exports = {
  resolveDragFileName,
  DragFiles,
};
