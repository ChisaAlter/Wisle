import { Switch as BaseSwitch } from '@base-ui/react/switch';
import { LoaderCircle } from 'kubai-icons-react/line';
import { cn } from '@/lib/utils';

export interface SwitchProps {
  id?: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  busy?: boolean;
  'aria-label'?: string;
  className?: string;
}

export function Switch({
  id,
  checked,
  onCheckedChange,
  disabled = false,
  busy = false,
  'aria-label': ariaLabel,
  className,
}: SwitchProps) {
  return (
    <BaseSwitch.Root
      id={id}
      checked={checked}
      onCheckedChange={onCheckedChange}
      disabled={disabled || busy}
      aria-label={ariaLabel}
      aria-busy={busy ? 'true' : undefined}
      data-slot="switch"
      data-shape="round"
      className={cn(
        'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5',
        'bg-[var(--switch-track)] transition-colors duration-[160ms] ease-[var(--ease-spring)]',
        'data-[checked]:bg-[var(--switch-track-checked)]',
        'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]',
        'disabled:opacity-45 disabled:cursor-not-allowed',
        className,
      )}
    >
      <BaseSwitch.Thumb
        data-shape="round"
        className={cn(
          'flex h-4 w-4 items-center justify-center rounded-full bg-[var(--switch-thumb)] shadow-[0_1px_2px_rgba(0,0,0,0.2)]',
          'transition-transform duration-[180ms] ease-[var(--ease-spring)]',
          'data-[checked]:translate-x-4 data-[checked]:bg-[var(--switch-thumb-checked)]',
        )}
      >
        {busy ? (
          <LoaderCircle
            size={10}
            strokeWidth={2.2}
            trigger="none"
            className="launcher-spinner text-[var(--ink-primary)] data-[checked]:text-[var(--ink-on-primary-btn)]"
            aria-hidden="true"
          />
        ) : null}
      </BaseSwitch.Thumb>
    </BaseSwitch.Root>
  );
}
