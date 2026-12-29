// English translations (wecom area). Keys are exact Chinese literals passed to t().
export default {
  // Help text (wecom-bridge.mjs)
  '企业微信机器人已连接 Wisle。': 'The WeCom bot is connected to Wisle.',

  // Bot replies and status text (wecom-bridge.mjs)

  '当前待处理图片较多，请稍后重新发送。': 'Too many images are pending. Send them again later.',

  '「{name}」未发送：企业微信机器人缺少文件发送权限，请检查权限配置。': 'Couldn’t send “{name}”: the WeCom bot lacks file-sending permission. Check bot permissions.',
  '「{name}」超过企业微信机器人发送大小上限，未发送。请在桌面端查看或缩小文件。': '“{name}” exceeds the WeCom bot file size limit and wasn’t sent. View it in Wisle Desktop or use a smaller file.',
  '结果文件「{name}」为空，企业微信不允许发送空文件。': 'The result file "{name}" is empty. WeCom does not allow sending empty files.',
  '结果文件「{name}」暂时被企业微信限流，未能发送，请稍后重试。': 'The result file "{name}" was rate-limited by WeCom and couldn’t be sent. Try again later.',
  '「{name}」被企业微信拒收，请检查文件后重发或稍后重试。': '“{name}” was rejected by WeCom. Check the file and resend, or try again later.',
  '结果文件「{name}」已生成，但暂时未能通过企业微信发送，请稍后重试。': 'The result file "{name}" was generated but couldn’t be sent via WeCom right now. Try again later.',
  '任务已完成，但没有生成可显示的文本。': 'The task completed, but no displayable text was generated.',
  '目前支持文字、图片和语音转写消息。': 'Currently only text, images, and voice transcription messages are supported.',
  '企业微信机器人与 Wisle 连接正常。': 'The WeCom bot is connected to Wisle and working normally.',
  '正在思考中…': 'Thinking…',
  '企业微信问题发送失败，请在桌面端回答。': 'Couldn’t send the WeCom question. Answer it in Wisle Desktop.',

  // Provisioning, status, and errors (wecom-controller.mjs)
  '企业微信机器人凭据缺失，请移除后重新扫码。': 'The WeCom bot credentials are missing. Remove the bot and scan the QR code again.',
  '企业微信连接未就绪，将自动重试。': 'The WeCom connection is not ready. It will retry automatically.',
  '扫码连接已取消。': 'QR code setup has been cancelled.',
  '无法生成企业微信二维码，请稍后重试。': 'Couldn’t generate the WeCom QR code. Try again later.',
  '企业微信二维码已过期，请重新生成。': 'The WeCom QR code has expired. Generate a new one.',
  '企业微信机器人已连接，消息连接暂未就绪，请稍后重试。': 'The WeCom bot is connected, but the message connection isn’t ready yet. Try again later.',
  '企业微信连接仍未就绪，请稍后重试。': 'The WeCom connection is still not ready. Try again later.',
  '企业微信扫码没有完成，请重新生成二维码。': 'The WeCom QR scan was not completed. Generate a new QR code.',
  '企业微信扫码服务暂时不可用，请重新生成二维码。': 'The WeCom QR service is temporarily unavailable. Generate a new QR code.',
  '企业微信已授权，但无法保存连接配置，请检查权限后重新扫码。': 'WeCom authorized, but couldn’t save the connection settings. Check permissions and scan again.',
  '企业微信机器人': 'WeCom bot',
  '企业微信机器人（{botId}）': 'WeCom bot ({botId})',
  '企业微信连接运行正常': 'The WeCom connection is running normally',
  '企业微信连接未就绪，将自动重试': 'The WeCom connection is not ready. It will retry automatically',
  '企业微信连接已断开': 'WeCom is disconnected',
};
