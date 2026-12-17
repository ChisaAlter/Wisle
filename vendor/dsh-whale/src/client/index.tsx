// Entry point for the vendored `dsh-whale` client plugin (Orca-parity Bots UI).
// Compiled by `scripts/build-dsh-whale-client.mjs` into `vendor/dsh-whale/client/client.js`.

import './styles/bots.css';
import './styles/bots-panels.css';
import './styles/bots-enhancements.css';
import './styles/bots-group-enhancements.css';

import { useEffect, type ComponentType, type ReactNode } from 'react';
import { resolveActiveBotSelection } from '../shared/bot-sidebar-logic.js';
import { LOCALES, normalizeLocale } from '../shared/locales.js';
import { BotsModalHost } from './components/BotConfirmDialogs';
import {
  BotConversationActions,
  BotConversationFrame,
  BotConversationLeading,
  BotSessionTabLeading,
  type BotHeaderSlotProps,
} from './components/BotConversationChrome';
import { BotFirstScreen } from './components/BotFirstScreen';
import { BotGroupRoomView } from './components/BotGroupRoomView';
import { BotRightPanel, type BotRightPanelProps } from './components/BotRightPanel';
import { BotSettingsView } from './components/BotSettingsView';
import { GlobalBotsSettings } from './components/GlobalBotsSettings';
import { IconBot } from './components/Icons';
import { SidebarBotsSection } from './components/SidebarBotsSection';
import {
  BOT_FORK_OWNERS,
  forkBotSessionToFocusDirectory,
  type BotForkInvokeOptions,
  type FocusSessionEventEntry,
  type FocusSessionSummary,
  type FocusWorkspaceView,
} from './store/bot-fork-focus';
import { botsStore, type BotRightPanelTab, type HandToBotWorkspace } from './store/bots-store';
import type { BotRecord } from './store/rpc';

const NS = 'dsh-whale';
const BOTS_RIGHT_TAB_ID = 'dsh-whale:bots-panel';
const BOTS_RIGHT_TAB_KIND = 'dsh-bots';
const GROUP_PANEL_ID = 'dsh-bots:group';
const SETTINGS_PANEL_ID = 'dsh-bots:settings';
const LEGACY_WHALE_PANEL_ID = 'whale';
const PREFILL_CHAT_DRAFT_EVENT = 'dsh-bots:prefill-chat-draft';
const FLASH_CHAT_PANE_EVENT = 'dsh-bots:flash-chat-pane';
const HAND_TO_BOT_EVENT = 'dsh-bots:hand-to-bot';

const WHALE_STYLE_SELECTOR = 'style[data-dsh-whale-style]';
let cachedWhaleStyles: { id: string; css: string }[] | null = null;

function mountWhaleStyles(): () => void {
  if (typeof document === 'undefined' || !document.head) {
    return () => {};
  }
  const head = document.head;
  if (cachedWhaleStyles === null && typeof head.querySelectorAll === 'function') {
    const nodes = [...head.querySelectorAll(WHALE_STYLE_SELECTOR)];
    cachedWhaleStyles = nodes
      .map((node) => ({
        id: node.getAttribute?.('data-dsh-whale-style') ?? '',
        css: node.textContent ?? '',
      }))
      .filter((entry) => entry.id.length > 0);
  }
  if (cachedWhaleStyles) {
    for (const entry of cachedWhaleStyles) {
      const existing = typeof head.querySelector === 'function'
        ? head.querySelector(`style[data-dsh-whale-style=${JSON.stringify(entry.id)}]`)
        : null;
      if (!existing && typeof document.createElement === 'function') {
        const style = document.createElement('style');
        style.setAttribute?.('data-dsh-whale-style', entry.id);
        style.textContent = entry.css;
        head.appendChild?.(style);
      }
    }
  }
  return () => {
    if (typeof head.querySelectorAll !== 'function') return;
    for (const node of [...head.querySelectorAll(WHALE_STYLE_SELECTOR)]) {
      node.remove?.();
    }
  };
}

export const name = 'dsh-whale';
export const inject = [
  'slots',
  'locale',
  'sessions',
  'uiWorkspace',
  'connection',
  'remote',
  'settingsNavigation',
  'layout',
];

interface SessionRowLike extends FocusSessionSummary {
  origin?: string;
  displayTitle?: string;
  blank?: boolean;
  formatStatus?: string;
  id?: string;
  retainedBy?: { mainView?: number };
}

interface SessionsStateLike {
  byId?: Record<string, SessionRowLike>;
}

interface SessionsServiceLike {
  mainSessionId?:
    | string
    | null
    | (() => string | null)
    | {
      getSnapshot?: () => string | null;
      subscribe?: (listener: () => void) => () => void;
    };
  list?: {
    getSnapshot?: () => SessionsStateLike;
    subscribe?: (listener: () => void) => () => void;
  };
  open?: (sessionId: string) => Promise<void> | void;
  handleSessionAdded?: (summary: Record<string, unknown>) => void;
  binding?: (sessionId: string) => {
    ctx?: unknown;
    eventSource?: {
      getSnapshot?: () => { entries?: readonly FocusSessionEventEntry[] };
    };
  } | undefined;
  fork?: (opts: {
    sessionId: string;
    atSeq?: number;
    beforeSeq?: number;
    increaseTitle?: boolean;
    onCreated?: (childId: string) => void;
    allowMigration?: boolean;
    workspaceId?: string;
    cwd?: string;
    agentPreset?: string | null;
  }) => Promise<string>;
}

interface WorkspacesServiceLike {
  list?: {
    getSnapshot?: () => {
      items?: readonly FocusWorkspaceView[];
      scratchCwd?: string;
    };
    subscribe?: (listener: () => void) => () => void;
  };
  create?: (input: { path: string }) => Promise<{ workspaceId: string; path: string }>;
}

interface SidebarRightTabsLike {
  register: (definition: {
    id: string;
    kind: string;
    priority: 'extension' | 'builtin' | 'fallback';
    keepMounted?: boolean;
    title: () => string;
    guide?: readonly {
      id: string;
      order: number;
      title: () => string;
      description?: () => string;
      icon?: ComponentType<{ size?: number; className?: string }>;
    }[];
  }) => () => void;
}

interface SidebarRightControllerLike {
  openTab?: (kind: string, options?: { expand?: boolean }) => void;
  openTabIn?: (sessionId: string, kind: string, options?: { expand?: boolean }) => boolean;
  isExpanded?: () => boolean;
  toggleExpanded?: () => void;
}

interface WorkspaceContextMenuTarget {
  sessionId?: string;
  workspaceId?: string;
  path?: string;
  displayTitle?: string;
}

interface ContextMenusLike {
  register?: (contribution: {
    id: string;
    target: 'workspace' | 'session';
    order: number;
    resolve: (target: WorkspaceContextMenuTarget) => readonly {
      id: string;
      label: string;
      separatorBefore?: boolean;
      run: () => void;
    }[];
  }) => () => void;
}

interface SlotsServiceLike {
  spec?: (slotName: string) => unknown;
  subscribe?: (slotName: string, listener: () => void) => () => void;
  inject: (slotName: string, factory: () => () => void) => () => void;
  register: (spec: Record<string, unknown>, component: unknown) => () => void;
}

interface LocaleServiceLike {
  register?: (ns: string, dicts: Record<string, Record<string, string>>) => () => void;
  getLocale?: () => { active?: string } | string;
  getSnapshot?: () => { active?: string };
  subscribe?: (listener: () => void) => () => void;
}

interface HarnessClientContext {
  slots: SlotsServiceLike;
  locale?: LocaleServiceLike;
  sessions?: SessionsServiceLike;
  workspaces?: WorkspacesServiceLike;
  uiWorkspace?: {
    openSession?: (sessionId: string) => Promise<void> | void;
    registerSessionActions?: (
      owner: string,
      actions: {
        fork?: (sessionId: string, options?: BotForkInvokeOptions) => Promise<string>;
      },
    ) => () => void;
  };
  layout?: {
    selectPanel?: (panelId: string | null) => void;
    panelInfo?: {
      getSnapshot?: () => { activePanelId?: string | null };
      subscribe?: (listener: () => void) => () => void;
    };
    chrome?: {
      getSnapshot?: () => { rightbarShown?: boolean };
      subscribe?: (listener: () => void) => () => void;
    };
    openRightbar?: (track: boolean, fullscreen: boolean) => void;
    closeRightbar?: () => void;
    toggleRightbar?: () => boolean;
  };
  settingsNavigation?: {
    open?: (section?: string) => Promise<void> | void;
    getSnapshot?: () => { open: boolean };
    subscribe?: (listener: () => void) => () => void;
    close?: () => void;
  };
  sidebarRight?: SidebarRightControllerLike;
  sidebarRightTabs?: SidebarRightTabsLike;
  get?: (key: string) => unknown;
  inject?: (deps: string[], callback: (scoped: HarnessClientContext) => void) => () => void;
  effect: (callback: () => (() => void) | void, label?: string) => () => void;
}

function readOptionalService<T>(ctx: HarnessClientContext, key: string): T | undefined {
  if (typeof ctx.get === 'function') {
    try {
      const resolved = ctx.get(key) as T | undefined;
      if (resolved !== undefined) {
        return resolved;
      }
    } catch (err) {
      console.warn(`[dsh-whale] Optional service "${key}" unavailable`, err);
    }
    const ownDesc = Object.getOwnPropertyDescriptor(ctx, key);
    return ownDesc && 'value' in ownDesc ? (ownDesc.value as T | undefined) : undefined;
  }
  try {
    const direct = (ctx as unknown as Record<string, unknown>)[key];
    if (direct !== undefined) {
      return direct as T;
    }
  } catch (err) {
    console.warn(`[dsh-whale] Optional service "${key}" direct lookup blocked`, err);
  }
  return undefined;
}

function readLocaleActive(locale: LocaleServiceLike | undefined): string {
  const raw = locale?.getLocale?.() ?? locale?.getSnapshot?.();
  if (typeof raw === 'string') {
    return normalizeLocale(raw);
  }
  if (raw && typeof raw === 'object' && typeof raw.active === 'string') {
    return normalizeLocale(raw.active);
  }
  return 'zh-CN';
}

const mainSessionIdBySnapshotCache = new WeakMap<Record<string, SessionRowLike>, string | null>();

function readMainSessionId(sessions: SessionsServiceLike | undefined): string | null {
  try {
    const direct = sessions?.mainSessionId;
    if (typeof direct === 'string') {
      return direct.trim() || null;
    }
    if (typeof direct === 'function') {
      const value = direct();
      return typeof value === 'string' && value.trim() ? value : null;
    }
    if (direct && typeof direct === 'object' && typeof direct.getSnapshot === 'function') {
      const value = direct.getSnapshot();
      return typeof value === 'string' && value.trim() ? value : null;
    }
    const byId = sessions?.list?.getSnapshot?.()?.byId;
    if (!byId) {
      return null;
    }
    if (mainSessionIdBySnapshotCache.has(byId)) {
      return mainSessionIdBySnapshotCache.get(byId) ?? null;
    }
    let found: string | null = null;
    for (const row of Object.values(byId)) {
      if ((row?.retainedBy?.mainView ?? 0) > 0 && typeof row?.id === 'string') {
        found = row.id;
        break;
      }
    }
    mainSessionIdBySnapshotCache.set(byId, found);
    return found;
  } catch (err) {
    console.warn('[dsh-whale] Failed to inspect active mainView session', err);
  }
  return null;
}

function subscribeMainSessionId(
  sessions: SessionsServiceLike | undefined,
  listener: () => void,
): (() => void) | undefined {
  const direct = sessions?.mainSessionId;
  if (direct && typeof direct === 'object' && typeof direct.subscribe === 'function') {
    return direct.subscribe(listener);
  }
  return sessions?.list?.subscribe?.(listener);
}

function readActivePanelId(layout: HarnessClientContext['layout']): string | null {
  try {
    const raw = layout?.panelInfo?.getSnapshot?.()?.activePanelId;
    return typeof raw === 'string' && raw.trim().length > 0 ? raw : null;
  } catch (err) {
    console.warn('[dsh-whale] Failed to inspect active main panel', err);
    return null;
  }
}

function registerSlotWhenDeclared(
  ctx: HarnessClientContext,
  slotName: string,
  register: () => () => void,
  label: string,
): void {
  ctx.effect(() => {
    let installed = false;
    let disposeSlot: (() => void) | null = null;

    const tryInstall = () => {
      if (installed) {
        return;
      }
      let declared = false;
      try {
        declared = Boolean(ctx.slots?.spec?.(slotName));
      } catch (err) {
        console.warn(`[dsh-whale] Failed to check slot spec "${slotName}"`, err);
      }
      if (!declared) {
        return;
      }
      installed = true;
      disposeSlot = ctx.slots.inject(slotName, register);
    };

    const unsub = ctx.slots.subscribe?.(slotName, tryInstall);
    tryInstall();

    return () => {
      unsub?.();
      disposeSlot?.();
    };
  }, label);
}

function BotConversationFrameSeat(props: {
  children?: ReactNode;
  sessionId?: string | null;
}) {
  return (
    <BotConversationFrame
      sessionId={props.sessionId}
      renderFirstScreen={(bot, onDismiss) => (
        <div style={{ width: '100%', maxWidth: 460 }}>
          <BotFirstScreen key={bot.id} bot={bot} onDismiss={onDismiss} />
        </div>
      )}
    >
      {props.children}
    </BotConversationFrame>
  );
}

function BotSettingsPageSeat({ closePanel }: { closePanel: () => void }) {
  return <BotSettingsView host="page" onClosePage={closePanel} />;
}

function LegacyWhaleRedirect({ openDefaultBot }: { openDefaultBot: () => Promise<string | null> }) {
  useEffect(() => {
    void openDefaultBot();
  }, [openDefaultBot]);
  return null;
}

function openSessionViaHost(
  ctx: HarnessClientContext,
  sessions: SessionsServiceLike | undefined,
  sessionId: string,
  options?: {
    botId?: string;
    botName?: string;
    owner?: string;
    hostKind?: string;
    spaceId?: string | null;
    cwd?: string | null;
  },
): void {
  const id = String(sessionId ?? '').trim();
  if (!id) {
    return;
  }
  // Managed Whale bot sessions are intentionally filtered from ordinary `session/list`
  // surfaces (7-surface zero-leak invariant). Register a managed presentation-owned summary
  // on demand so `SessionManager.resolveTarget` can retain and route the session directly
  // without leaking it into ordinary sidebar/tab/workspace lists.
  const existingRow = sessions?.list?.getSnapshot?.()?.byId?.[id];
  if (!existingRow && typeof sessions?.handleSessionAdded === 'function') {
    const isCloud = id.startsWith('cloud:') || (options?.hostKind && options.hostKind !== 'local');
    const decodedSpaceId = id.startsWith('cloud:')
      ? id.slice('cloud:'.length).split(':')[0] || options?.spaceId || undefined
      : options?.spaceId || undefined;
    sessions.handleSessionAdded({
      sessionId: id,
      ...(options?.cwd ? { cwd: options.cwd } : {}),
      updatedAt: Date.now(),
      running: false,
      blank: false,
      agentAvailable: true,
      presentation: {
        owner: options?.owner || 'dsh-bots:home',
        title: options?.botName || id,
      },
      ...(options?.botId ? { botId: options.botId } : {}),
      ...(isCloud
        ? {
          backend: 'cloud',
          ...(decodedSpaceId ? { spaceId: decodedSpaceId } : {}),
          targetMode: 'sandbox',
          executionTarget: { kind: 'sandbox' },
        }
        : {}),
    });
  }
  const uiWorkspace = readOptionalService<{ openSession?: (sid: string) => Promise<void> | void }>(ctx, 'uiWorkspace');
  const tryOpen = () => Promise.resolve().then(() => {
    if (typeof uiWorkspace?.openSession === 'function') {
      return uiWorkspace.openSession(id);
    }
    if (typeof sessions?.open === 'function') {
      return sessions.open(id);
    }
    return undefined;
  });
  const clearPanel = () => {
    try {
      ctx.layout?.selectPanel?.(null);
    } catch (err) {
      console.warn('[dsh-whale] Failed to clear active panel after opening session', err);
    }
  };
  void tryOpen()
    .then(clearPanel)
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      if (/unknown session/i.test(msg) && typeof sessions?.list?.subscribe === 'function') {
        void new Promise<void>((resolve) => {
          const timer = setTimeout(() => { unsub?.(); resolve(); }, 1500);
          const unsub = sessions.list?.subscribe?.(() => {
            if (sessions.list?.getSnapshot?.()?.byId?.[id]) {
              clearTimeout(timer);
              unsub?.();
              resolve();
            }
          });
        })
          .then(() => tryOpen())
          .then(clearPanel)
          .catch((retryErr) => {
            console.warn('[dsh-whale] Failed to open session', id, retryErr);
          });
        return;
      }
      console.warn('[dsh-whale] Failed to open session', id, err);
    });
}

function readRightbarExpanded(
  ctx: HarnessClientContext,
  rightbar: SidebarRightControllerLike | null | undefined,
): boolean | null {
  try {
    if (typeof rightbar?.isExpanded === 'function') {
      return Boolean(rightbar.isExpanded());
    }
    if (typeof ctx.layout?.chrome?.getSnapshot === 'function') {
      const snap = ctx.layout.chrome.getSnapshot();
      if (snap && typeof snap.rightbarShown === 'boolean') {
        return snap.rightbarShown;
      }
    }
  } catch (err) {
    console.warn('[dsh-whale] Failed to read rightbar expanded state', err);
  }
  return null;
}

function setRightbarExpanded(
  ctx: HarnessClientContext,
  rightbar: SidebarRightControllerLike | null | undefined,
  wantOpen: boolean,
): void {
  const current = readRightbarExpanded(ctx, rightbar);
  if (current !== null && current === wantOpen) {
    return;
  }
  try {
    if (typeof rightbar?.isExpanded === 'function' && typeof rightbar?.toggleExpanded === 'function') {
      rightbar.toggleExpanded();
      return;
    }
    if (current !== null && typeof ctx.layout?.toggleRightbar === 'function') {
      if (ctx.layout.toggleRightbar()) {
        return;
      }
    }
    if (wantOpen) {
      ctx.layout?.openRightbar?.(true, false);
    } else {
      ctx.layout?.closeRightbar?.();
    }
  } catch (err) {
    console.warn('[dsh-whale] Failed to restore rightbar expanded state', err);
  }
}

export function readOpenSessionTabIds(activeSessionId?: string | null): string[] {
  const collected: string[] = [];
  const seen = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    collected.push(trimmed);
  };
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      const raw = window.localStorage.getItem('dsh.desktop.sessionTabs.v1');
      const parsed = raw ? JSON.parse(raw) : null;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          add(item);
        }
      }
    } catch {
      // Ignore malformed sessionTabs storage
    }
  }
  if (typeof document !== 'undefined') {
    try {
      const els = document.querySelectorAll('[data-dsh-session-tab]');
      for (const el of els) {
        add(el.getAttribute('data-dsh-session-tab'));
      }
    } catch {
      // Ignore DOM query errors
    }
  }
  add(activeSessionId);
  return collected;
}

function openNativeRightPanel(
  ctx: HarnessClientContext,
  sessions: SessionsServiceLike | undefined,
  capturedRightbar: SidebarRightControllerLike | null,
  botId: string,
  _tab?: BotRightPanelTab,
  lastOrdinaryRightbarOpen?: boolean | null,
): void {
  const rightbar = capturedRightbar ?? readOptionalService<SidebarRightControllerLike>(ctx, 'sidebarRight');
  if (!rightbar) {
    return;
  }
  const state = botsStore.getState();
  if (!state.activeBotId && !state.activeGroupId && state.rightSidebarOpenBeforeBots === null) {
    const snap = readRightbarExpanded(ctx, rightbar) ?? lastOrdinaryRightbarOpen ?? null;
    if (snap !== null) {
      botsStore.setRightSidebarOpenBeforeBots(snap);
    }
  }
  const targetBot = botId ? state.bots.find((entry) => entry.id === botId) : undefined;
  const botSessionId = targetBot?.chatSessionId ?? targetBot?.homeSessionId;
  const candidateSessionId = (botId ? botSessionId : null)
    ?? state.activeSessionId
    ?? readMainSessionId(sessions);
  try {
    if (candidateSessionId && typeof rightbar.openTabIn === 'function') {
      const opened = rightbar.openTabIn(candidateSessionId, BOTS_RIGHT_TAB_KIND, { expand: true });
      if (opened) {
        return;
      }
    }
    rightbar.openTab?.(BOTS_RIGHT_TAB_KIND, { expand: true });
  } catch (err) {
    console.warn('[dsh-whale] Failed to open native right sidebar tab', err);
  }
}

function registerWorkspaceHandToBotMenu(ctx: HarnessClientContext): void {
  const attach = (scoped: HarnessClientContext) => {
    const contextMenus = readOptionalService<ContextMenusLike>(scoped, 'contextMenus');
    if (typeof contextMenus?.register !== 'function') {
      return;
    }
    scoped.effect(
      () => contextMenus.register?.({
        id: 'dsh-whale.workspace.hand-to-bot',
        target: 'workspace',
        order: 150,
        resolve: (target) => {
          const cwd = String(target?.path ?? '').trim();
          if (!cwd) {
            return [];
          }
          const label = readLocaleActive(ctx.locale) === 'zh-CN'
            ? '移交给大肥鱼队友…'
            : 'Hand to teammate…';
          return [{
            id: 'dsh-whale:hand-to-bot',
            label,
            separatorBefore: true,
            run: () => {
              botsStore.openHandToBot({
                cwd,
                workspaceId: target?.workspaceId,
                name: target?.displayTitle,
              });
            },
          }];
        },
      }),
      'dsh-whale: workspace hand-to-bot context menu',
    );
    scoped.effect(
      () => contextMenus.register?.({
        id: 'dsh-whale.session.hand-to-bot', target: 'session', order: 250,
        resolve: ({ sessionId, displayTitle }) => {
          const state = botsStore.getState();
          if (!sessionId || !state.botsEnabled || !state.bots.length) return [];
          const row = readOptionalService<SessionsServiceLike>(ctx, 'sessions')?.list?.getSnapshot?.()?.byId?.[sessionId];
          if (!row || row.presentation?.owner || row.blank || row.origin === 'subagent' || row.formatStatus === 'migration-required') return [];
          if (state.sessionToBotIndex.has(sessionId)) return [];
          return [{
            id: 'dsh-whale:hand-session-to-bot',
            label: readLocaleActive(ctx.locale) === 'zh-CN' ? '交给已有队友…' : 'Link to a teammate…',
            run: () => botsStore.openHandToBot({ sessionId, cwd: row.cwd ?? '', name: displayTitle || row.displayTitle || sessionId }),
          }];
        },
      }),
      'dsh-whale: session hand-to-bot context menu',
    );
  };

  if (typeof ctx.inject === 'function') {
    ctx.inject(['contextMenus'], attach);
  } else {
    attach(ctx);
  }
}

function escapeAttrSelector(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

function findMainChatComposer(): HTMLElement | null {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') {
    return null;
  }
  const selectors = [
    '[data-dsh-composer] [data-lexical-editor="true"]',
    '[data-dsh-composer] textarea',
    '[data-dsh-composer] [contenteditable="true"]',
    'main [data-lexical-editor="true"]',
    'main textarea',
    'main [contenteditable="true"]',
  ];
  for (const selector of selectors) {
    const nodes = document.querySelectorAll<HTMLElement>(selector);
    for (const el of nodes) {
      if (el.closest?.('.dsh-bots-modal, .dsh-bots-sidebar, .dsh-bots-panel, .dsh-bots-popover')) {
        continue;
      }
      if ((el as HTMLTextAreaElement).disabled) {
        continue;
      }
      return el;
    }
  }
  return null;
}

function readComposerText(el: HTMLElement): string {
  if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
    return String((el as HTMLTextAreaElement).value ?? '');
  }
  return String(el.textContent ?? '');
}

interface SessionInputSnapshotLike {
  draft?: string;
  attachmentIds?: readonly string[];
  restoringImages?: boolean;
  edit?: unknown;
}

interface SessionInputLike {
  state?: {
    getSnapshot?: () => SessionInputSnapshotLike | undefined;
  };
  actions?: {
    persistDraft?: () => void;
  };
  setDraft?: (text: string) => void;
  cancelEdit?: () => void;
  removeAttachment?: (id: string) => boolean;
  pruneAttachments?: (ids: readonly string[]) => void;
  focus?: () => void;
}

interface ConversationServiceLike {
  input?: {
    for?: (actx: unknown) => SessionInputLike | undefined;
  };
  releaseDraftAttachment?: (id: string) => void;
}

function resolveSessionInputForId(
  ctx: HarnessClientContext,
  sessions: SessionsServiceLike | undefined,
  sessionId?: string | null,
): { conversation: ConversationServiceLike; input: SessionInputLike } | null {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!sid) {
    return null;
  }
  const conversation = readOptionalService<ConversationServiceLike>(ctx, 'conversation');
  if (typeof conversation?.input?.for !== 'function') {
    return null;
  }
  try {
    const binding = sessions?.binding?.(sid);
    if (!binding || binding.ctx === undefined || binding.ctx === null) {
      return null;
    }
    const input = conversation.input.for(binding.ctx);
    return input ? { conversation, input } : null;
  } catch {
    return null;
  }
}

function clearComposerDraftDom(el: HTMLElement): void {
  try {
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      const input = el as HTMLTextAreaElement;
      const proto = el.tagName === 'TEXTAREA'
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) {
        setter.call(input, '');
      } else {
        input.value = '';
      }
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    el.textContent = '';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  } catch (err) {
    console.warn('[dsh-whale] Failed to clear composer draft DOM', err);
  }
}

function applyComposerDraft(el: HTMLElement, text: string): boolean {
  if (readComposerText(el).trim().length > 0) {
    return false;
  }
  try {
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      const input = el as HTMLTextAreaElement;
      const proto = el.tagName === 'TEXTAREA'
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) {
        setter.call(input, text);
      } else {
        input.value = text;
      }
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus?.();
      return true;
    }
    el.focus?.();
    if (typeof document !== 'undefined' && typeof document.execCommand === 'function') {
      const inserted = document.execCommand('insertText', false, text);
      if (inserted) {
        return true;
      }
    }
    el.textContent = text;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  } catch (err) {
    console.warn('[dsh-whale] Failed to apply prefill draft to composer', err);
    return false;
  }
}

function resolveChatPaneTarget(sessionId?: string | null): HTMLElement | null {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
    return null;
  }
  const selectors: string[] = [];
  if (sessionId) {
    selectors.push(`[data-session-id="${escapeAttrSelector(sessionId)}"]`);
  }
  selectors.push('.dsh-bots-conv-frame', '[data-dsh-chat-pane]', 'main');
  for (const selector of selectors) {
    const el = document.querySelector<HTMLElement>(selector);
    if (el) {
      return el;
    }
  }
  return null;
}

function registerNativeRightSidebarTab(
  ctx: HarnessClientContext,
  onRightbarChange: (controller: SidebarRightControllerLike | null) => void,
): void {
  const attach = (scoped: HarnessClientContext) => {
    const rightbar = readOptionalService<SidebarRightControllerLike>(scoped, 'sidebarRight');
    if (rightbar) {
      onRightbarChange(rightbar);
      scoped.effect(() => () => {
        onRightbarChange(null);
      }, 'dsh-whale: sidebarRight controller ref');
    }
    const tabs = readOptionalService<SidebarRightTabsLike>(scoped, 'sidebarRightTabs');
    if (!tabs) {
      return;
    }
    const labelOf = (zh: string, en: string) => (readLocaleActive(ctx.locale) === 'zh-CN' ? zh : en);

    scoped.effect(
      () => tabs.register({
        id: BOTS_RIGHT_TAB_ID,
        kind: BOTS_RIGHT_TAB_KIND,
        priority: 'extension',
        keepMounted: true,
        title: () => labelOf('大肥鱼', 'Whale Bot'),
        guide: [{
          id: 'dsh-bots',
          order: 15,
          title: () => labelOf('大肥鱼工作台', 'Whale Bot panel'),
          description: () => labelOf('概览、待处理、连接器、对话与文件', 'Overview, connectors, chats, and files'),
          icon: IconBot,
        }],
      }),
      'dsh-whale: sidebarRight tab type',
    );

    registerSlotWhenDeclared(
      scoped,
      'sidebar.right.pane.tab',
      () => scoped.slots.register(
        { name: 'sidebar.right.pane.tab', key: BOTS_RIGHT_TAB_ID, locale: NS },
        (props: BotRightPanelProps) => <BotRightPanel sessionId={props.sessionId} botId={props.botId} />,
      ),
      'dsh-whale: sidebarRight tab body',
    );
  };

  if (typeof ctx.inject === 'function') {
    ctx.inject(['sidebarRight', 'sidebarRightTabs'], attach);
  } else {
    attach(ctx);
  }
}

function isBotHomeSession(
  bot: BotRecord,
  chatsByBot: ReturnType<typeof botsStore.getState>['chatsByBot'],
  sessionId: string,
): boolean {
  const direct = bot.chatSessionId ?? bot.homeSessionId ?? null;
  if (direct) {
    return direct === sessionId;
  }
  const homeChat = chatsByBot[bot.id]?.chats.find((c) => c.origin === 'home' && !c.closed);
  return homeChat?.sessionId === sessionId || homeChat?.chatId === sessionId;
}

function shouldPreserveOptimisticSelection(
  state: ReturnType<typeof botsStore.getState>,
  sid: string | null,
  panelId: string | null,
  sameHostView: boolean,
): boolean {
  if (!sameHostView) {
    return false;
  }
  if (sid === null && panelId === null) {
    return true;
  }
  if (!state.activeBotId || !state.bots.some((b) => b.id === state.activeBotId)) {
    return false;
  }
  return state.activeSessionId === null || state.activeSessionId !== sid;
}

function markEnteredBotSessionSeen(
  state: ReturnType<typeof botsStore.getState>,
  prevSid: string | null | undefined,
  sid: string | null,
  next: { botId: string | null; sessionId: string | null },
): void {
  if (prevSid === undefined || sid === prevSid || !next.botId || !next.sessionId) {
    return;
  }
  const bot = state.bots.find((entry) => entry.id === next.botId);
  if (!bot) {
    return;
  }
  if (bot.unread || bot.dotState === 'failed') {
    void botsStore.markChatSeen(bot.id, next.sessionId, true);
  }
  if (isBotHomeSession(bot, state.chatsByBot, next.sessionId) && (bot.upNextCount ?? 0) > 0) {
    void botsStore.markUpNextSeen(bot.id);
  }
}

export function apply(ctx: HarnessClientContext): void {
  const sessions = readOptionalService<SessionsServiceLike>(ctx, 'sessions');
  const getWorkspaces = () => readOptionalService<WorkspacesServiceLike>(ctx, 'workspaces');
  let capturedRightbar: SidebarRightControllerLike | null = null;
  let lastOrdinaryRightbarOpen: boolean | null = null;
  let lastFocusedWorkspace: { workspaceId: string; path: string } | null = null;

  ctx.effect(() => ctx.locale?.register?.(NS, {
    zh: LOCALES['zh-CN'],
    en: LOCALES['en-US'],
  }), 'dsh-whale: locale dictionaries');

  ctx.effect(mountWhaleStyles, 'dsh-whale: styles');

  const openDefaultBot = async (): Promise<string | null> => {
    if (!botsStore.getState().loaded) {
      await botsStore.refresh();
    }
    const state = botsStore.getState();
    const target = (state.petBotId ? state.bots.find((b) => b.id === state.petBotId) : null)
      ?? state.bots[0]
      ?? null;
    if (target) {
      await botsStore.openBotHome(target.id);
      return botsStore.getState().activeSessionId ?? target.chatSessionId ?? target.homeSessionId ?? null;
    }
    try {
      ctx.layout?.selectPanel?.(null);
    } catch (err) {
      console.warn('[dsh-whale] Failed to clear panel before opening new-bot modal', err);
    }
    botsStore.openModal({ kind: 'new-bot' });
    return null;
  };

  botsStore.bindHost({
    openSession: (sessionId, options) => openSessionViaHost(ctx, sessions, sessionId, options),
    selectPanel: (panelId) => {
      try {
        ctx.layout?.selectPanel?.(panelId || null);
      } catch (err) {
        console.warn(`[dsh-whale] Failed to select panel "${panelId}"`, err);
      }
    },
    openRightPanel: (botId, tab) => openNativeRightPanel(ctx, sessions, capturedRightbar, botId, tab, lastOrdinaryRightbarOpen),
    openModelSettings: () => ctx.settingsNavigation?.open?.('models'),
    openGlobalSettings: () => {
      void Promise.resolve(ctx.settingsNavigation?.open?.('pet')).catch((err) => {
        console.warn('[dsh-whale] Failed to open pet/bots settings', err);
      });
    },
    getLocale: () => readLocaleActive(ctx.locale),
    subscribeLocale: (listener) => {
      if (typeof ctx.locale?.subscribe !== 'function') {
        return () => {};
      }
      let last = readLocaleActive(ctx.locale);
      return ctx.locale.subscribe(() => {
        const next = readLocaleActive(ctx.locale);
        if (next !== last) {
          last = next;
          listener(next);
        }
      });
    },
  });

  ctx.effect(() => {
    botsStore.start();
    const syncWorkspaceAttr = () => {
      if (typeof document === 'undefined') {
        return;
      }
      if (botsStore.getState().hideBotCreatedWorkspaces) {
        document.documentElement.dataset.dshHideBotWorkspaces = 'true';
      } else {
        delete document.documentElement.dataset.dshHideBotWorkspaces;
      }
    };
    syncWorkspaceAttr();
    const unsubStore = botsStore.subscribe(syncWorkspaceAttr);
    const settings = ctx.settingsNavigation;
    const unsubSettings = settings?.subscribe?.(() => {
      if (settings.getSnapshot?.().open === false && botsStore.getState().bots.some(b => b.kickoff?.failure === 'model')) {
        void botsStore.refreshModels();
      }
    });
    return () => {
      unsubSettings?.();
      unsubStore();
      botsStore.stop();
      if (typeof document !== 'undefined') {
        delete document.documentElement.dataset.dshHideBotWorkspaces;
      }
    };
  }, 'dsh-whale: botsStore lifecycle');

  ctx.effect(() => {
    let prevState = botsStore.getState();
    let lastMainSessionId: string | null | undefined;
    let lastPanelId: string | null | undefined;
    let lastSweepSid: string | null | undefined;
    let disposed = false;
    let pendingSweepCancel: (() => void) | null = null;

    const scheduleDeferredSweep = (targetSid: string | null) => {
      pendingSweepCancel?.();
      pendingSweepCancel = null;
      const run = () => {
        pendingSweepCancel = null;
        if (disposed || botsStore.getState().bots.length === 0) return;
        void botsStore.sweepQuietChats(readOpenSessionTabIds(targetSid));
      };
      const winWithIdle = typeof window !== 'undefined'
        ? (window as Window & {
          requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number;
          cancelIdleCallback?: (id: number) => void;
        })
        : null;
      if (winWithIdle && typeof winWithIdle.requestIdleCallback === 'function') {
        const handle = winWithIdle.requestIdleCallback(run, { timeout: 300 });
        pendingSweepCancel = () => { winWithIdle.cancelIdleCallback?.(handle); };
        return;
      }
      let cancelled = false;
      pendingSweepCancel = () => { cancelled = true; };
      void Promise.resolve().then(() => {
        if (!cancelled) run();
      });
    };

    const syncMainSelection = (force = false) => {
      const currentState = botsStore.getState();
      const sid = readMainSessionId(sessions);
      const panelId = readActivePanelId(ctx.layout);
      const prevSid = lastMainSessionId;
      const sameHostView = sid === prevSid && panelId === lastPanelId;
      const dataChanged =
        currentState.loaded !== prevState.loaded
        || currentState.bots !== prevState.bots
        || currentState.chatsByBot !== prevState.chatsByBot;
      prevState = currentState;

      if (!force && sameHostView && !dataChanged) {
        return;
      }
      lastMainSessionId = sid;
      lastPanelId = panelId;

      if (!force && dataChanged && shouldPreserveOptimisticSelection(currentState, sid, panelId, sameHostView)) {
        return;
      }

      const prevActiveBotId = currentState.activeBotId;
      const prevActiveGroupId = currentState.activeGroupId;
      const settingsBotId = currentState.settingsRoute?.host === 'page' ? currentState.settingsRoute.botId : null;
      const wasInBotContext = Boolean(prevActiveBotId || prevActiveGroupId);
      const nextBot = sid && panelId === null ? (currentState.sessionToBotIndex.get(sid) ?? null) : null;

      if (sid && panelId === null && sid !== prevSid && !nextBot) {
        const row = sessions?.list?.getSnapshot?.()?.byId?.[sid];
        if (!row?.presentation) {
          const wsItems = getWorkspaces()?.list?.getSnapshot?.()?.items ?? [];
          const owningWs = wsItems.find((item) => item.sessionIds?.includes(sid));
          if (owningWs?.workspaceId && owningWs.path) {
            lastFocusedWorkspace = { workspaceId: owningWs.workspaceId, path: owningWs.path };
          }
        }
      }

      // Fast path for ordinary non-Bot session switches (`prevBot === null && nextBot === null`):
      // zero botsStore writes, zero localStorage reads, zero DOM tab queries, zero sweepQuiet HTTP calls.
      if (panelId === null && !wasInBotContext && !nextBot && !settingsBotId) {
        if (sid) {
          const rightbar = capturedRightbar ?? readOptionalService<SidebarRightControllerLike>(ctx, 'sidebarRight');
          const expanded = readRightbarExpanded(ctx, rightbar);
          if (expanded !== null) {
            lastOrdinaryRightbarOpen = expanded;
          }
        }
        return;
      }

      const next = resolveActiveBotSelection({
        activePanelId: panelId,
        mainSessionId: sid,
        bots: currentState.bots,
        chatsByBot: currentState.chatsByBot,
        prevActiveGroupId: currentState.activeGroupId,
        prevActiveBotId: currentState.activeBotId,
        settingsRouteBotId: settingsBotId,
      }) as {
        botId: string | null;
        groupId: string | null;
        sessionId: string | null;
        closePageSettings: boolean;
      };

      const rightbar = capturedRightbar ?? readOptionalService<SidebarRightControllerLike>(ctx, 'sidebarRight');
      const nextInBotContext = Boolean(next.botId || next.groupId);
      if (!wasInBotContext && nextInBotContext) {
        if (currentState.rightSidebarOpenBeforeBots === null) {
          const snap = lastOrdinaryRightbarOpen ?? readRightbarExpanded(ctx, rightbar);
          if (snap !== null) {
            botsStore.setRightSidebarOpenBeforeBots(snap);
          }
        }
      } else if (wasInBotContext && !nextInBotContext && sid && panelId === null) {
        const restoreOpen = botsStore.getState().rightSidebarOpenBeforeBots;
        if (restoreOpen !== null) {
          botsStore.setRightSidebarOpenBeforeBots(null);
          setRightbarExpanded(ctx, rightbar, restoreOpen);
        }
      }
      if (!nextInBotContext && sid && panelId === null) {
        const expanded = readRightbarExpanded(ctx, rightbar);
        if (expanded !== null) {
          lastOrdinaryRightbarOpen = expanded;
        }
      }

      if (next.closePageSettings && settingsBotId) {
        botsStore.closeBotSettings();
      }
      botsStore.setActiveSelection({
        botId: next.botId,
        groupId: next.groupId,
        sessionId: next.sessionId,
      });
      markEnteredBotSessionSeen(currentState, prevSid, sid, next);

      if (
        prevSid !== undefined
        && sid !== prevSid
        && sid !== lastSweepSid
        && currentState.bots.length > 0
        && (wasInBotContext || nextInBotContext)
      ) {
        lastSweepSid = sid;
        scheduleDeferredSweep(sid);
      }
    };

    syncMainSelection(true);
    const unsubSessions = subscribeMainSessionId(sessions, () => syncMainSelection(false));
    const unsubPanel = ctx.layout?.panelInfo?.subscribe?.(() => syncMainSelection(false));
    const unsubChrome = ctx.layout?.chrome?.subscribe?.(() => {
      const state = botsStore.getState();
      const sid = readMainSessionId(sessions);
      const panelId = readActivePanelId(ctx.layout);
      if (!state.activeBotId && !state.activeGroupId && sid && panelId === null) {
        const rightbar = capturedRightbar ?? readOptionalService<SidebarRightControllerLike>(ctx, 'sidebarRight');
        const expanded = readRightbarExpanded(ctx, rightbar);
        if (expanded !== null) {
          lastOrdinaryRightbarOpen = expanded;
        }
      }
    });
    const unsubStore = botsStore.subscribe(() => syncMainSelection(false));
    const sweepTimer = typeof window !== 'undefined' && typeof window.setInterval === 'function'
      ? window.setInterval(() => {
        if (botsStore.getState().bots.length > 0) {
          void botsStore.sweepQuietChats(readOpenSessionTabIds(readMainSessionId(sessions)));
        }
      }, 5 * 60_000)
      : null;
    return () => {
      disposed = true;
      pendingSweepCancel?.();
      pendingSweepCancel = null;
      if (sweepTimer !== null && typeof window !== 'undefined') {
        window.clearInterval(sweepTimer);
      }
      unsubSessions?.();
      unsubPanel?.();
      unsubChrome?.();
      unsubStore();
    };
  }, 'dsh-whale: active session sync');

  ctx.effect(() => {
    const uiWorkspace = readOptionalService<NonNullable<HarnessClientContext['uiWorkspace']>>(ctx, 'uiWorkspace');
    if (typeof uiWorkspace?.registerSessionActions !== 'function') {
      return undefined;
    }
    const handleBotFork = (sessionId: string, options?: BotForkInvokeOptions): Promise<string> => {
      const liveSessions = readOptionalService<SessionsServiceLike>(ctx, 'sessions') ?? sessions;
      if (typeof liveSessions?.fork !== 'function') {
        const message = readLocaleActive(ctx.locale) === 'zh-CN'
          ? '当前会话服务不可用，无法创建新对话。'
          : 'Session service is unavailable; cannot branch into a new conversation.';
        botsStore.pushToast({ message, tone: 'error' });
        return Promise.reject(new Error(message));
      }
      const byId = liveSessions.list?.getSnapshot?.()?.byId ?? {};
      const wsService = getWorkspaces();
      const wsSnapshot = wsService?.list?.getSnapshot?.();
      const events = liveSessions.binding?.(sessionId)?.eventSource?.getSnapshot?.()?.entries;
      const state = botsStore.getState();
      return forkBotSessionToFocusDirectory(
        {
          sessionId,
          atSeq: options?.atSeq,
          session: byId[sessionId],
          sessionsById: byId,
          events,
          bots: state.bots,
          chatsByBot: state.chatsByBot,
          workspaces: wsSnapshot?.items ?? [],
          scratchCwd: wsSnapshot?.scratchCwd,
          lastFocusedWorkspaceId: lastFocusedWorkspace?.workspaceId ?? null,
          lastFocusedWorkspacePath: lastFocusedWorkspace?.path ?? null,
        },
        options,
        {
          forkSession: (opts) => liveSessions.fork!(opts),
          createWorkspace: typeof wsService?.create === 'function'
            ? (input) => wsService.create!(input)
            : undefined,
          clearPanel: () => {
            try {
              ctx.layout?.selectPanel?.(null);
            } catch (err) {
              console.warn('[dsh-whale] Failed to clear active panel after bot fork', err);
            }
          },
          notifyError: (message) => {
            botsStore.pushToast({ message, tone: 'error' });
          },
        },
      );
    };

    const disposers: Array<() => void> = [];
    for (const owner of BOT_FORK_OWNERS) {
      try {
        const dispose = uiWorkspace.registerSessionActions(owner, { fork: handleBotFork });
        if (typeof dispose === 'function') {
          disposers.push(dispose);
        }
      } catch (err) {
        console.warn(`[dsh-whale] Failed to register fork action for owner "${owner}"`, err);
      }
    }
    return () => {
      for (const dispose of disposers) {
        dispose();
      }
    };
  }, 'dsh-whale: bot session fork actions');

  // Sidebar Bots section above Workspaces; `html[data-sidebar-projects-first="true"]`
  // swaps order with Workspaces via CSS without unmounting either subtree.
  registerSlotWhenDeclared(
    ctx,
    'sidebar.sections.before',
    () => ctx.slots.register(
      { name: 'sidebar.sections.before', id: 'dsh-bots', order: 10, locale: NS },
      SidebarBotsSection,
    ),
    'dsh-whale: sidebar bots section',
  );

  registerSlotWhenDeclared(
    ctx,
    'shell.titlebar.tabs.leading',
    () => ctx.slots.register(
      { name: 'shell.titlebar.tabs.leading', id: 'dsh-bots-tab-leading', order: 10, locale: NS },
      (props: BotHeaderSlotProps) => <BotSessionTabLeading sessionId={props.sessionId} />,
    ),
    'dsh-whale: session tab leading avatar',
  );

  registerSlotWhenDeclared(
    ctx,
    'conversation.session.header.leading',
    () => ctx.slots.register(
      { name: 'conversation.session.header.leading', locale: NS },
      (props: BotHeaderSlotProps) => <BotConversationLeading sessionId={props.sessionId} />,
    ),
    'dsh-whale: conversation header leading',
  );

  registerSlotWhenDeclared(
    ctx,
    'conversation.session.header.actions',
    () => ctx.slots.register(
      { name: 'conversation.session.header.actions', id: 'dsh-bots-actions', order: 30, locale: NS },
      (props: BotHeaderSlotProps) => <BotConversationActions sessionId={props.sessionId} />,
    ),
    'dsh-whale: conversation header actions',
  );

  registerSlotWhenDeclared(
    ctx,
    'conversation.hero.frame',
    () => ctx.slots.register(
      { name: 'conversation.hero.frame', id: 'dsh-bots-frame', order: 20, locale: NS },
      BotConversationFrameSeat,
    ),
    'dsh-whale: conversation frame wrapper',
  );

  registerSlotWhenDeclared(
    ctx,
    'main',
    () => ctx.slots.register(
      { name: 'main', key: GROUP_PANEL_ID, locale: NS },
      BotGroupRoomView,
    ),
    'dsh-whale: main group room panel',
  );

  registerSlotWhenDeclared(
    ctx,
    'main',
    () => ctx.slots.register(
      { name: 'main', key: SETTINGS_PANEL_ID, locale: NS },
      () => (
        <BotSettingsPageSeat
          closePanel={() => {
            botsStore.closeBotSettings();
            try {
              ctx.layout?.selectPanel?.(null);
            } catch (err) {
              console.warn('[dsh-whale] Failed to close settings panel', err);
            }
          }}
        />
      ),
    ),
    'dsh-whale: main bot settings panel',
  );

  registerSlotWhenDeclared(
    ctx,
    'main',
    () => ctx.slots.register(
      { name: 'main', key: LEGACY_WHALE_PANEL_ID, locale: NS },
      () => <LegacyWhaleRedirect openDefaultBot={openDefaultBot} />,
    ),
    'dsh-whale: legacy whale redirect panel',
  );

  registerNativeRightSidebarTab(ctx, (controller) => {
    capturedRightbar = controller;
  });

  registerWorkspaceHandToBotMenu(ctx);

  registerSlotWhenDeclared(
    ctx,
    'settings.pet.item',
    () => ctx.slots.register(
      { name: 'settings.pet.item', id: 'whale', order: 0, locale: NS },
      () => (
        <GlobalBotsSettings
          closeSettings={() => {
            try {
              ctx.settingsNavigation?.close?.();
            } catch (err) {
              console.warn('[dsh-whale] Failed to close settings overlay', err);
            }
          }}
        />
      ),
    ),
    'dsh-whale: global bots settings',
  );

  // Global modals and toasts only (never a fullscreen takeover or second right sidebar).
  registerSlotWhenDeclared(
    ctx,
    'shell.overlay',
    () => ctx.slots.register(
      { name: 'shell.overlay', id: 'dsh-bots.modals', order: 60, locale: NS },
      BotsModalHost,
    ),
    'dsh-whale: modals and toasts overlay',
  );

  ctx.effect(() => {
    const win = typeof window !== 'undefined'
      ? (window as Window & {
        __dshWhaleOpen?: () => Promise<string | null>;
        __dshWhaleHandToBot?: (
          workspace: HandToBotWorkspace,
          options?: { initialBotId?: string | null; initialPrompt?: string },
        ) => void;
        __DSH_BOTS_HAS_UNSAVED_DRAFT__?: (botId: string, homeSessionId?: string | null) => boolean;
        __DSH_BOTS_CLEAR_UNSAVED_DRAFT__?: (botId: string, homeSessionId?: string | null) => boolean;
        __DSH_BOTS_FOCUS_MAIN_COMPOSER__?: (botId: string, homeSessionId?: string | null) => boolean;
      })
      : null;
    if (!win) {
      return undefined;
    }

    const activeTimers = new Set<number>();
    const prefillTimersByBot = new Map<string, Set<number>>();
    const pendingDrafts = new Map<string, string>();
    const trackTimer = (id: number, prefillBotId?: string) => {
      activeTimers.add(id);
      if (prefillBotId) {
        let set = prefillTimersByBot.get(prefillBotId);
        if (!set) {
          set = new Set<number>();
          prefillTimersByBot.set(prefillBotId, set);
        }
        set.add(id);
      }
      return id;
    };
    const untrackTimer = (id: number, prefillBotId?: string) => {
      activeTimers.delete(id);
      if (prefillBotId) {
        const set = prefillTimersByBot.get(prefillBotId);
        set?.delete(id);
        if (set && set.size === 0) {
          prefillTimersByBot.delete(prefillBotId);
        }
      }
    };
    const clearTrackedTimer = (id: number, prefillBotId?: string) => {
      untrackTimer(id, prefillBotId);
      win.clearTimeout?.(id);
    };
    const clearPrefillTimersForBot = (botId: string) => {
      const set = prefillTimersByBot.get(botId);
      if (!set) return;
      for (const tid of [...set]) {
        clearTrackedTimer(tid, botId);
      }
    };

    const handlePrefillDraft = (event: Event) => {
      const detail = (event as CustomEvent<{
        botId?: string;
        sessionId?: string | null;
        text?: string;
      }>)?.detail;
      const text = typeof detail?.text === 'string' ? detail.text : '';
      const botId = typeof detail?.botId === 'string' ? detail.botId.trim() : '';
      if (!text.trim()) {
        return;
      }
      if (botId) {
        pendingDrafts.set(botId, text);
        try {
          win.sessionStorage?.setItem(`dsh-bots.prefillDraft:${botId}`, text);
        } catch {
          // Ignore sessionStorage errors in restricted environments.
        }
      }
      let attempts = 0;
      const tryInject = () => {
        if (botId && !pendingDrafts.has(botId)) {
          return;
        }
        attempts += 1;
        const composer = findMainChatComposer();
        if (composer && applyComposerDraft(composer, text)) {
          if (botId) {
            pendingDrafts.delete(botId);
          }
          return;
        }
        if (attempts < 5 && typeof win.setTimeout === 'function') {
          const tid = trackTimer(win.setTimeout(() => {
            untrackTimer(tid, botId || undefined);
            tryInject();
          }, 120), botId || undefined);
        }
      };
      if (typeof win.setTimeout === 'function') {
        const tid = trackTimer(win.setTimeout(() => {
          untrackTimer(tid, botId || undefined);
          tryInject();
        }, 0), botId || undefined);
      } else {
        tryInject();
      }
    };

    const handleFlashChatPane = (event: Event) => {
      const detail = (event as CustomEvent<{ botId?: string; sessionId?: string | null }>)?.detail;
      const sessionId = typeof detail?.sessionId === 'string' ? detail.sessionId : null;
      const applyFallbackFlash = () => {
        const target = resolveChatPaneTarget(sessionId);
        if (!target || target.classList?.contains('dsh-bots-pane-rim-flash')) {
          return;
        }
        target.classList?.add('dsh-bots-pane-rim-flash');
        if (typeof win.setTimeout === 'function') {
          const tid = trackTimer(win.setTimeout(() => {
            untrackTimer(tid);
            target.classList?.remove('dsh-bots-pane-rim-flash');
          }, 720));
        }
      };
      if (typeof queueMicrotask === 'function') {
        queueMicrotask(applyFallbackFlash);
      } else {
        applyFallbackFlash();
      }
    };

    const handleHandToBot = (event: Event) => {
      const detail = (event as CustomEvent<{
        cwd?: string;
        path?: string;
        workspaceId?: string;
        name?: string;
        displayTitle?: string;
        branch?: string;
        initialBotId?: string | null;
        initialPrompt?: string;
      }>)?.detail;
      const cwd = String(detail?.cwd ?? detail?.path ?? '').trim();
      if (!cwd) {
        return;
      }
      botsStore.openHandToBot(
        {
          cwd,
          workspaceId: detail?.workspaceId,
          name: detail?.name ?? detail?.displayTitle,
          branch: detail?.branch,
        },
        {
          initialBotId: detail?.initialBotId ?? null,
          initialPrompt: detail?.initialPrompt ?? '',
        },
      );
    };

    const handToBotBridge = (
      workspace: HandToBotWorkspace,
      options?: { initialBotId?: string | null; initialPrompt?: string },
    ) => {
      botsStore.openHandToBot(workspace, options);
    };

    const defaultUnsavedDraftCheck = (botId: string, homeSessionId?: string | null): boolean => {
      if (pendingDrafts.has(botId)) {
        return true;
      }
      const resolvedInput = resolveSessionInputForId(ctx, ctx.sessions, homeSessionId);
      if (resolvedInput) {
        const snap = resolvedInput.input.state?.getSnapshot?.();
        if (snap) {
          if (String(snap.draft ?? '').trim().length > 0) {
            return true;
          }
          if ((snap.attachmentIds?.length ?? 0) > 0 || snap.restoringImages === true) {
            return true;
          }
          return false;
        }
      }
      const state = botsStore.getState();
      const activeIsHome = Boolean(homeSessionId) && state.activeSessionId === homeSessionId;
      if (activeIsHome) {
        const composer = findMainChatComposer();
        if (composer && readComposerText(composer).trim().length > 0) {
          return true;
        }
      }
      return false;
    };

    const defaultClearUnsavedDraft = (botId: string, homeSessionId?: string | null): boolean => {
      let clearedAny = false;
      if (pendingDrafts.delete(botId)) {
        clearedAny = true;
      }
      clearPrefillTimersForBot(botId);

      const resolvedInput = resolveSessionInputForId(ctx, ctx.sessions, homeSessionId);
      if (resolvedInput) {
        const { conversation, input } = resolvedInput;
        try {
          const snap = input.state?.getSnapshot?.();
          if (snap?.edit) {
            input.cancelEdit?.();
            clearedAny = true;
          }
          if (typeof input.setDraft === 'function') {
            input.setDraft('');
            clearedAny = true;
          }
          const attachmentIds = [...(input.state?.getSnapshot?.()?.attachmentIds ?? [])];
          if (attachmentIds.length > 0) {
            for (const attachmentId of attachmentIds) {
              input.removeAttachment?.(attachmentId);
            }
            const remainingIds = input.state?.getSnapshot?.()?.attachmentIds ?? [];
            if (remainingIds.length > 0) {
              input.pruneAttachments?.([]);
            }
            for (const attachmentId of attachmentIds) {
              conversation.releaseDraftAttachment?.(attachmentId);
            }
            clearedAny = true;
          }
          input.actions?.persistDraft?.();
        } catch (err) {
          console.warn('[dsh-whale] Failed to clear conversation session draft', err);
        }
        return clearedAny;
      }

      const state = botsStore.getState();
      const activeIsHome = Boolean(homeSessionId) && state.activeSessionId === homeSessionId;
      if (activeIsHome) {
        const composer = findMainChatComposer();
        if (composer && readComposerText(composer).trim().length > 0) {
          clearComposerDraftDom(composer);
          clearedAny = true;
        }
      }
      return clearedAny;
    };

    const defaultFocusMainComposer = (_botId: string, homeSessionId?: string | null): boolean => {
      const resolvedInput = resolveSessionInputForId(ctx, ctx.sessions, homeSessionId);
      if (typeof resolvedInput?.input.focus === 'function') {
        try {
          resolvedInput.input.focus();
          return true;
        } catch {
          // Fall through to DOM focus.
        }
      }
      const composer = findMainChatComposer();
      if (composer && typeof composer.focus === 'function') {
        composer.focus();
        return true;
      }
      return false;
    };

    const previousOpen = win.__dshWhaleOpen;
    const previousHandToBot = win.__dshWhaleHandToBot;
    const previousDraftHook = win.__DSH_BOTS_HAS_UNSAVED_DRAFT__;
    const previousClearDraftHook = win.__DSH_BOTS_CLEAR_UNSAVED_DRAFT__;
    const previousFocusComposerHook = win.__DSH_BOTS_FOCUS_MAIN_COMPOSER__;

    win.__dshWhaleOpen = openDefaultBot;
    win.__dshWhaleHandToBot = handToBotBridge;
    if (typeof previousDraftHook !== 'function') {
      win.__DSH_BOTS_HAS_UNSAVED_DRAFT__ = defaultUnsavedDraftCheck;
    }
    if (typeof previousClearDraftHook !== 'function') {
      win.__DSH_BOTS_CLEAR_UNSAVED_DRAFT__ = defaultClearUnsavedDraft;
    }
    if (typeof previousFocusComposerHook !== 'function') {
      win.__DSH_BOTS_FOCUS_MAIN_COMPOSER__ = defaultFocusMainComposer;
    }

    win.addEventListener?.(PREFILL_CHAT_DRAFT_EVENT, handlePrefillDraft);
    win.addEventListener?.(FLASH_CHAT_PANE_EVENT, handleFlashChatPane);
    win.addEventListener?.(HAND_TO_BOT_EVENT, handleHandToBot);

    return () => {
      for (const tid of [...activeTimers]) {
        clearTrackedTimer(tid);
      }
      prefillTimersByBot.clear();
      pendingDrafts.clear();
      win.removeEventListener?.(PREFILL_CHAT_DRAFT_EVENT, handlePrefillDraft);
      win.removeEventListener?.(FLASH_CHAT_PANE_EVENT, handleFlashChatPane);
      win.removeEventListener?.(HAND_TO_BOT_EVENT, handleHandToBot);

      if (win.__dshWhaleOpen === openDefaultBot) {
        if (previousOpen !== undefined) {
          win.__dshWhaleOpen = previousOpen;
        } else {
          delete win.__dshWhaleOpen;
        }
      }
      if (win.__dshWhaleHandToBot === handToBotBridge) {
        if (previousHandToBot !== undefined) {
          win.__dshWhaleHandToBot = previousHandToBot;
        } else {
          delete win.__dshWhaleHandToBot;
        }
      }
      if (win.__DSH_BOTS_HAS_UNSAVED_DRAFT__ === defaultUnsavedDraftCheck) {
        if (previousDraftHook !== undefined) {
          win.__DSH_BOTS_HAS_UNSAVED_DRAFT__ = previousDraftHook;
        } else {
          delete win.__DSH_BOTS_HAS_UNSAVED_DRAFT__;
        }
      }
      if (win.__DSH_BOTS_CLEAR_UNSAVED_DRAFT__ === defaultClearUnsavedDraft) {
        if (previousClearDraftHook !== undefined) {
          win.__DSH_BOTS_CLEAR_UNSAVED_DRAFT__ = previousClearDraftHook;
        } else {
          delete win.__DSH_BOTS_CLEAR_UNSAVED_DRAFT__;
        }
      }
      if (win.__DSH_BOTS_FOCUS_MAIN_COMPOSER__ === defaultFocusMainComposer) {
        if (previousFocusComposerHook !== undefined) {
          win.__DSH_BOTS_FOCUS_MAIN_COMPOSER__ = previousFocusComposerHook;
        } else {
          delete win.__DSH_BOTS_FOCUS_MAIN_COMPOSER__;
        }
      }
    };
  }, 'dsh-whale: desktop pet jump & client event bridges');
}
