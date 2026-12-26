import * as React from 'react';
import { Checkbox as BaseCheckbox } from '@base-ui/react/checkbox';
import { Check, Minus } from 'kubai-icons-react/line';
import { cn } from '@/lib/utils';

export interface CheckboxProps {
  id?: string;
  name?: string;
  value?: string;
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  hidden?: boolean;
  onCheckedChange: (checked: boolean) => void;
  'aria-label'?: string;
  className?: string;
}

export function Checkbox({
  id,
  name,
  value,
  checked,
  indeterminate = false,
  disabled = false,
  hidden = false,
  onCheckedChange,
  'aria-label': ariaLabel,
  className,
}: CheckboxProps) {
  if (hidden) return null;
  return (
    <BaseCheckbox.Root
      id={id}
      name={name}
      value={value}
      checked={checked}
      indeterminate={indeterminate}
      disabled={disabled}
      onCheckedChange={(next) => onCheckedChange(Boolean(next))}
      aria-label={ariaLabel}
      data-slot="checkbox"
      className={cn(
        'inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[5px]',
        'bg-[var(--bg-surface)] shadow-[inset_0_0_0_1px_var(--border-strong)]',
        'transition-[background-color,box-shadow,transform] duration-[120ms] ease-[var(--ease-spring)]',
        'data-[checked]:bg-[var(--btn-primary-bg)] data-[checked]:text-[var(--ink-on-primary-btn)] data-[checked]:shadow-none',
        'data-[indeterminate]:bg-[var(--btn-primary-bg)] data-[indeterminate]:text-[var(--ink-on-primary-btn)] data-[indeterminate]:shadow-none',
        'active:scale-95',
        'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]',
        'disabled:opacity-40 disabled:pointer-events-none',
        className,
      )}
    >
      <BaseCheckbox.Indicator keepMounted={false} className="inline-flex items-center justify-center">
        {indeterminate ? (
          <Minus size={11} strokeWidth={2.5} trigger="none" aria-hidden="true" />
        ) : (
          <Check size={11} strokeWidth={2.5} trigger="none" aria-hidden="true" />
        )}
      </BaseCheckbox.Indicator>
    </BaseCheckbox.Root>
  );
}
