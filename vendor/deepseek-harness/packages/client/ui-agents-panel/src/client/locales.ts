/** `agents` namespace dictionaries: current-session subagent list. */

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'type.label': '智能体',
  'guide.title': '智能体与后台任务',
  'guide.description': '当前会话的子智能体与后台任务',
  'empty.title': '暂无子智能体',
  'empty.body': '生成的子智能体将显示在此处',
  'activity.running': '运行中',
  'activity.inactive': '未运行',
  'mode.oneShot': '一次性',
  'mode.continuable': '可继续',
  'mode.external': '外部任务',
  'list.aria': '当前会话的子智能体',
  'jobs.title': '后台任务',
  'jobs.aria': '当前会话的后台任务',
  'jobs.status.running': '运行中',
  'jobs.status.stopping': '停止中',
  'jobs.status.completed': '已完成',
  'jobs.status.killed': '已停止',
  'jobs.status.failed': '失败',
} satisfies Record<string, string>

/** The agents namespace key union. */
export type AgentsKey = keyof typeof zh

/** English dictionary, checked complete against the zh key set. */
export const en = {
  'type.label': 'Agents',
  'guide.title': 'Agents and jobs',
  'guide.description': 'Subagents and background jobs',
  'empty.title': 'No subagents',
  'empty.body': 'Spawned subagents appear here.',
  'activity.running': 'Running',
  'activity.inactive': 'Inactive',
  'mode.oneShot': 'One-shot',
  'mode.continuable': 'Continuable',
  'mode.external': 'External task',
  'list.aria': 'Subagents in this session',
  'jobs.title': 'Background jobs',
  'jobs.aria': 'Background jobs in this session',
  'jobs.status.running': 'Running',
  'jobs.status.stopping': 'Stopping',
  'jobs.status.completed': 'Completed',
  'jobs.status.killed': 'Stopped',
  'jobs.status.failed': 'Failed',
} satisfies Record<AgentsKey, string>

/** Dictionary namespace owned by this plugin. */
export const NS = 'agents'
