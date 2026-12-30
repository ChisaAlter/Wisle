'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const sqlite = require('node:sqlite');

const { atomicWriteFileSync, withOwnedTempDir } = require('../../../shared/fs-safe');
const {
  MIGRATION_MANIFEST_SCHEMA_VERSION,
  MIGRATION_DISPOSITIONS,
  validateMigrationManifest,
} = require('../../../shared/env-contract/migration-manifest');
const {
  CHECKSUM_MANIFEST_FILENAME,
  hashFileSync,
  verifyBackupChecksums,
} = require('./sqlite-wal-backup');
const { SWITCH_STATE_REL, BOTS_DB_REL } = require('./legacy-inventory');
const { resolveMigrationPaths } = require('./manifest-writer');
const {
  PREFLIGHT_ENV_FLAG,
  isPreV2MigrationEnabled,
  runPreV2MigrationPreflight,
} = require('./index');

/**
 * Create a realistic WAL-mode `bots.db` fixture matching `vendor/dsh-whale` schema v8.
 * Returns `{ botsDbPath, closeWriter }` — caller can keep `writer` open to hold active WAL frames!
 * @param {string} dshHome
 * @param {{ keepWriterOpen?: boolean }} [opts]
 */
function seedLegacyBotsDb(dshHome, opts = {}) {
  const botsDbPath = path.join(dshHome, ...BOTS_DB_REL.split('/'));
  fs.mkdirSync(path.dirname(botsDbPath), { recursive: true });
  const db = new sqlite.DatabaseSync(botsDbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA wal_autocheckpoint = 0;

    CREATE TABLE bots (
      id TEXT PRIMARY KEY,
      folder TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      record TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE bot_chats (
      session_id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'side',
      title TEXT,
      origin TEXT NOT NULL DEFAULT 'side',
      record TEXT NOT NULL DEFAULT '{}',
      closed_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE bot_placement_fences (
      bot_id TEXT PRIMARY KEY,
      active_host_kind TEXT NOT NULL DEFAULT 'local',
      active_host_id TEXT NOT NULL DEFAULT 'local',
      target_instance_id TEXT,
      lease_epoch INTEGER NOT NULL DEFAULT 1,
      frozen_operation_id TEXT,
      retired INTEGER NOT NULL DEFAULT 0,
      current_root_digest TEXT,
      snapshot_revision INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE bot_fenced_cron_claims (
      bot_id TEXT NOT NULL,
      automation_id TEXT NOT NULL,
      slot_at INTEGER NOT NULL,
      lease_epoch INTEGER NOT NULL,
      claim_id TEXT NOT NULL,
      claimed_at INTEGER NOT NULL,
      PRIMARY KEY (bot_id, automation_id, slot_at)
    );
  `);

  const now = 1_750_000_000_000;
  const insertBot = db.prepare(
    'INSERT INTO bots (id, folder, name, record, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const insertChat = db.prepare(
    'INSERT INTO bot_chats (session_id, bot_id, kind, title, origin, record, closed_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)',
  );
  const insertFence = db.prepare(
    'INSERT INTO bot_placement_fences (bot_id, active_host_kind, active_host_id, target_instance_id, lease_epoch, frozen_operation_id, retired, current_root_digest, snapshot_revision, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const insertCron = db.prepare(
    'INSERT INTO bot_fenced_cron_claims (bot_id, automation_id, slot_at, lease_epoch, claim_id, claimed_at) VALUES (?, ?, ?, ?, ?, ?)',
  );

  // 1. Legacy retired bot (already moved to cloud)
  insertBot.run('bot-retired-1', 'yuyu', '鱼鱼', JSON.stringify({ id: 'bot-retired-1', chatSessionId: 'bot-home-yuyu' }), now, now);
  insertChat.run('bot-home-yuyu', 'bot-retired-1', 'home', '鱼鱼主会话', 'ui', '{}', now, now);
  insertFence.run('bot-retired-1', 'cloud-sandbox', 'space-abc', 'sbx-99', 4, null, 1, 'sha256:deadbeef01', 7, now);
  insertCron.run('bot-retired-1', 'cron-morning', 1_750_000_100_000, 4, 'claim-1', now);

  // 2. Frozen bot whose pending local-to-cloud switch will reconcile to COMMITTED on server
  insertBot.run('bot-pending-commit', 'codex-bot', 'CodexBot', JSON.stringify({ id: 'bot-pending-commit' }), now, now);
  insertChat.run('bot-home-codex', 'bot-pending-commit', 'home', '主会话', 'ui', '{}', now, now);
  insertFence.run('bot-pending-commit', 'local', 'dev-local-1', null, 2, 'op-bot-commit', 0, 'sha256:cafe02', 3, now);

  // 3. Frozen bot whose pending local-to-cloud switch will reconcile to ABORTED on server
  insertBot.run('bot-pending-abort', 'helper-bot', 'HelperBot', JSON.stringify({ id: 'bot-pending-abort' }), now, now);
  insertFence.run('bot-pending-abort', 'local', 'dev-local-1', null, 2, 'op-bot-abort', 0, 'sha256:cafe03', 2, now);

  // 4. Active local bot (unfrozen, unretired)
  insertBot.run('bot-local-active', 'local-bot', 'LocalBot', JSON.stringify({ id: 'bot-local-active' }), now, now);
  insertFence.run('bot-local-active', 'local', 'dev-local-1', null, 1, null, 0, null, 1, now);

  if (opts.keepWriterOpen) {
    return { botsDbPath, closeWriter: () => db.close(), db };
  }
  db.close();
  return { botsDbPath, closeWriter: () => {}, db: null };
}

test('default-off env flag helper enables preflight only when WISLE_CLOUD_V2_MIGRATE_PREFLIGHT === "1"', () => {
  assert.equal(PREFLIGHT_ENV_FLAG, 'WISLE_CLOUD_V2_MIGRATE_PREFLIGHT');
  assert.equal(isPreV2MigrationEnabled({}), false);
  assert.equal(isPreV2MigrationEnabled({ WISLE_CLOUD_V2_MIGRATE_PREFLIGHT: '0' }), false);
  assert.equal(isPreV2MigrationEnabled({ WISLE_CLOUD_V2_MIGRATE_PREFLIGHT: 'true' }), false);
  assert.equal(isPreV2MigrationEnabled({ WISLE_CLOUD_V2_MIGRATE_PREFLIGHT: '1' }), true);
});

test('clean install with no legacy state writes a valid no-op neutral manifest with 0600 permissions', async () => {
  await withOwnedTempDir('wisle-mig-clean-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    fs.mkdirSync(dshHome, { recursive: true });

    const res = await runPreV2MigrationPreflight({
      dshHome,
      now: () => 1_750_000_000_000,
    });

    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.status, 'completed_clean_install');
    assert.equal(res.idempotent, false);
    assert.equal(res.manifest.schemaVersion, MIGRATION_MANIFEST_SCHEMA_VERSION);
    assert.equal(res.manifest.mode, 'clean-install');
    assert.deepEqual(res.manifest.dispositions, []);
    assert.equal(res.manifest.backup.created, false);
    assert.equal(res.manifest.backup.verified, true);
    assert.equal(res.manifest.downgradePreservation.originalFilesMutated, false);
    assert.equal(res.manifest.downgradePreservation.botsDbUntouched, true);

    const validated = validateMigrationManifest(JSON.parse(fs.readFileSync(res.manifestPath, 'utf8')));
    assert.equal(validated.ok, true);
    assert.equal(fs.existsSync(res.markerPath), true);

    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(res.manifestPath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(res.markerPath).mode & 0o777, 0o600);
    }
  });
});

test('reconciles active/pending switches and retired bots, verifies WAL backup checksums, and keeps bots.db strictly untouched', async () => {
  await withOwnedTempDir('wisle-mig-legacy-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    const userDataDir = path.join(tmpDir, 'user-data');
    fs.mkdirSync(dshHome, { recursive: true });
    fs.mkdirSync(userDataDir, { recursive: true });

    // Keep writer open with wal_autocheckpoint = 0 so active WAL frames exist during read-only online backup!
    const { botsDbPath, closeWriter } = seedLegacyBotsDb(dshHome, { keepWriterOpen: true });
    try {
      const walPath = `${botsDbPath}-wal`;
      assert.equal(fs.existsSync(walPath), true, 'expected active -wal file with uncheckpointed frames');

      // Seed legacy cloud state files (including simulated secret values that MUST NOT leak into manifest)
      const secretCanary = 'sk_live_never_leak_into_manifest_99887766';
      atomicWriteFileSync(
        path.join(userDataDir, 'cloud-session.json'),
        JSON.stringify({ version: 1, serverOrigin: 'https://cloud.wisle.example', userId: 'u-1', activeSpaceId: 'space-abc', ciphertext: secretCanary }),
        { mode: 0o600 },
      );
      atomicWriteFileSync(
        path.join(userDataDir, 'cloud-devices.json'),
        JSON.stringify({ devices: [{ id: 'dev-1', deviceSecret: secretCanary }] }),
        { mode: 0o600 },
      );
      atomicWriteFileSync(
        path.join(userDataDir, 'cloud-linked-servers.json'),
        JSON.stringify({ servers: [{ serverOrigin: 'https://self.example.org' }] }),
        { mode: 0o600 },
      );
      atomicWriteFileSync(path.join(userDataDir, 'cloud-synced-secrets.seal'), Buffer.from('sealed-bytes-1'), { mode: 0o600 });

      // Seed cloud-switches/state.json covering committed, aborted, E2 unactivated cloud-to-local, and unreachable switch
      const switchStatePath = path.join(dshHome, ...SWITCH_STATE_REL.split('/'));
      fs.mkdirSync(path.dirname(switchStatePath), { recursive: true });
      atomicWriteFileSync(
        switchStatePath,
        JSON.stringify({
          specVersion: 1,
          operations: {
            'op-bot-commit': {
              operationId: 'op-bot-commit',
              spaceId: 'space-abc',
              resourceKind: 'bot',
              resourceId: 'bot-pending-commit',
              direction: 'local-to-cloud',
              state: 'PREPARED',
              sourceEpoch: 2,
              rootDigest: 'sha256:cafe02',
              updatedAtMs: 1_750_000_000_001,
            },
            'op-bot-abort': {
              operationId: 'op-bot-abort',
              spaceId: 'space-abc',
              resourceKind: 'bot',
              resourceId: 'bot-pending-abort',
              direction: 'local-to-cloud',
              state: 'FROZEN',
              sourceEpoch: 2,
              rootDigest: 'sha256:cafe03',
              updatedAtMs: 1_750_000_000_002,
            },
            'op-sess-e2': {
              operationId: 'op-sess-e2',
              spaceId: 'space-abc',
              resourceKind: 'session',
              resourceId: 'sess-c2l-crash',
              direction: 'cloud-to-local',
              state: 'COMMITTED',
              activated: false,
              sourceEpoch: 5,
              rootDigest: 'sha256:e2c210',
              updatedAtMs: 1_750_000_000_003,
            },
            'op-sess-503': {
              operationId: 'op-sess-503',
              spaceId: 'space-abc',
              resourceKind: 'session',
              resourceId: 'sess-unreachable',
              direction: 'local-to-cloud',
              state: 'FROZEN',
              sourceEpoch: 1,
              updatedAtMs: 1_750_000_000_004,
            },
          },
          freezes: {},
          workspaceBindings: {},
        }, null, 2),
        { mode: 0o600 },
      );

      // Snapshot original bots.db hash + mtime BEFORE preflight
      const dbHashBefore = hashFileSync(botsDbPath);
      const dbMtimeBefore = fs.statSync(botsDbPath).mtimeMs;
      const walHashBefore = hashFileSync(walPath);

      /** @type {string[]} */
      const fetchedUrls = [];
      /** @type {typeof fetch} */
      const mockFetch = /** @type {any} */ (async (url) => {
        const u = String(url);
        fetchedUrls.push(u);
        if (u.endsWith('/switches/op-bot-commit')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              switch: {
                operationId: 'op-bot-commit',
                state: 'COMMITTED',
                nextEpoch: 3,
                rootDigest: 'sha256:cafe02',
                placement: { activeHostKind: 'cloud-sandbox', activeHostId: 'space-abc', leaseEpoch: 3 },
                activation: { status: 'activated', botStateStatus: 'activated' },
              },
            }),
          };
        }
        if (u.endsWith('/switches/op-bot-abort')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ switch: { operationId: 'op-bot-abort', state: 'ABORTED' } }),
          };
        }
        if (u.endsWith('/switches/op-sess-e2')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              switch: {
                operationId: 'op-sess-e2',
                state: 'COMMITTED',
                nextEpoch: 6,
                activation: { status: 'not-required' },
              },
            }),
          };
        }
        return { ok: false, status: 503, json: async () => ({ error: 'unavailable' }) };
      });

      const res = await runPreV2MigrationPreflight({
        dshHome,
        userDataDir,
        fetchImpl: mockFetch,
        authProvider: () => ({ serverOrigin: 'https://cloud.wisle.example', accessToken: 'tok-test' }),
        now: () => 1_750_000_500_000,
      });

      assert.equal(res.ok, true);
      if (!res.ok) return;
      assert.equal(res.status, 'completed_legacy_inventory');
      assert.equal(res.manifest.mode, 'legacy-inventory');
      assert.equal(fetchedUrls.length, 4);

      // Verify ZERO writes / mutations to original bots.db and -wal!
      const dbHashAfter = hashFileSync(botsDbPath);
      const dbMtimeAfter = fs.statSync(botsDbPath).mtimeMs;
      const walHashAfter = hashFileSync(walPath);
      assert.deepEqual(dbHashAfter, dbHashBefore, 'bots.db bytes must remain identical');
      assert.equal(dbMtimeAfter, dbMtimeBefore, 'bots.db mtime must remain untouched');
      assert.deepEqual(walHashAfter, walHashBefore, 'bots.db-wal bytes must remain identical');

      // Verify ZERO secret canary leakage into the manifest!
      const rawManifestText = fs.readFileSync(res.manifestPath, 'utf8');
      assert.equal(rawManifestText.includes(secretCanary), false, 'manifest must never leak legacy secrets');

      // Verify every entity's terminal disposition
      const byId = new Map(res.manifest.dispositions.map((d) => [d.entityId, d]));

      // 1. Legacy retired bot -> REMOTE_OWNED with frozen snapshot metadata
      const retiredBot = byId.get('bot-retired-1');
      assert.ok(retiredBot);
      assert.equal(retiredBot.disposition, MIGRATION_DISPOSITIONS.REMOTE_OWNED);
      assert.equal(retiredBot.reason, 'legacy_retired_bot');
      assert.equal(retiredBot.leaseEpoch, 4);
      assert.equal(retiredBot.rootDigest, 'sha256:deadbeef01');
      assert.equal(retiredBot.frozenSnapshotMeta?.legacyRetired, true);
      assert.equal(retiredBot.frozenSnapshotMeta?.homeSessionId, 'bot-home-yuyu');
      assert.equal(retiredBot.frozenSnapshotMeta?.folder, 'yuyu');
      assert.deepEqual(retiredBot.frozenSnapshotMeta?.cronWatermark, {
        maxSlotAt: 1_750_000_100_000,
        maxLeaseEpoch: 4,
        claimCount: 1,
      });

      // 2. Pending bot switch reconciled COMMITTED -> REMOTE_OWNED
      const committedBot = byId.get('bot-pending-commit');
      assert.ok(committedBot);
      assert.equal(committedBot.disposition, MIGRATION_DISPOSITIONS.REMOTE_OWNED);
      assert.equal(committedBot.leaseEpoch, 3);
      assert.equal(committedBot.frozenSnapshotMeta?.v1BotStateStatus, 'activated');

      // 3. Pending bot switch reconciled ABORTED -> LOCAL_OWNED with unfreezeRequired=true
      const abortedBot = byId.get('bot-pending-abort');
      assert.ok(abortedBot);
      assert.equal(abortedBot.disposition, MIGRATION_DISPOSITIONS.LOCAL_OWNED);
      assert.equal(abortedBot.unfreezeRequired, true);

      // 4. Local active bot -> LOCAL_OWNED
      const localBot = byId.get('bot-local-active');
      assert.ok(localBot);
      assert.equal(localBot.disposition, MIGRATION_DISPOSITIONS.LOCAL_OWNED);

      // 5. E2 crash (cloud-to-local COMMITTED, local unactivated) -> PENDING_MANUAL_RECOVERY
      const e2Session = byId.get('sess-c2l-crash');
      assert.ok(e2Session);
      assert.equal(e2Session.disposition, MIGRATION_DISPOSITIONS.PENDING_MANUAL_RECOVERY);
      assert.equal(e2Session.recoveryAction, 'replay_local_activation');

      // 6. Unreachable switch -> fail-closed PENDING_MANUAL_RECOVERY
      const unreachableSession = byId.get('sess-unreachable');
      assert.ok(unreachableSession);
      assert.equal(unreachableSession.disposition, MIGRATION_DISPOSITIONS.PENDING_MANUAL_RECOVERY);
      assert.equal(unreachableSession.reason, 'http_503');

      // Verify backup integrity, WAL consistency (contains all 4 uncheckpointed bots!), and checksums
      assert.equal(res.manifest.backup.created, true);
      assert.equal(res.manifest.backup.verified, true);
      const backupDir = res.manifest.backup.backupDir;
      assert.ok(backupDir && fs.existsSync(backupDir));
      assert.equal(fs.existsSync(path.join(backupDir, CHECKSUM_MANIFEST_FILENAME)), true);

      const backupDbPath = path.join(backupDir, 'sqlite', 'bots.db');
      const checkDb = new sqlite.DatabaseSync(backupDbPath, { readOnly: true });
      try {
        const rows = checkDb.prepare('SELECT id FROM bots ORDER BY id ASC').all();
        assert.equal(rows.length, 4, 'online backup must capture all WAL-uncheckpointed rows');
      } finally {
        checkDb.close();
      }

      const verifyOk = verifyBackupChecksums(backupDir);
      assert.equal(verifyOk.ok, true);
      assert.ok(verifyOk.verifiedFiles >= 6);

      // Tampering a backed-up file must be detected by verifyBackupChecksums
      const tamperedFile = path.join(backupDir, 'legacy-files', 'userData', 'cloud-synced-secrets.seal');
      atomicWriteFileSync(tamperedFile, Buffer.from('TAMPERED!'), { mode: 0o600 });
      const verifyTampered = verifyBackupChecksums(backupDir);
      assert.equal(verifyTampered.ok, false);
      assert.equal(verifyTampered.mismatches[0]?.reason, 'sha256_mismatch');
    } finally {
      closeWriter();
    }
  });
});

test('idempotency: repeated boots do not overwrite manifest-v1.json or create duplicate backups', async () => {
  await withOwnedTempDir('wisle-mig-idem-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    fs.mkdirSync(dshHome, { recursive: true });
    seedLegacyBotsDb(dshHome);

    const first = await runPreV2MigrationPreflight({
      dshHome,
      now: () => 1_750_001_000_000,
    });
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.equal(first.idempotent, false);

    const firstRaw = fs.readFileSync(first.manifestPath, 'utf8');
    const backupsRoot = resolveMigrationPaths(dshHome).backupsRoot;
    const backupDirsAfterFirst = fs.readdirSync(backupsRoot);
    assert.equal(backupDirsAfterFirst.length, 1);

    const second = await runPreV2MigrationPreflight({
      dshHome,
      now: () => 1_750_009_000_000,
    });
    assert.equal(second.ok, true);
    if (!second.ok) return;
    assert.equal(second.status, 'already_completed');
    assert.equal(second.idempotent, true);
    assert.equal(second.manifest.idempotencyKey, first.manifest.idempotencyKey);
    assert.equal(second.manifest.generatedAt, first.manifest.generatedAt);
    assert.equal(fs.readFileSync(second.manifestPath, 'utf8'), firstRaw, 'manifest must not be rewritten on second run');
    assert.deepEqual(fs.readdirSync(backupsRoot), backupDirsAfterFirst, 'original backup dir must be preserved without duplicates');
  });
});

test('fails closed on corrupt cloud-switches/state.json without writing manifest or completion marker', async () => {
  await withOwnedTempDir('wisle-mig-corrupt-state-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    const statePath = path.join(dshHome, ...SWITCH_STATE_REL.split('/'));
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    atomicWriteFileSync(statePath, '{ "operations": [broken json', { mode: 0o600 });

    const res = await runPreV2MigrationPreflight({ dshHome });
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.equal(res.status, 'failed_closed');
    assert.equal(res.errorCode, 'CORRUPT_SWITCH_STATE');

    const paths = resolveMigrationPaths(dshHome);
    assert.equal(fs.existsSync(paths.manifestPath), false);
    assert.equal(fs.existsSync(paths.markerPath), false);
  });
});

test('fails closed on locked SQLite WAL (SQLITE_BUSY) and corrupt bots.db without mutating source or writing marker', async () => {
  await withOwnedTempDir('wisle-mig-wal-lock-', async (tmpDir) => {
    // 1. Simulated SQLITE_BUSY during online backup
    const dshHomeLocked = path.join(tmpDir, 'dsh-home-locked');
    fs.mkdirSync(dshHomeLocked, { recursive: true });
    const { botsDbPath } = seedLegacyBotsDb(dshHomeLocked);
    const hashBefore = hashFileSync(botsDbPath);

    const lockedRes = await runPreV2MigrationPreflight({
      dshHome: dshHomeLocked,
      busyTimeoutMs: 50,
      backupFn: async () => {
        const err = /** @type {Error & { errcode: number, errstr: string }} */ (new Error('database is locked'));
        err.errcode = 5;
        err.errstr = 'database is locked';
        throw err;
      },
    });
    assert.equal(lockedRes.ok, false);
    if (!lockedRes.ok) {
      assert.equal(lockedRes.status, 'failed_closed');
      assert.equal(lockedRes.errorCode, 'SQLITE_WAL_LOCKED');
    }
    assert.deepEqual(hashFileSync(botsDbPath), hashBefore);
    const lockedPaths = resolveMigrationPaths(dshHomeLocked);
    assert.equal(fs.existsSync(lockedPaths.markerPath), false);
    // Defect 3 regression: no orphan partial backup directory may remain after fail-closed backup error.
    const leftoverLockedBackups = fs.existsSync(lockedPaths.backupsRoot) ? fs.readdirSync(lockedPaths.backupsRoot) : [];
    assert.deepEqual(leftoverLockedBackups, [], 'failed SQLite backup must not leak orphan pre-v2-* backup dir');

    // 2. Real corrupt bots.db file -> SQLITE_CORRUPT fail-closed
    const dshHomeCorrupt = path.join(tmpDir, 'dsh-home-corrupt');
    const corruptDbPath = path.join(dshHomeCorrupt, ...BOTS_DB_REL.split('/'));
    fs.mkdirSync(path.dirname(corruptDbPath), { recursive: true });
    atomicWriteFileSync(corruptDbPath, Buffer.from('NOT A VALID SQLITE DATABASE FILE!!!'), { mode: 0o600 });

    const corruptRes = await runPreV2MigrationPreflight({ dshHome: dshHomeCorrupt, busyTimeoutMs: 50 });
    assert.equal(corruptRes.ok, false);
    if (!corruptRes.ok) {
      assert.equal(corruptRes.status, 'failed_closed');
      assert.equal(corruptRes.errorCode, 'SQLITE_CORRUPT');
    }
    const corruptPaths = resolveMigrationPaths(dshHomeCorrupt);
    assert.equal(fs.existsSync(corruptPaths.markerPath), false);
    const leftoverCorruptBackups = fs.existsSync(corruptPaths.backupsRoot) ? fs.readdirSync(corruptPaths.backupsRoot) : [];
    assert.deepEqual(leftoverCorruptBackups, [], 'corrupt bots.db failure must not leak orphan backup dir');
  });
});

test('stale switch ops never override retired bots or active DB freezes, and newer terminal ops win over older abandoned pending ops', async () => {
  await withOwnedTempDir('wisle-mig-reconcile-precedence-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    fs.mkdirSync(dshHome, { recursive: true });
    seedLegacyBotsDb(dshHome);

    // Seed an extra bot with active DB freeze 'op-live' not present in state.json
    const botsDbPath = path.join(dshHome, ...BOTS_DB_REL.split('/'));
    const db = new sqlite.DatabaseSync(botsDbPath);
    try {
      const now = 1_750_000_000_000;
      db.prepare('INSERT INTO bots (id, folder, name, record, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run('bot-live-freeze', 'live-freeze', 'LiveFreeze', '{}', now, now);
      db.prepare(
        'INSERT INTO bot_placement_fences (bot_id, active_host_kind, active_host_id, target_instance_id, lease_epoch, frozen_operation_id, retired, current_root_digest, snapshot_revision, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run('bot-live-freeze', 'local', 'dev-local-1', null, 3, 'op-live', 0, 'sha256:livefreeze', 5, now);
    } finally {
      db.close();
    }

    const switchStatePath = path.join(dshHome, ...SWITCH_STATE_REL.split('/'));
    fs.mkdirSync(path.dirname(switchStatePath), { recursive: true });
    atomicWriteFileSync(
      switchStatePath,
      JSON.stringify({
        specVersion: 1,
        operations: {
          // (1a) Historical ABORTED local-to-cloud op for bot-retired-1 (which is retired=1, lease_epoch=4 in bots.db!)
          'op-stale-aborted-retired': {
            operationId: 'op-stale-aborted-retired',
            spaceId: 'space-abc',
            resourceKind: 'bot',
            resourceId: 'bot-retired-1',
            direction: 'local-to-cloud',
            state: 'ABORTED',
            sourceEpoch: 1,
            updatedAtMs: 1000,
          },
          // (1b) Older terminal ABORTED local-to-cloud op 'op-old' while bots.db has active freeze 'op-live'!
          'op-old': {
            operationId: 'op-old',
            spaceId: 'space-abc',
            resourceKind: 'bot',
            resourceId: 'bot-live-freeze',
            direction: 'local-to-cloud',
            state: 'ABORTED',
            sourceEpoch: 2,
            updatedAtMs: 1500,
          },
          // (2) Older abandoned PREPARED op (epoch 1, ts 1000) vs strictly newer COMMITTED op (epoch 2 -> next 3, ts 2000)
          'op-abandoned-old': {
            operationId: 'op-abandoned-old',
            spaceId: 'space-abc',
            resourceKind: 'session',
            resourceId: 'sess-recency-1',
            direction: 'local-to-cloud',
            state: 'PREPARED',
            sourceEpoch: 1,
            updatedAtMs: 1000,
          },
          'op-committed-new': {
            operationId: 'op-committed-new',
            spaceId: 'space-abc',
            resourceKind: 'session',
            resourceId: 'sess-recency-1',
            direction: 'local-to-cloud',
            state: 'COMMITTED',
            sourceEpoch: 2,
            nextEpoch: 3,
            rootDigest: 'sha256:newercommit',
            updatedAtMs: 2000,
          },
        },
        freezes: {},
        workspaceBindings: {},
      }, null, 2),
      { mode: 0o600 },
    );

    let remoteQueries = 0;
    const res = await runPreV2MigrationPreflight({
      dshHome,
      fetchImpl: /** @type {any} */ (async () => {
        remoteQueries += 1;
        return { ok: false, status: 500, json: async () => ({}) };
      }),
      authProvider: () => ({ serverOrigin: 'https://cloud.wisle.example', accessToken: 'tok' }),
      now: () => 1_750_002_000_000,
    });

    assert.equal(res.ok, true);
    if (!res.ok) return;

    const byId = new Map(res.manifest.dispositions.map((d) => [d.entityId, d]));

    // (1a) retired=1 bot must stay REMOTE_OWNED despite older ABORTED switch in state.json
    const retiredBot = byId.get('bot-retired-1');
    assert.ok(retiredBot);
    assert.equal(retiredBot.disposition, MIGRATION_DISPOSITIONS.REMOTE_OWNED);
    assert.equal(retiredBot.reason, 'legacy_retired_bot_overrides_stale_switch');
    assert.equal(retiredBot.leaseEpoch, 4);
    assert.equal(retiredBot.frozenSnapshotMeta?.legacyRetired, true);

    // (1b) Active DB freeze 'op-live' mismatched against older 'op-old' must fail closed to PENDING_MANUAL_RECOVERY
    const liveFreezeBot = byId.get('bot-live-freeze');
    assert.ok(liveFreezeBot);
    assert.equal(liveFreezeBot.disposition, MIGRATION_DISPOSITIONS.PENDING_MANUAL_RECOVERY);
    assert.equal(liveFreezeBot.reason, 'active_db_freeze_mismatch');
    assert.equal(liveFreezeBot.operationId, 'op-live');
    assert.equal(liveFreezeBot.unfreezeRequired, false);

    // (2) Strictly newer COMMITTED op must win over older abandoned PREPARED op (and trigger 0 remote queries for stale op!)
    const recencySess = byId.get('sess-recency-1');
    assert.ok(recencySess);
    assert.equal(recencySess.disposition, MIGRATION_DISPOSITIONS.REMOTE_OWNED);
    assert.equal(recencySess.operationId, 'op-committed-new');
    assert.equal(recencySess.rootDigest, 'sha256:newercommit');
    assert.equal(remoteQueries, 0, 'abandoned older pending op must not override newer COMMITTED op');
  });
});

test('reconciler unwraps Wisle-Cloud { ok: true, data: { switch, placement, activation } } and { data: ... } envelopes', async () => {
  await withOwnedTempDir('wisle-mig-envelope-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    const switchStatePath = path.join(dshHome, ...SWITCH_STATE_REL.split('/'));
    fs.mkdirSync(path.dirname(switchStatePath), { recursive: true });
    atomicWriteFileSync(
      switchStatePath,
      JSON.stringify({
        specVersion: 1,
        operations: {
          'op-ok-data-switch': {
            operationId: 'op-ok-data-switch',
            spaceId: 'space-env',
            resourceKind: 'bot',
            resourceId: 'bot-envelope-1',
            direction: 'local-to-cloud',
            state: 'PREPARED',
            sourceEpoch: 1,
            updatedAtMs: 1000,
          },
          'op-data-flat': {
            operationId: 'op-data-flat',
            spaceId: 'space-env',
            resourceKind: 'session',
            resourceId: 'sess-envelope-2',
            direction: 'local-to-cloud',
            state: 'FROZEN',
            sourceEpoch: 2,
            updatedAtMs: 1001,
          },
        },
        freezes: {},
        workspaceBindings: {},
      }, null, 2),
      { mode: 0o600 },
    );

    const res = await runPreV2MigrationPreflight({
      dshHome,
      fetchImpl: /** @type {any} */ (async (url) => {
        const u = String(url);
        if (u.endsWith('/switches/op-ok-data-switch')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              data: {
                switch: {
                  operationId: 'op-ok-data-switch',
                  state: 'COMMITTED',
                  nextEpoch: 4,
                  rootDigest: 'sha256:envdata01',
                },
                placement: { activeHostKind: 'cloud-sandbox', activeHostId: 'space-env', leaseEpoch: 4 },
                activation: { status: 'activated', botStateStatus: 'activated' },
              },
            }),
          };
        }
        if (u.endsWith('/switches/op-data-flat')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              data: {
                operationId: 'op-data-flat',
                state: 'ABORTED',
              },
            }),
          };
        }
        return { ok: false, status: 404, json: async () => ({ ok: false }) };
      }),
      authProvider: () => ({ serverOrigin: 'https://cloud.wisle.example', accessToken: 'tok-env' }),
      now: () => 1_750_003_000_000,
    });

    assert.equal(res.ok, true);
    if (!res.ok) return;
    const byId = new Map(res.manifest.dispositions.map((d) => [d.entityId, d]));

    const envBot = byId.get('bot-envelope-1');
    assert.ok(envBot);
    assert.equal(envBot.disposition, MIGRATION_DISPOSITIONS.REMOTE_OWNED);
    assert.equal(envBot.leaseEpoch, 4);
    assert.equal(envBot.rootDigest, 'sha256:envdata01');

    const envSess = byId.get('sess-envelope-2');
    assert.ok(envSess);
    assert.equal(envSess.disposition, MIGRATION_DISPOSITIONS.LOCAL_OWNED);
    assert.equal(envSess.reason, 'reconciled_aborted_local_to_cloud');
  });
});
