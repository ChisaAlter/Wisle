// Work Item `review` Diff / Safe CAS Merge / Discard panel and cross-machine `[parked]` badge.

import { useState } from 'react';
import { botsStore, useBotsLocale } from '../store/bots-store';
import {
  workDiff,
  workDiscard,
  workMerge,
  type BotWorkDiffFile,
  type BotWorkDiffResult,
} from '../store/rpc';
import {
  IconAlertTriangle,
  IconCheck,
  IconEye,
  IconTrash,
} from './Icons';

export interface WorkItemReviewSummary {
  reviewUid?: string;
  phase?: string;
  candidateOid?: string | null;
  candidateDigest?: string | null;
  targetKey?: string | null;
  expectedOid?: string | null;
  targetRef?: string | null;
  repoPath?: string | null;
  worktreePath?: string | null;
  branchName?: string | null;
  dispatchId?: string | null;
  summary?: string | null;
}

export interface WorkReviewLinkLike {
  kind?: string;
  ref?: string;
  label?: string;
  url?: string;
  state?: string;
}

export interface WorkReviewItemLike {
  uid: string;
  title?: string;
  status: string;
  parkedReason?: string | null;
  parkedDeadline?: number | null;
  dispatchId?: string | null;
  repoPath?: string | null;
  worktreePath?: string | null;
  branchName?: string | null;
  baseRef?: string | null;
  targetRef?: string | null;
  reviewUid?: string | null;
  activeReview?: WorkItemReviewSummary | null;
  reviews?: WorkItemReviewSummary[];
  links?: WorkReviewLinkLike[];
}

export interface BotParkedBadgeProps {
  reason?: string | null;
  deadline?: number | null;
  showReason?: boolean;
}

function formatParkedReasonLabel(reason: string, zh: boolean): string {
  const clean = reason.trim();
  if (clean === 'node_offline') {
    return zh ? '目标节点离线 (node_offline)' : 'Target node offline (node_offline)';
  }
  if (clean === 'node_offline_during_verify') {
    return zh ? '验证期间节点离线 (node_offline_during_verify)' : 'Node offline during verify';
  }
  if (clean === 'park_deadline_exceeded') {
    return zh ? '泊车超时 (park_deadline_exceeded)' : 'Park deadline exceeded';
  }
  return clean;
}

export function BotParkedBadge({ reason, deadline, showReason = true }: BotParkedBadgeProps) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const cleanReason = typeof reason === 'string' && reason.trim() ? reason.trim() : '';
  const friendly = cleanReason ? formatParkedReasonLabel(cleanReason, zh) : '';
  const deadlineText = typeof deadline === 'number' && Number.isFinite(deadline) && deadline > 0
    ? new Date(deadline).toLocaleString(locale)
    : '';
  const tooltip = [
    friendly ? tr('bots.work.parkedReason', `Reason: ${friendly}`, { reason: friendly }) : '',
    deadlineText ? (zh ? `超时截止：${deadlineText}` : `Deadline: ${deadlineText}`) : '',
  ].filter(Boolean).join(' · ');

  return (
    <>
      <span
        className="dsh-bots-badge dsh-bots-badge-parked"
        data-dsh-bots-parked-badge=""
        title={tooltip || undefined}
      >
        {tr('bots.work.parkedBadge', zh ? '[已泊车]' : '[Parked]')}
      </span>
      {showReason && friendly && (
        <span
          className="dsh-bots-muted dsh-bots-ellipsis dsh-bots-parked-reason"
          data-dsh-bots-parked-reason=""
          title={tooltip || friendly}
        >
          {tr('bots.work.parkedReason', `Reason: ${friendly}`, { reason: friendly })}
        </span>
      )}
    </>
  );
}

function splitTargetKey(targetKey: string | null | undefined): { repoPath?: string; targetRef?: string } {
  if (typeof targetKey !== 'string') return {};
  const idx = targetKey.indexOf('::');
  if (idx <= 0) return {};
  const repoPath = targetKey.slice(0, idx).trim();
  const targetRef = targetKey.slice(idx + 2).trim();
  return {
    ...(repoPath ? { repoPath } : {}),
    ...(targetRef ? { targetRef } : {}),
  };
}

function parseTreeOidFromDigest(digest: string | null | undefined): string | undefined {
  if (typeof digest !== 'string') return undefined;
  const clean = digest.trim();
  if (clean.startsWith('git-tree:')) return clean.slice('git-tree:'.length).trim() || undefined;
  if (/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(clean)) return clean;
  return undefined;
}

function shortOid(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  const clean = value.trim();
  return clean.length > 10 ? clean.slice(0, 8) : clean;
}

function pickActiveReview(
  item: WorkReviewItemLike,
  reviews?: WorkItemReviewSummary[],
): WorkItemReviewSummary | null {
  if (item.activeReview) return item.activeReview;
  const pool = Array.isArray(reviews) && reviews.length > 0
    ? reviews
    : (Array.isArray(item.reviews) ? item.reviews : []);
  if (pool.length === 0) return null;
  return pool.find((r) => ['pending', 'verifying', 'approved', 'publishing'].includes(String(r.phase ?? '')))
    ?? pool[0]
    ?? null;
}

function resolveWorkTargetParams(
  item: WorkReviewItemLike,
  activeReview: WorkItemReviewSummary | null,
  diffResult: BotWorkDiffResult | null,
) {
  const fromTargetKey = splitTargetKey(activeReview?.targetKey);
  const dispatchLink = (item.links ?? []).find((l) => l.kind === 'dispatch' && typeof l.ref === 'string' && l.ref.trim());
  const dispatchId = item.dispatchId || activeReview?.dispatchId || diffResult?.dispatchId || dispatchLink?.ref?.trim() || undefined;
  const repoPath = item.repoPath || activeReview?.repoPath || fromTargetKey.repoPath || undefined;
  const worktreePath = item.worktreePath || activeReview?.worktreePath || undefined;
  const branchName = item.branchName || activeReview?.branchName || diffResult?.branchName || undefined;
  const baseRef = item.baseRef || diffResult?.baseRef || undefined;
  const targetRef = item.targetRef || activeReview?.targetRef || fromTargetKey.targetRef || diffResult?.targetRef || undefined;
  const reviewUid = item.reviewUid || activeReview?.reviewUid || undefined;
  const sourceRef = activeReview?.candidateOid || diffResult?.candidateOid || branchName || undefined;
  const expectedSourceTreeOid = diffResult?.treeOid || parseTreeOidFromDigest(activeReview?.candidateDigest) || undefined;
  const expectedTargetOid = activeReview?.expectedOid || diffResult?.targetOid || undefined;
  const candidateDigest = activeReview?.candidateDigest || undefined;
  return {
    dispatchId,
    repoPath,
    worktreePath,
    branchName,
    baseRef,
    targetRef,
    reviewUid,
    sourceRef,
    expectedSourceTreeOid,
    expectedTargetOid,
    candidateDigest,
  };
}

function formatDiffFileLabel(file: string | BotWorkDiffFile): string {
  if (typeof file === 'string') return file;
  const stats = [
    typeof file.additions === 'number' ? `+${file.additions}` : '',
    typeof file.deletions === 'number' ? `-${file.deletions}` : '',
  ].filter(Boolean).join(' ');
  return [file.status, file.path, stats].filter(Boolean).join(' ');
}

export interface BotWorkReviewPanelProps {
  botId: string;
  item: WorkReviewItemLike;
  reviews?: WorkItemReviewSummary[];
  compact?: boolean;
  onMutated?: () => void;
}

export function BotWorkReviewPanel({
  botId,
  item,
  reviews,
  compact = false,
  onMutated,
}: BotWorkReviewPanelProps) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const [diffOpen, setDiffOpen] = useState(false);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffResult, setDiffResult] = useState<BotWorkDiffResult | null>(null);
  const [actionBusy, setActionBusy] = useState<'merge' | 'discard' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const activeReview = pickActiveReview(item, reviews);
  const target = resolveWorkTargetParams(item, activeReview, diffResult);

  const handleToggleDiff = async () => {
    if (diffOpen && diffResult) {
      setDiffOpen(false);
      return;
    }
    setDiffOpen(true);
    setDiffLoading(true);
    setError(null);
    try {
      const res = await workDiff({
        botId,
        itemUid: item.uid,
        ...(target.dispatchId ? { dispatchId: target.dispatchId } : {}),
        ...(target.repoPath ? { repoPath: target.repoPath } : {}),
        ...(target.worktreePath ? { worktreePath: target.worktreePath } : {}),
        ...(target.baseRef ? { baseRef: target.baseRef } : {}),
        ...(target.targetRef ? { targetRef: target.targetRef } : {}),
      });
      setDiffResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDiffLoading(false);
    }
  };

  const handleMerge = async () => {
    if (actionBusy) return;
    setActionBusy('merge');
    setError(null);
    try {
      await workMerge({
        botId,
        itemUid: item.uid,
        ...(target.reviewUid ? { reviewUid: target.reviewUid } : {}),
        ...(target.dispatchId ? { dispatchId: target.dispatchId } : {}),
        ...(target.repoPath ? { repoPath: target.repoPath } : {}),
        ...(target.worktreePath ? { worktreePath: target.worktreePath } : {}),
        ...(target.sourceRef ? { sourceRef: target.sourceRef } : {}),
        ...(target.targetRef ? { targetRef: target.targetRef } : {}),
        ...(target.expectedSourceTreeOid ? { expectedSourceTreeOid: target.expectedSourceTreeOid } : {}),
        ...(target.expectedTargetOid ? { expectedTargetOid: target.expectedTargetOid } : {}),
        ...(target.candidateDigest ? { candidateDigest: target.candidateDigest } : {}),
      });
      botsStore.pushToast({
        message: tr('bots.work.mergedToast', zh ? '已安全合入改动' : 'Changes merged cleanly'),
        tone: 'success',
      });
      onMutated?.();
      void botsStore.refresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      botsStore.pushToast({ message: msg, tone: 'error' });
    } finally {
      setActionBusy(null);
    }
  };

  const handleDiscard = async () => {
    if (actionBusy) return;
    setActionBusy('discard');
    setError(null);
    try {
      await workDiscard({
        botId,
        itemUid: item.uid,
        ...(target.reviewUid ? { reviewUid: target.reviewUid } : {}),
        ...(target.dispatchId ? { dispatchId: target.dispatchId } : {}),
        ...(target.repoPath ? { repoPath: target.repoPath } : {}),
        ...(target.worktreePath ? { worktreePath: target.worktreePath } : {}),
        ...(target.branchName ? { branchName: target.branchName } : {}),
      });
      setDiffOpen(false);
      setDiffResult(null);
      botsStore.pushToast({
        message: tr('bots.work.discardedToast', zh ? '已放弃改动并回收工作树' : 'Changes discarded'),
        tone: 'info',
      });
      onMutated?.();
      void botsStore.refresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      botsStore.pushToast({ message: msg, tone: 'error' });
    } finally {
      setActionBusy(null);
    }
  };

  const preview = diffResult?.mergePreview;
  const previewClean = preview && typeof preview === 'object' ? preview.clean : undefined;
  const previewConflicts = preview && typeof preview === 'object' && Array.isArray(preview.conflicts)
    ? preview.conflicts
    : [];
  const previewSummary = typeof preview === 'string'
    ? preview
    : (preview && typeof preview === 'object' ? preview.summary : undefined);
  const files = Array.isArray(diffResult?.files) ? diffResult.files : [];
  const candidateShort = shortOid(diffResult?.candidateOid ?? activeReview?.candidateOid);
  const treeShort = shortOid(diffResult?.treeOid ?? parseTreeOidFromDigest(activeReview?.candidateDigest));

  return (
    <div
      className={`dsh-bots-pcard dsh-bots-work-review ${compact ? 'dsh-bots-work-review-compact' : ''}`.trim()}
      data-dsh-bots-work-review={item.uid}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="dsh-bots-row" style={{ flexWrap: 'wrap', gap: 6 }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span className="dsh-bots-badge dsh-bots-badge-accent">
            {tr('bots.items.status.review', zh ? '待验收' : 'Ready for review')}
          </span>
          {target.branchName && (
            <span className="dsh-bots-badge" style={{ fontFamily: 'var(--ds-font-family-code)' }}>
              {target.branchName}
            </span>
          )}
          {candidateShort && (
            <span className="dsh-bots-muted" style={{ fontFamily: 'var(--ds-font-family-code)', fontSize: 11 }}>
              {candidateShort}
            </span>
          )}
        </span>

        <div className="dsh-bots-work-review-actions">
          <button
            type="button"
            className="dsh-bots-pbtn dsh-bots-pbtn-xs"
            data-dsh-bots-review-action="diff"
            disabled={diffLoading || actionBusy !== null}
            onClick={() => void handleToggleDiff()}
          >
            <IconEye size={11} />
            <span>
              {diffLoading
                ? tr('bots.work.loadingDiff', zh ? '正在加载 Diff…' : 'Loading Diff…')
                : (diffOpen
                  ? tr('bots.work.hideDiff', zh ? '收起 Diff' : 'Hide Diff')
                  : tr('bots.work.viewDiff', zh ? '查看 Diff' : 'View Diff'))}
            </span>
          </button>

          <button
            type="button"
            className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-primary"
            data-dsh-bots-review-action="merge"
            disabled={actionBusy !== null}
            onClick={() => void handleMerge()}
          >
            <IconCheck size={11} />
            <span>
              {actionBusy === 'merge'
                ? tr('bots.work.merging', zh ? '正在合入…' : 'Merging…')
                : tr('bots.work.approveMerge', zh ? '批准合入' : 'Approve & Merge')}
            </span>
          </button>

          <button
            type="button"
            className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-danger"
            data-dsh-bots-review-action="discard"
            disabled={actionBusy !== null}
            onClick={() => void handleDiscard()}
          >
            <IconTrash size={11} />
            <span>
              {actionBusy === 'discard'
                ? tr('bots.work.discarding', zh ? '正在放弃…' : 'Discarding…')
                : tr('bots.work.discardChanges', zh ? '放弃改动' : 'Discard Changes')}
            </span>
          </button>
        </div>
      </div>

      {error && (
        <div className="dsh-bots-writable-dir-err" role="alert" data-dsh-bots-review-error="">
          <IconAlertTriangle size={12} style={{ marginTop: 2 }} />
          <span>{error}</span>
        </div>
      )}

      {diffOpen && diffResult && (
        <div className="dsh-bots-work-diff-box" data-dsh-bots-work-diff={item.uid}>
          <div className="dsh-bots-decision-meta">
            {candidateShort && (
              <span className="dsh-bots-badge" style={{ fontFamily: 'var(--ds-font-family-code)' }}>
                commit {candidateShort}
              </span>
            )}
            {treeShort && (
              <span className="dsh-bots-badge" style={{ fontFamily: 'var(--ds-font-family-code)' }}>
                tree {treeShort}
              </span>
            )}
            {files.length > 0 && (
              <span className="dsh-bots-badge">
                {zh ? `${files.length} 个变更文件` : `${files.length} file(s)`}
              </span>
            )}
            {previewClean === true && (
              <span className="dsh-bots-badge dsh-bots-badge-success">
                {zh ? '可安全无冲突合入' : 'Clean merge preview'}
              </span>
            )}
            {(previewClean === false || previewConflicts.length > 0) && (
              <span className="dsh-bots-badge dsh-bots-badge-danger">
                {zh
                  ? `检测到冲突 (${previewConflicts.length || 1})`
                  : `Conflicts (${previewConflicts.length || 1})`}
              </span>
            )}
          </div>

          {previewSummary && (
            <div className="dsh-bots-muted">{previewSummary}</div>
          )}

          {files.length > 0 && (
            <div className="dsh-bots-work-diff-files">
              {files.map((file, idx) => (
                <span key={`f-${idx}`} className="dsh-bots-badge" style={{ fontFamily: 'var(--ds-font-family-code)' }}>
                  {formatDiffFileLabel(file)}
                </span>
              ))}
            </div>
          )}

          <pre className="dsh-bots-code-pre dsh-bots-work-diff-pre">
            {diffResult.diff && diffResult.diff.trim()
              ? diffResult.diff
              : tr('bots.work.noDiff', zh ? '暂无可展示的文本差异。' : 'No textual diff changes.')}
          </pre>
        </div>
      )}
    </div>
  );
}
