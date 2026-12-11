/**
 * Workspace path validation and safe desktop open-path resolution for `ProjectService`.
 */
import fs from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { samePath, withinPath } from 'dsh-shared/path-guard';
import { httpError, text } from './schema.js';
import { isDirectory } from './store.js';

/** @param {string} p */
function stripSafeLocalExtendedPrefix(p) {
  return p.replace(/^\\\\\?\\([A-Za-z]:\\)/u, '$1');
}

/** @param {string} candidate */
function realpathNative(candidate) {
  return stripSafeLocalExtendedPrefix(fs.realpathSync.native(resolve(candidate)));
}

/** @param {string} candidate */
function tryRealpathNative(candidate) {
  if (!candidate) return '';
  try {
    return realpathNative(candidate);
  } catch {
    return '';
  }
}

/** @param {string} raw */
function hasUnsafeWorkspaceSyntax(raw) {
  if (/[\0\r\n]/u.test(raw)) return true;
  if (/^(?:\\\\|\/\/)/u.test(raw)) return true;
  if (process.platform === 'win32') {
    const afterDrive = raw.replace(/^[A-Za-z]:/u, '');
    if (afterDrive.includes(':')) return true;
    const segments = afterDrive.split(/[\\/]+/).filter(Boolean);
    if (segments.some((/** @type {string} */ segment) => segment !== '.' && segment !== '..' && /[. ]$/.test(segment))) {
      return true;
    }
  }
  return false;
}

/** @param {string} dshHome */
function collectWorkspaceAnchors(dshHome) {
  const home = homedir();
  const canonicalHome = tryRealpathNative(home);
  const canonicalTmp = tryRealpathNative(tmpdir());
  const canonicalDshHome = tryRealpathNative(dshHome);
  const canonicalDshParent = canonicalDshHome ? tryRealpathNative(dirname(canonicalDshHome)) : '';

  const subtreeCandidates = [];
  if (home) {
    subtreeCandidates.push(
      join(home, '.ssh'),
      join(home, '.gnupg'),
      join(home, '.aws'),
      join(home, '.kube'),
      join(home, '.docker'),
      join(home, '.config'),
    );
    if (process.platform === 'darwin') {
      subtreeCandidates.push(join(home, 'Library'), join(home, 'Library', 'Application Support'));
    }
  }
  for (const key of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME']) {
    if (typeof process.env[key] === 'string' && process.env[key].trim()) {
      subtreeCandidates.push(process.env[key]);
    }
  }
  if (process.platform === 'win32') {
    for (const key of ['APPDATA', 'WINDIR', 'SystemRoot', 'ProgramFiles', 'ProgramFiles(X86)', 'ProgramData']) {
      if (typeof process.env[key] === 'string' && process.env[key].trim()) {
        subtreeCandidates.push(process.env[key]);
      }
    }
  } else if (process.platform === 'darwin') {
    subtreeCandidates.push('/System', '/Library', '/etc', '/private/etc', '/usr', '/bin', '/sbin');
  } else {
    subtreeCandidates.push('/etc', '/usr', '/bin', '/sbin', '/boot', '/proc', '/sys', '/dev', '/root');
  }

  const subtreeAnchors = [];
  for (const candidate of subtreeCandidates) {
    const resolved = tryRealpathNative(candidate);
    if (resolved) subtreeAnchors.push(resolved);
  }
  const canonicalLocalAppData = process.platform === 'win32'
    ? tryRealpathNative(process.env.LOCALAPPDATA || '')
    : '';

  return {
    canonicalHome,
    canonicalTmp,
    canonicalDshHome,
    canonicalDshParent,
    canonicalLocalAppData,
    subtreeAnchors,
  };
}

/** @param {string} anchor @param {string} canonical */
function overlapsSubtree(anchor, canonical) {
  return withinPath(anchor, canonical) || withinPath(canonical, anchor);
}

/** @param {string} canonical @param {string} dshHome */
function assertWorkspaceNotHighRisk(canonical, dshHome) {
  const anchors = collectWorkspaceAnchors(dshHome);
  const isStrictlyInsideTmp = Boolean(
    anchors.canonicalTmp
    && withinPath(anchors.canonicalTmp, canonical)
    && !samePath(anchors.canonicalTmp, canonical),
  );
  if (anchors.canonicalTmp && samePath(anchors.canonicalTmp, canonical)) {
    throw httpError(400, '系统临时根目录不能直接作为项目工作目录，请选择其中的具体子目录。', { code: 'invalid_workspace' });
  }
  if (anchors.canonicalHome && withinPath(canonical, anchors.canonicalHome)) {
    throw httpError(400, '用户主目录不能作为项目工作目录，请选择其中的具体项目文件夹。', { code: 'invalid_workspace' });
  }
  if (anchors.canonicalDshHome && overlapsSubtree(anchors.canonicalDshHome, canonical)) {
    throw httpError(400, 'Wisle 数据目录不能作为项目工作目录，请选择你的项目文件夹。', { code: 'invalid_workspace' });
  }
  if (anchors.canonicalDshParent && withinPath(canonical, anchors.canonicalDshParent)) {
    throw httpError(400, 'Wisle 数据目录的父目录不能作为项目工作目录，请选择具体的项目文件夹。', { code: 'invalid_workspace' });
  }
  if (anchors.canonicalLocalAppData && !isStrictlyInsideTmp && overlapsSubtree(anchors.canonicalLocalAppData, canonical)) {
    throw httpError(400, '系统配置目录不能作为项目工作目录，请选择具体的项目文件夹。', { code: 'invalid_workspace' });
  }
  if (anchors.subtreeAnchors.some((anchor) => overlapsSubtree(anchor, canonical))) {
    throw httpError(400, '系统或敏感配置目录不能作为项目工作目录，请选择具体的项目文件夹。', { code: 'invalid_workspace' });
  }
}

/** @param {any} rawWorkspace @param {string} [dshHome] */
export async function validateWorkspacePath(rawWorkspace, dshHome = '') {
  const trimmed = text(rawWorkspace, 1024).trim();
  if (!trimmed) return '';
  if (hasUnsafeWorkspaceSyntax(trimmed)) {
    throw httpError(
      400,
      '不支持网络共享路径、设备路径或含保留/异常字符的目录路径，请选择本机普通文件夹。',
      { code: 'invalid_workspace' },
    );
  }
  if (!isAbsolute(trimmed)) {
    throw httpError(400, '工作目录必须是本机绝对路径。', { code: 'invalid_workspace' });
  }
  let canonical;
  try {
    canonical = realpathNative(trimmed);
    const info = fs.statSync(canonical);
    if (!info.isDirectory()) {
      throw httpError(400, '所选工作路径不是文件夹。', { code: 'invalid_workspace' });
    }
  } catch (error) {
    if (/** @type {any} */ (error)?.status) throw error;
    throw httpError(400, `找不到工作目录：${trimmed}`, { code: 'invalid_workspace' });
  }
  if (hasUnsafeWorkspaceSyntax(canonical)) {
    throw httpError(
      400,
      '工作目录解析后指向网络共享路径、设备路径或非法路径，请选择本机普通文件夹。',
      { code: 'invalid_workspace' },
    );
  }
  if (parse(canonical).root === canonical) {
    throw httpError(400, '磁盘根目录不能作为项目工作目录，请选择具体的项目文件夹。', { code: 'invalid_workspace' });
  }
  assertWorkspaceNotHighRisk(canonical, dshHome);
  return canonical;
}

/** @param {any} store @param {any} memory @param {any} project */
export async function collectAllowedOpenRoots(store, memory, project) {
  const candidates = [
    project.workspace,
    memory.memoryDir(project.id),
    join(store.projectDir(project.id), 'docs'),
    ...(project.tasks || []).map((/** @type {any} */ task) => task.worktreePath),
  ].filter(Boolean);
  const roots = [];
  for (const dir of candidates) {
    if (await isDirectory(dir)) {
      const real = tryRealpathNative(dir);
      if (real) roots.push(real);
    }
  }
  return roots;
}

/** @param {any} project @param {string} actualTarget */
export async function findMatchingWorktreeTask(project, actualTarget) {
  for (const task of project.tasks || []) {
    if (!task?.worktreePath) continue;
    const wtReal = tryRealpathNative(task.worktreePath);
    if (wtReal && withinPath(wtReal, actualTarget)) {
      return { id: task.id, path: wtReal };
    }
  }
  return null;
}

/** @param {any} project @param {any} requestedPath */
export async function resolveOpenPathCandidate(project, requestedPath) {
  const rawTarget = typeof requestedPath === 'string' && requestedPath.trim()
    ? requestedPath.trim()
    : project.workspace;
  if (!rawTarget) throw httpError(400, 'path_required');
  const candidate = isAbsolute(rawTarget)
    ? resolve(rawTarget)
    : project.workspace
      ? resolve(project.workspace, rawTarget)
      : '';
  if (!candidate) throw httpError(400, 'invalid_path');
  const resolved = tryRealpathNative(candidate);
  if (!resolved) throw httpError(404, 'path_not_found');
  if (hasUnsafeWorkspaceSyntax(resolved)) throw httpError(403, 'invalid_path');
  return resolved;
}
