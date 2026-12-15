import { Check, Clock3, Lock, Printer, ShieldCheck, Store } from 'lucide-react';
import type { CSSProperties, ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** The feature grid: one card per thing the product does, each with a small picture of it. */
export function FeatureBento() {
  return (
    <ul className="grid gap-4 md:grid-cols-6">
      <Tile d={0} className="md:col-span-4" title="Sells with the network down" body="Every outlet keeps trading for hours or days without a connection. Each sale, stock move and credit payment is kept on the tablet and sent the moment the network returns, never lost and never counted twice.">
        <OfflineTimeline />
      </Tile>
      <Tile d={1} className="md:col-span-2" title="A counter built for speed" body="Retail and wholesale prices, cash and credit sales, printed receipts, on a low-cost Android tablet.">
        <Receipt />
      </Tile>
      <Tile d={0} className="md:col-span-2" title="Stock you can trust" body="By outlet and product, with transfers, adjustments with a reason, and a warning before you run out. Goods sold by weight or length are counted exactly.">
        <StockBars />
      </Tile>
      <Tile d={1} className="md:col-span-2" title="Customer credit, under control" body="Limits, payment terms and ageing for every customer, across every outlet.">
        <CreditGauge />
      </Tile>
      <Tile d={2} className="md:col-span-2" title="A person settles every conflict" body="Two outlets change the same credit limit offline? Nothing is silently overwritten. It waits for someone to decide.">
        <Conflict />
      </Tile>
      <Tile d={0} className="md:col-span-3" title="Books that balance" body="Double-entry accounts kept as you trade, profit and loss by outlet and for the whole business, and bank and mobile-money reconciliation.">
        <Ledger />
      </Tile>
      <Tile d={1} className="md:col-span-3" title="The right access for each person" body="Roles you define, scoped to the outlets each person works in. Staff sell, managers adjust, head office sees everything. Your data is yours alone: no other business can see it.">
        <Roles />
      </Tile>
    </ul>
  );
}

function Tile({ title, body, children, className, d }: { title: string; body: string; children: ReactNode; className?: string; d: number }) {
  return (
    <li data-reveal style={{ '--d': d } as CSSProperties} className={cn('surface flex flex-col overflow-hidden rounded-2xl', className)}>
      <div aria-hidden="true" className="relative h-44 overflow-hidden border-b bg-background/60">
        {children}
      </div>
      <div className="p-6">
        <h3 className="text-lg font-medium leading-snug">{title}</h3>
        <p className="mt-2 text-[15px] leading-relaxed text-muted-foreground">{body}</p>
      </div>
    </li>
  );
}

/* --- the little pictures --------------------------------------------------- */

/** A trading day: sales before and after the outage are sent; the ones during it are kept. */
function OfflineTimeline() {
  const sales = [6, 14, 22, 39, 46.5, 54, 61.5, 69, 82, 92];
  return (
    <div className="absolute inset-0 flex flex-col justify-center px-8 text-[11px]">
      <div className="mb-3 flex justify-between tabular-nums text-muted-foreground">
        <span>08:00</span>
        <span className="flex items-center gap-1 text-amber-800">
          <Clock3 className="size-3.5" /> No network · 3 h 12 min
        </span>
        <span>18:00</span>
      </div>
      <div className="relative h-1.5 rounded-full bg-foreground/10">
        <span className="absolute inset-y-0 left-[34%] right-[28%] bg-[repeating-linear-gradient(90deg,var(--amber)_0_6px,transparent_6px_11px)]" />
      </div>
      <div className="relative mt-4 h-6">
        {sales.map((x) => {
          const kept = x > 34 && x < 72;
          return (
            <span
              key={x}
              style={{ left: `${x}%` }}
              className={cn(
                'absolute top-0 grid size-6 -translate-x-1/2 place-items-center rounded-md border bg-card',
                kept ? 'border-amber/40 text-amber' : 'text-mint',
              )}
            >
              {kept ? <Clock3 className="size-3.5" /> : <Check className="size-3.5" />}
            </span>
          );
        })}
      </div>
      <p className="mt-4 text-center text-muted-foreground">
        <span className="text-amber-800">5 sales kept on the tablet</span>, <span className="text-emerald-800">sent once when it reconnects</span>
      </p>
    </div>
  );
}

function Receipt() {
  return (
    <div className="absolute inset-0 flex justify-center pt-5">
      <div className="relative w-44">
        <div className="relative z-10 flex h-9 items-center justify-between rounded-lg bg-foreground px-3 text-white">
          <Printer className="size-4" strokeWidth={1.75} />
          <span className="size-1.5 rounded-full bg-mint" />
        </div>
        <div className="mx-3 -mt-1 overflow-hidden">
          <div className="receipt-print rounded-b-md border border-t-0 bg-card px-3 pb-3 pt-3 text-[10px] tabular-nums">
            <p className="text-center font-medium">Receipt</p>
            <div className="mt-2 space-y-1 text-muted-foreground">
              <p className="flex justify-between">
                <span>Cement × 10</span>
                <span>965.00</span>
              </p>
              <p className="flex justify-between">
                <span>Paint × 2</span>
                <span>288.00</span>
              </p>
            </div>
            <p className="mt-2 flex justify-between border-t border-dashed pt-1.5 font-medium">
              <span>Total</span>
              <span>GH₵ 1,253.00</span>
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

function StockBars() {
  const rows = [
    { n: 'Cement', v: 82 },
    { n: 'Roofing', v: 64 },
    { n: 'Paint', v: 14, low: true },
    { n: 'Rice', v: 71 },
  ];
  return (
    <div className="absolute inset-0 flex flex-col justify-center gap-3 px-6 text-[11px]">
      {rows.map((r) => (
        <div key={r.n} className="flex items-center gap-3">
          <span className="w-14 text-muted-foreground">{r.n}</span>
          <span className="relative h-1.5 flex-1 overflow-hidden rounded-full bg-foreground/10">
            <span style={{ width: `${r.v}%` }} className={cn('absolute inset-y-0 left-0 rounded-full', r.low ? 'bg-amber' : 'bg-foreground/35')} />
          </span>
          <span className={cn('w-8 text-right', r.low ? 'text-amber-800' : 'text-transparent')}>Low</span>
        </div>
      ))}
    </div>
  );
}

function CreditGauge() {
  const used = 72;
  const r = 34;
  const c = 2 * Math.PI * r;
  return (
    <div className="absolute inset-0 flex items-center justify-center gap-6 px-5">
      <svg viewBox="0 0 84 84" className="size-24 -rotate-90">
        <circle cx="42" cy="42" r={r} fill="none" stroke="currentColor" strokeWidth="8" className="text-foreground/10" />
        <circle cx="42" cy="42" r={r} fill="none" stroke="currentColor" strokeWidth="8" strokeLinecap="round" strokeDasharray={`${(c * used) / 100} ${c}`} className="text-violet" />
      </svg>
      <div className="text-[11px]">
        <p className="font-display text-[28px] font-medium leading-none tabular-nums">{used}%</p>
        <p className="mt-1 text-muted-foreground">of limit used</p>
        <div className="mt-3 flex h-1.5 w-28 gap-px overflow-hidden rounded-full">
          <span className="w-[55%] bg-foreground/35" />
          <span className="w-[25%] bg-foreground/20" />
          <span className="w-[13%] bg-amber" />
          <span className="w-[7%] bg-destructive" />
        </div>
        <p className="mt-1.5 text-[10px] text-muted-foreground">Current · 30 · 60 · 90+ days</p>
      </div>
    </div>
  );
}

function Conflict() {
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-5 text-[11px]">
      <div className="flex w-full gap-2">
        {[
          ['Outlet A set', 'GH₵ 5,000.00'],
          ['Outlet B set', 'GH₵ 8,000.00'],
        ].map(([who, limit]) => (
          <span key={who} className="flex-1 rounded-lg border bg-card px-3 py-2">
            <span className="block text-muted-foreground">{who}</span>
            <span className="font-medium tabular-nums">Limit {limit}</span>
          </span>
        ))}
      </div>
      <span className="flex items-center gap-1.5 rounded-lg bg-amber-50 px-3 py-1.5 text-amber-800">
        <Clock3 className="size-3.5" /> Waiting for a manager to decide
      </span>
    </div>
  );
}

function Ledger() {
  const sides = [
    { title: 'Debits', rows: [['Cash', '1,253.00'], ['Receivables', '4,100.00']] },
    { title: 'Credits', rows: [['Sales', '4,890.00'], ['Tax payable', '463.00']] },
  ];
  return (
    <div className="absolute inset-0 flex flex-col justify-center gap-3 px-5 text-[11px]">
      <div className="grid grid-cols-2 gap-3">
        {sides.map((s) => (
          <div key={s.title} className="rounded-lg border bg-card p-3 tabular-nums">
            <p className="text-muted-foreground">{s.title}</p>
            {s.rows.map(([k, v]) => (
              <p key={k} className="mt-1 flex justify-between">
                <span>{k}</span>
                <span>{v}</span>
              </p>
            ))}
            <p className="mt-1.5 flex justify-between border-t pt-1 font-medium">
              <span>Total</span>
              <span>5,353.00</span>
            </p>
          </div>
        ))}
      </div>
      <span className="flex items-center justify-center gap-1 text-emerald-800">
        <Check className="size-3.5" /> Balanced
      </span>
    </div>
  );
}

function Roles() {
  const roles = [
    { r: 'Outlet staff', s: 'Sell · look up stock', icon: Store },
    { r: 'Outlet manager', s: '+ adjust stock · credit sales', icon: ShieldCheck },
    { r: 'Head office', s: 'Every outlet', icon: Lock },
  ];
  return (
    <div className="absolute inset-0 flex flex-col justify-center gap-2 px-6 text-[11px]">
      {roles.map((x, i) => (
        <div
          key={x.r}
          style={{ marginLeft: `${i * 20}px` }}
          className={cn('flex items-center gap-2 rounded-lg border bg-card px-3 py-2', i === 2 && 'border-violet/30 bg-secondary text-secondary-foreground')}
        >
          <x.icon className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} />
          <span className="font-medium">{x.r}</span>
          <span className="ml-auto text-muted-foreground">{x.s}</span>
        </div>
      ))}
    </div>
  );
}
