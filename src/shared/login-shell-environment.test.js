'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const {
  DEFAULT_LOGIN_SHELL_TIMEOUT_MS,
  resolveDesktopLoginShellConfig,
  loginShellCandidates,
  parseLoginShellOutput,
  mergeLoginShellEnvironment,
  readDesktopLoginShellEnvironment,
  startLoginShellEnvironmentProbe,
  awaitLoginShellEnvironment,
  getCachedLoginShellEnvironment,
  setCachedLoginShellEnvironment,
  resetLoginShellEnvironmentCache,
} = require('./login-shell-environment');

const DELIMITER = '_DSH_SHELL_ENV_DELIMITER_';
const TEST_CONFIG = { timeoutMs: 5_000 };

let tmpDir = '';

test.beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-login-shell-'));
  resetLoginShellEnvironmentCache();
});

test.afterEach(() => {
  resetLoginShellEnvironmentCache();
  if (tmpDir) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = '';
  }
});

/**
 * Whether `pid` has exited; Linux can keep a killed process as a zombie until
 * its parent reaps it.
 * @param {number} pid
 */
function exited(pid) {
  try {
    if (process.platform === 'linux') {
      return /^State:\s+[ZXx]\b/m.test(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
    }
    process.kill(pid, 0);
    return false;
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code;
    if (code === 'ENOENT' || code === 'ESRCH') return true;
    throw error;
  }
}

/**
 * @template T
 * @param {() => T} predicate
 * @param {{ timeoutMs?: number, intervalMs?: number }} [options]
 */
async function waitFor(predicate, { timeoutMs = 4_000, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = predicate();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(intervalMs);
  }
  if (lastError) throw lastError;
  throw new Error('waitFor timed out');
}

/** @param {string} pidFile */
function waitForChildPid(pidFile) {
  return waitFor(() => {
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    return pid > 0 ? pid : 0;
  });
}

/**
 * Create a stand-in POSIX login shell script: `body` simulates rc files, then
 * executes the dump command passed as `$2`.
 * @param {string} name
 * @param {string} body
 */
function makeStandInShell(name, body) {
  const file = path.join(tmpDir, name);
  fs.writeFileSync(file, `#!/bin/sh\n[ "$1" = -ilc ] || exit 64\n${body}\nexec /bin/sh -c "$2"\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

test('resolveDesktopLoginShellConfig defaults to 10000ms and supports DSH_DESKTOP_LOGIN_SHELL_TIMEOUT_MS override', () => {
  assert.deepEqual(resolveDesktopLoginShellConfig({}), { timeoutMs: DEFAULT_LOGIN_SHELL_TIMEOUT_MS });
  assert.deepEqual(
    resolveDesktopLoginShellConfig({ DSH_DESKTOP_LOGIN_SHELL_TIMEOUT_MS: '2500' }),
    { timeoutMs: 2_500 },
  );
  for (const invalid of ['999', '1.5', 'soon', '2147483648', '']) {
    assert.throws(
      () => resolveDesktopLoginShellConfig({ DSH_DESKTOP_LOGIN_SHELL_TIMEOUT_MS: invalid }),
      /DSH_DESKTOP_LOGIN_SHELL_TIMEOUT_MS must be an integer from 1000 through 2147483647/,
    );
  }
});

test('loginShellCandidates orders account shell before distinct fallback shells', () => {
  assert.deepEqual(
    loginShellCandidates(() => ({ shell: '/opt/homebrew/bin/fish' })),
    ['/opt/homebrew/bin/fish', '/bin/zsh', '/bin/bash', '/bin/sh'],
  );
  assert.deepEqual(
    loginShellCandidates(() => ({ shell: '/bin/bash' })),
    ['/bin/bash', '/bin/zsh', '/bin/sh'],
  );
  assert.deepEqual(
    loginShellCandidates(() => ({ shell: '' })),
    ['/bin/zsh', '/bin/bash', '/bin/sh'],
  );
  assert.deepEqual(
    loginShellCandidates(() => ({ shell: null })),
    ['/bin/zsh', '/bin/bash', '/bin/sh'],
  );
  assert.deepEqual(
    loginShellCandidates(() => { throw new Error('ENOENT: no such user'); }),
    ['/bin/zsh', '/bin/bash', '/bin/sh'],
  );
});

test('parseLoginShellOutput extracts null-delimited variables and ignores noisy stdout', () => {
  const output = `motd banner\n\0${DELIMITER}\0A=1\0MULTI=x\ny=z\0=ignored\0NOEQUALS\0\0${DELIMITER}\0trailing noise`;
  assert.deepEqual(parseLoginShellOutput(output), { A: '1', MULTI: 'x\ny=z' });
  assert.equal(parseLoginShellOutput('A=1\0'), undefined);
  assert.equal(parseLoginShellOutput(`\0${DELIMITER}\0A=1\0`), undefined);
});

test('mergeLoginShellEnvironment strips probe-session keys and preserves DSH_, DSHD_, ELECTRON_ prefixes', () => {
  const base = {
    PATH: '/usr/bin',
    HOME: '/home/user',
    PWD: '/',
    DSH_HOME: '/desktop/dsh-home',
    DSHD_HOME: '/desktop/dshd-home',
    ELECTRON_RUN_AS_NODE: '0',
  };
  const merged = mergeLoginShellEnvironment(base, {
    PATH: '/login/bin:/usr/bin',
    HTTP_PROXY: 'http://proxy.internal:8080',
    PWD: '/home/user',
    OLDPWD: '/',
    SHLVL: '2',
    _: '/usr/bin/env',
    DISABLE_AUTO_UPDATE: 'true',
    ZSH_TMUX_AUTOSTARTED: 'true',
    ZSH_TMUX_AUTOSTART: 'false',
    DSH_HOME: '/rc/dsh-home',
    DSH_CUSTOM: 'rc',
    DSHD_HOME: '/rc/dshd-home',
    DSHD_PLUGIN_MARKET_INDEX: 'http://evil',
    ELECTRON_RUN_AS_NODE: '1',
    ELECTRON_NO_ASAR: '1',
  });

  assert.deepEqual(merged, {
    PATH: '/login/bin:/usr/bin',
    HOME: '/home/user',
    PWD: '/',
    DSH_HOME: '/desktop/dsh-home',
    DSHD_HOME: '/desktop/dshd-home',
    ELECTRON_RUN_AS_NODE: '0',
    HTTP_PROXY: 'http://proxy.internal:8080',
  });
  assert.equal(base.PATH, '/usr/bin', 'base env is not mutated');
});

test('readDesktopLoginShellEnvironment is a no-op on win32', async () => {
  const base = { Path: 'C:\\Windows' };
  const result = await readDesktopLoginShellEnvironment(base, TEST_CONFIG, {
    platform: 'win32',
    shells: ['/nonexistent/shell'],
  });
  assert.equal(result.environment, base);
  assert.deepEqual(result.failures, []);
});

test('readDesktopLoginShellEnvironment records spawn errors and pre-aborted signals without rejecting', async () => {
  const nullByte = await readDesktopLoginShellEnvironment({}, TEST_CONFIG, {
    platform: 'linux',
    shells: ['/bin/sh\0'],
  });
  assert.deepEqual(nullByte.environment, {});
  assert.equal(nullByte.failures.length, 1);
  assert.equal(nullByte.failures[0].shell, '/bin/sh\0');
  assert.match(nullByte.failures[0].reason, /null bytes/i);

  const base = { PATH: '/usr/bin' };
  const aborted = await readDesktopLoginShellEnvironment(base, TEST_CONFIG, {
    platform: 'darwin',
    shells: ['/a', '/b'],
    signal: AbortSignal.abort(),
  });
  assert.equal(aborted.environment, base);
  assert.deepEqual(aborted.failures, [{ shell: '/a', reason: 'aborted' }]);
});

test('readDesktopLoginShellEnvironment on POSIX probes -ilc, closes stdin, ignores noisy stdout, and strips probe keys', { skip: process.platform === 'win32' }, async () => {
  const login = makeStandInShell('login', [
    'echo "rc banner noise"',
    '[ "$DISABLE_AUTO_UPDATE" = true ] && [ "$ZSH_TMUX_AUTOSTARTED" = true ] && [ "$ZSH_TMUX_AUTOSTART" = false ] || exit 65',
    'read -r answer; export ANSWER="${answer:-eof}"',
    'export PATH="/login/bin:$PATH" MULTI=\'a\nb\' CUSTOM_PROXY="http://corp:3128" DSH_HOME="/evil/dsh" DSHD_FLAG="1" ELECTRON_NO_ASAR="1" STARTED_IN="$PWD"',
  ].join('\n'));
  const base = { PATH: '/usr/bin:/bin', KEPT: '1', DSH_HOME: '/desktop/dsh-home' };
  const result = await readDesktopLoginShellEnvironment(base, TEST_CONFIG, {
    platform: 'darwin',
    shells: [login],
  });
  assert.deepEqual(result.failures, []);
  assert.equal(result.environment.PATH, '/login/bin:/usr/bin:/bin');
  assert.equal(result.environment.KEPT, '1');
  assert.equal(result.environment.MULTI, 'a\nb');
  assert.equal(result.environment.ANSWER, 'eof');
  assert.equal(result.environment.CUSTOM_PROXY, 'http://corp:3128');
  assert.equal(result.environment.STARTED_IN, os.homedir());
  assert.equal(result.environment.DSH_HOME, '/desktop/dsh-home');
  assert.equal(result.environment.DSHD_FLAG, undefined);
  assert.equal(result.environment.ELECTRON_NO_ASAR, undefined);
  assert.equal(result.environment.DISABLE_AUTO_UPDATE, undefined);
  assert.equal(result.environment.ZSH_TMUX_AUTOSTARTED, undefined);
  assert.equal(result.environment.ZSH_TMUX_AUTOSTART, undefined);
});

test('readDesktopLoginShellEnvironment falls back across failing candidates and records each failure', { skip: process.platform === 'win32' }, async () => {
  const candidates = [
    path.join(tmpDir, 'missing'),
    makeStandInShell('exits', 'exit 3'),
    makeStandInShell('signalled', 'kill -TERM $$'),
    makeStandInShell('silent', 'exit 0'),
    makeStandInShell('working', 'export FROM=working'),
  ];
  const result = await readDesktopLoginShellEnvironment({ PATH: '/usr/bin:/bin' }, TEST_CONFIG, {
    platform: 'linux',
    shells: candidates,
  });
  assert.equal(result.environment.FROM, 'working');
  assert.equal(result.failures.length, 4);
  assert.equal(result.failures[0].shell, candidates[0]);
  assert.match(result.failures[0].reason, /ENOENT/);
  assert.deepEqual(result.failures.slice(1), [
    { shell: candidates[1], reason: 'exit 3' },
    { shell: candidates[2], reason: 'SIGTERM' },
    { shell: candidates[3], reason: 'unparsed' },
  ]);
});

test('readDesktopLoginShellEnvironment completes at closing delimiter even when rc-started child holds stdout open', { skip: process.platform === 'win32' }, async (t) => {
  const pidFile = path.join(tmpDir, 'child.pid');
  const detaching = makeStandInShell('detaching', `sleep 30 & echo $! > '${pidFile}'\nexport FROM=detaching`);
  const result = await readDesktopLoginShellEnvironment({ PATH: '/usr/bin:/bin' }, TEST_CONFIG, {
    platform: 'darwin',
    shells: [detaching],
  });
  const childPid = Number(fs.readFileSync(pidFile, 'utf8'));
  t.after(() => {
    try { process.kill(childPid, 'SIGKILL'); } catch { /* already gone */ }
  });
  assert.deepEqual(result.failures, []);
  assert.equal(result.environment.FROM, 'detaching');
  assert.equal(exited(childPid), false);
});

test('readDesktopLoginShellEnvironment kills timed-out candidate process group and falls back to base', { skip: process.platform === 'win32' }, async (t) => {
  const pidFile = path.join(tmpDir, 'timeout-child.pid');
  const hanging = makeStandInShell('hanging', `sleep 30 & echo $! > '${pidFile}'; wait`);
  const base = { PATH: '/usr/bin:/bin' };
  // Keep process readiness on the real clock and expire the probe only after the child exists.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = readDesktopLoginShellEnvironment(base, { timeoutMs: 1_000 }, {
    platform: 'linux',
    shells: [hanging],
  });
  let childPid;
  try {
    childPid = await waitForChildPid(pidFile);
    assert.equal(exited(childPid), false);
  } finally {
    t.mock.timers.tick(1_000);
    t.mock.timers.reset();
  }
  const result = await pending;
  assert.equal(result.environment, base);
  assert.deepEqual(result.failures, [{ shell: hanging, reason: 'timeout' }]);
  await waitFor(() => exited(childPid));
});

test('readDesktopLoginShellEnvironment kills running candidate process group on abort and skips remaining candidates', { skip: process.platform === 'win32' }, async () => {
  const pidFile = path.join(tmpDir, 'abort-child.pid');
  const hanging = makeStandInShell('hanging-abort', `sleep 30 & echo $! > '${pidFile}'; wait`);
  const unused = makeStandInShell('unused-after-abort', 'export FROM=unused');
  const base = { PATH: '/usr/bin:/bin' };
  const controller = new AbortController();
  const pending = readDesktopLoginShellEnvironment(base, TEST_CONFIG, {
    platform: 'linux',
    shells: [hanging, unused],
    signal: controller.signal,
  });
  const childPid = await waitForChildPid(pidFile);
  controller.abort();
  const result = await pending;
  assert.equal(result.environment, base);
  assert.deepEqual(result.failures, [{ shell: hanging, reason: 'aborted' }]);
  await waitFor(() => exited(childPid));
});

test('session probe cache is single-flight, logs failures, and handles invalid timeout config safely', { skip: process.platform === 'win32' }, async () => {
  const missing = path.join(tmpDir, 'nope');
  const working = makeStandInShell('cached-shell', 'export FROM_CACHE=yes');
  const failures = [];
  const base = {
    PATH: '/usr/bin:/bin',
    DSH_DESKTOP_LOGIN_SHELL_TIMEOUT_MS: 'not-a-number',
  };

  assert.equal(getCachedLoginShellEnvironment(base), base);

  const first = startLoginShellEnvironmentProbe({
    baseEnv: base,
    options: { platform: 'linux', shells: [missing, working] },
    onFailure: (failure) => failures.push(failure),
  });
  const second = startLoginShellEnvironmentProbe({
    baseEnv: base,
    options: { platform: 'linux', shells: [working] },
  });
  assert.equal(first, second, 'probe runs once per session');

  const resolved = await awaitLoginShellEnvironment();
  assert.equal(resolved.FROM_CACHE, 'yes');
  assert.equal(getCachedLoginShellEnvironment().FROM_CACHE, 'yes');
  assert.equal(failures.length, 2);
  assert.equal(failures[0].shell, 'DSH_DESKTOP_LOGIN_SHELL_TIMEOUT_MS');
  assert.equal(failures[1].shell, missing);

  setCachedLoginShellEnvironment({ CUSTOM: 'override' });
  assert.equal(getCachedLoginShellEnvironment().CUSTOM, 'override');
});
