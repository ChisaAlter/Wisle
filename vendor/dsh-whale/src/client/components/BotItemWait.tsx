import type { WorkItemFull } from './BotItemDetailView';

export function BotItemWait({ item, locale }: { item: WorkItemFull; locale: string }) {
  if (item.status !== 'waiting') return null;
  const zh = locale === 'zh-CN';
  return <>
    {item.waitNote && <span className="dsh-bots-muted" style={{ overflowWrap: 'anywhere' }}>{item.waitNote}</span>}
    {item.waitUntil && <span className="dsh-bots-muted">
      {zh ? '预计回访：' : 'Check back: '}{new Date(item.waitUntil).toLocaleString(locale)}
    </span>}
  </>;
}
