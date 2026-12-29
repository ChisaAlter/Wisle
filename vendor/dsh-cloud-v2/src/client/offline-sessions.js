import { EnvClientError, requestAddress } from '../../../../src/shared/env-client/environment-registry.js';

function readAddress(client) {
  const { connectionId, spaceId } = client.targetRef;
  return { connectionId, spaceId, generationId: client.generationId };
}

function untilAborted(signal) {
  return signal.aborted ? Promise.resolve() : new Promise(resolve => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

// A dormant runtime has no socket. Keep one read-only stream per mounted
// session, then hand it over to live follow only after a positive ready probe.
export function offlineSessions({ bridge, ids, changed }) {
  function disconnect(watch) {
    if (!watch.offline) return;
    watch.offline.abort();
    watch.offline = null;
    changed(watch.client, false);
  }

  function ready(watch, capabilities) {
    watch.client.updateCapabilities(capabilities);
    watch.client.setState('Connected');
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
      client.setState('Idle');
      changed(client, true);
    }
    const { sessions, workspace } = result.value;
    sync(watch, sessions.map(row => ids.session(client, row)));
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
    if (endpoint !== 'session/follow' || !sessionId) throw new EnvClientError('RUNTIME_NOT_RUNNING', '云端已暂停');
    const closed = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]);
    while (watch.offline && !closed.aborted) {
      const stop = AbortSignal.any([closed, watch.offline.signal]);
      const interrupted = untilAborted(stop);
      const result = await Promise.race([bridge.readOffline({ ...readAddress(client), sessionId }), interrupted]);
      if (stop.aborted) continue;
      ids.assertLive(client);
      if (!result.ok) throw new EnvClientError(result.code || 'target/offline', '未能读取已暂停的云端会话');
      yield result.value.frame;
      await interrupted;
    }
    if (closed.aborted) return;
    ids.assertLive(client);
    yield* client.rpc.open('/api', endpoint, request, closed, uplink);
  }

  return { call, directory, disconnect, follow, ready };
}
