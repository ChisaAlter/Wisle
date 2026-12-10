/**
 * Cloud session badge, handoff/bundle controller, overlay host,
 * context menu contribution, and session header actions.
 */

import * as React from 'react';
import { Menu } from '@deepseek-ai/dsh-client-ui-primitives';
import { SafeToast } from './SafeToast.js';
import { ChevronDownIcon, CloudOutlineIcon } from './HybridIcons.js';
import { readSessionDirectory } from './hybrid-environment.js';
import {
  BundleMigrationModal,
  HandoffModal,
  buildImportPayload,
  invokeBundleBridge,
} from './HybridModals.js';
import muxPkg from '../../../src/shared/cloud-multiplexer/index.js';

const { decodeCloudId } = muxPkg;
const h = React.createElement;

/**
 * Determine execution badge classification for a sidebar session row.
 * Local sessions stay clean without a pill.
 * @param {string} sessionId
 * @param {Record<string, any>} state
 * @param {any} [sessionMeta]
 * @returns {'cloud-local' | 'cloud-sandbox' | null}
 */
export function resolveSessionBadgeKind(sessionId, state, sessionMeta) {
  const decoded = decodeCloudId(sessionId);
  if (!decoded) return null;
  const tracked = state.sessionTargets?.[sessionId];
  if (
    tracked === 'cloud-local-target'
    || sessionMeta?.targetMode === 'local-target'
    || sessionMeta?.executionTarget?.kind === 'local-daemon'
  ) {
    return 'cloud-local';
  }
  return 'cloud-sandbox';
}

/**
 * Create `sidebar.session.row.badge` component.
 * @param {{ useCloudState: () => Record<string, any> }} deps
 */
export function createSessionRowBadge({ useCloudState }) {
  /** @param {{ sessionId: string, useSessions?: Function, t: Function }} props */
  return function CloudSessionRowBadge({ sessionId, useSessions, t }) {
    const state = useCloudState();
    const sessionMeta = typeof useSessions === 'function'
      ? useSessions((s) => s?.byId?.[sessionId])
      : undefined;
    const kind = resolveSessionBadgeKind(sessionId, state, sessionMeta);
    if (!kind) return null;
    const className = kind === 'cloud-local' ? 'dshc-badge dshc-badgeHybrid' : 'dshc-badge dshc-badgeCloud';
    const labelKey = kind === 'cloud-local' ? 'badge.cloudLocal' : 'badge.cloudSandbox';
    const titleKey = kind === 'cloud-local' ? 'badge.cloudLocalTitle' : 'badge.cloudSandboxTitle';
    return h('span', { className, title: t(titleKey), 'data-cloud-badge': kind }, t(labelKey));
  };
}

function resolveSpaceIdFor(cloudStore, decoded, fallback = '') {
  return decoded?.spaceId || cloudStore.getSnapshot()?.activeSpaceId || fallback || '';
}

function buildHandoffCall(cloudStore, modal, activeSpaceId, trimmedPath) {
  const targetSessionId = modal.decoded ? modal.decoded.rawId : modal.sessionId;
  if (modal.mode === 'toLocal') {
    const buildCmd = modal.buildCmd.trim();
    return cloudStore.handoffToLocal({
      spaceId: activeSpaceId,
      sessionId: targetSessionId,
      snapshotId: modal.snapshotId.trim() || 'latest',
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

function resolveExportRequest(cloudStore, snapshot, opts) {
  const modal = opts.sessionId ? null : snapshot.bundle;
  const sessionId = opts.sessionId ?? modal?.sessionId ?? '';
  const decoded = sessionId ? decodeCloudId(sessionId) : modal?.decoded;
  const activeSpaceId = resolveSpaceIdFor(cloudStore, decoded, modal?.spaceId);
  if (!activeSpaceId || !sessionId) return null;
  const cwdPath = typeof opts.cwd === 'string' ? opts.cwd : '';
  const workspacePath = String(opts.workspacePath ?? modal?.workspaceInput ?? cwdPath).trim();
  return { sessionId, activeSpaceId, workspacePath };
}

function resolveImportRequest(cloudStore, snapshot, opts) {
  const modal = opts.sessionId ? null : snapshot.bundle;
  const sessionId = opts.sessionId ?? modal?.sessionId ?? '';
  const decoded = sessionId ? decodeCloudId(sessionId) : modal?.decoded;
  const activeSpaceId = resolveSpaceIdFor(cloudStore, decoded, modal?.spaceId);
  const defaultCloudId = decoded ? decoded.rawId : '';
  const cloudSessionInput = String(opts.cloudSessionInput ?? modal?.cloudSessionInput ?? defaultCloudId);
  const bundleIdInput = String(opts.bundleIdInput ?? modal?.bundleIdInput ?? '');
  const workspaceInput = String(opts.workspaceInput ?? modal?.workspaceInput ?? '');
  return buildImportPayload({ decoded, activeSpaceId, cloudSessionInput, bundleIdInput, workspaceInput, cwd: opts.cwd });
}

function unwrapBridgeData(res) {
  return res.result && typeof res.result === 'object' ? res.result : res;
}

/**
 * Shared controller coordinating `HandoffModal`, `BundleMigrationModal`, and `SafeToast`
 * between `session`/`sessionHeader` context menus and cloud session header menu.
 * @param {{ cloudStore: any, translate?: (key: string, vars?: Record<string, any>) => string }} deps
 */
export function createCloudSessionController({ cloudStore, translate }) {
  const tFn = typeof translate === 'function' ? translate : (k) => k;
  let seq = 0;
  let snapshot = {
    handoff: /** @type {{ mode: 'toLocal' | 'toCloud', sessionId: string, decoded: any, spaceId: string, repoPath: string, snapshotId: string, buildCmd: string } | null} */ (null),
    bundle: /** @type {{ sessionId: string, decoded: any, spaceId: string, cloudSessionInput: string, bundleIdInput: string, workspaceInput: string } | null} */ (null),
    busy: false,
    toast: /** @type {{ id: number, kind: 'ok' | 'error', text: string, source: 'bundle' | 'handoff' } | null} */ (null),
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

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    openHandoff({ mode, sessionId, cwd }) {
      const decoded = decodeCloudId(sessionId);
      setSnapshot({
        handoff: {
          mode,
          sessionId,
          decoded,
          spaceId: resolveSpaceIdFor(cloudStore, decoded),
          repoPath: typeof cwd === 'string' ? cwd : '',
          snapshotId: 'latest',
          buildCmd: '',
        },
        bundle: null,
      });
    },
    patchHandoff(patch) {
      setSnapshot((prev) => (prev.handoff ? { ...prev, handoff: { ...prev.handoff, ...patch } } : prev));
    },
    closeHandoff() {
      setSnapshot({ handoff: null });
    },
    openBundlePanel({ sessionId, cwd }) {
      const decoded = decodeCloudId(sessionId);
      setSnapshot({
        handoff: null,
        bundle: {
          sessionId,
          decoded,
          spaceId: resolveSpaceIdFor(cloudStore, decoded),
          cloudSessionInput: decoded ? decoded.rawId : '',
          bundleIdInput: '',
          workspaceInput: typeof cwd === 'string' ? cwd : '',
        },
      });
    },
    patchBundle(patch) {
      setSnapshot((prev) => (prev.bundle ? { ...prev, bundle: { ...prev.bundle, ...patch } } : prev));
    },
    closeBundlePanel() {
      setSnapshot({ bundle: null });
    },
    dismissToast() {
      setSnapshot({ toast: null });
    },
    async submitHandoff() {
      const modal = snapshot.handoff;
      if (!modal) return;
      const trimmedPath = modal.repoPath.trim();
      const activeSpaceId = modal.spaceId || resolveSpaceIdFor(cloudStore, modal.decoded);
      if (!trimmedPath || !activeSpaceId) return;
      setSnapshot({ busy: true });
      try {
        const res = await buildHandoffCall(cloudStore, modal, activeSpaceId, trimmedPath);
        if (res && res.ok === false) {
          setSnapshot({
            busy: false,
            toast: { id: ++seq, kind: 'error', text: res.error || tFn('handoff.success'), source: 'handoff' },
          });
          return;
        }
        setSnapshot({
          busy: false,
          handoff: null,
          toast: { id: ++seq, kind: 'ok', text: tFn('handoff.success'), source: 'handoff' },
        });
      } catch (err) {
        setSnapshot({
          busy: false,
          toast: { id: ++seq, kind: 'error', text: err instanceof Error ? err.message : String(err), source: 'handoff' },
        });
      }
    },
    async runExportBundle(opts = {}) {
      const req = resolveExportRequest(cloudStore, snapshot, opts);
      if (!req) return;
      setSnapshot({ busy: true, toast: null });
      const res = await invokeBundleBridge(cloudStore, 'exportSessionToCloud', {
        localSessionId: req.sessionId,
        sessionId: req.sessionId,
        spaceId: req.activeSpaceId,
        ...(req.workspacePath ? { workspacePath: req.workspacePath } : {}),
      });
      if (res.ok === false) {
        setSnapshot({
          busy: false,
          toast: { id: ++seq, kind: 'error', text: tFn('bundle.failed', { error: res.error || 'export failed' }), source: 'bundle' },
        });
        return;
      }
      const data = unwrapBridgeData(res);
      const exportedId = data.cloudSessionId || data.sessionId || data.bundleId || req.activeSpaceId;
      setSnapshot({
        busy: false,
        bundle: null,
        toast: { id: ++seq, kind: 'ok', text: tFn('bundle.exportSuccess', { id: exportedId }), source: 'bundle' },
      });
    },
    async runImportBundle(opts = {}) {
      const built = resolveImportRequest(cloudStore, snapshot, opts);
      if (!built) return;
      setSnapshot({ busy: true, toast: null });
      const res = await invokeBundleBridge(cloudStore, 'importSessionFromCloud', built.payload);
      if (res.ok === false) {
        setSnapshot({
          busy: false,
          toast: { id: ++seq, kind: 'error', text: tFn('bundle.failed', { error: res.error || 'import failed' }), source: 'bundle' },
        });
        return;
      }
      const data = unwrapBridgeData(res);
      const localId = data.localSessionId || data.sessionId || built.targetCloudId || built.trimmedBundleId;
      setSnapshot({
        busy: false,
        bundle: null,
        toast: { id: ++seq, kind: 'ok', text: tFn('bundle.importSuccess', { id: localId }), source: 'bundle' },
      });
    },
  };
}

function buildHandoffModalProps(handoff, isBusy, sessionController, translate) {
  return {
    modalMode: handoff ? handoff.mode : null,
    repoPath: handoff ? handoff.repoPath : '',
    setRepoPath: (v) => sessionController.patchHandoff({ repoPath: v }),
    snapshotId: handoff ? handoff.snapshotId : 'latest',
    setSnapshotId: (v) => sessionController.patchHandoff({ snapshotId: v }),
    buildCmd: handoff ? handoff.buildCmd : '',
    setBuildCmd: (v) => sessionController.patchHandoff({ buildCmd: v }),
    busy: isBusy,
    onClose: () => sessionController.closeHandoff(),
    onConfirm: () => sessionController.submitHandoff(),
    t: translate,
  };
}

function buildBundleModalProps(bundle, activeSpaceId, isBusy, sessionController, translate) {
  return {
    open: Boolean(bundle),
    busy: isBusy,
    isCloudSession: Boolean(bundle && bundle.decoded),
    activeSpaceId,
    cloudSessionInput: bundle ? bundle.cloudSessionInput : '',
    setCloudSessionInput: (v) => sessionController.patchBundle({ cloudSessionInput: v }),
    bundleIdInput: bundle ? bundle.bundleIdInput : '',
    setBundleIdInput: (v) => sessionController.patchBundle({ bundleIdInput: v }),
    workspaceInput: bundle ? bundle.workspaceInput : '',
    setWorkspaceInput: (v) => sessionController.patchBundle({ workspaceInput: v }),
    onClose: () => sessionController.closeBundlePanel(),
    onExport: () => sessionController.runExportBundle(),
    onImport: () => sessionController.runImportBundle(),
    t: translate,
  };
}

/**
 * Create `shell.overlay` host rendering cloud handoff modals and non-layout-shifting `SafeToast`.
 * @param {{ cloudStore?: any, useCloudState: () => Record<string, any>, sessionController: ReturnType<typeof createCloudSessionController> }} deps
 */
export function createCloudSessionOverlayHost({ useCloudState, sessionController }) {
  /** @param {{ t: Function }} props */
  return function CloudSessionOverlayHost({ t }) {
    const cloudState = useCloudState();
    const ui = React.useSyncExternalStore(sessionController.subscribe, sessionController.getSnapshot, sessionController.getSnapshot);
    const translate = typeof t === 'function' ? t : (k) => k;
    const isBusy = Boolean(cloudState.busy || ui.busy);
    const activeSpaceId = (ui.bundle && ui.bundle.spaceId) || cloudState.activeSpaceId || '';

    return h(
      React.Fragment,
      null,
      ui.toast
        ? h(SafeToast, {
          key: `cloud-session-toast:${ui.toast.id}`,
          text: ui.toast.text,
          tone: ui.toast.kind === 'error' ? 'error' : 'success',
          holdMs: ui.toast.kind === 'error' ? 5500 : 4000,
          onDone: () => sessionController.dismissToast(),
        })
        : null,
      h(HandoffModal, buildHandoffModalProps(ui.handoff, isBusy, sessionController, translate)),
      h(BundleMigrationModal, buildBundleModalProps(ui.bundle, activeSpaceId, isBusy, sessionController, translate)),
    );
  };
}

function buildContextMenuChildren({ decoded, activeSpaceId, sessionId, cwd, controller, t }) {
  if (decoded) {
    return [
      {
        id: 'handoff-to-local',
        label: t('handoff.toLocalShort'),
        run: () => controller.openHandoff({ mode: 'toLocal', sessionId, cwd }),
      },
      {
        id: 'bundle-import',
        label: t('bundle.import'),
        disabled: !activeSpaceId,
        run: () => controller.runImportBundle({ sessionId, cwd }),
      },
      {
        id: 'bundle-panel',
        label: t('bundle.panelAction'),
        run: () => controller.openBundlePanel({ sessionId, cwd }),
      },
    ];
  }
  return [
    {
      id: 'handoff-to-cloud',
      label: t('handoff.toCloud'),
      disabled: !activeSpaceId,
      run: () => controller.openHandoff({ mode: 'toCloud', sessionId, cwd }),
    },
    {
      id: 'bundle-export',
      label: t('bundle.export'),
      disabled: !activeSpaceId,
      run: () => controller.runExportBundle({ sessionId, cwd }),
    },
    {
      id: 'bundle-panel',
      label: t('bundle.panelAction'),
      run: () => controller.openBundlePanel({ sessionId, cwd }),
    },
  ];
}

/**
 * Build a `ctx.contextMenus.register(...)` entry for `session` / `sessionHeader`.
 * @param {{ target: 'session' | 'sessionHeader', cloudStore: any, controller: ReturnType<typeof createCloudSessionController>, getSessions?: () => any, observeLocale?: any, t: Function }} opts
 */
export function createCloudSessionMenuContribution({ target, cloudStore, controller, getSessions, observeLocale, t }) {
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
      const decoded = decodeCloudId(sessionId);
      const activeSpaceId = decoded?.spaceId || state.activeSpaceId || '';
      const cwd = readSessionDirectory(typeof getSessions === 'function' ? getSessions() : null, sessionId);
      return [
        {
          id: 'cloud-group',
          label: t('contextMenu.cloudGroup'),
          icon: { key: 'dsh-cloud.cloud' },
          ...(target === 'sessionHeader' ? { separatorBefore: true } : {}),
          children: buildContextMenuChildren({ decoded, activeSpaceId, sessionId, cwd, controller, t }),
        },
      ];
    },
  };
}

function dispatchHeaderMenuAction(itemId, { controller, sessionId, cwd }) {
  if (itemId === 'handoff-to-local') {
    controller.openHandoff({ mode: 'toLocal', sessionId, cwd });
    return undefined;
  }
  if (itemId === 'bundle-import') {
    return controller.runImportBundle({ sessionId, cwd });
  }
  if (itemId === 'bundle-panel') {
    controller.openBundlePanel({ sessionId, cwd });
  }
  return undefined;
}

function resolveHeaderController(localHostRef, sessionController, cloudStore, useCloudState, t) {
  if (sessionController) return { controller: sessionController, LocalOverlayHost: null };
  if (!localHostRef.current) {
    const localController = createCloudSessionController({ cloudStore, translate: t });
    localHostRef.current = {
      controller: localController,
      OverlayHost: createCloudSessionOverlayHost({ useCloudState, sessionController: localController }),
    };
  }
  return { controller: localHostRef.current.controller, LocalOverlayHost: localHostRef.current.OverlayHost };
}

/**
 * Create `conversation.session.header.actions` cloud control:
 * - Local sessions return `null` (zero header chrome clutter; actions live in context menus).
 * - Cloud sessions render a single 28px ghost `Menu` trigger with handoff/migration actions.
 * @param {{ cloudStore: any, useCloudState: () => Record<string, any>, sessionController?: ReturnType<typeof createCloudSessionController> }} deps
 */
export function createSessionHandoffActions({ cloudStore, useCloudState, sessionController }) {
  /** @param {{ sessionId?: string, useSessions?: Function, t: Function }} props */
  return function CloudSessionHeaderActions({ sessionId, useSessions, t }) {
    const state = useCloudState();
    const sessionMeta = typeof useSessions === 'function'
      ? useSessions((s) => (sessionId ? s?.byId?.[sessionId] : undefined))
      : undefined;
    const cwd = sessionMeta?.presentation?.workingDirectory || sessionMeta?.cwd;
    const localHostRef = React.useRef(null);
    const { controller, LocalOverlayHost } = resolveHeaderController(localHostRef, sessionController, cloudStore, useCloudState, t);
    const uiSnap = React.useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
    const [menuOpen, setMenuOpen] = React.useState(false);

    if (!cloudStore.isAvailable() || !state.signedIn || !sessionId) return null;

    const decoded = decodeCloudId(sessionId);
    if (!decoded) return null;

    const activeSpaceId = decoded.spaceId || state.activeSpaceId || '';
    const isBusy = Boolean(state.busy || uiSnap?.busy);
    const isLocalRunner = resolveSessionBadgeKind(sessionId, state, sessionMeta) === 'cloud-local';
    const triggerLabel = isLocalRunner ? t('badge.cloudLocalTitle') : t('badge.cloudSandboxTitle');
    const ariaLabel = isLocalRunner ? t('handoff.menuAriaLocal') : t('handoff.menuAriaSandbox');

    const menuItems = [
      { id: 'handoff-to-local', label: t('handoff.toLocalShort'), disabled: isBusy },
      { id: 'bundle-import', label: t('bundle.import'), disabled: isBusy || !activeSpaceId },
      { type: 'separator', id: 'cloud-header-sep' },
      { id: 'bundle-panel', label: t('bundle.panelAction'), disabled: isBusy },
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
  };
}
