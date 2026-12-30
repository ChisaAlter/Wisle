'use strict';
const { isPlainObject } = require('../../crypto-envelope');
const TUNNEL_FRAME_TYPES = Object.freeze({
  DEVICE_CLOUD_SHARE: 'device.cloud_share',
  DEVICE_GOING_OFFLINE: 'device.going_offline',
  SHARE_CATALOG_SYNC: 'share.catalog_sync',
  SHARE_CATALOG_DELTA: 'share.catalog_delta',
  SHARE_EVICT: 'share.evict',
  BOT_EVENTS_CHANGED: 'bot.events_changed',
  STREAM_OPEN: 'stream.open',
  STREAM_ITEM: 'stream.item',
  STREAM_END: 'stream.end',
  STREAM_ERROR: 'stream.error',
  STREAM_CANCEL: 'stream.cancel',
  CREDENTIAL_REVOKED: 'credential.revoked',
});

/**
 * Build a `device.cloud_share` control frame.
 * @param {{ enabled: boolean, machineId?: string | null, shareCapabilities?: string[] }} input
 */
function buildCloudShareFrame(input) {
  return {
    type: TUNNEL_FRAME_TYPES.DEVICE_CLOUD_SHARE,
    enabled: Boolean(input?.enabled),
    ...(typeof input?.machineId === 'string' && input.machineId.trim() ? { machineId: input.machineId.trim() } : {}),
    ...(Array.isArray(input?.shareCapabilities) ? { shareCapabilities: input.shareCapabilities.slice() } : {}),
  };
}
/** @param {Record<string, unknown>} payload */
function buildCatalogSyncFrame(payload) {
  return { type: TUNNEL_FRAME_TYPES.SHARE_CATALOG_SYNC, ...payload };
}

/** @param {Record<string, unknown>} payload */
function buildCatalogDeltaFrame(payload) {
  return { type: TUNNEL_FRAME_TYPES.SHARE_CATALOG_DELTA, ...payload };
}

/** @param {{ machineId: string, workspaceIds?: string[], sessionIds?: string[], botIds?: string[] }} payload */
function buildShareEvictFrame(payload) {
  return {
    type: TUNNEL_FRAME_TYPES.SHARE_EVICT,
    machineId: payload.machineId,
    workspaceIds: Array.isArray(payload.workspaceIds) ? payload.workspaceIds : [],
    sessionIds: Array.isArray(payload.sessionIds) ? payload.sessionIds : [],
    botIds: Array.isArray(payload.botIds) ? payload.botIds : [],
  };
}

/** @param {string} streamId @param {unknown} value @param {number} [seq] */
function buildStreamItemFrame(streamId, value, seq) {
  return {
    type: TUNNEL_FRAME_TYPES.STREAM_ITEM,
    streamId,
    value,
    ...(Number.isInteger(seq) ? { seq } : {}),
  };
}

/** @param {string} streamId @param {string} [reason] */
function buildStreamEndFrame(streamId, reason) {
  return {
    type: TUNNEL_FRAME_TYPES.STREAM_END,
    streamId,
    ...(typeof reason === 'string' && reason ? { reason } : {}),
  };
}

/** @param {string} streamId @param {string} code @param {string} message @param {Record<string, unknown>} [details] */
function buildStreamErrorFrame(streamId, code, message, details) {
  return {
    type: TUNNEL_FRAME_TYPES.STREAM_ERROR,
    streamId,
    error: { code, message, ...(isPlainObject(details) ? { details } : {}) },
  };
}

module.exports = { TUNNEL_FRAME_TYPES, buildCloudShareFrame, buildCatalogSyncFrame, buildCatalogDeltaFrame, buildShareEvictFrame, buildStreamItemFrame, buildStreamEndFrame, buildStreamErrorFrame };
