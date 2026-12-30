// Orca-faithful Sidebar "Bots" section mounted in Harness `sidebar.sections.before`.
// Enhanced with keyboard search navigation (ArrowDown to first result, Enter to open first match),
// clickable collapsed +N overflow button with hidden attention/working/unread dot propagation and full tooltip.

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
} from 'react';
import { EMPTY_CARD_MASCOT_IDS, mascotAvatar, recommendedMascotColor } from '../../shared/bot-avatar.js';
import {
  BOT_SIDEBAR_DISPLAY_CHOICES,
  BOT_SIDEBAR_SORT_CHOICES,
  SIDEBAR_BOTS_MIN_HEIGHT,
  botHasSubChats,
  botPreviewCapacity,
  botPreviewSignal,
  countActiveBotSidebarFilters,
  normalizeSidebarBotsHeight,
  searchBots,
  selectCollapsedPreviewBots,
  sortAndFilterBots,
} from '../../shared/bot-sidebar-logic.js';
import {
  botsStore,
  projectBotSnapshots,
  remoteTargetUxState,
  resolveBotAvatarDotState,
  resolveLiveBotNeedsYou,
  shallowEqual,
  useBotsLocale,
  useBotsState,
  useNow,
  type BotsState,
} from '../store/bots-store';
import type { BotGroupRecord, BotRecord, BotSidebarDisplayMode, BotSidebarSort, BotSidebarView } from '../store/rpc';
import { BotAvatar } from './BotAvatar';
import { BotChevron, BotDisclosure, useBotsPresence } from './BotDisclosure';
import { BotGroupSidebarCard } from './BotGroupSidebarCard';
import { BotContextMenu, BotSidebarCard, type BotCardSearchMatch } from './BotSidebarCard';
import { BotGroupSidebarIconTile, BotSidebarIconTile } from './BotSidebarIconTile';
import { BotSubChatList } from './BotSubChatList';
import { AccessibleMenu } from './Primitives';
import {
  IconBellOff,
  IconBot,
  IconCheck,
  IconChevronsUpDown,
  IconDownload,
  IconLink,
  IconMoreHorizontal,
  IconPlus,
  IconSparkles,
  IconUsers,
} from './Icons';

export interface SidebarBotsSectionProps {
  wide?: boolean;
  expandSidebar?: () => void;
  searchQuery?: string;
  clearSearch?: () => void;
}

type SidebarEntry =
  | { kind: 'bot'; id: string; bot: BotRecord }
  | { kind: 'group'; id: string; group: BotGroupRecord };

function OptionsPopover({
  anchorRect,
  triggerRef,
  open,
  motionState,
  view,
  projectsFirst,
  hasExpandableBots,
  allCollapsed,
  onClose,
}: {
  anchorRect: DOMRect;
  triggerRef: RefObject<HTMLButtonElement | null>;
  open: boolean;
  motionState: 'open' | 'closed';
  view: BotSidebarView;
  projectsFirst: boolean;
  hasExpandableBots: boolean;
  allCollapsed: boolean;
  onClose: () => void;
}) {
  const { locale, tr } = useBotsLocale();
  if (typeof document === 'undefined') return null;

  const sortLabels: Record<BotSidebarSort, { title: string; desc?: string }> = {
    manual: { title: tr('bots.options.sortManual', 'Manual'), desc: tr('bots.options.sortManualDescription', 'Drag bots to arrange them. New bots go on top.') },
    smart: { title: tr('bots.options.sortSmart', 'Agent Activity'), desc: tr('bots.options.sortSmartDescription', 'Bots that need you, then most recent activity.') },
    recent: { title: tr('bots.options.sortRecent', 'Recent') },
    name: { title: tr('bots.options.sortName', 'Name') },
  };
  const displayLabels: Record<BotSidebarDisplayMode, string> = {
    list: tr('bots.options.displayList', locale === 'zh-CN' ? '列表' : 'List'),
    icons: tr('bots.options.displayIcons', locale === 'zh-CN' ? '图标' : 'Icons'),
  };
  const displayMode: BotSidebarDisplayMode = view.displayMode === 'icons' ? 'icons' : 'list';
  const left = Math.min(anchorRect.left, window.innerWidth - 252);
  const top = Math.min(anchorRect.bottom + 6, Math.max(8, window.innerHeight - 420));

  return (
    <AccessibleMenu
      open={open}
      onClose={onClose}
      ariaLabel={tr('bots.options.title', 'Bot options')}
      triggerRef={triggerRef}
      data-dsh-bots-popover="options"
      data-motion="presence"
      data-state={motionState}
      style={{ left, top, width: 244 }}
    >
      <div className="dsh-bots-menu-section" role="presentation">{tr('bots.options.sortBy', 'Sort by')}</div>
      {BOT_SIDEBAR_SORT_CHOICES.map((choice) => {
        const id = choice.id as BotSidebarSort;
        const meta = sortLabels[id];
        const checked = view.sortBy === id;
        return (
          <button
            key={id}
            type="button"
            role="menuitemradio"
            aria-checked={checked}
            className="dsh-bots-menu-item"
            style={{ alignItems: 'flex-start' }}
            onClick={() => void botsStore.updateGlobalSettings({ botSidebarView: { ...view, sortBy: id } })}
          >
            <span style={{ width: 14, marginTop: 2, flexShrink: 0 }} aria-hidden="true">{checked ? <IconCheck size={13} /> : null}</span>
            <span style={{ flex: '1 1 auto' }}>
              <span>{meta.title}</span>
              {meta.desc && <span className="dsh-bots-menu-item-desc">{meta.desc}</span>}
            </span>
          </button>
        );
      })}
      <div className="dsh-bots-menu-sep" role="separator" />
      <div className="dsh-bots-menu-section" role="presentation">{tr('bots.options.displayMode', locale === 'zh-CN' ? '展示方式' : 'Display')}</div>
      {BOT_SIDEBAR_DISPLAY_CHOICES.map((choice) => {
        const id = choice.id as BotSidebarDisplayMode;
        const checked = displayMode === id;
        return (
          <button
            key={id}
            type="button"
            role="menuitemradio"
            aria-checked={checked}
            data-dsh-bots-display-mode={id}
            className="dsh-bots-menu-item"
            onClick={() => void botsStore.updateGlobalSettings({ botSidebarView: { ...view, displayMode: id } })}
          >
            <span style={{ width: 14, flexShrink: 0 }} aria-hidden="true">{checked ? <IconCheck size={13} /> : null}</span>
            <span>{displayLabels[id]}</span>
          </button>
        );
      })}
      <div className="dsh-bots-menu-sep" role="separator" />
      <div className="dsh-bots-menu-section" role="presentation">{tr('bots.options.filters', 'Filters')}</div>
      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={Boolean(view.hidePausedBots)}
        className="dsh-bots-menu-item"
        onClick={() => void botsStore.updateGlobalSettings({ botSidebarView: { ...view, hidePausedBots: !view.hidePausedBots } })}
      >
        <span style={{ width: 14 }} aria-hidden="true">{view.hidePausedBots ? <IconCheck size={13} /> : null}</span>
        <span>{tr('bots.options.hidePaused', 'Hide paused bots')}</span>
      </button>
      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={Boolean(view.hideSleepingWorkers)}
        className="dsh-bots-menu-item"
        onClick={() => void botsStore.updateGlobalSettings({ botSidebarView: { ...view, hideSleepingWorkers: !view.hideSleepingWorkers } })}
      >
        <span style={{ width: 14 }} aria-hidden="true">{view.hideSleepingWorkers ? <IconCheck size={13} /> : null}</span>
        <span>{tr('bots.options.hideSleepingWorkers', 'Hide sleeping workers')}</span>
      </button>
      <div className="dsh-bots-menu-sep" role="separator" />
      {displayMode === 'list' && hasExpandableBots && (
        <>
          <button
            type="button"
            role="menuitem"
            className="dsh-bots-menu-item"
            onClick={() => void botsStore.setAllBotsCollapsed(!allCollapsed)}
          >
            <span style={{ width: 14, display: 'inline-flex', alignItems: 'center' }} aria-hidden="true"><IconChevronsUpDown size={13} /></span>
            <span>{allCollapsed ? tr('bots.section.expandAll', 'Expand all bots') : tr('bots.section.collapseAll', 'Collapse all bots')}</span>
          </button>
          <div className="dsh-bots-menu-sep" role="separator" />
        </>
      )}
      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={Boolean(projectsFirst)}
        className="dsh-bots-menu-item"
        onClick={() => void botsStore.updateGlobalSettings({ sidebarProjectsFirst: !projectsFirst })}
      >
        <span style={{ width: 14 }} aria-hidden="true">{projectsFirst ? <IconCheck size={13} /> : null}</span>
        <span>{locale === 'zh-CN' ? '工作区置顶' : 'Show workspaces first'}</span>
      </button>
    </AccessibleMenu>
  );
}

function CreateMenuPopover({
  anchorRect,
  triggerRef,
  open,
  motionState,
  botCount,
  onClose,
}: {
  anchorRect: DOMRect;
  triggerRef: RefObject<HTMLButtonElement | null>;
  open: boolean;
  motionState: 'open' | 'closed';
  botCount: number;
  onClose: () => void;
}) {
  const { tr } = useBotsLocale();
  if (typeof document === 'undefined') return null;

  const left = Math.min(anchorRect.left, window.innerWidth - 224);
  const top = Math.min(anchorRect.bottom + 6, window.innerHeight - 230);
  const openAndClose = (modal: Parameters<typeof botsStore.openModal>[0]) => { onClose(); botsStore.openModal(modal); };

  return (
    <AccessibleMenu
      open={open}
      onClose={onClose}
      ariaLabel={tr('bots.section.new', 'New bot or group')}
      triggerRef={triggerRef}
      data-dsh-bots-popover="create"
      data-motion="presence"
      data-state={motionState}
      style={{ left, top, width: 216 }}
    >
      <button type="button" role="menuitem" className="dsh-bots-menu-item" onClick={() => openAndClose({ kind: 'new-bot' })}>
        <IconPlus size={14} /><span>{tr('bots.section.startFromScratch', 'Start from scratch')}</span>
      </button>
      <button type="button" role="menuitem" className="dsh-bots-menu-item" onClick={() => openAndClose({ kind: 'templates' })}>
        <IconSparkles size={14} /><span>{tr('bots.section.browseTemplates', 'Browse templates')}</span>
      </button>
      <button type="button" role="menuitem" className="dsh-bots-menu-item" onClick={() => openAndClose({ kind: 'share', mode: 'import' })}>
        <IconLink size={14} /><span>{tr('bots.section.importFromLink', 'Import from link…')}</span>
      </button>
      <button type="button" role="menuitem" className="dsh-bots-menu-item" onClick={() => openAndClose({ kind: 'import', initialTab: 'apps' })}>
        <IconDownload size={14} /><span>{tr('bots.section.importFromApp', 'Import from another app…')}</span>
      </button>
      <div className="dsh-bots-menu-sep" role="separator" />
      <button type="button" role="menuitem" className="dsh-bots-menu-item" disabled={botCount < 2} onClick={() => openAndClose({ kind: 'group' })}>
        <IconUsers size={14} /><span>{tr('bots.section.newGroup', 'New group')}</span>
      </button>
    </AccessibleMenu>
  );
}

function CollapsedPreviewStrip({
  bots,
  needsYou,
  activeBotId,
}: {
  bots: BotRecord[];
  needsYou: Record<string, number>;
  activeBotId: string | null;
}) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const stripRef = useRef<HTMLDivElement | null>(null);
  const triggerElRef = useRef<HTMLElement | null>(null);
  const [stripWidth, setStripWidth] = useState(120);
  const [menuState, setMenuState] = useState<{ bot: BotRecord; x: number; y: number } | null>(null);

  useEffect(() => {
    const el = stripRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver((entries) => setStripWidth(entries[0]?.contentRect.width ?? 120));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const preview = useMemo(() => {
    const items = bots.map((bot) => {
      const liveNeeds = resolveLiveBotNeedsYou(bot, needsYou);
      const effectiveDot = resolveBotAvatarDotState(bot, liveNeeds);
      return {
        bot,
        status: effectiveDot ?? bot.status ?? 'idle',
        attention: liveNeeds > 0 || effectiveDot === 'attention' || effectiveDot === 'permission',
        unread: Boolean(bot.unread),
        paused: Boolean(bot.paused),
      };
    });
    const current = items.find((item) => item.bot.id === activeBotId) ?? null;
    const selectPreview = selectCollapsedPreviewBots as (
      list: typeof items,
      cap: number,
      cur: (typeof items)[number] | null,
    ) => { shown: typeof items; hidden: typeof items };
    return selectPreview(items, botPreviewCapacity(stripWidth, items.length), current);
  }, [activeBotId, bots, needsYou, stripWidth]);

  // Propagate highest-priority alert dot from hidden overflow bots and build full roster tooltip.
  const hiddenOverflow = useMemo(() => {
    if (preview.hidden.length === 0) {
      return { signal: null as 'attention' | 'working' | 'unread' | null, tooltip: '' };
    }
    let signal: 'attention' | 'working' | 'unread' | null = null;
    const lines = preview.hidden.map((item) => {
      const itemSig = botPreviewSignal(item) as 'attention' | 'working' | 'unread' | null;
      if (itemSig === 'attention') {
        signal = 'attention';
      } else if (itemSig === 'working' && signal !== 'attention') {
        signal = 'working';
      } else if (itemSig === 'unread' && !signal) {
        signal = 'unread';
      }
      const tag = itemSig === 'attention'
        ? (zh ? '（待处理）' : ' (needs you)')
        : itemSig === 'working'
          ? (zh ? '（运行中）' : ' (working)')
          : itemSig === 'unread'
            ? (zh ? '（未读）' : ' (unread)')
            : item.paused
              ? (zh ? '（已暂停）' : ' (paused)')
              : '';
      return `${item.bot.name}${tag}`;
    });
    const header = zh
      ? `点击展开其余 ${preview.hidden.length} 位队友：`
      : `Click to expand ${preview.hidden.length} more teammates:`;
    return {
      signal,
      tooltip: `${header}\n${lines.join('\n')}`,
    };
  }, [preview.hidden, zh]);

  return (
    <div ref={stripRef} className="dsh-bots-preview-strip">
      {preview.shown.map((item) => (
        <button
          key={item.bot.id}
          type="button"
          className="dsh-bots-preview-item"
          data-paused={item.paused ? 'true' : 'false'}
          data-muted={item.bot.muted ? 'true' : 'false'}
          title={item.bot.muted ? `${item.bot.name} (${tr('bots.row.muted', 'Muted')})` : item.bot.name}
          onClick={(e) => { e.stopPropagation(); botsStore.setSectionCollapsed(false); void botsStore.openBotHome(item.bot.id); }}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            triggerElRef.current = e.currentTarget;
            setMenuState({ bot: item.bot, x: e.clientX, y: e.clientY });
          }}
        >
          <BotAvatar
            botId={item.bot.id}
            host={item.bot}
            avatar={item.bot.avatar}
            avatarColor={item.bot.avatarColor}
            name={item.bot.name}
            size={20}
            radius={5}
            status={botPreviewSignal(item) as 'attention' | 'unread' | 'working' | null}
            unread={item.unread}
            paused={item.paused}
            usageLimit={Boolean(item.bot.usageLimit)}
          />
          {item.bot.muted && (
            <span className="dsh-bots-preview-muted" aria-label={tr('bots.row.muted', 'Muted')}>
              <IconBellOff size={8} />
            </span>
          )}
        </button>
      ))}
      {preview.hidden.length > 0 && (
        <button
          type="button"
          className="dsh-bots-preview-more dsh-bots-preview-more-btn"
          data-signal={hiddenOverflow.signal ?? undefined}
          title={hiddenOverflow.tooltip}
          aria-label={hiddenOverflow.tooltip}
          onClick={(e) => {
            e.stopPropagation();
            botsStore.setSectionCollapsed(false);
          }}
        >
          <span>+{preview.hidden.length}</span>
          {hiddenOverflow.signal && (
            <span
              className="dsh-bots-preview-more-dot"
              data-signal={hiddenOverflow.signal}
              aria-hidden="true"
            />
          )}
        </button>
      )}
      {menuState && (
        <BotContextMenu
          bot={menuState.bot}
          position={{ x: menuState.x, y: menuState.y }}
          triggerRef={triggerElRef}
          onClose={() => setMenuState(null)}
        />
      )}
    </div>
  );
}

function EmptyBotsCard() {
  const { tr } = useBotsLocale();
  return (
    <div className="dsh-bots-empty-card">
      <div className="dsh-bots-empty-stack">
        {EMPTY_CARD_MASCOT_IDS.map((mascotId) => (
          <span key={mascotId} className="dsh-bots-empty-stack-item">
            <BotAvatar
              avatar={mascotAvatar(mascotId)}
              avatarColor={recommendedMascotColor(mascotId)}
              size={28}
              radius={8}
            />
          </span>
        ))}
      </div>
      <div className="dsh-bots-empty-title">
        {tr('bots.section.emptyCardTitle', '你的大肥鱼队友')}
      </div>
      <div className="dsh-bots-empty-subtitle">
        {tr('bots.section.emptyCardSubtitle', '常驻协作、自主巡视与多队友联动')}
      </div>
      <div className="dsh-bots-empty-actions">
        <button
          type="button"
          className="dsh-bots-btn"
          data-variant="primary"
          data-size="sm"
          onClick={() => botsStore.openModal({ kind: 'new-bot' })}
        >
          <IconPlus size={13} />
          <span>{tr('bots.section.newBot', '新建队友')}</span>
        </button>
        <button
          type="button"
          className="dsh-bots-btn"
          data-size="sm"
          onClick={() => botsStore.openModal({ kind: 'templates' })}
        >
          <span>{tr('bots.section.templates', '模板库')}</span>
        </button>
      </div>
    </div>
  );
}

const selectSidebarBotsState = (s: BotsState) => ({
  botsEnabled: s.botsEnabled,
  bots: s.bots,
  groups: s.groups,
  needsYou: s.needsYou,
  botSidebarView: s.botSidebarView,
  sectionCollapsed: s.sectionCollapsed,
  collapsedBotIds: s.collapsedBotIds,
  activeBotId: s.activeBotId,
  activeGroupId: s.activeGroupId,
  sidebarBotsHeight: s.sidebarBotsHeight,
  sidebarProjectsFirst: s.sidebarProjectsFirst,
  chatsByBot: s.chatsByBot,
  remoteTargetHealth: s.remoteTargetHealth,
  modal: s.modal,
});

export function SidebarBotsSection({ wide = true, expandSidebar, searchQuery: externalSearchQuery = '' }: SidebarBotsSectionProps) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const now = useNow(60_000);
  const {
    botsEnabled,
    bots,
    groups,
    needsYou,
    botSidebarView: view,
    sectionCollapsed,
    collapsedBotIds,
    activeBotId,
    activeGroupId,
    sidebarBotsHeight: storedHeight,
    sidebarProjectsFirst: projectsFirst,
    chatsByBot,
    remoteTargetHealth,
    modal,
  } = useBotsState(selectSidebarBotsState, shallowEqual);

  const listRef = useRef<HTMLDivElement | null>(null);
  const optionsBtnRef = useRef<HTMLButtonElement | null>(null);
  const createBtnRef = useRef<HTMLButtonElement | null>(null);
  const lastOptionsAnchorRef = useRef<DOMRect | null>(null);
  const lastCreateAnchorRef = useRef<DOMRect | null>(null);
  const [optionsAnchor, setOptionsAnchor] = useState<DOMRect | null>(null);
  const [createAnchor, setCreateAnchor] = useState<DOMRect | null>(null);
  const trimmedSearch = externalSearchQuery.trim();
  const effectiveCollapsed = trimmedSearch !== '' ? false : sectionCollapsed;
  const [sectionBodyPresent, setSectionBodyPresent] = useState(!effectiveCollapsed);
  const [dragHeight, setDragHeight] = useState<number | null>(null);
  const [draggingBotId, setDraggingBotId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ botId: string; position: 'before' | 'after' } | null>(null);
  const [reorderAnnouncement, setReorderAnnouncement] = useState('');

  if (optionsAnchor) lastOptionsAnchorRef.current = optionsAnchor;
  if (createAnchor) lastCreateAnchorRef.current = createAnchor;

  const dedupedBots = useMemo(() => projectBotSnapshots(bots), [bots]);

  const previewPresence = useBotsPresence(effectiveCollapsed && dedupedBots.length > 0, 180);
  const optionsPresence = useBotsPresence(Boolean(optionsAnchor), 180);
  const createPresence = useBotsPresence(Boolean(createAnchor), 180);

  useEffect(() => { botsStore.start(); }, []);

  // Always dismiss sidebar popovers whenever a modal dialog opens or changes.
  useEffect(() => {
    if (modal) {
      setCreateAnchor(null);
      setOptionsAnchor(null);
    }
  }, [modal]);

  const botsById = useMemo(() => new Map(dedupedBots.map((bot) => [bot.id, bot])), [dedupedBots]);
  const collapsedSet = useMemo(() => new Set(collapsedBotIds), [collapsedBotIds]);
  const allCollapsed = dedupedBots.length > 0 && dedupedBots.every((bot) => collapsedSet.has(bot.id));
  const hasExpandableBots = useMemo(
    () => collapsedSet.size > 0 || dedupedBots.some((bot) => botHasSubChats(chatsByBot[bot.id], view.hideSleepingWorkers)),
    [dedupedBots, collapsedSet.size, chatsByBot, view.hideSleepingWorkers],
  );
  const activeFilterCount = countActiveBotSidebarFilters(view);
  const totalNeedsYou = useMemo(() => dedupedBots.reduce((sum, b) => sum + (needsYou[b.id] ?? b.needsYouCount ?? 0), 0), [dedupedBots, needsYou]);
  const remoteTargetBanner = useMemo(() => {
    let sawWarming = false;
    let sawReconnecting = false;
    for (const entry of Object.values(remoteTargetHealth)) {
      const ux = remoteTargetUxState(entry);
      if (ux?.kind === 'auth_expired') {
        return {
          kind: 'auth_expired' as const,
          text: zh ? ux.label || '需重新登录' : 'Sign in again',
          showRetry: true,
        };
      }
      if (ux?.kind === 'reconnecting') sawReconnecting = true;
      else if (ux?.kind === 'warming') sawWarming = true;
    }
    if (sawReconnecting) {
      return {
        kind: 'reconnecting' as const,
        text: zh ? '网络重连中' : 'Reconnecting',
        showRetry: true,
      };
    }
    if (sawWarming) {
      return {
        kind: 'warming' as const,
        text: zh ? '启动中' : 'Starting',
        showRetry: false,
      };
    }
    return null;
  }, [remoteTargetHealth, zh]);

  const allEntries = useMemo<SidebarEntry[]>(() => [
    ...groups.map((group): SidebarEntry => ({ kind: 'group', id: group.id, group })),
    ...dedupedBots.map((bot): SidebarEntry => ({ kind: 'bot', id: bot.id, bot })),
  ], [dedupedBots, groups]);

  const arrangedEntries = useMemo<SidebarEntry[]>(() => {
    const arrange = sortAndFilterBots as (
      entries: SidebarEntry[],
      sidebarView: BotSidebarView,
      activityOf: (entry: SidebarEntry) => { needsYou: boolean; activityAt: number },
    ) => SidebarEntry[];
    return arrange(allEntries, view, (entry) => {
      if (entry.kind === 'group') {
        return { needsYou: Boolean(entry.group.unread), activityAt: entry.group.lastActiveAt ?? entry.group.createdAt ?? 0 };
      }
      const liveNeeds = resolveLiveBotNeedsYou(entry.bot, needsYou);
      const effectiveDot = resolveBotAvatarDotState(entry.bot, liveNeeds);
      const need = liveNeeds > 0 || effectiveDot === 'attention' || effectiveDot === 'permission';
      return { needsYou: need, activityAt: entry.bot.lastActiveAt ?? entry.bot.updatedAt ?? entry.bot.createdAt ?? 0 };
    });
  }, [allEntries, needsYou, view]);

  const searchResult = useMemo(() => {
    if (!trimmedSearch) return null;
    return searchBots(arrangedEntries, trimmedSearch, {
      all: allEntries,
      purposeOf: (entry: SidebarEntry) => (entry.kind === 'bot' ? (entry.bot.purpose ?? entry.bot.description ?? null) : null),
    }) as {
      matches: Array<{ entry: SidebarEntry; matchedBy: 'name' | 'purpose'; nameSegments: { text: string; marked: boolean }[]; purpose?: { segments: { text: string; marked: boolean }[] } | null }>;
      hiddenPausedMatches: number;
    };
  }, [allEntries, arrangedEntries, trimmedSearch]);

  const resizeCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    resizeCleanupRef.current?.();
    resizeCleanupRef.current = null;
  }, []);

  const handleResizePointerDown = useCallback((event: PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    resizeCleanupRef.current?.();
    const startY = event.clientY;
    const startHeight = listRef.current?.getBoundingClientRect().height ?? storedHeight ?? 240;
    let latestHeight = startHeight;
    const detach = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onCancel);
      if (resizeCleanupRef.current === detach) {
        resizeCleanupRef.current = null;
      }
    };
    const onMove = (moveEvent: globalThis.PointerEvent) => {
      latestHeight = Math.max(SIDEBAR_BOTS_MIN_HEIGHT, Math.round(startHeight + (moveEvent.clientY - startY)));
      setDragHeight(latestHeight);
    };
    const onEnd = () => {
      detach();
      setDragHeight(null);
      const normalized = normalizeSidebarBotsHeight(latestHeight);
      if (normalized !== null) void botsStore.updateGlobalSettings({ sidebarBotsHeight: normalized });
    };
    const onCancel = () => {
      detach();
      setDragHeight(null);
    };
    resizeCleanupRef.current = detach;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onCancel);
  }, [storedHeight]);

  const handleResizeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const current = listRef.current?.getBoundingClientRect().height ?? storedHeight ?? 240;
    const next = normalizeSidebarBotsHeight(Math.max(SIDEBAR_BOTS_MIN_HEIGHT, current + (event.key === 'ArrowDown' ? 8 : -8)));
    if (next !== null) void botsStore.updateGlobalSettings({ sidebarBotsHeight: next });
  };

  const displayMode: BotSidebarDisplayMode = view.displayMode === 'icons' ? 'icons' : 'list';
  const isIconsMode = displayMode === 'icons';

  const visibleBotIds = useMemo(
    () => arrangedEntries
      .filter((entry): entry is Extract<SidebarEntry, { kind: 'bot' }> => entry.kind === 'bot')
      .map((entry) => entry.bot.id),
    [arrangedEntries],
  );

  const handleDragOverBot = (targetId: string, event: DragEvent<HTMLDivElement>) => {
    if (!draggingBotId || draggingBotId === targetId) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    const rect = event.currentTarget.getBoundingClientRect();
    const isBefore = isIconsMode
      ? event.clientX - rect.left < rect.width / 2
      : event.clientY - rect.top < rect.height / 2;
    setDropTarget({ botId: targetId, position: isBefore ? 'before' : 'after' });
  };

  const handleDropBot = (targetId: string, event: DragEvent<HTMLDivElement>) => {
    if (!draggingBotId || draggingBotId === targetId) return;
    event.preventDefault();
    const ids = dedupedBots.map((b) => b.id).filter((id) => id !== draggingBotId);
    const idx = ids.indexOf(targetId);
    if (idx >= 0) {
      ids.splice(dropTarget?.position === 'after' ? idx + 1 : idx, 0, draggingBotId);
      void botsStore.reorderBots(ids);
    }
    setDraggingBotId(null);
    setDropTarget(null);
  };

  const handleMoveBot = useCallback((botId: string, direction: 'up' | 'down') => {
    const currentVisibleIndex = visibleBotIds.indexOf(botId);
    if (currentVisibleIndex < 0) return;
    const nextVisibleIndex = direction === 'up' ? currentVisibleIndex - 1 : currentVisibleIndex + 1;
    if (nextVisibleIndex < 0 || nextVisibleIndex >= visibleBotIds.length) return;
    const neighborId = visibleBotIds[nextVisibleIndex];
    const ids = dedupedBots.map((b) => b.id).filter((id) => id !== botId);
    const neighborIndex = ids.indexOf(neighborId);
    if (neighborIndex < 0) return;
    ids.splice(direction === 'up' ? neighborIndex : neighborIndex + 1, 0, botId);
    void botsStore.reorderBots(ids);
    const botName = botsById.get(botId)?.name ?? botId;
    setReorderAnnouncement(
      zh
        ? `已将「${botName}」移至第 ${nextVisibleIndex + 1} 位（共 ${visibleBotIds.length} 位）`
        : `Moved ${botName} to position ${nextVisibleIndex + 1} of ${visibleBotIds.length}`,
    );
  }, [botsById, dedupedBots, visibleBotIds, zh]);

  if (!botsEnabled) return null;
  if (!wide) {
    return (
      <button type="button" className="dsh-bots-rail-btn" title={tr('bots.section.title', 'Bots')} onClick={() => expandSidebar?.()}>
        <IconBot size={18} />
        {totalNeedsYou > 0 && <span className="dsh-bots-rail-badge">{totalNeedsYou > 9 ? '9+' : totalNeedsYou}</span>}
      </button>
    );
  }

  const effectiveMaxHeight = dragHeight ?? storedHeight;
  const visibleRows = searchResult
    ? searchResult.matches.map((m) => ({ entry: m.entry, match: { matchedBy: m.matchedBy, nameSegments: m.nameSegments, purpose: m.purpose } as BotCardSearchMatch }))
    : arrangedEntries.map((entry) => ({ entry, match: null as BotCardSearchMatch | null }));
  if (trimmedSearch !== '' && searchResult && visibleRows.length === 0 && searchResult.hiddenPausedMatches === 0) {
    return null;
  }
  const allHiddenPaused = !searchResult && dedupedBots.length > 0 && visibleRows.length === 0 && view.hidePausedBots;
  const showPaused = () => void botsStore.updateGlobalSettings({ botSidebarView: { ...view, hidePausedBots: false } });

  const activeIconBot = (() => {
    if (!isIconsMode || activeGroupId || !activeBotId) return null;
    const matched = visibleRows.find((row) => row.entry.kind === 'bot' && row.entry.bot.id === activeBotId);
    if (!matched || matched.entry.kind !== 'bot') return null;
    return botHasSubChats(chatsByBot[matched.entry.bot.id], view.hideSleepingWorkers) ? matched.entry.bot : null;
  })();

  const hasResizeHandle = sectionBodyPresent && (dedupedBots.length > 0 || groups.length > 0);
  const activeOptionsAnchor = optionsAnchor ?? lastOptionsAnchorRef.current;
  const activeCreateAnchor = createAnchor ?? lastCreateAnchorRef.current;

  return (
    <section
      className="dsh-bots-section"
      data-has-resize={hasResizeHandle ? 'true' : 'false'}
      aria-label={tr('bots.section.title', '大肥鱼队友')}
    >
      <div className="dsh-bots-header">
        <button
          type="button"
          className="dsh-bots-header-toggle"
          onClick={() => botsStore.setSectionCollapsed(!sectionCollapsed)}
          aria-expanded={!effectiveCollapsed}
          title={effectiveCollapsed ? tr('bots.section.expand', 'Expand bots') : tr('bots.section.collapse', 'Collapse bots')}
        >
          <span>{tr('bots.section.title', '大肥鱼队友')}</span>
          <BotChevron open={!effectiveCollapsed} size={14} />
        </button>

        <div className="dsh-bots-header-spacer">
          {previewPresence.present ? (
            <div
              className="dsh-bots-preview-wrap"
              data-state={previewPresence.state}
              aria-hidden={!effectiveCollapsed ? true : undefined}
            >
              <CollapsedPreviewStrip bots={dedupedBots} needsYou={needsYou} activeBotId={activeBotId} />
            </div>
          ) : null}
        </div>

        <div className="dsh-bots-header-actions">
          <button
            ref={createBtnRef}
            type="button"
            className="dsh-bots-icon-btn"
            data-dsh-bots-trigger="create"
            data-active={createAnchor ? 'true' : 'false'}
            aria-haspopup="menu"
            aria-expanded={Boolean(createAnchor)}
            title={tr('bots.section.new', 'New bot or group')}
            onClick={(e) => { const rect = e.currentTarget.getBoundingClientRect(); setOptionsAnchor(null); setCreateAnchor((prev) => (prev ? null : rect)); }}
          >
            <IconPlus size={15} />
          </button>
          <button
            ref={optionsBtnRef}
            type="button"
            className="dsh-bots-icon-btn"
            data-dsh-bots-trigger="options"
            data-active={optionsAnchor ? 'true' : 'false'}
            aria-haspopup="menu"
            aria-expanded={Boolean(optionsAnchor)}
            title={activeFilterCount > 0 ? tr('bots.options.activeFilters', 'Bot options ({{count}} filters active)', { count: activeFilterCount }) : tr('bots.options.title', 'Bot options')}
            onClick={(e) => { const rect = e.currentTarget.getBoundingClientRect(); setCreateAnchor(null); setOptionsAnchor((prev) => (prev ? null : rect)); }}
          >
            <IconMoreHorizontal size={15} />
            {activeFilterCount > 0 && <span className="dsh-bots-filter-badge" />}
          </button>
        </div>
      </div>

      <BotDisclosure
        open={!effectiveCollapsed}
        className="dsh-bots-section-disclosure"
        onPresenceChange={setSectionBodyPresent}
      >
        {remoteTargetBanner && (
          <div
            className="dsh-bots-search-banner"
            data-dsh-bots-remote-state={remoteTargetBanner.kind}
            role="status"
          >
            <span>{remoteTargetBanner.text}</span>
            {remoteTargetBanner.showRetry && (
              <button type="button" className="dsh-bots-link-btn" onClick={() => void botsStore.refresh()}>
                {zh ? '重试' : 'Retry'}
              </button>
            )}
          </div>
        )}

        {dedupedBots.length === 0 && groups.length === 0 ? (
          <EmptyBotsCard />
        ) : (
          <>
            {searchResult && searchResult.hiddenPausedMatches > 0 && (
              <div className="dsh-bots-search-banner">
                <span>{tr('bots.search.pausedMatches', '{{count}} paused matches', { count: searchResult.hiddenPausedMatches })}</span>
                <button type="button" className="dsh-bots-link-btn" onClick={showPaused}>{tr('bots.search.show', 'Show')}</button>
              </div>
            )}

            {allHiddenPaused ? (
              <div className="dsh-bots-search-banner">
                <span>{tr('bots.options.allHidden', 'All bots are paused and hidden.')}</span>
                <button type="button" className="dsh-bots-link-btn" onClick={showPaused}>{tr('bots.search.show', 'Show')}</button>
              </div>
            ) : searchResult && visibleRows.length === 0 ? (
              <div className="dsh-bots-search-empty">
                {tr('bots.search.noMatches', 'No matches')}
              </div>
            ) : (
              <div
                ref={listRef}
                className="dsh-bots-list"
                data-display-mode={displayMode}
                data-sidebar-nested-scroller=""
                style={{ maxHeight: effectiveMaxHeight ? `${effectiveMaxHeight}px` : '40vh' }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                    setDropTarget(null);
                  }
                }}
              >
                {isIconsMode ? (
                  <>
                    <div className="dsh-bots-icon-grid" data-display-mode="icons">
                      {visibleRows.map(({ entry, match }) => {
                        if (entry.kind === 'group') {
                          return (
                            <BotGroupSidebarIconTile
                              key={`group:${entry.group.spaceId ?? ''}:${entry.group.activeHostKind ?? 'local'}:${entry.group.id}`}
                              group={entry.group}
                              botsById={botsById}
                              nameSegments={match?.nameSegments ?? null}
                            />
                          );
                        }
                        const manualSortEnabled = view.sortBy === 'manual' && !searchResult;
                        const visibleIndex = manualSortEnabled ? visibleBotIds.indexOf(entry.bot.id) : -1;
                        return (
                          <BotSidebarIconTile
                            key={`bot:${entry.bot.id}`}
                            bot={entry.bot}
                            now={now}
                            manualSort={manualSortEnabled}
                            canMoveUp={manualSortEnabled && visibleIndex > 0}
                            canMoveDown={manualSortEnabled && visibleIndex >= 0 && visibleIndex < visibleBotIds.length - 1}
                            onMoveUp={() => handleMoveBot(entry.bot.id, 'up')}
                            onMoveDown={() => handleMoveBot(entry.bot.id, 'down')}
                            searchMatch={match}
                            dragging={draggingBotId === entry.bot.id}
                            dropPosition={dropTarget?.botId === entry.bot.id ? dropTarget.position : null}
                            onDragStart={setDraggingBotId}
                            onDragOverCard={handleDragOverBot}
                            onDropCard={handleDropBot}
                            onDragEnd={() => { setDraggingBotId(null); setDropTarget(null); }}
                          />
                        );
                      })}
                    </div>
                    {activeIconBot && (
                      <div className="dsh-bots-icon-active-subchats">
                        <button
                          type="button"
                          className="dsh-bots-icon-active-subchats-header"
                          aria-expanded={!collapsedSet.has(activeIconBot.id)}
                          onClick={() => botsStore.toggleBotCollapsed(activeIconBot.id)}
                        >
                          <span className="dsh-bots-icon-active-subchats-title">{activeIconBot.name}</span>
                          <BotChevron open={!collapsedSet.has(activeIconBot.id)} size={12} />
                        </button>
                        <BotDisclosure open={!collapsedSet.has(activeIconBot.id)} className="dsh-bots-sublist-disclosure">
                          <BotSubChatList
                            bot={activeIconBot}
                            now={now}
                            hideSleepingWorkers={view.hideSleepingWorkers}
                          />
                        </BotDisclosure>
                      </div>
                    )}
                  </>
                ) : (
                  visibleRows.map(({ entry, match }) => {
                    if (entry.kind === 'group') {
                      return (
                        <BotGroupSidebarCard
                          key={`group:${entry.group.spaceId ?? ''}:${entry.group.activeHostKind ?? 'local'}:${entry.group.id}`}
                          group={entry.group}
                          botsById={botsById}
                          now={now}
                          nameSegments={match?.nameSegments ?? null}
                        />
                      );
                    }
                    const manualSortEnabled = view.sortBy === 'manual' && !searchResult;
                    const visibleIndex = manualSortEnabled ? visibleBotIds.indexOf(entry.bot.id) : -1;
                    return (
                      <BotSidebarCard
                        key={`bot:${entry.bot.id}`}
                        bot={entry.bot}
                        now={now}
                        collapsed={collapsedSet.has(entry.bot.id)}
                        hideSleepingWorkers={view.hideSleepingWorkers}
                        manualSort={manualSortEnabled}
                        canMoveUp={manualSortEnabled && visibleIndex > 0}
                        canMoveDown={manualSortEnabled && visibleIndex >= 0 && visibleIndex < visibleBotIds.length - 1}
                        onMoveUp={() => handleMoveBot(entry.bot.id, 'up')}
                        onMoveDown={() => handleMoveBot(entry.bot.id, 'down')}
                        searchMatch={match}
                        dragging={draggingBotId === entry.bot.id}
                        dropPosition={dropTarget?.botId === entry.bot.id ? dropTarget.position : null}
                        onDragStart={setDraggingBotId}
                        onDragOverCard={handleDragOverBot}
                        onDropCard={handleDropBot}
                        onDragEnd={() => { setDraggingBotId(null); setDropTarget(null); }}
                      />
                    );
                  })
                )}
              </div>
            )}

            <div className="dsh-bots-sr-only" role="status" aria-live="polite" aria-atomic="true">
              {reorderAnnouncement}
            </div>

            <div
              role="separator"
              aria-orientation="horizontal"
              aria-label={zh ? '调整大肥鱼队友分区高度' : 'Resize teammates section'}
              tabIndex={0}
              className="dsh-bots-resize-handle"
              data-dragging={dragHeight !== null ? 'true' : 'false'}
              onPointerDown={handleResizePointerDown}
              onKeyDown={handleResizeKeyDown}
            />
          </>
        )}
      </BotDisclosure>

      {optionsPresence.present && activeOptionsAnchor && (
        <OptionsPopover
          anchorRect={activeOptionsAnchor}
          triggerRef={optionsBtnRef}
          open={Boolean(optionsAnchor)}
          motionState={optionsPresence.state}
          view={view}
          projectsFirst={projectsFirst}
          hasExpandableBots={hasExpandableBots}
          allCollapsed={allCollapsed}
          onClose={() => setOptionsAnchor(null)}
        />
      )}
      {createPresence.present && activeCreateAnchor && (
        <CreateMenuPopover
          anchorRect={activeCreateAnchor}
          triggerRef={createBtnRef}
          open={Boolean(createAnchor)}
          motionState={createPresence.state}
          botCount={dedupedBots.length}
          onClose={() => setCreateAnchor(null)}
        />
      )}
    </section>
  );
}
