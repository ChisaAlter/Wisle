import { isPeerSessionId } from './target-addresses.js';

const REMOTE_CLIENT_KEY_RE = /^[a-f0-9]{64}$/;

export function peerTargetOnline(target, devices = []) {
  const machineId = target?.originMachineId || target?.nodeId;
  if (machineId) {
    const device = (devices || []).find((d) => d?.machineId === machineId);
    if (device?.online) return true;
  }
  if (target?.originDeviceId) {
    const device = (devices || []).find((d) => d?.deviceId === target.originDeviceId);
    if (device?.online) return true;
  }
  return target?.online !== false;
}

export function resolveSessionTargetView(baseTarget, liveTarget, devices = []) {
  if (!baseTarget) return liveTarget ? { ...liveTarget } : null;
  const peer = baseTarget.kind === 'peer-device' || isPeerSessionId(baseTarget.nativeSessionId);
  if (!peer) return liveTarget ? { ...baseTarget, ...liveTarget } : baseTarget;
  return { ...baseTarget, kind: 'peer-device', online: peerTargetOnline(baseTarget, devices) };
}

export function installPeerSessionOpener(uiWorkspace, sessions, router, onError = () => {}) {
  if (!uiWorkspace || !sessions || typeof router?.ensurePeerSessionRegistered !== 'function') return () => {};
  const proto = Object.getPrototypeOf(uiWorkspace);
  const holder = proto && typeof proto.openSession === 'function' ? proto : uiWorkspace;
  const original = holder.openSession;
  if (typeof original !== 'function') return () => {};
  const inFlight = new Map();
  let disposed = false;

  holder.openSession = function openSessionWithPeerHydration(target, beforeOpen) {
    const id = typeof target === 'string' ? target : null;
    if (!id || disposed || (!isPeerSessionId(id) && !REMOTE_CLIENT_KEY_RE.test(id))) return original.call(this, target, beforeOpen);
    const byId = sessions.list?.getSnapshot?.()?.byId ?? {};
    if (byId[id]) return original.call(this, target, beforeOpen);

    let pending = inFlight.get(id);
    if (!pending) {
      pending = Promise.resolve(router.ensurePeerSessionRegistered(id)).finally(() => {
        if (inFlight.get(id) === pending) inFlight.delete(id);
      });
      inFlight.set(id, pending);
    }
    const self = this;
    return pending.then((resolvedId) => {
      if (disposed) return undefined;
      return original.call(self, resolvedId || target, beforeOpen);
    }).catch((error) => {
      if (disposed) return undefined;
      onError(error);
      return original.call(self, target, beforeOpen);
    });
  };

  const installed = holder.openSession;
  return () => {
    disposed = true;
    if (holder.openSession === installed) holder.openSession = original;
  };
}
