'use strict';

/**
 * Local machine description sent with the Desktop feedback questionnaire.
 * Ported from upstream `vendor/deepseek-harness/apps/desktop/src/device-info.ts`.
 */

const { cpus, totalmem } = require('node:os');
const { createRegisterIpc } = require('./ipc-register');
const { createHarnessOwnerAssert } = require('./file-drag-name');

const DEVICE_INFO_CHANNEL = 'shell:device-info';

/**
 * Append one optional field, omitting the field when its source is empty or fails.
 * @param {string[]} fields
 * @param {string} name
 * @param {() => string | undefined} read
 */
function collect(fields, name, read) {
  /** @type {string | undefined} */
  let value;
  try {
    value = read();
  } catch {
    // A refused or unsupported source omits only its own field.
    return;
  }
  if (value !== undefined && value !== '') fields.push(`${name}=${value}`);
}

/**
 * Read the local machine description attached to a Desktop feedback submission.
 * Fields are `name=value` pairs separated by `; `, in platform, os, app_arch,
 * cpu and memory_gib order; memory is total physical memory in GiB with one decimal.
 * Never includes hostname, username, or serial number.
 * @param {{
 *   platform?: string,
 *   arch?: string,
 *   getSystemVersion?: () => string | undefined,
 *   cpus?: () => Array<{ model?: string }>,
 *   totalmem?: () => number,
 * }} [deps]
 * @returns {string}
 */
function readDeviceInfo(deps = {}) {
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const getSystemVersion = deps.getSystemVersion
    ?? (() => (typeof process.getSystemVersion === 'function' ? process.getSystemVersion() : undefined));
  const readCpus = deps.cpus ?? cpus;
  const readTotalmem = deps.totalmem ?? totalmem;

  const fields = [`platform=${platform}`];
  collect(fields, 'os', () => getSystemVersion());
  fields.push(`app_arch=${arch}`);
  collect(fields, 'cpu', () => readCpus()[0]?.model);
  collect(fields, 'memory_gib', () => (readTotalmem() / (1024 ** 3)).toFixed(1));
  return fields.join('; ');
}

/**
 * Register the harness main-frame `shell:device-info` IPC handler.
 * @param {{
 *   ipcMain: any,
 *   getView: () => any,
 *   getOrigin: () => string | undefined,
 *   readInfo?: () => string,
 * }} options
 */
function installDeviceInfoIpc({ ipcMain, getView, getOrigin, readInfo = () => readDeviceInfo() }) {
  const assertOwner = createHarnessOwnerAssert({ getView, getOrigin, label: 'dshd device-info' });
  const register = createRegisterIpc(ipcMain);
  register({
    channel: DEVICE_INFO_CHANNEL,
    authorize: assertOwner,
    handler: () => readInfo(),
  });
}

module.exports = {
  readDeviceInfo,
  installDeviceInfoIpc,
};
