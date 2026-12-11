import { ArrowRight, BookOpenCheck, Boxes, CloudOff, CreditCard, ShieldCheck, Smartphone, Store, Users } from 'lucide-react';
import { DemoLink } from '@/components/demo-link';
import { SyncVisual } from '@/components/sync-visual';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardDescription, CardTitle } from '@/components/ui/card';
import { PRODUCT_NAME } from '@/lib/site';
import { useTitle } from '@/lib/use-title';

const FEATURES = [
  {
    icon: CloudOff,
    title: 'Sells with the network down',
    body: 'Every outlet keeps trading for hours or days without a connection. Each sale, stock move and credit payment is kept on the tablet and sent the moment the network returns — never lost, never counted twice.',
  },
  {
    icon: Store,
    title: 'A counter built for speed',
    body: 'Retail and wholesale prices, cash and credit sales, printed receipts. Designed for a low-cost Android tablet, with large targets for a busy counter.',
  },
  {
    icon: Boxes,
    title: 'Stock you can trust',
    body: 'Stock by outlet and product, transfers between outlets, adjustments with a reason, and a warning before you run out. Goods sold by weight or length are counted exactly.',
  },
  {
    icon: CreditCard,
    title: 'Customer credit, under control',
    body: 'Credit limits, payment terms and ageing for every customer, across every outlet. When two outlets change the same limit offline, a person decides — nothing is silently overwritten.',
  },
  {
    icon: BookOpenCheck,
    title: 'Books that balance',
    body: 'Double-entry accounts kept as you trade, profit and loss by outlet and for the whole business, and bank and mobile-money reconciliation.',
  },
  {
    icon: Users,
    title: 'The right access for each person',
    body: 'Roles you define, scoped to the outlets each person works in. Staff sell; managers adjust; head office sees everything.',
  },
] as const;

const STEPS = [
  { n: '1', title: 'Tell us about your business', body: 'How many outlets, what you sell, and how you sell on credit. It takes two minutes.' },
  { n: '2', title: 'See it with your own catalogue', body: 'We walk you through a demo set up like your business, on a tablet, with the network switched off.' },
  { n: '3', title: 'Start at one outlet', body: 'Your first outlet goes live with a set-up link. Add the rest when you are ready.' },
] as const;

export function HomePage() {
  useTitle();
  return (
    <>
      <section className="relative overflow-hidden">
        <div aria-hidden="true" className="absolute inset-x-0 top-0 -z-10 h-[36rem] bg-gradient-to-b from-indigo-50/80 to-transparent" />
        <div className="mx-auto grid max-w-6xl items-center gap-12 px-4 pb-20 pt-14 sm:px-6 md:pt-20 lg:grid-cols-[1.1fr_1fr]">
          <div className="motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-3 motion-safe:duration-700">
            <Badge className="mb-5">
              <CloudOff className="size-3.5" aria-hidden="true" /> Offline-first by design
            </Badge>
            <h1 className="text-4xl font-bold leading-[1.1] tracking-tight text-balance sm:text-5xl">
              Run every outlet as one business — even when the network is down.
            </h1>
            <p className="mt-5 max-w-xl text-lg text-muted-foreground text-pretty">
              {PRODUCT_NAME} is point of sale, stock, customer credit and accounts for distributors with many outlets, built for
              places where the connection comes and goes.
            </p>
            <div className="mt-8 flex flex-col gap-3 sm:flex-row">
              <Button asChild size="lg">
                <DemoLink>
                  Ask for a demo <ArrowRight />
                </DemoLink>
              </Button>
              <Button asChild size="lg" variant="outline">
                <a href="#features">See what it does</a>
              </Button>
            </div>
            <ul className="mt-8 flex flex-wrap gap-x-6 gap-y-2 text-sm text-muted-foreground">
              <li className="flex items-center gap-2">
                <Smartphone className="size-4 text-primary" aria-hidden="true" /> Runs on low-cost Android tablets
              </li>
              <li className="flex items-center gap-2">
                <ShieldCheck className="size-4 text-primary" aria-hidden="true" /> Your data is yours alone
              </li>
            </ul>
          </div>
          <div className="motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-95 motion-safe:duration-700">
            <SyncVisual />
          </div>
        </div>
      </section>

      <section id="features" className="scroll-mt-20 border-t bg-muted/60">
        <div className="mx-auto max-w-6xl px-4 py-20 sm:px-6">
          <div className="max-w-2xl">
            <h2 className="text-3xl font-bold tracking-tight">Everything a distributor runs on, in one place</h2>
            <p className="mt-3 text-lg text-muted-foreground">From the counter to the books, every outlet works from the same records.</p>
          </div>
          <ul className="mt-10 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {FEATURES.map(({ icon: Icon, title, body }) => (
              <li key={title}>
                <Card className="h-full transition-all hover:-translate-y-0.5 hover:shadow-md">
                  <span className="grid size-10 place-items-center rounded-lg bg-secondary text-secondary-foreground">
                    <Icon className="size-5" aria-hidden="true" />
                  </span>
                  <CardTitle>{title}</CardTitle>
                  <CardDescription>{body}</CardDescription>
                </Card>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section className="mx-auto max-w-6xl px-4 py-20 sm:px-6">
        <h2 className="text-3xl font-bold tracking-tight">How it starts</h2>
        <ol className="mt-10 grid gap-8 md:grid-cols-3">
          {STEPS.map((s) => (
            <li key={s.n} className="flex gap-4">
              <span className="grid size-10 shrink-0 place-items-center rounded-full bg-primary font-bold text-primary-foreground">{s.n}</span>
              <div>
                <h3 className="font-semibold">{s.title}</h3>
                <p className="mt-1 text-muted-foreground">{s.body}</p>
              </div>
            </li>
          ))}
        </ol>
      </section>

      <section className="px-4 pb-20 sm:px-6">
        <div className="mx-auto flex max-w-6xl flex-col items-start gap-6 rounded-2xl bg-gradient-to-br from-indigo-600 to-indigo-800 px-8 py-12 text-white shadow-lg md:flex-row md:items-center md:justify-between">
          <div>
            <h2 className="text-2xl font-bold tracking-tight sm:text-3xl">See it working with the network off.</h2>
            <p className="mt-2 text-indigo-100">We will show you a sale, a credit payment and a stock transfer — then switch the network back on.</p>
          </div>
          <Button asChild size="lg" variant="secondary" className="bg-white text-indigo-700 hover:bg-indigo-50">
            <DemoLink>
              Ask for a demo <ArrowRight />
            </DemoLink>
          </Button>
        </div>
      </section>
    </>
  );
}
