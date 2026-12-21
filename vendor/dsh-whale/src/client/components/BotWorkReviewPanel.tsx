// Work Item `review` Diff / Safe CAS Merge / Discard panel and cross-machine `[parked]` badge.

import { useState } from 'react';
import { botsStore, useBotsLocale, useBotsState } from '../store/bots-store';
import {
  callBotRpc,
  RPC_METHODS,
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
  IconX,
} from './Icons';
import { ConfirmDialogShell } from './BotConfirmDialogs';

export interface WorkItemReviewSummary {
  reviewUid?: string;
  phase?: string;
  kind?: 'report' | 'code';
  runGeneration?: number;
  submittedBy?: { kind?: string; botId?: string } | null;
  verification?: { status: string; argv?: string[]; exitCode?: number; output?: string; executionId?: string; machine?: string; candidateOid?: string } | null;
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
    return zh ? '目标节点已离线' : 'Target node is offline';
  }
  if (clean === 'node_offline_during_verify') {
    return zh ? '验证期间目标节点已离线' : 'Target node went offline during verification';
  }
  if (clean === 'park_deadline_exceeded') {
    return zh ? '等待节点重连已超时' : 'Reconnection wait timed out';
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
        {tr('bots.work.parkedBadge', zh ? '[已挂起]' : '[Paused]')}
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

export function pickActiveReview(
  item: WorkReviewItemLike,
  reviews?: WorkItemReviewSummary[],
): WorkItemReviewSummary | null {
  if (item.activeReview) return item.activeReview;
  const pool = Array.isArray(reviews) && reviews.length > 0
    ? reviews
    : (Array.isArray(item.reviews) ? item.reviews : []);
  if (pool.length === 0) return null;
  return pool.find((r) => ['pending', 'verifying', 'approved', 'publishing'].includes(String(r.phase ?? '')))
    ?? null;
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

function OrphanReviewFallback({
  botId,
  item,
  onMutated,
}: Pick<BotWorkReviewPanelProps, 'botId' | 'item' | 'onMutated'>) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const [busy, setBusy] = useState<'done' | 'canceled' | null>(null);

  async function recover(status: 'done' | 'canceled') {
    if (busy) return;
    setBusy(status);
    try {
      await callBotRpc(RPC_METHODS.ITEMS_OWNER_STATUS, {
        botId,
        uid: item.uid,
        uids: [item.uid],
        status,
      });
      onMutated?.();
      void botsStore.refresh();
    } catch (err) {
      botsStore.pushToast({ message: err instanceof Error ? err.message : String(err), tone: 'error' });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="dsh-bots-pcard" role="status" data-dsh-bots-review-orphan={item.uid}>
      <div className="dsh-bots-muted">
        {zh ? '没有可验收的交付，可以直接结单或取消此项。' : 'No active submission. You can mark this item done or cancel it.'}
      </div>
      <div className="dsh-bots-work-review-actions">
        <button
          type="button"
          className="dsh-bots-pbtn dsh-bots-pbtn-xs"
          disabled={busy !== null}
          onClick={() => void recover('done')}
        >
          <IconCheck size={11} />
          <span>{tr('bots.items.status.done', 'Done')}</span>
        </button>
        <button
          type="button"
          className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-ghost"
          disabled={busy !== null}
          onClick={() => void recover('canceled')}
        >
          <IconX size={11} />
          <span>{tr('bots.items.cancelDirect', tr('bots.items.status.canceled', 'Canceled'))}</span>
        </button>
      </div>
    </div>
  );
}

export function BotWorkReviewPanel(props: BotWorkReviewPanelProps) {
  const review = pickActiveReview(props.item, props.reviews);
  if (!review?.reviewUid) {
    return <OrphanReviewFallback botId={props.botId} item={props.item} onMutated={props.onMutated} />;
  }
  // Changing the submission unmounts its preview, errors and in-flight requests together.
  const key = JSON.stringify([props.botId, props.item.uid, review.reviewUid, review.dispatchId]);
  return <Submission key={key} {...props} review={review} />;
}

type ReviewAction = 'merge' | 'discard' | 'accept' | 'return';

function Verification({ review, zh }: { review: WorkItemReviewSummary; zh: boolean }) {
  const proof = review.verification;
  const labels: Record<string, string> = zh
    ? { not_requested: '未请求验证', unsupported: '此环境不支持验证', not_run: '未执行验证', failed: '验证失败', passed: '验证通过' }
    : { not_requested: 'Verification not requested', unsupported: 'Unsupported here', not_run: 'Verification not run', failed: 'Verification failed', passed: 'Verification passed' };
  if (!proof) return <span className="dsh-bots-muted">{zh ? '没有与此版本匹配的验证记录' : 'No verification record for this version'}</span>;
  const label = labels[proof.status] || (zh ? '验证状态未知' : 'Unknown verification status');
  if (!proof.argv?.length) return <span className="dsh-bots-muted">{label}</span>;
  return (
    <details className="dsh-bots-review-verification" data-verify-status={proof.status}>
      <summary>{label} · <code>{proof.argv.map(a => /[\s"']/u.test(a) ? JSON.stringify(a) : a).join(' ')}</code></summary>
      <div className="dsh-bots-muted">{[proof.machine, proof.executionId, proof.candidateOid, proof.exitCode != null ? 'exit ' + proof.exitCode : ''].filter(Boolean).join(' · ')}</div>
      {proof.output != null && <pre className="dsh-bots-code-pre">{proof.output || (zh ? '命令没有输出' : 'No command output')}</pre>}
    </details>
  );
}

function Submission({ botId, item, review, compact, onMutated }: BotWorkReviewPanelProps & { review: WorkItemReviewSummary }) {
  const { locale, tr } = useBotsLocale();
  const zh = locale === 'zh-CN';
  const [diffOpen, setDiffOpen] = useState(false);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffResult, setDiffResult] = useState<BotWorkDiffResult | null>(null);
  const [busy, setBusy] = useState<ReviewAction | null>(null);
  const [returning, setReturning] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);
  const isCode = review.kind === 'code' || Boolean(review.candidateOid || review.targetKey);
  const ownerName = useBotsState(state => state.bots.find(bot => bot.id === (review.submittedBy?.botId || botId))?.name);
  const source = review.submittedBy?.kind === 'owner' ? (zh ? '你' : 'You') : ownerName || review.submittedBy?.botId || botId;
  const { targetRef } = splitTargetKey(review.targetKey);
  const candidateShort = shortOid(review.candidateOid);
  const treeShort = shortOid(parseTreeOidFromDigest(review.candidateDigest) || diffResult?.treeOid);
  const target = { botId, itemUid: item.uid, reviewUid: review.reviewUid, dispatchId: review.dispatchId || undefined };
  const changed = diffResult?.targetChanged || diffResult?.checkoutChanged;
  const pending = busy !== null || diffLoading || review.phase === 'publishing';
  const ready = Boolean(review.targetKey && review.candidateOid);

  function fail(err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const mismatch = /review_changed|review_candidate_mismatch|oid_drift|changed|drift/i.test(message);
    setError(mismatch && zh ? '交付或目标分支已变化，请重新查看改动或退回补充。' : message);
    if (mismatch) {
      setStale(true);
      setDiffResult(null);
      setDiffOpen(false);
    }
  }

  async function toggleDiff() {
    if (diffOpen && diffResult) { setDiffOpen(false); return; }
    setDiffLoading(true);
    setError(null);
    try {
      const result = await workDiff(target);
      if (result.ok !== true || result.reviewUid !== review.reviewUid || result.itemUid !== item.uid
          || result.candidateOid !== review.candidateOid || (result.dispatchId || null) !== (review.dispatchId || null)) {
        setStale(true);
        throw new Error(zh ? '交付版本已变化，请重新查看。' : 'The submission changed. Reopen it.');
      }
      setDiffResult(result);
      setStale(false);
      setDiffOpen(true);
    } catch (err) { fail(err); }
    finally { setDiffLoading(false); }
  }

  async function decide(action: ReviewAction) {
    if (pending) return;
    setBusy(action);
    setError(null);
    try {
      if (action === 'merge') {
        await workMerge({ ...target, sourceRef: review.candidateOid || undefined,
          expectedTargetOid: review.expectedOid || undefined, expectedSourceTreeOid: parseTreeOidFromDigest(review.candidateDigest) });
      } else if (action === 'discard') {
        await workDiscard({ ...target, branchName: review.branchName || undefined });
      } else {
        const response = await callBotRpc<{ review?: WorkItemReviewSummary }>(RPC_METHODS.ITEMS_OWNER_REVIEW, {
          botId, uid: item.uid, reviewUid: review.reviewUid, action, reason: reason.trim() || undefined,
        });
        if (response?.review?.reviewUid !== review.reviewUid || response?.review?.phase !== (action === 'return' ? 'rejected' : 'settled')) {
          throw new Error(zh ? '未收到此提交的验收回执。' : 'Missing review receipt for this submission.');
        }
      }
      const messages = zh
        ? { accept: '已接受报告', return: '已退回补充', merge: '已合入改动', discard: '已放弃改动' }
        : { accept: 'Report accepted', return: 'Sent back for revision', merge: 'Changes merged', discard: 'Changes discarded' };
      botsStore.pushToast({ message: messages[action], tone: action === 'merge' || action === 'accept' ? 'success' : 'info' });
      onMutated?.();
      void botsStore.refresh();
    } catch (err) { fail(err); setBusy(null); }
  }

  const preview = diffResult?.mergePreview;
  const previewClean = !changed && !stale && typeof preview === 'object' ? preview?.clean : undefined;
  const previewConflicts = typeof preview === 'object' ? preview?.conflictFiles || preview?.conflicts || [] : [];
  const previewSummary = typeof preview === 'string' ? preview : preview?.summary;
  const files = diffResult?.files ?? [];
  return (
    <div className={`dsh-bots-pcard dsh-bots-work-review ${compact ? 'dsh-bots-work-review-compact' : ''}`}
      data-dsh-bots-work-review={item.uid} data-review-uid={review.reviewUid} onClick={e => e.stopPropagation()}>
      <div className="dsh-bots-decision-meta">
        <strong>{isCode ? (zh ? '代码改动' : 'Code changes') : (zh ? '交付报告' : 'Report')}</strong>
        <span className="dsh-bots-muted">{source} · {zh ? '第 ' + (review.runGeneration ?? 1) + ' 次提交' : 'Submission ' + (review.runGeneration ?? 1)}</span>
        {review.dispatchId && <code>{review.dispatchId}</code>}
      </div>
      {review.summary && <div className="dsh-bots-review-summary">{review.summary}</div>}
      {isCode && <>
        {ready ? <div className="dsh-bots-decision-meta"><code title={review.candidateOid || ''}>{candidateShort}</code> → <code>{targetRef}</code>
          {review.expectedOid && <span className="dsh-bots-muted">{zh ? '基线' : 'Base'} {shortOid(review.expectedOid)}</span>}
        </div> : <div role="alert">{zh ? '缺少仓库或候选提交，请退回补充。' : 'Missing repository or commit. Return for revision.'}</div>}
        <Verification review={review} zh={zh} />
      </>}
      {changed && <div role="alert">{diffResult?.targetChanged
        ? (zh ? '目标分支已经变化，请退回并按新基线提交。' : 'Target changed. Resubmit against the new base.')
        : (zh ? '工作目录已有新改动，下面仍是原提交。请退回重新提交。' : 'Checkout changed. This is the original submission. Request an update.')}</div>}
      <div className="dsh-bots-work-review-actions">
        {isCode && ready && <>
          <button type="button" className="dsh-bots-pbtn dsh-bots-pbtn-xs" data-dsh-bots-review-action="diff" disabled={pending} onClick={() => void toggleDiff()}>
            <IconEye size={12} />{diffLoading ? (zh ? '正在加载…' : 'Loading…') : diffOpen ? (zh ? '收起改动' : 'Hide diff') : (zh ? '查看改动' : 'View diff')}
          </button>
          <button type="button" className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-primary" data-dsh-bots-review-action="merge"
            disabled={pending || stale || changed || previewClean === false} onClick={() => void decide('merge')}>
            <IconCheck size={12} />{busy === 'merge' ? (zh ? '正在合入…' : 'Merging…') : (zh ? '批准合入' : 'Approve & merge')}
          </button>
        </>}
        {!isCode && <button type="button" className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-primary" data-dsh-bots-review-action="accept"
          disabled={pending || stale} onClick={() => void decide('accept')}><IconCheck size={12} />{zh ? '接受报告' : 'Accept report'}</button>}
        <button type="button" className="dsh-bots-pbtn dsh-bots-pbtn-xs" data-dsh-bots-review-action="return"
          aria-expanded={returning} disabled={pending} onClick={() => setReturning(!returning)}>{zh ? '退回补充' : 'Request revision'}</button>
        {isCode && ready && review.worktreePath && <button type="button" className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-danger" data-dsh-bots-review-action="discard"
          disabled={pending || stale || diffResult?.checkoutChanged} onClick={() => setConfirmDiscardOpen(true)}><IconTrash size={12} />{zh ? '放弃改动' : 'Discard changes'}</button>}
      </div>
      {returning && <form className="dsh-bots-review-return" onSubmit={e => { e.preventDefault(); if (reason.trim()) void decide('return'); }}>
        <textarea aria-label={zh ? '补充要求' : 'Revision requested'} placeholder={zh ? '还需要补充什么？' : 'What should be revised?'}
          value={reason} rows={2} maxLength={8000} onChange={e => setReason(e.target.value)} />
        <button type="submit" className="dsh-bots-pbtn dsh-bots-pbtn-xs" disabled={pending || !reason.trim()}>{zh ? '确认退回' : 'Send back'}</button>
      </form>}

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
                {zh ? `${files.length} 个变更文件` : `${files.length} ${files.length === 1 ? 'file' : 'files'}`}
              </span>
            )}
            {previewClean === true && (
              <span className="dsh-bots-badge dsh-bots-badge-success">
                {zh ? '未检测到合入冲突' : 'Clean merge preview'}
              </span>
            )}
            {(!changed && (previewClean === false || previewConflicts.length > 0)) && (
              <span className="dsh-bots-badge dsh-bots-badge-danger">
                {zh
                  ? `检测到冲突（${previewConflicts.length || 1}）`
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

      <ConfirmDialogShell
        open={confirmDiscardOpen}
        danger
        busy={busy === 'discard'}
        title={zh ? '放弃此次代码改动？' : 'Discard these code changes?'}
        description={zh
          ? '将销毁该后台工作树中的全部代码变更且无法撤销。如需继续迭代请先「退回补充」。'
          : 'This permanently discards all code changes in the isolated worktree and cannot be undone.'}
        confirmLabel={zh ? '放弃改动' : 'Discard changes'}
        onCancel={() => {
          if (busy !== 'discard') setConfirmDiscardOpen(false);
        }}
        onConfirm={() => {
          setConfirmDiscardOpen(false);
          void decide('discard');
        }}
      />
    </div>
  );
}
