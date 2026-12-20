// Bot Right Panel mounted strictly as a native tab inside Harness `ui-sidebar-right`
// (respecting single-right-panel-contract). Houses Orca's 4 tabs (Home, Connectors, Chats, Files),
// BotPanelHeader, inline BotSettingsView (host="panel"), and Group workbench (Items + Members).

import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import {
  botsStore,
  resolveBotAvatarDotState,
  useBotById,
  useBotBySessionId,
  useBotsLocale,
  useBotsState,
  useGroupById,
  type BotRightPanelTab,
} from '../store/bots-store';
import { BotActivityTab } from './BotActivityTab';
import { BotAvatar, BotGroupAvatar } from './BotAvatar';
import { BotChatsTab } from './BotChatsTab';
import { BotConnectorsTab } from './BotConnectorsTab';
import { BotFilesTab } from './BotFilesTab';
import { BotGroupItemsPanel } from './BotGroupItemsPanel';
import { BotPanelHeader } from './BotPanelHeader';
import { BotSettingsView } from './BotSettingsView';
import { TabList, TabPanel, type TabListItem } from './Primitives';
import {
  IconBot,
  IconCheck,
  IconFileText,
  IconHome,
  IconMessageSquare,
  IconPlug,
  IconTrash,
  IconUsers,
} from './Icons';

export interface BotRightPanelProps {
  sessionId?: string;
  botId?: string | null;
}

type GroupRightPanelTab = 'items' | 'members';

/** Pauses CSS animations when the right panel is hidden/offscreen or the window is backgrounded. */
function usePanelOffscreen(ref: RefObject<HTMLDivElement | null>): boolean {
  const [offscreen, setOffscreen] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof window === 'undefined') {
      return undefined;
    }

    let intersecting = true;
    const sync = () => {
      const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      const zeroBox = el.offsetWidth === 0 || el.offsetHeight === 0;
      setOffscreen(hidden || zeroBox || !intersecting);
    };

    let io: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== 'undefined') {
      io = new IntersectionObserver((entries) => {
        intersecting = entries[0]?.isIntersecting ?? true;
        sync();
      });
      io.observe(el);
    }

    const onVis = () => sync();
    document.addEventListener('visibilitychange', onVis);
    sync();

    return () => {
      io?.disconnect();
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [ref]);

  return offscreen;
}

export function BotRightPanel({ sessionId, botId: explicitBotId }: BotRightPanelProps) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const sessionBot = useBotBySessionId(sessionId);
  const activeBotId = useBotsState((state) => state.activeBotId);
  const activeGroupId = useBotsState((state) => state.activeGroupId);
  const bots = useBotsState((state) => state.bots);
  const activeTab = useBotsState((state) => state.rightPanelTab);
  const rightPanelItemId = useBotsState((state) => state.rightPanelItemId);
  const settingsRoute = useBotsState((state) => state.settingsRoute);
  const needsYouMap = useBotsState((state) => state.needsYou);
  const explicitBot = useBotById(explicitBotId ?? activeBotId);
  const activeGroup = useGroupById(activeGroupId);
  const [filterOpen, setFilterOpen] = useState(false);
  const [groupTab, setGroupTab] = useState<GroupRightPanelTab>('items');
  const rootRef = useRef<HTMLDivElement | null>(null);
  const groupTabsId = useId();
  const botTabsId = useId();
  const offscreen = usePanelOffscreen(rootRef);

  useEffect(() => {
    setGroupTab('items');
  }, [activeGroup?.id]);

  useEffect(() => {
    if (activeGroup?.id && rightPanelItemId) {
      setGroupTab('items');
    }
  }, [activeGroup?.id, rightPanelItemId]);

  // When a group is explicitly active in the store (and no explicit botId prop overrides),
  // render the Group Right Panel workbench instead of falling back to bots[0].
  if (!explicitBotId && activeGroup && !activeBotId) {
    const memberBots = (activeGroup.members ?? [])
      .map((m) => bots.find((candidate) => candidate.id === m.botId))
      .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
    const groupNeedsYouCount = memberBots.reduce(
      (sum, member) => sum + (needsYouMap[member.id] ?? member.needsYouCount ?? 0),
      0,
    );

    return (
      <div
        ref={rootRef}
        className="dsh-bots-panel-root"
        data-dsh-bots-right-panel="group"
        data-offscreen={offscreen ? 'true' : 'false'}
      >
        <div className="dsh-bots-panel-header">
          <BotGroupAvatar members={memberBots} size={36} unread={activeGroup.unread} />
          <div className="dsh-bots-panel-meta">
            <div className="dsh-bots-panel-name">{activeGroup.name}</div>
            <div className="dsh-bots-panel-sub">
              {zh ? `${memberBots.length} 位大肥鱼队友` : `${memberBots.length} member bots`}
            </div>
          </div>
          <div className="dsh-bots-panel-actions">
            <button
              type="button"
              className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-icon"
              title={tr('bots.groups.manageMembers', 'Manage members…')}
              aria-label={tr('bots.groups.manageMembers', 'Manage members…')}
              onClick={() => botsStore.openModal({ kind: 'group', groupId: activeGroup.id })}
            >
              <IconUsers size={14} />
            </button>
          </div>
        </div>

        <div className="dsh-bots-panel-tabs-wrap">
          <TabList<GroupRightPanelTab>
            idPrefix={groupTabsId}
            ariaLabel={zh ? '群工作台视图' : 'Group workbench views'}
            activeId={groupTab}
            onSelect={setGroupTab}
            tabs={[
              {
                id: 'items',
                label: zh ? '群工作项' : 'Items',
                icon: <IconCheck size={13} />,
                badge: groupNeedsYouCount > 0 ? (
                  <span className="dsh-bots-badge dsh-bots-badge-warn">{groupNeedsYouCount}</span>
                ) : undefined,
              },
              {
                id: 'members',
                label: zh ? '群成员' : 'Members',
                icon: <IconUsers size={13} />,
                badge: <span className="dsh-bots-badge">{memberBots.length}</span>,
              },
            ]}
          />
        </div>

        <TabPanel idPrefix={groupTabsId} tabId="items" active={groupTab === 'items'}>
          <BotGroupItemsPanel group={activeGroup} memberBots={memberBots} />
        </TabPanel>
        <TabPanel idPrefix={groupTabsId} tabId="members" active={groupTab === 'members'}>
          <div className="dsh-bots-panel-scroll">
            <div className="dsh-bots-psection">
              <div className="dsh-bots-section-head">
                <span className="dsh-bots-section-title">
                  <IconUsers size={13} />
                  <span>{zh ? '群成员' : 'Members'}</span>
                </span>
                <button
                  type="button"
                  className="dsh-bots-pbtn dsh-bots-pbtn-xs"
                  onClick={() => botsStore.openModal({ kind: 'group', groupId: activeGroup.id })}
                >
                  {tr('bots.groups.manageMembers', 'Manage members…')}
                </button>
              </div>
              {memberBots.map((member) => {
                const memberNeedsYou = needsYouMap[member.id] ?? member.needsYouCount ?? 0;
                const memberDotState = resolveBotAvatarDotState(member, memberNeedsYou);
                return (
                  <button
                    key={member.id}
                    type="button"
                    className="dsh-bots-settings-row"
                    onClick={() => void botsStore.openBotHome(member.id)}
                  >
                    <div className="dsh-bots-row-left">
                      <BotAvatar
                        botId={member.id}
                        avatar={member.avatar}
                        avatarColor={member.avatarColor}
                        name={member.name}
                        size={28}
                        radius={8}
                        paused={member.paused}
                        status={memberDotState}
                      />
                      <span className="dsh-bots-ellipsis" style={{ fontWeight: 500 }}>{member.name}</span>
                    </div>
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                      {memberNeedsYou > 0 && (
                        <span className="dsh-bots-badge dsh-bots-badge-warn">
                          {zh ? `${memberNeedsYou} 待处理` : `${memberNeedsYou} needs you`}
                        </span>
                      )}
                      <span className="dsh-bots-muted">
                        {member.paused
                          ? tr('bots.row.paused', 'Paused')
                          : member.disconnected
                            ? tr('bots.avatar.status.disconnected', 'Disconnected')
                            : member.usageLimit
                              ? tr('bots.avatar.status.usageLimit', 'Usage limit reached')
                              : memberDotState === 'working' || memberDotState === 'monitoring'
                                ? tr('bots.avatar.status.working', 'Working')
                                : memberDotState === 'failed'
                                  ? tr('bots.avatar.status.failed', 'Action failed')
                                  : memberDotState === 'attention' || memberDotState === 'permission' || memberDotState === 'unconfirmed'
                                    ? tr('bots.avatar.status.attention', 'Needs your attention')
                                    : tr('bots.panel.idle', 'Idle')}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              className="dsh-bots-pbtn dsh-bots-pbtn-danger"
              onClick={() => botsStore.openModal({ kind: 'confirm-delete-group', groupId: activeGroup.id })}
            >
              <IconTrash size={13} />
              <span>{tr('bots.groups.delete', 'Delete group…')}</span>
            </button>
          </div>
        </TabPanel>
      </div>
    );
  }

  const bot = explicitBotId
    ? explicitBot
    : (sessionBot ?? explicitBot ?? bots[0] ?? null);

  if (!bot) {
    return (
      <div
        ref={rootRef}
        className="dsh-bots-panel-root"
        data-dsh-bots-right-panel="empty"
        data-offscreen={offscreen ? 'true' : 'false'}
      >
        <div className="dsh-bots-panel-scroll" style={{ justifyContent: 'center', alignItems: 'center' }}>
          <IconBot size={28} style={{ opacity: 0.45 }} />
          <div className="dsh-bots-muted">
            {zh ? '选择左侧任意大肥鱼队友查看概览、对话、文件与设置。' : 'Select a bot from the sidebar to inspect it.'}
          </div>
          <button
            type="button"
            className="dsh-bots-pbtn dsh-bots-pbtn-primary"
            onClick={() => botsStore.openModal({ kind: 'new-bot' })}
          >
            {tr('bots.section.newBot', 'New bot')}
          </button>
        </div>
      </div>
    );
  }

  if (settingsRoute?.host === 'panel' && settingsRoute.botId === bot.id) {
    return (
      <div
        ref={rootRef}
        className="dsh-bots-panel-root"
        data-dsh-bots-right-panel="settings"
        data-offscreen={offscreen ? 'true' : 'false'}
      >
        <BotSettingsView host="panel" botId={bot.id} />
      </div>
    );
  }

  const needsYouCount = needsYouMap[bot.id] ?? bot.needsYouCount ?? 0;

  const tabs: TabListItem<BotRightPanelTab>[] = [
    {
      id: 'home',
      label: tr('bots.items.tab', '概览'),
      icon: <IconHome size={13} />,
      badge: needsYouCount > 0 ? <span className="dsh-bots-badge dsh-bots-badge-warn">{needsYouCount}</span> : undefined,
    },
    { id: 'connectors', label: tr('bots.connectors.tab', '连接器'), icon: <IconPlug size={13} /> },
    { id: 'chats', label: tr('bots.chats.title', '对话'), icon: <IconMessageSquare size={13} /> },
    { id: 'files', label: tr('bots.files.tab', '文件'), icon: <IconFileText size={13} /> },
  ];

  const subtitle = typeof bot.activityLine === 'string'
    ? bot.activityLine
    : (bot.activityLine?.text ?? bot.description ?? undefined);

  return (
    <div
      ref={rootRef}
      className="dsh-bots-panel-root"
      data-dsh-bots-right-panel={bot.id}
      data-offscreen={offscreen ? 'true' : 'false'}
    >
      <BotPanelHeader
        bot={bot}
        subtitle={subtitle}
        showFilterToggle={activeTab === 'home'}
        filterOpen={filterOpen}
        onToggleFilter={() => setFilterOpen((prev) => !prev)}
        onOpenSettings={() => botsStore.openBotSettings(bot.id, { host: 'panel' })}
      />

      <div className="dsh-bots-panel-tabs-wrap">
        <TabList<BotRightPanelTab>
          idPrefix={botTabsId}
          ariaLabel={zh ? '队友视图标签' : 'Bot panel views'}
          activeId={activeTab}
          onSelect={(tabId) => botsStore.setRightPanelTab(tabId, bot.id)}
          tabs={tabs}
        />
      </div>

      <TabPanel idPrefix={botTabsId} tabId="home" active={activeTab === 'home'}>
        <BotActivityTab key={bot.id} bot={bot} filterOpen={filterOpen} />
      </TabPanel>
      <TabPanel idPrefix={botTabsId} tabId="connectors" active={activeTab === 'connectors'}>
        <BotConnectorsTab bot={bot} />
      </TabPanel>
      <TabPanel idPrefix={botTabsId} tabId="chats" active={activeTab === 'chats'}>
        <BotChatsTab key={bot.id} bot={bot} />
      </TabPanel>
      <TabPanel idPrefix={botTabsId} tabId="files" active={activeTab === 'files'}>
        <BotFilesTab bot={bot} />
      </TabPanel>
    </div>
  );
}
