'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { atomicWriteFileSync } = require('../../../shared/fs-safe');
const { canonicalJsonSha256 } = require('../device-tunnel/device-rpc-handler');
const { digest, nativeProfile, localSources, isPublicEndpoint } = require('./profiles');

/** @typedef {{owned: Record<string, {ref: string, hash: string, version?: number}>, published: Record<string, {scope: string, hash: string}>}} Journal */

/** @param {{version?: number, hash: string}} prior @param {number} remoteVersion @param {Record<string, unknown> | null} profile @param {Record<string, unknown> | undefined} current */
function isUnchanged(prior, remoteVersion, profile, current) {
  return prior.version !== undefined && remoteVersion <= prior.version && Boolean(profile)
    && canonicalJsonSha256(profile) === prior.hash
    && Boolean(current) && canonicalJsonSha256(current) === prior.hash;
}

/** @param {any} options */
function createCatalog(options) {
  const { rpc, dshHome, machineId, publicEndpoint = isPublicEndpoint } = options;
  const file = path.join(options.userDataDir, 'model-vault-index.json');
  /** @type {Journal} */
  const journal = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { owned: {}, published: {} };
  const save = () => atomicWriteFileSync(file, JSON.stringify(journal), { mode: 0o600, fsync: true });

  async function describe() {
    const { namespaces } = await rpc('settings/describe', {});
    const pi = namespaces.find((/** @type {any} */ ns) => ns.ns === 'llm-pi-ai');
    if (!Number.isInteger(pi?.revision)) throw new Error('Provider settings unavailable');
    return { namespaces, pi };
  }

  /** @param {string} route */
  async function remove(route) {
    const record = journal.owned[route];
    if (!record) return;
    const { pi } = await describe();
    const existing = pi.user?.providers?.[route];
    if (!existing || canonicalJsonSha256(existing) === record.hash) {
      if (existing) await mutate(pi.ns, [{ op: 'unset', path: ['providers', route] }], new AbortController().signal);
      await rpc('credentials/unset', { ref: record.ref });
    }
    delete journal.owned[route];
    save();
  }

  async function clear() {
    for (const route of Object.keys(journal.owned)) await remove(route);
  }

  const sourceId = (/** @type {string} */ key) => `network-${digest([machineId, key])}`;

  /** @param {any} api @param {string} scope @param {ReturnType<typeof localSources>} sources @param {AbortSignal} signal */
  async function publish(api, scope, sources, signal) {
    for (const { key, value } of sources) {
      const id = sourceId(key);
      const previous = journal.published[id];
      const hash = digest(value);
      if (previous && (previous.scope !== scope || previous.hash === hash)) continue;
      if (!(await publicEndpoint(value.baseUrl))) continue;
      signal.throwIfAborted();
      await api.upsert(id, value);
      journal.published[id] = { scope, hash };
      save();
    }
  }

  /** @param {string} ns @param {Array<Record<string, unknown>>} ops @param {AbortSignal} signal */
  async function mutate(ns, ops, signal) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      signal.throwIfAborted();
      const { pi } = await describe();
      try {
        await rpc('settings/mutate', { ns, expectedRevision: pi.revision, ops });
        return;
      } catch (error) {
        const code = /** @type {any} */ (error)?.code;
        if (code !== 'settings/conflict' && !/conflict/i.test(String(/** @type {any} */ (error)?.message || ''))) throw error;
      }
    }
    throw new Error('Provider settings changed concurrently');
  }

  /** @param {any} api @param {any} row @param {string} route @param {Set<string>} localIds @param {AbortSignal} signal */
  async function syncRow(api, row, route, localIds, signal) {
    signal.throwIfAborted();
    const prior = journal.owned[route];
    const profile = nativeProfile(row, prior?.ref ?? 'PENDING_REF');
    const { pi } = await describe();
    const unchanged = prior && isUnchanged(prior, row.version, profile, pi.user?.providers?.[route]);
    if (unchanged) return;
    await remove(route);
    if (!profile || localIds.has(row.id) || !(await publicEndpoint(row.baseUrl))) return;
    const fresh = await describe();
    if (fresh.pi.value?.providers?.[route] || fresh.pi.user?.providers?.[route]) return;
    const ref = `WISLE_VAULT_${randomUUID().replaceAll('-', '').toUpperCase()}`;
    const resolved = nativeProfile(row, ref);
    const credential = await api.getCredential(row.id);
    if (credential.id !== row.id || credential.version !== row.version) throw new Error('Model vault entry changed');
    signal.throwIfAborted();
    journal.owned[route] = { ref, hash: canonicalJsonSha256(resolved), version: row.version };
    save();
    await rpc('credentials/set', { ref, value: credential.apiKey });
    signal.throwIfAborted();
    await mutate(fresh.pi.ns, [{ op: 'set', path: ['providers', route], value: resolved }], signal);
  }

  /** @param {any} api @param {string} scope @param {number} since @param {AbortSignal} signal */
  async function sync(api, scope, since, signal) {
    const page = await api.list(since);
    signal.throwIfAborted();
    if (page.version < since) throw new Error('Model vault version regressed');
    const routeFor = (/** @type {string} */ id) => `wisle-vault-${digest([scope, id])}`;
    const { namespaces } = await describe();
    const sources = localSources(dshHome, namespaces);
    const localIds = new Set(sources.map(source => sourceId(source.key)));
    if (!since) {
      const present = new Set(page.models.map((/** @type {any} */ row) => routeFor(row.id)));
      for (const route of Object.keys(journal.owned)) if (!present.has(route)) await remove(route);
    }
    for (const item of page.deleted) await remove(routeFor(item.id));
    for (const row of page.models) await syncRow(api, row, routeFor(row.id), localIds, signal);
    await publish(api, scope, sources, signal);
    return page.version;
  }

  return { clear, sync };
}

module.exports = { createCatalog };
