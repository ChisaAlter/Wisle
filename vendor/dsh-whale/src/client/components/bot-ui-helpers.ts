// Shared pure UI helpers for Whale Bot components (IME guard, markdown preview
// stripping, byte/time formatting, managed read-only file detection, popover bus).

import type { KeyboardEvent as ReactKeyboardEvent } from 'react';

export const BOT_CLOSE_POPOVERS_EVENT = 'dsh-bots:close-popovers';

export function dispatchCloseAllBotPopovers(): void {
  if (typeof window === 'undefined' || typeof CustomEvent === 'undefined') {
    return;
  }
  window.dispatchEvent(new CustomEvent(BOT_CLOSE_POPOVERS_EVENT));
}

export function isImeComposing(
  event: Pick<ReactKeyboardEvent, 'key'> & {
    nativeEvent?: { isComposing?: boolean; keyCode?: number };
    isComposing?: boolean;
    keyCode?: number;
  },
): boolean {
  if (event.isComposing === true) return true;
  if (event.nativeEvent?.isComposing === true) return true;
  if (event.keyCode === 229 || event.nativeEvent?.keyCode === 229) return true;
  if (event.key === 'Process') return true;
  return false;
}

export function stripMarkdownPreview(raw: string | null | undefined, maxLen?: number): string {
  if (!raw || typeof raw !== 'string') return '';
  let text = raw
    // Strip fenced code blocks markers, keeping inner one-line summary.
    .replace(/```[\w-]*\r?\n?/g, ' ')
    // Images: ![alt](url) -> alt or [image]
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt: string) => (alt.trim() ? alt.trim() : ''))
    // Links: [label](url) -> label
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    // Inline code backticks
    .replace(/`([^`]+)`/g, '$1')
    // Headings, blockquotes, list bullets
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+)/gm, '')
    // Bold / italic / strikethrough markers
    .replace(/(\*\*|__|~~)(.*?)\1/g, '$2')
    .replace(/(^|[\s(])([*_])(?=\S)(.+?)(?<=\S)\2(?=[\s).,!?:;]|$)/g, '$1$3')
    // Collapse remaining stray formatting markers & whitespace
    .replace(/[*_~`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (typeof maxLen === 'number' && maxLen > 0 && text.length > maxLen) {
    text = `${text.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
  }
  return text;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
    return '0 B';
  }
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatBotRelativeTime(
  ts: number | null | undefined,
  now: number,
  locale: 'zh-CN' | 'en-US' = 'zh-CN',
): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return '';
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  const zh = locale === 'zh-CN';
  if (diffSec < 60) return zh ? '刚刚' : 'now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return zh ? `${mins} 分钟前` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return zh ? `${hours} 小时前` : `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return zh ? `${days} 天前` : `${days}d`;
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return zh ? `${weeks} 周前` : `${weeks}w`;
  const months = Math.max(1, Math.floor(days / 30));
  return zh ? `${months} 个月前` : `${months}mo`;
}

const READONLY_MANAGED_EXACT = new Set(['bot.json', 'agents.md', 'claude.md']);

/**
 * Managed configuration / system files inside a Bot's Home folder that must not
 * be overwritten directly via the Files tab raw editor (matches backend guard).
 * SOUL.md, CREW.md, NOTES.md, memory/*, reports/*, decisions/*, skills/* remain editable.
 */
export function isReadOnlyManagedBotFile(relPath: string | null | undefined): boolean {
  if (!relPath) return false;
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  if (!normalized) return false;
  if (READONLY_MANAGED_EXACT.has(normalized)) return true;
  if (normalized === '.whale' || normalized.startsWith('.whale/')) return true;
  if (normalized === '_meta' || normalized.startsWith('_meta/')) return true;
  if (normalized.endsWith('.db') || normalized.endsWith('.sqlite') || normalized.endsWith('.sqlite3')) {
    return true;
  }
  return false;
}

export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const platform = (
    (navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform
    || navigator.platform
    || navigator.userAgent
    || ''
  );
  return /mac|darwin|iphone|ipad/i.test(platform);
}

export function toLocalDateTimeInputValue(ms: number = Date.now()): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function humanizeBotErrorMessage(err: unknown, zh: boolean): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const code = typeof (err as { code?: unknown })?.code === 'string'
    ? String((err as { code?: string }).code)
    : '';
  const combined = `${code} ${raw}`;
  if (/review_verdict_blocking|review_verdict_unclaimed/iu.test(combined)) {
    return zh
      ? '独立评审结论尚未处理，请先查看评审意见并确认或退回补充。'
      : 'Independent review verdict is still pending acknowledgement or revision.';
  }
  if (/review_candidate_mismatch|review_changed|oid_drift/iu.test(combined)) {
    return zh
      ? '目标分支或交付快照已变化，建议刷新改动或退回补充。'
      : 'Target branch or deliverable snapshot changed. Reload diff or request revision.';
  }
  if (/workspace_required|workspace_needs_rebind/iu.test(combined)) {
    return zh
      ? '尚未绑定有效本地工作区，请先到「队友设置 → 电脑与工作区」选择目录。'
      : 'No valid local workspace bound. Select a workspace in Teammate Settings → Computer.';
  }
  if (/STALE_LEASE_EPOCH|stale lease epoch|membership_epoch_mismatch/iu.test(combined)) {
    return zh
      ? '队友运行位置或成员状态已切换，请刷新后重试。'
      : 'Teammate placement or membership changed. Refresh and try again.';
  }
  if (/node_offline_during_verify/iu.test(combined)) {
    return zh ? '验证期间目标设备已离线，稍后会自动重试。' : 'Target device went offline during verification.';
  }
  if (/node_offline/iu.test(combined)) {
    return zh ? '目标设备当前离线，连接恢复后可继续。' : 'Target device is offline and will resume when reconnected.';
  }
  if (/runner_paused/iu.test(combined)) {
    return zh ? '远端执行已暂停，可稍后恢复或取消。' : 'Remote execution is paused.';
  }
  if (/resume_failed/iu.test(combined)) {
    return zh ? '远端任务恢复失败，请检查设备连接后重试。' : 'Failed to resume remote execution. Check device connectivity and retry.';
  }
  return raw;
}
