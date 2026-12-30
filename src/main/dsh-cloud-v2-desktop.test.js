'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const sqlite = require('node:sqlite');
const { EventEmitter } = require('node:events');

const { withOwnedTempDir, atomicWriteFileSync } = require('../shared/fs-safe');
const {
  DSH_CLOUD_V2_PACKAGE,
  DSH_CLOUD_V2_OVERLAY_FILENAME,
  withoutDshCloudV2Aliases,
  ensureDesktopDshCloudV2Async,
  assertPackagedDshCloudV2,
  inspectProtectedPlacementRecords,
  applyCloudV2OverlayResult,
} = require('./dsh-cloud-v2-desktop');
const { prepareStartupPlugins } = require('./harness-startup-prep');
const { launchHostPhase } = require('./harness-start-phases');
const { DshManager } = require('./dsh');

/**
 * @param {string} root
 * @param {{ peerDependencies?: Record<string, string>, includeClient?: boolean }} [opts]
 */
function makeCloudV2Source(root, { peerDependencies, includeClient = true } = {}) {
  const dir = path.join(root, 'resources', 'vendor', DSH_CLOUD_V2_PACKAGE);
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
  if (includeClient) {
    fs.mkdirSync(path.join(dir, 'client'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'client', 'client.js'), 'export default {};\n', 'utf8');
  }
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: DSH_CLOUD_V2_PACKAGE,
    version: '2.0.0',
    type: 'module',
    exports: { '.': './lib/index.js', './package.json': './package.json' },
    ...(peerDependencies ? { peerDependencies } : {}),
  }, null, 2), 'utf8');
  fs.writeFileSync(path.join(dir, 'lib', 'index.js'), 'export const name = "dsh-cloud-v2";\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'cordis.patch.yml'),
    '- insert:\n    - id: dsh-cloud-v2\n      name: "dsh-cloud-v2"\n',
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'README.md'), '# dsh-cloud-v2\n', 'utf8');
  return dir;
}

/**
 * @param {string} root
 * @param {string} peerName
 */
function makeHarnessWithPeer(root, peerName) {
  const harnessDir = path.join(root, 'harness');
  const peerDir = path.join(harnessDir, 'node_modules', ...peerName.split('/'));
  fs.mkdirSync(peerDir, { recursive: true });
  fs.writeFileSync(path.join(harnessDir, 'package.json'), JSON.stringify({ name: 'harness-root' }), 'utf8');
  fs.writeFileSync(path.join(peerDir, 'package.json'), JSON.stringify({
    name: peerName,
    main: 'index.js',
  }), 'utf8');
  fs.writeFileSync(path.join(peerDir, 'index.js'), 'module.exports = {};\n', 'utf8');
  return harnessDir;
}

/**
 * @param {string} dshHome
 * @param {Array<{ kind: string, entity: string, id: string, state: string, generation: number }>} owners
 */
function seedPlacementDb(dshHome, owners) {
  const dbPath = path.join(dshHome, 'cloud-v2-placement', 'leases.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new sqlite.DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE owners (
        kind TEXT NOT NULL,
        entity TEXT NOT NULL,
        id TEXT NOT NULL,
        state TEXT NOT NULL,
        generation INTEGER NOT NULL,
        PRIMARY KEY(kind, entity)
      );
    `);
    const insert = db.prepare('INSERT INTO owners (kind, entity, id, state, generation) VALUES (?, ?, ?, ?, ?)');
    for (const row of owners) {
      insert.run(row.kind, row.entity, row.id, row.state, row.generation);
    }
  } finally {
    db.close();
  }
  return dbPath;
}

/** @param {Record<string, any>} [overrides] */
function makeController(overrides = {}) {
  /** @type {Array<{ line: string, source: string }>} */
  const logs = [];
  const dsh = Object.assign(new EventEmitter(), {
    state: 'idle',
    logs,
    /** @param {string} line @param {string} [source] */
    log(line, source = 'app') {
      logs.push({ line, source });
    },
    start: async () => 'http://127.0.0.1:3080',
  });
  /** @type {any} */
  const controller = {
    dsh,
    skippedBuiltins: /** @type {Array<{ label: string, error: string }>} */ ([]),
    pluginRecovery: null,
    stripDroppedPlugins: () => ({ ok: true }),
    healDanglingBundles: () => ({ ok: true, removed: [], requiresInstall: [] }),
    yieldPrep: async () => {},
    ensureDesktopInstallPlugin: () => ({ ok: true }),
    prepareLoggedStep: async (_prefix, fn) => fn(),
    prepareOptionalBuiltin: async (label, fn, checkCurrent) => {
      checkCurrent();
      try {
        const res = await fn();
        if (res && res.ok === false) {
          controller.skipBuiltin(label, res.error || 'unknown');
          return null;
        }
        return res;
      } catch (error) {
        controller.skipBuiltin(label, error instanceof Error ? error.message : String(error));
        return null;
      }
    },
    skipBuiltin(label, reason) {
      controller.skippedBuiltins.push({ label, error: String(reason) });
      dsh.log(`${label}不可用，本次启动已跳过：${reason}`, 'app');
    },
    removeDshMarketPreset: () => ({ ok: true, changed: false }),
    removeLegacyDshbotPreset: () => ({ ok: true, changed: false }),
    removeLegacyDshProjectPreset: () => ({ ok: true, changed: false }),
    ensureTaskControlPlugin: async () => ({ ok: true }),
    ensureDshWhalePlugin: async () => ({ ok: true, disabled: true }),
    ensureDshCloudV2Plugin: async () => ({ ok: true, overlayFile: 'C:/cloud-v2.yml', peersHarnessRoot: null }),
    ensureEngineeringPolicyPlugin: async () => ({ ok: true }),
    ensureContinuousModePlugin: async () => ({ ok: true, disabled: true }),
    ensureDesktopOfficeRuntime: async () => ({ ok: true }),
    ensureDesktopUsagePanel: async () => ({ ok: true }),
    ensureSessionSearchOverlay: async () => ({ ok: true }),
    ensureDesktopDshIm: async () => ({ ok: true, disabled: true }),
    ensureDesktopMarket: async () => ({ ok: true }),
    ensureDeepSeekToolsPlugin: async () => ({ ok: true }),
    ensureDshRemotePlugin: async () => ({ ok: true, disabled: true }),
    ensureDshPadPlugin: async () => ({ ok: true, disabled: true }),
    applyDisabledBundles: () => ({ ok: true, changed: false }),
    ...overrides,
  };
  return controller;
}

test('cold-start prepareCloudV2Plugin links peers after extraction, reuses matching root, and restages on root switch', async () => {
  await withOwnedTempDir('wisle-cloudv2-cold-', async (root) => {
    const peerName = '@deepseek-ai/test-peer';
    const sourceDir = makeCloudV2Source(root, { peerDependencies: { [peerName]: '*' } });
    const profileDir = path.join(root, 'profile');
    const harnessDir = makeHarnessWithPeer(root, peerName);
    const canonicalHarness = fs.realpathSync.native(harnessDir);
    const otherHarness = makeHarnessWithPeer(path.join(root, 'alt'), peerName);

    /** @type {any[]} */
    const calls = [];
    const controller = makeController({
      ensureDshCloudV2Plugin: async (opts = {}) => {
        calls.push(opts);
        // Simulate cold start where Phase B runs before harness extraction (no explicit harnessRoot -> peers unavailable/unlinked).
        if (!opts.harnessRoot) {
          return {
            ok: true,
            added: true,
            overlayFile: path.join(profileDir, 'desktop-plugins', DSH_CLOUD_V2_PACKAGE, DSH_CLOUD_V2_OVERLAY_FILENAME),
            peersHarnessRoot: null,
          };
        }
        return ensureDesktopDshCloudV2Async({
          sourceDir,
          profileDir,
          harnessRoot: opts.harnessRoot,
          enabled: true,
        });
      },
    });

    const prepared = await prepareStartupPlugins(controller, { disabledPlugins: [] }, false, () => {});
    assert.equal(calls.length, 1);
    assert.equal(typeof prepared.prepareCloudV2Plugin, 'function');
    assert.equal(prepared.patchFiles.length, 1);

    const linked = await prepared.prepareCloudV2Plugin({ harnessRoot: harnessDir });
    assert.equal(calls.length, 2, 'cold-start null peersHarnessRoot must restage after extraction');
    assert.equal(linked.ok, true);
    assert.equal(linked.peersHarnessRoot, canonicalHarness);
    const linkedPeerPkg = path.join(linked.runtimeDir, 'node_modules', '@deepseek-ai', 'test-peer', 'package.json');
    assert.equal(fs.existsSync(linkedPeerPkg), true);

    // Matching peersHarnessRoot must reuse without restaging
    const matchedController = makeController({
      ensureDshCloudV2Plugin: async (opts = {}) => {
        calls.push(opts);
        return {
          ok: true,
          overlayFile: linked.overlayFile,
          peersHarnessRoot: canonicalHarness,
        };
      },
    });
    const matchedPrepared = await prepareStartupPlugins(matchedController, { disabledPlugins: [] }, false, () => {});
    const reused = await matchedPrepared.prepareCloudV2Plugin({ harnessRoot: harnessDir });
    assert.equal(reused.peersHarnessRoot, canonicalHarness);
    assert.equal(calls.length, 3, 'matching canonical peersHarnessRoot must not restage');

    // Switched harnessRoot must restage
    await matchedPrepared.prepareCloudV2Plugin({ harnessRoot: otherHarness });
    assert.equal(calls.length, 4, 'switched harnessRoot must restage');
    assert.equal(calls[3].harnessRoot, otherHarness);
  });
});

test('prepareCloudV2Plugin recovers from CloudV2 peers unavailable and ignores non-peer failures', async () => {
  /** @type {any[]} */
  const peerCalls = [];
  const recovering = makeController({
    ensureDshCloudV2Plugin: async (opts = {}) => {
      peerCalls.push(opts);
      if (!opts.harnessRoot) throw new Error('CloudV2 peers unavailable: @deepseek-ai/cordis');
      return { ok: true, added: true, overlayFile: 'C:/recovered/cloud-v2.yml', peersHarnessRoot: opts.harnessRoot };
    },
  });
  const prepRecover = await prepareStartupPlugins(recovering, { disabledPlugins: [] }, false, () => {});
  assert.equal(peerCalls.length, 1);
  assert.deepEqual(recovering.skippedBuiltins, [{ label: '云端协同', error: 'CloudV2 peers unavailable: @deepseek-ai/cordis' }]);

  const recovered = await prepRecover.prepareCloudV2Plugin({ harnessRoot: 'C:/extracted/harness' });
  assert.equal(peerCalls.length, 2);
  assert.equal(recovered?.ok, true);
  assert.equal(recovered?.overlayFile, 'C:/recovered/cloud-v2.yml');
  assert.deepEqual(recovering.skippedBuiltins, []);

  // launchHostPhase forwards prepareCloudV2Plugin to dsh.start
  /** @type {any} */
  let capturedStartOpts = null;
  recovering.dsh.start = async (opts) => {
    capturedStartOpts = opts;
    recovering.dsh.state = 'ready';
    return 'http://127.0.0.1:3080';
  };
  await launchHostPhase(recovering, {
    target: { port: 3080 },
    startConfig: {},
    skipUserPlugins: false,
    prepared: prepRecover,
    checkCurrent: () => {},
  });
  assert.equal(capturedStartOpts.prepareCloudV2Plugin, prepRecover.prepareCloudV2Plugin);

  // Non-peer failure stays skipped and is not retried post-extract
  let nonPeerCalls = 0;
  const nonPeer = makeController({
    ensureDshCloudV2Plugin: async () => {
      nonPeerCalls += 1;
      return { ok: false, error: 'missing-source:package.json' };
    },
  });
  const prepBroken = await prepareStartupPlugins(nonPeer, { disabledPlugins: [] }, false, () => {});
  const skipped = await prepBroken.prepareCloudV2Plugin({ harnessRoot: 'C:/extracted/harness' });
  assert.equal(skipped, null);
  assert.equal(nonPeerCalls, 1);
  assert.equal(nonPeer.skippedBuiltins.length, 1);
});

test('post-extract failure prunes invalid overlay from patchFiles and warns on locked/transferred or unreadable placement DB', async () => {
  await withOwnedTempDir('wisle-cloudv2-prune-', async (root) => {
    const dshHome = path.join(root, 'dsh-home');
    const badOverlay = path.join(root, 'profile', 'desktop-plugins', DSH_CLOUD_V2_PACKAGE, DSH_CLOUD_V2_OVERLAY_FILENAME);
    const keepOverlay = path.join(root, 'keep.patch.yml');

    // 1. Protected placement row (REMOTE_OWNED) triggers explicit error warning log + overlay pruning
    seedPlacementDb(dshHome, [
      { kind: 'session', entity: 's-active', id: 'op-1', state: 'ACTIVE', generation: 1 },
      { kind: 'session', entity: 's-remote', id: 'op-2', state: 'REMOTE_OWNED', generation: 2 },
      { kind: 'bot', entity: 'b-frozen', id: 'op-3', state: 'FROZEN', generation: 3 },
    ]);
    assert.deepEqual(inspectProtectedPlacementRecords(dshHome), {
      exists: true,
      protectedCount: 2,
      error: null,
    });

    const controller = makeController({
      ensureDshCloudV2Plugin: async (opts = {}) => {
        if (!opts.harnessRoot) {
          return { ok: true, overlayFile: badOverlay, peersHarnessRoot: null };
        }
        throw new Error('CloudV2 peers unavailable: zod');
      },
    });
    const prepared = await prepareStartupPlugins(controller, { disabledPlugins: [] }, false, () => {});
    assert.ok(prepared.patchFiles.includes(badOverlay));

    const failureResult = await prepared.prepareCloudV2Plugin({ harnessRoot: path.join(root, 'missing-harness') });
    assert.equal(failureResult.ok, false);
    assert.equal(failureResult.removeOverlayFile, badOverlay);

    /** @type {Array<{ line: string, source?: string }>} */
    const warnings = [];
    const pruned = applyCloudV2OverlayResult(
      { patchFiles: [keepOverlay, badOverlay] },
      failureResult,
      { dshHome, log: (line, source) => warnings.push({ line, source }) },
    );
    assert.deepEqual(pruned.patchFiles, [keepOverlay]);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].source, 'error');
    assert.match(warnings[0].line, /2 条锁定或已迁出云端的 placement 记录/);

    // 2. Corrupt/unreadable leases.sqlite also warns instead of staying silent
    const corruptHome = path.join(root, 'corrupt-home');
    const corruptDbPath = path.join(corruptHome, 'cloud-v2-placement', 'leases.sqlite');
    fs.mkdirSync(path.dirname(corruptDbPath), { recursive: true });
    atomicWriteFileSync(corruptDbPath, 'NOT_SQLITE', { mode: 0o600 });
    /** @type {Array<{ line: string, source?: string }>} */
    const corruptWarnings = [];
    applyCloudV2OverlayResult(
      { patchFiles: [badOverlay] },
      { ok: false, removeOverlayFile: badOverlay },
      { dshHome: corruptHome, log: (line, source) => corruptWarnings.push({ line, source }) },
    );
    assert.equal(corruptWarnings.length, 1);
    assert.equal(corruptWarnings[0].source, 'error');
    assert.match(corruptWarnings[0].line, /无法读取/);

    // 3. ACTIVE-only placement DB prunes overlay without emitting a locked-row warning
    const cleanHome = path.join(root, 'clean-home');
    seedPlacementDb(cleanHome, [{ kind: 'session', entity: 's-1', id: 'op-1', state: 'ACTIVE', generation: 1 }]);
    /** @type {Array<{ line: string, source?: string }>} */
    const cleanWarnings = [];
    const cleanOut = applyCloudV2OverlayResult(
      { patchFiles: [keepOverlay, badOverlay] },
      { ok: false, removeOverlayFile: badOverlay },
      { dshHome: cleanHome, log: (line, source) => cleanWarnings.push({ line, source }) },
    );
    assert.deepEqual(cleanOut.patchFiles, [keepOverlay]);
    assert.equal(cleanWarnings.length, 0);

    // 4. DshManager.start() wires prepareCloudV2Plugin post-extract, prunes invalid overlay, and logs warning
    const workspace = path.join(root, 'workspace');
    fs.mkdirSync(workspace, { recursive: true });
    /** @type {any} */
    let seenLaunch = null;
    const manager = new DshManager({
      loadConfig: () => ({ workspace, host: '127.0.0.1', port: 3099 }),
      ensurePackagedHarness: async () => path.join(root, 'extracted-harness'),
      ensureMagpieRuntime: async () => {},
      buildLaunch: (cfg) => {
        seenLaunch = cfg;
        throw new Error('STOP_AFTER_BUILD_LAUNCH');
      },
    });
    await assert.rejects(() => manager.start({
      dshHome,
      patchFiles: [keepOverlay, badOverlay],
      prepareCloudV2Plugin: async ({ harnessRoot }) => {
        assert.equal(harnessRoot, path.join(root, 'extracted-harness'));
        return { ok: false, removeOverlayFile: badOverlay, error: 'boom' };
      },
    }), /STOP_AFTER_BUILD_LAUNCH/);
    assert.deepEqual(seenLaunch.patchFiles, [keepOverlay]);
    assert.ok(manager.logs.some((entry) => entry.includes('2 条锁定或已迁出云端的 placement 记录')));
  });
});

test('Phase C strips dsh-cloud-v2 aliases from disabled bundle lists', async () => {
  assert.deepEqual(
    withoutDshCloudV2Aliases(['dsh-cloud-v2', ' dshcloudv2 ', 'user-plugin']),
    ['user-plugin'],
  );

  /** @type {string[] | null} */
  let applied = null;
  const controller = makeController({
    applyDisabledBundles: (list) => {
      applied = list;
      return { ok: true, changed: false };
    },
  });
  await prepareStartupPlugins(
    controller,
    { disabledPlugins: ['dsh-cloud-v2', 'dshcloudv2', 'user-pack'] },
    false,
    () => {},
  );
  assert.deepEqual(applied, ['user-pack']);
});

test('assertPackagedDshCloudV2 validates client bundle and Harness peer resolution', async () => {
  await withOwnedTempDir('wisle-cloudv2-pkg-', async (root) => {
    const peerName = '@deepseek-ai/pkg-peer';
    const resources = path.join(root, 'resources');
    const harnessDest = makeHarnessWithPeer(root, peerName);

    makeCloudV2Source(root, { peerDependencies: { [peerName]: '*' }, includeClient: true });
    assert.doesNotThrow(() => assertPackagedDshCloudV2({ resources, harnessDest }));

    // Missing peer throws
    const emptyHarness = path.join(root, 'empty-harness');
    fs.mkdirSync(emptyHarness, { recursive: true });
    assert.throws(
      () => assertPackagedDshCloudV2({ resources, harnessDest: emptyHarness }),
      /CloudV2 peers unavailable:/,
    );

    // Missing client/client.js throws
    await withOwnedTempDir('wisle-cloudv2-pkg-noclient-', async (noClientRoot) => {
      makeCloudV2Source(noClientRoot, { includeClient: false });
      assert.throws(
        () => assertPackagedDshCloudV2({
          resources: path.join(noClientRoot, 'resources'),
          harnessDest,
        }),
        /missing client\/client\.js/,
      );
    });
  });
});

test('startCloudServices isolates migration preflight errors and preserves ready && !attached trust boundary', async () => {
  await withOwnedTempDir('wisle-cloudv2-services-', async (root) => {
    const userDataDir = path.join(root, 'user-data');
    const dshHome = path.join(root, 'dsh-home');
    fs.mkdirSync(userDataDir, { recursive: true });
    const switchPath = path.join(dshHome, 'cloud-switches', 'state.json');
    fs.mkdirSync(path.dirname(switchPath), { recursive: true });
    atomicWriteFileSync(switchPath, '{broken json', { mode: 0o600 });

    const prevHome = process.env.DSHD_HOME;
    process.env.DSHD_HOME = dshHome;
    const servicesPath = require.resolve('./app-ready-services');
    const origLoad = /** @type {any} */ (Module)._load;
    const origCached = require.cache[servicesPath];
    delete require.cache[servicesPath];

    /** @type {any} */
    let capturedFoundationOpts = null;
    let reconcileCalls = 0;
    const fakeFoundation = {
      daemonBridge: { beginHostHandshake: () => 'handshake-frame' },
      accounts: { notifyPowerRecovery: async () => {} },
      reconcileOnBoot: async () => { reconcileCalls += 1; },
      dispose: () => {},
    };

    try {
      /** @type {any} */ (Module)._load = function patchedLoad(request, parent, isMain) {
        if (request === 'electron') {
          return { app: { getPath: () => userDataDir, isPackaged: false }, safeStorage: null };
        }
        if (request === './window' && parent?.filename === servicesPath) {
          return {
            getMainWindow: () => null,
            getHarnessWebContents: () => null,
            getHarnessOrigin: () => null,
            onHarnessOriginChange: () => {},
            onMainWindowChange: () => {},
            onPowerRecovery: () => () => {},
            isHarnessLoaded: () => false,
            openHarnessSession: async () => {},
          };
        }
        if (request === './window-registry' && parent?.filename === servicesPath) {
          return { onHarnessViewEvent: () => {} };
        }
        if (request === './cloud-v2' && parent?.filename === servicesPath) {
          return {
            createCloudV2Foundation: (opts) => {
              capturedFoundationOpts = opts;
              return fakeFoundation;
            },
          };
        }
        return origLoad.call(this, request, parent, isMain);
      };

      const { startCloudServices } = require('./app-ready-services');
      /** @type {Array<{ line: string, category: string }>} */
      const logs = [];
      const dsh = Object.assign(new EventEmitter(), {
        state: 'ready',
        attached: true,
        baseUrl: 'http://127.0.0.1:3080',
        sessionCookie: 'sid=1',
        placementHandshake: null,
        log: (line, category = 'app') => logs.push({ line, category }),
      });
      /** @type {any} */
      const state = { cloudV2: null, desktopResources: null };

      await startCloudServices(state, dsh, null, undefined);

      assert.equal(state.cloudV2, fakeFoundation, 'migration failure must not skip installCloudV2Foundation');
      assert.equal(dsh.placementHandshake, fakeFoundation.daemonBridge.beginHostHandshake);
      assert.ok(logs.some((entry) => /云端迁移预检未完成/.test(entry.line)));
      assert.equal(capturedFoundationOpts.getDaemonBaseUrl(), null, 'attached host must return null daemon URL');
      assert.equal(reconcileCalls, 0, 'attached host must not trigger reconcileOnBoot');

      dsh.attached = false;
      assert.equal(capturedFoundationOpts.getDaemonBaseUrl(), 'http://127.0.0.1:3080');
      dsh.emit('state', { state: 'ready' });
      assert.equal(reconcileCalls, 1, 'ready && !attached must trigger reconcileOnBoot');
    } finally {
      /** @type {any} */ (Module)._load = origLoad;
      delete require.cache[servicesPath];
      if (origCached) require.cache[servicesPath] = origCached;
      if (prevHome === undefined) delete process.env.DSHD_HOME;
      else process.env.DSHD_HOME = prevHome;
    }
  });
});
