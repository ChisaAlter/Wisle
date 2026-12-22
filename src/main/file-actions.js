'use strict';

/**
 * Trusted-window Chromium downloads and clipboard fallback reads.
 * Ported from upstream `vendor/deepseek-harness/apps/desktop/src/file-actions.ts`.
 */

const { randomUUID } = require('node:crypto');
const { closeSync, openSync } = require('node:fs');
const { extname, join } = require('node:path');
const { safeRemoveSync } = require('../shared/fs-safe');
const { createRegisterIpc } = require('./ipc-register');
const { downloadsDirectory } = require('./download-path');
const {
  resolveDragFileName,
  resolveDurationMs,
  createHarnessOwnerAssert,
} = require('./file-drag-name');

const FILE_SAVE_CHANNEL = 'shell:file-save';
const CLIPBOARD_IMAGE_READ_CHANNEL = 'shell:clipboard-image-read';
const DOWNLOAD_HASH_PREFIX = '#dsh-download=';

/**
 * @param {unknown} value
 * @returns {{ url: URL, name?: string, mediaType?: string, mode: 'download' | 'saveAs' }}
 */
function parseSaveRequest(value) {
  if (typeof value !== 'object' || value === null) {
    throw new Error('Invalid file save request');
  }
  const req = /** @type {Record<string, unknown>} */ (value);
  if (typeof req.url !== 'string'
    || ('name' in req && req.name !== undefined && typeof req.name !== 'string')
    || ('mediaType' in req && req.mediaType !== undefined && typeof req.mediaType !== 'string')
    || (req.mode !== 'download' && req.mode !== 'saveAs')) {
    throw new Error('Invalid file save request');
  }
  const url = new URL(req.url);
  if (!['https:', 'http:', 'blob:', 'data:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Unsupported file source');
  }
  return {
    url,
    mode: req.mode,
    ...(typeof req.name === 'string' ? { name: req.name } : {}),
    ...(typeof req.mediaType === 'string' ? { mediaType: req.mediaType } : {}),
  };
}

/**
 * Normalize default port so `http://localhost:80` and `http://localhost` compare equal.
 * @param {URL} url
 * @returns {string}
 */
function effectivePort(url) {
  if (url.port) return url.port;
  return url.protocol === 'https:' ? '443' : url.protocol === 'http:' ? '80' : '';
}

/**
 * Validate an image URL for clipboard fetch, excluding credentials and the loopback Harness origin.
 * @param {string} rawUrl
 * @param {string | undefined} hostOrigin
 * @returns {URL}
 */
function validateImageUrl(rawUrl, hostOrigin) {
  const url = new URL(rawUrl);
  const application = hostOrigin ? new URL(hostOrigin) : undefined;
  const sameLoopbackHost = application !== undefined
    && effectivePort(url) === effectivePort(application)
    && (url.hostname === application.hostname || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || sameLoopbackHost) {
    throw new Error('Invalid image URL');
  }
  return url;
}

/**
 * Atomically reserve a unique filename in the downloads directory.
 * @param {string} baseDestination
 * @returns {string}
 */
function reserveUniqueDownloadPath(baseDestination) {
  const extension = extname(baseDestination);
  const stem = baseDestination.slice(0, baseDestination.length - extension.length);
  for (let index = 0; ; index += 1) {
    const candidate = index === 0 ? `${stem}${extension}` : `${stem} (${index})${extension}`;
    try {
      closeSync(openSync(candidate, 'wx'));
      return candidate;
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST') continue;
      throw error;
    }
  }
}

/**
 * Resolve the download destination and configure saveAs dialog or reserved save path.
 * @param {{ item: any, entry: any, downloadsDir: string }} params
 * @returns {string | undefined}
 */
function configureDownloadTarget({ item, entry, downloadsDir }) {
  const fallbackName = typeof item.getFilename === 'function' ? item.getFilename() : undefined;
  const itemMime = typeof item.getMimeType === 'function' ? item.getMimeType() : '';
  const name = resolveDragFileName({
    name: entry.request.name ?? fallbackName,
    mediaType: itemMime || entry.request.mediaType || '',
  });
  const destination = join(downloadsDir, name);
  if (!downloadsDir || entry.request.mode === 'saveAs') {
    item.setSaveDialogOptions({
      defaultPath: destination,
      properties: ['showOverwriteConfirmation', 'createDirectory'],
    });
    return undefined;
  }
  const reserved = reserveUniqueDownloadPath(destination);
  item.setSavePath(reserved);
  return reserved;
}

/**
 * Follow up to 20 redirects while re-validating every hop against hostOrigin.
 * @param {{ initialUrl: URL, getOrigin: () => string | undefined, fetchImpl: typeof fetch, signal: AbortSignal }} params
 * @returns {Promise<Response>}
 */
async function fetchImageResponse({ initialUrl, getOrigin, fetchImpl, signal }) {
  let url = initialUrl;
  for (let redirects = 0; ; redirects += 1) {
    const response = await fetchImpl(url, {
      signal,
      redirect: 'manual',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) {
      if (!response.ok) throw new Error('Original image unavailable');
      return response;
    }
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (redirects >= 20 || location === null) throw new Error('Invalid image redirect');
    url = validateImageUrl(new URL(location, url).href, getOrigin());
  }
}

/**
 * Read a Response stream up to `maxBytes`.
 * @param {ReadableStreamDefaultReader<Uint8Array>} reader
 * @param {number} maxBytes
 * @returns {Promise<Uint8Array>}
 */
async function readBoundedBody(reader, maxBytes) {
  /** @type {Uint8Array[]} */
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) throw new Error('Original image exceeds the download limit');
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/**
 * Extract the tracked `#dsh-download=` URL from a DownloadItem, or return undefined.
 * @param {any} item
 * @returns {string | undefined}
 */
function extractTrackedDownloadUrl(item) {
  const chain = typeof item.getURLChain === 'function' ? item.getURLChain() : [];
  const url = Array.isArray(chain) ? chain[0] : undefined;
  if (typeof url !== 'string') return undefined;
  try {
    return new URL(url).hash.startsWith(DOWNLOAD_HASH_PREFIX) ? url : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Install trusted-window original-file operations (`shell:file-save` and `shell:clipboard-image-read`).
 * @param {{
 *   ipcMain: any,
 *   app: { getPath: (name: 'downloads') => string },
 *   session: any,
 *   getView: () => any,
 *   getOrigin: () => string | undefined,
 *   getWindow?: () => any,
 *   fetchImpl?: typeof fetch,
 *   env?: NodeJS.ProcessEnv,
 * }} options
 * @returns {() => void} disposer removing the `will-download` listener.
 */
function installFileActions({
  ipcMain,
  app,
  session,
  getView,
  getOrigin,
  getWindow,
  fetchImpl = fetch,
  env = process.env,
}) {
  const timeoutMs = resolveDurationMs(env, 'DSH_DESKTOP_IMAGE_READ_TIMEOUT_MS', 30_000);
  const maxBytes = Number(env.DSH_DESKTOP_IMAGE_READ_MAX_BYTES ?? 64 * 1024 * 1024);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error('DSH_DESKTOP_IMAGE_READ_MAX_BYTES must be a positive integer');
  }
  const downloadTimeoutMs = resolveDurationMs(env, 'DSH_DESKTOP_FILE_DOWNLOAD_TIMEOUT_MS', 300_000);

  const assertOwner = createHarnessOwnerAssert({ getView, getOrigin, label: 'dshd file-actions' });

  /** @type {Map<string, { event: any, webContents: any, request: ReturnType<typeof parseSaveRequest>, finish: (result: any) => void, started: () => void, item?: any }>} */
  const pending = new Map();

  /** @param {unknown} _event @param {any} item @param {any} contents */
  const onWillDownload = (_event, item, contents) => {
    const url = extractTrackedDownloadUrl(item);
    if (url === undefined) return;
    const entry = pending.get(url);
    if (entry === undefined || entry.webContents !== contents) {
      item.cancel();
      return;
    }
    entry.started();
    entry.item = item;
    /** @type {string | undefined} */
    let reserved;
    try {
      assertOwner(entry.event);
      reserved = configureDownloadTarget({ item, entry, downloadsDir: downloadsDirectory(app) });
      item.once('done', (/** @type {unknown} */ _doneEvent, /** @type {string} */ state) => {
        try {
          if (state !== 'completed') {
            if (reserved !== undefined) safeRemoveSync(reserved);
            entry.finish(state === 'cancelled' ? { status: 'cancelled' } : new Error('File download interrupted'));
            return;
          }
          if (!pending.has(url)) return;
          assertOwner(entry.event);
          entry.finish({ status: 'saved', path: item.getSavePath() });
        } catch (error) {
          entry.finish(error instanceof Error ? error : new Error('File download unavailable'));
        }
      });
    } catch (error) {
      item.cancel();
      if (reserved !== undefined) safeRemoveSync(reserved);
      entry.finish(error instanceof Error ? error : new Error('File download unavailable'));
    }
  };

  session.on('will-download', onWillDownload);

  const register = createRegisterIpc(ipcMain);

  register({
    channel: FILE_SAVE_CHANNEL,
    authorize: assertOwner,
    handler: (/** @type {any} */ event, /** @type {any} */ target, /** @type {unknown} */ value) => {
      const request = parseSaveRequest(value);
      request.url.hash = `dsh-download=${randomUUID()}`;
      const url = request.url.href;
      const contents = target.webContents;
      const win = typeof getWindow === 'function' ? getWindow() : undefined;

      return new Promise((resolve, reject) => {
        /** @param {any} result */
        const finish = (result) => {
          if (!pending.delete(url)) return;
          clearTimeout(timer);
          win?.removeListener?.('closed', cancel);
          contents.removeListener?.('destroyed', cancel);
          contents.removeListener?.('did-start-navigation', navigate);
          if (result instanceof Error) reject(result);
          else resolve(result);
        };
        const cancel = () => {
          const item = pending.get(url)?.item;
          finish({ status: 'cancelled' });
          item?.cancel?.();
        };
        /** @param {unknown} _navEvent @param {string} _url @param {boolean} inPlace @param {boolean} mainFrame */
        const navigate = (_navEvent, _url, inPlace, mainFrame) => {
          if (mainFrame && !inPlace) cancel();
        };
        const timer = setTimeout(() => {
          const item = pending.get(url)?.item;
          finish(new Error('File download timed out'));
          item?.cancel?.();
        }, downloadTimeoutMs);
        pending.set(url, {
          event,
          webContents: contents,
          request,
          finish,
          started: () => { clearTimeout(timer); },
        });
        win?.once?.('closed', cancel);
        contents.once?.('destroyed', cancel);
        contents.on?.('did-start-navigation', navigate);
        try {
          contents.downloadURL(url);
        } catch (error) {
          finish(error instanceof Error ? error : new Error('File download unavailable'));
        }
      });
    },
  });

  register({
    channel: CLIPBOARD_IMAGE_READ_CHANNEL,
    authorize: assertOwner,
    handler: async (/** @type {any} */ event, /** @type {any} */ target, /** @type {unknown} */ rawUrl) => {
      const initialUrl = validateImageUrl(String(rawUrl), getOrigin());
      const contents = target.webContents;
      const win = typeof getWindow === 'function' ? getWindow() : undefined;
      const lifetime = new AbortController();
      const abort = () => { lifetime.abort(); };
      /** @param {unknown} _navEvent @param {string} _url @param {boolean} inPlace @param {boolean} mainFrame */
      const navigate = (_navEvent, _url, inPlace, mainFrame) => {
        if (mainFrame && !inPlace) abort();
      };
      win?.once?.('closed', abort);
      contents.once?.('destroyed', abort);
      contents.on?.('did-start-navigation', navigate);
      try {
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeoutMs)]);
        const response = await fetchImageResponse({ initialUrl, getOrigin, fetchImpl, signal });
        const reader = response.body?.getReader();
        if (reader === undefined) throw new Error('Original image unavailable');
        const bytes = await readBoundedBody(reader, maxBytes);
        assertOwner(event);
        lifetime.signal.throwIfAborted();
        return {
          bytes,
          mediaType: response.headers.get('content-type') ?? '',
        };
      } finally {
        win?.removeListener?.('closed', abort);
        contents.removeListener?.('destroyed', abort);
        contents.removeListener?.('did-start-navigation', navigate);
      }
    },
  });

  return () => {
    if (typeof session.removeListener === 'function') session.removeListener('will-download', onWillDownload);
    else if (typeof session.off === 'function') session.off('will-download', onWillDownload);
  };
}

module.exports = {
  installFileActions,
};
