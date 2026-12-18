'use strict';

// Only the parent can write the daemon's private stdin. A lost controller
// can keep its authenticated channel for at most one lease interval.
const ACCOUNT_REMOTE_TTL = 65_000;
const ACCOUNT_REMOTE_OPEN_TIMEOUT = 60_000;
const ACCOUNT_ID = /^account_[0-9a-f-]{36}$/;

/** @param {(id: string) => Promise<unknown>} disconnect */
function createAccountRemoteLeases(disconnect) {
  /** @type {Map<string, {key: string, expires: number, timer: NodeJS.Timeout}>} */
  const leases = new Map();

  /** @param {string} id */
  function revoke(id) {
    const lease = leases.get(id);
    if (!lease) return;
    leases.delete(id);
    clearTimeout(lease.timer);
    void disconnect(id).catch(() => { /* The daemon may have already stopped its socket server. */ });
  }

  /** @param {string} line */
  function update(line) {
    const [action, id, key] = line.split(' ');
    if (action === 'reset') {
      for (const existing of leases.keys()) revoke(existing);
      return;
    }
    if (!ACCOUNT_ID.test(id)) return;
    if (action === 'close') return revoke(id);
    const current = leases.get(id);
    if (action === 'renew') {
      if (!current || current.expires <= Date.now()) return;
      clearTimeout(current.timer);
    } else if (action !== 'open' || current || !/^[A-Za-z0-9_-]{43}$/.test(key)) return;
    const timer = setTimeout(() => revoke(id), ACCOUNT_REMOTE_TTL);
    timer.unref();
    leases.set(id, { key: current?.key ?? key, expires: Date.now() + ACCOUNT_REMOTE_TTL, timer });
  }

  /** @param {string} id */
  function lookup(id) {
    const lease = leases.get(id);
    return lease && lease.expires > Date.now() ? lease.key : undefined;
  }

  return { update, lookup };
}

module.exports = { createAccountRemoteLeases, ACCOUNT_REMOTE_TTL, ACCOUNT_REMOTE_OPEN_TIMEOUT };
