const fs = require('node:fs');

const API_ROUTES = new Map([
  ['/api/wiki', 'wiki.cjs'],
  ['/api/image-search', 'image-search.cjs'],
  ['/api/street-route', 'street-route.cjs'],
]);

/** Resolve Electron paths only for IPC callers. The mobile server shares the pure bundle allowlist. */
function whaleUiFile(/** @type {string} */ name) {
  return require('./paths').rendererFile(`whale-ui/${name}`);
}

function whaleUiViewer() {
  return fs.promises.readFile(whaleUiFile('viewer.html'), 'utf8');
}

/** @param {unknown} value */
function isStringQuery(value) {
  if (!value || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null)
    && Object.values(value).every((entry) => typeof entry === 'string');
}

/** @param {{ path?: unknown, query?: unknown }} input */
async function whaleUiApi(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || typeof input.path !== 'string'
    || !API_ROUTES.has(input.path)
    || !isStringQuery(input.query)) {
    throw new Error('Invalid Whale UI API request');
  }

  // Fixed routes own validation and caching; the renderer supplies query values.
  const url = new URL(input.path, 'https://whale-ui.local');
  url.search = new URLSearchParams(/** @type {Record<string, string>} */ (input.query)).toString();
  const { GET } = require(whaleUiFile(`api/${API_ROUTES.get(input.path)}`));
  const response = await GET(new Request(url, { method: 'GET' }));
  return { status: response.status, body: await response.json() };
}

const WHALE_BUNDLES = new Set(['mermaid.js', 'three.js', 'echarts-core.js', 'echarts-full.js', 'icons.js', 'maplibre.js', 'standalone-runtime.js']);

/** @param {unknown} name @returns {name is string} */
function isWhaleUiBundle(name) {
  return typeof name === 'string' && WHALE_BUNDLES.has(name);
}

/**
 * The trusted parent can request only packaged rendering engines, never a filesystem path.
 * @param {{ name?: unknown }} input
 */
async function whaleUiBundle(input) {
  if (!input || typeof input !== 'object' || !isWhaleUiBundle(input.name)) {
    throw new Error('Invalid Whale UI bundle request');
  }
  const bytes = await fs.promises.readFile(whaleUiFile(`assets/${input.name}`));
  return bytes.toString('base64');
}

module.exports = { whaleUiViewer, whaleUiApi, whaleUiBundle, isWhaleUiBundle };
