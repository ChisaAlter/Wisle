import * as React from 'react';
import { Tooltip as BaseTooltip } from '@base-ui/react/tooltip';
import { Popover as BasePopover } from '@base-ui/react/popover';
import { Info } from 'kubai-icons-react/line';
import { cn } from '@/lib/utils';

export function TooltipProvider({ children }: { children: React.ReactNode }) {
  return (
    <BaseTooltip.Provider delay={350} closeDelay={0}>
      {children}
    </BaseTooltip.Provider>
  );
}

export function Tooltip({
  content,
  children,
  side = 'top',
}: {
  content: React.ReactNode;
  children: React.ReactElement;
  side?: 'top' | 'bottom' | 'left' | 'right';
}) {
  return (
    <BaseTooltip.Root>
      <BaseTooltip.Trigger render={children} />
      <BaseTooltip.Portal>
        <BaseTooltip.Positioner side={side} sideOffset={6} className="z-50">
          <BaseTooltip.Popup
            data-slot="tooltip"
            className="launcher-popover max-w-[260px] rounded-[var(--radius-control)] px-2.5 py-1.5 text-[12px] leading-4 text-[var(--ink-primary)] whitespace-pre-line"
          >
            {content}
          </BaseTooltip.Popup>
        </BaseTooltip.Positioner>
      </BaseTooltip.Portal>
    </BaseTooltip.Root>
  );
}

export function InfoTip({
  label,
  text,
  className,
}: {
  label: string;
  text: string;
  className?: string;
}) {
  return (
    <BasePopover.Root>
      <BasePopover.Trigger
        aria-label={label}
        data-slot="info-tip"
        data-shape="round"
        className={cn(
          'inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[var(--ink-tertiary)]',
          'transition-colors duration-[120ms] ease-[var(--ease-standard)]',
          'hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]',
          'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent)]',
          className,
        )}
      >
        <Info size={14} strokeWidth={1.75} trigger="auto" aria-hidden="true" />
      </BasePopover.Trigger>
      <BasePopover.Portal>
        <BasePopover.Positioner side="top" sideOffset={8} className="z-50">
          <BasePopover.Popup
            data-slot="popover"
            className="launcher-popover max-w-[300px] p-3 text-[12px] leading-5 text-[var(--ink-secondary)] whitespace-pre-line"
          >
            <BasePopover.Title className="mb-1 text-[12px] font-semibold text-[var(--ink-primary)]">
              {label}
            </BasePopover.Title>
            <BasePopover.Description className="m-0">
              {text}
            </BasePopover.Description>
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  );
}

export const Popover = BasePopover.Root;
export const PopoverTrigger = BasePopover.Trigger;

export function PopoverContent({
  className,
  sideOffset = 6,
  side = 'bottom',
  align = 'start',
  children,
}: {
  className?: string;
  sideOffset?: number;
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
  children: React.ReactNode;
}) {
  return (
    <BasePopover.Portal>
      <BasePopover.Positioner sideOffset={sideOffset} side={side} align={align} className="z-50">
        <BasePopover.Popup
          data-slot="popover"
          className={cn('launcher-popover max-w-[360px] p-3 text-[12px] leading-5 text-[var(--ink-secondary)] outline-none', className)}
        >
          {children}
        </BasePopover.Popup>
      </BasePopover.Positioner>
    </BasePopover.Portal>
  );
}
