// Unified Task Detail Modal (Harness native `<Modal headless>` + `ConfirmDialogShell`):
// - Variant A (Running / Recent Task): status, workspace/branch, isolated ElapsedTimer,
//   tokens, attention strip, collapsible goal, todos with 2px progress hairline,
//   nested subagents with wrapped non-truncated transcript logs + per-subagent stop,
//   changed files + trusted inline BotWorktreeReviewCard, compact tool activity.
// - Variant B (Standing Task): kind glyph, run-now, Switch, cadence/next-run,
//   collapsible prompt, unattended safety policy, live execution banner, clickable
//   recent run history (`查看结果 →` closes modal + deck & jumps to chat), delete confirm,
//   adjust-in-chat prefill.

import { useCallback, useEffect, useState, type ComponentType, type ReactNode } from 'react';
import * as UiPrimitives from '@deepseek-ai/dsh-client-ui-primitives';
import {
  formatLocalizedSafetyPolicy,
  formatLocalizedStandingCadence,
  formatLocalizedStandingPrompt,
  formatLocalizedStandingTitle,
} from '../../shared/standing-labels.js';
import { botsStore, formatRelativeTime, useBotsLocale, useNow } from '../store/bots-store';
import type {
  BotTaskDeckActions,
  StandingCardKind,
  StandingDetailData,
  StandingHistoryEntry,
  StandingTaskCard,
  TaskCardStatus,
  TaskDetailData,
  TaskDetailSubagent,
  TaskDetailTarget,
} from '../hooks/useBotTaskDeck';
import { ConfirmDialogShell } from './BotConfirmDialogs';
import { BotWorktreeReviewCard } from './BotInlineTaskCards';
import { ElapsedTimer, formatCompactTokens } from './BotTaskDeckCards';
import {
  IconAlertTriangle,
  IconArrowRight,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconClock,
  IconEye,
  IconFolder,
  IconMessageSquare,
  IconPlay,
  IconRefresh,
  IconShield,
  IconSpinner,
  IconStopSquare,
  IconTrash,
  IconWrench,
  IconX,
  IconZap,
} from './Icons';
import { InfoTip, ModalDialog, Switch } from './Primitives';

interface NativeModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  headless: true;
  className?: string;
  children?: ReactNode;
}

function resolveNativeModal(): ComponentType<NativeModalProps> | null {
  const candidate = (UiPrimitives as Record<string, unknown>).Modal;
  if (typeof candidate === 'function') return candidate as ComponentType<NativeModalProps>;
  if (typeof candidate === 'object' && candidate !== null && ('render' in candidate || '$$typeof' in candidate)) {
    return candidate as ComponentType<NativeModalProps>;
  }
  return null;
}

export interface BotTaskDetailModalProps {
  readonly target: TaskDetailTarget | null;
  readonly actions: BotTaskDeckActions;
  readonly onClose: () => void;
  readonly onCloseDeck?: () => void;
  readonly onOpenTarget?: (next: TaskDetailTarget) => void;
}

function renderStatusBadge(status: TaskCardStatus, zh: boolean): ReactNode {
  switch (status) {
    case 'waiting_approval':
      return (
        <span className="dsh-td-status-pill dsh-td-status-warn">
          <span className="dsh-td-dot dsh-td-dot-warn" aria-hidden="true" />
          <span>{zh ? '等待审批' : 'Needs approval'}</span>
        </span>
      );
    case 'review_ready':
      return (
        <span className="dsh-td-status-pill dsh-td-status-accent">
          <span className="dsh-td-dot dsh-td-dot-accent" aria-hidden="true" />
          <span>{zh ? '待审阅' : 'Ready to review'}</span>
        </span>
      );
    case 'running':
      return (
        <span className="dsh-td-status-pill dsh-td-status-running">
          <span className="dsh-td-dot dsh-td-dot-running" aria-hidden="true" />
          <span>{zh ? '运行中' : 'Running'}</span>
        </span>
      );
    case 'failed':
      return (
        <span className="dsh-td-status-pill dsh-td-status-danger">
          <span aria-hidden="true">✕</span>
          <span>{zh ? '失败' : 'Failed'}</span>
        </span>
      );
    case 'stopped':
      return (
        <span className="dsh-td-status-pill dsh-td-status-muted">
          <span aria-hidden="true">⊘</span>
          <span>{zh ? '已停止' : 'Stopped'}</span>
        </span>
      );
    case 'completed':
      return (
        <span className="dsh-td-status-pill dsh-td-status-success">
          <IconCheck size={11} />
          <span>{zh ? '已完成' : 'Completed'}</span>
        </span>
      );
  }
}

function renderKindIcon(kind: StandingCardKind): ReactNode {
  switch (kind) {
    case 'look-around':
      return <IconEye size={16} />;
    case 'webhook':
      return <IconZap size={16} />;
    case 'folder-watch':
      return <IconFolder size={16} />;
    case 'schedule':
    default:
      return <IconClock size={16} />;
  }
}

function ModalSkeleton() {
  return (
    <div className="dsh-td-skeleton" aria-busy="true">
      <div className="dsh-td-skeleton-line dsh-td-skeleton-w70" />
      <div className="dsh-td-skeleton-line dsh-td-skeleton-w100" />
      <div className="dsh-td-skeleton-line dsh-td-skeleton-w85" />
      <div className="dsh-td-skeleton-card" />
    </div>
  );
}

// ---- Variant A: Running / Recent Task Detail ----

function TaskDetailVariantA({
  target,
  actions,
  onClose,
  onCloseDeck,
}: {
  target: Extract<TaskDetailTarget, { kind: 'task' }>;
  actions: BotTaskDeckActions;
  onClose: () => void;
  onCloseDeck?: () => void;
}) {
  const { locale } = useBotsLocale();
  const zh = locale === 'zh-CN';

  const [detail, setDetail] = useState<TaskDetailData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [goalExpanded, setGoalExpanded] = useState(false);
  const [expandedSubagents, setExpandedSubagents] = useState<Record<string, boolean>>({});
  const [stoppingIds, setStoppingIds] = useState<Record<string, boolean>>({});
  const [confirmStopAllOpen, setConfirmStopAllOpen] = useState(false);
  const [stoppingAll, setStoppingAll] = useState(false);
  const [reviewSectionOpen, setReviewSectionOpen] = useState(false);

  const loadDetail = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await actions.fetchTaskDetail(target.taskId, {
        parentSessionId: target.sessionId ?? target.initialCard?.parentSessionId ?? null,
        worktreePath: target.initialCard?.worktreePath ?? null,
        initialCard: target.initialCard,
      });
      setDetail(res);
      if (res.worktree?.reviewReady) {
        setReviewSectionOpen(true);
      }
      if (res.subagents.length === 1 && res.subagents[0]?.logs.length > 0) {
        setExpandedSubagents({ [res.subagents[0].id]: true });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [actions, target.initialCard, target.sessionId, target.taskId]);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail]);

  const title = detail?.title ?? target.initialCard?.title ?? target.taskId;
  const status: TaskCardStatus = detail?.status ?? target.initialCard?.status ?? 'running';
  const isLive = status === 'running' || status === 'waiting_approval';
  const workspaceLabel = detail?.workspaceLabel ?? target.initialCard?.workspaceLabel ?? null;
  const workspacePath = detail?.workspacePath ?? target.initialCard?.workspacePath ?? null;
  const branch = detail?.branch ?? target.initialCard?.branch ?? null;
  const tokenText = formatCompactTokens(detail?.totalTokens ?? target.initialCard?.totalTokens);
  const todos = detail?.todos ?? [];
  const doneTodos = todos.filter((item) => item.status === 'completed').length;
  const todoPercent = todos.length > 0 ? Math.round((doneTodos / todos.length) * 100) : 0;
  const subagents = detail?.subagents ?? [];
  const recentTools = detail?.recentTools ?? [];
  const briefSteps = detail?.briefSteps ?? [];
  const worktree = detail?.worktree ?? null;
  const promptText = detail?.prompt ?? null;
  const promptLong = Boolean(promptText && (promptText.length > 180 || promptText.split('\n').length > 3));

  const jumpAndCloseBoth = (opts: { focusApproval?: boolean; focusReview?: boolean } = {}) => {
    onClose();
    onCloseDeck?.();
    actions.jumpToChatAnchor({
      callId: detail?.inlineAnchor.callId ?? target.initialCard?.callId ?? null,
      sessionId: detail?.inlineAnchor.parentSessionId ?? target.sessionId ?? target.initialCard?.parentSessionId ?? null,
      ...opts,
    });
  };

  const handleStopSubagent = async (sub: TaskDetailSubagent) => {
    if (stoppingIds[sub.id]) return;
    setStoppingIds((prev) => ({ ...prev, [sub.id]: true }));
    try {
      await actions.stopTask(sub.id, { childSessionId: sub.id });
      botsStore.pushToast({ message: zh ? `已发送停止指令：${sub.name}` : `Stop requested: ${sub.name}`, tone: 'info' });
      void loadDetail();
    } catch (err) {
      botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setStoppingIds((prev) => ({ ...prev, [sub.id]: false }));
    }
  };

  const handleStopAll = async () => {
    if (stoppingAll) return;
    setStoppingAll(true);
    try {
      await actions.stopTask(target.taskId, {
        dispatchId: detail?.dispatchId ?? target.initialCard?.dispatchId ?? null,
        childSessionId: detail?.childSessionId ?? target.initialCard?.childSessionId ?? target.taskId,
      });
      setConfirmStopAllOpen(false);
      botsStore.pushToast({ message: zh ? '已停止该任务' : 'Task stopped', tone: 'info' });
      void loadDetail();
    } catch (err) {
      botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setStoppingAll(false);
    }
  };

  const hasAnySectionContent = Boolean(
    promptText
    || todos.length > 0
    || subagents.length > 0
    || worktree?.exists
    || recentTools.length > 0
    || briefSteps.length > 0,
  );

  return (
    <div className="dsh-td-modal-inner" data-task-detail-variant="task" data-task-id={target.taskId}>
      <div className="dsh-td-modal-header" data-dsh-modal-header="">
        <div className="dsh-td-modal-header-main">
          <div className="dsh-td-modal-title-row">
            {renderStatusBadge(status, zh)}
            <h2 className="dsh-td-modal-title" title={title}>{title}</h2>
          </div>
          <div className="dsh-td-modal-meta-row">
            {workspaceLabel && (
              <span className="dsh-td-chip" title={workspacePath ?? workspaceLabel}>
                <IconFolder size={11} />
                <span className="dsh-td-ellipsis">{workspaceLabel}</span>
              </span>
            )}
            {branch && (
              <code className="dsh-td-code-chip" title={branch}>{branch}</code>
            )}
            <span className="dsh-td-chip">
              <IconClock size={11} />
              <ElapsedTimer
                startedAt={detail?.startedAt ?? target.initialCard?.startedAt ?? null}
                settledMs={detail?.settledMs ?? target.initialCard?.settledMs ?? 0}
                activeSince={detail?.activeSince ?? target.initialCard?.activeSince ?? null}
                endedAt={detail?.endedAt ?? target.initialCard?.endedAt ?? null}
                running={isLive}
              />
            </span>
            {tokenText && <span className="dsh-td-chip">{tokenText}</span>}
          </div>
        </div>
        <button
          type="button"
          className="dsh-td-icon-btn"
          aria-label={zh ? '关闭' : 'Close'}
          data-modal-autofocus=""
          onClick={onClose}
        >
          <IconX size={15} />
        </button>
      </div>

      <div className="dsh-td-modal-body">
        {loading && !detail ? (
          <ModalSkeleton />
        ) : error && !detail ? (
          <div className="dsh-td-error-state" role="alert">
            <IconAlertTriangle size={16} />
            <div className="dsh-td-error-text">{error}</div>
            <button type="button" className="dsh-td-btn dsh-td-btn-sm" onClick={() => void loadDetail()}>
              <IconRefresh size={12} />
              <span>{zh ? '重试' : 'Retry'}</span>
            </button>
          </div>
        ) : (
          <>
            {error && (
              <div className="dsh-td-inline-error" role="alert">
                <IconAlertTriangle size={13} />
                <span>{error}</span>
                <button type="button" className="dsh-td-link-btn" onClick={() => void loadDetail()}>
                  {zh ? '重试' : 'Retry'}
                </button>
              </div>
            )}

            {detail?.waitingApproval && (
              <div className="dsh-td-attention-strip dsh-td-attention-warn" role="status">
                <div className="dsh-td-attention-copy">
                  <IconAlertTriangle size={14} />
                  <span>
                    {detail.approvalSummary
                      || (zh ? '该子任务正在等待你在会话中批准权限或操作。' : 'This subtask is waiting for your permission or action approval in chat.')}
                  </span>
                </div>
                <button
                  type="button"
                  className="dsh-td-btn dsh-td-btn-sm dsh-td-btn-warn"
                  onClick={() => jumpAndCloseBoth({ focusApproval: true })}
                >
                  <span>{zh ? '去会话审批 →' : 'Approve in session →'}</span>
                </button>
              </div>
            )}

            {!detail?.waitingApproval && worktree?.reviewReady && (
              <div className="dsh-td-attention-strip dsh-td-attention-accent" role="status">
                <div className="dsh-td-attention-copy">
                  <IconEye size={14} />
                  <span>
                    {zh
                      ? `隔离分支已有 ${worktree.changedFilesCount || 1} 处文件改动，等待审阅合入。`
                      : `Isolated branch has ${worktree.changedFilesCount || 1} changed file(s) ready for review.`}
                  </span>
                </div>
                <button
                  type="button"
                  className="dsh-td-btn dsh-td-btn-sm dsh-td-btn-primary"
                  onClick={() => jumpAndCloseBoth({ focusReview: true })}
                >
                  <span>{zh ? '去会话审阅 →' : 'Review in session →'}</span>
                </button>
              </div>
            )}

            {promptText && (
              <section className="dsh-td-detail-section">
                <div className="dsh-td-detail-section-head">
                  <span className="dsh-td-detail-section-title">{zh ? '任务目标' : 'Goal'}</span>
                  {promptLong && (
                    <button
                      type="button"
                      className="dsh-td-link-btn"
                      aria-expanded={goalExpanded}
                      onClick={() => setGoalExpanded((prev) => !prev)}
                    >
                      {goalExpanded ? (zh ? '收起' : 'Collapse') : (zh ? '展开全文' : 'Expand')}
                    </button>
                  )}
                </div>
                <div className="dsh-td-prompt-box">
                  <div className={`dsh-td-prompt-text${promptLong && !goalExpanded ? ' dsh-td-prompt-clamped' : ''}`}>
                    {promptText}
                  </div>
                </div>
              </section>
            )}

            {todos.length > 0 && (
              <section className="dsh-td-detail-section">
                <div className="dsh-td-detail-section-head">
                  <span className="dsh-td-detail-section-title">{zh ? '执行清单' : 'Checklist'}</span>
                  <span className="dsh-td-muted-text">
                    {doneTodos} / {todos.length}
                  </span>
                </div>
                <div className="dsh-td-progress-track" aria-hidden="true">
                  <div className="dsh-td-progress-fill" style={{ width: `${todoPercent}%` }} />
                </div>
                <ul className="dsh-td-todo-list">
                  {todos.map((item, idx) => (
                    <li key={`todo-${idx}`} className="dsh-td-todo-item" data-todo-status={item.status}>
                      <span className="dsh-td-todo-glyph" aria-hidden="true">
                        {item.status === 'completed' ? '✓' : item.status === 'in_progress' ? '●' : '○'}
                      </span>
                      <span className="dsh-td-todo-text">{item.content}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {subagents.length > 0 && (
              <section className="dsh-td-detail-section">
                <div className="dsh-td-detail-section-head">
                  <span className="dsh-td-detail-section-title">
                    {zh ? `参与子智能体 (${subagents.length})` : `Subagents (${subagents.length})`}
                  </span>
                </div>
                <div className="dsh-td-subagent-list">
                  {subagents.map((sub) => {
                    const expanded = Boolean(expandedSubagents[sub.id]);
                    const subLive = sub.status === 'running' || sub.status === 'waiting_approval';
                    return (
                      <div key={sub.id} className="dsh-td-subagent-row" data-subagent-id={sub.id}>
                        <div className="dsh-td-subagent-head">
                          <button
                            type="button"
                            className="dsh-td-subagent-toggle"
                            aria-expanded={expanded}
                            onClick={() => setExpandedSubagents((prev) => ({ ...prev, [sub.id]: !prev[sub.id] }))}
                          >
                            {expanded ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
                            <span className={`dsh-td-inline-dot dsh-td-inline-dot-${sub.status}`} aria-hidden="true" />
                            <span className="dsh-td-subagent-name" title={sub.name}>{sub.name}</span>
                            <span className="dsh-td-chip">{sub.role}</span>
                          </button>
                          <div className="dsh-td-subagent-right">
                            <ElapsedTimer
                              startedAt={sub.startedAt}
                              settledMs={sub.settledMs}
                              activeSince={sub.activeSince}
                              endedAt={sub.endedAt}
                              running={subLive}
                            />
                            {sub.canStop && (
                              <button
                                type="button"
                                className="dsh-td-btn dsh-td-btn-xs dsh-td-btn-danger"
                                disabled={Boolean(stoppingIds[sub.id])}
                                aria-busy={Boolean(stoppingIds[sub.id]) || undefined}
                                onClick={() => void handleStopSubagent(sub)}
                              >
                                {stoppingIds[sub.id] ? <IconSpinner size={11} /> : <IconStopSquare size={10} />}
                                <span>{zh ? '停止' : 'Stop'}</span>
                              </button>
                            )}
                          </div>
                        </div>

                        {sub.stepSummary && (
                          <div className="dsh-td-subagent-step">{sub.stepSummary}</div>
                        )}

                        {expanded && (
                          <div className="dsh-td-subagent-log" data-subagent-log={sub.id}>
                            {sub.logs.length === 0 ? (
                              <div className="dsh-td-empty-note">
                                {zh ? '暂无子智能体输出日志。' : 'No transcript output recorded yet.'}
                              </div>
                            ) : (
                              sub.logs.map((entry) => (
                                <div
                                  key={`${sub.id}-log-${entry.seq}`}
                                  className={`dsh-td-log-entry dsh-td-log-${entry.kind}`}
                                >
                                  <span className="dsh-td-log-kind">
                                    {entry.kind === 'tool'
                                      ? (entry.toolName || 'tool')
                                      : entry.kind === 'error'
                                        ? (zh ? '错误' : 'Error')
                                        : (zh ? '回复' : 'Reply')}
                                  </span>
                                  <div className="dsh-td-log-text">{entry.text}</div>
                                </div>
                              ))
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {worktree && worktree.exists && worktree.worktreePath && (
              <section className="dsh-td-detail-section">
                <div className="dsh-td-detail-section-head">
                  <span className="dsh-td-detail-section-title">
                    {zh
                      ? `文件变更 (${worktree.changedFilesCount})`
                      : `Changed files (${worktree.changedFilesCount})`}
                  </span>
                  <button
                    type="button"
                    className="dsh-td-link-btn"
                    aria-expanded={reviewSectionOpen}
                    onClick={() => setReviewSectionOpen((prev) => !prev)}
                  >
                    {reviewSectionOpen ? (zh ? '收起审阅面板' : 'Hide review') : (zh ? '展开审阅与合入' : 'Open diff & merge')}
                  </button>
                </div>
                {reviewSectionOpen && (
                  <BotWorktreeReviewCard
                    botId={target.botId}
                    taskId={target.taskId}
                    dispatchId={detail?.dispatchId}
                    worktreePath={worktree.worktreePath}
                    repoRoot={worktree.repoRoot}
                    branchName={worktree.branch}
                    baseRef={worktree.baseRef}
                    title={title}
                    compact
                    autoLoadDiff
                    onResolved={() => void loadDetail()}
                  />
                )}
              </section>
            )}

            {(recentTools.length > 0 || briefSteps.length > 0) && (
              <section className="dsh-td-detail-section">
                <div className="dsh-td-detail-section-head">
                  <span className="dsh-td-detail-section-title">
                    <IconWrench size={12} />
                    <span>{zh ? '近期工具活动' : 'Recent tool activity'}</span>
                  </span>
                </div>
                <ul className="dsh-td-tool-list">
                  {recentTools.map((tool) => (
                    <li key={tool.id} className="dsh-td-tool-item" data-tool-status={tool.status}>
                      <span className="dsh-td-tool-name">{tool.name}</span>
                      <span className="dsh-td-tool-summary">{tool.summary}</span>
                    </li>
                  ))}
                  {recentTools.length === 0 && briefSteps.map((step, idx) => (
                    <li key={`brief-${step.seq ?? idx}`} className="dsh-td-tool-item">
                      <span className="dsh-td-tool-name">{step.state || (zh ? '进展' : 'Step')}</span>
                      <span className="dsh-td-tool-summary">{step.summary}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {!hasAnySectionContent && (
              <div className="dsh-td-empty-note">
                {zh ? '暂无更多任务详情。' : 'No additional task details available yet.'}
              </div>
            )}
          </>
        )}
      </div>

      <div className="dsh-td-modal-footer" data-dsh-modal-footer="">
        <div className="dsh-td-modal-footer-left">
          {isLive && (
            <button
              type="button"
              className="dsh-td-btn dsh-td-btn-danger"
              disabled={stoppingAll}
              onClick={() => setConfirmStopAllOpen(true)}
            >
              <IconStopSquare size={11} />
              <span>{zh ? '停止整个任务' : 'Stop task'}</span>
            </button>
          )}
        </div>
        <div className="dsh-td-modal-footer-right">
          <button
            type="button"
            className="dsh-td-btn"
            onClick={() => jumpAndCloseBoth()}
          >
            <IconMessageSquare size={13} />
            <span>{zh ? '定位会话' : 'Locate in session'}</span>
          </button>
          {detail?.waitingApproval ? (
            <button
              type="button"
              className="dsh-td-btn dsh-td-btn-primary"
              onClick={() => jumpAndCloseBoth({ focusApproval: true })}
            >
              <span>{zh ? '去会话审批 →' : 'Approve in session →'}</span>
            </button>
          ) : worktree?.reviewReady ? (
            <button
              type="button"
              className="dsh-td-btn dsh-td-btn-primary"
              onClick={() => setReviewSectionOpen(true)}
            >
              <span>{zh ? '审阅改动' : 'Review diff'}</span>
            </button>
          ) : (
            <button type="button" className="dsh-td-btn dsh-td-btn-primary" onClick={onClose}>
              {zh ? '完成' : 'Done'}
            </button>
          )}
        </div>
      </div>

      <ConfirmDialogShell
        open={confirmStopAllOpen}
        danger
        busy={stoppingAll}
        title={zh ? '停止整个后台任务？' : 'Stop this entire task?'}
        description={zh
          ? `将中断「${title}」及运行中的子智能体，未完成的输出可能不会保存。`
          : `Interrupts "${title}" and its active subagents. Unfinished output may not be saved.`}
        confirmLabel={zh ? '停止整个任务' : 'Stop task'}
        onCancel={() => { if (!stoppingAll) setConfirmStopAllOpen(false); }}
        onConfirm={() => void handleStopAll()}
      />
    </div>
  );
}

// ---- Variant B: Standing Task Detail ----

function StandingDetailVariantB({
  target,
  actions,
  onClose,
  onCloseDeck,
  onOpenTarget,
}: {
  target: Extract<TaskDetailTarget, { kind: 'standing' }>;
  actions: BotTaskDeckActions;
  onClose: () => void;
  onCloseDeck?: () => void;
  onOpenTarget?: (next: TaskDetailTarget) => void;
}) {
  const { locale } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const now = useNow(60_000);

  const [detail, setDetail] = useState<StandingDetailData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [busyToggle, setBusyToggle] = useState(false);
  const [busyRun, setBusyRun] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const loadDetail = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await actions.fetchStandingDetail(target.cardId);
      setDetail(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [actions, target.cardId]);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail]);

  const card: StandingTaskCard | null = detail?.card ?? target.initialCard ?? null;
  const title = card ? formatLocalizedStandingTitle(card, locale) : target.cardId;
  const cadenceLabel = card ? formatLocalizedStandingCadence(card, locale) : '';
  const promptText = formatLocalizedStandingPrompt(detail, card, locale);
  const promptLong = Boolean(promptText && (promptText.length > 180 || promptText.split('\n').length > 3));
  const localizedSafety = detail?.safetyPolicy
    ? formatLocalizedSafetyPolicy(detail.safetyPolicy, card?.kind ?? 'schedule', locale)
    : null;
  const nextRunText = card?.enabled && card.nextRunAt
    ? new Date(card.nextRunAt).toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    : null;
  const history = detail?.history ?? [];
  const isRunningNow = Boolean(card?.runningNow || detail?.liveExecution?.active);

  const handleToggle = async (next: boolean) => {
    if (!card || busyToggle) return;
    setBusyToggle(true);
    try {
      await actions.toggleStanding(card, next);
      await loadDetail();
    } catch (err) {
      botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setBusyToggle(false);
    }
  };

  const handleRunNow = async () => {
    if (!card || busyRun) return;
    setBusyRun(true);
    try {
      await actions.runStandingNow(card);
      botsStore.pushToast({
        message: zh ? `已触发立即运行：${title}` : `Triggered run now: ${title}`,
        tone: 'success',
      });
      await loadDetail();
    } catch (err) {
      botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setBusyRun(false);
    }
  };

  const handleDelete = async () => {
    if (!card || deleting) return;
    setDeleting(true);
    try {
      await actions.deleteStanding(card);
      setConfirmDeleteOpen(false);
      onClose();
      botsStore.pushToast({ message: zh ? `已删除常驻任务：${title}` : `Deleted standing task: ${title}`, tone: 'info' });
    } catch (err) {
      botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setDeleting(false);
    }
  };

  const handleOpenHistoryRun = (entry: StandingHistoryEntry) => {
    const targetSid = entry.targetSessionId ?? entry.sessionId ?? detail?.liveExecution?.targetSessionId ?? null;
    onClose();
    onCloseDeck?.();
    actions.jumpToChatAnchor({ sessionId: targetSid });
  };

  const handleAdjustInChat = () => {
    const cadence = cadenceLabel ? `（${cadenceLabel}）` : '';
    const text = zh
      ? `请帮我调整常驻任务「${title}」${cadence}的规则或触发时间：`
      : `Help me adjust the standing task "${title}" (${cadenceLabel || 'schedule'}): `;
    onClose();
    onCloseDeck?.();
    actions.prefillChatAdjust(text);
  };

  return (
    <div className="dsh-td-modal-inner" data-task-detail-variant="standing" data-standing-id={target.cardId}>
      <div className="dsh-td-modal-header" data-dsh-modal-header="">
        <div className="dsh-td-modal-header-main">
          <div className="dsh-td-modal-title-row">
            <span className="dsh-td-modal-kind-icon" aria-hidden="true">
              {renderKindIcon(card?.kind ?? 'schedule')}
            </span>
            <h2 className="dsh-td-modal-title" title={title}>{title}</h2>
          </div>
          <div className="dsh-td-modal-meta-row">
            {cadenceLabel && <span className="dsh-td-chip">{cadenceLabel}</span>}
            {nextRunText && (
              <span className="dsh-td-muted-text">
                {zh ? `下次运行：${nextRunText}` : `Next run: ${nextRunText}`}
              </span>
            )}
            {detail?.workspace?.name && (
              <span className="dsh-td-chip" title={detail.workspace.path ?? detail.workspace.name}>
                <IconFolder size={11} />
                <span>{detail.workspace.name}</span>
              </span>
            )}
          </div>
        </div>

        <div className="dsh-td-modal-header-actions">
          {card?.canRunNow && (
            <button
              type="button"
              className="dsh-td-btn dsh-td-btn-sm"
              disabled={busyRun || isRunningNow}
              aria-busy={busyRun || undefined}
              onClick={() => void handleRunNow()}
            >
              {busyRun || isRunningNow ? <IconSpinner size={12} /> : <IconPlay size={11} />}
              <span>{zh ? '立即运行' : 'Run now'}</span>
            </button>
          )}
          {card?.canToggle && (
            <Switch
              checked={card.enabled}
              disabled={busyToggle}
              loading={busyToggle}
              label={zh ? `启用常驻任务：${title}` : `Enable standing task: ${title}`}
              onChange={(next) => void handleToggle(next)}
            />
          )}
          <button
            type="button"
            className="dsh-td-icon-btn"
            aria-label={zh ? '关闭' : 'Close'}
            data-modal-autofocus=""
            onClick={onClose}
          >
            <IconX size={15} />
          </button>
        </div>
      </div>

      <div className="dsh-td-modal-body">
        {loading && !detail ? (
          <ModalSkeleton />
        ) : error && !detail ? (
          <div className="dsh-td-error-state" role="alert">
            <IconAlertTriangle size={16} />
            <div className="dsh-td-error-text">{error}</div>
            <button type="button" className="dsh-td-btn dsh-td-btn-sm" onClick={() => void loadDetail()}>
              <IconRefresh size={12} />
              <span>{zh ? '重试' : 'Retry'}</span>
            </button>
          </div>
        ) : (
          <>
            {isRunningNow && (
              <div className="dsh-td-attention-strip dsh-td-attention-accent" role="status">
                <div className="dsh-td-attention-copy">
                  <span className="dsh-td-dot dsh-td-dot-running" aria-hidden="true" />
                  <span>{zh ? '常驻任务正在执行中…' : 'Standing task is running…'}</span>
                </div>
                {detail?.liveExecution?.matchedRunningSessionIds?.[0] && onOpenTarget ? (
                  <button
                    type="button"
                    className="dsh-td-btn dsh-td-btn-sm"
                    onClick={() => onOpenTarget({
                      kind: 'task',
                      taskId: detail.liveExecution.matchedRunningSessionIds[0]!,
                      botId: target.botId,
                      sessionId: detail.liveExecution.targetSessionId,
                    })}
                  >
                    <span>{zh ? '查看实时子任务 →' : 'Inspect live run →'}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="dsh-td-btn dsh-td-btn-sm"
                    onClick={() => {
                      onClose();
                      onCloseDeck?.();
                      actions.jumpToChatAnchor({ sessionId: detail?.liveExecution?.targetSessionId });
                    }}
                  >
                    <span>{zh ? '查看会话 →' : 'Open session →'}</span>
                  </button>
                )}
              </div>
            )}

            <section className="dsh-td-detail-section">
              <div className="dsh-td-detail-section-head">
                <span className="dsh-td-detail-section-title">{zh ? '执行指令' : 'Prompt'}</span>
                {promptLong && (
                  <button
                    type="button"
                    className="dsh-td-link-btn"
                    aria-expanded={promptExpanded}
                    onClick={() => setPromptExpanded((prev) => !prev)}
                  >
                    {promptExpanded ? (zh ? '收起' : 'Collapse') : (zh ? '展开全文' : 'Expand')}
                  </button>
                )}
              </div>
              <div className="dsh-td-prompt-box">
                <div className={`dsh-td-prompt-text${promptLong && !promptExpanded ? ' dsh-td-prompt-clamped' : ''}`}>
                  {promptText || (zh ? '无指令内容。' : 'No prompt text.')}
                </div>
              </div>
            </section>

            {localizedSafety && (
              <section className="dsh-td-safety-box">
                <IconShield size={14} />
                <div className="dsh-td-safety-copy">
                  <div className="dsh-td-safety-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <span>{localizedSafety.label}</span>
                    <InfoTip subject={localizedSafety.label} content={localizedSafety.description} />
                  </div>
                </div>
              </section>
            )}

            <section className="dsh-td-detail-section">
              <div className="dsh-td-detail-section-head">
                <span className="dsh-td-detail-section-title">
                  {zh ? '最近运行记录' : 'Recent runs'}
                </span>
                <span className="dsh-td-muted-text">
                  {history.length > 0 ? `${history.length}` : ''}
                </span>
              </div>

              {history.length === 0 ? (
                <div className="dsh-td-empty-note" data-standing-empty-history="">
                  <span aria-hidden="true">○</span>
                  <span>{zh ? '尚未运行' : 'Never run yet'}</span>
                </div>
              ) : (
                <ul className="dsh-td-history-list">
                  {history.map((entry, idx) => {
                    const failed = entry.status === 'failed' || entry.ok === false || Boolean(entry.error);
                    const timeStr = entry.at
                      ? `${formatRelativeTime(entry.at, now, locale)} · ${new Date(entry.at).toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`
                      : (entry.deliveredAt || entry.scheduledAt || '—');
                    const summary = entry.error || entry.summary || (failed ? (zh ? '执行失败' : 'Run failed') : (zh ? '已送达会话' : 'Delivered to session'));
                    return (
                      <li key={entry.runId ?? entry.claimId ?? entry.messageId ?? `hist-${idx}`} className="dsh-td-history-row">
                        <div className="dsh-td-history-main">
                          <div className="dsh-td-history-top">
                            <span className={failed ? 'dsh-td-history-status-err' : 'dsh-td-history-status-ok'}>
                              {failed ? '✕' : '✓'}
                            </span>
                            <span className="dsh-td-history-time">{timeStr}</span>
                          </div>
                          <div className="dsh-td-history-summary" title={summary}>{summary}</div>
                        </div>
                        <button
                          type="button"
                          className="dsh-td-link-btn dsh-td-history-jump"
                          onClick={() => handleOpenHistoryRun(entry)}
                        >
                          <span>{zh ? '查看结果' : 'View result'}</span>
                          <IconArrowRight size={12} />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </>
        )}
      </div>

      <div className="dsh-td-modal-footer" data-dsh-modal-footer="">
        <div className="dsh-td-modal-footer-left">
          {card?.canDelete && (
            <button
              type="button"
              className="dsh-td-btn dsh-td-btn-danger"
              disabled={deleting}
              onClick={() => setConfirmDeleteOpen(true)}
            >
              <IconTrash size={12} />
              <span>{zh ? '删除任务' : 'Delete task'}</span>
            </button>
          )}
        </div>
        <div className="dsh-td-modal-footer-right">
          <button
            type="button"
            className="dsh-td-btn dsh-td-btn-primary"
            onClick={handleAdjustInChat}
          >
            <IconMessageSquare size={13} />
            <span>{zh ? '在会话中调整' : 'Adjust in session'}</span>
          </button>
        </div>
      </div>

      <ConfirmDialogShell
        open={confirmDeleteOpen}
        danger
        busy={deleting}
        title={zh ? `删除常驻任务「${title}」？` : `Delete standing task "${title}"?`}
        description={zh
          ? '将永久删除该任务，不再自动运行；已产生的会话记录会保留。'
          : 'Permanently deletes this task so it won’t run again. Past session history is kept.'}
        confirmLabel={zh ? '删除任务' : 'Delete task'}
        onCancel={() => { if (!deleting) setConfirmDeleteOpen(false); }}
        onConfirm={() => void handleDelete()}
      />
    </div>
  );
}

export function BotTaskDetailModal({
  target,
  actions,
  onClose,
  onCloseDeck,
  onOpenTarget,
}: BotTaskDetailModalProps) {
  const { locale } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const open = target !== null;
  const title = target
    ? (target.kind === 'task'
      ? (target.initialCard?.title ?? (zh ? '任务详情' : 'Task detail'))
      : (target.initialCard ? formatLocalizedStandingTitle(target.initialCard, locale) : (zh ? '常驻任务详情' : 'Standing task detail')))
    : (zh ? '任务详情' : 'Task detail');

  const NativeModal = resolveNativeModal();
  const content = target === null
    ? null
    : target.kind === 'task'
      ? (
        <TaskDetailVariantA
          key={`task:${target.botId}:${target.taskId}`}
          target={target}
          actions={actions}
          onClose={onClose}
          onCloseDeck={onCloseDeck}
        />
      )
      : (
        <StandingDetailVariantB
          key={`standing:${target.botId}:${target.cardId}`}
          target={target}
          actions={actions}
          onClose={onClose}
          onCloseDeck={onCloseDeck}
          onOpenTarget={onOpenTarget}
        />
      );

  if (NativeModal) {
    return (
      <NativeModal
        open={open}
        onClose={onClose}
        title={title}
        headless
        className="dsh-td-modal-shell"
      >
        {content}
      </NativeModal>
    );
  }

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      ariaLabel={title}
      dialogClassName="dsh-td-modal-fallback"
    >
      {content}
    </ModalDialog>
  );
}
