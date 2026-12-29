/** Pure workspace-boundary validation for Whale UI `open-file` link targets. */
import { relativePathUnder, resolveWorkspacePath } from '@deepseek-ai/dsh-util-workspace-path'

/** Maximum accepted raw path length from a model-generated Whale UI link. */
export const MAX_WHALE_UI_FILE_PATH_LENGTH = 4096

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u

/** Validated workspace file target ready for `workspaces.openPath`. */
export type WhaleUiFilePathResult =
  | { readonly ok: true; readonly path: string; readonly workingDirectory: string }
  | { readonly ok: false; readonly error: string }

/**
 * Validate and resolve a model-authored Whale UI file link against the session's
 * live working directory. Rejects paths outside the workspace, traversal segments,
 * `.git` segments inside the workspace, control characters, oversized paths, and
 * the workspace directory itself.
 * @param workingDirectory - live session working directory.
 * @param rawPath - raw path string received from the Whale UI viewer.
 * @returns resolved host path and validated working directory, or a rejection error.
 */
export function resolveWhaleUiFilePath(
  workingDirectory: string | undefined,
  rawPath: string,
): WhaleUiFilePathResult {
  if (typeof workingDirectory !== 'string' || workingDirectory.trim() === '') {
    return { ok: false, error: 'Workspace directory is unavailable for this conversation.' }
  }
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    return { ok: false, error: 'File path must not be empty.' }
  }
  if (rawPath.length > MAX_WHALE_UI_FILE_PATH_LENGTH) {
    return { ok: false, error: 'File path exceeds the maximum allowed length.' }
  }
  if (CONTROL_CHARS.test(rawPath)) {
    return { ok: false, error: 'File path contains unsupported control characters.' }
  }
  const rawSegments = rawPath.split(/[/\\]/u)
  if (rawSegments.includes('..')) {
    return { ok: false, error: 'File path must not contain parent directory traversal.' }
  }

  const resolved = resolveWorkspacePath(workingDirectory, rawPath)
  const normalizedResolved = resolved.replace(/\\/gu, '/')
  const relative = relativePathUnder(workingDirectory, normalizedResolved)
  if (relative === undefined) {
    return { ok: false, error: 'File path must stay within the current workspace directory.' }
  }

  const relativeSegments = relative.split('/').filter(segment => segment !== '' && segment !== '.')
  if (relativeSegments.length === 0) {
    return { ok: false, error: 'File path must point to a file inside the workspace directory.' }
  }
  if (relativeSegments.some(segment => segment.toLowerCase() === '.git')) {
    return { ok: false, error: 'Files inside .git directories cannot be opened from cards.' }
  }

  return { ok: true, path: resolved, workingDirectory }
}
