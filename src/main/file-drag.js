'use strict';

/**
 * Native OS copy drags authorized only for the harness main frame.
 * Ported from upstream `apps/desktop/src/file-drag.ts`; supports byte-backed
 * drag preparation (`kind: 'bytes'`) and returns `undefined` for
 * `kind: 'resource'` so `FileTransfers` falls back to byte staging without
 * host-side `resolveDragResource` IPC.
 */

const { createRegisterIpc } = require('./ipc-register');
const { DragFiles } = require('./file-drag-files');

const FILE_DRAG_IPC = Object.freeze({
  prepare: 'shell:file-drag-prepare',
  cancel: 'shell:file-drag-cancel',
  start: 'shell:file-drag-start',
  release: 'shell:file-drag-release',
});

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
 * @param {Record<string, unknown>} record
 * @param {{ mediaType: string, name?: string | undefined, outputExtension?: string | undefined }} naming
 */
function parseResourceSource(record, naming) {
  if (typeof record.address !== 'string') throw new Error('Invalid file drag request');
  if (record.sha256 !== undefined
    && (typeof record.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(record.sha256))) {
    throw new Error('Invalid file drag request');
  }
  if (record.size !== undefined
    && (typeof record.size !== 'number' || !Number.isSafeInteger(record.size) || record.size < 0)) {
    throw new Error('Invalid file drag request');
  }
  return {
    kind: /** @type {const} */ ('resource'),
    address: record.address,
    ...naming,
    ...(record.sha256 !== undefined ? { sha256: record.sha256 } : {}),
    ...(record.size !== undefined ? { size: record.size } : {}),
  };
}

/**
 * Validate and normalize an untrusted `fileDrag.prepare` source payload.
 * @param {unknown} value
 * @returns {
 *   | { kind: 'bytes', bytes: Uint8Array, mediaType: string, name?: string | undefined, outputExtension?: string | undefined }
 *   | { kind: 'resource', address: string, mediaType: string, name?: string | undefined, outputExtension?: string | undefined, sha256?: string, size?: number }
 * }
 */
function parseDragSource(value) {
  if (typeof value !== 'object' || value === null) {
    throw new Error('Invalid file drag request');
  }
  const record = /** @type {Record<string, unknown>} */ (value);
  if (typeof record.mediaType !== 'string'
    || (record.name !== undefined && typeof record.name !== 'string')
    || (record.outputExtension !== undefined && typeof record.outputExtension !== 'string')) {
    throw new Error('Invalid file drag request');
  }
  const naming = {
    mediaType: record.mediaType,
    name: record.name,
    outputExtension: record.outputExtension,
  };
  if (record.kind === 'bytes' && record.bytes instanceof Uint8Array) {
    return { kind: 'bytes', bytes: record.bytes, ...naming };
  }
  if (record.kind === 'resource') {
    return parseResourceSource(record, naming);
  }
  throw new Error('Invalid file drag request');
}

/**
 * Race `operation` against `signal` abort without leaking listeners.
 * @template T
 * @param {Promise<T>} operation
 * @param {AbortSignal} signal
 * @returns {Promise<T>}
 */
async function cancellable(operation, signal) {
  signal.throwIfAborted();
  /** @type {(() => void) | undefined} */
  let removeAbort;
  const cancelled = new Promise((_resolve, reject) => {
    const abort = () => { reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
    removeAbort = () => { signal.removeEventListener('abort', abort); };
  });
  try {
    return await Promise.race([operation, cancelled]);
  } finally {
    removeAbort?.();
  }
}

/**
 * Register native file drag IPC handlers for the harness main frame.
 * @param {object} options
 * @param {any} options.ipcMain
 * @param {{ getPath: (name: 'temp') => string, getFileIcon: (path: string, options?: { size: 'small' | 'normal' | 'large' }) => Promise<any> }} options.app
 * @param {() => any} options.getView - returns active harness view with `.webContents`.
 * @param {() => string | undefined} options.getOrigin - returns active harness origin.
 * @param {string} [options.temporaryDirectory] - optional override for tests.
 * @param {{ retentionMs?: number, maxTotalBytes?: number }} [options.dragFilesOptions] - optional DragFiles seam for tests.
 * @returns {() => Promise<void>} cleanup function aborting in-flight preparations and removing all staged directories.
 */
function installDesktopFileDrag({
  ipcMain,
  app,
  getView,
  getOrigin,
  temporaryDirectory,
  dragFilesOptions,
}) {
  let disposed = false;
  /** @type {Map<string, AbortController>} */
  const preparations = new Map();
  const files = new DragFiles(temporaryDirectory ?? app.getPath('temp'), dragFilesOptions);
  /** @type {Set<Promise<string | undefined>>} */
  const pending = new Set();
  /** @type {Map<string, any>} */
  const icons = new Map();

  /**
   * @param {any} event
   * @returns {any}
   */
  const authorize = (event) => {
    if (disposed) throw new Error('File transfer closed');
    const view = getView();
    const webContents = view?.webContents;
    if (!webContents || webContents.isDestroyed?.()
      || event?.sender !== webContents
      || event?.senderFrame !== webContents.mainFrame
      || !matchesOrigin(event?.senderFrame?.url, getOrigin())) {
      throw new Error('dshd file-drag: rejected sender');
    }
    return webContents;
  };

  /**
   * @param {any} event
   * @param {unknown} value
   * @param {AbortSignal} signal
   * @returns {Promise<string | undefined>}
   */
  const prepare = async (event, value, signal) => {
    authorize(event);
    const source = parseDragSource(value);
    if (source.kind === 'resource') {
      // Host-side resolveDragResource IPC is out of scope; returning undefined
      // lets FileTransfers fall back to byte-backed staging cleanly.
      return undefined;
    }
    const handle = await files.prepare(source.bytes, source);
    try {
      signal.throwIfAborted();
      const file = files.take(handle, false);
      if (file === undefined) throw new Error('File transfer closed');
      const icon = await cancellable(app.getFileIcon(file, { size: 'normal' }), signal);
      authorize(event);
      icons.set(handle, icon);
      return handle;
    } catch (error) {
      await files.release(handle);
      throw error;
    }
  };

  const register = createRegisterIpc(ipcMain);

  register({
    channel: FILE_DRAG_IPC.prepare,
    authorize,
    handler: (/** @type {any} */ event, /** @type {any} */ _webContents, /** @type {unknown} */ source, /** @type {unknown} */ requestId) => {
      if (typeof requestId !== 'string'
        || requestId.length === 0
        || requestId.length > 128
        || preparations.has(requestId)) {
        throw new Error('Invalid file preparation identity');
      }
      const abort = new AbortController();
      preparations.set(requestId, abort);
      const operation = prepare(event, source, abort.signal).finally(() => {
        preparations.delete(requestId);
      });
      pending.add(operation);
      void operation.then(
        () => { pending.delete(operation); },
        () => { pending.delete(operation); },
      );
      return operation;
    },
  });

  register({
    channel: FILE_DRAG_IPC.cancel,
    authorize,
    handler: (/** @type {any} */ _event, /** @type {any} */ _webContents, /** @type {unknown} */ requestId) => {
      if (typeof requestId === 'string') {
        preparations.get(requestId)?.abort(new Error('File preparation cancelled'));
      }
    },
  });

  register({
    channel: FILE_DRAG_IPC.start,
    authorize,
    handler: (/** @type {any} */ event, /** @type {any} */ webContents, /** @type {unknown} */ handle) => {
      const icon = typeof handle === 'string' ? icons.get(handle) : undefined;
      if (icon === undefined || typeof handle !== 'string') return false;
      const file = files.take(handle, false);
      if (file === undefined) return false;
      try {
        authorize(event);
        webContents.startDrag({ file, icon });
        files.take(handle);
        icons.delete(handle);
        return true;
      } catch {
        icons.delete(handle);
        void files.release(handle).catch((error) => { console.error(error); });
        return false;
      }
    },
  });

  register({
    channel: FILE_DRAG_IPC.release,
    authorize,
    handler: async (/** @type {any} */ _event, /** @type {any} */ _webContents, /** @type {unknown} */ handle) => {
      if (typeof handle === 'string') icons.delete(handle);
      await files.release(handle);
    },
  });

  return async () => {
    if (!disposed) {
      disposed = true;
      for (const abort of preparations.values()) {
        abort.abort(new Error('File transfer closed'));
      }
      if (typeof ipcMain.removeHandler === 'function') {
        ipcMain.removeHandler(FILE_DRAG_IPC.prepare);
        ipcMain.removeHandler(FILE_DRAG_IPC.cancel);
        ipcMain.removeHandler(FILE_DRAG_IPC.start);
        ipcMain.removeHandler(FILE_DRAG_IPC.release);
      }
    }
    await Promise.allSettled(pending);
    icons.clear();
    await files.dispose();
  };
}

module.exports = {
  FILE_DRAG_IPC,
  installDesktopFileDrag,
};
