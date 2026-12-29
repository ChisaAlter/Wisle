// English translations (qq area). Keys are exact Chinese literals passed to t().
export default {

  'QQ 机器人已连接 Wisle。':
    'The QQ bot is connected to Wisle.',
  '回答较长，后续内容未能通过 QQ 完整发送，请回复“继续”。':
    'The answer is long and the rest could not be sent fully through QQ. Reply “继续” (continue) to receive it.',




  '结果文件「{name}」已生成，但 QQ 今日文件上传额度已用完，请稍后重试。':
    'The result file "{name}" was generated, but QQ\'s daily file upload quota is used up. Try again later.',

  '「{name}」未发送：当前 QQ 机器人无文件权限，请联系管理员开通后重试。':
    'Couldn’t send “{name}”: this QQ bot lacks file permission. Ask an administrator to enable it and try again.',
  '结果文件「{name}」超过当前 QQ 机器人可发送的文件大小，未发送。请缩小文件或拆分后重试。':
    'The result file "{name}" exceeds the file size the current QQ bot can send and was not sent. Reduce or split the file and try again.',
  '结果文件「{name}」为空，QQ 不允许发送空文件。请生成有效内容后重试。':
    'The result file "{name}" is empty, and QQ does not allow sending empty files. Generate valid content and try again.',

  '结果文件「{name}」暂时被 QQ 限流，未能发送，请稍后重试。':
    'The result file "{name}" was temporarily rate-limited by QQ and was not sent. Try again later.',
  '「{name}」被 QQ 拒收，请检查文件后重发或稍后重试。':
    '“{name}” was rejected by QQ. Check the file and resend, or try again later.',
  '结果文件「{name}」已生成，但暂时未能通过 QQ 发送，请稍后重试。':
    'The result file "{name}" was generated but could not be sent via QQ right now. Try again later.',
  'QQ 机器人与 Wisle 连接正常。':
    'The QQ bot is connected to Wisle and working normally.',
  'QQ 问题发送失败，请在桌面端回答。': 'Couldn’t send the QQ question. Answer it in Wisle Desktop.',


  'QQ 机器人凭据缺失，请移除后重新扫码。':
    'The QQ bot credentials are missing. Remove the bot and scan the QR code again.',
  'QQ 连接未就绪，将自动重试。':
    'The QQ connection is not ready. Retrying automatically.',
  'QQ 扫码服务暂时不可用，请重新生成二维码。':
    'The QQ QR service is temporarily unavailable. Generate a new QR code.',
  '无法生成 QQ 二维码，请稍后重试。':
    'Couldn’t generate the QQ QR code. Try again later.',
  'QQ 机器人已连接，消息连接暂未就绪，请稍后重试。':
    'The QQ bot is connected, but the message connection isn’t ready yet. Try again later.',
  'QQ 连接仍未就绪，请稍后重试。':
    'The QQ connection is still not ready. Try again later.',
  'QQ 机器人尚未连接': 'The QQ bot is not connected yet',
  'QQ 机器人（{appId}）': 'QQ bot ({appId})',
  'QQ 机器人': 'QQ bot',
  'QQ 连接运行正常': 'QQ connection is running normally',
  'QQ 连接未就绪，将自动重试':
    'The QQ connection is not ready. Retrying automatically.',
  'QQ 连接已断开': 'QQ is disconnected',
  'QQ 已授权，但无法保存连接配置，请检查权限后重新扫码。':
    'QQ authorized, but couldn’t save the connection settings. Check permissions and scan again.',
};
