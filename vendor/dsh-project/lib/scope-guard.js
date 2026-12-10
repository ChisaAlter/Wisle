/**
 * Runtime enforcement of Whale Assistant handoff scope ceilings (`scopeCeiling` / `writePaths`)
 * on project worker subagents via `ctx.tools.guard(...)`.
 */
import { isAbsolute, relative, resolve } from 'node:path';
import { SCOPE_CEILINGS } from './schema.js';

const DOC_EXT_RE = /\.(md|mdx|txt|rst|adoc)$/i;
const PATCH_PATH_RE = /^\*\*\*\s+(?:Add File|Update File|Delete File|Move to):\s*(.+)$/i;

/** @type {Readonly<Record<string, number>>} */
export const SCOPE_RANK = Object.freeze({
  readonly: 0,
  research: 1,
  docs: 2,
  development: 3,
});

const SHELL_TOOLS = new Set(['bash', 'pwsh', 'run_code', 'shell', 'exec', 'terminal', 'run_command']);
const WRITE_TOOLS = new Set([
  'write',
  'write_file',
  'fs_write',
  'create_file',
  'edit',
  'edit_file',
  'fs_edit',
  'multi_edit',
  'replace_file',
  'apply_patch',
  'str_replace_editor',
  'str_replace_based_edit_tool',
  'delete',
  'delete_file',
  'remove_file',
  'rm',
  'unlink',
]);

/** @param {string} toolName */
function isShellTool(toolName) {
  const normalized = String(toolName || '').trim().toLowerCase();
  if (SHELL_TOOLS.has(normalized)) return true;
  return normalized.startsWith('terminal_')
    || normalized.startsWith('job_')
    || normalized.endsWith('_bash')
    || normalized.endsWith('_pwsh')
    || normalized.endsWith('_shell');
}

/** @param {string} toolName */
function isWriteTool(toolName) {
  return WRITE_TOOLS.has(String(toolName || '').trim().toLowerCase());
}

/** @param {any} rawPath @param {string} baseDir */
function normalizePosixRelative(rawPath, baseDir) {
  const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!trimmed) return null;
  let rel;
  if (isAbsolute(trimmed)) {
    if (!baseDir) return null;
    rel = relative(resolve(baseDir), resolve(trimmed));
  } else {
    rel = trimmed;
  }
  const posix = rel.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!posix || posix === '.' || posix === '..') return null;
  if (isAbsolute(posix) || /^[A-Za-z]:/.test(posix)) return null;
  const parts = posix.split('/');
  if (parts.some((part) => !part || part === '..' || part.toLowerCase() === '.git')) return null;
  return posix;
}

/** @param {any} entry */
function normalizeRulePath(entry) {
  return String(entry || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

/** @param {string} relPosix @param {string[]} writePaths */
function matchesWritePaths(relPosix, writePaths) {
  if (!Array.isArray(writePaths) || writePaths.length === 0) return true;
  const target = process.platform === 'win32' ? relPosix.toLowerCase() : relPosix;
  return writePaths.some((raw) => {
    const rule = normalizeRulePath(raw);
    if (!rule) return false;
    const normRule = process.platform === 'win32' ? rule.toLowerCase() : rule;
    return target === normRule || target.startsWith(`${normRule}/`);
  });
}

/** @param {Record<string, any>} obj */
function singleTargetPath(obj) {
  const candidate = obj.file_path ?? obj.path ?? obj.target_path ?? obj.filePath;
  return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : null;
}

/** @param {string} input */
function extractPatchTargets(input) {
  if (!input.trim()) return null;
  const targets = [];
  for (const line of input.split(/\r?\n/)) {
    const match = PATCH_PATH_RE.exec(line.trim());
    if (match && match[1]?.trim()) targets.push(match[1].trim());
  }
  return targets.length > 0 ? targets : null;
}

/** @param {unknown[]} edits */
function extractEditArrayTargets(edits) {
  const targets = [];
  for (const entry of edits) {
    const candidate = entry && typeof entry === 'object' ? singleTargetPath(entry) : null;
    if (!candidate) return null;
    targets.push(candidate);
  }
  return targets.length > 0 ? targets : null;
}

/** @param {string} toolName @param {any} args */
function extractWriteTargets(toolName, args) {
  if (!args || typeof args !== 'object') return null;
  if (String(toolName || '').trim().toLowerCase() === 'apply_patch') {
    return typeof args.input === 'string' ? extractPatchTargets(args.input) : null;
  }
  const single = singleTargetPath(args);
  if (single) return [single];
  return Array.isArray(args.edits) ? extractEditArrayTargets(args.edits) : null;
}

/** @param {any} agent */
function extractSessionId(agent) {
  const sid = agent?.session?.id ?? agent?.id;
  return typeof sid === 'string' && sid.trim() ? sid.trim() : '';
}

/** @param {any} project @param {string} targetId @param {string} projectId */
function findPersistedGrant(project, targetId, projectId) {
  const grants = Array.isArray(project?.handoffGrants) ? project.handoffGrants : [];
  const grant = grants.find((/** @type {any} */ candidate) => candidate?.handoffId === targetId);
  if (!grant || grant.projectId !== projectId || !grant.scopeCeiling) return null;
  return grant;
}

/**
 * Resolve the persisted, immutable handoff grant currently active for `projectId`
 * directly from durable `project.json` state (never from volatile memory Maps or
 * by scraping the last user message).
 * @param {any} service
 * @param {string} projectId
 * @param {any} exec
 */
export function resolveActiveHandoffScope(service, projectId, exec) {
  const project = service?.store?.getCachedProject?.(projectId);
  if (!project) return null;

  const explicitId = typeof exec?.handoffId === 'string' ? exec.handoffId.trim() : '';
  const activeId = typeof project.activeHandoffId === 'string' ? project.activeHandoffId.trim() : '';
  const targetId = explicitId || activeId;
  if (!targetId) return null;

  const grant = findPersistedGrant(project, targetId, projectId);
  if (!grant) return null;

  const sid = extractSessionId(exec?.agent);
  if (!explicitId && sid && grant.coordinatorSessionId && sid !== grant.coordinatorSessionId) {
    return null;
  }

  return {
    handoffId: grant.handoffId,
    scopeCeiling: grant.scopeCeiling,
    writePaths: Array.isArray(grant.writePaths) ? [...grant.writePaths] : [],
    writeDenied: grant.writeDenied === true,
  };
}

/**
 * Compute path-level intersection of requested relative paths against a parent
 * allowlist (`a ∩ b`). Preserves whichever side is more specific (child under
 * parent or parent under child). An empty result means no overlap -> write-denied.
 * @param {string[]} requestedPaths
 * @param {string[]} parentPaths
 * @returns {string[]}
 */
export function intersectWritePaths(requestedPaths, parentPaths) {
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  for (const reqRaw of requestedPaths) {
    const req = normalizeRulePath(reqRaw);
    if (!req) continue;
    for (const parRaw of parentPaths) {
      const par = normalizeRulePath(parRaw);
      if (!par) continue;
      let match = '';
      if (matchesWritePaths(req, [par])) match = req;
      else if (matchesWritePaths(par, [req])) match = par;
      if (!match) continue;
      const dedupeKey = process.platform === 'win32' ? match.toLowerCase() : match;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      out.push(match);
    }
  }
  return out;
}

/**
 * Merge explicitly requested task scope fields with any active handoff ceiling.
 * A task created during a handoff turn can narrow the ceiling, never widen it.
 * Empty `writePaths` intersection yields an explicit `writeDenied: true` marker
 * rather than falling back to parent `writePaths` or unrestricted `[]`.
 * @param {any} requestedScope
 * @param {any} requestedWritePaths
 * @param {{ handoffId?: string, scopeCeiling: string, writePaths: string[], writeDenied?: boolean } | null | undefined} activeHandoff
 */
export function clampTaskScope(requestedScope, requestedWritePaths, activeHandoff) {
  const validRequested = typeof requestedScope === 'string' && SCOPE_CEILINGS.includes(requestedScope.trim())
    ? requestedScope.trim()
    : '';
  const cleanedRequestedPaths = Array.isArray(requestedWritePaths)
    ? requestedWritePaths.map((p) => normalizeRulePath(p)).filter(Boolean)
    : [];

  if (!activeHandoff) {
    return {
      ...(validRequested ? { scopeCeiling: validRequested } : {}),
      ...(cleanedRequestedPaths.length > 0 ? { writePaths: cleanedRequestedPaths } : {}),
    };
  }

  const handoffTag = activeHandoff.handoffId ? { handoffId: activeHandoff.handoffId } : {};
  const ceiling = validRequested && SCOPE_RANK[validRequested] <= SCOPE_RANK[activeHandoff.scopeCeiling]
    ? validRequested
    : activeHandoff.scopeCeiling;

  if (ceiling === 'readonly' || ceiling === 'research') {
    return { scopeCeiling: ceiling, ...handoffTag };
  }
  if (activeHandoff.writeDenied === true) {
    return { scopeCeiling: ceiling, writeDenied: true, ...handoffTag };
  }

  const parentPaths = Array.isArray(activeHandoff.writePaths) ? activeHandoff.writePaths : [];
  if (parentPaths.length > 0) {
    if (cleanedRequestedPaths.length === 0) {
      return { scopeCeiling: ceiling, writePaths: [...parentPaths], ...handoffTag };
    }
    const intersected = intersectWritePaths(cleanedRequestedPaths, parentPaths);
    if (intersected.length === 0) {
      return { scopeCeiling: ceiling, writeDenied: true, ...handoffTag };
    }
    return { scopeCeiling: ceiling, writePaths: intersected, ...handoffTag };
  }

  return {
    scopeCeiling: ceiling,
    ...(cleanedRequestedPaths.length > 0 ? { writePaths: cleanedRequestedPaths } : {}),
    ...handoffTag,
  };
}

/** @param {any} task @param {string} toolName */
function guardWriteDenied(task, toolName) {
  if (isWriteTool(toolName) || isShellTool(toolName)) {
    return `Task ${task.id} has writeDenied=true (empty writePaths intersection): tool "${toolName}" is not permitted.`;
  }
  return undefined;
}

/** @param {any} task @param {string} ceiling @param {string} toolName @param {any} args */
function guardRestrictedCeiling(task, ceiling, toolName, args) {
  if (ceiling === 'readonly' && toolName === 'projects_memory') {
    const action = typeof args?.action === 'string' ? args.action.trim().toLowerCase() : 'read';
    if (action === 'write' || action === 'append' || action === 'delete') {
      return `Task ${task.id} has scopeCeiling="readonly": mutating shared memory (${action}) is not permitted.`;
    }
  }
  if (isWriteTool(toolName) || isShellTool(toolName)) {
    return `Task ${task.id} has scopeCeiling="${ceiling}": tool "${toolName}" is not permitted.`;
  }
  return undefined;
}

/** @param {any} task @param {string} toolName @param {any} args @param {string} baseDir @param {string[]} allowedPaths */
function guardDocsCeiling(task, toolName, args, baseDir, allowedPaths) {
  if (isShellTool(toolName)) {
    return `Task ${task.id} has scopeCeiling="docs": shell/terminal tool "${toolName}" is not permitted.`;
  }
  if (!isWriteTool(toolName)) return undefined;
  const targets = extractWriteTargets(toolName, args);
  if (!targets) {
    return `Task ${task.id} has scopeCeiling="docs": cannot verify target file paths for "${toolName}".`;
  }
  for (const target of targets) {
    const rel = normalizePosixRelative(target, baseDir);
    if (!rel || !DOC_EXT_RE.test(rel)) {
      return `Task ${task.id} has scopeCeiling="docs": writing "${target}" is not permitted (only .md/.mdx/.txt/.rst/.adoc inside workspace).`;
    }
    if (!matchesWritePaths(rel, allowedPaths)) {
      return `Task ${task.id} has scopeCeiling="docs": "${target}" is outside allowed writePaths (${allowedPaths.join(', ')}).`;
    }
  }
  return undefined;
}

/** @param {any} task @param {string} toolName @param {any} args @param {string} baseDir @param {string[]} allowedPaths */
function guardDevelopmentWritePaths(task, toolName, args, baseDir, allowedPaths) {
  if (allowedPaths.length === 0) return undefined;
  // When writePaths explicitly narrows writable paths under development, shell/terminal
  // tools cannot be path-confined safely and must be blocked (fail-closed).
  if (isShellTool(toolName)) {
    return `Task ${task.id} restricts writePaths (${allowedPaths.join(', ')}): shell/terminal tool "${toolName}" is not permitted.`;
  }
  if (!isWriteTool(toolName)) return undefined;
  const targets = extractWriteTargets(toolName, args);
  if (!targets) {
    return `Task ${task.id} restricts writePaths: cannot verify target file paths for "${toolName}".`;
  }
  for (const target of targets) {
    const rel = normalizePosixRelative(target, baseDir);
    if (!rel || !matchesWritePaths(rel, allowedPaths)) {
      return `Task ${task.id} restricts writePaths (${allowedPaths.join(', ')}): writing "${target}" is not permitted.`;
    }
  }
  return undefined;
}

/** @param {any} worker @param {any} exec */
function evaluateWorkerToolCall(worker, exec) {
  const { project, task } = worker;
  const ceiling = task.scopeCeiling;
  const toolName = String(exec?.name || '');
  const args = exec?.arguments;

  if (ceiling === 'readonly' || ceiling === 'research') {
    return guardRestrictedCeiling(task, ceiling, toolName, args);
  }
  if (task.writeDenied === true) {
    return guardWriteDenied(task, toolName);
  }
  const baseDir = task.worktreePath || project.workspace || exec?.agent?.session?.header?.cwd || '';
  const allowedPaths = Array.isArray(task.writePaths) ? task.writePaths : [];
  if (ceiling === 'docs') {
    return guardDocsCeiling(task, toolName, args, baseDir, allowedPaths);
  }
  if (ceiling === 'development') {
    return guardDevelopmentWritePaths(task, toolName, args, baseDir, allowedPaths);
  }
  return undefined;
}

/**
 * Creates a `ctx.tools.guard` callback that enforces task `scopeCeiling`,
 * `writeDenied`, and `writePaths` on every tool call executed by a project worker subagent.
 * @param {any} service
 */
export function createWorkerScopeGuard(service) {
  /** @param {any} exec */
  return function workerScopeGuard(exec) {
    const sid = extractSessionId(exec?.agent);
    if (!sid) return undefined;
    const worker = service.store.getWorkerInfo(sid);
    if (!worker?.task?.scopeCeiling && worker?.task?.writeDenied !== true) return undefined;
    return evaluateWorkerToolCall(worker, exec);
  };
}
