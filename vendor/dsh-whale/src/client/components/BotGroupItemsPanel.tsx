// Combined Group Work Items workbench for the Right Panel when a multi-bot group is selected.
// Aggregates all group member work items via `bots.groups.items` (`scope: 'all'`),
// with per-member avatar capsules with open counts, status / "仅看需你处理" filters,
// quick status/snooze actions, and drill-in reuse of `BotItemDetailView` with owner banner.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BotItemStats, type DigestStatus } from './BotItemStats';
import { BotItemWait } from './BotItemWait';
import {
  botItemSnoozePickerPresets,
  botItemSnoozePresetName,
  formatBotItemNumber,
  isBotItemSnoozed,
  isBotItemStale,
  isOpenBotItemStatus,
} from '../../shared/bot-items.js';
import {
  botsStore,
  resolveBotAvatarDotState,
  resolveLiveBotNeedsYou,
  useBotsLocale,
  useBotsState,
  useNow,
} from '../store/bots-store';
import {
  BotRpcError,
  RPC_METHODS,
  callBotRpc,
  type BotGroupRecord,
  type BotRecord,
} from '../store/rpc';
import { BotAvatar } from './BotAvatar';
import { BotChevron, BotDisclosure } from './BotDisclosure';
import { BotItemDetailView, type WorkItemFull } from './BotItemDetailView';
import { BotParkedBadge, pickActiveReview } from './BotWorkReviewPanel';
import { AccessibleMenu, SplitRow } from './Primitives';
import { formatBotRelativeTime, toLocalDateTimeInputValue } from './bot-ui-helpers';
import {
  IconCheck,
  IconChevronLeft,
  IconClock,
  IconExternalLink,
  IconRefresh,
  IconX,
} from './Icons';

export type GroupItemsScope = 'group' | 'all';

export interface GroupWorkItem extends WorkItemFull {
  botId: string;
  ownerBotId?: string;
  groupId?: string | null;
  chatId?: string | null;
  threadId?: string | null;
  othersLastEventId?: number;
}

export interface GroupItemsCounts {
  total: number;
  open: number;
  needsYou: number;
  byBot: Record<string, { open: number; needsYou: number; total: number }>;
}

export interface BotGroupItemsPanelProps {
  group: BotGroupRecord;
  memberBots: BotRecord[];
  onSelectedItemChange?: (selected: { botId: string; uid: string } | null) => void;
}

const RPC_GROUPS_ITEMS = RPC_METHODS.GROUPS_ITEMS;

const STATUS_GROUPS: Array<WorkItemFull['status']> = ['needs_you', 'review', 'working', 'waiting', 'parked', 'planned', 'done', 'canceled'];

function normalizeGroupItems(rawItems: unknown, fallbackBotId?: string): GroupWorkItem[] {
  if (!Array.isArray(rawItems)) {
    return [];
  }
  const out: GroupWorkItem[] = [];
  for (const entry of rawItems) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const row = entry as Record<string, unknown>;
    const uid = String(row.uid ?? row.id ?? '').trim();
    const botId = String(row.botId ?? row.ownerBotId ?? fallbackBotId ?? '').trim();
    if (!uid || !botId) {
      continue;
    }
    out.push({
      ...(row as unknown as WorkItemFull),
      uid,
      botId,
      ownerBotId: botId,
      groupId: typeof row.groupId === 'string' ? row.groupId : null,
      chatId: typeof row.chatId === 'string' ? row.chatId : null,
      threadId: typeof row.threadId === 'string' ? row.threadId : null,
      othersLastEventId: typeof row.othersLastEventId === 'number' ? row.othersLastEventId : undefined,
    });
  }
  return out;
}

function deriveCounts(items: GroupWorkItem[], rawCounts: unknown, now: number): GroupItemsCounts {
  const byBot: Record<string, { open: number; needsYou: number; total: number }> = {};
  let total = 0;
  let open = 0;
  let needsYou = 0;

  for (const item of items) {
    const bucket = byBot[item.botId] ?? { open: 0, needsYou: 0, total: 0 };
    bucket.total += 1;
    total += 1;
    if (isOpenBotItemStatus(item.status)) {
      bucket.open += 1;
      open += 1;
      if ((item.status === 'needs_you' || item.status === 'review') && !isBotItemSnoozed(item, now)) {
        bucket.needsYou += 1;
        needsYou += 1;
      }
    }
    byBot[item.botId] = bucket;
  }

  if (!rawCounts || typeof rawCounts !== 'object') {
    return { total, open, needsYou, byBot };
  }

  const obj = rawCounts as Record<string, unknown>;
  const rawByBot = (obj.byBot && typeof obj.byBot === 'object'
    ? (obj.byBot as Record<string, unknown>)
    : null);

  if (rawByBot) {
    for (const [botId, val] of Object.entries(rawByBot)) {
      if (typeof val === 'number') {
        const cur = byBot[botId] ?? { open: 0, needsYou: 0, total: 0 };
        byBot[botId] = { ...cur, open: val };
      } else if (val && typeof val === 'object') {
        const rec = val as Record<string, unknown>;
        const cur = byBot[botId] ?? { open: 0, needsYou: 0, total: 0 };
        byBot[botId] = {
          open: typeof rec.open === 'number' ? rec.open : cur.open,
          needsYou: typeof rec.needsYou === 'number' ? rec.needsYou : cur.needsYou,
          total: typeof rec.total === 'number' ? rec.total : cur.total,
        };
      }
    }
  }

  return {
    total: typeof obj.total === 'number' ? obj.total : total,
    open: typeof obj.open === 'number' ? obj.open : open,
    needsYou: typeof obj.needsYou === 'number' ? obj.needsYou : needsYou,
    byBot,
  };
}

type StatusCounts = Partial<Record<WorkItemFull['status'], number>>;

export function BotGroupItemsPanel({
  group,
  memberBots,
  onSelectedItemChange,
}: BotGroupItemsPanelProps) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const [fetchedAt, setFetchedAt] = useState(0);
  const now = Math.max(useNow(60_000), fetchedAt);
  const rightPanelItemId = useBotsState((state) => state.rightPanelItemId);

  const needsYouMap = useBotsState((state) => state.needsYou);
  const [selectedBotId, setSelectedBotId] = useState<string | null>(null);
  const [onlyNeedsYou, setOnlyNeedsYou] = useState(false);
  const [statusFilter, setStatusFilter] = useState<'all' | DigestStatus>('all');
  const [items, setItems] = useState<GroupWorkItem[]>([]);
  const [nextCursor, setNextCursor] = useState<unknown>(null);
  const loadVersion = useRef(0);
  const [rawCounts, setRawCounts] = useState<StatusCounts | null>(null);
  const [pending, setPending] = useState<StatusCounts | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedItem, setSelectedItem] = useState<{ botId: string; uid: string } | null>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({
    done: true,
    canceled: true,
  });
  const [snoozeMenu, setSnoozeMenu] = useState<{
    item: GroupWorkItem;
    left: number;
    top: number;
    triggerEl: HTMLElement | null;
  } | null>(null);
  const [customSnoozeVal, setCustomSnoozeVal] = useState('');
  const [customSnoozeErr, setCustomSnoozeErr] = useState('');

  const memberMap = useMemo(() => new Map(memberBots.map((b) => [b.id, b])), [memberBots]);
  const memberIds = useMemo(() => (group.members ?? []).map(m => m.botId), [group.members]);

  // Reset per-group selection when switching groups
  useEffect(() => {
    setSelectedItem(null);
    setSelectedBotId(null);
    setOnlyNeedsYou(false);
    setStatusFilter('all');
    setSnoozeMenu(null);
  }, [group.id]);

  // Open an item directly when clicked from a group room message chip
  useEffect(() => {
    if (!rightPanelItemId) {
      return;
    }
    const matched = items.find((entry) => (
      entry.uid === rightPanelItemId
      || entry.id === rightPanelItemId
      || (entry.number !== undefined && `#${entry.number}` === rightPanelItemId)
      || (entry.number !== undefined && String(entry.number) === rightPanelItemId)
    ));
    if (matched) {
      setSelectedItem({ botId: matched.botId, uid: matched.uid });
    }
  }, [items, rightPanelItemId]);

  // Clear member filter if that member leaves the group
  useEffect(() => {
    if (selectedBotId && !memberMap.has(selectedBotId)) {
      setSelectedBotId(null);
    }
  }, [memberMap, selectedBotId]);

  useEffect(() => {
    onSelectedItemChange?.(selectedItem);
  }, [onSelectedItemChange, selectedItem]);

  const loadItems = useCallback(async (showSkeleton = false, cursor?: unknown) => {
    const version = ++loadVersion.current;
    if (showSkeleton) {
      setItems([]);
      setRawCounts(null);
      setPending(null);
      setNextCursor(null);
    }
    if (showSkeleton || cursor) setLoading(true);
    setError(null);
    try {
      const rpcOpts = botsStore.resolveGroupRpcOptions(group.id, memberIds);
      const res = await callBotRpc<{ items?: unknown[]; counts?: StatusCounts; pending?: StatusCounts; nextCursor?: unknown }>(RPC_GROUPS_ITEMS, {
        groupId: group.id,
        scope: 'all', cursor,
        ...(statusFilter === 'all' ? {} : { statuses: [statusFilter] }),
        ...(selectedBotId ? { botId: selectedBotId } : {}),
        ...(onlyNeedsYou ? { onlyNeedsYou: true } : {}),
      }, rpcOpts);
      if (version !== loadVersion.current) return;
      const rows = normalizeGroupItems(res?.items ?? []);
      setFetchedAt(Date.now());
      setPending(res?.pending ?? null);
      setItems(current => cursor ? [...new Map([...current, ...rows].map(item => [item.uid, item])).values()] : rows);
      setNextCursor(res?.nextCursor ?? null);
      setRawCounts(res?.counts ?? null);
    } catch (err) {
      if (version !== loadVersion.current) return;
      // Graceful fallback if backend `bots.groups.items` is not yet registered during partial dev
      if (err instanceof BotRpcError && err.code === 'unknown_method') {
        const targetBots = selectedBotId ? [selectedBotId] : memberIds;
        const settled = await Promise.allSettled(
          targetBots.map((botId) => {
            const memberRpcOpts = botsStore.resolveGroupRpcOptions(group.id, [botId]);
            return callBotRpc<{ items?: unknown[] }>(RPC_METHODS.ITEMS_OWNER_LIST, {
              botId, attentionFirst: true, onlyNeedsYou,
              ...(statusFilter === 'all' ? {} : { statuses: [statusFilter] }),
              includeClosed: true,
              limit: 100,
            }, { ...memberRpcOpts, botId }).then((r) => normalizeGroupItems(r?.items ?? r, botId));
          }),
        );
        const combined: GroupWorkItem[] = [];
        for (const result of settled) {
          if (result.status === 'fulfilled') {
            combined.push(...result.value);
          }
        }
        const finalRows = onlyNeedsYou
          ? combined.filter((item) => (item.status === 'needs_you' || item.status === 'review') && !isBotItemSnoozed(item))
          : combined;
        finalRows.sort((a, b) => (b.lastActivityAt ?? b.updatedAt ?? 0) - (a.lastActivityAt ?? a.updatedAt ?? 0));
        if (version !== loadVersion.current) return;
        setItems(finalRows);
        setRawCounts(null);
        setPending(null);
        setNextCursor(null);
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (version === loadVersion.current) setLoading(false);
    }
  }, [group.id, memberIds, onlyNeedsYou, selectedBotId, statusFilter]);

  useEffect(() => {
    void loadItems(true);
    return () => { loadVersion.current++; };
  }, [loadItems]);

  useEffect(() => botsStore.subscribeChanges(scope => {
    if (scope.botIds?.length && !scope.botIds.some(id => memberIds.includes(id))) return;
    if (!scope.kinds?.length || scope.kinds.includes('items')) void loadItems(false);
  }), [loadItems, memberIds]);

  const counts = useMemo(() => deriveCounts(items, rawCounts, now), [items, rawCounts, now]);

  const visibleItems = useMemo(() => {
    return items.filter((item) => {
      if (selectedBotId && item.botId !== selectedBotId) {
        return false;
      }
      if (onlyNeedsYou && ((item.status !== 'needs_you' && item.status !== 'review') || isBotItemSnoozed(item, now))) {
        return false;
      }
      if (statusFilter !== 'all' && item.status !== statusFilter) {
        return false;
      }
      return true;
    });
  }, [items, now, onlyNeedsYou, selectedBotId, statusFilter]);

  const orderedUids = useMemo(() => visibleItems.map((i) => i.uid), [visibleItems]);
  const statusTotal = (status: WorkItemFull['status'], due = false) => {
    const count = due ? pending?.[status] : rawCounts?.[status];
    return count ?? items.filter(item => item.status === status && (!due || !isBotItemSnoozed(item, now))).length;
  };

  const updateItemStatus = async (item: GroupWorkItem, status: WorkItemFull['status']) => {
    try {
      const rpcOpts = botsStore.resolveGroupRpcOptions(group.id, [item.botId]);
      await callBotRpc(RPC_METHODS.ITEMS_OWNER_STATUS, {
        botId: item.botId,
        uid: item.uid,
        uids: [item.uid],
        status,
      }, { ...rpcOpts, botId: item.botId });
      void loadItems(false);
      void botsStore.refresh();
    } catch (err) {
      botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    }
  };

  const snoozeItem = async (item: GroupWorkItem, until: number | null) => {
    setSnoozeMenu(null);
    setCustomSnoozeVal('');
    setCustomSnoozeErr('');
    try {
      const rpcOpts = botsStore.resolveGroupRpcOptions(group.id, [item.botId]);
      await callBotRpc(RPC_METHODS.ITEMS_OWNER_SNOOZE, {
        botId: item.botId,
        items: [{
          uid: item.uid,
          ...(item.othersLastEventId !== undefined ? { othersLastEventId: item.othersLastEventId } : {}),
        }],
        until,
      }, { ...rpcOpts, botId: item.botId });
      void loadItems(false);
      void botsStore.refresh();
    } catch (err) {
      botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    }
  };

  // Drill-in Detail View with owner avatar & name bar
  if (selectedItem) {
    const ownerBot = memberMap.get(selectedItem.botId)
      ?? botsStore.getState().bots.find((b) => b.id === selectedItem.botId)
      ?? null;

    return (
      <div className="dsh-bots-group-detail-shell" data-dsh-bots-group-item-detail={selectedItem.uid}>
        <div className="dsh-bots-group-detail-owner">
          <div className="dsh-bots-group-detail-owner-meta">
            <button
              type="button"
              className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-ghost"
              style={{ padding: '0 6px 0 4px' }}
              onClick={() => setSelectedItem(null)}
            >
              <IconChevronLeft size={12} />
              <span>{zh ? '群工作项' : 'Group items'}</span>
            </button>
            <span style={{ opacity: 0.4 }}>/</span>
            <BotAvatar
              botId={selectedItem.botId}
              avatar={ownerBot?.avatar}
              avatarColor={ownerBot?.avatarColor}
              name={ownerBot?.name ?? selectedItem.botId}
              size={20}
              radius={8}
              paused={ownerBot?.paused}
              status={resolveBotAvatarDotState(ownerBot, resolveLiveBotNeedsYou(ownerBot, needsYouMap))}
            />
            <span className="dsh-bots-group-detail-owner-name">
              {ownerBot?.name ?? selectedItem.botId}
            </span>
          </div>
          {ownerBot && (
            <button
              type="button"
              className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-ghost"
              title={zh ? `前往「${ownerBot.name}」主会话` : `Open ${ownerBot.name}’s main session`}
              onClick={() => void botsStore.openBotHome(ownerBot.id)}
            >
              <IconExternalLink size={11} />
              <span>{zh ? '主会话' : 'Main session'}</span>
            </button>
          )}
        </div>

        <BotItemDetailView
          botId={selectedItem.botId}
          itemUid={selectedItem.uid}
          orderedUids={orderedUids}
          onSelectUid={(uid) => {
            const matched = visibleItems.find((entry) => entry.uid === uid)
              ?? items.find((entry) => entry.uid === uid);
            if (matched) {
              setSelectedItem({ botId: matched.botId, uid: matched.uid });
            }
          }}
          onBack={() => {
            setSelectedItem(null);
            botsStore.setRightPanelItemId(null);
          }}
          onMutated={() => {
            void loadItems(false);
            void botsStore.refresh();
          }}
        />
      </div>
    );
  }

  const snoozePresets = botItemSnoozePickerPresets(now);

  return (
    <div className="dsh-bots-panel-scroll" data-dsh-bots-group-items={group.id}>
      {/* Status filters + Only needs you toggle */}
      <div className="dsh-bots-group-scope-bar">
        <button
          type="button"
          className="dsh-bots-chip"
          data-active={onlyNeedsYou && statusFilter === 'all' ? 'true' : 'false'}
          aria-pressed={onlyNeedsYou && statusFilter === 'all'}
          onClick={() => { setStatusFilter('all'); setOnlyNeedsYou(statusFilter !== 'all' || !onlyNeedsYou); }}
        >
          <span>{zh ? '仅看需你处理' : 'Only needs you'}</span>
          {counts.needsYou > 0 && (
            <span className="dsh-bots-badge dsh-bots-badge-warn" style={{ height: 15, minWidth: 15, padding: '0 4px' }}>
              {counts.needsYou}
            </span>
          )}
        </button>
      </div>
      <BotItemStats zh={zh} filter={statusFilter}
        counts={(loading && !items.length) || error ? null : {
          needs_you: statusTotal('needs_you', true), review: statusTotal('review', true),
          waiting: statusTotal('waiting'), done: statusTotal('done'),
        }}
        onSelect={status => {
          setOnlyNeedsYou(status !== statusFilter && (status === 'needs_you' || status === 'review'));
          setStatusFilter(status === statusFilter ? 'all' : status);
          setCollapsedGroups(current => ({ ...current, [status]: false }));
        }} />

      {/* Member avatar capsules with unclosed count */}
      {memberBots.length > 0 && (
        <div className="dsh-bots-member-pills" role="group" aria-label={zh ? '按群成员筛选' : 'Filter by member'}>
          <button
            type="button"
            className="dsh-bots-member-pill dsh-bots-member-pill-all"
            data-active={selectedBotId === null ? 'true' : 'false'}
            aria-pressed={selectedBotId === null}
            onClick={() => setSelectedBotId(null)}
          >
            <span>{zh ? '全部成员' : 'All'}</span>
            <span className="dsh-bots-member-pill-count" data-warn={counts.needsYou > 0 ? 'true' : 'false'}>
              {counts.open}
            </span>
          </button>
          {memberBots.map((bot) => {
            const stat = counts.byBot[bot.id] ?? { open: 0, needsYou: 0, total: 0 };
            const active = selectedBotId === bot.id;
            return (
              <button
                key={bot.id}
                type="button"
                className="dsh-bots-member-pill"
                data-active={active ? 'true' : 'false'}
                aria-pressed={active}
                title={zh ? `筛选「${bot.name}」的工作项（${stat.open} 项待处理）` : `Filter ${bot.name} (${stat.open} open)`}
                onClick={() => setSelectedBotId((prev) => (prev === bot.id ? null : bot.id))}
              >
                <BotAvatar
                  botId={bot.id}
                  avatar={bot.avatar}
                  avatarColor={bot.avatarColor}
                  name={bot.name}
                  size={18}
                  radius={5}
                  paused={bot.paused}
                />
                <span className="dsh-bots-member-pill-name">{bot.name}</span>
                {stat.open > 0 && (
                  <span
                    className="dsh-bots-member-pill-count"
                    data-warn={stat.needsYou > 0 ? 'true' : 'false'}
                  >
                    {stat.open}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* Error retry banner */}
      {error && (
        <div className="dsh-bots-error-box" role="alert">
          <span className="dsh-bots-ellipsis" title={error}>
            {zh ? '加载工作项失败，请重试。' : 'Couldn’t load items. Try again.'}
          </span>
          <button
            type="button"
            className="dsh-bots-pbtn dsh-bots-pbtn-xs"
            onClick={() => void loadItems(true)}
          >
            <IconRefresh size={11} />
            <span>{zh ? '重试' : 'Retry'}</span>
          </button>
        </div>
      )}

      {/* Loading skeleton */}
      {loading && items.length === 0 ? (
        <div className="dsh-bots-skeleton-list" aria-busy="true">
          {[0, 1, 2, 3].map((idx) => (
            <div key={idx} className="dsh-bots-skeleton-row">
              <div className="dsh-bots-skeleton-avatar" />
              <div className="dsh-bots-skeleton-col">
                <div className="dsh-bots-skeleton-bar dsh-bots-skeleton-bar-lg" />
                <div className="dsh-bots-skeleton-bar dsh-bots-skeleton-bar-sm" />
              </div>
            </div>
          ))}
        </div>
      ) : error && !items.length ? null : visibleItems.length === 0 ? (
        <div className="dsh-bots-empty">
          {onlyNeedsYou
            ? (zh ? '暂无需要你处理的工作项。' : 'No items need your input right now.')
            : (zh ? '群成员当前暂无工作项。' : 'No items across group members yet.')}
        </div>
      ) : (
        <div className="dsh-bots-psection">
          {STATUS_GROUPS.map((status) => {
            const rows = visibleItems.filter((item) => item.status === status);
            if (rows.length === 0) {
              return null;
            }
            const collapsed = Boolean(collapsedGroups[status]);
            return (
              <div key={status} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <button
                  type="button"
                  className="dsh-bots-item-group-btn"
                  aria-expanded={!collapsed}
                  onClick={() => setCollapsedGroups((prev) => ({ ...prev, [status]: !prev[status] }))}
                >
                  <BotChevron open={!collapsed} size={12} />
                  <span>{tr(`bots.items.status.${status}`, status)}</span>
                  <span className={`dsh-bots-badge ${status === 'needs_you' ? 'dsh-bots-badge-warn' : ''}`}>
                    {statusTotal(status, onlyNeedsYou)}
                  </span>
                </button>

                <BotDisclosure open={!collapsed}>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4, paddingBottom: 2 }}>
                    {rows.map((item) => {
                      const ownerBot = memberMap.get(item.botId);
                      const staleDays = (ownerBot as (BotRecord & { itemsStale?: number | 'never' }) | undefined)?.itemsStale ?? 5;
                      const stale = staleDays !== 'never' && isBotItemStale(item, staleDays, now);
                      const snoozed = isBotItemSnoozed(item, now);

                      return (
                        <SplitRow
                          key={`${item.botId}:${item.uid}`}
                          className="dsh-bots-item-row"
                          onPrimaryClick={() => setSelectedItem({ botId: item.botId, uid: item.uid })}
                          trailing={status !== 'done' && status !== 'canceled' ? (
                            <div className="dsh-bots-item-row-actions" onClick={(e) => e.stopPropagation()}>
                              <div className="dsh-bots-pmenu-wrap">
                                <button
                                  type="button"
                                  className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-icon"
                                  title={zh ? '延后提醒' : 'Snooze'}
                                  aria-label={zh ? '延后提醒' : 'Snooze'}
                                  aria-haspopup="menu"
                                  aria-expanded={snoozeMenu?.item.uid === item.uid}
                                  onClick={(e) => {
                                    if (snoozeMenu?.item.uid === item.uid) {
                                      setSnoozeMenu(null);
                                      return;
                                    }
                                    const rect = e.currentTarget.getBoundingClientRect();
                                    setCustomSnoozeErr('');
                                    setSnoozeMenu({
                                      item,
                                      left: Math.max(8, rect.right - 212),
                                      top: rect.bottom + 4,
                                      triggerEl: e.currentTarget,
                                    });
                                  }}
                                >
                                  <IconClock size={12} />
                                </button>
                              </div>

                              {(item.status !== 'review' || !pickActiveReview(item)?.reviewUid) && (
                                <button
                                  type="button"
                                  className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-icon"
                                  title={tr('bots.items.status.done', 'Done')}
                                  aria-label={tr('bots.items.status.done', 'Done')}
                                  onClick={() => void updateItemStatus(item, 'done')}
                                >
                                  <IconCheck size={12} />
                                </button>
                              )}
                              <button
                                type="button"
                                className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-icon"
                                title={tr('bots.items.status.canceled', 'Canceled')}
                                aria-label={tr('bots.items.status.canceled', 'Canceled')}
                                onClick={() => void updateItemStatus(item, 'canceled')}
                              >
                                <IconX size={12} />
                              </button>
                            </div>
                          ) : undefined}
                        >
                          <BotAvatar
                            botId={item.botId}
                            avatar={ownerBot?.avatar}
                            avatarColor={ownerBot?.avatarColor}
                            name={ownerBot?.name ?? item.botId}
                            size={20}
                            radius={8}
                            paused={ownerBot?.paused}
                          />

                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div className="dsh-bots-row">
                              <span className="dsh-bots-ellipsis" style={{ fontWeight: 500 }}>
                                {item.number !== undefined ? `${formatBotItemNumber(item.number)} ` : ''}
                                {item.title}
                              </span>
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 5, marginTop: 1 }}>
                              <span className="dsh-bots-group-item-owner">
                                {ownerBot?.name ?? item.botId}
                              </span>
                              {item.status === 'waiting' && (
                                <span className="dsh-bots-badge dsh-bots-badge-waiting">
                                  <span className="dsh-bots-waiting-ring" aria-hidden="true" />
                                  <span>{tr('bots.items.status.waiting', 'Waiting')}</span>
                                </span>
                              )}
                              <BotItemWait item={item} locale={locale} />
                              {(item.status === 'parked' || Boolean(item.parkedReason)) && (
                                <BotParkedBadge reason={item.parkedReason} deadline={item.parkedDeadline} />
                              )}
                              {stale && (
                                <span className="dsh-bots-badge dsh-bots-badge-warn">
                                  {tr('bots.items.stale', 'Stale')}
                                </span>
                              )}
                              {snoozed && (
                                <span className="dsh-bots-badge dsh-bots-badge-accent">
                                  {tr('bots.items.snoozed', 'Snoozed')}
                                </span>
                              )}
                              <span className="dsh-bots-muted">
                                {formatBotRelativeTime(item.lastActivityAt ?? item.updatedAt, now, locale)}
                              </span>
                            </div>
                          </div>
                        </SplitRow>
                      );
                    })}
                  </div>
                </BotDisclosure>
              </div>
            );
          })}
        </div>
      )}
      {nextCursor != null && <button type="button" className="dsh-bots-pbtn" disabled={loading}
        onClick={() => void loadItems(false, nextCursor)}>{zh ? '加载更多' : 'Load more'}</button>}

      {snoozeMenu && (
        <AccessibleMenu
          open
          onClose={() => setSnoozeMenu(null)}
          ariaLabel={zh ? '延后提醒' : 'Snooze'}
          triggerEl={snoozeMenu.triggerEl}
          closeOnScroll
          className="dsh-bots-pmenu"
          data-dsh-bots-popover="group-item-snooze"
          style={{ position: 'fixed', left: snoozeMenu.left, top: snoozeMenu.top, width: 212 }}
          onClick={(e) => e.stopPropagation()}
        >
          {snoozePresets.map((preset) => (
            <button
              key={preset.id}
              type="button"
              role="menuitem"
              className="dsh-bots-pmenu-item"
              onClick={() => void snoozeItem(snoozeMenu.item, preset.at)}
            >
              {botItemSnoozePresetName(preset, tr)}
            </button>
          ))}
          <div className="dsh-bots-pmenu-sep" role="separator" />
          <div style={{ padding: '4px 6px', display: 'flex', flexDirection: 'column', gap: 4 }}>
            <input
              type="datetime-local"
              className="dsh-bots-pinput"
              aria-label={zh ? '自定义延后时间' : 'Custom snooze time'}
              min={toLocalDateTimeInputValue()}
              style={{ fontSize: 11, padding: '3px 5px' }}
              value={customSnoozeVal}
              onChange={(e) => {
                setCustomSnoozeVal(e.target.value);
                setCustomSnoozeErr('');
              }}
            />
            {customSnoozeErr && (
              <div className="dsh-bots-error-text" role="alert" style={{ fontSize: 11 }}>
                {customSnoozeErr}
              </div>
            )}
            <button
              type="button"
              className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-primary"
              disabled={!customSnoozeVal}
              onClick={() => {
                const ts = Date.parse(customSnoozeVal);
                if (!Number.isFinite(ts) || ts <= Date.now()) {
                  setCustomSnoozeErr(zh ? '请选择未来的时间' : 'Choose a future time');
                  return;
                }
                void snoozeItem(snoozeMenu.item, ts);
              }}
            >
              {zh ? '确认时间' : 'Apply'}
            </button>
          </div>
          {snoozeMenu.item.snoozedUntil && (
            <>
              <div className="dsh-bots-pmenu-sep" role="separator" />
              <button
                type="button"
                role="menuitem"
                className="dsh-bots-pmenu-item"
                onClick={() => void snoozeItem(snoozeMenu.item, null)}
              >
                {zh ? '取消延后' : 'Clear snooze'}
              </button>
            </>
          )}
        </AccessibleMenu>
      )}
    </div>
  );
}
