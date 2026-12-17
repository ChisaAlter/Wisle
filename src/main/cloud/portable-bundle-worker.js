'use strict';

// Off-thread worker for Portable Session Bundle v1 pack, upload JSON
// serialization, and restore. Runs all synchronous disk I/O, Zstd/Gzip
// compression, secret-redactor audit sanitization, SHA-256 verification, and
// upload payload serialization off the Electron main event loop.
//
// Loaded through asarUnpack — plain-node worker threads cannot read files
// inside app.asar.

const { parentPort } = require('node:worker_threads');
const { packLocalSessionToBundle, restoreBundleToLocalSession } = require('./portable-bundle');

const textEncoder = new TextEncoder();

/** @param {unknown} err */
function serializeWorkerError(err) {
  /** @type {{ message: string, code?: string, details?: unknown }} */
  const out = {
    message: err instanceof Error ? err.message : String(err ?? 'portable bundle worker error'),
  };
  if (err && typeof err === 'object') {
    if ('code' in err && typeof err.code === 'string' && err.code) {
      out.code = err.code;
    }
    if ('details' in err && err.details !== undefined) {
      out.details = err.details;
    }
  }
  return out;
}

/** @param {Record<string, any> | undefined} rawOpts */
function buildWorkerOpts(rawOpts) {
  const opts = rawOpts && typeof rawOpts === 'object' ? { ...rawOpts } : {};
  if (Number.isFinite(opts.nowMs)) {
    const fixedNow = Number(opts.nowMs);
    opts.now = () => fixedNow;
  }
  delete opts.nowMs;
  delete opts.serializeUploadPayload;
  delete opts.materialize;
  return opts;
}

/** @param {Record<string, any>} msg */
function handlePackMessage(msg) {
  const serializeUploadPayload = Boolean(msg.opts?.serializeUploadPayload);
  const hasMaterializeFlag = typeof msg.opts?.materialize === 'boolean';
  const packed = packLocalSessionToBundle(/** @type {any} */ (buildWorkerOpts(msg.opts)));
  if (!serializeUploadPayload) {
    return { response: { id: msg.id, ok: true, result: packed }, transferList: undefined };
  }
  const uploadJson = JSON.stringify({
    bundleSha256: packed.bundleSha256,
    manifest: packed.manifest,
    eventsGzipBase64: packed.eventsGzipBase64,
    blobs: packed.blobs,
    ...(hasMaterializeFlag ? { materialize: Boolean(msg.opts.materialize) } : {}),
  });
  const uploadBodyBytes = textEncoder.encode(uploadJson);
  return {
    response: {
      id: msg.id,
      ok: true,
      result: {
        bundleVersion: packed.bundleVersion,
        bundleSha256: packed.bundleSha256,
        manifest: packed.manifest,
        eventsCodec: packed.eventsCodec,
        localSessionId: packed.localSessionId,
        subagentCatalog: packed.subagentCatalog,
        uploadBodyBytes,
      },
    },
    transferList: [uploadBodyBytes.buffer],
  };
}

if (parentPort) {
  const port = parentPort;
  port.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    try {
      if (msg.type === 'pack') {
        const { response, transferList } = handlePackMessage(msg);
        if (transferList) {
          port.postMessage(response, transferList);
        } else {
          port.postMessage(response);
        }
        return;
      }
      if (msg.type === 'restore') {
        const result = restoreBundleToLocalSession(msg.bundle, {
          ...buildWorkerOpts(msg.opts),
          beforePersist() {
            // Only the winner may proceed. Once this point is crossed, the
            // parent waits for the actual disk result instead of terminating.
            if (msg.publish && Atomics.compareExchange(msg.publish, 0, 0, 1) !== 0) {
              throw new Error('portable bundle restore cancelled');
            }
          },
        });
        port.postMessage({ id: msg.id, ok: true, result });
        return;
      }
      port.postMessage({
        id: msg.id,
        ok: false,
        error: { code: 'VALIDATION_ERROR', message: `Unsupported worker op: ${String(msg.type)}` },
      });
    } catch (err) {
      port.postMessage({ id: msg.id, ok: false, error: serializeWorkerError(err) });
    }
  });
}
