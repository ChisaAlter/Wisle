// dsh-usage-panel · zh/en dictionaries + tiny i18n runtime.
//
// Uses the DSH locale service when available (register + bind, lookup chain
// active → zh fallback → key); otherwise falls back to a self-contained zh
// dictionary so the panel still renders in older runtimes. Host errors are
// machine-readable codes — translation happens HERE, never in the host.
import type { Locale } from '../shared/format.ts'

export const NS = 'usage-panel'

export const zhCN: Record<string, string> = {
  'nav.label': '用量与费用',
  'nav.subtitle': '本地用量统计',
  'kpi.total': 'Token 总用量',
  'kpi.total.detail': '输入 {input} · 输出 {output} · 缓存读 {cacheRead}',
  'kpi.sessions': '会话数',
  'kpi.sessions.detail': '共 {total} · 主会话 {main} · 子智能体 {subagent}',
  'kpi.topModel': '最常用模型',
  'kpi.topModel.detail': '占比 {pct}%',
  'kpi.hitRate': '缓存命中率',
  'kpi.hitRate.detail': '读 {read} · 写 {write}',
  'kpi.hitRate.none': '暂无缓存数据',
  'kpi.cost': '估算费用',
  'kpi.cost.detail': '峰段 {peak} · 谷段 {idle}',
  'kpi.cost.none': '未定价',
  'sessions.cost.none': '模型未定价',
  'heat.title': '活跃热力图',
  'heat.sub.fallback': '最近 182 天 · UTC',
  'heat.window': '{tokens} Tokens · 活跃 {active} 天',
  'heat.range': '{range}：{tokens} Tokens · 活跃 {active}/{total} 天',
  'heat.clear': '清除选择',
  'heat.hint': '单击选日期 · Shift+单击选范围',
  'heat.less': '少',
  'heat.more': '多',
  'heat.day': '{date} · {tokens} Tokens',
  'heat.cost': '当日费用',
  'heat.costNone': '未定价',
  'bar.title': '每日 Token 用量',
  'bar.sub': '按模型堆叠',
  'bar.day': '{date} · 共 {tokens} Tokens',
  'bar.rangeDays': '{days} 天',
  'donut.title': '模型用量',
  'donut.model': '模型',
  'donut.tokens': '用量',
  'donut.cap': 'Token 总用量',
  'donut.other': '其他',
  'donut.share': '占比',
  'donut.hitRate': '命中率',
  'sessions.title': '会话用量排行',
  'sessions.sub': '全部历史',
  'sessions.untitled': '未命名会话',
  'sessions.main': '主会话',
  'sessions.subagent': '子智能体',
  'sessions.tokens': '{tokens} Tokens',
  'sessions.lastActive': '最近活跃 {date}',
  'sessions.hSession': '会话',
  'sessions.hType': '类型',
  'sessions.hActive': '最近活跃',
  'sessions.hCost': '费用',
  'sessions.hTokens': 'Token 用量',
  'sessions.more': '显示更多…',
  'sessions.moreLoading': '加载中…',
  'sort.by': '按',
  'sort.tokens': 'Token 排序',
  'sort.cost': '费用排序',
  'projects.title': '项目用量排行',
  'projects.sub': '按工作目录',
  'projects.hProject': '项目',
  'projects.hCost': '费用合计',
  'projects.hTokens': 'Token 用量',
  'projects.empty': '暂无项目用量数据',
  'projects.loading': '正在加载项目用量…',
  'providers.title': '提供商用量',
  'export.button': '导出',
  'export.json': '导出 JSON',
  'export.daily': '导出每日 CSV',
  'export.models': '导出模型 CSV',
  'export.file.daily': 'dsh-usage-panel-daily.csv',
  'export.file.models': 'dsh-usage-panel-models.csv',
  'export.file.json': 'dsh-usage-panel-overview.json',
  'export.failed': '导出失败：{msg}',
  'refresh.button': '刷新',
  'refresh.loading': '刷新中…',
  'refresh.title': '刷新统计',
  'status.loading': '统计中…',
  'status.loading.hint': '正在读取本地会话日志，历史较多时请稍候',
  'status.fresh': '更新于 {time} UTC',
  'status.stale': '更新于 {time} · 同步中…',
  'status.fallback': '显示缓存数据（更新失败于 {time}）',
  'status.error': '加载失败：{msg}',
  'status.repair': '修复',
  'status.repairLoading': '修复中…',
  'status.repairHint': '{count} 个会话日志读取失败',
  'status.repairDone': '已修复并恢复 {count} 条事件（原件已备份）',
  'status.repairRefreshFailed': '已修复并恢复 {count} 条事件（原件已备份）；统计刷新失败，请刷新重试',
  'status.repairStill': '修复已生效（文件已重写）。如提示仍显示，请重启 Wisle。',
  'status.repairFailed': '修复失败：{msg}',
  'source.magpie': '云端网关（{calls} 次调用 · {from} – {to} UTC）· 明细来自本地日志',
  'source.magpieEmpty': '云端网关（{calls} 次调用 · {from} – {to} UTC）· 本地日志 0 条',
  'source.logs': '数据来源：本地会话日志',
  'empty.title': '暂无统计数据',
  'empty.hint': '在 Wisle 中开始对话后将统计 Token 用量',
  'empty.localTitle': '暂无本地会话统计数据',
  'empty.localHint': '云端网关已记录 {calls} 次调用；在 Wisle 中开始对话后将显示本地明细。',
  'error.title': '用量统计加载异常',
  'error.reset': '清空缓存并重试',
  'error.detail': '错误信息：{msg}',
  'error.timeout': '请求超时，请重试',
  'error.unknown': '未知错误',
  'unit.tokens': '{n} Tokens',
  'date.today': '今天',
  'strip.estimate': '估算费用，非账单',
  'billing.button': '设置',
  'billing.title': '计费设置',
  'billing.loading': '正在加载计费设置…',
  'billing.close': '关闭',
  'billing.save': '保存',
  'billing.saving': '保存中…',
  'billing.idleToggleNote': '按峰段与谷段分别计价，关闭则统一计价。',
  // Inserted next to the switch note it describes (peak row + single price row).
  'billing.periodSingle': '价格',
  'billing.peakValleyLabel': '峰谷分时计价',
  'billing.peakHint': '单位：元 / 百万 Tokens（谷段默认半价）',
  // With 峰谷计价 OFF the entered price is written into BOTH columns, so the
  // note may state plainly that both periods bill it.
  'billing.flatHint': '统一计价：峰段与谷段同价',
  'billing.modelsNone': '未配置模型提供商',
  'billing.modelsTitle': '模型选择',
  'billing.providerLabel': '提供商',
  'billing.unknownProvider': '未知提供商',
  'billing.modelLabel': '模型',
  'billing.commit': '应用当前模型',
  'billing.updated': '已更新：{model}',
  'billing.configuredTitle': '已配置价格',
  'billing.badgeOfficial': '官方',
  'billing.badgeCustom': '自定义',
  'billing.edit': '编辑',
  'billing.remove': '删除',
  'billing.err.pickModel': '请先选择模型',
  'billing.filterPlaceholder': '搜索模型…',
  'billing.filterNone': '没有匹配的模型',
  'billing.editorTitle': '价格输入',
  'billing.defaultHint': '默认采用官方价格，修改保存即覆盖为自定义价',
  'billing.unknownHint': '无官方定价，请填写自定义价格',
  'billing.editorEmpty': '选择模型以编辑价格',
  'billing.hit': '缓存命中',
  'billing.miss': '未命中',
  'billing.out': '输出',
  'billing.flat': '关闭峰谷计价',
  'billing.flatShort': '关闭峰谷',
  'billing.idle': '自定义谷段价',
  'billing.idleShort': '谷段价',
  'billing.idleToggle': '峰谷计价',
  'billing.periodPeak': '峰段价格',
  'billing.periodIdle': '谷段价格',
  'billing.priceUnit': '元 / 百万 Tokens',
  'billing.addModel': '添加',
  'billing.addModelPlaceholder': '输入模型 ID',
  'billing.saveError': '保存失败：{msg}',
  'billing.loadError': '设置加载失败：{msg}',
  'billing.retry': '重试',
  'billing.err.invalidPrice': '「{key}」价格无效：三个价格都必须是非负数字',
  'billing.err.invalidIdle': '「{key}」谷段价格无效：三个价格都必须是非负数字',
  'billing.err.invalidSingle': '「{key}」价格无效：三个价格都必须是非负数字',
}

export const enUS: Record<string, string> = {
  'nav.label': 'Usage & costs',
  'nav.subtitle': 'Local usage analytics',
  'kpi.total': 'Total tokens',
  'kpi.total.detail': 'In {input} · Out {output} · Cache read {cacheRead}',
  'kpi.sessions': 'Sessions',
  'kpi.sessions.detail': 'Total {total} · Main {main} · Subagent {subagent}',
  'kpi.topModel': 'Top model',
  'kpi.topModel.detail': 'Share {pct}%',
  'kpi.hitRate': 'Cache hit rate',
  'kpi.hitRate.detail': 'Read {read} · Write {write}',
  'kpi.hitRate.none': 'No cache data yet',
  'kpi.cost': 'Estimated cost',
  'kpi.cost.detail': 'Peak {peak} · Off-peak {idle}',
  'kpi.cost.none': 'Unpriced',
  'sessions.cost.none': 'Model unpriced',
  'heat.title': 'Activity heatmap',
  'heat.sub.fallback': 'Last 182 days · UTC',
  'heat.window': '{tokens} tokens · {active} active days',
  'heat.range': '{range}: {tokens} tokens · {active}/{total} active days',
  'heat.clear': 'Clear selection',
  'heat.hint': 'Click a day · Shift+click for range',
  'heat.less': 'Less',
  'heat.more': 'More',
  'heat.day': '{date} · {tokens} tokens',
  'heat.cost': 'Day cost',
  'heat.costNone': 'Not priced',
  'bar.title': 'Daily token usage',
  'bar.sub': 'Stacked by model',
  'bar.day': '{date} · {tokens} tokens total',
  'bar.rangeDays': '{days}d',
  'donut.title': 'Model usage',
  'donut.model': 'Model',
  'donut.tokens': 'Tokens',
  'donut.cap': 'Total tokens',
  'donut.other': 'Other',
  'donut.share': 'Share',
  'donut.hitRate': 'Hit rate',
  'sessions.title': 'Top sessions',
  'sessions.sub': 'All-time',
  'sessions.untitled': 'Untitled session',
  'sessions.main': 'Main',
  'sessions.subagent': 'Subagent',
  'sessions.tokens': '{tokens} tokens',
  'sessions.lastActive': 'Active {date}',
  'sessions.hSession': 'Session',
  'sessions.hType': 'Type',
  'sessions.hActive': 'Last active',
  'sessions.hCost': 'Cost',
  'sessions.hTokens': 'Tokens',
  'sessions.more': 'Show more…',
  'sessions.moreLoading': 'Loading…',
  'sort.by': 'Sort by',
  'sort.tokens': 'Tokens',
  'sort.cost': 'Cost',
  'projects.title': 'Project usage',
  'projects.sub': 'By directory',
  'projects.hProject': 'Project',
  'projects.hCost': 'Cost',
  'projects.hTokens': 'Tokens',
  'projects.empty': 'No project usage yet',
  'projects.loading': 'Loading project usage…',
  'providers.title': 'Providers',
  'export.button': 'Export',
  'export.json': 'Export JSON',
  'export.daily': 'Export daily CSV',
  'export.models': 'Export model CSV',
  'export.file.daily': 'dsh-usage-panel-daily.csv',
  'export.file.models': 'dsh-usage-panel-models.csv',
  'export.file.json': 'dsh-usage-panel-overview.json',
  'export.failed': 'Export failed: {msg}',
  'refresh.button': 'Refresh',
  'refresh.loading': 'Refreshing…',
  'refresh.title': 'Refresh stats',
  'status.loading': 'Scanning…',
  'status.loading.hint': 'Reading local session logs; large histories may take a moment',
  'status.fresh': 'Updated at {time}',
  'status.stale': 'Updated {time} · refreshing…',
  'status.fallback': 'Showing cached data (last refresh failed at {time})',
  'status.error': 'Failed to load: {msg}',
  'status.repair': 'Repair',
  'status.repairLoading': 'Repairing…',
  'status.repairHint': 'Could not read {count} session logs',
  'status.repairDone': 'Repaired and restored {count} events (original backed up)',
  'status.repairRefreshFailed': 'Repaired and restored {count} events (original backed up); statistics failed to refresh. Please refresh again.',
  'status.repairStill': 'Repair applied. If this notice persists, restart Wisle.',
  'status.repairFailed': 'Repair failed: {msg}',
  'source.magpie': 'Cloud gateway ({calls} calls · {from} – {to} UTC) · details from local logs',
  'source.magpieEmpty': 'Cloud gateway ({calls} calls · {from} – {to} UTC) · 0 local logs',
  'source.logs': 'Source: local session logs',
  'empty.title': 'No statistics yet',
  'empty.hint': 'Token usage appears here once you start using Wisle',
  'empty.localTitle': 'No local session statistics yet',
  'empty.localHint': 'Cloud gateway recorded {calls} calls; local details appear once you start using Wisle.',
  'error.title': 'Usage panel encountered an error',
  'error.reset': 'Clear cache and retry',
  'error.detail': 'Error: {msg}',
  'error.timeout': 'Request timed out',
  'error.unknown': 'Unknown error',
  'unit.tokens': '{n} tokens',
  'date.today': 'Today',
  'strip.estimate': 'Estimate, not a bill',
  'billing.button': 'Settings',
  'billing.title': 'Billing settings',
  'billing.loading': 'Loading billing settings…',
  'billing.close': 'Close',
  'billing.save': 'Save',
  'billing.saving': 'Saving…',
  'billing.idleToggleNote': 'Bill peak and off-peak separately, or use one flat rate.',
  // Inserted next to the switch note it describes (peak row + single price row).
  'billing.periodSingle': 'Price',
  'billing.peakValleyLabel': 'Peak/off-peak pricing',
  'billing.peakHint': 'CNY / 1M tokens (off-peak defaults to 50%)',
  // With 峰谷计价 OFF the entered price is written into BOTH columns, so the
  // note may state plainly that both periods bill it.
  'billing.flatHint': 'Flat rate: same price for peak and off-peak',
  'billing.modelsNone': 'No providers configured',
  'billing.modelsTitle': 'Model selection',
  'billing.providerLabel': 'Provider',
  'billing.unknownProvider': 'Unknown provider',
  'billing.modelLabel': 'Model',
  'billing.commit': 'Apply to model',
  'billing.updated': 'Updated: {model}',
  'billing.configuredTitle': 'Configured prices',
  'billing.badgeOfficial': 'Official',
  'billing.badgeCustom': 'Custom',
  'billing.edit': 'Edit',
  'billing.remove': 'Remove',
  'billing.err.pickModel': 'Select a model first',
  'billing.filterPlaceholder': 'Filter models…',
  'billing.filterNone': 'No matching models',
  'billing.editorTitle': 'Price editor',
  'billing.defaultHint': 'Defaults to official price; save to override',
  'billing.unknownHint': 'No official price; enter custom pricing',
  'billing.editorEmpty': 'Select a model to edit pricing',
  'billing.hit': 'Cache hit',
  'billing.miss': 'Cache miss',
  'billing.out': 'Output',
  'billing.flat': 'Flat pricing',
  'billing.flatShort': 'Flat',
  'billing.idleToggle': 'Peak/valley',
  'billing.periodPeak': 'Peak prices',
  'billing.periodIdle': 'Off-peak prices',
  'billing.priceUnit': 'CNY / 1M tokens',
  'billing.idle': 'Custom off-peak',
  'billing.idleShort': 'Off-peak',
  'billing.addModel': 'Add',
  'billing.addModelPlaceholder': 'Model ID',
  'billing.saveError': 'Save failed: {msg}',
  'billing.loadError': 'Settings failed to load: {msg}',
  'billing.retry': 'Retry',
  'billing.err.invalidPrice': 'Invalid price for "{key}": all three prices must be non-negative numbers',
  'billing.err.invalidIdle': 'Invalid off-peak price for "{key}": all three prices must be non-negative numbers',
  'billing.err.invalidSingle': 'Invalid price for "{key}": all three prices must be non-negative numbers',
}

export const dictionaries: Record<string, Record<string, string>> = {
  'zh-CN': zhCN,
  'en-US': enUS,
}

export interface I18n {
  t(key: string, params?: Record<string, string | number>): string
  locale: Locale
  subscribe(cb: () => void): () => void
  getSnapshot(): Locale
  /** Re-read the active locale; called by the caller on 'locale/change'. */
  update(): void
  /** Release runtime subscriptions (plugin dispose). */
  dispose(): void
}

export interface LocaleRuntimeLike {
  /**
   * DSH locale ids are `'zh'` / `'en'` (LOCALE_IDS) — NOT 'zh-CN'/'en-US'.
   * Object form mirrors the framework's own registration convention.
   */
  register(ns: string, dicts: Record<string, Record<string, string>>): () => void
  bind(ns: string): (key: string, params?: Record<string, unknown>) => string
  getSnapshot(): { active: string }
  /** LocaleFace subscribe: fires on locale switches AND dict registrations. */
  subscribe?(fn: () => void): () => void
}

function interpolate(text: string, params?: Record<string, string | number>): string {
  if (!params) return text
  return text.replace(/\{(\w+)\}/g, (_, name: string) => {
    const v = params[name]
    return v === undefined ? '{' + name + '}' : String(v)
  })
}

const DICTS: Record<Locale, Record<string, string>> = { 'zh-CN': zhCN, 'en-US': enUS }

function lookup(locale: Locale, key: string): string {
  const dict = DICTS[locale]
  if (dict && dict[key]) return dict[key]
  return DICTS['zh-CN']![key] || key
}

/** Build the i18n instance; uses the DSH locale runtime when present. */
export function createI18n(runtime?: LocaleRuntimeLike): I18n {
  if (!runtime) {
    return {
      t: (key, params) => interpolate(lookup('zh-CN', key), params),
      locale: 'zh-CN',
      subscribe: () => () => {},
      getSnapshot: () => 'zh-CN',
      update: () => {},
      dispose: () => {},
    }
  }
  const rt = runtime // const narrowing survives into closures
  const listeners = new Set<() => void>()
  let active: Locale = normalizeLocale(rt.getSnapshot().active)
  try {
    rt.register(NS, { zh: zhCN, en: enUS })
  } catch {
    // Best-effort: local dictionaries remain the fallback either way.
  }
  const translated = rt.bind(NS)
  const resolve = (key: string, params?: Record<string, string | number>): string => {
    let text: string | undefined
    try {
      // No params here: the runtime fails loud by returning the KEY ITSELF,
      // and interpolation is our single source below.
      text = translated(key)
    } catch {
      text = undefined
    }
    // A truthy-but-unresolved key must NOT bypass the local dictionary.
    if (!text || text === key) text = lookup(active, key)
    return interpolate(text, params)
  }
  function update(): void {
    const next = normalizeLocale(rt.getSnapshot().active)
    if (next !== active) {
      active = next
      for (const cb of listeners) cb()
    }
  }
  // Ride the runtime's own snapshot subscription: covers locale switches AND
  // late dictionary registrations (both bump its revision).
  const disposeRuntimeSub = rt.subscribe ? rt.subscribe(update) : null
  return {
    t: resolve,
    // Getter: `locale` must track switches (the field itself would be a
    // creation-time snapshot).
    get locale(): Locale {
      return active
    },
    subscribe: (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    getSnapshot: () => active,
    update,
    dispose: () => {
      if (disposeRuntimeSub) disposeRuntimeSub()
    },
  }
}

export function normalizeLocale(id: string): Locale {
  return id && id.toLowerCase().startsWith('en') ? 'en-US' : 'zh-CN'
}
