'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sqlite = require('node:sqlite');
const test = require('node:test');

const { runPreV2MigrationPreflight } = require('./index');
const { verifyBackupChecksums } = require('./sqlite-wal-backup');
const { createDaemonPlacementBridge } = require('../daemon-placement-bridge');
const {
  createManifestImporter,
  readV2WriteWatermark,
} = require('./manifest-importer');

/** @type {string[]} */
const tempDirs = [];
test.after(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(/** @type {string} */ (tempDirs.pop()), { recursive: true, force: true });
  }
});

function makeTempDir(prefix = 'wisle-stage45-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * Seed a realistic legacy `<dshHome>` with `data/bots/bots.db` and `cloud-switches/state.json`.
 * @param {string} dshHome
 */
function seedLegacyFixture(dshHome) {
  const botsDir = path.join(dshHome, 'data', 'bots');
  fs.mkdirSync(botsDir, { recursive: true });
  const botsDbPath = path.join(botsDir, 'bots.db');
  const db = new sqlite.DatabaseSync(botsDbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE bots (
      id TEXT PRIMARY KEY,
      folder TEXT,
      name TEXT,
      record TEXT,
      updated_at INTEGER
    );
    CREATE TABLE bot_placement_fences (
      bot_id TEXT PRIMARY KEY,
      active_host_kind TEXT,
      active_host_id TEXT,
      target_instance_id TEXT,
      lease_epoch INTEGER,
      frozen_operation_id TEXT,
      retired INTEGER,
      current_root_digest TEXT,
      snapshot_revision INTEGER,
      updated_at INTEGER
    );
    INSERT INTO bots (id, folder, name, record, updated_at)
    VALUES ('bot-yuyu', 'yuyu', '鱼鱼', '{}', 1700000000000);
    INSERT INTO bot_placement_fences (
      bot_id, active_host_kind, active_host_id, target_instance_id, lease_epoch,
      frozen_operation_id, retired, current_root_digest, snapshot_revision, updated_at
    )
    VALUES ('bot-yuyu', 'cloud', 'space-1', 'inst-1', 4, NULL, 1, NULL, 1, 1700000000000);
  `);
  db.close();

  const switchesDir = path.join(dshHome, 'cloud-switches');
  fs.mkdirSync(switchesDir, { recursive: true });
  fs.writeFileSync(
    path.join(switchesDir, 'state.json'),
    JSON.stringify({ operations: {}, freezes: {} }),
    'utf8',
  );
  return { botsDbPath };
}

test('Stage 4.5 manifest importer verifies backup checksums, imports via daemon idempotently, and preserves downgrade backup', async () => {
  const dshHome = makeTempDir('imp-ok-');
  const { botsDbPath } = seedLegacyFixture(dshHome);
  const originalBotsDbBytes = fs.readFileSync(botsDbPath);

  // Run Stage 0.5a preflight to produce manifest-v1.json + verified backup
  const preflight = await runPreV2MigrationPreflight({ dshHome });
  assert.equal(preflight.ok, true);
  assert.equal(preflight.status, 'completed_legacy_inventory');
  const backupDir = preflight.manifest.downgradePreservation.backupDir;
  assert.ok(backupDir && fs.existsSync(backupDir));

  /** @type {Array<{ method: string, params: Record<string, unknown> }>} */
  const daemonCalls = [];
  const daemonBridge = createDaemonPlacementBridge({
    rpcTransport: async (method, params) => {
      daemonCalls.push({ method, params });
      return {
        ok: true, manifestSha256: params.manifestSha256, idempotencyKey: params.idempotencyKey,
        importedDispositions: Array.isArray(params.dispositions) ? params.dispositions.length : 0,
      };
    },
  });

  const importer = createManifestImporter({ dshHome, daemonBridge });
  const [first, simultaneous] = await Promise.all([importer.importManifestIfPresent(), importer.importManifestIfPresent()]);
  assert.deepEqual(simultaneous, first);
  assert.equal(first.ok, true);
  assert.equal(first.status, 'imported');
  assert.equal(first.idempotent, false);
  assert.equal(first.preservedBackupDir, backupDir);
  assert.equal(daemonCalls.length, 1);
  assert.equal(daemonCalls[0].method, 'importMigrationManifest');

  // Idempotent second run must short-circuit without calling daemon again
  const second = await importer.importManifestIfPresent();
  assert.equal(second.ok, true);
  assert.equal(second.status, 'already_imported');
  assert.equal(second.idempotent, true);
  assert.equal(daemonCalls.length, 1);

  // Original bots.db untouched & downgrade backup checksums still 100% valid!
  assert.deepEqual(fs.readFileSync(botsDbPath), originalBotsDbBytes, 'main process must NEVER mutate bots.db');
  const check = verifyBackupChecksums(backupDir);
  assert.equal(check.ok, true);

  // Record v2 write watermark for downgrade protection (R2-B5)
  assert.equal(readV2WriteWatermark(dshHome), null);
  const wm = importer.recordV2Write('transfer_completed', 'op-1');
  assert.equal(wm.writeCount, 1);
  assert.equal(wm.lastOpId, 'op-1');
  assert.equal(importer.getStatus().hasV2Writes, true);
});

test('Stage 4.5 manifest importer fails closed when any backup file checksum is tampered', async () => {
  const dshHome = makeTempDir('imp-tamper-');
  seedLegacyFixture(dshHome);

  const preflight = await runPreV2MigrationPreflight({ dshHome });
  assert.equal(preflight.ok, true);
  const backupDir = /** @type {string} */ (preflight.manifest.downgradePreservation.backupDir);
  assert.ok(backupDir);

  // Tamper one backed-up file
  const tamperedFile = path.join(backupDir, 'sqlite', 'bots.db');
  fs.appendFileSync(tamperedFile, Buffer.from('CORRUPT'));

  let daemonCalls = 0;
  const daemonBridge = createDaemonPlacementBridge({
    rpcTransport: async () => {
      daemonCalls += 1;
      return { ok: true };
    },
  });

  const importer = createManifestImporter({ dshHome, daemonBridge });
  await assert.rejects(
    () => importer.importManifestIfPresent(),
    { code: 'BACKUP_CHECKSUM_VERIFICATION_FAILED' },
  );
  assert.equal(daemonCalls, 0, 'daemon must NOT be invoked when backup checksum verification fails');
  assert.equal(importer.getStatus().imported, false);
});

test('Stage 4.5 manifest importer cleanly returns no_manifest on clean install without manifest-v1.json', async () => {
  const dshHome = makeTempDir('imp-clean-');
  const daemonBridge = createDaemonPlacementBridge({
    rpcTransport: async () => ({ ok: true }),
  });
  const importer = createManifestImporter({ dshHome, daemonBridge });
  const res = await importer.importManifestIfPresent();
  assert.equal(res.ok, true);
  assert.equal(res.status, 'no_manifest');
});

test('P0-4: Stage 4.5 manifest importer fails CLOSED on tampered/incomplete manifest and dual-tampered checksums.json', async () => {
  // Case 1: Tampered manifest-v1.json (marker SHA mismatch) MUST fail closed, NEVER return no_manifest!
  const home1 = makeTempDir('imp-tamper-manifest-');
  seedLegacyFixture(home1);
  const pf1 = await runPreV2MigrationPreflight({ dshHome: home1 });
  assert.equal(pf1.ok, true);
  fs.appendFileSync(pf1.manifestPath, '\n ');

  let daemonCalls = 0;
  const daemonBridge = createDaemonPlacementBridge({
    rpcTransport: async () => { daemonCalls += 1; return { ok: true }; },
  });
  const imp1 = createManifestImporter({ dshHome: home1, daemonBridge });
  await assert.rejects(() => imp1.importManifestIfPresent(), { code: 'MANIFEST_INTEGRITY_FAILED' });
  assert.equal(daemonCalls, 0);

  // Case 2: Incomplete state (manifest exists without marker) MUST fail closed!
  const home2 = makeTempDir('imp-incomplete-');
  seedLegacyFixture(home2);
  const pf2 = await runPreV2MigrationPreflight({ dshHome: home2 });
  assert.equal(pf2.ok, true);
  fs.rmSync(pf2.markerPath);
  const imp2 = createManifestImporter({ dshHome: home2, daemonBridge });
  await assert.rejects(() => imp2.importManifestIfPresent(), { code: 'MANIFEST_INTEGRITY_FAILED' });

  // Case 3: Dual tampering of BOTH bots.db AND checksums.json inside backupDir MUST be caught against manifest.backup.files!
  const home3 = makeTempDir('imp-dual-tamper-');
  seedLegacyFixture(home3);
  const pf3 = await runPreV2MigrationPreflight({ dshHome: home3 });
  assert.equal(pf3.ok, true);
  const backupDir = /** @type {string} */ (pf3.manifest.downgradePreservation.backupDir);
  const backedUpDb = path.join(backupDir, 'sqlite', 'bots.db');
  fs.appendFileSync(backedUpDb, Buffer.from('DUAL_TAMPER'));
  const checksumPath = path.join(backupDir, 'checksums.json');
  const cs = JSON.parse(fs.readFileSync(checksumPath, 'utf8'));
  const newBytes = fs.readFileSync(backedUpDb);
  const newSha = require('node:crypto').createHash('sha256').update(newBytes).digest('hex');
  for (const f of cs.files) {
    if (f.relPath === 'sqlite/bots.db') {
      f.sha256 = newSha;
      f.bytes = newBytes.length;
    }
  }
  fs.writeFileSync(checksumPath, JSON.stringify(cs, null, 2), 'utf8');

  const imp3 = createManifestImporter({ dshHome: home3, daemonBridge });
  await assert.rejects(() => imp3.importManifestIfPresent(), { code: 'BACKUP_CHECKSUM_VERIFICATION_FAILED' });
  assert.equal(daemonCalls, 0);
});

test('a stale daemon receipt cannot mark an inventory complete and a retry verifies the original backup', async () => {
  const dshHome = makeTempDir('imp-wrong-receipt-');
  seedLegacyFixture(dshHome);
  const preflight = await runPreV2MigrationPreflight({ dshHome });
  assert.ok(preflight.ok);
  let replies = 0;
  const daemonBridge = createDaemonPlacementBridge({
    rpcTransport: async (_method, params) => ({
      ok: true, idempotencyKey: params.idempotencyKey,
      manifestSha256: replies++ === 0 ? '0'.repeat(64) : params.manifestSha256,
      importedDispositions: params.dispositions.length,
    }),
  });
  const importer = createManifestImporter({ dshHome, daemonBridge });
  await assert.rejects(importer.importManifestIfPresent(), { code: 'DAEMON_MANIFEST_IMPORT_FAILED' });
  assert.equal(importer.getStatus().imported, false);
  assert.equal((await importer.importManifestIfPresent()).status, 'imported');
  assert.equal(replies, 2);
});
