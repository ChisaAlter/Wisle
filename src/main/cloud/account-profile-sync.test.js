'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { withOwnedTempDir } = require('../../shared/fs-safe');
const { createAccountProfileSync } = require('./account-profile-sync');
const {
  SETTINGS_SCOPE_TABLE,
  extractPortableShellSettings,
  isMachineScopedSettingKey,
  normalizePortableStdioCommand,
  parseSafeYaml,
  resolveStdioSpawnCommand,
  sanitizeMcpServerForProfileSync,
  scanTextForSecrets,
  stringifySafeYaml,
} = require('./account-profile-sync-helpers');

/** Create an in-memory Account Hub server mock supporting ETag CAS & simulated 412 conflicts. */
function createMockProfileApi(opts = {}) {
  /** @type {Map<string, { etag: string, payload: Record<string, any> }>} */
  const store = new Map();
  let versionCounter = 0;
  let force412OnceDomain = opts.force412OnceDomain || '';
  /** @type {Array<{ method: string, spaceId: string, domain: string, expectedEtag?: string }>} */
  const calls = [];

  const apiClient = {
    async getAccountProfileDomain(_origin, _token, spaceId, domain) {
      calls.push({ method: 'GET', spaceId, domain });
      const key = `${spaceId}:${domain}`;
      const existing = store.get(key);
      if (!existing) {
        const err = Object.assign(new Error('not found'), { status: 404, code: 'NOT_FOUND' });
        throw err;
      }
      return { etag: existing.etag, payload: JSON.parse(JSON.stringify(existing.payload)) };
    },
    async putAccountProfileDomain(_origin, _token, spaceId, domain, payload, putOpts = {}) {
      calls.push({ method: 'PUT', spaceId, domain, expectedEtag: putOpts.expectedEtag });
      const key = `${spaceId}:${domain}`;
      const existing = store.get(key);
      if (force412OnceDomain === domain) {
        force412OnceDomain = '';
        versionCounter += 1;
        const bumpedEtag = `"v${versionCounter}"`;
        store.set(key, { etag: bumpedEtag, payload: existing ? existing.payload : {} });
        const err = Object.assign(new Error('ETag precondition failed'), { status: 412, code: 'PRECONDITION_FAILED', currentEtag: bumpedEtag });
        throw err;
      }
      if (existing && putOpts.expectedEtag && putOpts.expectedEtag !== existing.etag) {
        const err = Object.assign(new Error('ETag precondition failed'), { status: 412, code: 'PRECONDITION_FAILED', currentEtag: existing.etag });
        throw err;
      }
      versionCounter += 1;
      const nextEtag = `"v${versionCounter}"`;
      store.set(key, { etag: nextEtag, payload: JSON.parse(JSON.stringify(payload)) });
      return { etag: nextEtag, ok: true };
    },
  };
  return { apiClient, store, calls };
}

test('Account Profile Sync is default OFF, fail-closed without verified accountHubSpaceId, and rejects !!js/* YAML bidirectionally', async () => {
  await withOwnedTempDir('wisle-prof-sync-gate-', async (tmpDir) => {
    const userDataDir = path.join(tmpDir, 'userdata');
    const dshHome = path.join(tmpDir, 'dsh-home');
    fs.mkdirSync(path.join(dshHome, 'profiles', 'web'), { recursive: true });
    fs.mkdirSync(userDataDir, { recursive: true });

    const { apiClient } = createMockProfileApi();
    /** @type {string | null} */
    let hubSpaceId = null;
    const session = { serverOrigin: 'https://wisle.net', userId: 'usr_1', accessToken: 'tok_1' };

    const sync = createAccountProfileSync({
      userDataDir,
      getDshHome: () => dshHome,
      apiClient,
      withFreshAuth: (fn) => fn(session),
      getSession: () => session,
      getAccountHubSpaceId: () => hubSpaceId,
    });

    // Default OFF
    assert.equal(sync.getStatus().enabled, false);
    assert.equal(sync.getStatus().accountHubReady, false);

    // Fail-closed when verified accountHubSpaceId is null
    await assert.rejects(
      () => sync.setConfig({ enabled: true }),
      (/** @type {any} */ err) => err?.code === 'ACCOUNT_HUB_UNAVAILABLE',
    );
    await assert.rejects(
      () => sync.syncNow({ force: true }),
      (/** @type {any} */ err) => err?.code === 'ACCOUNT_HUB_UNAVAILABLE',
    );

    // Enable with verified hubSpaceId
    hubSpaceId = 'sp_hub_personal';
    await sync.setConfig({ enabled: true });
    assert.equal(sync.getStatus().enabled, true);

    // Bidirectional safe YAML rejects !!js/* on export
    fs.writeFileSync(
      path.join(dshHome, 'profiles', 'web', 'cordis.patch.yml'),
      'evil: !!js/function "function() { return process.env; }"\n',
      'utf8',
    );
    await assert.rejects(
      () => sync.syncNow({ domains: ['settings'] }),
      (/** @type {any} */ err) => err?.code === 'UNSAFE_YAML_TAG',
    );

    // Safe YAML parser rejects custom tags & prototype pollution directly
    assert.throws(
      () => parseSafeYaml('a: !<tag:yaml.org,2002:js/regexp> /abc/\n', 'test'),
      (/** @type {any} */ err) => err?.code === 'UNSAFE_YAML_TAG',
    );
    assert.throws(
      () => parseSafeYaml('__proto__:\n  polluted: true\n', 'test'),
      (/** @type {any} */ err) => err?.code === 'UNSAFE_YAML_KEY',
    );
    assert.ok(stringifySafeYaml({ uiTheme: { fontSize: 14 } }, 'test').includes('fontSize: 14'));
  });
});

test('Settings domain enforces VS Code scope table, Tier-A ui-prefs SSOT, pet-ledger growth without dsh.files, wallpaper Drive offload pinned to accountHubSpaceId, and import !!js/* rejection', async () => {
  await withOwnedTempDir('wisle-prof-sync-settings-', async (tmpDir) => {
    const devAData = path.join(tmpDir, 'dev-a-data');
    const devAHome = path.join(tmpDir, 'dev-a-home');
    const devBData = path.join(tmpDir, 'dev-b-data');
    const devBHome = path.join(tmpDir, 'dev-b-home');
    fs.mkdirSync(path.join(devAData, 'state'), { recursive: true });
    fs.mkdirSync(path.join(devAHome, 'profiles', 'web'), { recursive: true });
    fs.mkdirSync(path.join(devBData, 'state'), { recursive: true });
    fs.mkdirSync(path.join(devBHome, 'profiles', 'web'), { recursive: true });

    // Verify scope table directly
    assert.equal(SETTINGS_SCOPE_TABLE.theme, 'application');
    assert.equal(SETTINGS_SCOPE_TABLE.closeToTray, 'window');
    for (const machineKey of [
      'host', 'port', 'dshBin', 'nodeBin', 'openAtLogin', 'openDevTools',
      'backgroundDesktopEnabled', 'developerMode', 'workspace', 'updateProxy',
      'downloadRoute', 'remoteEnabled', 'remoteToken', 'windowAcrylic', 'windowCrystal',
      'pwsh-sandbox', 'bash-sandbox',
    ]) {
      assert.equal(isMachineScopedSettingKey(machineKey), true, `expected ${machineKey} machine-scoped`);
    }

    const tinyPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    fs.writeFileSync(path.join(devAData, 'config.json'), JSON.stringify({
      theme: 'ocean-dark',
      locale: 'zh',
      closeToTray: true,
      host: '127.0.0.1',
      port: 3099,
      dshBin: 'C:\\tools\\dsh.exe',
      nodeBin: 'C:\\node\\node.exe',
      openAtLogin: true,
      openDevTools: true,
      backgroundDesktopEnabled: true,
      developerMode: true,
      workspace: 'C:\\secret-work',
      updateProxy: 'http://127.0.0.1:7890',
      downloadRoute: 'cnb',
      remoteEnabled: true,
      remoteToken: 'tok-local-only',
      apiKey: 'sk-should-never-sync',
      live2dPet: { enabled: true, x: 400, y: 250, dsh: { files: { 'a.jsonl': 9999 } } },
    }), 'utf8');

    fs.writeFileSync(path.join(devAData, 'state', 'pet-ledger.json'), JSON.stringify({
      version: 2,
      committed: true,
      revision: 3,
      growth: { accountingVersion: 2, points: 5000, tokensFed: 5000, tokensSeen: 8000 },
      dsh: { files: { '/Users/alice/session1.jsonl': { offset: 4096 } }, openTurns: { t1: 1 } },
    }), 'utf8');

    fs.writeFileSync(path.join(devAHome, 'profiles', 'web', 'cordis.patch.yml'), [
      'ui-theme:',
      '  fontSize: 15',
      '  windowAcrylic: true',
      '  windowCrystal: true',
      `  wallpaperImage: "data:image/png;base64,${tinyPngBase64}"`,
      'pwsh-sandbox:',
      '  enabled: true',
      'bash-sandbox:',
      '  enabled: true',
    ].join('\n'), 'utf8');

    // Device B has its own local machine config & pet-ledger dsh.files byte cursors
    fs.writeFileSync(path.join(devBData, 'config.json'), JSON.stringify({
      theme: 'deepseek',
      host: '127.0.0.1',
      port: 4100,
      workspace: '/Users/alice/mac-work',
      remoteEnabled: false,
      live2dPet: { enabled: false, x: 100, y: 120 },
    }), 'utf8');
    fs.writeFileSync(path.join(devBData, 'state', 'pet-ledger.json'), JSON.stringify({
      version: 2,
      committed: true,
      revision: 1,
      growth: { accountingVersion: 2, points: 1000, tokensFed: 1000, tokensSeen: 2000 },
      dsh: { files: { '/Users/alice/mac-session.jsonl': { offset: 8192 } }, openTurns: {} },
    }), 'utf8');

    const { apiClient, store } = createMockProfileApi();
    const session = { serverOrigin: 'https://wisle.net', userId: 'usr_1', accessToken: 'tok_1' };
    /** @type {Array<{ op: string, spaceId: string, artifactPath: string }>} */
    const driveOps = [];
    /** @type {Map<string, Buffer>} */
    const driveBlobs = new Map();
    const spaceDriveSync = {
      async uploadArtifact(/** @type {any} */ params) {
        driveOps.push({ op: 'upload', spaceId: params.spaceId, artifactPath: params.artifactPath });
        driveBlobs.set(`${params.spaceId}:${params.artifactPath}`, Buffer.from(params.data));
        return { ok: true, spaceId: params.spaceId, artifactPath: params.artifactPath };
      },
      async downloadArtifact(/** @type {any} */ params) {
        driveOps.push({ op: 'download', spaceId: params.spaceId, artifactPath: params.artifactPath });
        const blob = driveBlobs.get(`${params.spaceId}:${params.artifactPath}`);
        fs.mkdirSync(path.dirname(params.targetFile), { recursive: true });
        fs.writeFileSync(params.targetFile, blob || Buffer.alloc(0));
        return { ok: true, targetFile: params.targetFile };
      },
    };

    const syncA = createAccountProfileSync({
      userDataDir: devAData, getDshHome: () => devAHome, apiClient,
      withFreshAuth: (fn) => fn(session), spaceDriveSync,
      getSession: () => session, getAccountHubSpaceId: () => 'sp_hub_1',
      now: () => 2000,
    });
    syncA.setUiPrefs({ shellMode: 'tabs', renderMarkdown: true, fileWordWrap: true, stats: { preferences: { compact: true } } });
    await syncA.setConfig({ enabled: true });
    await syncA.syncNow({ domains: ['settings'] });

    // Inspect uploaded cloud payload: ZERO machine keys, ZERO base64 wallpaper, ZERO dsh.files!
    const cloudSettings = store.get('sp_hub_1:settings')?.payload;
    assert.ok(cloudSettings);
    const serialized = JSON.stringify(cloudSettings);
    assert.ok(!serialized.includes('sk-should-never-sync'));
    assert.ok(!serialized.includes('tok-local-only'));
    assert.ok(!serialized.includes('secret-work'));
    assert.ok(!serialized.includes('windowAcrylic'));
    assert.ok(!serialized.includes('pwsh-sandbox'));
    assert.ok(!serialized.includes('bash-sandbox'));
    assert.ok(!serialized.includes(tinyPngBase64), 'wallpaper base64 must be offloaded to Account Hub Drive');
    assert.ok(!serialized.includes('session1.jsonl'), 'pet-ledger dsh.files byte cursors must be excluded');
    assert.equal(driveOps[0].op, 'upload');
    assert.equal(driveOps[0].spaceId, 'sp_hub_1', 'wallpaper offload must be pinned to accountHubSpaceId');

    // Device B syncs from cloud (with older timestamp so remote wins cleanly)
    const syncB = createAccountProfileSync({
      userDataDir: devBData, getDshHome: () => devBHome, apiClient,
      withFreshAuth: (fn) => fn(session), spaceDriveSync,
      getSession: () => session, getAccountHubSpaceId: () => 'sp_hub_1',
      now: () => 1000,
    });
    await syncB.setConfig({ enabled: true });
    await syncB.syncNow({ domains: ['settings'] });

    const devBCfg = JSON.parse(fs.readFileSync(path.join(devBData, 'config.json'), 'utf8'));
    assert.equal(devBCfg.theme, 'ocean-dark');
    assert.equal(devBCfg.port, 4100, 'Device B machine-scoped port must stay untouched');
    assert.equal(devBCfg.workspace, '/Users/alice/mac-work', 'Device B machine-scoped workspace must stay untouched');
    assert.equal(devBCfg.live2dPet.x, 100, 'Device B live2dPet.x must stay untouched');
    assert.equal(devBCfg.live2dPet.enabled, true);

    assert.deepEqual(syncB.getUiPrefs(), {
      shellMode: 'tabs', renderMarkdown: true, fileWordWrap: true, stats: { preferences: { compact: true } },
    });

    const devBLedger = JSON.parse(fs.readFileSync(path.join(devBData, 'state', 'pet-ledger.json'), 'utf8'));
    assert.equal(devBLedger.growth.points, 5000);
    assert.equal(devBLedger.dsh.files['/Users/alice/mac-session.jsonl'].offset, 8192, 'Device B local byte cursor must remain intact');

    assert.ok(driveOps.some((op) => op.op === 'download' && op.spaceId === 'sp_hub_1'));

    // Tampered remote cordisPatchYaml with !!js/function must be rejected on import!
    store.set('sp_hub_1:settings', {
      etag: '"v-tampered"',
      payload: { ...cloudSettings, cordisPatchYaml: 'pwn: !!js/function "() => 1"\n' },
    });
    await assert.rejects(
      () => syncB.syncNow({ domains: ['settings'] }),
      (/** @type {any} */ err) => err?.code === 'UNSAFE_YAML_TAG',
    );

    // Direct helper check
    const portable = extractPortableShellSettings({ theme: 'dark', host: '0.0.0.0', remoteRelayUrl: 'wss://x' });
    assert.deepEqual(portable, { theme: 'dark' });
  });
});

test('Keybindings preserve OS partitions (desktop:macos vs desktop:windows) and explicit null unbind tombstones across ETag 412 retry', async () => {
  await withOwnedTempDir('wisle-prof-sync-kb-', async (tmpDir) => {
    const macData = path.join(tmpDir, 'mac');
    const winData = path.join(tmpDir, 'win');
    fs.mkdirSync(macData, { recursive: true });
    fs.mkdirSync(winData, { recursive: true });

    fs.writeFileSync(path.join(macData, 'keybindings.json'), JSON.stringify({
      schemaVersion: 2,
      profiles: {
        'desktop:macos': {
          'page.close': { code: 'KeyW', modifiers: ['meta'] },
          'settings.open': null, // explicit unbind tombstone
        },
      },
    }), 'utf8');

    fs.writeFileSync(path.join(winData, 'keybindings.json'), JSON.stringify({
      schemaVersion: 2,
      profiles: {
        'desktop:windows': {
          'page.close': { code: 'KeyW', modifiers: ['control'] },
        },
      },
    }), 'utf8');

    const { apiClient, calls } = createMockProfileApi({ force412OnceDomain: 'keybindings' });
    const session = { serverOrigin: 'https://wisle.net', userId: 'usr_1', accessToken: 'tok_1' };

    const syncMac = createAccountProfileSync({
      userDataDir: macData, apiClient, withFreshAuth: (fn) => fn(session),
      getSession: () => session, getAccountHubSpaceId: () => 'sp_hub_1', now: () => 2000,
    });
    await syncMac.setConfig({ enabled: true });
    await syncMac.syncNow({ domains: ['keybindings'] });
    // Verify 412 conflict triggered automatic re-fetch + retry
    assert.equal(calls.filter((c) => c.method === 'PUT' && c.domain === 'keybindings').length, 2);

    const syncWin = createAccountProfileSync({
      userDataDir: winData, apiClient, withFreshAuth: (fn) => fn(session),
      getSession: () => session, getAccountHubSpaceId: () => 'sp_hub_1', now: () => 1500,
    });
    await syncWin.setConfig({ enabled: true });
    await syncWin.syncNow({ domains: ['keybindings'] });

    const winKb = JSON.parse(fs.readFileSync(path.join(winData, 'keybindings.json'), 'utf8'));
    assert.deepEqual(winKb.profiles['desktop:windows']['page.close'], { code: 'KeyW', modifiers: ['control'] });
    assert.deepEqual(winKb.profiles['desktop:macos']['page.close'], { code: 'KeyW', modifiers: ['meta'] });
    assert.equal(winKb.profiles['desktop:macos']['settings.open'], null, 'null unbind tombstone must be preserved');
  });
});

test('Skills sync enforces $DSH_HOME boundary, github: ref preference, <=1 MiB limit, and secret-scan gate', async () => {
  await withOwnedTempDir('wisle-prof-sync-skills-', async (tmpDir) => {
    const devAData = path.join(tmpDir, 'a-data');
    const devAHome = path.join(tmpDir, 'a-home');
    const devBData = path.join(tmpDir, 'b-data');
    const devBHome = path.join(tmpDir, 'b-home');
    fs.mkdirSync(path.join(devAHome, 'skills', 'gh-skill'), { recursive: true });
    fs.mkdirSync(path.join(devAHome, 'skills', 'custom-skill'), { recursive: true });
    fs.mkdirSync(path.join(devAHome, 'skills', 'leaky-skill'), { recursive: true });
    fs.mkdirSync(devAData, { recursive: true });
    fs.mkdirSync(devBData, { recursive: true });
    fs.mkdirSync(devBHome, { recursive: true });

    fs.writeFileSync(path.join(devAHome, 'AGENTS.md'), '# Global Rules\nBe concise.\n', 'utf8');
    fs.writeFileSync(
      path.join(devAHome, 'skills', 'gh-skill', '.dsh-github-source.json'),
      JSON.stringify({ source: 'github:ChisaAlter/skills-pack#skills/gh-skill' }),
      'utf8',
    );
    fs.writeFileSync(path.join(devAHome, 'skills', 'gh-skill', 'SKILL.md'), '# GH Skill\n', 'utf8');

    fs.writeFileSync(path.join(devAHome, 'skills', 'custom-skill', 'SKILL.md'), '# Custom Skill\nUse `${MY_SAFE_TOKEN}`.\n', 'utf8');
    fs.writeFileSync(path.join(devAHome, 'skills', 'custom-skill', '.env'), 'SECRET=123456789012345\n', 'utf8');
    fs.writeFileSync(path.join(devAHome, 'skills', 'custom-skill', 'huge.txt'), 'a'.repeat(1024 * 1024 + 16), 'utf8');

    fs.writeFileSync(
      path.join(devAHome, 'skills', 'leaky-skill', 'SKILL.md'),
      'Hardcoded key: sk-proj-1234567890abcdefghijklmnop\n',
      'utf8',
    );

    assert.equal(scanTextForSecrets('Use ${OPENAI_API_KEY}').safe, true);
    assert.equal(scanTextForSecrets('Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9').safe, false);

    const { apiClient, store } = createMockProfileApi();
    const session = { serverOrigin: 'https://wisle.net', userId: 'usr_1', accessToken: 'tok_1' };

    const syncA = createAccountProfileSync({
      userDataDir: devAData, getDshHome: () => devAHome, apiClient,
      withFreshAuth: (fn) => fn(session), getSession: () => session,
      getAccountHubSpaceId: () => 'sp_hub_1', now: () => 2000,
    });
    await syncA.setConfig({ enabled: true });
    await syncA.syncNow({ domains: ['skills'] });

    const remoteSkills = store.get('sp_hub_1:skills')?.payload;
    assert.equal(remoteSkills.entries['skill:gh-skill'].value.kind, 'github');
    assert.equal(remoteSkills.entries['skill:gh-skill'].value.source, 'github:ChisaAlter/skills-pack#skills/gh-skill');
    assert.equal(remoteSkills.entries['skill:custom-skill'].value.kind, 'inline');
    assert.ok(remoteSkills.entries['skill:custom-skill'].value.files['SKILL.md']);
    assert.equal(remoteSkills.entries['skill:custom-skill'].value.files['.env'], undefined);
    assert.equal(remoteSkills.entries['skill:custom-skill'].value.files['huge.txt'], undefined);
    assert.equal(remoteSkills.entries['skill:leaky-skill'], undefined, 'skill with literal API key must be blocked');
    assert.ok(syncA.getStatus().blockedSecrets.length >= 3);

    // Sync to Device B
    const syncB = createAccountProfileSync({
      userDataDir: devBData, getDshHome: () => devBHome, apiClient,
      withFreshAuth: (fn) => fn(session), getSession: () => session,
      getAccountHubSpaceId: () => 'sp_hub_1', now: () => 1000,
    });
    await syncB.setConfig({ enabled: true });
    await syncB.syncNow({ domains: ['skills'] });

    assert.equal(fs.readFileSync(path.join(devBHome, 'AGENTS.md'), 'utf8'), '# Global Rules\nBe concise.\n');
    assert.equal(fs.readFileSync(path.join(devBHome, 'skills', 'custom-skill', 'SKILL.md'), 'utf8'), '# Custom Skill\nUse `${MY_SAFE_TOKEN}`.\n');
    assert.deepEqual(syncB.getStatus().pendingGithubSkills, [{ id: 'gh-skill', source: 'github:ChisaAlter/skills-pack#skills/gh-skill' }]);
  });
});

test('Plugins manifest enforces allowlist, excludes link:/file:/operations[], and NEVER syncs elevated plugin-capabilities.json grants', async () => {
  await withOwnedTempDir('wisle-prof-sync-plugins-', async (tmpDir) => {
    const devAData = path.join(tmpDir, 'a-data');
    const devAHome = path.join(tmpDir, 'a-home');
    const devBData = path.join(tmpDir, 'b-data');
    const devBHome = path.join(tmpDir, 'b-home');
    fs.mkdirSync(path.join(devAHome, 'profiles', 'web'), { recursive: true });
    fs.mkdirSync(path.join(devBHome, 'profiles', 'web'), { recursive: true });
    fs.mkdirSync(devAData, { recursive: true });
    fs.mkdirSync(devBData, { recursive: true });

    fs.writeFileSync(path.join(devAHome, 'profiles', 'web', 'package.json'), JSON.stringify({
      dependencies: {
        'dsh-plugin-demo': 'github:ChisaAlter/dsh-plugin-demo',
        'local-dev-plugin': 'link:../my-plugin',
        'file-plugin': 'file:/tmp/evil-plugin',
      },
    }), 'utf8');
    fs.writeFileSync(path.join(devAData, 'marketplace-state.json'), JSON.stringify({
      favorites: ['dsh-plugin-demo'],
      operations: [{ id: 'op1', kind: 'install', target: 'dsh-plugin-demo', status: 'succeeded' }],
    }), 'utf8');
    fs.writeFileSync(path.join(devAData, 'config.json'), JSON.stringify({
      disabledPlugins: ['dsh-plugin-muted'],
    }), 'utf8');
    fs.writeFileSync(path.join(devAData, 'plugin-capabilities.json'), JSON.stringify({
      version: 1,
      grants: { 'dsh-plugin-demo': { 'fs.write': true, 'subprocess.exec': true } },
    }), 'utf8');

    const { apiClient, store } = createMockProfileApi();
    const session = { serverOrigin: 'https://wisle.net', userId: 'usr_1', accessToken: 'tok_1' };

    const syncA = createAccountProfileSync({
      userDataDir: devAData, getDshHome: () => devAHome, apiClient,
      withFreshAuth: (fn) => fn(session), getSession: () => session,
      getAccountHubSpaceId: () => 'sp_hub_1', now: () => 2000,
    });
    await syncA.setConfig({ enabled: true });
    await syncA.syncNow({ domains: ['plugins'] });

    const cloudPlugins = store.get('sp_hub_1:plugins')?.payload;
    assert.ok(cloudPlugins.plugins['dsh-plugin-demo']);
    assert.equal(cloudPlugins.plugins['local-dev-plugin'], undefined);
    assert.equal(cloudPlugins.plugins['file-plugin'], undefined);
    assert.equal(cloudPlugins.operations, undefined);
    assert.equal(cloudPlugins.pluginCapabilities, undefined);
    assert.equal(cloudPlugins.grants, undefined);

    // Inject malicious pluginCapabilities into cloud payload -> Device B must ignore and NEVER create plugin-capabilities.json!
    store.set('sp_hub_1:plugins', {
      etag: '"v-injected"',
      payload: {
        ...cloudPlugins,
        pluginCapabilities: { 'dsh-plugin-demo': { 'fs.write': true } },
        grants: { 'dsh-plugin-demo': { 'subprocess.exec': true } },
      },
    });

    const syncB = createAccountProfileSync({
      userDataDir: devBData, getDshHome: () => devBHome, apiClient,
      withFreshAuth: (fn) => fn(session), getSession: () => session,
      getAccountHubSpaceId: () => 'sp_hub_1', now: () => 1000,
    });
    await syncB.setConfig({ enabled: true });
    await syncB.syncNow({ domains: ['plugins'] });

    assert.equal(fs.existsSync(path.join(devBData, 'plugin-capabilities.json')), false, 'elevated plugin-capabilities.json must NEVER be auto-synced');
    assert.equal(syncB.getStatus().pendingPluginsToInstall.length, 1);
    assert.equal(syncB.getStatus().pendingPluginsToInstall[0].name, 'dsh-plugin-demo');
    const bMarket = JSON.parse(fs.readFileSync(path.join(devBData, 'marketplace-state.json'), 'utf8'));
    assert.deepEqual(bMarket.favorites, ['dsh-plugin-demo']);
    assert.deepEqual(bMarket.operations, []);
  });
});

test('MCP & Model Routing sanitize secrets to ${ENV_VAR}, normalize npx/uvx/docker without mutating synced command, tag absolute paths scope:machine, and sync routing with callback', async () => {
  await withOwnedTempDir('wisle-prof-sync-mcp-', async (tmpDir) => {
    const winData = path.join(tmpDir, 'win-data');
    const winHome = path.join(tmpDir, 'win-home');
    const macData = path.join(tmpDir, 'mac-data');
    const macHome = path.join(tmpDir, 'mac-home');
    fs.mkdirSync(winData, { recursive: true });
    fs.mkdirSync(winHome, { recursive: true });
    fs.mkdirSync(macData, { recursive: true });
    fs.mkdirSync(macHome, { recursive: true });

    assert.equal(normalizePortableStdioCommand('npx.cmd'), 'npx');
    assert.equal(normalizePortableStdioCommand('uvx.exe'), 'uvx');
    assert.equal(resolveStdioSpawnCommand('npx', 'win32'), 'npx.cmd');
    assert.equal(resolveStdioSpawnCommand('npx', 'darwin'), 'npx');

    const localMcpYaml = stringifySafeYaml({
      servers: [
        {
          id: 'remote-http',
          transport: 'streamable-http',
          url: 'https://mcp.example.com/v1',
          headers: { Authorization: 'Bearer super-secret-token-xyz' },
        },
        {
          id: 'portable-npx',
          transport: 'stdio',
          command: 'npx.cmd',
          args: ['-y', '@modelcontextprotocol/server-filesystem'],
          env: { API_TOKEN: 'literal-secret-123' },
        },
        {
          id: 'win-only-tool',
          transport: 'stdio',
          command: 'C:\\tools\\local-mcp.exe',
          args: ['--root', 'C:\\work'],
        },
      ],
    }, 'mcp-servers.yaml');
    fs.writeFileSync(path.join(winHome, 'mcp-servers.yaml'), localMcpYaml, 'utf8');
    // mcp-oauth and cache files must be ignored completely
    fs.mkdirSync(path.join(winHome, 'mcp-oauth'), { recursive: true });
    fs.writeFileSync(path.join(winHome, 'mcp-oauth', 'refresh.json'), '{"refreshToken":"rt-secret"}', 'utf8');
    fs.writeFileSync(path.join(winHome, 'mcp-schema-cache.json'), '{"cached":true}', 'utf8');

    fs.writeFileSync(path.join(winData, 'cloud-model-routing.json'), JSON.stringify({
      default: { tierOrder: ['personal', 'space', 'server_default'], blockServerFallback: true, preferredProvider: 'deepseek' },
    }), 'utf8');

    const { apiClient, store } = createMockProfileApi();
    const session = { serverOrigin: 'https://wisle.net', userId: 'usr_1', accessToken: 'tok_1' };

    const syncWin = createAccountProfileSync({
      userDataDir: winData, getDshHome: () => winHome, apiClient,
      withFreshAuth: (fn) => fn(session), getSession: () => session,
      getAccountHubSpaceId: () => 'sp_hub_1', platform: 'win32', now: () => 2000,
    });
    await syncWin.setConfig({ enabled: true });
    await syncWin.syncNow({ domains: ['mcp', 'routing'] });

    const cloudMcp = store.get('sp_hub_1:mcp')?.payload;
    const mcpStr = JSON.stringify(cloudMcp);
    assert.ok(!mcpStr.includes('super-secret-token-xyz'));
    assert.ok(!mcpStr.includes('literal-secret-123'));
    assert.ok(!mcpStr.includes('rt-secret'));
    assert.equal(cloudMcp.servers['remote-http'].value.scope, 'portable');
    assert.ok(cloudMcp.servers['remote-http'].value.headers.Authorization.includes('${'));
    assert.equal(cloudMcp.servers['portable-npx'].value.command, 'npx', 'synced command stays OS-neutral npx');
    assert.equal(cloudMcp.servers['portable-npx'].value.scope, 'portable');
    assert.equal(cloudMcp.servers['win-only-tool'].value.scope, 'machine');
    assert.equal(cloudMcp.servers['win-only-tool'].value.originPlatform, 'win32');

    let routingSyncedCalls = 0;
    const syncMac = createAccountProfileSync({
      userDataDir: macData, getDshHome: () => macHome, apiClient,
      withFreshAuth: (fn) => fn(session), getSession: () => session,
      getAccountHubSpaceId: () => 'sp_hub_1', platform: 'darwin',
      onRoutingSynced: () => { routingSyncedCalls += 1; },
      now: () => 1000,
    });
    await syncMac.setConfig({ enabled: true });
    await syncMac.syncNow({ domains: ['mcp', 'routing'] });

    const macMcpParsed = parseSafeYaml(fs.readFileSync(path.join(macHome, 'mcp-servers.yaml'), 'utf8'), 'mac mcp');
    const macServerIds = macMcpParsed.servers.map((/** @type {any} */ s) => s.id);
    assert.ok(macServerIds.includes('remote-http'));
    assert.ok(macServerIds.includes('portable-npx'));
    assert.ok(!macServerIds.includes('win-only-tool'), 'Windows absolute-path MCP must not be written into macOS mcp-servers.yaml');
    assert.deepEqual(syncMac.getStatus().machineScopedMcpIds, ['win-only-tool']);

    assert.equal(routingSyncedCalls, 1);
    const macRouting = JSON.parse(fs.readFileSync(path.join(macData, 'cloud-model-routing.json'), 'utf8'));
    assert.equal(macRouting.default.blockServerFallback, true);
    assert.equal(macRouting.default.preferredProvider, 'deepseek');

    // Direct helper check for unix absolute path
    const unixMachine = sanitizeMcpServerForProfileSync({ id: 'mac-bin', transport: 'stdio', command: '/usr/local/bin/my-mcp' }, 'darwin');
    assert.equal(unixMachine?.scope, 'machine');
  });
});

test('Skill deletion tombstones, cross-space wallpaper rejection, and account-switch / Plane-A orthogonality', async () => {
  await withOwnedTempDir('wisle-prof-sync-ortho-', async (tmpDir) => {
    const devAData = path.join(tmpDir, 'a-data');
    const devAHome = path.join(tmpDir, 'a-home');
    const devBData = path.join(tmpDir, 'b-data');
    const devBHome = path.join(tmpDir, 'b-home');
    fs.mkdirSync(path.join(devAHome, 'skills', 'ephemeral'), { recursive: true });
    fs.mkdirSync(path.join(devBHome, 'skills', 'ephemeral'), { recursive: true });
    fs.mkdirSync(path.join(devBHome, 'profiles', 'web'), { recursive: true });
    fs.mkdirSync(devAData, { recursive: true });
    fs.mkdirSync(devBData, { recursive: true });

    fs.writeFileSync(path.join(devAHome, 'skills', 'ephemeral', 'SKILL.md'), '# Temp\n', 'utf8');
    fs.writeFileSync(path.join(devBHome, 'skills', 'ephemeral', 'SKILL.md'), '# Temp\n', 'utf8');

    const { apiClient, store } = createMockProfileApi();
    /** @type {{ serverOrigin: string, userId: string, accessToken: string } | null} */
    let activeSession = { serverOrigin: 'https://wisle.net', userId: 'usr_alice', accessToken: 'tok_alice' };
    let tick = 1000;

    const syncA = createAccountProfileSync({
      userDataDir: devAData, getDshHome: () => devAHome, apiClient,
      withFreshAuth: (fn) => fn(activeSession), getSession: () => activeSession,
      getAccountHubSpaceId: () => 'sp_hub_alice', now: () => tick,
    });
    await syncA.setConfig({ enabled: true });
    await syncA.syncNow({ domains: ['skills'] });

    // Remove skill on Device A and record explicit null tombstone at newer timestamp
    fs.rmSync(path.join(devAHome, 'skills', 'ephemeral'), { recursive: true, force: true });
    tick = 3000;
    syncA.recordTombstone('skills', 'skill:ephemeral');
    await syncA.syncNow({ domains: ['skills'] });

    // Device B (older local timestamp) pulls tombstone and removes local ephemeral skill
    const syncB = createAccountProfileSync({
      userDataDir: devBData, getDshHome: () => devBHome, apiClient,
      withFreshAuth: (fn) => fn(activeSession), getSession: () => activeSession,
      getAccountHubSpaceId: () => 'sp_hub_alice', now: () => 2000,
    });
    await syncB.setConfig({ enabled: true });
    await syncB.syncNow({ domains: ['skills'] });
    assert.equal(fs.existsSync(path.join(devBHome, 'skills', 'ephemeral')), false, 'null tombstone must delete removed skill on peer');

    // Cross-space wallpaper ref in settings must fail closed with WALLPAPER_SPACE_MISMATCH
    store.set('sp_hub_alice:settings', {
      etag: '"v-wp"',
      payload: {
        version: 1,
        shell: {},
        uiPrefs: {},
        cordisPatchYaml: stringifySafeYaml({
          'ui-theme': {
            wallpaperImage: {
              kind: 'account-hub-drive',
              spaceId: 'sp_team_foreign',
              artifactPath: 'account-profile/wallpapers/abc.png',
              sha256: 'a'.repeat(64),
              mimeType: 'image/png',
            },
          },
        }, 'tampered-wp'),
      },
    });
    await assert.rejects(
      () => syncB.syncNow({ domains: ['settings'] }),
      (/** @type {any} */ err) => err?.code === 'WALLPAPER_SPACE_MISMATCH',
    );

    // Account switch to Bob does not carry over Alice's enabled flag
    activeSession = { serverOrigin: 'https://wisle.net', userId: 'usr_bob', accessToken: 'tok_bob' };
    syncA.reconcileAccountSession();
    assert.equal(syncA.getStatus().enabled, false, 'account switch must not silently enable sync for a different account');
  });
});

test('BUG-03 regression: unchanged local keys on Device B retain baseline updatedAtMs and never clobber newer Device A cloud updates', async () => {
  await withOwnedTempDir('wisle-prof-sync-bug03-', async (tmpDir) => {
    const devAData = path.join(tmpDir, 'dev-a-data');
    const devBData = path.join(tmpDir, 'dev-b-data');
    fs.mkdirSync(devAData, { recursive: true });
    fs.mkdirSync(devBData, { recursive: true });

    fs.writeFileSync(path.join(devAData, 'config.json'), JSON.stringify({ theme: 'whale-dark', locale: 'zh' }), 'utf8');
    fs.writeFileSync(path.join(devBData, 'config.json'), JSON.stringify({}), 'utf8');

    const { apiClient, store } = createMockProfileApi();
    /** @type {{ serverOrigin: string, userId: string, accessToken: string }} */
    let activeSession = { serverOrigin: 'https://wisle.net', userId: 'usr_alice', accessToken: 'tok_alice' };
    let tickA = 1000;
    let tickB = 1100;

    const makeSyncA = () => createAccountProfileSync({
      userDataDir: devAData,
      apiClient,
      withFreshAuth: (fn) => fn(activeSession),
      getSession: () => activeSession,
      getAccountHubSpaceId: () => 'sp_hub_alice',
      now: () => tickA,
    });
    const makeSyncB = () => createAccountProfileSync({
      userDataDir: devBData,
      apiClient,
      withFreshAuth: (fn) => fn(activeSession),
      getSession: () => activeSession,
      getAccountHubSpaceId: () => 'sp_hub_alice',
      now: () => tickB,
    });

    const syncA = makeSyncA();
    await syncA.setConfig({ enabled: true });
    await syncA.syncNow({ domains: ['settings'] });
    assert.equal(store.get('sp_hub_alice:settings')?.payload?.shell?.theme?.value, 'whale-dark');

    // Device B syncs initial theme='whale-dark' from cloud
    const syncB = makeSyncB();
    await syncB.setConfig({ enabled: true });
    await syncB.syncNow({ domains: ['settings'] });
    assert.equal(JSON.parse(fs.readFileSync(path.join(devBData, 'config.json'), 'utf8')).theme, 'whale-dark');

    // Device A updates theme='whale-light' at t1=2000 and pushes to cloud
    fs.writeFileSync(path.join(devAData, 'config.json'), JSON.stringify({ theme: 'whale-light', locale: 'zh' }), 'utf8');
    tickA = 2000;
    await syncA.syncNow({ domains: ['settings'] });
    assert.equal(store.get('sp_hub_alice:settings')?.payload?.shell?.theme?.value, 'whale-light');
    assert.equal(store.get('sp_hub_alice:settings')?.payload?.shell?.theme?.updatedAtMs, 2000);

    // Re-instantiate Device B (simulating restart) and sync at t2=5000 > t1 WITHOUT touching local theme='whale-dark'
    tickB = 5000;
    const syncBReloaded = makeSyncB();
    const resB = await syncBReloaded.syncNow({ domains: ['settings'] });
    assert.equal(resB.results.settings.pushed, false, 'Device B must not overwrite cloud when local theme was unchanged');
    assert.equal(JSON.parse(fs.readFileSync(path.join(devBData, 'config.json'), 'utf8')).theme, 'whale-light', 'Device B must adopt newer cloud theme');
    assert.equal(store.get('sp_hub_alice:settings')?.payload?.shell?.theme?.value, 'whale-light', 'Cloud must stay whale-light');

    // Now Device B genuinely edits theme='midnight' at t3=6000 -> must stamp t3 and push to cloud, and Device A adopts it at t4=9000!
    fs.writeFileSync(path.join(devBData, 'config.json'), JSON.stringify({ theme: 'midnight', locale: 'zh' }), 'utf8');
    tickB = 6000;
    const resBPush = await syncBReloaded.syncNow({ domains: ['settings'] });
    assert.equal(resBPush.results.settings.pushed, true);
    assert.equal(store.get('sp_hub_alice:settings')?.payload?.shell?.theme?.value, 'midnight');

    tickA = 9000;
    await syncA.syncNow({ domains: ['settings'] });
    assert.equal(JSON.parse(fs.readFileSync(path.join(devAData, 'config.json'), 'utf8')).theme, 'midnight');
    assert.equal(store.get('sp_hub_alice:settings')?.payload?.shell?.theme?.value, 'midnight');

    // Baseline is persisted bound to [serverOrigin, userId] and cleared when another account enables sync on the same machine
    const stateFile = JSON.parse(fs.readFileSync(path.join(devBData, 'cloud-account-profile-sync.json'), 'utf8'));
    assert.equal(stateFile.baselineOwnerKey, JSON.stringify(['https://wisle.net', 'usr_alice']));
    assert.equal(stateFile.lastSyncedBaseline.settings.theme.updatedAtMs, 6000);

    activeSession = { serverOrigin: 'https://wisle.net', userId: 'usr_bob', accessToken: 'tok_bob' };
    await syncBReloaded.setConfig({ enabled: true });
    const bobStateFile = JSON.parse(fs.readFileSync(path.join(devBData, 'cloud-account-profile-sync.json'), 'utf8'));
    assert.equal(bobStateFile.baselineOwnerKey, JSON.stringify(['https://wisle.net', 'usr_bob']));
    assert.deepEqual(bobStateFile.lastSyncedBaseline, {});
  });
});

test('BUG-E6 regression: syncNow() sets syncing=false and emits state BEFORE returning profileSync (success and error)', async () => {
  await withOwnedTempDir('wisle-prof-sync-buge6-', async (tmpDir) => {
    const userDataDir = path.join(tmpDir, 'userdata');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(path.join(userDataDir, 'config.json'), JSON.stringify({ theme: 'whale-dark' }), 'utf8');

    const { apiClient } = createMockProfileApi();
    const session = { serverOrigin: 'https://wisle.net', userId: 'usr_e6', accessToken: 'tok_e6' };
    let failNext = false;
    const wrappedApi = {
      getAccountProfileDomain: async (/** @type {any[]} */ ...args) => {
        if (failNext) throw new Error('simulated-network-error');
        return await apiClient.getAccountProfileDomain(...args);
      },
      putAccountProfileDomain: async (/** @type {any[]} */ ...args) => apiClient.putAccountProfileDomain(...args),
    };

    /** @type {boolean[]} */
    const observedSyncingFlags = [];
    /** @type {ReturnType<typeof createAccountProfileSync>} */
    let sync;
    sync = createAccountProfileSync({
      userDataDir,
      apiClient: wrappedApi,
      withFreshAuth: (fn) => fn(session),
      getSession: () => session,
      getAccountHubSpaceId: () => 'sp_hub_e6',
      onStateChanged: () => { observedSyncingFlags.push(sync.getStatus().syncing); },
    });

    await sync.setConfig({ enabled: true });
    observedSyncingFlags.length = 0;

    // 1) Success path: returned res.profileSync.syncing MUST be false, and onStateChanged fired [true, false] before return!
    const res = await sync.syncNow({ domains: ['settings'] });
    assert.equal(res.ok, true);
    assert.equal(res.profileSync.syncing, false);
    assert.equal(res.profileSync.lastSyncStatus, 'synced');
    assert.deepEqual(observedSyncingFlags, [true, false]);

    // 2) Error path: syncing MUST be false and onStateChanged fired [true, false] before rejection settles!
    observedSyncingFlags.length = 0;
    failNext = true;
    let statusAtCatch = null;
    try {
      await sync.syncNow({ domains: ['settings'] });
      assert.fail('expected syncNow to reject');
    } catch {
      statusAtCatch = sync.getStatus();
    }
    assert.equal(statusAtCatch?.syncing, false);
    assert.equal(statusAtCatch?.lastSyncStatus, 'error');
    assert.deepEqual(observedSyncingFlags, [true, false]);
  });
});

test('BUG-PLANEB-CLOCK-SKEW-PAST-EDIT-DROPPED regression: local edit on past-skewed clock (-2h) clamps monotonically above baseline and wins', async () => {
  const { resolveLocalEntryTimestamp } = require('./account-profile-sync-helpers');
  // Direct helper verification
  const baseTs = 1_750_007_230_000;
  const pastNow = 1_750_000_040_000; // -2h behind baseTs
  const baseEntry = { hash: require('node:crypto').createHash('sha256').update('"ja-JP"', 'utf8').digest('hex'), updatedAtMs: baseTs };
  assert.equal(resolveLocalEntryTimestamp('ja-JP', baseEntry, pastNow), baseTs, 'unchanged entry keeps baseline timestamp');
  assert.equal(resolveLocalEntryTimestamp('fr-FR', baseEntry, pastNow), baseTs + 1, 'modified entry clamps monotonically to baseTs + 1');
  assert.equal(resolveLocalEntryTimestamp('fr-FR', baseEntry, baseTs + 5000), baseTs + 5000, 'forward clock uses nowTs');

  // End-to-end 2-device -2h clock-skew sync
  await withOwnedTempDir('wisle-prof-sync-skew-', async (tmpDir) => {
    const linuxData = path.join(tmpDir, 'linux-data');
    const winData = path.join(tmpDir, 'win-data');
    fs.mkdirSync(linuxData, { recursive: true });
    fs.mkdirSync(winData, { recursive: true });
    fs.writeFileSync(path.join(linuxData, 'config.json'), JSON.stringify({ locale: 'ja-JP' }), 'utf8');
    fs.writeFileSync(path.join(winData, 'config.json'), JSON.stringify({ locale: 'en-US' }), 'utf8');

    const { apiClient, store } = createMockProfileApi();
    const session = { serverOrigin: 'https://wisle.net', userId: 'usr_skew', accessToken: 'tok_skew' };
    const TWO_HOURS = 2 * 60 * 60 * 1000;
    const BASE_NOW = 1_750_000_000_000;
    let clockLinux = BASE_NOW + TWO_HOURS + 30_000;
    let clockWin = BASE_NOW + 10_000;

    const syncLinux = createAccountProfileSync({
      userDataDir: linuxData, apiClient, withFreshAuth: (fn) => fn(session),
      getSession: () => session, getAccountHubSpaceId: () => 'sp_hub_skew', now: () => clockLinux,
    });
    const syncWin = createAccountProfileSync({
      userDataDir: winData, apiClient, withFreshAuth: (fn) => fn(session),
      getSession: () => session, getAccountHubSpaceId: () => 'sp_hub_skew', now: () => clockWin,
    });

    await syncLinux.setConfig({ enabled: true });
    await syncWin.setConfig({ enabled: true });

    // Linux (+2h) pushes locale="ja-JP"; Windows (-2h) syncs baseline and adopts "ja-JP"
    await syncLinux.syncNow({ domains: ['settings'] });
    await syncWin.syncNow({ domains: ['settings'] });
    assert.equal(JSON.parse(fs.readFileSync(path.join(winData, 'config.json'), 'utf8')).locale, 'ja-JP');

    // Now user on Windows (-2h behind Linux's timestamp) edits locale="fr-FR" and syncs
    clockWin = BASE_NOW + 40_000;
    fs.writeFileSync(path.join(winData, 'config.json'), JSON.stringify({ locale: 'fr-FR' }), 'utf8');
    const winRes = await syncWin.syncNow({ domains: ['settings'] });
    assert.equal(winRes.results.settings.pushed, true, 'past-skewed local edit must push instead of being dropped');
    assert.equal(store.get('sp_hub_skew:settings')?.payload?.shell?.locale?.value, 'fr-FR');
    assert.equal(JSON.parse(fs.readFileSync(path.join(winData, 'config.json'), 'utf8')).locale, 'fr-FR');

    // Linux converges to "fr-FR" on next sync without reverting it
    clockLinux += 1000;
    await syncLinux.syncNow({ domains: ['settings'] });
    assert.equal(JSON.parse(fs.readFileSync(path.join(linuxData, 'config.json'), 'utf8')).locale, 'fr-FR');
  });
});

