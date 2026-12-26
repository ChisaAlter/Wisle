import { useEffect, useState } from 'react';
import { CircleAlert, CircleCheck, Info, X, Copy, Check } from 'kubai-icons-react/line';
import { cn } from '@/lib/utils';
import { useI18n } from '@/i18n';

export type NoticeTone = 'info' | 'success' | 'warning' | 'error';

export interface NoticeItem {
  id: string;
  title?: string;
  body: string;
  detail?: string;
  tone: NoticeTone;
  holdMs: number;
}

function NoticeIcon({ tone }: { tone: NoticeTone }) {
  if (tone === 'success') {
    return <CircleCheck size={16} strokeWidth={1.75} trigger="none" className="mt-0.5 shrink-0 text-[var(--success)]" aria-hidden="true" />;
  }
  if (tone === 'error') {
    return <CircleAlert size={16} strokeWidth={1.75} trigger="none" className="mt-0.5 shrink-0 text-[var(--danger)]" aria-hidden="true" />;
  }
  if (tone === 'warning') {
    return <CircleAlert size={16} strokeWidth={1.75} trigger="none" className="mt-0.5 shrink-0 text-[var(--warning)]" aria-hidden="true" />;
  }
  return <Info size={16} strokeWidth={1.75} trigger="none" className="mt-0.5 shrink-0 text-[var(--accent)]" aria-hidden="true" />;
}

function ToastItem({ item, onClose }: { item: NoticeItem; onClose: (id: string) => void }) {
  const { t } = useI18n();
  const [paused, setPaused] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (item.holdMs <= 0 || paused || expanded) return;
    const timer = setTimeout(() => onClose(item.id), item.holdMs);
    return () => clearTimeout(timer);
  }, [item.id, item.holdMs, paused, expanded, onClose]);

  const handleCopy = () => {
    if (!item.detail || !navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(item.detail).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    }, () => {});
  };

  return (
    <div
      role={item.tone === 'error' ? 'alert' : 'status'}
      data-slot="toast"
      data-tone={item.tone}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
      className={cn(
        'launcher-toast-enter launcher-popover flex w-full max-w-[360px] items-start gap-2.5 p-3 text-[12px] leading-4 text-[var(--ink-primary)]',
      )}
    >
      <NoticeIcon tone={item.tone} />
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="selectable break-words leading-5">
          {item.title && item.title !== t('common.noticeTitle') ? (
            <strong className="mr-1 font-semibold">{item.title}:</strong>
          ) : null}
          <span className="text-[var(--ink-secondary)]">{item.body}</span>
        </div>
        {item.detail ? (
          <div className="space-y-1.5">
            {expanded ? (
              <pre className="selectable max-h-36 overflow-auto rounded-[var(--radius-control)] bg-[var(--bg-surface-subtle)] p-2 font-mono text-[11px] leading-4 text-[var(--ink-secondary)] whitespace-pre-wrap break-all">
                {item.detail}
              </pre>
            ) : null}
            <div className="flex items-center gap-3">
              <button
                type="button"
                className="text-[11px] font-medium text-[var(--accent)] hover:underline"
                onClick={() => setExpanded((prev) => !prev)}
              >
                {expanded ? t('common.hideDetails') : t('common.details')}
              </button>
              <button
                type="button"
                className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                onClick={handleCopy}
              >
                {copied ? <Check size={12} strokeWidth={2} trigger="none" /> : <Copy size={12} strokeWidth={1.75} trigger="none" />}
                {copied ? t('common.copied') : t('common.copy')}
              </button>
            </div>
          </div>
        ) : null}
      </div>
      <button
        type="button"
        aria-label={t('common.closeNotice')}
        onClick={() => onClose(item.id)}
        className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[var(--radius-xs)] text-[var(--ink-tertiary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
      >
        <X size={13} strokeWidth={1.75} trigger="none" aria-hidden="true" />
      </button>
    </div>
  );
}

export function ToastStack({
  notices,
  onDismiss,
}: {
  notices: NoticeItem[];
  onDismiss: (id: string) => void;
}) {
  useEffect(() => {
    if (!notices.length) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        const last = notices[notices.length - 1];
        if (last) onDismiss(last.id);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [notices, onDismiss]);

  if (!notices.length) return null;
  return (
    <div id="shell-feedback-stack" className="shell-feedback-stack">
      {notices.map((item) => (
        <ToastItem key={item.id} item={item} onClose={onDismiss} />
      ))}
    </div>
  );
}
