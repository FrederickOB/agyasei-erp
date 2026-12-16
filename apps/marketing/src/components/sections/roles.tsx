import { Check, Clock3 } from 'lucide-react';
import { lazy, Suspense, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { CardSwapHandle } from '@/components/bits/card-swap';
import { ChunkBoundary } from '@/components/chunk-boundary';
import { formatMinor } from '@/lib/money';
import { setVar, useReducedMotion } from '@/lib/motion';
import { cn } from '@/lib/utils';

/**
 * "What each person gets": one tab per role, each with three outcomes and a
 * small picture of the screen that person works in. Mock figures only, held as
 * integer minor units like every amount in this product.
 */

interface Role {
  key: string;
  tab: string;
  title: string;
  points: readonly string[];
  picture: () => ReactNode;
}

const ROLES: readonly Role[] = [
  {
    key: 'owner',
    tab: 'Owner',
    title: 'Every outlet on one screen, without the phone calls',
    points: [
      'Sales, stock and credit for every outlet, as each one syncs',
      'Profit and loss by outlet and for the whole business',
      'Freight as a share of sales, outlet by outlet',
    ],
    picture: OwnerPicture,
  },
  {
    key: 'manager',
    tab: 'Outlet manager',
    title: 'Run the outlet, not the paperwork',
    points: [
      'A warning before you run out, and transfers from other outlets',
      'Stock adjustments with a reason, so the count can be explained',
      'Credit sales up to the limit head office sets for each customer',
    ],
    picture: ManagerPicture,
  },
  {
    key: 'counter',
    tab: 'Counter staff',
    title: 'Fast at the counter, with or without a network',
    points: [
      'Tap to sell, at retail or wholesale prices, by weight or length too',
      'Cash, mobile money, transfer or credit, or several on one sale',
      'Park a sale to serve the next customer, and print the receipt',
    ],
    picture: CounterPicture,
  },
  {
    key: 'accounts',
    tab: 'Accounts',
    title: 'Books that are already kept when you sit down',
    points: [
      'Double-entry postings from every sale, payment and stock move',
      'Bank and mobile-money statements matched to what was recorded',
      'Customer ageing, and a payroll register for your accountant',
    ],
    picture: AccountsPicture,
  },
];

const RolesDeck = lazy(() => import('@/components/roles-deck'));

/** True while the media query matches; false before the first check and in tests. */
function useMedia(query: string): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const list = window.matchMedia(query);
    const update = () => setOn(list.matches);
    update();
    list.addEventListener?.('change', update);
    return () => list.removeEventListener?.('change', update);
  }, [query]);
  return on;
}

export function RolesSection() {
  const [active, setActive] = useState(0);
  // On wide screens the pictures are a deck that cycles on its own until the
  // visitor picks a role, and the tab follows whichever card is in front.
  const wide = useMedia('(min-width: 1024px)');
  const reduce = useReducedMotion();
  const [touched, setTouched] = useState(false);
  const deck = useRef<CardSwapHandle>(null);
  // While the deck travels to a chosen card it passes the ones between; the
  // tab stays on the choice instead of flickering through them.
  const heading = useRef<number | null>(null);

  const choose = (i: number) => {
    setActive(i);
    setTouched(true);
    if (wide && i !== active) {
      heading.current = i;
      deck.current?.show(i);
    }
  };

  const onDeckChange = (i: number) => {
    if (heading.current !== null) {
      if (i === heading.current) heading.current = null;
      return;
    }
    setActive(i);
  };
  const uid = useId();
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const ink = useRef<HTMLSpanElement>(null);
  const role = ROLES[active]!;

  // Slide the pill under the chosen tab. It is 100px wide in CSS and scaled to
  // the tab, so only transform changes; it starts gliding after its first place.
  useLayoutEffect(() => {
    const place = () => {
      const tab = tabs.current[active];
      const el = ink.current;
      if (!tab || !el) return;
      setVar(el, '--x', `${tab.offsetLeft}px`);
      setVar(el, '--s', tab.offsetWidth / 100);
      if (el.dataset['ready'] === undefined) requestAnimationFrame(() => (el.dataset['ready'] = ''));
    };
    place();
    void document.fonts?.ready.then(place);
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [active]);

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = (active + step + ROLES.length) % ROLES.length;
    choose(next);
    tabs.current[next]?.focus();
  };

  return (
    <section aria-labelledby="roles-title" className="border-y bg-card py-24 sm:py-32">
      <div className="mx-auto max-w-6xl px-4 sm:px-6">
        <div data-reveal className="max-w-2xl">
          <p className="text-sm font-medium text-violet-ink">For each person</p>
          <h2 id="roles-title" className="mt-3 text-4xl font-semibold tracking-[-0.025em] text-balance sm:text-5xl">
            Everyone sees what their job needs, and nothing it does not
          </h2>
          <p className="mt-4 text-lg text-muted-foreground text-pretty">
            Roles are yours to define, scoped to the outlets each person works in. Decide, for example, that counter staff cannot change prices or credit limits.
          </p>
        </div>

        <div data-reveal className="mt-12">
          <div role="tablist" aria-label="Roles" onKeyDown={onKey} className="relative inline-flex max-w-full gap-1 overflow-x-auto rounded-xl bg-muted p-1">
            <span ref={ink} aria-hidden="true" className="tab-ink absolute bottom-1 left-0 top-1 rounded-lg bg-card shadow-[0_1px_2px_rgb(23_22_43/0.08)]" />
            {ROLES.map((r, i) => (
              <button
                key={r.key}
                ref={(el) => {
                  tabs.current[i] = el;
                }}
                type="button"
                role="tab"
                id={`${uid}-tab-${r.key}`}
                aria-selected={i === active}
                aria-controls={`${uid}-panel`}
                tabIndex={i === active ? 0 : -1}
                onClick={() => choose(i)}
                className={cn(
                  'relative h-9 shrink-0 rounded-lg px-4 text-sm font-medium transition-colors duration-150 ease-out-soft focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/60',
                  i === active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {r.tab}
              </button>
            ))}
          </div>

          <div
            id={`${uid}-panel`}
            role="tabpanel"
            aria-labelledby={`${uid}-tab-${role.key}`}
            className="mt-6 grid items-center gap-10 rounded-2xl border bg-background p-6 sm:p-10 lg:grid-cols-[1fr_1.1fr]"
          >
            <div key={role.key} className="rise">
              <h3 className="text-2xl font-medium tracking-[-0.01em] text-balance sm:text-3xl">{role.title}</h3>
              <ul className="mt-6 space-y-3">
                {role.points.map((p) => (
                  <li key={p} className="flex gap-3 leading-relaxed text-muted-foreground">
                    <Check className="mt-1 size-4 shrink-0 text-foreground" strokeWidth={2} aria-hidden="true" />
                    {p}
                  </li>
                ))}
              </ul>
            </div>
            {wide ? (
              <ChunkBoundary resetKey="roles-deck" fallback={<StaticPicture role={role} />}>
                <Suspense fallback={<StaticPicture role={role} />}>
                  <RolesDeck roles={ROLES} autoplay={!touched && !reduce} onChange={onDeckChange} onCardClick={choose} handle={deck} />
                </Suspense>
              </ChunkBoundary>
            ) : (
              <StaticPicture key={`${role.key}-picture`} role={role} />
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

function StaticPicture({ role }: { role: Role }) {
  return (
    <div aria-hidden="true" className="rise">
      <role.picture />
    </div>
  );
}

/* --- the pictures: small, plausible screens ------------------------------- */

function Panel({ title, meta, children }: { title: string; meta?: ReactNode; children: ReactNode }) {
  return (
    <div className="surface rounded-xl p-4 text-[13px]">
      <div className="flex items-center justify-between gap-3">
        <p className="font-medium">{title}</p>
        {meta ? <span className="text-xs text-muted-foreground">{meta}</span> : null}
      </div>
      <div className="mt-3">{children}</div>
    </div>
  );
}

function OwnerPicture() {
  const rows = [
    { outlet: 'Station Road', minor: 1_842_000n, synced: true, note: '2 min ago' },
    { outlet: 'Market Square', minor: 1_230_550n, synced: true, note: '6 min ago' },
    { outlet: 'Lorry Park', minor: 987_050n, synced: false, note: '3 sales on the way' },
  ];
  const total = rows.reduce((s, r) => s + r.minor, 0n);
  return (
    <Panel title="Sales today · every outlet" meta="Tuesday">
      <table className="w-full tabular-nums">
        <tbody>
          {rows.map((r) => (
            <tr key={r.outlet} className="border-t">
              <td className="py-2.5 pr-3">{r.outlet}</td>
              <td className="py-2.5">
                <span className={cn('flex items-center gap-1 text-xs', r.synced ? 'text-emerald-800' : 'text-amber-800')}>
                  {r.synced ? <Check className="size-3.5" /> : <Clock3 className="size-3.5" />}
                  {r.note}
                </span>
              </td>
              <td className="whitespace-nowrap py-2.5 pl-3 text-right">{formatMinor(r.minor)}</td>
            </tr>
          ))}
          <tr className="border-t font-medium">
            <td className="pt-2.5" colSpan={2}>
              Total
            </td>
            <td className="whitespace-nowrap pt-2.5 pl-3 text-right">{formatMinor(total)}</td>
          </tr>
        </tbody>
      </table>
    </Panel>
  );
}

function ManagerPicture() {
  return (
    <div className="grid gap-3">
      <Panel title="Running low · Station Road" meta="2 items">
        {[
          { item: 'Paint 4 L tin', left: '6 left', at: 'reorder at 20' },
          { item: 'Roofing nails 1 kg', left: '4 left', at: 'reorder at 15' },
        ].map((r) => (
          <p key={r.item} className="flex items-center justify-between border-t py-2.5">
            <span>{r.item}</span>
            <span className="tabular-nums text-muted-foreground">
              <span className="text-foreground">{r.left}</span> · {r.at}
            </span>
          </p>
        ))}
      </Panel>
      <Panel title="Transfer in from Market Square" meta="Raised 08:40">
        <p className="flex items-center justify-between border-t py-2.5 tabular-nums">
          <span>Paint 4 L tin × 30</span>
          <span className="text-muted-foreground">On the lorry</span>
        </p>
      </Panel>
    </div>
  );
}

function CounterPicture() {
  const lines = [
    { item: 'Cement 50 kg × 10', minor: 96_500n },
    { item: 'Iron rod 12 mm × 6.5 m', minor: 28_800n },
  ];
  const total = lines.reduce((s, l) => s + l.minor, 0n);
  return (
    <Panel title="Sale · Counter 1" meta="No network">
      {lines.map((l) => (
        <p key={l.item} className="flex justify-between border-t py-2.5 tabular-nums">
          <span>{l.item}</span>
          <span>{formatMinor(l.minor)}</span>
        </p>
      ))}
      <div className="mt-1 rounded-lg bg-background p-3 tabular-nums">
        <p className="flex justify-between font-medium">
          <span>Total</span>
          <span>{formatMinor(total)}</span>
        </p>
        <p className="mt-2 flex justify-between text-muted-foreground">
          <span>Cash</span>
          <span>{formatMinor(50_000n)}</span>
        </p>
        <p className="flex justify-between text-muted-foreground">
          <span>Mobile money · ref 48213</span>
          <span>{formatMinor(total - 50_000n)}</span>
        </p>
      </div>
      <p className="mt-3 flex items-center gap-1 text-xs text-amber-800">
        <Clock3 className="size-3.5" /> Kept on the tablet, sent when the network returns
      </p>
    </Panel>
  );
}

function AccountsPicture() {
  return (
    <div className="grid gap-3">
      <Panel title="Mobile money · November" meta="Statement">
        <div className="flex items-end justify-between border-t pt-3">
          <p className="tabular-nums">
            <span className="font-display text-[28px] font-medium leading-none">412</span>
            <span className="text-muted-foreground"> of 415 matched</span>
          </p>
          <span className="text-xs text-amber-800">3 to review</span>
        </div>
        <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-foreground/10">
          <span className="block h-full w-[99.3%] rounded-full bg-violet" />
        </div>
      </Panel>
      <Panel title="Customer ageing" meta="All outlets">
        <div className="grid grid-cols-2 gap-3 border-t pt-3 tabular-nums sm:grid-cols-4 sm:gap-2">
          {(
            [
              ['Current', 4_120_000n],
              ['30 days', 1_295_000n],
              ['60 days', 430_000n],
              ['90+ days', 118_000n],
            ] as const
          ).map(([k, v]) => (
            <p key={k}>
              <span className="block text-xs text-muted-foreground">{k}</span>
              <span className="text-xs">{formatMinor(v)}</span>
            </p>
          ))}
        </div>
      </Panel>
    </div>
  );
}
