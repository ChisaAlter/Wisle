'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {
  DESKTOP_TARGET,
  desktopExeCandidates,
  findRegisteredWindowsInstall,
  getInstalledAppInfo,
  nsisUninstallRegistryId,
  probeDesktopProcess,
  probeDesktopProcessAsync,
  updateRegistryDisplayVersion,
} = require('./install-detect');
const { execFileSync } = require('node:child_process');

test('native Windows registration preserves Chinese and emoji paths with redirected output', { skip: process.platform !== 'win32' }, () => {
  const appId = `codex-whale-install-encoding-${process.pid}`;
  const key = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${appId}`;
  const installPath = 'C:\\软件 🐳 é\\Encoding QA';
  const fields = {
    DisplayName: 'Encoding QA',
    DisplayVersion: '1.2.3',
    InstallLocation: installPath,
    UninstallString: `"${installPath}\\Uninstall Encoding QA.exe" /currentuser`,
  };
  try {
    for (const [name, value] of Object.entries(fields)) {
      execFileSync('reg', ['add', key, '/v', name, '/t', 'REG_SZ', '/d', value, '/f'], { windowsHide: true, stdio: 'pipe' });
    }
    const result = findRegisteredWindowsInstall({ target: { appId, productName: 'Encoding QA' } });
    assert.equal(result.installPath, installPath);
    assert.equal(result.uninstallCommand, fields.UninstallString);
    assert.equal(result.displayVersion, '1.2.3');
  } finally {
    assert.equal(key, `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\codex-whale-install-encoding-${process.pid}`);
    execFileSync('reg', ['delete', key, '/f'], { windowsHide: true, stdio: 'pipe' });
  }
});

test('current desktop target still accepts the previous installed executables', () => {
  const candidates = desktopExeCandidates('C:\\Apps\\Wisle');
  assert.deepEqual(candidates, [
    path.join('C:\\Apps\\Wisle', 'Wisle.exe'),
    path.join('C:\\Apps\\Wisle', 'app', 'Wisle.exe'),
    path.join('C:\\Apps\\Wisle', 'WhaleIsle.exe'),
    path.join('C:\\Apps\\Wisle', 'app', 'WhaleIsle.exe'),
    path.join('C:\\Apps\\Wisle', 'Whale Isle.exe'),
    path.join('C:\\Apps\\Wisle', 'app', 'Whale Isle.exe'),
    path.join('C:\\Apps\\Wisle', 'Deepseek-Harness-Desktop.exe'),
    path.join('C:\\Apps\\Wisle', 'app', 'Deepseek-Harness-Desktop.exe'),
  ]);
});

test('legacy install registration remains discoverable after the rename', () => {
  const previous = 'Deepseek-Harness-Desktop';
  const result = findRegisteredWindowsInstall({
    platform: 'win32',
    execFileSync: (_command, args) => {
      if (args.includes(previous)) {
        return 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\old\n    DisplayName    REG_SZ    Deepseek-Harness-Desktop\n    InstallLocation    REG_SZ    C:\\Apps\\Deepseek-Harness-Desktop\n    DisplayVersion    REG_SZ    0.3.3\n\n';
      }
      throw new Error('not found');
    },
  });
  assert.equal(result?.displayName, previous);
  assert.equal(result?.displayVersion, '0.3.3');
});

test('running legacy desktop executable is still detected by the launcher', () => {
  const legacy = probeDesktopProcess({
    platform: 'win32',
    execFileSync: (_command, args) => args.some((arg) => arg.includes('Deepseek-Harness-Desktop.exe'))
      ? '"Deepseek-Harness-Desktop.exe","100","Console","1","50 K"'
      : 'INFO: No tasks',
  });
  assert.equal(legacy, true);
});

test('empty DisplayVersion falls back to the runtime exe product version', () => {
  const info = getInstalledAppInfo({
    platform: 'win32',
    isPackaged: true,
    target: { appId: 'ai.deepseek.harness.gui', productName: 'Wisle' },
    existsSync: () => true,
    statSync: () => ({ mtimeMs: 1 }),
    execFileSync: (command, args) => {
      if (command === 'reg') {
        return 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\old\n    DisplayName    REG_SZ    Deepseek-Harness-Desktop\n    InstallLocation    REG_SZ    C:\\Apps\\Deepseek-Harness-Desktop\n    UninstallString    REG_SZ    C:\\Apps\\Deepseek-Harness-Desktop\\Uninstall Deepseek-Harness-Desktop.exe\n\n';
      }
      if (command === 'powershell') {
        return '0.3.2.0\r\n';
      }
      throw new Error(`unexpected ${command} ${args}`);
    },
  });
  assert.equal(info.registeredInstall, true);
  assert.equal(info.version, '0.3.2');
});

test('NSIS UUIDv5 uninstall keys match builder-util-runtime and prevent Wisle Launcher self-collision', () => {
  const { UUID } = require('builder-util-runtime');
  const ns = UUID.parse('50e065bc-3134-11e6-9bab-38c9862bdaf3');
  const guiUuid = UUID.v5('ai.deepseek.harness.gui', ns);
  const launcherUuid = UUID.v5('ai.deepseek.harness.launcher', ns);
  assert.equal(nsisUninstallRegistryId('ai.deepseek.harness.gui'), guiUuid);
  assert.equal(nsisUninstallRegistryId('ai.deepseek.harness.launcher'), launcherUuid);

  const launcherBlock = [
    `HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${launcherUuid}`,
    '    DisplayName    REG_SZ    Wisle Launcher 0.3.17',
    '    DisplayVersion    REG_SZ    0.3.17',
    '    InstallLocation    REG_SZ    C:\\Apps\\Wisle Launcher',
    '    UninstallString    REG_SZ    "C:\\Apps\\Wisle Launcher\\Uninstall Wisle Launcher.exe" /currentuser',
  ].join('\r\n');
  const legacyDesktopBlock = [
    `HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${guiUuid}`,
    '    DisplayName    REG_SZ    WhaleIsle 0.3.16',
    '    DisplayVersion    REG_SZ    0.3.16',
    '    InstallLocation    REG_SZ    C:\\Apps\\WhaleIsle',
    '    UninstallString    REG_SZ    "C:\\Apps\\WhaleIsle\\Uninstall WhaleIsle.exe" /currentuser',
  ].join('\r\n');
  const newDesktopBlock = [
    `HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${guiUuid}`,
    '    DisplayName    REG_SZ    Wisle 0.3.17',
    '    DisplayVersion    REG_SZ    0.3.17',
    '    InstallLocation    REG_SZ    C:\\Apps\\Wisle',
    '    UninstallString    REG_SZ    "C:\\Apps\\Wisle\\Uninstall Wisle.exe" /currentuser',
  ].join('\r\n');

  const makeScanOnlyRegExec = (blocks) => (_cmd, args) => {
    if (!args.includes('/s')) throw new Error('force fallback scan');
    const needle = args[args.indexOf('/f') + 1];
    const matched = blocks.filter((b) => b.toLowerCase().includes(needle.toLowerCase()));
    if (!matched.length) throw new Error('not found');
    return matched.join('\r\n\r\n');
  };

  const legacyCoexist = getInstalledAppInfo({
    platform: 'win32',
    isPackaged: true,
    target: DESKTOP_TARGET,
    existsSync: (p) => p.startsWith('C:\\Apps\\WhaleIsle\\'),
    execFileSync: makeScanOnlyRegExec([launcherBlock, legacyDesktopBlock]),
  });
  assert.equal(legacyCoexist.installPath, 'C:\\Apps\\WhaleIsle');
  assert.equal(legacyCoexist.version, '0.3.16');

  const newCoexist = getInstalledAppInfo({
    platform: 'win32',
    isPackaged: true,
    target: DESKTOP_TARGET,
    existsSync: (p) => p.startsWith('C:\\Apps\\Wisle\\'),
    execFileSync: makeScanOnlyRegExec([launcherBlock, newDesktopBlock]),
  });
  assert.equal(newCoexist.installPath, 'C:\\Apps\\Wisle');
  assert.equal(newCoexist.version, '0.3.17');

  const launcherOnly = getInstalledAppInfo({
    platform: 'win32',
    isPackaged: true,
    target: DESKTOP_TARGET,
    existsSync: () => true,
    execFileSync: makeScanOnlyRegExec([launcherBlock]),
  });
  assert.equal(launcherOnly.registeredInstall, false);
  assert.equal(launcherOnly.installPath, '');
});

test('probeDesktopProcessAsync uses non-blocking execFile and respects sync fallback seam', async () => {
  let asyncCalls = 0;
  const hit = await probeDesktopProcessAsync({
    platform: 'win32',
    target: { productName: 'Wisle' },
    execFile: (_cmd, _args, _opts, cb) => {
      asyncCalls += 1;
      cb(null, '"Wisle.exe","1234","Console","1","10,000 K"\r\n');
    },
    execFileSync: () => {
      throw new Error('must prefer async execFile when provided');
    },
  });
  assert.equal(hit, true);
  assert.equal(asyncCalls, 1);

  const syncCompat = await probeDesktopProcessAsync({
    platform: 'win32',
    target: { productName: 'Wisle' },
    execFileSync: () => '"Wisle.exe","5555"\r\n',
  });
  assert.equal(syncCompat, true);

  assert.equal(await probeDesktopProcessAsync({ platform: 'linux' }), false);
});

test('getInstalledAppInfo prefers installedExeVersion over stale older DisplayVersion and exposes registryKey', () => {
  const regKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ai.deepseek.harness.gui';
  const info = getInstalledAppInfo({
    platform: 'win32',
    isPackaged: true,
    target: DESKTOP_TARGET,
    existsSync: () => true,
    statSync: () => ({ mtimeMs: 1001 }),
    execFileSync: (command, args) => {
      if (command === 'reg') {
        if (args[0] === 'query' && args[1] === regKey) {
          return [
            regKey,
            '    DisplayName    REG_SZ    Wisle',
            '    DisplayVersion    REG_SZ    1.0.0',
            '    InstallLocation    REG_SZ    C:\\Apps\\Wisle-StaleReg',
            '    UninstallString    REG_SZ    "C:\\Apps\\Wisle-StaleReg\\Uninstall Wisle.exe" /currentuser',
            '',
          ].join('\r\n');
        }
        throw new Error('not found');
      }
      if (command === 'powershell') {
        return '1.1.0.0\r\n';
      }
      throw new Error(`unexpected ${command} ${args}`);
    },
  });
  assert.equal(info.registeredInstall, true);
  assert.equal(info.version, '1.1.0');
  assert.equal(info.installPath, 'C:\\Apps\\Wisle-StaleReg');
  assert.equal(info.registryKey, regKey);
});

test('getInstalledAppInfo falls back to DisplayVersion when executable probe returns empty', () => {
  const regKey = 'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ai.deepseek.harness.gui';
  const info = getInstalledAppInfo({
    platform: 'win32',
    isPackaged: true,
    target: DESKTOP_TARGET,
    existsSync: () => true,
    statSync: () => ({ mtimeMs: 1002 }),
    execFileSync: (command, args) => {
      if (command === 'reg') {
        if (args[0] === 'query' && args[1] === regKey) {
          return [
            regKey,
            '    DisplayName    REG_SZ    Wisle',
            '    DisplayVersion    REG_SZ    1.0.0',
            '    InstallLocation    REG_SZ    C:\\Apps\\Wisle-EmptyExe',
            '    UninstallString    REG_SZ    "C:\\Apps\\Wisle-EmptyExe\\Uninstall Wisle.exe" /allusers',
            '',
          ].join('\r\n');
        }
        throw new Error('not found');
      }
      if (command === 'powershell') {
        return '\r\n';
      }
      throw new Error(`unexpected ${command} ${args}`);
    },
  });
  assert.equal(info.registeredInstall, true);
  assert.equal(info.version, '1.0.0');
  assert.equal(info.registryKey, regKey);
});

test('exeVersionCache keys by exePath and mtimeMs and normalizes four-part PE versions (prerelease suffix limitation)', () => {
  let mtimeMs = 2001;
  let psCalls = 0;
  let psOutput = '1.2.3.0\r\n';
  const regBlock = [
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ai.deepseek.harness.gui',
    '    DisplayName    REG_SZ    Wisle',
    '    DisplayVersion    REG_SZ    1.2.3-beta.1',
    '    InstallLocation    REG_SZ    C:\\Apps\\Wisle-CacheTest',
    '    UninstallString    REG_SZ    "C:\\Apps\\Wisle-CacheTest\\Uninstall Wisle.exe" /currentuser',
    '',
  ].join('\r\n');
  const probe = () => getInstalledAppInfo({
    platform: 'win32',
    isPackaged: true,
    target: DESKTOP_TARGET,
    existsSync: () => true,
    statSync: () => ({ mtimeMs }),
    execFileSync: (command) => {
      if (command === 'reg') return regBlock;
      if (command === 'powershell') {
        psCalls += 1;
        return psOutput;
      }
      throw new Error(`unexpected ${command}`);
    },
  });

  // Known limitation: Windows four-part numeric ProductVersion resources
  // normalize "1.2.3.0" -> "1.2.3", dropping any prerelease suffix carried by
  // DisplayVersion.
  assert.equal(probe().version, '1.2.3');
  assert.equal(psCalls, 1);
  // Same exePath + mtimeMs must hit exeVersionCache without spawning powershell.
  assert.equal(probe().version, '1.2.3');
  assert.equal(psCalls, 1);

  // When a delta replaces the binary (new mtimeMs), the cache re-probes.
  // Explicit prerelease ProductVersion strings (not four-part numeric) are preserved.
  mtimeMs = 2002;
  psOutput = '1.2.4-beta.2\r\n';
  assert.equal(probe().version, '1.2.4-beta.2');
  assert.equal(psCalls, 2);
});

test('updateRegistryDisplayVersion uses native advapi32 RegOpenKeyExW and RegSetValueExW', () => {
  const calls = [];
  const fakeApi = {
    open(hive, subkey, options, samDesired, handleOut) {
      calls.push({ op: 'open', hive, subkey, options, samDesired });
      handleOut[0] = 77;
      return 0;
    },
    setValue(hKey, valueName, reserved, type, data, cbData) {
      calls.push({
        op: 'setValue',
        hKey,
        valueName,
        reserved,
        type,
        value: data.toString('utf16le'),
        cbData,
      });
      return 0;
    },
    close(hKey) {
      calls.push({ op: 'close', hKey });
      return 0;
    },
  };
  const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ai.deepseek.harness.gui';
  const ok = updateRegistryDisplayVersion(key, '2.0.0', {
    platform: 'win32',
    nativeRegistryApi: fakeApi,
  });
  assert.equal(ok, true);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].op, 'open');
  assert.equal(calls[0].hive, -2147483647);
  assert.equal(calls[0].subkey, 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ai.deepseek.harness.gui');
  assert.equal(calls[0].samDesired, 0x0002);
  assert.equal(calls[1].op, 'setValue');
  assert.equal(calls[1].hKey, 77);
  assert.equal(calls[1].valueName, 'DisplayVersion');
  assert.equal(calls[1].type, 1);
  assert.equal(calls[1].value, '2.0.0\0');
  assert.equal(calls[1].cbData, Buffer.from('2.0.0\0', 'utf16le').length);
  assert.deepEqual(calls[2], { op: 'close', hKey: 77 });

  // Access denied (ERROR_ACCESS_DENIED = 5) on HKLM returns false without
  // calling setValue, close, or reg.exe.
  let regFallbackCalled = false;
  const denied = updateRegistryDisplayVersion(
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ai.deepseek.harness.gui',
    '2.0.0',
    {
      platform: 'win32',
      nativeRegistryApi: {
        open: () => 5,
        setValue: () => { assert.fail('must not call setValue when open fails'); },
        close: () => { assert.fail('must not call close when open fails'); },
      },
      execFileSync: () => {
        regFallbackCalled = true;
        return '';
      },
    },
  );
  assert.equal(denied, false);
  assert.equal(regFallbackCalled, false);
});

test('updateRegistryDisplayVersion reg.exe fallback updates only existing keys and handles permission errors', () => {
  const key = 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ai.deepseek.harness.gui';
  const commands = [];
  const ok = updateRegistryDisplayVersion(key, '1.5.0', {
    platform: 'win32',
    execFileSync: (cmd, args) => {
      commands.push([cmd, ...args]);
      return '';
    },
  });
  assert.equal(ok, true);
  assert.deepEqual(commands, [
    ['reg', 'query', key],
    ['reg', 'add', key, '/v', 'DisplayVersion', '/t', 'REG_SZ', '/d', '1.5.0', '/f'],
  ]);

  // Missing key: reg query fails so reg add is never invoked (never creates keys).
  const missingCommands = [];
  const missing = updateRegistryDisplayVersion(key, '1.5.0', {
    platform: 'win32',
    execFileSync: (cmd, args) => {
      missingCommands.push([cmd, ...args]);
      if (args[0] === 'query') throw new Error('ERROR: The system was unable to find the specified registry key');
      return '';
    },
  });
  assert.equal(missing, false);
  assert.deepEqual(missingCommands, [['reg', 'query', key]]);

  // Permission error on reg add returns false instead of throwing.
  const denied = updateRegistryDisplayVersion(key, '1.5.0', {
    platform: 'win32',
    execFileSync: (_cmd, args) => {
      if (args[0] === 'add') throw new Error('ERROR: Access is denied.');
      return '';
    },
  });
  assert.equal(denied, false);

  // Non-Windows platform is a no-op returning false.
  assert.equal(updateRegistryDisplayVersion(key, '1.5.0', { platform: 'linux' }), false);
});
