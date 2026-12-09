'use strict';

/**
 * Trusted-window Chromium downloads (`saveAs` / `download`) and guarded
 * main-process clipboard image reads. Ported from upstream
 * `apps/desktop/src/file-actions.ts` and adapted to Wisle's harness view,
 * IPC contract registry, and SSRF policy.
 */

const { randomUUID } = require('node:crypto');
const { closeSync, openSync, rmSync } = require('node:fs');
const { extname, join } = require('node:path');
const { createRegisterIpc } = require('./ipc-register');
const { isLoopbackHost, isBlockedControlUrl } = require('./guest-network-policy');
const { resolveDragFileName } = require('./file-drag-files');

const FILE_ACTIONS_IPC = Object.freeze({
  save: 'shell:file-save',
  readClipboardImage: 'shell:clipboard-image-read',
});

const DEFAULT_IMAGE_READ_TIMEOUT_MS = 30_000;
const DEFAULT_IMAGE_READ_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_FILE_DOWNLOAD_TIMEOUT_MS = 300_000;
const MAX_IMAGE_REDIRECTS = 20;

/**
 * Read a bounded millisecond timeout from environment variables.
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

/**
 * @param {unknown} frameUrl
 * @param {unknown} expectedOrigin
 * @returns {boolean}
 */
function matchesOrigin(frameUrl, expectedOrigin) {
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
 * Validate and normalize an untrusted `fileActions.save` request payload.
 * @param {unknown} value
 * @returns {{ url: URL, name?: string, mediaType?: string, mode: 'download' | 'saveAs' }}
 */
function parseSaveRequest(value) {
  if (typeof value !== 'object' || value === null) {
    throw new Error('Invalid file save request');
  }
  const record = /** @type {Record<string, unknown>} */ (value);
  if (typeof record.url !== 'string'
    || (record.name !== undefined && typeof record.name !== 'string')
    || (record.mediaType !== undefined && typeof record.mediaType !== 'string')
    || (record.mode !== 'download' && record.mode !== 'saveAs')) {
    throw new Error('Invalid file save request');
  }
  /** @type {URL} */
  let url;
  try {
    url = new URL(record.url);
  } catch {
    throw new Error('Unsupported file source');
  }
  if (!['https:', 'http:', 'blob:', 'data:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Unsupported file source');
  }
  return {
    url,
    mode: record.mode,
    ...(record.name !== undefined ? { name: record.name } : {}),
    ...(record.mediaType !== undefined ? { mediaType: record.mediaType } : {}),
  };
}

/**
 * Validate an external image URL for `readClipboardImage`, blocking non-HTTP
 * schemes, embedded credentials, loopback hosts, and the harness/control origin.
 * @param {string} raw
 * @param {() => string | undefined} getOrigin
 * @returns {URL}
 */
function parseCheckedImageUrl(raw, getOrigin) {
  /** @type {URL} */
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Invalid image URL');
  }
  if (!['https:', 'http:'].includes(url.protocol)
    || url.username
    || url.password
    || isLoopbackHost(url.hostname)
    || isBlockedControlUrl(url, { getHarnessOrigin: getOrigin })) {
    throw new Error('Invalid image URL');
  }
  return url;
}

/**
 * Extract the `#dsh-download=` URL from an Electron DownloadItem if managed.
 * @param {any} item
 * @returns {string | undefined}
 */
function managedDownloadUrl(item) {
  const chain = typeof item?.getURLChain === 'function' ? item.getURLChain() : undefined;
  const url = Array.isArray(chain) ? chain[0] : undefined;
  if (typeof url !== 'string') return undefined;
  try {
    return new URL(url).hash.startsWith('#dsh-download=') ? url : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Atomically reserve a non-colliding file path via `openSync(..., 'wx')`.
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
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST') {
        continue;
      }
      throw error;
    }
  }
}

/**
 * Follow HTTP redirects manually while re-checking every hop against SSRF rules.
 * @param {typeof fetch} doFetch
 * @param {URL} initialUrl
 * @param {AbortSignal} signal
 * @param {() => string | undefined} getOrigin
 * @returns {Promise<Response>}
 */
async function fetchCheckedImage(doFetch, initialUrl, signal, getOrigin) {
  let url = initialUrl;
  for (let redirects = 0; ; redirects += 1) {
    const response = await doFetch(url, {
      signal,
      redirect: 'manual',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (redirects >= MAX_IMAGE_REDIRECTS || location === null) {
      throw new Error('Invalid image redirect');
    }
    url = parseCheckedImageUrl(new URL(location, url).href, getOrigin);
  }
}

/**
 * Read a response stream up to `maxBytes` and return a copied `Uint8Array`.
 * @param {ReadableStreamDefaultReader<Uint8Array>} reader
 * @param {number} maxBytes
 * @returns {Promise<Uint8Array>}
 */
async function readBoundedStream(reader, maxBytes) {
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
 * Install trusted-window `fileActions` IPC handlers and `will-download` tracker.
 * @param {object} options
 * @param {any} options.ipcMain
 * @param {{ getPath: (name: 'downloads') => string }} options.app
 * @param {any} options.session
 * @param {() => any} options.getView - returns active harness view with `.webContents`.
 * @param {() => any} [options.getWindow] - returns owning BrowserWindow (optional).
 * @param {() => string | undefined} options.getOrigin - returns active harness origin.
 * @param {typeof fetch} [options.fetchImpl] - optional fetch seam for tests.
 */
function installFileActions({
  ipcMain,
  app,
  session,
  getView,
  getWindow,
  getOrigin,
  fetchImpl,
}) {
  const timeoutMs = resolveDurationMs(process.env, 'DSH_DESKTOP_IMAGE_READ_TIMEOUT_MS', DEFAULT_IMAGE_READ_TIMEOUT_MS);
  const maxBytes = Number(process.env.DSH_DESKTOP_IMAGE_READ_MAX_BYTES ?? DEFAULT_IMAGE_READ_MAX_BYTES);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error('DSH_DESKTOP_IMAGE_READ_MAX_BYTES must be a positive integer');
  }
  const downloadTimeoutMs = resolveDurationMs(
    process.env,
    'DSH_DESKTOP_FILE_DOWNLOAD_TIMEOUT_MS',
    DEFAULT_FILE_DOWNLOAD_TIMEOUT_MS,
  );

  /**
   * @param {any} event
   * @returns {{ webContents: any, window: any }}
   */
  const assertSender = (event) => {
    const view = getView();
    const webContents = view?.webContents;
    if (!webContents || webContents.isDestroyed?.()
      || event?.sender !== webContents
      || event?.senderFrame !== webContents.mainFrame
      || !matchesOrigin(event?.senderFrame?.url, getOrigin())) {
      throw new Error('dshd file-actions: rejected sender');
    }
    const win = typeof getWindow === 'function' ? getWindow() : undefined;
    return {
      webContents,
      window: win && !win.isDestroyed?.() ? win : undefined,
    };
  };

  /**
   * @type {Map<string, {
   *   event: any,
   *   contents: any,
   *   request: ReturnType<typeof parseSaveRequest>,
   *   finish: (result: { status: 'saved', path: string } | { status: 'cancelled' } | Error) => void,
   *   started: () => void,
   *   item?: any,
   * }>}
   */
  const pending = new Map();

  session.on('will-download', (/** @type {any} */ _event, /** @type {any} */ item, /** @type {any} */ contents) => {
    const url = managedDownloadUrl(item);
    if (url === undefined) return;
    const entry = pending.get(url);
    if (entry === undefined || entry.contents !== contents) {
      item.cancel();
      return;
    }
    entry.started();
    entry.item = item;
    /** @type {string | undefined} */
    let reserved;
    try {
      assertSender(entry.event);
      const name = resolveDragFileName({
        name: entry.request.name ?? item.getFilename(),
        mediaType: item.getMimeType() || entry.request.mediaType || '',
      });
      const baseDestination = join(app.getPath('downloads'), name);
      if (entry.request.mode === 'saveAs') {
        item.setSaveDialogOptions({
          defaultPath: baseDestination,
          properties: ['showOverwriteConfirmation', 'createDirectory'],
        });
      } else {
        reserved = reserveUniqueDownloadPath(baseDestination);
        item.setSavePath(reserved);
      }
      item.once('done', (/** @type {unknown} */ _doneEvent, /** @type {string} */ state) => {
        try {
          if (state !== 'completed') {
            if (reserved !== undefined) rmSync(reserved, { force: true });
            entry.finish(state === 'cancelled' ? { status: 'cancelled' } : new Error('File download interrupted'));
            return;
          }
          if (!pending.has(url)) return;
          assertSender(entry.event);
          entry.finish({ status: 'saved', path: item.getSavePath() });
        } catch (error) {
          entry.finish(error instanceof Error ? error : new Error('File download unavailable'));
        }
      });
    } catch (error) {
      item.cancel();
      try {
        if (reserved !== undefined) rmSync(reserved, { force: true });
      } catch (cleanupError) {
        entry.finish(new AggregateError(
          [error, cleanupError],
          'File download failed and its partial file could not be removed',
        ));
        return;
      }
      entry.finish(error instanceof Error ? error : new Error('File download unavailable'));
    }
  });

  const register = createRegisterIpc(ipcMain);

  register({
    channel: FILE_ACTIONS_IPC.save,
    authorize: assertSender,
    handler: (/** @type {any} */ event, /** @type {{ webContents: any, window: any }} */ owner, /** @type {unknown} */ value) => {
      const request = parseSaveRequest(value);
      // Fragments do not change the fetched resource; each native request has its own completion identity.
      request.url.hash = `dsh-download=${randomUUID()}`;
      const url = request.url.href;
      return new Promise((resolve, reject) => {
        const contents = owner.webContents;
        const win = owner.window;
        /** @param {{ status: 'saved', path: string } | { status: 'cancelled' } | Error} result */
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
        /**
         * @param {unknown} _navEvent
         * @param {string} _navUrl
         * @param {boolean} inPlace
         * @param {boolean} mainFrame
         */
        const navigate = (_navEvent, _navUrl, inPlace, mainFrame) => {
          if (mainFrame && !inPlace) cancel();
        };
        const timer = setTimeout(() => {
          const item = pending.get(url)?.item;
          finish(new Error('File download timed out'));
          item?.cancel?.();
        }, downloadTimeoutMs);
        pending.set(url, {
          event,
          contents,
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
    channel: FILE_ACTIONS_IPC.readClipboardImage,
    authorize: assertSender,
    handler: async (/** @type {any} */ event, /** @type {{ webContents: any, window: any }} */ owner, /** @type {unknown} */ value) => {
      if (typeof value !== 'string') throw new Error('Invalid image URL');
      const initialUrl = parseCheckedImageUrl(value, getOrigin);
      const contents = owner.webContents;
      const win = owner.window;
      const lifetime = new AbortController();
      const abort = () => { lifetime.abort(); };
      /**
       * @param {unknown} _navEvent
       * @param {string} _navUrl
       * @param {boolean} inPlace
       * @param {boolean} mainFrame
       */
      const navigate = (_navEvent, _navUrl, inPlace, mainFrame) => {
        if (mainFrame && !inPlace) abort();
      };
      win?.once?.('closed', abort);
      contents.once?.('destroyed', abort);
      contents.on?.('did-start-navigation', navigate);
      const doFetch = fetchImpl || globalThis.fetch;
      try {
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeoutMs)]);
        const response = await fetchCheckedImage(doFetch, initialUrl, signal, getOrigin);
        if (!response.ok) throw new Error('Original image unavailable');
        const reader = response.body?.getReader();
        if (reader === undefined) throw new Error('Original image unavailable');
        const bytes = await readBoundedStream(reader, maxBytes);
        assertSender(event);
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
}

module.exports = {
  FILE_ACTIONS_IPC,
  installFileActions,
};
