'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteFileSync } = require('../../shared/fs-safe');

/**
 * Relay sharing is enabled for a device until the user explicitly turns it off.
 * @param {unknown} stored
 * @returns {boolean}
 */
function resolveLocalShareEnabled(stored) {
  return typeof stored === 'boolean' ? stored : true;
}

/**
 * Device-local relay sharing preference. Never derived from the space-wide
 * `/models/settings` flag, so one device's toggle cannot turn sharing off for peers.
 * @param {string | undefined} userDataDir
 * @returns {{get:()=>boolean,set:(value:boolean)=>void}}
 */
function createLocalSharePreference(userDataDir) {
  let current = true;
  const file = userDataDir ? path.join(userDataDir, 'model-relay-preference.json') : null;
  if (file && fs.existsSync(file)) {
    try {
      const parsed = /** @type {{enabled?:unknown} | null} */ (JSON.parse(fs.readFileSync(file, 'utf8')));
      current = resolveLocalShareEnabled(parsed && typeof parsed === 'object' ? parsed.enabled : undefined);
    } catch {
      current = true;
    }
  }
  return {
    get: () => current,
    set(value) {
      if (file) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        atomicWriteFileSync(file, JSON.stringify({ enabled: value }), { mode: 0o600, fsync: true });
      }
      current = value;
    },
  };
}

module.exports = { resolveLocalShareEnabled, createLocalSharePreference };
