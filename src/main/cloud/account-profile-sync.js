'use strict';

/**
 * Plane B Opt-In Account Profile & Extensions Sync (`account-profile-sync.js`).
 *
 * - Default OFF, strictly opt-in, completely orthogonal to Plane A `cloudShareEnabled`.
 * - Strictly anchored to verified personal `accountHubSpaceId` (fail-closed if null).
 * - Syncs the 5 OSS-grounded domains across 6 REST endpoints
 *   (`/api/v1/spaces/:hubSpaceId/account-profile/{settings,keybindings,skills,plugins,mcp,routing}`)
 *   with `If-Match` ETag CAS, HTTP 412 conflict retry, and explicit `null` tombstones.
 */

const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteFileSync, removeTreeSync, safeRemoveSync } = require('../../shared/fs-safe');
const { SAFE_SKILL_ID } = require('../workspace-bundle-schema');
const { createCloudError, errorMessageOf, isPlainObject, readFileNoFollowSync } = require('./crypto-envelope');
const {
  MAX_SKILL_FILE_BYTES, PROFILE_SYNC_CONFIG_FILENAME, PROFILE_SYNC_DOMAINS,
  applyBaselineToVersionedMap, buildBaselineFromMerged, buildKeybindingsBaseline,
  cleanStr, collectLocalPluginsDomain, collectLocalSkillsDomain,
  extractPetLedgerGrowthSummary, extractPortableShellSettings, isMachineScopedSettingKey,
  isSafeSkillRelPath, mergeEntryMaps, mergeKeybindingPartitions, mergePetLedgerGrowth,
  normalizeBaselineStore, normalizeKeybindingsDoc, normalizeUniqueStrings,
  parseSafeYaml, parseWallpaperDataUri, readJsonNoFollow, readLocalMcpServersSafe,
  readTierAUiPrefs, resolveLocalEntryTimestamp, sanitizeMcpServerForProfileSync,
  sanitizeRemotePluginsDomain, sanitizeRoutingEntriesMap, scanTextForSecrets,
  stringifySafeYaml, stripMachineScopedNested, toVersionedMapWithBaseline, writeTierAUiPrefs,
} = require('./account-profile-sync-helpers');

const MAX_ETAG_CONFLICT_RETRIES = 2;

/** @param {string} filePath @param {unknown} obj */
function writeJsonPrivate(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  atomicWriteFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
}

/** @param {string} filePath @param {string} text */
function writeTextPrivate(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  atomicWriteFileSync(filePath, text, { encoding: 'utf8', mode: 0o600 });
}

/** @param {Record<string, any> | null | undefined} session @returns {string | null} */
function computeOwnerKey(session) {
  const origin = cleanStr(session?.serverOrigin);
  const userId = cleanStr(session?.userId);
  return origin && userId ? JSON.stringify([origin, userId]) : null;
}

/** @param {unknown} raw @returns {Record<string, boolean>} */
function normalizeDomainsMap(raw) {
  /** @type {Record<string, boolean>} */
  const base = { settings: true, keybindings: true, skills: true, plugins: true, mcp: true, routing: true };
  if (!isPlainObject(raw)) return base;
  for (const domain of PROFILE_SYNC_DOMAINS) if (typeof raw[domain] === 'boolean') base[domain] = raw[domain];
  return base;
}

/** @param {string} filePath */
function loadPersistedProfileSyncState(filePath) {
  const raw = readJsonNoFollow(filePath);
  const rec = isPlainObject(raw) ? raw : {};
  return {
    version: 1,
    enabled: rec.enabled === true,
    ownerKey: cleanStr(rec.ownerKey) || null,
    domains: normalizeDomainsMap(rec.domains),
    ignoredSettings: normalizeUniqueStrings(rec.ignoredSettings),
    ignoredPlugins: normalizeUniqueStrings(rec.ignoredPlugins),
    etags: /** @type {Record<string, string>} */ (isPlainObject(rec.etags) ? { ...rec.etags } : {}),
    tombstones: /** @type {Record<string, Record<string, number>>} */ (isPlainObject(rec.tombstones) ? { ...rec.tombstones } : {}),
    baselineOwnerKey: cleanStr(rec.baselineOwnerKey) || cleanStr(rec.ownerKey) || null,
    lastSyncedBaseline: normalizeBaselineStore(rec.lastSyncedBaseline),
    lastSyncAtMs: Number.isFinite(rec.lastSyncAtMs) ? Math.trunc(Number(rec.lastSyncAtMs)) : 0,
    lastSyncStatus: cleanStr(rec.lastSyncStatus) || 'idle',
    lastError: cleanStr(rec.lastError),
    updatedAtMs: Number.isFinite(rec.updatedAtMs) ? Math.trunc(Number(rec.updatedAtMs)) : 0,
  };
}

/** @param {unknown} raw @returns {Record<string, { value: any, updatedAtMs: number }>} */
function normalizeRemoteEntryMap(raw) {
  if (!isPlainObject(raw)) return {};
  /** @type {Record<string, { value: any, updatedAtMs: number }>} */
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (isPlainObject(v) && Object.prototype.hasOwnProperty.call(v, 'value')) {
      out[k] = { value: v.value, updatedAtMs: Number.isFinite(v.updatedAtMs) ? Number(v.updatedAtMs) : 0 };
    }
  }
  return out;
}

/**
 * Offload inline `data:image/...;base64,...` wallpaper inside `cordisPatch` to
 * `spaceDriveSync` pinned strictly to `accountHubSpaceId`.
 * @param {any} node
 * @param {{ spaceDriveSync: any, accountHubSpaceId: string }} ctx
 * @returns {Promise<any>}
 */
async function offloadWallpapersInTree(node, ctx) {
  if (Array.isArray(node)) {
    const arr = [];
    for (const item of node) arr.push(await offloadWallpapersInTree(item, ctx));
    return arr;
  }
  if (!isPlainObject(node)) return node;
  /** @type {Record<string, any>} */
  const out = {};
  for (const [key, val] of Object.entries(node)) {
    if (key === 'wallpaperImage' && typeof val === 'string') {
      const parsed = parseWallpaperDataUri(val);
      if (parsed) {
        if (!ctx.spaceDriveSync || typeof ctx.spaceDriveSync.uploadArtifact !== 'function') {
          throw createCloudError('WALLPAPER_OFFLOAD_UNAVAILABLE', 'Space Drive sync is required to offload custom wallpaper blobs');
        }
        await ctx.spaceDriveSync.uploadArtifact({
          spaceId: ctx.accountHubSpaceId,
          artifactPath: parsed.artifactPath,
          data: parsed.buffer,
          expectedSha256: parsed.sha256,
        });
        out[key] = {
          kind: 'account-hub-drive',
          spaceId: ctx.accountHubSpaceId,
          artifactPath: parsed.artifactPath,
          sha256: parsed.sha256,
          mimeType: parsed.mimeType,
        };
        continue;
      }
    }
    out[key] = await offloadWallpapersInTree(val, ctx);
  }
  return out;
}

/**
 * Hydrate `account-hub-drive` wallpaper references strictly from verified `accountHubSpaceId`.
 * @param {any} node
 * @param {{ spaceDriveSync: any, accountHubSpaceId: string, userDataDir: string }} ctx
 * @returns {Promise<any>}
 */
async function hydrateWallpapersInTree(node, ctx) {
  if (Array.isArray(node)) {
    const arr = [];
    for (const item of node) arr.push(await hydrateWallpapersInTree(item, ctx));
    return arr;
  }
  if (!isPlainObject(node)) return node;
  /** @type {Record<string, any>} */
  const out = {};
  for (const [key, val] of Object.entries(node)) {
    if (key === 'wallpaperImage' && isPlainObject(val) && val.kind === 'account-hub-drive') {
      if (val.spaceId !== ctx.accountHubSpaceId) {
        throw createCloudError('WALLPAPER_SPACE_MISMATCH', 'Wallpaper Drive reference does not belong to verified Account Hub space');
      }
      const artifactPath = cleanStr(val.artifactPath);
      const sha256 = cleanStr(val.sha256);
      const ext = path.extname(artifactPath).replace(/^\./, '') || 'png';
      if (ctx.spaceDriveSync && typeof ctx.spaceDriveSync.downloadArtifact === 'function' && artifactPath && sha256) {
        const targetFile = path.join(ctx.userDataDir, 'synced-wallpapers', `${sha256}.${ext}`);
        await ctx.spaceDriveSync.downloadArtifact({
          spaceId: ctx.accountHubSpaceId,
          artifactPath,
          targetFile,
          expectedSha256: sha256,
        });
        out[key] = { ...val, localFile: targetFile };
      } else {
        out[key] = val;
      }
      continue;
    }
    out[key] = await hydrateWallpapersInTree(val, ctx);
  }
  return out;
}

/** @param {Record<string, any>} remoteDoc */
function parseRemoteCordisPatch(remoteDoc) {
  if (typeof remoteDoc.cordisPatchYaml === 'string' && remoteDoc.cordisPatchYaml.trim()) {
    return stripMachineScopedNested(parseSafeYaml(remoteDoc.cordisPatchYaml, 'remote cordis.patch.yml'));
  }
  if (remoteDoc.cordisPatch !== undefined && remoteDoc.cordisPatch !== null) {
    const rechecked = parseSafeYaml(stringifySafeYaml(remoteDoc.cordisPatch, 'remote cordisPatch'), 'remote cordisPatch');
    return stripMachineScopedNested(rechecked);
  }
  return null;
}

/** @param {Record<string, any>} rawLocalCfg @param {Record<string, { value: any, updatedAtMs: number }>} mergedShell @param {string[]} ignoredSettings */
function applyMergedShellConfig(rawLocalCfg, mergedShell, ignoredSettings) {
  const nextCfg = { ...(isPlainObject(rawLocalCfg) ? rawLocalCfg : {}) };
  for (const [k, entry] of Object.entries(mergedShell)) {
    if (ignoredSettings.includes(k)) continue;
    if (k !== 'live2dPet' && isMachineScopedSettingKey(k)) continue;
    if (entry.value === null) {
      delete nextCfg[k];
    } else if (k === 'live2dPet' && isPlainObject(entry.value)) {
      const prevPet = isPlainObject(nextCfg.live2dPet) ? nextCfg.live2dPet : {};
      nextCfg.live2dPet = { ...prevPet, ...stripMachineScopedNested(entry.value, 'live2dPet') };
    } else {
      nextCfg[k] = stripMachineScopedNested(entry.value, k);
    }
  }
  return nextCfg;
}

/** @param {string} skillRoot @param {Record<string, any>} files */
function writeInlineSkillFiles(skillRoot, files) {
  const resolvedRoot = path.resolve(skillRoot);
  for (const [relPath, fileObj] of Object.entries(files)) {
    if (!isSafeSkillRelPath(relPath) || !isPlainObject(fileObj) || typeof fileObj.content !== 'string') continue;
    if (Buffer.byteLength(fileObj.content, 'utf8') > MAX_SKILL_FILE_BYTES) continue;
    if (!scanTextForSecrets(fileObj.content).safe) continue;
    const absFile = path.resolve(resolvedRoot, relPath);
    if (!absFile.startsWith(resolvedRoot + path.sep)) continue;
    writeTextPrivate(absFile, fileObj.content);
  }
}

/** @param {string} userDataDir @param {string[]} mergedFavorites @param {string[]} localFavorites @param {string[]} mergedDisabled @param {string[]} localDisabled @param {boolean} changedLocally */
function persistMergedPluginState(userDataDir, mergedFavorites, localFavorites, mergedDisabled, localDisabled, changedLocally) {
  if (mergedFavorites.length !== localFavorites.length || changedLocally) {
    const marketPath = path.join(userDataDir, 'marketplace-state.json');
    const prevMarket = readJsonNoFollow(marketPath) || {};
    writeJsonPrivate(marketPath, {
      ...(isPlainObject(prevMarket) ? prevMarket : {}),
      favorites: mergedFavorites,
      operations: Array.isArray(prevMarket?.operations) ? prevMarket.operations : [],
    });
  }
  if (mergedDisabled.join('\0') !== localDisabled.join('\0')) {
    const cfgPath = path.join(userDataDir, 'config.json');
    const prevCfg = readJsonNoFollow(cfgPath) || {};
    writeJsonPrivate(cfgPath, { ...(isPlainObject(prevCfg) ? prevCfg : {}), disabledPlugins: mergedDisabled });
  }
}

/** @param {string} userDataDir @param {Record<string, { value: any, updatedAtMs: number }>} mergedUi */
function persistMergedUiPrefs(userDataDir, mergedUi) {
  /** @type {Record<string, any>} */
  const nextUiPrefs = {};
  for (const [k, entry] of Object.entries(mergedUi)) {
    if (entry.value !== null) nextUiPrefs[k] = entry.value;
  }
  writeTierAUiPrefs(userDataDir, nextUiPrefs);
}

/** @param {any} localCordis @param {any} remoteCordis */
function mergeCordisPatches(localCordis, remoteCordis) {
  if (remoteCordis === null) return localCordis;
  if (isPlainObject(localCordis) && isPlainObject(remoteCordis)) {
    return { ...localCordis, ...remoteCordis };
  }
  return remoteCordis;
}

/** @param {Record<string, { value: any, updatedAtMs: number }>} map @param {Record<string, number> | undefined} tombstones */
function applyLocalTombstones(map, tombstones) {
  for (const [k, delTs] of Object.entries(tombstones || {})) {
    if (!Object.prototype.hasOwnProperty.call(map, k) && Number.isFinite(delTs)) {
      map[k] = { value: null, updatedAtMs: Number(delTs) };
    }
  }
}

/**
 * Create the Plane B Account Profile & Extensions Sync coordinator.
 * @param {{
 *   userDataDir: string,
 *   getDshHome?: () => string | null,
 *   apiClient: { getAccountProfileDomain: Function, putAccountProfileDomain: Function },
 *   withFreshAuth: <T>(fn: (s: { serverOrigin: string, accessToken: string }) => Promise<T>) => Promise<T>,
 *   spaceDriveSync?: { uploadArtifact?: Function, downloadArtifact?: Function } | null,
 *   getSession: () => { serverOrigin: string, userId: string, accessToken?: string } | null,
 *   getAccountHubSpaceId: () => string | null,
 *   platform?: NodeJS.Platform,
 *   onRoutingSynced?: () => void,
 *   onStateChanged?: () => void,
 *   now?: () => number,
 *   log?: (line: string) => void,
 * }} options
 */
function createAccountProfileSync(options) {
  if (!options || typeof options.userDataDir !== 'string' || !options.userDataDir.trim()) {
    throw createCloudError('VALIDATION_ERROR', 'createAccountProfileSync requires userDataDir');
  }
  const userDataDir = path.resolve(options.userDataDir.trim());
  const configFilePath = path.join(userDataDir, PROFILE_SYNC_CONFIG_FILENAME);
  const platform = options.platform || process.platform;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const log = typeof options.log === 'function' ? options.log : () => {};

  let state = loadPersistedProfileSyncState(configFilePath);
  let syncing = false;
  /** @type {Promise<any> | null} */
  let inFlightSync = null;
  /** @type {Array<{ id: string, source: string }>} */
  let pendingGithubSkills = [];
  /** @type {Array<{ name: string, spec: string, reinstallSpec: string }>} */
  let pendingPluginsToInstall = [];
  /** @type {string[]} */
  let machineScopedMcpIds = [];
  /** @type {Array<{ path: string, reason: string }>} */
  let blockedSecrets = [];

  const resolveDshHome = () => cleanStr(typeof options.getDshHome === 'function' ? options.getDshHome() : '');

  function persistState() {
    state.updatedAtMs = now();
    writeJsonPrivate(configFilePath, state);
  }

  function isEnabledForCurrentSession() {
    const ownerKey = computeOwnerKey(options.getSession());
    return Boolean(ownerKey && state.enabled && state.ownerKey === ownerKey);
  }

  function requireVerifiedHubContext() {
    const session = options.getSession();
    const ownerKey = computeOwnerKey(session);
    if (!session || !ownerKey) {
      throw createCloudError('CLOUD_NOT_SIGNED_IN', 'Sign in to Wisle Cloud before using Account Profile Sync');
    }
    const accountHubSpaceId = cleanStr(options.getAccountHubSpaceId());
    if (!accountHubSpaceId) {
      throw createCloudError('ACCOUNT_HUB_UNAVAILABLE', 'Verified personal Account Hub space is required for Account Profile Sync');
    }
    return { session, ownerKey, accountHubSpaceId };
  }

  function getStatus() {
    const accountHubSpaceId = cleanStr(options.getAccountHubSpaceId());
    const enabled = isEnabledForCurrentSession();
    return {
      enabled,
      syncing,
      accountHubReady: Boolean(accountHubSpaceId),
      domains: { ...state.domains },
      ignoredSettings: [...state.ignoredSettings],
      ignoredPlugins: [...state.ignoredPlugins],
      lastSyncAtMs: enabled ? state.lastSyncAtMs : 0,
      lastSyncStatus: enabled ? state.lastSyncStatus : 'disabled',
      lastError: enabled ? state.lastError : '',
      pendingGithubSkills: [...pendingGithubSkills],
      pendingPluginsToInstall: [...pendingPluginsToInstall],
      machineScopedMcpIds: [...machineScopedMcpIds],
      blockedSecrets: [...blockedSecrets],
    };
  }

  function reconcileAccountSession() {
    const ownerKey = computeOwnerKey(options.getSession());
    if (!ownerKey || (state.ownerKey && state.ownerKey !== ownerKey)) {
      pendingGithubSkills = [];
      pendingPluginsToInstall = [];
      machineScopedMcpIds = [];
      blockedSecrets = [];
    }
  }

  /** @param {string} domain @param {string} key */
  function recordTombstone(domain, key) {
    if (!PROFILE_SYNC_DOMAINS.includes(domain) || !cleanStr(key)) return;
    if (!isPlainObject(state.tombstones[domain])) state.tombstones[domain] = {};
    /** @type {Record<string, number>} */ (state.tombstones[domain])[key.trim()] = now();
    persistState();
  }

  /** @param {string} accountHubSpaceId @param {string} domain */
  async function fetchRemoteDomain(accountHubSpaceId, domain) {
    try {
      const res = await options.withFreshAuth(({ serverOrigin, accessToken }) => options.apiClient.getAccountProfileDomain(
        serverOrigin, accessToken, accountHubSpaceId, domain,
      ));
      const etag = cleanStr(res?.etag) || null;
      const doc = isPlainObject(res?.payload) ? res.payload : (isPlainObject(res) ? res : {});
      return { exists: true, etag, doc };
    } catch (error) {
      if (/** @type {any} */ (error)?.status === 404 || /** @type {any} */ (error)?.code === 'NOT_FOUND') {
        return { exists: false, etag: null, doc: {} };
      }
      throw error;
    }
  }

  /** @param {string} bucket @param {string} ownerKey */
  function getDomainBaseline(bucket, ownerKey) {
    if (!ownerKey || (state.baselineOwnerKey || state.ownerKey) !== ownerKey) return {};
    return state.lastSyncedBaseline[bucket] || {};
  }

  /** @param {string} bucket @param {string} ownerKey @param {Record<string, { hash: string, updatedAtMs: number }>} entries */
  function commitDomainBaseline(bucket, ownerKey, entries) {
    if (!ownerKey) return;
    if (state.baselineOwnerKey && state.baselineOwnerKey !== ownerKey) {
      state.lastSyncedBaseline = {};
      state.etags = {};
    }
    state.baselineOwnerKey = ownerKey;
    state.lastSyncedBaseline[bucket] = entries;
  }

  /**
   * Run a domain sync handler with ETag CAS and bounded HTTP 412 conflict retry.
   * @param {string} accountHubSpaceId
   * @param {string} domain
   * @param {(remoteDoc: Record<string, any>, exists: boolean) => Promise<{ nextDoc: Record<string, any>, shouldPut: boolean, onCommitted?: () => void, summary?: Record<string, any> }>} runMerge
   */
  async function syncDomainWithCas(accountHubSpaceId, domain, runMerge) {
    for (let attempt = 0; attempt <= MAX_ETAG_CONFLICT_RETRIES; attempt += 1) {
      const remote = await fetchRemoteDomain(accountHubSpaceId, domain);
      const outcome = await runMerge(remote.doc, remote.exists);
      if (!outcome.shouldPut) {
        if (remote.etag) state.etags[domain] = remote.etag;
        outcome.onCommitted?.();
        return { ok: true, pushed: false, etag: remote.etag, ...(outcome.summary || {}) };
      }
      try {
        const putRes = await options.withFreshAuth(({ serverOrigin, accessToken }) => options.apiClient.putAccountProfileDomain(
          serverOrigin, accessToken, accountHubSpaceId, domain, outcome.nextDoc,
          { expectedEtag: remote.etag || undefined },
        ));
        const nextEtag = cleanStr(putRes?.etag) || remote.etag;
        if (nextEtag) state.etags[domain] = nextEtag;
        outcome.onCommitted?.();
        return { ok: true, pushed: true, etag: nextEtag, ...(outcome.summary || {}) };
      } catch (error) {
        if (/** @type {any} */ (error)?.status === 412 && attempt < MAX_ETAG_CONFLICT_RETRIES) {
          continue;
        }
        throw error;
      }
    }
    throw createCloudError('ACCOUNT_PROFILE_CONFLICT', `Exceeded ETag conflict retries for domain ${domain}`);
  }

  /** @param {string} cordisPatchPath @param {string} accountHubSpaceId */
  async function readLocalCordisPatchOffloaded(cordisPatchPath, accountHubSpaceId) {
    if (!cordisPatchPath) return null;
    const yamlRead = readFileNoFollowSync(cordisPatchPath);
    if (yamlRead.status !== 'ok') return null;
    const stripped = stripMachineScopedNested(parseSafeYaml(yamlRead.text, 'local cordis.patch.yml'));
    return await offloadWallpapersInTree(stripped, { spaceDriveSync: options.spaceDriveSync, accountHubSpaceId });
  }

  /** @param {string} accountHubSpaceId @param {string} ownerKey */
  async function syncSettingsDomain(accountHubSpaceId, ownerKey) {
    const ts = now();
    const dshHome = resolveDshHome();
    const configPath = path.join(userDataDir, 'config.json');
    const petLedgerPath = path.join(userDataDir, 'state', 'pet-ledger.json');
    const cordisPatchPath = dshHome ? path.join(dshHome, 'profiles', 'web', 'cordis.patch.yml') : '';

    return await syncDomainWithCas(accountHubSpaceId, 'settings', async (remoteDoc, exists) => {
      const rawLocalCfg = readJsonNoFollow(configPath) || {};
      const localShell = extractPortableShellSettings(rawLocalCfg, state.ignoredSettings);
      const localUiPrefs = readTierAUiPrefs(userDataDir);
      const localLedger = readJsonNoFollow(petLedgerPath);
      const localCordisPatch = await readLocalCordisPatchOffloaded(cordisPatchPath, accountHubSpaceId);
      const remoteCordisPatch = parseRemoteCordisPatch(remoteDoc);

      const shellMerge = mergeEntryMaps(toVersionedMapWithBaseline(localShell, ts, state.tombstones.settings, getDomainBaseline('settings', ownerKey)), normalizeRemoteEntryMap(remoteDoc.shell));
      const uiMerge = mergeEntryMaps(toVersionedMapWithBaseline(localUiPrefs, ts, state.tombstones.uiPrefs, getDomainBaseline('uiPrefs', ownerKey)), normalizeRemoteEntryMap(remoteDoc.uiPrefs));

      if (shellMerge.changedLocally) writeJsonPrivate(configPath, applyMergedShellConfig(rawLocalCfg, shellMerge.merged, state.ignoredSettings));
      if (uiMerge.changedLocally) persistMergedUiPrefs(userDataDir, uiMerge.merged);

      const remoteGrowth = isPlainObject(remoteDoc.petGrowth) ? remoteDoc.petGrowth : null;
      const mergedLedger = mergePetLedgerGrowth(localLedger, remoteGrowth);
      const mergedGrowth = extractPetLedgerGrowthSummary(mergedLedger) || extractPetLedgerGrowthSummary(localLedger);
      if (remoteGrowth && mergedLedger) writeJsonPrivate(petLedgerPath, mergedLedger);

      const mergedCordis = mergeCordisPatches(localCordisPatch, remoteCordisPatch);
      if (cordisPatchPath && remoteCordisPatch !== null) {
        const hydrated = await hydrateWallpapersInTree(mergedCordis, { spaceDriveSync: options.spaceDriveSync, accountHubSpaceId, userDataDir });
        writeTextPrivate(cordisPatchPath, stringifySafeYaml(hydrated, 'cordis.patch.yml'));
      }

      const cordisPatchYaml = mergedCordis !== null ? stringifySafeYaml(mergedCordis, 'cordis.patch.yml') : null;
      const growthChanged = Boolean(mergedGrowth) && JSON.stringify(mergedGrowth) !== JSON.stringify(remoteGrowth);
      const cordisChanged = cordisPatchYaml !== null && cordisPatchYaml !== (remoteDoc.cordisPatchYaml || null);
      return {
        shouldPut: !exists || shellMerge.changedRemotely || uiMerge.changedRemotely || growthChanged || cordisChanged,
        nextDoc: {
          version: 1, shell: shellMerge.merged, uiPrefs: uiMerge.merged, petGrowth: mergedGrowth,
          ...(cordisPatchYaml !== null ? { cordisPatchYaml } : {}), updatedAtMs: ts,
        },
        onCommitted: () => {
          commitDomainBaseline('settings', ownerKey, buildBaselineFromMerged(shellMerge.merged));
          commitDomainBaseline('uiPrefs', ownerKey, buildBaselineFromMerged(uiMerge.merged));
        },
      };
    });
  }

  /** @param {string} accountHubSpaceId @param {string} ownerKey */
  async function syncKeybindingsDomain(accountHubSpaceId, ownerKey) {
    const ts = now();
    const kbPath = path.join(userDataDir, 'keybindings.json');
    return await syncDomainWithCas(accountHubSpaceId, 'keybindings', async (remoteDoc, exists) => {
      const localDoc = normalizeKeybindingsDoc(readJsonNoFollow(kbPath));
      const kbBaseline = getDomainBaseline('keybindings', ownerKey);
      /** @type {Record<string, Record<string, { value: any, updatedAtMs: number }>>} */
      const localPartitions = {};
      for (const [pKey, bindings] of Object.entries(localDoc.profiles)) {
        localPartitions[pKey] = {};
        for (const [cmdId, binding] of Object.entries(bindings)) {
          localPartitions[pKey][cmdId] = { value: binding, updatedAtMs: resolveLocalEntryTimestamp(binding, kbBaseline[`${pKey}/${cmdId}`], ts) };
        }
      }
      /** @type {Record<string, Record<string, { value: any, updatedAtMs: number }>>} */
      const remotePartitions = {};
      if (isPlainObject(remoteDoc.partitions)) {
        for (const [pKey, entries] of Object.entries(remoteDoc.partitions)) {
          remotePartitions[pKey] = normalizeRemoteEntryMap(entries);
        }
      }
      const { merged, changedLocally, changedRemotely } = mergeKeybindingPartitions(localPartitions, remotePartitions);
      if (changedLocally) {
        /** @type {Record<string, Record<string, any>>} */
        const nextProfiles = {};
        for (const [pKey, entries] of Object.entries(merged)) {
          nextProfiles[pKey] = {};
          for (const [cmdId, entry] of Object.entries(entries)) {
            nextProfiles[pKey][cmdId] = entry.value; // preserves explicit `null` unbind tombstones
          }
        }
        writeJsonPrivate(kbPath, normalizeKeybindingsDoc({ schemaVersion: Math.max(localDoc.schemaVersion, 2), profiles: nextProfiles }));
      }
      return {
        shouldPut: !exists || changedRemotely,
        nextDoc: { version: 1, schemaVersion: 2, partitions: merged, updatedAtMs: ts },
        onCommitted: () => commitDomainBaseline('keybindings', ownerKey, buildKeybindingsBaseline(merged)),
      };
    });
  }

  /** @param {string} dshHome @param {string} key @param {any} value */
  function applyMergedSkillEntry(dshHome, key, value) {
    if (key === 'AGENTS.md') {
      const target = path.join(dshHome, 'AGENTS.md');
      if (value === null) { safeRemoveSync(target); return; }
      if (isPlainObject(value) && typeof value.content === 'string'
        && Buffer.byteLength(value.content, 'utf8') <= MAX_SKILL_FILE_BYTES
        && scanTextForSecrets(value.content).safe) {
        writeTextPrivate(target, value.content);
      }
      return;
    }
    if (!key.startsWith('skill:')) return;
    const skillId = key.slice('skill:'.length);
    if (!SAFE_SKILL_ID.test(skillId)) return;
    const skillRoot = path.join(dshHome, 'skills', skillId);
    if (value === null) { removeTreeSync(skillRoot); return; }
    if (!isPlainObject(value)) return;
    if (value.kind === 'github' && typeof value.source === 'string') {
      pendingGithubSkills.push({ id: skillId, source: value.source });
      return;
    }
    if (value.kind === 'inline' && isPlainObject(value.files)) {
      writeInlineSkillFiles(skillRoot, value.files);
    }
  }

  /** @param {string} accountHubSpaceId @param {string} ownerKey */
  async function syncSkillsDomain(accountHubSpaceId, ownerKey) {
    const ts = now();
    const dshHome = resolveDshHome();
    return await syncDomainWithCas(accountHubSpaceId, 'skills', async (remoteDoc, exists) => {
      const local = collectLocalSkillsDomain(dshHome, ts);
      blockedSecrets = local.blocked;
      applyBaselineToVersionedMap(local.entries, ts, getDomainBaseline('skills', ownerKey));
      applyLocalTombstones(local.entries, state.tombstones.skills);
      const { merged, changedLocally, changedRemotely } = mergeEntryMaps(local.entries, normalizeRemoteEntryMap(remoteDoc.entries));
      pendingGithubSkills = [];
      if (dshHome) {
        for (const [key, entry] of Object.entries(merged)) {
          if (changedLocally || entry.value?.kind === 'github') applyMergedSkillEntry(dshHome, key, entry.value);
        }
      }
      return {
        shouldPut: !exists || changedRemotely,
        nextDoc: { version: 1, entries: merged, updatedAtMs: ts },
        onCommitted: () => commitDomainBaseline('skills', ownerKey, buildBaselineFromMerged(merged)),
        summary: { blockedSecrets: local.blocked.length, pendingGithubSkills: pendingGithubSkills.length },
      };
    });
  }

  /** @param {string} accountHubSpaceId @param {string} ownerKey */
  async function syncPluginsDomain(accountHubSpaceId, ownerKey) {
    const ts = now();
    const dshHome = resolveDshHome();
    return await syncDomainWithCas(accountHubSpaceId, 'plugins', async (remoteDoc, exists) => {
      const local = collectLocalPluginsDomain({ dshHome, userDataDir, ignoredPlugins: state.ignoredPlugins, nowMs: ts });
      applyBaselineToVersionedMap(local.plugins, ts, getDomainBaseline('plugins', ownerKey));
      applyLocalTombstones(local.plugins, state.tombstones.plugins);
      // Strictly sanitize remote: drops operations[] and NEVER touches plugin-capabilities.json!
      const remote = sanitizeRemotePluginsDomain(remoteDoc);
      const { merged, changedLocally, changedRemotely } = mergeEntryMaps(local.plugins, remote.plugins);
      const ignoredSet = new Set(state.ignoredPlugins);
      const mergedFavorites = Array.from(new Set([...local.favorites, ...remote.favorites])).sort();
      const mergedDisabled = Array.from(new Set([...local.disabledPlugins, ...remote.disabledPlugins.filter((id) => !ignoredSet.has(id))])).sort();

      pendingPluginsToInstall = Object.entries(merged)
        .filter(([name, entry]) => !ignoredSet.has(name) && Boolean(entry.value) && !local.plugins[name])
        .map(([, entry]) => entry.value);
      persistMergedPluginState(userDataDir, mergedFavorites, local.favorites, mergedDisabled, local.disabledPlugins, changedLocally);
      const listChanged = mergedFavorites.join('\0') !== remote.favorites.join('\0')
        || mergedDisabled.join('\0') !== remote.disabledPlugins.join('\0');
      return {
        shouldPut: !exists || changedRemotely || listChanged,
        nextDoc: { version: 1, plugins: merged, favorites: mergedFavorites, disabledPlugins: mergedDisabled, updatedAtMs: ts },
        onCommitted: () => commitDomainBaseline('plugins', ownerKey, buildBaselineFromMerged(merged)),
        summary: { pendingPluginsToInstall: pendingPluginsToInstall.length },
      };
    });
  }

  /** @param {string} accountHubSpaceId @param {string} ownerKey */
  async function syncMcpDomain(accountHubSpaceId, ownerKey) {
    const ts = now();
    const dshHome = resolveDshHome();
    return await syncDomainWithCas(accountHubSpaceId, 'mcp', async (remoteDoc, exists) => {
      const localServers = readLocalMcpServersSafe(dshHome, platform);
      const mcpBaseline = getDomainBaseline('mcp', ownerKey);
      /** @type {Record<string, { value: any, updatedAtMs: number }>} */
      const localMap = {};
      for (const srv of localServers) localMap[srv.id] = { value: srv, updatedAtMs: resolveLocalEntryTimestamp(srv, mcpBaseline[srv.id], ts) };
      applyLocalTombstones(localMap, state.tombstones.mcp);
      /** @type {Record<string, { value: any, updatedAtMs: number }>} */
      const remoteMap = {};
      for (const [id, entry] of Object.entries(normalizeRemoteEntryMap(remoteDoc.servers))) {
        if (entry.value === null) { remoteMap[id] = entry; continue; }
        const sanitized = sanitizeMcpServerForProfileSync(entry.value, entry.value?.originPlatform || platform);
        if (sanitized) remoteMap[id] = { value: sanitized, updatedAtMs: entry.updatedAtMs };
      }
      const { merged, changedLocally, changedRemotely } = mergeEntryMaps(localMap, remoteMap);
      machineScopedMcpIds = [];
      /** @type {Array<Record<string, any>>} */
      const applicableServers = [];
      for (const entry of Object.values(merged)) {
        if (!entry.value) continue;
        if (entry.value.scope === 'machine' && entry.value.originPlatform && entry.value.originPlatform !== platform) {
          machineScopedMcpIds.push(entry.value.id);
          continue;
        }
        applicableServers.push(entry.value);
      }
      if (dshHome && changedLocally) {
        writeTextPrivate(path.join(dshHome, 'mcp-servers.yaml'), stringifySafeYaml({ servers: applicableServers }, 'mcp-servers.yaml'));
      }
      return {
        shouldPut: !exists || changedRemotely,
        nextDoc: { version: 1, servers: merged, updatedAtMs: ts },
        onCommitted: () => commitDomainBaseline('mcp', ownerKey, buildBaselineFromMerged(merged)),
        summary: { machineScopedMcpIds: machineScopedMcpIds.length },
      };
    });
  }

  /** @param {string} accountHubSpaceId @param {string} ownerKey */
  async function syncRoutingDomain(accountHubSpaceId, ownerKey) {
    const ts = now();
    const routingPath = path.join(userDataDir, 'cloud-model-routing.json');
    return await syncDomainWithCas(accountHubSpaceId, 'routing', async (remoteDoc, exists) => {
      const rawLocal = readJsonNoFollow(routingPath) || {};
      const localMap = applyBaselineToVersionedMap(
        sanitizeRoutingEntriesMap(toVersionedMapWithBaseline(isPlainObject(rawLocal) ? rawLocal : {}, ts, state.tombstones.routing)),
        ts,
        getDomainBaseline('routing', ownerKey),
      );
      const remoteMap = sanitizeRoutingEntriesMap(normalizeRemoteEntryMap(remoteDoc.policies));
      const { merged, changedLocally, changedRemotely } = mergeEntryMaps(localMap, remoteMap);
      if (changedLocally) {
        /** @type {Record<string, any>} */
        const nextObj = {};
        for (const [k, entry] of Object.entries(merged)) {
          if (entry.value !== null) nextObj[k] = entry.value;
        }
        writeJsonPrivate(routingPath, nextObj);
        options.onRoutingSynced?.();
      }
      return {
        shouldPut: !exists || changedRemotely,
        nextDoc: { version: 1, policies: merged, updatedAtMs: ts },
        onCommitted: () => commitDomainBaseline('routing', ownerKey, buildBaselineFromMerged(merged)),
      };
    });
  }

  /** @param {{ domains?: string[], force?: boolean }} [opts] */
  async function syncNow(opts = {}) {
    if (inFlightSync) return await inFlightSync;
    const { accountHubSpaceId, ownerKey } = requireVerifiedHubContext();
    if (!isEnabledForCurrentSession() && opts?.force !== true) {
      throw createCloudError('PROFILE_SYNC_DISABLED', 'Account Profile Sync is disabled; enable it before syncing');
    }
    const requested = Array.isArray(opts?.domains) && opts.domains.length > 0
      ? opts.domains.filter((d) => PROFILE_SYNC_DOMAINS.includes(d))
      : PROFILE_SYNC_DOMAINS.filter((d) => state.domains[d] !== false);

    /** @type {Record<string, () => Promise<any>>} */
    const runners = {
      settings: () => syncSettingsDomain(accountHubSpaceId, ownerKey),
      keybindings: () => syncKeybindingsDomain(accountHubSpaceId, ownerKey),
      skills: () => syncSkillsDomain(accountHubSpaceId, ownerKey),
      plugins: () => syncPluginsDomain(accountHubSpaceId, ownerKey),
      mcp: () => syncMcpDomain(accountHubSpaceId, ownerKey),
      routing: () => syncRoutingDomain(accountHubSpaceId, ownerKey),
    };

    syncing = true;
    options.onStateChanged?.();
    inFlightSync = (async () => {
      /** @type {Record<string, any>} */
      const results = {};
      let finalized = false;
      const finalizeSync = () => {
        if (finalized) return getStatus();
        finalized = true;
        syncing = false;
        inFlightSync = null;
        const snapshot = getStatus();
        options.onStateChanged?.();
        return snapshot;
      };
      try {
        for (const domain of requested) results[domain] = await runners[domain]();
        state.lastSyncAtMs = now();
        state.lastSyncStatus = 'synced';
        state.lastError = '';
        persistState();
        return { ok: true, accountHubSpaceId, results, profileSync: finalizeSync() };
      } catch (error) {
        state.lastSyncStatus = 'error';
        state.lastError = errorMessageOf(error);
        persistState();
        log(`account-profile-sync failed: ${state.lastError}`);
        finalizeSync();
        throw error;
      } finally {
        finalizeSync();
      }
    })();
    return await inFlightSync;
  }

  /** @param {{ enabled?: boolean, domains?: Record<string, boolean>, ignoredSettings?: string[], ignoredPlugins?: string[], syncImmediately?: boolean }} payload */
  async function setConfig(payload) {
    if (!isPlainObject(payload)) {
      throw createCloudError('VALIDATION_ERROR', 'cloudProfileSyncSet payload must be an object');
    }
    const nextEnabled = typeof payload.enabled === 'boolean' ? payload.enabled : isEnabledForCurrentSession();
    if (nextEnabled) {
      const { ownerKey } = requireVerifiedHubContext();
      const prevOwner = state.baselineOwnerKey || state.ownerKey;
      if (prevOwner && prevOwner !== ownerKey) {
        state.lastSyncedBaseline = {};
        state.etags = {};
        state.tombstones = {};
      }
      state.enabled = true;
      state.ownerKey = ownerKey;
      state.baselineOwnerKey = ownerKey;
      state.lastError = '';
    } else {
      state.enabled = false;
      state.lastSyncStatus = 'disabled';
      state.lastError = '';
    }
    if (isPlainObject(payload.domains)) state.domains = normalizeDomainsMap({ ...state.domains, ...payload.domains });
    if (Array.isArray(payload.ignoredSettings)) state.ignoredSettings = normalizeUniqueStrings(payload.ignoredSettings);
    if (Array.isArray(payload.ignoredPlugins)) state.ignoredPlugins = normalizeUniqueStrings(payload.ignoredPlugins);
    persistState();
    options.onStateChanged?.();
    if (nextEnabled && payload.syncImmediately === true) return await syncNow();
    return { ok: true, profileSync: getStatus() };
  }

  return {
    getStatus, setConfig, syncNow, recordTombstone, reconcileAccountSession,
    getUiPrefs: () => readTierAUiPrefs(userDataDir),
    setUiPrefs: (/** @type {Record<string, any>} */ patch) => writeTierAUiPrefs(userDataDir, { ...readTierAUiPrefs(userDataDir), ...(isPlainObject(patch) ? patch : {}) }),
  };
}

module.exports = { createAccountProfileSync };
