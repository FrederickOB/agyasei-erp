/**
 * THE DEVICE AND THE TESTS BUILD THE SAME INDEXES, AND THE HOT READS USE THEM.
 *
 * The indexes used to exist only in the test DDL. The device — PowerSync's
 * JSON-backed tables behind views — had none, so every lookup there was a full
 * scan through `json_extract`: at tenant #1's catalogue size a tap on a
 * product took seconds to reach the cart, while every test here, on indexed
 * tables, ran fast. Both are now built from one declaration (schema.ts,
 * LocalIndexDef). These tests keep it that way: the declaration is sound, the
 * PowerSync schema the device opens carries it, the test DDL carries it, and
 * the counter's catalogue join is answered from it rather than by scanning.
 */
import { describe, expect, it } from 'vitest';
import type { DbExecutor, DbRow, LocalDb, SqlValue } from '../src/data/db';
import { buildPowerSyncSchema } from '../src/data/powersync';
import { loadActiveProducts } from '../src/data/queries/products';
import { LOCAL_TABLES } from '../src/data/schema';
import { openTestDb } from './helpers/node-db';

interface PsIndexJson {
  readonly name: string;
  readonly columns: readonly { readonly name: string; readonly type: string }[];
}
interface PsTableJson {
  readonly name: string;
  readonly indexes: readonly PsIndexJson[];
}

describe('one declaration of every index', () => {
  it('names only columns its table has, and no name twice on a table', () => {
    for (const table of LOCAL_TABLES) {
      const columns = new Set(table.columns.map((c) => c.name));
      const names = new Set<string>();
      for (const index of table.indexes ?? []) {
        expect(names.has(index.name), `${table.name}: index ${index.name} declared twice`).toBe(false);
        names.add(index.name);
        expect(index.columns.length, `${table.name}.${index.name} has no columns`).toBeGreaterThan(0);
        for (const column of index.columns) {
          expect(columns.has(column), `${table.name}.${index.name} names missing column ${column}`).toBe(true);
        }
      }
    }
  });

  it('is what the PowerSync schema the device opens carries, column types included', () => {
    const json = buildPowerSyncSchema().toJSON() as { tables: PsTableJson[] };
    for (const table of LOCAL_TABLES) {
      const built = json.tables.find((t) => t.name === table.name);
      expect(built, `device schema has no table ${table.name}`).toBeDefined();
      const want = (table.indexes ?? []).map((index) => ({
        name: index.name,
        columns: index.columns.map((name) => {
          const def = table.columns.find((c) => c.name === name);
          return { name, type: def?.type === 'integer' ? 'INTEGER' : 'TEXT' };
        }),
      }));
      const got = (built?.indexes ?? []).map((index) => ({
        name: index.name,
        columns: index.columns.map((c) => ({ name: c.name, type: c.type })),
      }));
      expect(got, `device indexes on ${table.name}`).toEqual(want);
    }
  });

  it('is what the test DDL builds, with UNIQUE where declared', async () => {
    const db = openTestDb();
    const rows = await db.getAll(
      "SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL",
    );
    const built = new Map(rows.map((r) => [String(r['name']), String(r['sql'])]));
    for (const table of LOCAL_TABLES) {
      for (const index of table.indexes ?? []) {
        const sql = built.get(`idx_${table.name}_${index.name}`);
        expect(sql, `test DDL lacks idx_${table.name}_${index.name}`).toBeDefined();
        expect(sql?.startsWith(index.unique === true ? 'CREATE UNIQUE INDEX' : 'CREATE INDEX')).toBe(true);
        expect(sql).toContain(`(${index.columns.join(', ')})`);
      }
    }
  });
});

/** The SQL and parameters a read issues, captured on their way to SQLite. */
function capturing(db: LocalDb): { db: LocalDb; statements: { sql: string; params: readonly SqlValue[] }[] } {
  const statements: { sql: string; params: readonly SqlValue[] }[] = [];
  const wrap = (executor: DbExecutor): DbExecutor => ({
    execute: (sql, params) => executor.execute(sql, params),
    getAll: (sql: string, params?: readonly SqlValue[]): Promise<DbRow[]> => {
      statements.push({ sql, params: params ?? [] });
      return executor.getAll(sql, params);
    },
  });
  const plain = wrap(db);
  return {
    statements,
    db: { ...db, execute: plain.execute, getAll: plain.getAll, writeTransaction: (fn) => db.writeTransaction((tx) => fn(wrap(tx))) },
  };
}

describe('the counter catalogue join is answered from indexes', () => {
  it('scans one table once, as the outer loop, and looks up everything inside it by index', async () => {
    const db = openTestDb();
    await db.execute("INSERT INTO local_config (id, key, value) VALUES ('c1', 'price_list_id', 'PL1')");
    const probe = capturing(db);
    await loadActiveProducts(probe.db, '2026-11-25T10:00:00.000Z');
    const catalogue = probe.statements.find((s) => s.sql.includes('FROM product p'));
    expect(catalogue, 'the catalogue statement was issued').toBeDefined();
    const plan = await db.getAll(`EXPLAIN QUERY PLAN ${catalogue!.sql}`, [...catalogue!.params]);
    const steps = plan.map((r) => String(r['detail'])).filter((s) => /^(SCAN|SEARCH) /.test(s));

    // Listing every sellable product means reading one table end to end — once,
    // as the outermost loop. A SCAN anywhere INSIDE that loop is a full pass
    // per product: what made the device's join quadratic.
    expect(steps.length).toBeGreaterThan(1);
    for (const step of steps.slice(1)) {
      expect(step, `inner plan step: ${step}`).toMatch(/^SEARCH \S+ USING (?:COVERING )?(?:INDEX|INTEGER PRIMARY KEY)/);
    }
    // The "which price is in force" subquery — run once per product — is the
    // one the price index exists for.
    expect(steps.some((s) => s.includes('idx_price_list_item_product_list_unit'))).toBe(true);
  });
});
