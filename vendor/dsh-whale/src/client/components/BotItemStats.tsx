export type DigestStatus = 'needs_you' | 'review' | 'waiting' | 'done';

interface BotItemStatsProps {
  zh: boolean;
  filter: string;
  counts: Record<DigestStatus, number> | null;
  onSelect: (status: DigestStatus) => void;
}

export function BotItemStats({ zh, filter, counts, onSelect }: BotItemStatsProps) {
  const stats = [
    ['needs_you', zh ? '待确认' : 'Decide'],
    ['review', zh ? '待验收' : 'Review'],
    ['waiting', zh ? '等待中' : 'Waiting'],
    ['done', zh ? '已完成' : 'Done'],
  ] as const;
  return (
    <div className="dsh-bots-digest-strip">
      {stats.map(([status, label]) => (
        <button type="button" className="dsh-bots-digest-stat" key={status}
          aria-pressed={filter === status} data-status={status}
          data-warn={Boolean(counts?.[status]) && (status === 'needs_you' || status === 'review')}
          onClick={() => onSelect(status)}>
          <span>{label}</span><strong>{counts?.[status] ?? '—'}</strong>
        </button>
      ))}
    </div>
  );
}
