'use strict';

// The control plane and the daemon use different session identifiers. This is
// the sole boundary between native logs and Wisle portable bundles.
const { gzipSync, gunzipSync, zstdDecompressSync } = require('node:zlib');
const { z } = require('zod');
const { createCloudError } = require('../../crypto-envelope');
const { redactSessionJsonlForExport, scanWorkspaceEntries } = require('../security/secret-scanner');
const { sha256, verify, decodeBytes, encodeWorkspace, decodeWorkspace } = require('./portable-workspace');

const MB = 1024 * 1024;
const SafeId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const Hash = z.string().regex(/^[0-9a-f]{64}$/);
const Count = z.number().int().nonnegative();
const surface = new Set(['user/message', 'assistant/message', 'developer/message', 'system/message', 'tool/result']);
const SurfaceOp = z.union([
  z.literal('append'), z.object({ kind: z.literal('append') }).strict().transform(() => /** @type {const} */ ('append')),
  z.object({ op: z.literal('replace'), startSeq: Count, endSeq: Count }),
]);
const Event = z.object({
  type: z.string().min(1), seq: Count, time: z.number().finite(),
  data: z.unknown(), ignorable: z.boolean().optional(), surfaceOp: SurfaceOp.optional(),
  sourceEventSeqs: z.array(Count).min(1).optional(),
});
const Lineage = z.object({
  origin: z.string().default('primary'), parentSessionId: z.string().nullable().default(null),
  isSeeded: z.boolean().default(false), inheritedEventCount: Count.default(0),
  delegationDepth: Count.default(0), agentPreset: z.string().nullable().default(null),
});
const Attachment = z.object({
  attachmentId: z.string().regex(/^(?:sha256:[0-9a-f]{64}|[A-Za-z0-9_-]{1,128})$/),
  sha256: Hash, bytes: Count, mediaType: z.string().min(1), kind: z.enum(['image', 'file']),
  originalName: z.string().regex(/^[^/\\\0]{1,255}$/).optional(),
  width: Count.optional(), height: Count.optional(), storageMode: z.enum(['bundled', 'cas']).default('bundled'),
});
const Attachments = z.array(Attachment);
const Blobs = z.record(Hash, z.string());
const SessionSnapshot = z.object({
  session: z.object({
    sessionId: SafeId, throughSeq: z.number().int().min(-1),
    jsonl: z.string(), metadata: z.object({
      title: z.string().optional(), createdAtMs: Count.optional(), lineage: Lineage.optional(),
    }).default({}),
  }),
  workspace: z.unknown().optional(),
  attachments: Attachments.default([]), blobs: Blobs.default({}),
  teammate: z.object({
    schemaVersion: z.literal(1), botId: SafeId, folder: SafeId,
    name: z.string().min(1), homeLogicalChatId: z.string().min(1),
    sourceEpoch: Count.positive(), botStateDigest: Hash, journalOutboxDrained: z.literal(true),
    botRecord: z.record(z.string(), z.unknown()),
    chats: z.array(z.record(z.string(), z.unknown())),
    workItems: z.array(z.record(z.string(), z.unknown())),
    itemEvents: z.array(z.record(z.string(), z.unknown())),
    itemLinks: z.array(z.record(z.string(), z.unknown())),
    itemDependencies: z.array(z.record(z.string(), z.unknown())),
    itemReviews: z.array(z.record(z.string(), z.unknown())),
    files: z.array(z.object({
      relPath: z.string().min(1), contentBase64: z.string(), bytes: Count, sha256: Hash,
    })),
  }).optional().nullable(),
});
const Bundle = z.object({
  spaceId: SafeId, sessionId: SafeId, bundleSha256: Hash, eventsGzipBase64: z.string(), blobs: Blobs,
  manifest: z.object({
    bundleVersion: z.literal('1.0'), spaceId: SafeId, sessionId: SafeId, title: z.string(),
    createdAtMs: Count, lineage: Lineage, attachments: Attachments,
    eventsDigest: z.object({
      codec: z.enum(['gzip', 'zstd']), sha256Compressed: Hash, sha256Uncompressed: Hash,
      uncompressedBytes: Count, compressedBytes: Count, eventCount: Count,
      firstSeq: Count.nullable(), lastSeq: Count.nullable(),
    }),
  }).passthrough(),
  rootDigest: Hash.optional(), tailSeq: z.number().int().min(-1).nullable().optional(),
  workspaceSnapshot: z.unknown().optional(), whaleDomain: z.record(z.string(), z.unknown()).optional(),
  frozen: z.boolean().optional(), freezeOperationId: z.string().nullable().optional(),
});

/** @param {unknown} value @returns {string} */
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    const fields = Object.entries(value).filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return '{' + fields.map(([k, v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}';
  }
  return JSON.stringify(value);
}

/** @param {string} jsonl */
function readEvents(jsonl) {
  verify(Buffer.byteLength(jsonl) <= 100 * MB, 'Session exceeds transfer limit');
  /** @type {number[]} */
  const visible = [];
  return jsonl.split('\n').filter((line) => line.trim()).map((line, i) => {
    const event = Event.parse(JSON.parse(line));
    verify(event.seq === i && event.data !== undefined, 'Non-contiguous or incomplete session log');
    const refs = event.sourceEventSeqs;
    if (refs) verify(surface.has(event.type) && event.type !== 'assistant/message'
      && new Set(refs).size === refs.length && refs.every(seq => seq < i), 'Invalid session source reference');
    if (!surface.has(event.type)) verify(event.surfaceOp == null, 'Unexpected non-surface operation');
    else {
      event.surfaceOp ??= 'append';
      if (event.surfaceOp === 'append') visible.push(i);
      else {
        const first = visible.indexOf(event.surfaceOp.startSeq);
        const last = visible.indexOf(event.surfaceOp.endSeq);
        const cited = new Set(refs);
        verify(first >= 0 && last >= first && visible.slice(first, last + 1).every(id => cited.has(id)),
          'Invalid session replacement range');
        visible.splice(first, last - first + 1, i);
      }
    }
    return event;
  });
}

/** @param {z.infer<typeof Attachments>} files @param {Record<string,string>} blobs @param {boolean} scan */
function verifyAttachments(files, blobs, scan) {
  let total = 0;
  const seen = new Set();
  for (const file of files) {
    const encoded = blobs[file.sha256];
    verify(typeof encoded === 'string', 'Missing session attachment');
    const content = decodeBytes(encoded, file.sha256, 50 * MB);
    total += content.length;
    verify(content.length === file.bytes && total <= 50 * MB, 'Attachment size mismatch');
    seen.add(file.sha256);
    if (scan && scanWorkspaceEntries([{ path: file.originalName || 'attachment', content }]).blocked) {
      throw createCloudError('SECRET_SCAN_BLOCKED', 'Attachment contains sensitive material');
    }
  }
  verify(seen.size === Object.keys(blobs).length, 'Undeclared attachment');
}

/** @param {Array<z.infer<typeof Event>>} events */
function selectedModel(events) {
  const model = z.object({
    provider: z.string().trim().min(1), model: z.string().trim().min(1), reasoningEffort: z.string().optional(),
  });
  const header = z.object({ header: z.object({
    config: model, adapterDefaults: z.object({ reasoningEffort: z.boolean().optional() }).optional(),
  }) });
  const projection = z.object({ next: model.nullish(), lastUsed: model.nullish() });
  let pending = null;
  let lastUsed = null;
  for (const { type, data } of events) {
    if (type === 'model/selection') {
      const choice = model.safeParse(data);
      if (choice.success) pending = choice.data;
      else if (data === null) pending = null;
      else {
        const legacy = projection.parse(data);
        pending = legacy.next ?? null;
        lastUsed = legacy.lastUsed ?? null;
      }
    } else if (type === 'request/header') {
      const request = header.parse(data).header;
      lastUsed = request.config;
      if (request.adapterDefaults?.reasoningEffort) delete lastUsed.reasoningEffort;
      if (pending?.provider === lastUsed.provider && pending.model === lastUsed.model &&
          pending.reasoningEffort === lastUsed.reasoningEffort) pending = null;
    }
  }
  const route = pending ?? lastUsed;
  return route && { provider: route.provider, model: route.model };
}

/**
 * Parse a `provider/model` string into `{ provider, model }`, or `null` if malformed.
 * @param {unknown} raw
 * @returns {{ provider: string, model: string } | null}
 */
function parseModelRoute(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const slash = trimmed.indexOf('/');
  if (slash <= 0 || slash === trimmed.length - 1) return null;
  const provider = trimmed.slice(0, slash).trim();
  const model = trimmed.slice(slash + 1).trim();
  return provider && model ? { provider, model } : null;
}

/**
 * Deterministically resolve a destination model for zero-modal migration:
 * 1. Exact `provider/model` match
 * 2. Unique same-model-ID match on another available provider
 * 3. Destination `defaultModelId` (if valid & available) or first available model
 * Returns `null` only when the destination exposes zero valid models.
 * @param {{ provider: string, model: string } | null} sourceSelection
 * @param {readonly string[] | undefined} availableModelIds
 * @param {string | null | undefined} [defaultModelId]
 * @returns {{ selection: { provider: string, model: string }, remapped: boolean } | null}
 */
function resolveDestinationModel(sourceSelection, availableModelIds, defaultModelId) {
  const routes = Array.isArray(availableModelIds)
    ? availableModelIds.map(parseModelRoute).filter((r) => r !== null)
    : [];
  if (routes.length === 0) return null;
  if (sourceSelection) {
    const exact = routes.find((r) => r.provider === sourceSelection.provider && r.model === sourceSelection.model);
    if (exact) return { selection: exact, remapped: false };
    const sameModel = routes.filter((r) => r.model === sourceSelection.model);
    if (sameModel.length === 1) return { selection: sameModel[0], remapped: true };
  }
  const parsedDefault = parseModelRoute(defaultModelId);
  if (parsedDefault) {
    const matchedDefault = routes.find((r) => r.provider === parsedDefault.provider && r.model === parsedDefault.model);
    if (matchedDefault) return { selection: matchedDefault, remapped: true };
  } else if (typeof defaultModelId === 'string' && defaultModelId.trim()) {
    const byId = routes.filter((r) => r.model === defaultModelId.trim());
    if (byId.length === 1) return { selection: byId[0], remapped: true };
  }
  return { selection: routes[0], remapped: true };
}

/**
 * Apply an optional remapped destination model by appending a single `model/selection` event.
 * @param {Array<z.infer<typeof Event>>} events
 * @param {{ provider: string, model: string } | null | undefined} targetModel
 * @param {number} nowMs
 * @returns {{ provider: string, model: string }}
 */
function applyDestinationModel(events, targetModel, nowMs) {
  const sourceSelection = selectedModel(events);
  const requested = targetModel?.provider && targetModel?.model
    ? { provider: targetModel.provider.trim(), model: targetModel.model.trim() }
    : null;
  if (requested && (!sourceSelection || sourceSelection.provider !== requested.provider || sourceSelection.model !== requested.model)) {
    events.push({ type: 'model/selection', seq: events.length, time: nowMs, data: requested });
    return requested;
  }
  if (!sourceSelection) throw createCloudError('MODEL_SELECTION_UNAVAILABLE', 'Frozen session has no selected model');
  return sourceSelection;
}

/**
 * Resolve the target model override for `packSession` from explicit `targetModel`
 * or destination `availableModelIds`/`defaultModelId` in a single pass.
 * @param {Array<z.infer<typeof Event>>} events
 * @param {{ targetModel?: { provider: string, model: string } | null, availableModelIds?: readonly string[], defaultModelId?: string | null }} opts
 * @returns {{ provider: string, model: string } | null | undefined}
 */
function resolvePackTargetModel(events, opts) {
  if (opts.targetModel || opts.availableModelIds === undefined) return opts.targetModel;
  const resolved = resolveDestinationModel(selectedModel(events), opts.availableModelIds, opts.defaultModelId);
  if (!resolved) {
    throw createCloudError('TARGET_MODEL_UNAVAILABLE', 'Selected provider and model are unavailable at destination');
  }
  return resolved.remapped ? resolved.selection : null;
}

/**
 * @param {unknown} source
 * @param {{
 *   spaceId: string,
 *   opId: string,
 *   nowMs: number,
 *   targetModel?: { provider: string, model: string } | null,
 *   availableModelIds?: readonly string[],
 *   defaultModelId?: string | null,
 * }} opts
 */
function packSession(source, opts) {
  const { session, workspace, attachments, blobs, teammate } = SessionSnapshot.parse(source);
  const redacted = redactSessionJsonlForExport(session.jsonl);
  const events = readEvents(redacted.redactedText);
  verify(events.length > 0 && events.length - 1 === session.throughSeq, 'Frozen event watermark mismatch');
  const selection = applyDestinationModel(events, resolvePackTargetModel(events, opts), opts.nowMs);
  const throughSeq = events.length - 1;
  verifyAttachments(attachments, blobs, true);
  const workspaceSnapshot = workspace ? encodeWorkspace(workspace, opts.opId) : undefined;
  if (teammate) {
    verify(teammate.botRecord.id === teammate.botId && teammate.botRecord.chatSessionId === session.sessionId,
      'Wrong bot home session');
    const audit = scanWorkspaceEntries(teammate.files.map((f) =>
      ({ path: f.relPath, content: decodeBytes(f.contentBase64, f.sha256, f.bytes) })));
    if (audit.blocked) throw createCloudError('SECRET_SCAN_BLOCKED', 'Teammate state contains sensitive material');
  }
  const ndjson = Buffer.from(events.map((evt) => JSON.stringify(evt)).join('\n') + '\n');
  const compressed = gzipSync(ndjson, { level: 3 });
  const manifest = {
    bundleVersion: '1.0', sessionId: session.sessionId, spaceId: opts.spaceId,
    title: session.metadata.title?.trim().slice(0, 200) || 'Session',
    createdAtMs: session.metadata.createdAtMs ?? events[0].time,
    exportedAtMs: opts.nowMs,
    sourceRuntime: {
      kind: 'desktop', os: process.platform, arch: process.arch, harnessFormatVersion: 4, clientVersion: '2.0',
    },
    workspaceRef: { mode: workspaceSnapshot ? 'logical-folder' : 'no-directory' },
    lineage: session.metadata.lineage ?? Lineage.parse({}),
    modelContext: selection,
    eventsDigest: {
      codec: 'gzip', sha256Compressed: sha256(compressed), sha256Uncompressed: sha256(ndjson),
      compressedBytes: compressed.length, uncompressedBytes: ndjson.length,
      eventCount: events.length, firstSeq: 0, lastSeq: throughSeq,
    },
    attachments,
  };
  const bundle = {
    manifest, bundleSha256: sha256(canonical(manifest)), eventsGzipBase64: compressed.toString('base64'), blobs,
  };
  const rootManifest = {
    format: 'wisle-portable/1', bundleSha256: bundle.bundleSha256,
    workspaceDigest: workspaceSnapshot?.workspaceDigest ?? null,
    botDigest: teammate ? sha256(canonical(teammate)) : null,
  };
  return {
    bundle, workspaceSnapshot, rootManifest, rootDigest: sha256(canonical(rootManifest)),
    teammate, selection, throughSeq,
    audit: {
      eventCount: events.length, attachmentCount: attachments.length, redactionCount: redacted.redactionCount,
      fileCount: workspaceSnapshot?.fileCount ?? teammate?.files.length ?? 0, scanned: true,
    },
  };
}

/** @param {unknown} payload @param {{spaceId: string, sessionId: string, scoped?: boolean}} scope */
function unpackSession(payload, scope) {
  const input = Bundle.parse(payload);
  verify(input.sessionId === scope.sessionId && input.spaceId === scope.spaceId, 'Wrong exported session');
  const { manifest, blobs } = input;
  verify(manifest.spaceId === scope.spaceId && manifest.sessionId === scope.sessionId &&
    sha256(canonical(manifest)) === input.bundleSha256, 'Invalid exported manifest');
  const dig = manifest.eventsDigest;
  const compressed = decodeBytes(input.eventsGzipBase64, dig.sha256Compressed, 50 * MB);
  verify(compressed.length === dig.compressedBytes, 'Compressed log length mismatch');
  const decompress = dig.codec === 'gzip' ? gunzipSync : zstdDecompressSync;
  const log = decompress(compressed, { maxOutputLength: 100 * MB });
  verify(log.length === dig.uncompressedBytes && sha256(log) === dig.sha256Uncompressed,
    'Exported event log verification failed');
  const events = readEvents(log.toString('utf8'));
  verify(events.length > 0 && events.length === dig.eventCount && dig.firstSeq === 0 &&
    dig.lastSeq === events.length - 1 && (input.tailSeq == null || input.tailSeq >= events.length - 1),
  'Missing events in cloud export');
  verifyAttachments(manifest.attachments, blobs, false);
  const workspaceEntries = input.workspaceSnapshot ? decodeWorkspace(input.workspaceSnapshot) : undefined;
  if (scope.scoped) {
    const rootManifest = {
      format: 'wisle-portable/1', bundleSha256: input.bundleSha256,
      workspaceDigest: input.workspaceSnapshot
        ? z.object({ workspaceDigest: Hash }).parse(input.workspaceSnapshot).workspaceDigest : null,
      botDigest: input.whaleDomain ? sha256(canonical(input.whaleDomain)) : null,
    };
    verify(input.rootDigest === sha256(canonical(rootManifest)) && input.tailSeq === events.length - 1,
      'Session, workspace or bot data differs from the sealed source');
  }
  const snapshot = {
    session: {
      sessionId: input.sessionId, throughSeq: events.length - 1,
      jsonl: events.map((evt) => JSON.stringify(evt)).join('\n') + '\n',
      metadata: { title: manifest.title, createdAtMs: manifest.createdAtMs, lineage: manifest.lineage },
    },
    attachments: manifest.attachments, blobs, teammate: input.whaleDomain,
  };
  return {
    snapshot, rootDigest: input.rootDigest ?? input.bundleSha256,
    throughSeq: events.length - 1, selection: selectedModel(events), workspaceEntries,
    frozen: input.frozen === true, freezeOperationId: input.freezeOperationId,
  };
}

module.exports = { packSession, unpackSession, resolveDestinationModel };
