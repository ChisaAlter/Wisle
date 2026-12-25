// Task Deck cards: isolated ElapsedTimer, Running/Standing/Recent golden-ratio cards
// using stretched primary trigger (zero nested buttons), and NewStandingTaskCard modal creator.

import { memo, useEffect, useId, useState, type ComponentType, type FormEvent, type ReactNode } from 'react';
import * as UiPrimitives from '@deepseek-ai/dsh-client-ui-primitives';
import {
  formatLocalizedStandingCadence,
  formatLocalizedStandingSummary,
  formatLocalizedStandingSummaryInfo,
  formatLocalizedStandingTitle,
} from '../../shared/standing-labels.js';
import { formatRelativeTime, useBotsLocale, useNow } from '../store/bots-store';
import type {
  CreateStandingTaskInput,
  RecentTaskCard,
  RunningTaskCard,
  StandingCardKind,
  StandingTaskCard,
  TaskCardStatus,
} from '../hooks/useBotTaskDeck';
import {
  IconAlertTriangle,
  IconCheck,
  IconClock,
  IconEye,
  IconFolder,
  IconPlay,
  IconPlus,
  IconSpinner,
  IconStopSquare,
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

export function formatDurationCompact(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatCompactTokens(tokens: number | null | undefined): string | null {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return null;
  if (tokens < 1_000) return `${Math.round(tokens)} tok`;
  if (tokens < 1_000_000) {
    const k = tokens / 1_000;
    return `${k >= 100 ? Math.round(k) : Math.round(k * 10) / 10}k tok`;
  }
  const m = tokens / 1_000_000;
  return `${m >= 100 ? Math.round(m) : Math.round(m * 10) / 10}M tok`;
}

export interface ElapsedTimerProps {
  readonly startedAt?: number | null;
  readonly settledMs?: number;
  readonly activeSince?: number | null;
  readonly endedAt?: number | null;
  readonly running: boolean;
  readonly className?: string;
}

/**
 * Isolated leaf timer ticking once per second ONLY while `running` is true.
 * Never causes parent cards, decks, or modals to re-render on tick.
 */
export const ElapsedTimer = memo(function ElapsedTimer({
  startedAt,
  settledMs = 0,
  activeSince,
  endedAt,
  running,
  className,
}: ElapsedTimerProps) {
  const [now, setNow] = useState<number>(() => Date.now());

  useEffect(() => {
    if (!running || typeof window === 'undefined' || typeof window.setInterval !== 'function') {
      return undefined;
    }
    setNow(Date.now());
    const id = window.setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, [running]);

  let totalMs = Math.max(0, settledMs);
  if (running) {
    const anchor = activeSince ?? startedAt;
    if (typeof anchor === 'number' && Number.isFinite(anchor)) {
      totalMs += Math.max(0, now - anchor);
    }
  } else if (totalMs === 0 && typeof startedAt === 'number' && typeof endedAt === 'number' && endedAt >= startedAt) {
    totalMs = endedAt - startedAt;
  }

  const label = formatDurationCompact(totalMs);
  return (
    <span className={className ? `dsh-td-timer ${className}` : 'dsh-td-timer'} title={label}>
      {label}
    </span>
  );
});

function renderTaskStatusBadge(status: TaskCardStatus, zh: boolean): ReactNode {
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
    case 'needs_you':
      return (
        <span className="dsh-td-status-pill dsh-td-status-warn">
          <span className="dsh-td-dot dsh-td-dot-warn" aria-hidden="true" />
          <span>{zh ? '需要你决定' : 'Needs you'}</span>
        </span>
      );
    case 'interrupted':
      return (
        <span className="dsh-td-status-pill dsh-td-status-muted">
          <span aria-hidden="true">⊘</span>
          <span>{zh ? '已中断' : 'Interrupted'}</span>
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
          <span>{zh ? '已完成' : 'Done'}</span>
        </span>
      );
  }
}

export interface RunningTaskCardViewProps {
  readonly task: RunningTaskCard;
  readonly onOpenDetail: (task: RunningTaskCard) => void;
  readonly onStop?: (task: RunningTaskCard) => void;
  readonly onJumpApproval?: (task: RunningTaskCard) => void;
  readonly onJumpReview?: (task: RunningTaskCard) => void;
  readonly stopping?: boolean;
}

export const RunningTaskCardView = memo(function RunningTaskCardView({
  task,
  onOpenDetail,
  onStop,
  onJumpApproval,
  onJumpReview,
  stopping = false,
}: RunningTaskCardViewProps) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const isLive = task.status === 'running' || task.status === 'waiting_approval';
  const metaLocation = [task.workspaceLabel, task.branch].filter(Boolean).join(' · ');
  const subtitle = task.approvalSummary
    || task.stepSummary
    || (task.status === 'waiting_approval'
      ? tr('bots.taskDeck.waitingApprovalHint', zh ? '子任务等待你的操作确认' : 'Waiting for your approval')
      : task.status === 'review_ready'
        ? tr('bots.taskDeck.reviewReadyHint', zh ? '隔离分支改动已就绪，点击审阅' : 'Isolated branch changes ready for review')
        : task.status === 'running'
          ? tr('bots.taskDeck.workingHint', zh ? '正在后台执行…' : 'Working in background…')
          : '');
  const tokenText = formatCompactTokens(task.totalTokens);

  return (
    <article
      className="dsh-td-card dsh-td-card-running"
      data-status={task.status}
      data-task-card-id={task.id}
    >
      <div className="dsh-td-card-top">
        {renderTaskStatusBadge(task.status, zh)}
        <div className="dsh-td-card-inline-actions" onClick={(e) => e.stopPropagation()}>
          {(task.status === 'waiting_approval' || task.status === 'needs_you') && onJumpApproval && (
            <button
              type="button"
              className="dsh-td-card-action dsh-td-card-action-warn"
              onClick={(e) => {
                e.stopPropagation();
                onJumpApproval(task);
              }}
              title={task.status === 'needs_you'
                ? (zh ? '跳转到会话处理' : 'Jump to the session to handle it')
                : (zh ? '跳转到会话审批' : 'Jump to the session to approve')}
            >
              {task.status === 'needs_you' ? (zh ? '去处理 →' : 'Handle →') : (zh ? '去审批 →' : 'Approve →')}
            </button>
          )}
          {task.status === 'review_ready' && onJumpReview && (
            <button
              type="button"
              className="dsh-td-card-action dsh-td-card-action-accent"
              onClick={(e) => {
                e.stopPropagation();
                onJumpReview(task);
              }}
              title={zh ? '审阅工作树改动' : 'Review worktree changes'}
            >
              {zh ? '审阅 →' : 'Review →'}
            </button>
          )}
          {task.status === 'running' && onStop && (
            <button
              type="button"
              className="dsh-td-card-icon-btn dsh-td-card-stop-btn"
              disabled={stopping}
              aria-busy={stopping || undefined}
              aria-label={zh ? `停止任务：${task.title}` : `Stop task: ${task.title}`}
              title={zh ? '停止任务' : 'Stop task'}
              onClick={(e) => {
                e.stopPropagation();
                onStop(task);
              }}
            >
              {stopping ? <IconSpinner size={12} /> : <IconStopSquare size={10} />}
              <span className="dsh-td-card-stop-label">{zh ? '停' : 'Stop'}</span>
            </button>
          )}
        </div>
      </div>

      <h4 className="dsh-td-card-heading">
        <button
          type="button"
          className="dsh-td-card-trigger"
          title={task.title}
          onClick={() => onOpenDetail(task)}
        >
          <span className="dsh-td-card-title">{task.title}</span>
        </button>
      </h4>

      {subtitle ? (
        <p className="dsh-td-card-summary" title={subtitle}>
          {subtitle}
        </p>
      ) : (
        <div className="dsh-td-card-spacer" />
      )}

      <div className="dsh-td-card-footer">
        <span className="dsh-td-card-meta-left" title={task.workspacePath || metaLocation || undefined}>
          {metaLocation && (
            <>
              <IconFolder size={11} />
              <span className="dsh-td-ellipsis">{metaLocation}</span>
            </>
          )}
          {task.subagentCount > 0 && (
            <span className="dsh-td-card-chip" title={zh ? `${task.subagentCount} 个子智能体` : `${task.subagentCount} subagents`}>
              +{task.subagentCount}
            </span>
          )}
        </span>
        <span className="dsh-td-card-meta-right">
          {tokenText && <span className="dsh-td-card-tokens" title={tokenText}>{tokenText}</span>}
          <ElapsedTimer
            startedAt={task.startedAt}
            settledMs={task.settledMs}
            activeSince={task.activeSince}
            endedAt={task.endedAt}
            running={isLive}
          />
        </span>
      </div>
    </article>
  );
});

function renderStandingKindIcon(kind: StandingCardKind): ReactNode {
  switch (kind) {
    case 'look-around':
      return <IconEye size={13} />;
    case 'webhook':
      return <IconZap size={13} />;
    case 'folder-watch':
      return <IconFolder size={13} />;
    case 'schedule':
    default:
      return <IconClock size={13} />;
  }
}

export interface StandingTaskCardViewProps {
  readonly card: StandingTaskCard;
  readonly onOpenDetail: (card: StandingTaskCard) => void;
  readonly onToggle: (card: StandingTaskCard, next: boolean) => void;
  readonly onRunNow: (card: StandingTaskCard) => void;
  readonly busyToggle?: boolean;
  readonly busyRun?: boolean;
}

export const StandingTaskCardView = memo(function StandingTaskCardView({
  card,
  onOpenDetail,
  onToggle,
  onRunNow,
  busyToggle = false,
  busyRun = false,
}: StandingTaskCardViewProps) {
  const { locale } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const now = useNow(60_000);
  const displayTitle = formatLocalizedStandingTitle(card, locale);
  const displayCadence = formatLocalizedStandingCadence(card, locale);
  const displaySummary = formatLocalizedStandingSummary(card, locale);
  const displaySummaryInfo = formatLocalizedStandingSummaryInfo(card, locale);

  let footStateNode: ReactNode;
  let footTitle = '';
  if (card.runningNow) {
    footTitle = zh ? '正在执行…' : 'Running now…';
    footStateNode = (
      <span className="dsh-td-standing-state dsh-td-standing-state-running" title={footTitle}>
        <span className="dsh-td-dot dsh-td-dot-running" aria-hidden="true" />
        <span>{zh ? '运行中' : 'Running'}</span>
      </span>
    );
  } else if (card.status === 'tripped') {
    footTitle = zh ? '连续失败后已暂停' : 'Paused after consecutive failures';
    footStateNode = (
      <span className="dsh-td-standing-state dsh-td-standing-state-danger" title={footTitle}>
        <span aria-hidden="true">✕</span>
        <span>{zh ? '已暂停' : 'Paused'}</span>
      </span>
    );
  } else if (!card.enabled || card.status === 'paused') {
    footStateNode = (
      <span className="dsh-td-standing-state dsh-td-standing-state-muted">
        <span aria-hidden="true">⊘</span>
        <span>{zh ? '已暂停' : 'Paused'}</span>
      </span>
    );
  } else if (!card.lastRun) {
    footStateNode = (
      <span className="dsh-td-standing-state dsh-td-standing-state-never">
        <span aria-hidden="true">○</span>
        <span>{zh ? '尚未运行' : 'Never run'}</span>
      </span>
    );
  } else if (card.lastRun.status === 'failed' || card.lastRun.ok === false) {
    const rel = card.lastRun.at ? formatRelativeTime(card.lastRun.at, now, locale) : '';
    footTitle = card.lastRun.error || (zh ? `上次失败 ${rel}` : `Last failed ${rel}`);
    footStateNode = (
      <span className="dsh-td-standing-state dsh-td-standing-state-danger" title={footTitle}>
        <span aria-hidden="true">✕</span>
        <span className="dsh-td-ellipsis">{zh ? `失败 · ${rel}` : `Failed · ${rel}`}</span>
      </span>
    );
  } else {
    const rel = card.lastRun.at ? formatRelativeTime(card.lastRun.at, now, locale) : '';
    footTitle = zh ? `上次运行：${rel}` : `Last run: ${rel}`;
    footStateNode = (
      <span className="dsh-td-standing-state dsh-td-standing-state-ok" title={footTitle}>
        <span aria-hidden="true">✓</span>
        <span className="dsh-td-ellipsis">{rel || (zh ? '已完成' : 'Completed')}</span>
      </span>
    );
  }

  return (
    <article
      className={`dsh-td-card dsh-td-card-standing${!card.enabled ? ' dsh-td-card-dim' : ''}`}
      data-standing-kind={card.kind}
      data-standing-id={card.id}
      data-enabled={card.enabled ? 'true' : 'false'}
    >
      <div className="dsh-td-card-top">
        <span className="dsh-td-standing-kind" title={displayCadence}>
          {renderStandingKindIcon(card.kind)}
          <span className="dsh-td-ellipsis">{displayCadence}</span>
        </span>
        <div className="dsh-td-card-inline-actions" onClick={(e) => e.stopPropagation()}>
          {card.canRunNow && (
            <button
              type="button"
              className="dsh-td-card-icon-btn"
              disabled={busyRun || card.runningNow}
              aria-busy={busyRun || undefined}
              aria-label={zh ? `立即运行：${displayTitle}` : `Run now: ${displayTitle}`}
              title={zh ? '立即运行' : 'Run now'}
              onClick={(e) => {
                e.stopPropagation();
                onRunNow(card);
              }}
            >
              {busyRun || card.runningNow ? <IconSpinner size={12} /> : <IconPlay size={11} />}
            </button>
          )}
          {card.canToggle && (
            <span className="dsh-td-switch-hit" onClick={(e) => e.stopPropagation()}>
              <Switch
                checked={card.enabled}
                disabled={busyToggle}
                loading={busyToggle}
                label={zh ? `启用或暂停常驻任务：${displayTitle}` : `Toggle standing task: ${displayTitle}`}
                onChange={(next) => onToggle(card, next)}
              />
            </span>
          )}
        </div>
      </div>

      <h4 className="dsh-td-card-heading" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
        <button
          type="button"
          className="dsh-td-card-trigger"
          title={displayTitle}
          onClick={() => onOpenDetail(card)}
        >
          <span className="dsh-td-card-title">{displayTitle}</span>
        </button>
        {displaySummaryInfo ? (
          <InfoTip subject={displayTitle} content={displaySummaryInfo} />
        ) : null}
      </h4>

      {displaySummary && !displaySummaryInfo ? (
        <p className="dsh-td-card-summary" title={displaySummary}>
          {displaySummary}
        </p>
      ) : (
        <div className="dsh-td-card-spacer" />
      )}

      <div className="dsh-td-card-footer">
        {footStateNode}
      </div>
    </article>
  );
});

export interface RecentTaskCardViewProps {
  readonly task: RecentTaskCard;
  readonly onOpenDetail: (task: RecentTaskCard) => void;
  readonly onJumpReview?: (task: RecentTaskCard) => void;
}

export const RecentTaskCardView = memo(function RecentTaskCardView({
  task,
  onOpenDetail,
  onJumpReview,
}: RecentTaskCardViewProps) {
  const { locale } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const now = useNow(60_000);
  const metaLocation = [task.workspaceLabel, task.branch].filter(Boolean).join(' · ');
  const endedLabel = task.endedAt ? formatRelativeTime(task.endedAt, now, locale) : '';
  const tokenText = formatCompactTokens(task.totalTokens);

  return (
    <article
      className="dsh-td-card dsh-td-card-recent"
      data-status={task.status}
      data-task-card-id={task.id}
    >
      <div className="dsh-td-card-top">
        {renderTaskStatusBadge(task.status, zh)}
        <div className="dsh-td-card-inline-actions" onClick={(e) => e.stopPropagation()}>
          {task.status === 'review_ready' && onJumpReview && (
            <button
              type="button"
              className="dsh-td-card-action dsh-td-card-action-accent"
              onClick={(e) => {
                e.stopPropagation();
                onJumpReview(task);
              }}
            >
              {zh ? '审阅 →' : 'Review →'}
            </button>
          )}
          {endedLabel && (
            <span className="dsh-td-card-time" title={endedLabel}>
              {endedLabel}
            </span>
          )}
        </div>
      </div>

      <h4 className="dsh-td-card-heading">
        <button
          type="button"
          className="dsh-td-card-trigger"
          title={task.title}
          onClick={() => onOpenDetail(task)}
        >
          <span className="dsh-td-card-title">{task.title}</span>
        </button>
      </h4>

      {task.errorMessage || task.stepSummary ? (
        <p className="dsh-td-card-summary" title={task.errorMessage || task.stepSummary || undefined}>
          {task.errorMessage || task.stepSummary}
        </p>
      ) : (
        <div className="dsh-td-card-spacer" />
      )}

      <div className="dsh-td-card-footer">
        <span className="dsh-td-card-meta-left" title={task.workspacePath || metaLocation || undefined}>
          {metaLocation && (
            <>
              <IconFolder size={11} />
              <span className="dsh-td-ellipsis">{metaLocation}</span>
            </>
          )}
        </span>
        <span className="dsh-td-card-meta-right">
          {tokenText && <span className="dsh-td-card-tokens" title={tokenText}>{tokenText}</span>}
          <ElapsedTimer
            startedAt={task.startedAt}
            settledMs={task.settledMs}
            endedAt={task.endedAt}
            running={false}
          />
        </span>
      </div>
    </article>
  );
});

export interface WorkspaceChoice {
  readonly id: string;
  readonly label: string;
  readonly path?: string;
}

export interface NewStandingTaskCardProps {
  readonly botId: string;
  readonly workspaces?: readonly WorkspaceChoice[];
  readonly onCreate: (input: CreateStandingTaskInput) => Promise<StandingTaskCard>;
  readonly disabled?: boolean;
}

type CadencePreset = CreateStandingTaskInput['cadencePreset'];

const CADENCE_OPTIONS: ReadonlyArray<{
  readonly id: CadencePreset;
  readonly zh: string;
  readonly en: string;
}> = [
  { id: 'hourly', zh: '每小时', en: 'Hourly' },
  { id: 'daily-9', zh: '每天 09:00', en: 'Daily 09:00' },
  { id: 'weekdays-9', zh: '工作日 09:00', en: 'Weekdays 09:00' },
  { id: 'weekly-mon', zh: '每周一 09:00', en: 'Weekly Mon' },
  { id: 'custom-cron', zh: '自定义 Cron', en: 'Custom cron' },
];

export function NewStandingTaskCard({
  botId,
  workspaces = [],
  onCreate,
  disabled = false,
}: NewStandingTaskCardProps) {
  const { locale } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const [modalOpen, setModalOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [cadencePreset, setCadencePreset] = useState<CadencePreset>('daily-9');
  const [cron, setCron] = useState('0 9 * * *');
  const [prompt, setPrompt] = useState('');
  const [workspaceId, setWorkspaceId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const titleInputId = useId();
  const promptInputId = useId();
  const cronInputId = useId();
  const workspaceSelectId = useId();

  const resetForm = () => {
    setTitle('');
    setCadencePreset('daily-9');
    setCron('0 9 * * *');
    setPrompt('');
    setWorkspaceId(workspaces[0]?.id ?? '');
    setError(null);
  };

  const handleOpen = () => {
    if (disabled) return;
    resetForm();
    setModalOpen(true);
  };

  const handleClose = () => {
    if (submitting) return;
    setModalOpen(false);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const cleanTitle = title.trim();
    const cleanPrompt = prompt.trim();
    const cleanCron = cron.trim();

    if (!cleanTitle) {
      setError(zh ? '请输入常驻任务名称。' : 'Enter a task title.');
      return;
    }
    if (!cleanPrompt) {
      setError(zh ? '请输入任务指令。' : 'Enter task instructions.');
      return;
    }
    if (cadencePreset === 'custom-cron' && cleanCron.split(/\s+/u).length < 5) {
      setError(zh ? '请输入有效的 5 段 Cron 表达式（如 0 9 * * 1-5）。' : 'Enter a valid 5-field cron expression (e.g. 0 9 * * 1-5).');
      return;
    }

    setError(null);
    setSubmitting(true);
    try {
      const selectedWs = workspaces.find((w) => w.id === workspaceId);
      await onCreate({
        title: cleanTitle,
        prompt: cleanPrompt,
        cadencePreset,
        ...(cadencePreset === 'custom-cron' ? { cron: cleanCron } : {}),
        ...(selectedWs ? { workspaceId: selectedWs.id, workspacePath: selectedWs.path } : {}),
      });
      setModalOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const modalTitle = zh ? '新建常驻任务' : 'New standing task';
  const NativeModal = resolveNativeModal();

  const modalContent = (
    <form className="dsh-td-create-form" onSubmit={(e) => void handleSubmit(e)} data-new-standing-form={botId}>
      <div className="dsh-td-modal-header" data-dsh-modal-header="">
        <h2 className="dsh-td-modal-title">{modalTitle}</h2>
        <button
          type="button"
          className="dsh-td-icon-btn"
          aria-label={zh ? '关闭' : 'Close'}
          disabled={submitting}
          onClick={handleClose}
        >
          <IconX size={15} />
        </button>
      </div>

      <div className="dsh-td-modal-body dsh-td-create-body">
        <div className="dsh-td-field">
          <label className="dsh-td-field-label" htmlFor={titleInputId}>
            {zh ? '任务名称' : 'Title'}
          </label>
          <input
            id={titleInputId}
            type="text"
            className="dsh-td-input"
            data-modal-autofocus=""
            value={title}
            maxLength={120}
            placeholder={zh ? '例如：每日 PR 与构建巡检' : 'e.g. Daily PR & build check'}
            disabled={submitting}
            onChange={(e) => {
              setTitle(e.target.value);
              if (error) setError(null);
            }}
          />
        </div>

        <div className="dsh-td-field">
          <span className="dsh-td-field-label">{zh ? '运行频率' : 'Cadence'}</span>
          <div className="dsh-td-preset-row" role="radiogroup" aria-label={zh ? '运行频率预设' : 'Cadence presets'}>
            {CADENCE_OPTIONS.map((opt) => {
              const selected = cadencePreset === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className={`dsh-td-preset-pill${selected ? ' dsh-td-preset-pill-active' : ''}`}
                  disabled={submitting}
                  onClick={() => {
                    setCadencePreset(opt.id);
                    if (error) setError(null);
                  }}
                >
                  {zh ? opt.zh : opt.en}
                </button>
              );
            })}
          </div>
          {cadencePreset === 'custom-cron' && (
            <input
              id={cronInputId}
              type="text"
              className="dsh-td-input dsh-td-input-mono"
              value={cron}
              placeholder="0 9 * * 1-5"
              aria-label={zh ? 'Cron 表达式' : 'Cron expression'}
              disabled={submitting}
              onChange={(e) => {
                setCron(e.target.value);
                if (error) setError(null);
              }}
            />
          )}
        </div>

        <div className="dsh-td-field">
          <label className="dsh-td-field-label" htmlFor={promptInputId}>
            {zh ? '执行指令' : 'Instructions'}
          </label>
          <textarea
            id={promptInputId}
            className="dsh-td-textarea"
            rows={4}
            maxLength={8000}
            value={prompt}
            placeholder={zh
              ? '填写每次定时运行要检查或汇总的内容（定时运行默认只读）…'
              : 'Describe what to inspect or summarize on each run (scheduled runs are read-only)…'}
            disabled={submitting}
            onChange={(e) => {
              setPrompt(e.target.value);
              if (error) setError(null);
            }}
          />
        </div>

        {workspaces.length > 0 && (
          <div className="dsh-td-field">
            <label className="dsh-td-field-label" htmlFor={workspaceSelectId}>
              {zh ? '关联工作区（可选）' : 'Workspace (optional)'}
            </label>
            <select
              id={workspaceSelectId}
              className="dsh-td-select"
              value={workspaceId}
              disabled={submitting}
              onChange={(e) => setWorkspaceId(e.target.value)}
            >
              <option value="">{zh ? '默认使用队友当前工作区' : 'Use teammate default workspace'}</option>
              {workspaces.map((ws) => (
                <option key={ws.id} value={ws.id}>
                  {ws.label}
                </option>
              ))}
            </select>
          </div>
        )}

        {error && (
          <div className="dsh-td-inline-error" role="alert" data-standing-create-error="">
            <IconAlertTriangle size={13} />
            <span>{error}</span>
          </div>
        )}
      </div>

      <div className="dsh-td-modal-footer" data-dsh-modal-footer="">
        <button type="button" className="dsh-td-btn" disabled={submitting} onClick={handleClose}>
          {zh ? '取消' : 'Cancel'}
        </button>
        <button
          type="submit"
          className="dsh-td-btn dsh-td-btn-primary"
          disabled={submitting}
          aria-busy={submitting || undefined}
        >
          {submitting ? <IconSpinner size={12} /> : <IconPlus size={12} />}
          <span>{zh ? '创建常驻任务' : 'Create task'}</span>
        </button>
      </div>
    </form>
  );

  return (
    <>
      <button
        type="button"
        className="dsh-td-card dsh-td-card-new"
        disabled={disabled}
        data-new-standing-trigger=""
        title={zh ? '新建常驻定时任务' : 'Create a standing scheduled task'}
        onClick={handleOpen}
      >
        <span className="dsh-td-card-new-icon" aria-hidden="true">
          <IconPlus size={16} />
        </span>
        <span className="dsh-td-card-new-label">{zh ? '新建常驻' : 'New standing'}</span>
      </button>

      {NativeModal ? (
        <NativeModal
          open={modalOpen}
          onClose={handleClose}
          title={modalTitle}
          headless
          className="dsh-td-modal-shell dsh-td-create-modal"
        >
          {modalContent}
        </NativeModal>
      ) : (
        <ModalDialog
          open={modalOpen}
          onClose={handleClose}
          ariaLabel={modalTitle}
          dialogClassName="dsh-td-modal-fallback dsh-td-create-modal"
          closeDisabled={submitting}
        >
          {modalContent}
        </ModalDialog>
      )}
    </>
  );
}
