/**
 * Runtime enforcement of Whale Assistant handoff scope ceilings (`scopeCeiling` / `writePaths`)
 * on project worker subagents via `ctx.tools.guard(...)`.
 *
 * Security invariants:
 * - Default-deny allowlist model for restricted scopes (`readonly`, `research`, `writeDenied`,
 *   `docs`, and `development` with `writePaths`).
 * - `readonly` / `writeDenied` only allow local read-only tools + read-only `projects_memory`.
 * - `research` adds `web_search` and `web_fetch` on top of local read-only tools.
 * - All write target paths are resolved via `canonicalExistingPath` (rejecting dangling symlinks,
 *   out-of-workspace symlink escapes, in-workspace symlinks to disallowed paths, and Windows NTFS ADS).
 */
import { isAbsolute, relative, resolve } from 'node:path';
import { canonicalExistingPath, withinPath } from 'dsh-shared/path-guard';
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

export const LOCAL_READ_ONLY_TOOLS = Object.freeze(new Set([
  'read', 'read_file', 'read_image', 'view_file', 'fs_read', 'cat',
  'glob', 'grep', 'find', 'find_files', 'list_dir', 'ls', 'fs_list',
  'fs_search', 'search_files', 'ripgrep', 'lsp',
  'projects_get', 'projects_list',
  'skill', 'ask_user_question', 'present',
  'list_agents', 'list_subagent_models', 'list_workspace', 'list_session',
  'session_search', 'session_event_search', 'session_trace', 'session_event_trace', 'session_event_read',
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource', 'search_tools',
  'bot_memory_search', 'whale_list_projects', 'whale_inspect_project', 'whale_memory_search', 'whale_memory_read',
]));

export const RESEARCH_NETWORK_READ_TOOLS = Object.freeze(new Set([
  'web_search', 'web_fetch',
]));

const READ_ONLY_MEMORY_ACTIONS = Object.freeze(new Set(['read', 'index', 'search']));
const READ_ONLY_ARTIFACT_ACTIONS = Object.freeze(new Set(['list']));

const PATH_CHECKED_WRITE_TOOLS = Object.freeze(new Set([
  'write', 'write_file', 'fs_write', 'create_file',
  'edit', 'edit_file', 'fs_edit', 'multi_edit', 'replace_file',
  'apply_patch', 'str_replace_editor', 'str_replace_based_edit_tool',
  'delete', 'delete_file', 'remove_file', 'rm', 'unlink',
  'rename', 'rename_file', 'move_file', 'mv',
]));

const TARGET_PATH_KEYS = Object.freeze([
  'file_path', 'path', 'target_path', 'filePath',
  'destination', 'dest', 'new_path', 'newPath', 'to',
]);

/** @param {string} toolName */
function normalizeToolName(toolName) {
  return String(toolName || '').trim().toLowerCase();
}

/** @param {string} p */
function stripSafeLocalExtendedPrefix(p) {
  return p.replace(/^\\\\\?\\([A-Za-z]:\\)/u, '$1');
}

/** @param {string} raw */
function hasUnsafeTargetSyntax(raw) {
  if (!raw || /[\0\r\n]/u.test(raw)) return true;
  if (/^(?:\\\\|\/\/)/u.test(raw)) return true;
  const afterDrive = /^[A-Za-z]:/u.test(raw) ? raw.slice(2) : raw;
  if (afterDrive.includes(':')) return true;
  const segments = afterDrive.split(/[\\/]+/).filter(Boolean);
  if (segments.some((seg) => seg === '..' || seg.toLowerCase() === '.git')) return true;
  if (segments.some((seg) => seg !== '.' && /[. ]$/.test(seg))) return true;
  return false;
}

/** @param {any} entry */
function normalizeRulePath(entry) {
  const raw = String(entry || '').trim();
  if (!raw || /[\0\r\n]/u.test(raw) || raw.includes(':') || /^(?:\\\\|\/\/)/u.test(raw)) return '';
  if (isAbsolute(raw)) return '';
  const posix = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!posix || posix === '.' || posix === '..') return '';
  const parts = posix.split('/');
  if (parts.some((part) => !part || part === '..' || part.toLowerCase() === '.git' || (part !== '.' && /[. ]$/.test(part)))) {
    return '';
  }
  return posix;
}

/**
 * Resolve `rawPath` relative to `baseDir` using `canonicalExistingPath` (native realpath +
 * dangling-symlink rejection) and verify workspace containment and syntax invariants.
 * @param {any} rawPath
 * @param {string} baseDir
 * @returns {string | null}
 */
function resolveSafeWorkspaceRelative(rawPath, baseDir) {
  const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!trimmed || hasUnsafeTargetSyntax(trimmed) || !baseDir) return null;
  let realBase;
  let realTarget;
  try {
    realBase = stripSafeLocalExtendedPrefix(canonicalExistingPath(baseDir));
    const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(realBase, trimmed);
    realTarget = stripSafeLocalExtendedPrefix(canonicalExistingPath(candidate));
  } catch {
    return null;
  }
  if (hasUnsafeTargetSyntax(realBase) || hasUnsafeTargetSyntax(realTarget)) return null;
  if (!withinPath(realBase, realTarget)) return null;
  const rel = relative(realBase, realTarget);
  const posix = rel.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!posix || posix === '.' || posix === '..' || isAbsolute(posix) || /^[A-Za-z]:/.test(posix) || posix.includes(':')) {
    return null;
  }
  const parts = posix.split('/');
  if (parts.some((part) => !part || part === '..' || part.toLowerCase() === '.git')) return null;
  return posix;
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
function collectObjectTargets(obj) {
  const found = [];
  for (const key of TARGET_PATH_KEYS) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) found.push(val.trim());
  }
  return found;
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
    const found = entry && typeof entry === 'object' ? collectObjectTargets(entry) : [];
    if (found.length === 0) return null;
    targets.push(...found);
  }
  return targets.length > 0 ? targets : null;
}

/** @param {string} toolName @param {any} args */
function extractWriteTargets(toolName, args) {
  if (!args || typeof args !== 'object') return null;
  if (normalizeToolName(toolName) === 'apply_patch') {
    return typeof args.input === 'string' ? extractPatchTargets(args.input) : null;
  }
  const direct = collectObjectTargets(args);
  if (direct.length > 0) return direct;
  return Array.isArray(args.edits) ? extractEditArrayTargets(args.edits) : null;
}

/** @param {any} agent */
function extractSessionId(agent) {
  const sid = agent?.session?.id ?? agent?.id;
  return typeof sid === 'string' && sid.trim() ? sid.trim() : '';
}

/** @param {any} grant */
function toActiveScope(grant) {
  return {
    ...(grant.handoffId ? { handoffId: grant.handoffId } : {}),
    scopeCeiling: grant.scopeCeiling,
    writePaths: Array.isArray(grant.writePaths) ? [...grant.writePaths] : [],
    writeDenied: grant.writeDenied === true,
  };
}

/** @param {any} project @param {string} targetId @param {string} projectId */
function findPersistedGrant(project, targetId, projectId) {
  const grants = Array.isArray(project?.handoffGrants) ? project.handoffGrants : [];
  const grant = grants.find((/** @type {any} */ candidate) => candidate?.handoffId === targetId);
  if (!grant || grant.projectId !== projectId || !grant.scopeCeiling) return null;
  if (grant.outbox?.status === 'failed') return null;
  return grant;
}

/** @param {any[]} events */
function findCurrentTurnUserMessage(events) {
  if (!Array.isArray(events) || events.length === 0) return null;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev?.type === 'turn/start' || ev?.type === 'turn/end') break;
    if (ev?.type === 'user/message') return ev;
  }
  return null;
}

/**
 * Compute path-level intersection of requested relative paths against a parent
 * allowlist (`a ∩ b`). Empty intersection -> write-denied.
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

/** @param {any[]} grants */
function intersectActiveGrants(grants) {
  let strictest = grants[0].scopeCeiling;
  let writeDenied = false;
  /** @type {string[] | null} */
  let accPaths = null;

  for (const grant of grants) {
    if (SCOPE_RANK[grant.scopeCeiling] < SCOPE_RANK[strictest]) {
      strictest = grant.scopeCeiling;
    }
    if (grant.writeDenied === true) writeDenied = true;
    const paths = Array.isArray(grant.writePaths) ? grant.writePaths : [];
    if (paths.length > 0) {
      if (accPaths === null) {
        accPaths = [...paths];
      } else {
        accPaths = intersectWritePaths(accPaths, paths);
        if (accPaths.length === 0) writeDenied = true;
      }
    }
  }

  if (strictest === 'readonly' || strictest === 'research') {
    return { scopeCeiling: strictest, writePaths: [], writeDenied: false };
  }
  if (writeDenied) {
    return { scopeCeiling: strictest, writePaths: [], writeDenied: true };
  }
  return { scopeCeiling: strictest, writePaths: accPaths ?? [], writeDenied: false };
}

/** @param {any} project @param {string} projectId @param {any} turnUserMsg */
function matchGrantFromTurnMessage(project, projectId, turnUserMsg) {
  const source = turnUserMsg.data?.source ?? {};
  const candidates = [source.handoffId, source.rpcId, turnUserMsg.data?.id]
    .filter((v) => typeof v === 'string' && v.trim())
    .map((v) => v.trim());
  for (const cid of candidates) {
    const matched = findPersistedGrant(project, cid, projectId);
    if (matched) return toActiveScope(matched);
  }
  return null;
}

/** @param {any} project @param {string} projectId @param {string} sid */
function listActiveColdGrants(project, projectId, sid) {
  const grants = Array.isArray(project.handoffGrants) ? project.handoffGrants : [];
  return grants.filter((/** @type {any} */ g) => {
    if (!g || g.projectId !== projectId || !g.scopeCeiling || Number(g.settledAt) > 0) return false;
    const outboxStatus = g.outbox?.status || 'pending';
    if (outboxStatus !== 'pending' && outboxStatus !== 'delivered') return false;
    return !sid || !g.coordinatorSessionId || g.coordinatorSessionId === sid;
  });
}

/**
 * Two-tier deterministic handoff scope resolution (replaces project-level `activeHandoffId`):
 * 1. Exact turn binding: `exec.handoffId` or current turn's `user/message` event ID.
 *    If current turn is clearly a normal non-handoff user message, returns `null`.
 * 2. Cold fallback (when `snapshotEvents` is absent / has no turn message):
 *    active non-failed, non-settled grants for `(projectId, coordinatorSessionId)`.
 *    0 -> `null`, 1 -> grant, >=2 -> strictest scope & writePaths intersection.
 * @param {any} service
 * @param {string} projectId
 * @param {any} exec
 */
export function resolveActiveHandoffScope(service, projectId, exec) {
  const project = service?.store?.getCachedProject?.(projectId);
  if (!project) return null;

  const explicitId = typeof exec?.handoffId === 'string' ? exec.handoffId.trim() : '';
  if (explicitId) {
    const matched = findPersistedGrant(project, explicitId, projectId);
    return matched ? toActiveScope(matched) : null;
  }

  const turnUserMsg = findCurrentTurnUserMessage(exec?.agent?.session?.snapshotEvents?.());
  if (turnUserMsg) return matchGrantFromTurnMessage(project, projectId, turnUserMsg);

  const active = listActiveColdGrants(project, projectId, extractSessionId(exec?.agent));
  if (active.length === 0) return null;
  if (active.length === 1) return toActiveScope(active[0]);
  return intersectActiveGrants(active);
}

/**
 * Merge explicitly requested task scope fields with any active handoff ceiling.
 * A task created during a handoff turn can narrow the ceiling, never widen it.
 * @param {any} requestedScope
 * @param {any} requestedWritePaths
 * @param {{ handoffId?: string, scopeCeiling: string, writePaths: string[], writeDenied?: boolean } | null | undefined} activeHandoff
 * @returns {{ scopeCeiling?: string, writeDenied?: boolean, writePaths?: string[], handoffId?: string }}
 */
export function clampTaskScope(requestedScope, requestedWritePaths, activeHandoff) {
  const validRequested = typeof requestedScope === 'string' && SCOPE_CEILINGS.includes(requestedScope.trim())
    ? requestedScope.trim()
    : '';
  const cleanedRequestedPaths = Array.isArray(requestedWritePaths)
    ? requestedWritePaths.map((p) => normalizeRulePath(p)).filter(Boolean)
    : [];

  if (!activeHandoff) {
    if (validRequested === 'readonly' || validRequested === 'research') {
      return { scopeCeiling: validRequested };
    }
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

/** @param {string} normTool @param {any} args @param {boolean} allowNetwork @param {boolean} readOnlyMemory */
function isAllowedReadOnlyTool(normTool, args, allowNetwork, readOnlyMemory) {
  if (LOCAL_READ_ONLY_TOOLS.has(normTool)) return true;
  if (allowNetwork && RESEARCH_NETWORK_READ_TOOLS.has(normTool)) return true;
  if (normTool === 'projects_memory') {
    if (!readOnlyMemory) return true;
    const action = typeof args?.action === 'string' ? args.action.trim().toLowerCase() : 'read';
    return READ_ONLY_MEMORY_ACTIONS.has(action);
  }
  if (normTool === 'projects_artifacts') {
    if (!readOnlyMemory) return true;
    const action = typeof args?.action === 'string' ? args.action.trim().toLowerCase() : 'list';
    return READ_ONLY_ARTIFACT_ACTIONS.has(action);
  }
  return false;
}

/** @param {any} task @param {string} ceiling @param {string} normTool @param {string} rawTool @param {any} args */
function guardReadOnlyOrResearch(task, ceiling, normTool, rawTool, args) {
  if (ceiling === 'readonly') {
    if (normTool === 'projects_memory') {
      const action = typeof args?.action === 'string' ? args.action.trim().toLowerCase() : 'read';
      if (!READ_ONLY_MEMORY_ACTIONS.has(action)) {
        return `Task ${task.id} has scopeCeiling="readonly": mutating shared memory (${action}) is not permitted.`;
      }
      return undefined;
    }
    if (normTool === 'projects_artifacts') {
      const action = typeof args?.action === 'string' ? args.action.trim().toLowerCase() : 'list';
      if (!READ_ONLY_ARTIFACT_ACTIONS.has(action)) {
        return `Task ${task.id} has scopeCeiling="readonly": registering task artifacts (${action}) is not permitted.`;
      }
      return undefined;
    }
    if (LOCAL_READ_ONLY_TOOLS.has(normTool)) return undefined;
    return `Task ${task.id} has scopeCeiling="readonly": tool "${rawTool}" is not permitted.`;
  }
  if (isAllowedReadOnlyTool(normTool, args, true, false)) return undefined;
  return `Task ${task.id} has scopeCeiling="research": tool "${rawTool}" is not permitted.`;
}

/** @param {any} task @param {string} ceiling @param {string} normTool @param {string} rawTool @param {any} args @param {string} baseDir @param {string[]} allowedPaths */
function guardDocsOrScopedDev(task, ceiling, normTool, rawTool, args, baseDir, allowedPaths) {
  if (isAllowedReadOnlyTool(normTool, args, true, false)) return undefined;
  if (!PATH_CHECKED_WRITE_TOOLS.has(normTool)) {
    const label = ceiling === 'docs'
      ? `scopeCeiling="docs"`
      : `restricts writePaths (${allowedPaths.join(', ')})`;
    return `Task ${task.id} ${label}: tool "${rawTool}" is not permitted.`;
  }
  const targets = extractWriteTargets(rawTool, args);
  if (!targets) {
    return `Task ${task.id} ${ceiling === 'docs' ? 'has scopeCeiling="docs"' : 'restricts writePaths'}: cannot verify target file paths for "${rawTool}".`;
  }
  for (const target of targets) {
    const rel = resolveSafeWorkspaceRelative(target, baseDir);
    if (!rel) {
      return `Task ${task.id} ${ceiling === 'docs' ? 'has scopeCeiling="docs"' : `restricts writePaths (${allowedPaths.join(', ')})`}: writing "${target}" is not permitted.`;
    }
    if (ceiling === 'docs' && !DOC_EXT_RE.test(rel)) {
      return `Task ${task.id} has scopeCeiling="docs": writing "${target}" is not permitted (only .md/.mdx/.txt/.rst/.adoc inside workspace).`;
    }
    if (!matchesWritePaths(rel, allowedPaths)) {
      return ceiling === 'docs'
        ? `Task ${task.id} has scopeCeiling="docs": "${target}" is outside allowed writePaths (${allowedPaths.join(', ')}).`
        : `Task ${task.id} restricts writePaths (${allowedPaths.join(', ')}): writing "${target}" is not permitted.`;
    }
  }
  return undefined;
}

/** @param {any} project @param {any} task */
function effectiveWorkerScope(project, task) {
  const grant = task.handoffId ? findPersistedGrant(project, task.handoffId, project.id) : null;
  if (!grant) {
    return {
      scopeCeiling: task.scopeCeiling || '',
      writeDenied: task.writeDenied === true,
      writePaths: Array.isArray(task.writePaths) ? task.writePaths : [],
    };
  }
  const clamped = clampTaskScope(task.scopeCeiling, task.writePaths, toActiveScope(grant));
  return {
    scopeCeiling: clamped.scopeCeiling || '',
    writeDenied: task.writeDenied === true || clamped.writeDenied === true,
    writePaths: Array.isArray(clamped.writePaths) ? clamped.writePaths : [],
  };
}

/** @param {any} worker @param {any} exec */
function evaluateWorkerToolCall(worker, exec) {
  const { project, task } = worker;
  const eff = effectiveWorkerScope(project, task);
  const rawTool = String(exec?.name || '');
  const normTool = normalizeToolName(rawTool);
  const args = exec?.arguments;

  if (eff.scopeCeiling === 'readonly' || eff.scopeCeiling === 'research') {
    return guardReadOnlyOrResearch(task, eff.scopeCeiling, normTool, rawTool, args);
  }
  if (eff.writeDenied) {
    if (isAllowedReadOnlyTool(normTool, args, false, true)) return undefined;
    return `Task ${task.id} has writeDenied=true (empty writePaths intersection): tool "${rawTool}" is not permitted.`;
  }
  const baseDir = task.worktreePath || project.workspace || exec?.agent?.session?.header?.cwd || '';
  if (eff.scopeCeiling === 'docs') {
    return guardDocsOrScopedDev(task, 'docs', normTool, rawTool, args, baseDir, eff.writePaths);
  }
  if (eff.scopeCeiling === 'development' && eff.writePaths.length > 0) {
    return guardDocsOrScopedDev(task, 'development', normTool, rawTool, args, baseDir, eff.writePaths);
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
    if (!worker?.task?.scopeCeiling && worker?.task?.writeDenied !== true && !worker?.task?.handoffId) {
      return undefined;
    }
    return evaluateWorkerToolCall(worker, exec);
  };
}
