import { Building2, Check, Clock3, CloudOff, Wifi } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import Counter from '@/components/bits/counter';
import SquishSwitch from '@/components/bits/squish-switch';
import StatusMark from '@/components/bits/status-mark';
import { formatMinor } from '@/lib/money';
import { useInView, useReducedMotion } from '@/lib/motion';
import { cn } from '@/lib/utils';

/**
 * "Switch the network off and keep selling" — a toy counter a visitor can
 * play with. It runs on its own until touched. Prices are illustrative and,
 * like everything money in this product, held as integer minor units
 * (bigint pesewas), never floats.
 */

interface Product {
  id: string;
  name: string;
  unit: string;
  priceMinor: bigint;
}

const PRODUCTS: readonly Product[] = [
  { id: 'cement', name: 'Cement', unit: '50 kg bag', priceMinor: 9_650n },
  { id: 'rice', name: 'Rice', unit: '25 kg bag', priceMinor: 51_500n },
  { id: 'oil', name: 'Cooking oil', unit: '5 L', priceMinor: 16_200n },
  { id: 'roofing', name: 'Roofing sheet', unit: '3 m', priceMinor: 8_275n },
  { id: 'paint', name: 'Paint', unit: '4 L tin', priceMinor: 14_400n },
  { id: 'sugar', name: 'Sugar', unit: '1 kg', priceMinor: 1_850n },
];

/** Sales the other outlets have already sent today, so head office is never empty. */
const OTHER_OUTLETS_MINOR = 1_842_375n;
const OTHER_OUTLETS_COUNT = 214;

interface Sale {
  id: number;
  product: Product;
  at: string;
  status: 'kept' | 'sending' | 'synced';
  wave: number; // stagger index for the sync animation
}

function clockTime(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function OfflineDemo() {
  const reduced = useReducedMotion();
  const root = useRef<HTMLDivElement>(null);
  const inView = useInView(root, '-15% 0px');

  const [online, setOnline] = useState(false);
  const [sales, setSales] = useState<Sale[]>([]);
  const [hqMinor, setHqMinor] = useState(OTHER_OUTLETS_MINOR);
  const [hqCount, setHqCount] = useState(OTHER_OUTLETS_COUNT);
  const [lastSync, setLastSync] = useState<string | null>(null);
  const [bump, setBump] = useState(0);
  const [touched, setTouched] = useState(false);
  const nextId = useRef(1);
  const timers = useRef<number[]>([]);

  useEffect(() => () => timers.current.forEach((t) => window.clearTimeout(t)), []);
  const later = (fn: () => void, ms: number) => {
    timers.current.push(window.setTimeout(fn, ms));
  };

  const arrive = useCallback((items: Sale[]) => {
    if (items.length === 0) return;
    const sum = items.reduce((s, x) => s + x.product.priceMinor, 0n);
    setHqMinor((m) => m + sum);
    setHqCount((c) => c + items.length);
    setLastSync(clockTime());
    setBump((b) => b + 1);
  }, []);

  const sell = useCallback(
    (product: Product, isOnline: boolean) => {
      const sale: Sale = { id: nextId.current++, product, at: clockTime(), status: isOnline ? 'sending' : 'kept', wave: 0 };
      setSales((s) => [sale, ...s].slice(0, 5));
      if (isOnline) {
        later(() => {
          setSales((s) => s.map((x) => (x.id === sale.id ? { ...x, status: 'synced' } : x)));
          arrive([sale]);
        }, 650);
      }
    },
    [arrive],
  );

  // A mirror of the list for event handlers, so state updaters stay pure.
  const salesRef = useRef<Sale[]>([]);
  useEffect(() => {
    salesRef.current = sales;
  }, [sales]);

  const setNetwork = useCallback(
    (on: boolean) => {
      setOnline(on);
      if (!on) return;
      const kept = salesRef.current.filter((x) => x.status === 'kept');
      if (kept.length === 0) return;
      const ids = new Set(kept.map((k) => k.id));
      setSales((s) => {
        let wave = 0;
        return s.map((x) => (ids.has(x.id) ? { ...x, status: 'sending' as const, wave: wave++ } : x));
      });
      later(() => {
        setSales((cur) => cur.map((x) => (ids.has(x.id) ? { ...x, status: 'synced' as const } : x)));
        arrive(kept);
      }, 700 + kept.length * 120);
    },
    [arrive],
  );

  // Autoplay: sell a few things offline, reconnect, repeat — until a visitor takes over.
  const step = useRef(0);
  useEffect(() => {
    if (touched || reduced || !inView) return;
    const id = window.setInterval(() => {
      const n = step.current++ % 6;
      if (n < 3) sell(PRODUCTS[(step.current * 7) % PRODUCTS.length]!, false);
      else if (n === 3) setNetwork(true);
      else if (n === 5) setOnline(false);
    }, 1500);
    return () => window.clearInterval(id);
  }, [touched, reduced, inView, sell, setNetwork]);

  const kept = sales.filter((s) => s.status === 'kept').length;
  const sending = sales.filter((s) => s.status === 'sending').length;

  return (
    <div ref={root} className="grid items-center gap-8 lg:grid-cols-[1.25fr_auto_1fr] lg:gap-6">
      {/* The tablet */}
      <div className="mx-auto w-full max-w-xl">
        <div className="rounded-[28px] bg-foreground p-3 shadow-[0_24px_48px_-24px_rgb(23_22_43/0.35)] sm:p-4">
          <div className="overflow-hidden rounded-[18px] bg-background">
            {/* status bar */}
            <div className="flex items-center justify-between gap-3 border-b bg-card px-4 py-3">
              <div className="min-w-0">
                <p className="truncate text-sm font-medium">Station Road · Counter 1</p>
                <p className="text-xs text-muted-foreground">Tap a product to sell it</p>
              </div>
              <div className="flex shrink-0 items-center gap-2.5">
                <span
                  aria-hidden="true"
                  className={cn('hidden text-xs font-medium transition-colors duration-150 sm:inline', online ? 'text-emerald-800' : 'text-amber-800')}
                >
                  {online ? 'Online' : 'No network'}
                </span>
                <SquishSwitch
                  checked={online}
                  onChange={(on) => {
                    setTouched(true);
                    setNetwork(on);
                  }}
                  ariaLabel="Network"
                  trackColor="var(--amber)"
                  trackOnColor="var(--mint)"
                  thumbColor="#ffffff"
                  thumbOnColor="#ffffff"
                  width={60}
                  height={34}
                  thumb={
                    online ? (
                      <Wifi className="size-3.5 text-mint" strokeWidth={2.25} aria-hidden="true" />
                    ) : (
                      <CloudOff className="size-3.5 text-amber" strokeWidth={2.25} aria-hidden="true" />
                    )
                  }
                />
              </div>
            </div>

            <div className="grid gap-4 p-4 sm:grid-cols-[1.25fr_1fr]">
              {/* products */}
              <ul className="grid grid-cols-3 gap-2 sm:grid-cols-2">
                {PRODUCTS.map((p) => (
                  <li key={p.id}>
                    <button
                      type="button"
                      onClick={() => {
                        setTouched(true);
                        sell(p, online);
                      }}
                      className="flex h-full w-full flex-col items-start rounded-lg border bg-card p-2.5 text-left transition-[background-color,border-color,transform] duration-150 ease-out-soft hover:border-foreground/20 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/60 sm:p-3"
                    >
                      <span className="text-[13px] font-medium leading-tight">{p.name}</span>
                      <span className="text-[11px] text-muted-foreground">{p.unit}</span>
                      <span className="mt-2 text-xs font-medium tabular-nums">{formatMinor(p.priceMinor)}</span>
                    </button>
                  </li>
                ))}
              </ul>

              {/* recent sales */}
              <div className="flex min-h-56 flex-col rounded-lg border bg-card p-3">
                <p className="flex items-center justify-between text-xs font-medium text-muted-foreground">
                  Sales on this tablet
                  {kept > 0 ? (
                    <span className="rounded-md bg-amber-50 px-1.5 py-0.5 text-[11px] text-amber-800 tabular-nums">{kept} waiting</span>
                  ) : null}
                </p>
                <ul className="mt-2 space-y-1.5" aria-live="polite">
                  {sales.length === 0 ? <li className="py-6 text-center text-xs text-muted-foreground">No sales yet</li> : null}
                  {sales.map((s) => (
                    <li
                      key={s.id}
                      style={{ '--i': s.wave } as CSSProperties}
                      className={cn(
                        'sale-in flex items-center justify-between gap-2 rounded-md px-2.5 py-2 text-xs transition-colors duration-300',
                        s.status === 'kept' && 'bg-amber-50/80',
                        s.status === 'sending' && 'sync-out bg-secondary',
                        s.status === 'synced' && 'bg-emerald-50/70',
                      )}
                    >
                      <span className="min-w-0 truncate font-medium">{s.product.name}</span>
                      <span className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
                        <span className="tabular-nums">{s.at}</span>
                        <StatusMark
                          status={s.status === 'kept' ? 'pending' : s.status === 'sending' ? 'running' : 'done'}
                          spoken={s.status === 'kept' ? 'Kept on the tablet' : s.status === 'sending' ? 'Sending' : 'Synced'}
                          color={s.status === 'kept' ? 'var(--amber)' : 'var(--violet)'}
                          doneColor="var(--mint)"
                          size={16}
                          strokeWidth={2.25}
                          fillOpacity={0.12}
                        />
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* the wire */}
      <div aria-hidden="true" className="flex items-center justify-center lg:flex-col">
        <span
          className={cn(
            'h-1 w-24 rounded-full transition-opacity duration-500 lg:h-24 lg:w-1',
            online ? 'wire-dash motion-safe:animate-wire opacity-100' : 'bg-amber/30 opacity-70',
          )}
        />
        <span
          className={cn(
            'mx-3 grid size-10 place-items-center rounded-full text-white transition-colors duration-300 lg:mx-0 lg:my-3',
            online ? 'bg-mint' : 'bg-amber',
          )}
        >
          {online ? <Wifi className="size-5" /> : <CloudOff className="size-5" />}
        </span>
        <span className={cn('h-1 w-24 rounded-full lg:h-24 lg:w-1', online ? 'wire-dash motion-safe:animate-wire' : 'bg-amber/30')} />
      </div>

      {/* head office */}
      <div className="surface mx-auto w-full max-w-sm rounded-2xl p-5">
        <div className="flex items-center gap-2 text-sm font-medium">
          <Building2 className="size-4 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
          Head office · every outlet
        </div>
        <p className="mt-5 text-xs text-muted-foreground">Sales today</p>
        <p className="mt-1 font-display text-[32px] font-medium leading-tight tabular-nums">
          <Counter minor={hqMinor} prefix="GH₵ " fontSize="inherit" fontWeight="inherit" duration={0.8} bounce={0.15} motionBlur={false} />
        </p>
        <p className="mt-1 text-xs text-muted-foreground">
          <span className="text-foreground tabular-nums">{hqCount}</span> sales across 6 outlets
        </p>

        <div className="mt-5 flex h-20 items-end gap-1.5" aria-hidden="true">
          {[38, 62, 45, 80, 52, 70, 58, 90, 66, 74].map((h, i) => (
            <span
              key={`${i}-${bump > 0 && i === 9 ? bump : 0}`}
              style={{ '--i': i, height: `${i === 9 ? Math.min(100, 74 + bump * 4) : h}%` } as CSSProperties}
              className={cn('bar-grow flex-1 rounded-t-[4px]', i === 9 ? 'bg-violet' : 'bg-foreground/10')}
            />
          ))}
        </div>

        <div className="mt-4 flex items-center justify-between rounded-lg bg-background px-3 py-2.5 text-xs">
          <span className="font-medium">Station Road</span>
          {sending > 0 ? (
            <span className="flex items-center gap-1 text-violet-ink">
              <span className="size-3 rounded-full border-2 border-violet border-t-transparent motion-safe:animate-spin" aria-hidden="true" /> Receiving {sending}
            </span>
          ) : online && kept === 0 ? (
            <span className="flex items-center gap-1 text-emerald-800">
              <Check className="size-3.5" aria-hidden="true" /> Up to date{lastSync ? ` · ${lastSync}` : ''}
            </span>
          ) : (
            <span className="flex items-center gap-1 text-amber-800">
              <Clock3 className="size-3.5" aria-hidden="true" /> {kept > 0 ? `${kept} on the way` : 'Waiting for network'}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
