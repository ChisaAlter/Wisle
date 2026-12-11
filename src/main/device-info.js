'use strict';

/** Local machine description sent with the Desktop feedback questionnaire. */
const os = require('node:os');

/**
 * @typedef {Object} DeviceInfoDeps
 * @property {string} [platform]
 * @property {string} [arch]
 * @property {() => string | undefined} [getSystemVersion]
 * @property {() => Array<{ model?: string }>} [cpus]
 * @property {() => number} [totalmem]
 */

/**
 * Append one optional field, omitting the field when its source is empty or fails.
 * @param {string[]} fields - collected fields, appended in call order.
 * @param {string} name - field name written before `=`.
 * @param {() => string | undefined} read - source of the field value.
 */
function collect(fields, name, read) {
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
 * Fields are `name=value` pairs separated by `; `, in platform, os, app_arch, cpu and
 * memory_gib order; memory is total physical memory in GiB with one decimal.
 * @param {DeviceInfoDeps} [deps]
 * @returns {string} the machine description, with unavailable fields omitted.
 */
function readDeviceInfo(deps = {}) {
  const proc = /** @type {NodeJS.Process & { getSystemVersion?: () => string }} */ (process);
  const platform = deps.platform ?? proc.platform;
  const arch = deps.arch ?? proc.arch;
  const getSystemVersion = deps.getSystemVersion ?? (() => (
    typeof proc.getSystemVersion === 'function' ? proc.getSystemVersion() : undefined
  ));
  const readCpus = deps.cpus ?? os.cpus;
  const readTotalmem = deps.totalmem ?? os.totalmem;

  const fields = [`platform=${platform}`];
  collect(fields, 'os', () => getSystemVersion());
  fields.push(`app_arch=${arch}`);
  collect(fields, 'cpu', () => readCpus()[0]?.model);
  collect(fields, 'memory_gib', () => (readTotalmem() / 1024 ** 3).toFixed(1));
  return fields.join('; ');
}

module.exports = {
  readDeviceInfo,
};
