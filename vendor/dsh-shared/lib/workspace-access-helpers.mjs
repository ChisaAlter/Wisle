/**
 * Internal path-syntax, boundary-anchor, and rule-matching helpers for
 * `vendor/dsh-shared/lib/workspace-access.mjs` (encapsulated behind package exports).
 */
import fs from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  canonicalExistingPath,
  samePath,
  stripSafeLocalExtendedPrefix,
  withinPath,
} from './path-guard.mjs';

const EXTENDED_OR_DEVICE_RE = /^(?:[\\/]{2}[?.](?:[\\/]|$)|[\\/]\?\?(?:[\\/]|$))/u;
const UNC_PREFIX_RE = /^(?:\\\\|\/\/)/u;
const DRIVE_PREFIX_RE = /^[A-Za-z]:/u;
const VALID_DRIVE_ABS_RE = /^[A-Za-z]:(?:[\\/]|$)/u;
const WINDOWS_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

/**
 * Inspect a raw path BEFORE path folding (`path.resolve`) for syntax-level attacks:
 * control chars, extended/device prefixes (`\\?\`, `\\.\`, `\??\`), unauthorized UNC,
 * NTFS ADS (`:` outside a legal `X:\` drive prefix), drive-relative paths (`C:foo`),
 * trailing dot/space on any segment, and Windows reserved device names (`CON/PRN/AUX/NUL/COM1-9/LPT1-9`).
 * @param {unknown} rawPath
 * @returns {{ ok: true, trimmed: string } | { ok: false, code: string, reason: string }}
 */
export function inspectRawTargetSyntax(rawPath) {
  if (typeof rawPath !== 'string') {
    return { ok: false, code: 'invalid_path', reason: 'Target path must be a non-empty string.' };
  }
  if (/[\0\r\n]/u.test(rawPath)) {
    return { ok: false, code: 'unsafe_path_syntax', reason: 'Path contains illegal control characters.' };
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { ok: false, code: 'invalid_path', reason: 'Target path must not be empty.' };
  }
  const unpaddedEnd = rawPath.trimStart();
  if (EXTENDED_OR_DEVICE_RE.test(unpaddedEnd)) {
    return { ok: false, code: 'extended_or_device_path_denied', reason: `Extended or device path prefix is denied: ${trimmed}` };
  }
  if (UNC_PREFIX_RE.test(unpaddedEnd)) {
    return { ok: false, code: 'unauthorized_unc_denied', reason: `Unauthorized UNC path is denied: ${trimmed}` };
  }
  const segCheck = inspectRawPathSegments(unpaddedEnd);
  if (!segCheck.ok) return segCheck;
  return { ok: true, trimmed };
}

/**
 * Validate drive prefix, NTFS ADS colons, trailing dots/spaces, and Windows reserved
 * device names across every raw segment before folding.
 * @param {string} trimmed
 * @returns {{ ok: true, trimmed: string } | { ok: false, code: string, reason: string }}
 */
function inspectRawPathSegments(trimmed) {
  let remainder = trimmed;
  if (DRIVE_PREFIX_RE.test(trimmed)) {
    if (!VALID_DRIVE_ABS_RE.test(trimmed)) {
      return { ok: false, code: 'drive_relative_path_denied', reason: `Drive-relative path is denied: ${trimmed}` };
    }
    remainder = trimmed.slice(2);
  }
  if (remainder.includes(':')) {
    return { ok: false, code: 'ntfs_ads_denied', reason: `NTFS alternate data stream or colon syntax is denied: ${trimmed}` };
  }
  const rawSegments = remainder.split(/[\\/]+/);
  for (const segment of rawSegments) {
    if (!segment) continue;
    const check = inspectSingleSegment(segment, trimmed);
    if (!check.ok) return check;
  }
  return { ok: true, trimmed };
}

/**
 * @param {string} segment
 * @param {string} fullPath
 * @returns {{ ok: true } | { ok: false, code: string, reason: string }}
 */
function inspectSingleSegment(segment, fullPath) {
  if (segment !== '.' && segment !== '..' && /[. ]$/u.test(segment)) {
    return {
      ok: false,
      code: 'trailing_dot_or_space_denied',
      reason: `Path segment with trailing dot or space is denied: ${fullPath}`,
    };
  }
  const stem = segment.split('.')[0].trimEnd();
  if (stem && WINDOWS_RESERVED_DEVICE_RE.test(stem)) {
    return {
      ok: false,
      code: 'windows_reserved_device_name_denied',
      reason: `Windows reserved device name "${segment}" is denied: ${fullPath}`,
    };
  }
  return { ok: true };
}

/**
 * Normalize a relative allowlist/protected path rule into POSIX form.
 * Rejects empty, absolute, traversal, `.git`, ADS, UNC, trailing dot/space,
 * and Windows reserved device names.
 * @param {unknown} entry
 * @returns {string}
 */
export function normalizeRelativeRulePath(entry) {
  if (typeof entry !== 'string') return '';
  const trimmed = entry.trim();
  if (!trimmed) return '';
  const syntax = inspectRawTargetSyntax(trimmed);
  if (!syntax.ok) return '';
  if (isAbsolute(trimmed) || DRIVE_PREFIX_RE.test(trimmed)) return '';
  const posix = trimmed.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!posix || posix === '.' || posix === '..') return '';
  const parts = posix.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
    return '';
  }
  return posix;
}

/**
 * Test whether a normalized POSIX relative path matches any normalized prefix/file rule.
 * @param {string} relPosix
 * @param {string[]} rules
 * @returns {boolean}
 */
export function matchesRelPathRules(relPosix, rules) {
  if (!Array.isArray(rules) || rules.length === 0) return false;
  const target = process.platform === 'win32' ? relPosix.toLowerCase() : relPosix;
  for (const raw of rules) {
    const rule = normalizeRelativeRulePath(raw);
    if (!rule) continue;
    const normRule = process.platform === 'win32' ? rule.toLowerCase() : rule;
    if (target === normRule || target.startsWith(`${normRule}/`)) return true;
  }
  return false;
}

/**
 * Best-effort canonicalization of an existing or non-existing anchor directory.
 * @param {unknown} candidate
 * @returns {string}
 */
export function tryCanonicalAnchor(candidate) {
  if (typeof candidate !== 'string' || !candidate.trim()) return '';
  try {
    return stripSafeLocalExtendedPrefix(canonicalExistingPath(candidate.trim()));
  } catch {
    try {
      return stripSafeLocalExtendedPrefix(resolve(candidate.trim()));
    } catch {
      return '';
    }
  }
}

/**
 * Strictly canonicalize an existing directory via `realpathSync.native`.
 * @param {string} candidate
 * @returns {string}
 */
export function realpathNativeLocal(candidate) {
  return stripSafeLocalExtendedPrefix(fs.realpathSync.native(resolve(candidate)));
}

/**
 * Collect OS-appropriate system, credential, and runtime anchor directories for
 * workspace boundary checks.
 * @param {string} dshHome
 * @param {string[]} extraForbiddenRoots
 */
export function collectBoundaryAnchors(dshHome, extraForbiddenRoots) {
  const home = homedir();
  const canonicalHome = tryCanonicalAnchor(home);
  const canonicalTmp = tryCanonicalAnchor(tmpdir());
  const canonicalDshHome = tryCanonicalAnchor(dshHome);
  const canonicalDshParent = canonicalDshHome ? tryCanonicalAnchor(dirname(canonicalDshHome)) : '';
  const subtreeCandidates = collectPlatformSensitivePaths(home);

  for (const key of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME']) {
    if (typeof process.env[key] === 'string' && process.env[key].trim()) {
      subtreeCandidates.push(process.env[key]);
    }
  }

  /** @type {string[]} */
  const subtreeAnchors = [];
  for (const candidate of subtreeCandidates) {
    const resolved = tryCanonicalAnchor(candidate);
    if (resolved) subtreeAnchors.push(resolved);
  }
  /** @type {string[]} */
  const extraAnchors = [];
  for (const root of extraForbiddenRoots) {
    const resolved = tryCanonicalAnchor(root);
    if (resolved) extraAnchors.push(resolved);
  }

  const canonicalLocalAppData = process.platform === 'win32'
    ? tryCanonicalAnchor(process.env.LOCALAPPDATA || '')
    : '';
  const canonicalVar = process.platform !== 'win32' ? tryCanonicalAnchor('/var') : '';

  return {
    canonicalHome,
    canonicalTmp,
    canonicalDshHome,
    canonicalDshParent,
    canonicalLocalAppData,
    canonicalVar,
    subtreeAnchors,
    extraAnchors,
  };
}

/** @param {string} home */
function collectPlatformSensitivePaths(home) {
  /** @type {string[]} */
  const paths = [];
  if (home) {
    paths.push(
      join(home, '.ssh'),
      join(home, '.gnupg'),
      join(home, '.aws'),
      join(home, '.kube'),
      join(home, '.docker'),
      join(home, '.config'),
    );
    if (process.platform === 'darwin') {
      paths.push(join(home, 'Library'), join(home, 'Library', 'Application Support'));
    }
  }
  if (process.platform === 'win32') {
    for (const key of ['APPDATA', 'WINDIR', 'SystemRoot', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramFiles(X86)', 'ProgramData']) {
      if (typeof process.env[key] === 'string' && process.env[key].trim()) {
        paths.push(process.env[key]);
      }
    }
    const sysDrive = `${process.env.SystemDrive || 'C:'}\\`;
    paths.push(
      join(sysDrive, 'Windows'),
      join(sysDrive, 'Program Files'),
      join(sysDrive, 'Program Files (x86)'),
      join(sysDrive, 'ProgramData'),
      join(sysDrive, 'Users', 'Default'),
      join(sysDrive, 'Recovery'),
      join(sysDrive, 'System Volume Information'),
    );
  } else if (process.platform === 'darwin') {
    paths.push('/System', '/Library', '/Applications', '/etc', '/private/etc', '/usr', '/bin', '/sbin');
  } else {
    paths.push('/etc', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/boot', '/proc', '/sys', '/dev', '/root', '/run');
  }
  return paths;
}

/**
 * Bidirectional subtree overlap test: returns true when `a` contains `b` OR `b` contains `a`.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function overlapsSubtreeInternal(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a.trim() || !b.trim()) return false;
  let normA;
  let normB;
  try {
    normA = stripSafeLocalExtendedPrefix(a.trim());
    normB = stripSafeLocalExtendedPrefix(b.trim());
  } catch {
    return false;
  }
  return withinPath(normA, normB) || withinPath(normB, normA);
}

/**
 * Check whether `canonical` overlaps any high-risk system, home, DSH_HOME, or caller-forbidden root.
 * @param {string} canonical
 * @param {ReturnType<typeof collectBoundaryAnchors>} anchors
 * @returns {{ ok: true } | { ok: false, code: string, reason: string }}
 */
export function checkHighRiskBoundary(canonical, anchors) {
  const isStrictlyInsideTmp = Boolean(
    anchors.canonicalTmp
    && withinPath(anchors.canonicalTmp, canonical)
    && !samePath(anchors.canonicalTmp, canonical),
  );
  if (anchors.canonicalTmp && (samePath(anchors.canonicalTmp, canonical) || withinPath(canonical, anchors.canonicalTmp))) {
    return { ok: false, code: 'tmp_root_denied', reason: 'System temp root or its ancestor cannot be used as a workspace.' };
  }
  if (anchors.canonicalHome && withinPath(canonical, anchors.canonicalHome)) {
    return { ok: false, code: 'home_root_denied', reason: 'User home directory or its ancestor cannot be used as a workspace.' };
  }
  if (anchors.canonicalDshHome && overlapsSubtreeInternal(anchors.canonicalDshHome, canonical)) {
    return { ok: false, code: 'dsh_home_overlap_denied', reason: 'Workspace overlaps $DSH_HOME data directory.' };
  }
  if (anchors.canonicalDshParent && withinPath(canonical, anchors.canonicalDshParent)) {
    return { ok: false, code: 'dsh_home_parent_denied', reason: 'Workspace cannot be an ancestor of $DSH_HOME.' };
  }
  if (anchors.canonicalLocalAppData && !isStrictlyInsideTmp && overlapsSubtreeInternal(anchors.canonicalLocalAppData, canonical)) {
    return { ok: false, code: 'system_dir_overlap_denied', reason: 'Workspace overlaps LOCALAPPDATA system directory.' };
  }
  if (anchors.canonicalVar && !isStrictlyInsideTmp && overlapsSubtreeInternal(anchors.canonicalVar, canonical)) {
    return { ok: false, code: 'system_dir_overlap_denied', reason: 'Workspace overlaps /var system directory.' };
  }
  if (anchors.subtreeAnchors.some((anchor) => overlapsSubtreeInternal(anchor, canonical))) {
    return { ok: false, code: 'system_dir_overlap_denied', reason: 'Workspace overlaps a sensitive system or credential directory.' };
  }
  if (anchors.extraAnchors.some((anchor) => overlapsSubtreeInternal(anchor, canonical))) {
    return { ok: false, code: 'forbidden_root_overlap_denied', reason: 'Workspace overlaps a forbidden root directory.' };
  }
  return { ok: true };
}
