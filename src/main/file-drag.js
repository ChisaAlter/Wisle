'use strict';

/**
 * Native copy drags authorized only for the harness main frame and active
 * workspace. Ported from upstream `vendor/deepseek-harness/apps/desktop/src/file-drag.ts`
 * and `file-drag-files.ts`.
 */

const { createHash, randomUUID } = require('node:crypto');
const { createReadStream, statSync } = require('node:fs');
const { lstat, stat, writeFile } = require('node:fs/promises');
const { basename, isAbsolute, join } = require('node:path');
const { createUniqueDir, safeRemove } = require('../shared/fs-safe');
const { createRegisterIpc } = require('./ipc-register');
const {
  resolveDragFileName,
  parseFileAddress,
  createHarnessOwnerAssert,
} = require('./file-drag-name');

const FILE_DRAG_IPC = Object.freeze({
  prepare: 'shell:file-drag-prepare',
  cancel: 'shell:file-drag-cancel',
  start: 'shell:file-drag-start',
  release: 'shell:file-drag-release',
});

// Aggregate temporary bytes, including incomplete writes and failed removals.
const MAX_TOTAL_DRAG_FILE_BYTES = 64 * 1024 * 1024;
// Native receivers may open the path after startDrag returns.
const DELIVERED_FILE_RETENTION_MS = 60_000;

/**
 * Borrowed files are never deleted; temporary exports retain cleanup ownership
 * until removal succeeds.
 */
class DragFiles {
  /** @param {string} temporaryDirectory - OS directory for private temporary exports. */
  constructor(temporaryDirectory) {
    this.temporaryDirectory = temporaryDirectory;
    /** @type {Map<string, { directory?: string, path: string, bytes: number, ready: boolean, used: boolean, timer?: ReturnType<typeof setTimeout> }>} */
    this.files = new Map();
    /** @type {Set<Promise<string>>} */
    this.pending = new Set();
    /** @type {Map<string, Promise<void>>} */
    this.releasing = new Map();
    this.stagedBytes = 0;
    this.disposed = false;
  }

  /**
   * @param {Uint8Array} bytes
   * @param {{ name?: string, mediaType: string, outputExtension?: string }} naming
   * @returns {Promise<string>}
   */
  prepare(bytes, naming) {
    if (this.disposed || bytes.byteLength > MAX_TOTAL_DRAG_FILE_BYTES - this.stagedBytes) {
      return Promise.reject(new Error('File drag temporary storage unavailable'));
    }
    this.stagedBytes += bytes.byteLength;
    const operation = this.write(bytes, resolveDragFileName(naming));
    this.pending.add(operation);
    void operation.then(() => { this.pending.delete(operation); }, () => { this.pending.delete(operation); });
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
    const file = { directory, path: join(directory, name), bytes: bytes.byteLength, used: false, ready: false };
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
   * Register an authorized local source without owning its content.
   * @param {string} filePath
   * @returns {string}
   */
  borrow(filePath) {
    if (this.disposed) throw new Error('File transfer closed');
    const handle = randomUUID();
    this.files.set(handle, { path: filePath, bytes: 0, used: false, ready: true });
    return handle;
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
        void this.remove(handle, file).catch((/** @type {unknown} */ error) => { console.error(error); });
      }, DELIVERED_FILE_RETENTION_MS);
      file.timer.unref?.();
    }
    return file.path;
  }

  /**
   * Release unused preparations immediately; used exports keep their bounded retention window.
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
   * @param {{ directory?: string, path: string, bytes: number, ready: boolean, used: boolean, timer?: ReturnType<typeof setTimeout> }} file
   * @returns {Promise<void>}
   */
  remove(handle, file) {
    const existing = this.releasing.get(handle);
    if (existing !== undefined) return existing;
    clearTimeout(file.timer);
    file.ready = false;
    const cleanup = file.directory === undefined
      ? Promise.resolve()
      : safeRemove(file.directory);
    const operation = cleanup.then(() => {
      this.files.delete(handle);
      this.stagedBytes -= file.bytes;
    }).finally(() => {
      this.releasing.delete(handle);
    });
    this.releasing.set(handle, operation);
    return operation;
  }

  /** Stop preparation, await every write/release, and remove all tracked temporary directories. */
  async dispose() {
    this.disposed = true;
    await Promise.allSettled(this.pending);
    await Promise.allSettled(this.releasing.values());
    const results = await Promise.allSettled([...this.files].map(([handle, file]) => this.remove(handle, file)));
    const failure = results.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  }
}

/**
 * @param {Record<string, unknown>} req
 */
function parseDragNaming(req) {
  if (typeof req.mediaType !== 'string'
    || ('name' in req && req.name !== undefined && typeof req.name !== 'string')
    || ('outputExtension' in req && req.outputExtension !== undefined && typeof req.outputExtension !== 'string')) {
    throw new Error('Invalid file drag request');
  }
  return {
    mediaType: req.mediaType,
    name: typeof req.name === 'string' ? req.name : undefined,
    outputExtension: typeof req.outputExtension === 'string' ? req.outputExtension : undefined,
  };
}

/**
 * @param {Record<string, unknown>} req
 * @param {{ mediaType: string, name: string | undefined, outputExtension: string | undefined }} naming
 */
function parseResourceDragRequest(req, naming) {
  const validSha = !('sha256' in req) || req.sha256 === undefined
    || (typeof req.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(req.sha256));
  const validSize = !('size' in req) || req.size === undefined
    || (typeof req.size === 'number' && Number.isSafeInteger(req.size) && req.size >= 0);
  if (typeof req.address !== 'string' || !validSha || !validSize) {
    throw new Error('Invalid file drag request');
  }
  return /** @type {const} */ ({
    kind: 'resource',
    address: req.address,
    ...naming,
    ...(typeof req.sha256 === 'string' ? { sha256: req.sha256 } : {}),
    ...(typeof req.size === 'number' ? { size: req.size } : {}),
  });
}

/**
 * @param {unknown} value
 */
function parseDragRequest(value) {
  if (typeof value !== 'object' || value === null) {
    throw new Error('Invalid file drag request');
  }
  const req = /** @type {Record<string, unknown>} */ (value);
  const naming = parseDragNaming(req);
  if (req.kind === 'bytes' && req.bytes instanceof Uint8Array) {
    return /** @type {const} */ ({ kind: 'bytes', bytes: req.bytes, ...naming });
  }
  if (req.kind === 'resource') {
    return parseResourceDragRequest(req, naming);
  }
  throw new Error('Invalid file drag request');
}

/**
 * @param {import('node:fs').Stats} before
 * @param {import('node:fs').Stats} after
 */
function sameVersion(before, after) {
  return after.isFile()
    && before.dev === after.dev
    && before.ino === after.ino
    && before.mtimeMs === after.mtimeMs
    && before.ctimeMs === after.ctimeMs
    && before.size === after.size;
}

/**
 * @param {{ path: string, size: number, sha256: string }} resource
 * @param {AbortSignal} signal
 */
async function verifiedVersion(resource, signal) {
  signal.throwIfAborted();
  const info = await stat(resource.path);
  if (!info.isFile() || info.size !== resource.size) return undefined;
  const hash = createHash('sha256');
  const stream = createReadStream(resource.path, { signal });
  for await (const chunk of stream) {
    if (!(chunk instanceof Uint8Array)) throw new Error('File stream returned non-binary data');
    hash.update(chunk);
  }
  const after = await stat(resource.path);
  return sameVersion(info, after) && hash.digest('hex') === resource.sha256 ? after : undefined;
}

/**
 * @template T
 * @param {Promise<T>} operation
 * @param {AbortSignal} signal
 * @returns {Promise<T>}
 */
async function cancellable(operation, signal) {
  signal.throwIfAborted();
  /** @type {(reason?: unknown) => void} */
  let rejectCancelled = () => {};
  const cancelled = new Promise((_resolve, reject) => { rejectCancelled = reject; });
  const abort = () => { rejectCancelled(signal.reason); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([operation, cancelled]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

/**
 * Hash a verified regular file and return its `{ path, size, sha256 }` descriptor.
 * @param {string} filePath
 * @param {AbortSignal} signal
 * @returns {Promise<{ path: string, size: number, sha256: string } | null>}
 */
async function inspectLocalRegularFile(filePath, signal) {
  signal.throwIfAborted();
  let entry;
  try {
    entry = await lstat(filePath);
  } catch {
    return null;
  }
  if (!entry.isFile()) return null;
  const info = await stat(filePath);
  if (!info.isFile()) return null;
  const hash = createHash('sha256');
  let size = 0;
  const stream = createReadStream(filePath, { signal });
  for await (const chunk of stream) {
    if (!(chunk instanceof Uint8Array)) throw new Error('File stream returned non-binary data');
    hash.update(chunk);
    size += chunk.byteLength;
  }
  const after = await stat(filePath);
  signal.throwIfAborted();
  if (!sameVersion(info, after) || after.size !== size) return null;
  return { path: filePath, size, sha256: hash.digest('hex') };
}

/**
 * Build a workspace-authorized local resource resolver for `dsh-resource://file/session/...`.
 * Checks authorized workspace roots via `workspaceAuthority.resolveInside` so traversal,
 * symlink escapes, and `.git` paths are refused.
 * @param {{
 *   getWorkspaceAuthority: () => { authorizedRoots: () => string[], resolveInside: (cwd: unknown, rel: unknown) => string | null },
 *   resolveSessionWorkspace?: (sessionId: string, signal: AbortSignal) => Promise<string | undefined>,
 * }} options
 * @returns {(address: string, signal: AbortSignal) => Promise<{ path: string, size: number, sha256: string } | null>}
 */
function createWorkspaceDragResourceResolver({ getWorkspaceAuthority, resolveSessionWorkspace }) {
  return async (address, signal) => {
    const parsed = parseFileAddress(address);
    if (!parsed || parsed.scope !== 'session') return null;
    const authority = getWorkspaceAuthority();
    if (!authority) return null;

    /** @type {string[]} */
    const candidateRoots = [];
    if (typeof resolveSessionWorkspace === 'function') {
      try {
        const sessionRoot = await resolveSessionWorkspace(parsed.sessionId, signal);
        if (typeof sessionRoot === 'string' && sessionRoot.trim() !== '') {
          candidateRoots.push(sessionRoot);
        }
      } catch {
        // Fall through to registered workspace roots if session lookup is unavailable.
      }
    }
    for (const root of authority.authorizedRoots()) {
      if (!candidateRoots.includes(root)) candidateRoots.push(root);
    }

    for (const root of candidateRoots) {
      const target = authority.resolveInside(root, parsed.path);
      if (target !== null) {
        const inspected = await inspectLocalRegularFile(target, signal);
        if (inspected !== null) return inspected;
      }
      if (isAbsolute(parsed.path)) {
        // An absolute path already tested against this root won't match again for the same root.
        continue;
      }
    }
    return null;
  };
}

/**
 * Register native file-drag IPC handlers for the harness main frame.
 * @param {{
 *   ipcMain: any,
 *   app: { getPath: (name: 'temp') => string, getFileIcon: (path: string, opts: { size: 'normal' }) => Promise<any> },
 *   getView: () => any,
 *   getOrigin: () => string | undefined,
 *   resolveResource: (address: string, signal: AbortSignal) => Promise<{ path: string, size: number, sha256: string } | null>,
 * }} options
 * @returns {() => Promise<void>} async cleanup disposing temp files and removing handlers.
 */
function installDesktopFileDrag({
  ipcMain,
  app,
  getView,
  getOrigin,
  resolveResource,
}) {
  let disposed = false;
  /** @type {Map<string, AbortController>} */
  const preparations = new Map();
  const files = new DragFiles(app.getPath('temp'));
  /** @type {Set<Promise<string | undefined>>} */
  const pending = new Set();
  /** @type {Map<string, any>} */
  const icons = new Map();
  /** @type {Map<string, { resource: { path: string, size: number, sha256: string }, version: import('node:fs').Stats }>} */
  const borrowed = new Map();

  const assertOwner = createHarnessOwnerAssert({ getView, getOrigin, label: 'dshd file-drag' });
  /** @param {any} event */
  const authorize = (event) => {
    if (disposed) throw new Error('File transfer closed');
    return assertOwner(event);
  };

  /**
   * @param {any} event
   * @param {unknown} value
   * @param {AbortSignal} signal
   * @returns {Promise<string | undefined>}
   */
  const prepare = async (event, value, signal) => {
    authorize(event);
    const source = parseDragRequest(value);
    /** @type {string} */
    let handle;
    if (source.kind === 'bytes') {
      handle = await files.prepare(source.bytes, source);
    } else {
      const resource = await cancellable(resolveResource(source.address, signal), signal);
      authorize(event);
      if (resource === null
        || basename(resource.path) !== resolveDragFileName(source)
        || (source.sha256 !== undefined && source.sha256 !== resource.sha256)
        || (source.size !== undefined && source.size !== resource.size)) {
        return undefined;
      }
      const version = await verifiedVersion(resource, signal);
      if (version === undefined) return undefined;
      handle = files.borrow(resource.path);
      borrowed.set(handle, { resource, version });
    }
    try {
      signal.throwIfAborted();
      const file = files.take(handle, false);
      if (file === undefined) throw new Error('File transfer closed');
      const icon = await cancellable(app.getFileIcon(file, { size: 'normal' }), signal);
      authorize(event);
      icons.set(handle, icon);
      return handle;
    } catch (error) {
      borrowed.delete(handle);
      await files.release(handle);
      throw error;
    }
  };

  const register = createRegisterIpc(ipcMain);

  register({
    channel: FILE_DRAG_IPC.prepare,
    authorize,
    handler: (/** @type {any} */ event, /** @type {any} */ _target, /** @type {unknown} */ source, /** @type {unknown} */ requestId) => {
      const id = String(requestId);
      if (preparations.has(id)) throw new Error('Invalid file preparation identity');
      const abort = new AbortController();
      preparations.set(id, abort);
      const operation = prepare(event, source, abort.signal).finally(() => { preparations.delete(id); });
      pending.add(operation);
      void operation.then(() => { pending.delete(operation); }, () => { pending.delete(operation); });
      return operation;
    },
  });

  register({
    channel: FILE_DRAG_IPC.cancel,
    authorize,
    handler: (/** @type {any} */ _event, /** @type {any} */ _target, /** @type {unknown} */ requestId) => {
      if (typeof requestId === 'string') {
        preparations.get(requestId)?.abort(new Error('File preparation cancelled'));
      }
    },
  });

  register({
    channel: FILE_DRAG_IPC.start,
    authorize,
    handler: (/** @type {any} */ event, /** @type {any} */ target, /** @type {unknown} */ handle) => {
      const icon = typeof handle === 'string' ? icons.get(handle) : undefined;
      if (icon === undefined || typeof handle !== 'string') return false;
      const file = files.take(handle, false);
      if (file === undefined) return false;
      try {
        const original = borrowed.get(handle);
        if (original !== undefined && !sameVersion(original.version, statSync(original.resource.path))) {
          throw new Error('File changed before dragging');
        }
        authorize(event);
        target.webContents.startDrag({ file, icon });
        files.take(handle);
        icons.delete(handle);
        borrowed.delete(handle);
        return true;
      } catch {
        icons.delete(handle);
        borrowed.delete(handle);
        void files.release(handle).catch((/** @type {unknown} */ error) => { console.error(error); });
        return false;
      }
    },
  });

  register({
    channel: FILE_DRAG_IPC.release,
    authorize,
    handler: async (/** @type {any} */ _event, /** @type {any} */ _target, /** @type {unknown} */ handle) => {
      if (typeof handle === 'string') {
        icons.delete(handle);
        borrowed.delete(handle);
      }
      await files.release(handle);
    },
  });

  return async () => {
    if (!disposed) {
      disposed = true;
      for (const abort of preparations.values()) abort.abort(new Error('File transfer closed'));
      ipcMain.removeHandler?.(FILE_DRAG_IPC.prepare);
      ipcMain.removeHandler?.(FILE_DRAG_IPC.cancel);
      ipcMain.removeHandler?.(FILE_DRAG_IPC.start);
      ipcMain.removeHandler?.(FILE_DRAG_IPC.release);
    }
    await Promise.allSettled(pending);
    icons.clear();
    borrowed.clear();
    await files.dispose();
  };
}

module.exports = {
  createWorkspaceDragResourceResolver,
  installDesktopFileDrag,
};
