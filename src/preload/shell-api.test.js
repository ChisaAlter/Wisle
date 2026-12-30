const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

function fakeRenderer() {
  return {
    invoke: () => Promise.resolve(),
    send: () => {},
    on: () => {},
    removeListener: () => {},
  };
}

function loadPreload(argv = ['electron'], electronExtras = {}) {
  const electronPath = require.resolve('electron');
  const preloadPath = require.resolve('./index');
  const cachedElectron = require.cache[electronPath];
  const cachedPreload = require.cache[preloadPath];
  const previousArgv = process.argv.slice();
  const previousMainFrame = Object.getOwnPropertyDescriptor(process, 'isMainFrame');
  if (!previousMainFrame) Object.defineProperty(process, 'isMainFrame', { configurable: true, value: true });
  let exposed = null;
  const exposures = {};

  require.cache[electronPath] = {
    id: electronPath,
    filename: electronPath,
    loaded: true,
    exports: {
      contextBridge: {
        exposeInMainWorld(name, api) {
          exposed = { name, api };
          exposures[name] = api;
        },
      },
      ipcRenderer: fakeRenderer(),
      ...electronExtras,
    },
  };
  process.argv.splice(0, process.argv.length, ...argv);
  delete require.cache[preloadPath];

  try {
    return { exports: require('./index'), exposed, exposures };
  } finally {
    process.argv.splice(0, process.argv.length, ...previousArgv);
    if (!previousMainFrame) delete process.isMainFrame;
    if (cachedElectron) require.cache[electronPath] = cachedElectron;
    else delete require.cache[electronPath];
    if (cachedPreload) require.cache[preloadPath] = cachedPreload;
    else delete require.cache[preloadPath];
  }
}

const mainFrameRestorers = new WeakMap();

function withMainFrame(t, value) {
  if (!mainFrameRestorers.has(t)) {
    const previous = Object.getOwnPropertyDescriptor(process, 'isMainFrame');
    mainFrameRestorers.set(t, previous || null);
    t.after(() => {
      const saved = mainFrameRestorers.get(t);
      if (saved) Object.defineProperty(process, 'isMainFrame', saved);
      else delete process.isMainFrame;
    });
  }
  Object.defineProperty(process, 'isMainFrame', { configurable: true, value });
}

const { buildShellApi, shellRole, remoteFeatureEnabled } = loadPreload().exports;

test('older desktop integrations use the same three Harness-only Whale UI channels', async () => {
  const renderer = { ...fakeRenderer(), invoke: async (...args) => args };
  const api = buildShellApi('harness', renderer);
  for (const [suffix, channel] of [['Viewer', 'viewer'], ['Api', 'api'], ['Bundle', 'bundle']]) {
    const legacy = 'openui' + suffix;
    assert.equal(api[legacy], api['whaleUi' + suffix]);
    assert.deepEqual(await api[legacy](), ['shell:whale-ui-' + channel]);
    for (const role of ['boot', 'launcher', 'pet', 'pet-live2d']) {
      assert.equal(buildShellApi(role, renderer)[legacy], undefined);
    }
  }
});

test('targeted plugin recovery forwards names only from the launcher surface', async () => {
  const calls = [];
  const renderer = { ...fakeRenderer(), invoke: async (...args) => { calls.push(args); return { ok: true }; } };
  const launcher = buildShellApi('launcher', renderer);
  assert.equal(typeof launcher.disableSuspectsAndStart, 'function');
  await launcher.disableSuspectsAndStart(['dsh-tavern']);
  assert.deepEqual(calls, [['shell:disable-suspects-and-start', ['dsh-tavern']]]);
  for (const role of ['boot', 'harness', 'pet', 'pet-live2d']) {
    assert.equal(buildShellApi(role, renderer)?.disableSuspectsAndStart, undefined);
  }
});

test('page reload forwards through the protected Harness-only channel', async () => {
  const calls = [];
  const cancelled = { proceeded: false, code: 'cancelled' };
  const renderer = { ...fakeRenderer(), invoke: async (...args) => { calls.push(args); return cancelled; } };
  assert.deepEqual(await buildShellApi('harness', renderer).reloadPage(), cancelled);
  assert.deepEqual(calls, [['shell:reload-page']]);
  for (const role of ['boot', 'launcher', 'pet', 'pet-live2d']) {
    assert.equal(buildShellApi(role, renderer).reloadPage, undefined);
  }
});

test('workspace directory picker forwards options and path/null results only from the Harness role', async (t) => {
  withMainFrame(t, true);
  const calls = [];
  const selected = path.join(__dirname, 'workspace');
  const options = { defaultPath: path.dirname(selected), title: 'Choose a workspace' };
  const failure = new Error('Native picker failed');
  const renderer = { ...fakeRenderer(), invoke: async (...args) => {
    calls.push(args);
    if (calls.length === 3) throw failure;
    return calls.length === 1 ? selected : null;
  } };
  const { exposures } = loadPreload(['electron', '--dshd-shell-role=harness'], { ipcRenderer: renderer });
  assert.equal(await exposures.shell.pickWorkspaceDirectory(options), selected);
  assert.equal(await exposures.shell.pickWorkspaceDirectory(), null);
  await assert.rejects(() => exposures.shell.pickWorkspaceDirectory({}), error => error === failure);
  assert.deepEqual(calls, [
    ['shell:pick-workspace-directory', options],
    ['shell:pick-workspace-directory'],
    ['shell:pick-workspace-directory', {}],
  ]);
  for (const role of ['boot', 'launcher', 'pet', 'pet-live2d']) {
    assert.equal(buildShellApi(role, renderer).pickWorkspaceDirectory, undefined);
  }
});

test('Whale UI shell calls forward unchanged only from the harness role', async () => {
  const calls = [];
  const viewer = '<!doctype html><title>trusted viewer</title>';
  const result = { status: 400, body: { error: { message: 'title is required' } } };
  const renderer = { ...fakeRenderer(), invoke: async (channel, ...args) => {
    calls.push([channel, ...args]);
    return channel === 'shell:whale-ui-viewer' ? viewer : channel === 'shell:whale-ui-bundle' ? 'd2hhbGU=' : result;
  } };
  const api = buildShellApi('harness', renderer);
  const request = { path: '/api/wiki', query: { title: '' } };
  assert.equal(await api.whaleUiViewer(), viewer);
  assert.deepEqual(await api.whaleUiApi(request), result);
  assert.equal(await api.whaleUiBundle({ name: 'mermaid.js' }), 'd2hhbGU=');
  assert.deepEqual(calls, [['shell:whale-ui-viewer'], ['shell:whale-ui-api', request], ['shell:whale-ui-bundle', { name: 'mermaid.js' }]]);
  for (const role of ['boot', 'launcher', 'pet', 'pet-live2d']) {
    const other = buildShellApi(role, renderer);
    assert.equal(other.whaleUiViewer, undefined);
    assert.equal(other.whaleUiApi, undefined);
    assert.equal(other.whaleUiBundle, undefined);
  }
});

test('shellRole accepts only explicit desktop roles', () => {
  assert.equal(shellRole(['electron', '--dshd-shell-role=boot']), 'boot');
  assert.equal(shellRole(['electron', '--dshd-shell-role=harness']), 'harness');
  assert.equal(shellRole(['electron', '--dshd-shell-role=launcher']), 'launcher');
  assert.equal(shellRole(['electron', '--dshd-shell-role=pet']), 'pet');
  assert.equal(shellRole(['electron', '--dshd-shell-role=marketplace']), null);
  assert.equal(shellRole(['electron', '--dshd-shell-role=admin']), null);
  assert.equal(shellRole(['electron']), null);
});

test('sandbox preload entry is self-contained and exposes the selected role', () => {
  const source = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
  assert.doesNotMatch(source, /require\(\s*['"]\.{1,2}[\\/]/);

  const { exposed } = loadPreload(['electron', '--dshd-shell-role=boot']);
  assert.equal(exposed?.name, 'shell');
  assert.equal(typeof exposed?.api.getState, 'function');
  assert.equal(exposed?.api.writeFile, undefined);
});

test('slim launchers use the external desktop updater without exposing in-process update center channels', async () => {
  const calls = [];
  const ipcRenderer = { ...fakeRenderer(), invoke: async (channel) => calls.push(channel) };
  const argv = ['electron', '--dshd-shell-role=launcher'];
  const slim = loadPreload([...argv, '--dshd-slim-launcher=1'], { ipcRenderer }).exposed.api;
  assert.equal(Object.hasOwn(slim, 'updateCenter'), false);
  await slim.checkUpdate();
  await slim.installUpdate();
  assert.deepEqual(calls, ['shell:check-update', 'shell:install-update']);

  for (const role of ['launcher', 'harness']) {
    calls.length = 0;
    const api = loadPreload(['electron', `--dshd-shell-role=${role}`], { ipcRenderer }).exposed.api;
    await api.updateCenter.state();
    await api.updateCenter.open();
    await api.updateCenter.command('check');
    assert.deepEqual(calls, ['shell:update-center-state', 'shell:update-center-open', 'shell:update-center-command']);
  }
});

test('desktop roles expose their native platform, arch, and hostname before the document exists', (t) => {
  const os = require('node:os');
  withMainFrame(t, true);
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  delete globalThis.document;
  try {
    for (const role of ['boot', 'harness', 'launcher']) {
      const { exposures } = loadPreload(['electron', `--dshd-shell-role=${role}`]);
      assert.equal(exposures.shell.platform, process.platform);
      assert.equal(exposures.shell.arch, process.arch);
      assert.equal(exposures.shell.hostname, os.hostname());
    }
    const { exposures: petExposures } = loadPreload(['electron', '--dshd-shell-role=pet']);
    assert.equal(petExposures.shell.platform, undefined);
    assert.equal(petExposures.shell.arch, undefined);
    assert.equal(petExposures.shell.hostname, undefined);
  } finally {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
  }
});

test('sandboxed preload falls back to process.arch and host env when os module is unavailable', (t) => {
  const Module = require('node:module');
  withMainFrame(t, true);
  const originalLoad = Module._load;
  const previousEnv = {
    COMPUTERNAME: process.env.COMPUTERNAME,
    HOSTNAME: process.env.HOSTNAME,
    HOST: process.env.HOST,
  };
  process.env.COMPUTERNAME = 'SANDBOX-HOST';
  delete process.env.HOSTNAME;
  delete process.env.HOST;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'os') {
      throw new Error('module not found: os');
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const { exposures } = loadPreload(['electron', '--dshd-shell-role=harness']);
    assert.equal(exposures.shell.platform, process.platform);
    assert.equal(exposures.shell.arch, process.arch);
    assert.equal(exposures.shell.hostname, 'SANDBOX-HOST');
  } finally {
    Module._load = originalLoad;
    for (const [key, val] of Object.entries(previousEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
});

test('boot preload exposes recovery but no workspace mutation', () => {
  const api = buildShellApi('boot', fakeRenderer());
  assert.equal(typeof api.restart, 'function');
  assert.equal(typeof api.getState, 'function');
  assert.equal(typeof api.saveBootLog, 'function');
  // The launcher bridge: boot failures jump to the Recovery Board.
  assert.equal(typeof api.openLauncher, 'function');
  assert.equal(api.writeFile, undefined);
  assert.equal(api.installPlugin, undefined);
  assert.equal(api.saveConfig, undefined);
  assert.equal(api.openDshHome, undefined);
});

test('marketplace preload role is not exposed', () => {
  assert.equal(buildShellApi('marketplace', fakeRenderer()), null);

  const { exposed } = loadPreload(['electron', '--dshd-shell-role=marketplace']);
  assert.equal(exposed, null);
});

test('pet preload exposes only state, drag, menu, and theme controls', () => {
  const api = buildShellApi('pet', fakeRenderer());
  assert.equal(typeof api.getState, 'function');
  assert.equal(typeof api.commitDrag, 'function');
  assert.equal(typeof api.openMenu, 'function');
  assert.equal(typeof api.onState, 'function');
  assert.equal(typeof api.onTheme, 'function');
  assert.equal(api.writeFile, undefined);
  assert.equal(api.saveConfig, undefined);
  assert.equal(api.openLauncher, undefined);
  assert.equal(Object.keys(api).sort().join(','), 'commitDrag,getState,onState,onTheme,openMenu');
});

test('preload no longer exposes the removed proactive dispatch bridge on any role', () => {
  const renderer = fakeRenderer();
  for (const role of ['harness', 'boot', 'launcher', 'pet', 'pet-live2d']) {
    assert.equal(buildShellApi(role, renderer).proactive, undefined);
  }
});

test('pet-live2d preload omits unimplemented live2d-respond and live2d-alert bindings', () => {
  const api = buildShellApi('pet-live2d', fakeRenderer());
  assert.equal(api.respondApproval, undefined);
  assert.equal(api.onAlert, undefined);
  assert.equal(typeof api.onLocale, 'function');
});

test('harness preload keeps work loops and remote controls', () => {
  const api = buildShellApi('harness', fakeRenderer(), true);
  assert.equal(api.visualReplyIsolation, true);
  assert.equal(buildShellApi('boot', fakeRenderer()).visualReplyIsolation, undefined);
  assert.equal(typeof api.writeFile, 'function');
  assert.equal(typeof api.listEditors, 'function');
  assert.equal(typeof api.openInEditor, 'function');
  assert.equal(typeof api.showItemInFolder, 'function');
  assert.equal(typeof api.openDshHome, 'function');
  assert.equal(typeof api.openLauncher, 'function');
  assert.equal(typeof api.openWithSystemDefault, 'function');
  assert.equal(typeof api.ptyCreate, 'function');
  assert.equal(typeof api.previewOpen, 'function');
  assert.equal(typeof api.previewWorkspaceFile, 'function');
  assert.equal(typeof api.previewOpenFileWindow, 'function');
  assert.equal(typeof api.onOpenPreviewUrl, 'function');
  assert.equal(typeof api.gitCommitPreview, 'function');
  assert.equal(typeof api.gitCommit, 'function');
  assert.equal(typeof api.listWallpaperCatalog, 'function');
  assert.equal(typeof api.downloadWallpaper, 'function');
  assert.equal(typeof api.previewHardReload, 'function');
  assert.equal(typeof api.previewStop, 'function');
  assert.equal(typeof api.previewZoomIn, 'function');
  assert.equal(typeof api.previewZoomOut, 'function');
  assert.equal(typeof api.previewResetZoom, 'function');
  assert.equal(typeof api.previewSetColorScheme, 'function');
  assert.equal(typeof api.previewClearCookies, 'function');
  assert.equal(typeof api.previewClearCache, 'function');
  assert.equal(typeof api.previewCaptureScreenshot, 'function');
  assert.equal(typeof api.previewPickElement, 'function');
  assert.equal(typeof api.previewCancelPick, 'function');
  assert.equal(typeof api.previewSetAnnotationTheme, 'function');
  assert.equal(typeof api.previewOpenPictureInPicture, 'function');
  assert.equal(typeof api.previewClosePictureInPicture, 'function');
  assert.equal(typeof api.previewStartRecording, 'function');
  assert.equal(typeof api.previewStopRecording, 'function');
  assert.equal(typeof api.onPreviewRecordingFrame, 'function');
  assert.equal(typeof api.previewSaveRecording, 'function');
  assert.equal(typeof api.previewRevealArtifact, 'function');
  assert.equal(typeof api.previewCopyArtifactToClipboard, 'function');
  // The preview-automation chain was deleted; no role may expose it.
  for (const key of Object.keys(api)) {
    assert.ok(!key.startsWith('previewAutomation'), `${key} must not be exposed`);
  }
  assert.equal(typeof api.getRemote, 'function');
  assert.equal(typeof api.saveRemote, 'function');
  assert.equal(typeof api.rotateRemoteToken, 'function');
  assert.equal(typeof api.revokeRemotePairingLink, 'function');
  assert.equal(typeof api.unbindRemoteDevice, 'function');
  assert.equal(typeof api.renameRemoteDevice, 'function');
  assert.equal(api.saveBootLog, undefined);
});

test('boot preload omits guest preview IPC', () => {
  const api = buildShellApi('boot', fakeRenderer());
  assert.equal(api.listEditors, undefined);
  assert.equal(api.openInEditor, undefined);
  assert.equal(api.showItemInFolder, undefined);
  assert.equal(api.openWithSystemDefault, undefined);
  assert.equal(api.previewOpen, undefined);
  assert.equal(api.previewHardReload, undefined);
  assert.equal(api.previewStop, undefined);
  assert.equal(api.previewZoomIn, undefined);
  assert.equal(api.previewZoomOut, undefined);
  assert.equal(api.previewResetZoom, undefined);
  assert.equal(api.previewSetColorScheme, undefined);
  assert.equal(api.previewClearCookies, undefined);
  assert.equal(api.previewClearCache, undefined);
  assert.equal(api.previewCaptureScreenshot, undefined);
  assert.equal(api.previewPickElement, undefined);
  assert.equal(api.previewCancelPick, undefined);
  assert.equal(api.previewSetAnnotationTheme, undefined);
  assert.equal(api.previewOpenPictureInPicture, undefined);
  assert.equal(api.previewClosePictureInPicture, undefined);
  assert.equal(api.previewStartRecording, undefined);
  assert.equal(api.previewStopRecording, undefined);
  assert.equal(api.onPreviewRecordingFrame, undefined);
  assert.equal(api.previewSaveRecording, undefined);
  assert.equal(api.previewRevealArtifact, undefined);
  assert.equal(api.previewCopyArtifactToClipboard, undefined);
  assert.equal(api.previewAutomationStatus, undefined);
});

test('remote flag reaches the preload via additionalArguments, not a copy', () => {
  // No hardcoded copy of REMOTE_FEATURE_ENABLED in the preload anymore.
  const preloadSrc = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
  assert.doesNotMatch(preloadSrc, /const REMOTE_FEATURE_ENABLED = (true|false);/);

  // Main passes the config.js flag into the harness view argv.
  const windowSrc = fs.readFileSync(path.join(__dirname, '../main/window.js'), 'utf8');
  assert.match(windowSrc, /--dshd-remote-feature=\$\{REMOTE_FEATURE_ENABLED \? '1' : '0'\}/);

  assert.equal(remoteFeatureEnabled(['electron', '--dshd-remote-feature=1']), true);
  assert.equal(remoteFeatureEnabled(['electron', '--dshd-remote-feature=0']), false);
  // Missing argument fails closed: remote methods stay hidden.
  assert.equal(remoteFeatureEnabled(['electron']), false);
});

test('long-lived pairing link revocation forwards only from the Harness bridge', async () => {
  const calls = [];
  const renderer = { ...fakeRenderer(), invoke: async (...args) => { calls.push(args); return { enabled: true }; } };
  const api = buildShellApi('harness', renderer, true);
  assert.deepEqual(await api.revokeRemotePairingLink(), { enabled: true });
  assert.deepEqual(calls, [['shell:revoke-remote-pairing-link']]);
  for (const role of ['boot', 'launcher', 'pet', 'pet-live2d']) {
    assert.equal(buildShellApi(role, renderer, true)?.revokeRemotePairingLink, undefined);
  }
});

test('harness preload omits remote controls when the feature flag is off', () => {
  for (const api of [
    buildShellApi('harness', fakeRenderer(), false),
    loadPreload(['electron', '--dshd-shell-role=harness']).exposed?.api,
  ]) {
    assert.ok(api);
    assert.equal(api.getRemote, undefined);
    assert.equal(api.saveRemote, undefined);
    assert.equal(api.rotateRemoteToken, undefined);
    assert.equal(api.revokeRemotePairingLink, undefined);
    assert.equal(api.unbindRemoteDevice, undefined);
    assert.equal(api.renameRemoteDevice, undefined);
    assert.equal(typeof api.writeFile, 'function');
  }
  const enabled = loadPreload(['electron', '--dshd-shell-role=harness', '--dshd-remote-feature=1']).exposed?.api;
  assert.equal(typeof enabled?.getRemote, 'function');
});

test('harness preload exposes installMarketplacePlugin and omits deleted and seed install bindings', () => {
  const api = buildShellApi('harness', fakeRenderer());
  assert.equal(typeof api.installMarketplacePlugin, 'function');
  assert.equal(typeof api.checkMarketplaceUpdates, 'function');
  assert.equal(typeof api.updateMarketplacePlugin, 'function');
  assert.equal(typeof api.updateMarketplacePlugins, 'function');
  assert.equal(typeof api.getMarketplaceState, 'function');
  assert.equal(typeof api.getMarketplaceDetails, 'function');
  assert.equal(typeof api.setMarketplaceFavorite, 'function');
  assert.equal(api.seedInstallDraft, undefined);
  assert.equal(api.onSeedInstallDraft, undefined);

  const deletedMethods = [
    'refreshMarketplace',
    'installPlugin',
    'openMarketplace',
    'disablePlugins',
    'dragStart',
    'dragMove',
    'respondApproval',
    'onAlert',
  ];
  for (const role of ['boot', 'harness', 'launcher', 'pet', 'pet-live2d']) {
    const roleApi = buildShellApi(role, fakeRenderer());
    for (const method of deletedMethods) {
      assert.equal(roleApi[method], undefined, `${role} should not expose ${method}`);
    }
  }
});

test('launcher preload exposes import, releases, and forensics', () => {
  const api = buildShellApi('launcher', fakeRenderer());
  assert.equal(typeof api.scanImport, 'function');
  assert.equal(typeof api.runImport, 'function');
  assert.equal(typeof api.cancelImport, 'function');
  assert.equal(typeof api.onImportProgress, 'function');
  assert.equal(typeof api.pickImportSource, 'function');
  assert.equal(typeof api.pickSkillDir, 'function');
  assert.equal(typeof api.listReleases, 'function');
  assert.equal(typeof api.installRelease, 'function');
  assert.equal(typeof api.pluginForensics, 'function');
  assert.equal(typeof api.startDesktop, 'function');
  assert.equal(typeof api.skipUserPlugins, 'function');
  assert.equal(typeof api.retryFullPlugins, 'function');
  assert.equal(api.writeFile, undefined);
  assert.equal(api.installPlugin, undefined);
});

test('boot preload cannot import data or install a release', () => {
  const api = buildShellApi('boot', fakeRenderer());
  assert.equal(api.scanImport, undefined);
  assert.equal(api.runImport, undefined);
  assert.equal(api.cancelImport, undefined);
  assert.equal(api.onImportProgress, undefined);
  assert.equal(api.installRelease, undefined);
  assert.equal(api.pluginForensics, undefined);
});

test('harness preload exposes __DSH_HOST_PATHS__ pathFor with safe fallback', () => {
  const { exposures } = loadPreload(
    ['electron', '--dshd-shell-role=harness'],
    { webUtils: { getPathForFile: (f) => (f && f._ok ? '/abs/' + f.name : '') } },
  );
  const bridge = exposures.__DSH_HOST_PATHS__;
  assert.equal(typeof bridge?.pathFor, 'function');
  assert.equal(bridge.pathFor({ name: 'a.ts', _ok: true }), '/abs/a.ts');
  assert.equal(bridge.pathFor(null), '');
});

test('non-harness roles do not expose __DSH_HOST_PATHS__', () => {
  const { exposures } = loadPreload(
    ['electron', '--dshd-shell-role=boot'],
    { webUtils: { getPathForFile: () => '/x' } },
  );
  assert.equal(exposures.__DSH_HOST_PATHS__, undefined);
});

test('harness preload exposes __DSH_LOCALE__ read() and onChange() on main frame only', async (t) => {
  withMainFrame(t, true);
  const invoked = [];
  const sent = [];
  const { exposures } = loadPreload(
    ['electron', '--dshd-shell-role=harness'],
    {
      webUtils: { getPathForFile: () => '' },
      ipcRenderer: {
        ...fakeRenderer(),
        invoke: (...args) => { invoked.push(args); return Promise.resolve({ languages: ['en-US'], preference: null }); },
        send: (...args) => { sent.push(args); },
      },
    },
  );
  const localeBridge = exposures.__DSH_LOCALE__;
  assert.equal(typeof localeBridge?.read, 'function');
  assert.equal(typeof localeBridge?.onChange, 'function');
  const boot = await localeBridge.read();
  assert.deepEqual(boot, { languages: ['en-US'], preference: null });
  assert.deepEqual(invoked, [['dsh-desktop:locale-bootstrap']]);
  localeBridge.onChange('ja');
  assert.deepEqual(sent, [['dsh-desktop:locale-changed', 'ja']]);

  for (const role of ['boot', 'launcher', 'pet', 'pet-live2d']) {
    const other = loadPreload(['electron', `--dshd-shell-role=${role}`]);
    assert.equal(other.exposures.__DSH_LOCALE__, undefined, `${role} must not expose __DSH_LOCALE__`);
  }

  withMainFrame(t, false);
  const subframe = loadPreload(['electron', '--dshd-shell-role=harness']);
  assert.equal(subframe.exposures.__DSH_LOCALE__, undefined, 'subframe must not expose __DSH_LOCALE__');
});

test('harness preload exposes upstream dshDesktop.updates/browser and dshPlatform bridges', () => {
  const { exposures } = loadPreload(
    ['electron', '--dshd-shell-role=harness'],
    { webUtils: { getPathForFile: () => '' } },
  );
  const updates = exposures.dshDesktop?.updates;
  assert.equal(exposures.dshDesktop?.onboarding, false);
  assert.equal(typeof updates?.status, 'function');
  assert.equal(typeof updates?.open, 'function');
  assert.equal(typeof updates?.subscribe, 'function');
  assert.equal(typeof updates?.channels?.get, 'function');
  assert.equal(typeof updates?.channels?.set, 'function');
  assert.equal(typeof updates?.channels?.subscribe, 'function');
  const browser = exposures.dshDesktop?.browser;
  assert.equal(typeof browser?.acquire, 'function');
  assert.equal(typeof browser?.release, 'function');
  assert.equal(typeof browser?.onOpenRequested, 'function');
  const platform = exposures.dshPlatform;
  assert.equal(typeof platform?.open, 'function');
  assert.equal(typeof platform?.setBounds, 'function');
  assert.equal(typeof platform?.close, 'function');
  const fileActions = exposures.dshDesktop?.fileActions;
  assert.equal(typeof fileActions?.save, 'function');
  assert.equal(typeof fileActions?.readClipboardImage, 'function');
  const fileDrag = exposures.dshDesktop?.fileDrag;
  assert.equal(typeof fileDrag?.prepare, 'function');
  assert.equal(typeof fileDrag?.cancel, 'function');
  assert.equal(typeof fileDrag?.start, 'function');
  assert.equal(typeof fileDrag?.release, 'function');
  assert.equal(typeof exposures.dshDesktop?.deviceInfo, 'function');
  const locale = exposures.__DSH_LOCALE__;
  assert.equal(typeof locale?.read, 'function');
  assert.equal(typeof locale?.onChange, 'function');
});

test('non-harness roles and subframes do not expose fileActions, fileDrag, deviceInfo, or __DSH_LOCALE__', (t) => {
  withMainFrame(t, true);
  const boot = loadPreload(['electron', '--dshd-shell-role=boot']).exposures;
  assert.equal(boot.dshDesktop, undefined);
  assert.equal(boot.__DSH_LOCALE__, undefined);

  withMainFrame(t, false);
  const subframe = loadPreload(['electron', '--dshd-shell-role=harness']).exposures;
  assert.equal(subframe.dshDesktop, undefined);
  assert.equal(subframe.__DSH_LOCALE__, undefined);
});

test('dshDesktop.keyboard.subscribe filters iframe and webview shortcuts by activeElement and frameName', (t) => {
  withMainFrame(t, true);
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const savedIFrame = Object.getOwnPropertyDescriptor(globalThis, 'HTMLIFrameElement');
  class MockHTMLIFrameElement {
    constructor({ name, connected, selector }) {
      this.name = name;
      this.isConnected = connected;
      this._selector = selector;
    }
    matches(sel) { return sel.includes(this._selector); }
  }
  globalThis.HTMLIFrameElement = MockHTMLIFrameElement;
  globalThis.document = { activeElement: null, documentElement: null };
  t.after(() => {
    if (savedDocument) Object.defineProperty(globalThis, 'document', savedDocument);
    else delete globalThis.document;
    if (savedIFrame) Object.defineProperty(globalThis, 'HTMLIFrameElement', savedIFrame);
    else delete globalThis.HTMLIFrameElement;
  });

  const listeners = new Map();
  const { exposures } = loadPreload(['electron', '--dshd-shell-role=harness'], {
    ipcRenderer: {
      ...fakeRenderer(),
      on: (ch, fn) => listeners.set(ch, fn),
      removeListener: (ch, fn) => { if (listeners.get(ch) === fn) listeners.delete(ch); },
    },
  });
  const received = [];
  const unsub = exposures.dshDesktop.keyboard.subscribe((input) => received.push(input));
  const emit = (payload) => listeners.get('shell:shortcuts-input')({}, payload);

  // Regular keyboard events pass through regardless of activeElement.
  emit({ kind: 'keyboard', frameName: '', code: 'KeyK' });
  assert.equal(received.length, 1);

  // Iframe event dropped when activeElement is null or wrong selector or wrong frameName.
  emit({ kind: 'iframe', frameName: 'preview-1', code: 'KeyW' });
  assert.equal(received.length, 1);

  globalThis.document.activeElement = new MockHTMLIFrameElement({
    name: 'preview-1', connected: true, selector: 'iframe[data-html-preview]',
  });
  emit({ kind: 'iframe', frameName: 'other', code: 'KeyW' });
  assert.equal(received.length, 1);
  emit({ kind: 'iframe', frameName: '', code: 'KeyW' });
  assert.equal(received.length, 1);
  emit({ kind: 'iframe', frameName: 'preview-1', code: 'KeyW' });
  assert.equal(received.length, 2);

  // Webview event requires matching webview[data-sidebar-browser-frame], connected, and name attribute.
  globalThis.document.activeElement = {
    isConnected: true,
    matches: (sel) => sel === 'webview[data-sidebar-browser-frame]',
    getAttribute: (attr) => (attr === 'name' ? 'lease-1' : null),
  };
  emit({ kind: 'webview', frameName: 'lease-2', code: 'KeyR' });
  assert.equal(received.length, 2);
  emit({ kind: 'webview', frameName: 'lease-1', code: 'KeyR' });
  assert.equal(received.length, 3);

  unsub();
  assert.equal(listeners.has('shell:shortcuts-input'), false);
});

test('harness main-frame keeps component management launcher-only after the account entry is retired', (t) => {
  withMainFrame(t, true);
  const { exposures } = loadPreload(['electron', '--dshd-shell-role=harness']);
  assert.equal(exposures.dshDesktop?.whaleBridge, undefined);
  for (const action of ['componentsList', 'componentsInstall', 'componentsStart', 'componentsStop',
    'componentsUpdate', 'componentsRollback', 'componentsUninstall', 'componentsOpen']) {
    assert.equal(exposures.shell[action], undefined, `${action} must remain launcher-only`);
  }
});

test('harness render hints carry the low-power GPU flag from the view arguments', (t) => {
  withMainFrame(t, true);
  assert.deepEqual(loadPreload(['electron', '--dshd-shell-role=harness']).exposures.dshDesktop.renderHints, { lowPowerGpu: false });
  assert.deepEqual(loadPreload(['electron', '--dshd-shell-role=harness', '--dshd-low-power-gpu=1']).exposures.dshDesktop.renderHints,
    { lowPowerGpu: true });
});

test('harness subframes do not expose shell privileges', (t) => {
  withMainFrame(t, false);
  const { exposures } = loadPreload(['electron', '--dshd-shell-role=harness']);
  assert.equal(exposures.dshDesktop, undefined);
  assert.equal(exposures.shell, undefined);
});

test('desktop shell main frames track fullscreen until the boot page gives way to a blank document', async (t) => {
  withMainFrame(t, true);
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => {
    if (savedWindow) Object.defineProperty(globalThis, 'window', savedWindow);
    else delete globalThis.window;
    if (savedDocument) Object.defineProperty(globalThis, 'document', savedDocument);
    else delete globalThis.document;
  });
  for (const role of ['boot', 'harness', 'launcher']) {
    const attributes = new Set();
    const root = {
      dataset: {},
      hasAttribute: (name) => attributes.has(name),
      toggleAttribute(name, value) { if (value) attributes.add(name); else attributes.delete(name); },
    };
    globalThis.window = { addEventListener() {} };
    globalThis.document = { documentElement: root, readyState: 'complete',
      createElement: () => ({ dataset: {} }), head: { appendChild() {} }, dispatchEvent() {} };
    const listeners = new Map();
    const calls = [];
    loadPreload(['electron', `--dshd-shell-role=${role}`], {
      ipcRenderer: {
        ...fakeRenderer(),
        invoke: async (channel) => { calls.push(channel); return { fullscreen: true }; },
        on: (channel, listener) => { listeners.set(channel, listener); },
      },
    });
    await Promise.resolve();
    assert.equal(root.dataset.platform, process.platform);
    assert.deepEqual(calls, role === 'harness' ? ['shell:window-state'] : ['shell:window-state', 'shell:get-render-mode']);
    assert.equal(attributes.has('data-fullscreen'), true, `${role} must seed the native fullscreen state`);
    listeners.get('shell:window-state')({}, { fullscreen: false });
    assert.equal(attributes.has('data-fullscreen'), false);
    listeners.get('shell:window-state')({}, { fullscreen: true });
    assert.equal(attributes.has('data-fullscreen'), true);
    assert.equal(attributes.has('data-dshd-window-hidden'), false);
    listeners.get('shell:window-state')({}, { fullscreen: true, visible: false });
    assert.equal(attributes.has('data-dshd-window-hidden'), true, `${role} must mark a minimized or hidden window`);
    listeners.get('shell:window-state')({}, { fullscreen: true, visible: true });
    assert.equal(attributes.has('data-dshd-window-hidden'), false);
  }

  globalThis.window.location = new URL('data:text/html,<body></body>');
  const calls = [];
  const { exposures } = loadPreload(['electron', '--dshd-shell-role=boot'], {
    ipcRenderer: { ...fakeRenderer(), invoke: async channel => { calls.push(channel); return false; } },
  });
  assert.deepEqual(calls, []);
  assert.equal(exposures.shell, undefined);
});

test('desktop window state arriving before DOMContentLoaded is retained for the document root', async (t) => {
  withMainFrame(t, true);
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => {
    if (savedWindow) Object.defineProperty(globalThis, 'window', savedWindow);
    else delete globalThis.window;
    if (savedDocument) Object.defineProperty(globalThis, 'document', savedDocument);
    else delete globalThis.document;
  });
  const events = new Map();
  globalThis.window = { addEventListener: (name, listener) => {
    const previous = events.get(name); events.set(name, (...args) => { previous?.(...args); listener(...args); });
  } };
  globalThis.document = { documentElement: null, readyState: 'loading',
    createElement: () => ({ dataset: {} }), head: { appendChild() {} }, dispatchEvent() {} };
  loadPreload(['electron', '--dshd-shell-role=launcher'], {
    ipcRenderer: { ...fakeRenderer(), invoke: async () => ({ fullscreen: true }) },
  });
  await Promise.resolve();
  const attributes = new Set();
  globalThis.document.documentElement = {
    dataset: {}, hasAttribute: name => attributes.has(name),
    toggleAttribute(name, value) { if (value) attributes.add(name); else attributes.delete(name); },
  };
  events.get('DOMContentLoaded')();
  assert.equal(globalThis.document.documentElement.dataset.platform, process.platform);
  assert.equal(attributes.has('data-fullscreen'), true);
});

test('non-harness roles do not expose updates/browser/platform bridges', () => {
  const { exposures } = loadPreload(
    ['electron', '--dshd-shell-role=boot'],
    { webUtils: { getPathForFile: () => '' } },
  );
  assert.equal(exposures.dshDesktop?.updates, undefined);
  assert.equal(exposures.dshDesktop?.browser, undefined);
  assert.equal(exposures.dshPlatform, undefined);
});

test('harness main frame marks data-window-material-supported and mirrors attribute changes when enabled', (t) => {
  withMainFrame(t, true);
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const savedObserver = Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver');
  t.after(() => {
    if (savedWindow) Object.defineProperty(globalThis, 'window', savedWindow);
    else delete globalThis.window;
    if (savedDocument) Object.defineProperty(globalThis, 'document', savedDocument);
    else delete globalThis.document;
    if (savedObserver) Object.defineProperty(globalThis, 'MutationObserver', savedObserver);
    else delete globalThis.MutationObserver;
  });

  const attrs = new Map();
  const root = {
    dataset: {},
    setAttribute(name, value) { attrs.set(name, String(value)); },
    getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
    hasAttribute(name) { return attrs.has(name); },
    toggleAttribute(name, value) { if (value) attrs.set(name, ''); else attrs.delete(name); },
  };
  const observers = [];
  globalThis.MutationObserver = class FakeMutationObserver {
    constructor(cb) { this.cb = cb; this.disconnected = false; observers.push(this); }
    observe(target, opts) { this.target = target; this.opts = opts; }
    disconnect() { this.disconnected = true; }
  };
  globalThis.window = { addEventListener() {} };
  globalThis.document = { documentElement: root, readyState: 'loading', createElement: () => ({ dataset: {} }), head: { appendChild() {} }, dispatchEvent() {} };

  const sent = [];
  loadPreload(
    ['electron', '--dshd-shell-role=harness', '--dshd-window-material=acrylic'],
    { ipcRenderer: { ...fakeRenderer(), send: (ch, ...args) => sent.push([ch, ...args]) } },
  );

  assert.equal(attrs.has('data-window-material-supported'), true);
  assert.deepEqual(sent.filter(([ch]) => ch === 'shell:window-material'), [['shell:window-material', 'none']]);

  const materialObserver = observers.find((o) => o.target === root && o.opts?.attributeFilter?.includes('data-dsh-window-material'));
  assert.ok(materialObserver);
  attrs.set('data-dsh-window-material', 'acrylic');
  materialObserver.cb();
  materialObserver.cb();
  attrs.delete('data-dsh-window-material');
  materialObserver.cb();
  // Canonical data-dsh-backdrop='acrylic' also activates native acrylic cleanly.
  attrs.set('data-dsh-backdrop', 'acrylic');
  materialObserver.cb();
  attrs.set('data-dsh-backdrop', 'gradient');
  materialObserver.cb();
  assert.deepEqual(sent.filter(([ch]) => ch === 'shell:window-material'), [
    ['shell:window-material', 'none'],
    ['shell:window-material', 'acrylic'],
    ['shell:window-material', 'none'],
    ['shell:window-material', 'acrylic'],
    ['shell:window-material', 'none'],
  ]);
  // Theme and material bridges must share one consolidated MutationObserver on documentElement.
  const rootObservers = observers.filter((o) => o.target === root);
  assert.equal(rootObservers.length, 1, 'theme and material must share a single MutationObserver');
  assert.ok(rootObservers[0].opts?.attributeFilter?.includes('data-ds-theme-source'));
});

test('harness preload stamps data-dsh-low-power-gpu and data-native-window-frame from argv flags', (t) => {
  withMainFrame(t, true);
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const savedObserver = Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver');
  t.after(() => {
    if (savedWindow) Object.defineProperty(globalThis, 'window', savedWindow);
    else delete globalThis.window;
    if (savedDocument) Object.defineProperty(globalThis, 'document', savedDocument);
    else delete globalThis.document;
    if (savedObserver) Object.defineProperty(globalThis, 'MutationObserver', savedObserver);
    else delete globalThis.MutationObserver;
  });

  const attrs = new Map();
  const root = {
    dataset: {},
    setAttribute(name, value) { attrs.set(name, String(value)); },
    getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
    hasAttribute(name) { return attrs.has(name); },
    toggleAttribute(name, value) { if (value) attrs.set(name, ''); else attrs.delete(name); },
  };
  globalThis.MutationObserver = class FakeMutationObserver {
    observe() {}
    disconnect() {}
  };
  globalThis.window = { addEventListener() {} };
  globalThis.document = { documentElement: root, readyState: 'complete', createElement: () => ({ dataset: {} }), head: { appendChild() {} }, dispatchEvent() {} };

  loadPreload(
    ['electron', '--dshd-shell-role=harness', '--dshd-low-power-gpu=1', '--dshd-native-window-frame=1'],
    { ipcRenderer: fakeRenderer() },
  );
  assert.equal(attrs.has('data-dsh-low-power-gpu'), true);
  assert.equal(attrs.has('data-native-window-frame'), true);
});

test('window material preload watcher waits for documentElement when preload executes early', (t) => {
  withMainFrame(t, true);
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const savedObserver = Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver');
  t.after(() => {
    if (savedWindow) Object.defineProperty(globalThis, 'window', savedWindow);
    else delete globalThis.window;
    if (savedDocument) Object.defineProperty(globalThis, 'document', savedDocument);
    else delete globalThis.document;
    if (savedObserver) Object.defineProperty(globalThis, 'MutationObserver', savedObserver);
    else delete globalThis.MutationObserver;
  });

  const attrs = new Map([['data-dsh-window-material', 'acrylic']]);
  const root = {
    dataset: {},
    setAttribute(name, value) { attrs.set(name, String(value)); },
    getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
    hasAttribute(name) { return attrs.has(name); },
    toggleAttribute(name, value) { if (value) attrs.set(name, ''); else attrs.delete(name); },
  };
  const observers = [];
  globalThis.MutationObserver = class FakeMutationObserver {
    constructor(cb) { this.cb = cb; this.disconnected = false; observers.push(this); }
    observe(target, opts) { this.target = target; this.opts = opts; }
    disconnect() { this.disconnected = true; }
  };
  const events = new Map();
  globalThis.window = { addEventListener: (name, cb) => { events.set(name, cb); } };
  globalThis.document = { documentElement: null, readyState: 'loading', createElement: () => ({ dataset: {} }), head: { appendChild() {} }, dispatchEvent() {} };

  const sent = [];
  loadPreload(
    ['electron', '--dshd-shell-role=harness', '--dshd-window-material=acrylic'],
    { ipcRenderer: { ...fakeRenderer(), send: (ch, ...args) => sent.push([ch, ...args]) } },
  );

  const docWatcher = observers.find((o) => o.target === globalThis.document && o.opts?.childList);
  assert.ok(docWatcher);
  assert.equal(attrs.has('data-window-material-supported'), false);

  globalThis.document.documentElement = root;
  docWatcher.cb();
  assert.equal(docWatcher.disconnected, true);
  assert.equal(attrs.has('data-window-material-supported'), true);
  assert.deepEqual(sent.filter(([ch]) => ch === 'shell:window-material'), [['shell:window-material', 'acrylic']]);
});

test('window material mark and IPC stay inert without the flag, in subframes, or non-harness roles', (t) => {
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => {
    if (savedWindow) Object.defineProperty(globalThis, 'window', savedWindow);
    else delete globalThis.window;
    if (savedDocument) Object.defineProperty(globalThis, 'document', savedDocument);
    else delete globalThis.document;
  });

  for (const [role, isMainFrame, args] of [
    ['harness', true, ['--dshd-shell-role=harness']],
    ['harness', false, ['--dshd-shell-role=harness', '--dshd-window-material=acrylic']],
    ['boot', true, ['--dshd-shell-role=boot', '--dshd-window-material=acrylic']],
  ]) {
    withMainFrame(t, isMainFrame);
    const attrs = new Map();
    const root = {
      dataset: {},
      setAttribute(name, value) { attrs.set(name, String(value)); },
      getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
      hasAttribute(name) { return attrs.has(name); },
      toggleAttribute(name, value) { if (value) attrs.set(name, ''); else attrs.delete(name); },
    };
    globalThis.window = { addEventListener() {} };
    globalThis.document = { documentElement: root, readyState: 'complete', createElement: () => ({ dataset: {} }), head: { appendChild() {} }, dispatchEvent() {} };
    const sent = [];
    loadPreload(['electron', ...args], {
      ipcRenderer: { ...fakeRenderer(), send: (ch, ...rest) => sent.push([ch, ...rest]) },
    });
    assert.equal(attrs.has('data-window-material-supported'), false, `${role}/${isMainFrame}`);
    assert.deepEqual(sent.filter(([ch]) => ch === 'shell:window-material'), []);
  }
});

test('window material crystal flag enables crystal bridge without claiming acrylic support', (t) => {
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => {
    if (savedWindow) Object.defineProperty(globalThis, 'window', savedWindow);
    else delete globalThis.window;
    if (savedDocument) Object.defineProperty(globalThis, 'document', savedDocument);
    else delete globalThis.document;
  });
  withMainFrame(t, true);
  const crystalSent = [];
  const crystalAttrs = new Map([['data-dsh-window-material', 'crystal']]);
  const crystalRoot = {
    dataset: {},
    setAttribute(name, value) { crystalAttrs.set(name, String(value)); },
    getAttribute(name) { return crystalAttrs.has(name) ? crystalAttrs.get(name) : null; },
    hasAttribute(name) { return crystalAttrs.has(name); },
    toggleAttribute(name, value) { if (value) crystalAttrs.set(name, ''); else crystalAttrs.delete(name); },
  };
  globalThis.window = { addEventListener() {} };
  globalThis.document = { documentElement: crystalRoot, readyState: 'complete', createElement: () => ({ dataset: {} }), head: { appendChild() {} }, dispatchEvent() {} };
  loadPreload(
    ['electron', '--dshd-shell-role=harness', '--dshd-window-material=crystal'],
    { ipcRenderer: { ...fakeRenderer(), send: (ch, ...rest) => crystalSent.push([ch, ...rest]) } },
  );
  assert.equal(crystalAttrs.has('data-window-material-supported'), false);
  assert.equal(crystalAttrs.has('data-window-crystal-supported'), true);
  assert.deepEqual(crystalSent.filter(([ch]) => ch === 'shell:window-material'), [['shell:window-material', 'crystal']]);
});

test('disabled OS transparency marks root, suppresses acrylic IPC, and hot-syncs shell:window-transparency', (t) => {
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => {
    if (savedWindow) Object.defineProperty(globalThis, 'window', savedWindow);
    else delete globalThis.window;
    if (savedDocument) Object.defineProperty(globalThis, 'document', savedDocument);
    else delete globalThis.document;
  });
  withMainFrame(t, true);
  const attrs = new Map([['data-dsh-window-material', 'acrylic']]);
  const root = {
    dataset: {},
    setAttribute(name, value) { attrs.set(name, String(value)); },
    removeAttribute(name) { attrs.delete(name); },
    getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
    hasAttribute(name) { return attrs.has(name); },
    toggleAttribute(name, value) { if (value) attrs.set(name, ''); else attrs.delete(name); },
  };
  globalThis.window = { addEventListener() {} };
  globalThis.document = { documentElement: root, readyState: 'complete', createElement: () => ({ dataset: {} }), head: { appendChild() {} }, dispatchEvent() {} };
  const sent = [];
  const listeners = new Map();
  const { exposures } = loadPreload(
    ['electron', '--dshd-shell-role=harness', '--dshd-window-material=acrylic', '--dshd-window-transparency-disabled=1'],
    {
      ipcRenderer: {
        ...fakeRenderer(),
        send: (ch, ...rest) => sent.push([ch, ...rest]),
        on(ch, fn) { listeners.set(ch, fn); },
      },
    },
  );
  assert.equal(attrs.has('data-window-transparency-disabled'), true);
  assert.deepEqual(sent.filter(([ch]) => ch === 'shell:window-material'), [['shell:window-material', 'none']]);
  assert.equal(typeof exposures.shell.openWindowsTransparencySettings, 'function');

  const onTransparency = listeners.get('shell:window-transparency');
  assert.equal(typeof onTransparency, 'function');
  onTransparency({}, true);
  assert.equal(attrs.has('data-window-transparency-disabled'), false);
  onTransparency({}, false);
  assert.equal(attrs.has('data-window-transparency-disabled'), true);
  assert.deepEqual(sent.filter(([ch]) => ch === 'shell:window-material'), [
    ['shell:window-material', 'none'],
    ['shell:window-material', 'acrylic'],
    ['shell:window-material', 'none'],
  ]);
});

test('boot and launcher preload apply data-dsh-minimal without injecting inline style elements', async (t) => {
  withMainFrame(t, true);
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => {
    if (savedWindow) Object.defineProperty(globalThis, 'window', savedWindow);
    else delete globalThis.window;
    if (savedDocument) Object.defineProperty(globalThis, 'document', savedDocument);
    else delete globalThis.document;
  });

  for (const role of ['boot', 'launcher']) {
    const attrs = new Map();
    const appended = [];
    const created = [];
    const root = {
      dataset: {},
      hasAttribute: (name) => attrs.has(name),
      toggleAttribute: (name, value) => {
        if (value) attrs.set(name, '');
        else attrs.delete(name);
      },
    };
    globalThis.window = { addEventListener() {} };
    globalThis.document = {
      documentElement: root,
      readyState: 'complete',
      createElement: (tag) => {
        created.push(tag);
        return { dataset: {} };
      },
      head: { appendChild: (el) => appended.push(el) },
      dispatchEvent() {},
    };
    loadPreload(['electron', `--dshd-shell-role=${role}`, '--dshd-minimal=1'], {
      ipcRenderer: { ...fakeRenderer(), invoke: async (ch) => (ch === 'shell:get-render-mode' ? true : undefined) },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(attrs.has('data-dsh-minimal'), true);
    assert.equal(created.includes('style'), false);
    assert.equal(appended.length, 0);
  }

  for (const page of ['boot.html', 'launcher.html', 'magpie-shell.html', 'update-center.html', 'update-dialog.html']) {
    const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', page), 'utf8');
    assert.match(html, /base-uri 'none'/);
    assert.match(html, /form-action 'none'/);
    assert.match(html, /object-src 'none'/);
    if (page === 'boot.html' || page === 'launcher.html') {
      assert.match(html, /href="render-policy\.css"/);
    }
  }
});

test('starPrompt API is exposed only on the harness surface and routes to expected channels', async () => {
  const invokes = [];
  const sends = [];
  const subscriptions = [];
  const view = {
    visible: true,
    phase: 'visible',
    mode: 'direct',
    locale: 'zh',
    errorCode: '',
  };
  const renderer = {
    invoke: async (channel, ...args) => {
      invokes.push([channel, ...args]);
      return view;
    },
    send: (channel, ...args) => {
      sends.push([channel, ...args]);
    },
    on: (channel, listener) => {
      subscriptions.push([channel, listener]);
    },
    removeListener: () => {},
  };

  const harness = buildShellApi('harness', renderer);
  assert.equal(typeof harness.reportStarPromptActivity, 'function');
  assert.equal(typeof harness.getStarPromptState, 'function');
  assert.equal(typeof harness.starPromptAction, 'function');
  assert.equal(typeof harness.onStarPromptChanged, 'function');

  harness.reportStarPromptActivity();
  assert.deepEqual(sends, [['shell:star-prompt-activity']]);
  assert.deepEqual(await harness.getStarPromptState(), view);
  assert.deepEqual(await harness.starPromptAction({ type: 'snooze' }), view);
  assert.deepEqual(invokes, [
    ['shell:star-prompt-state'],
    ['shell:star-prompt-action', { type: 'snooze' }],
  ]);

  const unsub = harness.onStarPromptChanged(() => {});
  assert.equal(typeof unsub, 'function');
  assert.equal(subscriptions.length, 1);
  assert.equal(subscriptions[0][0], 'shell:star-prompt-changed');
  unsub();

  for (const role of ['boot', 'launcher', 'pet', 'pet-live2d']) {
    const other = buildShellApi(role, renderer);
    assert.equal(other.reportStarPromptActivity, undefined);
    assert.equal(other.getStarPromptState, undefined);
    assert.equal(other.starPromptAction, undefined);
    assert.equal(other.onStarPromptChanged, undefined);
  }
});

test('bgDesktop API is exposed only on the harness surface and routes to expected channels', async () => {
  const invokes = [];
  const subscriptions = [];
  const snapshot = { supported: true, phase: 'idle' };
  const renderer = {
    invoke: async (channel, ...args) => {
      invokes.push([channel, ...args]);
      return snapshot;
    },
    send: () => {},
    on: (channel, listener) => {
      subscriptions.push([channel, listener]);
    },
    removeListener: () => {},
  };

  const harness = buildShellApi('harness', renderer);
  assert.equal(typeof harness.bgDesktop?.status, 'function');
  assert.equal(typeof harness.bgDesktop?.openPanel, 'function');
  assert.equal(typeof harness.bgDesktop?.command, 'function');
  assert.equal(typeof harness.bgDesktop?.onState, 'function');

  assert.deepEqual(await harness.bgDesktop.status(), snapshot);
  assert.deepEqual(await harness.bgDesktop.openPanel(), snapshot);
  assert.deepEqual(await harness.bgDesktop.command({ action: 'precheck' }), snapshot);
  assert.deepEqual(invokes, [
    ['shell:bg-desktop-status'],
    ['shell:bg-desktop-open-panel'],
    ['shell:bg-desktop-command', { action: 'precheck' }],
  ]);

  const unsub = harness.bgDesktop.onState(() => {});
  assert.equal(subscriptions.length, 1);
  assert.equal(subscriptions[0][0], 'shell:bg-desktop-state');
  unsub();

  for (const role of ['boot', 'launcher', 'pet', 'pet-live2d']) {
    const other = buildShellApi(role, renderer);
    assert.equal(other.bgDesktop, undefined);
  }
});

test('launcher exposes onDesktopStopped and guards rejected shell:get-render-mode at startup', async (t) => {
  const subscribed = [];
  const renderer = {
    invoke: async () => {},
    send: () => {},
    on: (ch, fn) => subscribed.push([ch, fn]),
    removeListener: () => {},
  };
  const launcher = buildShellApi('launcher', renderer);
  const unsub = launcher.onDesktopStopped(() => {});
  assert.equal(subscribed[0][0], 'shell:desktop-stopped');
  unsub();
  assert.equal(buildShellApi('harness', renderer).onDesktopStopped, undefined);

  withMainFrame(t, true);
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => {
    if (savedWindow) Object.defineProperty(globalThis, 'window', savedWindow);
    else delete globalThis.window;
    if (savedDocument) Object.defineProperty(globalThis, 'document', savedDocument);
    else delete globalThis.document;
  });

  const attrs = new Map();
  const root = {
    dataset: {},
    hasAttribute: (name) => attrs.has(name),
    toggleAttribute: (name, value) => {
      if (value) attrs.set(name, '');
      else attrs.delete(name);
    },
  };
  globalThis.window = { addEventListener() {} };
  globalThis.document = {
    documentElement: root,
    readyState: 'complete',
    dispatchEvent() {},
  };
  loadPreload(['electron', '--dshd-shell-role=launcher'], {
    ipcRenderer: {
      ...fakeRenderer(),
      invoke: async (ch) => {
        if (ch === 'shell:get-render-mode') throw new Error('No handler registered');
        return undefined;
      },
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attrs.has('data-dsh-minimal'), false);
});

test('slim main-launcher openLauncher re-attaches close and show listeners on recreated window', async () => {
  const mainLauncherSrc = require('node:fs').readFileSync(path.join(__dirname, '..', 'main-launcher', 'index.js'), 'utf8');
  const EventEmitter = require('node:events');
  const vm = require('node:vm');
  class FakeWin extends EventEmitter {
    constructor() { super(); this.hidden = false; }
    isDestroyed() { return false; }
    hide() { this.hidden = true; }
  }
  const boundClose = [];
  const drains = [];
  let currentWin = new FakeWin();
  const sliceStart = mainLauncherSrc.indexOf('const boundLauncherWindows = new WeakSet();');
  const sliceEnd = mainLauncherSrc.indexOf('const drainParkedUpdateCheck =', sliceStart);
  assert.ok(sliceStart >= 0 && sliceEnd > sliceStart);
  const api = vm.runInNewContext(`${mainLauncherSrc.slice(sliceStart, sliceEnd)}\n({ openLauncher, attachLauncherWindowListeners })`, {
    WeakSet,
    bindLauncherClose: (w) => {
      boundClose.push(w);
      w.on('close', () => w.hide());
    },
    prepareLauncher: async () => currentWin,
    showLauncher: async () => {
      currentWin.emit('show');
      return currentWin;
    },
    drainParkedUpdateCheck: { drain: (arg) => drains.push(arg) },
  });

  const first = await api.openLauncher();
  assert.equal(boundClose.length, 1);
  assert.equal(drains.length, 2); // once on show event, once from openLauncher
  first.emit('close');
  assert.equal(first.hidden, true);

  // Recreate a new window instance after close/destroy: listeners must re-attach before show.
  currentWin = new FakeWin();
  const second = await api.openLauncher();
  assert.equal(boundClose.length, 2);
  assert.equal(drains.length, 4);
  second.emit('close');
  assert.equal(second.hidden, true);
});

test('slim ipc registers shell:get-render-mode and window factory honors minimalRender + launcher theme', async () => {
  const registered = new Map();
  const slimIpcPath = path.join(__dirname, '..', 'main-launcher', 'ipc.js');
  const Module = require('node:module');
  const realLoad = Module._load;
  const cached = require.cache[slimIpcPath];
  try {
    let minimalConfig = true;
    const mocks = {
      '../launcher/launcher-service': { createLauncherService: () => ({}) },
      '../main/ipc-launcher': {
        configPayload: (v) => v,
        registerLauncherChannels: ({ extraChannels = [] }) => {
          for (const mod of extraChannels) {
            mod?.register?.({ handle: (ch, fn) => registered.set(ch, fn) });
          }
        },
      },
      '../main/config': { loadConfig: () => ({ minimalRender: minimalConfig }) },
      '../main/render-mode': { getMinimalMode: () => false },
      '../main/ipc-components': {},
      '../main/ipc-delta': {},
      '../launcher/runtime-install': {},
    };
    Module._load = function(id, parent, isMain) {
      if (parent?.filename === slimIpcPath && Object.hasOwn(mocks, id)) return mocks[id];
      return realLoad.call(this, id, parent, isMain);
    };
    delete require.cache[slimIpcPath];
    require(slimIpcPath).registerSlimIpc({});
    assert.equal(typeof registered.get('shell:get-render-mode'), 'function');
    assert.equal(registered.get('shell:get-render-mode')(), true);
    minimalConfig = false;
    assert.equal(registered.get('shell:get-render-mode')(), false);
  } finally {
    Module._load = realLoad;
    if (cached) require.cache[slimIpcPath] = cached;
    else delete require.cache[slimIpcPath];
  }

  // Verify createLauncherWindow preserves transparent shellWindowChrome (20px alpha corners),
  // passes --dshd-minimal=1, deduplicates desktop-stopped, and showLauncher passes dark/light query hints.
  const winSrc = require('node:fs').readFileSync(path.join(__dirname, '..', 'main', 'window.js'), 'utf8');
  const { presentWindow } = require('../main/window-geometry-guard');
  const EventEmitter = require('node:events');
  const vm = require('node:vm');
  class FakeWin extends EventEmitter {
    constructor(opts) { super(); this.options = opts; this.loaded = null; this.webContents = { isDestroyed: () => false, send() {}, getURL: () => '' }; }
    isDestroyed() { return false; }
    isMinimized() { return false; }
    restore() {}
    loadFile(file, opts) { this.loaded = { file, opts }; return Promise.resolve(); }
    show() {}
    showInactive() {}
    focus() {}
  }
  const factorySrc = winSrc.slice(winSrc.indexOf('function createLauncherWindow'), winSrc.indexOf('/** Create or reuse the launcher'));
  const showSrc = winSrc.slice(winSrc.indexOf('function showLauncher'), winSrc.indexOf('/** Create or reuse the launcher'));
  const sendSrc = winSrc.slice(winSrc.indexOf('function sendToLauncher'), winSrc.indexOf('function closeLauncherWindow'));
  let scheme = 'dark';
  let bg = '#151517';
  const api = vm.runInNewContext(`let launcherWindow = null;\nfunction getLauncherWindow() { return launcherWindow; }\n${factorySrc}\n${showSrc}\n${sendSrc}\n({ createLauncherWindow, showLauncher, sendToLauncher, reset: () => { launcherWindow = null; } })`, {
    BrowserWindow: FakeWin,
    require: (id) => {
      assert.equal(id, '../launcher/product');
      return { isLauncherPackage: () => true };
    },
    shellWindowChrome: (o) => ({ ...o, transparent: true, backgroundColor: '#00000000' }),
    iconImage: () => null,
    preloadFile: () => 'preload.js',
    rendererFile: (f) => f,
    attachWindowsAppDetails() {},
    markWindowTransparent() {},
    attachIntegratedChrome() {},
    hideNativeMenu() {},
    attachPrivilegedNavigationGuards() {},
    attachRendererRecovery() {},
    isLauncherNavigationUrl: () => false,
    isLauncherLoaded: () => false,
    currentTheme: () => ({ scheme, bg }),
    getMinimalMode: () => true,
    presentWindow,
    setLauncherWindow() {},
  });
  const darkWin = api.createLauncherWindow();
  assert.equal(darkWin.options.transparent, true);
  assert.equal(darkWin.options.backgroundColor, '#00000000');
  assert.ok(darkWin.options.webPreferences.additionalArguments.includes('--dshd-slim-launcher=1'));
  assert.ok(darkWin.options.webPreferences.additionalArguments.includes('--dshd-minimal=1'));
  api.sendToLauncher('shell:desktop-stopped', { state: 'idle' });
  api.sendToLauncher('shell:desktop-stopped', { state: 'ready' });
  assert.equal(darkWin._dshPendingMessages.filter((m) => m.channel === 'shell:desktop-stopped').length, 1);
  await api.showLauncher({ activate: false });
  assert.equal(darkWin.loaded?.file, 'launcher.html');
  assert.equal(darkWin.loaded?.opts?.query?.dark, '1');

  api.reset();
  scheme = 'light';
  bg = '#ffffff';
  const lightWin = await api.showLauncher({ activate: false });
  assert.equal(lightWin.options.transparent, true);
  assert.equal(lightWin.options.backgroundColor, '#00000000');
  assert.equal(lightWin.loaded?.file, 'launcher.html');
  assert.equal(lightWin.loaded?.opts?.query?.dark, '0');
});

test('top-level preload exposure is strictly fail-closed when isMainFrame is false or undefined', (t) => {
  for (const frameFlag of [false, undefined]) {
    t.test(`isMainFrame=${String(frameFlag)}`, (sub) => {
      withMainFrame(sub, frameFlag);
      for (const role of ['boot', 'harness', 'launcher', 'pet', 'pet-live2d']) {
        const { exposures } = loadPreload(['electron', `--dshd-shell-role=${role}`]);
        assert.equal(exposures.shell, undefined, `unexpected exposure for role=${role} isMainFrame=${String(frameFlag)}`);
      }
    });
  }
});

test('buildShellApi shape does not depend on process.isMainFrame across roles', () => {
  const roles = ['boot', 'harness', 'launcher', 'pet', 'pet-live2d'];
  const baseline = new Map();
  const prevDescriptor = Object.getOwnPropertyDescriptor(process, 'isMainFrame');
  try {
    for (const frameFlag of [true, false, undefined]) {
      Object.defineProperty(process, 'isMainFrame', { configurable: true, value: frameFlag });
      for (const role of roles) {
        const api = buildShellApi(role, fakeRenderer());
        assert.ok(api && typeof api === 'object', `missing api for role=${role}`);
        const keys = Object.keys(api).sort();
        if (!baseline.has(role)) baseline.set(role, keys);
        else assert.deepEqual(keys, baseline.get(role), `role=${role} keys changed under isMainFrame=${String(frameFlag)}`);
      }
    }
  } finally {
    if (prevDescriptor) Object.defineProperty(process, 'isMainFrame', prevDescriptor);
    else delete process.isMainFrame;
  }
});

test('reload queries live shell:get-window-transparency to override stale process.argv while deferring to newer live pushes', async (t) => {
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => {
    if (savedWindow) Object.defineProperty(globalThis, 'window', savedWindow);
    else delete globalThis.window;
    if (savedDocument) Object.defineProperty(globalThis, 'document', savedDocument);
    else delete globalThis.document;
  });
  withMainFrame(t, true);

  // Case 1: process.argv has stale disabled=1 after OS transparency was turned back on -> invoke('shell:get-window-transparency') restores acrylic.
  const attrs1 = new Map([['data-dsh-window-material', 'acrylic']]);
  const root1 = {
    dataset: {},
    setAttribute(name, value) { attrs1.set(name, String(value)); },
    removeAttribute(name) { attrs1.delete(name); },
    getAttribute(name) { return attrs1.has(name) ? attrs1.get(name) : null; },
    hasAttribute(name) { return attrs1.has(name); },
    toggleAttribute(name, value) { if (value) attrs1.set(name, ''); else attrs1.delete(name); },
  };
  globalThis.window = { addEventListener() {} };
  globalThis.document = { documentElement: root1, readyState: 'complete', createElement: () => ({ dataset: {} }), head: { appendChild() {} }, dispatchEvent() {} };
  const sent1 = [];
  loadPreload(
    ['electron', '--dshd-shell-role=harness', '--dshd-window-material=acrylic', '--dshd-window-transparency-disabled=1'],
    {
      ipcRenderer: {
        ...fakeRenderer(),
        send: (ch, ...rest) => sent1.push([ch, ...rest]),
        invoke: async (ch) => (ch === 'shell:get-window-transparency' ? true : {}),
      },
    },
  );
  await Promise.resolve();
  assert.equal(attrs1.has('data-window-transparency-disabled'), false);
  assert.deepEqual(sent1.filter(([ch]) => ch === 'shell:window-material'), [
    ['shell:window-material', 'none'],
    ['shell:window-material', 'acrylic'],
  ]);

  // Case 2: live shell:window-transparency push arriving while invoke is in flight wins over delayed invoke response.
  const attrs2 = new Map([['data-dsh-window-material', 'acrylic']]);
  const root2 = {
    dataset: {},
    setAttribute(name, value) { attrs2.set(name, String(value)); },
    removeAttribute(name) { attrs2.delete(name); },
    getAttribute(name) { return attrs2.has(name) ? attrs2.get(name) : null; },
    hasAttribute(name) { return attrs2.has(name); },
    toggleAttribute(name, value) { if (value) attrs2.set(name, ''); else attrs2.delete(name); },
  };
  globalThis.document = { documentElement: root2, readyState: 'complete', createElement: () => ({ dataset: {} }), head: { appendChild() {} }, dispatchEvent() {} };
  /** @type {(v: boolean) => void} */
  let resolveInvoke = () => {};
  const listeners2 = new Map();
  const sent2 = [];
  loadPreload(
    ['electron', '--dshd-shell-role=harness', '--dshd-window-material=acrylic', '--dshd-window-transparency-disabled=1'],
    {
      ipcRenderer: {
        ...fakeRenderer(),
        send: (ch, ...rest) => sent2.push([ch, ...rest]),
        on(ch, fn) { listeners2.set(ch, fn); },
        invoke: (ch) => (ch === 'shell:get-window-transparency'
          ? new Promise((r) => { resolveInvoke = r; })
          : Promise.resolve({})),
      },
    },
  );
  listeners2.get('shell:window-transparency')?.({}, true);
  assert.equal(attrs2.has('data-window-transparency-disabled'), false);
  resolveInvoke(false);
  await Promise.resolve();
  assert.equal(attrs2.has('data-window-transparency-disabled'), false, 'stale invoke must not override newer live push');
});

test('dshDesktop.deviceInfo is exposed only on harness main frame and invokes shell:device-info', async (t) => {
  withMainFrame(t, true);
  const calls = [];
  const expected = 'platform=win32; os=10.0.22631; app_arch=x64; cpu=Test CPU; memory_gib=16.0';
  const renderer = {
    ...fakeRenderer(),
    invoke: async (...args) => {
      calls.push(args);
      return expected;
    },
  };
  const { exposures } = loadPreload(['electron', '--dshd-shell-role=harness'], { ipcRenderer: renderer });
  assert.equal(typeof exposures.dshDesktop?.deviceInfo, 'function');
  assert.equal(await exposures.dshDesktop.deviceInfo(), expected);
  assert.deepEqual(calls, [['shell:device-info']]);

  for (const role of ['boot', 'launcher', 'pet', 'pet-live2d']) {
    const { exposures: otherExposures } = loadPreload(['electron', `--dshd-shell-role=${role}`], { ipcRenderer: renderer });
    assert.equal(otherExposures.dshDesktop, undefined, `${role} must not expose dshDesktop`);
  }

  withMainFrame(t, false);
  const { exposures: subframeExposures } = loadPreload(['electron', '--dshd-shell-role=harness'], { ipcRenderer: renderer });
  assert.equal(subframeExposures.dshDesktop, undefined, 'harness subframe must not expose dshDesktop');
});

test('dshDesktop.keyboard.subscribe validates embedded iframe and webview focus and frameName', (t) => {
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const savedHtmlIframe = Object.getOwnPropertyDescriptor(globalThis, 'HTMLIFrameElement');
  t.after(() => {
    if (savedDocument) Object.defineProperty(globalThis, 'document', savedDocument);
    else delete globalThis.document;
    if (savedHtmlIframe) Object.defineProperty(globalThis, 'HTMLIFrameElement', savedHtmlIframe);
    else delete globalThis.HTMLIFrameElement;
  });
  withMainFrame(t, true);

  const listeners = new Map();
  const renderer = {
    ...fakeRenderer(),
    on(ch, fn) {
      listeners.set(ch, [...(listeners.get(ch) ?? []), fn]);
    },
    removeListener(ch, fn) {
      listeners.set(ch, (listeners.get(ch) ?? []).filter((item) => item !== fn));
    },
  };
  const emit = (ch, payload) => {
    for (const fn of listeners.get(ch) ?? []) fn({}, payload);
  };

  class FakeIframe {
    constructor({ name = '', connected = true, selectors = [] } = {}) {
      this.name = name;
      this.isConnected = connected;
      this._selectors = new Set(selectors);
    }
    matches(selector) {
      return selector.split(',').some((part) => this._selectors.has(part.trim()));
    }
  }

  delete globalThis.document;
  delete globalThis.HTMLIFrameElement;
  const { exposures } = loadPreload(['electron', '--dshd-shell-role=harness'], { ipcRenderer: renderer });
  const received = [];
  const unsubscribe = exposures.dshDesktop.keyboard.subscribe((payload) => received.push(payload));

  // keyboard and menu pass through even without document.
  emit('shell:shortcuts-input', { kind: 'keyboard', code: 'KeyO' });
  emit('shell:shortcuts-input', { kind: 'menu', commandId: 'page.close' });
  assert.deepEqual(received.map((item) => item.kind), ['keyboard', 'menu']);

  // iframe/webview fail closed without throwing when document is undefined.
  emit('shell:shortcuts-input', { kind: 'iframe', frameName: 'preview-1', code: 'KeyW' });
  emit('shell:shortcuts-input', { kind: 'webview', frameName: 'lease-1', code: 'KeyW' });
  assert.equal(received.length, 2);

  // Without global HTMLIFrameElement, selector + name still gate iframe events safely.
  const stubIframe = new FakeIframe({ name: 'preview-1', selectors: ['iframe[data-html-preview]'] });
  globalThis.document = { activeElement: stubIframe };
  emit('shell:shortcuts-input', { kind: 'iframe', frameName: 'preview-1', code: 'KeyW' });
  assert.equal(received.length, 3);

  // With HTMLIFrameElement defined, non-iframe activeElement is rejected even if matches() returns true.
  globalThis.HTMLIFrameElement = FakeIframe;
  globalThis.document = {
    activeElement: {
      name: 'preview-1',
      isConnected: true,
      matches: () => true,
    },
  };
  emit('shell:shortcuts-input', { kind: 'iframe', frameName: 'preview-1', code: 'KeyW' });
  assert.equal(received.length, 3);

  // Valid whitelisted iframe passes; wrong frameName, empty frameName, disconnected, or non-whitelisted are dropped.
  globalThis.document = {
    activeElement: new FakeIframe({ name: 'browser-1', selectors: ['iframe[data-sidebar-browser-frame]'] }),
  };
  emit('shell:shortcuts-input', { kind: 'iframe', frameName: 'browser-1', code: 'KeyW' });
  emit('shell:shortcuts-input', { kind: 'iframe', frameName: 'other', code: 'KeyW' });
  emit('shell:shortcuts-input', { kind: 'iframe', frameName: '', code: 'KeyW' });
  assert.equal(received.length, 4);

  globalThis.document = {
    activeElement: new FakeIframe({ name: 'browser-1', connected: false, selectors: ['iframe[data-sidebar-browser-frame]'] }),
  };
  emit('shell:shortcuts-input', { kind: 'iframe', frameName: 'browser-1', code: 'KeyW' });
  globalThis.document = {
    activeElement: new FakeIframe({ name: 'browser-1', selectors: ['iframe[data-untrusted]'] }),
  };
  emit('shell:shortcuts-input', { kind: 'iframe', frameName: 'browser-1', code: 'KeyW' });
  assert.equal(received.length, 4);

  // Valid whitelisted webview passes; mismatched name, empty frameName, disconnected, or non-whitelisted are dropped.
  const makeWebview = ({ name = 'lease-1', connected = true, allowed = true } = {}) => ({
    isConnected: connected,
    matches: (selector) => allowed && selector === 'webview[data-sidebar-browser-frame]',
    getAttribute: (attr) => (attr === 'name' ? name : null),
  });
  globalThis.document = { activeElement: makeWebview({ name: 'lease-1' }) };
  emit('shell:shortcuts-input', { kind: 'webview', frameName: 'lease-1', code: 'KeyW' });
  emit('shell:shortcuts-input', { kind: 'webview', frameName: 'lease-2', code: 'KeyW' });
  emit('shell:shortcuts-input', { kind: 'webview', frameName: '', code: 'KeyW' });
  assert.equal(received.length, 5);

  globalThis.document = { activeElement: makeWebview({ name: 'lease-1', connected: false }) };
  emit('shell:shortcuts-input', { kind: 'webview', frameName: 'lease-1', code: 'KeyW' });
  globalThis.document = { activeElement: makeWebview({ name: 'lease-1', allowed: false }) };
  emit('shell:shortcuts-input', { kind: 'webview', frameName: 'lease-1', code: 'KeyW' });
  assert.equal(received.length, 5);

  // Unsubscribe removes the listener cleanly.
  unsubscribe();
  emit('shell:shortcuts-input', { kind: 'menu', commandId: 'page.close' });
  assert.equal(received.length, 5);
});

test('harness preload exposes privilege-split window.shell.cloudV2 without importing zod', async (t) => {
  const preloadSrc = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
  assert.doesNotMatch(preloadSrc, /require\(\s*['"]zod['"]\s*\)/, 'sandboxed preload must NEVER require zod');

  withMainFrame(t, true);
  const calls = [];
  const renderer = {
    ...fakeRenderer(),
    invoke: async (...args) => { calls.push(args); return { ok: true }; },
  };
  const { exposures } = loadPreload(['electron', '--dshd-shell-role=harness'], { ipcRenderer: renderer });
  const cloudV2 = exposures.shell?.cloudV2;
  assert.ok(cloudV2, 'harness role must expose shell.cloudV2');
  for (const method of [
    'getState', 'listTargets', 'getCredits', 'authAction', 'readOffline', 'ensureReady',
    'transferStart', 'transferCancel', 'transferRespond', 'transferRecover', 'createPeerSession',
    'modelSyncPrepare', 'modelSyncGrant', 'modelSyncRevoke', 'modelSyncListGrants', 'onStateChanged',
  ]) {
    assert.equal(typeof cloudV2[method], 'function', `cloudV2.${method} must be a function`);
  }
  await cloudV2.getState();
  await cloudV2.transferRespond({ opId: 'op-1', stage: 'ui_hydrated', nonce: 'a'.repeat(64) });
  await cloudV2.createPeerSession({ deviceId: 'dev-1', title: 'Remote' });
  await cloudV2.modelSyncPrepare({ connectionId: 'conn-1' });
  await cloudV2.modelSyncGrant({ connectionId: 'conn-1', grantKey: 'cloud::k' });
  await cloudV2.modelSyncRevoke({ grantKey: 'cloud::k' });
  await cloudV2.modelSyncListGrants();
  assert.deepEqual(calls, [
    ['shell:cloud-v2-get-state'],
    ['shell:cloud-v2-transfer-respond', { opId: 'op-1', stage: 'ui_hydrated', nonce: 'a'.repeat(64) }],
    ['shell:cloud-v2-create-peer-session', { deviceId: 'dev-1', title: 'Remote' }],
    ['shell:cloud-v2-model-sync-prepare', { connectionId: 'conn-1' }],
    ['shell:cloud-v2-model-sync-grant', { connectionId: 'conn-1', grantKey: 'cloud::k' }],
    ['shell:cloud-v2-model-sync-revoke', { grantKey: 'cloud::k' }],
    ['shell:cloud-v2-model-sync-list-grants'],
  ]);

  calls.length = 0;
  await cloudV2.modelRelayList();
  await cloudV2.modelRelayResolveRoute({
    execution: 'relay', relayKey: 'dev-1:magpie:m1', sourceDeviceId: 'dev-1', modelId: 'm1',
  });
  assert.deepEqual(calls, [
    ['shell:cloud-v2-model-relay-list'],
    ['shell:cloud-v2-model-relay-resolve-route', {
      execution: 'relay', relayKey: 'dev-1:magpie:m1', sourceDeviceId: 'dev-1', modelId: 'm1',
    }],
  ]);
  calls.length = 0;

  for (const role of ['boot', 'launcher', 'pet', 'pet-live2d']) {
    assert.equal(buildShellApi(role, renderer)?.cloudV2, undefined, `${role} must NOT expose cloudV2`);
  }
  withMainFrame(t, false);
  const subframe = loadPreload(['electron', '--dshd-shell-role=harness'], { ipcRenderer: renderer });
  assert.equal(subframe.exposures.shell, undefined, 'subframe must NOT expose shell.cloudV2');
});

test('harness main frame injects idempotent pre-Cordis __DSH_FILE_UPLOAD__.fetch dispatcher via webFrame', async (t) => {
  const vm = require('node:vm');
  withMainFrame(t, true);
  const scripts = [];
  loadPreload(['electron', '--dshd-shell-role=harness'], {
    webFrame: {
      executeJavaScript: (code) => {
        scripts.push(code);
        return Promise.resolve();
      },
    },
  });
  assert.equal(scripts.length, 1, 'harness main frame must inject __DSH_FILE_UPLOAD__ once');

  const calls = [];
  const sandbox = {
    fetch: async (input, init) => {
      calls.push(['local', input, init?.method]);
      return 'local';
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(scripts[0], sandbox);

  const installedHook = sandbox.__DSH_FILE_UPLOAD__;
  assert.equal(typeof installedHook?.fetch, 'function');

  // Re-running script is idempotent and keeps the captured hook instance.
  vm.runInNewContext(scripts[0], sandbox);
  assert.equal(sandbox.__DSH_FILE_UPLOAD__, installedHook);

  // Without delegate -> falls back to globalThis.fetch.
  assert.equal(await installedHook.fetch('/api/upload?a=1', { method: 'POST' }), 'local');

  // With delegate installed later (post-constructor) -> dispatches dynamically.
  sandbox.__DSH_CLOUD_V2_FILE_UPLOAD__ = {
    fetch: async (input, init) => {
      calls.push(['cloud', input, init?.method]);
      return 'cloud';
    },
  };
  assert.equal(await installedHook.fetch('/api/upload?a=2', { method: 'POST' }), 'cloud');

  // After delegate teardown -> falls back cleanly to local globalThis.fetch.
  delete sandbox.__DSH_CLOUD_V2_FILE_UPLOAD__;
  assert.equal(await installedHook.fetch('/api/upload?a=3', { method: 'POST' }), 'local');
  assert.deepEqual(calls, [
    ['local', '/api/upload?a=1', 'POST'],
    ['cloud', '/api/upload?a=2', 'POST'],
    ['local', '/api/upload?a=3', 'POST'],
  ]);

  // Missing webFrame is guarded cleanly.
  assert.doesNotThrow(() => loadPreload(['electron', '--dshd-shell-role=harness'], {}));

  // Non-harness roles and subframes must NOT inject __DSH_FILE_UPLOAD__.
  for (const role of ['boot', 'launcher', 'pet', 'pet-live2d']) {
    const otherScripts = [];
    loadPreload(['electron', `--dshd-shell-role=${role}`], {
      webFrame: { executeJavaScript: (code) => { otherScripts.push(code); return Promise.resolve(); } },
    });
    assert.equal(otherScripts.length, 0, `${role} must not inject __DSH_FILE_UPLOAD__`);
  }
  withMainFrame(t, false);
  const subframeScripts = [];
  loadPreload(['electron', '--dshd-shell-role=harness'], {
    webFrame: { executeJavaScript: (code) => { subframeScripts.push(code); return Promise.resolve(); } },
  });
  assert.equal(subframeScripts.length, 0, 'harness subframe must not inject __DSH_FILE_UPLOAD__');
});
