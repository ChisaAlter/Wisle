'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { withOwnedTempDir } = require('../../shared/fs-safe');
const { createCloudDeviceStore, DEVICE_STATES } = require('./device-store');

function createFakeSafeStorage({ available = true } = {}) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (text) => Buffer.from(`dpapi:${text}`, 'utf8'),
    decryptString: (buffer) => {
      const raw = buffer.toString('utf8');
      if (!raw.startsWith('dpapi:')) {
        throw new Error('corrupt ciphertext');
      }
      return raw.slice('dpapi:'.length);
    },
  };
}

test('isolates device credentials physically by (serverOrigin, spaceId) with no plaintext secret on disk', async () => {
  await withOwnedTempDir('wisle-device-iso-', async (dir) => {
    const store = createCloudDeviceStore({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage(),
      now: () => 1_796_100_000_000,
    });

    const a1 = store.savePairing({
      serverOrigin: 'https://cloud.wisle.ai/',
      spaceId: 'spc_alpha',
      userId: 'usr_alice',
      serverId: 'srv_official',
      deviceId: 'dev_alpha_1',
      deviceSecret: 'dsec_alpha_secret',
    });
    const a2 = store.savePairing({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_beta',
      userId: 'usr_alice',
      serverId: 'srv_official',
      deviceId: 'dev_beta_1',
      deviceSecret: 'dsec_beta_secret',
    });
    const b1 = store.savePairing({
      serverOrigin: 'http://127.0.0.1:8787',
      spaceId: 'spc_alpha',
      userId: 'usr_alice',
      serverId: 'srv_selfhost',
      deviceId: 'dev_self_1',
      deviceSecret: 'dsec_self_secret',
    });

    assert.equal(a1.state, DEVICE_STATES.ACTIVE);
    assert.equal(a1.deviceSecret, 'dsec_alpha_secret');
    assert.equal(a2.deviceSecret, 'dsec_beta_secret');
    assert.equal(b1.deviceSecret, 'dsec_self_secret');

    const raw = fs.readFileSync(store.devicesFilePath, 'utf8');
    assert.doesNotMatch(raw, /dsec_alpha_secret/);
    assert.doesNotMatch(raw, /dsec_beta_secret/);
    assert.doesNotMatch(raw, /dsec_self_secret/);

    // Verify cross-slot ciphertext transplant fails closed as broken.
    const doc = JSON.parse(raw);
    const keys = Object.keys(doc.slots);
    assert.equal(keys.length, 3);
    const alphaKey = keys.find((k) => doc.slots[k].spaceId === 'spc_alpha' && doc.slots[k].serverOrigin === 'https://cloud.wisle.ai');
    const betaKey = keys.find((k) => doc.slots[k].spaceId === 'spc_beta');
    doc.slots[betaKey].ciphertext = doc.slots[alphaKey].ciphertext;
    fs.writeFileSync(store.devicesFilePath, JSON.stringify(doc, null, 2), 'utf8');

    const tampered = store.getDeviceState({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_beta',
      currentUserId: 'usr_alice',
    });
    assert.equal(tampered.state, DEVICE_STATES.BROKEN);
    assert.equal(tampered.reason, 'binding-mismatch');
    assert.equal(tampered.deviceSecret, null);
    assert.equal(tampered.canConnect, false);
  });
});

test('logout marks signed-out without deleting pairing and same-user login restores seamlessly', async () => {
  await withOwnedTempDir('wisle-device-signout-', async (dir) => {
    const store = createCloudDeviceStore({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage(),
    });

    store.savePairing({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_1',
      userId: 'usr_alice',
      deviceId: 'dev_1',
      deviceSecret: 'dsec_1',
    });

    const signedOut = store.markSignedOut({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_1',
    });
    assert.equal(signedOut.state, DEVICE_STATES.SIGNED_OUT);
    assert.equal(signedOut.deviceId, 'dev_1');
    assert.equal(signedOut.deviceSecret, null);
    assert.equal(signedOut.canConnect, false);

    // Same user logs back in -> seamless restore without re-registration.
    const resumed = store.reconcileSession({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_1',
      userId: 'usr_alice',
    });
    assert.equal(resumed.state, DEVICE_STATES.ACTIVE);
    assert.equal(resumed.deviceId, 'dev_1');
    assert.equal(resumed.deviceSecret, 'dsec_1');
    assert.equal(resumed.canConnect, true);
  });
});

test('different user login marks foreign and blocks until explicit replacement confirmation', async () => {
  await withOwnedTempDir('wisle-device-foreign-', async (dir) => {
    const store = createCloudDeviceStore({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage(),
    });

    store.savePairing({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_1',
      userId: 'usr_alice',
      deviceId: 'dev_alice',
      deviceSecret: 'dsec_alice',
    });

    const foreign = store.reconcileSession({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_1',
      userId: 'usr_bob',
    });
    assert.equal(foreign.state, DEVICE_STATES.FOREIGN);
    assert.equal(foreign.ownerUserId, 'usr_alice');
    assert.equal(foreign.foreignUserId, 'usr_bob');
    assert.equal(foreign.deviceSecret, null);
    assert.equal(foreign.canConnect, false);

    // Silent savePairing by Bob must fail.
    assert.throws(
      () => store.savePairing({
        serverOrigin: 'https://cloud.wisle.ai',
        spaceId: 'spc_1',
        userId: 'usr_bob',
        deviceSecret: 'dsec_bob_hijack',
      }),
      (err) => err.code === 'DEVICE_FOREIGN',
    );

    // Unconfirmed replace must fail.
    await assert.rejects(
      () => store.confirmReplaceForeign({
        serverOrigin: 'https://cloud.wisle.ai',
        spaceId: 'spc_1',
        newUserId: 'usr_bob',
        confirmed: false,
      }),
      (err) => err.code === 'CONFIRMATION_REQUIRED',
    );

    // Confirmed replacement retires dev_alice into tombstones and registers Bob's fresh device.
    const replaced = await store.confirmReplaceForeign({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_1',
      newUserId: 'usr_bob',
      confirmed: true,
      registerDevice: async ({ deviceId }) => ({
        deviceId,
        deviceSecret: 'dsec_bob_new',
        serverId: 'srv_1',
      }),
    });
    assert.equal(replaced.state, DEVICE_STATES.ACTIVE);
    assert.equal(replaced.userId, 'usr_bob');
    assert.notEqual(replaced.deviceId, 'dev_alice');
    assert.equal(replaced.deviceSecret, 'dsec_bob_new');

    const idsDoc = JSON.parse(fs.readFileSync(store.deviceIdsFilePath, 'utf8'));
    assert.equal(idsDoc.tombstonedDeviceIds.dev_alice.reason, 'foreign-replaced');
  });
});

test('supports tombstone (revoked and second-factor), orphaned, broken, and stopped (update-required)', async () => {
  await withOwnedTempDir('wisle-device-6states-', async (dir) => {
    const store = createCloudDeviceStore({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage(),
    });

    store.savePairing({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_stopped',
      userId: 'usr_alice',
      deviceId: 'dev_stopped',
      deviceSecret: 'dsec_stopped',
    });
    const stopped = store.markStopped({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_stopped',
      reason: 'update-required',
      minClientVersion: '0.5.0',
    });
    assert.equal(stopped.state, DEVICE_STATES.STOPPED);
    assert.equal(stopped.reason, 'update-required');
    assert.equal(stopped.minClientVersion, '0.5.0');
    assert.equal(stopped.canConnect, false);

    // Old client stays stopped.
    const stillOld = store.reconcileSession({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_stopped',
      userId: 'usr_alice',
      clientVersion: '0.4.9',
    });
    assert.equal(stillOld.state, DEVICE_STATES.STOPPED);

    // Updated client recovers to active.
    const upgraded = store.reconcileSession({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_stopped',
      userId: 'usr_alice',
      clientVersion: '0.5.0',
    });
    assert.equal(upgraded.state, DEVICE_STATES.ACTIVE);
    assert.equal(upgraded.deviceSecret, 'dsec_stopped');

    // Orphaned state
    store.savePairing({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_orphan',
      userId: 'usr_alice',
      deviceId: 'dev_orphan',
      deviceSecret: 'dsec_orphan',
    });
    const orphaned = store.markOrphaned({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_orphan',
      reason: 'device-not-found',
    });
    assert.equal(orphaned.state, DEVICE_STATES.ORPHANED);
    assert.equal(orphaned.canConnect, false);

    // Broken state when keychain becomes unavailable (never plaintext)
    const lockedStore = createCloudDeviceStore({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage({ available: false }),
    });
    const broken = lockedStore.getDeviceState({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_stopped',
      currentUserId: 'usr_alice',
    });
    assert.equal(broken.state, DEVICE_STATES.BROKEN);
    assert.equal(broken.reason, 'keychain-unavailable');
    assert.equal(broken.deviceSecret, null);

    // Tombstone with second-factor and revoked
    const tomb2fa = store.markTombstone({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_stopped',
      reason: 'second-factor',
    });
    assert.equal(tomb2fa.state, DEVICE_STATES.TOMBSTONE);
    assert.equal(tomb2fa.reason, 'second-factor');
    assert.equal(tomb2fa.deviceSecret, null);

    // Tombstone cannot be downgraded to signed-out, orphaned, or stopped.
    store.markSignedOut({ serverOrigin: 'https://cloud.wisle.ai', spaceId: 'spc_stopped' });
    store.markOrphaned({ serverOrigin: 'https://cloud.wisle.ai', spaceId: 'spc_stopped' });
    store.markStopped({ serverOrigin: 'https://cloud.wisle.ai', spaceId: 'spc_stopped', reason: 'stopped' });
    const stillTomb = store.getDeviceState({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_stopped',
      currentUserId: 'usr_alice',
    });
    assert.equal(stillTomb.state, DEVICE_STATES.TOMBSTONE);
    assert.equal(stillTomb.reason, 'second-factor');
  });
});

test('healMissingToken self-heals missing secret while strictly refusing to bypass tombstone', async () => {
  await withOwnedTempDir('wisle-device-heal-', async (dir) => {
    const store = createCloudDeviceStore({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage(),
    });

    // Case 1: deviceId exists in cloud-device-ids.json, secret missing in cloud-devices.json
    const { deviceId: assignedId } = store.getOrCreateDeviceId({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_heal',
    });
    const beforeHeal = store.getDeviceState({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_heal',
      currentUserId: 'usr_alice',
    });
    assert.equal(beforeHeal.state, DEVICE_STATES.UNPAIRED);
    assert.equal(beforeHeal.needsTokenHeal, true);

    let registerCalls = 0;
    const healed = await store.healMissingToken({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_heal',
      userId: 'usr_alice',
      serverId: 'srv_1',
      registerDevice: async ({ deviceId }) => {
        registerCalls += 1;
        assert.equal(deviceId, assignedId);
        return { deviceId, deviceSecret: 'dsec_healed', serverId: 'srv_1' };
      },
    });
    assert.equal(healed.healed, true);
    assert.equal(healed.state, DEVICE_STATES.ACTIVE);
    assert.equal(registerCalls, 1);
    assert.equal(
      store.getDeviceState({ serverOrigin: 'https://cloud.wisle.ai', spaceId: 'spc_heal', currentUserId: 'usr_alice' }).deviceSecret,
      'dsec_healed',
    );

    // Case 2: tombstoned slot must NEVER be healed or bypassed even if registerDevice is provided
    store.markTombstone({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_heal',
      reason: 'revoked',
    });
    let bypassAttempted = false;
    const blocked = await store.healMissingToken({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_heal',
      userId: 'usr_alice',
      registerDevice: async () => {
        bypassAttempted = true;
        return { deviceSecret: 'dsec_should_never_happen' };
      },
    });
    assert.equal(blocked.healed, false);
    assert.equal(blocked.state, DEVICE_STATES.TOMBSTONE);
    assert.equal(blocked.reason, 'revoked');
    assert.equal(blocked.blockedByTombstone, true);
    assert.equal(bypassAttempted, false);

    // Even if cloud-devices.json were deleted, cloud-device-ids.json tombstone still blocks healing!
    fs.rmSync(store.devicesFilePath);
    const stillBlocked = await store.healMissingToken({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_heal',
      userId: 'usr_alice',
      registerDevice: async () => {
        bypassAttempted = true;
        return { deviceSecret: 'dsec_should_never_happen' };
      },
    });
    assert.equal(stillBlocked.healed, false);
    assert.equal(stillBlocked.state, DEVICE_STATES.TOMBSTONE);
    assert.equal(stillBlocked.blockedByTombstone, true);
    assert.equal(bypassAttempted, false);

    // Explicit re-pair after tombstone requires confirmation and mints a fresh deviceId.
    const repaired = await store.rePairAfterTombstone({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_heal',
      userId: 'usr_alice',
      confirmed: true,
      registerDevice: async ({ deviceId }) => ({ deviceId, deviceSecret: 'dsec_fresh' }),
    });
    assert.equal(repaired.state, DEVICE_STATES.ACTIVE);
    assert.notEqual(repaired.deviceId, assignedId);
    assert.equal(repaired.deviceSecret, 'dsec_fresh');
  });
});

test('healMissingToken handles missing ciphertext, server revocation/update errors, and refuses keychain-unavailable', async () => {
  await withOwnedTempDir('wisle-device-heal-edge-', async (dir) => {
    const store = createCloudDeviceStore({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage(),
    });

    store.savePairing({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_edge',
      userId: 'usr_alice',
      deviceId: 'dev_edge',
      deviceSecret: 'dsec_edge',
    });

    // Simulate missing ciphertext token while device slot exists.
    const doc = JSON.parse(fs.readFileSync(store.devicesFilePath, 'utf8'));
    const [slotKey] = Object.keys(doc.slots);
    doc.slots[slotKey].ciphertext = null;
    fs.writeFileSync(store.devicesFilePath, JSON.stringify(doc, null, 2), 'utf8');

    const missingState = store.getDeviceState({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_edge',
      currentUserId: 'usr_alice',
    });
    assert.equal(missingState.state, DEVICE_STATES.BROKEN);
    assert.equal(missingState.reason, 'missing-token');
    assert.equal(missingState.needsTokenHeal, true);

    // Keychain unavailable refuses healing and refuses saving plaintext.
    const locked = createCloudDeviceStore({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage({ available: false }),
    });
    const lockedHeal = await locked.healMissingToken({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_edge',
      userId: 'usr_alice',
      registerDevice: async () => ({ deviceSecret: 'dsec_never' }),
    });
    assert.equal(lockedHeal.healed, false);
    assert.equal(lockedHeal.reason, 'keychain-unavailable');
    assert.throws(
      () => locked.savePairing({
        serverOrigin: 'https://cloud.wisle.ai',
        spaceId: 'spc_new',
        userId: 'usr_alice',
        deviceSecret: 'dsec_plain_forbidden',
      }),
      (err) => err.code === 'KEYCHAIN_UNAVAILABLE',
    );

    // Server returning DEVICE_VERSION_TOO_OLD transitions to stopped(update-required).
    const versionErr = Object.assign(new Error('upgrade required'), {
      code: 'DEVICE_VERSION_TOO_OLD',
      minClientVersion: '0.6.0',
    });
    const gated = await store.healMissingToken({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_edge',
      userId: 'usr_alice',
      registerDevice: async () => { throw versionErr; },
    });
    assert.equal(gated.healed, false);
    assert.equal(gated.state, DEVICE_STATES.STOPPED);
    assert.equal(gated.reason, 'update-required');

    // Server returning DEVICE_REVOKED on another missing slot marks tombstone.
    store.getOrCreateDeviceId({ serverOrigin: 'https://cloud.wisle.ai', spaceId: 'spc_rev' });
    const revErr = Object.assign(new Error('revoked'), { code: 'DEVICE_REVOKED' });
    const revoked = await store.healMissingToken({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_rev',
      userId: 'usr_alice',
      registerDevice: async () => { throw revErr; },
    });
    assert.equal(revoked.healed, false);
    assert.equal(revoked.state, DEVICE_STATES.TOMBSTONE);
    assert.equal(revoked.blockedByTombstone, true);
  });
});

test('repairDeviceSlot repairs broken/orphaned/corrupt-store explicitly while respecting confirmation, keychain, tombstone, and foreign invariants', async () => {
  await withOwnedTempDir('wisle-device-repair-', async (dir) => {
    const store = createCloudDeviceStore({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage(),
      now: () => 1_796_200_000_000,
    });

    store.savePairing({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_broken',
      userId: 'usr_alice',
      deviceId: 'dev_old_broken',
      deviceSecret: 'dsec_old_broken',
    });
    store.markBroken({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_broken',
      reason: 'unauthorized',
    });

    // Requires explicit confirmation
    await assert.rejects(
      () => store.repairDeviceSlot({
        serverOrigin: 'https://cloud.wisle.ai',
        spaceId: 'spc_broken',
        userId: 'usr_alice',
        confirmed: false,
        registerDevice: async ({ deviceId }) => ({ deviceId, deviceSecret: 'dsec_should_not_run' }),
      }),
      (err) => err.code === 'CONFIRMATION_REQUIRED',
    );

    // Refuses when keychain is unavailable (no plaintext fallback)
    const locked = createCloudDeviceStore({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage({ available: false }),
    });
    await assert.rejects(
      () => locked.repairDeviceSlot({
        serverOrigin: 'https://cloud.wisle.ai',
        spaceId: 'spc_broken',
        userId: 'usr_alice',
        confirmed: true,
        registerDevice: async ({ deviceId }) => ({ deviceId, deviceSecret: 'dsec_never' }),
      }),
      (err) => err.code === 'KEYCHAIN_UNAVAILABLE',
    );

    // Refuses to repair foreign slot
    await assert.rejects(
      () => store.repairDeviceSlot({
        serverOrigin: 'https://cloud.wisle.ai',
        spaceId: 'spc_broken',
        userId: 'usr_bob',
        confirmed: true,
        registerDevice: async ({ deviceId }) => ({ deviceId, deviceSecret: 'dsec_bob_nope' }),
      }),
      (err) => err.code === 'DEVICE_FOREIGN',
    );

    // Repairs broken(unauthorized) with a fresh deviceId and retires the old deviceId
    const repaired = await store.repairDeviceSlot({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_broken',
      userId: 'usr_alice',
      confirmed: true,
      registerDevice: async ({ deviceId }) => ({ deviceId, deviceSecret: 'dsec_fresh_1', serverId: 'srv_1' }),
    });
    assert.equal(repaired.state, DEVICE_STATES.ACTIVE);
    assert.notEqual(repaired.deviceId, 'dev_old_broken');
    assert.equal(repaired.deviceSecret, 'dsec_fresh_1');

    // Also repairs orphaned slot
    store.markOrphaned({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_broken',
      reason: 'device-not-found',
    });
    const repairedOrphan = await store.repairDeviceSlot({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_broken',
      userId: 'usr_alice',
      confirmed: true,
      registerDevice: async ({ deviceId }) => ({ deviceId, deviceSecret: 'dsec_fresh_2', serverId: 'srv_1' }),
    });
    assert.equal(repairedOrphan.state, DEVICE_STATES.ACTIVE);
    assert.notEqual(repairedOrphan.deviceId, repaired.deviceId);
    assert.equal(repairedOrphan.deviceSecret, 'dsec_fresh_2');

    // Never silently bypasses tombstone via repairDeviceSlot
    store.markTombstone({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_broken',
      userId: 'usr_alice',
      reason: 'revoked',
    });
    await assert.rejects(
      () => store.repairDeviceSlot({
        serverOrigin: 'https://cloud.wisle.ai',
        spaceId: 'spc_broken',
        userId: 'usr_alice',
        confirmed: true,
        registerDevice: async ({ deviceId }) => ({ deviceId, deviceSecret: 'dsec_nope' }),
      }),
      (err) => err.code === 'DEVICE_TOMBSTONED',
    );

    // Corrupt store requires allowCorruptReset and backs up corrupt file before rebuilding
    fs.writeFileSync(store.devicesFilePath, '{not-valid-json', 'utf8');
    assert.equal(
      store.getDeviceState({
        serverOrigin: 'https://cloud.wisle.ai',
        spaceId: 'spc_corrupt',
        currentUserId: 'usr_alice',
      }).reason,
      'corrupt-store',
    );
    await assert.rejects(
      () => store.repairDeviceSlot({
        serverOrigin: 'https://cloud.wisle.ai',
        spaceId: 'spc_corrupt',
        userId: 'usr_alice',
        confirmed: true,
        allowCorruptReset: false,
        registerDevice: async ({ deviceId }) => ({ deviceId, deviceSecret: 'dsec_corrupt_no' }),
      }),
      (err) => err.code === 'CORRUPT_STORE',
    );
    const rebuilt = await store.repairDeviceSlot({
      serverOrigin: 'https://cloud.wisle.ai',
      spaceId: 'spc_corrupt',
      userId: 'usr_alice',
      confirmed: true,
      allowCorruptReset: true,
      registerDevice: async ({ deviceId }) => ({ deviceId, deviceSecret: 'dsec_rebuilt' }),
    });
    assert.equal(rebuilt.state, DEVICE_STATES.ACTIVE);
    assert.equal(rebuilt.deviceSecret, 'dsec_rebuilt');
    assert.equal(fs.existsSync(`${store.devicesFilePath}.corrupt-1796200000000.bak`), true);
  });
});

test('stat-validated cache avoids repeated disk reads and decrypts on warm public reads and listDevices while failing closed on tamper or keychain lock', async () => {
  await withOwnedTempDir('wisle-device-cache-', async (dir) => {
    let available = true;
    let decryptCalls = 0;
    const countingStorage = {
      isEncryptionAvailable: () => available,
      encryptString: (text) => Buffer.from(`dpapi:${text}`, 'utf8'),
      decryptString: (buffer) => {
        decryptCalls += 1;
        const raw = buffer.toString('utf8');
        if (!raw.startsWith('dpapi:')) throw new Error('corrupt ciphertext');
        return raw.slice('dpapi:'.length);
      },
    };

    const store = createCloudDeviceStore({
      userDataDir: dir,
      safeStorage: countingStorage,
      now: () => 1_796_300_000_000,
    });

    for (let i = 0; i < 20; i += 1) {
      store.savePairing({
        serverOrigin: 'https://cloud.wisle.ai',
        spaceId: `spc_${i}`,
        userId: 'usr_alice',
        serverId: 'srv_official',
        deviceId: `dev_${i}`,
        deviceSecret: `dsec_secret_${i}`,
      });
    }

    const origReadFileSync = fs.readFileSync;
    let readFileCalls = 0;
    fs.readFileSync = /** @type {typeof fs.readFileSync} */ ((...args) => {
      const target = String(args[0] || '');
      if (target.startsWith(dir)) readFileCalls += 1;
      return origReadFileSync.apply(fs, args);
    });

    try {
      // Cold listDevices on a fresh store instance must read at most 2 store files (not 42).
      const coldStore = createCloudDeviceStore({
        userDataDir: dir,
        safeStorage: countingStorage,
        now: () => 1_796_300_000_000,
      });
      readFileCalls = 0;
      decryptCalls = 0;
      const coldList = coldStore.listDevices({ currentUserId: 'usr_alice' });
      assert.equal(coldList.length, 20);
      assert.ok(readFileCalls <= 2, `Expected <= 2 readFileSync calls on cold listDevices, got ${readFileCalls}`);
      assert.equal(decryptCalls, 20);

      // Warm listDevices must perform 0 disk reads and 0 keychain decrypts.
      readFileCalls = 0;
      decryptCalls = 0;
      const warmList = coldStore.listDevices({ currentUserId: 'usr_alice' });
      assert.equal(warmList.length, 20);
      assert.equal(readFileCalls, 0);
      assert.equal(decryptCalls, 0);
      for (const item of warmList) {
        assert.equal(item.state, DEVICE_STATES.ACTIVE);
        assert.equal('deviceSecret' in item, false);
      }

      // Warm getDeviceState({ includeSecret: false }) performs 0 disk reads and 0 decrypts.
      readFileCalls = 0;
      decryptCalls = 0;
      const publicState = coldStore.getDeviceState({
        serverOrigin: 'https://cloud.wisle.ai',
        spaceId: 'spc_0',
        currentUserId: 'usr_alice',
        includeSecret: false,
      });
      assert.equal(publicState.state, DEVICE_STATES.ACTIVE);
      assert.equal(publicState.canConnect, true);
      assert.equal(publicState.deviceSecret, null);
      assert.equal(readFileCalls, 0);
      assert.equal(decryptCalls, 0);

      // Default includeSecret: true still decrypts on demand (secret is never cached in memory) with 0 disk reads.
      readFileCalls = 0;
      decryptCalls = 0;
      const fullState = coldStore.getDeviceState({
        serverOrigin: 'https://cloud.wisle.ai',
        spaceId: 'spc_0',
        currentUserId: 'usr_alice',
      });
      assert.equal(fullState.state, DEVICE_STATES.ACTIVE);
      assert.equal(fullState.deviceSecret, 'dsec_secret_0');
      assert.equal(readFileCalls, 0);
      assert.equal(decryptCalls, 1);

      // Keychain lock fails closed immediately even on warm cache.
      available = false;
      const locked = coldStore.getDeviceState({
        serverOrigin: 'https://cloud.wisle.ai',
        spaceId: 'spc_0',
        currentUserId: 'usr_alice',
        includeSecret: false,
      });
      assert.equal(locked.state, DEVICE_STATES.BROKEN);
      assert.equal(locked.reason, 'keychain-unavailable');
      assert.equal(locked.canConnect, false);
      available = true;

      // External cross-slot ciphertext transplant invalidates cache and fails closed on immediate next read.
      const rawDoc = JSON.parse(origReadFileSync(store.devicesFilePath, 'utf8'));
      const keys = Object.keys(rawDoc.slots);
      rawDoc.slots[keys[1]].ciphertext = rawDoc.slots[keys[0]].ciphertext;
      fs.writeFileSync(store.devicesFilePath, JSON.stringify(rawDoc, null, 2), 'utf8');

      const tampered = coldStore.getDeviceState({
        serverOrigin: 'https://cloud.wisle.ai',
        spaceId: rawDoc.slots[keys[1]].spaceId,
        currentUserId: 'usr_alice',
        includeSecret: false,
      });
      assert.equal(tampered.state, DEVICE_STATES.BROKEN);
      assert.equal(tampered.reason, 'binding-mismatch');
      assert.equal(tampered.canConnect, false);
    } finally {
      fs.readFileSync = origReadFileSync;
    }
  });
});

