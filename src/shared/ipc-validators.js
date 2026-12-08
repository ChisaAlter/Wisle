'use strict';

/**
 * Pure IPC argument validators shared between `src/shared/ipc-contract.js`
 * and tests. Kept under `src/shared/` so the contract table stays independent
 * of `src/main/`.
 */

/**
 * Validator for channels that take no arguments. The call is normalized to
 * zero handler arguments: renderer-supplied payloads are dropped before the
 * handler runs (the old handlers ignored their argument list the same way,
 * so an "evil" extra arg can never reach them).
 */
function noArgs() {
  return /** @type {unknown[]} */ ([]);
}

/** Generous ceiling for renderer-supplied strings; real payloads are small. */
const MAX_IPC_STRING = 128 * 1024;

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Single required plain-object argument.
 * @param {unknown[]} args
 * @returns {Record<string, unknown>[]}
 */
function requiredObject(args) {
  const [value] = args;
  if (!isPlainObject(value)) throw new Error('expected a plain object argument');
  return [value];
}

/**
 * Optional plain-object argument (undefined stays undefined).
 * @param {unknown[]} args
 * @returns {Array<Record<string, unknown> | undefined>}
 */
function optionalObject(args) {
  const [value] = args;
  if (value !== undefined && !isPlainObject(value)) throw new Error('expected a plain object argument');
  return [value];
}

/**
 * Single required string argument.
 * @param {unknown[]} args
 * @returns {string[]}
 */
function requiredString(args) {
  const [value] = args;
  if (typeof value !== 'string' || value.length > MAX_IPC_STRING) throw new Error('expected a string argument');
  return [value];
}

/**
 * Optional string argument (undefined stays undefined).
 * @param {unknown[]} args
 * @returns {Array<string | undefined>}
 */
function optionalString(args) {
  const [value] = args;
  if (value !== undefined && (typeof value !== 'string' || value.length > MAX_IPC_STRING)) throw new Error('expected a string argument');
  return [value];
}

module.exports = {
  noArgs,
  isPlainObject,
  requiredObject,
  optionalObject,
  requiredString,
  optionalString,
};
