import { useMemo } from 'react';
import { switchFailureText } from './switch-feedback.js';
import { awaitHydrated } from '../../../../src/shared/env-client/hydration-barrier.js';
import { wireId } from '../../../../src/shared/env-client/stream-mux.js';
import { getTargetDisplayName, useCloudV2State } from './store.js';
import { answerTransferPrompt, endpoint, projectTransfer, readTransferStatus, resolveTarget, restored } from './transfer-records.js';

function isCloudTargetKind(kind) {
  return kind === 'primary-cloud' || kind === 'other-cloud';
}

function isValidTransferEdge(src, dst) {
  if (src.connectionId === dst.connectionId && (!src.spaceId || !dst.spaceId || src.spaceId === dst.spaceId)
      && (!src.endpointId || !dst.endpointId || src.endpointId === dst.endpointId)) {
    return { ok: false, state: 'SAME_TARGET', message: '会话已在目标环境中' };
  }
  const srcCloud = isCloudTargetKind(src.kind);
  const dstCloud = isCloudTargetKind(dst.kind);
  if ((src.kind === 'local' && dstCloud) || (srcCloud && dst.kind === 'local')) return { ok: true };
  if (srcCloud && dstCloud) {
    if (src.capabilities?.crossCloudSwitches === true && dst.capabilities?.crossCloudSwitches === true) {
      return { ok: true };
    }
    return { ok: false, state: 'INVALID_ROUTE', message: '请先移回本机' };
  }
  if ((src.kind === 'local' && dst.kind === 'peer-device') || (src.kind === 'peer-device' && dst.kind === 'local')) {
    const peer = dst.kind === 'peer-device' ? dst : src;
    if (peer.capabilities?.stagedRead === true && peer.capabilities?.handoffCert === true) {
      return { ok: true };
    }
    return { ok: false, state: 'CAPABILITY_UNAVAILABLE', message: '暂不支持跨设备迁移' };
  }
  return { ok: false, state: 'INVALID_ROUTE', message: '请在本机和一个云端环境之间切换' };
}

function automationBlock(state) {
  const active = [];
  if (state?.enabledWebhooks > 0) active.push(`${state.enabledWebhooks} 项实时外部通知（运行中）`);
  if (state?.activeImRoutes > 0) active.push(`${state.activeImRoutes} 条外部消息渠道（已连接）`);
  if (state?.runningWorkers > 0) active.push(`${state.runningWorkers} 个后台执行任务（运行中）`);
  return active.length ? `请先暂停${active.join('、')}，再切换队友的运行位置。` : null;
}

function hydrationAnswer(prompt, result) {
  return {
    stage: 'ui_hydrated', opId: result.opId, nonce: prompt.nonce, hydrated: true,
    targetKey: result.targetKey, clientSessionKey: result.clientSessionKey,
    resolvedModelId: result.resolvedModelId, appliedSeq: result.appliedSeq,
  };
}

// An operation owns its own intent, acknowledgements and retained destination.
// Session ids cannot correlate events: return trips can reuse an existing id.
export function createSwitchTransactionController(store, host = {}) {
  const bridge = store.bridge;
  const operations = new Map();
  const pendingModelSyncEntities = new Set();
  const handled = new WeakSet();
  const consentQueue = new Map();
  let disposed = false;
  let trackedNavVersion = 0;
  const unsubNav = typeof host.subscribeNavigation === 'function'
    ? host.subscribeNavigation(() => { trackedNavVersion += 1; })
    : null;

  function currentActiveSessionId() {
    if (typeof host.getActiveSessionId === 'function') return host.getActiveSessionId() ?? null;
    if (typeof store.getActiveSessionId === 'function') return store.getActiveSessionId() ?? null;
    return null;
  }

  function currentNavVersion() {
    if (typeof host.getNavigationVersion === 'function') return host.getNavigationVersion();
    return typeof unsubNav === 'function' ? trackedNavVersion : null;
  }

  function captureFocus(op) {
    if (op.focusCaptured) return;
    op.focusCaptured = true;
    op.initialActiveSessionId = currentActiveSessionId();
    op.initialNavVersion = currentNavVersion();
  }

  function shouldActivateOnComplete(op, source, entityKind, entityId, record) {
    if (op.initialNavVersion !== null && currentNavVersion() !== op.initialNavVersion) return false;
    const activeNow = currentActiveSessionId();
    if (op.initialActiveSessionId === null) return activeNow === null;
    if (activeNow !== op.initialActiveSessionId) return false;
    if (entityKind === 'bot' || !source || activeNow === source) return true;
    return Boolean(record?.reverseOf && entityId && activeNow === entityId);
  }

  function operation(opId, entityId) {
    if (!operations.has(opId)) operations.set(opId, { opId, entityId, nonces: new Set() });
    const op = operations.get(opId);
    captureFocus(op);
    return op;
  }

  function owns(op, entityId = op?.entityId) {
    if (!op || disposed || operations.get(op.opId) !== op || op.entityId !== entityId) return false;
    const current = store.getState().entityLifecycles[entityId];
    return !current?.opId || current.opId === op.opId;
  }

  function release(op) {
    op?.ref?.release?.();
    if (op) op.ref = null;
  }

  function finish(op) {
    if (operations.get(op.opId) !== op) return;
    operations.delete(op.opId);
    consentQueue.delete(op.opId);
    release(op);
    if (store.getState().activeModal?.opId === op.opId) store.closeModal();
  }

  function reject(entityId, state, message) {
    if (!disposed) store.setIssue(entityId, message);
    return { ok: false, state };
  }

  function failed(op, result) {
    const req = op.request;
    const current = owns(op);
    const code = result.lastErrorCode ?? result.code ?? result.errorCode;
    const cancelled = ['TRANSFER_CANCELLED', 'TRUST_CONSENT_DENIED'].includes(code) || op.cancelled;
    op.outcome = { ok: false, opId: op.opId, state: result.state ?? (cancelled ? 'ABORTED' : 'REJECTED'), errorCode: code };
    finish(op);
    if (!req || !current) return;
    store.setEntityLifecycle(req.entityId, { lifecycle: 'ACTIVE' });
    if (cancelled) return store.setIssue(req.entityId);
    const refund = result.refundReceiptId || result.creditRefundReceiptId;
    let reason = switchFailureText(result);
    if ((code === 'MODEL_CATALOG_EMPTY' || code === 'TARGET_MODEL_UNAVAILABLE') && op.modelSyncContext?.skippedLocalOnly) {
      reason = '目标云端暂无可用模型；本机配置的模型为本地地址，无法直接同步到云端';
    } else if ((code === 'MODEL_CATALOG_EMPTY' || code === 'TARGET_MODEL_UNAVAILABLE') && op.modelSyncContext?.teamSpaceBlocked) {
      reason = '目标团队空间暂无可用模型，团队共享空间不支持自动同步个人本机密钥';
    }
    const meta = {
      ...(code ? { code } : {}),
      ...(op.opId ? { opId: op.opId } : {}),
      ...(req.dstTarget?.displayName || req.dstTarget?.origin ? { target: req.dstTarget.displayName || req.dstTarget.origin } : {}),
    };
    store.setIssue(req.entityId, `切换失败，${reason}${refund ? ' · 未扣除点数' : ''}`, () => switchEntity(req), meta);
  }

  function acceptResult(op, res) {
    const record = res?.transfer ?? res?.entry;
    const state = record?.state ?? res?.state;
    const { entityId } = op;
    if (!owns(op, entityId)) {
      finish(op);
      return;
    }
    if (!state || (res.opId && res.opId !== op.opId) || (record?.opId && record.opId !== op.opId) ||
        (record?.entityId && entityId !== record.entityId)) return;
    const event = {
      entityId, code: res.code ?? res.errorCode, ...record, opId: op.opId, state,
      destinationVerified: (res.destinationVerified ?? record?.destinationVerified) === true,
      refundReceiptId: res.refundReceiptId ?? record?.refundReceiptId,
    };
    if (res.snapshot) store.applySnapshot(res.snapshot);
    if (!owns(op, entityId)) return finish(op);
    const current = store.getState().entityLifecycles[entityId];
    const next = projectTransfer(event, current);
    if (current && next === current) return;
    if (entityId) store.setEntityLifecycle(entityId, next);
    void processTransferRecord(event);
  }

  // The normal state snapshot omits terminal rows. A missing reply must be
  // resolved by id before either unlocking the source or retrying a write.
  async function reconcile(op, cause) {
    const { opId, entityId } = op;
    if (!owns(op)) return op.outcome;
    const lookup = await readTransferStatus(bridge, op);
    if (!owns(op)) return op.outcome;
    if (lookup) {
      const row = lookup.transfer;
      acceptResult(op, lookup);
      return op.outcome ?? { ok: false, state: row.state, opId, errorCode: row.lastErrorCode };
    }
    if (lookup === null && !op.started && op.request) {
      failed(op, cause ?? op.rejection ?? { code: 'TRANSFER_NOT_FOUND' });
      if (op.outcome.errorCode === 'ENTITY_TRANSFER_IN_PROGRESS') await store.refresh();
      return op.outcome;
    }
    // A rejected request which never entered the journal has no remote
    // commit to recover. Keep compatibility with Hosts without status lookup.
    if (!bridge?.transferStatus && cause?.ok === false && !op.started) {
      failed(op, cause);
      if (cause.code === 'ENTITY_TRANSFER_IN_PROGRESS') await store.refresh();
      return op.outcome;
    }
    if (cause) op.rejection = cause;
    op.uncertain = true;
    store.setEntityLifecycle(entityId, { lifecycle: 'CONFIRMING', opId });
    await store.refresh();
    return op.outcome ?? { ok: false, state: 'CONFIRMING', opId };
  }

  async function switchEntity(req) {
    store.closeTargetMenu();
    const { entityId, entityKind = 'session', botAutomationState } = req;
    const current = store.getState().entityLifecycles[entityId];
    if ((current && current.lifecycle !== 'ACTIVE') || pendingModelSyncEntities.has(entityId)) {
      return { ok: false, state: 'BUSY', opId: current?.opId };
    }
    const block = entityKind === 'bot' && automationBlock(botAutomationState);
    if (block) return reject(entityId, 'BLOCKED_AUTOMATION', block);
    store.setIssue(entityId);
    const state = store.getState();
    const src = resolveTarget(state, req.srcTarget, true);
    const dst = resolveTarget(state, req.dstTarget);
    if (!entityId || !src) return reject(entityId, 'SOURCE_UNAVAILABLE', '无法确认原环境，请重新连接后再切换');
    if (!dst) return reject(entityId, 'TARGET_UNAVAILABLE', '目标环境不可用，请检查账号和空间');
    const edge = isValidTransferEdge(src, dst);
    if (!edge.ok) return reject(entityId, edge.state, edge.message);
    if (!bridge?.transferStart) return reject(entityId, 'UNAVAILABLE', '当前环境不支持切换运行位置');
    const bound = store.registry.resolveSessionTarget(entityId);
    if (entityKind === 'session' && bound && bound !== src.targetKey) return reject(entityId, 'SOURCE_MISMATCH', '会话所在的空间已变化');
    const native = store.registry.nativeSessionId(entityId);
    if (entityKind === 'session' && src.transport === 'desktop-ipc' && !native) {
      return reject(entityId, 'SOURCE_UNAVAILABLE', '原会话尚未加载，请先打开会话');
    }
    let modelSyncContext = null;
    if (dst.kind !== 'local' && typeof bridge?.modelSyncPrepare === 'function'
        && typeof store.ensureModelSyncConsent === 'function') {
      pendingModelSyncEntities.add(entityId);
      try {
        modelSyncContext = await store.ensureModelSyncConsent(dst);
      } finally {
        pendingModelSyncEntities.delete(entityId);
      }
      if (disposed || !modelSyncContext?.proceed) return { ok: false, state: 'ABORTED' };
    }
    const opId = wireId();
    const op = operation(opId, entityId);
    op.modelSyncContext = modelSyncContext;
    op.request = { ...req, entityKind, srcTarget: src, dstTarget: dst };
    store.setEntityLifecycle(entityId, {
      lifecycle: 'SWITCHING', opId, dstKind: dst.kind, dstDisplayName: getTargetDisplayName(dst),
      transfer: { entityId, opId, state: 'PREPARING', canCancel: true },
    });
    try {
      const res = await bridge.transferStart({
        opId, entityId, entityKind, srcTarget: endpoint(src), dstTarget: endpoint(dst),
        ...(native && entityKind === 'session' ? { sourceNativeSessionId: native } : {}),
        ...(req.coldExport || (src.generationId && state.offlineTargets?.[src.targetKey] === src.generationId)
          ? { coldExport: true } : {}),
        ...(botAutomationState ? { botAutomationState } : {}),
      });
      if (op.outcome) return op.outcome;
      const row = res?.transfer ?? res?.entry;
      const status = row?.state ?? res?.state;
      if (!owns(op)) {
        finish(op);
        return { ok: false, state: status ?? 'SUPERSEDED', opId };
      }
      if (!status || (res.opId && res.opId !== opId) || (row?.opId && row.opId !== opId) || (row?.entityId && row.entityId !== entityId)) {
        return reconcile(op, res);
      }
      acceptResult(op, res);
      if (status === 'COMPLETED' && !op.outcome) return reconcile(op, res);
      return op.outcome ?? { ok: res.ok === true, state: status, opId, errorCode: res.code ?? res.errorCode };
    } catch {
      return op.outcome ?? reconcile(op);
    }
  }

  function showNextConsent() {
    if (disposed || store.getState().activeModal || !consentQueue.size) return;
    store.openModal(consentQueue.values().next().value);
  }

  function requestConsent(op, transfer, prompt) {
    const target = op.request?.dstTarget ?? transfer.dstTarget;
    const origin = prompt.dstOrigin || target?.origin;
    const matched = store.getState().otherClouds.find((c) => c.origin === origin);
    consentQueue.set(op.opId, {
      kind: 'external-confirm', opId: op.opId, nonce: prompt.nonce,
      entityId: transfer.entityId, displayName: op.request?.displayName || '当前对话',
      targetCloud: { name: matched?.name || target?.displayName || '外部云端', origin, trust: '外部云端' },
      audit: prompt.audit ?? null,
    });
    showNextConsent();
  }

  async function respondTrustConsent({ opId, nonce, approved }) {
    const item = consentQueue.get(opId);
    const entityId = item?.entityId;
    if (!item || item.nonce !== nonce || !bridge?.transferRespond) return { ok: false };
    if (approved && (!item.audit?.scanned || item.audit.gitSecretBlocked || !item.targetCloud.origin)) {
      return reject(entityId, 'AUDIT_REQUIRED', '没有完整的隐私检查结果，已阻止传输');
    }
    const op = operations.get(opId);
    if (!owns(op, entityId)) return { ok: false };
    if (!approved) op.cancelled = true;
    consentQueue.delete(opId);
    store.closeModal();
    const current = () => owns(op) && op.nonce === nonce;
    const { response, lookup } = await answerTransferPrompt(bridge, op, {
      opId, stage: 'trust_consent', nonce, approved: Boolean(approved),
    }, current);
    if (lookup && current()) acceptResult(op, lookup);
    if (current() && !response?.ok && !lookup) {
      return reject(entityId, 'CONFIRMATION_FAILED', '未收到确认结果，请重新检查连接');
    }
    return response ?? op.outcome ?? { ok: false };
  }

  async function hydrate(op, transfer, prompt) {
    const { opId } = op;
    const { nonce, clientSessionKey, targetKey, targetThroughSeq, model } = prompt;
    const current = () => owns(op) && op.nonce === nonce;
    const client = store.registry.get(targetKey);
    let answer;
    try {
      if (prompt.nativeSessionId) await host.prepareDestination?.({ ...prompt, entityKind: transfer.entityKind, entityId: transfer.entityId });
      if (!current()) return;
      release(op);
      op.ref = host.retainSession(clientSessionKey, { ...prompt, opId });
      const result = await awaitHydrated(op.ref, {
        opId, clientSessionKey, targetKey, targetThroughSeq, model,
        allowDefaultFallback: prompt.allowDefaultFallback === true || !model, timeoutMs: prompt.timeoutMs ?? 20_000,
        resolveTargetCatalog: host.resolveTargetCatalog,
      });
      if (!current()) return;
      // The COMPLETED notification may arrive before invoke() returns.
      if (client && client !== store.registry.get(targetKey)) throw new Error('目标连接已更换');
      op.verified = { ...result, client };
      answer = hydrationAnswer(prompt, result);
    } catch (error) {
      if (!current()) return;
      op.verified = null;
      release(op);
      answer = {
        opId, nonce, stage: 'ui_hydrated', hydrated: false,
        errorCode: error?.code || 'HYDRATION_FAILED',
        errorMessage: String(error?.message || '未能验证目标会话').slice(0, 1024),
      };
    }

    // Losing the reply to a successful load must not undo the retained
    // session or send a contradictory negative acknowledgment.
    const result = await answerTransferPrompt(bridge, op, answer, current);
    if (!current() || result.response?.ok) return;
    if (result.rejected && answer.hydrated) {
      op.verified = null;
      release(op);
      await answerTransferPrompt(bridge, op, {
        opId, nonce, stage: 'ui_hydrated', hydrated: false,
        errorCode: result.response.code, errorMessage: '目标会话信息与本次切换不一致',
      }, current);
    } else if (result.lookup) {
      acceptResult(op, result.lookup);
    } else {
      await reconcile(op);
    }
  }

  function completed(op, record) {
    const result = op.verified;
    const sessionId = record.targetClientSessionKey ?? record.targetSessionId;
    const targetKey = record.dstTargetKey ?? record.dstTarget?.targetKey;
    if (!result || result.clientSessionKey !== sessionId || result.targetKey !== targetKey) return;
    if (result.client && result.client !== store.registry.get(targetKey)) return;
    const source = record.sourceSessionId ?? op.request?.sourceSessionId ?? record.entityId;
    const entityId = record.entityId ?? op.request?.entityId;
    const entityKind = record.entityKind ?? op.request?.entityKind;
    const state = store.getState();
    const target = state.targets.find((row) => row.targetKey === targetKey) ?? record.dstTarget ?? op.request?.dstTarget;
    if (!target || target.available === false) return;
    const current = state.entityLifecycles[entityId];
    if (current?.opId && current.opId !== op.opId) return;
    try {
      const shouldActivate = shouldActivateOnComplete(op, source, entityKind, entityId, record);
      const replacing = Boolean(source && source !== sessionId && (entityKind !== 'bot' || source !== entityId));
      if (replacing && typeof host.replaceSessionTab === 'function') {
        host.replaceSessionTab(source, sessionId, { targetKey, activate: shouldActivate });
      } else {
        if (shouldActivate) host.activateSessionTab(sessionId, { targetKey });
        if (replacing) host.retireSessionTab?.(source);
      }
      store.setEntityTarget(sessionId, target);
      if (entityKind === 'bot') store.setEntityTarget(entityId, target);
      if (entityId) store.setEntityLifecycle(entityId, { lifecycle: 'ACTIVE', opId: op.opId, transfer: record });
      host.onMoved?.({ ...record, source, sessionId, target });
      store.setIssue(entityId);
    } catch {
      store.setIssue(entityId, '目标会话已就绪，请从侧栏重新打开');
    }
  }

  async function processTransferRecord(tr) {
    if (disposed || !tr?.opId || handled.has(tr)) return;
    handled.add(tr);
    const prompt = tr.pendingPrompt;
    const hasPrompt = prompt?.nonce && (!prompt.opId || prompt.opId === tr.opId);
    const current = store.getState().entityLifecycles[tr.entityId];
    if (current?.opId && current.opId !== tr.opId) {
      const superseded = operations.get(tr.opId);
      if (superseded) finish(superseded);
      return;
    }
    const op = hasPrompt ? operation(tr.opId, tr.entityId) : operations.get(tr.opId);
    if (!owns(op, tr.entityId)) return; // Historical receipts cannot cause navigation.
    if (tr.state !== 'PREPARING') op.started = true;
    op.uncertain = tr.state === 'COMPLETED' && tr.destinationVerified !== true;
    if (hasPrompt && !op.nonces.has(prompt.nonce)) {
      op.nonce = prompt.nonce;
      op.nonces.add(prompt.nonce);
      if (prompt.stage === 'trust_consent') return requestConsent(op, tr, prompt);
      if (prompt.stage === 'ui_hydrated') return hydrate(op, tr, prompt);
    }
    if (tr.state === 'COMPLETED' && tr.destinationVerified === true) {
      op.outcome = { ok: true, state: tr.state, opId: op.opId };
      completed(op, tr);
      finish(op);
    } else if (restored(tr.state)) {
      failed(op, tr);
    } else if (['CONFIRMING', 'COMMITTED_UNHEALTHY', 'ROLLING_BACK'].includes(tr.state)) {
      release(op);
      op.verified = null;
    }
  }

  async function cancelTransfer(opId, entityId) {
    if (!opId || !bridge?.transferCancel) return reject(entityId, 'UNAVAILABLE', '无法取消此次切换');
    const op = operations.get(opId);
    if (op) op.cancelled = true;
    try {
      const res = await bridge.transferCancel({ opId });
      if (disposed || (op && !owns(op, entityId))) return res;
      if (res?.ok && restored(res.state) && op) failed(op, res);
      else if (res?.ok && !res?.alreadyTerminal) {
        const cur = store.getState().entityLifecycles[entityId];
        if (cur?.opId === opId && cur.lifecycle === 'SWITCHING') {
          store.setEntityLifecycle(entityId, {
            ...cur,
            transfer: { ...(cur.transfer || { opId, entityId }), canCancel: false, cancelling: true },
          });
        }
      }
      if (!res?.ok || (res?.alreadyTerminal && !restored(res.state))) {
        if (op) op.cancelled = false;
        store.setIssue(entityId, '未能取消切换，正在核对当前状态');
        if (op && bridge.transferStatus) await reconcile(op, res);
        else await store.refresh();
      }
      return res;
    } catch {
      if (op && !owns(op, entityId)) return op.outcome ?? { ok: false, state: 'SUPERSEDED' };
      if (op) op.cancelled = false;
      if (op && bridge.transferStatus) await reconcile(op);
      else await store.refresh();
      if (op && !owns(op, entityId)) return op.outcome ?? { ok: false, state: 'SUPERSEDED' };
      return reject(entityId, 'CANCEL_UNCONFIRMED', '取消尚未得到确认，请稍后查看进度');
    }
  }

  async function recoverTransfer({ opId, action, entityId, displayName, newEntityId }) {
    const current = store.getState().entityLifecycles[entityId];
    if (!opId || current?.opId !== opId || disposed) return { ok: false, state: 'SUPERSEDED' };
    const op = operation(opId, entityId);
    if (op.recovering) return { ok: false, state: 'BUSY', opId };
    op.recovering = true;
    try {
      if (action === 'retryActivation' && op.uncertain && bridge?.transferStatus) {
        return await reconcile(op);
      }
      if (!bridge?.transferRecover) return reject(entityId, 'UNAVAILABLE', '无法执行恢复操作');
      const res = await bridge.transferRecover({
        opId, action, ...(newEntityId ? { newEntityId } : {}), ...(displayName ? { displayName } : {}),
      });
      if (action !== 'retryActivation' && res?.snapshot) store.applySnapshot(res.snapshot);
      if (!owns(op)) {
        finish(op);
        return op.outcome ?? res;
      }
      if (action === 'retryActivation' && (res?.transfer || res?.entry)) {
        acceptResult(op, res);
        if (!owns(op)) return op.outcome ?? res;
      }
      if (!res?.ok) {
        if (res?.code === 'TRANSFER_NOT_FOUND' && bridge.transferStatus) return await reconcile(op, res);
        store.setIssue(entityId, switchFailureText(res, '恢复操作暂未完成，请稍后重试'));
        await store.refresh();
        return res;
      }
      if (action === 'forceTakeoverFork') {
        const fork = res.forkedEntityId ?? res.newEntityId;
        if (!fork || fork === entityId) return reject(entityId, 'INVALID_FORK', '未收到分支副本的确认');
        finish(op);
        store.setEntityLifecycle(entityId, { lifecycle: 'REMOTE_OWNED', opId });
        store.registerForkLink(entityId, fork);
        host.activateSessionTab?.(fork, { targetKey: 'local' });
        store.setIssue(entityId);
      } else if (action === 'returnToLocal') {
        finish(op);
        store.setEntityLifecycle(entityId, { lifecycle: 'ACTIVE' });
      } else if (!res?.transfer && !res?.entry) {
        acceptResult(op, res);
      }
      return res;
    } catch {
      if (!owns(op)) return op.outcome ?? { ok: false, state: 'SUPERSEDED' };
      if (action === 'retryActivation' && bridge?.transferStatus) return await reconcile(op);
      await store.refresh();
      if (!owns(op)) return op.outcome ?? { ok: false, state: 'SUPERSEDED' };
      return reject(entityId, 'RECOVERY_UNCONFIRMED', '未收到恢复结果，请重新检查连接');
    } finally {
      op.recovering = false;
    }
  }

  const unsubscribe = store.subscribe(() => {
    for (const tr of store.getState().activeTransfers) void processTransferRecord(tr);
    showNextConsent();
  });

  function installGlobalBridge() {
    globalThis.__DSH_CLOUD_V2_SWITCH__ = {
      subscribe: store.subscribe,
      issue: id => store.getState().issues[id] ?? null,
      dismissIssue: id => store.setIssue(id),
      switchEntity,
      cancelTransfer,
      recoverTransfer,
      openTargetMenu: (opts) => store.openTargetMenu({
        ...opts,
        triggerId: opts.triggerId || `bot_${opts.entityId || 'menu'}`,
        mode: opts.mode || 'active',
      }),
    };
  }

  function dispose() {
    disposed = true;
    unsubscribe();
    unsubNav?.();
    for (const op of operations.values()) release(op);
    operations.clear();
    consentQueue.clear();
    if (globalThis.__DSH_CLOUD_V2_SWITCH__?.switchEntity === switchEntity) {
      delete globalThis.__DSH_CLOUD_V2_SWITCH__;
    }
  }

  return {
    switchEntity,
    cancelTransfer,
    respondTrustConsent,
    recoverTransfer,
    processTransferRecord,
    installGlobalBridge,
    dispose,
  };
}

export function useSwitchTransaction(store, controller, entityId) {
  const lifecycle = useCloudV2State(store, (s) => (entityId ? s.entityLifecycles[entityId] ?? null : null));
  const entityTarget = useCloudV2State(store, (s) => (entityId ? s.entityTargets[entityId] ?? null : null));
  const credits = useCloudV2State(store, (s) => s.credits);

  return useMemo(() => ({
    lifecycle: lifecycle?.lifecycle || 'ACTIVE',
    transfer: lifecycle?.transfer || null,
    opId: lifecycle?.opId || lifecycle?.transfer?.opId || null,
    currentTarget: entityTarget,
    creditsRemaining: credits.remaining,
    switchEntity: (req) => controller.switchEntity(req),
    cancel: () => controller.cancelTransfer(lifecycle?.opId || lifecycle?.transfer?.opId, entityId),
    recover: (action, extra = {}) => controller.recoverTransfer({
      opId: lifecycle?.opId || lifecycle?.transfer?.opId,
      action,
      entityId,
      ...extra,
    }),
  }), [controller, credits.remaining, entityId, entityTarget, lifecycle]);
}
