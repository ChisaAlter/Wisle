'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Explicit allowlist of non-executable document, config/data, raster image,
 * audio, and video extensions that may be handed to `electron.shell.openPath`.
 *
 * Active web/scriptable markup (.svg, .html, .htm, .hta, .xhtml),
 * macro-enabled office formats (.docm, .xlsm, .pptm), scripts, executables,
 * launchers, archives, disk images, installers, and OS bundles are
 * intentionally excluded.
 */
const SAFE_OPEN_FILE_EXTENSIONS = new Set([
  // Documents & plain text
  '.txt', '.md', '.markdown', '.mdx', '.rst', '.pdf', '.csv', '.tsv', '.log',
  '.diff', '.patch', '.rtf', '.docx', '.xlsx', '.pptx', '.odt', '.ods', '.odp',
  '.epub', '.pages', '.numbers', '.key',
  // Structured data, configuration & non-executable stylesheets/schemas
  '.json', '.jsonc', '.json5', '.jsonl', '.ndjson', '.yaml', '.yml', '.toml',
  '.xml', '.ini', '.conf', '.cfg', '.properties', '.css', '.scss', '.less',
  '.sql', '.graphql', '.gql', '.proto',
  // Raster images (.svg intentionally excluded: browsers execute inline script)
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.avif',
  '.tif', '.tiff', '.heic', '.heif',
  // Audio & video
  '.mp4', '.mp3', '.wav', '.m4a', '.m4v', '.ogg', '.opus', '.flac', '.aac',
  '.webm', '.mov', '.mkv', '.avi',
]);

/**
 * macOS directory bundle extensions that `shell.openPath` may launch or execute
 * rather than browsing in Finder.
 */
const BLOCKED_DIRECTORY_BUNDLE_EXTENSIONS = new Set([
  '.app',
  '.action',
  '.workflow',
  '.scptd',
  '.osax',
  '.pkg',
  '.mpkg',
  '.bundle',
  '.prefpane',
  '.saver',
  '.plugin',
  '.framework',
  '.kext',
  '.xpc',
  '.appex',
]);

const REFUSE_FILE_REASON = 'Refusing to open executable, script, or unsupported file type with system default handler.';
const REFUSE_BUNDLE_REASON = 'Refusing to open macOS executable bundle directory with system default handler.';

/**
 * Extract the final non-empty path segment across POSIX and Windows separators.
 * @param {string} raw
 * @returns {string}
 */
function lastPathSegment(raw) {
  const parts = raw.split(/[\\/]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : '';
}

/**
 * True when `target` is a regular-file path whose basename does not end with
 * trailing dots, spaces, or path separators and whose lowercase extension is in
 * `SAFE_OPEN_FILE_EXTENSIONS`.
 * @param {unknown} target
 * @returns {boolean}
 */
function isSafeOpenFilePath(target) {
  if (typeof target !== 'string' || target.length === 0) return false;
  if (/[\\/]$/.test(target)) return false;
  const base = lastPathSegment(target);
  if (!base || base === '.' || base === '..') return false;
  // Reject Windows trailing dot/space filename normalization evasions (e.g. "foo.txt." or "foo.txt ").
  if (/[. ]$/.test(base)) return false;
  const ext = path.extname(base).toLowerCase();
  return ext !== '' && SAFE_OPEN_FILE_EXTENSIONS.has(ext);
}

/**
 * True when `target` ends with a macOS bundle directory extension (ignoring
 * trailing slashes/backslashes and Windows trailing dots/spaces).
 * @param {unknown} target
 * @returns {boolean}
 */
function isBlockedDirectoryBundlePath(target) {
  if (typeof target !== 'string' || target.length === 0) return false;
  const trimmed = target.replace(/[\\/]+$/, '');
  if (!trimmed) return false;
  const base = lastPathSegment(trimmed).replace(/[. ]+$/, '');
  if (!base) return false;
  const ext = path.extname(base).toLowerCase();
  return ext !== '' && BLOCKED_DIRECTORY_BUNDLE_EXTENSIONS.has(ext);
}

/**
 * True when `dirPath` contains macOS `Contents/Info.plist` executable bundle metadata.
 * @param {unknown} dirPath
 * @returns {boolean}
 */
function hasMacOsBundleMetadata(dirPath) {
  if (typeof dirPath !== 'string' || dirPath.length === 0) return false;
  try {
    fs.lstatSync(path.join(dirPath, 'Contents', 'Info.plist'));
    return true;
  } catch {
    return false;
  }
}

/**
 * Evaluate whether `electron.shell.openPath` is permitted for a workspace target.
 * Checks both the pre-resolution requested path and the canonical resolved path
 * to preserve symlink defense.
 *
 * @param {{ requestedPath: string, resolvedPath: string, isDirectory: boolean }} input
 * @returns {{ allowed: true } | { allowed: false, reason: string }}
 */
function evaluateOpenPathPolicy({ requestedPath, resolvedPath, isDirectory }) {
  if (isDirectory) {
    if (
      isBlockedDirectoryBundlePath(requestedPath)
      || isBlockedDirectoryBundlePath(resolvedPath)
      || hasMacOsBundleMetadata(resolvedPath)
    ) {
      return { allowed: false, reason: REFUSE_BUNDLE_REASON };
    }
    return { allowed: true };
  }
  if (!isSafeOpenFilePath(requestedPath) || !isSafeOpenFilePath(resolvedPath)) {
    return { allowed: false, reason: REFUSE_FILE_REASON };
  }
  return { allowed: true };
}

module.exports = {
  SAFE_OPEN_FILE_EXTENSIONS,
  BLOCKED_DIRECTORY_BUNDLE_EXTENSIONS,
  isSafeOpenFilePath,
  isBlockedDirectoryBundlePath,
  hasMacOsBundleMetadata,
  evaluateOpenPathPolicy,
};
