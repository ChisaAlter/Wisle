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
