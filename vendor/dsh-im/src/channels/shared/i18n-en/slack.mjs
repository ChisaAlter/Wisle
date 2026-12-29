// English translations (slack area). Keys are exact Chinese literals passed to t().
export default {
  'Slack 机器人': 'Slack bot',
  'Slack 机器人凭据缺失，请移除后重新连接。':
    'Slack bot credentials are missing. Remove the bot and connect it again.',
  'Slack 连接未就绪，将自动重试。':
    'The Slack connection is not ready yet. It will retry automatically.',
  'Slack 机器人已连接，消息连接暂未就绪。':
    'The Slack bot is connected, but the message connection is not ready yet.',
  'Slack 连接仍未就绪，请检查两个 Token。':
    'The Slack connection is still not ready. Check both tokens.',
  'Slack 机器人尚未连接': 'The Slack bot is not connected yet',
  'Slack 连接运行正常':
    'The Slack connection is running normally',
  'Slack 连接未就绪，将自动重试':
    'The Slack connection is not ready. It will retry automatically',
  'Slack 连接已断开': 'Slack is disconnected',

  'Slack 未授权读取文件，请添加 files:read 并重装应用后重发。':
    'Slack hasn’t authorized reading this file. Add files:read, reinstall the app, and resend.',
  'Slack Bot Token 必须以 xoxb- 开头。': 'The Slack Bot Token must start with xoxb-.',
  'Slack App Token 必须以 xapp- 开头。': 'The Slack App Token must start with xapp-.',
  'Slack Bot Token 无效，无法识别机器人身份，请检查后重试。':
    'The Slack Bot Token didn’t return a complete bot identity. Check the token and try again.',
  'Slack App Token 无法创建 Socket Mode 连接，请确认已启用 Socket Mode 和 connections:write。':
    'The Slack App Token could not create a Socket Mode connection. Make sure Socket Mode and connections:write are enabled.',
};
