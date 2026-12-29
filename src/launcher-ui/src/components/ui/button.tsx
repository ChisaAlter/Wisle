import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { LoaderCircle } from 'kubai-icons-react/line';
import { cn } from '@/lib/utils';

const buttonVariants = cva(
  [
    'relative inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap',
    'rounded-[var(--radius-control)] font-medium select-none',
    'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]',
    'disabled:opacity-45 disabled:pointer-events-none',
  ].join(' '),
  {
    variants: {
      variant: {
        primary: 'btn-primary-tactile',
        secondary: 'btn-secondary-tactile',
        ghost: 'btn-ghost-tactile',
        danger: 'btn-danger-tactile',
        link: 'text-[var(--accent)] hover:underline underline-offset-2 p-0 h-auto bg-transparent shadow-none',
      },
      size: {
        sm: 'h-7 px-3 text-[12px] leading-4',
        md: 'h-8 px-3 text-[13px] leading-4',
        lg: 'h-9 px-4 text-[13px] leading-5',
        icon: 'h-8 w-8 p-0',
        'icon-sm': 'h-7 w-7 p-0',
      },
    },
    defaultVariants: {
      variant: 'secondary',
      size: 'md',
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  busy?: boolean;
  busyLabel?: string;
  doneLabel?: string | null;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  (
    {
      className,
      variant,
      size,
      type = 'button',
      busy = false,
      busyLabel,
      doneLabel = null,
      disabled,
      children,
      ...props
    },
    ref,
  ) => {
    const showOverlay = busy || Boolean(doneLabel);
    return (
      <button
        ref={ref}
        type={type}
        data-slot="button"
        disabled={disabled || busy}
        aria-busy={busy ? 'true' : undefined}
        className={cn(buttonVariants({ variant, size }), className)}
        {...props}
      >
        <span className={cn('inline-flex items-center justify-center gap-2', showOverlay && 'invisible')}>
          {children}
        </span>
        {showOverlay ? (
          <span className="pointer-events-none absolute inset-0 inline-flex items-center justify-center gap-1.5 px-2 text-inherit">
            {busy ? (
              <LoaderCircle size={14} strokeWidth={2} trigger="none" className="launcher-spinner shrink-0" aria-hidden="true" />
            ) : null}
            <span className="truncate">{busy ? (busyLabel ?? children) : doneLabel}</span>
          </span>
        ) : null}
      </button>
    );
  },
);
Button.displayName = 'Button';

export { buttonVariants };
