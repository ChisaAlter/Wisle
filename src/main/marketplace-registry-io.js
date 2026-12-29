'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Worker, parentPort, workerData } = require('node:worker_threads');
const { atomicWriteFileSync } = require('../shared/fs-safe');

const CACHE_VERSION = 3;
/** @typedef {{plugins:any[], categories?: Record<string,any>}} Registry */
/** @typedef {{registry:Registry, fetchedAt:number, warning?:string}} Catalog */

/** @param {any} value @returns {value is Registry} */
function isValidRegistry(value) {
  // A native DSH index is not a desktop catalog, even though both have a plugins array.
  return Array.isArray(value?.plugins) && value.plugins.some((/** @type {any} */ row) => row?.owner && row?.name);
}

/** Also used by the synchronous by-id lookup before the first listing.
 * @param {string} file @returns {Catalog|null}
 */
function readCache(file) {
  try {
    const cache = JSON.parse(fs.readFileSync(file, 'utf8'));
    return cache?.version === CACHE_VERSION && isValidRegistry(cache.registry) ? cache : null;
  } catch {
    return null;
  }
}

/** Only keep fields used for desktop display, filtering and install-spec resolution.
 * @param {string} file @param {Uint8Array} bytes @returns {Catalog}
 */
function decodeLive(file, bytes) {
  let raw;
  try {
    raw = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error('插件目录数据无效，请稍后重试');
  }
  if (!isValidRegistry(raw)) throw new Error('插件目录为空或格式无效，请稍后重试。');
  const plugins = raw.plugins.filter(row => row?.owner && row?.name).map(({
    owner, name, url, npm, install, description, stars, category, added, screenshots, deprecated, replacement,
  }) => ({ owner, name, url, npm, install, description, stars, category, added, screenshots, deprecated, replacement }));
  const registry = { plugins, categories: raw.categories };
  const fetchedAt = Date.now();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    atomicWriteFileSync(file, JSON.stringify({ version: CACHE_VERSION, fetchedAt, registry }), { encoding: 'utf8' });
  } catch {
    return { registry, fetchedAt, warning: '插件目录已更新，但未能保存到本地。' };
  }
  return { registry, fetchedAt };
}

// Keep UTF-8 decoding, JSON parsing, and cache serialization off the Electron
// event loop. Avoid cloning 15,000+ entries in a single main-thread callback.
if (require.main === module && parentPort) {
  const { file, bytes } = workerData;
  const data = bytes ? decodeLive(file, bytes) : readCache(file);
  if (data) {
    const { plugins, categories } = data.registry;
    for (let i = 0; i < plugins.length; i += 512) parentPort.postMessage(plugins.slice(i, i + 512));
    parentPort.postMessage({ categories, fetchedAt: data.fetchedAt, warning: data.warning });
  }
}

/**
 * A missing cache is a normal miss. A failed worker or malformed response
 * must not publish a partial catalog.
 * @param {string} file @param {Uint8Array} [bytes] @returns {Promise<Catalog|null>}
 */
function loadCatalog(file, bytes) {
  const source = __filename.replace(path.sep + 'app.asar' + path.sep, path.sep + 'app.asar.unpacked' + path.sep);
  return new Promise((resolve, reject) => {
    const worker = new Worker(source, {
      workerData: { file, bytes },
      transferList: bytes ? [/** @type {ArrayBuffer} */ (bytes.buffer)] : [],
      resourceLimits: { maxOldGenerationSizeMb: 384 },
    });
    /** @type {any[]} */
    const plugins = [];
    /** @type {Catalog|null} */
    let result = null;
    worker.on('message', value => {
      if (Array.isArray(value)) plugins.push(...value);
      else result = { registry: { plugins, categories: value.categories }, fetchedAt: value.fetchedAt, warning: value.warning };
    });
    worker.once('error', reject);
    worker.once('exit', code => {
      if (code !== 0 || (bytes && !result)) reject(new Error('未能读取完整的插件目录，请稍后重试'));
      else resolve(result);
    });
  });
}

module.exports = { loadCatalog, readCache, isValidRegistry };
