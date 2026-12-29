/**
 * Delegation nudge: after a streak of consecutive exploration tool calls
 * (reads/searches) without delegating, steer the owning agent once with a
 * reminder to hand substantive work to a subagent. Advisory only — simple
 * questions answered directly are fine.
 */

export const EXPLORATION_TOOLS = new Set(['read', 'read_file', 'view_file', 'glob', 'grep', 'list_dir', 'web_fetch', 'bot_git_inspect', 'bot_gh_inspect']);
export const DELEGATION_TOOLS = new Set(['bot_delegate', 'bot_work_start', 'bot_worker_send']);
export const DELEGATION_NUDGE_THRESHOLD = 5;

/**
 * Update the per-turn exploration streak for one tool invocation edge.
 * Delegation tools reset the streak; exploration tools grow it until the turn
 * has delegated at least once.
 * @param {any} turn @param {string} toolName
 */
export function trackExplorationStreak(turn, toolName) {
  if (DELEGATION_TOOLS.has(toolName)) {
    turn.exploreStreak = 0;
    turn.hasDelegated = true;
    return;
  }
  if (EXPLORATION_TOOLS.has(toolName) && !turn.hasDelegated) {
    turn.exploreStreak = (turn.exploreStreak ?? 0) + 1;
  }
}

/**
 * Steer the agent once per turn when the streak crosses the threshold.
 * @param {any} runtime @param {string} sid @param {any} turn
 */
export function maybeNudgeDelegation(runtime, sid, turn) {
  if (!turn || turn.delegationNudged || turn.isWorker) return;
  if ((turn.exploreStreak ?? 0) < DELEGATION_NUDGE_THRESHOLD) return;
  turn.delegationNudged = true;
  const agent = runtime.ctx?.get?.('agents')?.get?.(sid);
  if (!agent || typeof agent.steer !== 'function') return;
  try {
    agent.steer({
      role: 'user',
      content: [{
        type: 'text',
        text: '[Wisle] 提醒：这一轮你已经连续做了很多读取和搜索，还没有派活。如果这是实质性工作（改代码、跑测试、多步调研、大范围读代码），按规则 9/9a 应该用 bot_delegate 派给子代理，说一句后结束本轮。简单问答或看一两个文件可以直接答，忽略这条。',
      }],
      source: { kind: 'dsh-bots:delegation-nudge', form: 'notice' },
    });
  } catch {
    /* Nudge is advisory only. */
  }
}
