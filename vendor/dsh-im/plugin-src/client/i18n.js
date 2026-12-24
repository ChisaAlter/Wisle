import * as React from 'react';

export const IM_LOCALE_NAMESPACE = 'dsh-im';

const EN = Object.freeze({
  '$locale': 'en',
  'IM 机器人': 'IM bots',
  'IM 机器人设置': 'IM bot settings',
  '消息渠道': 'Channels',
  'IM 渠道': 'IM channels',
  '让 Wisle 触手可及': 'Connecting Wisle',
  '当前版本': 'Current version',
  'AI Office': 'AI Office',
  '（实验功能）': '(Experimental)',
  'AI Office 设置': 'AI Office settings',
  'AI Office 设置暂不可用，请检查后台连接': 'AI Office settings are currently unavailable; check the background connection',
  '正在加载 AI Office…': 'Loading AI Office…',
  '尚未配置': 'Not configured',
  '已连接 Office': 'Connected to Office',
  '已配置': 'Configured',
  '等待重连': 'Waiting to reconnect',
  '凭据缺失': 'Credential missing',
  '最近心跳': 'Last heartbeat',
  '最近事件': 'Last event',
  '重连次数': 'Reconnects',
  '待处理任务': 'Pending jobs',
  '运行中任务': 'Running jobs',
  '已完成任务': 'Completed jobs',
  '尚无': 'None yet',
  '设备连接': 'Device connection',
  '令牌仅存本机': 'Token stored locally',
  '服务地址': 'Server URL',
  '设备标识': 'Device ID',
  '设备令牌': 'Device token',
  '一次性设备令牌': 'One-time device token',
  '已保存（留空不变）': 'Saved (leave blank to keep)',
  '最大并发': 'Max concurrency',
  '心跳间隔（秒）': 'Heartbeat interval (seconds)',
  '工作区映射': 'Workspace mappings',
  '指令预设映射': 'Instruction preset mappings',
  '保存并连接': 'Save and connect',
  '测试连接': 'Test connection',
  '测试中…': 'Testing…',
  '重新连接': 'Reconnect',
  '移除连接': 'Remove connection',
  '连接测试通过。': 'Connection test passed.',
  '配置已保存。': 'Configuration saved.',
  '连接测试未完成，请重试。': 'Connection test wasn’t confirmed. Try again.',
  '未能移除连接配置，请重试。': 'Couldn’t remove the connection. Try again.',
  '连接已移除。': 'Connection removed.',
  '复制失败，请手动复制。': 'Couldn’t copy. Copy it manually.',

  '接口地址预览': 'Endpoint preview',
  '按服务地址自动生成': 'Auto-derived from URL',
  '请输入有效的 HTTPS 服务地址。': 'Enter a valid HTTPS server address.',
  '未找到 Office Hook 接口（HTTP 404），请核对服务地址和部署状态。': 'Office endpoint not found (HTTP 404). Check the server address and deployment.',
  '工作区映射每行需使用「别名=路径」格式': 'Each workspace mapping must use alias=path format',
  '指令预设映射每行需使用「别名=指令」格式': 'Each instruction preset mapping must use alias=instruction format',
  'action-items=转换为负责人、截止时间和验收标准明确的工单': 'action-items=Turn this into tasks with a clear owner, deadline, and acceptance criteria',
  'AI Office 拒绝了设备令牌，请检查后重试。': 'AI Office rejected the device token. Check it and try again.',
  'AI Office Connector 版本不兼容，请更新后重试。': 'The AI Office Connector version is incompatible. Update it and try again.',
  '暂时无法访问 AI Office，请检查网络或服务地址后重试。': 'Can’t reach AI Office right now. Check your network or server URL and try again.',
  'AI Office 连接已中断，请重新连接。': 'AI Office connection was interrupted. Reconnect to resume.',
  '帮助与反馈 · 前往 GitHub': 'Help & feedback · Open GitHub',
  '请改用 localhost 重新打开': 'Reopen with localhost',
  '页面会在当前端口重新打开，机器人配置不会改变。': 'The page will reopen on the current port. Your bot configuration will not change.',
  '使用 localhost 重新打开': 'Reopen with localhost',
  '当前地址与浏览器本机请求验证不兼容，请点击上方按钮改用 localhost 打开。': 'This address isn’t compatible with browser local-request checks. Click above to reopen with localhost.',
  '微信': 'WeChat',
  '飞书': 'Feishu',
  '钉钉': 'DingTalk',
  '企业微信': 'WeCom',
  '微信机器人': 'WeChat bot',
  '飞书机器人': 'Feishu bot',
  '钉钉机器人': 'DingTalk bot',
  '企业微信机器人': 'WeCom bot',
  'QQ 机器人': 'QQ bot',
  'WhatsApp 机器人': 'WhatsApp bot',
  'WhatsApp 账号': 'WhatsApp account',
  '微信设置': 'WeChat settings',
  '飞书机器人设置': 'Feishu bot settings',
  '群聊响应方式': 'Group response mode',
  '仅 @机器人时响应（推荐）': '@Mention only (recommended)',
  '全部群消息': 'All group messages',
  '响应所有群消息': 'Respond to all group messages',
  '响应所有群消息（需飞书敏感权限）': 'Respond to all group messages (requires a sensitive Feishu scope)',
  '重新授权': 'Reauthorize',
  '去授权': 'Authorize',
  '重新授权群消息权限': 'Reauthorize group-message permission',
  '授权群消息权限': 'Authorize group-message permission',
  '正在准备授权…': 'Preparing authorization…',
  '正在准备…': 'Preparing…',
  '尚未确认群消息权限，请完成飞书授权。': 'Group message scope unconfirmed; complete Feishu authorization.',
  '私聊始终响应；群聊仅处理明确 @当前机器人的消息。': 'Direct messages always work; group chats require an explicit @mention of this bot.',
  '需在飞书为该机器人开通“获取群组中所有消息”权限（im:message.group_msg）；开通后，机器人会处理群聊中的所有可见消息。': 'Grant this bot the “Read all messages in associated group chat” Feishu scope (im:message.group_msg); once granted, it will process every visible group message.',
  '群聊响应方式修改失败，请重试。': 'Could not update the group response mode. Try again.',
  '群消息权限授权失败，请重试。': 'Could not authorize group-message permission. Try again.',
  '钉钉设置': 'DingTalk settings',
  '企业微信设置': 'WeCom settings',
  '扫码连接机器人': 'Scan to connect a bot',
  '正在连接': 'Connecting',
  '手动连接': 'Manual setup',
  '收起凭据': 'Hide credentials',
  '收起设置': 'Hide setup',
  '连接机器人': 'Connect bot',
  '开始连接': 'Start setup',
  '在线': 'Online',
  '已连接': 'Connected',
  '正在连接…': 'Connecting…',
  '尚未连接': 'Not connected yet',
  '连接中': 'Connecting',
  '连接中断': 'Disconnected',
  '需要处理': 'Needs attention',
  '状态未知': 'Unknown status',
  '离线': 'Offline',
  '已断开': 'Disconnected',
  '查看消息通道说明': 'View message channel details',
  '最近检查': 'Last checked',
  '最近一条消息处理失败': 'Latest message failed',
  '错误码': 'Code',
  '参考号': 'Reference',
  '当前工作区': 'Current workspace',
  '选择目录': 'Choose folder',
  '选择工作区目录': 'Select workspace folder',
  '当前目录': 'Current folder',
  '主目录': 'Home',
  '正在准备目录选择器…': 'Preparing folder picker…',
  '正在读取目录…': 'Loading folders…',
  '这个目录中没有子文件夹。': 'This folder has no subfolders.',
  '此目录的子文件夹过多，仅显示前一部分。': 'This folder has too many subfolders; only the first group is shown.',
  '无法读取目录，请重试。': 'Could not load the folder. Try again.',
  '重试': 'Retry',
  '显示隐藏文件夹': 'Show hidden folders',
  '切换工作区后，此机器人的现有会话将重置。': 'Switching workspaces resets this bot’s existing sessions.',
  '切换中…': 'Switching…',
  '选择此目录': 'Select this folder',
  '工作区绝对路径': 'Absolute workspace path',
  '/绝对路径/到/工作区': '/absolute/path/to/workspace',
  '修改': 'Change',
  '保存': 'Save',
  '保存中…': 'Saving…',
  '未设置': 'Not set',
  '工作区修改失败，请重试。': 'Could not update the workspace. Try again.',
  '请输入工作区绝对路径。': 'Enter an absolute workspace path.',
  '工作区必须是绝对路径。': 'The workspace must be an absolute path.',
  '工作区路径不存在。': 'The workspace path does not exist.',
  '工作区路径必须指向一个目录。': 'The workspace path must point to a directory.',
  '找不到该机器人，请刷新后重试。': 'Bot not found. Refresh and try again.',
  '智能体预设': 'Agent preset',
  '查看智能体预设说明': 'View agent preset help',
  '跟随默认': 'Default',
  '（已不可用）': ' (unavailable)',
  '仅对新建会话生效；已有会话请先发送 /new。': 'Applies to new sessions only; send /new in existing sessions.',
  '当前智能体预设已不可用，请重新选择或跟随默认。': 'The current agent preset is unavailable. Choose another preset or use Default.',
  '智能体预设修改失败，请重试。': 'Could not update the agent preset. Try again.',
  '请选择智能体预设。': 'Choose an agent preset.',
  '智能体预设无效，请重新选择。': 'Invalid agent preset. Choose another one.',
  '智能体预设不可用，请重新选择。': 'Agent preset is unavailable. Choose another one.',
  '尚未检查': 'Not checked yet',
  '刚刚': 'Just now',
  '检查连接': 'Check connection',
  '检查中…': 'Checking…',
  '连接检查失败，请稍后重试。': 'Connection check failed. Try again later.',
  '测试消息已发送，请到对应机器人会话中确认。': 'Test message sent. Check the matching bot conversation.',
  '连接检查完成。机器人尚未收到可用于测试的私聊消息。': 'Connection check completed. The bot has not received a direct message it can use for testing.',
  '连接检查完成，但测试消息发送失败。': 'Connection check completed, but the test message could not be sent.',
  '测试消息已发送，请到飞书会话中确认。': 'Test message sent. Check the Feishu conversation.',
  '测试消息已发送，请到 WhatsApp 自聊会话中确认。': 'Test message sent. Check the WhatsApp self-chat.',
  '连接检查完成，但当前没有可用的 WhatsApp 自聊会话。': 'Connection check completed, but no WhatsApp self-chat is available.',
  '钉钉连接检查完成，测试消息已发送。': 'DingTalk connection check completed and the test message was sent.',
  '钉钉连接检查完成，但测试消息发送失败。': 'DingTalk connection check completed, but the test message could not be sent.',
  '微信连接检查完成，测试消息已发送。': 'WeChat connection check completed and the test message was sent.',
  '微信连接检查完成，但测试消息发送失败。': 'WeChat connection check completed, but the test message could not be sent.',
  '企业微信连接检查完成，测试消息已发送。': 'WeCom connection check completed and the test message was sent.',
  '企业微信连接检查完成，但测试消息发送失败。': 'WeCom connection check completed, but the test message could not be sent.',
  '重试连接': 'Reconnect',
  '重试中…': 'Retrying…',
  '确认移除': 'Remove',
  '正在移除…': 'Removing…',
  '保留机器人': 'Keep bot',
  '保留账号': 'Keep account',
  '取消': 'Cancel',
  '放弃': 'Discard',
  '关闭': 'Close',
  '立即重试': 'Retry now',
  '重新读取': 'Reload',
  '重新生成': 'Generate new',
  '重新生成二维码后继续': 'Generate a new QR code to continue',
  '刷新二维码': 'Refresh QR code',
  '刷新中…': 'Refreshing…',
  '换一个二维码': 'Get another QR code',
  '继续连接': 'Continue connecting',
  '连接': 'Connect',
  '验证并连接': 'Verify and connect',
  '验证连接中…': 'Verifying & connecting…',
  '正在验证…': 'Verifying…',
  '操作失败，请稍后重试': 'The operation failed. Try again later.',
  '请稍后重试': 'Try again later.',
  '当前二维码有效时间': 'QR code expires in',
  '二维码有效时间': 'QR code expires in',
  '二维码已过期': 'QR code expired',
  '二维码已失效': 'QR code expired',
  '二维码已过期\n请重新生成': 'QR code expired\nGenerate a new one',
  '二维码图片正在生成…': 'Generating QR code…',
  '二维码正在生成…': 'Generating QR code…',
  '二维码正在自动刷新…': 'Refreshing QR code…',
  '二维码未就绪，请打开授权链接': 'The QR code is not ready. Open the authorization link.',
  '二维码图片未就绪，请使用备用链接。': 'The QR code is not ready. Use the alternate link.',
  '二维码图片未就绪，请重新生成。': 'The QR code is not ready. Generate a new one.',
  '等待刷新': 'Waiting to refresh',
  '正在刷新二维码': 'Refreshing QR code',
  '打开备用链接': 'Open alternate link',
  '生成二维码': 'Generate QR code',
  '生成微信二维码': 'Generate WeChat QR code',
  '生成飞书二维码': 'Generate Feishu QR code',
  '生成钉钉二维码': 'Generate DingTalk QR code',
  '生成企业微信二维码': 'Generate WeCom QR code',
  '生成 QQ 二维码': 'Generate QQ QR code',
  '正在生成二维码…': 'Generating QR code…',
  '正在准备授权二维码': 'Preparing authorization QR code',
  '正在准备权限授权二维码': 'Preparing permission authorization QR code',
  '正在准备微信二维码': 'Preparing WeChat QR code',
  '正在添加新机器人': 'Adding a new bot',
  '正在申请钉钉授权二维码…': 'Requesting DingTalk authorization QR code…',
  '正在申请企业微信二维码…': 'Requesting WeCom QR code…',
  '正在申请 QQ 二维码…': 'Requesting QQ QR code…',
  '正在生成 WhatsApp 二维码': 'Generating WhatsApp QR code',
  '扫码，创建第一个飞书机器人': 'Scan to create your first Feishu bot',
  '扫码仅新增一个机器人，已有机器人不受影响。': 'Scanning adds one bot; existing bots keep working normally.',
  '无需手动填 App ID，可添加多个机器人。': 'No App ID needed. You can add multiple bots.',
  '使用飞书扫码创建机器人': 'Scan with Feishu to create a bot',
  '刷新二维码后继续': 'Refresh the QR code to continue',
  '打开飞书移动端，使用扫一扫扫描二维码': 'Open Feishu on your phone and scan the QR code',
  '核对应用名称与权限范围，并确认创建': 'Review the app name and permissions, then confirm',
  '保持本页打开，等待新机器人连接就绪': 'Keep this page open until the new bot is connected',
  '在飞书中打开': 'Open in Feishu',
  '取消添加': 'Cancel',
  '使用飞书扫码补全权限': 'Scan with Feishu to complete permissions',
  '使用飞书确认群消息权限': 'Confirm group-message permission with Feishu',
  '仅更新现有应用，不新建应用；确认后自动开启「全部群消息」。': 'Updates this app only without creating a new one; turns on All group messages once confirmed.',
  '核对现有应用，并确认“获取群组中所有消息”权限': 'Review the existing app and confirm the “Read all messages in associated group chat” permission',
  '保持本页打开，等待权限生效并自动切换响应方式': 'Keep this page open while the permission takes effect and the response mode switches automatically',
  '取消授权': 'Cancel authorization',
  '已确认，正在启用全部消息模式': 'Confirmed. Enabling all-message mode',
  '正在保存设置并重连此机器人，当前无法取消，不影响其他机器人。': 'Saving settings and reconnecting this bot. Can’t cancel now; other bots stay online.',
  '正在开启全部消息并重连，当前无法取消，不影响其他机器人。': 'Enabling all-message mode and reconnecting. Can’t cancel now; other bots stay online.',
  '正在为现有飞书应用申请群消息权限二维码，请稍候。': 'Requesting a group-message permission QR code for the existing Feishu app…',
  '群消息权限尚未开通': 'Group-message permission wasn’t granted',
  '仅补齐缺失的卡片与媒体权限，不新建应用；完成后将短暂重连。': 'Adds only missing card and media permissions without creating a new app; reconnects briefly afterward.',
  '核对现有应用名称，并确认只新增当前缺少的上述配置': 'Review the existing app name and confirm that only the missing items described above are added',
  '保持本页打开，等待权限补全完成': 'Keep this page open until permissions are complete',
  '取消补全': 'Cancel setup',
  '已确认，正在完成权限配置': 'Confirmed. Completing permissions',
  '正在准备权限补全二维码': 'Preparing the permission-completion QR code',
  '正在保存权限并重连此机器人，当前无法取消，不影响其他机器人。': 'Saving permissions and reconnecting this bot. Can’t cancel now; other bots stay online.',
  '正在为现有飞书应用申请一次性更新二维码，请稍候。': 'Requesting a one-time update QR code for the existing Feishu app…',
  '权限与回调尚未补全': 'Permissions and callback setup didn’t finish',
  '补全权限': 'Complete permissions',
  '补全范围': 'Completion scope',
  '增量补全缺失的消息图片/文件读写权限，不会创建新应用。': 'Adds only missing message media permissions; does not create a new app.',
  '等待扫码…': 'Waiting for scan…',
  '飞书返回的二维码与当前机器人不匹配，请重新扫码。': 'Feishu returned a QR code for a different bot. Scan again.',
  '飞书返回的权限信息不完整，请重试。': 'Feishu returned incomplete permission information. Try again.',
  '飞书返回的应用更新信息不完整，请重试。': 'Feishu returned incomplete app-update information. Try again.',
  '飞书返回的机器人信息不完整，请重试。': 'Feishu returned incomplete bot information. Try again.',
  '飞书返回的注册进度与当前操作不匹配，请重试。': 'Feishu returned registration progress for a different operation. Try again.',
  '此机器人': 'this bot',
  '已取消权限补全。': 'Permission setup was cancelled.',
  '已取消群消息权限授权。': 'Group-message permission authorization was cancelled.',
  '权限已更新，但暂未确认连接状态，请点击检查连接。': 'Permissions updated, but connection isn’t confirmed yet. Click Check connection.',
  '群消息权限已更新，但暂未确认连接状态，请点击检查连接。': 'Group-message permission updated, but connection isn’t confirmed yet. Click Check connection.',
  '飞书权限补全失败，请重试。': 'Couldn’t complete Feishu permissions. Try again.',
  '飞书群消息权限开通失败，请重试。': 'Couldn’t grant the Feishu group-message permission. Try again.',
  '请先完成当前飞书授权操作，再开通群消息权限。': 'Finish the current Feishu authorization before granting group-message permission.',
  '已确认，正在连接新机器人': 'Confirmed. Connecting the new bot',
  '正在保存凭据并检查新机器人的连接，其他机器人不会中断。': 'Saving credentials and checking the new bot connection. Existing bots will not be interrupted.',
  '正在向飞书申请一次性授权二维码，请稍候。': 'Requesting a one-time authorization QR code from Feishu…',
  '新机器人尚未添加完成': 'The new bot wasn’t added',
  '新飞书机器人已连接，可以开始聊天。': 'The new Feishu bot is connected and ready to chat.',
  '飞书应用创建失败，请重试。': 'Couldn’t create the Feishu app. Try again.',
  '机器人已创建，但暂未确认连接状态，请点击检查连接。': 'Bot created, but connection isn’t confirmed yet. Click Check connection.',
  '机器人仍未连接': 'The bot is still offline',
  '机器人尚未连接': 'The bot is not connected yet',
  '连接运行正常': 'Connection is healthy',
  '应用标识已安全保存': 'App identifier stored securely',
  '机器人标识已安全保存': 'Bot identifier stored securely',
  '已安全保存': 'Stored securely',
  '已连接的微信账号': 'Connected WeChat accounts',
  '已连接的机器人': 'Connected bots',
  '已连接的钉钉机器人': 'Connected DingTalk bots',
  '已连接的企业微信机器人': 'Connected WeCom bots',
  '已连接的 QQ 机器人': 'Connected QQ bots',
  '已连接的 WhatsApp 机器人': 'Connected WhatsApp bots',
  '使用手机微信扫描二维码': 'Scan with WeChat on your phone',
  '扫码连接微信': 'Connect WeChat via QR code',
  '打开手机微信并扫描左侧二维码': 'Open WeChat on your phone and scan the QR code',
  '在微信中确认连接该机器人': 'Confirm the bot connection in WeChat',
  '保持本页打开，等待机器人自动连接': 'Keep this page open while the bot connects',
  '等待微信扫码': 'Waiting for WeChat scan',
  '需要配对码': 'Pairing code required',
  '输入手机微信显示的数字': 'Enter the number shown in WeChat',
  '微信配对码': 'WeChat pairing code',
  '已扫码，请在手机上确认': 'Scanned. Confirm on your phone',
  '配对码已提交，正在等待微信确认。': 'Pairing code submitted. Waiting for WeChat confirmation.',
  '配对码仅用于本次安全验证，不会写入配置或日志。': 'Used only for this verification step and never stored in config or logs.',
  '正在保存凭据并连接微信。': 'Saving credentials and connecting to WeChat.',
  '微信已确认，正在启动消息连接': 'Confirmed in WeChat. Starting the message connection',
  '微信已授权，但无法读取登录凭据。请重启 Wisle 后重试。': 'WeChat was authorized, but the login credential couldn’t be read. Restart Wisle and try again.',
  '微信已授权，但无法保存登录凭据。请检查磁盘空间和权限后重试。': 'WeChat was authorized, but the login credential couldn’t be saved. Check disk space and permissions, then try again.',
  '微信已授权，但无法保存账号配置。请检查磁盘空间和权限后重试。': 'WeChat was authorized, but the account configuration couldn’t be saved. Check disk space and permissions, then try again.',
  '微信已授权，但无法初始化账号状态或工作区。请检查工作区是否可用后重试。': 'WeChat was authorized, but the account state or workspace couldn’t be initialized. Check that the workspace is available and try again.',
  '微信已授权，但无法连接到 Wisle 本地服务。请重启 Wisle 后重试。': 'WeChat was authorized, but it couldn’t connect to the local Wisle service. Restart Wisle and try again.',
  '微信已授权，但连接 Wisle 超时。请确认 Wisle 运行正常后重试。': 'WeChat was authorized, but connecting to Wisle timed out. Make sure Wisle is running normally and try again.',
  '微信已授权，但 Wisle 拒绝了本地连接。请重启 Wisle 后重试。': 'WeChat was authorized, but Wisle refused the local connection. Restart Wisle and try again.',
  '微信已授权，但无法连接到 Wisle。请重启 Wisle 后重试。': 'WeChat was authorized, but it couldn’t connect to Wisle. Restart Wisle and try again.',
  '微信已授权，但 Wisle 服务出错。请重启 Wisle 后重试。': 'WeChat was authorized, but the Wisle service returned an error. Restart Wisle and try again.',
  '微信已授权，但 Wisle 返回了无法识别的响应。请重启 Wisle 后重试。': 'WeChat was authorized, but Wisle returned an unrecognized response. Restart Wisle and try again.',
  '微信已授权，但 Wisle 拒绝了连接请求。请重启 Wisle 后重试。': 'WeChat was authorized, but Wisle rejected the connection request. Restart Wisle and try again.',
  '微信已授权，但连接 Wisle 时发生错误。请重启 Wisle 后重试。': 'WeChat was authorized, but an error occurred while connecting to Wisle. Restart Wisle and try again.',
  '微信已授权，但消息连接初始化失败。请重启 Wisle 后重试。': 'WeChat was authorized, but the message connection couldn’t be initialized. Restart Wisle and try again.',
  '微信已授权，但激活连接时发生错误。请重启 Wisle 后重试。': 'WeChat was authorized, but an error occurred while activating the connection. Restart Wisle and try again.',
  '微信已连接，可以开始向机器人发消息。': 'WeChat is connected and ready for messages.',
  '此微信账号已连接并保持在线。': 'This WeChat account is connected and online.',
  '微信账号及本机凭据已移除。': 'The WeChat account and local credentials were removed.',
  '已取消微信连接。': 'WeChat setup was cancelled.',
  '正在连接微信服务。': 'Connecting to WeChat…',
  '微信连接': 'WeChat connection',
  '扫码创建并连接机器人': 'Scan to create and connect a bot',
  '使用钉钉 App 完成机器人授权': 'Authorize the bot with the DingTalk app',
  '使用已加入企业/组织的钉钉账号扫描左侧二维码': 'Scan the QR code with a DingTalk account that belongs to an organization',
  '在授权页点击“一键创建新机器人”': 'Select “Create new bot” on the authorization page',
  '请勿关闭本页，钉钉完成授权后将自动继续。': 'Keep this page open. Setup will continue after DingTalk authorization.',
  '等待钉钉扫码授权': 'Waiting for DingTalk authorization',
  '授权已确认，正在创建钉钉机器人': 'Authorized. Creating the DingTalk bot',
  '正在确认钉钉授权': 'Confirming DingTalk authorization',
  '正在检查钉钉连接，成功后会自动显示为在线。': 'Checking the DingTalk connection. It will appear online when ready.',
  '钉钉机器人已连接，可以开始发送消息。': 'The DingTalk bot is connected and ready for messages.',
  '此钉钉机器人已连接并保持在线。': 'This DingTalk bot is connected and online.',
  '钉钉连接': 'DingTalk connection',
  '使用企业微信 App 扫码创建智能机器人': 'Scan with WeCom to create an AI bot',
  '使用企业微信 App 完成智能机器人授权': 'Authorize the AI bot with WeCom',
  '打开企业微信 App，扫描左侧二维码': 'Open WeCom and scan the QR code',
  '在腾讯授权页面确认创建智能机器人': 'Confirm bot creation on the Tencent authorization page',
  '返回这里等待连接完成': 'Return here and wait for the connection to complete',
  '等待企业微信 App 扫码': 'Waiting for WeCom scan',
  '企业微信已授权，正在连接机器人': 'Authorized in WeCom. Connecting the bot',
  '正在保存凭据并连接企业微信消息服务。': 'Saving credentials locally and connecting to WeCom messages.',
  '企业微信连接': 'WeCom connection',
  '使用手机 QQ 扫码创建并连接机器人': 'Scan with mobile QQ to create and connect a bot',
  '使用手机 QQ 完成机器人连接': 'Complete bot setup with mobile QQ',
  '打开手机 QQ，扫描左侧二维码': 'Open mobile QQ and scan the QR code',
  '在腾讯授权页面确认创建或连接机器人': 'Confirm bot creation or connection on the Tencent authorization page',
  '等待手机 QQ 扫码': 'Waiting for mobile QQ scan',
  'QQ 已授权，正在连接机器人': 'Authorized in QQ. Connecting the bot',
  '正在保存凭据并启动 QQ 消息连接。': 'Saving credentials locally and starting the QQ connection.',
  '使用手机 WhatsApp 扫描二维码即可连接。': 'Scan the QR code with WhatsApp to connect.',
  '用手机 WhatsApp 扫描二维码': 'Scan with WhatsApp on your phone',
  '打开 WhatsApp → 设置 → 已关联设备': 'Open WhatsApp → Settings → Linked devices',
  '点击“关联设备”并扫描左侧二维码': 'Select “Link a device” and scan the QR code',
  '等待 WhatsApp 扫码': 'Waiting for WhatsApp scan',
  '已扫码，正在连接 WhatsApp': 'Scanned. Connecting WhatsApp',
  '正在建立安全的关联设备会话。': 'Creating a secure linked-device session.',
  '关联设备正在连接 Wisle。': 'Linking the device to Wisle.',
  'WhatsApp Web 关联设备运行正常': 'WhatsApp linked device is healthy',
  '查看 WhatsApp 访问模式说明': 'View WhatsApp access mode details',
  'WhatsApp 访问模式': 'WhatsApp access mode',
  '仅自己': 'Only me',
  '指定联系人': 'Selected contacts',
  '开放响应': 'Open responses',
  '仅自己（默认）': 'Only me (default)',
  '已生效：': 'Active: ',
  '仅响应发给自己的消息': 'Self-chat messages only',
  '响应与自己的聊天和白名单私聊，忽略群聊': 'Self-chat and allowlisted DMs; ignores groups',
  '响应全部私聊、本人群消息及群内提及/回复': 'All DMs, own group messages, and group mentions/replies',
  '私聊白名单': 'DM allowlist',
  '每行一个含国家或地区代码的号码': 'One number with country or region code per line',
  '仅指定联系人模式使用白名单，切换模式时会保留。': 'Only Selected contacts uses the allowlist; it is retained when modes change.',
  '白名单为空；保存后将只接受自聊消息。': 'The allowlist is empty; only self-chat messages will be accepted after saving.',
  '电话号码必须包含国家或地区代码，每行一个。': 'Each phone number must include a country or region code on its own line.',
  'WhatsApp 访问设置暂不可用，请刷新后重试。': 'WhatsApp access settings are unavailable. Refresh and try again.',
  'WhatsApp 访问设置保存失败，请重试。': 'Couldn’t save WhatsApp access settings. Try again.',
  'Telegram 连接': 'Telegram connection',
  ' Discord 连接': ' Discord connection',
  'Discord 连接': 'Discord connection',
  ' Slack 连接': ' Slack connection',
  'Slack 连接': 'Slack connection',
  '连接 Telegram 机器人': 'Connect a Telegram bot',
  '填写 @BotFather 生成的 Bot Token 即可连接。': 'Connect using a Bot Token from @BotFather.',
  '填写 @BotFather 生成的 Bot Token': 'Enter the Bot Token from @BotFather',
  '访问模式': 'Access mode',
  '访问设置': 'Access settings',
  'Telegram 访问模式': 'Telegram access mode',
  '查看 Telegram 访问模式说明': 'View Telegram access mode details',
  '忽略群聊，私聊仅限白名单用户': 'Ignores groups; allowlisted DMs only',
  '私聊直接响应，群聊仅响应提及或回复': 'Responds to DMs and group mentions/replies',
  '安全模式': 'Safe mode',
  '兼容模式': 'Compatible mode',
  '已生效：安全模式': 'Active: Safe mode',
  '已生效：兼容模式': 'Active: Compatible mode',
  '模式': 'Mode',
  '兼容模式（默认）': 'Compatible (default)',
  '安全模式（白名单）': 'Safe (allowlist)',
  '每行一个数字 User ID': 'One numeric User ID per line',
  '白名单为空；保存后该机器人会拒绝所有入站消息。': 'The allowlist is empty; this bot will reject all inbound messages after saving.',
  '正在保存…': 'Saving…',
  '保存访问设置': 'Save access settings',
  'User ID 必须是 1–16 位正整数，每行一个。': 'Each User ID must be a 1–16 digit positive integer on its own line.',
  'Telegram 访问设置暂不可用，请刷新后重试。': 'Telegram access settings are unavailable. Refresh and try again.',
  'Telegram 访问设置保存失败，请重试。': 'Couldn’t save Telegram access settings. Try again.',
  '连接 Discord 机器人': 'Connect a Discord bot',
  '在 Developer Portal 创建 Bot 后，填入 Bot Token 连接。': 'Create a bot in the Developer Portal, then enter its Bot Token.',
  '填写 Discord Developer Portal 的 Bot Token': 'Enter the Bot Token from the Discord Developer Portal',
  '连接 Slack 机器人': 'Connect a Slack bot',
  '先用 Manifest 创建并配置 Slack App': 'Create and configure a Slack app with the manifest',
  '复制配置并在 Slack 选 From a manifest 创建应用，再生成 connections:write App Token 并安装到工作区。': 'Copy the manifest, choose “From a manifest” in Slack, generate a connections:write App Token, and install to your workspace.',
  '复制 Manifest': 'Copy manifest',
  '已复制 Manifest': 'Manifest copied',
  '打开 Slack 创建页': 'Open Slack app creation',
  'Bot Token 取自 OAuth & Permissions；App Token 取自 Basic Information（需 connections:write）。': 'Bot Token: OAuth & Permissions · App Token: Basic Information (requires connections:write).',
  '用 App Manifest 创建应用，填入 Bot Token 和 App Token 连接。': 'Create an app with the manifest, then enter Bot Token and App Token.',
  'Slack 工作区': 'Slack workspace',
  'Bot Token 与 App Token': 'Bot Token and App Token',
  '填写 Bot Token': 'Enter bot token',
  '手动连接飞书机器人': 'Connect a Feishu bot manually',
  '手动连接钉钉机器人': 'Connect a DingTalk bot manually',
  '手动连接企业微信机器人': 'Connect a WeCom bot manually',
  '手动连接 QQ 机器人': 'Connect a QQ bot manually',
  '填写飞书开放平台 App ID': 'Enter the Feishu Open Platform App ID',
  '填写飞书开放平台 App Secret': 'Enter the Feishu Open Platform App Secret',
  '填写钉钉应用 Client ID': 'Enter the DingTalk Client ID',
  '填写钉钉应用 Client Secret': 'Enter the DingTalk Client Secret',
  '填写企业微信智能机器人 Bot ID': 'Enter the WeCom AI Bot ID',
  '填写企业微信智能机器人 Secret': 'Enter the WeCom AI Bot Secret',
  '填写 QQ 开放平台 AppID': 'Enter the QQ Open Platform AppID',
  '填写 QQ 开放平台 AppSecret': 'Enter the QQ Open Platform AppSecret',
  '扫码连接微信机器人': 'Connect a WeChat bot by QR code',
  '扫码连接飞书机器人': 'Connect a Feishu bot by QR code',
  '扫码连接钉钉机器人': 'Connect a DingTalk bot by QR code',
  '扫码连接企业微信机器人': 'Connect a WeCom bot by QR code',
  '扫码连接 QQ 机器人': 'Connect a QQ bot by QR code',
  '扫码连接 WhatsApp 机器人': 'Connect a WhatsApp bot by QR code',
  '使用 App ID 和 App Secret 连接飞书机器人': 'Connect a Feishu bot with App ID and App Secret',
  '使用 Client ID 和 Client Secret 连接钉钉机器人': 'Connect a DingTalk bot with Client ID and Client Secret',
  '使用 Bot ID 和 Secret 连接企业微信机器人': 'Connect a WeCom bot with Bot ID and Secret',
  '使用 AppID 和 AppSecret 连接 QQ 机器人': 'Connect a QQ bot with AppID and AppSecret',
  '使用 Manifest 和双 Token 连接 Slack 机器人': 'Connect a Slack bot with a manifest and two tokens',
  '使用 Bot Token 连接 Telegram 机器人': 'Connect a Telegram bot with a Bot Token',
  '使用 Bot Token 连接 Discord 机器人': 'Connect a Discord bot with a Bot Token',
  '取消设置': 'Cancel setup',
  '扫码确认后，凭据将加密保存至本机。': 'Credentials are saved locally after confirmation.',
  '请用已加入组织的账号扫码；未加入可在提示页创建或换账号。': 'Scan with a DingTalk account in an organization, or create one when prompted.',
  '请在手机确认授权；若显示配对数字，按页面提示输入即可。': 'Confirm on your phone. Enter the pairing number here if prompted.',
  '需使用已加入企业/组织的账号扫码，凭据将直接保存至本机。': 'Scan with an account that belongs to an organization; credentials are saved locally.',
  '通过腾讯官方扫码完成授权，无需手动填写凭据。': 'Authorize via Tencent QR code; no manual credentials required.',
  '通过企业微信官方扫码创建并自动连接，无需手动填写凭据。': 'Create and connect via WeCom QR code; no manual credentials required.',
  '将在腾讯页创建或连接 QQ 机器人，并把凭据安全保存至本机。': 'Creates or connects a QQ bot on Tencent’s page and saves its credentials locally.',
  '将在企业微信页创建智能机器人，并把凭据安全保存至本机。': 'Creates an AI bot on WeCom’s page and saves its credentials locally.',
  '从 Wisle 移除这个微信账号？': 'Remove this WeChat account from Wisle?',
  '这会停止消息连接，并删除本机保存的登录凭据、账号配置和会话关联。其他微信账号不受影响。': 'This stops the message connection and removes the locally stored login credentials, account configuration, and session links. Other WeChat accounts are not affected.',
  '将停止连接，删除本机配置与凭据。飞书开放平台中的应用不会被删除，其他机器人不受影响。': 'Stops the connection and deletes local config and credentials. The Feishu app isn’t deleted, and other bots aren’t affected.',
  '将停止连接，删除本机凭据、配置及会话关联。钉钉开放平台中的机器人不会被删除。': 'Stops the connection and deletes local credentials, config, and chat links. The bot in DingTalk isn’t deleted.',
  '将停止连接，删除本机凭据、配置及会话关联。企业微信中的机器人不会被删除。': 'Stops the connection and deletes local credentials, config, and chat links. The bot in WeCom isn’t deleted.',
  '将停止连接，删除本机凭据、配置及会话关联。腾讯平台中的机器人不会被删除。': 'Stops the connection and deletes local credentials, config, and chat links. The bot on Tencent’s platform isn’t deleted.',
  '这会停止消息连接，并删除本机保存的 WhatsApp 关联设备和会话关联。': 'This stops the message connection and removes the locally stored WhatsApp linked device and session links.',
  '正在读取飞书机器人列表': 'Loading Feishu bots',
  '正在读取飞书连接状态…': 'Loading Feishu connection status…',
  '正在读取微信连接状态…': 'Loading WeChat connection status…',
  '正在读取钉钉连接状态…': 'Loading DingTalk connection status…',
  '通过扫码把钉钉机器人连接到 Wisle': 'Connect a DingTalk bot to Wisle by QR code',
  '钉钉未返回扫码连接进度，请重试。': 'DingTalk didn’t return QR setup progress. Try again.',
  '钉钉未返回有效连接任务，请重试。': 'DingTalk didn’t return a valid setup attempt. Try again.',
  '钉钉连接运行正常': 'DingTalk connection is healthy',
  '无法读取钉钉机器人列表，请刷新后重试。': 'Couldn’t load the DingTalk bot list. Refresh and try again.',
  '用于把钉钉机器人连接到 Wisle 的一次性二维码': 'One-time QR code for connecting a DingTalk bot to Wisle',
  '机器人已创建，正在建立消息连接': 'Bot created. Starting the message connection',
  '钉钉返回的二维码无效，请重试。': 'DingTalk returned an invalid QR code. Try again.',
  '钉钉二维码已生成，请使用钉钉 App 扫描。': 'DingTalk QR code generated. Scan it with the DingTalk app.',
  '钉钉机器人凭据已绑定。': 'DingTalk bot credentials connected.',
  '已取消钉钉机器人连接。': 'DingTalk bot setup cancelled.',
  '钉钉机器人及本机凭据已移除。': 'DingTalk bot and local credentials removed.',
  '飞书未返回二维码信息，请重试。': 'Feishu didn’t return QR code information. Try again.',
  '飞书返回的二维码信息不完整，请重试。': 'Feishu returned incomplete QR code information. Try again.',
  '飞书返回的机器人状态无效，请刷新后重试。': 'Feishu returned an invalid bot status. Refresh and try again.',
  '飞书未返回连接状态，请刷新后重试。': 'Feishu didn’t return the connection status. Refresh and try again.',
  '飞书未返回创建进度，请重试。': 'Feishu didn’t return creation progress. Try again.',
  '飞书返回了未知的创建状态，请重试。': 'Feishu returned an unknown creation status. Try again.',
  '尚未连接机器人': 'No bot connected yet',
  '用于新增 Wisle 飞书机器人的一次性授权二维码': 'One-time authorization QR code for adding a Feishu bot to Wisle',
  '请刷新后重新扫码': 'Refresh and scan again',
  '无法读取飞书机器人': 'Could not load Feishu bots',
  '授权二维码已生成，请使用飞书扫码。': 'Authorization QR code generated. Scan it with Feishu.',
  '飞书机器人已连接。': 'Feishu bot connected.',
  '已取消添加机器人。': 'Adding the bot was cancelled.',
  '无法读取连接状态': 'Could not load connection status',
  'QQ 未返回扫码连接进度，请重试。': 'QQ didn’t return QR setup progress. Try again.',
  'QQ 未返回有效连接任务，请重试。': 'QQ didn’t return a valid setup attempt. Try again.',
  'QQ 连接运行正常': 'QQ connection is healthy',
  'QQ 连接未就绪，将自动重试。': 'The QQ connection is not ready. Retrying automatically.',
  'QQ 连接未就绪，将自动重试': 'The QQ connection is not ready. Retrying automatically.',
  'QQ 连接已断开': 'QQ is disconnected',
  '无法读取 QQ 机器人列表，请刷新后重试。': 'Couldn’t load the QQ bot list. Refresh and try again.',
  '尚未连接 QQ 机器人': 'No QQ bot connected yet',
  '用于连接 QQ 机器人的一次性二维码': 'One-time QR code for connecting a QQ bot',
  ' Telegram 连接': ' Telegram connection',
  '企业微信未返回扫码连接进度，请重试。': 'WeCom didn’t return QR setup progress. Try again.',
  '企业微信未返回有效连接任务，请重试。': 'WeCom didn’t return a valid setup attempt. Try again.',
  '企业微信连接运行正常': 'WeCom connection is healthy',
  '无法读取企业微信机器人列表，请刷新后重试。': 'Couldn’t load the WeCom bot list. Refresh and try again.',
  '尚未连接企业微信机器人': 'No WeCom bot connected yet',
  '用于连接企业微信机器人的一次性二维码': 'One-time QR code for connecting a WeCom bot',
  '微信未返回有效连接任务，请重试。': 'WeChat didn’t return a valid setup attempt. Try again.',
  '微信连接未完成': 'WeChat setup did not complete',
  '微信连接正常': 'WeChat connection is healthy',
  '微信尚未连接': 'WeChat is not connected yet',
  '当前模型不支持图片，请用 /models 查看可用模型，再用 /model <序号> 切换后重发。': 'The current model does not support images. Use /models to list models, then /model <number> to switch and resend.',
  '图片超过允许的大小，请压缩后重试。': 'The image exceeds the size limit. Compress it and try again.',
  '图片分辨率过高，请压缩后重试。': 'The image resolution is too high. Compress it and try again.',
  '图片内容无效或格式不受支持，请重新发送。': 'The image is invalid or unsupported. Send it again.',
  '未能读取图片内容，请重新发送。': 'The image could not be read. Send it again.',
  '图片格式与实际内容不一致，请重新发送。': 'The declared image format does not match its content. Send it again.',
  '一次发送的图片数量超过限制，请减少后重试。': 'The message exceeds the image-count limit. Remove some images and try again.',
  '图片总大小超过限制，请减少图片或压缩后重试。': 'The images exceed the total-size limit. Remove or compress some images and try again.',
  '无法读取图片，请重新发送。': 'Couldn’t read the image. Send it again.',
  '图片超过 5 MB，请压缩后重试。': 'The image exceeds 5 MB. Compress it and try again.',
  '一次发送的图片总大小过大，请减少图片数量或压缩后重试。': 'The images are too large in total. Remove or compress some images and try again.',
  '图片下载失败，请重新发送后再试。': 'The image download failed. Send it again.',
  '暂不支持该图片格式，请发送 JPEG、PNG、WebP 或 GIF 图片。': 'This image format is unsupported. Send a JPEG, PNG, WebP, or GIF image.',
  '消息处理失败，请稍后重试。': 'Message processing failed. Try again later.',
  '无法读取微信账号列表，请刷新后重试。': 'Couldn’t load the WeChat account list. Refresh and try again.',
  '尚未连接微信': 'No WeChat account connected yet',
  '用于把微信机器人连接到 Wisle 的一次性二维码': 'One-time QR code for connecting a WeChat bot to Wisle',
  '保持本页打开，等待消息连接变为在线': 'Keep this page open until the message connection is online',
  '微信二维码已生成，请使用手机微信扫描。': 'WeChat QR code generated. Scan it with WeChat on your phone.',
  '无法读取微信状态': 'Could not load WeChat status',
  'WhatsApp 未返回扫码进度，请重试。': 'WhatsApp didn’t return QR setup progress. Try again.',
  'WhatsApp 未返回有效的扫码任务，请重试。': 'WhatsApp didn’t return a valid setup attempt. Try again.',
  '无法读取 WhatsApp 账号列表，请刷新后重试。': 'Couldn’t load the WhatsApp account list. Refresh and try again.',
  '用于关联 WhatsApp 设备的一次性二维码': 'One-time QR code for linking a WhatsApp device',
  '单人授权配对': 'Single-user access pairing',
  '单人授权配对返回异常响应，请稍后重试。': 'The pairing service returned an invalid response. Try again later.',
  '单人授权配对失败，请稍后重试。': 'Pairing failed. Try again later.',
  '刷新': 'Refresh',
  '正在加载单人配对状态…': 'Loading pairing status…',
  '暂时无法加载配对状态，请稍后点击刷新。': 'Couldn’t load pairing status right now. Click Refresh to try again.',
  '已配对': 'Paired',
  '待配对': 'Unpaired',
  '撤销授权': 'Revoke access',
  '私聊机器人获取配对短码，或在下方输入短码批准。': 'Message this bot privately for a pairing code, or enter one below to approve.',
  '批准配对': 'Approve',
  '拒绝': 'Reject',
  '配对短码': 'Pairing code',
  '输入配对短码': 'Enter pairing code',
  '短码批准': 'Approve code',
  '撤销授权用户访问？': 'Revoke authorized user access?',
  '撤销': 'Revoke',
  '配对状态已刷新。': 'Pairing status refreshed.',
  '已拒绝该配对请求。': 'Pairing request rejected.',
  '已通过短码完成授权用户配对。': 'Authorized user paired via short code.',
  '已撤销授权用户访问权限。': 'Authorized user access revoked.',
  '请输入 4–12 位字母或数字配对短码。': 'Enter a 4–12 character alphanumeric pairing code.',
  '已迁移': 'Migrated',
  '短码配对': 'Code pairing',
  '已授权用户': 'Authorized user',
  '待配对用户': 'Pending user',
  '已过期': 'Expired',
  '由本机主动出站连接至你配置的 AI Office 服务，不在本机开放监听端口。\n• 连接后可按下方工作区与指令映射接收并执行远端任务。\n• 设备令牌仅保存在本机。': 'Connects outbound from this computer to your AI Office server without opening local ports.\n• Once connected, it runs incoming jobs using the workspace and instruction mappings below.\n• Your device token stays stored locally.',
  '每行填写一条，格式为「别名=/绝对路径」（例如 office-project=/path/to/project）。\n• 仅向 AI Office 暴露别名，不暴露本机真实路径。': 'Enter one mapping per line as alias=/absolute/path (for example, office-project=/path/to/project).\n• Only the alias is exposed to AI Office; your local path stays hidden.',
  '每行填写一条，格式为「别名=指令内容」。\n• 远端任务指定该别名时，将自动套用对应的预设指令。': 'Enter one entry per line as alias=instruction.\n• Incoming jobs referencing the alias automatically apply that instruction.',
  '控制该飞书机器人在群聊中如何响应消息（私聊消息始终响应）：\n• 仅 @机器人时响应（推荐）：群聊中仅回复明确 @该机器人的消息，无需额外权限。\n• 全部群消息：回复群内所有可见消息；需在飞书开通“获取群组中所有消息”权限，可点击下方「去授权」完成。': 'Controls how this Feishu bot responds in group chats (direct messages always respond):\n• @Mention only (recommended): replies only when @mentioned; no extra scope needed.\n• All group messages: replies to all visible group messages; requires Feishu’s “Read all messages in associated group chat” permission via Authorize below.',
  '仅在「指定联系人」模式下生效，用于指定允许私聊的联系人手机号。\n• 每行填写一个含国家或地区代码的手机号；支持前缀 +，保存时自动去除。\n• 切换至其他模式时已填写的号码会被保留。': 'Applies only in Selected contacts mode to specify allowed DM phone numbers.\n• Enter one number with country or region code per line; a leading + is removed on save.\n• Saved numbers are kept when switching modes.',
  '仅作用于当前机器人，在「安全模式」下指定允许私聊的 Telegram 用户。\n• 每行填写一个 1–16 位数字 User ID。\n• 在「兼容模式」下不生效，切换模式时已填写的列表会被保留。': 'Applies to this bot only to specify allowed Telegram DM users in Safe mode.\n• Enter one 1–16 digit numeric User ID per line.\n• Inactive in Compatible mode; saved entries are kept when switching modes.',
  '仅允许已通过配对批准的授权用户私聊使用此机器人。\n• 私聊机器人获取配对短码后，可在此批准配对或输入短码完成授权。\n• 界面会自动隐藏用户姓名和账号等隐私信息。\n• 随时可撤销授权，撤销后需重新私聊并批准新短码。': 'Restricts private chat with this bot to approved users.\n• Message the bot privately to get a pairing code, then approve the request or enter the code here.\n• User names and account identifiers are masked automatically in the UI.\n• You can revoke access anytime; the user must pair again with a new code.',
  '钉钉机器人尚未连接': 'DingTalk bot isn’t connected yet',
  '钉钉尚未连接': 'DingTalk isn’t connected yet',
  '尚未连接钉钉机器人': 'DingTalk bot not connected',
  '钉钉设置页无法连接，请刷新后重试。': 'The DingTalk settings page couldn’t connect. Refresh and try again.',
  '操作失败，请重试。': 'Action failed. Try again.',
  '钉钉仍未连接，将继续自动重试。': 'DingTalk is still disconnected. Retrying automatically.',
  '状态刷新失败，请重试。': 'Couldn’t refresh the status. Try again.',
  '飞书连接失败，请重试。': 'Couldn’t connect to Feishu. Try again.',
  '状态自动刷新失败，请重试。': 'Couldn’t refresh the status automatically. Try again.',
  'QQ 机器人尚未连接': 'QQ bot isn’t connected yet',
  'QQ 尚未连接': 'QQ isn’t connected yet',
  'QQ 设置页无法连接，请刷新后重试。': 'The QQ settings page couldn’t connect. Refresh and try again.',
  '无法获取机器人列表，请稍后重试。': 'Couldn’t load the bot list. Try again later.',
  '企业微信机器人尚未连接': 'WeCom bot isn’t connected yet',
  '企业微信尚未连接': 'WeCom isn’t connected yet',
  '企业微信设置页无法连接，请刷新后重试。': 'The WeCom settings page couldn’t connect. Refresh and try again.',
  '企业微信仍未连接，将继续自动重试。': 'WeCom is still disconnected. Retrying automatically.',
  '微信仍未连接，将继续自动重试。': 'WeChat is still disconnected. Retrying automatically.',
  '移除失败，请重试。': 'Couldn’t remove the bot. Try again.',
  'WhatsApp 尚未连接': 'WhatsApp isn’t connected yet',
  '尚未连接 WhatsApp 机器人': 'WhatsApp bot not connected',
  'WhatsApp 设置页无法连接，请刷新后重试。': 'The WhatsApp settings page couldn’t connect. Refresh and try again.',
  '钉钉服务返回异常响应，请稍后重试。': 'Received an invalid response from DingTalk. Try again later.',
  '钉钉操作失败，请重试。': 'Couldn’t complete the DingTalk action. Try again.',
  '飞书服务返回异常响应，请稍后重试。': 'Received an invalid response from Feishu. Try again later.',
  '飞书服务请求失败，请重试。': 'The Feishu request failed. Try again.',
  'AI Office 服务返回异常响应，请稍后重试。': 'Received an invalid response from AI Office. Try again later.',
  'AI Office 操作失败，请重试。': 'Couldn’t complete the AI Office action. Try again.',
  'QQ 服务返回异常响应，请稍后重试。': 'Received an invalid response from QQ. Try again later.',
  'QQ 操作失败，请重试。': 'Couldn’t complete the QQ action. Try again.',
  '企业微信服务返回异常响应，请稍后重试。': 'Received an invalid response from WeCom. Try again later.',
  '企业微信操作失败，请重试。': 'Couldn’t complete the WeCom action. Try again.',
  '微信服务返回异常响应，请稍后重试。': 'Received an invalid response from WeChat. Try again later.',
  '微信操作失败，请重试。': 'Couldn’t complete the WeChat action. Try again.',
  'WhatsApp 服务返回异常响应，请稍后重试。': 'Received an invalid response from WhatsApp. Try again later.',
  'WhatsApp 操作失败，请重试。': 'Couldn’t complete the WhatsApp action. Try again.',
});

export const en = EN;
export const zh = Object.freeze(Object.fromEntries(
  Object.keys(EN).map((key) => [key, key === '$locale' ? 'zh' : key]),
));

let translate = (key) => key;

export function setImTranslator(next) {
  translate = typeof next === 'function' ? next : (key) => key;
}

export function isEnglish() {
  return translate('$locale') === 'en';
}

function channelName(value) {
  return localizeText(value);
}

function translateDynamic(text) {
  let match = /^(\d+) \/ (\d+) 在线$/.exec(text);
  if (match) return `${match[1]}/${match[2]} online`;
  match = /^已连接 (\d+) 个机器人，其中 (\d+) 个在线$/.exec(text);
  if (match) return `${match[1]} bots connected, ${match[2]} online`;
  match = /^正在读取\s*(.+?)\s*机器人状态…$/.exec(text);
  if (match) return `Loading ${channelName(match[1])} bot status…`;
  match = /^无法读取\s*(.+?)\s*机器人状态$/.exec(text);
  if (match) return `Could not load ${channelName(match[1])} bot status`;
  match = /^尚未连接\s*(.+?)\s*机器人$/.exec(text);
  if (match) return `${channelName(match[1])} bot not connected`;
  match = /^已连接的\s*(.+?)\s*机器人$/.exec(text);
  if (match) return `Connected ${channelName(match[1])} bots`;
  match = /^手动连接\s*(.+?)\s*机器人$/.exec(text);
  if (match) return `Connect ${channelName(match[1])} bot manually`;
  match = /^(.+?) 设置页无法连接，请刷新后重试。$/.exec(text);
  if (match) return `The ${channelName(match[1]).trim()} settings page couldn’t connect. Refresh and try again.`;
  match = /^(.+) 设置$/.exec(text);
  if (match) return `${channelName(match[1])} settings`;
  match = /^从 Wisle 移除“(.+)”？$/.exec(text);
  if (match) return `Remove “${match[1]}” from Wisle?`;
  match = /^从 Wisle 移除(.+)$/.exec(text);
  if (match) return `Remove ${match[1]} from Wisle`;
  match = /^(.+)已从 Wisle 移除；飞书开放平台中的应用未被删除。$/.exec(text);
  if (match) return `${match[1]} was removed from Wisle. The app in Feishu Open Platform was not deleted.`;
  match = /^(.+)的飞书授权流程$/.exec(text);
  if (match) return `Feishu authorization flow for ${match[1]}`;
  match = /^用于为\s*(.+?)\s*补全权限的一次性授权二维码$/.exec(text);
  if (match) return `One-time authorization QR code to complete permissions for ${match[1]}`;
  match = /^用于为(.+)开通群消息权限的一次性授权二维码$/.exec(text);
  if (match) return `One-time QR code for granting group-message permission to ${match[1]}`;
  match = /^正在为「(.+)」补全权限$/.exec(text);
  if (match) return `Completing permissions for “${match[1]}”`;
  match = /^正在为「(.+)」开通群消息权限$/.exec(text);
  if (match) return `Granting group-message permission to “${match[1]}”`;
  match = /^为(.+)补全权限$/.exec(text);
  if (match) return `Complete permissions for ${match[1]}`;
  match = /^(.+)的权限补全二维码已生成，请使用飞书扫码。$/.exec(text);
  if (match) return `Permission-completion QR code generated for ${match[1]}. Scan it with Feishu.`;
  match = /^(.+)的群消息权限二维码已生成，请使用飞书确认。$/.exec(text);
  if (match) return `Group-message permission QR code generated for ${match[1]}. Confirm it with Feishu.`;
  match = /^(.+)的权限已补全。$/.exec(text);
  if (match) return `Permissions for ${match[1]} are complete.`;
  match = /^(.+)已开通群消息权限，并启用“响应所有群消息”。$/.exec(text);
  if (match) return `${match[1]} now has group-message permission and “Respond to all group messages” is enabled.`;
  match = /^(检查连接|重试连接)(.+)$/.exec(text);
  if (match) return `${localizeText(match[1])} ${match[2]}`;
  match = /^移除(.+)$/.exec(text);
  if (match) return `Remove ${match[1]}`;
  match = /^将停止消息连接，删除本机保存的 (.+)、配置及会话关联。(.+)中的机器人不会被删除。$/.exec(text);
  if (match) {
    return `Stops the message connection and deletes locally stored ${localizeText(match[1])}, bot settings, and chat links. Bots in ${localizeText(match[2])} aren’t deleted.`;
  }
  match = /^二维码剩余 (.+)$/.exec(text);
  if (match) return `QR code expires in ${match[1]}`;
  match = /^最近一条消息处理失败：(.+)$/.exec(text);
  if (match) return `Latest message failed: ${localizeText(match[1])}`;
  match = /^图片下载失败（HTTP (.+)），请重新发送后再试。$/.exec(text);
  if (match) return `The image download failed (HTTP ${match[1]}). Send it again.`;
  match = /^一次最多只能处理 (\d+) 张图片。$/.exec(text);
  if (match) return `A message can contain at most ${match[1]} images.`;
  match = /^状态刷新失败：(.+)$/.exec(text);
  if (match) return `Status refresh failed: ${match[1]}`;
  match = /^状态自动刷新失败：(.+)$/.exec(text);
  if (match) return `Automatic status refresh failed: ${match[1]}`;
  match = /^操作失败：(.+)$/.exec(text);
  if (match) return `Operation failed: ${match[1]}`;
  match = /^连接检查失败：(.+)$/.exec(text);
  if (match) return `Connection check failed: ${match[1]}`;
  match = /^移除失败：(.+)$/.exec(text);
  if (match) return `Removal failed: ${match[1]}`;
  match = /^剩余 (\d+) 分钟$/.exec(text);
  if (match) return `${match[1]} min left`;
  match = /^已批准「(.+)」成为授权用户。$/.exec(text);
  if (match) return `Approved “${match[1]}” as the authorized user.`;
  match = /^(.+?) 暂无配对记录，连接后私聊机器人即可在此批准。$/.exec(text);
  if (match) return `${channelName(match[1])} has no pairing records yet. Connect a bot and DM it to approve access here.`;
  match = /^撤销后「(.+)」将立即失去访问权限，后续需重新私聊并批准新配对短码。$/.exec(text);
  if (match) return `Revoking “${match[1]}” immediately removes access. They will need to DM the bot and approve a new pairing code.`;
  match = /^(.+?)已连接，可以在飞书中开始聊天。$/.exec(text);
  if (match) return `${match[1]} is connected and ready to chat in Feishu.`;
  match = /^(.+?)操作失败，请查看机器人状态。$/.exec(text);
  if (match) return `${match[1]} operation failed. Check the bot status.`;
  match = /^(.+?)仍未连接，将继续自动重试。?$/.exec(text);
  if (match) return `${channelName(match[1]).trim()} is still disconnected. Retrying automatically.`;
  match = /^(.+?)服务没有返回有效的机器人列表$/.exec(text);
  if (match) return `${channelName(match[1]).trim()} did not return a valid bot list`;
  match = /^使用 Bot Token 连接\s*(.+?)\s*机器人$/.exec(text);
  if (match) return `Connect a ${channelName(match[1]).trim()} bot with a Bot Token`;
  match = /^(.+?)连接运行正常$/.exec(text);
  if (match) return `${channelName(match[1]).trim()} connection is active`;
  match = /^(.+?) 服务返回异常响应，请稍后重试。$/.exec(text);
  if (match) return `Received an invalid response from ${channelName(match[1]).trim()}. Try again later.`;
  match = /^(.+?) 操作失败，请重试。$/.exec(text);
  if (match) return `Couldn’t complete the ${channelName(match[1]).trim()} action. Try again.`;
  match = /^(.+?)尚未连接$/.exec(text);
  if (match) return `${channelName(match[1]).trim()} isn’t connected yet`;

  const phrases = [
    ['企业微信', 'WeCom'], ['Wisle', 'Wisle'],
    ['WhatsApp', 'WhatsApp'], ['Telegram', 'Telegram'], ['Discord', 'Discord'],
    ['Slack', 'Slack'], ['飞书', 'Feishu'], ['钉钉', 'DingTalk'], ['微信', 'WeChat'],
    ['机器人', 'bot'], ['账号', 'account'], ['应用', 'app'], ['凭据', 'credentials'],
    ['服务返回了无法识别的响应', 'service returned an unrecognized response'],
    ['服务没有返回有效的机器人列表', 'service did not return a valid bot list'],
    ['操作失败，请稍后重试', 'operation failed; try again later'],
    ['操作失败，请重试。', 'The operation failed. Try again.'], ['连接尚未就绪', 'connection is not ready'],
    ['尚未连接', 'is not connected yet'], ['尚未连接', 'is not connected yet'],
    ['设置页无法连接', 'settings page can’t connect'],
    ['设置', 'settings'], ['连接检查完成', 'connection check completed'],
    ['仍未连接，将自动重试', 'is still offline; retrying automatically'],
    ['已重新连接', 'reconnected'], ['移除失败，请重试', 'could not be removed; try again'],
    ['已连接，可以开始聊天', 'is connected and ready to chat'],
    ['已连接，可以开始发送消息', 'is connected and ready for messages'],
    ['服务请求失败', 'service request failed'], ['连接遇到问题', 'Connection problem'],
    ['正在读取', 'Loading '], ['连接状态', 'connection status'], ['二维码', 'QR code'],
  ];
  let output = text;
  for (const [source, target] of phrases) output = output.replaceAll(source, target);
  return output;
}

export function localizeText(value) {
  if (typeof value !== 'string') return value;
  const exact = translate(value);
  if (exact !== value || !isEnglish()) return exact;
  return translateDynamic(value);
}

const LOCALIZED_PROPS = Object.freeze([
  'aria-label',
  'alt',
  'placeholder',
  'title',
]);

function localizeChild(child) {
  if (typeof child === 'string') return localizeText(child);
  if (Array.isArray(child)) return child.map(localizeChild);
  return child;
}

export function h(type, props, ...children) {
  let localizedProps = props;
  if (props) {
    for (const key of LOCALIZED_PROPS) {
      if (typeof props[key] === 'string') {
        localizedProps = localizedProps === props ? { ...props } : localizedProps;
        localizedProps[key] = localizeText(props[key]);
      }
    }
  }
  return React.createElement(type, localizedProps, ...children.map(localizeChild));
}
