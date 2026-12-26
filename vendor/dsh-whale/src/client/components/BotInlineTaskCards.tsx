// Trusted inline task cards in the conversation stream:
// - BotDelegateToolView: `tool.call.toolview` card for `bot_delegate` / `subagent`
//   with live status, workspace/branch, isolated ElapsedTimer, clickable to open BotTaskDetailModal.
// - BotWorktreeReviewCard: Trusted React inline Worktree Diff Review card using
//   Wave 2 CAS RPCs (`bots.taskDeck.work.{diff,merge,discard}`) + ConfirmDialogShell.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { botsStore, useBotById, useBotBySessionId, useBotsLocale, useBotsState } from '../store/bots-store';
import { readOptionalService, useOptionalServicesVersion } from '../store/ctx-service';
import { RPC_METHODS, callBotRpc } from '../store/rpc';
import {
  dispatchOpenBotTaskDetail,
  getTaskDeckClientContext,
  useCachedExternalSnapshot,
  type ExternalSnapshotSource,
  type RunningTaskCard,
  type SessionListSnapshotLike,
  type SessionStatusEntryLike,
  type TaskCardStatus,
  type TaskDeckCtxLike,
  type TaskDeckWorkDiffFile,
  type TaskDeckWorkDiffResult,
} from '../hooks/useBotTaskDeck';
import { ConfirmDialogShell } from './BotConfirmDialogs';
import { ElapsedTimer, formatCompactTokens } from './BotTaskDeckCards';
import {
  IconAlertTriangle,
  IconCheck,
  IconChevronRight,
  IconEye,
  IconFolder,
  IconPlug,
  IconRefresh,
  IconSpinner,
  IconTrash,
  IconUndo,
  IconX,
} from './Icons';

// ---- Trusted Inline Worktree Diff Review Card ----

export interface BotWorktreeReviewCardProps {
  readonly botId: string;
  readonly taskId?: string | null;
  readonly dispatchId?: string | null;
  readonly worktreePath?: string | null;
  readonly repoRoot?: string | null;
  readonly branchName?: string | null;
  readonly baseRef?: string | null;
  readonly targetRef?: string;
  readonly title?: string;
  readonly compact?: boolean;
  readonly autoLoadDiff?: boolean;
  readonly onResolved?: (outcome: 'merged' | 'discarded' | 'returned') => void;
}

function formatDiffFileChip(file: string | TaskDeckWorkDiffFile): string {
  if (typeof file === 'string') return file;
  const stats = [
    typeof file.additions === 'number' ? `+${file.additions}` : '',
    typeof file.deletions === 'number' ? `-${file.deletions}` : '',
  ].filter(Boolean).join(' ');
  return [file.status, file.path, stats].filter(Boolean).join(' ');
}

function shortOid(oid: string | null | undefined): string {
  if (!oid || typeof oid !== 'string') return '';
  const clean = oid.trim();
  return clean.length > 10 ? clean.slice(0, 8) : clean;
}

export function BotWorktreeReviewCard({
  botId,
  taskId,
  dispatchId,
  worktreePath,
  repoRoot,
  branchName,
  baseRef,
  targetRef = 'HEAD',
  title,
  compact = false,
  autoLoadDiff = false,
  onResolved,
}: BotWorktreeReviewCardProps) {
  const { locale } = useBotsLocale();
  const zh = locale === 'zh-CN';

  const [diffOpen, setDiffOpen] = useState(autoLoadDiff);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffData, setDiffData] = useState<TaskDeckWorkDiffResult | null>(null);
  const [busy, setBusy] = useState<'merge' | 'discard' | null>(null);
  const [confirmAction, setConfirmAction] = useState<'merge' | 'discard' | null>(null);
  const [returnOpen, setReturnOpen] = useState(false);
  const [returnReason, setReturnReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [staleDrift, setStaleDrift] = useState(false);
  const [resolvedOutcome, setResolvedOutcome] = useState<'merged' | 'discarded' | 'returned' | null>(null);

  const rpcTarget = useMemo(
    () => ({
      botId,
      ...(taskId ? { taskId } : {}),
      ...(dispatchId ? { dispatchId } : {}),
      ...(worktreePath ? { worktreePath } : {}),
      ...(repoRoot ? { repoRoot } : {}),
      ...(branchName ? { branchName } : {}),
      ...(baseRef ? { baseRef } : {}),
      targetRef,
    }),
    [botId, taskId, dispatchId, worktreePath, repoRoot, branchName, baseRef, targetRef],
  );

  const loadDiff = useCallback(async () => {
    setDiffLoading(true);
    setError(null);
    try {
      const res = await callBotRpc<TaskDeckWorkDiffResult | null>(RPC_METHODS.TASK_DECK_WORK_DIFF, rpcTarget);
      if (!res || res.ok === false) {
        throw new Error(zh ? '无法读取工作树改动，请重试。' : 'Couldn’t read worktree changes. Try again.');
      }
      setDiffData(res);
      setStaleDrift(false);
      setDiffOpen(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
    } finally {
      setDiffLoading(false);
    }
  }, [rpcTarget, zh]);

  useEffect(() => {
    if (autoLoadDiff && !diffData && !diffLoading) {
      void loadDiff();
    }
  }, [autoLoadDiff, diffData, diffLoading, loadDiff]);

  const handleToggleDiff = () => {
    if (diffOpen && diffData) {
      setDiffOpen(false);
      return;
    }
    void loadDiff();
  };

  const handleCasError = (err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    const isDrift = /target_ref_drifted|source_tree_mismatch|merge_conflict|publish_conflict|drift|changed/i.test(message);
    if (isDrift) {
      setStaleDrift(true);
      setError(zh
        ? '目标分支或工作树已变化，请先刷新改动。'
        : 'The target or worktree changed. Refresh the diff first.');
    } else {
      setError(message);
    }
  };

  const executeMerge = async () => {
    if (busy) return;
    setBusy('merge');
    setError(null);
    try {
      let currentDiff = diffData;
      if (!currentDiff) {
        currentDiff = await callBotRpc<TaskDeckWorkDiffResult | null>(RPC_METHODS.TASK_DECK_WORK_DIFF, rpcTarget);
        if (!currentDiff || currentDiff.ok === false) {
          throw new Error(zh ? '合并前无法验证工作树状态，请重试。' : 'Couldn’t verify the worktree state before merging. Try again.');
        }
        setDiffData(currentDiff);
      }
      const res = await callBotRpc<{ ok?: boolean; merged?: boolean } | null>(RPC_METHODS.TASK_DECK_WORK_MERGE, {
        ...rpcTarget,
        ...(currentDiff.candidateOid ? { sourceRef: currentDiff.candidateOid } : {}),
        ...(currentDiff.expectedTargetOid ?? currentDiff.targetOid
          ? { expectedTargetOid: currentDiff.expectedTargetOid ?? currentDiff.targetOid }
          : {}),
        ...(currentDiff.expectedSourceTreeOid ?? currentDiff.treeOid
          ? { expectedSourceTreeOid: currentDiff.expectedSourceTreeOid ?? currentDiff.treeOid }
          : {}),
      });
      if (!res?.ok) {
        throw new Error(zh ? '合入未完成，请重试。' : 'Merge didn’t finish. Try again.');
      }
      setResolvedOutcome('merged');
      botsStore.pushToast({ message: zh ? '已合入工作树改动' : 'Worktree changes merged', tone: 'success' });
      onResolved?.('merged');
      void botsStore.refresh();
    } catch (err) {
      handleCasError(err);
    } finally {
      setBusy(null);
    }
  };

  const executeDiscard = async () => {
    if (busy) return;
    setBusy('discard');
    setError(null);
    try {
      const expectedTree = diffData?.expectedSourceTreeOid ?? diffData?.treeOid ?? undefined;
      const res = await callBotRpc<{ ok?: boolean; discarded?: boolean } | null>(RPC_METHODS.TASK_DECK_WORK_DISCARD, {
        ...rpcTarget,
        ...(expectedTree ? { expectedSourceTreeOid: expectedTree } : {}),
      });
      if (!res?.ok) {
        throw new Error(zh ? '无法放弃改动，请重试。' : 'Couldn’t discard the changes. Try again.');
      }
      setResolvedOutcome('discarded');
      botsStore.pushToast({ message: zh ? '已放弃隔离工作树改动' : 'Worktree changes discarded', tone: 'info' });
      onResolved?.('discarded');
      void botsStore.refresh();
    } catch (err) {
      handleCasError(err);
    } finally {
      setBusy(null);
    }
  };

  const handleReturnRevision = () => {
    const clean = returnReason.trim();
    if (!clean) return;
    const branchRef = diffData?.branch ?? diffData?.branchName ?? branchName ?? taskId ?? '';
    const promptText = zh
      ? `请基于工作树改动（${branchRef || '当前子任务'}）继续修改补充：${clean}`
      : `Revise the worktree changes (${branchRef || 'current task'}): ${clean}`;
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('dsh-bots:prefill-chat-draft', {
        detail: { botId, text: promptText },
      }));
    }
    setReturnOpen(false);
    setReturnReason('');
    setResolvedOutcome('returned');
    botsStore.pushToast({
      message: zh ? '补充意见已填入输入框，请发送。' : 'Revision note placed in composer. Send it when ready.',
      tone: 'info',
    });
    onResolved?.('returned');
  };

  const effectiveBranch = diffData?.branch ?? diffData?.branchName ?? branchName;
  const files = diffData?.files ?? [];
  const preview = diffData?.mergePreview;
  const previewClean = !staleDrift && typeof preview === 'object' && preview !== null ? preview.clean : undefined;
  const conflictFiles = typeof preview === 'object' && preview !== null
    ? (preview.conflictFiles ?? preview.conflicts ?? [])
    : [];
  const previewSummary = typeof preview === 'string'
    ? preview
    : (typeof preview === 'object' && preview !== null ? preview.summary : null);
  const pending = busy !== null || diffLoading;

  if (resolvedOutcome) {
    return (
      <div
        className={`dsh-td-worktree-card dsh-td-worktree-resolved${compact ? ' dsh-td-worktree-compact' : ''}`}
        data-bot-worktree-review={taskId ?? dispatchId ?? worktreePath ?? 'resolved'}
        data-outcome={resolvedOutcome}
        role="status"
      >
        <IconCheck size={14} />
        <span>
          {resolvedOutcome === 'merged'
            ? (zh ? '改动已合入目标分支并清理工作树。' : 'Changes merged into the target branch and worktree cleaned up.')
            : resolvedOutcome === 'discarded'
              ? (zh ? '已放弃隔离工作树改动。' : 'Isolated worktree changes discarded.')
              : (zh ? '补充意见已填入输入框。' : 'Revision note placed in composer.')}
        </span>
      </div>
    );
  }

  return (
    <div
      className={`dsh-td-worktree-card${compact ? ' dsh-td-worktree-compact' : ''}`}
      data-bot-worktree-review={taskId ?? dispatchId ?? worktreePath ?? 'active'}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="dsh-td-worktree-head">
        <div className="dsh-td-worktree-meta">
          <strong className="dsh-td-worktree-title">
            {title || (zh ? '工作树代码改动审阅' : 'Worktree diff review')}
          </strong>
          {effectiveBranch && (
            <code className="dsh-td-code-chip" title={effectiveBranch}>
              {effectiveBranch}
            </code>
          )}
          {diffData?.targetOid && (
            <span className="dsh-td-muted-text">
              → {targetRef} ({shortOid(diffData.targetOid)})
            </span>
          )}
        </div>
        {diffData && (
          <div className="dsh-td-worktree-badges">
            <span className="dsh-td-chip">
              {zh ? `${files.length} 个文件` : `${files.length} ${files.length === 1 ? 'file' : 'files'}`}
            </span>
            {previewClean === true && (
              <span className="dsh-td-chip dsh-td-chip-success">
                {zh ? '无冲突' : 'Clean merge'}
              </span>
            )}
            {previewClean === false && (
              <span className="dsh-td-chip dsh-td-chip-danger">
                {zh ? `存在冲突 (${conflictFiles.length || 1})` : `Conflicts (${conflictFiles.length || 1})`}
              </span>
            )}
          </div>
        )}
      </div>

      <div className="dsh-td-worktree-actions">
        <button
          type="button"
          className="dsh-td-btn dsh-td-btn-sm"
          disabled={pending}
          aria-expanded={diffOpen}
          data-worktree-action="diff"
          onClick={handleToggleDiff}
        >
          {diffLoading ? <IconSpinner size={12} /> : <IconEye size={12} />}
          <span>
            {diffLoading
              ? (zh ? '加载改动…' : 'Loading…')
              : diffOpen
                ? (zh ? '收起改动' : 'Hide diff')
                : (zh ? '查看改动' : 'View diff')}
          </span>
        </button>

        {staleDrift && (
          <button
            type="button"
            className="dsh-td-btn dsh-td-btn-sm"
            disabled={pending}
            data-worktree-action="refresh"
            onClick={() => void loadDiff()}
          >
            <IconRefresh size={12} />
            <span>{zh ? '重新检查' : 'Re-inspect'}</span>
          </button>
        )}

        <button
          type="button"
          className="dsh-td-btn dsh-td-btn-sm dsh-td-btn-primary"
          disabled={pending || staleDrift || previewClean === false}
          aria-busy={busy === 'merge' || undefined}
          data-worktree-action="merge"
          onClick={() => setConfirmAction('merge')}
        >
          {busy === 'merge' ? <IconSpinner size={12} /> : <IconCheck size={12} />}
          <span>{busy === 'merge' ? (zh ? '合入中…' : 'Merging…') : (zh ? '批准合入' : 'Approve & merge')}</span>
        </button>

        <button
          type="button"
          className="dsh-td-btn dsh-td-btn-sm"
          disabled={pending}
          aria-expanded={returnOpen}
          data-worktree-action="return"
          onClick={() => setReturnOpen((prev) => !prev)}
        >
          <IconUndo size={12} />
          <span>{zh ? '退回补充' : 'Request revision'}</span>
        </button>

        <button
          type="button"
          className="dsh-td-btn dsh-td-btn-sm dsh-td-btn-danger"
          disabled={pending || staleDrift}
          aria-busy={busy === 'discard' || undefined}
          data-worktree-action="discard"
          onClick={() => setConfirmAction('discard')}
        >
          {busy === 'discard' ? <IconSpinner size={12} /> : <IconTrash size={12} />}
          <span>{zh ? '放弃改动' : 'Discard'}</span>
        </button>
      </div>

      {returnOpen && (
        <div className="dsh-td-worktree-return">
          <textarea
            className="dsh-td-textarea"
            rows={2}
            maxLength={4000}
            value={returnReason}
            aria-label={zh ? '补充修改说明' : 'Revision feedback'}
            placeholder={zh ? '说明需要继续调整或补充的地方…' : 'Describe what should be revised…'}
            onChange={(e) => setReturnReason(e.target.value)}
          />
          <div className="dsh-td-worktree-return-foot">
            <button
              type="button"
              className="dsh-td-btn dsh-td-btn-sm"
              onClick={() => setReturnOpen(false)}
            >
              {zh ? '取消' : 'Cancel'}
            </button>
            <button
              type="button"
              className="dsh-td-btn dsh-td-btn-sm dsh-td-btn-primary"
              disabled={!returnReason.trim()}
              onClick={handleReturnRevision}
            >
              {zh ? '填入输入框' : 'Send to composer'}
            </button>
          </div>
        </div>
      )}

      {error && (
        <div className="dsh-td-inline-error" role="alert">
          <IconAlertTriangle size={13} />
          <span>{error}</span>
        </div>
      )}

      {diffOpen && diffData && (
        <div className="dsh-td-diff-box">
          {previewSummary && <p className="dsh-td-muted-text">{previewSummary}</p>}
          {files.length > 0 && (
            <div className="dsh-td-diff-files">
              {files.map((file, idx) => {
                const label = formatDiffFileChip(file);
                return (
                  <span key={`wt-file-${idx}`} className="dsh-td-code-chip" title={label}>
                    {label}
                  </span>
                );
              })}
            </div>
          )}
          <pre className="dsh-td-diff-pre">
            {diffData.diff && diffData.diff.trim()
              ? diffData.diff
              : (zh ? '暂无可展示的文本差异。' : 'No textual diff changes.')}
          </pre>
        </div>
      )}

      <ConfirmDialogShell
        open={confirmAction === 'merge'}
        busy={busy === 'merge'}
        title={zh ? '合入工作树改动？' : 'Merge worktree changes?'}
        description={zh
          ? `将把${effectiveBranch ? `分支 ${effectiveBranch}` : '隔离工作树'}的改动合入 ${targetRef}，完成后清理临时工作树。`
          : `Merges changes from ${effectiveBranch || 'the isolated worktree'} into ${targetRef}, then cleans up the temporary worktree.`}
        confirmLabel={zh ? '确认合入' : 'Merge changes'}
        onCancel={() => { if (!busy) setConfirmAction(null); }}
        onConfirm={() => {
          setConfirmAction(null);
          void executeMerge();
        }}
      />

      <ConfirmDialogShell
        open={confirmAction === 'discard'}
        danger
        busy={busy === 'discard'}
        title={zh ? '放弃工作树中的全部改动？' : 'Discard all worktree changes?'}
        description={zh
          ? '将永久删除工作树中未合入的改动，无法恢复。如需继续修改，请改用「退回补充」。'
          : 'Permanently deletes unmerged changes in this worktree. This can’t be undone. To keep iterating, use Request revision instead.'}
        confirmLabel={zh ? '放弃改动' : 'Discard changes'}
        onCancel={() => { if (!busy) setConfirmAction(null); }}
        onConfirm={() => {
          setConfirmAction(null);
          void executeDiscard();
        }}
      />
    </div>
  );
}

// ---- Inline Tool View Card for `bot_delegate` / `subagent` ----

export interface BotDelegateToolViewProps {
  readonly phase?: 'preparing' | 'start' | 'result';
  readonly callId?: string;
  readonly toolName?: string;
  readonly block?: Record<string, unknown>;
  readonly cwd?: string;
  readonly sessionId?: string;
  readonly botId?: string;
  readonly ctx?: TaskDeckCtxLike | null;
}

interface ParsedDelegateArgs {
  readonly description?: string;
  readonly prompt?: string;
  readonly workspace?: string;
  readonly mode?: string;
  readonly isolation?: string;
  readonly target?: string;
}

interface ParsedDelegateResult {
  readonly ok?: boolean;
  readonly kind?: string;
  readonly target?: string;
  readonly childId?: string;
  readonly dispatchId?: string;
  readonly executionId?: string;
  readonly name?: string;
  readonly description?: string;
  readonly workspace?: string;
  readonly effectiveCwd?: string;
  readonly mode?: string;
  readonly isolation?: string;
  readonly worktree?: {
    readonly path?: string;
    readonly branch?: string;
    readonly repoRoot?: string;
    readonly baseCommit?: string;
    readonly status?: string;
  } | null;
}

function safeJsonParse(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function extractToolArgs(block: Record<string, unknown> | undefined): ParsedDelegateArgs {
  if (!block) return {};
  const callObj = (block.call && typeof block.call === 'object') ? (block.call as Record<string, unknown>) : null;
  const rawArgs = block.argsRaw ?? callObj?.argsRaw;
  const parsedFromRaw = safeJsonParse(rawArgs);
  if (parsedFromRaw) {
    return {
      description: typeof parsedFromRaw.description === 'string' ? parsedFromRaw.description : undefined,
      prompt: typeof parsedFromRaw.prompt === 'string' ? parsedFromRaw.prompt : undefined,
      workspace: typeof parsedFromRaw.workspace === 'string' ? parsedFromRaw.workspace : undefined,
      mode: typeof parsedFromRaw.mode === 'string' ? parsedFromRaw.mode : undefined,
      isolation: typeof parsedFromRaw.isolation === 'string' ? parsedFromRaw.isolation : undefined,
      target: typeof parsedFromRaw.target === 'string' ? parsedFromRaw.target : undefined,
    };
  }
  const toolArgs = block.args as { text?: (k: string) => string | undefined } | undefined;
  if (toolArgs && typeof toolArgs.text === 'function') {
    return {
      description: toolArgs.text('description'),
      prompt: toolArgs.text('prompt'),
      workspace: toolArgs.text('workspace'),
      mode: toolArgs.text('mode'),
      isolation: toolArgs.text('isolation'),
      target: toolArgs.text('target'),
    };
  }
  return {};
}

function extractResultText(block: Record<string, unknown> | undefined): string {
  if (!block) return '';
  const direct = block.result ?? block.output ?? block.content;
  if (typeof direct === 'string') return direct;
  if (Array.isArray(direct)) {
    return direct
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          const rec = part as Record<string, unknown>;
          if (typeof rec.text === 'string') return rec.text;
          if (typeof rec.detail === 'string') return rec.detail;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (direct && typeof direct === 'object') {
    const rec = direct as Record<string, unknown>;
    if (typeof rec.detail === 'string') return rec.detail;
    if (typeof rec.text === 'string') return rec.text;
    try {
      return JSON.stringify(direct);
    } catch {
      return '';
    }
  }
  return '';
}

function basenameQuick(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.replace(/[/\\]+$/u, '');
  if (!trimmed) return null;
  const parts = trimmed.split(/[/\\]/u);
  return parts[parts.length - 1] || trimmed;
}

export function BotDelegateToolView({
  phase,
  callId,
  toolName = 'bot_delegate',
  block,
  cwd,
  sessionId,
  botId: explicitBotId,
  ctx,
}: BotDelegateToolViewProps) {
  const { locale } = useBotsLocale();
  const zh = locale === 'zh-CN';
  useOptionalServicesVersion();
  const effectiveCtx = ctx ?? getTaskDeckClientContext();
  const botFromProp = useBotById(explicitBotId);
  const botFromSession = useBotBySessionId(sessionId);
  const activeBotId = botsStore.getState().activeBotId;
  const resolvedBotId = botFromProp?.id ?? botFromSession?.id ?? explicitBotId ?? activeBotId ?? '';

  const sessionsService = readOptionalService<TaskDeckCtxLike['sessions']>(effectiveCtx, 'sessions');
  const sessionStatusSource = readOptionalService<
    ExternalSnapshotSource<ReadonlyMap<string, SessionStatusEntryLike>>
  >(effectiveCtx, 'uiSession.sessionStatus');

  const sessionList: SessionListSnapshotLike | undefined = useCachedExternalSnapshot(sessionsService?.list);

  const statusMap: ReadonlyMap<string, SessionStatusEntryLike> | undefined = useCachedExternalSnapshot(
    sessionStatusSource,
  );

  const args = useMemo(() => extractToolArgs(block), [block]);
  const isSettledToolCall = phase === 'result' || Boolean(block && 'kind' in block);
  const resultText = useMemo(() => (isSettledToolCall ? extractResultText(block) : ''), [block, isSettledToolCall]);
  const parsedResult = useMemo<ParsedDelegateResult>(() => {
    const parsed = safeJsonParse(resultText);
    return (parsed ?? {}) as ParsedDelegateResult;
  }, [resultText]);

  const [reviewExpanded, setReviewExpanded] = useState(false);

  const childId = parsedResult.childId || parsedResult.dispatchId || parsedResult.executionId || callId || '';
  // Durable subagent rows surface in the chats worker projection (same source
  // as the sidebar), so inline cards share one state truth with the sidebar:
  // needs-you and interrupted-after-restart are invisible to the live session
  // status map because the child session is cold or settled.
  const workerRow = useBotsState((state) => {
    if (!childId || !resolvedBotId) return undefined;
    const chats = state.chatsByBot?.[resolvedBotId]?.chats;
    if (!Array.isArray(chats)) return undefined;
    for (const chat of chats) {
      for (const pool of [chat.running, chat.finished]) {
        if (!Array.isArray(pool)) continue;
        const hit = pool.find((w) => w && (w.sessionId === childId || w.id === childId || w.dispatchId === childId));
        if (hit) return hit;
      }
    }
    return undefined;
  });
  const liveSummary = childId ? sessionList?.byId?.[childId] : undefined;
  const liveProj = childId ? sessionList?.projectionsBySession?.[childId]?.values : undefined;
  const liveStatus = childId ? statusMap?.get(childId) : undefined;
  const timing = liveProj?.subagentTiming ?? liveSummary?.projectionValues?.subagentTiming;
  const usage = liveProj?.tokenUsage ?? liveSummary?.projectionValues?.tokenUsage;

  const blockIsError = isSettledToolCall && (
    Boolean(block?.isError)
    || Boolean(block?.error)
    || parsedResult.ok === false
  );
  const blockStopped = isSettledToolCall && (
    (block?.error as Record<string, unknown> | undefined)?.code === 'interrupted'
    || ((block?.meta as Record<string, unknown> | undefined)?.stopped === true)
  );

  const worktreePath = parsedResult.worktree?.path || null;
  const branch = parsedResult.worktree?.branch || null;
  const repoRoot = parsedResult.worktree?.repoRoot || null;
  const hasWorktree = Boolean(worktreePath || parsedResult.isolation === 'worktree' || args.isolation === 'worktree');

  let status: TaskCardStatus;
  if (liveStatus?.pendingInteraction) {
    status = 'waiting_approval';
  } else if (workerRow?.state === 'needs-you') {
    status = 'needs_you';
  } else if (workerRow?.state === 'unreachable') {
    status = 'interrupted';
  } else if (!isSettledToolCall || liveStatus?.running || liveSummary?.running || workerRow?.state === 'running' || workerRow?.state === 'working') {
    status = 'running';
  } else if (blockStopped) {
    status = 'stopped';
  } else if (blockIsError || liveStatus?.completionFailed || workerRow?.state === 'failed') {
    status = 'failed';
  } else if (hasWorktree && worktreePath && parsedResult.worktree?.status !== 'cleaned') {
    status = 'review_ready';
  } else {
    status = 'completed';
  }

  const title = parsedResult.description
    || args.description
    || liveSummary?.displayTitle
    || liveSummary?.title
    || (toolName === 'subagent' ? (zh ? '委派子智能体' : 'Subagent task') : (zh ? '委派子智能体' : 'Subagent task'));

  const workspacePath = parsedResult.workspace || args.workspace || liveSummary?.cwd || cwd || null;
  const workspaceLabel = basenameQuick(workspacePath);
  const modeLabel = parsedResult.mode || args.mode || null;
  const isLive = status === 'running' || status === 'waiting_approval';

  const totalTokens = usage
    ? (typeof usage.totalTokens === 'number'
      ? usage.totalTokens
      : (usage.uncachedInputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0))
    : null;
  const tokenText = formatCompactTokens(totalTokens);

  const liveStep = liveStatus?.pendingInteraction
    ? String(liveStatus.pendingInteraction.summary ?? liveStatus.pendingInteraction.title ?? (zh ? '等待审批' : 'Needs approval'))
    : blockIsError && resultText
      ? resultText.slice(0, 140)
      : status === 'running'
            ? (zh ? '子智能体正在执行…' : 'Subagent running…')
            : status === 'review_ready'
              ? (zh ? '工作树改动待审阅' : 'Worktree changes ready for review')
              : status === 'completed'
                ? (zh ? '已完成 · 点击查看详情' : 'Completed · View details')
                : status === 'stopped'
                  ? (zh ? '已停止' : 'Stopped')
                  : null;

  const handleOpenDetail = () => {
    if (!childId && !resolvedBotId) return;
    const initialCard: RunningTaskCard = {
      id: childId || callId || title,
      botId: resolvedBotId,
      parentSessionId: sessionId ?? null,
      childSessionId: parsedResult.childId ?? (parsedResult.kind === 'local' ? childId : null),
      dispatchId: parsedResult.dispatchId ?? null,
      callId: callId ?? null,
      title,
      status,
      stepSummary: liveStep,
      workspaceLabel,
      workspacePath,
      branch,
      worktreePath,
      repoRoot,
      reviewReady: status === 'review_ready',
      hasChanges: status === 'review_ready',
      startedAt: timing?.active?.since ?? liveSummary?.createdAt ?? null,
      settledMs: timing?.settledMs ?? 0,
      activeSince: isLive ? (timing?.active?.since ?? Date.now()) : null,
      endedAt: !isLive ? (timing?.lastTurnEndedAt ?? liveSummary?.updatedAt ?? null) : null,
      updatedAt: liveSummary?.updatedAt ?? null,
      totalTokens,
      kind: parsedResult.kind === 'remote' || parsedResult.kind === 'acp' ? 'remote-execution' : 'subagent',
      mode: modeLabel ?? undefined,
      waitingApproval: status === 'waiting_approval',
      approvalSummary: status === 'waiting_approval' ? liveStep : null,
      errorMessage: status === 'failed' ? liveStep : null,
      subagentCount: 0,
    };
    dispatchOpenBotTaskDetail({
      kind: 'task',
      taskId: initialCard.id,
      botId: resolvedBotId,
      sessionId: sessionId ?? null,
      initialCard,
    });
  };

  return (
    <div
      className="dsh-td-inline-wrap"
      data-bot-delegate-card={childId || callId || 'delegate'}
      data-tool-call-id={callId}
      data-status={status}
    >
      <div className="dsh-td-inline-card">
        <div className="dsh-td-inline-main">
          <button
            type="button"
            className="dsh-td-inline-trigger"
            title={title}
            onClick={handleOpenDetail}
          >
            {status === 'needs_you' || status === 'interrupted' ? (
              <span
                className={`dsh-td-inline-dot dsh-td-inline-dot-${status}`}
                role="img"
                aria-label={status === 'needs_you' ? (zh ? '需要你决定' : 'Needs you') : (zh ? '已中断' : 'Interrupted')}
                title={status === 'needs_you' ? (zh ? '需要你决定' : 'Needs you') : (zh ? '已中断' : 'Interrupted')}
              >
                {status === 'needs_you' ? <IconAlertTriangle size={12} /> : <IconPlug size={12} />}
              </span>
            ) : (
              <span className={`dsh-td-inline-dot dsh-td-inline-dot-${status}`} aria-hidden="true" />
            )}
            <span className="dsh-td-inline-title">{title}</span>
          </button>

          <div className="dsh-td-inline-meta">
            {workspaceLabel && (
              <span className="dsh-td-inline-chip" title={workspacePath ?? workspaceLabel}>
                <IconFolder size={11} />
                <span className="dsh-td-ellipsis">{workspaceLabel}</span>
              </span>
            )}
            {branch && (
              <code className="dsh-td-code-chip" title={branch}>
                {branch}
              </code>
            )}
            {modeLabel === 'read-only' && (
              <span className="dsh-td-inline-chip">{zh ? '只读' : 'Read-only'}</span>
            )}
            {liveStep && (
              <span className="dsh-td-inline-step" title={liveStep}>
                {liveStep}
              </span>
            )}
          </div>
        </div>

        <div className="dsh-td-inline-trailing" onClick={(e) => e.stopPropagation()}>
          {tokenText && <span className="dsh-td-card-tokens">{tokenText}</span>}
          <ElapsedTimer
            startedAt={timing?.active?.since ?? liveSummary?.createdAt ?? null}
            settledMs={timing?.settledMs ?? 0}
            activeSince={isLive ? (timing?.active?.since ?? Date.now()) : null}
            endedAt={!isLive ? (timing?.lastTurnEndedAt ?? liveSummary?.updatedAt ?? null) : null}
            running={isLive}
          />
          {status === 'review_ready' && worktreePath && resolvedBotId && (
            <button
              type="button"
              className="dsh-td-card-action dsh-td-card-action-accent"
              aria-expanded={reviewExpanded}
              onClick={(e) => {
                e.stopPropagation();
                setReviewExpanded((prev) => !prev);
              }}
            >
              {reviewExpanded ? (zh ? '收起审阅' : 'Hide review') : (zh ? '审阅 →' : 'Review →')}
            </button>
          )}
          <span className="dsh-td-inline-chevron" aria-hidden="true">
            <IconChevronRight size={14} />
          </span>
        </div>
      </div>

      {reviewExpanded && worktreePath && resolvedBotId && (
        <BotWorktreeReviewCard
          botId={resolvedBotId}
          taskId={childId || undefined}
          dispatchId={parsedResult.dispatchId}
          worktreePath={worktreePath}
          repoRoot={repoRoot}
          branchName={branch}
          baseRef={parsedResult.worktree?.baseCommit}
          title={title}
          compact
          autoLoadDiff
        />
      )}
    </div>
  );
}
