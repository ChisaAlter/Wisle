/** `titlebar` namespace dictionaries: terminal drawer and surfaces toggles. */

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'terminal.toggle': '切换终端抽屉',
  'terminal.unavailable': '无工作区时不可用，请先添加或打开工作区。',
  'surfaces.toggle': '切换右侧栏',
  'settings.terminalToggle.title': '终端抽屉按钮',
  'settings.terminalToggle.description': '开启后，在窗口右上角标题栏显示终端抽屉切换按钮，方便快速展开或收起底部终端（需已打开至少一个工作区）。\n关闭后仅隐藏标题栏按钮。',
  'settings.terminalToggle.descriptionWithShortcut': '开启后，在窗口右上角标题栏显示终端抽屉切换按钮，方便快速展开或收起底部终端（需已打开至少一个工作区）。\n关闭后仅隐藏标题栏按钮，仍可使用快捷键（{shortcut}）切换。',
  'settings.surfacesToggle.title': '右侧栏按钮',
  'settings.surfacesToggle.description': '开启后，在窗口右上角标题栏显示右侧栏切换按钮，方便快速展开或收起右侧面板（在隐藏右侧栏的特定会话中会自动隐藏）。\n关闭后仅隐藏标题栏按钮。',
  'settings.surfacesToggle.descriptionWithShortcut': '开启后，在窗口右上角标题栏显示右侧栏切换按钮，方便快速展开或收起右侧面板（在隐藏右侧栏的特定会话中会自动隐藏）。\n关闭后仅隐藏标题栏按钮，仍可使用快捷键（{shortcut}）切换。',
} satisfies Record<string, string>

/** The titlebar namespace key union. */
export type TitlebarKey = keyof typeof zh

/** English dictionary, checked complete against the zh key set. */
export const en = {
  'terminal.toggle': 'Toggle terminal drawer',
  'terminal.unavailable': 'Unavailable without a workspace. Add or open a workspace first.',
  'surfaces.toggle': 'Toggle right sidebar',
  'settings.terminalToggle.title': 'Terminal drawer button',
  'settings.terminalToggle.description': 'Shows the terminal drawer toggle button in the top-right titlebar for quick access to the bottom terminal (requires at least one workspace).\nTurning this off only hides the button.',
  'settings.terminalToggle.descriptionWithShortcut': 'Shows the terminal drawer toggle button in the top-right titlebar for quick access to the bottom terminal (requires at least one workspace).\nTurning this off only hides the button; you can still toggle the drawer with the shortcut ({shortcut}).',
  'settings.surfacesToggle.title': 'Right sidebar button',
  'settings.surfacesToggle.description': 'Shows the right sidebar toggle button in the top-right titlebar for quick access to the right panel (automatically hidden in sessions that disable the right sidebar).\nTurning this off only hides the button.',
  'settings.surfacesToggle.descriptionWithShortcut': 'Shows the right sidebar toggle button in the top-right titlebar for quick access to the right panel (automatically hidden in sessions that disable the right sidebar).\nTurning this off only hides the button; you can still toggle the panel with the shortcut ({shortcut}).',
} satisfies Record<TitlebarKey, string>

/** Dictionary namespace owned by this plugin. */
export const NS = 'titlebar'
