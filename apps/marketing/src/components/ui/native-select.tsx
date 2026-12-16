import { ChevronDown } from 'lucide-react';
import type * as React from 'react';
import { cn } from '@/lib/utils';

/**
 * A styled native <select>. The site does not use Radix Select: its scroll
 * lock injects a <style> element, which the page's CSP (style-src 'self')
 * refuses — and on a low-end phone the native picker is the better control.
 */
function NativeSelect({ className, children, ...props }: React.ComponentProps<'select'>) {
  return (
    <div className="relative">
      <select
        data-slot="native-select"
        className={cn(
          'flex h-12 w-full appearance-none rounded-lg border border-input bg-card pl-3 pr-10 text-base shadow-xs transition-[border-color,box-shadow] duration-150 outline-none hover:border-foreground/20',
          'focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px]',
          'aria-invalid:border-destructive aria-invalid:ring-destructive/20',
          className,
        )}
        {...props}
      >
        {children}
      </select>
      <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
    </div>
  );
}

export { NativeSelect };
