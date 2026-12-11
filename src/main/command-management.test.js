'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { promisify } = require('node:util');
const { resolveDesktopLocale } = require('./desktop-locale');
const {
  DesktopCommandManager,
  presentCommandManagement,
  probeShellCommand,
  sanitizeWorkerEnv,
} = require('./command-management');

const execFileAsync = promisify(execFile);

async function makeWorkerFixture(t, options = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wisle-command-mgmt-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const resources = path.join(root, 'resources');
  const cliDir = path.join(resources, 'runtime', 'cli');
  await fsp.mkdir(cliDir, { recursive: true });

  const platform = options.platform || process.platform;
  const dest = platform === 'win32'
    ? path.join(root, 'dsh.cmd')
    : path.join(root, 'dsh');
  const activeCommand = options.managed && !options.shadowed
    ? dest
    : path.join(root, 'other-dsh');

  const state = {
    fingerprint: 'a'.repeat(64),
    managed: options.managed ?? false,
    available: options.available ?? true,
    kind: options.managed ? 'symlink' : (options.occupied === false ? 'missing' : 'file'),
    destination: dest,
    directory: root,
    launcher: path.join(root, 'desktop-dsh'),
    ...(options.activeCommand === null ? {} : { activeCommand: options.activeCommand ?? activeCommand }),
    ...(options.backup ? { backup: options.backup } : {}),
    ...(options.preservedBackup ? { preservedBackup: options.preservedBackup } : {}),
  };

  await fsp.writeFile(
    path.join(cliDir, 'state.json'),
    JSON.stringify({ state, failure: options.failure, elevate: options.elevate }),
  );
  await fsp.writeFile(
    path.join(cliDir, 'command-manager.js'),
    [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const { state, failure, elevate } = JSON.parse(fs.readFileSync(path.join(__dirname, 'state.json'), 'utf8'));",
      'const operation = process.argv[2];',
      "const callsFile = path.join(__dirname, 'calls.jsonl');",
      "const attempted = fs.existsSync(callsFile) && fs.readFileSync(callsFile, 'utf8').includes('install');",
      "fs.appendFileSync(callsFile, JSON.stringify({ operation, expected: process.argv[3], envKeys: Object.keys(process.env) }) + '\\n');",
      "if (operation === 'install' && elevate && !attempted) {",
      "  process.stdout.write(JSON.stringify({ ok: false, code: 'EACCES', message: 'authorization required' }) + '\\n');",
      "} else if (operation === 'install' && failure) {",
      "  process.stdout.write(JSON.stringify({ ok: false, code: failure, message: 'worker declined' }) + '\\n');",
      '} else {',
      "  process.stdout.write(JSON.stringify({ ok: true, state }) + '\\n');",
      '}',
      '',
    ].join('\n'),
  );

  const shownDialogs = [];
  const responses = [...(options.responses || [])];
  const show = options.show || (async (dialogOptions) => {
    shownDialogs.push(dialogOptions);
    const next = responses.length > 0 ? responses.shift() : { response: 0 };
    return typeof next === 'number' ? { response: next } : next;
  });

  const elevations = [];
  const shellOutput = options.shellOutput;
  const execImpl = options.execFile || (async (file, args, execOptions) => {
    if (file === '/usr/bin/osascript') {
      elevations.push({ args });
      if (options.cancelAuthorization) {
        const err = new Error('User canceled');
        err.stderr = 'execution error: User canceled. (-128)\n';
        throw err;
      }
      // Run the worker directly without admin elevation to test transport.
      const [, , nodeBin, entryScript, op, expected] = args;
      return execFileAsync(nodeBin, [entryScript, op, expected], { maxBuffer: 65536 });
    }
    if (shellOutput !== undefined && args?.[0] === '-ilc') {
      if (shellOutput instanceof Error) throw shellOutput;
      return { stdout: shellOutput };
    }
    return execFileAsync(file, args, execOptions);
  });

  const manager = new DesktopCommandManager({
    resources,
    platform,
    isPackaged: options.isPackaged ?? true,
    isInstalledLocation: options.isInstalledLocation || (() => true),
    isInstalling: options.isInstalling || (() => false),
    isQuitting: options.isQuitting || (() => false),
    messages: () => resolveDesktopLocale(options.locale || 'en').messages,
    show,
    resolveNode: () => process.execPath,
    execFile: execImpl,
    userInfo: () => ({ shell: options.shell === undefined ? '/bin/zsh' : options.shell }),
  });

  const readCalls = async () => {
    const raw = await fsp.readFile(path.join(cliDir, 'calls.jsonl'), 'utf8');
    return raw.trim().split('\n').map((line) => JSON.parse(line));
  };

  return { root, resources, manager, shownDialogs, elevations, readCalls };
}

test('presentCommandManagement renders install, repair/remove, shadowed warning, and unknown shell in en and zh', () => {
  for (const locale of ['en', 'zh']) {
    const { messages } = resolveDesktopLocale(locale);
    const destination = '/usr/local/bin/dsh';

    const missing = presentCommandManagement({ managed: false, available: false, destination }, messages, 'darwin');
    assert.deepEqual(missing.buttons, [messages.cliCommandInstall, messages.cancel]);
    assert.equal(missing.cancelId, 1);
    assert.equal(missing.message, messages.cliCommandNotInstalled);

    const installed = presentCommandManagement(
      { managed: true, available: true, destination, activeCommand: destination },
      messages,
      'darwin',
    );
    assert.deepEqual(installed.buttons, [messages.cliCommandClose, messages.cliCommandRepair, messages.cliCommandRemove]);
    assert.equal(installed.cancelId, 0);
    assert.equal(installed.type, 'info');

    const broken = presentCommandManagement({ managed: true, available: false, destination }, messages, 'darwin');
    assert.equal(broken.message, messages.cliCommandBroken);

    const shadowed = presentCommandManagement(
      { managed: true, available: true, destination, activeCommand: '/opt/homebrew/bin/dsh' },
      messages,
      'darwin',
    );
    assert.equal(shadowed.type, 'warning');
    assert.ok(shadowed.detail.includes('/opt/homebrew/bin/dsh'));
    assert.ok(shadowed.detail.includes(messages.cliCommandShadowed));

    const unknown = presentCommandManagement(
      { managed: false, available: false, destination, selectionUnknown: true },
      messages,
      'darwin',
    );
    assert.ok(unknown.detail.includes(messages.cliCommandSelectionUnknown));
  }
});

test('blocks unpackaged builds, non-Applications macOS installs, and active updates', async (t) => {
  const { messages } = resolveDesktopLocale('en');

  const unpackaged = await makeWorkerFixture(t, { isPackaged: false });
  await unpackaged.manager.show();
  assert.equal(unpackaged.shownDialogs.length, 1);
  assert.equal(unpackaged.shownDialogs[0].message, messages.cliCommandInstallApp);

  const notInApps = await makeWorkerFixture(t, { isInstalledLocation: () => false });
  await notInApps.manager.show();
  assert.equal(notInApps.shownDialogs[0].message, messages.cliCommandInstallApp);

  const updating = await makeWorkerFixture(t, { isInstalling: () => true });
  await updating.manager.show();
  assert.equal(updating.shownDialogs[0].message, messages.cliCommandUpdating);
});

test('requires switch confirmation before replacing an occupied/shadowed command', async (t) => {
  const { messages } = resolveDesktopLocale('en');
  const f = await makeWorkerFixture(t, {
    platform: 'darwin',
    shellOutput: '\0DSH_COMMAND\0/opt/homebrew/bin/dsh\0',
    responses: [0, 1], // Install -> Cancel switch
  });
  await f.manager.show();
  assert.equal(f.shownDialogs.length, 2);
  assert.equal(f.shownDialogs[1].message, messages.cliCommandSwitch);
  assert.equal(f.shownDialogs[1].defaultId, 1);
  assert.equal(f.shownDialogs[1].cancelId, 1);
  assert.ok(f.shownDialogs[1].detail.includes('/opt/homebrew/bin/dsh'));
  const calls = await f.readCalls();
  assert.deepEqual(calls.map((c) => c.operation), ['inspect']);
});

test('reports ESTALE and EOWNERSHIP worker refusals with localized copy and technicalDetails', async (t) => {
  const { messages } = resolveDesktopLocale('en');

  const stale = await makeWorkerFixture(t, {
    platform: 'darwin',
    occupied: false,
    activeCommand: null,
    shellOutput: '\0DSH_COMMAND\0\0',
    failure: 'ESTALE',
    responses: [0, 0],
  });
  await stale.manager.show();
  assert.equal(stale.shownDialogs.at(-1).message, messages.cliCommandChanged);
  assert.equal(stale.shownDialogs.at(-1).technicalDetails, 'worker declined');

  const ownership = await makeWorkerFixture(t, {
    platform: 'darwin',
    occupied: false,
    activeCommand: null,
    shellOutput: '\0DSH_COMMAND\0\0',
    failure: 'EOWNERSHIP',
    responses: [0, 0],
  });
  await ownership.manager.show();
  assert.equal(ownership.shownDialogs.at(-1).message, messages.cliCommandOwnershipError);
  assert.equal(ownership.shownDialogs.at(-1).technicalDetails, 'worker declined');
});

test('elevates on macOS EACCES via osascript and handles -128 cancel silently', async (t) => {
  const elevated = await makeWorkerFixture(t, {
    platform: 'darwin',
    occupied: false,
    activeCommand: null,
    shellOutput: '\0DSH_COMMAND\0\0',
    elevate: true,
    responses: [0, 0],
  });
  await elevated.manager.show();
  assert.equal(elevated.elevations.length, 1);
  const calls = await elevated.readCalls();
  assert.deepEqual(calls.map((c) => c.operation), ['inspect', 'install', 'install', 'inspect']);

  const cancelled = await makeWorkerFixture(t, {
    platform: 'darwin',
    occupied: false,
    activeCommand: null,
    shellOutput: '\0DSH_COMMAND\0\0',
    elevate: true,
    cancelAuthorization: true,
    responses: [0],
  });
  await cancelled.manager.show();
  assert.equal(cancelled.elevations.length, 1);
  // Only the initial status dialog is shown; no error dialog after user cancels osascript.
  assert.equal(cancelled.shownDialogs.length, 1);
});

test('strips secrets, NODE_OPTIONS, and NODE_PATH from worker child process env', async (t) => {
  const sanitized = sanitizeWorkerEnv({
    PATH: '/usr/bin',
    HOME: '/home/user',
    API_KEY: 'secret-1',
    MY_SECRET: 'secret-2',
    GITHUB_TOKEN: 'secret-3',
    DB_PASSWORD: 'secret-4',
    NODE_OPTIONS: '--require=/evil.js',
    NODE_PATH: '/evil',
  });
  assert.equal(sanitized.PATH, '/usr/bin');
  assert.equal(sanitized.HOME, '/home/user');
  for (const forbidden of ['API_KEY', 'MY_SECRET', 'GITHUB_TOKEN', 'DB_PASSWORD', 'NODE_OPTIONS', 'NODE_PATH']) {
    assert.equal(forbidden in sanitized, false, `${forbidden} must be stripped`);
  }

  const prevToken = process.env.WISLE_TEST_SECRET_TOKEN;
  const prevNodeOpts = process.env.NODE_OPTIONS;
  process.env.WISLE_TEST_SECRET_TOKEN = 'top-secret';
  process.env.NODE_OPTIONS = '--max-old-space-size=4096';
  t.after(() => {
    if (prevToken === undefined) delete process.env.WISLE_TEST_SECRET_TOKEN;
    else process.env.WISLE_TEST_SECRET_TOKEN = prevToken;
    if (prevNodeOpts === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = prevNodeOpts;
  });

  const f = await makeWorkerFixture(t, {
    platform: 'darwin',
    shellOutput: '\0DSH_COMMAND\0\0',
    responses: [1], // Cancel
  });
  await f.manager.show();
  const calls = await f.readCalls();
  assert.equal(calls[0].envKeys.includes('WISLE_TEST_SECRET_TOKEN'), false);
  assert.equal(calls[0].envKeys.includes('NODE_OPTIONS'), false);
});

test('coalesces repeated show() calls and idle() waits until active operation settles', async (t) => {
  let resolveDialog;
  let notifyShown;
  const dialogShown = new Promise((resolve) => { notifyShown = resolve; });
  const f = await makeWorkerFixture(t, {
    platform: 'darwin',
    shellOutput: '\0DSH_COMMAND\0\0',
    show: () => {
      notifyShown();
      return new Promise((resolve) => { resolveDialog = resolve; });
    },
  });

  const first = f.manager.show();
  assert.equal(f.manager.show(), first);
  await dialogShown;

  let isIdle = false;
  const waiting = f.manager.idle().then(() => { isIdle = true; });
  await Promise.resolve();
  assert.equal(isIdle, false);

  resolveDialog({ response: 1 });
  await Promise.all([first, waiting]);
  assert.equal(isIdle, true);
});

test('probeShellCommand parses login shell output and marks unknown on malformed or missing shell', async () => {
  const found = await probeShellCommand({
    userInfo: () => ({ shell: '/bin/zsh' }),
    execFile: async () => ({ stdout: 'motd banner\0DSH_COMMAND\0/usr/local/bin/dsh\n\0trailing' }),
  });
  assert.deepEqual(found, { activeCommand: '/usr/local/bin/dsh' });

  const missing = await probeShellCommand({
    userInfo: () => ({ shell: '/bin/zsh' }),
    execFile: async () => ({ stdout: '\0DSH_COMMAND\0\0' }),
  });
  assert.deepEqual(missing, {});

  const noShell = await probeShellCommand({
    userInfo: () => ({ shell: null }),
  });
  assert.deepEqual(noShell, { selectionUnknown: true });
});

test('stable unversioned dsh shim resolves extractedHarnessRoot and invokes bundled node', { skip: process.platform === 'win32' }, async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wisle-cli-shim-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  const resources = path.join(root, 'resources');
  const cliDir = path.join(resources, 'runtime', 'cli');
  const cliBin = path.join(cliDir, 'bin');
  const userData = path.join(root, 'userData');
  const harnessBinDir = path.join(userData, 'runtime', '0.3.17', 'apps', 'cli', 'lib');
  await fsp.mkdir(cliBin, { recursive: true });
  await fsp.mkdir(harnessBinDir, { recursive: true });

  await fsp.symlink(process.execPath, path.join(resources, 'node'));
  await fsp.copyFile(path.join(__dirname, 'cli', 'dsh'), path.join(cliBin, 'dsh'));
  await fsp.chmod(path.join(cliBin, 'dsh'), 0o755);
  await fsp.copyFile(path.join(__dirname, 'cli', 'dsh-cli-shim.mjs'), path.join(cliDir, 'dsh-cli-shim.mjs'));
  await fsp.writeFile(path.join(cliDir, 'version.json'), JSON.stringify({ version: '0.3.17' }));
  await fsp.writeFile(
    path.join(harnessBinDir, 'bin.js'),
    'export async function runCli() { console.log("dsh-version:" + process.argv.slice(2).join(" ")); }\n',
  );

  // Invoke through a symlink just like /usr/local/bin/dsh -> resources/runtime/cli/bin/dsh
  const symlinkPath = path.join(root, 'usr-local-bin-dsh');
  await fsp.symlink(path.join(cliBin, 'dsh'), symlinkPath);

  const { stdout } = await execFileAsync(symlinkPath, ['--version'], {
    env: { ...process.env, DSH_USER_DATA: userData },
  });
  assert.equal(stdout.trim(), 'dsh-version:--version');
});

test('dsh shim prefers ../MacOS/Wisle in Electron node mode with --expose-internals and dual-anchor resolution', { skip: process.platform === 'win32' }, async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wisle-cli-electron-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  const contents = path.join(root, 'Wisle.app', 'Contents');
  const macosDir = path.join(contents, 'MacOS');
  const resources = path.join(contents, 'Resources');
  const cliDir = path.join(resources, 'runtime', 'cli');
  const cliBin = path.join(cliDir, 'bin');
  const userData = path.join(root, 'userData');
  const flattenedBinDir = path.join(userData, 'runtime', '0.3.17', 'node_modules', '@deepseek-ai', 'dsh', 'lib');
  const legacyBinDir = path.join(userData, 'runtime', '0.3.17', 'apps', 'cli', 'lib');
  await fsp.mkdir(macosDir, { recursive: true });
  await fsp.mkdir(cliBin, { recursive: true });
  await fsp.mkdir(flattenedBinDir, { recursive: true });
  await fsp.mkdir(legacyBinDir, { recursive: true });

  const captureFile = path.join(root, 'electron-capture.json');
  const fakeElectron = path.join(macosDir, 'Wisle');
  await fsp.writeFile(
    fakeElectron,
    [
      '#!/bin/sh',
      'set -e',
      `"${process.execPath}" -e 'const fs = require("node:fs"); fs.writeFileSync(process.argv[1], JSON.stringify({ runAsNode: process.env.ELECTRON_RUN_AS_NODE, desktopNode: process.env.DSH_DESKTOP_NODE_EXECUTABLE, firstArg: process.argv[2] }));' "${captureFile}" "$1"`,
      'if [ "$1" = "--expose-internals" ]; then shift; fi',
      `exec "${process.execPath}" "$@"`,
      '',
    ].join('\n'),
  );
  await fsp.chmod(fakeElectron, 0o755);

  await fsp.copyFile(path.join(__dirname, 'cli', 'dsh'), path.join(cliBin, 'dsh'));
  await fsp.chmod(path.join(cliBin, 'dsh'), 0o755);
  await fsp.copyFile(path.join(__dirname, 'cli', 'dsh-cli-shim.mjs'), path.join(cliDir, 'dsh-cli-shim.mjs'));
  await fsp.copyFile(path.join(__dirname, '..', 'shared', 'dsh-install-anchor.js'), path.join(cliDir, 'dsh-install-anchor.js'));
  await fsp.writeFile(path.join(cliDir, 'version.json'), JSON.stringify({ version: '0.3.17' }));
  await fsp.writeFile(
    path.join(flattenedBinDir, 'bin.js'),
    'export async function runCli() { console.log("flattened:" + process.argv.slice(2).join(" ")); }\n',
  );
  await fsp.writeFile(
    path.join(legacyBinDir, 'bin.js'),
    'export async function runCli() { console.log("legacy:" + process.argv.slice(2).join(" ")); }\n',
  );

  // Invoke through a symlink like /usr/local/bin/dsh -> Wisle.app/Contents/Resources/runtime/cli/bin/dsh
  const symlinkPath = path.join(root, 'usr-local-bin-dsh');
  await fsp.symlink(path.join(cliBin, 'dsh'), symlinkPath);

  const { stdout } = await execFileAsync(symlinkPath, ['status', '--json'], {
    env: { ...process.env, DSH_USER_DATA: userData },
  });
  assert.equal(stdout.trim(), 'flattened:status --json');

  const captured = JSON.parse(await fsp.readFile(captureFile, 'utf8'));
  assert.equal(captured.runAsNode, '1');
  assert.equal(captured.desktopNode, await fsp.realpath(fakeElectron));
  assert.equal(captured.firstArg, '--expose-internals');
});

test('dsh shim exits with status 1 when neither Electron nor bundled Node exists', { skip: process.platform === 'win32' }, async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wisle-cli-missing-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  const cliBin = path.join(root, 'resources', 'runtime', 'cli', 'bin');
  await fsp.mkdir(cliBin, { recursive: true });
  await fsp.copyFile(path.join(__dirname, 'cli', 'dsh'), path.join(cliBin, 'dsh'));
  await fsp.chmod(path.join(cliBin, 'dsh'), 0o755);

  await assert.rejects(
    execFileAsync(path.join(cliBin, 'dsh'), ['--version']),
    (error) => error.code === 1 && /bundled Node binary was not found/.test(error.stderr),
  );
});

test('dsh.cmd prefers ..\\Wisle.exe in Electron node mode and falls back to bundled Node', async (t) => {
  const cmdSource = await fsp.readFile(path.join(__dirname, 'cli', 'dsh.cmd'), 'utf8');
  assert.match(cmdSource, /for %%I in \("%RESOURCES%\\\.\.\\Wisle\.exe"\) do set "ELECTRON_BIN=%%~fI"/);
  assert.match(cmdSource, /if exist "%ELECTRON_BIN%" goto :run_electron/);
  assert.match(cmdSource, /set "ELECTRON_RUN_AS_NODE=1"/);
  assert.match(cmdSource, /set "DSH_DESKTOP_NODE_EXECUTABLE=%ELECTRON_BIN%"/);
  assert.match(cmdSource, /"%ELECTRON_BIN%" --expose-internals "%RESOURCES%\\runtime\\cli\\dsh-cli-shim\.mjs" "%RESOURCES%" %\*/);
  assert.match(cmdSource, /"%NODE_BIN%" "%RESOURCES%\\runtime\\cli\\dsh-cli-shim\.mjs" "%RESOURCES%" %\*/);

  if (process.platform !== 'win32') return;

  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wisle-cli-cmd-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  const resources = path.join(root, 'resources');
  const cliDir = path.join(resources, 'runtime', 'cli');
  const cliBin = path.join(cliDir, 'bin');
  const userData = path.join(root, 'userData');
  const flattenedBinDir = path.join(userData, 'runtime', '0.3.17', 'node_modules', '@deepseek-ai', 'dsh', 'lib');
  await fsp.mkdir(cliBin, { recursive: true });
  await fsp.mkdir(flattenedBinDir, { recursive: true });

  await fsp.copyFile(process.execPath, path.join(root, 'Wisle.exe'));
  await fsp.copyFile(path.join(__dirname, 'cli', 'dsh.cmd'), path.join(cliBin, 'dsh.cmd'));
  await fsp.copyFile(path.join(__dirname, 'cli', 'dsh-cli-shim.mjs'), path.join(cliDir, 'dsh-cli-shim.mjs'));
  await fsp.copyFile(path.join(__dirname, '..', 'shared', 'dsh-install-anchor.js'), path.join(cliDir, 'dsh-install-anchor.js'));
  await fsp.writeFile(path.join(cliDir, 'version.json'), JSON.stringify({ version: '0.3.17' }));
  await fsp.writeFile(
    path.join(flattenedBinDir, 'bin.js'),
    'export async function runCli() { console.log(JSON.stringify({ runAsNode: process.env.ELECTRON_RUN_AS_NODE, desktopNode: process.env.DSH_DESKTOP_NODE_EXECUTABLE, args: process.argv.slice(2) })); }\n',
  );

  const { stdout } = await execFileAsync('cmd.exe', ['/d', '/s', '/c', path.join(cliBin, 'dsh.cmd'), '--version'], {
    env: { ...process.env, DSH_USER_DATA: userData },
  });
  const parsed = JSON.parse(stdout.trim());
  assert.equal(parsed.runAsNode, '1');
  assert.equal(parsed.desktopNode, path.join(root, 'Wisle.exe'));
  assert.deepEqual(parsed.args, ['--version']);
});

test('stageCliCommandRuntime copies dsh-install-anchor.js alongside dsh-cli-shim.mjs', async (t) => {
  const { stageCliCommandRuntime } = require('../../scripts/after-pack-cli');
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wisle-after-pack-cli-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  const resources = path.join(root, 'resources');
  stageCliCommandRuntime({
    projectDir: path.resolve(__dirname, '../..'),
    resources,
    platform: 'win32',
    arch: 'x64',
  });

  const stagedAnchor = path.join(resources, 'runtime', 'cli', 'dsh-install-anchor.js');
  const sourceAnchor = path.resolve(__dirname, '..', 'shared', 'dsh-install-anchor.js');
  assert.equal(await fsp.readFile(stagedAnchor, 'utf8'), await fsp.readFile(sourceAnchor, 'utf8'));
});

test('dsh-cli-shim resolves dual-anchor entries and passes --expose-internals in Electron mode', async (t) => {
  const { pathToFileURL } = require('node:url');
  const { resolveCliRuntime, buildCliRunOptions } = await import(
    pathToFileURL(path.join(__dirname, 'cli', 'dsh-cli-shim.mjs')).href
  );

  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wisle-cli-dual-anchor-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  const resources = path.join(root, 'resources');
  const cliDir = path.join(resources, 'runtime', 'cli');
  const pnpmEntry = path.join(resources, 'pnpm', 'bin', 'pnpm.mjs');
  const userData = path.join(root, 'userData');
  const runtimeRoot = path.join(userData, 'runtime', '0.3.17');
  const legacyEntry = path.join(runtimeRoot, 'apps', 'cli', 'lib', 'bin.js');
  const flattenedEntry = path.join(runtimeRoot, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');

  await fsp.mkdir(cliDir, { recursive: true });
  await fsp.mkdir(path.dirname(pnpmEntry), { recursive: true });
  await fsp.mkdir(path.dirname(legacyEntry), { recursive: true });
  await fsp.writeFile(path.join(cliDir, 'version.json'), JSON.stringify({ version: '0.3.17' }));
  await fsp.writeFile(pnpmEntry, '// pnpm stub\n');
  await fsp.writeFile(legacyEntry, 'export async function runCli(opts) { console.log(JSON.stringify(opts)); }\n');

  // Legacy apps/cli/lib/bin.js fallback when flattened layout is absent
  const legacyResolved = resolveCliRuntime({ resources, env: { DSH_USER_DATA: userData } });
  assert.equal(legacyResolved.cli, legacyEntry);
  assert.equal(legacyResolved.pnpm, pnpmEntry);

  // Flattened node_modules/@deepseek-ai/dsh/lib/bin.js takes priority over legacy
  await fsp.mkdir(path.dirname(flattenedEntry), { recursive: true });
  await fsp.writeFile(flattenedEntry, 'export async function runCli(opts) { console.log(JSON.stringify(opts)); }\n');
  const flattenedResolved = resolveCliRuntime({ resources, env: { DSH_USER_DATA: userData } });
  assert.equal(flattenedResolved.cli, flattenedEntry);

  // Pure helper contract for Electron vs plain Node
  const electronOpts = buildCliRunOptions(pnpmEntry, {
    execPath: '/Applications/Wisle.app/Contents/MacOS/Wisle',
    versions: { electron: '44.11.5' },
  });
  assert.deepEqual(electronOpts, {
    packageManager: {
      command: '/Applications/Wisle.app/Contents/MacOS/Wisle',
      args: ['--expose-internals', pnpmEntry],
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        DSH_DESKTOP_NODE_EXECUTABLE: '/Applications/Wisle.app/Contents/MacOS/Wisle',
      },
    },
  });

  const nodeOpts = buildCliRunOptions(pnpmEntry, {
    execPath: '/usr/local/bin/node',
    versions: {},
  });
  assert.deepEqual(nodeOpts, {
    packageManager: {
      command: '/usr/local/bin/node',
      args: [pnpmEntry],
      env: {},
    },
  });
  assert.equal(buildCliRunOptions(null), undefined);

  // End-to-end execution of dsh-cli-shim.mjs with process.versions.electron defined
  const preload = path.join(root, 'electron-version-preload.mjs');
  await fsp.writeFile(
    preload,
    'Object.defineProperty(process.versions, "electron", { value: "44.11.5", configurable: true });\n',
  );
  const { stdout: electronStdout } = await execFileAsync(
    process.execPath,
    ['--import', pathToFileURL(preload).href, path.join(__dirname, 'cli', 'dsh-cli-shim.mjs'), resources, 'plugin', 'list'],
    { env: { ...process.env, DSH_USER_DATA: userData } },
  );
  assert.deepEqual(JSON.parse(electronStdout.trim()), {
    packageManager: {
      command: process.execPath,
      args: ['--expose-internals', pnpmEntry],
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        DSH_DESKTOP_NODE_EXECUTABLE: process.execPath,
      },
    },
  });
});
