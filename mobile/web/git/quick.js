// 逐行镜像 mobile/android :protocol git/GitQuick.kt GitQuickResolver 决策逻辑。
// action 标签采用简洁中文，与桌面端 ui-git 保持一致。

/** @param {string} label @param {boolean} disabled @param {string} kind @param {string | null} action */
function quick(label, disabled, kind, action = null, hint = '') {
  return { label, disabled, kind, action, hint };
}

function resolveGitQuick(status, busy) {
  if (busy) return quick('提交', true, 'show_hint', null, 'Git 操作进行中。');
  const hasBranch = status.refName != null;
  const hasChanges = status.hasWorkingTreeChanges;
  const hasOpenPr = status.pr?.state === 'open';
  const isAhead = status.aheadCount > 0;
  const isBehind = status.behindCount > 0;
  const isDiverged = isAhead && isBehind;
  if (!hasBranch) return quick('提交', true, 'show_hint', null, '请先创建并切换分支。');
  if (status.supportsRemoteActions === false) {
    return hasChanges
      ? quick('提交', false, 'run_action', 'commit')
      : quick('提交', true, 'show_hint', null, '当前仓库没有未提交的更改。');
  }
  if (hasChanges) {
    if (!status.hasUpstream && !status.hasPrimaryRemote) {
      return quick('提交', false, 'run_action', 'commit');
    }
    if (hasOpenPr || status.isDefaultRef) {
      return quick('提交并推送', false, 'run_action', 'commit_push');
    }
    return quick('提交、推送并创建 PR', false, 'run_action', 'commit_push_pr');
  }
  if (!status.hasUpstream) {
    if (!status.hasPrimaryRemote) return quick('发布仓库', false, 'open_publish');
    return quick('推送', false, 'run_action', 'push');
  }
  if (isDiverged) return quick('同步分支', true, 'show_hint', null, '分支已分叉，请先变基或合并。');
  if (isBehind) return quick('拉取', false, 'run_pull');
  if (isAhead) {
    if (hasOpenPr || status.isDefaultRef) return quick('推送', false, 'run_action', 'push');
    return quick('推送并创建 PR', false, 'run_action', 'create_pr');
  }
  if (hasOpenPr) return quick('查看 PR', false, 'open_pr');
  return quick('提交', true, 'show_hint', null, '分支已是最新，无需操作。');
}

/** @param {{refName?: string | null}} status
 * @param {string} authError
 */
function gitPillLabel(status, authError) {
  if (authError) return 'Git';
  if (typeof status.refName === 'string') return status.refName;
  return '初始化 Git';
}

export { resolveGitQuick, gitPillLabel };
