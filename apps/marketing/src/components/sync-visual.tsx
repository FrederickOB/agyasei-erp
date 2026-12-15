import { Building2, Clock3, CloudOff, Store } from 'lucide-react';

/**
 * The hero's picture of the product's one big idea: a counter keeps selling
 * with the network down, and its sales reach head office when it returns.
 * CSS motion only (no script timers); it stops for prefers-reduced-motion.
 */
export function SyncVisual() {
  const rows = [
    { item: 'Rice 25 kg × 10', when: '09:12' },
    { item: 'Cooking oil 5 L × 24', when: '09:31' },
    { item: 'Cement 50 kg × 40', when: '10:05' },
  ];
  return (
    <figure aria-label="A sale made offline reaches head office once the network returns" className="relative mx-auto w-full max-w-md">
      <div className="surface rounded-2xl p-5">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-medium">
            <Store className="size-4 text-muted-foreground" aria-hidden="true" /> Counter tablet
          </div>
          <span className="inline-flex items-center gap-1 rounded-md bg-amber-50 px-2 py-1 text-xs font-medium text-amber-800">
            <CloudOff className="size-3.5" aria-hidden="true" /> No network
          </span>
        </div>
        <ul className="mt-4 space-y-2">
          {rows.map((r) => (
            <li
              key={r.item}
              className="flex items-center justify-between rounded-lg bg-amber-50/70 px-3 py-2.5 text-sm"
            >
              <span className="font-medium">{r.item}</span>
              <span className="flex items-center gap-2 text-muted-foreground">
                <span className="tabular-nums">{r.when}</span> <Clock3 className="size-4 text-amber" aria-label="Kept on the tablet" />
              </span>
            </li>
          ))}
        </ul>
        <div className="my-5 flex items-center gap-3" aria-hidden="true">
          <span className="h-px flex-1 bg-border" />
          <span className="text-xs text-muted-foreground">sent once, when the network returns</span>
          <span className="h-px flex-1 bg-border" />
        </div>
        <div className="flex items-center justify-between rounded-xl bg-muted px-4 py-3">
          <div className="flex items-center gap-2 text-sm font-medium">
            <Building2 className="size-4 text-muted-foreground" aria-hidden="true" /> Head office
          </div>
          <span className="text-sm text-muted-foreground">every outlet, one view</span>
        </div>
      </div>
    </figure>
  );
}
