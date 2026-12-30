const COPY = {
  zh: {
    menuLabel: '账号与设置菜单',
    settings: '设置',
    accountSettings: '账号设置',
    devicesSharing: '设备与共享',
    appearance: '外观',
    appearanceDark: '深色外观',
    appearanceLight: '浅色外观',
    online: '云端已连接',
    signedOut: '未登录',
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
    appearance: 'Appearance',
    appearanceDark: 'Dark appearance',
    appearanceLight: 'Light appearance',
    online: 'Cloud connected',
    signedOut: 'Signed out',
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

export function launcherMenuCopy(language) {
  return String(language || '').toLowerCase().startsWith('zh') ? COPY.zh : COPY.en;
}

export function resolveThemeScheme(snapshot) {
  const preference = snapshot?.preference;
  if (preference === 'light' || preference === 'dark') return preference;
  return snapshot?.active?.colorScheme === 'light' ? 'light' : 'dark';
}
