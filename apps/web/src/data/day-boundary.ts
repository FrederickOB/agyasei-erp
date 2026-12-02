/**
 * THE TRADING DAY IS AN INPUT NO TABLE RECORDS.
 *
 * Several live reads answer "as of today": the catalogue's prices in force,
 * which price list covers this counter, the tax components on the trading day.
 * "Today" is read from the clock inside the read, not from any row, so no
 * write announces that it changed.
 *
 * When every change re-ran every read, that went unnoticed: the first write of
 * any kind after midnight refreshed them all — and an idle till refreshed
 * nothing until somebody touched it. With reads re-running only for the tables
 * they read (use-live-query.ts), the turn of the day has to be announced
 * itself, and here it is, to every read at once:
 *
 *   · at every quarter hour of UTC — every real timezone's offset is a whole
 *     number of quarter hours, so midnight at ANY location falls on one, and
 *     the reads refresh within a second of it;
 *   · when the app comes back into view, because Android freezes a
 *     backgrounded PWA's timers and the boundary may have passed while it slept.
 *
 * Four times an hour every mounted read runs once; a result that did not
 * change re-renders nothing (structural-share.ts).
 */
import type { DataBus } from './db';

const QUARTER_HOUR_MS = 15 * 60_000;
/** Land just after the boundary, never just before it. */
const AFTER_BOUNDARY_MS = 1_000;

export function msUntilNextQuarterHour(nowMs: number): number {
  const next = Math.floor(nowMs / QUARTER_HOUR_MS) * QUARTER_HOUR_MS + QUARTER_HOUR_MS;
  return next - nowMs + AFTER_BOUNDARY_MS;
}

/** Starts the pulse; returns a stop function. A no-op outside a browser. */
export function pulseAtDayBoundaries(changes: DataBus): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => undefined;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const schedule = (): void => {
    timer = setTimeout(() => {
      changes.notifyAll();
      schedule();
    }, msUntilNextQuarterHour(Date.now()));
  };
  const onVisibility = (): void => {
    if (document.visibilityState === 'visible') changes.notifyAll();
  };
  schedule();
  document.addEventListener('visibilitychange', onVisibility);
  return () => {
    if (timer !== null) clearTimeout(timer);
    document.removeEventListener('visibilitychange', onVisibility);
  };
}
