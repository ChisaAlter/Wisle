window.__ModuleLoader__.load({
  id: "dsh-cloud",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __commonJS = (cb, mod) => function __require() {
  try {
    return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
  } catch (e) {
    throw mod = 0, e;
  }
};
var __export = (target, all) => {
  for (var name2 in all)
    __defProp(target, name2, { get: all[name2], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/shared/cloud-multiplexer/device-status.js
var require_device_status = __commonJS({
  "src/shared/cloud-multiplexer/device-status.js"(exports, module2) {
    "use strict";
    var DEVICE_PRESENCE_STATUSES = Object.freeze(["online_idle", "busy", "offline", "revoked"]);
    var OFFLINE_STATUSES = /* @__PURE__ */ new Set(["paired_offline", "offline"]);
    var OFFLINE_STATES = /* @__PURE__ */ new Set(["stopped", "foreign", "broken", "orphaned", "unpaired", "signed-out"]);
    var ONLINE_STATUSES = /* @__PURE__ */ new Set(["online_idle", "online", "active"]);
    function normalizeActiveJobs(raw) {
      const n = typeof raw === "number" ? raw : Number(raw);
      return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
    }
    function normalizeOptionalTimestampMs(raw) {
      return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : null;
    }
    function normalizeCapabilities(raw) {
      if (!Array.isArray(raw)) return Object.freeze([]);
      const seen = /* @__PURE__ */ new Set();
      const out = [];
      for (const item of raw) {
        if (typeof item !== "string") continue;
        const trimmed = item.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        out.push(trimmed);
      }
      return Object.freeze(out);
    }
    function resolveCanonicalStatus(rawStatus, rawState, onlineFlag, activeJobs) {
      if (rawStatus === "revoked" || rawState === "tombstone" || rawState === "revoked") {
        return "revoked";
      }
      if (OFFLINE_STATUSES.has(rawStatus) || OFFLINE_STATES.has(rawState)) {
        return "offline";
      }
      if (rawStatus === "busy") return "busy";
      if (ONLINE_STATUSES.has(rawStatus) || onlineFlag) {
        return activeJobs > 0 ? "busy" : "online_idle";
      }
      return "offline";
    }
    function decodeDevicePresence6(dev) {
      if (!dev || typeof dev !== "object") {
        return Object.freeze({
          status: "offline",
          online: false,
          busy: false,
          revoked: false,
          activeJobs: 0,
          lastDisconnectedAtMs: null,
          capabilities: Object.freeze([])
        });
      }
      const rawState = typeof dev.state === "string" ? dev.state.trim().toLowerCase() : "";
      const rawStatus = typeof dev.status === "string" ? dev.status.trim().toLowerCase() : "";
      const activeJobs = normalizeActiveJobs(dev.activeJobs);
      const status = resolveCanonicalStatus(rawStatus, rawState, dev.online === true, activeJobs);
      const online = status === "online_idle" || status === "busy";
      return Object.freeze({
        status,
        online,
        busy: status === "busy",
        revoked: status === "revoked",
        activeJobs: online ? activeJobs : 0,
        lastDisconnectedAtMs: normalizeOptionalTimestampMs(dev.lastDisconnectedAtMs),
        capabilities: normalizeCapabilities(dev.capabilities)
      });
    }
    function isDeviceOnline6(dev) {
      return decodeDevicePresence6(dev).online;
    }
    function enrichDeviceWithPresence2(dev) {
      const presence = decodeDevicePresence6(dev);
      return {
        ...dev,
        status: presence.status,
        online: presence.online,
        activeJobs: presence.activeJobs,
        ...presence.lastDisconnectedAtMs !== null ? { lastDisconnectedAtMs: presence.lastDisconnectedAtMs } : {},
        capabilities: [...presence.capabilities]
      };
    }
    module2.exports = {
      DEVICE_PRESENCE_STATUSES,
      decodeDevicePresence: decodeDevicePresence6,
      isDeviceOnline: isDeviceOnline6,
      enrichDeviceWithPresence: enrichDeviceWithPresence2
    };
  }
});

// src/shared/cloud-multiplexer/peer-routing.js
var require_peer_routing = __commonJS({
  "src/shared/cloud-multiplexer/peer-routing.js"(exports, module2) {
    "use strict";
    var CLOUD_ID_PREFIX = "cloud:";
    var SPACE_ID_INVALID_RE = /[:/\s\u0000-\u001f\u007f]/;
    var PEER_ID_PREFIX = "peer~";
    var PEER_MACHINE_ID_RE = /^mch_[0-9a-f]{32}$/;
    var LIVE_PEER_DELETE_SOURCE_ONLY = "LIVE_PEER_DELETE_SOURCE_ONLY";
    var PROVENANCE_KEYS = ["shareSource", "originMachineId", "originDeviceId", "originHostName", "originPlatform"];
    function isPlainRecord(value) {
      return value !== null && typeof value === "object" && !Array.isArray(value);
    }
    function decodeCloudIdParts(virtualId) {
      if (typeof virtualId !== "string" || !virtualId.startsWith(CLOUD_ID_PREFIX)) return null;
      const sep = virtualId.indexOf(":", CLOUD_ID_PREFIX.length);
      if (sep <= CLOUD_ID_PREFIX.length || sep >= virtualId.length - 1) return null;
      const spaceId = virtualId.slice(CLOUD_ID_PREFIX.length, sep);
      const rawId = virtualId.slice(sep + 1);
      if (SPACE_ID_INVALID_RE.test(spaceId) || rawId.length === 0) return null;
      return { backend: (
        /** @type {const} */
        "cloud"
      ), spaceId, rawId };
    }
    function parsePeerRawId(rawId) {
      if (typeof rawId !== "string" || !rawId.startsWith(PEER_ID_PREFIX)) return null;
      const sep = rawId.indexOf("~", PEER_ID_PREFIX.length);
      if (sep <= PEER_ID_PREFIX.length || sep >= rawId.length - 1) return null;
      const machineId = rawId.slice(PEER_ID_PREFIX.length, sep);
      const localRawId = rawId.slice(sep + 1);
      if (!PEER_MACHINE_ID_RE.test(machineId) || localRawId.length === 0) return null;
      return { machineId, localRawId };
    }
    function parsePeerVirtualId2(virtualId) {
      const decoded = decodeCloudIdParts(virtualId);
      if (!decoded) return null;
      const peer = parsePeerRawId(decoded.rawId);
      if (!peer) return null;
      return {
        backend: "cloud",
        spaceId: decoded.spaceId,
        rawId: decoded.rawId,
        machineId: peer.machineId,
        localRawId: peer.localRawId
      };
    }
    function isPeerVirtualId4(virtualId) {
      return parsePeerVirtualId2(virtualId) !== null;
    }
    function extractNestedValues(record) {
      if (isPlainRecord(record.values)) return record.values;
      if (isPlainRecord(record.projections) && isPlainRecord(record.projections.values)) {
        return record.projections.values;
      }
      return null;
    }
    function readPeerProvenance(record) {
      if (!isPlainRecord(record)) return {};
      const nested = extractNestedValues(record);
      const out = {};
      for (const key of PROVENANCE_KEYS) {
        const direct = record[key];
        if (typeof direct === "string") {
          out[key] = direct;
        } else if (nested && typeof nested[key] === "string") {
          out[key] = nested[key];
        }
      }
      return out;
    }
    function isLivePeerSelfEcho(record, selfMachineId) {
      if (typeof selfMachineId !== "string") return false;
      const cleanSelf = selfMachineId.trim();
      if (!cleanSelf) return false;
      const prov = readPeerProvenance(record);
      return prov.shareSource === "live-peer" && prov.originMachineId === cleanSelf;
    }
    function createSelfEchoTracker(selfMachineIdOption) {
      const selfEchoSessionIds = /* @__PURE__ */ new Set();
      const selfEchoWorkspaceIds = /* @__PURE__ */ new Set();
      const livePeerByKey = /* @__PURE__ */ new Map();
      const getSelfMachineId = () => {
        const raw = typeof selfMachineIdOption === "function" ? selfMachineIdOption() : selfMachineIdOption;
        return typeof raw === "string" ? raw.trim() : "";
      };
      const echoSetFor = (kind) => kind === "workspace" ? selfEchoWorkspaceIds : selfEchoSessionIds;
      const observe = (kind, virtualId, record) => {
        if (!virtualId || !isPlainRecord(record)) return;
        const prov = readPeerProvenance(record);
        const key = `${kind}:${virtualId}`;
        if (prov.shareSource === "live-peer") {
          livePeerByKey.set(key, {
            shareSource: "live-peer",
            ...prov.originMachineId ? { originMachineId: prov.originMachineId } : {},
            ...prov.originDeviceId ? { originDeviceId: prov.originDeviceId } : {},
            ...prov.originHostName ? { originHostName: prov.originHostName } : {},
            ...prov.originPlatform ? { originPlatform: prov.originPlatform } : {},
            spaceId: decodeCloudIdParts(virtualId)?.spaceId ?? null
          });
          const selfId = getSelfMachineId();
          if (selfId && prov.originMachineId === selfId) echoSetFor(kind).add(virtualId);
          return;
        }
        if (prov.shareSource !== void 0 && prov.shareSource !== "live-peer") {
          livePeerByKey.delete(key);
          echoSetFor(kind).delete(virtualId);
        }
      };
      const decideFromRecord = (kind, virtualId, record, selfId) => {
        const prov = readPeerProvenance(record);
        if (prov.shareSource !== void 0) {
          if (prov.shareSource !== "live-peer") {
            if (virtualId) {
              livePeerByKey.delete(`${kind}:${virtualId}`);
              echoSetFor(kind).delete(virtualId);
            }
            return false;
          }
          if (virtualId) observe(kind, virtualId, record);
          if (prov.originMachineId === selfId) {
            if (virtualId) echoSetFor(kind).add(virtualId);
            return true;
          }
          return prov.originMachineId ? false : null;
        }
        return prov.originMachineId ? false : null;
      };
      const shouldSuppress = (kind, virtualId, record) => {
        const selfId = getSelfMachineId();
        if (!selfId) return false;
        if (isPlainRecord(record)) {
          const decision = decideFromRecord(kind, virtualId, record, selfId);
          if (decision !== null) return decision;
        }
        if (typeof virtualId === "string" && virtualId.length > 0) {
          if (echoSetFor(kind).has(virtualId)) return true;
          const parsed = parsePeerVirtualId2(virtualId);
          if (parsed && parsed.machineId === selfId) {
            echoSetFor(kind).add(virtualId);
            return true;
          }
        }
        return false;
      };
      const getLivePeerInfo = (kind, virtualId) => {
        if (typeof virtualId !== "string" || !virtualId) return null;
        const tracked = livePeerByKey.get(`${kind}:${virtualId}`);
        if (tracked) return tracked;
        const parsed = parsePeerVirtualId2(virtualId);
        if (!parsed) return null;
        return {
          shareSource: (
            /** @type {const} */
            "live-peer"
          ),
          originMachineId: parsed.machineId,
          spaceId: parsed.spaceId
        };
      };
      const isLivePeer = (kind, virtualId) => getLivePeerInfo(kind, virtualId) !== null;
      const remove = (kind, virtualId) => {
        echoSetFor(kind).delete(virtualId);
        livePeerByKey.delete(`${kind}:${virtualId}`);
      };
      const clearCloudSpace = (spaceId) => {
        for (const sid of [...selfEchoSessionIds]) {
          if (decodeCloudIdParts(sid)?.spaceId === spaceId) selfEchoSessionIds.delete(sid);
        }
        for (const wid of [...selfEchoWorkspaceIds]) {
          if (decodeCloudIdParts(wid)?.spaceId === spaceId) selfEchoWorkspaceIds.delete(wid);
        }
        for (const [key, info] of [...livePeerByKey.entries()]) {
          if (info.spaceId === spaceId) livePeerByKey.delete(key);
        }
      };
      return {
        getSelfMachineId,
        observe,
        shouldSuppress,
        getLivePeerInfo,
        isLivePeer,
        remove,
        clearCloudSpace
      };
    }
    module2.exports = {
      LIVE_PEER_DELETE_SOURCE_ONLY,
      createSelfEchoTracker,
      isLivePeerSelfEcho,
      isPeerVirtualId: isPeerVirtualId4,
      parsePeerRawId,
      parsePeerVirtualId: parsePeerVirtualId2
    };
  }
});

// src/shared/cloud-multiplexer/id-routing.js
var require_id_routing = __commonJS({
  "src/shared/cloud-multiplexer/id-routing.js"(exports, module2) {
    "use strict";
    var {
      LIVE_PEER_DELETE_SOURCE_ONLY,
      createSelfEchoTracker,
      isLivePeerSelfEcho,
      isPeerVirtualId: isPeerVirtualId4,
      parsePeerRawId,
      parsePeerVirtualId: parsePeerVirtualId2
    } = require_peer_routing();
    var CLOUD_ID_PREFIX = "cloud:";
    var CLOUD_EVENT_ID_PREFIX = "cloud::";
    var SPACE_ID_INVALID_RE = /[:/\s\u0000-\u001f\u007f]/;
    var HOST_GLOBAL_NAMESPACES = /* @__PURE__ */ new Set([
      "settings",
      "credentials",
      "llm",
      "mcpServers",
      "account",
      "authorization",
      "mcpManager",
      "pluginManager",
      "pluginMarket",
      "pluginInventory",
      "pluginEvents",
      "pluginRegistryProbe",
      "productAnalytics",
      "remoteConnection",
      "remoteAccess",
      "connectorAccounts",
      "speech",
      "cotTranslation",
      "cuaAccess",
      "web",
      "deepseekChatImport",
      "liveshareShares",
      "directoryPicker"
    ]);
    var HOST_GLOBAL_METHODS = /* @__PURE__ */ new Set([
      "models/catalog",
      "models/initializeDefaultModel",
      "desktopFiles/canOpen",
      "desktopFiles/open",
      "desktopFiles/applications",
      "session/modelCatalog",
      "session/initializeDefaultModel",
      "session/canOpenWorkspacePath",
      "session/openWorkspacePath",
      "session/workspacePathApplications",
      "workspace/initializeDefault",
      "permissionPresets/catalog",
      "agentPresets/list",
      "agentPresets/read",
      "officeKit/generation",
      "schedule/deliveryLimits",
      "schedule/catalog",
      "schedule/deleteInactive",
      "dynamicCordisRunner/inventory",
      "dynamicCordisRunner/syncInspectManifest"
    ]);
    var OPTIONAL_SESSION_LOCAL_DEFAULT_NAMESPACES = /* @__PURE__ */ new Set([
      "schedule",
      "skillInventory"
    ]);
    var OPTIONAL_SESSION_LOCAL_DEFAULT_METHODS = /* @__PURE__ */ new Set([
      "dynamicCordisRunner/resolveRequestRun",
      "dynamicCordisRunner/invoke",
      "forgePanel/changeRequestStates",
      "forgePanel/reviewLists",
      "forgePanel/reviewCount",
      "forgePanel/reviewRefresh",
      "forgePanel/reviewPoll",
      "forgePanel/reviewChangeRequest",
      "forgePanel/reviewDescription",
      "forgePanel/reviewChecks",
      "forgePanel/reviewThreads",
      "forgePanel/reviewThreadWrite",
      "forgePanel/reviewSubmit",
      "forgePanel/reviewDiff",
      "forgePanel/reviewCommits",
      "forgePanel/reviewText",
      "forgePanel/reviewViewed",
      "forgePanel/reviewSetViewed",
      "forgePanel/reviewMarkReady",
      "forgePanel/reviewMerge",
      "forgePanel/reviewRerunChecks",
      "forgePanel/reviewRequestReviews",
      "forgePanel/reviewReviewerCandidates",
      "forgePanel/reviewUpdateBranch",
      "forgePanel/extensions"
    ]);
    var SCOPED_NAMESPACES = /* @__PURE__ */ new Set([
      "session",
      "workspace",
      "job",
      "terminal",
      "workspaceFiles",
      "fileReferences",
      "skills",
      "fileUploads",
      "sessionStatus",
      "toolResults",
      "sessionReferenceResolver",
      "officeKit",
      "claudeCodeMods",
      "forgePanel",
      "dynamicCordisRunner",
      "pluginRecommendations",
      "sessionFeedback",
      "messageFeedback",
      "goals",
      "actionCards",
      "commands",
      "permissionPresets",
      "userQuestions",
      "agentPresets",
      "subagents",
      "agentTeams"
    ]);
    var AGGREGATED_ENDPOINTS = /* @__PURE__ */ new Set([
      "workspace/follow",
      "session/control",
      "session/list",
      "session/search",
      "session/projections",
      "sessionStatus/follow"
    ]);
    var CREATE_ENDPOINTS = /* @__PURE__ */ new Set([
      "session/create",
      "session/ensureBlank",
      "workspace/create"
    ]);
    function isPlainRecord(value) {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
      const proto = Object.getPrototypeOf(value);
      return proto === Object.prototype || proto === null;
    }
    function assertValidSpaceId(spaceId) {
      if (typeof spaceId !== "string" || spaceId.length === 0 || SPACE_ID_INVALID_RE.test(spaceId)) {
        throw new TypeError(`id-routing: invalid cloud spaceId ${JSON.stringify(spaceId)}`);
      }
    }
    function assertValidRawId(rawId, label) {
      if (typeof rawId !== "string" || rawId.length === 0) {
        throw new TypeError(`id-routing: invalid ${label} ${JSON.stringify(rawId)}`);
      }
    }
    function encodeCloudId3(spaceId, rawId) {
      assertValidSpaceId(spaceId);
      assertValidRawId(rawId, "rawId");
      return `${CLOUD_ID_PREFIX}${spaceId}:${rawId}`;
    }
    function decodeCloudId8(virtualId) {
      if (typeof virtualId !== "string" || !virtualId.startsWith(CLOUD_ID_PREFIX)) return null;
      const sep = virtualId.indexOf(":", CLOUD_ID_PREFIX.length);
      if (sep <= CLOUD_ID_PREFIX.length || sep >= virtualId.length - 1) return null;
      const spaceId = virtualId.slice(CLOUD_ID_PREFIX.length, sep);
      const rawId = virtualId.slice(sep + 1);
      if (SPACE_ID_INVALID_RE.test(spaceId) || rawId.length === 0) return null;
      return { backend: "cloud", spaceId, rawId };
    }
    function encodeCloudEventId(spaceId, rawEventId) {
      assertValidSpaceId(spaceId);
      assertValidRawId(rawEventId, "rawEventId");
      return `${CLOUD_EVENT_ID_PREFIX}${spaceId}::${rawEventId}`;
    }
    function decodeCloudEventId(eventId) {
      if (typeof eventId !== "string" || !eventId.startsWith(CLOUD_EVENT_ID_PREFIX)) return null;
      const sep = eventId.indexOf("::", CLOUD_EVENT_ID_PREFIX.length);
      if (sep <= CLOUD_EVENT_ID_PREFIX.length || sep >= eventId.length - 2) return null;
      const spaceId = eventId.slice(CLOUD_EVENT_ID_PREFIX.length, sep);
      const rawEventId = eventId.slice(sep + 2);
      if (SPACE_ID_INVALID_RE.test(spaceId) || rawEventId.length === 0) return null;
      return { backend: "cloud", spaceId, rawEventId };
    }
    function normalizeEndpoint2(endpoint) {
      let clean = typeof endpoint === "string" ? endpoint.trim() : "";
      if (clean.startsWith("/api/")) clean = clean.slice(5);
      else if (clean.startsWith("api/")) clean = clean.slice(4);
      else if (clean.startsWith("/")) clean = clean.slice(1);
      return clean;
    }
    function namespaceOf(endpoint) {
      const normalized = normalizeEndpoint2(endpoint);
      const slash = normalized.indexOf("/");
      return slash === -1 ? normalized : normalized.slice(0, slash);
    }
    function isHostGlobalEndpoint(endpoint) {
      const normalized = normalizeEndpoint2(endpoint);
      const ns = namespaceOf(normalized);
      return HOST_GLOBAL_NAMESPACES.has(ns) || HOST_GLOBAL_METHODS.has(normalized);
    }
    var IdRouter = class {
      constructor() {
        this.byVirtual = /* @__PURE__ */ new Map();
        this.localByRaw = /* @__PURE__ */ new Map();
        this.cloudByRaw = /* @__PURE__ */ new Map();
      }
      /**
       * Register a local identity in the authoritative table.
       * Local IDs starting with `cloud:` are isolated from cloud decoding via table priority.
       * @param {EntityKind} kind
       * @param {string} rawId
       * @returns {RouteEntry}
       */
      registerLocal(kind, rawId) {
        assertValidRawId(rawId, "rawId");
        const rawKey = `${kind}:${rawId}`;
        const existingVirtual = this.localByRaw.get(rawKey);
        if (existingVirtual !== void 0) {
          const existing = this.byVirtual.get(`${kind}:${existingVirtual}`);
          if (existing) return existing;
        }
        const virtualId = rawId;
        const entry = { kind, backend: "local", spaceId: null, rawId, virtualId };
        this.localByRaw.set(rawKey, virtualId);
        this.byVirtual.set(`${kind}:${virtualId}`, entry);
        return entry;
      }
      /**
       * Register a cloud identity and return its collision-free virtual id (`cloud:<spaceId>:<rawId>`).
       * @param {EntityKind} kind
       * @param {string} spaceId
       * @param {string} rawId
       * @returns {RouteEntry}
       */
      registerCloud(kind, spaceId, rawId) {
        assertValidSpaceId(spaceId);
        assertValidRawId(rawId, "rawId");
        const rawKey = `${kind}:${spaceId}:${rawId}`;
        const existingVirtual = this.cloudByRaw.get(rawKey);
        if (existingVirtual !== void 0) {
          const existing = this.byVirtual.get(`${kind}:${existingVirtual}`);
          if (existing) return existing;
        }
        const virtualId = encodeCloudId3(spaceId, rawId);
        const entry = { kind, backend: "cloud", spaceId, rawId, virtualId };
        this.cloudByRaw.set(rawKey, virtualId);
        this.byVirtual.set(`${kind}:${virtualId}`, entry);
        return entry;
      }
      /**
       * Resolve a virtual id (or raw local id) using authoritative table first, then reverse decoding.
       * @param {EntityKind} kind
       * @param {string} id
       * @returns {RouteEntry}
       */
      resolve(kind, id) {
        assertValidRawId(id, "id");
        const registered = this.byVirtual.get(`${kind}:${id}`);
        if (registered !== void 0) return registered;
        const decoded = decodeCloudId8(id);
        if (decoded !== null) {
          return {
            kind,
            backend: "cloud",
            spaceId: decoded.spaceId,
            rawId: decoded.rawId,
            virtualId: id
          };
        }
        return {
          kind,
          backend: "local",
          spaceId: null,
          rawId: id,
          virtualId: id
        };
      }
      /**
       * Resolve a session id.
       * @param {string} id
       * @returns {RouteEntry}
       */
      resolveSessionId(id) {
        return this.resolve("session", id);
      }
      /**
       * Resolve a workspace id.
       * @param {string} id
       * @returns {RouteEntry}
       */
      resolveWorkspaceId(id) {
        return this.resolve("workspace", id);
      }
      /**
       * Map a backend raw id to its client virtual id and record it in the table.
       * @param {EntityKind} kind
       * @param {BackendKind} backend
       * @param {string | null} spaceId
       * @param {string} rawId
       * @returns {string}
       */
      toVirtualId(kind, backend, spaceId, rawId) {
        if (backend === "cloud") {
          if (!spaceId) throw new TypeError("id-routing: cloud backend requires spaceId");
          return this.registerCloud(kind, spaceId, rawId).virtualId;
        }
        return this.registerLocal(kind, rawId).virtualId;
      }
      /**
       * Unwrap a virtual id to its raw backend id if it belongs to the expected backend/space.
       * @param {EntityKind} kind
       * @param {string} id
       * @param {BackendKind} [expectedBackend]
       * @param {string | null} [expectedSpaceId]
       * @returns {string}
       */
      toRawId(kind, id, expectedBackend, expectedSpaceId) {
        const entry = this.resolve(kind, id);
        if (expectedBackend && entry.backend !== expectedBackend) {
          throw new Error(`id-routing: ${kind} id ${JSON.stringify(id)} targets ${entry.backend}, expected ${expectedBackend}`);
        }
        if (expectedBackend === "cloud" && expectedSpaceId && entry.spaceId !== expectedSpaceId) {
          throw new Error(`id-routing: ${kind} id ${JSON.stringify(id)} targets space ${entry.spaceId}, expected ${expectedSpaceId}`);
        }
        return entry.rawId;
      }
      /**
       * Remove an entry from the authoritative table.
       * @param {EntityKind} kind
       * @param {string} virtualId
       */
      remove(kind, virtualId) {
        const key = `${kind}:${virtualId}`;
        const entry = this.byVirtual.get(key);
        if (!entry) return;
        this.byVirtual.delete(key);
        if (entry.backend === "cloud" && entry.spaceId) {
          this.cloudByRaw.delete(`${kind}:${entry.spaceId}:${entry.rawId}`);
        } else {
          this.localByRaw.delete(`${kind}:${entry.rawId}`);
        }
      }
      /**
       * Remove all cloud entries for a specific space (e.g. on logout/removal).
       * @param {string} spaceId
       */
      clearCloudSpace(spaceId) {
        for (const [key, entry] of this.byVirtual.entries()) {
          if (entry.backend === "cloud" && entry.spaceId === spaceId) {
            this.byVirtual.delete(key);
            this.cloudByRaw.delete(`${entry.kind}:${spaceId}:${entry.rawId}`);
          }
        }
      }
      /**
       * Snapshot current table entries for debugging/testing.
       * @returns {RouteEntry[]}
       */
      snapshot() {
        return [...this.byVirtual.values()];
      }
    };
    function createIdRouter() {
      return new IdRouter();
    }
    function collectContainers(payload) {
      const containers = [];
      const positionalStrings = [];
      const inspect = (item) => {
        if (typeof item === "string" && item.length > 0) {
          positionalStrings.push(item);
          return;
        }
        if (!isPlainRecord(item)) return;
        containers.push(item);
        if (isPlainRecord(item.request)) containers.push(item.request);
        if (isPlainRecord(item.options)) containers.push(item.options);
      };
      if (isPlainRecord(payload) && Object.hasOwn(payload, "args")) {
        const args = payload.args;
        if (Array.isArray(args)) {
          for (const item of args) inspect(item);
        } else {
          inspect(args);
        }
      } else {
        inspect(payload);
      }
      return { containers, positionalStrings };
    }
    function extractIdRefs(endpoint, payload) {
      const { containers, positionalStrings } = collectContainers(payload);
      const refs = [];
      const seen = /* @__PURE__ */ new Set();
      const push = (kind, field, value) => {
        if (typeof value !== "string" || value.length === 0) return;
        const dedupKey = `${kind}:${field}:${value}`;
        if (seen.has(dedupKey)) return;
        seen.add(dedupKey);
        refs.push({ kind, field, id: value });
      };
      for (const obj of containers) {
        push("workspace", "workspaceId", obj.workspaceId);
        push("workspace", "beforeWorkspaceId", obj.beforeWorkspaceId);
        push("session", "sessionId", obj.sessionId);
        if (endpoint === "session/ensureBlank") push("session", "preferredSessionId", obj.preferredSessionId);
        push("session", "agentId", obj.agentId);
        push("session", "workspaceFileScopeId", obj.workspaceFileScopeId);
        push("session", "childSessionId", obj.childSessionId);
        push("session", "parentSessionId", obj.parentSessionId);
        push("session", "beforeSessionId", obj.beforeSessionId);
        if (isPlainRecord(obj.address)) {
          if (obj.address.kind === "session") push("session", "address.sessionId", obj.address.sessionId);
          if (obj.address.kind === "subagent") {
            push("session", "address.childSessionId", obj.address.childSessionId);
            push("session", "address.parentSessionId", obj.address.parentSessionId);
          }
        }
        if (isPlainRecord(obj.target) && obj.target.kind === "session") {
          push("session", "target.sessionId", obj.target.sessionId);
        }
      }
      if (refs.length === 0 && positionalStrings.length > 0 && endpoint === "subagents/interruptByUser") {
        push("session", "childSessionId", positionalStrings[0]);
      }
      return refs;
    }
    function resolveConsistentRefs(refs, activeRouter) {
      const resolved = refs.map((ref) => ({
        ref,
        entry: activeRouter.resolve(ref.kind, ref.id)
      }));
      const primary = resolved[0];
      const primaryPeerMachine = primary.entry.backend === "cloud" ? parsePeerRawId(primary.entry.rawId)?.machineId ?? null : null;
      for (let i = 1; i < resolved.length; i += 1) {
        const current = resolved[i];
        const currentPeerMachine = current.entry.backend === "cloud" ? parsePeerRawId(current.entry.rawId)?.machineId ?? null : null;
        if (current.entry.backend !== primary.entry.backend || current.entry.spaceId !== primary.entry.spaceId || currentPeerMachine !== primaryPeerMachine) {
          return {
            kind: "conflict",
            backend: null,
            spaceId: null,
            error: `Cross-backend target conflict between ${primary.ref.field} (${primary.entry.backend}:${primary.entry.spaceId ?? "local"}${primaryPeerMachine ? `:${primaryPeerMachine}` : ""}) and ${current.ref.field} (${current.entry.backend}:${current.entry.spaceId ?? "local"}${currentPeerMachine ? `:${currentPeerMachine}` : ""})`
          };
        }
      }
      return {
        kind: primary.entry.kind,
        backend: primary.entry.backend,
        spaceId: primary.entry.spaceId,
        rawId: primary.entry.rawId,
        virtualId: primary.entry.virtualId,
        field: primary.ref.field
      };
    }
    function extractTargetFromCall(endpoint, payload, router) {
      const activeRouter = router || createIdRouter();
      const normalized = normalizeEndpoint2(endpoint);
      if (isHostGlobalEndpoint(normalized)) {
        return { kind: "global", backend: "local", spaceId: null, reason: "host-global" };
      }
      if (AGGREGATED_ENDPOINTS.has(normalized) && normalized !== "session/projections") {
        return { kind: "aggregated", backend: "both", spaceId: null };
      }
      const refs = extractIdRefs(normalized, payload);
      if (CREATE_ENDPOINTS.has(normalized)) {
        if (refs.length > 0) {
          const checked = resolveConsistentRefs(refs, activeRouter);
          if (checked.kind === "conflict") return checked;
          return { ...checked, kind: "create" };
        }
        return { kind: "create", backend: "dynamic", spaceId: null };
      }
      if (refs.length > 0) return resolveConsistentRefs(refs, activeRouter);
      const ns = namespaceOf(normalized);
      if (OPTIONAL_SESSION_LOCAL_DEFAULT_NAMESPACES.has(ns) || OPTIONAL_SESSION_LOCAL_DEFAULT_METHODS.has(normalized)) {
        return { kind: "global", backend: "local", spaceId: null, reason: "optional-scope-local-default" };
      }
      if (SCOPED_NAMESPACES.has(ns)) {
        return {
          kind: "missing-target",
          backend: null,
          spaceId: null,
          error: `Scoped RPC "${normalized}" requires an explicit sessionId, workspaceId, agentId, or workspaceFileScopeId`
        };
      }
      return { kind: "global", backend: "local", spaceId: null, reason: "unscoped-default-local" };
    }
    module2.exports = {
      IdRouter,
      LIVE_PEER_DELETE_SOURCE_ONLY,
      createIdRouter,
      createSelfEchoTracker,
      decodeCloudEventId,
      decodeCloudId: decodeCloudId8,
      encodeCloudEventId,
      encodeCloudId: encodeCloudId3,
      extractTargetFromCall,
      isHostGlobalEndpoint,
      isLivePeerSelfEcho,
      isPeerVirtualId: isPeerVirtualId4,
      isPlainRecord,
      normalizeEndpoint: normalizeEndpoint2,
      parsePeerRawId,
      parsePeerVirtualId: parsePeerVirtualId2,
      HOST_GLOBAL_NAMESPACES
    };
  }
});

// src/shared/cloud-multiplexer/wire-rewriter.js
var require_wire_rewriter = __commonJS({
  "src/shared/cloud-multiplexer/wire-rewriter.js"(exports, module2) {
    "use strict";
    var {
      decodeCloudId: decodeCloudId8,
      isPlainRecord,
      normalizeEndpoint: normalizeEndpoint2
    } = require_id_routing();
    var SESSION_ID_FIELDS = /* @__PURE__ */ new Set([
      "sessionId",
      "preferredSessionId",
      "agentId",
      "workspaceFileScopeId",
      "childSessionId",
      "parentSessionId",
      "beforeSessionId"
    ]);
    var WORKSPACE_ID_FIELDS = /* @__PURE__ */ new Set(["workspaceId", "beforeWorkspaceId"]);
    function rewriteFieldToRaw(key, fieldVal, backend, spaceId, router) {
      if (typeof fieldVal === "string" && SESSION_ID_FIELDS.has(key)) {
        return router.toRawId("session", fieldVal, backend, spaceId);
      }
      if (typeof fieldVal === "string" && WORKSPACE_ID_FIELDS.has(key)) {
        return router.toRawId("workspace", fieldVal, backend, spaceId);
      }
      if (key === "address" && isPlainRecord(fieldVal)) {
        return rewriteValueIdsToRaw(fieldVal, backend, spaceId, router);
      }
      if (key === "target" && isPlainRecord(fieldVal) && fieldVal.kind === "session") {
        return rewriteValueIdsToRaw(fieldVal, backend, spaceId, router);
      }
      if (key === "request" || key === "options") {
        return rewriteValueIdsToRaw(fieldVal, backend, spaceId, router);
      }
      return fieldVal;
    }
    function rewriteValueIdsToRaw(value, backend, spaceId, router) {
      if (Array.isArray(value)) {
        return value.map((item) => rewriteValueIdsToRaw(item, backend, spaceId, router));
      }
      if (!isPlainRecord(value)) return value;
      const out = {};
      for (const [key, fieldVal] of Object.entries(value)) {
        out[key] = rewriteFieldToRaw(key, fieldVal, backend, spaceId, router);
      }
      return out;
    }
    function rewritePayloadToRaw(endpoint, payload, backend, spaceId, router) {
      if (backend === "local") return payload;
      const normalized = normalizeEndpoint2(endpoint);
      if (isPlainRecord(payload) && Object.hasOwn(payload, "args")) {
        const args = payload.args;
        if (Array.isArray(args)) {
          const nextArgs = args.map((item, idx) => {
            if (idx === 0 && typeof item === "string" && normalized === "subagents/interruptByUser") {
              return router.toRawId("session", item, backend, spaceId);
            }
            return rewriteValueIdsToRaw(item, backend, spaceId, router);
          });
          return { ...payload, args: nextArgs };
        }
        return { ...payload, args: rewriteValueIdsToRaw(args, backend, spaceId, router) };
      }
      return rewriteValueIdsToRaw(payload, backend, spaceId, router);
    }
    function rewriteProjectionValuesToVirtual(values, spaceId, router) {
      if (!Array.isArray(values.subagentCatalog)) return values;
      return {
        ...values,
        subagentCatalog: values.subagentCatalog.map((entry) => {
          if (!isPlainRecord(entry) || typeof entry.id !== "string") return entry;
          return { ...entry, id: router.toVirtualId("session", "cloud", spaceId, entry.id) };
        })
      };
    }
    var PEER_PROVENANCE_FIELDS = Object.freeze([
      "shareSource",
      "originMachineId",
      "originDeviceId",
      "originHostName",
      "originPlatform",
      "isScratch",
      "scratchCwd",
      "hostPathHint",
      "gitRemoteKey",
      "createdAt",
      "updatedAt"
    ]);
    function preservePlacementAndPresentation(source, target, { onlyMissing = false } = {}) {
      if (!isPlainRecord(source)) return target;
      if (isPlainRecord(source.presentation) && (!onlyMissing || target.presentation === void 0)) {
        target.presentation = { ...source.presentation };
      }
      const inheritTargetGroup = !onlyMissing || target.executionTarget === void 0 && target.targetMode === void 0 && target.targetDeviceId === void 0;
      if (inheritTargetGroup) {
        if (isPlainRecord(source.executionTarget)) {
          target.executionTarget = { ...source.executionTarget };
        }
        for (const field of ["targetMode", "targetDeviceId"]) {
          if (source[field] !== void 0) target[field] = source[field];
        }
      }
      for (const field of [
        "placementEpoch",
        "rootDigest",
        "ownerTag",
        "botId",
        "logicalChatId",
        "visibilityState",
        "cloudSessionId",
        "materialized",
        ...PEER_PROVENANCE_FIELDS
      ]) {
        if (source[field] !== void 0 && (!onlyMissing || target[field] === void 0)) {
          target[field] = source[field];
        }
      }
      return target;
    }
    function rewriteCloudSessionSummary(summary, spaceId, router, cloudState = "connected") {
      const out = preservePlacementAndPresentation(summary, { ...summary, backend: "cloud", spaceId, cloudState });
      if (typeof summary.sessionId === "string") {
        out.sessionId = decodeCloudId8(summary.sessionId) ? summary.sessionId : router.toVirtualId("session", "cloud", spaceId, summary.sessionId);
      }
      if (typeof summary.parentSessionId === "string") {
        out.parentSessionId = decodeCloudId8(summary.parentSessionId) ? summary.parentSessionId : router.toVirtualId("session", "cloud", spaceId, summary.parentSessionId);
      }
      if (typeof summary.workspaceId === "string" && summary.workspaceId.length > 0) {
        out.workspaceId = decodeCloudId8(summary.workspaceId) ? summary.workspaceId : router.toVirtualId("workspace", "cloud", spaceId, summary.workspaceId);
      }
      if (isPlainRecord(summary.projections) && isPlainRecord(summary.projections.values)) {
        out.projections = {
          ...summary.projections,
          values: rewriteProjectionValuesToVirtual(summary.projections.values, spaceId, router)
        };
      }
      return out;
    }
    function rewriteCloudWorkspaceView(view, spaceId, router, cloudState = "connected") {
      const out = preservePlacementAndPresentation(view, { ...view, backend: "cloud", spaceId, cloudState });
      if (typeof view.workspaceId === "string") {
        out.workspaceId = router.toVirtualId("workspace", "cloud", spaceId, view.workspaceId);
      }
      if (Array.isArray(view.sessionIds)) {
        out.sessionIds = view.sessionIds.map((sid) => typeof sid === "string" ? router.toVirtualId("session", "cloud", spaceId, sid) : sid);
      }
      return out;
    }
    function rewriteCloudWorkspaceBaseline(baseline, spaceId, router, cloudState = "connected") {
      const mapSessionList = (list) => Array.isArray(list) ? list.map((sid) => typeof sid === "string" ? router.toVirtualId("session", "cloud", spaceId, sid) : sid) : [];
      return {
        ...baseline,
        items: Array.isArray(baseline.items) ? baseline.items.map((item) => isPlainRecord(item) ? rewriteCloudWorkspaceView(item, spaceId, router, cloudState) : item) : [],
        archivedSessionIds: mapSessionList(baseline.archivedSessionIds),
        pinnedSessionIds: mapSessionList(baseline.pinnedSessionIds)
      };
    }
    function rewriteIdArray(list, kind, spaceId, router) {
      if (!Array.isArray(list)) return list;
      return list.map((id) => typeof id === "string" ? router.toVirtualId(kind, "cloud", spaceId, id) : id);
    }
    function rewriteSessionListToVirtual(value, spaceId, router, cloudState) {
      if (!Array.isArray(value.items)) return value;
      return {
        ...value,
        items: value.items.map((item) => isPlainRecord(item) ? rewriteCloudSessionSummary(item, spaceId, router, cloudState) : item)
      };
    }
    function rewriteSessionSearchToVirtual(value, spaceId, router, cloudState) {
      if (!Array.isArray(value.items)) return value;
      return {
        ...value,
        items: value.items.map((item) => {
          if (!isPlainRecord(item) || typeof item.sessionId !== "string") return item;
          return preservePlacementAndPresentation(item, {
            ...item,
            sessionId: decodeCloudId8(item.sessionId) ? item.sessionId : router.toVirtualId("session", "cloud", spaceId, item.sessionId),
            ...typeof item.workspaceId === "string" && item.workspaceId.length > 0 ? {
              workspaceId: decodeCloudId8(item.workspaceId) ? item.workspaceId : router.toVirtualId("workspace", "cloud", spaceId, item.workspaceId)
            } : {},
            backend: "cloud",
            spaceId,
            cloudState
          });
        })
      };
    }
    function rewriteSessionProjectionsToVirtual(value, spaceId, router, cloudState) {
      const values = isPlainRecord(value.values) ? rewriteProjectionValuesToVirtual(value.values, spaceId, router) : value.values;
      return { ...value, values, backend: "cloud", spaceId, cloudState };
    }
    function rewriteSessionFollowFrameToVirtual(frame, spaceId, router) {
      if (frame.type !== "snapshot" && frame.type !== "baseline" || !isPlainRecord(frame.header)) return frame;
      const header = { ...frame.header };
      if (typeof header.id === "string") {
        header.id = router.toVirtualId("session", "cloud", spaceId, header.id);
      }
      if (typeof header.parentSession === "string") {
        header.parentSession = router.toVirtualId("session", "cloud", spaceId, header.parentSession);
      }
      const next = { ...frame, header };
      if (isPlainRecord(frame.projections) && isPlainRecord(frame.projections.values)) {
        next.projections = {
          ...frame.projections,
          values: rewriteProjectionValuesToVirtual(frame.projections.values, spaceId, router)
        };
      }
      return next;
    }
    function rewriteWorkspaceFollowFrameToVirtual(frame, spaceId, router, cloudState) {
      switch (frame.type) {
        case "baseline":
        case "replace":
          return isPlainRecord(frame.value) ? { ...frame, value: rewriteCloudWorkspaceBaseline(frame.value, spaceId, router, cloudState) } : frame;
        case "upsert":
          return isPlainRecord(frame.workspace) ? { ...frame, workspace: rewriteCloudWorkspaceView(frame.workspace, spaceId, router, cloudState) } : frame;
        case "remove":
          return typeof frame.workspaceId === "string" ? { ...frame, workspaceId: router.toVirtualId("workspace", "cloud", spaceId, frame.workspaceId) } : frame;
        case "order":
          return { ...frame, workspaceIds: rewriteIdArray(frame.workspaceIds, "workspace", spaceId, router) };
        case "archived":
          return { ...frame, archivedSessionIds: rewriteIdArray(frame.archivedSessionIds, "session", spaceId, router) };
        case "pinned":
          return { ...frame, pinnedSessionIds: rewriteIdArray(frame.pinnedSessionIds, "session", spaceId, router) };
        default:
          return frame;
      }
    }
    function rewriteWorkspaceValueToVirtual(normalized, value, spaceId, router, cloudState) {
      if (normalized === "workspace/follow") {
        return rewriteWorkspaceFollowFrameToVirtual(value, spaceId, router, cloudState);
      }
      const out = { ...value };
      if (isPlainRecord(value.workspace)) {
        out.workspace = rewriteCloudWorkspaceView(value.workspace, spaceId, router, cloudState);
      }
      if (Array.isArray(value.workspaceIds)) {
        out.workspaceIds = rewriteIdArray(value.workspaceIds, "workspace", spaceId, router);
      }
      if (Array.isArray(value.archivedSessionIds)) {
        out.archivedSessionIds = rewriteIdArray(value.archivedSessionIds, "session", spaceId, router);
      }
      if (Array.isArray(value.pinnedSessionIds)) {
        out.pinnedSessionIds = rewriteIdArray(value.pinnedSessionIds, "session", spaceId, router);
      }
      return out;
    }
    function rewriteValueToVirtual(endpoint, value, spaceId, router, cloudState = "connected") {
      if (!isPlainRecord(value)) return value;
      const normalized = normalizeEndpoint2(endpoint);
      if (normalized === "session/ensureBlank") {
        if (typeof value.sessionId !== "string") return value;
        const rewrittenSession = isPlainRecord(value.session) ? rewriteCloudSessionSummary(value.session, spaceId, router, cloudState) : null;
        const out = preservePlacementAndPresentation(value, {
          ...value,
          sessionId: router.toVirtualId("session", "cloud", spaceId, value.sessionId),
          backend: "cloud",
          spaceId,
          ...rewrittenSession ? { session: rewrittenSession } : {},
          ...isPlainRecord(value.baseline) ? { baseline: rewriteSessionFollowFrameToVirtual(value.baseline, spaceId, router) } : {}
        });
        if (rewrittenSession) {
          preservePlacementAndPresentation(rewrittenSession, out, { onlyMissing: true });
        }
        return out;
      }
      if (normalized === "session/create" || normalized === "session/fork") {
        if (typeof value.sessionId !== "string") return value;
        return preservePlacementAndPresentation(value, {
          ...value,
          sessionId: router.toVirtualId("session", "cloud", spaceId, value.sessionId),
          backend: "cloud",
          spaceId
        });
      }
      if (normalized === "session/delete") {
        return {
          ...value,
          deletedSessionIds: rewriteIdArray(value.deletedSessionIds, "session", spaceId, router),
          archivedSessionIds: rewriteIdArray(value.archivedSessionIds, "session", spaceId, router)
        };
      }
      if (normalized === "session/list") return rewriteSessionListToVirtual(value, spaceId, router, cloudState);
      if (normalized === "session/search") return rewriteSessionSearchToVirtual(value, spaceId, router, cloudState);
      if (normalized === "session/projections") return rewriteSessionProjectionsToVirtual(value, spaceId, router, cloudState);
      if (normalized === "session/follow") return rewriteSessionFollowFrameToVirtual(value, spaceId, router);
      if (normalized.startsWith("workspace/")) return rewriteWorkspaceValueToVirtual(normalized, value, spaceId, router, cloudState);
      return value;
    }
    module2.exports = {
      rewriteCloudSessionSummary,
      rewritePayloadToRaw,
      rewriteProjectionValuesToVirtual,
      rewriteValueToVirtual
    };
  }
});

// src/shared/cloud-multiplexer/visibility.js
var require_visibility = __commonJS({
  "src/shared/cloud-multiplexer/visibility.js"(exports, module2) {
    "use strict";
    var { decodeCloudId: decodeCloudId8, isPlainRecord } = require_id_routing();
    var MANAGED_OWNER_PREFIXES = Object.freeze(["dsh-bots:", "dsh-whale:"]);
    var MANAGED_OWNER_EXACT = /* @__PURE__ */ new Set(["dsh-bots", "dsh-whale"]);
    function isManagedBotOwnerTag2(owner) {
      if (typeof owner !== "string") return false;
      const clean = owner.trim();
      if (!clean) return false;
      if (MANAGED_OWNER_EXACT.has(clean)) return true;
      return MANAGED_OWNER_PREFIXES.some((prefix) => clean.startsWith(prefix));
    }
    function readOwnerTagFromRecord(record) {
      if (!isPlainRecord(record)) return "";
      const candidates = [
        isPlainRecord(record.presentation) ? record.presentation.owner : void 0,
        record.ownerTag,
        record.owner_tag,
        record.owner,
        isPlainRecord(record.projections) && isPlainRecord(record.projections.values) && isPlainRecord(record.projections.values.presentation) ? record.projections.values.presentation.owner : void 0,
        isPlainRecord(record.values) && isPlainRecord(record.values.presentation) ? record.values.presentation.owner : void 0
      ];
      for (const cand of candidates) {
        if (typeof cand === "string" && cand.trim()) return cand.trim();
      }
      return "";
    }
    function isStagingVisibility(record) {
      if (!isPlainRecord(record)) return false;
      const candidates = [
        record.visibilityState,
        record.visibility_state,
        isPlainRecord(record.presentation) ? record.presentation.visibilityState : void 0,
        isPlainRecord(record.projections) && isPlainRecord(record.projections.values) ? record.projections.values.visibilityState : void 0,
        isPlainRecord(record.values) ? record.values.visibilityState : void 0
      ];
      for (const cand of candidates) {
        if (typeof cand === "string" && cand.trim().toLowerCase() === "staging") {
          return true;
        }
      }
      return false;
    }
    function isManagedBotRecord(record) {
      if (!isPlainRecord(record)) return false;
      if (isManagedBotOwnerTag2(readOwnerTagFromRecord(record))) return true;
      if (typeof record.botId === "string" && record.botId.trim().length > 0) return true;
      if (typeof record.bot_id === "string" && record.bot_id.trim().length > 0) return true;
      if (isPlainRecord(record.projections) && isPlainRecord(record.projections.values) && typeof record.projections.values.botId === "string" && record.projections.values.botId.trim().length > 0) {
        return true;
      }
      if (isPlainRecord(record.values) && typeof record.values.botId === "string" && record.values.botId.trim().length > 0) {
        return true;
      }
      return false;
    }
    function requestIncludesManagedOwners(payload) {
      if (!isPlainRecord(payload)) return false;
      const containers = [payload];
      if (isPlainRecord(payload.args)) containers.push(payload.args);
      if (isPlainRecord(payload.options)) containers.push(payload.options);
      if (isPlainRecord(payload.args) && isPlainRecord(payload.args.options)) {
        containers.push(payload.args.options);
      }
      for (const obj of containers) {
        if (obj.includeManagedOwners === true || obj.includeManaged === true) return true;
        if (typeof obj.scope === "string" && obj.scope.trim().toLowerCase() === "managed") return true;
      }
      return false;
    }
    function shouldHideSessionRecord(record, opts = {}) {
      if (isStagingVisibility(record)) return true;
      if (isManagedBotRecord(record)) return opts.includeManagedOwners !== true;
      return false;
    }
    function createVisibilityTracker() {
      const hiddenById = /* @__PURE__ */ new Map();
      function observeSession(sessionId, record) {
        if (typeof sessionId !== "string" || !sessionId) return;
        if (isStagingVisibility(record)) {
          hiddenById.set(sessionId, "staging");
          return;
        }
        if (isManagedBotRecord(record)) {
          hiddenById.set(sessionId, "managed");
          return;
        }
        if (isPlainRecord(record)) {
          const vis = typeof record.visibilityState === "string" ? record.visibilityState.trim().toLowerCase() : typeof record.visibility_state === "string" ? record.visibility_state.trim().toLowerCase() : "";
          if (vis === "active" && hiddenById.get(sessionId) === "staging") {
            hiddenById.delete(sessionId);
          }
        }
      }
      function observeControlChanges(sessionId, changes) {
        if (!sessionId || !Array.isArray(changes)) return;
        for (const change of changes) {
          if (!isPlainRecord(change) || typeof change.key !== "string") continue;
          if (change.key === "visibilityState" && typeof change.val === "string") {
            const lower = change.val.trim().toLowerCase();
            if (lower === "staging") hiddenById.set(sessionId, "staging");
            else if (lower === "active" && hiddenById.get(sessionId) === "staging") hiddenById.delete(sessionId);
          } else if (change.key === "presentation" && isPlainRecord(change.val)) {
            if (isManagedBotOwnerTag2(change.val.owner)) hiddenById.set(sessionId, "managed");
          } else if ((change.key === "ownerTag" || change.key === "owner") && isManagedBotOwnerTag2(change.val)) {
            hiddenById.set(sessionId, "managed");
          } else if (change.key === "botId" && typeof change.val === "string" && change.val.trim()) {
            hiddenById.set(sessionId, "managed");
          }
        }
      }
      function shouldHide(sessionId, record, opts = {}) {
        if (sessionId && record !== void 0) observeSession(sessionId, record);
        if (isStagingVisibility(record)) return true;
        const tracked = sessionId ? hiddenById.get(sessionId) : void 0;
        if (tracked === "staging") return true;
        if (isManagedBotRecord(record) || tracked === "managed") {
          return opts.includeManagedOwners !== true;
        }
        return false;
      }
      function remove(sessionId) {
        hiddenById.delete(sessionId);
      }
      function clearCloudSpace(spaceId) {
        for (const sid of [...hiddenById.keys()]) {
          if (decodeCloudId8(sid)?.spaceId === spaceId) hiddenById.delete(sid);
        }
      }
      return {
        observeSession,
        observeControlChanges,
        shouldHide,
        remove,
        clearCloudSpace
      };
    }
    module2.exports = {
      createVisibilityTracker,
      isManagedBotOwnerTag: isManagedBotOwnerTag2,
      isStagingVisibility,
      requestIncludesManagedOwners,
      shouldHideSessionRecord
    };
  }
});

// src/shared/cloud-multiplexer/stream-utils.js
var require_stream_utils = __commonJS({
  "src/shared/cloud-multiplexer/stream-utils.js"(exports, module2) {
    "use strict";
    var { isPlainRecord } = require_id_routing();
    function rpcError(code, message, details = {}) {
      return { ok: false, error: { code, message, details } };
    }
    function errorToRpcFailure(error, fallbackCode = "gateway/internal") {
      if (isPlainRecord(error) && typeof error.code === "string" && typeof error.message === "string") {
        const details = isPlainRecord(error.details) ? error.details : {};
        return rpcError(error.code, error.message, details);
      }
      const message = error instanceof Error ? error.message : String(error);
      const code = isPlainRecord(error) && typeof error.code === "string" ? error.code : fallbackCode;
      return rpcError(code, message, {});
    }
    function combineSignals(signals) {
      const controller = new AbortController();
      const cleanups = [];
      const abort = (reason) => {
        if (!controller.signal.aborted) {
          controller.abort(reason instanceof Error ? reason : new Error("stream aborted", { cause: reason }));
        }
      };
      for (const source of signals) {
        if (!source) continue;
        if (source.aborted) {
          abort(source.reason);
          return { signal: controller.signal, abort, dispose: () => {
          } };
        }
        const handler = () => {
          abort(source.reason);
        };
        source.addEventListener("abort", handler, { once: true });
        cleanups.push({ source, handler });
      }
      return {
        signal: controller.signal,
        abort,
        dispose: () => {
          for (const { source, handler } of cleanups) {
            source.removeEventListener("abort", handler);
          }
          cleanups.length = 0;
        }
      };
    }
    function computeBackoffMs(attempt, opts = {}) {
      const base = opts.backoffBaseMs ?? 500;
      const factor = opts.backoffFactor ?? 2;
      const maxMs = opts.backoffMaxMs ?? 3e4;
      const cap = Math.min(maxMs, base * factor ** Math.max(0, attempt - 1));
      if (opts.jitter === false) return cap;
      return cap * (0.5 + Math.random() * 0.5);
    }
    var AsyncQueue = class {
      constructor() {
        this.entries = [];
        this.wake = void 0;
        this.closed = false;
      }
      /** @param {T} value */
      push(value) {
        if (this.closed) return;
        this.entries.push({ kind: "item", value });
        this.notify();
      }
      end() {
        if (this.closed) return;
        this.closed = true;
        this.entries.push({ kind: "end" });
        this.notify();
      }
      /** @param {unknown} error */
      fail(error) {
        if (this.closed) return;
        this.closed = true;
        this.entries.push({ kind: "error", error });
        this.notify();
      }
      notify() {
        const fn = this.wake;
        this.wake = void 0;
        if (fn) fn();
      }
      /**
       * @param {AbortSignal} [signal]
       * @param {() => void | Promise<void>} [onFinally]
       * @returns {AsyncGenerator<T>}
       */
      async *iterate(signal, onFinally) {
        const onAbort = () => {
          this.end();
        };
        if (signal) {
          if (signal.aborted) {
            if (onFinally) await onFinally();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
        }
        try {
          while (true) {
            if (this.entries.length === 0) {
              await new Promise((resolve) => {
                this.wake = () => resolve(void 0);
              });
              continue;
            }
            const next = this.entries.shift();
            if (!next) continue;
            if (next.kind === "item") {
              yield next.value;
              continue;
            }
            if (next.kind === "error") throw next.error;
            return;
          }
        } finally {
          if (signal) signal.removeEventListener("abort", onAbort);
          if (onFinally) await onFinally();
        }
      }
    };
    function createFetchRpc(doFetch, openStream) {
      let seq = 0;
      return {
        async call(channel, endpoint, payload, signal) {
          seq += 1;
          const rpcId = `mux-rpc-${seq}`;
          const route = `${channel}/${endpoint}`.replace(/^\/+/, "");
          const response = await doFetch(route, {
            method: "POST",
            headers: { "content-type": "application/json" },
            credentials: "include",
            body: JSON.stringify({ type: "client-request", rpcId, method: endpoint, payload }),
            ...signal ? { signal } : {}
          });
          if (!response.ok) {
            throw new Error(`transport failure for ${channel}/${endpoint}: HTTP ${response.status}`);
          }
          const parsed = (
            /** @type {{ result?: RpcResult }} */
            await response.json()
          );
          if (!parsed || !parsed.result) {
            throw new TypeError(`connection: invalid server-response envelope for ${endpoint}`);
          }
          return parsed.result;
        },
        ...openStream ? {
          open(channel, endpoint, payload, signal, uplink) {
            if (channel !== "/api") {
              throw new Error(`connection: streams require the /api channel, got ${JSON.stringify(channel)}`);
            }
            return openStream(endpoint, payload, signal, uplink);
          }
        } : {}
      };
    }
    function normalizeBackend(kind, input) {
      if (!input || typeof input !== "object") {
        throw new TypeError(`cloud-multiplexer: ${kind} backend descriptor must be an object`);
      }
      const spaceId = kind === "local" ? "local" : input.spaceId || "default";
      let rpc;
      if (input.rpc && typeof input.rpc.call === "function") {
        rpc = input.rpc;
      } else if (typeof input.call === "function") {
        rpc = {
          call: input.call.bind(input),
          ...typeof input.open === "function" ? { open: input.open.bind(input) } : {}
        };
      } else if (typeof input.fetch === "function") {
        rpc = createFetchRpc(input.fetch, input.openStream);
      } else if (typeof input.openStream === "function") {
        const openStream = input.openStream;
        rpc = {
          call: async () => rpcError("gateway/unavailable", `${kind} backend has no unary rpc caller`),
          open: (_channel, endpoint, payload, signal, uplink) => openStream(endpoint, payload, signal, uplink)
        };
      } else {
        throw new TypeError(`cloud-multiplexer: ${kind} backend must provide rpc, call, or fetch`);
      }
      const isAvailable = () => {
        if (typeof input.isAvailable === "function") return Boolean(input.isAvailable());
        if (input.connected === false || input.authenticated === false) return false;
        return true;
      };
      return {
        kind,
        spaceId,
        rpc,
        ...typeof input.fetch === "function" ? { fetch: input.fetch } : {},
        isAvailable,
        raw: input
      };
    }
    function collectCloudBackends(cloud, clouds) {
      const map = /* @__PURE__ */ new Map();
      const add = (item) => {
        if (!item) return;
        const normalized = normalizeBackend("cloud", item);
        map.set(normalized.spaceId, normalized);
      };
      add(cloud);
      if (clouds instanceof Map) {
        for (const item of clouds.values()) add(item);
      } else if (Array.isArray(clouds)) {
        for (const item of clouds) add(item);
      }
      return map;
    }
    function withOptionalTimeout(promise, timeoutMs, label) {
      if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        return promise;
      }
      return new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(new Error(`${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
        promise.then(
          (value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
          },
          (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(error);
          }
        );
      });
    }
    module2.exports = {
      AsyncQueue,
      collectCloudBackends,
      combineSignals,
      computeBackoffMs,
      errorToRpcFailure,
      normalizeBackend,
      rpcError,
      withOptionalTimeout
    };
  }
});

// src/shared/cloud-multiplexer/events-mux.js
var require_events_mux = __commonJS({
  "src/shared/cloud-multiplexer/events-mux.js"(exports, module2) {
    "use strict";
    var {
      createSelfEchoTracker,
      decodeCloudEventId,
      encodeCloudEventId,
      isPlainRecord,
      normalizeEndpoint: normalizeEndpoint2
    } = require_id_routing();
    var { rewriteCloudSessionSummary } = require_wire_rewriter();
    var { createVisibilityTracker } = require_visibility();
    var {
      AsyncQueue,
      collectCloudBackends,
      combineSignals,
      computeBackoffMs,
      errorToRpcFailure,
      normalizeBackend,
      rpcError
    } = require_stream_utils();
    var SESSION_SCOPED_EMITS = /* @__PURE__ */ new Set([
      "api-session/added",
      "api-session/removed",
      "api-session/deleted",
      "api-session/status",
      "api-session/activity",
      "api-session/error",
      "agent-preset/selected",
      "goal/activation-changed"
    ]);
    function translateSessionAddedEmit(rawArgs, spaceId, router, visibility, selfEcho, isSessionActivelyFollowed) {
      const first = isPlainRecord(rawArgs[0]) ? rewriteCloudSessionSummary(rawArgs[0], spaceId, router, "connected") : rawArgs[0];
      if (isPlainRecord(first) && typeof first.sessionId === "string") {
        selfEcho?.observe("session", first.sessionId, first);
        if (selfEcho?.shouldSuppress("session", first.sessionId, first)) return null;
        visibility?.observeSession(first.sessionId, first);
        const allowManagedRecovery = typeof isSessionActivelyFollowed === "function" && isSessionActivelyFollowed(first.sessionId);
        if (visibility?.shouldHide(first.sessionId, first, { includeManagedOwners: allowManagedRecovery })) return null;
      }
      return { type: "emit", event: "api-session/added", args: [first, ...rawArgs.slice(1)] };
    }
    function translateGoalActivationEmit(rawArgs, spaceId, router, selfEcho) {
      const first = isPlainRecord(rawArgs[0]) && typeof rawArgs[0].sessionId === "string" ? { ...rawArgs[0], sessionId: router.toVirtualId("session", "cloud", spaceId, rawArgs[0].sessionId) } : rawArgs[0];
      if (isPlainRecord(first) && typeof first.sessionId === "string" && selfEcho?.shouldSuppress("session", first.sessionId, first)) {
        return null;
      }
      return { type: "emit", event: "goal/activation-changed", args: [first, ...rawArgs.slice(1)] };
    }
    function translateSessionIdEmit(eventName, rawArgs, spaceId, router, visibility, selfEcho) {
      const first = typeof rawArgs[0] === "string" ? router.toVirtualId("session", "cloud", spaceId, rawArgs[0]) : rawArgs[0];
      if (typeof first === "string") {
        const isRemoval = eventName === "api-session/removed" || eventName === "api-session/deleted";
        const meta = isPlainRecord(rawArgs[1]) ? rawArgs[1] : void 0;
        if (selfEcho?.shouldSuppress("session", first, meta)) {
          if (isRemoval) selfEcho.remove("session", first);
          return null;
        }
        if (isRemoval) selfEcho?.remove("session", first);
        const isActivity = eventName === "api-session/status" || eventName === "api-session/activity";
        if (isActivity && visibility?.shouldHide(first, void 0, { includeManagedOwners: false })) {
          return null;
        }
      }
      return { type: "emit", event: eventName, args: [first, ...rawArgs.slice(1)] };
    }
    function translateCloudEmitFrame(frame, spaceId, router, visibility, selfEcho, isSessionActivelyFollowed) {
      const eventName = typeof frame.event === "string" ? frame.event : "";
      if (!SESSION_SCOPED_EMITS.has(eventName)) return null;
      const rawArgs = Array.isArray(frame.args) ? frame.args : [];
      if (eventName === "api-session/added") {
        return translateSessionAddedEmit(rawArgs, spaceId, router, visibility, selfEcho, isSessionActivelyFollowed);
      }
      if (eventName === "goal/activation-changed") {
        return translateGoalActivationEmit(rawArgs, spaceId, router, selfEcho);
      }
      return translateSessionIdEmit(eventName, rawArgs, spaceId, router, visibility, selfEcho);
    }
    function translateCloudDownlinkFrame(frame, spaceId, cloudClientId, router, pendingCloudEvents, generationEventIds, visibility, selfEcho, isSessionActivelyFollowed) {
      if (frame.type === "emit") {
        return translateCloudEmitFrame(frame, spaceId, router, visibility, selfEcho, isSessionActivelyFollowed);
      }
      if (frame.type === "cancel" && typeof frame.eventId === "string") {
        const virtualEventId = encodeCloudEventId(spaceId, frame.eventId);
        pendingCloudEvents.delete(virtualEventId);
        generationEventIds.delete(virtualEventId);
        return { type: "cancel", eventId: virtualEventId };
      }
      if ((frame.type === "waterfall" || frame.type === "invoke") && typeof frame.eventId === "string") {
        const virtualAgentId = typeof frame.agentId === "string" ? router.toVirtualId("session", "cloud", spaceId, frame.agentId) : frame.agentId;
        if (typeof virtualAgentId === "string" && selfEcho?.shouldSuppress("session", virtualAgentId, frame)) {
          return null;
        }
        const virtualEventId = encodeCloudEventId(spaceId, frame.eventId);
        pendingCloudEvents.set(virtualEventId, {
          spaceId,
          rawEventId: frame.eventId,
          cloudClientId
        });
        generationEventIds.add(virtualEventId);
        return {
          ...frame,
          eventId: virtualEventId,
          ...virtualAgentId === void 0 ? {} : { agentId: virtualAgentId }
        };
      }
      return null;
    }
    function sleepOrWake(ms, signal, waiters) {
      if (signal.aborted) return Promise.resolve();
      return new Promise((resolve) => {
        const timer = setTimeout(done, Math.max(0, ms));
        if (typeof timer.unref === "function") timer.unref();
        function done() {
          clearTimeout(timer);
          waiters.delete(done);
          signal.removeEventListener("abort", done);
          resolve();
        }
        waiters.add(done);
        signal.addEventListener("abort", done, { once: true });
      });
    }
    function waitForWake(signal, waiters) {
      if (signal.aborted) return Promise.resolve();
      return new Promise((resolve) => {
        function done() {
          waiters.delete(done);
          signal.removeEventListener("abort", done);
          resolve();
        }
        waiters.add(done);
        signal.addEventListener("abort", done, { once: true });
      });
    }
    function extractEventResultArgs(payload) {
      if (!isPlainRecord(payload)) return null;
      if (isPlainRecord(payload.args)) {
        return { hasArgsWrapper: true, args: payload.args };
      }
      if (typeof payload.eventId === "string") {
        return { hasArgsWrapper: false, args: payload };
      }
      return null;
    }
    function createEventsMultiplexer(options) {
      const { createIdRouter } = require_id_routing();
      const router = options.router || createIdRouter();
      const visibility = options.visibility || createVisibilityTracker();
      const selfEcho = options.selfEcho || createSelfEchoTracker(options.getSelfMachineId ?? options.selfMachineId);
      const localBackend = normalizeBackend("local", options.local);
      const cloudBackends = collectCloudBackends(options.cloud, options.clouds);
      const activeCloudClientIds = /* @__PURE__ */ new Map();
      const pendingCloudEvents = /* @__PURE__ */ new Map();
      const cloudStates = /* @__PURE__ */ new Map();
      const wakeWaiters = /* @__PURE__ */ new Set();
      const reconnectRequestedSpaces = /* @__PURE__ */ new Set();
      const recoveryListeners = /* @__PURE__ */ new Set();
      const stateListeners = /* @__PURE__ */ new Set();
      const activeVirtualQueues = /* @__PURE__ */ new Set();
      const activeVirtualEmitters = /* @__PURE__ */ new Set();
      const activeCloudPumps = /* @__PURE__ */ new Set();
      let disposed = false;
      for (const spaceId of cloudBackends.keys()) {
        cloudStates.set(spaceId, "disconnected");
      }
      const setCloudState = (spaceId, state, attempt, error) => {
        const prev = cloudStates.get(spaceId);
        cloudStates.set(spaceId, state);
        if (prev === state && error === void 0) return;
        const payload = { spaceId, state, attempt, ...error === void 0 ? {} : { error } };
        try {
          options.onCloudStateChange?.(payload);
        } catch (err) {
          options.onCloudError?.({ spaceId, error: err });
        }
        for (const listener of [...stateListeners]) {
          try {
            listener(payload);
          } catch (err) {
            options.onCloudError?.({ spaceId, error: err });
          }
        }
      };
      const emitRecovered = (info) => {
        try {
          options.onCloudRecovered?.(info);
        } catch (err) {
          options.onCloudError?.({ spaceId: info.spaceId, error: err });
        }
        for (const listener of [...recoveryListeners]) {
          try {
            listener(info);
          } catch (err) {
            options.onCloudError?.({ spaceId: info.spaceId, error: err });
          }
        }
      };
      const wakeAll = () => {
        for (const fn of [...wakeWaiters]) fn();
      };
      const cancelOrphanedCloudEvents = (generationEventIds, emit) => {
        for (const virtualEventId of generationEventIds) {
          pendingCloudEvents.delete(virtualEventId);
          emit({ type: "cancel", eventId: virtualEventId });
        }
        generationEventIds.clear();
      };
      const pumpCloudGeneration = async (backend, payload, signal, emit, progress) => {
        const { spaceId } = backend;
        if (typeof backend.rpc.open !== "function") {
          throw new Error(`events-mux: cloud backend "${spaceId}" has no open() stream carrier`);
        }
        const generationEventIds = /* @__PURE__ */ new Set();
        let generationClientId;
        try {
          const iterable = backend.rpc.open("/api", "$events", payload, signal);
          for await (const rawFrame of iterable) {
            if (signal.aborted) break;
            if (!isPlainRecord(rawFrame)) continue;
            if (generationClientId === void 0) {
              if (rawFrame.type !== "ready" || typeof rawFrame.clientId !== "string" || rawFrame.clientId.length === 0) {
                throw new TypeError(`events-mux: cloud "$events" for "${spaceId}" did not begin with ready`);
              }
              generationClientId = rawFrame.clientId;
              activeCloudClientIds.set(spaceId, generationClientId);
              const prevAttempt = progress.attempt;
              const isReconnect = progress.hasConnected;
              progress.attempt = 0;
              progress.hasConnected = true;
              setCloudState(spaceId, "connected", 0);
              emitRecovered({
                spaceId,
                clientId: generationClientId,
                host: rawFrame.host,
                attempt: prevAttempt,
                isReconnect
              });
              continue;
            }
            const translated = translateCloudDownlinkFrame(
              rawFrame,
              spaceId,
              generationClientId,
              router,
              pendingCloudEvents,
              generationEventIds,
              visibility,
              selfEcho,
              options.isSessionActivelyFollowed
            );
            if (translated !== null) emit(translated);
          }
        } finally {
          if (generationClientId !== void 0 && activeCloudClientIds.get(spaceId) === generationClientId) {
            activeCloudClientIds.delete(spaceId);
          }
          cancelOrphanedCloudEvents(generationEventIds, emit);
        }
      };
      const runCloudPump = async (spaceId, payload, streamSignal, emit) => {
        const progress = { attempt: 0, hasConnected: false };
        let genController = null;
        const pumpEntry = {
          spaceId,
          abort: () => {
            genController?.abort(new Error("cloud backend removed or reconnecting"));
          }
        };
        activeCloudPumps.add(pumpEntry);
        try {
          while (!streamSignal.aborted && !disposed) {
            const backend = cloudBackends.get(spaceId);
            if (!backend) break;
            if (!backend.isAvailable()) {
              setCloudState(spaceId, "disconnected", progress.attempt);
              await waitForWake(streamSignal, wakeWaiters);
              continue;
            }
            const state = progress.attempt === 0 ? "connecting" : "reconnecting";
            setCloudState(spaceId, state, progress.attempt);
            const joined = combineSignals([streamSignal]);
            genController = new AbortController();
            const genSignal = combineSignals([joined.signal, genController.signal]);
            try {
              await pumpCloudGeneration(backend, payload, genSignal.signal, emit, progress);
              if (!streamSignal.aborted && !disposed && cloudBackends.has(spaceId)) {
                throw new Error(`cloud "$events" stream for "${spaceId}" ended unexpectedly`);
              }
            } catch (error) {
              if (streamSignal.aborted || disposed || !cloudBackends.has(spaceId)) break;
              options.onCloudError?.({ spaceId, error });
              if (reconnectRequestedSpaces.delete(spaceId)) {
                progress.attempt = 0;
                continue;
              }
              progress.attempt += 1;
              setCloudState(spaceId, "reconnecting", progress.attempt, error);
              const delay = computeBackoffMs(progress.attempt, options);
              await sleepOrWake(delay, streamSignal, wakeWaiters);
            } finally {
              genController = null;
              genSignal.dispose();
              joined.dispose();
            }
          }
        } finally {
          activeCloudPumps.delete(pumpEntry);
          if (cloudBackends.has(spaceId) && !disposed) {
            setCloudState(spaceId, "disconnected", 0);
          }
        }
      };
      function openVirtualEventsStream(payload, signal) {
        if (typeof localBackend.rpc.open !== "function") {
          throw new Error("events-mux: local backend has no open() stream carrier");
        }
        const localOpen = localBackend.rpc.open;
        const queue = new AsyncQueue();
        activeVirtualQueues.add(queue);
        const localCleanup = combineSignals([signal]);
        const localSignal = localCleanup.signal;
        const startedSpaces = /* @__PURE__ */ new Set();
        const preReadyCloudFrames = [];
        let localReady = false;
        const emitFromCloud = (frame) => {
          if (localSignal.aborted || disposed) return;
          if (!localReady) {
            preReadyCloudFrames.push(frame);
            return;
          }
          queue.push(frame);
        };
        activeVirtualEmitters.add(emitFromCloud);
        const ensureCloudPumps = () => {
          if (localSignal.aborted || disposed) return;
          for (const spaceId of cloudBackends.keys()) {
            if (startedSpaces.has(spaceId)) continue;
            startedSpaces.add(spaceId);
            void runCloudPump(spaceId, payload, localSignal, emitFromCloud).finally(() => {
              startedSpaces.delete(spaceId);
            });
          }
        };
        const wakeListener = () => {
          ensureCloudPumps();
        };
        wakeWaiters.add(wakeListener);
        void (async () => {
          try {
            ensureCloudPumps();
            for await (const frame of localOpen("/api", "$events", payload, localSignal)) {
              if (!localReady) {
                localReady = true;
                queue.push(frame);
                while (preReadyCloudFrames.length > 0) {
                  const buffered = preReadyCloudFrames.shift();
                  if (buffered) queue.push(buffered);
                }
              } else {
                queue.push(frame);
              }
            }
            queue.end();
          } catch (error) {
            if (localSignal.aborted) queue.end();
            else queue.fail(error);
          } finally {
            wakeWaiters.delete(wakeListener);
            activeVirtualEmitters.delete(emitFromCloud);
            localCleanup.abort();
            localCleanup.dispose();
            activeVirtualQueues.delete(queue);
          }
        })();
        return queue.iterate(localSignal, () => {
          wakeWaiters.delete(wakeListener);
          activeVirtualEmitters.delete(emitFromCloud);
          localCleanup.abort();
          localCleanup.dispose();
          activeVirtualQueues.delete(queue);
        });
      }
      async function routeEventResult(endpoint, payload, signal) {
        const extracted = extractEventResultArgs(payload);
        if (!extracted) {
          return localBackend.rpc.call("/api", endpoint, payload, signal);
        }
        const decoded = decodeCloudEventId(extracted.args.eventId);
        if (!decoded) {
          return localBackend.rpc.call("/api", endpoint, payload, signal);
        }
        const fullEventId = (
          /** @type {string} */
          extracted.args.eventId
        );
        const pending = pendingCloudEvents.get(fullEventId);
        pendingCloudEvents.delete(fullEventId);
        const targetClientId = pending?.cloudClientId ?? activeCloudClientIds.get(decoded.spaceId);
        const cloudBackend = cloudBackends.get(decoded.spaceId);
        if (!cloudBackend || !targetClientId) {
          return rpcError(
            "gateway/carrier-lost",
            `cloud event stream for space "${decoded.spaceId}" is not connected`,
            { spaceId: decoded.spaceId, eventId: fullEventId }
          );
        }
        const rewrittenArgs = {
          ...extracted.args,
          clientId: targetClientId,
          eventId: decoded.rawEventId
        };
        const forwardedPayload = extracted.hasArgsWrapper ? { args: rewrittenArgs } : rewrittenArgs;
        const targetEndpoint = normalizeEndpoint2(endpoint);
        try {
          return await cloudBackend.rpc.call("/api", targetEndpoint, forwardedPayload, signal);
        } catch (error) {
          return errorToRpcFailure(error, "gateway/carrier-lost");
        }
      }
      function pushSyntheticFrame(frame) {
        if (disposed || !isPlainRecord(frame)) return;
        for (const emit of [...activeVirtualEmitters]) {
          try {
            emit(frame);
          } catch {
          }
        }
      }
      function setCloud(cloud, clouds) {
        const next = collectCloudBackends(cloud, clouds);
        for (const spaceId of [...cloudBackends.keys()]) {
          if (!next.has(spaceId)) {
            cloudBackends.delete(spaceId);
            activeCloudClientIds.delete(spaceId);
            router.clearCloudSpace(spaceId);
            selfEcho.clearCloudSpace(spaceId);
            for (const pump of activeCloudPumps) {
              if (pump.spaceId === spaceId) pump.abort();
            }
            setCloudState(spaceId, "unconfigured", 0);
          }
        }
        for (const [spaceId, backend] of next.entries()) {
          cloudBackends.set(spaceId, backend);
          if (!cloudStates.has(spaceId) || cloudStates.get(spaceId) === "unconfigured") {
            cloudStates.set(spaceId, "disconnected");
          }
        }
        wakeAll();
      }
      function notifyCloudAvailable(spaceId) {
        if (spaceId) reconnectRequestedSpaces.add(spaceId);
        wakeAll();
      }
      function reconnectCloud(spaceId) {
        for (const pump of activeCloudPumps) {
          if (!spaceId || pump.spaceId === spaceId) {
            reconnectRequestedSpaces.add(pump.spaceId);
            pump.abort();
          }
        }
        wakeAll();
      }
      function getCloudState(spaceId) {
        if (spaceId) return cloudStates.get(spaceId) ?? "unconfigured";
        const first = cloudBackends.keys().next().value;
        if (!first) return "unconfigured";
        return cloudStates.get(first) ?? "unconfigured";
      }
      function getCloudClientId(spaceId) {
        const target = spaceId ?? cloudBackends.keys().next().value;
        return target ? activeCloudClientIds.get(target) : void 0;
      }
      function onRecovered(listener) {
        recoveryListeners.add(listener);
        return () => {
          recoveryListeners.delete(listener);
        };
      }
      function onStateChange(listener) {
        stateListeners.add(listener);
        return () => {
          stateListeners.delete(listener);
        };
      }
      function dispose() {
        disposed = true;
        for (const pump of activeCloudPumps) pump.abort();
        wakeAll();
        activeVirtualEmitters.clear();
        for (const queue of activeVirtualQueues) queue.end();
        activeCloudClientIds.clear();
        pendingCloudEvents.clear();
      }
      return {
        cloudBackends,
        dispose,
        getCloudClientId,
        getCloudState,
        notifyCloudAvailable,
        onRecovered,
        onStateChange,
        openVirtualEventsStream,
        pushSyntheticFrame,
        reconnectCloud,
        routeEventResult,
        router,
        setCloud
      };
    }
    module2.exports = {
      createEventsMultiplexer
    };
  }
});

// src/shared/cloud-multiplexer/workspace-aggregator.js
var require_workspace_aggregator = __commonJS({
  "src/shared/cloud-multiplexer/workspace-aggregator.js"(exports, module2) {
    "use strict";
    var { createSelfEchoTracker, isPlainRecord } = require_id_routing();
    var { rewriteValueToVirtual } = require_wire_rewriter();
    var {
      createVisibilityTracker,
      requestIncludesManagedOwners,
      shouldHideSessionRecord
    } = require_visibility();
    var {
      AsyncQueue,
      combineSignals
    } = require_stream_utils();
    function mergeUniqueStrings(arrays) {
      const out = [];
      const seen = /* @__PURE__ */ new Set();
      for (const list of arrays) {
        if (!Array.isArray(list)) continue;
        for (const item of list) {
          if (typeof item === "string" && !seen.has(item)) {
            seen.add(item);
            out.push(item);
          }
        }
      }
      return out;
    }
    function upsertWorkspaceInState(state, workspace) {
      const items = Array.isArray(state.items) ? [...state.items] : [];
      const idx = items.findIndex((item) => isPlainRecord(item) && item.workspaceId === workspace.workspaceId);
      if (idx === -1) items.unshift(workspace);
      else items[idx] = workspace;
      state.items = items;
    }
    function reorderWorkspacesInState(state, workspaceIds) {
      if (!Array.isArray(state.items)) return;
      const rank = new Map(workspaceIds.map((id, index) => [id, index]));
      state.items = [...state.items].sort((left, right) => {
        const lId = isPlainRecord(left) ? left.workspaceId : "";
        const rId = isPlainRecord(right) ? right.workspaceId : "";
        return (rank.get(lId) ?? Number.MAX_SAFE_INTEGER) - (rank.get(rId) ?? Number.MAX_SAFE_INTEGER);
      });
    }
    function applyWorkspaceIncrementToState(state, frame) {
      switch (frame.type) {
        case "baseline":
        case "replace": {
          if (!isPlainRecord(frame.value)) return;
          state.items = Array.isArray(frame.value.items) ? [...frame.value.items] : [];
          state.archivedSessionIds = Array.isArray(frame.value.archivedSessionIds) ? [...frame.value.archivedSessionIds] : [];
          state.pinnedSessionIds = Array.isArray(frame.value.pinnedSessionIds) ? [...frame.value.pinnedSessionIds] : [];
          if (typeof frame.value.scratchCwd === "string") state.scratchCwd = frame.value.scratchCwd;
          if (Array.isArray(frame.value.remoteScratchCwds)) state.remoteScratchCwds = [...frame.value.remoteScratchCwds];
          else delete state.remoteScratchCwds;
          return;
        }
        case "upsert":
          if (isPlainRecord(frame.workspace)) upsertWorkspaceInState(state, frame.workspace);
          return;
        case "remove":
          if (typeof frame.workspaceId === "string" && Array.isArray(state.items)) {
            state.items = state.items.filter((item) => !isPlainRecord(item) || item.workspaceId !== frame.workspaceId);
          }
          return;
        case "order":
          if (Array.isArray(frame.workspaceIds)) reorderWorkspacesInState(state, frame.workspaceIds);
          return;
        case "archived":
          if (Array.isArray(frame.archivedSessionIds)) state.archivedSessionIds = [...frame.archivedSessionIds];
          return;
        case "pinned":
          if (Array.isArray(frame.pinnedSessionIds)) state.pinnedSessionIds = [...frame.pinnedSessionIds];
          return;
        default:
          return;
      }
    }
    function registerLocalWorkspaceBaseline(value, router) {
      if (Array.isArray(value.items)) {
        for (const item of value.items) {
          if (!isPlainRecord(item)) continue;
          if (typeof item.workspaceId === "string") router.registerLocal("workspace", item.workspaceId);
          if (Array.isArray(item.sessionIds)) {
            for (const sid of item.sessionIds) {
              if (typeof sid === "string") router.registerLocal("session", sid);
            }
          }
        }
      }
      for (const field of ["archivedSessionIds", "pinnedSessionIds"]) {
        const list = value[field];
        if (!Array.isArray(list)) continue;
        for (const sid of list) {
          if (typeof sid === "string") router.registerLocal("session", sid);
        }
      }
    }
    function markWorkspaceStateCloudStatus(state, spaceId, cloudState) {
      const items = Array.isArray(state.items) ? state.items.map((item) => isPlainRecord(item) ? { ...item, backend: "cloud", spaceId, cloudState } : item) : [];
      return { ...state, items };
    }
    function filterWorkspaceView(workspace, visibility, includeManagedOwners, selfEcho) {
      if (shouldHideSessionRecord(workspace, { includeManagedOwners })) return null;
      const wid = typeof workspace.workspaceId === "string" ? workspace.workspaceId : void 0;
      if (selfEcho) {
        selfEcho.observe("workspace", wid, workspace);
        if (selfEcho.shouldSuppress("workspace", wid, workspace)) return null;
      }
      if (!Array.isArray(workspace.sessionIds)) return workspace;
      const filteredIds = workspace.sessionIds.filter(
        (sid) => typeof sid !== "string" || !visibility.shouldHide(sid, void 0, { includeManagedOwners }) && !selfEcho?.shouldSuppress("session", sid)
      );
      if (filteredIds.length === workspace.sessionIds.length) return workspace;
      return { ...workspace, sessionIds: filteredIds };
    }
    function filterSessionIdList(list, visibility, includeManagedOwners, selfEcho) {
      if (!Array.isArray(list)) return [];
      const out = [];
      for (const sid of list) {
        if (typeof sid === "string" && !visibility.shouldHide(sid, void 0, { includeManagedOwners }) && !selfEcho?.shouldSuppress("session", sid)) {
          out.push(sid);
        }
      }
      return out;
    }
    function collectRemoteScratchCwds(localState, cloudStates, selfEcho) {
      const collected = [];
      const push = (value) => {
        if (typeof value === "string" && value.trim().length > 0) {
          collected.push(value);
        }
      };
      if (Array.isArray(localState.remoteScratchCwds)) {
        for (const entry of localState.remoteScratchCwds) push(entry);
      }
      for (const cs of cloudStates.values()) {
        if (!selfEcho?.shouldSuppress("workspace", void 0, cs)) {
          push(cs.scratchCwd);
        }
        if (Array.isArray(cs.remoteScratchCwds)) {
          for (const entry of cs.remoteScratchCwds) {
            if (typeof entry === "string") {
              push(entry);
            } else if (isPlainRecord(entry) && !selfEcho?.shouldSuppress("workspace", void 0, entry)) {
              push(entry.scratchCwd ?? entry.cwd);
            }
          }
        }
        if (Array.isArray(cs.items)) {
          for (const item of cs.items) {
            if (!isPlainRecord(item)) continue;
            const wid = typeof item.workspaceId === "string" ? item.workspaceId : void 0;
            if (selfEcho?.shouldSuppress("workspace", wid, item)) continue;
            push(item.scratchCwd);
          }
        }
      }
      return mergeUniqueStrings([collected]);
    }
    function enrichLocalWorkspaceGitRemote(workspace, localGitRemoteKeys) {
      if (typeof workspace.gitRemoteKey === "string" && workspace.gitRemoteKey.trim()) {
        return workspace;
      }
      const wsPath = typeof workspace.path === "string" ? workspace.path.trim() : "";
      if (!wsPath) return workspace;
      const cached = localGitRemoteKeys.get(wsPath);
      if (typeof cached === "string" && cached.length > 0) {
        return { ...workspace, gitRemoteKey: cached };
      }
      return workspace;
    }
    function unwrapGitRemoteMap(raw) {
      if (!isPlainRecord(raw)) return null;
      if (isPlainRecord(raw.remotes)) return raw.remotes;
      return raw;
    }
    function collectVisibleCloudWorkspaceSessionIds(rewritten, visibility, includeManagedOwners, selfEcho) {
      const rawWorkspaces = [];
      if ((rewritten.type === "baseline" || rewritten.type === "replace") && isPlainRecord(rewritten.value) && Array.isArray(rewritten.value.items)) {
        rawWorkspaces.push(...rewritten.value.items);
      } else if (rewritten.type === "upsert" && isPlainRecord(rewritten.workspace)) {
        rawWorkspaces.push(rewritten.workspace);
      }
      const out = [];
      const seen = /* @__PURE__ */ new Set();
      for (const ws of rawWorkspaces) {
        if (!isPlainRecord(ws)) continue;
        const filtered = filterWorkspaceView(ws, visibility, includeManagedOwners, selfEcho);
        if (!filtered || !Array.isArray(filtered.sessionIds)) continue;
        for (const sid of filtered.sessionIds) {
          if (typeof sid === "string" && sid && !seen.has(sid)) {
            seen.add(sid);
            out.push(sid);
          }
        }
      }
      return out;
    }
    function buildMergedWorkspaceBaseline(localState, cloudStates, visibility, includeManagedOwners, selfEcho, localGitRemoteKeys, readiness) {
      const cloudItems = [];
      const archivedLists = [filterSessionIdList(localState.archivedSessionIds, visibility, includeManagedOwners)];
      const pinnedLists = [filterSessionIdList(localState.pinnedSessionIds, visibility, includeManagedOwners)];
      for (const cs of cloudStates.values()) {
        if (Array.isArray(cs.items)) {
          for (const item of cs.items) {
            if (!isPlainRecord(item)) {
              cloudItems.push(item);
              continue;
            }
            const filtered = filterWorkspaceView(item, visibility, includeManagedOwners, selfEcho);
            if (filtered) cloudItems.push(filtered);
          }
        }
        archivedLists.push(filterSessionIdList(cs.archivedSessionIds, visibility, includeManagedOwners, selfEcho));
        pinnedLists.push(filterSessionIdList(cs.pinnedSessionIds, visibility, includeManagedOwners, selfEcho));
      }
      const rawLocalItems = Array.isArray(localState.items) ? localState.items : [];
      const localItems = [];
      for (const item of rawLocalItems) {
        if (!isPlainRecord(item)) {
          localItems.push(item);
          continue;
        }
        const filtered = filterWorkspaceView(item, visibility, includeManagedOwners);
        if (filtered) {
          localItems.push(localGitRemoteKeys ? enrichLocalWorkspaceGitRemote(filtered, localGitRemoteKeys) : filtered);
        }
      }
      const remoteScratchCwds = collectRemoteScratchCwds(localState, cloudStates, selfEcho);
      const pendingCloudSpaceIds = readiness ? readiness.pendingSpaceIds : [];
      const cloudSyncPending = Boolean(readiness && readiness.pending);
      return {
        items: [...localItems, ...cloudItems],
        archivedSessionIds: mergeUniqueStrings(archivedLists),
        pinnedSessionIds: mergeUniqueStrings(pinnedLists),
        scratchCwd: typeof localState.scratchCwd === "string" ? localState.scratchCwd : "",
        ...remoteScratchCwds.length > 0 ? { remoteScratchCwds } : {},
        ...cloudSyncPending ? { cloudSyncPending: true, pendingCloudSpaceIds } : { cloudSyncPending: false }
      };
    }
    function createWorkspaceFollowOpener(deps) {
      const { local, router, followCloudSpaces } = deps;
      const cloudBackends = deps.cloudBackends;
      const visibility = deps.visibility || createVisibilityTracker();
      const selfEcho = deps.selfEcho || createSelfEchoTracker(deps.getSelfMachineId ?? deps.selfMachineId);
      const resolveWorkspaceGitRemotes = typeof deps.resolveWorkspaceGitRemotes === "function" ? deps.resolveWorkspaceGitRemotes : null;
      const onCloudWorkspacesSeen = typeof deps.onCloudWorkspacesSeen === "function" ? deps.onCloudWorkspacesSeen : null;
      const localGitRemoteKeys = /* @__PURE__ */ new Map();
      const readyCloudSpaces = /* @__PURE__ */ new Set();
      function getCloudWorkspaceReadiness() {
        const pendingSpaceIds = [];
        const readySpaceIds = [];
        if (cloudBackends) {
          for (const spaceId of cloudBackends.keys()) {
            if (readyCloudSpaces.has(spaceId)) readySpaceIds.push(spaceId);
            else pendingSpaceIds.push(spaceId);
          }
        }
        return {
          pending: pendingSpaceIds.length > 0,
          pendingSpaceIds,
          readySpaceIds
        };
      }
      function clearCloudReadiness(spaceId) {
        readyCloudSpaces.delete(spaceId);
      }
      function openWorkspaceFollow(payload, signal) {
        if (typeof local.rpc.open !== "function") {
          throw new Error("aggregators: local backend has no open() for workspace/follow");
        }
        const includeManagedOwners = requestIncludesManagedOwners(payload);
        const localOpen = local.rpc.open;
        const queue = new AsyncQueue();
        const cleanup = combineSignals([signal]);
        const streamSignal = cleanup.signal;
        const localState = { items: [], archivedSessionIds: [], pinnedSessionIds: [], scratchCwd: "" };
        const cloudStates = /* @__PURE__ */ new Map();
        const inflightGitPaths = /* @__PURE__ */ new Set();
        let baselineEmitted = false;
        const mergedBaseline = () => buildMergedWorkspaceBaseline(
          localState,
          cloudStates,
          visibility,
          includeManagedOwners,
          selfEcho,
          localGitRemoteKeys,
          getCloudWorkspaceReadiness()
        );
        const emitMergedOrder = () => {
          const baseline = mergedBaseline();
          const ids = (
            /** @type {unknown[]} */
            baseline.items.filter(isPlainRecord).map((w) => w.workspaceId).filter((id) => typeof id === "string")
          );
          queue.push({ type: "order", workspaceIds: ids });
        };
        const scheduleLocalGitRemoteEnrichment = (workspaces) => {
          if (!resolveWorkspaceGitRemotes || streamSignal.aborted) return;
          const missingPaths = [];
          for (const ws of workspaces) {
            if (!isPlainRecord(ws)) continue;
            if (typeof ws.gitRemoteKey === "string" && ws.gitRemoteKey.trim()) continue;
            const wsPath = typeof ws.path === "string" ? ws.path.trim() : "";
            if (!wsPath || localGitRemoteKeys.has(wsPath) || inflightGitPaths.has(wsPath)) continue;
            inflightGitPaths.add(wsPath);
            missingPaths.push(wsPath);
          }
          if (missingPaths.length === 0) return;
          void Promise.resolve().then(() => resolveWorkspaceGitRemotes(missingPaths)).then((rawResult) => {
            const map = unwrapGitRemoteMap(rawResult);
            let enriched = false;
            for (const wsPath of missingPaths) {
              inflightGitPaths.delete(wsPath);
              const rawKey = map ? map[wsPath] : null;
              const key = typeof rawKey === "string" && rawKey.trim() ? rawKey.trim() : null;
              const prev = localGitRemoteKeys.get(wsPath);
              localGitRemoteKeys.set(wsPath, key);
              if (key && key !== prev) enriched = true;
            }
            if (enriched && baselineEmitted && !streamSignal.aborted) {
              queue.push({ type: "replace", value: mergedBaseline() });
            }
          }).catch(() => {
            for (const wsPath of missingPaths) inflightGitPaths.delete(wsPath);
          });
        };
        const handleLocalFrame = (frame) => {
          applyWorkspaceIncrementToState(localState, frame);
          if (frame.type === "baseline") {
            if (isPlainRecord(frame.value)) {
              registerLocalWorkspaceBaseline(frame.value, router);
              if (Array.isArray(frame.value.items)) scheduleLocalGitRemoteEnrichment(frame.value.items);
            }
            baselineEmitted = true;
            queue.push({ type: "baseline", value: mergedBaseline() });
            return;
          }
          if (!baselineEmitted) return;
          if (frame.type === "replace") {
            if (isPlainRecord(frame.value)) {
              registerLocalWorkspaceBaseline(frame.value, router);
              if (Array.isArray(frame.value.items)) scheduleLocalGitRemoteEnrichment(frame.value.items);
            }
            queue.push({ type: "replace", value: mergedBaseline() });
            return;
          }
          if (frame.type === "order") {
            emitMergedOrder();
            return;
          }
          if (frame.type === "archived") {
            queue.push({ type: "archived", archivedSessionIds: mergedBaseline().archivedSessionIds });
            return;
          }
          if (frame.type === "pinned") {
            queue.push({ type: "pinned", pinnedSessionIds: mergedBaseline().pinnedSessionIds });
            return;
          }
          if (frame.type === "upsert" && isPlainRecord(frame.workspace)) {
            if (typeof frame.workspace.workspaceId === "string") {
              router.registerLocal("workspace", frame.workspace.workspaceId);
            }
            scheduleLocalGitRemoteEnrichment([frame.workspace]);
            const filtered = filterWorkspaceView(frame.workspace, visibility, includeManagedOwners);
            if (!filtered) return;
            queue.push({ ...frame, workspace: enrichLocalWorkspaceGitRemote(filtered, localGitRemoteKeys) });
            return;
          }
          if (frame.type === "remove" && typeof frame.workspaceId === "string") {
            router.remove("workspace", frame.workspaceId);
          }
          queue.push(frame);
        };
        const notifyCloudWorkspacesSeen = (spaceId, rewritten) => {
          if (!onCloudWorkspacesSeen) return;
          if (rewritten.type !== "baseline" && rewritten.type !== "replace" && rewritten.type !== "upsert") return;
          const sids = collectVisibleCloudWorkspaceSessionIds(rewritten, visibility, includeManagedOwners, selfEcho);
          if (sids.length > 0) onCloudWorkspacesSeen(spaceId, sids);
        };
        const emitCloudWorkspaceFrame = (rewritten) => {
          if (rewritten.type === "baseline" || rewritten.type === "replace") {
            queue.push({ type: "replace", value: mergedBaseline() });
            return;
          }
          if (rewritten.type === "order") {
            emitMergedOrder();
            return;
          }
          if (rewritten.type === "archived") {
            queue.push({ type: "archived", archivedSessionIds: mergedBaseline().archivedSessionIds });
            return;
          }
          if (rewritten.type === "pinned") {
            queue.push({ type: "pinned", pinnedSessionIds: mergedBaseline().pinnedSessionIds });
            return;
          }
          if (rewritten.type === "upsert" && isPlainRecord(rewritten.workspace)) {
            const filtered = filterWorkspaceView(rewritten.workspace, visibility, includeManagedOwners, selfEcho);
            if (filtered) queue.push({ ...rewritten, workspace: filtered });
            return;
          }
          if (rewritten.type === "remove" && typeof rewritten.workspaceId === "string") {
            const suppressed = selfEcho.shouldSuppress("workspace", rewritten.workspaceId);
            router.remove("workspace", rewritten.workspaceId);
            selfEcho.remove("workspace", rewritten.workspaceId);
            if (suppressed) return;
          }
          queue.push(rewritten);
        };
        const handleCloudFrame = (spaceId, rewritten) => {
          let cs = cloudStates.get(spaceId);
          if (!cs) {
            cs = { items: [], archivedSessionIds: [], pinnedSessionIds: [] };
            cloudStates.set(spaceId, cs);
          }
          if (rewritten.type === "baseline" || rewritten.type === "replace") {
            readyCloudSpaces.add(spaceId);
          }
          applyWorkspaceIncrementToState(cs, rewritten);
          notifyCloudWorkspacesSeen(spaceId, rewritten);
          if (!baselineEmitted) return;
          emitCloudWorkspaceFrame(rewritten);
        };
        followCloudSpaces("workspace/follow", payload, streamSignal, (spaceId, frame) => {
          const rewritten = (
            /** @type {Record<string, unknown>} */
            rewriteValueToVirtual("workspace/follow", frame, spaceId, router, "connected")
          );
          handleCloudFrame(spaceId, rewritten);
        }, (spaceId) => {
          readyCloudSpaces.delete(spaceId);
          if (cloudStates.delete(spaceId) && baselineEmitted) {
            queue.push({ type: "replace", value: mergedBaseline() });
          }
        }, (spaceId, available) => {
          const current = cloudStates.get(spaceId);
          if (!current || !baselineEmitted) return;
          cloudStates.set(spaceId, markWorkspaceStateCloudStatus(current, spaceId, available ? "reconnecting" : "disconnected"));
          queue.push({ type: "replace", value: mergedBaseline() });
        });
        void (async () => {
          try {
            for await (const rawFrame of localOpen("/api", "workspace/follow", payload, streamSignal)) {
              if (isPlainRecord(rawFrame)) handleLocalFrame(rawFrame);
            }
            queue.end();
          } catch (error) {
            if (streamSignal.aborted) queue.end();
            else queue.fail(error);
          } finally {
            cleanup.abort();
            cleanup.dispose();
          }
        })();
        return queue.iterate(streamSignal, () => {
          cleanup.abort();
          cleanup.dispose();
        });
      }
      openWorkspaceFollow.getCloudWorkspaceReadiness = getCloudWorkspaceReadiness;
      openWorkspaceFollow.clearCloudReadiness = clearCloudReadiness;
      return openWorkspaceFollow;
    }
    module2.exports = {
      createWorkspaceFollowOpener
    };
  }
});

// src/shared/cloud-multiplexer/status-aggregator.js
var require_status_aggregator = __commonJS({
  "src/shared/cloud-multiplexer/status-aggregator.js"(exports, module2) {
    "use strict";
    var { createSelfEchoTracker, isPlainRecord } = require_id_routing();
    var { createVisibilityTracker, requestIncludesManagedOwners } = require_visibility();
    var { AsyncQueue, combineSignals } = require_stream_utils();
    function extractStatusBaselineItems(rawFrame) {
      if (Array.isArray(rawFrame.items)) return rawFrame.items;
      if (isPlainRecord(rawFrame.value) && isPlainRecord(rawFrame.value.statuses)) {
        return Object.entries(rawFrame.value.statuses).map(([sid, st]) => isPlainRecord(st) ? { ...st, sessionId: typeof st.sessionId === "string" && st.sessionId ? st.sessionId : sid } : { sessionId: sid });
      }
      return null;
    }
    function createSessionStatusFollowOpener(deps) {
      const { local, router, followCloudSpaces } = deps;
      const visibility = deps.visibility || createVisibilityTracker();
      const selfEcho = deps.selfEcho || createSelfEchoTracker();
      return function openSessionStatusFollow(payload, signal) {
        if (typeof local.rpc.open !== "function") {
          throw new Error("aggregators: local backend has no open() for sessionStatus/follow");
        }
        const includeManagedOwners = requestIncludesManagedOwners(payload);
        const localOpen = local.rpc.open;
        const queue = new AsyncQueue();
        const cleanup = combineSignals([signal]);
        const streamSignal = cleanup.signal;
        let baselineEmitted = false;
        const preBaselineCloudItems = [];
        const handleCloudStatus = (spaceId, rawFrame) => {
          if (rawFrame.type === "baseline") {
            const rawItems = extractStatusBaselineItems(rawFrame);
            if (!rawItems) return;
            const items = [];
            for (const rawItem of rawItems) {
              if (!isPlainRecord(rawItem)) continue;
              const item = typeof rawItem.sessionId === "string" ? { ...rawItem, sessionId: router.toVirtualId("session", "cloud", spaceId, rawItem.sessionId), backend: "cloud", spaceId } : rawItem;
              const sid = typeof item.sessionId === "string" ? item.sessionId : void 0;
              selfEcho.observe("session", sid, item);
              if (selfEcho.shouldSuppress("session", sid, item)) continue;
              if (visibility.shouldHide(sid, item, { includeManagedOwners })) continue;
              items.push(item);
            }
            if (!baselineEmitted) {
              preBaselineCloudItems.push(...items);
            } else {
              for (const state of items) queue.push({ type: "changed", state });
            }
            return;
          }
          if (rawFrame.type === "changed" && isPlainRecord(rawFrame.state) && typeof rawFrame.state.sessionId === "string") {
            const state = {
              ...rawFrame.state,
              sessionId: router.toVirtualId("session", "cloud", spaceId, rawFrame.state.sessionId),
              backend: "cloud",
              spaceId
            };
            selfEcho.observe("session", state.sessionId, state);
            if (selfEcho.shouldSuppress("session", state.sessionId, state) || visibility.shouldHide(state.sessionId, state, { includeManagedOwners })) return;
            if (baselineEmitted) queue.push({ type: "changed", state });
          }
        };
        followCloudSpaces("sessionStatus/follow", payload, streamSignal, handleCloudStatus, (spaceId) => {
          for (let i = preBaselineCloudItems.length - 1; i >= 0; i -= 1) {
            if (preBaselineCloudItems[i].spaceId === spaceId) preBaselineCloudItems.splice(i, 1);
          }
        });
        void (async () => {
          try {
            for await (const frame of localOpen("/api", "sessionStatus/follow", payload, streamSignal)) {
              if (!isPlainRecord(frame)) continue;
              if (frame.type === "baseline" && Array.isArray(frame.items)) {
                const localItems = frame.items.filter((item) => !isPlainRecord(item) || !visibility.shouldHide(typeof item.sessionId === "string" ? item.sessionId : void 0, item, { includeManagedOwners }));
                baselineEmitted = true;
                queue.push({ type: "baseline", items: [...localItems, ...preBaselineCloudItems] });
              } else if (frame.type === "changed" && isPlainRecord(frame.state)) {
                const sid = typeof frame.state.sessionId === "string" ? frame.state.sessionId : void 0;
                if (!visibility.shouldHide(sid, frame.state, { includeManagedOwners })) queue.push(frame);
              } else {
                queue.push(frame);
              }
            }
            queue.end();
          } catch (error) {
            if (streamSignal.aborted) queue.end();
            else queue.fail(error);
          } finally {
            cleanup.abort();
            cleanup.dispose();
          }
        })();
        return queue.iterate(streamSignal, () => {
          cleanup.abort();
          cleanup.dispose();
        });
      };
    }
    module2.exports = {
      createSessionStatusFollowOpener,
      extractStatusBaselineItems
    };
  }
});

// src/shared/cloud-multiplexer/aggregators.js
var require_aggregators = __commonJS({
  "src/shared/cloud-multiplexer/aggregators.js"(exports, module2) {
    "use strict";
    var {
      createSelfEchoTracker,
      decodeCloudId: decodeCloudId8,
      extractTargetFromCall,
      isPlainRecord
    } = require_id_routing();
    var {
      rewriteCloudSessionSummary,
      rewriteProjectionValuesToVirtual,
      rewritePayloadToRaw,
      rewriteValueToVirtual
    } = require_wire_rewriter();
    var {
      AsyncQueue,
      combineSignals,
      computeBackoffMs,
      errorToRpcFailure,
      rpcError,
      withOptionalTimeout
    } = require_stream_utils();
    var {
      createWorkspaceFollowOpener
    } = require_workspace_aggregator();
    var {
      createSessionStatusFollowOpener
    } = require_status_aggregator();
    var {
      createVisibilityTracker,
      requestIncludesManagedOwners
    } = require_visibility();
    function createAggregators(deps) {
      const { local, cloudBackends, router, eventsMux } = deps;
      const visibility = deps.visibility || createVisibilityTracker();
      const selfEcho = deps.selfEcho || createSelfEchoTracker(deps.getSelfMachineId ?? deps.selfMachineId);
      const cloudListTimeoutMs = deps.cloudListTimeoutMs ?? 5e3;
      const cloudListFastTimeoutMs = deps.cloudListTimeoutMs !== void 0 ? deps.cloudListTimeoutMs : Math.min(cloudListTimeoutMs, 2500);
      const cloudSessionCache = /* @__PURE__ */ new Map();
      const cloudSessionSyncedSpaces = /* @__PURE__ */ new Set();
      const inflightCatchUpBySpace = /* @__PURE__ */ new Map();
      const rerunCatchUpSpaces = /* @__PURE__ */ new Set();
      const lastMissingCatchUpBySpace = /* @__PURE__ */ new Map();
      const cloudProjectionsCache = /* @__PURE__ */ new Map();
      const streamWakeListeners = /* @__PURE__ */ new Set();
      const recordCloudProjections = (virtualSessionId, spaceId, values, asOfSeq) => {
        const existing = cloudProjectionsCache.get(virtualSessionId);
        const merged = existing ? { ...existing.values, ...values } : { ...values };
        cloudProjectionsCache.set(virtualSessionId, {
          values: merged,
          ...asOfSeq === void 0 ? existing?.asOfSeq === void 0 ? {} : { asOfSeq: existing.asOfSeq } : { asOfSeq },
          spaceId
        });
      };
      const updateCloudSessionCache = (spaceId, summaries) => {
        const next = /* @__PURE__ */ new Map();
        for (const summary of summaries) {
          if (typeof summary.sessionId !== "string") continue;
          visibility.observeSession(summary.sessionId, summary);
          next.set(summary.sessionId, summary);
          if (isPlainRecord(summary.projections) && isPlainRecord(summary.projections.values)) {
            const seq = typeof summary.projections.asOfSeq === "number" ? summary.projections.asOfSeq : void 0;
            recordCloudProjections(summary.sessionId, spaceId, summary.projections.values, seq);
          }
        }
        cloudSessionCache.set(spaceId, next);
      };
      function applyCloudSessionListDiff(spaceId, backend, res) {
        if (!res?.ok || !isPlainRecord(res.value) || !Array.isArray(res.value.items)) return;
        if (cloudBackends.get(spaceId) !== backend) return;
        const rewritten = res.value.items.filter(isPlainRecord).map((item) => rewriteCloudSessionSummary(item, spaceId, router, "connected")).filter((summary) => {
          const sid = typeof summary.sessionId === "string" ? summary.sessionId : void 0;
          selfEcho.observe("session", sid, summary);
          return !selfEcho.shouldSuppress("session", sid, summary);
        });
        const prevMap = cloudSessionCache.get(spaceId) ?? /* @__PURE__ */ new Map();
        const nextIds = new Set(rewritten.map((s) => (
          /** @type {string} */
          s.sessionId
        )));
        for (const summary of rewritten) {
          const sid = typeof summary.sessionId === "string" ? summary.sessionId : void 0;
          if (sid) visibility.observeSession(sid, summary);
          if (visibility.shouldHide(sid, summary, { includeManagedOwners: false })) continue;
          eventsMux.pushSyntheticFrame({ type: "emit", event: "api-session/added", args: [summary] });
        }
        for (const oldId of prevMap.keys()) {
          if (nextIds.has(oldId)) continue;
          router.remove("session", oldId);
          cloudProjectionsCache.delete(oldId);
          visibility.remove(oldId);
          selfEcho.remove("session", oldId);
          eventsMux.pushSyntheticFrame({ type: "emit", event: "api-session/removed", args: [oldId] });
        }
        updateCloudSessionCache(spaceId, rewritten);
        cloudSessionSyncedSpaces.add(spaceId);
      }
      async function syncCloudSessionsOnReconnect(spaceId) {
        if (inflightCatchUpBySpace.has(spaceId)) {
          rerunCatchUpSpaces.add(spaceId);
          return inflightCatchUpBySpace.get(spaceId);
        }
        const run = (async () => {
          do {
            rerunCatchUpSpaces.delete(spaceId);
            const backend = cloudBackends.get(spaceId);
            if (!backend || !backend.isAvailable()) return;
            try {
              const res = await withOptionalTimeout(
                backend.rpc.call("/api", "session/list", { args: {} }),
                cloudListTimeoutMs,
                `cloud session/list catch-up (${spaceId})`
              );
              applyCloudSessionListDiff(spaceId, backend, res);
            } catch {
            }
          } while (rerunCatchUpSpaces.has(spaceId));
        })().finally(() => {
          inflightCatchUpBySpace.delete(spaceId);
          rerunCatchUpSpaces.delete(spaceId);
        });
        inflightCatchUpBySpace.set(spaceId, run);
        return run;
      }
      function waitBackoffOrRecovery(ms, signal) {
        if (signal.aborted) return Promise.resolve();
        return new Promise((resolve) => {
          const timer = setTimeout(done, Math.max(0, ms));
          if (typeof timer.unref === "function") timer.unref();
          function done() {
            clearTimeout(timer);
            streamWakeListeners.delete(done);
            signal.removeEventListener("abort", done);
            resolve(void 0);
          }
          streamWakeListeners.add(done);
          signal.addEventListener("abort", done, { once: true });
        });
      }
      eventsMux.onRecovered((info) => {
        for (const wake of [...streamWakeListeners]) wake();
        const cached = cloudSessionCache.get(info.spaceId);
        const needsInitialCatchUp = !cloudSessionSyncedSpaces.has(info.spaceId) || !cached || cached.size === 0;
        if (info.isReconnect || needsInitialCatchUp) {
          void syncCloudSessionsOnReconnect(info.spaceId);
        }
      });
      function syncSubscriptions() {
        for (const wake of [...streamWakeListeners]) wake();
      }
      eventsMux.onStateChange(({ spaceId, state }) => {
        if (state === "disconnected" || state === "unconfigured") {
          cloudSessionSyncedSpaces.delete(spaceId);
          lastMissingCatchUpBySpace.delete(spaceId);
        }
        if (state === "unconfigured") {
          cloudSessionCache.delete(spaceId);
          openWorkspaceFollow.clearCloudReadiness(spaceId);
          visibility.clearCloudSpace(spaceId);
          selfEcho.clearCloudSpace(spaceId);
          for (const [sid, projection] of cloudProjectionsCache) {
            if (projection.spaceId === spaceId) cloudProjectionsCache.delete(sid);
          }
        }
        syncSubscriptions();
      });
      function followCloudSpaces(endpoint, payload, signal, accept, remove, onRetry) {
        const running = /* @__PURE__ */ new Map();
        const follow = async (backend, until) => {
          const { spaceId, rpc } = backend;
          let attempt = 0;
          while (!until.aborted && rpc.open) {
            if (!backend.isAvailable()) {
              await waitBackoffOrRecovery(computeBackoffMs(1, deps), until);
              continue;
            }
            const generation = combineSignals([until]);
            const off = eventsMux.onRecovered((info) => {
              if (info.spaceId === spaceId && info.isReconnect) generation.abort();
            });
            try {
              for await (const frame of rpc.open("/api", endpoint, payload, generation.signal)) {
                if (generation.signal.aborted) break;
                if (!isPlainRecord(frame)) continue;
                attempt = 0;
                accept(spaceId, frame);
              }
            } catch {
            } finally {
              off();
              generation.dispose();
            }
            if (until.aborted) return;
            onRetry?.(spaceId, backend.isAvailable());
            await waitBackoffOrRecovery(computeBackoffMs(++attempt, deps), until);
          }
        };
        const reconcile = () => {
          if (signal.aborted) return;
          for (const [id, current] of running) {
            if (cloudBackends.get(id)?.raw === current.backend.raw) continue;
            running.delete(id);
            current.controller.abort();
            if (!cloudBackends.has(id)) remove(id);
          }
          for (const [id, backend] of cloudBackends) {
            if (running.has(id) || !backend.rpc.open) continue;
            const controller = new AbortController();
            running.set(id, { backend, controller });
            void follow(backend, controller.signal);
          }
        };
        if (signal.aborted) return;
        signal.addEventListener("abort", () => {
          streamWakeListeners.delete(reconcile);
          for (const { controller } of running.values()) controller.abort();
          running.clear();
        }, { once: true });
        streamWakeListeners.add(reconcile);
        reconcile();
      }
      const openWorkspaceFollow = createWorkspaceFollowOpener({
        local,
        cloudBackends,
        router,
        visibility,
        selfEcho,
        resolveWorkspaceGitRemotes: deps.resolveWorkspaceGitRemotes,
        onCloudWorkspacesSeen: (spaceId, sessionIds) => {
          const cached = cloudSessionCache.get(spaceId);
          const missing = sessionIds.filter((sid) => !cached?.has(sid) && !selfEcho.shouldSuppress("session", sid) && !visibility.shouldHide(sid, void 0, { includeManagedOwners: false }));
          if (missing.length === 0) return;
          const missingKey = missing.slice().sort().join(",");
          const nowMs = Date.now();
          const prev = lastMissingCatchUpBySpace.get(spaceId);
          if (prev && prev.key === missingKey && nowMs - prev.atMs < 2e3) return;
          lastMissingCatchUpBySpace.set(spaceId, { key: missingKey, atMs: nowMs });
          void syncCloudSessionsOnReconnect(spaceId);
        },
        followCloudSpaces
      });
      function openSessionControl(payload, signal) {
        if (typeof local.rpc.open !== "function") {
          throw new Error("aggregators: local backend has no open() for session/control");
        }
        const includeManagedOwners = requestIncludesManagedOwners(payload);
        const localOpen = local.rpc.open;
        const queue = new AsyncQueue();
        const cleanup = combineSignals([signal]);
        const streamSignal = cleanup.signal;
        const bufferedCloudProjections = {};
        let baselineEmitted = false;
        const applyCloudControlBaseline = (spaceId, projectionsMap) => {
          for (const [rawSid, rawBlock] of Object.entries(projectionsMap)) {
            if (!isPlainRecord(rawBlock)) continue;
            const virtualSid = router.toVirtualId("session", "cloud", spaceId, rawSid);
            const asOfSeq = typeof rawBlock.asOfSeq === "number" ? rawBlock.asOfSeq : -1;
            const rawValues = isPlainRecord(rawBlock.values) ? rawBlock.values : {};
            const values = rewriteProjectionValuesToVirtual(rawValues, spaceId, router);
            const combined = { ...rawBlock, values };
            selfEcho.observe("session", virtualSid, combined);
            if (selfEcho.shouldSuppress("session", virtualSid, combined)) {
              continue;
            }
            visibility.observeSession(virtualSid, combined);
            recordCloudProjections(virtualSid, spaceId, values, asOfSeq);
            if (visibility.shouldHide(virtualSid, combined, { includeManagedOwners })) {
              continue;
            }
            if (!baselineEmitted) {
              bufferedCloudProjections[virtualSid] = { ...rawBlock, asOfSeq, values };
              continue;
            }
            const changes = Object.entries(values).map(([key, val]) => ({ key, val }));
            if (changes.length > 0) {
              queue.push({
                type: "projection",
                sessionId: virtualSid,
                seq: asOfSeq,
                changes,
                backend: "cloud",
                spaceId,
                cloudState: "connected"
              });
            }
          }
        };
        const applyCloudControlProjection = (spaceId, frame) => {
          if (typeof frame.sessionId !== "string") return;
          const virtualSid = router.toVirtualId("session", "cloud", spaceId, frame.sessionId);
          const seq = typeof frame.seq === "number" ? frame.seq : 0;
          const changes = Array.isArray(frame.changes) ? frame.changes.map((c) => {
            if (isPlainRecord(c) && c.key === "subagentCatalog" && Array.isArray(c.val)) {
              const wrapped = rewriteProjectionValuesToVirtual({ subagentCatalog: c.val }, spaceId, router);
              return { ...c, val: wrapped.subagentCatalog };
            }
            return c;
          }) : [];
          const deltaValues = {};
          for (const c of changes) {
            if (isPlainRecord(c) && typeof c.key === "string") deltaValues[c.key] = c.val;
          }
          const combined = { ...frame, values: deltaValues };
          selfEcho.observe("session", virtualSid, combined);
          if (selfEcho.shouldSuppress("session", virtualSid, combined)) {
            return;
          }
          visibility.observeControlChanges(virtualSid, changes);
          visibility.observeSession(virtualSid, combined);
          recordCloudProjections(virtualSid, spaceId, deltaValues, seq);
          if (visibility.shouldHide(virtualSid, combined, { includeManagedOwners })) {
            return;
          }
          if (baselineEmitted) {
            queue.push({
              ...frame,
              sessionId: virtualSid,
              changes,
              backend: "cloud",
              spaceId,
              cloudState: "connected"
            });
          }
        };
        const handleCloudControlFrame = (spaceId, frame) => {
          if (frame.type === "baseline" && isPlainRecord(frame.value) && isPlainRecord(frame.value.projections)) {
            applyCloudControlBaseline(spaceId, frame.value.projections);
            return;
          }
          if (frame.type === "projection") {
            applyCloudControlProjection(spaceId, frame);
          }
        };
        followCloudSpaces("session/control", payload, streamSignal, handleCloudControlFrame, (spaceId) => {
          for (const sid of Object.keys(bufferedCloudProjections)) {
            if (decodeCloudId8(sid)?.spaceId === spaceId) delete bufferedCloudProjections[sid];
          }
        });
        void (async () => {
          try {
            for await (const rawFrame of localOpen("/api", "session/control", payload, streamSignal)) {
              if (!isPlainRecord(rawFrame)) continue;
              if (rawFrame.type === "baseline" && isPlainRecord(rawFrame.value)) {
                const rawLocalProjections = isPlainRecord(rawFrame.value.projections) ? rawFrame.value.projections : {};
                const localProjections = {};
                for (const [sid, block] of Object.entries(rawLocalProjections)) {
                  router.registerLocal("session", sid);
                  visibility.observeSession(sid, block);
                  if (!visibility.shouldHide(sid, block, { includeManagedOwners })) {
                    localProjections[sid] = block;
                  }
                }
                baselineEmitted = true;
                queue.push({
                  type: "baseline",
                  value: {
                    ...rawFrame.value,
                    projections: { ...localProjections, ...bufferedCloudProjections }
                  }
                });
                continue;
              }
              if (rawFrame.type === "projection" && typeof rawFrame.sessionId === "string") {
                router.registerLocal("session", rawFrame.sessionId);
                if (Array.isArray(rawFrame.changes)) {
                  visibility.observeControlChanges(rawFrame.sessionId, rawFrame.changes);
                }
                if (visibility.shouldHide(rawFrame.sessionId, rawFrame, { includeManagedOwners })) {
                  continue;
                }
              }
              if (baselineEmitted) queue.push(rawFrame);
            }
            queue.end();
          } catch (error) {
            if (streamSignal.aborted) queue.end();
            else queue.fail(error);
          } finally {
            cleanup.abort();
            cleanup.dispose();
          }
        })();
        return queue.iterate(streamSignal, () => {
          cleanup.abort();
          cleanup.dispose();
        });
      }
      async function callSessionList(payload, signal) {
        const localPromise = local.rpc.call("/api", "session/list", payload, signal);
        const includeManagedOwners = requestIncludesManagedOwners(payload);
        const cloudEntries = [...cloudBackends.entries()].map(([spaceId, backend]) => (async () => {
          if (!backend.isAvailable()) {
            return cachedSummariesWithState(spaceId, eventsMux.getCloudState(spaceId) || "disconnected");
          }
          const rawCall = Promise.resolve().then(() => backend.rpc.call("/api", "session/list", payload, signal));
          let settledWithinBudget = false;
          try {
            const res = await withOptionalTimeout(
              rawCall,
              cloudListFastTimeoutMs,
              `cloud session/list (${spaceId})`
            );
            settledWithinBudget = true;
            if (!res.ok || !isPlainRecord(res.value) || !Array.isArray(res.value.items)) {
              return cachedSummariesWithState(spaceId, "reconnecting");
            }
            if (cloudBackends.get(spaceId) !== backend) return [];
            const rewritten = res.value.items.filter(isPlainRecord).map((item) => rewriteCloudSessionSummary(item, spaceId, router, "connected")).filter((summary) => {
              const sid = typeof summary.sessionId === "string" ? summary.sessionId : void 0;
              selfEcho.observe("session", sid, summary);
              return !selfEcho.shouldSuppress("session", sid, summary);
            });
            updateCloudSessionCache(spaceId, rewritten);
            cloudSessionSyncedSpaces.add(spaceId);
            return rewritten;
          } catch {
            if (!settledWithinBudget) {
              void withOptionalTimeout(
                rawCall,
                Math.max(cloudListTimeoutMs - cloudListFastTimeoutMs, 0) || cloudListTimeoutMs,
                `cloud session/list background catch-up (${spaceId})`
              ).then((lateRes) => {
                applyCloudSessionListDiff(spaceId, backend, lateRes);
              }).catch(() => {
              });
            }
            return cachedSummariesWithState(spaceId, "reconnecting");
          }
        })());
        const localResult = await localPromise;
        if (!localResult.ok) return localResult;
        const localValue = isPlainRecord(localResult.value) ? localResult.value : {};
        const localItems = Array.isArray(localValue.items) ? localValue.items.filter(isPlainRecord) : [];
        for (const item of localItems) {
          if (typeof item.sessionId === "string") {
            router.registerLocal("session", item.sessionId);
            visibility.observeSession(item.sessionId, item);
          }
        }
        const cloudGroups = await Promise.all(cloudEntries);
        const filteredCloudItems = cloudGroups.flat().filter((item) => {
          const sid = typeof item.sessionId === "string" ? item.sessionId : void 0;
          return !selfEcho.shouldSuppress("session", sid, item);
        });
        const merged = [...localItems, ...filteredCloudItems].filter((item) => !visibility.shouldHide(
          typeof item.sessionId === "string" ? item.sessionId : void 0,
          item,
          { includeManagedOwners }
        )).sort((a, b) => {
          const aTime = typeof a.updatedAt === "number" ? a.updatedAt : 0;
          const bTime = typeof b.updatedAt === "number" ? b.updatedAt : 0;
          return bTime - aTime;
        });
        return { ok: true, value: { ...localValue, items: merged } };
      }
      function cachedSummariesWithState(spaceId, state) {
        const cached = cloudSessionCache.get(spaceId);
        if (!cached) return [];
        return [...cached.values()].map((item) => ({ ...item, backend: "cloud", spaceId, cloudState: state }));
      }
      async function callSessionSearch(payload, signal) {
        const localPromise = local.rpc.call("/api", "session/search", payload, signal);
        const cloudSearches = [...cloudBackends.entries()].map(async ([spaceId, backend]) => {
          if (!backend.isAvailable()) return { items: [], hasMore: false };
          try {
            const res = await withOptionalTimeout(
              backend.rpc.call("/api", "session/search", payload, signal),
              cloudListTimeoutMs,
              `cloud session/search (${spaceId})`
            );
            if (cloudBackends.get(spaceId) !== backend || !res.ok || !isPlainRecord(res.value)) return { items: [], hasMore: false };
            const rewritten = (
              /** @type {Record<string, unknown>} */
              rewriteValueToVirtual("session/search", res.value, spaceId, router, "connected")
            );
            return {
              items: Array.isArray(rewritten.items) ? rewritten.items : [],
              hasMore: Boolean(rewritten.hasMore)
            };
          } catch {
            return { items: [], hasMore: false };
          }
        });
        const includeManagedOwners = requestIncludesManagedOwners(payload);
        const localResult = await localPromise;
        if (!localResult.ok) return localResult;
        const localValue = isPlainRecord(localResult.value) ? localResult.value : {};
        const localItems = Array.isArray(localValue.items) ? localValue.items : [];
        for (const item of localItems) {
          if (isPlainRecord(item) && typeof item.sessionId === "string") {
            router.registerLocal("session", item.sessionId);
            visibility.observeSession(item.sessionId, item);
          }
        }
        const cloudResults = await Promise.all(cloudSearches);
        const filteredCloudSearchItems = cloudResults.flatMap((r) => r.items).filter((item) => {
          if (!isPlainRecord(item)) return true;
          const sid = typeof item.sessionId === "string" ? item.sessionId : void 0;
          selfEcho.observe("session", sid, item);
          return !selfEcho.shouldSuppress("session", sid, item);
        });
        const mergedItems = [...localItems, ...filteredCloudSearchItems].filter((item) => {
          if (!isPlainRecord(item)) return true;
          const sid = typeof item.sessionId === "string" ? item.sessionId : void 0;
          return !visibility.shouldHide(sid, item, { includeManagedOwners });
        });
        const hasMore = Boolean(localValue.hasMore) || cloudResults.some((r) => r.hasMore);
        return { ok: true, value: { items: mergedItems, hasMore } };
      }
      async function fetchCloudProjections({ spaceId, virtualId, payload, includeManagedOwners, signal }) {
        const backend = cloudBackends.get(spaceId);
        const cachedFallback = () => {
          const cached = cloudProjectionsCache.get(virtualId);
          if (!cached) return null;
          if (visibility.shouldHide(virtualId, { values: cached.values }, { includeManagedOwners })) {
            return { ok: true, value: null };
          }
          return {
            ok: true,
            value: {
              kind: "migration-required",
              values: cached.values,
              backend: "cloud",
              spaceId,
              cloudState: eventsMux.getCloudState(spaceId),
              cached: true
            }
          };
        };
        if (!backend || !backend.isAvailable()) {
          return cachedFallback() ?? rpcError("gateway/carrier-lost", `cloud space "${spaceId}" is unavailable`, { spaceId });
        }
        const rawPayload = rewritePayloadToRaw("session/projections", payload, "cloud", spaceId, router);
        try {
          const res = await backend.rpc.call("/api", "session/projections", rawPayload, signal);
          if (!res.ok) return cachedFallback() ?? res;
          if (cloudBackends.get(spaceId) !== backend) return rpcError("gateway/carrier-lost", "Cloud space changed");
          if (res.value === null) return res;
          const rewritten = rewriteValueToVirtual("session/projections", res.value, spaceId, router, "connected");
          if (isPlainRecord(rewritten)) {
            visibility.observeSession(virtualId, rewritten);
            if (isPlainRecord(rewritten.values)) {
              const seq = typeof rewritten.asOfSeq === "number" ? rewritten.asOfSeq : void 0;
              recordCloudProjections(virtualId, spaceId, rewritten.values, seq);
            }
            if (visibility.shouldHide(virtualId, rewritten, { includeManagedOwners })) {
              return { ok: true, value: null };
            }
          }
          return { ok: true, value: rewritten };
        } catch (error) {
          return cachedFallback() ?? errorToRpcFailure(error, "gateway/carrier-lost");
        }
      }
      async function callSessionProjections(payload, signal) {
        const includeManagedOwners = requestIncludesManagedOwners(payload);
        const target = extractTargetFromCall("session/projections", payload, router);
        if (target.kind === "conflict" || target.kind === "missing-target") {
          return rpcError("gateway/bad-request", target.error || "session/projections requires a sessionId");
        }
        const targetSessionId = typeof target.virtualId === "string" ? target.virtualId : void 0;
        if (targetSessionId && visibility.shouldHide(targetSessionId, void 0, { includeManagedOwners })) {
          return { ok: true, value: null };
        }
        if (target.backend !== "cloud" || !target.spaceId || !targetSessionId) {
          const localRes = await local.rpc.call("/api", "session/projections", payload, signal);
          if (localRes.ok && isPlainRecord(localRes.value) && visibility.shouldHide(targetSessionId, localRes.value, { includeManagedOwners })) {
            return { ok: true, value: null };
          }
          return localRes;
        }
        return fetchCloudProjections({
          spaceId: target.spaceId,
          virtualId: targetSessionId,
          payload,
          includeManagedOwners,
          signal
        });
      }
      const openSessionStatusFollow = createSessionStatusFollowOpener({
        local,
        router,
        visibility,
        selfEcho,
        followCloudSpaces
      });
      return {
        syncSubscriptions,
        callSessionList,
        callSessionProjections,
        callSessionSearch,
        cloudProjectionsCache,
        cloudSessionCache,
        getCloudWorkspaceReadiness: openWorkspaceFollow.getCloudWorkspaceReadiness,
        openSessionControl,
        openSessionStatusFollow,
        openWorkspaceFollow,
        selfEcho,
        syncCloudSessionsOnReconnect,
        visibility
      };
    }
    module2.exports = { createAggregators };
  }
});

// src/shared/cloud-multiplexer/transport-mux.js
var require_transport_mux = __commonJS({
  "src/shared/cloud-multiplexer/transport-mux.js"(exports, module2) {
    "use strict";
    var {
      LIVE_PEER_DELETE_SOURCE_ONLY,
      createIdRouter,
      createSelfEchoTracker,
      extractTargetFromCall,
      isHostGlobalEndpoint,
      isPlainRecord,
      normalizeEndpoint: normalizeEndpoint2
    } = require_id_routing();
    var {
      rewritePayloadToRaw,
      rewriteValueToVirtual
    } = require_wire_rewriter();
    var {
      errorToRpcFailure,
      normalizeBackend,
      rpcError
    } = require_stream_utils();
    var { createEventsMultiplexer } = require_events_mux();
    var { createAggregators } = require_aggregators();
    var { createVisibilityTracker } = require_visibility();
    var AGGREGATED_ENDPOINTS = Object.freeze([
      "workspace/follow",
      "session/control",
      "session/list",
      "session/search",
      "session/projections"
    ]);
    function unwrapCreateArgs(payload) {
      if (!isPlainRecord(payload)) return {};
      const level1 = isPlainRecord(payload.args) ? payload.args : payload;
      if (isPlainRecord(level1.request)) return level1.request;
      return level1;
    }
    function applyCreateChoiceToPayload(payload, choice) {
      const hasPatch = typeof choice.patchArgs === "function";
      const hasExec = choice.executionTarget !== void 0;
      const hasDevice = typeof choice.targetDeviceId === "string" && choice.targetDeviceId.length > 0;
      if (!hasPatch && !hasExec && !hasDevice) return payload;
      const transform = (args) => {
        let next = { ...args };
        if (hasExec) next.executionTarget = choice.executionTarget;
        if (hasDevice) next.targetDeviceId = choice.targetDeviceId;
        if (hasPatch && choice.patchArgs) next = choice.patchArgs(next);
        return next;
      };
      if (isPlainRecord(payload) && isPlainRecord(payload.args)) {
        if (isPlainRecord(payload.args.request)) {
          return { ...payload, args: { ...payload.args, request: transform(payload.args.request) } };
        }
        return { ...payload, args: transform(payload.args) };
      }
      if (isPlainRecord(payload)) {
        if (isPlainRecord(payload.request)) {
          return { ...payload, request: transform(payload.request) };
        }
        return transform(payload);
      }
      return payload;
    }
    function normalizeTargetChoice(rawChoice, inferred, defaultSpaceId) {
      if (rawChoice === "local") return { backend: "local", mode: "local" };
      if (rawChoice === "cloud") {
        return {
          backend: "cloud",
          mode: "sandbox",
          ...defaultSpaceId ? { spaceId: defaultSpaceId } : {}
        };
      }
      if (rawChoice && typeof rawChoice === "object") {
        if (rawChoice.backend === "cloud") {
          const spaceId = rawChoice.spaceId || (inferred.backend === "cloud" ? inferred.spaceId || void 0 : void 0) || defaultSpaceId;
          return { ...rawChoice, ...spaceId ? { spaceId } : {} };
        }
        return rawChoice;
      }
      if (inferred.backend === "cloud") {
        const isLivePeer = Boolean(
          /** @type {any} */
          inferred.shareSource === "live-peer"
        );
        return {
          backend: "cloud",
          mode: isLivePeer ? "live-peer" : "sandbox",
          ...inferred.spaceId ? { spaceId: inferred.spaceId } : {}
        };
      }
      return { backend: "local", mode: "local" };
    }
    function taggedStreamError(code, message) {
      const err = (
        /** @type {Error & { code: string, details: Record<string, unknown> }} */
        new Error(message)
      );
      err.code = code;
      err.details = {};
      return err;
    }
    function createDualBackendTransport(options) {
      if (!options || !options.local) {
        throw new TypeError("transport-mux: options.local is required");
      }
      const router = options.router || createIdRouter();
      const visibility = options.visibility || createVisibilityTracker();
      const selfEcho = options.selfEcho || createSelfEchoTracker(options.getSelfMachineId ?? options.selfMachineId);
      const local = normalizeBackend("local", options.local);
      const activeFollowedSessions = /* @__PURE__ */ new Set();
      const peerOfflineFollowedSessions = /* @__PURE__ */ new Set();
      const activeFollowCounts = /* @__PURE__ */ new Map();
      const eventsMux = options.eventsMux || createEventsMultiplexer({
        local: options.local,
        cloud: options.cloud,
        clouds: options.clouds,
        router,
        visibility,
        selfEcho,
        isSessionActivelyFollowed: (sessionId) => activeFollowedSessions.has(sessionId) || peerOfflineFollowedSessions.has(sessionId),
        backoffBaseMs: options.backoffBaseMs,
        backoffFactor: options.backoffFactor,
        backoffMaxMs: options.backoffMaxMs,
        jitter: options.jitter,
        onCloudStateChange: options.onCloudStateChange,
        onCloudRecovered: options.onCloudRecovered,
        onCloudError: options.onCloudError
      });
      const cloudBackends = eventsMux.cloudBackends;
      const aggregators = createAggregators({
        local,
        cloudBackends,
        router,
        eventsMux,
        visibility,
        selfEcho,
        resolveWorkspaceGitRemotes: options.resolveWorkspaceGitRemotes,
        cloudListTimeoutMs: options.cloudListTimeoutMs,
        backoffBaseMs: options.backoffBaseMs,
        backoffFactor: options.backoffFactor,
        backoffMaxMs: options.backoffMaxMs,
        jitter: options.jitter
      });
      let activeSpaceId = typeof options.activeSpaceId === "string" && options.activeSpaceId.trim() ? options.activeSpaceId.trim() : null;
      const defaultCloudSpaceId = () => {
        const explicit = typeof options.getActiveSpaceId === "function" ? options.getActiveSpaceId() : activeSpaceId;
        if (typeof explicit === "string" && explicit.trim() && cloudBackends.has(explicit.trim())) {
          return explicit.trim();
        }
        return cloudBackends.keys().next().value;
      };
      const resolveLivePeerMeta = (target) => {
        if (target.backend !== "cloud" || !target.virtualId) return null;
        const entityKind = target.kind === "workspace" ? "workspace" : "session";
        const tracked = selfEcho.getLivePeerInfo(entityKind, target.virtualId);
        if (tracked) return tracked;
        if (entityKind === "session" && target.spaceId) {
          const cached = aggregators.cloudSessionCache.get(target.spaceId)?.get(target.virtualId);
          if (cached && cached.shareSource === "live-peer") {
            return {
              shareSource: (
                /** @type {const} */
                "live-peer"
              ),
              ...typeof cached.originMachineId === "string" ? { originMachineId: cached.originMachineId } : {},
              ...typeof cached.originDeviceId === "string" ? { originDeviceId: cached.originDeviceId } : {},
              ...typeof cached.originHostName === "string" ? { originHostName: cached.originHostName } : {},
              spaceId: target.spaceId
            };
          }
        }
        return null;
      };
      async function dispatchLocalCreate(normalized, payload, signal) {
        const res = await local.rpc.call("/api", normalized, payload, signal);
        if (!res.ok || !isPlainRecord(res.value)) return res;
        if (normalized !== "workspace/create" && typeof res.value.sessionId === "string") {
          router.registerLocal("session", res.value.sessionId);
          return res;
        }
        if (normalized === "workspace/create" && isPlainRecord(res.value.workspace) && typeof res.value.workspace.workspaceId === "string") {
          router.registerLocal("workspace", res.value.workspace.workspaceId);
        }
        return res;
      }
      async function dispatchCloudCreate(normalized, payload, choice, signal) {
        if (choice.unavailableReason) return rpcError("gateway/carrier-lost", choice.unavailableReason);
        const spaceId = choice.spaceId;
        if (!spaceId) {
          return rpcError("gateway/carrier-lost", `No cloud space configured for ${normalized}`);
        }
        const cloudBackend = cloudBackends.get(spaceId);
        if (!cloudBackend || !cloudBackend.isAvailable()) {
          return rpcError("gateway/carrier-lost", `Cloud space "${spaceId}" is unavailable for ${normalized}`, { spaceId });
        }
        const rawPayload = rewritePayloadToRaw(normalized, applyCreateChoiceToPayload(payload, choice), "cloud", spaceId, router);
        try {
          const res = await cloudBackend.rpc.call("/api", normalized, rawPayload, signal);
          if (!res.ok) return res;
          const rewritten = rewriteValueToVirtual(normalized, res.value, spaceId, router, "connected");
          return { ok: true, value: rewritten };
        } catch (error) {
          return errorToRpcFailure(error, "gateway/carrier-lost");
        }
      }
      async function handleCreateCall(normalized, payload, signal) {
        const rawInferred = extractTargetFromCall(normalized, payload, router);
        if (rawInferred.kind === "conflict") {
          return rpcError("gateway/bad-request", rawInferred.error || "Conflicting targets in create call");
        }
        const peerMeta = rawInferred.backend === "cloud" && rawInferred.virtualId ? selfEcho.getLivePeerInfo("workspace", rawInferred.virtualId) || selfEcho.getLivePeerInfo("session", rawInferred.virtualId) : null;
        const inferred = peerMeta ? {
          ...rawInferred,
          shareSource: "live-peer",
          ...peerMeta.originMachineId ? { originMachineId: peerMeta.originMachineId } : {},
          ...peerMeta.originDeviceId ? { originDeviceId: peerMeta.originDeviceId } : {},
          ...peerMeta.originHostName ? { originHostName: peerMeta.originHostName } : {}
        } : rawInferred;
        const rawChoice = options.targetResolver ? await options.targetResolver({
          endpoint: normalized,
          payload,
          args: unwrapCreateArgs(payload),
          router,
          inferredTarget: inferred
        }) : void 0;
        const choice = normalizeTargetChoice(rawChoice, inferred, defaultCloudSpaceId());
        if (inferred.backend === "local" && choice.backend === "cloud") {
          return rpcError("gateway/bad-request", `Cannot create cloud session inside local workspace/session "${inferred.virtualId}"`);
        }
        if (inferred.backend === "cloud" && (choice.backend !== "cloud" || choice.spaceId && choice.spaceId !== inferred.spaceId)) {
          return rpcError("gateway/bad-request", `Target mismatch against cloud parent "${inferred.virtualId}"`);
        }
        return choice.backend === "local" ? dispatchLocalCreate(normalized, payload, signal) : dispatchCloudCreate(normalized, payload, choice, signal);
      }
      function pruneDeletedRoutes(normalized, target, value) {
        if (normalized === "session/delete" && isPlainRecord(value) && Array.isArray(value.deletedSessionIds)) {
          for (const sid of value.deletedSessionIds) {
            if (typeof sid !== "string") continue;
            router.remove("session", sid);
            visibility.remove(sid);
            activeFollowedSessions.delete(sid);
            peerOfflineFollowedSessions.delete(sid);
            activeFollowCounts.delete(sid);
            aggregators.cloudProjectionsCache.delete(sid);
            if (target.spaceId) aggregators.cloudSessionCache.get(target.spaceId)?.delete(sid);
          }
          return;
        }
        if (normalized === "workspace/delete" && target.virtualId) {
          router.remove("workspace", target.virtualId);
        }
      }
      function guardLivePeerDelete(normalized, target) {
        if (normalized !== "session/delete" && normalized !== "workspace/delete") return null;
        const livePeer = resolveLivePeerMeta(target);
        if (!livePeer) return null;
        return rpcError(
          LIVE_PEER_DELETE_SOURCE_ONLY,
          "Shared peer sessions and workspaces can only be deleted on their source device",
          {
            spaceId: target.spaceId,
            ...target.virtualId ? { targetId: target.virtualId } : {},
            shareSource: "live-peer",
            ...livePeer.originMachineId ? { originMachineId: livePeer.originMachineId } : {}
          }
        );
      }
      function syncPagePeerOfflineState(normalized, target, res) {
        if (normalized !== "session/page" || !target.virtualId) return;
        if (!res.ok && res.error?.code === "peer/offline") {
          peerOfflineFollowedSessions.add(target.virtualId);
        } else if (res.ok) {
          peerOfflineFollowedSessions.delete(target.virtualId);
        }
      }
      function registerFollowedSession(trackedId, signal) {
        activeFollowedSessions.add(trackedId);
        peerOfflineFollowedSessions.delete(trackedId);
        activeFollowCounts.set(trackedId, (activeFollowCounts.get(trackedId) || 0) + 1);
        if (!signal) return;
        const releaseOnAbort = () => {
          const nextCount = (activeFollowCounts.get(trackedId) || 1) - 1;
          if (nextCount <= 0) {
            activeFollowCounts.delete(trackedId);
            activeFollowedSessions.delete(trackedId);
          } else {
            activeFollowCounts.set(trackedId, nextCount);
          }
        };
        if (signal.aborted) releaseOnAbort();
        else signal.addEventListener("abort", releaseOnAbort, { once: true });
      }
      async function call(channel, endpoint, payload, signal) {
        if (channel !== "/api") return local.rpc.call(channel, endpoint, payload, signal);
        const normalized = normalizeEndpoint2(endpoint);
        if (normalized === "$events/result") return eventsMux.routeEventResult(endpoint, payload, signal);
        if (normalized === "session/list") return aggregators.callSessionList(payload, signal);
        if (normalized === "session/search") return aggregators.callSessionSearch(payload, signal);
        if (normalized === "session/projections") return aggregators.callSessionProjections(payload, signal);
        if (normalized === "session/create" || normalized === "session/ensureBlank" || normalized === "workspace/create") return handleCreateCall(normalized, payload, signal);
        if (isHostGlobalEndpoint(normalized)) return local.rpc.call(channel, endpoint, payload, signal);
        const target = extractTargetFromCall(normalized, payload, router);
        if (target.kind === "conflict" || target.kind === "missing-target") {
          return rpcError("gateway/bad-request", target.error || `Invalid target for ${normalized}`);
        }
        if (target.backend !== "cloud" || !target.spaceId) return local.rpc.call(channel, endpoint, payload, signal);
        const deleteBlocked = guardLivePeerDelete(normalized, target);
        if (deleteBlocked) return deleteBlocked;
        const cloudBackend = cloudBackends.get(target.spaceId);
        if (!cloudBackend || !cloudBackend.isAvailable()) {
          return rpcError("gateway/carrier-lost", `Cloud space "${target.spaceId}" is unavailable for ${normalized}`, {
            spaceId: target.spaceId
          });
        }
        const rawPayload = rewritePayloadToRaw(normalized, payload, "cloud", target.spaceId, router);
        try {
          const res = await cloudBackend.rpc.call(channel, normalized, rawPayload, signal);
          syncPagePeerOfflineState(normalized, target, res);
          if (!res.ok) return res;
          const rewritten = rewriteValueToVirtual(normalized, res.value, target.spaceId, router, "connected");
          pruneDeletedRoutes(normalized, target, rewritten);
          return { ok: true, value: rewritten };
        } catch (error) {
          return errorToRpcFailure(error, "gateway/carrier-lost");
        }
      }
      function open(channel, endpoint, payload, signal, uplink) {
        if (channel !== "/api") {
          if (typeof local.rpc.open !== "function") {
            throw new Error(`transport-mux: local backend has no open() for ${channel}/${endpoint}`);
          }
          return local.rpc.open(channel, endpoint, payload, signal, uplink);
        }
        const normalized = normalizeEndpoint2(endpoint);
        if (normalized === "$events") return eventsMux.openVirtualEventsStream(payload, signal);
        if (normalized === "workspace/follow") return aggregators.openWorkspaceFollow(payload, signal);
        if (normalized === "session/control") return aggregators.openSessionControl(payload, signal);
        if (normalized === "sessionStatus/follow") return aggregators.openSessionStatusFollow(payload, signal);
        if (isHostGlobalEndpoint(normalized)) {
          if (typeof local.rpc.open !== "function") {
            throw new Error(`transport-mux: local backend has no open() for ${normalized}`);
          }
          return local.rpc.open(channel, endpoint, payload, signal, uplink);
        }
        const target = extractTargetFromCall(normalized, payload, router);
        if (target.kind === "conflict" || target.kind === "missing-target") {
          throw taggedStreamError("gateway/bad-request", target.error || `Invalid stream target for ${normalized}`);
        }
        if (target.backend !== "cloud" || !target.spaceId) {
          if (typeof local.rpc.open !== "function") {
            throw new Error(`transport-mux: local backend has no open() for ${normalized}`);
          }
          return local.rpc.open(channel, endpoint, payload, signal, uplink);
        }
        const spaceId = target.spaceId;
        const cloudBackend = cloudBackends.get(spaceId);
        if (!cloudBackend || !cloudBackend.isAvailable() || typeof cloudBackend.rpc.open !== "function") {
          throw taggedStreamError("gateway/carrier-lost", `Cloud space "${spaceId}" stream unavailable for ${normalized}`);
        }
        const rawPayload = rewritePayloadToRaw(normalized, payload, "cloud", spaceId, router);
        const source = cloudBackend.rpc.open(channel, normalized, rawPayload, signal, uplink);
        const mapItem = (item) => rewriteValueToVirtual(normalized, item, spaceId, router, "connected");
        if (normalized === "session/follow" && target.virtualId) {
          registerFollowedSession(target.virtualId, signal);
          return mapFollowedAsyncIterable(source, mapItem, target.virtualId);
        }
        return mapAsyncIterable(source, mapItem);
      }
      async function* mapFollowedAsyncIterable(source, mapper, trackedId) {
        try {
          for await (const item of source) {
            peerOfflineFollowedSessions.delete(trackedId);
            yield mapper(item);
          }
        } catch (error) {
          const code = error && typeof error === "object" ? (
            /** @type {any} */
            error.code ?? /** @type {any} */
            error.rpcError?.code
          ) : void 0;
          if (code === "peer/offline") {
            peerOfflineFollowedSessions.add(trackedId);
          }
          throw error;
        }
      }
      async function* mapAsyncIterable(source, mapper) {
        for await (const item of source) {
          yield mapper(item);
        }
      }
      const rawLocal = local.raw;
      return {
        rpc: { call, open },
        ...rawLocal.loadBundle ? { loadBundle: rawLocal.loadBundle } : {},
        ...rawLocal.resolveAsset ? { resolveAsset: rawLocal.resolveAsset } : {},
        ...rawLocal.ownsHost !== void 0 ? { ownsHost: rawLocal.ownsHost } : {},
        ...rawLocal.createWebSocket ? { createWebSocket: rawLocal.createWebSocket } : {},
        ...rawLocal.streamBaseUrl !== void 0 ? { streamBaseUrl: rawLocal.streamBaseUrl } : {},
        $mux: {
          aggregators,
          cloudBackends,
          dispose: () => {
            activeFollowedSessions.clear();
            peerOfflineFollowedSessions.clear();
            activeFollowCounts.clear();
            eventsMux.setCloud(null);
            eventsMux.dispose();
          },
          eventsMux,
          getCloudClientId: (spaceId) => eventsMux.getCloudClientId(spaceId),
          getCloudState: (spaceId) => eventsMux.getCloudState(spaceId),
          getCloudWorkspaceReadiness: () => aggregators.getCloudWorkspaceReadiness(),
          notifyCloudAvailable: (spaceId) => eventsMux.notifyCloudAvailable(spaceId),
          reconnectCloud: (spaceId) => eventsMux.reconnectCloud(spaceId),
          router,
          selfEcho,
          visibility,
          setActiveSpaceId: (nextSpaceId) => {
            activeSpaceId = typeof nextSpaceId === "string" && nextSpaceId.trim() ? nextSpaceId.trim() : null;
          },
          getActiveSpaceId: () => defaultCloudSpaceId(),
          setCloud: (cloud, clouds) => {
            eventsMux.setCloud(cloud, clouds);
            for (const sid of [...activeFollowedSessions, ...peerOfflineFollowedSessions]) {
              const prefix = "cloud:";
              if (!sid.startsWith(prefix)) continue;
              const rest = sid.slice(prefix.length);
              const sepIdx = rest.indexOf(":");
              const space = sepIdx >= 0 ? rest.slice(0, sepIdx) : "";
              if (space && !cloudBackends.has(space)) {
                activeFollowedSessions.delete(sid);
                peerOfflineFollowedSessions.delete(sid);
                activeFollowCounts.delete(sid);
              }
            }
            aggregators.syncSubscriptions();
          }
        }
      };
    }
    module2.exports = {
      createDualBackendTransport
    };
  }
});

// src/shared/cloud-multiplexer/upload-mux.js
var require_upload_mux = __commonJS({
  "src/shared/cloud-multiplexer/upload-mux.js"(exports, module2) {
    "use strict";
    var { createIdRouter } = require_id_routing();
    var RELATIVE_DUMMY_ORIGIN = "http://wisle-upload.invalid";
    function normalizeUploadTarget(target, label) {
      if (!target) return null;
      if (typeof target === "function") {
        return { fetch: target, spaceId: "default", isAvailable: () => true };
      }
      if (typeof target === "object" && typeof target.fetch === "function") {
        const desc = (
          /** @type {CloudUploadDescriptor} */
          target
        );
        const fetchFn = desc.fetch.bind(desc);
        return {
          fetch: fetchFn,
          spaceId: desc.spaceId || "default",
          isAvailable: () => {
            if (typeof desc.isAvailable === "function") return Boolean(desc.isAvailable());
            if (desc.connected === false || desc.authenticated === false) return false;
            return true;
          }
        };
      }
      throw new TypeError(`upload-mux: ${label} must provide a fetch function`);
    }
    function parseUploadInput(input) {
      if (input instanceof URL) {
        const cloned = new URL(input.href);
        return {
          url: cloned,
          formatWith: (updated) => new URL(updated.href)
        };
      }
      if (typeof input !== "string" || input.length === 0) {
        throw new TypeError("upload-mux: upload input must be a non-empty string or URL");
      }
      const isAbsolute = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(input);
      if (isAbsolute) {
        const parsed2 = new URL(input);
        return {
          url: parsed2,
          formatWith: (updated) => updated.href
        };
      }
      const hasLeadingSlash = input.startsWith("/");
      const parsed = new URL(hasLeadingSlash ? input : `/${input}`, RELATIVE_DUMMY_ORIGIN);
      return {
        url: parsed,
        formatWith: (updated) => {
          const path = hasLeadingSlash ? updated.pathname : updated.pathname.slice(1);
          return `${path}${updated.search}`;
        }
      };
    }
    function createDualFileUpload(options) {
      if (!options || !options.local) {
        throw new TypeError("upload-mux: options.local is required");
      }
      const normalizedLocal = normalizeUploadTarget(options.local, "options.local");
      if (!normalizedLocal) {
        throw new TypeError("upload-mux: options.local is required");
      }
      const localTarget = normalizedLocal;
      const router = options.router || createIdRouter();
      const cloudTargets = /* @__PURE__ */ new Map();
      const setCloud = (cloud, clouds) => {
        cloudTargets.clear();
        const single = normalizeUploadTarget(cloud, "options.cloud");
        if (single) cloudTargets.set(single.spaceId, single);
        const list = clouds instanceof Map ? [...clouds.values()] : Array.isArray(clouds) ? clouds : [];
        for (const item of list) {
          const norm = normalizeUploadTarget(item, "options.clouds[]");
          if (norm) cloudTargets.set(norm.spaceId, norm);
        }
      };
      setCloud(options.cloud, options.clouds);
      async function uploadFetch(input, init) {
        const { url, formatWith } = parseUploadInput(input);
        const sessionId = url.searchParams.get("sessionId");
        if (!sessionId) {
          throw new TypeError("upload-mux: missing sessionId query parameter in upload request");
        }
        const resolved = router.resolveSessionId(sessionId);
        if (resolved.backend === "local") {
          return localTarget.fetch(input, init);
        }
        const spaceId = resolved.spaceId;
        const cloudTarget = spaceId ? cloudTargets.get(spaceId) : void 0;
        if (!cloudTarget || !cloudTarget.isAvailable()) {
          throw new Error(`upload-mux: cloud upload backend for space "${spaceId}" is unavailable`);
        }
        url.searchParams.set("sessionId", resolved.rawId);
        return cloudTarget.fetch(formatWith(url), init);
      }
      return {
        fetch: uploadFetch,
        setCloud,
        router
      };
    }
    module2.exports = {
      createDualFileUpload
    };
  }
});

// src/shared/cloud-multiplexer/repo-grouping.js
var require_repo_grouping = __commonJS({
  "src/shared/cloud-multiplexer/repo-grouping.js"(exports, module2) {
    "use strict";
    var SUPPORTED_SCHEMES = /* @__PURE__ */ new Set(["http:", "https:", "ssh:", "git:", "git+http:", "git+https:", "git+ssh:"]);
    var DEFAULT_PORTS = Object.freeze({
      "http:": "80",
      "git+http:": "80",
      "https:": "443",
      "git+https:": "443",
      "ssh:": "22",
      "git+ssh:": "22",
      "git:": "9418"
    });
    function normalizeRepoPath(rawPath) {
      let clean = rawPath.replaceAll("\\", "/").replace(/\/+/g, "/");
      clean = clean.replace(/^\/+/, "").replace(/\/+$/, "");
      if (!clean) return "";
      if (clean.toLowerCase().endsWith(".git")) {
        clean = clean.slice(0, -4).replace(/\/+$/, "");
      }
      return clean.toLowerCase();
    }
    function normalizeSchemeUrl(trimmed) {
      let parsed;
      try {
        parsed = new URL(trimmed);
      } catch {
        return "";
      }
      const proto = parsed.protocol.toLowerCase();
      if (!SUPPORTED_SCHEMES.has(proto)) return "";
      const host = parsed.hostname.toLowerCase();
      if (!host) return "";
      const port = parsed.port && parsed.port !== DEFAULT_PORTS[
        /** @type {keyof typeof DEFAULT_PORTS} */
        proto
      ] ? `:${parsed.port}` : "";
      const repoPath = normalizeRepoPath(parsed.pathname);
      if (!repoPath) return "";
      return `${host}${port}/${repoPath}`;
    }
    function normalizeScpUrl(trimmed) {
      if (/^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith(".")) return "";
      const colonIdx = trimmed.indexOf(":");
      if (colonIdx <= 0) return "";
      const authority = trimmed.slice(0, colonIdx);
      const rawPath = trimmed.slice(colonIdx + 1).split(/[?#]/)[0];
      if (!rawPath || authority.includes("/") || authority.includes("\\")) return "";
      const atIdx = authority.lastIndexOf("@");
      const hostPart = (atIdx >= 0 ? authority.slice(atIdx + 1) : authority).trim().toLowerCase();
      if (!hostPart || hostPart.length < 2) return "";
      if (atIdx < 0 && !hostPart.includes(".") && hostPart !== "localhost") return "";
      const repoPath = normalizeRepoPath(rawPath);
      if (!repoPath) return "";
      return `${hostPart}/${repoPath}`;
    }
    function normalizeGitRemoteUrl(rawUrl) {
      if (typeof rawUrl !== "string") return "";
      const trimmed = rawUrl.trim();
      if (!trimmed || /\s/.test(trimmed)) return "";
      if (trimmed.includes("://")) return normalizeSchemeUrl(trimmed);
      return normalizeScpUrl(trimmed);
    }
    function parseRemoteSectionName(line) {
      const secMatch = line.match(/^\[([^\]]+)\]/);
      if (!secMatch) return null;
      const remoteMatch = secMatch[1].trim().match(/^remote\s+"([^"]+)"$/i);
      return remoteMatch ? remoteMatch[1] : null;
    }
    function parseRemoteUrlEntry(line) {
      const eqIdx = line.indexOf("=");
      if (eqIdx <= 0) return "";
      if (line.slice(0, eqIdx).trim().toLowerCase() !== "url") return "";
      const raw = line.slice(eqIdx + 1).trim();
      if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
        return raw.slice(1, -1).trim();
      }
      return raw.replace(/\s+[#;].*$/, "").trim();
    }
    function extractGitRemoteUrlFromConfigText(configText) {
      if (typeof configText !== "string" || !configText) return "";
      const remotes = /* @__PURE__ */ new Map();
      let currentRemote = null;
      for (const rawLine of configText.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#") || line.startsWith(";")) continue;
        if (line.startsWith("[")) {
          currentRemote = parseRemoteSectionName(line);
          continue;
        }
        if (!currentRemote) continue;
        const url = parseRemoteUrlEntry(line);
        if (url) remotes.set(currentRemote, url);
      }
      return remotes.get("origin") || remotes.values().next().value || "";
    }
    module2.exports = {
      normalizeGitRemoteUrl,
      extractGitRemoteUrlFromConfigText
    };
  }
});

// src/shared/cloud-multiplexer/index.js
var require_cloud_multiplexer = __commonJS({
  "src/shared/cloud-multiplexer/index.js"(exports, module2) {
    "use strict";
    var {
      HOST_GLOBAL_NAMESPACES,
      LIVE_PEER_DELETE_SOURCE_ONLY,
      createIdRouter,
      decodeCloudEventId,
      decodeCloudId: decodeCloudId8,
      encodeCloudEventId,
      encodeCloudId: encodeCloudId3,
      extractTargetFromCall,
      isHostGlobalEndpoint,
      isLivePeerSelfEcho,
      isPeerVirtualId: isPeerVirtualId4,
      parsePeerRawId,
      parsePeerVirtualId: parsePeerVirtualId2
    } = require_id_routing();
    var {
      rewritePayloadToRaw,
      rewriteValueToVirtual
    } = require_wire_rewriter();
    var { createEventsMultiplexer } = require_events_mux();
    var { createDualBackendTransport } = require_transport_mux();
    var { createDualFileUpload } = require_upload_mux();
    var { AsyncQueue } = require_stream_utils();
    var {
      extractGitRemoteUrlFromConfigText,
      normalizeGitRemoteUrl
    } = require_repo_grouping();
    var {
      isManagedBotOwnerTag: isManagedBotOwnerTag2,
      isStagingVisibility
    } = require_visibility();
    function createWisleCloudMultiplexer2(options) {
      const router = options.router || createIdRouter();
      const transport = createDualBackendTransport({
        ...options,
        router
      });
      const localUpload = options.localUpload || (options.local.fetch ? { fetch: options.local.fetch } : null);
      const resolvedCloudUpload = options.cloudUpload || (options.cloud && options.cloud.fetch ? {
        fetch: options.cloud.fetch,
        spaceId: options.cloud.spaceId,
        isAvailable: options.cloud.isAvailable,
        connected: options.cloud.connected,
        authenticated: options.cloud.authenticated
      } : null);
      const cloudUploadsFromArray = options.cloudUploads || extractCloudUploads(options.clouds);
      const fileUpload = localUpload ? createDualFileUpload({
        local: localUpload,
        cloud: resolvedCloudUpload,
        clouds: cloudUploadsFromArray,
        router
      }) : null;
      return {
        transport,
        fileUpload,
        router,
        $mux: transport.$mux,
        setActiveSpaceId(nextSpaceId) {
          transport.$mux.setActiveSpaceId(nextSpaceId);
        },
        setCloud(cloud, clouds) {
          transport.$mux.setCloud(cloud, clouds);
          if (fileUpload) {
            const nextCloudUpload = cloud && cloud.fetch ? {
              fetch: cloud.fetch,
              spaceId: cloud.spaceId,
              isAvailable: cloud.isAvailable,
              connected: cloud.connected,
              authenticated: cloud.authenticated
            } : null;
            fileUpload.setCloud(nextCloudUpload, extractCloudUploads(clouds));
          }
        },
        dispose() {
          transport.$mux.dispose();
        }
      };
    }
    function extractCloudUploads(clouds) {
      if (!clouds) return void 0;
      const list = clouds instanceof Map ? [...clouds.values()] : clouds;
      const out = [];
      for (const item of list) {
        if (item && typeof item.fetch === "function") {
          out.push({
            fetch: item.fetch,
            spaceId: item.spaceId,
            isAvailable: item.isAvailable,
            connected: item.connected,
            authenticated: item.authenticated
          });
        }
      }
      return out;
    }
    module2.exports = {
      AsyncQueue,
      HOST_GLOBAL_NAMESPACES,
      LIVE_PEER_DELETE_SOURCE_ONLY,
      createDualBackendTransport,
      createDualFileUpload,
      createEventsMultiplexer,
      createIdRouter,
      createWisleCloudMultiplexer: createWisleCloudMultiplexer2,
      decodeCloudEventId,
      decodeCloudId: decodeCloudId8,
      encodeCloudEventId,
      encodeCloudId: encodeCloudId3,
      extractGitRemoteUrlFromConfigText,
      extractTargetFromCall,
      isHostGlobalEndpoint,
      isLivePeerSelfEcho,
      isPeerVirtualId: isPeerVirtualId4,
      isManagedBotOwnerTag: isManagedBotOwnerTag2,
      isStagingVisibility,
      normalizeGitRemoteUrl,
      parsePeerRawId,
      parsePeerVirtualId: parsePeerVirtualId2,
      rewritePayloadToRaw,
      rewriteValueToVirtual
    };
  }
});

// vendor/dsh-cloud/client-src/index.js
var index_exports = {};
__export(index_exports, {
  NS: () => NS,
  apply: () => apply,
  bootstrapCloudMultiplexer: () => bootstrapCloudMultiplexer,
  createCloudAccountSection: () => createCloudAccountSection,
  createCloudLauncher: () => createCloudLauncher,
  createCloudModelRoutingFooter: () => createCloudModelRoutingFooter,
  createCloudNotices: () => createCloudNotices,
  createCloudSessionController: () => createCloudSessionController,
  createCloudSessionMenuContribution: () => createCloudSessionMenuContribution,
  createCloudSessionOverlayHost: () => createCloudSessionOverlayHost,
  createCloudStore: () => createCloudStore,
  createCloudWorkspaceMenuContribution: () => createCloudWorkspaceMenuContribution,
  createDeepSeekAccountStore: () => createDeepSeekAccountStore,
  createHeroTargetSelector: () => createHeroTargetSelector,
  createModelSyncExtras: () => createModelSyncExtras,
  createRemoteHostRegistry: () => createRemoteHostRegistry,
  createSessionHandoffActions: () => createSessionHandoffActions,
  createSessionRowBadge: () => createSessionRowBadge,
  createWorkspaceRowBadge: () => createWorkspaceRowBadge,
  en: () => en,
  inject: () => inject,
  name: () => name,
  remoteHostRegistry: () => remoteHostRegistry,
  zh: () => zh
});
module.exports = __toCommonJS(index_exports);
var React16 = __toESM(require("react"), 1);

// vendor/dsh-cloud/client-src/transfer-locales.js
var transferZh = {
  "handoff.toLocal": "\u4ECE\u4E91\u7AEF\u53D6\u56DE\u4ED3\u5E93\u7248\u672C",
  "handoff.toLocalShort": "\u53D6\u56DE\u7248\u672C\u2026",
  "handoff.toCloud": "\u4FDD\u5B58\u4ED3\u5E93\u7248\u672C\u2026",
  "handoff.menuAriaSandbox": "\u4E91\u7AEF\u6C99\u7BB1\u64CD\u4F5C",
  "handoff.menuAriaLocal": "\u4E91\u7AEF\u534F\u540C\uFF08\u672C\u673A\u8FD0\u884C\uFF09\u64CD\u4F5C",
  "handoff.modalLocalTitle": "\u53D6\u56DE\u4ED3\u5E93\u7248\u672C",
  "handoff.modalCloudTitle": "\u4FDD\u5B58\u4ED3\u5E93\u7248\u672C",
  "handoff.targetRepo": "\u672C\u5730\u4ED3\u5E93\u6587\u4EF6\u5939",
  "handoff.targetRepoPlaceholder": "\u4F8B\u5982\uFF1A/path/to/my-app",
  "handoff.snapshotId": "\u7248\u672C\u7F16\u53F7",
  "handoff.snapshotPlaceholder": "\u7C98\u8D34\u4E0A\u4F20\u65F6\u6536\u5230\u7684\u7248\u672C\u7F16\u53F7",
  "handoff.buildCommand": "\u672C\u5730\u6784\u5EFA\u547D\u4EE4\uFF08\u53EF\u9009\uFF09",
  "handoff.buildCommandPlaceholder": "\u4F8B\u5982\uFF1Anpm test\uFF08\u53EF\u7559\u7A7A\uFF09",
  "handoff.confirm": "\u5F00\u59CB\u4F20\u8F93",
  "handoff.cancel": "\u53D6\u6D88",
  "handoff.success": "\u5DF2\u4FDD\u5B58\u3002\u5728\u76EE\u6807\u8BBE\u5907\u9009\u300C\u4ECE\u4E91\u7AEF\u53D6\u56DE\u300D\u7C98\u8D34\u4E0B\u65B9\u7F16\u53F7\uFF0C\u539F\u4F1A\u8BDD\u4FDD\u7559\u3002",
  "handoff.failed": "\u65E0\u6CD5\u4F20\u8F93\u7248\u672C\uFF0C\u8BF7\u68C0\u67E5\u6240\u9009\u5DE5\u4F5C\u533A\u548C\u4ED3\u5E93\u72B6\u6001\u3002",
  "bundle.export": "\u590D\u5236\u4F1A\u8BDD\u5230\u4E91\u7AEF",
  "bundle.import": "\u590D\u5236\u4F1A\u8BDD\u5230\u672C\u5730",
  "bundle.panelToggle": "\u4F20\u8F93\u4F1A\u8BDD",
  "bundle.panelAction": "\u4F20\u8F93\u4F1A\u8BDD\u2026",
  "bundle.modalTitle": "\u4F20\u8F93\u4F1A\u8BDD",
  "bundle.modalExportDesc": "\u4FDD\u5B58\u5F53\u524D\u4F1A\u8BDD\u526F\u672C\u5230\u4E91\u7AEF\u5DE5\u4F5C\u533A",
  "bundle.modalImportDesc": "\u5C06\u4E91\u7AEF\u4F1A\u8BDD\u4FDD\u5B58\u4E3A\u672C\u5730\u72EC\u7ACB\u4F1A\u8BDD",
  "bundle.cloudSessionId": "\u4E91\u7AEF\u4F1A\u8BDD ID\uFF08\u53EF\u9009\uFF09",
  "bundle.cloudSessionPlaceholder": "\u7559\u7A7A\u9ED8\u8BA4\u4F7F\u7528\u5F53\u524D\u4E91\u7AEF\u4F1A\u8BDD",
  "bundle.bundleId": "\u4F1A\u8BDD\u526F\u672C ID\uFF08\u53EF\u9009\uFF09",
  "bundle.bundleIdPlaceholder": "\u586B\u5199\u540E\u4F18\u5148\u8BFB\u53D6\u8BE5\u526F\u672C",
  "bundle.targetWorkspace": "\u672C\u5730\u4ED3\u5E93\u6587\u4EF6\u5939\uFF08\u53EF\u9009\uFF09",
  "bundle.targetWorkspacePlaceholder": "\u7559\u7A7A\u5219\u4E0D\u5173\u8054\u6587\u4EF6\u5939",
  "bundle.confirmExport": "\u5F00\u59CB\u4F20\u8F93",
  "bundle.confirmImport": "\u5F00\u59CB\u4F20\u8F93",
  "bundle.exportSuccess": "\u5DF2\u590D\u5236\u4F1A\u8BDD\u5230\u4E91\u7AEF\uFF1A{id}",
  "bundle.importSuccess": "\u5DF2\u590D\u5236\u4F1A\u8BDD\u5230\u672C\u5730\uFF1A{id}",
  "bundle.failed": "\u65E0\u6CD5\u4F20\u8F93\uFF0C\u8BF7\u91CD\u8BD5\u3002",
  "transfer.titleToCloud": "\u4F20\u8F93\u5230\u4E91\u7AEF",
  "transfer.titleToLocal": "\u4ECE\u4E91\u7AEF\u53D6\u56DE",
  "transfer.modeLabel": "\u4F20\u8F93\u65B9\u5F0F",
  "transfer.modeLiveTitle": "\u4ED3\u5E93\u7248\u672C",
  "transfer.modeLiveToCloudDesc": "\u4EC5\u4FDD\u5B58\u4ED3\u5E93\u6539\u52A8\uFF0C\u4E0D\u79FB\u52A8\u5F53\u524D\u4F1A\u8BDD",
  "transfer.modeLiveToLocalDesc": "\u6309\u7F16\u53F7\u6062\u590D\u5230\u540C\u63D0\u4EA4\u4E14\u65E0\u6539\u52A8\u7684\u4ED3\u5E93",
  "transfer.modeCopyTitle": "\u590D\u5236\u4F1A\u8BDD",
  "transfer.modeCopyToCloudDesc": "\u590D\u5236\u4F1A\u8BDD\u5386\u53F2\u4E0E\u9644\u4EF6\uFF0C\u539F\u4F1A\u8BDD\u4FDD\u7559",
  "transfer.modeCopyToLocalDesc": "\u53D6\u56DE\u5386\u53F2\u4E0E\u9644\u4EF6\u5E76\u65B0\u5EFA\u672C\u5730\u4F1A\u8BDD",
  "transfer.repoFolderLabel": "\u672C\u5730\u4ED3\u5E93\u6587\u4EF6\u5939",
  "transfer.repoFolderPlaceholder": "\u9009\u62E9\u6216\u8F93\u5165\u672C\u5730\u6587\u4EF6\u5939\u8DEF\u5F84",
  "transfer.browse": "\u6D4F\u89C8\u2026",
  "transfer.advancedOptions": "\u9AD8\u7EA7\u9009\u9879",
  "transfer.advancedLiveToCloudHint": "\u7248\u672C\u4F1A\u8FC7\u671F\uFF0C\u4E14\u5FC5\u987B\u57FA\u4E8E\u540C\u4E00\u63D0\u4EA4",
  "transfer.advancedCopyToCloudHint": "\u4FDD\u5B58\u5230\u5F53\u524D\u5DE5\u4F5C\u533A\uFF0C\u4E0D\u542B\u4ED3\u5E93\u6587\u4EF6",
  "transfer.noSpaceWarning": "\u8BF7\u5148\u5728\u8D26\u53F7\u8BBE\u7F6E\u4E2D\u9009\u62E9\u4E91\u7AEF\u5DE5\u4F5C\u533A",
  "handoff.restore": "\u6062\u590D\u4ED3\u5E93\u7248\u672C",
  "handoff.restoring": "\u6062\u590D\u4E2D\u2026",
  "handoff.stage": "\u4FDD\u5B58\u4ED3\u5E93\u7248\u672C",
  "handoff.staging": "\u4FDD\u5B58\u4E2D\u2026",
  "handoff.applied": "\u7248\u672C\u5DF2\u6062\u590D\u5230 {path}\uFF0C\u5F53\u524D\u4F1A\u8BDD\u4FDD\u6301\u539F\u4F4D\u3002",
  "handoff.conflict": "\u76EE\u6807\u4ED3\u5E93\u6709\u672C\u5730\u4FEE\u6539\u6216\u63D0\u4EA4\u4E0D\u4E00\u81F4\uFF0C\u672A\u5199\u5165\u6587\u4EF6\u3002\u8BF7\u6E05\u7406\u4FEE\u6539\u6216\u5207\u6362\u63D0\u4EA4\u540E\u91CD\u8BD5\u3002",
  "handoff.buildFailed": "\u6587\u4EF6\u5DF2\u6062\u590D\u5230 {path}\uFF0C\u4F46\u6784\u5EFA\u672A\u901A\u8FC7\uFF0C\u8BF7\u67E5\u770B\u6784\u5EFA\u8F93\u51FA\u5E76\u4FEE\u590D\u3002",
  "transfer.changed": "\u8D26\u53F7\u6216\u5DE5\u4F5C\u533A\u5DF2\u5207\u6362\uFF0C\u8BF7\u91CD\u65B0\u6253\u5F00\u4F20\u8F93\u7A97\u53E3\u3002",
  "bundle.exporting": "\u590D\u5236\u4E2D\u2026",
  "bundle.importing": "\u53D6\u56DE\u4E2D\u2026",
  "bundle.unconfirmed": "\u672A\u80FD\u786E\u8BA4\u4F1A\u8BDD\u526F\u672C\u5DF2\u4FDD\u5B58\uFF0C\u8BF7\u524D\u5F80\u76EE\u6807\u4F4D\u7F6E\u6838\u5BF9\u3002",
  "bundle.saved": "\u4F1A\u8BDD\u5386\u53F2\u548C\u9644\u4EF6\u5DF2\u4FDD\u5B58\uFF0C\u53EF\u7528\u4EE5\u4E0B\u7F16\u53F7\u5728\u5176\u4ED6\u8BBE\u5907\u53D6\u56DE\u4F1A\u8BDD\u3002",
  "bundle.sessionId": "\u4E91\u7AEF\u4F1A\u8BDD\u7F16\u53F7",
  "bundle.copyId": "\u4F1A\u8BDD\u526F\u672C\u7F16\u53F7",
  "bundle.chooseId": "\u586B\u5199\u4F1A\u8BDD\u7F16\u53F7\u6216\u526F\u672C\u7F16\u53F7",
  "bundle.pasteSession": "\u7C98\u8D34\u590D\u5236\u65F6\u6536\u5230\u7684\u4E91\u7AEF\u4F1A\u8BDD\u7F16\u53F7",
  "transfer.confirm": "\u5F00\u59CB\u4F20\u8F93",
  "transfer.moreOptions": "\u66F4\u591A\u4F20\u8F93\u9009\u9879\u2026",
  "transfer.switchingToCloud": "\u6B63\u5728\u5207\u6362\u5230\u4E91\u7AEF\u6C99\u7BB1\u2026",
  "transfer.switchedToCloud": "\u5DF2\u5207\u6362\u5230\u4E91\u7AEF\u6C99\u7BB1\uFF0C\u53EF\u7EE7\u7EED\u5BF9\u8BDD",
  "transfer.switchedToCloudWithCode": "\u5DF2\u5207\u6362\u5230\u4E91\u7AEF\u6C99\u7BB1\u5E76\u540C\u6B65\u9879\u76EE\u4EE3\u7801",
  "transfer.switchingToLocal": "\u6B63\u5728\u5207\u6362\u56DE\u672C\u673A\u2026",
  "transfer.switchedToLocal": "\u5DF2\u5207\u6362\u56DE\u672C\u673A\uFF0C\u53EF\u7EE7\u7EED\u5BF9\u8BDD",
  "transfer.switchedToLocalWithCode": "\u5DF2\u5207\u6362\u56DE\u672C\u673A\u5E76\u540C\u6B65\u4E91\u7AEF\u4EE3\u7801\u6539\u52A8",
  "transfer.switchWorkspaceConflict": "\u672C\u5730\u6587\u4EF6\u6709\u672A\u540C\u6B65\u6539\u52A8\uFF0C\u5DF2\u505C\u6B62\u5207\u6362\u4EE5\u4FDD\u62A4\u4EE3\u7801\uFF0C\u8BF7\u5148\u63D0\u4EA4\u6216\u540C\u6B65\u540E\u91CD\u8BD5\u3002",
  "transfer.switchWorkspaceTooLarge": "\u9879\u76EE\u6E90\u7801\u4F53\u79EF\u6216\u6587\u4EF6\u6570\u8D85\u51FA\u4E91\u7AEF\u540C\u6B65\u4E0A\u9650\uFF0832 MB / 5000 \u6587\u4EF6\uFF09",
  "transfer.switchWorkspaceUnsupported": "\u5F53\u524D\u670D\u52A1\u5668\u4E0D\u652F\u6301\u9879\u76EE\u4EE3\u7801\u540C\u6B65\uFF0C\u8BF7\u5347\u7EA7\u670D\u52A1\u5668\u540E\u91CD\u8BD5\u3002",
  "transfer.switchConfirming": "\u6B63\u5728\u786E\u8BA4\u5207\u6362\u7ED3\u679C\u2026",
  "transfer.switchCommittedOpenFailed": "\u5207\u6362\u5DF2\u5B8C\u6210\uFF0C\u4F46\u81EA\u52A8\u6253\u5F00\u4F1A\u8BDD\u5931\u8D25\uFF0C\u8BF7\u4ECE\u5217\u8868\u6253\u5F00",
  "transfer.switchBridgeUnavailable": "\u5F53\u524D\u73AF\u5883\u4E0D\u652F\u6301\u5728\u4E91\u7AEF\u4E0E\u672C\u673A\u95F4\u5207\u6362",
  "transfer.switchFailed": "\u65E0\u6CD5\u5207\u6362\uFF0C\u8BF7\u91CD\u8BD5\u3002",
  "transfer.switchBlockedActiveGroup": "\u8BE5\u961F\u53CB\u4ECD\u5728\u8FDB\u884C\u4E2D\u7684\u7FA4\u804A\u91CC\uFF0C\u8BF7\u5148\u6682\u505C\u6216\u79FB\u51FA\u7FA4\u804A\u540E\u518D\u5207\u6362",
  "transfer.switchBlockedActiveWorker": "\u8BE5\u961F\u53CB\u6709\u8FDB\u884C\u4E2D\u7684\u540E\u53F0\u4EFB\u52A1\uFF0C\u8BF7\u7B49\u5F85\u5B8C\u6210\u6216\u505C\u6B62\u540E\u518D\u5207\u6362",
  "transfer.switchBlockedActiveSideChat": "\u8BE5\u961F\u53CB\u5B58\u5728\u672A\u5173\u95ED\u7684\u652F\u7EBF\u4F1A\u8BDD\uFF0C\u8BF7\u5148\u5173\u95ED\u540E\u518D\u5207\u6362",
  "transfer.switchBlockedUnsupportedConsumer": "\u8BE5\u961F\u53CB\u8FDE\u63A5\u4E86\u6682\u4E0D\u652F\u6301\u8DE8\u7AEF\u8FC1\u79FB\u7684\u6D88\u606F\u6E20\u9053\uFF0C\u8BF7\u5148\u65AD\u5F00\u540E\u518D\u5207\u6362",
  "transfer.switchBlockedPlaintextSecret": "\u68C0\u6D4B\u5230\u672A\u52A0\u5BC6\u7684\u654F\u611F\u4FE1\u606F\uFF0C\u5DF2\u963B\u6B62\u5207\u6362\u3002\u8BF7\u79FB\u9664\u6216\u52A0\u5BC6\u540E\u518D\u8BD5\u3002",
  "transfer.switchDigestMismatch": "\u5207\u6362\u8BF7\u6C42\u9A8C\u8BC1\u4E0D\u4E00\u81F4\uFF0C\u8BF7\u91CD\u8BD5\u3002",
  "transfer.switchStaleEpoch": "\u8FD0\u884C\u73AF\u5883\u5DF2\u53D8\u5316\uFF0C\u5DF2\u81EA\u52A8\u5237\u65B0\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5",
  "transfer.switchVerificationFailed": "\u76EE\u6807\u73AF\u5883\u9A8C\u8BC1\u672A\u901A\u8FC7\uFF0C\u5DF2\u7559\u5728\u539F\u73AF\u5883\u7EE7\u7EED\u8FD0\u884C",
  "transfer.switchApprovalAlreadyConsumed": "\u8BE5\u4E00\u6B21\u6027\u6388\u6743\u5DF2\u4F7F\u7528\uFF0C\u65E0\u6CD5\u91CD\u590D\u6267\u884C",
  "transfer.switchApprovalDigestMismatch": "\u5F85\u6267\u884C\u64CD\u4F5C\u4E0E\u5DF2\u6279\u51C6\u5185\u5BB9\u4E0D\u4E00\u81F4\uFF0C\u5DF2\u62D2\u7EDD\u6267\u884C",
  "transfer.switchApprovalExpired": "\u5BA1\u6279\u5DF2\u8FC7\u671F\uFF0C\u8BF7\u91CD\u65B0\u786E\u8BA4",
  "transfer.switchStandingGrantRevoked": "\u6388\u6743\u5DF2\u64A4\u9500\uFF0C\u5DF2\u505C\u6B62\u540E\u7EED\u5199\u5165\u3002",
  "transfer.switchGroupDeliveryDuplicate": "\u91CD\u590D\u7684\u7FA4\u7EC4\u6D88\u606F\u5DF2\u81EA\u52A8\u5408\u5E76",
  "transfer.switchFailoverDisabled": "\u672A\u542F\u7528\u4E91\u7AEF\u81EA\u52A8\u63A5\u7BA1",
  "transfer.switchFailoverGraceNotElapsed": "\u672C\u673A\u79BB\u7EBF\u65F6\u95F4\u5C1A\u672A\u8D85\u8FC7\u5BBD\u9650\u671F\uFF0C\u6682\u4E0D\u53EF\u7531\u4E91\u7AEF\u63A5\u7BA1",
  "transfer.switchFailoverPolicyConflict": "\u81EA\u52A8\u63A5\u7BA1\u4E0E\u79BB\u7EBF\u65F6\u7531\u672C\u673A\u7EE7\u7EED\u6267\u884C\u4E0D\u53EF\u540C\u65F6\u5F00\u542F",
  "transfer.switchChannelNotTakeoverEligible": "\u6709\u6D88\u606F\u6E20\u9053\u4E0D\u652F\u6301\u4E91\u7AEF\u63A5\u7BA1\uFF0C\u65E0\u6CD5\u542F\u7528\u81EA\u52A8\u63A5\u7BA1",
  "transfer.switchOutboundPendingReconcile": "\u5916\u90E8\u6D88\u606F\u53D1\u9001\u7ED3\u679C\u672A\u77E5\uFF0C\u5DF2\u6682\u505C\u81EA\u52A8\u91CD\u53D1\uFF0C\u8BF7\u624B\u52A8\u786E\u8BA4\u3002",
  "failover.takenOver": "\u672C\u673A\u79BB\u7EBF\u540E\u5DF2\u7531\u4E91\u7AEF\u63A5\u7BA1\u8FD0\u884C",
  "failover.staleEpochReconverged": "\u8FD0\u884C\u73AF\u5883\u5DF2\u66F4\u65B0\uFF0C\u5DF2\u81EA\u52A8\u5207\u6362\u5230\u6700\u65B0\u8FD0\u884C\u4F4D\u7F6E",
  "failover.reconcilePending": "\u79BB\u7EBF\u671F\u95F4\u6709\u6539\u52A8\u5F85\u540C\u6B65\u548C\u786E\u8BA4",
  "failover.pendingDrafts": "{count} \u6761\u79BB\u7EBF\u8349\u7A3F\u5F85\u540C\u6B65",
  "failover.pendingConflicts": "{count} \u5904\u5185\u5BB9\u51B2\u7A81\u5F85\u5904\u7406",
  "failover.outboundPendingReconcile": "\u6709 {count} \u6761\u5916\u90E8\u6D88\u606F\u53D1\u9001\u7ED3\u679C\u672A\u77E5\uFF0C\u5DF2\u6682\u505C\u81EA\u52A8\u91CD\u53D1\uFF0C\u8BF7\u624B\u52A8\u786E\u8BA4",
  "transfer.managedBotUnsupported": "\u5927\u80A5\u9C7C\u961F\u53CB\u5F53\u524D\u5728\u672C\u5730\u8FD0\u884C\uFF0C\u6682\u4E0D\u652F\u6301\u76F4\u63A5\u5207\u6362\u4E91\u7AEF",
  "sessionEnv.switchToCloud": "\u5207\u6362\u5230\u4E91\u7AEF",
  "sessionEnv.switchingToCloud": "\u6B63\u5728\u5207\u6362\u5230\u4E91\u7AEF\u6C99\u7BB1\u2026",
  "sessionEnv.switchToLocal": "\u5207\u6362\u56DE\u672C\u673A",
  "sessionEnv.switchingToLocal": "\u6B63\u5728\u5207\u6362\u56DE\u672C\u673A\u2026",
  "sessionEnv.moveToCloudAction": "\u79FB\u5230\u4E91\u7AEF",
  "sessionEnv.signInMoveToCloud": "\u767B\u5F55\u4EE5\u79FB\u5230\u4E91\u7AEF",
  "sessionEnv.moveToLocalAction": "\u79FB\u56DE\u672C\u673A",
  "sessionEnv.confirmingSwitch": "\u6B63\u5728\u786E\u8BA4\u5207\u6362\u7ED3\u679C\u2026",
  "sessionEnv.managedBotLocalOnly": "\u5927\u80A5\u9C7C\u961F\u53CB\u5F53\u524D\u5728\u672C\u5730\u8FD0\u884C",
  "sessionEnv.comingSoon": "\u5373\u5C06\u652F\u6301",
  "machine.offlineGroup": "\u79BB\u7EBF",
  "machine.sshSection": "SSH \u8FDC\u7A0B",
  "machine.justNow": "\u521A\u521A",
  "machine.minutesAgo": "{n} \u5206\u949F\u524D",
  "machine.hoursAgo": "{n} \u5C0F\u65F6\u524D",
  "machine.daysAgo": "{n} \u5929\u524D",
  "account.signingIn": "\u767B\u5F55\u4E2D\u2026",
  "account.signingOut": "\u9000\u51FA\u4E2D\u2026",
  "account.connectingServer": "\u8FDE\u63A5\u4E2D\u2026",
  "account.submittingSignIn": "\u767B\u5F55\u4E2D\u2026",
  "account.submittingRegister": "\u6CE8\u518C\u4E2D\u2026",
  "account.subRedeeming": "\u6FC0\u6D3B\u4E2D\u2026",
  "account.foreignReplacing": "\u5207\u6362\u4E2D\u2026",
  "account.repairingDevice": "\u4FEE\u590D\u4E2D\u2026",
  "account.linkedAdding": "\u6DFB\u52A0\u4E2D\u2026",
  "launcher.working": "\u5904\u7406\u4E2D\u2026"
};
var transferEn = {
  "handoff.toLocal": "Retrieve repository snapshot",
  "handoff.toLocalShort": "Retrieve snapshot\u2026",
  "handoff.toCloud": "Save repository snapshot\u2026",
  "handoff.menuAriaSandbox": "Cloud sandbox actions",
  "handoff.menuAriaLocal": "Cloud local runner actions",
  "handoff.modalLocalTitle": "Retrieve repository snapshot",
  "handoff.modalCloudTitle": "Save repository snapshot",
  "handoff.targetRepo": "Local repository folder",
  "handoff.targetRepoPlaceholder": "e.g. /path/to/my-app",
  "handoff.snapshotId": "Snapshot ID",
  "handoff.snapshotPlaceholder": "Paste the ID returned after upload",
  "handoff.buildCommand": "Local build command (optional)",
  "handoff.buildCommandPlaceholder": "e.g. npm test",
  "handoff.confirm": "Start transfer",
  "handoff.cancel": "Cancel",
  "handoff.success": "Saved. On the destination device, choose Retrieve from cloud and paste the ID below. This session stays here.",
  "handoff.failed": "Couldn\u2019t transfer the snapshot. Check the workspace and repository.",
  "bundle.export": "Copy session to cloud",
  "bundle.import": "Copy session to local",
  "bundle.panelToggle": "Transfer session",
  "bundle.panelAction": "Transfer session\u2026",
  "bundle.modalTitle": "Transfer session",
  "bundle.modalExportDesc": "Save a copy of this session to the cloud workspace",
  "bundle.modalImportDesc": "Save this cloud session locally",
  "bundle.cloudSessionId": "Cloud session ID (optional)",
  "bundle.cloudSessionPlaceholder": "Defaults to active cloud session",
  "bundle.bundleId": "Session copy ID (optional)",
  "bundle.bundleIdPlaceholder": "If provided, this copy takes precedence",
  "bundle.targetWorkspace": "Local repository folder (optional)",
  "bundle.targetWorkspacePlaceholder": "Leave empty to skip linking a folder",
  "bundle.confirmExport": "Start transfer",
  "bundle.confirmImport": "Start transfer",
  "bundle.exportSuccess": "Copied session to cloud: {id}",
  "bundle.importSuccess": "Copied session to local: {id}",
  "bundle.failed": "Couldn\u2019t transfer. Try again.",
  "transfer.titleToCloud": "Transfer to cloud",
  "transfer.titleToLocal": "Retrieve from cloud",
  "transfer.modeLabel": "Transfer mode",
  "transfer.modeLiveTitle": "Repository snapshot",
  "transfer.modeLiveToCloudDesc": "Save repo changes only without moving this session",
  "transfer.modeLiveToLocalDesc": "Restore by ID into a clean repo on the same commit",
  "transfer.modeCopyTitle": "Copy session",
  "transfer.modeCopyToCloudDesc": "Copy session history and attachments; original stays",
  "transfer.modeCopyToLocalDesc": "Retrieve history and attachments as a local session",
  "transfer.repoFolderLabel": "Local repository folder",
  "transfer.repoFolderPlaceholder": "Choose or enter a local folder path",
  "transfer.browse": "Browse\u2026",
  "transfer.advancedOptions": "Advanced options",
  "transfer.advancedLiveToCloudHint": "Snapshots expire and require the same base commit",
  "transfer.advancedCopyToCloudHint": "Saved to this workspace without repo files",
  "transfer.noSpaceWarning": "Select a cloud workspace in Account settings first",
  "handoff.restore": "Restore snapshot",
  "handoff.restoring": "Restoring\u2026",
  "handoff.stage": "Save snapshot",
  "handoff.staging": "Saving\u2026",
  "handoff.applied": "Snapshot restored to {path}. Your session stays where it is.",
  "handoff.conflict": "The repo has local changes or a different commit. No files changed. Clean up changes or switch commits and try again.",
  "handoff.buildFailed": "Files restored to {path}, but the build failed. Check the build output and fix the errors.",
  "transfer.changed": "The account or workspace changed. Reopen the transfer dialog.",
  "bundle.exporting": "Copying\u2026",
  "bundle.importing": "Retrieving\u2026",
  "bundle.unconfirmed": "Could not confirm the session copy. Check the destination.",
  "bundle.saved": "Session history and attachments saved. Use this ID to retrieve the session on another device.",
  "bundle.sessionId": "Cloud session ID",
  "bundle.copyId": "Session copy ID",
  "bundle.chooseId": "Enter a session ID or a copy ID",
  "bundle.pasteSession": "Paste the cloud session ID from the receipt",
  "transfer.confirm": "Start transfer",
  "transfer.moreOptions": "More transfer options\u2026",
  "transfer.switchingToCloud": "Switching to cloud sandbox\u2026",
  "transfer.switchedToCloud": "Switched to cloud sandbox",
  "transfer.switchedToCloudWithCode": "Switched to cloud sandbox with project code synced",
  "transfer.switchingToLocal": "Switching back to local\u2026",
  "transfer.switchedToLocal": "Switched back to local",
  "transfer.switchedToLocalWithCode": "Switched back to local and synced cloud code changes",
  "transfer.switchWorkspaceConflict": "Local project files have unsynced changes. Switching stopped to protect your code. Commit or sync them and try again.",
  "transfer.switchWorkspaceTooLarge": "Project source exceeds cloud workspace sync limit (32 MB / 5000 files)",
  "transfer.switchWorkspaceUnsupported": "This server doesn\u2019t support project code sync. Upgrade the server and try again.",
  "transfer.switchConfirming": "Confirming switch result\u2026",
  "transfer.switchCommittedOpenFailed": "Switch completed, but opening the session failed. Open it from the list.",
  "transfer.switchBridgeUnavailable": "Switching between cloud and local isn\u2019t available in this environment",
  "transfer.switchFailed": "Couldn\u2019t switch. Try again.",
  "transfer.switchBlockedActiveGroup": "This teammate is in an active group chat. Pause or remove it from the group chat before switching.",
  "transfer.switchBlockedActiveWorker": "This teammate has active background workers. Wait for completion or stop them before switching.",
  "transfer.switchBlockedActiveSideChat": "This teammate has open side sessions. Close them before switching",
  "transfer.switchBlockedUnsupportedConsumer": "This teammate is connected to a message channel that can\u2019t migrate yet. Disconnect it before switching",
  "transfer.switchBlockedPlaintextSecret": "Unencrypted sensitive data was found, so the switch was blocked. Remove or encrypt it and try again.",
  "transfer.switchDigestMismatch": "The switch request couldn\u2019t be verified. Try again.",
  "transfer.switchStaleEpoch": "The runtime environment changed. Routing refreshed automatically; try again later",
  "transfer.switchVerificationFailed": "Target environment verification failed. Staying on the current environment",
  "transfer.switchApprovalAlreadyConsumed": "This one-time approval was already used",
  "transfer.switchApprovalDigestMismatch": "The action doesn\u2019t match the approved request. Execution was denied",
  "transfer.switchApprovalExpired": "Approval expired. Confirm again.",
  "transfer.switchStandingGrantRevoked": "Authorization was revoked, so further writes stopped.",
  "transfer.switchGroupDeliveryDuplicate": "Duplicate group messages were merged automatically",
  "transfer.switchFailoverDisabled": "Cloud auto-failover is disabled.",
  "transfer.switchFailoverGraceNotElapsed": "The offline grace period hasn\u2019t ended yet. Cloud takeover isn\u2019t available yet",
  "transfer.switchFailoverPolicyConflict": "Auto-failover can\u2019t be enabled together with offline local execution",
  "transfer.switchChannelNotTakeoverEligible": "A message channel doesn\u2019t support cloud takeover, so auto-failover can\u2019t be enabled",
  "transfer.switchOutboundPendingReconcile": "External message send result is unknown. Auto-retry is paused until you confirm.",
  "failover.takenOver": "Taken over by cloud while local was offline",
  "failover.staleEpochReconverged": "The runtime environment was updated. Switched automatically to the current active environment",
  "failover.reconcilePending": "Changes made offline are waiting to sync and be confirmed",
  "failover.pendingDrafts": "{count} offline draft(s) waiting to sync",
  "failover.pendingConflicts": "{count} content conflict(s) need resolution",
  "failover.outboundPendingReconcile": "{count} external message(s) have an unknown send result. Automatic retry is paused until you confirm",
  "transfer.managedBotUnsupported": "Teammate conversations currently run locally and cannot switch to cloud directly",
  "sessionEnv.switchToCloud": "Switch to cloud",
  "sessionEnv.switchingToCloud": "Switching to cloud sandbox\u2026",
  "sessionEnv.switchToLocal": "Switch back to local",
  "sessionEnv.switchingToLocal": "Switching back to local\u2026",
  "sessionEnv.moveToCloudAction": "Move to Cloud",
  "sessionEnv.signInMoveToCloud": "Sign in to move to Cloud",
  "sessionEnv.moveToLocalAction": "Move to Local",
  "sessionEnv.confirmingSwitch": "Confirming switch result\u2026",
  "sessionEnv.managedBotLocalOnly": "Teammate runs locally",
  "sessionEnv.comingSoon": "Coming soon",
  "machine.offlineGroup": "Offline",
  "machine.sshSection": "SSH Remote",
  "machine.justNow": "Just now",
  "machine.minutesAgo": "{n}m ago",
  "machine.hoursAgo": "{n}h ago",
  "machine.daysAgo": "{n}d ago",
  "account.signingIn": "Signing in\u2026",
  "account.signingOut": "Signing out\u2026",
  "account.connectingServer": "Connecting\u2026",
  "account.submittingSignIn": "Signing in\u2026",
  "account.submittingRegister": "Creating account\u2026",
  "account.subRedeeming": "Redeeming\u2026",
  "account.foreignReplacing": "Switching\u2026",
  "account.repairingDevice": "Repairing\u2026",
  "account.linkedAdding": "Adding\u2026",
  "launcher.working": "Working\u2026"
};

// vendor/dsh-cloud/client-src/cloud-share-locales.js
var cloudShareZh = Object.freeze({
  "badge.cloudPeer": "\u4E91\u7AEF \xB7 {device}",
  "badge.cloudPeerTooltip": "{device} \xB7 {os} \xB7 \u5728\u7EBF",
  "badge.cloudPeerTooltipSimple": "{device} \xB7 \u5728\u7EBF",
  "sessionEnv.livePeerSubtitle": "\u4E91\u7AEF \xB7 {device}",
  "cloudShare.title": "\u4E91\u7AEF\u5171\u4EAB",
  "cloudShare.desc": "\u4E91\u7AEF\u5171\u4EAB",
  "cloudShare.descDetail": "\u628A\u8FD9\u53F0\u7535\u8111\u4E0A\u7684\u4F1A\u8BDD\u3001\u6587\u4EF6\u5939\u548C\u5927\u80A5\u9C7C\uFF0C\u5171\u4EAB\u7ED9\u767B\u5F55\u540C\u4E00\u8D26\u53F7\u7684\u5176\u4ED6\u8BBE\u5907\u3002\n\u2022 \u5F00\u542F\u540E\uFF1A\u5176\u4ED6\u8BBE\u5907\u53EF\u4EE5\u67E5\u770B\u548C\u65B0\u5EFA\u4F1A\u8BDD\u3001\u53D1\u9001\u6D88\u606F\uFF0C\u4F46\u4E0D\u80FD\u6388\u4E88\u5B8C\u5168\u6743\u9650\u3002\n\u2022 \u79BB\u7EBF\u65F6\uFF1A\u8FD9\u4E9B\u5185\u5BB9\u4F1A\u5728\u5176\u4ED6\u8BBE\u5907\u4E0A\u81EA\u52A8\u9690\u85CF\u3002\n\u2022 \u4E0D\u60F3\u5171\u4EAB\u7684\u6587\u4EF6\u5939\uFF1A\u5728\u5DE5\u4F5C\u533A\u83DC\u5355\u4E2D\u9009\u300C\u8BBE\u4E3A\u4EC5\u672C\u5730\u300D\u3002\n\u2022 \u4E0D\u5305\u542B\uFF1A\u5B8C\u6574\u7684\u684C\u9762\u548C\u7EC8\u7AEF\u63A7\u5236\uFF0C\u8BF7\u524D\u5F80\u300C\u8BBE\u7F6E \u2192 \u8FDC\u7A0B\u8FDE\u63A5\u300D\u3002",
  "cloudShare.statusOnline": "\u5DF2\u5F00\u542F",
  "cloudShare.statusEnabledOffline": "\u5DF2\u5F00\u542F \xB7 \u7B49\u5F85\u672C\u673A\u4E0A\u7EBF",
  "cloudShare.statusOff": "\u672A\u5F00\u542F",
  "cloudShare.statusSharingBadge": "\u4E91\u7AEF\u5171\u4EAB\u4E2D",
  "cloudShare.preventSleep": "\u5171\u4EAB\u65F6\u9632\u4F11\u7720",
  "cloudShare.serverUnsupported": "\u5F53\u524D\u670D\u52A1\u7AEF\u6682\u4E0D\u652F\u6301\u4E91\u7AEF\u5171\u4EAB\uFF0C\u8BF7\u5347\u7EA7\u670D\u52A1\u7AEF\u540E\u542F\u7528\u3002",
  "cloudShare.exclusionsCorrupt": "\u672C\u5730\u6392\u9664\u8BBE\u7F6E\u5F02\u5E38\uFF0C\u5DF2\u81EA\u52A8\u6682\u505C\u672C\u673A\u4E91\u7AEF\u5171\u4EAB\u4EE5\u4FDD\u62A4\u9690\u79C1\u3002",
  "cloudShare.devicesTitle": "\u540C\u8D26\u53F7\u8BBE\u5907",
  "cloudShare.devicesEmpty": "\u6682\u65E0\u540C\u8D26\u53F7\u8BBE\u5907",
  "cloudShare.deviceCurrent": "\u672C\u673A",
  "cloudShare.deviceOnline": "\u5728\u7EBF",
  "cloudShare.deviceOffline": "\u79BB\u7EBF",
  "cloudShare.excludeWorkspace": "\u8BBE\u4E3A\u4EC5\u672C\u5730",
  "cloudShare.restoreWorkspace": "\u6062\u590D\u4E91\u7AEF\u5171\u4EAB",
  "cloudShare.excludeWorkspaceDone": "\u5DF2\u5C06\u8BE5\u76EE\u5F55\u8BBE\u4E3A\u4EC5\u672C\u5730",
  "cloudShare.restoreWorkspaceDone": "\u5DF2\u6062\u590D\u8BE5\u76EE\u5F55\u7684\u4E91\u7AEF\u5171\u4EAB",
  "cloudShare.peerOfflineBanner": "\u8BBE\u5907\u300C{device}\u300D\u5DF2\u79BB\u7EBF\uFF0C\u4E0A\u7EBF\u540E\u81EA\u52A8\u6062\u590D",
  "cloudShare.unknownPeerDevice": "\u8FDC\u7AEF\u8BBE\u5907",
  "cloudShare.launcherOn": "\u4E91\u7AEF\u5171\u4EAB\uFF1A\u5DF2\u5F00\u542F",
  "cloudShare.launcherOff": "\u4E91\u7AEF\u5171\u4EAB\uFF1A\u672A\u5F00\u542F",
  "cloudShare.livePeerDeleteSourceOnly": "\u5176\u4ED6\u8BBE\u5907\u5171\u4EAB\u7684\u4F1A\u8BDD\u6216\u6587\u4EF6\u5939\u4EC5\u53EF\u5728\u6E90\u8BBE\u5907\u5220\u9664\u3002",
  "profileSync.title": "\u8D26\u53F7\u914D\u7F6E\u540C\u6B65",
  "profileSync.desc": "\u8D26\u53F7\u914D\u7F6E\u540C\u6B65",
  "profileSync.descDetail": "\u5728\u767B\u5F55\u540C\u4E00\u8D26\u53F7\u7684\u8BBE\u5907\u4E4B\u95F4\u540C\u6B65\u4F60\u7684\u4F7F\u7528\u4E60\u60EF\uFF0C\u6362\u8BBE\u5907\u540E\u4E0D\u7528\u91CD\u65B0\u8BBE\u7F6E\u3002\n\u2022 \u4F1A\u540C\u6B65\uFF1A\u5916\u89C2\u548C\u754C\u9762\u504F\u597D\u3001\u5FEB\u6377\u952E\u3001\u5168\u5C40\u6280\u80FD\u3001\u63D2\u4EF6\u6E05\u5355\u3001MCP \u914D\u7F6E\u3001\u6A21\u578B\u8DEF\u7531\u3002\n\u2022 \u4E0D\u4F1A\u540C\u6B65\uFF1AAPI \u5BC6\u94A5\u3001\u5DE5\u4F5C\u533A\u4F4D\u7F6E\u3001\u4EE3\u7406\u7B49\u53EA\u5C5E\u4E8E\u8FD9\u53F0\u7535\u8111\u7684\u8BBE\u7F6E\uFF1BMCP \u914D\u7F6E\u4E2D\u7684\u5BC6\u94A5\u4F1A\u5148\u79FB\u9664\u3002\n\u2022 \u4E0E\u300C\u4E91\u7AEF\u5171\u4EAB\u300D\u65E0\u5173\uFF1A\u4F1A\u8BDD\u548C\u6587\u4EF6\u5939\u4E0D\u4F1A\u901A\u8FC7\u8FD9\u91CC\u540C\u6B65\u3002",
  "profileSync.statusOn": "\u5DF2\u5F00\u542F",
  "profileSync.statusOff": "\u672A\u5F00\u542F",
  "profileSync.statusSyncing": "\u540C\u6B65\u4E2D\u2026",
  "profileSync.syncNow": "\u7ACB\u5373\u540C\u6B65",
  "profileSync.lastSynced": "\u4E0A\u6B21\u540C\u6B65\uFF1A{time}",
  "profileSync.neverSynced": "\u5C1A\u672A\u540C\u6B65",
  "profileSync.hubUnavailable": "\u9700\u8981\u5DF2\u9A8C\u8BC1\u7684\u4E2A\u4EBA\u7A7A\u95F4\u624D\u80FD\u5F00\u542F\u540C\u6B65\u3002",
  "cloudShare.launcherStateOn": "\u5DF2\u5F00\u542F",
  "cloudShare.launcherStateOff": "\u672A\u5F00\u542F",
  "cloudShare.otherDevicesOnline": "\u5176\u4ED6 {count} \u53F0\u8BBE\u5907\u5728\u7EBF"
});
var cloudShareEn = Object.freeze({
  "badge.cloudPeer": "Cloud \xB7 {device}",
  "badge.cloudPeerTooltip": "{device} \xB7 {os} \xB7 Online",
  "badge.cloudPeerTooltipSimple": "{device} \xB7 Online",
  "sessionEnv.livePeerSubtitle": "Cloud \xB7 {device}",
  "cloudShare.title": "Cloud sharing",
  "cloudShare.desc": "Cloud sharing",
  "cloudShare.descDetail": "Shares the sessions, folders, and Whale Bots on this computer with other devices signed in to your account.\n\u2022 When on: other devices can view and start sessions and send messages, but can\u2019t grant full access.\n\u2022 When offline: this content is hidden on your other devices.\n\u2022 To keep a folder private: choose \u201CKeep local only\u201D from the workspace menu.\n\u2022 Not included: full desktop and terminal control. Go to Settings \u2192 Remote connection.",
  "cloudShare.statusOnline": "On",
  "cloudShare.statusEnabledOffline": "On \xB7 Waiting for this device to come online",
  "cloudShare.statusOff": "Off",
  "cloudShare.statusSharingBadge": "Sharing live",
  "cloudShare.preventSleep": "Prevent sleep while sharing",
  "cloudShare.serverUnsupported": "This server does not support Cloud Sharing yet. Upgrade the server to enable it.",
  "cloudShare.exclusionsCorrupt": "Local exclusion settings are invalid. Cloud Sharing has been paused to protect private items.",
  "cloudShare.devicesTitle": "Account devices",
  "cloudShare.devicesEmpty": "No devices on this account",
  "cloudShare.deviceCurrent": "This device",
  "cloudShare.deviceOnline": "Online",
  "cloudShare.deviceOffline": "Offline",
  "cloudShare.excludeWorkspace": "Keep local only",
  "cloudShare.restoreWorkspace": "Resume cloud sharing",
  "cloudShare.excludeWorkspaceDone": "Directory set to local only.",
  "cloudShare.restoreWorkspaceDone": "Cloud sharing resumed for this directory.",
  "cloudShare.peerOfflineBanner": "Device \u201C{device}\u201D is offline. Will reconnect automatically when back online.",
  "cloudShare.unknownPeerDevice": "Remote device",
  "cloudShare.launcherOn": "Cloud sharing: On",
  "cloudShare.launcherOff": "Cloud sharing: Off",
  "cloudShare.livePeerDeleteSourceOnly": "Sessions and folders shared from another device can only be deleted on the source device.",
  "profileSync.title": "Account settings sync",
  "profileSync.desc": "Account settings sync",
  "profileSync.descDetail": "Keeps your preferences the same on devices signed in to your account, so you don\u2019t have to set them up again.\n\u2022 Synced: appearance and interface preferences, shortcuts, global skills, plugin list, MCP configurations, and model routing.\n\u2022 Not synced: settings specific to this computer, such as API keys, workspace location, and proxy. Secrets are removed from MCP configurations first.\n\u2022 Separate from Cloud sharing: sessions and folders aren\u2019t synced here.",
  "profileSync.statusOn": "On",
  "profileSync.statusOff": "Off",
  "profileSync.statusSyncing": "Syncing\u2026",
  "profileSync.syncNow": "Sync now",
  "profileSync.lastSynced": "Last synced: {time}",
  "profileSync.neverSynced": "Not synced yet",
  "profileSync.hubUnavailable": "Requires a verified personal space to enable sync.",
  "cloudShare.launcherStateOn": "On",
  "cloudShare.launcherStateOff": "Off",
  "cloudShare.otherDevicesOnline": "{count} other device(s) online"
});

// vendor/dsh-cloud/client-src/locales.js
var NS = "dsh-cloud";
var zh = Object.freeze({
  "launcher.menu": "\u8D26\u53F7\u4E0E\u8BBE\u7F6E\u83DC\u5355",
  "launcher.settings": "\u8BBE\u7F6E",
  "launcher.account": "Wisle \u8D26\u53F7",
  "launcher.accountSignIn": "\u767B\u5F55\u8D26\u53F7\u2026",
  "launcher.accountManage": "\u8D26\u53F7\u8BBE\u7F6E",
  "launcher.signIn": "\u767B\u5F55 Wisle \u8D26\u53F7",
  "launcher.signOut": "\u9000\u51FA Wisle \u8D26\u53F7",
  "launcher.signOutWisle": "\u9000\u51FA Wisle \u8D26\u53F7",
  "launcher.signOutDeepSeek": "\u9000\u51FA DeepSeek \u8D26\u53F7",
  "launcher.signedOut": "\u672A\u767B\u5F55",
  "launcher.officialCloud": "\u5B98\u65B9\u4E91",
  "launcher.selfHosted": "\u81EA\u5EFA\u670D\u52A1\u5668",
  "launcher.noticeForeign": "\u5F53\u524D\u8BBE\u5907\u5DF2\u5173\u8054\u5176\u4ED6\u8D26\u53F7\uFF0C\u8BF7\u524D\u5F80\u8D26\u53F7\u8BBE\u7F6E\u5207\u6362\u6216\u53D6\u6D88\u3002",
  "launcher.noticeTombstone": "\u672C\u673A\u8BBE\u5907\u5173\u8054\u5DF2\u5931\u6548\uFF0C\u8BF7\u91CD\u65B0\u767B\u5F55 Wisle \u8D26\u53F7\u4EE5\u6062\u590D\u8FDE\u63A5\u3002",
  "launcher.noticeBroken": "\u672C\u673A\u8FDE\u63A5\u51ED\u636E\u5F02\u5E38\uFF0C\u8BF7\u524D\u5F80\u8D26\u53F7\u8BBE\u7F6E\u68C0\u67E5\u3002",
  "launcher.noticeOrphaned": "\u672A\u627E\u5230\u5BF9\u5E94\u7684\u5DE5\u4F5C\u533A\uFF0C\u8BF7\u5237\u65B0\u6216\u5207\u6362\u3002",
  "launcher.noticeStopped": "\u672C\u673A\u8BBE\u5907\u8FDE\u63A5\u5DF2\u88AB\u670D\u52A1\u5668\u6682\u505C\uFF0C\u8BF7\u67E5\u770B\u8BE6\u60C5\u6216\u66F4\u65B0\u5E94\u7528\u3002",
  "launcher.noticeActionRepair": "\u91CD\u65B0\u914D\u5BF9",
  "launcher.noticeActionReregister": "\u91CD\u65B0\u6CE8\u518C",
  "launcher.noticeDetails": "\u8BE6\u60C5",
  "launcher.noticeDismiss": "\u5173\u95ED\u901A\u77E5",
  "launcher.statusCloudReconnecting": "Wisle \u4E91\u7AEF\u91CD\u8FDE\u4E2D\u2026",
  "launcher.statusCloudOffline": "Wisle \u4E91\u7AEF\u672A\u8FDE\u63A5",
  "launcher.statusCloudAlert": "Wisle \u4E91\u7AEF\uFF1A{state}",
  "launcher.statusLocalDisconnected": "Wisle \u670D\u52A1\u672A\u8FDE\u63A5",
  "launcher.statusLocalConnecting": "Wisle \u670D\u52A1\u91CD\u8FDE\u4E2D\u2026",
  "launcher.reconnectNow": "\u91CD\u65B0\u8FDE\u63A5",
  "launcher.repairConnection": "\u4FEE\u590D\u8FDE\u63A5",
  "launcher.resolveAccountConflict": "\u5904\u7406\u8D26\u53F7\u51B2\u7A81\u2026",
  "launcher.checkConnectionDetails": "\u8FDE\u63A5\u72B6\u6001\u2026",
  "account.nav": "\u8D26\u53F7",
  "account.title": "\u8D26\u53F7",
  "account.wisleTitle": "Wisle \u8D26\u53F7",
  "account.wisleSummarySignedOut": "Wisle \u8D26\u53F7",
  "account.wisleSummarySignedOutDetail": "\u514D\u8D39\u6CE8\u518C\u5E76\u767B\u5F55 Wisle \u8D26\u53F7\u540E\uFF0C\u53EF\u4F7F\u7528\u4EE5\u4E0B\u4E91\u7AEF\u529F\u80FD\uFF1A\n\u2022 \u4E91\u7AEF\u5171\u4EAB\u4E0E\u914D\u7F6E\u540C\u6B65\uFF1A\u5728\u540C\u8D26\u53F7\u8BBE\u5907\u95F4\u5171\u4EAB\u4F1A\u8BDD\u3001\u6587\u4EF6\u5939\u3001\u5927\u80A5\u9C7C\u53CA\u5E38\u7528\u8BBE\u7F6E\u3002\n\u2022 \u591A\u8BBE\u5907\u8FDC\u7A0B\u4E92\u8054\uFF1A\u8DE8\u8BBE\u5907\u67E5\u770B\u4E0E\u7EE7\u7EED\u4F1A\u8BDD\u3002\n\u2022 \u4E91\u7AEF\u6C99\u7BB1\uFF08\u6D4B\u8BD5\u7248\uFF09\uFF1A\u5728\u4E91\u7AEF\u8FD0\u884C\u4EFB\u52A1\uFF08\u53D7\u5F53\u524D\u670D\u52A1\u5668\u914D\u7F6E\u4E0E\u8BA2\u9605\u65B9\u6848\u63A7\u5236\uFF1B\u4E5F\u53EF\u8FDE\u63A5\u81EA\u5EFA\u670D\u52A1\u5668\uFF09\u3002",
  "account.wisleSummaryCustom": "\u81EA\u5EFA\u670D\u52A1\u5668\uFF1A{host}",
  "account.wisleSignIn": "\u767B\u5F55 Wisle",
  "account.wisleWaiting": "\u7B49\u5F85\u6D4F\u89C8\u5668\u6388\u6743\u2026",
  "account.wisleOpenAuth": "\u6253\u5F00\u6388\u6743\u9875",
  "account.wisleAccountCenter": "\u8D26\u53F7\u4E2D\u5FC3 \u2197",
  "account.wislePasswordSignIn": "\u8D26\u53F7\u5BC6\u7801\u767B\u5F55",
  "account.serverSwitchLink": "\u4F7F\u7528\u81EA\u5EFA\u670D\u52A1\u5668",
  "account.serverCurrentCustom": "\u81EA\u5EFA\u670D\u52A1\u5668\uFF1A{host} \xB7 \u5207\u6362",
  "account.serverModalTitle": "\u8FDE\u63A5\u81EA\u5EFA\u670D\u52A1\u5668",
  "account.serverModalDesc": "\u767B\u5F55\u6210\u529F\u540E\u5C06\u5207\u6362\u5F53\u524D\u8D26\u53F7\u4E0E\u5DE5\u4F5C\u533A\u3002",
  "account.serverUseOfficial": "\u5207\u56DE\u5B98\u65B9\u4E91",
  "account.serverFallbackTitle": "\u81EA\u5EFA\u670D\u52A1\u5668\u767B\u5F55\u65B9\u5F0F",
  "account.wisleBadgeOnline": "\u5DF2\u767B\u5F55",
  "account.wisleBadgeOffline": "\u672A\u767B\u5F55",
  "account.desktopRequired": "\u5F53\u524D\u8FD0\u884C\u5728\u7EAF\u672C\u5730\u6D4F\u89C8\u5668\u6A21\u5F0F\u4E0B\uFF0C\u8D26\u53F7\u51ED\u636E\u7531\u684C\u9762\u7AEF\u5B89\u5168\u6258\u7BA1\u3002",
  "account.serverMode": "\u8FDE\u63A5\u65B9\u5F0F",
  "account.serverOrigin": "\u670D\u52A1\u5668\u5730\u5740",
  "account.serverOriginPlaceholder": "\u4F8B\u5982\uFF1Ahttps://your-server.com \u6216 http://IP:8790",
  "account.linkedNode": "\u5DF2\u5173\u8054\u81EA\u5EFA\u670D\u52A1\u5668",
  "account.connectServer": "\u8FDE\u63A5",
  "account.serverReachable": "\u670D\u52A1\u5668\u5DF2\u8FDE\u901A\uFF1A{name}",
  "account.authTabLabel": "\u8BA4\u8BC1\u65B9\u5F0F",
  "account.oauthSignIn": "\u6D4F\u89C8\u5668\u6388\u6743\u767B\u5F55",
  "account.oauthWaiting": "\u7B49\u5F85\u6D4F\u89C8\u5668\u6388\u6743\u2026",
  "account.oauthCancel": "\u53D6\u6D88",
  "account.externalTitle": "\u7B2C\u4E09\u65B9\u767B\u5F55",
  "account.externalSignIn": "\u4F7F\u7528 {provider} \u767B\u5F55",
  "account.passwordTabSignIn": "\u767B\u5F55",
  "account.passwordTabRegister": "\u6CE8\u518C\u8D26\u53F7",
  "account.email": "\u90AE\u7BB1",
  "account.emailPlaceholder": "name@example.com",
  "account.password": "\u5BC6\u7801",
  "account.passwordPlaceholder": "\u8F93\u5165\u5BC6\u7801",
  "account.displayName": "\u6635\u79F0\uFF08\u53EF\u9009\uFF09",
  "account.displayNamePlaceholder": "\u5728\u5DE5\u4F5C\u533A\u4E0E\u8BBE\u5907\u4E2D\u663E\u793A\u7684\u540D\u79F0",
  "account.submitSignIn": "\u767B\u5F55 Wisle \u8D26\u53F7",
  "account.submitRegister": "\u521B\u5EFA\u8D26\u53F7\u5E76\u767B\u5F55",
  "account.signOut": "\u9000\u51FA\u767B\u5F55",
  "account.identityTitle": "Wisle \u8D26\u53F7",
  "account.tunnelConnected": "\u8BBE\u5907\u5DF2\u8FDE\u63A5",
  "account.tunnelDisconnected": "\u8BBE\u5907\u672A\u8FDE\u63A5",
  "account.tunnelReconnecting": "\u6B63\u5728\u91CD\u8FDE\u2026",
  "account.tunnelReconnect": "\u91CD\u65B0\u8FDE\u63A5",
  "account.activeTasks": "\u8FDB\u884C\u4E2D\u7684\u534F\u4F5C\u4EFB\u52A1\uFF1A{count}",
  "account.advancedTitle": "\u9AD8\u7EA7\u4E0E\u5B89\u5168\u8BBE\u7F6E",
  "account.billingTitle": "\u7528\u91CF\u4E0E\u914D\u989D",
  "account.billingRefresh": "\u5237\u65B0",
  "account.billingBalance": "\u8D26\u53F7\u4F59\u989D",
  "account.billingUsage": "\u672C\u5468\u671F\u7528\u91CF / \u4E0A\u9650",
  "account.billingQuotaUnlimited": "\u4E0D\u9650\u989D",
  "account.billingLedgerTitle": "\u6700\u8FD1\u8D26\u5355\u660E\u7EC6",
  "account.billingLedgerEmpty": "\u6682\u65E0\u8D26\u5355\u660E\u7EC6",
  "account.billingUnavailable": "\u5F53\u524D\u670D\u52A1\u5668\u5DF2\u53D6\u6D88\u6536\u8D39\uFF0C\u5168\u90E8\u672C\u5730\u4E0E\u4E92\u8054\u529F\u80FD\u514D\u8D39\u5F00\u653E",
  "account.cloudSandboxPausedTitle": "\u5B98\u65B9\u4E91\u7AEF\u6C99\u7BB1\u6682\u5DF2\u5173\u95ED",
  "account.cloudSandboxPausedDesc": "\u8FDC\u7A0B\u4E92\u8054\uFF08\u542B\u8DE8\u8D26\u53F7\uFF09\u548C\u51ED\u636E\u540C\u6B65\u4ECD\u514D\u8D39\uFF1B\u5982\u9700\u4E91\u7AEF\u6C99\u7BB1\uFF0C\u53EF\u8FDE\u63A5\u81EA\u5EFA\u670D\u52A1\u5668\u3002",
  "account.cloudSandboxPausedAction": "\u8FDE\u63A5\u81EA\u5EFA\u670D\u52A1\u5668",
  "account.billingKind.usage": "\u7528\u91CF\u6263\u8D39",
  "account.billingKind.topup": "\u5145\u503C",
  "account.billingKind.credit": "\u989D\u5EA6\u5165\u8D26",
  "account.billingKind.refund": "\u9000\u6B3E",
  "account.billingKind.adjustment": "\u8D26\u5355\u8C03\u6574",
  "account.billingKind.subscription": "\u8BA2\u9605",
  "account.walletStatusActive": "\u94B1\u5305\u6B63\u5E38",
  "account.walletStatusFrozen": "\u94B1\u5305\u5DF2\u51BB\u7ED3",
  "account.walletStatusExhausted": "\u94B1\u5305\u4F59\u989D\u5DF2\u8017\u5C3D",
  "account.walletStatusSuspended": "\u94B1\u5305\u5DF2\u505C\u7528",
  "account.subPlanLabel": "\u5F53\u524D\u65B9\u6848",
  "account.subStatusActive": "\u751F\u6548\u4E2D",
  "account.subStatusExpired": "\u5DF2\u8FC7\u671F",
  "account.subExpiresAt": "\u5230\u671F\u65F6\u95F4\uFF1A{date}",
  "account.subResetsAt": "\u4E0B\u671F\u91CD\u7F6E\uFF1A{date}",
  "account.subComputeMinutes": "\u5269\u4F59\u65F6\u957F / \u603B\u65F6\u957F",
  "account.subComputeValue": "{remaining} / {included} \u5206\u949F",
  "account.subHoursEquivalent": "\u6298\u5408\uFF1A1C/2G \u7EA6 {h1} \u5C0F\u65F6 \xB7 2C/4G \u7EA6 {h2} \u5C0F\u65F6",
  "account.subHoursSingle": "\u6298\u5408 {spec} \u7EA6 {h} \u5C0F\u65F6\uFF0830 \u5929\u81EA\u52A8\u91CD\u7F6E\uFF09",
  "account.subConcurrency": "\u5E76\u53D1\u4E91\u7AEF\u6C99\u7BB1",
  "account.subFreeNotice": "\u5F53\u524D\u65B9\u6848\u4E0D\u542B\u4E91\u7AEF\u6C99\u7BB1\uFF0C\u672C\u5730\u4EFB\u52A1\u514D\u8D39\u3002",
  "account.subBetaFreeNotice": "\u6D4B\u8BD5\u9636\u6BB5\u53EF\u514D\u8D39\u4F53\u9A8C $5/\u6708\u65B9\u6848\uFF1A\u5305\u542B 2C/2G \u4E91\u7AEF\u6C99\u7BB1\uFF0C\u6BCF 30 \u5929 600 \u5206\u949F\uFF0C\u6682\u4E0D\u6536\u8D39\u3002",
  "account.subRedeemLabel": "\u8BA2\u9605\u5151\u6362\u7801",
  "account.subRedeemPlaceholder": "\u8F93\u5165\u5151\u6362\u7801\uFF08\u5982 WISLE-PRO-XXXX\uFF09",
  "account.subRedeemButton": "\u6FC0\u6D3B\u5151\u6362\u7801",
  "account.subRedeemSuccess": "\u5151\u6362\u7801\u5DF2\u6FC0\u6D3B\uFF0C\u8BA2\u9605\u65B9\u6848\u5DF2\u5237\u65B0\u3002",
  "account.subRedeemSuccessPlan": "\u5151\u6362\u6210\u529F\uFF1A\u5DF2\u542F\u7528 {plan} \u65B9\u6848\u3002",
  "account.subRedeemError": "\u65E0\u6CD5\u6FC0\u6D3B\u5151\u6362\u7801\uFF0C\u8BF7\u68C0\u67E5\u540E\u91CD\u8BD5\u3002",
  "account.subRedeemPersonalHint": "\u5F53\u524D\u5DE5\u4F5C\u533A\u5F52\u56E2\u961F\u6216\u4ED6\u4EBA\u6240\u6709\uFF0C\u5151\u6362\u7801\u4F1A\u6FC0\u6D3B\u5230\u4F60\u7684\u4E2A\u4EBA\u8D26\u53F7\u3002",
  "account.subMachineTitle": "\u4E91\u7AEF\u6C99\u7BB1\u89C4\u683C\uFF08{space}\uFF09",
  "account.subMachineDefaultSpace": "\u5F53\u524D\u5DE5\u4F5C\u533A",
  "account.subMachineS1c2g": "1C/2G \xB7 1x",
  "account.subMachineS2c2g": "2C/2G \xB7 1x",
  "account.subMachineM2c4g": "2C/4G \xB7 2x",
  "account.subMachineDisabledFree": "\u5F53\u524D\u65B9\u6848\u4E0D\u542B\u4E91\u7AEF\u6C99\u7BB1\uFF0C\u672C\u5730\u4E0E\u81EA\u5EFA\u670D\u52A1\u5668\u514D\u8D39\u3002",
  "account.subMachineDisabledRole": "\u4EC5\u5DE5\u4F5C\u533A\u6240\u6709\u8005\u6216\u7BA1\u7406\u5458\u53EF\u4FEE\u6539\u4E91\u7AEF\u6C99\u7BB1\u89C4\u683C\u3002",
  "account.subMachineDisabledNoSpace": "\u8BF7\u5148\u9009\u62E9\u53EF\u7528\u7684\u5DE5\u4F5C\u533A\u3002",
  "account.subMachineSaved": "\u4E91\u7AEF\u6C99\u7BB1\u89C4\u683C\u5DF2\u5207\u6362\u4E3A {size}",
  "account.subMachineError": "\u65E0\u6CD5\u66F4\u65B0\u4E91\u7AEF\u6C99\u7BB1\u89C4\u683C\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\u3002",
  "account.spacesTitle": "\u5DE5\u4F5C\u533A",
  "account.spacesEmpty": "\u6682\u65E0\u53EF\u7528\u5DE5\u4F5C\u533A",
  "account.devicesTitle": "\u914D\u5BF9\u8BBE\u5907",
  "account.devicesRefresh": "\u5237\u65B0",
  "account.devicesEmpty": "\u6682\u65E0\u914D\u5BF9\u8BBE\u5907",
  "account.revokeDevice": "\u79FB\u9664",
  "account.foreignTitle": "\u5F53\u524D\u8BBE\u5907\u5DF2\u5173\u8054\u5176\u4ED6\u8D26\u53F7",
  "account.foreignDesc": "\u6B64\u8BBE\u5907\u5DF2\u5173\u8054\u5176\u4ED6 Wisle \u8D26\u53F7\uFF0C\u53EF\u5207\u6362\u5230\u5F53\u524D\u8D26\u53F7\u3002",
  "account.foreignReplace": "\u5207\u6362\u5230\u5F53\u524D\u8D26\u53F7",
  "account.foreignCancel": "\u53D6\u6D88",
  "account.brokenTitle": "\u672C\u673A\u8FDE\u63A5\u51ED\u636E\u5F02\u5E38",
  "account.brokenDesc": "\u4E91\u7AEF\u51ED\u636E\u5DF2\u5931\u6548\uFF0C\u8BF7\u91CD\u65B0\u914D\u5BF9\u3002",
  "account.brokenAction": "\u91CD\u65B0\u914D\u5BF9",
  "account.tombstoneTitle": "\u672C\u673A\u8BBE\u5907\u5173\u8054\u5DF2\u5931\u6548",
  "account.tombstoneDesc": "\u672C\u673A\u8BBE\u5907\u51ED\u636E\u5DF2\u88AB\u540A\u9500\uFF0C\u8BF7\u91CD\u65B0\u914D\u5BF9\u3002",
  "account.tombstoneAction": "\u91CD\u65B0\u914D\u5BF9",
  "account.orphanedTitle": "\u4E91\u7AEF\u672A\u627E\u5230\u672C\u673A\u8BBE\u5907\u8BB0\u5F55",
  "account.orphanedDesc": "\u5F53\u524D\u5DE5\u4F5C\u533A\u672A\u627E\u5230\u672C\u673A\u6CE8\u518C\u8BB0\u5F55\uFF0C\u8BF7\u91CD\u65B0\u6CE8\u518C\u3002",
  "account.orphanedAction": "\u91CD\u65B0\u6CE8\u518C\u672C\u673A",
  "account.stoppedTitle": "\u672C\u673A\u8BBE\u5907\u8FDE\u63A5\u5DF2\u6682\u505C",
  "account.stoppedDesc": "\u670D\u52A1\u5668\u5DF2\u6682\u505C\u6B64\u8BBE\u5907\u7684\u8FDE\u63A5\uFF0C\u8BF7\u66F4\u65B0\u5E94\u7528\u6216\u7A0D\u540E\u91CD\u8BD5\u3002",
  "account.stoppedUpdateDesc": "\u5F53\u524D\u7248\u672C\u8FC7\u4F4E\uFF0C\u8BF7\u66F4\u65B0\u81F3 {version} \u6216\u66F4\u9AD8\u7248\u672C\u3002",
  "account.keychainRetryAction": "\u91CD\u65B0\u68C0\u6D4B",
  "account.deviceReason.unauthorized": "\u670D\u52A1\u5668\u62D2\u7EDD\u4E86\u672C\u673A\u8BBE\u5907\u51ED\u636E\uFF0C\u8BF7\u91CD\u65B0\u914D\u5BF9\u3002",
  "account.deviceReason.decrypt-failed": "\u65E0\u6CD5\u901A\u8FC7\u7CFB\u7EDF\u5BC6\u94A5\u94FE\u8BFB\u53D6\u8BBE\u5907\u51ED\u636E\uFF0C\u8BF7\u91CD\u65B0\u914D\u5BF9\u3002",
  "account.deviceReason.keychain-unavailable": "\u7CFB\u7EDF\u5BC6\u94A5\u94FE\u4E0D\u53EF\u7528\uFF0C\u8BF7\u68C0\u67E5\u7CFB\u7EDF\u51ED\u636E\u670D\u52A1\u540E\u91CD\u8BD5\u3002",
  "account.deviceReason.corrupt-envelope": "\u672C\u673A\u8BBE\u5907\u51ED\u636E\u683C\u5F0F\u5F02\u5E38\uFF0C\u8BF7\u91CD\u65B0\u914D\u5BF9\u3002",
  "account.deviceReason.corrupt-payload": "\u672C\u673A\u8BBE\u5907\u51ED\u636E\u5185\u5BB9\u635F\u574F\uFF0C\u8BF7\u91CD\u65B0\u914D\u5BF9\u3002",
  "account.deviceReason.corrupt-store": "\u672C\u673A\u8BBE\u5907\u51ED\u636E\u6587\u4EF6\u5DF2\u635F\u574F\uFF0C\u8BF7\u91CD\u65B0\u914D\u5BF9\uFF08\u4F1A\u81EA\u52A8\u5907\u4EFD\u65E7\u6587\u4EF6\uFF09\u3002",
  "account.deviceReason.binding-mismatch": "\u672C\u673A\u8BBE\u5907\u51ED\u636E\u4E0E\u5F53\u524D\u670D\u52A1\u5668\u6216\u5DE5\u4F5C\u533A\u7684\u5173\u8054\u4E0D\u4E00\u81F4\uFF0C\u8BF7\u91CD\u65B0\u914D\u5BF9\u3002",
  "account.deviceReason.slot-isolation-mismatch": "\u672C\u673A\u8BBE\u5907\u51ED\u636E\u4E0E\u5F53\u524D\u8FD0\u884C\u73AF\u5883\u4E0D\u5339\u914D\uFF0C\u8BF7\u91CD\u65B0\u914D\u5BF9\u3002",
  "account.deviceReason.missing-token": "\u672C\u673A\u7F3A\u5C11\u8BBE\u5907\u51ED\u636E\uFF0C\u8BF7\u91CD\u65B0\u914D\u5BF9\u4EE5\u6062\u590D\u8FDE\u63A5\u3002",
  "account.deviceReason.integrity-error": "\u672C\u673A\u8BBE\u5907\u51ED\u636E\u9A8C\u8BC1\u672A\u901A\u8FC7\uFF0C\u8BF7\u91CD\u65B0\u914D\u5BF9\u3002",
  "account.deviceReason.device-not-found": "\u4E91\u7AEF\u5DE5\u4F5C\u533A\u4E2D\u672A\u627E\u5230\u672C\u673A\u8BBE\u5907\u8BB0\u5F55\uFF0C\u8BF7\u91CD\u65B0\u6CE8\u518C\u672C\u673A\u3002",
  "account.deviceReason.revoked": "\u672C\u673A\u8BBE\u5907\u5173\u8054\u5DF2\u88AB\u64A4\u9500\uFF0C\u8BF7\u91CD\u65B0\u914D\u5BF9\u3002",
  "account.deviceReason.second-factor": "\u56E0\u4E8C\u6B21\u9A8C\u8BC1\u5B89\u5168\u7B56\u7565\uFF0C\u539F\u6709\u8BBE\u5907\u5173\u8054\u5DF2\u5931\u6548\uFF0C\u8BF7\u91CD\u65B0\u914D\u5BF9\u3002",
  "account.deviceReason.update-required": "\u5F53\u524D\u5E94\u7528\u7248\u672C\u8FC7\u4F4E\uFF0C\u8BF7\u66F4\u65B0\u5E94\u7528\u540E\u518D\u8FDE\u63A5\u8BBE\u5907\u3002",
  "account.deviceState.unpaired": "\u672A\u914D\u5BF9",
  "account.deviceState.active": "\u5DF2\u8FDE\u63A5",
  "account.deviceState.signed-out": "\u5DF2\u9000\u51FA",
  "account.deviceState.foreign": "\u5F52\u5C5E\u5176\u4ED6\u8D26\u53F7",
  "account.deviceState.tombstone": "\u5DF2\u79FB\u9664",
  "account.deviceState.orphaned": "\u8BBE\u5907\u672A\u6CE8\u518C",
  "account.deviceState.broken": "\u9700\u8981\u91CD\u8FDE",
  "account.deviceState.stopped": "\u5DF2\u6682\u505C",
  "account.trustTitle": "\u672C\u673A\u6267\u884C\u5B89\u5168\u9A8C\u8BC1",
  "account.trustDesc": "\u4E91\u7AEF\u4EFB\u52A1\u5728\u672C\u673A\u6267\u884C\u65F6\u7684\u5B89\u5168\u6821\u9A8C\u7EA7\u522B",
  "account.trust.enforce": "\u4E25\u683C\u4FDD\u62A4",
  "account.trust.observe": "\u4EC5\u8BB0\u5F55",
  "account.trust.off": "\u5173\u95ED\u9A8C\u8BC1",
  "account.sealIntact": "\u9A8C\u8BC1\u6B63\u5E38",
  "account.sealTampered": "\u7B56\u7565\u5F02\u5E38 \xB7 \u5DF2\u9501\u5B9A",
  "account.lockedEnforce": "\u5B89\u5168\u9A8C\u8BC1\u5DF2\u9501\u5B9A\u4E3A\u4E25\u683C\u4FDD\u62A4\uFF0C\u6682\u4E0D\u53EF\u964D\u7EA7\u6216\u65B0\u589E\u6388\u6743\u3002",
  "account.trustReason.seal-tamper": "\u672C\u673A\u5B89\u5168\u7B56\u7565\u9A8C\u8BC1\u672A\u901A\u8FC7\uFF0C\u5DF2\u9501\u5B9A\u4E25\u683C\u4FDD\u62A4\u3002",
  "account.trustReason.keychain-unavailable": "\u7CFB\u7EDF\u5BC6\u94A5\u94FE\u5F53\u524D\u4E0D\u53EF\u7528\uFF0C\u5DF2\u9501\u5B9A\u4E25\u683C\u4FDD\u62A4\u3002",
  "account.trustReason.macos-rebrand-key-mismatch": "\u5E94\u7528\u7B7E\u540D\u5DF2\u53D8\u66F4\uFF0C\u8BF7\u91CD\u65B0\u6388\u6743\u8BBF\u95EE\u7CFB\u7EDF\u5BC6\u94A5\u94FE\u3002",
  "account.trustReason.trust-tampered": "\u68C0\u6D4B\u5230\u672C\u5730\u5B89\u5168\u7B56\u7565\u6587\u4EF6\u88AB\u4FEE\u6539\uFF0C\u5DF2\u9501\u5B9A\u4E25\u683C\u4FDD\u62A4\u3002",
  "account.grantsTitle": "\u514D\u786E\u8BA4\u6587\u4EF6\u5939\u6388\u6743",
  "account.grantsEmpty": "\u6682\u65E0\u514D\u786E\u8BA4\u6388\u6743\u89C4\u5219",
  "account.grantScope": "\u6743\u9650\u7EA7\u522B",
  "account.grantScopeReadOnly": "\u4EC5\u8BFB\u53D6",
  "account.grantScopeRun": "\u8BFB\u5199\u4E0E\u8FD0\u884C",
  "account.grantPathPlaceholder": "\u5DE5\u4F5C\u533A\u7EDD\u5BF9\u8DEF\u5F84\uFF08\u4F8B\u5982\uFF1A/path/to/repo\uFF09",
  "account.grantRepoPlaceholder": "\u4ED3\u5E93\u6807\u8BC6\uFF08\u53EF\u9009\uFF09",
  "account.grantLabelPlaceholder": "\u5907\u6CE8\uFF08\u53EF\u9009\uFF09",
  "account.grantTtlPlaceholder": "\u5929\u6570\uFF081\u201330\uFF09",
  "account.grantAdd": "\u6DFB\u52A0\u6388\u6743",
  "account.grantRevoke": "\u64A4\u9500",
  "account.linkedTitle": "\u5173\u8054\u7684\u81EA\u5EFA\u670D\u52A1\u5668",
  "account.linkedSwitchOfficial": "\u5207\u56DE\u5B98\u65B9\u4E91",
  "account.linkedCachedHint": "\u7F13\u5B58\u5217\u8868\uFF0C\u5207\u56DE\u5B98\u65B9\u4E91\u53EF\u7BA1\u7406",
  "account.linkedEmpty": "\u6682\u65E0\u5173\u8054\u7684\u81EA\u5EFA\u670D\u52A1\u5668",
  "account.linkedPolicyAny": "\u4EFB\u610F Wisle \u8D26\u53F7",
  "account.linkedPolicyOwner": "\u4EC5\u672C\u4EBA",
  "account.linkedCurrentBadge": "\u5F53\u524D\u670D\u52A1\u5668",
  "account.linkedConnect": "\u8FDE\u63A5\u670D\u52A1\u5668",
  "account.linkedConnected": "\u5F53\u524D\u8FDE\u63A5",
  "account.linkedTogglePolicy": "\u5207\u6362\u7B56\u7565",
  "account.linkedRotate": "\u66F4\u6362\u5BC6\u94A5",
  "account.linkedDelete": "\u79FB\u9664",
  "account.linkedAddTitle": "\u6DFB\u52A0\u81EA\u5EFA\u670D\u52A1\u5668",
  "account.linkedNamePlaceholder": "\u670D\u52A1\u5668\u540D\u79F0\uFF08\u4F8B\u5982\uFF1A\u65B0\u52A0\u5761\u670D\u52A1\u5668\uFF09",
  "account.linkedOriginPlaceholder": "\u670D\u52A1\u5668\u5730\u5740\uFF08\u5982 https://node.example.com\uFF09",
  "account.linkedAllowAnyLabel": "\u5141\u8BB8\u4EFB\u610F Wisle \u8D26\u53F7\u767B\u5F55",
  "account.linkedAddButton": "\u6DFB\u52A0\u670D\u52A1\u5668",
  "account.linkedCreateSuccess": "\u81EA\u5EFA\u670D\u52A1\u5668\u5DF2\u6DFB\u52A0\u3002\u4E0B\u65B9\u914D\u7F6E\u4EC5\u663E\u793A\u4E00\u6B21\uFF0C\u8BF7\u5173\u95ED\u524D\u590D\u5236\u3002",
  "account.linkedActionFailed": "\u81EA\u5EFA\u670D\u52A1\u5668\u64CD\u4F5C\u5931\u8D25\uFF0C\u8BF7\u91CD\u8BD5\u3002",
  "account.linkedSecretTitle": "\u4E00\u6B21\u6027\u670D\u52A1\u5668\u914D\u7F6E\uFF08{name}\uFF09",
  "account.linkedSecretHint": "\u5BC6\u94A5\u4EC5\u663E\u793A\u4E00\u6B21\u4E14\u4E0D\u4FDD\u5B58\uFF0C\u8BF7\u590D\u5236\u5230\u670D\u52A1\u5668 .env \u540E\u5173\u95ED\u3002",
  "account.linkedCopySnippet": "\u590D\u5236\u914D\u7F6E",
  "account.linkedCopied": "\u5DF2\u590D\u5236",
  "account.linkedDismissSecret": "\u5173\u95ED\u5E76\u6E05\u9664",
  "deepseek.title": "DeepSeek \u8D26\u53F7",
  "deepseek.signedIn": "\u5DF2\u767B\u5F55",
  "deepseek.signedOut": "\u672A\u767B\u5F55",
  "deepseek.summarySignedOut": "DeepSeek \u8D26\u53F7",
  "deepseek.summarySignedOutDetail": "\u767B\u5F55 DeepSeek \u8D26\u53F7\u540E\uFF0C\u53EF\u76F4\u63A5\u4F7F\u7528 DeepSeek \u5B98\u65B9\u6A21\u578B\u4E0E\u8054\u7F51\u641C\u7D22\uFF0C\u5E76\u5728\u8BBE\u7F6E\u4E2D\u67E5\u770B\u5145\u503C\u4F59\u989D\u3001\u8D60\u91D1\u4F59\u989D\u3001\u5386\u53F2\u7528\u91CF\u4E0E\u524D\u5F80\u5145\u503C\u3002",
  "deepseek.signIn": "\u767B\u5F55 DeepSeek",
  "deepseek.signOut": "\u9000\u51FA\u767B\u5F55",
  "deepseek.waiting": "\u7B49\u5F85\u6D4F\u89C8\u5668\u6388\u6743\u2026",
  "deepseek.openAuth": "\u6253\u5F00\u6388\u6743\u9875",
  "deepseek.cancel": "\u53D6\u6D88",
  "deepseek.balance": "\u5145\u503C\u4F59\u989D",
  "deepseek.bonusBalance": "\u8D60\u91D1\u4F59\u989D",
  "deepseek.usage": "\u67E5\u8BE2\u7528\u91CF",
  "deepseek.topUp": "\u53BB\u5145\u503C",
  "deepseek.loading": "\u52A0\u8F7D\u8D26\u53F7\u4FE1\u606F\u2026",
  "deepseek.unavailable": "\u524D\u5F80\u5F00\u653E\u5E73\u53F0",
  "modelSync.title": "\u4E91\u7AEF\u540C\u6B65\u4E0E\u8DEF\u7531",
  "modelSync.shortTitle": "\u6A21\u578B\u51ED\u636E\u540C\u6B65",
  "modelSync.syncedStatus": "\u5DF2\u540C\u6B65",
  "modelSync.syncingStatus": "\u540C\u6B65\u4E2D\u2026",
  "modelSync.routingGroupTitle": "\u4E91\u7AEF\u6A21\u578B\u8DEF\u7531",
  "modelSync.routingDesc": "\u8DEF\u7531\u7B56\u7565",
  "modelSync.routingDescDetail": "\u4E91\u7AEF\u8C03\u7528\u6A21\u578B\u65F6\uFF0C\u5148\u5339\u914D\u4F60\u7684\u300C\u4E2A\u4EBA\u8FDE\u63A5\u300D\uFF0C\u518D\u5339\u914D\u5F53\u524D\u300C\u5DE5\u4F5C\u533A\u5171\u4EAB\u300D\u8FDE\u63A5\u3002\u4E24\u8005\u5747\u672A\u547D\u4E2D\u65F6\uFF0C\u6309\u6240\u9009\u7B56\u7565\u5904\u7406\uFF1A\n\u2022 \u4F7F\u7528\u670D\u52A1\u5668\u9ED8\u8BA4\u8BBE\u7F6E\uFF1A\u5141\u8BB8\u56DE\u9000\u4F7F\u7528\u670D\u52A1\u5668\u63D0\u4F9B\u7684\u9ED8\u8BA4\u6A21\u578B\u8FDE\u63A5\u3002\n\u2022 \u4EC5\u4E2A\u4EBA\u4E0E\u5DE5\u4F5C\u533A\u8FDE\u63A5\uFF1A\u4E0D\u56DE\u9000\u5230\u670D\u52A1\u5668\u9ED8\u8BA4\u8FDE\u63A5\u3002\u82E5\u5F53\u524D\u5DE5\u4F5C\u533A\u7BA1\u7406\u5458\u5DF2\u7981\u7528\u670D\u52A1\u5668\u9ED8\u8BA4\u8BBE\u7F6E\uFF0C\u6B64\u9879\u4F1A\u81EA\u52A8\u9501\u5B9A\u3002",
  "modelSync.toggleLabel": "\u540C\u6B65\u5230\u4E91\u7AEF",
  "modelSync.toggleDesc": "\u6A21\u578B\u51ED\u636E\u540C\u6B65",
  "modelSync.toggleDescDetail": "\u5F00\u542F\u540E\uFF0C\u4EC5\u52A0\u5BC6\u4E0A\u4F20\u4F60\u624B\u52A8\u8F93\u5165\u7684\u6A21\u578B\u51ED\u636E\uFF08API \u5BC6\u94A5\u6216 OAuth \u4EE4\u724C\uFF09\uFF0C\u4E0D\u4F1A\u81EA\u52A8\u626B\u63CF\u672C\u673A\u73AF\u5883\u53D8\u91CF\u6216\u914D\u7F6E\u6587\u4EF6\u3002\n\u2022 \u540C\u6B65\u8303\u56F4\uFF1A\u53EF\u9009\u62E9\u300C\u4E2A\u4EBA\u8FDE\u63A5\u300D\u6216\u300C\u5DE5\u4F5C\u533A\u5171\u4EAB\u300D\u3002\n\u2022 \u5173\u95ED\u5F71\u54CD\uFF1A\u5173\u95ED\u65F6\u4EC5\u6E05\u9664\u4E91\u7AEF\u52A0\u5BC6\u526F\u672C\uFF0C\u4E0D\u4F1A\u64A4\u9500\u6216\u5F71\u54CD\u672C\u673A\u53CA\u63D0\u4F9B\u5546\u539F\u6709\u5BC6\u94A5\u3002",
  "modelSync.offNotice": "\u5DF2\u6E05\u9664\u4E91\u7AEF\u52A0\u5BC6\u526F\u672C\uFF0C\u672A\u5F71\u54CD\u672C\u673A\u53CA\u63D0\u4F9B\u5546\u539F\u6709\u5BC6\u94A5\u3002",
  "modelSync.onNotice": "\u5DF2\u52A0\u5BC6\u540C\u6B65\u81F3 Wisle \u4E91\u7AEF\u3002",
  "modelSync.syncFailed": "\u65E0\u6CD5\u5C06\u51ED\u636E\u540C\u6B65\u5230\u4E91\u7AEF\uFF0C\u8BF7\u91CD\u8BD5\u3002",
  "modelSync.unsyncFailed": "\u65E0\u6CD5\u79FB\u9664\u4E91\u7AEF\u540C\u6B65\u51ED\u636E\uFF0C\u8BF7\u91CD\u8BD5\u3002",
  "modelSync.secretPlaceholder": "API \u5BC6\u94A5\uFF08\u52A0\u5BC6\u540C\u6B65\uFF09",
  "modelSync.secretLabel": "API \u5BC6\u94A5",
  "modelSync.baseUrlPlaceholder": "\u81EA\u5B9A\u4E49\u7AEF\u70B9\uFF08\u53EF\u9009\uFF09",
  "modelSync.baseUrlLabel": "\u63A5\u53E3\u57FA\u7840\u5730\u5740",
  "modelSync.confirmUpload": "\u52A0\u5BC6\u540C\u6B65",
  "modelSync.cancelUpload": "\u53D6\u6D88",
  "modelSync.scopeLabel": "\u540C\u6B65\u8303\u56F4",
  "modelSync.scopePersonal": "\u4E2A\u4EBA\u8FDE\u63A5",
  "modelSync.scopeSpace": "\u5DE5\u4F5C\u533A\u5171\u4EAB",
  "modelSync.noActiveSpace": "\u8BF7\u5148\u9009\u62E9\u5DE5\u4F5C\u533A\uFF0C\u518D\u540C\u6B65\u5230\u300C\u5DE5\u4F5C\u533A\u5171\u4EAB\u300D\u3002",
  "modelSync.routingLabel": "\u8DEF\u7531\u7B56\u7565",
  "modelSync.policyPersonalFirst": "\u4F7F\u7528\u670D\u52A1\u5668\u9ED8\u8BA4\u8BBE\u7F6E",
  "account.subNoLimit": "\u5F53\u524D\u670D\u52A1\u5668\u4E0D\u9650\u6C99\u7BB1\u65F6\u957F\u4E0E\u5E76\u53D1\u3002",
  "machine.nodeNoSandbox": "\u670D\u52A1\u5668\u4E0D\u63D0\u4F9B\u6C99\u7BB1",
  "modelSync.policyPersonalNoFallback": "\u4EC5\u4E2A\u4EBA\u4E0E\u5DE5\u4F5C\u533A\u8FDE\u63A5",
  "badge.local": "\u672C\u5730",
  "badge.cloudSandbox": "\u4E91\u7AEF",
  "badge.cloudSandboxTitle": "\u4E91\u7AEF\u6C99\u7BB1",
  "badge.cloudLocal": "\u4E91\u7AEF \xB7 \u672C\u673A",
  "badge.cloudLocalTitle": "\u4E91\u7AEF \xB7 \u672C\u673A",
  "badge.unconfirmed": "\u4E91\u7AEF \xB7 \u5F85\u786E\u8BA4",
  "contextMenu.cloudGroup": "\u4E91\u7AEF\u534F\u540C",
  "modelSync.credentialType": "\u51ED\u636E\u7C7B\u578B",
  "modelSync.apiKeyOption": "API \u5BC6\u94A5",
  "modelSync.oauthOption": "OAuth \u4EE4\u724C",
  "modelSync.accessToken": "\u8BBF\u95EE\u4EE4\u724C",
  "modelSync.refreshToken": "\u5237\u65B0\u4EE4\u724C",
  "modelSync.expiresAtMs": "\u8FC7\u671F\u65F6\u95F4\uFF08\u6BEB\u79D2\uFF0C\u53EF\u9009\uFF09",
  "target.label": "\u6267\u884C\u76EE\u6807",
  "target.local": "\u672C\u673A",
  "target.cloudSandbox": "\u4E91\u7AEF\u6C99\u7BB1",
  "target.cloudLocalWorktree": "\u4E91\u7AEF \xB7 \u672C\u673A",
  "sessionEnv.localSubtitle": "\u672C\u5730\u5DE5\u4F5C\u533A",
  "sessionEnv.sshSubtitle": "SSH \u8FDC\u7A0B",
  "sessionEnv.cloudSandboxSubtitle": "\u4E91\u7AEF\u6C99\u7BB1",
  "sessionEnv.cloudLocalSubtitle": "\u4E91\u7AEF \xB7 \u672C\u673A",
  "sessionEnv.moveToCloud": "\u4F20\u8F93\u5230\u4E91\u7AEF\u2026",
  "sessionEnv.moveToLocal": "\u4ECE\u4E91\u7AEF\u53D6\u56DE\u2026",
  "machine.heading": "\u8BBE\u5907",
  "machine.cloud": "\u4E91\u7AEF",
  "machine.signedOut": "\u672A\u767B\u5F55",
  "machine.thisPc": "\u672C\u673A",
  "machine.openFolder": "\u6253\u5F00\u6587\u4EF6\u5939\u2026",
  "machine.otherDevices": "\u5176\u4ED6\u8BBE\u5907",
  "machine.noOtherDevices": "\u6682\u65E0\u5176\u4ED6\u53EF\u7528\u8BBE\u5907",
  "machine.manageRemote": "\u7BA1\u7406\u8FDC\u7A0B\u5DE5\u4F5C\u533A\u2026",
  "machine.remoteOffline": "\u79BB\u7EBF",
  "machine.sshLabel": "SSH",
  "machine.sshSelectFailed": "\u65E0\u6CD5\u5207\u6362\u8FDC\u7A0B\u5DE5\u4F5C\u533A\uFF0C\u8BF7\u68C0\u67E5 SSH \u4E3B\u673A\u72B6\u6001\u540E\u91CD\u8BD5\u3002",
  "machine.switchFailed": "\u65E0\u6CD5\u5207\u6362\u6267\u884C\u76EE\u6807\uFF0C\u8BF7\u68C0\u67E5\u4E91\u7AEF\u8FDE\u63A5\u540E\u91CD\u8BD5\u3002",
  "machine.localCreateFailed": "\u65E0\u6CD5\u521B\u5EFA\u672C\u5730\u5DE5\u4F5C\u533A\uFF0C\u8BF7\u91CD\u8BD5\u3002",
  "account.spaceActive": "\u5F53\u524D",
  "account.spaceKind.personal": "\u4E2A\u4EBA\u7A7A\u95F4",
  "account.spaceKind.team": "\u56E2\u961F\u7A7A\u95F4",
  "account.spaceRole.owner": "\u6240\u6709\u8005",
  "account.spaceRole.admin": "\u7BA1\u7406\u5458",
  "account.spaceRole.member": "\u6210\u5458",
  "account.spaceRole.viewer": "\u53EA\u8BFB\u6210\u5458",
  "account.switchSpace": "\u5207\u6362",
  "account.switchSpaceNamed": "\u5207\u6362\u5230 {name}",
  "account.deviceState.offline": "\u5DF2\u79BB\u7EBF",
  "account.deviceState.busy": "\u5DE5\u4F5C\u4E2D",
  "account.billingLoading": "\u6B63\u5728\u52A0\u8F7D\u8D26\u5355\u2026",
  "account.billingUnknown": "\u6682\u65F6\u65E0\u6CD5\u52A0\u8F7D\u8D26\u5355\uFF0C\u8BF7\u7A0D\u540E\u5237\u65B0\u3002",
  "account.billingOwner": "{space} \xB7 \u8D26\u5355\u5F52\u5C5E\uFF1A{owner}\uFF08{currency}\uFF09\uFF1B\u7B97\u529B\u3001\u4EFB\u52A1\u9884\u7B97\u4E0E\u6A21\u578B\u7528\u91CF\u5206\u522B\u7EDF\u8BA1\u3002",
  "account.billingSelf": "\u6211\u7684\u8D26\u53F7",
  "account.billingUnknownOwner": "\u672A\u63D0\u4F9B",
  "account.grantDetails": "{device} \xB7 {scope} \xB7 \u81F3 {expiry}",
  "account.grantAnyDevice": "\u4E0D\u9650\u8BBE\u5907",
  "account.grantLocal": "\u4EC5\u672C\u673A\u8BB0\u5F55",
  "account.grantUnknownExpiry": "\u6709\u6548\u671F\u672A\u77E5",
  "modelSync.spaceBlocked": "\u8BE5\u5DE5\u4F5C\u533A\u5DF2\u7981\u7528\u670D\u52A1\u5668\u9ED8\u8BA4\u8BBE\u7F6E\u3002",
  "modelSync.savedOrder": "\u5DF2\u4FDD\u7559\u672C\u673A\u504F\u597D\u3002\u5F53\u524D\u670D\u52A1\u5668\u4E0D\u652F\u6301\u81EA\u5B9A\u4E49\u4E91\u7AEF\u987A\u5E8F\u3002",
  "modelSync.scopeHint": "\u540C\u6B65\u8303\u56F4\uFF1A{scope}",
  "badge.cloudDevice": "\u4E91\u7AEF \xB7 \u8BBE\u5907",
  "badge.cloudDeviceTitle": "\u4E91\u7AEF \xB7 \u914D\u5BF9\u8BBE\u5907",
  "sessionEnv.deviceSubtitle": "\u4E91\u7AEF \xB7 \u914D\u5BF9\u8BBE\u5907",
  "sessionEnv.unknownDevice": "\u5F85\u786E\u8BA4\u8BBE\u5907",
  "machine.localFiles": "\u672C\u5730\u8FD0\u884C",
  "machine.cloudFiles": "\u4E91\u7AEF\u6258\u7BA1",
  "machine.sshFiles": "SSH \u8FDC\u7A0B",
  "machine.pairedFiles": "\u914D\u5BF9\u8BBE\u5907",
  "machine.cloudLocalFiles": "\u672C\u673A\u6267\u884C",
  "machine.offline": "\u8BBE\u5907\u79BB\u7EBF",
  "machine.removed": "\u8BBE\u5907\u5DF2\u79FB\u9664",
  "machine.unavailable": "\u5DE5\u4F5C\u533A\u4E0D\u53EF\u7528",
  "machine.noQuota": "\u7B97\u529B\u989D\u5EA6\u4E0D\u8DB3",
  "machine.maxRunning": "\u5E76\u53D1\u5DF2\u6EE1",
  "machine.noSandbox": "\u4E0D\u652F\u6301\u6C99\u7BB1",
  "machine.readonly": "\u53EA\u8BFB\u5DE5\u4F5C\u533A",
  "machine.connectionLost": "\u5DF2\u65AD\u5F00\u4E91\u7AEF\u8FDE\u63A5",
  "machine.needsReview": "\u9700\u8981\u786E\u8BA4\u8FD0\u884C\u73AF\u5883",
  "notice.handoffLocalOk": "\u5DF2\u4ECE\u4E91\u7AEF\u6062\u590D\u4ED3\u5E93\u7248\u672C\u3002",
  "notice.handoffCloudOk": "\u5DF2\u5C06\u4ED3\u5E93\u7248\u672C\u4F20\u8F93\u5230\u4E91\u7AEF\u3002",
  "notice.bundleExportOk": "\u5DF2\u5C06\u4F1A\u8BDD\u526F\u672C\u4F20\u8F93\u5230\u4E91\u7AEF\u3002",
  "notice.bundleImportOk": "\u5DF2\u4ECE\u4E91\u7AEF\u53D6\u56DE\u4F1A\u8BDD\u526F\u672C\u3002",
  "error.spaceNotFound": "\u6240\u9009\u5DE5\u4F5C\u533A\u5DF2\u4E0D\u53EF\u7528\uFF0C\u8BF7\u5237\u65B0\u5DE5\u4F5C\u533A\u5217\u8868\u3002",
  "error.serverOriginRequired": "\u8BF7\u5148\u586B\u5199\u5408\u6CD5\u7684\u670D\u52A1\u5668\u5730\u5740\uFF08\u4F8B\u5982\uFF1Ahttp://IP:8790\uFF09\u3002",
  "error.oauthTimeout": "\u6D4F\u89C8\u5668\u6388\u6743\u8D85\u65F6\uFF0C\u8BF7\u91CD\u65B0\u53D1\u8D77\u767B\u5F55\u3002",
  "error.oauthUnavailable": "\u5F53\u524D\u670D\u52A1\u5668\u672A\u5F00\u542F\u6D4F\u89C8\u5668\u6388\u6743\uFF0C\u8BF7\u4F7F\u7528\u90AE\u7BB1\u4E0E\u5BC6\u7801\u767B\u5F55\u3002",
  "error.officialCloudUnavailable": "\u5F53\u524D\u672A\u914D\u7F6E\u5B98\u65B9\u4E91\u670D\u52A1\uFF0C\u8BF7\u4F7F\u7528\u81EA\u5EFA\u670D\u52A1\u5668\u3002",
  "error.serverUnreachable": "\u65E0\u6CD5\u8FDE\u63A5\u670D\u52A1\u5668\uFF0C\u8BF7\u68C0\u67E5\u5730\u5740\u6216\u7F51\u7EDC\u540E\u91CD\u8BD5\u3002",
  "error.invalidCredentials": "\u8D26\u53F7\u6216\u5BC6\u7801\u9519\u8BEF\uFF0C\u8BF7\u68C0\u67E5\u540E\u91CD\u8BD5\u3002",
  "error.sessionExpired": "\u767B\u5F55\u4F1A\u8BDD\u5DF2\u8FC7\u671F\uFF0C\u8BF7\u91CD\u65B0\u767B\u5F55\u3002",
  "error.userAlreadyExists": "\u8BE5\u90AE\u7BB1\u6216\u7528\u6237\u540D\u5DF2\u6CE8\u518C\uFF0C\u8BF7\u76F4\u63A5\u767B\u5F55\u3002",
  "error.invalidServerUrl": "\u670D\u52A1\u5668\u5730\u5740\u683C\u5F0F\u65E0\u6548\uFF0C\u8BF7\u4EE5 http:// \u6216 https:// \u5F00\u5934\u3002",
  "error.subscriptionRequired": "\u5F53\u524D\u8BA2\u9605\u65B9\u6848\u4E0D\u652F\u6301\u4E91\u7AEF\u6C99\u7BB1\uFF0C\u8BF7\u5148\u5151\u6362\u6216\u5347\u7EA7\u81F3 Pro / Max \u65B9\u6848\u3002",
  "error.planLimitExceeded": "\u5DF2\u8D85\u51FA\u5F53\u524D\u8BA2\u9605\u65B9\u6848\u9650\u989D\uFF0C\u8BF7\u8C03\u6574\u914D\u7F6E\u6216\u5347\u7EA7\u65B9\u6848\u3002",
  "error.keychainUnavailable": "\u7CFB\u7EDF\u5BC6\u94A5\u94FE\u4E0D\u53EF\u7528\uFF0C\u65E0\u6CD5\u4FDD\u5B58\u51ED\u636E\uFF0C\u8BF7\u68C0\u67E5\u51ED\u636E\u670D\u52A1\u540E\u91CD\u8BD5\u3002",
  "error.confirmationRequired": "\u8BE5\u8BBE\u5907\u64CD\u4F5C\u9700\u8981\u786E\u8BA4\u540E\u624D\u80FD\u6267\u884C\u3002",
  "error.deviceForeign": "\u5F53\u524D\u8BBE\u5907\u5DF2\u5173\u8054\u5176\u4ED6\u8D26\u53F7\uFF0C\u8BF7\u524D\u5F80\u8D26\u53F7\u8BBE\u7F6E\u5207\u6362\u3002",
  "error.operationUnavailable": "\u5F53\u524D\u4E91\u7AEF\u670D\u52A1\u4E0D\u53EF\u7528\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\u3002",
  "error.operationFailed": "\u64CD\u4F5C\u672A\u80FD\u5B8C\u6210\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\u3002",
  "error.deepseekUnavailable": "\u5F53\u524D\u73AF\u5883\u672A\u542F\u7528 DeepSeek \u8D26\u53F7\u670D\u52A1\u3002",
  "error.deepseekSignInFailed": "\u65E0\u6CD5\u53D1\u8D77 DeepSeek \u767B\u5F55\uFF0C\u8BF7\u91CD\u8BD5\u3002",
  "error.deepseekSignOutFailed": "\u65E0\u6CD5\u9000\u51FA DeepSeek \u8D26\u53F7\uFF0C\u8BF7\u91CD\u8BD5\u3002",
  ...transferZh,
  ...cloudShareZh,
  "common.close": "\u5173\u95ED",
  "common.retry": "\u91CD\u8BD5",
  "launcher.remoteConnection": "\u8FDC\u7A0B\u8FDE\u63A5"
});
var en = Object.freeze({
  "launcher.menu": "Account and settings menu",
  "launcher.settings": "Settings",
  "launcher.account": "Wisle account",
  "launcher.accountSignIn": "Sign in\u2026",
  "launcher.accountManage": "Account settings",
  "launcher.signIn": "Sign in to Wisle",
  "launcher.signOut": "Sign out of Wisle",
  "launcher.signOutWisle": "Sign out of Wisle",
  "launcher.signOutDeepSeek": "Sign out of DeepSeek",
  "launcher.signedOut": "Not signed in",
  "launcher.officialCloud": "Official cloud",
  "launcher.selfHosted": "Self-hosted server",
  "launcher.noticeForeign": "This device is linked to another account. Open Account settings to switch or cancel.",
  "launcher.noticeTombstone": "This device\u2019s link was revoked. Sign in to Wisle again to restore the connection.",
  "launcher.noticeBroken": "Local cloud credentials need attention in Account settings.",
  "launcher.noticeOrphaned": "The active workspace was not found. Refresh or switch workspace.",
  "launcher.noticeStopped": "The server paused this device\u2019s connection. Check details or update the app.",
  "launcher.noticeActionRepair": "Re-pair",
  "launcher.noticeActionReregister": "Re-register",
  "launcher.noticeDetails": "Details",
  "launcher.noticeDismiss": "Dismiss",
  "launcher.statusCloudReconnecting": "Reconnecting to Wisle Cloud\u2026",
  "launcher.statusCloudOffline": "Wisle Cloud disconnected",
  "launcher.statusCloudAlert": "Wisle Cloud: {state}",
  "launcher.statusLocalDisconnected": "Wisle service disconnected",
  "launcher.statusLocalConnecting": "Reconnecting to Wisle service\u2026",
  "launcher.reconnectNow": "Reconnect",
  "launcher.repairConnection": "Repair connection",
  "launcher.resolveAccountConflict": "Resolve conflict\u2026",
  "launcher.checkConnectionDetails": "Connection status\u2026",
  "account.nav": "Account",
  "account.title": "Account",
  "account.wisleTitle": "Wisle account",
  "account.wisleSummarySignedOut": "Wisle account",
  "account.wisleSummarySignedOutDetail": "Sign in to a free Wisle account to unlock cloud features:\n\u2022 Cloud sharing & settings sync: Share sessions, folders, Whale Bots, and settings across your devices.\n\u2022 Multi-device access: View and continue work remotely across devices.\n\u2022 Cloud sandbox (beta): Run tasks in the cloud (availability depends on server and plan; self-hosted servers are also supported).",
  "account.wisleSummaryCustom": "Self-hosted: {host}",
  "account.wisleSignIn": "Sign in to Wisle",
  "account.wisleWaiting": "Waiting for browser\u2026",
  "account.wisleOpenAuth": "Open sign-in page",
  "account.wisleAccountCenter": "Account center \u2197",
  "account.wislePasswordSignIn": "Password sign-in",
  "account.serverSwitchLink": "Use self-hosted server",
  "account.serverCurrentCustom": "Self-hosted: {host} \xB7 Switch",
  "account.serverModalTitle": "Connect self-hosted server",
  "account.serverModalDesc": "Signing in switches your active account and workspace.",
  "account.serverUseOfficial": "Switch to Official Cloud",
  "account.serverFallbackTitle": "Self-hosted sign-in",
  "account.wisleBadgeOnline": "Signed in",
  "account.wisleBadgeOffline": "Not signed in",
  "account.desktopRequired": "Running in local browser mode; desktop credentials are managed by the desktop app.",
  "account.serverMode": "Connection",
  "account.serverOrigin": "Server URL",
  "account.serverOriginPlaceholder": "e.g. https://your-server.com or http://IP:8790",
  "account.linkedNode": "Linked self-hosted server",
  "account.connectServer": "Connect",
  "account.serverReachable": "Server reachable: {name}",
  "account.authTabLabel": "Sign-in method",
  "account.oauthSignIn": "Continue in browser",
  "account.oauthWaiting": "Waiting for browser\u2026",
  "account.oauthCancel": "Cancel",
  "account.externalTitle": "Single sign-on",
  "account.externalSignIn": "Continue with {provider}",
  "account.passwordTabSignIn": "Sign in",
  "account.passwordTabRegister": "Create account",
  "account.email": "Email",
  "account.emailPlaceholder": "name@example.com",
  "account.password": "Password",
  "account.passwordPlaceholder": "Enter password",
  "account.displayName": "Display name (optional)",
  "account.displayNamePlaceholder": "Shown across devices and workspaces",
  "account.submitSignIn": "Sign in to Wisle",
  "account.submitRegister": "Create account and sign in",
  "account.signOut": "Sign out",
  "account.identityTitle": "Wisle account",
  "account.tunnelConnected": "Device connected",
  "account.tunnelDisconnected": "Device offline",
  "account.tunnelReconnecting": "Reconnecting\u2026",
  "account.tunnelReconnect": "Reconnect",
  "account.activeTasks": "Active tasks: {count}",
  "account.advancedTitle": "Advanced and security",
  "account.billingTitle": "Usage and quota",
  "account.billingRefresh": "Refresh",
  "account.billingBalance": "Balance",
  "account.billingUsage": "Period usage / limit",
  "account.billingQuotaUnlimited": "Unlimited",
  "account.billingLedgerTitle": "Recent billing activity",
  "account.billingLedgerEmpty": "No billing entries yet",
  "account.billingUnavailable": "Billing is disabled; all local and remote interconnection features are free",
  "account.cloudSandboxPausedTitle": "Official cloud sandboxes are paused",
  "account.cloudSandboxPausedDesc": "Remote access (including across accounts) and credential sync remain free. For cloud sandboxes, connect a self-hosted server.",
  "account.cloudSandboxPausedAction": "Connect self-hosted",
  "account.billingKind.usage": "Usage",
  "account.billingKind.topup": "Top-up",
  "account.billingKind.credit": "Credit",
  "account.billingKind.refund": "Refund",
  "account.billingKind.adjustment": "Adjustment",
  "account.billingKind.subscription": "Subscription",
  "account.walletStatusActive": "Wallet active",
  "account.walletStatusFrozen": "Wallet frozen",
  "account.walletStatusExhausted": "Wallet exhausted",
  "account.walletStatusSuspended": "Wallet suspended",
  "account.subPlanLabel": "Current plan",
  "account.subStatusActive": "Active",
  "account.subStatusExpired": "Expired",
  "account.subExpiresAt": "Expires: {date}",
  "account.subResetsAt": "Resets: {date}",
  "account.subComputeMinutes": "Remaining / total time",
  "account.subComputeValue": "{remaining} / {included} min",
  "account.subHoursEquivalent": "Equivalent: ~{h1}h at 1C/2G \xB7 ~{h2}h at 2C/4G",
  "account.subHoursSingle": "Approx. {h}h at {spec} (resets every 30 days)",
  "account.subConcurrency": "Concurrent sandboxes",
  "account.subFreeNotice": "Current plan excludes cloud sandboxes; local tasks are free.",
  "account.subBetaFreeNotice": "Free beta trial of the $5/mo plan: 2C/2G cloud sandbox with 600 minutes every 30 days, no charges yet.",
  "account.subRedeemLabel": "Redemption code",
  "account.subRedeemPlaceholder": "Enter code (e.g. WISLE-PRO-XXXX)",
  "account.subRedeemButton": "Redeem",
  "account.subRedeemSuccess": "Code redeemed and subscription updated.",
  "account.subRedeemSuccessPlan": "Code redeemed: {plan} plan is now active.",
  "account.subRedeemError": "Couldn\u2019t redeem the code. Check it and try again.",
  "account.subRedeemPersonalHint": "This workspace belongs to a team or someone else; the code is applied to your personal account.",
  "account.subMachineTitle": "Cloud sandbox spec ({space})",
  "account.subMachineDefaultSpace": "Active workspace",
  "account.subMachineS1c2g": "1C/2G \xB7 1x",
  "account.subMachineS2c2g": "2C/2G \xB7 1x",
  "account.subMachineM2c4g": "2C/4G \xB7 2x",
  "account.subMachineDisabledFree": "Current plan excludes cloud sandboxes; local and self-hosted servers remain free.",
  "account.subMachineDisabledRole": "Only workspace owners or admins can change the sandbox machine size.",
  "account.subMachineDisabledNoSpace": "Select an available workspace first.",
  "account.subMachineSaved": "Updated the sandbox spec to {size}",
  "account.subMachineError": "Couldn\u2019t update the sandbox spec. Try again later.",
  "account.spacesTitle": "Workspaces",
  "account.spacesEmpty": "No workspaces available",
  "account.devicesTitle": "Paired devices",
  "account.devicesRefresh": "Refresh",
  "account.devicesEmpty": "No paired devices",
  "account.revokeDevice": "Remove",
  "account.foreignTitle": "This device is linked to another account",
  "account.foreignDesc": "This device is linked to another Wisle account. You can switch it to your current account.",
  "account.foreignReplace": "Switch to this account",
  "account.foreignCancel": "Cancel",
  "account.brokenTitle": "Local connection credentials need repair",
  "account.brokenDesc": "Cloud credentials are no longer valid. Pair this device again.",
  "account.brokenAction": "Re-pair",
  "account.tombstoneTitle": "This device\u2019s link was revoked",
  "account.tombstoneDesc": "This device\u2019s credentials were revoked. Re-pair to reconnect.",
  "account.tombstoneAction": "Re-pair",
  "account.orphanedTitle": "Device registration not found",
  "account.orphanedDesc": "This device isn\u2019t registered in the active workspace. Re-register to reconnect.",
  "account.orphanedAction": "Re-register device",
  "account.stoppedTitle": "Device connection paused",
  "account.stoppedDesc": "The server paused connections for this device. Update the app or try again later.",
  "account.stoppedUpdateDesc": "This version is too old. Update to {version} or later.",
  "account.keychainRetryAction": "Re-check",
  "account.deviceReason.unauthorized": "The server rejected this device\u2019s credentials. Re-pair to reconnect.",
  "account.deviceReason.decrypt-failed": "Couldn\u2019t decrypt device credentials from the system keychain. Re-pair to reconnect.",
  "account.deviceReason.keychain-unavailable": "System keychain is unavailable. Check system credential services and try again.",
  "account.deviceReason.corrupt-envelope": "Stored device credentials are invalid. Re-pair to rebuild them.",
  "account.deviceReason.corrupt-payload": "Stored device credentials are corrupted. Re-pair to rebuild them.",
  "account.deviceReason.corrupt-store": "The local device credential file is corrupted. Re-pair to rebuild it (the old file is backed up).",
  "account.deviceReason.binding-mismatch": "Stored device credentials don\u2019t match the current server or workspace link. Re-pair to reset.",
  "account.deviceReason.slot-isolation-mismatch": "Stored device credentials do not match this environment. Re-pair to reset.",
  "account.deviceReason.missing-token": "Local device credentials are missing. Re-pair to restore connectivity.",
  "account.deviceReason.integrity-error": "Device credential verification failed. Re-pair to restore connectivity.",
  "account.deviceReason.device-not-found": "No matching device registration was found in the active cloud workspace. Re-register to reconnect.",
  "account.deviceReason.revoked": "This device\u2019s link was revoked. Re-pair to reconnect.",
  "account.deviceReason.second-factor": "This device\u2019s link was invalidated by a two-factor security policy. Re-pair to reconnect.",
  "account.deviceReason.update-required": "This app version is too old to connect. Update Wisle first.",
  "account.deviceState.unpaired": "Unpaired",
  "account.deviceState.active": "Connected",
  "account.deviceState.signed-out": "Signed out",
  "account.deviceState.foreign": "Linked to another account",
  "account.deviceState.tombstone": "Removed",
  "account.deviceState.orphaned": "Not registered",
  "account.deviceState.broken": "Needs reconnect",
  "account.deviceState.stopped": "Paused",
  "account.trustTitle": "Local execution security",
  "account.trustDesc": "Security level for cloud tasks running locally",
  "account.trust.enforce": "Strict protection",
  "account.trust.observe": "Log only",
  "account.trust.off": "Off",
  "account.sealIntact": "Verified",
  "account.sealTampered": "Locked (tamper detected)",
  "account.lockedEnforce": "Strict protection is locked; downgrades and new grants are disabled.",
  "account.trustReason.seal-tamper": "Local security policy verification failed; locked to Strict protection.",
  "account.trustReason.keychain-unavailable": "System keychain is unavailable; locked to Strict protection.",
  "account.trustReason.macos-rebrand-key-mismatch": "App signing changed. Re-authorize access to the system keychain.",
  "account.trustReason.trust-tampered": "Local security policy file was modified; locked to Strict protection.",
  "account.grantsTitle": "Trusted folder grants",
  "account.grantsEmpty": "No trusted directory grants",
  "account.grantScope": "Permission",
  "account.grantScopeReadOnly": "Read-only",
  "account.grantScopeRun": "Read, write & run",
  "account.grantPathPlaceholder": "Workspace path (e.g. /path/to/repo)",
  "account.grantRepoPlaceholder": "Repository identifier (optional)",
  "account.grantLabelPlaceholder": "Note (optional)",
  "account.grantTtlPlaceholder": "Days (1\u201330)",
  "account.grantAdd": "Add grant",
  "account.grantRevoke": "Revoke",
  "account.linkedTitle": "Linked self-hosted servers",
  "account.linkedSwitchOfficial": "Switch to Official Cloud",
  "account.linkedCachedHint": "Cached list; switch to Official Cloud to manage",
  "account.linkedEmpty": "No self-hosted servers linked yet",
  "account.linkedPolicyAny": "Any Wisle account",
  "account.linkedPolicyOwner": "Owner only",
  "account.linkedCurrentBadge": "Active server",
  "account.linkedConnect": "Connect",
  "account.linkedConnected": "Connected",
  "account.linkedTogglePolicy": "Toggle policy",
  "account.linkedRotate": "Replace secret",
  "account.linkedDelete": "Remove",
  "account.linkedAddTitle": "Link self-hosted server",
  "account.linkedNamePlaceholder": "Server name (e.g. Singapore)",
  "account.linkedOriginPlaceholder": "Server URL (e.g. https://node.example.com)",
  "account.linkedAllowAnyLabel": "Allow any Wisle account to sign in",
  "account.linkedAddButton": "Add server",
  "account.linkedCreateSuccess": "Self-hosted server added. The config below is shown only once; copy it before closing.",
  "account.linkedActionFailed": "Couldn\u2019t complete the server action. Try again.",
  "account.linkedSecretTitle": "One-time server config ({name})",
  "account.linkedSecretHint": "Shown once and not saved. Copy it to your server\u2019s .env before closing.",
  "account.linkedCopySnippet": "Copy config",
  "account.linkedCopied": "Copied",
  "account.linkedDismissSecret": "Dismiss and clear",
  "deepseek.title": "DeepSeek account",
  "deepseek.signedIn": "Signed in",
  "deepseek.signedOut": "Not signed in",
  "deepseek.summarySignedOut": "DeepSeek account",
  "deepseek.summarySignedOutDetail": "Sign in to your DeepSeek account to use official DeepSeek models and web search, and view your top-up balance, bonus balance, usage, and top-up link.",
  "deepseek.signIn": "Sign in to DeepSeek",
  "deepseek.signOut": "Sign out",
  "deepseek.waiting": "Waiting for browser\u2026",
  "deepseek.openAuth": "Open sign-in page",
  "deepseek.cancel": "Cancel",
  "deepseek.balance": "Top-up balance",
  "deepseek.bonusBalance": "Bonus balance",
  "deepseek.usage": "Usage",
  "deepseek.topUp": "Top up",
  "deepseek.loading": "Loading account\u2026",
  "deepseek.unavailable": "DeepSeek Platform",
  "modelSync.title": "Cloud sync & routing",
  "modelSync.shortTitle": "Model credential sync",
  "modelSync.syncedStatus": "Synced",
  "modelSync.syncingStatus": "Syncing\u2026",
  "modelSync.routingGroupTitle": "Cloud model routing",
  "modelSync.routingDesc": "Routing policy",
  "modelSync.routingDescDetail": "Cloud requests check your Personal connections first, then Workspace-shared connections. If neither matches, the selected policy applies:\n\u2022 Use server default: Falls back to the server\u2019s default model connection.\n\u2022 Personal & workspace only: Never falls back to server defaults. This option locks automatically if your workspace disables server defaults.",
  "modelSync.toggleLabel": "Sync to cloud",
  "modelSync.toggleDesc": "Model credential sync",
  "modelSync.toggleDescDetail": "When enabled, encrypts and uploads only the model credentials you enter manually (API key or OAuth tokens). It never scans local environment variables or config files.\n\u2022 Sync scope: Choose Personal or Workspace shared.\n\u2022 Turning off: Removes only the encrypted cloud copy without affecting local or provider keys.",
  "modelSync.offNotice": "Removed the encrypted cloud copy; local and provider keys were not revoked.",
  "modelSync.onNotice": "Encrypted and synced to Wisle Cloud.",
  "modelSync.syncFailed": "Couldn\u2019t sync the credential to the cloud. Try again.",
  "modelSync.unsyncFailed": "Couldn\u2019t remove the synced cloud credential. Try again.",
  "modelSync.secretPlaceholder": "API key (encrypted sync)",
  "modelSync.secretLabel": "API key",
  "modelSync.baseUrlPlaceholder": "Custom endpoint (optional)",
  "modelSync.baseUrlLabel": "Base URL",
  "modelSync.confirmUpload": "Encrypt & sync",
  "modelSync.cancelUpload": "Cancel",
  "modelSync.scopeLabel": "Sync scope",
  "modelSync.scopePersonal": "Personal",
  "modelSync.scopeSpace": "Workspace shared",
  "modelSync.noActiveSpace": "Select an active workspace before syncing to workspace-shared credentials.",
  "modelSync.routingLabel": "Routing policy",
  "modelSync.policyPersonalFirst": "Use server default",
  "account.subNoLimit": "This server has no sandbox time or concurrency limits.",
  "machine.nodeNoSandbox": "No sandbox on this server",
  "modelSync.policyPersonalNoFallback": "Personal & workspace only",
  "badge.local": "Local",
  "badge.cloudSandbox": "Cloud",
  "badge.cloudSandboxTitle": "Cloud sandbox",
  "badge.cloudLocal": "Cloud \xB7 Local",
  "badge.cloudLocalTitle": "Cloud \xB7 Local",
  "badge.unconfirmed": "Cloud \xB7 Pending",
  "contextMenu.cloudGroup": "Cloud",
  "modelSync.credentialType": "Credential type",
  "modelSync.apiKeyOption": "API Key",
  "modelSync.oauthOption": "OAuth token",
  "modelSync.accessToken": "Access token",
  "modelSync.refreshToken": "Refresh token",
  "modelSync.expiresAtMs": "Expiry (ms, optional)",
  "target.label": "Execution target",
  "target.local": "Local",
  "target.cloudSandbox": "Cloud sandbox",
  "target.cloudLocalWorktree": "Cloud \xB7 Local",
  "sessionEnv.localSubtitle": "Local workspace",
  "sessionEnv.sshSubtitle": "SSH remote",
  "sessionEnv.cloudSandboxSubtitle": "Cloud sandbox",
  "sessionEnv.cloudLocalSubtitle": "Cloud \xB7 Local",
  "sessionEnv.moveToCloud": "Transfer to cloud\u2026",
  "sessionEnv.moveToLocal": "Retrieve from cloud\u2026",
  "machine.heading": "Devices",
  "machine.cloud": "Cloud",
  "machine.signedOut": "Not signed in",
  "machine.thisPc": "This computer",
  "machine.openFolder": "Open folder\u2026",
  "machine.otherDevices": "Other devices",
  "machine.noOtherDevices": "No other devices available",
  "machine.manageRemote": "Manage remote workspaces\u2026",
  "machine.remoteOffline": "Offline",
  "machine.sshLabel": "SSH",
  "machine.sshSelectFailed": "Couldn\u2019t switch remote workspace. Check the SSH host status and try again.",
  "machine.switchFailed": "Couldn\u2019t switch the execution target. Check the cloud connection and try again.",
  "machine.localCreateFailed": "Couldn\u2019t create the local workspace. Try again.",
  "account.spaceActive": "Active",
  "account.spaceKind.personal": "Personal workspace",
  "account.spaceKind.team": "Team workspace",
  "account.spaceRole.owner": "Owner",
  "account.spaceRole.admin": "Admin",
  "account.spaceRole.member": "Member",
  "account.spaceRole.viewer": "Viewer",
  "account.switchSpace": "Switch",
  "account.switchSpaceNamed": "Switch to {name}",
  "account.deviceState.offline": "Offline",
  "account.deviceState.busy": "Busy",
  "account.billingLoading": "Loading billing\u2026",
  "account.billingUnknown": "Billing is temporarily unavailable. Refresh to try again.",
  "account.billingOwner": "{space} \xB7 Billed to {owner} ({currency}). Compute, budgets, and model usage are tracked separately.",
  "account.billingSelf": "my account",
  "account.billingUnknownOwner": "unknown",
  "account.grantDetails": "{device} \xB7 {scope} \xB7 Until {expiry}",
  "account.grantAnyDevice": "Any device",
  "account.grantLocal": "Local only",
  "account.grantUnknownExpiry": "Unknown expiry",
  "modelSync.spaceBlocked": "Server defaults are disabled in this workspace.",
  "modelSync.savedOrder": "Local preference saved; custom cloud order is unsupported on this server.",
  "modelSync.scopeHint": "Sync scope: {scope}",
  "badge.cloudDevice": "Cloud \xB7 Device",
  "badge.cloudDeviceTitle": "Cloud \xB7 Paired device",
  "sessionEnv.deviceSubtitle": "Cloud \xB7 Paired device",
  "sessionEnv.unknownDevice": "Pending device",
  "machine.localFiles": "Local",
  "machine.cloudFiles": "Cloud-hosted",
  "machine.sshFiles": "SSH remote",
  "machine.pairedFiles": "Paired device",
  "machine.cloudLocalFiles": "Local runner",
  "machine.offline": "Device offline",
  "machine.removed": "Device removed",
  "machine.unavailable": "Workspace unavailable",
  "machine.noQuota": "Quota exceeded",
  "machine.maxRunning": "Concurrency full",
  "machine.noSandbox": "No sandbox",
  "machine.readonly": "Read-only workspace",
  "machine.connectionLost": "Disconnected from cloud",
  "machine.needsReview": "Environment needs review",
  "notice.handoffLocalOk": "Repository snapshot restored from cloud.",
  "notice.handoffCloudOk": "Repository snapshot transferred to cloud.",
  "notice.bundleExportOk": "Session copy transferred to cloud.",
  "notice.bundleImportOk": "Session copy retrieved from cloud.",
  "error.spaceNotFound": "The selected workspace is no longer available. Refresh the workspace list.",
  "error.serverOriginRequired": "Enter a valid server URL (e.g. http://IP:8790).",
  "error.oauthTimeout": "Browser authorization timed out. Sign in again.",
  "error.oauthUnavailable": "Browser sign-in is not enabled on this server. Sign in with email and password.",
  "error.officialCloudUnavailable": "Official Cloud is not configured. Use a self-hosted server.",
  "error.serverUnreachable": "Couldn\u2019t connect to the server. Check the URL or your network and try again.",
  "error.invalidCredentials": "Incorrect email or password. Check them and try again.",
  "error.sessionExpired": "Your session has expired. Sign in again.",
  "error.userAlreadyExists": "This email or username is already registered. Sign in instead.",
  "error.invalidServerUrl": "Invalid server URL. It must start with http:// or https://.",
  "error.subscriptionRequired": "Your current plan does not include cloud sandboxes. Redeem or upgrade to Pro or Max.",
  "error.planLimitExceeded": "Plan limit exceeded. Adjust your settings or upgrade your plan.",
  "error.keychainUnavailable": "System keychain is unavailable, so credentials can\u2019t be saved. Check credential services and try again.",
  "error.confirmationRequired": "This device action requires explicit confirmation before proceeding.",
  "error.deviceForeign": "This device is linked to another account. Open Account settings to switch.",
  "error.operationUnavailable": "Cloud service is currently unavailable. Try again later.",
  "error.operationFailed": "The operation could not be completed. Try again later.",
  "error.deepseekUnavailable": "DeepSeek account service is not enabled in this environment.",
  "error.deepseekSignInFailed": "Couldn\u2019t start DeepSeek sign-in. Try again.",
  "error.deepseekSignOutFailed": "Couldn\u2019t sign out of DeepSeek. Try again.",
  ...transferEn,
  ...cloudShareEn,
  "common.close": "Close",
  "common.retry": "Retry",
  "launcher.remoteConnection": "Remote connection"
});
var activeCloudLocale = "zh";
function setActiveCloudLocale(locale) {
  const value = typeof locale === "string" ? locale.trim() : "";
  activeCloudLocale = value || "zh";
}
function getActiveCloudLocale() {
  return activeCloudLocale;
}
function translateCloud(locale, key, vars = {}) {
  const translated = (
    /** @type {Readonly<Record<string, string>>} */
    String(locale || "").toLowerCase().startsWith("zh") ? zh : en
  );
  const raw = translated[key] ?? /** @type {Readonly<Record<string, string>>} */
  en[key] ?? key;
  return String(raw).replace(/\{(\w+)\}/g, (_m, k) => vars[k] !== void 0 ? String(vars[k]) : `{${k}}`);
}

// vendor/dsh-cloud/client-src/styles.js
var STYLE_ID = "dsh-cloud";
var CSS = `
.dshc-launcherLayer { position: relative; flex: none; display: flex; align-items: center; width: auto; min-width: 0; }
.dshc-launcherLayer[data-inset='true'] { padding-inline: 0; box-sizing: border-box; }
.dshc-launcherTrigger {
  display: inline-flex; align-items: center; justify-content: center; gap: 0; box-sizing: border-box;
  width: 28px; height: 28px; padding: 0;
  border: 0; border-radius: var(--dsh-ctrl-radius, var(--dsw-radius-sm));
  background: transparent; color: var(--dsw-alias-label-primary); font: inherit;
  font-size: 14px; line-height: 22px; cursor: pointer; overflow: visible; text-align: left; user-select: none;
  -webkit-app-region: no-drag;
  transition:
    background-color var(--ds-duration-micro, 140ms) var(--ds-ease-spring-smooth, ease),
    color var(--ds-duration-micro, 140ms) var(--ds-ease-spring-smooth, ease);
}
.dshc-launcherTrigger[data-signed-out='true'] { width: 28px; height: 28px; padding: 0; color: var(--dsw-alias-label-secondary); }
@media (hover: hover) {
  .dshc-launcherTrigger:hover {
    background: var(--dsh-sidebar-dock-btn-hover-bg, var(--dsw-alias-interactive-bg-hover));
    color: var(--dsw-alias-label-primary);
  }
}
.dshc-launcherTrigger[aria-expanded='true'] {
  background: var(--dsw-alias-interactive-bg-active);
  color: var(--dsw-alias-label-primary);
}
.dshc-launcherTrigger:active {
  background: var(--dsw-alias-interactive-bg-active);
  color: var(--dsw-alias-label-primary);
  transition-duration: var(--ds-duration-instant, 80ms);
  transition-timing-function: var(--ds-ease-micro-press, ease);
}
.dshc-launcherTrigger:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: -2px;
}
@media (prefers-reduced-motion: reduce) {
  .dshc-launcherTrigger { transition: none; }
}
.dshc-launcherRail { width: 36px; }
.dshc-launcherRail .dshc-launcherTrigger,
.dshc-launcherRail .dshc-launcherTrigger[data-signed-out='true'] {
  width: 36px; height: 36px; justify-content: center; padding: 0; gap: 0;
}
.dshc-avatarWrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  flex: none;
}
.dshc-avatarBadge {
  position: absolute;
  right: -1px;
  bottom: -1px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  corner-shape: round;
  pointer-events: none;
  box-shadow: 0 0 0 1.5px var(--dsh-sidebar-bg, var(--dsw-specific-sidebar-fill));
}
.dshc-avatarBadgeError {
  background: var(--dsw-alias-state-error-primary);
}
.dshc-avatarBadgeWarn {
  background: var(--dsw-alias-state-warn-primary);
}
@keyframes dshc-badge-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.45; transform: scale(0.85); }
}
.dshc-avatarBadgePulse {
  animation: dshc-badge-pulse 1.6s ease-in-out infinite;
}
@media (prefers-reduced-motion: reduce) {
  .dshc-avatarBadgePulse { animation: none; }
}
.dshc-avatar {
  flex: none; width: 22px; height: 22px; border-radius: var(--dsh-ctrl-radius, var(--dsw-radius-sm)); overflow: hidden;
  display: inline-flex; align-items: center; justify-content: center;
  font-size: 11px; font-weight: 600;
  background: var(--dsw-alias-state-business-primary); color: var(--dsw-alias-label-primary-foreground);
}
.dshc-avatarSignedOut {
  display: inline-flex; align-items: center; justify-content: center;
  width: 22px; height: 22px; border-radius: var(--dsh-ctrl-radius, var(--dsw-radius-sm));
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-secondary);
}
.dshc-avatarDeepSeek {
  background: var(--dsw-alias-bg-skeleton); color: var(--dsw-alias-label-secondary);
}
.dshc-avatarImg { width: 100%; height: 100%; object-fit: cover; display: block; }
.dshc-launcherLabel { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dshc-noticeCard {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
  max-width: 100%;
  padding: 10px 12px 10px 14px;
  margin-bottom: 4px;
  box-sizing: border-box;
  border-radius: var(--dsh-popover-radius, var(--dsw-radius-md));
  border: 0;
  --dsw-elevation-stroke-color: var(--dsw-alias-border-l2);
  --dsw-elevation-stroke: 0 0 0 0.5px var(--dsw-elevation-stroke-color);
  background: var(--dsw-specific-menu);
  backdrop-filter: var(--dsw-menu-backdrop-filter);
  -webkit-backdrop-filter: var(--dsw-menu-backdrop-filter);
  box-shadow: var(--dsw-elevation-stroke), var(--dsh-popover-shadow);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 18px;
  text-align: left;
  -webkit-app-region: no-drag;
}
.dshc-noticeCard::before {
  content: '';
  position: absolute;
  left: 4px;
  top: 10px;
  bottom: 10px;
  width: 2.5px;
  border-radius: 999px;
  corner-shape: round;
  background: var(--dsw-alias-state-error-primary);
}
.dshc-noticeCard[data-cloud-notice-tone='warn']::before {
  background: var(--dsw-alias-state-warn-primary);
}
.dshc-noticeHead {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}
.dshc-noticeTitle {
  font-size: 12px;
  line-height: 18px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  min-width: 0;
  overflow-wrap: anywhere;
}
.dshc-noticeDismiss {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  margin: -2px -4px 0 0;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
}
.dshc-noticeDismiss:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dshc-noticeDismiss:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: -1px;
}
.dshc-noticeReason {
  font-size: 12px;
  line-height: 17px;
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
}
.dshc-noticeActions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: 2px;
}
.dshc-noticeBtn {
  min-height: 24px;
}
[data-dsh-sidebar-dock='true'] .dshc-noticeCard { margin-bottom: 0; }
:root[data-dsh-minimal] .dshc-noticeCard {
  outline: 1px solid var(--dsw-alias-border-l2);
  outline-offset: -1px;
}

.dshc-page {
  display: flex; flex-direction: column; gap: 16px; max-width: 640px; padding: 4px 0 16px;
  color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 22px;
}
.dshc-pageHeader { display: flex; flex-direction: column; gap: 4px; }
.dshc-pageTitle { margin: 0; font-size: 16px; line-height: 24px; font-weight: 600; }
.dshc-pageSub { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }

.dshc-card {
  display: flex; flex-direction: column; gap: 16px; padding: 16px 20px;
  border: 0.5px solid var(--dsw-alias-settings-card-stroke);
  border-radius: var(--dsw-radius-md);
  background: var(--dsh-panel-card-bg, var(--dsw-alias-settings-card-fill));
}
.dshc-cardWarn {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 38%, var(--dsw-alias-settings-card-stroke));
}
.dshc-cardHead { display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.dshc-cardIdentity { display: flex; align-items: center; gap: 12px; min-width: 0; flex: 1 1 240px; }
.dshc-cardAvatar {
  flex: none; width: 36px; height: 36px; border-radius: 50%; corner-shape: round; overflow: hidden;
  display: inline-flex; align-items: center; justify-content: center;
  font-size: 14px; font-weight: 600;
  background: var(--dsw-alias-bg-skeleton); color: var(--dsw-alias-label-secondary);
}
.dshc-cardAvatarBrand {
  background: var(--dsw-alias-state-business-primary); color: var(--dsw-alias-label-primary-foreground);
}
.dshc-cardIdentityCopy { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dshc-cardTitle { font-size: 14px; line-height: 22px; font-weight: 600; display: flex; align-items: center; gap: 8px; }
.dshc-cardSub { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.dshc-divider { border-top: 0.5px solid var(--dsw-alias-border-l2); }

.dshc-form { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.dshc-field { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.dshc-fieldLabel { font-size: 12px; line-height: 18px; font-weight: 500; color: var(--dsw-alias-label-secondary); }
.dshc-sectionTopGap { margin-top: 4px; }
.dshc-checkLabel {
  display: inline-flex; align-items: center; gap: 8px;
  font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); cursor: pointer;
}
.dshc-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
.dshc-rowBetween { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; min-height: 32px; }
.dshc-col { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.dshc-grow { flex: 1; min-width: 0; }
.dshc-fullInput { width: 100%; box-sizing: border-box; }
.dshc-serverOriginRow { display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0; flex-wrap: nowrap; }
.dshc-serverOriginRow > .dshc-grow { flex: 1 1 0%; width: auto; min-width: 0; }
.dshc-caption { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
.dshc-secondary { color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 20px; }
.dshc-error { color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 18px; }
.dshc-ok { color: var(--dsw-alias-state-success-primary); font-size: 12px; line-height: 18px; }
.dshc-mono { font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 12px; }
.dshc-amount { font-size: 16px; line-height: 24px; font-weight: 500; font-variant-numeric: tabular-nums; }
.dshc-list { display: flex; flex-direction: column; gap: 8px; }
.dshc-listItem {
  display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  padding: 12px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md);
}
.dshc-deviceBanner {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 28%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, transparent);
}
.dshc-deviceBannerError {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 28%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent);
}
.dshc-statusPill {
  display: inline-flex; align-items: center; gap: 8px; font-size: 12px; line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dshc-link {
  color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 20px;
  text-decoration: none; padding: 4px 12px; border-radius: var(--dsw-radius-sm);
  border: 0.5px solid var(--dsw-alias-border-l3);
}
.dshc-link:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dshc-advancedBody { display: flex; flex-direction: column; gap: 14px; padding-top: 12px; }

.dshc-extras {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dshc-extrasRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-height: 28px;
}
.dshc-extrasLead {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dshc-extrasControls {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: none;
}
.dshc-extrasTip {
  display: inline-flex;
  align-items: center;
  color: var(--dsw-alias-label-tertiary);
  cursor: help;
}
.dshc-infoTipTrigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 16px;
  height: 16px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-xs, 4px);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: help;
  vertical-align: middle;
}
.dshc-infoTipTrigger:hover {
  color: var(--dsw-alias-label-secondary);
}
.dshc-infoTipTrigger[aria-expanded='true'] {
  color: var(--dsw-alias-label-primary);
}
.dshc-infoTipTrigger:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}
.dshc-infoTipPopover {
  position: fixed;
  z-index: 1000;
  box-sizing: border-box;
  max-width: min(320px, calc(100vw - 24px));
  padding: 10px 12px;
  border-radius: var(--dsw-radius-md, 8px);
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-specific-menu, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-label-primary);
  box-shadow: var(--dsh-popover-shadow, var(--dsw-elevation-stroke, 0 4px 16px rgba(0, 0, 0, 0.16)));
  font-size: 12px;
  line-height: 18px;
  overflow-wrap: anywhere;
}
.dshc-infoTipTitle {
  margin: 0 0 4px;
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
}
.dshc-infoTipBody {
  display: flex;
  flex-direction: column;
  gap: 6px;
  color: var(--dsw-alias-label-secondary);
}
.dshc-infoTipParagraph {
  margin: 0;
}
.dshc-infoTipList {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding-left: 14px;
}
.dshc-infoTipItem {
  margin: 0;
}
.dshc-routingCard {
  margin-top: 4px;
}
.dshc-grantForm {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dshc-grantRow1 {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) 96px;
  gap: 8px;
  align-items: center;
}
.dshc-grantRow2 {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto;
  gap: 8px;
  align-items: center;
}
.dshc-tabLocation {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  gap: 4px;
}
.dshc-sessionCloudIcon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 14px;
  height: 14px;
  color: var(--dsw-alias-label-tertiary);
}
.dshc-sessionCloudIcon > svg {
  flex: none;
}
.dshc-sessionCloudIconOffline {
  opacity: 0.55;
}
[aria-selected='true'] .dshc-sessionCloudIcon {
  color: var(--dsw-alias-label-secondary);
}
/* Owner-provided visuals such as a teammate avatar already include their location. */
[data-slot='shell.titlebar.tabs.leading'] > [data-slot-item]:not(:empty) ~ [data-slot-item] > .dshc-tabLocation {
  display: none;
}
[data-dsh-session-tab][aria-selected='true'] .dshc-tabLocation {
  color: var(--dsw-alias-label-primary);
}
.dshc-heroTarget { display: inline-flex; align-items: center; min-width: 0; max-width: 100%; }
.dshc-heroTarget > * { min-width: 0; max-width: 100%; }
.dshc-machineTrigger {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  min-height: calc(24px + var(--dsh-content-font-delta-secondary, 0px));
  height: calc(24px + var(--dsh-content-font-delta-secondary, 0px));
  max-width: min(300px, 100%);
  padding: 0 8px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  font: inherit;
  font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
  line-height: calc(18px + var(--dsh-content-font-delta-secondary, 0px));
  font-weight: 400;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease;
}
.dshc-machineTrigger > svg { flex: none; }
.dshc-machineTrigger:hover,
.dshc-machineTrigger[aria-expanded='true'] {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dshc-machineTrigger:active {
  background: var(--dsw-alias-interactive-bg-active);
  color: var(--dsw-alias-label-primary);
}
.dshc-machineTrigger:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: -2px;
}
.dshc-machineTrigger[aria-busy='true'] {
  cursor: progress;
  color: var(--dsw-alias-label-primary);
}
.dshc-machineTrigger[aria-busy='true'] [data-state='ongoing'] {
  color: currentColor;
  flex-shrink: 0;
}
.dshc-machineName {
  min-width: 0;
  flex: 0 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dshc-machineDot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  flex: none;
  background: var(--dsw-alias-label-tertiary);
}
.dshc-machineDotOnline { background: var(--dsw-alias-state-success-primary); }
.dshc-machineDotCloud { background: var(--dsw-alias-state-business-primary); }
.dshc-machineChevron { color: var(--dsw-alias-label-caption); flex: none; }
.dshc-machineMenu[role='menu'] {
  --dsh-menu-row-height: 28px;
  min-width: min(284px, calc(100vw - 24px));
  max-width: min(400px, calc(100vw - 24px));
}
.dshc-machineMenu [role='presentation']:has(> .dshc-sessionEnvHeader) {
  padding: 0;
}
.dshc-sessionEnvHeader {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 4px 8px 6px;
}
.dshc-sessionEnvInfo {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.dshc-sessionEnvTitle {
  font-size: 13px;
  line-height: 20px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dshc-sessionEnvSub {
  font-size: 12px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary);
}
.dshc-machineMenu .dshc-menuRow > .dshc-menuRowTitle { flex: 0 1 auto; }
.dshc-machineMenu .dshc-menuRow .dshc-menuMeta { flex: none; }
.dshc-locationHint, .dshc-machineMenu .dshc-menuMeta {
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 16px;
  white-space: nowrap;
}
.dshc-locationHint {
  white-space: normal;
  overflow-wrap: anywhere;
}
.dshc-menuRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  min-width: 0;
}
.dshc-menuRowTitle {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dshc-menuRowTrailing {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.dshc-menuMeta {
  flex: none;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 16px;
  font-weight: 400;
  white-space: nowrap;
}
.dshc-headerActions { display: inline-flex; align-items: center; gap: 4px; flex: none; }
.dshc-headerMenuTrigger {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 8px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  -webkit-app-region: no-drag;
  transition: background-color 140ms ease, color 140ms ease;
}
.dshc-headerMenuTrigger:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dshc-headerMenuTrigger[aria-expanded='true'] {
  background: var(--dsw-alias-interactive-bg-active);
  color: var(--dsw-alias-label-primary);
}
.dshc-headerMenuTrigger:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: -2px;
}
.dshc-headerMenuLabel {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
@container (max-width: 560px) {
  .dshc-headerMenuLabel {
    display: none;
  }
  .dshc-headerMenuTrigger {
    padding: 0 8px;
  }
}
.dshc-statGrid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.dshc-statBox {
  display: flex; flex-direction: column; gap: 4px; padding: 12px;
  border-radius: var(--dsw-radius-md); border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
}
.dshc-serverFooter { display: flex; justify-content: flex-end; padding: 4px 4px 0; }
.dshc-serverLink {
  border: 0; background: transparent; padding: 4px 8px; border-radius: var(--dsw-radius-sm);
  font: inherit; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary);
  cursor: pointer; transition: color 0.15s ease, background 0.15s ease;
}
.dshc-serverLink:hover { color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-interactive-bg-hover); }
.dshc-modalDesc { margin: 0 0 12px; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-secondary); }
.dshc-btnPrimary[aria-busy='true']:disabled {
  opacity: 1;
  background: var(--dsw-alias-button-primary-hover);
  color: var(--dsw-alias-label-primary-foreground);
}
.dshc-btnPrimary[aria-busy='true']:disabled [data-state='ongoing'] {
  color: currentColor;
  flex-shrink: 0;
}
.dshc-btnPrimary:disabled:not([aria-busy='true']) {
  opacity: 1;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsw-alias-border-l3);
}
.dshc-serverModal[role='dialog'] { width: min(440px, 100%); max-height: 100%; }
.dshc-serverModalContent, .dshc-transferContent { overflow-y: auto; min-height: 0; }
.dshc-serverModal [data-dsh-modal-footer],
.dshc-modalFooter { display: flex; align-items: center; justify-content: flex-end; gap: 8px; flex-wrap: wrap; }
.dshc-modalFieldRow { padding: 4px 0; }
.dshc-serverModalBody { padding: 0; box-sizing: border-box; }
.dshc-subBox {
  display: flex; flex-direction: column; gap: 10px; padding: 12px;
  border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
}
.dshc-progressTrack {
  width: 100%; height: 6px; border-radius: 999px; overflow: hidden;
  background: var(--dsw-alias-bg-skeleton);
}
.dshc-progressFill {
  height: 100%; border-radius: 999px;
  background: var(--dsw-alias-state-business-primary);
  transition: width 0.2s ease;
}
.dshc-infoBanner {
  padding: 8px 12px; border-radius: var(--dsw-radius-md);
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px;
}
.dshc-transferModal[role='dialog'] { width: min(520px, 100%); max-height: 100%; }
.dshc-transferModeGrid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
.dshc-transferModeCard {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px;
  text-align: left;
  border-radius: var(--dsw-radius-md);
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  cursor: pointer;
  transition: border-color 140ms ease, background-color 140ms ease;
}
.dshc-transferModeCard:hover {
  background: var(--dsw-alias-interactive-bg-hover);
}
.dshc-transferModeCard[aria-checked='true'] {
  border-color: var(--dsw-alias-state-business-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 7%, var(--dsw-alias-bg-layer-1));
}
.dshc-transferModeCard:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}
.dshc-transferModeHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
}
.dshc-transferModeTitle {
  font-size: 13px;
  line-height: 18px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.dshc-transferModeRadio {
  flex: none;
  width: 16px;
  height: 16px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l3);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--dsw-alias-label-primary-foreground);
}
.dshc-transferModeCard[aria-checked='true'] .dshc-transferModeRadio {
  border-color: var(--dsw-alias-state-business-primary);
  background: var(--dsw-alias-state-business-primary);
}
.dshc-transferModeDesc {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dshc-pathFieldRow {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-width: 0;
}
.dshc-pathFieldRow > .dshc-grow {
  flex: 1 1 0%;
  width: auto;
  min-width: 0;
}
.dshc-transferAdvanced {
  padding-top: 8px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.dshc-transferAdvancedFields {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-top: 8px;
}
.dshc-snippetBox {
  margin: 0; padding: 12px; border-radius: var(--dsw-radius-md);
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsh-codeblock-bg, var(--dsw-alias-markdown-code-block, var(--dsw-alias-bg-layer-1)));
  color: var(--dsw-alias-label-primary);
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px; line-height: 18px; white-space: pre-wrap; overflow-wrap: anywhere;
}
`;
function installCloudStyles() {
  if (typeof document === "undefined" || !document.head) return () => {
  };
  const existing = document.querySelector(`style[data-plugin-css="${STYLE_ID}"]`);
  if (existing) return () => {
  };
  const style = document.createElement("style");
  style.dataset.plugin = "dsh-cloud";
  style.dataset.pluginCss = STYLE_ID;
  style.textContent = CSS;
  document.head.appendChild(style);
  return () => style.remove();
}

// vendor/dsh-cloud/client-src/cloud-store-normalize.js
var import_device_status = __toESM(require_device_status(), 1);

// vendor/dsh-cloud/client-src/cloud-share-normalize.js
var HARD_BLOCKED_CLOUD_SHARE_STATES = /* @__PURE__ */ new Set(["tombstone", "foreign", "stopped", "signed-out"]);
var DEFAULT_CLOUD_SHARE = Object.freeze({
  enabled: false,
  preventSleep: false,
  status: "disabled",
  corrupt: false,
  error: "",
  machineId: "",
  excludedWorkspaceIds: [],
  excludedWorkspaceRealpaths: [],
  excludedBotIds: [],
  excludedSessionIds: []
});
function toNonEmptyStringList(val, fallback) {
  if (!Array.isArray(val)) return fallback;
  return val.filter((v) => typeof v === "string" && v.trim()).map((v) => v.trim());
}
function toTrimmedOrFallback(val, fallback) {
  return typeof val === "string" && val.trim() ? val.trim() : fallback;
}
function resolveCloudShareCorrupt(rec, exclusions, base) {
  if (typeof rec.corrupt === "boolean") return rec.corrupt;
  if (typeof exclusions.corrupt === "boolean") return exclusions.corrupt;
  return Boolean(base.corrupt);
}
function resolveCloudShareError(rec, base) {
  if (typeof rec.error === "string") return rec.error;
  if (rec.error === null) return "";
  return String(base.error || "");
}
function resolvePreventSleep(rec, base) {
  if (typeof rec.preventSleep === "boolean") return rec.preventSleep;
  if (typeof rec.preventSuspendWhenSharing === "boolean") return rec.preventSuspendWhenSharing;
  return Boolean(base.preventSleep);
}
function resolveCloudShareStatus(rec, enabled) {
  if (typeof rec.status === "string" && rec.status.trim()) return rec.status.trim();
  if (typeof rec.online === "boolean") return rec.online ? "online" : enabled ? "enabled" : "disabled";
  return enabled ? "enabled" : "disabled";
}
function pickRawCloudShare(raw) {
  if (!raw || typeof raw !== "object") return null;
  const rec = (
    /** @type {Record<string, any>} */
    raw
  );
  if (rec.cloudShare && typeof rec.cloudShare === "object") return rec.cloudShare;
  if (rec.cloudShareState && typeof rec.cloudShareState === "object") return rec.cloudShareState;
  return null;
}
function normalizeCloudShareState(raw, prev) {
  const base = prev && typeof prev === "object" ? prev : DEFAULT_CLOUD_SHARE;
  if (!raw || typeof raw !== "object") return { ...base };
  const rec = (
    /** @type {Record<string, any>} */
    raw
  );
  const exclusions = rec.exclusions && typeof rec.exclusions === "object" ? rec.exclusions : rec;
  const enabled = typeof rec.enabled === "boolean" ? rec.enabled : Boolean(base.enabled);
  return {
    enabled,
    preventSleep: resolvePreventSleep(rec, base),
    status: resolveCloudShareStatus(rec, enabled),
    corrupt: resolveCloudShareCorrupt(rec, exclusions, base),
    error: resolveCloudShareError(rec, base),
    machineId: toTrimmedOrFallback(rec.machineId, String(base.machineId || "")),
    excludedWorkspaceIds: toNonEmptyStringList(exclusions.excludedWorkspaceIds, base.excludedWorkspaceIds || []),
    excludedWorkspaceRealpaths: toNonEmptyStringList(exclusions.excludedWorkspaceRealpaths, base.excludedWorkspaceRealpaths || []),
    excludedBotIds: toNonEmptyStringList(exclusions.excludedBotIds, base.excludedBotIds || []),
    excludedSessionIds: toNonEmptyStringList(exclusions.excludedSessionIds, base.excludedSessionIds || [])
  };
}
function canConsumeCloudShareState(state, readDeviceStateName) {
  if (!state || !state.signedIn) return false;
  return !HARD_BLOCKED_CLOUD_SHARE_STATES.has(readDeviceStateName(state));
}
function normalizedSpaceKind(space) {
  const raw = typeof space.kind === "string" ? space.kind : typeof space.type === "string" ? space.type : "";
  return raw.trim().toLowerCase();
}
function readRawAccountHubSpaceId(state) {
  if (typeof state.accountHubSpaceId === "string" && state.accountHubSpaceId.trim()) {
    return state.accountHubSpaceId.trim();
  }
  if (typeof state.user?.accountHubSpaceId === "string" && state.user.accountHubSpaceId.trim()) {
    return state.user.accountHubSpaceId.trim();
  }
  return "";
}
function resolveVerifiedAccountHubSpaceId(state) {
  if (!state || !state.signedIn) return "";
  const raw = readRawAccountHubSpaceId(state);
  if (!raw) return "";
  const spaces = Array.isArray(state.spaces) ? state.spaces : [];
  if (spaces.length === 0) return raw;
  const matched = spaces.find((sp) => sp && String(sp.spaceId || sp.id || "").trim() === raw);
  if (!matched) return "";
  const kind = normalizedSpaceKind(matched);
  if (kind && kind !== "personal") return "";
  const userId = String(state.user?.id || state.user?.userId || "").trim();
  const ownerUserId = typeof matched.ownerUserId === "string" ? matched.ownerUserId.trim() : "";
  if (userId && ownerUserId && ownerUserId !== userId) return "";
  return raw;
}
function partitionContextSwitchCaches(next, { preserveSpaceId = "", buildRoutingPolicy: buildRoutingPolicy2 } = {}) {
  next.billingSummary = null;
  next.billingStatus = "unknown";
  if (typeof buildRoutingPolicy2 === "function") {
    next.routingPolicy = buildRoutingPolicy2("personal-first");
  }
  next.lastBundleMigration = null;
  next.notice = "";
  next.syncedCredentials = [];
  next.executionTarget = "local";
  next.targetDeviceId = "";
  if (!preserveSpaceId) {
    next.sessionTargets = {};
    next.sessionTargetMeta = {};
    next.localDevices = [];
    next.serverDevices = [];
    next.devices = [];
    return;
  }
  const prefix = `cloud:${preserveSpaceId}:`;
  const keptTargets = {};
  const keptMeta = {};
  for (const [sid, mode] of Object.entries(next.sessionTargets || {})) {
    const meta = next.sessionTargetMeta?.[sid];
    if (meta?.spaceId === preserveSpaceId || sid.startsWith(prefix)) {
      keptTargets[sid] = mode;
      if (meta) keptMeta[sid] = meta;
    }
  }
  next.sessionTargets = keptTargets;
  next.sessionTargetMeta = keptMeta;
  const keepDev = (dev) => Boolean(dev && dev.spaceId === preserveSpaceId);
  next.localDevices = (Array.isArray(next.localDevices) ? next.localDevices : []).filter(keepDev);
  next.serverDevices = (Array.isArray(next.serverDevices) ? next.serverDevices : []).filter(keepDev);
  next.devices = (Array.isArray(next.devices) ? next.devices : []).filter(keepDev);
}
function resetAccountSwitchFields(next) {
  Object.assign(next, {
    linkedServers: [],
    linkedServersEnabled: false,
    linkedServersCached: false,
    linkedServersIssuer: "",
    lastLinkedServerSecret: null,
    cloudShare: normalizeCloudShareState(null),
    profileSync: null
  });
}
function resetSignedOutStateFields(next, buildRoutingPolicy2) {
  partitionContextSwitchCaches(next, { buildRoutingPolicy: buildRoutingPolicy2 });
  resetAccountSwitchFields(next);
  Object.assign(next, {
    standingGrants: [],
    tunnelConnected: false,
    tunnelState: "disconnected",
    tunnelError: "",
    tunnelReconnectAttempt: 0
  });
}

// vendor/dsh-cloud/client-src/cloud-store-normalize.js
var EXECUTION_TARGETS = Object.freeze([
  "local",
  "cloud-sandbox",
  "cloud-local-target"
]);
var VALID_PLAN_IDS = /* @__PURE__ */ new Set(["free", "pro", "max"]);
var VALID_MACHINE_SIZES = /* @__PURE__ */ new Set(["s_1c2g", "s_2c2g", "m_2c4g"]);
var OIDC_PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
var TRUST_MODES = Object.freeze(["enforce", "observe", "off"]);
var DEFAULT_ROUTING_POLICY = Object.freeze({
  tierOrder: Object.freeze(["personal", "space", "server_default"]),
  blockServerFallback: false
});
var BLOCKED_DEVICE_STATES = /* @__PURE__ */ new Set(["tombstone", "foreign", "broken", "orphaned", "stopped"]);
var VALID_TUNNEL_STATES = /* @__PURE__ */ new Set(["connected", "connecting", "reconnecting", "disconnected"]);
function normalizeTunnelState(raw, tunnelConnected, prev) {
  if (typeof raw === "string") {
    const clean = raw.trim().toLowerCase();
    if (VALID_TUNNEL_STATES.has(clean)) {
      return (
        /** @type {'connected' | 'connecting' | 'reconnecting' | 'disconnected'} */
        clean
      );
    }
  }
  if (typeof tunnelConnected === "boolean") {
    return tunnelConnected ? "connected" : "disconnected";
  }
  if (typeof prev === "string") {
    const cleanPrev = prev.trim().toLowerCase();
    if (VALID_TUNNEL_STATES.has(cleanPrev)) {
      return (
        /** @type {'connected' | 'connecting' | 'reconnecting' | 'disconnected'} */
        cleanPrev
      );
    }
  }
  return "disconnected";
}
function normalizeDeviceState(raw, prev) {
  if (typeof raw === "string" && raw) {
    return {
      state: raw,
      reason: null,
      canConnect: raw === "active",
      deviceId: prev?.deviceId || null,
      foreignUserId: null,
      minClientVersion: null
    };
  }
  if (raw && typeof raw === "object") {
    const rec = (
      /** @type {Record<string, any>} */
      raw
    );
    const name2 = typeof rec.state === "string" && rec.state ? rec.state : "unpaired";
    return {
      state: name2,
      reason: typeof rec.reason === "string" ? rec.reason : null,
      canConnect: typeof rec.canConnect === "boolean" ? rec.canConnect : name2 === "active",
      deviceId: typeof rec.deviceId === "string" ? rec.deviceId : null,
      foreignUserId: typeof rec.foreignUserId === "string" ? rec.foreignUserId : null,
      minClientVersion: typeof rec.minClientVersion === "string" ? rec.minClientVersion : null
    };
  }
  return prev || {
    state: "unpaired",
    reason: null,
    canConnect: false,
    deviceId: null,
    foreignUserId: null,
    minClientVersion: null
  };
}
function normalizeTrustMode(raw, prev) {
  if (typeof raw === "string" && raw) {
    return {
      mode: raw,
      effectiveMode: raw,
      sealIntact: true,
      tamperDetected: false,
      keychainUnavailable: false,
      lockedToEnforce: false,
      canDowngrade: true,
      canIssueStandingGrant: true,
      reason: null
    };
  }
  if (raw && typeof raw === "object") {
    const rec = (
      /** @type {Record<string, any>} */
      raw
    );
    const mode = typeof rec.mode === "string" && rec.mode ? rec.mode : "enforce";
    const effectiveMode = typeof rec.effectiveMode === "string" && rec.effectiveMode ? rec.effectiveMode : mode;
    const lockedToEnforce = Boolean(rec.lockedToEnforce);
    return {
      mode,
      effectiveMode,
      sealIntact: typeof rec.sealIntact === "boolean" ? rec.sealIntact : true,
      tamperDetected: Boolean(rec.tamperDetected),
      keychainUnavailable: Boolean(rec.keychainUnavailable),
      lockedToEnforce,
      canDowngrade: typeof rec.canDowngrade === "boolean" ? rec.canDowngrade : !lockedToEnforce,
      canIssueStandingGrant: typeof rec.canIssueStandingGrant === "boolean" ? rec.canIssueStandingGrant : !lockedToEnforce,
      reason: typeof rec.reason === "string" ? rec.reason : null
    };
  }
  return prev || {
    mode: "enforce",
    effectiveMode: "enforce",
    sealIntact: true,
    tamperDetected: false,
    keychainUnavailable: false,
    lockedToEnforce: false,
    canDowngrade: true,
    canIssueStandingGrant: true,
    reason: null
  };
}
function deviceStateNameOf(state) {
  const ds = state?.deviceState;
  if (typeof ds === "string" && ds) return ds;
  if (ds && typeof ds.state === "string" && ds.state) return ds.state;
  return "unpaired";
}
function isDeviceBlocked(state) {
  const name2 = deviceStateNameOf(state);
  if (BLOCKED_DEVICE_STATES.has(name2)) return true;
  if (state?.deviceState && typeof state.deviceState === "object" && state.deviceState.canConnect === false) {
    return true;
  }
  return false;
}
function canConsumeCloudShare(state) {
  return canConsumeCloudShareState(state, deviceStateNameOf);
}
function normalizeProviderEntry(item) {
  if (typeof item === "string") {
    const id2 = item.trim();
    return id2 ? { id: id2, name: id2, kind: id2 } : null;
  }
  if (!item || typeof item !== "object") return null;
  const id = String(item.id || item.provider || "").trim();
  if (!id) return null;
  const kind = item.kind ? String(item.kind) : id;
  const name2 = item.name ? String(item.name) : id;
  const startUrl = typeof item.startUrl === "string" ? item.startUrl : void 0;
  return { id, name: name2, kind, ...startUrl ? { startUrl } : {} };
}
function extractAuthProviders(raw) {
  if (!raw) return [];
  const root = typeof raw === "object" && !Array.isArray(raw) && "data" in /** @type {any} */
  raw ? (
    /** @type {any} */
    raw.data
  ) : raw;
  const list = Array.isArray(root) ? root : root?.providers || root?.items || [];
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const item of list) {
    const entry = normalizeProviderEntry(item);
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    out.push(entry);
  }
  return out;
}
function firstNonEmptyString(values, fallback) {
  for (const v of values) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return fallback;
}
function normalizeLedgerEntry(entry, idx) {
  const rec = entry && typeof entry === "object" ? entry : {};
  const id = firstNonEmptyString([String(rec.id || ""), String(rec.entryId || "")], String(idx));
  const kind = firstNonEmptyString([rec.kind, rec.type], "usage");
  const description = firstNonEmptyString([rec.description, rec.note, rec.reason, kind], "");
  const amountCents = nullableFiniteNum(rec.amountCents);
  const createdAtMs = Number.isFinite(Number(rec.createdAtMs)) ? Number(rec.createdAtMs) : null;
  return { id, kind, amountCents, description, createdAtMs };
}
function pickLedgerList(root) {
  for (const cand of [root.ledger, root.items, root.ledgerItems, root.entries]) {
    if (Array.isArray(cand)) return cand;
  }
  return [];
}
function nullableFiniteNum(value) {
  if (value === null || value === void 0 || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}
function nonNegNum(value, fallback = 0) {
  if (value === null || value === void 0 || value === "") return fallback;
  const num = Number(value);
  return Number.isFinite(num) ? Math.max(0, num) : fallback;
}
function normalizeSpaceEntry(space) {
  if (!space || typeof space !== "object") return space;
  const rec = (
    /** @type {Record<string, any>} */
    space
  );
  const rawSize = typeof rec.sandboxMachineSize === "string" ? rec.sandboxMachineSize.trim() : "";
  const sandboxMachineSize = rawSize === "m_2c4g" || rawSize === "s_2c2g" ? rawSize : "s_1c2g";
  return {
    ...rec,
    sandboxMachineSize,
    sandboxConfigAllowed: typeof rec.sandboxConfigAllowed === "boolean" ? rec.sandboxConfigAllowed : null
  };
}
function authContextOf(s) {
  const userId = s?.user?.id || s?.user?.userId || s?.user?.email || "";
  return {
    signedIn: Boolean(s?.signedIn),
    serverOrigin: String(s?.serverOrigin || ""),
    userId: String(userId),
    activeSpaceId: String(s?.activeSpaceId || "")
  };
}
function sameAuthContext(a, b, { checkSpace = true } = {}) {
  if (a.signedIn !== b.signedIn) return false;
  if (a.serverOrigin !== b.serverOrigin) return false;
  if (a.userId !== b.userId) return false;
  if (checkSpace && a.activeSpaceId !== b.activeSpaceId) return false;
  return true;
}
function resolveSubscriptionDefaults(rec, planId) {
  const defaultPlanName = planId === "max" ? "Max" : planId === "pro" ? "Pro" : "Free";
  const allowedMachineSizes = Array.isArray(rec.allowedMachineSizes) ? rec.allowedMachineSizes.filter((s) => typeof s === "string" && VALID_MACHINE_SIZES.has(s)) : planId === "free" ? [] : ["s_1c2g", "m_2c4g"];
  const rawDefaultSize = typeof rec.defaultMachineSize === "string" ? rec.defaultMachineSize.trim() : "";
  const defaultMachineSize = VALID_MACHINE_SIZES.has(rawDefaultSize) ? rawDefaultSize : allowedMachineSizes[0] || null;
  const defaultMaxCreds = planId === "max" ? 500 : planId === "pro" ? 100 : 10;
  return { defaultPlanName, allowedMachineSizes, defaultMachineSize, defaultMaxCreds };
}
function normalizeSubscriptionSummary(raw) {
  if (!raw || typeof raw !== "object") return null;
  const rec = (
    /** @type {Record<string, any>} */
    raw
  );
  const rawPlan = typeof rec.planId === "string" ? rec.planId.trim().toLowerCase() : "free";
  const planId = VALID_PLAN_IDS.has(rawPlan) ? rawPlan : "free";
  const includedComputeMinutes = nonNegNum(rec.includedComputeMinutes, 0);
  const usedComputeMinutes = nonNegNum(rec.usedComputeMinutes, 0);
  const remainingComputeMinutes = rec.remainingComputeMinutes !== void 0 && rec.remainingComputeMinutes !== null ? nonNegNum(rec.remainingComputeMinutes, 0) : Math.max(0, includedComputeMinutes - usedComputeMinutes);
  const { defaultPlanName, allowedMachineSizes, defaultMachineSize, defaultMaxCreds } = resolveSubscriptionDefaults(rec, planId);
  const paidFallback = planId !== "free";
  return {
    subscriptionId: typeof rec.subscriptionId === "string" ? rec.subscriptionId : null,
    ownerUserId: typeof rec.ownerUserId === "string" ? rec.ownerUserId : null,
    planId,
    planName: firstNonEmptyString([rec.planName], defaultPlanName),
    status: firstNonEmptyString([rec.status], "active"),
    billingCycle: firstNonEmptyString([rec.billingCycle], "monthly"),
    source: firstNonEmptyString([rec.source], "default"),
    includedComputeMinutes,
    usedComputeMinutes,
    remainingComputeMinutes,
    currentPeriodStartMs: nullableFiniteNum(rec.currentPeriodStartMs),
    currentPeriodEndMs: nullableFiniteNum(rec.currentPeriodEndMs),
    activeSandboxes: nonNegNum(rec.activeSandboxes, 0),
    maxConcurrentSandboxes: nonNegNum(rec.maxConcurrentSandboxes, 0),
    allowedMachineSizes,
    defaultMachineSize,
    sandboxDiskGb: nonNegNum(rec.sandboxDiskGb, 0),
    bundleStorageGb: nonNegNum(rec.bundleStorageGb, 0),
    allowCloudSandbox: typeof rec.allowCloudSandbox === "boolean" ? rec.allowCloudSandbox : paidFallback,
    allowHandoff: typeof rec.allowHandoff === "boolean" ? rec.allowHandoff : paidFallback,
    allowBundleSync: typeof rec.allowBundleSync === "boolean" ? rec.allowBundleSync : paidFallback,
    maxSyncedCredentials: nonNegNum(rec.maxSyncedCredentials, defaultMaxCreds),
    enforcementEnabled: Boolean(rec.enforcementEnabled),
    paidBillingEnabled: typeof rec.paidBillingEnabled === "boolean" ? rec.paidBillingEnabled : true
  };
}
function billingAccount(root) {
  if (root.ok === false || root.enabled === false || root.account === null) return null;
  const account = root.account && typeof root.account === "object" ? root.account : root;
  return account.balanceCents == null && account.balance == null && !root.subscription && !account.subscription ? null : account;
}
function normalizeBillingSummary(raw) {
  if (!raw || typeof raw !== "object") return null;
  const root = (
    /** @type {Record<string, any>} */
    "data" in raw && raw.data && typeof raw.data === "object" ? raw.data : raw
  );
  const account = billingAccount(root);
  if (!account) return null;
  const currency = firstNonEmptyString([account.currency], "USD").toUpperCase();
  const status = firstNonEmptyString([account.status], "");
  const subscription = normalizeSubscriptionSummary(root.subscription ?? account.subscription ?? null);
  return {
    loaded: true,
    ownerUserId: account.ownerUserId || subscription?.ownerUserId || null,
    balanceCents: nullableFiniteNum(account.balanceCents ?? account.balance),
    currency,
    quotaLimitCents: account.quotaLimitCents === null ? null : nullableFiniteNum(account.quotaLimitCents ?? account.quotaCents) ?? void 0,
    usedThisPeriodCents: nullableFiniteNum(account.usedThisPeriodCents ?? account.usedCents),
    status,
    subscription,
    ledger: pickLedgerList(root).map(normalizeLedgerEntry)
  };
}
function normalizeLinkedServerEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  const rec = (
    /** @type {Record<string, any>} */
    raw
  );
  const id = typeof rec.id === "string" ? rec.id.trim() : "";
  const name2 = typeof rec.name === "string" ? rec.name.trim() : "";
  const serverOrigin = typeof rec.serverOrigin === "string" ? rec.serverOrigin.trim().replace(/\/+$/, "") : "";
  const oidcClientId = typeof rec.oidcClientId === "string" ? rec.oidcClientId.trim() : "";
  const redirectUri = typeof rec.redirectUri === "string" ? rec.redirectUri.trim() : "";
  if (!id || !name2 || !serverOrigin || !oidcClientId || !redirectUri) return null;
  const rawProvider = typeof rec.oidcProviderId === "string" && rec.oidcProviderId.trim() ? rec.oidcProviderId.trim() : "wisle";
  const oidcProviderId = OIDC_PROVIDER_ID_RE.test(rawProvider) ? rawProvider : "wisle";
  return {
    id,
    name: name2,
    serverOrigin,
    serverId: typeof rec.serverId === "string" && rec.serverId.trim() ? rec.serverId.trim() : null,
    oidcProviderId,
    oidcClientId,
    redirectUri,
    allowAnyWisleUser: Boolean(rec.allowAnyWisleUser),
    createdAtMs: nonNegNum(rec.createdAtMs, 0),
    updatedAtMs: nonNegNum(rec.updatedAtMs, 0),
    lastUsedAtMs: nullableFiniteNum(rec.lastUsedAtMs)
  };
}
function normalizeLinkedServersPayload(raw) {
  if (!raw || typeof raw !== "object") return null;
  const root = (
    /** @type {Record<string, any>} */
    "data" in raw && raw.data && typeof raw.data === "object" ? raw.data : raw
  );
  if (root.ok === false) return null;
  if (!Array.isArray(root.servers)) return null;
  return {
    enabled: Boolean(root.enabled),
    oidcIssuer: typeof root.oidcIssuer === "string" ? root.oidcIssuer.trim().replace(/\/+$/, "") : "",
    cached: Boolean(root.cached),
    servers: root.servers.map(normalizeLinkedServerEntry).filter(Boolean)
  };
}
function createEmptyCloudState() {
  return {
    available: false,
    loaded: false,
    signedIn: false,
    signInPending: false,
    authorizeUrl: null,
    officialAvailable: false,
    serverOrigin: "",
    serverMode: "self-hosted",
    serverInfo: null,
    authProviders: [],
    user: null,
    activeSpaceId: "",
    accountHubSpaceId: "",
    machineId: "",
    spaces: [],
    deviceState: normalizeDeviceState("unpaired"),
    cloudShare: normalizeCloudShareState(null),
    profileSync: null,
    trustMode: normalizeTrustMode("enforce"),
    standingGrants: [],
    tunnelConnected: false,
    tunnelState: "disconnected",
    tunnelError: "",
    tunnelReconnectAttempt: 0,
    activeTunnelTasks: [],
    proxyBaseUrl: null,
    localDevices: [],
    serverDevices: [],
    devices: [],
    syncedCredentials: [],
    routingPolicy: { tierOrder: [...DEFAULT_ROUTING_POLICY.tierOrder], blockServerFallback: false },
    billingSummary: null,
    billingStatus: "unknown",
    linkedServers: [],
    linkedServersEnabled: false,
    linkedServersCached: false,
    linkedServersIssuer: "",
    lastLinkedServerSecret: null,
    lastBundleMigration: null,
    sessionExpired: false,
    sessionExpiredReason: "",
    subscriptionSyncVersion: 0,
    executionTarget: "local",
    targetDeviceId: "",
    sessionTargets: {},
    sessionTargetMeta: {},
    busy: false,
    error: "",
    notice: ""
  };
}
var CLOUD_ERROR_PATTERNS = [
  [/SPACE_NOT_FOUND|selected space is no longer available/i, "error.spaceNotFound"],
  [/SERVER_ORIGIN_REQUIRED|Please.*serverOrigin|填写服务器地址/i, "error.serverOriginRequired"],
  [/OAUTH_CANCELLED|OAuth PKCE (manager disposed|flow cancelled)|OAuth sign-in cancelled|Sign-in superseded/i, ""],
  [/OAUTH_TIMEOUT|OAuth PKCE login timed out/i, "error.oauthTimeout"],
  [/OAUTH_UNAVAILABLE/i, "error.oauthUnavailable"],
  [/OFFICIAL_CLOUD_UNAVAILABLE/i, "error.officialCloudUnavailable"],
  [/SERVER_UNREACHABLE|fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|timeout|aborted/i, "error.serverUnreachable"],
  [/AUTH_INVALID_CREDENTIALS|Invalid credentials/i, "error.invalidCredentials"],
  [/AUTH_SESSION_EXPIRED|INVALID_REFRESH_TOKEN|REFRESH_TOKEN_REVOKED|AUTH_REFRESH_TOKEN_INVALID|AUTH_REFRESH_TOKEN_EXPIRED/i, "error.sessionExpired"],
  [/USER_ALREADY_EXISTS|already exists|already registered/i, "error.userAlreadyExists"],
  [/VALIDATION_ERROR.*(http|origin|url)/i, "error.invalidServerUrl"],
  [/^SUBSCRIPTION_REQUIRED(?::\s*)?$/i, "error.subscriptionRequired"],
  [/^PLAN_LIMIT_EXCEEDED(?::\s*)?$/i, "error.planLimitExceeded"],
  [/KEYCHAIN_UNAVAILABLE/i, "error.keychainUnavailable"],
  [/CONFIRMATION_REQUIRED/i, "error.confirmationRequired"],
  [/DEVICE_FOREIGN/i, "error.deviceForeign"]
];
function formatCloudErrorMessage(raw, locale) {
  if (raw && typeof raw === "object" && "code" in raw && /** @type {any} */
  raw.code === "OAUTH_CANCELLED") {
    return "";
  }
  const msg = raw instanceof Error ? raw.message : String(raw || "").trim();
  if (!msg) return "";
  const activeLocale = locale || getActiveCloudLocale();
  for (const [pattern, key] of CLOUD_ERROR_PATTERNS) {
    if (
      /** @type {RegExp} */
      pattern.test(msg)
    ) {
      return key ? translateCloud(
        activeLocale,
        /** @type {string} */
        key
      ) : "";
    }
  }
  return msg.replace(/^[A-Z][A-Z0-9_]+:\s*/, "");
}
function resolveCloudBridge(explicitBridge) {
  if (explicitBridge && typeof explicitBridge.getState === "function") {
    return explicitBridge;
  }
  const win = typeof globalThis !== "undefined" ? (
    /** @type {any} */
    globalThis.window || globalThis
  ) : null;
  const candidate = win?.shell?.cloud || win?.dshDesktop?.shell?.cloud || null;
  if (candidate && typeof candidate.getState === "function") {
    return candidate;
  }
  return null;
}
function routingPresetOf(policy) {
  if (policy && typeof policy === "object") {
    const rec = (
      /** @type {{ tierOrder?: unknown, order?: unknown, blockServerFallback?: unknown }} */
      policy
    );
    const list = Array.isArray(rec.tierOrder) ? rec.tierOrder : Array.isArray(rec.order) ? rec.order : null;
    if (list) {
      if (list[0] === "personal" && rec.blockServerFallback === true) return "personal-no-fallback";
      if (list[0] === "space") return "space-first";
      if (list[0] === "server_default" || list[0] === "server-default") return "server-first";
    }
  }
  return "personal-first";
}
function buildRoutingPolicy(preset) {
  if (preset === "space-first") {
    return { tierOrder: ["space", "personal", "server_default"], blockServerFallback: false };
  }
  if (preset === "server-first") {
    return { tierOrder: ["server_default", "personal", "space"], blockServerFallback: false };
  }
  if (preset === "personal-no-fallback") {
    return { tierOrder: ["personal", "space", "server_default"], blockServerFallback: true };
  }
  return { tierOrder: ["personal", "space", "server_default"], blockServerFallback: false };
}
function normalizeExecutionTarget(target) {
  return EXECUTION_TARGETS.includes(target) ? target : "local";
}
function deviceKeyOf(dev) {
  if (!dev || typeof dev !== "object") return "";
  return dev.deviceId || dev.id || "";
}
function mergeDeviceEntry(prev, loc, id) {
  return {
    ...prev || {},
    ...loc,
    ...prev?.status !== void 0 ? { status: prev.status } : {},
    ...prev?.online !== void 0 ? { online: prev.online } : {},
    ...prev?.activeJobs !== void 0 ? { activeJobs: prev.activeJobs } : {},
    ...Array.isArray(prev?.capabilities) && prev.capabilities.length > 0 ? { capabilities: prev.capabilities } : {},
    name: prev?.name || loc.name || id,
    platform: prev?.platform || loc.platform
  };
}
function mergeDevicesResponse(devRes) {
  if (Array.isArray(devRes)) {
    const normalized = devRes.map((dev) => dev && typeof dev === "object" ? (0, import_device_status.enrichDeviceWithPresence)(dev) : dev);
    return { localDevices: [], serverDevices: normalized, merged: normalized };
  }
  if (!devRes || typeof devRes !== "object") {
    return { localDevices: [], serverDevices: [], merged: [] };
  }
  const rawLocal = Array.isArray(devRes.localDevices) ? devRes.localDevices : [];
  const serverDevices = (Array.isArray(devRes.serverDevices) ? devRes.serverDevices : Array.isArray(devRes.devices) ? devRes.devices : []).map((dev) => dev && typeof dev === "object" ? (0, import_device_status.enrichDeviceWithPresence)(dev) : dev);
  const localDevices = rawLocal.map((dev) => dev && typeof dev === "object" ? (0, import_device_status.enrichDeviceWithPresence)(dev) : dev);
  const byId = /* @__PURE__ */ new Map();
  for (const srv of serverDevices) {
    const id = deviceKeyOf(srv);
    if (id) byId.set(id, { ...srv });
  }
  for (const loc of rawLocal) {
    const id = deviceKeyOf(loc);
    if (id) byId.set(id, (0, import_device_status.enrichDeviceWithPresence)(mergeDeviceEntry(byId.get(id), loc, id)));
  }
  const merged = byId.size > 0 ? Array.from(byId.values()) : [...serverDevices, ...localDevices];
  return { localDevices, serverDevices, merged };
}
function getRoutableRemoteDevices(state) {
  if (!state || !state.signedIn) return [];
  const currentDeviceId = String(state.deviceState?.deviceId || "").trim();
  const serverDevices = Array.isArray(state.serverDevices) ? state.serverDevices : [];
  return serverDevices.filter((dev) => {
    if (!dev || dev.isCurrent || dev.current || dev.spaceId && dev.spaceId !== state.activeSpaceId) return false;
    if ((0, import_device_status.decodeDevicePresence)(dev).revoked) return false;
    const devId = deviceKeyOf(dev);
    if (!devId) return false;
    if (currentDeviceId && devId === currentDeviceId) return false;
    return true;
  });
}
function resolvePendingAuthPatch(prev, src, signedIn) {
  const signInPending = typeof src.signInPending === "boolean" ? src.signInPending : signedIn ? false : prev.signInPending;
  let authorizeUrl = null;
  if (signInPending) {
    if (typeof src.authorizeUrl === "string" && src.authorizeUrl.trim()) {
      authorizeUrl = src.authorizeUrl.trim();
    } else if (src.authorizeUrl !== null) {
      authorizeUrl = prev.authorizeUrl;
    }
  }
  return { signInPending, authorizeUrl };
}
function resolveTunnelPatch(prev, src, signedIn) {
  const tunnelConnected = typeof src.tunnelConnected === "boolean" ? src.tunnelConnected : signedIn ? Boolean(prev.tunnelConnected) : false;
  if (!signedIn) {
    return { tunnelConnected: false, tunnelState: "disconnected", tunnelError: "", tunnelReconnectAttempt: 0 };
  }
  const tunnelState = src.tunnelState !== void 0 ? normalizeTunnelState(src.tunnelState, tunnelConnected, prev.tunnelState) : typeof src.tunnelConnected === "boolean" ? src.tunnelConnected ? "connected" : "disconnected" : normalizeTunnelState(prev.tunnelState, tunnelConnected, "disconnected");
  const tunnelError = typeof src.tunnelError === "string" ? src.tunnelError.trim() : src.tunnelError === null || tunnelState === "connected" ? "" : String(prev.tunnelError || "");
  const prevAttempt = Number.isFinite(prev.tunnelReconnectAttempt) ? Math.max(0, Math.floor(prev.tunnelReconnectAttempt)) : 0;
  const tunnelReconnectAttempt = typeof src.tunnelReconnectAttempt === "number" && Number.isFinite(src.tunnelReconnectAttempt) ? Math.max(0, Math.floor(src.tunnelReconnectAttempt)) : tunnelState === "connected" ? 0 : prevAttempt;
  return { tunnelConnected, tunnelState, tunnelError, tunnelReconnectAttempt };
}
function resolveIdentityMachineId(prev, src, signedIn) {
  const share = pickRawCloudShare(src);
  const fromSrc = firstNonEmptyString([src.machineId, share?.machineId, src.deviceState?.machineId], "");
  return fromSrc || (signedIn ? String(prev.machineId || "") : "");
}
function resolveSignedInSpaceIds(prev, src, signedIn) {
  if (!signedIn) return { activeSpaceId: "", accountHubSpaceId: "" };
  const activeRaw = src.activeSpaceId === void 0 ? prev.activeSpaceId : src.activeSpaceId;
  const hubRaw = src.accountHubSpaceId !== void 0 ? src.accountHubSpaceId : src.user?.accountHubSpaceId ?? prev.accountHubSpaceId;
  return { activeSpaceId: String(activeRaw || ""), accountHubSpaceId: String(hubRaw || "") };
}
function resolveIdentityPatch(prev, src, signedIn) {
  const spaces = Array.isArray(src.spaces) ? src.spaces.map(normalizeSpaceEntry) : signedIn ? (prev.spaces || []).map(normalizeSpaceEntry) : [];
  const { activeSpaceId, accountHubSpaceId } = resolveSignedInSpaceIds(prev, src, signedIn);
  const deviceState = src.deviceState !== void 0 ? normalizeDeviceState(src.deviceState, prev.deviceState) : signedIn ? prev.deviceState : normalizeDeviceState("signed-out");
  const cloudShare = signedIn ? normalizeCloudShareState(pickRawCloudShare(src), prev.cloudShare) : normalizeCloudShareState(null);
  const allowedTaskSpaces = new Set([activeSpaceId, accountHubSpaceId].filter(Boolean));
  const activeTunnelTasks = signedIn && Array.isArray(src.activeTunnelTasks) ? src.activeTunnelTasks.filter((task) => !task?.spaceId || allowedTaskSpaces.has(task.spaceId)) : [];
  return {
    user: src.user !== void 0 ? src.user : signedIn ? prev.user : null,
    activeSpaceId,
    accountHubSpaceId,
    machineId: resolveIdentityMachineId(prev, src, signedIn),
    spaces,
    deviceState,
    cloudShare,
    ...resolveTunnelPatch(prev, src, signedIn),
    activeTunnelTasks
  };
}
function resetContextSwitchCaches(next, { preserveSpaceId = "" } = {}) {
  partitionContextSwitchCaches(next, { preserveSpaceId, buildRoutingPolicy });
}
function resolveSessionExpiryPatch(prev, src, signedIn) {
  const sessionExpired = typeof src.sessionExpired === "boolean" ? src.sessionExpired : signedIn ? false : Boolean(prev.sessionExpired);
  const sessionExpiredReason = typeof src.sessionExpiredReason === "string" ? src.sessionExpiredReason : signedIn || src.sessionExpired === false ? "" : String(prev.sessionExpiredReason || "");
  const subscriptionSyncVersion = Number.isFinite(src.subscriptionSyncVersion) ? src.subscriptionSyncVersion : Number.isFinite(prev.subscriptionSyncVersion) ? prev.subscriptionSyncVersion : 0;
  return { sessionExpired, sessionExpiredReason, subscriptionSyncVersion };
}
function applyContextSwitchIfNeeded(prev, next, src) {
  const prevCtx = authContextOf(prev);
  const nextCtx = authContextOf(next);
  if (!prevCtx.signedIn || sameAuthContext(prevCtx, nextCtx)) return;
  const sameAccount = sameAuthContext(prevCtx, nextCtx, { checkSpace: false });
  resetContextSwitchCaches(next, { preserveSpaceId: sameAccount ? resolveVerifiedAccountHubSpaceId(next) : "" });
  if (!Array.isArray(src.standingGrants)) next.standingGrants = [];
  if (!src.deviceState) next.deviceState = normalizeDeviceState("unpaired");
  if (!sameAccount) resetAccountSwitchFields(next);
}
function mergeCloudState(prev, raw) {
  if (!raw || typeof raw !== "object") return prev;
  const src = (
    /** @type {Record<string, any>} */
    raw
  );
  const signedIn = Boolean(src.signedIn);
  const proxyRaw = typeof src.proxyBaseUrl === "string" ? src.proxyBaseUrl.trim() : "";
  const serverMode = src.serverMode === "self-hosted" || src.serverMode === "official" ? src.serverMode : prev.serverMode;
  const next = {
    ...prev,
    authProviders: src.serverOrigin !== void 0 && prev.serverOrigin !== src.serverOrigin ? [] : prev.authProviders,
    available: true,
    loaded: true,
    signedIn,
    ...resolvePendingAuthPatch(prev, src, signedIn),
    officialAvailable: typeof src.officialAvailable === "boolean" ? src.officialAvailable : prev.officialAvailable,
    serverOrigin: typeof src.serverOrigin === "string" ? src.serverOrigin : prev.serverOrigin,
    serverMode,
    serverInfo: src.serverInfo !== void 0 ? src.serverInfo : prev.serverInfo,
    ...resolveIdentityPatch(prev, src, signedIn),
    trustMode: src.trustMode !== void 0 ? normalizeTrustMode(src.trustMode, prev.trustMode) : prev.trustMode,
    standingGrants: Array.isArray(src.standingGrants) ? src.standingGrants : prev.standingGrants,
    proxyBaseUrl: proxyRaw || null,
    ...resolveSessionExpiryPatch(prev, src, signedIn)
  };
  if (!next.signedIn) {
    resetSignedOutStateFields(next, buildRoutingPolicy);
  } else {
    applyContextSwitchIfNeeded(prev, next, src);
  }
  return next;
}

// vendor/dsh-cloud/client-src/cloud-store-oauth.js
function extractResultErrorMessage(method, result) {
  const rawMsg = typeof result?.error === "string" ? result.error : result?.error?.message || translateCloud(getActiveCloudLocale(), "error.operationFailed");
  return formatCloudErrorMessage(rawMsg);
}
function formatFailureText(method, res, err) {
  const fallback = translateCloud(getActiveCloudLocale(), "error.operationFailed");
  if (err !== void 0) {
    return formatCloudErrorMessage(err) || fallback;
  }
  return extractResultErrorMessage(method, res) || fallback;
}
function isFailedBridgeResult(result) {
  return Boolean(result && typeof result === "object" && result.ok === false);
}
function createCloudOAuthController(ctx) {
  const {
    bridge,
    isDisposed,
    getState,
    setState,
    epochs,
    getOAuthPhase,
    setOAuthPhase,
    computeBusy,
    refreshDetails
  } = ctx;
  const applyOAuthFailure = (message, rawResult) => {
    if (getOAuthPhase() === "cancelling" && !message) {
      return { ok: false, cancelled: true };
    }
    setOAuthPhase("idle");
    setState((prev) => ({
      ...prev,
      busy: computeBusy(),
      signInPending: false,
      authorizeUrl: null,
      ...message ? { error: message } : {}
    }));
    if (rawResult !== void 0) {
      return { ok: false, error: message, raw: rawResult };
    }
    return message ? { ok: false, error: message } : { ok: false, cancelled: true };
  };
  const runOAuthSignIn = async (method, args = []) => {
    if (isDisposed() || !bridge || typeof bridge[method] !== "function") {
      return { ok: false, error: translateCloud(getActiveCloudLocale(), "error.operationUnavailable") };
    }
    const opGen = ++epochs.authOpGen;
    setOAuthPhase("starting");
    setState((prev) => ({ ...prev, busy: computeBusy(), error: "", notice: "" }));
    try {
      const result = await bridge[method](...args);
      if (isDisposed() || opGen !== epochs.authOpGen) return { ok: false, cancelled: true };
      if (isFailedBridgeResult(result)) {
        return applyOAuthFailure(extractResultErrorMessage(method, result), result);
      }
      setOAuthPhase("idle");
      await refreshDetails();
      if (opGen === epochs.authOpGen) {
        setState((prev) => ({ ...prev, busy: computeBusy() }));
      }
      return result == null ? { ok: true } : { ok: true, result };
    } catch (err) {
      if (isDisposed() || opGen !== epochs.authOpGen) return { ok: false, cancelled: true };
      return applyOAuthFailure(formatCloudErrorMessage(err), void 0);
    }
  };
  const cancelSignIn = async () => {
    if (isDisposed()) return { ok: false, error: "store disposed" };
    if (getOAuthPhase() === "cancelling") return { ok: true };
    if (!bridge || typeof bridge.cancelSignIn !== "function") {
      epochs.authOpGen += 1;
      setOAuthPhase("idle");
      setState((prev) => ({ ...prev, busy: computeBusy(), signInPending: false, authorizeUrl: null, error: "" }));
      await refreshDetails();
      return { ok: true };
    }
    const cancelGen = epochs.authOpGen;
    setOAuthPhase("cancelling");
    setState((prev) => ({ ...prev, busy: computeBusy(), error: "", notice: "" }));
    let cancelRes = null;
    let cancelErr = (
      /** @type {unknown} */
      void 0
    );
    try {
      cancelRes = await bridge.cancelSignIn();
    } catch (err) {
      cancelErr = err;
    }
    if (isDisposed()) return { ok: false, error: "store disposed" };
    if (epochs.authOpGen !== cancelGen) {
      if (getOAuthPhase() === "cancelling") setOAuthPhase("idle");
      return cancelErr !== void 0 || cancelRes?.ok === false ? { ok: false, error: formatFailureText("cancelSignIn", cancelRes, cancelErr) } : { ok: true };
    }
    if (cancelErr !== void 0 || cancelRes?.ok === false) {
      const message = formatFailureText("cancelSignIn", cancelRes, cancelErr);
      setOAuthPhase(getState().signInPending ? "waiting" : "idle");
      setState((prev) => ({ ...prev, busy: computeBusy(), error: message }));
      await refreshDetails();
      return { ok: false, error: message };
    }
    epochs.authOpGen += 1;
    setOAuthPhase("idle");
    setState((prev) => ({ ...prev, busy: computeBusy(), signInPending: false, authorizeUrl: null, error: "" }));
    await refreshDetails();
    return { ok: true };
  };
  const listAuthProviders = async (opts) => {
    if (isDisposed() || !bridge || typeof bridge.listAuthProviders !== "function") {
      return { ok: false, providers: [] };
    }
    try {
      const origin = opts?.serverOrigin || getState().serverOrigin;
      const res = await bridge.listAuthProviders(opts);
      if (isDisposed()) return { ok: false, providers: [] };
      const providers = extractAuthProviders(res);
      if (origin === getState().serverOrigin) {
        setState((prev) => ({ ...prev, authProviders: providers }));
      }
      return { ok: true, providers };
    } catch {
      return { ok: false, providers: [] };
    }
  };
  return {
    applyOAuthFailure,
    runOAuthSignIn,
    cancelSignIn,
    listAuthProviders
  };
}

// vendor/dsh-cloud/client-src/cloud-store-sync.js
var AUTH_OVERRIDE_METHODS = /* @__PURE__ */ new Set(["setServer", "signInPassword", "signOut"]);
function applySignedInResponses(base, devRes, credRes, billRes, linkedRes) {
  let updated = base;
  if (devRes) {
    const { localDevices, serverDevices, merged } = mergeDevicesResponse(devRes);
    updated = { ...updated, localDevices, serverDevices, devices: merged };
  }
  if (credRes) {
    const items = credRes.items || credRes.credentials || (Array.isArray(credRes) ? credRes : null);
    if (Array.isArray(items)) updated = { ...updated, syncedCredentials: items };
    if (credRes.routingPolicy) updated = { ...updated, routingPolicy: credRes.routingPolicy };
  }
  const normalizedLinked = normalizeLinkedServersPayload(linkedRes);
  if (normalizedLinked) {
    updated = {
      ...updated,
      linkedServers: normalizedLinked.servers,
      linkedServersEnabled: normalizedLinked.enabled,
      linkedServersCached: normalizedLinked.cached,
      linkedServersIssuer: normalizedLinked.oidcIssuer
    };
  }
  return billRes === void 0 ? updated : { ...updated, ...billingState(billRes) };
}
function billingState(result) {
  const billingSummary = normalizeBillingSummary(result);
  if (billingSummary) return { billingSummary, billingStatus: "ready" };
  const disabled = result?.enabled === false || result?.code === "BILLING_DISABLED" || result?.error?.code === "BILLING_DISABLED";
  return { billingSummary: null, billingStatus: disabled ? "disabled" : "unknown" };
}
function resolveBillingOpts(opts, activeSpaceId) {
  if (opts?.spaceId) return opts;
  return activeSpaceId ? { ...opts || {}, spaceId: activeSpaceId } : opts;
}
function extractProfileSnapshot(res) {
  if (!res || typeof res !== "object") return null;
  if (res.state && typeof res.state === "object") return res.state;
  return "signedIn" in res ? res : null;
}
function createCloudSyncController(ctx) {
  const {
    bridge,
    now,
    profileSyncCooldownMs,
    isDisposed,
    getState,
    setState,
    epochs,
    getOAuthPhase,
    setOAuthPhase,
    computeBusy,
    bumpScopedEpochs
  } = ctx;
  let lastProfileSyncAtMs = 0;
  let inFlightProfileSync = null;
  const syncExternalSnapshot = (raw) => {
    if (isDisposed()) return getState();
    const current = getState();
    const prevCtx = authContextOf(current);
    const merged = mergeCloudState(current, raw);
    if (merged === current) return current;
    if (!sameAuthContext(prevCtx, authContextOf(merged))) {
      bumpScopedEpochs();
    }
    const phase = getOAuthPhase();
    if (phase === "cancelling") {
      const held = {
        ...merged,
        signInPending: current.signInPending,
        authorizeUrl: current.authorizeUrl,
        busy: computeBusy()
      };
      setState(() => held);
      return held;
    }
    if (merged.signInPending && (phase === "starting" || phase === "idle")) {
      setOAuthPhase("waiting");
    } else if (!merged.signInPending && phase === "waiting") {
      setOAuthPhase("idle");
    }
    const synced = { ...merged, busy: computeBusy() };
    setState(() => synced);
    return synced;
  };
  const commitLinkedServersAsync = (linkedPromise, detailCtx, lGen) => {
    if (!linkedPromise || typeof linkedPromise.then !== "function") return;
    void linkedPromise.then((linkedRes) => {
      if (isDisposed() || lGen !== epochs.linkedServersGen || !sameAuthContext(detailCtx, authContextOf(getState()), { checkSpace: false })) {
        return;
      }
      setState((prev) => applySignedInResponses(prev, null, null, void 0, linkedRes));
    });
  };
  const refreshSignedInDetails = async (immediateState, detailCtx, gen) => {
    const arg = immediateState.activeSpaceId ? { spaceId: immediateState.activeSpaceId } : void 0;
    const devicesSpaceId = resolveVerifiedAccountHubSpaceId(immediateState) || immediateState.activeSpaceId;
    const devicesArg = devicesSpaceId ? { spaceId: devicesSpaceId } : void 0;
    const call = (fn) => typeof fn === "function" ? fn(arg).catch(() => null) : null;
    const callNoArg = (fn) => typeof fn === "function" ? fn().catch(() => null) : null;
    const bGen = ++epochs.billingGen;
    const lGen = ++epochs.linkedServersGen;
    const linkedPromise = callNoArg(bridge.listLinkedServers);
    const billingCapabilityDisabled = immediateState.serverInfo?.capabilities?.billing === false;
    const [devRes, credRes, billRes] = await Promise.all([
      typeof bridge.listDevices === "function" ? bridge.listDevices(devicesArg).catch(() => null) : null,
      call(bridge.listSyncedCredentials),
      billingCapabilityDisabled ? Promise.resolve({ ok: false, enabled: false, code: "BILLING_DISABLED" }) : typeof bridge.getBillingSummary === "function" ? bridge.getBillingSummary(arg).catch((err) => ({ ok: false, code: err?.code })) : null
    ]);
    if (isDisposed() || gen !== epochs.refreshGen || !sameAuthContext(detailCtx, authContextOf(getState()))) return;
    const linkedPending = /* @__PURE__ */ Symbol("linked-pending");
    const settledLinked = await Promise.race([linkedPromise, Promise.resolve(linkedPending)]);
    if (isDisposed() || gen !== epochs.refreshGen || !sameAuthContext(detailCtx, authContextOf(getState()))) return;
    const effectiveBillRes = bGen === epochs.billingGen ? billRes : void 0;
    if (settledLinked !== linkedPending) {
      const effectiveLinkedRes = lGen === epochs.linkedServersGen ? settledLinked : null;
      setState((prev) => applySignedInResponses(prev, devRes, credRes, effectiveBillRes, effectiveLinkedRes));
      return;
    }
    setState((prev) => applySignedInResponses(prev, devRes, credRes, effectiveBillRes, null));
    commitLinkedServersAsync(linkedPromise, detailCtx, lGen);
  };
  const refreshSignedOutProviders = async (immediateState, detailCtx, gen) => {
    if (typeof bridge.listAuthProviders !== "function") return;
    const opts = immediateState.serverOrigin ? { serverOrigin: immediateState.serverOrigin } : void 0;
    const provRes = await bridge.listAuthProviders(opts).catch(() => null);
    if (isDisposed() || gen !== epochs.refreshGen || !sameAuthContext(detailCtx, authContextOf(getState()), { checkSpace: false })) {
      return;
    }
    if (provRes) {
      setState((prev) => ({ ...prev, authProviders: extractAuthProviders(provRes) }));
    }
  };
  const refreshDetails = async () => {
    if (!bridge || isDisposed()) return getState();
    const gen = ++epochs.refreshGen;
    try {
      const nextRaw = await bridge.getState();
      if (isDisposed() || gen !== epochs.refreshGen) return getState();
      const immediateState = syncExternalSnapshot(nextRaw);
      const detailCtx = authContextOf(immediateState);
      if (immediateState.signedIn) {
        await refreshSignedInDetails(immediateState, detailCtx, gen);
      } else {
        await refreshSignedOutProviders(immediateState, detailCtx, gen);
      }
      return getState();
    } catch (err) {
      if (isDisposed() || gen !== epochs.refreshGen) return getState();
      const message = formatCloudErrorMessage(err);
      setState((prev) => ({ ...prev, error: message }));
      return getState();
    }
  };
  const makeStaleChecker = (startCtx, callOpts) => {
    const requireSameSession = Boolean(callOpts.requireSameSession);
    const requireSameSpace = Boolean(callOpts.requireSameSpace);
    return () => {
      if (typeof callOpts.isCurrentEpoch === "function" && !callOpts.isCurrentEpoch()) return true;
      return requireSameSession && !sameAuthContext(startCtx, authContextOf(getState()), { checkSpace: requireSameSpace });
    };
  };
  const executeBridgeInvocation = async (method, args, onSuccess, isStaleCall) => {
    try {
      const result = await bridge[method](...args);
      if (isDisposed()) return { disposed: true, stale: false, nextError: null, outcome: { ok: false, error: "store disposed" } };
      if (isStaleCall()) return { disposed: false, stale: true, nextError: null, outcome: { ok: false, stale: true, error: "" } };
      if (isFailedBridgeResult(result)) {
        const nextError = extractResultErrorMessage(method, result);
        return { disposed: false, stale: false, nextError, outcome: { ok: false, error: nextError, raw: result } };
      }
      if (onSuccess) onSuccess(result);
      await refreshDetails();
      if (isDisposed()) return { disposed: true, stale: false, nextError: null, outcome: { ok: false, error: "store disposed" } };
      if (isStaleCall()) return { disposed: false, stale: true, nextError: null, outcome: { ok: false, stale: true, error: "" } };
      return { disposed: false, stale: false, nextError: null, outcome: result == null ? { ok: true } : { ok: true, result } };
    } catch (err) {
      if (isDisposed()) return { disposed: true, stale: false, nextError: null, outcome: { ok: false, error: "store disposed" } };
      if (isStaleCall()) return { disposed: false, stale: true, nextError: null, outcome: { ok: false, stale: true, error: "" } };
      const nextError = formatCloudErrorMessage(err);
      return { disposed: false, stale: false, nextError, outcome: { ok: false, error: nextError } };
    }
  };
  const runBridgeCall = async (method, args = [], onSuccess, onFailure, callOpts = {}) => {
    if (isDisposed() || !bridge || typeof bridge[method] !== "function") {
      return { ok: false, error: translateCloud(getActiveCloudLocale(), "error.operationUnavailable") };
    }
    const isStaleCall = makeStaleChecker(authContextOf(getState()), callOpts);
    if (AUTH_OVERRIDE_METHODS.has(method)) {
      epochs.authOpGen += 1;
      if (getOAuthPhase() !== "cancelling") setOAuthPhase("idle");
    }
    epochs.pendingBridgeCalls += 1;
    setState((prev) => ({ ...prev, busy: computeBusy(), error: "", notice: "" }));
    let result;
    try {
      result = await executeBridgeInvocation(method, args, onSuccess, isStaleCall);
    } finally {
      epochs.pendingBridgeCalls = Math.max(0, epochs.pendingBridgeCalls - 1);
    }
    if (result.disposed) return result.outcome;
    if (result.stale) {
      setState((prev) => ({ ...prev, busy: computeBusy() }));
      return result.outcome;
    }
    if (result.nextError && onFailure) onFailure(result.nextError);
    setState((prev) => ({
      ...prev,
      busy: computeBusy(),
      ...result.nextError !== null ? { error: result.nextError } : {}
    }));
    return result.outcome;
  };
  const listLinkedServers = async () => {
    if (isDisposed() || !bridge || typeof bridge.listLinkedServers !== "function") {
      return { ok: false, error: translateCloud(getActiveCloudLocale(), "error.operationUnavailable") };
    }
    const reqId = ++epochs.linkedServersGen;
    const startCtx = authContextOf(getState());
    try {
      const res = await bridge.listLinkedServers();
      if (isDisposed()) return { ok: false, error: "store disposed" };
      if (reqId !== epochs.linkedServersGen || !sameAuthContext(startCtx, authContextOf(getState()), { checkSpace: false })) {
        return { ok: false, stale: true, error: "" };
      }
      const parsed = normalizeLinkedServersPayload(res);
      if (!parsed) {
        return { ok: false, error: extractResultErrorMessage("listLinkedServers", res) };
      }
      setState((prev) => ({
        ...prev,
        linkedServers: parsed.servers,
        linkedServersEnabled: parsed.enabled,
        linkedServersCached: parsed.cached,
        linkedServersIssuer: parsed.oidcIssuer
      }));
      return { ok: true, ...parsed };
    } catch (err) {
      return { ok: false, error: formatCloudErrorMessage(err) };
    }
  };
  const applyLinkedSecretReceipt = (res) => {
    const server = normalizeLinkedServerEntry(res?.server);
    if (!server) return;
    epochs.linkedServersGen += 1;
    const snippet = typeof res?.oidcEnvSnippet === "string" ? res.oidcEnvSnippet : "";
    const secret = typeof res?.oidcClientSecret === "string" ? res.oidcClientSecret : "";
    const issuer = typeof res?.oidcIssuer === "string" ? res.oidcIssuer : "";
    setState((prev) => ({
      ...prev,
      linkedServers: [...(prev.linkedServers || []).filter((s) => s.id !== server.id), server],
      ...issuer ? { linkedServersIssuer: issuer } : {},
      lastLinkedServerSecret: secret || snippet ? { server, oidcClientSecret: secret, oidcIssuer: issuer, oidcEnvSnippet: snippet } : prev.lastLinkedServerSecret
    }));
  };
  const getBillingSummary = async (opts) => {
    if (isDisposed() || !bridge || typeof bridge.getBillingSummary !== "function") {
      return { ok: false, error: translateCloud(getActiveCloudLocale(), "error.operationUnavailable") };
    }
    if (getState().serverInfo?.capabilities?.billing === false) {
      setState((prev) => ({ ...prev, billingSummary: null, billingStatus: "disabled" }));
      return { ok: false, enabled: false, code: "BILLING_DISABLED" };
    }
    const reqId = ++epochs.billingGen;
    const startCtx = authContextOf(getState());
    const effectiveOpts = resolveBillingOpts(opts, startCtx.activeSpaceId);
    const requestedSpaceId = typeof effectiveOpts?.spaceId === "string" ? effectiveOpts.spaceId.trim() : "";
    const isStaleBilling = () => {
      if (reqId !== epochs.billingGen) return true;
      const curCtx = authContextOf(getState());
      if (!sameAuthContext(startCtx, curCtx, { checkSpace: false })) return true;
      return Boolean(requestedSpaceId && curCtx.activeSpaceId && requestedSpaceId !== curCtx.activeSpaceId);
    };
    try {
      const res = await bridge.getBillingSummary(effectiveOpts);
      if (isDisposed()) return { ok: false, error: "store disposed" };
      if (isStaleBilling()) return { ok: false, stale: true, error: "" };
      const nextBilling = billingState(res);
      const summary = nextBilling.billingSummary;
      setState((prev) => ({ ...prev, ...nextBilling }));
      if (!summary) {
        return { ok: false, error: extractResultErrorMessage("getBillingSummary", res) };
      }
      return { ok: true, summary };
    } catch (err) {
      if (isStaleBilling()) return { ok: false, stale: true, error: "" };
      setState((prev) => ({ ...prev, ...billingState({ ok: false, code: (
        /** @type {any} */
        err?.code
      ) }) }));
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };
  const syncProfile = async (opts = {}) => {
    if (isDisposed() || !bridge || !getState().signedIn) {
      return { ok: false, skipped: true };
    }
    const force = Boolean(opts?.force);
    const includeBilling = opts?.includeBilling !== false;
    const currentMs = now();
    if (!force && lastProfileSyncAtMs > 0 && currentMs - lastProfileSyncAtMs < profileSyncCooldownMs) {
      return { ok: true, throttled: true };
    }
    if (inFlightProfileSync) {
      return inFlightProfileSync;
    }
    lastProfileSyncAtMs = currentMs;
    const startCtx = authContextOf(getState());
    let run = null;
    run = (async () => {
      try {
        const res = typeof bridge.syncProfile === "function" ? await bridge.syncProfile() : await bridge.getState();
        if (isDisposed()) return { ok: false, error: "store disposed" };
        if (!sameAuthContext(startCtx, authContextOf(getState()))) {
          return { ok: false, stale: true };
        }
        const nextSnapshot = extractProfileSnapshot(res);
        if (nextSnapshot) syncExternalSnapshot(nextSnapshot);
        if (includeBilling && getState().signedIn && getState().serverInfo?.capabilities?.billing !== false && typeof bridge.getBillingSummary === "function") {
          await getBillingSummary().catch(() => null);
        }
        return { ok: true, changed: Boolean(res?.changed) };
      } catch (err) {
        if (isDisposed()) return { ok: false, error: "store disposed" };
        return { ok: false, error: formatCloudErrorMessage(err) };
      } finally {
        if (inFlightProfileSync === run) inFlightProfileSync = null;
      }
    })();
    inFlightProfileSync = run;
    return run;
  };
  const resetSyncState = () => {
    lastProfileSyncAtMs = 0;
    inFlightProfileSync = null;
  };
  return {
    syncExternalSnapshot,
    refreshDetails,
    runBridgeCall,
    listLinkedServers,
    applyLinkedSecretReceipt,
    getBillingSummary,
    syncProfile,
    resetSyncState
  };
}

// vendor/dsh-cloud/client-src/cloud-store.js
var DEFAULT_PROFILE_SYNC_COOLDOWN_MS = 1e4;
function openExternalUrlSafe(rawUrl) {
  if (typeof rawUrl !== "string") return;
  const target = rawUrl.trim();
  if (!/^https?:\/\//i.test(target)) return;
  const win = typeof globalThis !== "undefined" ? (
    /** @type {any} */
    globalThis.window || globalThis
  ) : null;
  const openExternalFn = typeof win?.shell?.openExternal === "function" ? win.shell.openExternal.bind(win.shell) : null;
  if (openExternalFn) {
    void Promise.resolve(openExternalFn(target)).catch(() => {
    });
    return;
  }
  win?.open?.(target, "_blank", "noopener,noreferrer");
}
function applyRedeemedSubscription(prev, normalized, sub) {
  const activeSpaceId = typeof prev.activeSpaceId === "string" ? prev.activeSpaceId.trim() : "";
  const currentUserId = String(prev?.user?.id || prev?.user?.userId || "").trim();
  const activeSpace = (prev.spaces || []).find((sp) => (sp?.spaceId || sp?.id) === activeSpaceId) || null;
  const ownerUserId = typeof activeSpace?.ownerUserId === "string" ? activeSpace.ownerUserId.trim() : "";
  const appliesToActiveSpace = !activeSpaceId || normalized.spaceId && normalized.spaceId === activeSpaceId || Boolean(ownerUserId && currentUserId && ownerUserId === currentUserId);
  if (!appliesToActiveSpace) return prev;
  return {
    ...prev,
    billingSummary: prev.billingSummary ? { ...prev.billingSummary, subscription: sub } : {
      loaded: true,
      balanceCents: null,
      currency: "USD",
      quotaLimitCents: void 0,
      usedThisPeriodCents: null,
      status: "",
      subscription: sub,
      ledger: []
    }
  };
}
function createCloudStore(options = {}) {
  const bridge = resolveCloudBridge(options.cloudApi);
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const profileSyncCooldownMs = Number.isFinite(options.profileSyncCooldownMs) && Number(options.profileSyncCooldownMs) >= 0 ? Number(options.profileSyncCooldownMs) : DEFAULT_PROFILE_SYNC_COOLDOWN_MS;
  const winObj = options.windowObj !== void 0 ? options.windowObj : typeof globalThis !== "undefined" ? (
    /** @type {any} */
    globalThis.window || null
  ) : null;
  const docObj = options.documentObj !== void 0 ? options.documentObj : typeof globalThis !== "undefined" ? (
    /** @type {any} */
    globalThis.document || null
  ) : null;
  let state = {
    ...createEmptyCloudState(),
    available: Boolean(bridge)
  };
  const listeners = /* @__PURE__ */ new Set();
  let offStateChanged = null;
  let offFocus = null;
  let offVisibility = null;
  let started = false;
  let disposed = false;
  const epochs = {
    refreshGen: 0,
    billingGen: 0,
    redeemGen: 0,
    sandboxConfigGen: 0,
    linkedServersGen: 0,
    linkedServersActionGen: 0,
    authOpGen: 0,
    pendingBridgeCalls: 0
  };
  let oauthPhase = "idle";
  const createTargetOverrides = [];
  const computeBusy = () => epochs.pendingBridgeCalls > 0 || oauthPhase === "starting" || oauthPhase === "cancelling";
  const getSnapshot = () => state;
  const isDisposed = () => disposed;
  const getOAuthPhase = () => oauthPhase;
  const setOAuthPhase = (nextPhase) => {
    oauthPhase = nextPhase;
  };
  const emit = () => {
    for (const listener of [...listeners]) {
      listener();
    }
  };
  const setState = (updater) => {
    if (disposed) return;
    const next = updater(state);
    if (next === state) return;
    state = next;
    emit();
  };
  const subscribe = (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const bumpScopedEpochs = () => {
    epochs.billingGen += 1;
    epochs.redeemGen += 1;
    epochs.sandboxConfigGen += 1;
    epochs.linkedServersGen += 1;
    epochs.linkedServersActionGen += 1;
  };
  const syncCtrl = createCloudSyncController({
    bridge,
    now,
    profileSyncCooldownMs,
    isDisposed,
    getState: getSnapshot,
    setState,
    epochs,
    getOAuthPhase,
    setOAuthPhase,
    computeBusy,
    bumpScopedEpochs
  });
  const oauthCtrl = createCloudOAuthController({
    bridge,
    isDisposed,
    getState: getSnapshot,
    setState,
    epochs,
    getOAuthPhase,
    setOAuthPhase,
    computeBusy,
    refreshDetails: syncCtrl.refreshDetails
  });
  const {
    syncExternalSnapshot,
    refreshDetails: baseRefreshDetails,
    runBridgeCall,
    listLinkedServers,
    applyLinkedSecretReceipt,
    getBillingSummary,
    syncProfile,
    resetSyncState
  } = syncCtrl;
  const applyCloudSharePayload = (raw) => {
    if (!raw || typeof raw !== "object") return;
    const data = pickRawCloudShare(raw) || raw;
    setState((prev) => {
      const nextShare = normalizeCloudShareState(data, prev.cloudShare);
      const nextMachineId = nextShare.machineId || prev.machineId || "";
      return {
        ...prev,
        cloudShare: nextShare,
        ...nextMachineId && nextMachineId !== prev.machineId ? { machineId: nextMachineId } : {}
      };
    });
  };
  const callOptionalStoreBridge = async (method, args, field, onSuccess) => {
    if (disposed || !bridge || typeof bridge[method] !== "function") {
      return { ok: false, unavailable: true, [field]: state[field] ?? null };
    }
    try {
      const res = await bridge[method](...args);
      if (disposed) return { ok: false, error: "store disposed" };
      if (res && typeof res === "object" && res.ok !== false) {
        onSuccess(res);
        return { ok: true, result: res, [field]: state[field] };
      }
      return { ok: false, error: res?.error || translateCloud(getActiveCloudLocale(), "error.operationFailed"), raw: res };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };
  const cloudShareGet = () => callOptionalStoreBridge("cloudShareGet", [], "cloudShare", applyCloudSharePayload);
  const cloudShareStatus = () => callOptionalStoreBridge("cloudShareStatus", [], "cloudShare", applyCloudSharePayload);
  const cloudShareSet = async (payload) => {
    if (disposed || !bridge || typeof bridge.cloudShareSet !== "function") {
      return { ok: false, unavailable: true, error: translateCloud(getActiveCloudLocale(), "error.operationUnavailable") };
    }
    return runBridgeCall("cloudShareSet", [payload], applyCloudSharePayload, void 0, { requireSameSession: true, requireSameSpace: false });
  };
  const cloudShareSetExclusion = async (payload) => {
    if (disposed || !bridge || typeof bridge.cloudShareSetExclusion !== "function") {
      return { ok: false, unavailable: true, error: translateCloud(getActiveCloudLocale(), "error.operationUnavailable") };
    }
    return callOptionalStoreBridge("cloudShareSetExclusion", [payload], "cloudShare", applyCloudSharePayload);
  };
  const applyProfileSyncPayload = (raw) => {
    if (!raw || typeof raw !== "object") return;
    const data = raw.profileSync && typeof raw.profileSync === "object" ? raw.profileSync : raw;
    setState((prev) => ({
      ...prev,
      profileSync: {
        ...prev.profileSync || {},
        enabled: typeof data.enabled === "boolean" ? data.enabled : Boolean(prev.profileSync?.enabled),
        syncing: typeof data.syncing === "boolean" ? data.syncing : Boolean(prev.profileSync?.syncing),
        accountHubReady: typeof data.accountHubReady === "boolean" ? data.accountHubReady : Boolean(prev.profileSync?.accountHubReady),
        lastSyncAtMs: Number.isFinite(data.lastSyncAtMs) ? Number(data.lastSyncAtMs) : prev.profileSync?.lastSyncAtMs || 0,
        lastSyncStatus: typeof data.lastSyncStatus === "string" ? data.lastSyncStatus : prev.profileSync?.lastSyncStatus || "idle",
        lastError: typeof data.lastError === "string" ? data.lastError : ""
      }
    }));
  };
  const cloudProfileSyncGet = () => callOptionalStoreBridge("cloudProfileSyncGet", [], "profileSync", applyProfileSyncPayload);
  const cloudProfileSyncSet = async (payload) => {
    if (disposed || !bridge || typeof bridge.cloudProfileSyncSet !== "function") {
      return { ok: false, unavailable: true, error: translateCloud(getActiveCloudLocale(), "error.operationUnavailable") };
    }
    return runBridgeCall("cloudProfileSyncSet", [payload], applyProfileSyncPayload, void 0, { requireSameSession: true, requireSameSpace: false });
  };
  const cloudProfileSyncNow = async (opts) => {
    if (disposed || !bridge || typeof bridge.cloudProfileSyncNow !== "function") {
      return { ok: false, unavailable: true, error: translateCloud(getActiveCloudLocale(), "error.operationUnavailable") };
    }
    return runBridgeCall("cloudProfileSyncNow", opts ? [opts] : [], applyProfileSyncPayload, void 0, { requireSameSession: true, requireSameSpace: false });
  };
  const refreshDetails = async () => {
    const next = await baseRefreshDetails();
    if (!disposed && next?.signedIn) {
      if (typeof bridge?.cloudShareGet === "function") await cloudShareGet();
      else if (typeof bridge?.cloudShareStatus === "function") await cloudShareStatus();
      if (typeof bridge?.cloudProfileSyncGet === "function") await cloudProfileSyncGet();
    }
    return getSnapshot();
  };
  const { runOAuthSignIn, cancelSignIn, listAuthProviders } = oauthCtrl;
  const start = async () => {
    if (started || disposed || !bridge) return state;
    started = true;
    if (typeof bridge.onStateChanged === "function") {
      const unsub = bridge.onStateChanged((nextRaw) => {
        if (disposed) return;
        const prevCtx = authContextOf(state);
        const prevSubVer = Number.isFinite(state.subscriptionSyncVersion) ? state.subscriptionSyncVersion : 0;
        const synced = syncExternalSnapshot(nextRaw);
        if (nextRaw && typeof nextRaw === "object" && nextRaw.profileSync) applyProfileSyncPayload(nextRaw.profileSync);
        else if (!/** @type {Record<string, any>} */
        synced.signedIn && state.profileSync) setState((prev) => ({ ...prev, profileSync: null }));
        const nextCtx = authContextOf(synced);
        if (!sameAuthContext(prevCtx, nextCtx)) {
          void refreshDetails();
        } else if (synced.signedIn && typeof nextRaw?.subscriptionSyncVersion === "number" && nextRaw.subscriptionSyncVersion > prevSubVer) {
          void getBillingSummary();
        }
      });
      offStateChanged = typeof unsub === "function" ? unsub : null;
    }
    if (winObj && typeof winObj.addEventListener === "function" && typeof winObj.removeEventListener === "function") {
      const onFocus = () => {
        if (disposed || !state.signedIn) return;
        void syncProfile({ includeBilling: true });
      };
      winObj.addEventListener("focus", onFocus);
      offFocus = () => winObj.removeEventListener("focus", onFocus);
    }
    if (docObj && typeof docObj.addEventListener === "function" && typeof docObj.removeEventListener === "function") {
      const onVisibilityChange = () => {
        if (disposed || !state.signedIn) return;
        if (docObj.visibilityState === "visible") {
          void syncProfile({ includeBilling: true });
        }
      };
      docObj.addEventListener("visibilitychange", onVisibilityChange);
      offVisibility = () => docObj.removeEventListener("visibilitychange", onVisibilityChange);
    }
    return refreshDetails();
  };
  const dispose = () => {
    disposed = true;
    epochs.refreshGen += 1;
    bumpScopedEpochs();
    epochs.authOpGen += 1;
    oauthPhase = "idle";
    epochs.pendingBridgeCalls = 0;
    resetSyncState();
    started = false;
    if (offStateChanged) {
      offStateChanged();
      offStateChanged = null;
    }
    if (offFocus) {
      offFocus();
      offFocus = null;
    }
    if (offVisibility) {
      offVisibility();
      offVisibility = null;
    }
    listeners.clear();
  };
  const setExecutionTarget = (target, opts) => {
    const normalized = normalizeExecutionTarget(target);
    setState((prev) => {
      const hasDevice = opts && Object.prototype.hasOwnProperty.call(opts, "targetDeviceId");
      const nextDeviceId = hasDevice ? String(opts.targetDeviceId || "").trim() : normalized === "cloud-local-target" ? prev.targetDeviceId || "" : "";
      return {
        ...prev,
        executionTarget: normalized,
        targetDeviceId: normalized === "cloud-local-target" ? nextDeviceId : ""
      };
    });
  };
  const recordSessionTarget = (sessionId, mode, meta = {}) => {
    if (!sessionId) return;
    const spaceId = String(meta?.spaceId || "").trim();
    const deviceId = String(meta?.deviceId || "").trim();
    setState((prev) => {
      const prevMeta = prev.sessionTargetMeta?.[sessionId];
      if (prev.sessionTargets?.[sessionId] === mode && prevMeta?.mode === mode && prevMeta?.spaceId === spaceId && prevMeta?.deviceId === deviceId) {
        return prev;
      }
      return {
        ...prev,
        sessionTargets: { ...prev.sessionTargets, [sessionId]: mode },
        sessionTargetMeta: {
          ...prev.sessionTargetMeta || {},
          [sessionId]: { mode, spaceId, deviceId }
        }
      };
    });
  };
  const syncSessionTargets = (entries) => {
    if (!Array.isArray(entries) || entries.length === 0) return;
    setState((prev) => {
      let nextTargets = prev.sessionTargets;
      let nextMeta = prev.sessionTargetMeta || {};
      let changed = false;
      for (const item of entries) {
        if (!item?.sessionId || !item.mode) continue;
        const spaceId = String(item.spaceId || "").trim();
        const deviceId = String(item.deviceId || "").trim();
        const prevMeta = nextMeta[item.sessionId];
        if (nextTargets?.[item.sessionId] === item.mode && prevMeta?.mode === item.mode && prevMeta?.spaceId === spaceId && prevMeta?.deviceId === deviceId) continue;
        if (!changed) {
          nextTargets = { ...prev.sessionTargets || {} };
          nextMeta = { ...prev.sessionTargetMeta || {} };
          changed = true;
        }
        nextTargets[item.sessionId] = item.mode;
        nextMeta[item.sessionId] = { mode: item.mode, spaceId, deviceId };
      }
      return changed ? { ...prev, sessionTargets: nextTargets, sessionTargetMeta: nextMeta } : prev;
    });
  };
  const runWithCreateTarget = async (target, fn) => {
    const entry = { target };
    createTargetOverrides.push(entry);
    try {
      return await fn();
    } finally {
      const idx = createTargetOverrides.lastIndexOf(entry);
      if (idx >= 0) createTargetOverrides.splice(idx, 1);
    }
  };
  const matchCreateTargetOverride = (ctx) => {
    for (let i = createTargetOverrides.length - 1; i >= 0; i -= 1) {
      const candidate = createTargetOverrides[i]?.target;
      if (!candidate) continue;
      if (candidate.endpoint && candidate.endpoint !== ctx?.endpoint) continue;
      if (candidate.path !== void 0 && candidate.path !== ctx?.args?.path) continue;
      return candidate;
    }
    return null;
  };
  const clearFeedback = () => setState((prev) => ({ ...prev, error: "", notice: "" }));
  const linkedActionOpts = (reqId) => ({
    requireSameSession: true,
    requireSameSpace: false,
    isCurrentEpoch: () => reqId === epochs.linkedServersActionGen
  });
  const reconnect = async (payload) => {
    if (disposed || !bridge) {
      return { ok: false, error: translateCloud(getActiveCloudLocale(), "error.operationUnavailable") };
    }
    if (typeof bridge.reconnect === "function") {
      const args = payload !== void 0 ? [payload] : [];
      return runBridgeCall("reconnect", args, (res) => {
        const nextSnapshot = res && typeof res === "object" && res.state && typeof res.state === "object" ? res.state : res && typeof res === "object" && "signedIn" in res ? res : null;
        if (nextSnapshot) {
          syncExternalSnapshot(nextSnapshot);
        }
      });
    }
    if (state.signedIn) {
      return syncProfile({ force: true, includeBilling: false });
    }
    await refreshDetails();
    return { ok: true };
  };
  return {
    isAvailable: () => Boolean(bridge),
    getSnapshot,
    subscribe,
    start,
    dispose,
    refreshDetails,
    syncProfile,
    switchSpace: (spaceId) => runBridgeCall("syncProfile", [{ spaceId }], (res) => {
      if (res?.state?.activeSpaceId !== spaceId) throw new Error("SPACE_NOT_FOUND");
      if (state.activeSpaceId !== spaceId) syncExternalSnapshot(res.state);
    }, void 0, { requireSameSession: true }),
    reconnect,
    cloudShareGet,
    cloudShareSet,
    cloudShareStatus,
    cloudShareSetExclusion,
    cloudProfileSyncGet,
    cloudProfileSyncSet,
    cloudProfileSyncNow,
    clearFeedback,
    setExecutionTarget,
    recordSessionTarget,
    syncSessionTargets,
    runWithCreateTarget,
    matchCreateTargetOverride,
    setServer: (payload) => runBridgeCall("setServer", [payload], (res) => {
      if (res && typeof res === "object") syncExternalSnapshot(res);
    }),
    listAuthProviders,
    signInOAuth: (opts) => runOAuthSignIn("signInOAuth", opts ? [opts] : []),
    cancelSignIn,
    openExternalUrl: openExternalUrlSafe,
    signInExternalOAuth: (payload) => runOAuthSignIn("signInExternalOAuth", [payload]),
    signInPassword: (payload) => runBridgeCall("signInPassword", [payload]),
    signOut: () => runBridgeCall("signOut", [], () => {
      syncExternalSnapshot({
        signedIn: false,
        user: null,
        activeSpaceId: "",
        spaces: [],
        deviceState: normalizeDeviceState("signed-out"),
        proxyBaseUrl: null
      });
    }),
    confirmForeignDevice: (payload) => runBridgeCall("confirmForeignDevice", [payload]),
    repairDevice: (payload) => runBridgeCall("repairDevice", [payload]),
    listDevices: (opts) => runBridgeCall("listDevices", opts ? [opts] : []),
    revokeDevice: (payload) => runBridgeCall("revokeDevice", [{
      deviceId: payload.deviceId,
      reason: payload.reason === "second-factor" ? "second-factor" : "revoked"
    }]),
    setTrustMode: (payload) => runBridgeCall("setTrustMode", [payload], (res) => {
      if (res?.trustMode) setState((prev) => ({ ...prev, trustMode: normalizeTrustMode(res.trustMode, prev.trustMode) }));
    }),
    grantStanding: (payload) => runBridgeCall("grantStanding", [payload]),
    revokeStanding: (payload) => runBridgeCall("revokeStanding", [payload]),
    listSyncedCredentials: (opts) => runBridgeCall("listSyncedCredentials", opts ? [opts] : []),
    setCredentialSync: (payload) => runBridgeCall("setCredentialSync", [{ ...payload, revokeUpstream: false }], void 0, void 0, { requireSameSession: true, requireSameSpace: true }),
    setModelRouting: (payload) => runBridgeCall("setModelRouting", [payload], (res) => {
      const nextPolicy = res?.tierOrder ? res : payload?.policy;
      if (nextPolicy) setState((prev) => ({ ...prev, routingPolicy: nextPolicy }));
    }, void 0, { requireSameSession: true, requireSameSpace: true }),
    getBillingSummary,
    listLinkedServers,
    createLinkedServer: (payload) => {
      const reqId = ++epochs.linkedServersActionGen;
      return runBridgeCall("createLinkedServer", [payload], applyLinkedSecretReceipt, void 0, linkedActionOpts(reqId));
    },
    updateLinkedServer: (payload) => {
      const reqId = ++epochs.linkedServersActionGen;
      return runBridgeCall("updateLinkedServer", [payload], (res) => {
        const server = normalizeLinkedServerEntry(res?.server);
        if (!server) return;
        epochs.linkedServersGen += 1;
        setState((prev) => ({
          ...prev,
          linkedServers: (prev.linkedServers || []).map((s) => s.id === server.id ? server : s)
        }));
      }, void 0, linkedActionOpts(reqId));
    },
    rotateLinkedServerSecret: (payload) => {
      const reqId = ++epochs.linkedServersActionGen;
      return runBridgeCall("rotateLinkedServerSecret", [payload], applyLinkedSecretReceipt, void 0, linkedActionOpts(reqId));
    },
    deleteLinkedServer: (payload) => {
      const reqId = ++epochs.linkedServersActionGen;
      return runBridgeCall("deleteLinkedServer", [payload], () => {
        const deletedId = String(payload?.id || "");
        epochs.linkedServersGen += 1;
        setState((prev) => {
          const receiptServerId = prev.lastLinkedServerSecret?.server?.id;
          return {
            ...prev,
            linkedServers: (prev.linkedServers || []).filter((s) => s.id !== deletedId),
            lastLinkedServerSecret: receiptServerId === deletedId ? null : prev.lastLinkedServerSecret
          };
        });
      }, void 0, linkedActionOpts(reqId));
    },
    switchLinkedServer: (payload) => {
      setState((prev) => prev.lastLinkedServerSecret ? { ...prev, lastLinkedServerSecret: null } : prev);
      return runOAuthSignIn("switchLinkedServer", [payload]);
    },
    dismissLinkedServerSecret: () => setState((prev) => ({ ...prev, lastLinkedServerSecret: null })),
    redeemSubscriptionCode: (payload) => {
      const reqId = ++epochs.redeemGen;
      const normalized = typeof payload === "string" ? { code: payload.trim().toUpperCase() } : {
        code: String(payload?.code || "").trim().toUpperCase(),
        ...typeof payload?.spaceId === "string" && payload.spaceId.trim() ? { spaceId: payload.spaceId.trim() } : {}
      };
      return runBridgeCall("redeemSubscriptionCode", [normalized], (res) => {
        const sub = normalizeSubscriptionSummary(res?.subscription);
        if (!sub) return;
        epochs.billingGen += 1;
        setState((prev) => applyRedeemedSubscription(prev, normalized, sub));
      }, void 0, {
        requireSameSession: true,
        requireSameSpace: Boolean(normalized.spaceId),
        isCurrentEpoch: () => reqId === epochs.redeemGen
      });
    },
    setSpaceSandboxConfig: (payload) => {
      const reqId = ++epochs.sandboxConfigGen;
      return runBridgeCall("setSpaceSandboxConfig", [payload], (res) => {
        const nextSpace = res?.space && typeof res.space === "object" ? normalizeSpaceEntry(res.space) : null;
        const targetId = res?.spaceId || nextSpace?.id || nextSpace?.spaceId || payload?.spaceId;
        const nextSize = res?.sandboxMachineSize || nextSpace?.sandboxMachineSize || payload?.machineSize;
        if (targetId && (nextSize === "s_1c2g" || nextSize === "s_2c2g" || nextSize === "m_2c4g")) {
          setState((prev) => ({
            ...prev,
            spaces: (prev.spaces || []).map((sp) => {
              const id = sp?.spaceId || sp?.id;
              return id === targetId ? normalizeSpaceEntry({ ...sp, ...nextSpace || {}, sandboxMachineSize: nextSize }) : sp;
            })
          }));
        }
      }, void 0, {
        requireSameSession: true,
        requireSameSpace: true,
        isCurrentEpoch: () => reqId === epochs.sandboxConfigGen
      });
    },
    handoffToLocal: (payload) => runBridgeCall("handoffToLocal", [payload], (res) => {
      if (res?.applied !== true) return;
      setState((prev) => ({ ...prev, notice: "handoff-local-ok" }));
    }, void 0, { requireSameSession: true, requireSameSpace: true }),
    handoffToCloud: (payload) => runBridgeCall("handoffToCloud", [payload], (res) => {
      if (!res?.handoffId) return;
      setState((prev) => ({ ...prev, notice: "handoff-cloud-ok" }));
    }, void 0, { requireSameSession: true, requireSameSpace: true }),
    exportSessionToCloud: (payload) => runBridgeCall("exportSessionToCloud", [payload], (res) => {
      if (!(res?.cloudSessionId || res?.sessionId || res?.bundleId)) return;
      setState((prev) => ({
        ...prev,
        notice: "bundle-export-ok",
        lastBundleMigration: { direction: "export", ok: true, ...res && typeof res === "object" ? res : {} }
      }));
    }, (error) => {
      setState((prev) => ({
        ...prev,
        lastBundleMigration: { direction: "export", ok: false, error }
      }));
    }, { requireSameSession: true, requireSameSpace: true }),
    importSessionFromCloud: (payload) => runBridgeCall("importSessionFromCloud", [payload], (res) => {
      if (!(res?.localSessionId || res?.sessionId)) return;
      setState((prev) => ({
        ...prev,
        notice: "bundle-import-ok",
        lastBundleMigration: { direction: "import", ok: true, ...res && typeof res === "object" ? res : {} }
      }));
    }, (error) => {
      setState((prev) => ({
        ...prev,
        lastBundleMigration: { direction: "import", ok: false, error }
      }));
    }, { requireSameSession: true, requireSameSpace: true }),
    startCloudSwitch: async (payload) => {
      if (disposed || !bridge || typeof bridge.startCloudSwitch !== "function") {
        return { ok: false, unavailable: true, errorCode: "SWITCH_BRIDGE_UNAVAILABLE" };
      }
      try {
        return await bridge.startCloudSwitch(payload);
      } catch (err) {
        return {
          ok: false,
          state: "ABORTED",
          errorCode: err && typeof err === "object" && typeof /** @type {any} */
          err.code === "string" ? (
            /** @type {any} */
            err.code
          ) : "SWITCH_FAILED",
          errorMessage: err instanceof Error ? err.message : String(err)
        };
      }
    },
    getCloudSwitch: async (payload) => {
      if (disposed || !bridge || typeof bridge.getCloudSwitch !== "function") {
        return { ok: false, unavailable: true, errorCode: "SWITCH_BRIDGE_UNAVAILABLE" };
      }
      try {
        return await bridge.getCloudSwitch(payload);
      } catch (err) {
        return {
          ok: false,
          state: "UNKNOWN_PENDING_CONFIRMATION",
          confirmationPending: true,
          errorCode: err && typeof err === "object" && typeof /** @type {any} */
          err.code === "string" ? (
            /** @type {any} */
            err.code
          ) : "SWITCH_QUERY_FAILED",
          errorMessage: err instanceof Error ? err.message : String(err)
        };
      }
    },
    listPendingCloudSwitches: async (opts) => {
      if (disposed || !bridge || typeof bridge.listPendingCloudSwitches !== "function") {
        return { ok: false, unavailable: true, switches: [] };
      }
      try {
        return await bridge.listPendingCloudSwitches(opts);
      } catch (err) {
        return {
          ok: false,
          switches: [],
          errorMessage: err instanceof Error ? err.message : String(err)
        };
      }
    }
  };
}

// vendor/dsh-cloud/client-src/deepseek-account-store.js
var ACTIVE_ATTEMPT_PHASES = /* @__PURE__ */ new Set(["initializing", "waiting-browser", "exchanging", "committing"]);
function createEmptyDeepSeekState() {
  return {
    available: false,
    signedIn: false,
    signingIn: false,
    failed: false,
    phase: null,
    attemptId: null,
    authorizeUrl: null,
    links: { usageUrl: "", topUpUrl: "" },
    profile: null,
    balance: null,
    avatar: null,
    busy: false,
    error: ""
  };
}
function defaultDesktopFlag() {
  const g = typeof globalThis !== "undefined" ? (
    /** @type {any} */
    globalThis
  ) : {};
  const shell = g.shell;
  return "dshDesktop" in g || typeof shell?.getConfig === "function" && typeof shell?.saveConfig === "function";
}
function defaultCallbackOrigin(desktop) {
  const g = typeof globalThis !== "undefined" ? (
    /** @type {any} */
    globalThis
  ) : {};
  const streamBase = g.__DSH_TRANSPORT__?.streamBaseUrl;
  if (desktop && typeof streamBase === "string" && streamBase) {
    try {
      return new URL(streamBase).origin;
    } catch {
    }
  }
  return g.location?.origin || "http://127.0.0.1";
}
function defaultClientMeta(accountUi, locale) {
  if (typeof accountUi?.clientMetadata === "function") {
    return accountUi.clientMetadata(locale);
  }
  return {
    version: "0.0.0",
    locale,
    timezoneOffsetSeconds: -(/* @__PURE__ */ new Date()).getTimezoneOffset() * 60
  };
}
function normalizeDeepSeekBalance(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (raw.status === "ready") {
    return {
      wallets: Array.isArray(raw.value) ? raw.value : [],
      bonusWallets: Array.isArray(raw.bonusWallets) ? raw.bonusWallets : []
    };
  }
  if (Array.isArray(raw.wallets) || Array.isArray(raw.bonusWallets)) {
    return {
      wallets: Array.isArray(raw.wallets) ? raw.wallets : [],
      bonusWallets: Array.isArray(raw.bonusWallets) ? raw.bonusWallets : []
    };
  }
  return null;
}
function safeRead(getter) {
  try {
    return getter();
  } catch {
    return null;
  }
}
function createDeepSeekAccountStore(options = {}) {
  const ctx = options.ctx || null;
  const listeners = /* @__PURE__ */ new Set();
  let state = createEmptyDeepSeekState();
  let disposed = false;
  let detailsGen = 0;
  let lastLoadedUrl = "";
  let activeImage = null;
  let pollTimer = null;
  let injectedAccountUi = null;
  let injectedRemoteAccount = null;
  let injectedTheme = null;
  const getAccountUi = () => injectedAccountUi || safeRead(() => typeof ctx?.get === "function" ? ctx.get("accountUi") : null);
  const getRemoteAccount = () => injectedRemoteAccount || safeRead(() => typeof ctx?.get === "function" ? ctx.get("remote.account") : null) || safeRead(() => typeof ctx?.get === "function" ? ctx.get("remote")?.account : null);
  const getLocale = () => safeRead(() => typeof ctx?.locale?.getSnapshot === "function" ? ctx.locale.getSnapshot().active : typeof ctx?.locale?.current === "string" ? ctx.locale.current : "zh-CN") || "zh-CN";
  const getColorScheme = () => safeRead(() => (injectedTheme || ctx?.get?.("theme"))?.getTheme?.()?.active?.colorScheme) || "light";
  const emit = () => {
    for (const fn of [...listeners]) fn();
  };
  const setState = (updater) => {
    const next = typeof updater === "function" ? updater(state) : updater;
    if (next === state) return;
    state = next;
    emit();
  };
  const detachImage = () => {
    if (activeImage) {
      activeImage.onload = null;
      activeImage.onerror = null;
      activeImage = null;
    }
  };
  const loadAvatarUrl = (url) => {
    const clean = typeof url === "string" && url.trim() ? url.trim() : "";
    if (!clean) {
      lastLoadedUrl = "";
      detachImage();
      setState((prev) => ({ ...prev, avatar: null }));
      return;
    }
    if (lastLoadedUrl === clean && state.avatar?.url === clean) return;
    lastLoadedUrl = clean;
    detachImage();
    const ImageCtor = typeof globalThis !== "undefined" ? (
      /** @type {any} */
      globalThis.Image
    ) : void 0;
    if (typeof ImageCtor !== "function") {
      setState((prev) => ({ ...prev, avatar: { url: clean, status: "ready" } }));
      return;
    }
    const img = new ImageCtor();
    activeImage = img;
    img.referrerPolicy = "no-referrer";
    setState((prev) => ({ ...prev, avatar: { url: clean, status: "loading" } }));
    img.onload = () => {
      if (activeImage !== img || disposed) return;
      setState((prev) => ({ ...prev, avatar: { url: clean, status: "ready" } }));
    };
    img.onerror = () => {
      if (activeImage !== img || disposed) return;
      setState((prev) => ({ ...prev, avatar: { url: clean, status: "failed" } }));
    };
    img.src = clean;
  };
  const parseAccountUiSnapshot = (snap) => {
    const view = snap.view;
    const attempt = view?.attempt || null;
    const phase = typeof attempt?.phase === "string" ? attempt.phase : null;
    const signedIn = view?.status === "credential-stored";
    const signingIn = Boolean(phase && ACTIVE_ATTEMPT_PHASES.has(phase));
    const profileReady = snap.details?.profile?.status === "ready" ? snap.details.profile.value : null;
    const balanceReady = normalizeDeepSeekBalance(snap.details?.balance);
    const snapAvatar = snap.avatar && snap.avatar.url ? snap.avatar : null;
    const links = {
      usageUrl: typeof view?.links?.usageUrl === "string" ? view.links.usageUrl : "",
      topUpUrl: typeof view?.links?.topUpUrl === "string" ? view.links.topUpUrl : ""
    };
    return { view, attempt, phase, signedIn, signingIn, profileReady, balanceReady, snapAvatar, links };
  };
  const syncFromAccountUi = (incomingSnap) => {
    const remoteAccount = getRemoteAccount();
    const accountUi = getAccountUi();
    const snap = incomingSnap || accountUi?.getSnapshot?.() || null;
    const available = Boolean(remoteAccount || accountUi);
    if (!snap) {
      setState((prev) => ({ ...prev, available }));
      return null;
    }
    const parsed = parseAccountUiSnapshot(snap);
    const { view, attempt, phase, signedIn, signingIn, profileReady, balanceReady, snapAvatar, links } = parsed;
    if (!signedIn) {
      lastLoadedUrl = "";
      detachImage();
    } else if (snapAvatar) {
      lastLoadedUrl = snapAvatar.url;
    } else if (profileReady?.avatarUrl && !lastLoadedUrl) {
      loadAvatarUrl(profileReady.avatarUrl);
    }
    setState((prev) => ({
      ...prev,
      available,
      signedIn,
      signingIn,
      failed: Boolean(snap.failed),
      phase,
      attemptId: attempt?.id || null,
      authorizeUrl: typeof attempt?.authorizeUrl === "string" ? attempt.authorizeUrl : null,
      links,
      profile: signedIn ? profileReady || prev.profile : null,
      balance: signedIn ? balanceReady || prev.balance : null,
      avatar: signedIn ? snapAvatar || prev.avatar : null
    }));
    return { view, signedIn, profileReady, balanceReady };
  };
  const fetchDetails = async () => {
    const remoteAccount = getRemoteAccount();
    const accountUi = getAccountUi();
    const synced = syncFromAccountUi();
    if (!synced?.signedIn || !remoteAccount) return;
    if (synced.profileReady && synced.balanceReady) return;
    const gen = ++detailsGen;
    const meta = defaultClientMeta(accountUi, getLocale());
    try {
      const [profRes, balRes] = await Promise.all([
        typeof remoteAccount.getProfile === "function" ? remoteAccount.getProfile(meta).catch(() => null) : null,
        typeof remoteAccount.getBalance === "function" ? remoteAccount.getBalance(meta).catch(() => null) : null
      ]);
      if (disposed || gen !== detailsGen) return;
      const profile = profRes?.ok && profRes.value?.status === "ready" ? profRes.value.value : null;
      const balance = balRes?.ok ? normalizeDeepSeekBalance(balRes.value) : null;
      setState((prev) => ({
        ...prev,
        profile: profile || prev.profile,
        balance: balance || prev.balance
      }));
      if (profile?.avatarUrl) {
        loadAvatarUrl(profile.avatarUrl);
      }
    } catch {
    }
  };
  const refresh = async () => {
    syncFromAccountUi();
    await fetchDetails();
  };
  const signIn = async () => {
    const remoteAccount = getRemoteAccount();
    const accountUi = getAccountUi();
    if (!remoteAccount || typeof remoteAccount.startSignIn !== "function") {
      setState((prev) => ({ ...prev, error: translateCloud(getLocale(), "error.deepseekUnavailable") }));
      return { ok: false };
    }
    setState((prev) => ({ ...prev, busy: true, error: "" }));
    try {
      const desktop = defaultDesktopFlag();
      const origin = defaultCallbackOrigin(desktop);
      const meta = defaultClientMeta(accountUi, getLocale());
      const res = await remoteAccount.startSignIn(meta, origin, desktop ? "desktop" : "web");
      if (!res?.ok) {
        const msg = res?.error?.message || translateCloud(getLocale(), "error.deepseekSignInFailed");
        setState((prev) => ({ ...prev, busy: false, error: msg }));
        return { ok: false, error: msg };
      }
      const attempt = res.value;
      if (!desktop && attempt?.authorizeUrl && typeof globalThis?.open === "function") {
        try {
          const authUrl = new URL(attempt.authorizeUrl);
          authUrl.searchParams.set("theme", getColorScheme() === "dark" ? "dark" : "light");
          globalThis.open(authUrl.toString(), "_blank", "noopener,noreferrer");
        } catch {
          globalThis.open(attempt.authorizeUrl, "_blank", "noopener,noreferrer");
        }
      }
      syncFromAccountUi();
      setState((prev) => ({ ...prev, busy: false }));
      return { ok: true, attempt };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setState((prev) => ({ ...prev, busy: false, error: msg }));
      return { ok: false, error: msg };
    }
  };
  const cancelSignIn = async () => {
    const remoteAccount = getRemoteAccount();
    const id = state.attemptId;
    if (!remoteAccount || !id || typeof remoteAccount.cancelSignIn !== "function") return { ok: true };
    setState((prev) => ({ ...prev, busy: true, error: "" }));
    try {
      await remoteAccount.cancelSignIn(id);
      syncFromAccountUi();
      setState((prev) => ({ ...prev, busy: false, signingIn: false }));
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setState((prev) => ({ ...prev, busy: false, error: msg }));
      return { ok: false, error: msg };
    }
  };
  const signOut = async () => {
    const remoteAccount = getRemoteAccount();
    const accountUi = getAccountUi();
    if (!remoteAccount || typeof remoteAccount.signOut !== "function") return { ok: false };
    setState((prev) => ({ ...prev, busy: true, error: "" }));
    try {
      const meta = defaultClientMeta(accountUi, getLocale());
      const res = await remoteAccount.signOut(meta);
      if (!res?.ok) {
        const msg = res?.error?.message || translateCloud(getLocale(), "error.deepseekSignOutFailed");
        setState((prev) => ({ ...prev, busy: false, error: msg }));
        return { ok: false, error: msg };
      }
      lastLoadedUrl = "";
      detachImage();
      setState((prev) => ({
        ...prev,
        signedIn: false,
        profile: null,
        balance: null,
        avatar: null,
        busy: false
      }));
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setState((prev) => ({ ...prev, busy: false, error: msg }));
      return { ok: false, error: msg };
    }
  };
  const ensurePollTimer = () => {
    if (pollTimer || disposed || typeof setInterval !== "function") return;
    if (!getAccountUi() && !getRemoteAccount()) return;
    let ticks = 0;
    pollTimer = setInterval(() => {
      if (disposed || ++ticks > 120) {
        if (pollTimer) clearInterval(pollTimer);
        pollTimer = null;
        return;
      }
      const curSnap = getAccountUi()?.getSnapshot?.();
      if (curSnap?.view?.status === "credential-stored" && !state.signedIn) {
        syncFromAccountUi(curSnap);
        void fetchDetails();
      } else if (curSnap?.details?.profile?.status === "ready" && !state.profile) {
        syncFromAccountUi(curSnap);
      }
    }, 1500);
    if (pollTimer?.unref) pollTimer.unref();
  };
  const start = () => {
    const cleanups = [];
    syncFromAccountUi();
    void fetchDetails();
    if (typeof ctx?.on === "function") {
      const off = ctx.on("account-ui/change", (snap) => {
        syncFromAccountUi(snap);
        void fetchDetails();
      });
      if (typeof off === "function") cleanups.push(off);
    }
    if (typeof ctx?.on === "function") {
      const offRefresh = ctx.on("account-ui/refresh", async () => {
        await refresh();
      });
      if (typeof offRefresh === "function") cleanups.push(offRefresh);
    }
    ensurePollTimer();
    return () => {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      for (const fn of cleanups) fn?.();
    };
  };
  const bindAccountUi = (svc) => {
    injectedAccountUi = svc || null;
    syncFromAccountUi();
    void fetchDetails();
    ensurePollTimer();
    return () => {
      if (injectedAccountUi === svc) injectedAccountUi = null;
      syncFromAccountUi();
    };
  };
  const bindRemoteAccount = (svc) => {
    injectedRemoteAccount = svc || null;
    syncFromAccountUi();
    void fetchDetails();
    ensurePollTimer();
    return () => {
      if (injectedRemoteAccount === svc) injectedRemoteAccount = null;
      syncFromAccountUi();
    };
  };
  const bindTheme = (svc) => {
    injectedTheme = svc || null;
    return () => {
      if (injectedTheme === svc) injectedTheme = null;
    };
  };
  const dispose = () => {
    disposed = true;
    detailsGen += 1;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    detachImage();
    listeners.clear();
  };
  return {
    getSnapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start,
    bindAccountUi,
    bindRemoteAccount,
    bindTheme,
    dispose,
    refresh,
    signIn,
    cancelSignIn,
    signOut,
    clearError: () => setState((prev) => prev.error ? { ...prev, error: "" } : prev),
    avatarFailed: () => {
      detachImage();
      setState((prev) => prev.avatar ? { ...prev, avatar: { ...prev.avatar, status: "failed" } } : prev);
    },
    openAuthorizeUrl: () => {
      const rawUrl = state.authorizeUrl;
      if (!rawUrl || typeof globalThis?.open !== "function") return;
      try {
        const u = new URL(rawUrl);
        u.searchParams.set("theme", getColorScheme() === "dark" ? "dark" : "light");
        globalThis.open(u.toString(), "_blank", "noopener,noreferrer");
      } catch {
        globalThis.open(rawUrl, "_blank", "noopener,noreferrer");
      }
    },
    openPlatformUrl: (kind) => {
      const url = kind === "top-up" ? state.links.topUpUrl : state.links.usageUrl;
      if (url && typeof globalThis?.open === "function") {
        globalThis.open(url, "_blank", "noopener,noreferrer");
      }
    }
  };
}

// vendor/dsh-cloud/client-src/hybrid-environment.js
var React2 = __toESM(require("react"), 1);

// vendor/dsh-cloud/client-src/HybridIcons.js
var React = __toESM(require("react"), 1);
var Primitives = __toESM(require("@deepseek-ai/dsh-client-ui-primitives"), 1);

// vendor/dsh-shared/lib/execution-icons.mjs
var cloudPath = "M6.65 18.75h11.3a4.2 4.2 0 0 0 .04-8.4 6.05 6.05 0 0 0-11.86-1.23 4.83 4.83 0 0 0 .52 9.63Z";
var laptopPath = "M20 16V7a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v9m16 0H4m16 0 1.28 2.55a1 1 0 0 1-.9 1.45H3.62a1 1 0 0 1-.9-1.45L4 16";

// vendor/dsh-cloud/client-src/HybridIcons.js
var h = React.createElement;
var isComponentType = (comp) => typeof comp === "function" || typeof comp === "object" && comp !== null && "$$typeof" in comp;
function executionIcon(path, size) {
  return h(
    "svg",
    {
      width: size,
      height: size,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 1.9,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      "aria-hidden": "true"
    },
    h("path", { d: path })
  );
}
function CloudOutlineIcon({ size = 16 } = {}) {
  return executionIcon(cloudPath, size);
}
function LaptopIcon({ size = 16 } = {}) {
  return executionIcon(laptopPath, size);
}
function ServerIcon({ size = 16 }) {
  const Icon = Primitives.IconServerOutline16;
  if (isComponentType(Icon)) return h(Icon, { size });
  return h(
    "svg",
    { width: size, height: size, viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true" },
    h("rect", { x: 2.25, y: 2.5, width: 11.5, height: 4.5, rx: 1.25, stroke: "currentColor", strokeWidth: 1.25 }),
    h("rect", { x: 2.25, y: 9, width: 11.5, height: 4.5, rx: 1.25, stroke: "currentColor", strokeWidth: 1.25 }),
    h("circle", { cx: 4.5, cy: 4.75, r: 0.75, fill: "currentColor" }),
    h("circle", { cx: 4.5, cy: 11.25, r: 0.75, fill: "currentColor" })
  );
}
function ChevronDownIcon() {
  const Icon = Primitives.IconChevronDownOutlineRegular;
  if (isComponentType(Icon)) return h(Icon, { size: 12, className: "dshc-machineChevron" });
  return h(
    "svg",
    { width: 12, height: 12, viewBox: "0 0 12 12", fill: "none", className: "dshc-machineChevron", "aria-hidden": "true" },
    h("path", { d: "M3 4.5 6 7.5 9 4.5", stroke: "currentColor", strokeWidth: 1.3, strokeLinecap: "round", strokeLinejoin: "round" })
  );
}
function ChevronUpIcon() {
  const Icon = Primitives.IconChevronUpOutlineRegular;
  if (isComponentType(Icon)) return h(Icon, { size: 12, className: "dshc-machineChevron" });
  return h(
    "svg",
    { width: 12, height: 12, viewBox: "0 0 12 12", fill: "none", className: "dshc-machineChevron", "aria-hidden": "true" },
    h("path", { d: "M3 7.5 6 4.5 9 7.5", stroke: "currentColor", strokeWidth: 1.3, strokeLinecap: "round", strokeLinejoin: "round" })
  );
}
function CheckIcon() {
  const Icon = Primitives.IconCheckOutlineRegular;
  if (isComponentType(Icon)) return h(Icon, { size: 14 });
  return h(
    "svg",
    { width: 14, height: 14, viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true" },
    h("path", { d: "M3.5 8.5 6.5 11.5 12.5 5", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round" })
  );
}

// vendor/dsh-cloud/client-src/hybrid-environment.js
var import_cloud_multiplexer2 = __toESM(require_cloud_multiplexer(), 1);

// vendor/dsh-cloud/client-src/execution-location.js
var import_device_status2 = __toESM(require_device_status(), 1);
function reportedTarget(record) {
  const kind = record?.executionTarget?.kind;
  const raw = record?.targetMode || kind;
  const deviceId = String(record?.targetDeviceId || record?.executionTarget?.deviceId || "").trim();
  if (["local-target", "cloud-local-target", "local-daemon"].includes(raw)) {
    return { mode: "cloud-local-target", deviceId };
  }
  if (raw === "sandbox" || raw === "cloud-sandbox") return { mode: "cloud-sandbox", deviceId: "" };
  return { mode: "cloud-unconfirmed", deviceId: "" };
}
function deviceUnavailable(state, deviceId) {
  if (!deviceId) return state.tunnelConnected ? "" : "machine.offline";
  const device = getRoutableRemoteDevices(state).find((item) => (item.deviceId || item.id) === deviceId);
  if (!device) return "machine.removed";
  const presence = (0, import_device_status2.decodeDevicePresence)(device);
  if (presence.revoked) return "machine.removed";
  return presence.online ? "" : "machine.offline";
}
function targetUnavailable(state, target, deviceId) {
  if (target === "local") return "";
  if (!state.signedIn || !state.proxyBaseUrl || isDeviceBlocked(state)) return "machine.connectionLost";
  const space = state.spaces?.find((item) => (item?.spaceId || item?.id) === state.activeSpaceId);
  if (!state.activeSpaceId) return "machine.unavailable";
  if (space?.role === "viewer") return "machine.readonly";
  if (target === "cloud-local-target") return deviceUnavailable(state, deviceId);
  return sandboxUnavailable(state);
}
function sandboxUnavailable(state) {
  const summary = state.billingSummary;
  const plan = summary?.subscription;
  if (state.serverInfo?.capabilities?.cloudSandbox === false) return "machine.nodeNoSandbox";
  if (!plan?.enforcementEnabled) return "";
  if (!plan.allowCloudSandbox) return "machine.noSandbox";
  if (plan.paidBillingEnabled === false || state.serverInfo?.capabilities?.paidBilling === false) {
    return plan.remainingComputeMinutes <= 0 ? "machine.noQuota" : "";
  }
  if (summary.balanceCents < 0 || summary.quotaLimitCents != null && summary.usedThisPeriodCents > summary.quotaLimitCents) return "machine.noQuota";
  if (summary.status === "frozen") return "account.walletStatusFrozen";
  if (summary.status === "suspended") return "account.walletStatusSuspended";
  if (plan.remainingComputeMinutes === 0 && summary.status === "exhausted") return "machine.noQuota";
  return "";
}
function parseTimestampMs(raw) {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.trunc(raw);
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed) && parsed > 0) return Math.trunc(parsed);
  }
  return null;
}
function readDeviceLastSeenMs(dev) {
  if (!dev || typeof dev !== "object") return null;
  for (const candidate of [dev.lastDisconnectedAtMs, dev.lastSeenAtMs, dev.updatedAtMs, dev.lastSeenAt]) {
    const ms = parseTimestampMs(candidate);
    if (ms !== null) return ms;
  }
  return null;
}
function formatRelativeOfflineTime(timestampMs, t, nowMs = Date.now()) {
  if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs) || timestampMs <= 0) return "";
  const diffMs = Math.max(0, nowMs - timestampMs);
  if (diffMs < 6e4) return t("machine.justNow");
  if (diffMs < 36e5) return t("machine.minutesAgo", { n: Math.floor(diffMs / 6e4) });
  if (diffMs < 864e5) return t("machine.hoursAgo", { n: Math.floor(diffMs / 36e5) });
  return t("machine.daysAgo", { n: Math.floor(diffMs / 864e5) });
}
function partitionCloudDevices(devices) {
  const idle = [];
  const busy = [];
  const offline = [];
  for (const dev of Array.isArray(devices) ? devices : []) {
    if (!dev || typeof dev !== "object") continue;
    const presence = (0, import_device_status2.decodeDevicePresence)(dev);
    if (presence.revoked) continue;
    if (presence.online) {
      if (presence.busy) busy.push(dev);
      else idle.push(dev);
    } else {
      offline.push(dev);
    }
  }
  offline.sort((a, b) => (readDeviceLastSeenMs(b) ?? -1) - (readDeviceLastSeenMs(a) ?? -1));
  return { onlineDevices: [...idle, ...busy], offlineDevices: offline };
}

// vendor/dsh-cloud/client-src/hybrid-environment.js
var import_device_status4 = __toESM(require_device_status(), 1);

// vendor/dsh-cloud/client-src/device-display.js
var import_cloud_multiplexer = __toESM(require_cloud_multiplexer(), 1);
var import_device_status3 = __toESM(require_device_status(), 1);
var { parsePeerVirtualId } = import_cloud_multiplexer.default;
function firstTruthyString(values) {
  for (const val of values) {
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}
function cleanDeviceDisplayName(raw) {
  const trimmed = typeof raw === "string" ? raw.trim() : String(raw || "").trim();
  if (!trimmed) return "";
  const stripped = trimmed.replace(/\.local$/i, "").trim();
  return stripped || trimmed;
}
function isRevokedDevice(dev) {
  if (!dev || typeof dev !== "object") return false;
  if (dev.revoked === true || Boolean(dev.revokedAtMs) || Boolean(dev.revokedAt)) return true;
  return (0, import_device_status3.decodeDevicePresence)(dev).revoked;
}
function collectDeviceIdentifiers(dev) {
  const raw = [dev?.machineId, dev?.deviceId, dev?.id];
  const out = [];
  for (const item of raw) {
    const clean = typeof item === "string" ? item.trim() : String(item || "").trim();
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}
function mergeUniqueDeviceRecord(base, next) {
  const out = { ...base };
  for (const [key, value] of Object.entries(next)) {
    if (value === void 0 || value === null || value === "") continue;
    if (out[key] === void 0 || out[key] === null || out[key] === "") {
      out[key] = value;
    } else if (key === "isCurrent" || key === "current" || key === "online") {
      out[key] = Boolean(out[key] || value);
    }
  }
  return out;
}
function dedupeActiveDevices(rawList) {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const merged = [];
  const idToIndex = /* @__PURE__ */ new Map();
  for (const dev of rawList) {
    if (!dev || typeof dev !== "object" || isRevokedDevice(dev)) continue;
    const ids = collectDeviceIdentifiers(dev);
    const matchedIndices = [];
    for (const id of ids) {
      const idx = idToIndex.get(id);
      if (idx !== void 0 && !matchedIndices.includes(idx)) matchedIndices.push(idx);
    }
    if (matchedIndices.length === 0) {
      const idx = merged.length;
      merged.push({ ...dev });
      for (const id of ids) idToIndex.set(id, idx);
      continue;
    }
    const primaryIdx = matchedIndices[0];
    let combined = mergeUniqueDeviceRecord(
      /** @type {Record<string, any>} */
      merged[primaryIdx],
      dev
    );
    for (let i = 1; i < matchedIndices.length; i += 1) {
      const dupIdx = matchedIndices[i];
      const dupRec = merged[dupIdx];
      if (!dupRec) continue;
      combined = mergeUniqueDeviceRecord(combined, dupRec);
      merged[dupIdx] = null;
      for (const id of collectDeviceIdentifiers(dupRec)) idToIndex.set(id, primaryIdx);
    }
    merged[primaryIdx] = combined;
    for (const id of ids) idToIndex.set(id, primaryIdx);
  }
  return merged.filter(Boolean);
}
function collectStateDevices(state) {
  return dedupeActiveDevices([
    ...Array.isArray(state?.serverDevices) ? state.serverDevices : [],
    ...Array.isArray(state?.devices) ? state.devices : [],
    ...Array.isArray(state?.localDevices) ? state.localDevices : []
  ]);
}
function formatDeviceShortSuffix(id) {
  const clean = String(id || "").replace(/[^a-z0-9]/gi, "").toLowerCase();
  return clean.length >= 4 ? clean.slice(-4) : clean;
}
function formatDevicePlatformLabel(rawPlatform) {
  const val = typeof rawPlatform === "string" ? rawPlatform.trim() : "";
  if (!val) return "";
  const low = val.toLowerCase();
  if (low === "darwin" || low === "macos" || low === "mac") return "macOS";
  if (low === "win32" || low === "windows" || low === "win") return "Windows";
  if (low === "linux") return "Linux";
  if (low === "android") return "Android";
  if (low === "ios") return "iOS";
  return val;
}
function formatDisambiguatedDeviceName(rawName, id, devices = [], extraSelfIds = []) {
  const base = cleanDeviceDisplayName(rawName);
  const selfId = String(id || "").trim();
  if (!base) return selfId;
  const targetNorm = base.toLowerCase();
  const seenKeys = /* @__PURE__ */ new Set();
  const activeDevices = dedupeActiveDevices(Array.isArray(devices) ? devices : []);
  const selfIdSet = new Set(
    [selfId, ...Array.isArray(extraSelfIds) ? extraSelfIds : []].map((val) => String(val || "").trim()).filter(Boolean)
  );
  let matchedSelf = false;
  for (const dev of activeDevices) {
    const devIds = collectDeviceIdentifiers(dev);
    if (devIds.some((devId) => selfIdSet.has(devId))) {
      matchedSelf = true;
    }
    const label = cleanDeviceDisplayName(firstTruthyString([dev.alias, dev.name, dev.hostname]));
    if (!label || label.toLowerCase() !== targetNorm) continue;
    const key = firstTruthyString([dev.machineId, dev.deviceId, dev.id]) || label;
    seenKeys.add(key);
  }
  if (selfId && !matchedSelf) {
    seenKeys.add(selfId);
  }
  if (seenKeys.size < 2) return base;
  const suffix = formatDeviceShortSuffix(selfId);
  return suffix ? `${base} \xB7 ${suffix}` : base;
}
function findPeerDeviceInList(devices, originMachineId, originDeviceId) {
  for (const dev of devices) {
    if (!dev || typeof dev !== "object") continue;
    const devMachine = String(dev.machineId || "").trim();
    const devId = String(dev.deviceId || dev.id || "").trim();
    if (originMachineId && (devMachine === originMachineId || devId === originMachineId)) return dev;
    if (originDeviceId && (devId === originDeviceId || devMachine === originDeviceId)) return dev;
  }
  return null;
}
function peerDeviceFields(matched, meta, originMachineId, originDeviceId, fallback) {
  const m = matched && typeof matched === "object" ? matched : {};
  const src = meta && typeof meta === "object" ? meta : {};
  return {
    rawName: cleanDeviceDisplayName(firstTruthyString([m.alias, m.name, m.hostname, src.originHostName, originDeviceId, originMachineId, fallback])),
    disambigId: firstTruthyString([originMachineId, m.machineId, originDeviceId, m.deviceId, m.id]),
    selfIds: [originMachineId, m.machineId, originDeviceId, m.deviceId, m.id].filter(Boolean),
    platform: formatDevicePlatformLabel(firstTruthyString([src.originPlatform, m.platform, m.os]))
  };
}
function resolveLivePeerDisplayInfo({ entityId = "", meta = null, state = null, fallback = "" }) {
  const parsedPeer = entityId ? parsePeerVirtualId(entityId) : null;
  const src = meta && typeof meta === "object" ? meta : {};
  const originMachineId = firstTruthyString([src.originMachineId, parsedPeer ? parsedPeer.machineId : ""]);
  const originDeviceId = firstTruthyString([src.originDeviceId, src.targetDeviceId, src.executionTarget?.deviceId]);
  const devices = collectStateDevices(state || {});
  const matched = findPeerDeviceInList(devices, originMachineId, originDeviceId);
  const { rawName, disambigId, selfIds, platform } = peerDeviceFields(matched, src, originMachineId, originDeviceId, fallback);
  const displayName = formatDisambiguatedDeviceName(rawName, disambigId, devices, selfIds) || fallback;
  const online = matched ? (0, import_device_status3.isDeviceOnline)(matched) : Boolean(state?.signedIn && devices.length === 0);
  return { displayName, rawName, platform, online, originMachineId, originDeviceId, matchedDevice: matched };
}

// vendor/dsh-cloud/client-src/hybrid-environment.js
var { decodeCloudId } = import_cloud_multiplexer2.default;
var h2 = React2.createElement;
function firstTruthyString2(values) {
  for (const val of values) {
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}
function resolveCloudLocalConversationEnv({ sessionId, sessionMeta, state, localHostname, t }) {
  const targetDeviceId = firstTruthyString2([
    sessionMeta?.targetDeviceId,
    sessionMeta?.executionTarget?.deviceId,
    state.sessionTargetMeta?.[sessionId]?.deviceId
  ]);
  const deviceLists = collectStateDevices(state);
  const matchedDevices = targetDeviceId ? deviceLists.filter((dev) => dev && String(dev.deviceId || dev.id || "").trim() === targetDeviceId) : [];
  const currentDeviceId = String(state.deviceState?.deviceId || "").trim();
  const isCurrentPc = Boolean(
    targetDeviceId && (currentDeviceId && targetDeviceId === currentDeviceId || matchedDevices.some((dev) => dev.isCurrent || dev.current))
  );
  if (isCurrentPc) {
    return {
      triggerIcon: h2(LaptopIcon, { size: 16 }),
      triggerLabel: localHostname,
      triggerDotClass: state.tunnelConnected ? "dshc-machineDot dshc-machineDotOnline" : "dshc-machineDot",
      envSubtitle: t("sessionEnv.cloudLocalSubtitle"),
      locationHint: state.tunnelConnected ? "" : t("machine.offline")
    };
  }
  const matchedOther = matchedDevices[0] || null;
  if (matchedOther) {
    const fallbackName = matchedDevices.map((d) => d.name || d.hostname).find((v) => typeof v === "string" && v.trim());
    const resolvedName = firstTruthyString2([
      matchedOther.name,
      matchedOther.hostname,
      fallbackName,
      matchedOther.deviceId,
      matchedOther.id,
      targetDeviceId
    ]);
    const online = (0, import_device_status4.isDeviceOnline)(matchedOther);
    return {
      triggerIcon: h2(ServerIcon, { size: 16 }),
      triggerLabel: resolvedName,
      triggerDotClass: online ? "dshc-machineDot dshc-machineDotOnline" : "dshc-machineDot",
      envSubtitle: t("sessionEnv.deviceSubtitle"),
      locationHint: online ? "" : t("machine.offline")
    };
  }
  return {
    triggerIcon: h2(ServerIcon, { size: 16 }),
    triggerLabel: targetDeviceId || t("sessionEnv.unknownDevice"),
    triggerDotClass: "dshc-machineDot",
    envSubtitle: t("sessionEnv.deviceSubtitle"),
    locationHint: t("machine.removed")
  };
}
function resolveActiveSshMachine(remoteMachines, remoteCurrentId, remoteStatus) {
  if (!remoteStatus?.connected) return null;
  const sshConnectedId = String(remoteStatus.machineId || remoteCurrentId || "");
  const list = Array.isArray(remoteMachines) ? remoteMachines : [];
  const matched = list.find((m) => String(m?.id || "") === sshConnectedId);
  if (matched) return matched;
  return remoteStatus.host ? { id: sshConnectedId || "ssh", name: remoteStatus.host, host: remoteStatus.host } : null;
}
var MIRROR_CACHE_LIMIT = 256;
var MIRROR_CACHE_TTL_MS = 6e4;
var pendingMirrors = /* @__PURE__ */ new Map();
var resolvedMirrors = /* @__PURE__ */ new Map();
function isMirrorWorkspacePath(cwd) {
  return typeof cwd === "string" && cwd.replaceAll("\\", "/").includes("/remote-workspaces/");
}
function readCachedMirrorHost(cwd) {
  const entry = resolvedMirrors.get(cwd);
  if (!entry) return void 0;
  if (entry.expiresAt <= Date.now()) {
    resolvedMirrors.delete(cwd);
    return void 0;
  }
  resolvedMirrors.delete(cwd);
  resolvedMirrors.set(cwd, entry);
  return entry.host;
}
function writeCachedMirrorHost(cwd, host) {
  resolvedMirrors.delete(cwd);
  resolvedMirrors.set(cwd, { host, expiresAt: Date.now() + MIRROR_CACHE_TTL_MS });
  if (resolvedMirrors.size > MIRROR_CACHE_LIMIT) {
    const oldest = resolvedMirrors.keys().next().value;
    if (oldest !== void 0) resolvedMirrors.delete(oldest);
  }
}
function useSessionSshHost(cwd) {
  const mirrorPath = isMirrorWorkspacePath(cwd);
  const cached = mirrorPath && cwd ? readCachedMirrorHost(cwd) : void 0;
  const [resolved, setResolved] = React2.useState(() => ({
    cwd: cached !== void 0 && cwd ? cwd : "",
    host: cached ?? ""
  }));
  React2.useEffect(() => {
    if (!mirrorPath || !cwd || typeof fetch !== "function") return;
    const hit = readCachedMirrorHost(cwd);
    if (hit !== void 0) {
      setResolved((prev) => prev.cwd === cwd && prev.host === hit ? prev : { cwd, host: hit });
      return;
    }
    let active = true;
    let query = pendingMirrors.get(cwd);
    if (!query) {
      query = fetch("/api/dsh-remote/resolve-mirror?local=" + encodeURIComponent(cwd)).then(async (response) => {
        if (!response.ok) return "";
        const data = await response.json();
        const host = data?.mode === "remote" && typeof data.host === "string" ? data.host : "";
        writeCachedMirrorHost(cwd, host);
        return host;
      }).catch(() => "").finally(() => pendingMirrors.delete(cwd));
      pendingMirrors.set(cwd, query);
    }
    void query.then((host) => {
      if (active) setResolved({ cwd, host });
    });
    return () => {
      active = false;
    };
  }, [cwd, mirrorPath]);
  if (!mirrorPath || !cwd) return "";
  if (cached !== void 0) return cached;
  return cwd === resolved.cwd ? resolved.host : "";
}
function resolveConversationEnvironment({
  sessionId,
  activeSessionDecoded,
  badgeKind,
  sessionMeta,
  state,
  localHostname,
  sshHost,
  t
}) {
  if (!activeSessionDecoded) {
    if (sshHost) {
      return {
        triggerIcon: h2(ServerIcon, { size: 16 }),
        triggerLabel: sshHost,
        triggerDotClass: "dshc-machineDot dshc-machineDotOnline",
        envSubtitle: t("sessionEnv.sshSubtitle"),
        locationHint: ""
      };
    }
    return {
      triggerIcon: h2(LaptopIcon, { size: 16 }),
      triggerLabel: localHostname,
      triggerDotClass: "dshc-machineDot dshc-machineDotOnline",
      envSubtitle: t("sessionEnv.localSubtitle"),
      locationHint: ""
    };
  }
  if (badgeKind === "cloud-unconfirmed") {
    return {
      triggerIcon: h2(CloudOutlineIcon, { size: 16 }),
      triggerLabel: t("badge.unconfirmed"),
      triggerDotClass: "dshc-machineDot",
      envSubtitle: t("sessionEnv.unknownDevice"),
      locationHint: t("machine.needsReview")
    };
  }
  if (badgeKind === "cloud-live-peer") {
    const peer = resolveLivePeerDisplayInfo({
      entityId: sessionId,
      meta: sessionMeta,
      state,
      fallback: t("cloudShare.unknownPeerDevice")
    });
    return {
      triggerIcon: h2(ServerIcon, { size: 16 }),
      triggerLabel: peer.displayName,
      triggerDotClass: peer.online ? "dshc-machineDot dshc-machineDotOnline" : "dshc-machineDot",
      envSubtitle: t("sessionEnv.livePeerSubtitle", { device: peer.displayName }),
      locationHint: peer.online ? "" : t("machine.offline")
    };
  }
  if (badgeKind === "cloud-sandbox") {
    return {
      triggerIcon: h2(CloudOutlineIcon, { size: 16 }),
      triggerLabel: t("machine.cloud"),
      triggerDotClass: "dshc-machineDot dshc-machineDotCloud",
      envSubtitle: t("sessionEnv.cloudSandboxSubtitle"),
      locationHint: ""
    };
  }
  return resolveCloudLocalConversationEnv({ sessionId, sessionMeta, state, localHostname, t });
}
function findActiveSshMachine(activeTarget, remoteMachines, sshConnectedId, remoteStatus) {
  if (activeTarget !== "local" || !remoteStatus?.connected) return null;
  const matched = remoteMachines.find((m) => String(m?.id || "") === sshConnectedId);
  return matched || resolveActiveSshMachine(remoteMachines, sshConnectedId, remoteStatus);
}
function locationHintKey(id) {
  if (id === "cloud-sandbox") return "machine.cloudFiles";
  if (id === "local") return "machine.thisPc";
  return id.startsWith("ssh:") ? "machine.sshFiles" : "machine.pairedFiles";
}
function findPairedTarget(devices, target, deviceId) {
  if (target !== "cloud-local-target" || !deviceId) return null;
  return devices.find((dev) => String(dev.deviceId || dev.id || "") === String(deviceId));
}
function resolveHeroEnvironment({ state, localHostname, otherCloudDevices, remoteMachines, remoteCurrentId, remoteStatus, t }) {
  const rawTarget = state.signedIn ? state.executionTarget : "local";
  const targetDeviceId = String(state.targetDeviceId || "").trim();
  const activeTarget = rawTarget === "cloud-local-target" && !targetDeviceId ? "local" : rawTarget;
  const selectedCloudDev = findPairedTarget(otherCloudDevices, activeTarget, targetDeviceId);
  const sshConnectedId = remoteStatus?.connected ? String(remoteStatus.machineId || remoteCurrentId || "") : "";
  const activeSshMachine = findActiveSshMachine(activeTarget, remoteMachines, sshConnectedId, remoteStatus);
  let triggerIcon = h2(LaptopIcon, { size: 16 });
  let triggerLabel = localHostname;
  let triggerDotClass = "dshc-machineDot dshc-machineDotOnline";
  let selectedTopId = "local";
  if (activeTarget === "cloud-sandbox") {
    triggerIcon = h2(CloudOutlineIcon, { size: 16 });
    triggerLabel = t("machine.cloud");
    triggerDotClass = "dshc-machineDot dshc-machineDotCloud";
    selectedTopId = "cloud-sandbox";
  } else if (selectedCloudDev) {
    const online = (0, import_device_status4.isDeviceOnline)(selectedCloudDev);
    const devId = selectedCloudDev.deviceId || selectedCloudDev.id;
    triggerIcon = h2(ServerIcon, { size: 16 });
    triggerLabel = String(selectedCloudDev.name || selectedCloudDev.hostname || devId);
    triggerDotClass = online ? "dshc-machineDot dshc-machineDotOnline" : "dshc-machineDot";
    selectedTopId = `cloud-dev:${devId}`;
  } else if (activeTarget === "cloud-local-target") {
    triggerIcon = h2(ServerIcon, { size: 16 });
    triggerLabel = targetDeviceId;
    triggerDotClass = "dshc-machineDot";
    selectedTopId = `cloud-dev:${targetDeviceId}`;
  } else if (activeSshMachine) {
    triggerIcon = h2(ServerIcon, { size: 16 });
    triggerLabel = String(activeSshMachine.name || activeSshMachine.host);
    triggerDotClass = "dshc-machineDot dshc-machineDotOnline";
    selectedTopId = `ssh:${activeSshMachine.id}`;
  }
  const reason = targetUnavailable(state, activeTarget, activeTarget === "cloud-local-target" ? targetDeviceId : "");
  return {
    locationHint: t(reason || locationHintKey(selectedTopId)),
    activeTarget,
    sshConnectedId,
    activeSshMachine,
    triggerIcon,
    triggerLabel,
    triggerDotClass,
    selectedTopId
  };
}
function buildLocalSwitchEntry({ state, switching, confirming = false, t }) {
  if (!state.signedIn) {
    return {
      id: "session:signin-to-cloud",
      icon: h2(CloudOutlineIcon, { size: 16 }),
      label: h2(
        "span",
        { className: "dshc-menuRow" },
        h2("span", { className: "dshc-menuRowTitle" }, t("sessionEnv.signInMoveToCloud")),
        h2("span", { className: "dshc-menuMeta" }, t("machine.signedOut"))
      )
    };
  }
  const unavailableReason = targetUnavailable(state, "cloud-sandbox", "");
  const titleText = t(
    confirming ? "sessionEnv.confirmingSwitch" : switching ? "sessionEnv.switchingToCloud" : "sessionEnv.moveToCloudAction"
  );
  return {
    id: "session:transfer-to-cloud",
    disabled: Boolean(switching || confirming || unavailableReason),
    icon: h2(CloudOutlineIcon, { size: 16 }),
    label: unavailableReason ? h2(
      "span",
      { className: "dshc-menuRow" },
      h2("span", { className: "dshc-menuRowTitle" }, titleText),
      h2("span", { className: "dshc-menuMeta" }, t(unavailableReason))
    ) : titleText
  };
}
function buildCloudToLocalSwitchEntry({ switching, confirming = false, t }) {
  const labelText = t(
    confirming ? "sessionEnv.confirmingSwitch" : switching ? "sessionEnv.switchingToLocal" : "sessionEnv.moveToLocalAction"
  );
  return {
    id: "session:transfer-to-local",
    disabled: Boolean(switching || confirming),
    icon: h2(LaptopIcon, { size: 16 }),
    label: labelText
  };
}
function buildConversationMenuItems({
  state,
  activeSessionDecoded,
  switching = false,
  confirming = false,
  triggerLabel,
  envSubtitle,
  locationHint = "",
  triggerDotClass,
  t
}) {
  const headerEntry = {
    type: "label",
    id: "session-env-header",
    text: h2(
      "div",
      { className: "dshc-sessionEnvHeader", "data-session-env-header": "true" },
      h2(
        "div",
        { className: "dshc-sessionEnvInfo" },
        h2("span", { className: "dshc-sessionEnvTitle" }, triggerLabel),
        h2("span", { className: "dshc-sessionEnvSub" }, envSubtitle),
        locationHint ? h2("span", { className: "dshc-locationHint" }, locationHint) : null
      ),
      h2("span", { className: triggerDotClass, "aria-hidden": "true" })
    )
  };
  const sepEntry = { type: "separator", id: "session-env-sep" };
  const transferEntry = activeSessionDecoded ? state.signedIn ? buildCloudToLocalSwitchEntry({ switching, confirming, t }) : buildLocalSwitchEntry({ state, switching, confirming, t }) : buildLocalSwitchEntry({ state, switching, confirming, t });
  return [headerEntry, sepEntry, transferEntry];
}
function getWindowRef() {
  return globalThis?.window || (typeof globalThis?.shell !== "undefined" ? globalThis : null);
}
function getDesktopShell() {
  return getWindowRef()?.shell || globalThis?.shell || null;
}
function readDesktopHostname() {
  const host = getDesktopShell()?.hostname;
  return typeof host === "string" && host.trim() ? host.trim() : "";
}
function readSessionDirectory(sessionsSvc, sessionId) {
  const byId = sessionsSvc?.list?.getSnapshot?.()?.byId;
  const row = sessionId ? byId?.[sessionId] : null;
  return String(row?.presentation?.workingDirectory || row?.cwd || "").trim();
}
function openWorkspacePickerFlow(onOpenWorkspacePicker) {
  if (typeof onOpenWorkspacePicker === "function") {
    onOpenWorkspacePicker();
    return;
  }
  const doc = globalThis?.document;
  if (doc && typeof doc.querySelector === "function") {
    const chip = doc.querySelector('[data-composer-flow] [aria-haspopup="menu"]:not([data-cloud-target-selector])');
    if (chip && typeof chip.click === "function") {
      chip.click();
      return;
    }
  }
  const nativePick = getDesktopShell()?.pickWorkspaceDirectory;
  if (typeof nativePick === "function") {
    void nativePick();
  }
}
function openSettingsSection(sectionId) {
  const shellOpen = getDesktopShell()?.openSettings;
  if (typeof shellOpen === "function") {
    void shellOpen(sectionId);
    return;
  }
  const doc = globalThis?.document;
  if (!doc || typeof doc.querySelector !== "function") return;
  const sectionBtn = doc.querySelector(`[data-dsh-settings-section="${sectionId}"]`);
  if (sectionBtn && typeof sectionBtn.click === "function") {
    sectionBtn.click();
    return;
  }
  const trigger = doc.querySelector("[data-dsh-settings-trigger]");
  if (trigger && typeof trigger.click === "function") {
    trigger.click();
    setTimeout(() => {
      const delayedBtn = doc.querySelector(`[data-dsh-settings-section="${sectionId}"]`);
      if (delayedBtn && typeof delayedBtn.click === "function") delayedBtn.click();
    }, 30);
  }
}
async function requestSshSelection(machineId, fallbackError) {
  let errMsg = "";
  try {
    const res = await fetch("/api/dsh-remote/current", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: machineId })
    });
    let body = null;
    try {
      body = res && typeof res.json === "function" ? await res.json() : null;
    } catch {
      body = null;
    }
    if (!res || !res.ok || body && body.ok === false) {
      errMsg = typeof body?.error === "string" && body.error.trim() ? body.error.trim() : fallbackError;
    }
  } catch (err) {
    errMsg = err && typeof err === "object" && typeof err.message === "string" && err.message.trim() ? err.message.trim() : fallbackError;
  }
  return errMsg ? { ok: false, error: errMsg } : { ok: true, error: "" };
}
function resolveLocalWorkspaceId(workspacesSvc) {
  const snap = workspacesSvc?.list?.getSnapshot?.();
  const items = Array.isArray(snap?.items) ? snap.items : [];
  const localItem = items.find((item) => item && typeof item.workspaceId === "string" && !decodeCloudId(item.workspaceId));
  return localItem ? localItem.workspaceId : "";
}
function pickExpectedSpaceId(state) {
  if (typeof state?.activeSpaceId === "string" && state.activeSpaceId.trim()) {
    return state.activeSpaceId.trim();
  }
  const first = Array.isArray(state?.spaces) ? state.spaces[0] : null;
  return String(first?.spaceId || first?.id || "").trim();
}
function normalizeSessionMode(rawMode, execKind) {
  const mode = typeof rawMode === "string" ? rawMode.trim() : "";
  if (mode === "local-target" || mode === "cloud-local-target" || execKind === "local-daemon") {
    return "cloud-local-target";
  }
  if (mode === "sandbox" || mode === "cloud-sandbox") return "cloud-sandbox";
  if (mode === "local" || mode === "cloud-unconfirmed") return mode;
  return "";
}
function resolveSessionMetaSource(raw, sessionsSvc, createdId) {
  const resObj = raw && typeof raw === "object" ? raw.value && typeof raw.value === "object" ? raw.value : raw : null;
  const listed = createdId ? sessionsSvc?.list?.getSnapshot?.()?.byId?.[createdId] || null : null;
  return { resObj, listed };
}
function firstDefined(values) {
  for (const val of values) {
    if (val !== void 0 && val !== null) return val;
  }
  return void 0;
}
function collectMetaModeAndSpace(resObj, storeMeta, listed, inStoreMode, parsed) {
  const rawMode = firstDefined([
    resObj?.targetMode,
    resObj?.executionTarget?.kind,
    listed?.targetMode,
    storeMeta?.mode,
    inStoreMode
  ]);
  const execKind = firstDefined([resObj?.executionTarget?.kind, listed?.executionTarget?.kind]);
  const mode = normalizeSessionMode(rawMode, execKind);
  const spaceId = firstTruthyString2([resObj?.spaceId, storeMeta?.spaceId, listed?.spaceId, parsed?.spaceId]);
  return { mode, spaceId };
}
function collectMetaDeviceId(resObj, storeMeta, listed) {
  return firstTruthyString2([
    resObj?.targetDeviceId,
    resObj?.executionTarget?.deviceId,
    resObj?.deviceId,
    listed?.targetDeviceId,
    listed?.executionTarget?.deviceId,
    storeMeta?.deviceId
  ]);
}
function extractActualSessionMeta(createdId, raw, cloudState, sessionsSvc) {
  const { resObj, listed } = resolveSessionMetaSource(raw, sessionsSvc, createdId);
  const storeMeta = createdId ? cloudState?.sessionTargetMeta?.[createdId] || null : null;
  const inStoreMode = createdId ? String(cloudState?.sessionTargets?.[createdId] || "") : "";
  const parsed = createdId ? decodeCloudId(createdId) : null;
  const { mode, spaceId } = collectMetaModeAndSpace(resObj, storeMeta, listed, inStoreMode, parsed);
  const deviceId = collectMetaDeviceId(resObj, storeMeta, listed);
  const pending = parsed && (!mode || mode === "cloud-local-target" && !deviceId);
  return { mode: pending ? "cloud-unconfirmed" : mode, spaceId, deviceId, hasStoreRecord: Boolean(inStoreMode) };
}
function needsCloudSessionRebind({ nextTarget, nextDeviceId, nextSpaceId, prevDeviceId, sessionId, parsed, state }) {
  if (!sessionId || !parsed) return true;
  if (nextSpaceId && parsed.spaceId !== nextSpaceId) return true;
  if (nextTarget === "cloud-sandbox") {
    return state?.sessionTargets?.[sessionId] !== "cloud-sandbox" || Boolean(state?.sessionTargetMeta?.[sessionId]?.deviceId);
  }
  const knownDeviceId = state?.sessionTargetMeta?.[sessionId]?.deviceId || prevDeviceId;
  return state?.sessionTargets?.[sessionId] !== "cloud-local-target" || nextDeviceId !== knownDeviceId;
}
function needsTargetSessionRebind({ nextTarget, nextDeviceId, nextSpaceId, prevTarget, prevDeviceId, sessionId, state }) {
  const parsed = sessionId ? decodeCloudId(sessionId) : null;
  if (nextTarget === "cloud-sandbox" || nextTarget === "cloud-local-target") {
    return needsCloudSessionRebind({ nextTarget, nextDeviceId, nextSpaceId, prevDeviceId, sessionId, parsed, state });
  }
  return Boolean(parsed) || prevTarget !== "local" && Boolean(sessionId);
}
function extractCreatedSessionId(res) {
  if (typeof res === "string") return res.trim();
  if (res && typeof res === "object") {
    if (res.ok === false) return "";
    if (typeof res.value?.sessionId === "string") return res.value.sessionId.trim();
    if (typeof res.sessionId === "string") return res.sessionId.trim();
  }
  return "";
}
function extractCreateError(res) {
  return res && typeof res === "object" && res.ok === false ? res.error?.message || "" : "";
}
function matchesCloudLocalTarget({ nextDeviceId, actualMeta }) {
  if (actualMeta.mode && actualMeta.mode !== "cloud-local-target") return false;
  if (!actualMeta.deviceId || nextDeviceId && actualMeta.deviceId !== nextDeviceId) return false;
  return true;
}
function matchesTargetSession({ nextTarget, nextSpaceId, nextDeviceId, createdId, actualMeta }) {
  if (!createdId) return nextTarget === "local";
  const parsedCloud = decodeCloudId(createdId);
  if (nextTarget === "local") {
    return !parsedCloud && (!actualMeta.mode || actualMeta.mode === "local");
  }
  if (!parsedCloud) return false;
  if (nextSpaceId && (parsedCloud.spaceId !== nextSpaceId || actualMeta.spaceId && actualMeta.spaceId !== nextSpaceId)) {
    return false;
  }
  if (actualMeta.mode === "cloud-unconfirmed") return true;
  if (nextTarget === "cloud-sandbox") {
    return (!actualMeta.mode || actualMeta.mode === "cloud-sandbox") && !actualMeta.deviceId;
  }
  if (nextTarget === "cloud-local-target") {
    return matchesCloudLocalTarget({ nextDeviceId, actualMeta });
  }
  return false;
}
async function createBoundBlankSession({ nextTarget, sessionsSvc, uiWorkspaceSvc, workspacesSvc, connectionSvc }) {
  if (nextTarget === "local") {
    const localWsId = resolveLocalWorkspaceId(workspacesSvc);
    if (localWsId && typeof sessionsSvc?.create === "function") {
      const res = await sessionsSvc.create({ workspaceId: localWsId });
      const createdId = extractCreatedSessionId(res);
      return createdId ? { attempted: true, ok: true, sessionId: createdId, raw: res } : { attempted: true, ok: false, error: extractCreateError(res) };
    }
    if (typeof uiWorkspaceSvc?.openNoDirectory === "function") {
      await uiWorkspaceSvc.openNoDirectory();
      return { attempted: true, ok: true, sessionId: "", raw: null };
    }
    return { attempted: false, ok: true, sessionId: "", raw: null };
  }
  if (typeof sessionsSvc?.create === "function") {
    const res = await sessionsSvc.create({});
    const createdId = extractCreatedSessionId(res);
    return createdId ? { attempted: true, ok: true, sessionId: createdId, raw: res } : { attempted: true, ok: false, error: extractCreateError(res) };
  }
  if (typeof connectionSvc?.rpc?.call === "function") {
    const res = await connectionSvc.rpc.call("/api", "session/create", { args: {} });
    const createdId = extractCreatedSessionId(res);
    return createdId ? { attempted: true, ok: true, sessionId: createdId, raw: res } : { attempted: true, ok: false, error: extractCreateError(res) };
  }
  return { attempted: false, ok: true, sessionId: "", raw: null };
}
async function pickDirectoryPath(uiWorkspaceSvc) {
  const picker = typeof uiWorkspaceSvc?.selectDirectory === "function" ? () => uiWorkspaceSvc.selectDirectory() : typeof uiWorkspaceSvc?.pickDirectory === "function" ? () => uiWorkspaceSvc.pickDirectory() : null;
  if (!picker) return "";
  const chosenPath = await picker();
  return typeof chosenPath === "string" && chosenPath.trim() ? chosenPath : "";
}

// vendor/dsh-cloud/client-src/remote-host-registry.js
var REMOTE_HOST_TTL_MS = 3e4;
var INITIAL_SNAPSHOT = Object.freeze({
  presentHostName: "",
  machines: Object.freeze([]),
  currentId: "",
  status: null,
  fetchedAt: 0
});
function resolveFetch(fetchImpl) {
  if (typeof fetchImpl === "function") return fetchImpl;
  return typeof fetch === "function" ? fetch : null;
}
function createRemoteHostRegistry(options = {}) {
  const ttlMs = Number.isFinite(options.ttlMs) && Number(options.ttlMs) >= 0 ? Number(options.ttlMs) : REMOTE_HOST_TTL_MS;
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  let snapshot = INITIAL_SNAPSHOT;
  const listeners = /* @__PURE__ */ new Set();
  let inFlight = null;
  let hostProbeStarted = false;
  const emit = () => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
      }
    }
  };
  const commit = (next) => {
    snapshot = next;
    emit();
  };
  const getSnapshot = () => snapshot;
  const subscribe = (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const ensurePresentHostName = (opts = {}) => {
    if (hostProbeStarted || readDesktopHostname() || !getWindowRef()) return;
    const fn = resolveFetch(opts.fetchImpl ?? options.fetchImpl);
    if (!fn) return;
    hostProbeStarted = true;
    void Promise.resolve(fn("/api/present.host")).then((res) => res && res.ok && typeof res.json === "function" ? res.json() : null).then((data) => {
      const name2 = typeof data?.name === "string" ? data.name.trim() : "";
      if (name2 && name2 !== snapshot.presentHostName) {
        commit({ ...snapshot, presentHostName: name2 });
      }
    }).catch(() => {
    });
  };
  const refreshIfStale = async (opts = {}) => {
    const force = opts.force === true;
    if (!getWindowRef()) return snapshot;
    const fn = resolveFetch(opts.fetchImpl ?? options.fetchImpl);
    if (!fn) return snapshot;
    const age = snapshot.fetchedAt > 0 ? now() - snapshot.fetchedAt : Infinity;
    if (!force && age >= 0 && age < ttlMs) {
      return snapshot;
    }
    if (inFlight) return inFlight;
    let request = null;
    request = (async () => {
      try {
        const res = await fn("/api/dsh-remote/status");
        const data = res && res.ok && typeof res.json === "function" ? await res.json() : null;
        if (data && typeof data === "object") {
          const nextMachines = Array.isArray(data.machines) ? data.machines : snapshot.machines;
          const nextCurrentId = typeof data.currentId === "string" ? data.currentId : data.currentId === null ? "" : typeof data.machineId === "string" ? data.machineId : snapshot.currentId;
          commit({
            ...snapshot,
            machines: nextMachines,
            currentId: nextCurrentId,
            status: data,
            fetchedAt: now()
          });
        }
      } catch {
      } finally {
        if (inFlight === request) inFlight = null;
      }
      return snapshot;
    })();
    inFlight = request;
    return request;
  };
  const applySshSelection = ({ machineId = "", connected = false } = {}) => {
    const nextId = String(machineId || "");
    commit({
      ...snapshot,
      currentId: nextId,
      status: { ...snapshot.status || {}, connected: Boolean(connected), machineId: nextId, currentId: nextId || null },
      fetchedAt: 0
    });
  };
  const invalidate = () => {
    if (snapshot.fetchedAt !== 0) {
      snapshot = { ...snapshot, fetchedAt: 0 };
    }
  };
  const reset = () => {
    snapshot = INITIAL_SNAPSHOT;
    inFlight = null;
    hostProbeStarted = false;
    emit();
  };
  return {
    getSnapshot,
    subscribe,
    ensurePresentHostName,
    refreshIfStale,
    applySshSelection,
    invalidate,
    reset
  };
}
var remoteHostRegistry = createRemoteHostRegistry();

// vendor/dsh-cloud/client-src/multiplexer-boot.js
var import_cloud_multiplexer3 = __toESM(require_cloud_multiplexer(), 1);

// vendor/dsh-cloud/client-src/multiplexer-peer-refresh.js
var import_device_status5 = __toESM(require_device_status(), 1);
function extractOnlinePeerKey(dev, selfDeviceId, selfMachineId) {
  if (!dev || typeof dev !== "object" || dev.isCurrent || dev.current) return "";
  const devId = String(dev.deviceId || dev.id || "").trim();
  const machineId = String(dev.machineId || "").trim();
  if (selfDeviceId && devId === selfDeviceId || selfMachineId && machineId === selfMachineId) {
    return "";
  }
  return (0, import_device_status5.isDeviceOnline)(dev) ? machineId || devId : "";
}
function collectOnlinePeerKeys(state) {
  const keys = /* @__PURE__ */ new Set();
  if (!state || typeof state !== "object") return keys;
  const selfDeviceId = String(state.deviceState?.deviceId || "").trim();
  const selfMachineId = String(state.machineId || state.cloudShare?.machineId || state.deviceState?.machineId || "").trim();
  const list = [
    ...Array.isArray(state.serverDevices) ? state.serverDevices : [],
    ...Array.isArray(state.devices) ? state.devices : []
  ];
  for (const dev of list) {
    const key = extractOnlinePeerKey(dev, selfDeviceId, selfMachineId);
    if (key) keys.add(key);
  }
  return keys;
}
function hasNewlyOnlinePeer(prevKeys, nextKeys) {
  for (const key of nextKeys) {
    if (!prevKeys.has(key)) return true;
  }
  return false;
}
function createPeerRefreshTracker({ refreshSessions, isDisposed, hasActiveCloud }) {
  let knownOnlinePeerKeys = /* @__PURE__ */ new Set();
  let deferredScheduled = false;
  let refreshEpoch = 0;
  const cancel = () => {
    refreshEpoch += 1;
    deferredScheduled = false;
  };
  const reset = () => {
    knownOnlinePeerKeys = /* @__PURE__ */ new Set();
    cancel();
  };
  const runNow = () => {
    cancel();
    if (isDisposed() || typeof refreshSessions !== "function") return;
    try {
      void Promise.resolve(refreshSessions()).catch(() => {
      });
    } catch {
    }
  };
  const schedule = () => {
    if (isDisposed() || deferredScheduled || typeof refreshSessions !== "function") return;
    deferredScheduled = true;
    const scheduledEpoch = ++refreshEpoch;
    void Promise.resolve().then(() => {
      if (isDisposed() || scheduledEpoch !== refreshEpoch) return;
      deferredScheduled = false;
      if (!hasActiveCloud()) return;
      runNow();
    });
  };
  const snapshotPeers = (state) => {
    knownOnlinePeerKeys = collectOnlinePeerKeys(state);
  };
  const observePeers = (state) => {
    const nextPeers = collectOnlinePeerKeys(state);
    const appeared = hasNewlyOnlinePeer(knownOnlinePeerKeys, nextPeers);
    knownOnlinePeerKeys = nextPeers;
    if (appeared && hasActiveCloud()) {
      schedule();
    }
  };
  return { cancel, reset, runNow, schedule, snapshotPeers, observePeers };
}

// vendor/dsh-cloud/client-src/harness-rpc-backend.js
var nextIdCounter = 0;
function trimTrailingSlashes(url) {
  return String(url || "").replace(/\/+$/, "");
}
function nextCorrelationId() {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return cryptoObj.randomUUID();
  }
  nextIdCounter += 1;
  return `wisle-${Date.now()}-${nextIdCounter}`;
}
function createMarkedStreamError(message, marker) {
  const err = (
    /** @type {Error & { code?: string, details?: any, dshRemoteStreamFailure?: any }} */
    new Error(message)
  );
  err.code = marker.kind === "remote" ? marker.code : "gateway/carrier-lost";
  if (marker.kind === "remote") err.details = marker.details;
  err.dshRemoteStreamFailure = marker;
  return err;
}
function extractAbortSignal(signalOrOpts) {
  if (!signalOrOpts || typeof signalOrOpts !== "object") return void 0;
  const obj = (
    /** @type {any} */
    signalOrOpts
  );
  if (typeof obj.aborted === "boolean" && typeof obj.addEventListener === "function") {
    return (
      /** @type {AbortSignal} */
      obj
    );
  }
  if (obj.signal && typeof obj.signal.aborted === "boolean") {
    return obj.signal;
  }
  return void 0;
}
function resolveRemoteMuxWsUrl(baseUrl, channel = "/api", locationObj) {
  const root = trimTrailingSlashes(baseUrl);
  const cleanChannel = `/${trimTrailingSlashes(String(channel || "/api")).replace(/^\/+/, "")}`;
  if (root) {
    const target = `${root}${cleanChannel}/remote.mux`;
    const parsed = new URL(target, "http://127.0.0.1");
    parsed.protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
    return parsed.toString();
  }
  const win = typeof globalThis !== "undefined" ? (
    /** @type {any} */
    globalThis.window
  ) : null;
  const loc = locationObj || win?.location || globalThis.location;
  if (loc && typeof loc.host === "string" && loc.host) {
    const wsProto = loc.protocol === "https:" ? "wss:" : "ws:";
    return `${wsProto}//${loc.host}${cleanChannel}/remote.mux`;
  }
  return `ws://127.0.0.1${cleanChannel}/remote.mux`;
}
function createStreamInbox() {
  const entries = [];
  let waiter = null;
  let closed = false;
  const wake = () => {
    const fn = waiter;
    waiter = null;
    if (fn) fn();
  };
  return {
    pushItem(value) {
      if (closed) return;
      entries.push({ kind: "item", value });
      wake();
    },
    end() {
      if (closed) return;
      closed = true;
      entries.push({ kind: "end" });
      wake();
    },
    fail(error) {
      if (closed) return;
      closed = true;
      entries.push({ kind: "error", error });
      wake();
    },
    async next() {
      while (entries.length === 0) {
        await new Promise((resolve) => {
          waiter = () => resolve(void 0);
        });
      }
      return entries.shift();
    }
  };
}
function handleServerMuxFrame(text, streams) {
  if (typeof text !== "string") {
    throw createMarkedStreamError("api gateway: Remote stream WebSocket requires text messages", { kind: "carrier" });
  }
  const frame = JSON.parse(text);
  const stream = frame && typeof frame === "object" ? streams.get(frame.streamId) : null;
  if (!stream) return;
  if (frame.type === "item") {
    stream.inbox.pushItem(frame.value);
    return;
  }
  stream.stopPump?.();
  if (frame.type === "end") {
    stream.inbox.end();
    return;
  }
  if (frame.type === "error") {
    const errObj = frame.error && typeof frame.error === "object" ? frame.error : {};
    const msg = typeof errObj.message === "string" ? errObj.message : "Remote stream error";
    const code = typeof errObj.code === "string" ? errObj.code : "gateway/internal";
    const details = errObj.details && typeof errObj.details === "object" ? errObj.details : {};
    stream.inbox.fail(createMarkedStreamError(msg, { kind: "remote", code, details }));
  }
}
function pumpStreamUplink(socket, streamId, uplink, signal, inbox) {
  let stopping = false;
  const iterator = uplink[Symbol.asyncIterator]();
  const stop = () => {
    stopping = true;
    void iterator.return?.().catch(() => void 0);
  };
  const onAbort = () => stop();
  signal?.addEventListener?.("abort", onAbort, { once: true });
  const done = (async () => {
    try {
      while (!stopping && !signal?.aborted && socket.readyState === 1) {
        const next = await iterator.next();
        if (stopping || signal?.aborted || socket.readyState !== 1) return;
        if (next.done) {
          socket.send(JSON.stringify({ type: "end", streamId }));
          return;
        }
        socket.send(JSON.stringify({ type: "item", streamId, value: next.value }));
      }
    } catch (error) {
      inbox.fail(error);
    } finally {
      signal?.removeEventListener?.("abort", onAbort);
    }
  })();
  return { stop, done };
}
var DEFAULT_WS_CONNECT_TIMEOUT_MS = 1e4;
function createRemoteMuxSocketClient({ wsUrl, protocols, wsFactory, connectTimeoutMs = DEFAULT_WS_CONNECT_TIMEOUT_MS }) {
  let activeSocket = null;
  let connectingSocket = null;
  let connectingPromise = null;
  let cancelConnecting = null;
  let disposed = false;
  const streams = /* @__PURE__ */ new Map();
  const effectiveConnectTimeoutMs = Number.isFinite(connectTimeoutMs) && Number(connectTimeoutMs) > 0 ? Number(connectTimeoutMs) : DEFAULT_WS_CONNECT_TIMEOUT_MS;
  const failAllStreams = (error) => {
    for (const stream of streams.values()) {
      stream.stopPump?.();
      stream.inbox.fail(error);
    }
    streams.clear();
  };
  const closeSocketQuietly = (socket, code, reason) => {
    if (!socket) return;
    try {
      socket.close?.(code, reason);
    } catch {
    }
  };
  const openPhysicalSocket = () => {
    const createWs = typeof wsFactory === "function" ? wsFactory : (url, protos) => {
      const WsCtor = globalThis.WebSocket;
      if (typeof WsCtor !== "function") throw new Error("WebSocket is unavailable");
      return Array.isArray(protos) && protos.length > 0 ? new WsCtor(url, protos) : new WsCtor(url);
    };
    const socket = createWs(wsUrl, protocols);
    connectingSocket = socket;
    return new Promise((resolve, reject) => {
      let settled = false;
      let connectTimer = null;
      const clearConnectTimer = () => {
        if (connectTimer !== null) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
      };
      const dropSocket = (msg) => {
        clearConnectTimer();
        if (connectingSocket === socket) connectingSocket = null;
        if (cancelConnecting === abortInFlight) cancelConnecting = null;
        const carrierErr = createMarkedStreamError(msg, { kind: "carrier" });
        if (activeSocket === socket) {
          activeSocket = null;
          failAllStreams(carrierErr);
        }
        if (!settled) {
          settled = true;
          reject(carrierErr);
        }
      };
      const abortInFlight = (msg, closeCode = 1e3, closeReason = "reset") => {
        clearConnectTimer();
        if (connectingSocket === socket) connectingSocket = null;
        if (cancelConnecting === abortInFlight) cancelConnecting = null;
        if (!settled) {
          settled = true;
          reject(createMarkedStreamError(msg, { kind: "carrier" }));
        }
        closeSocketQuietly(socket, closeCode, closeReason);
      };
      cancelConnecting = abortInFlight;
      const onOpen = () => {
        clearConnectTimer();
        if (connectingSocket === socket) connectingSocket = null;
        if (cancelConnecting === abortInFlight) cancelConnecting = null;
        if (settled || disposed) {
          closeSocketQuietly(socket, 1e3, disposed ? "disposed" : "superseded");
          return;
        }
        settled = true;
        activeSocket = socket;
        resolve(socket);
      };
      const onMessage = (event) => {
        if (activeSocket !== socket) return;
        try {
          handleServerMuxFrame(event?.data, streams);
        } catch (err) {
          const carrierErr = createMarkedStreamError("api gateway: invalid Remote stream frame", { kind: "carrier" });
          if (activeSocket === socket) activeSocket = null;
          failAllStreams(err instanceof Error ? err : carrierErr);
          closeSocketQuietly(socket, 4002, "invalid Remote stream frame");
        }
      };
      connectTimer = setTimeout(() => {
        connectTimer = null;
        if (settled) return;
        abortInFlight("api gateway: Remote stream WebSocket connect timeout", 4e3, "connect timeout");
      }, effectiveConnectTimeoutMs);
      socket.addEventListener("open", onOpen, { once: true });
      socket.addEventListener("message", onMessage);
      socket.addEventListener("error", () => dropSocket("api gateway: Remote stream WebSocket error"));
      socket.addEventListener("close", () => dropSocket("api gateway: Remote stream WebSocket closed"), { once: true });
    });
  };
  const ensureSocket = async (signal) => {
    if (disposed) {
      throw createMarkedStreamError("api gateway: Remote stream client disposed", { kind: "carrier" });
    }
    if (activeSocket && activeSocket.readyState === 1) return activeSocket;
    if (!connectingPromise) {
      const pending = openPhysicalSocket();
      const clearPending = () => {
        if (connectingPromise === pending) {
          connectingPromise = null;
        }
      };
      connectingPromise = pending;
      pending.then(clearPending, clearPending);
    }
    const currentPending = connectingPromise;
    if (!signal) return currentPending;
    if (signal.aborted) throw signal.reason || new Error("Aborted");
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(signal.reason || new Error("Aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
      currentPending.then(
        (sock) => {
          signal.removeEventListener("abort", onAbort);
          resolve(sock);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        }
      );
    });
  };
  const sendOpenFrame = (socket, streamId, endpoint, payload) => {
    if (!socket || socket.readyState !== 1) {
      if (activeSocket === socket) activeSocket = null;
      throw createMarkedStreamError("api gateway: Remote stream WebSocket is not open", { kind: "carrier" });
    }
    try {
      socket.send(JSON.stringify({
        type: "open",
        streamId,
        endpoint: String(endpoint || "").replace(/^\/+/, ""),
        payload: payload ?? {}
      }));
    } catch {
      if (activeSocket === socket) activeSocket = null;
      throw createMarkedStreamError("api gateway: Remote stream WebSocket send failed", { kind: "carrier" });
    }
  };
  const sendCancelFrame = (socket, streamId) => {
    if (!socket || socket.readyState !== 1) return;
    try {
      socket.send(JSON.stringify({ type: "cancel", streamId }));
    } catch {
    }
  };
  async function* drainStreamInbox(inbox, signal, onTerminal) {
    while (true) {
      const frame = await inbox.next();
      signal?.throwIfAborted?.();
      if (frame.kind === "item") {
        yield frame.value;
        continue;
      }
      onTerminal();
      if (frame.kind === "error") throw frame.error;
      return;
    }
  }
  async function* open(endpoint, payload, signal, uplink) {
    signal?.throwIfAborted?.();
    const streamId = nextCorrelationId();
    const inbox = createStreamInbox();
    const entry = { inbox };
    const onAbort = () => inbox.fail(signal?.reason || new Error("Aborted"));
    signal?.addEventListener?.("abort", onAbort, { once: true });
    let socket = null;
    let opened = false;
    let terminal = false;
    let pump = null;
    try {
      socket = await ensureSocket(signal);
      signal?.throwIfAborted?.();
      streams.set(streamId, entry);
      sendOpenFrame(socket, streamId, endpoint, payload);
      opened = true;
      if (uplink !== void 0) {
        pump = pumpStreamUplink(socket, streamId, uplink, signal, inbox);
        entry.stopPump = pump.stop;
      }
      yield* drainStreamInbox(inbox, signal, () => {
        terminal = true;
      });
    } finally {
      signal?.removeEventListener?.("abort", onAbort);
      streams.delete(streamId);
      pump?.stop();
      if (opened && !terminal) sendCancelFrame(socket, streamId);
      if (pump) await pump.done;
    }
  }
  const reset = (reason = "reset") => {
    const label = typeof reason === "string" && reason.trim() ? reason.trim() : "reset";
    const message = `api gateway: Remote stream WebSocket ${label}`;
    const prevActive = activeSocket;
    const prevConnecting = connectingSocket;
    const abortConnecting = cancelConnecting;
    activeSocket = null;
    connectingSocket = null;
    connectingPromise = null;
    cancelConnecting = null;
    failAllStreams(createMarkedStreamError(message, { kind: "carrier" }));
    if (abortConnecting) {
      abortConnecting(message, 1e3, label);
    } else if (prevConnecting && prevConnecting !== prevActive) {
      closeSocketQuietly(prevConnecting, 1e3, label);
    }
    closeSocketQuietly(prevActive, 1e3, label);
  };
  const dispose = () => {
    disposed = true;
    reset("disposed");
  };
  return { open, reset, dispose };
}
function setBinaryAttachmentAtPath(root, pathSegments, bytes) {
  let parent = root;
  let key = "value";
  for (const seg of pathSegments) {
    const current = Reflect.get(parent, key);
    if (!current || typeof current !== "object") {
      throw new TypeError("connection: invalid binary response path");
    }
    parent = current;
    key = seg;
  }
  Object.defineProperty(parent, key, {
    value: bytes,
    enumerable: true,
    writable: true,
    configurable: true
  });
}
async function parseMultipartServerResponse(response, expectedRpcId) {
  const form = await response.formData();
  const metadataRaw = form.get("metadata");
  if (typeof metadataRaw !== "string") {
    throw new TypeError("connection: invalid binary response fields");
  }
  const envelope = JSON.parse(metadataRaw);
  const decoded = unwrapServerEnvelope(envelope, expectedRpcId);
  if (!decoded.ok) return decoded;
  const root = { value: decoded.value };
  const attachments = Array.isArray(envelope.attachments) ? envelope.attachments : [];
  for (const att of attachments) {
    const part = form.get(att.part);
    if (part && typeof part === "object" && typeof part.arrayBuffer === "function" && Array.isArray(att.path)) {
      const bytes = new Uint8Array(await part.arrayBuffer());
      setBinaryAttachmentAtPath(root, att.path, bytes);
    }
  }
  return { ok: true, value: root.value };
}
function unwrapServerEnvelope(envelope, expectedRpcId) {
  if (envelope && typeof envelope === "object" && envelope.type === "server-response") {
    if (typeof envelope.rpcId === "string" && envelope.rpcId !== expectedRpcId) {
      return {
        ok: false,
        error: {
          code: "gateway/carrier-lost",
          message: "\u4E91\u7AEF\u54CD\u5E94\u6821\u9A8C\u5931\u8D25\uFF0C\u8BF7\u91CD\u8BD5\u3002",
          details: {}
        }
      };
    }
    if (envelope.result && typeof envelope.result === "object") return envelope.result;
  }
  if (envelope && typeof envelope === "object" && "ok" in envelope) {
    return envelope;
  }
  return { ok: true, value: envelope };
}
async function parseHttpRpcResponse(response, expectedRpcId) {
  if (!response.ok) {
    let parsedErr = null;
    try {
      parsedErr = await response.json();
    } catch {
      parsedErr = null;
    }
    if (parsedErr && typeof parsedErr === "object" && parsedErr.ok === false && parsedErr.error) {
      return parsedErr;
    }
    const errObj = parsedErr?.error && typeof parsedErr.error === "object" ? parsedErr.error : {};
    return {
      ok: false,
      error: {
        code: errObj.code || (response.status === 401 ? "gateway/unauthorized" : "gateway/carrier-lost"),
        message: "\u4E91\u7AEF\u8FDE\u63A5\u51FA\u9519\uFF0C\u8BF7\u91CD\u8BD5\u3002",
        details: { status: response.status }
      }
    };
  }
  const mediaType = response.headers?.get?.("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType === "multipart/form-data") {
    return parseMultipartServerResponse(response, expectedRpcId);
  }
  const json = await response.json();
  return unwrapServerEnvelope(json, expectedRpcId);
}
function createHarnessRpcBackend({
  spaceId,
  baseUrl,
  credentials,
  wsProtocols,
  isAvailable,
  fetchImpl = globalThis.fetch,
  wsFactory,
  wsConnectTimeoutMs,
  locationObj
}) {
  const root = trimTrailingSlashes(baseUrl);
  const apiFetch = typeof fetchImpl === "function" ? fetchImpl.bind(globalThis) : null;
  const effectiveCreds = credentials || (spaceId ? "omit" : "include");
  const effectiveProtocols = Array.isArray(wsProtocols) ? wsProtocols : spaceId ? ["wisle.v1"] : void 0;
  const muxClients = /* @__PURE__ */ new Map();
  const getMuxClient = (channel) => {
    const ch = `/${trimTrailingSlashes(String(channel || "/api")).replace(/^\/+/, "")}`;
    let client = muxClients.get(ch);
    if (!client) {
      client = createRemoteMuxSocketClient({
        wsUrl: resolveRemoteMuxWsUrl(root, ch, locationObj),
        protocols: effectiveProtocols,
        wsFactory,
        connectTimeoutMs: wsConnectTimeoutMs
      });
      muxClients.set(ch, client);
    }
    return client;
  };
  const resetStreams = (reason) => {
    for (const client of muxClients.values()) client.reset(reason);
  };
  return {
    spaceId,
    isAvailable,
    fetch(input, init) {
      if (!apiFetch) return Promise.reject(new Error("\u7F51\u7EDC\u8BF7\u6C42\u4E0D\u53EF\u7528\uFF0C\u8BF7\u68C0\u67E5\u7F51\u7EDC\u540E\u91CD\u8BD5\u3002"));
      const raw = typeof input === "string" ? input : String(input || "");
      const clean = raw.replace(/^\/+/, "");
      const url = root ? `${root}/${clean}` : `/${clean}`;
      return apiFetch(url, { ...init, credentials: effectiveCreds });
    },
    rpc: {
      async call(channel, endpoint, payload, signalOrOpts) {
        if (!apiFetch) {
          return { ok: false, error: { code: "gateway/unavailable", message: "\u7F51\u7EDC\u8BF7\u6C42\u4E0D\u53EF\u7528\uFF0C\u8BF7\u68C0\u67E5\u7F51\u7EDC\u540E\u91CD\u8BD5\u3002", details: {} } };
        }
        const cleanEndpoint = String(endpoint || "").replace(/^\/+/, "");
        const base = trimTrailingSlashes(String(channel || "/api"));
        const normChannel = base.startsWith("/") ? base : `/${base}`;
        const url = root ? `${root}${normChannel}/${cleanEndpoint}` : `${normChannel}/${cleanEndpoint}`;
        const rpcId = nextCorrelationId();
        const signal = extractAbortSignal(signalOrOpts);
        const res = await apiFetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            type: "client-request",
            rpcId,
            method: cleanEndpoint,
            payload: payload === void 0 ? {} : payload
          }),
          credentials: effectiveCreds,
          ...signal ? { signal } : {}
        });
        return parseHttpRpcResponse(res, rpcId);
      },
      open(channel, endpoint, payload, signal, uplink) {
        if (channel !== "/api") {
          throw new Error(`connection: streams require the /api channel, got ${JSON.stringify(channel)}`);
        }
        return getMuxClient(channel).open(endpoint, payload, signal, uplink);
      },
      resetStreams
    },
    resetStreams,
    dispose() {
      for (const client of muxClients.values()) client.dispose();
      muxClients.clear();
    }
  };
}

// vendor/dsh-cloud/client-src/multiplexer-boot.js
var { createWisleCloudMultiplexer, decodeCloudId: decodeCloudId2, isPeerVirtualId } = import_cloud_multiplexer3.default;
function normalizeEndpoint(endpoint) {
  let clean = typeof endpoint === "string" ? endpoint.trim() : "";
  if (clean.startsWith("/api/")) clean = clean.slice(5);
  else if (clean.startsWith("api/")) clean = clean.slice(4);
  else if (clean.startsWith("/")) clean = clean.slice(1);
  return clean;
}
function canMountMux(state, alreadyMounted) {
  if (!state?.signedIn || typeof state.proxyBaseUrl !== "string" || state.proxyBaseUrl.trim() === "") {
    return false;
  }
  if (!canConsumeCloudShare(state)) {
    return false;
  }
  if (!isDeviceBlocked(state)) return true;
  if (resolveVerifiedAccountHubSpaceId(state)) return true;
  return Boolean(alreadyMounted && state.deviceState?.state === "unpaired");
}
function resolveMountedSpaces(state) {
  if (!state?.signedIn || !state.proxyBaseUrl || !canConsumeCloudShare(state)) return [];
  const mounted = [];
  const seen = /* @__PURE__ */ new Set();
  const hubSpaceId = resolveVerifiedAccountHubSpaceId(state);
  if (hubSpaceId) {
    mounted.push({ spaceId: hubSpaceId, isHub: true });
    seen.add(hubSpaceId);
  }
  const activeSpaceId = typeof state.activeSpaceId === "string" ? state.activeSpaceId.trim() : "";
  if (activeSpaceId && !seen.has(activeSpaceId) && !isDeviceBlocked(state)) {
    mounted.push({ spaceId: activeSpaceId, isHub: false });
    seen.add(activeSpaceId);
  }
  return mounted;
}
function pickSpaceId(state) {
  if (state.activeSpaceId) return state.activeSpaceId;
  const first = Array.isArray(state.spaces) ? state.spaces[0] : null;
  return first?.spaceId || first?.id || "";
}
function pickLocalDeviceId(state) {
  if (typeof state.targetDeviceId === "string" && state.targetDeviceId.trim()) {
    return state.targetDeviceId.trim();
  }
  if (state.deviceState?.deviceId) return state.deviceState.deviceId;
  const localDev = Array.isArray(state.devices) ? state.devices.find((d) => Boolean(d?.isCurrent || d?.current)) : null;
  return localDev?.deviceId || localDev?.id || "local-desktop";
}
function resolveCloudCreateChoice(state, target, spaceId, locale) {
  const sameActiveSpace = !state.activeSpaceId || !spaceId || spaceId === state.activeSpaceId;
  const effectiveTarget = sameActiveSpace && target === "cloud-local-target" ? "cloud-local-target" : "cloud-sandbox";
  if (sameActiveSpace) {
    const reason = targetUnavailable(state, effectiveTarget, effectiveTarget === "cloud-local-target" ? state.targetDeviceId : "");
    if (reason) {
      return { backend: "cloud", spaceId, unavailableReason: translateCloud(locale, reason) };
    }
  }
  if (effectiveTarget === "cloud-local-target") {
    return {
      backend: "cloud",
      spaceId,
      mode: "local-target",
      executionTarget: {
        kind: "local-daemon",
        deviceId: pickLocalDeviceId(state)
      }
    };
  }
  return { backend: "cloud", spaceId, mode: "sandbox" };
}
function createTargetResolver(getState, getCreateOverride) {
  return (ctx) => {
    const override = typeof getCreateOverride === "function" ? getCreateOverride(ctx) : null;
    if (override) {
      return override;
    }
    if (ctx?.inferredTarget?.backend === "local") {
      return { backend: "local", mode: "local" };
    }
    const state = getState();
    const target = state.executionTarget;
    const locale = getActiveCloudLocale() || globalThis.navigator?.language || "en";
    if (ctx?.inferredTarget?.backend === "cloud") {
      const spaceId = ctx.inferredTarget.spaceId || pickSpaceId(state);
      if (ctx.inferredTarget.shareSource === "live-peer" || isPeerVirtualId(ctx.inferredTarget.virtualId)) {
        return {
          backend: "cloud",
          spaceId,
          mode: "live-peer",
          ...typeof ctx.inferredTarget.originDeviceId === "string" && ctx.inferredTarget.originDeviceId ? { targetDeviceId: ctx.inferredTarget.originDeviceId } : {}
        };
      }
      return resolveCloudCreateChoice(state, target, spaceId, locale);
    }
    if (!target || target === "local") return { backend: "local", mode: "local" };
    return resolveCloudCreateChoice(state, target, pickSpaceId(state), locale);
  };
}
function buildLocalBackend(originalTransport, originalFileUpload, fetchImpl, wsFactory, locationObj) {
  const fallback = createHarnessRpcBackend({
    spaceId: null,
    baseUrl: "",
    credentials: "include",
    isAvailable: () => true,
    fetchImpl,
    wsFactory,
    locationObj
  });
  const hasOriginalRpc = Boolean(originalTransport && originalTransport.rpc);
  return {
    isAvailable: () => true,
    fetch: originalFileUpload && typeof originalFileUpload.fetch === "function" ? originalFileUpload.fetch.bind(originalFileUpload) : fallback.fetch,
    rpc: hasOriginalRpc ? originalTransport.rpc : fallback.rpc,
    ...hasOriginalRpc ? {} : { resetStreams: fallback.resetStreams },
    dispose: () => {
      if (!originalTransport?.rpc) fallback.dispose();
    }
  };
}
function buildCloudBackends(state, readState, customFactory, opts = {}, existingBySpace = /* @__PURE__ */ new Map()) {
  const specs = resolveMountedSpaces(state);
  const baseRoot = trimTrailingSlashes(state.proxyBaseUrl);
  const context = authContextOf(state);
  const list = [];
  const nextBySpace = /* @__PURE__ */ new Map();
  const changedSpaceIds = [];
  for (const { spaceId, isHub } of specs) {
    const reuseKey = JSON.stringify([
      spaceId,
      isHub,
      baseRoot,
      context.serverOrigin,
      context.userId,
      isHub ? "" : context.activeSpaceId
    ]);
    const existing = existingBySpace.get(spaceId);
    if (existing && existing.key === reuseKey) {
      list.push(existing.backend);
      nextBySpace.set(spaceId, existing);
      continue;
    }
    let backend;
    if (typeof customFactory === "function") {
      backend = customFactory(spaceId, state);
    } else {
      const encodedSpace = encodeURIComponent(spaceId);
      backend = createHarnessRpcBackend({
        spaceId,
        baseUrl: `${baseRoot}/${encodedSpace}/spaces/${encodedSpace}`,
        credentials: "omit",
        wsProtocols: ["wisle.v1"],
        fetchImpl: opts.fetchImpl,
        wsFactory: opts.wsFactory,
        isAvailable: isHub ? () => {
          const cur = readState();
          return Boolean(
            cur.proxyBaseUrl && canConsumeCloudShare(cur) && sameAuthContext(context, authContextOf(cur), { checkSpace: false })
          );
        } : () => {
          const cur = readState();
          return Boolean(
            cur.proxyBaseUrl && !isDeviceBlocked(cur) && sameAuthContext(context, authContextOf(cur))
          );
        }
      });
    }
    list.push(backend);
    nextBySpace.set(spaceId, { key: reuseKey, backend });
    changedSpaceIds.push(spaceId);
  }
  const disposed = [];
  for (const [spaceId, entry] of existingBySpace.entries()) {
    const kept = nextBySpace.get(spaceId);
    if (!kept || kept.backend !== entry.backend) {
      disposed.push(entry.backend);
    }
  }
  return { list, nextBySpace, changedSpaceIds, disposed };
}
function syncCloudSummaryTargets(summaries, store) {
  if (!store || !Array.isArray(summaries) || summaries.length === 0) return;
  const entries = [];
  for (const summary of summaries) {
    if (!summary || typeof summary !== "object" || typeof summary.sessionId !== "string") continue;
    const parsed = decodeCloudId2(summary.sessionId);
    if (!parsed) continue;
    const reported = reportedTarget(summary);
    if (reported.mode === "cloud-unconfirmed") continue;
    entries.push({
      sessionId: summary.sessionId,
      mode: (
        /** @type {'cloud-local-target' | 'cloud-sandbox'} */
        reported.mode
      ),
      spaceId: parsed.spaceId,
      deviceId: reported.deviceId
    });
  }
  if (entries.length === 0) return;
  if (typeof store.syncSessionTargets === "function") {
    store.syncSessionTargets(entries);
    return;
  }
  for (const entry of entries) {
    store.recordSessionTarget?.(entry.sessionId, entry.mode, { spaceId: entry.spaceId, deviceId: entry.deviceId });
  }
}
async function* tapCloudEventTargets(source, store) {
  for await (const frame of source) {
    if (frame?.type === "emit" && frame.event === "api-session/added" && Array.isArray(frame.args) && frame.args[0]) {
      syncCloudSummaryTargets([frame.args[0]], store);
    }
    yield frame;
  }
}
async function settleSessionListCall({ muxRpc, channel, endpoint, payload, callOpts, context, response, getEffectiveState, store }) {
  const currentCtx = authContextOf(getEffectiveState());
  if (!sameAuthContext(context, currentCtx)) {
    if (sameAuthContext(context, currentCtx, { checkSpace: false })) {
      const retried = await muxRpc.call(channel, endpoint, payload, callOpts);
      if (retried?.ok && Array.isArray(retried.value?.items)) syncCloudSummaryTargets(retried.value.items, store);
      return retried;
    }
    return { ok: false, error: { code: "gateway/carrier-lost", message: "\u8D26\u53F7\u5DF2\u5207\u6362\uFF0C\u8BF7\u91CD\u65B0\u6253\u5F00\u4F1A\u8BDD\u3002" } };
  }
  if (response?.ok && Array.isArray(response.value?.items)) {
    syncCloudSummaryTargets(response.value.items, store);
  }
  return response;
}
function settleSessionCreateCall({ context, response, getEffectiveState, store }) {
  if (!response?.ok || !response?.value?.sessionId || !store) return response;
  const parsed = decodeCloudId2(response.value.sessionId);
  if (!parsed) return response;
  const currentState = getEffectiveState();
  const isHubSession = parsed.spaceId === resolveVerifiedAccountHubSpaceId(currentState);
  if (!sameAuthContext(context, authContextOf(currentState), { checkSpace: !isHubSession })) {
    return { ok: false, error: { code: "gateway/carrier-lost", message: "\u4F1A\u8BDD\u521B\u5EFA\u671F\u95F4\u8D26\u53F7\u6216\u5DE5\u4F5C\u533A\u5DF2\u5207\u6362\uFF0C\u8BF7\u91CD\u8BD5\u3002" } };
  }
  let reported = reportedTarget(response.value);
  if (reported.mode === "cloud-unconfirmed" && response.value.session && typeof response.value.session === "object" && !Array.isArray(response.value.session)) {
    reported = reportedTarget(response.value.session);
  }
  store.recordSessionTarget(response.value.sessionId, reported.mode, {
    spaceId: parsed.spaceId,
    deviceId: reported.deviceId
  });
  return response;
}
function restoreWindowGlobals(win, snapshot) {
  if (!win) return;
  if (snapshot.hadTransport) win.__DSH_TRANSPORT__ = snapshot.transport;
  else delete win.__DSH_TRANSPORT__;
  if (snapshot.hadFileUpload) win.__DSH_FILE_UPLOAD__ = snapshot.fileUpload;
  else delete win.__DSH_FILE_UPLOAD__;
}
function bootstrapCloudMultiplexer(options = {}) {
  const win = options.windowObj ?? (typeof globalThis !== "undefined" ? (
    /** @type {any} */
    globalThis.window
  ) : null);
  const cloudApi = resolveCloudBridge(options.cloudApi);
  const store = options.cloudStore || null;
  if (!cloudApi) {
    return {
      isActive: () => false,
      getMux: () => null,
      applyState: () => false,
      sync: async () => false,
      dispose: () => void 0
    };
  }
  const original = {
    hadTransport: Boolean(win && Object.prototype.hasOwnProperty.call(win, "__DSH_TRANSPORT__")),
    transport: win ? win.__DSH_TRANSPORT__ : void 0,
    hadFileUpload: Boolean(win && Object.prototype.hasOwnProperty.call(win, "__DSH_FILE_UPLOAD__")),
    fileUpload: win ? win.__DSH_FILE_UPLOAD__ : void 0
  };
  let latestState = store ? store.getSnapshot() : { signedIn: false, proxyBaseUrl: null, deviceState: normalizeDeviceState("unpaired") };
  let mux = null;
  let activeLocalBackend = null;
  let activeCloudBackends = [];
  let activeCloudBySpace = /* @__PURE__ */ new Map();
  let attachedSignature = "";
  let disposed = false;
  let offCloud = null;
  let offStore = null;
  const peerRefresh = createPeerRefreshTracker({
    refreshSessions: options.refreshSessions,
    isDisposed: () => disposed,
    hasActiveCloud: () => mux !== null && activeCloudBackends.length > 0
  });
  const getEffectiveState = () => {
    if (!store) return latestState;
    const snap = store.getSnapshot();
    return snap.loaded ? snap : latestState;
  };
  const getPeerState = () => {
    const snap = store ? store.getSnapshot() : null;
    const hasStoreDevices = Boolean(
      Array.isArray(snap?.serverDevices) && snap.serverDevices.length > 0 || Array.isArray(snap?.devices) && snap.devices.length > 0
    );
    return hasStoreDevices ? snap : latestState;
  };
  const triggerReconnect = () => {
    const conn = (typeof options.getConnection === "function" ? options.getConnection() : null) || options.connection || null;
    if (conn && typeof conn.reconnect === "function") {
      try {
        conn.reconnect();
      } catch {
      }
    }
  };
  const computeSignature = (state) => JSON.stringify([
    authContextOf(state),
    resolveVerifiedAccountHubSpaceId(state),
    trimTrailingSlashes(state.proxyBaseUrl),
    isDeviceBlocked(state),
    canConsumeCloudShare(state)
  ]);
  const disposeBackends = (list) => {
    for (const item of list) {
      try {
        item?.dispose?.();
      } catch {
      }
    }
  };
  const attachMux = (state) => {
    const built = buildCloudBackends(state, getEffectiveState, options.createCloudBackend, {
      fetchImpl: options.fetchImpl,
      wsFactory: options.wsFactory
    }, activeCloudBySpace);
    const cloudList = built.list;
    const primary = cloudList[0] || null;
    if (!mux) {
      const localBackend = typeof options.createLocalBackend === "function" ? options.createLocalBackend(original.transport, original.fileUpload) : buildLocalBackend(
        original.transport,
        original.fileUpload,
        options.fetchImpl,
        options.wsFactory,
        win?.location
      );
      activeLocalBackend = localBackend;
      activeCloudBackends = cloudList;
      activeCloudBySpace = built.nextBySpace;
      mux = createWisleCloudMultiplexer({
        local: localBackend,
        cloud: primary,
        clouds: cloudList,
        getActiveSpaceId: () => pickSpaceId(getEffectiveState()),
        getSelfMachineId: () => {
          const cur = getEffectiveState();
          return cur.machineId || cur.cloudShare?.machineId || cur.deviceState?.machineId || "";
        },
        ...typeof cloudApi?.resolveWorkspaceGitRemotes === "function" ? {
          resolveWorkspaceGitRemotes: (paths) => cloudApi.resolveWorkspaceGitRemotes({ paths })
        } : {},
        targetResolver: createTargetResolver(
          getEffectiveState,
          (ctx) => typeof store?.matchCreateTargetOverride === "function" ? store.matchCreateTargetOverride(ctx) : null
        )
      });
      if (win) {
        const muxRpc = mux.transport.rpc;
        const wrappedRpc = {
          call: async (channel, endpoint, payload, callOpts) => {
            const context = authContextOf(getEffectiveState());
            const response = await muxRpc.call(channel, endpoint, payload, callOpts);
            if (response && response.ok === false && response.error?.code === "LIVE_PEER_DELETE_SOURCE_ONLY") {
              const locale = getActiveCloudLocale() || globalThis.navigator?.language || "en";
              return {
                ...response,
                error: {
                  ...response.error,
                  message: translateCloud(locale, "cloudShare.livePeerDeleteSourceOnly")
                }
              };
            }
            const normalizedEndpoint = normalizeEndpoint(endpoint);
            if (normalizedEndpoint === "session/list") {
              return settleSessionListCall({ muxRpc, channel, endpoint, payload, callOpts, context, response, getEffectiveState, store });
            }
            if (normalizedEndpoint === "session/create" || normalizedEndpoint === "session/ensureBlank") {
              return settleSessionCreateCall({ context, response, getEffectiveState, store });
            }
            return response;
          },
          open: (channel, endpoint, payload, signal, uplink) => {
            const stream = muxRpc.open(channel, endpoint, payload, signal, uplink);
            if (store && normalizeEndpoint(endpoint) === "$events") {
              return tapCloudEventTargets(stream, store);
            }
            return stream;
          },
          resetStreams: (reason) => {
            const backendReset = typeof activeLocalBackend?.resetStreams === "function" ? activeLocalBackend.resetStreams : null;
            const rpcReset = typeof activeLocalBackend?.rpc?.resetStreams === "function" ? activeLocalBackend.rpc.resetStreams : null;
            backendReset?.(reason);
            if (rpcReset && rpcReset !== backendReset) {
              rpcReset.call(activeLocalBackend.rpc, reason);
            }
          }
        };
        win.__DSH_TRANSPORT__ = { ...original.transport || {}, rpc: wrappedRpc };
        win.__DSH_FILE_UPLOAD__ = mux.fileUpload;
      }
      return built.changedSpaceIds;
    }
    activeCloudBackends = cloudList;
    activeCloudBySpace = built.nextBySpace;
    mux.setActiveSpaceId?.(pickSpaceId(state));
    mux.setCloud(primary, cloudList);
    disposeBackends(built.disposed);
    return built.changedSpaceIds;
  };
  const detachMux = () => {
    if (!mux) return false;
    mux.dispose();
    mux = null;
    disposeBackends(activeCloudBackends);
    activeCloudBackends = [];
    activeCloudBySpace = /* @__PURE__ */ new Map();
    try {
      activeLocalBackend?.dispose?.();
    } catch {
    }
    activeLocalBackend = null;
    attachedSignature = "";
    peerRefresh.reset();
    restoreWindowGlobals(win, original);
    return true;
  };
  const reconnectChangedSpaces = (changedSpaceIds) => {
    if (Array.isArray(changedSpaceIds) && changedSpaceIds.length > 0) {
      for (const changedSpaceId of changedSpaceIds) {
        mux?.$mux?.reconnectCloud?.(changedSpaceId);
      }
      return;
    }
    if (activeCloudBackends.length === 0) {
      mux?.$mux?.reconnectCloud?.();
    }
  };
  const notifyAccountClearedIfNeeded = (previousContext, nextContext, rawState, sameAccount) => {
    const accountCleared = Boolean(previousContext.signedIn) && (!nextContext.signedIn || !sameAccount);
    const signedOutBoot = !previousContext.signedIn && !nextContext.signedIn && Boolean(rawState.loaded);
    if (!accountCleared && !signedOutBoot) return;
    try {
      options.onAccountContextCleared?.({
        reason: accountCleared ? nextContext.signedIn ? "account-switch" : "sign-out" : "signed-out-boot",
        previousContext,
        nextContext
      });
    } catch {
    }
  };
  const applyState = (rawState) => {
    if (disposed || !rawState || typeof rawState !== "object") return false;
    const previousContext = authContextOf(latestState);
    latestState = {
      ...latestState,
      ...rawState,
      deviceState: rawState.deviceState !== void 0 ? normalizeDeviceState(rawState.deviceState, latestState.deviceState) : latestState.deviceState
    };
    const nextContext = authContextOf(latestState);
    const sameAccount = sameAuthContext(previousContext, nextContext, { checkSpace: false });
    notifyAccountClearedIfNeeded(previousContext, nextContext, rawState, sameAccount);
    if (!canMountMux(latestState, sameAccount && Boolean(attachedSignature))) {
      if (detachMux()) triggerReconnect();
      return false;
    }
    if (!sameAccount) detachMux();
    const wasActive = mux !== null;
    const prevSignature = attachedSignature;
    const nextSignature = computeSignature(latestState);
    if (!wasActive) {
      attachMux(latestState);
      attachedSignature = nextSignature;
      peerRefresh.snapshotPeers(getPeerState());
      triggerReconnect();
      if (activeCloudBackends.length > 0) {
        peerRefresh.schedule();
      }
    } else if (prevSignature !== nextSignature) {
      const changedSpaceIds = attachMux(latestState);
      attachedSignature = nextSignature;
      peerRefresh.snapshotPeers(getPeerState());
      reconnectChangedSpaces(changedSpaceIds);
      peerRefresh.runNow();
    } else {
      peerRefresh.observePeers(getPeerState());
    }
    return true;
  };
  let syncInFlight = null;
  const sync = () => {
    if (syncInFlight) return syncInFlight;
    let req = null;
    req = (async () => {
      try {
        const raw = await cloudApi.getState();
        return applyState(raw);
      } catch {
        return false;
      } finally {
        if (syncInFlight === req) syncInFlight = null;
      }
    })();
    syncInFlight = req;
    return req;
  };
  if (typeof cloudApi.onStateChanged === "function") {
    const unsub = cloudApi.onStateChanged((nextState) => {
      applyState(nextState);
    });
    offCloud = typeof unsub === "function" ? unsub : null;
  }
  if (store && typeof store.subscribe === "function") {
    const unsub = store.subscribe(() => {
      if (disposed || !mux) return;
      peerRefresh.observePeers(getPeerState());
    });
    offStore = typeof unsub === "function" ? unsub : null;
  }
  return {
    isActive: () => mux !== null,
    getMux: () => mux,
    applyState,
    sync,
    dispose: () => {
      disposed = true;
      peerRefresh.cancel();
      if (offCloud) {
        offCloud();
        offCloud = null;
      }
      if (offStore) {
        offStore();
        offStore = null;
      }
      detachMux();
    }
  };
}

// vendor/dsh-cloud/client-src/CloudLauncher.js
var React3 = __toESM(require("react"), 1);
var Primitives2 = __toESM(require("@deepseek-ai/dsh-client-ui-primitives"), 1);
var import_dsh_client_ui_primitives = require("@deepseek-ai/dsh-client-ui-primitives");
var import_device_status6 = __toESM(require_device_status(), 1);
var h3 = React3.createElement;
var FALLBACK_DEEPSEEK_STATE = Object.freeze({
  available: false,
  signedIn: false,
  signingIn: false,
  profile: null,
  balance: null,
  avatar: null,
  busy: false,
  error: ""
});
var BLOCKING_DEVICE_STATES = /* @__PURE__ */ new Set(["foreign", "tombstone", "broken", "orphaned", "stopped"]);
var REPAIRABLE_DEVICE_STATES = /* @__PURE__ */ new Set(["broken", "tombstone", "orphaned"]);
var KNOWN_DEVICE_REASON_KEYS = /* @__PURE__ */ new Set([
  "unauthorized",
  "decrypt-failed",
  "keychain-unavailable",
  "corrupt-envelope",
  "corrupt-payload",
  "corrupt-store",
  "binding-mismatch",
  "slot-isolation-mismatch",
  "missing-token",
  "integrity-error",
  "device-not-found",
  "revoked",
  "second-factor",
  "update-required"
]);
function ReconnectOutlineIcon({ size = 14 }) {
  return h3(
    "svg",
    {
      width: size,
      height: size,
      viewBox: "0 0 16 16",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 1.4,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      "aria-hidden": "true"
    },
    h3("path", { d: "M13.5 8a5.5 5.5 0 1 1-1.35-3.6" }),
    h3("path", { d: "M13.5 3v2.75H10.75" })
  );
}
function CloseSmallIcon({ size = 12 }) {
  return h3(
    "svg",
    {
      width: size,
      height: size,
      viewBox: "0 0 12 12",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 1.4,
      strokeLinecap: "round",
      "aria-hidden": "true"
    },
    h3("path", { d: "M3 3l6 6M9 3L3 9" })
  );
}
function resolveActionLabel(entry, locale) {
  const label = entry?.options?.label;
  if (typeof label === "function") {
    try {
      const value = label(locale);
      return typeof value === "string" && value ? value : String(entry?.options?.id || "");
    } catch {
      return String(entry?.options?.id || "");
    }
  }
  return typeof label === "string" && label ? label : String(entry?.options?.id || "");
}
function useLauncherActions(slots, localeService) {
  const getSnapshot = () => ({
    entries: typeof slots?.entriesOfSlot === "function" ? slots.entriesOfSlot("settings.launcher.action") : slots?.entries?.("settings.launcher.action") || [],
    locale: typeof localeService?.current === "string" ? localeService.current : "zh-CN"
  });
  const [snap, setSnap] = React3.useState(getSnapshot);
  React3.useEffect(() => {
    const update = () => setSnap(getSnapshot());
    update();
    const unsubs = [];
    if (typeof slots?.subscribe === "function") {
      unsubs.push(slots.subscribe("settings.launcher.action", update));
    }
    if (typeof localeService?.subscribe === "function") {
      unsubs.push(localeService.subscribe(update));
    }
    return () => {
      for (const unsub of unsubs) unsub?.();
    };
  }, [slots, localeService]);
  const sorted = [...snap.entries || []].sort(
    (a, b) => (a?.options?.order ?? 0) - (b?.options?.order ?? 0)
  );
  return { entries: sorted, locale: snap.locale };
}
function resolveConnectionBadge({ cloudBlocking, localDisconnected, cloudReconnecting, cloudOffline }) {
  if (cloudBlocking) return { badgeTone: "error", badgePulse: false };
  if (cloudReconnecting) return { badgeTone: "warn", badgePulse: true };
  if (localDisconnected || cloudOffline) return { badgeTone: "warn", badgePulse: false };
  return { badgeTone: "none", badgePulse: false };
}
function resolveConnectionStatusText(flags, t) {
  const { localDisconnected, localConnecting, signedIn, loaded, cloudBlocking, cloudReconnecting, cloudOffline, devState } = flags;
  if (localDisconnected) return t("launcher.statusLocalDisconnected");
  if (localConnecting) return t("launcher.statusLocalConnecting");
  if (!signedIn || !loaded) return "";
  if (cloudBlocking) return t("launcher.statusCloudAlert", { state: t(`account.deviceState.${devState}`) });
  if (cloudReconnecting) return t("launcher.statusCloudReconnecting");
  if (cloudOffline) return t("launcher.statusCloudOffline");
  return "";
}
function resolveConnectionAction({ localDisconnected, cloudBlocking, cloudOffline, cloudReconnecting, devState }, t) {
  if (localDisconnected) return { kind: "local", label: t("launcher.reconnectNow") };
  if (cloudBlocking) {
    if (REPAIRABLE_DEVICE_STATES.has(devState)) return { kind: "cloud-repair", label: t("launcher.repairConnection") };
    if (devState === "foreign") return { kind: "cloud-foreign", label: t("launcher.resolveAccountConflict") };
    return { kind: "cloud-details", label: t("launcher.checkConnectionDetails") };
  }
  if (cloudOffline || cloudReconnecting) return { kind: "cloud-reconnect", label: t("launcher.reconnectNow") };
  return null;
}
function resolveLauncherConnectionFlags(cloudState, connectionState) {
  const signedIn = Boolean(cloudState?.signedIn);
  const loaded = Boolean(cloudState?.loaded);
  const tunnelConnected = Boolean(cloudState?.tunnelConnected);
  const devState = deviceStateNameOf(cloudState);
  const cloudBlocking = signedIn && BLOCKING_DEVICE_STATES.has(devState);
  const tunnelState = typeof cloudState?.tunnelState === "string" ? cloudState.tunnelState : tunnelConnected ? "connected" : "disconnected";
  const cloudReconnecting = signedIn && !cloudBlocking && !tunnelConnected && (tunnelState === "connecting" || tunnelState === "reconnecting");
  return {
    localDisconnected: connectionState === "disconnected",
    localConnecting: connectionState === "connecting",
    signedIn,
    loaded,
    devState,
    cloudBlocking,
    cloudOnline: signedIn && !cloudBlocking && tunnelConnected,
    cloudReconnecting,
    cloudOffline: signedIn && loaded && !cloudBlocking && !tunnelConnected && !cloudReconnecting
  };
}
function resolveLauncherConnectionStatus(cloudState, connectionState, t) {
  const flags = resolveLauncherConnectionFlags(cloudState, connectionState);
  const { badgeTone, badgePulse } = resolveConnectionBadge(flags);
  return {
    badgeTone,
    badgePulse,
    statusText: resolveConnectionStatusText(flags, t),
    action: resolveConnectionAction(flags, t),
    devState: flags.devState
  };
}
function isCurrentAccountDevice(dev, currentDeviceId, currentMachineId) {
  if (dev.isCurrent || dev.current) return true;
  const id = String(dev.deviceId || dev.id || dev.machineId || "").trim();
  if (currentDeviceId && id && id === currentDeviceId) return true;
  if (currentMachineId && id && id === currentMachineId) return true;
  const machineId = String(dev.machineId || "").trim();
  return Boolean(currentMachineId && machineId && machineId === currentMachineId);
}
function isCountableOtherOnlineDevice(dev, seen, currentDeviceId, currentMachineId) {
  if (!dev || typeof dev !== "object") return false;
  const id = String(dev.deviceId || dev.id || dev.machineId || "").trim();
  if (id && seen.has(id)) return false;
  if (id) seen.add(id);
  return !isCurrentAccountDevice(dev, currentDeviceId, currentMachineId) && (0, import_device_status6.isDeviceOnline)(dev);
}
function countOtherOnlineAccountDevices(cloudState) {
  const devices = Array.isArray(cloudState?.devices) ? cloudState.devices : [];
  const currentDeviceId = String(cloudState?.deviceState?.deviceId || cloudState?.deviceId || "").trim();
  const currentMachineId = String(cloudState?.machineId || cloudState?.cloudShare?.machineId || "").trim();
  const seen = /* @__PURE__ */ new Set();
  let count = 0;
  for (const dev of devices) {
    if (isCountableOtherOnlineDevice(dev, seen, currentDeviceId, currentMachineId)) count += 1;
  }
  return count;
}
function buildCloudShareLauncherItems(cloudState, t) {
  if (!cloudState?.signedIn || cloudState?.serverInfo?.capabilities?.cloudSharing === false) return [];
  const shareEnabled = Boolean(cloudState.cloudShare?.enabled && !cloudState.cloudShare?.corrupt);
  const otherOnlineCount = shareEnabled ? countOtherOnlineAccountDevices(cloudState) : 0;
  const items = [
    {
      id: "cloud-share-status",
      label: h3(
        "span",
        {
          className: "dshc-menuRow dshc-launcherShareLabel",
          "data-cloud-launcher-share": "true",
          "data-cloud-share-enabled": shareEnabled ? "true" : "false"
        },
        h3("span", { className: "dshc-menuRowTitle", "data-cloud-launcher-share-title": "true" }, t("cloudShare.title")),
        h3(
          "span",
          { className: "dshc-menuMeta", "data-cloud-launcher-share-state": "true" },
          t(shareEnabled ? "cloudShare.launcherStateOn" : "cloudShare.launcherStateOff")
        )
      )
    }
  ];
  if (shareEnabled && otherOnlineCount > 0) {
    items.push({
      type: "label",
      id: "cloud-share-other-devices",
      text: t("cloudShare.otherDevicesOnline", { count: otherOnlineCount })
    });
  }
  return items;
}
function buildLauncherMenuItems({
  actions,
  locale,
  settingsShortcut,
  hasCloudBridge,
  cloudState,
  deepseekState,
  identity,
  connStatus,
  onOpenAccountSettings,
  t
}) {
  const headerItems = [];
  if (identity?.signedIn) headerItems.push({ type: "label", id: "identity-header", text: identity.label });
  if (connStatus?.statusText) headerItems.push({ type: "label", id: "connection-status", text: connStatus.statusText });
  headerItems.push(...buildCloudShareLauncherItems(cloudState, t));
  const connectionActionItems = connStatus?.action ? [
    {
      id: "connection-action",
      label: connStatus.action.label,
      icon: h3(ReconnectOutlineIcon, { size: 14 })
    },
    { type: "separator", id: "sep-connection" }
  ] : [];
  const settingsItem = {
    id: "settings",
    label: t("launcher.settings"),
    icon: h3(import_dsh_client_ui_primitives.IconSettingsOutlineRegular, { size: 14 }),
    ...settingsShortcut === void 0 ? {} : { shortcut: settingsShortcut }
  };
  const actionItems = actions.map((entry) => {
    const actionId = entry?.options?.id;
    const label = actionId === "remote" ? t("launcher.remoteConnection") : resolveActionLabel(entry, locale);
    return {
      id: `action:${actionId}`,
      label,
      icon: actionId === "remote" ? h3(import_dsh_client_ui_primitives.IconDeviceOutline16, { size: 16 }) : h3(import_dsh_client_ui_primitives.IconSettingsOutlineMedium, { size: 16 })
    };
  });
  const anySignedIn = Boolean(cloudState.signedIn || deepseekState.signedIn);
  const showAccountEntries = Boolean(hasCloudBridge || deepseekState.available || anySignedIn);
  if (!showAccountEntries) {
    return [...headerItems, ...connectionActionItems, settingsItem, ...actionItems];
  }
  return [
    ...headerItems,
    ...connectionActionItems,
    settingsItem,
    ...actionItems,
    { type: "separator", id: "sep-account" },
    {
      id: "account-open",
      label: t("launcher.accountManage"),
      icon: h3(import_dsh_client_ui_primitives.IconUserOutlineRegular, { size: 14 })
    }
  ];
}
function resolveLauncherIdentity(cloudState, deepseekState, t) {
  if (cloudState.signedIn) {
    const user = cloudState.user || {};
    const displayName = user.displayName || user.username || user.email || user.id || user.userId || t("launcher.account");
    const avatarUrl = typeof user.avatarUrl === "string" && user.avatarUrl.trim() ? user.avatarUrl.trim() : "";
    return {
      source: "wisle",
      signedIn: true,
      label: String(displayName),
      avatarUrl,
      avatarText: String(displayName).trim().slice(0, 1).toUpperCase() || "W"
    };
  }
  if (deepseekState.signedIn) {
    const profile = deepseekState.profile || {};
    const displayName = profile.name || profile.contact || t("deepseek.title");
    const readyAvatar = deepseekState.avatar?.status === "ready" ? deepseekState.avatar.url : "";
    return {
      source: "deepseek",
      signedIn: true,
      label: String(displayName),
      avatarUrl: readyAvatar || "",
      avatarText: String(displayName).trim().slice(0, 1).toUpperCase() || "D"
    };
  }
  return {
    source: "none",
    signedIn: false,
    label: t("launcher.settings"),
    avatarUrl: "",
    avatarText: ""
  };
}
function LauncherAvatar({ identity, imgFailed, onImgError, onDeepSeekAvatarError }) {
  const isDeepSeek = identity.source === "deepseek";
  const className = isDeepSeek ? "dshc-avatar dshc-avatarDeepSeek" : "dshc-avatar";
  if (identity.avatarUrl && !imgFailed) {
    return h3(
      "span",
      { className, "aria-hidden": "true" },
      h3("img", {
        className: "dshc-avatarImg",
        src: identity.avatarUrl,
        alt: "",
        referrerPolicy: "no-referrer",
        onError: () => {
          onImgError();
          if (isDeepSeek) onDeepSeekAvatarError?.();
        }
      })
    );
  }
  const FishLogo3 = Primitives2.FishLogo;
  const isComponentType11 = (comp) => typeof comp === "function" || typeof comp === "object" && comp !== null && "$$typeof" in comp;
  if (isDeepSeek && isComponentType11(FishLogo3) && (!identity.avatarText || identity.avatarText === "\u6DF1")) {
    return h3("span", { className, "aria-hidden": "true" }, h3(FishLogo3, { size: 14 }));
  }
  return h3("span", { className, "aria-hidden": "true" }, identity.avatarText);
}
function renderLauncherStatusBadge(connStatus) {
  if (connStatus.badgeTone === "none") return null;
  return h3("span", {
    className: [
      "dshc-avatarBadge",
      connStatus.badgeTone === "error" ? "dshc-avatarBadgeError" : "dshc-avatarBadgeWarn",
      connStatus.badgePulse ? "dshc-avatarBadgePulse" : ""
    ].filter(Boolean).join(" "),
    "data-avatar-badge": connStatus.badgeTone,
    "data-avatar-badge-pulse": connStatus.badgePulse ? "true" : "false",
    "aria-hidden": "true"
  });
}
function renderLauncherTriggerButton({ triggerRef, wide, identity, connStatus, menuOpen, imgFailed, setImgFailed, deepseekStore, t, onToggle }) {
  const triggerGlyph = identity.signedIn ? h3(LauncherAvatar, {
    identity,
    imgFailed,
    onImgError: () => setImgFailed(true),
    onDeepSeekAvatarError: () => deepseekStore?.avatarFailed?.()
  }) : wide ? h3("span", { className: "dshc-avatarSignedOut", "aria-hidden": "true" }, h3(import_dsh_client_ui_primitives.IconUserOutlineRegular, { size: 15 })) : h3(import_dsh_client_ui_primitives.IconSettingsOutlineMedium, { size: 16 });
  const baseLabel = identity.signedIn ? identity.label : t("launcher.settings");
  const triggerTitle = connStatus.badgeTone !== "none" && connStatus.statusText ? `${baseLabel} \xB7 ${connStatus.statusText}` : baseLabel;
  return h3(
    "button",
    {
      ref: triggerRef,
      type: "button",
      className: wide ? "dshc-launcherTrigger dshc-launcherCompact" : "dshc-launcherTrigger",
      "data-collapsed": !wide,
      "data-signed-out": !identity.signedIn,
      "data-launcher-source": identity.source,
      "aria-haspopup": "menu",
      "aria-expanded": menuOpen,
      "aria-label": identity.signedIn ? `${identity.label} \xB7 ${t("launcher.menu")}` : t("launcher.menu"),
      title: triggerTitle,
      "data-cloud-launcher": identity.signedIn ? "signed-in" : "signed-out",
      onClick: onToggle
    },
    h3("span", { className: "dshc-avatarWrap" }, triggerGlyph, renderLauncherStatusBadge(connStatus))
  );
}
function runLauncherConnectionAction(kind, { reconnectConnection, cloudStore, cloudState, openSettings }) {
  if (kind === "local") {
    reconnectConnection?.();
    return;
  }
  if (kind === "cloud-reconnect") {
    void cloudStore?.reconnect?.();
    return;
  }
  if (kind === "cloud-repair") {
    const spaceId = cloudState.activeSpaceId || "";
    if (spaceId && typeof cloudStore?.repairDevice === "function") {
      void cloudStore.repairDevice({ spaceId, confirmed: true });
      return;
    }
  }
  openSettings("account");
}
function createCloudLauncher({
  slots,
  locale: localeService,
  cloudStore,
  useCloudState,
  deepseekStore = null,
  useDeepSeekState = null,
  useConnectionState = null,
  reconnectConnection = null
}) {
  return function CloudLauncher(props) {
    const { wide = true, settingsOpen = false, settingsShortcut, openSettings, renderSlot, t } = props;
    const cloudState = useCloudState();
    const deepseekState = typeof useDeepSeekState === "function" ? useDeepSeekState() : FALLBACK_DEEPSEEK_STATE;
    const connectionState = typeof useConnectionState === "function" ? useConnectionState() : void 0;
    const { entries: actions, locale } = useLauncherActions(slots, localeService);
    const [menuOpen, setMenuOpen] = React3.useState(false);
    const [selectedAction, setSelectedAction] = React3.useState(
      /** @type {string | null} */
      null
    );
    const [imgFailed, setImgFailed] = React3.useState(false);
    const triggerRef = React3.useRef(
      /** @type {HTMLButtonElement | null} */
      null
    );
    const settingsWasOpen = React3.useRef(false);
    React3.useEffect(() => {
      if (settingsOpen && !settingsWasOpen.current) {
        void cloudStore.refreshDetails();
        void deepseekStore?.refresh?.();
      }
      settingsWasOpen.current = settingsOpen;
    }, [settingsOpen]);
    React3.useEffect(() => {
      if (selectedAction !== null && !actions.some((a) => a?.options?.id === selectedAction)) {
        setSelectedAction(null);
      }
    }, [actions, selectedAction]);
    const identity = resolveLauncherIdentity(cloudState, deepseekState, t);
    const connStatus = resolveLauncherConnectionStatus(cloudState, connectionState, t);
    React3.useEffect(() => {
      setImgFailed(false);
    }, [identity.avatarUrl, identity.source]);
    const closeAction = React3.useCallback(() => {
      setSelectedAction(null);
      triggerRef.current?.focus?.();
    }, []);
    const triggerButton = renderLauncherTriggerButton({
      triggerRef,
      wide,
      identity,
      connStatus,
      menuOpen,
      imgFailed,
      setImgFailed,
      deepseekStore,
      t,
      onToggle: () => setMenuOpen((prev) => !prev)
    });
    const openAccountFromLauncher = () => {
      setMenuOpen(false);
      triggerRef.current?.focus?.();
      openSettings("account");
    };
    const menuItems = buildLauncherMenuItems({
      actions,
      locale,
      settingsShortcut,
      hasCloudBridge: cloudStore.isAvailable(),
      cloudState,
      deepseekState,
      identity,
      connStatus,
      onOpenAccountSettings: openAccountFromLauncher,
      t
    });
    const handleSelect = (id) => {
      setMenuOpen(false);
      if (id === "connection-action" && connStatus.action) {
        triggerRef.current?.focus?.();
        runLauncherConnectionAction(connStatus.action.kind, { reconnectConnection, cloudStore, cloudState, openSettings });
      } else if (id === "settings") {
        triggerRef.current?.focus?.();
        openSettings();
      } else if (id === "account-open" || id === "cloud-share-status") {
        triggerRef.current?.focus?.();
        openSettings("account");
      } else if (typeof id === "string" && id.startsWith("action:")) {
        setSelectedAction(id.slice("action:".length));
      }
    };
    const layerClass = wide ? "dshc-launcherLayer" : "dshc-launcherLayer dshc-launcherRail";
    return h3(
      "div",
      { className: layerClass, "data-inset": identity.signedIn && wide },
      h3(import_dsh_client_ui_primitives.Menu, {
        open: menuOpen,
        side: "top",
        portal: true,
        autoFocus: true,
        className: layerClass,
        anchor: triggerButton,
        items: menuItems,
        onClose: () => setMenuOpen(false),
        onSelect: handleSelect
      }),
      selectedAction !== null && typeof renderSlot === "function" ? renderSlot("settings.launcher.action", { close: closeAction }, { only: selectedAction }) : null
    );
  };
}
function resolveNoticeReason(t, devStateName, deviceState) {
  const minVer = typeof deviceState?.minClientVersion === "string" ? deviceState.minClientVersion.trim() : "";
  if (devStateName === "stopped" && minVer) {
    return t("account.stoppedUpdateDesc", { version: minVer });
  }
  const rawReason = typeof deviceState?.reason === "string" ? deviceState.reason.trim() : "";
  if (rawReason && KNOWN_DEVICE_REASON_KEYS.has(rawReason)) {
    return t(`account.deviceReason.${rawReason}`);
  }
  if (devStateName === "foreign") return t("account.foreignDesc");
  if (devStateName === "tombstone") return t("account.tombstoneDesc");
  if (devStateName === "orphaned") return t("account.orphanedDesc");
  if (devStateName === "stopped") return t("launcher.noticeStopped");
  return t("account.brokenDesc");
}
var NOTICE_TITLE_KEYS = Object.freeze({
  foreign: "account.foreignTitle",
  tombstone: "account.tombstoneTitle",
  orphaned: "account.orphanedTitle",
  stopped: "account.stoppedTitle"
});
function resolveNoticePrimaryAction({ devStateName, spaceId, cloudStore, openSettings, setActing, t }) {
  if (REPAIRABLE_DEVICE_STATES.has(devStateName)) {
    const primaryLabel = devStateName === "orphaned" ? t("launcher.noticeActionReregister") : t("launcher.noticeActionRepair");
    const onPrimary = () => {
      if (spaceId && typeof cloudStore?.repairDevice === "function") {
        setActing(true);
        void Promise.resolve(cloudStore.repairDevice({ spaceId, confirmed: true })).finally(() => setActing(false));
      } else {
        openSettings("account");
      }
    };
    return { primaryLabel, onPrimary };
  }
  if (devStateName === "foreign") {
    const onPrimary = () => {
      if (typeof cloudStore?.confirmForeignDevice === "function") {
        setActing(true);
        void Promise.resolve(cloudStore.confirmForeignDevice({ spaceId, action: "replace" })).finally(() => setActing(false));
      } else {
        openSettings("account");
      }
    };
    return { primaryLabel: t("account.foreignReplace"), onPrimary };
  }
  return { primaryLabel: "", onPrimary: null };
}
function createCloudNotices({ cloudStore = null, useCloudState }) {
  return function CloudNotices({ openSettings, t }) {
    const state = useCloudState();
    const [dismissedSig, setDismissedSig] = React3.useState("");
    const [acting, setActing] = React3.useState(false);
    const devStateName = state.signedIn ? deviceStateNameOf(state) : "";
    const isBlocking = Boolean(state.signedIn) && BLOCKING_DEVICE_STATES.has(devStateName);
    const rawReason = typeof state.deviceState?.reason === "string" ? state.deviceState.reason.trim() : "";
    const minVer = typeof state.deviceState?.minClientVersion === "string" ? state.deviceState.minClientVersion.trim() : "";
    const noticeSig = isBlocking ? `${devStateName}:${rawReason}:${state.deviceState?.deviceId || ""}:${minVer}` : "";
    React3.useEffect(() => {
      if (!isBlocking && dismissedSig) setDismissedSig("");
    }, [isBlocking, dismissedSig]);
    if (!isBlocking || dismissedSig && dismissedSig === noticeSig) return null;
    const titleKey = NOTICE_TITLE_KEYS[devStateName] || "account.brokenTitle";
    const reasonText = resolveNoticeReason(t, devStateName, state.deviceState || {});
    const busy = acting || Boolean(state.busy);
    const { primaryLabel, onPrimary } = resolveNoticePrimaryAction({
      devStateName,
      spaceId: state.activeSpaceId || "",
      cloudStore,
      openSettings,
      setActing,
      t
    });
    return h3(
      "div",
      {
        className: "dshc-noticeCard",
        role: "status",
        "data-cloud-notice": devStateName,
        "data-cloud-notice-tone": devStateName === "foreign" ? "warn" : "error"
      },
      h3(
        "div",
        { className: "dshc-noticeHead" },
        h3("span", { className: "dshc-noticeTitle" }, t(titleKey)),
        h3(
          "button",
          {
            type: "button",
            className: "dshc-noticeDismiss",
            "data-cloud-notice-action": "dismiss",
            "aria-label": t("launcher.noticeDismiss"),
            title: t("launcher.noticeDismiss"),
            onClick: () => setDismissedSig(noticeSig)
          },
          h3(CloseSmallIcon, { size: 12 })
        )
      ),
      h3("div", { className: "dshc-noticeReason" }, reasonText),
      h3(
        "div",
        { className: "dshc-noticeActions" },
        primaryLabel && onPrimary ? h3(
          import_dsh_client_ui_primitives.Button,
          {
            type: "button",
            variant: "primary",
            size: "sm",
            className: "dshc-btnPrimary dshc-noticeBtn",
            "data-cloud-notice-action": "primary",
            loading: busy,
            feedback: t("launcher.working"),
            disabled: busy,
            onClick: onPrimary
          },
          primaryLabel
        ) : null,
        h3(
          import_dsh_client_ui_primitives.Button,
          {
            type: "button",
            variant: "ghost",
            size: "sm",
            className: "dshc-noticeBtn",
            "data-cloud-notice-action": "details",
            onClick: () => openSettings("account")
          },
          t("launcher.noticeDetails")
        )
      )
    );
  };
}

// vendor/dsh-cloud/client-src/CloudAccountSection.js
var React11 = __toESM(require("react"), 1);
var Primitives9 = __toESM(require("@deepseek-ai/dsh-client-ui-primitives"), 1);

// vendor/dsh-cloud/client-src/CloudAccountSignedOut.js
var React4 = __toESM(require("react"), 1);
var Primitives3 = __toESM(require("@deepseek-ai/dsh-client-ui-primitives"), 1);
var import_dsh_client_ui_primitives2 = require("@deepseek-ai/dsh-client-ui-primitives");
var h4 = React4.createElement;
var isComponentType2 = (comp) => typeof comp === "function" || typeof comp === "object" && comp !== null && "$$typeof" in comp;
function SafeSegmentedControl({ id, label, value, options, onChange }) {
  const SegmentedControl2 = Primitives3.SegmentedControl;
  if (isComponentType2(SegmentedControl2)) {
    return h4(SegmentedControl2, { id, label, value, options, onChange });
  }
  return h4(
    "div",
    { className: "dshc-row", role: "group", "aria-label": label },
    options.map((opt) => h4(
      import_dsh_client_ui_primitives2.Button,
      {
        key: opt.value,
        type: "button",
        variant: value === opt.value ? "primary" : "ghost",
        size: "sm",
        "aria-pressed": value === opt.value,
        disabled: Boolean(opt.disabled),
        onClick: () => onChange(opt.value)
      },
      opt.label
    ))
  );
}
function SafeFieldRow({ label, hint, children }) {
  const SettingsFieldRow2 = Primitives3.SettingsFieldRow;
  if (isComponentType2(SettingsFieldRow2)) {
    return h4(SettingsFieldRow2, { label, className: "dshc-modalFieldRow", ...hint ? { hint } : {} }, children);
  }
  return h4(
    "div",
    { className: "dshc-field" },
    h4("span", { className: "dshc-fieldLabel" }, label),
    children,
    hint || null
  );
}
function ExternalAuthSection({ providers, busy, onSelect, t }) {
  if (!Array.isArray(providers) || providers.length === 0) return null;
  return h4(
    "div",
    { className: "dshc-col", "data-cloud-section": "external-auth" },
    h4("div", { className: "dshc-divider" }),
    h4("div", { className: "dshc-fieldLabel" }, t("account.externalTitle")),
    h4(
      "div",
      { className: "dshc-row" },
      providers.map((provider) => h4(
        import_dsh_client_ui_primitives2.Button,
        {
          key: provider.id,
          type: "button",
          variant: "outline",
          size: "sm",
          "data-auth-provider": provider.id,
          disabled: busy,
          onClick: () => onSelect(provider.id)
        },
        t("account.externalSignIn", { provider: provider.name || provider.id })
      ))
    )
  );
}
function allowsBrowserAuth(info) {
  return info?.oauth?.enabled === true || info?.authMethods?.includes("pkce");
}
function resolveServerDialogState({ state, serverMode, serverOrigin, localProviders, verifiedInfo }) {
  const trimmedOrigin = serverOrigin.trim();
  const savedOrigin = String(state.serverOrigin || "").trim();
  const serverOriginDirty = serverMode === "self-hosted" && Boolean(trimmedOrigin) && (trimmedOrigin !== savedOrigin || state.serverMode !== "self-hosted");
  const stateProviders = state.authProviders || [];
  const sameServer = Boolean(trimmedOrigin) && trimmedOrigin === savedOrigin;
  const showReachable = verifiedInfo?.origin === trimmedOrigin;
  const info = sameServer ? state.serverInfo : showReachable ? verifiedInfo?.info : null;
  const authProviders = sameServer && stateProviders.length ? stateProviders : sameServer || showReachable ? localProviders : [];
  const oauthSupported = serverMode === "official" || allowsBrowserAuth(info);
  const showAuthActions = serverMode === "self-hosted" && (!state.signedIn || !sameServer && showReachable);
  return { trimmedOrigin, serverOriginDirty, authProviders, oauthSupported, showReachable, showAuthActions };
}
function ServerOriginField({
  serverMode,
  serverOrigin,
  stateServerOrigin,
  showReachable,
  verifiedInfo,
  serverOriginDirty,
  testingServer,
  trimmedOrigin,
  onOriginChange,
  onApplyServer,
  t
}) {
  if (serverMode !== "self-hosted") {
    return stateServerOrigin ? h4("div", { className: "dshc-caption dshc-mono" }, stateServerOrigin) : null;
  }
  return h4(
    SafeFieldRow,
    {
      label: t("account.serverOrigin"),
      hint: showReachable ? h4("div", { className: "dshc-ok", "data-cloud-server-status": "reachable" }, t("account.serverReachable", { name: verifiedInfo.name })) : null
    },
    h4(
      "div",
      { className: "dshc-serverOriginRow" },
      h4(import_dsh_client_ui_primitives2.Input, {
        variant: "form",
        className: "dshc-grow",
        value: serverOrigin,
        onChange: (e) => onOriginChange(e?.target ? e.target.value : String(e || "")),
        onKeyDown: (e) => {
          if (e?.key === "Enter" && !e.nativeEvent?.isComposing) {
            e?.preventDefault?.();
            if (serverOriginDirty && !testingServer) void onApplyServer();
          }
        },
        placeholder: t("account.serverOriginPlaceholder"),
        "aria-label": t("account.serverOrigin"),
        autoComplete: "url"
      }),
      serverOriginDirty ? h4(
        import_dsh_client_ui_primitives2.Button,
        {
          type: "button",
          variant: "outline",
          size: "sm",
          "data-cloud-action": "test-server",
          loading: testingServer,
          feedback: testingServer ? t("account.connectingServer") : void 0,
          disabled: testingServer || !trimmedOrigin,
          onClick: () => void onApplyServer()
        },
        t("account.connectServer")
      ) : null
    )
  );
}
function ServerAuthSection({
  register,
  onToggleRegister,
  email,
  onEmailChange,
  secretInput,
  onSecretChange,
  displayName,
  onDisplayNameChange,
  authProviders,
  busy,
  onExternalOAuth,
  onPasswordSubmit,
  t
}) {
  return h4(
    "div",
    { className: "dshc-col" },
    h4("div", { className: "dshc-divider" }),
    h4(
      "form",
      { id: "dshc-server-auth-form", className: "dshc-form", onSubmit: onPasswordSubmit },
      h4(
        SafeFieldRow,
        { label: t("account.serverFallbackTitle") },
        h4(SafeSegmentedControl, {
          id: "wisle-auth-mode",
          label: t("account.authTabLabel"),
          value: register ? "register" : "signin",
          options: [
            { value: "signin", label: t("account.passwordTabSignIn") },
            { value: "register", label: t("account.passwordTabRegister") }
          ],
          onChange: onToggleRegister
        })
      ),
      h4(
        SafeFieldRow,
        { label: t("account.email") },
        h4(import_dsh_client_ui_primitives2.Input, {
          variant: "form",
          className: "dshc-fullInput",
          type: "email",
          value: email,
          onChange: (e) => onEmailChange(e?.target ? e.target.value : String(e || "")),
          placeholder: t("account.emailPlaceholder"),
          "aria-label": t("account.email"),
          autoComplete: "email"
        })
      ),
      h4(
        SafeFieldRow,
        { label: t("account.password") },
        h4(import_dsh_client_ui_primitives2.Input, {
          variant: "form",
          className: "dshc-fullInput",
          type: "password",
          value: secretInput,
          onChange: (e) => onSecretChange(e?.target ? e.target.value : String(e || "")),
          placeholder: t("account.passwordPlaceholder"),
          "aria-label": t("account.password"),
          autoComplete: register ? "new-password" : "current-password"
        })
      ),
      register ? h4(
        SafeFieldRow,
        { label: t("account.displayName") },
        h4(import_dsh_client_ui_primitives2.Input, {
          variant: "form",
          className: "dshc-fullInput",
          value: displayName,
          onChange: (e) => onDisplayNameChange(e?.target ? e.target.value : String(e || "")),
          placeholder: t("account.displayNamePlaceholder"),
          "aria-label": t("account.displayName"),
          autoComplete: "nickname"
        })
      ) : null
    ),
    h4(ExternalAuthSection, {
      providers: authProviders,
      busy,
      onSelect: onExternalOAuth,
      t
    })
  );
}
function ServerDialogFooter({
  onClose,
  showAuthActions,
  oauthSupported,
  oauthDisabled,
  onOAuth,
  submittingPassword,
  submitDisabled,
  onPasswordSubmit,
  register,
  t
}) {
  return h4(
    React4.Fragment,
    null,
    h4(
      import_dsh_client_ui_primitives2.Button,
      { type: "button", variant: "ghost", size: "sm", onClick: onClose },
      t("common.close")
    ),
    showAuthActions && oauthSupported ? h4(
      import_dsh_client_ui_primitives2.Button,
      {
        type: "button",
        variant: "outline",
        size: "sm",
        disabled: oauthDisabled,
        onClick: onOAuth
      },
      t("account.oauthSignIn")
    ) : null,
    showAuthActions ? h4(
      import_dsh_client_ui_primitives2.Button,
      {
        type: "submit",
        form: "dshc-server-auth-form",
        variant: "primary",
        size: "sm",
        className: "dshc-btnPrimary",
        loading: submittingPassword,
        feedback: submittingPassword ? t(register ? "account.submittingRegister" : "account.submittingSignIn") : void 0,
        disabled: submitDisabled,
        onClick: (e) => {
          if (!e?.currentTarget?.form) void onPasswordSubmit(e);
        }
      },
      register ? t("account.submitRegister") : t("account.submitSignIn")
    ) : null
  );
}
function CloudServerDialog({ open, onClose, state, cloudStore, t }) {
  const officialAvailable = Boolean(state.officialAvailable);
  const initialMode = state.serverMode === "official" && officialAvailable ? "official" : "self-hosted";
  const [serverMode, setServerMode] = React4.useState(initialMode);
  const [serverOrigin, setServerOrigin] = React4.useState(typeof state.serverOrigin === "string" ? state.serverOrigin : "");
  const [localProviders, setLocalProviders] = React4.useState(
    /** @type {Array<{ id: string, name?: string }>} */
    []
  );
  const [register, setRegister] = React4.useState(false);
  const [email, setEmail] = React4.useState("");
  const [secretInput, setSecretInput] = React4.useState("");
  const [displayName, setDisplayName] = React4.useState("");
  const [testingServer, setTestingServer] = React4.useState(false);
  const [submittingPassword, setSubmittingPassword] = React4.useState(false);
  const [verifiedInfo, setVerifiedInfo] = React4.useState(
    /** @type {{ origin: string, name: string, info: any } | null} */
    null
  );
  const editingOrigin = React4.useRef(false);
  const lastExternalModeRef = React4.useRef(initialMode);
  const lastExternalOriginRef = React4.useRef(typeof state.serverOrigin === "string" ? state.serverOrigin : "");
  React4.useEffect(() => {
    const resolvedMode = state.serverMode === "official" && state.officialAvailable ? "official" : "self-hosted";
    if (editingOrigin.current) return;
    if (resolvedMode !== lastExternalModeRef.current) {
      lastExternalModeRef.current = resolvedMode;
      setServerMode(resolvedMode);
    }
    if (!state.officialAvailable && serverMode === "official") {
      setServerMode("self-hosted");
    }
    if (typeof state.serverOrigin === "string" && state.serverOrigin !== lastExternalOriginRef.current) {
      lastExternalOriginRef.current = state.serverOrigin;
      setServerOrigin(state.serverOrigin);
    }
  }, [state.serverMode, state.serverOrigin, state.officialAvailable]);
  React4.useEffect(() => {
    let active = true;
    const origin = verifiedInfo?.origin || (serverMode === state.serverMode ? state.serverOrigin : "");
    setLocalProviders([]);
    if (serverMode !== "self-hosted" || !origin) return;
    const opts = { serverOrigin: origin };
    const load = async () => {
      try {
        if (typeof cloudStore?.listAuthProviders === "function") {
          const res = await cloudStore.listAuthProviders(opts);
          if (active && Array.isArray(res?.providers)) setLocalProviders(res.providers);
          return;
        }
        const raw = await globalThis?.window?.shell?.cloud?.listAuthProviders?.(opts);
        if (active && raw) setLocalProviders(extractAuthProviders(raw));
      } catch {
        if (active) setLocalProviders([]);
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, [cloudStore, serverMode, state.serverMode, state.serverOrigin, verifiedInfo?.origin]);
  const switchMode = (nextMode) => {
    if (nextMode === "official" && !officialAvailable) return;
    editingOrigin.current = true;
    setServerMode(nextMode);
    setSecretInput("");
    setVerifiedInfo(null);
    cloudStore.clearFeedback?.();
    if (nextMode === "official") {
      if (state.signedIn) void cloudStore.switchLinkedServer({ mode: "official" });
      else void cloudStore.setServer({ mode: "official" });
      onClose?.();
      return;
    }
    const trimmed = serverOrigin.trim();
    if (state.serverMode === "official" && trimmed === String(state.serverOrigin || "").trim()) {
      setServerOrigin("");
    }
  };
  const applyServer = async () => {
    const trimmed = serverOrigin.trim();
    if (serverMode === "self-hosted" && !trimmed) return;
    setVerifiedInfo(null);
    setTestingServer(true);
    try {
      const res = await cloudStore.setServer({
        mode: serverMode,
        ...trimmed ? { serverOrigin: trimmed } : {},
        verify: true
      });
      if (res?.ok !== false) {
        const info = res?.result?.probedServerInfo || res?.result?.serverInfo;
        const serverName = info?.displayName || info?.serverName || info?.name || info?.serverId || trimmed;
        setVerifiedInfo({ origin: trimmed, name: String(serverName), info });
      }
    } finally {
      setTestingServer(false);
    }
  };
  const handleOAuth = () => {
    onClose?.();
    void cloudStore.signInOAuth({
      ...serverMode === "self-hosted" && serverOrigin.trim() ? { serverOrigin: serverOrigin.trim() } : {}
    });
  };
  const handleExternalOAuth = (provider) => {
    const trimmed = serverOrigin.trim();
    const payload = {
      provider,
      ...trimmed ? { serverOrigin: trimmed } : {}
    };
    onClose?.();
    if (typeof cloudStore?.signInExternalOAuth === "function") {
      void cloudStore.signInExternalOAuth(payload);
      return;
    }
    void globalThis?.window?.shell?.cloud?.signInExternalOAuth?.(payload);
  };
  const handlePasswordSubmit = async (event) => {
    if (event && typeof event.preventDefault === "function") event.preventDefault();
    if (submittingPassword || state.busy || !email.trim() || !secretInput || !serverOrigin.trim()) return;
    setSubmittingPassword(true);
    try {
      const res = await cloudStore.signInPassword({
        email: email.trim(),
        password: secretInput,
        ...register && displayName.trim() ? { displayName: displayName.trim() } : {},
        register,
        ...serverOrigin.trim() ? { serverOrigin: serverOrigin.trim() } : {}
      });
      if (res?.ok !== false) onClose?.();
    } finally {
      setSubmittingPassword(false);
    }
  };
  const {
    trimmedOrigin,
    serverOriginDirty,
    authProviders,
    oauthSupported,
    showReachable,
    showAuthActions
  } = resolveServerDialogState({ state, serverMode, serverOrigin, localProviders, verifiedInfo });
  const body = h4(
    "div",
    { className: "dshc-form dshc-serverModalBody", "data-cloud-signed-out-form": "true" },
    h4("p", { className: "dshc-modalDesc" }, t("account.serverModalDesc")),
    officialAvailable ? h4(
      SafeFieldRow,
      { label: t("account.serverMode") },
      h4(SafeSegmentedControl, {
        id: "wisle-server-mode",
        label: t("account.serverMode"),
        value: serverMode,
        options: [
          { value: "official", label: t("launcher.officialCloud") },
          { value: "self-hosted", label: t("launcher.selfHosted") }
        ],
        onChange: switchMode
      })
    ) : null,
    h4(ServerOriginField, {
      serverMode,
      serverOrigin,
      stateServerOrigin: state.serverOrigin,
      showReachable,
      verifiedInfo,
      serverOriginDirty,
      testingServer,
      trimmedOrigin,
      onOriginChange: (nextVal) => {
        editingOrigin.current = true;
        setServerOrigin(nextVal);
        if (nextVal.trim() !== serverOrigin.trim()) setSecretInput("");
        if (verifiedInfo && verifiedInfo.origin !== nextVal.trim()) setVerifiedInfo(null);
      },
      onApplyServer: applyServer,
      t
    }),
    showAuthActions ? h4(ServerAuthSection, {
      register,
      onToggleRegister: (next) => {
        setRegister(next === "register");
        cloudStore.clearFeedback?.();
      },
      email,
      onEmailChange: setEmail,
      secretInput,
      onSecretChange: setSecretInput,
      displayName,
      onDisplayNameChange: setDisplayName,
      authProviders,
      busy: Boolean(state.busy || state.signInPending),
      onExternalOAuth: handleExternalOAuth,
      onPasswordSubmit: handlePasswordSubmit,
      t
    }) : null
  );
  const footer = h4(ServerDialogFooter, {
    onClose,
    showAuthActions,
    oauthSupported,
    oauthDisabled: Boolean(state.busy || state.signInPending || !trimmedOrigin),
    onOAuth: handleOAuth,
    submittingPassword,
    submitDisabled: submittingPassword || state.busy || !email.trim() || !secretInput || !trimmedOrigin,
    onPasswordSubmit: handlePasswordSubmit,
    register,
    t
  });
  const Modal3 = Primitives3.Modal;
  if (isComponentType2(Modal3)) {
    return h4(
      Modal3,
      {
        open,
        onClose,
        title: t("account.serverModalTitle"),
        closeLabel: t("common.close"),
        className: "dshc-serverModal",
        contentClassName: "dshc-serverModalContent",
        footer
      },
      body
    );
  }
  return h4(
    "div",
    {
      role: "dialog",
      "aria-modal": "true",
      "aria-label": t("account.serverModalTitle"),
      "data-cloud-server-modal": "true",
      className: "dshc-card"
    },
    h4("strong", null, t("account.serverModalTitle")),
    body,
    h4("div", { className: "dshc-modalFooter", "data-dsh-modal-footer": "true" }, footer)
  );
}
function CloudServerModal({ open, onClose, state, cloudStore, t }) {
  if (!open) return null;
  return h4(CloudServerDialog, { open, onClose, state, cloudStore, t });
}

// vendor/dsh-cloud/client-src/CloudAccountCards.js
var React10 = __toESM(require("react"), 1);
var Primitives8 = __toESM(require("@deepseek-ai/dsh-client-ui-primitives"), 1);
var import_dsh_client_ui_primitives6 = require("@deepseek-ai/dsh-client-ui-primitives");

// vendor/dsh-cloud/client-src/CloudLinkedServersPanel.js
var React6 = __toESM(require("react"), 1);
var Primitives5 = __toESM(require("@deepseek-ai/dsh-client-ui-primitives"), 1);
var import_dsh_client_ui_primitives3 = require("@deepseek-ai/dsh-client-ui-primitives");

// vendor/dsh-cloud/client-src/SafeToast.js
var React5 = __toESM(require("react"), 1);
var Primitives4 = __toESM(require("@deepseek-ai/dsh-client-ui-primitives"), 1);
var h5 = React5.createElement;
var isComponentType3 = (comp) => typeof comp === "function" || typeof comp === "object" && comp !== null && "$$typeof" in comp;
function SafeToast({ text, tone, holdMs = 4500, onDone }) {
  if (!text) return null;
  const Toast2 = Primitives4.Toast;
  if (isComponentType3(Toast2)) {
    return h5(Toast2, { text, tone, holdMs, onDone });
  }
  return h5(
    "div",
    {
      role: tone === "error" ? "alert" : "status",
      className: tone === "error" ? "dshc-error" : "dshc-ok",
      "data-toast-tone": tone,
      "data-cloud-toast": tone
    },
    text
  );
}

// vendor/dsh-cloud/client-src/CloudLinkedServersPanel.js
var h6 = React6.createElement;
var isComponentType4 = (comp) => typeof comp === "function" || typeof comp === "object" && comp !== null && "$$typeof" in comp;
async function copySnippetText(rawText) {
  const nav = typeof globalThis !== "undefined" ? globalThis.navigator : null;
  if (nav?.clipboard && typeof nav.clipboard.writeText === "function") {
    await nav.clipboard.writeText(rawText);
    return true;
  }
  const doc = typeof document !== "undefined" ? document : null;
  if (doc?.createElement && doc?.body) {
    const ta = doc.createElement("textarea");
    ta.value = rawText;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    doc.body.appendChild(ta);
    ta.select?.();
    const ok = typeof doc.execCommand === "function" ? doc.execCommand("copy") : false;
    ta.remove();
    return Boolean(ok);
  }
  return false;
}
function LinkedServerSecretBanner({ secretReceipt, copied, onCopy, onDismiss, t }) {
  const name2 = secretReceipt?.server?.name || secretReceipt?.server?.serverOrigin || "";
  const snippet = String(secretReceipt?.oidcEnvSnippet || "");
  if (!snippet && !secretReceipt?.oidcClientSecret) return null;
  return h6(
    "div",
    { className: "dshc-subBox", "data-linked-server-secret": "true" },
    h6(
      "div",
      { className: "dshc-rowBetween" },
      h6("span", { className: "dshc-fieldLabel" }, t("account.linkedSecretTitle", { name: name2 })),
      h6(
        "div",
        { className: "dshc-row" },
        h6(
          import_dsh_client_ui_primitives3.Button,
          {
            type: "button",
            variant: "primary",
            size: "sm",
            "data-linked-action": "copy-snippet",
            onClick: onCopy
          },
          copied ? t("account.linkedCopied") : t("account.linkedCopySnippet")
        ),
        h6(
          import_dsh_client_ui_primitives3.Button,
          {
            type: "button",
            variant: "ghost",
            size: "sm",
            "data-linked-action": "dismiss-secret",
            onClick: onDismiss
          },
          t("account.linkedDismissSecret")
        )
      )
    ),
    h6("div", { className: "dshc-caption" }, t("account.linkedSecretHint")),
    h6("pre", { className: "dshc-snippetBox", "data-linked-server-snippet": "true" }, snippet || secretReceipt.oidcClientSecret)
  );
}
function LinkedServerRow({ srv, isCurrent, busy, canManage, onConnect, onTogglePolicy, onRotate, onDelete, t }) {
  const allowAny = Boolean(srv.allowAnyWisleUser);
  const policyLabel = allowAny ? t("account.linkedPolicyAny") : t("account.linkedPolicyOwner");
  return h6(
    "div",
    { key: srv.id, className: "dshc-listItem", "data-linked-server-item": srv.id },
    h6(
      "div",
      { className: "dshc-col dshc-grow" },
      h6(
        "div",
        { className: "dshc-row" },
        h6("strong", null, srv.name || srv.serverOrigin),
        h6(import_dsh_client_ui_primitives3.Tag, { tone: "outline" }, policyLabel),
        isCurrent ? h6(import_dsh_client_ui_primitives3.Tag, { tone: "outline" }, t("account.linkedCurrentBadge")) : null
      ),
      h6("div", { className: "dshc-caption dshc-mono" }, `${srv.serverOrigin} \xB7 ${srv.oidcProviderId || "wisle"}`)
    ),
    h6(
      "div",
      { className: "dshc-row" },
      h6(
        import_dsh_client_ui_primitives3.Button,
        {
          type: "button",
          variant: isCurrent ? "ghost" : "primary",
          size: "sm",
          "data-linked-action": "connect",
          "data-linked-server-id": srv.id,
          disabled: busy || isCurrent,
          onClick: () => onConnect(srv)
        },
        isCurrent ? t("account.linkedConnected") : t("account.linkedConnect")
      ),
      canManage ? h6(
        import_dsh_client_ui_primitives3.Button,
        {
          type: "button",
          variant: "ghost",
          size: "sm",
          "data-linked-action": "toggle-policy",
          "data-linked-server-id": srv.id,
          disabled: busy,
          onClick: () => onTogglePolicy(srv)
        },
        t("account.linkedTogglePolicy")
      ) : null,
      canManage ? h6(
        import_dsh_client_ui_primitives3.Button,
        {
          type: "button",
          variant: "ghost",
          size: "sm",
          "data-linked-action": "rotate",
          "data-linked-server-id": srv.id,
          disabled: busy,
          onClick: () => onRotate(srv)
        },
        t("account.linkedRotate")
      ) : null,
      canManage ? h6(
        import_dsh_client_ui_primitives3.Button,
        {
          type: "button",
          variant: "ghost",
          size: "sm",
          "data-linked-action": "delete",
          "data-linked-server-id": srv.id,
          disabled: busy,
          onClick: () => onDelete(srv)
        },
        t("account.linkedDelete")
      ) : null
    )
  );
}
function CreateLinkedServerForm({ name: name2, serverOrigin, allowAny, submitting, disabled, onName, onOrigin, onAllowAny, onSubmit, t }) {
  const safeName = typeof name2 === "string" ? name2 : "";
  const safeOrigin = typeof serverOrigin === "string" ? serverOrigin : "";
  return h6(
    "div",
    { className: "dshc-col", "data-linked-server-form": "true" },
    h6("div", { className: "dshc-fieldLabel" }, t("account.linkedAddTitle")),
    h6(
      "div",
      { className: "dshc-row" },
      h6(import_dsh_client_ui_primitives3.Input, {
        variant: "form",
        className: "dshc-grow",
        value: safeName,
        "data-linked-input": "name",
        placeholder: t("account.linkedNamePlaceholder"),
        disabled,
        onChange: (e) => onName(e?.target ? e.target.value : String(e || ""))
      }),
      h6(import_dsh_client_ui_primitives3.Input, {
        variant: "form",
        className: "dshc-grow",
        value: safeOrigin,
        "data-linked-input": "origin",
        placeholder: t("account.linkedOriginPlaceholder"),
        disabled,
        onChange: (e) => onOrigin(e?.target ? e.target.value : String(e || ""))
      })
    ),
    h6(
      "div",
      { className: "dshc-rowBetween" },
      isComponentType4(Primitives5.Checkbox) ? h6(Primitives5.Checkbox, {
        checked: allowAny === true,
        disabled,
        label: t("account.linkedAllowAnyLabel"),
        "aria-label": t("account.linkedAllowAnyLabel"),
        onChange: (next) => onAllowAny(Boolean(next))
      }) : h6(
        "label",
        { className: "dshc-checkLabel" },
        h6("input", {
          type: "checkbox",
          checked: allowAny === true,
          disabled,
          "data-linked-input": "allow-any",
          onChange: (e) => onAllowAny(Boolean(e?.target?.checked))
        }),
        h6("span", null, t("account.linkedAllowAnyLabel"))
      ),
      h6(
        import_dsh_client_ui_primitives3.Button,
        {
          type: "button",
          variant: "outline",
          size: "sm",
          "data-linked-action": "create",
          loading: submitting === true,
          feedback: submitting === true ? t("account.linkedAdding") : void 0,
          disabled: disabled || submitting === true || !safeName.trim() || !safeOrigin.trim(),
          onClick: onSubmit
        },
        t("account.linkedAddButton")
      )
    )
  );
}
function currentNodeLabel(selfHosted, origin, servers) {
  if (!selfHosted) return "launcher.officialCloud";
  return servers.some((srv) => srv.serverOrigin === origin) ? "account.linkedNode" : "launcher.selfHosted";
}
var DEFAULT_PANEL_FORM = Object.freeze({
  name: "",
  serverOrigin: "",
  allowAny: false,
  submitting: false,
  copied: false,
  feedback: (
    /** @type {{ id: number, tone: 'ok' | 'error', text: string } | null} */
    null
  )
});
function CloudLinkedServersPanel({ state, cloudStore, t }) {
  const [rawForm, setRawForm] = React6.useState(DEFAULT_PANEL_FORM);
  const form = rawForm && typeof rawForm === "object" ? { ...DEFAULT_PANEL_FORM, ...rawForm } : DEFAULT_PANEL_FORM;
  const patchForm = (patch) => setRawForm((prev) => ({
    ...prev && typeof prev === "object" ? { ...DEFAULT_PANEL_FORM, ...prev } : DEFAULT_PANEL_FORM,
    ...patch
  }));
  const feedbackSeqRef = React6.useRef(0);
  const currentUserId = state.user?.id || state.user?.userId;
  const contextKey = `${Boolean(state.signedIn)}|${state.serverOrigin || ""}|${currentUserId}`;
  React6.useEffect(() => {
    setRawForm(DEFAULT_PANEL_FORM);
  }, [contextKey]);
  const servers = Array.isArray(state.linkedServers) ? state.linkedServers : [];
  const canManage = Boolean(state.linkedServersEnabled);
  const isSelfHosted = state.serverMode === "self-hosted";
  const currentOrigin = String(state.serverOrigin || "").replace(/\/+$/, "");
  const nodeLabel = currentNodeLabel(isSelfHosted, currentOrigin, servers);
  const handleCreate = async () => {
    const trimmedName = form.name.trim();
    const trimmedOrigin = form.serverOrigin.trim();
    if (!trimmedName || !trimmedOrigin || form.submitting || state.busy) return;
    patchForm({ submitting: true, feedback: null, copied: false });
    try {
      const res = await cloudStore.createLinkedServer?.({
        name: trimmedName,
        serverOrigin: trimmedOrigin,
        allowAnyWisleUser: Boolean(form.allowAny)
      });
      if (res?.stale) return;
      if (res && res.ok === false) {
        patchForm({ feedback: { id: ++feedbackSeqRef.current, tone: "error", text: res.error || t("account.linkedActionFailed") } });
        return;
      }
      patchForm({
        name: "",
        serverOrigin: "",
        allowAny: false,
        feedback: { id: ++feedbackSeqRef.current, tone: "ok", text: t("account.linkedCreateSuccess") }
      });
    } catch (err) {
      patchForm({
        feedback: { id: ++feedbackSeqRef.current, tone: "error", text: err instanceof Error ? err.message : t("account.linkedActionFailed") }
      });
    } finally {
      patchForm({ submitting: false });
    }
  };
  const handleCopy = async () => {
    const text = String(state.lastLinkedServerSecret?.oidcEnvSnippet || state.lastLinkedServerSecret?.oidcClientSecret || "");
    if (!text) return;
    try {
      const ok = await copySnippetText(text);
      if (ok) patchForm({ copied: true });
    } catch {
    }
  };
  return h6(
    "div",
    { className: "dshc-col", "data-cloud-section": "linked-servers" },
    h6(
      "div",
      { className: "dshc-rowBetween" },
      h6(
        "div",
        { className: "dshc-row" },
        h6("span", { className: "dshc-fieldLabel" }, t("account.linkedTitle")),
        h6(
          "span",
          { "data-cloud-current-node-badge": isSelfHosted ? "self-hosted" : "official" },
          h6(import_dsh_client_ui_primitives3.Tag, { tone: "outline" }, t(nodeLabel))
        )
      ),
      isSelfHosted && state.officialAvailable !== false ? h6(
        import_dsh_client_ui_primitives3.Button,
        {
          type: "button",
          variant: "outline",
          size: "sm",
          "data-linked-action": "switch-official",
          disabled: Boolean(state.busy),
          onClick: () => cloudStore.switchLinkedServer?.({ mode: "official" })
        },
        t("account.linkedSwitchOfficial")
      ) : null
    ),
    !canManage && state.linkedServersCached ? h6("div", { className: "dshc-caption", "data-linked-cached-hint": "true" }, t("account.linkedCachedHint")) : null,
    state.lastLinkedServerSecret ? h6(LinkedServerSecretBanner, {
      secretReceipt: state.lastLinkedServerSecret,
      copied: form.copied,
      onCopy: () => void handleCopy(),
      onDismiss: () => {
        patchForm({ copied: false });
        cloudStore.dismissLinkedServerSecret?.();
      },
      t
    }) : null,
    servers.length === 0 ? h6("div", { className: "dshc-caption", "data-linked-empty": "true" }, t("account.linkedEmpty")) : h6(
      "div",
      { className: "dshc-list" },
      servers.map((srv) => h6(LinkedServerRow, {
        key: srv.id,
        srv,
        isCurrent: Boolean(currentOrigin && srv.serverOrigin === currentOrigin),
        busy: Boolean(state.busy),
        canManage,
        onConnect: (target) => cloudStore.switchLinkedServer?.({
          serverOrigin: target.serverOrigin,
          oidcProviderId: target.oidcProviderId || "wisle"
        }),
        onTogglePolicy: (target) => cloudStore.updateLinkedServer?.({
          id: target.id,
          allowAnyWisleUser: !target.allowAnyWisleUser
        }),
        onRotate: (target) => {
          patchForm({ copied: false });
          return cloudStore.rotateLinkedServerSecret?.({ id: target.id });
        },
        onDelete: (target) => cloudStore.deleteLinkedServer?.({ id: target.id }),
        t
      }))
    ),
    form.feedback ? h6(SafeToast, {
      key: `linked-toast:${form.feedback.id}`,
      text: form.feedback.text,
      tone: form.feedback.tone === "error" ? "error" : "success",
      holdMs: 4500,
      onDone: () => patchForm({ feedback: null })
    }) : null,
    canManage ? h6(CreateLinkedServerForm, {
      name: form.name,
      serverOrigin: form.serverOrigin,
      allowAny: form.allowAny,
      submitting: form.submitting,
      disabled: Boolean(state.busy),
      onName: (v) => patchForm({ name: v }),
      onOrigin: (v) => patchForm({ serverOrigin: v }),
      onAllowAny: (v) => patchForm({ allowAny: v }),
      onSubmit: () => void handleCreate(),
      t
    }) : null
  );
}

// vendor/dsh-cloud/client-src/CloudDevicePanels.js
var React7 = __toESM(require("react"), 1);
var Primitives6 = __toESM(require("@deepseek-ai/dsh-client-ui-primitives"), 1);
var import_dsh_client_ui_primitives4 = require("@deepseek-ai/dsh-client-ui-primitives");
var import_device_status7 = __toESM(require_device_status(), 1);
var h7 = React7.createElement;
var isComponentType5 = (comp) => typeof comp === "function" || typeof comp === "object" && comp !== null && "$$typeof" in comp;
var DEVICE_STATE_KEYS = Object.freeze([
  "unpaired",
  "active",
  "signed-out",
  "offline",
  "busy",
  "foreign",
  "tombstone",
  "orphaned",
  "broken",
  "stopped"
]);
var ALERT_DEVICE_STATES = /* @__PURE__ */ new Set(["foreign", "broken", "tombstone", "orphaned", "stopped"]);
var TRUST_REASON_KEYS = Object.freeze({
  "seal-tamper": "account.trustReason.seal-tamper",
  "keychain-unavailable": "account.trustReason.keychain-unavailable",
  "macos-rebrand-key-mismatch": "account.trustReason.macos-rebrand-key-mismatch"
});
function formatTrustLockReason(rawReason, t) {
  const text = typeof rawReason === "string" ? rawReason.trim() : "";
  if (!text) return t("account.lockedEnforce");
  const directKey = (
    /** @type {Record<string, string>} */
    TRUST_REASON_KEYS[text]
  );
  if (directKey) return t(directKey);
  if (text.startsWith("trust-tampered")) return t("account.trustReason.trust-tampered");
  if (/^[a-z0-9_.:-]+$/i.test(text)) return t("account.lockedEnforce");
  return text;
}
var KNOWN_DEVICE_REASON_KEYS2 = /* @__PURE__ */ new Set([
  "unauthorized",
  "decrypt-failed",
  "keychain-unavailable",
  "corrupt-envelope",
  "corrupt-payload",
  "corrupt-store",
  "binding-mismatch",
  "slot-isolation-mismatch",
  "missing-token",
  "integrity-error",
  "device-not-found",
  "revoked",
  "second-factor",
  "update-required"
]);
var REPAIRABLE_BANNER_KEYS = Object.freeze({
  tombstone: Object.freeze({
    title: "account.tombstoneTitle",
    desc: "account.tombstoneDesc",
    action: "account.tombstoneAction"
  }),
  orphaned: Object.freeze({
    title: "account.orphanedTitle",
    desc: "account.orphanedDesc",
    action: "account.orphanedAction"
  }),
  broken: Object.freeze({
    title: "account.brokenTitle",
    desc: "account.brokenDesc",
    action: "account.brokenAction"
  })
});
function formatDeviceState(t, stateName) {
  const key = DEVICE_STATE_KEYS.includes(stateName) ? stateName : "unpaired";
  return t(`account.deviceState.${key}`);
}
function formatDeviceReason(t, rawReason) {
  const reason = typeof rawReason === "string" ? rawReason.trim() : "";
  if (!reason) return "";
  if (KNOWN_DEVICE_REASON_KEYS2.has(reason)) {
    return t(`account.deviceReason.${reason}`);
  }
  return reason;
}
function ForeignDeviceBanner({ spaceId, busy, cloudStore, t }) {
  return h7(
    "div",
    { className: "dshc-listItem dshc-deviceBanner", "data-foreign-device-banner": "true", "data-cloud-device-banner": "foreign" },
    h7(
      "div",
      { className: "dshc-col dshc-grow" },
      h7("strong", null, t("account.foreignTitle")),
      h7("div", { className: "dshc-caption" }, t("account.foreignDesc"))
    ),
    h7(
      "div",
      { className: "dshc-row" },
      h7(
        import_dsh_client_ui_primitives4.Button,
        {
          type: "button",
          variant: "primary",
          size: "sm",
          className: "dshc-btnPrimary",
          loading: Boolean(busy),
          feedback: busy ? t("account.foreignReplacing") : void 0,
          disabled: busy,
          onClick: () => void cloudStore.confirmForeignDevice({ spaceId, action: "replace" })
        },
        t("account.foreignReplace")
      ),
      h7(
        import_dsh_client_ui_primitives4.Button,
        {
          type: "button",
          variant: "ghost",
          size: "sm",
          disabled: busy,
          onClick: () => void cloudStore.confirmForeignDevice({ spaceId, action: "cancel" })
        },
        t("account.foreignCancel")
      )
    )
  );
}
function StoppedDeviceBanner({ minClientVersion, reasonText, t }) {
  const minVer = typeof minClientVersion === "string" ? minClientVersion.trim() : "";
  const desc = minVer ? t("account.stoppedUpdateDesc", { version: minVer }) : reasonText || t("account.stoppedDesc");
  return h7(
    "div",
    { className: "dshc-listItem dshc-deviceBanner", "data-cloud-device-banner": "stopped" },
    h7(
      "div",
      { className: "dshc-col dshc-grow" },
      h7("strong", null, t("account.stoppedTitle")),
      h7("div", { className: "dshc-caption" }, desc)
    )
  );
}
function DeviceStatusBanner({ state, cloudStore, t }) {
  const currentDevState = deviceStateNameOf(state);
  if (!ALERT_DEVICE_STATES.has(currentDevState)) return null;
  const spaceId = state.activeSpaceId || "";
  const rawReason = typeof state.deviceState?.reason === "string" ? state.deviceState.reason.trim() : "";
  const reasonText = formatDeviceReason(t, rawReason);
  if (currentDevState === "foreign") {
    return h7(ForeignDeviceBanner, { spaceId, busy: state.busy, cloudStore, t });
  }
  if (currentDevState === "stopped") {
    return h7(StoppedDeviceBanner, { minClientVersion: state.deviceState?.minClientVersion, reasonText, t });
  }
  const keys = REPAIRABLE_BANNER_KEYS[currentDevState] || REPAIRABLE_BANNER_KEYS.broken;
  const isKeychainUnavailable = currentDevState === "broken" && rawReason === "keychain-unavailable";
  const canRepair = typeof cloudStore?.repairDevice === "function" && Boolean(spaceId);
  const bannerClassName = currentDevState === "broken" || currentDevState === "tombstone" ? "dshc-listItem dshc-deviceBanner dshc-deviceBannerError" : "dshc-listItem dshc-deviceBanner";
  return h7(
    "div",
    {
      className: bannerClassName,
      "data-cloud-device-banner": currentDevState,
      ...rawReason ? { "data-cloud-device-reason": rawReason } : {}
    },
    h7(
      "div",
      { className: "dshc-col dshc-grow" },
      h7("strong", null, t(keys.title)),
      h7("div", { className: "dshc-caption" }, reasonText || t(keys.desc))
    ),
    h7(
      "div",
      { className: "dshc-row" },
      isKeychainUnavailable ? h7(
        import_dsh_client_ui_primitives4.Button,
        {
          type: "button",
          variant: "ghost",
          size: "sm",
          "data-cloud-action": "retry-device-check",
          disabled: state.busy,
          onClick: () => void cloudStore.refreshDetails?.()
        },
        t("account.keychainRetryAction")
      ) : null,
      h7(
        import_dsh_client_ui_primitives4.Button,
        {
          type: "button",
          variant: "primary",
          size: "sm",
          className: "dshc-btnPrimary",
          "data-cloud-action": "repair-device",
          loading: state.busy,
          feedback: state.busy ? t("account.repairingDevice") : void 0,
          disabled: state.busy || !canRepair,
          onClick: () => void cloudStore.repairDevice({ spaceId, confirmed: true })
        },
        t(keys.action)
      )
    )
  );
}
function SafeDisclosureRow({ icon, title, open, onToggle, children }) {
  const DisclosureRow3 = Primitives6.DisclosureRow;
  if (isComponentType5(DisclosureRow3)) {
    return h7(
      "div",
      { "data-cloud-advanced-toggle": open ? "open" : "closed" },
      h7(
        DisclosureRow3,
        {
          icon,
          title,
          open,
          expandable: true,
          expandOnRowClick: true,
          onToggle
        },
        children
      )
    );
  }
  return h7(
    "div",
    { className: "dshc-col" },
    h7(
      import_dsh_client_ui_primitives4.Button,
      {
        type: "button",
        variant: "ghost",
        size: "sm",
        "data-cloud-advanced-toggle": open ? "open" : "closed",
        "aria-expanded": open,
        onClick: onToggle
      },
      title
    ),
    open ? children : null
  );
}
function spaceDetails(space, t) {
  const kind = ["personal", "team"].includes(space?.kind) ? t(`account.spaceKind.${space.kind}`) : "";
  const role = ["owner", "admin", "member", "viewer"].includes(space?.role) ? t(`account.spaceRole.${space.role}`) : "";
  return [kind, role].filter(Boolean).join(" \xB7 ");
}
function SpacesPanel({ state, cloudStore, t }) {
  const spaces = Array.isArray(state.spaces) ? state.spaces : [];
  if (spaces.length === 0) return null;
  return h7(
    "div",
    { className: "dshc-col", "data-cloud-section": "spaces" },
    h7("div", { className: "dshc-fieldLabel" }, t("account.spacesTitle")),
    h7(
      "div",
      { className: "dshc-list" },
      spaces.map((sp, index) => {
        const id = typeof sp === "string" ? sp : sp?.spaceId || sp?.id || String(index);
        const title = typeof sp === "object" && sp?.name ? sp.name : id;
        const active = id === state.activeSpaceId;
        const rawMachineSize = typeof sp === "object" ? sp?.sandboxMachineSize : "";
        const machineSize = rawMachineSize === "m_2c4g" ? t("account.subMachineM2c4g") : rawMachineSize === "s_2c2g" ? t("account.subMachineS2c2g") : t("account.subMachineS1c2g");
        return h7(
          "div",
          { key: id, className: "dshc-listItem" },
          h7(
            "div",
            { className: "dshc-col" },
            h7("span", null, title),
            h7("span", { className: "dshc-caption" }, spaceDetails(sp, t))
          ),
          h7(
            "div",
            { className: "dshc-row" },
            h7("span", { "data-cloud-space-machine": id }, h7(import_dsh_client_ui_primitives4.Tag, { tone: "outline" }, machineSize)),
            active ? h7(import_dsh_client_ui_primitives4.Tag, { tone: "outline" }, t("account.spaceActive")) : h7(import_dsh_client_ui_primitives4.Button, {
              type: "button",
              size: "sm",
              variant: "outline",
              disabled: state.busy,
              "data-cloud-space-switch": id,
              "aria-label": t("account.switchSpaceNamed", { name: title }),
              onClick: () => void cloudStore.switchSpace(id)
            }, t("account.switchSpace"))
          )
        );
      })
    )
  );
}
function resolveDeviceRowState(dev) {
  const presence = (0, import_device_status7.decodeDevicePresence)(dev);
  if (presence.revoked || dev?.status === "revoked") return "tombstone";
  if (dev?.state && dev.state !== "active") return dev.state;
  if (!presence.online) return "offline";
  return presence.busy ? "busy" : "active";
}
function DevicesPanel({ state, cloudStore, t }) {
  const devices = Array.isArray(state.devices) ? state.devices : [];
  const spaceId = state.activeSpaceId || "";
  const pairing = deviceStateNameOf(state);
  const currentDevState = pairing === "active" && !state.tunnelConnected ? "offline" : pairing;
  const deviceReason = formatDeviceReason(t, state.deviceState?.reason);
  return h7(
    "div",
    { className: "dshc-col", "data-cloud-section": "devices" },
    h7(
      "div",
      { className: "dshc-rowBetween" },
      h7(
        "div",
        { className: "dshc-row" },
        h7("span", { className: "dshc-fieldLabel" }, t("account.devicesTitle")),
        h7(import_dsh_client_ui_primitives4.Tag, { tone: ALERT_DEVICE_STATES.has(currentDevState) ? "warning" : "outline" }, formatDeviceState(t, currentDevState))
      ),
      h7(
        import_dsh_client_ui_primitives4.Button,
        {
          type: "button",
          variant: "ghost",
          size: "sm",
          disabled: state.busy,
          onClick: () => void cloudStore.listDevices(spaceId ? { spaceId } : void 0)
        },
        t("account.devicesRefresh")
      )
    ),
    !ALERT_DEVICE_STATES.has(currentDevState) && deviceReason ? h7("div", { className: "dshc-caption" }, deviceReason) : null,
    h7(DeviceStatusBanner, { state, cloudStore, t }),
    devices.length === 0 ? h7("div", { className: "dshc-caption" }, t("account.devicesEmpty")) : h7(
      "div",
      { className: "dshc-list" },
      devices.map((dev, idx) => {
        const deviceId = dev?.deviceId || dev?.id || String(idx);
        const name2 = dev?.name || dev?.hostname || deviceId;
        const devState = resolveDeviceRowState(dev);
        return h7(
          "div",
          { key: deviceId, className: "dshc-listItem" },
          h7(
            "div",
            { className: "dshc-col" },
            h7("span", null, name2),
            h7("span", { className: "dshc-caption dshc-mono" }, `${deviceId} \xB7 ${formatDeviceState(t, devState)}`)
          ),
          h7(
            import_dsh_client_ui_primitives4.Button,
            {
              type: "button",
              variant: "ghost",
              size: "sm",
              disabled: state.busy || devState === "tombstone" || dev?.status === "revoked",
              onClick: () => void cloudStore.revokeDevice({ deviceId, reason: "revoked" })
            },
            t("account.revokeDevice")
          )
        );
      })
    )
  );
}
function grantDetails(grant, t) {
  const tier = grant.allowedTier || grant.scope;
  return t("account.grantDetails", {
    device: grant.deviceId || t("account.grantAnyDevice"),
    scope: t(tier === "run" ? "account.grantScopeRun" : "account.grantScopeReadOnly"),
    expiry: grant.expiresAtMs ? new Date(grant.expiresAtMs).toLocaleString() : t("account.grantUnknownExpiry")
  });
}
function TrustAndGrantsPanel({ state, cloudStore, t }) {
  const [scope, setScope] = React7.useState("read-only");
  const [workspacePath, setWorkspacePath] = React7.useState("");
  const [logicalRepoKey, setLogicalRepoKey] = React7.useState("");
  const [label, setLabel] = React7.useState("");
  const [ttlDays, setTtlDays] = React7.useState("30");
  const grants = Array.isArray(state.standingGrants) ? state.standingGrants : [];
  const trust = state.trustMode || {};
  const effectiveTrustMode = trust.effectiveMode || trust.mode || "enforce";
  const downgradeLocked = Boolean(trust.lockedToEnforce || trust.canDowngrade === false);
  const grantsLocked = trust.canIssueStandingGrant === false || !state.activeSpaceId || !state.deviceState?.deviceId;
  const handleGrant = async () => {
    if (grantsLocked) return;
    const parsed = Number.parseInt(ttlDays, 10);
    const clampedDays = Number.isFinite(parsed) ? Math.min(30, Math.max(1, parsed)) : 30;
    const trimmedPath = workspacePath.trim();
    const trimmedRepo = logicalRepoKey.trim();
    if (!trimmedPath && !trimmedRepo) return;
    const result = await cloudStore.grantStanding({
      spaceId: state.activeSpaceId,
      deviceId: state.deviceState?.deviceId,
      scope: scope === "run" ? "run" : "read-only",
      ...trimmedPath ? { workspacePath: trimmedPath } : {},
      ...trimmedRepo ? { logicalRepoKey: trimmedRepo } : {},
      ttlDays: clampedDays,
      ...label.trim() ? { label: label.trim() } : {}
    });
    if (!result?.ok) return;
    setWorkspacePath("");
    setLogicalRepoKey("");
    setLabel("");
  };
  return h7(
    "div",
    { className: "dshc-col", "data-cloud-section": "trust-grants" },
    h7(
      "div",
      { className: "dshc-rowBetween" },
      h7("span", { className: "dshc-fieldLabel" }, t("account.trustTitle")),
      h7(
        import_dsh_client_ui_primitives4.Tag,
        { tone: "outline", "data-seal-status": trust.sealIntact === false ? "tampered" : "intact" },
        trust.tamperDetected || trust.sealIntact === false ? t("account.sealTampered") : t("account.sealIntact")
      )
    ),
    h7("div", { className: "dshc-caption" }, t("account.trustDesc")),
    downgradeLocked ? h7("div", { className: "dshc-error", "data-trust-locked": "true" }, formatTrustLockReason(trust.reason, t)) : null,
    h7(
      "div",
      { className: "dshc-row", role: "group", "aria-label": t("account.trustTitle") },
      TRUST_MODES.map((mode) => h7(
        import_dsh_client_ui_primitives4.Button,
        {
          key: mode,
          type: "button",
          variant: effectiveTrustMode === mode ? "primary" : "ghost",
          size: "sm",
          "aria-pressed": effectiveTrustMode === mode,
          disabled: state.busy || downgradeLocked && mode !== "enforce",
          onClick: () => void cloudStore.setTrustMode({ mode })
        },
        t(`account.trust.${mode}`)
      ))
    ),
    h7("div", { className: "dshc-fieldLabel dshc-sectionTopGap" }, t("account.grantsTitle")),
    grants.length === 0 ? h7("div", { className: "dshc-caption" }, t("account.grantsEmpty")) : h7(
      "div",
      { className: "dshc-list" },
      grants.map((grant, idx) => {
        const grantId = grant?.grantId || grant?.id || String(idx);
        const desc = grant?.label || grant?.workspacePath || grant?.logicalRepoKey || grant?.pathPrefixes?.[0] || grantId;
        return h7(
          "div",
          { key: grantId, className: "dshc-listItem" },
          h7(
            "div",
            { className: "dshc-col" },
            h7("span", null, desc),
            grant.label && grant.workspacePath ? h7("span", { className: "dshc-caption" }, grant.workspacePath) : null,
            h7("span", { className: "dshc-caption" }, grantDetails(grant, t)),
            !grant.remoteGrantId ? h7("span", { className: "dshc-caption" }, t("account.grantLocal")) : null
          ),
          h7(
            import_dsh_client_ui_primitives4.Button,
            {
              type: "button",
              variant: "ghost",
              size: "sm",
              disabled: state.busy,
              onClick: () => void cloudStore.revokeStanding({ grantId })
            },
            t("account.grantRevoke")
          )
        );
      })
    ),
    h7(
      "div",
      { className: "dshc-grantForm" },
      h7(
        "div",
        { className: "dshc-grantRow1" },
        h7(import_dsh_client_ui_primitives4.SettingsSelect, {
          variant: "inline",
          portal: true,
          value: scope,
          options: [
            { id: "read-only", label: t("account.grantScopeReadOnly") },
            { id: "run", label: t("account.grantScopeRun") }
          ],
          onChange: (next) => setScope(next),
          "aria-label": t("account.grantScope")
        }),
        h7(import_dsh_client_ui_primitives4.Input, {
          value: workspacePath,
          onChange: (e) => setWorkspacePath(e?.target ? e.target.value : String(e || "")),
          placeholder: t("account.grantPathPlaceholder")
        }),
        h7(import_dsh_client_ui_primitives4.Input, {
          value: ttlDays,
          onChange: (e) => setTtlDays(e?.target ? e.target.value : String(e || "")),
          placeholder: t("account.grantTtlPlaceholder")
        })
      ),
      h7(
        "div",
        { className: "dshc-grantRow2" },
        h7(import_dsh_client_ui_primitives4.Input, {
          value: logicalRepoKey,
          onChange: (e) => setLogicalRepoKey(e?.target ? e.target.value : String(e || "")),
          placeholder: t("account.grantRepoPlaceholder")
        }),
        h7(import_dsh_client_ui_primitives4.Input, {
          value: label,
          onChange: (e) => setLabel(e?.target ? e.target.value : String(e || "")),
          placeholder: t("account.grantLabelPlaceholder")
        }),
        h7(
          import_dsh_client_ui_primitives4.Button,
          {
            type: "button",
            variant: "outline",
            size: "sm",
            disabled: state.busy || grantsLocked || !workspacePath.trim() && !logicalRepoKey.trim(),
            onClick: handleGrant
          },
          t("account.grantAdd")
        )
      )
    )
  );
}

// vendor/dsh-cloud/client-src/CloudBillingPanel.js
var React8 = __toESM(require("react"), 1);
var import_dsh_client_ui_primitives5 = require("@deepseek-ai/dsh-client-ui-primitives");
var h8 = React8.createElement;
var SANDBOX_MACHINE_OPTIONS = Object.freeze([
  Object.freeze({ id: "s_1c2g", labelKey: "account.subMachineS1c2g" }),
  Object.freeze({ id: "s_2c2g", labelKey: "account.subMachineS2c2g" }),
  Object.freeze({ id: "m_2c4g", labelKey: "account.subMachineM2c4g" })
]);
var WALLET_STATUS_META = Object.freeze({
  active: Object.freeze({ key: "account.walletStatusActive", tone: "outline" }),
  frozen: Object.freeze({ key: "account.walletStatusFrozen", tone: "danger" }),
  exhausted: Object.freeze({ key: "account.walletStatusExhausted", tone: "warning" }),
  suspended: Object.freeze({ key: "account.walletStatusSuspended", tone: "danger" })
});
function formatBillingMoney(cents, currency = "USD") {
  if (cents === null || cents === void 0 || !Number.isFinite(Number(cents))) return "-";
  const numeric = Number(cents);
  const sign = numeric < 0 ? "-" : "";
  const formatted = (Math.abs(numeric) / 100).toFixed(2);
  const code = String(currency || "USD").toUpperCase();
  if (code === "CNY") return `${sign}\xA5${formatted}`;
  if (code === "USD") return `${sign}$${formatted}`;
  return `${sign}${formatted} ${code}`;
}
var LEDGER_KIND_KEYS = Object.freeze({
  usage: "account.billingKind.usage",
  topup: "account.billingKind.topup",
  credit: "account.billingKind.credit",
  refund: "account.billingKind.refund",
  adjustment: "account.billingKind.adjustment",
  subscription: "account.billingKind.subscription"
});
function formatLedgerKind(rawKind, t) {
  const normalized = typeof rawKind === "string" ? rawKind.trim().toLowerCase() : "";
  const key = (
    /** @type {Record<string, string>} */
    LEDGER_KIND_KEYS[normalized || "usage"]
  );
  return key ? t(key) : String(rawKind || t("account.billingKind.usage"));
}
function BillingLedgerList({ ledger, currency, t }) {
  if (!Array.isArray(ledger) || ledger.length === 0) {
    return h8("div", { className: "dshc-caption", "data-cloud-billing": "ledger-empty" }, t("account.billingLedgerEmpty"));
  }
  return h8(
    "div",
    { className: "dshc-list", "data-cloud-billing": "ledger" },
    ledger.slice(0, 10).map((entry, idx) => {
      const id = String(entry?.id || idx);
      const kindLabel = formatLedgerKind(entry?.kind, t);
      const desc = entry?.description || kindLabel || id;
      return h8(
        "div",
        { key: id, className: "dshc-listItem", "data-cloud-ledger-item": id },
        h8(
          "div",
          { className: "dshc-col" },
          h8("span", null, desc),
          h8("span", { className: "dshc-caption" }, kindLabel)
        ),
        h8("span", { className: "dshc-mono" }, formatBillingMoney(entry?.amountCents, currency))
      );
    })
  );
}
function formatComputeHours(minutes, multiplier) {
  const numeric = Number(minutes);
  if (!Number.isFinite(numeric) || numeric <= 0) return "0";
  const hours = numeric / (60 * multiplier);
  const rounded = Math.round(hours * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}
function formatExpiryDate(ms) {
  if (ms === null || ms === void 0 || !Number.isFinite(Number(ms)) || Number(ms) <= 0) return "";
  return new Date(Number(ms)).toLocaleDateString("sv-SE");
}
function resolveMachineDisabledReason(sub, activeSpace, activeSpaceId, t) {
  if (!activeSpaceId) return t("account.subMachineDisabledNoSpace");
  const role = typeof activeSpace?.role === "string" ? activeSpace.role.trim().toLowerCase() : "";
  if (typeof activeSpace?.sandboxConfigAllowed === "boolean") {
    if (activeSpace.sandboxConfigAllowed) return "";
    return role && role !== "owner" && role !== "admin" ? t("account.subMachineDisabledRole") : t("account.subMachineDisabledFree");
  }
  const noAllowedSizes = Array.isArray(sub.allowedMachineSizes) && sub.allowedMachineSizes.length === 0;
  if (sub.enforcementEnabled && (!sub.allowCloudSandbox || noAllowedSizes)) {
    return t("account.subMachineDisabledFree");
  }
  if (role && role !== "owner" && role !== "admin") {
    return t("account.subMachineDisabledRole");
  }
  return "";
}
function formatWalletStatusMeta(rawStatus, t) {
  const status = typeof rawStatus === "string" ? rawStatus.trim().toLowerCase() : "";
  if (!status) return null;
  const known = WALLET_STATUS_META[status];
  if (known) return { label: t(known.key), tone: known.tone };
  return { label: String(rawStatus).trim(), tone: "outline" };
}
async function fetchBillingSummary(cloudStore, queryOpts) {
  if (typeof cloudStore?.getBillingSummary === "function") {
    const res = await cloudStore.getBillingSummary(queryOpts);
    return res?.summary || null;
  }
  const raw = await globalThis?.window?.shell?.cloud?.getBillingSummary?.(queryOpts);
  return normalizeBillingSummary(raw);
}
async function invokeRedeemCode(cloudStore, payload) {
  if (typeof cloudStore?.redeemSubscriptionCode === "function") {
    return cloudStore.redeemSubscriptionCode(payload);
  }
  return globalThis?.window?.shell?.cloud?.redeemSubscriptionCode?.(payload);
}
async function invokeMachineSizeUpdate(cloudStore, payload) {
  if (typeof cloudStore?.setSpaceSandboxConfig === "function") {
    return cloudStore.setSpaceSandboxConfig(payload);
  }
  return globalThis?.window?.shell?.cloud?.setSpaceSandboxConfig?.(payload);
}
function resolveSubStatus(sub, t) {
  if (!sub) return { subStatusLabel: "", subStatusTone: "outline" };
  const subStatusLabel = sub.status === "expired" ? t("account.subStatusExpired") : sub.status === "active" ? t("account.subStatusActive") : sub.status;
  const subStatusTone = sub.status === "expired" ? "warning" : "outline";
  return { subStatusLabel, subStatusTone };
}
function resolveCurrentMachineSize(activeSpace, sub) {
  const spaceSize = activeSpace?.sandboxMachineSize;
  if (spaceSize === "m_2c4g" || spaceSize === "s_2c2g" || spaceSize === "s_1c2g") return spaceSize;
  return sub?.defaultMachineSize || "s_1c2g";
}
function resolveComputeProgressPct(sub) {
  if (!sub || sub.includedComputeMinutes <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round(sub.remainingComputeMinutes / sub.includedComputeMinutes * 100)));
}
function resolveSubscriptionDisplay(sub, activeSpace, activeSpaceId, currentUserId, t) {
  const activeSpaceName = String(activeSpace?.name || activeSpaceId || t("account.subMachineDefaultSpace"));
  const spaceOwnerId = typeof activeSpace?.ownerUserId === "string" ? activeSpace.ownerUserId.trim() : "";
  const isOwnedActiveSpace = Boolean(activeSpaceId && spaceOwnerId && currentUserId && spaceOwnerId === currentUserId);
  const isNonOwnerSpace = Boolean(activeSpace && !isOwnedActiveSpace);
  const redeemSpaceId = isOwnedActiveSpace ? activeSpaceId : void 0;
  const currentMachineSize = resolveCurrentMachineSize(activeSpace, sub);
  const machineDisabledReason = sub ? resolveMachineDisabledReason(sub, activeSpace, activeSpaceId, t) : "";
  const expiryDate = sub ? formatExpiryDate(sub.currentPeriodEndMs) : "";
  const computeProgressPct = resolveComputeProgressPct(sub);
  const { subStatusLabel, subStatusTone } = resolveSubStatus(sub, t);
  return {
    activeSpaceName,
    isNonOwnerSpace,
    redeemSpaceId,
    currentMachineSize,
    machineDisabledReason,
    expiryDate,
    computeProgressPct,
    subStatusLabel,
    subStatusTone
  };
}
function SubscriptionRedeemRow({
  redeemCode,
  onRedeemCodeChange,
  redeeming,
  busy,
  onRedeem,
  redeemFeedback,
  onClearRedeemFeedback,
  isNonOwnerSpace,
  t
}) {
  return h8(
    "div",
    { className: "dshc-col", "data-cloud-subscription": "redeem" },
    h8("span", { className: "dshc-fieldLabel" }, t("account.subRedeemLabel")),
    h8(
      "div",
      { className: "dshc-row" },
      h8(import_dsh_client_ui_primitives5.Input, {
        className: "dshc-grow",
        value: redeemCode,
        "data-cloud-input": "redeem-code",
        "aria-label": t("account.subRedeemLabel"),
        placeholder: t("account.subRedeemPlaceholder"),
        onChange: (e) => onRedeemCodeChange(e?.target ? e.target.value : String(e || ""))
      }),
      h8(
        import_dsh_client_ui_primitives5.Button,
        {
          type: "button",
          variant: "primary",
          size: "sm",
          className: "dshc-btnPrimary",
          "data-cloud-action": "redeem-code",
          loading: redeeming,
          feedback: redeeming ? t("account.subRedeeming") : void 0,
          disabled: Boolean(busy || redeeming || !redeemCode.trim()),
          onClick: onRedeem
        },
        t("account.subRedeemButton")
      )
    ),
    redeemFeedback ? h8(SafeToast, {
      key: `redeem:${redeemFeedback.seq}:${redeemFeedback.text}`,
      text: redeemFeedback.text,
      tone: redeemFeedback.tone === "error" ? "error" : "success",
      holdMs: redeemFeedback.tone === "error" ? 5e3 : 3500,
      onDone: () => onClearRedeemFeedback(redeemFeedback.seq)
    }) : null,
    isNonOwnerSpace ? h8("div", { className: "dshc-caption", "data-cloud-subscription": "redeem-personal-hint" }, t("account.subRedeemPersonalHint")) : null
  );
}
function SubscriptionMachineSizeRow({
  sub,
  paidBilling = true,
  activeSpaceName,
  currentMachineSize,
  machineDisabledReason,
  busy,
  updatingMachine,
  onMachineSizeChange,
  machineFeedback,
  onClearMachineFeedback,
  t
}) {
  const allowed = Array.isArray(sub.allowedMachineSizes) ? sub.allowedMachineSizes : [];
  const visibleOptions = !paidBilling && allowed.length > 0 ? SANDBOX_MACHINE_OPTIONS.filter((opt) => allowed.includes(opt.id)) : SANDBOX_MACHINE_OPTIONS;
  return h8(
    "div",
    { className: "dshc-col", "data-cloud-subscription": "machine-size" },
    h8("span", { className: "dshc-fieldLabel" }, t("account.subMachineTitle", { space: activeSpaceName })),
    h8(
      "div",
      { className: "dshc-row", role: "group", "aria-label": t("account.subMachineTitle", { space: activeSpaceName }) },
      visibleOptions.map((opt) => {
        const disallowedByPlan = sub.enforcementEnabled && allowed.length > 0 && !allowed.includes(opt.id);
        const active = currentMachineSize === opt.id;
        return h8(
          import_dsh_client_ui_primitives5.Button,
          {
            key: opt.id,
            type: "button",
            variant: active ? "primary" : "outline",
            size: "sm",
            "data-cloud-machine-size": opt.id,
            "aria-pressed": active,
            disabled: Boolean(busy || updatingMachine || machineDisabledReason || disallowedByPlan),
            onClick: () => onMachineSizeChange(opt.id)
          },
          t(opt.labelKey)
        );
      })
    ),
    machineDisabledReason ? h8("div", { className: "dshc-caption", "data-cloud-machine-hint": "disabled" }, machineDisabledReason) : null,
    machineFeedback ? h8(SafeToast, {
      key: `machine:${machineFeedback.seq}:${machineFeedback.text}`,
      text: machineFeedback.text,
      tone: machineFeedback.tone === "error" ? "error" : "success",
      holdMs: machineFeedback.tone === "error" ? 5e3 : 3500,
      onDone: () => onClearMachineFeedback(machineFeedback.seq)
    }) : null
  );
}
function ComputeStats({ sub, paidBilling, display, t }) {
  if (!sub.enforcementEnabled && sub.includedComputeMinutes === 0 && sub.maxConcurrentSandboxes === 0) {
    return h8("div", { className: "dshc-caption" }, t("account.subNoLimit"));
  }
  const single2c2gOnly = !paidBilling && (sub.defaultMachineSize === "s_2c2g" || Array.isArray(sub.allowedMachineSizes) && sub.allowedMachineSizes.length === 1 && sub.allowedMachineSizes[0] === "s_2c2g");
  return h8(
    "div",
    { className: "dshc-statGrid" },
    h8(
      "div",
      { className: "dshc-statBox", "data-cloud-subscription": "compute" },
      h8("span", { className: "dshc-caption" }, t("account.subComputeMinutes")),
      h8("strong", { className: "dshc-mono" }, t("account.subComputeValue", {
        remaining: sub.remainingComputeMinutes,
        included: sub.includedComputeMinutes
      })),
      h8("div", { className: "dshc-progressTrack" }, h8("div", {
        className: "dshc-progressFill",
        style: { width: `${display.computeProgressPct}%` }
      })),
      h8("span", { className: "dshc-caption" }, single2c2gOnly ? t("account.subHoursSingle", {
        spec: "2C/2G",
        h: formatComputeHours(sub.remainingComputeMinutes, 1)
      }) : t("account.subHoursEquivalent", {
        h1: formatComputeHours(sub.remainingComputeMinutes, 1),
        h2: formatComputeHours(sub.remainingComputeMinutes, 2)
      }))
    ),
    h8(
      "div",
      { className: "dshc-statBox", "data-cloud-subscription": "concurrency" },
      h8("span", { className: "dshc-caption" }, t("account.subConcurrency")),
      h8("strong", { className: "dshc-mono" }, `${sub.activeSandboxes} / ${sub.maxConcurrentSandboxes}`)
    )
  );
}
function SubscriptionSummaryBox({
  sub,
  paidBilling = true,
  display,
  busy,
  redeemCode,
  onRedeemCodeChange,
  redeeming,
  onRedeem,
  redeemFeedback,
  onClearRedeemFeedback,
  updatingMachine,
  onMachineSizeChange,
  machineFeedback,
  onClearMachineFeedback,
  t
}) {
  const showNoSandboxNotice = sub.enforcementEnabled && !sub.allowCloudSandbox;
  const showBetaFreeNotice = !paidBilling && sub.allowCloudSandbox;
  return h8(
    "div",
    { className: "dshc-subBox", "data-cloud-subscription": "panel" },
    h8(
      "div",
      { className: "dshc-rowBetween" },
      h8(
        "div",
        { className: "dshc-row" },
        h8("span", { className: "dshc-fieldLabel" }, t("account.subPlanLabel")),
        h8("span", { "data-cloud-subscription": "plan-name" }, h8(import_dsh_client_ui_primitives5.Tag, { tone: "outline" }, sub.planName)),
        h8("span", { "data-cloud-subscription": "status" }, h8(import_dsh_client_ui_primitives5.Tag, { tone: display.subStatusTone }, display.subStatusLabel))
      ),
      display.expiryDate ? h8("span", { className: "dshc-caption", "data-cloud-subscription": "expiry" }, t(paidBilling ? "account.subExpiresAt" : "account.subResetsAt", { date: display.expiryDate })) : null
    ),
    showNoSandboxNotice ? h8("div", { className: "dshc-infoBanner", "data-cloud-subscription": "free-notice" }, t("account.subFreeNotice")) : null,
    showBetaFreeNotice ? h8("div", { className: "dshc-infoBanner", "data-cloud-subscription": "beta-free-notice" }, t("account.subBetaFreeNotice")) : null,
    h8(ComputeStats, { sub, paidBilling, display, t }),
    paidBilling ? h8(SubscriptionRedeemRow, {
      redeemCode,
      onRedeemCodeChange,
      redeeming,
      busy,
      onRedeem,
      redeemFeedback,
      onClearRedeemFeedback,
      isNonOwnerSpace: display.isNonOwnerSpace,
      t
    }) : null,
    h8(SubscriptionMachineSizeRow, {
      sub,
      paidBilling,
      activeSpaceName: display.activeSpaceName,
      currentMachineSize: display.currentMachineSize,
      machineDisabledReason: display.machineDisabledReason,
      busy,
      updatingMachine,
      onMachineSizeChange,
      machineFeedback,
      onClearMachineFeedback,
      t
    })
  );
}
function resolveActiveSpaceContext(state) {
  const spacesList = Array.isArray(state.spaces) ? state.spaces : [];
  const activeSpace = state.activeSpaceId ? spacesList.find((sp) => (sp?.spaceId || sp?.id) === state.activeSpaceId) || null : spacesList[0] || null;
  const activeSpaceId = String(state.activeSpaceId || activeSpace?.spaceId || activeSpace?.id || "");
  const currentUserId = String(state.user?.id || state.user?.userId || "").trim();
  const contextKey = `${Boolean(state.signedIn)}|${state.serverOrigin || ""}|${currentUserId}|${activeSpaceId}`;
  return { activeSpace, activeSpaceId, currentUserId, contextKey };
}
function formatBillingQuotaText(summary, currency, t) {
  if (!summary) return "-";
  const quotaLimitText = summary.quotaLimitCents === null ? t("account.billingQuotaUnlimited") : formatBillingMoney(summary.quotaLimitCents, currency);
  return `${formatBillingMoney(summary.usedThisPeriodCents, currency)} / ${quotaLimitText}`;
}
function resolveBillingPanelContext(state, localBillingState, redeemFeedbackState, machineFeedbackState, t) {
  const { activeSpace, activeSpaceId, currentUserId, contextKey } = resolveActiveSpaceContext(state);
  const localBilling = localBillingState?.key === contextKey ? localBillingState.summary : null;
  const redeemFeedback = redeemFeedbackState?.key === contextKey ? redeemFeedbackState : null;
  const machineFeedback = machineFeedbackState?.key === contextKey ? machineFeedbackState : null;
  const rawSummary = state.billingStatus ? state.billingSummary : state.billingSummary || localBilling;
  const summary = rawSummary?.loaded ? rawSummary : normalizeBillingSummary(rawSummary);
  const currency = summary?.currency || "USD";
  const quotaText = formatBillingQuotaText(summary, currency, t);
  const sub = summary?.subscription || null;
  const display = resolveSubscriptionDisplay(sub, activeSpace, activeSpaceId, currentUserId, t);
  const walletStatus = formatWalletStatusMeta(summary?.status, t);
  return {
    activeSpaceId,
    contextKey,
    redeemFeedback,
    machineFeedback,
    summary,
    currency,
    quotaText,
    sub,
    display,
    walletStatus
  };
}
function formatRedeemSuccessText(res, t) {
  const planLabel = res?.result?.subscription?.planName || res?.subscription?.planName || "";
  return planLabel ? t("account.subRedeemSuccessPlan", { plan: planLabel }) : t("account.subRedeemSuccess");
}
function BillingSummaryPanel({ state, cloudStore, t }) {
  const [localBillingState, setLocalBillingState] = React8.useState(
    /** @type {{ key: string, summary: Record<string, any> } | null} */
    null
  );
  const [loading, setLoading] = React8.useState(false);
  const [redeemCode, setRedeemCode] = React8.useState("");
  const [redeeming, setRedeeming] = React8.useState(false);
  const [redeemFeedbackState, setRedeemFeedbackState] = React8.useState(
    /** @type {{ key: string, seq: number, tone: 'ok' | 'error', text: string } | null} */
    null
  );
  const [updatingMachine, setUpdatingMachine] = React8.useState(false);
  const [machineFeedbackState, setMachineFeedbackState] = React8.useState(
    /** @type {{ key: string, seq: number, tone: 'ok' | 'error', text: string } | null} */
    null
  );
  const ctx = resolveBillingPanelContext(state, localBillingState, redeemFeedbackState, machineFeedbackState, t);
  const { activeSpaceId, contextKey, redeemFeedback, machineFeedback, summary, currency, quotaText, sub, display, walletStatus } = ctx;
  const contextKeyRef = React8.useRef(contextKey);
  const billingReqRef = React8.useRef(0);
  const redeemReqRef = React8.useRef(0);
  const machineReqRef = React8.useRef(0);
  const feedbackSeqRef = React8.useRef(0);
  contextKeyRef.current = contextKey;
  const isCurrentRequest = (reqRef, reqId, capturedKey) => reqId === reqRef.current && contextKeyRef.current === capturedKey;
  const loadBilling = async () => {
    const reqId = ++billingReqRef.current;
    const capturedKey = contextKeyRef.current;
    const queryOpts = activeSpaceId ? { spaceId: activeSpaceId } : void 0;
    setLoading(true);
    try {
      const normalized = await fetchBillingSummary(cloudStore, queryOpts);
      if (!isCurrentRequest(billingReqRef, reqId, capturedKey)) return;
      if (normalized) setLocalBillingState({ key: capturedKey, summary: normalized });
    } catch {
      if (isCurrentRequest(billingReqRef, reqId, capturedKey)) setLocalBillingState(null);
    } finally {
      if (isCurrentRequest(billingReqRef, reqId, capturedKey)) setLoading(false);
    }
  };
  React8.useEffect(() => {
    billingReqRef.current += 1;
    redeemReqRef.current += 1;
    machineReqRef.current += 1;
    setLocalBillingState(null);
    setRedeemCode("");
    setRedeemFeedbackState(null);
    setMachineFeedbackState(null);
    setLoading(false);
    setRedeeming(false);
    setUpdatingMachine(false);
  }, [contextKey]);
  React8.useEffect(() => {
    if (!state.signedIn || state.billingSummary?.loaded) return;
    void loadBilling();
  }, [state.signedIn, contextKey]);
  const pushFeedback = (setter, capturedKey, tone, text) => {
    setter({ key: capturedKey, seq: ++feedbackSeqRef.current, tone, text });
  };
  const handleRedeem = async () => {
    const trimmed = redeemCode.trim().toUpperCase();
    if (!trimmed || redeeming || state.busy) return;
    const reqId = ++redeemReqRef.current;
    const capturedKey = contextKeyRef.current;
    setRedeeming(true);
    setRedeemFeedbackState(null);
    try {
      const payload = { code: trimmed, ...display.redeemSpaceId ? { spaceId: display.redeemSpaceId } : {} };
      const res = await invokeRedeemCode(cloudStore, payload);
      if (!isCurrentRequest(redeemReqRef, reqId, capturedKey) || res?.stale) return;
      if (res && res.ok === false) {
        pushFeedback(setRedeemFeedbackState, capturedKey, "error", res.error || t("account.subRedeemError"));
        return;
      }
      setRedeemCode("");
      pushFeedback(setRedeemFeedbackState, capturedKey, "ok", formatRedeemSuccessText(res, t));
    } catch (err) {
      if (isCurrentRequest(redeemReqRef, reqId, capturedKey)) {
        pushFeedback(setRedeemFeedbackState, capturedKey, "error", err instanceof Error ? err.message : t("account.subRedeemError"));
      }
    } finally {
      if (isCurrentRequest(redeemReqRef, reqId, capturedKey)) setRedeeming(false);
    }
  };
  const handleMachineSizeChange = async (machineSize) => {
    if (!activeSpaceId || display.machineDisabledReason || updatingMachine || state.busy) return;
    if (machineSize === display.currentMachineSize) return;
    const reqId = ++machineReqRef.current;
    const capturedKey = contextKeyRef.current;
    setUpdatingMachine(true);
    setMachineFeedbackState(null);
    try {
      const res = await invokeMachineSizeUpdate(cloudStore, { spaceId: activeSpaceId, machineSize });
      if (!isCurrentRequest(machineReqRef, reqId, capturedKey) || res?.stale) return;
      if (res && res.ok === false) {
        pushFeedback(setMachineFeedbackState, capturedKey, "error", res.error || t("account.subMachineError"));
        return;
      }
      const sizeLabel = machineSize === "m_2c4g" ? t("account.subMachineM2c4g") : machineSize === "s_2c2g" ? t("account.subMachineS2c2g") : t("account.subMachineS1c2g");
      pushFeedback(setMachineFeedbackState, capturedKey, "ok", t("account.subMachineSaved", { size: sizeLabel }));
    } catch (err) {
      if (isCurrentRequest(machineReqRef, reqId, capturedKey)) {
        pushFeedback(setMachineFeedbackState, capturedKey, "error", err instanceof Error ? err.message : t("account.subMachineError"));
      }
    } finally {
      if (isCurrentRequest(machineReqRef, reqId, capturedKey)) setUpdatingMachine(false);
    }
  };
  const paidBilling = state.serverInfo?.capabilities?.paidBilling !== false && sub?.paidBillingEnabled !== false;
  return h8(
    "div",
    { className: "dshc-col", "data-cloud-section": "billing" },
    h8(
      "div",
      { className: "dshc-rowBetween" },
      h8(
        "div",
        { className: "dshc-row" },
        h8("span", { className: "dshc-fieldLabel" }, t("account.billingTitle")),
        sub ? h8("span", { "data-cloud-subscription": "plan-tag" }, h8(import_dsh_client_ui_primitives5.Tag, { tone: "outline" }, sub.planName)) : null,
        paidBilling && walletStatus ? h8("span", { "data-cloud-billing": "wallet-status" }, h8(import_dsh_client_ui_primitives5.Tag, { tone: walletStatus.tone }, walletStatus.label)) : null
      ),
      h8(
        import_dsh_client_ui_primitives5.Button,
        {
          type: "button",
          variant: "ghost",
          size: "sm",
          "data-cloud-action": "refresh-billing",
          loading,
          disabled: state.busy || loading,
          onClick: () => void loadBilling()
        },
        t("account.billingRefresh")
      )
    ),
    !summary ? h8(
      "div",
      { className: "dshc-caption", "data-cloud-billing": "unavailable", role: "status" },
      t(loading ? "account.billingLoading" : state.billingStatus === "disabled" ? "account.billingUnavailable" : "account.billingUnknown")
    ) : h8(
      "div",
      { className: "dshc-col" },
      paidBilling ? h8("div", { className: "dshc-caption", "data-cloud-billing": "owner" }, t("account.billingOwner", {
        space: display.activeSpaceName,
        owner: summary.ownerUserId === state.user?.id ? t("account.billingSelf") : summary.ownerUserId || t("account.billingUnknownOwner"),
        currency
      })) : null,
      sub ? h8(SubscriptionSummaryBox, {
        sub,
        paidBilling,
        display,
        busy: state.busy,
        redeemCode,
        onRedeemCodeChange: setRedeemCode,
        redeeming,
        onRedeem: () => handleRedeem(),
        redeemFeedback,
        onClearRedeemFeedback: (seq) => setRedeemFeedbackState((cur) => cur && cur.seq === seq ? null : cur),
        updatingMachine,
        onMachineSizeChange: (size) => handleMachineSizeChange(size),
        machineFeedback,
        onClearMachineFeedback: (seq) => setMachineFeedbackState((cur) => cur && cur.seq === seq ? null : cur),
        t
      }) : null,
      paidBilling ? h8(
        "div",
        { className: "dshc-statGrid" },
        h8(
          "div",
          { className: "dshc-statBox", "data-cloud-billing": "balance" },
          h8("span", { className: "dshc-caption" }, t("account.billingBalance")),
          h8("strong", { className: "dshc-mono" }, formatBillingMoney(summary.balanceCents, currency))
        ),
        h8(
          "div",
          { className: "dshc-statBox", "data-cloud-billing": "usage" },
          h8("span", { className: "dshc-caption" }, t("account.billingUsage")),
          h8("strong", { className: "dshc-mono" }, quotaText)
        )
      ) : null,
      paidBilling ? h8("div", { className: "dshc-caption" }, t("account.billingLedgerTitle")) : null,
      paidBilling ? h8(BillingLedgerList, { ledger: summary.ledger, currency, t }) : null
    )
  );
}

// vendor/dsh-cloud/client-src/InfoTip.js
var React9 = __toESM(require("react"), 1);
var Primitives7 = __toESM(require("@deepseek-ai/dsh-client-ui-primitives"), 1);
var h9 = React9.createElement;
var HOVER_CLOSE_GRACE_MS = 160;
var CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
var isComponentType6 = (comp) => typeof comp === "function" || typeof comp === "object" && comp !== null && "$$typeof" in comp;
var fallbackTipSeq = 0;
var fallbackTipMeta = typeof WeakMap === "function" ? /* @__PURE__ */ new WeakMap() : /* @__PURE__ */ new Map();
function metaForElement(element) {
  if (!element) return { hoverAnchor: false, hoverPopover: false, focus: false, pinned: false, openTimer: null, closeTimer: null, popover: null, cleanup: null };
  let meta = fallbackTipMeta.get(element);
  if (!meta) {
    meta = { hoverAnchor: false, hoverPopover: false, focus: false, pinned: false, openTimer: null, closeTimer: null, popover: null, cleanup: null };
    fallbackTipMeta.set(element, meta);
  }
  return meta;
}
function infoTipAriaLabel(subject) {
  const text = typeof subject === "string" ? subject.trim() : "";
  if (!text) return "\u8BF4\u660E";
  return CJK_RE.test(text) ? `\u5173\u4E8E\u300C${text}\u300D\u7684\u8BF4\u660E` : `About ${text}`;
}
function normalizeInfoContent(content) {
  return typeof content === "string" ? content.replace(/⏎/g, "\n") : content;
}
function parseInfoBlocks(text) {
  const blocks = [];
  let currentList = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      currentList = null;
      continue;
    }
    const bullet = /^(?:[•·●▪]|-)\s+(.+)$/.exec(line);
    if (bullet) {
      if (currentList === null) {
        currentList = [];
        blocks.push({ kind: "list", items: currentList });
      }
      currentList.push(bullet[1]);
    } else {
      currentList = null;
      blocks.push({ kind: "paragraph", text: line });
    }
  }
  return blocks;
}
function renderInfoContent(content) {
  if (typeof content !== "string") return content;
  const blocks = parseInfoBlocks(content);
  if (blocks.length === 0) return null;
  return blocks.map((block, index) => {
    if (block.kind === "list") {
      return h9(
        "ul",
        { key: index, className: "dshc-infoTipList" },
        block.items.map((item, itemIndex) => h9("li", { key: itemIndex, className: "dshc-infoTipItem" }, item))
      );
    }
    return h9("p", { key: index, className: "dshc-infoTipParagraph" }, block.text);
  });
}
function InfoIcon({ size = 14 }) {
  const Icon = Primitives7.IconInfoOutline14 || Primitives7.IconInfoOutlineRegular;
  if (isComponentType6(Icon)) return h9(Icon, { size });
  return h9(
    "svg",
    { width: 13, height: 13, viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true" },
    h9("circle", { cx: 8, cy: 8, r: 6.25, stroke: "currentColor", strokeWidth: 1.25 }),
    h9("path", { d: "M8 7.2v3.6M8 5.1h.01", stroke: "currentColor", strokeWidth: 1.4, strokeLinecap: "round" })
  );
}
function FallbackInfoTipPopover({ tip, tipId, side, pinned, maxWidth, title, content, clearTimers, scheduleClose }) {
  const pos = tip;
  return h9(
    "div",
    {
      ref: (el) => {
        if (el) metaForElement(tip.anchor).popover = el;
      },
      id: tipId,
      className: "dshc-infoTipPopover",
      role: "tooltip",
      "data-side": side,
      "data-pinned": pinned ? "true" : void 0,
      style: {
        left: `${pos.left}px`,
        ...pos.top !== void 0 ? { top: `${pos.top}px` } : {},
        ...pos.bottom !== void 0 ? { bottom: `${pos.bottom}px` } : {},
        maxWidth: `min(${maxWidth}px, calc(100vw - 24px))`
      },
      onPointerEnter: () => {
        const meta = metaForElement(tip.anchor);
        meta.hoverPopover = true;
        clearTimers(meta);
      },
      onPointerLeave: () => {
        const meta = metaForElement(tip.anchor);
        meta.hoverPopover = false;
        if (!meta.pinned) scheduleClose(tip.anchor);
      },
      onClick: (event) => event?.stopPropagation?.()
    },
    title ? h9("div", { className: "dshc-infoTipTitle" }, title) : null,
    h9("div", { className: "dshc-infoTipBody" }, renderInfoContent(content))
  );
}
function FallbackInfoTip({
  content,
  title,
  subject,
  ariaLabel,
  side = "bottom",
  delayMs = 220,
  maxWidth = 320,
  iconSize = 14,
  className,
  disabled = false
}) {
  const [tip, setTip] = React9.useState(
    /** @type {false | { anchor: any, pinned: boolean, left: number, top?: number, bottom?: number }} */
    false
  );
  const open = tip !== false;
  const pinned = open && tip.pinned;
  const pos = open ? tip : null;
  function clearTimers(meta) {
    if (!meta) return;
    if (meta.openTimer !== null) {
      clearTimeout(meta.openTimer);
      meta.openTimer = null;
    }
    if (meta.closeTimer !== null) {
      clearTimeout(meta.closeTimer);
      meta.closeTimer = null;
    }
  }
  function computePosition(anchor) {
    const rect = anchor?.getBoundingClientRect?.() || { left: 0, top: 0, bottom: 0, width: 0 };
    const vw = typeof window !== "undefined" && Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : 1024;
    const vh = typeof window !== "undefined" && Number.isFinite(window.innerHeight) && window.innerHeight > 0 ? window.innerHeight : 768;
    const maxW = Math.min(maxWidth, Math.max(180, vw - 24));
    const anchorCenter = (Number(rect.left) || 0) + (Number(rect.width) || 0) / 2;
    const left = Math.max(12, Math.min(anchorCenter - maxW / 2, vw - maxW - 12));
    if (side === "top") {
      return { left, bottom: Math.max(12, vh - (Number(rect.top) || 0) + 8) };
    }
    return { left, top: Math.max(12, Math.min((Number(rect.bottom) || 0) + 8, vh - 64)) };
  }
  function detachDocumentListeners(meta) {
    if (meta?.cleanup) {
      meta.cleanup();
      meta.cleanup = null;
    }
  }
  function hideTip(anchor) {
    const targetAnchor = anchor || (tip !== false ? tip.anchor : null);
    const meta = targetAnchor ? metaForElement(targetAnchor) : null;
    clearTimers(meta);
    if (meta) {
      meta.hoverAnchor = false;
      meta.hoverPopover = false;
      meta.focus = false;
      meta.pinned = false;
      detachDocumentListeners(meta);
    }
    setTip(false);
  }
  function showTip(anchor, nextPinned, fromHover = false) {
    if (disabled || !anchor) return;
    const meta = metaForElement(anchor);
    clearTimers(meta);
    meta.hoverAnchor = Boolean(fromHover);
    meta.pinned = Boolean(nextPinned);
    if (typeof document !== "undefined") {
      detachDocumentListeners(meta);
      const onKeyDown = (event) => {
        if (event?.key !== "Escape" && event?.key !== "Tab") return;
        if (event.key === "Escape") {
          event.preventDefault?.();
          event.stopPropagation?.();
        }
        hideTip(anchor);
      };
      const onOutsidePointer = (event) => {
        const target = event?.target;
        const popover2 = meta.popover;
        if (anchor?.contains?.(target) || popover2?.contains?.(target)) return;
        hideTip(anchor);
      };
      document.addEventListener("keydown", onKeyDown, true);
      document.addEventListener("pointerdown", onOutsidePointer, true);
      document.addEventListener("mousedown", onOutsidePointer, true);
      meta.cleanup = () => {
        document.removeEventListener("keydown", onKeyDown, true);
        document.removeEventListener("pointerdown", onOutsidePointer, true);
        document.removeEventListener("mousedown", onOutsidePointer, true);
      };
    }
    setTip({ anchor, pinned: Boolean(nextPinned), ...computePosition(anchor) });
  }
  function scheduleClose(anchor) {
    const meta = metaForElement(anchor);
    if (meta.closeTimer !== null) clearTimeout(meta.closeTimer);
    meta.closeTimer = setTimeout(() => {
      meta.closeTimer = null;
      if (!meta.hoverAnchor && !meta.hoverPopover && !meta.focus && !meta.pinned) {
        hideTip(anchor);
        clearTimers(meta);
      }
    }, HOVER_CLOSE_GRACE_MS);
  }
  const resolvedLabel = ariaLabel || infoTipAriaLabel(subject ?? title);
  if (content == null || typeof content === "string" && content.trim() === "") return null;
  const tipId = `dshc-info-tip-${++fallbackTipSeq}`;
  const trigger = h9(
    "button",
    {
      type: "button",
      className: ["dshc-infoTipTrigger", "dshc-extrasTip", className].filter(Boolean).join(" "),
      "data-cloud-info-tip": "true",
      "aria-label": resolvedLabel,
      "aria-expanded": Boolean(open && !disabled),
      "aria-describedby": open && !disabled ? tipId : void 0,
      disabled: Boolean(disabled),
      onPointerEnter: (event) => {
        if (disabled || event?.pointerType === "touch") return;
        const anchor = event?.currentTarget;
        if (!anchor) return;
        const meta = metaForElement(anchor);
        meta.hoverAnchor = true;
        clearTimers(meta);
        if (open) return;
        if (delayMs <= 0) {
          showTip(anchor, false, true);
          return;
        }
        meta.openTimer = setTimeout(() => {
          meta.openTimer = null;
          showTip(anchor, false, true);
        }, delayMs);
      },
      onPointerLeave: (event) => {
        const anchor = event?.currentTarget;
        if (!anchor) return;
        const meta = metaForElement(anchor);
        meta.hoverAnchor = false;
        clearTimers(meta);
        if (!meta.pinned) scheduleClose(anchor);
      },
      onClick: (event) => {
        event?.preventDefault?.();
        event?.stopPropagation?.();
        if (disabled) return;
        const anchor = event?.currentTarget;
        if (!anchor) return;
        const meta = metaForElement(anchor);
        clearTimers(meta);
        meta.focus = false;
        if (meta.pinned) {
          hideTip(anchor);
        } else {
          showTip(anchor, true);
        }
      },
      onFocus: (event) => {
        if (disabled) return;
        const anchor = event?.currentTarget;
        if (!anchor) return;
        const meta = metaForElement(anchor);
        meta.focus = true;
        if (!open) showTip(anchor, false);
      },
      onBlur: (event) => {
        const anchor = event?.currentTarget;
        if (!anchor) return;
        const meta = metaForElement(anchor);
        meta.focus = false;
        if (!meta.pinned && !meta.hoverAnchor && !meta.hoverPopover) hideTip(anchor);
      },
      onKeyDown: (event) => {
        if (event?.key !== "Escape") return;
        event.preventDefault?.();
        event.stopPropagation?.();
        hideTip(event?.currentTarget);
      }
    },
    h9(InfoIcon, { size: iconSize })
  );
  const popover = open && !disabled && pos !== null ? h9(FallbackInfoTipPopover, { tip, tipId, side, pinned, maxWidth, title, content, clearTimers, scheduleClose }) : null;
  return h9(React9.Fragment, null, trigger, popover);
}
function CloudInfoTip(props) {
  const content = normalizeInfoContent(props.content);
  if (content == null || typeof content === "string" && content.trim() === "") return null;
  const subject = props.subject ?? props.title;
  const ariaLabel = props.ariaLabel || infoTipAriaLabel(subject);
  const PrimitiveInfoTip = Primitives7.InfoTip;
  if (isComponentType6(PrimitiveInfoTip)) {
    return h9(PrimitiveInfoTip, {
      ...props,
      content,
      subject,
      ariaLabel,
      className: props.className ? `dshc-infoTipTrigger ${props.className}` : "dshc-infoTipTrigger"
    });
  }
  return h9(FallbackInfoTip, { ...props, content, subject, ariaLabel });
}

// vendor/dsh-cloud/client-src/CloudAccountCards.js
var import_device_status8 = __toESM(require_device_status(), 1);
var h10 = React10.createElement;
var isComponentType7 = (comp) => typeof comp === "function" || typeof comp === "object" && comp !== null && "$$typeof" in comp;
function CardAvatar({ brand = false, avatarUrl = "", fallbackGlyph = "", fallbackIcon = null, onError }) {
  const [failed, setFailed] = React10.useState(false);
  React10.useEffect(() => {
    setFailed(false);
  }, [avatarUrl]);
  const className = brand ? "dshc-cardAvatar dshc-cardAvatarBrand" : "dshc-cardAvatar";
  if (avatarUrl && !failed) {
    return h10(
      "span",
      { className, "aria-hidden": "true" },
      h10("img", {
        className: "dshc-avatarImg",
        src: avatarUrl,
        alt: "",
        referrerPolicy: "no-referrer",
        onError: () => {
          setFailed(true);
          onError?.();
        }
      })
    );
  }
  if (fallbackIcon && !fallbackGlyph) {
    return h10("span", { className, "aria-hidden": "true" }, fallbackIcon);
  }
  return h10("span", { className, "aria-hidden": "true" }, fallbackGlyph || fallbackIcon);
}
function WisleBrandGlyph() {
  return h10(
    "svg",
    {
      width: 18,
      height: 18,
      viewBox: "0 0 24 24",
      fill: "currentColor",
      "aria-hidden": "true"
    },
    h10("path", {
      d: "M3.2 14.3c0-4.4 3.6-7.6 8.3-7.6 3.7 0 6.5 2 7.5 5.1.8-.3 1.8-1 2.2-2.1.2-.5.8-.6 1.2-.3.5.4.7 1.3.4 2.4-.4 1.3-1.4 2.4-2.7 2.9-.7 1.7-2.4 2.8-4.7 2.8H7.1c-2.3 0-3.9-1.2-3.9-3.2Zm4.6-2.1a1.1 1.1 0 1 0 2.2 0 1.1 1.1 0 0 0-2.2 0Z"
    }),
    h10("path", {
      d: "M5.5 19.3c2-.9 3.6-.9 5.5 0 1.5.7 2.8.7 4.4 0 .6-.3 1.3 0 1.5.6.2.6 0 1.2-.6 1.5-2.1.9-4 .9-6 0-1.4-.6-2.6-.6-4.1 0-.6.3-1.2 0-1.5-.6-.2-.6 0-1.2.8-1.5Z",
      opacity: 0.72
    })
  );
}
function formatOriginHost(origin) {
  if (!origin || typeof origin !== "string") return "";
  try {
    return new URL(origin).host;
  } catch {
    return origin.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  }
}
function buildAccountCenterUrl(serverOrigin) {
  if (!serverOrigin) return "";
  try {
    return new URL("/account", serverOrigin).toString();
  } catch {
    return "";
  }
}
function resolveWisleSubtitle(state, user, serverHost, isCustomSelfHosted, t) {
  if (state.signedIn) {
    const active = state.spaces?.find((sp) => (sp.spaceId || sp.id) === state.activeSpaceId);
    return [user.email, serverHost, active?.name, spaceDetails(active, t)].filter(Boolean).join(" \xB7 ");
  }
  if (state.signInPending) return t("account.wisleWaiting");
  if (isCustomSelfHosted) return t("account.wisleSummaryCustom", { host: serverHost });
  return "";
}
function resolveWisleStatusBadge(state, currentDevState, hasDeviceAlert, t) {
  const tunnelState = typeof state.tunnelState === "string" ? state.tunnelState : state.tunnelConnected ? "connected" : "disconnected";
  const tunnelReconnecting = Boolean(state.signedIn) && !hasDeviceAlert && !state.tunnelConnected && (tunnelState === "reconnecting" || tunnelState === "connecting");
  const tunnelOffline = Boolean(state.signedIn) && !hasDeviceAlert && !state.tunnelConnected && !tunnelReconnecting;
  const statusTagTone = hasDeviceAlert ? currentDevState === "broken" || currentDevState === "tombstone" ? "danger" : "warning" : tunnelReconnecting || tunnelOffline ? "warning" : "outline";
  let statusTagLabel = t("account.wisleBadgeOffline");
  if (state.signedIn) {
    if (hasDeviceAlert) statusTagLabel = formatDeviceState(t, currentDevState);
    else if (state.tunnelConnected) statusTagLabel = t("account.tunnelConnected");
    else statusTagLabel = tunnelReconnecting ? t("account.tunnelReconnecting") : t("account.tunnelDisconnected");
  }
  return { statusTagTone, statusTagLabel, tunnelReconnecting };
}
function resolveUserDisplayName(user, fallback) {
  return user.displayName || user.username || user.email || user.id || user.userId || fallback;
}
function resolveWisleCardMeta(state, t) {
  const user = state.user || {};
  const displayName = resolveUserDisplayName(user, t("account.wisleTitle"));
  const avatarUrl = typeof user.avatarUrl === "string" && user.avatarUrl.trim() ? user.avatarUrl.trim() : "";
  const initialGlyph = String(displayName).trim().slice(0, 1).toUpperCase() || "W";
  const taskCount = Array.isArray(state.activeTunnelTasks) ? state.activeTunnelTasks.length : Number(state.activeTunnelTasks || 0);
  const serverHost = formatOriginHost(state.serverOrigin || "");
  const isCustomSelfHosted = state.serverMode === "self-hosted" && Boolean(serverHost);
  const subtitle = resolveWisleSubtitle(state, user, serverHost, isCustomSelfHosted, t);
  const currentDevState = deviceStateNameOf(state);
  const hasDeviceAlert = state.signedIn && ALERT_DEVICE_STATES.has(currentDevState);
  const cardWarn = hasDeviceAlert || state.signedIn && Boolean(state.trustMode?.tamperDetected);
  const { statusTagTone, statusTagLabel, tunnelReconnecting } = resolveWisleStatusBadge(state, currentDevState, hasDeviceAlert, t);
  const oauthDisabled = isCustomSelfHosted && state.serverInfo?.oauth?.enabled === false;
  const accountCenterUrl = buildAccountCenterUrl(state.serverOrigin);
  return {
    displayName,
    avatarUrl,
    initialGlyph,
    taskCount,
    subtitle,
    hasDeviceAlert,
    cardWarn,
    statusTagTone,
    statusTagLabel,
    tunnelReconnecting,
    oauthDisabled,
    accountCenterUrl
  };
}
function WisleCardHeaderActions({ state, cloudStore, accountCenterUrl, oauthDisabled, onPrimarySignIn, t }) {
  if (state.signedIn) {
    return h10(
      "div",
      { className: "dshc-row" },
      accountCenterUrl ? h10(import_dsh_client_ui_primitives6.Button, { type: "button", variant: "ghost", size: "sm", "data-wisle-action": "account-center", onClick: () => cloudStore.openExternalUrl?.(accountCenterUrl) }, t("account.wisleAccountCenter")) : null,
      h10(import_dsh_client_ui_primitives6.Button, { type: "button", variant: "outline", size: "sm", "data-wisle-action": "signout", loading: state.busy, feedback: state.busy ? t("account.signingOut") : void 0, disabled: state.busy, onClick: () => void cloudStore.signOut() }, t("account.signOut"))
    );
  }
  if (state.signInPending) {
    return h10(
      "div",
      { className: "dshc-row", "data-cloud-oauth-pending": "true" },
      state.authorizeUrl ? h10(import_dsh_client_ui_primitives6.Button, { type: "button", variant: "outline", size: "sm", "data-wisle-action": "open-auth", onClick: () => cloudStore.openExternalUrl?.(state.authorizeUrl) }, t("account.wisleOpenAuth")) : null,
      h10(import_dsh_client_ui_primitives6.Button, { type: "button", variant: "ghost", size: "sm", "data-wisle-action": "cancel", "data-cloud-action": "cancel-oauth", disabled: Boolean(state.busy), onClick: () => void cloudStore.cancelSignIn?.() }, t("account.oauthCancel"))
    );
  }
  return h10(
    import_dsh_client_ui_primitives6.Button,
    { type: "button", variant: "primary", size: "md", className: "dshc-btnPrimary", "data-wisle-action": oauthDisabled ? "open-server-modal" : "signin", loading: Boolean(state.busy), feedback: state.busy ? t("account.signingIn") : void 0, disabled: !cloudStore.isAvailable() || Boolean(state.busy), onClick: onPrimarySignIn },
    oauthDisabled ? t("account.wislePasswordSignIn") : t("account.wisleSignIn")
  );
}
function WisleReconnectAction({ state, meta, cloudStore, t }) {
  if (!state.signedIn || meta.hasDeviceAlert || state.tunnelConnected || typeof cloudStore?.reconnect !== "function") return null;
  const reconnecting = Boolean(state.busy || meta.tunnelReconnecting);
  return h10(
    import_dsh_client_ui_primitives6.Button,
    { type: "button", variant: "outline", size: "sm", "data-wisle-action": "reconnect", loading: reconnecting, feedback: reconnecting ? t("account.tunnelReconnecting") : void 0, disabled: Boolean(state.busy), onClick: () => void cloudStore.reconnect() },
    meta.tunnelReconnecting ? t("account.tunnelReconnecting") : t("account.tunnelReconnect")
  );
}
function CloudSandboxPausedBanner({ visible, onOpenServerModal, t }) {
  if (!visible) return null;
  return h10(
    "div",
    { className: "dshc-infoBanner", "data-cloud-banner": "sandbox-paused", role: "status" },
    h10(
      "div",
      { className: "dshc-rowBetween" },
      h10(
        "div",
        { className: "dshc-col" },
        h10("strong", null, t("account.cloudSandboxPausedTitle")),
        h10("span", { className: "dshc-caption" }, t("account.cloudSandboxPausedDesc"))
      ),
      h10(import_dsh_client_ui_primitives6.Button, { type: "button", variant: "outline", size: "sm", "data-wisle-action": "switch-self-hosted", onClick: onOpenServerModal }, t("account.cloudSandboxPausedAction"))
    )
  );
}
function resolveCloudShareStatusMeta(state, supported, share, t) {
  const enabled = Boolean(share.enabled);
  const corrupt = Boolean(share.corrupt);
  const statusActive = share.status === "online" || share.status === "active" || Boolean(state.tunnelConnected);
  const sharingOnline = supported && enabled && !corrupt && statusActive;
  if (corrupt) return { statusLabel: t("cloudShare.statusOff"), statusTone: "warning", statusAttr: "off" };
  if (sharingOnline) return { statusLabel: t("cloudShare.statusOnline"), statusTone: "outline", statusAttr: "online" };
  if (supported && enabled) return { statusLabel: t("cloudShare.statusEnabledOffline"), statusTone: "outline", statusAttr: "enabled" };
  return { statusLabel: t("cloudShare.statusOff"), statusTone: "outline", statusAttr: "off" };
}
function CloudShareControlPanel({ state, cloudStore, t }) {
  const supported = state.serverInfo?.capabilities?.cloudSharing !== false;
  const share = state.cloudShare || {};
  const enabled = Boolean(share.enabled);
  const preventSleep = Boolean(share.preventSleep);
  const { statusLabel, statusTone, statusAttr } = resolveCloudShareStatusMeta(state, supported, share, t);
  return h10(
    "div",
    { className: "dshc-shareBox", "data-cloud-section": "cloud-share" },
    h10(
      "div",
      { className: "dshc-rowBetween" },
      h10(
        "div",
        { className: "dshc-row" },
        h10("span", { className: "dshc-fieldLabel" }, t("cloudShare.title")),
        h10(CloudInfoTip, { subject: t("cloudShare.title"), content: t("cloudShare.descDetail") }),
        h10(import_dsh_client_ui_primitives6.Tag, { tone: statusTone, "data-cloud-share-status": statusAttr }, statusLabel)
      ),
      h10(
        "span",
        { "data-cloud-action": "toggle-cloud-share" },
        h10(import_dsh_client_ui_primitives6.Switch, {
          checked: enabled,
          disabled: Boolean(state.busy || !supported),
          label: t("cloudShare.title"),
          onChange: (next) => {
            void cloudStore.cloudShareSet?.({ enabled: next, preventSleep, preventSuspendWhenSharing: preventSleep });
          }
        })
      )
    ),
    !supported ? h10("div", { className: "dshc-caption", "data-cloud-share-unsupported": "true" }, t("cloudShare.serverUnsupported")) : null,
    share.corrupt ? h10("div", { className: "dshc-error", "data-cloud-share-corrupt": "true" }, t("cloudShare.exclusionsCorrupt")) : null,
    supported && enabled ? h10(
      "div",
      { className: "dshc-rowBetween", "data-cloud-action": "toggle-prevent-sleep" },
      h10("span", { className: "dshc-caption" }, t("cloudShare.preventSleep")),
      h10(import_dsh_client_ui_primitives6.Switch, {
        checked: preventSleep,
        disabled: Boolean(state.busy),
        label: t("cloudShare.preventSleep"),
        onChange: (next) => {
          void cloudStore.cloudShareSet?.({ enabled: true, preventSleep: next, preventSuspendWhenSharing: next });
        }
      })
    ) : null
  );
}
function AccountProfileSyncPanel({ state, cloudStore, t }) {
  const ps = state.profileSync || {};
  const enabled = Boolean(ps.enabled);
  const syncing = Boolean(ps.syncing);
  const hubReady = ps.accountHubReady !== void 0 ? Boolean(ps.accountHubReady) : Boolean(state.accountHubSpaceId || state.user?.accountHubSpaceId);
  const statusLabel = syncing ? t("profileSync.statusSyncing") : enabled ? t("profileSync.statusOn") : t("profileSync.statusOff");
  const statusAttr = syncing ? "syncing" : enabled ? "on" : "off";
  const lastSyncLabel = ps.lastSyncAtMs ? t("profileSync.lastSynced", { time: new Date(ps.lastSyncAtMs).toLocaleTimeString() }) : t("profileSync.neverSynced");
  return h10(
    "div",
    { className: "dshc-shareBox", "data-cloud-section": "profile-sync" },
    h10(
      "div",
      { className: "dshc-rowBetween" },
      h10(
        "div",
        { className: "dshc-row" },
        h10("span", { className: "dshc-fieldLabel" }, t("profileSync.title")),
        h10(CloudInfoTip, { subject: t("profileSync.title"), content: t("profileSync.descDetail") }),
        h10(import_dsh_client_ui_primitives6.Tag, { tone: "outline", "data-profile-sync-status": statusAttr }, statusLabel)
      ),
      h10(
        "span",
        { "data-cloud-action": "toggle-profile-sync" },
        h10(import_dsh_client_ui_primitives6.Switch, {
          checked: enabled,
          disabled: Boolean(state.busy || syncing || !enabled && !hubReady),
          loading: syncing,
          label: t("profileSync.title"),
          onChange: (next) => {
            void cloudStore.cloudProfileSyncSet?.({ enabled: next });
          }
        })
      )
    ),
    !hubReady && !enabled ? h10("div", { className: "dshc-caption", "data-profile-sync-hub-unavailable": "true" }, t("profileSync.hubUnavailable")) : null,
    ps.lastError ? h10("div", { className: "dshc-error", "data-profile-sync-error": "true" }, ps.lastError) : null,
    enabled ? h10(
      "div",
      { className: "dshc-rowBetween" },
      h10("span", { className: "dshc-caption" }, lastSyncLabel),
      h10(import_dsh_client_ui_primitives6.Button, {
        type: "button",
        variant: "outline",
        size: "sm",
        "data-cloud-action": "sync-profile-now",
        loading: syncing,
        disabled: Boolean(state.busy || syncing),
        onClick: () => {
          void cloudStore.cloudProfileSyncNow?.();
        }
      }, t("profileSync.syncNow"))
    ) : null
  );
}
function isCurrentAccountDevice2(dev, deviceId, machineId, currentDeviceId, currentMachineId) {
  if (dev?.isCurrent || dev?.current) return true;
  if (currentDeviceId && deviceId === currentDeviceId) return true;
  return Boolean(currentMachineId && machineId && machineId === currentMachineId);
}
function isDeviceActivelySharing(dev, online, isCurrent, localSharing) {
  if (!online) return false;
  if (dev?.cloudSharing === true || dev?.cloudShareEnabled === true || dev?.sharing === true) return true;
  return Boolean(isCurrent && localSharing);
}
function resolveAccountDeviceRowData(dev, idx, devices, state, currentDeviceId, currentMachineId, localSharing, t) {
  const rec = dev && typeof dev === "object" ? dev : {};
  const deviceId = String(rec.deviceId || rec.id || idx);
  const machineId = String(rec.machineId || "").trim();
  const rawName = String(rec.alias || rec.name || rec.hostname || deviceId);
  const displayName = formatDisambiguatedDeviceName(rawName, machineId || deviceId, devices, [machineId, deviceId]);
  const isCurrent = isCurrentAccountDevice2(rec, deviceId, machineId, currentDeviceId, currentMachineId);
  const online = isCurrent ? Boolean(state.tunnelConnected || (0, import_device_status8.isDeviceOnline)(rec)) : (0, import_device_status8.isDeviceOnline)(rec);
  const isSharing = isDeviceActivelySharing(rec, online, isCurrent, localSharing);
  const platformLabel = formatDevicePlatformLabel(rec.platform || rec.os);
  const metaText = [platformLabel, online ? t("cloudShare.deviceOnline") : t("cloudShare.deviceOffline")].filter(Boolean).join(" \xB7 ");
  return { deviceId, displayName, isCurrent, online, isSharing, metaText };
}
function AccountDeviceSummaryRow({ dev, idx, devices, state, currentDeviceId, currentMachineId, localSharing, t }) {
  const row = resolveAccountDeviceRowData(dev, idx, devices, state, currentDeviceId, currentMachineId, localSharing, t);
  return h10(
    "div",
    {
      className: "dshc-listItem dshc-accountDeviceRow",
      "data-account-device-id": row.deviceId,
      "data-account-device-online": row.online ? "true" : "false"
    },
    h10(
      "div",
      { className: "dshc-row dshc-grow" },
      h10("span", { className: row.online ? "dshc-machineDot dshc-machineDotOnline" : "dshc-machineDot", "aria-hidden": "true" }),
      h10(
        "div",
        { className: "dshc-col dshc-grow" },
        h10("span", { className: "dshc-accountDeviceName" }, row.displayName),
        h10("span", { className: "dshc-caption" }, row.metaText)
      )
    ),
    h10(
      "div",
      { className: "dshc-row" },
      row.isCurrent ? h10(import_dsh_client_ui_primitives6.Tag, { tone: "outline" }, t("cloudShare.deviceCurrent")) : null,
      row.isSharing ? h10(import_dsh_client_ui_primitives6.Tag, { tone: "outline", "data-device-sharing": "true" }, t("cloudShare.statusSharingBadge")) : null
    )
  );
}
function AccountDevicesSummaryPanel({ state, t }) {
  const devices = Array.isArray(state.devices) ? state.devices : [];
  const currentDeviceId = String(state.deviceState?.deviceId || "").trim();
  const currentMachineId = String(state.machineId || state.cloudShare?.machineId || "").trim();
  const localSharing = Boolean(state.cloudShare?.enabled && !state.cloudShare?.corrupt && state.tunnelConnected);
  return h10(
    "div",
    { className: "dshc-col", "data-cloud-section": "account-devices" },
    h10("div", { className: "dshc-fieldLabel" }, t("cloudShare.devicesTitle")),
    devices.length === 0 ? h10("div", { className: "dshc-caption" }, t("cloudShare.devicesEmpty")) : h10(
      "div",
      { className: "dshc-list" },
      devices.map((dev, idx) => h10(AccountDeviceSummaryRow, {
        key: String(dev?.deviceId || dev?.id || idx),
        dev,
        idx,
        devices,
        state,
        currentDeviceId,
        currentMachineId,
        localSharing,
        t
      }))
    )
  );
}
function WisleAdvancedBody({ state, cloudStore, billingDisabled, t }) {
  return h10(
    "div",
    { className: "dshc-advancedBody" },
    h10(CloudLinkedServersPanel, { state, cloudStore, t }),
    h10("div", { className: "dshc-divider" }),
    h10(SpacesPanel, { state, cloudStore, t }),
    h10(DevicesPanel, { state, cloudStore, t }),
    !billingDisabled ? h10("div", { className: "dshc-divider" }) : null,
    !billingDisabled ? h10(BillingSummaryPanel, { state, cloudStore, t }) : null,
    h10("div", { className: "dshc-divider" }),
    h10(TrustAndGrantsPanel, { key: JSON.stringify([state.serverOrigin, state.user?.id, state.activeSpaceId]), state, cloudStore, t })
  );
}
function WisleAccountCard({ state, cloudStore, onOpenServerModal, t }) {
  const [advancedOpen, setAdvancedOpen] = React10.useState(false);
  const meta = resolveWisleCardMeta(state, t);
  const billingDisabled = state.serverInfo?.capabilities?.billing === false || state.billingStatus === "disabled";
  const cloudSandboxPaused = state.serverInfo?.capabilities?.cloudSandbox === false;
  const handlePrimarySignIn = () => {
    if (!cloudStore.isAvailable()) return;
    if (state.serverMode === "self-hosted" && (!state.serverOrigin || meta.oauthDisabled)) {
      onOpenServerModal();
      return;
    }
    void cloudStore.signInOAuth();
  };
  return h10(
    "div",
    { className: meta.cardWarn ? "dshc-card dshc-cardWarn" : "dshc-card", "data-cloud-section": "wisle" },
    h10(
      "div",
      { className: "dshc-cardHead" },
      h10(
        "div",
        { className: "dshc-cardIdentity" },
        state.signedIn ? h10(CardAvatar, { brand: true, avatarUrl: meta.avatarUrl, fallbackGlyph: meta.initialGlyph }) : h10(CardAvatar, { brand: false, fallbackIcon: h10(WisleBrandGlyph) }),
        h10(
          "div",
          { className: "dshc-cardIdentityCopy" },
          h10(
            "div",
            { className: "dshc-cardTitle" },
            h10("span", null, state.signedIn ? meta.displayName : t("account.wisleTitle")),
            !state.signedIn ? h10(CloudInfoTip, {
              subject: t("account.wisleSummarySignedOut"),
              content: t("account.wisleSummarySignedOutDetail")
            }) : null,
            h10(import_dsh_client_ui_primitives6.Tag, { tone: meta.statusTagTone }, meta.statusTagLabel),
            h10(WisleReconnectAction, { state, meta, cloudStore, t }),
            !billingDisabled && state.signedIn && state.billingSummary?.subscription?.planName ? h10("span", { "data-cloud-subscription": "header-plan" }, h10(import_dsh_client_ui_primitives6.Tag, { tone: "outline" }, state.billingSummary.subscription.planName)) : null
          ),
          meta.subtitle ? h10("div", { className: "dshc-cardSub" }, meta.subtitle) : null
        )
      ),
      h10(WisleCardHeaderActions, {
        state,
        cloudStore,
        accountCenterUrl: meta.accountCenterUrl,
        oauthDisabled: meta.oauthDisabled,
        onPrimarySignIn: handlePrimarySignIn,
        t
      })
    ),
    !cloudStore.isAvailable() ? h10("div", { className: "dshc-caption" }, t("account.desktopRequired")) : state.signedIn ? h10(
      "div",
      { className: "dshc-col", "data-cloud-section": "identity" },
      meta.taskCount > 0 ? h10("div", { className: "dshc-caption" }, t("account.activeTasks", { count: meta.taskCount })) : null,
      h10(DeviceStatusBanner, { state, cloudStore, t }),
      h10(CloudSandboxPausedBanner, { visible: cloudSandboxPaused, onOpenServerModal, t }),
      h10("div", { className: "dshc-divider" }),
      h10(CloudShareControlPanel, { state, cloudStore, t }),
      h10(AccountProfileSyncPanel, { state, cloudStore, t }),
      h10(AccountDevicesSummaryPanel, { state, t }),
      h10("div", { className: "dshc-divider" }),
      h10(
        SafeDisclosureRow,
        {
          icon: h10(import_dsh_client_ui_primitives6.IconSettingsOutlineRegular, { size: 16 }),
          title: t("account.advancedTitle"),
          open: advancedOpen,
          onToggle: () => setAdvancedOpen((prev) => !prev)
        },
        h10(WisleAdvancedBody, { state, cloudStore, billingDisabled, t })
      )
    ) : null
  );
}
function formatWalletList(wallets) {
  if (!Array.isArray(wallets) || wallets.length === 0) return "-";
  return wallets.map((w) => {
    const symbol = w?.currency === "CNY" ? "\xA5" : "$";
    const val = Number.parseFloat(String(w?.balance ?? "0"));
    return Number.isFinite(val) ? `${symbol}${val.toFixed(2)}` : `${symbol}0.00`;
  }).join(" / ");
}
function DeepSeekCardHeaderActions({ state, deepseekStore, t }) {
  if (state.signedIn) {
    return h10(
      import_dsh_client_ui_primitives6.Button,
      {
        type: "button",
        variant: "outline",
        size: "sm",
        "data-deepseek-action": "signout",
        loading: Boolean(state.busy),
        feedback: state.busy ? t("account.signingOut") : void 0,
        disabled: Boolean(state.busy),
        onClick: () => void deepseekStore?.signOut?.()
      },
      t("deepseek.signOut")
    );
  }
  if (state.signingIn) {
    return h10(
      "div",
      { className: "dshc-row" },
      state.authorizeUrl ? h10(
        import_dsh_client_ui_primitives6.Button,
        {
          type: "button",
          variant: "outline",
          size: "sm",
          "data-deepseek-action": "open-auth",
          onClick: () => deepseekStore?.openAuthorizeUrl?.()
        },
        t("deepseek.openAuth")
      ) : null,
      h10(
        import_dsh_client_ui_primitives6.Button,
        {
          type: "button",
          variant: "ghost",
          size: "sm",
          "data-deepseek-action": "cancel",
          disabled: Boolean(state.busy),
          onClick: () => void deepseekStore?.cancelSignIn?.()
        },
        t("deepseek.cancel")
      )
    );
  }
  return h10(
    import_dsh_client_ui_primitives6.Button,
    {
      type: "button",
      variant: "primary",
      size: "md",
      className: "dshc-btnPrimary",
      "data-deepseek-action": "signin",
      loading: Boolean(state.busy),
      feedback: state.busy ? t("account.signingIn") : void 0,
      disabled: !state.available || Boolean(state.busy),
      onClick: () => void deepseekStore?.signIn?.()
    },
    t("deepseek.signIn")
  );
}
function DeepSeekCardSignedInBody({ state, primaryWallets, bonusWallets, onOpenExternal, t }) {
  return h10(
    "div",
    { className: "dshc-col" },
    h10("div", { className: "dshc-divider" }),
    h10(
      "div",
      { className: "dshc-statGrid" },
      h10(
        "div",
        { className: "dshc-statBox", "data-deepseek-balance": "primary" },
        h10("span", { className: "dshc-caption" }, t("deepseek.balance")),
        h10("span", { className: "dshc-amount" }, state.balance ? formatWalletList(primaryWallets) : t("deepseek.loading"))
      ),
      bonusWallets.length > 0 ? h10(
        "div",
        { className: "dshc-statBox", "data-deepseek-balance": "bonus" },
        h10("span", { className: "dshc-caption" }, t("deepseek.bonusBalance")),
        h10("span", { className: "dshc-amount" }, formatWalletList(bonusWallets))
      ) : null
    ),
    state.links?.usageUrl || state.links?.topUpUrl ? h10(
      "div",
      { className: "dshc-row" },
      state.links.usageUrl ? h10("a", {
        className: "dshc-link",
        href: state.links.usageUrl,
        target: "_blank",
        rel: "noreferrer",
        onClick: (e) => onOpenExternal(e, "usage", state.links.usageUrl)
      }, t("deepseek.usage")) : null,
      state.links.topUpUrl ? h10("a", {
        className: "dshc-link",
        href: state.links.topUpUrl,
        target: "_blank",
        rel: "noreferrer",
        onClick: (e) => onOpenExternal(e, "top-up", state.links.topUpUrl)
      }, t("deepseek.topUp")) : null
    ) : null
  );
}
function resolveDeepSeekFallbackIcon() {
  const FishLogo3 = Primitives8.FishLogo;
  if (isComponentType7(FishLogo3)) return h10(FishLogo3, { size: 18 });
  const GlobeIcon = Primitives8.IconGlobeOutlineRegular;
  if (isComponentType7(GlobeIcon)) return h10(GlobeIcon, { size: 18 });
  return h10(import_dsh_client_ui_primitives6.IconUserOutlineMedium, { size: 18 });
}
function resolveDeepSeekWallets(balance) {
  const primaryWallets = Array.isArray(balance?.wallets) ? balance.wallets : [];
  const rawBonus = Array.isArray(balance?.bonusWallets) ? balance.bonusWallets : [];
  const bonusWallets = rawBonus.filter((w) => Number.parseFloat(String(w?.balance ?? "0")) > 0);
  return { primaryWallets, bonusWallets };
}
function resolveDeepSeekCardMeta(state, t) {
  const fallbackIcon = resolveDeepSeekFallbackIcon();
  const profile = state.profile || null;
  const title = state.signedIn ? profile?.name || profile?.contact || t("deepseek.title") : t("deepseek.title");
  const subtitle = state.signingIn ? t("deepseek.waiting") : state.signedIn ? profile?.contact || t("deepseek.loading") : "";
  const avatarUrl = state.signedIn && state.avatar?.status === "ready" ? state.avatar.url : "";
  const initialGlyph = state.signedIn && profile?.name ? String(profile.name).trim().slice(0, 1).toUpperCase() : "";
  const { primaryWallets, bonusWallets } = resolveDeepSeekWallets(state.balance);
  return { fallbackIcon, title, subtitle, avatarUrl, initialGlyph, primaryWallets, bonusWallets };
}
function DeepSeekAccountCard({ state, deepseekStore, t }) {
  const {
    fallbackIcon,
    title,
    subtitle,
    avatarUrl,
    initialGlyph,
    primaryWallets,
    bonusWallets
  } = resolveDeepSeekCardMeta(state, t);
  const openExternal = (event, kind, fallbackUrl) => {
    if (!fallbackUrl) return;
    if (typeof deepseekStore?.openPlatformUrl === "function") {
      event?.preventDefault?.();
      deepseekStore.openPlatformUrl(kind);
    }
  };
  return h10(
    "div",
    { className: "dshc-card", "data-cloud-section": "deepseek" },
    h10(
      "div",
      { className: "dshc-cardHead" },
      h10(
        "div",
        { className: "dshc-cardIdentity" },
        h10(CardAvatar, {
          brand: false,
          avatarUrl,
          fallbackGlyph: initialGlyph,
          fallbackIcon,
          onError: () => deepseekStore?.avatarFailed?.()
        }),
        h10(
          "div",
          { className: "dshc-cardIdentityCopy" },
          h10(
            "div",
            { className: "dshc-cardTitle" },
            h10("span", null, title),
            !state.signedIn ? h10(CloudInfoTip, {
              subject: t("deepseek.summarySignedOut"),
              content: t("deepseek.summarySignedOutDetail")
            }) : null,
            h10(import_dsh_client_ui_primitives6.Tag, { tone: "outline" }, state.signedIn ? t("deepseek.signedIn") : t("deepseek.signedOut"))
          ),
          h10("div", { className: "dshc-cardSub" }, subtitle)
        )
      ),
      h10(DeepSeekCardHeaderActions, { state, deepseekStore, t })
    ),
    state.signedIn ? h10(DeepSeekCardSignedInBody, { state, primaryWallets, bonusWallets, onOpenExternal: openExternal, t }) : null
  );
}

// vendor/dsh-cloud/client-src/CloudAccountSection.js
var h11 = React11.createElement;
var isComponentType8 = (comp) => typeof comp === "function" || typeof comp === "object" && comp !== null && "$$typeof" in comp;
var NOTICE_LOCALE_KEYS = Object.freeze({
  "handoff-local-ok": "notice.handoffLocalOk",
  "handoff-cloud-ok": "notice.handoffCloudOk",
  "bundle-export-ok": "notice.bundleExportOk",
  "bundle-import-ok": "notice.bundleImportOk"
});
function formatCloudNotice(notice, t) {
  const key = (
    /** @type {Record<string, string>} */
    NOTICE_LOCALE_KEYS[notice]
  );
  return key ? t(key) : notice;
}
var FALLBACK_DEEPSEEK_STATE2 = Object.freeze({
  available: false,
  signedIn: false,
  signingIn: false,
  failed: false,
  phase: null,
  attemptId: null,
  authorizeUrl: null,
  links: { usageUrl: "", topUpUrl: "" },
  profile: null,
  balance: null,
  avatar: null,
  busy: false,
  error: ""
});
function createCloudAccountSection({
  cloudStore,
  useCloudState,
  deepseekStore = null,
  useDeepSeekState = null
}) {
  return function CloudAccountSection({ indexOnly, t }) {
    const cloudState = useCloudState();
    const deepseekState = typeof useDeepSeekState === "function" ? useDeepSeekState() : FALLBACK_DEEPSEEK_STATE2;
    const [serverModalOpen, setServerModalOpen] = React11.useState(false);
    if (indexOnly) {
      return h11(
        "div",
        null,
        h11("h2", null, t("account.title")),
        h11("span", null, t("account.wisleTitle")),
        h11("span", null, t("deepseek.title")),
        h11("span", null, t("launcher.selfHosted")),
        h11("span", null, t("account.linkedTitle")),
        h11("span", null, t("account.billingTitle")),
        h11("span", null, t("account.trustTitle")),
        h11("span", null, t("account.grantsTitle"))
      );
    }
    const activeError = cloudState.error || deepseekState.error || "";
    const clearToast = () => {
      if (cloudState.error || cloudState.notice) cloudStore.clearFeedback?.();
      if (deepseekState.error) deepseekStore?.clearError?.();
    };
    const customHost = cloudState.serverMode === "self-hosted" ? formatOriginHost(cloudState.serverOrigin || "") : "";
    const SettingsPage2 = Primitives9.SettingsPage;
    const SettingsPageHeader2 = Primitives9.SettingsPageHeader;
    const headerEl = isComponentType8(SettingsPageHeader2) ? h11(SettingsPageHeader2, { title: t("account.title") }) : h11(
      "div",
      { className: "dshc-pageHeader" },
      h11("h2", { className: "dshc-pageTitle" }, t("account.title"))
    );
    const content = [
      headerEl,
      activeError ? h11(SafeToast, {
        key: `err:${activeError}`,
        text: activeError,
        tone: "error",
        holdMs: 5e3,
        onDone: clearToast
      }) : null,
      !activeError && cloudState.notice ? h11(SafeToast, {
        key: `notice:${cloudState.notice}`,
        text: formatCloudNotice(cloudState.notice, t),
        tone: "success",
        holdMs: 3500,
        onDone: clearToast
      }) : null,
      h11(WisleAccountCard, {
        key: "wisle-card",
        state: cloudState,
        cloudStore,
        onOpenServerModal: () => setServerModalOpen(true),
        t
      }),
      h11(DeepSeekAccountCard, { key: "deepseek-card", state: deepseekState, deepseekStore, t }),
      h11(
        "div",
        { key: "server-footer", className: "dshc-serverFooter" },
        h11(
          "button",
          {
            type: "button",
            className: "dshc-serverLink",
            "data-cloud-action": "open-server-modal",
            onClick: () => setServerModalOpen(true)
          },
          customHost ? t("account.serverCurrentCustom", { host: customHost }) : t("account.serverSwitchLink")
        )
      ),
      h11(CloudServerModal, {
        key: "server-modal",
        open: serverModalOpen,
        onClose: () => setServerModalOpen(false),
        state: cloudState,
        cloudStore,
        t
      })
    ];
    if (isComponentType8(SettingsPage2)) {
      return h11(
        "div",
        { "data-cloud-account-section": "true" },
        h11(SettingsPage2, null, ...content)
      );
    }
    return h11(
      "div",
      { className: "dshc-page", "data-cloud-account-section": "true" },
      ...content
    );
  };
}

// vendor/dsh-cloud/client-src/ModelSyncExtras.js
var React12 = __toESM(require("react"), 1);
var Primitives10 = __toESM(require("@deepseek-ai/dsh-client-ui-primitives"), 1);
var import_dsh_client_ui_primitives7 = require("@deepseek-ai/dsh-client-ui-primitives");
var h12 = React12.createElement;
var isComponentType9 = (comp) => typeof comp === "function" || typeof comp === "object" && comp !== null && "$$typeof" in comp;
function CloudOutlineGlyph() {
  return h12(
    "svg",
    { width: 14, height: 14, viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true" },
    h12("path", {
      d: "M4.75 12.25h6.5a2.75 2.75 0 0 0 .44-5.46A4 4 0 0 0 4.08 5.6 2.75 2.75 0 0 0 4.75 12.25Z",
      stroke: "currentColor",
      strokeWidth: 1.25,
      strokeLinecap: "round",
      strokeLinejoin: "round"
    })
  );
}
function providerKeyOf(provider) {
  if (!provider || typeof provider !== "object") return "";
  return String(provider.provider || provider.id || "");
}
function buildUserSecretPayload(fields) {
  if (fields.authKind === "oauth") {
    const accessToken = fields.credentialInput.trim();
    const refreshToken = fields.refreshInput.trim();
    const parsedExp = Number.parseInt(fields.expiresAtInput, 10);
    if (!accessToken || !refreshToken) return null;
    const expiresAtMs = Number.isFinite(parsedExp) && parsedExp > 0 ? parsedExp : Date.now() + 36e5;
    return { accessToken, refreshToken, expiresAtMs };
  }
  const apiKey = fields.credentialInput.trim();
  if (!apiKey) return null;
  const trimmedBase = fields.baseUrlInput.trim();
  return {
    apiKey,
    ...trimmedBase ? { baseUrl: trimmedBase } : {}
  };
}
function SecretUploadForm({ providerId, busy, onSubmit, onCancel, t }) {
  const [authKind, setAuthKind] = React12.useState("api_key");
  const [credentialInput, setCredentialInput] = React12.useState("");
  const [refreshInput, setRefreshInput] = React12.useState("");
  const [expiresAtInput, setExpiresAtInput] = React12.useState("");
  const [baseUrlInput, setBaseUrlInput] = React12.useState("");
  const secretPayload = buildUserSecretPayload({
    authKind,
    credentialInput,
    baseUrlInput,
    refreshInput,
    expiresAtInput
  });
  return h12(
    "div",
    { className: "dshc-col", "data-cloud-secret-form": providerId },
    h12(
      "div",
      { className: "dshc-row" },
      h12(import_dsh_client_ui_primitives7.SettingsSelect, {
        variant: "inline",
        portal: true,
        value: authKind,
        options: [
          { id: "api_key", label: t("modelSync.apiKeyOption") },
          { id: "oauth", label: t("modelSync.oauthOption") }
        ],
        onChange: (next) => setAuthKind(next),
        "aria-label": t("modelSync.credentialType")
      })
    ),
    h12(import_dsh_client_ui_primitives7.Input, {
      variant: "form",
      type: "password",
      value: credentialInput,
      onChange: (e) => setCredentialInput(e?.target ? e.target.value : String(e || "")),
      placeholder: authKind === "oauth" ? t("modelSync.accessToken") : t("modelSync.secretPlaceholder"),
      "aria-label": authKind === "oauth" ? t("modelSync.accessToken") : t("modelSync.secretLabel")
    }),
    authKind === "oauth" ? h12(import_dsh_client_ui_primitives7.Input, {
      variant: "form",
      type: "password",
      value: refreshInput,
      onChange: (e) => setRefreshInput(e?.target ? e.target.value : String(e || "")),
      placeholder: t("modelSync.refreshToken"),
      "aria-label": t("modelSync.refreshToken")
    }) : h12(import_dsh_client_ui_primitives7.Input, {
      variant: "form",
      value: baseUrlInput,
      onChange: (e) => setBaseUrlInput(e?.target ? e.target.value : String(e || "")),
      placeholder: t("modelSync.baseUrlPlaceholder"),
      "aria-label": t("modelSync.baseUrlLabel")
    }),
    authKind === "oauth" ? h12(import_dsh_client_ui_primitives7.Input, {
      variant: "form",
      value: expiresAtInput,
      onChange: (e) => setExpiresAtInput(e?.target ? e.target.value : String(e || "")),
      placeholder: t("modelSync.expiresAtMs"),
      "aria-label": t("modelSync.expiresAtMs")
    }) : null,
    h12(
      "div",
      { className: "dshc-row" },
      h12(
        import_dsh_client_ui_primitives7.Button,
        {
          variant: "primary",
          size: "sm",
          className: "dshc-btnPrimary",
          disabled: busy || !secretPayload,
          loading: busy,
          feedback: busy ? t("modelSync.syncingStatus") : void 0,
          onClick: () => {
            if (secretPayload) onSubmit(secretPayload);
          }
        },
        t("modelSync.confirmUpload")
      ),
      h12(
        import_dsh_client_ui_primitives7.Button,
        {
          variant: "ghost",
          size: "sm",
          disabled: busy,
          onClick: onCancel
        },
        t("modelSync.cancelUpload")
      )
    )
  );
}
function resolveModelSyncScopeState(state, providerId, uploadTarget, selectedScope) {
  const creds = Array.isArray(state.syncedCredentials) ? state.syncedCredentials : [];
  const providerCreds = creds.filter((item) => item && item.provider === providerId && item.enabled !== false && (!item.status || item.status === "active") && (item.scope !== "space" || !item.spaceId || item.spaceId === state.activeSpaceId));
  const personalSynced = providerCreds.some((item) => (item.scope || "personal") === "personal");
  const spaceSynced = providerCreds.some((item) => item.scope === "space");
  const hasAnySynced = personalSynced || spaceSynced;
  const fallbackScope = personalSynced ? "personal" : spaceSynced ? "space" : "personal";
  const scope = uploadTarget?.scope ?? selectedScope ?? fallbackScope;
  const matching = providerCreds.find((item) => (item.scope || "personal") === scope) || null;
  const activeSpaceId = String(state.activeSpaceId || "").trim();
  return { hasAnySynced, scope, matching, enabled: Boolean(matching), activeSpaceId };
}
function createModelSyncExtras({ cloudStore, useCloudState }) {
  return function ModelSyncExtras({ provider, t }) {
    const state = useCloudState();
    const providerId = providerKeyOf(provider);
    const [selectedScope, setSelectedScope] = React12.useState(
      /** @type {'personal' | 'space' | null} */
      null
    );
    const [uploadTarget, setUploadTarget] = React12.useState(
      /** @type {{ scope: 'personal' | 'space', spaceId: string } | null} */
      null
    );
    const secretPromptOpen = uploadTarget !== null;
    const [feedback, setFeedback] = React12.useState(
      /** @type {{ seq: number, kind: 'ok' | 'error', text: string } | null} */
      null
    );
    const feedbackSeqRef = React12.useRef(0);
    const accountKey = [state.serverOrigin, state.user?.id, providerId].join("|");
    React12.useEffect(() => {
      setUploadTarget(null);
      setSelectedScope(null);
      setFeedback(null);
    }, [accountKey]);
    const pushFeedback = (kind, text) => {
      feedbackSeqRef.current += 1;
      setFeedback({ seq: feedbackSeqRef.current, kind, text });
    };
    if (!cloudStore.isAvailable() || !state.signedIn || !providerId || providerId === "deepseek-account") {
      return null;
    }
    const { hasAnySynced, scope, matching, enabled, activeSpaceId } = resolveModelSyncScopeState(
      state,
      providerId,
      uploadTarget,
      selectedScope
    );
    const disableSync = async () => {
      setFeedback(null);
      const targetSpaceId = scope === "space" ? String(matching?.spaceId || activeSpaceId || "").trim() : "";
      if (scope === "space" && !targetSpaceId && !matching?.id) {
        pushFeedback("error", t("modelSync.noActiveSpace"));
        return;
      }
      const res = await cloudStore.setCredentialSync({
        provider: providerId,
        scope,
        enabled: false,
        revokeUpstream: false,
        ...matching?.id ? { credentialId: matching.id } : {},
        ...scope === "space" && targetSpaceId ? { spaceId: targetSpaceId } : {}
      });
      if (res && res.ok !== false) {
        setUploadTarget(null);
        pushFeedback("ok", t("modelSync.offNotice"));
      } else {
        pushFeedback("error", res?.error || t("modelSync.unsyncFailed"));
      }
    };
    const handleToggle = (nextEnabled) => {
      setFeedback(null);
      if (nextEnabled) {
        if (scope === "space" && !activeSpaceId) {
          pushFeedback("error", t("modelSync.noActiveSpace"));
          return;
        }
        setSelectedScope(scope);
        setUploadTarget({ scope, spaceId: scope === "space" ? activeSpaceId : "" });
        return;
      }
      void disableSync();
    };
    const submitSecretUpload = async (secret) => {
      setFeedback(null);
      const targetScope = uploadTarget?.scope || scope;
      const targetSpaceId = targetScope === "space" ? String(uploadTarget ? uploadTarget.spaceId : activeSpaceId).trim() : "";
      if (targetScope === "space" && !targetSpaceId) {
        pushFeedback("error", t("modelSync.noActiveSpace"));
        return;
      }
      const res = await cloudStore.setCredentialSync({
        provider: providerId,
        scope: targetScope,
        enabled: true,
        ...targetScope === "space" ? { spaceId: targetSpaceId } : {},
        secret,
        revokeUpstream: false
      });
      if (res && res.ok !== false) {
        setUploadTarget(null);
        pushFeedback("ok", t("modelSync.onNotice"));
      } else {
        pushFeedback("error", res?.error || t("modelSync.syncFailed"));
      }
    };
    return h12(
      "div",
      { className: "dshc-extras", "data-cloud-provider-extras": providerId },
      h12(
        "div",
        { className: "dshc-extrasRow" },
        h12(
          "div",
          { className: "dshc-extrasLead" },
          h12(CloudOutlineGlyph),
          h12("span", null, t("modelSync.shortTitle")),
          h12(CloudInfoTip, { subject: t("modelSync.toggleDesc"), content: t("modelSync.toggleDescDetail") }),
          enabled ? h12("span", { className: "dshc-caption" }, `\xB7 ${t("modelSync.syncedStatus")}`) : null
        ),
        h12(
          "div",
          { className: "dshc-extrasControls" },
          hasAnySynced || secretPromptOpen || selectedScope !== null ? h12(import_dsh_client_ui_primitives7.SettingsSelect, {
            size: "sm",
            variant: "inline",
            portal: true,
            value: scope,
            options: [
              { id: "personal", label: t("modelSync.scopePersonal") },
              { id: "space", label: t("modelSync.scopeSpace") }
            ],
            onChange: (next) => {
              if (next === "space" && !activeSpaceId) {
                pushFeedback("error", t("modelSync.noActiveSpace"));
                return;
              }
              setSelectedScope(next);
              if (uploadTarget !== null) {
                setUploadTarget({ scope: next, spaceId: next === "space" ? activeSpaceId : "" });
              }
              setFeedback(null);
            },
            "aria-label": t("modelSync.scopeLabel")
          }) : null,
          h12(import_dsh_client_ui_primitives7.Switch, {
            checked: enabled,
            disabled: state.busy,
            label: t("modelSync.toggleLabel"),
            onChange: handleToggle
          })
        )
      ),
      feedback ? h12(SafeToast, {
        key: `sync:${feedback.seq}:${feedback.text}`,
        text: feedback.text,
        tone: feedback.kind === "error" ? "error" : "success",
        holdMs: feedback.kind === "error" ? 5e3 : 3500,
        onDone: () => setFeedback((cur) => cur && cur.seq === feedback.seq ? null : cur)
      }) : null,
      secretPromptOpen ? h12("div", { className: "dshc-caption" }, t("modelSync.scopeHint", {
        scope: scope === "space" ? state.spaces?.find((sp) => (sp.spaceId || sp.id) === uploadTarget?.spaceId)?.name || uploadTarget?.spaceId : t("modelSync.scopePersonal")
      })) : null,
      secretPromptOpen ? h12(SecretUploadForm, {
        key: accountKey,
        providerId,
        busy: state.busy,
        onSubmit: (secret) => {
          void submitSecretUpload(secret);
        },
        onCancel: () => setUploadTarget(null),
        t
      }) : null
    );
  };
}
function createCloudModelRoutingFooter({ cloudStore, useCloudState }) {
  return function CloudModelRoutingFooter({ t }) {
    const state = useCloudState();
    if (!cloudStore.isAvailable() || !state.signedIn) {
      return null;
    }
    const space = state.spaces?.find((item) => (item.id || item.spaceId) === state.activeSpaceId);
    const blocked = space?.blockServerFallback === true;
    const routingPreset = blocked || state.routingPolicy?.blockServerFallback ? "personal-no-fallback" : "personal-first";
    const saved = routingPresetOf(state.routingPolicy);
    const routingTip = [
      t("modelSync.routingDescDetail"),
      blocked ? t("modelSync.spaceBlocked") : "",
      saved === "space-first" || saved === "server-first" ? t("modelSync.savedOrder") : ""
    ].filter(Boolean).join("\n");
    const description = [
      blocked ? t("modelSync.spaceBlocked") : "",
      saved === "space-first" || saved === "server-first" ? t("modelSync.savedOrder") : ""
    ].filter(Boolean).join(" ");
    const handlePolicyChange = (preset) => {
      void cloudStore.setModelRouting({
        ...state.activeSpaceId ? { spaceId: state.activeSpaceId } : {},
        policy: { ...state.routingPolicy, blockServerFallback: blocked || buildRoutingPolicy(preset).blockServerFallback }
      });
    };
    const selectEl = h12(import_dsh_client_ui_primitives7.SettingsSelect, {
      variant: "inline",
      portal: true,
      value: routingPreset,
      disabled: blocked || state.busy,
      options: [
        { id: "personal-first", label: t("modelSync.policyPersonalFirst") },
        { id: "personal-no-fallback", label: t("modelSync.policyPersonalNoFallback") }
      ],
      onChange: handlePolicyChange,
      "aria-label": t("modelSync.routingLabel")
    });
    const SettingsGroup2 = Primitives10.SettingsGroup;
    const SettingsRow2 = Primitives10.SettingsRow;
    if (isComponentType9(SettingsGroup2) && isComponentType9(SettingsRow2)) {
      return h12(
        "div",
        { className: "dshc-routingCard", "data-cloud-routing-footer": "true" },
        h12(
          SettingsGroup2,
          { title: t("modelSync.routingGroupTitle") },
          h12(
            SettingsRow2,
            {
              title: t("modelSync.routingLabel"),
              info: routingTip,
              description: description || void 0,
              control: selectEl
            }
          )
        )
      );
    }
    return h12(
      "div",
      { className: "dshc-card dshc-routingCard", "data-cloud-routing-footer": "true" },
      h12(
        "div",
        { className: "dshc-rowBetween" },
        h12(
          "div",
          { className: "dshc-col" },
          h12("span", { className: "dshc-cardTitle" }, t("modelSync.routingGroupTitle")),
          h12(
            "span",
            { className: "dshc-row", "data-cloud-routing-title": "true" },
            h12("span", { className: "dshc-caption" }, t("modelSync.routingLabel")),
            h12(CloudInfoTip, { subject: t("modelSync.routingLabel"), content: routingTip })
          ),
          description ? h12("span", { className: "dshc-caption" }, description) : null
        ),
        selectEl
      )
    );
  };
}

// vendor/dsh-cloud/client-src/HeroTargetSelector.js
var React15 = __toESM(require("react"), 1);
var Primitives12 = __toESM(require("@deepseek-ai/dsh-client-ui-primitives"), 1);

// vendor/dsh-cloud/client-src/cloud-session-switch.js
var import_cloud_multiplexer4 = __toESM(require_cloud_multiplexer(), 1);
var { decodeCloudId: decodeCloudId3, encodeCloudId, isManagedBotOwnerTag } = import_cloud_multiplexer4.default;
var LIST_SYNC_TIMEOUT_MS = 2500;
var UNKNOWN_PENDING_STATE = "UNKNOWN_PENDING_CONFIRMATION";
var IN_PROGRESS_STATES = /* @__PURE__ */ new Set(["REQUESTED", "FREEZING", "SEALED", "PREPARED"]);
var SWITCH_ERROR_CODE_KEYS = Object.freeze({
  BOT_SWITCH_BLOCKED_ACTIVE_GROUP: "transfer.switchBlockedActiveGroup",
  BOT_SWITCH_BLOCKED_ACTIVE_WORKER: "transfer.switchBlockedActiveWorker",
  BOT_SWITCH_BLOCKED_ACTIVE_SIDE_CHAT: "transfer.switchBlockedActiveSideChat",
  BOT_SWITCH_BLOCKED_UNSUPPORTED_CONSUMER: "transfer.switchBlockedUnsupportedConsumer",
  BOT_SWITCH_BLOCKED_PLAINTEXT_SECRET: "transfer.switchBlockedPlaintextSecret",
  IDEMPOTENCY_DIGEST_MISMATCH: "transfer.switchDigestMismatch",
  STALE_LEASE_EPOCH: "transfer.switchStaleEpoch",
  VERIFICATION_FAILED: "transfer.switchVerificationFailed",
  SWITCH_BRIDGE_UNAVAILABLE: "transfer.switchBridgeUnavailable",
  APPROVAL_ALREADY_CONSUMED: "transfer.switchApprovalAlreadyConsumed",
  APPROVAL_ACTION_DIGEST_MISMATCH: "transfer.switchApprovalDigestMismatch",
  APPROVAL_EXPIRED: "transfer.switchApprovalExpired",
  STANDING_GRANT_REVOKED: "transfer.switchStandingGrantRevoked",
  GROUP_DELIVERY_DUPLICATE: "transfer.switchGroupDeliveryDuplicate",
  FAILOVER_DISABLED: "transfer.switchFailoverDisabled",
  FAILOVER_GRACE_NOT_ELAPSED: "transfer.switchFailoverGraceNotElapsed",
  FAILOVER_POLICY_CONFLICT: "transfer.switchFailoverPolicyConflict",
  CHANNEL_NOT_TAKEOVER_ELIGIBLE: "transfer.switchChannelNotTakeoverEligible",
  OUTBOUND_PENDING_RECONCILE: "transfer.switchOutboundPendingReconcile",
  WORKSPACE_LOCAL_CONFLICT: "transfer.switchWorkspaceConflict",
  WORKSPACE_SYNC_TOO_LARGE: "transfer.switchWorkspaceTooLarge",
  WORKSPACE_SYNC_UNSUPPORTED: "transfer.switchWorkspaceUnsupported"
});
function isManagedBotSession(sessionMeta) {
  if (!sessionMeta || typeof sessionMeta !== "object") return false;
  if (typeof sessionMeta.botId === "string" && sessionMeta.botId.trim()) return true;
  const owner = typeof sessionMeta.presentation?.owner === "string" ? sessionMeta.presentation.owner.trim() : typeof sessionMeta.ownerTag === "string" ? sessionMeta.ownerTag.trim() : "";
  return isManagedBotOwnerTag(owner);
}
function resolveManagedBotId(sessionMeta, explicitBotId = "") {
  const candidates = [
    explicitBotId,
    sessionMeta?.botId,
    sessionMeta?.bot_id,
    sessionMeta?.presentation?.botId,
    sessionMeta?.placement?.botId
  ];
  for (const cand of candidates) {
    if (typeof cand === "string" && cand.trim()) return cand.trim();
  }
  return "";
}
function readSessionTitle(sessionsSvc, sessionId) {
  const row = sessionId ? sessionsSvc?.list?.getSnapshot?.()?.byId?.[sessionId] : null;
  const candidate = row?.presentation?.title || row?.title || row?.displayTitle || "";
  return typeof candidate === "string" ? candidate.trim() : "";
}
function readSessionMeta(sessionsSvc, sessionId) {
  return sessionId ? sessionsSvc?.list?.getSnapshot?.()?.byId?.[sessionId] || null : null;
}
function projectAuthoritativeTarget(record) {
  if (!record || typeof record !== "object") return null;
  const hostKind = typeof record.activeHostKind === "string" ? record.activeHostKind.trim() : typeof record.hostKind === "string" ? record.hostKind.trim() : "";
  if (hostKind === "local") {
    return { mode: "local", deviceId: "" };
  }
  if (hostKind === "cloud-sandbox") {
    return { mode: "cloud-sandbox", deviceId: "" };
  }
  if (hostKind === "cloud-local-target") {
    const devId = String(record.targetDeviceId || record.activeHostId || record.deviceId || "").trim();
    return devId ? { mode: "cloud-local-target", deviceId: devId } : null;
  }
  const reported = reportedTarget(record);
  if (reported.mode === "cloud-local-target" && reported.deviceId) {
    return { mode: "cloud-local-target", deviceId: reported.deviceId };
  }
  if (reported.mode === "cloud-sandbox") {
    return { mode: "cloud-sandbox", deviceId: "" };
  }
  const rawMode = typeof record.targetMode === "string" ? record.targetMode.trim() : "";
  if (rawMode === "local") {
    return { mode: "local", deviceId: "" };
  }
  return null;
}
function resolveExportTargetMeta(data, spaceId) {
  const cleanSpaceId = String(
    data?.placement?.spaceId || data?.spaceId || spaceId || ""
  ).trim();
  const sources = [
    data?.placement,
    data?.verifiedReceipt,
    data,
    data?.session
  ];
  for (const src of sources) {
    const projected = projectAuthoritativeTarget(src);
    if (!projected) continue;
    if (projected.mode === "local") {
      return { mode: "local", spaceId: "", deviceId: "" };
    }
    if (projected.mode === "cloud-local-target") {
      return { mode: "cloud-local-target", spaceId: cleanSpaceId, deviceId: projected.deviceId };
    }
    if (projected.mode === "cloud-sandbox") {
      return { mode: "cloud-sandbox", spaceId: cleanSpaceId, deviceId: "" };
    }
  }
  return { mode: "cloud-unconfirmed", spaceId: cleanSpaceId, deviceId: "" };
}
async function waitForSessionInList(sessionsSvc, targetSessionId, timeoutMs = LIST_SYNC_TIMEOUT_MS) {
  if (!sessionsSvc || !targetSessionId) return false;
  const hasRow = () => Boolean(sessionsSvc?.list?.getSnapshot?.()?.byId?.[targetSessionId]);
  if (typeof sessionsSvc.refresh === "function") {
    try {
      await sessionsSvc.refresh();
    } catch {
    }
  }
  if (hasRow()) return true;
  if (typeof sessionsSvc?.list?.subscribe !== "function") return false;
  return new Promise((resolve) => {
    let settled = false;
    let unsub = null;
    const done = (found) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsub?.();
      resolve(found);
    };
    const timer = setTimeout(() => done(hasRow()), timeoutMs);
    unsub = sessionsSvc.list.subscribe(() => {
      if (hasRow()) done(true);
    });
    if (hasRow()) done(true);
  });
}
function resolveVirtualCloudId(spaceId, rawId) {
  const trimmed = String(rawId || "").trim();
  if (!trimmed) return "";
  return decodeCloudId3(trimmed) ? trimmed : encodeCloudId(spaceId, trimmed);
}
function firstNonEmpty(candidates) {
  for (const cand of candidates) {
    if (typeof cand === "string" && cand.trim()) return cand.trim();
  }
  return "";
}
function matchSwitchErrorLocaleKey(code, rawMessage) {
  const table = (
    /** @type {Record<string, string>} */
    SWITCH_ERROR_CODE_KEYS
  );
  if (code && Object.prototype.hasOwnProperty.call(table, code)) return table[code];
  if (!rawMessage) return "";
  for (const [knownCode, localeKey] of Object.entries(table)) {
    if (rawMessage.includes(knownCode)) return localeKey;
  }
  return "";
}
function formatSwitchError(res, t) {
  if (res?.stale || res?.uiStale || res?.authMatchesCurrentSession === false) {
    return t("transfer.changed");
  }
  const code = firstNonEmpty([res?.errorCode, res?.code, res?.error?.code]);
  const rawMessage = firstNonEmpty([res?.errorMessage, res?.error?.message, typeof res?.error === "string" ? res.error : ""]);
  const localeKey = matchSwitchErrorLocaleKey(code, rawMessage);
  if (localeKey) return t(localeKey);
  return rawMessage ? t("transfer.switchFailed", { error: rawMessage }) : t("bundle.unconfirmed");
}
function resolveSwitchBridgeFn(cloudStore, method) {
  if (typeof cloudStore?.[method] === "function") {
    return (payload) => cloudStore[method](payload);
  }
  const winCloud = (
    /** @type {any} */
    globalThis?.window?.shell?.cloud
  );
  if (typeof winCloud?.[method] === "function") {
    return (payload) => winCloud[method](payload);
  }
  return null;
}
function unwrapSwitchOutcome(res) {
  if (!res || typeof res !== "object") return {};
  if (res.result && typeof res.result === "object") return res.result;
  if (res.raw && typeof res.raw === "object") return res.raw;
  return res;
}
function extractCommittedSessionId(outcome, direction, spaceId) {
  const rawId = firstNonEmpty([
    outcome?.placement?.activeRawSessionId,
    outcome?.activationResult?.rawSessionId,
    outcome?.activationResult?.sessionId,
    outcome?.verifiedReceipt?.rawSessionId,
    outcome?.rawSessionId,
    outcome?.cloudSessionId,
    outcome?.localSessionId,
    outcome?.sessionId
  ]);
  if (!rawId) return "";
  if (direction === "toLocal") {
    const decoded = decodeCloudId3(rawId);
    return decoded ? decoded.rawId : rawId;
  }
  const resolvedSpaceId = firstNonEmpty([outcome?.placement?.spaceId, outcome?.spaceId, spaceId]);
  return resolvedSpaceId ? resolveVirtualCloudId(resolvedSpaceId, rawId) : rawId;
}
async function tryOpenCommittedSession(uiWorkspaceSvc, sessionId) {
  if (!sessionId || typeof uiWorkspaceSvc?.openSession !== "function") {
    return { ok: true };
  }
  try {
    await uiWorkspaceSvc.openSession(sessionId);
    return { ok: true };
  } catch {
    return { ok: false };
  }
}
function isRealLocalProjectCwd(rawCwd) {
  const clean = String(rawCwd || "").trim();
  if (!clean) return false;
  if (/(?:^|[\\/])no-workspace$/i.test(clean)) return false;
  return !clean.startsWith("/home/wisle/") && !clean.startsWith("/workspace");
}
function validateSwitchReady(state, direction, explicitSpaceId, t, opts = {}) {
  const spaceId = String(explicitSpaceId || state?.activeSpaceId || "").trim();
  if (!spaceId) return { ok: false, error: t("transfer.noSpaceWarning"), spaceId: "" };
  if (direction === "toCloud") {
    const unavailable = targetUnavailable(state, "cloud-sandbox", "");
    if (unavailable) return { ok: false, error: t(unavailable), spaceId };
    const caps = state?.serverInfo?.capabilities;
    if (!opts.isBot && isRealLocalProjectCwd(opts.cwd || "") && caps && caps.workspaceSync !== true) {
      return { ok: false, error: t("transfer.switchWorkspaceUnsupported"), spaceId };
    }
  }
  return { ok: true, error: "", spaceId };
}
function resolveSwitchEpochField(meta) {
  const raw = typeof meta?.placementEpoch === "number" ? meta.placementEpoch : meta?.leaseEpoch;
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1 ? { sourceEpoch: raw } : {};
}
function resolveSwitchCwdFields(cleanCwd, direction) {
  if (!cleanCwd) return {};
  if (direction === "toCloud") return { cwd: cleanCwd };
  if (cleanCwd.startsWith("/home/wisle/") || cleanCwd.startsWith("/workspace")) return {};
  return { targetCwd: cleanCwd };
}
function buildSwitchStartPayload({ direction, sessionId, spaceId, cwd, title, meta, botId, sessionsSvc }) {
  const decoded = decodeCloudId3(sessionId);
  const sourceRawSessionId = decoded ? decoded.rawId : sessionId;
  const isBot = Boolean(botId) || isManagedBotSession(meta);
  const resolvedBotId = isBot ? resolveManagedBotId(meta, botId) : "";
  const resourceKind = isBot ? "bot" : "session";
  const resourceId = isBot ? resolvedBotId || sourceRawSessionId : sourceRawSessionId;
  const cleanCwd = String(cwd || "").trim();
  const cleanTitle = String(title || readSessionTitle(sessionsSvc, sessionId) || "").trim();
  const requestId = `swreq_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  return {
    requestId,
    resourceKind,
    resourceId,
    ...isBot && resolvedBotId ? { botId: resolvedBotId } : {},
    sessionId: sourceRawSessionId,
    sourceRawSessionId,
    spaceId,
    direction: direction === "toCloud" ? "local-to-cloud" : "cloud-to-local",
    source: direction === "toCloud" ? "local" : "cloud-sandbox",
    target: direction === "toCloud" ? "cloud-sandbox" : "local",
    ...resolveSwitchCwdFields(cleanCwd, direction),
    ...cleanTitle ? { title: cleanTitle } : {},
    ...resolveSwitchEpochField(meta)
  };
}
function isPendingSwitchState(outcome, state) {
  return state === UNKNOWN_PENDING_STATE || outcome?.confirmationPending === true || IN_PROGRESS_STATES.has(state);
}
async function readoptLocalWorkspace(cloudStore, workspacesSvc, committedCwd) {
  if (!isRealLocalProjectCwd(committedCwd) || typeof workspacesSvc?.create !== "function") return;
  try {
    const createCall = () => workspacesSvc.create({ path: committedCwd });
    await (typeof cloudStore?.runWithCreateTarget === "function" ? cloudStore.runWithCreateTarget({ backend: "local", mode: "local", endpoint: "workspace/create", path: committedCwd }, createCall) : createCall());
  } catch {
  }
}
function resolveCommittedToastText(direction, openedOk, outcome, t) {
  if (!openedOk) return t("transfer.switchCommittedOpenFailed");
  const syncedCode = outcome?.workspaceSync?.synced === true;
  if (direction === "toCloud") {
    return t(syncedCode ? "transfer.switchedToCloudWithCode" : "transfer.switchedToCloud");
  }
  return t(syncedCode ? "transfer.switchedToLocalWithCode" : "transfer.switchedToLocal");
}
async function handleCommittedOutcome({
  outcome,
  operationId,
  direction,
  spaceId,
  startCtx,
  cloudStore,
  sessionsSvc,
  uiWorkspaceSvc,
  workspacesSvc,
  finishDirect,
  t
}) {
  const currentCtx = authContextOf(cloudStore.getSnapshot());
  if (outcome?.uiStale === true || outcome?.authMatchesCurrentSession === false || !sameAuthContext(startCtx, currentCtx)) {
    finishDirect(t("transfer.changed"), { operationId, phase: "committed", uiStale: true });
    return { ok: true, state: "COMMITTED", operationId, uiStale: true };
  }
  const resolvedSpaceId = firstNonEmpty([outcome?.spaceId, spaceId]);
  const targetSessionId = extractCommittedSessionId(outcome, direction, resolvedSpaceId);
  if (direction === "toCloud" && targetSessionId) {
    const target = resolveExportTargetMeta(outcome, resolvedSpaceId);
    cloudStore.recordSessionTarget?.(targetSessionId, target.mode, { spaceId: target.spaceId, deviceId: target.deviceId });
  }
  if (direction === "toLocal") {
    const committedCwd = firstNonEmpty([outcome?.workspaceSync?.localCwd, outcome?.activationResult?.cwd, outcome?.verifiedReceipt?.cwd]);
    await readoptLocalWorkspace(cloudStore, workspacesSvc, committedCwd);
  }
  if (targetSessionId) await waitForSessionInList(sessionsSvc, targetSessionId);
  const opened = await tryOpenCommittedSession(uiWorkspaceSvc, targetSessionId);
  const doneText = resolveCommittedToastText(direction, opened.ok, outcome, t);
  finishDirect(doneText, { operationId, phase: "committed", sessionId: targetSessionId, openFailed: !opened.ok });
  return { ok: true, state: "COMMITTED", operationId, sessionId: targetSessionId, openFailed: !opened.ok };
}
async function settleSwitchOutcome(opts) {
  const { outcome, direction, spaceId, sessionId, resourceKind, resourceId, markConfirming, failDirect, t } = opts;
  const state = firstNonEmpty([outcome?.state]);
  const operationId = firstNonEmpty([outcome?.operationId]);
  const resolvedSpaceId = firstNonEmpty([outcome?.spaceId, spaceId]);
  if (outcome?.unavailable || outcome?.errorCode === "SWITCH_BRIDGE_UNAVAILABLE") {
    failDirect(formatSwitchError(outcome, t), { operationId, errorCode: "SWITCH_BRIDGE_UNAVAILABLE", phase: "aborted" });
    return { ok: false, state: "ABORTED", errorCode: "SWITCH_BRIDGE_UNAVAILABLE" };
  }
  if (isPendingSwitchState(outcome, state)) {
    markConfirming?.({ operationId, spaceId: resolvedSpaceId, sessionId, direction, resourceKind, resourceId, text: t("transfer.switchConfirming") });
    return { ok: false, pendingConfirmation: true, state: UNKNOWN_PENDING_STATE, operationId, spaceId: resolvedSpaceId };
  }
  if (state !== "COMMITTED" && outcome?.ok !== true) {
    const errorCode = firstNonEmpty([outcome?.errorCode]);
    failDirect(formatSwitchError(outcome, t), { operationId, errorCode, phase: "aborted" });
    return { ok: false, state: state || "ABORTED", operationId, errorCode };
  }
  return handleCommittedOutcome({ ...opts, operationId, spaceId: resolvedSpaceId });
}
async function performUnifiedSwitch(opts) {
  const {
    direction,
    cloudStore,
    sessionId,
    botId = "",
    cwd = "",
    title = "",
    sessionMeta,
    sessionsSvc,
    uiWorkspaceSvc,
    workspacesSvc,
    beginDirect,
    markConfirming,
    finishDirect,
    failDirect,
    t
  } = opts;
  const decoded = decodeCloudId3(sessionId);
  const meta = sessionMeta ?? readSessionMeta(sessionsSvc, sessionId);
  const state = cloudStore.getSnapshot();
  const isBot = Boolean(botId) || isManagedBotSession(meta);
  const ready = validateSwitchReady(state, direction, decoded?.spaceId || "", t, { cwd, isBot });
  if (!ready.ok) {
    failDirect(ready.error);
    return { ok: false, state: "ABORTED" };
  }
  const startFn = resolveSwitchBridgeFn(cloudStore, "startCloudSwitch");
  if (!startFn) {
    failDirect(t("transfer.switchBridgeUnavailable"), { errorCode: "SWITCH_BRIDGE_UNAVAILABLE", phase: "aborted" });
    return { ok: false, state: "ABORTED", errorCode: "SWITCH_BRIDGE_UNAVAILABLE" };
  }
  const startCtx = authContextOf(state);
  if (!beginDirect(ready.spaceId, sessionId, direction)) return { ok: false };
  const payload = buildSwitchStartPayload({
    direction,
    sessionId,
    spaceId: ready.spaceId,
    cwd,
    title,
    meta,
    botId,
    sessionsSvc
  });
  let rawRes;
  try {
    rawRes = await startFn(payload);
  } catch (err) {
    rawRes = {
      ok: false,
      state: "ABORTED",
      errorCode: err && typeof err === "object" && typeof /** @type {any} */
      err.code === "string" ? (
        /** @type {any} */
        err.code
      ) : "SWITCH_FAILED",
      errorMessage: err instanceof Error ? err.message : String(err)
    };
  }
  const outcome = unwrapSwitchOutcome(rawRes);
  return settleSwitchOutcome({
    outcome,
    direction,
    spaceId: ready.spaceId,
    sessionId,
    resourceKind: payload.resourceKind,
    resourceId: payload.resourceId,
    startCtx,
    cloudStore,
    sessionsSvc,
    uiWorkspaceSvc,
    workspacesSvc,
    markConfirming,
    finishDirect,
    failDirect,
    t
  });
}
async function reconcileCloudSwitch(opts) {
  const {
    operationId,
    spaceId,
    direction,
    sessionId,
    resourceKind = "session",
    resourceId = sessionId,
    cloudStore,
    sessionsSvc,
    uiWorkspaceSvc,
    workspacesSvc,
    markConfirming,
    finishDirect,
    failDirect,
    t
  } = opts;
  const getFn = resolveSwitchBridgeFn(cloudStore, "getCloudSwitch");
  if (!getFn || !operationId) {
    return { ok: false, pendingConfirmation: true, state: UNKNOWN_PENDING_STATE, operationId };
  }
  const startCtx = authContextOf(cloudStore.getSnapshot());
  let rawRes;
  try {
    rawRes = await getFn({ operationId, ...spaceId ? { spaceId } : {} });
  } catch {
    rawRes = { ok: false, state: UNKNOWN_PENDING_STATE, confirmationPending: true, operationId, spaceId };
  }
  const outcome = unwrapSwitchOutcome(rawRes);
  return settleSwitchOutcome({
    outcome,
    direction,
    spaceId,
    sessionId,
    resourceKind,
    resourceId,
    startCtx,
    cloudStore,
    sessionsSvc,
    uiWorkspaceSvc,
    workspacesSvc,
    markConfirming,
    finishDirect,
    failDirect,
    t
  });
}
async function performDirectSwitchToCloud(opts) {
  return performUnifiedSwitch({ ...opts, direction: "toCloud" });
}
async function performDirectSwitchToLocal(opts) {
  return performUnifiedSwitch({ ...opts, direction: "toLocal" });
}

// vendor/dsh-cloud/client-src/hybrid-session-controller.js
var React14 = __toESM(require("react"), 1);
var import_dsh_client_ui_primitives9 = require("@deepseek-ai/dsh-client-ui-primitives");

// vendor/dsh-cloud/client-src/HybridModals.js
var React13 = __toESM(require("react"), 1);
var Primitives11 = __toESM(require("@deepseek-ai/dsh-client-ui-primitives"), 1);
var import_dsh_client_ui_primitives8 = require("@deepseek-ai/dsh-client-ui-primitives");
var import_cloud_multiplexer5 = __toESM(require_cloud_multiplexer(), 1);
var { decodeCloudId: decodeCloudId4 } = import_cloud_multiplexer5.default;
var h13 = React13.createElement;
var isComponentType10 = (comp) => typeof comp === "function" || typeof comp === "object" && comp !== null && "$$typeof" in comp;
async function invokeBundleBridge(cloudStore, method, payload) {
  try {
    if (typeof cloudStore?.[method] === "function") {
      const res = await cloudStore[method](payload);
      return res && typeof res === "object" ? res : { ok: false };
    }
    const bridgeFn = globalThis?.window?.shell?.cloud?.[method];
    if (typeof bridgeFn === "function") {
      const raw = await bridgeFn(payload);
      return raw && typeof raw === "object" ? raw : { ok: false };
    }
    return { ok: false, error: translateCloud(getActiveCloudLocale(), "error.operationUnavailable") };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
function buildImportPayload({ decoded, activeSpaceId, cloudSessionInput, bundleIdInput, workspaceInput, cwd }) {
  const trimmedSession = cloudSessionInput.trim();
  const explicitDecoded = trimmedSession ? decodeCloudId4(trimmedSession) : null;
  const targetSpaceId = explicitDecoded?.spaceId || decoded?.spaceId || activeSpaceId;
  const targetCloudId = explicitDecoded?.rawId || trimmedSession || (decoded ? decoded.rawId : "");
  const trimmedBundleId = bundleIdInput.trim();
  if (!targetSpaceId || !targetCloudId && !trimmedBundleId) return null;
  const targetWorkspace = workspaceInput.trim() || (typeof cwd === "string" ? cwd : "");
  return {
    targetCloudId,
    trimmedBundleId,
    payload: {
      spaceId: targetSpaceId,
      ...targetCloudId ? { sessionId: targetCloudId, cloudSessionId: targetCloudId } : {},
      ...trimmedBundleId ? { bundleId: trimmedBundleId } : {},
      ...targetWorkspace ? { targetCwd: targetWorkspace, targetWorkspacePath: targetWorkspace } : {}
    }
  };
}
function readInputValue(e) {
  return e?.target ? e.target.value : String(e || "");
}
function SafeDisclosureRow2({ title, open, onToggle, children }) {
  const DisclosureRow3 = Primitives11.DisclosureRow;
  if (isComponentType10(DisclosureRow3)) {
    return h13(
      "div",
      { className: "dshc-transferAdvanced", "data-transfer-advanced": open ? "open" : "closed" },
      h13(
        DisclosureRow3,
        {
          icon: null,
          title,
          open,
          expandable: true,
          expandOnRowClick: true,
          onToggle
        },
        children
      )
    );
  }
  return h13(
    "div",
    { className: "dshc-transferAdvanced", "data-transfer-advanced": open ? "open" : "closed" },
    h13(
      import_dsh_client_ui_primitives8.Button,
      {
        type: "button",
        variant: "ghost",
        size: "sm",
        "aria-expanded": open,
        onClick: onToggle
      },
      title
    ),
    open ? children : null
  );
}
function TransferModeCard({ value, selected, title, desc, busy, onSelect }) {
  return h13(
    "button",
    {
      type: "button",
      role: "radio",
      "aria-checked": selected,
      "data-transfer-mode": value,
      className: "dshc-transferModeCard",
      disabled: busy,
      onClick: () => onSelect(value)
    },
    h13(
      "span",
      { className: "dshc-transferModeHead" },
      h13("span", { className: "dshc-transferModeTitle" }, title),
      h13("span", { className: "dshc-transferModeRadio", "aria-hidden": "true" }, selected ? h13(CheckIcon) : null)
    ),
    h13("p", { className: "dshc-transferModeDesc" }, desc)
  );
}
function TransferField({ label, value, onChange, placeholder, disabled }) {
  return h13(
    "div",
    { className: "dshc-field" },
    h13("div", { className: "dshc-fieldLabel" }, label),
    h13(import_dsh_client_ui_primitives8.Input, {
      variant: "form",
      value,
      disabled,
      onChange: (e) => onChange(readInputValue(e)),
      placeholder,
      "aria-label": label
    })
  );
}
function TransferAdvancedFields({
  mode,
  isToLocal,
  needsSourceId,
  busy,
  buildCmd,
  setBuildCmd,
  cloudSessionInput,
  setCloudSessionInput,
  bundleIdInput,
  setBundleIdInput,
  t
}) {
  if (mode === "live" && isToLocal) {
    return h13(
      "div",
      { className: "dshc-transferAdvancedFields", "data-transfer-advanced-fields": "true" },
      h13(TransferField, {
        label: t("handoff.buildCommand"),
        disabled: busy,
        value: buildCmd,
        onChange: setBuildCmd,
        placeholder: t("handoff.buildCommandPlaceholder")
      })
    );
  }
  if (mode === "live") {
    return h13(
      "div",
      { className: "dshc-transferAdvancedFields", "data-transfer-advanced-fields": "true" },
      h13("div", { className: "dshc-caption" }, t("transfer.advancedLiveToCloudHint"))
    );
  }
  if (isToLocal) {
    return h13(
      "div",
      { className: "dshc-transferAdvancedFields", "data-transfer-advanced-fields": "true" },
      h13(TransferField, {
        label: t(needsSourceId ? "bundle.sessionId" : "bundle.cloudSessionId"),
        disabled: busy,
        value: cloudSessionInput,
        onChange: setCloudSessionInput,
        placeholder: t(needsSourceId ? "bundle.pasteSession" : "bundle.cloudSessionPlaceholder")
      }),
      h13(TransferField, {
        label: t(needsSourceId ? "bundle.copyId" : "bundle.bundleId"),
        disabled: busy,
        value: bundleIdInput,
        onChange: setBundleIdInput,
        placeholder: t("bundle.bundleIdPlaceholder")
      })
    );
  }
  return h13(
    "div",
    { className: "dshc-transferAdvancedFields", "data-transfer-advanced-fields": "true" },
    h13("div", { className: "dshc-caption" }, t("transfer.advancedCopyToCloudHint"))
  );
}
function TransferReceipt({ receipt }) {
  return h13(
    "div",
    { className: "dshc-form", "data-transfer-receipt": "true", role: "status" },
    h13("p", null, receipt.text),
    receipt.id ? h13(
      "label",
      { className: "dshc-field" },
      h13("span", { className: "dshc-fieldLabel" }, receipt.label),
      h13(import_dsh_client_ui_primitives8.Input, {
        variant: "form",
        value: receipt.id,
        readOnly: true,
        "aria-label": receipt.label,
        onFocus: (e) => e.target.select()
      })
    ) : null
  );
}
function hasTransferSource({ mode, isToLocal, repoPath, snapshotId, needsSourceId, cloudSessionInput, bundleIdInput }) {
  if (mode === "live") return Boolean(repoPath.trim() && (!isToLocal || snapshotId.trim()));
  return !needsSourceId || Boolean(cloudSessionInput.trim() || bundleIdInput.trim());
}
function resolveTransferSubmitCopy(mode, isToLocal) {
  if (mode === "copy") {
    return {
      labelKey: isToLocal ? "bundle.import" : "bundle.export",
      busyKey: isToLocal ? "bundle.importing" : "bundle.exporting"
    };
  }
  return {
    labelKey: isToLocal ? "handoff.restore" : "handoff.stage",
    busyKey: isToLocal ? "handoff.restoring" : "handoff.staging"
  };
}
function renderTransferModalFooter({ receipt, busy, submitDisabled, submitLabel, submitBusyLabel, onClose, onConfirm, t }) {
  if (receipt) {
    return h13(import_dsh_client_ui_primitives8.Button, { variant: "primary", size: "sm", onClick: onClose }, t("common.close"));
  }
  return h13(
    React13.Fragment,
    null,
    h13(import_dsh_client_ui_primitives8.Button, { variant: "ghost", size: "sm", disabled: busy, onClick: onClose }, t("handoff.cancel")),
    h13(
      import_dsh_client_ui_primitives8.Button,
      {
        variant: "primary",
        size: "sm",
        className: "dshc-btnPrimary",
        "data-transfer-submit": "true",
        disabled: submitDisabled,
        loading: busy,
        feedback: busy ? submitBusyLabel : void 0,
        onClick: () => onConfirm()
      },
      submitLabel
    )
  );
}
function SessionTransferModal({
  open,
  direction,
  mode,
  setMode,
  activeSpaceId,
  receipt,
  isCloudSession,
  repoPath,
  setRepoPath,
  onBrowseFolder,
  snapshotId,
  setSnapshotId,
  buildCmd,
  setBuildCmd,
  cloudSessionInput,
  setCloudSessionInput,
  bundleIdInput,
  setBundleIdInput,
  advancedOpen,
  setAdvancedOpen,
  busy,
  onClose,
  onConfirm,
  t
}) {
  const isToLocal = direction === "toLocal";
  const liveDesc = isToLocal ? t("transfer.modeLiveToLocalDesc") : t("transfer.modeLiveToCloudDesc");
  const copyDesc = isToLocal ? t("transfer.modeCopyToLocalDesc") : t("transfer.modeCopyToCloudDesc");
  const missingSpace = !activeSpaceId;
  const needsSourceId = mode === "copy" && isToLocal && !isCloudSession;
  const repoLabel = mode === "copy" ? t("bundle.targetWorkspace") : t("transfer.repoFolderLabel");
  const { labelKey, busyKey } = resolveTransferSubmitCopy(mode, isToLocal);
  const submitDisabled = busy || missingSpace || !hasTransferSource({
    mode,
    isToLocal,
    repoPath,
    snapshotId,
    needsSourceId,
    cloudSessionInput,
    bundleIdInput
  });
  return h13(
    import_dsh_client_ui_primitives8.Modal,
    {
      open,
      className: "dshc-transferModal",
      contentClassName: "dshc-transferContent",
      onClose: () => {
        if (!busy) onClose();
      },
      title: isToLocal ? t("transfer.titleToLocal") : t("transfer.titleToCloud"),
      closeLabel: t("common.close"),
      footer: renderTransferModalFooter({
        receipt,
        busy,
        submitDisabled,
        submitLabel: t(labelKey),
        submitBusyLabel: t(busyKey),
        onClose,
        onConfirm,
        t
      })
    },
    receipt ? h13(TransferReceipt, { receipt }) : h13(
      "div",
      { className: "dshc-form", "data-session-transfer-modal": "true" },
      missingSpace ? h13(
        "div",
        { className: "dshc-infoBanner dshc-deviceBanner", role: "alert", "data-transfer-no-space": "true" },
        t("transfer.noSpaceWarning")
      ) : null,
      h13(
        "div",
        { className: "dshc-transferModeGrid", role: "radiogroup", "aria-label": t("transfer.modeLabel") },
        h13(TransferModeCard, {
          value: "live",
          selected: mode === "live",
          title: t("transfer.modeLiveTitle"),
          desc: liveDesc,
          busy,
          onSelect: setMode
        }),
        h13(TransferModeCard, {
          value: "copy",
          selected: mode === "copy",
          title: t("transfer.modeCopyTitle"),
          desc: copyDesc,
          busy,
          onSelect: setMode
        })
      ),
      mode === "live" && isToLocal ? h13(TransferField, {
        label: t("handoff.snapshotId"),
        value: snapshotId,
        onChange: setSnapshotId,
        disabled: busy,
        placeholder: t("handoff.snapshotPlaceholder")
      }) : null,
      mode === "copy" && !isToLocal ? null : h13(
        "div",
        { className: "dshc-field" },
        h13("div", { className: "dshc-fieldLabel" }, repoLabel),
        h13(
          "div",
          { className: "dshc-pathFieldRow" },
          h13(import_dsh_client_ui_primitives8.Input, {
            variant: "form",
            className: "dshc-grow",
            value: repoPath,
            disabled: busy,
            onChange: (e) => setRepoPath(readInputValue(e)),
            placeholder: t("transfer.repoFolderPlaceholder"),
            "aria-label": repoLabel
          }),
          h13(
            import_dsh_client_ui_primitives8.Button,
            {
              type: "button",
              variant: "ghost",
              size: "sm",
              "data-transfer-browse": "true",
              disabled: busy,
              onClick: () => onBrowseFolder()
            },
            t("transfer.browse")
          )
        )
      ),
      isToLocal ? h13(
        SafeDisclosureRow2,
        {
          title: t(needsSourceId ? "bundle.chooseId" : "transfer.advancedOptions"),
          open: advancedOpen,
          onToggle: () => setAdvancedOpen(!advancedOpen)
        },
        h13(TransferAdvancedFields, {
          mode,
          isToLocal,
          needsSourceId,
          busy,
          buildCmd,
          setBuildCmd,
          cloudSessionInput,
          setCloudSessionInput,
          bundleIdInput,
          setBundleIdInput,
          t
        })
      ) : h13(
        "div",
        { className: "dshc-caption", "data-transfer-hint": mode },
        t(mode === "live" ? "transfer.advancedLiveToCloudHint" : "transfer.advancedCopyToCloudHint")
      )
    )
  );
}

// vendor/dsh-cloud/client-src/cloud-share-workspace-ui.js
var import_cloud_multiplexer6 = __toESM(require_cloud_multiplexer(), 1);
var { decodeCloudId: decodeCloudId5, isPeerVirtualId: isPeerVirtualId2 } = import_cloud_multiplexer6.default;
var h14 = React2.createElement;
var NOOP_UNSUB = () => {
};
function readWorkspaceFromService(wsSvc, workspaceId) {
  const items = wsSvc?.list?.getSnapshot?.()?.items;
  return Array.isArray(items) ? items.find((item) => item?.workspaceId === workspaceId) : void 0;
}
function createWorkspaceRowBadge({ useCloudState, getWorkspaces }) {
  function CloudWorkspaceRowBadgeInner({ workspaceId, workspace, decoded, useWorkspaces, t }) {
    const state = useCloudState();
    const wsSvc = typeof getWorkspaces === "function" ? getWorkspaces() : null;
    const subscribeWs = React2.useCallback((listener) => typeof wsSvc?.list?.subscribe === "function" ? wsSvc.list.subscribe(listener) : NOOP_UNSUB, [wsSvc]);
    const serviceWs = React2.useSyncExternalStore(
      subscribeWs,
      () => readWorkspaceFromService(wsSvc, workspaceId),
      () => void 0
    );
    const hookWs = typeof useWorkspaces === "function" ? useWorkspaces((snap) => snap?.items?.find?.((item) => item?.workspaceId === workspaceId)) : void 0;
    const wsMeta = workspace || hookWs || serviceWs || null;
    const wsPath = typeof wsMeta?.path === "string" ? wsMeta.path.trim() : "";
    const translate = typeof t === "function" ? t : (k) => k;
    const isLivePeer = wsMeta?.shareSource === "live-peer" || isPeerVirtualId2(workspaceId);
    if (isLivePeer) {
      const peer = resolveLivePeerDisplayInfo({
        entityId: workspaceId,
        meta: wsMeta,
        state,
        fallback: translate("cloudShare.unknownPeerDevice")
      });
      const statusLabel = peer.online ? translate("cloudShare.deviceOnline") : translate("cloudShare.deviceOffline");
      const tooltipText2 = [peer.displayName, peer.platform, statusLabel, wsPath].filter(Boolean).join(" \xB7 ");
      return h14(
        "span",
        {
          className: peer.online ? "dshc-wsCloudIcon" : "dshc-wsCloudIcon dshc-wsCloudIconOffline",
          "data-cloud-workspace-badge": "cloud-live-peer",
          role: "img",
          "aria-label": tooltipText2,
          title: tooltipText2
        },
        h14(CloudOutlineIcon, { size: 14 })
      );
    }
    const space = state.spaces?.find((item) => (item.spaceId || item.id) === decoded?.spaceId);
    const baseTitle = translate("badge.cloudSandboxTitle");
    const tooltipText = [baseTitle, space?.name, wsPath].filter(Boolean).join(" \xB7 ");
    return h14(
      "span",
      {
        className: "dshc-wsCloudIcon",
        "data-cloud-workspace-badge": "cloud-sandbox",
        role: "img",
        "aria-label": tooltipText,
        title: tooltipText
      },
      h14(CloudOutlineIcon, { size: 14 })
    );
  }
  return function CloudWorkspaceRowBadge({ workspaceId, workspace, isMergedMultiHost, isRemoteOnly, useWorkspaces, t }) {
    if (!workspaceId) return null;
    if (isMergedMultiHost && !isRemoteOnly) return null;
    const decoded = decodeCloudId5(workspaceId);
    if (!decoded) return null;
    return h14(CloudWorkspaceRowBadgeInner, { workspaceId, workspace, decoded, useWorkspaces, t });
  };
}
function isWorkspaceExcludedFromShare(cloudShare, workspaceId, resolvedPath) {
  const excludedIds = Array.isArray(cloudShare?.excludedWorkspaceIds) ? cloudShare.excludedWorkspaceIds : [];
  if (excludedIds.includes(workspaceId)) return true;
  if (!resolvedPath) return false;
  const excludedPaths = Array.isArray(cloudShare?.excludedWorkspaceRealpaths) ? cloudShare.excludedWorkspaceRealpaths : [];
  return excludedPaths.includes(resolvedPath);
}
function createCloudWorkspaceMenuContribution({ cloudStore, getWorkspaces, controller, observeLocale, t }) {
  return {
    id: "dsh-cloud.workspace-share-exclusion",
    target: "workspace",
    order: 520,
    observe: () => [
      cloudStore,
      ...observeLocale && typeof observeLocale.subscribe === "function" ? [observeLocale] : []
    ],
    resolve: ({ workspaceId, path }) => {
      const state = cloudStore.getSnapshot();
      const canShow = cloudStore.isAvailable() && state.signedIn && state.cloudShare?.enabled;
      if (!canShow || !workspaceId || decodeCloudId5(workspaceId)) return [];
      const wsSvc = typeof getWorkspaces === "function" ? getWorkspaces() : null;
      const wsSnap = readWorkspaceFromService(wsSvc, workspaceId);
      const resolvedPath = String(path || wsSnap?.path || "").trim();
      const isExcluded = isWorkspaceExcludedFromShare(state.cloudShare, workspaceId, resolvedPath);
      return [
        {
          id: isExcluded ? "cloud-share-restore-workspace" : "cloud-share-exclude-workspace",
          label: t(isExcluded ? "cloudShare.restoreWorkspace" : "cloudShare.excludeWorkspace"),
          icon: { key: "dsh-cloud.cloud" },
          separatorBefore: true,
          run: async () => {
            const payload = {
              kind: "workspace",
              workspaceId,
              ...resolvedPath ? { path: resolvedPath } : {},
              excluded: !isExcluded
            };
            const res = await cloudStore.cloudShareSetExclusion?.(payload);
            if (res?.ok !== false && typeof controller?.notify === "function") {
              controller.notify("ok", t(isExcluded ? "cloudShare.restoreWorkspaceDone" : "cloudShare.excludeWorkspaceDone"));
            }
          }
        }
      ];
    }
  };
}
function readUiSessionCurrentId(current) {
  if (!current || typeof current !== "object") return "";
  if (typeof current.key === "string" && current.key.trim()) return current.key.trim();
  const propId = current.props?.sessionId;
  return typeof propId === "string" && propId.trim() ? propId.trim() : "";
}
function isRetainedInMainView(sessionsSvc, id) {
  if (!id || !sessionsSvc) return false;
  if (typeof sessionsSvc.retainInfo === "function") {
    const info = sessionsSvc.retainInfo(id)?.getSnapshot?.();
    if (info && typeof info === "object") return Number(info.retainedBy?.mainView || 0) > 0;
  }
  if (typeof sessionsSvc.binding === "function") return Boolean(sessionsSvc.binding(id)?.session);
  if (typeof sessionsSvc.get === "function") return Boolean(sessionsSvc.get(id));
  return false;
}
function readDomMainSessionId() {
  if (typeof document === "undefined" || typeof document.querySelector !== "function") return "";
  const el = document.querySelector('[data-conversation-content][data-conversation-variant="main"][data-conversation-session]') || document.querySelector("[data-conversation-session]");
  const attr = el?.getAttribute?.("data-conversation-session");
  return typeof attr === "string" && attr.trim() ? attr.trim() : "";
}
function resolveActiveMainSessionId(sessionsSvc, panelSessionId, uiSessionCurrent, rememberedSessionId = "") {
  if (typeof panelSessionId === "string" && panelSessionId.trim()) return panelSessionId.trim();
  const currentId = readUiSessionCurrentId(uiSessionCurrent);
  if (currentId) return currentId;
  const byId = sessionsSvc?.list?.getSnapshot?.()?.byId;
  if (byId && typeof byId === "object") {
    for (const [id, row] of Object.entries(byId)) {
      if (row && typeof row === "object" && Number(row.retainedBy?.mainView || 0) > 0) return id;
    }
  }
  if (rememberedSessionId && isRetainedInMainView(sessionsSvc, rememberedSessionId)) {
    return rememberedSessionId;
  }
  return readDomMainSessionId();
}
function resolveSessionFace(sessionsSvc, uiSessionCurrent, sessionId) {
  if (!sessionId) return null;
  if (readUiSessionCurrentId(uiSessionCurrent) === sessionId && uiSessionCurrent?.hooks?.session) {
    return uiSessionCurrent.hooks.session;
  }
  if (typeof sessionsSvc?.binding === "function") {
    const bound = sessionsSvc.binding(sessionId)?.session;
    if (bound) return bound;
  }
  if (typeof sessionsSvc?.get === "function") {
    return sessionsSvc.get(sessionId) || null;
  }
  return null;
}
function measureOfflineBannerPosition() {
  if (typeof window === "undefined" || typeof document === "undefined" || typeof document.querySelector !== "function") {
    return null;
  }
  const centerEl = document.querySelector('[data-dsh-frame-region="center"]');
  const composerEl = document.querySelector("[data-composer-seat]");
  const centerRect = centerEl?.getBoundingClientRect?.();
  const composerRect = composerEl?.getBoundingClientRect?.();
  if (!centerRect || centerRect.width <= 0) return null;
  const left = Math.round(centerRect.left + centerRect.width / 2);
  if (composerRect && composerRect.height > 0 && composerRect.top > 0) {
    const bottom = Math.max(24, Math.round(window.innerHeight - composerRect.top + 8));
    return { left: `${left}px`, bottom: `${bottom}px` };
  }
  return { left: `${left}px` };
}
function useOfflineBannerStyle(visible) {
  const [style, setStyle] = React2.useState(
    /** @type {Record<string, string> | undefined} */
    void 0
  );
  React2.useEffect(() => {
    if (!visible || typeof window === "undefined" || typeof document === "undefined") {
      setStyle(void 0);
      return void 0;
    }
    const update = () => {
      const next = measureOfflineBannerPosition();
      setStyle((prev) => {
        if (!next) return prev ? void 0 : prev;
        if (prev && prev.left === next.left && prev.bottom === next.bottom) return prev;
        return next;
      });
    };
    update();
    window.addEventListener("resize", update);
    let observer = null;
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(update);
      const centerEl = document.querySelector('[data-dsh-frame-region="center"]');
      const composerEl = document.querySelector("[data-composer-seat]");
      if (centerEl) observer.observe(centerEl);
      if (composerEl) observer.observe(composerEl);
    }
    return () => {
      window.removeEventListener("resize", update);
      observer?.disconnect();
    };
  }, [visible]);
  return style;
}
function useOptionalStoreSnapshot(store) {
  const subscribe = React2.useCallback((listener) => typeof store?.subscribe === "function" ? store.subscribe(listener) : NOOP_UNSUB, [store]);
  return React2.useSyncExternalStore(
    subscribe,
    () => typeof store?.getSnapshot === "function" ? store.getSnapshot() : null,
    () => null
  );
}
function isOfflineSessionSnapshot(sessionSnap) {
  return Boolean(
    sessionSnap && (sessionSnap.openState === "error" || sessionSnap.removed) && sessionSnap.openError?.code === "peer/offline"
  );
}
function resolveOfflineBannerDevice({ activeSessionId, listSnap, sessionSnap, cloudState, translate }) {
  const rawDetails = sessionSnap?.openError?.details;
  const errDetails = rawDetails && typeof rawDetails === "object" ? rawDetails : null;
  const sessionMeta = activeSessionId && listSnap?.byId?.[activeSessionId] || errDetails || null;
  return resolveLivePeerDisplayInfo({
    entityId: activeSessionId,
    meta: sessionMeta,
    state: cloudState,
    fallback: translate("cloudShare.unknownPeerDevice")
  }).displayName;
}
function readCloudAccountKey(cloudState) {
  const signedFlag = cloudState?.signedIn ? "1" : "0";
  const origin = cloudState?.serverOrigin || "";
  const uid = cloudState?.user?.id || cloudState?.user?.userId || "";
  return `${signedFlag}|${origin}|${uid}`;
}
function syncRememberedMainSession({ rememberedRef, accountKeyRef, cloudState, activeSessionId, sessionsSvc }) {
  const nextKey = readCloudAccountKey(cloudState);
  if (accountKeyRef.current && accountKeyRef.current !== nextKey) {
    rememberedRef.current = "";
  }
  accountKeyRef.current = nextKey;
  if (activeSessionId) {
    rememberedRef.current = !cloudState?.signedIn && activeSessionId.startsWith("cloud:") ? "" : activeSessionId;
  } else if (rememberedRef.current && !isRetainedInMainView(sessionsSvc, rememberedRef.current)) {
    rememberedRef.current = "";
  }
}
function PeerOfflineOverlayBanner({ sessionsSvc, uiSessionSvc, layoutSvc, panelSessionId, cloudState, translate }) {
  const rememberedMainIdRef = React2.useRef("");
  const lastAccountKeyRef = React2.useRef("");
  const nextAccountKey = readCloudAccountKey(cloudState);
  if (lastAccountKeyRef.current && lastAccountKeyRef.current !== nextAccountKey) {
    rememberedMainIdRef.current = "";
  }
  const listSnap = useOptionalStoreSnapshot(sessionsSvc?.list);
  const uiSessionCurrent = useOptionalStoreSnapshot(uiSessionSvc?.adapter?.current);
  const panelInfoSnap = useOptionalStoreSnapshot(layoutSvc?.panelInfo);
  const activeSessionId = resolveActiveMainSessionId(
    sessionsSvc,
    panelSessionId,
    uiSessionCurrent,
    rememberedMainIdRef.current
  );
  syncRememberedMainSession({
    rememberedRef: rememberedMainIdRef,
    accountKeyRef: lastAccountKeyRef,
    cloudState,
    activeSessionId,
    sessionsSvc
  });
  const sessionFace = resolveSessionFace(sessionsSvc, uiSessionCurrent, activeSessionId);
  const sessionSnap = useOptionalStoreSnapshot(sessionFace);
  const signedOutCloud = !cloudState?.signedIn && activeSessionId.startsWith("cloud:");
  const isOffline = !(panelInfoSnap && panelInfoSnap.activePanelId != null) && !signedOutCloud && isOfflineSessionSnapshot(sessionSnap);
  const bannerStyle = useOfflineBannerStyle(isOffline);
  if (!isOffline) return null;
  const device = resolveOfflineBannerDevice({ activeSessionId, listSnap, sessionSnap, cloudState, translate });
  return h14(
    "div",
    {
      className: "dshc-peerOfflineBanner",
      "data-cloud-peer-offline-banner": "true",
      "data-session-id": activeSessionId || void 0,
      role: "status",
      "aria-live": "polite",
      ...bannerStyle ? { style: bannerStyle } : {}
    },
    h14(CloudOutlineIcon, { size: 14 }),
    h14("span", { className: "dshc-peerOfflineText" }, translate("cloudShare.peerOfflineBanner", { device }))
  );
}
function buildTransferModalProps({ transfer, receipt, activeSpaceId, isBusy, sessionController, onBrowseFolder, translate }) {
  return {
    open: Boolean(transfer),
    receipt,
    direction: transfer ? transfer.direction : "toCloud",
    mode: transfer ? transfer.mode : "live",
    setMode: (nextMode) => sessionController.patchTransfer({ mode: nextMode }),
    activeSpaceId,
    isCloudSession: Boolean(transfer && transfer.decoded),
    repoPath: transfer ? transfer.repoPath : "",
    setRepoPath: (v) => sessionController.patchTransfer({ repoPath: v }),
    onBrowseFolder,
    snapshotId: transfer ? transfer.snapshotId : "",
    setSnapshotId: (v) => sessionController.patchTransfer({ snapshotId: v }),
    buildCmd: transfer ? transfer.buildCmd : "",
    setBuildCmd: (v) => sessionController.patchTransfer({ buildCmd: v }),
    cloudSessionInput: transfer ? transfer.cloudSessionInput : "",
    setCloudSessionInput: (v) => sessionController.patchTransfer({ cloudSessionInput: v }),
    bundleIdInput: transfer ? transfer.bundleIdInput : "",
    setBundleIdInput: (v) => sessionController.patchTransfer({ bundleIdInput: v }),
    advancedOpen: Boolean(transfer && transfer.advancedOpen),
    setAdvancedOpen: (next) => sessionController.patchTransfer({ advancedOpen: Boolean(next) }),
    busy: isBusy,
    onClose: () => sessionController.closeTransfer(),
    onConfirm: () => sessionController.submitTransfer(),
    t: translate
  };
}
function createCloudSessionOverlayHost({ useCloudState, sessionController, getUiWorkspace, getSessions, getUiSession, getLayout }) {
  return function CloudSessionOverlayHost({ t, usePanelInfo }) {
    const cloudState = useCloudState();
    const ui = React2.useSyncExternalStore(sessionController.subscribe, sessionController.getSnapshot, sessionController.getSnapshot);
    const panelSessionId = typeof usePanelInfo === "function" ? usePanelInfo((p) => p?.mainView?.kind === "session" ? p.mainView.sessionId : "") : "";
    const sessionsSvc = typeof getSessions === "function" ? getSessions() : null;
    const uiSessionSvc = typeof getUiSession === "function" ? getUiSession() : null;
    const layoutSvc = typeof getLayout === "function" ? getLayout() : null;
    const translate = typeof t === "function" ? t : (k) => k;
    const isBusy = Boolean(cloudState.busy || ui.busy);
    const transfer = ui.transfer;
    const activeSpaceId = transfer && transfer.spaceId || cloudState.activeSpaceId || "";
    const handleBrowseFolder = async () => {
      try {
        const chosen = await pickDirectoryPath(typeof getUiWorkspace === "function" ? getUiWorkspace() : null);
        if (chosen) sessionController.patchTransfer({ repoPath: chosen });
      } catch {
      }
    };
    return h14(
      React2.Fragment,
      null,
      h14(PeerOfflineOverlayBanner, { sessionsSvc, uiSessionSvc, layoutSvc, panelSessionId, cloudState, translate }),
      ui.toast ? h14(SafeToast, {
        key: `cloud-session-toast:${ui.toast.id}`,
        text: ui.toast.text,
        tone: ui.toast.kind === "error" ? "error" : ui.toast.kind === "warning" ? "warning" : "success",
        holdMs: ui.toast.kind === "error" ? 5500 : 4e3,
        onDone: () => sessionController.dismissToast()
      }) : null,
      h14(SessionTransferModal, buildTransferModalProps({
        transfer,
        receipt: ui.receipt,
        activeSpaceId,
        isBusy,
        sessionController,
        onBrowseFolder: () => {
          void handleBrowseFolder();
        },
        translate
      }))
    );
  };
}

// vendor/dsh-cloud/client-src/hybrid-session-controller.js
var import_cloud_multiplexer7 = __toESM(require_cloud_multiplexer(), 1);
var { decodeCloudId: decodeCloudId6, encodeCloudId: encodeCloudId2, isPeerVirtualId: isPeerVirtualId3 } = import_cloud_multiplexer7.default;
var h15 = React14.createElement;
function resolveSessionBadgeKind(sessionId, state, sessionMeta) {
  const decoded = decodeCloudId6(sessionId);
  if (!decoded) return null;
  if (sessionMeta?.shareSource === "live-peer" || isPeerVirtualId3(sessionId)) {
    return "cloud-live-peer";
  }
  const reported = reportedTarget(sessionMeta);
  const mode = reported.mode === "cloud-unconfirmed" ? state.sessionTargets?.[sessionId] : reported.mode;
  if (mode === "cloud-sandbox") return "cloud-sandbox";
  if (mode !== "cloud-local-target") return "cloud-unconfirmed";
  const deviceId = reported.deviceId || state.sessionTargetMeta?.[sessionId]?.deviceId;
  if (!deviceId) return "cloud-unconfirmed";
  return deviceId === state.deviceState?.deviceId ? "cloud-local" : "cloud-device";
}
function createSessionRowBadge({ useCloudState, tab = false }) {
  function location({ kind, label, detail = "", fallbackTitle = label, offline = false }) {
    const title = detail && detail !== label ? `${label} \xB7 ${detail}` : fallbackTitle;
    const Icon = kind === "ssh" ? ServerIcon : kind === "local" ? LaptopIcon : CloudOutlineIcon;
    const className = tab ? "dshc-tabLocation" : offline ? "dshc-sessionCloudIcon dshc-sessionCloudIconOffline" : "dshc-sessionCloudIcon";
    return h15("span", {
      className,
      "data-cloud-badge": kind,
      role: "img",
      "aria-label": title,
      title
    }, h15(Icon, { size: tab ? 16 : 13 }));
  }
  function CloudSessionRowBadgeInner({ sessionId, useSessions, t }) {
    const state = useCloudState();
    const sessionMeta = typeof useSessions === "function" ? useSessions((s) => s?.byId?.[sessionId]) : void 0;
    const kind = resolveSessionBadgeKind(sessionId, state, sessionMeta);
    if (!kind) return null;
    if (kind === "cloud-unconfirmed") {
      return location({ kind, label: t("badge.unconfirmed"), detail: t("machine.needsReview") });
    }
    const decoded = decodeCloudId6(sessionId);
    if (kind === "cloud-live-peer") {
      const peer = resolveLivePeerDisplayInfo({
        entityId: sessionId,
        meta: sessionMeta,
        state,
        fallback: t("cloudShare.unknownPeerDevice")
      });
      const statusLabel = peer.online ? t("cloudShare.deviceOnline") : t("cloudShare.deviceOffline");
      const tooltip = [peer.displayName, peer.platform, statusLabel].filter(Boolean).join(" \xB7 ");
      return location({ kind, label: tooltip, fallbackTitle: tooltip, offline: !peer.online });
    }
    if (kind === "cloud-sandbox") {
      const space = state.spaces?.find((item) => (item.spaceId || item.id) === decoded?.spaceId);
      const baseTitle = t("badge.cloudSandboxTitle");
      return location({ kind, label: baseTitle, detail: space?.name || "", fallbackTitle: baseTitle });
    }
    const env = resolveConversationEnvironment({
      sessionId,
      activeSessionDecoded: decoded,
      sessionMeta,
      state,
      badgeKind: kind,
      localHostname: readDesktopHostname() || t("machine.cloudLocalFiles"),
      sshHost: "",
      t
    });
    const label = kind === "cloud-local" ? t("badge.cloudLocal") : t("badge.cloudDevice");
    return location({ kind, label, detail: env.triggerLabel });
  }
  function LocalSessionRowBadge({ sessionId, useSessions, t }) {
    const cwd = useSessions?.((s) => s?.byId?.[sessionId]?.cwd);
    const sshHost = useSessionSshHost(cwd);
    if (sshHost) return location({ kind: "ssh", label: t("machine.sshLabel"), detail: sshHost });
    return null;
  }
  function LocalSessionTabBadge({ sessionId, useSessions, t }) {
    const cwd = useSessions?.((s) => s?.byId?.[sessionId]?.cwd);
    const remote = React14.useSyncExternalStore(remoteHostRegistry.subscribe, remoteHostRegistry.getSnapshot, remoteHostRegistry.getSnapshot);
    const sshHost = useSessionSshHost(cwd);
    if (sshHost) return location({ kind: "ssh", label: t("machine.sshLabel"), detail: sshHost });
    return location({ kind: "local", label: t("badge.local"), detail: readDesktopHostname() || remote.presentHostName });
  }
  return function CloudSessionRowBadge({ sessionId, useSessions, t }) {
    if (!sessionId) return null;
    if (!decodeCloudId6(sessionId)) {
      return h15(tab ? LocalSessionTabBadge : LocalSessionRowBadge, { sessionId, useSessions, t });
    }
    return h15(CloudSessionRowBadgeInner, { sessionId, useSessions, t });
  };
}
function resolveSpaceIdFor(cloudStore, decoded, fallback = "") {
  return decoded?.spaceId || cloudStore.getSnapshot()?.activeSpaceId || fallback || "";
}
function buildHandoffCall(cloudStore, modal, activeSpaceId, trimmedPath) {
  const targetSessionId = modal.decoded ? modal.decoded.rawId : modal.sessionId;
  if (modal.direction === "toLocal") {
    const buildCmd = modal.buildCmd.trim();
    return cloudStore.handoffToLocal({
      spaceId: activeSpaceId,
      sessionId: targetSessionId,
      snapshotId: modal.snapshotId.trim(),
      targetRepoPath: trimmedPath,
      ...buildCmd ? { runBuildCommand: buildCmd } : {}
    });
  }
  return cloudStore.handoffToCloud({
    spaceId: activeSpaceId,
    sessionId: targetSessionId,
    sourceRepoPath: trimmedPath
  });
}
function handoffError(response, t) {
  if (response?.stale) return t("transfer.changed");
  const detail = response?.raw || response;
  const code = detail?.code || detail?.error?.code;
  if (code === "HANDOFF_TARGET_MODIFIED") return t("handoff.conflict");
  if (code === "CLOUD_SESSION_CHANGED") return t("transfer.changed");
  return response?.error || response?.message || t("handoff.failed");
}
function handoffReceipt(data, local, path, t) {
  if (local) {
    if (data.applied !== true) return null;
    const buildFailed = data.buildResult && data.buildResult.exitCode !== 0;
    return { text: t(buildFailed ? "handoff.buildFailed" : "handoff.applied", { path }) };
  }
  if (typeof data.handoffId !== "string" || !data.handoffId.trim()) return null;
  return { text: t("handoff.success"), id: data.handoffId, label: t("handoff.snapshotId") };
}
function resolveExportRequest(cloudStore, snapshot, opts, getSessions) {
  const modal = opts.sessionId ? null : snapshot.transfer;
  const sessionId = opts.sessionId ?? modal?.sessionId ?? "";
  const decoded = sessionId ? decodeCloudId6(sessionId) : modal?.decoded;
  const activeSpaceId = resolveSpaceIdFor(cloudStore, decoded, modal?.spaceId);
  if (!activeSpaceId || !sessionId) return null;
  const sessionsSvc = opts.sessionsSvc || (typeof getSessions === "function" ? getSessions() : null);
  const cwdPath = typeof opts.cwd === "string" ? opts.cwd : "";
  const workspacePath = String(opts.workspacePath ?? modal?.repoPath ?? cwdPath).trim();
  const title = String(opts.title ?? modal?.title ?? readSessionTitle(sessionsSvc, sessionId)).trim();
  const sessionMeta = opts.sessionMeta ?? readSessionMeta(sessionsSvc, sessionId);
  return { sessionId, activeSpaceId, workspacePath, title, sessionMeta };
}
function resolveImportRequest(cloudStore, snapshot, opts) {
  const modal = opts.sessionId ? null : snapshot.transfer;
  const sessionId = opts.sessionId ?? modal?.sessionId ?? "";
  const decoded = sessionId ? decodeCloudId6(sessionId) : modal?.decoded;
  const activeSpaceId = resolveSpaceIdFor(cloudStore, decoded, modal?.spaceId);
  const defaultCloudId = decoded ? decoded.rawId : "";
  const cloudSessionInput = String(opts.cloudSessionInput ?? modal?.cloudSessionInput ?? defaultCloudId);
  const bundleIdInput = String(opts.bundleIdInput ?? modal?.bundleIdInput ?? "");
  const workspaceInput = String(opts.workspaceInput ?? modal?.repoPath ?? "");
  return buildImportPayload({ decoded, activeSpaceId, cloudSessionInput, bundleIdInput, workspaceInput, cwd: opts.cwd });
}
function unwrapBridgeData(res) {
  return res?.result && typeof res.result === "object" ? res.result : res || {};
}
function createCloudSessionController({ cloudStore, translate, getSessions, getUiWorkspace, getWorkspaces }) {
  const tFn = typeof translate === "function" ? translate : (k) => k;
  let seq = 0;
  let snapshot = {
    transfer: (
      /** @type {{ direction: 'toLocal' | 'toCloud', mode: 'live' | 'copy', context: ReturnType<typeof authContextOf>, sessionId: string, decoded: any, spaceId: string, repoPath: string, title: string, snapshotId: string, buildCmd: string, cloudSessionInput: string, bundleIdInput: string, advancedOpen: boolean } | null} */
      null
    ),
    busy: false,
    switchingSessionId: (
      /** @type {string | null} */
      null
    ),
    switchingDirection: (
      /** @type {'toCloud' | 'toLocal' | null} */
      null
    ),
    pendingSwitch: (
      /** @type {{ operationId: string, spaceId: string, sessionId: string, direction: 'toCloud' | 'toLocal', resourceKind: 'session' | 'bot', resourceId: string } | null} */
      null
    ),
    receipt: null,
    toast: (
      /** @type {{ id: number, kind: 'ok' | 'warning' | 'error', text: string, source: 'bundle' | 'handoff' } | null} */
      null
    )
  };
  const listeners = /* @__PURE__ */ new Set();
  const emit = () => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
      }
    }
  };
  const setSnapshot = (patch) => {
    snapshot = typeof patch === "function" ? patch(snapshot) : { ...snapshot, ...patch };
    emit();
  };
  const openTransfer = ({ direction, mode = "copy", sessionId, cwd, title = "" }) => {
    if (snapshot.busy) return;
    const decoded = decodeCloudId6(sessionId);
    const resolvedDirection = direction || (decoded ? "toLocal" : "toCloud");
    setSnapshot({
      receipt: null,
      toast: null,
      transfer: {
        context: authContextOf(cloudStore.getSnapshot()),
        direction: resolvedDirection,
        mode,
        sessionId,
        decoded,
        spaceId: resolveSpaceIdFor(cloudStore, decoded),
        repoPath: !decoded && typeof cwd === "string" ? cwd : "",
        title: typeof title === "string" ? title : "",
        snapshotId: "",
        buildCmd: "",
        cloudSessionInput: decoded ? decoded.rawId : "",
        bundleIdInput: "",
        advancedOpen: resolvedDirection === "toLocal" && !decoded
      }
    });
  };
  const patchTransfer = (patch) => {
    setSnapshot((prev) => prev.transfer ? { ...prev, transfer: { ...prev.transfer, ...patch } } : prev);
  };
  const closeTransfer = () => {
    if (!snapshot.busy) setSnapshot({ transfer: null, receipt: null });
  };
  const fail = (source, text) => {
    setSnapshot({
      busy: false,
      switchingSessionId: null,
      switchingDirection: null,
      pendingSwitch: null,
      toast: { id: ++seq, kind: "error", text, source }
    });
  };
  const begin = (spaceId, source) => {
    if (snapshot.busy || snapshot.receipt) return false;
    const before = snapshot.transfer?.context;
    const current = authContextOf(cloudStore.getSnapshot());
    if (before && !sameAuthContext(before, current, { checkSpace: Boolean(before.activeSpaceId) }) || current.activeSpaceId && current.activeSpaceId !== spaceId) {
      fail(source, tFn("transfer.changed"));
      return false;
    }
    setSnapshot({ busy: true, toast: null });
    return true;
  };
  const beginDirect = (spaceId, sessionId, direction = "toCloud") => {
    if (snapshot.busy || snapshot.pendingSwitch) return false;
    const current = authContextOf(cloudStore.getSnapshot());
    if (current.activeSpaceId && current.activeSpaceId !== spaceId) {
      fail("bundle", tFn("transfer.changed"));
      return false;
    }
    setSnapshot({
      busy: true,
      switchingSessionId: sessionId,
      switchingDirection: direction,
      pendingSwitch: null,
      toast: null
    });
    return true;
  };
  const markConfirming = (info) => {
    setSnapshot({
      busy: false,
      switchingSessionId: null,
      switchingDirection: info.direction,
      pendingSwitch: {
        operationId: info.operationId,
        spaceId: info.spaceId,
        sessionId: info.sessionId,
        direction: info.direction,
        resourceKind: info.resourceKind,
        resourceId: info.resourceId
      },
      toast: { id: ++seq, kind: "warning", text: info.text, source: "bundle" }
    });
  };
  const finishDirect = (text, meta = {}) => {
    setSnapshot({
      busy: false,
      switchingSessionId: null,
      switchingDirection: null,
      pendingSwitch: null,
      toast: { id: ++seq, kind: meta.openFailed ? "warning" : "ok", text, source: "bundle" }
    });
  };
  const resolveActiveServices = (opts = {}) => ({
    sessionsSvc: opts.sessionsSvc || (typeof getSessions === "function" ? getSessions() : null),
    uiWorkspaceSvc: opts.uiWorkspaceSvc || (typeof getUiWorkspace === "function" ? getUiWorkspace() : null),
    workspacesSvc: opts.workspacesSvc || (typeof getWorkspaces === "function" ? getWorkspaces() : null)
  });
  const switchToCloud = async (opts = {}) => performDirectSwitchToCloud({
    cloudStore,
    sessionId: String(opts.sessionId || "").trim(),
    botId: typeof opts.botId === "string" ? opts.botId : "",
    cwd: typeof opts.cwd === "string" ? opts.cwd : "",
    title: typeof opts.title === "string" ? opts.title : "",
    sessionMeta: opts.sessionMeta,
    ...resolveActiveServices(opts),
    beginDirect,
    markConfirming,
    finishDirect,
    failDirect: (text) => fail("bundle", text),
    t: tFn
  });
  const switchToLocal = async (opts = {}) => performDirectSwitchToLocal({
    cloudStore,
    sessionId: String(opts.sessionId || "").trim(),
    botId: typeof opts.botId === "string" ? opts.botId : "",
    cwd: typeof opts.cwd === "string" ? opts.cwd : "",
    title: typeof opts.title === "string" ? opts.title : "",
    sessionMeta: opts.sessionMeta,
    ...resolveActiveServices(opts),
    beginDirect,
    markConfirming,
    finishDirect,
    failDirect: (text) => fail("bundle", text),
    t: tFn
  });
  const reconcilePendingSwitch = async (opts = {}) => {
    const pending = (
      /** @type {Record<string, any>} */
      snapshot.pendingSwitch || {}
    );
    const operationId = String(opts.operationId || pending.operationId || "").trim();
    if (!operationId) return { ok: false };
    const spaceId = String(opts.spaceId || pending.spaceId || cloudStore.getSnapshot()?.activeSpaceId || "");
    const sessionId = pending.sessionId || "";
    return reconcileCloudSwitch({
      operationId,
      spaceId,
      direction: pending.direction || "toCloud",
      sessionId,
      resourceKind: pending.resourceKind || "session",
      resourceId: pending.resourceId || sessionId,
      cloudStore,
      ...resolveActiveServices(opts),
      markConfirming,
      finishDirect,
      failDirect: (text) => fail("bundle", text),
      t: tFn
    });
  };
  const submitHandoff = async () => {
    const modal = snapshot.transfer;
    if (!modal) return;
    const trimmedPath = modal.repoPath.trim();
    const local = modal.direction === "toLocal";
    const space = modal.spaceId || resolveSpaceIdFor(cloudStore, modal.decoded);
    if (!trimmedPath || !space || local && !modal.snapshotId.trim() || !begin(space, "handoff")) return;
    try {
      const res = await buildHandoffCall(cloudStore, modal, space, trimmedPath);
      const data = unwrapBridgeData(res);
      const receipt = res?.ok === false || data.ok === false ? null : handoffReceipt(data, local, trimmedPath, tFn);
      if (receipt) setSnapshot({ busy: false, receipt });
      else fail("handoff", handoffError(res, tFn));
    } catch (err) {
      fail("handoff", handoffError(err, tFn));
    }
  };
  function recordExportedSessionTarget(cloudStore2, spaceId, sessionId, data) {
    if (typeof sessionId !== "string" || !sessionId.trim() || !spaceId) return;
    const virtualId = decodeCloudId6(sessionId) ? sessionId : encodeCloudId2(spaceId, sessionId.trim());
    const target = resolveExportTargetMeta(data, spaceId);
    cloudStore2.recordSessionTarget?.(virtualId, target.mode, { spaceId: target.spaceId, deviceId: target.deviceId });
  }
  function formatBundleError(res, tFn2) {
    if (res.stale) return tFn2("transfer.changed");
    return res.error ? tFn2("bundle.failed", { error: res.error }) : tFn2("bundle.unconfirmed");
  }
  function resolveCopyResultId(exporting, data) {
    const sessionId = exporting ? data.cloudSessionId || data.sessionId : data.localSessionId || data.sessionId;
    const id = sessionId || exporting && data.bundleId;
    return { sessionId, id };
  }
  async function copySession(method, payload) {
    if (!begin(payload.spaceId, "bundle")) return;
    const res = await invokeBundleBridge(cloudStore, method, payload);
    const data = unwrapBridgeData(res);
    const exporting = method === "exportSessionToCloud";
    const { sessionId, id } = resolveCopyResultId(exporting, data);
    if (res.ok === false || data.ok === false || typeof id !== "string" || !id.trim() || id === payload.sessionId) {
      fail("bundle", formatBundleError(res, tFn));
      return;
    }
    if (exporting) recordExportedSessionTarget(cloudStore, payload.spaceId, sessionId, data);
    const text = tFn(exporting ? "bundle.exportSuccess" : "bundle.importSuccess", { id });
    setSnapshot({
      busy: false,
      ...exporting && snapshot.transfer ? { receipt: { text: tFn("bundle.saved"), id, label: tFn(sessionId ? "bundle.sessionId" : "bundle.copyId") } } : { transfer: null },
      toast: { id: ++seq, kind: "ok", text, source: "bundle" }
    });
  }
  const runExportBundle = async (opts = {}) => {
    const req = resolveExportRequest(cloudStore, snapshot, opts, getSessions);
    if (!req) return;
    await copySession("exportSessionToCloud", {
      localSessionId: req.sessionId,
      sessionId: req.sessionId,
      spaceId: req.activeSpaceId,
      ...req.workspacePath ? { cwd: req.workspacePath, workspacePath: req.workspacePath } : {},
      ...req.title ? { title: req.title } : {}
    });
  };
  const runImportBundle = async (opts = {}) => {
    const built = resolveImportRequest(cloudStore, snapshot, opts);
    if (built) await copySession("importSessionFromCloud", built.payload);
  };
  const submitTransfer = async () => {
    const modal = snapshot.transfer;
    if (!modal) return;
    if (modal.mode === "live") {
      await submitHandoff();
      return;
    }
    if (modal.direction === "toLocal") {
      await runImportBundle();
      return;
    }
    await runExportBundle();
  };
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    openTransfer,
    patchTransfer,
    closeTransfer,
    submitTransfer,
    switchToCloud,
    switchToLocal,
    reconcilePendingSwitch,
    openHandoff({ mode, sessionId, cwd }) {
      openTransfer({ direction: mode, mode: "live", sessionId, cwd });
    },
    patchHandoff: patchTransfer,
    closeHandoff: closeTransfer,
    openBundlePanel({ sessionId, cwd }) {
      const decoded = decodeCloudId6(sessionId);
      openTransfer({ direction: decoded ? "toLocal" : "toCloud", mode: "copy", sessionId, cwd });
    },
    patchBundle(patch) {
      const next = { ...patch };
      if ("workspaceInput" in next) {
        next.repoPath = next.workspaceInput;
        delete next.workspaceInput;
      }
      patchTransfer(next);
    },
    closeBundlePanel: closeTransfer,
    dismissToast() {
      setSnapshot({ toast: null });
    },
    resetForAccountChange() {
      setSnapshot({ busy: false, transfer: null, receipt: null, toast: null });
    },
    notify(kind, text) {
      if (!text) return;
      setSnapshot({ toast: { id: ++seq, kind: kind === "error" ? "error" : kind === "warning" ? "warning" : "ok", text, source: "bundle" } });
    },
    submitHandoff,
    runExportBundle,
    runImportBundle
  };
}
function buildContextMenuChildren({ decoded, sessionId, cwd, title, sessionMeta, sessionsSvc, uiWorkspaceSvc, controller, t }) {
  if (decoded) {
    return [
      {
        id: "switch-to-local",
        label: t("sessionEnv.switchToLocal"),
        run: () => {
          if (typeof controller.switchToLocal === "function") {
            void controller.switchToLocal({ sessionId, cwd, title, sessionMeta, sessionsSvc, uiWorkspaceSvc });
            return;
          }
          controller.openTransfer({ direction: "toLocal", sessionId, cwd });
        }
      },
      {
        id: "transfer-to-local",
        label: t("transfer.moreOptions"),
        run: () => controller.openTransfer({ direction: "toLocal", sessionId, cwd })
      }
    ];
  }
  return [
    {
      id: "switch-to-cloud",
      label: t("sessionEnv.switchToCloud"),
      run: () => {
        if (typeof controller.switchToCloud === "function") {
          void controller.switchToCloud({ sessionId, cwd, title, sessionMeta, sessionsSvc, uiWorkspaceSvc });
          return;
        }
        controller.openTransfer({ direction: "toCloud", sessionId, cwd, title });
      }
    },
    {
      id: "transfer-to-cloud",
      label: t("transfer.moreOptions"),
      run: () => controller.openTransfer({ direction: "toCloud", sessionId, cwd, title })
    },
    {
      id: "transfer-from-cloud",
      label: t("sessionEnv.moveToLocal"),
      run: () => controller.openTransfer({ direction: "toLocal", sessionId, cwd })
    }
  ];
}
function createCloudSessionMenuContribution({ target, cloudStore, controller, getSessions, getUiWorkspace, observeLocale, t }) {
  return {
    id: "dsh-cloud.session-actions",
    target,
    order: 520,
    observe: () => [
      cloudStore,
      ...observeLocale && typeof observeLocale.subscribe === "function" ? [observeLocale] : []
    ],
    resolve: ({ sessionId }) => {
      const state = cloudStore.getSnapshot();
      if (!cloudStore.isAvailable() || !state.signedIn || !sessionId) return [];
      const sessionsSvc = typeof getSessions === "function" ? getSessions() : null;
      const sessionMeta = readSessionMeta(sessionsSvc, sessionId);
      const decoded = decodeCloudId6(sessionId);
      const cwd = readSessionDirectory(sessionsSvc, sessionId);
      const title = readSessionTitle(sessionsSvc, sessionId);
      const uiWorkspaceSvc = typeof getUiWorkspace === "function" ? getUiWorkspace() : null;
      return [
        {
          id: "cloud-group",
          label: t("contextMenu.cloudGroup"),
          icon: { key: "dsh-cloud.cloud" },
          ...target === "sessionHeader" ? { separatorBefore: true } : {},
          children: buildContextMenuChildren({ decoded, sessionId, cwd, title, sessionMeta, sessionsSvc, uiWorkspaceSvc, controller, t })
        }
      ];
    }
  };
}
function dispatchHeaderMenuAction(itemId, { controller, sessionId, cwd }) {
  if (itemId === "switch-to-local") {
    if (typeof controller.switchToLocal === "function") {
      void controller.switchToLocal({ sessionId, cwd });
      return void 0;
    }
    controller.openTransfer({ direction: "toLocal", sessionId, cwd });
  }
  if (itemId === "transfer-to-local") {
    controller.openTransfer({ direction: "toLocal", sessionId, cwd });
  }
  return void 0;
}
function resolveHeaderController(localHostRef, sessionController, cloudStore, useCloudState, getUiWorkspace, t) {
  if (sessionController) return { controller: sessionController, LocalOverlayHost: null };
  if (!localHostRef.current) {
    const localController = createCloudSessionController({ cloudStore, translate: t });
    localHostRef.current = {
      controller: localController,
      OverlayHost: createCloudSessionOverlayHost({ useCloudState, sessionController: localController, getUiWorkspace })
    };
  }
  return { controller: localHostRef.current.controller, LocalOverlayHost: localHostRef.current.OverlayHost };
}
function createSessionHandoffActions({ cloudStore, useCloudState, sessionController, getUiWorkspace }) {
  function CloudSessionHeaderActionsInner({ sessionId, useSessions, t }) {
    const state = useCloudState();
    const sessionMeta = typeof useSessions === "function" ? useSessions((s) => s?.byId?.[sessionId]) : void 0;
    const cwd = sessionMeta?.presentation?.workingDirectory || sessionMeta?.cwd;
    const localHostRef = React14.useRef(null);
    const { controller, LocalOverlayHost } = resolveHeaderController(localHostRef, sessionController, cloudStore, useCloudState, getUiWorkspace, t);
    const uiSnap = React14.useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
    const [menuOpen, setMenuOpen] = React14.useState(false);
    if (!cloudStore.isAvailable() || !state.signedIn) return null;
    const isBusy = Boolean(state.busy || uiSnap?.busy);
    const kind = resolveSessionBadgeKind(sessionId, state, sessionMeta);
    let triggerLabel = "";
    let ariaLabel = "";
    if (kind === "cloud-live-peer") {
      const peer = resolveLivePeerDisplayInfo({
        entityId: sessionId,
        meta: sessionMeta,
        state,
        fallback: t("cloudShare.unknownPeerDevice")
      });
      triggerLabel = t("badge.cloudPeer", { device: peer.displayName });
      ariaLabel = triggerLabel;
    } else {
      const [label, action] = {
        "cloud-local": ["badge.cloudLocalTitle", "handoff.menuAriaLocal"],
        "cloud-device": ["badge.cloudDeviceTitle", "badge.cloudDeviceTitle"],
        "cloud-sandbox": ["badge.cloudSandboxTitle", "handoff.menuAriaSandbox"],
        "cloud-unconfirmed": ["badge.unconfirmed", "badge.unconfirmed"]
      }[kind || "cloud-unconfirmed"];
      triggerLabel = t(label);
      ariaLabel = t(action);
    }
    const menuItems = [
      { id: "switch-to-local", label: t("sessionEnv.switchToLocal"), disabled: isBusy },
      { id: "transfer-to-local", label: t("transfer.moreOptions"), disabled: isBusy }
    ];
    const trigger = h15(
      "button",
      {
        type: "button",
        className: "dshc-headerMenuTrigger",
        "data-cloud-header-menu": "true",
        "aria-haspopup": "menu",
        "aria-expanded": menuOpen,
        "aria-label": ariaLabel,
        title: triggerLabel,
        disabled: isBusy,
        onPointerDown: (e) => {
          e?.stopPropagation?.();
        },
        onClick: () => setMenuOpen((prev) => !prev)
      },
      h15(CloudOutlineIcon, { size: 14 }),
      h15("span", { className: "dshc-headerMenuLabel" }, triggerLabel),
      h15(ChevronDownIcon)
    );
    return h15(
      "div",
      { className: "dshc-headerActions" },
      h15(import_dsh_client_ui_primitives9.Menu, {
        open: menuOpen,
        side: "bottom",
        align: "start",
        portal: true,
        autoFocus: true,
        anchor: trigger,
        items: menuItems,
        onSelect: (itemId) => {
          setMenuOpen(false);
          return dispatchHeaderMenuAction(itemId, { controller, sessionId, cwd });
        },
        onClose: () => setMenuOpen(false)
      }),
      LocalOverlayHost ? h15(LocalOverlayHost, { t }) : null
    );
  }
  return function CloudSessionHeaderActions({ sessionId, useSessions, t }) {
    const decoded = sessionId ? decodeCloudId6(sessionId) : null;
    if (!decoded) return null;
    if (!cloudStore.isAvailable()) return null;
    return h15(CloudSessionHeaderActionsInner, { sessionId, useSessions, t });
  };
}

// vendor/dsh-cloud/client-src/HeroTargetSelector.js
var import_cloud_multiplexer8 = __toESM(require_cloud_multiplexer(), 1);
var import_device_status9 = __toESM(require_device_status(), 1);
var { Menu: Menu3 } = Primitives12;
var { decodeCloudId: decodeCloudId7 } = import_cloud_multiplexer8.default;
var h16 = React15.createElement;
var noopSub = () => () => {
};
var useNoopSession = () => void 0;
function isPeerOfflineSessionSnap(snap) {
  return Boolean(
    snap && typeof snap === "object" && (snap.openState === "error" || snap.removed) && snap.openError?.code === "peer/offline"
  );
}
function readPeerOfflineErrorDetails(snap) {
  if (!isPeerOfflineSessionSnap(snap)) return null;
  return snap.openError?.details && typeof snap.openError.details === "object" ? snap.openError.details : null;
}
function useSessionPeerOfflineSlice(sessionsSvc, sessionId) {
  const face = sessionId ? sessionsSvc?.binding?.(sessionId)?.session || sessionsSvc?.get?.(sessionId) || null : null;
  const subscribeFace = React15.useCallback(
    (listener) => typeof face?.subscribe === "function" ? face.subscribe(listener) : noopSub(),
    [face]
  );
  const offline = React15.useSyncExternalStore(
    subscribeFace,
    () => isPeerOfflineSessionSnap(face?.getSnapshot?.()),
    () => false
  );
  const details = offline ? readPeerOfflineErrorDetails(face?.getSnapshot?.()) : null;
  return { offline, details };
}
function usePeerOfflineState(sessionsSvc, sessionId, useSession, sessionMeta) {
  const sessionHook = typeof useSession === "function" ? useSession : useNoopSession;
  const hookPeerOffline = Boolean(sessionHook(isPeerOfflineSessionSnap));
  const hookPeerDetails = sessionHook(readPeerOfflineErrorDetails);
  const svcPeerState = useSessionPeerOfflineSlice(sessionsSvc, sessionId);
  return {
    offline: hookPeerOffline || svcPeerState.offline,
    effectiveMeta: sessionMeta || hookPeerDetails || svcPeerState.details || void 0
  };
}
function applyPeerOfflineEnv(env, isActiveConversation, offline, t) {
  if (!isActiveConversation || !offline) return env;
  return { ...env, triggerDotClass: "dshc-machineDot", locationHint: t("machine.offline") };
}
function readErrorMessage(err, fallback) {
  if (err && typeof err === "object" && typeof err.message === "string" && err.message.trim()) {
    return err.message.trim();
  }
  return fallback;
}
function snapshotTargetContext(state) {
  const target = state?.signedIn ? state.executionTarget || "local" : "local";
  const signedFlag = state?.signedIn ? "1" : "0";
  return `${signedFlag}|${state?.serverOrigin || ""}|${state?.user?.id || ""}|${state?.activeSpaceId || ""}|${target}|${String(state?.targetDeviceId || "")}`;
}
function buildOnlineCloudDeviceSubItem(dev, activeTarget, state, t) {
  const devId = String(dev.deviceId || dev.id || "");
  const devLabel = String(dev.name || dev.hostname || devId);
  const reason = targetUnavailable(state, "cloud-local-target", devId);
  const presence = (0, import_device_status9.decodeDevicePresence)(dev);
  const metaText = reason ? t(reason) : presence.busy ? t("account.deviceState.busy") : "";
  const isSelected = activeTarget === "cloud-local-target" && String(state.targetDeviceId || "") === devId;
  const trailing = metaText || isSelected ? h16(
    "span",
    { className: "dshc-menuRowTrailing" },
    metaText ? h16("span", { className: "dshc-menuMeta" }, metaText) : null,
    isSelected ? h16(CheckIcon) : null
  ) : null;
  return {
    id: `cloud-dev:${devId}`,
    icon: h16(LaptopIcon, { size: 16 }),
    disabled: Boolean(reason),
    label: h16(
      "span",
      { className: "dshc-menuRow" },
      h16("span", { className: "dshc-menuRowTitle" }, devLabel),
      trailing
    )
  };
}
function buildOfflineCloudDeviceSubItem(dev, t) {
  const devId = String(dev.deviceId || dev.id || "");
  const devLabel = String(dev.name || dev.hostname || devId);
  const relTime = formatRelativeOfflineTime(readDeviceLastSeenMs(dev), t);
  return {
    id: `cloud-dev:${devId}`,
    icon: h16(LaptopIcon, { size: 16 }),
    disabled: true,
    label: h16(
      "span",
      { className: "dshc-menuRow" },
      h16("span", { className: "dshc-menuRowTitle" }, devLabel),
      relTime ? h16("span", { className: "dshc-menuMeta" }, relTime) : null
    )
  };
}
function buildSshMachineSubItem(machine, remoteStatus, activeSshMachine, t) {
  const mId = String(machine.id);
  const mTitle = String(machine.name || machine.host || mId);
  const portPart = machine.port && Number(machine.port) !== 22 ? `:${machine.port}` : "";
  const userHost = `${machine.username ? `${machine.username}@` : ""}${machine.host || ""}${portPart}`;
  const mSub = userHost || machine.workspace || t("machine.sshFiles");
  const isConnected = Boolean(remoteStatus?.connected && String(remoteStatus.machineId || "") === mId);
  const isSelected = Boolean(activeSshMachine && String(activeSshMachine.id) === mId);
  return {
    id: `ssh:${mId}`,
    icon: h16(ServerIcon, { size: 16 }),
    label: h16(
      "span",
      { className: "dshc-menuRow" },
      h16("span", { className: "dshc-menuRowTitle" }, mTitle),
      h16(
        "span",
        { className: "dshc-menuRowTrailing" },
        h16("span", { className: "dshc-menuMeta" }, mSub),
        isConnected ? h16("span", { className: "dshc-machineDot dshc-machineDotOnline", "aria-hidden": "true" }) : null,
        isSelected ? h16(CheckIcon) : null
      )
    )
  };
}
function buildOtherDeviceSubItems({ otherCloudDevices, remoteMachines, remoteStatus, activeTarget, activeSshMachine, state, t }) {
  const { onlineDevices, offlineDevices } = partitionCloudDevices(otherCloudDevices);
  const validRemoteMachines = (Array.isArray(remoteMachines) ? remoteMachines : []).filter((m) => Boolean(m && m.id));
  const totalOtherCount = onlineDevices.length + offlineDevices.length + validRemoteMachines.length;
  const subItems = onlineDevices.map((dev) => buildOnlineCloudDeviceSubItem(dev, activeTarget, state, t));
  if (offlineDevices.length > 0) {
    if (subItems.length > 0) subItems.push({ type: "separator", id: "other-offline-sep" });
    subItems.push({
      id: "other-offline",
      icon: h16("span", { className: "dshc-machineDot", "aria-hidden": "true" }),
      label: h16(
        "span",
        { className: "dshc-menuRow" },
        h16("span", { className: "dshc-menuRowTitle" }, t("machine.offlineGroup")),
        h16("span", { className: "dshc-menuMeta" }, String(offlineDevices.length))
      ),
      submenu: offlineDevices.map((dev) => buildOfflineCloudDeviceSubItem(dev, t))
    });
  }
  if (validRemoteMachines.length > 0) {
    if (subItems.length > 0) subItems.push({ type: "separator", id: "other-ssh-sep" });
    subItems.push({ type: "label", id: "other-ssh-label", text: t("machine.sshSection") });
    for (const machine of validRemoteMachines) {
      subItems.push(buildSshMachineSubItem(machine, remoteStatus, activeSshMachine, t));
    }
  }
  if (totalOtherCount === 0) {
    subItems.push({
      id: "other-empty",
      label: h16("span", { className: "dshc-menuMeta" }, t("machine.noOtherDevices")),
      disabled: true
    });
  }
  subItems.push({ type: "separator", id: "other-sep" });
  subItems.push({ id: "manage-remote", label: t("machine.manageRemote") });
  return { subItems, totalOtherCount };
}
function buildHeroMenuItems({
  state,
  localHostname,
  otherCloudDevices,
  remoteMachines,
  remoteStatus,
  activeTarget,
  activeSshMachine,
  t
}) {
  const sandboxReason = state.signedIn ? targetUnavailable(state, "cloud-sandbox", "") : "";
  const { subItems: otherSubItems, totalOtherCount } = buildOtherDeviceSubItems({
    otherCloudDevices,
    remoteMachines,
    remoteStatus,
    activeTarget,
    activeSshMachine,
    state,
    t
  });
  return [
    { type: "label", id: "machine-label", text: t("machine.heading") },
    {
      id: "local",
      icon: h16(LaptopIcon, { size: 16 }),
      label: h16(
        "span",
        { className: "dshc-menuRow" },
        h16("span", { className: "dshc-menuRowTitle" }, localHostname),
        h16("span", { className: "dshc-menuMeta" }, t("machine.thisPc"))
      )
    },
    {
      id: "cloud-sandbox",
      disabled: Boolean(sandboxReason),
      icon: h16(CloudOutlineIcon, { size: 16 }),
      label: h16(
        "span",
        { className: "dshc-menuRow" },
        h16("span", { className: "dshc-menuRowTitle" }, t("badge.cloudSandboxTitle")),
        h16("span", { className: "dshc-menuMeta" }, t(state.signedIn ? sandboxReason || "machine.cloudFiles" : "machine.signedOut"))
      )
    },
    { type: "separator", id: "machine-other-sep" },
    {
      id: "other-devices",
      icon: h16(ServerIcon, { size: 16 }),
      label: h16(
        "span",
        { className: "dshc-menuRow" },
        h16("span", { className: "dshc-menuRowTitle" }, t("machine.otherDevices")),
        totalOtherCount > 0 ? h16("span", { className: "dshc-menuMeta" }, String(totalOtherCount)) : null
      ),
      submenu: otherSubItems
    }
  ];
}
function dispatchSessionMenuItem(itemId, { sessionController, sessionId, sessionCwd, sessionTitle, sessionMeta, sessionsSvc, uiWorkspaceSvc }) {
  if (itemId === "session:signin-to-cloud") {
    openSettingsSection("account");
    return true;
  }
  if (itemId === "session:transfer-to-local") {
    if (typeof sessionController?.switchToLocal === "function") {
      void sessionController.switchToLocal({ sessionId, cwd: sessionCwd, title: sessionTitle, sessionMeta, sessionsSvc, uiWorkspaceSvc });
    } else {
      sessionController?.openTransfer({ direction: "toLocal", sessionId, cwd: sessionCwd });
    }
    return true;
  }
  if (itemId === "session:transfer-to-cloud") {
    if (typeof sessionController?.switchToCloud === "function") {
      void sessionController.switchToCloud({ sessionId, cwd: sessionCwd, title: sessionTitle, sessionMeta, sessionsSvc, uiWorkspaceSvc });
    } else {
      sessionController?.openTransfer({ direction: "toCloud", sessionId, cwd: sessionCwd, title: sessionTitle });
    }
    return true;
  }
  return false;
}
async function applyRebindOutcome({
  outcome,
  nextTarget,
  nextSpaceId,
  nextDeviceId,
  prevTarget,
  prevDeviceId,
  cloudStore,
  sessionsSvc,
  uiWorkspaceSvc,
  openWithDraft,
  setSshError,
  t
}) {
  const latestSnap = cloudStore.getSnapshot();
  const actualMeta = outcome.ok ? extractActualSessionMeta(outcome.sessionId, outcome.raw, latestSnap, sessionsSvc) : { mode: "", spaceId: "", deviceId: "", hasStoreRecord: false };
  if (!outcome.ok || !matchesTargetSession({ nextTarget, nextSpaceId, nextDeviceId, createdId: outcome.sessionId, actualMeta })) {
    cloudStore.setExecutionTarget(prevTarget, { targetDeviceId: prevDeviceId });
    setSshError(outcome.error || t("machine.switchFailed"));
    return;
  }
  setSshError(actualMeta.mode === "cloud-unconfirmed" ? t("machine.needsReview") : "");
  if (!outcome.sessionId) return;
  if (!actualMeta.hasStoreRecord && decodeCloudId7(outcome.sessionId)) {
    const receipt = actualMeta.mode || "local";
    cloudStore.recordSessionTarget(outcome.sessionId, receipt, {
      spaceId: actualMeta.spaceId || nextSpaceId,
      deviceId: actualMeta.deviceId
    });
  }
  if (typeof openWithDraft === "function") openWithDraft(outcome.sessionId);
  else uiWorkspaceSvc?.openSession?.(outcome.sessionId);
}
async function performSshMachineSelect({
  machineId,
  seq,
  selectionSeqRef,
  state,
  canFetch,
  cloudStore,
  setSshError,
  registry,
  onOpenWorkspacePicker,
  t
}) {
  const startCtx = snapshotTargetContext(state);
  if (canFetch) {
    const switched = await requestSshSelection(machineId, t("machine.sshSelectFailed"));
    if (seq !== selectionSeqRef.current) return;
    if (!switched.ok) {
      setSshError(switched.error);
      void registry.refreshIfStale({ force: true });
      return;
    }
    setSshError("");
    registry.applySshSelection({ machineId, connected: true });
  }
  const latestState = cloudStore.getSnapshot();
  if (seq !== selectionSeqRef.current || snapshotTargetContext(latestState) !== startCtx) return;
  const latestTarget = latestState.signedIn ? latestState.executionTarget || "local" : "local";
  if (latestState.signedIn && latestTarget !== "local") {
    cloudStore.setExecutionTarget("local");
  }
  openWorkspacePickerFlow(onOpenWorkspacePicker);
}
function useSessionMetaSlice(sessionsSvc, sessionId) {
  const readRow = React15.useCallback(
    () => sessionId ? sessionsSvc?.list?.getSnapshot?.()?.byId?.[sessionId] : void 0,
    [sessionsSvc, sessionId]
  );
  const subscribeRow = React15.useCallback((listener) => {
    if (!sessionId || typeof sessionsSvc?.list?.subscribe !== "function") return noopSub();
    let prevRow = sessionsSvc?.list?.getSnapshot?.()?.byId?.[sessionId];
    return sessionsSvc.list.subscribe(() => {
      const nextRow = sessionsSvc?.list?.getSnapshot?.()?.byId?.[sessionId];
      if (nextRow !== prevRow) {
        prevRow = nextRow;
        listener();
      }
    });
  }, [sessionsSvc, sessionId]);
  return React15.useSyncExternalStore(subscribeRow, readRow, () => void 0);
}
function resolveSelectorContext({
  isActiveConversation,
  sessionId,
  activeSessionDecoded,
  sessionMeta,
  state,
  localHostname,
  sshHost,
  remoteMachines,
  remoteCurrentId,
  remoteStatus,
  t
}) {
  const otherCloudDevices = isActiveConversation ? [] : getRoutableRemoteDevices(state);
  if (isActiveConversation) {
    const badgeKind = resolveSessionBadgeKind(sessionId || "", state, sessionMeta);
    const convEnv = resolveConversationEnvironment({
      sessionId,
      activeSessionDecoded,
      badgeKind,
      sessionMeta,
      state,
      localHostname,
      sshHost,
      t
    });
    return {
      otherCloudDevices,
      env: convEnv,
      activeTarget: "local",
      sshConnectedId: "",
      activeSshMachine: null,
      selectedTopId: void 0,
      envSubtitle: convEnv.envSubtitle
    };
  }
  const heroEnv = resolveHeroEnvironment({
    state,
    localHostname,
    otherCloudDevices,
    remoteMachines,
    remoteCurrentId,
    remoteStatus,
    t
  });
  return {
    otherCloudDevices,
    env: heroEnv,
    activeTarget: heroEnv.activeTarget,
    sshConnectedId: heroEnv.sshConnectedId,
    activeSshMachine: heroEnv.activeSshMachine,
    selectedTopId: heroEnv.selectedTopId,
    envSubtitle: ""
  };
}
function deriveSessionSwitchFlags(isActiveConversation, sessionId, controllerSnap) {
  const matched = isActiveConversation && Boolean(sessionId);
  return {
    isSwitchingThisSession: matched && controllerSnap?.switchingSessionId === sessionId,
    isConfirmingThisSession: matched && controllerSnap?.pendingSwitch?.sessionId === sessionId,
    switchingDirection: controllerSnap?.switchingDirection || null
  };
}
async function dispatchTargetMenuItem(itemId, ctx) {
  const { cloudStore, activeTarget, state, seq, clearActiveSsh, rebindTargetSession } = ctx;
  const prevTarget = activeTarget;
  const prevDeviceId = String(state.targetDeviceId || "");
  if (itemId === "cloud-sandbox") {
    if (!state.signedIn) {
      openSettingsSection("account");
      return;
    }
    cloudStore.setExecutionTarget("cloud-sandbox");
    await rebindTargetSession({ nextTarget: "cloud-sandbox", nextDeviceId: "", prevTarget, prevDeviceId, seq });
    return;
  }
  if (itemId === "local") {
    if (!await clearActiveSsh(seq)) return;
    cloudStore.setExecutionTarget("local");
    await rebindTargetSession({ nextTarget: "local", nextDeviceId: "", prevTarget, prevDeviceId, seq });
    return;
  }
  if (itemId.startsWith("cloud-dev:")) {
    const devId = itemId.slice("cloud-dev:".length).trim();
    if (!devId) return;
    cloudStore.setExecutionTarget("cloud-local-target", { targetDeviceId: devId });
    await rebindTargetSession({ nextTarget: "cloud-local-target", nextDeviceId: devId, prevTarget, prevDeviceId, seq });
    return;
  }
  if (itemId.startsWith("ssh:")) {
    await performSshMachineSelect(
      /** @type {any} */
      { ...ctx, machineId: itemId.slice("ssh:".length) }
    );
    return;
  }
  if (itemId === "manage-remote") openSettingsSection("remote-workspace");
}
function renderMachineTriggerButton({ isSwitchingThisSession, isConfirmingThisSession, switchingDirection, env, envSubtitle, open, onToggleOpen, t }) {
  const StateDotComp = Primitives12.StateDot;
  const isStateDot = typeof StateDotComp === "function" || typeof StateDotComp === "object" && StateDotComp !== null && "$$typeof" in StateDotComp;
  const busyForSwitch = isSwitchingThisSession || isConfirmingThisSession;
  const triggerIconNode = busyForSwitch ? isStateDot ? h16(StateDotComp, { state: "ongoing", size: 12 }) : h16(CloudOutlineIcon, { size: 16 }) : env.triggerIcon;
  const triggerDisplayLabel = isConfirmingThisSession ? t("sessionEnv.confirmingSwitch") : isSwitchingThisSession ? t(switchingDirection === "toLocal" ? "sessionEnv.switchingToLocal" : "sessionEnv.switchingToCloud") : env.triggerLabel;
  return h16(
    "button",
    {
      type: "button",
      className: "dshc-machineTrigger",
      "data-cloud-target-selector": "true",
      "aria-haspopup": "menu",
      "aria-expanded": open,
      "aria-busy": busyForSwitch || void 0,
      disabled: busyForSwitch,
      "aria-label": t("target.label"),
      title: [triggerDisplayLabel, env.locationHint || envSubtitle].filter(Boolean).join(" \xB7 "),
      onPointerDown: (e) => {
        e?.stopPropagation?.();
      },
      onClick: () => {
        if (!busyForSwitch) onToggleOpen();
      }
    },
    triggerIconNode,
    h16("span", { className: "dshc-machineName" }, triggerDisplayLabel),
    busyForSwitch ? null : h16("span", { className: env.triggerDotClass, "aria-hidden": "true" }),
    h16(ChevronUpIcon)
  );
}
function createHeroTargetSelector({
  cloudStore,
  useCloudState,
  sessionController = null,
  remoteRegistry = remoteHostRegistry,
  getConnection,
  getSessions,
  getUiWorkspace,
  getWorkspaces
}) {
  return function HeroTargetSelector({ t, sessionId, variant = "hero", openWithDraft, onOpenWorkspacePicker, useSession }) {
    const state = useCloudState();
    const hasDesktopShell = Boolean(getDesktopShell());
    const [open, setOpen] = React15.useState(false);
    const [sshError, setSshError] = React15.useState("");
    const selectionSeqRef = React15.useRef(0);
    const [boundSession, setBoundSession] = React15.useState(sessionId);
    if (boundSession !== sessionId) {
      setBoundSession(sessionId);
      setOpen(false);
      setSshError("");
    }
    React15.useEffect(() => {
      selectionSeqRef.current += 1;
    }, [sessionId]);
    const sessionsSvc = typeof getSessions === "function" ? getSessions() : null;
    const sessionMeta = useSessionMetaSlice(sessionsSvc, sessionId);
    const peerState = usePeerOfflineState(sessionsSvc, sessionId, useSession, sessionMeta);
    const controllerSnap = React15.useSyncExternalStore(
      (listener) => typeof sessionController?.subscribe === "function" ? sessionController.subscribe(listener) : noopSub(),
      () => typeof sessionController?.getSnapshot === "function" ? sessionController.getSnapshot() : null,
      () => null
    );
    const remoteSnap = React15.useSyncExternalStore(
      remoteRegistry.subscribe,
      remoteRegistry.getSnapshot,
      remoteRegistry.getSnapshot
    );
    const isActiveConversation = variant === "composer" && Boolean(sessionId);
    const activeSessionDecoded = sessionId ? decodeCloudId7(sessionId) : null;
    const sshHost = useSessionSshHost(isActiveConversation && !activeSessionDecoded ? sessionMeta?.cwd : void 0);
    const {
      isSwitchingThisSession,
      isConfirmingThisSession,
      switchingDirection
    } = deriveSessionSwitchFlags(isActiveConversation, sessionId, controllerSnap);
    const canFetch = typeof fetch === "function" && Boolean(getWindowRef());
    const shouldFetchRemote = canFetch && (!isActiveConversation || !activeSessionDecoded);
    React15.useEffect(() => {
      if (canFetch && !readDesktopHostname()) {
        remoteRegistry.ensurePresentHostName();
      }
    }, [canFetch]);
    React15.useEffect(() => {
      if (open && shouldFetchRemote) {
        void remoteRegistry.refreshIfStale();
      }
    }, [open, shouldFetchRemote]);
    if (!cloudStore.isAvailable() && !hasDesktopShell) return null;
    const { presentHostName, machines: remoteMachines, currentId: remoteCurrentId, status: remoteStatus } = remoteSnap;
    const localHostname = readDesktopHostname() || presentHostName || t("target.local");
    const selectorCtx = resolveSelectorContext({
      sshHost,
      isActiveConversation,
      sessionId,
      activeSessionDecoded,
      sessionMeta: peerState.effectiveMeta,
      state,
      localHostname,
      remoteMachines,
      remoteCurrentId,
      remoteStatus,
      t
    });
    const {
      otherCloudDevices,
      activeTarget,
      sshConnectedId,
      activeSshMachine,
      selectedTopId,
      envSubtitle
    } = selectorCtx;
    const env = applyPeerOfflineEnv(selectorCtx.env, isActiveConversation, peerState.offline, t);
    const clearActiveSsh = async (seq) => {
      if (!canFetch || !sshConnectedId && !remoteCurrentId) return true;
      const cleared = await requestSshSelection("", t("machine.sshSelectFailed"));
      if (seq !== selectionSeqRef.current) return false;
      if (!cleared.ok) {
        setSshError(cleared.error);
        void remoteRegistry.refreshIfStale({ force: true });
        return false;
      }
      setSshError("");
      remoteRegistry.applySshSelection({ machineId: "", connected: false });
      void remoteRegistry.refreshIfStale({ force: true });
      return true;
    };
    const rebindTargetSession = async ({ nextTarget, nextDeviceId, prevTarget, prevDeviceId, seq }) => {
      const expectedSnapshot = snapshotTargetContext(cloudStore.getSnapshot());
      const nextSpaceId = pickExpectedSpaceId(cloudStore.getSnapshot());
      if (!needsTargetSessionRebind({ nextTarget, nextDeviceId, nextSpaceId, prevTarget, prevDeviceId, sessionId, state })) return;
      const activeSessionsSvc = getSessions?.();
      const uiWorkspaceSvc = getUiWorkspace?.();
      const workspacesSvc = getWorkspaces?.();
      const connectionSvc = getConnection?.();
      let outcome;
      try {
        outcome = await createBoundBlankSession({
          nextTarget,
          sessionsSvc: activeSessionsSvc,
          uiWorkspaceSvc,
          workspacesSvc,
          connectionSvc
        });
      } catch (err) {
        outcome = { attempted: true, ok: false, error: readErrorMessage(err, "") };
      }
      if (seq !== selectionSeqRef.current || !outcome.attempted || expectedSnapshot !== snapshotTargetContext(cloudStore.getSnapshot())) return;
      await applyRebindOutcome({
        outcome,
        nextTarget,
        nextSpaceId,
        nextDeviceId,
        prevTarget,
        prevDeviceId,
        cloudStore,
        sessionsSvc: activeSessionsSvc,
        uiWorkspaceSvc,
        openWithDraft,
        setSshError,
        t
      });
    };
    const sessionCwd = readSessionDirectory(sessionsSvc, sessionId);
    const sessionTitle = readSessionTitle(sessionsSvc, sessionId);
    const menuItems = isActiveConversation ? buildConversationMenuItems({
      state,
      activeSessionDecoded,
      switching: isSwitchingThisSession,
      confirming: isConfirmingThisSession,
      triggerLabel: env.triggerLabel,
      envSubtitle,
      locationHint: env.locationHint,
      triggerDotClass: env.triggerDotClass,
      t
    }) : buildHeroMenuItems({
      state,
      localHostname,
      otherCloudDevices,
      remoteMachines,
      remoteStatus,
      activeTarget,
      activeSshMachine,
      t
    });
    const handleSelect = async (itemId) => {
      const seq = ++selectionSeqRef.current;
      setOpen(false);
      if (typeof itemId === "string" && itemId.startsWith("session:")) {
        dispatchSessionMenuItem(itemId, {
          sessionController,
          sessionId,
          sessionCwd,
          sessionTitle,
          sessionMeta,
          sessionsSvc,
          uiWorkspaceSvc: getUiWorkspace?.()
        });
        return;
      }
      if (typeof itemId !== "string") return;
      await dispatchTargetMenuItem(itemId, {
        cloudStore,
        activeTarget,
        state,
        seq,
        canFetch,
        selectionSeqRef,
        clearActiveSsh,
        rebindTargetSession,
        setSshError,
        registry: remoteRegistry,
        onOpenWorkspacePicker,
        t
      });
    };
    const handleToggleOpen = () => {
      setOpen((prev) => {
        const next = !prev;
        if (next && shouldFetchRemote) {
          void remoteRegistry.refreshIfStale();
        }
        return next;
      });
    };
    const triggerButton = renderMachineTriggerButton({
      isSwitchingThisSession,
      isConfirmingThisSession,
      switchingDirection,
      env,
      envSubtitle,
      open,
      onToggleOpen: handleToggleOpen,
      t
    });
    return h16(
      "div",
      { className: "dshc-heroTarget" },
      sshError ? h16(SafeToast, {
        key: `ssh-err:${sshError}`,
        text: sshError,
        tone: "error",
        holdMs: 4e3,
        onDone: () => setSshError("")
      }) : null,
      h16(Menu3, {
        open,
        side: "top",
        align: "start",
        portal: true,
        dense: true,
        autoFocus: true,
        listClassName: "dshc-machineMenu",
        anchor: triggerButton,
        items: menuItems,
        selectedId: selectedTopId,
        onSelect: (id) => {
          void handleSelect(id);
        },
        onClose: () => setOpen(false)
      })
    );
  };
}

// vendor/dsh-cloud/client-src/index.js
var SHARE_STYLE_ID = "dsh-cloud-share";
var SHARE_CSS = `
.dshc-wsCloudIcon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 16px;
  height: 16px;
  color: var(--dsw-alias-label-tertiary);
  vertical-align: middle;
}
.dshc-wsCloudIcon > svg {
  flex: none;
}
.dshc-wsCloudIconOffline {
  opacity: 0.55;
}
.dshc-peerOfflineBanner {
  position: fixed;
  left: 50%;
  bottom: 148px;
  transform: translateX(-50%);
  z-index: 60;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: min(460px, calc(100vw - 32px));
  padding: 6px 12px 7px;
  border-radius: var(--dsw-radius-md, 8px);
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-specific-menu, var(--dsw-alias-bg-layer-1));
  backdrop-filter: var(--dsw-menu-backdrop-filter);
  -webkit-backdrop-filter: var(--dsw-menu-backdrop-filter);
  box-shadow: var(--dsh-popover-shadow, 0 4px 16px rgba(0, 0, 0, 0.08));
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
  pointer-events: auto;
}
.dshc-peerOfflineText {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dshc-shareBox {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-layer-1);
}
.dshc-accountDeviceRow {
  padding: 10px 12px;
}
.dshc-accountDeviceName {
  font-size: 13px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dshc-launcherShareLabel {
  width: 100%;
  min-width: 0;
  gap: 12px;
}
.dshc-launcherShareLabel .dshc-menuRowTitle {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dshc-launcherShareLabel .dshc-menuMeta {
  flex: none;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 16px;
  white-space: nowrap;
}
`;
function installCloudShareStyles() {
  if (typeof document === "undefined" || !document.head) return () => {
  };
  const existing = document.querySelector(`style[data-plugin-css="${SHARE_STYLE_ID}"]`);
  if (existing) return () => {
  };
  const style = document.createElement("style");
  style.dataset.plugin = "dsh-cloud";
  style.dataset.pluginCss = SHARE_STYLE_ID;
  style.textContent = SHARE_CSS;
  document.head.appendChild(style);
  return () => style.remove();
}
var name = "dsh-cloud";
var inject = ["slots", "locale"];
function hasSlotSpec(slots, key) {
  if (!slots) return false;
  if (typeof slots.specDynamic === "function") return Boolean(slots.specDynamic(key));
  if (typeof slots.spec === "function") return Boolean(slots.spec(key));
  return false;
}
function safeGetService(target, key) {
  try {
    return typeof target?.get === "function" ? target.get(key) : null;
  } catch {
    return null;
  }
}
function isCloudVirtualSessionId(id) {
  return typeof id === "string" && id.startsWith("cloud:");
}
function purgeCloudSessionsFromManager(sessionsSvc) {
  if (typeof sessionsSvc?.handleSessionDeleted !== "function") return;
  try {
    const ids = sessionsSvc.list?.getSnapshot?.()?.ids;
    if (!Array.isArray(ids)) return;
    for (const sid of [...ids]) {
      if (isCloudVirtualSessionId(sid)) sessionsSvc.handleSessionDeleted(sid);
    }
  } catch {
  }
}
function purgeCloudSessionsFromStorage(dispatchEventFallback) {
  if (typeof window === "undefined") return;
  try {
    const rawTabs = window.localStorage?.getItem("dsh.desktop.sessionTabs.v1");
    if (rawTabs) {
      const parsed = JSON.parse(rawTabs);
      if (Array.isArray(parsed)) {
        const filtered = parsed.filter((id) => !isCloudVirtualSessionId(id));
        if (filtered.length !== parsed.length) {
          window.localStorage.setItem("dsh.desktop.sessionTabs.v1", JSON.stringify(filtered));
        }
      }
    }
    const rawCurrent = window.localStorage?.getItem("dsh.sessions.current");
    if (rawCurrent) {
      const parsed = JSON.parse(rawCurrent);
      if (parsed && typeof parsed === "object" && isCloudVirtualSessionId(parsed.sessionId)) {
        window.localStorage.setItem("dsh.sessions.current", JSON.stringify({}));
      }
    }
  } catch {
  }
  if (!dispatchEventFallback) return;
  try {
    window.dispatchEvent(new CustomEvent("dsh:sessions-purged", { detail: { prefix: "cloud:" } }));
  } catch {
  }
}
function apply(ctx) {
  const cloudStore = createCloudStore();
  const deepseekStore = createDeepSeekAccountStore({ ctx });
  const useCloudState = () => React16.useSyncExternalStore(cloudStore.subscribe, cloudStore.getSnapshot, cloudStore.getSnapshot);
  const useDeepSeekState = () => React16.useSyncExternalStore(deepseekStore.subscribe, deepseekStore.getSnapshot, deepseekStore.getSnapshot);
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), "dsh-cloud: dictionaries");
  ctx.effect(() => {
    const syncLocale = () => setActiveCloudLocale(ctx.locale?.current);
    syncLocale();
    const unsub = typeof ctx.locale?.subscribe === "function" ? ctx.locale.subscribe(syncLocale) : null;
    return () => {
      if (typeof unsub === "function") unsub();
      setActiveCloudLocale("zh");
    };
  }, "dsh-cloud: active-locale");
  ctx.effect(installCloudStyles, "dsh-cloud: styles");
  ctx.effect(installCloudShareStyles, "dsh-cloud: share styles");
  let injectedConnection = null;
  let injectedSessions = null;
  let injectedUiSession = null;
  let injectedLayout = null;
  let injectedUiWorkspace = null;
  let injectedWorkspaces = null;
  const connectionListeners = /* @__PURE__ */ new Set();
  let offConnectionState = null;
  const emitConnectionState = () => {
    for (const listener of [...connectionListeners]) {
      listener();
    }
  };
  const getSessions = () => injectedSessions || safeGetService(ctx, "sessions");
  const getUiSession = () => injectedUiSession || safeGetService(ctx, "uiSession");
  const getLayout = () => injectedLayout || safeGetService(ctx, "layout");
  const getConnection = () => injectedConnection || safeGetService(ctx, "connection");
  const bindConnectionState = (conn) => {
    if (offConnectionState) {
      offConnectionState();
      offConnectionState = null;
    }
    if (conn?.state && typeof conn.state.subscribe === "function") {
      const unsub = conn.state.subscribe(emitConnectionState);
      offConnectionState = typeof unsub === "function" ? unsub : null;
    }
    emitConnectionState();
  };
  const getConnectionSnapshot = () => {
    const conn = getConnection();
    return typeof conn?.state?.getSnapshot === "function" ? conn.state.getSnapshot() : void 0;
  };
  const subscribeConnectionState = (listener) => {
    connectionListeners.add(listener);
    return () => {
      connectionListeners.delete(listener);
    };
  };
  const useConnectionState = () => React16.useSyncExternalStore(
    subscribeConnectionState,
    getConnectionSnapshot,
    getConnectionSnapshot
  );
  const reconnectConnection = () => {
    const conn = getConnection();
    if (conn && typeof conn.reconnect === "function") {
      try {
        conn.reconnect();
      } catch {
      }
    }
  };
  const t = ctx.locale.bind(NS);
  const getUiWorkspace = () => injectedUiWorkspace || safeGetService(ctx, "uiWorkspace");
  const getWorkspaces = () => injectedWorkspaces || safeGetService(ctx, "workspaces");
  const sessionController = createCloudSessionController({ cloudStore, translate: t, getSessions, getUiWorkspace, getWorkspaces });
  const clearCloudSessionsOnAccountChange = () => {
    sessionController.resetForAccountChange?.();
    const uiWs = getUiWorkspace();
    const hasWorkspaceClear = typeof uiWs?.clearMatchingSessions === "function";
    if (hasWorkspaceClear) {
      try {
        uiWs.clearMatchingSessions(isCloudVirtualSessionId);
      } catch {
      }
    }
    purgeCloudSessionsFromManager(getSessions());
    purgeCloudSessionsFromStorage(!hasWorkspaceClear);
  };
  const muxBridge = bootstrapCloudMultiplexer({
    cloudStore,
    connection: safeGetService(ctx, "connection"),
    getConnection,
    refreshSessions: () => getSessions()?.refresh?.(),
    onAccountContextCleared: () => {
      clearCloudSessionsOnAccountChange();
    }
  });
  let muxBootSynced = false;
  const syncMuxOnce = () => {
    if (muxBootSynced) {
      const snap = cloudStore.getSnapshot();
      if (snap.loaded) {
        muxBridge.applyState(snap);
        return;
      }
    }
    muxBootSynced = true;
    void muxBridge.sync();
  };
  if (typeof ctx.inject === "function") {
    ctx.inject(["connection"], (scope) => {
      scope.effect(() => {
        injectedConnection = scope.connection || safeGetService(scope, "connection");
        bindConnectionState(injectedConnection);
        if (muxBootSynced && muxBridge.isActive()) {
          reconnectConnection();
        }
        return () => {
          injectedConnection = null;
          bindConnectionState(safeGetService(ctx, "connection"));
        };
      }, "dsh-cloud: connection");
    });
    ctx.inject(["sessions"], (scope) => {
      scope.effect(() => {
        injectedSessions = scope.sessions || safeGetService(scope, "sessions");
        if (muxBootSynced && muxBridge.isActive()) {
          void Promise.resolve(injectedSessions?.refresh?.()).catch(() => {
          });
        }
        return () => {
          injectedSessions = null;
        };
      }, "dsh-cloud: sessions");
    });
    ctx.inject(["uiSession"], (scope) => {
      scope.effect(() => {
        injectedUiSession = scope.uiSession || safeGetService(scope, "uiSession");
        return () => {
          injectedUiSession = null;
        };
      }, "dsh-cloud: uiSession");
    });
    ctx.inject(["layout"], (scope) => {
      scope.effect(() => {
        injectedLayout = scope.layout || safeGetService(scope, "layout");
        return () => {
          injectedLayout = null;
        };
      }, "dsh-cloud: layout");
    });
    ctx.inject(["uiWorkspace"], (scope) => {
      scope.effect(() => {
        injectedUiWorkspace = scope.uiWorkspace || safeGetService(scope, "uiWorkspace");
        const snap = cloudStore.getSnapshot();
        if (snap.loaded && !snap.signedIn) {
          clearCloudSessionsOnAccountChange();
        }
        return () => {
          injectedUiWorkspace = null;
        };
      }, "dsh-cloud: uiWorkspace");
    });
    ctx.inject(["workspaces"], (scope) => {
      scope.effect(() => {
        injectedWorkspaces = scope.workspaces || safeGetService(scope, "workspaces");
        return () => {
          injectedWorkspaces = null;
        };
      }, "dsh-cloud: workspaces");
    });
    ctx.inject(["accountUi"], (scope) => {
      scope.effect(() => deepseekStore.bindAccountUi(scope.accountUi || safeGetService(scope, "accountUi")), "dsh-cloud: accountUi");
    });
    ctx.inject(["remote", "remote.account"], (scope) => {
      scope.effect(() => deepseekStore.bindRemoteAccount(scope.remote?.account || safeGetService(scope, "remote.account")), "dsh-cloud: remote.account");
    });
    ctx.inject(["theme"], (scope) => {
      scope.effect(() => deepseekStore.bindTheme(scope.theme || safeGetService(scope, "theme")), "dsh-cloud: theme");
    });
    ctx.inject(["contextMenus"], (scope) => {
      const contextMenus = scope.contextMenus || safeGetService(scope, "contextMenus");
      if (!contextMenus || typeof contextMenus.register !== "function") return;
      for (const target of ["session", "sessionHeader"]) {
        scope.effect(() => contextMenus.register(createCloudSessionMenuContribution({
          target,
          cloudStore,
          controller: sessionController,
          getSessions,
          getUiWorkspace,
          observeLocale: ctx.locale,
          t
        })), `dsh-cloud: ${target} context menu`);
      }
      scope.effect(() => contextMenus.register(createCloudWorkspaceMenuContribution({
        cloudStore,
        getWorkspaces,
        controller: sessionController,
        observeLocale: ctx.locale,
        t
      })), "dsh-cloud: workspace context menu");
    });
  }
  ctx.effect(() => {
    bindConnectionState(getConnection());
    let lastAuthCtx = authContextOf(cloudStore.getSnapshot());
    const unsubAuthIsolation = cloudStore.subscribe(() => {
      const snap = cloudStore.getSnapshot();
      const nextCtx = authContextOf(snap);
      const sameAccount = sameAuthContext(lastAuthCtx, nextCtx, { checkSpace: false });
      const accountCleared = Boolean(lastAuthCtx.signedIn) && (!nextCtx.signedIn || !sameAccount);
      lastAuthCtx = nextCtx;
      if (accountCleared) {
        clearCloudSessionsOnAccountChange();
        if (muxBootSynced) {
          muxBridge.applyState(snap);
        }
      }
    });
    const stopDeepSeek = deepseekStore.start();
    void cloudStore.start().then(() => {
      const snap = cloudStore.getSnapshot();
      lastAuthCtx = authContextOf(snap);
      if (snap.loaded) {
        muxBootSynced = true;
        muxBridge.applyState(snap);
      } else {
        syncMuxOnce();
      }
    });
    return () => {
      muxBootSynced = false;
      unsubAuthIsolation();
      if (offConnectionState) {
        offConnectionState();
        offConnectionState = null;
      }
      connectionListeners.clear();
      stopDeepSeek?.();
      deepseekStore.dispose();
      muxBridge.dispose();
      cloudStore.dispose();
    };
  }, "dsh-cloud: dual account stores and multiplexer");
  const CloudLauncher = createCloudLauncher({
    slots: ctx.slots,
    locale: ctx.locale,
    cloudStore,
    useCloudState,
    deepseekStore,
    useDeepSeekState,
    useConnectionState,
    reconnectConnection
  });
  const CloudNotices = createCloudNotices({ cloudStore, useCloudState });
  const CloudAccountSection = createCloudAccountSection({
    cloudStore,
    useCloudState,
    deepseekStore,
    useDeepSeekState
  });
  const ModelSyncExtras = createModelSyncExtras({ cloudStore, useCloudState });
  const CloudModelRoutingFooter = createCloudModelRoutingFooter({ cloudStore, useCloudState });
  const CloudSessionRowBadge = createSessionRowBadge({ useCloudState });
  const CloudWorkspaceRowBadge = createWorkspaceRowBadge({ useCloudState, getWorkspaces });
  const SessionTabLocation = createSessionRowBadge({ useCloudState, tab: true });
  const HeroTargetSelector = createHeroTargetSelector({
    cloudStore,
    useCloudState,
    sessionController,
    getConnection: () => injectedConnection || safeGetService(ctx, "connection"),
    getSessions,
    getUiWorkspace,
    getWorkspaces: () => injectedWorkspaces || safeGetService(ctx, "workspaces")
  });
  const CloudSessionHeaderActions = createSessionHandoffActions({ cloudStore, useCloudState, sessionController, getUiWorkspace });
  const CloudSessionOverlayHost = createCloudSessionOverlayHost({
    cloudStore,
    useCloudState,
    sessionController,
    getUiWorkspace,
    getSessions,
    getUiSession,
    getLayout
  });
  const CloudContextMenuIcon = () => React16.createElement(CloudOutlineIcon, { size: 14 });
  ctx.effect(() => ctx.slots.inject("settings.launcher", () => {
    const childDeclared = hasSlotSpec(ctx.slots, "settings.launcher.action");
    return ctx.slots.register({
      name: "settings.launcher",
      locale: NS,
      priority: -10,
      ...childDeclared ? {} : { children: { "settings.launcher.action": { kind: "list", scope: "root" } } }
    }, CloudLauncher);
  }), "dsh-cloud: settings.launcher");
  ctx.effect(() => ctx.slots.inject("settings.notice", () => ctx.slots.register({
    name: "settings.notice",
    locale: NS,
    priority: -10
  }, CloudNotices)), "dsh-cloud: settings.notice");
  ctx.effect(() => ctx.slots.inject("settings.section", () => ctx.slots.register({
    name: "settings.section",
    id: "account",
    order: -10,
    priority: -10,
    label: () => t("account.nav"),
    locale: NS
  }, CloudAccountSection)), "dsh-cloud: settings.section(account)");
  ctx.effect(() => ctx.slots.inject("settings.models.provider-card.extras", () => ctx.slots.register({
    name: "settings.models.provider-card.extras",
    id: "dsh-cloud-sync",
    order: 10,
    locale: NS
  }, ModelSyncExtras)), "dsh-cloud: provider-card extras");
  ctx.effect(() => ctx.slots.inject("settings.models.footer", () => ctx.slots.register({
    name: "settings.models.footer",
    id: "dsh-cloud-routing",
    order: 10,
    locale: NS
  }, CloudModelRoutingFooter)), "dsh-cloud: models footer routing");
  ctx.effect(() => ctx.slots.inject("sidebar.session.row.badge", () => ctx.slots.register({
    name: "sidebar.session.row.badge",
    id: "dsh-cloud-session-badge",
    order: 5,
    locale: NS
  }, CloudSessionRowBadge)), "dsh-cloud: sidebar session badge");
  ctx.effect(() => ctx.slots.inject("sidebar.workspace.row.badge", () => ctx.slots.register({
    name: "sidebar.workspace.row.badge",
    id: "dsh-cloud-workspace-badge",
    order: 5,
    locale: NS
  }, CloudWorkspaceRowBadge)), "dsh-cloud: sidebar workspace badge");
  ctx.effect(() => ctx.slots.inject("conversation.hero.workspace.row.badge", () => ctx.slots.register({
    name: "conversation.hero.workspace.row.badge",
    id: "dsh-cloud-hero-workspace-badge",
    order: 5,
    locale: NS
  }, CloudWorkspaceRowBadge)), "dsh-cloud: hero workspace badge");
  ctx.effect(() => ctx.slots.inject("workspace.picker.row.badge", () => ctx.slots.register({
    name: "workspace.picker.row.badge",
    id: "dsh-cloud-picker-workspace-badge",
    order: 5,
    locale: NS
  }, CloudWorkspaceRowBadge)), "dsh-cloud: picker workspace badge");
  ctx.effect(() => ctx.slots.inject("shell.titlebar.tabs.leading", () => ctx.slots.register({
    name: "shell.titlebar.tabs.leading",
    id: "dsh-cloud-session-location",
    order: 1e3,
    locale: NS
  }, SessionTabLocation)), "dsh-cloud: session tab location");
  ctx.effect(() => ctx.slots.inject("conversation.composer.dock.leading", () => ctx.slots.register({
    name: "conversation.composer.dock.leading",
    id: "dsh-cloud-target",
    order: 10,
    locale: NS,
    residency: "rebind"
  }, HeroTargetSelector)), "dsh-cloud: composer dock leading target");
  ctx.effect(() => ctx.slots.inject("conversation.session.header.actions", () => ctx.slots.register({
    name: "conversation.session.header.actions",
    id: "dsh-cloud-handoff",
    order: 20,
    locale: NS
  }, CloudSessionHeaderActions)), "dsh-cloud: session header handoff");
  ctx.effect(() => ctx.slots.inject("shell.overlay", () => ctx.slots.register({
    name: "shell.overlay",
    id: "dsh-cloud-session-overlay",
    order: 20,
    locale: NS
  }, CloudSessionOverlayHost)), "dsh-cloud: session overlay host");
  ctx.effect(() => ctx.slots.inject("contextMenu.icon", () => ctx.slots.register({
    name: "contextMenu.icon",
    key: "dsh-cloud.cloud"
  }, CloudContextMenuIcon)), "dsh-cloud: contextMenu icon");
}

    return module.exports;
  }
});
