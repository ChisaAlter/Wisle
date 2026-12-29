import { Progress as BaseProgress } from '@base-ui/react/progress';
import { Check, LoaderCircle } from 'kubai-icons-react/line';
import { cn } from '@/lib/utils';

export function ProgressBar({
  value,
  'aria-label': ariaLabel,
  className,
}: {
  value: number | null;
  'aria-label'?: string;
  className?: string;
}) {
  const clamped = value === null ? null : Math.max(0, Math.min(100, Math.round(value)));
  return (
    <BaseProgress.Root value={clamped} aria-label={ariaLabel} className={cn('w-full', className)}>
      <BaseProgress.Track
        data-shape="round"
        className="relative h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-active)]"
      >
        <BaseProgress.Indicator
          data-shape="round"
          className="h-full rounded-full bg-[var(--accent)] transition-[width] duration-[220ms] ease-[var(--ease-spring)]"
        />
      </BaseProgress.Track>
    </BaseProgress.Root>
  );
}

export const PROGRESS_STEPS = ['resolve', 'download', 'verify', 'install', 'install-wait'] as const;

export function stepRank(phase: string): number {
  if (phase === 'done') return PROGRESS_STEPS.length;
  const idx = PROGRESS_STEPS.indexOf(phase as (typeof PROGRESS_STEPS)[number]);
  return idx === -1 ? 0 : idx;
}

export function PhaseStepper({
  phase,
  labels,
  ariaLabel,
}: {
  phase: string;
  labels: Record<(typeof PROGRESS_STEPS)[number], string>;
  ariaLabel: string;
}) {
  const now = stepRank(phase);
  return (
    <div role="list" aria-label={ariaLabel} className="flex flex-wrap gap-1.5">
      {PROGRESS_STEPS.map((step, index) => {
        const done = index < now;
        const active = index === now;
        return (
          <span
            key={step}
            role="listitem"
            aria-current={active ? 'step' : undefined}
            data-slot="badge"
            className={cn(
              'inline-flex items-center gap-1 rounded-[var(--radius-badge)] px-2 py-0.5 text-[11px] font-medium leading-4',
              done && 'bg-[var(--success-soft)] text-[var(--success-text)] shadow-[inset_0_0_0_1px_var(--success-border)]',
              active && 'bg-[var(--accent-soft)] text-[var(--accent)] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--accent)_30%,transparent)]',
              !done && !active && 'bg-[var(--bg-surface-subtle)] text-[var(--ink-tertiary)] shadow-[inset_0_0_0_1px_var(--border-subtle)]',
            )}
          >
            {done ? (
              <Check size={11} strokeWidth={2.5} trigger="none" aria-hidden="true" />
            ) : active ? (
              <LoaderCircle size={11} strokeWidth={2.2} trigger="none" className="launcher-spinner" aria-hidden="true" />
            ) : (
              <span data-shape="round" className="inline-block h-1.5 w-1.5 rounded-full bg-current opacity-50" aria-hidden="true" />
            )}
            {labels[step]}
          </span>
        );
      })}
    </div>
  );
}
