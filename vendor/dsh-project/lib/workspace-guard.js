/**
 * Workspace path validation and safe desktop open-path resolution for `ProjectService`.
 */
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { withinPath } from 'dsh-shared/path-guard';
import { httpError, text } from './schema.js';
import { isDirectory } from './store.js';

/** @param {string} raw */
function hasUnsafeWorkspaceSyntax(raw) {
  if (/[\0\r\n]/.test(raw)) return true;
  if (/^(?:\\\\|\/\/)/.test(raw)) return true;
  if (process.platform === 'win32') {
    const afterDrive = raw.replace(/^[A-Za-z]:/, '');
    if (afterDrive.includes(':')) return true;
    const segments = afterDrive.split(/[\\/]+/).filter(Boolean);
    if (segments.some((/** @type {string} */ segment) => segment !== '.' && segment !== '..' && /[. ]$/.test(segment))) {
      return true;
    }
  }
  return false;
}

/** @param {string} dshHome */
async function highRiskAnchors(dshHome) {
  const candidates = [];
  const home = homedir();
  if (home) {
    candidates.push(home);
    if (process.platform === 'darwin') {
      candidates.push(join(home, 'Library'), join(home, 'Library', 'Application Support'));
    }
    candidates.push(join(home, '.config'), join(home, '.ssh'));
  }
  for (const key of ['APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']) {
    const value = process.env[key];
    if (typeof value === 'string' && value.trim()) candidates.push(value);
  }
  if (dshHome) {
    candidates.push(dshHome, dirname(resolve(dshHome)));
  }
  const anchors = [];
  for (const candidate of candidates) {
    try {
      anchors.push(await realpath(resolve(candidate)));
    } catch {
      // Missing anchor cannot be exposed.
    }
  }
  return { home, dshHome, anchors };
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
    canonical = await realpath(resolve(trimmed));
    const info = await stat(canonical);
    if (!info.isDirectory()) {
      throw httpError(400, '所选工作路径不是文件夹。', { code: 'invalid_workspace' });
    }
  } catch (error) {
    if (/** @type {any} */ (error)?.status) throw error;
    throw httpError(400, `找不到工作目录：${trimmed}`, { code: 'invalid_workspace' });
  }
  if (parse(canonical).root === canonical) {
    throw httpError(400, '磁盘根目录不能作为项目工作目录，请选择具体的项目文件夹。', { code: 'invalid_workspace' });
  }
  const { home, anchors } = await highRiskAnchors(dshHome);
  const canonicalHome = home ? await realpath(resolve(home)).catch(() => '') : '';
  if (canonicalHome && withinPath(canonical, canonicalHome)) {
    throw httpError(400, '用户主目录不能作为项目工作目录，请选择其中的具体项目文件夹。', { code: 'invalid_workspace' });
  }
  const canonicalDshHome = dshHome ? await realpath(resolve(dshHome)).catch(() => '') : '';
  if (canonicalDshHome && (withinPath(canonicalDshHome, canonical) || withinPath(canonical, canonicalDshHome))) {
    throw httpError(400, 'Wisle 数据目录不能作为项目工作目录，请选择你的项目文件夹。', { code: 'invalid_workspace' });
  }
  if (anchors.some((anchor) => anchor !== canonicalHome && anchor !== canonicalDshHome && withinPath(canonical, anchor))) {
    throw httpError(400, '系统配置目录不能作为项目工作目录，请选择具体的项目文件夹。', { code: 'invalid_workspace' });
  }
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
    if (await isDirectory(dir)) roots.push(await realpath(dir));
  }
  return roots;
}

/** @param {any} project @param {string} actualTarget */
export async function findMatchingWorktreeTask(project, actualTarget) {
  for (const task of project.tasks || []) {
    if (!task?.worktreePath) continue;
    try {
      const wtReal = await realpath(task.worktreePath);
      if (withinPath(wtReal, actualTarget)) {
        return { id: task.id, path: wtReal };
      }
    } catch {
      // Ignore stale worktree path.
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
  try {
    return await realpath(candidate);
  } catch {
    throw httpError(404, 'path_not_found');
  }
}
