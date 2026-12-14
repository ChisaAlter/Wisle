const CAMEL_TO_KEBAB = {
  gitStatus: 'git-status',
  gitFetchForStatus: 'git-fetch-status',
  gitReadPullRequest: 'git-pull-request',
  gitInit: 'git-init',
  gitCommit: 'git-commit',
  gitPush: 'git-push',
  gitPull: 'git-pull',
  gitCreateChangeRequest: 'git-create-change-request',
  gitPublishRepository: 'git-publish',
  gitStatusEntries: 'git-status-entries',
  gitBranchList: 'git-branch-list',
  gitSwitchBranch: 'git-switch-branch',
  gitCreateBranch: 'git-create-branch',
};

function gitTunnelAction(name) {
  return CAMEL_TO_KEBAB[name] || name;
}

/**
 * @typedef {{path: string, version: string}} ReviewEntry
 * @typedef {{gitDir: string, head: string, branch: string | null, files: ReviewEntry[]}} CommitReview
 * @typedef {{entries: {path: string}[], selected: Set<string>, review?: CommitReview, loading: boolean, error: string}} CommitListing
 */

/** @param {any} value @param {Set<string> | null} [selected] @returns {CommitListing} */
function gitCommitListing(value, selected = null) {
  const entries = Array.isArray(value) ? value : value?.entries ?? value?.items;
  if (!Array.isArray(entries) || entries.some(row => typeof row?.path !== 'string' || !row.path)) {
    throw new Error('没有收到完整的变更列表，请刷新变更。');
  }
  const paths = new Set(entries.map(row => row.path));
  const review = value?.review;
  if (review && (!Array.isArray(review.files) || review.files.length !== entries.length
    || review.files.some((/** @type {ReviewEntry} */ f) => !f?.version || !paths.has(f.path)))) {
    throw new Error('文件版本与变更列表不一致，请刷新变更。');
  }
  if (selected) for (const name of paths) if (!selected.has(name)) paths.delete(name);
  return { entries, selected: paths, review, loading: false, error: '' };
}

/** @param {{message?: string, filePaths?: string[], featureBranch?: boolean, review?: CommitReview}} [options] */
function gitCommitPayload({ message = '', filePaths, featureBranch = false, review } = {}) {
  const selected = new Set(filePaths);
  const files = review?.files.filter(file => selected.has(file.path));
  if (review && (!selected.size || files?.length !== selected.size)) throw new Error('请重新确认要提交的文件。');
  return {
    message,
    ...(Array.isArray(filePaths) ? { filePaths } : {}),
    options: {
      ...(featureBranch ? { featureBranch: true } : {}),
      ...(review ? { review: { ...review, files } } : {}),
    },
  };
}

/** @param {CommitListing | null} listing @param {string} message @param {boolean} featureBranch */
function reviewedCommitPayload(listing, message, featureBranch) {
  if (!listing || listing.loading || listing.error || !listing.selected.size) throw new Error('请先选择要提交的文件。');
  return gitCommitPayload({ message, featureBranch, filePaths: [...listing.selected], review: listing.review });
}

export { gitCommitListing, gitCommitPayload, gitTunnelAction, reviewedCommitPayload };
