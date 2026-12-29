// English translations (dingtalk area). Keys are exact Chinese literals passed to t().
export default {
  // Bot chat replies and card text (dingtalk-bridge.mjs, dingtalk-card-stream.mjs,
  // dingtalk-api.mjs)
  '已连接 Wisle，正在思考…': 'Connected to Wisle, thinking…',

  '钉钉机器人已连接 Wisle。': 'The DingTalk bot is connected to Wisle.',




  '无法获取钉钉图片，请重发；若持续失败，请检查「企业内机器人发送消息权限」。': 'Couldn’t get the image from DingTalk. Resend it; if this persists, check the bot’s “Send messages as an internal robot” permission.',
  '钉钉没有返回图片下载地址，请重新发送。': 'DingTalk did not return an image download address. Resend.',
  '钉钉返回的图片临时地址无法读取，请重新发送。': 'The temporary image address returned by DingTalk could not be read. Resend.',
  '结果文件「{name}」发送结果未能确认，请先检查聊天内是否已收到，不要立即重试。': 'Delivery of the result file "{name}" could not be confirmed. Check whether it already arrived in the chat before retrying.',
  '「{name}」未发送：缺少钉钉文件权限，请开通 qyapi_base 并开启文件发送后重试。': 'Couldn’t send “{name}”: missing DingTalk file permission. Enable qyapi_base and file sending for the bot, then try again.',
  '「{name}」超过钉钉机器人发送大小上限，未发送。请在桌面端查看或缩小文件。': '“{name}” exceeds the DingTalk bot file size limit and wasn’t sent. View it in Wisle Desktop or use a smaller file.',
  '结果文件「{name}」暂时被钉钉限流，未能发送，请稍后重试。': 'Result file "{name}" was rate-limited by DingTalk and could not be sent. Try again later.',
  '结果文件「{name}」已生成，但钉钉拒绝了该文件消息，请检查文件类型和机器人文件消息配置。': 'Result file "{name}" was generated, but DingTalk rejected the file message. Check the file type and the bot\'s file message configuration.',

  '结果文件「{name}」已生成，但暂时未能通过钉钉发送，请稍后重试。': 'Result file "{name}" was generated but could not be sent via DingTalk right now. Try again later.',
  '结果文件已生成。': 'The result file has been generated.',
  '钉钉机器人与 Wisle 连接正常。': 'The DingTalk bot is connected to Wisle and working normally.',



  // Host-side status and error text (dingtalk-bridge.mjs, dingtalk-runtime.mjs,
  // dingtalk-controller.mjs, config-store.mjs, state-store.mjs)
  '钉钉命令处理失败，请重试。': 'Couldn’t process the DingTalk command. Try again.',
  '无法回复此钉钉消息，请重新发送。': 'Couldn’t reply to this DingTalk message. Send it again.',
  '钉钉审批处理失败，请在桌面端处理。': 'Couldn’t process the DingTalk approval. Handle it in Wisle Desktop.',
  '钉钉消息处理失败，请重试。': 'Couldn’t process the DingTalk message. Try again.',
  '钉钉消息格式无效，请重新发送。': 'Invalid DingTalk message format. Send it again.',
  '钉钉问题发送失败，请在桌面端回答。': 'Couldn’t send the DingTalk question. Answer it in Wisle Desktop.',
  '钉钉用户': 'DingTalk user',
  '钉钉机器人': 'DingTalk bot',
  '身份已隐藏': 'Identity hidden',
  '钉钉机器人凭据缺失，请移除后重新扫码。': 'The DingTalk bot credentials are missing. Remove the bot and scan the QR code again.',
  '钉钉连接未就绪，请稍后重试。': 'The DingTalk connection is not ready. Try again later.',
  '钉钉连接仍未就绪，请稍后重试。': 'The DingTalk connection is still not ready. Try again later.',
  '扫码连接已取消。': 'QR code setup has been cancelled.',
  '无法生成钉钉二维码，请稍后重试。': 'Could not generate the DingTalk QR code. Try again later.',
  '二维码已过期，请重新生成。': 'The QR code has expired. Generate a new one.',
  '钉钉已连接，但消息连接暂未就绪，请稍后重试。': 'DingTalk is connected, but the message connection is not ready yet. Try again later.',
  '钉钉未完成机器人授权，请重新扫码。': 'DingTalk did not complete the bot authorization. Scan the QR code again.',
  '钉钉授权状态暂时不可用，正在重试。': 'The DingTalk authorization status is temporarily unavailable. Retrying.',
  '钉钉已授权，但无法保存连接配置，请检查权限后重新扫码。': 'DingTalk authorized, but couldn’t save the connection settings. Check permissions and scan again.',
  '钉钉授权查询暂时失败，正在重试。': 'The DingTalk authorization query failed temporarily. Retrying.',
  '钉钉机器人（{clientId}）': 'DingTalk bot ({clientId})',
  '钉钉消息连接运行正常': 'The DingTalk message connection is working normally',
  '钉钉连接已断开': 'DingTalk is disconnected',
};
