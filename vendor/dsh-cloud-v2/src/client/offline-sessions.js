import { EnvClientError, requestAddress } from '../../../../src/shared/env-client/environment-registry.js';

export function sessionReadMode(client, nativeId) {
  if (nativeId?.startsWith('peer~')) return 'legacyFollow';
  return client.getSessionReadMode?.() ?? 'legacyFollow';
}

function readAddress(client) {
  const { connectionId, spaceId } = client.targetRef;
  return { connectionId, spaceId, generationId: client.generationId };
}

function untilAborted(signal) {
  return signal.aborted ? Promise.resolve() : new Promise(resolve => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

function setClientState(client, state, runtimeState, linkState) {
  if (typeof client.updateTargetRef === 'function') {
    client.updateTargetRef({ state, runtimeState, linkState });
  } else {
    client.setState(state);
  }
}

function buildHandoffRequest(request, liveEndpoint, cursor) {
  if (liveEndpoint !== 'session/readOpen') return request;
  const hasNested = request?.args?.request && typeof request.args.request === 'object';
  const target = hasNested ? { ...request.args.request } : { ...request };
  delete target.activate;
  if (typeof cursor === 'number' && target.fromCursor === undefined) target.fromCursor = cursor;
  return hasNested ? { ...request, args: { ...request.args, request: target } } : target;
}

function adaptReadFrame(frame, openedEndpoint, liveEndpoint, lastCursor, lastOfflineSnapshot) {
  if (openedEndpoint === 'session/follow' && liveEndpoint === 'session/readOpen' && frame?.type === 'baseline') {
    const { page, version: _v, durableCursor: _d, essential: _e, readModelSource: _r, ...rest } = frame;
    const pageRecords = Array.isArray(page?.records) ? page.records : [];
    if (typeof lastCursor === 'number' && frame.cursor === lastCursor && pageRecords.length === 0) {
      if (lastOfflineSnapshot?.records !== undefined) {
        return {
          ...rest,
          type: 'snapshot',
          records: lastOfflineSnapshot.records,
          hasMore: Boolean(lastOfflineSnapshot.hasMore ?? page?.hasMore),
        };
      }
      return null;
    }
    return {
      ...rest,
      type: 'snapshot',
      records: pageRecords,
      hasMore: Boolean(page?.hasMore),
    };
  }
  return frame;
}

function captureOfflineSnapshot(frame) {
  if (!frame || typeof frame !== 'object') return null;
  if (Array.isArray(frame.records)) {
    return { records: frame.records, hasMore: Boolean(frame.hasMore) };
  }
  if (Array.isArray(frame.page?.records)) {
    return { records: frame.page.records, hasMore: Boolean(frame.page.hasMore) };
  }
  return null;
}

// A dormant runtime has no socket. Keep one read-only stream per mounted
// session, then hand it over to live follow only after a positive ready probe.
export function offlineSessions({ bridge, ids, changed, isDormant = () => false }) {
  function releaseWaiter(watch) {
    if (!watch.readyWaiter) return;
    watch.readyWaiter.abort();
    watch.readyWaiter = null;
  }

  function disconnect(watch) {
    releaseWaiter(watch);
    if (!watch.offline) return;
    watch.offline.abort();
    watch.offline = null;
    changed(watch.client, false);
  }

  function ready(watch, capabilities) {
    watch.dormant = false;
    watch.client.updateCapabilities(capabilities);
    setClientState(watch.client, 'Connected', 'active', 'online');
    disconnect(watch);
  }

  async function directory(watch, sync, update, signal) {
    const { client } = watch;
    const result = await bridge.readOffline(readAddress(client));
    if (signal.aborted) return;
    ids.assertLive(client);
    if (!result.ok) throw new EnvClientError(result.code || 'target/offline', '未能读取已暂停的云端会话');
    if (!watch.offline) {
      watch.offline = new AbortController();
      setClientState(client, 'Sleeping', 'sleeping', 'online');
      changed(client, true);
    }
    const { sessions, workspace } = result.value;
    sync(watch, ids.project(client, 'session/list', { items: sessions }).items);
    update(watch, { type: 'baseline', value: workspace });
  }

  function call(watch, endpoint, id) {
    if (endpoint === 'session/projections' && watch.sessions.has(id)) {
      return { ok: true, value: watch.sessions.get(id).projections };
    }
    return { ok: false, error: { code: 'RUNTIME_NOT_RUNNING', message: '云端已暂停，请先启动云端或切回本机', details: {} } };
  }

  async function* follow(watch, endpoint, request, signal, uplink) {
    const { client, controller } = watch;
    const sessionId = requestAddress(request).sessionId;
    if ((endpoint !== 'session/follow' && endpoint !== 'session/readOpen') || !sessionId) {
      throw new EnvClientError('RUNTIME_NOT_RUNNING', '云端已暂停');
    }
    const closed = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]);
    let lastCursor;
    let lastOfflineSnapshot = null;
    while (!closed.aborted && (watch.offline || isDormant(watch))) {
      if (!watch.offline) {
        if (watch.offlinePromise) {
          await Promise.race([watch.offlinePromise, untilAborted(closed)]);
          continue;
        }
        if (!watch.readyWaiter || watch.readyWaiter.signal.aborted) {
          watch.readyWaiter = new AbortController();
        }
        await untilAborted(AbortSignal.any([closed, watch.readyWaiter.signal]));
        continue;
      }
      const stop = AbortSignal.any([closed, watch.offline.signal]);
      const interrupted = untilAborted(stop);
      const readPromise = Promise.resolve().then(() => bridge.readOffline({ ...readAddress(client), sessionId }));
      readPromise.catch(() => {});
      const result = await Promise.race([readPromise, interrupted]);
      if (stop.aborted) continue;
      ids.assertLive(client);
      if (!result.ok) throw new EnvClientError(result.code || 'target/offline', '未能读取已暂停的云端会话');
      const frame = result.value.frame;
      if (typeof frame?.cursor === 'number') lastCursor = frame.cursor;
      const captured = captureOfflineSnapshot(frame);
      if (captured) lastOfflineSnapshot = captured;
      yield frame;
      await interrupted;
    }
    if (closed.aborted) return;
    ids.assertLive(client);
    const readMode = sessionReadMode(client, sessionId);
    const liveEndpoint = readMode === 'readOpen' ? 'session/readOpen' : endpoint;
    const liveRequest = buildHandoffRequest(request, liveEndpoint, lastCursor);
    for await (const frame of client.rpc.open('/api', liveEndpoint, liveRequest, closed, uplink)) {
      const adapted = adaptReadFrame(frame, endpoint, liveEndpoint, lastCursor, lastOfflineSnapshot);
      if (adapted !== null) yield adapted;
    }
  }

  return { call, directory, disconnect, follow, ready };
}
