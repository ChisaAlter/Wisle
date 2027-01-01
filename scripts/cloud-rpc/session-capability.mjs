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
 * @param {{ generation: string, ensureBlankSupported?: boolean, workspaceId: string }} expected
 * @returns {Array<[string, string]> | undefined} undefined only when current capability is not supplied
 */
function expectedSessionCreationCalls({ generation, ensureBlankSupported, workspaceId }) {
  if ((generation !== 'legacy' && generation !== 'current') || typeof workspaceId !== 'string' || !workspaceId) {
    throw new Error('Session creation expectation requires a valid generation and workspaceId');
  }
  const probe = /** @type {[string, string]} */ (['session/ensureBlank', workspaceId]);
  const create = /** @type {[string, string]} */ (['session/create', workspaceId]);
  if (generation === 'legacy' || ensureBlankSupported === false) return [probe, create];
  if (ensureBlankSupported === true) return [probe];
  return undefined;
}

/**
 * Fail-closed assertion on recorded session RPC calls for one new conversation.
 * Declared capabilities pin the exact sequence: single ensureBlank when supported,
 * or one ensureBlank probe followed by one session/create fallback when not.
 * @param {Array<[string, string]>} calls
 * @param {{ generation: string, ensureBlankSupported?: boolean, workspaceId: string }} expected
 * @returns {'native-ensureBlank' | 'fallback-create'}
 */
export function assertSessionCreationCalls(calls, expected) {
  const exact = expectedSessionCreationCalls(expected);
  if (exact) {
    assert.deepEqual(
      calls,
      exact,
      `Unexpected session creation RPC sequence (generation=${expected.generation}, ensureBlankSupported=${String(expected.ensureBlankSupported)})`,
    );
    return exact.length === 1 ? 'native-ensureBlank' : 'fallback-create';
  }
  const ws = expected.workspaceId;
  const isNative = calls.length === 1 && calls[0]?.[0] === 'session/ensureBlank' && calls[0]?.[1] === ws;
  const isFallback = calls.length === 2
    && calls[0]?.[0] === 'session/ensureBlank' && calls[0]?.[1] === ws
    && calls[1]?.[0] === 'session/create' && calls[1]?.[1] === ws;
  assert.ok(isNative || isFallback, 'Session creation RPC calls must be exactly one ensureBlank or ensureBlank followed by session/create');
  return isNative ? 'native-ensureBlank' : 'fallback-create';
}
