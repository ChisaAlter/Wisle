/**
 * Workspace provenance badge (`sidebar.workspace.row.badge` & pickers),
 * local workspace Cloud Sharing exclusion menu (`target: 'workspace'`),
 * and restrained `peer/offline` overlay banner helper.
 */

import { SafeToast } from './SafeToast.js';
import { CloudOutlineIcon } from './HybridIcons.js';
import { React, pickDirectoryPath, resolveLivePeerDisplayInfo } from './hybrid-environment.js';
import { SessionTransferModal } from './HybridModals.js';
import muxPkg from '../../../src/shared/cloud-multiplexer/index.js';

const { decodeCloudId, isPeerVirtualId } = muxPkg;
const h = React.createElement;
const NOOP_UNSUB = () => {};

/** @param {string} workspaceId @param {any} wsSvc */
function readWorkspaceFromService(wsSvc, workspaceId) {
  const items = wsSvc?.list?.getSnapshot?.()?.items;
  return Array.isArray(items) ? items.find((item) => item?.workspaceId === workspaceId) : undefined;
}

/**
 * Create the `sidebar.workspace.row.badge` / picker workspace badge component.
 * Local workspaces and local-primary merged multi-host groups return `null` with zero subscriptions.
 * Cloud sandbox & remote live-peer workspaces render ONLY a crisp 14px monochrome outline Cloud icon + tooltip.
 * @param {{ useCloudState: () => Record<string, any>, getWorkspaces?: () => any }} deps
 */
export function createWorkspaceRowBadge({ useCloudState, getWorkspaces }) {
  /** @param {{ workspaceId: string, workspace?: Record<string, any>, decoded: { spaceId: string, rawId: string }, useWorkspaces?: Function, t: Function }} props */
  function CloudWorkspaceRowBadgeInner({ workspaceId, workspace, decoded, useWorkspaces, t }) {
    const state = useCloudState();
    const wsSvc = typeof getWorkspaces === 'function' ? getWorkspaces() : null;
    const subscribeWs = React.useCallback((/** @type {any} */ listener) => (
      typeof wsSvc?.list?.subscribe === 'function' ? wsSvc.list.subscribe(listener) : NOOP_UNSUB
    ), [wsSvc]);
    const serviceWs = React.useSyncExternalStore(
      subscribeWs,
      () => readWorkspaceFromService(wsSvc, workspaceId),
      () => undefined,
    );
    const hookWs = typeof useWorkspaces === 'function'
      ? useWorkspaces((/** @type {any} */ snap) => snap?.items?.find?.((/** @type {any} */ item) => item?.workspaceId === workspaceId))
      : undefined;
    const wsMeta = workspace || hookWs || serviceWs || null;
    const wsPath = typeof wsMeta?.path === 'string' ? wsMeta.path.trim() : '';
    const translate = typeof t === 'function' ? t : (/** @type {string} */ k) => k;
    const isLivePeer = wsMeta?.shareSource === 'live-peer' || isPeerVirtualId(workspaceId);
    if (isLivePeer) {
      const peer = resolveLivePeerDisplayInfo({
        entityId: workspaceId,
        meta: wsMeta,
        state,
        fallback: translate('cloudShare.unknownPeerDevice'),
      });
      const statusLabel = peer.online
        ? translate('cloudShare.deviceOnline')
        : translate('cloudShare.deviceOffline');
      const tooltipText = [peer.displayName, peer.platform, statusLabel, wsPath].filter(Boolean).join(' · ');
      return h(
        'span',
        {
          className: peer.online ? 'dshc-wsCloudIcon' : 'dshc-wsCloudIcon dshc-wsCloudIconOffline',
          'data-cloud-workspace-badge': 'cloud-live-peer',
          role: 'img',
          'aria-label': tooltipText,
          title: tooltipText,
        },
        h(CloudOutlineIcon, { size: 14 }),
      );
    }
    const space = state.spaces?.find((/** @type {any} */ item) => (item.spaceId || item.id) === decoded?.spaceId);
    const baseTitle = translate('badge.cloudSandboxTitle');
    const tooltipText = [baseTitle, space?.name, wsPath].filter(Boolean).join(' · ');
    return h(
      'span',
      {
        className: 'dshc-wsCloudIcon',
        'data-cloud-workspace-badge': 'cloud-sandbox',
        role: 'img',
        'aria-label': tooltipText,
        title: tooltipText,
      },
      h(CloudOutlineIcon, { size: 14 }),
    );
  }

  /** @param {{ workspaceId?: string, workspace?: Record<string, any>, isMergedMultiHost?: boolean, isRemoteOnly?: boolean, useWorkspaces?: Function, t: Function }} props */
  return function CloudWorkspaceRowBadge({ workspaceId, workspace, isMergedMultiHost, isRemoteOnly, useWorkspaces, t }) {
    if (!workspaceId) return null;
    if (isMergedMultiHost && !isRemoteOnly) return null;
    const decoded = decodeCloudId(workspaceId);
    if (!decoded) return null;
    return h(CloudWorkspaceRowBadgeInner, { workspaceId, workspace, decoded, useWorkspaces, t });
  };
}

/** @param {Record<string, any>} cloudShare @param {string} workspaceId @param {string} resolvedPath */
function isWorkspaceExcludedFromShare(cloudShare, workspaceId, resolvedPath) {
  const excludedIds = Array.isArray(cloudShare?.excludedWorkspaceIds) ? cloudShare.excludedWorkspaceIds : [];
  if (excludedIds.includes(workspaceId)) return true;
  if (!resolvedPath) return false;
  const excludedPaths = Array.isArray(cloudShare?.excludedWorkspaceRealpaths) ? cloudShare.excludedWorkspaceRealpaths : [];
  return excludedPaths.includes(resolvedPath);
}

/**
 * Build a `ctx.contextMenus.register(...)` entry for `target: 'workspace'` allowing local
 * workspaces to be marked "Local only" / "Restore Cloud Sharing" when Cloud Sharing is enabled.
 * @param {{ cloudStore: any, getWorkspaces?: () => any, controller?: any, observeLocale?: any, t: Function }} opts
 */
export function createCloudWorkspaceMenuContribution({ cloudStore, getWorkspaces, controller, observeLocale, t }) {
  return {
    id: 'dsh-cloud.workspace-share-exclusion',
    target: 'workspace',
    order: 520,
    observe: () => [
      cloudStore,
      ...(observeLocale && typeof observeLocale.subscribe === 'function' ? [observeLocale] : []),
    ],
    resolve: (/** @type {{ workspaceId?: string, path?: string }} */ { workspaceId, path }) => {
      const state = cloudStore.getSnapshot();
      const canShow = cloudStore.isAvailable() && state.signedIn && state.cloudShare?.enabled;
      if (!canShow || !workspaceId || decodeCloudId(workspaceId)) return [];
      const wsSvc = typeof getWorkspaces === 'function' ? getWorkspaces() : null;
      const wsSnap = readWorkspaceFromService(wsSvc, workspaceId);
      const resolvedPath = String(path || wsSnap?.path || '').trim();
      const isExcluded = isWorkspaceExcludedFromShare(state.cloudShare, workspaceId, resolvedPath);
      return [
        {
          id: isExcluded ? 'cloud-share-restore-workspace' : 'cloud-share-exclude-workspace',
          label: t(isExcluded ? 'cloudShare.restoreWorkspace' : 'cloudShare.excludeWorkspace'),
          icon: { key: 'dsh-cloud.cloud' },
          separatorBefore: true,
          run: async () => {
            const payload = {
              kind: 'workspace',
              workspaceId,
              ...(resolvedPath ? { path: resolvedPath } : {}),
              excluded: !isExcluded,
            };
            const res = await cloudStore.cloudShareSetExclusion?.(payload);
            if (res?.ok !== false && typeof controller?.notify === 'function') {
              controller.notify('ok', t(isExcluded ? 'cloudShare.restoreWorkspaceDone' : 'cloudShare.excludeWorkspaceDone'));
            }
          },
        },
      ];
    },
  };
}

/** @param {any} current */
function readUiSessionCurrentId(current) {
  if (!current || typeof current !== 'object') return '';
  if (typeof current.key === 'string' && current.key.trim()) return current.key.trim();
  const propId = current.props?.sessionId;
  return typeof propId === 'string' && propId.trim() ? propId.trim() : '';
}

/** @param {any} sessionsSvc @param {string} id */
function isRetainedInMainView(sessionsSvc, id) {
  if (!id || !sessionsSvc) return false;
  if (typeof sessionsSvc.retainInfo === 'function') {
    const info = sessionsSvc.retainInfo(id)?.getSnapshot?.();
    if (info && typeof info === 'object') return Number(info.retainedBy?.mainView || 0) > 0;
  }
  if (typeof sessionsSvc.binding === 'function') return Boolean(sessionsSvc.binding(id)?.session);
  if (typeof sessionsSvc.get === 'function') return Boolean(sessionsSvc.get(id));
  return false;
}

function readDomMainSessionId() {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return '';
  const el = document.querySelector('[data-conversation-content][data-conversation-variant="main"][data-conversation-session]')
    || document.querySelector('[data-conversation-session]');
  const attr = el?.getAttribute?.('data-conversation-session');
  return typeof attr === 'string' && attr.trim() ? attr.trim() : '';
}

/**
 * Resolve the currently mounted main conversation session ID even after
 * `api-session/removed` evicts the session from `sessionsSvc.list.byId`.
 * @param {any} sessionsSvc
 * @param {string} panelSessionId
 * @param {any} [uiSessionCurrent]
 * @param {string} [rememberedSessionId]
 */
function resolveActiveMainSessionId(sessionsSvc, panelSessionId, uiSessionCurrent, rememberedSessionId = '') {
  if (typeof panelSessionId === 'string' && panelSessionId.trim()) return panelSessionId.trim();
  const currentId = readUiSessionCurrentId(uiSessionCurrent);
  if (currentId) return currentId;
  const byId = sessionsSvc?.list?.getSnapshot?.()?.byId;
  if (byId && typeof byId === 'object') {
    for (const [id, row] of Object.entries(byId)) {
      if (row && typeof row === 'object' && Number(row.retainedBy?.mainView || 0) > 0) return id;
    }
  }
  if (rememberedSessionId && isRetainedInMainView(sessionsSvc, rememberedSessionId)) {
    return rememberedSessionId;
  }
  return readDomMainSessionId();
}

/** @param {any} sessionsSvc @param {any} uiSessionCurrent @param {string} sessionId */
function resolveSessionFace(sessionsSvc, uiSessionCurrent, sessionId) {
  if (!sessionId) return null;
  if (readUiSessionCurrentId(uiSessionCurrent) === sessionId && uiSessionCurrent?.hooks?.session) {
    return uiSessionCurrent.hooks.session;
  }
  if (typeof sessionsSvc?.binding === 'function') {
    const bound = sessionsSvc.binding(sessionId)?.session;
    if (bound) return bound;
  }
  if (typeof sessionsSvc?.get === 'function') {
    return sessionsSvc.get(sessionId) || null;
  }
  return null;
}

function measureOfflineBannerPosition() {
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof document.querySelector !== 'function') {
    return null;
  }
  const centerEl = document.querySelector('[data-dsh-frame-region="center"]');
  const composerEl = document.querySelector('[data-composer-seat]');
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

/** @param {boolean} visible */
function useOfflineBannerStyle(visible) {
  const [style, setStyle] = React.useState(/** @type {Record<string, string> | undefined} */ (undefined));
  React.useEffect(() => {
    if (!visible || typeof window === 'undefined' || typeof document === 'undefined') {
      setStyle(undefined);
      return undefined;
    }
    const update = () => {
      const next = measureOfflineBannerPosition();
      setStyle((/** @type {Record<string, string> | undefined} */ prev) => {
        if (!next) return prev ? undefined : prev;
        if (prev && prev.left === next.left && prev.bottom === next.bottom) return prev;
        return next;
      });
    };
    update();
    window.addEventListener('resize', update);
    let observer = null;
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(update);
      const centerEl = document.querySelector('[data-dsh-frame-region="center"]');
      const composerEl = document.querySelector('[data-composer-seat]');
      if (centerEl) observer.observe(centerEl);
      if (composerEl) observer.observe(composerEl);
    }
    return () => {
      window.removeEventListener('resize', update);
      observer?.disconnect();
    };
  }, [visible]);
  return style;
}

/** @param {{ subscribe?: Function, getSnapshot?: Function } | null | undefined} store */
function useOptionalStoreSnapshot(store) {
  const subscribe = React.useCallback((/** @type {any} */ listener) => (
    typeof store?.subscribe === 'function' ? store.subscribe(listener) : NOOP_UNSUB
  ), [store]);
  return React.useSyncExternalStore(
    subscribe,
    () => (typeof store?.getSnapshot === 'function' ? store.getSnapshot() : null),
    () => null,
  );
}

/** @param {any} sessionSnap */
function isOfflineSessionSnapshot(sessionSnap) {
  return Boolean(
    sessionSnap
    && (sessionSnap.openState === 'error' || sessionSnap.removed)
    && sessionSnap.openError?.code === 'peer/offline',
  );
}

/** @param {{ activeSessionId: string, listSnap: any, sessionSnap: any, cloudState: Record<string, any>, translate: Function }} args */
function resolveOfflineBannerDevice({ activeSessionId, listSnap, sessionSnap, cloudState, translate }) {
  const rawDetails = sessionSnap?.openError?.details;
  const errDetails = rawDetails && typeof rawDetails === 'object' ? rawDetails : null;
  const sessionMeta = (activeSessionId && listSnap?.byId?.[activeSessionId]) || errDetails || null;
  return resolveLivePeerDisplayInfo({
    entityId: activeSessionId,
    meta: sessionMeta,
    state: cloudState,
    fallback: translate('cloudShare.unknownPeerDevice'),
  }).displayName;
}

/** @param {Record<string, any> | null | undefined} cloudState */
function readCloudAccountKey(cloudState) {
  const signedFlag = cloudState?.signedIn ? '1' : '0';
  const origin = cloudState?.serverOrigin || '';
  const uid = cloudState?.user?.id || cloudState?.user?.userId || '';
  return `${signedFlag}|${origin}|${uid}`;
}

/** @param {{ rememberedRef: { current: string }, accountKeyRef: { current: string }, cloudState: Record<string, any>, activeSessionId: string, sessionsSvc: any }} args */
function syncRememberedMainSession({ rememberedRef, accountKeyRef, cloudState, activeSessionId, sessionsSvc }) {
  const nextKey = readCloudAccountKey(cloudState);
  if (accountKeyRef.current && accountKeyRef.current !== nextKey) {
    rememberedRef.current = '';
  }
  accountKeyRef.current = nextKey;
  if (activeSessionId) {
    rememberedRef.current = !cloudState?.signedIn && activeSessionId.startsWith('cloud:') ? '' : activeSessionId;
  } else if (rememberedRef.current && !isRetainedInMainView(sessionsSvc, rememberedRef.current)) {
    rememberedRef.current = '';
  }
}

/**
 * Subscribe to the active main-view session snapshot and return a restrained non-destructive
 * `peer/offline` overlay banner element when the active peer session is transiently offline.
 * @param {{ sessionsSvc: any, uiSessionSvc?: any, layoutSvc?: any, panelSessionId: string, cloudState: Record<string, any>, translate: Function }} props
 */
function PeerOfflineOverlayBanner({ sessionsSvc, uiSessionSvc, layoutSvc, panelSessionId, cloudState, translate }) {
  const rememberedMainIdRef = React.useRef('');
  const lastAccountKeyRef = React.useRef('');
  const nextAccountKey = readCloudAccountKey(cloudState);
  if (lastAccountKeyRef.current && lastAccountKeyRef.current !== nextAccountKey) {
    rememberedMainIdRef.current = '';
  }
  const listSnap = useOptionalStoreSnapshot(sessionsSvc?.list);
  const uiSessionCurrent = useOptionalStoreSnapshot(uiSessionSvc?.adapter?.current);
  const panelInfoSnap = useOptionalStoreSnapshot(layoutSvc?.panelInfo);
  const activeSessionId = resolveActiveMainSessionId(
    sessionsSvc,
    panelSessionId,
    uiSessionCurrent,
    rememberedMainIdRef.current,
  );
  syncRememberedMainSession({
    rememberedRef: rememberedMainIdRef,
    accountKeyRef: lastAccountKeyRef,
    cloudState,
    activeSessionId,
    sessionsSvc,
  });
  const sessionFace = resolveSessionFace(sessionsSvc, uiSessionCurrent, activeSessionId);
  const sessionSnap = useOptionalStoreSnapshot(sessionFace);
  const signedOutCloud = !cloudState?.signedIn && activeSessionId.startsWith('cloud:');
  const isOffline = !(panelInfoSnap && panelInfoSnap.activePanelId != null) && !signedOutCloud && isOfflineSessionSnapshot(sessionSnap);
  const bannerStyle = useOfflineBannerStyle(isOffline);
  if (!isOffline) return null;
  const device = resolveOfflineBannerDevice({ activeSessionId, listSnap, sessionSnap, cloudState, translate });
  return h(
    'div',
    {
      className: 'dshc-peerOfflineBanner',
      'data-cloud-peer-offline-banner': 'true',
      'data-session-id': activeSessionId || undefined,
      role: 'status',
      'aria-live': 'polite',
      ...(bannerStyle ? { style: bannerStyle } : {}),
    },
    h(CloudOutlineIcon, { size: 14 }),
    h('span', { className: 'dshc-peerOfflineText' }, translate('cloudShare.peerOfflineBanner', { device })),
  );
}

/** @param {Record<string, any>} props */
function buildTransferModalProps({ transfer, receipt, activeSpaceId, isBusy, sessionController, onBrowseFolder, translate }) {
  return {
    open: Boolean(transfer),
    receipt,
    direction: transfer ? transfer.direction : 'toCloud',
    mode: transfer ? transfer.mode : 'live',
    setMode: (/** @type {any} */ nextMode) => sessionController.patchTransfer({ mode: nextMode }),
    activeSpaceId,
    isCloudSession: Boolean(transfer && transfer.decoded),
    repoPath: transfer ? transfer.repoPath : '',
    setRepoPath: (/** @type {any} */ v) => sessionController.patchTransfer({ repoPath: v }),
    onBrowseFolder,
    snapshotId: transfer ? transfer.snapshotId : '',
    setSnapshotId: (/** @type {any} */ v) => sessionController.patchTransfer({ snapshotId: v }),
    buildCmd: transfer ? transfer.buildCmd : '',
    setBuildCmd: (/** @type {any} */ v) => sessionController.patchTransfer({ buildCmd: v }),
    cloudSessionInput: transfer ? transfer.cloudSessionInput : '',
    setCloudSessionInput: (/** @type {any} */ v) => sessionController.patchTransfer({ cloudSessionInput: v }),
    bundleIdInput: transfer ? transfer.bundleIdInput : '',
    setBundleIdInput: (/** @type {any} */ v) => sessionController.patchTransfer({ bundleIdInput: v }),
    advancedOpen: Boolean(transfer && transfer.advancedOpen),
    setAdvancedOpen: (/** @type {any} */ next) => sessionController.patchTransfer({ advancedOpen: Boolean(next) }),
    busy: isBusy,
    onClose: () => sessionController.closeTransfer(),
    onConfirm: () => sessionController.submitTransfer(),
    t: translate,
  };
}

/**
 * Create `shell.overlay` host rendering unified `SessionTransferModal`, non-layout-shifting
 * `SafeToast`, and restrained `peer/offline` recovery banner.
 * @param {{ cloudStore?: any, useCloudState: () => Record<string, any>, sessionController: any, getUiWorkspace?: () => any, getSessions?: () => any, getUiSession?: () => any, getLayout?: () => any }} deps
 */
export function createCloudSessionOverlayHost({ useCloudState, sessionController, getUiWorkspace, getSessions, getUiSession, getLayout }) {
  /** @param {{ t: Function, usePanelInfo?: Function }} props */
  return function CloudSessionOverlayHost({ t, usePanelInfo }) {
    const cloudState = useCloudState();
    const ui = React.useSyncExternalStore(sessionController.subscribe, sessionController.getSnapshot, sessionController.getSnapshot);
    const panelSessionId = typeof usePanelInfo === 'function'
      ? usePanelInfo((/** @type {any} */ p) => (p?.mainView?.kind === 'session' ? p.mainView.sessionId : ''))
      : '';
    const sessionsSvc = typeof getSessions === 'function' ? getSessions() : null;
    const uiSessionSvc = typeof getUiSession === 'function' ? getUiSession() : null;
    const layoutSvc = typeof getLayout === 'function' ? getLayout() : null;
    const translate = typeof t === 'function' ? t : (/** @type {string} */ k) => k;
    const isBusy = Boolean(cloudState.busy || ui.busy);
    const transfer = ui.transfer;
    const activeSpaceId = (transfer && transfer.spaceId) || cloudState.activeSpaceId || '';

    const handleBrowseFolder = async () => {
      try {
        const chosen = await pickDirectoryPath(typeof getUiWorkspace === 'function' ? getUiWorkspace() : null);
        if (chosen) sessionController.patchTransfer({ repoPath: chosen });
      } catch {
        /* Ignore cancelled or failed folder pick inside modal. */
      }
    };

    return h(
      React.Fragment,
      null,
      h(PeerOfflineOverlayBanner, { sessionsSvc, uiSessionSvc, layoutSvc, panelSessionId, cloudState, translate }),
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
