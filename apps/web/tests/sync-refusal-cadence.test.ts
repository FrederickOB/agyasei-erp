/**
 * CLAUDE.md §2.7 category 2 (sync logic): a refusal must not re-send itself.
 *
 * Seen live on 7 December 2026: the server refused a credit sale with a
 * retryable reason, the drain wrote that reason onto the outbox row, the
 * write rang the change bus, and the change bus woke the drain again. One
 * upload every ~0.6 s, for as long as the app stayed open, instead of one
 * every 30 s. What must hold:
 *
 *  - a change-bus wake sends new work only, never an op the server refused;
 *  - the refused op is still pending, still counted, and still re-sent — by
 *    the retry timer, a reconnect or a start;
 *  - new work queued behind a refused op is not held up by it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalDb } from '../src/data/db';
import { SyncRuntime, type DrainPass } from '../src/data/sync/runtime';
import {
  drainOutbox,
  readPendingOps,
  type DrainReport,
  type PendingOp,
  type UploadResult,
  type UploadTransport,
} from '../src/data/sync/upload';
import { mayCarryUploadWork } from '../src/data/sync/upload-work';
import { fixedHlc } from './helpers/fixtures';
import { openTestDb } from './helpers/node-db';
import { uuidv7 } from '../src/lib/uuidv7';

const hlc = fixedHlc();
const REASON = 'PRECONDITION_FAILED: customer has no credit account';

async function enqueue(db: LocalDb, createdAt: string): Promise<string> {
  const key = uuidv7();
  await db.execute(
    `INSERT INTO outbox
       (id, idempotency_key, claimed_hlc, kind, payload, total_minor,
        created_at, server_ack_at, rejected_at, reject_reason)
     VALUES (?, ?, ?, 'sale', ?, CAST(? AS INTEGER), ?, NULL, NULL, NULL)`,
    [key, key, hlc.next(), JSON.stringify({ kind: 'sale', sale_id: key, total_minor: '100' }), '100', createdAt],
  );
  return key;
}

/** Refuses every op in `refused` (retryable) and applies the rest. */
class Server implements UploadTransport {
  readonly batches: string[][] = [];
  /**
   * Called once uploads pass RUNAWAY. Without it a re-send loop never yields
   * to the clock, and the test hangs instead of failing.
   */
  onRunaway: (() => void) | null = null;
  constructor(readonly refused: Set<string> = new Set()) {}

  send(ops: readonly PendingOp[]): Promise<UploadResult> {
    this.batches.push(ops.map((o) => o.idempotencyKey));
    if (this.batches.length >= RUNAWAY) this.onRunaway?.();
    return Promise.resolve({
      ok: true,
      status: 200,
      acks: ops.map((o) =>
        this.refused.has(o.idempotencyKey)
          ? { key: o.idempotencyKey, status: 'rejected' as const, reason: REASON }
          : { key: o.idempotencyKey, status: 'applied' as const },
      ),
    });
  }
}

/** More uploads than any test here should ever see. */
const RUNAWAY = 10;

const T1 = '2026-12-07T15:00:00.000Z';
const T2 = '2026-12-07T15:01:00.000Z';

// ---------------------------------------------------------------------------
// the drain: `holdRefused`
// ---------------------------------------------------------------------------

describe('a drain that holds refused ops', () => {
  it('sends the new op and leaves the refused one out, still pending and still counted', async () => {
    const db = openTestDb();
    const old = await enqueue(db, T1);
    const server = new Server(new Set([old]));
    await drainOutbox(db, server); // the first refusal
    const fresh = await enqueue(db, T2);

    const report = await drainOutbox(db, server, { holdRefused: true });

    expect(server.batches.at(-1)).toEqual([fresh]);
    expect(report.completed).toBe(1);
    // Held, not forgotten: counted, so the runtime keeps its retry timer.
    expect(report.deferred).toBe(1);
    expect((await readPendingOps(db)).map((o) => o.id)).toEqual([old]);
  });

  it('with only refused ops pending, transmits nothing and announces nothing', async () => {
    const db = openTestDb();
    const old = await enqueue(db, T1);
    const server = new Server(new Set([old]));
    await drainOutbox(db, server);
    let announced = 0;
    db.changes.subscribe(() => {
      announced += 1;
    });

    const report = await drainOutbox(db, server, { holdRefused: true });

    expect(server.batches).toHaveLength(1); // only the first, refused, pass
    expect(report.batchSize).toBe(0);
    expect(report.deferred).toBe(1);
    expect(report.deferredReasons).toEqual([]);
    expect(announced).toBe(0);
  });

  it('without the hold (the retry timer’s pass), re-sends the refused op', async () => {
    const db = openTestDb();
    const old = await enqueue(db, T1);
    const server = new Server(new Set([old]));
    await drainOutbox(db, server);
    server.refused.clear(); // the office has fixed whatever it was

    const report = await drainOutbox(db, server);

    expect(server.batches.at(-1)).toEqual([old]);
    expect(report.completed).toBe(1);
    expect(await readPendingOps(db)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// the runtime: which passes may re-send
// ---------------------------------------------------------------------------

describe('which passes re-send refused ops', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function harness(reports: DrainReport[]): {
    runtime: SyncRuntime;
    passes: DrainPass[];
    fireChange: () => void;
    duringNextDrain: (fn: () => void) => void;
  } {
    const listeners: (() => void)[] = [];
    const passes: DrainPass[] = [];
    let during: (() => void) | null = null;
    const runtime = new SyncRuntime({
      drain: (onProgress, pass) => {
        passes.push(pass);
        const hook = during;
        during = null;
        hook?.();
        onProgress(null);
        return Promise.resolve(
          reports.shift() ?? { batchSize: 0, completed: 0, rejected: 0, deferred: 0, deferredReasons: [], transportOk: true },
        );
      },
      subscribeChanges: (listener) => {
        listeners.push(listener);
        return () => undefined;
      },
      retryDelayMs: 1_000,
    });
    return {
      runtime,
      passes,
      fireChange: () => {
        for (const l of listeners) l();
      },
      duringNextDrain: (fn) => {
        during = fn;
      },
    };
  }

  const deferredOne: DrainReport = { batchSize: 1, completed: 0, rejected: 0, deferred: 1, deferredReasons: [], transportOk: true };

  it('start, the retry timer, a reconnect and an explicit call re-send; a change does not', async () => {
    const h = harness([deferredOne]);
    h.runtime.start();
    await vi.advanceTimersByTimeAsync(0);
    h.fireChange();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000); // the retry timer
    h.runtime.setConnected(true);
    await vi.advanceTimersByTimeAsync(0);
    await h.runtime.drainNow();

    expect(h.passes.map((p) => p.resendRefused)).toEqual([true, false, true, true, true]);
  });

  it('the re-run queued by the drain’s own change does not re-send', async () => {
    const h = harness([deferredOne]);
    h.duringNextDrain(() => h.fireChange()); // the refusal bookkeeping rings the bus
    h.runtime.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(h.passes.map((p) => p.resendRefused)).toEqual([true, false]);
  });

  it('a re-run asked for by both a change and an explicit call does re-send', async () => {
    const h = harness([deferredOne]);
    h.duringNextDrain(() => {
      h.fireChange();
      void h.runtime.drainNow();
    });
    h.runtime.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(h.passes.map((p) => p.resendRefused)).toEqual([true, true]);
  });
});

// ---------------------------------------------------------------------------
// the loop itself, end to end: real drain, real change bus, wired as on the device
// ---------------------------------------------------------------------------

describe('a refused sale is re-sent on the retry timer, not in a loop', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function device(db: LocalDb, server: Server): SyncRuntime {
    const runtime = new SyncRuntime({
      drain: (onProgress, pass) => drainOutbox(db, server, { onProgress, holdRefused: !pass.resendRefused }),
      subscribeChanges: (listener) =>
        db.changes.subscribe((changed) => {
          if (mayCarryUploadWork(changed)) listener();
        }),
      retryDelayMs: 30_000,
    });
    // Stopping unsubscribes from the change bus, which is what breaks a loop.
    server.onRunaway = () => runtime.stop();
    return runtime;
  }

  it('sends a refused sale once, then once per retry — never on its own refusal', async () => {
    const db = openTestDb();
    const sale = await enqueue(db, T1);
    const server = new Server(new Set([sale]));
    const runtime = device(db, server);

    runtime.start();
    await vi.advanceTimersByTimeAsync(5_000);
    // Before the fix this was one upload per pass for as long as the app ran.
    expect(server.batches).toEqual([[sale]]);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(server.batches).toEqual([[sale], [sale]]);
    runtime.stop();
  });

  it('a sale rung behind a refused one goes at once, on its own', async () => {
    const db = openTestDb();
    const stuck = await enqueue(db, T1);
    const server = new Server(new Set([stuck]));
    const runtime = device(db, server);
    runtime.start();
    await vi.advanceTimersByTimeAsync(1_000);

    const next = await enqueue(db, T2);
    db.changes.notify();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(server.batches).toEqual([[stuck], [next]]);
    expect((await readPendingOps(db)).map((o) => o.id)).toEqual([stuck]);
    runtime.stop();
  });

  it('the refused sale goes through on the retry once the office accepts it', async () => {
    const db = openTestDb();
    const sale = await enqueue(db, T1);
    const server = new Server(new Set([sale]));
    const runtime = device(db, server);
    runtime.start();
    await vi.advanceTimersByTimeAsync(1_000);
    server.refused.clear();

    await vi.advanceTimersByTimeAsync(30_000);

    expect(await readPendingOps(db)).toEqual([]);
    runtime.stop();
  });
});
