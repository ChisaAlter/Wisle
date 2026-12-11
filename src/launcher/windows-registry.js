'use strict';

const { execFileSync } = require('child_process');

/** @type {{ open: any, enumKey: any, getValue: any, setValue: any, close: any } | null} */
let nativeRegistryApi = null;

function getNativeRegistryApi() {
  if (!nativeRegistryApi) {
    const advapi32 = require('koffi').load('advapi32.dll');
    nativeRegistryApi = {
      open: advapi32.func('int32_t __stdcall RegOpenKeyExW(intptr_t, str16, uint32_t, uint32_t, _Out_ intptr_t *)'),
      enumKey: advapi32.func('int32_t __stdcall RegEnumKeyExW(intptr_t, uint32_t, void *, _Inout_ uint32_t *, void *, void *, void *, void *)'),
      getValue: advapi32.func('int32_t __stdcall RegGetValueW(intptr_t, str16, str16, uint32_t, void *, void *, _Inout_ uint32_t *)'),
      setValue: advapi32.func('int32_t __stdcall RegSetValueExW(intptr_t, str16, uint32_t, uint32_t, const void *, uint32_t)'),
      close: advapi32.func('int32_t __stdcall RegCloseKey(intptr_t)'),
    };
  }
  return nativeRegistryApi;
}

const REG_HIVE_CU = -2147483647;
const REG_HIVE_LM = -2147483646;
const REG_KEY_READ = 0x20019;
const REG_KEY_SET_VALUE = 0x0002;
const REG_TYPE_SZ = 1;
const REG_VALUE_STRING_FLAGS = 0x10000006; // REG_SZ/REG_EXPAND_SZ, without expansion.
const REG_ERROR_MORE_DATA = 234;
const REG_ERROR_NO_MORE_ITEMS = 259;

/** @param {string} key */
function splitRegistryKey(key) {
  const match = String(key).match(/^(HKCU|HKLM|HKEY_CURRENT_USER|HKEY_LOCAL_MACHINE)\\(.+)$/i);
  if (!match) return null;
  const isCu = /^(HKCU|HKEY_CURRENT_USER)$/i.test(match[1]);
  return {
    hive: isCu ? REG_HIVE_CU : REG_HIVE_LM,
    hiveName: isCu ? 'HKEY_CURRENT_USER' : 'HKEY_LOCAL_MACHINE',
    subkey: match[2],
  };
}

/**
 * Best-effort update of `DisplayVersion` on an existing Windows Uninstall key.
 * Uses native `advapi32.dll` (`RegOpenKeyExW` + `RegSetValueExW` via `koffi`)
 * with a `reg.exe` fallback, never creates new keys, and never elevates.
 * @param {string | undefined | null} registryKey
 * @param {string | undefined | null} version
 * @param {{ platform?: string, execFileSync?: typeof execFileSync, nativeRegistryApi?: any }} [deps]
 * @returns {boolean}
 */
function updateRegistryDisplayVersion(registryKey, version, deps = {}) {
  const platform = typeof deps.platform === 'string' ? deps.platform : process.platform;
  if (platform !== 'win32') {
    return false;
  }
  const key = String(registryKey || '').trim();
  const nextVersion = String(version || '').trim();
  if (!key || !nextVersion) {
    return false;
  }
  const parts = splitRegistryKey(key);
  if (!parts) {
    return false;
  }
  if (deps.nativeRegistryApi || typeof deps.execFileSync !== 'function') {
    try {
      const api = deps.nativeRegistryApi || getNativeRegistryApi();
      const handle = [0];
      if (api.open(parts.hive, parts.subkey, 0, REG_KEY_SET_VALUE, handle) !== 0) {
        return false;
      }
      try {
        const data = Buffer.from(`${nextVersion}\0`, 'utf16le');
        return api.setValue(handle[0], 'DisplayVersion', 0, REG_TYPE_SZ, data, data.length) === 0;
      } finally {
        api.close(handle[0]);
      }
    } catch {
      // Fall back to reg.exe if koffi/advapi32 is unavailable.
    }
  }
  const execReg = deps.execFileSync || execFileSync;
  try {
    // Verify the key already exists so reg add never creates a new Uninstall key.
    execReg('reg', ['query', key], { windowsHide: true, timeout: 5000 });
    execReg('reg', [
      'add', key,
      '/v', 'DisplayVersion',
      '/t', 'REG_SZ',
      '/d', nextVersion,
      '/f',
    ], { windowsHide: true, timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  getNativeRegistryApi,
  splitRegistryKey,
  updateRegistryDisplayVersion,
  REG_KEY_READ,
  REG_VALUE_STRING_FLAGS,
  REG_ERROR_MORE_DATA,
  REG_ERROR_NO_MORE_ITEMS,
};
