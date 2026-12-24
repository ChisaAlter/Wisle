// English translations (shared-c area). Keys are exact Chinese literals passed to t().
export default {
  // harness-approval.mjs
  '请精准回复「批准」或「拒绝」（也支持：同意 / 不同意 / yes / no）。':
    'Reply with "approve" or "reject" (yes / no also accepted).',
  '请先完成当前问题，再精准回复「批准」或「拒绝」。':
    'Finish the current question first, then reply with "approve" or "reject".',
  '该审批已处理，无需再次回复。':
    'This approval has already been handled; no need to reply again.',
  'Wisle 需要你的审批：':
    'Wisle needs your approval:',
  '工具：{tool}': 'Tool: {tool}',
  '操作内容：': 'Action details:',
  '原因：{reason}': 'Reason: {reason}',
  '群聊中请 @机器人 后发送审批决定。':
    'In group chats, @ the bot before sending your approval decision.',
  '只有发起当前任务的用户可以处理这条审批。':
    'Only the user who started the current task can handle this approval.',
  '审批决定正在提交，请稍候。':
    'Your approval decision is being submitted; wait.',
  '已批准，仅对本次操作有效。':
    'Approved — valid for this operation only.',
  '已拒绝此次操作。': 'This operation was rejected.',
  '无法完整展示这次操作，已安全拒绝此次审批。':
    'The operation could not be displayed in full, so this approval was safely rejected.',
  '审批提交失败，请重新回复「批准」或「拒绝」。':
    'Couldn’t submit the approval. Reply with "approve" or "reject" again.',

  // harness-question.mjs
  'Wisle 需要你补充信息{progress}：':
    'Wisle needs more information{progress}:',
  '请输入你的回答。': 'Enter your answer.',
  '请回复选项序号或文字；多选用逗号分隔，也可补充其他内容。':
    'Reply with option numbers or text; separate multiple choices with commas, or add anything else.',
  '请回复一个选项序号或文字，也可直接输入其他答案。':
    'Reply with an option number or its text, or type your own answer directly.',
  '请直接回复你的答案。': 'Reply with your answer directly.',
  '群聊中请 @机器人 后发送答案。':
    'In group chats, @ the bot before sending your answer.',

  // image-prompt.mjs
  '当前模型不支持图片，请用 /models 查看并用 /model <序号> 切换后重发。':
    'This model doesn’t support images. Use /models to list models, switch with /model <number>, then resend.',
  '图片超过允许的大小，请压缩后重试。':
    'The image exceeds the allowed size limit; compress it and try again.',
  '图片分辨率过高，请压缩后重试。':
    'The image resolution is too high; compress it and try again.',
  '图片内容无效或格式不受支持，请重新发送。':
    'The image content is invalid or its format is unsupported; resend it.',
  '未能读取图片内容，请重新发送。':
    'Could not read the image content; resend it.',
  '图片格式与实际内容不一致，请重新发送。':
    'The image format does not match its actual content; resend it.',
  '一次发送的图片数量超过限制，请减少后重试。':
    'The number of images sent at once exceeds the limit; send fewer and try again.',
  '图片总大小超过限制，请减少图片或压缩后重试。':
    'The total image size exceeds the limit; send fewer images or compress them and try again.',
  '无法读取图片，请重新发送。':
    'Couldn’t read the image. Send it again.',
  '图片下载失败（HTTP {status}），请重新发送。':
    'Couldn’t download the image (HTTP {status}). Resend it.',
  '图片超过 5 MB，请压缩后重试。':
    'The image is larger than 5 MB; compress it and try again.',
  '一次最多只能处理 {maxImages} 张图片，请减少后重试。':
    'At most {maxImages} images can be processed at once. Send fewer and try again.',
  '一次发送的图片总大小过大，请减少图片数量或压缩后重试。':
    'The total size of the images sent is too large; send fewer images or compress them and try again.',
  '图片下载失败，请重新发送。':
    'Couldn’t download the image. Resend it.',
  '暂不支持该图片格式，请发送 JPEG、PNG、WebP 或 GIF 图片。':
    'This image format is not supported yet; send a JPEG, PNG, WebP, or GIF image.',

  // connection-test.mjs
  '✅ Wisle 连接测试成功':
    '✅ Wisle connection test succeeded',
  '这条消息由「设置 › 远程 › 消息渠道」中的「{name}」机器人卡片发出。':
    'This message was sent from the "{name}" bot card in Settings › Remote › Channels.',
  '{channelLabel}尚未收到可用于测试的私聊消息。请先私聊机器人发送一条消息后再测试。':
    'The {channelLabel} has not received a direct message for testing. Send the bot a direct message first, then test again.',
  '机器人': 'bot',

  // editable-message-stream.mjs / harness-client.mjs / progress text
  '正在处理…': 'Processing…',
  '处理完成。': 'Processing complete.',
  '工具': 'tool',
  '正在整理结果…': 'Gathering results…',
  '_正在搜索网络并整理信息…_': '_Searching the web and gathering information…_',
  '_正在使用 {name}…_': '_Using {name}…_',

  // image-prompt.mjs
  '请分析这张图片。': 'Analyze this image.',

  // inbound-file.mjs
  '无法接收文件，请重新发送。': 'Couldn’t receive the file. Resend it.',
  '无法下载文件，请重新发送。': 'Couldn’t download the file. Resend it.',

  // agent-preset.mjs
  '智能体预设无效，请重新选择。': 'Invalid agent preset. Choose another one.',

  // batch-input.mjs
  '/batch  开始批量输入（仅私聊，最多 10 条文字）':
    '/batch  Start batch input (direct messages only, up to 10 text messages)',
  '/send  提交当前批次': '/send  Submit the current batch',
  '/cancel  取消当前批次': '/cancel  Cancel the current batch',
  '开始批量输入（仅私聊）': 'Start batch input (direct messages only)',
  '提交当前批次': 'Submit the current batch',
  '取消当前批次': 'Cancel the current batch',
  '当前已处于批量输入模式，已收集 {count}/{limit} 条。\n请发送 /send 提交或 /cancel 取消。':
    'Batch input is already active with {count}/{limit} messages collected.\nSend /send to submit or /cancel to cancel.',
  '当前已处于批量输入模式，已收集 {count}/{limit} 条。\n完成后发送 /send，取消请发送 /cancel。':
    'Batch input is already active with {count}/{limit} messages collected.\nSend /send when finished or /cancel to cancel.',
  '[消息 {index}]': '[Message {index}]',
  '以下是用户通过批量输入模式发送的多条内容，请按顺序作为同一次输入统一处理。':
    'The user sent the following messages in batch input mode. Process them in order as one input.',
  '批量输入模式仅支持私聊，请在与机器人的私聊中使用。':
    'Batch input is available only in direct messages. Use it in a direct chat with the bot.',
  '当前有进行中的任务或待处理请求。\n请先完成或发 /stop，再发 /batch。':
    'A task or pending request is active.\nFinish it or send /stop before using /batch.',
  '用法：/{command}（不带参数）': 'Usage: /{command} (without arguments)',
  '批量输入命令仅支持纯文字，请移除图片或文件后重试。':
    'Batch input commands support text only. Remove the image or file and try again.',
  '当前没有待提交的批量内容，请先发送 /batch。':
    'There is no batch to submit. Send /batch first.',
  '当前没有正在进行的批量输入。': 'There is no active batch input.',
  '已进入批量输入模式，最多可发送 {limit} 条文字。\n完成后发送 /send，取消请发送 /cancel。':
    'Batch input started. You can send up to {limit} text messages.\nSend /send when finished or /cancel to cancel.',
  '批量输入仅支持文字，此消息未收录。\n请发文字，或用 /send、/cancel。':
    'Batch input supports text only, so this message wasn’t collected.\nSend text, or use /send or /cancel.',
  '当前批次正在提交，请勿重复发送 /send。':
    'The current batch is being submitted. Do not send /send again.',
  '批量内容已提交，无法取消。\n如需停止任务，请发 /stop。':
    'The batch was already submitted and can’t be cancelled.\nSend /stop to stop the task.',
  '当前批次正在提交，请等待处理完成后再开启新批次。':
    'The current batch is being submitted. Wait for it to finish before starting another batch.',
  '已取消批量输入。': 'Batch input cancelled.',
  '已取消批量输入，共丢弃 {count} 条消息。':
    'Batch input cancelled; {count} messages were discarded.',
  '当前批次还没有内容，请先发送文字，或使用 /cancel 取消。':
    'The current batch is empty. Send some text first or use /cancel.',
  '当前正在批量输入，请先发 /send 提交或 /cancel 取消。':
    'Batch input is active. Send /send to submit or /cancel to cancel first.',
  '当前批次已满，此消息未收录。\n请先发 /send 提交或 /cancel 取消，再重发。':
    'The batch is full, so this message wasn’t collected.\nSend /send or /cancel first, then resend.',
  '已收集 {count}/{limit} 条，当前批次已满，请发送 /send 提交或 /cancel 取消。':
    'Collected {count}/{limit} messages. The batch is full; send /send or /cancel.',
  '批量内容提交失败，已保留 {count} 条消息。\n请再次发送 /send 重试或 /cancel 取消。':
    'Batch submission failed; {count} messages were retained.\nSend /send to retry or /cancel to cancel.',
};
