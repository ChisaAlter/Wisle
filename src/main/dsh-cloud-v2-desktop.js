'use strict';

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const {
  applyPreparedPluginOverlays,
  resolveHarnessPeerDirectories,
  stageDesktopPluginRuntime,
  stageDesktopPluginRuntimeAsync,
} = require('./desktop-plugin-runtime');
const { tryGetDesktopDshHome } = require('../shared/dsh-home');
const { removeLinkOrDir } = require('./desktop-plugin-link');
const { STAGE_STAMP_FILENAME } = require('./desktop-plugin-stamp');
const {
  createAliasFilter,
  createOverlayInstaller,
  resolveProjectSourceDir,
} = require('./desktop-plugin-installer');

const DSH_CLOUD_V2_PACKAGE = 'dsh-cloud-v2';
const DSH_CLOUD_V2_ENTRIES = ['package.json', 'lib', 'cordis.patch.yml', 'README.md'];
const DSH_CLOUD_V2_LINKED_ENTRIES = ['client'];
const DSH_CLOUD_V2_KEEP_ENTRIES = new Set([
  'runtime',
  'desktop-dsh-cloud-v2.patch.yml',
  STAGE_STAMP_FILENAME,
]);
const DSH_CLOUD_V2_INSERT_ID = 'dsh-cloud-v2';
const DSH_CLOUD_V2_ALIASES = [DSH_CLOUD_V2_PACKAGE, 'dshcloudv2'];
const DSH_CLOUD_V2_BEGIN = '# --- dshd-gui-dsh-cloud-v2 ---';
const DSH_CLOUD_V2_END = '# --- end dshd-gui-dsh-cloud-v2 ---';
const DSH_CLOUD_V2_OVERLAY_FILENAME = 'desktop-dsh-cloud-v2.patch.yml';

/** @param {string} destDir */
function removeLegacyDesktopArtifacts(destDir) {
  let info;
  try {
    info = fs.lstatSync(destDir);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT') return;
    throw error;
  }
  if (info.isSymbolicLink()) {
    fs.unlinkSync(destDir);
    return;
  }
  if (!info.isDirectory()) return;
  for (const name of fs.readdirSync(destDir)) {
    if (!DSH_CLOUD_V2_KEEP_ENTRIES.has(name)) {
      removeLinkOrDir(path.join(destDir, name));
    }
  }
}

/** @param {Record<string, any>} ctx */
function cloudV2StagingParams(ctx) {
  return {
    packageName: DSH_CLOUD_V2_PACKAGE,
    sourceDir: ctx.sourceDir,
    profileDir: ctx.profileDir,
    harnessRoot: ctx.resolvedHarness,
    manifest: ctx.manifest,
    entries: DSH_CLOUD_V2_ENTRIES,
    linkedEntries: DSH_CLOUD_V2_LINKED_ENTRIES,
    label: 'CloudV2',
    linkPeers: ctx.harnessReady,
  };
}

const dshCloudV2Installer = createOverlayInstaller({
  packageName: DSH_CLOUD_V2_PACKAGE,
  overlayFilename: DSH_CLOUD_V2_OVERLAY_FILENAME,
  label: 'CloudV2',
  resolveSourceDir: () => resolveProjectSourceDir('vendor', DSH_CLOUD_V2_PACKAGE),
  legacyBlock: { begin: DSH_CLOUD_V2_BEGIN, end: DSH_CLOUD_V2_END },
  isDisabled: (options) => options.enabled === false,
  formatDisabledResult: ({ sourceDir, patchFile, patchChanged }) => ({
    ok: true,
    added: false,
    disabled: true,
    sourceDir,
    patchFile,
    patchChanged,
  }),
  runtimeStaging: {
    packageName: DSH_CLOUD_V2_PACKAGE,
    entries: DSH_CLOUD_V2_ENTRIES,
    linkedEntries: DSH_CLOUD_V2_LINKED_ENTRIES,
    label: 'CloudV2',
  },
  beforeLink: ({ destDir }) => removeLegacyDesktopArtifacts(destDir),
  stageRuntime: (ctx) => stageDesktopPluginRuntime(cloudV2StagingParams(ctx)),
  stageRuntimeAsync: (ctx) => stageDesktopPluginRuntimeAsync(cloudV2StagingParams(ctx)),
  renderOverlay: () => [
    '# Desktop-managed overlay passed to EVERY start (full and skip) via',
    '# --patch: only the built-in dsh-cloud-v2 insert, never the profile user layer.',
    '# Regenerated on every start; do not edit.',
    '- insert:',
    `    - id: ${DSH_CLOUD_V2_INSERT_ID}`,
    `      name: ${JSON.stringify(DSH_CLOUD_V2_PACKAGE)}`,
    '',
  ].join('\n'),
  formatResult: ({ existed, sourceDir, runtimeDir, patchFile, overlayFile, patchChanged, peersHarnessRoot }) => ({
    ok: true,
    added: !existed,
    sourceDir,
    runtimeDir,
    href: pathToFileURL(runtimeDir).href,
    patchFile,
    overlayFile,
    patchChanged,
    peersHarnessRoot,
  }),
});

/**
 * @param {{ sourceDir?: string, profileDir?: string, harnessRoot?: string, enabled?: boolean }} [options]
 */
function ensureDesktopDshCloudV2(options = {}) {
  return /** @type {any} */ (dshCloudV2Installer.ensure(options));
}

/**
 * @param {{ sourceDir?: string, profileDir?: string, harnessRoot?: string, enabled?: boolean }} [options]
 */
async function ensureDesktopDshCloudV2Async(options = {}) {
  return /** @type {any} */ (await dshCloudV2Installer.ensureAsync(options));
}

const withoutDshCloudV2Aliases = createAliasFilter(DSH_CLOUD_V2_ALIASES);

/**
 * Verify packaged `resources/vendor/dsh-cloud-v2` ships its client bundle
 * and resolves every peer inside `harnessDest`.
 * @param {{ resources: string, harnessDest: string }} opts
 */
function assertPackagedDshCloudV2({ resources, harnessDest }) {
  const packagedCloudV2 = path.join(resources, 'vendor', DSH_CLOUD_V2_PACKAGE);
  if (!fs.existsSync(path.join(packagedCloudV2, 'client', 'client.js'))) {
    throw new Error('packaged dsh-cloud-v2 is missing client/client.js');
  }
  resolveHarnessPeerDirectories(
    harnessDest,
    JSON.parse(fs.readFileSync(path.join(packagedCloudV2, 'package.json'), 'utf8')),
    { label: 'CloudV2' },
  );
}

/**
 * Inspect `<dshHome>/cloud-v2-placement/leases.sqlite` read-only for any
 * non-`ACTIVE` (locked, frozen, shadow, handed-off, or remote-owned) rows.
 * Never throws: read failures are surfaced in `error` so callers can warn
 * instead of silently dropping write protection.
 * @param {string | null | undefined} dshHome
 * @returns {{ exists: boolean, protectedCount: number | null, error: string | null }}
 */
function inspectProtectedPlacementRecords(dshHome) {
  if (!dshHome || typeof dshHome !== 'string') {
    return { exists: false, protectedCount: 0, error: null };
  }
  const dbPath = path.join(dshHome, 'cloud-v2-placement', 'leases.sqlite');
  if (!fs.existsSync(dbPath)) {
    return { exists: false, protectedCount: 0, error: null };
  }
  /** @type {import('node:sqlite').DatabaseSync | null} */
  let db = null;
  try {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(dbPath, { readOnly: true });
    const hasOwners = db.prepare(
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'owners'",
    ).get();
    if (!hasOwners) {
      return { exists: true, protectedCount: 0, error: null };
    }
    const row = db.prepare("SELECT COUNT(*) AS count FROM owners WHERE state <> 'ACTIVE'").get();
    return { exists: true, protectedCount: Number(row?.count || 0), error: null };
  } catch (error) {
    return {
      exists: true,
      protectedCount: null,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    try { db?.close(); } catch { /* ignore close error */ }
  }
}

/** @param {string} filePath */
function overlayMatchKey(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Reconcile post-extract `prepareCloudV2Plugin` outcome against `options.patchFiles`:
 * - On success with `overlayFile`, append without duplicates.
 * - On failure (`ok === false`), prune any invalid `removeOverlayFile` from active
 *   `patchFiles` so boot cannot crash on a broken overlay, and emit an explicit
 *   warning log whenever `cloud-v2-placement/leases.sqlite` contains locked or
 *   transferred rows (or cannot be read).
 * @param {Record<string, any>} options
 * @param {Record<string, any> | null | undefined} result
 * @param {{ dshHome?: string | null, log?: (line: string, source?: string) => void }} [context]
 * @returns {Record<string, any>}
 */
function applyCloudV2OverlayResult(options, result, context = {}) {
  if (!result) return options;
  const currentPatches = Array.isArray(options.patchFiles) ? options.patchFiles : [];
  if (result.ok === false) {
    let next = options;
    if (result.removeOverlayFile) {
      const targetKey = overlayMatchKey(result.removeOverlayFile);
      const filtered = currentPatches.filter((/** @type {unknown} */ entry) => (
        typeof entry !== 'string' || overlayMatchKey(entry) !== targetKey
      ));
      if (filtered.length !== currentPatches.length) {
        next = { ...next, patchFiles: filtered };
      }
    }
    const placement = inspectProtectedPlacementRecords(context.dshHome);
    const prunedNote = result.removeOverlayFile ? '，已从本次启动移除无效 overlay' : '';
    if (placement.error) {
      context.log?.(
        `警告：dsh-cloud-v2 启动阶段准备失败${prunedNote}；检测到 cloud-v2-placement/leases.sqlite 但无法读取（${placement.error}），写入保护状态未知，已降级启动。`,
        'error',
      );
    } else if ((placement.protectedCount || 0) > 0) {
      context.log?.(
        `警告：dsh-cloud-v2 启动阶段准备失败${prunedNote}；检测到 ${placement.protectedCount} 条锁定或已迁出云端的 placement 记录，本次启动的写入保护已降级。`,
        'error',
      );
    }
    return next;
  }
  const overlayFile = result.overlayFile;
  if (overlayFile && !currentPatches.includes(overlayFile)) {
    return { ...options, patchFiles: [...currentPatches, overlayFile] };
  }
  return options;
}

/**
 * Run built-in post-extract overlay preparers alongside `prepareCloudV2Plugin`,
 * pruning any invalid `dsh-cloud-v2` overlay and warning if protected placement
 * records exist on failure.
 * @param {Record<string, any>} options
 * @param {{ harnessRoot: string | undefined, isCurrent: () => boolean, cancelledError: () => Error, log?: (line: string, source?: string) => void }} context
 * @returns {Promise<Record<string, any>>}
 */
async function prepareStartPluginOverlays(options, { harnessRoot, isCurrent, cancelledError, log }) {
  const [withBuiltins, cloudV2Result] = await Promise.all([
    applyPreparedPluginOverlays(options, { harnessRoot, isCurrent, cancelledError }),
    typeof options?.prepareCloudV2Plugin === 'function' ? options.prepareCloudV2Plugin({ harnessRoot }) : null,
  ]);
  if (!isCurrent()) throw cancelledError();
  return applyCloudV2OverlayResult(withBuiltins, cloudV2Result, {
    dshHome: options?.dshHome || tryGetDesktopDshHome(),
    log: (line, source) => log?.(line, source || 'app'),
  });
}

module.exports = {
  DSH_CLOUD_V2_PACKAGE,
  DSH_CLOUD_V2_INSERT_ID,
  DSH_CLOUD_V2_BEGIN,
  DSH_CLOUD_V2_END,
  DSH_CLOUD_V2_ALIASES,
  DSH_CLOUD_V2_OVERLAY_FILENAME,
  withoutDshCloudV2Aliases,
  ensureDesktopDshCloudV2,
  ensureDesktopDshCloudV2Async,
  assertPackagedDshCloudV2,
  inspectProtectedPlacementRecords,
  applyCloudV2OverlayResult,
  prepareStartPluginOverlays,
};
