/** Visual-reply settings and conversation-card copy. */

/** Locale namespace shared with the stable Host settings entry. */
export const NS = 'visual-replies'

/** Chinese dictionary and key-set source of truth. */
export const zh = {
  'settings.title': '视觉回复',
  'settings.description': '开启后，智能体可在会话中生成独立的交互式 HTML 页面（如图表、对比视图、交互控件）并内嵌展示。\n• 运行与安全：页面在隔离沙箱内运行，禁止外部网络请求，也无法访问应用数据、本地文件、凭据或工具。\n• 条件与限制：仅桌面端支持交互预览，浏览器和移动端可查看源码或保存为 HTML；智能体发布前检查截图需使用支持图片输入的模型。\n• 关闭影响：关闭后不再生成新页面，此前已发布的页面仍可查看。',
  'settings.close': '关闭',
  'settings.saveFailed': '无法保存设置，请重试。',
  'settings.unavailable': '当前连接无法更改此设置。',
  'card.title': '视觉回复',
  'card.preview': '预览',
  'card.expand': '展开页面',
  'card.collapse': '收起页面',
  'card.source': '查看源码',
  'card.hideSource': '隐藏源码',
  'card.sourceTitle': 'HTML 源码',
  'card.reload': '重新加载',
  'card.save': '保存 HTML',
  'card.saveFailed': '无法保存页面，请重试。',
  'card.loading': '加载中…',
  'card.loadFailed': '页面加载失败，请重新加载。',
  'card.loadNotReferenced': '这个页面不属于当前会话，无法读取。',
  'card.loadTooLarge': '页面超过 25 MB 的读取上限，无法加载。',
  'card.loadInvalidUtf8': '页面格式无效，无法读取。',
  'card.loadMissing': '页面附件已不存在，无法读取。',
  'card.loadCorrupt': '页面附件已损坏，无法读取。',
  'card.loadInvalidRef': '页面附件无效，无法读取。',
  'card.loadSessionMissing': '此会话已不存在，无法读取页面。',
  'card.frameTitle': '视觉回复：{title}',
  'card.desktopOnly': '请在 Wisle 桌面端打开此页面以交互预览。',
  'card.close': '关闭页面',
} satisfies Record<string, string>

/** All visual-reply product-copy keys. */
export type VisualRepliesKey = keyof typeof zh

/** English dictionary checked against the Chinese key set. */
export const en = {
  'settings.title': 'Visual replies',
  'settings.description': 'Allows the agent to generate self-contained interactive HTML pages (such as diagrams, comparisons, and interactive controls) inside sessions.\n• Isolation & security: Pages run in an isolated sandbox with external network requests disabled and no access to app data, local files, credentials, or tools.\n• Requirements: Interactive preview is available in the desktop app only (web and mobile can view source or save HTML). Screenshot checks before publishing require a vision-capable model.\n• When off: No new visual replies are generated; previously published pages remain viewable.',
  'settings.close': 'Close',
  'settings.saveFailed': 'Could not save this setting. Try again.',
  'settings.unavailable': 'This setting cannot be changed through the current connection.',
  'card.title': 'Visual reply',
  'card.preview': 'Preview',
  'card.expand': 'Expand page',
  'card.collapse': 'Collapse page',
  'card.source': 'View source',
  'card.hideSource': 'Hide source',
  'card.sourceTitle': 'HTML source',
  'card.reload': 'Reload',
  'card.save': 'Save HTML',
  'card.saveFailed': 'Could not save the page. Try again.',
  'card.loading': 'Loading…',
  'card.loadFailed': 'The page could not be loaded. Reload to try again.',
  'card.loadNotReferenced': 'This page is not referenced by the current session and cannot be read.',
  'card.loadTooLarge': 'The page exceeds the 25 MB read limit and cannot be loaded.',
  'card.loadInvalidUtf8': 'The page format is invalid and cannot be read.',
  'card.loadMissing': 'The page attachment no longer exists and cannot be read.',
  'card.loadCorrupt': 'The page attachment is damaged and cannot be read.',
  'card.loadInvalidRef': 'The page attachment is invalid and cannot be read.',
  'card.loadSessionMissing': 'This session no longer exists, so the page cannot be read.',
  'card.frameTitle': 'Visual reply: {title}',
  'card.desktopOnly': 'Open this page in the Wisle desktop app for an interactive preview.',
  'card.close': 'Close page',
} satisfies Record<VisualRepliesKey, string>

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Visual replies own their settings, page controls, and status copy. */
    'visual-replies': VisualRepliesKey
  }
}
