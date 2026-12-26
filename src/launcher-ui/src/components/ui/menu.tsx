import * as React from 'react';
import { Menu as BaseMenu } from '@base-ui/react/menu';
import { cn } from '@/lib/utils';

export const Menu = BaseMenu.Root;
export const MenuTrigger = BaseMenu.Trigger;
export const MenuSeparator = React.forwardRef<HTMLDivElement, React.ComponentPropsWithoutRef<typeof BaseMenu.Separator>>(
  ({ className, ...props }, ref) => (
    <BaseMenu.Separator
      ref={ref}
      className={cn('my-1 h-px bg-[var(--border-subtle)]', className)}
      {...props}
    />
  ),
);
MenuSeparator.displayName = 'MenuSeparator';

export function MenuContent({
  className,
  sideOffset = 6,
  side = 'bottom',
  align = 'end',
  children,
}: {
  className?: string;
  sideOffset?: number;
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
  children: React.ReactNode;
}) {
  return (
    <BaseMenu.Portal>
      <BaseMenu.Positioner sideOffset={sideOffset} side={side} align={align} className="z-50 outline-none">
        <BaseMenu.Popup
          data-slot="menu"
          className={cn(
            'launcher-popover min-w-[180px] p-1 text-[13px] text-[var(--ink-primary)] outline-none',
            className,
          )}
        >
          {children}
        </BaseMenu.Popup>
      </BaseMenu.Positioner>
    </BaseMenu.Portal>
  );
}

export function MenuItem({
  className,
  danger = false,
  ...props
}: React.ComponentPropsWithoutRef<typeof BaseMenu.Item> & { danger?: boolean }) {
  return (
    <BaseMenu.Item
      data-slot="menu-item"
      className={cn(
        'flex w-full cursor-pointer items-center gap-2 rounded-[var(--radius-control)] px-2.5 py-1.5 text-left text-[12px] leading-4 select-none outline-none',
        'transition-colors duration-[120ms] ease-[var(--ease-standard)]',
        danger
          ? 'text-[var(--danger-text)] data-[highlighted]:bg-[var(--bg-hover-danger)]'
          : 'text-[var(--ink-primary)] data-[highlighted]:bg-[var(--bg-hover)]',
        'data-[disabled]:opacity-45 data-[disabled]:pointer-events-none',
        className,
      )}
      {...props}
    />
  );
}

export function MenuLabel({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn('px-2.5 py-1 text-[11px] font-medium text-[var(--ink-tertiary)]', className)}
      {...props}
    />
  );
}
