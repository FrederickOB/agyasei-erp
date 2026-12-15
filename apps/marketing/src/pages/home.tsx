import { ArrowRight, BookOpenCheck, Boxes, Check, Clock3, CloudOff, CreditCard, Printer, RefreshCw, Truck, UserRound } from 'lucide-react';
import type { CSSProperties } from 'react';
import { DemoLink } from '@/components/demo-link';
import { FeatureBento } from '@/components/feature-bento';
import { HeroScene } from '@/components/hero-scene';
import { OfflineDemo } from '@/components/offline-demo';
import { Button } from '@/components/ui/button';
import { useRevealAll } from '@/lib/motion';
import { PRODUCT_NAME } from '@/lib/site';
import { useTitle } from '@/lib/use-title';

/** What happens at a counter in a day, in the order a day runs. */
const DAY = [
  { icon: Check, text: 'Cash sale recorded' },
  { icon: CreditCard, text: 'Credit payment taken' },
  { icon: Truck, text: 'Stock transfer received' },
  { icon: Printer, text: 'Receipt printed' },
  { icon: CloudOff, text: 'Kept on the tablet' },
  { icon: RefreshCw, text: 'Synced to head office' },
  { icon: Boxes, text: 'Low-stock warning' },
  { icon: BookOpenCheck, text: 'Books balanced' },
] as const;

const PROOF = [
  { big: 'Days', small: 'an outlet can keep trading with no network at all' },
  { big: 'Once', small: 'every sale is counted, never lost and never twice' },
  { big: 'Zero', small: 'silent overwrites: a person settles every conflict' },
  { big: 'One', small: 'view of stock and sales across every outlet' },
] as const;

const STEPS = [
  { n: '1', title: 'Tell us about your business', body: 'How many outlets, what you sell, and how you sell on credit. It takes two minutes.' },
  { n: '2', title: 'See it with your own catalogue', body: 'We walk you through a demo set up like your business, on a tablet, with the network switched off.' },
  { n: '3', title: 'Start at one outlet', body: 'Your first outlet goes live with a set-up link. Add the rest when you are ready.' },
] as const;

/** The sync states, as the CTA tells the story: kept, sent, held for a person. */
const STATES = [
  { icon: Clock3, tone: 'text-amber', title: 'No network', sub: '3 sales kept on the tablet' },
  { icon: Check, tone: 'text-mint', title: 'Back online', sub: 'Every sale sent, once' },
  { icon: UserRound, tone: 'text-amber', title: 'Credit limit held', sub: 'Waiting for a manager' },
] as const;

const d = (n: number) => ({ '--d': n }) as CSSProperties;

export function HomePage() {
  useTitle();
  const page = useRevealAll<HTMLDivElement>();

  return (
    <div ref={page}>
      {/* ------------------------------------------------------------- hero */}
      <section className="relative -mt-[68px] overflow-hidden pt-[68px]">
        <div className="mx-auto grid max-w-7xl items-center gap-8 px-4 pb-12 pt-12 sm:px-6 lg:min-h-[calc(100svh-68px)] lg:grid-cols-[1fr_1.15fr] lg:gap-0 lg:py-12">
          <div className="relative z-10 max-w-xl">
            <h1 style={d(0)} className="rise text-[2.5rem] font-semibold leading-[1.04] tracking-[-0.03em] text-balance sm:text-6xl lg:text-[4.25rem]">
              Run every outlet as one business, <span className="text-muted-foreground">even when the network is down</span>
            </h1>

            <p style={d(1)} className="rise mt-6 max-w-[36rem] text-lg leading-relaxed text-muted-foreground text-pretty sm:text-xl sm:leading-[1.5]">
              {PRODUCT_NAME} is point of sale, stock, customer credit and accounts for distributors with many outlets. It runs on low-cost Android
              tablets, in places where the connection comes and goes.
            </p>

            <div style={d(2)} className="rise mt-8 flex flex-col gap-3 sm:flex-row">
              <Button asChild size="lg">
                <DemoLink>
                  Ask for a demo <ArrowRight />
                </DemoLink>
              </Button>
              <Button asChild size="lg" variant="outline">
                <a href="#try-it">
                  <CloudOff className="text-amber" /> Try it with the network off
                </a>
              </Button>
            </div>
          </div>

          <div className="relative -mx-4 h-[22rem] sm:mx-0 sm:h-[30rem] lg:-mr-24 lg:h-[40rem]">
            <HeroScene />
          </div>
        </div>
      </section>

      {/* ---------------------------------------------------- a counter's day */}
      <section aria-label="Things that happen at the counter" className="border-y bg-card">
        <ul className="mx-auto grid max-w-6xl grid-cols-2 gap-x-6 gap-y-3 px-4 py-6 text-sm text-muted-foreground sm:px-6 md:grid-cols-4">
          {DAY.map(({ icon: Icon, text }) => (
            <li key={text} className="flex items-center gap-2">
              <Icon className="size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" /> {text}
            </li>
          ))}
        </ul>
      </section>

      {/* ---------------------------------------------------------- try it */}
      <section id="try-it" className="scroll-mt-24 py-24 sm:py-32">
        <div className="mx-auto max-w-7xl px-4 sm:px-6">
          <div data-reveal className="mx-auto max-w-2xl text-center">
            <p className="text-sm font-medium text-violet-ink">Try it</p>
            <h2 className="mt-3 text-4xl font-semibold tracking-[-0.025em] text-balance sm:text-5xl">Switch the network off and keep selling</h2>
            <p className="mt-4 text-lg text-muted-foreground text-pretty">
              Tap a product to make a sale. Then turn the network back on, and watch head office catch up: every sale, once.
            </p>
          </div>
          <div data-reveal style={d(2)} className="mt-12">
            <OfflineDemo />
          </div>
        </div>
      </section>

      {/* -------------------------------------------------------- features */}
      <section id="features" className="scroll-mt-24 pb-24 sm:pb-32">
        <div className="mx-auto max-w-6xl px-4 sm:px-6">
          <div data-reveal className="max-w-2xl">
            <p className="text-sm font-medium text-violet-ink">What it does</p>
            <h2 className="mt-3 text-4xl font-semibold tracking-[-0.025em] text-balance sm:text-5xl">Everything a distributor runs on, in one place</h2>
            <p className="mt-4 text-lg text-muted-foreground">From the counter to the books, every outlet works from the same records.</p>
          </div>
          <div className="mt-12">
            <FeatureBento />
          </div>
        </div>
      </section>

      {/* ----------------------------------------------------------- proof */}
      <section className="border-y bg-card py-16 sm:py-20">
        <ul className="mx-auto grid max-w-6xl grid-cols-2 gap-x-6 gap-y-10 px-4 sm:px-6 lg:grid-cols-4">
          {PROOF.map((p, i) => (
            <li key={p.big} data-reveal style={d(i)} className="border-l pl-5">
              <p className="font-display text-4xl font-semibold tracking-[-0.025em] sm:text-5xl">{p.big}</p>
              <p className="mt-3 text-[15px] leading-relaxed text-muted-foreground">{p.small}</p>
            </li>
          ))}
        </ul>
      </section>

      {/* ------------------------------------------------------------ steps */}
      <section id="start" className="scroll-mt-24 py-24 sm:py-32">
        <div className="mx-auto max-w-6xl px-4 sm:px-6">
          <div data-reveal className="max-w-2xl">
            <p className="text-sm font-medium text-violet-ink">How it starts</p>
            <h2 className="mt-3 text-4xl font-semibold tracking-[-0.025em] text-balance sm:text-5xl">Live at one outlet first, without a big-bang switchover</h2>
          </div>
          <div className="relative mt-12">
            <div aria-hidden="true" className="absolute left-0 right-0 top-5 hidden h-px bg-border md:block">
              <div className="draw-on-scroll h-full w-full bg-violet" />
            </div>
            <ol className="relative grid gap-10 md:grid-cols-3 md:gap-8">
              {STEPS.map((s, i) => (
                <li key={s.n} data-reveal style={d(i)}>
                  <span className="grid size-10 place-items-center rounded-[10px] border bg-card font-display text-base font-semibold tabular-nums text-violet-ink ring-8 ring-background">
                    {s.n}
                  </span>
                  <h3 className="mt-6 text-xl font-medium">{s.title}</h3>
                  <p className="mt-2 leading-relaxed text-muted-foreground">{s.body}</p>
                </li>
              ))}
            </ol>
          </div>
        </div>
      </section>

      {/* -------------------------------------------------------------- CTA */}
      <section className="px-4 pb-24 sm:px-6">
        <div data-reveal className="mx-auto max-w-6xl rounded-[20px] bg-foreground px-6 py-14 text-white sm:px-14 sm:py-16">
          <div className="grid items-center gap-10 lg:grid-cols-[1.3fr_1fr]">
            <div>
              <h2 className="text-4xl font-semibold leading-[1.08] tracking-[-0.025em] text-balance sm:text-5xl">See it working with the network off</h2>
              <p className="mt-5 max-w-lg text-lg text-white/70">We will show you a sale, a credit payment and a stock transfer, then switch the network back on.</p>
              <Button asChild size="lg" className="mt-8 bg-white text-foreground hover:bg-white/90">
                <DemoLink>
                  Ask for a demo <ArrowRight />
                </DemoLink>
              </Button>
            </div>

            <ul aria-label="What you will see" className="grid gap-2">
              {STATES.map(({ icon: Icon, tone, title, sub }) => (
                <li key={title} className="flex items-center gap-3 rounded-xl border border-white/10 bg-white/[0.04] px-4 py-3">
                  <Icon className={`size-[18px] shrink-0 ${tone}`} aria-hidden="true" />
                  <span className="text-sm font-medium">{title}</span>
                  <span className="ml-auto text-right text-sm text-white/60">{sub}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </section>
    </div>
  );
}
