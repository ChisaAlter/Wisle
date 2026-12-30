'use strict';

/**
 * Fsync Write-Ahead Journal (`wal.json`) for Stage 4 Transactional Transfers.
 *
 * Persists `<dshHome>/cloud-v2-transfers/wal.json` via atomic temp + fsync + rename
 * (`mode: 0o600`, directory `mode: 0o700`, symlink-guarded).
 *
 * Hard invariant (Opus 5.6 P0-5):
 * Transfer locks NEVER auto-expire by TTL. An entity remains locked for any
 * non-terminal WAL state until explicitly released by rollback, completion,
 * or force-takeover fork.
 */

const fs = require('node:fs');
const path = require('node:path');
const { z } = require('zod');
const { atomicWriteFileSync } = require('../../../shared/fs-safe');
const { createCloudError, errorCodeOf } = require('../../crypto-envelope');

const WAL_SCHEMA_VERSION = 1;
const WAL_REL_DIR = 'cloud-v2-transfers';
const WAL_FILENAME = 'wal.json';
const WAL_DIR_MODE = 0o700;
const WAL_FILE_MODE = 0o600;

/**
 * All legal transfer WAL states across v1 & v2 protocols.
 * @type {Readonly<{
 *   PREFLIGHT: 'PREFLIGHT',
 *   ROLLING_BACK: 'ROLLING_BACK',
 *   FREEZING: 'FREEZING',
 *   AWAITING_CONSENT: 'AWAITING_CONSENT',
 *   FROZEN: 'FROZEN',
 *   TRANSFERRING: 'TRANSFERRING',
 *   STAGED: 'STAGED',
 *   VERIFIED: 'VERIFIED',
 *   AWAITING_HYDRATION_PRE_COMMIT: 'AWAITING_HYDRATION_PRE_COMMIT',
 *   COMMITTING: 'COMMITTING',
 *   HANDED_OFF: 'HANDED_OFF',
 *   COMMITTED: 'COMMITTED',
 *   ACTIVATING: 'ACTIVATING',
 *   COMMITTED_PENDING_HYDRATION: 'COMMITTED_PENDING_HYDRATION',
 *   COMMITTED_UNHEALTHY: 'COMMITTED_UNHEALTHY',
 *   CONFIRMING: 'CONFIRMING',
 *   COMPLETED: 'COMPLETED',
 *   ROLLED_BACK: 'ROLLED_BACK',
 *   ABORTED: 'ABORTED',
 *   FORKED: 'FORKED',
 *   RETURNED: 'RETURNED',
 * }>}
 */
const WAL_STATES = Object.freeze({
  PREFLIGHT: 'PREFLIGHT',
  ROLLING_BACK: 'ROLLING_BACK',
  FREEZING: 'FREEZING',
  AWAITING_CONSENT: 'AWAITING_CONSENT',
  FROZEN: 'FROZEN',
  TRANSFERRING: 'TRANSFERRING',
  STAGED: 'STAGED',
  VERIFIED: 'VERIFIED',
  AWAITING_HYDRATION_PRE_COMMIT: 'AWAITING_HYDRATION_PRE_COMMIT',
  COMMITTING: 'COMMITTING',
  HANDED_OFF: 'HANDED_OFF',
  COMMITTED: 'COMMITTED',
  ACTIVATING: 'ACTIVATING',
  COMMITTED_PENDING_HYDRATION: 'COMMITTED_PENDING_HYDRATION',
  COMMITTED_UNHEALTHY: 'COMMITTED_UNHEALTHY',
  CONFIRMING: 'CONFIRMING',
  COMPLETED: 'COMPLETED',
  ROLLED_BACK: 'ROLLED_BACK',
  ABORTED: 'ABORTED',
  FORKED: 'FORKED',
  RETURNED: 'RETURNED',
});

/** @type {ReadonlySet<string>} */
const TERMINAL_STATES = Object.freeze(new Set([
  WAL_STATES.COMPLETED,
  WAL_STATES.ROLLED_BACK,
  WAL_STATES.ABORTED,
  WAL_STATES.FORKED,
  WAL_STATES.RETURNED,
]));

/** @type {ReadonlySet<string>} */
const COMMITTED_STATES = Object.freeze(new Set([
  WAL_STATES.HANDED_OFF,
  WAL_STATES.COMMITTED,
  WAL_STATES.ACTIVATING,
  WAL_STATES.COMMITTED_PENDING_HYDRATION,
  WAL_STATES.COMMITTED_UNHEALTHY,
  WAL_STATES.CONFIRMING,
]));

const WalTargetSummarySchema = z.object({
  targetKey: z.string().min(1),
  connectionId: z.string().min(1),
  kind: z.enum(['local', 'primary-cloud', 'peer-device', 'other-cloud']),
  providerId: z.string().min(1),
  userId: z.string().optional(),
  tenantId: z.string().nullable().optional(),
  endpointId: z.string().min(1),
  nodeId: z.string().min(1),
  spaceId: z.string().min(1),
  origin: z.string().min(1),
  trustTier: z.enum(['T0_LOCAL', 'T1_MANAGED_CLOUD', 'T1_OWNER_PEER', 'T1_BYO_ATTESTED', 'T2_EXTERNAL_UNTRUSTED']),
  computeBilling: z.enum(['metered-official', 'unmetered-user']),
  modelBilling: z.enum(['metered-official', 'byok-unmetered', 'provider-direct']),
  displayName: z.string().min(1),
});

const WalEntrySchema = z.object({
  opId: z.string().min(1),
  entityId: z.string().min(1),
  entityKind: z.enum(['session', 'bot']),
  direction: z.enum(['local-to-cloud', 'cloud-to-local', 'v2-handoff', 'cloud-to-cloud', 'local-to-peer', 'peer-to-local']),
  sourceOpId: z.string().min(1).optional(),
  destinationOpId: z.string().min(1).optional(),
  protocolMode: z.enum(['v1', 'v2']),
  srcTarget: WalTargetSummarySchema,
  dstTarget: WalTargetSummarySchema,
  localGen: z.number().int().nonnegative(),
  nextLocalGen: z.number().int().nonnegative().nullable().default(null),
  serverEpoch: z.number().int().nonnegative().nullable().default(null),
  nextServerEpoch: z.number().int().nonnegative().nullable().default(null),
  state: z.enum([
    WAL_STATES.PREFLIGHT,
    WAL_STATES.ROLLING_BACK,
    WAL_STATES.FREEZING,
    WAL_STATES.AWAITING_CONSENT,
    WAL_STATES.FROZEN,
    WAL_STATES.TRANSFERRING,
    WAL_STATES.STAGED,
    WAL_STATES.VERIFIED,
    WAL_STATES.AWAITING_HYDRATION_PRE_COMMIT,
    WAL_STATES.COMMITTING,
    WAL_STATES.HANDED_OFF,
    WAL_STATES.COMMITTED,
    WAL_STATES.ACTIVATING,
    WAL_STATES.COMMITTED_PENDING_HYDRATION,
    WAL_STATES.COMMITTED_UNHEALTHY,
    WAL_STATES.CONFIRMING,
    WAL_STATES.COMPLETED,
    WAL_STATES.ROLLED_BACK,
    WAL_STATES.ABORTED,
    WAL_STATES.FORKED,
    WAL_STATES.RETURNED,
  ]),
  sourceNativeSessionId: z.string().min(1).optional(),
  targetNativeSessionId: z.string().min(1).optional(),
  logicalEntityId: z.string().min(1).optional(),
  targetModel: z.object({ provider: z.string(), model: z.string() }).optional(),
  verifiedCloudCwdKey: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  originWorkspaceId: z.string().min(1).max(256).optional(),
  originWorkspaceTitle: z.string().min(1).max(200).optional(),
  rootDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  audit: z.object({
    scanned: z.boolean(), fileCount: z.number(), eventCount: z.number(),
    attachmentCount: z.number(), redactionCount: z.number(),
  }).optional(),
  cloudRequested: z.boolean().optional(),
  freezeRequested: z.boolean().optional(),
  shadowRequested: z.boolean().optional(),
  shadowAborted: z.boolean().optional(),
  placementConfirmed: z.boolean().optional(),
  resumesLocalSessionId: z.string().min(1).optional(),
  activationConfirmed: z.boolean().optional(),
  releaseConfirmed: z.boolean().optional(),
  coldExport: z.boolean().optional(),
  reverseOf: z.string().optional(),
  reverseOpId: z.string().optional(),
  creditAmount: z.number().int().positive().optional(),
  creditState: z.enum(['requesting', 'held', 'settling', 'refunding', 'settled', 'refunded', 'expired', 'declined']).optional(),
  frozenSnapshotDigest: z.string().regex(/^[0-9a-f]{64}$/).nullable().default(null),
  frozenSnapshotPath: z.string().min(1).nullable().default(null),
  activeNonce: z.string().min(1).nullable().default(null),
  activeNonceStage: z.enum(['trust_consent', 'ui_hydrated']).nullable().default(null),
  creditHoldId: z.string().min(1).nullable().default(null),
  creditRefundReceiptId: z.string().min(1).nullable().default(null),
  shadowWorktreePath: z.string().min(1).nullable().default(null),
  shadowRepoPath: z.string().min(1).nullable().default(null),
  shadowBranchName: z.string().min(1).nullable().default(null),
  targetThroughSeq: z.number().int().nonnegative().nullable().default(null),
  targetClientSessionKey: z.string().min(1).nullable().default(null),
  handoffCert: z.record(z.string(), z.unknown()).nullable().default(null),
  v1Receipt: z.record(z.string(), z.unknown()).nullable().default(null),
  forkedEntityId: z.string().min(1).nullable().default(null),
  lastErrorCode: z.string().min(1).nullable().default(null),
  lastErrorMessage: z.string().min(1).nullable().default(null),
  createdAtMs: z.number().int().nonnegative(),
  updatedAtMs: z.number().int().nonnegative(),
});

const WalFileSchema = z.object({
  schemaVersion: z.literal(WAL_SCHEMA_VERSION),
  entries: z.array(WalEntrySchema),
});

/**
 * @typedef {z.infer<typeof WalEntrySchema>} WalEntry
 * @typedef {z.infer<typeof WalTargetSummarySchema>} WalTargetSummary
 */

// Once a commit is in flight its result can only be reconciled. Expose
// exactly the same decision to the renderer and the IPC command handler.
/** @type {ReadonlySet<string>} */
const CANCELLABLE_STATES = new Set([
  WAL_STATES.PREFLIGHT, WAL_STATES.FREEZING, WAL_STATES.FROZEN,
  WAL_STATES.AWAITING_CONSENT, WAL_STATES.TRANSFERRING, WAL_STATES.STAGED,
  WAL_STATES.VERIFIED, WAL_STATES.AWAITING_HYDRATION_PRE_COMMIT,
]);

/** @param {string} state */
function canCancelTransfer(state) {
  return CANCELLABLE_STATES.has(state);
}

/** @param {string} state */
function isTerminalWalState(state) {
  return TERMINAL_STATES.has(state);
}

/** @param {string} state */
function isCommittedWalState(state) {
  return COMMITTED_STATES.has(state);
}

/**
 * Resolve `<dshHome>/cloud-v2-transfers/wal.json`.
 * @param {string} dshHome
 */
function resolveWalPaths(dshHome) {
  const dir = path.join(path.resolve(dshHome), WAL_REL_DIR);
  return {
    dir,
    walPath: path.join(dir, WAL_FILENAME),
    snapshotsDir: path.join(dir, 'snapshots'),
  };
}

/**
 * Deep-clone a WAL entry safely so callers cannot mutate internal journal state.
 * @param {WalEntry} entry
 * @returns {WalEntry}
 */
function cloneEntry(entry) {
  return /** @type {WalEntry} */ (JSON.parse(JSON.stringify(entry)));
}

/** @param {WalEntry} parent @param {WalEntry} child */
function matchesReturn(parent, child) {
  return parent.entityId === child.entityId && parent.entityKind === child.entityKind &&
    parent.direction === 'local-to-cloud' && child.direction === 'cloud-to-local' &&
    parent.srcTarget.targetKey === child.dstTarget.targetKey && parent.dstTarget.targetKey === child.srcTarget.targetKey &&
    isCommittedWalState(parent.state) && Boolean(parent.v1Receipt) && parent.opId !== child.opId;
}

/**
 * A return is a child transfer that acquires the existing placement lock.
 * Write both sides of the relationship in one journal image. The renderer
 * must never observe a completed child with its parent still recoverable.
 * @param {Map<string, WalEntry>} entries
 * @param {WalEntry | undefined} previous
 * @param {WalEntry} child
 * @returns {WalEntry | undefined}
 */
function returnParentUpdate(entries, previous, child) {
  if (!child.reverseOf || (previous && isTerminalWalState(previous.state))) return;
  const parent = entries.get(child.reverseOf);
  const other = parent?.reverseOpId && entries.get(parent.reverseOpId);
  if (!parent || !matchesReturn(parent, child) ||
      (other && other.opId !== child.opId && other.state !== WAL_STATES.ROLLED_BACK && other.state !== WAL_STATES.ABORTED)) {
    throw createCloudError('RECOVERY_INVALID_STATE', 'Return does not match its committed outbound transfer');
  }
  if (previous && !isTerminalWalState(child.state)) return;
  const updatedAtMs = child.updatedAtMs;
  if (child.state === WAL_STATES.COMPLETED) {
    return { ...parent, reverseOpId: child.opId, state: WAL_STATES.RETURNED, updatedAtMs };
  }
  if (child.state === WAL_STATES.ROLLED_BACK || child.state === WAL_STATES.ABORTED) {
    return { ...parent, reverseOpId: undefined, updatedAtMs };
  }
  return { ...parent, reverseOpId: child.opId, updatedAtMs };
}

/**
 * Create an fsync write-ahead journal for transactional transfers.
 * @param {object} options
 * @param {string} options.dshHome
 * @param {() => number} [options.now]
 */
function createWalJournal(options) {
  if (!options || typeof options.dshHome !== 'string' || !options.dshHome.trim()) {
    throw createCloudError('WAL_INVALID_CONFIG', 'dshHome is required for WalJournal');
  }
  const { dir, walPath, snapshotsDir } = resolveWalPaths(options.dshHome);
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  /** @type {Map<string, WalEntry>} */
  const entries = new Map();

  function loadFromDisk() {
    /** @type {import('node:fs').Stats | null} */
    let stat = null;
    try {
      stat = fs.lstatSync(walPath);
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT') return;
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw createCloudError('WAL_UNSAFE_FILE', `Refusing non-regular WAL file: ${walPath}`);
    }
    /** @type {unknown} */
    let parsedJson;
    try {
      parsedJson = JSON.parse(fs.readFileSync(walPath, 'utf8'));
    } catch (error) {
      throw createCloudError('WAL_CORRUPT', `WAL JSON parse failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const checked = WalFileSchema.safeParse(parsedJson);
    if (!checked.success) {
      throw createCloudError('WAL_CORRUPT', `WAL schema validation failed: ${checked.error.message}`);
    }
    const loaded = new Map();
    for (const item of checked.data.entries) {
      if (loaded.has(item.opId)) throw createCloudError('WAL_CORRUPT', 'Duplicate operation in transfer journal');
      loaded.set(item.opId, item);
    }
    entries.clear();
    for (const [key, row] of loaded) entries.set(key, row);
  }

  /** @param {Map<string, WalEntry>} next */
  function persistToDisk(next) {
    fs.mkdirSync(dir, { recursive: true, mode: WAL_DIR_MODE });
    const payload = {
      schemaVersion: WAL_SCHEMA_VERSION,
      entries: [...next.values()],
    };
    atomicWriteFileSync(walPath, `${JSON.stringify(payload, null, 2)}\n`, {
      mode: WAL_FILE_MODE,
      fsync: true,
    });
  }

  /**
   * Persist a new or updated WAL entry atomically with fsync.
   * @param {WalEntry} rawEntry
   * @returns {WalEntry}
   */
  function upsertEntry(rawEntry) {
    const checked = WalEntrySchema.safeParse(rawEntry);
    if (!checked.success) {
      throw createCloudError('WAL_INVALID_ENTRY', `Invalid WAL entry: ${checked.error.message}`);
    }
    const stored = cloneEntry(checked.data);
    const previous = entries.get(stored.opId);
    if (previous && (previous.entityId !== stored.entityId || previous.entityKind !== stored.entityKind ||
        previous.srcTarget.targetKey !== stored.srcTarget.targetKey || previous.dstTarget.targetKey !== stored.dstTarget.targetKey ||
        previous.reverseOf !== stored.reverseOf || previous.createdAtMs !== stored.createdAtMs || previous.protocolMode !== stored.protocolMode)) {
      throw createCloudError('TRANSFER_ID_CONFLICT', 'Operation id has already been used for a different transfer');
    }
    const parent = returnParentUpdate(entries, previous, stored);
    const next = new Map(entries);
    if (parent) next.set(parent.opId, parent);
    next.set(stored.opId, stored);
    persistToDisk(next);
    if (parent) entries.set(parent.opId, parent);
    entries.set(stored.opId, stored);
    return cloneEntry(stored);
  }

  /**
   * Transition an existing WAL entry and fsync immediately.
   * @param {string} opId
   * @param {Partial<WalEntry>} patch
   * @returns {WalEntry}
   */
  function transition(opId, patch) {
    const existing = entries.get(opId);
    if (!existing) {
      throw createCloudError('WAL_ENTRY_NOT_FOUND', `Unknown WAL opId: ${opId}`);
    }
    const merged = {
      ...cloneEntry(existing),
      ...patch,
      opId: existing.opId,
      entityId: existing.entityId,
      createdAtMs: existing.createdAtMs,
      updatedAtMs: patch.updatedAtMs ?? nowFn(),
    };
    return upsertEntry(merged);
  }

  /**
   * @param {string} opId
   * @returns {WalEntry | null}
   */
  function getEntry(opId) {
    const found = entries.get(opId);
    return found ? cloneEntry(found) : null;
  }

  /**
   * Return all WAL entries ordered by `createdAtMs` ascending.
   * @returns {WalEntry[]}
   */
  function listEntries() {
    return [...entries.values()]
      .sort((a, b) => a.createdAtMs - b.createdAtMs)
      .map(cloneEntry);
  }

  /**
   * Return all non-terminal WAL entries. Locks NEVER auto-expire by TTL.
   * @returns {WalEntry[]}
   */
  function listPendingEntries() {
    return listEntries().filter((e) => !isTerminalWalState(e.state) ||
      e.creditState === 'requesting' || e.creditState === 'held' || e.creditState === 'settling' ||
      e.creditState === 'refunding' || (e.creditHoldId && !e.creditState && !e.creditRefundReceiptId));
  }

  /**
   * Return the active non-terminal WAL lock for `entityId`, if any.
   * Never ignores an entry based on elapsed time / TTL!
   * @param {string} entityId
   * @returns {WalEntry | null}
   */
  function findActiveLockForEntity(entityId) {
    for (const entry of entries.values()) {
      if ((entry.entityId === entityId || entry.sourceNativeSessionId === entityId ||
           entry.targetClientSessionKey === entityId || entry.targetNativeSessionId === entityId || entry.logicalEntityId === entityId) && !isTerminalWalState(entry.state)) {
        return cloneEntry(entry);
      }
    }
    return null;
  }

  /**
   * Reload journal from disk (used in crash-recovery & restart verification).
   */
  function reload() {
    loadFromDisk();
  }

  loadFromDisk();

  return {
    walPath,
    dir,
    snapshotsDir,
    upsertEntry,
    transition,
    getEntry,
    listEntries,
    listPendingEntries,
    findActiveLockForEntity,
    reload,
  };
}

module.exports = {
  WAL_SCHEMA_VERSION,
  WAL_STATES,
  isTerminalWalState,
  isCommittedWalState,
  canCancelTransfer,
  resolveWalPaths,
  createWalJournal,
};
