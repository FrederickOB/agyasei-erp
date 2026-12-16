import ScrollStack, { ScrollStackItem } from '@/components/bits/scroll-stack';
import { OfflineOutletScene } from '@/components/iso/scenes';
import { useReducedMotion } from '@/lib/motion';
import { PRODUCT_NAME } from '@/lib/site';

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
  const reduce = useReducedMotion();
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

        {/* The pairs stack as you scroll: each answer slides over the last and
            the ones beneath sink back a little. Window scroll only, never the
            wheel: the page scrolls as it always does. */}
        <div role="list" aria-label="What changes" className="min-w-0">
          <ScrollStack
            useWindowScroll
            smoothScroll={false}
            stackPosition={96}
            itemDistance={56}
            itemStackDistance={20}
            itemScale={reduce ? 0 : 0.04}
            baseScale={0.88}
            dimAmount={0.12}
            holdDistance={48}
          >
            {PAINS.map((p, i) => (
              <ScrollStackItem key={p.before} itemClassName="min-h-[260px] p-6 sm:p-8">
                <div role="listitem" className="flex h-full flex-col">
                  <p className="text-xs tabular-nums text-muted-foreground">
                    {i + 1} of {PAINS.length}
                  </p>
                  <p className="mt-5 text-xs font-medium text-muted-foreground">Today</p>
                  <p className="mt-1.5 leading-snug text-muted-foreground">{p.before}</p>
                  <p className="mt-6 border-t pt-5 text-xs font-medium text-violet-ink">With {PRODUCT_NAME}</p>
                  <p className="mt-1.5 text-lg font-medium leading-snug tracking-[-0.01em] text-pretty sm:text-xl">{p.after}</p>
                </div>
              </ScrollStackItem>
            ))}
          </ScrollStack>
        </div>
      </div>
    </section>
  );
}
