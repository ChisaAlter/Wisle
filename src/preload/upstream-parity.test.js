'use strict';

/**
 * Upstream Desktop Contract-Parity Guard.
 *
 * Inspects the vendored `deepseek-harness` desktop contract (`ipc.ts`,
 * `preload-app.ts`, and `packages/bundle/web-app/cordis.patch.yml`) and asserts
 * that every upstream `DshDesktopProductApi` member, exposed preload global,
 * and `profileContext`-gated bundle row is either:
 *   1. Implemented by Wisle (verified against the real preload / overlays), OR
 *   2. Listed in a documented intentional-divergence allowlist.
 *
 * When a future vendored DSH upgrade introduces a new desktop bridge or
 * desktop-gated bundle row, this test fails in CI until Wisle either ports it
 * or explicitly documents why it is omitted.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const UPSTREAM_IPC_PATH = path.join(REPO_ROOT, 'vendor', 'deepseek-harness', 'apps', 'desktop', 'src', 'ipc.ts');
const UPSTREAM_PRELOAD_PATH = path.join(REPO_ROOT, 'vendor', 'deepseek-harness', 'apps', 'desktop', 'src', 'preload-app.ts');
const UPSTREAM_BUNDLE_PATCH_PATH = path.join(REPO_ROOT, 'vendor', 'deepseek-harness', 'packages', 'bundle', 'web-app', 'cordis.patch.yml');

/**
 * Documented intentional divergences between upstream `apps/desktop` and Wisle.
 * Every entry MUST explain why Wisle intentionally omits or replaces it.
 */
const INTENTIONAL_DIVERGENCE_ALLOWLIST = Object.freeze({
  // Sub-members of `DshDesktopProductApi` that Wisle intentionally omits.
  dshDesktopMembers: Object.freeze({
    textures: 'Shared textures require the native DSH compositor and its frame transport. Wisle uses the Web renderer.',
  }),
  // `contextBridge.exposeInMainWorld(...)` globals in upstream `preload-app.ts`
  // that Wisle intentionally omits because it provides its own shell workflows.
  preloadGlobals: Object.freeze({
    dshOnboarding: 'Wisle owns its own welcome onboarding flow and sets dshDesktop.onboarding = false.',
    __DSH_DIRECTORY_PICKER__: 'Wisle owns workspace directory selection via shell.pickWorkspaceDirectory.',
    dshDesktopBoot: 'Wisle owns its own boot surface (role === "boot") rather than dsh-app://boot.',
  }),
  // `profileContext`-gated rows in `packages/bundle/web-app/cordis.patch.yml`
  // that Wisle intentionally keeps disabled under `profiles/web`.
  bundleDesktopGatedRows: Object.freeze({
    'desktop-product-telemetry': 'Wisle intentionally omits upstream OTEL product telemetry.',
    'product-analytics': 'Wisle intentionally omits upstream product analytics.',
  }),
});

/**
 * Map of desktop-gated bundle rows that Wisle enables via desktop-managed
 * `--patch` overlays (and the source module that generates each overlay).
 */
const WISLE_OVERLAY_HANDLED_ROWS = Object.freeze({
  'workspace-dependencies': 'src/main/office-runtime.js',
  'skill-office': 'src/main/office-runtime.js',
  'ui-sidebar-browser': 'src/main/sidebar-browser-overlay.js',
});

/**
 * Load `src/preload/index.js` in a mocked Electron preload environment for the
 * harness main frame and return every `contextBridge.exposeInMainWorld` value.
 */
function loadHarnessMainFrameExposures() {
  const exposures = {};
  const fakeIpcRenderer = {
    invoke: () => Promise.resolve(undefined),
    send: () => {},
    on: () => {},
    once: () => {},
    removeListener: () => {},
    off: () => {},
  };
  const fakeElectron = {
    contextBridge: {
      exposeInMainWorld(name, value) {
        exposures[name] = value;
      },
    },
    ipcRenderer: fakeIpcRenderer,
    webUtils: { getPathForFile: () => '' },
  };

  const preloadPath = require.resolve('./index.js');
  delete require.cache[preloadPath];
  const originalLoad = Module._load;
  const originalArgv = process.argv;
  const prevMainFrame = Object.getOwnPropertyDescriptor(process, 'isMainFrame');

  process.argv = ['electron', '--dshd-shell-role=harness'];
  Object.defineProperty(process, 'isMainFrame', { configurable: true, value: true });
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') return fakeElectron;
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    require(preloadPath);
  } finally {
    Module._load = originalLoad;
    process.argv = originalArgv;
    if (prevMainFrame) Object.defineProperty(process, 'isMainFrame', prevMainFrame);
    else delete process.isMainFrame;
    delete require.cache[preloadPath];
  }
  return exposures;
}

/**
 * Extract top-level member names (and nested `updates.*` member names) from
 * `export interface DshDesktopProductApi { ... }` in upstream `ipc.ts`.
 * @param {string} source
 * @returns {{ topLevel: string[], updatesMembers: string[] }}
 */
function parseUpstreamDshDesktopApi(source) {
  const start = source.indexOf('export interface DshDesktopProductApi');
  assert.ok(start !== -1, 'upstream ipc.ts must declare export interface DshDesktopProductApi');
  const openBrace = source.indexOf('{', start);
  assert.ok(openBrace !== -1, 'DshDesktopProductApi opening brace not found');

  // Walk balanced braces so nested blocks like `updates: { ... }` are parsed cleanly.
  let depth = 0;
  let end = -1;
  for (let i = openBrace; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) { end = i; break; }
    }
  }
  assert.ok(end > openBrace, 'DshDesktopProductApi closing brace not found');
  const body = source.slice(openBrace + 1, end);

  /** @type {string[]} */
  const topLevel = [];
  /** @type {string[]} */
  const updatesMembers = [];

  let nestedDepth = 0;
  let inUpdatesBlock = false;
  let inBlockComment = false;
  for (const rawLine of body.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (inBlockComment) {
      if (line.includes('*/')) inBlockComment = false;
      continue;
    }
    if (line.startsWith('/*')) {
      if (!line.includes('*/')) inBlockComment = true;
      continue;
    }
    if (!line || line.startsWith('//') || line.startsWith('*')) continue;

    if (nestedDepth === 0) {
      const memberMatch = line.match(/^(?:readonly\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(|:)/);
      if (memberMatch) {
        topLevel.push(memberMatch[1]);
        if (memberMatch[1] === 'updates' && line.includes('{')) {
          inUpdatesBlock = true;
        }
      }
    } else if (nestedDepth === 1 && inUpdatesBlock) {
      const subMatch = line.match(/^(?:readonly\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(|:)/);
      if (subMatch) updatesMembers.push(subMatch[1]);
    }

    for (const ch of line) {
      if (ch === '{') nestedDepth += 1;
      else if (ch === '}') {
        nestedDepth -= 1;
        if (nestedDepth === 0) inUpdatesBlock = false;
      }
    }
  }

  return { topLevel, updatesMembers };
}

/**
 * Extract all global names exposed via `contextBridge.exposeInMainWorld('<name>', ...)`
 * in upstream `preload-app.ts`.
 * @param {string} source
 * @returns {string[]}
 */
function parseUpstreamPreloadGlobals(source) {
  const names = new Set();
  for (const match of source.matchAll(/contextBridge\.exposeInMainWorld\(\s*['"]([^'"]+)['"]/g)) {
    names.add(match[1]);
  }
  return [...names];
}

/**
 * Extract all bundle row IDs in `packages/bundle/web-app/cordis.patch.yml` whose
 * row configuration references `profileContext`.
 * @param {string} source
 * @returns {string[]}
 */
function parseDesktopGatedBundleRows(source) {
  /** @type {string[]} */
  const rows = [];
  let currentId = '';
  let currentMatched = false;
  for (const rawLine of source.split(/\r?\n/)) {
    const idMatch = rawLine.match(/^\s*-\s+id:\s*([A-Za-z0-9_-]+)/);
    if (idMatch) {
      currentId = idMatch[1];
      currentMatched = false;
      continue;
    }
    if (currentId && !currentMatched && rawLine.includes('profileContext')) {
      rows.push(currentId);
      currentMatched = true;
    }
  }
  return rows;
}

test('Wisle harness main-frame dshDesktop implements or explicitly allowlists every upstream DshDesktopProductApi member', () => {
  const ipcSource = fs.readFileSync(UPSTREAM_IPC_PATH, 'utf8');
  const { topLevel, updatesMembers } = parseUpstreamDshDesktopApi(ipcSource);
  assert.ok(topLevel.length >= 7, `expected upstream DshDesktopProductApi members, got ${topLevel.join(', ')}`);

  const exposures = loadHarnessMainFrameExposures();
  const dshDesktop = exposures.dshDesktop;
  assert.ok(dshDesktop && typeof dshDesktop === 'object', 'harness main frame must expose window.dshDesktop');

  const missing = [];
  for (const member of topLevel) {
    const implemented = Object.hasOwn(dshDesktop, member) && dshDesktop[member] !== undefined;
    const allowlisted = Object.hasOwn(INTENTIONAL_DIVERGENCE_ALLOWLIST.dshDesktopMembers, member);
    if (!implemented && !allowlisted) {
      missing.push(member);
    }
  }
  for (const sub of updatesMembers) {
    const fullKey = `updates.${sub}`;
    const implemented = dshDesktop.updates && Object.hasOwn(dshDesktop.updates, sub) && dshDesktop.updates[sub] !== undefined;
    const allowlisted = Object.hasOwn(INTENTIONAL_DIVERGENCE_ALLOWLIST.dshDesktopMembers, fullKey);
    if (!implemented && !allowlisted) {
      missing.push(fullKey);
    }
  }

  assert.deepEqual(
    missing,
    [],
    `Unhandled upstream DshDesktopProductApi members: ${missing.join(', ')}. Implement them in src/preload/index.js or document an intentional divergence.`,
  );

  // Guard against stale allowlist entries or accidental exposure of omitted members.
  assert.equal(dshDesktop.onboarding, false, 'Wisle must keep dshDesktop.onboarding === false');
  assert.equal(typeof dshDesktop.updates?.channels?.get, 'function', 'Wisle must expose dshDesktop.updates.channels.get');
  assert.equal(typeof dshDesktop.updates?.channels?.set, 'function', 'Wisle must expose dshDesktop.updates.channels.set');
  assert.equal(typeof dshDesktop.updates?.channels?.subscribe, 'function', 'Wisle must expose dshDesktop.updates.channels.subscribe');
});

test('Wisle harness main-frame preload implements or explicitly allowlists every upstream preload-app.ts global', () => {
  const preloadSource = fs.readFileSync(UPSTREAM_PRELOAD_PATH, 'utf8');
  const upstreamGlobals = parseUpstreamPreloadGlobals(preloadSource);
  assert.ok(upstreamGlobals.includes('dshDesktop'), 'upstream preload-app.ts must expose dshDesktop');
  assert.ok(upstreamGlobals.includes('__DSH_LOCALE__'), 'upstream preload-app.ts must expose __DSH_LOCALE__');

  const exposures = loadHarnessMainFrameExposures();
  const missing = [];
  for (const globalName of upstreamGlobals) {
    const implemented = Object.hasOwn(exposures, globalName) && exposures[globalName] !== undefined;
    const allowlisted = Object.hasOwn(INTENTIONAL_DIVERGENCE_ALLOWLIST.preloadGlobals, globalName);
    if (!implemented && !allowlisted) {
      missing.push(globalName);
    }
  }

  assert.deepEqual(
    missing,
    [],
    `Unhandled upstream preload-app.ts globals: ${missing.join(', ')}. Expose them in src/preload/index.js or document an intentional divergence.`,
  );

  // Verify Wisle intentionally omits upstream-only onboarding/boot/directory-picker globals.
  for (const omitted of Object.keys(INTENTIONAL_DIVERGENCE_ALLOWLIST.preloadGlobals)) {
    assert.equal(exposures[omitted], undefined, `Wisle must keep ${omitted} omitted`);
  }
});

test('Every profileContext desktop-gated bundle row in cordis.patch.yml is handled by a Wisle --patch overlay or explicitly allowlisted', () => {
  const bundleSource = fs.readFileSync(UPSTREAM_BUNDLE_PATCH_PATH, 'utf8');
  const gatedRows = parseDesktopGatedBundleRows(bundleSource);
  assert.ok(gatedRows.includes('ui-sidebar-browser'), 'cordis.patch.yml must gate ui-sidebar-browser');

  const unhandled = [];
  for (const rowId of gatedRows) {
    if (Object.hasOwn(INTENTIONAL_DIVERGENCE_ALLOWLIST.bundleDesktopGatedRows, rowId)) continue;
    const overlayRelPath = WISLE_OVERLAY_HANDLED_ROWS[rowId];
    if (!overlayRelPath) {
      unhandled.push(rowId);
      continue;
    }
    const overlaySource = fs.readFileSync(path.join(REPO_ROOT, overlayRelPath), 'utf8');
    assert.ok(
      overlaySource.includes(rowId),
      `${overlayRelPath} is registered to handle ${rowId} but does not reference it`,
    );
  }

  assert.deepEqual(
    unhandled,
    [],
    `Unhandled desktop-gated bundle rows in cordis.patch.yml: ${unhandled.join(', ')}. Add a desktop --patch overlay or document an intentional divergence.`,
  );
});
