// Teammate inbox. Totals describe the whole conversation scope; rows are paged.
import { budgetCost, cachePercent } from './budget-reading';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BOT_ITEM_STATUSES,
  botItemPrUrl,
  botItemQuestionShape,
  botItemSnoozePickerPresets,
  botItemSnoozePresetName,
  formatBotItemNumber,
  isBotItemSnoozed,
  isBotItemStale,
} from '../../shared/bot-items.js';
import {
  askLockKey,
  buildOwnerAnswerPayload,
  buildQuickAskRequestId,
  resolveItemQuestionEventId,
} from './bot-quick-ask';
import {
  botsStore,
  resolveBotAvatarDotState,
  useBotsLocale,
  useBotsState,
  useNow,
} from '../store/bots-store';
import {
  RPC_METHODS,
  callBotRpc,
  getBotBudgetUsage,
  listBotProjects,
  type BotBudgetUsageSummary,
  type BotProjectOption,
  type BotRecord,
} from '../store/rpc';
import {
  BotActivityUpcoming,
  type AutomationRow,
  type SuggestionRow,
} from './BotActivityUpcoming';
import { LegacyProjectHistory } from './LegacyProjectHistory';
import { BotItemStats, type DigestStatus } from './BotItemStats';
import { BotItemWait } from './BotItemWait';
import { BotAvatar } from './BotAvatar';
import { BotChevron, BotDisclosure } from './BotDisclosure';
import { ConfirmDialogShell } from './BotConfirmDialogs';
import { AccessibleMenu, Button, SplitRow } from './Primitives';
import { formatBotRelativeTime, toLocalDateTimeInputValue } from './bot-ui-helpers';
import {
  BotItemDetailView,
  writeBotItemDraft,
  type WorkItemFull,
  type WorkItemLink,
} from './BotItemDetailView';
import {
  BotItemQuestionStep,
  type AskQuestionShape,
  type AskSubmitPayload,
} from './BotItemQuestionStep';
import { BotParkedBadge, BotWorkReviewPanel, pickActiveReview } from './BotWorkReviewPanel';
import {
  IconAlertTriangle,
  IconCheck,
  IconChevronDown,
  IconClock,
  IconExternalLink,
  IconFolder,
  IconLink,
  IconShield,
  IconSparkles,
  IconX,
} from './Icons';

export interface BotActivityTabProps {
  bot: BotRecord;
  filterOpen: boolean;
}

interface AccessRequestRow {
  id: string;
  botId: string;
  requesterId: string;
  requesterName?: string;
  source?: string;
  message?: string;
  status: string;
  createdAt?: number;
}

type DigestWorkItem = WorkItemFull & {
  chatId?: string;
  risk?: string | null;
  recommended?: string | null;
  evidenceLinks?: WorkItemLink[];
  othersLastEventId?: number;
};
type InboxFilter = 'all' | 'attention' | DigestStatus;
type InboxPage = {
  items: DigestWorkItem[];
  fetchedAt?: number;
  counts?: Record<string, number>;
  pending?: { needs_you: number; review: number };
  nextCursor?: { lastActivityAt: number; number: number; priority?: number } | null;
};
const STATUS_GROUPS: Array<WorkItemFull['status']> = [
  'needs_you',
  'review',
  'working',
  'waiting',
  'parked',
  'planned',
  'done',
  'canceled',
];

function normalizeWorkItems(raw: unknown): DigestWorkItem[] {
  const arr = Array.isArray(raw)
    ? raw
    : (raw && typeof raw === 'object' && Array.isArray((raw as { items?: unknown[] }).items)
      ? (raw as { items: unknown[] }).items
      : []);
  return arr
    .filter((row): row is Record<string, unknown> => Boolean(row && typeof row === 'object'))
    .map((row) => ({
      ...(row as unknown as DigestWorkItem),
      uid: String(row.uid ?? row.id ?? ''),
    }))
    .filter((row) => row.uid.length > 0);
}

function extractItemRisk(item: DigestWorkItem, zh: boolean): string | null {
  if (typeof item.risk === 'string' && item.risk.trim()) {
    return item.risk.trim();
  }
  const qData = item.question?.data;
  if (qData && typeof qData.risk === 'string' && qData.risk.trim()) {
    return qData.risk.trim();
  }
  if (qData && typeof qData.exitCode === 'number' && qData.exitCode !== 0) {
    return zh ? `退出码 ${qData.exitCode}` : `Exit code ${qData.exitCode}`;
  }
  return null;
}

function extractItemRecommended(item: DigestWorkItem, shape: AskQuestionShape | null): string | null {
  if (typeof item.recommended === 'string' && item.recommended.trim()) {
    return item.recommended.trim();
  }
  const qData = item.question?.data;
  if (qData && typeof qData.recommended === 'string' && qData.recommended.trim()) {
    return qData.recommended.trim();
  }
  if (shape) {
    for (const dec of shape.decisions) {
      const rec = dec.replies.find((opt) => opt.recommended);
      if (rec?.label) {
        return rec.label;
      }
    }
  }
  return null;
}

function resolveEvidenceHref(link: WorkItemLink): string | null {
  if (link.url) return link.url;
  if (link.kind === 'url' && link.ref) return link.ref;
  if (link.kind === 'pr' && link.ref) return botItemPrUrl(link.ref);
  return null;
}

export function BotActivityTab({ bot, filterOpen }: BotActivityTabProps) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const selectedItemId = useBotsState((state) => state.rightPanelItemId);
  const liveNeedsYou = useBotsState((state) => state.needsYou[bot.id] ?? bot.needsYouCount ?? 0);

  const [scopeFilter, setScopeFilter] = useState<'all' | 'home' | 'side'>('all');
  const [statusFilter, setStatusFilter] = useState<InboxFilter>('all');
  const [decidingAccess, setDecidingAccess] = useState<string | null>(null);
  const [projects, setProjects] = useState<BotProjectOption[]>([]);
  const [page, setPage] = useState<InboxPage | null>(null);
  const now = Math.max(useNow(60_000), page?.fetchedAt ?? 0);
  const [itemsError, setItemsError] = useState('');
  const [paging, setPaging] = useState(false);
  const [automations, setAutomations] = useState<AutomationRow[]>([]);
  const [accessRequests, setAccessRequests] = useState<AccessRequestRow[]>([]);
  const [accessReady, setAccessReady] = useState(false);
  const [suggestions, setSuggestions] = useState<SuggestionRow[]>([]);
  const [budgetUsage, setBudgetUsage] = useState<BotBudgetUsageSummary | null>(null);
  const [upNextSeenAt, setUpNextSeenAt] = useState<number | null>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({
    done: true,
    canceled: true,
  });
  const [selectedUids, setSelectedUids] = useState<string[]>([]);
  const [snoozeMenu, setSnoozeMenu] = useState<{
    uid: string;
    left: number;
    top: number;
    triggerEl: HTMLElement | null;
  } | null>(null);
  const [customSnoozeVal, setCustomSnoozeVal] = useState('');
  const [customSnoozeErr, setCustomSnoozeErr] = useState('');
  const [bulkStatusMenu, setBulkStatusMenu] = useState<{
    left: number;
    top: number;
    triggerEl: HTMLElement | null;
  } | null>(null);
  const [bulkSnoozeMenu, setBulkSnoozeMenu] = useState<{
    left: number;
    top: number;
    triggerEl: HTMLElement | null;
  } | null>(null);
  const [bulkCustomSnooze, setBulkCustomSnooze] = useState('');
  const [bulkSnoozeErr, setBulkSnoozeErr] = useState('');
  const [confirmCleanStaleOpen, setConfirmCleanStaleOpen] = useState(false);
  const [submittingAskKeys, setSubmittingAskKeys] = useState<Record<string, boolean>>({});
  const [answeredAskKeys, setAnsweredAskKeys] = useState<Record<string, boolean>>({});
  const inFlightAskRef = useRef<Set<string>>(new Set());
  const answeredAskRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    let active = true;
    if (!bot.projectId) {
      setProjects([]);
      return undefined;
    }
    void listBotProjects()
      .then((list) => {
        if (active) setProjects(list);
      })
      .catch(() => {
        if (active) setProjects([]);
      });
    return () => {
      active = false;
    };
  }, [bot.projectId]);

  const boundProjectName = useMemo(() => {
    if (!bot.projectId) return null;
    const matched = projects.find((p) => p.id === bot.projectId);
    if (matched?.title) return matched.title;
    const cleaned = bot.projectId.split(/[\\/]/).filter(Boolean).pop();
    return cleaned || bot.projectId;
  }, [bot.projectId, projects]);

  const homeChatId = bot.chatSessionId ?? bot.homeSessionId;
  const onlyNeedsYou = ['attention', 'needs_you', 'review'].includes(statusFilter);
  const query = useMemo(() => ({
    botId: bot.id, attentionFirst: true, includeClosed: true, onlyNeedsYou, limit: 100,
    ...(statusFilter === 'all' || statusFilter === 'attention' ? {} : { statuses: [statusFilter] }),
    ...(homeChatId && scopeFilter === 'home' ? { chatId: homeChatId } : {}),
    ...(homeChatId && scopeFilter === 'side' ? { excludeChatId: homeChatId } : {}),
  }), [bot.id, homeChatId, onlyNeedsYou, scopeFilter, statusFilter]);
  const listVersion = useRef(0);
  const fetchPage = useCallback(async (cursor?: InboxPage['nextCursor']) => {
    const version = ++listVersion.current;
    setPaging(true);
    try {
      const result = await callBotRpc<InboxPage>(RPC_METHODS.ITEMS_OWNER_LIST, { ...query, cursor });
      if (version !== listVersion.current) return;
      const rows = normalizeWorkItems(result);
      if (!cursor) setSelectedUids(selected => selected.filter(uid => rows.some(row => row.uid === uid && row.status !== 'done' && row.status !== 'canceled')));
      const fetchedAt = Date.now();
      setPage(previous => {
        const items = cursor && previous ? [...new Map([...previous.items, ...rows].map(i => [i.uid, i])).values()] : rows;
        return { ...result, items, fetchedAt };
      });
      setItemsError('');
    } catch (err) {
      if (version === listVersion.current) setItemsError(err instanceof Error ? err.message : String(err));
    } finally {
      if (version === listVersion.current) setPaging(false);
    }
  }, [query]);
  useEffect(() => {
    setPage(null);
    setItemsError('');
    setSelectedUids([]);
    return () => { listVersion.current++; };
  }, [query]);

  const refreshVersion = useRef(0);
  const reloadExtras = useCallback(async () => {
    const version = ++refreshVersion.current;
    const [autoRes, accessRes, upNextRes, budgetRes] = await Promise.allSettled([
      callBotRpc<AutomationRow[] | { automations?: AutomationRow[] }>(RPC_METHODS.AUTOMATIONS_LIST, { botId: bot.id }),
      callBotRpc<AccessRequestRow[] | { requests?: AccessRequestRow[] }>(RPC_METHODS.ACCESS_LIST, {
        botId: bot.id,
        status: 'pending',
      }),
      callBotRpc<
        SuggestionRow[]
        | { openSuggestions?: SuggestionRow[]; suggestions?: SuggestionRow[]; seenAt?: number | null }
      >('bots.upNext.list', { botId: bot.id }),
      getBotBudgetUsage(bot.id),
    ]);

    if (version !== refreshVersion.current) return;
    if (autoRes.status === 'fulfilled') {
      const val = autoRes.value;
      setAutomations(Array.isArray(val) ? val : (val?.automations ?? []));
    }
    setAccessReady(accessRes.status === 'fulfilled');
    if (accessRes.status === 'fulfilled') {
      const val = accessRes.value;
      const list = Array.isArray(val) ? val : (val?.requests ?? []);
      setAccessRequests(list.filter((r) => r.status === 'pending'));
    }
    if (upNextRes.status === 'fulfilled') {
      const val = upNextRes.value;
      const hasSeenAt = !Array.isArray(val) && val !== null && typeof val === 'object' && 'seenAt' in val;
      const seenAt = !Array.isArray(val) && typeof val?.seenAt === 'number'
        ? val.seenAt
        : (hasSeenAt && val.seenAt === null ? 0 : null);
      const rawList = Array.isArray(val)
        ? val
        : Array.isArray(val?.openSuggestions)
          ? val.openSuggestions
          : (val?.suggestions ?? []);
      const openOnly = rawList
        .filter((s) => !s.status || s.status === 'open')
        .map((s) => {
          if (typeof s.unread === 'boolean' || typeof s.seen === 'boolean') {
            return s;
          }
          if (typeof seenAt === 'number' && typeof s.createdAt === 'number') {
            const unread = s.createdAt > seenAt;
            return { ...s, seen: !unread, unread, seenAt };
          }
          return seenAt !== null ? { ...s, seenAt } : s;
        });
      setUpNextSeenAt(seenAt);
      setSuggestions(openOnly);
    }
    setBudgetUsage(budgetRes.status === 'fulfilled' ? budgetRes.value : null);
  }, [bot.id]);

  const reloadAll = useCallback(() => Promise.all([fetchPage(), reloadExtras()]), [fetchPage, reloadExtras]);
  useEffect(() => { void fetchPage(); }, [fetchPage]);
  useEffect(() => { void reloadExtras(); }, [reloadExtras]);
  useEffect(() => botsStore.subscribeChanges(scope => {
    if (scope.botIds?.length && !scope.botIds.includes(bot.id)) return;
    if (!scope.kinds?.length || scope.kinds.includes('items')) void fetchPage();
    if (!scope.kinds?.length || scope.kinds.some(kind => !['items', 'bot'].includes(kind))) void reloadExtras();
  }), [bot.id, fetchPage, reloadExtras]);

  const staleDays = (bot as BotRecord & { itemsStale?: number | 'never' }).itemsStale ?? 5;
  const filteredItems = useMemo(() => page?.items ?? [], [page]);
  const statusCount = (status: WorkItemFull['status']) => page?.counts?.[status]
    ?? filteredItems.filter(item => item.status === status).length;
  const pendingCount = (status: 'needs_you' | 'review') => page?.pending?.[status]
    ?? filteredItems.filter(item => item.status === status && !isBotItemSnoozed(item, now)).length;
  const groupCount = (status: WorkItemFull['status']) => onlyNeedsYou && (status === 'review' || status === 'needs_you')
    ? pendingCount(status) : statusCount(status);
  const inboxTotal = STATUS_GROUPS.reduce((sum, status) => {
    if (statusFilter === 'attention' && !['review', 'needs_you'].includes(status)) return sum;
    if (!['all', 'attention', status].includes(statusFilter)) return sum;
    return sum + groupCount(status);
  }, 0);
  const requestCount = scopeFilter === 'all' ? accessRequests.length : 0;
  const decisions = pendingCount('needs_you') + requestCount;
  const reviews = pendingCount('review');
  const waiting = statusCount('waiting');
  const inProgress = statusCount('working') + statusCount('planned');
  const toggleFilter = (status: InboxFilter) => {
    setStatusFilter(current => current === status ? 'all' : status);
    setCollapsedGroups(current => ({ ...current, [status]: false }));
  };

  const needsYouItems = useMemo(
    () => filteredItems.filter((item) => item.status === 'needs_you' && !isBotItemSnoozed(item, now)),
    [filteredItems, now],
  );
  const reviewItems = useMemo(
    () => filteredItems.filter((item) => item.status === 'review'),
    [filteredItems],
  );
  const parkedItems = useMemo(
    () => filteredItems.filter((item) => item.status === 'parked' || Boolean(item.parkedReason)),
    [filteredItems],
  );
  const staleItems = useMemo(
    () => (staleDays === 'never' ? [] : filteredItems.filter((item) => isBotItemStale(item, staleDays, now))),
    [filteredItems, now, staleDays],
  );
  const orderedUids = useMemo(() => filteredItems.map((i) => i.uid), [filteredItems]);

  const showAllClear = page && accessReady && !itemsError && !bot.paused && scopeFilter === 'all' && statusFilter === 'all'
    && statusCount('needs_you') + statusCount('review') + requestCount + waiting + inProgress === 0
    && parkedItems.length === 0
    && (bot.workers?.working ?? 0) === 0
    && (bot.workers?.permission ?? 0) === 0;

  if (selectedItemId) {
    return (
      <BotItemDetailView
        botId={bot.id}
        itemUid={selectedItemId}
        orderedUids={orderedUids}
        onSelectUid={(uid) => botsStore.setRightPanelItemId(uid)}
        onBack={() => botsStore.setRightPanelItemId(null)}
        onMutated={() => {
          void reloadAll();
          void botsStore.refresh();
        }}
      />
    );
  }

  const batchStatus = async (uids: string[], status: WorkItemFull['status']) => {
    if (uids.length === 0) {
      return;
    }
    setBulkStatusMenu(null);
    try {
      await callBotRpc(RPC_METHODS.ITEMS_OWNER_STATUS, { botId: bot.id, uids, uid: uids[0], status });
      setSelectedUids((prev) => prev.filter((id) => !uids.includes(id)));
      void reloadAll();
      void botsStore.refresh();
    } catch (err) {
      botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    }
  };

  const batchSnooze = async (uids: string[], until: number | null) => {
    if (uids.length === 0) {
      return;
    }
    setSnoozeMenu(null);
    setBulkSnoozeMenu(null);
    try {
      const batchItems = uids.map((uid) => {
        const targetItem = filteredItems.find((entry) => entry.uid === uid) as (WorkItemFull & { othersLastEventId?: number }) | undefined;
        return {
          uid,
          ...(targetItem?.othersLastEventId !== undefined ? { othersLastEventId: targetItem.othersLastEventId } : {}),
        };
      });
      await callBotRpc(RPC_METHODS.ITEMS_OWNER_SNOOZE, {
        botId: bot.id,
        items: batchItems,
        until,
      });
      setSelectedUids((prev) => prev.filter((id) => !uids.includes(id)));
      void reloadAll();
      void botsStore.refresh();
    } catch (err) {
      botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    }
  };

  const submitQuickAsk = async (item: DigestWorkItem, payload: AskSubmitPayload) => {
    const questionEventId = resolveItemQuestionEventId(item);
    const askKey = askLockKey(item.uid, questionEventId);
    if (!payload.text || inFlightAskRef.current.has(askKey) || answeredAskRef.current.has(askKey)) {
      return;
    }
    inFlightAskRef.current.add(askKey);
    setSubmittingAskKeys((prev) => ({ ...prev, [askKey]: true }));
    try {
      await callBotRpc(RPC_METHODS.ITEMS_OWNER_COMMENT, {
        botId: bot.id,
        uid: item.uid,
        text: payload.text,
        ...buildOwnerAnswerPayload(questionEventId, payload.decisions),
        requestId: buildQuickAskRequestId(item.uid, questionEventId, payload.decisions, payload.text),
      });
      answeredAskRef.current.add(askKey);
      setAnsweredAskKeys((prev) => ({ ...prev, [askKey]: true }));
      await Promise.all([reloadAll(), botsStore.refresh()]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/item_changed|question has changed|no longer open/i.test(msg)) {
        answeredAskRef.current.add(askKey);
        setAnsweredAskKeys((prev) => ({ ...prev, [askKey]: true }));
        void reloadAll();
      }
      botsStore.pushToast({ message: msg, tone: 'error' });
    } finally {
      inFlightAskRef.current.delete(askKey);
      setSubmittingAskKeys((prev) => {
        if (!prev[askKey]) return prev;
        const next = { ...prev };
        delete next[askKey];
        return next;
      });
    }
  };

  const handleInlineFillComment = (itemUid: string, text: string) => {
    writeBotItemDraft(bot.id, itemUid, text);
    botsStore.setRightPanelItemId(itemUid);
  };

  const decideAccess = async (id: string, decision: 'granted' | 'declined') => {
    if (decidingAccess !== null) return;
    setDecidingAccess(`${id}:${decision}`);
    try {
      await callBotRpc(RPC_METHODS.ACCESS_DECIDE, { id, decision });
      await Promise.all([reloadAll(), botsStore.refresh()]);
    } catch (err) {
      botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setDecidingAccess(null);
    }
  };

  const snoozePresets = botItemSnoozePickerPresets(now);
  const needsYouTotal = ['all', 'attention', 'needs_you'].includes(statusFilter) ? decisions : 0;
  const cacheHitPct = cachePercent(budgetUsage);

  return (
    <div className="dsh-bots-panel-scroll dsh-bots-activity-scroll">
      {boundProjectName && (
        <div className="dsh-bots-project-chip-row">
          <button
            type="button"
            className="dsh-bots-project-chip"
            title={bot.projectId ?? boundProjectName}
            onClick={() => botsStore.openBotSettings(bot.id, { host: 'panel', page: null })}
          >
            <IconFolder size={11} />
            <span>{tr('bots.activity.projectChip', `Project: ${boundProjectName}`, { name: boundProjectName })}</span>
          </button>
        </div>
      )}

      {bot.projectId && projects.some(p => p.id === bot.projectId && (p.kind === 'project' || p.hasLegacy)) && (
        <LegacyProjectHistory key={bot.projectId} botId={bot.id} projectId={bot.projectId} />
      )}
      {filterOpen && (
        <div className="dsh-bots-filter-bar">
          {([['all', zh ? '全部' : 'All'], ['home', zh ? '主对话' : 'Home Chat'], ['side', zh ? '支线' : 'Side']] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className="dsh-bots-chip"
              data-active={scopeFilter === key ? 'true' : 'false'}
              onClick={() => setScopeFilter(key)}
            >
              {label}
            </button>
          ))}
          <button
            type="button"
            className="dsh-bots-chip"
            data-active={statusFilter === 'attention' ? 'true' : 'false'}
            onClick={() => toggleFilter('attention')}
          >
            {zh ? '仅看待处理' : 'Needs you'}
          </button>
          <button
            type="button"
            className="dsh-bots-chip"
            data-active={statusFilter === 'waiting' ? 'true' : 'false'}
            onClick={() => toggleFilter('waiting')}
          >
            <span className="dsh-bots-waiting-ring" aria-hidden="true" />
            <span>{tr('bots.items.status.waiting', 'Waiting')}</span>
          </button>
        </div>
      )}

      {showAllClear && (
        <div className="dsh-bots-all-clear" role="status">
          <BotAvatar
            botId={bot.id}
            avatar={bot.avatar}
            avatarColor={bot.avatarColor}
            name={bot.name}
            size={32}
            radius={9}
            status={resolveBotAvatarDotState(bot, liveNeedsYou)}
          />
          <div className="dsh-bots-all-clear-body">
            <div className="dsh-bots-all-clear-title">
              {zh ? '当前一切顺利' : 'All clear'}
            </div>
            <div className="dsh-bots-muted">
              {zh
                ? `${bot.name} 暂无待你处理或正在运行的工作项`
                : `No pending questions or active runs for ${bot.name}.`}
            </div>
          </div>
        </div>
      )}

      {itemsError && <div role="alert" className="dsh-bots-error-box">
        <span>{itemsError}</span>
        <button className="dsh-bots-pbtn" type="button" onClick={() => void fetchPage()}>{zh ? '重试' : 'Retry'}</button>
      </div>}
      <div className="dsh-bots-digest" data-dsh-bots-digest="ketchup" aria-busy={paging}>
        <BotItemStats zh={zh} filter={statusFilter} onSelect={toggleFilter}
          counts={page && !itemsError ? { needs_you: decisions, review: reviews, waiting, done: statusCount('done') } : null} />

        {needsYouTotal > 0 && (
          <div className="dsh-bots-psection" data-digest-section="needs-you">
            <div className="dsh-bots-section-head">
              <span className="dsh-bots-section-title">
                <IconSparkles size={12} />
                <span>{zh ? '待确认' : 'Decisions'}</span>
                <span className="dsh-bots-badge dsh-bots-badge-warn">{needsYouTotal}</span>
              </span>
            </div>

            {requestCount > 0 && accessRequests.map((req) => (
              <div key={req.id} className="dsh-bots-pcard dsh-bots-pcard-warn">
                <div className="dsh-bots-row">
                  <span className="dsh-bots-row-left" style={{ fontWeight: 600 }}>
                    <IconShield size={13} />
                    <span>{req.requesterName || req.requesterId}</span>
                  </span>
                  {req.source && <span className="dsh-bots-badge">{req.source}</span>}
                </div>
                <div className="dsh-bots-muted">
                  {req.message || (zh ? '请求向此队友提问的权限' : 'Requested permission to ask this teammate.')}
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    disabled={decidingAccess !== null}
                    loading={decidingAccess === `${req.id}:granted`}
                    feedback={decidingAccess === `${req.id}:granted` ? (zh ? '处理中…' : 'Working…') : undefined}
                    onClick={() => void decideAccess(req.id, 'granted')}
                  >
                    {zh ? '批准' : 'Approve'}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={decidingAccess !== null}
                    loading={decidingAccess === `${req.id}:declined`}
                    feedback={decidingAccess === `${req.id}:declined` ? (zh ? '处理中…' : 'Working…') : undefined}
                    onClick={() => void decideAccess(req.id, 'declined')}
                  >
                    {zh ? '拒绝' : 'Decline'}
                  </Button>
                </div>
              </div>
            ))}

            {needsYouItems.map((item) => {
              const askData = item.question?.data ?? (item.question?.ask ? { ask: item.question.ask } : null);
              const shape = askData ? (botItemQuestionShape(askData) as AskQuestionShape) : null;
              const riskText = extractItemRisk(item, zh);
              const recText = extractItemRecommended(item, shape);
              const evidenceLinks = [...(item.links ?? []), ...(item.evidenceLinks ?? [])];
              return (
                <div key={`ny-${item.uid}`} className="dsh-bots-pcard dsh-bots-pcard-warn" data-dsh-bots-decision-card={item.uid}>
                  <div className="dsh-bots-row">
                    <button
                      type="button"
                      className="dsh-bots-card-title-btn"
                      onClick={() => botsStore.setRightPanelItemId(item.uid)}
                    >
                      {item.title}
                    </button>
                    <div className="dsh-bots-decision-actions">
                      <button
                        type="button"
                        className="dsh-bots-pbtn dsh-bots-pbtn-xs"
                        onClick={() => botsStore.setRightPanelItemId(item.uid)}
                      >
                        {zh ? '详情' : 'Open'}
                      </button>
                      <button
                        type="button"
                        className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-ghost"
                        data-dsh-bots-decision-dismiss={item.uid}
                        title={zh ? '忽略并取消此工作项' : 'Dismiss and cancel this item'}
                        aria-label={zh ? '忽略' : 'Dismiss'}
                        onClick={() => void batchStatus([item.uid], 'canceled')}
                      >
                        {zh ? '忽略' : 'Dismiss'}
                      </button>
                    </div>
                  </div>

                  {(recText || riskText) && (
                    <div className="dsh-bots-decision-meta">
                      {recText && (
                        <span className="dsh-bots-badge dsh-bots-badge-accent">
                          {zh ? `推荐：${recText}` : `Recommended: ${recText}`}
                        </span>
                      )}
                      {riskText && (
                        <span className="dsh-bots-badge dsh-bots-badge-danger">
                          <IconAlertTriangle size={10} />
                          <span>{zh ? `风险：${riskText}` : `Risk: ${riskText}`}</span>
                        </span>
                      )}
                    </div>
                  )}

                  {evidenceLinks.length > 0 && (
                    <div className="dsh-bots-evidence-links">
                      {evidenceLinks.slice(0, 3).map((link, idx) => {
                        const href = resolveEvidenceHref(link);
                        const label = link.label || link.ref || link.url || (zh ? '证据链接' : 'Evidence');
                        return href ? (
                          <a
                            key={`ev-${idx}`}
                            href={href}
                            target="_blank"
                            rel="noreferrer"
                            className="dsh-bots-evidence-link"
                          >
                            <IconLink size={11} />
                            <span className="dsh-bots-ellipsis">{label}</span>
                            <IconExternalLink size={10} />
                          </a>
                        ) : (
                          <button
                            key={`ev-${idx}`}
                            type="button"
                            className="dsh-bots-evidence-link"
                            onClick={() => botsStore.setRightPanelItemId(item.uid)}
                          >
                            <IconLink size={11} />
                            <span className="dsh-bots-ellipsis">{label}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {shape && shape.decisions.length > 0 ? (() => {
                    const qEventId = resolveItemQuestionEventId(item);
                    const askKey = askLockKey(item.uid, qEventId);
                    return (
                      <BotItemQuestionStep
                        questionKey={`inline:${item.uid}:${qEventId ?? '0'}`}
                        shape={shape}
                        compact
                        submitting={Boolean(submittingAskKeys[askKey])}
                        submitted={Boolean(answeredAskKeys[askKey])}
                        onSubmit={(payload) => void submitQuickAsk(item, payload)}
                        onFillComment={(text) => handleInlineFillComment(item.uid, text)}
                      />
                    );
                  })() : (
                    <div className="dsh-bots-muted">
                      {String(item.question?.data?.text || item.question?.text || item.summary || (zh ? '等待你的确认或回复' : 'Waiting for your input'))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="dsh-bots-psection">
        <div className="dsh-bots-section-head">
          <span className="dsh-bots-section-title">
            <span>{zh ? '工作项' : 'Items'}</span>
            <span className="dsh-bots-badge">{page ? inboxTotal : '—'}</span>
            {statusFilter === 'all' && inProgress > 0 && <span className="dsh-bots-muted">{zh ? '推进中' : 'In progress'} {inProgress}</span>}
            {statusFilter !== 'all' && <button type="button" className="dsh-bots-pbtn dsh-bots-pbtn-xs" onClick={() => setStatusFilter('all')}>
              {zh ? '显示全部' : 'Show all'}
            </button>}
          </span>
          {staleItems.length > 0 && (
            <button
              type="button"
              className="dsh-bots-pbtn dsh-bots-pbtn-xs"
              onClick={() => setConfirmCleanStaleOpen(true)}
            >
              {zh ? `清理陈旧项（${staleItems.length}）` : `Clean stale (${staleItems.length})`}
            </button>
          )}
        </div>

        {!page ? null : filteredItems.length === 0 ? (
          <div className="dsh-bots-empty">{tr('bots.items.empty', 'No items yet.')}</div>
        ) : (
          STATUS_GROUPS.map((status) => {
            const rows = filteredItems.filter((item) => item.status === status);
            if (rows.length === 0) {
              return null;
            }
            const open = !collapsedGroups[status];
            return (
              <div key={status} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <button
                  type="button"
                  className="dsh-bots-item-group-btn"
                  onClick={() => setCollapsedGroups((prev) => ({ ...prev, [status]: !prev[status] }))}
                >
                  <BotChevron open={open} size={12} />
                  <span>{tr(`bots.items.status.${status}`, status)}</span>
                  <span className="dsh-bots-badge">{groupCount(status)}</span>
                </button>

                <BotDisclosure open={open}>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    {rows.map((item) => {
                      const checked = selectedUids.includes(item.uid);
                      const stale = staleDays !== 'never' && isBotItemStale(item, staleDays, now);
                      const snoozed = isBotItemSnoozed(item, now);
                      return (
                        <div key={item.uid} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <SplitRow
                          className="dsh-bots-item-row"
                          data-selected={checked ? 'true' : 'false'}
                          onPrimaryClick={() => botsStore.setRightPanelItemId(item.uid)}
                          leading={status !== 'done' && status !== 'canceled' && (
                            <input
                              type="checkbox"
                              checked={checked}
                              aria-label={item.title}
                              onClick={(e) => e.stopPropagation()}
                              onChange={() => setSelectedUids((prev) => (
                                prev.includes(item.uid) ? prev.filter((id) => id !== item.uid) : [...prev, item.uid]
                              ))}
                            />
                          )}
                          trailing={status !== 'done' && status !== 'canceled' && (
                            <div className="dsh-bots-item-row-actions" onClick={(e) => e.stopPropagation()}>
                              {(item.status !== 'review' || !pickActiveReview(item)?.reviewUid) && (
                                <button
                                  type="button"
                                  className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-icon"
                                  title={tr('bots.items.status.done', 'Done')}
                                  aria-label={tr('bots.items.status.done', 'Done')}
                                  onClick={() => void batchStatus([item.uid], 'done')}
                                >
                                  <IconCheck size={12} />
                                </button>
                              )}
                              <div className="dsh-bots-pmenu-wrap">
                                <button
                                  type="button"
                                  className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-icon"
                                  title={zh ? '延后提醒' : 'Snooze'}
                                  aria-label={zh ? '延后提醒' : 'Snooze'}
                                  aria-haspopup="menu"
                                  aria-expanded={snoozeMenu?.uid === item.uid}
                                  onClick={(e) => {
                                    if (snoozeMenu?.uid === item.uid) {
                                      setSnoozeMenu(null);
                                      return;
                                    }
                                    const rect = e.currentTarget.getBoundingClientRect();
                                    setCustomSnoozeErr('');
                                    setSnoozeMenu({
                                      uid: item.uid,
                                      left: Math.max(8, rect.right - 208),
                                      top: rect.bottom + 4,
                                      triggerEl: e.currentTarget,
                                    });
                                  }}
                                >
                                  <IconClock size={12} />
                                </button>
                              </div>
                              <button
                                type="button"
                                className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-icon"
                                title={tr('bots.items.status.canceled', 'Canceled')}
                                aria-label={tr('bots.items.status.canceled', 'Canceled')}
                                onClick={() => void batchStatus([item.uid], 'canceled')}
                              >
                                <IconX size={12} />
                              </button>
                            </div>
                          )}
                        >
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div className="dsh-bots-row">
                              <span className="dsh-bots-ellipsis" style={{ fontWeight: 500 }}>
                                {item.number !== undefined ? `${formatBotItemNumber(item.number)} ` : ''}
                                {item.title}
                              </span>
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 5, marginTop: 1, flexWrap: 'wrap' }}>
                              {item.status === 'waiting' && (
                                <span className="dsh-bots-badge dsh-bots-badge-waiting">
                                  <span className="dsh-bots-waiting-ring" aria-hidden="true" />
                                  <span>{tr('bots.items.status.waiting', 'Waiting')}</span>
                                </span>
                              )}
                              {(item.status === 'parked' || Boolean(item.parkedReason)) && (
                                <BotParkedBadge reason={item.parkedReason} deadline={item.parkedDeadline} />
                              )}
                              {stale && <span className="dsh-bots-badge dsh-bots-badge-warn">{tr('bots.items.stale', 'Stale')}</span>}
                              {snoozed && <span className="dsh-bots-badge dsh-bots-badge-accent">{tr('bots.items.snoozed', 'Snoozed')}</span>}
                              <BotItemWait item={item} locale={locale} />
                              <span className="dsh-bots-muted">
                                {formatBotRelativeTime(item.lastActivityAt ?? item.updatedAt, now, locale)}
                              </span>
                            </div>
                          </div>
                        </SplitRow>
                        {item.status === 'review' && (
                          <BotWorkReviewPanel
                            botId={bot.id}
                            item={item}
                            compact
                            onMutated={() => {
                              void reloadAll();
                              void botsStore.refresh();
                            }}
                          />
                        )}
                        </div>
                      );
                    })}
                  </div>
                </BotDisclosure>
              </div>
            );
          })
        )}
      </div>

      {page?.nextCursor && <button type="button" className="dsh-bots-pbtn" disabled={paging}
        onClick={() => void fetchPage(page.nextCursor)}>{zh ? '加载更多' : 'Load more'}</button>}
      <BotActivityUpcoming
        bot={bot}
        now={now}
        automations={automations}
        suggestions={suggestions}
        upNextSeenAt={upNextSeenAt}
        onReload={() => void reloadAll()}
      />

      {/* Lightweight today's cost & peak/off-peak summary strip */}
      <button
        type="button"
        className="dsh-bots-budget-strip"
        data-dsh-bots-budget-strip={bot.id}
        onClick={() => botsStore.openBotSettings(bot.id, { host: 'panel', page: 'budget' })}
      >
        <div className="dsh-bots-row-left" style={{ gap: 6 }}>
          <span className="dsh-bots-muted">{zh ? '今日费用（UTC）' : 'Today (UTC)'}</span>
          <strong className="dsh-bots-num">{budgetCost(budgetUsage, zh)}</strong>
          {budgetUsage?.isOffPeak !== undefined && (
            <span className={`dsh-bots-badge ${budgetUsage.isOffPeak ? 'dsh-bots-badge-success' : 'dsh-bots-badge-warn'}`}>
              {budgetUsage.isOffPeak ? (zh ? '谷段' : 'Off-peak') : (zh ? '峰段' : 'Peak')}
            </span>
          )}
          {cacheHitPct !== null && (
            <span className="dsh-bots-muted">{zh ? `缓存 ${cacheHitPct}%` : `Cache ${cacheHitPct}%`}</span>
          )}
        </div>
        <span className="dsh-bots-muted">
          {budgetUsage?.exceeded ? (zh ? '已超额' : 'Exceeded') : (zh ? '预算 ›' : 'Budget ›')}
        </span>
      </button>

      {selectedUids.length > 0 && (
        <div className="dsh-bots-bulk-pill" role="toolbar" aria-label={zh ? '批量操作' : 'Bulk actions'}>
          <span className="dsh-bots-bulk-pill-count">
            {zh ? `已选 ${selectedUids.length} 项` : `${selectedUids.length} selected`}
          </span>

          <div className="dsh-bots-bulk-pill-actions">
            <div className="dsh-bots-pmenu-wrap">
              <button
                type="button"
                className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-primary"
                aria-haspopup="menu"
                aria-expanded={Boolean(bulkStatusMenu)}
                onClick={(e) => {
                  setBulkSnoozeMenu(null);
                  if (bulkStatusMenu) {
                    setBulkStatusMenu(null);
                    return;
                  }
                  const rect = e.currentTarget.getBoundingClientRect();
                  setBulkStatusMenu({ left: rect.left, top: rect.top - 8, triggerEl: e.currentTarget });
                }}
              >
                <span>{zh ? '移至状态' : 'Move to'}</span>
                <IconChevronDown size={11} />
              </button>
            </div>

            <div className="dsh-bots-pmenu-wrap">
              <button
                type="button"
                className="dsh-bots-pbtn dsh-bots-pbtn-xs"
                aria-haspopup="menu"
                aria-expanded={Boolean(bulkSnoozeMenu)}
                onClick={(e) => {
                  setBulkStatusMenu(null);
                  if (bulkSnoozeMenu) {
                    setBulkSnoozeMenu(null);
                    return;
                  }
                  const rect = e.currentTarget.getBoundingClientRect();
                  setBulkSnoozeErr('');
                  setBulkSnoozeMenu({ left: Math.max(8, rect.right - 210), top: rect.top - 8, triggerEl: e.currentTarget });
                }}
              >
                <IconClock size={11} />
                <span>{zh ? '延后' : 'Snooze'}</span>
              </button>
            </div>

            <button
              type="button"
              className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-icon dsh-bots-pbtn-ghost"
              aria-label={zh ? '清空选择' : 'Clear selection'}
              onClick={() => {
                setBulkStatusMenu(null);
                setBulkSnoozeMenu(null);
                setSelectedUids([]);
              }}
            >
              <IconX size={12} />
            </button>
          </div>
        </div>
      )}

      {snoozeMenu && (
        <AccessibleMenu
          open
          onClose={() => setSnoozeMenu(null)}
          ariaLabel={zh ? '延后提醒' : 'Snooze'}
          triggerEl={snoozeMenu.triggerEl}
          closeOnScroll
          className="dsh-bots-pmenu"
          data-dsh-bots-popover="item-snooze"
          style={{ position: 'fixed', left: snoozeMenu.left, top: snoozeMenu.top, width: 212 }}
          onClick={(e) => e.stopPropagation()}
        >
          {snoozePresets.map((preset) => (
            <button
              key={preset.id}
              type="button"
              role="menuitem"
              className="dsh-bots-pmenu-item"
              onClick={() => {
                const targetUid = snoozeMenu.uid;
                setSnoozeMenu(null);
                void batchSnooze([targetUid], preset.at);
              }}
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
                const targetUid = snoozeMenu.uid;
                setSnoozeMenu(null);
                void batchSnooze([targetUid], ts);
              }}
            >
              {zh ? '确认时间' : 'Apply'}
            </button>
          </div>
        </AccessibleMenu>
      )}

      {bulkStatusMenu && (
        <AccessibleMenu
          open
          onClose={() => setBulkStatusMenu(null)}
          ariaLabel={zh ? '批量移至状态' : 'Bulk move to status'}
          triggerEl={bulkStatusMenu.triggerEl}
          className="dsh-bots-pmenu"
          data-dsh-bots-popover="bulk-status"
          style={{ position: 'fixed', left: bulkStatusMenu.left, top: Math.max(8, bulkStatusMenu.top - 220), minWidth: 160 }}
        >
          {BOT_ITEM_STATUSES.filter(st => st !== 'done' || !reviewItems.some(row => selectedUids.includes(row.uid))).map((st) => (
            <button
              key={st}
              type="button"
              className="dsh-bots-pmenu-item"
              role="menuitem"
              onClick={() => {
                setBulkStatusMenu(null);
                void batchStatus(selectedUids, st as WorkItemFull['status']);
              }}
            >
              {tr(`bots.items.status.${st}`, st)}
            </button>
          ))}
        </AccessibleMenu>
      )}

      {bulkSnoozeMenu && (
        <AccessibleMenu
          open
          onClose={() => setBulkSnoozeMenu(null)}
          ariaLabel={zh ? '批量延后提醒' : 'Bulk snooze'}
          triggerEl={bulkSnoozeMenu.triggerEl}
          className="dsh-bots-pmenu"
          data-dsh-bots-popover="bulk-snooze"
          style={{ position: 'fixed', left: bulkSnoozeMenu.left, top: Math.max(8, bulkSnoozeMenu.top - 280), width: 216 }}
        >
          {snoozePresets.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className="dsh-bots-pmenu-item"
              role="menuitem"
              onClick={() => {
                setBulkSnoozeMenu(null);
                void batchSnooze(selectedUids, preset.at);
              }}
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
              value={bulkCustomSnooze}
              onChange={(e) => {
                setBulkCustomSnooze(e.target.value);
                setBulkSnoozeErr('');
              }}
            />
            {bulkSnoozeErr && (
              <div className="dsh-bots-error-text" role="alert" style={{ fontSize: 11 }}>
                {bulkSnoozeErr}
              </div>
            )}
            <button
              type="button"
              className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-primary"
              disabled={!bulkCustomSnooze}
              onClick={() => {
                const ts = Date.parse(bulkCustomSnooze);
                if (!Number.isFinite(ts) || ts <= Date.now()) {
                  setBulkSnoozeErr(zh ? '请选择未来的时间' : 'Choose a future time');
                  return;
                }
                setBulkSnoozeMenu(null);
                void batchSnooze(selectedUids, ts);
              }}
            >
              {zh ? '应用自定义时间' : 'Apply custom time'}
            </button>
          </div>
          <div className="dsh-bots-pmenu-sep" role="separator" />
          <button
            type="button"
            className="dsh-bots-pmenu-item"
            role="menuitem"
            onClick={() => {
              setBulkSnoozeMenu(null);
              void batchSnooze(selectedUids, null);
            }}
          >
            {zh ? '取消延后' : 'Clear snooze'}
          </button>
        </AccessibleMenu>
      )}

      <ConfirmDialogShell
        open={confirmCleanStaleOpen}
        danger
        title={zh ? `清理 ${staleItems.length} 条陈旧工作项？` : `Cancel ${staleItems.length} stale items?`}
        description={zh
          ? '这些长期未活跃的工作项将统一标记为「已取消」。'
          : 'All listed stale items will be moved to Canceled status.'}
        confirmLabel={zh ? '确认清理' : 'Clean stale'}
        onCancel={() => setConfirmCleanStaleOpen(false)}
        onConfirm={() => {
          setConfirmCleanStaleOpen(false);
          void batchStatus(staleItems.map((i) => i.uid), 'canceled');
        }}
      />
    </div>
  );
}
