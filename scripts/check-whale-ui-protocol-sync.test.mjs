import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/**
 * Parse wire protocol constants from `src/whale-ui/viewer/protocol.ts`.
 * @param {string} source
 */
function parseViewerProtocol(source) {
  const channel = /export const WHALE_CHANNEL = '([^']+)'/.exec(source)?.[1];
  const versionRaw = /export const WHALE_VERSION = (\d+)/.exec(source)?.[1];
  const framePrefix = /export const WHALE_FRAME_PREFIX = '([^']+)'/.exec(source)?.[1];
  const resourceLine = /export type ResourcePath = ([^;\n]+)/.exec(source)?.[1] ?? '';
  const apiPaths = [...resourceLine.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
  return {
    channel,
    version: versionRaw !== undefined ? Number(versionRaw) : undefined,
    framePrefix,
    apiPaths,
  };
}

/**
 * Parse mirrored wire protocol constants from vendored `ui-chat/src/client/chat/OpenUiFrame.tsx`.
 * @param {string} source
 */
function parseVendorOpenUiFrame(source) {
  const channel = /const CHANNEL = '([^']+)'/.exec(source)?.[1];
  const versionRaw = /const VERSION = (\d+)/.exec(source)?.[1];
  const framePrefix = /name=\{`([^`$]+)\$\{instanceId\}`\}/.exec(source)?.[1];
  const apiSetBody = /const API_PATHS = new Set\(\[([^\]]+)\]\)/.exec(source)?.[1] ?? '';
  const apiPaths = [...apiSetBody.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
  return {
    channel,
    version: versionRaw !== undefined ? Number(versionRaw) : undefined,
    framePrefix,
    apiPaths,
  };
}

/**
 * Assert host viewer protocol constants match the vendored ui-chat copy.
 * @param {string} viewerSource
 * @param {string} vendorSource
 */
function assertProtocolConstantsInSync(viewerSource, vendorSource) {
  const viewer = parseViewerProtocol(viewerSource);
  const vendor = parseVendorOpenUiFrame(vendorSource);
  assert.ok(viewer.channel, 'viewer protocol.ts must define WHALE_CHANNEL');
  assert.ok(Number.isInteger(viewer.version), 'viewer protocol.ts must define integer WHALE_VERSION');
  assert.ok(viewer.framePrefix, 'viewer protocol.ts must define WHALE_FRAME_PREFIX');
  assert.ok(viewer.apiPaths.length > 0, 'viewer protocol.ts must define ResourcePath');

  assert.equal(vendor.channel, viewer.channel, 'OpenUiFrame CHANNEL must match WHALE_CHANNEL');
  assert.equal(vendor.version, viewer.version, 'OpenUiFrame VERSION must match WHALE_VERSION');
  assert.equal(vendor.framePrefix, viewer.framePrefix, 'OpenUiFrame iframe name prefix must match WHALE_FRAME_PREFIX');
  assert.deepEqual(vendor.apiPaths, viewer.apiPaths, 'OpenUiFrame API_PATHS must match ResourcePath');
}

test('src/whale-ui/viewer/protocol.ts stays in sync with vendor ui-chat OpenUiFrame.tsx', () => {
  const viewerSource = readFileSync(new URL('../src/whale-ui/viewer/protocol.ts', import.meta.url), 'utf8');
  const vendorSource = readFileSync(
    new URL('../vendor/deepseek-harness/packages/client/ui-chat/src/client/chat/OpenUiFrame.tsx', import.meta.url),
    'utf8',
  );
  assertProtocolConstantsInSync(viewerSource, vendorSource);
});

test('assertProtocolConstantsInSync catches channel, version, frame prefix, and API path drift', () => {
  const viewer = [
    "export const WHALE_CHANNEL = 'whale-ui' as const;",
    'export const WHALE_VERSION = 2 as const;',
    "export const WHALE_FRAME_PREFIX = 'whale-ui:';",
    "export type ResourcePath = '/api/wiki' | '/api/image-search';",
  ].join('\n');
  const matchingVendor = [
    "const CHANNEL = 'whale-ui'",
    'const VERSION = 2',
    "const API_PATHS = new Set(['/api/wiki', '/api/image-search'])",
    'const node = <iframe name={`whale-ui:${instanceId}`} />',
  ].join('\n');
  assert.doesNotThrow(() => assertProtocolConstantsInSync(viewer, matchingVendor));

  assert.throws(
    () => assertProtocolConstantsInSync(viewer, matchingVendor.replace('VERSION = 2', 'VERSION = 3')),
    /VERSION must match WHALE_VERSION/,
  );
  assert.throws(
    () => assertProtocolConstantsInSync(viewer, matchingVendor.replace("CHANNEL = 'whale-ui'", "CHANNEL = 'openui'")),
    /CHANNEL must match WHALE_CHANNEL/,
  );
  assert.throws(
    () => assertProtocolConstantsInSync(viewer, matchingVendor.replace('whale-ui:${instanceId}', 'openui:${instanceId}')),
    /prefix must match WHALE_FRAME_PREFIX/,
  );
  assert.throws(
    () => assertProtocolConstantsInSync(viewer, matchingVendor.replace("'/api/image-search'", "'/api/other'")),
    /API_PATHS must match ResourcePath/,
  );
});
