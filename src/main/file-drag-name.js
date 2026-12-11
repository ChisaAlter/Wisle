'use strict';

/**
 * Pure file-naming, duration-env, and `dsh-resource://file/...` address helpers
 * shared by `file-actions.js` and `file-drag.js`.
 * Ported from upstream `@deepseek-ai/dsh-util-file-drag`, `duration-env.ts`,
 * and `@deepseek-ai/dsh-util-workspace-path/file-address.ts`.
 */

const MIME_EXTENSIONS = Object.freeze(/** @type {Record<string, readonly string[]>} */ ({
  'application/json': ['json', 'map'],
  'application/pdf': ['pdf'],
  'application/rtf': ['rtf'],
  'application/vnd.ms-excel': ['xls'],
  'application/vnd.ms-powerpoint': ['ppt'],
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': ['pptx'],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['xlsx'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['docx'],
  'application/xml': ['xml'],
  'application/zip': ['zip'],
  'audio/mpeg': ['mp3'],
  'audio/ogg': ['ogg'],
  'audio/wav': ['wav'],
  'image/avif': ['avif'],
  'image/bmp': ['bmp'],
  'image/gif': ['gif'],
  'image/jpeg': ['jpg', 'jpeg', 'jpe'],
  'image/png': ['png'],
  'image/svg+xml': ['svg', 'svgz'],
  'image/tiff': ['tif', 'tiff'],
  'image/webp': ['webp'],
  'image/x-icon': ['ico'],
  'text/csv': ['csv'],
  'text/html': ['html', 'htm'],
  'text/javascript': ['js', 'mjs'],
  'text/markdown': ['md', 'markdown'],
  'text/plain': ['txt', 'text', 'log', 'conf', 'def', 'list', 'in', 'ini'],
  'text/xml': ['xml'],
  'video/mp4': ['mp4'],
  'video/webm': ['webm'],
}));

const UNSAFE_FILENAME_CHARS = new RegExp(
  `[<>:"/\\\\|?*${String.fromCharCode(0)}-${String.fromCharCode(0x1f)}]`,
  'gu',
);

/**
 * Resolve one platform-safe export filename. Explicit suffix wins; compatible
 * suffixes survive. A known conflicting suffix is replaced from MIME; unknown
 * MIME never rejects a supplied name.
 * @param {{ name?: string | undefined, mediaType: string, outputExtension?: string | undefined }} request
 * @returns {string}
 */
function resolveDragFileName(request) {
  const name = typeof request.name === 'string' && request.name.length > 0 ? request.name : 'file';
  const mediaType = typeof request.mediaType === 'string' ? request.mediaType : '';
  const outputExtension = request.outputExtension;
  let clean = name.replace(UNSAFE_FILENAME_CHARS, '_').replace(/^[. ]+|[. ]+$/gu, '') || 'file';
  const dot = clean.lastIndexOf('.');
  const suffix = dot < 0 ? '' : clean.slice(dot + 1);
  const declared = mediaType.replace(/;.*$/su, '').trim().toLowerCase();
  const known = Object.hasOwn(MIME_EXTENSIONS, declared) ? MIME_EXTENSIONS[declared] : undefined;
  const preferred = known ? known[0] : null;
  const explicit = typeof outputExtension === 'string'
    ? outputExtension.replace(/^\./u, '').replace(/[^a-z\d_-]/giu, '')
    : '';
  const compatible = known ? known.includes(suffix.toLowerCase()) : false;
  const extension = explicit || (suffix === '' || (preferred !== null && !compatible) ? preferred : suffix);
  if (extension) clean = `${dot < 0 ? clean : clean.slice(0, dot)}.${extension}`;
  if (/^(con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:\.|$)/iu.test(clean)) {
    clean = `_${clean}`;
  }
  const finalDot = clean.lastIndexOf('.');
  const tail = finalDot < 0 ? '' : clean.slice(finalDot);
  const encoder = new TextEncoder();
  /** @param {string} value @param {number} bytes */
  const truncate = (value, bytes) => {
    let result = '';
    let remaining = bytes;
    for (const character of value) {
      const length = encoder.encode(character).length;
      if (length > remaining) break;
      result += character;
      remaining -= length;
    }
    return result;
  };
  const extensionTail = truncate(tail, 32);
  const stem = finalDot < 0 ? clean : clean.slice(0, finalDot);
  return `${truncate(stem, 255 - encoder.encode(extensionTail).length)}${extensionTail}`;
}

/**
 * Read a millisecond duration that `setTimeout` accepts without clamping.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} name
 * @param {number} fallback
 * @returns {number}
 */
function resolveDurationMs(env, name, fallback) {
  const value = Number(env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1_000 || value > 2_147_483_647) {
    throw new Error(`${name} must be an integer from 1000 through 2147483647`);
  }
  return value;
}

const FILE_ADDRESS_PREFIX = 'dsh-resource://file/';

/** @param {string | undefined} segment */
function isDriveSegment(segment) {
  return segment !== undefined && /^[A-Za-z]:$/.test(segment);
}

/**
 * Parse a `dsh-resource://file/...` address without touching the filesystem.
 * @param {string} address
 * @returns {{ scope: 'session', sessionId: string, path: string } | { scope: 'absolute', path: string } | undefined}
 */
function parseFileAddress(address) {
  try {
    if (typeof address !== 'string' || !address.startsWith(FILE_ADDRESS_PREFIX)) return undefined;
    const end = address.search(/[?#]/);
    const [scope, ...rest] = address.slice(FILE_ADDRESS_PREFIX.length, end === -1 ? undefined : end).split('/');
    if (scope === 'session') {
      const [id, ...segments] = rest;
      if (id === undefined || id === '' || segments.length === 0) return undefined;
      return {
        scope: 'session',
        sessionId: decodeURIComponent(id),
        path: segments.map(decodeURIComponent).join('/'),
      };
    }
    if (scope === 'absolute') {
      const unc = rest[0] === '' && rest.length > 1;
      const segments = (unc ? rest.slice(1) : rest).map(decodeURIComponent);
      if (segments.length === 0 || segments[0] === '') return undefined;
      if (unc) return { scope: 'absolute', path: `//${segments.join('/')}` };
      return {
        scope: 'absolute',
        path: isDriveSegment(segments[0]) ? segments.join('/') : `/${segments.join('/')}`,
      };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Check whether an IPC frame URL matches the expected harness origin.
 * @param {unknown} frameUrl
 * @param {unknown} expectedOrigin
 * @returns {boolean}
 */
function matchesHarnessOrigin(frameUrl, expectedOrigin) {
  if (typeof expectedOrigin !== 'string' || expectedOrigin.trim() === '') return false;
  if (typeof frameUrl !== 'string' || frameUrl.trim() === '') return false;
  try {
    const actual = new URL(frameUrl).origin;
    const expected = new URL(expectedOrigin).origin;
    return actual !== 'null' && actual === expected;
  } catch {
    return false;
  }
}

/**
 * Build a harness main-frame sender authorizer matching `browser-guests.js`.
 * @param {{ getView: () => any, getOrigin: () => string | undefined, label: string }} options
 * @returns {(event: any) => any}
 */
function createHarnessOwnerAssert({ getView, getOrigin, label }) {
  return (event) => {
    const target = getView();
    if (!target || !target.webContents || target.webContents.isDestroyed?.()
      || event.sender !== target.webContents
      || event.senderFrame !== target.webContents.mainFrame
      || !matchesHarnessOrigin(event.senderFrame?.url, getOrigin())) {
      throw new Error(`${label}: rejected sender`);
    }
    return target;
  };
}

module.exports = {
  resolveDragFileName,
  resolveDurationMs,
  parseFileAddress,
  createHarnessOwnerAssert,
};
