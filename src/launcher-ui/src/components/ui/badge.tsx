import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const badgeVariants = cva(
  'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[var(--radius-badge)] px-2 py-0.5 text-[11px] font-medium leading-4 select-none',
  {
    variants: {
      variant: {
        neutral: 'bg-[var(--bg-hover)] text-[var(--ink-secondary)] shadow-[inset_0_0_0_1px_var(--border-subtle)]',
        brand: 'bg-[var(--accent-soft)] text-[var(--accent)] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--accent)_20%,transparent)]',
        success: 'bg-[var(--success-soft)] text-[var(--success-text)] shadow-[inset_0_0_0_1px_var(--success-border)]',
        warning: 'bg-[var(--warning-soft)] text-[var(--warning-text)] shadow-[inset_0_0_0_1px_var(--warning-border)]',
        danger: 'bg-[var(--danger-soft)] text-[var(--danger-text)] shadow-[inset_0_0_0_1px_var(--danger-border)]',
      },
    },
    defaultVariants: {
      variant: 'neutral',
    },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {
  dot?: boolean;
  pulse?: boolean;
}

export function Badge({ className, variant, dot = false, pulse = false, children, ...props }: BadgeProps) {
  return (
    <span data-slot="badge" className={cn(badgeVariants({ variant }), className)} {...props}>
      {dot ? (
        <span
          data-shape="round"
          aria-hidden="true"
          className={cn(
            'inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-current',
            pulse && 'status-dot-pulse',
          )}
        />
      ) : null}
      {children}
    </span>
  );
}
