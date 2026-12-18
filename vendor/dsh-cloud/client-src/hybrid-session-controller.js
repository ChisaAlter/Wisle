/**
 * Cloud session badge, unified session transfer controller, overlay host,
 * context menu contribution, and session header actions.
 */

import * as React from 'react';
import { Menu } from '@deepseek-ai/dsh-client-ui-primitives';
import { SafeToast } from './SafeToast.js';
import { ChevronDownIcon, CloudOutlineIcon, LaptopIcon, ServerIcon } from './HybridIcons.js';
import { authContextOf, sameAuthContext } from './cloud-store-normalize.js';
import { reportedTarget } from './execution-location.js';
import { pickDirectoryPath, readDesktopHostname, readSessionDirectory, resolveConversationEnvironment, useSessionSshHost } from './hybrid-environment.js';
import { remoteHostRegistry } from './remote-host-registry.js';
import {
  performDirectSwitchToCloud,
  performDirectSwitchToLocal,
  readSessionMeta,
  readSessionTitle,
  reconcileCloudSwitch,
  resolveExportTargetMeta,
} from './cloud-session-switch.js';
import {
  SessionTransferModal,
  buildImportPayload,
  invokeBundleBridge,
} from './HybridModals.js';
import muxPkg from '../../../src/shared/cloud-multiplexer/index.js';

const { decodeCloudId, encodeCloudId } = muxPkg;
const h = React.createElement;

/**
 * Classify the cloud target for the session, independently of the new-chat selector.
 * @param {string} sessionId
 * @param {Record<string, any>} state
 * @param {any} [sessionMeta]
 * @returns {'cloud-local' | 'cloud-sandbox' | 'cloud-device' | 'cloud-unconfirmed' | null}
 */
export function resolveSessionBadgeKind(sessionId, state, sessionMeta) {
  const decoded = decodeCloudId(sessionId);
  if (!decoded) return null;
  const reported = reportedTarget(sessionMeta);
  const mode = reported.mode === 'cloud-unconfirmed' ? state.sessionTargets?.[sessionId] : reported.mode;
  if (mode === 'cloud-sandbox') return 'cloud-sandbox';
  if (mode !== 'cloud-local-target') return 'cloud-unconfirmed';
  const deviceId = reported.deviceId || state.sessionTargetMeta?.[sessionId]?.deviceId;
  if (!deviceId) return 'cloud-unconfirmed';
  return deviceId === state.deviceState?.deviceId ? 'cloud-local' : 'cloud-device';
}

/**
 * Rows and tabs share location semantics. Local rows don't need a cloud subscription.
 * @param {{ useCloudState: () => Record<string, any>, tab?: boolean }} deps
 */
export function createSessionRowBadge({ useCloudState, tab = false }) {
  /** @param {string} kind @param {string} label @param {string} detail @param {string} [fallbackTitle] */
  function location(kind, label, detail, fallbackTitle = label) {
    const title = detail && detail !== label ? `${label} · ${detail}` : fallbackTitle;
    const Icon = kind === 'ssh' ? ServerIcon : kind === 'local' ? LaptopIcon : CloudOutlineIcon;
    return h('span', {
      className: tab ? 'dshc-tabLocation' : 'dshc-rowLocation',
      'data-cloud-badge': kind,
      role: 'img',
      'aria-label': title,
      title,
    }, h(Icon, { size: tab ? 16 : 14 }), !tab && h('span', null, label));
  }

  /** @param {{ sessionId: string, useSessions?: Function, t: Function }} props */
  function CloudSessionRowBadgeInner({ sessionId, useSessions, t }) {
    const state = useCloudState();
    const sessionMeta = typeof useSessions === 'function'
      ? useSessions((/** @type {any} */ s) => s?.byId?.[sessionId])
      : undefined;
    const kind = resolveSessionBadgeKind(sessionId, state, sessionMeta);
    if (!kind) return null;
    if (kind === 'cloud-unconfirmed') return location(kind, t('badge.unconfirmed'), t('machine.needsReview'));
    const decoded = decodeCloudId(sessionId);
    if (kind === 'cloud-sandbox') {
      const space = state.spaces?.find((/** @type {any} */ item) => (item.spaceId || item.id) === decoded?.spaceId);
      return location(kind, t('badge.cloudSandbox'), space?.name, t('badge.cloudSandboxTitle'));
    }
    const env = resolveConversationEnvironment({
      sessionId, activeSessionDecoded: decoded, sessionMeta, state, badgeKind: kind,
      localHostname: readDesktopHostname() || t('machine.cloudLocalFiles'),
      sshHost: '', t,
    });
    const label = kind === 'cloud-local' ? t('badge.cloudLocal') : t('badge.cloudDevice');
    return location(kind, label, env.triggerLabel);
  }

  /** @param {{ sessionId: string, useSessions?: Function, t: Function }} props */
  function LocalSessionBadge({ sessionId, useSessions, t }) {
    const cwd = useSessions?.((/** @type {any} */ s) => s?.byId?.[sessionId]?.cwd);
    const remote = React.useSyncExternalStore(remoteHostRegistry.subscribe, remoteHostRegistry.getSnapshot, remoteHostRegistry.getSnapshot);
    const sshHost = useSessionSshHost(cwd, remote);
    if (sshHost) return location('ssh', t('machine.sshLabel'), sshHost);
    return location('local', t('badge.local'), readDesktopHostname() || remote.presentHostName);
  }

  /** @param {{ sessionId: string, useSessions?: Function, t: Function }} props */
  return function CloudSessionRowBadge({ sessionId, useSessions, t }) {
    if (!sessionId) return null;
    return h(decodeCloudId(sessionId) ? CloudSessionRowBadgeInner : LocalSessionBadge, { sessionId, useSessions, t });
  };
}

function resolveSpaceIdFor(cloudStore, decoded, fallback = '') {
  return decoded?.spaceId || cloudStore.getSnapshot()?.activeSpaceId || fallback || '';
}

function buildHandoffCall(cloudStore, modal, activeSpaceId, trimmedPath) {
  const targetSessionId = modal.decoded ? modal.decoded.rawId : modal.sessionId;
  if (modal.direction === 'toLocal') {
    const buildCmd = modal.buildCmd.trim();
    return cloudStore.handoffToLocal({
      spaceId: activeSpaceId,
      sessionId: targetSessionId,
      snapshotId: modal.snapshotId.trim(),
      targetRepoPath: trimmedPath,
      ...(buildCmd ? { runBuildCommand: buildCmd } : {}),
    });
  }
  return cloudStore.handoffToCloud({
    spaceId: activeSpaceId,
    sessionId: targetSessionId,
    sourceRepoPath: trimmedPath,
  });
}

/** @param {any} response @param {Function} t */
function handoffError(response, t) {
  if (response?.stale) return t('transfer.changed');
  const detail = response?.raw || response;
  const code = detail?.code || detail?.error?.code;
  if (code === 'HANDOFF_TARGET_MODIFIED') return t('handoff.conflict');
  if (code === 'CLOUD_SESSION_CHANGED') return t('transfer.changed');
  return response?.error || response?.message || t('handoff.failed');
}

/** @param {any} data @param {boolean} local @param {string} path @param {Function} t */
function handoffReceipt(data, local, path, t) {
  if (local) {
    if (data.applied !== true) return null;
    const buildFailed = data.buildResult && data.buildResult.exitCode !== 0;
    return { text: t(buildFailed ? 'handoff.buildFailed' : 'handoff.applied', { path }) };
  }
  if (typeof data.handoffId !== 'string' || !data.handoffId.trim()) return null;
  return { text: t('handoff.success'), id: data.handoffId, label: t('handoff.snapshotId') };
}

/** @param {any} cloudStore @param {Record<string, any>} snapshot @param {Record<string, any>} opts @param {(() => any) | undefined} getSessions */
function resolveExportRequest(cloudStore, snapshot, opts, getSessions) {
  const modal = opts.sessionId ? null : snapshot.transfer;
  const sessionId = opts.sessionId ?? modal?.sessionId ?? '';
  const decoded = sessionId ? decodeCloudId(sessionId) : modal?.decoded;
  const activeSpaceId = resolveSpaceIdFor(cloudStore, decoded, modal?.spaceId);
  if (!activeSpaceId || !sessionId) return null;
  const sessionsSvc = opts.sessionsSvc || (typeof getSessions === 'function' ? getSessions() : null);
  const cwdPath = typeof opts.cwd === 'string' ? opts.cwd : '';
  const workspacePath = String(opts.workspacePath ?? modal?.repoPath ?? cwdPath).trim();
  const title = String(opts.title ?? modal?.title ?? readSessionTitle(sessionsSvc, sessionId)).trim();
  const sessionMeta = opts.sessionMeta ?? readSessionMeta(sessionsSvc, sessionId);
  return { sessionId, activeSpaceId, workspacePath, title, sessionMeta };
}

function resolveImportRequest(cloudStore, snapshot, opts) {
  const modal = opts.sessionId ? null : snapshot.transfer;
  const sessionId = opts.sessionId ?? modal?.sessionId ?? '';
  const decoded = sessionId ? decodeCloudId(sessionId) : modal?.decoded;
  const activeSpaceId = resolveSpaceIdFor(cloudStore, decoded, modal?.spaceId);
  const defaultCloudId = decoded ? decoded.rawId : '';
  const cloudSessionInput = String(opts.cloudSessionInput ?? modal?.cloudSessionInput ?? defaultCloudId);
  const bundleIdInput = String(opts.bundleIdInput ?? modal?.bundleIdInput ?? '');
  const workspaceInput = String(opts.workspaceInput ?? modal?.repoPath ?? '');
  return buildImportPayload({ decoded, activeSpaceId, cloudSessionInput, bundleIdInput, workspaceInput, cwd: opts.cwd });
}

function unwrapBridgeData(res) {
  return res?.result && typeof res.result === 'object' ? res.result : res || {};
}

/**
 * Shared controller coordinating direct cloud switching, `SessionTransferModal`, and `SafeToast`
 * between composer environment popup, `session`/`sessionHeader` context menus, and cloud session header menu.
 * @param {{ cloudStore: any, translate?: (key: string, vars?: Record<string, any>) => string, getSessions?: () => any, getUiWorkspace?: () => any, getWorkspaces?: () => any, onManagedTransfer?: (req: Record<string, any>) => any }} deps
 */
export function createCloudSessionController({ cloudStore, translate, getSessions, getUiWorkspace, getWorkspaces }) {
  const tFn = typeof translate === 'function' ? translate : (k) => k;
  let seq = 0;
  let snapshot = {
    transfer: /** @type {{ direction: 'toLocal' | 'toCloud', mode: 'live' | 'copy', context: ReturnType<typeof authContextOf>, sessionId: string, decoded: any, spaceId: string, repoPath: string, title: string, snapshotId: string, buildCmd: string, cloudSessionInput: string, bundleIdInput: string, advancedOpen: boolean } | null} */ (null),
    busy: false,
    switchingSessionId: /** @type {string | null} */ (null),
    switchingDirection: /** @type {'toCloud' | 'toLocal' | null} */ (null),
    pendingSwitch: /** @type {{ operationId: string, spaceId: string, sessionId: string, direction: 'toCloud' | 'toLocal', resourceKind: 'session' | 'bot', resourceId: string } | null} */ (null),
    receipt: null,
    toast: /** @type {{ id: number, kind: 'ok' | 'warning' | 'error', text: string, source: 'bundle' | 'handoff' } | null} */ (null),
  };
  const listeners = new Set();

  const emit = () => {
    for (const listener of [...listeners]) {
      try { listener(); } catch { /* Listener isolation. */ }
    }
  };
  const setSnapshot = (patch) => {
    snapshot = typeof patch === 'function' ? patch(snapshot) : { ...snapshot, ...patch };
    emit();
  };

  /** @param {{ direction?: 'toLocal' | 'toCloud', mode?: 'live' | 'copy', sessionId: string, cwd?: string, title?: string }} opts */
  const openTransfer = ({ direction, mode = 'copy', sessionId, cwd, title = '' }) => {
    if (snapshot.busy) return;
    const decoded = decodeCloudId(sessionId);
    const resolvedDirection = direction || (decoded ? 'toLocal' : 'toCloud');
    setSnapshot({
      receipt: null, toast: null,
      transfer: {
        context: authContextOf(cloudStore.getSnapshot()),
        direction: resolvedDirection,
        mode,
        sessionId,
        decoded,
        spaceId: resolveSpaceIdFor(cloudStore, decoded),
        repoPath: !decoded && typeof cwd === 'string' ? cwd : '',
        title: typeof title === 'string' ? title : '',
        snapshotId: '',
        buildCmd: '',
        cloudSessionInput: decoded ? decoded.rawId : '',
        bundleIdInput: '',
        advancedOpen: resolvedDirection === 'toLocal' && !decoded,
      },
    });
  };

  const patchTransfer = (patch) => {
    setSnapshot((prev) => (prev.transfer ? { ...prev, transfer: { ...prev.transfer, ...patch } } : prev));
  };

  const closeTransfer = () => {
    if (!snapshot.busy) setSnapshot({ transfer: null, receipt: null });
  };

  /** @param {'bundle' | 'handoff'} source @param {string} text */
  const fail = (source, text) => {
    setSnapshot({
      busy: false,
      switchingSessionId: null,
      switchingDirection: null,
      pendingSwitch: null,
      toast: { id: ++seq, kind: 'error', text, source },
    });
  };

  /** @param {string} spaceId @param {'bundle' | 'handoff'} source */
  const begin = (spaceId, source) => {
    if (snapshot.busy || snapshot.receipt) return false;
    const before = snapshot.transfer?.context;
    const current = authContextOf(cloudStore.getSnapshot());
    if ((before && !sameAuthContext(before, current, { checkSpace: Boolean(before.activeSpaceId) }))
        || (current.activeSpaceId && current.activeSpaceId !== spaceId)) {
      fail(source, tFn('transfer.changed'));
      return false;
    }
    setSnapshot({ busy: true, toast: null });
    return true;
  };

  /** @param {string} spaceId @param {string} sessionId @param {'toCloud' | 'toLocal'} [direction] */
  const beginDirect = (spaceId, sessionId, direction = 'toCloud') => {
    if (snapshot.busy || snapshot.pendingSwitch) return false;
    const current = authContextOf(cloudStore.getSnapshot());
    if (current.activeSpaceId && current.activeSpaceId !== spaceId) {
      fail('bundle', tFn('transfer.changed'));
      return false;
    }
    setSnapshot({
      busy: true,
      switchingSessionId: sessionId,
      switchingDirection: direction,
      pendingSwitch: null,
      toast: null,
    });
    return true;
  };

  /** @param {{ operationId: string, spaceId: string, sessionId: string, direction: 'toCloud' | 'toLocal', resourceKind: 'session' | 'bot', resourceId: string, text: string }} info */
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
        resourceId: info.resourceId,
      },
      toast: { id: ++seq, kind: 'warning', text: info.text, source: 'bundle' },
    });
  };

  /** @param {string} text @param {Record<string, any>} [meta] */
  const finishDirect = (text, meta = {}) => {
    setSnapshot({
      busy: false,
      switchingSessionId: null,
      switchingDirection: null,
      pendingSwitch: null,
      toast: { id: ++seq, kind: meta.openFailed ? 'warning' : 'ok', text, source: 'bundle' },
    });
  };

  /** @param {Record<string, any>} [opts] */
  const resolveActiveServices = (opts = {}) => ({
    sessionsSvc: opts.sessionsSvc || (typeof getSessions === 'function' ? getSessions() : null),
    uiWorkspaceSvc: opts.uiWorkspaceSvc || (typeof getUiWorkspace === 'function' ? getUiWorkspace() : null),
    workspacesSvc: opts.workspacesSvc || (typeof getWorkspaces === 'function' ? getWorkspaces() : null),
  });

  /** @param {Record<string, any>} [opts] */
  const switchToCloud = async (opts = {}) => performDirectSwitchToCloud({
    cloudStore,
    sessionId: String(opts.sessionId || '').trim(),
    botId: typeof opts.botId === 'string' ? opts.botId : '',
    cwd: typeof opts.cwd === 'string' ? opts.cwd : '',
    title: typeof opts.title === 'string' ? opts.title : '',
    sessionMeta: opts.sessionMeta,
    ...resolveActiveServices(opts),
    beginDirect,
    markConfirming,
    finishDirect,
    failDirect: (text) => fail('bundle', text),
    t: tFn,
  });

  /** @param {Record<string, any>} [opts] */
  const switchToLocal = async (opts = {}) => performDirectSwitchToLocal({
    cloudStore,
    sessionId: String(opts.sessionId || '').trim(),
    botId: typeof opts.botId === 'string' ? opts.botId : '',
    cwd: typeof opts.cwd === 'string' ? opts.cwd : '',
    title: typeof opts.title === 'string' ? opts.title : '',
    sessionMeta: opts.sessionMeta,
    ...resolveActiveServices(opts),
    beginDirect,
    markConfirming,
    finishDirect,
    failDirect: (text) => fail('bundle', text),
    t: tFn,
  });

  /** @param {{ operationId?: string, spaceId?: string, sessionsSvc?: any, uiWorkspaceSvc?: any, workspacesSvc?: any }} [opts] */
  const reconcilePendingSwitch = async (opts = {}) => {
    const pending = /** @type {Record<string, any>} */ (snapshot.pendingSwitch || {});
    const operationId = String(opts.operationId || pending.operationId || '').trim();
    if (!operationId) return { ok: false };
    const spaceId = String(opts.spaceId || pending.spaceId || cloudStore.getSnapshot()?.activeSpaceId || '');
    const sessionId = pending.sessionId || '';
    return reconcileCloudSwitch({
      operationId,
      spaceId,
      direction: pending.direction || 'toCloud',
      sessionId,
      resourceKind: pending.resourceKind || 'session',
      resourceId: pending.resourceId || sessionId,
      cloudStore,
      ...resolveActiveServices(opts),
      markConfirming,
      finishDirect,
      failDirect: (text) => fail('bundle', text),
      t: tFn,
    });
  };

  const submitHandoff = async () => {
    const modal = snapshot.transfer;
    if (!modal) return;
    const trimmedPath = modal.repoPath.trim();
    const local = modal.direction === 'toLocal';
    const space = modal.spaceId || resolveSpaceIdFor(cloudStore, modal.decoded);
    if (!trimmedPath || !space || (local && !modal.snapshotId.trim()) || !begin(space, 'handoff')) return;
    try {
      const res = await buildHandoffCall(cloudStore, modal, space, trimmedPath);
      const data = unwrapBridgeData(res);
      const receipt = res?.ok === false || data.ok === false ? null : handoffReceipt(data, local, trimmedPath, tFn);
      if (receipt) setSnapshot({ busy: false, receipt });
      else fail('handoff', handoffError(res, tFn));
    } catch (err) {
      fail('handoff', handoffError(err, tFn));
    }
  };

/** @param {any} cloudStore @param {string} spaceId @param {any} sessionId @param {Record<string, any>} data */
function recordExportedSessionTarget(cloudStore, spaceId, sessionId, data) {
  if (typeof sessionId !== 'string' || !sessionId.trim() || !spaceId) return;
  const virtualId = decodeCloudId(sessionId) ? sessionId : encodeCloudId(spaceId, sessionId.trim());
  const target = resolveExportTargetMeta(data, spaceId);
  cloudStore.recordSessionTarget?.(virtualId, target.mode, { spaceId: target.spaceId, deviceId: target.deviceId });
}

/** @param {any} res @param {(key: string, vars?: Record<string, any>) => string} tFn */
function formatBundleError(res, tFn) {
  if (res.stale) return tFn('transfer.changed');
  return res.error ? tFn('bundle.failed', { error: res.error }) : tFn('bundle.unconfirmed');
}

/** @param {boolean} exporting @param {Record<string, any>} data */
function resolveCopyResultId(exporting, data) {
  const sessionId = exporting ? data.cloudSessionId || data.sessionId : data.localSessionId || data.sessionId;
  const id = sessionId || (exporting && data.bundleId);
  return { sessionId, id };
}

  /** @param {'exportSessionToCloud' | 'importSessionFromCloud'} method @param {Record<string, any>} payload */
  async function copySession(method, payload) {
    if (!begin(payload.spaceId, 'bundle')) return;
    const res = await invokeBundleBridge(cloudStore, method, payload);
    const data = unwrapBridgeData(res);
    const exporting = method === 'exportSessionToCloud';
    const { sessionId, id } = resolveCopyResultId(exporting, data);
    if (res.ok === false || data.ok === false || typeof id !== 'string' || !id.trim() || id === payload.sessionId) {
      fail('bundle', formatBundleError(res, tFn));
      return;
    }
    if (exporting) recordExportedSessionTarget(cloudStore, payload.spaceId, sessionId, data);
    const text = tFn(exporting ? 'bundle.exportSuccess' : 'bundle.importSuccess', { id });
    setSnapshot({
      busy: false,
      ...(exporting && snapshot.transfer
        ? { receipt: { text: tFn('bundle.saved'), id, label: tFn(sessionId ? 'bundle.sessionId' : 'bundle.copyId') } }
        : { transfer: null }),
      toast: { id: ++seq, kind: 'ok', text, source: 'bundle' },
    });
  }

  /** @param {Record<string, any>} [opts] */
  const runExportBundle = async (opts = {}) => {
    const req = resolveExportRequest(cloudStore, snapshot, opts, getSessions);
    if (!req) return;
    await copySession('exportSessionToCloud', {
      localSessionId: req.sessionId,
      sessionId: req.sessionId,
      spaceId: req.activeSpaceId,
      ...(req.workspacePath ? { cwd: req.workspacePath, workspacePath: req.workspacePath } : {}),
      ...(req.title ? { title: req.title } : {}),
    });
  };

  const runImportBundle = async (opts = {}) => {
    const built = resolveImportRequest(cloudStore, snapshot, opts);
    if (built) await copySession('importSessionFromCloud', built.payload);
  };

  const submitTransfer = async () => {
    const modal = snapshot.transfer;
    if (!modal) return;
    if (modal.mode === 'live') {
      await submitHandoff();
      return;
    }
    if (modal.direction === 'toLocal') {
      await runImportBundle();
      return;
    }
    await runExportBundle();
  };

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    openTransfer,
    patchTransfer,
    closeTransfer,
    submitTransfer,
    switchToCloud,
    switchToLocal,
    reconcilePendingSwitch,
    openHandoff({ mode, sessionId, cwd }) {
      openTransfer({ direction: mode, mode: 'live', sessionId, cwd });
    },
    patchHandoff: patchTransfer,
    closeHandoff: closeTransfer,
    openBundlePanel({ sessionId, cwd }) {
      const decoded = decodeCloudId(sessionId);
      openTransfer({ direction: decoded ? 'toLocal' : 'toCloud', mode: 'copy', sessionId, cwd });
    },
    patchBundle(patch) {
      const next = { ...patch };
      if ('workspaceInput' in next) {
        next.repoPath = next.workspaceInput;
        delete next.workspaceInput;
      }
      patchTransfer(next);
    },
    closeBundlePanel: closeTransfer,
    dismissToast() {
      setSnapshot({ toast: null });
    },
    submitHandoff,
    runExportBundle,
    runImportBundle,
  };
}

/** @param {Record<string, any>} props */
function buildTransferModalProps({ transfer, receipt, activeSpaceId, isBusy, sessionController, onBrowseFolder, translate }) {
  return {
    open: Boolean(transfer), receipt,
    direction: transfer ? transfer.direction : 'toCloud',
    mode: transfer ? transfer.mode : 'live',
    setMode: (nextMode) => sessionController.patchTransfer({ mode: nextMode }),
    activeSpaceId,
    isCloudSession: Boolean(transfer && transfer.decoded),
    repoPath: transfer ? transfer.repoPath : '',
    setRepoPath: (v) => sessionController.patchTransfer({ repoPath: v }),
    onBrowseFolder,
    snapshotId: transfer ? transfer.snapshotId : '',
    setSnapshotId: (v) => sessionController.patchTransfer({ snapshotId: v }),
    buildCmd: transfer ? transfer.buildCmd : '',
    setBuildCmd: (v) => sessionController.patchTransfer({ buildCmd: v }),
    cloudSessionInput: transfer ? transfer.cloudSessionInput : '',
    setCloudSessionInput: (v) => sessionController.patchTransfer({ cloudSessionInput: v }),
    bundleIdInput: transfer ? transfer.bundleIdInput : '',
    setBundleIdInput: (v) => sessionController.patchTransfer({ bundleIdInput: v }),
    advancedOpen: Boolean(transfer && transfer.advancedOpen),
    setAdvancedOpen: (next) => sessionController.patchTransfer({ advancedOpen: Boolean(next) }),
    busy: isBusy,
    onClose: () => sessionController.closeTransfer(),
    onConfirm: () => sessionController.submitTransfer(),
    t: translate,
  };
}

/**
 * Create `shell.overlay` host rendering unified `SessionTransferModal` and non-layout-shifting `SafeToast`.
 * @param {{ cloudStore?: any, useCloudState: () => Record<string, any>, sessionController: ReturnType<typeof createCloudSessionController>, getUiWorkspace?: () => any }} deps
 */
export function createCloudSessionOverlayHost({ useCloudState, sessionController, getUiWorkspace }) {
  /** @param {{ t: Function }} props */
  return function CloudSessionOverlayHost({ t }) {
    const cloudState = useCloudState();
    const ui = React.useSyncExternalStore(sessionController.subscribe, sessionController.getSnapshot, sessionController.getSnapshot);
    const translate = typeof t === 'function' ? t : (k) => k;
    const isBusy = Boolean(cloudState.busy || ui.busy);
    const transfer = ui.transfer;
    const activeSpaceId = (transfer && transfer.spaceId) || cloudState.activeSpaceId || '';

    const handleBrowseFolder = async () => {
      try {
        const chosen = await pickDirectoryPath(typeof getUiWorkspace === 'function' ? getUiWorkspace() : null);
        if (chosen) {
          sessionController.patchTransfer({ repoPath: chosen });
        }
      } catch {
        /* Ignore cancelled or failed folder pick inside modal. */
      }
    };

    return h(
      React.Fragment,
      null,
      ui.toast
        ? h(SafeToast, {
          key: `cloud-session-toast:${ui.toast.id}`,
          text: ui.toast.text,
          tone: ui.toast.kind === 'error' ? 'error' : (ui.toast.kind === 'warning' ? 'warning' : 'success'),
          holdMs: ui.toast.kind === 'error' ? 5500 : 4000,
          onDone: () => sessionController.dismissToast(),
        })
        : null,
      h(SessionTransferModal, buildTransferModalProps({
        transfer,
        receipt: ui.receipt,
        activeSpaceId,
        isBusy,
        sessionController,
        onBrowseFolder: () => { void handleBrowseFolder(); },
        translate,
      })),
    );
  };
}

/** @param {{ decoded: any, sessionId: string, cwd: string, title: string, sessionMeta: any, sessionsSvc: any, uiWorkspaceSvc: any, controller: any, t: Function }} opts */
function buildContextMenuChildren({ decoded, sessionId, cwd, title, sessionMeta, sessionsSvc, uiWorkspaceSvc, controller, t }) {
  if (decoded) {
    return [
      {
        id: 'switch-to-local',
        label: t('sessionEnv.switchToLocal'),
        run: () => {
          if (typeof controller.switchToLocal === 'function') {
            void controller.switchToLocal({ sessionId, cwd, title, sessionMeta, sessionsSvc, uiWorkspaceSvc });
            return;
          }
          controller.openTransfer({ direction: 'toLocal', sessionId, cwd });
        },
      },
      {
        id: 'transfer-to-local',
        label: t('transfer.moreOptions'),
        run: () => controller.openTransfer({ direction: 'toLocal', sessionId, cwd }),
      },
    ];
  }
  return [
    {
      id: 'switch-to-cloud',
      label: t('sessionEnv.switchToCloud'),
      run: () => {
        if (typeof controller.switchToCloud === 'function') {
          void controller.switchToCloud({ sessionId, cwd, title, sessionMeta, sessionsSvc, uiWorkspaceSvc });
          return;
        }
        controller.openTransfer({ direction: 'toCloud', sessionId, cwd, title });
      },
    },
    {
      id: 'transfer-to-cloud',
      label: t('transfer.moreOptions'),
      run: () => controller.openTransfer({ direction: 'toCloud', sessionId, cwd, title }),
    },
    {
      id: 'transfer-from-cloud',
      label: t('sessionEnv.moveToLocal'),
      run: () => controller.openTransfer({ direction: 'toLocal', sessionId, cwd }),
    },
  ];
}

/**
 * Build a `ctx.contextMenus.register(...)` entry for `session` / `sessionHeader`.
 * @param {{ target: 'session' | 'sessionHeader', cloudStore: any, controller: ReturnType<typeof createCloudSessionController>, getSessions?: () => any, getUiWorkspace?: () => any, observeLocale?: any, t: Function }} opts
 */
export function createCloudSessionMenuContribution({ target, cloudStore, controller, getSessions, getUiWorkspace, observeLocale, t }) {
  return {
    id: 'dsh-cloud.session-actions',
    target,
    order: 520,
    observe: () => [
      cloudStore,
      ...(observeLocale && typeof observeLocale.subscribe === 'function' ? [observeLocale] : []),
    ],
    resolve: ({ sessionId }) => {
      const state = cloudStore.getSnapshot();
      if (!cloudStore.isAvailable() || !state.signedIn || !sessionId) return [];
      const sessionsSvc = typeof getSessions === 'function' ? getSessions() : null;
      const sessionMeta = readSessionMeta(sessionsSvc, sessionId);
      const decoded = decodeCloudId(sessionId);
      const cwd = readSessionDirectory(sessionsSvc, sessionId);
      const title = readSessionTitle(sessionsSvc, sessionId);
      const uiWorkspaceSvc = typeof getUiWorkspace === 'function' ? getUiWorkspace() : null;
      return [
        {
          id: 'cloud-group',
          label: t('contextMenu.cloudGroup'),
          icon: { key: 'dsh-cloud.cloud' },
          ...(target === 'sessionHeader' ? { separatorBefore: true } : {}),
          children: buildContextMenuChildren({ decoded, sessionId, cwd, title, sessionMeta, sessionsSvc, uiWorkspaceSvc, controller, t }),
        },
      ];
    },
  };
}

function dispatchHeaderMenuAction(itemId, { controller, sessionId, cwd }) {
  if (itemId === 'switch-to-local') {
    if (typeof controller.switchToLocal === 'function') {
      void controller.switchToLocal({ sessionId, cwd });
      return undefined;
    }
    controller.openTransfer({ direction: 'toLocal', sessionId, cwd });
  }
  if (itemId === 'transfer-to-local') {
    controller.openTransfer({ direction: 'toLocal', sessionId, cwd });
  }
  return undefined;
}

function resolveHeaderController(localHostRef, sessionController, cloudStore, useCloudState, getUiWorkspace, t) {
  if (sessionController) return { controller: sessionController, LocalOverlayHost: null };
  if (!localHostRef.current) {
    const localController = createCloudSessionController({ cloudStore, translate: t });
    localHostRef.current = {
      controller: localController,
      OverlayHost: createCloudSessionOverlayHost({ useCloudState, sessionController: localController, getUiWorkspace }),
    };
  }
  return { controller: localHostRef.current.controller, LocalOverlayHost: localHostRef.current.OverlayHost };
}

/**
 * Create `conversation.session.header.actions` cloud control:
 * - Local sessions exit immediately with zero `cloudStore` / `sessions` subscriptions and return `null`.
 * - Cloud sessions render a single 28px ghost `Menu` trigger with handoff/migration actions.
 * @param {{ cloudStore: any, useCloudState: () => Record<string, any>, sessionController?: ReturnType<typeof createCloudSessionController>, getUiWorkspace?: () => any }} deps
 */
export function createSessionHandoffActions({ cloudStore, useCloudState, sessionController, getUiWorkspace }) {
  /** @param {{ sessionId: string, useSessions?: Function, t: Function }} props */
  function CloudSessionHeaderActionsInner({ sessionId, useSessions, t }) {
    const state = useCloudState();
    const sessionMeta = typeof useSessions === 'function'
      ? useSessions((s) => s?.byId?.[sessionId])
      : undefined;
    const cwd = sessionMeta?.presentation?.workingDirectory || sessionMeta?.cwd;
    const localHostRef = React.useRef(null);
    const { controller, LocalOverlayHost } = resolveHeaderController(localHostRef, sessionController, cloudStore, useCloudState, getUiWorkspace, t);
    const uiSnap = React.useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
    const [menuOpen, setMenuOpen] = React.useState(false);

    if (!cloudStore.isAvailable() || !state.signedIn) return null;

    const isBusy = Boolean(state.busy || uiSnap?.busy);
    const kind = resolveSessionBadgeKind(sessionId, state, sessionMeta);
    const [label, action] = {
      'cloud-local': ['badge.cloudLocalTitle', 'handoff.menuAriaLocal'],
      'cloud-device': ['badge.cloudDeviceTitle', 'badge.cloudDeviceTitle'],
      'cloud-sandbox': ['badge.cloudSandboxTitle', 'handoff.menuAriaSandbox'],
      'cloud-unconfirmed': ['badge.unconfirmed', 'badge.unconfirmed'],
    }[kind || 'cloud-unconfirmed'];
    const triggerLabel = t(label);
    const ariaLabel = t(action);

    const menuItems = [
      { id: 'switch-to-local', label: t('sessionEnv.switchToLocal'), disabled: isBusy },
      { id: 'transfer-to-local', label: t('transfer.moreOptions'), disabled: isBusy },
    ];

    const trigger = h(
      'button',
      {
        type: 'button',
        className: 'dshc-headerMenuTrigger',
        'data-cloud-header-menu': 'true',
        'aria-haspopup': 'menu',
        'aria-expanded': menuOpen,
        'aria-label': ariaLabel,
        title: triggerLabel,
        disabled: isBusy,
        onPointerDown: (e) => { e?.stopPropagation?.(); },
        onClick: () => setMenuOpen((prev) => !prev),
      },
      h(CloudOutlineIcon, { size: 14 }),
      h('span', { className: 'dshc-headerMenuLabel' }, triggerLabel),
      h(ChevronDownIcon),
    );

    return h(
      'div',
      { className: 'dshc-headerActions' },
      h(Menu, {
        open: menuOpen,
        side: 'bottom',
        align: 'start',
        portal: true,
        autoFocus: true,
        anchor: trigger,
        items: menuItems,
        onSelect: (itemId) => {
          setMenuOpen(false);
          return dispatchHeaderMenuAction(itemId, { controller, sessionId, cwd });
        },
        onClose: () => setMenuOpen(false),
      }),
      LocalOverlayHost ? h(LocalOverlayHost, { t }) : null,
    );
  }

  /** @param {{ sessionId?: string, useSessions?: Function, t: Function }} props */
  return function CloudSessionHeaderActions({ sessionId, useSessions, t }) {
    const decoded = sessionId ? decodeCloudId(sessionId) : null;
    if (!decoded) return null;
    if (!cloudStore.isAvailable()) return null;
    return h(CloudSessionHeaderActionsInner, { sessionId, useSessions, t });
  };
}
