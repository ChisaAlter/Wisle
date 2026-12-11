/**
 * Capture the pre-existing dirty/untracked file baseline for non-worktree
 * worker runs so settlement attributes only newly changed paths.
 */
import { realpath } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';

/**
 * @param {any} workspace
 * @param {{
 *   isDirectory: (dir: string) => Promise<boolean>,
 *   gitRepositoryRoot: (dir: string) => Promise<string | null>,
 *   runGit: (cwd: string, args: string[], opts?: any) => Promise<{ ok: boolean, stdout: string }>,
 * }} deps
 * @returns {Promise<Set<string> | null>}
 */
export async function captureWorkspaceBaselineWith(workspace, { isDirectory, gitRepositoryRoot, runGit }) {
  const trimmed = typeof workspace === 'string' ? workspace.trim() : '';
  if (!trimmed || !(await isDirectory(trimmed))) return null;
  const repoRoot = await gitRepositoryRoot(trimmed).catch(() => null);
  if (!repoRoot) return null;
  const [realRepoRoot, realWorkspace] = await Promise.all([
    realpath(repoRoot).catch(() => resolve(repoRoot)),
    realpath(trimmed).catch(() => resolve(trimmed)),
  ]);
  const rel = relative(realRepoRoot, realWorkspace).split(sep).join('/');
  const pathspec = rel && rel !== '.' && !rel.startsWith('..') ? rel : '';
  const args = ['-c', 'core.quotepath=off', 'status', '--porcelain', '-uall', '-z'];
  if (pathspec) args.push('--', pathspec);
  const statusRes = await runGit(repoRoot, args, { allowFailure: true, trim: false });
  if (!statusRes.ok) return null;

  const prefix = pathspec ? `${pathspec.replace(/\/+$/, '')}/` : '';
  /** @param {any} rawPath */
  const toWorkspaceRel = (rawPath) => {
    let norm = String(rawPath || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!norm) return '';
    if (prefix) {
      if (norm === pathspec) return '';
      if (norm.startsWith(prefix)) norm = norm.slice(prefix.length);
    }
    return norm;
  };

  /** @type {Set<string>} */
  const baseline = new Set();
  const tokens = statusRes.stdout.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const firstPath = toWorkspaceRel(entry.slice(3));
    if (firstPath) baseline.add(firstPath);
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      const secondPath = toWorkspaceRel(tokens[i + 1]);
      if (secondPath) baseline.add(secondPath);
      i += 1;
    }
  }
  return baseline;
}
