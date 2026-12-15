import * as RadioGroupPrimitive from '@radix-ui/react-radio-group';
import type * as React from 'react';
import { cn } from '@/lib/utils';

function RadioGroup({ className, ...props }: React.ComponentProps<typeof RadioGroupPrimitive.Root>) {
  return <RadioGroupPrimitive.Root data-slot="radio-group" className={cn('grid gap-3', className)} {...props} />;
}

/** A pill-shaped choice: the whole pill is the radio, its text is the label. */
function RadioPill({ className, children, ...props }: React.ComponentProps<typeof RadioGroupPrimitive.Item>) {
  return (
    <RadioGroupPrimitive.Item
      data-slot="radio-pill"
      className={cn(
        'inline-flex h-11 items-center gap-2 rounded-lg border border-input bg-card px-4 text-sm font-medium tabular-nums shadow-xs transition-[background-color,border-color,color] duration-150 outline-none',
        'hover:border-foreground/20 focus-visible:ring-ring/50 focus-visible:ring-[3px]',
        'data-[state=checked]:border-primary data-[state=checked]:bg-secondary data-[state=checked]:text-secondary-foreground',
        'aria-invalid:border-destructive',
        className,
      )}
      {...props}
    >
      <span className="grid size-4 place-items-center rounded-full border border-current" aria-hidden="true">
        <RadioGroupPrimitive.Indicator className="size-2 rounded-full bg-primary" />
      </span>
      {children}
    </RadioGroupPrimitive.Item>
  );
}

export { RadioGroup, RadioPill };
