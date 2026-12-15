import { ArrowRight } from 'lucide-react';
import type { CSSProperties } from 'react';
import { OfflineOutletScene } from '@/components/iso/scenes';

/** What goes wrong today in a business with several outlets, and what changes. */
const PAINS = [
  {
    before: 'You learn what an outlet sold when the manager phones in',
    after: 'Head office sees every outlet’s sales and stock as each one syncs',
  },
  {
    before: 'The data runs out, the till stops, and sales go into a notebook',
    after: 'Sales carry on at the tablet for hours or days, and reach head office once the network returns',
  },
  {
    before: 'A contractor buys on credit at two outlets and goes over the limit',
    after: 'One credit limit across every outlet. Two outlets changing it offline wait for a manager to decide',
  },
  {
    before: 'Stock leaves the warehouse and nobody is sure it arrived',
    after: 'Transfers are recorded when they leave and when they arrive, and every adjustment needs a reason',
  },
  {
    before: 'The books are typed up weeks later from receipts and memory',
    after: 'Sales, payments and stock moves post to double-entry books, by outlet',
  },
] as const;

export function ProblemSection() {
  return (
    <section id="why" aria-labelledby="why-title" className="scroll-mt-24 py-24 sm:py-32">
      <div className="mx-auto grid max-w-6xl gap-12 px-4 sm:px-6 lg:grid-cols-[1fr_1.5fr] lg:gap-16">
        <div data-reveal className="lg:sticky lg:top-28 lg:self-start">
          <p className="text-sm font-medium text-violet-ink">Why it exists</p>
          <h2 id="why-title" className="mt-3 text-4xl font-semibold tracking-[-0.025em] text-balance sm:text-5xl">
            When the network drops, most shops go back to the notebook
          </h2>
          <p className="mt-4 text-lg text-muted-foreground text-pretty">
            Cloud tills are built for steady connections. Outlets in towns where the data comes and goes need a system that never waits for it.
          </p>
          <OfflineOutletScene className="mt-10 w-full max-w-sm" />
        </div>

        <ol className="border-b">
          {PAINS.map((p, i) => (
            <li key={p.before} data-reveal style={{ '--d': i } as CSSProperties} className="grid gap-2 border-t py-6 md:grid-cols-[1fr_auto_1fr] md:items-start md:gap-6">
              <p className="text-[17px] font-medium leading-snug">{p.before}</p>
              <ArrowRight className="then-in hidden size-4 translate-y-1 text-muted-foreground [--t:1] md:block" strokeWidth={1.75} aria-hidden="true" />
              <p className="then-in leading-relaxed text-muted-foreground [--t:2]">{p.after}</p>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
