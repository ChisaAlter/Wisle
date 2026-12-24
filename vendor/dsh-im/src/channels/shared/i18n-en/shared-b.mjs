// English translations (shared-b area). Keys are exact Chinese literals passed to t().
export default {
  // workspace-command.mjs
  '用法：/session Session ID 或当前工作区序号（/session N）':
    'Usage: /session Session ID or the session index in the current Workspace (/session N)',
  '用法：\n/sessionlist  列出当前工作区会话\n/sessionlist 工作区序号  按 /workspacelist 序号列出会话\n/sessionlist 工作区绝对路径  列出指定工作区会话':
    'Usage:\n/sessionlist  List Sessions in the current Workspace\n/sessionlist Workspace index  List Sessions by /workspacelist index\n/sessionlist Workspace absolute path  List Sessions in the given Workspace',
  '工作区必须是绝对路径。\n{usage}': 'The workspace must be an absolute path.\n{usage}',
  '工作区路径包含不支持的字符或长度超过限制。\n{usage}':
    'The workspace path contains unsupported characters or exceeds the length limit.\n{usage}',
  '工作区路径不存在。\n{usage}': 'The workspace path does not exist.\n{usage}',
  '工作区路径必须指向一个目录。\n{usage}': 'The workspace path must point to a directory.\n{usage}',
  '用法：/workspacelist': 'Usage: /workspacelist',
  '当前机器人暂不支持列出工作区。': 'This bot does not support listing workspaces yet.',
  '当前 Wisle 中没有已登记的可用工作区。':
    'No registered workspaces are currently available in Wisle.',
  '当前 Wisle 中的可用工作区（{count}）：':
    'Available workspaces in Wisle ({count}):',
  '（当前）': '(current)',
  '切换用法：/workspace 工作区绝对路径': 'To switch: /workspace workspace absolute path',
  '查看会话：/sessionlist 工作区序号或绝对路径':
    'To view sessions: /sessionlist workspace index or absolute path',
  '机器人正在移除或已重新连接，无法列出原会话的工作区。':
    'The bot is being removed or has been reconnected; cannot list workspaces of the original session.',
  '暂时无法获取工作区列表，请稍后重试。':
    'Unable to get the workspace list right now; try again later.',
  '当前机器人没有可用的工作区，请先在 Wisle 桌面端添加工作区。': 'This bot has no available workspace. Add one in Wisle Desktop first.',
  '当前机器人暂不支持按序号选择工作区。':
    'This bot does not support selecting a workspace by index yet.',
  '工作区序号不存在，请先执行 /workspacelist。':
    'The workspace index does not exist; run /workspacelist first.',
  '今天 {time}': 'Today {time}',
  '昨天 {time}': 'Yesterday {time}',
  '前天 {time}': 'The day before yesterday {time}',
  '{month}月{day}日 {time}': '{month}/{day} {time}',
  '{year}年{month}月{day}日': '{year}-{month}-{day}',
  '标题暂不可用': 'Title unavailable',
  '暂无标题': 'No title',
  '（已归档）': '(archived)',
  '工作区：{workspace}\n该工作区暂无会话。': 'Workspace: {workspace}\nThis workspace has no sessions yet.',
  '工作区：{workspace}': 'Workspace: {workspace}',
  '会话（{count}）：': 'Sessions ({count}):',
  '绑定用法：/session Session ID 或当前工作区序号（/session N）':
    'To bind: /session Session ID or the session index in the current workspace (/session N)',
  '绑定用法：/session Session ID\n提示：/session N 只按机器人当前工作区的序号绑定。':
    'To bind: /session Session ID\nNote: /session N binds by index within the bot’s current workspace only.',
  '当前机器人暂不支持列出工作区会话。':
    'This bot does not support listing workspace sessions yet.',
  '机器人正在移除或已重新连接，无法列出原会话的工作区会话。':
    'The bot is being removed or has been reconnected; cannot list workspace sessions of the original session.',
  '暂时无法获取工作区会话列表，请稍后重试。':
    'Unable to get the workspace session list right now; try again later.',
  'Session ID 格式无效。\n{usage}': 'Invalid Session ID format.\n{usage}',
  '未找到该会话，请先执行 /sessionlist 确认 Session ID。':
    'Session not found; run /sessionlist to confirm the Session ID.',
  '子智能体会话不能绑定到机器人会话，请选择普通会话。':
    'Subagent sessions cannot be bound to a bot session. Choose a regular session.',
  '无法确定该会话所属工作区，请用 /sessionlist 查看当前工作区会话。':
    'Couldn’t determine this session’s workspace. Use /sessionlist to view sessions in the current workspace.',
  '暂时无法读取该会话的信息，请稍后重试。':
    'Unable to read the session info right now; try again later.',
  '机器人正在移除或已重新连接，无法绑定原对话的会话。':
    'The bot is being removed or has been reconnected; cannot bind the session of the original conversation.',
  '工作区或会话状态已发生变化，请重试。':
    'The workspace or session state has changed; try again.',
  '暂时无法绑定会话，请稍后重试。': 'Unable to bind the session right now; try again later.',
  '当前机器人暂不支持按序号绑定，请使用 /session Session ID。':
    'This bot does not support binding by index yet; use /session Session ID.',
  '会话序号不存在，请先执行 /sessionlist 查看序号。':
    'The session index does not exist; run /sessionlist to see the indexes.',
  '暂时无法获取会话列表，请稍后重试。':
    'Unable to get the session list right now; try again later.',
  '当前机器人暂不支持绑定已有会话。':
    'This bot does not support binding existing sessions yet.',
  '这条消息无法绑定会话，请重新发送 /session 指令。':
    'This message can’t be used to bind a session. Send the /session command again.',
  '当前聊天已绑定会话：': 'This chat is now bound to the session:',
  '标题：{title}': 'Title: {title}',
  '归档：{archived}': 'Archived: {archived}',
  '是': 'Yes',
  '否': 'No',
  '用法：/workspace 工作区绝对路径': 'Usage: /workspace Workspace absolute path',
  '当前机器人暂不支持切换工作区。': 'This bot does not support switching workspaces yet.',
  '工作区已切换为：{workspace}': 'Workspace switched to: {workspace}',
  '{message}\n用法：/workspace 工作区绝对路径': '{message}\nUsage: /workspace workspace absolute path',
  '机器人正在移除或已重新连接，无法切换原会话的工作区。':
    'The bot is being removed or has been reconnected; cannot switch the workspace of the original session.',

  // preset-command.mjs
  '用法：/presetlist（不带参数）': 'Usage: /presetlist (no arguments)',
  '用法：\n/preset  查看当前设置\n/preset <序号>  按最近一次 /presetlist 的序号选择\n/preset <ID>  按智能体预设 ID 选择\n/preset id:<纯数字 ID>  选择纯数字 ID\n/preset --default  跟随默认':
    'Usage:\n/preset  Show current settings\n/preset <index>  Select by index from the latest /presetlist\n/preset <ID>  Select by Agent Preset ID\n/preset id:<numeric ID>  Select a purely numeric ID\n/preset --default  Follow default',
  '未设置或当前不可用': 'Not set or currently unavailable',
  '{id}（当前不可用）': '{id} (currently unavailable)',
  '跟随默认：{preset}': 'Following default: {preset}',
  '跟随默认（当前默认不可用）': 'Following default (default currently unavailable)',
  '{id}（已不可用）': '{id} (no longer available)',
  '当前机器人用于新会话的智能体预设：': 'Agent preset this bot uses for new sessions:',
  '已有会话不会受此设置影响。': 'Existing sessions are not affected by this setting.',
  '查看可用项：/presetlist': 'See available options: /presetlist',
  '恢复跟随默认：/preset --default': 'Restore following default: /preset --default',
  '默认：{preset}': 'Default: {preset}',
  '可用的智能体预设（{count}）：': 'Available agent presets ({count}):',
  '当前没有可用的智能体预设。': 'No agent presets are currently available.',
  '默认': 'Default',
  '当前选择': 'current selection',
  '当前生效': 'currently in effect',
  '选择：/preset <序号或 ID>': 'To select: /preset <index or ID>',
  '当前机器人用于新会话的智能体预设已设置为：':
    'The agent preset this bot uses for new sessions is now set to:',
  '已有会话不变；如需立即生效，请先发 /new 再发消息。':
    'Existing sessions are unchanged. To apply it now, send /new before your next message.',
  '智能体预设序号无效，请先执行 /presetlist。':
    'Invalid agent preset index. Run /presetlist first.',
  '请先执行 /presetlist，再按列表序号选择智能体预设。':
    'Run /presetlist first, then select an Agent Preset by list index.',
  '智能体预设序号不存在，请重新执行 /presetlist。':
    'The agent preset index does not exist. Run /presetlist again.',
  '智能体预设 ID 格式无效。\n{usage}': 'Invalid Agent Preset ID format.\n{usage}',
  '智能体预设不存在或当前不可用，请重新执行 /presetlist。':
    'The agent preset does not exist or is currently unavailable. Run /presetlist again.',
  '工作区或机器人状态已发生变化，请重试。':
    'The workspace or bot state has changed; try again.',
  '获取智能体预设列表已取消。': 'Fetching the agent preset list was cancelled.',
  '获取智能体预设设置已取消。': 'Fetching the Agent Preset settings was cancelled.',
  '智能体预设修改已取消。': 'The Agent Preset change was cancelled.',
  '暂时无法获取智能体预设列表，请稍后重试。':
    'Unable to get the Agent Preset list right now. Try again later.',
  '暂时无法获取智能体预设设置，请稍后重试。':
    'Unable to get the Agent Preset settings right now. Try again later.',
  '智能体预设修改失败，请稍后重试。': 'Couldn’t change the Agent Preset. Try again later.',
  '智能体预设命令仅支持纯文字，请移除图片后重试。':
    'Agent Preset commands support text only; remove images and try again.',

  // model-command.mjs
  '用法：/model <序号> 或 /model <provider>/<model>': 'Usage: /model <index> or /model <provider>/<model>',
  '用法：/model <序号或 provider/model> [推理等级ID]':
    'Usage: /model <index or provider/model> [reasoning effort ID]',
  '用法：/models（不带参数）': 'Usage: /models (no arguments)',
  '用法：/reasoning [序号、等级ID或 --default]':
    'Usage: /reasoning [index, effort ID, or --default]',
  '用法：/reasoninglist 或 /reasonings（不带参数）':
    'Usage: /reasoninglist or /reasonings (no arguments)',
  '模型序号无效：{input}': 'Invalid model index: {input}',
  '请发送 /models 查看并输入有效的正整数序号。':
    'Send /models to view the list and enter a valid positive integer index.',
  '推理等级序号无效：{input}': 'Invalid reasoning effort index: {input}',
  '请发送 /reasoninglist 查看并输入有效的正整数序号。':
    'Send /reasoninglist and enter a valid positive integer index.',
  '可用模型：': 'Available models:',
  '可用推理等级：': 'Available reasoning efforts:',
  '可用推理等级：{efforts}': 'Available reasoning efforts: {efforts}',
  '当前没有可用模型，请先在 Wisle 桌面端配置模型。': 'No models are currently available. Configure models in Wisle Desktop first.',
  '以下模型提供商暂时不可用：': 'The following model providers are temporarily unavailable:',
  '切换模型：/model <序号>': 'To switch models: /model <index>',
  '切换模型：/model <序号> [推理等级ID]':
    'Switch model: /model <index> [reasoning effort ID]',
  '当前模型：': 'Current model:',
  '当前推理等级：{effort}': 'Current reasoning effort: {effort}',
  '默认（由模型或提供商决定）': 'Default (determined by the model or provider)',
  '（当前、默认）': ' (current, default)',
  '（默认）': ' (default)',
  '查看全部模型：/models': 'See all models: /models',
  '查看可用推理等级：/reasoninglist': 'See reasoning efforts: /reasoninglist',
  '切换推理等级：/reasoning <序号或等级ID>':
    'Switch reasoning effort: /reasoning <index or effort ID>',
  '恢复默认等级：/reasoning --default': 'Restore the default effort: /reasoning --default',
  '当前聊天还没有会话。': 'This chat has no session yet.',
  '请先发送一条普通消息创建会话。': 'Send a regular message first to create a session.',
  '查看模型：/models': 'View models: /models',
  '选择模型：/model <序号>': 'Select a model: /model <index>',
  '当前任务正在运行，请等待完成或先发送 /stop。':
    'A task is currently running; wait for it to finish or send /stop first.',
  '当前聊天绑定的会话已不存在，请重试。':
    'The session bound to this chat no longer exists; try again.',
  '无法切换该模型（暂不可用或不支持当前会话图片），请用 /models 重选。':
    'Couldn’t switch to this model (unavailable or doesn’t support images in this session). Use /models to pick another.',
  '无法切换推理等级，请用 /reasoninglist 查看可用项。':
    'Couldn’t switch the reasoning effort. Use /reasoninglist to see available options.',
  '当前聊天绑定的会话已发生变化，请重试。':
    'The session bound to this chat has changed; try again.',
  '获取模型列表已取消。': 'Fetching the model list was cancelled.',
  '获取推理等级列表已取消。': 'Fetching the reasoning effort list was cancelled.',
  '模型切换已取消。': 'The model switch was cancelled.',
  '推理等级切换已取消。': 'The reasoning effort switch was cancelled.',
  '暂时无法获取模型列表，请稍后重试。':
    'Unable to get the model list right now; try again later.',
  '暂时无法获取推理等级，请稍后重试。':
    'Unable to get reasoning efforts right now; try again later.',
  '模型切换失败，请稍后重试。': 'Couldn’t switch the model. Try again later.',
  '推理等级切换失败，请稍后重试。':
    'Couldn’t switch the reasoning effort. Try again later.',
  '模型命令仅支持纯文字，请移除图片后重试。':
    'Model commands support text only; remove images and try again.',
  '模型和推理等级命令仅支持纯文字，请移除图片后重试。':
    'Model and reasoning effort commands support text only; remove images and try again.',
  '当前任务正在等待你的回答或审批。': 'The current task is waiting for your answer or approval.',
  '请先处理当前请求，或者发送 /stop 停止任务。':
    'Handle the current request first, or send /stop to stop the task.',
  '没有找到模型：{model}。请发送 /models 查看可用模型。': 'Model not found: {model}. Send /models to view available models.',
  '请发送 /models 查看可用模型。': 'Send /models to view available models.',
  '模型不支持推理等级：{effort}。请发送 /reasoninglist 查看可用项。': 'This model does not support reasoning effort: {effort}. Send /reasoninglist to see available options.',
  '该模型不提供可切换的推理等级。':
    'This model does not provide switchable reasoning efforts.',
  '模型已切换为：\n{model}\n\n后续消息将使用该模型。':
    'Model switched to:\n{model}\n\nSubsequent messages will use this model.',
  '模型已切换为：\n{model}\n推理等级：{effort}\n\n后续消息将使用该模型和推理等级。':
    'Model switched to:\n{model}\nReasoning effort: {effort}\n\nSubsequent messages will use this model and reasoning effort.',
  '推理等级已切换为：\n{effort}\n\n当前模型：{model}\n后续消息将使用该推理等级。':
    'Reasoning effort switched to:\n{effort}\n\nCurrent model: {model}\nSubsequent messages will use this reasoning effort.',

  // compact-command.mjs
  '用法：/compact（不带参数）': 'Usage: /compact (no arguments)',
  '暂无可压缩的历史记录。': 'No compactable history yet.',
  '当前会话正在生成回复或执行压缩，请稍后重试。':
    'The current session is generating a reply or compacting; try again later.',
  '上下文压缩已取消。': 'Context compaction was cancelled.',
  '压缩期间会话历史发生变化，本次未修改会话，请重试。':
    'The session history changed during compaction; the session was not modified this time, try again.',
  '未能生成有效的压缩摘要，本次未修改会话。':
    'Compaction couldn’t produce a valid summary. The session wasn’t modified.',
  '上下文压缩未正常完成，部分会话历史可能已变化，请检查会话后再重试。':
    'Context compaction did not finish cleanly; some session history may have changed. Inspect the session before retrying.',
  '上下文已压缩，但会话保存失败。请重试。': 'Compaction finished, but the session couldn’t be saved. Try again.',
  '已压缩 {count} 条历史记录（约 {tokens} 个 Token）。':
    'Compacted {count} history items (~{tokens} tokens).',
  '上下文压缩完成。': 'Context compaction completed.',
  '上下文压缩失败，请稍后重试。': 'Context compaction failed. Try again later.',
  '当前聊天绑定的会话已不存在，请发送新消息开启会话。':
    'The session bound to this chat no longer exists; send a new message to start a session.',
  '当前会话正在生成回复，请稍后重试。':
    'The current session is generating a reply; try again later.',
  '当前版本暂不支持从机器人执行上下文压缩。':
    'This version does not support running context compaction from a bot yet.',
  '当前机器人没有可用会话，请先发送一条消息。': 'This bot has no active session. Send a message first.',
  '当前聊天还没有可压缩的会话，请先发送一条消息。':
    'This chat has no session to compact yet; send a message first.',
  '当前机器人暂不支持上下文压缩。': 'This bot does not support context compaction yet.',
  '当前未启用 /compact 命令，请确认上下文压缩功能已开启。':
    'The /compact command is not enabled; make sure context compaction is turned on.',

  // control-command.mjs
  '用法：/stop（不带参数）': 'Usage: /stop (no arguments)',
  '用法：/version（不带参数）': 'Usage: /version (no arguments)',
  '用法：/steer <补充指令>': 'Usage: /steer <additional instruction>',
  '控制命令仅支持纯文字，请移除图片后重试。':
    'Control commands support text only; remove images and try again.',
  '当前聊天没有正在运行的任务。': 'This chat has no running task.',
  '已请求停止当前任务。': 'Stop requested for the current task.',
  '当前聊天没有正在运行的任务，请直接发送普通消息。':
    'This chat has no running task; just send a regular message.',
  '当前聊天没有绑定会话，无法补充指令。请先发送 /session 绑定会话。':
    'No session is bound to this chat, so an instruction can’t be steered. Send /session to bind one first.',
  '任务已结束，无法补充指令；请直接发消息开始新任务。':
    'The task has ended and can’t be steered. Send a message to start a new task.',
  '已提交补充指令，智能体会在下一步读取。':
    'Additional instruction submitted; the agent will read it at the next step.',
};
