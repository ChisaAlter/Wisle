import React from 'react';
import './cloud-v2.css';
import { createCloudV2Store } from './store.js';
import { createSwitchTransactionController } from './switch-transaction.js';
import { installPeerSessionOpener } from './peer-session.js';
import { ComposerTargetTrigger, TargetSwitcherPopover } from './components/TargetSwitcher.jsx';
import { ComposerStatusStrip } from './components/StatusStrips.jsx';
import { CloudV2ModalHost } from './components/Modals.jsx';
import { ConnectionNotice } from './components/ConnectionNotice.jsx';
import { AccountLauncher } from './components/AccountLauncher.jsx';
import { CloudV2SettingsSection } from './components/SettingsPanel.jsx';
import {
  SessionTabLocationBadge,
  SidebarSessionBadge,
  SidebarWorkspaceBadge,
} from './components/LocationBadges.jsx';

export const name = 'dsh-cloud-v2';

export const inject = ['slots', 'locale', 'connection', 'sessions', 'workspaces', 'uiWorkspace', 'modelDirectories'];

/**
 * Extract the highest durable event seq from a real Harness `SessionEventSource`.
 * Transient live-chunk entries (`type === 'transient'`) are strictly excluded.
 */
export function readDurableAppliedSeq(binding) {
  if (typeof binding?.appliedSeq === 'number') return binding.appliedSeq;
  if (typeof binding?.eventSource?.appliedSeq === 'number') return binding.eventSource.appliedSeq;
  const snap = binding?.eventSource?.getSnapshot?.();
  const entries = snap?.entries;
  if (!Array.isArray(entries)) return -1;
  let maxSeq = -1;
  for (const item of entries) {
    if (item && item.type === 'event' && typeof item.event?.seq === 'number' && item.event.seq > maxSeq) {
      maxSeq = item.event.seq;
    }
  }
  return maxSeq;
}

/**
 * Adapt a real Harness `SessionReference` (`{ sessionId, ready: Promise<SessionBinding>, release }`)
 * into the `SessionReferenceLike` contract verified by `awaitHydrated()`, reading
 * real Harness `openState`, `openError`, durable `eventSource` seq watermark,
 * bound target/client session keys, and `modelSelection` projection / `modelDirectories`.
 */
export function adaptHarnessSessionRef(rawRef, { sessionId, meta, ctx, store }) {
  return {
    release: () => rawRef.release(),
    ready: Promise.resolve(rawRef.ready).then(async (binding) => {
      if (binding.sessionId !== sessionId) throw new Error('收到的会话与所请求的会话不一致');
      const evidence = store.router.proof(sessionId);
      const boundTargetKey = evidence?.targetKey ?? binding.boundTargetKey;
      const boundClientSessionKey = evidence?.clientSessionKey ?? binding.boundClientSessionKey;
      function assertCurrent() {
        const replaced = ctx.sessions.binding && ctx.sessions.binding(sessionId) !== binding;
        const expired = evidence && store.router.proof(sessionId) !== evidence;
        if (replaced || expired || (meta.nativeSessionId && evidence?.nativeSessionId !== meta.nativeSessionId)) {
          throw new Error('目标会话已断开或切换到其他空间');
        }
      }
      assertCurrent();
      const directory = meta.nativeSessionId ? ctx.modelDirectories?.directoryFor?.(sessionId) : null;
      if (directory) await directory.load();
      return {
        ...binding,
        boundTargetKey, boundClientSessionKey, assertCurrent,
        appliedSeq: readDurableAppliedSeq(binding),
        session: {
          getSnapshot() {
            const snap = binding.session.getSnapshot();
            const modelSelection = binding.session.projections?.faceOf?.('modelSelection')?.getSnapshot?.()
              ?? snap.modelSelection;
            return { ...snap, modelSelection };
          },
        },
        modelDirectory: directory ? {
          getResolvedModelId() {
            const state = directory.store.getSnapshot();
            const current = state.current;
            if (state.status !== 'ready' || !state.routable || !current) return null;
            return current.provider + '/' + current.model;
          },
        } : binding.modelDirectory,
      };
    }),
  };
}

function resolveSessionMeta(ctx, sessionId) {
  if (!sessionId) return null;
  try {
    const snap = ctx.sessions?.list?.getSnapshot?.();
    return snap?.byId?.[sessionId] ?? null;
  } catch {
    return null;
  }
}

function resolveWorkspaceMeta(ctx, workspaceId) {
  if (!workspaceId) return null;
  try {
    const snap = ctx.workspaces?.list?.getSnapshot?.();
    return snap?.items?.find((row) => row.workspaceId === workspaceId) ?? null;
  } catch {
    return null;
  }
}

function normalizeStructuredTarget(meta) {
  if (!meta || typeof meta !== 'object') return null;
  if (meta.target && typeof meta.target === 'object') {
    return meta.target;
  }
  if (meta.backend === 'cloud') {
    return { kind: 'unknown', displayName: '未连接的云端' };
  }
  return null;
}

// The tab follows the client session key. A managed home moves its entire
// teammate, so lifecycle, consent and recovery belong to the bot id instead.
function composerSubject(ctx, store, sessionId) {
  const meta = resolveSessionMeta(ctx, sessionId);
  const owner = meta?.presentation?.owner;
  const home = sessionId && ctx.get?.('whalePlacementUi')?.homeForSession?.(sessionId);
  if (home || (owner === 'dsh-bots:home' && meta.botId)) {
    return {
      sessionId, sessionTarget: home?.target ?? normalizeStructuredTarget(meta),
      entityKind: 'bot', entityId: home?.id ?? meta.botId,
      botAutomationState: home?.automation, displayName: home?.name ?? meta.presentation?.title ?? '',
    };
  }
  if (owner?.startsWith('dsh-bots:') || store.registry.isBotSession?.(sessionId)) return null;
  return {
    sessionId, sessionTarget: normalizeStructuredTarget(meta),
    displayName: meta?.title || '',
  };
}

export function apply(ctx) {
  const store = createCloudV2Store({
    host: ctx,
    getActiveSessionId: () => ctx.sessions?.mainSessionId?.getSnapshot?.() ?? null,
  });

  const openCloudSettings = () => {
    const navigation = ctx.get?.('settingsNavigation');
    navigation?.open?.('account');
  };

  const controller = createSwitchTransactionController(store, {
    subscribeNavigation: (listener) => {
      const unsub = ctx.sessions?.mainSessionId?.subscribe?.(listener);
      return typeof unsub === 'function' ? unsub : () => {};
    },
    prepareDestination: (prompt) => store.router.prepareDestination(prompt),
    retainSession: (sessionId, meta) => {
      if (typeof ctx.sessions?.retain === 'function') {
        const rawRef = ctx.sessions.retain(sessionId, { source: 'controllerOperation' });
        return adaptHarnessSessionRef(rawRef, {
          sessionId,
          meta,
          ctx,
          store,
        });
      }
      throw new Error('Harness sessions.retain is unavailable');
    },
    resolveTargetCatalog: async (key) => {
      const local = store.getState().targets.find((row) => row.kind === 'local');
      const targetKey = key === local?.targetKey ? 'local' : key;
      if (typeof ctx.modelDirectories?.loadTargetCatalog === 'function') {
        return await ctx.modelDirectories.loadTargetCatalog(targetKey);
      }
      if (typeof ctx.modelDirectories?.refreshTargetCatalog === 'function') {
        const refreshed = await ctx.modelDirectories.refreshTargetCatalog(targetKey);
        if (refreshed && typeof refreshed === 'object') return refreshed;
      }
      if (typeof ctx.modelDirectories?.getCatalogSnapshot === 'function') {
        return ctx.modelDirectories.getCatalogSnapshot(targetKey);
      }
      const client = store.registry.get(targetKey);
      if (client) {
        const data = await client.fetchModelCatalog();
        return {
          status: 'ready',
          models: Array.isArray(data?.models) ? data.models : [],
          defaultModelId: data?.default ?? data?.defaultModelId ?? null,
        };
      }
      return { status: 'error', models: [], defaultModelId: null };
    },
    activateSessionTab: (sessionId) => {
      ctx.uiWorkspace.openSession(sessionId);
    },
    retireSessionTab: (sessionId) => {
      ctx.uiWorkspace.clearMatchingSessions((id) => id === sessionId);
    },
    replaceSessionTab: (fromId, toId, { activate } = {}) => {
      if (typeof ctx.uiWorkspace?.replaceSessionTab === 'function') {
        ctx.uiWorkspace.replaceSessionTab(fromId, toId, { activate: Boolean(activate) });
        return;
      }
      if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
        try {
          window.dispatchEvent(new CustomEvent('dsh:session-replaced', {
            detail: { fromId, toId, activate: Boolean(activate) },
          }));
        } catch {
          // Ignore environments without CustomEvent.
        }
      }
      if (activate) ctx.uiWorkspace.openSession(toId);
      ctx.uiWorkspace.clearMatchingSessions((id) => id === fromId);
    },
    onMoved: ({ source, sessionId, entityId, entityKind }) => {
      if (source && source !== sessionId && (entityKind !== 'bot' || source !== entityId)) {
        ctx.sessions.handleSessionRemoved?.(source);
      }
      void ctx.sessions.refresh?.().catch(() => {});
    },
  });

  ctx.on('workspace/resolve-saved-session', store.resolveSavedSession);
  store.start();
  controller.installGlobalBridge();

  const disposers = [];
  disposers.push(installPeerSessionOpener(ctx.uiWorkspace, ctx.sessions, store.router, {
    mainSessionId: ctx.sessions?.mainSessionId,
    beginNavigation: () => ctx.layout?.beginNavigation?.(),
  }));
  const registerSlot = (slotName, registerFn) => {
    if (!ctx.slots || typeof ctx.slots.inject !== 'function') return;
    const dispose = ctx.slots.inject(slotName, registerFn);
    if (typeof dispose === 'function') disposers.push(dispose);
  };

  registerSlot('conversation.hero.options', () =>
    ctx.slots.register(
      {
        name: 'conversation.hero.options',
        id: 'cloud-v2-draft-target',
        order: -10,
        residency: 'rebind',
      },
      ({ hero, sessionId }) => {
        if (!hero) return null;
        const subject = composerSubject(ctx, store, sessionId ?? null);
        if (!subject || subject.entityKind === 'bot') return null;
        return <ComposerTargetTrigger store={store} controller={controller} {...subject} mode="hero" />;
      },
    ),
  );

  registerSlot('conversation.composer.dock.leading', () =>
    ctx.slots.register(
      {
        name: 'conversation.composer.dock.leading',
        id: 'cloud-v2-target-trigger',
        order: 10,
        residency: 'rebind',
      },
      (props) => {
        const subject = composerSubject(ctx, store, props?.sessionId ?? null);
        if (!subject || (props.variant === 'hero' && subject.entityKind !== 'bot')) return null;
        return (
          <ComposerTargetTrigger
            store={store}
            controller={controller}
            {...subject}
          />
        );
      },
    ),
  );

  // 2. The composer dock reserves space for recovery. Its overlay is only for menus.
  registerSlot('conversation.input.dock', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.dock',
        id: 'cloud-v2-status-strip',
        order: 10,
        residency: 'rebind',
      },
      (props) => {
        const subject = composerSubject(ctx, store, props?.sessionId ?? null);
        if (!subject) return null;
        return (
          <ComposerStatusStrip
            store={store}
            controller={controller}
            {...subject}
            onOpenSettings={openCloudSettings}
            onNavigateSession={(sid) => ctx.uiWorkspace?.openSession?.(sid)}
          />
        );
      },
    ),
  );

  // Only explicit menus and choices belong to the overlay.
  registerSlot('shell.overlay', () =>
    ctx.slots.register(
      {
        name: 'shell.overlay',
        id: 'cloud-v2-overlay',
        order: 30,
      },
      () => (
        <>
          <TargetSwitcherPopover store={store} controller={controller} onOpenSettings={openCloudSettings} />
          <CloudV2ModalHost store={store} controller={controller} onOpenSettings={openCloudSettings} />
        </>
      ),
    ),
  );

  // The shell keeps its direct settings trigger for shortcuts and desktop jumps.
  registerSlot('settings.launcher', () =>
    ctx.slots.register(
      {
        name: 'settings.launcher',
        children: {
          'settings.launcher.action': { kind: 'list', scope: 'root' },
          'theme.eclipse-toggle': { kind: 'single', scope: 'root' },
        },
      },
      props => <AccountLauncher {...props} store={store} host={ctx} />,
    ),
  );

  // Reserve space above the dock so a blocking issue never covers session rows.
  registerSlot('sidebar.sections.after', () =>
    ctx.slots.register(
      { name: 'sidebar.sections.after', id: 'cloud-v2-connection-notice' },
      ({ wide }) => wide ? <ConnectionNotice store={store} host={ctx} openSettings={openCloudSettings} /> : null,
    ),
  );

  // 4. Top-level Settings section: `账号`
  registerSlot('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: 'account',
        order: -10,
        label: () => '账号',
      },
      () => <CloudV2SettingsSection store={store} />,
    ),
  );

  // 5. Consistent tab & sidebar target badges
  registerSlot('shell.titlebar.tabs.leading', () =>
    ctx.slots.register(
      {
        name: 'shell.titlebar.tabs.leading',
        id: 'cloud-v2-tab-badge',
        order: 50,
      },
      (props) => {
        const meta = resolveSessionMeta(ctx, props?.sessionId);
        return (
          <SessionTabLocationBadge
            store={store}
            sessionId={props?.sessionId}
            sessionTarget={normalizeStructuredTarget(meta)}
          />
        );
      },
    ),
  );

  registerSlot('sidebar.session.row.badge', () =>
    ctx.slots.register(
      {
        name: 'sidebar.session.row.badge',
        id: 'cloud-v2-session-badge',
        order: 50,
      },
      (props) => {
        const meta = resolveSessionMeta(ctx, props?.sessionId);
        return (
          <SidebarSessionBadge
            store={store}
            sessionId={props?.sessionId}
            inWorkspaceGroup={props?.inWorkspaceGroup}
            sessionTarget={normalizeStructuredTarget(meta)}
          />
        );
      },
    ),
  );

  registerSlot('sidebar.workspace.row.badge', () =>
    ctx.slots.register(
      {
        name: 'sidebar.workspace.row.badge',
        id: 'cloud-v2-workspace-badge',
        order: 50,
      },
      (props) => {
        const meta = resolveWorkspaceMeta(ctx, props?.workspaceId);
        return <SidebarWorkspaceBadge workspaceTarget={normalizeStructuredTarget(meta)} />;
      },
    ),
  );

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          // Ignore slot cleanup errors.
        }
      }
      controller.dispose();
      store.stop();
    });
  }
}

export {
  createCloudV2Store,
  createSwitchTransactionController,
  ComposerTargetTrigger,
  TargetSwitcherPopover,
  ComposerStatusStrip,
  CloudV2ModalHost,
  CloudV2SettingsSection,
  SessionTabLocationBadge,
  SidebarSessionBadge,
  SidebarWorkspaceBadge,
};
