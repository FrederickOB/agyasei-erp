import { Check, CloudOff, Store, Building2 } from 'lucide-react';

/**
 * The hero's picture of the product's one big idea: a counter keeps selling
 * with the network down, and its sales reach head office when it returns.
 * CSS motion only (no script timers); it stops for prefers-reduced-motion.
 */
export function SyncVisual() {
  const rows = [
    { item: 'Rice 25 kg × 10', when: '09:12', delay: '' },
    { item: 'Cooking oil 5 L × 24', when: '09:31', delay: '[animation-delay:0.5s]' },
    { item: 'Cement 50 kg × 40', when: '10:05', delay: '[animation-delay:1s]' },
  ];
  return (
    <figure aria-label="A sale made offline reaches head office once the network returns" className="relative mx-auto w-full max-w-md">
      <div className="absolute -inset-6 -z-10 rounded-[2rem] bg-gradient-to-br from-indigo-100 via-white to-emerald-50 blur-2xl" aria-hidden="true" />
      <div className="rounded-2xl border bg-card p-5 shadow-xl shadow-indigo-900/5">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <Store className="size-4 text-primary" aria-hidden="true" /> Counter tablet
          </div>
          <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2.5 py-1 text-xs font-semibold text-amber-800">
            <CloudOff className="size-3.5" aria-hidden="true" /> No network
          </span>
        </div>
        <ul className="mt-4 space-y-2">
          {rows.map((r) => (
            <li
              key={r.item}
              // Classes, not a style attribute: the page's CSP has no 'unsafe-inline'.
              className={`flex items-center justify-between rounded-lg bg-secondary px-3 py-2.5 text-sm motion-safe:animate-queue ${r.delay}`}
            >
              <span className="font-medium">{r.item}</span>
              <span className="flex items-center gap-2 text-muted-foreground">
                {r.when} <Check className="size-4 text-emerald-600" aria-hidden="true" />
              </span>
            </li>
          ))}
        </ul>
        <div className="my-5 flex items-center gap-3" aria-hidden="true">
          <span className="h-1 flex-1 rounded-full wire-dash motion-safe:animate-wire" />
          <span className="text-xs font-semibold text-muted-foreground">syncs when back online</span>
          <span className="h-1 flex-1 rounded-full wire-dash motion-safe:animate-wire" />
        </div>
        <div className="flex items-center justify-between rounded-xl bg-muted px-4 py-3">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <Building2 className="size-4 text-primary" aria-hidden="true" /> Head office
          </div>
          <span className="text-sm text-muted-foreground">every outlet, one view</span>
        </div>
      </div>
    </figure>
  );
}
