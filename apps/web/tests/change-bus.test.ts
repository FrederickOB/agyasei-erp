/**
 * THE CHANGE BUS SAYS WHAT CHANGED — and when it cannot, it says "everything".
 *
 * Narrow re-runs (use-live-query.ts) are only as safe as the tables the bus
 * announces. The rules proved here: a write is announced only once it has
 * COMMITTED, a rolled-back write never is, a download names its tables, and
 * any change that cannot be told is announced as `null` — which every
 * listener treats as touching everything. Missing a table would leave a
 * screen stale; naming an extra one costs a re-run. So the parsers are tested
 * for never missing, and allowed to over-report.
 */
import { describe, expect, it } from 'vitest';
import { DataBus, touches, type ChangedTables } from '../src/data/db';
import { msUntilNextQuarterHour } from '../src/data/day-boundary';
import { normaliseTableName, tablesReadBy, tablesWrittenBy } from '../src/data/sql-tables';
import { mayCarryUploadWork } from '../src/data/sync/upload-work';
import { openTestDb } from './helpers/node-db';

function listen(bus: DataBus): ChangedTables[] {
  const heard: ChangedTables[] = [];
  bus.subscribe((changed) => heard.push(changed === null ? null : new Set(changed)));
  return heard;
}

describe('which tables a statement writes', () => {
  it('finds the target of every write form the app uses', () => {
    expect(tablesWrittenBy('INSERT INTO cart_line (id) VALUES (?)')).toEqual(['cart_line']);
    expect(tablesWrittenBy('INSERT OR IGNORE INTO "ps_data__product" (id, data) VALUES (?, ?)')).toEqual(['product']);
    expect(tablesWrittenBy('insert or replace into local_config (id) values (?)')).toEqual(['local_config']);
    expect(tablesWrittenBy('REPLACE INTO outbox (id) VALUES (?)')).toEqual(['outbox']);
    expect(tablesWrittenBy("UPDATE till_session SET status = 'CLOSED' WHERE id = ?")).toEqual(['till_session']);
    expect(tablesWrittenBy('UPDATE OR IGNORE sequence_block SET exhausted_at = ? WHERE id = ?')).toEqual([
      'sequence_block',
    ]);
    expect(tablesWrittenBy('DELETE FROM ps_data_local__cart WHERE id = ?')).toEqual(['cart']);
    expect(tablesWrittenBy('DELETE FROM cart_line WHERE cart_id = ?; DELETE FROM cart WHERE id = ?')).toEqual([
      'cart_line',
      'cart',
    ]);
  });

  it('finds no write in a read — including one that only mentions a table', () => {
    expect(tablesWrittenBy('SELECT id FROM outbox WHERE kind = ?')).toEqual([]);
    expect(tablesWrittenBy("SELECT 'UPDATE' AS word FROM cart")).toEqual([]);
  });
});

describe('which tables a statement reads', () => {
  it('credits every local table named anywhere in it, joins and subqueries included', () => {
    const sql = `SELECT p.id FROM product p
                   JOIN product_uom pu ON pu.product_id = p.id
                   JOIN price_list_item i ON i.id = (SELECT i2.id FROM price_list_item i2 WHERE i2.product_id = p.id)
                  WHERE EXISTS (SELECT 1 FROM local_config WHERE key = 'x')`;
    expect([...(tablesReadBy(sql) ?? [])].sort()).toEqual(['local_config', 'price_list_item', 'product', 'product_uom']);
  });

  it('does not mistake a column for its table', () => {
    expect([...(tablesReadBy('SELECT location_id, sale_id FROM outbox') ?? [])]).toEqual(['outbox']);
  });

  it('over-reports rather than miss: a literal spelled like a table counts', () => {
    expect([...(tablesReadBy("SELECT id FROM outbox WHERE kind = 'sale'") ?? [])].sort()).toEqual(['outbox', 'sale']);
  });

  it('answers "cannot tell" for a statement that names no local table', () => {
    expect(tablesReadBy('SELECT 1')).toBeNull();
    expect(tablesReadBy('SELECT count(*) AS n FROM ps_crud')).toBeNull();
  });

  it('reads PowerSync backing tables as the views the app queries', () => {
    expect(normaliseTableName('"ps_data__price_list_item"')).toBe('price_list_item');
    expect(normaliseTableName('ps_data_local__outbox')).toBe('outbox');
    expect(normaliseTableName('Cart_Line')).toBe('cart_line');
  });
});

describe('the bus', () => {
  it('announces a committed write by its table, once', async () => {
    const db = openTestDb();
    const heard = listen(db.changes);
    await db.execute("INSERT INTO cart (id, status, created_at) VALUES ('c1', 'open', 'now')");
    db.changes.notify();
    db.changes.notify();
    expect(heard).toEqual([new Set(['cart']), null]);
  });

  it('announces a transaction’s tables only after it commits', async () => {
    const db = openTestDb();
    const heard = listen(db.changes);
    await db.writeTransaction(async (tx) => {
      await tx.execute("INSERT INTO cart (id, status, created_at) VALUES ('c1', 'open', 'now')");
      await tx.execute("INSERT INTO cart_line (id, cart_id, seq) VALUES ('l1', 'c1', 1)");
      // Someone else announces mid-transaction: the uncommitted tables are not in it.
      db.changes.notify();
    });
    db.changes.notify();
    expect(heard).toEqual([null, new Set(['cart', 'cart_line'])]);
  });

  it('never announces a write that rolled back — and says "everything" rather than nothing', async () => {
    const db = openTestDb();
    const heard = listen(db.changes);
    await expect(
      db.writeTransaction(async (tx) => {
        await tx.execute("INSERT INTO outbox (id, idempotency_key) VALUES ('o1', 'k1')");
        throw new Error('fault mid-checkout');
      }),
    ).rejects.toThrow('fault mid-checkout');
    db.changes.notify();
    expect(heard).toEqual([null]);
  });

  it('announces a download by the tables it names, leaving local writes for their own notify', async () => {
    const db = openTestDb();
    const heard = listen(db.changes);
    await db.execute("INSERT INTO cart (id, status, created_at) VALUES ('c1', 'open', 'now')");
    db.changes.notify(['product', 'price_list_item']);
    db.changes.notify();
    expect(heard).toEqual([new Set(['product', 'price_list_item']), new Set(['cart'])]);
  });

  it('treats a download naming nothing as "everything"', () => {
    const bus = new DataBus();
    const heard = listen(bus);
    bus.notify([]);
    expect(heard).toEqual([null]);
  });

  it('notifyAll is "everything", and swallows what was waiting to be announced', async () => {
    const db = openTestDb();
    const heard = listen(db.changes);
    await db.execute("INSERT INTO cart (id, status, created_at) VALUES ('c1', 'open', 'now')");
    db.changes.notifyAll();
    db.changes.notify();
    expect(heard).toEqual([null, null]);
  });

  it('touches: unknown on either side always touches', () => {
    expect(touches(null, new Set(['cart']))).toBe(true);
    expect(touches(new Set(['cart']), null)).toBe(true);
    expect(touches(new Set(['cart']), new Set(['cart', 'outbox']))).toBe(true);
    expect(touches(new Set(['product']), new Set(['cart', 'outbox']))).toBe(false);
  });
});

describe('what wakes the outbox drain', () => {
  it('not a cart, till, config, print or sequence-block change', () => {
    for (const table of ['cart', 'cart_line', 'till_session', 'local_config', 'local_print_queue', 'sequence_block']) {
      expect(mayCarryUploadWork(new Set([table])), table).toBe(false);
    }
  });

  it('the outbox, anything downloaded, or a change that cannot be told', () => {
    expect(mayCarryUploadWork(new Set(['outbox']))).toBe(true);
    expect(mayCarryUploadWork(new Set(['cart_line', 'outbox']))).toBe(true);
    expect(mayCarryUploadWork(new Set(['price_list_item']))).toBe(true);
    expect(mayCarryUploadWork(null)).toBe(true);
  });
});

describe('the trading-day pulse lands on every location’s midnight', () => {
  // Every real offset is a whole number of quarter hours, so midnight anywhere
  // is a UTC quarter-hour boundary — UTC, Accra, India, Nepal, Newfoundland.
  const offsetsMinutes = [0, 330, 345, -210, 525, -570];
  for (const offset of offsetsMinutes) {
    it(`fires within two seconds after local midnight at UTC${offset >= 0 ? '+' : ''}${offset / 60}`, () => {
      const midnightUtcMs = Date.UTC(2026, 11, 31, 0, 0, 0) - offset * 60_000;
      const tenMinutesBefore = midnightUtcMs - 10 * 60_000;
      const firesAt = tenMinutesBefore + msUntilNextQuarterHour(tenMinutesBefore);
      expect(firesAt).toBeGreaterThan(midnightUtcMs);
      expect(firesAt - midnightUtcMs).toBeLessThanOrEqual(2_000);
    });
  }

  it('never waits longer than a quarter hour and a second', () => {
    for (const now of [0, 1, 899_999, 900_000, 1_234_567_890_123]) {
      const wait = msUntilNextQuarterHour(now);
      expect(wait).toBeGreaterThan(0);
      expect(wait).toBeLessThanOrEqual(15 * 60_000 + 1_000);
    }
  });
});
