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
  const actionLine = /export type WhaleActionName = ([^;\n]+)/.exec(source)?.[1] ?? '';
  const actionNames = [...actionLine.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
  const hasContextMessage = /\btype\s*:\s*['"]context['"]/.test(source);
  const hasStatePatchMessage = /\btype\s*:\s*['"]state-patch['"]/.test(source);
  const hasCapabilitiesType = /export\s+(?:type|interface)\s+WhaleCapabilities\b/.test(source);
  return {
    channel,
    version: versionRaw !== undefined ? Number(versionRaw) : undefined,
    framePrefix,
    apiPaths,
    actionNames,
    hasContextMessage,
    hasStatePatchMessage,
    hasCapabilitiesType,
  };
}

/**
 * Parse mirrored wire protocol constants from vendored `ui-chat/src/client/chat/WhaleUiFrame.tsx`.
 * @param {string} source
 */
function parseVendorWhaleUiFrame(source) {
  const channel = /const CHANNEL = '([^']+)'/.exec(source)?.[1];
  const versionRaw = /const VERSION = (\d+)/.exec(source)?.[1];
  const framePrefix = /name=\{`([^`$]+)\$\{instanceId\}`\}/.exec(source)?.[1];
  const apiSetBody = /const API_PATHS = new Set\(\[([^\]]+)\]\)/.exec(source)?.[1] ?? '';
  const apiPaths = [...apiSetBody.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
  const bundleSetBody = /const BUNDLES = new Set\(\[([^\]]+)\]\)/.exec(source)?.[1] ?? '';
  const bundles = [...bundleSetBody.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
  const sendsContext = /\bpost\(\s*['"]context['"]|\btype\s*:\s*['"]context['"]/.test(source);
  const sendsCapabilities = /\bcapabilities\b/.test(source);
  return {
    channel,
    version: versionRaw !== undefined ? Number(versionRaw) : undefined,
    framePrefix,
    apiPaths,
    bundles,
    sendsContext,
    sendsCapabilities,
  };
}

/**
 * Parse bundle allowlist from `src/main/whale-ui.js`.
 * @param {string} source
 */
function parseMainBundles(source) {
  const body = /const WHALE_BUNDLES = new Set\(\[([^\]]+)\]\)/.exec(source)?.[1] ?? '';
  return [...body.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
}

/**
 * Parse protocol constants and bundle allowlist from `mobile/web/app/whale-ui.js`.
 * @param {string} source
 */
function parseMobileWebBridge(source) {
  const channel = /const WHALE_CHANNEL = '([^']+)'/.exec(source)?.[1];
  const versionRaw = /const WHALE_VERSION = (\d+)/.exec(source)?.[1];
  const framePrefix = /const WHALE_FRAME_PREFIX = '([^']+)'/.exec(source)?.[1];
  const bundleBody = /const ALLOWED_WHALE_BUNDLES = new Set\(\[([\s\S]*?)\]\)/.exec(source)?.[1] ?? '';
  const bundles = [...bundleBody.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
  const sendsContext = /\btype\s*:\s*['"]context['"]/.test(source);
  const sendsCapabilities = /\bcapabilities\s*:/.test(source);
  return {
    channel,
    version: versionRaw !== undefined ? Number(versionRaw) : undefined,
    framePrefix,
    bundles,
    sendsContext,
    sendsCapabilities,
  };
}

/**
 * Parse context hot-update and capabilities handshake signals from Android `NativeWhaleUiCard.kt`.
 * @param {string} cardSource
 */
function parseAndroidCard(cardSource) {
  const sendsContext = /"type"\s+to\s+"context"/.test(cardSource);
  const sendsCapabilities = /"capabilities"\s+to\b/.test(cardSource);
  return { sendsContext, sendsCapabilities };
}

/**
 * Parse bundle allowlist and bootstrap protocol constants from Android `WhaleUiCache.kt` & `NativeWhaleUiBridge.kt`.
 * @param {string} cacheSource
 * @param {string} bridgeSource
 */
function parseAndroidBridge(cacheSource, bridgeSource) {
  const bundleBody = /ALLOWED_WHALE_BUNDLES = setOf\(([\s\S]*?)\)/.exec(cacheSource)?.[1] ?? '';
  const bundles = [...bundleBody.matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
  const framePrefix = /window\.name = "([^"]+)" \+ instanceId/.exec(cacheSource)?.[1];
  const channel = /parsed\.string\("channel"\) != "([^"]+)"/.exec(bridgeSource)?.[1];
  const versionRaw = /"version" to (\d+)/.exec(bridgeSource)?.[1];
  return {
    channel,
    version: versionRaw !== undefined ? Number(versionRaw) : undefined,
    framePrefix,
    bundles,
  };
}

/**
 * Parse mirrored WhaleActionName union from vendored `ui-chat/src/client/chat/whale-ui.ts`.
 * @param {string} source
 */
function parseVendorWhaleActionNames(source) {
  const actionLine = /export type WhaleActionName = ([^;\n]+)/.exec(source)?.[1] ?? '';
  return [...actionLine.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
}

/**
 * Assert host viewer protocol constants match the vendored ui-chat copy.
 * @param {string} viewerSource
 * @param {string} vendorSource
 * @param {string} [vendorTypesSource]
 */
function assertProtocolConstantsInSync(viewerSource, vendorSource, vendorTypesSource) {
  const viewer = parseViewerProtocol(viewerSource);
  const vendor = parseVendorWhaleUiFrame(vendorSource);
  assert.ok(viewer.channel, 'viewer protocol.ts must define WHALE_CHANNEL');
  assert.ok(Number.isInteger(viewer.version), 'viewer protocol.ts must define integer WHALE_VERSION');
  assert.ok(viewer.framePrefix, 'viewer protocol.ts must define WHALE_FRAME_PREFIX');
  assert.ok(viewer.apiPaths.length > 0, 'viewer protocol.ts must define ResourcePath');

  assert.equal(vendor.channel, viewer.channel, 'WhaleUiFrame CHANNEL must match WHALE_CHANNEL');
  assert.equal(vendor.version, viewer.version, 'WhaleUiFrame VERSION must match WHALE_VERSION');
  assert.equal(vendor.framePrefix, viewer.framePrefix, 'WhaleUiFrame iframe name prefix must match WHALE_FRAME_PREFIX');
  assert.deepEqual(vendor.apiPaths, viewer.apiPaths, 'WhaleUiFrame API_PATHS must match ResourcePath');
  if (vendorTypesSource !== undefined) {
    assert.ok(viewer.actionNames.length > 0, 'viewer protocol.ts must define WhaleActionName');
    assert.deepEqual(
      parseVendorWhaleActionNames(vendorTypesSource),
      viewer.actionNames,
      'ui-chat whale-ui.ts WhaleActionName must match viewer protocol.ts',
    );
  }
}

/**
 * Assert context hot-updates, state-patch, and capabilities handshake stay in sync across all 4 platforms.
 * @param {{ viewerSource: string, vendorSource: string, mobileWebSource: string, androidCardSource: string }} sources
 */
function assertContextAndCapabilitiesInSync({ viewerSource, vendorSource, mobileWebSource, androidCardSource }) {
  const viewer = parseViewerProtocol(viewerSource);
  const vendor = parseVendorWhaleUiFrame(vendorSource);
  const mobileWeb = parseMobileWebBridge(mobileWebSource);
  const androidCard = parseAndroidCard(androidCardSource);

  assert.ok(viewer.hasContextMessage, "viewer protocol.ts must define 'context' HostMessage");
  assert.ok(viewer.hasStatePatchMessage, "viewer protocol.ts must define 'state-patch' HostMessage");
  assert.ok(viewer.hasCapabilitiesType, 'viewer protocol.ts must define WhaleCapabilities');

  assert.ok(vendor.sendsContext, "Desktop WhaleUiFrame.tsx must send 'context' messages");
  assert.ok(vendor.sendsCapabilities, 'Desktop WhaleUiFrame.tsx must include capabilities');

  assert.ok(mobileWeb.sendsContext, "Mobile Web whale-ui.js must send 'context' messages");
  assert.ok(mobileWeb.sendsCapabilities, 'Mobile Web whale-ui.js must include capabilities');

  assert.ok(androidCard.sendsContext, "Android NativeWhaleUiCard.kt must send 'context' messages");
  assert.ok(androidCard.sendsCapabilities, 'Android NativeWhaleUiCard.kt must include capabilities');
}

test('src/whale-ui/viewer/protocol.ts stays in sync across Desktop, Mobile Web, and Android', () => {
  const viewerSource = readFileSync(new URL('../src/whale-ui/viewer/protocol.ts', import.meta.url), 'utf8');
  const vendorSource = readFileSync(
    new URL('../vendor/deepseek-harness/packages/client/ui-chat/src/client/chat/WhaleUiFrame.tsx', import.meta.url),
    'utf8',
  );
  const vendorTypesSource = readFileSync(
    new URL('../vendor/deepseek-harness/packages/client/ui-chat/src/client/chat/whale-ui.ts', import.meta.url),
    'utf8',
  );
  const mainSource = readFileSync(new URL('../src/main/whale-ui.js', import.meta.url), 'utf8');
  const mobileWebSource = readFileSync(new URL('../mobile/web/app/whale-ui.js', import.meta.url), 'utf8');
  const androidCacheSource = readFileSync(
    new URL('../mobile/android/app/src/main/java/ai/deepseek/harness/mobile/ui/WhaleUiCache.kt', import.meta.url),
    'utf8',
  );
  const androidBridgeSource = readFileSync(
    new URL('../mobile/android/app/src/main/java/ai/deepseek/harness/mobile/ui/NativeWhaleUiBridge.kt', import.meta.url),
    'utf8',
  );
  const androidCardSource = readFileSync(
    new URL('../mobile/android/app/src/main/java/ai/deepseek/harness/mobile/ui/NativeWhaleUiCard.kt', import.meta.url),
    'utf8',
  );

  assertProtocolConstantsInSync(viewerSource, vendorSource, vendorTypesSource);

  const viewer = parseViewerProtocol(viewerSource);
  const vendor = parseVendorWhaleUiFrame(vendorSource);
  const mainBundles = parseMainBundles(mainSource);
  const mobileWeb = parseMobileWebBridge(mobileWebSource);
  const android = parseAndroidBridge(androidCacheSource, androidBridgeSource);

  assert.ok(mainBundles.length > 0, 'src/main/whale-ui.js must define WHALE_BUNDLES');
  assert.deepEqual(vendor.bundles, mainBundles, 'WhaleUiFrame BUNDLES must match src/main/whale-ui.js WHALE_BUNDLES');
  assert.deepEqual(mobileWeb.bundles, mainBundles, 'mobile/web/app/whale-ui.js ALLOWED_WHALE_BUNDLES must match main');
  assert.deepEqual(android.bundles, mainBundles, 'Android ALLOWED_WHALE_BUNDLES must match main');

  assert.equal(mobileWeb.channel, viewer.channel, 'Mobile Web WHALE_CHANNEL must match protocol.ts');
  assert.equal(mobileWeb.version, viewer.version, 'Mobile Web WHALE_VERSION must match protocol.ts');
  assert.equal(mobileWeb.framePrefix, viewer.framePrefix, 'Mobile Web WHALE_FRAME_PREFIX must match protocol.ts');

  assert.equal(android.channel, viewer.channel, 'Android channel must match protocol.ts');
  assert.equal(android.version, viewer.version, 'Android version must match protocol.ts');
  assert.equal(android.framePrefix, viewer.framePrefix, 'Android bootstrap window.name prefix must match protocol.ts');

  assertContextAndCapabilitiesInSync({
    viewerSource,
    vendorSource,
    mobileWebSource,
    androidCardSource,
  });
});

test('assertProtocolConstantsInSync catches channel, version, frame prefix, and API path drift', () => {
  const viewer = [
    "export const WHALE_CHANNEL = 'whale-ui' as const;",
    'export const WHALE_VERSION = 2 as const;',
    "export const WHALE_FRAME_PREFIX = 'whale-ui:';",
    "export type ResourcePath = '/api/wiki' | '/api/image-search';",
    "export type WhaleActionName = 'assistant' | 'open-url' | 'clipboard' | 'download' | 'open-file';",
  ].join('\n');
  const matchingVendor = [
    "const CHANNEL = 'whale-ui'",
    'const VERSION = 2',
    "const API_PATHS = new Set(['/api/wiki', '/api/image-search'])",
    "const BUNDLES = new Set(['mermaid.js'])",
    'const node = <iframe name={`whale-ui:${instanceId}`} />',
  ].join('\n');
  const matchingVendorTypes = "export type WhaleActionName = 'assistant' | 'open-url' | 'clipboard' | 'download' | 'open-file'";
  assert.doesNotThrow(() => assertProtocolConstantsInSync(viewer, matchingVendor, matchingVendorTypes));

  assert.throws(
    () => assertProtocolConstantsInSync(viewer, matchingVendor, "export type WhaleActionName = 'assistant' | 'open-url' | 'clipboard' | 'download'"),
    /WhaleActionName must match/,
  );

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

test('assertContextAndCapabilitiesInSync catches missing context, state-patch, or capabilities across all 4 platforms', () => {
  const valid = {
    viewerSource: [
      'export type WhaleCapabilities = { actions?: string[]; resources?: string[]; offline?: boolean };',
      "| { type: 'context'; capabilities?: WhaleCapabilities }",
      "| { type: 'state-patch'; patch: Record<string, unknown> }",
    ].join('\n'),
    vendorSource: "post('context', { theme, locale, panel, capabilities })",
    mobileWebSource: "postWhaleUiMessage(entry, { type: 'context', capabilities: buildWhaleUiCapabilities() })",
    androidCardSource: 'obj("type" to "context", "capabilities" to capabilities)',
  };
  assert.doesNotThrow(() => assertContextAndCapabilitiesInSync(valid));

  assert.throws(
    () => assertContextAndCapabilitiesInSync({ ...valid, viewerSource: valid.viewerSource.replace("'context'", "'render'") }),
    /must define 'context' HostMessage/,
  );
  assert.throws(
    () => assertContextAndCapabilitiesInSync({ ...valid, viewerSource: valid.viewerSource.replace("'state-patch'", "'state'") }),
    /must define 'state-patch' HostMessage/,
  );
  assert.throws(
    () => assertContextAndCapabilitiesInSync({ ...valid, viewerSource: valid.viewerSource.replace('export type WhaleCapabilities', 'type Other') }),
    /must define WhaleCapabilities/,
  );
  assert.throws(
    () => assertContextAndCapabilitiesInSync({ ...valid, vendorSource: "post('render', { capabilities })" }),
    /Desktop WhaleUiFrame\.tsx must send 'context'/,
  );
  assert.throws(
    () => assertContextAndCapabilitiesInSync({ ...valid, vendorSource: "post('context', { theme })" }),
    /Desktop WhaleUiFrame\.tsx must include capabilities/,
  );
  assert.throws(
    () => assertContextAndCapabilitiesInSync({ ...valid, mobileWebSource: "postWhaleUiMessage(entry, { type: 'render', capabilities: {} })" }),
    /Mobile Web whale-ui\.js must send 'context'/,
  );
  assert.throws(
    () => assertContextAndCapabilitiesInSync({ ...valid, mobileWebSource: "postWhaleUiMessage(entry, { type: 'context' })" }),
    /Mobile Web whale-ui\.js must include capabilities/,
  );
  assert.throws(
    () => assertContextAndCapabilitiesInSync({ ...valid, androidCardSource: 'obj("type" to "render", "capabilities" to capabilities)' }),
    /Android NativeWhaleUiCard\.kt must send 'context'/,
  );
  assert.throws(
    () => assertContextAndCapabilitiesInSync({ ...valid, androidCardSource: 'obj("type" to "context")' }),
    /Android NativeWhaleUiCard\.kt must include capabilities/,
  );
});
