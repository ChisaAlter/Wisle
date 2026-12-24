'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { withOwnedTempDir } = require('../../shared/fs-safe');
const { createWorkspaceAuthority } = require('../workspace-authority');
const { createDeviceTrustManager, classifyInboundAction } = require('./device-trust');
const { MAX_STANDING_GRANT_TTL_MS, parseActiveStandingGrant } = require('./trust-policy');

function createFakeSafeStorage({ available = true, failDecrypt = false } = {}) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (text) => Buffer.from(`dpapi:${text}`, 'utf8'),
    decryptString: (buffer) => {
      if (failDecrypt) throw new Error('DPAPI decrypt failed');
      const raw = buffer.toString('utf8');
      if (!raw.startsWith('dpapi:')) throw new Error('Invalid seal ciphertext');
      return raw.slice('dpapi:'.length);
    },
  };
}

test('writes device-trust in strict .next -> .seal -> atomic rename order and verifies seal', async () => {
  await withOwnedTempDir('wisle-trust-order-', async (dir) => {
    const ws = path.join(dir, 'workspace');
    fs.mkdirSync(ws, { recursive: true });
    const authority = createWorkspaceAuthority({ workspace: ws });
    const phases = [];

    const manager = createDeviceTrustManager({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage(),
      workspaceAuthority: authority,
      confirmNative: async () => ({ approved: true }),
      now: () => 1_796_100_000_000,
      onWritePhase: (phase, paths) => {
        phases.push({
          phase,
          hasNext: fs.existsSync(paths.nextFilePath),
          hasSeal: fs.existsSync(paths.sealFilePath),
          hasTrust: fs.existsSync(paths.trustFilePath),
        });
      },
    });

    const state = await manager.setMode('observe');
    assert.equal(state.mode, 'observe');
    assert.equal(state.sealIntact, true);
    assert.equal(state.tamperDetected, false);
    assert.deepEqual(
      phases.map((p) => p.phase),
      ['next', 'seal', 'rename'],
    );
    assert.equal(phases[0].hasNext, true);
    assert.equal(phases[0].hasSeal, false);
    assert.equal(phases[1].hasNext, true);
    assert.equal(phases[1].hasSeal, true);
    assert.equal(phases[2].hasNext, false);
    assert.equal(phases[2].hasTrust, true);
  });
});

test('fails closed to enforce, discards grants, and forbids downgrade/standing-grant on every tamper or missing keychain', async () => {
  await withOwnedTempDir('wisle-trust-failclosed-', async (dir) => {
    const ws = path.join(dir, 'workspace');
    fs.mkdirSync(ws, { recursive: true });
    const authority = createWorkspaceAuthority({ workspace: ws });
    let currentTime = 1_796_100_000_000;

    const manager = createDeviceTrustManager({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage(),
      workspaceAuthority: authority,
      confirmNative: async () => ({ approved: true }),
      now: () => currentTime,
    });

    await manager.setMode('observe');
    await manager.issueStandingGrant({
      spaceId: 'spc_1',
      botId: 'bot_1',
      allowedTier: 'run',
      toolAllowlist: ['subprocess.exec'],
      commandPrefixes: ['npm test'],
      ttlMs: 3600_000,
    });

    const trustBackup = fs.readFileSync(manager.trustFilePath, 'utf8');
    const sealBackup = fs.readFileSync(manager.sealFilePath, 'utf8');

    const assertLockedEnforce = async (loadedState, expectedReason) => {
      assert.equal(loadedState.effectiveMode, 'enforce');
      assert.equal(loadedState.lockedToEnforce, true);
      assert.deepEqual(loadedState.standingGrants, []);
      assert.deepEqual(loadedState.trustedWorkspaces, []);
      assert.equal(loadedState.canDowngrade, false);
      assert.equal(loadedState.canIssueStandingGrant, false);
      assert.equal(loadedState.reason, expectedReason);

      const deniedRun = await manager.evaluateInboundAction({
        method: 'subprocess.exec',
        spaceId: 'spc_1',
        botId: 'bot_1',
        cwd: ws,
        command: 'npm test',
      });
      assert.equal(deniedRun.allowed, false);
      assert.equal(deniedRun.code, 'DEVICE_TRUST_DENIED');
    };

    // 1. Missing .seal
    fs.rmSync(manager.sealFilePath);
    await assertLockedEnforce(manager.load(), 'seal-missing');
    await assert.rejects(() => manager.setMode('off'), (err) => err.code === 'TRUST_TAMPERED_LOCKED');
    await assert.rejects(
      () => manager.issueStandingGrant({
        spaceId: 'spc_1',
        botId: 'bot_1',
        allowedTier: 'run',
        toolAllowlist: ['subprocess.exec'],
        commandPrefixes: ['npm test'],
        ttlMs: 1000,
      }),
      (err) => err.code === 'TRUST_TAMPERED_LOCKED',
    );

    // 2. Digest mismatch (tampered device-trust.json)
    fs.writeFileSync(manager.sealFilePath, sealBackup, 'utf8');
    const tamperedDoc = JSON.parse(trustBackup);
    tamperedDoc.mode = 'off';
    fs.writeFileSync(manager.trustFilePath, JSON.stringify(tamperedDoc, null, 2), 'utf8');
    await assertLockedEnforce(manager.load(), 'digest-mismatch');

    // 3. Mode conflict (seal signed for 'enforce' while trust file matches a different seal mode)
    const storage = createFakeSafeStorage();
    const conflictSeal = {
      version: 1,
      scheme: 'dpapi-safeStorage-v1',
      payload: storage.encryptString(JSON.stringify({
        version: 1,
        mode: 'enforce',
        digest: require('node:crypto').createHash('sha256').update(trustBackup, 'utf8').digest('base64url'),
      })).toString('base64'),
    };
    fs.writeFileSync(manager.trustFilePath, trustBackup, 'utf8');
    fs.writeFileSync(manager.sealFilePath, JSON.stringify(conflictSeal, null, 2), 'utf8');
    await assertLockedEnforce(manager.load(), 'mode-conflict');

    // 4. Seal decrypt failure
    fs.writeFileSync(manager.sealFilePath, JSON.stringify({
      version: 1,
      scheme: 'dpapi-safeStorage-v1',
      payload: Buffer.from('garbage', 'utf8').toString('base64'),
    }), 'utf8');
    await assertLockedEnforce(manager.load(), 'seal-decrypt-failed');

    // 5. Keychain unavailable (must NOT fall back to plaintext!)
    fs.writeFileSync(manager.sealFilePath, sealBackup, 'utf8');
    const noKeychainManager = createDeviceTrustManager({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage({ available: false }),
      workspaceAuthority: authority,
      confirmNative: async () => ({ approved: true }),
    });
    const noKeyState = noKeychainManager.load();
    assert.equal(noKeyState.effectiveMode, 'enforce');
    assert.equal(noKeyState.keychainUnavailable, true);
    assert.deepEqual(noKeyState.standingGrants, []);
    await assert.rejects(() => noKeychainManager.setMode('observe'), (err) => err.code === 'KEYCHAIN_UNAVAILABLE');
    await assert.rejects(
      () => noKeychainManager.issueStandingGrant({
        spaceId: 'spc_1',
        botId: 'bot_1',
        allowedTier: 'run',
        toolAllowlist: ['subprocess.exec'],
        commandPrefixes: ['npm test'],
        ttlMs: 1000,
      }),
      (err) => err.code === 'KEYCHAIN_UNAVAILABLE',
    );
  });
});

test('enforces three-tier inbound action gate, 30-day standing-grant bounds, and native confirmation', async () => {
  await withOwnedTempDir('wisle-trust-tiers-', async (dir) => {
    const ws = path.join(dir, 'workspace');
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const authority = createWorkspaceAuthority({ workspace: ws });
    let nowMs = 1_796_100_000_000;
    let allowNative = false;
    const prompts = [];

    const manager = createDeviceTrustManager({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage(),
      workspaceAuthority: authority,
      confirmNative: async (prompt) => {
        prompts.push(prompt);
        return { approved: allowNative };
      },
      now: () => nowMs,
    });

    // Classification check
    assert.equal(classifyInboundAction('fs.read'), 'read-only');
    assert.equal(classifyInboundAction('handoff_probe'), 'read-only');
    assert.equal(classifyInboundAction('subprocess.exec'), 'run');
    assert.equal(classifyInboundAction('handoff_restore'), 'run');
    assert.equal(classifyInboundAction('screen.capture'), 'computer-use');
    assert.equal(classifyInboundAction('evil.unknown'), 'unknown');

    // Downgrade without native confirmation must fail.
    await assert.rejects(() => manager.setMode('observe'), (err) => err.code === 'NATIVE_CONFIRMATION_REQUIRED');
    assert.equal(manager.load().effectiveMode, 'enforce');

    // Standing grant > 30 days or computer-use must be rejected even with native confirmation.
    allowNative = true;
    await assert.rejects(
      () => manager.issueStandingGrant({
        spaceId: 'spc_1',
        botId: 'bot_1',
        allowedTier: 'run',
        toolAllowlist: ['subprocess.exec'],
        commandPrefixes: ['npm test'],
        ttlMs: MAX_STANDING_GRANT_TTL_MS + 1,
      }),
      (err) => err.code === 'STANDING_GRANT_TTL_EXCEEDED',
    );
    await assert.rejects(
      () => manager.issueStandingGrant({
        spaceId: 'spc_1',
        botId: 'bot_1',
        allowedTier: 'computer-use',
        toolAllowlist: ['screen.capture'],
        ttlMs: 60_000,
      }),
      (err) => err.code === 'FORBIDDEN_STANDING_GRANT_TIER',
    );

    // Issue valid 14-day run standing-grant requiring native confirmation.
    allowNative = false;
    await assert.rejects(
      () => manager.issueStandingGrant({
        spaceId: 'spc_1',
        botId: 'bot_1',
        allowedTier: 'run',
        toolAllowlist: ['subprocess.exec', 'handoff_restore'],
        commandPrefixes: ['npm test'],
        pathPrefixes: ['.'],
        ttlMs: 14 * 24 * 3600 * 1000,
      }),
      (err) => err.code === 'NATIVE_CONFIRMATION_REQUIRED',
    );

    allowNative = true;
    const { grant } = await manager.issueStandingGrant({
      spaceId: 'spc_1',
      botId: 'bot_1',
      deviceId: 'dev_1',
      allowedTier: 'run',
      toolAllowlist: ['subprocess.exec', 'handoff_restore'],
      commandPrefixes: ['npm test'],
      pathPrefixes: ['.'],
      ttlMs: 14 * 24 * 3600 * 1000,
    });
    assert.ok(grant.localAttestation?.digest);

    // read-only inside workspace allowed without popup in enforce mode
    const roAllowed = await manager.evaluateInboundAction({
      method: 'fs.read',
      cwd: ws,
      relativePath: 'README.md',
    });
    assert.equal(roAllowed.allowed, true);
    assert.equal(roAllowed.tier, 'read-only');

    // read-only outside workspace denied
    const roOutside = await manager.evaluateInboundAction({
      method: 'fs.read',
      cwd: outside,
      relativePath: 'secret.txt',
    });
    assert.equal(roOutside.allowed, false);
    assert.equal(roOutside.reason, 'workspace-unauthorized');

    // Tier spoofing (claiming read-only for subprocess.exec) denied
    const spoofed = await manager.evaluateInboundAction({
      method: 'subprocess.exec',
      permissionTier: 'read-only',
      spaceId: 'spc_1',
      botId: 'bot_1',
      cwd: ws,
      command: 'npm test',
    });
    assert.equal(spoofed.allowed, false);
    assert.equal(spoofed.reason, 'tier-mismatch');

    // Matching standing-grant allows safe command without extra popup
    const runMatched = await manager.evaluateInboundAction({
      method: 'subprocess.exec',
      spaceId: 'spc_1',
      botId: 'bot_1',
      deviceId: 'dev_1',
      cwd: ws,
      command: 'npm test -- --watch=false',
    });
    assert.equal(runMatched.allowed, true);
    assert.equal(runMatched.decision, 'allow-standing-grant');
    assert.equal(runMatched.grantId, grant.grantId);

    // Device-bound standing-grant MUST reject when deviceId is omitted, empty, or mismatched!
    for (const badDeviceId of [undefined, '', 'dev_other']) {
      const deniedDevice = await manager.evaluateInboundAction({
        method: 'subprocess.exec',
        spaceId: 'spc_1',
        botId: 'bot_1',
        deviceId: badDeviceId,
        cwd: ws,
        command: 'npm test',
      });
      assert.equal(deniedDevice.allowed, false);
      assert.equal(deniedDevice.code, 'DEVICE_TRUST_DENIED');
    }

    // Command chaining bypass attempt must be denied!
    const chained = await manager.evaluateInboundAction({
      method: 'subprocess.exec',
      spaceId: 'spc_1',
      botId: 'bot_1',
      deviceId: 'dev_1',
      cwd: ws,
      command: 'npm test && calc.exe',
    });
    assert.equal(chained.allowed, false);

    // computer-use never auto-allowed without single-action native confirmation
    const cuDenied = await manager.evaluateInboundAction({
      method: 'screen.capture',
      spaceId: 'spc_1',
      botId: 'bot_1',
    });
    assert.equal(cuDenied.allowed, false);
    const cuAllowed = await manager.evaluateInboundAction(
      { method: 'screen.capture', spaceId: 'spc_1', botId: 'bot_1' },
      { confirmAction: async () => ({ approved: true }) },
    );
    assert.equal(cuAllowed.allowed, true);
    assert.equal(cuAllowed.decision, 'allow-once');

    // After 14 days expiry, standing-grant no longer matches.
    nowMs += 14 * 24 * 3600 * 1000 + 1;
    const expiredRun = await manager.evaluateInboundAction({
      method: 'subprocess.exec',
      spaceId: 'spc_1',
      botId: 'bot_1',
      deviceId: 'dev_1',
      cwd: ws,
      command: 'npm test',
    });
    assert.equal(expiredRun.allowed, false);
    assert.ok(prompts.length >= 2);

    // trustWorkspace validates through workspace-authority and re-seals.
    const trustedState = manager.trustWorkspace(ws);
    assert.ok(trustedState.trustedWorkspaces.length === 1);
    assert.throws(
      () => manager.trustWorkspace(outside),
      (err) => err.code === 'WORKSPACE_UNAUTHORIZED',
    );

    // resetAfterTamper requires native confirmation and resets to clean enforce.
    fs.writeFileSync(manager.trustFilePath, '{"mode":"off"}', 'utf8');
    assert.equal(manager.load().tamperDetected, true);
    allowNative = false;
    await assert.rejects(() => manager.resetAfterTamper(), (err) => err.code === 'NATIVE_CONFIRMATION_REQUIRED');
    allowNative = true;
    const reset = await manager.resetAfterTamper();
    assert.equal(reset.mode, 'enforce');
    assert.equal(reset.sealIntact, true);
    assert.equal(reset.tamperDetected, false);
    assert.deepEqual(reset.standingGrants, []);
    assert.deepEqual(reset.trustedWorkspaces, []);
  });
});

test('allows dev_loop_status and dev_loop_stop without cwd while still validating explicit cwd', async () => {
  await withOwnedTempDir('wisle-trust-devloop-', async (dir) => {
    const ws = path.join(dir, 'workspace');
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const authority = createWorkspaceAuthority({ workspace: ws });
    const manager = createDeviceTrustManager({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage(),
      workspaceAuthority: authority,
      confirmNative: async () => ({ approved: true }),
      now: () => 1_796_100_000_000,
    });

    assert.equal(classifyInboundAction('dev_loop_status'), 'read-only');
    assert.equal(classifyInboundAction('dev_loop_stop'), 'run');
    assert.equal(classifyInboundAction('dev_loop_start'), 'run');

    const statusNoCwd = await manager.evaluateInboundAction({
      method: 'dev_loop_status',
      spaceId: 'spc_1',
    });
    assert.equal(statusNoCwd.allowed, true);
    assert.equal(statusNoCwd.tier, 'read-only');

    const statusBadCwd = await manager.evaluateInboundAction({
      method: 'dev_loop_status',
      spaceId: 'spc_1',
      cwd: outside,
    });
    assert.equal(statusBadCwd.allowed, false);
    assert.equal(statusBadCwd.reason, 'workspace-unauthorized');

    await manager.issueStandingGrant({
      spaceId: 'spc_1',
      botId: 'bot_1',
      allowedTier: 'run',
      toolAllowlist: ['dev_loop_stop'],
      pathPrefixes: ['.'],
      ttlMs: 3600_000,
    });
    await manager.issueStandingGrant({
      spaceId: 'spc_1',
      botId: 'bot_1',
      allowedTier: 'run',
      toolAllowlist: ['dev_loop_start'],
      pathPrefixes: ['.'],
      commandPrefixes: ['npm run dev'],
      ttlMs: 3600_000,
    });

    const startNoCwd = await manager.evaluateInboundAction({
      method: 'dev_loop_start',
      spaceId: 'spc_1',
      botId: 'bot_1',
    });
    assert.equal(startNoCwd.allowed, false);
    assert.equal(startNoCwd.reason, 'workspace-cwd-required');

    const stopNoCwd = await manager.evaluateInboundAction({
      method: 'dev_loop_stop',
      spaceId: 'spc_1',
      botId: 'bot_1',
    });
    assert.equal(stopNoCwd.allowed, true);
    assert.equal(stopNoCwd.decision, 'allow-standing-grant');

    const stopBadCwd = await manager.evaluateInboundAction({
      method: 'dev_loop_stop',
      spaceId: 'spc_1',
      botId: 'bot_1',
      cwd: outside,
    });
    assert.equal(stopBadCwd.allowed, false);
    assert.equal(stopBadCwd.reason, 'workspace-unauthorized');
  });
});

test('requires commandPrefixes for subprocess.exec and dev_loop_start standing grants while preserving non-subprocess run scoping', async () => {
  await withOwnedTempDir('wisle-trust-cmd-prefix-', async (dir) => {
    const ws = path.join(dir, 'workspace');
    fs.mkdirSync(ws, { recursive: true });
    const authority = createWorkspaceAuthority({ workspace: ws });
    const nowMs = 1_796_100_000_000;
    const manager = createDeviceTrustManager({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage(),
      workspaceAuthority: authority,
      confirmNative: async () => ({ approved: true }),
      now: () => nowMs,
    });

    // subprocess.exec without commandPrefixes must reject with VALIDATION_ERROR.
    await assert.rejects(
      () => manager.issueStandingGrant({
        spaceId: 'spc_1',
        botId: 'bot_1',
        allowedTier: 'run',
        toolAllowlist: ['subprocess.exec'],
        pathPrefixes: ['.'],
        ttlMs: 3600_000,
      }),
      (err) => err.code === 'VALIDATION_ERROR',
    );

    // dev_loop_start without commandPrefixes must reject with VALIDATION_ERROR.
    await assert.rejects(
      () => manager.issueStandingGrant({
        spaceId: 'spc_1',
        botId: 'bot_1',
        allowedTier: 'run',
        toolAllowlist: ['dev_loop_start'],
        logicalRepoKey: 'repo-1',
        ttlMs: 3600_000,
      }),
      (err) => err.code === 'VALIDATION_ERROR',
    );

    // Non-subprocess run-tier tools still work with pathPrefixes only.
    const { grant: fsGrant } = await manager.issueStandingGrant({
      spaceId: 'spc_1',
      botId: 'bot_1',
      allowedTier: 'run',
      toolAllowlist: ['fs.write', 'ports.forward'],
      pathPrefixes: ['.'],
      ttlMs: 3600_000,
    });
    assert.deepEqual(fsGrant.commandPrefixes, []);

    // Subprocess tools with explicit commandPrefixes succeed.
    const { grant: execGrant } = await manager.issueStandingGrant({
      spaceId: 'spc_1',
      botId: 'bot_1',
      allowedTier: 'run',
      toolAllowlist: ['subprocess.exec', 'dev_loop_start'],
      pathPrefixes: ['.'],
      commandPrefixes: ['npm test'],
      ttlMs: 3600_000,
    });
    assert.deepEqual(execGrant.commandPrefixes, ['npm test']);

    // Legacy persisted grant allowing subprocess.exec without commandPrefixes is dropped fail-closed on load.
    const legacyGrant = {
      grantId: 'gr_legacy_1',
      spaceId: 'spc_1',
      botId: 'bot_1',
      deviceId: null,
      logicalRepoKey: '',
      allowedTier: 'run',
      toolAllowlist: ['subprocess.exec'],
      pathPrefixes: ['.'],
      commandPrefixes: [],
      createdAtMs: nowMs - 1000,
      expiresAtMs: nowMs + 3600_000,
      revokedAtMs: null,
      localAttestation: {
        scheme: 'wisle-local-trust-v1',
        issuedAtMs: nowMs - 1000,
        nonce: 'nonce-1',
        trustMode: 'enforce',
        digest: 'digest-1',
      },
    };
    assert.equal(parseActiveStandingGrant(legacyGrant, nowMs), null);
  });
});

test('stat-validated trust cache eliminates warm reads and decrypts while applying expiry, workspace revocation, and tamper checks immediately', async () => {
  await withOwnedTempDir('wisle-trust-cache-', async (dir) => {
    const ws = path.join(dir, 'workspace');
    fs.mkdirSync(ws, { recursive: true });
    let workspaceAllowed = true;
    const baseAuthority = createWorkspaceAuthority({ workspace: ws });
    const dynamicAuthority = {
      ...baseAuthority,
      resolveAuthorizedCwd: (candidate) => (workspaceAllowed ? baseAuthority.resolveAuthorizedCwd(candidate) : null),
    };

    let available = true;
    let decryptCalls = 0;
    const countingStorage = {
      isEncryptionAvailable: () => available,
      encryptString: (text) => Buffer.from(`dpapi:${text}`, 'utf8'),
      decryptString: (buffer) => {
        decryptCalls += 1;
        const raw = buffer.toString('utf8');
        if (!raw.startsWith('dpapi:')) throw new Error('Invalid seal ciphertext');
        return raw.slice('dpapi:'.length);
      },
    };

    let currentTime = 1_796_300_000_000;
    const manager = createDeviceTrustManager({
      userDataDir: dir,
      safeStorage: countingStorage,
      workspaceAuthority: dynamicAuthority,
      confirmNative: async () => ({ approved: true }),
      now: () => currentTime,
    });

    manager.ensureInitialized();
    manager.trustWorkspace(ws);
    await manager.issueStandingGrant({
      spaceId: 'spc_1',
      botId: 'bot_1',
      allowedTier: 'run',
      toolAllowlist: ['subprocess.exec'],
      commandPrefixes: ['npm test'],
      ttlMs: 60_000,
    });

    // Warm cache with one load.
    const initial = manager.load();
    assert.equal(initial.sealIntact, true);
    assert.equal(initial.trustedWorkspaces.length, 1);
    assert.equal(initial.standingGrants.length, 1);

    const origReadFileSync = fs.readFileSync;
    let readFileCalls = 0;
    fs.readFileSync = /** @type {typeof fs.readFileSync} */ ((...args) => {
      const target = String(args[0] || '');
      if (target.startsWith(dir)) readFileCalls += 1;
      return origReadFileSync.apply(fs, args);
    });

    try {
      // Warm load() and evaluateInboundAction() must perform 0 disk reads and 0 decrypts.
      readFileCalls = 0;
      decryptCalls = 0;
      const warmState = manager.load();
      assert.equal(warmState.sealIntact, true);
      assert.equal(warmState.standingGrants.length, 1);
      assert.equal(warmState.trustedWorkspaces.length, 1);

      const allowed = await manager.evaluateInboundAction({
        method: 'subprocess.exec',
        spaceId: 'spc_1',
        botId: 'bot_1',
        cwd: ws,
        command: 'npm test',
      });
      assert.equal(allowed.allowed, true);
      assert.equal(allowed.decision, 'allow-standing-grant');
      assert.equal(readFileCalls, 0);
      assert.equal(decryptCalls, 0);

      // Mutating returned arrays must not affect cached internal state.
      warmState.trustedWorkspaces.push('/tmp/injected');
      warmState.standingGrants.length = 0;
      const freshAfterMutation = manager.load();
      assert.equal(freshAfterMutation.trustedWorkspaces.length, 1);
      assert.equal(freshAfterMutation.standingGrants.length, 1);
      assert.equal(readFileCalls, 0);
      assert.equal(decryptCalls, 0);

      // Workspace revocation applies immediately on warm cache.
      workspaceAllowed = false;
      const afterRevokeWs = manager.load();
      assert.deepEqual(afterRevokeWs.trustedWorkspaces, []);
      assert.equal(readFileCalls, 0);
      assert.equal(decryptCalls, 0);
      workspaceAllowed = true;

      // Standing grant expiry applies immediately when now() advances past expiresAtMs on warm cache.
      currentTime += 60_001;
      const afterExpiry = manager.load();
      assert.deepEqual(afterExpiry.standingGrants, []);
      const deniedExpired = await manager.evaluateInboundAction({
        method: 'subprocess.exec',
        spaceId: 'spc_1',
        botId: 'bot_1',
        cwd: ws,
        command: 'npm test',
      });
      assert.equal(deniedExpired.allowed, false);
      assert.equal(readFileCalls, 0);
      assert.equal(decryptCalls, 0);

      // Keychain lock fails closed immediately on warm cache.
      available = false;
      const locked = manager.load();
      assert.equal(locked.keychainUnavailable, true);
      assert.equal(locked.lockedToEnforce, true);
      assert.equal(locked.effectiveMode, 'enforce');
      available = true;

      // Re-warm then delete .seal externally -> fails closed on immediate next read.
      assert.equal(manager.load().sealIntact, true);
      fs.rmSync(manager.sealFilePath);
      const missingSeal = manager.load();
      assert.equal(missingSeal.tamperDetected, true);
      assert.equal(missingSeal.lockedToEnforce, true);
      assert.equal(missingSeal.reason, 'seal-missing');
    } finally {
      fs.readFileSync = origReadFileSync;
    }
  });
});

test('observe evaluates run grants with warning metadata while off skips grant evaluation, both preserving higher-risk invariants', async () => {
  await withOwnedTempDir('wisle-trust-observe-off-', async (dir) => {
    const ws = path.join(dir, 'workspace');
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const authority = createWorkspaceAuthority({ workspace: ws });
    const manager = createDeviceTrustManager({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage(),
      workspaceAuthority: authority,
      confirmNative: async () => ({ approved: true }),
      now: () => 1_796_100_000_000,
    });
    const { grant } = await manager.issueStandingGrant({
      spaceId: 'spc_1',
      botId: 'bot_1',
      allowedTier: 'run',
      toolAllowlist: ['fs.write'],
      pathPrefixes: ['.'],
      ttlMs: 3600_000,
    });
    await manager.setMode('observe');
    let confirmCalls = 0;
    const confirmAction = async () => { confirmCalls += 1; return { approved: true }; };

    // Ungranted run in observe: allowed without a native prompt, flagged as would-deny.
    const observeUngranted = await manager.evaluateInboundAction({
      method: 'fs.delete', spaceId: 'spc_1', botId: 'bot_1', cwd: ws, relativePath: 'a.txt',
    }, { confirmAction });
    assert.equal(observeUngranted.allowed, true);
    assert.equal(observeUngranted.decision, 'allow-observed');
    assert.equal(observeUngranted.mode, 'observe');
    assert.equal(observeUngranted.tier, 'run');
    assert.equal(observeUngranted.auditWarning, true);
    assert.equal(observeUngranted.wouldDeny, true);
    assert.equal(observeUngranted.grantId, undefined);
    assert.equal(confirmCalls, 0);

    // Granted run in observe: allowed, warning cleared, matching grantId recorded.
    const observeGranted = await manager.evaluateInboundAction({
      method: 'fs.write', spaceId: 'spc_1', botId: 'bot_1', cwd: ws, relativePath: 'a.txt',
    }, { confirmAction });
    assert.equal(observeGranted.allowed, true);
    assert.equal(observeGranted.decision, 'allow-observed');
    assert.equal(observeGranted.mode, 'observe');
    assert.equal(observeGranted.auditWarning, false);
    assert.equal(observeGranted.wouldDeny, false);
    assert.equal(observeGranted.grantId, grant.grantId);
    assert.equal(confirmCalls, 0);

    // Read-only observe requests never carry warnings.
    const observeRead = await manager.evaluateInboundAction({ method: 'fs.read', cwd: ws, relativePath: 'README.md' });
    assert.equal(observeRead.allowed, true);
    assert.equal(observeRead.decision, 'allow-observed');
    assert.equal(observeRead.auditWarning, false);
    assert.equal(observeRead.wouldDeny, false);

    // Workspace boundary, computer-use confirmation, tier spoofing, and unknown methods stay enforced in observe.
    const observeOutside = await manager.evaluateInboundAction({ method: 'fs.read', cwd: outside, relativePath: 'secret.txt' });
    assert.equal(observeOutside.allowed, false);
    assert.equal(observeOutside.reason, 'workspace-unauthorized');
    const observeCu = await manager.evaluateInboundAction({ method: 'screen.capture', spaceId: 'spc_1', botId: 'bot_1' });
    assert.equal(observeCu.allowed, false);
    assert.equal(observeCu.reason, 'computer-use-confirmation-required');
    const observeSpoof = await manager.evaluateInboundAction({
      method: 'fs.write', permissionTier: 'read-only', spaceId: 'spc_1', botId: 'bot_1', cwd: ws, relativePath: 'a.txt',
    });
    assert.equal(observeSpoof.allowed, false);
    assert.equal(observeSpoof.reason, 'tier-mismatch');
    const observeUnknown = await manager.evaluateInboundAction({ method: 'totally.unknown' });
    assert.equal(observeUnknown.allowed, false);
    assert.equal(observeUnknown.reason, 'unknown-method');

    await manager.setMode('off');
    // Off: ordinary run passes without grant evaluation and marks trust auditing skipped.
    const offRun = await manager.evaluateInboundAction({
      method: 'fs.delete', spaceId: 'spc_1', botId: 'bot_1', cwd: ws, relativePath: 'a.txt',
    });
    assert.equal(offRun.allowed, true);
    assert.equal(offRun.decision, 'allow-off');
    assert.equal(offRun.mode, 'off');
    assert.equal(offRun.auditWarning, false);
    assert.equal(offRun.wouldDeny, false);
    assert.equal(offRun.skipAudit, true);

    // Higher-risk invariants stay enforced in off.
    const offOutside = await manager.evaluateInboundAction({ method: 'fs.read', cwd: outside, relativePath: 'secret.txt' });
    assert.equal(offOutside.allowed, false);
    assert.equal(offOutside.reason, 'workspace-unauthorized');
    const offCu = await manager.evaluateInboundAction({ method: 'screen.capture', spaceId: 'spc_1', botId: 'bot_1' });
    assert.equal(offCu.allowed, false);
    assert.equal(offCu.reason, 'computer-use-confirmation-required');
    const offSpoof = await manager.evaluateInboundAction({
      method: 'fs.write', permissionTier: 'read-only', spaceId: 'spc_1', botId: 'bot_1', cwd: ws, relativePath: 'a.txt',
    });
    assert.equal(offSpoof.allowed, false);
    assert.equal(offSpoof.reason, 'tier-mismatch');

    // Tampered seal fails closed to enforce regardless of prior observe/off mode.
    fs.writeFileSync(manager.sealFilePath, '{"tampered":true}', 'utf8');
    const tampered = await manager.evaluateInboundAction({
      method: 'fs.delete', spaceId: 'spc_1', botId: 'bot_1', cwd: ws, relativePath: 'a.txt',
    });
    assert.equal(tampered.allowed, false);
    assert.match(String(tampered.reason), /^trust-tampered:/);
  });
});

test('computer-use ALWAYS requires explicit confirmation across off, observe, and enforce modes and fails closed on tamper', async () => {
  await withOwnedTempDir('wisle-trust-cu-', async (dir) => {
    const ws = path.join(dir, 'workspace');
    fs.mkdirSync(ws, { recursive: true });
    const authority = createWorkspaceAuthority({ workspace: ws });
    const manager = createDeviceTrustManager({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage(),
      workspaceAuthority: authority,
      confirmNative: async () => ({ approved: true }),
      now: () => 1_796_100_000_000,
    });

    for (const mode of ['enforce', 'observe', 'off']) {
      await manager.setMode(mode);
      assert.equal(manager.load().effectiveMode, mode);
      const deniedCu = await manager.evaluateInboundAction({
        method: 'screen.capture',
        spaceId: 'spc_1',
        botId: 'bot_1',
      });
      assert.equal(deniedCu.allowed, false, `mode=${mode} must NEVER auto-allow computer-use`);
      assert.equal(deniedCu.reason, 'computer-use-confirmation-required');

      const confirmedCu = await manager.evaluateInboundAction(
        { method: 'screen.capture', spaceId: 'spc_1', botId: 'bot_1' },
        { confirmAction: async () => ({ approved: true }) },
      );
      assert.equal(confirmedCu.allowed, true);
      assert.equal(confirmedCu.decision, 'allow-once');
    }

    // Tamper the trust seal file -> computer-use fails closed even if confirmAction would approve
    const sealBackup = fs.readFileSync(manager.sealFilePath, 'utf8');
    fs.writeFileSync(manager.sealFilePath, '{"tampered":true}', 'utf8');
    const tamperedCu = await manager.evaluateInboundAction(
      { method: 'screen.capture', spaceId: 'spc_1', botId: 'bot_1' },
      { confirmAction: async () => ({ approved: true }) },
    );
    assert.equal(tamperedCu.allowed, false);
    assert.match(String(tamperedCu.reason), /^trust-tampered:/);

    // Keychain unavailable -> computer-use ALSO fails closed even with confirmAction
    fs.writeFileSync(manager.sealFilePath, sealBackup, 'utf8');
    const unavailableManager = createDeviceTrustManager({
      userDataDir: dir,
      safeStorage: { isEncryptionAvailable: () => false },
      workspaceAuthority: authority,
      confirmNative: async () => ({ approved: true }),
      now: () => 1_796_100_000_000,
    });
    const unavailableCu = await unavailableManager.evaluateInboundAction(
      { method: 'screen.capture', spaceId: 'spc_1', botId: 'bot_1' },
      { confirmAction: async () => ({ approved: true }) },
    );
    assert.equal(unavailableCu.allowed, false);
    assert.equal(unavailableCu.reason, 'trust-tampered:keychain-unavailable');
  });
});

test('verifyRequestWorkspacePath rejects conflicting relativePath vs path and validates additionalWorkspaces and additionalTargets', async () => {
  await withOwnedTempDir('wisle-trust-path-contract-', async (dir) => {
    const ws = path.join(dir, 'workspace');
    const allowedSub = path.join(ws, 'allowed-dir');
    const otherSub = path.join(ws, 'other-dir');
    const extraWs = path.join(dir, 'extra-ws');
    const outside = path.join(dir, 'outside');
    for (const d of [ws, allowedSub, otherSub, extraWs, outside]) {
      fs.mkdirSync(d, { recursive: true });
    }
    const authority = createWorkspaceAuthority({ workspace: ws, extraWorkspaces: [extraWs] });
    const manager = createDeviceTrustManager({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage(),
      workspaceAuthority: authority,
      confirmNative: async () => ({ approved: true }),
      now: () => 1_796_100_000_000,
    });
    await manager.issueStandingGrant({
      spaceId: 'spc_1',
      botId: 'bot_1',
      allowedTier: 'run',
      toolAllowlist: ['fs.write', 'worktree_ensure'],
      pathPrefixes: ['allowed-dir'],
      ttlMs: 3600_000,
    });

    // Conflicting relativePath and path must be denied fail-closed.
    const conflictRes = await manager.evaluateInboundAction({
      method: 'fs.write',
      spaceId: 'spc_1',
      botId: 'bot_1',
      cwd: ws,
      relativePath: 'allowed-dir/decoy.txt',
      path: 'outside-canary.txt',
    });
    assert.equal(conflictRes.allowed, false);
    assert.equal(conflictRes.reason, 'conflicting-target-paths');

    // Equivalent normalized relativePath and path must be accepted.
    const equivRes = await manager.evaluateInboundAction({
      method: 'fs.write',
      spaceId: 'spc_1',
      botId: 'bot_1',
      cwd: ws,
      relativePath: './allowed-dir/ok.txt',
      path: 'allowed-dir/ok.txt',
    });
    assert.equal(equivRes.allowed, true);
    assert.equal(equivRes.decision, 'allow-standing-grant');

    // Unauthorized additionalWorkspaces must be denied before grant/confirmation.
    const badExtraWs = await manager.evaluateInboundAction({
      method: 'worktree_ensure',
      spaceId: 'spc_1',
      botId: 'bot_1',
      cwd: ws,
      relativePath: 'allowed-dir',
      additionalWorkspaces: [outside],
    });
    assert.equal(badExtraWs.allowed, false);
    assert.equal(badExtraWs.reason, 'workspace-unauthorized');

    // Authorized additionalWorkspaces inside cwd but outside pathPrefixes must not match standing grant.
    const outOfPrefixSub = await manager.evaluateInboundAction({
      method: 'worktree_ensure',
      spaceId: 'spc_1',
      botId: 'bot_1',
      cwd: ws,
      relativePath: 'allowed-dir',
      additionalWorkspaces: [otherSub],
    });
    assert.equal(outOfPrefixSub.allowed, false);
    assert.equal(outOfPrefixSub.reason, 'confirmation-required');

    // Authorized additionalWorkspaces inside pathPrefixes matches standing grant.
    const inPrefixSub = await manager.evaluateInboundAction({
      method: 'worktree_ensure',
      spaceId: 'spc_1',
      botId: 'bot_1',
      cwd: ws,
      relativePath: 'allowed-dir',
      additionalWorkspaces: [allowedSub],
    });
    assert.equal(inPrefixSub.allowed, true);
    assert.equal(inPrefixSub.decision, 'allow-standing-grant');

    // Escaping additionalTargets must be denied with path-escape-blocked.
    const badExtraTarget = await manager.evaluateInboundAction({
      method: 'fs.write',
      spaceId: 'spc_1',
      botId: 'bot_1',
      cwd: ws,
      relativePath: 'allowed-dir/ok.txt',
      additionalTargets: ['../outside/secret.txt'],
    });
    assert.equal(badExtraTarget.allowed, false);
    assert.equal(badExtraTarget.reason, 'path-escape-blocked');
  });
});

test('classifies Cloud-Share RPCs and enforces unified case-insensitive .env/.kube barrier in evaluateInboundAction', async () => {
  await withOwnedTempDir('wisle-trust-cloud-share-', async (dir) => {
    const ws = path.join(dir, 'workspace');
    fs.mkdirSync(path.join(ws, '.kube'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.env'), 'SECRET=1\n', 'utf8');
    fs.writeFileSync(path.join(ws, '.env.defaults'), 'DEFAULT=1\n', 'utf8');
    fs.writeFileSync(path.join(ws, '.env.example'), 'EXAMPLE=1\n', 'utf8');
    fs.writeFileSync(path.join(ws, '.kube', 'config'), 'kube-secret\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'logo.png'), 'png', 'utf8');

    const authority = createWorkspaceAuthority({ workspace: ws });
    const manager = createDeviceTrustManager({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage(),
      workspaceAuthority: authority,
      confirmNative: async () => ({ approved: true }),
      now: () => 1_797_700_000_000,
    });

    const expectedReadOnly = [
      'host.session.page',
      'host.session.projections',
      'host.session.catalog',
      'host.workspaceFiles.list',
      'host.workspaceFiles.stat',
      'host.workspaceFiles.read',
      'host.workspaceFiles.readImage',
      'host.workspaceFiles.changes',
      'fs.readImage',
      'host.dshBots.read',
    ];
    for (const method of expectedReadOnly) {
      assert.equal(classifyInboundAction(method), 'read-only', `${method} must be read-only`);
    }

    const expectedRun = [
      'host.session.create',
      'host.session.ensureBlank',
      'host.session.prompt',
      'host.session.cancel',
      'host.session.rename',
      'host.workspace.pinSession',
      'host.workspace.unpinSession',
      'host.workspace.archiveSession',
      'host.workspace.unarchiveSession',
      'host.sessionStatus.mark',
      'host.events.result',
      'host.dshBots.mutate',
    ];
    for (const method of expectedRun) {
      assert.equal(classifyInboundAction(method), 'run', `${method} must be run`);
    }

    // Read-only Cloud-Share RPCs pass without popup in enforce mode on safe paths.
    for (const req of [
      { method: 'host.session.page', spaceId: 'sp_hub' },
      { method: 'host.session.projections', spaceId: 'sp_hub' },
      { method: 'host.session.catalog', spaceId: 'sp_hub' },
      { method: 'host.dshBots.read', spaceId: 'sp_hub' },
      { method: 'host.workspaceFiles.read', spaceId: 'sp_hub', relativePath: '.env.defaults' },
      { method: 'fs.read', cwd: ws, relativePath: '.ENV.EXAMPLE' },
      { method: 'fs.readImage', cwd: ws, relativePath: 'logo.png' },
    ]) {
      const res = await manager.evaluateInboundAction(req);
      assert.equal(res.allowed, true, `safe read-only ${req.method} must be allowed`);
      assert.equal(res.decision, 'allow-read-only');
    }

    // Secret `.env*` (case-insensitive) and `.kube`/`.ssh`/`.aws`/`.gnupg` are ALWAYS blocked!
    for (const badReq of [
      { method: 'fs.read', cwd: ws, relativePath: '.env' },
      { method: 'fs.read', cwd: ws, relativePath: '.ENV' },
      { method: 'fs.read', cwd: ws, relativePath: '.Env.local' },
      { method: 'fs.readImage', cwd: ws, relativePath: '.env.production' },
      { method: 'fs.read', cwd: ws, relativePath: '.kube/config' },
      { method: 'fs.read', cwd: ws, relativePath: '.KUBE/config' },
      { method: 'folder_browse', path: path.join(ws, '.kube') },
      { method: 'host.workspaceFiles.read', spaceId: 'sp_hub', relativePath: '.ENV.LOCAL' },
      { method: 'host.workspaceFiles.read', spaceId: 'sp_hub', relativePath: 'infra/.kube/config' },
      { method: 'host.workspaceFiles.read', spaceId: 'sp_hub', relativePath: '../escape.txt' },
    ]) {
      const denied = await manager.evaluateInboundAction(badReq);
      assert.equal(denied.allowed, false, `sensitive/escaping target ${JSON.stringify(badReq)} must be blocked`);
      assert.equal(denied.code, 'DEVICE_TRUST_DENIED');
    }
  });
});

test('DPAPI-sealed Same-Account Owner Live-Share Run Grant scopes strictly to 12 live-share methods and requires verified 3-gate context', async () => {
  await withOwnedTempDir('wisle-trust-owner-grant-', async (dir) => {
    const ws = path.join(dir, 'workspace');
    fs.mkdirSync(ws, { recursive: true });
    const authority = createWorkspaceAuthority({ workspace: ws });
    let nativePromptCalls = 0;

    const manager = createDeviceTrustManager({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage(),
      workspaceAuthority: authority,
      confirmNative: async () => {
        nativePromptCalls += 1;
        return { approved: false };
      },
      now: () => 1_797_700_000_000,
    });

    const validContext = {
      cloudShareEnabled: true,
      isAccountHubSpace: true,
      isSameOwnerActor: true,
      spaceId: 'sp_hub',
      accountHubSpaceId: 'sp_hub',
      actorUserId: 'u_owner',
      ownerUserId: 'u_owner',
    };

    // Before grant issuance, live-share run RPCs are denied in enforce mode.
    const beforeGrant = await manager.evaluateInboundAction(
      { method: 'host.session.prompt', spaceId: 'sp_hub' },
      { ownerLiveShareContext: validContext },
    );
    assert.equal(beforeGrant.allowed, false);
    assert.equal(beforeGrant.reason, 'confirmation-required');

    // Grant issuance strictly forbids destructive & non-live-share methods without prompting native confirmation.
    for (const forbidden of [
      'workspace/delete', 'session/delete', 'host.workspace.delete', 'host.session.delete',
      'fs.write', 'fs.delete', 'subprocess.exec', 'pty.spawn', 'git.commit', 'screen.capture', '*',
    ]) {
      await assert.rejects(
        () => manager.grantOwnerLiveShareRun({ allowedMethods: [forbidden] }),
        (err) => err.code === 'FORBIDDEN_OWNER_LIVE_SHARE_METHOD',
        `must forbid ${forbidden} in Owner Live-Share Run Grant`,
      );
    }

    // Issue DPAPI-sealed grant directly without triggering confirmNative.
    const { grant, state } = await manager.grantOwnerLiveShareRun({
      spaceId: 'sp_hub',
      userId: 'u_owner',
    });
    assert.equal(nativePromptCalls, 0);
    assert.match(grant.grantId, /^olsg_/);
    assert.equal(state.sealIntact, true);
    assert.equal(state.ownerLiveShareRunGrant?.grantId, grant.grantId);

    // All 12 allowed methods pass in enforce mode with verified 3-gate context.
    for (const method of [
      'host.session.create', 'host.session.ensureBlank', 'host.session.prompt', 'host.session.cancel',
      'host.session.rename',
      'host.workspace.pinSession', 'host.workspace.unpinSession',
      'host.workspace.archiveSession', 'host.workspace.unarchiveSession',
      'host.sessionStatus.mark',
      'host.events.result', 'host.dshBots.mutate',
    ]) {
      const ok = await manager.evaluateInboundAction(
        { method, spaceId: 'sp_hub', ...(method === 'host.session.create' || method === 'host.session.ensureBlank' ? { cwd: ws } : {}) },
        { ownerLiveShareContext: validContext },
      );
      assert.equal(ok.allowed, true, `${method} must be allowed by Owner Live-Share Run Grant`);
      assert.equal(ok.decision, 'allow-owner-live-share-run-grant');
      assert.equal(ok.grantId, grant.grantId);
    }

    // Missing or incomplete 3-gate context MUST deny.
    for (const badCtx of [
      undefined,
      null,
      { cloudShareEnabled: false, isAccountHubSpace: true, isSameOwnerActor: true },
      { cloudShareEnabled: true, isAccountHubSpace: false, isSameOwnerActor: true },
      { cloudShareEnabled: true, isAccountHubSpace: true, isSameOwnerActor: false },
      { ...validContext, actorUserId: 'u_other' },
      { ...validContext, spaceId: 'sp_team' },
    ]) {
      const denied = await manager.evaluateInboundAction(
        { method: 'host.session.prompt', spaceId: 'sp_hub' },
        { ownerLiveShareContext: badCtx },
      );
      assert.equal(denied.allowed, false, `bad context ${JSON.stringify(badCtx)} must deny`);
    }

    // Dangerous run/computer-use & delete methods are NEVER allowed by Owner Live-Share Run Grant!
    for (const dangerousReq of [
      { method: 'workspace/delete', spaceId: 'sp_hub' },
      { method: 'session/delete', spaceId: 'sp_hub' },
      { method: 'host.workspace.delete', spaceId: 'sp_hub' },
      { method: 'host.session.delete', spaceId: 'sp_hub' },
      { method: 'fs.write', spaceId: 'sp_hub', cwd: ws, relativePath: 'a.txt' },
      { method: 'fs.delete', spaceId: 'sp_hub', cwd: ws, relativePath: 'a.txt' },
      { method: 'subprocess.exec', spaceId: 'sp_hub', cwd: ws, command: 'npm test' },
      { method: 'pty.spawn', spaceId: 'sp_hub' },
      { method: 'git.commit', spaceId: 'sp_hub', cwd: ws },
      { method: 'screen.capture', spaceId: 'sp_hub' },
    ]) {
      const denied = await manager.evaluateInboundAction(dangerousReq, { ownerLiveShareContext: validContext });
      assert.equal(denied.allowed, false, `${dangerousReq.method} must NEVER be allowed by Owner Live-Share Run Grant`);
    }

    // Tampered seal discards Owner Live-Share Run Grant fail-closed.
    const sealBackup = fs.readFileSync(manager.sealFilePath, 'utf8');
    fs.writeFileSync(manager.sealFilePath, '{"corrupt":true}', 'utf8');
    assert.equal(manager.load().ownerLiveShareRunGrant, null);
    const tamperedDeny = await manager.evaluateInboundAction(
      { method: 'host.session.prompt', spaceId: 'sp_hub' },
      { ownerLiveShareContext: validContext },
    );
    assert.equal(tamperedDeny.allowed, false);
    fs.writeFileSync(manager.sealFilePath, sealBackup, 'utf8');

    // Revocation immediately disables Owner Live-Share Run Grant.
    const revokedState = manager.revokeOwnerLiveShareRun();
    assert.equal(revokedState.ownerLiveShareRunGrant, null);
    const afterRevoke = await manager.evaluateInboundAction(
      { method: 'host.session.prompt', spaceId: 'sp_hub' },
      { ownerLiveShareContext: validContext },
    );
    assert.equal(afterRevoke.allowed, false);

    // Without OS keychain, issuing or revoking throws KEYCHAIN_UNAVAILABLE.
    const noKeychain = createDeviceTrustManager({
      userDataDir: dir,
      safeStorage: createFakeSafeStorage({ available: false }),
      workspaceAuthority: authority,
      confirmNative: async () => ({ approved: true }),
    });
    await assert.rejects(
      () => noKeychain.grantOwnerLiveShareRun(),
      (err) => err.code === 'KEYCHAIN_UNAVAILABLE',
    );
    assert.throws(
      () => noKeychain.revokeOwnerLiveShareRun(),
      (err) => err.code === 'KEYCHAIN_UNAVAILABLE',
    );
  });
});
