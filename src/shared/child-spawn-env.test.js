'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { killProcessTree } = require('./process-tree');
const {
  childSpawnEnv,
  scrubBuildChildEnv,
  resolveCompileCacheConfig,
  pruneStaleCompileCaches,
} = require('./child-spawn-env');
const { setDesktopDshHome, clearDesktopDshHome } = require('./dsh-home');
const { DEFAULT_MARKETPLACE_CATALOG_URL, DEFAULT_PLUGIN_MARKET_INDEX_URL, resolveMarketplaceCatalogUrl } = require('./marketplace-catalog-config');
const {
  setCachedLoginShellEnvironment,
  resetLoginShellEnvironmentCache,
} = require('./login-shell-environment');
const pkg = require('../../package.json');

const HOME = path.resolve(path.sep, 'desktop', 'user-data', 'dsh-home');

test.beforeEach(() => {
  delete process.env.DSHD_HOME;
  setDesktopDshHome(HOME);
  resetLoginShellEnvironmentCache();
});

test.afterEach(() => {
  clearDesktopDshHome();
  resetLoginShellEnvironmentCache();
});

test('childSpawnEnv 强制桌面 DSH_HOME 并清掉 Electron 启动变量', () => {
  const env = childSpawnEnv({}, {
    baseEnv: {
      DSH_HOME: '/home/user/.dsh',
      dsh_home: '/home/user/.dsh-variant',
      ELECTRON_RUN_AS_NODE: '1',
      ELECTRON_NO_ASAR: '1',
      DSH_CAPTAIN_CLOUD_CONTROL_TOKEN: 'dsh_capt_leak',
      DSH_CAPTAIN_CLOUD_CONTROL_ORIGIN: 'http://127.0.0.1:44444',
      dsh_captain_cloud_control_token: 'dsh_capt_leak_lower',
      PATH: '/usr/bin',
    },
  });
  assert.equal(env.DSH_HOME, HOME);
  assert.equal(env.dsh_home, undefined);
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(env.ELECTRON_NO_ASAR, undefined);
  assert.equal(env.DSH_CAPTAIN_CLOUD_CONTROL_TOKEN, undefined);
  assert.equal(env.DSH_CAPTAIN_CLOUD_CONTROL_ORIGIN, undefined);
  assert.equal(env.dsh_captain_cloud_control_token, undefined);
  assert.equal(env.npm_config_update_notifier, 'false');
  assert.equal(env.DSHD_PLUGIN_MARKET_INDEX, DEFAULT_PLUGIN_MARKET_INDEX_URL);
  assert.equal(DEFAULT_PLUGIN_MARKET_INDEX_URL, 'https://awesome-dsh-plugin.com/index.json');
  assert.notEqual(env.DSHD_PLUGIN_MARKET_INDEX, DEFAULT_MARKETPLACE_CATALOG_URL);
});

test('childSpawnEnv 只向 DSH Discover 传 format-1 索引，独立保留两个镜像', () => {
  const fromDesktopOverride = childSpawnEnv({}, {
    baseEnv: {
      DSHD_MARKETPLACE_REGISTRY_URL: 'https://mirror.example.com/plugins.json',
      DSHD_PLUGIN_MARKET_INDEX: 'https://legacy.example.com/index.json',
    },
  });
  assert.equal(resolveMarketplaceCatalogUrl(fromDesktopOverride), 'https://mirror.example.com/plugins.json');
  assert.equal(fromDesktopOverride.DSHD_PLUGIN_MARKET_INDEX, 'https://legacy.example.com/index.json');
  assert.equal(childSpawnEnv({}, { baseEnv: { DSHD_MARKETPLACE_REGISTRY_URL: 'https://mirror.example.com/plugins.json' } }).DSHD_PLUGIN_MARKET_INDEX, DEFAULT_PLUGIN_MARKET_INDEX_URL);

  const fromWebOverride = childSpawnEnv({}, {
    baseEnv: {
      DSHD_PLUGIN_MARKET_INDEX: 'https://web-mirror.example.com/index.json',
    },
  });
  assert.equal(fromWebOverride.DSHD_PLUGIN_MARKET_INDEX, 'https://web-mirror.example.com/index.json');
  assert.equal(resolveMarketplaceCatalogUrl(fromWebOverride), DEFAULT_MARKETPLACE_CATALOG_URL);
});

test('scrubBuildChildEnv strips cloud tokens, API keys, secrets, and Electron vars while preserving build paths', () => {
  const baseEnv = {
    PATH: '/usr/bin',
    CARGO_HOME: '/home/user/.cargo',
    GOPATH: '/home/user/go',
    LANG: 'en_US.UTF-8',
    ELECTRON_RUN_AS_NODE: '1',
    ELECTRON_NO_ASAR: '1',
    CLOUD_ACCESS_TOKEN: 'jwt-secret',
    WISLE_CLOUD_REFRESH_TOKEN: 'ref-secret',
    DSH_CLOUD_ORIGIN: 'https://cloud.example',
    DEEPSEEK_API_KEY: 'sk-deepseek',
    OPENAI_API_KEY: 'sk-openai',
    ANTHROPIC_API_KEY: 'sk-anthropic',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    AWS_SESSION_TOKEN: 'aws-session',
    GITHUB_TOKEN: 'ghp_secret',
    NPM_TOKEN: 'npm_secret',
    DSH_DESKTOP_INSTALL_TOKEN: 'install-tok',
    DSH_CAPTAIN_CLOUD_CONTROL_TOKEN: 'dsh_capt_tok',
    DSH_CAPTAIN_CLOUD_CONTROL_ORIGIN: 'http://127.0.0.1:45555',
    DSHD_TASK_CONTROL_TOKEN: 'ctrl-tok',
    DSHD_PLATFORM_TOKEN: 'plat-tok',
    MY_PASSWORD: 'pw',
  };
  const scrubbed = scrubBuildChildEnv({ baseEnv });
  assert.equal(scrubbed.PATH, '/usr/bin');
  assert.equal(scrubbed.CARGO_HOME, '/home/user/.cargo');
  assert.equal(scrubbed.GOPATH, '/home/user/go');
  assert.equal(scrubbed.LANG, 'en_US.UTF-8');
  assert.equal(scrubbed.DSH_HOME, HOME);
  for (const secretKey of [
    'ELECTRON_RUN_AS_NODE',
    'ELECTRON_NO_ASAR',
    'CLOUD_ACCESS_TOKEN',
    'WISLE_CLOUD_REFRESH_TOKEN',
    'DSH_CLOUD_ORIGIN',
    'DEEPSEEK_API_KEY',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_SESSION_TOKEN',
    'GITHUB_TOKEN',
    'NPM_TOKEN',
    'DSH_DESKTOP_INSTALL_TOKEN',
    'DSH_CAPTAIN_CLOUD_CONTROL_TOKEN',
    'DSH_CAPTAIN_CLOUD_CONTROL_ORIGIN',
    'DSHD_TASK_CONTROL_TOKEN',
    'DSHD_PLATFORM_TOKEN',
    'MY_PASSWORD',
  ]) {
    assert.equal(scrubbed[secretKey], undefined, `expected ${secretKey} to be scrubbed`);
  }
  assert.equal(baseEnv.CLOUD_ACCESS_TOKEN, 'jwt-secret');
});

test('childSpawnEnv 按调用方给定顺序把 extras 前置到 PATH', () => {
  const env = childSpawnEnv({}, {
    baseEnv: { PATH: '/usr/bin' },
    extras: ['/first', '/second'],
  });
  assert.equal(env.PATH, ['/first', '/second', '/usr/bin'].join(path.delimiter));
});

test('childSpawnEnv 官方网关才写 DEEPSEEK_*，第三方网关不别名', () => {
  const official = childSpawnEnv(
    { apiKey: 'sk-official', baseUrl: 'https://api.deepseek.com' },
    { baseEnv: {} },
  );
  assert.equal(official.DEEPSEEK_API_KEY, 'sk-official');
  // dsh 0.1.6+ 官方端点归一到 Messages 协议根 https://api.deepseek.com/anthropic
  assert.equal(official.DEEPSEEK_BASE_URL, 'https://api.deepseek.com/anthropic');

  const thirdParty = childSpawnEnv(
    { apiKey: 'sk-gateway', baseUrl: 'https://gateway.example.com' },
    { baseEnv: {} },
  );
  assert.equal(thirdParty.DEEPSEEK_API_KEY, undefined);
  assert.equal(thirdParty.DEEPSEEK_BASE_URL, undefined);
});

test('childSpawnEnv 不改动 baseEnv 本体', () => {
  const baseEnv = { DSH_HOME: '/home/user/.dsh', PATH: '/usr/bin' };
  childSpawnEnv({}, { baseEnv, extras: ['/x'] });
  assert.deepEqual(baseEnv, { DSH_HOME: '/home/user/.dsh', PATH: '/usr/bin' });
});

test('childSpawnEnv 默认继承缓存的登录 shell 环境并保持桌面 DSH_HOME', () => {
  setCachedLoginShellEnvironment({
    PATH: ['/login/bin', '/usr/bin'].join(path.delimiter),
    HTTP_PROXY: 'http://corp-proxy:8080',
    DSH_HOME: '/home/user/.dsh',
    ELECTRON_RUN_AS_NODE: '1',
  });
  const env = childSpawnEnv({}, { extras: ['/extra/bin'] });
  assert.equal(env.HTTP_PROXY, 'http://corp-proxy:8080');
  assert.equal(env.PATH, ['/extra/bin', '/login/bin', '/usr/bin'].join(path.delimiter));
  assert.equal(env.DSH_HOME, HOME);
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
});

test('childSpawnEnv 注入版本化 NODE_COMPILE_CACHE 目录并支持 userDataDir/appVersion', () => {
  const env = childSpawnEnv({}, { baseEnv: {} });
  assert.equal(
    env.NODE_COMPILE_CACHE,
    path.join(path.dirname(HOME), 'cache', 'v8-compile-cache', pkg.version),
  );

  const customUserData = path.resolve(path.sep, 'custom', 'user-data');
  const explicit = childSpawnEnv({}, {
    baseEnv: {},
    userDataDir: customUserData,
    appVersion: '1.2.3-beta.1',
  });
  assert.equal(
    explicit.NODE_COMPILE_CACHE,
    path.join(customUserData, 'cache', 'v8-compile-cache', '1.2.3-beta.1'),
  );
});

test('childSpawnEnv 尊重 NODE_COMPILE_CACHE 显式覆盖与关闭开关', () => {
  const override = childSpawnEnv({}, {
    baseEnv: { node_compile_cache: '/tmp/custom-cache' },
  });
  assert.equal(override.NODE_COMPILE_CACHE, '/tmp/custom-cache');
  assert.equal(override.node_compile_cache, undefined);

  const resolvedOverride = resolveCompileCacheConfig({
    baseEnv: { NODE_COMPILE_CACHE: '/tmp/custom-cache' },
    dshHome: HOME,
  });
  assert.equal(resolvedOverride.overridden, true);
  assert.equal(resolvedOverride.managedRoot, null);

  for (const baseEnv of [
    { NODE_DISABLE_COMPILE_CACHE: '1' },
    { DSHD_DISABLE_COMPILE_CACHE: '1' },
    { NODE_COMPILE_CACHE: '' },
    { NODE_COMPILE_CACHE: '0' },
    { NODE_COMPILE_CACHE: 'off' },
    { NODE_COMPILE_CACHE: 'false' },
  ]) {
    const disabled = childSpawnEnv({}, { baseEnv });
    assert.equal(disabled.NODE_COMPILE_CACHE, undefined);
  }
});

test('pruneStaleCompileCaches 异步清理旧版本目录并保留当前版本', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-compile-cache-'));
  try {
    const managedRoot = path.join(root, 'cache', 'v8-compile-cache');
    fs.mkdirSync(path.join(managedRoot, '0.3.15'), { recursive: true });
    fs.writeFileSync(path.join(managedRoot, '0.3.15', 'old.bin'), 'stale');
    fs.mkdirSync(path.join(managedRoot, '0.3.16'), { recursive: true });
    fs.mkdirSync(path.join(managedRoot, '0.3.17'), { recursive: true });
    fs.writeFileSync(path.join(managedRoot, '0.3.17', 'cur.bin'), 'keep');

    const result = await pruneStaleCompileCaches(managedRoot, '0.3.17');
    assert.deepEqual(result.removed.sort(), ['0.3.15', '0.3.16']);
    assert.deepEqual(result.failed, []);
    assert.equal(fs.existsSync(path.join(managedRoot, '0.3.15')), false);
    assert.equal(fs.existsSync(path.join(managedRoot, '0.3.16')), false);
    assert.equal(fs.existsSync(path.join(managedRoot, '0.3.17', 'cur.bin')), true);

    // 不存在的目录静默返回，不抛错。
    const missing = await pruneStaleCompileCaches(path.join(root, 'missing'), '0.3.17');
    assert.deepEqual(missing, { removed: [], failed: [] });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('dsh-cli-runner 常驻服务主动 flushCompileCache，在强杀后仍保留非空编译缓存', async (t) => {
  const runnerSrc = fs.readFileSync(path.join(__dirname, '..', 'main', 'dsh-cli-runner.mjs'), 'utf8');
  assert.match(runnerSrc, /scheduleCompileCacheFlush|flushCompileCache/);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-flush-cache-'));
  const cacheDir = path.join(root, 'cache');
  const modFile = path.join(root, 'resident-mod.mjs');
  fs.writeFileSync(modFile, 'export const answer = 42;\n', 'utf8');
  let child = null;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null && child.pid) {
      await killProcessTree(child.pid).catch(() => { /* test cleanup best-effort after child already exited */ });
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  const env = { ...process.env };
  delete env.NODE_DISABLE_COMPILE_CACHE;
  delete env.DSHD_DISABLE_COMPILE_CACHE;
  env.NODE_COMPILE_CACHE = cacheDir;
  const script = `
    import * as nodeModule from 'node:module';
    await import(${JSON.stringify(pathToFileURL(modFile).href)});
    nodeModule.flushCompileCache?.();
    console.log('FLUSHED');
    setInterval(() => {}, 1000);
  `;
  child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  await new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error(`child did not flush: ${out} ${err}`)), 10000);
    const check = () => {
      if (out.includes('FLUSHED')) {
        clearTimeout(deadline);
        resolve();
      }
    };
    child.stdout.on('data', check);
    child.once('exit', (code) => {
      clearTimeout(deadline);
      reject(new Error(`child exited prematurely (${code}): ${err}`));
    });
  });

  const closed = new Promise((resolve) => child.once('close', resolve));
  await killProcessTree(child.pid);
  await closed;

  const entries = fs.existsSync(cacheDir)
    ? fs.readdirSync(cacheDir, { recursive: true, withFileTypes: true })
    : [];
  const files = entries.filter((entry) => entry.isFile());
  assert.ok(files.length > 0, 'expected non-empty NODE_COMPILE_CACHE files after flushCompileCache');
  const totalBytes = files.reduce(
    (sum, entry) => sum + fs.statSync(path.join(entry.parentPath || cacheDir, entry.name)).size,
    0,
  );
  assert.ok(totalBytes > 0, 'expected compile cache size > 0 bytes');
});
