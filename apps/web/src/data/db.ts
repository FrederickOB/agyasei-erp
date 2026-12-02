/**
 * The thin database seam. All SQL in the app lives under `src/data/` (§8.3) —
 * components never see SQL or raw rows, and there is exactly one place where
 * the CAST-AS-TEXT money discipline can fail and exactly one place to test it.
 *
 * Two implementations:
 * - `src/data/powersync.ts` — the device: PowerSync-managed SQLite (wasm/OPFS),
 * - `tests/helpers/node-db.ts` — real SQLite via node:sqlite for tests,
 * both over the same schema definition in `schema.ts`.
 */
import { tablesWrittenBy } from './sql-tables';

export type SqlValue = string | number | null;

export interface DbRow {
  readonly [column: string]: SqlValue;
}

export interface DbExecutor {
  execute(sql: string, params?: readonly SqlValue[]): Promise<void>;
  getAll(sql: string, params?: readonly SqlValue[]): Promise<DbRow[]>;
}

/** Upload progress snapshot for the status bar's "Sending · x of y" (§8.4). */
export interface UploadProgressSnapshot {
  readonly sentCount: number;
  readonly batchSize: number;
}

/**
 * What the connector runtime exposes to the UI (§8.4): REAL connector
 * connectivity (the PowerSync stream, not `navigator.onLine` guesswork) and
 * upload progress while the outbox drains. Absent in local-only mode and in
 * the node test adapter — consumers must fall back gracefully.
 */
export interface SyncStatusSource {
  readonly connected: boolean;
  /** Fires on connectivity change. Returns unsubscribe. */
  onConnectivity(listener: (online: boolean) => void): () => void;
  /** Fires during outbox drains; `null` marks the end of a pass. Returns unsubscribe. */
  onProgress(listener: (progress: UploadProgressSnapshot | null) => void): () => void;
}

export interface LocalDb extends DbExecutor {
  /**
   * One local ACID transaction. Everything a sale needs commits or rolls back
   * as a unit — checkout writes the outbox row and clears the cart in ONE
   * transaction, which is what makes a crash unable to produce either a
   * phantom sale or a lost one. Nothing inside awaits a socket (§8.2).
   */
  writeTransaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T>;
  /** Change notifications for live-ish reads (see DataBus). */
  readonly changes: DataBus;
  /** Connector status feed — present only when a sync stack is configured. */
  readonly sync?: SyncStatusSource;
}

/**
 * What changed: the local tables touched, or `null` — "cannot tell", which
 * every listener must treat as "everything changed".
 */
export type ChangedTables = ReadonlySet<string> | null;

export type ChangeListener = (changed: ChangedTables) => void;

/**
 * The change bus: mutations notify, `useLiveQuery` re-runs — now only the
 * reads that depend on what changed (§8.2, §8.10 — narrow subscriptions).
 *
 * It used to say only "something changed", so every write re-ran EVERY live
 * read on screen: a tap on a product re-ran the catalogue join, the price-list
 * and currency reconcilers, the credit customers, the till… roughly sixteen
 * reads queued through the one SQLite worker for a one-row write, and a
 * download batch did the same. Now each notification carries the tables:
 *
 *   · A COMMITTED local write records its tables (`recordWrite`, wired by
 *     `trackCommittedWrites` below) and the mutation's `notify()` announces
 *     them. Recorded only once committed, so a rolled-back write is never
 *     announced and a read never re-runs ahead of the data it is waiting for.
 *   · A sync download names its tables explicitly (`notify(tables)`).
 *   · Anything else — a `notify()` with nothing recorded — announces `null`,
 *     and every listener runs, exactly as before. Unknown is never "nothing".
 */
export class DataBus {
  private readonly listeners = new Set<ChangeListener>();
  private unannounced = new Set<string>();

  subscribe(listener: ChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** A write touching these tables has COMMITTED; the next `notify()` says so. */
  recordWrite(tables: Iterable<string>): void {
    for (const table of tables) this.unannounced.add(table);
  }

  /**
   * Tell listeners data changed. Pass `tables` when the caller knows them (a
   * download does); otherwise the writes committed since the last notify are
   * announced, and if none were recorded, everything is.
   */
  notify(tables?: Iterable<string>): void {
    let changed: ChangedTables;
    if (tables !== undefined) {
      const named = new Set(tables);
      changed = named.size > 0 ? named : null;
    } else if (this.unannounced.size > 0) {
      changed = this.unannounced;
      this.unannounced = new Set();
    } else {
      changed = null;
    }
    for (const listener of [...this.listeners]) listener(changed);
  }

  /**
   * Every listener runs, whatever it read: for what no table records — the
   * trading day turning over (day-boundary.ts).
   */
  notifyAll(): void {
    this.unannounced = new Set();
    for (const listener of [...this.listeners]) listener(null);
  }
}

/** True when a change to `changed` could alter a read of `tables` (null = unknown). */
export function touches(changed: ChangedTables, tables: ReadonlySet<string> | null): boolean {
  if (changed === null || tables === null) return true;
  for (const table of changed) if (tables.has(table)) return true;
  return false;
}

type Executors = Pick<LocalDb, 'execute' | 'getAll' | 'writeTransaction'>;

/**
 * Wrap a database's executors so every COMMITTED write records the tables it
 * touched on `changes`. Both adapters use it — the device (powersync.ts) and
 * the node test adapter — so the tests exercise the narrow re-runs the device
 * performs rather than a broadcast the device no longer does.
 *
 *   · a bare `execute` is its own transaction: recorded once it resolves;
 *   · inside `writeTransaction`, writes are collected and recorded only after
 *     the COMMIT resolves — a rollback records nothing.
 */
export function trackCommittedWrites(raw: Executors, changes: DataBus): Executors {
  // A read is handed straight through — the same promise, no extra hop — and
  // a write takes one `.then`. Callers that race two operations against each
  // other (a second tap joining a print in flight) see the same ordering as
  // over the raw database.
  const after = <R>(sql: string, done: Promise<R>, record: (tables: readonly string[]) => void): Promise<R> => {
    const written = tablesWrittenBy(sql);
    if (written.length === 0) return done;
    return done.then((value) => {
      record(written);
      return value;
    });
  };
  const announce = (tables: readonly string[]): void => changes.recordWrite(tables);
  return {
    execute: (sql: string, params?: readonly SqlValue[]): Promise<void> =>
      after(sql, raw.execute(sql, params), announce),
    // A write run through getAll (`… RETURNING`) is still a write.
    getAll: (sql: string, params?: readonly SqlValue[]): Promise<DbRow[]> =>
      after(sql, raw.getAll(sql, params), announce),
    async writeTransaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
      const touched = new Set<string>();
      const collect = (tables: readonly string[]): void => {
        for (const table of tables) touched.add(table);
      };
      const result = await raw.writeTransaction((tx) =>
        fn({
          execute: (sql: string, params?: readonly SqlValue[]): Promise<void> =>
            after(sql, tx.execute(sql, params), collect),
          getAll: (sql: string, params?: readonly SqlValue[]): Promise<DbRow[]> =>
            after(sql, tx.getAll(sql, params), collect),
        }),
      );
      changes.recordWrite(touched);
      return result;
    },
  };
}
