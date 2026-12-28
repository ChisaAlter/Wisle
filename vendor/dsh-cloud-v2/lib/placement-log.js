import { join } from 'node:path';
import { prefixDigest, readLog } from './placement-receipt.js';
import { mkdir, realpath } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { validateStoredEvents } from '@deepseek-ai/dsh-session-persistence';
import { check, hash, readVerifiedWorkspace, verifyReturnedWorkspace } from './placement-files.js';
import { registerSession, rememberProject, returnProject, scratchDirectory, sessionWorkspace } from './placement-workspace.js';

/** @typedef {import("./placement-types.js").Attachment} Attachment */
/** @typedef {import("./placement-types.js").AttachmentStore} AttachmentStore */
/** @typedef {import("./placement-types.js").Bundle} Bundle */
/** @typedef {import("./placement-types.js").Host} Host */
/** @typedef {import("./placement-types.js").Shadow} Shadow */
/** @typedef {import("./placement-types.js").Teammate} Teammate */
/** @typedef {import('@deepseek-ai/dsh-session-persistence').SessionEvent} SessionEvent */
/** @typedef {{kind: string, ref: Attachment, sha256: string}} FileRef */

/** @param {unknown} id */
export const safeId = (id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
const attachmentId = /^sha256:([0-9a-f]{64})$/;
const maxBytes = 50 * 1024 * 1024;

/** @param {SessionEvent[]} events */
function attachmentRefs(events) {
  /** @type {Map<string, FileRef>} */
  const refs = new Map();
  /** @param {unknown} item */
  function visit(item) {
    if (!item || typeof item !== 'object') return;
    const ref = /** @type {Attachment} */ ('attachment' in item ? item.attachment ?? item : item);
    const id = attachmentId.exec(ref.attachmentId);
    if (id) {
      const kind = ref.mediaType?.startsWith('image/') ? 'image' : 'file';
      refs.set(kind + ':' + id[1], { kind, ref, sha256: id[1] });
    }
    for (const value of Object.values(item)) visit(value);
  }
  visit(events);
  return refs;
}

/** @param {AttachmentStore} store @param {FileRef} file */
async function readBytes(store, file) {
  if (file.kind === 'image') return Buffer.from((await store.readImage(file.ref)).data);
  const chunks = [];
  let size = 0;
  for await (const chunk of store.readFileStream(file.ref)) {
    size += chunk.length;
    check(size <= maxBytes, 'ATTACHMENT_LIMIT');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** @param {AttachmentStore} store @param {SessionEvent[]} events */
async function packFiles(store, events) {
  /** @type {Record<string,string>} */
  const blobs = {};
  const attachments = [];
  let total = 0;
  for (const file of attachmentRefs(events).values()) {
    const { ref, kind, sha256 } = file;
    const bytes = await readBytes(store, file);
    total += bytes.length;
    check(total <= maxBytes && bytes.length === ref.bytes && hash(bytes) === sha256, 'ATTACHMENT_INVALID');
    attachments.push({
      attachmentId: ref.attachmentId, sha256, bytes: bytes.length, kind,
      mediaType: ref.mediaType || 'application/octet-stream', originalName: ref.name,
      width: ref.width, height: ref.height,
    });
    blobs[sha256] = bytes.toString('base64');
  }
  return { attachments, blobs };
}

/** @param {AttachmentStore} store @param {Bundle} bundle @param {SessionEvent[]} events */
async function admitFiles(store, bundle, events) {
  const refs = attachmentRefs(events);
  const files = bundle.attachments;
  check(Array.isArray(files) && files.length === refs.size, 'ATTACHMENT_MISSING');
  for (const file of files) {
    const key = file.kind + ':' + file.sha256;
    const part = refs.get(key);
    check(part && file.bytes === part.ref.bytes, 'ATTACHMENT_INVALID');
    const data = Buffer.from(bundle.blobs[file.sha256], 'base64');
    check(hash(data) === file.sha256 && data.length === file.bytes, 'ATTACHMENT_INVALID');
    const spec = { data, name: part.ref.name };
    const ref = file.kind === 'image'
      ? await store.saveImage({ ...spec, mediaType: part.ref.mediaType })
      : await store.saveFile(spec);
    check(ref.attachmentId === part.ref.attachmentId &&
      hash(await readBytes(store, part)) === file.sha256, 'ATTACHMENT_WRITE_FAILED');
    refs.delete(key);
  }
}

/** @param {SessionEvent[]} events */
function latestTitle(events) {
  for (let index = events.length - 1; index >= 0; index--) {
    const { type, data } = events[index];
    if (type === 'session/title' || type === 'session/presentation') {
      return data && typeof data === 'object' && 'title' in data && typeof data.title === 'string'
        ? data.title : undefined;
    }
  }
}

/**
 * @param {Host} ctx
 * @param {string} home
 * @param {string} id
 * @param {Teammate | undefined} teammate
 */
export async function capture(ctx, home, id, teammate) {
  const activity = await ctx.waterfall('workspace/session-activity', { sessionId: id }, async () => []);
  check(activity.length === 0 && ctx.agents.get(id)?.status !== 'running', 'SESSION_BUSY');
  const { header, events, inheritedEventCount } = await readLog(ctx.sessionPersistence, id);
  check(events.length && events.every((event, index) => event.seq === index), 'SESSION_EMPTY');
  const title = latestTitle(events);
  const jsonl = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
  const workspace = teammate ? undefined : await sessionWorkspace(ctx, home, header.cwd);
  const files = await packFiles(ctx.attachments, events);
  const latest = await readLog(ctx.sessionPersistence, id);
  check(latest.events.length === events.length && ctx.agents.get(id)?.status !== 'running', 'SESSION_BUSY');
  const snapshot = {
    workspace, teammate, ...files,
    session: {
      sessionId: id, throughSeq: events.length - 1, jsonl,
      metadata: { title, createdAtMs: header.createdAt, lineage: {
        origin: header.origin || 'primary', parentSessionId: header.parentSession || null,
        delegationDepth: header.delegationDepth || 0, agentPreset: header.agentPreset || null,
        isSeeded: header.isSeeded, inheritedEventCount,
      } },
    },
  };
  const project = await rememberProject(ctx, id, workspace, header.cwd);
  return { snapshot, project };
}

/** @param {Shadow} request @param {string} cwd */
function parseLog(request, cwd) {
  const { session } = request.bundle;
  const { lineage, createdAtMs } = session.metadata;
  /** @type {import('@deepseek-ai/dsh-session-persistence').SessionHeader} */
  const header = {
    version: 4, id: request.rawSessionId, createdAt: createdAtMs, cwd,
    isSeeded: lineage.isSeeded, delegationDepth: lineage.delegationDepth,
    ...(lineage.agentPreset ? { agentPreset: lineage.agentPreset } : {}),
    ...(lineage.parentSessionId ? { parentSession: lineage.parentSessionId } : {}),
    ...(lineage.origin !== 'primary' ? { origin: lineage.origin } : {}),
  };
  check(['primary', 'side', 'rewind', 'subagent'].includes(lineage.origin));
  /** @type {SessionEvent[]} */
  const events = session.jsonl.trim().split('\n').map((line) => JSON.parse(line));
  validateStoredEvents(header, events);
  check(events.length && events.length - 1 === session.throughSeq &&
    events.every((e, i) => e.seq === i) && lineage.inheritedEventCount <= events.length, 'SESSION_LOG_INVALID');
  return { header, events, inheritedEventCount: lineage.inheritedEventCount };
}

/** @param {Host} ctx @param {string} home @param {Shadow} request */
export async function verifyShadow(ctx, home, request) {
  check(safeId(request.rawSessionId) && /^[0-9a-f]{64}$/.test(request.rootDigest) && request.targetInstanceId);
  const workspace = await readVerifiedWorkspace(request, home);
  const bot = request.bundle.teammate;
  if (request.entityKind === 'bot') {
    check(bot?.botId === request.entityId && safeId(bot.folder) && !request.worktreePath);
    const whale = ctx.get('whalePlacement');
    check(whale, 'BOT_RUNTIME_UNAVAILABLE');
    await whale.verify(request.entityId, bot);
  } else {
    check(!bot, 'UNEXPECTED_BOT_STATE');
  }
  const cwd = bot ? join(home, 'data', 'bots', bot.folder)
    : request.worktreePath ? await realpath(request.worktreePath)
      : request.bundle.workspace ? join(home, 'cloud-v2-placement', 'projects', request.rawSessionId)
        : await scratchDirectory(ctx, home);
  const log = parseLog(request, cwd);
  check(!(await ctx.sessionPersistence.stat(log.header.id)), 'SESSION_ALREADY_EXISTS');
  await admitFiles(ctx.attachments, request.bundle, log.events);
  return {
    ok: true, verified: true, staged: true, targetMode: 'local', targetInstanceId: request.targetInstanceId,
    operationId: request.opId, rawSessionId: log.header.id, cwd, rootDigest: request.rootDigest,
    eventCount: log.events.length, attachmentCount: request.bundle.attachments.length,
    targetThroughSeq: log.events.length - 1,
    ...(workspace ? {
      workspaceSynced: true, workspaceDigest: request.workspaceDigest, workspaceFileCount: workspace.entries.length,
    } : {}),
  };
}

// Reopen and compare before resuming an interrupted append. Never overwrite
// an existing log, including a longer log that advanced after activation.
/**
 * @param {Host} ctx
 * @param {string} home
 * @param {Shadow} request
 * @param {{cwd: string, rawSessionId: string}} receipt
 * @param {import('./placement-types.js').ProjectOrigin} [project]
 */
export async function publishShadow(ctx, home, request, receipt, project) {
  const { cwd, rawSessionId: id } = receipt;
  const { header, events, inheritedEventCount } = parseLog(request, cwd);
  const service = ctx.sessionPersistence;
  if (project) {
    check(await returnProject(ctx, home, request, project, true) === cwd, 'WORKSPACE_ORIGIN_MISMATCH');
    const originPath = ctx.workspaceRegistry.get(project.workspaceId)?.path;
    await verifyReturnedWorkspace(request, home, cwd, { inPlace: Boolean(originPath && cwd === originPath) });
  } else {
    await readVerifiedWorkspace(request, home);
  }
  const scratch = request.entityKind === 'session' && !request.workspaceDigest && !request.bundle.workspace;
  if (scratch) {
    check(cwd === await scratchDirectory(ctx, home), 'WORKSPACE_ORIGIN_MISMATCH');
  } else {
    await mkdir(cwd, { recursive: true, mode: 0o700 });
    check(await realpath(cwd) === cwd, 'WORKSPACE_UNSAFE_PATH');
  }
  const exists = await service.stat(id);
  const handle = exists ? await service.open(id, 'write') : await service.create(header, { inheritedEventCount });
  try {
    const prior = (await handle.read()).events;
    check(handle.header.cwd === cwd && handle.header.createdAt === header.createdAt &&
      handle.inheritedEventCount === inheritedEventCount && isDeepStrictEqual(prior, events.slice(0, prior.length)),
    'SESSION_LOG_CONFLICT');
    if (prior.length < events.length) await handle.append(events.slice(prior.length));
    await handle.flush();
  } finally {
    await handle.close();
  }
  const readback = await readLog(service, id);
  check(isDeepStrictEqual(readback.events, events), 'SESSION_WRITE_FAILED');
  await packFiles(ctx.attachments, readback.events);
  if (request.entityKind === 'session' && !scratch) await registerSession(ctx, cwd, id);
  const targetThroughSeq = readback.events.length - 1;
  return { rawSessionId: id, targetThroughSeq, prefixDigest: prefixDigest(readback, targetThroughSeq) };
}
