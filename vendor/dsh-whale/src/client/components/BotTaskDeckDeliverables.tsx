// Task Deck Deliverables view: cleanly separates final deliverables
// (code worktree changes + reviewed/completed work items with deliverableChecks)
// from process evidence (read-only scans, intermediate subagent runs).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RPC_METHODS, callBotRpc } from '../store/rpc';
import { useBotsLocale } from '../store/bots-store';
import type { RecentTaskCard, RunningTaskCard } from '../hooks/useBotTaskDeck';
import { IconCheck, IconFileText, IconRefresh, IconWrench } from './Icons';

export interface DeliverableWorkItemLike {
  readonly uid: string;
  readonly number?: number;
  readonly title?: string;
  readonly status: string;
  readonly doneMeans?: string | null;
  readonly closeNote?: string | null;
  readonly updatedAt?: number | null;
  readonly activeReview?: {
    readonly reviewUid?: string;
    readonly kind?: string;
    readonly summary?: string | null;
    readonly candidateOid?: string | null;
    readonly branchName?: string | null;
    readonly verification?: {
      readonly status?: string;
      readonly exitCode?: number;
    } | null;
  } | null;
}

export interface ClassifiedDeliverables {
  readonly finalCodeTasks: readonly RunningTaskCard[];
  readonly finalItems: readonly DeliverableWorkItemLike[];
  readonly processTasks: readonly RunningTaskCard[];
}

export function classifyTaskDeliverables(
  running: readonly RunningTaskCard[],
  recent: readonly RecentTaskCard[],
  items: readonly DeliverableWorkItemLike[],
): ClassifiedDeliverables {
  const seenTaskIds = new Set<string>();
  const finalCodeTasks: RunningTaskCard[] = [];
  const processTasks: RunningTaskCard[] = [];
  for (const task of [...running, ...recent]) {
    if (!task?.id || seenTaskIds.has(task.id)) continue;
    seenTaskIds.add(task.id);
    if (task.reviewReady || task.hasChanges) {
      finalCodeTasks.push(task);
    } else {
      processTasks.push(task);
    }
  }
  const finalItems = (Array.isArray(items) ? items : []).filter((item) => (
    item && (item.status === 'review' || item.status === 'done')
  ));
  return { finalCodeTasks, finalItems, processTasks };
}

export interface BotTaskDeckDeliverablesProps {
  readonly botId: string;
  readonly running: readonly RunningTaskCard[];
  readonly recent: readonly RecentTaskCard[];
  readonly onOpenTaskDetail: (task: RunningTaskCard) => void;
}

export function BotTaskDeckDeliverables({
  botId,
  running,
  recent,
  onOpenTaskDetail,
}: BotTaskDeckDeliverablesProps) {
  const { locale } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const [items, setItems] = useState<DeliverableWorkItemLike[]>([]);
  const [loading, setLoading] = useState(false);
  const loadSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
    };
  }, []);

  const loadItems = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    if (!botId) {
      setItems([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const res = await callBotRpc<{ items?: DeliverableWorkItemLike[] }>(RPC_METHODS.ITEMS_LIST, {
        botId,
        statuses: ['review', 'done'],
        limit: 40,
      });
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setItems(Array.isArray(res?.items) ? res.items : []);
    } catch {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setItems([]);
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [botId]);

  useEffect(() => {
    void loadItems();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [loadItems]);

  const classified = useMemo(
    () => classifyTaskDeliverables(running, recent, items),
    [running, recent, items],
  );
  const finalCount = classified.finalCodeTasks.length + classified.finalItems.length;
  const hasAny = finalCount > 0 || classified.processTasks.length > 0;

  return (
    <div className="dsh-td-deck-sections" data-task-deck-view="deliverables">
      <section className="dsh-td-section" data-task-deck-deliverables="final">
        <div className="dsh-td-section-head">
          <span className="dsh-td-section-label">
            <IconCheck size={12} />
            <span>{zh ? '最终交付' : 'Final deliverables'}</span>
            {finalCount > 0 && <span className="dsh-td-section-count">{finalCount}</span>}
          </span>
          <button
            type="button"
            className="dsh-td-link-btn"
            disabled={loading}
            onClick={() => void loadItems()}
          >
            <IconRefresh size={11} />
            <span>{zh ? '刷新' : 'Refresh'}</span>
          </button>
        </div>

        {finalCount === 0 ? (
          <div className="dsh-td-deliverable-group-hint">
            {loading
              ? (zh ? '正在加载交付清单…' : 'Loading deliverables…')
              : (zh ? '暂无待验收或已完成的最终交付产物。' : 'No final deliverables ready yet.')}
          </div>
        ) : (
          <div className="dsh-td-deliverable-list">
            {classified.finalCodeTasks.map((task) => (
              <div
                key={`code-${task.id}`}
                className="dsh-td-deliverable-card"
                data-deliverable-kind="code"
              >
                <div className="dsh-td-deliverable-head">
                  <span className="dsh-td-deliverable-title">
                    <IconWrench size={12} />
                    <span className="dsh-td-ellipsis">{task.title}</span>
                  </span>
                  <span className="dsh-td-status-pill dsh-td-status-accent">
                    {task.reviewReady ? (zh ? '待验收' : 'Ready') : (zh ? '有改动' : 'Changed')}
                  </span>
                </div>
                <div className="dsh-td-deliverable-meta">
                  {[task.branch, task.workspaceLabel].filter(Boolean).join(' · ') || (zh ? '代码工作区改动' : 'Code worktree changes')}
                </div>
                <div className="dsh-td-deliverable-actions">
                  <button
                    type="button"
                    className="dsh-td-link-btn"
                    onClick={() => onOpenTaskDetail(task)}
                  >
                    {zh ? '查看改动 / 验收' : 'Review changes'}
                  </button>
                </div>
              </div>
            ))}

            {classified.finalItems.map((item) => {
              const verifyStatus = item.activeReview?.verification?.status;
              return (
                <div
                  key={`item-${item.uid}`}
                  className="dsh-td-deliverable-card"
                  data-deliverable-kind="item"
                >
                  <div className="dsh-td-deliverable-head">
                    <span className="dsh-td-deliverable-title">
                      <IconFileText size={12} />
                      <span className="dsh-td-ellipsis">{item.title || item.uid}</span>
                    </span>
                    <span
                      className={`dsh-td-status-pill ${item.status === 'review' ? 'dsh-td-status-warn' : 'dsh-td-status-success'}`}
                    >
                      {item.status === 'review' ? (zh ? '待验收' : 'Review') : (zh ? '已完成' : 'Done')}
                    </span>
                  </div>
                  {(item.activeReview?.summary || item.doneMeans || item.closeNote) && (
                    <div className="dsh-td-deliverable-meta">
                      {item.activeReview?.summary || item.closeNote || item.doneMeans}
                    </div>
                  )}
                  {verifyStatus && (
                    <div className="dsh-td-deliverable-actions">
                      <span className={`dsh-td-status-pill ${verifyStatus === 'passed' ? 'dsh-td-status-success' : 'dsh-td-status-muted'}`}>
                        {verifyStatus === 'passed' ? (zh ? '校验通过' : 'Verified') : verifyStatus}
                      </span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {hasAny && classified.processTasks.length > 0 && (
        <section className="dsh-td-section" data-task-deck-deliverables="evidence">
          <div className="dsh-td-section-head">
            <span className="dsh-td-section-label">
              <span>{zh ? '过程证据' : 'Process evidence'}</span>
              <span className="dsh-td-section-count">{classified.processTasks.length}</span>
            </span>
          </div>
          <div className="dsh-td-deliverable-list">
            {classified.processTasks.map((task) => (
              <div
                key={`ev-${task.id}`}
                className="dsh-td-deliverable-card dsh-td-deliverable-evidence"
                data-deliverable-kind="evidence"
              >
                <div className="dsh-td-deliverable-head">
                  <span className="dsh-td-deliverable-title">
                    <span className="dsh-td-ellipsis">{task.title}</span>
                  </span>
                  <span className="dsh-td-status-pill dsh-td-status-muted">
                    {task.status === 'running' ? (zh ? '执行中' : 'Running') : (zh ? '记录' : 'Log')}
                  </span>
                </div>
                {task.stepSummary && (
                  <div className="dsh-td-deliverable-meta dsh-td-ellipsis">{task.stepSummary}</div>
                )}
                <div className="dsh-td-deliverable-actions">
                  <button
                    type="button"
                    className="dsh-td-link-btn"
                    onClick={() => onOpenTaskDetail(task)}
                  >
                    {zh ? '查看过程' : 'Inspect'}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
