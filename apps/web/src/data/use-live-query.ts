import { useEffect, useState } from 'react';
import { touches, type ChangedTables, type DbExecutor, type LocalDb, type SqlValue } from './db';
import { tablesReadBy } from './sql-tables';
import { replaceEqualDeep } from './structural-share';

/**
 * Declare the rows a component needs; re-runs when local data changes (§8.2).
 * `undefined` means "not loaded yet" — distinct from a query that returned
 * nothing. There is no isLoading and no fetch: reads are local.
 *
 * WHAT IT RE-RUNS FOR, AND HOW OFTEN — every live read on screen used to
 * re-run on every change of any kind, several at once if changes came quickly,
 * and hand React a new object each time even when nothing differed. On a
 * tenant-sized catalogue that queued seconds of SQLite work behind every tap.
 * Now, with the same contract for every caller:
 *
 *   1. ONLY FOR WHAT IT READ. Each run records the local tables its SQL names
 *      (through the `db` it is handed — the only way a read reaches SQLite),
 *      and the read re-runs only when a change touches one of them. A read
 *      whose tables cannot be told (sql-tables.ts) depends on everything, and
 *      so does every read when a change cannot name its tables.
 *   2. ONE RUN AT A TIME. A change that lands mid-run is remembered, and the
 *      read runs once more after — if the change touched what it read. A
 *      burst of changes costs at most one extra run, never one run each.
 *   3. NOTHING NEW WHEN NOTHING CHANGED. The result replaces the previous one
 *      structurally (structural-share.ts): an unchanged result is the SAME
 *      object, so React skips the render; a changed one keeps every unchanged
 *      row's identity, so a memoised row re-renders only when it changed.
 *
 * Tables read are remembered across runs (never forgotten), so a read whose
 * branches touch different tables on different runs keeps hearing about all
 * of them.
 */
export function useLiveQuery<T>(
  db: LocalDb,
  run: (db: LocalDb) => Promise<T>,
  deps: readonly unknown[],
): T | undefined {
  const [value, setValue] = useState<T | undefined>(undefined);

  useEffect(() => {
    let alive = true;
    let running = false;
    /** Tables any run has read; null once a read could not be told. */
    let reads: Set<string> | null = new Set();
    /** Changes heard while a run was in flight; null = something unknown. */
    let missed: Set<string> | null | undefined;

    const note = (sql: string): void => {
      if (reads === null) return;
      const tables = tablesReadBy(sql);
      if (tables === null) reads = null;
      else for (const table of tables) reads.add(table);
    };
    const tracked = trackReads(db, note);

    const execute = async (): Promise<void> => {
      running = true;
      try {
        for (;;) {
          missed = undefined;
          const result = await run(tracked);
          if (!alive) return;
          setValue((prev) => replaceEqualDeep(prev, result));
          // Now that this run's reads are known, did anything it read change
          // while it ran? Only then is its answer stale.
          if (missed === undefined || !touches(missed, reads)) return;
        }
      } finally {
        running = false;
        missed = undefined;
      }
    };

    const onChange = (changed: ChangedTables): void => {
      if (!alive) return;
      if (running) {
        if (changed === null || missed === null) missed = null;
        else {
          missed ??= new Set();
          for (const table of changed) missed.add(table);
        }
        return;
      }
      if (!touches(changed, reads)) return;
      void execute();
    };

    void execute();
    const unsubscribe = db.changes.subscribe(onChange);
    return () => {
      alive = false;
      unsubscribe();
    };
    // eslint-style exhaustive deps intentionally replaced by an explicit key list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [db, ...deps]);

  return value;
}

/**
 * The same database, reporting every statement's SQL to `note` before it
 * runs. Writes made by a read (the reconcilers write when they must) still go
 * through the real executors — and are recorded as committed writes there.
 */
function trackReads(db: LocalDb, note: (sql: string) => void): LocalDb {
  const wrap = (executor: DbExecutor): DbExecutor => ({
    execute(sql: string, params?: readonly SqlValue[]): Promise<void> {
      note(sql);
      return executor.execute(sql, params);
    },
    getAll(sql: string, params?: readonly SqlValue[]) {
      note(sql);
      return executor.getAll(sql, params);
    },
  });
  const plain = wrap(db);
  return {
    execute: plain.execute,
    getAll: plain.getAll,
    writeTransaction: (fn) => db.writeTransaction((tx) => fn(wrap(tx))),
    changes: db.changes,
    ...(db.sync === undefined ? {} : { sync: db.sync }),
  };
}
