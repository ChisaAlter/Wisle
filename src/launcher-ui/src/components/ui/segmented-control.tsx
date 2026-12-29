import type { ReactNode } from 'react';
import { Radio } from '@base-ui/react/radio';
import { RadioGroup } from '@base-ui/react/radio-group';
import { cn } from '@/lib/utils';

export interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
  disabled?: boolean;
  title?: string;
}

export interface SegmentedControlProps<T extends string> {
  value: T;
  onValueChange: (value: T) => void;
  options: readonly SegmentedOption<T>[];
  'aria-label'?: string;
  className?: string;
  size?: 'sm' | 'md';
  fullWidth?: boolean;
}

export function SegmentedControl<T extends string>({
  value,
  onValueChange,
  options,
  'aria-label': ariaLabel,
  className,
  size = 'md',
  fullWidth = false,
}: SegmentedControlProps<T>) {
  return (
    <RadioGroup
      value={value}
      onValueChange={(next) => {
        if (typeof next === 'string') {
          onValueChange(next as T);
        }
      }}
      aria-label={ariaLabel}
      data-slot="segmented-control"
      className={cn(
        'inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-inset)] bg-[var(--bg-surface-subtle)] p-1',
        'shadow-[inset_0_0_0_1px_var(--border-subtle),inset_0_1px_2px_rgba(0,0,0,0.04)]',
        fullWidth && 'flex w-full',
        className,
      )}
    >
      {options.map((opt) => (
        <Radio.Root
          key={opt.value}
          value={opt.value}
          disabled={opt.disabled}
          title={opt.title}
          data-slot="segmented-item"
          className={cn(
            'inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-[var(--radius-control)] font-medium select-none',
            size === 'sm' ? 'h-7 px-2.5 text-[12px] leading-4' : 'h-7 px-3 text-[12px] leading-4',
            fullWidth && 'flex-1',
            'text-[var(--ink-secondary)] transition-[background-color,color,box-shadow] duration-[150ms] ease-[var(--ease-spring)]',
            'hover:text-[var(--ink-primary)] hover:bg-[var(--bg-hover)]',
            'data-[checked]:bg-[var(--bg-nav-active)] data-[checked]:text-[var(--ink-primary)] data-[checked]:shadow-[var(--nav-active-shadow)]',
            'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]',
            'disabled:opacity-40 disabled:pointer-events-none',
          )}
        >
          {opt.label}
        </Radio.Root>
      ))}
    </RadioGroup>
  );
}
