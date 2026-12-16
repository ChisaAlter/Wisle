const fs = require('node:fs');
const { isUtf8 } = require('node:buffer');
const path = require('node:path');
const { atomicWriteFile, renameWithRetry } = require('../shared/fs-safe');
const { logicalRealpathSync } = require('./logical-realpath');
const { spawn } = require('node:child_process');
const { spawnTreeOptions } = require('../shared/process-tree');
const { gitChildEnv, killProcessTree, probeGitExecutable, GIT_MAX_OUTPUT_BYTES } = require('./git-exec');
const { matchGitIgnoredInProcess } = require('./gitignore-matcher');
const {
  createCachedWorkspaceAuthority,
  hasGitDirSegment,
  hasGitMetadataTarget,
  isPathInside,
  resolveInsideWithBase,
} = require('./workspace-authority');

const NAME_COLLATOR = new Intl.Collator();

const MAX_READ_BYTES = 1024 * 1024;
const MAX_WRITE_BYTES = 1024 * 1024;
// Image bytes are decoded whole; a prefix is never a viewable image, so media
// reads get their own ceiling rather than the text read limit.
const MAX_MEDIA_BYTES = 32 * 1024 * 1024;

/** @type {((fullPath: string) => Promise<void>) | null} */
let trashItemOverride = null;

/**
 * Test seam: override Electron shell.trashItem in node:test.
 * @param {((fullPath: string) => Promise<void>) | null} fn
 */
function setTrashItem(fn) {
  trashItemOverride = typeof fn === 'function' ? fn : null;
}

/** @param {string} fullPath */
async function invokeTrashItem(fullPath) {
  if (trashItemOverride) {
    await trashItemOverride(fullPath);
    return;
  }
  const { shell } = require('electron');
  await shell.trashItem(fullPath);
}

const IMAGE_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  avif: 'image/avif',
};

const authorityCache = createCachedWorkspaceAuthority({ allowScratchCwd: true, allowBotHomes: true });

/** Test seam: pin the trust root (node:test runs outside Electron). */
function setWorkspaceAuthority(authority) {
  authorityCache.set(authority);
}

function authority() {
  return authorityCache.get();
}

function fail(message, code) {
  return { ok: false, message, ...(code ? { code } : {}) };
}

/**
 * Canonicalize a path that `resolveInside` already accepted, immediately
 * before the privileged effect. `resolveInside` returns the *lexical* target,
 * so a directory can be replaced by a link between that check and the read or
 * write that follows (check-then-use). Resolving to the real path and testing
 * containment and `.git` again while `resolveInside`'s anchors are verified
 * against the swapped-in link rather than against the name that was requested.
 *
 * A not-yet-existing target is rebuilt from its deepest existing ancestor's
 * canonical path, so a missing file still surfaces its own ENOENT instead of
 * this helper's refusal.
 *
 * Returns the canonical path, or null when it is no longer inside an
 * authorized root or lands in `.git`. This narrows the race; it does not make
 * the sequence atomic, so it is not a substitute for the authority check.
 * @param {string} cwd - the authorized cwd the caller resolved against.
 * @param {string} target - the lexical target `resolveInside` returned.
 * @param {ReturnType<typeof authority>} [authorityForRead]
 * @param {string | null} [resolvedBase] - optional pre-resolved canonical cwd.
 * @returns {Promise<string | null>}
 */
async function canonicalInside(cwd, target, authorityForRead = authority(), resolvedBase = null) {
  const base = resolvedBase ?? authorityForRead.resolveAuthorizedCwd(cwd);
  if (!base) return null;
  let node = target;
  const tail = [];
  let real = null;
  while (true) {
    try {
      // Use the same resolver as authorization, including Windows logical
      // paths for package-virtualized AppData files.
      real = logicalRealpathSync(node);
      break;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return null;
      // An existing node whose realpath cannot be resolved is a dangling link
      // (or an unreadable entry), not a path component that is merely absent.
      // Folding it into `tail` would hand the caller a path that still follows
      // the link at the moment of the write.
      if (await nodeExists(node)) return null;
      const parent = path.dirname(node);
      if (parent === node) return null;
      tail.unshift(path.basename(node));
      node = parent;
    }
  }
  if (!isPathInside(base, real)) return null;
  if (hasGitDirSegment(path.relative(base, real)) || hasGitMetadataTarget(real)) return null;
  return tail.length === 0 ? real : path.join(real, ...tail);
}

async function nodeExists(target) {
  try {
    await fs.promises.lstat(target);
    return true;
  } catch {
    return false;
  }
}

function entryRelativePath(relativePath, name) {
  const base = relativePath.replace(/\\/g, '/').replace(/\/+$/, '');
  return base ? `${base}/${name}` : name;
}

/**
 * Classify a directory's entries with one `git check-ignore --stdin -z` batch
 * (one spawn per listed directory instead of one per entry).
 * @param {string} cwd - workspace root git runs in.
 * @param {string[]} relPaths - entry paths relative to cwd.
 * @returns {Promise<{ ignored: Set<string>, gitMissing: boolean }>} ignored
 * paths, or an empty set with `gitMissing` when git is absent or fails
 * (every entry is then listed, matching the previous per-entry fallback).
 */
const CHECK_IGNORE_TIMEOUT_MS = 10_000;

/**
 * @param {string} command
 * @param {string} cwd
 * @param {string[]} relPaths
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ ignored: Set<string>, gitMissing: boolean, enoent: boolean }>}
 */
function runCheckIgnore(command, cwd, relPaths, signal) {
  if (signal?.aborted) {
    return Promise.resolve({ ignored: new Set(), gitMissing: true, enoent: false });
  }
  return new Promise((resolve) => {
    const child = spawn(command, ['-C', cwd, 'check-ignore', '--no-index', '--stdin', '-z'], {
      windowsHide: true,
      env: gitChildEnv(),
      ...spawnTreeOptions(),
    });
    /** @type {Buffer[]} */
    const chunks = [];
    let bytes = 0;
    let overflow = false;
    let settled = false;
    let onAbort = () => {};
    /** @param {{ ignored: Set<string>, gitMissing: boolean, enoent: boolean }} result */
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    onAbort = () => {
      killProcessTree(child);
      finish({ ignored: new Set(), gitMissing: true, enoent: false });
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      killProcessTree(child);
      finish({ ignored: new Set(), gitMissing: true, enoent: false });
    }, CHECK_IGNORE_TIMEOUT_MS);
    child.on('error', (error) => {
      const code = /** @type {NodeJS.ErrnoException} */ (error)?.code;
      finish({ ignored: new Set(), gitMissing: true, enoent: code === 'ENOENT' });
    });
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > GIT_MAX_OUTPUT_BYTES) {
        if (!overflow) { overflow = true; killProcessTree(child); }
        return;
      }
      chunks.push(chunk);
    });
    child.on('close', (code) => {
      if (overflow || (code !== 0 && code !== 1)) {
        finish({ ignored: new Set(), gitMissing: true, enoent: false });
        return;
      }
      const out = Buffer.concat(chunks).toString('utf8');
      finish({
        ignored: new Set(out.split('\0').filter((part) => part.length > 0)),
        gitMissing: false,
        enoent: false,
      });
    });
    child.stdin.on('error', () => { /* Child exited before consuming stdin; close settles. */ });
    child.stdin.end(`${relPaths.join('\0')}\0`);
  });
}

/**
 * @param {string} cwd
 * @param {string[]} relPaths
 * @param {{ signal?: AbortSignal }} [options]
 */
async function gitIgnoredSet(cwd, relPaths, options) {
  const signal = options?.signal;
  if (relPaths.length === 0 || signal?.aborted) return { ignored: new Set(), gitMissing: false };
  let res = await runCheckIgnore('git', cwd, relPaths, signal);
  if (res.enoent && !signal?.aborted) {
    const fallback = probeGitExecutable();
    if (fallback) res = await runCheckIgnore(fallback, cwd, relPaths, signal);
  }
  return { ignored: res.ignored, gitMissing: res.gitMissing };
}

/**
 * Single-pass filter of `readdir` entries: drops `.git`, builds relative paths,
 * and records whether `.git` or `.gitignore` exists in the listed directory.
 * @param {fs.Dirent[]} names
 * @param {string} relativePath
 */
function partitionDirEntries(names, relativePath) {
  /** @type {fs.Dirent[]} */
  const candidates = [];
  /** @type {string[]} */
  const relPaths = [];
  let targetHasDotGit = false;
  let targetHasGitIgnore = false;
  const caseInsensitiveFs = process.platform === 'win32' || process.platform === 'darwin';
  for (let i = 0; i < names.length; i += 1) {
    const entry = names[i];
    const name = entry.name;
    const lowered = caseInsensitiveFs ? name.toLowerCase() : name;
    if (lowered === '.git') {
      targetHasDotGit = true;
      if (name === '.git') continue;
    } else if (lowered === '.gitignore') {
      targetHasGitIgnore = true;
    }
    candidates.push(entry);
    relPaths.push(entryRelativePath(relativePath, name));
  }
  return { candidates, relPaths, targetHasDotGit, targetHasGitIgnore };
}

async function listDir(cwd, relativePath) {
  const auth = authority();
  const resolved = resolveInsideWithBase(auth, cwd, relativePath);
  if (!resolved) return fail('Path is outside the workspace.', 'workspace/outside');
  const realTarget = resolved.realTarget ?? await canonicalInside(cwd, resolved.target, auth, resolved.base);
  if (!realTarget) return fail('Path is outside the workspace.', 'workspace/outside');
  let names;
  try {
    names = await fs.promises.readdir(realTarget, { withFileTypes: true });
  } catch (error) {
    return fail(error.message || 'Could not list directory.');
  }
  const { candidates, relPaths, targetHasDotGit, targetHasGitIgnore } = partitionDirEntries(names, relativePath);
  let ignored;
  let gitMissing = false;
  if (candidates.length === 0) {
    ignored = new Set();
  } else {
    const fast = await matchGitIgnoredInProcess({
      cwd,
      realCwd: resolved.base ?? undefined,
      relativePath,
      target: resolved.target,
      realTarget,
      candidates,
      relPaths,
      targetHasDotGit,
      targetHasGitIgnore,
    });
    if (fast.handled) {
      ignored = fast.ignored;
    } else {
      ({ ignored, gitMissing } = await gitIgnoredSet(cwd, relPaths));
    }
  }
  const entries = [];
  for (let index = 0; index < candidates.length; index += 1) {
    if (!gitMissing && ignored.has(relPaths[index])) continue;
    entries.push({
      name: candidates[index].name,
      kind: candidates[index].isDirectory() ? 'directory' : 'file',
    });
  }
  entries.sort((left, right) => {
    if (left.kind !== right.kind) return left.kind === 'directory' ? -1 : 1;
    return NAME_COLLATOR.compare(left.name, right.name);
  });
  return { ok: true, entries };
}

function looksBinary(buf) {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

async function readFileUsing(authorityForRead, cwd, relativePath) {
  if (typeof relativePath !== 'string' || relativePath.trim() === '') {
    return fail('File path is required.');
  }
  const resolved = resolveInsideWithBase(authorityForRead, cwd, relativePath);
  if (!resolved) return fail('Path is outside the workspace.');
  const realTarget = await canonicalInside(cwd, resolved.target, authorityForRead, resolved.base);
  if (!realTarget) return fail('Path is outside the workspace.');
  let stat;
  try {
    stat = await fs.promises.stat(realTarget);
  } catch (error) {
    return fail(error.message || 'Could not read file.');
  }
  if (!stat.isFile()) return fail('Not a file.');
  const truncated = stat.size > MAX_READ_BYTES;
  let buf;
  try {
    if (truncated) {
      const handle = await fs.promises.open(realTarget, 'r');
      try {
        const slice = Buffer.alloc(MAX_READ_BYTES);
        const { bytesRead } = await handle.read(slice, 0, MAX_READ_BYTES, 0);
        buf = slice.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    } else {
      buf = await fs.promises.readFile(realTarget);
    }
  } catch (error) {
    return fail(error.message || 'Could not read file.');
  }
  if (looksBinary(buf) || (!truncated && !isUtf8(buf))) {
    return { ok: true, binary: true, text: '', truncated };
  }
  return { ok: true, binary: false, text: buf.toString('utf8'), truncated };
}

/**
 * Main-process preview reader. The injected authority can include the
 * Host-owned scratch cwd without widening the ordinary filesystem IPC.
 * @param {{ resolveAuthorizedCwd: Function, resolveInside: Function }} authorityForRead
 */
function createWorkspaceFileReader(authorityForRead) {
  if (!authorityForRead || typeof authorityForRead.resolveAuthorizedCwd !== 'function') {
    throw new TypeError('workspace file reader requires a workspace authority');
  }
  return {
    readFile(cwd, relativePath) {
      return readFileUsing(authorityForRead, cwd, relativePath);
    },
  };
}

async function readFile(cwd, relativePath) {
  return readFileUsing(authority(), cwd, relativePath);
}

async function readFileMedia(cwd, relativePath) {
  if (typeof relativePath !== 'string' || relativePath.trim() === '') {
    return fail('File path is required.');
  }
  const ext = path.extname(relativePath).slice(1).toLowerCase();
  const mime = IMAGE_MIME[ext];
  if (!mime) return fail('Not an image file.');
  const auth = authority();
  const resolved = resolveInsideWithBase(auth, cwd, relativePath);
  if (!resolved) return fail('Path is outside the workspace.');
  const realTarget = await canonicalInside(cwd, resolved.target, auth, resolved.base);
  if (!realTarget) return fail('Path is outside the workspace.');
  let stat;
  try {
    stat = await fs.promises.stat(realTarget);
  } catch (error) {
    return fail(error.message || 'Could not read file.');
  }
  if (!stat.isFile()) return fail('Not a file.');
  const truncated = stat.size > MAX_MEDIA_BYTES;
  let buf;
  try {
    if (truncated) {
      const handle = await fs.promises.open(realTarget, 'r');
      try {
        const slice = Buffer.alloc(MAX_MEDIA_BYTES);
        const { bytesRead } = await handle.read(slice, 0, MAX_MEDIA_BYTES, 0);
        buf = slice.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    } else {
      buf = await fs.promises.readFile(realTarget);
    }
  } catch (error) {
    return fail(error.message || 'Could not read file.');
  }
  return { ok: true, mime, base64: buf.toString('base64'), truncated };
}

/**
 * True when any path segment is `.git` (case-insensitive: Windows/macOS
 * filesystems resolve `.GIT` to the same node). listDir already hides `.git`;
 * writes must not reach it either (L-4) — a save into `.git/hooks/…` or
 * `.git/config` escalates to code execution on the next git invocation, and
 * overwriting a `.git` gitlink file corrupts worktrees/submodules.
 *
 * Kept separate from the authority check so the refusal carries a specific
 * message; `resolveInside` enforces the same rule as a backstop, including for
 * links with innocuous names that resolve into `.git`.
 */
function touchesGitDir(relativePath) {
  return hasGitDirSegment(relativePath);
}

/** @param {string} file @param {Buffer} expected */
async function checkDiskText(file, expected) {
  const changed = () => Object.assign(new Error('File changed on disk.'), { code: 'FILE_CHANGED' });
  const handle = await fs.promises.open(file, 'r').catch((error) => {
    throw error.code === 'ENOENT' ? changed() : error;
  });
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== expected.length) throw changed();
    const bytes = Buffer.alloc(expected.length + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== expected.length || !bytes.subarray(0, bytesRead).equals(expected)) throw changed();
  } finally {
    await handle.close();
  }
}

// Serialize writes per file across tabs. Check before every rename attempt,
// including after a Windows sharing-violation backoff.
/** @type {Map<string, Promise<void>>} */
const publishing = new Map();
/** @param {string} file @param {string} text @param {string} [expectedText] */
async function publishText(file, text, expectedText) {
  const key = process.platform === 'win32' ? file.toLowerCase() : file;
  const previous = publishing.get(key);
  const expected = expectedText === undefined ? undefined : Buffer.from(expectedText);
  const publish = () => atomicWriteFile(file, text, {
    encoding: 'utf8',
    beforeRename: expected && (() => checkDiskText(file, expected)),
  });
  const current = previous ? previous.then(publish, publish) : publish();
  publishing.set(key, current);
  try { await current; }
  finally { if (publishing.get(key) === current) publishing.delete(key); }
}

/** @param {string} cwd @param {string} relativePath @param {string} text @param {string} [expectedText] */
async function writeFile(cwd, relativePath, text, expectedText) {
  if (typeof relativePath !== 'string' || relativePath.trim() === '') {
    return fail('File path is required.');
  }
  if (typeof text !== 'string') return fail('File text is required.');
  if (expectedText !== undefined && (typeof expectedText !== 'string' || Buffer.byteLength(expectedText) > MAX_READ_BYTES)) {
    return fail('Expected a complete text file.', 'FILE_CHANGED');
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_WRITE_BYTES) {
    return fail('File is too large to save from this panel.');
  }
  if (touchesGitDir(relativePath)) {
    return fail('Saving inside .git is not allowed.');
  }
  const auth = authority();
  const resolved = resolveInsideWithBase(auth, cwd, relativePath);
  if (!resolved) return fail('Path is outside the workspace.');
  const { target, base } = resolved;
  try {
    const stat = await fs.promises.stat(target);
    if (!stat.isFile()) return fail('Not a file.');
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') {
      return fail(error instanceof Error ? error.message : 'Could not write file.');
    }
  }
  try {
    const parent = path.dirname(target);
    if (expectedText === undefined) await fs.promises.mkdir(parent, { recursive: true });
    // Re-check after the await: the chain can be swapped for a link between
    // `resolveInside` and here (check-then-use). Validate the complete
    // destination — final component included — and write to that canonical
    // path so a dangling or outside-resolving link cannot receive the bytes.
    const realTarget = await canonicalInside(cwd, target, auth, base);
    if (!realTarget) return fail('Path is outside the workspace.');
    await publishText(realTarget, text, expectedText);
  } catch (error) {
    if (expectedText !== undefined && /** @type {NodeJS.ErrnoException} */ (error).code === 'FILE_CHANGED') {
      return fail('File changed on disk.', 'FILE_CHANGED');
    }
    return fail(error instanceof Error ? error.message : 'Could not write file.');
  }
  return { ok: true };
}

/**
 * Check whether `target` is the workspace root itself (`base`).
 * @param {string} base
 * @param {string} target
 */
function isSamePath(base, target) {
  const a = path.resolve(base);
  const b = path.resolve(target);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Validate a non-empty relative path for mutation operations.
 * @param {unknown} relativePath
 * @returns {string | null} error message when invalid, otherwise null.
 */
function validateMutationPath(relativePath) {
  if (typeof relativePath !== 'string' || relativePath.trim() === '') {
    return 'Path is required.';
  }
  if (/[\0\r\n]/.test(relativePath)) {
    return 'Path contains invalid characters.';
  }
  if (touchesGitDir(relativePath)) {
    return 'Modifying .git is not allowed.';
  }
  return null;
}

/**
 * @param {string} cwd
 * @param {string} relativePath
 * @param {string} [text]
 */
async function createFile(cwd, relativePath, text = '') {
  const invalid = validateMutationPath(relativePath);
  if (invalid) return fail(invalid);
  const content = typeof text === 'string' ? text : '';
  if (Buffer.byteLength(content, 'utf8') > MAX_WRITE_BYTES) {
    return fail('File is too large to create from this panel.');
  }
  const auth = authority();
  const resolved = resolveInsideWithBase(auth, cwd, relativePath);
  if (!resolved) return fail('Path is outside the workspace.', 'workspace/outside');
  const base = resolved.base ?? auth.resolveAuthorizedCwd(cwd);
  if (!base || isSamePath(base, resolved.target)) {
    return fail('Cannot create a file at the workspace root.');
  }
  const initialReal = await canonicalInside(cwd, resolved.target, auth, base);
  if (!initialReal) return fail('Path is outside the workspace.', 'workspace/outside');
  if (await nodeExists(initialReal)) {
    return fail('A file or folder with that name already exists.', 'EEXIST');
  }
  try {
    const parent = path.dirname(initialReal);
    await fs.promises.mkdir(parent, { recursive: true });
    const realTarget = await canonicalInside(cwd, resolved.target, auth, base);
    if (!realTarget) return fail('Path is outside the workspace.', 'workspace/outside');
    const handle = await fs.promises.open(realTarget, 'wx');
    try {
      if (content.length > 0) {
        await handle.writeFile(content, { encoding: 'utf8' });
      }
    } finally {
      await handle.close();
    }
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error)?.code;
    if (code === 'EEXIST') {
      return fail('A file or folder with that name already exists.', 'EEXIST');
    }
    return fail(error instanceof Error ? error.message : 'Could not create file.');
  }
  return { ok: true };
}

/**
 * @param {string} cwd
 * @param {string} relativePath
 */
async function createDir(cwd, relativePath) {
  const invalid = validateMutationPath(relativePath);
  if (invalid) return fail(invalid);
  const auth = authority();
  const resolved = resolveInsideWithBase(auth, cwd, relativePath);
  if (!resolved) return fail('Path is outside the workspace.', 'workspace/outside');
  const base = resolved.base ?? auth.resolveAuthorizedCwd(cwd);
  if (!base || isSamePath(base, resolved.target)) {
    return fail('Cannot create a folder at the workspace root.');
  }
  const initialReal = await canonicalInside(cwd, resolved.target, auth, base);
  if (!initialReal) return fail('Path is outside the workspace.', 'workspace/outside');
  if (await nodeExists(initialReal)) {
    return fail('A file or folder with that name already exists.', 'EEXIST');
  }
  try {
    const parent = path.dirname(initialReal);
    await fs.promises.mkdir(parent, { recursive: true });
    const realTarget = await canonicalInside(cwd, resolved.target, auth, base);
    if (!realTarget) return fail('Path is outside the workspace.', 'workspace/outside');
    await fs.promises.mkdir(realTarget, { recursive: false });
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error)?.code;
    if (code === 'EEXIST') {
      return fail('A file or folder with that name already exists.', 'EEXIST');
    }
    return fail(error instanceof Error ? error.message : 'Could not create folder.');
  }
  return { ok: true };
}

/**
 * @param {string} cwd
 * @param {string} oldRelativePath
 * @param {string} newRelativePath
 */
async function resolveRenameEndpoints(cwd, oldRelativePath, newRelativePath) {
  const oldInvalid = validateMutationPath(oldRelativePath);
  if (oldInvalid) return { error: fail(oldInvalid) };
  const newInvalid = validateMutationPath(newRelativePath);
  if (newInvalid) return { error: fail(newInvalid) };
  const auth = authority();
  const oldResolved = resolveInsideWithBase(auth, cwd, oldRelativePath);
  if (!oldResolved) return { error: fail('Source path is outside the workspace.', 'workspace/outside') };
  const newResolved = resolveInsideWithBase(auth, cwd, newRelativePath);
  if (!newResolved) return { error: fail('Target path is outside the workspace.', 'workspace/outside') };
  const base = oldResolved.base ?? auth.resolveAuthorizedCwd(cwd);
  if (!base) return { error: fail('Path is outside the workspace.', 'workspace/outside') };
  if (isSamePath(base, oldResolved.target) || isSamePath(base, newResolved.target)) {
    return { error: fail('Cannot rename the workspace root.') };
  }
  const realOld = await canonicalInside(cwd, oldResolved.target, auth, base);
  if (!realOld) return { error: fail('Source path is outside the workspace.', 'workspace/outside') };
  const realNew = await canonicalInside(cwd, newResolved.target, auth, base);
  if (!realNew) return { error: fail('Target path is outside the workspace.', 'workspace/outside') };
  return { auth, base, oldResolved, newResolved, realOld, realNew };
}

/**
 * @param {string} cwd
 * @param {string} oldRelativePath
 * @param {string} newRelativePath
 */
async function renamePath(cwd, oldRelativePath, newRelativePath) {
  const endpoints = await resolveRenameEndpoints(cwd, oldRelativePath, newRelativePath);
  if (endpoints.error) return endpoints.error;
  const { auth, base, oldResolved, newResolved, realOld, realNew } = endpoints;
  if (realOld === realNew) return { ok: true };
  let oldStat;
  try {
    oldStat = await fs.promises.lstat(realOld);
  } catch (error) {
    return fail(error instanceof Error ? error.message : 'Source path does not exist.');
  }
  if (oldStat.isDirectory() && isPathInside(realOld, realNew)) {
    return fail('Cannot move a folder into itself.');
  }
  const caseOnlyRename = realOld.toLowerCase() === realNew.toLowerCase();
  if (!caseOnlyRename && await nodeExists(realNew)) {
    return fail('A file or folder with that name already exists.', 'EEXIST');
  }
  try {
    await fs.promises.mkdir(path.dirname(realNew), { recursive: true });
    const verifiedOld = await canonicalInside(cwd, oldResolved.target, auth, base);
    const verifiedNew = await canonicalInside(cwd, newResolved.target, auth, base);
    if (!verifiedOld || !verifiedNew) {
      return fail('Path is outside the workspace.', 'workspace/outside');
    }
    await renameWithRetry(verifiedOld, verifiedNew);
  } catch (error) {
    return fail(error instanceof Error ? error.message : 'Could not rename path.');
  }
  return { ok: true };
}

/**
 * @param {string} cwd
 * @param {string} relativePath
 */
async function deleteToTrash(cwd, relativePath) {
  const invalid = validateMutationPath(relativePath);
  if (invalid) return fail(invalid);
  const auth = authority();
  const resolved = resolveInsideWithBase(auth, cwd, relativePath);
  if (!resolved) return fail('Path is outside the workspace.', 'workspace/outside');
  const base = resolved.base ?? auth.resolveAuthorizedCwd(cwd);
  if (!base || isSamePath(base, resolved.target)) {
    return fail('Cannot delete the workspace root.');
  }
  const realTarget = await canonicalInside(cwd, resolved.target, auth, base);
  if (!realTarget) return fail('Path is outside the workspace.', 'workspace/outside');
  try {
    await fs.promises.lstat(realTarget);
  } catch (error) {
    return fail(error instanceof Error ? error.message : 'Path does not exist.');
  }
  try {
    await invokeTrashItem(realTarget);
  } catch (error) {
    return fail(error instanceof Error ? error.message : 'Could not move item to trash.');
  }
  return { ok: true };
}

const { createWorkspaceSearcher } = require('./workspace-search');
const { searchFiles, searchContent, cancelSearch } = createWorkspaceSearcher({
  asCwd: (cwd) => authority().resolveAuthorizedCwd(cwd),
  authority,
  canonicalInside,
  entryRelativePath,
  looksBinary,
  matchGitIgnoredInProcess,
  gitIgnoredSet,
});

module.exports = {
  listDir,
  readFile,
  createWorkspaceFileReader,
  readFileMedia,
  writeFile,
  createFile,
  createDir,
  renamePath,
  deleteToTrash,
  searchFiles,
  searchContent,
  cancelSearch,
  setWorkspaceAuthority,
  setTrashItem,
};
