'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-config-pet-ledger-'));
const electronPath = require.resolve('electron');
require.cache[electronPath] = {
  id: electronPath,
  filename: electronPath,
  loaded: true,
  exports: {
    app: {
      isPackaged: false,
      getPath: () => userData,
    },
  },
};

const {
  PET_LEDGER_VERSION,
  loadConfig,
  loadConfigReadOnly,
  saveConfig,
  publicConfig,
  configPath,
  credentialsPath,
  petLedgerPath,
  loadPetLedger,
  savePetLedger,
  flushPetLedger,
  flushPetLedgerSync,
  setSafeStorageForTests,
} = require('./config');
const { ACCOUNTING_VERSION } = require('./pet-growth');

function resetDisk() {
  try { flushPetLedgerSync(); } catch { /* ignore stale test state */ }
  fs.rmSync(userData, { recursive: true, force: true });
  fs.mkdirSync(userData, { recursive: true });
}

test.afterEach(() => {
  setSafeStorageForTests(undefined);
});

test.after(async () => {
  try { await flushPetLedger(); } catch { /* ignore teardown error */ }
  fs.rmSync(userData, { recursive: true, force: true });
});

test('publicConfig strips large pet ledger maps while keeping UI-essential aggregates', () => {
  resetDisk();
  const seen = {};
  for (let i = 0; i < 120; i += 1) {
    seen[i.toString(16).padStart(64, 'a')] = 100 + i;
  }
  const files = {};
  for (let i = 0; i < 40; i += 1) {
    files[`/sessions/ws/s-${i}/session.jsonl.zstd`] = 1024 * (i + 1);
  }
  saveConfig({
    live2dPet: {
      enabled: true,
      x: 120,
      y: 240,
      settings: { personality: 'tsundere', scale: 1.2 },
      growth: {
        accountingVersion: ACCOUNTING_VERSION,
        points: 5000,
        tokensFed: 1200,
        tokensSeen: 9000,
        baseline: 1000,
        today: { day: '2026-12-10', used: 3000 },
        food: { version: 1, source: 'magpie', available: 450, seen },
      },
      dsh: {
        day: '2026-12-10',
        activeMsToday: 120000,
        milestoneMarks: [100000],
        files,
        openTurns: { 'ws/s-1': 3 },
        dayTokens: { day: '2026-12-10', used: 3000 },
      },
    },
  });

  const full = loadConfig();
  assert.equal(Object.keys(full.live2dPet.growth.food.seen).length, 120);
  assert.equal(Object.keys(full.live2dPet.dsh.files).length, 40);

  const pub = publicConfig(full);
  assert.equal(pub.live2dPet.enabled, true);
  assert.equal(pub.live2dPet.settings.personality, 'tsundere');
  assert.equal(pub.live2dPet.settings.scale, 1.2);
  assert.equal(pub.live2dPet.growth.points, 5000);
  assert.equal(pub.live2dPet.growth.food.available, 450);
  assert.equal(Object.hasOwn(pub.live2dPet.growth.food, 'seen'), false);
  assert.equal(Object.hasOwn(pub.live2dPet.dsh, 'files'), false);
  assert.equal(Object.hasOwn(pub.live2dPet.dsh, 'openTurns'), false);
  assert.deepEqual(pub.live2dPet.dsh.dayTokens, { day: '2026-12-10', used: 3000 });
  assert.equal(JSON.stringify(pub).includes('a'.repeat(32)), false);
});

test('first migration imports legacy config.json ledger into compact versioned pet-ledger.json and strips config.json', () => {
  resetDisk();
  const key = 'b'.repeat(64);
  fs.writeFileSync(configPath(), JSON.stringify({
    workspace: userData,
    theme: 'midnight',
    customUserField: 'keep-me',
    live2dPet: {
      enabled: true,
      x: 50,
      y: 60,
      growth: {
        accountingVersion: ACCOUNTING_VERSION,
        points: 888,
        tokensFed: 300,
        tokensSeen: 1000,
        baseline: 100,
        food: { version: 1, source: 'magpie', available: 700, seen: { [key]: 1000 } },
      },
      dsh: {
        day: '2026-12-10',
        files: { '/logs/a.jsonl.zstd': 2048 },
        openTurns: { 'ws/a': 2 },
        dayTokens: { day: '2026-12-10', used: 1000 },
      },
    },
  }, null, 2), 'utf8');

  // Read-only load must see migrated view without touching disk.
  const ro = loadConfigReadOnly();
  assert.equal(ro.live2dPet.growth.points, 888);
  assert.equal(ro.live2dPet.growth.food.seen[key], 1000);
  assert.equal(ro.live2dPet.dsh.files['/logs/a.jsonl.zstd'], 2048);
  assert.equal(fs.existsSync(petLedgerPath()), false);

  // Normal load executes two-phase idempotent migration.
  const loaded = loadConfig();
  assert.equal(loaded.live2dPet.growth.points, 888);
  assert.equal(loaded.live2dPet.growth.food.seen[key], 1000);
  assert.equal(loaded.live2dPet.dsh.files['/logs/a.jsonl.zstd'], 2048);
  assert.equal(loaded.customUserField, 'keep-me');

  // pet-ledger.json is compact JSON with version + commit marker.
  const ledgerRaw = fs.readFileSync(petLedgerPath(), 'utf8');
  assert.equal(ledgerRaw.includes('\n'), false, 'pet-ledger.json must be compact JSON');
  const ledger = JSON.parse(ledgerRaw);
  assert.equal(ledger.version, PET_LEDGER_VERSION);
  assert.equal(ledger.committed, true);
  assert.equal(ledger.growth.points, 888);
  assert.equal(ledger.growth.food.seen[key], 1000);
  assert.equal(ledger.dsh.files['/logs/a.jsonl.zstd'], 2048);

  // config.json no longer carries growth/dsh ledgers, but preserves user fields.
  const storedConfig = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  assert.equal(Object.hasOwn(storedConfig.live2dPet, 'growth'), false);
  assert.equal(Object.hasOwn(storedConfig.live2dPet, 'dsh'), false);
  assert.equal(storedConfig.live2dPet.enabled, true);
  assert.equal(storedConfig.live2dPet.x, 50);
  assert.equal(storedConfig.customUserField, 'keep-me');
});

test('interrupted migration restart resumes safely and NEVER overwrites newer v2 growth or cursors with stale config.json', () => {
  resetDisk();
  const oldKey = 'c'.repeat(64);
  const newKey = 'd'.repeat(64);
  // Simulate crash after v2 ledger was committed AND later accumulated new v2 progress,
  // while legacy config.json still holds stale pre-migration growth + dsh cursors.
  fs.mkdirSync(path.dirname(petLedgerPath()), { recursive: true });
  fs.writeFileSync(petLedgerPath(), JSON.stringify({
    version: PET_LEDGER_VERSION,
    committed: true,
    revision: 5,
    growth: {
      accountingVersion: ACCOUNTING_VERSION,
      points: 99999,
      tokensFed: 50000,
      tokensSeen: 120000,
      baseline: 1000,
      today: { day: '2026-12-10', used: 20000 },
      food: { version: 1, source: 'magpie', available: 12345, seen: { [newKey]: 120000 } },
    },
    dsh: {
      day: '2026-12-10',
      files: { '/logs/v2-active.jsonl.zstd': 8192 },
      openTurns: { 'ws/v2': 4 },
      dayTokens: { day: '2026-12-10', used: 20000 },
    },
  }), 'utf8');

  fs.writeFileSync(configPath(), JSON.stringify({
    workspace: userData,
    live2dPet: {
      enabled: true,
      growth: {
        points: 10,
        food: { version: 1, source: 'magpie', available: 5, seen: { [oldKey]: 10 } },
      },
      dsh: {
        files: { '/logs/stale-v1.jsonl.zstd': 128 },
      },
    },
  }), 'utf8');

  const loaded = loadConfig();
  assert.equal(loaded.live2dPet.growth.points, 99999);
  assert.equal(loaded.live2dPet.growth.food.available, 12345);
  assert.equal(loaded.live2dPet.growth.food.seen[newKey], 120000);
  assert.equal(loaded.live2dPet.growth.food.seen[oldKey], undefined);
  assert.equal(loaded.live2dPet.dsh.files['/logs/v2-active.jsonl.zstd'], 8192);
  assert.equal(loaded.live2dPet.dsh.files['/logs/stale-v1.jsonl.zstd'], undefined);

  // Stale legacy fields in config.json were idempotently cleaned up.
  const cleanedConfig = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  assert.equal(Object.hasOwn(cleanedConfig.live2dPet, 'growth'), false);
  assert.equal(Object.hasOwn(cleanedConfig.live2dPet, 'dsh'), false);

  // Repeated restart reads remain identical.
  const reloaded = loadConfig();
  assert.equal(reloaded.live2dPet.growth.points, 99999);
  assert.equal(reloaded.live2dPet.dsh.files['/logs/v2-active.jsonl.zstd'], 8192);
});

test('migration cleanup preserves unmigrated legacy credentials in config.json while credentials.json is unreadable', () => {
  resetDisk();
  setSafeStorageForTests({
    isEncryptionAvailable: () => false,
    encryptString: (t) => Buffer.from(t),
    decryptString: (b) => b.toString('utf8'),
  });
  const key = 'e'.repeat(64);
  fs.writeFileSync(configPath(), JSON.stringify({
    workspace: userData,
    apiKey: 'sk-only-copy',
    githubToken: 'ghp-only-copy',
    live2dPet: {
      enabled: true,
      growth: {
        accountingVersion: ACCOUNTING_VERSION,
        points: 321,
        food: { version: 1, source: 'sessions', available: 10, seen: { [key]: 321 } },
      },
      dsh: { files: { '/logs/s.jsonl.zstd': 512 } },
    },
  }), 'utf8');
  fs.writeFileSync(credentialsPath(), 'corrupt-credentials-not-json', 'utf8');

  const loaded = loadConfig();
  assert.equal(loaded.apiKey, 'sk-only-copy');
  assert.equal(loaded.githubToken, 'ghp-only-copy');
  assert.equal(loaded.live2dPet.growth.points, 321);

  // Ledger migrated cleanly, config.json stripped growth/dsh, AND legacy plaintext creds survived.
  const rawConfig = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  assert.equal(Object.hasOwn(rawConfig.live2dPet, 'growth'), false);
  assert.equal(Object.hasOwn(rawConfig.live2dPet, 'dsh'), false);
  assert.equal(rawConfig.apiKey, 'sk-only-copy');
  assert.equal(rawConfig.githubToken, 'ghp-only-copy');

  // Once credentials.json is readable again, normal save migrates credentials out of config.json.
  fs.rmSync(credentialsPath());
  saveConfig({ theme: 'midnight' });
  const finalConfig = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  assert.equal(Object.hasOwn(finalConfig, 'apiKey'), false);
  assert.equal(Object.hasOwn(finalConfig, 'githubToken'), false);
  assert.equal(loadConfig().apiKey, 'sk-only-copy');
  assert.equal(loadConfig().live2dPet.growth.points, 321);
});

test('savePetLedger coalesces rapid debounced writes into one compact atomic write and supports sync/async flush', async () => {
  resetDisk();
  saveConfig({ workspace: userData, live2dPet: { enabled: true } });

  let ledgerWrites = 0;
  let configWrites = 0;
  const origOpen = fs.promises.open;
  fs.promises.open = async (target, ...args) => {
    if (String(target).includes('pet-ledger.json')) ledgerWrites += 1;
    if (String(target).includes('config.json')) configWrites += 1;
    return origOpen(target, ...args);
  };
  try {
    const key1 = '1'.repeat(64);
    const key2 = '2'.repeat(64);
    const p1 = savePetLedger({
      growth: { accountingVersion: ACCOUNTING_VERSION, points: 10, food: { version: 1, source: 'magpie', available: 10, seen: { [key1]: 10 } } },
    }, { debounceMs: 40 });
    const p2 = savePetLedger({
      dsh: { day: '2026-12-10', files: { '/a.jsonl.zstd': 100 }, dayTokens: { day: '2026-12-10', used: 10 } },
    }, { debounceMs: 40 });
    const p3 = savePetLedger({
      growth: { accountingVersion: ACCOUNTING_VERSION, points: 25, food: { version: 1, source: 'magpie', available: 25, seen: { [key1]: 10, [key2]: 15 } } },
    }, { debounceMs: 40 });

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(ledgerWrites, 1, 'three updates inside debounce window coalesce into one atomic write');
    assert.equal(configWrites, 0, 'ledger writes must not rewrite config.json');
    assert.equal(r1.growth.points, 25);
    assert.equal(r2.dsh.files['/a.jsonl.zstd'], 100);
    assert.equal(r3.growth.food.seen[key2], 15);
  } finally {
    fs.promises.open = origOpen;
  }

  // Test immediate sync flush while a debounced write is pending.
  const pending = savePetLedger({
    dsh: { day: '2026-12-10', files: { '/b.jsonl.zstd': 555 }, dayTokens: { day: '2026-12-10', used: 99 } },
  }, { debounceMs: 5000 });
  flushPetLedgerSync();
  const flushed = await pending;
  assert.equal(flushed.dsh.files['/b.jsonl.zstd'], 555);
  const disk = JSON.parse(fs.readFileSync(petLedgerPath(), 'utf8'));
  assert.equal(disk.dsh.files['/b.jsonl.zstd'], 555);
  assert.equal(loadPetLedger({ fresh: true }).dsh.files['/b.jsonl.zstd'], 555);
});

test('unreadable pet-ledger.json fails closed on ledger writes without clobbering', async () => {
  resetDisk();
  fs.mkdirSync(petLedgerPath(), { recursive: true });
  await assert.rejects(
    savePetLedger({ growth: { points: 5 } }, { immediate: true }),
    /桌宠账本文件暂时无法读取/,
  );
  assert.equal(fs.statSync(petLedgerPath()).isDirectory(), true);
});

test('sync flushSync superseding a queued async write never rewinds disk or cache', async () => {
  resetDisk();
  saveConfig({ workspace: userData, live2dPet: { enabled: true } });

  const p1 = savePetLedger({ growth: { accountingVersion: ACCOUNTING_VERSION, points: 100 } }, { immediate: true });
  const p2 = savePetLedger({ growth: { accountingVersion: ACCOUNTING_VERSION, points: 999 } }, { debounceMs: 5000 });
  const syncWritten = flushPetLedgerSync();
  assert.equal(syncWritten.growth.points, 999);
  assert.ok(syncWritten.revision >= 2);

  await Promise.all([p1, p2, flushPetLedger()]);

  const disk = JSON.parse(fs.readFileSync(petLedgerPath(), 'utf8'));
  const mem = loadPetLedger();
  assert.equal(disk.growth.points, 999);
  assert.equal(disk.revision, syncWritten.revision);
  assert.equal(mem.growth.points, 999);
  assert.equal(mem.revision, syncWritten.revision);
});

test('mid-flight async atomicWriteFile overtaken by flushSync reconciles back to latest revision', async () => {
  resetDisk();
  saveConfig({ workspace: userData, live2dPet: { enabled: true } });

  const origRename = fs.promises.rename;
  let injectedSync = false;
  let syncWritten = null;
  let p2 = null;
  fs.promises.rename = async (from, to) => {
    if (!injectedSync && String(to) === petLedgerPath()) {
      injectedSync = true;
      p2 = savePetLedger({ growth: { accountingVersion: ACCOUNTING_VERSION, points: 888 } }, { debounceMs: 5000 });
      syncWritten = flushPetLedgerSync();
    }
    return origRename.call(fs.promises, from, to);
  };
  try {
    const p1 = savePetLedger({ growth: { accountingVersion: ACCOUNTING_VERSION, points: 100 } }, { immediate: true });
    await p1;
    await p2;
    await flushPetLedger();
  } finally {
    fs.promises.rename = origRename;
  }

  assert.equal(injectedSync, true);
  assert.ok(syncWritten && syncWritten.revision >= 2);
  const disk = JSON.parse(fs.readFileSync(petLedgerPath(), 'utf8'));
  const mem = loadPetLedger();
  assert.equal(disk.growth.points, 888);
  assert.equal(disk.revision, syncWritten.revision);
  assert.equal(mem.growth.points, 888);
  assert.equal(mem.revision, syncWritten.revision);
  assert.equal(loadConfig().live2dPet.growth.points, 888);
});

test('saveConfig commitSync during in-flight async write advances revision monotonically and is never reverted', async () => {
  resetDisk();
  saveConfig({ workspace: userData, live2dPet: { enabled: true } });

  const p1 = savePetLedger({ growth: { accountingVersion: ACCOUNTING_VERSION, points: 100 } }, { immediate: true });
  saveConfig({
    live2dPet: {
      enabled: true,
      growth: { accountingVersion: ACCOUNTING_VERSION, points: 777 },
    },
  });
  await Promise.all([p1, flushPetLedger()]);

  const disk = JSON.parse(fs.readFileSync(petLedgerPath(), 'utf8'));
  const mem = loadPetLedger();
  assert.equal(disk.growth.points, 777);
  assert.ok(disk.revision >= 2, `expected monotonic revision >= 2, got ${disk.revision}`);
  assert.equal(mem.growth.points, 777);
  assert.equal(mem.revision, disk.revision);
  assert.equal(loadConfig().live2dPet.growth.points, 777);
});
