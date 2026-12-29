import * as React from 'react';
import { Collapsible as BaseCollapsible } from '@base-ui/react/collapsible';
import { cn } from '@/lib/utils';

export const Collapsible = BaseCollapsible.Root;
export const CollapsibleTrigger = BaseCollapsible.Trigger;

export function CollapsiblePanel({
  className,
  children,
  ...props
}: React.ComponentPropsWithoutRef<typeof BaseCollapsible.Panel>) {
  return (
    <BaseCollapsible.Panel
      className={cn('launcher-collapsible-panel', className)}
      {...props}
    >
      {children}
    </BaseCollapsible.Panel>
  );
}
