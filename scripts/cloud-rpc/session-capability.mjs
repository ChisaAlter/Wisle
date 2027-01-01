import assert from 'node:assert/strict';

/**
 * Derive ensureBlank support from /opt/wisle/harness/rpc-manifest.json using the
 * same formula as runtime-probe.mjs and cloud /healthz sessionRpc. A missing or
 * malformed manifest leaves ensureBlank undeclared, i.e. not supported.
 * @param {any} manifest
 * @returns {boolean}
 */
export function ensureBlankFromManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return false;
  const capabilities = manifest.capabilities && typeof manifest.capabilities === 'object' ? manifest.capabilities : {};
  const adapters = Array.isArray(manifest.adapters) ? manifest.adapters : [];
  return Boolean(capabilities.ensureBlank || adapters.includes('session/ensureBlank'));
}

/**
 * Parse WISLE_IMAGE_ENSURE_BLANK. Only exact '1' or '0' are accepted when set so
 * typos fail closed instead of silently selecting a weaker expectation.
 * @param {string | undefined} value
 * @returns {boolean | undefined}
 */
export function parseEnsureBlankEnv(value) {
  if (value === undefined || value === '') return undefined;
  if (value === '1') return true;
  if (value === '0') return false;
  throw new Error(`WISLE_IMAGE_ENSURE_BLANK must be '1' or '0' when set, got ${JSON.stringify(value)}`);
}

/**
 * Exact RPC sequence expected for one new-conversation blank resolution. Only an
 * explicit false (image manifest-derived or explicit test override) permits a
 * session/create fallback; omitted support defaults to strict native ensureBlank.
 * @param {{ generation: string, ensureBlankSupported?: boolean, workspaceId: string }} expected
 * @returns {Array<[string, string]>}
 */
function expectedSessionCreationCalls({ generation, ensureBlankSupported = true, workspaceId }) {
  if ((generation !== 'legacy' && generation !== 'current') || typeof workspaceId !== 'string' || !workspaceId) {
    throw new Error('Session creation expectation requires a valid generation and workspaceId');
  }
  const probe = /** @type {[string, string]} */ (['session/ensureBlank', workspaceId]);
  const create = /** @type {[string, string]} */ (['session/create', workspaceId]);
  if (generation === 'legacy' || ensureBlankSupported === false) return [probe, create];
  return [probe];
}

/**
 * Fail-closed assertion on recorded session RPC calls for one new conversation.
 * @param {Array<[string, string]>} calls
 * @param {{ generation: string, ensureBlankSupported?: boolean, workspaceId: string }} expected
 * @returns {'native-ensureBlank' | 'fallback-create'}
 */
export function assertSessionCreationCalls(calls, expected) {
  const exact = expectedSessionCreationCalls(expected);
  assert.deepEqual(
    calls,
    exact,
    `Unexpected session creation RPC sequence (generation=${expected.generation}, ensureBlankSupported=${String(expected.ensureBlankSupported ?? true)})`,
  );
  return exact.length === 1 ? 'native-ensureBlank' : 'fallback-create';
}
