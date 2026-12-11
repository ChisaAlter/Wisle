/**
 * Project & workspace listing helper (`bots.projects.list`) for `BotsService`.
 * Safely aggregates `dsh-project` projects and Harness `workspaceRegistry`
 * entries, degrading gracefully when `projects` is disabled or unavailable.
 */
import path from 'node:path';

/** @param {any} ctx @param {string} key */
function getCtxService(ctx, key) {
  if (!ctx) return null;
  if (typeof ctx.get === 'function') {
    const val = ctx.get(key);
    if (val !== undefined && val !== null) return val;
  }
  return ctx[key] ?? null;
}

/** @param {any} projectsSvc */
async function readRawProjectsList(projectsSvc) {
  let rawProjects = null;
  if (typeof projectsSvc.listProjects === 'function') {
    rawProjects = await projectsSvc.listProjects();
  } else if (typeof projectsSvc.listBridgeSummaries === 'function') {
    rawProjects = projectsSvc.listBridgeSummaries()?.projects ?? [];
  } else if (typeof projectsSvc.list === 'function') {
    rawProjects = await projectsSvc.list();
  } else if (Array.isArray(projectsSvc)) {
    rawProjects = projectsSvc;
  }
  if (Array.isArray(rawProjects)) return rawProjects;
  return Array.isArray(rawProjects?.projects) ? rawProjects.projects : [];
}

/** @param {any} proj */
function normalizeProjectOption(proj) {
  if (!proj || typeof proj !== 'object' || proj.archived === true || proj.lifecycle === 'archived') return null;
  const rawId = proj.projectId ?? proj.id;
  const id = typeof rawId === 'string' ? rawId.trim() : '';
  if (!id) return null;
  const rawPath = proj.canonicalWorkingDirectory ?? proj.workspace ?? proj.path ?? proj.dir ?? null;
  const dirPath = typeof rawPath === 'string' && rawPath.trim() ? rawPath.trim() : null;
  const title = String(proj.title ?? proj.name ?? (dirPath ? path.basename(dirPath) : id)).trim() || id;
  return { id, title, path: dirPath, kind: /** @type {const} */ ('project') };
}

/** @param {any} ws */
function normalizeWorkspaceOption(ws) {
  if (!ws || typeof ws !== 'object') return null;
  const rawPath = ws.path ?? ws.cwd ?? null;
  const dirPath = typeof rawPath === 'string' && rawPath.trim() ? rawPath.trim() : null;
  const id = String(ws.id ?? dirPath ?? '').trim();
  if (!id || id.startsWith('bot-ws:')) return null;
  const title = String(ws.name ?? ws.title ?? (dirPath ? path.basename(dirPath) : id)).trim() || id;
  return { id, title, path: dirPath, kind: /** @type {const} */ ('workspace') };
}

/**
 * List bindable `dsh-project` projects and Harness workspaces.
 * @param {any} hostCtx
 */
export async function listBindableProjects(hostCtx) {
  /** @type {Map<string, { id: string, title: string, path: string | null, kind: 'project' | 'workspace' }>} */
  const byId = new Map();
  const projectsSvc = getCtxService(hostCtx, 'projects');
  if (projectsSvc) {
    try {
      const list = await readRawProjectsList(projectsSvc);
      for (const proj of list) {
        const opt = normalizeProjectOption(proj);
        if (opt) byId.set(opt.id, opt);
      }
    } catch {
      // Gracefully degrade to workspaces when projects plugin throws or is disabled.
    }
  }

  const wsReg = getCtxService(hostCtx, 'workspaceRegistry');
  if (wsReg && typeof wsReg.list === 'function') {
    try {
      const list = wsReg.list() ?? [];
      for (const ws of Array.isArray(list) ? list : []) {
        const opt = normalizeWorkspaceOption(ws);
        if (opt && !byId.has(opt.id)) byId.set(opt.id, opt);
      }
    } catch {
      // Ignore workspace registry read errors.
    }
  }

  return { projects: [...byId.values()] };
}
