import { DiscordLogoGlyph } from '../../channel-logos.js';
import { createTokenChannelSettings } from '../shared/token-channel.js';
import {
  DISCORD_ENDPOINTS,
  discordClientApi,
} from './api.js';
import { installDiscordStyles } from './styles.js';

const channel = createTokenChannelSettings({
  channel: 'Discord',
  endpoints: DISCORD_ENDPOINTS,
  api: discordClientApi,
  LogoGlyph: DiscordLogoGlyph,
  installStyles: installDiscordStyles,
  pageClass: 'ddc-page',
  avatarClass: 'ddc-avatar',
  connectionLabel: 'Discord 连接',
  tokenPlaceholder: '填写 Discord Developer Portal 的 Bot Token',
  emptyTitle: '连接 Discord 机器人',
  emptyDescription: '在 Developer Portal 创建 Bot 后，填入 Bot Token 连接。',
  platformLabel: 'Discord Developer Portal',
});

export const DiscordSettingsTab = channel.SettingsTab;
export const DiscordAccountCard = channel.AccountCard;
