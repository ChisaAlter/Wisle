const COPY = {
  zh: {
    menuLabel: '账号与设置菜单',
    settings: '设置',
    accountSettings: '账号设置',
    devicesSharing: '设备与共享',
    online: '云端已连接',
    signIn: '登录 Wisle 账号',
    signingIn: '正在登录…',
    signInFailed: '登录失败，请重试',
    signOut: '退出登录',
    signOutConfirmTitle: '确认退出当前账号？',
    signOutCancel: '取消',
    signOutConfirm: '确认退出',
    signOutFailed: '退出登录失败，请重试',
    signOutServerUnconfirmed: '已在本机退出，服务端会话注销尚未确认',
    cloudShare: '云端共享',
    cloudShareSub: '在授权设备间同步会话与配置',
    cloudShareFailed: '未能更改云端共享，请重试',
    thisDevice: '本机',
    onlineDot: '在线',
    offline: '离线',
    noDevices: '暂无设备信息',
  },
  en: {
    menuLabel: 'Account and settings menu',
    settings: 'Settings',
    accountSettings: 'Account settings',
    devicesSharing: 'Devices & sharing',
    online: 'Cloud connected',
    signIn: 'Sign in to Wisle',
    signingIn: 'Signing in…',
    signInFailed: 'Could not sign in. Try again.',
    signOut: 'Sign out',
    signOutConfirmTitle: 'Sign out of this account?',
    signOutCancel: 'Cancel',
    signOutConfirm: 'Confirm',
    signOutFailed: 'Could not sign out. Try again',
    signOutServerUnconfirmed: 'Signed out on this device; server sign-out is unconfirmed',
    cloudShare: 'Cloud sharing',
    cloudShareSub: 'Sync sessions and settings across authorized devices',
    cloudShareFailed: 'Could not update cloud sharing. Try again',
    thisDevice: 'This device',
    onlineDot: 'Online',
    offline: 'Offline',
    noDevices: 'No device details yet',
  },
};

// Menu row label for the shared 3D eclipse light/dark switch (same concise word family as ui-theme appearance).
const APPEARANCE_LABELS = {
  zh: { appearance: '外观' },
  en: { appearance: 'Appearance' },
  ja: { appearance: '外観' },
  es: { appearance: 'Apariencia' },
  fr: { appearance: 'Apparence' },
  de: { appearance: 'Erscheinungsbild' },
  ru: { appearance: 'Оформление' },
  pt: { appearance: 'Aparência' },
};

export function launcherMenuCopy(language) {
  const tag = String(language || '').toLowerCase();
  const base = tag.startsWith('zh') ? COPY.zh : COPY.en;
  const appearanceLabel = APPEARANCE_LABELS[tag.slice(0, 2)] || APPEARANCE_LABELS.en;
  return { ...base, ...appearanceLabel };
}
