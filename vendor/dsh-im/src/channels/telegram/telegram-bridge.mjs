import { TextHarnessBridge, createTextBridgeStatus } from '../shared/text-harness-bridge.mjs';

export const TELEGRAM_DESCRIPTOR = Object.freeze({
  key: 'telegram',
  label: 'Telegram',
  connectionLabel: ' Telegram 连接',
  reactions: Object.freeze({ processing: '👀', success: '👍', error: '👎' }),
});

export class TelegramHarnessBridge extends TextHarnessBridge {
  constructor(options) {
    super({ descriptor: TELEGRAM_DESCRIPTOR, ...options });
  }
}

export { createTextBridgeStatus as createTelegramBridgeStatus };
