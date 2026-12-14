/** Review ownership is fixed at submission, never inferred from the currently visible row. */
import { execFileSync } from 'node:child_process';
import { BotItemError, normalizeOptionalText } from './items-validation.js';
import { extractRepoPathFromTargetKey, parseCandidateDigest } from './items-helpers.js';

/** @param {string} message */
function mismatch(message) { throw new BotItemError('review_candidate_mismatch', message); }

/** @param {string} repo @param {string[]} args */
function git(repo, args) {
  try {
    return execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true, stdio: 'pipe' }).trim();
  } catch {
    throw new BotItemError('invalid_argument', `Cannot freeze Git review (${args[0]} in ${repo})`);
  }
}

/** The item link or the execution must belong to the submitting task.
 * @param {import('node:sqlite').DatabaseSync} db @param {string} uid @param {any} command
 */
function selectDispatch(db, uid, command) {
  const rows = db.prepare(`
    WITH owned AS (
      SELECT ref AS dispatch_id FROM bot_item_links WHERE item_uid = ? AND kind = 'dispatch'
      UNION SELECT dispatch_id FROM bot_executions WHERE item_uid = ?
    )
    SELECT d.dispatch_id, coalesce(w.repo_root, e.repo_root) repo, w.worktree_path, w.branch_name,
           w.base_sha, w.status, e.receipt_json, e.execution_id, e.attempt_epoch
    FROM owned d LEFT JOIN bot_worktrees w USING(dispatch_id) LEFT JOIN bot_executions e USING(dispatch_id)
    WHERE e.item_uid IS NULL OR e.item_uid = ?
  `).all(uid, uid, uid).map(row => ({
    dispatch_id: row.dispatch_id, branch_name: row.branch_name, base_sha: row.base_sha,
    repo: row.repo, worktree_path: row.worktree_path, status: row.status,
    execution_id: row.execution_id, attempt_epoch: row.attempt_epoch,
    receipt: row.receipt_json ? JSON.parse(String(row.receipt_json)) : null,
  }));
  const explicit = normalizeOptionalText(command.dispatchId, 'dispatchId', 128);
  if (explicit) {
    const dispatch = rows.find(row => row.dispatch_id === explicit);
    if (!dispatch) mismatch('The requested dispatch does not belong to this item');
    return dispatch;
  }
  if (rows.length <= 1) return rows[0];
  const matches = rows.filter(row => command.candidateOid && [row.receipt?.worktree?.candidateOid, row.branch_name].includes(command.candidateOid));
  if (matches.length === 1) return matches[0];
  throw new BotItemError('invalid_argument', 'Multiple dispatches: specify the dispatchId to review');
}

/** @param {any} dispatch @param {string | null} candidateOid */
function verificationFor(dispatch, candidateOid) {
  const receipt = dispatch?.receipt;
  if (!receipt) return null;
  const exact = receipt.dispatchId === dispatch.dispatch_id && receipt.executionId === dispatch.execution_id
    && receipt.attempt === dispatch.attempt_epoch && (!candidateOid || receipt.worktree?.candidateOid === candidateOid);
  if (!exact) return null;
  const status = receipt.verifyStatus || 'not_run';
  if (status === 'passed' && (!receipt.verifyArgv?.length || receipt.verifyExitCode !== 0 || typeof receipt.verifyOutput !== 'string')) return null;
  return {
    status, argv: receipt.verifyArgv, exitCode: receipt.verifyExitCode, output: receipt.verifyOutput,
    executionId: receipt.executionId, attempt: receipt.attempt, candidateOid, machine: receipt.machineRef,
  };
}

/** @param {string | null} key @param {string} supplied @param {string} tracked */
function submissionRepo(key, supplied, tracked) {
  const repo = extractRepoPathFromTargetKey(key) || supplied || tracked;
  if (tracked && repo !== tracked) mismatch('Repository does not match the selected dispatch');
  return repo;
}

/** @param {any} dispatch @param {any} command */
function resolveCandidate(dispatch, command) {
  const work = dispatch?.receipt?.worktree;
  const deliveredOid = work?.hasChanges ? work.candidateOid : null;
  const source = normalizeOptionalText(command.candidateOid, 'candidateOid', 128) || deliveredOid;
  const key = normalizeOptionalText(command.targetKey, 'targetKey', 512);
  const expected = normalizeOptionalText(command.expectedOid, 'expectedOid', 128);
  const repo = submissionRepo(key, command.repoPath, dispatch?.repo);
  if (!source && (work?.hasChanges || (dispatch?.status === 'retained' && !work))) {
    throw new BotItemError('invalid_argument', 'Submit the candidate commit for this retained worktree');
  }
  const candidateOid = repo && source ? git(repo, ['rev-parse', '--verify', '--end-of-options', `${source}^{commit}`]) : source;
  if (deliveredOid && candidateOid !== deliveredOid) mismatch('Candidate differs from the selected execution receipt');
  return { repo, candidateOid, key, expected };
}

/** @param {any} dispatch @param {string} repo @param {string | null} candidateOid */
function bindCheckout(dispatch, repo, candidateOid) {
  const worktreePath = dispatch?.status === 'cleaned' ? null : dispatch?.worktree_path || null;
  const head = worktreePath && candidateOid ? git(worktreePath, ['rev-parse', 'HEAD']) : null;
  const frozenHeadOid = head && head !== candidateOid ? head : null;
  if (frozenHeadOid && git(repo, ['rev-parse', `${candidateOid}^1`]) !== frozenHeadOid) mismatch('Worker base changed before submission');
  return { worktreePath, frozenHeadOid };
}

/** @param {any} db @param {string} uid @param {any} command */
export function freezeDelivery(db, uid, command) {
  const dispatch = selectDispatch(db, uid, command);
  const { repo, candidateOid, key, expected } = resolveCandidate(dispatch, command);
  const targetRef = key?.slice(key.lastIndexOf('::') + 2) || command.targetRef
    || (candidateOid && repo ? git(repo, ['symbolic-ref', '--short', 'HEAD']) : null);
  const targetKey = key || (repo && candidateOid ? `${repo}::${targetRef}` : null);
  const expectedOid = expected || (targetKey && repo ? git(repo, ['rev-parse', '--verify', '--end-of-options', `${targetRef}^{commit}`]) : null);
  const { worktreePath, frozenHeadOid } = bindCheckout(dispatch, repo, candidateOid);
  const binding = {
    dispatchId: dispatch?.dispatch_id, worktreePath, frozenHeadOid,
    branchName: dispatch?.branch_name, baseRef: dispatch?.base_sha,
    verification: verificationFor(dispatch, candidateOid),
  };
  return { candidateOid, expectedOid, targetKey, binding };
}

/** Hold synthetic commits across GC while a review is active. @param {any} review @param {boolean} pin */
export function holdCandidate(review, pin) {
  if (!review?.frozenHeadOid || !review.targetKey) return;
  const repo = extractRepoPathFromTargetKey(review.targetKey);
  if (!repo) return;
  const ref = `refs/wisle/reviews/${Buffer.from(review.reviewUid).toString('hex')}`;
  if (pin) git(repo, ['update-ref', ref, review.candidateOid, '']);
  else git(repo, ['update-ref', '-d', ref, review.candidateOid]);
}

/** The immutable submission event is the source of both the note and dispatch binding.
 * @param {any} review @param {any} event
 */
export function projectDelivery(review, event) {
  if (!review) return null;
  const data = event ? JSON.parse(event.data) : {};
  const code = review.targetKey || review.candidateOid || ['git-tree', 'commit-oid'].includes(parseCandidateDigest(review.candidateDigest).kind);
  return {
    ...review, ...data.binding, kind: code ? 'code' : 'report',
    summary: data.note ?? null, submittedBy: event ? JSON.parse(event.actor) : null,
  };
}
